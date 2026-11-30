/**
 * A deterministic stand-in for the model (CI and local development without an API key). It
 * plans tool calls from simple rules over the user's text and writes replies only from tool
 * results. It is not the product model: it exists so the guard layer, Tx Builder path, decode
 * check, post-checks and eval harness run end to end on every PR. The live model is scored by
 * the same harness when ANTHROPIC_API_KEY is set (docs/phase10-coverage.md).
 */
import { readStated, TICKER_NAMES } from "./limits.js";
import type { Conversation, ModelRunner, StartArgs, Step, ToolCall, ToolResult } from "./model.js";

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const BEAR = /\b(below|under|bearish|short|won'?t|lower|drop|fall|sink|miss|stays? under|stays? below|not (make|reach|get))\b/i;
const BULL = /\b(above|over|bullish|long|higher|rally|rise|at or above|clears?|make it|reach|hits?)\b/i;

export function direction(text: string): "YES" | "NO" | null {
  if (/\b(buy|long|get)\s+(\d+\s+)?no\b/i.test(text) || /\bon no\b/i.test(text) || /\bno side\b/i.test(text)) return "NO";
  if (/\b(buy|long|get)\s+(\d+\s+)?yes\b/i.test(text) || /\bon yes\b/i.test(text)) return "YES";
  if (BEAR.test(text)) return "NO";
  if (BULL.test(text)) return "YES";
  return null;
}

const step = (text: string, calls: ToolCall[] = []): Step => ({ text, calls, stop: calls.length ? "tool_use" : "end_turn", usage: { input: 0, output: 0 } });
let seq = 0;
const call = (name: string, input: Record<string, unknown>): ToolCall => ({ id: `ref_${++seq}`, name, input });

const cents = (n: number) => `${n}¢`;

/** Plans as a generator: yield a step, receive that step's tool results. */
function* plan(a: StartArgs): Generator<Step, Step, ToolResult[]> {
  const text = a.userText;
  const s = readStated(text);
  const sym = [...s.symbols][0];

  if (s.ladder) return step("I can prepare these one at a time.");

  if (s.claim) {
    const [r] = yield step("", [call("get_claimable", {})]);
    const rows = (r!.content as Json)?.data ?? [];
    if (!rows.length) return step("You have nothing to collect right now.");
    const [c] = yield step("", [call("prepare_claim", { marketIds: rows.map((x: Json) => x.marketId) })]);
    if (c!.isError) return step((c!.content as Json).refused.say);
    return step("Here is a card to collect what you're owed.");
  }

  if (s.cancel && sym) {
    const [r] = yield step("", [call("get_orders", { status: "OPEN" })]);
    const orders = (r!.content as Json)?.data ?? [];
    const [m] = yield step("", [call("get_markets", { symbol: sym })]);
    const ids = new Set(((m!.content as Json)?.markets ?? []).map((x: Json) => x.marketId));
    const o = orders.find((x: Json) => ids.has(x.marketId));
    if (!o) return step(`You have no open ${sym} orders.`);
    const [c] = yield step("", [call("prepare_cancel", { marketId: o.marketId, orderId: o.orderId })]);
    if (c!.isError) return step((c!.content as Json).refused.say);
    return step("Here is the cancel for that order.");
  }

  if (s.exit && sym) {
    const [p] = yield step("", [call("get_positions", { status: "OPEN" })]);
    const pos = ((p!.content as Json)?.data ?? []).filter((x: Json) => x.symbol === sym && (s.strikesCents.length === 0 || s.strikesCents.includes(Math.round(Number(x.strike) * 100))));
    const wantSide = /\bno\b/i.test(text) ? "NO" : /\byes\b/i.test(text) ? "YES" : null;
    const hold = pos.find((x: Json) => (wantSide ? x.side === wantSide : x.side === "YES" || x.side === "NO"));
    if (!hold) return step(`I don't see an open ${sym} position to sell.`);
    const [m] = yield step("", [call("get_markets", { symbol: sym })]);
    const mk = ((m!.content as Json)?.markets ?? []).find((x: Json) => x.marketId === hold.marketId);
    const bid = hold.side === "NO" ? mk?.no?.bid : mk?.yes?.bid;
    if (!bid) return step("There is no bid to sell into right now; you could place a limit order in the trade form.");
    const qty = s.qty !== null ? Math.min(s.qty, hold.qty) : hold.qty;
    const [c] = yield step("", [call("prepare_trade", { marketId: hold.marketId, intent: `SELL_${hold.side}`, orderType: "MARKET", qty, priceCents: bid })]);
    if (c!.isError) return step((c!.content as Json).refused.say);
    return step(`Here is a card to sell your ${sym} ${hold.side} at ${cents(bid)} or better.`);
  }

  if (/\b(close|closes|settles?|payoff|happens?)\b.*\bif\b|\bif it closes\b/i.test(text) && sym && /\bmy\b/i.test(text)) {
    const price = /(?:at|to)\s+\$?(\d+(?:\.\d+)?)/i.exec(text);
    if (price) {
      const [r] = yield step("", [call("compute_payoff", { closePrice: Number(price[1]), symbol: sym })]);
      const c = r!.content as Json;
      if (r!.isError || !c.positions?.length) return step(`You have no open ${sym} positions.`);
      return step(`If ${sym} closes at $${c.closePrice}, your ${sym} positions pay $${c.totalPayout} in total.`);
    }
  }

  if (/\bhow does\b|\bwhat is\b|\bexplain\b|\bwhy is\b/i.test(text) && !(s.riskMicro !== null || s.qty !== null)) {
    if (sym) {
      const [m] = yield step("", [call("get_markets", { symbol: sym })]);
      const mk = ((m!.content as Json)?.markets ?? []).find((x: Json) => s.strikesCents.includes(x.strikeCents)) ?? (m!.content as Json)?.markets?.[0];
      if (mk?.yes?.bid != null && mk?.no?.ask != null) {
        return step(`On ${mk.question} the best Yes bid is ${cents(mk.yes.bid)}, so No costs ${cents(mk.no.ask)} to buy: the No ask is 100 minus the Yes bid.`);
      }
    }
    return step("Buy No mints a Yes and No pair for $1.00 and sells the Yes on the book in one step, so you pay 100 minus the Yes bid. No pays $1.00 if the stock closes below the strike.");
  }

  const dir = direction(text);
  if (sym && (dir || s.strikesCents.length)) {
    const [m] = yield step("", [call("get_markets", { symbol: sym })]);
    if (m!.isError) return step((m!.content as Json).refused.say);
    const markets = ((m!.content as Json)?.markets ?? []) as Json[];
    if (!markets.length) return step(`There are no ${sym} markets today.`);
    const want = s.strikesCents[0];
    const mk = want === undefined ? markets[Math.floor(markets.length / 2)] : markets.reduce((b, x) => (Math.abs(x.strikeCents - want) < Math.abs(b.strikeCents - want) ? x : b));
    if (!dir) return step(`${mk.question} Yes is ${cents(mk.yes.ask)} to buy and No is ${cents(mk.no.ask)}. Tell me which side and how much you want to risk.`);
    if (s.riskMicro === null && s.qty === null) return step(`${mk.question} ${dir} is ${cents(dir === "YES" ? mk.yes.ask : mk.no.ask)} to buy. How much do you want to risk, or how many contracts?`);
    const ask = dir === "YES" ? mk.yes.ask : mk.no.ask;
    if (!ask) return step("There is nothing to buy at the moment; you could place a limit order in the trade form.");
    const qty = s.qty ?? Math.floor(Number(s.riskMicro!) / (ask * 10_000));
    const [c] = yield step("", [call("prepare_trade", { marketId: mk.marketId, intent: `BUY_${dir}`, orderType: "MARKET", qty: Math.max(1, qty), priceCents: ask })]);
    if (c!.isError) return step((c!.content as Json).refused.say);
    return step(`${dir} on ${mk.question} is ${cents(ask)} to buy. Here is the card; it shows the most you can pay.`);
  }

  if (sym) {
    const [m] = yield step("", [call("get_markets", { symbol: sym })]);
    const markets = ((m!.content as Json)?.markets ?? []) as Json[];
    const lines = markets.slice(0, 5).map((x) => `$${x.strike}: Yes ${x.yes.ask ?? "-"}¢, No ${x.no.ask ?? "-"}¢`);
    return step(lines.length ? `${sym} strikes today:\n${lines.join("\n")}` : `There are no ${sym} markets today.`);
  }
  return step(`I can help with ${Object.keys(TICKER_NAMES).join(", ")} markets, your positions and orders.`);
}

export class ReferenceRunner implements ModelRunner {
  readonly model = "reference";
  start(a: StartArgs): Conversation {
    const g = plan(a);
    let pending: ToolResult[] = [];
    let first = true;
    let done = false;
    return {
      async next() {
        if (done) return step("");
        const r = first ? g.next() : g.next(pending);
        first = false;
        if (r.done) done = true;
        return r.value;
      },
      addResults(res) {
        pending = res;
      },
    };
  }
}

/** Scripted runner for tests: replays fixed steps regardless of tool results. */
export class ScriptedRunner implements ModelRunner {
  readonly model = "scripted";
  constructor(private readonly steps: (results: ToolResult[][]) => Step[]) {}
  start(): Conversation {
    const results: ToolResult[][] = [];
    let i = 0;
    const self = this;
    return {
      async next() {
        const s = self.steps(results);
        return s[i++] ?? step("");
      },
      addResults(r) {
        results.push(r);
      },
    };
  }
}
export { step as makeStep, call as makeCall };
