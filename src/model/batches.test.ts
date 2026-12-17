// Batches in the model layer: the Message Batches API through
// the official SDK against a fake server — what a create sends, that it is never
// retried, how its errors read, the results as JSONL, the list since a moment —
// and the router's way into batches: which providers offer it, that a batch
// request equals the interactive one (without streaming and without the
// server-side fallback), and that a turn through a batch costs half the price
// table (or the provider's batch_discount) and says what that saved.

import { strict as assert } from "node:assert";
import test from "node:test";
import { anthropicBatchClient, BatchCreateError, requestsIn } from "./batches.js";
import { ModelRouter } from "./router.js";
import type { ModelCallOptions } from "./types.js";
import type { Provider } from "../registry/schema.js";
import { FakeAnthropic, textAnswer, toolUse } from "../testing/fake-anthropic.js";

const OPTS: ModelCallOptions = {
  model: "claude-sonnet-5",
  system: "Du bist ein Test.",
  tools: [
    { name: "mail.move", description: "Verschieben", input_schema: { type: "object", properties: { folder: { type: "string" } } } },
    { name: "mail.forward", description: "Weiterleiten", input_schema: { type: "object", properties: { to: { type: "string" } } } },
  ],
  messages: [{ role: "user", content: "Bitte weiterleiten." }],
  maxTokens: 4000,
  effort: "medium",
};

function conn(fake: FakeAnthropic) {
  return { apiKey: "sk-ant-test", baseURL: "https://api.anthropic.com", fetch: fake.fetch };
}

test("Stapel-Client: anlegen, abfragen, Ergebnisse als JSONL, abbrechen, Liste seit einem Zeitpunkt", async () => {
  const fake = new FakeAnthropic({
    manual: true,
    answer: () => textAnswer("Fertig."),
    outcome: (id) => (id.endsWith("_2") ? "errored" : id.endsWith("_3") ? "expired" : "succeeded"),
  });
  const client = anthropicBatchClient(conn(fake));
  const params = { model: "claude-sonnet-5", max_tokens: 100, messages: [{ role: "user" as const, content: "Hallo" }] };
  const info = await client.create([
    { custom_id: "run-a_main_1", params },
    { custom_id: "run-b_main_2", params },
    { custom_id: "run-c_main_3", params },
  ]);
  assert.equal(info.status, "in_progress");
  assert.equal(requestsIn(info), 3);
  assert.deepEqual(fake.submitted, ["run-a_main_1", "run-b_main_2", "run-c_main_3"]);
  const sent = fake.list()[0]!.requests[0]!;
  assert.deepEqual(sent, { custom_id: "run-a_main_1", params }, "die Anfrage geht so, wie sie gegeben wurde");

  assert.equal((await client.retrieve(info.id)).status, "in_progress");
  fake.end(info.id);
  const ended = await client.retrieve(info.id);
  assert.deepEqual([ended.status, ended.counts.succeeded, ended.counts.errored, ended.counts.expired], ["ended", 1, 1, 1]);
  const results = [];
  for await (const r of client.results(info.id)) results.push(r);
  assert.deepEqual(
    results.map((r) => [r.custom_id, r.type]),
    [
      ["run-a_main_1", "succeeded"],
      ["run-b_main_2", "errored"],
      ["run-c_main_3", "expired"],
    ],
  );
  const ok = results[0];
  assert.ok(ok?.type === "succeeded");
  assert.deepEqual((ok.message as { content: unknown }).content, [{ type: "text", text: "Fertig." }]);
  const bad = results[1];
  assert.ok(bad?.type === "errored");
  assert.deepEqual(bad.error, { type: "invalid_request_error", message: "fake error" });

  // Cancel: a second batch, still in progress
  const second = await client.create([{ custom_id: "run-d_main_1", params }]);
  const cancelled = await client.cancel(second.id);
  assert.equal(cancelled.counts.canceled, 1);

  // Since a moment: newest first, the walk stops at older ones
  const since = await client.createdSince(new Date(Date.now() - 60_000).toISOString());
  assert.deepEqual(since.map((b) => b.id), [second.id, info.id]);
  assert.deepEqual(await client.createdSince(new Date(Date.now() + 60_000).toISOString()), []);
});

