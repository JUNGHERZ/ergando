// Tests for the Anthropic integration via the official SDK — against a fake
// server that delivers real SSE events. What is checked is what goes onto the
// wire (prefix, auth, sorted tools, caching, effort, fallback), what comes
// back (unchanged content, thinking, cache usage, refusal, the model that
// answered) and what happens when a stream breaks off or carries an error.

import { strict as assert } from "node:assert";
import test from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { afterFallback, createAnthropicCaller, withHistoryBreakpoint } from "./anthropic.js";
import { modelSupport } from "./capabilities.js";
import type { ModelCallOptions } from "./types.js";

type Block =
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

interface Reply {
  blocks: Block[];
  stopReason: string;
  usage?: { in: number; out: number; cacheRead?: number; cacheWrite?: number };
  stopDetails?: { category: string | null; explanation: string | null };
  /** Another model answers through the server-side fallback: the stream opens with it, a fallback block marks the switch */
  servedBy?: string;
}

/** The first event of a stream; `model` is the model that answers. */
function messageStart(model: string, u: NonNullable<Reply["usage"]> = { in: 10, out: 5 }): Record<string, unknown> {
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
      usage: {
        input_tokens: u.in,
        output_tokens: 1,
        cache_creation_input_tokens: u.cacheWrite ?? 0,
        cache_read_input_tokens: u.cacheRead ?? 0,
      },
    },
  };
}

function sseEvents(events: Array<Record<string, unknown>>): string {
  return events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

/** Converts a reply into the SSE events the Messages API sends when streaming. */
function sseBody(model: string, reply: Reply): string {
  const u = reply.usage ?? { in: 10, out: 5 };
  const events: Array<Record<string, unknown>> = [messageStart(reply.servedBy ?? model, u)];
  const first = reply.servedBy ? 1 : 0;
  if (reply.servedBy) {
    const block = { type: "fallback", from: { model }, to: { model: reply.servedBy } };
    events.push({ type: "content_block_start", index: 0, content_block: block }, { type: "content_block_stop", index: 0 });
  }
  reply.blocks.forEach((b, i) => {
    const index = first + i;
    if (b.type === "thinking") {
      events.push({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: b.thinking } });
      events.push({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: b.signature } });
    } else if (b.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: b.text } });
    } else {
      events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
      events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push({
    type: "message_delta",
    delta: {
      stop_reason: reply.stopReason,
      stop_sequence: null,
      ...(reply.stopDetails ? { stop_details: { type: "refusal", ...reply.stopDetails } } : {}),
    },
    usage: { output_tokens: u.out },
  });
  events.push({ type: "message_stop" });
  return sseEvents(events);
}

interface Captured {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

/**
 * What the fake server does with a request: answer with a reply; begin the
 * stream and break it off (the connection drops — Node's fetch reports
 * "terminated" — or the body just ends); begin it and send an error event; or
 * not answer at all (fetch fails before any response).
 */
type Answer = Reply | "dropped" | "ended" | "overloaded" | "unreachable";

const SSE_HEADERS = { "content-type": "text/event-stream" };

function respond(answer: Exclude<Answer, "unreachable">, model: string): Response {
  if (typeof answer === "object") return new Response(sseBody(model, answer), { status: 200, headers: SSE_HEADERS });
  if (answer === "overloaded") {
    const error = { type: "error", error: { type: "overloaded_error", message: "Overloaded" } };
    return new Response(sseEvents([messageStart(model), error]), { status: 200, headers: SSE_HEADERS });
  }
  const chunks = [new TextEncoder().encode(sseEvents([messageStart(model)]))];
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks.shift();
      if (next) controller.enqueue(next);
      else if (answer === "dropped") controller.error(new TypeError("terminated"));
      else controller.close();
    },
  });
  return new Response(body, { status: 200, headers: SSE_HEADERS });
}

/** Fake server: records every request and answers the n-th one with the n-th answer (the last one repeats). */
function fakeServer(...answers: Answer[]): { fetch: typeof fetch; requests: Captured[] } {
  const requests: Captured[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    requests.push({ url, headers: new Headers(init?.headers), body });
    const answer = answers[Math.min(requests.length, answers.length) - 1] ?? "unreachable";
    if (answer === "unreachable") throw new TypeError("fetch failed");
    return respond(answer, String(body.model ?? ""));
  }) as typeof fetch;
  return { fetch: fetchImpl, requests };
}

