/**
 * Assistant configuration (trading_assistant_agent.md Sections 5, 7, 8). Everything here is
 * config, not code: the model id, the limits and the retention window.
 */
export interface AssistantConfig {
  /** Feature flag `assistant_enabled` (Section 1.3). Off: every route answers ASSISTANT_DISABLED. */
  enabled: boolean;
  /** Wallets allowed while the flag is limited to internal testers; empty = everyone (when enabled). */
  testers: Set<string>;
  /** Conversation model (Section 7). */
  model: string;
  /** Server-side refusal fallback ("default" routing) on the conversation model. */
  fallbacks: boolean;
  effort: "low" | "medium" | "high";
  maxOutputTokens: number;
  limits: {
    messagesPerMinute: number;
    preparesPerMinute: number;
    dailyTokenBudget: number;
    maxToolCallsPerTurn: number;
    maxTradeCardsPerTurn: number;
    maxPreparesPerTurn: number;
    maxModelStepsPerTurn: number;
    /** D6: the same cap as the manual form; the Tx Builder enforces it again. */
    maxQtyPerTrade: number;
  };
  /** History kept in Redis for context assembly (turns). */
  historyTurns: number;
  /** Session state idle TTL (Section 5.2: 2 h). */
  sessionIdleS: number;
  /**
   * How long a built transaction is treated as fresh. The assistant has no RPC, so it uses the
   * blockhash age instead of the block height: ~150 blocks at ~400 ms is ~60 s (Section 5.2).
   */
  blockhashMaxAgeS: number;
  /** Audit retention (decided 2026-11-26): at least 365 days, never less. */
  retentionDays: number;
}

export const MIN_RETENTION_DAYS = 365;

export function validateRetentionDays(v: number): number {
  if (!Number.isInteger(v) || v < MIN_RETENTION_DAYS) {
    throw new Error(`assistant_retention_days must be an integer of at least ${MIN_RETENTION_DAYS} (got ${v}); transcripts are kept at least 1 year for audit`);
  }
  return v;
}

export function defaultConfig(over: Partial<AssistantConfig> = {}): AssistantConfig {
  const c: AssistantConfig = {
    enabled: false,
    testers: new Set(),
    model: "claude-sonnet-5-5",
    fallbacks: true,
    effort: "low",
    maxOutputTokens: 4096,
    limits: {
      messagesPerMinute: 10,
      preparesPerMinute: 6,
      dailyTokenBudget: 400_000,
      maxToolCallsPerTurn: 6,
      maxTradeCardsPerTurn: 1,
      maxPreparesPerTurn: 3,
      maxModelStepsPerTurn: 8,
      maxQtyPerTrade: 500,
    },
    historyTurns: 20,
    sessionIdleS: 2 * 3600,
    blockhashMaxAgeS: 60,
    retentionDays: 365,
    ...over,
  };
  validateRetentionDays(c.retentionDays);
  return c;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): AssistantConfig {
  const n = (k: string, d: number) => (env[k] ? Number(env[k]) : d);
  const base = defaultConfig({ retentionDays: n("ASSISTANT_RETENTION_DAYS", 365) });
  return {
    ...base,
    enabled: env.ASSISTANT_ENABLED === "1" || env.ASSISTANT_ENABLED === "true",
    testers: new Set((env.ASSISTANT_TESTERS ?? "").split(",").map((s) => s.trim()).filter(Boolean)),
    model: env.ASSISTANT_MODEL || base.model,
    fallbacks: env.ASSISTANT_FALLBACKS !== "0",
    effort: (env.ASSISTANT_EFFORT as AssistantConfig["effort"]) || base.effort,
    limits: {
      ...base.limits,
      messagesPerMinute: n("ASSISTANT_MESSAGES_PER_MINUTE", base.limits.messagesPerMinute),
      preparesPerMinute: n("ASSISTANT_PREPARES_PER_MINUTE", base.limits.preparesPerMinute),
      dailyTokenBudget: n("ASSISTANT_DAILY_TOKEN_BUDGET", base.limits.dailyTokenBudget),
    },
  };
}
