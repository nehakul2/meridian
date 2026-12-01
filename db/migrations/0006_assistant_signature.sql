-- The assistant's lander (services/assistant/src/lander.ts) moves SUBMITTED actions to LANDED
-- by transaction signature when the Indexer reports the transaction's events. Index the lookup.
CREATE INDEX IF NOT EXISTS assistant_actions_signature ON assistant_actions (signature) WHERE signature IS NOT NULL;
