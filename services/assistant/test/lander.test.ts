// Assistant cards move SUBMITTED → LANDED when the Indexer's md:events stream carries an event
// with the card's signature, and back to SUBMITTED on a Dropped control entry (fork).
import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { STREAM_KEY, toFields, type StreamEntry } from "../../shared/src/events.js";
import { ActionLander, LANDER_GROUP } from "../src/lander.js";
import { MemoryStore, PgStore, type ActionRow, type ActionStatus, type Store } from "../src/store.js";
import { startTestDb, TestDb, withRole } from "./helpers/pg.js";
import { startTestRedis, TestRedis } from "./helpers/redis.js";

const OWNER = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const sig = (c: string) => c.repeat(88);
const NOW = 1_796_000_000;

const event = (s: string, kind = "OrderFilled", commitment: "confirmed" | "finalized" = "confirmed"): StreamEntry => ({
  type: "event", sig: s, ix: 0, ev: 0, n: 1, slot: 100, blockTime: NOW, commitment, kind: kind as never, payload: { market: "M", slot: 100, seq: "1" },
});
const control = (s: string, kind: "Finalized" | "Dropped"): StreamEntry => ({ type: "control", sig: s, slot: 100, kind, commitment: kind === "Finalized" ? "finalized" : "confirmed" });

async function action(store: Store, sessionId: string, status: ActionStatus, signature: string | null): Promise<string> {
  const id = randomUUID();
  const row: ActionRow = {
    id, sessionId, owner: OWNER, kind: "TRADE", marketPda: "M", intent: "BUY_YES", request: {}, summary: {},
    tx: { transaction: "AA==", warnings: [], builtAt: NOW }, lastValidBlockHeight: 1, status, signature, createdAt: NOW, updatedAt: NOW,
  };
  await store.insertAction(row);
  return id;
}

describe("assistant lander", () => {
  let r: TestRedis | null;
  let db: TestDb | null;
  let redis: Redis;
  beforeAll(async () => {
    r = await startTestRedis();
    db = await startTestDb();
  });
  afterAll(async () => {
    await r?.stop();
    await db?.stop();
  });
  beforeEach(async () => {
    if (!r) return;
    await r.flush();
    redis = r.client();
  });
  const add = (e: StreamEntry) => redis.xadd(STREAM_KEY, "*", ...toFields(e));

  for (const kind of ["memory", "postgres"] as const) {
    describe(kind, () => {
      let store: Store;
      let sessionId: string;
      beforeEach(async () => {
        if (kind === "postgres") {
          if (!db) return;
          store = new PgStore(db.pool);
        } else {
          store = new MemoryStore();
        }
        sessionId = randomUUID();
        await store.createSession({ id: sessionId, owner: OWNER, model: "m", now: NOW });
      });
      const skip = () => !r || (kind === "postgres" && !db);

      it("lands only SUBMITTED cards whose signature has an event, for any event kind", async () => {
        if (skip()) return;
        const fill = await action(store, sessionId, "SUBMITTED", sig("a"));
        const resting = await action(store, sessionId, "SUBMITTED", sig("b")); // limit order, no fill
        const other = await action(store, sessionId, "SUBMITTED", sig("c"));
        const proposed = await action(store, sessionId, "PROPOSED", null);
        await add(event(sig("a"), "OrderFilled"));
        await add(event(sig("b"), "OrderPlaced"));
        await add(event(sig("z"), "OrderFilled")); // someone else's transaction
        const l = new ActionLander(redis, store, { nowS: () => NOW + 10 });
        const out = [await l.poll(), await l.poll()];
        expect(out.flatMap((o) => o.landed).sort()).toEqual([fill, resting].sort());
        expect((await store.getAction(fill))!).toMatchObject({ status: "LANDED", updatedAt: NOW + 10 });
        expect((await store.getAction(resting))!.status).toBe("LANDED");
        expect((await store.getAction(other))!.status).toBe("SUBMITTED");
        expect((await store.getAction(proposed))!.status).toBe("PROPOSED");
        // Acknowledged: nothing pending, and a later Finalized entry changes nothing.
        await add(control(sig("a"), "Finalized"));
        expect((await l.poll()).landed).toEqual([]);
        expect((await store.getAction(fill))!.status).toBe("LANDED");
      });

      it("a Dropped entry moves a landed card back to SUBMITTED; seen and dropped in one batch stays SUBMITTED", async () => {
        if (skip()) return;
        const a = await action(store, sessionId, "SUBMITTED", sig("d"));
        const b = await action(store, sessionId, "SUBMITTED", sig("e"));
        const l = new ActionLander(redis, store, { nowS: () => NOW });
        await add(event(sig("d")));
        await l.poll();
        await l.poll();
        expect((await store.getAction(a))!.status).toBe("LANDED");
        await add(control(sig("d"), "Dropped"));
        expect((await l.poll()).unlanded).toEqual([a]);
        expect((await store.getAction(a))!.status).toBe("SUBMITTED");
        await add(event(sig("e")));
        await add(control(sig("e"), "Dropped"));
        const o = await l.poll();
        expect(o).toMatchObject({ landed: [], unlanded: [] });
        expect((await store.getAction(b))!.status).toBe("SUBMITTED");
      });

      it("starts the group a day back: an event from before the service started still lands its card", async () => {
        if (skip()) return;
        const a = await action(store, sessionId, "SUBMITTED", sig("f"));
        await redis.xadd(STREAM_KEY, `${(NOW - 3_600) * 1000}-0`, ...toFields(event(sig("f"))));
        const l = new ActionLander(redis, store, { nowS: () => NOW });
        await l.poll();
        await l.poll();
        expect((await store.getAction(a))!.status).toBe("LANDED");
        const groups = (await redis.xinfo("GROUPS", STREAM_KEY)) as unknown[][];
        expect(groups.map((g) => g[1])).toContain(LANDER_GROUP);
      });
    });
  }

  it("the assistant_api role can run the lander's updates (no grant beyond assistant_*)", async () => {
    if (!r || !db) return;
    const store = new PgStore(db.pool);
    const sessionId = randomUUID();
    await store.createSession({ id: sessionId, owner: OWNER, model: "m", now: NOW });
    const id = await action(store, sessionId, "SUBMITTED", sig("h"));
    const moved = await withRole(db, "assistant_api", (c) =>
      c.query("UPDATE assistant_actions SET status = 'LANDED', updated_at = now() WHERE signature = ANY($1::text[]) AND status = 'SUBMITTED' RETURNING id", [[sig("h")]]));
    expect(moved.rows.map((x) => x.id)).toEqual([id]);
    const idx = await db.pool.query("SELECT indexname FROM pg_indexes WHERE tablename = 'assistant_actions'");
    expect(idx.rows.map((x) => x.indexname)).toContain("assistant_actions_signature");
  });
});
