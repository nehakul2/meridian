/**
 * Tx decode check (MER-101, Section 3.2): before a card is shown, the unsigned transaction the
 * Tx Builder returned is decoded and its instruction, market, side, price and quantity are
 * compared with the request and the summary the card will show. Any mismatch hides the card.
 *
 * Accounts behind an address lookup table are resolved from the table contents the Tx Builder
 * returned with the transaction (the assistant has no RPC).
 */
import { BorshCoder, Idl } from "@coral-xyz/anchor";
import { ComputeBudgetProgram, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function findIdl(): string {
  if (process.env.MERIDIAN_IDL) return process.env.MERIDIAN_IDL;
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    const p = join(dir, "programs/meridian/idl/meridian.json");
    if (existsSync(p)) return p;
    dir = dirname(dir);
  }
  throw new Error("meridian.json IDL not found; set MERIDIAN_IDL");
}

const IDL = JSON.parse(readFileSync(findIdl(), "utf8")) as Idl;
export const PROGRAM_ID = new PublicKey(IDL.address);
const coder = new BorshCoder(IDL);
const ATA_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

const accountIndex = (ix: string, name: string): number => {
  const def = IDL.instructions.find((i) => i.name === ix);
  return def ? def.accounts.findIndex((a) => a.name === name) : -1;
};

export interface DecodedIx {
  program: PublicKey;
  name: string | null;
  data: Record<string, unknown>;
  accounts: PublicKey[];
}

export interface LookupTable {
  key: string;
  addresses: string[];
}

export function decodeTx(b64: string, tables: LookupTable[] = []): { tx: VersionedTransaction; feePayer: PublicKey; ixs: DecodedIx[] } {
  const tx = VersionedTransaction.deserialize(Buffer.from(b64, "base64"));
  const msg = tx.message;
  // Account order for v0: static keys, then every table's writable indexes, then readonly ones.
  const writable: PublicKey[] = [];
  const readonly: PublicKey[] = [];
  for (const l of msg.addressTableLookups) {
    const t = tables.find((x) => x.key === l.accountKey.toBase58());
    if (!t) throw new Error(`lookup table ${l.accountKey.toBase58()} contents not provided`);
    const at = (i: number) => {
      const a = t.addresses[i];
      if (!a) throw new Error(`lookup index ${i} out of range`);
      return new PublicKey(a);
    };
    writable.push(...l.writableIndexes.map(at));
    readonly.push(...l.readonlyIndexes.map(at));
  }
  const keys = [...msg.staticAccountKeys, ...writable, ...readonly];
  const ixs = msg.compiledInstructions.map((ix) => {
    const program = keys[ix.programIdIndex]!;
    const accounts = ix.accountKeyIndexes.map((i) => keys[i]!);
    if (!program.equals(PROGRAM_ID)) return { program, name: null, data: {}, accounts };
    const d = coder.instruction.decode(Buffer.from(ix.data)) as { name: string; data: Record<string, unknown> } | null;
    return { program, name: d?.name ?? null, data: d?.data ?? {}, accounts };
  });
  return { tx, feePayer: msg.staticAccountKeys[0]!, ixs };
}

export type CheckResult = { ok: true } | { ok: false; reason: string };

const num = (v: unknown) => Number(String(v));
const variant = (v: unknown) => (v && typeof v === "object" ? Object.keys(v)[0] : undefined);

export interface TradeExpect {
  owner: string;
  request: { marketId: string; intent: string; orderType: string; qty: number; priceCents: number };
  summary: Record<string, unknown>;
}

/** Spec 7.4: the instruction an intent and order type must compile to. */
export function expectedInstruction(intent: string, orderType: string): string {
  if (intent === "BUY_NO") return orderType === "MARKET" ? "buy_no_market" : "buy_no_limit";
  if (intent === "SELL_NO") return orderType === "MARKET" ? "sell_no" : "place_order";
  return "place_order";
}

function common(b64: string, tables: LookupTable[], owner: string, extraPrograms: PublicKey[] = []) {
  let d: ReturnType<typeof decodeTx>;
  try {
    d = decodeTx(b64, tables);
  } catch (e) {
    return { err: `undecodable: ${(e as Error).message}` } as const;
  }
  if (d.feePayer.toBase58() !== owner) return { err: "fee payer is not the signed-in wallet" } as const;
  const allowed = [PROGRAM_ID, ComputeBudgetProgram.programId, ...extraPrograms];
  const stray = d.ixs.find((x) => !allowed.some((p) => p.equals(x.program)));
  if (stray) return { err: `unexpected program ${stray.program.toBase58()}` } as const;
  const mer = d.ixs.filter((x) => x.program.equals(PROGRAM_ID));
  if (mer.some((x) => x.name === null)) return { err: "undecodable Meridian instruction" } as const;
  return { d, mer } as const;
}

function ownerAndMarket(ix: DecodedIx, owner: string, marketIds: string[]): string | null {
  const name = ix.name!;
  const ui = Math.max(accountIndex(name, "user"), accountIndex(name, "owner"));
  if (ui < 0 || ix.accounts[ui]?.toBase58() !== owner) return `${name}: user account is not the signed-in wallet`;
  const mi = accountIndex(name, "market");
  if (mi < 0 || !marketIds.includes(ix.accounts[mi]?.toBase58() ?? "")) return `${name}: market account does not match`;
  return null;
}

