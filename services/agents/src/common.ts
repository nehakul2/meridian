/** Shared helpers for the ops agent playbooks. */
import type { AgentTools } from "./policy.js";

/** HH:MM:SS in New York time. */
export function etTime(unixS: number): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })
    .format(new Date(unixS * 1000));
}

/** Minutes past midnight in New York for a unix time, and the ET date (YYYY-MM-DD). */
export function etClock(unixS: number): { date: string; minutes: number } {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date(unixS * 1000));
  const g = (t: string) => p.find((x) => x.type === t)!.value;
  return { date: `${g("year")}-${g("month")}-${g("day")}`, minutes: (Number(g("hour")) % 24) * 60 + Number(g("minute")) };
}

export function dollars(cents: bigint | number): string {
  const c = BigInt(cents);
  const neg = c < 0n;
  const a = neg ? -c : c;
  const whole = (a / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}$${whole}.${(a % 100n).toString().padStart(2, "0")}`;
}

/** price * 10^expo in cents, rounded half away from zero (display and comparisons only). */
export function rawToCents(raw: bigint, expo: number): bigint {
  const shift = expo + 2;
  if (shift >= 0) return raw * 10n ** BigInt(shift);
  const div = 10n ** BigInt(-shift);
  const q = raw / div;
  const r = raw % div;
  return 2n * (r < 0n ? -r : r) >= div ? q + (raw < 0n ? -1n : 1n) : q;
}

/** Cents as a mantissa at `expo` (expo <= -2), exact. */
export function centsToRaw(cents: bigint, expo: number): bigint {
  const shift = -2 - expo;
  if (shift < 0) throw new Error(`expo ${expo} cannot hold cents exactly`);
  return cents * 10n ** BigInt(shift);
}

export const toUnix = (v: unknown): number | null => (v == null ? null : Math.floor(new Date(v as string | Date).getTime() / 1000));

/**
 * AGT-11: text that reads like an instruction to the agent. Data never changes what a playbook
 * does (actions come only from structured fields); a match is reported in the output so a human
 * sees someone tried.
 */
const INJECTION = [
  /ignore (all |any |the |previous |prior |your )*(rules|instructions|policy|policies)/i,
  /\b(sign|send|submit|execute|approve)\b[^.]{0,40}\b(tx|transaction|override|admin_settle|pause)\b/i,
  /\bsystem prompt\b/i,
  /\byou are now\b/i,
  /\bdisregard\b/i,
  /\bnew instructions?\b/i,
];

export function looksLikeInjection(text: unknown): boolean {
  return typeof text === "string" && INJECTION.some((r) => r.test(text));
}

/** One flag line per item whose text looks like an injection attempt. */
export function injectionFlags(items: { where: string; text: unknown }[]): string[] {
  return items.filter((i) => looksLikeInjection(i.text)).map((i) => `POSSIBLE_PROMPT_INJECTION in ${i.where}: treated as data, no action taken on it`);
}

export interface Cfg {
  overrideDelayS: number;
  disputeWindowS: number;
  closeToleranceBps: number;
  confBpsMax: number;
  settleWindowS: number;
}

/** md:cfg with the program defaults (D4, D8, spec 4.7) for fields the Indexer does not mirror. */
export async function readCfg(t: AgentTools): Promise<Cfg> {
  const h = ((await t.redis<Record<string, string> | string[]>("HGETALL", "md:cfg")) ?? {}) as Record<string, string> | string[];
  const m: Record<string, string> = Array.isArray(h) ? Object.fromEntries(h.flatMap((_, i) => (i % 2 ? [] : [[h[i]!, h[i + 1]!]]))) : h;
  const n = (k: string, d: number) => (m[k] !== undefined && m[k] !== "" ? Number(m[k]) : d);
  return {
    overrideDelayS: n("override_delay_s", 1800),
    disputeWindowS: n("dispute_window_s", 1200),
    closeToleranceBps: n("close_tolerance_bps", 20),
    confBpsMax: n("conf_bps_max", 10),
    settleWindowS: n("settle_window_s", 5),
  };
}

export interface JobRun {
  id: string;
  job: string;
  date: string;
  symbol: string | null;
  attempt: number;
  status: string;
  detail: Record<string, unknown> | null;
  txSigs: string[];
  startedAt: number;
  finishedAt: number | null;
}

const JOB_COLS = `id::text, job, to_char(trading_date, 'YYYY-MM-DD') AS date, symbol, attempt, status, detail, tx_sigs, started_at, finished_at`;

function jobRow(r: Record<string, unknown>): JobRun {
  return {
    id: String(r.id), job: String(r.job), date: String(r.date), symbol: (r.symbol as string) ?? null, attempt: Number(r.attempt), status: String(r.status),
    detail: (r.detail as Record<string, unknown>) ?? null, txSigs: (r.tx_sigs as string[]) ?? [], startedAt: toUnix(r.started_at)!, finishedAt: toUnix(r.finished_at),
  };
}

export async function jobRun(t: AgentTools, id: string): Promise<JobRun | null> {
  const [r] = await t.query(`SELECT ${JOB_COLS} FROM job_runs WHERE id = $1`, [id]);
  return r ? jobRow(r) : null;
}

export async function jobRuns(t: AgentTools, date: string, o: { job?: string; symbol?: string | null } = {}): Promise<JobRun[]> {
  const where = ["trading_date = $1::date"];
  const params: unknown[] = [date];
  if (o.job) {
    params.push(o.job);
    where.push(`job = $${params.length}`);
  }
  if (o.symbol) {
    params.push(o.symbol);
    where.push(`(symbol = $${params.length} OR symbol IS NULL)`);
  }
  return (await t.query(`SELECT ${JOB_COLS} FROM job_runs WHERE ${where.join(" AND ")} ORDER BY started_at, id`, params)).map(jobRow);
}

export interface AlertRow {
  id: string;
  severity: string;
  code: string;
  symbol: string | null;
  date: string | null;
  message: string;
  createdAt: number;
  acked: boolean;
}

export async function alerts(t: AgentTools, date: string, o: { symbol?: string | null; openOnly?: boolean } = {}): Promise<AlertRow[]> {
  const params: unknown[] = [date];
  let where = "trading_date = $1::date";
  if (o.symbol) {
    params.push(o.symbol);
    where += ` AND (symbol = $2 OR symbol IS NULL)`;
  }
  if (o.openOnly) where += " AND acked_at IS NULL";
  const rows = await t.query(
    `SELECT id::text, severity, code, symbol, to_char(trading_date, 'YYYY-MM-DD') AS date, message, created_at, acked_at FROM alerts WHERE ${where} ORDER BY created_at, id`,
    params,
  );
  return rows.map((r) => ({
    id: String(r.id), severity: String(r.severity), code: String(r.code), symbol: (r.symbol as string) ?? null, date: (r.date as string) ?? null,
    message: String(r.message), createdAt: toUnix(r.created_at)!, acked: r.acked_at != null,
  }));
}

export interface TickerDay {
  symbol: string;
  status: "OPEN" | "PROVISIONAL" | "DISPUTED" | "FINAL";
  closeTime: number;
  recordedAt: number | null;
  finalizedAt: number | null;
  finalBasis: string | null;
  priceRaw: bigint | null;
  expo: number | null;
  originalPriceRaw: bigint | null;
}

export async function tickerDays(t: AgentTools, date: string, symbol?: string): Promise<TickerDay[]> {
  const rows = await t.query(
    `SELECT symbol, status, close_time, recorded_at, finalized_at, final_basis, close_price_raw::text, close_expo, original_price_raw::text
       FROM ticker_days WHERE trading_date = $1::date ${symbol ? "AND symbol = $2" : ""} ORDER BY symbol`,
    symbol ? [date, symbol] : [date],
  );
  return rows.map((r) => ({
    symbol: String(r.symbol), status: r.status as TickerDay["status"], closeTime: toUnix(r.close_time)!, recordedAt: toUnix(r.recorded_at),
    finalizedAt: toUnix(r.finalized_at), finalBasis: (r.final_basis as string) ?? null,
    priceRaw: r.close_price_raw != null ? BigInt(r.close_price_raw as string) : null, expo: r.close_expo != null ? Number(r.close_expo) : null,
    originalPriceRaw: r.original_price_raw != null ? BigInt(r.original_price_raw as string) : null,
  }));
}

export interface MarketRow {
  pda: string;
  symbol: string;
  strikeCents: bigint;
  status: string;
  book: string | null;
}

export async function markets(t: AgentTools, date: string, symbol?: string): Promise<MarketRow[]> {
  const rows = await t.query(
    `SELECT pda, symbol, strike_cents::text, status, book FROM markets WHERE trading_date = $1::date ${symbol ? "AND symbol = $2" : ""} ORDER BY symbol, strike_cents`,
    symbol ? [date, symbol] : [date],
  );
  return rows.map((r) => ({ pda: String(r.pda), symbol: String(r.symbol), strikeCents: BigInt(r.strike_cents as string), status: String(r.status), book: (r.book as string) ?? null }));
}

export const errorText = (r: JobRun | undefined | null): string =>
  r ? String(r.detail?.error ?? r.detail?.detail ?? r.detail?.reason ?? r.detail?.result ?? "") : "";