const TOOLS: ModelCallOptions["tools"] = [
  { name: "storage.save_attachments", description: "Anhänge ablegen", input_schema: { type: "object", properties: {} } },
  { name: "mail.move", description: "Verschieben", input_schema: { type: "object", properties: {} } },
  { name: "mail.forward", description: "Weiterleiten", input_schema: { type: "object", properties: {} } },
];

function callOptions(model: string): ModelCallOptions {
  return {
    model,
    system: "SYSTEM-PROMPT",
    tools: TOOLS,
    messages: [{ role: "user", content: "Datenblock" }],
    maxTokens: 64_000,
    effort: "medium",
  };
}

const TOOL_REPLY: Reply = {
  blocks: [
    { type: "thinking", thinking: "Ich prüfe die Rechnung.", signature: "sig-1" },
    { type: "tool_use", id: "tu_1", name: "mail__forward", input: { to: "buchhaltung@example.de" } },
  ],
  stopReason: "tool_use",
  usage: { in: 12, out: 34, cacheRead: 900, cacheWrite: 100 },
};

test("Requesty: Präfix, Bearer, sortierte Tools mit Wire-Namen, Caching und Denkstufe", async () => {
  const server = fakeServer(TOOL_REPLY);
  const call = createAnthropicCaller({ apiKey: "k-test", baseURL: "https://router.eu.requesty.ai", fetch: server.fetch });

  const turn = await call(callOptions("claude-opus-5-5"));

  const req = server.requests[0];
  assert.ok(req);
  assert.match(req.url, /^https:\/\/router\.eu\.requesty\.ai\/v1\/messages/);
  assert.equal(req.headers.get("authorization"), "Bearer k-test");
  assert.equal(req.body.model, "anthropic/claude-opus-5-5");
  assert.equal(req.body.stream, true);
  assert.equal(req.body.max_tokens, 64_000);
  assert.deepEqual(
    (req.body.tools as Array<{ name: string }>).map((t) => t.name),
    ["mail__forward", "mail__move", "storage__save_attachments"],
    "Tools nach Namen sortiert und mit Wire-Namen",
  );
  const system = req.body.system as Array<{ text: string; cache_control?: { type: string } }>;
  assert.equal(system[0]?.text, "SYSTEM-PROMPT");
  assert.deepEqual(system[0]?.cache_control, { type: "ephemeral" }, "Breakpoint am Ende des System-Prompts");
  // Requesty drops a top-level cache_control (measured 2026-12-10): the history gets its own breakpoint
  assert.equal(req.body.cache_control, undefined, "kein automatisches Caching, das Requesty verwirft");
  assert.deepEqual(
    req.body.messages,
    [{ role: "user", content: [{ type: "text", text: "Datenblock", cache_control: { type: "ephemeral" } }] }],
    "Breakpoint am letzten Block des Verlaufs",
  );
  assert.deepEqual(req.body.thinking, { type: "adaptive", display: "summarized" });
  assert.deepEqual(req.body.output_config, { effort: "medium" });
  assert.equal(req.body.fallbacks, undefined, "Server-Fallback nur bei Anthropic direkt");

  assert.equal(turn.stopReason, "tool_use");
  assert.equal(turn.thinking, "Ich prüfe die Rechnung.");
  assert.deepEqual(turn.toolCalls, [{ id: "tu_1", name: "mail.forward", args: { to: "buchhaltung@example.de" } }]);
  const [thinkingBlock, toolBlock] = turn.content as Array<Record<string, unknown>>;
  assert.equal(thinkingBlock?.type, "thinking");
  assert.equal(thinkingBlock?.signature, "sig-1", "Signatur bleibt erhalten");
  assert.equal(toolBlock?.type, "tool_use");
  assert.equal(toolBlock?.name, "mail__forward", "Wire-Name bleibt im Verlauf");
  assert.deepEqual(turn.usage, { in: 12, out: 34, cacheRead: 900, cacheWrite: 100 });
  // The answer names "anthropic/claude-opus-5-5"; without the server-side fallback that is no other model
  assert.equal(turn.model, undefined);
});

