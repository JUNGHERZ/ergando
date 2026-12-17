// The narrow interface between the agent loop and the model integration.
// A call is exactly one turn. The loop (engine/runner.ts) knows only these types;
// which API sits behind them is decided by the integration (model/anthropic.ts
// or model/openai.ts), and which integration serves an agent by the router
// (model/router.ts).

import type { ToolDefinition } from "../core/types.js";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

export interface ModelTool {
  /** Registry name, e.g. `mail.forward`; the integration translates it for the wire */
  name: string;
  description: string;
  input_schema: ToolDefinition["parameters"];
}

export interface ModelCallOptions {
  model: string;
  system: string;
  tools: ModelTool[];
  /** History; assistant content appears in it exactly as the API delivered it */
  messages: Array<{ role: "user" | "assistant"; content: unknown }>;
  maxTokens: number;
  /** Thinking effort; only sent to models that support it */
  effort?: Effort;
  /** Thinking on (adaptive, the default where the model has it) or off; Anthropic only */
  thinking?: "adaptive" | "off";
  /** What the API returns of the thinking (default "summarized"); Anthropic only */
  display?: "summarized" | "omitted";
}

export interface ModelUsage {
  /** Input without cache (full price) */
  in: number;
  out: number;
  /** Read from the cache (a fraction of the price) */
  cacheRead?: number;
  /** Written to the cache (surcharge on the input price) */
  cacheWrite?: number;
  /**
   * The provider reported no usage: the counts above are 0 because nothing was
   * measured, and the cost of the turn is unknown (never 0).
   */
  missing?: true;
}

/** One turn of the model, the way the loop needs it. */
export interface ModelTurn {
  /** The API's stop_reason, unchanged: end_turn | tool_use | max_tokens | refusal | pause_turn | … */
  stopReason: string;
  text: string;
  /** Summary of the thinking, if the model provides one (display: "summarized") */
  thinking?: string;
  /** Tool calls with registry names (`mail.forward`) — for dispatch only */
  toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>;
  /**
   * Assistant content UNCHANGED, as the API delivered it — with wire names
   * (`mail__forward`) and thinking blocks. It goes back into the history 1:1:
   * current models check that the history has not been rewritten.
   */
  content: unknown[];
  /** Usage of this call — basis for budget, cost and cache hit rate */
  usage: ModelUsage;
  /** The cost in US dollars as the provider reports it (OpenRouter's usage.cost), where it does: it counts before the price table */
  reportedCostUsd?: number;
  /** For stop_reason "refusal": category and explanation, if the API provides them */
  stopDetails?: { category?: string | null; explanation?: string | null };
  /** Provider that answered (set by the router; differs from the agent's after a fallback) */
  provider?: string;
  /**
   * Model that answered, without provider prefix. The Anthropic integration sets
   * it only when the API names another model than the one requested (its
   * server-side fallback); the router sets it on every turn.
   */
  model?: string;
  /** Cost of this turn in US dollars from the provider's price table; null if a price or the usage is missing */
  costUsd?: number | null;
  /** A turn answered through a batch: what the batch price saved against the price table; null if unknown */
  savedUsd?: number | null;
}

/** What the caller can do with a call under way: abort it (runs.cancel) */
export interface ModelCallControl {
  signal?: AbortSignal;
}

/** One turn; the control stays out of the options, so a request built from the log equals the one sent */
export type ModelCaller = (opts: ModelCallOptions, ctl?: ModelCallControl) => Promise<ModelTurn>;

/** The cost a provider reports beside the usage (OpenRouter: usage.cost), when it is a plain number */
export function reportedCost(usage: unknown): number | undefined {
  const cost = usage && typeof usage === "object" ? (usage as { cost?: unknown }).cost : undefined;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}
