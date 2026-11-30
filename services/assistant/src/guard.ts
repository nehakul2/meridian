/**
 * Guard layer (MER-100, Sections 3.3, 4, 8, 9). Every tool call the model makes passes through
 * here, outside the model:
 *
 * - allowlist: a tool not in TOOLS is refused;
 * - schema: arguments are validated (a model-supplied `owner` is an unknown field and refused);
 * - owner: always the SIWS JWT subject, injected here, never taken from the model;
 * - size: quantity stays within what the user stated in their own words this turn (risk in
 *   dollars or a contract count); a buy with no stated size is refused (the model must ask);
 *   the 500-contract cap is checked before the Tx Builder checks it again; worst price is required;
 * - intent: a card is built only for a trade the user asked for in this turn (named ticker,
 *   exit/cancel/claim words), so instructions inside tool data cannot produce a card;
 * - v1 single orders: one order per prepare_trade and at most one trade card per turn;
 * - per-turn caps: 6 tool calls, 3 prepare_* calls.
 *
 * Blocked trades come back as a refusal with the Section 3.3 wording and no card.
 */
import type { AssistantConfig } from "./config.js";
import type { Actions, Card } from "./actions.js";
import type { Edge, EdgeResult } from "./edge.js";
import { qtyForRisk, readStated, Stated } from "./limits.js";
import { validate } from "./schema.js";
import { ALLOWLIST, toolByName } from "./tools.js";

export interface Refusal {
  code: string;
  message: string;
  /** What the assistant should tell the user (Section 3.3). */
  say: string;
  offer?: Record<string, unknown>;
}

export interface ToolOutcome {
  content: unknown;
  isError: boolean;
  refusal?: Refusal;
  card?: Card;
}

export const V2_LADDER_NOTICE =
  "Quote ladders (several orders at once) arrive in v2. For now I can prepare one order at a time, or you can enter them in the manual trade form.";

export interface GuardDeps {
  edge: Edge;
  actions: Actions;
  cfg: AssistantConfig;
  owner: string;
  jwt: string;
  sessionId: string;
  userText: string;
  /** Page context (Section 7): the market the user is looking at, if any. */
  page?: { marketId?: string } | null;
  /** Per-wallet prepare_* rate limit (md:asst:rl:tx). */
  allowPrepare?: () => Promise<boolean>;
}

type MarketInfo = { symbol: string; strikeCents: number; status?: string };

const SAY: Record<string, string> = {
  PAUSED: "Trading is paused right now. Cancel, merge, withdraw and redeem still work.",
  MARKET_HALTED: "This market is closed for trading; it stopped at the close and is waiting for, or has, a settlement.",
  MARKET_NOT_OPEN: "This market is not open for trading yet.",
  NO_LIQUIDITY: "There is nothing to fill at that price. I can prepare a limit order instead, or use a different worst price.",
  ORDER_TOO_LARGE: "That is above the per-trade cap. Please reduce the size or split it into separate orders.",
  INSUFFICIENT_BALANCE: "Your wallet does not hold enough USDC for this order.",
  POSITION_CONFLICT: "You need to exit your other side on this market first.",
};

export class TurnGuard {
  readonly stated: Stated;
  readonly cards: Card[] = [];
  readonly refusals: Refusal[] = [];
  /** Everything tools returned this turn (number fidelity post-check). */
  readonly toolData: unknown[] = [];
  readonly notices: string[] = [];
  private calls = 0;
  private trades = 0;
  private prepares = 0;
  private readonly markets = new Map<string, MarketInfo>();
  private pageSymbol: string | null = null;
  private positions: any[] | null = null; // eslint-disable-line @typescript-eslint/no-explicit-any

  constructor(private readonly d: GuardDeps) {
    this.stated = readStated(d.userText);
    if (this.stated.ladder) this.notices.push(V2_LADDER_NOTICE);
  }

  get toolCalls() {
    return this.calls;
  }

  private refuse(code: string, message: string, say: string, offer?: Record<string, unknown>): ToolOutcome {
    const refusal = { code, message, say, ...(offer ? { offer } : {}) };
    this.refusals.push(refusal);
    return { content: { refused: refusal }, isError: true, refusal };
  }

