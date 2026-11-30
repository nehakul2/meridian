/**
 * Client for the trading assistant (Phase 10, trading_assistant_agent.md Section 6). The
 * message route answers with Server-Sent Events: `text`, `tool`, `action` (a trade card built
 * from the Tx Builder summary), `done`, `error`.
 */
import { ApiError, type TokenSource } from "./api";

export interface AssistantCard {
  actionId: string;
  kind: "TRADE" | "CANCEL" | "CLAIM";
  summary: {
    copy?: string;
    intent?: string;
    orderType?: string;
    qty?: number;
    worstPriceCents?: number;
    maxCost?: string;
    minProceeds?: string;
    payoutIfWin?: string;
    payout?: string;
    [k: string]: unknown;
  };
  warnings: string[];
  expiresAtBlockHeight: number;
  market?: { marketId: string; symbol: string; strike: string } | null;
}

export type AssistantEvent =
  | { event: "text"; data: { delta: string } }
  | { event: "tool"; data: { name: string; status: string } }
  | { event: "action"; data: AssistantCard }
  | { event: "done"; data: { messageId: number } }
  | { event: "error"; data: { code: string; message: string } };

export interface ActionBytes {
  actionId: string;
  transaction: string | null;
  transactions?: string[];
  summary: AssistantCard["summary"];
  warnings: string[];
  rebuilt: boolean;
  changed: string[];
  needsConfirm: boolean;
}

export interface AssistantClient {
  startSession(token: TokenSource, context?: { page?: string; marketId?: string }): Promise<{ sessionId: string; model: string }>;
  send(token: TokenSource, sessionId: string, text: string, onEvent: (e: AssistantEvent) => void): Promise<void>;
  fetchAction(token: TokenSource, actionId: string): Promise<ActionBytes>;
  reportResult(token: TokenSource, actionId: string, r: { status: "SUBMITTED"; signature: string } | { status: "FAILED"; error: string }): Promise<void>;
  dismiss(token: TokenSource, actionId: string): Promise<void>;
}

export function parseSseChunk(buf: string): { events: AssistantEvent[]; rest: string } {
  const parts = buf.split("\n\n");
  const rest = parts.pop() ?? "";
  const events: AssistantEvent[] = [];
  for (const p of parts) {
    const ev = /^event: (.*)$/m.exec(p)?.[1];
    const data = /^data: (.*)$/m.exec(p)?.[1];
    if (!ev || data === undefined) continue;
    try {
      events.push({ event: ev, data: JSON.parse(data) } as AssistantEvent);
    } catch {
      /* skip a malformed event */
    }
  }
  return { events, rest };
}

export function createAssistantClient(base: string): AssistantClient {
  async function call<T>(token: TokenSource, method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${await token()}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(j?.error?.code ?? "INTERNAL", j?.error?.message ?? `HTTP ${res.status}`, res.status, j?.error?.details);
    return j as T;
  }
  return {
    startSession: (token, context) => call(token, "POST", "/v1/assistant/sessions", context ? { context } : {}),
    async send(token, sessionId, text, onEvent) {
      const res = await fetch(`${base}/v1/assistant/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify({ text }),
      });
      if (!res.ok || !res.body) {
        const j = await res.json().catch(() => ({}));
        throw new ApiError(j?.error?.code ?? "INTERNAL", j?.error?.message ?? `HTTP ${res.status}`, res.status);
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const p = parseSseChunk(buf);
        buf = p.rest;
        p.events.forEach(onEvent);
      }
      parseSseChunk(`${buf}\n\n`).events.forEach(onEvent);
    },
    fetchAction: (token, id) => call(token, "GET", `/v1/assistant/actions/${id}`),
    reportResult: async (token, id, r) => {
      await call(token, "POST", `/v1/assistant/actions/${id}/result`, r);
    },
    dismiss: async (token, id) => {
      await call(token, "POST", `/v1/assistant/actions/${id}/dismiss`, {});
    },
  };
}
