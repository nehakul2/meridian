// md:jobreq consumer: reruns queued by the admin route (MER-46, Phase 9 Market Ops) are run once,
// through the scheduler's idempotent rerun and its (job, date) lock, and acknowledged.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { silentLogger } from "../src/alerts.js";
import { JOBREQ_GROUP, JOBREQ_STREAM, JobRequestConsumer } from "../src/jobRequests.js";
import { Scheduler } from "../src/scheduler.js";
import { MemoryStore } from "../src/store/memory.js";
import type { JobName } from "../src/store/types.js";
import { etToUnix } from "../src/time.js";
import { calendar2026, FakeClock } from "./helpers/fakes.js";
import { startTestRedis, type TestRedis } from "./helpers/redis.js";

const tr: TestRedis | null = await startTestRedis();

/** The fields the API route writes (services/api/src/routes/admin.ts). */
const request = (job: string, date: string) => ["job", job, "date", date, "requested_by", "ops:market-ops", "requested_at", "2026-11-25T21:40:00Z"];

describe.skipIf(!tr)("md:jobreq consumer", () => {
  let ran: string[];
  let store: MemoryStore;
  let sched: Scheduler;
  const runner = async (job: JobName, date: string) => {
    ran.push(`${job}:${date}`);
    if (job === "SETTLE" && date === "2026-11-24") throw new Error("vendor timeout");
    return { done: true };
  };

  afterAll(async () => tr?.stop());
  beforeEach(async () => {
    await tr!.flush();
    ran = [];
    const clock = new FakeClock(etToUnix("2026-11-25", 17, 0));
    store = new MemoryStore(() => clock.now());
    sched = new Scheduler(store, calendar2026(), clock, runner, silentLogger);
  });

  it("runs each queued rerun once, in order, and acknowledges it", async () => {
    const r = tr!.client();
    await r.xadd(JOBREQ_STREAM, "*", ...request("MORNING", "2026-11-25"));
    await r.xadd(JOBREQ_STREAM, "*", ...request("finalize", "2026-11-25"));
    const c = new JobRequestConsumer(r, sched, silentLogger);
    const first = await c.poll(); // own pending list: empty
    const handled = [...first, ...(await c.poll())];
    expect(ran).toEqual(["MORNING:2026-11-25", "FINALIZE:2026-11-25"]);
    expect(handled.map((h) => ("outcome" in h ? h.outcome.status : h.refused))).toEqual(["RAN", "RAN"]);
    expect(handled[0]!.requestedBy).toBe("ops:market-ops");
    const groups = (await r.xinfo("GROUPS", JOBREQ_STREAM)) as unknown[][];
    const g = Object.fromEntries(Array.from({ length: groups[0]!.length / 2 }, (_, i) => [groups[0]![2 * i], groups[0]![2 * i + 1]]));
    expect(g.name).toBe(JOBREQ_GROUP);
    expect(g.pending).toBe(0);
    expect(await c.poll()).toEqual([]); // nothing runs twice
    expect(ran).toHaveLength(2);
  });

  it("picks up requests queued before the consumer group existed", async () => {
    const r = tr!.client();
    await r.xadd(JOBREQ_STREAM, "*", ...request("RECONCILE", "2026-11-24"));
    const c = new JobRequestConsumer(r, sched, silentLogger);
    await c.poll();
    await c.poll();
    expect(ran).toEqual(["RECONCILE:2026-11-24"]);
  });

  it("refuses a non-idempotent job or a bad date without running anything, and acknowledges it", async () => {
    const r = tr!.client();
    await r.xadd(JOBREQ_STREAM, "*", ...request("PAUSE", "2026-11-25"));
    await r.xadd(JOBREQ_STREAM, "*", ...request("SETTLE", "2026-02-30"));
    await r.xadd(JOBREQ_STREAM, "*", ...request("SETTLE", "yesterday"));
    const c = new JobRequestConsumer(r, sched, silentLogger);
    const handled = [...(await c.poll()), ...(await c.poll())];
    expect(ran).toEqual([]);
    expect(handled.map((h) => ("refused" in h ? h.refused : "ran"))).toEqual(["NOT_RERUNNABLE", "BAD_DATE", "BAD_DATE"]);
    expect(await c.poll()).toEqual([]);
  });

  it("a failing rerun is reported as ERROR and not retried from the stream", async () => {
    const r = tr!.client();
    await r.xadd(JOBREQ_STREAM, "*", ...request("SETTLE", "2026-11-24"));
    const c = new JobRequestConsumer(r, sched, silentLogger);
    const handled = [...(await c.poll()), ...(await c.poll())];
    expect(handled).toHaveLength(1);
    expect("outcome" in handled[0]! && handled[0].outcome).toEqual({ status: "ERROR", error: "vendor timeout" });
    expect(await c.poll()).toEqual([]);
    expect(ran).toEqual(["SETTLE:2026-11-24"]);
  });

  it("a rerun of a job already running under the lock is LOCKED and does not run again", async () => {
    const r = tr!.client();
    const release = await store.tryLock("automation:SETTLE:2026-11-25");
    await r.xadd(JOBREQ_STREAM, "*", ...request("SETTLE", "2026-11-25"));
    const c = new JobRequestConsumer(r, sched, silentLogger);
    const handled = [...(await c.poll()), ...(await c.poll())];
    expect("outcome" in handled[0]! && handled[0].outcome.status).toBe("LOCKED");
    expect(ran).toEqual([]);
    await release!();
  });

  it("two replicas in the group never run the same request twice", async () => {
    const r = tr!.client();
    for (let i = 0; i < 6; i++) await r.xadd(JOBREQ_STREAM, "*", ...request("PRUNE", `2026-11-${String(16 + i).padStart(2, "0")}`));
    const a = new JobRequestConsumer(tr!.client(), sched, silentLogger, "automation-a");
    const b = new JobRequestConsumer(tr!.client(), sched, silentLogger, "automation-b");
    await Promise.all([a.poll(), b.poll()]);
    await Promise.all([a.poll(), b.poll()]);
    expect(ran.sort()).toEqual(Array.from({ length: 6 }, (_, i) => `PRUNE:2026-11-${String(16 + i).padStart(2, "0")}`));
  });

  it("after a crash mid-run, the restarted consumer runs its pending request again", async () => {
    const r = tr!.client();
    await r.xadd(JOBREQ_STREAM, "*", ...request("CLOSE_BOOK", "2026-11-25"));
    // A first process takes the request and dies before acknowledging it.
    await r.xgroup("CREATE", JOBREQ_STREAM, JOBREQ_GROUP, "0", "MKSTREAM");
    await r.xreadgroup("GROUP", JOBREQ_GROUP, "automation-1", "COUNT", 10, "STREAMS", JOBREQ_STREAM, ">");
    const c = new JobRequestConsumer(r, sched, silentLogger, "automation-1");
    const handled = await c.poll();
    expect(handled.map((h) => h.job)).toEqual(["CLOSE_BOOK"]);
    expect(ran).toEqual(["CLOSE_BOOK:2026-11-25"]);
    expect(await c.poll()).toEqual([]);
  });

  it("loop serves requests as they arrive and stops cleanly", async () => {
    const r = tr!.client();
    const c = new JobRequestConsumer(tr!.client(), sched, silentLogger);
    const done = c.loop(200);
    await r.xadd(JOBREQ_STREAM, "*", ...request("STRIKE_CRANK", "2026-11-25"));
    for (let i = 0; i < 50 && ran.length === 0; i++) await new Promise((res) => setTimeout(res, 50));
    c.stop();
    await done;
    expect(ran).toEqual(["STRIKE_CRANK:2026-11-25"]);
  });
});
