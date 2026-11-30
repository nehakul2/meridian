-- Phase 10 (trading assistant, MER-100/101): trading_assistant_agent.md Section 5.1 tables.
-- Contract change: listed in docs/phase10-coverage.md so it can be promoted into
-- architecture-spec.md Section 5. Addition to the design doc: assistant_actions.tx_extra holds the
-- other transactions of a split redeem, the lookup tables the decode check needs, and warnings.
--
-- Audit retention (decided 2026-11-26): rows are kept at least 1 year. Users cannot delete their
-- history. Two roles, both NOLOGIN here (deployment adds LOGIN and a password per environment):
--   assistant_api        the Assistant Service: SELECT, INSERT, UPDATE on assistant_*; INSERT on
--                        alerts (tx decode mismatch). No DELETE anywhere.
--   assistant_retention  the nightly retention job: SELECT and DELETE on assistant_* only.
-- The job (services/assistant/src/retention.ts) deletes only rows older than the window.
DO $$
BEGIN
  BEGIN
    CREATE ROLE assistant_api NOLOGIN;
  EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
  END;
  BEGIN
    CREATE ROLE assistant_retention NOLOGIN;
  EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
  END;
END
$$;

CREATE TABLE assistant_sessions (
  id              UUID PRIMARY KEY,
  owner           TEXT NOT NULL,                 -- wallet pubkey from SIWS JWT
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_active_at  TIMESTAMPTZ NOT NULL,
  model           TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('ACTIVE','CLOSED','BLOCKED'))
);
CREATE INDEX assistant_sessions_owner ON assistant_sessions (owner, last_active_at DESC);

CREATE TABLE assistant_messages (
  id              BIGSERIAL PRIMARY KEY,
  session_id      UUID NOT NULL REFERENCES assistant_sessions(id),
  role            TEXT NOT NULL CHECK (role IN ('user','assistant','tool')),
  content         JSONB NOT NULL,                -- text blocks, tool calls, tool results
  input_tokens    INT,
  output_tokens   INT,
  latency_ms      INT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX assistant_messages_session ON assistant_messages (session_id, id);

CREATE TABLE assistant_actions (
  id              UUID PRIMARY KEY,              -- actionId
  session_id      UUID NOT NULL REFERENCES assistant_sessions(id),
  owner           TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('TRADE','CANCEL','CLAIM')),
  market_pda      TEXT,
  intent          TEXT,                          -- BUY_YES | SELL_YES | BUY_NO | SELL_NO
  request         JSONB NOT NULL,                -- arguments sent to Tx Builder
  summary         JSONB NOT NULL,                -- Tx Builder summary, shown on card
  tx_base64       TEXT NOT NULL,                 -- unsigned tx, never sent to the model
  tx_extra        JSONB NOT NULL DEFAULT '{}',   -- split-redeem txs, lookup tables, warnings, built-at
  last_valid_block_height BIGINT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('PROPOSED','CONFIRMED_BY_USER','SUBMITTED','LANDED','FAILED','EXPIRED','DISMISSED')),
  signature       TEXT,                          -- set after wallet submit
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL
);
CREATE INDEX assistant_actions_owner ON assistant_actions (owner, created_at DESC);
CREATE INDEX assistant_actions_session ON assistant_actions (session_id);

CREATE TABLE assistant_feedback (
  message_id      BIGINT PRIMARY KEY REFERENCES assistant_messages(id),
  owner           TEXT NOT NULL,
  rating          SMALLINT NOT NULL CHECK (rating IN (-1, 1)),
  comment         TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

GRANT USAGE ON SCHEMA public TO assistant_api, assistant_retention;
GRANT SELECT, INSERT, UPDATE ON assistant_sessions, assistant_messages, assistant_actions, assistant_feedback TO assistant_api;
GRANT USAGE ON SEQUENCE assistant_messages_id_seq TO assistant_api;
GRANT INSERT ON alerts TO assistant_api;
GRANT USAGE ON SEQUENCE alerts_id_seq TO assistant_api;
GRANT SELECT, DELETE ON assistant_sessions, assistant_messages, assistant_actions, assistant_feedback TO assistant_retention;
