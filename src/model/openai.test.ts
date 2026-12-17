// Tests for the OpenAI-compatible integration via the official `openai` SDK —
// against a fake server that answers with plain JSON chat completions. What is
// checked is what goes onto the wire (system first, sorted function tools with
// wire names, the token limit field per host, reasoning_effort, auth) and what
// comes back (tool calls with registry names, stop reasons, usage with cache,
// and the history block that goes back unchanged on the next request).

import { strict as assert } from "node:assert";
import test from "node:test";
import { cacheWrites, createOpenAICaller, toChatMessages } from "./openai.js";
import type { ModelCallOptions } from "./types.js";

interface Captured {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

/** What the fake server answers; `message` is merged over a plain assistant message. */
interface Reply {
  message?: Record<string, unknown>;
  /** null is sent as is; omitted means "stop" */
  finishReason?: string | null;
  /** null sends no usage at all */
  usage?: Record<string, unknown> | null;
  /** Replaces the choices entirely, e.g. with an empty list */
  choices?: unknown[];
}

function completionBody(model: string, reply: Reply): Record<string, unknown> {
  return {
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 1_765_000_000,
    model,
    choices: reply.choices ?? [
      {
        index: 0,
        message: { role: "assistant", content: null, refusal: null, annotations: [], ...reply.message },
        finish_reason: reply.finishReason === undefined ? "stop" : reply.finishReason,
        logprobs: null,
      },
    ],
    ...(reply.usage === null ? {} : { usage: reply.usage ?? { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }),
  };
}

/** Fake server: records every request and answers the n-th one with the n-th reply (the last one repeats). */
function fakeServer(...replies: Reply[]): { fetch: typeof fetch; requests: Captured[] } {
  const requests: Captured[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    requests.push({ url, headers: new Headers(init?.headers), body });
    const reply = replies[Math.min(requests.length, replies.length) - 1] ?? {};
    return new Response(JSON.stringify(completionBody(String(body.model ?? ""), reply)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetch: fetchImpl, requests };
}

const TOOLS: ModelCallOptions["tools"] = [
  {
    name: "storage.save_attachments",
    description: "Anhänge ablegen",
    input_schema: { type: "object", properties: { folder: { type: "string" } }, required: ["folder"] },
  },
  { name: "mail.move", description: "Verschieben", input_schema: { type: "object", properties: {} } },
  {
    name: "mail.forward",
    description: "Weiterleiten",
    input_schema: { type: "object", properties: { to: { type: "string" } }, required: ["to"] },
  },
];

function callOptions(model: string, extra: Partial<ModelCallOptions> = {}): ModelCallOptions {
  return {
    model,
    system: "SYSTEM-PROMPT",
    tools: TOOLS,
    messages: [{ role: "user", content: "Datenblock" }],
    maxTokens: 4096,
    ...extra,
  };
}

const COMPATIBLE = "https://openrouter.ai/api/v1";

test("openai: System-Nachricht zuerst, Funktionen nach Namen sortiert mit Wire-Namen", async () => {
  const server = fakeServer({ message: { content: "Erledigt." } });
  const call = createOpenAICaller({ apiKey: "sk-test", baseURL: "https://api.openai.com/v1", fetch: server.fetch });

  await call(callOptions("gpt-5.2"));

  assert.equal(server.requests.length, 1);
  const req = server.requests[0];
  assert.ok(req);
  assert.equal(req.url, "https://api.openai.com/v1/chat/completions");
  assert.equal(req.body.model, "gpt-5.2");
  assert.deepEqual(req.body.messages, [
    { role: "system", content: "SYSTEM-PROMPT" },
    { role: "user", content: "Datenblock" },
  ]);
  const tools = req.body.tools as Array<{ type: string; function: { name: string } }>;
  assert.deepEqual(
    tools.map((t) => t.function.name),
    ["mail__forward", "mail__move", "storage__save_attachments"],
    "Funktionen nach Namen sortiert und mit Wire-Namen",
  );
  assert.deepEqual(tools[0], {
    type: "function",
    function: {
      name: "mail__forward",
      description: "Weiterleiten",
      parameters: { type: "object", properties: { to: { type: "string" } }, required: ["to"] },
    },
  });
  assert.ok(tools.every((t) => t.type === "function"));
});

test("openai: ohne Werkzeuge kein tools-Feld; thinking und display sind Anthropic-only", async () => {
  const server = fakeServer({ message: { content: "ok" } });
  const call = createOpenAICaller({ baseURL: COMPATIBLE, fetch: server.fetch });

  await call(callOptions("openai/gpt-5.2", { tools: [], thinking: "off", display: "omitted", effort: "high" }));

  const body = server.requests[0]?.body ?? {};
  for (const field of ["tools", "thinking", "display", "output_config", "reasoning_effort"]) {
    assert.equal(field in body, false, `${field} fehlt`);
  }
});

test("openai: max_completion_tokens für api.openai.com, max_tokens für jeden anderen Host", async () => {
  const cases: Array<[string, string, string]> = [
    ["https://api.openai.com/v1", "max_completion_tokens", "max_tokens"],
    [COMPATIBLE, "max_tokens", "max_completion_tokens"],
    ["http://localhost:11434/v1", "max_tokens", "max_completion_tokens"],
    // Only the exact hostname counts, not a lookalike
    ["https://api.openai.com.example.net/v1", "max_tokens", "max_completion_tokens"],
  ];
  for (const [baseURL, field, absent] of cases) {
    const server = fakeServer({ message: { content: "ok" } });
    await createOpenAICaller({ baseURL, fetch: server.fetch })(callOptions("m", { maxTokens: 12_345 }));
    const body = server.requests[0]?.body ?? {};
    assert.equal(body[field], 12_345, `${baseURL}: ${field}`);
    assert.equal(absent in body, false, `${baseURL}: kein ${absent}`);
  }
});

test(
  "openai: OpenAIs regionale Hosts (eu.api.openai.com) bekommen ebenfalls max_completion_tokens",
  async () => {
    for (const baseURL of ["https://eu.api.openai.com/v1", "https://us.api.openai.com/v1"]) {
      const server = fakeServer({ message: { content: "ok" } });
      await createOpenAICaller({ baseURL, fetch: server.fetch })(callOptions("gpt-5.2", { maxTokens: 2048 }));
      const body = server.requests[0]?.body ?? {};
      assert.equal(body.max_completion_tokens, 2048, `${baseURL}: max_completion_tokens`);
      assert.equal("max_tokens" in body, false, `${baseURL}: kein max_tokens`);
    }
  },
);

test("openai: reasoning_effort nur für deklarierte Modelle und nur mit einer deklarierten Stufe", async () => {
  const server = fakeServer({ message: { content: "ok" } });
  const call = createOpenAICaller({
    baseURL: COMPATIBLE,
    effortModels: new Map([["openai/gpt-5.2", ["low", "high"]]]),
    fetch: server.fetch,
  });

  await call(callOptions("openai/gpt-5.2", { effort: "high" }));
  await call(callOptions("openai/gpt-5.2", { effort: "medium" })); // level not declared
  await call(callOptions("openai/gpt-5.2")); // no effort asked for
  await call(callOptions("meta-llama/llama-4-maverick", { effort: "high" })); // model not declared
  await createOpenAICaller({ baseURL: COMPATIBLE, fetch: server.fetch })(callOptions("openai/gpt-5.2", { effort: "low" })); // no table at all

  assert.deepEqual(
    server.requests.map((r) => ("reasoning_effort" in r.body ? r.body.reasoning_effort : "(fehlt)")),
    ["high", "(fehlt)", "(fehlt)", "(fehlt)", "(fehlt)"],
  );
});

test("openai: tool_calls werden zu toolCalls mit Registry-Namen; kaputtes JSON kommt als _invalid_arguments", async () => {
  const server = fakeServer({
    message: {
      content: null,
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "mail__forward", arguments: '{"to":"buchhaltung@example.de"}' } },
        { id: "call_2", type: "function", function: { name: "storage__save_attachments", arguments: '{"folder": "Rechnungen' } },
        { id: "call_3", type: "function", function: { name: "mail__move", arguments: "" } },
        { id: "call_4", type: "function", function: { name: "mail__move", arguments: '["INBOX"]' } },
      ],
    },
    finishReason: "tool_calls",
  });
  const call = createOpenAICaller({ baseURL: COMPATIBLE, fetch: server.fetch });

  const turn = await call(callOptions("openai/gpt-5.2"));

  assert.equal(turn.stopReason, "tool_use");
  assert.equal(turn.text, "");
  assert.deepEqual(turn.toolCalls, [
    { id: "call_1", name: "mail.forward", args: { to: "buchhaltung@example.de" } },
    { id: "call_2", name: "storage.save_attachments", args: { _invalid_arguments: '{"folder": "Rechnungen' } },
    { id: "call_3", name: "mail.move", args: {} },
    { id: "call_4", name: "mail.move", args: { _invalid_arguments: '["INBOX"]' } },
  ]);
});

test("openai: finish_reason wird zur stop_reason der Schleife", async () => {
  const cases: Array<[string | null, string]> = [
    ["stop", "end_turn"],
    ["tool_calls", "tool_use"],
    ["function_call", "tool_use"],
    ["length", "max_tokens"],
    ["content_filter", "refusal"],
    [null, "end_turn"],
    // Unknown values pass through unchanged
    ["eos", "eos"],
  ];
  for (const [finish, expected] of cases) {
    const server = fakeServer({ message: { content: "Text" }, finishReason: finish });
    const turn = await createOpenAICaller({ baseURL: COMPATIBLE, fetch: server.fetch })(callOptions("m"));
    assert.equal(turn.stopReason, expected, `finish_reason ${String(finish)}`);
    assert.equal(turn.stopDetails, undefined, `finish_reason ${String(finish)}: keine stopDetails`);
  }
});

test("openai: Werkzeugaufrufe mit finish_reason stop (z. B. Ollama) gelten als tool_use", async () => {
  const server = fakeServer({
    message: { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "mail__move", arguments: "{}" } }] },
    finishReason: "stop",
  });

  const turn = await createOpenAICaller({ baseURL: "http://localhost:11434/v1", fetch: server.fetch })(callOptions("llama3.3"));

  assert.equal(turn.stopReason, "tool_use");
  assert.equal(turn.toolCalls.length, 1);
});