test("Modell ohne adaptives Thinking: weder thinking noch effort auf dem Draht", async () => {
  const server = fakeServer({ blocks: [{ type: "text", text: "Ergebnis: erledigt." }], stopReason: "end_turn" });
  const call = createAnthropicCaller({ apiKey: "k-test", baseURL: "https://router.eu.requesty.ai", fetch: server.fetch });

  const turn = await call(callOptions("claude-sonnet-4-5"));

  const body = server.requests[0]?.body ?? {};
  assert.equal(body.thinking, undefined);
  assert.equal(body.output_config, undefined);
  const messages = body.messages as Array<{ content: Array<{ cache_control?: unknown }> }>;
  assert.deepEqual(messages.at(-1)?.content.at(-1)?.cache_control, { type: "ephemeral" }, "Caching gilt trotzdem");
  assert.equal(turn.text, "Ergebnis: erledigt.");
  assert.equal(turn.thinking, undefined);
});

test("Anthropic direkt: ohne Präfix, Bearer-Schlüssel, Server-Fallback nur bei unterstützten Modellen", async () => {
  const opus = fakeServer(TOOL_REPLY);
  await createAnthropicCaller({ apiKey: "k-test", baseURL: "https://api.anthropic.com", fetch: opus.fetch })(
    callOptions("claude-opus-5-5"),
  );
  const req = opus.requests[0];
  assert.ok(req);
  assert.equal(req.body.model, "claude-opus-5-5");
  // SDK 1.x sends the API key as a bearer token as well.
  assert.equal(req.headers.get("authorization"), "Bearer k-test");
  assert.equal(req.body.fallbacks, "default");
  assert.match(req.headers.get("anthropic-beta") ?? "", /server-side-fallback-2026-07-01/);

  const sonnet = fakeServer(TOOL_REPLY);
  await createAnthropicCaller({ apiKey: "k-test", baseURL: "https://api.anthropic.com", fetch: sonnet.fetch })(
    callOptions("claude-sonnet-5"),
  );
  assert.equal(sonnet.requests[0]?.body.fallbacks, undefined);
});

test("Anthropic direkt: nach dem Server-Fallback nennt der Durchgang das Modell, das geantwortet hat", async () => {
  const reply: Reply = { blocks: [{ type: "text", text: "Ersatzmodell" }], stopReason: "end_turn", servedBy: "claude-opus-4-8" };
  const server = fakeServer(reply);
  const call = createAnthropicCaller({ apiKey: "k-test", baseURL: "https://api.anthropic.com", fetch: server.fetch });

  const turn = await call(callOptions("claude-opus-5-5"));

  assert.equal(server.requests[0]?.body.fallbacks, "default");
  assert.equal(turn.model, "claude-opus-4-8");
  assert.equal(turn.text, "Ersatzmodell");
  // The fallback block stays in the content: it goes back into the history unchanged
  assert.deepEqual((turn.content as Array<{ type: string }>).map((b) => b.type), ["fallback", "text"]);

  // Answered by the requested model: no other model to name
  const plain = fakeServer({ blocks: [{ type: "text", text: "OK" }], stopReason: "end_turn" });
  const own = await createAnthropicCaller({ apiKey: "k-test", baseURL: "https://api.anthropic.com", fetch: plain.fetch })(
    callOptions("claude-opus-5-5"),
  );
  assert.equal(own.model, undefined);
});

test("Stream bricht ab: der Durchgang wird höchstens zweimal neu gestellt", async () => {
  const ok: Reply = { blocks: [{ type: "text", text: "Ergebnis: erledigt." }], stopReason: "end_turn" };
  for (const broken of ["dropped", "ended"] as const) {
    // Broken once, then the answer
    const once = fakeServer(broken, ok);
    const turn = await createAnthropicCaller({ apiKey: "k-test", baseURL: "https://router.eu.requesty.ai", fetch: once.fetch })(
      callOptions("claude-opus-5-5"),
    );
    assert.equal(turn.text, "Ergebnis: erledigt.", broken);
    assert.equal(once.requests.length, 2, broken);

    // Broken every time: the third attempt's error goes to the caller (the router may fall back)
    const always = fakeServer(broken);
    await assert.rejects(
      createAnthropicCaller({ apiKey: "k-test", baseURL: "https://router.eu.requesty.ai", fetch: always.fetch })(callOptions("claude-opus-5-5")),
      (err: unknown) => {
        assert.ok(broken === "dropped" ? err instanceof Anthropic.APIConnectionError : !(err instanceof Anthropic.APIError), String(err));
        return true;
      },
    );
    assert.equal(always.requests.length, 3, broken);
  }
});

