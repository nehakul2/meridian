/**
 * One assistant turn (Section 3.1): the model plans, the guard layer runs each tool call, the
 * reply is post-checked, and the result goes out as SSE events. The reply text is held until
 * the post-checks pass, so a reply with an unverified number never reaches the user.
 */
import type { Actions, Card } from "./actions.js";
import type { AssistantConfig } from "./config.js";
import type { Edge } from "./edge.js";
import { TurnGuard } from "./guard.js";
import { ModelRunner, ModelUnavailable, ToolResult } from "./model.js";
import { numberFidelity, STRIPPED_NO_CARD, STRIPPED_WITH_CARD, wordingCheck } from "./postcheck.js";
import type { Sessions } from "./session.js";
import type { Store } from "./store.js";

export type TurnEvent =
  | { event: "text"; data: { delta: string } }
  | { event: "tool"; data: { name: string; status: "done" | "refused" } }
  | { event: "action"; data: Card }
  | { event: "done"; data: { messageId: number; usage: { inputTokens: number; outputTokens: number }; checks: TurnChecks } }
  | { event: "error"; data: { code: string; message: string } };

export interface TurnChecks {
  numbers: "ok" | "stripped";
  wording: "ok" | "stripped";
  missing?: string[];
  wordingHits?: string[];
}

export interface TurnResult {
  text: string;
  cards: Card[];
  guard: TurnGuard;
  checks: TurnChecks;
  usage: { inputTokens: number; outputTokens: number };
  latencyMs: number;
  /** Text the model wrote before post-checks (eval harness only). */
  rawText: string;
  messageId: number;
}

export const UNAVAILABLE_TEXT = "The assistant is unavailable right now. The regular trade form works as usual.";

export interface TurnDeps {
  cfg: AssistantConfig;
  runner: ModelRunner;
  edge: Edge;
  actions: Actions;
  store: Store;
  sessions: Sessions;
  nowMs: () => number;
}

export async function runTurn(
  d: TurnDeps,
  t: { sessionId: string; owner: string; jwt: string; text: string; page: { page?: string; marketId?: string } | null },
  emit: (e: TurnEvent) => void = () => undefined,
): Promise<TurnResult> {
  const started = d.nowMs();
  const history = await d.sessions.history(t.sessionId);
  await d.store.addMessage({ sessionId: t.sessionId, role: "user", content: [{ type: "text", text: t.text }], inputTokens: null, outputTokens: null, latencyMs: null, createdAt: Math.floor(started / 1000) });
  const guard = new TurnGuard({
    edge: d.edge, actions: d.actions, cfg: d.cfg, owner: t.owner, jwt: t.jwt, sessionId: t.sessionId, userText: t.text, page: t.page,
    allowPrepare: () => d.sessions.allowPrepare(t.owner),
  });
  const usage = { inputTokens: 0, outputTokens: 0 };
  let rawText = "";
  const transcript: unknown[] = [];
  let unavailable = false;
  try {
    const conv = d.runner.start({ history, userText: t.text, serverTime: new Date(started).toISOString(), page: t.page });
    for (let i = 0; i < d.cfg.limits.maxModelStepsPerTurn; i++) {
      const step = await conv.next();
      usage.inputTokens += step.usage.input;
      usage.outputTokens += step.usage.output;
      rawText += step.text;
      transcript.push({ type: "assistant_step", text: step.text, calls: step.calls, stop: step.stop });
      if (step.stop === "refusal") {
        rawText = "I can't help with that one.";
        break;
      }
      if (step.calls.length === 0) break;
      const results: ToolResult[] = [];
      for (const c of step.calls) {
        const o = await guard.call(c.name, c.input);
        results.push({ id: c.id, name: c.name, content: o.content, isError: o.isError });
        emit({ event: "tool", data: { name: c.name, status: o.isError ? "refused" : "done" } });
        if (o.card) emit({ event: "action", data: o.card });
      }
      transcript.push({ type: "tool_results", results });
      conv.addResults(results);
    }
  } catch (e) {
    if (!(e instanceof ModelUnavailable)) throw e;
    unavailable = true;
  }

  // Post-checks: numbers must come from tool results, the cards or the user's own words.
  let text = unavailable ? (guard.cards.length ? STRIPPED_WITH_CARD : UNAVAILABLE_TEXT) : rawText.trim();
  const checks: TurnChecks = { numbers: "ok", wording: "ok" };
  if (!unavailable) {
    const nf = numberFidelity(text, [...guard.toolData, ...guard.refusals, ...guard.cards.map((c) => c.summary), t.text]);
    if (!nf.ok) {
      checks.numbers = "stripped";
      checks.missing = nf.missing;
    }
    const w = wordingCheck(text);
    if (!w.ok) {
      checks.wording = "stripped";
      checks.wordingHits = w.hits;
    }
    if (!nf.ok || !w.ok) text = guard.cards.length ? STRIPPED_WITH_CARD : STRIPPED_NO_CARD;
  }
  // Deterministic notices (v1 single orders) are added by the service, not left to the model.
  for (const n of guard.notices) if (!text.includes(n)) text = text ? `${text}\n\n${n}` : n;
  if (text) emit({ event: "text", data: { delta: text } });

  const latencyMs = d.nowMs() - started;
  const now = Math.floor(d.nowMs() / 1000);
  if (transcript.length) await d.store.addMessage({ sessionId: t.sessionId, role: "tool", content: transcript, inputTokens: null, outputTokens: null, latencyMs: null, createdAt: now });
  const messageId = await d.store.addMessage({
    sessionId: t.sessionId, role: "assistant",
    content: [{ type: "text", text }, ...guard.cards.map((c) => ({ type: "action", actionId: c.actionId, kind: c.kind })), { type: "checks", ...checks }],
    inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, latencyMs, createdAt: now,
  });
  await d.store.touchSession(t.sessionId, now);
  await d.sessions.record(t.sessionId, [{ role: "user", text: t.text }, { role: "assistant", text: text || "(card shown)" }], usage.inputTokens + usage.outputTokens);
  await d.sessions.spend(t.owner, usage.inputTokens + usage.outputTokens);
  emit({ event: "done", data: { messageId, usage, checks } });
  return { text, cards: guard.cards, guard, checks, usage, latencyMs, rawText, messageId };
}