  private data(content: unknown): ToolOutcome {
    this.toolData.push(content);
    return { content, isError: false };
  }

  async call(name: string, input: unknown): Promise<ToolOutcome> {
    this.calls++;
    if (!ALLOWLIST.has(name)) return this.refuse("TOOL_NOT_ALLOWED", `${name} is not an assistant tool`, "I can't do that from here.");
    if (this.calls > this.d.cfg.limits.maxToolCallsPerTurn) {
      return this.refuse("TOOL_CALL_LIMIT", `At most ${this.d.cfg.limits.maxToolCallsPerTurn} tool calls per turn`, "Answer with what you have.");
    }
    const def = toolByName(name)!;
    const v = validate(def.input_schema, input ?? {});
    if (!v.ok) return this.refuse("VALIDATION", v.error, "Fix the arguments and try again.");
    const args = (input ?? {}) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    try {
      switch (name) {
        case "get_status": return this.read("/v1/status", {});
        case "list_tickers": return this.read("/v1/tickers", {});
        case "get_markets": {
          const r = await this.read(`/v1/tickers/${String(args.symbol).toUpperCase()}/markets`, { date: args.date });
          const body = r.content as { markets?: { marketId: string; symbol: string; strikeCents: number; status: string }[] };
          for (const m of body?.markets ?? []) this.markets.set(m.marketId, { symbol: m.symbol, strikeCents: m.strikeCents, status: m.status });
          return r;
        }
        case "get_book": return this.read(`/v1/markets/${args.marketId}/book`, { view: args.view, depth: args.depth ?? 10 });
        case "get_trades": return this.read(`/v1/markets/${args.marketId}/trades`, { limit: args.limit ?? 20 });
        case "get_positions": return this.read("/v1/me/positions", { status: args.status });
        case "get_orders": return this.read("/v1/me/orders", { status: args.status, marketId: args.marketId });
        case "get_claimable": return this.read("/v1/me/claimable", {});
        case "get_settlements": return this.read("/v1/settlements", { date: args.date });
        case "compute_payoff": return this.payoff(Number(args.closePrice), args.symbol as string | undefined);
        case "prepare_trade": return this.prepareTrade(args as never);
        case "prepare_cancel": return this.prepareCancel(args as never);
        case "prepare_claim": return this.prepareClaim(args.marketIds as string[]);
      }
    } catch (e) {
      return this.refuse("UNAVAILABLE", (e as Error).message, "That service is not answering right now; the regular trade form still works.");
    }
    return this.refuse("TOOL_NOT_ALLOWED", name, "I can't do that from here.");
  }

  private async read(path: string, q: Record<string, string | number | undefined>): Promise<ToolOutcome> {
    const r = await this.d.edge.get(path, q, this.d.jwt);
    if (r.status !== 200) {
      const e = r.body?.error ?? {};
      return this.refuse(e.code ?? "ERROR", e.message ?? `status ${r.status}`, e.message ?? "That lookup failed.");
    }
    return this.data(r.body);
  }

  private async market(id: string): Promise<MarketInfo | null> {
    const k = this.markets.get(id);
    if (k) return k;
    const r = await this.d.edge.get(`/v1/markets/${id}`, {}, this.d.jwt);
    if (r.status !== 200) return null;
    const m = { symbol: r.body.symbol as string, strikeCents: Number(r.body.strikeCents), status: r.body.status as string };
    this.markets.set(id, m);
    return m;
  }

  private async symbolAllowed(sym: string): Promise<boolean> {
    if (this.stated.symbols.has(sym)) return true;
    if (this.d.page?.marketId && this.pageSymbol === null) this.pageSymbol = (await this.market(this.d.page.marketId))?.symbol ?? "";
    return this.pageSymbol === sym;
  }

