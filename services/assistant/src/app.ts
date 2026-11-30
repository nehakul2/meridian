/**
 * `/v1/assistant/*` routes (MER-101, Section 6). All require the SIWS JWT and the
 * `assistant_enabled` flag. There is deliberately no route that deletes a session, message or
 * action (audit retention, Section 5.1).
 */
import Fastify, { FastifyInstance, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import { verifyJwt } from "../../shared/src/auth.js";
import { ApiError } from "../../shared/src/http.js";
import { Actions } from "./actions.js";
import type { AssistantConfig } from "./config.js";
import type { Edge } from "./edge.js";
import type { ModelRunner } from "./model.js";
import { runTurn, TurnEvent } from "./orchestrator.js";
import { Sessions } from "./session.js";
import type { Store } from "./store.js";

export interface AssistantDeps {
  cfg: AssistantConfig;
  redis: Redis;
  store: Store;
  edge: Edge;
  runner: ModelRunner;
  jwtSecret: string;
  /** Milliseconds since the epoch. */
  now?: () => number;
  logger?: boolean;
}

export interface AssistantApp {
  app: FastifyInstance;
  actions: Actions;
  sessions: Sessions;
}

export async function buildAssistant(d: AssistantDeps): Promise<AssistantApp> {
  const app = Fastify({ logger: d.logger ?? false, trustProxy: true, bodyLimit: 16 * 1024 });
  const now = d.now ?? (() => Date.now());
  const nowS = () => Math.floor(now() / 1000);
  const sessions = new Sessions(d.redis, d.cfg, nowS);
  const actions = new Actions({ store: d.store, edge: d.edge, redis: d.redis, cfg: d.cfg, nowS });

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    if (err instanceof ApiError) return reply.status(err.status).send(err.body());
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
      return reply.status(err.statusCode === 413 ? 413 : 400).send(new ApiError("VALIDATION", err.message).body());
    }
    app.log.error(err);
    return reply.status(500).send(new ApiError("INTERNAL", "Internal error").body());
  });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send(new ApiError("NOT_FOUND", "No such route").body()));

  /** JWT subject plus the feature flag (internal testers first, Section 10). */
  const user = (req: FastifyRequest): { owner: string; jwt: string } => {
    const h = req.headers.authorization;
    if (!h || !h.startsWith("Bearer ")) throw new ApiError("UNAUTHORIZED", "Sign in first (Authorization: Bearer <token>)");
    const r = verifyJwt(h.slice(7), d.jwtSecret, nowS());
    if (!r.ok) throw new ApiError("UNAUTHORIZED", r.reason === "EXPIRED" ? "Session expired; sign in again" : "Invalid token", { reason: r.reason });
    if (!d.cfg.enabled || (d.cfg.testers.size > 0 && !d.cfg.testers.has(r.claims.sub))) {
      throw new ApiError("ASSISTANT_DISABLED", "The assistant is not enabled for this wallet");
    }
    return { owner: r.claims.sub, jwt: h.slice(7) };
  };

  const ownSession = async (id: string, owner: string) => {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new ApiError("NOT_FOUND", "No such session");
    const s = await d.store.getSession(id);
    if (!s || s.owner !== owner) throw new ApiError("NOT_FOUND", "No such session");
    return s;
  };

  app.post("/v1/assistant/sessions", async (req) => {
    const u = user(req);
    const b = (req.body ?? {}) as { context?: { page?: unknown; marketId?: unknown } };
    const page = b.context && typeof b.context === "object"
      ? {
          ...(typeof b.context.page === "string" ? { page: b.context.page.slice(0, 32) } : {}),
          ...(typeof b.context.marketId === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(b.context.marketId) ? { marketId: b.context.marketId } : {}),
        }
      : null;
    const id = randomUUID();
    await d.store.createSession({ id, owner: u.owner, model: d.runner.model, now: nowS() });
    await sessions.open(id, u.owner, d.runner.model, page);
    return {
      sessionId: id, model: d.runner.model,
      limits: { messagesPerMinute: d.cfg.limits.messagesPerMinute, maxQtyPerTrade: d.cfg.limits.maxQtyPerTrade },
    };
  });

  app.post("/v1/assistant/sessions/:id/messages", async (req, reply) => {
    const u = user(req);
    const { id } = req.params as { id: string };
    await ownSession(id, u.owner);
    const b = (req.body ?? {}) as { text?: unknown };
    if (typeof b.text !== "string" || b.text.trim().length === 0 || b.text.length > 2000) {
      throw new ApiError("VALIDATION", "text must be 1 to 2000 characters", { field: "text" });
    }
    if (!(await sessions.allowMessage(u.owner))) throw new ApiError("ASSISTANT_RATE_LIMITED", "Too many messages; try again in a minute", { retryAfterS: 60 });
    if ((await sessions.budgetLeft(u.owner)) <= 0) throw new ApiError("ASSISTANT_BUDGET_EXCEEDED", "Today's assistant budget is used up; the trade form still works");
    const state = await sessions.get(id);
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
    const emit = (e: TurnEvent) => reply.raw.write(`event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`);
    try {
      await runTurn(
        { cfg: d.cfg, runner: d.runner, edge: d.edge, actions, store: d.store, sessions, nowMs: now },
        { sessionId: id, owner: u.owner, jwt: u.jwt, text: b.text, page: state?.page ?? null },
        emit,
      );
    } catch (e) {
      app.log.error(e);
      emit({ event: "error", data: { code: "INTERNAL", message: "The assistant hit an error; the trade form still works." } });
    }
    reply.raw.end();
  });

  app.get("/v1/assistant/sessions/:id/messages", async (req) => {
    const u = user(req);
    const { id } = req.params as { id: string };
    await ownSession(id, u.owner);
    const q = req.query as { before?: string; limit?: string };
    const before = q.before ? Number(q.before) : null;
    if (before !== null && (!Number.isInteger(before) || before < 1)) throw new ApiError("VALIDATION", "before must be a message id", { field: "before" });
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 50) || 50));
    const rows = (await d.store.listMessages(id, before, limit * 2)).filter((m) => m.role !== "tool").slice(-limit);
    return {
      data: rows.map((m) => ({ id: m.id, role: m.role, content: m.content, createdAt: new Date(m.createdAt * 1000).toISOString() })),
      nextBefore: rows.length === limit ? rows[0]!.id : null,
    };
  });

  app.get("/v1/assistant/actions/:actionId", async (req) => actions.fetch((req.params as { actionId: string }).actionId, user(req).owner));
  app.post("/v1/assistant/actions/:actionId/result", async (req) =>
    actions.result((req.params as { actionId: string }).actionId, user(req).owner, (req.body ?? {}) as Record<string, unknown>));
  app.post("/v1/assistant/actions/:actionId/dismiss", async (req) => actions.dismiss((req.params as { actionId: string }).actionId, user(req).owner));

  app.post("/v1/assistant/messages/:messageId/feedback", async (req) => {
    const u = user(req);
    const messageId = Number((req.params as { messageId: string }).messageId);
    const b = (req.body ?? {}) as { rating?: unknown; comment?: unknown };
    if (b.rating !== 1 && b.rating !== -1) throw new ApiError("VALIDATION", "rating must be 1 or -1", { field: "rating" });
    if (b.comment !== undefined && (typeof b.comment !== "string" || b.comment.length > 1000)) throw new ApiError("VALIDATION", "comment must be at most 1000 characters", { field: "comment" });
    if (!Number.isInteger(messageId) || (await d.store.messageOwner(messageId)) !== u.owner) throw new ApiError("NOT_FOUND", "No such message");
    await d.store.addFeedback({ messageId, owner: u.owner, rating: b.rating, comment: (b.comment as string | undefined) ?? null, now: nowS() });
    return { messageId, rating: b.rating };
  });

  return { app, actions, sessions };
}
