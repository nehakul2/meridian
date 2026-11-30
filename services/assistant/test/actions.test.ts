// MER-101: action cards from the Tx Builder summary, decode check, Confirm/rebuild, routes,
// audit retention. Matrix AST-01, AST-02, AST-10.
import { BorshCoder, Idl } from "@coral-xyz/anchor";
import { VersionedTransaction } from "@solana/web3.js";
import BN from "bn.js";
import type { Redis } from "ioredis";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { K } from "../../shared/src/keys.js";
import { defaultConfig, validateRetentionDays } from "../src/config.js";
import { checkTrade, decodeTx, PROGRAM_ID } from "../src/decode.js";
import type { Edge } from "../src/edge.js";
import type { Step, ToolResult } from "../src/model.js";
import { makeCall, makeStep, ScriptedRunner } from "../src/reference-model.js";
import { purge } from "../src/retention.js";
import { PgStore } from "../src/store.js";
import { chat, openSession, req, say } from "./helpers/chat.js";
import { startTestDb, TestDb, withRole } from "./helpers/pg.js";
import { startTestRedis, TestRedis } from "./helpers/redis.js";
import { ALICE, BOB, Env, makeEnv, makeWorld, marketOf } from "./helpers/world.js";

const IDL = JSON.parse(readFileSync(new URL("../../../programs/meridian/idl/meridian.json", import.meta.url), "utf8")) as Idl;
const coder = new BorshCoder(IDL);

/** Re-encodes the last Meridian instruction of a tx with `patch` applied to its args. */
function tamper(b64: string, patch: (d: Record<string, unknown>) => void): string {
  const tx = VersionedTransaction.deserialize(Buffer.from(b64, "base64"));
  const keys = tx.message.staticAccountKeys;
  const ix = [...tx.message.compiledInstructions].reverse().find((x) => keys[x.programIdIndex]!.equals(PROGRAM_ID))!;
  const d = coder.instruction.decode(Buffer.from(ix.data)) as { name: string; data: Record<string, unknown> };
  patch(d.data);
  ix.data = coder.instruction.encode(d.name, d.data);
  return Buffer.from(tx.serialize()).toString("base64");
}

const buyScript = (marketId: string, priceCents: number, qty = 10) => (res: ToolResult[][]): Step[] => {
  void res;
  return [makeStep("", [makeCall("prepare_trade", { marketId, intent: "BUY_YES", orderType: "MARKET", qty, priceCents })]), makeStep("Here is the card.")];
};

