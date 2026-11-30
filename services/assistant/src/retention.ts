/**
 * Nightly audit-retention job (MER-101, decided 2026-11-26). Deletes assistant rows older than
 * `assistant_retention_days` (default 365, never below 365) and nothing else. It connects as
 * `assistant_retention`, the only role with DELETE on the assistant_* tables.
 *
 *   ASSISTANT_RETENTION_DATABASE_URL=... ASSISTANT_RETENTION_DAYS=365 node dist/assistant/src/retention.js
 */
import pg from "pg";
import { fileURLToPath } from "node:url";
import { validateRetentionDays } from "./config.js";

export interface PurgeResult {
  feedback: number;
  messages: number;
  actions: number;
  sessions: number;
  cutoff: string;
}

export async function purge(db: pg.Pool | pg.PoolClient, retentionDays: number, nowMs: number): Promise<PurgeResult> {
  validateRetentionDays(retentionDays);
  const cutoff = new Date(nowMs - retentionDays * 86_400_000);
  const q = async (sql: string) => (await db.query(sql, [cutoff])).rowCount ?? 0;
  await db.query("BEGIN");
  try {
    const feedback = await q(
      `DELETE FROM assistant_feedback f USING assistant_messages m
        WHERE f.message_id = m.id AND m.created_at < $1 AND f.created_at < $1`,
    );
    const messages = await q(
      `DELETE FROM assistant_messages m WHERE m.created_at < $1
          AND NOT EXISTS (SELECT 1 FROM assistant_feedback f WHERE f.message_id = m.id)`,
    );
    const actions = await q("DELETE FROM assistant_actions WHERE created_at < $1 AND updated_at < $1");
    const sessions = await q(
      `DELETE FROM assistant_sessions s WHERE s.last_active_at < $1
          AND NOT EXISTS (SELECT 1 FROM assistant_messages m WHERE m.session_id = s.id)
          AND NOT EXISTS (SELECT 1 FROM assistant_actions a WHERE a.session_id = s.id)`,
    );
    await db.query("COMMIT");
    return { feedback, messages, actions, sessions, cutoff: cutoff.toISOString() };
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  }
}

async function main() {
  const url = process.env.ASSISTANT_RETENTION_DATABASE_URL;
  if (!url) throw new Error("ASSISTANT_RETENTION_DATABASE_URL is required");
  const days = validateRetentionDays(Number(process.env.ASSISTANT_RETENTION_DAYS ?? 365));
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    const r = await purge(pool, days, Date.now());
    console.log(JSON.stringify({ job: "assistant_retention", days, ...r }));
  } finally {
    await pool.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
