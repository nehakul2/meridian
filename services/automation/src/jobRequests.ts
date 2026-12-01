/**
 * Consumer for manual job reruns queued by the API (`POST /v1/admin/jobs/{job}/run`, used by
 * admins and the Market Ops agent). The route appends to the `md:jobreq` stream; this reads it
 * with a consumer group so that, across Automation replicas, each request is taken once, and
 * runs it through `Scheduler.rerun` (idempotent jobs only, under the same (job, date) advisory
 * lock as the scheduled runs). The outcome lands in `job_runs` like any other run.
 *
 * A request is acknowledged once it has been handled, whatever the outcome: refused (unknown
 * job, bad date), LOCKED (the same job and date is already running, which covers it), RAN or
 * ERROR. Nothing is retried from the stream; a failed rerun shows in `job_runs` and the logs
 * and can be requested again. On start the consumer first drains its own pending entries, so
 * a request taken by a process that died mid-run is run again (safe, the jobs are idempotent).
 */
import type { Redis } from "ioredis";
import type { Logger } from "./alerts.js";
import type { RunOutcome, Scheduler } from "./scheduler.js";
import { parseIso, type IsoDate } from "./time.js";

/** Must match `K.jobreq` in services/shared/src/keys.ts. */
export const JOBREQ_STREAM = "md:jobreq";
export const JOBREQ_GROUP = "automation";

type Entries = [string, string[]][];

/** The stream commands the consumer needs. */
export type StreamClient = Pick<Redis, "xgroup" | "xreadgroup" | "xack">;

/** Loose call shapes: ioredis types each XGROUP/XREADGROUP form as its own overload. */
interface StreamCalls {
  xgroup(...args: (string | number)[]): Promise<unknown>;
  xreadgroup(...args: (string | number)[]): Promise<unknown>;
  xack(key: string, group: string, ...ids: string[]): Promise<unknown>;
}

export interface JobRequest {
  id: string;
  job: string;
  date: string;
  requestedBy: string | null;
  requestedAt: string | null;
}

export type HandledRequest = JobRequest & ({ outcome: RunOutcome } | { refused: string });

function validDate(d: string): d is IsoDate {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const [y, m, day] = parseIso(d);
  const t = new Date(Date.UTC(y, m - 1, day));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === day;
}

function toRequest(id: string, fields: string[]): JobRequest {
  const f = new Map<string, string>();
  for (let i = 0; i + 1 < fields.length; i += 2) f.set(fields[i]!, fields[i + 1]!);
  return {
    id,
    job: (f.get("job") ?? "").toUpperCase(),
    date: f.get("date") ?? "",
    requestedBy: f.get("requested_by") ?? null,
    requestedAt: f.get("requested_at") ?? null,
  };
}

export class JobRequestConsumer {
  private groupReady = false;
  private drainedPending = false;
  private stopped = false;
  private readonly redis: StreamCalls;

  constructor(
    redis: StreamClient,
    private readonly scheduler: Pick<Scheduler, "rerun">,
    private readonly log: Logger,
    private readonly consumer = "automation-1",
  ) {
    this.redis = redis as unknown as StreamCalls;
  }

  private async ensureGroup(): Promise<void> {
    if (this.groupReady) return;
    try {
      // "0": a group created now also picks up requests queued while no consumer existed.
      await this.redis.xgroup("CREATE", JOBREQ_STREAM, JOBREQ_GROUP, "0", "MKSTREAM");
    } catch (e) {
      if (!String((e as Error).message).includes("BUSYGROUP")) throw e;
    }
    this.groupReady = true;
  }

  /** Runs one request. Never throws for a bad request; it is refused and acknowledged. */
  async handle(req: JobRequest): Promise<HandledRequest> {
    const who = { requestId: req.id, job: req.job, date: req.date, requestedBy: req.requestedBy };
    if (!validDate(req.date)) {
      this.log.warn("job rerun refused", { ...who, reason: "BAD_DATE" });
      return { ...req, refused: "BAD_DATE" };
    }
    let outcome: RunOutcome;
    try {
      outcome = await this.scheduler.rerun(req.job, req.date);
    } catch (e) {
      // NotRerunnable: the API already filters, so this is a hand-written stream entry.
      this.log.warn("job rerun refused", { ...who, reason: "NOT_RERUNNABLE", error: (e as Error).message });
      return { ...req, refused: "NOT_RERUNNABLE" };
    }
    const f = outcome.status === "ERROR" ? this.log.error : this.log.info;
    f("job rerun handled", { ...who, status: outcome.status, ...(outcome.status === "ERROR" ? { error: outcome.error } : {}) });
    return { ...req, outcome };
  }

  /**
   * One read: pending entries of this consumer first (once, after start), then new ones.
   * Each request is handled in order and acknowledged. Returns what was handled.
   */
  async poll(blockMs = 0): Promise<HandledRequest[]> {
    await this.ensureGroup();
    const pending = !this.drainedPending;
    const args: (string | number)[] = ["GROUP", JOBREQ_GROUP, this.consumer, "COUNT", 20];
    if (!pending && blockMs > 0) args.push("BLOCK", blockMs);
    const res = (await this.redis.xreadgroup(...args, "STREAMS", JOBREQ_STREAM, pending ? "0" : ">")) as [string, Entries][] | null;
    const entries = res?.[0]?.[1] ?? [];
    if (pending && entries.length === 0) this.drainedPending = true;
    const out: HandledRequest[] = [];
    for (const [id, fields] of entries) {
      if (!fields) {
        // Pending entry whose stream record was trimmed away: nothing to run.
        await this.redis.xack(JOBREQ_STREAM, JOBREQ_GROUP, id);
        continue;
      }
      out.push(await this.handle(toRequest(id, fields)));
      await this.redis.xack(JOBREQ_STREAM, JOBREQ_GROUP, id);
    }
    return out;
  }

  /** Serves requests until `stop`. A Redis error is logged and retried after a pause. */
  async loop(blockMs = 5_000, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<void> {
    while (!this.stopped) {
      try {
        await this.poll(blockMs);
      } catch (e) {
        if (this.stopped) break;
        this.log.error("job request poll failed", { error: (e as Error).message });
        await sleep(5_000);
      }
    }
  }

  stop(): void {
    this.stopped = true;
  }
}
