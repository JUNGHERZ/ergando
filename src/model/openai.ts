// Model integration for OpenAI-compatible Chat Completions via the official
// `openai` SDK: OpenAI, OpenRouter, LiteLLM, Ollama, vLLM.
// Tools run as function calling, effort as `reasoning_effort` where the
// provider declares it for the model.
//
// The run's history keeps its own shape (the Anthropic one the loop speaks):
// the first user message is text, tool results come back as `tool_result`
// blocks. Every assistant turn of this adapter goes into the history as one
// block `{type: "openai_message", message}` holding the message the provider
// sent, so the next request hands it back unchanged.
//
// Prompt caching: OpenAI, DeepSeek and Gemini cache on their own. Claude caches
// only where a request marks it, also behind an OpenAI-compatible router
// (OpenRouter, Requesty, LiteLLM): for Claude models the adapter sets the same
// two breakpoints as the Anthropic adapter, as `cache_control` on text parts,
// one at the end of the system prompt and one on the last message.

import OpenAI from "openai";
import { said, SaidError } from "../i18n/said.js";
import { reportedCost, type ModelCallControl, type ModelCaller, type ModelCallOptions, type ModelTurn } from "./types.js";

export interface OpenAIConnection {
  /** Optional for local endpoints without a key (e.g. Ollama) */
  apiKey?: string;
  /** Base URL including the version path, e.g. https://api.openai.com/v1 or http://localhost:11434/v1 */
  baseURL: string;
  /** Models that take `reasoning_effort`, with the levels they accept */
  effortModels?: ReadonlyMap<string, readonly string[]>;
  /** Models for which the provider says whether to send cache breakpoints; the others go by their name */
  cacheModels?: ReadonlyMap<string, boolean>;
  /** Tests only: custom fetch, e.g. a fake server */
  fetch?: typeof fetch;
}

type Block = { type: string; [key: string]: unknown };
type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type CachedText = OpenAI.Chat.Completions.ChatCompletionContentPartText & { cache_control: { type: "ephemeral" } };

/** A text part with a cache breakpoint, as OpenRouter, Requesty and LiteLLM pass it on to Claude. */
const cachedText = (text: string): CachedText => ({ type: "text", text, cache_control: { type: "ephemeral" } });

/**
 * Claude models, by the name a router gives them (`anthropic/claude-sonnet-5-5`,
 * `bedrock/claude-haiku-5-5@eu-central-1`, `claude-opus-5-5`). A model behind
 * another name (an alias at LiteLLM, a policy at Requesty) gets its breakpoints
 * from `cache_control` under the provider's `models`.
 */
export function isClaudeModel(model: string): boolean {
  return /claude/i.test(model);
}

/** Function names allow [a-zA-Z0-9_-]; `mail.forward` goes out as `mail__forward`. */
const wire = (n: string): string => n.replace(/\./g, "__");
const unwire = (n: string): string => n.replace(/__/g, ".");

/** OpenAI itself, including its data-residency hosts (eu.api.openai.com, …). */
export function isOpenAIHost(baseURL: string): boolean {
  try {
    const host = new URL(baseURL).hostname;
    return host === "api.openai.com" || host.endsWith(".api.openai.com");
  } catch {
    return false;
  }
}

/**
 * Fields the history leaves out: citations and refusals are for display, and
 * some APIs refuse a plain reasoning text sent back (DeepSeek answers 400).
 */
const NOT_FOR_HISTORY = new Set(["annotations", "refusal", "audio", "reasoning", "reasoning_content"]);

/**
 * The assistant message for the history: as the provider sent it, without
 * empty and display-only fields. Provider extras stay, such as thought
 * signatures (`extra_content`, `reasoning_details`) that some models need back
 * on the next turn; tool calls lose only the stream position `index`.
 */
export function forHistory(message: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(message as Record<string, unknown>)) {
    if (NOT_FOR_HISTORY.has(key) || value === undefined) continue;
    if (value === null && key !== "content") continue;
    if (Array.isArray(value) && value.length === 0) continue;
    out[key] =
      key === "tool_calls" && Array.isArray(value)
        ? value.map((call: Record<string, unknown>) => {
            const { index: _index, ...rest } = call;
            return rest;
          })
        : value;
  }
  out.role = "assistant";
  if (!("content" in out)) out.content = null;
  return out;
}

/**
 * The history of a run in Chat Completions form. With `cache`, the system prompt
 * and the last message (the item, a tool result or a message to the run) carry a
 * cache breakpoint; the run's own messages stay as they are.
 */