export function checkTrade(b64: string, tables: LookupTable[], e: TradeExpect): CheckResult {
  const c = common(b64, tables, e.owner);
  if ("err" in c) return { ok: false, reason: c.err! };
  const { mer } = c;
  const { request: r, summary: s } = e;
  const last = mer.at(-1);
  if (!last) return { ok: false, reason: "no Meridian instruction" };
  // Only a bundled withdraw and merge may come before the trade (Tx Builder RED-11, TRD-14).
  for (const x of mer.slice(0, -1)) {
    if (x.name !== "withdraw" && x.name !== "merge_pair") return { ok: false, reason: `unexpected ${x.name} before the trade` };
    const om = ownerAndMarket(x, e.owner, [r.marketId]);
    if (om) return { ok: false, reason: om };
  }
  const want = expectedInstruction(r.intent, r.orderType);
  if (last.name !== want) return { ok: false, reason: `instruction ${last.name}, expected ${want}` };
  if (s.instruction !== undefined && s.instruction !== want) return { ok: false, reason: `summary instruction ${String(s.instruction)}, expected ${want}` };
  const om = ownerAndMarket(last, e.owner, [r.marketId]);
  if (om) return { ok: false, reason: om };

  const isNo = r.intent === "BUY_NO" || r.intent === "SELL_NO";
  const yesPrice = isNo ? 100 - r.priceCents : r.priceCents;
  const data = last.data;
  const txPrice = num(data.price ?? data.min_yes_price ?? data.yes_price ?? data.max_yes_price);
  if (txPrice !== yesPrice) return { ok: false, reason: `price ${txPrice}, expected Yes ${yesPrice}` };
  if (num(data.qty) !== r.qty) return { ok: false, reason: `qty ${num(data.qty)}, expected ${r.qty}` };
  if (last.name === "place_order") {
    const side = variant(data.side);
    const wantSide = r.intent === "SELL_YES" ? "ask" : "bid";
    if (side?.toLowerCase() !== wantSide) return { ok: false, reason: `side ${side}, expected ${wantSide}` };
    const tif = variant(data.tif)?.toLowerCase();
    const wantTif = r.orderType === "MARKET" ? "ioc" : "gtc";
    if (tif !== wantTif) return { ok: false, reason: `time in force ${tif}, expected ${wantTif}` };
  }
  // The summary the card shows must describe the same order.
  if (s.intent !== r.intent) return { ok: false, reason: `summary intent ${String(s.intent)}` };
  if (num(s.qty) !== r.qty) return { ok: false, reason: `summary qty ${String(s.qty)}` };
  if (num(s.worstPriceCents) !== r.priceCents) return { ok: false, reason: `summary price ${String(s.worstPriceCents)}` };
  if (s.yesPriceCents !== undefined && num(s.yesPriceCents) !== yesPrice) return { ok: false, reason: `summary Yes price ${String(s.yesPriceCents)}` };
  if (s.orderType !== undefined && s.orderType !== r.orderType) return { ok: false, reason: `summary order type ${String(s.orderType)}` };
  return { ok: true };
}

export function checkCancel(b64: string, tables: LookupTable[], e: { owner: string; request: { marketId: string; orderId?: string; all?: boolean } }): CheckResult {
  const c = common(b64, tables, e.owner);
  if ("err" in c) return { ok: false, reason: c.err! };
  const cancels = c.mer.filter((x) => x.name === "cancel_order" || x.name === "cancel_all");
  if (cancels.length !== 1) return { ok: false, reason: `expected one cancel, found ${cancels.length}` };
  if (c.mer.some((x) => x.name !== "cancel_order" && x.name !== "cancel_all" && x.name !== "withdraw")) return { ok: false, reason: "unexpected instruction in cancel" };
  for (const x of c.mer) {
    const om = ownerAndMarket(x, e.owner, [e.request.marketId]);
    if (om) return { ok: false, reason: om };
  }
  const x = cancels[0]!;
  if (e.request.all === true) return x.name === "cancel_all" ? { ok: true } : { ok: false, reason: "expected cancel_all" };
  if (x.name !== "cancel_order" || String(x.data.order_id) !== e.request.orderId) return { ok: false, reason: "cancelled order id does not match" };
  return { ok: true };
}

export function checkClaim(txs: string[], tables: LookupTable[], e: { owner: string; request: { marketIds: string[] } }): CheckResult {
  for (const b64 of txs) {
    const c = common(b64, tables, e.owner, [ATA_PROGRAM_ID]);
    if ("err" in c) return { ok: false, reason: c.err! };
    if (c.mer.length === 0) return { ok: false, reason: "no Meridian instruction" };
    for (const x of c.mer) {
      if (!["withdraw", "merge_pair", "redeem"].includes(x.name!)) return { ok: false, reason: `unexpected ${x.name} in claim` };
      const om = ownerAndMarket(x, e.owner, e.request.marketIds);
      if (om) return { ok: false, reason: om };
    }
  }
  return { ok: true };
}
