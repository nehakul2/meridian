/**
 * Automation service entry point (C8). Runs as its own deployment with its own RPC
 * endpoint and key store (spec 3.4 ops tier). Loads only the `market_creator` and
 * `settler` hot keys plus the fee payer; never an admin or upgrade key (D23, SEC-06).
 *
 *   node dist/src/main.js                 run the scheduler loop, and (with REDIS_URL) serve rerun
 *                                         requests from md:jobreq (AUTOMATION_CONSUMER: a stable name per replica, default automation-1)
 *   node dist/src/main.js calendar-load Y load trading_calendar for year Y
 *   node dist/src/main.js run JOB DATE    manual rerun of an idempotent job
 *   node dist/src/main.js tickers-load F  upsert tickers from F ({"tickers": {SYM: feedHex}},
 *                                         e.g. deployments/devnet.json); TICKERS=A,B enables only those
 *
 * CLOSE_SOURCE=pyth (devnet only): the official close comes from Pyth instead of Massive and
 * Databento, with no implied-vol or corporate-action feed. See vendors/pythClose.ts.
 */
import {
  AddressLookupTableProgram, Connection, Keypair, PublicKey,
} from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { Redis } from "ioredis";
import { Alerter, jsonLogger } from "./alerts.js";
import { buildCalendarYear, CalendarOverrides, TradingCalendar } from "./calendar.js";
import { MeridianChain, RpcReader, RpcSender } from "./chain/client.js";
import { PythReceiverPoster } from "./chain/pyth.js";
import { runCloseBook, runFinalize, runPrune, runStrikeCrank } from "./jobs/cranks.js";
import type { AltManager, Deps, KeyValue } from "./jobs/common.js";
import { runMorning } from "./jobs/morning.js";
import { RpcChainHistory, runReconcile } from "./jobs/reconcile.js";
import { runSettle } from "./jobs/settler.js";
import { JobRequestConsumer } from "./jobRequests.js";
import { HermesClient } from "./oracle/hermes.js";
import { Scheduler } from "./scheduler.js";
import { migrate, PgStore } from "./store/pg.js";
import type { JobName } from "./store/types.js";
import { systemClock } from "./time.js";
import { DatabentoClient } from "./vendors/databento.js";
import { MassiveClient } from "./vendors/massive.js";
import { PythCloseSource } from "./vendors/pythClose.js";

const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") throw new Error(`${name} is required`);
  return v;
}

function keypair(path: string): Keypair {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8")) as number[]));
}

class RedisKv implements KeyValue {
  constructor(private readonly r: Redis) {}
  get(k: string) {
    return this.r.get(k);
  }
  async set(k: string, v: string, ttlS: number) {
    await this.r.set(k, v, "EX", ttlS);
  }
}

/** Creates and fills an ALT, paid by the automation wallet. */
class RpcAltManager implements AltManager {
  constructor(private readonly conn: Connection, private readonly chain: MeridianChain) {}
  async create(addresses: PublicKey[]) {
    const payer = this.chain.keys.payer;
    const slot = await this.conn.getSlot("finalized");
    const [ix, table] = AddressLookupTableProgram.createLookupTable({ authority: payer.publicKey, payer: payer.publicKey, recentSlot: slot });
    const sigs = [await this.chain.sender.send([ix], [payer])];
    for (let i = 0; i < addresses.length; i += 25) {
      const ext = AddressLookupTableProgram.extendLookupTable({
        lookupTable: table, authority: payer.publicKey, payer: payer.publicKey, addresses: addresses.slice(i, i + 25),
      });
      sigs.push(await this.chain.sender.send([ext], [payer]));
    }
    return { table, sigs };
  }
}

