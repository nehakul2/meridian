/**
 * The assistant's tools (trading_assistant_agent.md Section 4). Each is a thin wrapper over one
 * public route. These definitions are a contract: changes go through the Contract agent.
 *
 * No schema has an owner or wallet field: the guard injects the signed-in wallet from the SIWS
 * JWT, and `additionalProperties: false` makes a model-supplied `owner` a validation error.
 */
import type { Schema } from "./schema.js";

const PUBKEY = "^[1-9A-HJ-NP-Za-km-z]{32,44}$";
const marketId: Schema = { type: "string", pattern: PUBKEY, description: "Market address (marketId from get_markets)" };

export interface ToolDef {
  name: string;
  description: string;
  input_schema: Schema & { type: "object" };
  kind: "read" | "local" | "prepare";
}

const obj = (properties: Record<string, Schema>, required: string[] = []): Schema & { type: "object" } => ({
  type: "object", properties, required, additionalProperties: false,
});

export const TOOLS: readonly ToolDef[] = [
  { name: "get_status", kind: "read", description: "Market phase today, open and close times, whether trading is paused, and server time.", input_schema: obj({}) },
  { name: "list_tickers", kind: "read", description: "The tickers with their live underlying price and previous close.", input_schema: obj({}) },
  {
    name: "get_markets", kind: "read",
    description: "Strikes for one ticker on a trading day, with Yes/No bid and ask in cents, implied probability and status.",
    input_schema: obj({
      symbol: { type: "string", pattern: "^[A-Za-z]{1,8}$" },
      date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "YYYY-MM-DD; today when omitted" },
    }, ["symbol"]),
  },
  {
    name: "get_book", kind: "read", description: "Order book levels for a market, in Yes or No terms.",
    input_schema: obj({ marketId, view: { type: "string", enum: ["YES", "NO"] }, depth: { type: "integer", minimum: 1, maximum: 10 } }, ["marketId"]),
  },
  {
    name: "get_trades", kind: "read", description: "Recent fills on a market.",
    input_schema: obj({ marketId, limit: { type: "integer", minimum: 1, maximum: 20 } }, ["marketId"]),
  },
  {
    name: "get_positions", kind: "read", description: "The signed-in user's positions with P&L.",
    input_schema: obj({ status: { type: "string", enum: ["OPEN", "SETTLED", "ALL"] } }),
  },
  {
    name: "get_orders", kind: "read", description: "The signed-in user's orders.",
    input_schema: obj({ status: { type: "string", enum: ["OPEN", "ALL"] }, marketId }),
  },
  { name: "get_claimable", kind: "read", description: "Ledger proceeds and redeemable winners the signed-in user can collect.", input_schema: obj({}) },
  {
    name: "get_settlements", kind: "read", description: "Recorded close prices and outcomes for a trading day.",
    input_schema: obj({ date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" } }, ["date"]),
  },
  {
    name: "compute_payoff", kind: "local",
    description: "What the signed-in user's positions pay at a hypothetical close price (deterministic, from their positions).",
    input_schema: obj({
      closePrice: { type: "number", minimum: 0, maximum: 1_000_000, description: "Close price in dollars" },
      symbol: { type: "string", pattern: "^[A-Za-z]{1,8}$", description: "Only this ticker's positions" },
    }, ["closePrice"]),
  },
  {
    name: "prepare_trade", kind: "prepare",
    description:
      "Build ONE order for the user to confirm. qty must stay within what the user stated (risk or contracts); priceCents is the limit price, or the worst acceptable price for a MARKET order, in the intent's own terms (No intents in No cents). Returns a summary and an actionId; the user confirms on the card.",
    input_schema: obj({
      marketId,
      intent: { type: "string", enum: ["BUY_YES", "SELL_YES", "BUY_NO", "SELL_NO"] },
      orderType: { type: "string", enum: ["MARKET", "LIMIT"] },
      qty: { type: "integer", minimum: 1, maximum: 1_000_000 },
      priceCents: { type: "integer", minimum: 1, maximum: 99 },
    }, ["marketId", "intent", "orderType", "qty", "priceCents"]),
  },
  {
    name: "prepare_cancel", kind: "prepare", description: "Build a cancel for one of the user's open orders, or all of them on a market.",
    input_schema: obj({ marketId, orderId: { type: "string", pattern: "^\\d{1,20}$" }, all: { type: "boolean" } }, ["marketId"]),
  },
  {
    name: "prepare_claim", kind: "prepare", description: "Build a withdraw (ledger proceeds) or redeem (settled winners) for the user's markets.",
    input_schema: obj({ marketIds: { type: "array", items: marketId, minItems: 1, maxItems: 20 } }, ["marketIds"]),
  },
];

export const ALLOWLIST: ReadonlySet<string> = new Set(TOOLS.map((t) => t.name));
export const toolByName = (n: string) => TOOLS.find((t) => t.name === n);
