/**
 * Test environment for the ops agents: a fresh Postgres database with every migration (so the
 * agents read through the real `ops_readonly` grants and audit through `ops_audit`), a throwaway
 * Redis, and fake HTTP-side backends (RPC, Hermes, close reference, admin API, Tx Builder) that
 * record every call. TEST_DATABASE_URL / TEST_REDIS_URL in CI; local binaries otherwise.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Redis } from "ioredis";
import pg from "pg";
import { httpBackends, PgAudit } from "../../../services/agents/src/backends.js";
import {
  AgentName, Backends, CloseQuote, HermesQuote, MemoryAudit, PolicyGate, Ticket,
} from "../../../services/agents/src/policy.js";
import { b58encode } from "../../../services/shared/src/base58.js";

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "../../../db/migrations");

function pgBin(): string | null {
  const base = "/usr/lib/postgresql";
  if (!existsSync(base)) return null;
  const v = readdirSync(base).sort().pop();
  const dir = v ? join(base, v, "bin") : null;
  return dir && existsSync(join(dir, "pg_ctl")) ? dir : null;
}

function localPg(): { url: string; stop(): void } | null {
  const bin = pgBin();
  if (!bin) return null;
  const asRoot = process.getuid?.() === 0;
  const run = (cmd: string, args: string[]) =>
    asRoot ? execFileSync("runuser", ["-u", "postgres", "--", join(bin, cmd), ...args], { stdio: "pipe" }) : execFileSync(join(bin, cmd), args, { stdio: "pipe" });
  try {
    const dir = mkdtempSync(join(tmpdir(), "meridian-agents-"));
    chmodSync(dir, 0o777);
    const data = join(dir, "data");
    const port = 20000 + Math.floor(Math.random() * 20000);
    run("initdb", ["-D", data, "-A", "trust", "-U", "postgres", "--no-sync"]);
    run("pg_ctl", ["-D", data, "-l", join(dir, "log"), "-w", "-o", `-p ${port} -k ${dir} -c fsync=off -c listen_addresses=localhost`, "start"]);
    return {
      url: `postgres://postgres@localhost:${port}/postgres`,
      stop() {
        try {
          run("pg_ctl", ["-D", data, "-m", "immediate", "stop"]);
        } catch {
          /* already stopped */
        }
      },
    };
  } catch {
    return null;
  }
}

