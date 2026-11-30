/**
 * The only doors the assistant has (Section 2): the public `/v1` REST routes (GET) and the
 * `/v1/tx/*` builder routes. No database, no RPC, no keys. The user's own SIWS JWT is
 * forwarded on `/v1/me/*` reads, so the API scopes them exactly as it scopes the frontend.
 */
import type { FastifyInstance } from "fastify";

export interface EdgeResult {
  status: number;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export interface Edge {
  get(path: string, query: Record<string, string | number | undefined>, jwt: string): Promise<EdgeResult>;
  build(route: TxRoute, body: Record<string, unknown>): Promise<EdgeResult>;
}

export type TxRoute = "trade" | "cancel" | "withdraw" | "redeem";
const TX_ROUTES: ReadonlySet<string> = new Set(["trade", "cancel", "withdraw", "redeem"]);

/** Read paths the tools may call: public market data and the caller's own /v1/me data. */
const READ_PATH = /^\/v1\/(status|tickers|tickers\/[A-Z]{1,8}\/markets|markets\/[1-9A-HJ-NP-Za-km-z]{32,44}(\/(book|trades))?|me\/(positions|orders|claimable)|settlements)$/;

export function assertReadPath(path: string) {
  if (!READ_PATH.test(path)) throw new Error(`edge: read path not allowed: ${path}`);
}
export function assertTxRoute(r: string) {
  if (!TX_ROUTES.has(r)) throw new Error(`edge: builder route not allowed: ${r}`);
}

function qs(q: Record<string, string | number | undefined>): string {
  const e = Object.entries(q).filter(([, v]) => v !== undefined && v !== "");
  return e.length ? `?${new URLSearchParams(e.map(([k, v]) => [k, String(v)])).toString()}` : "";
}

/** Production: HTTP to the internal API and Tx Builder endpoints, with the assistant tier's own client id (separate rate-limit budget). */
export class HttpEdge implements Edge {
  constructor(private readonly o: { apiUrl: string; txbUrl: string; timeoutMs?: number }) {}

  private async call(url: string, init: RequestInit): Promise<EdgeResult> {
    const ctl = AbortSignal.timeout(this.o.timeoutMs ?? 3_000);
    const res = await fetch(url, { ...init, signal: ctl, headers: { "content-type": "application/json", "x-meridian-client": "assistant", ...(init.headers ?? {}) } });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = { error: { code: "INTERNAL", message: "non-JSON response" } };
    }
    return { status: res.status, body };
  }

  get(path: string, query: Record<string, string | number | undefined>, jwt: string) {
    assertReadPath(path);
    return this.call(`${this.o.apiUrl}${path}${qs(query)}`, { method: "GET", headers: path.startsWith("/v1/me/") ? { authorization: `Bearer ${jwt}` } : {} });
  }

  build(route: TxRoute, body: Record<string, unknown>) {
    assertTxRoute(route);
    return this.call(`${this.o.txbUrl}/v1/tx/${route}`, { method: "POST", body: JSON.stringify(body) });
  }
}

/** Tests and the eval harness: the same calls against in-process Fastify apps. */
export class InjectEdge implements Edge {
  readonly calls: { kind: "get" | "build"; path: string; auth: string | null; body?: unknown }[] = [];
  constructor(private readonly api: FastifyInstance, private readonly txb: FastifyInstance) {}

  async get(path: string, query: Record<string, string | number | undefined>, jwt: string) {
    assertReadPath(path);
    const auth = path.startsWith("/v1/me/") ? `Bearer ${jwt}` : null;
    this.calls.push({ kind: "get", path: `${path}${qs(query)}`, auth });
    const r = await this.api.inject({ method: "GET", url: `${path}${qs(query)}`, headers: auth ? { authorization: auth } : {} });
    return { status: r.statusCode, body: r.json() };
  }

  async build(route: TxRoute, body: Record<string, unknown>) {
    assertTxRoute(route);
    this.calls.push({ kind: "build", path: `/v1/tx/${route}`, auth: null, body });
    const r = await this.txb.inject({ method: "POST", url: `/v1/tx/${route}`, payload: body });
    return { status: r.statusCode, body: r.json() };
  }
}