test("Stream: ein Fehler-Event und eine Anfrage ohne Antwort werden hier nicht neu gestellt", async () => {
  // overloaded_error inside the stream: an API error without a status, for the router to decide
  const overloaded = fakeServer("overloaded");
  await assert.rejects(
    createAnthropicCaller({ apiKey: "k-test", baseURL: "https://router.eu.requesty.ai", fetch: overloaded.fetch })(
      callOptions("claude-opus-5-5"),
    ),
    (err: unknown) => {
      assert.ok(err instanceof Anthropic.APIError);
      assert.equal(err.status, undefined);
      assert.equal(err.type, "overloaded_error");
      return true;
    },
  );
  assert.equal(overloaded.requests.length, 1);

  // No response at all: the SDK has already tried three times, the stream loop adds nothing
  const unreachable = fakeServer("unreachable");
  await assert.rejects(
    createAnthropicCaller({ apiKey: "k-test", baseURL: "https://router.eu.requesty.ai", fetch: unreachable.fetch })(
      callOptions("claude-opus-5-5"),
    ),
    Anthropic.APIConnectionError,
  );
  assert.equal(unreachable.requests.length, 3);
});

test("Denken aus bei einem Modell, das nicht abschalten kann: Fehler vor der Anfrage", async () => {
  const server = fakeServer(TOOL_REPLY);
  const call = createAnthropicCaller({ apiKey: "k-test", baseURL: "https://router.eu.requesty.ai", fetch: server.fetch });

  await assert.rejects(call({ ...callOptions("claude-opus-5-5"), thinking: "off" }), /Modell "claude-opus-5-5" kann Thinking nicht abschalten/);
  assert.equal(server.requests.length, 0, "nichts ging auf den Draht");
});

test("Refusal: stop_reason und Kategorie kommen in der Antwort an", async () => {
  const server = fakeServer({
    blocks: [],
    stopReason: "refusal",
    stopDetails: { category: "cyber", explanation: "Abgelehnt." },
  });
  const call = createAnthropicCaller({ apiKey: "k-test", baseURL: "https://router.eu.requesty.ai", fetch: server.fetch });

  const turn = await call(callOptions("claude-opus-5-5"));

  assert.equal(turn.stopReason, "refusal");
  assert.equal(turn.stopDetails?.category, "cyber");
  assert.equal(turn.toolCalls.length, 0);
});

test("modelSupport: Namenstabelle für Thinking und Server-Fallback", () => {
  const pick = (m: string) => {
    const s = modelSupport(m);
    return { adaptiveThinking: s.adaptiveThinking, serverFallback: s.serverFallback };
  };
  assert.deepEqual(pick("claude-opus-5-5"), { adaptiveThinking: true, serverFallback: true });
  assert.deepEqual(pick("anthropic/claude-sonnet-5"), { adaptiveThinking: true, serverFallback: false });
  assert.deepEqual(pick("claude-haiku-5-5"), { adaptiveThinking: true, serverFallback: false });
  assert.deepEqual(pick("claude-sonnet-4-5"), { adaptiveThinking: false, serverFallback: false });
  assert.deepEqual(pick("claude-haiku-4-5"), { adaptiveThinking: false, serverFallback: false });
  assert.deepEqual(pick("claude-fable-5-2"), { adaptiveThinking: true, serverFallback: true });
  // Thinking off and effort, from the documented model rules
  assert.equal(modelSupport("claude-opus-5-5").thinkingOff, null);
  assert.equal(modelSupport("claude-sonnet-5-5").thinkingOff, "between_tools");
  assert.equal(modelSupport("claude-sonnet-5-5").offMaxEffort, "high");
  assert.equal(modelSupport("claude-opus-5").offMaxEffort, "high");
  assert.equal(modelSupport("claude-haiku-5-5").offMaxEffort, "high");
  // Sonnet 5 turns thinking off at every effort level, like Opus 4.7/4.8
  assert.equal(modelSupport("claude-sonnet-5").thinkingOff, "disabled");
  assert.equal(modelSupport("claude-sonnet-5").offMaxEffort, undefined);
  assert.equal(modelSupport("claude-opus-4-8").thinkingOff, "omit");
  assert.deepEqual(modelSupport("claude-haiku-4-5").effortLevels, []);
  assert.equal(modelSupport("claude-sonnet-4-5").known, false);
});