async function localRedis(): Promise<{ url: string; stop(): void } | null> {
  if (process.env.TEST_REDIS_URL) return { url: process.env.TEST_REDIS_URL, stop() {} };
  if (spawnSync("redis-server", ["--version"]).status !== 0) return null;
  const port = 21000 + Math.floor(Math.random() * 20000);
  const proc = spawn("redis-server", ["--port", String(port), "--save", "", "--appendonly", "no", "--bind", "127.0.0.1"], { stdio: "ignore" });
  const url = `redis://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    const c = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
    try {
      await c.connect();
      await c.ping();
      await c.quit();
      return { url, stop: () => proc.kill("SIGKILL") };
    } catch {
      c.disconnect();
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  proc.kill("SIGKILL");
  return null;
}

export interface Fakes {
  rpcHealthy: boolean;
  /** Hermes answer per target time (null = no update). */
  hermes: HermesQuote | null;
  closeRef: CloseQuote | null;
  /** Every HTTP-side call, in order. */
  calls: { backend: string; path: string; body?: unknown }[];
  posts: { agent: AgentName; text: string }[];
  /** Admin route refusals to simulate: path -> { status, code, message }. */
  refuse: Record<string, { status: number; code: string; message: string }>;
  rpcTx: Record<string, unknown>;
}

export interface Env {
  /** Superuser pool: test setup only (the agents never get it). */
  admin: pg.Pool;
  /** Connected as ops_readonly / ops_audit, exactly what the agent processes get. */
  readPool: pg.Pool;
  auditPool: pg.Pool;
  redis: Redis;
  fakes: Fakes;
  audit: MemoryAudit;
  gate: PolicyGate;
  /** Every audit row also lands in agent_audit through ops_audit. */
  stop(): Promise<void>;
  reset(): Promise<void>;
}

/** An unsigned v0 transaction: one zero signature slot, then a message stub. */
export function unsignedTx(): string {
  return Buffer.concat([Buffer.from([1]), Buffer.alloc(64), Buffer.from([0x80, 1, 0, 0]), randomBytes(40)]).toString("base64");
}

export function signedTx(): string {
  return Buffer.concat([Buffer.from([1]), randomBytes(64), Buffer.from([0x80, 1, 0, 0])]).toString("base64");
}

export class FakeApiError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

export async function startEnv(): Promise<Env | null> {
  const server = process.env.TEST_DATABASE_URL ? { url: process.env.TEST_DATABASE_URL, stop() {} } : localPg();
  const rs = await localRedis();
  if (!server || !rs) {
    if (process.env.REQUIRE_PG) throw new Error("REQUIRE_PG is set but Postgres or Redis is missing (set TEST_DATABASE_URL and TEST_REDIS_URL)");
    server?.stop();
    rs?.stop();
    return null;
  }
  const name = `agents_${process.pid}_${Math.floor(Math.random() * 1e9)}`;
  const c = new pg.Client({ connectionString: server.url });
  await c.connect();
  await c.query(`CREATE DATABASE ${name}`);
  await c.end();
  const url = new URL(server.url);
  url.pathname = `/${name}`;
  const admin = new pg.Pool({ connectionString: url.toString(), max: 4 });
  for (const f of readdirSync(MIGRATIONS).filter((x) => /^\d{4}_.*\.sql$/.test(x)).sort()) await admin.query(readFileSync(join(MIGRATIONS, f), "utf8"));
  // The superuser connects and assumes the role, so the grants are exactly what an agent login gets.
  const readPool = new pg.Pool({ connectionString: url.toString(), max: 4, options: "-c role=ops_readonly" });
  const auditPool = new pg.Pool({ connectionString: url.toString(), max: 2, options: "-c role=ops_audit" });
  const redis = new Redis(rs.url, { maxRetriesPerRequest: 2 });
  redis.on("error", () => undefined);

  const fakes: Fakes = { rpcHealthy: true, hermes: null, closeRef: null, calls: [], posts: [], refuse: {}, rpcTx: {} };
  const real = httpBackends({ readPool, auditPool, redis, rpcUrl: "http://rpc.invalid", hermesUrl: "http://hermes.invalid", apiUrl: "http://api.invalid", opsToken: "t", txbUrl: "http://txb.invalid" });
  const refuse = (path: string) => {
    const r = Object.entries(fakes.refuse).find(([p]) => path.startsWith(p))?.[1];
    if (r) throw new FakeApiError(r.status, r.code, r.message);
  };
  const backends: Backends = {
    sql: real.sql,
    redis: real.redis,
    ticket: real.ticket,
    async rpc(method, params) {
      fakes.calls.push({ backend: "rpc", path: method, body: params });
      if (!fakes.rpcHealthy) throw new Error("rpc getHealth: fetch failed");
      if (method === "getHealth") return "ok";
      if (method === "getTransaction") return fakes.rpcTx[String(params[0])] ?? null;
      return null;
    },
    async hermes(feed, ts) {
      fakes.calls.push({ backend: "hermes", path: `/v2/updates/price/${ts}`, body: { feed } });
      return fakes.hermes;
    },
    async closeRef(symbol, date) {
      fakes.calls.push({ backend: "closeRef", path: `/v1/open-close/${symbol}/${date}` });
      return fakes.closeRef;
    },
    async adminGet(path) {
      fakes.calls.push({ backend: "api", path });
      refuse(path);
      return { data: [] };
    },
    async adminPost(path, body) {
      fakes.calls.push({ backend: "api", path, body });
      refuse(path);
      if (path.startsWith("/v1/admin/tx/")) return { transaction: unsignedTx(), multisig: { vault: "vault" }, summary: { action: path.split("/").pop()!.toUpperCase(), ...body } };
      return { requestId: `${fakes.calls.length}-0`, status: "QUEUED", ...body };
    },
    async txbDispute(body) {
      fakes.calls.push({ backend: "txb", path: "/v1/tx/dispute", body });
      refuse("/v1/tx/dispute");
      return { transaction: unsignedTx(), summary: { action: "DISPUTE", ...body } };
    },
    async post(agent, text) {
      fakes.posts.push({ agent, text });
    },
  };
  const audit = new MemoryAudit();
  const pgAudit = new PgAudit(auditPool);
  const gate = new PolicyGate({ backends, audit: { record: async (r) => (await audit.record(r), await pgAudit.record(r)) }, now: () => 1_800_000_000 });

  return {
    admin, readPool, auditPool, redis, fakes, audit, gate,
    async reset() {
      await admin.query("TRUNCATE job_runs, alerts, oracle_updates, official_closes, reconcile_reports, agent_audit, agent_tickets, fills, chain_events, markets, ticker_days, corporate_actions, trading_calendar, tickers CASCADE");
      await redis.flushdb();
      Object.assign(fakes, { rpcHealthy: true, hermes: null, closeRef: null, calls: [], posts: [], refuse: {}, rpcTx: {} });
      audit.rows.length = 0;
    },
    async stop() {
      await Promise.allSettled([readPool.end(), auditPool.end(), redis.quit()]);
      await admin.end();
      const a = new pg.Client({ connectionString: server.url });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
      server.stop();
      rs.stop();
    },
  };
}

// ---- fixtures ----

export const DATE = "2026-11-30";
export const DATE_KEY = 20261130;
/** 16:00 ET on 2026-11-30 (EST, UTC-5). */
export const CLOSE = Date.UTC(2026, 10, 30, 21, 0, 0) / 1000;
export const OPEN = Date.UTC(2026, 10, 30, 14, 30, 0) / 1000;
export const at = (s: number) => new Date(s * 1000).toISOString();

export const pubkey = () => b58encode(randomBytes(32));

export const FEEDS: Record<string, string> = {
  META: "11".repeat(32), TSLA: "22".repeat(32), NVDA: "33".repeat(32), AAPL: "44".repeat(32),
};

export async function seedTickers(db: pg.Pool, symbols: string[]) {
  for (const s of symbols) await db.query(`INSERT INTO tickers (symbol, pyth_feed_id) VALUES ($1, decode($2, 'hex'))`, [s, FEEDS[s] ?? randomBytes(32).toString("hex")]);
  await db.query(`INSERT INTO trading_calendar (trading_date, open_time, close_time) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [DATE, at(OPEN), at(CLOSE)]);
}

