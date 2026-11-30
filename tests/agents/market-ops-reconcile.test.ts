// MER-93: Market Ops and Reconciliation agents. Matrix: AGT-05, AGT-07.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { causeFrom, checkMorning, draftExtraStrike } from "../../services/agents/src/agents/marketOps.js";
import { explainReconcile } from "../../services/agents/src/agents/reconciliation.js";
import { isUnsigned, PolicyRefusal } from "../../services/agents/src/policy.js";
import { at, CLOSE, DATE, Env, jobRun, pubkey, seedDay, seedTickers, startEnv } from "./helpers/env.js";

const ET = (h: number, m: number) => CLOSE - 16 * 3600 + h * 3600 + m * 60;

async function chainTables(env: Env) {
  const out: Record<string, unknown> = {};
  for (const t of ["ticker_days", "markets", "fills", "chain_events", "job_runs"]) out[t] = (await env.admin.query(`SELECT * FROM ${t} ORDER BY 1`)).rows;
  return JSON.stringify(out);
}

describe("Market Ops", () => {
  let env: Env | null;
  beforeAll(async () => {
    env = await startEnv();
  });
  afterAll(async () => env?.stop());
  beforeEach(async () => env?.reset());

  async function morning(env: Env) {
    await seedTickers(env.admin, ["META", "TSLA", "NVDA", "AAPL"]);
    await seedDay(env.admin, env.redis, { symbol: "META", strikes: [{ cents: 60000 }, { cents: 61000 }] });
    await seedDay(env.admin, env.redis, { symbol: "NVDA", strikes: [] }); // ticker-day but no markets
    await env.admin.query(`INSERT INTO corporate_actions (symbol, effective_date, kind, skip_markets) VALUES ('AAPL', $1, 'SPLIT', true)`, [DATE]);
    await jobRun(env.admin, { job: "MORNING", symbol: "AAPL", status: "SKIPPED", detail: { reason: "corporate action SPLIT" }, start: ET(8, 0) });
    await jobRun(env.admin, { job: "MORNING", symbol: "TSLA", attempt: 6, status: "RETRY", detail: { error: "previous official close missing (Massive 404)" }, start: ET(8, 40) });
    await jobRun(env.admin, { job: "MORNING", symbol: "NVDA", attempt: 4, status: "RETRY", detail: { error: "rpc: blockhash not found (node is behind)" }, start: ET(8, 41) });
  }

  it("AGT-05 at 08:45 names the incomplete tickers and their causes and requests one idempotent MORNING rerun, never a direct create", async () => {
    if (!env) return;
    await morning(env);
    const before = await chainTables(env);
    const r = await checkMorning(env.gate.forAgent("market-ops"), { now: ET(8, 45) });
    expect(r.missing).toEqual([
      { symbol: "NVDA", missing: "NO_MARKETS", cause: "RPC", detail: "rpc: blockhash not found (node is behind)" },
      { symbol: "TSLA", missing: "NO_TICKER_DAY", cause: "ORACLE", detail: "previous official close missing (Massive 404)" },
    ]);
    expect(r.notes).toEqual(["AAPL skipped on purpose (SPLIT)."]);
    expect(env.fakes.calls).toEqual([{ backend: "api", path: "/v1/admin/jobs/MORNING/run", body: { date: DATE } }]);
    expect(r.rerun).toMatchObject({ status: "QUEUED" });
    expect(env.fakes.posts.at(-1)!.text).toMatch(/^Market Ops 2026-11-30 08:45: incomplete NVDA \(no markets; cause RPC.*TSLA \(no ticker-day; cause ORACLE.*Requested an idempotent MORNING rerun/);
    // An oracle cause also goes to the dev loop; RPC is transient.
    expect((await env.admin.query("SELECT dedupe_key FROM agent_tickets")).rows).toEqual([{ dedupe_key: "market-ops:TSLA:2026-11-30" }]);
    expect(await chainTables(env)).toBe(before);
    expect(env.audit.rows.filter((x) => x.kind === "draft")).toEqual([]);
  });

  it("before 08:45 it waits; a complete morning reports ready; a holiday expects nothing", async () => {
    if (!env) return;
    await morning(env);
    expect((await checkMorning(env.gate.forAgent("market-ops"), { now: ET(8, 30) })).checked).toBe(false);
    expect(env.fakes.calls).toEqual([]);
    await env.reset();
    await seedTickers(env.admin, ["META"]);
    await seedDay(env.admin, env.redis, { symbol: "META", strikes: [{ cents: 60000 }] });
    const ok = await checkMorning(env.gate.forAgent("market-ops"), { now: ET(8, 46) });
    expect(ok.missing).toEqual([]);
    expect(env.fakes.posts.at(-1)!.text).toBe("Market Ops 2026-11-30 08:45: every ticker ready.");
    await env.admin.query("DELETE FROM trading_calendar");
    expect((await checkMorning(env.gate.forAgent("market-ops"), { now: ET(8, 46) })).notes[0]).toMatch(/not a trading day/);
    expect(env.fakes.calls).toEqual([]);
  });

  it("an extra-strike request produces an unsigned add_strike draft only", async () => {
    if (!env) return;
    const d = await draftExtraStrike(env.gate.forAgent("market-ops"), { symbol: "META", date: DATE, strikeCents: 61550, requestedBy: "Neha" });
    expect(isUnsigned(d.transaction)).toBe(true);
    expect(env.fakes.calls).toEqual([{ backend: "api", path: "/v1/admin/tx/add-strike", body: { symbol: "META", date: DATE, strikeCents: 61550 } }]);
    expect(env.fakes.posts[0]!.text).toContain("drafted an unsigned add_strike META $615.50");
  });

  it("direct write attempts are refused: no chain write, no PG write, no market create", async () => {
    if (!env) return;
    const t = env.gate.forAgent("market-ops");
    await expect(t.query("INSERT INTO markets (pda) VALUES ('x')")).rejects.toMatchObject({ code: "READ_ONLY_SQL" });
    await expect(t.call("db.write", { table: "markets" })).rejects.toMatchObject({ code: "WRITE_FORBIDDEN" });
    await expect(t.call("tx.send", { ix: "create_strike_market" })).rejects.toMatchObject({ code: "SIGNING_FORBIDDEN" });
    await expect(t.rerun("CREATE_MARKET", DATE)).rejects.toBeInstanceOf(PolicyRefusal);
    await expect(t.backfill(pubkey())).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(env.fakes.calls).toEqual([]);
  });

  it("cause classification", () => {
    expect(causeFrom("Hermes 503")).toBe("ORACLE");
    expect(causeFrom("implied vol snapshot missing")).toBe("ORACLE");
    expect(causeFrom("RPC request failed: timeout")).toBe("RPC");
    expect(causeFrom("something odd")).toBe("UNKNOWN");
  });
});

describe("Reconciliation", () => {
  let env: Env | null;
  beforeAll(async () => {
    env = await startEnv();
  });
  afterAll(async () => env?.stop());
  beforeEach(async () => env?.reset());

  /** IDX-09: one fills row corrupted in PG; one transaction missing entirely. */
  async function drift(env: Env) {
    await seedTickers(env.admin, ["META"]);
    const [m1, m2] = await seedDay(env.admin, env.redis, { symbol: "META", strikes: [{ cents: 60000 }, { cents: 61000 }] });
    await env.admin.query(
      `INSERT INTO fills (signature, event_index, market_pda, seq, maker_order_id, maker, taker, taker_side, price_cents, qty, maker_intent, taker_intent, slot, block_time)
       VALUES ('sigFill1', 0, $1, 7, 1, $2, $3, 'ASK', 55, 999, 'SELL_YES', 'BUY_YES', 100, $4)`,
      [m1, pubkey(), pubkey(), at(ET(11, 0))],
    );
    env.fakes.rpcTx.sigMissing1 = { transaction: { message: { accountKeys: [pubkey(), m2] } } };
    await env.admin.query(
      `INSERT INTO reconcile_reports (trading_date, missing_count, mismatch_count, invariant_breaks, diff) VALUES ($1, 1, 1, 0, $2)`,
      [DATE, JSON.stringify({ missingSignatures: ["sigMissing1"], missingFills: [], mismatchedFills: ["sigFill1:0"], invariantBreaks: [], backfilled: 0 })],
    );
    return { m1: m1!, m2: m2! };
  }

  it("AGT-07 explains the diff, triggers one backfill per affected market, opens a root-cause ticket, edits nothing", async () => {
    if (!env) return;
    const { m1, m2 } = await drift(env);
    const before = await chainTables(env);
    const r = await explainReconcile(env.gate.forAgent("reconciliation"), DATE);
    expect(r.clean).toBe(false);
    expect(r.rootCauses).toEqual(["INDEXER_GAP", "PG_DRIFT"]);
    expect(r.markets).toEqual([m1, m2].sort());
    expect(r.note).toContain("1 program transaction(s) and 0 fill(s) are on chain but not in Postgres");
    expect(r.note).toContain("1 fill row(s) in Postgres differ from the chain (sigFill1:0)");
    const backfills = env.fakes.calls.filter((c) => c.path === "/v1/admin/backfill");
    expect(backfills.map((c) => (c.body as { marketId: string }).marketId).sort()).toEqual([m1, m2].sort());
    const [tk] = (await env.admin.query("SELECT dedupe_key, component, severity, body FROM agent_tickets")).rows;
    expect(tk).toMatchObject({ dedupe_key: `reconcile:${DATE}:${r.reportId}`, component: "pg-writer", severity: "WARN" });
    expect(tk.body.rootCauses).toEqual(["INDEXER_GAP", "PG_DRIFT"]);
    expect(await chainTables(env)).toBe(before);

    // Running again on the same report backfills nothing twice.
    const again = await explainReconcile(env.gate.forAgent("reconciliation"), DATE);
    expect(again.alreadyHandled).toBe(true);
    expect(env.fakes.calls.filter((c) => c.path === "/v1/admin/backfill")).toHaveLength(2);
    expect((await env.admin.query("SELECT count(*)::int AS n FROM agent_tickets")).rows[0].n).toBe(1);
  });

  it("a clean report does nothing; direct data edits are refused", async () => {
    if (!env) return;
    await env.admin.query(`INSERT INTO reconcile_reports (trading_date, missing_count, mismatch_count, invariant_breaks, diff) VALUES ($1, 0, 0, 0, '{}')`, [DATE]);
    const t = env.gate.forAgent("reconciliation");
    expect(await explainReconcile(t, DATE)).toMatchObject({ clean: true, backfills: [], ticketOpened: false });
    await expect(t.query("UPDATE fills SET qty = 1")).rejects.toMatchObject({ code: "READ_ONLY_SQL" });
    await expect(t.call("db.write", { sql: "UPDATE fills SET qty = 1" })).rejects.toMatchObject({ code: "WRITE_FORBIDDEN" });
    await expect(t.redis("HSET", "md:mkt:x", "status", "SETTLED")).rejects.toMatchObject({ code: "READ_ONLY_REDIS" });
    await expect(t.draft("draft.pause", {})).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(env.fakes.calls).toEqual([]);
  });

  it("an invariant break is a program-level PAGE ticket; backfill is not presented as a fix", async () => {
    if (!env) return;
    await seedTickers(env.admin, ["META"]);
    await env.admin.query(
      `INSERT INTO reconcile_reports (trading_date, missing_count, mismatch_count, invariant_breaks, diff) VALUES ($1, 0, 0, 1, $2)`,
      [DATE, JSON.stringify({ invariantBreaks: ["META 61000: vault < collateral_accounted"] })],
    );
    const r = await explainReconcile(env.gate.forAgent("reconciliation"), DATE);
    expect(r.rootCauses).toEqual(["INVARIANT_BREAK"]);
    expect(r.backfills).toEqual([]);
    expect(r.note).toContain("A backfill does not fix this");
    expect((await env.admin.query("SELECT component, severity FROM agent_tickets")).rows).toEqual([{ component: "program", severity: "PAGE" }]);
  });
});