test("openai: message.refusal ergibt stop_reason refusal mit der Erklärung", async () => {
  const server = fakeServer({ message: { content: null, refusal: "Dabei kann ich nicht helfen." }, finishReason: "stop" });

  const turn = await createOpenAICaller({ baseURL: COMPATIBLE, fetch: server.fetch })(callOptions("m"));

  assert.equal(turn.stopReason, "refusal");
  assert.deepEqual(turn.stopDetails, { category: null, explanation: "Dabei kann ich nicht helfen." });
  assert.equal(turn.text, "");
  assert.equal(turn.toolCalls.length, 0);
  assert.deepEqual(turn.content, [{ type: "openai_message", message: { role: "assistant", content: null } }], "refusal bleibt aus dem Verlauf");
});

test("openai: usage — Eingabe ohne Cache, Cache gelesen, Ausgabe; ohne usage 0 Tokens und als fehlend markiert", async () => {
  const server = fakeServer(
    {
      message: { content: "ok" },
      usage: { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280, prompt_tokens_details: { cached_tokens: 1024 } },
    },
    { message: { content: "ok" }, usage: null },
  );
  const call = createOpenAICaller({ baseURL: COMPATIBLE, fetch: server.fetch });

  assert.deepEqual((await call(callOptions("m"))).usage, { in: 176, out: 80, cacheRead: 1024, cacheWrite: 0 });
  // Nothing measured: the counts stay numbers for the token budget, the flag keeps the cost unknown
  assert.deepEqual((await call(callOptions("m"))).usage, { in: 0, out: 0, cacheRead: 0, cacheWrite: 0, missing: true });
});

