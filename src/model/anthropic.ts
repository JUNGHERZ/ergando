// Model integration for the Anthropic Messages API via the official SDK.
// An integration (Anthropic directly or an Anthropic-compatible router such as
// Requesty) is built once; each call is one turn of the agent loop.
//
// Prompt caching (prefix rule: tools → system → messages):
// - Tools sorted by name, system prompt without varying parts (no time, no
//   per-run random value) — otherwise a single byte invalidates the whole cache.
// - One breakpoint at the end of the system prompt: tools and system are reused
//   across all runs of an agent.
// - One breakpoint on the last block of the history: each turn of a run reads
//   the turns before it from the cache. Explicit rather than automatic caching
//   (a top-level cache_control), because Requesty drops the top-level field and
//   Bedrock refuses it; on the direct API both do the same (measured through
//   Requesty on 2026-12-10, see docs/ARCHITECTURE.md).

import Anthropic from "@anthropic-ai/sdk";
import { reportedCost, type ModelCallControl, type ModelCaller, type ModelCallOptions, type ModelTurn } from "./types.js";
import { bareModelId, effortRank, modelSupport, type LiveCapabilities, type ModelSupport } from "./capabilities.js";

export interface AnthropicConnection {
  apiKey: string;
  /** Base URL without /v1/messages, e.g. https://router.eu.requesty.ai or https://api.anthropic.com */
  baseURL: string;
  /** Tests only: custom fetch, e.g. a fake server */
  fetch?: typeof fetch;
  /** Live capabilities from the Models API, if loaded (see catalog.ts) */
  capabilities?: (model: string) => LiveCapabilities | undefined;
}

/** Requesty expects `provider/model` and bearer auth — detected from the hostname. */
export function isRequesty(baseURL: string): boolean {
  try {
    return new URL(baseURL).hostname.endsWith("requesty.ai");
  } catch {
    return false;
  }
}

export function isAnthropicDirect(baseURL: string): boolean {
  try {
    return new URL(baseURL).hostname === "api.anthropic.com";
  } catch {
    return false;
  }
}

/**
 * Tool names containing a dot (`mail.forward`) are invalid on the wire
 * (^[a-zA-Z0-9_-]{1,128}$) — `mail__forward` is sent; the translation back is
 * only for dispatch. The history keeps the wire names.
 */
const wire = (n: string): string => n.replace(/\./g, "__");
const unwire = (n: string): string => n.replace(/__/g, ".");

const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/** Maximum number of retries when a connection drops in the middle of the stream. */
const STREAM_RETRIES = 2;

type Block = { type: string; [key: string]: unknown };

const BREAKPOINT = { type: "ephemeral" } as const;

/** Blocks that may carry a cache breakpoint (thinking blocks may not, nor an empty text). */
const CACHEABLE = new Set(["text", "image", "document", "search_result", "tool_use", "tool_result"]);

/**
 * The history with a cache breakpoint on its last block that may carry one, so
 * the next turn of the run reads everything up to here from the cache. The
 * run's own messages stay as they are (the log rebuilds them byte for byte):
 * only the last message and its marked block are copies.
 */
export function withHistoryBreakpoint(messages: ModelCallOptions["messages"]): Anthropic.MessageParam[] {
  const out = [...messages] as Anthropic.MessageParam[];
  const last = out.at(-1);
  if (!last) return out;
  if (typeof last.content === "string") {
    if (last.content) out[out.length - 1] = { ...last, content: [{ type: "text", text: last.content, cache_control: BREAKPOINT }] };
    return out;
  }
  const blocks = last.content as unknown as Block[];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (!block || !CACHEABLE.has(block.type)) continue;
    if (block.type === "text" && !(typeof block.text === "string" && block.text)) continue;
    const copy = [...blocks];
    copy[i] = { ...block, cache_control: BREAKPOINT };
    out[out.length - 1] = { ...last, content: copy } as unknown as Anthropic.MessageParam;
    break;
  }
  return out;
}

/**
 * Thinking and effort as the model takes them. On: adaptive with the display
 * (summarized unless the agent says otherwise). Off: whatever the model knows
 * for it (see capabilities.ts). Saving an agent refuses `off` for a model that
 * cannot stop thinking, but what a run gets can change after the save
 * (LLM_MODEL where neither agent nor trigger names a model, a provider's Models
 * API): then the call fails here, before the request, instead of silently
 * thinking. Unknown models get neither.
 */
