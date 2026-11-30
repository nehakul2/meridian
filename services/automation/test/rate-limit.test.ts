import { describe, expect, it } from "vitest";
import { withRateLimitRetry } from "../src/chain/client.js";

const noSleep = { sleep: async () => undefined };

describe("withRateLimitRetry (public devnet RPC 429s)", () => {
  it("retries a 429 until the call succeeds", async () => {
    let n = 0;
    const got = await withRateLimitRetry(async () => {
      if (n++ < 3) throw new Error('429 :  {"error":{"code": 429, "message":"Connection rate limits exceeded"}}');
      return "ok";
    }, noSleep);
    expect(got).toBe("ok");
    expect(n).toBe(4);
  });

  it("throws other errors at once and gives up after the attempt cap", async () => {
    let n = 0;
    await expect(withRateLimitRetry(async () => { n++; throw new Error("Blockhash not found"); }, noSleep)).rejects.toThrow(/Blockhash/);
    expect(n).toBe(1);
    n = 0;
    await expect(withRateLimitRetry(async () => { n++; throw new Error("429 Too Many Requests"); }, { ...noSleep, attempts: 3 })).rejects.toThrow(/429/);
    expect(n).toBe(3);
  });

  it("backs off 0.5 s doubling, capped at 8 s", async () => {
    const waits: number[] = [];
    await expect(withRateLimitRetry(async () => { throw new Error("429"); }, { sleep: async (ms) => void waits.push(ms) })).rejects.toThrow();
    expect(waits).toEqual([500, 1000, 2000, 4000, 8000, 8000]);
  });
});
