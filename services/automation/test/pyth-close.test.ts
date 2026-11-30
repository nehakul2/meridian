import { describe, expect, it } from "vitest";
import { buildCalendarYear, TradingCalendar } from "../src/calendar.js";
import type { HermesApi, HermesUpdate } from "../src/oracle/hermes.js";
import { lookupOfficialClose } from "../src/oracle/officialClose.js";
import { MemoryStore } from "../src/store/memory.js";
import { PythCloseSource, pythToCents } from "../src/vendors/pythClose.js";

const FEED = "16dad506d7db8da01c87581c87ca897a012a153557d4d578c3b9c9e1bc0632f1";
const cal = new TradingCalendar(buildCalendarYear(2026));
const CLOSE = cal.closeTime("2026-11-30");

function hermes(u: Partial<HermesUpdate> | null, calls: [string, number][] = []): HermesApi {
  return {
    async updateAtOrAfter(feed, t) {
      calls.push([feed, t]);
      return u ? { publishTime: t, priceRaw: 0n, expo: -5, conf: 1000n, vaa: new Uint8Array(), ...u } : null;
    },
  };
}

describe("devnet Pyth close fallback (CLOSE_SOURCE=pyth)", () => {
  it("rounds a Pyth price to cents half-up", () => {
    expect(pythToCents(42_012_345n, -5)).toBe(42_012n);
    expect(pythToCents(42_012_500n, -5)).toBe(42_013n);
    expect(pythToCents(42_012_499n, -5)).toBe(42_012n);
    expect(pythToCents(420n, 0)).toBe(42_000n);
  });

  it("reads the first update at or after the session close for the ticker's feed", async () => {
    const calls: [string, number][] = [];
    const src = new PythCloseSource("MASSIVE", hermes({ priceRaw: 41_234_567n }, calls), cal, async () => FEED, () => CLOSE + 60);
    const q = await src.officialClose("TSLA", "2026-11-30");
    expect(q?.cents).toBe(41_235n);
    expect(calls).toEqual([[FEED, CLOSE]]);
    expect(q?.raw).toMatchObject({ source: "PYTH_DEVNET_FALLBACK", feed: FEED });
  });

  it("is null before the close, for an unknown ticker, or with no update yet", async () => {
    expect(await new PythCloseSource("MASSIVE", hermes({ priceRaw: 1n }), cal, async () => FEED, () => CLOSE - 1).officialClose("TSLA", "2026-11-30")).toBeNull();
    expect(await new PythCloseSource("MASSIVE", hermes({ priceRaw: 1n }), cal, async () => null, () => CLOSE + 1).officialClose("XYZ", "2026-11-30")).toBeNull();
    expect(await new PythCloseSource("MASSIVE", hermes(null), cal, async () => FEED, () => CLOSE + 1).officialClose("TSLA", "2026-11-30")).toBeNull();
  });

  it("the two slots always agree, so the close is stored as MATCHED", async () => {
    const h = hermes({ priceRaw: 41_234_567n });
    const mk = (n: "MASSIVE" | "DATABENTO") => new PythCloseSource(n, h, cal, async () => FEED, () => CLOSE + 60);
    const r = await lookupOfficialClose(new MemoryStore(), { massive: mk("MASSIVE"), databento: mk("DATABENTO") }, "TSLA", "2026-11-30", CLOSE + 60);
    expect(r.kind).toBe("MATCHED");
    if (r.kind === "MATCHED") expect(r.row.priceCents).toBe(41_235n);
  });
});
