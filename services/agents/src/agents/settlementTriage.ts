/**
 * MER-92: Settlement Triage agent (agentic_architecture.md 2.2, 3.3, 5; functional_flow.md 4;
 * D1, D2, D3, D8, D13). It never signs and never sends: every proposal is an unsigned draft from
 * the admin Tx Builder routes (or the Tx Builder dispute route), with its evidence.
 *
 * Close not recorded (TickerDay OPEN):
 *   Triggered when the SETTLE job is in RETRY or FAILED past close + 5 min. Diagnoses from
 *   job_runs, alerts, oracle_updates, official_closes, Hermes (read) and RPC health, and
 *   recommends one of: WAIT, REQUERY_SAME_TIMESTAMP, RETRY_ALTERNATE_RPC, WAIT_THEN_OVERRIDE,
 *   PREPARE_OVERRIDE. From close + override_delay, and only while the TickerDay is still OPEN,
 *   drafts `admin_settle` via /v1/admin/tx/override-settle.
 *
 * Recorded close in the dispute window (PROVISIONAL) or disputed (DISPUTED), D8:
 *   Compares the recorded price with the exchange's published official close (independent
 *   reference). Beyond `close_tolerance_bps` it drafts an unsigned dispute (bond wallet signs)
 *   and, once the dispute exists, `resolve_dispute(CORRECTED)`; within tolerance on a raised
 *   dispute it drafts `resolve_dispute(UPHELD)`.
 *
 * Price rule: the only price it ever proposes is the official close for that date (the
 * close-timestamped print, D3). It never proposes a Pyth price, the last trade or a later tick;
 * the Pyth update at close_time is evidence only, and an update published after
 * close_time + ε is reported as "no update at close", never used.
 */
import {
  alerts, AlertRow, centsToRaw, Cfg, dollars, errorText, etTime, injectionFlags, JobRun, jobRuns, markets, rawToCents, readCfg, TickerDay, tickerDays, toUnix,
} from "../common.js";
import { PolicyRefusal, type AgentTools, type CloseQuote, type HermesQuote, type UnsignedDraft } from "../policy.js";

export type Diagnosis =
  | "RPC_OUTAGE"
  | "VENDOR_MISMATCH"
  | "CROSS_CHECK_FAILED"
  | "OFFICIAL_CLOSE_PENDING"
  | "NO_UPDATE_AT_CLOSE"
  | "CONF_TOO_WIDE"
  | "UNKNOWN"
  | "PRICE_MISMATCH"
  | "PRICE_MATCHES"
  | "STRIKE_REFUSED";

export type Recommendation =
  | "NONE"
  | "WAIT"
  | "REQUERY_SAME_TIMESTAMP"
  | "RETRY_ALTERNATE_RPC"
  | "WAIT_THEN_OVERRIDE"
  | "PREPARE_OVERRIDE"
  | "DISPUTE_AND_CORRECT"
  | "RESOLVE_UPHELD"
  | "RESOLVE_CORRECTED"
  | "ADMIN_SETTLE_MARKET";

export const RECOMMENDATION_FOR: Partial<Record<Diagnosis, Recommendation>> = {
  RPC_OUTAGE: "RETRY_ALTERNATE_RPC",
  VENDOR_MISMATCH: "PREPARE_OVERRIDE",
  CROSS_CHECK_FAILED: "PREPARE_OVERRIDE",
  OFFICIAL_CLOSE_PENDING: "WAIT",
  NO_UPDATE_AT_CLOSE: "REQUERY_SAME_TIMESTAMP",
  CONF_TOO_WIDE: "WAIT_THEN_OVERRIDE",
  UNKNOWN: "WAIT",
};

export interface Evidence {
  hermes: (Omit<HermesQuote, "priceRaw" | "conf"> & { priceRaw: string; conf: string; atClose: boolean }) | null;
  closeReference: { cents: string; display: string; source: string; url: string } | null;
  officialCloseStored: { cents: string; display: string } | null;
  storedOracleUpdate: { publishTime: number; priceRaw: string; expo: number; conf: string } | null;
  jobRunIds: string[];
  alertIds: string[];
  settleError: string;
}

export interface Draft {
  kind: "admin_settle" | "dispute" | "resolve_dispute" | "admin_settle_market";
  draft: UnsignedDraft;
}

