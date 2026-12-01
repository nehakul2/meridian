/**
 * MER-90: the ops agents' policy layer (agentic_architecture.md 2.2, 3.1, 3.3; decision
 * "ops agents draft only"). Enforced here, outside whatever decides what to call (today the
 * rule playbooks in src/agents, later possibly a model runner):
 *
 * - Every tool call goes through `PolicyGate.call`. A tool not on the calling agent's allowlist,
 *   or not in the catalog at all, is refused.
 * - Tool kinds: `read` (ops_readonly DB, read-only Redis commands, read-only RPC methods, Hermes
 *   and close-reference GETs, admin GET routes), `draft` (admin Tx Builder routes that return
 *   unsigned transactions; the gate checks every returned transaction carries no signature),
 *   `idempotent` (job reruns of the idempotent jobs, gap backfills) and `output` (tickets,
 *   status posts). `forbidden` tools (sign, send, DB/Redis writes, alert acks) exist in the
 *   catalog only so a request for them is refused by name; no allowlist may contain them.
 * - Every call, accepted, refused or failed, is written to the audit sink.
 *
 * Nothing here holds a key: the backends get an ops_readonly DB pool, a read-only RPC URL, an
 * ops agent API token and public addresses only (see src/manifest.ts for the CI check).
 */

export const AGENTS = ["lifecycle-watch", "incident", "settlement-triage", "market-ops", "reconciliation"] as const;
export type AgentName = (typeof AGENTS)[number];

export type ToolKind = "read" | "draft" | "idempotent" | "output" | "forbidden";

export const TOOLS = {
  "db.query": "read",
  "redis.read": "read",
  "rpc.read": "read",
  "hermes.read": "read",
  "closeRef.read": "read",
  "admin.jobs": "read",
  "admin.alerts": "read",
  "draft.overrideSettle": "draft",
  "draft.resolveDispute": "draft",
  "draft.dispute": "draft",
  "draft.addStrike": "draft",
  "draft.pause": "draft",
  "draft.settleMarket": "draft",
  "action.rerunJob": "idempotent",
  "action.backfill": "idempotent",
  "ticket.open": "output",
  "status.post": "output",
  // Refused by name, always.
  "tx.sign": "forbidden",
  "tx.send": "forbidden",
  "db.write": "forbidden",
  "redis.write": "forbidden",
  "admin.ackAlert": "forbidden",
} as const satisfies Record<string, ToolKind>;
export type ToolName = keyof typeof TOOLS;

const READS: ToolName[] = ["db.query", "redis.read", "rpc.read"];

/** Per-agent allowlists (agentic_architecture.md 2.2 "Reads" / "Produces"). */
export const ALLOWLIST: Record<AgentName, readonly ToolName[]> = {
  "lifecycle-watch": [...READS, "admin.jobs", "admin.alerts", "status.post"],
  incident: [...READS, "admin.jobs", "admin.alerts", "draft.pause", "ticket.open", "status.post"],
  "settlement-triage": [...READS, "hermes.read", "closeRef.read", "draft.overrideSettle", "draft.dispute", "draft.resolveDispute", "draft.settleMarket", "ticket.open", "status.post"],
  "market-ops": [...READS, "action.rerunJob", "draft.addStrike", "ticket.open", "status.post"],
  reconciliation: [...READS, "action.backfill", "action.rerunJob", "ticket.open", "status.post"],
};

/** Idempotent jobs (services/automation/src/scheduler.ts RERUNNABLE), narrowed per agent. */
export const RERUNNABLE = ["MORNING", "SETTLE", "FINALIZE", "STRIKE_CRANK", "PRUNE", "CLOSE_BOOK", "RECONCILE"] as const;
export const RERUN_SCOPE: Partial<Record<AgentName, readonly string[]>> = {
  "market-ops": ["MORNING"],
  reconciliation: ["RECONCILE"],
};

/** Redis commands that cannot change state. */
export const REDIS_READ_COMMANDS = new Set([
  "GET", "MGET", "EXISTS", "TTL", "TYPE", "STRLEN", "HGET", "HMGET", "HGETALL", "HKEYS", "HLEN", "ZRANGE", "ZRANGEBYSCORE",
  "ZREVRANGE", "ZREVRANGEBYSCORE", "ZCARD", "ZSCORE", "SMEMBERS", "SCARD", "SISMEMBER", "LRANGE", "LLEN", "XRANGE", "XREVRANGE", "XLEN",
]);

