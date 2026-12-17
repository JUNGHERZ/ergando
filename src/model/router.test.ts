// Tests for the model router and the helpers it rests on: turnCost and
// sumCosts, parseCapabilities (Models API → live capabilities), thinkingParams
// (what goes onto the wire for thinking and effort), and the ModelRouter itself
// — resolution, model prefix, cost per turn (also for the model that answered
// after Anthropic's server-side fallback), fallback (also on errors inside a
// running stream), rebuilding on refresh, the overview without key values, and
// listModels. Every HTTP call goes to a fake fetch: OpenAI-compatible providers
// answer with plain JSON, Anthropic ones with SSE (Messages API) or a JSON page
// (Models API).

import { strict as assert } from "node:assert";
import test from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import type { Provider } from "../registry/schema.js";
import type { ProviderRecord } from "../registry/store.js";
import { thinkingParams } from "./anthropic.js";
import { modelSupport } from "./capabilities.js";
import { parseCapabilities } from "./catalog.js";
import { DEFAULT_PROVIDER, ModelRouter, scrubError, sumCosts, turnCost, type ResolvedModel, type Resolution } from "./router.js";
import type { ModelCallOptions } from "./types.js";
import { isSaid, said, SaidError, say, textOf } from "../i18n/said.js";

/** Floating-point sums: equal to the last few digits. */
function near(actual: number | null | undefined, expected: number, message?: string): void {
  assert.equal(typeof actual, "number", message);
  assert.ok(Math.abs((actual as number) - expected) < 1e-12, `${message ?? ""} ${String(actual)} ≈ ${expected}`);
}

// ---------- turnCost and sumCosts ----------

test("turnCost: ohne Preistabelle undefined", () => {
  assert.equal(turnCost({ in: 1000, out: 500 }, undefined), undefined);
});

test("turnCost: Dollar je Million Tokens für Eingabe, Ausgabe, Cache schreiben und lesen", () => {
  const usage = { in: 1000, out: 500, cacheRead: 2000, cacheWrite: 100 };
  const price = { input: 3, output: 15, cache_write: 3.75, cache_read: 0.3 };
  // 1000·3 + 500·15 + 100·3.75 + 2000·0.3 = 3000 + 7500 + 375 + 600 = 11 475 per million
  near(turnCost(usage, price), 0.011475);
  near(turnCost({ in: 2_000_000, out: 1_000_000 }, { input: 1.25, output: 10 }), 12.5);
  assert.equal(turnCost({ in: 0, out: 0, cacheRead: 0, cacheWrite: 0 }, { input: 3, output: 15 }), 0);
});

test("turnCost: null, sobald Tokens einer Art da sind, deren Preis fehlt", () => {
  const usage = { in: 1000, out: 500, cacheRead: 2000, cacheWrite: 100 };
  assert.equal(turnCost(usage, { input: 3, output: 15, cache_write: 3.75 }), null, "cache_read fehlt");
  assert.equal(turnCost(usage, { input: 3, output: 15, cache_read: 0.3 }), null, "cache_write fehlt");
  // A missing price does not matter while no tokens of that kind exist
  near(turnCost({ in: 1000, out: 500 }, { input: 3, output: 15 }), 0.0105);
  near(turnCost({ in: 1000, out: 500, cacheRead: 0, cacheWrite: 0 }, { input: 3, output: 15 }), 0.0105);
  near(turnCost({ in: 1000, out: 0, cacheRead: 4000 }, { input: 3, output: 15, cache_read: 0.3 }), 0.0042);
});

test("turnCost: ohne Verbrauchsangabe der Anbindung unbekannt (null) statt 0", () => {
  const missing = { in: 0, out: 0, cacheRead: 0, cacheWrite: 0, missing: true as const };
  assert.equal(turnCost(missing, { input: 3, output: 15 }), null);
  assert.equal(turnCost(missing, undefined), undefined, "ohne Preistabelle gibt es gar keine Kosten");
  // In the run's sum one unknown turn makes the whole cost unknown, not the sum of the others
  assert.equal(sumCosts([0.5, turnCost(missing, { input: 3, output: 15 })]), null);
});

test("sumCosts: Summe der Durchgänge, null für eine leere Liste und sobald einer unbekannt ist", () => {
  assert.equal(sumCosts([]), null);
  near(sumCosts([0.5, 0.25, 0]), 0.75);
  assert.equal(sumCosts([0]), 0);
  assert.equal(sumCosts([0.5, null, 0.25]), null);
  assert.equal(sumCosts([undefined, 0.5]), null);
  assert.equal(sumCosts([0.5, undefined]), null);
});

// ---------- parseCapabilities ----------

type Level = "low" | "medium" | "high" | "xhigh" | "max";

/** A complete capability tree as the Models API sends it; only thinking and effort vary. */
function caps(o: {
  thinking: boolean;
  adaptive?: boolean;
  disabled?: boolean;
  betweenTools?: boolean;
  effort?: boolean;
  levels?: Level[];
  /** The API sends xhigh as null for models that do not know the level */
  xhighNull?: boolean;
}): Anthropic.Models.ModelCapabilities {
  const s = (supported: boolean | undefined) => ({ supported: supported === true });
  const has = (level: Level) => s(o.levels?.includes(level));
  return {
    batch: s(true),
    citations: s(true),
    code_execution: s(false),
    context_management: { supported: false, clear_thinking_20251015: null, clear_tool_uses_20250919: null, compact_20260112: null },
    effort: {
      supported: o.effort === true,
      low: has("low"),
      medium: has("medium"),
      high: has("high"),
      xhigh: o.xhighNull ? null : has("xhigh"),
      max: has("max"),
    },
    image_input: s(true),
    pdf_input: s(true),
    server_tools: { supported: false, code_execution: s(false), web_search: s(false) },
    structured_outputs: s(true),
    thinking: {
      supported: o.thinking,
      types: { adaptive: s(o.adaptive), between_tools: s(o.betweenTools), disabled: s(o.disabled), enabled: s(false) },
    },
  };
}

const ALL_LEVELS: Level[] = ["low", "medium", "high", "xhigh", "max"];

test("parseCapabilities: ohne Fähigkeitsbaum undefined", () => {
  assert.equal(parseCapabilities(null), undefined);
  assert.equal(parseCapabilities(undefined), undefined);
});

test("parseCapabilities: adaptives Thinking, Effort-Stufen in fester Reihenfolge, disabled vor between_tools", () => {
  assert.deepEqual(
    parseCapabilities(caps({ thinking: true, adaptive: true, disabled: true, betweenTools: true, effort: true, levels: ALL_LEVELS })),
    { adaptiveThinking: true, effortLevels: ["low", "medium", "high", "xhigh", "max"], thinkingOff: "disabled" },
  );
  assert.deepEqual(
    parseCapabilities(caps({ thinking: true, adaptive: true, betweenTools: true, effort: true, levels: ["max", "high", "low"], xhighNull: true })),
    { adaptiveThinking: true, effortLevels: ["low", "high", "max"], thinkingOff: "between_tools" },
  );
});

