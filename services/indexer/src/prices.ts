/**
 * Live underlying prices for display (spec 6.2): polls Pyth Hermes for the latest update of
 * every enabled ticker and writes `md:px:{t}` / `md:ch:px:{t}` through the Projector. Display
 * only, never used for settlement. Nothing fed Projector.applyPrice before this, so the
 * Markets page showed "Price feed offline" for every ticker.
 *
 * Env: REDIS_URL, DATABASE_URL (reads `tickers`), HERMES_URL (default hermes.pyth.network),
 * HERMES_API_KEY (bearer token), PX_INTERVAL_MS (default 1000).
 *
 *   node dist/indexer/src/prices.js
 */
import { Redis } from "ioredis";
import pg from "pg";
import { fileURLToPath } from "node:url";
import { Projector } from "./projector.js";

export interface ParsedPrice {
  id: string;
  price: { price: string; conf: string; expo: number; publish_time: number };
}

/** Pyth mantissa × 10^expo as a plain decimal string ("41219000", -5 → "412.19000"). */
export function toDecimal(mantissa: string, expo: number): string {
  const neg = mantissa.startsWith("-");
  const digits = neg ? mantissa.slice(1) : mantissa;
  if (expo >= 0) return (neg ? "-" : "") + digits + "0".repeat(expo);
  const pad = digits.padStart(-expo + 1, "0");
  return `${neg ? "-" : ""}${pad.slice(0, expo)}.${pad.slice(expo)}`;
}

export type Fetch = (url: string, init: { headers: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

/** One poll: every feed in one request; returns how many tickers were written. */
export async function pollOnce(
  projector: Pick<Projector, "applyPrice">,
  feeds: Map<string, string>,
  o: { baseUrl: string; apiKey?: string; fetch?: Fetch },
): Promise<number> {
  if (feeds.size === 0) return 0;
  const bySymbol = new Map([...feeds].map(([s, f]) => [f.toLowerCase().replace(/^0x/, ""), s]));
  const q = [...bySymbol.keys()].map((f) => `ids[]=${f}`).join("&");
  const headers: Record<string, string> = o.apiKey ? { Authorization: `Bearer ${o.apiKey}` } : {};
  const res = await (o.fetch ?? (fetch as unknown as Fetch))(`${o.baseUrl.replace(/\/$/, "")}/v2/updates/price/latest?${q}&parsed=true&encoding=hex`, { headers });
  if (!res.ok) throw new Error(`Hermes ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = (await res.json()) as { parsed?: ParsedPrice[] };
  let n = 0;
  for (const p of body.parsed ?? []) {
    const symbol = bySymbol.get(p.id.toLowerCase().replace(/^0x/, ""));
    if (!symbol) continue;
    await projector.applyPrice(symbol, {
      price: toDecimal(p.price.price, p.price.expo),
      conf: toDecimal(p.price.conf, p.price.expo),
      publishTime: p.price.publish_time,
    });
    n++;
  }
  return n;
}

async function main() {
  const need = (k: string) => {
    const v = process.env[k];
    if (!v) throw new Error(`${k} is required`);
    return v;
  };
  const redis = new Redis(need("REDIS_URL"));
  const pool = new pg.Pool({ connectionString: need("DATABASE_URL"), max: 2 });
  const projector = new Projector(redis);
  const baseUrl = process.env.HERMES_URL ?? "https://hermes.pyth.network";
  const apiKey = process.env.HERMES_API_KEY || undefined;
  const intervalMs = Number(process.env.PX_INTERVAL_MS ?? 1000);
  let feeds = new Map<string, string>();
  let loadedAt = 0;
  let failing = false;
  let stop = false;
  const quit = () => (stop = true);
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);
  while (!stop) {
    try {
      if (Date.now() - loadedAt > 60_000) {
        const r = await pool.query<{ symbol: string; feed: string }>("SELECT symbol, encode(pyth_feed_id, 'hex') AS feed FROM tickers WHERE enabled ORDER BY symbol");
        feeds = new Map(r.rows.map((x) => [x.symbol, x.feed]));
        loadedAt = Date.now();
        console.log(JSON.stringify({ level: "info", msg: "price feeds", tickers: [...feeds.keys()] }));
      }
      await pollOnce(projector, feeds, { baseUrl, apiKey });
      if (failing) console.log(JSON.stringify({ level: "info", msg: "price feed recovered" }));
      failing = false;
    } catch (e) {
      if (!failing) console.error(JSON.stringify({ level: "error", msg: "price poll failed", err: String((e as Error).message ?? e) }));
      failing = true;
    }
    await new Promise((r) => setTimeout(r, failing ? Math.max(intervalMs, 5_000) : intervalMs));
  }
  await Promise.all([redis.quit(), pool.end()]);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) void main();