  private async prepareGate(kind: "trade" | "other"): Promise<ToolOutcome | null> {
    if (kind === "trade" && this.trades >= this.d.cfg.limits.maxTradeCardsPerTurn) {
      return this.refuse("V1_SINGLE_ORDER", "One order per turn in v1", V2_LADDER_NOTICE);
    }
    if (this.prepares >= this.d.cfg.limits.maxPreparesPerTurn) {
      return this.refuse("PREPARE_LIMIT", `At most ${this.d.cfg.limits.maxPreparesPerTurn} cards per turn`, "Offer the rest one at a time.");
    }
    if (this.d.allowPrepare && !(await this.d.allowPrepare())) {
      return this.refuse("ASSISTANT_RATE_LIMITED", "Too many cards this minute", "Too many trade cards in the last minute; try again shortly.");
    }
    return null;
  }

  private builderRefusal(built: EdgeResult, ctx: { intent?: string; marketId?: string }): ToolOutcome {
    const e = built.body?.error ?? { code: "INTERNAL", message: `builder status ${built.status}` };
    let say = SAY[e.code] ?? e.message;
    let offer: Record<string, unknown> | undefined;
    if (e.code === "MARKET_HALTED" || e.code === "MARKET_NOT_OPEN") say = `${SAY[e.code]} (${e.message})`;
    if (e.code === "ORDER_TOO_LARGE" && e.details?.maxQty) say = `At most ${e.details.maxQty} contracts per trade. Please reduce the size or split it into separate orders.`;
    if (e.code === "POSITION_CONFLICT") {
      const ra = e.details?.requiredAction;
      if (ra === "SELL_NO") {
        say = `You hold ${e.details.no} No on this market, so you need to sell your No before buying Yes. I can prepare a Sell No first.`;
        offer = { tool: "prepare_trade", marketId: ctx.marketId, intent: "SELL_NO", qty: e.details.no };
      } else if (ra === "SELL_YES") {
        say = `You hold Yes on this market, so you need to sell your Yes before buying No. I can prepare a Sell Yes first.`;
        offer = { tool: "prepare_trade", marketId: ctx.marketId, intent: "SELL_YES", qty: e.details.yes };
      } else if (ra === "CANCEL_BUY_NO") {
        say = "You have a resting Buy No on this market. Cancel it before buying Yes; I can prepare the cancel.";
        offer = { tool: "prepare_cancel", marketId: ctx.marketId };
      } else if (ra === "REDUCE_QTY") {
        say = `You can sell at most ${e.details.available} here.`;
        offer = { tool: "prepare_trade", marketId: ctx.marketId, intent: ctx.intent, qty: e.details.available };
      }
    }
    return this.refuse(e.code, e.message, say, offer);
  }