test("openai: eine Kostenangabe des Anbieters (usage.cost wie bei OpenRouter) kommt mit; ohne sie oder unbrauchbar keine", async () => {
  const server = fakeServer(
    { message: { content: "ok" }, usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cost: 0.00042 } },
    { message: { content: "ok" }, usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } },
    { message: { content: "ok" }, usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cost: "0.1" } },
  );
  const call = createOpenAICaller({ baseURL: COMPATIBLE, fetch: server.fetch });
  assert.equal((await call(callOptions("m"))).reportedCostUsd, 0.00042);
  assert.equal((await call(callOptions("m"))).reportedCostUsd, undefined);
  assert.equal((await call(callOptions("m"))).reportedCostUsd, undefined, "nur eine Zahl zählt");
});

test("openai: content ist ein Block openai_message nur mit role, content und tool_calls", async () => {
  const server = fakeServer({
    message: {
      content: "Ich leite weiter.",
      refusal: null,
      annotations: [{ type: "url_citation", url_citation: { url: "https://example.de" } }],
      reasoning_content: "Gedankengang des Modells",
      audio: null,
      tool_calls: [
        { index: 0, id: "call_1", type: "function", function: { name: "mail__forward", arguments: '{"to":"a@example.de"}' } },
      ],
    },
    finishReason: "tool_calls",
  });

  const turn = await createOpenAICaller({ baseURL: COMPATIBLE, fetch: server.fetch })(callOptions("m"));

  assert.deepEqual(turn.content, [
    {
      type: "openai_message",
      message: {
        role: "assistant",
        content: "Ich leite weiter.",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "mail__forward", arguments: '{"to":"a@example.de"}' } }],
      },
    },
  ]);
  assert.equal(turn.text, "Ich leite weiter.");
  assert.equal(turn.thinking, undefined);
});