export interface DaySeed {
  symbol: string;
  status?: "OPEN" | "PROVISIONAL" | "DISPUTED" | "FINAL";
  recordedAt?: number;
  finalizedAt?: number;
  finalBasis?: string;
  priceRaw?: bigint;
  expo?: number;
  strikes?: { cents: number; status?: string; closed?: boolean }[];
}

/** A ticker-day with its markets, in PG and in Redis (md:tday as the Indexer writes it). Returns market pdas. */
export async function seedDay(db: pg.Pool, redis: Redis, d: DaySeed): Promise<string[]> {
  const tday = pubkey();
  const status = d.status ?? "OPEN";
  await db.query(
    `INSERT INTO ticker_days (pda, symbol, trading_date, close_time, status, final_basis, recorded_at, finalized_at, close_price_raw, close_expo)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [tday, d.symbol, DATE, at(CLOSE), status, d.finalBasis ?? null, d.recordedAt ? at(d.recordedAt) : null, d.finalizedAt ? at(d.finalizedAt) : null,
      d.priceRaw?.toString() ?? null, d.expo ?? null],
  );
  const pdas: string[] = [];
  for (const s of d.strikes ?? []) {
    const pda = pubkey();
    pdas.push(pda);
    await db.query(
      `INSERT INTO markets (pda, ticker_day_pda, symbol, trading_date, strike_cents, yes_mint, no_mint, vault, book, status, created_by, created_slot)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'AUTO', 1)`,
      [pda, tday, d.symbol, DATE, s.cents, pubkey(), pubkey(), pubkey(), s.closed ? null : pubkey(), s.status ?? "TRADING"],
    );
  }
  await redis.hset(`md:tday:${d.symbol}:${DATE_KEY}`, {
    status, close_time: String(CLOSE), ...(d.recordedAt ? { recorded_at: String(d.recordedAt), final_at_est: String(d.recordedAt + 1200) } : {}),
    ...(d.priceRaw !== undefined ? { close_price_raw: d.priceRaw.toString(), expo: String(d.expo) } : {}),
  });
  return pdas;
}

export async function jobRun(db: pg.Pool, r: { job: string; symbol?: string | null; attempt?: number; status: string; detail?: unknown; sigs?: string[]; start: number; end?: number | null }): Promise<string> {
  const res = await db.query<{ id: string }>(
    `INSERT INTO job_runs (job, trading_date, symbol, attempt, status, detail, tx_sigs, started_at, finished_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id::text`,
    [r.job, DATE, r.symbol ?? null, r.attempt ?? 1, r.status, r.detail ? JSON.stringify(r.detail) : null, r.sigs ?? null, at(r.start), r.end === null ? null : at(r.end ?? r.start + 2)],
  );
  return res.rows[0]!.id;
}

export async function alert(db: pg.Pool, a: { severity: string; code: string; symbol?: string | null; message: string; at: number }): Promise<string> {
  const res = await db.query<{ id: string }>(
    `INSERT INTO alerts (severity, code, symbol, trading_date, message, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::text`,
    [a.severity, a.code, a.symbol ?? null, DATE, a.message, at(a.at)],
  );
  return res.rows[0]!.id;
}

/** Every tool call an agent made that could change state outside the agent (none may be a write). */
export function stateChangingCalls(f: Fakes): Fakes["calls"] {
  return f.calls.filter((c) => c.backend === "api" && !c.path.startsWith("/v1/admin/jobs?") && c.path !== "/v1/admin/alerts" && !c.path.startsWith("/v1/admin/tx/"));
}

export type { Ticket };
