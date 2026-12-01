/** The chain reads the Indexer makes (spec 3.1 C6: account subscribe, logs, backfill). */
import { Commitment, Connection, PublicKey } from "@solana/web3.js";
import { fromRpc, RawTx } from "./decoder.js";
import { coder, PROGRAM_ID } from "./idl.js";

export interface SigInfo {
  signature: string;
  slot: number;
  err: unknown;
}

export interface SigStatus {
  slot: number;
  confirmationStatus?: "processed" | "confirmed" | "finalized";
  err: unknown;
}

export interface TickerDayInfo {
  address: string;
  ticker: string;
  date: number;
  openTime: number;
  closeTime: number;
  mintOpenTime: number;
}

export interface ChainSource {
  /** Newest first, like the RPC method. */
  getSignaturesForAddress(address: string, o: { before?: string; until?: string; limit?: number }): Promise<SigInfo[]>;
  getTransaction(signature: string): Promise<RawTx | null>;
  getSignatureStatuses(signatures: string[]): Promise<(SigStatus | null)[]>;
  getSlot(commitment: "confirmed" | "finalized"): Promise<number>;
  /** Program log notifications at `confirmed`; returns an unsubscribe function. */
  onLogs(cb: (signature: string, slot: number, err: unknown) => void): () => void;
  /** TickerDay account changes at `confirmed`. */
  onTickerDay?(cb: (td: TickerDayInfo) => void): () => void;
  /**
   * Current Config and every TickerDay, read once when the node goes live: the subscriptions
   * only report changes, so accounts written before the Indexer started (or while it was down)
   * would otherwise never reach md:cfg / md:tday.
   */
  snapshot?(): Promise<{ config: ConfigInfo | null; tickerDays: TickerDayInfo[] }>;
  /** Config account changes at `confirmed`. */
  onConfig?(cb: (c: ConfigInfo) => void): () => void;
}

export interface ConfigInfo {
  paused: boolean;
  feeBps: number;
  overrideDelayS: number;
  settleWindowS: number;
}

export class RpcSource implements ChainSource {
  constructor(private readonly conn: Connection, private readonly commitment: Commitment = "confirmed") {}

  async getSignaturesForAddress(address: string, o: { before?: string; until?: string; limit?: number }): Promise<SigInfo[]> {
    const r = await this.conn.getSignaturesForAddress(new PublicKey(address), o, "confirmed");
    return r.map((s) => ({ signature: s.signature, slot: s.slot, err: s.err }));
  }

  async getTransaction(signature: string): Promise<RawTx | null> {
    const r = await this.conn.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    return r ? fromRpc(signature, r as never) : null;
  }

  async getSignatureStatuses(signatures: string[]): Promise<(SigStatus | null)[]> {
    const out: (SigStatus | null)[] = [];
    for (let i = 0; i < signatures.length; i += 256) {
      const r = await this.conn.getSignatureStatuses(signatures.slice(i, i + 256), { searchTransactionHistory: true });
      out.push(...r.value.map((v) => (v ? { slot: v.slot, confirmationStatus: v.confirmationStatus, err: v.err } : null)));
    }
    return out;
  }

  getSlot(commitment: "confirmed" | "finalized"): Promise<number> {
    return this.conn.getSlot(commitment);
  }

  onLogs(cb: (signature: string, slot: number, err: unknown) => void): () => void {
    const id = this.conn.onLogs(PROGRAM_ID, (l, ctx) => cb(l.signature, ctx.slot, l.err), this.commitment);
    return () => void this.conn.removeOnLogsListener(id);
  }

  onConfig(cb: (c: ConfigInfo) => void): () => void {
    const id = this.conn.onAccountChange(configAddress(), (a) => {
      const c = decodeConfig(a.data);
      if (c) cb(c);
    }, { commitment: this.commitment });
    return () => void this.conn.removeAccountChangeListener(id);
  }

  onTickerDay(cb: (td: TickerDayInfo) => void): () => void {
    const id = this.conn.onProgramAccountChange(PROGRAM_ID, (a) => {
      const td = decodeTickerDay(a.accountId, a.accountInfo.data);
      if (td) cb(td);
    }, { commitment: this.commitment, filters: [tickerDayFilter()] });
    return () => void this.conn.removeProgramAccountChangeListener(id);
  }

  async snapshot(): Promise<{ config: ConfigInfo | null; tickerDays: TickerDayInfo[] }> {
    const [cfg, tds] = await Promise.all([
      this.conn.getAccountInfo(configAddress(), this.commitment),
      this.conn.getProgramAccounts(PROGRAM_ID, { commitment: this.commitment, filters: [tickerDayFilter()] }),
    ]);
    return {
      config: cfg ? decodeConfig(cfg.data) : null,
      tickerDays: tds.map((a) => decodeTickerDay(a.pubkey, a.account.data)).filter((x): x is TickerDayInfo => x !== null),
    };
  }
}

const configAddress = () => PublicKey.findProgramAddressSync([Buffer.from("config")], PROGRAM_ID)[0];

function tickerDayFilter() {
  const disc = Buffer.from((coder as unknown as { accounts: { accountDiscriminator(n: string): Buffer } }).accounts.accountDiscriminator("TickerDay"));
  return { memcmp: { offset: 0, bytes: disc.toString("base64"), encoding: "base64" as const } };
}

export function decodeConfig(data: Buffer): ConfigInfo | null {
  try {
    const d = coder.accounts.decode("Config", data) as Record<string, unknown>;
    const n = (k: string) => Number((d[k] as { toString(): string }).toString());
    return { paused: Boolean(d.paused), feeBps: n("fee_bps"), overrideDelayS: n("override_delay_s"), settleWindowS: n("settle_window_s") };
  } catch {
    return null; // not decodable: ignore
  }
}

export function decodeTickerDay(address: PublicKey, data: Buffer): TickerDayInfo | null {
  try {
    const d = coder.accounts.decode("TickerDay", data) as Record<string, unknown>;
    const n = (k: string) => Number((d[k] as { toString(): string }).toString());
    return {
      address: address.toBase58(),
      ticker: Buffer.from(d.ticker as number[]).toString("utf8").replace(/\0+$/, ""),
      date: n("date"), openTime: n("open_time"), closeTime: n("close_time"), mintOpenTime: n("mint_open_time"),
    };
  } catch {
    return null; // not decodable: ignore
  }
}