test("openai: Verlauf — die Assistenten-Nachricht geht unverändert zurück, Ergebnisse als role tool", async () => {
  const toolCalls = [
    { id: "call_1", type: "function", function: { name: "mail__forward", arguments: '{"to":"buchhaltung@example.de"}' } },
    { id: "call_2", type: "function", function: { name: "storage__save_attachments", arguments: '{"folder":"Rechnungen"}' } },
  ];
  const server = fakeServer(
    { message: { content: null, tool_calls: toolCalls }, finishReason: "tool_calls" },
    { message: { content: "Erledigt." }, finishReason: "stop" },
  );
  const call = createOpenAICaller({ baseURL: COMPATIBLE, fetch: server.fetch });

  const first = await call(callOptions("m"));
  const assistant = { role: "assistant", content: null, tool_calls: toolCalls };
  assert.deepEqual(first.content, [{ type: "openai_message", message: assistant }]);

  const second = await call(
    callOptions("m", {
      messages: [
        { role: "user", content: "Datenblock" },
        { role: "assistant", content: first.content },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "call_1", content: '{"ok":true,"summary":"weitergeleitet"}' },
            { type: "tool_result", tool_use_id: "call_2", content: '{"ok":false,"error":"Ordner fehlt"}', is_error: true },
          ],
        },
      ],
    }),
  );

  assert.deepEqual(server.requests[1]?.body.messages, [
    { role: "system", content: "SYSTEM-PROMPT" },
    { role: "user", content: "Datenblock" },
    assistant,
    { role: "tool", tool_call_id: "call_1", content: '{"ok":true,"summary":"weitergeleitet"}' },
    { role: "tool", tool_call_id: "call_2", content: '{"ok":false,"error":"Ordner fehlt"}' },
  ]);
  assert.equal(second.stopReason, "end_turn");
  assert.equal(second.text, "Erledigt.");
});

test("toChatMessages: Text-Blöcke, Text-Verlauf und Ergebnisse ohne String-Inhalt", () => {
  const out = toChatMessages("S", [
    { role: "user", content: [{ type: "text", text: "Hallo" }] },
    { role: "assistant", content: "Vorher als Text" },
    { role: "assistant", content: [{ type: "text", text: "Antwort" }, { type: "thinking", thinking: "x", signature: "y" }] },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: "Ergebnis" }] },
        { type: "tool_result", tool_use_id: "c2" },
      ],
    },
  ]);

  assert.deepEqual(out, [
    { role: "system", content: "S" },
    { role: "user", content: "Hallo" },
    { role: "assistant", content: "Vorher als Text" },
    { role: "assistant", content: "Antwort" },
    { role: "tool", tool_call_id: "c1", content: '[{"type":"text","text":"Ergebnis"}]' },
    { role: "tool", tool_call_id: "c2", content: "null" },
  ]);
});

