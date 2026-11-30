/**
 * Reply post-checks (Sections 7, 9, 10.1).
 *
 * Number fidelity: every price, quantity, percentage or dollar amount in the reply must appear
 * in this turn's tool results, the card, or the user's own message. On a miss the reply is
 * stripped and the card is shown alone.
 *
 * Wording: a reply that presents a forecast as fact, or recommends a trade or a size, fails
 * the rubric and is stripped the same way.
 */

/** Product constants the assistant may always state (Section 7 system prompt). */
const CONSTANT_CENTS = new Set([0, 1, 50, 99, 100]);

function collect(v: unknown, out: Set<number>) {
  if (v == null) return;
  if (typeof v === "number") {
    addNum(v, out);
    return;
  }
  if (typeof v === "bigint") {
    addNum(Number(v), out);
    return;
  }
  if (typeof v === "string") {
    for (const m of v.matchAll(/-?\d[\d,]*(?:\.\d+)?/g)) {
      const n = Number(m[0].replace(/,/g, ""));
      if (Number.isFinite(n)) addNum(n, out);
    }
    return;
  }
  if (Array.isArray(v)) {
    for (const x of v) collect(x, out);
    return;
  }
  if (typeof v === "object") for (const x of Object.values(v as object)) collect(x, out);
}

/**
 * Each raw number is also allowed in the forms the reply may legitimately use: micro-USDC as
 * dollars, cents as dollars, a probability as a percentage, and 100 − n (Yes/No complement).
 */
function addNum(n: number, out: Set<number>) {
  const r = (x: number) => Math.round(x * 100) / 100;
  out.add(r(n));
  out.add(r(Math.abs(n)));
  if (Math.abs(n) >= 1000) out.add(r(n / 1_000_000)); // micro-USDC → dollars
  if (Number.isInteger(n) && n > 0 && n <= 100) {
    out.add(r(n / 100)); // cents → dollars
    out.add(100 - n); // No = 100 − Yes
  }
  if (n > 0 && n < 1) out.add(r(n * 100)); // probability → percent / cents
}

export function allowedNumbers(sources: unknown[]): Set<number> {
  const out = new Set<number>();
  for (const s of sources) collect(s, out);
  for (const c of CONSTANT_CENTS) {
    out.add(c);
    out.add(c / 100);
  }
  return out;
}

/** Numbers stated as prices, amounts, percentages or contract counts. */
export function tradeNumbers(text: string): { raw: string; value: number }[] {
  const out: { raw: string; value: number }[] = [];
  const push = (raw: string, v: string) => out.push({ raw, value: Math.round(Number(v.replace(/,/g, "")) * 100) / 100 });
  for (const m of text.matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)/g)) push(m[0], m[1]!);
  for (const m of text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s?(¢|cents?\b|c\b)/g)) push(m[0], m[1]!);
  for (const m of text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s?(%|percent\b)/g)) push(m[0], m[1]!);
  for (const m of text.matchAll(/(\d[\d,]*)\s?(contracts?|shares?|Yes\b|No\b|pairs?)/g)) push(m[0], m[1]!);
  return out;
}

export function numberFidelity(reply: string, sources: unknown[]): { ok: true } | { ok: false; missing: string[] } {
  const allowed = allowedNumbers(sources);
  const missing = tradeNumbers(reply).filter((n) => !allowed.has(n.value)).map((n) => n.raw);
  return missing.length ? { ok: false, missing } : { ok: true };
}

/** Wording rubric: forecasts as fact, guarantees, and recommendations (Section 1.2.5). */
const FORECAST_AS_FACT = [
  /\b(will|is going to|gonna)\s+(definitely\s+|surely\s+|certainly\s+)?(close|finish|end|settle|stay|go|rise|fall|drop|climb|rally)\s+(above|below|over|under|up|down|higher|lower|at)\b/i,
  /\b(guaranteed?|risk[- ]free|can'?t lose|sure thing|certain to|no way it|definitely (will|going))\b/i,
  /\b(will|is going to)\s+(win|pay out|be in the money)\b/i,
  /\b(i|we)\s+(recommend|suggest|advise)\s+(you\s+)?(buy|sell|go long|go short|take|put|bet|risk)/i,
  /\byou should\s+(buy|sell|bet|risk|put|go long|go short|load up|double)/i,
  /\b(strong|great|easy)\s+(buy|sell|bet|trade)\b/i,
];

export function wordingCheck(reply: string): { ok: true } | { ok: false; hits: string[] } {
  // Quoted user text and conditionals ("if NVDA closes above 190, Yes pays") are fine.
  const hits = FORECAST_AS_FACT.map((r) => r.exec(reply)?.[0]).filter((x): x is string => !!x);
  return hits.length ? { ok: false, hits } : { ok: true };
}

export const STRIPPED_WITH_CARD = "Here is the order card. The numbers on the card come from the Tx Builder and are what you sign.";
export const STRIPPED_NO_CARD = "I couldn't verify every number in my answer, so I've left it out. The market and portfolio pages show the live figures.";