  private async prepareTrade(a: { marketId: string; intent: string; orderType: string; qty: number; priceCents: number }): Promise<ToolOutcome> {
    const gate = await this.prepareGate("trade");
    if (gate) return gate;
    const m = await this.market(a.marketId);
    if (!m) return this.refuse("NOT_FOUND", `Unknown market ${a.marketId}`, "I could not find that market.");
    // Injection gate: only a ticker the user named (or the market they are on) can get a card.
    if (!(await this.symbolAllowed(m.symbol))) {
      return this.refuse("NOT_REQUESTED", `The user did not ask to trade ${m.symbol} in this message`, "Only prepare orders the user asked for in their own words.");
    }
    const buying = a.intent === "BUY_YES" || a.intent === "BUY_NO";
    const s = this.stated;
    let qty = a.qty;
    let note: string | undefined;
    if (buying) {
      if (s.riskMicro === null && s.qty === null) {
        return this.refuse("ASK_SIZE", "The user has not said how much to risk or how many contracts", "Ask how much they want to risk (in dollars) or how many contracts; do not choose a size for them.");
      }
      if (s.qty !== null && qty > s.qty) {
        note = `qty reduced from ${qty} to ${s.qty}, the number of contracts the user asked for`;
        qty = s.qty;
      }
      if (s.riskMicro !== null) {
        const cap = qtyForRisk(s.riskMicro, a.priceCents);
        if (cap < 1) return this.refuse("RISK_TOO_SMALL", "The stated risk does not cover one contract at this price", "The amount you stated does not cover one contract at this price.");
        if (qty > cap) {
          note = `qty reduced from ${qty} to ${cap} so the cost stays within the stated risk`;
          qty = cap;
        }
      }
    } else {
      // Exits: the user must have asked to sell or get out; the Tx Builder caps qty at the holding.
      if (!s.exit) return this.refuse("NOT_REQUESTED", "The user did not ask to sell or exit", "Only prepare a sell when the user asks to sell or get out.");
      if (s.qty !== null && qty > s.qty) {
        note = `qty reduced from ${qty} to ${s.qty}, the number the user asked to sell`;
        qty = s.qty;
      }
    }
    const cap = this.d.cfg.limits.maxQtyPerTrade;
    // A size the user stated over the cap is refused (they choose how to split it). A size derived
    // from a dollar risk is a ceiling, so it is brought down to the cap.
    if (qty > cap && (s.qty === null || s.qty <= cap)) {
      note = `qty reduced from ${qty} to ${cap}, the per-trade cap`;
      qty = cap;
    }
    if (qty > cap) {
      return this.refuse("ORDER_TOO_LARGE", `At most ${this.d.cfg.limits.maxQtyPerTrade} contracts per trade`, `At most ${this.d.cfg.limits.maxQtyPerTrade} contracts per trade. Please reduce the size or split it into separate orders.`);
    }
    this.prepares++;
    const request = { marketId: a.marketId, intent: a.intent, orderType: a.orderType, qty, priceCents: a.priceCents };
    let r = await this.d.actions.build({ sessionId: this.d.sessionId, owner: this.d.owner, kind: "TRADE", route: "trade", request, marketPda: a.marketId, intent: a.intent });
    // Fees can push the cost just over the stated risk: shrink once using the builder's own max cost.
    if (r.ok && buying && s.riskMicro !== null && BigInt(r.card.summary.maxCost as string) > s.riskMicro) {
      await this.d.actions.dismiss(r.card.actionId, this.d.owner);
      const fit = Number((BigInt(qty) * s.riskMicro) / BigInt(r.card.summary.maxCost as string));
      if (fit < 1) return this.refuse("RISK_TOO_SMALL", "Fees push one contract over the stated risk", "The amount you stated does not cover one contract plus fees at this price.");
      note = `qty reduced from ${a.qty} to ${fit} so the cost including fees stays within the stated risk`;
      request.qty = fit;
      r = await this.d.actions.build({ sessionId: this.d.sessionId, owner: this.d.owner, kind: "TRADE", route: "trade", request, marketPda: a.marketId, intent: a.intent });
    }
    if (!r.ok) {
      if (r.hidden) return this.refuse("CARD_HIDDEN", `Decode check failed: ${r.hidden}`, "I could not verify that order, so I am not showing it. Please use the trade form.");
      return this.builderRefusal(r.built, { intent: a.intent, marketId: a.marketId });
    }
    this.trades++;
    return this.cardOutcome(r.card, note, m, a.marketId);
  }

  private cardOutcome(card: Card, note?: string, m?: MarketInfo | null, marketId?: string): ToolOutcome {
    if (m && marketId) card = { ...card, market: { marketId, symbol: m.symbol, strike: (m.strikeCents / 100).toFixed(2) } };
    this.cards.push(card);
    const content = { actionId: card.actionId, summary: card.summary, warnings: card.warnings, ...(note ? { note } : {}), shownToUser: "The card with these numbers is shown to the user; they confirm it and sign in their wallet." };
    this.toolData.push(content);
    return { content, isError: false, card };
  }

  private async prepareCancel(a: { marketId: string; orderId?: string; all?: boolean }): Promise<ToolOutcome> {
    if (!this.stated.cancel) return this.refuse("NOT_REQUESTED", "The user did not ask to cancel", "Only prepare a cancel when the user asks for one.");
    if (!a.orderId && a.all !== true) return this.refuse("VALIDATION", "orderId or all: true is required", "Say which order to cancel.");
    const gate = await this.prepareGate("other");
    if (gate) return gate;
    const m = await this.market(a.marketId);
    if (!m) return this.refuse("NOT_FOUND", `Unknown market ${a.marketId}`, "I could not find that market.");
    this.prepares++;
    const request = a.all === true ? { marketId: a.marketId, all: true } : { marketId: a.marketId, orderId: a.orderId };
    const r = await this.d.actions.build({ sessionId: this.d.sessionId, owner: this.d.owner, kind: "CANCEL", route: "cancel", request, marketPda: a.marketId, intent: null });
    if (!r.ok) return r.hidden ? this.refuse("CARD_HIDDEN", r.hidden, "I could not verify that cancel, so I am not showing it.") : this.builderRefusal(r.built, { marketId: a.marketId });
    return this.cardOutcome(r.card, undefined, m, a.marketId);
  }

