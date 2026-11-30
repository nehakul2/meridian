/**
 * Production backends for the policy gate (MER-90). Each one is read-only or draft-only by
 * construction: the DB pool connects as `ops_readonly`, the audit/ticket pool as `ops_audit`
 * (INSERT on agent_audit and agent_tickets only), the RPC URL is a read-only key, and the admin
 * API is called with an ops agent token that the API accepts on read, rerun, backfill and
 * draft routes only.
 */
import type { Redis } from "ioredis";
import type pg from "pg";
import type { AgentName, AuditRecord, AuditSink, Backends, CloseQuote, HermesQuote, Ticket } from "./policy.js";

type Fetch = typeof fetch;

export interface HttpBackendOptions {
  readPool: pg.Pool;
  auditPool: pg.Pool;
  redis: Redis;
  rpcUrl: string;
  hermesUrl: string;
  hermesApiKey?: string;
  apiUrl: string;
  opsToken: string;
  txbUrl: string;
  /** Massive (Polygon-compatible) base URL and a data key, for the independent official close. */
  closeRefUrl?: string;
  closeRefKey?: string;
  /** Slack-compatible webhook for status posts; stdout when unset. */
  statusWebhook?: string;
  fetch?: Fetch;
  timeoutMs?: number;
}

async function json(f: Fetch, url: string, init: RequestInit, timeoutMs: number): Promise<{ status: number; body: unknown }> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await f(url, { ...init, signal: ctl.signal });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    return { status: res.status, body };
  } finally {
    clearTimeout(t);
  }
}

export class ApiRefused extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly details: unknown) {
    super(message);
  }
}

export function httpBackends(o: HttpBackendOptions): Backends {
  const f = o.fetch ?? fetch;
  const ms = o.timeoutMs ?? 5_000;
  const api = async (method: "GET" | "POST", base: string, path: string, body?: Record<string, unknown>, token?: string) => {
    const r = await json(f, `${base.replace(/\/$/, "")}${path}`, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) : undefined,
    }, ms);
    if (r.status >= 400) {
      const e = (r.body as { error?: { code?: string; message?: string; details?: unknown } })?.error;
      throw new ApiRefused(r.status, e?.code ?? `HTTP_${r.status}`, e?.message ?? `HTTP ${r.status}`, e?.details);
    }
    return r.body;
  };
  return {
    async sql(text, params) {
      return (await o.readPool.query(text, params)).rows;
    },
    async redis(command, args) {
      return o.redis.call(command, ...args);
    },
    async rpc(method, params) {
      const r = await json(f, o.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }, ms);
      const b = r.body as { result?: unknown; error?: { message: string } };
      if (r.status >= 400 || b?.error) throw new Error(`rpc ${method}: ${b?.error?.message ?? `HTTP ${r.status}`}`);
      return b.result;
    },
    async hermes(feedIdHex, targetTime): Promise<HermesQuote | null> {
      const feed = feedIdHex.replace(/^0x/, "");
      const url = `${o.hermesUrl.replace(/\/$/, "")}/v2/updates/price/${targetTime}?ids[]=${feed}&parsed=true`;
      const r = await json(f, url, { headers: o.hermesApiKey ? { authorization: `Bearer ${o.hermesApiKey}` } : {} }, ms);
      if (r.status === 404) return null;
      if (r.status >= 400) throw new Error(`hermes HTTP ${r.status}`);
      const p = ((r.body as { parsed?: Record<string, any>[] })?.parsed ?? []).find((x) => String(x.id).replace(/^0x/, "") === feed);
      if (!p) return null;
      return { publishTime: Number(p.price.publish_time), priceRaw: BigInt(p.price.price), expo: Number(p.price.expo), conf: BigInt(p.price.conf), url: url.split("?")[0]! };
    },
    async closeRef(symbol, date): Promise<CloseQuote | null> {
      if (!o.closeRefUrl || !o.closeRefKey) return null;
      const path = `/v1/open-close/${encodeURIComponent(symbol)}/${date}?adjusted=false`;
      const r = await json(f, `${o.closeRefUrl.replace(/\/$/, "")}${path}&apiKey=${encodeURIComponent(o.closeRefKey)}`, {}, ms);
      const b = r.body as { status?: string; close?: number };
      if (r.status === 404 || b?.status !== "OK" || typeof b.close !== "number") return null;
      return { cents: BigInt(Math.round(b.close * 100)), source: "MASSIVE open-close", url: `${o.closeRefUrl.replace(/\/$/, "")}${path}` };
    },
    adminGet: (path) => api("GET", o.apiUrl, path, undefined, o.opsToken),
    adminPost: (path, body) => api("POST", o.apiUrl, path, body, o.opsToken),
    txbDispute: (body) => api("POST", o.txbUrl, "/v1/tx/dispute", body),
    async ticket(agent: AgentName, t: Ticket) {
      const r = await o.auditPool.query(
        `INSERT INTO agent_tickets (agent, dedupe_key, component, severity, title, body) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (agent, dedupe_key) DO NOTHING`,
        [agent, t.dedupeKey, t.component, t.severity, t.title, JSON.stringify(t.body, big)],
      );
      return (r.rowCount ?? 0) > 0;
    },
    async post(agent, text) {
      if (!o.statusWebhook) {
        console.log(JSON.stringify({ agent, status: text }));
        return;
      }
      await json(f, o.statusWebhook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `[${agent}] ${text}` }) }, ms);
    },
  };
}

const big = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);

/** Audit rows through the `ops_audit` role (INSERT only). */
export class PgAudit implements AuditSink {
  constructor(private readonly pool: pg.Pool) {}
  async record(r: AuditRecord) {
    await this.pool.query(
      `INSERT INTO agent_audit (agent, run_id, tool, kind, args, outcome, reason, result, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, to_timestamp($9))`,
      [r.agent, r.runId, r.tool, r.kind, JSON.stringify(r.args ?? {}, big), r.outcome, r.reason, r.result === undefined ? null : JSON.stringify(r.result, big), r.at],
    );
  }
}
