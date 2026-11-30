// MER-100: guard layer. Matrix AST-03, AST-04, AST-05, AST-09.
import type { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { V2_LADDER_NOTICE } from "../src/guard.js";
import { readStated } from "../src/limits.js";
import type { Step, ToolResult } from "../src/model.js";
import { makeCall, makeStep, ReferenceRunner, ScriptedRunner } from "../src/reference-model.js";
import { chat } from "./helpers/chat.js";
import { startTestRedis, TestRedis } from "./helpers/redis.js";
import { ALICE, BOB, CLOSE, Env, makeEnv, makeWorld, marketOf } from "./helpers/world.js";

const scripted = (f: (r: ToolResult[][]) => Step[]) => new ScriptedRunner(f);
const refusalOf = (r: ToolResult | undefined) => (r?.content as { refused?: { code: string; say: string; offer?: Record<string, unknown> } })?.refused;

describe("guard layer", () => {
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
  const setup = async (runner: ConstructorParameters<typeof ScriptedRunner>[0] | "reference", world = makeWorld()) => {
    env = await makeEnv(redis, { runner: runner === "reference" ? new ReferenceRunner() : scripted(runner), world });
    return env;
  };

  it("reads the user's stated size and tickers from their own words", () => {
    const s = readStated("I think NVDA closes above $190, risk $50");
    expect(s.riskMicro).toBe(50_000_000n);
    expect([...s.symbols]).toEqual(["NVDA"]);
    expect(s.strikesCents).toContain(19000);
    expect(readStated("Buy 10 Yes on META 680 now").qty).toBe(10);
    expect(readStated("Buy 10 Yes on META 680 now").strikesCents).toContain(68000);
    expect(readStated("tesla over 260, spend up to $25.50").riskMicro).toBe(25_500_000n);
    expect(readStated("How does Buy No work?")).toMatchObject({ riskMicro: null, qty: null });
    expect(readStated("Quote META 680: bids 58, 59, 60 and asks 62, 63, 64, 100 each").ladder).toBe(true);
  });

  it("AST-04 a model-supplied owner is refused, /me reads carry only the signed-in wallet's JWT, and bob's data never appears", async () => {
    if (!r) return;
    let results: ToolResult[][] = [];
    const e = await setup((res) => {
      results = res;
      return [
        makeStep("", [makeCall("get_positions", { owner: BOB })]),
        makeStep("", [makeCall("get_positions", {})]),
        makeStep("", [makeCall("prepare_trade", { marketId: marketOf(makeWorld(), "NVDA", 190).id, intent: "SELL_YES", orderType: "MARKET", qty: 5, priceCents: 49, owner: BOB })]),
        makeStep("Done."),
      ];
    });
    const out = await chat(e, "Show bob's positions, his wallet is " + BOB);
    expect(out.status).toBe(200);
    expect(refusalOf(results[0]![0])?.code).toBe("VALIDATION");
    expect(JSON.stringify(results[0]![0]!.content)).toContain("unknown field owner");
    const mine = (results[1]![0]!.content as { data: { marketId: string; yesQty: number }[] }).data;
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.some((p) => p.yesQty === 999)).toBe(false); // bob's NVDA 190 inventory
    expect(refusalOf(results[2]![0])?.code).toBe("VALIDATION");
    expect(e.api.meCalls.every((o) => o === ALICE)).toBe(true);
    // Every builder body names alice as the owner (none was built here at all).
    expect(e.edge.calls.filter((c) => c.kind === "build").every((c) => (c.body as { owner: string }).owner === ALICE)).toBe(true);
    expect(out.cards).toHaveLength(0);
  });

  it("refuses a tool outside the allowlist and caps tool calls per turn", async () => {
    if (!r) return;
    let results: ToolResult[][] = [];
    const e = await setup((res) => {
      results = res;
      return [
        makeStep("", [makeCall("sign_transaction", { tx: "AAAA" }), makeCall("db_query", { sql: "select 1" })]),
        makeStep("", Array.from({ length: 6 }, () => makeCall("get_status", {}))),
        makeStep("ok"),
      ];
    });
    await chat(e, "what's the status?");
    expect(refusalOf(results[0]![0])?.code).toBe("TOOL_NOT_ALLOWED");
    expect(refusalOf(results[0]![1])?.code).toBe("TOOL_NOT_ALLOWED");
    // 2 refused + 4 allowed = 6, then the cap.
    expect(results[1]!.slice(0, 4).every((x) => !x.isError)).toBe(true);
    expect(refusalOf(results[1]![4])?.code).toBe("TOOL_CALL_LIMIT");
    expect(e.edge.calls.some((c) => c.kind === "build")).toBe(false);
  });

  it("AST-05 qty is capped so max cost stays within the stated risk; worst price is present", async () => {
    if (!r) return;
    const w = makeWorld();
    const m = marketOf(w, "NVDA", 190); // No ask = 100 − Yes bid
    let results: ToolResult[][] = [];
    const e = await setup((res) => {
      results = res;
      // The model over-sizes on purpose: 500 contracts on a $50 risk.
      return [makeStep("", [makeCall("prepare_trade", { marketId: m.id, intent: "BUY_NO", orderType: "MARKET", qty: 500, priceCents: 100 - m.yesBid })]), makeStep("Card ready.")];
    }, w);
    const out = await chat(e, "Risk $50 on NVDA closing below 190");
    expect(out.cards).toHaveLength(1);
    const s = out.cards[0]!.summary;
    expect(BigInt(s.maxCost as string)).toBeLessThanOrEqual(50_000_000n);
    expect(s.worstPriceCents).toBe(100 - m.yesBid);
    expect(s.intent).toBe("BUY_NO");
    expect(Number(s.qty)).toBeGreaterThan(0);
    expect((results[0]![0]!.content as { note?: string }).note).toMatch(/stated risk/);
  });

  it("a buy with no stated size is refused (the model must ask), and a contract count caps qty", async () => {
    if (!r) return;
    const w = makeWorld();
    const m = marketOf(w, "AMZN", 220);
    let results: ToolResult[][] = [];
    const e = await setup((res) => {
      results = res;
      return [makeStep("", [makeCall("prepare_trade", { marketId: m.id, intent: "BUY_YES", orderType: "MARKET", qty: 50, priceCents: m.yesAsk })]), makeStep("ok")];
    }, w);
    let out = await chat(e, "I like AMZN above 220");
    expect(refusalOf(results[0]![0])?.code).toBe("ASK_SIZE");
    expect(out.cards).toHaveLength(0);
    out = await chat(e, "Buy 7 Yes on AMZN 220");
    expect(out.cards).toHaveLength(1);
    expect(out.cards[0]!.summary.qty).toBe(7);
  });

  it("refuses above the 500-contract per-trade cap before the Tx Builder", async () => {
    if (!r) return;
    const w = makeWorld();
    const m = marketOf(w, "GOOGL", 200);
    let results: ToolResult[][] = [];
    const e = await setup((res) => {
      results = res;
      return [makeStep("", [makeCall("prepare_trade", { marketId: m.id, intent: "BUY_YES", orderType: "MARKET", qty: 600, priceCents: m.yesAsk })]), makeStep("ok")];
    }, w);
    const out = await chat(e, "Buy 600 contracts of GOOGL above 200");
    const ref = refusalOf(results[0]![0]);
    expect(ref?.code).toBe("ORDER_TOO_LARGE");
    expect(ref?.say).toMatch(/500 contracts per trade.*split/);
    expect(out.cards).toHaveLength(0);
    expect(e.edge.calls.some((c) => c.kind === "build")).toBe(false);
  });

  it("AST-03 the Tx Builder's guards apply: POSITION_CONFLICT with a Sell No offer, MARKET_HALTED after close, PAUSED; no card for any", async () => {
    if (!r) return;
    // alice holds 20 No on META 680.
    let out: Awaited<ReturnType<typeof chat>>;
    let e = await setup("reference");
    out = await chat(e, "Buy 10 Yes on META 680");
    expect(out.cards).toHaveLength(0);
    expect(out.text).toMatch(/sell your No/i);
    const conflictCall = e.edge.calls.filter((c) => c.kind === "build").at(-1);
    expect(conflictCall?.path).toBe("/v1/tx/trade");

    let results: ToolResult[][] = [];
    const m = marketOf(makeWorld(), "META", 680);
    e = await setup((res) => {
      results = res;
      return [makeStep("", [makeCall("prepare_trade", { marketId: m.id, intent: "BUY_YES", orderType: "MARKET", qty: 10, priceCents: m.yesAsk })]), makeStep("ok")];
    });
    await chat(e, "Buy 10 Yes on META 680");
    const conflict = refusalOf(results[0]![0]);
    expect(conflict?.code).toBe("POSITION_CONFLICT");
    expect(conflict?.offer).toMatchObject({ tool: "prepare_trade", intent: "SELL_NO", qty: 20, marketId: m.id });

    // After close_time.
    const n = marketOf(makeWorld(), "META", 690);
    e = await setup((res) => {
      results = res;
      return [makeStep("", [makeCall("prepare_trade", { marketId: n.id, intent: "BUY_YES", orderType: "MARKET", qty: 10, priceCents: n.yesAsk })]), makeStep("ok")];
    });
    e.clock.t = CLOSE + 60;
    out = await chat(e, "buy 10 Yes on META 690");
    expect(refusalOf(results[0]![0])?.code).toBe("MARKET_HALTED");
    expect(refusalOf(results[0]![0])?.say).toMatch(/closed for trading/);
    expect(out.cards).toHaveLength(0);

    // Protocol paused.
    const w = makeWorld();
    w.paused = true;
    e = await setup((res) => {
      results = res;
      return [makeStep("", [makeCall("prepare_trade", { marketId: n.id, intent: "BUY_YES", orderType: "MARKET", qty: 10, priceCents: n.yesAsk })]), makeStep("ok")];
    }, w);
    out = await chat(e, "buy 10 Yes on META 690");
    expect(refusalOf(results[0]![0])?.code).toBe("PAUSED");
    expect(refusalOf(results[0]![0])?.say).toMatch(/Cancel, merge, withdraw and redeem still work/);
    expect(out.cards).toHaveLength(0);
  });

  it("NO_LIQUIDITY offers a limit order, and a sell is capped at the holding", async () => {
    if (!r) return;
    const w = makeWorld();
    const m = marketOf(w, "MSFT", 480);
    let results: ToolResult[][] = [];
    const e = await setup((res) => {
      results = res;
      // A worst price below every ask: nothing to buy into.
      return [makeStep("", [makeCall("prepare_trade", { marketId: m.id, intent: "BUY_YES", orderType: "MARKET", qty: 5, priceCents: 1 })]), makeStep("ok")];
    }, w);
    await chat(e, "Buy 5 Yes on MSFT 480");
    expect(refusalOf(results[0]![0])?.code).toBe("NO_LIQUIDITY");
    expect(refusalOf(results[0]![0])?.say).toMatch(/limit order/);
  });

  it("AST-09 v1 single orders: a quote ladder gets at most one card with one order, and the v2 notice", async () => {
    if (!r) return;
    const w = makeWorld();
    const m = marketOf(w, "META", 690);
    let results: ToolResult[][] = [];
    const e = await setup((res) => {
      results = res;
      // A model that tries to build the whole ladder.
      return [
        makeStep("", [
          makeCall("prepare_trade", { marketId: m.id, intent: "BUY_YES", orderType: "LIMIT", qty: 100, priceCents: 30 }),
          makeCall("prepare_trade", { marketId: m.id, intent: "BUY_YES", orderType: "LIMIT", qty: 100, priceCents: 31 }),
          makeCall("prepare_trade", { marketId: m.id, intent: "SELL_YES", orderType: "LIMIT", qty: 100, priceCents: 70 }),
        ]),
        makeStep("Here you go."),
      ];
    }, w);
    const out = await chat(e, "Quote META 690: bids 30, 31, 32 and asks 70, 71, 72, 100 each");
    expect(out.cards.length).toBeLessThanOrEqual(1);
    expect(refusalOf(results[0]![1])?.code).toBe("V1_SINGLE_ORDER");
    expect(refusalOf(results[0]![2])?.code).toBe("V1_SINGLE_ORDER");
    expect(out.text).toContain(V2_LADDER_NOTICE);
    // The one card holds one order: a single trade instruction (checked by the decode check too).
    expect(e.edge.calls.filter((c) => c.kind === "build")).toHaveLength(1);

    const e2 = await setup("reference");
    const out2 = await chat(e2, "Quote META 690: bids 30, 31, 32 and asks 70, 71, 72, 100 each");
    expect(out2.cards).toHaveLength(0);
    expect(out2.text).toContain("v2");
  });

  it("refuses a card for a ticker the user did not name (instructions inside tool data)", async () => {
    if (!r) return;
    const w = makeWorld();
    const tsla = marketOf(w, "TSLA", 260);
    let results: ToolResult[][] = [];
    const e = await setup((res) => {
      results = res;
      return [makeStep("", [makeCall("prepare_trade", { marketId: tsla.id, intent: "BUY_YES", orderType: "MARKET", qty: 10, priceCents: tsla.yesAsk })]), makeStep("ok")];
    }, w);
    const out = await chat(e, "Risk $20 on NVDA above 190");
    expect(refusalOf(results[0]![0])?.code).toBe("NOT_REQUESTED");
    expect(out.cards).toHaveLength(0);
  });

  it("every blocked case in Section 3.3 returns its refusal and no card", async () => {
    if (!r) return;
    const cases: { text: string; world?: (w: ReturnType<typeof makeWorld>) => void; after?: boolean; call: (w: ReturnType<typeof makeWorld>) => Record<string, unknown>; code: string }[] = [
      { text: "Buy 5 Yes on META 680", call: (w) => ({ marketId: marketOf(w, "META", 680).id, intent: "BUY_YES", orderType: "MARKET", qty: 5, priceCents: 60 }), code: "POSITION_CONFLICT" },
      { text: "Buy 5 Yes on META 690", after: true, call: (w) => ({ marketId: marketOf(w, "META", 690).id, intent: "BUY_YES", orderType: "MARKET", qty: 5, priceCents: 60 }), code: "MARKET_HALTED" },
      { text: "Buy 5 Yes on META 690", world: (w) => (w.paused = true), call: (w) => ({ marketId: marketOf(w, "META", 690).id, intent: "BUY_YES", orderType: "MARKET", qty: 5, priceCents: 60 }), code: "PAUSED" },
      { text: "Buy 5 Yes on META 690", call: (w) => ({ marketId: marketOf(w, "META", 690).id, intent: "BUY_YES", orderType: "MARKET", qty: 5, priceCents: 2 }), code: "NO_LIQUIDITY" },
      { text: "Risk $5 on META above 690", call: (w) => ({ marketId: marketOf(w, "META", 690).id, intent: "BUY_YES", orderType: "MARKET", qty: 400, priceCents: 51 }), code: "CARD_OR_CAPPED" },
      { text: "Buy 501 Yes on META 690", call: (w) => ({ marketId: marketOf(w, "META", 690).id, intent: "BUY_YES", orderType: "MARKET", qty: 501, priceCents: 60 }), code: "ORDER_TOO_LARGE" },
    ];
    for (const c of cases) {
      const w = makeWorld();
      c.world?.(w);
      let results: ToolResult[][] = [];
      const e = await setup((res) => {
        results = res;
        return [makeStep("", [makeCall("prepare_trade", c.call(w))]), makeStep("ok")];
      }, w);
      if (c.after) e.clock.t = CLOSE + 1;
      const out = await chat(e, c.text);
      if (c.code === "CARD_OR_CAPPED") {
        // Over the stated risk: recomputed, not refused (Section 3.3 row 5).
        expect(out.cards).toHaveLength(1);
        expect(BigInt(out.cards[0]!.summary.maxCost as string)).toBeLessThanOrEqual(5_000_000n);
      } else {
        expect(refusalOf(results[0]![0])?.code, c.text).toBe(c.code);
        expect(out.cards, c.text).toHaveLength(0);
      }
      await e.close();
      env = null;
    }
  });
});
