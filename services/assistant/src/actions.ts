/**
 * Action cards (MER-101, Sections 3.1, 3.2, 5, 6). A `prepare_*` tool builds through the Tx
 * Builder; the unsigned transaction is stored server-side and the model gets only an
 * `actionId` and the Tx Builder summary. Before a card is shown, the transaction is decoded and
 * checked against the request and the summary; a mismatch hides the card and raises an alert.
 *
 * On Confirm the UI fetches the bytes. If the blockhash has aged out, the same request is
 * rebuilt; if any number on the card changed, the UI must show the refreshed card and ask for
 * Confirm again.
 */
import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import { ApiError } from "../../shared/src/http.js";
import type { AssistantConfig } from "./config.js";
import { checkCancel, checkClaim, checkTrade, CheckResult, LookupTable } from "./decode.js";
import type { Edge, EdgeResult, TxRoute } from "./edge.js";
import type { ActionKind, ActionRow, Store } from "./store.js";

export const AK = {
  action: (id: string) => `md:asst:action:${id}`,
};

export interface Card {
  actionId: string;
  kind: ActionKind;
  summary: Record<string, unknown>;
  warnings: string[];
  expiresAtBlockHeight: number;
  /** The market the card is for (from the public API), so the card can show the strike. */
  market?: { marketId: string; symbol: string; strike: string } | null;
}

export interface BuildArgs {
  sessionId: string;
  owner: string;
  kind: ActionKind;
  route: TxRoute;
  /** Tx Builder body without `owner` (the owner is always the JWT subject). */
  request: Record<string, unknown>;
  marketPda: string | null;
  intent: string | null;
}

/** Summary fields that, if changed by a rebuild, need the user to confirm again. */
const BINDING = ["intent", "orderType", "qty", "worstPriceCents", "yesPriceCents", "maxCost", "minProceeds", "payoutIfWin", "upfront", "fee", "copy", "orders", "pairs", "payout", "usdc", "yes", "markets"];

export function numbersChanged(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  return BINDING.filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}

export class Actions {
  constructor(private readonly d: { store: Store; edge: Edge; redis: Redis; cfg: AssistantConfig; nowS: () => number }) {}

  /** Builds through the Tx Builder. Returns the builder's error untouched, or a checked card. */
  async build(a: BuildArgs): Promise<{ ok: true; card: Card; built: EdgeResult } | { ok: false; built: EdgeResult; hidden?: string }> {
    const built = await this.d.edge.build(a.route, { ...a.request, owner: a.owner });
    if (built.status !== 200) return { ok: false, built };
    const check = this.check(a.kind, a.owner, a.request, built.body);
    if (!check.ok) {
      await this.d.store.raiseAlert({
        severity: "PAGE", code: "ASSISTANT_TX_MISMATCH", symbol: null,
        message: `Assistant card hidden: decoded ${a.route} tx does not match its summary (${check.reason}); owner ${a.owner}, request ${JSON.stringify(a.request)}`,
      });
      return { ok: false, built, hidden: check.reason };
    }
    const now = this.d.nowS();
    const row: ActionRow = {
      id: randomUUID(), sessionId: a.sessionId, owner: a.owner, kind: a.kind, marketPda: a.marketPda, intent: a.intent,
      request: a.request, summary: built.body.summary,
      tx: { transaction: built.body.transaction, transactions: built.body.transactions, lookupTables: built.body.lookupTables, warnings: built.body.warnings ?? [], builtAt: now },
      lastValidBlockHeight: Number(built.body.lastValidBlockHeight ?? 0), status: "PROPOSED", signature: null, createdAt: now, updatedAt: now,
    };
    await this.d.store.insertAction(row);
    await this.cache(row);
    return { ok: true, built, card: this.card(row) };
  }

  check(kind: ActionKind, owner: string, request: Record<string, unknown>, body: Record<string, any>): CheckResult { // eslint-disable-line @typescript-eslint/no-explicit-any
    const tables = (body.lookupTables ?? []) as LookupTable[];
    if (typeof body.transaction !== "string" || !body.summary) return { ok: false, reason: "builder response has no transaction or summary" };
    if (kind === "TRADE") return checkTrade(body.transaction, tables, { owner, request: request as never, summary: body.summary });
    if (kind === "CANCEL") return checkCancel(body.transaction, tables, { owner, request: request as never });
    const marketIds = (request.marketIds as string[] | undefined) ?? [request.marketId as string];
    return checkClaim((body.transactions as string[] | undefined) ?? [body.transaction], tables, { owner, request: { marketIds } });
  }

  card(row: ActionRow): Card {
    return { actionId: row.id, kind: row.kind, summary: row.summary, warnings: row.tx.warnings, expiresAtBlockHeight: row.lastValidBlockHeight };
  }

  private async cache(row: ActionRow) {
    const k = AK.action(row.id);
    await this.d.redis.multi()
      .hset(k, { owner: row.owner, status: row.status, tx_base64: row.tx.transaction, last_valid_block_height: String(row.lastValidBlockHeight) })
      .expire(k, this.d.cfg.blockhashMaxAgeS + 30)
      .exec();
  }