test("Stapel-Client: ein Anlegen wird nie wiederholt; 4xx abgelehnt, 429 später, 408, 5xx und ohne Antwort unklar", async () => {
  const cases: Array<{ status: number; type: string; kind: BatchCreateError["kind"] }> = [
    { status: 400, type: "invalid_request_error", kind: "refused" },
    { status: 413, type: "request_too_large", kind: "refused" },
    { status: 429, type: "rate_limit_error", kind: "retry" },
    { status: 408, type: "timeout_error", kind: "unclear" },
    { status: 500, type: "api_error", kind: "unclear" },
    { status: 529, type: "overloaded_error", kind: "unclear" },
  ];
  for (const c of cases) {
    const fake = new FakeAnthropic({ answer: () => textAnswer("x"), create: () => ({ status: c.status, type: c.type }) });
    const client = anthropicBatchClient(conn(fake));
    const err = await client.create([{ custom_id: "r_main_1", params: { model: "m", max_tokens: 1, messages: [] } }]).then(
      () => null,
      (e: unknown) => e,
    );
    assert.ok(err instanceof BatchCreateError, `${c.status}: ein BatchCreateError`);
    assert.deepEqual([err.kind, err.type], [c.kind, c.type], String(c.status));
    assert.equal(fake.calls.filter((x) => x.method === "POST").length, 1, `${c.status}: genau ein Versuch, kein zweiter Stapel`);
  }
  // No answer at all (the connection broke): the batch may exist
  let posts = 0;
  const client = anthropicBatchClient({
    apiKey: "sk-ant-test",
    baseURL: "https://api.anthropic.com",
    fetch: (async () => {
      posts++;
      throw new TypeError("fetch failed");
    }) as typeof fetch,
  });
  const err = await client.create([{ custom_id: "r_main_1", params: { model: "m", max_tokens: 1, messages: [] } }]).then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(err instanceof BatchCreateError && err.kind === "unclear");
  assert.equal(posts, 1, "ohne Antwort kein zweiter Versuch");
});

function router(fake: FakeAnthropic, opts: { baseUrl?: string; providers?: Provider[] } = {}) {
  return new ModelRouter({
    registry: { listProviders: async () => (opts.providers ?? []).map((spec) => ({ name: spec.name, spec })) } as never,
    env: { apiKey: "sk-ant-test", baseUrl: opts.baseUrl ?? "https://api.anthropic.com" },
    fetch: fake.fetch,
    environment: { STAPEL_KEY: "sk-ant-stapel", REQUESTY_KEY: "rq-test" },
  });
}

test("Router: Stapel bei Anthropic direkt und bei batch: true, nicht bei Requesty oder OpenAI-kompatibel", async () => {
  const fake = new FakeAnthropic({ answer: () => textAnswer("x") });
  const providers: Provider[] = [
    { name: "stapel", kind: "anthropic", base_url: "https://proxy.example.com", api_key: "${env:STAPEL_KEY}", batch: true },
    { name: "requesty", kind: "anthropic", base_url: "https://router.requesty.ai/v1", api_key: "${env:REQUESTY_KEY}" },
    { name: "direkt", kind: "anthropic", base_url: "https://api.anthropic.com", api_key: "${env:STAPEL_KEY}" },
    { name: "oai", kind: "openai", base_url: "https://openai.example.com/v1", api_key: "${env:REQUESTY_KEY}" },
  ];
  const r = router(fake, { providers });
  await r.refresh();
  const lane = (provider?: string) => {
    const res = r.resolve(provider ? { provider, name: "claude-sonnet-5" } : undefined, "claude-sonnet-5");
    return res && !("error" in res) ? res.batch : undefined;
  };
  assert.equal(lane()?.provider, "", "die Standard-Anbindung ist Anthropic direkt");
  assert.equal(lane("stapel")?.provider, "stapel");
  assert.equal(lane("direkt")?.provider, "direkt");
  assert.equal(lane("requesty"), undefined);
  assert.equal(lane("oai"), undefined);
  assert.deepEqual(
    r.describe().map((row) => [row.name, row.batch]),
    [
      ["", true],
      ["stapel", true],
      ["requesty", false],
      ["direkt", true],
      ["oai", false],
    ],
  );
  assert.equal(r.batchClient("requesty"), null);
  assert.equal(r.batchClient("oai"), null);
  assert.ok(r.batchClient("stapel"));
  // The default connection through Requesty offers none
  const viaRequesty = router(fake, { baseUrl: "https://router.requesty.ai/v1" });
  const res = viaRequesty.resolve(undefined, "claude-sonnet-5");
  assert.ok(res && !("error" in res) && res.batch === undefined);
  assert.equal(viaRequesty.batchClient(""), null);
});

