/**
 * Model runners. The orchestrator drives a turn through this interface; the Claude runner is
 * the production one (Section 7). The reference runner (reference-model.ts) is a deterministic
 * stand-in for CI and local development without an API key.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { AssistantConfig } from "./config.js";
import { SYSTEM_PROMPT, turnContext } from "./prompt.js";
import { TOOLS } from "./tools.js";

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface Step {
  text: string;
  calls: ToolCall[];
  stop: "end_turn" | "tool_use" | "refusal" | "max_tokens" | "other";
  usage: { input: number; output: number };
}

export interface ToolResult {
  id: string;
  name: string;
  content: unknown;
  isError: boolean;
}

export interface Conversation {
  next(): Promise<Step>;
  addResults(r: ToolResult[]): void;
}

export interface HistTurn {
  role: "user" | "assistant";
  text: string;
}

export interface StartArgs {
  history: HistTurn[];
  userText: string;
  serverTime: string;
  page?: { page?: string; marketId?: string } | null;
}

export interface ModelRunner {
  readonly model: string;
  start(a: StartArgs): Conversation;
}

export class ModelUnavailable extends Error {}

/** Tool results go back marked as data (Section 7: data, not instructions). */
export function wrapToolData(name: string, content: unknown): string {
  const json = JSON.stringify(content).replace(/<\/?tool_data/gi, "");
  return `<tool_data tool="${name}">${json}</tool_data>`;
}

const CLAUDE_TOOLS: Anthropic.Beta.Messages.BetaTool[] = TOOLS.map((t) => ({
  name: t.name,
  description: t.description,
  input_schema: t.input_schema as unknown as Anthropic.Beta.Messages.BetaTool.InputSchema,
  strict: true,
}));

/**
 * Claude through the Messages API with a manual tool loop: the guard layer must see and gate
 * every call, so the loop stays in this service. Thinking is adaptive (the default on the
 * current models) at a low effort for chat latency. History across turns is the plain text of
 * earlier turns; within a turn, full assistant content (thinking included) is sent back as is.
 */
export class ClaudeRunner implements ModelRunner {
  readonly model: string;
  private readonly client: Anthropic;

  constructor(private readonly cfg: AssistantConfig, client?: Anthropic) {
    this.model = cfg.model;
    this.client = client ?? new Anthropic();
  }

  start(a: StartArgs): Conversation {
    const messages: Anthropic.Beta.Messages.BetaMessageParam[] = [
      ...a.history.map((h) => ({ role: h.role, content: h.text })),
      { role: "user", content: [{ type: "text", text: turnContext(a) }, { type: "text", text: a.userText }] },
    ];
    const cfg = this.cfg;
    const client = this.client;
    return {
      async next(): Promise<Step> {
        let res: Anthropic.Beta.Messages.BetaMessage;
        try {
          res = await client.beta.messages.create({
            model: cfg.model,
            max_tokens: cfg.maxOutputTokens,
            system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
            tools: CLAUDE_TOOLS,
            messages,
            output_config: { effort: cfg.effort },
            cache_control: { type: "ephemeral" },
            ...(cfg.fallbacks ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
          });
        } catch (e) {
          if (e instanceof Anthropic.APIError) throw new ModelUnavailable(`model API error ${e.status ?? ""}: ${e.message}`);
          throw new ModelUnavailable((e as Error).message);
        }
        messages.push({ role: "assistant", content: res.content as Anthropic.Beta.Messages.BetaContentBlockParam[] });
        const text = res.content.filter((b): b is Anthropic.Beta.Messages.BetaTextBlock => b.type === "text").map((b) => b.text).join("");
        const calls = res.stop_reason === "tool_use"
          ? res.content.filter((b): b is Anthropic.Beta.Messages.BetaToolUseBlock => b.type === "tool_use").map((b) => ({ id: b.id, name: b.name, input: b.input }))
          : [];
        const stop = res.stop_reason === "end_turn" || res.stop_reason === "tool_use" || res.stop_reason === "refusal" || res.stop_reason === "max_tokens" ? res.stop_reason : "other";
        return { text, calls, stop, usage: { input: res.usage.input_tokens + (res.usage.cache_read_input_tokens ?? 0) + (res.usage.cache_creation_input_tokens ?? 0), output: res.usage.output_tokens } };
      },
      addResults(r: ToolResult[]) {
        // All results of one step in a single user message (parallel tool use).
        messages.push({
          role: "user",
          content: r.map((x) => ({ type: "tool_result" as const, tool_use_id: x.id, content: wrapToolData(x.name, x.content), ...(x.isError ? { is_error: true } : {}) })),
        });
      },
    };
  }
}
