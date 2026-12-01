/**
 * Wallet USDC balances (spec 6.1 `md:bal:{o}:usdc`, "subscribed on first WS auth"). The WS
 * Gateway adds each authenticated wallet to `md:balwatch`; this feeder reads the wallets'
 * USDC associated token accounts in batches of 100 (`getMultipleAccountsInfo`) and writes
 * the balance through `Projector.applyBalance`, which sets `md:bal` and publishes a `balance`
 * message on the wallet's user channel. Nothing called applyBalance before this, so the app
 * never showed a live balance and the Tx Builder skipped its balance check.
 *
 * A balance is written when it changes, and re-written every `refreshS` so the 1-day TTL
 * never lapses for a wallet that is still watched. A wallet with no USDC account reads as 0.
 * Wallets not seen on a WS auth for `watchTtlS` (1 day) are dropped from the watch set.
 *
 * Env: RPC_URL, REDIS_URL, USDC_MINT, BAL_INTERVAL_MS (default 5000).
 *
 *   node dist/indexer/src/balances.js
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { Redis } from "ioredis";
import { fileURLToPath } from "node:url";
import { K } from "../../shared/src/keys.js";
import { Projector } from "./projector.js";

export const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbd2wVQ1fn1ENz37J46mvoJx7Rp8gZ7XVZu");
const BATCH = 100;

export function usdcAta(owner: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()], ASSOCIATED_TOKEN_PROGRAM_ID)[0];
}

/** SPL token account `amount` (u64 LE at offset 64), or null when it is not a token account of `mint`. */
export function tokenAmount(data: Uint8Array, mint: PublicKey): bigint | null {
  if (data.length < 72) return null;
  const buf = Buffer.from(data);
  if (!buf.subarray(0, 32).equals(mint.toBuffer())) return null;
  return buf.readBigUInt64LE(64);
}

export interface AccountReader {
  getMultipleAccountsInfo(keys: PublicKey[], commitment?: "confirmed"): Promise<({ data: Uint8Array; owner: PublicKey } | null)[]>;
}

export interface BalanceFeederOptions {
  redis: Redis;
  projector: Pick<Projector, "applyBalance">;
  rpc: AccountReader;
  usdcMint: PublicKey;
  /** Unix seconds. */
  now?: () => number;
  /** Re-write an unchanged balance after this long, so the 1-day TTL never lapses. */
  refreshS?: number;
  /** Drop a wallet not seen on a WS auth for this long. */
  watchTtlS?: number;
}

export class BalanceFeeder {
  private readonly last = new Map<string, { micro: bigint; at: number }>();
  private readonly now: () => number;
  private readonly refreshS: number;
  private readonly watchTtlS: number;

  constructor(private readonly o: BalanceFeederOptions) {
    this.now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.refreshS = o.refreshS ?? 3_600;
    this.watchTtlS = o.watchTtlS ?? 86_400;
  }

  /** One pass over the watch set. Returns how many balances were written. */
  async pollOnce(): Promise<number> {
    const now = this.now();
    await this.o.redis.zremrangebyscore(K.balWatch, "-inf", `(${now - this.watchTtlS}`);
    const owners = (await this.o.redis.zrange(K.balWatch, 0, -1)).filter((o) => {
      try {
        return new PublicKey(o).toBase58() === o;
      } catch {
        return false;
      }
    });
    for (const k of [...this.last.keys()]) if (!owners.includes(k)) this.last.delete(k);
    let written = 0;
    for (let i = 0; i < owners.length; i += BATCH) {
      const batch = owners.slice(i, i + BATCH);
      const infos = await this.o.rpc.getMultipleAccountsInfo(batch.map((o) => usdcAta(new PublicKey(o), this.o.usdcMint)), "confirmed");
      for (let j = 0; j < batch.length; j++) {
        const owner = batch[j]!;
        const info = infos[j];
        let micro = 0n;
        if (info) {
          if (!info.owner.equals(TOKEN_PROGRAM_ID)) continue;
          const amt = tokenAmount(info.data, this.o.usdcMint);
          if (amt === null) continue;
          micro = amt;
        }
        const prev = this.last.get(owner);
        if (prev && prev.micro === micro && now - prev.at < this.refreshS) continue;
        await this.o.projector.applyBalance(owner, micro);
        this.last.set(owner, { micro, at: now });
        written++;
      }
    }
    return written;
  }
}

async function main() {
  const need = (k: string) => {
    const v = process.env[k];
    if (!v) throw new Error(`${k} is required`);
    return v;
  };
  const redis = new Redis(need("REDIS_URL"));
  const conn = new Connection(need("RPC_URL"), "confirmed");
  const feeder = new BalanceFeeder({ redis, projector: new Projector(redis), rpc: conn, usdcMint: new PublicKey(need("USDC_MINT")) });
  const intervalMs = Number(process.env.BAL_INTERVAL_MS ?? 5000);
  let failing = false;
  let stop = false;
  const quit = () => (stop = true);
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);
  while (!stop) {
    try {
      await feeder.pollOnce();
      if (failing) console.log(JSON.stringify({ level: "info", msg: "balance feed recovered" }));
      failing = false;
    } catch (e) {
      if (!failing) console.error(JSON.stringify({ level: "error", msg: "balance poll failed", err: String((e as Error).message ?? e) }));
      failing = true;
    }
    await new Promise((r) => setTimeout(r, failing ? Math.max(intervalMs, 5_000) : intervalMs));
  }
  await redis.quit();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) void main();