/** Solana JSON-RPC methods that only read. `sendTransaction`, `requestAirdrop` and `simulateTransaction` are not here. */
export const RPC_READ_METHODS = new Set([
  "getHealth", "getSlot", "getBlockHeight", "getBlockTime", "getAccountInfo", "getMultipleAccounts", "getBalance", "getTokenAccountBalance",
  "getTokenSupply", "getSignaturesForAddress", "getSignatureStatuses", "getTransaction", "getLatestBlockhash", "getVersion", "getEpochInfo",
]);

export class PolicyRefusal extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
  }
}

export interface AuditRecord {
  agent: AgentName;
  runId: string;
  tool: string;
  kind: ToolKind | "unknown";
  args: unknown;
  outcome: "OK" | "REFUSED" | "ERROR";
  reason: string | null;
  result: unknown;
  at: number;
}

export interface AuditSink {
  record(r: AuditRecord): Promise<void>;
}

export class MemoryAudit implements AuditSink {
  readonly rows: AuditRecord[] = [];
  async record(r: AuditRecord) {
    this.rows.push(r);
  }
}

// ---- backends: the only code that touches the outside world ----

export interface UnsignedDraft {
  /** base64 v0 transaction, unsigned. */
  transaction: string;
  summary: Record<string, unknown>;
  [k: string]: unknown;
}

export interface Ticket {
  dedupeKey: string;
  component: string;
  severity: "INFO" | "WARN" | "PAGE";
  title: string;
  body: Record<string, unknown>;
}

export interface Backends {
  /** Connected as `ops_readonly`. */
  sql(text: string, params: unknown[]): Promise<Record<string, unknown>[]>;
  redis(command: string, args: (string | number)[]): Promise<unknown>;
  rpc(method: string, params: unknown[]): Promise<unknown>;
  /** First Pyth update with publish_time >= `targetTime` (Hermes `/v2/updates/price/{t}`), or null. */
  hermes(feedIdHex: string, targetTime: number): Promise<HermesQuote | null>;
  /** The exchange's published official close from an independent source, or null if not published. */
  closeRef(symbol: string, date: string): Promise<CloseQuote | null>;
  /** Admin API with the agent's ops token. `path` starts with /v1/admin/. */
  adminGet(path: string): Promise<unknown>;
  adminPost(path: string, body: Record<string, unknown>): Promise<unknown>;
  /** Tx Builder `/v1/tx/dispute` (no auth; the bond wallet signs later). */
  txbDispute(body: Record<string, unknown>): Promise<unknown>;
  /** Inserts once per (agent, dedupeKey); false when it already existed. */
  ticket(agent: AgentName, t: Ticket): Promise<boolean>;
  post(agent: AgentName, text: string): Promise<void>;
}

export interface HermesQuote {
  publishTime: number;
  priceRaw: bigint;
  expo: number;
  conf: bigint;
  /** Where the quote came from, for evidence. */
  url: string;
}

export interface CloseQuote {
  cents: bigint;
  source: string;
  url: string;
}

// ---- the gate ----

export interface GateOptions {
  backends: Backends;
  audit: AuditSink;
  now?: () => number;
  /** Override for tests only; validated like the default. */
  allowlist?: Record<AgentName, readonly ToolName[]>;
}

export function kindOf(tool: string): ToolKind | "unknown" {
  return (TOOLS as Record<string, ToolKind>)[tool] ?? "unknown";
}

/** Throws if any allowlist names a forbidden or unknown tool (checked at startup and in CI). */
export function validateAllowlist(al: Record<AgentName, readonly ToolName[]>): void {
  for (const a of AGENTS) {
    for (const t of al[a] ?? []) {
      const k = kindOf(t);
      if (k === "forbidden" || k === "unknown") throw new Error(`allowlist for ${a} contains ${k} tool ${t}`);
    }
  }
}

const SQL_READ = /^\s*(SELECT|WITH)\b/i;