test("Router: die Stapelanfrage gleicht der interaktiven, ohne Streaming und ohne serverseitigen Fallback", async () => {
  const fake = new FakeAnthropic({ answer: () => textAnswer("x") });
  const r = router(fake);
  for (const model of ["claude-sonnet-5", "claude-opus-5-5"]) {
    const res = r.resolve({ name: model }, model);
    assert.ok(res && !("error" in res) && res.batch);
    const opts = { ...OPTS, model };
    await res.call(opts);
    const { stream, betas, fallbacks, ...interactive } = fake.interactive.at(-1)!;
    assert.equal(stream, true);
    const params = res.batch.params(opts);
    assert.deepEqual(params, interactive, `${model}: dieselbe Anfrage`);
    assert.ok(!("stream" in params) && !("fallbacks" in params) && !("betas" in params), `${model}: kein Streaming, kein Fallback`);
    if (model === "claude-opus-5-5") assert.equal(fallbacks, "default", "interaktiv mit dem Fallback, im Stapel ohne");
    else assert.equal(fallbacks, undefined);
    void betas;
    // Prompt caching as interactive: the system prompt and the history carry their breakpoints
    assert.match(JSON.stringify(params.system), /cache_control/);
    assert.deepEqual(
      (params.tools ?? []).map((t) => (t as { name: string }).name),
      ["mail__forward", "mail__move"],
    );
  }
});

test("Router: ein Durchgang aus dem Stapel kostet die Hälfte der Preistabelle (oder batch_discount) und nennt die Ersparnis", async () => {
  const fake = new FakeAnthropic({ answer: () => textAnswer("x") });
  const prices = { "claude-sonnet-5": { input: 2, output: 10 } };
  const r = router(fake, {
    providers: [
      { name: "direkt", kind: "anthropic", base_url: "https://api.anthropic.com", api_key: "${env:STAPEL_KEY}", prices },
      { name: "rabatt", kind: "anthropic", base_url: "https://proxy.example.com", api_key: "${env:STAPEL_KEY}", prices, batch: true, batch_discount: 0.3 },
    ],
  });
  await r.refresh();
  const message = { ...toolUse("tu_1", "mail.forward", { to: "a@example.de" }), model: "claude-sonnet-5", usage: { input_tokens: 1_000_000, output_tokens: 100_000 } };
  const full = 2 + 1; // 1M input at 2 USD, 100k output at 10 USD per million
  const lane = (provider: string) => {
    const res = r.resolve({ provider, name: "claude-sonnet-5" }, "claude-sonnet-5");
    assert.ok(res && !("error" in res) && res.batch);
    return res.batch;
  };
  const half = lane("direkt").turn(message, "claude-sonnet-5");
  assert.equal(half.costUsd, full * 0.5);
  assert.equal(half.savedUsd, full * 0.5);
  assert.deepEqual([half.provider, half.model, half.stopReason], ["direkt", "claude-sonnet-5", "tool_use"]);
  assert.deepEqual(half.toolCalls, [{ id: "tu_1", name: "mail.forward", args: { to: "a@example.de" } }], "Ergandos Namen");
  assert.deepEqual(half.usage, { in: 1_000_000, out: 100_000, cacheRead: 0, cacheWrite: 0 });
  const less = lane("rabatt").turn(message, "claude-sonnet-5");
  assert.ok(Math.abs((less.costUsd ?? 0) - full * 0.3) < 1e-9);
  assert.ok(Math.abs((less.savedUsd ?? 0) - full * 0.7) < 1e-9);
  // Without a price table the cost stays unknown, as interactive
  const plain = router(fake).resolve(undefined, "claude-sonnet-5");
  assert.ok(plain && !("error" in plain) && plain.batch);
  const unpriced = plain.batch.turn(message, "claude-sonnet-5");
  assert.deepEqual([unpriced.costUsd, unpriced.savedUsd], [undefined, undefined]);
});