test("parseCapabilities: kann Thinking nicht abschalten → null", () => {
  assert.deepEqual(parseCapabilities(caps({ thinking: true, adaptive: true, effort: true, levels: ALL_LEVELS })), {
    adaptiveThinking: true,
    effortLevels: ALL_LEVELS,
    thinkingOff: null,
  });
});

test("parseCapabilities: ohne Thinking → omit und kein adaptives Thinking; Effort nur mit effort.supported", () => {
  // `disabled` is true on models without thinking (see the SDK docs); it must not win over "omit"
  assert.deepEqual(parseCapabilities(caps({ thinking: false, adaptive: true, disabled: true, effort: false, levels: ALL_LEVELS })), {
    adaptiveThinking: false,
    effortLevels: [],
    thinkingOff: "omit",
  });
  // Thinking without the adaptive type (extended thinking only)
  assert.deepEqual(parseCapabilities(caps({ thinking: true, adaptive: false, disabled: true, effort: true, levels: ["high"] })), {
    adaptiveThinking: false,
    effortLevels: ["high"],
    thinkingOff: "disabled",
  });
});

// ---------- thinkingParams ----------

type ThinkingOptions = Pick<ModelCallOptions, "effort" | "thinking" | "display">;

/** What goes onto the wire for thinking and effort when `model` (as the table knows it) is called with `opts`. */
function wireFor(model: string, opts: ThinkingOptions = {}): Record<string, unknown> {
  return thinkingParams(modelSupport(model), { model, ...opts });
}

test("thinkingParams: adaptiv mit display summarized als Standard, Effort dazu", () => {
  assert.deepEqual(wireFor("claude-opus-5-5", { effort: "high" }), {
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: "high" },
  });
  assert.deepEqual(wireFor("claude-opus-5-5", { thinking: "adaptive" }), {
    thinking: { type: "adaptive", display: "summarized" },
  });
});

test("thinkingParams: display omitted wird durchgereicht", () => {
  assert.deepEqual(wireFor("claude-sonnet-5-5", { thinking: "adaptive", display: "omitted", effort: "low" }), {
    thinking: { type: "adaptive", display: "omitted" },
    output_config: { effort: "low" },
  });
});

test("thinkingParams: aus — disabled bei Opus 5, between_tools bei Sonnet 5.5, kein thinking-Feld bei Opus 4.8", () => {
  assert.deepEqual(wireFor("claude-opus-5", { thinking: "off", effort: "high" }), {
    thinking: { type: "disabled" },
    output_config: { effort: "high" },
  });
  assert.deepEqual(wireFor("claude-opus-5", { thinking: "off" }), { thinking: { type: "disabled" } });
  assert.deepEqual(wireFor("claude-sonnet-5-5", { thinking: "off", effort: "medium" }), {
    thinking: { type: "between_tools" },
    output_config: { effort: "medium" },
  });
  const opus48 = wireFor("claude-opus-4-8", { thinking: "off", effort: "xhigh" });
  assert.deepEqual(opus48, { output_config: { effort: "xhigh" } });
  assert.equal("thinking" in opus48, false);
  assert.deepEqual(wireFor("claude-opus-4-8", { thinking: "off" }), {});
});

test("thinkingParams: aus mit xhigh und max — Opus 5 geht auf high zurück, Sonnet 5 behält die Stufe", () => {
  for (const effort of ["xhigh", "max"] as const) {
    // Opus 5 takes disabled thinking only up to high: a default above it is lowered instead of a 400
    assert.deepEqual(wireFor("claude-opus-5", { thinking: "off", effort }), {
      thinking: { type: "disabled" },
      output_config: { effort: "high" },
    });
    // Sonnet 5 has the request surface of Opus 4.7/4.8: disabled at every effort level
    assert.deepEqual(wireFor("claude-sonnet-5", { thinking: "off", effort }), {
      thinking: { type: "disabled" },
      output_config: { effort },
    });
  }
});

test("thinkingParams: aus bei einem Modell, das nicht abschalten kann, ist ein Fehler vor der Anfrage", () => {
  // Saving refuses this; when the model changes after the save (LLM_MODEL), the call must not silently keep thinking
  assert.throws(() => wireFor("claude-opus-5-5", { thinking: "off", effort: "low" }), /^Error: Modell "claude-opus-5-5" kann Thinking nicht abschalten/);
  // The message names the model without the provider prefix of the wire name
  assert.throws(
    () => thinkingParams(modelSupport("anthropic/claude-fable-5-2"), { model: "anthropic/claude-fable-5-2", thinking: "off" }),
    /Modell "claude-fable-5-2" kann Thinking nicht abschalten/,
  );
  // A provider's Models API can say so for a model the table lets turn off
  const live = modelSupport("claude-opus-5", { thinkingOff: null });
  assert.throws(() => thinkingParams(live, { model: "claude-opus-5", thinking: "off" }), /Modell "claude-opus-5" kann Thinking nicht abschalten/);
  // Thinking on stays fine for these models
  assert.deepEqual(wireFor("claude-opus-5-5", { effort: "low" }), {
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: "low" },
  });
});

test("thinkingParams: ein unbekanntes Modell bekommt weder thinking noch effort", () => {
  const options: ThinkingOptions[] = [
    { effort: "high" },
    { thinking: "off", effort: "low" },
    { thinking: "adaptive", display: "omitted", effort: "max" },
    {},
  ];
  for (const opts of options) {
    assert.deepEqual(wireFor("gpt-5.2", opts), {}, JSON.stringify(opts));
    assert.deepEqual(wireFor("claude-sonnet-4-5", opts), {}, `claude-sonnet-4-5 ${JSON.stringify(opts)}`);
  }
});

test("thinkingParams: Effort fällt weg, wenn das Modell die Stufe nicht kennt", () => {
  // Opus 4.6 knows no xhigh, Haiku 4.5 no effort at all
  assert.deepEqual(wireFor("claude-opus-4-6", { effort: "xhigh" }), {
    thinking: { type: "adaptive", display: "summarized" },
  });
  assert.deepEqual(wireFor("claude-opus-4-6", { effort: "max" }), {
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: "max" },
  });
  assert.deepEqual(wireFor("claude-haiku-4-5", { effort: "low" }), {});
  // Live capabilities win over the table
  const live = modelSupport("claude-opus-5-5", { effortLevels: ["low", "high"] });
  assert.deepEqual(thinkingParams(live, { model: "claude-opus-5-5", effort: "medium" }), {
    thinking: { type: "adaptive", display: "summarized" },
  });
});

// ---------- ModelRouter: fake network and registry ----------

interface Captured {
  method: string;
  url: URL;
  headers: Headers;
  body: Record<string, unknown> | undefined;
}

