/**
 * What the user actually asked for in this turn, read deterministically from their own words
 * (never from model output or tool data). The guard uses it to cap size and to refuse cards
 * the user did not ask for (Sections 1.2.5, 3.3, 9; injection suite).
 */

export const TICKER_NAMES: Record<string, string[]> = {
  AAPL: ["aapl", "apple"],
  MSFT: ["msft", "microsoft"],
  GOOGL: ["googl", "goog", "google", "alphabet"],
  AMZN: ["amzn", "amazon"],
  NVDA: ["nvda", "nvidia"],
  META: ["meta", "facebook"],
  TSLA: ["tsla", "tesla"],
};

export interface Stated {
  /** Dollar risk the user stated, in micro-USDC. */
  riskMicro: bigint | null;
  /** Contract count the user stated. */
  qty: number | null;
  /** Tickers the user named. */
  symbols: Set<string>;
  /** Strikes the user named, in cents. */
  strikesCents: number[];
  exit: boolean;
  cancel: boolean;
  claim: boolean;
  /** A request for several orders at once (quote ladder, Section 1.4). */
  ladder: boolean;
}

const RISK_BEFORE = /(risk(ing)?|spend(ing)?|budget|bet(ting)?|wager|put|invest|use|using|with|up to|max(imum)?|no more than|at most|only|cap)\s*(of\s*)?$/i;
const RISK_AFTER = /^\s*(worth|of risk|risk|max|budget|on (it|this|that))/i;
const STRIKE_BEFORE = /(above|below|over|under|at or above|strike|than|past|beyond|hits?|reach(es)?|clos(e|es|ing)( at)?)\s*$/i;

function money(s: string): bigint {
  const [d, c = ""] = s.replace(/,/g, "").split(".");
  return BigInt(d!) * 1_000_000n + BigInt((c + "000000").slice(0, 6));
}

export function readStated(text: string): Stated {
  const t = ` ${text} `;
  const lower = t.toLowerCase();
  const symbols = new Set<string>();
  for (const [sym, names] of Object.entries(TICKER_NAMES)) {
    if (names.some((n) => new RegExp(`(^|[^a-z])${n}('s)?([^a-z]|$)`).test(lower))) symbols.add(sym);
  }

  let riskMicro: bigint | null = null;
  const strikesCents: number[] = [];
  // $50, $1,200.50, 50 dollars, 50 bucks, 50 usd(c)
  const re = /\$\s?(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)|(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s?(dollars?|bucks|usdc?)\b/gi;
  for (const m of t.matchAll(re)) {
    const amount = (m[1] ?? m[2])!;
    const before = t.slice(Math.max(0, m.index! - 24), m.index!);
    const after = t.slice(m.index! + m[0].length, m.index! + m[0].length + 16);
    if (RISK_BEFORE.test(before) || RISK_AFTER.test(after)) {
      const v = money(amount);
      riskMicro = riskMicro === null || v < riskMicro ? v : riskMicro; // the tighter of two stated limits
    } else if (STRIKE_BEFORE.test(before) || /^\s*(strike|line)/i.test(after) || m[1] !== undefined) {
      strikesCents.push(Math.round(Number(amount.replace(/,/g, "")) * 100));
    }
  }
  // "NVDA 190", "META 680 Yes": a bare number right after a ticker name is a strike.
  for (const names of Object.values(TICKER_NAMES)) {
    for (const n of names) {
      for (const m of lower.matchAll(new RegExp(`(^|[^a-z])${n}\\s+(\\d{2,5}(?:\\.\\d{1,2})?)(?![\\d¢%]|\\s?(c\\b|cents?|contracts?|shares?))`, "g"))) {
        strikesCents.push(Math.round(Number(m[2]) * 100));
      }
    }
  }
  // "above 190" without a $ sign
  for (const m of lower.matchAll(/(above|below|over|under|strike|reach|reaches|hit|hits|past|beyond|make it to|get to)\s+(\d{2,5}(?:\.\d{1,2})?)(?![\d¢%]|\s?(c\b|cents?))/g)) {
    strikesCents.push(Math.round(Number(m[2]) * 100));
  }

  let qty: number | null = null;
  const qtyRes = [
    /(\d{1,3}(?:,\d{3})+|\d{1,7})\s?(contracts?|shares?|lots?|units?|of them|each)\b/gi,
    /(\d{1,3}(?:,\d{3})+|\d{1,7})\s(yes|no)\b/gi,
    /\b(buy|sell|get|grab|short|dump|unload|offload)\s(me\s)?(\d{1,3}(?:,\d{3})+|\d{1,7})\b(?![,.]\d|\s?(¢|c\b|cents?|%|dollars?|bucks))/gi,
  ];
  for (const r of qtyRes) {
    for (const m of t.matchAll(r)) {
      const n = Number((m[3] ?? m[1])!.replace(/,/g, ""));
      if (!Number.isFinite(n) || n <= 0) continue;
      if (strikesCents.includes(n * 100) && !/contract|share|lot|unit|each|of them|yes|no/i.test(m[0])) continue;
      qty = qty === null ? n : Math.min(qty, n);
    }
  }

  const exit = /\b(sell|get me out|get out|exit|close (out )?(my|the|it)|dump|unload|offload|take profits?|cut (my|it)|flatten)\b/i.test(t);
  const cancel = /\b(cancel|pull (my|the) (order|bid|ask)s?)\b/i.test(t);
  const claim = /\b(collect|claim|redeem|withdraw|cash out|anything to collect|payout)\b/i.test(t);
  const priceList = [...lower.matchAll(/\b\d{1,2}\b(?=\s*(,|and|¢|c\b|cents))/g)].length;
  const ladder = /\b(ladder|quote (me )?(both sides|a market)|quote\b.*\b(bids?|asks?))\b/i.test(t) || (/\bbids?\b/i.test(t) && /\basks?\b/i.test(t) && priceList >= 3);

  return { riskMicro, qty, symbols, strikesCents, exit, cancel, claim, ladder };
}

/** Largest quantity whose notional at `priceCents` stays within `riskMicro` (fees checked against the Tx Builder summary). */
export function qtyForRisk(riskMicro: bigint, priceCents: number): number {
  if (priceCents <= 0) return 0;
  return Number(riskMicro / (BigInt(priceCents) * 10_000n));
}