// After the refusals-and-fallback rules of the API:
// the declined partial before the final fallback block neither acts nor goes back
test("Fallback mitten in der Ausgabe: die abgelehnte Teilantwort handelt nicht und geht nicht zurück", () => {
  const content = [
    { type: "thinking", thinking: "alt", signature: "s1" },
    { type: "text", text: "Ich leite weiter" },
    { type: "tool_use", id: "t1", name: "mail_forward", input: { to: "x@example.de" } },
    { type: "server_tool_use", id: "s1", name: "web_search", input: {} },
    { type: "fallback", from: { model: "claude-fable-5-2" }, to: { model: "claude-opus-4-8" } },
    { type: "thinking", thinking: "neu", signature: "s2" },
    { type: "tool_use", id: "t2", name: "notify_log", input: {} },
  ];
  const kept = afterFallback(content);
  assert.deepEqual(kept.map((b) => b.type), ["text", "fallback", "thinking", "tool_use"]);
  assert.equal(kept.find((b) => b.type === "tool_use")?.id, "t2", "nur der Aufruf nach der Grenze");
  const plain = [{ type: "text", text: "x" }];
  assert.equal(afterFallback(plain), plain, "ohne Fallback-Block unverändert");
});

test("Server-Fallback mit datierter Modell-ID: der Durchgang nennt das Modell ohne Datum", async () => {
  const server = fakeServer({ blocks: [{ type: "text", text: "x" }], stopReason: "end_turn", servedBy: "claude-opus-4-8-20261201" });
  const call = createAnthropicCaller({ apiKey: "k-test", baseURL: "https://api.anthropic.com", fetch: server.fetch });
  const turn = await call(callOptions("claude-opus-5-5"));
  assert.equal(turn.model, "claude-opus-4-8");
});

test("Verlauf: der Breakpoint sitzt auf dem letzten Block, der ihn tragen kann; die Nachrichten des Laufs bleiben unverändert", async () => {
  const history: ModelCallOptions["messages"] = [
    { role: "user", content: "Datenblock" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Ich lege ab.", signature: "sig-1" },
        { type: "tool_use", id: "tu_1", name: "storage__save_attachments", input: {} },
        { type: "tool_use", id: "tu_2", name: "mail__move", input: {} },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "tu_1", content: '{"ok":true}' },
        { type: "tool_result", tool_use_id: "tu_2", content: '{"ok":true}' },
      ],
    },
  ];
  const before = JSON.stringify(history);
  const server = fakeServer({ blocks: [{ type: "text", text: "Erledigt." }], stopReason: "end_turn" });
  const call = createAnthropicCaller({ apiKey: "k-test", baseURL: "https://api.anthropic.com", fetch: server.fetch });

  await call({ ...callOptions("claude-sonnet-4-5"), messages: history });

  const sent = server.requests[0]?.body.messages as Array<{ role: string; content: unknown }>;
  // Only the last tool result carries the breakpoint: Anthropic counts the run of results as one position
  assert.deepEqual(sent.at(-1)?.content, [
    { type: "tool_result", tool_use_id: "tu_1", content: '{"ok":true}' },
    { type: "tool_result", tool_use_id: "tu_2", content: '{"ok":true}', cache_control: { type: "ephemeral" } },
  ]);
  assert.equal(sent[0]?.content, "Datenblock", "frühere Nachrichten gehen unverändert");
  assert.deepEqual(sent[1], history[1], "die Antwort des Modells geht unverändert zurück");
  assert.equal(JSON.stringify(history), before, "der Verlauf des Laufs ist nicht verändert");
  assert.equal(JSON.stringify(server.requests[0]?.body).match(/cache_control/g)?.length, 2, "zwei Breakpoints: System und Verlauf");

  // A last message without a block that may carry one (only thinking, an empty text) gets none
  const thinkingOnly = withHistoryBreakpoint([{ role: "assistant", content: [{ type: "thinking", thinking: "x", signature: "s" }] }]);
  assert.equal(JSON.stringify(thinkingOnly).includes("cache_control"), false);
  const emptyText = withHistoryBreakpoint([{ role: "user", content: [{ type: "text", text: "Frage" }, { type: "text", text: "" }] }]);
  assert.deepEqual(emptyText[0]?.content, [{ type: "text", text: "Frage", cache_control: { type: "ephemeral" } }, { type: "text", text: "" }]);
  assert.deepEqual(withHistoryBreakpoint([]), []);
});