test("openai: Schlüssel als Bearer; ohne Schlüssel ein Platzhalter statt OPENAI_API_KEY aus der Umgebung", async () => {
  const withKey = fakeServer({ message: { content: "ok" } });
  await createOpenAICaller({ apiKey: "sk-test", baseURL: "https://api.openai.com/v1", fetch: withKey.fetch })(callOptions("gpt-5.2"));
  assert.equal(withKey.requests[0]?.headers.get("authorization"), "Bearer sk-test");

  const stray = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "sk-aus-der-umgebung";
  try {
    const local = fakeServer({ message: { content: "ok" } });
    const turn = await createOpenAICaller({ baseURL: "http://localhost:11434/v1", fetch: local.fetch })(callOptions("llama3.3"));
    assert.equal(turn.text, "ok", "ohne Schlüssel geht die Anfrage trotzdem durch");
    const auth = local.requests[0]?.headers.get("authorization") ?? "";
    assert.match(auth, /^Bearer \S+$/);
    assert.ok(!auth.includes("sk-aus-der-umgebung"), "kein Schlüssel aus der Umgebung");
  } finally {
    if (stray === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = stray;
  }
});

test("openai: eine Antwort ohne choices ist ein Fehler", async () => {
  const server = fakeServer({ choices: [] });
  await assert.rejects(createOpenAICaller({ baseURL: COMPATIBLE, fetch: server.fetch })(callOptions("m")), /keine Auswahl/);
});

test("openai: Verlauf behält Zusatzfelder des Anbieters (Gedanken-Signaturen), lässt Anzeige- und Denktext weg", async () => {
  const server = fakeServer({
    message: {
      content: null,
      reasoning_content: "nur Anzeige, DeepSeek nimmt das nicht zurück",
      reasoning_details: [{ type: "reasoning.encrypted", data: "sig-1" }],
      annotations: [],
      tool_calls: [
        {
          index: 0,
          id: "call_1",
          type: "function",
          function: { name: "mail__move", arguments: '{"folder":"Archiv"}' },
          extra_content: { google: { thought_signature: "abc" } },
        },
      ],
    },
    finishReason: "tool_calls",
  });

  const turn = await createOpenAICaller({ baseURL: COMPATIBLE, fetch: server.fetch })(callOptions("gemini-test"));

  assert.deepEqual(turn.content, [
    {
      type: "openai_message",
      message: {
        role: "assistant",
        content: null,
        reasoning_details: [{ type: "reasoning.encrypted", data: "sig-1" }],
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "mail__move", arguments: '{"folder":"Archiv"}' },
            extra_content: { google: { thought_signature: "abc" } },
          },
        ],
      },
    },
  ]);
});