type Handler = (req: Captured) => Response;

/** Fake network: one handler per host; every request is recorded. A host without a handler cannot be reached. */
function fakeNet(hosts: Record<string, Handler>): { fetch: typeof fetch; requests: Captured[]; at: (host: string) => Captured[] } {
  const requests: Captured[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const raw = init?.body;
    const req: Captured = {
      method: init?.method ?? "GET",
      url,
      headers: new Headers(init?.headers),
      body: typeof raw === "string" ? (JSON.parse(raw) as Record<string, unknown>) : undefined,
    };
    requests.push(req);
    const handler = hosts[url.host];
    if (!handler) throw new TypeError(`fetch failed: ${url.host} ist nicht erreichbar`);
    return handler(req);
  }) as typeof fetch;
  return { fetch: fetchImpl, requests, at: (host) => requests.filter((r) => r.url.host === host) };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** OpenAI-compatible server: every chat completion answers with this text and usage (null: none). */
function chat(text: string, usage: Record<string, unknown> | null = { prompt_tokens: 100, completion_tokens: 20 }): Handler {
  return (req) =>
    json(200, {
      id: "chatcmpl-test",
      object: "chat.completion",
      created: 1_765_000_000,
      model: String(req.body?.model ?? ""),
      choices: [{ index: 0, message: { role: "assistant", content: text, refusal: null }, finish_reason: "stop", logprobs: null }],
      ...(usage ? { usage } : {}),
    });
}

/** A server that fails with this status; `retry-after-ms: 0` lets the SDK retry at once. */
function failing(status: number): Handler {
  return () => json(status, { error: { message: `Fehler ${status}`, type: "server_error" } }, { "retry-after-ms": "0" });
}

