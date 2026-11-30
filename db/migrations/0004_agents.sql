-- Phase 9 (operations agents, MER-90) additions to the Section 5 schema. Contract change:
-- listed in docs/phase9-coverage.md so it can be promoted into architecture-spec.md Section 5.
--
-- Two roles, both NOLOGIN here (deployment adds LOGIN and a password per environment):
--   ops_readonly  what every ops agent's data tools connect as: SELECT on every table, nothing else
--                 (agentic_architecture.md 2.2). A write from an agent fails with permission denied.
--   ops_audit     what the policy layer (outside the model) connects as to append audit rows and
--                 tickets: INSERT on agent_audit and agent_tickets only (plus SELECT on the ticket
--                 dedupe columns for ON CONFLICT). No UPDATE, DELETE or SELECT on anything else,
--                 so the audit trail is append-only for the agents.
--
-- Roles are cluster-wide and several test databases may run this file at once, so creation
-- tolerates the role already existing (including a concurrent creator).
DO $$
BEGIN
  BEGIN
    CREATE ROLE ops_readonly NOLOGIN;
  EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
  END;
  BEGIN
    CREATE ROLE ops_audit NOLOGIN;
  EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
  END;
END
$$;

-- MER-90: every tool call an ops agent makes, accepted or refused, with its arguments.
CREATE TABLE agent_audit (
  id              BIGSERIAL PRIMARY KEY,
  agent           TEXT NOT NULL,                  -- 'lifecycle-watch','incident','settlement-triage','market-ops','reconciliation'
  run_id          TEXT NOT NULL,                  -- one agent invocation
  tool            TEXT NOT NULL,                  -- 'db.query','draft.overrideSettle',...
  kind            TEXT NOT NULL,                  -- 'read','draft','idempotent','output','forbidden','unknown'
  args            JSONB NOT NULL,
  outcome         TEXT NOT NULL CHECK (outcome IN ('OK','REFUSED','ERROR')),
  reason          TEXT,                           -- refusal code or error text
  result          JSONB,                          -- a short summary (row count, draft summary, request id)
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX agent_audit_agent ON agent_audit (agent, created_at);

-- MER-91/93: tickets the ops agents open into the development loop (agentic_architecture.md 3.1
-- task queue). One open ticket per (agent, dedupe_key), so a rerun of an agent never duplicates it.
CREATE TABLE agent_tickets (
  id              BIGSERIAL PRIMARY KEY,
  agent           TEXT NOT NULL,
  dedupe_key      TEXT NOT NULL,                  -- e.g. 'incident:SETTLE_FAILED:META:2026-11-30'
  component       TEXT NOT NULL,                  -- label that picks the development agent
  severity        TEXT NOT NULL CHECK (severity IN ('INFO','WARN','PAGE')),
  title           TEXT NOT NULL,
  body            JSONB NOT NULL,                 -- timeline / root cause / evidence / alert ids
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agent, dedupe_key)
);

GRANT USAGE ON SCHEMA public TO ops_readonly, ops_audit;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO ops_readonly;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ops_readonly;
GRANT INSERT ON agent_audit, agent_tickets TO ops_audit;
-- ON CONFLICT (agent, dedupe_key) DO NOTHING needs SELECT on the conflict columns, nothing more.
GRANT SELECT (agent, dedupe_key) ON agent_tickets TO ops_audit;
GRANT USAGE ON SEQUENCE agent_audit_id_seq, agent_tickets_id_seq TO ops_audit;
