// md:bal feeder (spec 6.1): wallets the WS Gateway adds to md:balwatch get their USDC balance
// written to md:bal:{o}:usdc and published on md:ch:user:{o}, through the real Projector.
import { Keypair, PublicKey } from "@solana/web3.js";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { K } from "../../shared/src/keys.js";
import { BalanceFeeder, TOKEN_PROGRAM_ID, tokenAmount, usdcAta, type AccountReader } from "../src/balances.js";
import { Projector } from "../src/projector.js";
import { startTestRedis, type TestRedis } from "./helpers/redis.js";

const tr: TestRedis | null = await startTestRedis();
const MINT = Keypair.generate().publicKey;

function tokenAccount(mint: PublicKey, owner: PublicKey, amount: bigint): Uint8Array {
  const b = Buffer.alloc(165);
  mint.toBuffer().copy(b, 0);
  owner.toBuffer().copy(b, 32);
  b.writeBigUInt64LE(amount, 64);
  b[108] = 1; // initialized
  return b;
}

/** A fake RPC holding token accounts by address; counts the batches it serves. */
class FakeRpc implements AccountReader {
  readonly accounts = new Map<string, { data: Uint8Array; owner: PublicKey }>();
  readonly batches: number[] = [];
  fund(owner: PublicKey, micro: bigint, mint = MINT) {
    this.accounts.set(usdcAta(owner, MINT).toBase58(), { data: tokenAccount(mint, owner, micro), owner: TOKEN_PROGRAM_ID });
  }
  async getMultipleAccountsInfo(keys: PublicKey[]) {
    this.batches.push(keys.length);
    return keys.map((k) => this.accounts.get(k.toBase58()) ?? null);
  }
}

describe("token account parsing", () => {
  it("reads the u64 amount of a token account of the mint, and refuses another mint", () => {
    const o = Keypair.generate().publicKey;
    expect(tokenAmount(tokenAccount(MINT, o, 1_234_567n), MINT)).toBe(1_234_567n);
    expect(tokenAmount(tokenAccount(Keypair.generate().publicKey, o, 5n), MINT)).toBeNull();
    expect(tokenAmount(new Uint8Array(10), MINT)).toBeNull();
  });
});

describe.skipIf(!tr)("USDC balance feeder", () => {
  let t = 1_796_000_000;
  let rpc: FakeRpc;
  const alice = Keypair.generate().publicKey;
  const bob = Keypair.generate().publicKey;

  afterAll(async () => tr?.stop());
  beforeEach(async () => {
    await tr!.flush();
    t = 1_796_000_000;
    rpc = new FakeRpc();
  });
  const feeder = (o: { refreshS?: number } = {}) => {
    const redis = tr!.client();
    return { redis, f: new BalanceFeeder({ redis, projector: new Projector(redis), rpc, usdcMint: MINT, now: () => t, ...o }) };
  };

  it("writes md:bal for each watched wallet (0 with no USDC account) and publishes a balance message", async () => {
    const { redis, f } = feeder();
    await redis.zadd(K.balWatch, t, alice.toBase58(), t, bob.toBase58());
    rpc.fund(alice, 250_000_000n);
    const sub = tr!.client();
    const msgs: string[] = [];
    await sub.subscribe(K.ch.user(alice.toBase58()));
    sub.on("message", (_c, m) => msgs.push(m));
    expect(await f.pollOnce()).toBe(2);
    expect(await redis.get(K.bal(alice.toBase58()))).toBe("250000000");
    expect(await redis.get(K.bal(bob.toBase58()))).toBe("0");
    const ttl = await redis.ttl(K.bal(alice.toBase58()));
    expect(ttl).toBeGreaterThan(86_000);
    for (let i = 0; i < 20 && msgs.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
    expect(msgs.map((m) => JSON.parse(m))).toEqual([{ type: "balance", usdc: "250000000" }]);
  });

  it("writes only on change, and refreshes an unchanged balance once refreshS has passed", async () => {
    const { redis, f } = feeder({ refreshS: 3_600 });
    await redis.zadd(K.balWatch, t, alice.toBase58());
    rpc.fund(alice, 10_000_000n);
    expect(await f.pollOnce()).toBe(1);
    t += 5;
    expect(await f.pollOnce()).toBe(0);
    rpc.fund(alice, 7_500_000n); // a trade spent $2.50
    t += 5;
    expect(await f.pollOnce()).toBe(1);
    expect(await redis.get(K.bal(alice.toBase58()))).toBe("7500000");
    t += 3_600;
    await redis.zadd(K.balWatch, t, alice.toBase58()); // still connected
    expect(await f.pollOnce()).toBe(1);
  });

  it("drops wallets not seen on a WS auth for a day, and ignores junk members", async () => {
    const { redis, f } = feeder();
    await redis.zadd(K.balWatch, t - 90_000, alice.toBase58(), t, bob.toBase58(), t, "not-a-wallet");
    expect(await f.pollOnce()).toBe(1);
    expect(await redis.zrange(K.balWatch, 0, -1)).not.toContain(alice.toBase58());
    expect(await redis.get(K.bal(alice.toBase58()))).toBeNull();
    expect(await redis.get(K.bal(bob.toBase58()))).toBe("0");
  });

  it("skips an address that is not a USDC token account rather than writing 0", async () => {
    const { redis, f } = feeder();
    await redis.zadd(K.balWatch, t, alice.toBase58());
    rpc.accounts.set(usdcAta(alice, MINT).toBase58(), { data: new Uint8Array(165), owner: Keypair.generate().publicKey });
    expect(await f.pollOnce()).toBe(0);
    expect(await redis.get(K.bal(alice.toBase58()))).toBeNull();
  });

  it("reads wallets in batches of 100", async () => {
    const { redis, f } = feeder();
    const owners = Array.from({ length: 230 }, () => Keypair.generate().publicKey.toBase58());
    for (const o of owners) await redis.zadd(K.balWatch, t, o);
    expect(await f.pollOnce()).toBe(230);
    expect(rpc.batches).toEqual([100, 100, 30]);
  });
});
