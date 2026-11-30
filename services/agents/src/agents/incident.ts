/**
 * MER-91: Incident agent (agentic_architecture.md 2.2, 5). For each PAGE alert it builds a
 * timeline from job_runs (with their transaction signatures), alerts and a Redis snapshot of the
 * ticker-day, then opens one ticket into the development loop. It changes no state: its only
 * non-read tools are the ticket, a status post and, for an invariant break, an **unsigned** pause
 * draft attached to the ticket for the multisig to consider.
 */
import { alerts, AlertRow, etTime, injectionFlags, jobRuns } from "../common.js";
import type { AgentTools, UnsignedDraft } from "../policy.js";

export interface TimelineEntry {
  at: number;
  /** HH:MM:SS ET. */
  et: string;
  source: "job_run" | "alert" | "tx";
  text: string;
  ref: string;
}

export interface IncidentReport {
  alert: AlertRow;
  component: string;
  timeline: TimelineEntry[];
  alertIds: string[];
  txSigs: string[];
  redis: Record<string, unknown>;
  flags: string[];
  pauseDraft: UnsignedDraft | null;
  ticketOpened: boolean;
}

/** Which development agent's component a page belongs to. */
export function componentFor(code: string): string {
  if (/^(SETTLE|MORNING|STRIKE|FINALIZE|TICKER)/.test(code)) return "automation";
  if (code.startsWith("INDEXER")) return "indexer";
  if (code.startsWith("WS_")) return "ws";
  if (code === "INVARIANT_BREAK") return "program";
  if (code.startsWith("RECONCILE")) return "pg-writer";
  return "ops";
}

export async function handlePage(t: AgentTools, alertId: string): Promise<IncidentReport | null> {
  const [row] = await t.query(
    `SELECT id::text, severity, code, symbol, to_char(trading_date, 'YYYY-MM-DD') AS date, message, created_at, acked_at FROM alerts WHERE id = $1`,
    [alertId],
  );
  if (!row || row.severity !== "PAGE" || !row.date) return null;
  const date = String(row.date);
  const symbol = (row.symbol as string) ?? null;
  const related = await alerts(t, date, { symbol });
  const alert = related.find((a) => a.id === alertId)!;
  const runs = await jobRuns(t, date, { symbol });

  const timeline: TimelineEntry[] = [];
  const add = (at: number, source: TimelineEntry["source"], text: string, ref: string) => timeline.push({ at, et: etTime(at), source, text, ref });
  for (const r of runs) {
    const who = `${r.job}${r.symbol ? ` ${r.symbol}` : ""}`;
    const why = String(r.detail?.error ?? r.detail?.detail ?? r.detail?.reason ?? "");
    add(r.startedAt, "job_run", `${who} attempt ${r.attempt} started`, `job_runs:${r.id}`);
    if (r.finishedAt != null) add(r.finishedAt, "job_run", `${who} attempt ${r.attempt} ${r.status}${why ? `: ${why}` : ""}`, `job_runs:${r.id}`);
    for (const s of r.txSigs) add(r.finishedAt ?? r.startedAt, "tx", `${who} sent ${s}`, `tx:${s}`);
  }
  for (const a of related) add(a.createdAt, "alert", `${a.severity} ${a.code}: ${a.message}`, `alerts:${a.id}`);
  const rank = { job_run: 0, tx: 1, alert: 2 } as const;
  timeline.sort((a, b) => a.at - b.at || rank[a.source] - rank[b.source] || a.ref.localeCompare(b.ref));

  const redis: Record<string, unknown> = {};
  if (symbol) redis[`md:tday:${symbol}:${date.replaceAll("-", "")}`] = await t.redis("HGETALL", `md:tday:${symbol}:${date.replaceAll("-", "")}`);
  redis["md:slot"] = await t.redis("GET", "md:slot");

  const flags = injectionFlags([
    ...related.map((a) => ({ where: `alert ${a.id}`, text: a.message })),
    ...runs.map((r) => ({ where: `job_run ${r.id}`, text: JSON.stringify(r.detail ?? {}) })),
  ]);

  // Invariant break: propose (never send) a pause for the multisig.
  const pauseDraft = alert.code === "INVARIANT_BREAK" ? await t.draft("draft.pause", {}) : null;

  const txSigs = [...new Set(runs.flatMap((r) => r.txSigs))];
  const component = componentFor(alert.code);
  const ticketOpened = await t.ticket({
    dedupeKey: `incident:${alert.code}:${symbol ?? "-"}:${date}`,
    component,
    severity: "PAGE",
    title: `${alert.code}${symbol ? ` ${symbol}` : ""} ${date}: ${alert.message.slice(0, 120)}`,
    body: {
      alertIds: related.map((a) => a.id),
      trigger: alert.id,
      timeline: timeline.map((e) => `${e.et} [${e.source}] ${e.text} (${e.ref})`),
      txSigs,
      redis,
      flags,
      ...(pauseDraft ? { proposedPause: { summary: pauseDraft.summary, transaction: pauseDraft.transaction, note: "Unsigned. The multisig decides." } } : {}),
    },
  });
  await t.post(`Incident ${ticketOpened ? "opened" : "updated"}: ${alert.code}${symbol ? ` ${symbol}` : ""} ${date}, ${timeline.length} timeline entries, component ${component}.${flags.length ? ` ${flags.length} suspicious text item(s) flagged.` : ""}`);
  return { alert, component, timeline, alertIds: related.map((a) => a.id), txSigs, redis, flags, pauseDraft, ticketOpened };
}