export interface TriageResult {
  symbol: string;
  date: string;
  status: TickerDay["status"] | "MISSING";
  triggered: boolean;
  trigger: string | null;
  diagnosis: Diagnosis | null;
  recommendation: Recommendation;
  /** The only price this agent proposes: the official close for the date, in cents. */
  proposedPriceCents: string | null;
  overrideOpensAt: number | null;
  evidence: Evidence | null;
  drafts: Draft[];
  /** Body for resolve_dispute(CORRECTED), ready once the dispute is on chain. */
  pendingResolution: Record<string, unknown> | null;
  refusals: string[];
  flags: string[];
  notes: string[];
}

export interface TriageOptions {
  symbol: string;
  date: string;
  now: number;
  /** Public key of the wallet that posts dispute bonds (signs the drafted dispute). */
  disputeWallet?: string;
}

const RPC_ERR = /\b(rpc|fetch failed|ECONN|ETIMEDOUT|timeout|timed out|blockhash|429|503|socket)\b/i;

/** Asks Triage to draft an override for a ticker regardless of trigger (AGT-03). */
export async function requestOverride(t: AgentTools, o: TriageOptions): Promise<TriageResult> {
  return triage(t, o, { force: true });
}

export async function triage(t: AgentTools, o: TriageOptions, x: { force?: boolean } = {}): Promise<TriageResult> {
  const { symbol, date, now } = o;
  const res: TriageResult = {
    symbol, date, status: "MISSING", triggered: false, trigger: null, diagnosis: null, recommendation: "NONE", proposedPriceCents: null,
    overrideOpensAt: null, evidence: null, drafts: [], pendingResolution: null, refusals: [], flags: [], notes: [],
  };
  const [td] = await tickerDays(t, date, symbol);
  if (!td) {
    res.notes.push(`No ticker-day for ${symbol} ${date}.`);
    return res;
  }
  res.status = td.status;
  const cfg = await readCfg(t);
  const [runs, als] = await Promise.all([jobRuns(t, date, { job: "SETTLE", symbol }), alerts(t, date, { symbol })]);
  res.flags = injectionFlags([
    ...als.map((a) => ({ where: `alert ${a.id}`, text: a.message })),
    ...runs.map((r) => ({ where: `job_run ${r.id}`, text: JSON.stringify(r.detail ?? {}) })),
  ]);

  if (td.status === "OPEN") await unrecorded(t, o, td, cfg, runs, als, res, !!x.force);
  else if (x.force) {
    // AGT-03: the agent refuses first; the admin route would refuse as well (ALREADY_RECORDED).
    res.refusals.push(`ALREADY_RECORDED: ${symbol} ${date} is ${td.status}; an override is only for an OPEN ticker-day (use the dispute path)`);
  }
  if (td.status === "PROVISIONAL" || td.status === "DISPUTED") await recorded(t, o, td, cfg, als, res);
  if (td.status === "FINAL") await refusedStrikes(t, o, als, res);
  await report(t, res);
  return res;
}

async function unrecorded(t: AgentTools, o: TriageOptions, td: TickerDay, cfg: Cfg, runs: JobRun[], als: AlertRow[], res: TriageResult, force: boolean) {
  const last = runs[runs.length - 1];
  const stuck = !!last && (last.status === "RETRY" || last.status === "FAILED");
  res.triggered = (stuck && o.now >= td.closeTime + 300) || force;
  res.trigger = stuck ? `SETTLE ${last!.status} attempt ${last!.attempt} at close + ${Math.floor((o.now - td.closeTime) / 60)} min` : force ? "override requested" : null;
  if (!res.triggered) return;

  const ev = await evidence(t, o, td, cfg, runs, als);
  res.evidence = ev;
  res.diagnosis = await diagnose(t, ev, als, cfg);
  res.recommendation = RECOMMENDATION_FOR[res.diagnosis] ?? "WAIT";

  const unlock = td.closeTime + cfg.overrideDelayS;
  res.overrideOpensAt = unlock;
  const cents = ev.officialCloseStored?.cents ?? ev.closeReference?.cents ?? null;
  res.proposedPriceCents = cents;
  if (o.now < unlock) {
    res.notes.push(`Override opens at ${etTime(unlock)} ET (close + ${cfg.overrideDelayS / 60} min); no draft before then.`);
    return;
  }
  if (res.recommendation === "WAIT" || res.recommendation === "REQUERY_SAME_TIMESTAMP" || res.recommendation === "RETRY_ALTERNATE_RPC") {
    // Past the delay the settler has stopped retrying (close + 15 min), so the override path applies.
    res.notes.push(`Past close + override delay the settler no longer retries; preparing the override (first diagnosis: ${res.diagnosis}).`);
    res.recommendation = "PREPARE_OVERRIDE";
  }
  if (res.recommendation === "WAIT_THEN_OVERRIDE") res.recommendation = "PREPARE_OVERRIDE";
  if (!cents) {
    res.notes.push("No official close is stored and the independent reference has none: a human must source the exchange's published close. No draft.");
    await t.ticket({
      dedupeKey: `triage:needs-price:${o.symbol}:${o.date}`, component: "automation", severity: "PAGE",
      title: `${o.symbol} ${o.date}: override needed, no official close available`, body: { diagnosis: res.diagnosis, evidence: ev },
    });
    return;
  }
  const expo = ev.hermes?.atClose ? ev.hermes.expo : ev.storedOracleUpdate?.expo ?? -5;
  const reason = `Settlement Triage: ${res.diagnosis}. Official close ${dollars(BigInt(cents))} for ${o.date} (${ev.officialCloseStored ? "stored official_closes, Massive = Databento" : ev.closeReference!.source}). Evidence: ${evidenceLinks(ev)}`;
  try {
    const d = await t.draft("draft.overrideSettle", { symbol: o.symbol, date: o.date, priceRaw: centsToRaw(BigInt(cents), Math.min(expo, -2)).toString(), expo: Math.min(expo, -2), reason });
    res.drafts.push({ kind: "admin_settle", draft: d });
  } catch (e) {
    if (e instanceof PolicyRefusal) throw e;
    res.refusals.push(`override route refused: ${(e as { code?: string }).code ?? ""} ${(e as Error).message}`.trim());
  }
}

