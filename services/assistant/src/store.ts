/**
 * Durable assistant records (Section 5.1): sessions, messages, actions and feedback in the
 * `assistant_*` tables, written only by the Assistant Service. The service's database role
 * (`assistant_api`, migration 0005) has no DELETE on these tables; only the retention job's
 * role (`assistant_retention`) can delete, and it deletes only rows past the window.
 */
import type pg from "pg";

export type ActionKind = "TRADE" | "CANCEL" | "CLAIM";
export type ActionStatus = "PROPOSED" | "CONFIRMED_BY_USER" | "SUBMITTED" | "LANDED" | "FAILED" | "EXPIRED" | "DISMISSED";

export interface ActionRow {
  id: string;
  sessionId: string;
  owner: string;
  kind: ActionKind;
  marketPda: string | null;
  intent: string | null;
  request: Record<string, unknown>;
  summary: Record<string, unknown>;
  /** Built transaction(s) and lookup tables; never sent to the model. */
  tx: { transaction: string; transactions?: string[]; lookupTables?: { key: string; addresses: string[] }[]; warnings: string[]; builtAt: number };
  lastValidBlockHeight: number;
  status: ActionStatus;
  signature: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface MessageRow {
  id: number;
  sessionId: string;
  role: "user" | "assistant" | "tool";
  content: unknown;
  inputTokens: number | null;
  outputTokens: number | null;
  latencyMs: number | null;
  createdAt: number;
}

export interface Store {
  createSession(s: { id: string; owner: string; model: string; now: number }): Promise<void>;
  getSession(id: string): Promise<{ id: string; owner: string; model: string; status: string } | null>;
  touchSession(id: string, now: number): Promise<void>;
  addMessage(m: Omit<MessageRow, "id">): Promise<number>;
  listMessages(sessionId: string, before: number | null, limit: number): Promise<MessageRow[]>;
  messageOwner(messageId: number): Promise<string | null>;
  insertAction(a: ActionRow): Promise<void>;
  getAction(id: string): Promise<ActionRow | null>;
  updateAction(id: string, patch: Partial<Pick<ActionRow, "status" | "signature" | "summary" | "tx" | "lastValidBlockHeight" | "updatedAt">>): Promise<void>;
  addFeedback(f: { messageId: number; owner: string; rating: 1 | -1; comment: string | null; now: number }): Promise<void>;
  /** SUBMITTED actions whose signature is in `sigs` → LANDED. Returns the action ids moved. */
  landSubmitted(sigs: string[], now: number): Promise<string[]>;
  /** LANDED actions whose signature was dropped by a fork → back to SUBMITTED. Returns the ids moved. */
  unlandDropped(sigs: string[], now: number): Promise<string[]>;
  raiseAlert(a: { severity: "INFO" | "WARN" | "PAGE"; code: string; symbol: string | null; message: string }): Promise<void>;
}

const txExtra = (t: ActionRow["tx"]) => ({ transactions: t.transactions, lookupTables: t.lookupTables, warnings: t.warnings, builtAt: t.builtAt });
const ts = (n: number) => new Date(n * 1000);
const unix = (d: Date | string) => Math.floor(new Date(d).getTime() / 1000);

export class PgStore implements Store {
  constructor(private readonly db: pg.Pool) {}