/** Anthropic Messages API: one text block as SSE. */
function sseText(text: string): Handler {
  return (req) => {
    const events: Array<{ type: string } & Record<string, unknown>> = [
      {
        type: "message_start",
        message: {
          id: "msg_test",
          type: "message",
          role: "assistant",
          model: String(req.body?.model ?? ""),
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: "message_stop" },
    ];
    return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };
}

type SseEvent = { type: string } & Record<string, unknown>;

function sse(e: SseEvent): string {
  return `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
}

const SSE_HEADERS = { "content-type": "text/event-stream" };

/** The first event of a stream; `model` is the model that answers. */
function messageStart(model: string, inputTokens = 10): SseEvent {
  return {
    type: "message_start",
    message: {
      id: "msg_test",
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    },
  };
}

/**
 * Anthropic Messages API as SSE with the stop reason and usage of choice. With
 * `servedBy` another model answers through the server-side fallback: the
 * stream opens with that model, and a `fallback` block marks the switch unless
 * the turn is `sticky` (served by the fallback model from the start).
 */
function sseReply(o: { text?: string; stopReason?: string; usage?: { in: number; out: number }; servedBy?: string; sticky?: boolean }): Handler {
  return (req) => {
    const requested = String(req.body?.model ?? "");
    const u = o.usage ?? { in: 10, out: 5 };
    const events: SseEvent[] = [messageStart(o.servedBy ?? requested, u.in)];
    let index = 0;
    if (o.servedBy && !o.sticky) {
      const block = { type: "fallback", from: { model: requested }, to: { model: o.servedBy } };
      events.push({ type: "content_block_start", index, content_block: block }, { type: "content_block_stop", index });
      index++;
    }
    if (o.text !== undefined) {
      events.push(
        { type: "content_block_start", index, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index, delta: { type: "text_delta", text: o.text } },
        { type: "content_block_stop", index },
      );
    }
    const iterations = o.servedBy
      ? [
          ...(o.sticky ? [] : [{ type: "message", model: requested, input_tokens: u.in, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }]),
          { type: "fallback_message", model: o.servedBy, input_tokens: u.in, output_tokens: u.out, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        ]
      : undefined;
    events.push(
      {
        type: "message_delta",
        delta: { stop_reason: o.stopReason ?? "end_turn", stop_sequence: null },
        usage: { output_tokens: u.out, ...(iterations ? { iterations } : {}) },
      },
      { type: "message_stop" },
    );
    return new Response(events.map(sse).join(""), { status: 200, headers: SSE_HEADERS });
  };
}

/** HTTP 200, the stream begins, then an error event: how the API fails once the stream runs (e.g. overloaded). */
function sseError(type: string): Handler {
  return (req) => {
    const error = { type: "error", error: { type, message: `Fehler-Event ${type}` } };
    return new Response(sse(messageStart(String(req.body?.model ?? ""))) + sse(error), { status: 200, headers: SSE_HEADERS });
  };
}

/**
 * HTTP 200, the stream begins and breaks off: the connection drops (Node's
 * fetch reports "terminated") or the body just ends before message_stop.
 */
function sseBroken(how: "dropped" | "ended"): Handler {
  return (req) => {
    const chunks = [new TextEncoder().encode(sse(messageStart(String(req.body?.model ?? ""))))];
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks.shift();
        if (next) controller.enqueue(next);
        else if (how === "dropped") controller.error(new TypeError("terminated"));
        else controller.close();
      },
    });
    return new Response(body, { status: 200, headers: SSE_HEADERS });
  };
}

function record(spec: Provider): ProviderRecord {
  return { name: spec.name, spec, created_at: "2026-12-08T09:00:00.000Z", updated_at: "2026-12-08T09:00:00.000Z" };
}

const DEFAULT_BASE_URL = "https://api.anthropic.com";

function makeRouter(
  specs: () => Provider[],
  net: { fetch: typeof fetch },
  opts: { apiKey?: string; environment?: NodeJS.ProcessEnv; log?: (line: string) => void } = {},
): ModelRouter {
  return new ModelRouter({
    registry: { listProviders: async () => specs().map(record) },
    env: { apiKey: opts.apiKey ?? "", baseUrl: DEFAULT_BASE_URL },
    fetch: net.fetch,
    // Never the real environment: a key there must not decide a test
    environment: opts.environment ?? {},
    ...(opts.log ? { log: opts.log } : {}),
  });
}

function ready(res: Resolution): ResolvedModel {
  assert.ok(res, "eine Anbindung");
  if ("error" in res) assert.fail(`Anbindung nicht bereit: ${say("de", res.error)}`);
  return res;
}

function errorOf(res: Resolution): string {
  assert.ok(res && "error" in res, `ein Fehler statt ${JSON.stringify(res)}`);
  return say("de", res.error);
}

function callOptions(model: string, extra: Partial<ModelCallOptions> = {}): ModelCallOptions {
  return { model, system: "SYSTEM", tools: [], messages: [{ role: "user", content: "Hallo" }], maxTokens: 1024, ...extra };
}

// ---------- ModelRouter ----------

test("Router: resolve() ohne Standard-Schlüssel und ohne provider ergibt null", async () => {
  const net = fakeNet({});
  const router = makeRouter(() => [], net);
  await router.refresh();

  assert.equal(router.resolve(undefined, "claude-opus-5-5"), null);
  assert.equal(router.resolve({ name: "claude-sonnet-5", effort: "low" }, "claude-opus-5-5"), null);
  assert.equal(net.requests.length, 0);
});

test("Router: mit Standard-Schlüssel antwortet die Anbindung aus der Umgebung, ohne Preis", async () => {
  const net = fakeNet({ "api.anthropic.com": sseText("Hallo zurück") });
  const router = makeRouter(() => [], net, { apiKey: "k-standard" });
  await router.refresh();

  const res = ready(router.resolve({ effort: "low" }, "claude-sonnet-5"));
  assert.equal(res.provider, DEFAULT_PROVIDER);
  assert.equal(res.kind, "anthropic");
  assert.equal(res.model, "claude-sonnet-5", "ohne Namen das Standardmodell");
  const turn = await res.call(callOptions(res.model, { effort: "low" }));

  assert.equal(turn.text, "Hallo zurück");
  assert.equal(turn.provider, DEFAULT_PROVIDER);
  assert.equal("costUsd" in turn, false, "die Standard-Anbindung hat keine Preistabelle");
  const req = net.at("api.anthropic.com")[0];
  assert.equal(req?.url.pathname, "/v1/messages");
  assert.equal(req?.headers.get("authorization"), "Bearer k-standard");
  assert.equal(req?.body?.model, "claude-sonnet-5");
});

test("Router: resolve() meldet unbekannte Anbindungen und fehlende Schlüssel als Fehler", async () => {
  const specs: Provider[] = [
    { name: "openai", kind: "openai", base_url: "https://api.openai.com/v1", api_key: "${env:OPENAI_TEST_KEY}" },
    { name: "anthropic-ohne-key", kind: "anthropic", base_url: "https://api.anthropic.com" },
    { name: "anthropic-env", kind: "anthropic", base_url: "https://api.anthropic.com", api_key: "${env:ANTHROPIC_TEST_KEY}" },
    { name: "ollama", kind: "openai", base_url: "http://localhost:11434/v1" },
  ];
  const net = fakeNet({});
  const router = makeRouter(() => specs, net, { apiKey: "k-standard", environment: { ANTHROPIC_TEST_KEY: "" } });
  await router.refresh();

  assert.match(errorOf(router.resolve({ provider: "gibt-es-nicht", name: "x" }, "claude-opus-5-5")), /„gibt-es-nicht“ gibt es nicht/);
  assert.match(errorOf(router.resolve({ provider: "openai", name: "gpt-5.2" }, "claude-opus-5-5")), /OPENAI_TEST_KEY/);
  assert.match(errorOf(router.resolve({ provider: "anthropic-ohne-key", name: "claude-opus-5-5" }, "d")), /kein api_key/);
  assert.match(errorOf(router.resolve({ provider: "anthropic-env", name: "claude-opus-5-5" }, "d")), /ANTHROPIC_TEST_KEY/, "leer gilt als fehlend");
  // A local OpenAI-compatible endpoint works without a key
  const ollama = ready(router.resolve({ provider: "ollama", name: "llama3.3" }, "d"));
  assert.equal(ollama.kind, "openai");
  assert.equal(ollama.provider, "ollama");
  assert.equal(net.requests.length, 0, "resolve() ruft nichts auf");
});

test("Router: model_prefix geht auf den Draht, resolved.model bleibt ohne Präfix", async () => {
  const specs: Provider[] = [
    {
      name: "openrouter",
      kind: "openai",
      base_url: "https://openrouter.ai/api/v1",
      api_key: "${env:OPENROUTER_TEST_KEY}",
      model_prefix: "openrouter/",
      models: { x: { effort: ["low", "high"] } },
    },
  ];
  const net = fakeNet({ "openrouter.ai": chat("ok") });
  const router = makeRouter(() => specs, net, { environment: { OPENROUTER_TEST_KEY: "sk-or-test" } });
  await router.refresh();

  const res = ready(router.resolve({ provider: "openrouter", name: "x" }, "claude-opus-5-5"));
  assert.equal(res.model, "x");
  assert.equal(res.kind, "openai");
  await res.call(callOptions(res.model, { effort: "high" }));
  await res.call(callOptions(res.model, { effort: "medium" }));
  // Already prefixed in the agent: not twice
  const prefixed = ready(router.resolve({ provider: "openrouter", name: "openrouter/x" }, "d"));
  await prefixed.call(callOptions(prefixed.model, { effort: "low" }));

  const reqs = net.at("openrouter.ai");
  assert.deepEqual(
    reqs.map((r) => r.body?.model),
    ["openrouter/x", "openrouter/x", "openrouter/x"],
  );
  assert.deepEqual(
    reqs.map((r) => r.body?.reasoning_effort),
    ["high", undefined, "low"],
    "reasoning_effort für die deklarierten Stufen, unter dem Wire-Namen",
  );
  assert.equal(reqs[0]?.url.pathname, "/api/v1/chat/completions");
  assert.equal(reqs[0]?.headers.get("authorization"), "Bearer sk-or-test");
  assert.equal(reqs[0]?.body?.max_tokens, 1024, "kompatibler Host: max_tokens");
});

test("Router: der Durchgang trägt provider und costUsd aus prices[model]", async () => {
  const specs: Provider[] = [
    {
      name: "acme",
      kind: "openai",
      base_url: "https://llm.acme.example/v1",
      model_prefix: "acme/",
      prices: { x: { input: 2, output: 8, cache_read: 0.5 }, "ohne-cache-preis": { input: 2, output: 8 } },
    },
  ];
  const usage = { prompt_tokens: 1500, completion_tokens: 300, total_tokens: 1800, prompt_tokens_details: { cached_tokens: 500 } };
  const net = fakeNet({ "llm.acme.example": chat("ok", usage) });
  const router = makeRouter(() => specs, net);
  await router.refresh();
  const ask = async (name: string) => {
    const res = ready(router.resolve({ provider: "acme", name }, "d"));
    return res.call(callOptions(res.model));
  };

  const priced = await ask("x");
  assert.equal(priced.provider, "acme");
  assert.deepEqual(priced.usage, { in: 1000, out: 300, cacheRead: 500, cacheWrite: 0 });
  // 1000·2 + 300·8 + 500·0.5 = 2000 + 2400 + 250 per million; the price is keyed without the prefix
  near(priced.costUsd, 0.00465);
  assert.equal(net.at("llm.acme.example")[0]?.body?.model, "acme/x");

  const unpriced = await ask("y");
  assert.equal(unpriced.provider, "acme");
  assert.equal("costUsd" in unpriced, false, "kein Preis für das Modell: keine Kosten");

  const partial = await ask("ohne-cache-preis");
  assert.equal(partial.costUsd, null, "Cache-Tokens ohne cache_read-Preis: unbekannt");
});

test("Router: nennt die Anbindung die Kosten selbst (usage.cost), gelten sie vor der Preistabelle", async () => {
  const specs: Provider[] = [
    { name: "acme", kind: "openai", base_url: "https://llm.acme.example/v1", prices: { x: { input: 2, output: 8 } } },
  ];
  const net = fakeNet({ "llm.acme.example": chat("ok", { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, cost: 0.0123 }) });
  const router = makeRouter(() => specs, net);
  await router.refresh();
  const res = ready(router.resolve({ provider: "acme", name: "x" }, "d"));
  const turn = await res.call(callOptions(res.model));
  assert.equal(turn.costUsd, 0.0123, "die Angabe der Anbindung, nicht 1000·2 + 100·8 je Million");
});

test("Router: ohne usage der Anbindung sind die Kosten des Durchgangs unbekannt (null), nicht 0", async () => {
  const specs: Provider[] = [
    { name: "acme", kind: "openai", base_url: "https://llm.acme.example/v1", prices: { x: { input: 2, output: 8 } } },
  ];
  const net = fakeNet({ "llm.acme.example": chat("ok", null) });
  const router = makeRouter(() => specs, net);
  await router.refresh();
  const res = ready(router.resolve({ provider: "acme", name: "x" }, "d"));

  const turn = await res.call(callOptions(res.model));

  assert.equal(turn.provider, "acme");
  assert.equal(turn.model, "x");
  assert.deepEqual(turn.usage, { in: 0, out: 0, cacheRead: 0, cacheWrite: 0, missing: true });
  assert.equal(turn.costUsd, null);
});

/** Two OpenAI-compatible providers: `primaer` falls back to `ersatz` (own prefix, own prices). */
function fallbackPair(): Provider[] {
  return [
    {
      name: "primaer",
      kind: "openai",
      base_url: "https://primary.example/v1",
      fallback: "ersatz",
      prices: { x: { input: 1, output: 1 } },
    },
    {
      name: "ersatz",
      kind: "openai",
      base_url: "https://backup.example/v1",
      model_prefix: "b/",
      prices: { x: { input: 10, output: 20 } },
    },
  ];
}

test("Router: Fallback bei 408, 429, 500 und 529 — die Ersatz-Anbindung antwortet mit ihrem Namen und ihren Preisen", async () => {
  for (const status of [408, 429, 500, 529]) {
    const net = fakeNet({
      "primary.example": failing(status),
      "backup.example": chat("Ersatz", { prompt_tokens: 1000, completion_tokens: 100 }),
    });
    const lines: string[] = [];
    const router = makeRouter(fallbackPair, net, { log: (line) => lines.push(line) });
    await router.refresh();
    const res = ready(router.resolve({ provider: "primaer", name: "x" }, "d"));

    const turn = await res.call(callOptions(res.model));

    assert.equal(res.provider, "primaer");
    assert.equal(turn.provider, "ersatz", `${status}: die Ersatz-Anbindung hat geantwortet`);
    assert.equal(turn.text, "Ersatz");
    // 1000·10 + 100·20 per million, the fallback's prices
    near(turn.costUsd, 0.012, `${status}: Preise der Ersatz-Anbindung`);
    assert.equal(net.at("primary.example").length, 3, `${status}: erst nach den zwei Wiederholungen des SDK`);
    assert.equal(net.at("backup.example").length, 1);
    assert.equal(net.at("backup.example")[0]?.body?.model, "b/x", "Präfix der Ersatz-Anbindung");
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? "", /"primaer".*"ersatz"/);
  }
});

test("Router: Fallback auch bei einem Verbindungsfehler", async () => {
  // primary.example has no handler: fetch throws like an unreachable host
  const net = fakeNet({ "backup.example": chat("Ersatz") });
  const router = makeRouter(fallbackPair, net);
  await router.refresh();
  const res = ready(router.resolve({ provider: "primaer", name: "x" }, "d"));

  const turn = await res.call(callOptions(res.model));

  assert.equal(turn.provider, "ersatz");
  assert.equal(net.at("primary.example").length, 3, "erst nach den zwei Wiederholungen des SDK");
  assert.equal(net.at("backup.example").length, 1);
});

test(
  "Router: eine Ersatz-Anbindung anderer Art springt nicht ein",
  async () => {
    const specs: Provider[] = [
      { name: "primaer", kind: "openai", base_url: "https://primary.example/v1", fallback: "ersatz" },
      // Was openai when "primaer" was saved; saved again later as anthropic, which the registry accepts
      { name: "ersatz", kind: "anthropic", base_url: "https://api.anthropic.com", api_key: "${env:ANTHROPIC_TEST_KEY}" },
    ];
    const net = fakeNet({ "primary.example": failing(500), "api.anthropic.com": sseText("Ersatz") });
    const router = makeRouter(() => specs, net, { environment: { ANTHROPIC_TEST_KEY: "sk-ant-test" } });
    await router.refresh();
    const res = ready(router.resolve({ provider: "primaer", name: "x" }, "d"));

    await assert.rejects(res.call(callOptions(res.model)), (err: unknown) => {
      assert.equal((err as { status?: unknown }).status, 500);
      return true;
    });
    assert.equal(net.at("api.anthropic.com").length, 0, "der Verlauf eines Laufs passt nur zur selben API");
  },
);

test("Router: Fehler in der Anfrage selbst (400, 401, 404) gehen ohne Fallback durch", async () => {
  for (const status of [400, 401, 404]) {
    const net = fakeNet({ "primary.example": failing(status), "backup.example": chat("Ersatz") });
    const router = makeRouter(fallbackPair, net);
    await router.refresh();
    const res = ready(router.resolve({ provider: "primaer", name: "x" }, "d"));

    await assert.rejects(res.call(callOptions(res.model)), (err: unknown) => {
      assert.equal((err as { status?: unknown }).status, status);
      return true;
    });
    assert.equal(net.at("primary.example").length, 1, `${status}: keine Wiederholung`);
    assert.equal(net.at("backup.example").length, 0, `${status}: kein Fallback`);
  }
});

test("Router: ist die Ersatz-Anbindung nicht bereit, bleibt der ursprüngliche Fehler", async () => {
  const specs = fallbackPair().map((p) => (p.name === "ersatz" ? { ...p, api_key: "${env:BACKUP_TEST_KEY}" } : p));
  const net = fakeNet({ "primary.example": failing(503), "backup.example": chat("Ersatz") });
  const router = makeRouter(() => specs, net);
  await router.refresh();
  const res = ready(router.resolve({ provider: "primaer", name: "x" }, "d"));

  await assert.rejects(res.call(callOptions(res.model)), (err: unknown) => {
    assert.equal((err as { status?: unknown }).status, 503);
    return true;
  });
  assert.equal(net.at("backup.example").length, 0);
});

// Anthropic providers stream every turn: errors can also arrive after HTTP 200

const ANTHROPIC_KEYS: NodeJS.ProcessEnv = { PRIMARY_TEST_KEY: "sk-primaer", BACKUP_TEST_KEY: "sk-ersatz" };

/** Two Anthropic-compatible providers: `primaer` falls back to `ersatz`, which speaks the Messages API or, for the kind rule, another API. */
function anthropicPair(fallbackKind: "anthropic" | "openai" = "anthropic"): Provider[] {
  return [
    { name: "primaer", kind: "anthropic", base_url: "https://primary.example", api_key: "${env:PRIMARY_TEST_KEY}", fallback: "ersatz" },
    fallbackKind === "anthropic"
      ? { name: "ersatz", kind: "anthropic", base_url: "https://backup.example", api_key: "${env:BACKUP_TEST_KEY}" }
      : { name: "ersatz", kind: "openai", base_url: "https://backup.example/v1" },
  ];
}

async function anthropicRouter(
  net: { fetch: typeof fetch },
  opts: { fallbackKind?: "anthropic" | "openai"; log?: (line: string) => void } = {},
): Promise<ResolvedModel> {
  const router = makeRouter(() => anthropicPair(opts.fallbackKind), net, {
    environment: ANTHROPIC_KEYS,
    ...(opts.log ? { log: opts.log } : {}),
  });
  await router.refresh();
  return ready(router.resolve({ provider: "primaer", name: "claude-opus-5-5" }, "d"));
}

test("Router: Fallback bei einem Fehler-Event mitten im Stream — overloaded, api, rate_limit und timeout", async () => {
  for (const type of ["overloaded_error", "api_error", "rate_limit_error", "timeout_error"]) {
    const net = fakeNet({ "primary.example": sseError(type), "backup.example": sseText("Ersatz") });
    const lines: string[] = [];
    const res = await anthropicRouter(net, { log: (line) => lines.push(line) });

    const turn = await res.call(callOptions(res.model));

    assert.equal(turn.provider, "ersatz", `${type}: die Ersatz-Anbindung hat geantwortet`);
    assert.equal(turn.text, "Ersatz", type);
    assert.equal(net.at("primary.example").length, 1, `${type}: weder SDK noch Stream-Schleife wiederholen ein Fehler-Event`);
    assert.equal(net.at("backup.example").length, 1, type);
    assert.equal(net.at("backup.example")[0]?.headers.get("authorization"), "Bearer sk-ersatz", type);
    assert.equal(lines.length, 1, type);
    assert.match(lines[0] ?? "", new RegExp(`"primaer" fehlgeschlagen \\(.*${type}.*\\), weiter über "ersatz"$`));
  }

  // Still only within the same API: the run's history would not fit the other one
  const net = fakeNet({ "primary.example": sseError("overloaded_error"), "backup.example": chat("Ersatz") });
  const res = await anthropicRouter(net, { fallbackKind: "openai" });
  await assert.rejects(res.call(callOptions(res.model)), (err: unknown) => {
    assert.equal((err as { type?: unknown }).type, "overloaded_error");
    return true;
  });
  assert.equal(net.at("backup.example").length, 0);
});

test("Router: Fallback, wenn der Stream abbricht — nach zwei neuen Anläufen bei der eigenen Anbindung", async () => {
  for (const how of ["dropped", "ended"] as const) {
    const net = fakeNet({ "primary.example": sseBroken(how), "backup.example": sseText("Ersatz") });
    const res = await anthropicRouter(net);

    const turn = await res.call(callOptions(res.model));

    assert.equal(turn.provider, "ersatz", `${how}: die Ersatz-Anbindung hat geantwortet`);
    assert.equal(turn.text, "Ersatz", how);
    assert.equal(net.at("primary.example").length, 3, `${how}: der Durchgang wird zweimal neu gestellt`);
    assert.equal(net.at("backup.example").length, 1, how);
  }
});

test("Router: bei Anthropic bleiben Fehler in der Anfrage ohne Fallback — als Status und als Fehler-Event; eine Ablehnung ist eine Antwort", async () => {
  for (const status of [400, 401, 403, 404, 413]) {
    const net = fakeNet({ "primary.example": failing(status), "backup.example": sseText("Ersatz") });
    const res = await anthropicRouter(net);
    await assert.rejects(res.call(callOptions(res.model)), (err: unknown) => {
      assert.equal((err as { status?: unknown }).status, status);
      return true;
    });
    assert.equal(net.at("primary.example").length, 1, `${status}: keine Wiederholung`);
    assert.equal(net.at("backup.example").length, 0, `${status}: kein Fallback`);
  }

  for (const type of ["invalid_request_error", "authentication_error", "permission_error", "not_found_error", "request_too_large", "billing_error"]) {
    const net = fakeNet({ "primary.example": sseError(type), "backup.example": sseText("Ersatz") });
    const res = await anthropicRouter(net);
    await assert.rejects(res.call(callOptions(res.model)), (err: unknown) => {
      assert.equal((err as { type?: unknown }).type, type);
      return true;
    });
    assert.equal(net.at("primary.example").length, 1, `${type}: kein neuer Anlauf`);
    assert.equal(net.at("backup.example").length, 0, `${type}: kein Fallback`);
  }

  const net = fakeNet({ "primary.example": sseReply({ stopReason: "refusal" }), "backup.example": sseText("Ersatz") });
  const res = await anthropicRouter(net);
  const turn = await res.call(callOptions(res.model));
  assert.equal(turn.stopReason, "refusal");
  assert.equal(turn.provider, "primaer");
  assert.equal(net.at("backup.example").length, 0, "eine Ablehnung geht an den Lauf, nicht an die Ersatz-Anbindung");
});

test("Router: nach Anthropics Server-Fallback trägt der Durchgang das Modell, das geantwortet hat, und dessen Preis", async () => {
  const specs: Provider[] = [
    {
      name: "anthropic",
      kind: "anthropic",
      base_url: "https://api.anthropic.com",
      api_key: "${env:ANTHROPIC_TEST_KEY}",
      prices: { "claude-opus-5-5": { input: 4, output: 20 }, "claude-opus-4-8": { input: 5, output: 25 } },
    },
  ];
  const usage = { in: 1000, out: 100 };
  const cases: Array<{ label: string; reply: Handler; model: string; cost: number }> = [
    // 1000·4 + 100·20 per million
    { label: "ohne Fallback", reply: sseReply({ text: "OK", usage }), model: "claude-opus-5-5", cost: 0.006 },
    // 1000·5 + 100·25 per million: the prices of the model that answered
    { label: "Fallback vor der Ausgabe", reply: sseReply({ text: "OK", usage, servedBy: "claude-opus-4-8" }), model: "claude-opus-4-8", cost: 0.0075 },
    {
      label: "klebender Fallback",
      reply: sseReply({ text: "OK", usage, servedBy: "claude-opus-4-8", sticky: true }),
      model: "claude-opus-4-8",
      cost: 0.0075,
    },
  ];
  for (const { label, reply, model, cost } of cases) {
    const net = fakeNet({ "api.anthropic.com": reply });
    const router = makeRouter(() => specs, net, { environment: { ANTHROPIC_TEST_KEY: "sk-ant-test" } });
    await router.refresh();
    const res = ready(router.resolve({ provider: "anthropic", name: "claude-opus-5-5" }, "d"));

    const turn = await res.call(callOptions(res.model));

    assert.equal(net.at("api.anthropic.com")[0]?.body?.fallbacks, "default", label);
    assert.equal(turn.provider, "anthropic", label);
    assert.equal(turn.model, model, label);
    near(turn.costUsd, cost, label);
  }

  // A model that answered without a price of its own: no cost, which makes the run's cost unknown
  const net = fakeNet({ "api.anthropic.com": sseReply({ text: "OK", usage, servedBy: "claude-opus-4-7" }) });
  const router = makeRouter(() => specs, net, { environment: { ANTHROPIC_TEST_KEY: "sk-ant-test" } });
  await router.refresh();
  const res = ready(router.resolve({ provider: "anthropic", name: "claude-opus-5-5" }, "d"));
  const turn = await res.call(callOptions(res.model));
  assert.equal(turn.model, "claude-opus-4-7");
  assert.equal("costUsd" in turn, false, "kein Preis für claude-opus-4-7, also auch nicht der von claude-opus-5-5");
});

test("Router: refresh() behält den Caller einer unveränderten Anbindung und baut bei neuem Schlüssel oder geänderter Spec neu", async () => {
  const environment: NodeJS.ProcessEnv = { LLM_TEST_KEY: "sk-eins" };
  const base: Provider = { name: "llm", kind: "openai", base_url: "https://one.example/v1", api_key: "${env:LLM_TEST_KEY}" };
  let specs: Provider[] = [base];
  const net = fakeNet({ "one.example": chat("eins"), "two.example": chat("zwei") });
  const router = makeRouter(() => specs, net, { environment });
  // White box: the router's own table of built callers
  const callerOf = () => router["entries"].get("llm")?.caller;
  const ask = async () => {
    const res = ready(router.resolve({ provider: "llm", name: "x" }, "d"));
    return res.call(callOptions(res.model));
  };

  await router.refresh();
  const first = callerOf();
  assert.ok(first);
  await ask();

  // Unchanged: same caller
  await router.refresh();
  assert.equal(callerOf(), first, "unverändert: derselbe Caller");
  await ask();

  // A new value behind the same reference: rebuilt with the new key
  environment.LLM_TEST_KEY = "sk-zwei";
  await router.refresh();
  const second = callerOf();
  assert.ok(second);
  assert.notEqual(second, first, "neuer Schlüssel: neu gebaut");
  await ask();
  assert.deepEqual(
    net.at("one.example").map((r) => r.headers.get("authorization")),
    ["Bearer sk-eins", "Bearer sk-eins", "Bearer sk-zwei"],
  );

  // A changed spec: rebuilt, requests go to the new base URL
  specs = [{ ...base, base_url: "https://two.example/v1" }];
  await router.refresh();
  const third = callerOf();
  assert.ok(third);
  assert.notEqual(third, second, "geänderte Spec: neu gebaut");
  assert.equal((await ask()).text, "zwei");
  assert.equal(net.at("one.example").length, 3);
  assert.equal(net.at("two.example").length, 1);
  await router.refresh();
  assert.equal(callerOf(), third, "danach wieder unverändert");

  // Removed from the registry: gone
  specs = [];
  await router.refresh();
  assert.match(errorOf(router.resolve({ provider: "llm", name: "x" }, "d")), /gibt es nicht/);
});

test("Router: describe() zeigt die Standard-Zeile und die Registry-Zeilen, bereit oder mit Fehler, ohne Schlüsselwerte", async () => {
  const secrets = { OPENAI_TEST_KEY: "sk-GEHEIM-openai-4711", ANTHROPIC_TEST_KEY: "sk-ant-GEHEIM-0815" };
  const specs: Provider[] = [
    { name: "openai", kind: "openai", base_url: "https://api.openai.com/v1", api_key: "${env:OPENAI_TEST_KEY}", fallback: "openai-eu" },
    { name: "openai-eu", kind: "openai", base_url: "https://eu.api.openai.com/v1", api_key: "${env:OPENAI_EU_TEST_KEY}" },
    { name: "anthropic", kind: "anthropic", base_url: "https://api.anthropic.com", api_key: "${env:ANTHROPIC_TEST_KEY}" },
    { name: "anthropic-ohne-key", kind: "anthropic", base_url: "https://router.eu.requesty.ai" },
  ];
  const router = makeRouter(() => specs, fakeNet({}), { apiKey: "k-standard-GEHEIM", environment: secrets });
  await router.refresh();

  const rows = router.describe();

  // batch: whether triggers on it may go without hurry
  assert.deepEqual(rows[0], { name: DEFAULT_PROVIDER, kind: "anthropic", base_url: DEFAULT_BASE_URL, ready: true, batch: true });
  assert.deepEqual(rows[1], { name: "openai", kind: "openai", base_url: "https://api.openai.com/v1", ready: true, batch: false, fallback: "openai-eu" });
  assert.deepEqual(
    rows.map((r) => [r.name, r.batch]),
    [
      [DEFAULT_PROVIDER, true],
      ["openai", false],
      ["openai-eu", false],
      ["anthropic", true],
      ["anthropic-ohne-key", false],
    ],
  );
  assert.deepEqual(
    rows.map((r) => [r.name, r.ready]),
    [
      [DEFAULT_PROVIDER, true],
      ["openai", true],
      ["openai-eu", false],
      ["anthropic", true],
      ["anthropic-ohne-key", false],
    ],
  );
  assert.match(say("de", rows[2]?.error ?? ""), /OPENAI_EU_TEST_KEY/);
  assert.match(say("de", rows[4]?.error ?? ""), /kein api_key/);
  assert.equal(rows[3]?.error, undefined);
  const text = JSON.stringify(rows);
  for (const secret of [...Object.values(secrets), "k-standard-GEHEIM"]) {
    assert.ok(!text.includes(secret), `kein Schlüsselwert in der Übersicht: ${secret.slice(0, 6)}…`);
  }

  // Without a default key the default row says why
  const bare = makeRouter(() => [], fakeNet({}));
  await bare.refresh();
  assert.deepEqual(bare.describe(), [
    { name: DEFAULT_PROVIDER, kind: "anthropic", base_url: DEFAULT_BASE_URL, ready: false, batch: true, error: said("provider.default_unset") },
  ]);
  // Said in the caller's language when an answer goes out
  const why = bare.describe()[0]?.error ?? "";
  assert.equal(say("en", why), "LLM_API_KEY is not set");
  assert.equal(say("de", why), "LLM_API_KEY ist nicht gesetzt");
});

test("Router: listModels() auf einer Anthropic-Anbindung merkt sich die Fähigkeiten für spätere Abfragen", async () => {
  const live = caps({ thinking: true, adaptive: true, betweenTools: true, effort: true, levels: ["low", "medium", "high"], xhighNull: true });
  const models = [
    {
      type: "model",
      id: "claude-neu-6",
      display_name: "Claude Neu 6",
      created_at: "2026-11-01T00:00:00Z",
      max_tokens: 128_000,
      capabilities: live,
    },
    { type: "model", id: "claude-alt-1", display_name: "Claude Alt 1", created_at: "2025-01-01T00:00:00Z", max_tokens: null, capabilities: null },
  ];
  const net = fakeNet({
    "api.anthropic.com": (req) =>
      req.url.pathname === "/v1/models"
        ? json(200, { data: models, has_more: false, first_id: "claude-neu-6", last_id: "claude-alt-1" })
        : sseText("OK")(req),
  });
  const specs: Provider[] = [{ name: "anthropic", kind: "anthropic", base_url: "https://api.anthropic.com", api_key: "${env:ANTHROPIC_TEST_KEY}" }];
  const router = makeRouter(() => specs, net, { environment: { ANTHROPIC_TEST_KEY: "sk-ant-test" } });
  await router.refresh();
  assert.equal(router.capabilities("anthropic", "claude-neu-6"), undefined, "vorher unbekannt");

  const list = await router.listModels("anthropic");

  const expected = { adaptiveThinking: true, effortLevels: ["low", "medium", "high"], thinkingOff: "between_tools" };
  assert.deepEqual(list, [
    { id: "claude-neu-6", name: "Claude Neu 6", maxTokens: 128_000, capabilities: expected },
    { id: "claude-alt-1", name: "Claude Alt 1" },
  ]);
  const req = net.at("api.anthropic.com")[0];
  assert.equal(req?.method, "GET");
  assert.equal(req?.url.pathname, "/v1/models");
  assert.equal(req?.url.searchParams.get("limit"), "100");
  assert.equal(req?.headers.get("authorization"), "Bearer sk-ant-test");

  assert.deepEqual(router.capabilities("anthropic", "claude-neu-6"), expected);
  assert.deepEqual(router.capabilities("anthropic", "anthropic/claude-neu-6"), expected, "mit Präfix derselbe Eintrag");
  assert.equal(router.capabilities("anthropic", "claude-alt-1"), undefined, "ohne Fähigkeitsbaum nichts gemerkt");
  assert.equal(router.capabilities(undefined, "claude-neu-6"), undefined, "je Anbindung getrennt");
  assert.equal(router.capabilities("andere", "claude-neu-6"), undefined);

  // The provider's caller uses it: the table does not know claude-neu-6, the Models API does
  const res = ready(router.resolve({ provider: "anthropic", name: "claude-neu-6" }, "d"));
  await res.call(callOptions(res.model, { thinking: "off", effort: "high" }));
  const body = net.at("api.anthropic.com")[1]?.body;
  assert.deepEqual(body?.thinking, { type: "between_tools" });
  assert.deepEqual(body?.output_config, { effort: "high" });
});

test("Router: listModels() einer OpenAI-kompatiblen Anbindung und Fehler ohne Verbindung", async () => {
  const net = fakeNet({
    "localhost:11434": () => json(200, { object: "list", data: [{ id: "llama3.3", object: "model", created: 1, owned_by: "library" }] }),
  });
  const router = makeRouter(() => [{ name: "ollama", kind: "openai", base_url: "http://localhost:11434/v1" }], net);
  await router.refresh();

  assert.deepEqual(await router.listModels("ollama"), [{ id: "llama3.3" }]);
  assert.equal(net.at("localhost:11434")[0]?.url.pathname, "/v1/models");
  await assert.rejects(router.listModels("gibt-es-nicht"), /gibt es nicht/);
  await assert.rejects(router.listModels(DEFAULT_PROVIDER), /LLM_API_KEY/);
});

// What the router says goes out in the caller's language
test("Router: Gründe als Code in beiden Sprachen; ein geschwärzter Fehler verliert seinen Code", async () => {
  const net = fakeNet({
    "localhost:11434": (req) => json(200, { id: "chatcmpl-leer", object: "chat.completion", created: 1_765_000_000, model: String(req.body?.model ?? ""), choices: [] }),
  });
  const router = makeRouter(() => [{ name: "ollama", kind: "openai", base_url: "http://localhost:11434/v1" }], net);
  await router.refresh();
  const empty = await router.test("ollama", "llama3.3");
  assert.equal(empty.ok, false);
  if (!empty.ok) {
    assert.equal(say("en", empty.error), "The answer has no choices (choices is empty).");
    assert.equal(say("de", empty.error), "Die Antwort enthält keine Auswahl (choices ist leer).");
  }
  const unknown = await router.test("gibt-es-nicht", "x");
  if (unknown.ok) assert.fail("unknown provider");
  assert.equal(say("en", unknown.error), "provider “gibt-es-nicht” does not exist");
  assert.equal(say("de", unknown.error), "Anbindung „gibt-es-nicht“ gibt es nicht");

  // A text that held a key keeps no words of the catalog: what goes on is the scrubbed German message
  const key = "sk-geheim-0123456789abcdef";
  const scrubbed = scrubError(new SaidError(said("provider.not_ready", { name: "p", reason: key })), [key]);
  const told = textOf(scrubbed);
  assert.equal(typeof told, "string");
  for (const locale of ["en", "de"] as const) assert.ok(!say(locale, told).includes(key), say(locale, told));
  assert.match(say("en", told), /^Anbindung „p“ ist nicht bereit: /);
  // An error without a key keeps its words
  const clean = new SaidError(said("model.no_choices"));
  assert.equal(scrubError(clean, [key]), clean);
  assert.ok(isSaid(textOf(clean)));
});

test("Router: test() macht eine kleine Probe oder sagt, warum es nicht geht", async () => {
  const net = fakeNet({ "localhost:11434": chat("OK") });
  const router = makeRouter(() => [{ name: "ollama", kind: "openai", base_url: "http://localhost:11434/v1" }], net);
  await router.refresh();

  const ok = await router.test("ollama", "llama3.3");
  if (!ok.ok) assert.fail(say("de", ok.error));
  assert.equal(ok.text, "OK");
  assert.equal(ok.turn.provider, "ollama");
  assert.equal(net.at("localhost:11434")[0]?.body?.model, "llama3.3");

  const unknown = await router.test("gibt-es-nicht", "x");
  assert.equal(unknown.ok, false);
  const noDefault = await router.test(DEFAULT_PROVIDER, "claude-opus-5-5");
  assert.equal(noDefault.ok, false);
  if (!noDefault.ok) assert.match(say("de", noDefault.error), /LLM_API_KEY/);
});