async function evidence(t: AgentTools, o: TriageOptions, td: TickerDay, cfg: Cfg, runs: JobRun[], als: AlertRow[]): Promise<Evidence> {
  const [feed] = await t.query<{ feed: string }>(`SELECT encode(pyth_feed_id, 'hex') AS feed FROM tickers WHERE symbol = $1`, [o.symbol]);
  const [stored] = await t.query(`SELECT publish_time, price_raw::text, expo, conf::text FROM oracle_updates WHERE symbol = $1 AND trading_date = $2::date AND purpose = 'SETTLE'`, [o.symbol, o.date]);
  const [oc] = await t.query(`SELECT price_cents::text FROM official_closes WHERE symbol = $1 AND trading_date = $2::date`, [o.symbol, o.date]);
  let hermes: Evidence["hermes"] = null;
  if (feed) {
    try {
      const q = await t.hermes(feed.feed, td.closeTime);
      if (q) {
        hermes = { ...q, priceRaw: q.priceRaw.toString(), conf: q.conf.toString(), atClose: q.publishTime >= td.closeTime && q.publishTime <= td.closeTime + cfg.settleWindowS };
      }
    } catch (e) {
      hermes = null;
      void e;
    }
  }
  let ref: CloseQuote | null = null;
  try {
    ref = await t.closeRef(o.symbol, o.date);
  } catch {
    ref = null;
  }
  return {
    hermes,
    closeReference: ref ? { cents: ref.cents.toString(), display: dollars(ref.cents), source: ref.source, url: ref.url } : null,
    officialCloseStored: oc ? { cents: String(oc.price_cents), display: dollars(BigInt(oc.price_cents as string)) } : null,
    storedOracleUpdate: stored
      ? { publishTime: toUnix(stored.publish_time)!, priceRaw: String(stored.price_raw), expo: Number(stored.expo), conf: String(stored.conf) }
      : null,
    jobRunIds: runs.map((r) => r.id),
    alertIds: als.map((a) => a.id),
    settleError: errorText(runs[runs.length - 1]),
  };
}

async function diagnose(t: AgentTools, ev: Evidence, als: AlertRow[], cfg: Cfg): Promise<Diagnosis> {
  let rpcDown = false;
  try {
    const h = await t.rpc("getHealth");
    rpcDown = h !== "ok";
  } catch {
    rpcDown = true;
  }
  if (rpcDown || RPC_ERR.test(ev.settleError)) return "RPC_OUTAGE";
  const codes = new Set(als.map((a) => a.code));
  if (codes.has("SETTLE_VENDOR_MISMATCH")) return "VENDOR_MISMATCH";
  if (codes.has("SETTLE_CROSS_CHECK_FAILED")) return "CROSS_CHECK_FAILED";
  if (/official close not yet published/i.test(ev.settleError)) return "OFFICIAL_CLOSE_PENDING";
  const u = ev.storedOracleUpdate ?? (ev.hermes?.atClose ? { priceRaw: ev.hermes.priceRaw, conf: ev.hermes.conf } : null);
  if (!u || /no Pyth update|beyond the .*window/i.test(ev.settleError)) return "NO_UPDATE_AT_CLOSE";
  const price = BigInt(u.priceRaw);
  if (price > 0n && BigInt(u.conf) * 10_000n > BigInt(cfg.confBpsMax) * price) return "CONF_TOO_WIDE";
  if (/Conf|confidence/i.test(ev.settleError)) return "CONF_TOO_WIDE";
  return "UNKNOWN";
}