describe("action cards", () => {
  let r: TestRedis | null;
  let redis: Redis;
  let env: Env | null = null;
  beforeAll(async () => {
    r = await startTestRedis();
    if (r) redis = r.client();
  });
  afterAll(async () => {
    await env?.close();
    await r?.stop();
  });
  beforeEach(async () => {
    await env?.close();
    env = null;
  });

  it("AST-01/AST-02 the card is the Tx Builder summary; the tx decodes to the same instruction, market, side, price and qty; nothing is sent", async () => {
    if (!r) return;
    const w = makeWorld();
    const m = marketOf(w, "META", 690);
    let seen: ToolResult[][] = [];
    env = await makeEnv(redis, {
      world: w,
      runner: new ScriptedRunner((res) => {
        seen = res;
        return buyScript(m.id, m.yesAsk)(res);
      }),
    });
    const out = await chat(env, "buy 10 Yes on META 690 now");
    expect(out.cards).toHaveLength(1);
    const card = out.cards[0]!;
    const built = env.edge.calls.find((c) => c.kind === "build")!;
    expect(built.body).toMatchObject({ owner: ALICE, marketId: m.id, intent: "BUY_YES", orderType: "MARKET", qty: 10, priceCents: m.yesAsk });
    // Card fields equal the Tx Builder's summary exactly.
    const row = await env.store.getAction(card.actionId);
    expect(card.summary).toEqual(row!.summary);
    expect(card.summary).toMatchObject({ intent: "BUY_YES", qty: 10, worstPriceCents: m.yesAsk, instruction: "place_order" });
    expect(card.summary.copy).toMatch(/You pay up to \$.* You win \$10\.00 if META closes at or above \$690\.00\./);
    // Independent decode of the stored bytes.
    const d = decodeTx(row!.tx.transaction);
    expect(d.feePayer.toBase58()).toBe(ALICE);
    const ix = d.ixs.filter((x) => x.name).at(-1)!;
    expect(ix.name).toBe("place_order");
    expect(ix.accounts[3]!.toBase58()).toBe(m.id);
    expect(Number(String(ix.data.qty))).toBe(10);
    expect(ix.data.price).toBe(m.yesAsk);
    expect(Object.keys(ix.data.side as object)[0]).toMatch(/bid/i);
    // Nothing is signed or sent: the action waits for Confirm.
    expect(row!.status).toBe("PROPOSED");
    expect(row!.signature).toBeNull();
    // The model never saw the bytes.
    const modelSaw = JSON.stringify(seen);
    expect(modelSaw).not.toContain(row!.tx.transaction.slice(0, 40));
    expect(modelSaw).not.toMatch(/"transaction"/);
    expect((seen[0]![0]!.content as Record<string, unknown>).actionId).toBe(card.actionId);
    // Confirm: the UI fetches the bytes, then reports the wallet result.
    const f = await req(env, "GET", `/v1/assistant/actions/${card.actionId}`);
    expect(f.status).toBe(200);
    expect(f.body).toMatchObject({ actionId: card.actionId, rebuilt: false, needsConfirm: false, transaction: row!.tx.transaction });
    expect((await env.store.getAction(card.actionId))!.status).toBe("CONFIRMED_BY_USER");
    const sig = "5".repeat(88);
    expect((await req(env, "POST", `/v1/assistant/actions/${card.actionId}/result`, ALICE, { status: "SUBMITTED", signature: sig })).status).toBe(200);
    expect(await env.store.getAction(card.actionId)).toMatchObject({ status: "SUBMITTED", signature: sig });
  });

  it("the decode check rejects tampered transactions (qty, price, side, market, fee payer)", async () => {
    if (!r) return;
    const w = makeWorld();
    const m = marketOf(w, "NVDA", 200);
    const other = marketOf(w, "NVDA", 210);
    env = await makeEnv(redis, { world: w, runner: new ScriptedRunner(buyScript(m.id, m.yesAsk)) });
    const res = await env.txb.inject({ method: "POST", url: "/v1/tx/trade", payload: { owner: ALICE, marketId: m.id, intent: "BUY_YES", orderType: "MARKET", qty: 10, priceCents: m.yesAsk } });
    const body = res.json();
    const want = { owner: ALICE, request: { marketId: m.id, intent: "BUY_YES", orderType: "MARKET", qty: 10, priceCents: m.yesAsk }, summary: body.summary };
    expect(checkTrade(body.transaction, [], want)).toEqual({ ok: true });
    const bad = (b64: string) => checkTrade(b64, [], want);
    expect(bad(tamper(body.transaction, (d) => (d.qty = new BN(11))))).toMatchObject({ ok: false, reason: expect.stringMatching(/qty/) });
    expect(bad(tamper(body.transaction, (d) => (d.price = m.yesAsk + 5)))).toMatchObject({ ok: false, reason: expect.stringMatching(/price/) });
    expect(bad(tamper(body.transaction, (d) => (d.side = { Ask: {} })))).toMatchObject({ ok: false, reason: expect.stringMatching(/side/) });
    // A summary that disagrees with the request is a mismatch too.
    expect(checkTrade(body.transaction, [], { ...want, summary: { ...body.summary, qty: 99 } })).toMatchObject({ ok: false });
    // Another market's tx under this card.
    const o = (await env.txb.inject({ method: "POST", url: "/v1/tx/trade", payload: { owner: ALICE, marketId: other.id, intent: "BUY_YES", orderType: "MARKET", qty: 10, priceCents: m.yesAsk } })).json();
    expect(bad(o.transaction)).toMatchObject({ ok: false, reason: expect.stringMatching(/market/) });
    // Someone else as fee payer.
    const b = (await env.txb.inject({ method: "POST", url: "/v1/tx/trade", payload: { owner: BOB, marketId: m.id, intent: "BUY_YES", orderType: "LIMIT", qty: 10, priceCents: m.yesBid - 2 } })).json();
    expect(bad(b.transaction)).toMatchObject({ ok: false, reason: expect.stringMatching(/fee payer/) });
  });

  it("a mismatching tx hides the card and raises a PAGE alert", async () => {
    if (!r) return;
    const w = makeWorld();
    const m = marketOf(w, "AAPL", 240);
    env = await makeEnv(redis, { world: w, runner: new ScriptedRunner(buyScript(m.id, m.yesAsk)) });
    // A Tx Builder (or anything between it and us) returning bytes that do not match the summary.
    const real = env.edge;
    const evil: Edge = {
      get: (p, q, j) => real.get(p, q, j),
      async build(route, b) {
        const x = await real.build(route, b);
        if (x.status === 200) x.body.transaction = tamper(x.body.transaction, (d) => (d.qty = new BN(400)));
        return x;
      },
    };
    (env.actions as unknown as { d: { edge: Edge } }).d.edge = evil;
    const out = await chat(env, "buy 10 Yes on AAPL 240");
    expect(out.cards).toHaveLength(0);
    expect(out.events.some((e) => e.event === "action")).toBe(false);
    const alerts = (env.store as unknown as { alerts: { code: string; severity: string }[] }).alerts;
    expect(alerts).toContainEqual(expect.objectContaining({ code: "ASSISTANT_TX_MISMATCH", severity: "PAGE" }));
  });

  it("Confirm after the blockhash ages out rebuilds the same request; a changed number re-asks Confirm, an unchanged one returns the bytes", async () => {
    if (!r) return;
    const w = makeWorld();
    const m = marketOf(w, "TSLA", 260);
    env = await makeEnv(redis, { world: w, runner: new ScriptedRunner(buyScript(m.id, m.yesAsk)) });
    let out = await chat(env, "buy 10 Yes on TSLA 260");
    let id = out.cards[0]!.actionId;
    env.clock.t += env.cfg.blockhashMaxAgeS + 5;
    let f = await req(env, "GET", `/v1/assistant/actions/${id}`);
    expect(f.body).toMatchObject({ rebuilt: true, needsConfirm: false, changed: [] });
    expect(typeof f.body.transaction).toBe("string");
    const builds = env.edge.calls.filter((c) => c.kind === "build");
    expect(builds.at(-1)!.body).toEqual(builds.at(-2)!.body); // same request

    out = await chat(env, "buy 10 Yes on TSLA 260");
    id = out.cards[0]!.actionId;
    const before = out.cards[0]!.summary;
    // The fee changes while the card sits: max cost and copy change.
    await redis.hset(K.cfg, "fee_bps", "300");
    env.clock.t += env.cfg.blockhashMaxAgeS + 5;
    f = await req(env, "GET", `/v1/assistant/actions/${id}`);
    expect(f.body.rebuilt).toBe(true);
    expect(f.body.needsConfirm).toBe(true);
    expect(f.body.transaction).toBeNull();
    expect(f.body.changed).toEqual(expect.arrayContaining(["maxCost", "fee"]));
    expect(f.body.summary.maxCost).not.toBe(before.maxCost);
    expect((await env.store.getAction(id))!.status).toBe("PROPOSED");
    // The next Confirm (within the fresh blockhash) returns the refreshed bytes.
    f = await req(env, "GET", `/v1/assistant/actions/${id}`);
    expect(f.body).toMatchObject({ rebuilt: false, needsConfirm: false });
    expect(f.body.summary.maxCost).not.toBe(before.maxCost);
  });

  it("an action is bound to its owner: another wallet gets 404 on fetch, result and dismiss", async () => {
    if (!r) return;
    const w = makeWorld();
    const m = marketOf(w, "AMZN", 220);
    env = await makeEnv(redis, { world: w, runner: new ScriptedRunner(buyScript(m.id, m.yesAsk)) });
    const out = await chat(env, "buy 10 Yes on AMZN 220");
    const id = out.cards[0]!.actionId;
    for (const [method, url, body] of [["GET", `/v1/assistant/actions/${id}`], ["POST", `/v1/assistant/actions/${id}/result`, { status: "FAILED" }], ["POST", `/v1/assistant/actions/${id}/dismiss`]] as const) {
      const x = await req(env, method, url, BOB, body);
      expect(x.status, url).toBe(404);
      expect(x.body.error.code).toBe("ACTION_NOT_OWNER");
    }
    // bob cannot read alice's session either.
    const sid = await openSession(env);
    expect((await req(env, "GET", `/v1/assistant/sessions/${sid}/messages`, BOB)).status).toBe(404);
    expect((await say(env, sid, "hi", BOB)).status).toBe(404);
    // Dismiss by alice.
    expect((await req(env, "POST", `/v1/assistant/actions/${id}/dismiss`)).body.status).toBe("DISMISSED");
    expect((await req(env, "GET", `/v1/assistant/actions/${id}`)).body.error.code).toBe("ACTION_EXPIRED");
  });

  it("routes need the JWT and the assistant_enabled flag; testers-only mode admits only listed wallets", async () => {
    if (!r) return;
    env = await makeEnv(redis, { runner: new ScriptedRunner(() => [makeStep("hi")]), cfg: { enabled: false } });
    let x = await req(env, "POST", "/v1/assistant/sessions", ALICE, {});
    expect(x.status).toBe(403);
    expect(x.body.error.code).toBe("ASSISTANT_DISABLED");
    expect((await env.app.inject({ method: "POST", url: "/v1/assistant/sessions", payload: {} })).statusCode).toBe(401);
    await env.close();
    env = await makeEnv(redis, { runner: new ScriptedRunner(() => [makeStep("hi")]), cfg: { enabled: true, testers: new Set([ALICE]) } });
    expect((await req(env, "POST", "/v1/assistant/sessions", ALICE, {})).status).toBe(200);
    expect((await req(env, "POST", "/v1/assistant/sessions", BOB, {})).body.error.code).toBe("ASSISTANT_DISABLED");
  });

  it("rate limits messages per wallet and stops at the daily token budget", async () => {
    if (!r) return;
    env = await makeEnv(redis, {
      runner: new ScriptedRunner(() => [{ ...makeStep("hello"), usage: { input: 600, output: 400 } }]),
      cfg: { limits: { ...defaultConfig().limits, messagesPerMinute: 2, dailyTokenBudget: 1500 } },
    });
    const sid = await openSession(env);
    expect((await say(env, sid, "one")).status).toBe(200);
    expect((await say(env, sid, "two")).status).toBe(200);
    const third = await say(env, sid, "three");
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe("ASSISTANT_RATE_LIMITED");
    env.clock.t += 61;
    await redis.del(`md:asst:rl:${ALICE}`);
    const over = await say(env, sid, "four");
    expect(over.body.error.code).toBe("ASSISTANT_BUDGET_EXCEEDED");
  });

  it("history and feedback: own messages only, tool rows hidden, one rating per message", async () => {
    if (!r) return;
    env = await makeEnv(redis, { runner: new ScriptedRunner(() => [makeStep("", [makeCall("get_status", {})]), makeStep("Markets are open.")]) });
    const sid = await openSession(env);
    const s = await say(env, sid, "are markets open?");
    const h = await req(env, "GET", `/v1/assistant/sessions/${sid}/messages`);
    expect(h.body.data.map((m: { role: string }) => m.role)).toEqual(["user", "assistant"]);
    const mid = s.done.messageId;
    expect((await req(env, "POST", `/v1/assistant/messages/${mid}/feedback`, ALICE, { rating: 1 })).status).toBe(200);
    expect((await req(env, "POST", `/v1/assistant/messages/${mid}/feedback`, BOB, { rating: -1 })).status).toBe(404);
    expect((await req(env, "POST", `/v1/assistant/messages/${mid}/feedback`, ALICE, { rating: 5 })).status).toBe(400);
  });
});

