/**
 * Ops agent runner (Phase 9). One process per agent (env AGENT), all built the same way: an
 * ops_readonly DB pool, an ops_audit pool for audit rows and tickets, a read-only Redis client,
 * a read-only RPC URL and an ops agent API token. No keypair is ever loaded (src/manifest.ts).
 *
 * Triggers, polled every POLL_S seconds (default 30):
 *   lifecycle-watch    each job_runs row that finished since the last poll
 *   incident           each new PAGE alert
 *   settlement-triage  every ticker-day of today that is OPEN past close + 5 min, PROVISIONAL in its
 *                      window, DISPUTED, or has a STRIKE_REFUSED alert (drafts are deduped per kind)
 *   market-ops         once at 08:45 ET on a trading day
 *   reconciliation     each new reconcile report
 *
 * Env: AGENT, AGENT_PG_URL, AUDIT_PG_URL, REDIS_URL, RPC_URL, API_URL, OPS_AGENT_TOKEN, TXB_URL,
 * HERMES_URL, HERMES_API_KEY, CLOSE_REF_URL, CLOSE_REF_KEY, DISPUTE_WALLET, STATUS_WEBHOOK, POLL_S.
 */
import { Redis } from "ioredis";
import pg from "pg";
import { handlePage } from "./agents/incident.js";
import { onJobFinished } from "./agents/lifecycleWatch.js";
import { checkMorning, MORNING_CHECK_MINUTES } from "./agents/marketOps.js";
import { explainReconcile } from "./agents/reconciliation.js";
import { triage } from "./agents/settlementTriage.js";
import { httpBackends, PgAudit } from "./backends.js";
import { etClock } from "./common.js";
import { AGENTS, AgentName, PolicyGate } from "./policy.js";

const env = (k: string, d?: string) => {
  const v = process.env[k] ?? d;
  if (v === undefined) throw new Error(`${k} is required`);
  return v;
};

const agent = env("AGENT") as AgentName;
if (!(AGENTS as readonly string[]).includes(agent)) throw new Error(`AGENT must be one of ${AGENTS.join(", ")}`);
const readPool = new pg.Pool({ connectionString: env("AGENT_PG_URL"), max: 3 });
const auditPool = new pg.Pool({ connectionString: env("AUDIT_PG_URL"), max: 2 });
const redis = new Redis(env("REDIS_URL"));
const gate = new PolicyGate({
  audit: new PgAudit(auditPool),
  backends: httpBackends({
    readPool, auditPool, redis, rpcUrl: env("RPC_URL"), apiUrl: env("API_URL"), opsToken: env("OPS_AGENT_TOKEN"),
    txbUrl: process.env.TXB_URL ?? "http://txb:8080", hermesUrl: process.env.HERMES_URL ?? "https://hermes.pyth.network", hermesApiKey: process.env.HERMES_API_KEY,
    closeRefUrl: process.env.CLOSE_REF_URL, closeRefKey: process.env.CLOSE_REF_KEY, statusWebhook: process.env.STATUS_WEBHOOK,
  }),
});
const pollS = Number(process.env.POLL_S ?? 30);
const nowS = () => Math.floor(Date.now() / 1000);

// Cursors start at "now": the agent reacts to what happens after it starts.
let lastRunId = 0;
let lastAlertId = 0;
let lastReportId = 0;
let morningCheckedFor = "";
/** Triage: `${symbol}:${date}:${status}` once drafts exist for it, and the last run per symbol. */
const drafted = new Set<string>();
const lastTriage = new Map<string, number>();
const TRIAGE_EVERY_S = 300;

async function init() {
  const q = async (sql: string) => Number((await readPool.query(sql)).rows[0]?.m ?? 0);
  lastRunId = await q("SELECT COALESCE(max(id), 0) AS m FROM job_runs WHERE finished_at IS NOT NULL");
  lastAlertId = await q("SELECT COALESCE(max(id), 0) AS m FROM alerts");
  lastReportId = await q("SELECT COALESCE(max(id), 0) AS m FROM reconcile_reports");
}

async function tick() {
  const t = gate.forAgent(agent);
  const { date, minutes } = etClock(nowS());
  switch (agent) {
    case "lifecycle-watch": {
      const rows = await t.query<{ id: string }>(`SELECT id::text FROM job_runs WHERE id > $1 AND finished_at IS NOT NULL ORDER BY id`, [lastRunId]);
      for (const r of rows) {
        await onJobFinished(t, r.id);
        lastRunId = Number(r.id);
      }
      break;
    }
    case "incident": {
      const rows = await t.query<{ id: string }>(`SELECT id::text FROM alerts WHERE id > $1 AND severity = 'PAGE' ORDER BY id`, [lastAlertId]);
      for (const r of rows) {
        await handlePage(t, r.id);
        lastAlertId = Number(r.id);
      }
      break;
    }
    case "settlement-triage": {
      const syms = await t.query<{ symbol: string; status: string }>(`SELECT symbol, status FROM ticker_days WHERE trading_date = $1::date`, [date]);
      for (const s of syms) {
        const key = `${s.symbol}:${date}:${s.status}`;
        if (drafted.has(key) || nowS() - (lastTriage.get(key) ?? 0) < TRIAGE_EVERY_S) continue;
        lastTriage.set(key, nowS());
        const res = await triage(t, { symbol: s.symbol, date, now: nowS(), disputeWallet: process.env.DISPUTE_WALLET || undefined });
        if (res.drafts.length) drafted.add(key);
      }
      break;
    }
    case "market-ops":
      if (minutes >= MORNING_CHECK_MINUTES && morningCheckedFor !== date) {
        await checkMorning(t, { now: nowS(), date });
        morningCheckedFor = date;
      }
      break;
    case "reconciliation": {
      const rows = await t.query<{ id: string; d: string }>(`SELECT id::text, to_char(trading_date, 'YYYY-MM-DD') AS d FROM reconcile_reports WHERE id > $1 ORDER BY id`, [lastReportId]);
      for (const r of rows) {
        await explainReconcile(t, r.d);
        lastReportId = Number(r.id);
      }
      break;
    }
  }
}

await init();
let stopping = false;
const loop = async () => {
  while (!stopping) {
    try {
      await tick();
    } catch (e) {
      console.error(JSON.stringify({ agent, error: (e as Error).message }));
    }
    await new Promise((r) => setTimeout(r, pollS * 1000));
  }
};
void loop();
const stop = async () => {
  stopping = true;
  await Promise.allSettled([readPool.end(), auditPool.end(), redis.quit()]);
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