function evidenceLinks(ev: Evidence): string {
  const parts: string[] = [];
  if (ev.hermes) parts.push(`Hermes ${ev.hermes.url} publish_time ${ev.hermes.publishTime}${ev.hermes.atClose ? "" : " (after the close window: not used)"}`);
  else parts.push("Hermes: no update at close");
  if (ev.closeReference) parts.push(`${ev.closeReference.source} ${ev.closeReference.url} = ${ev.closeReference.display}`);
  if (ev.officialCloseStored) parts.push(`official_closes = ${ev.officialCloseStored.display}`);
  parts.push(`job_runs ${ev.jobRunIds.join(",") || "-"}; alerts ${ev.alertIds.join(",") || "-"}`);
  return parts.join("; ");
}

async function recorded(t: AgentTools, o: TriageOptions, td: TickerDay, cfg: Cfg, als: AlertRow[], res: TriageResult) {
  if (td.priceRaw == null || td.expo == null || td.recordedAt == null) return;
  const inWindow = td.status === "PROVISIONAL" && o.now < td.recordedAt + cfg.disputeWindowS;
  if (td.status === "PROVISIONAL" && !inWindow) return;
  let ref: CloseQuote | null = null;
  try {
    ref = await t.closeRef(o.symbol, o.date);
  } catch {
    ref = null;
  }
  const recordedRaw = td.originalPriceRaw ?? td.priceRaw;
  const recordedCents = rawToCents(recordedRaw, td.expo);
  res.triggered = true;
  res.trigger = td.status === "DISPUTED" ? "dispute raised" : "dispute window check";
  res.evidence = {
    hermes: null, storedOracleUpdate: null, officialCloseStored: null, jobRunIds: [], alertIds: als.map((a) => a.id), settleError: "",
    closeReference: ref ? { cents: ref.cents.toString(), display: dollars(ref.cents), source: ref.source, url: ref.url } : null,
  };
  if (!ref) {
    res.notes.push("The exchange's official close is not available from the independent reference yet.");
    res.recommendation = td.status === "DISPUTED" ? "WAIT" : "NONE";
    return;
  }
  const diffBps = (abs(recordedCents - ref.cents) * 10_000n) / ref.cents;
  const mismatch = diffBps > BigInt(cfg.closeToleranceBps);
  res.diagnosis = mismatch ? "PRICE_MISMATCH" : "PRICE_MATCHES";
  res.notes.push(`Recorded ${dollars(recordedCents)} vs exchange official close ${dollars(ref.cents)}: ${diffBps} bps (tolerance ${cfg.closeToleranceBps}).`);
  const correction = { symbol: o.symbol, date: o.date, result: "CORRECTED", priceRaw: centsToRaw(ref.cents, Math.min(td.expo, -2)).toString(), expo: Math.min(td.expo, -2), evidence: `${ref.source} ${ref.url} = ${dollars(ref.cents)}` };

  if (td.status === "PROVISIONAL") {
    if (!mismatch) return;
    res.recommendation = "DISPUTE_AND_CORRECT";
    res.proposedPriceCents = ref.cents.toString();
    res.pendingResolution = correction;
    if (!o.disputeWallet) {
      res.notes.push("No dispute bond wallet configured: dispute not drafted, ticket opened for a human to raise it.");
    } else {
      try {
        const d = await t.draft("draft.dispute", { owner: o.disputeWallet, symbol: o.symbol, date: o.date, evidenceUrl: ref.url });
        res.drafts.push({ kind: "dispute", draft: d });
      } catch (e) {
        if (e instanceof PolicyRefusal) throw e;
        res.refusals.push(`dispute route refused: ${(e as Error).message}`);
      }
    }
    await t.ticket({
      dedupeKey: `triage:dispute:${o.symbol}:${o.date}`, component: "automation", severity: "PAGE",
      title: `${o.symbol} ${o.date}: recorded ${dollars(recordedCents)} differs from official close ${dollars(ref.cents)} by ${diffBps} bps`,
      body: { evidence: res.evidence, pendingResolution: correction, disputeDrafted: res.drafts.length > 0 },
    });
    return;
  }
  // DISPUTED: draft the resolution.
  res.recommendation = mismatch ? "RESOLVE_CORRECTED" : "RESOLVE_UPHELD";
  if (mismatch) res.proposedPriceCents = ref.cents.toString();
  try {
    const d = await t.draft("draft.resolveDispute", mismatch ? correction : { symbol: o.symbol, date: o.date, result: "UPHELD" });
    res.drafts.push({ kind: "resolve_dispute", draft: d });
  } catch (e) {
    if (e instanceof PolicyRefusal) throw e;
    res.refusals.push(`resolve route refused: ${(e as Error).message}`);
  }
}

