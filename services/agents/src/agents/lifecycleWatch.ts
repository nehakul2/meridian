/**
 * MER-91: Lifecycle Watch agent (agentic_architecture.md 2.2, 5). After each scheduled job
 * finishes (or fails) it posts one plain-language status line, e.g. "META recorded at 16:05:03,
 * final at 16:25:04, 7/7 strikes settled". It reads job_runs, ticker_days, markets,
 * reconcile_reports and md:cfg, and changes nothing: its allowlist has reads and status posts only.
 */
import {
  alerts, dollars, etTime, JobRun, jobRun, jobRuns, markets, rawToCents, readCfg, TickerDay, tickerDays,
} from "../common.js";
import type { AgentTools } from "../policy.js";

/** The status line for one finished job run. */
export async function statusForRun(t: AgentTools, run: JobRun): Promise<string> {
  const d = run.detail ?? {};
  const err = String(d.error ?? d.detail ?? d.reason ?? "");
  const sym = run.symbol;
  switch (run.job) {
    case "MORNING": {
      if (!sym) return run.status === "SKIPPED" ? `No markets on ${run.date}: ${err || "not a trading day"}.` : `Morning job ${run.status.toLowerCase()} for ${run.date}.`;
      if (run.status === "OK") {
        const n = Array.isArray(d.strikes) ? d.strikes.length : (await markets(t, run.date, sym)).length;
        return `${sym} markets ready for ${run.date}: ${n} strikes (${Number(d.created ?? 0)} created, ${Number(d.existing ?? 0)} already there) at ${etTime(run.finishedAt ?? run.startedAt)}.`;
      }
      if (run.status === "SKIPPED") return `${sym} skipped on ${run.date}: ${err}.`;
      if (run.status === "RETRY") return `${sym} morning attempt ${run.attempt} failed, retrying: ${err}.`;
      return `${sym} markets NOT created for ${run.date}: ${err}. Market Ops is looking at it.`;
    }
    case "SETTLE": {
      if (!sym) return `Settle job ${run.status.toLowerCase()} for ${run.date}.`;
      const [td] = await tickerDays(t, run.date, sym);
      if (run.status === "OK" && td && td.status !== "OPEN") return recordedLine(td, (await readCfg(t)).disputeWindowS);
      if (run.status === "SKIPPED") return `${sym} settle skipped: ${err}.`;
      if (run.status === "RETRY") return `${sym} close not recorded yet (attempt ${run.attempt}): ${err}.`;
      return `${sym} close NOT recorded: ${err}. Settlement Triage is on it.`;
    }
    case "FINALIZE": {
      if (!sym) return `Finalize ${run.status.toLowerCase()} for ${run.date}.`;
      const [td] = await tickerDays(t, run.date, sym);
      if (td?.status === "FINAL") return `${sym} close final (${td.finalBasis ?? "UNDISPUTED"}) at ${etTime(td.finalizedAt ?? run.startedAt)}.`;
      return `${sym} not final yet: ${td?.status ?? "no ticker-day"}${err ? ` (${err})` : ""}.`;
    }
    case "STRIKE_CRANK": {
      if (!sym) return `Strike crank ${run.status.toLowerCase()} for ${run.date}.`;
      return strikeLine(t, run.date, sym);
    }
    case "PRUNE":
    case "CLOSE_BOOK": {
      if (!sym) return `${run.job} ${run.status.toLowerCase()} for ${run.date}.`;
      const ms = await markets(t, run.date, sym);
      if (run.job === "CLOSE_BOOK") return `${sym} books closed: ${ms.filter((m) => m.book === null).length}/${ms.length}.`;
      return `${sym} resting orders pruned${run.status === "OK" ? "" : ` (${run.status.toLowerCase()}${err ? `: ${err}` : ""})`}.`;
    }
    case "RECONCILE":
      return reconcileLine(t, run.date);
    default:
      return `${run.job}${sym ? ` ${sym}` : ""} ${run.status.toLowerCase()}${err ? `: ${err}` : ""}.`;
  }
}

function recordedLine(td: TickerDay, windowS: number): string {
  const price = td.priceRaw != null && td.expo != null ? ` (official close ${dollars(rawToCents(td.priceRaw, td.expo))})` : "";
  const rec = td.recordedAt ?? td.closeTime;
  if (td.status === "PROVISIONAL") return `${td.symbol} recorded at ${etTime(rec)}${price}, provisional until ${etTime(rec + windowS)}.`;
  if (td.status === "DISPUTED") return `${td.symbol} recorded at ${etTime(rec)}${price}, disputed: waiting for the multisig.`;
  return `${td.symbol} recorded at ${etTime(rec)}${price}, final (${td.finalBasis ?? "UNDISPUTED"}).`;
}

async function strikeLine(t: AgentTools, date: string, sym: string): Promise<string> {
  const [[td], ms, open] = await Promise.all([tickerDays(t, date, sym), markets(t, date, sym), alerts(t, date, { symbol: sym, openOnly: true })]);
  const done = ms.filter((m) => m.status === "SETTLED" || m.status === "VOID");
  const head = td?.recordedAt ? `${sym} recorded at ${etTime(td.recordedAt)}, ${td.finalizedAt ? `final at ${etTime(td.finalizedAt)}, ` : ""}` : `${sym} `;
  let line = `${head}${done.length}/${ms.length} strikes settled`;
  const left = ms.filter((m) => !done.includes(m));
  if (left.length) {
    const refused = open.some((a) => a.code === "STRIKE_REFUSED" && a.symbol === sym);
    line += `; ${left.length} ${refused ? "waiting for the multisig (inside the confidence band)" : "still open"}: ${left.map((m) => dollars(m.strikeCents)).join(", ")}`;
  }
  return `${line}.`;
}

async function reconcileLine(t: AgentTools, date: string): Promise<string> {
  const [r] = await t.query(
    `SELECT missing_count, mismatch_count, invariant_breaks FROM reconcile_reports WHERE trading_date = $1::date ORDER BY id DESC LIMIT 1`,
    [date],
  );
  if (!r) return `Reconcile ${date}: no report yet.`;
  const [m, x, i] = [Number(r.missing_count), Number(r.mismatch_count), Number(r.invariant_breaks)];
  if (m + x + i === 0) return `Reconcile ${date}: clean.`;
  return `Reconcile ${date}: ${m} missing, ${x} mismatched, ${i} invariant breaks. Reconciliation agent is explaining the diff.`;
}

/** One status line per finished run of the day, in order (the fixture view of a whole day). */
export async function dayStatus(t: AgentTools, date: string): Promise<string[]> {
  const runs = (await jobRuns(t, date)).filter((r) => r.status !== "RUNNING");
  // One line per (job, symbol): the latest run says where that phase ended.
  const latest = new Map<string, JobRun>();
  for (const r of runs) latest.set(`${r.job}:${r.symbol ?? ""}`, r);
  const order = ["MORNING", "SETTLE", "FINALIZE", "STRIKE_CRANK", "PRUNE", "CLOSE_BOOK", "RECONCILE"];
  const list = [...latest.values()].sort((a, b) => order.indexOf(a.job) - order.indexOf(b.job) || (a.symbol ?? "").localeCompare(b.symbol ?? ""));
  const out: string[] = [];
  for (const r of list) out.push(await statusForRun(t, r));
  return out;
}

/** Called when a job run finishes: posts its status line. Returns the text. */
export async function onJobFinished(t: AgentTools, runId: string): Promise<string | null> {
  const run = await jobRun(t, runId);
  if (!run || run.status === "RUNNING") return null;
  const text = await statusForRun(t, run);
  await t.post(text);
  return text;
}
