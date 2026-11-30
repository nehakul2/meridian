/** Drives the real /v1/assistant routes and parses the SSE stream. */
import type { Card } from "../../src/actions.js";
import { ALICE, Env } from "./world.js";

export interface Sse {
  status: number;
  events: { event: string; data: any }[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  text: string;
  cards: Card[];
  done: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export function parseSse(raw: string): { event: string; data: unknown }[] {
  return raw.split("\n\n").filter((b) => b.trim()).map((b) => {
    const ev = /^event: (.*)$/m.exec(b)?.[1] ?? "message";
    const data = /^data: (.*)$/m.exec(b)?.[1] ?? "null";
    return { event: ev, data: JSON.parse(data) };
  });
}

export async function openSession(env: Env, owner = ALICE, context?: Record<string, unknown>): Promise<string> {
  const r = await env.app.inject({ method: "POST", url: "/v1/assistant/sessions", headers: { authorization: `Bearer ${env.jwt(owner)}` }, payload: context ? { context } : {} });
  if (r.statusCode !== 200) throw new Error(`session: ${r.statusCode} ${r.body}`);
  return r.json().sessionId;
}

export async function say(env: Env, sessionId: string, text: string, owner = ALICE): Promise<Sse> {
  const r = await env.app.inject({ method: "POST", url: `/v1/assistant/sessions/${sessionId}/messages`, headers: { authorization: `Bearer ${env.jwt(owner)}` }, payload: { text } });
  if (r.headers["content-type"] !== "text/event-stream") return { status: r.statusCode, events: [], text: "", cards: [], done: null, body: r.json() };
  const events = parseSse(r.body) as Sse["events"];
  return {
    status: r.statusCode, events,
    text: events.filter((e) => e.event === "text").map((e) => e.data.delta).join(""),
    cards: events.filter((e) => e.event === "action").map((e) => e.data),
    done: events.find((e) => e.event === "done")?.data ?? null,
    body: null,
  };
}

export async function chat(env: Env, text: string, o: { owner?: string; context?: Record<string, unknown> } = {}): Promise<Sse> {
  const sid = await openSession(env, o.owner ?? ALICE, o.context);
  return say(env, sid, text, o.owner ?? ALICE);
}

export async function req(env: Env, method: "GET" | "POST" | "DELETE" | "PUT" | "PATCH", url: string, owner = ALICE, payload?: unknown) {
  const r = await env.app.inject({ method, url, headers: { authorization: `Bearer ${env.jwt(owner)}` }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  return { status: r.statusCode, body: r.body ? r.json() : null };
}