export function thinkingParams(
  support: ModelSupport,
  opts: Pick<ModelCallOptions, "model" | "effort" | "thinking" | "display">,
): Record<string, unknown> {
  if (opts.thinking === "off" && support.thinkingOff === null) {
    throw new Error(
      `Modell "${bareModelId(opts.model)}" kann Thinking nicht abschalten (thinking: off); eine niedrigere Denkstufe (effort) lässt es weniger denken.`,
    );
  }
  let level = opts.effort && support.effortLevels.includes(opts.effort) ? opts.effort : undefined;
  // With thinking off some models take effort only up to a limit; a default from
  // the environment (LLM_EFFORT=xhigh) must not turn the request into a 400.
  if (opts.thinking === "off" && level && support.offMaxEffort && effortRank(level) > effortRank(support.offMaxEffort)) {
    level = support.offMaxEffort;
  }
  const effort = level ? { output_config: { effort: level } } : {};
  if (opts.thinking === "off") {
    if (support.thinkingOff === "disabled") return { thinking: { type: "disabled" }, ...effort };
    if (support.thinkingOff === "between_tools") return { thinking: { type: "between_tools" }, ...effort };
    if (support.thinkingOff === "omit") return effort;
  }
  if (!support.adaptiveThinking) return effort;
  return { thinking: { type: "adaptive", display: opts.display ?? "summarized" }, ...effort };
}

/** The SDK client for a connection (also used by catalog.ts for the Models API). */
export function anthropicClient(conn: AnthropicConnection): Anthropic {
  return new Anthropic({
    // In both cases the SDK sends the key as `Authorization: Bearer`: as authToken
    // for Requesty, as apiKey for the direct API. It takes exactly one credential
    // and then reads no other from the environment — a stray ANTHROPIC_API_KEY
    // cannot interfere.
    ...(isRequesty(conn.baseURL) ? { authToken: conn.apiKey } : { apiKey: conn.apiKey }),
    baseURL: conn.baseURL,
    ...(conn.fetch ? { fetch: conn.fetch } : {}),
  });
}

/**
 * The request of a turn as the Messages API takes it: the model on the wire (Requesty's `anthropic/` prefix), the
 * tools sorted by name under their wire names, both cache breakpoints, thinking and effort. The same for an
 * interactive call and a request in a batch, so the batch reads the same cache.
 */
export function messageParams(conn: Pick<AnthropicConnection, "baseURL" | "capabilities">, opts: ModelCallOptions): Anthropic.MessageCreateParamsNonStreaming {
  const support = modelSupport(opts.model, conn.capabilities?.(opts.model));
  const model = isRequesty(conn.baseURL) && !opts.model.includes("/") ? `anthropic/${opts.model}` : opts.model;
  const tools: Anthropic.Tool[] = [...opts.tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((t) => ({
      name: wire(t.name),
      description: t.description,
      input_schema: t.input_schema as Anthropic.Tool.InputSchema,
    }));
  return {
    model,
    max_tokens: opts.maxTokens,
    system: [{ type: "text", text: opts.system, cache_control: BREAKPOINT }],
    tools,
    messages: withHistoryBreakpoint(opts.messages),
    ...thinkingParams(support, opts),
  };
}

/** A message of the Messages API as the turn reads it */
export interface WireMessage {
  model: string;
  content: Block[];
  stop_reason: string | null;
  stop_details?: unknown;
  usage: Anthropic.Usage;
}

/**
 * A message as the turn of the agent loop: text, thinking, the tool calls under Ergando's names, the usage. With
 * the server-side fallback (`fallback`) another model may have answered: it is named, and its prices apply. A
 * batch's answer goes through here too, without a fallback (the Batches API takes none).
 */
export function turnOfMessage(message: WireMessage, requested: string, fallback: boolean): ModelTurn {
  // After a fallback mid-output the declined partial must neither act nor be echoed
  const content = afterFallback(message.content);
  let text = "";
  let thinking = "";
  const toolCalls: ModelTurn["toolCalls"] = [];
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") text += block.text;
    else if (block.type === "thinking" && typeof block.thinking === "string") thinking += block.thinking;
    else if (block.type === "tool_use") {
      toolCalls.push({
        id: String(block.id ?? ""),
        name: unwire(String(block.name ?? "")),
        args: (block.input ?? {}) as Record<string, unknown>,
      });
    }
  }
  const details = message.stop_details as { category?: string | null; explanation?: string | null } | null | undefined;
  // With the server-side fallback another model can answer, also on later turns
  // (sticky routing): the top-level `model` names it, and its prices apply.
  // A dated id (claude-…-20261201) is priced like its model
  const answered = fallback && message.model ? bareModelId(message.model).replace(/-\d{8}$/, "") : undefined;
  return {
    stopReason: message.stop_reason ?? "end_turn",
    text,
    ...(thinking ? { thinking } : {}),
    toolCalls,
    content,
    usage: {
      in: message.usage.input_tokens,
      out: message.usage.output_tokens,
      cacheRead: message.usage.cache_read_input_tokens ?? 0,
      cacheWrite: message.usage.cache_creation_input_tokens ?? 0,
    },
    ...(details ? { stopDetails: { category: details.category ?? null, explanation: details.explanation ?? null } } : {}),
    ...(answered && answered !== bareModelId(requested) ? { model: answered } : {}),
    // A router in front of the Messages API may report the cost itself
    ...(reportedCost(message.usage) !== undefined ? { reportedCostUsd: reportedCost(message.usage)! } : {}),
  };
}