async function main() {
  const log = jsonLogger;
  const pool = new pg.Pool({ connectionString: env("DATABASE_URL") });
  const here = dirname(fileURLToPath(import.meta.url));
  const migrations = process.env.MIGRATIONS_DIR ?? join(here, "../../../../db/migrations");
  const [cmd, a1, a2] = process.argv.slice(2);
  const store = new PgStore(pool);

  if (cmd === "migrate") {
    log.info("migrations applied", { applied: await migrate(pool, migrations) });
    return pool.end();
  }
  if (cmd === "calendar-load") {
    const year = Number(a1 ?? new Date().getUTCFullYear());
    const overrides: CalendarOverrides = process.env.CALENDAR_OVERRIDES ? JSON.parse(readFileSync(process.env.CALENDAR_OVERRIDES, "utf8")) : {};
    const n = await store.upsertCalendar(buildCalendarYear(year, overrides));
    log.info("calendar loaded", { year, tradingDays: n });
    return pool.end();
  }
  if (cmd === "tickers-load") {
    const doc = JSON.parse(readFileSync(env("FILE", a1), "utf8")) as { tickers?: Record<string, string> } & Record<string, unknown>;
    const map = (doc.tickers ?? doc) as Record<string, string>;
    const only = process.env.TICKERS ? new Set(process.env.TICKERS.split(",").map((x) => x.trim().toUpperCase()).filter(Boolean)) : null;
    for (const [symbol, feed] of Object.entries(map)) {
      if (!/^(0x)?[0-9a-fA-F]{64}$/.test(feed)) throw new Error(`${symbol}: feed id must be 32 bytes of hex`);
      await pool.query(
        `INSERT INTO tickers (symbol, pyth_feed_id, enabled) VALUES ($1, decode($2, 'hex'), $3)
         ON CONFLICT (symbol) DO UPDATE SET pyth_feed_id = EXCLUDED.pyth_feed_id, enabled = EXCLUDED.enabled`,
        [symbol, feed.replace(/^0x/, ""), only ? only.has(symbol) : true],
      );
    }
    log.info("tickers loaded", { tickers: Object.keys(map), enabled: only ? [...only] : "all" });
    return pool.end();
  }

  const conn = new Connection(env("AUTOMATION_RPC_URL"), "confirmed");
  const payer = keypair(env("AUTOMATION_PAYER_KEYPAIR"));
  const chain = new MeridianChain(new RpcReader(conn), new RpcSender(conn, { maxPriorityMicroLamports: Number(process.env.MAX_PRIORITY_MICROLAMPORTS ?? 1_000_000) }), {
    payer,
    creator: process.env.MARKET_CREATOR_KEYPAIR ? keypair(process.env.MARKET_CREATOR_KEYPAIR) : undefined,
    settler: process.env.SETTLER_KEYPAIR ? keypair(process.env.SETTLER_KEYPAIR) : undefined,
  }, { priorityMicroLamports: Number(process.env.PRIORITY_MICROLAMPORTS ?? 0) });

  const redis = process.env.REDIS_URL ? new Redis(process.env.REDIS_URL) : null;
  const calendar = new TradingCalendar(await store.calendarRows());
  const hermes = new HermesClient({ baseUrl: env("HERMES_URL", "https://hermes.pyth.network"), apiKey: process.env.HERMES_API_KEY });
  let vendors: Pick<Deps, "closes" | "iv" | "corp">;
  if (process.env.CLOSE_SOURCE === "pyth") {
    const genesis = await conn.getGenesisHash();
    if (genesis !== DEVNET_GENESIS) throw new Error(`CLOSE_SOURCE=pyth is devnet only; this cluster's genesis is ${genesis}`);
    const feedOf = async (symbol: string) => (await store.enabledTickers()).find((t) => t.symbol === symbol)?.pythFeedId ?? null;
    vendors = {
      closes: { massive: new PythCloseSource("MASSIVE", hermes, calendar, feedOf), databento: new PythCloseSource("DATABENTO", hermes, calendar, feedOf) },
      iv: null, corp: null,
    };
    log.warn("CLOSE_SOURCE=pyth: devnet fallback, official close from Pyth, no IV or corporate-action feed", {});
  } else {
    const massive = new MassiveClient({ apiKey: env("MASSIVE_API_KEY"), baseUrl: process.env.MASSIVE_BASE_URL });
    const databento = new DatabentoClient({ apiKey: env("DATABENTO_API_KEY"), dataset: process.env.DATABENTO_DATASET });
    vendors = { closes: { massive, databento }, iv: massive, corp: massive };
  }
  const deps: Deps = {
    store, chain, calendar, clock: systemClock, log, alerter: new Alerter(store, log),
    hermes, ...vendors,
    poster: new PythReceiverPoster(conn), alt: new RpcAltManager(conn, chain), kv: redis ? new RedisKv(redis) : null,
  };
  const history = new RpcChainHistory(conn);
  const runner = async (job: JobName, date: string): Promise<unknown> => {
    switch (job) {
      case "MORNING": return runMorning(deps, date);
      case "SETTLE": return runSettle(deps, date, { priorityMicroLamports: Number(process.env.PRIORITY_MICROLAMPORTS ?? 0) });
      case "FINALIZE": return runFinalize(deps, date);
      case "STRIKE_CRANK": return runStrikeCrank(deps, date);
      case "PRUNE": return runPrune(deps, date);
      case "CLOSE_BOOK": return runCloseBook(deps, date);
      case "RECONCILE": return runReconcile(deps, history, date);
    }
  };
  const scheduler = new Scheduler(store, calendar, systemClock, runner, log);
  if (cmd === "run") {
    const out = await scheduler.rerun(env("JOB", a1), env("DATE", a2));
    log.info("manual run", { out });
    await redis?.quit();
    return pool.end();
  }
  log.info("automation scheduler started", { tradingDays: calendar.dates().length });
  // Manual reruns queued by the API (md:jobreq). Blocking reads hold their connection, so the
  // consumer gets its own. Without REDIS_URL, reruns go through `run JOB DATE` only.
  const reqRedis = redis?.duplicate() ?? null;
  const requests = reqRedis ? new JobRequestConsumer(reqRedis, scheduler, log, process.env.AUTOMATION_CONSUMER ?? "automation-1") : null;
  if (!requests) log.warn("REDIS_URL not set: job rerun requests from the API are not consumed", {});
  process.on("SIGTERM", () => {
    scheduler.stop();
    requests?.stop();
  });
  await Promise.all([scheduler.loop(), requests?.loop()]);
  reqRedis?.disconnect();
  await redis?.quit();
  await pool.end();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