describe("AST-10 audit retention on Postgres", () => {
  let r: TestRedis | null;
  let db: TestDb | null;
  let env: Env | null = null;
  beforeAll(async () => {
    r = await startTestRedis();
    db = await startTestDb();
  });
  afterAll(async () => {
    await env?.close();
    await db?.stop();
    await r?.stop();
  });

  it("no delete route; the API role cannot DELETE; the nightly job purges only rows past 365 days; retention below 365 is rejected", async () => {
    if (!r || !db) return;
    const w = makeWorld();
    const m = marketOf(w, "MSFT", 480);
    env = await makeEnv(r.client(), { world: w, store: new PgStore(db.pool), runner: new ScriptedRunner(buyScript(m.id, m.yesAsk)) });
    // A full turn through Postgres: session, messages, action.
    const out = await chat(env, "buy 10 Yes on MSFT 480");
    expect(out.cards).toHaveLength(1);
    const sid = (await db.pool.query("SELECT id FROM assistant_sessions")).rows[0].id as string;
    const id = out.cards[0]!.actionId;

    // 1. No delete route exists on any assistant path.
    for (const url of [`/v1/assistant/sessions/${sid}`, `/v1/assistant/sessions/${sid}/messages`, `/v1/assistant/actions/${id}`, `/v1/assistant/messages/1`]) {
      const x = await req(env, "DELETE", url);
      expect([404, 405], url).toContain(x.status);
    }
    // 2. The service role has no DELETE (and can still write).
    await withRole(db, "assistant_api", async (c) => {
      await expect(c.query("DELETE FROM assistant_messages")).rejects.toThrow(/permission denied/);
      await expect(c.query("DELETE FROM assistant_actions")).rejects.toThrow(/permission denied/);
      await expect(c.query("DELETE FROM assistant_sessions")).rejects.toThrow(/permission denied/);
      await expect(c.query("DELETE FROM assistant_feedback")).rejects.toThrow(/permission denied/);
      await c.query("UPDATE assistant_sessions SET last_active_at = last_active_at");
    });

    // 3. Sessions aged 31 and 366 days; the job removes only the 366-day one.
    const now = Date.now();
    const day = 86_400_000;
    const mk = async (ageDays: number) => {
      const t = new Date(now - ageDays * day);
      const s = (await db!.pool.query("INSERT INTO assistant_sessions (id, owner, created_at, last_active_at, model, status) VALUES (gen_random_uuid(), $1, $2, $2, 'm', 'CLOSED') RETURNING id", [ALICE, t])).rows[0].id;
      const msg = (await db!.pool.query("INSERT INTO assistant_messages (session_id, role, content, created_at) VALUES ($1,'user','[]',$2) RETURNING id", [s, t])).rows[0].id;
      await db!.pool.query("INSERT INTO assistant_feedback (message_id, owner, rating, created_at) VALUES ($1,$2,1,$3)", [msg, ALICE, t]);
      await db!.pool.query(
        "INSERT INTO assistant_actions (id, session_id, owner, kind, request, summary, tx_base64, last_valid_block_height, status, created_at, updated_at) VALUES (gen_random_uuid(),$1,$2,'TRADE','{}','{}','x',1,'DISMISSED',$3,$3)",
        [s, ALICE, t],
      );
      return s as string;
    };
    const young = await mk(31);
    const old = await mk(366);
    const res = await withRole(db, "assistant_retention", (c) => purge(c, 365, now));
    expect(res).toMatchObject({ sessions: 1, messages: 1, actions: 1, feedback: 1 });
    const left = (await db.pool.query("SELECT id FROM assistant_sessions")).rows.map((x) => x.id);
    expect(left).toContain(young);
    expect(left).toContain(sid);
    expect(left).not.toContain(old);
    expect((await db.pool.query("SELECT count(*)::int AS n FROM assistant_messages WHERE session_id = $1", [young])).rows[0].n).toBe(1);
    // The retention role can delete but cannot write anything else.
    await withRole(db, "assistant_retention", async (c) => {
      await expect(c.query("INSERT INTO assistant_sessions (id, owner, last_active_at, model, status) VALUES (gen_random_uuid(),'x',now(),'m','ACTIVE')")).rejects.toThrow(/permission denied/);
    });
    // Setting retention below 365 is rejected, by the job and by config.
    await expect(purge(db.pool, 30, now)).rejects.toThrow(/at least 365/);
    expect(() => validateRetentionDays(364)).toThrow(/at least 365/);
    expect(() => defaultConfig({ retentionDays: 30 })).toThrow(/at least 365/);
  });
});