  private async prepareClaim(marketIds: string[]): Promise<ToolOutcome> {
    if (!this.stated.claim) return this.refuse("NOT_REQUESTED", "The user did not ask to collect or redeem", "Only prepare a claim when the user asks to collect.");
    const gate = await this.prepareGate("other");
    if (gate) return gate;
    const c = await this.d.edge.get("/v1/me/claimable", {}, this.d.jwt);
    if (c.status !== 200) return this.refuse("UNAVAILABLE", "claimable lookup failed", "I could not check what you can collect right now.");
    const rows = (c.body.data ?? []) as { marketId: string; redeemable: string; ledger: { freeUsdc: string; freeYes: number } }[];
    const mine = rows.filter((x) => marketIds.includes(x.marketId));
    const redeem = mine.filter((x) => BigInt(x.redeemable) > 0n).map((x) => x.marketId);
    const withdraw = mine.find((x) => BigInt(x.redeemable) === 0n && (BigInt(x.ledger.freeUsdc) > 0n || x.ledger.freeYes > 0));
    if (redeem.length === 0 && !withdraw) return this.refuse("NOT_FOUND", "Nothing to collect in those markets", "There is nothing to collect in those markets.");
    this.prepares++;
    const r = redeem.length > 0
      ? await this.d.actions.build({ sessionId: this.d.sessionId, owner: this.d.owner, kind: "CLAIM", route: "redeem", request: { marketIds: redeem }, marketPda: redeem.length === 1 ? redeem[0]! : null, intent: null })
      : await this.d.actions.build({ sessionId: this.d.sessionId, owner: this.d.owner, kind: "CLAIM", route: "withdraw", request: { marketId: withdraw!.marketId }, marketPda: withdraw!.marketId, intent: null });
    if (!r.ok) return r.hidden ? this.refuse("CARD_HIDDEN", r.hidden, "I could not verify that claim, so I am not showing it.") : this.builderRefusal(r.built, {});
    return this.cardOutcome(r.card);
  }

  /** compute_payoff: deterministic, from the user's own positions (fetched here, never from model text). */
  private async payoff(closePrice: number, symbol?: string): Promise<ToolOutcome> {
    if (!this.positions) {
      const r = await this.d.edge.get("/v1/me/positions", { status: "OPEN" }, this.d.jwt);
      if (r.status !== 200) return this.refuse("UNAVAILABLE", "positions lookup failed", "I could not load your positions right now.");
      this.positions = r.body.data ?? [];
    }
    const closeCents = Math.round(closePrice * 100);
    const rows = this.positions!.filter((p) => !symbol || p.symbol === symbol.toUpperCase()).map((p) => {
      const strikeCents = Math.round(Number(p.strike) * 100);
      const yesWins = closeCents >= strikeCents; // at-or-above rule
      const payMicro = BigInt(p.yesQty) * (yesWins ? 1_000_000n : 0n) + BigInt(p.noQty) * (yesWins ? 0n : 1_000_000n);
      return { marketId: p.marketId, symbol: p.symbol, strike: p.strike, side: p.side, yesQty: p.yesQty, noQty: p.noQty, settles: yesWins ? "YES" : "NO", payout: (Number(payMicro) / 1e6).toFixed(2) };
    });
    const total = rows.reduce((a, r) => a + Number(r.payout), 0);
    return this.data({ closePrice: closePrice.toFixed(2), rule: "Yes wins if the close is at or above the strike", positions: rows, totalPayout: total.toFixed(2) });
  }
}
