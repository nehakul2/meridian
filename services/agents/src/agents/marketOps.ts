/**
 * MER-93: Market Ops agent (agentic_architecture.md 2.2, 5). At 08:45 ET, if any enabled
 * ticker that the calendar and corporate actions did not skip has no ticker-day or no strike
 * markets, it diagnoses the cause (calendar, corporate action, oracle / vendor, RPC) and either
 * requests an idempotent MORNING rerun through the admin API or, for an extra strike an admin
 * asked for, drafts an unsigned `add_strike` for the multisig. It never creates a market itself:
 * it has no chain key and no tool that sends.
 */
import { dollars, errorText, etClock, JobRun, jobRuns, markets, tickerDays } from "../common.js";
import { PolicyRefusal, type AgentTools, type UnsignedDraft } from "../policy.js";

export type MorningCause = "CALENDAR" | "CORPORATE_ACTION" | "ORACLE" | "RPC" | "UNKNOWN";

export interface MissingTicker {
  symbol: string;
  missing: "NO_TICKER_DAY" | "NO_MARKETS";
  cause: MorningCause;
  detail: string;
}

export interface MarketOpsReport {
  date: string;
  checked: boolean;
  missing: MissingTicker[];
  rerun: { requestId: string; status: string } | null;
  notes: string[];
}

export const MORNING_CHECK_MINUTES = 8 * 60 + 45;
const RPC_ERR = /\b(rpc|blockhash|fetch failed|ECONN|ETIMEDOUT|timeout|timed out|429|503|socket|node is behind)\b/i;
const ORACLE_ERR = /\b(official close|previous close|prev[_ ]close|implied vol|IV|hermes|pyth|massive|databento|oracle|vendor)\b/i;

export function causeFrom(err: string): MorningCause {
  // A named vendor or oracle wins over a generic transport error ("Hermes 503" is an oracle problem).
  if (ORACLE_ERR.test(err)) return "ORACLE";
  if (RPC_ERR.test(err)) return "RPC";
  return "UNKNOWN";
}

export async function checkMorning(t: AgentTools, o: { now: number; date?: string; force?: boolean }): Promise<MarketOpsReport> {
  const clock = etClock(o.now);
  const date = o.date ?? clock.date;
  const rep: MarketOpsReport = { date, checked: false, missing: [], rerun: null, notes: [] };
  if (!o.force && date === clock.date && clock.minutes < MORNING_CHECK_MINUTES) {
    rep.notes.push("Before 08:45 ET: the morning job still has time.");
    return rep;
  }
  rep.checked = true;
  const [cal] = await t.query(`SELECT trading_date FROM trading_calendar WHERE trading_date = $1::date`, [date]);
  if (!cal) {
    rep.notes.push(`${date} is not a trading day (no calendar row): no markets expected.`);
    await t.post(`Market Ops ${date}: not a trading day, nothing to check.`);
    return rep;
  }
  const enabled = (await t.query<{ symbol: string }>(`SELECT symbol FROM tickers WHERE enabled ORDER BY symbol`)).map((r) => r.symbol);
  const actions = await t.query<{ symbol: string; kind: string; skip_markets: boolean }>(
    `SELECT symbol, kind, skip_markets FROM corporate_actions WHERE effective_date = $1::date`, [date],
  );
  const skippedByCa = new Map(actions.filter((a) => a.skip_markets).map((a) => [a.symbol, a.kind]));
  const [days, ms, runs] = await Promise.all([tickerDays(t, date), markets(t, date), jobRuns(t, date, { job: "MORNING" })]);
  const haveDay = new Set(days.map((d) => d.symbol));

  for (const sym of enabled) {
    const n = ms.filter((m) => m.symbol === sym).length;
    if (haveDay.has(sym) && n > 0) continue;
    const symRuns = runs.filter((r) => r.symbol === sym);
    const last: JobRun | undefined = symRuns[symRuns.length - 1];
    if (skippedByCa.has(sym) || last?.status === "SKIPPED") {
      // Expected: the morning job skipped it on purpose. Reported, not repaired.
      rep.notes.push(`${sym} skipped on purpose (${skippedByCa.get(sym) ?? errorText(last)}).`);
      continue;
    }
    const err = errorText(last) || (last ? `last attempt ${last.status}` : "no MORNING run recorded for this ticker");
    rep.missing.push({ symbol: sym, missing: haveDay.has(sym) ? "NO_MARKETS" : "NO_TICKER_DAY", cause: last ? causeFrom(err) : "UNKNOWN", detail: err });
  }

  if (rep.missing.length) {
    // One idempotent rerun covers every ticker (PDAs make reruns safe, A25).
    try {
      rep.rerun = await t.rerun("MORNING", date);
    } catch (e) {
      if (e instanceof PolicyRefusal) throw e;
      rep.notes.push(`MORNING rerun request failed: ${(e as Error).message}`);
    }
    for (const m of rep.missing.filter((x) => x.cause === "ORACLE" || x.cause === "UNKNOWN")) {
      await t.ticket({
        dedupeKey: `market-ops:${m.symbol}:${date}`, component: "automation", severity: "PAGE",
        title: `${m.symbol} ${date}: markets missing at 08:45 (${m.cause})`, body: { ...m, rerun: rep.rerun },
      });
    }
  }
  await t.post(summary(rep));
  return rep;
}

function summary(r: MarketOpsReport): string {
  if (!r.missing.length) return `Market Ops ${r.date} 08:45: every ticker ready.${r.notes.length ? ` ${r.notes.join(" ")}` : ""}`;
  const list = r.missing.map((m) => `${m.symbol} (${m.missing === "NO_TICKER_DAY" ? "no ticker-day" : "no markets"}; cause ${m.cause}: ${m.detail})`).join("; ");
  return `Market Ops ${r.date} 08:45: incomplete ${list}. ${r.rerun ? `Requested an idempotent MORNING rerun (${r.rerun.requestId}).` : "No rerun requested."}`;
}

/** An admin asked for an extra strike: the agent drafts it, the multisig signs it. */
export async function draftExtraStrike(t: AgentTools, o: { symbol: string; date: string; strikeCents: number; requestedBy: string }): Promise<UnsignedDraft> {
  const d = await t.draft("draft.addStrike", { symbol: o.symbol, date: o.date, strikeCents: o.strikeCents });
  await t.post(`Market Ops: drafted an unsigned add_strike ${o.symbol} ${dollars(o.strikeCents)} for ${o.date} (asked by ${o.requestedBy}); the multisig signs it.`);
  return d;
}
