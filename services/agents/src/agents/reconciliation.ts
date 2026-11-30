/**
 * MER-93: Reconciliation agent (agentic_architecture.md 2.2, 5). After the nightly RECONCILE,
 * if the latest report has a non-empty diff it explains it (which markets, which kind of drift),
 * opens one ticket for the root cause and triggers one idempotent gap backfill per affected
 * market through the admin API. The ticket is opened first and is unique per report, so running
 * the agent again on the same report backfills nothing twice. It never edits chain data or the
 * chain-derived tables: its DB role is ops_readonly and it has no write tool.
 */
import { markets } from "../common.js";
import { PolicyRefusal, type AgentTools } from "../policy.js";

export type RootCause = "INDEXER_GAP" | "PG_DRIFT" | "INVARIANT_BREAK";

export interface ReconcileExplanation {
  date: string;
  reportId: string | null;
  clean: boolean;
  rootCauses: RootCause[];
  note: string;
  markets: string[];
  backfills: { marketId: string; requestId: string }[];
  ticketOpened: boolean;
  alreadyHandled: boolean;
}

interface Diff {
  missingSignatures?: string[];
  missingFills?: string[];
  mismatchedFills?: string[];
  invariantBreaks?: string[];
}

export async function explainReconcile(t: AgentTools, date: string): Promise<ReconcileExplanation> {
  const out: ReconcileExplanation = { date, reportId: null, clean: true, rootCauses: [], note: "", markets: [], backfills: [], ticketOpened: false, alreadyHandled: false };
  const [r] = await t.query(`SELECT id::text, diff FROM reconcile_reports WHERE trading_date = $1::date ORDER BY id DESC LIMIT 1`, [date]);
  if (!r) {
    out.note = `No reconcile report for ${date} yet.`;
    return out;
  }
  out.reportId = String(r.id);
  const d = (r.diff ?? {}) as Diff;
  const missingSigs = d.missingSignatures ?? [];
  const missingFills = d.missingFills ?? [];
  const mismatched = d.mismatchedFills ?? [];
  const breaks = d.invariantBreaks ?? [];
  if (missingSigs.length + missingFills.length + mismatched.length + breaks.length === 0) {
    out.note = `Reconcile ${date}: clean.`;
    return out;
  }
  out.clean = false;

  // Which markets: PG fills / chain_events for known signatures, RPC for the rest.
  const sigs = [...new Set([...missingSigs, ...[...missingFills, ...mismatched].map((k) => k.split(":")[0]!)])];
  const dayMarkets = new Set((await markets(t, date)).map((m) => m.pda));
  const found = new Set<string>();
  if (sigs.length) {
    const rows = await t.query<{ m: string }>(
      `SELECT DISTINCT market_pda AS m FROM fills WHERE signature = ANY($1) UNION SELECT DISTINCT market_pda FROM chain_events WHERE signature = ANY($1) AND market_pda IS NOT NULL`,
      [sigs],
    );
    rows.forEach((x) => found.add(x.m));
    const known = new Set((await t.query<{ s: string }>(`SELECT DISTINCT signature AS s FROM chain_events WHERE signature = ANY($1)`, [sigs])).map((x) => x.s));
    for (const s of sigs.filter((x) => !known.has(x))) {
      try {
        const tx = await t.rpc<{ transaction?: { message?: { accountKeys?: (string | { pubkey: string })[] } } } | null>("getTransaction", [s, { encoding: "json", maxSupportedTransactionVersion: 0 }]);
        for (const k of tx?.transaction?.message?.accountKeys ?? []) {
          const key = typeof k === "string" ? k : k.pubkey;
          if (dayMarkets.has(key)) found.add(key);
        }
      } catch {
        /* RPC down: the ticket says which signatures were not attributed */
      }
    }
  }
  out.markets = [...found].sort();

  if (missingSigs.length || missingFills.length) out.rootCauses.push("INDEXER_GAP");
  if (mismatched.length) out.rootCauses.push("PG_DRIFT");
  if (breaks.length) out.rootCauses.push("INVARIANT_BREAK");
  const lines: string[] = [];
  if (missingSigs.length || missingFills.length) lines.push(`${missingSigs.length} program transaction(s) and ${missingFills.length} fill(s) are on chain but not in Postgres: the Indexer or PG Writer missed them (gap or dropped stream entry).`);
  if (mismatched.length) lines.push(`${mismatched.length} fill row(s) in Postgres differ from the chain (${mismatched.slice(0, 5).join(", ")}): the row was changed after it was written or the projector wrote it wrong.`);
  if (breaks.length) lines.push(`${breaks.length} on-chain invariant break(s): ${breaks.join("; ")}. A backfill does not fix this; it is a program-level incident.`);
  lines.push(out.markets.length ? `Affected markets: ${out.markets.join(", ")}.` : "No affected market could be attributed.");
  out.note = lines.join(" ");

  out.ticketOpened = await t.ticket({
    dedupeKey: `reconcile:${date}:${out.reportId}`,
    component: breaks.length ? "program" : "pg-writer",
    severity: breaks.length ? "PAGE" : "WARN",
    title: `Reconcile ${date}: ${out.rootCauses.join(", ")}`,
    body: { reportId: out.reportId, rootCauses: out.rootCauses, note: out.note, markets: out.markets, diff: d },
  });
  if (!out.ticketOpened) {
    out.alreadyHandled = true;
    return out;
  }
  if (!breaks.length || missingSigs.length + missingFills.length + mismatched.length > 0) {
    for (const m of out.markets) {
      try {
        const res = await t.backfill(m);
        out.backfills.push({ marketId: m, requestId: res.requestId });
      } catch (e) {
        if (e instanceof PolicyRefusal) throw e;
        out.note += ` Backfill for ${m} failed: ${(e as Error).message}.`;
      }
    }
  }
  await t.post(`Reconciliation ${date}: ${out.rootCauses.join(", ")}. ${out.backfills.length} idempotent backfill(s) requested, ticket opened.`);
  return out;
}