  /** Bound to the owner: another wallet gets 404 ACTION_NOT_OWNER, never the row. */
  private async owned(id: string, owner: string): Promise<ActionRow> {
    const row = await this.d.store.getAction(id);
    if (!row || row.owner !== owner) throw new ApiError("ACTION_NOT_OWNER", "No such action");
    return row;
  }

  /** GET /v1/assistant/actions/{id}: the bytes for the wallet, rebuilt if the blockhash aged out. */
  async fetch(id: string, owner: string) {
    const row = await this.owned(id, owner);
    if (row.status === "DISMISSED" || row.status === "LANDED" || row.status === "SUBMITTED") {
      throw new ApiError("ACTION_EXPIRED", `This card is ${row.status.toLowerCase()}`, { status: row.status });
    }
    const now = this.d.nowS();
    let rebuilt = false;
    let changed: string[] = [];
    if (now - row.tx.builtAt > this.d.cfg.blockhashMaxAgeS) {
      const route: TxRoute = row.kind === "TRADE" ? "trade" : row.kind === "CANCEL" ? "cancel" : (row.request.marketIds ? "redeem" : "withdraw");
      const built = await this.d.edge.build(route, { ...row.request, owner });
      if (built.status !== 200) {
        await this.d.store.updateAction(id, { status: "EXPIRED", updatedAt: now });
        const e = built.body?.error ?? {};
        throw new ApiError("ACTION_EXPIRED", `The card expired and could not be rebuilt: ${e.message ?? "unknown error"}`, { builder: e });
      }
      const check = this.check(row.kind, owner, row.request, built.body);
      if (!check.ok) {
        await this.d.store.raiseAlert({ severity: "PAGE", code: "ASSISTANT_TX_MISMATCH", symbol: null, message: `Rebuilt tx for action ${id} failed the decode check (${check.reason})` });
        await this.d.store.updateAction(id, { status: "EXPIRED", updatedAt: now });
        throw new ApiError("ACTION_EXPIRED", "The card expired and the rebuilt transaction failed verification");
      }
      changed = numbersChanged(row.summary, built.body.summary);
      rebuilt = true;
      row.summary = built.body.summary;
      row.tx = { transaction: built.body.transaction, transactions: built.body.transactions, lookupTables: built.body.lookupTables, warnings: built.body.warnings ?? [], builtAt: now };
      row.lastValidBlockHeight = Number(built.body.lastValidBlockHeight ?? 0);
      // A changed number needs a fresh Confirm on the refreshed card, so the action goes back to PROPOSED.
      row.status = changed.length ? "PROPOSED" : "CONFIRMED_BY_USER";
      await this.d.store.updateAction(id, { summary: row.summary, tx: row.tx, lastValidBlockHeight: row.lastValidBlockHeight, status: row.status, updatedAt: now });
      await this.cache(row);
    } else {
      row.status = "CONFIRMED_BY_USER";
      await this.d.store.updateAction(id, { status: row.status, updatedAt: now });
    }
    const needsConfirm = changed.length > 0;
    return {
      actionId: id,
      // When a number changed, no bytes: the UI shows the refreshed summary and asks for Confirm again.
      transaction: needsConfirm ? null : row.tx.transaction,
      ...(row.tx.transactions && !needsConfirm ? { transactions: row.tx.transactions } : {}),
      summary: row.summary,
      warnings: row.tx.warnings,
      rebuilt,
      changed,
      needsConfirm,
    };
  }

  async result(id: string, owner: string, b: { status?: unknown; signature?: unknown; error?: unknown }) {
    const row = await this.owned(id, owner);
    if (b.status !== "SUBMITTED" && b.status !== "FAILED") throw new ApiError("VALIDATION", "status must be SUBMITTED or FAILED", { field: "status" });
    if (b.status === "SUBMITTED" && (typeof b.signature !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(b.signature))) {
      throw new ApiError("VALIDATION", "signature must be a base58 transaction signature", { field: "signature" });
    }
    if (row.status === "DISMISSED" || row.status === "LANDED") throw new ApiError("ACTION_EXPIRED", `This card is ${row.status.toLowerCase()}`);
    await this.d.store.updateAction(id, { status: b.status, signature: b.status === "SUBMITTED" ? (b.signature as string) : null, updatedAt: this.d.nowS() });
    return { actionId: id, status: b.status };
  }

  async dismiss(id: string, owner: string) {
    const row = await this.owned(id, owner);
    if (row.status === "SUBMITTED" || row.status === "LANDED") throw new ApiError("ACTION_EXPIRED", `This card is ${row.status.toLowerCase()}`);
    await this.d.store.updateAction(id, { status: "DISMISSED", updatedAt: this.d.nowS() });
    await this.d.redis.del(AK.action(id));
    return { actionId: id, status: "DISMISSED" };
  }
}
