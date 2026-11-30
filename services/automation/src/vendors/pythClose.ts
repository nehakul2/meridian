/**
 * Devnet fallback for the official close (CLOSE_SOURCE=pyth). Production uses Massive and
 * Databento (D3, D13); on devnet without those keys the close is the first Pyth update at or
 * after the session close, rounded half-up to cents. Both "vendor" slots read the same update,
 * so they always agree and the on-chain Pyth cross-check sees the price it was made from.
 * Refused on any cluster but devnet by main.ts.
 */
import type { TradingCalendar } from "../calendar.js";
import type { HermesApi, HermesUpdate } from "../oracle/hermes.js";
import type { IsoDate } from "../time.js";
import type { OfficialCloseQuote, OfficialCloseSource } from "./massive.js";

/** A Pyth price (mantissa × 10^expo dollars) in cents, rounded half-up. */
export function pythToCents(priceRaw: bigint, expo: number): bigint {
  const shift = expo + 2;
  if (shift >= 0) return priceRaw * 10n ** BigInt(shift);
  const div = 10n ** BigInt(-shift);
  const q = priceRaw / div;
  return (priceRaw % div) * 2n >= div ? q + 1n : q;
}

export class PythCloseSource implements OfficialCloseSource {
  constructor(
    readonly name: "MASSIVE" | "DATABENTO",
    private readonly hermes: HermesApi,
    private readonly calendar: TradingCalendar,
    private readonly feedOf: (symbol: string) => Promise<string | null>,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  async officialClose(symbol: string, date: IsoDate): Promise<OfficialCloseQuote | null> {
    const feed = await this.feedOf(symbol);
    if (!feed) return null;
    const close = this.calendar.closeTime(date);
    if (this.now() < close) return null;
    const u: HermesUpdate | null = await this.hermes.updateAtOrAfter(feed, close);
    if (!u) return null;
    return {
      cents: pythToCents(u.priceRaw, u.expo),
      raw: { source: "PYTH_DEVNET_FALLBACK", feed, publishTime: u.publishTime, priceRaw: u.priceRaw.toString(), expo: u.expo, conf: u.conf.toString() },
    };
  }
}
