/**
 * Moves assistant action cards from SUBMITTED to LANDED (trading_assistant_agent.md Section 3.2,
 * deferred in docs/phase10-coverage.md). The panel reports the signature when the wallet sends
 * the transaction (SUBMITTED); the card has landed once the Indexer has decoded that
 * transaction's events. Every Meridian instruction emits at least one event (a trade, a resting
 * order, a cancel, a redeem), so "an event with this signature" covers every card kind, not
 * only fills.
 *
 * Reads `md:events` (the Indexer's stream, spec 6.3) with its own consumer group, read only:
 * it never appends. A `Dropped` control entry (the confirmed transaction was forked away) moves
 * a LANDED card back to SUBMITTED. The group starts one day back on first creation: a card's
 * blockhash expires within about a minute, so older signatures cannot still land.
 */
import type { Redis } from "ioredis";
import { fromFields, STREAM_KEY } from "../../shared/src/events.js";
import type { Store } from "./store.js";

export const LANDER_GROUP = "assistant";

type Entries = [string, string[]][];
interface StreamCalls {
  xgroup(...args: (string | number)[]): Promise<unknown>;
  xreadgroup(...args: (string | number)[]): Promise<unknown>;
  xack(key: string, group: string, ...ids: string[]): Promise<unknown>;
}

export interface LanderLog {
  info(msg: string, f?: Record<string, unknown>): void;
  error(msg: string, f?: Record<string, unknown>): void;
}

export class ActionLander {
  private readonly redis: StreamCalls;
  private groupReady = false;
  private drainedPending = false;
  private stopped = false;

  constructor(
    redis: Pick<Redis, "xgroup" | "xreadgroup" | "xack">,
    private readonly store: Pick<Store, "landSubmitted" | "unlandDropped">,
    private readonly o: { nowS: () => number; log?: LanderLog; consumer?: string; startBackS?: number } ,
  ) {
    this.redis = redis as unknown as StreamCalls;
  }

  private async ensureGroup() {
    if (this.groupReady) return;
    const start = `${(this.o.nowS() - (this.o.startBackS ?? 86_400)) * 1000}-0`;
    try {
      await this.redis.xgroup("CREATE", STREAM_KEY, LANDER_GROUP, start, "MKSTREAM");
    } catch (e) {
      if (!String((e as Error).message).includes("BUSYGROUP")) throw e;
    }
    this.groupReady = true;
  }

  /** One read of up to `count` entries. Returns the action ids landed and un-landed. */
  async poll(blockMs = 0, count = 500): Promise<{ landed: string[]; unlanded: string[]; entries: number }> {
    await this.ensureGroup();
    const pending = !this.drainedPending;
    const args: (string | number)[] = ["GROUP", LANDER_GROUP, this.o.consumer ?? "assistant-1", "COUNT", count];
    if (!pending && blockMs > 0) args.push("BLOCK", blockMs);
    const res = (await this.redis.xreadgroup(...args, "STREAMS", STREAM_KEY, pending ? "0" : ">")) as [string, Entries][] | null;
    const entries = res?.[0]?.[1] ?? [];
    if (pending && entries.length === 0) this.drainedPending = true;
    if (entries.length === 0) return { landed: [], unlanded: [], entries: 0 };
    const seen = new Set<string>();
    const dropped = new Set<string>();
    for (const [, fields] of entries) {
      if (!fields) continue; // pending entry trimmed from the stream
      const e = fromFields(fields);
      if (e.type === "control") {
        if (e.kind === "Dropped") dropped.add(e.sig);
      } else {
        seen.add(e.sig);
      }
    }
    // A signature both seen and dropped in this batch ends dropped (the Dropped entry is later).
    for (const s of dropped) seen.delete(s);
    const now = this.o.nowS();
    const landed = await this.store.landSubmitted([...seen], now);
    const unlanded = await this.store.unlandDropped([...dropped], now);
    await this.redis.xack(STREAM_KEY, LANDER_GROUP, ...entries.map(([id]) => id));
    if (landed.length || unlanded.length) this.o.log?.info("assistant actions landed", { landed, unlanded });
    return { landed, unlanded, entries: entries.length };
  }

  async loop(blockMs = 5_000): Promise<void> {
    while (!this.stopped) {
      try {
        await this.poll(blockMs);
      } catch (e) {
        if (this.stopped) break;
        this.o.log?.error("lander poll failed", { error: (e as Error).message });
        await new Promise((r) => setTimeout(r, 5_000));
      }
    }
  }

  stop() {
    this.stopped = true;
  }
}