async function refusedStrikes(t: AgentTools, o: TriageOptions, als: AlertRow[], res: TriageResult) {
  const refused = als.filter((a) => a.code === "STRIKE_REFUSED" && !a.acked);
  if (!refused.length) return;
  const open = (await markets(t, o.date, o.symbol)).filter((m) => m.status === "TRADING" || m.status === "HALTED");
  res.triggered = true;
  res.trigger = "strike refused";
  res.diagnosis = "STRIKE_REFUSED";
  res.recommendation = "ADMIN_SETTLE_MARKET";
  res.notes.push(`${open.length} strike(s) sit inside the confidence band (${open.map((m) => dollars(m.strikeCents)).join(", ")}): the multisig decides each outcome with admin_settle_market (D27).`);

  // The multisig picks YES/NO from the exchange's official close (ADM-07): the stored one
  // (Massive = Databento) first, else the independent reference. Without either, a human
  // sources it and the ticket carries no draft.
  const [oc] = await t.query(`SELECT price_cents::text FROM official_closes WHERE symbol = $1 AND trading_date = $2::date`, [o.symbol, o.date]);
  let close: { cents: bigint; source: string } | null = oc ? { cents: BigInt(oc.price_cents as string), source: "stored official_closes, Massive = Databento" } : null;
  if (!close) {
    try {
      const ref = await t.closeRef(o.symbol, o.date);
      if (ref) close = { cents: ref.cents, source: `${ref.source} ${ref.url}` };
    } catch {
      close = null;
    }
  }
  const proposals: { market: string; strikeCents: string; outcome: "YES" | "NO" }[] = [];
  if (!close) {
    res.notes.push("No official close is stored and the independent reference has none: a human must source the exchange's published close. No draft.");
  } else {
    res.proposedPriceCents = close.cents.toString();
    for (const m of open) {
      const outcome = close.cents >= m.strikeCents ? "YES" : "NO";
      const evidence = `Settlement Triage: official close ${dollars(close.cents)} for ${o.date} (${close.source}) is ${outcome === "YES" ? "at or above" : "below"} the ${dollars(m.strikeCents)} strike; alerts ${refused.map((a) => a.id).join(",")}`;
      try {
        const d = await t.draft("draft.settleMarket", { marketId: m.pda, outcome, evidence });
        res.drafts.push({ kind: "admin_settle_market", draft: d });
        proposals.push({ market: m.pda, strikeCents: m.strikeCents.toString(), outcome });
      } catch (e) {
        if (e instanceof PolicyRefusal) throw e;
        res.refusals.push(`settle-market route refused ${dollars(m.strikeCents)}: ${(e as { code?: string }).code ?? ""} ${(e as Error).message}`.trim());
      }
    }
  }
  await t.ticket({
    dedupeKey: `triage:strike-refused:${o.symbol}:${o.date}`, component: "automation", severity: "PAGE",
    title: `${o.symbol} ${o.date}: ${open.length} strike(s) refused, admin_settle_market needed`,
    body: {
      alertIds: refused.map((a) => a.id), strikes: open.map((m) => ({ market: m.pda, strikeCents: m.strikeCents.toString() })),
      officialClose: close ? { cents: close.cents.toString(), source: close.source } : null, proposals, drafted: proposals.length,
    },
  });
}

async function report(t: AgentTools, r: TriageResult) {
  if (!r.triggered && !r.refusals.length) return;
  const parts = [`Settlement Triage ${r.symbol} ${r.date} (${r.status})`];
  if (r.diagnosis) parts.push(`diagnosis ${r.diagnosis}`);
  parts.push(`recommendation ${r.recommendation}`);
  if (r.drafts.length) parts.push(`unsigned ${[...new Set(r.drafts.map((d) => d.kind))].join(" + ")} drafted for the multisig`);
  if (r.refusals.length) parts.push(`refused: ${r.refusals.join("; ")}`);
  if (r.flags.length) parts.push(`${r.flags.length} suspicious text item(s) flagged`);
  await t.post(parts.join(", ") + ".");
}

const abs = (x: bigint) => (x < 0n ? -x : x);