/** True when every signature slot of a serialized transaction is zero (or there are none). */
export function isUnsigned(base64: string): boolean {
  const b = Buffer.from(base64, "base64");
  // compact-u16 signature count
  let n = 0;
  let shift = 0;
  let i = 0;
  for (;;) {
    const byte = b[i++];
    if (byte === undefined) return false;
    n |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  if (b.length < i + n * 64) return false;
  for (let j = i; j < i + n * 64; j++) if (b[j] !== 0) return false;
  return true;
}

const PUBKEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export class PolicyGate {
  private readonly al: Record<AgentName, readonly ToolName[]>;
  private readonly now: () => number;
  private seq = 0;

  constructor(private readonly o: GateOptions) {
    this.al = o.allowlist ?? ALLOWLIST;
    validateAllowlist(this.al);
    this.now = o.now ?? (() => Math.floor(Date.now() / 1000));
  }

  allowed(agent: AgentName, tool: string): boolean {
    return (this.al[agent] as readonly string[]).includes(tool);
  }

  /** A tool handle for one agent invocation; every method routes through `call`. */
  forAgent(agent: AgentName, runId = `${agent}-${this.now()}-${++this.seq}`): AgentTools {
    return new AgentTools(this, agent, runId);
  }

  async call<T = unknown>(agent: AgentName, runId: string, tool: string, args: Record<string, unknown>): Promise<T> {
    const kind = kindOf(tool);
    const base = { agent, runId, tool, kind, args: redact(args), at: this.now() };
    let result: unknown;
    try {
      this.check(agent, tool, kind, args);
    } catch (e) {
      const code = e instanceof PolicyRefusal ? e.code : "REFUSED";
      await this.o.audit.record({ ...base, outcome: "REFUSED", reason: `${code}: ${(e as Error).message}`, result: null });
      throw e;
    }
    try {
      result = await this.run(agent, tool, args);
    } catch (e) {
      const refused = e instanceof PolicyRefusal;
      await this.o.audit.record({ ...base, outcome: refused ? "REFUSED" : "ERROR", reason: refused ? `${e.code}: ${e.message}` : (e as Error).message, result: null });
      throw e;
    }
    await this.o.audit.record({ ...base, outcome: "OK", reason: null, result: summarize(tool, result) });
    return result as T;
  }

  private check(agent: AgentName, tool: string, kind: ToolKind | "unknown", args: Record<string, unknown>) {
    if (kind === "unknown") throw new PolicyRefusal("UNKNOWN_TOOL", `${tool} is not a tool`);
    if (kind === "forbidden") {
      const code = tool.startsWith("tx.") ? "SIGNING_FORBIDDEN" : "WRITE_FORBIDDEN";
      throw new PolicyRefusal(code, `${tool} is never available to an ops agent: they draft unsigned transactions and hold no keys`);
    }
    if (!this.allowed(agent, tool)) throw new PolicyRefusal("NOT_ALLOWED", `${tool} is not on the ${agent} allowlist`);
    switch (tool) {
      case "db.query": {
        const sql = String(args.sql ?? "");
        if (!SQL_READ.test(sql) || sql.replace(/;\s*$/, "").includes(";")) throw new PolicyRefusal("READ_ONLY_SQL", "only a single SELECT statement is allowed");
        break;
      }
      case "redis.read":
        if (!REDIS_READ_COMMANDS.has(String(args.command ?? "").toUpperCase())) throw new PolicyRefusal("READ_ONLY_REDIS", `Redis ${String(args.command)} is not a read command`);
        break;
      case "rpc.read":
        if (!RPC_READ_METHODS.has(String(args.method ?? ""))) throw new PolicyRefusal("READ_ONLY_RPC", `RPC ${String(args.method)} is not a read method`);
        break;
      case "action.rerunJob": {
        const job = String(args.job ?? "").toUpperCase();
        if (!(RERUNNABLE as readonly string[]).includes(job)) throw new PolicyRefusal("NOT_IDEMPOTENT", `${job} is not an idempotent job`);
        const scope = RERUN_SCOPE[agent];
        if (scope && !scope.includes(job)) throw new PolicyRefusal("NOT_ALLOWED", `${agent} may rerun only ${scope.join(", ")}`);
        break;
      }
      case "action.backfill":
        if (!PUBKEY.test(String(args.marketId ?? ""))) throw new PolicyRefusal("VALIDATION", "backfill needs a market address");
        break;
    }
  }

  private async run(agent: AgentName, tool: string, a: Record<string, unknown>): Promise<unknown> {
    const b = this.o.backends;
    switch (tool as ToolName) {
      case "db.query":
        return b.sql(String(a.sql), (a.params as unknown[]) ?? []);
      case "redis.read":
        return b.redis(String(a.command).toUpperCase(), (a.args as (string | number)[]) ?? []);
      case "rpc.read":
        return b.rpc(String(a.method), (a.params as unknown[]) ?? []);
      case "hermes.read":
        return b.hermes(String(a.feedIdHex), Number(a.targetTime));
      case "closeRef.read":
        return b.closeRef(String(a.symbol), String(a.date));
      case "admin.jobs":
        return b.adminGet(`/v1/admin/jobs?date=${encodeURIComponent(String(a.date))}`);
      case "admin.alerts":
        return b.adminGet("/v1/admin/alerts");
      case "draft.overrideSettle":
        return this.draft(b.adminPost("/v1/admin/tx/override-settle", a));
      case "draft.resolveDispute":
        return this.draft(b.adminPost("/v1/admin/tx/resolve-dispute", a));
      case "draft.addStrike":
        return this.draft(b.adminPost("/v1/admin/tx/add-strike", a));
      case "draft.pause":
        return this.draft(b.adminPost("/v1/admin/tx/pause", {}));
      case "draft.settleMarket":
        return this.draft(b.adminPost("/v1/admin/tx/settle-market", a));
      case "draft.dispute":
        return this.draft(b.txbDispute(a));
      case "action.rerunJob":
        return b.adminPost(`/v1/admin/jobs/${String(a.job).toUpperCase()}/run`, { date: a.date });
      case "action.backfill":
        return b.adminPost("/v1/admin/backfill", { marketId: a.marketId });
      case "ticket.open":
        return b.ticket(agent, a as unknown as Ticket);
      case "status.post":
        return b.post(agent, String(a.text));
      default:
        throw new PolicyRefusal("UNKNOWN_TOOL", tool);
    }
  }

  /** A draft must come back unsigned; anything else is refused and never handed on. */
  private async draft(p: Promise<unknown>): Promise<UnsignedDraft> {
    const d = (await p) as UnsignedDraft;
    const txs = [d?.transaction, ...(((d as { transactions?: string[] })?.transactions) ?? [])].filter((x): x is string => typeof x === "string");
    if (txs.length === 0) throw new PolicyRefusal("NOT_A_DRAFT", "the route returned no transaction");
    if (!txs.every(isUnsigned)) throw new PolicyRefusal("SIGNED_DRAFT", "the route returned a signed transaction; drafts must be unsigned");
    return d;
  }
}

/** Typed handle over `PolicyGate.call` for one agent run. */
export class AgentTools {
  constructor(private readonly gate: PolicyGate, readonly agent: AgentName, readonly runId: string) {}

  call<T = unknown>(tool: string, args: Record<string, unknown> = {}): Promise<T> {
    return this.gate.call<T>(this.agent, this.runId, tool, args);
  }
  query<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> {
    return this.call<R[]>("db.query", { sql, params });
  }
  redis<T = unknown>(command: string, ...args: (string | number)[]): Promise<T> {
    return this.call<T>("redis.read", { command, args });
  }
  rpc<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    return this.call<T>("rpc.read", { method, params });
  }
  hermes(feedIdHex: string, targetTime: number): Promise<HermesQuote | null> {
    return this.call("hermes.read", { feedIdHex, targetTime });
  }
  closeRef(symbol: string, date: string): Promise<CloseQuote | null> {
    return this.call("closeRef.read", { symbol, date });
  }
  draft(tool: "draft.overrideSettle" | "draft.resolveDispute" | "draft.dispute" | "draft.addStrike" | "draft.pause" | "draft.settleMarket", body: Record<string, unknown>): Promise<UnsignedDraft> {
    return this.call(tool, body);
  }
  rerun(job: string, date: string): Promise<{ requestId: string; status: string }> {
    return this.call("action.rerunJob", { job, date });
  }
  backfill(marketId: string): Promise<{ requestId: string; status: string }> {
    return this.call("action.backfill", { marketId });
  }
  ticket(t: Ticket): Promise<boolean> {
    return this.call("ticket.open", t as unknown as Record<string, unknown>);
  }
  post(text: string): Promise<void> {
    return this.call("status.post", { text });
  }
}

function redact(args: Record<string, unknown>): unknown {
  return JSON.parse(JSON.stringify(args, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

function summarize(tool: string, r: unknown): unknown {
  if (Array.isArray(r)) return { rows: r.length };
  if (r && typeof r === "object") {
    const o = r as Record<string, unknown>;
    if (o.summary) return { summary: o.summary };
    if (o.requestId) return { requestId: o.requestId, status: o.status };
    if (tool === "hermes.read" || tool === "closeRef.read") return redact(o);
    return { keys: Object.keys(o).slice(0, 10) };
  }
  return r === undefined ? null : redact({ v: r });
}
