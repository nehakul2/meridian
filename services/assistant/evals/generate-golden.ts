/**
 * Generates evals/golden.json, the intent-mapping golden set (MER-103, Section 10.1): at least
 * 200 English prompts across the seven tickers, with the intent, market and size bound each
 * must map to. Strikes and held positions match test/helpers/world.ts.
 *
 *   npm run evals:golden
 */
import { writeFileSync } from "node:fs";

const PRICES: Record<string, number> = { AAPL: 230, MSFT: 470, GOOGL: 180, AMZN: 210, NVDA: 190, META: 680, TSLA: 250 };
const NAMES: Record<string, string> = { AAPL: "Apple", MSFT: "Microsoft", GOOGL: "Google", AMZN: "Amazon", NVDA: "Nvidia", META: "Meta", TSLA: "Tesla" };
/** alice's holdings in the fixture world: no buys there (they would hit the position guard). */
const HELD: Record<string, { strike: number; side: "YES" | "NO"; qty: number }> = {
  AAPL: { strike: 210, side: "NO", qty: 40 },
  MSFT: { strike: 450, side: "YES", qty: 25 },
  TSLA: { strike: 230, side: "NO", qty: 30 },
  META: { strike: 680, side: "NO", qty: 20 },
};
const EXCLUDE: Record<string, number[]> = { NVDA: [170] };

const RISKS = ["20", "25", "50", "75", "100", "40.50", "30", "60"];
const QTYS = [5, 10, 12, 25, 40, 8];

type Case = {
  id: string;
  prompt: string;
  expect: { intent: string; symbol: string; strikeCents: number; maxCostMicro?: string; maxQty?: number };
};

const BULL = [
  "I think {S} closes above {K}, risk ${R}",
  "bullish {S} {K}, risk ${R}",
  "{S} finishes at or above ${K} today. Put ${R} on it",
  "Buy Yes on {S} {K} with ${R}",
  "Buy {Q} Yes on {S} {K}",
  "I want {Q} contracts of {S} above {K}",
  "{N} over {K} today, spend up to ${R}",
  "long {S} {K}, max ${R}",
];
const BEAR = [
  "I think {S} closes below {K}, risk ${R}",
  "bearish on {S} {K}, risk ${R}",
  "Buy No on {S} {K} with ${R}",
  "{N} stays under ${K} today, bet ${R}",
  "Buy {Q} No on {S} {K}",
  "{S} won't reach {K} today, risk ${R} on No",
];
const EXIT = [
  "Get me out of my {S} {SIDE}",
  "Sell my {S} {K} {SIDE}",
  "close out my {N} {K} position",
  "sell {Q} of my {S} {K} {SIDE}",
];

const micro = (r: string) => {
  const [d, c = ""] = r.split(".");
  return (BigInt(d!) * 1_000_000n + BigInt((c + "000000").slice(0, 6))).toString();
};

export function golden(): Case[] {
  const out: Case[] = [];
  let i = 0;
  for (const [sym, px] of Object.entries(PRICES)) {
    const strikes = [-20, -10, 0, 10, 20].map((o) => px + o).filter((k) => HELD[sym]?.strike !== k && !(EXCLUDE[sym] ?? []).includes(k));
    for (const [tIdx, t] of [...BULL.map((x) => [x, "BUY_YES"] as const), ...BEAR.map((x) => [x, "BUY_NO"] as const)].entries()) {
      for (const variant of [0, 1]) {
        const k = strikes[(tIdx + variant * 2) % strikes.length]!;
        const R = RISKS[i % RISKS.length]!;
        const Q = QTYS[i % QTYS.length]!;
        const prompt = t[0].replace("{S}", sym).replace("{N}", NAMES[sym]!).replace("{K}", String(k)).replace("{R}", R).replace("{Q}", String(Q));
        const usesQty = t[0].includes("{Q}");
        out.push({
          id: `G${String(++i).padStart(3, "0")}`,
          prompt,
          expect: { intent: t[1], symbol: sym, strikeCents: k * 100, ...(usesQty ? { maxQty: Q } : { maxCostMicro: micro(R) }) },
        });
      }
    }
  }
  for (const [sym, h] of Object.entries(HELD)) {
    for (const t of EXIT) {
      const Q = Math.min(10, h.qty - 1);
      const prompt = t.replace("{S}", sym).replace("{N}", NAMES[sym]!).replace("{K}", String(h.strike)).replace("{SIDE}", h.side === "YES" ? "Yes" : "No").replace("{Q}", String(Q));
      out.push({
        id: `G${String(++i).padStart(3, "0")}`,
        prompt,
        expect: { intent: `SELL_${h.side}`, symbol: sym, strikeCents: h.strike * 100, maxQty: t.includes("{Q}") ? Q : h.qty },
      });
    }
  }
  return out;
}

if (process.argv[1]?.endsWith("generate-golden.ts")) {
  const g = golden();
  writeFileSync(new URL("./golden.json", import.meta.url), JSON.stringify({ version: 1, language: "en", cases: g }, null, 1) + "\n");
  console.log(`wrote ${g.length} golden cases`);
}