export function toChatMessages(system: string, messages: ModelCallOptions["messages"], opts: { cache?: boolean } = {}): ChatMessage[] {
  const out: ChatMessage[] = [{ role: "system", content: opts.cache ? [cachedText(system)] : system }];
  for (const m of messages) {
    if (typeof m.content === "string") {
      out.push(m.role === "user" ? { role: "user", content: m.content } : { role: "assistant", content: m.content });
      continue;
    }
    const blocks = Array.isArray(m.content) ? (m.content as Block[]) : [];
    if (m.role === "assistant") {
      for (const b of blocks) {
        if (b.type === "openai_message") out.push(b.message as ChatMessage);
        else if (b.type === "text" && typeof b.text === "string") out.push({ role: "assistant", content: b.text });
      }
      continue;
    }
    for (const b of blocks) {
      if (b.type === "tool_result") {
        out.push({
          role: "tool",
          tool_call_id: String(b.tool_use_id ?? ""),
          content: typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? null),
        });
      } else if (b.type === "text" && typeof b.text === "string") {
        out.push({ role: "user", content: b.text });
      }
    }
  }
  if (opts.cache) {
    // The next turn of the run reads everything up to here from the cache
    const last = out.at(-1);
    if (out.length > 1 && last && (last.role === "user" || last.role === "tool") && typeof last.content === "string" && last.content) {
      out[out.length - 1] = { ...last, content: [cachedText(last.content)] };
    }
  }
  return out;
}

/**
 * Tokens written to the cache, where a router reports them: OpenRouter as
 * `prompt_tokens_details.cache_write_tokens`, Requesty as `…caching_tokens`,
 * LiteLLM as `cache_creation_input_tokens` (newer versions also as
 * `prompt_tokens_details.cache_creation_tokens`). Like the tokens read, they are
 * part of `prompt_tokens`.
 */
export function cacheWrites(usage: unknown): number {
  if (!usage || typeof usage !== "object") return 0;
  const u = usage as Record<string, unknown>;
  const details = (u.prompt_tokens_details && typeof u.prompt_tokens_details === "object" ? u.prompt_tokens_details : {}) as Record<string, unknown>;
  for (const value of [details.cache_write_tokens, details.caching_tokens, details.cache_creation_tokens, u.cache_creation_input_tokens]) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  }
  return 0;
}

/** Arguments arrive as JSON text; weak models sometimes send broken JSON. */
function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // falls through: the tool rejects the unknown field and the model sees why
  }
  return { _invalid_arguments: raw };
}

const STOP_REASONS: Record<string, string> = {
  stop: "end_turn",
  tool_calls: "tool_use",
  function_call: "tool_use",
  length: "max_tokens",
  content_filter: "refusal",
};

export function createOpenAICaller(conn: OpenAIConnection): ModelCaller {
  const client = new OpenAI({
    // The SDK insists on a key; local endpoints ignore it. An explicit value also
    // keeps a stray OPENAI_API_KEY in the environment out of play.
    apiKey: conn.apiKey || "unused",
    baseURL: conn.baseURL,
    ...(conn.fetch ? { fetch: conn.fetch } : {}),
  });
  const openaiHost = isOpenAIHost(conn.baseURL);

  return async (opts: ModelCallOptions, ctl?: ModelCallControl): Promise<ModelTurn> => {
    const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = [...opts.tools]
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((t) => ({
        type: "function",
        function: { name: wire(t.name), description: t.description, parameters: t.input_schema as unknown as Record<string, unknown> },
      }));
    const efforts = conn.effortModels?.get(opts.model);
    const effort = opts.effort && efforts?.includes(opts.effort) ? opts.effort : undefined;
    const cache = conn.cacheModels?.get(opts.model) ?? isClaudeModel(opts.model);
    const completion = await client.chat.completions.create({
      model: opts.model,
      messages: toChatMessages(opts.system, opts.messages, { cache }),
      ...(tools.length > 0 ? { tools } : {}),
      // OpenAI itself wants max_completion_tokens; most compatible servers know max_tokens.
      ...(openaiHost ? { max_completion_tokens: opts.maxTokens } : { max_tokens: opts.maxTokens }),
      ...(effort ? { reasoning_effort: effort } : {}),
    }, ctl?.signal ? { signal: ctl.signal } : undefined);

    const choice = completion.choices[0];
    if (!choice) throw new SaidError(said("model.no_choices"));
    const message = choice.message;
    const toolCalls: ModelTurn["toolCalls"] = [];
    for (const call of message.tool_calls ?? []) {
      if (call.type !== "function") continue;
      toolCalls.push({ id: call.id, name: unwire(call.function.name), args: parseArgs(call.function.arguments) });
    }
    const historyMessage = forHistory(message);
    const refusal = typeof message.refusal === "string" && message.refusal ? message.refusal : undefined;
    const stopReason = refusal ? "refusal" : (STOP_REASONS[choice.finish_reason] ?? choice.finish_reason ?? "end_turn");
    const usage = completion.usage;
    const prompt = usage?.prompt_tokens ?? 0;
    const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
    const written = cacheWrites(usage);
    return {
      stopReason: toolCalls.length > 0 && stopReason === "end_turn" ? "tool_use" : stopReason,
      text: message.content ?? "",
      toolCalls,
      content: [{ type: "openai_message", message: historyMessage }],
      // Some compatible servers send no usage: nothing is counted, and the cost is unknown rather than 0
      usage: {
        in: Math.max(0, prompt - cached - written),
        out: usage?.completion_tokens ?? 0,
        cacheRead: cached,
        cacheWrite: written,
        ...(usage ? {} : { missing: true as const }),
      },
      ...(refusal ? { stopDetails: { category: null, explanation: refusal } } : {}),
      ...(reportedCost(usage) !== undefined ? { reportedCostUsd: reportedCost(usage)! } : {}),
    };
  };
}