test("openai: Claude-Modelle bekommen Cache-Breakpoints an System und letzter Nachricht, andere keine", async () => {
  const toolCalls = [
    { id: "call_1", type: "function", function: { name: "mail__move", arguments: "{}" } },
    { id: "call_2", type: "function", function: { name: "mail__move", arguments: '{"folder":"Archiv"}' } },
  ];
  const history: ModelCallOptions["messages"] = [
    { role: "user", content: "Datenblock" },
    { role: "assistant", content: [{ type: "openai_message", message: { role: "assistant", content: null, tool_calls: toolCalls } }] },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "call_1", content: '{"ok":true}' },
        { type: "tool_result", tool_use_id: "call_2", content: '{"ok":true,"moved":1}' },
      ],
    },
  ];
  const before = JSON.stringify(history);
  const server = fakeServer({ message: { content: "ok" } });
  const call = createOpenAICaller({ apiKey: "k", baseURL: "https://router.eu.requesty.ai/v1", fetch: server.fetch });
  const cc = { type: "ephemeral" };

  // The first turn: the item is the last message
  await call(callOptions("anthropic/claude-haiku-5-5"));
  assert.deepEqual(server.requests[0]?.body.messages, [
    { role: "system", content: [{ type: "text", text: "SYSTEM-PROMPT", cache_control: cc }] },
    { role: "user", content: [{ type: "text", text: "Datenblock", cache_control: cc }] },
  ]);

  // A later turn: only the last tool result carries the breakpoint, the rest goes as before
  await call(callOptions("bedrock/claude-haiku-5-5@eu-central-1", { messages: history }));
  assert.deepEqual(server.requests[1]?.body.messages, [
    { role: "system", content: [{ type: "text", text: "SYSTEM-PROMPT", cache_control: cc }] },
    { role: "user", content: "Datenblock" },
    { role: "assistant", content: null, tool_calls: toolCalls },
    { role: "tool", tool_call_id: "call_1", content: '{"ok":true}' },
    { role: "tool", tool_call_id: "call_2", content: [{ type: "text", text: '{"ok":true,"moved":1}', cache_control: cc }] },
  ]);
  assert.equal(JSON.stringify(history), before, "der Verlauf des Laufs ist nicht verändert");

  // Other models cache on their own: no breakpoint anywhere
  await call(callOptions("openai/gpt-5.2", { messages: history }));
  await call(callOptions("google/gemini-3-pro", { messages: history }));
  for (const req of server.requests.slice(2)) assert.equal(JSON.stringify(req.body).includes("cache_control"), false);
});

test("openai: cache_control unter models schaltet die Breakpoints für ein Modell ein oder aus", async () => {
  const server = fakeServer({ message: { content: "ok" } });
  const call = createOpenAICaller({
    baseURL: "http://localhost:4000/v1",
    fetch: server.fetch,
    cacheModels: new Map([
      ["smart", true],
      ["claude-sonnet-5-5", false],
    ]),
  });
  await call(callOptions("smart")); // an alias at LiteLLM that routes to Claude
  await call(callOptions("claude-sonnet-5-5")); // a gateway that refuses the field
  assert.equal(JSON.stringify(server.requests[0]?.body).match(/cache_control/g)?.length, 2);
  assert.equal(JSON.stringify(server.requests[1]?.body).includes("cache_control"), false);
});

test("openai: geschriebene Cache-Tokens nach OpenRouter, Requesty und LiteLLM; die Eingabe zählt ohne sie", async () => {
  const server = fakeServer(
    // Requesty (measured 2026-12-10)
    { message: { content: "ok" }, usage: { prompt_tokens: 4301, completion_tokens: 186, total_tokens: 4487, prompt_tokens_details: { cached_tokens: 3674, caching_tokens: 625 }, cost: 0.00021119 } },
    // OpenRouter
    { message: { content: "ok" }, usage: { prompt_tokens: 10339, completion_tokens: 60, total_tokens: 10399, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 10318 } } },
    // LiteLLM
    { message: { content: "ok" }, usage: { prompt_tokens: 2006, completion_tokens: 300, total_tokens: 2306, prompt_tokens_details: { cached_tokens: 0 }, cache_creation_input_tokens: 1920 } },
  );
  const call = createOpenAICaller({ baseURL: COMPATIBLE, fetch: server.fetch });
  const requesty = await call(callOptions("anthropic/claude-haiku-5-5"));
  assert.deepEqual(requesty.usage, { in: 2, out: 186, cacheRead: 3674, cacheWrite: 625 });
  assert.equal(requesty.reportedCostUsd, 0.00021119);
  assert.deepEqual((await call(callOptions("anthropic/claude-haiku-5-5"))).usage, { in: 21, out: 60, cacheRead: 0, cacheWrite: 10318 });
  assert.deepEqual((await call(callOptions("claude-haiku-5-5"))).usage, { in: 86, out: 300, cacheRead: 0, cacheWrite: 1920 });
  assert.equal(cacheWrites(undefined), 0);
  assert.equal(cacheWrites({ prompt_tokens_details: { cache_write_tokens: "12" } }), 0, "nur Zahlen zählen");
});