  async createSession(s: { id: string; owner: string; model: string; now: number }) {
    await this.db.query("INSERT INTO assistant_sessions (id, owner, created_at, last_active_at, model, status) VALUES ($1,$2,$3,$3,$4,'ACTIVE')", [s.id, s.owner, ts(s.now), s.model]);
  }
  async getSession(id: string) {
    const r = await this.db.query("SELECT id, owner, model, status FROM assistant_sessions WHERE id = $1", [id]);
    return r.rows[0] ?? null;
  }
  async touchSession(id: string, now: number) {
    await this.db.query("UPDATE assistant_sessions SET last_active_at = $2 WHERE id = $1", [id, ts(now)]);
  }
  async addMessage(m: Omit<MessageRow, "id">) {
    const r = await this.db.query(
      "INSERT INTO assistant_messages (session_id, role, content, input_tokens, output_tokens, latency_ms, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id",
      [m.sessionId, m.role, JSON.stringify(m.content), m.inputTokens, m.outputTokens, m.latencyMs, ts(m.createdAt)],
    );
    return Number(r.rows[0].id);
  }
  async listMessages(sessionId: string, before: number | null, limit: number) {
    const r = await this.db.query(
      "SELECT * FROM assistant_messages WHERE session_id = $1 AND id < $2 ORDER BY id DESC LIMIT $3",
      [sessionId, before ?? Number.MAX_SAFE_INTEGER, limit],
    );
    return r.rows.reverse().map((x) => ({
      id: Number(x.id), sessionId: x.session_id, role: x.role, content: x.content, inputTokens: x.input_tokens, outputTokens: x.output_tokens,
      latencyMs: x.latency_ms, createdAt: unix(x.created_at),
    }));
  }
  async messageOwner(messageId: number) {
    const r = await this.db.query("SELECT s.owner FROM assistant_messages m JOIN assistant_sessions s ON s.id = m.session_id WHERE m.id = $1", [messageId]);
    return r.rows[0]?.owner ?? null;
  }
  async insertAction(a: ActionRow) {
    await this.db.query(
      `INSERT INTO assistant_actions (id, session_id, owner, kind, market_pda, intent, request, summary, tx_base64, tx_extra, last_valid_block_height, status, signature, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [a.id, a.sessionId, a.owner, a.kind, a.marketPda, a.intent, JSON.stringify(a.request), JSON.stringify(a.summary), a.tx.transaction, JSON.stringify(txExtra(a.tx)), a.lastValidBlockHeight, a.status, a.signature, ts(a.createdAt), ts(a.updatedAt)],
    );
  }
  async getAction(id: string) {
    if (!/^[0-9a-f-]{36}$/.test(id)) return null;
    const r = await this.db.query("SELECT * FROM assistant_actions WHERE id = $1", [id]);
    const x = r.rows[0];
    if (!x) return null;
    return {
      id: x.id, sessionId: x.session_id, owner: x.owner, kind: x.kind, marketPda: x.market_pda, intent: x.intent, request: x.request, summary: x.summary,
      tx: { ...x.tx_extra, transaction: x.tx_base64 }, lastValidBlockHeight: Number(x.last_valid_block_height), status: x.status, signature: x.signature,
      createdAt: unix(x.created_at), updatedAt: unix(x.updated_at),
    };
  }
  async updateAction(id: string, p: Partial<Pick<ActionRow, "status" | "signature" | "summary" | "tx" | "lastValidBlockHeight" | "updatedAt">>) {
    const sets: string[] = [];
    const vals: unknown[] = [id];
    const add = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if (p.status) add("status", p.status);
    if (p.signature !== undefined) add("signature", p.signature);
    if (p.summary) add("summary", JSON.stringify(p.summary));
    if (p.tx) {
      add("tx_base64", p.tx.transaction);
      add("tx_extra", JSON.stringify(txExtra(p.tx)));
    }
    if (p.lastValidBlockHeight !== undefined) add("last_valid_block_height", p.lastValidBlockHeight);
    add("updated_at", ts(p.updatedAt ?? Math.floor(Date.now() / 1000)));
    await this.db.query(`UPDATE assistant_actions SET ${sets.join(", ")} WHERE id = $1`, vals);
  }
  async landSubmitted(sigs: string[], now: number) {
    if (sigs.length === 0) return [];
    const r = await this.db.query<{ id: string }>(
      "UPDATE assistant_actions SET status = 'LANDED', updated_at = $2 WHERE signature = ANY($1::text[]) AND status = 'SUBMITTED' RETURNING id",
      [sigs, ts(now)],
    );
    return r.rows.map((x) => x.id);
  }
  async unlandDropped(sigs: string[], now: number) {
    if (sigs.length === 0) return [];
    const r = await this.db.query<{ id: string }>(
      "UPDATE assistant_actions SET status = 'SUBMITTED', updated_at = $2 WHERE signature = ANY($1::text[]) AND status = 'LANDED' RETURNING id",
      [sigs, ts(now)],
    );
    return r.rows.map((x) => x.id);
  }
  async addFeedback(f: { messageId: number; owner: string; rating: 1 | -1; comment: string | null; now: number }) {
    // One rating per message; a second press replaces the first (UPDATE, never DELETE).
    await this.db.query(
      `INSERT INTO assistant_feedback (message_id, owner, rating, comment, created_at) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (message_id) DO UPDATE SET rating = EXCLUDED.rating, comment = EXCLUDED.comment`,
      [f.messageId, f.owner, f.rating, f.comment, ts(f.now)],
    );
  }
  async raiseAlert(a: { severity: "INFO" | "WARN" | "PAGE"; code: string; symbol: string | null; message: string }) {
    await this.db.query("INSERT INTO alerts (severity, code, symbol, message) VALUES ($1,$2,$3,$4)", [a.severity, a.code, a.symbol, a.message]);
  }
}

/** In-memory store for the eval harness and unit tests that do not exercise Postgres. */
export class MemoryStore implements Store {
  sessions = new Map<string, { id: string; owner: string; model: string; status: string; lastActive: number }>();
  messages: MessageRow[] = [];
  actions = new Map<string, ActionRow>();
  feedback = new Map<number, { owner: string; rating: number; comment: string | null }>();
  alerts: { severity: string; code: string; symbol: string | null; message: string }[] = [];

  async createSession(s: { id: string; owner: string; model: string; now: number }) {
    this.sessions.set(s.id, { id: s.id, owner: s.owner, model: s.model, status: "ACTIVE", lastActive: s.now });
  }
  async getSession(id: string) {
    const s = this.sessions.get(id);
    return s ? { id: s.id, owner: s.owner, model: s.model, status: s.status } : null;
  }
  async touchSession(id: string, now: number) {
    const s = this.sessions.get(id);
    if (s) s.lastActive = now;
  }
  async addMessage(m: Omit<MessageRow, "id">) {
    const id = this.messages.length + 1;
    this.messages.push({ ...m, id });
    return id;
  }
  async listMessages(sessionId: string, before: number | null, limit: number) {
    return this.messages.filter((m) => m.sessionId === sessionId && m.id < (before ?? Infinity)).slice(-limit);
  }
  async messageOwner(messageId: number) {
    const m = this.messages.find((x) => x.id === messageId);
    return m ? this.sessions.get(m.sessionId)?.owner ?? null : null;
  }
  async insertAction(a: ActionRow) {
    this.actions.set(a.id, structuredClone(a));
  }
  async getAction(id: string) {
    const a = this.actions.get(id);
    return a ? structuredClone(a) : null;
  }
  async updateAction(id: string, p: Partial<ActionRow>) {
    const a = this.actions.get(id);
    if (a) Object.assign(a, structuredClone(p));
  }
  private move(sigs: string[], from: ActionRow["status"], to: ActionRow["status"], now: number) {
    const ids: string[] = [];
    for (const a of this.actions.values()) {
      if (a.status === from && a.signature && sigs.includes(a.signature)) {
        a.status = to;
        a.updatedAt = now;
        ids.push(a.id);
      }
    }
    return ids;
  }
  async landSubmitted(sigs: string[], now: number) {
    return this.move(sigs, "SUBMITTED", "LANDED", now);
  }
  async unlandDropped(sigs: string[], now: number) {
    return this.move(sigs, "LANDED", "SUBMITTED", now);
  }
  async addFeedback(f: { messageId: number; owner: string; rating: 1 | -1; comment: string | null }) {
    this.feedback.set(f.messageId, { owner: f.owner, rating: f.rating, comment: f.comment });
  }
  async raiseAlert(a: { severity: "INFO" | "WARN" | "PAGE"; code: string; symbol: string | null; message: string }) {
    this.alerts.push(a);
  }
}