export function createAnthropicCaller(conn: AnthropicConnection): ModelCaller {
  const direct = isAnthropicDirect(conn.baseURL);
  const client = anthropicClient(conn);

  return async (opts: ModelCallOptions, ctl?: ModelCallControl): Promise<ModelTurn> => {
    const support = modelSupport(opts.model, conn.capabilities?.(opts.model));
    // runs.cancel aborts a call under way
    const requestOptions = ctl?.signal ? { signal: ctl.signal } : undefined;
    const params: Anthropic.MessageStreamParams = messageParams(conn, opts);
    const useFallback = direct && support.serverFallback;

    let message: WireMessage;
    for (let attempt = 0; ; attempt++) {
      // Whether the response has begun: a failure after that broke the stream off
      const progress = { connected: false };
      const onConnect = (): void => {
        progress.connected = true;
      };
      try {
        const final = useFallback
          ? client.beta.messages
              .stream(
                {
                  ...(params as unknown as Anthropic.Beta.Messages.MessageCreateParamsStreaming),
                  betas: [FALLBACK_BETA],
                  fallbacks: "default",
                },
                requestOptions,
              )
              .on("connect", onConnect)
              .finalMessage()
          : client.messages.stream(params, requestOptions).on("connect", onConnect).finalMessage();
        message = (await final) as unknown as typeof message;
        break;
      } catch (err) {
        // The SDK retries a request that fails before its response begins (connection
        // errors, 408, 429, 5xx). Once the stream runs, it retries nothing: a stream that
        // breaks off is re-issued here, at most twice. An error event inside the stream
        // (overloaded_error, api_error …) is an API error without a status; like every
        // other API error it goes to the caller, where the router decides whether the
        // provider's fallback takes the turn.
        if (ctl?.signal?.aborted || !progress.connected || !brokeOff(err) || attempt >= STREAM_RETRIES) throw err;
      }
    }

    return turnOfMessage(message, opts.model, useFallback);
  };
}

/**
 * The content of a turn as it may act and go back into the history. After
 * Anthropic's server-side fallback took over mid-output, the blocks before the
 * final `fallback` block belong to the declined partial: its `thinking`,
 * `redacted_thinking` and `tool_use` blocks are left out (no tool runs from a
 * declined answer, and no tool_result is owed for it), as are server-tool calls
 * without their result and any other model-internal block; text, paired
 * server-tool blocks and the `fallback` block itself stay where they were
 * (the API validates the turn by the block's position).
 */
export function afterFallback(content: Block[]): Block[] {
  const boundary = content.map((b) => b.type).lastIndexOf("fallback");
  if (boundary < 0) return content;
  const before = content.slice(0, boundary);
  const results = new Set(before.filter((b) => b.type.endsWith("_tool_result")).map((b) => String(b.tool_use_id ?? "")));
  const calls = new Set(before.filter((b) => b.type === "server_tool_use").map((b) => String(b.id ?? "")));
  const kept = before.filter((b) => {
    if (b.type === "text" || b.type === "fallback") return true;
    if (b.type === "server_tool_use") return results.has(String(b.id ?? ""));
    if (b.type.endsWith("_tool_result")) return calls.has(String(b.tool_use_id ?? ""));
    return false;
  });
  return [...kept, ...content.slice(boundary)];
}

/**
 * A stream that broke off after its response began: a dropped connection
 * (APIConnectionError, e.g. "terminated") or an early end without a complete
 * message (an AnthropicError that is no API error). Not an error event of the API.
 */
function brokeOff(err: unknown): boolean {
  if (err instanceof Anthropic.APIConnectionError) return true;
  return err instanceof Anthropic.AnthropicError && !(err instanceof Anthropic.APIError);
}
