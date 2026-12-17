// Tests for model providers at the runner level, without
// network: every HTTP call goes to a fake fetch.
// - End to end over an OpenAI-compatible fake server: the demo agent
//   buchhaltung files, forwards and archives an invoice; the run records the
//   provider, the model and the cost from the provider's price table.
// - Without a matching price the cost stays unknown (null); without usage from
//   the provider as well, never 0.
// - After Anthropic's server-side fallback the run names every model that answered.
// - Thinking off on a default model that cannot do it fails the run readably,
//   before any request.
// - Without any model connection the run escalates instead of acting by rule;
//   a provider that cannot serve escalates even where the demo heuristic may run.
// - The agent's thinking, display and effort reach the model call.
// - When a fallback answers, the run names the provider that did the work.

import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as yaml from "js-yaml";
import { Runner, type RunnerDeps } from "./runner.js";
import { jobFromAgent, type Job } from "./jobs.js";
import { thinkingParams } from "../model/anthropic.js";
import { effortRank, modelSupport } from "../model/capabilities.js";
import { ModelRouter, type Resolution } from "../model/router.js";
import type { Effort, ModelCallOptions, ModelTurn } from "../model/types.js";
import type { ModelOverride } from "../registry/index.js";
import type { RunRow, StateStore } from "../core/store.js";
import type { MailMessage, RunResult } from "../core/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerMailTools } from "../tools/mail.js";
import { registerStorageTools } from "../tools/storage.js";
import { registerNotifyTools } from "../tools/notify.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { DEMO } from "../scripts/seed-demo-mailbox.js";
import { makeTestRegistry, type TestRegistry } from "../testing/registry.js";

// ---------- Fixtures ----------

const repo = (path: string): string => fileURLToPath(new URL(`../../${path}`, import.meta.url));

function demoYaml(path: string): Record<string, unknown> {
  return yaml.load(readFileSync(repo(path), "utf8")) as Record<string, unknown>;
}

/** The demo agent buchhaltung with `model`; `triggerModel` overrides it in the trigger rechnungen. */
function buchhaltung(model: Record<string, unknown>, triggerModel?: Record<string, unknown>): Record<string, unknown> {
  const agent = demoYaml("demo/de/agents/buchhaltung.yaml");
  const triggers = agent.triggers as Array<Record<string, unknown>>;
  if (triggerModel) triggers[0] = { ...triggers[0], model: triggerModel };
  return { ...agent, model };
}

/** A demo mail, optionally under another ID (an agent takes every item once). */
function demoMail(id: string, as = id): MailMessage {
  const m = DEMO.find((d) => d.id === id);
  if (!m) throw new Error(`Demo-Mail ${id} fehlt`);
  return { ...structuredClone(m), id: as };
}

function endTurn(): ModelTurn {
  const text = "Ergebnis: erledigt.";
  return { stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 10, out: 5 } };
}

interface Env {
  dir: string;
  t: TestRegistry;
  store: StateStore;
  mail: FakeMailAdapter;
  tools: ToolRegistry;
  ablageRoot: string;
  deps: RunnerDeps;
}

/** Test registry with the demo mailbox as source, its store, a fake mailbox and the tools. */
async function makeEnv(): Promise<Env> {
  const dir = mkdtempSync(join(tmpdir(), "ergando-providers-"));
  const t = await makeTestRegistry();
  const mail = new FakeMailAdapter(join(dir, "mailbox"));
  const ablageRoot = join(dir, "ablage");
  const tools = new ToolRegistry();
  registerMailTools(tools);
  registerStorageTools(tools, ablageRoot);
  registerNotifyTools(tools);
  const deps: RunnerDeps = { mail, store: t.store, ablageRoot, model: "default-model", log: () => {} };
  const env: Env = { dir, t, store: t.store, mail, tools, ablageRoot, deps };
  const source = await t.registry.saveSource(demoYaml("demo/de/sources/demo-postfach.yaml"));
  if (!source.ok) {
    await cleanup(env);
    assert.fail(`demo source refused: ${JSON.stringify(source)}`);
  }
  return env;
}

async function cleanup(env: Env): Promise<void> {
  await env.t.cleanup();
  rmSync(env.dir, { recursive: true, force: true });
}

/** Saves the agent through the registry, which checks its model, and returns the job of the trigger rechnungen. */
async function savedJob(env: Env, spec: Record<string, unknown>): Promise<Job> {
  const saved = await env.t.registry.saveAgent(spec);
  if (!saved.ok) assert.fail(`agent refused: ${JSON.stringify(saved)}`);
  return jobFromAgent(saved.record.spec, "rechnungen", saved.record.version);
}

/** A router over the test registry: no default connection (no key), every HTTP call to `fetchImpl`. */
async function routerFor(env: Env, fetchImpl: typeof fetch, log?: (line: string) => void): Promise<ModelRouter> {
  const router = new ModelRouter({
    registry: env.t.registry,
    env: { apiKey: "", baseUrl: "https://api.anthropic.com" },
    fetch: fetchImpl,
    environment: {},
    ...(log ? { log } : {}),
  });
  await router.refresh();
  return router;
}

async function runOf(env: Env, result: RunResult): Promise<RunRow> {
  const run = await env.store.getRun(result.runId ?? "");
  assert.ok(run, "the run has no row");
  return run;
}

// ---------- OpenAI-compatible fake server ----------

interface Completion {
  message: {
    role: "assistant";
    content: string | null;
    tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  };
  finish_reason: "stop" | "tool_calls";
  /** null: the server sends no usage at all, as some compatible servers do */
  usage: { prompt: number; cached: number; completion: number } | null;
}

function toolCall(id: string, name: string, args: string, usage: Completion["usage"]): Completion {
  return {
    message: { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: args } }] },
    finish_reason: "tool_calls",
    usage,
  };
}

function finalText(text: string, usage: Completion["usage"]): Completion {
  return { message: { role: "assistant", content: text }, finish_reason: "stop", usage };
}

interface Captured {
  url: string;
  body: Record<string, unknown>;
}

/**
 * OpenAI-compatible fake servers, one per base URL: each answers with its
 * scripted completions in order, or with 503 to every request ("unavailable").
 * Every request is recorded. No answer invites the SDK to retry
 * (x-should-retry: false), so a failure shows at once.
 */
function fakeOpenAI(servers: Record<string, readonly Completion[] | "unavailable">): {
  fetch: typeof fetch;
  requests: Captured[];
} {
  const requests: Captured[] = [];
  const served = new Map<string, number>();
  const reply = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", "x-should-retry": "false" },
    });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    requests.push({ url, body });
    const base = Object.keys(servers).find((b) => url === `${b}/chat/completions`);
    const script = base === undefined ? undefined : servers[base];
    if (base === undefined || script === undefined) return reply(404, { error: { message: `unexpected request ${url}` } });
    if (script === "unavailable") return reply(503, { error: { message: "überlastet", type: "server_error" } });
    const n = served.get(base) ?? 0;
    served.set(base, n + 1);
    const next = script[n];
    if (!next) return reply(500, { error: { message: `no completion ${n + 1} scripted for ${base}` } });
    return reply(200, {
      id: `chatcmpl-${n + 1}`,
      object: "chat.completion",
      created: 1_765_000_000,
      model: body.model,
      choices: [{ index: 0, message: next.message, logprobs: null, finish_reason: next.finish_reason }],
      ...(next.usage
        ? {
            usage: {
              prompt_tokens: next.usage.prompt,
              completion_tokens: next.usage.completion,
              total_tokens: next.usage.prompt + next.usage.completion,
              prompt_tokens_details: { cached_tokens: next.usage.cached },
            },
          }
        : {}),
    });
  }) as typeof fetch;
  return { fetch: fetchImpl, requests };
}

/** US dollars per million tokens, as in a provider's price table. */
interface PriceRow {
  input: number;
  output: number;
  cache_read: number;
}

/** What the scripted completions cost: uncached input, output and cache reads at the provider's prices. */
function costOf(completions: readonly Completion[], price: PriceRow): number {
  let total = 0;
  for (const { usage } of completions) {
    if (!usage) throw new Error("costOf: a completion without usage has no known cost");
    const uncached = usage.prompt - usage.cached;
    total += (uncached * price.input + usage.completion * price.output + usage.cached * price.cache_read) / 1_000_000;
  }
  return total;
}

function assertCost(actual: number | null, expected: number): void {
  assert.equal(typeof actual, "number", `cost ${String(actual)}, expected ${expected}`);
  assert.ok(Math.abs((actual ?? Number.NaN) - expected) < 1e-12, `cost ${String(actual)}, expected ${expected}`);
}

const BASE = "http://localhost:11434/v1";
const CHAT = `${BASE}/chat/completions`;

/** What the model does with invoice m-001: file it, forward it, archive it, report. */
const INVOICE: readonly Completion[] = [
  // Arguments with spaces: they go back byte for byte, not re-serialized
  toolCall("call_ablage", "storage__save_attachments", '{ "folder": "rechnungen" }', { prompt: 1200, cached: 0, completion: 40 }),
  toolCall("call_weiter", "mail__forward", '{"to":"buchhaltung@example.de"}', { prompt: 1450, cached: 1000, completion: 30 }),
  toolCall("call_archiv", "mail__move", '{"folder":"Archiv/Buchhaltung"}', { prompt: 1700, cached: 1400, completion: 25 }),
  finalText("Ergebnis: Rechnung RE-2026-0847 abgelegt, an die Buchhaltung weitergeleitet und archiviert.", {
    prompt: 1900,
    cached: 1600,
    completion: 60,
  }),
];

/** Saves the provider `spec` (served at BASE), puts the demo agent on it and runs invoice m-001 with the scripted completions. */
async function runInvoice(
  env: Env,
  spec: Record<string, unknown>,
  script: readonly Completion[] = INVOICE,
): Promise<{ result: RunResult; run: RunRow; requests: Captured[] }> {
  assert.ok((await env.t.registry.saveProvider(spec)).ok);
  const job = await savedJob(env, buchhaltung({ provider: spec.name, name: "gpt-test" }));
  const server = fakeOpenAI({ [BASE]: script });
  const router = await routerFor(env, server.fetch);
  // No demo heuristic: it would file, forward and archive the invoice just the same
  const runner = new Runner(
    { ...env.deps, resolveModel: (m) => router.resolve(m, "default-model"), demoHeuristic: false },
    env.tools,
  );
  const msg = demoMail("m-001");
  await env.mail.seed(msg);
  const result = await runner.processMail(job, msg);
  return { result, run: await runOf(env, result), requests: server.requests };
}

// ---------- Tests ----------

test("OpenAI-kompatibel Ende zu Ende: Rechnung ablegen, weiterleiten, archivieren — der Lauf nennt Anbindung, Modell und Kosten", async () => {
  const env = await makeEnv();
  try {
    const price: PriceRow = { input: 2.5, output: 10, cache_read: 0.25 };
    const { result, run, requests } = await runInvoice(env, {
      name: "lokal",
      kind: "openai",
      base_url: BASE,
      prices: { "gpt-test": price },
    });

    assert.equal(result.status, "ok");
    assert.equal(requests.length, 4, "one chat completion per turn");
    assert.ok(requests.every((r) => r.url === CHAT), `requests went elsewhere: ${requests.map((r) => r.url).join(", ")}`);
    assert.equal(requests[0]?.body.model, "gpt-test");
    assert.equal(requests[0]?.body.reasoning_effort, undefined, "the provider declares no effort for the model");
    // Only the trigger's tools, as functions under their wire names
    assert.deepEqual(
      (requests[0]?.body.tools as Array<{ function: { name: string } }>).map((t) => t.function.name),
      ["mail__forward", "mail__move", "notify__escalate", "notify__log", "storage__save_attachments"],
    );

    // The run row
    assert.equal(run.status, "succeeded");
    assert.equal(run.provider, "lokal");
    assert.equal(run.model, "gpt-test");
    assertCost(run.cost_usd, costOf(INVOICE, price)); // 0.008175 USD
    assert.equal(run.tokens_in, 1200 + 450 + 300 + 300, "uncached input only");
    assert.equal(run.tokens_out, 40 + 30 + 25 + 60);

    // The work: attachment filed, forward only to the accounting address, original archived
    const mailbox = join(env.dir, "mailbox");
    assert.ok(existsSync(join(env.ablageRoot, "rechnungen", "RE-2026-0847.pdf")));
    assert.deepEqual(readdirSync(mailbox).filter((d) => d.startsWith("_sent_")), ["_sent_buchhaltung"]);
    const sent = readdirSync(join(mailbox, "_sent_buchhaltung"));
    assert.equal(sent.length, 1);
    const forwarded = JSON.parse(readFileSync(join(mailbox, "_sent_buchhaltung", sent[0] ?? ""), "utf8")) as MailMessage;
    assert.deepEqual(forwarded.to, ["buchhaltung@example.de"]);
    assert.ok(existsSync(join(mailbox, "Archiv_Buchhaltung", "m-001.json")));
    assert.ok(!existsSync(join(mailbox, "INBOX", "m-001.json")));

    // The history: every request hands the earlier assistant messages back unchanged
    const assistant = (r: Captured | undefined): unknown[] =>
      ((r?.body.messages ?? []) as Array<{ role: string }>).filter((m) => m.role === "assistant");
    assert.deepEqual(assistant(requests[1]), [INVOICE[0]?.message]);
    assert.deepEqual(assistant(requests[3]), INVOICE.slice(0, 3).map((c) => c.message));
    const second = (requests[1]?.body.messages ?? []) as Array<Record<string, unknown>>;
    assert.equal(second.at(-1)?.role, "tool");
    assert.equal(second.at(-1)?.tool_call_id, "call_ablage");

    // Every turn shows its cost
    const turns = result.events.filter((e) => e.tool === "agent.turn");
    assert.equal(turns.length, 4);
    for (const turn of turns) assert.match(turn.detail, /· \d+\.\d{6} USD$/);
    assert.match(turns[0]?.detail ?? "", /Eingabe 1200 · Ausgabe 40 · .* · 0\.003400 USD$/);
    assert.equal(result.events.at(-1)?.tool, "agent.finish");
  } finally {
    await cleanup(env);
  }
});

test("OpenAI-kompatibel ohne passenden Preis: die Kosten des Laufs bleiben unbekannt (null)", async () => {
  const variants: Array<{ label: string; extra: Record<string, unknown>; shown: boolean[] }> = [
    { label: "ohne Preistabelle", extra: {}, shown: [false, false, false, false] },
    {
      label: "Preis nur für ein anderes Modell",
      extra: { prices: { "gpt-anders": { input: 1, output: 2 } } },
      shown: [false, false, false, false],
    },
    // Cache reads need their own price: the first turn reads nothing from the cache, the others do
    {
      label: "ohne Preis für Cache-Lesen",
      extra: { prices: { "gpt-test": { input: 2.5, output: 10 } } },
      shown: [true, false, false, false],
    },
  ];
  for (const { label, extra, shown } of variants) {
    const env = await makeEnv();
    try {
      const { result, run } = await runInvoice(env, { name: "lokal", kind: "openai", base_url: BASE, ...extra });
      assert.equal(result.status, "ok", label);
      assert.equal(run.provider, "lokal", label);
      assert.equal(run.model, "gpt-test", label);
      assert.equal(run.cost_usd, null, label);
      const turns = result.events.filter((e) => e.tool === "agent.turn");
      assert.deepEqual(turns.map((e) => e.detail.endsWith(" USD")), shown, label);
    } finally {
      await cleanup(env);
    }
  }
});

test("OpenAI-kompatibel ohne usage: der Lauf zählt nichts dazu und nennt die Kosten unbekannt, nicht 0", async () => {
  const env = await makeEnv();
  try {
    // The first turn reports its usage, the others do not
    const script = INVOICE.map((c, i) => (i === 0 ? c : { ...c, usage: null }));
    const { result, run } = await runInvoice(
      env,
      { name: "lokal", kind: "openai", base_url: BASE, prices: { "gpt-test": { input: 2.5, output: 10, cache_read: 0.25 } } },
      script,
    );

    assert.equal(result.status, "ok");
    assert.equal(run.cost_usd, null, "unknown: neither 0 nor the cost of the first turn alone");
    assert.equal(run.tokens_in, 1200, "only the turn with usage counts towards the budget");
    assert.equal(run.tokens_out, 40);
    const turns = result.events.filter((e) => e.tool === "agent.turn");
    assert.equal(turns.length, 4);
    assert.match(turns[0]?.detail ?? "", /^Durchgang 1: Eingabe 1200 · Ausgabe 40 · .* · 0\.003400 USD$/);
    for (const turn of turns.slice(1)) {
      assert.match(turn.detail, /^Durchgang \d: Verbrauch unbekannt \(keine Angabe der Anbindung\) · \w+ · Kosten unbekannt$/);
    }
  } finally {
    await cleanup(env);
  }
});

test("Server-Fallback: antwortet ein anderes Modell, nennt der Lauf jedes Modell, das geantwortet hat, mit dessen Kosten", async () => {
  const env = await makeEnv();
  try {
    const forward: ModelTurn = {
      stopReason: "tool_use",
      text: "",
      toolCalls: [{ id: "tu_1", name: "mail.forward", args: { to: "buchhaltung@example.de" } }],
      content: [{ type: "tool_use", id: "tu_1", name: "mail__forward", input: { to: "buchhaltung@example.de" } }],
      usage: { in: 1000, out: 50 },
      provider: "anthropic",
      model: "claude-opus-5-5",
      costUsd: 0.005,
    };
    // The router has priced this turn with the fallback model's prices (see router.test.ts)
    const fallback: ModelTurn = { ...endTurn(), provider: "anthropic", model: "claude-opus-4-8", costUsd: 0.007 };
    const turns = [forward, fallback];
    const resolveModel = (): Resolution => ({
      provider: "anthropic",
      kind: "anthropic",
      model: "claude-opus-5-5",
      call: async () => turns.shift() ?? endTurn(),
    });
    const runner = new Runner({ ...env.deps, resolveModel, demoHeuristic: false }, env.tools);
    const job = await savedJob(env, buchhaltung({ name: "claude-opus-5-5" }));
    const msg = demoMail("m-001");
    await env.mail.seed(msg);

    const result = await runner.processMail(job, msg);

    assert.equal(result.status, "ok");
    const run = await runOf(env, result);
    assert.equal(run.provider, "anthropic");
    assert.equal(run.model, "claude-opus-5-5, claude-opus-4-8", "every model that answered, in order");
    assertCost(run.cost_usd, 0.012);
  } finally {
    await cleanup(env);
  }
});

test("Denken aus, das Standardmodell kann es nicht mehr: der Lauf endet mit einem lesbaren Fehler, ohne Anfrage", async () => {
  const env = await makeEnv();
  try {
    // No model on the agent, thinking off in the trigger: the run uses LLM_MODEL.
    // Saved while that was claude-opus-5, which can turn thinking off
    env.t.registry.useDefaults({ model: "claude-opus-5" });
    const job = await savedJob(env, { ...buchhaltung({ name: "-" }, { thinking: "off" }), model: undefined });
    assert.deepEqual(job.effective.model, { thinking: "off" });
    // Now LLM_MODEL is claude-opus-5-5, which cannot
    const requests: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      requests.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      throw new TypeError("no request expected");
    }) as typeof fetch;
    const router = new ModelRouter({
      registry: env.t.registry,
      env: { apiKey: "k-test", baseUrl: "https://api.anthropic.com" },
      fetch: fetchImpl,
      environment: {},
    });
    await router.refresh();
    const runner = new Runner(
      { ...env.deps, resolveModel: (m) => router.resolve(m, "claude-opus-5-5"), demoHeuristic: false },
      env.tools,
    );
    const msg = demoMail("m-001");
    await env.mail.seed(msg);

    const result = await runner.processMail(job, msg);

    assert.equal(result.status, "error");
    assert.deepEqual(result.events.map((e) => `${e.tool}:${e.status}`), ["agent.run:error"]);
    assert.match(result.events[0]?.detail ?? "", /^Modell "claude-opus-5-5" kann Thinking nicht abschalten/);
    assert.equal(requests.length, 0, "nothing went over the wire");
    assert.equal((await runOf(env, result)).status, "failed");
    assert.ok(!existsSync(join(env.dir, "mailbox", "_sent_buchhaltung")));
  } finally {
    await cleanup(env);
  }
});

test("Ohne Modell-Anbindung und ohne Demo-Heuristik: der Lauf eskaliert, kein Werkzeug läuft", async () => {
  const env = await makeEnv();
  try {
    const server = fakeOpenAI({});
    const router = await routerFor(env, server.fetch);
    // The demo agent as it is: claude-opus-5-5 on the default connection, which has no key here
    const job = await savedJob(env, demoYaml("demo/de/agents/buchhaltung.yaml"));
    assert.equal(router.resolve(job.effective.model, "default-model"), null);
    const runner = new Runner(
      { ...env.deps, resolveModel: (m) => router.resolve(m, "default-model"), demoHeuristic: false },
      env.tools,
    );
    const msg = demoMail("m-001");
    await env.mail.seed(msg);

    const result = await runner.processMail(job, msg);

    assert.equal(result.status, "escalated");
    assert.deepEqual(result.events.map((e) => `${e.tool}:${e.status}`), ["agent.run:escalated"]);
    assert.match(result.events[0]?.detail ?? "", /^Keine Modell-Anbindung/);
    const escalations = await env.store.listEscalations(true);
    assert.equal(escalations.length, 1);
    assert.match(escalations[0]?.reason ?? "", /^Keine Modell-Anbindung/);
    // Nothing was done to the mail, nothing went over the wire
    assert.equal(server.requests.length, 0);
    assert.ok(!existsSync(join(env.ablageRoot, "rechnungen")));
    assert.ok(!existsSync(join(env.dir, "mailbox", "_sent_buchhaltung")));
    assert.ok(existsSync(join(env.dir, "mailbox", "INBOX", "m-001.json")));
    const run = await runOf(env, result);
    assert.deepEqual([run.status, run.outcome], ["succeeded", "escalated"]);
    assert.equal(run.provider, "");
    assert.equal(run.model, "");
    assert.equal(run.cost_usd, null);
  } finally {
    await cleanup(env);
  }
});

test("Anbindung kann nicht dienen: der Lauf eskaliert, auch wo die Demo-Heuristik einspringen dürfte", async () => {
  const env = await makeEnv();
  try {
    // An Anthropic provider whose key is not in the environment
    const requesty = await env.t.registry.saveProvider({
      name: "requesty",
      kind: "anthropic",
      base_url: "https://router.eu.requesty.ai",
      api_key: "${env:REQUESTY_TEST_KEY}",
    });
    assert.ok(requesty.ok);
    const server = fakeOpenAI({});
    const router = await routerFor(env, server.fetch);
    const viaRouter = new Runner(
      { ...env.deps, resolveModel: (m) => router.resolve(m, "default-model"), demoHeuristic: true },
      env.tools,
    );
    const stubbed = new Runner({ ...env.deps, resolveModel: () => ({ error: "Wartungsfenster" }), demoHeuristic: true }, env.tools);
    const onRequesty = await savedJob(env, buchhaltung({ provider: "requesty", name: "claude-opus-5-5" }));
    // A provider saved after the router last looked at the registry
    const onUnknown = jobFromAgent(buchhaltung({ provider: "neu", name: "gpt-test" }), "rechnungen");

    const cases: Array<[Runner, Job, MailMessage, RegExp]> = [
      [viaRouter, onRequesty, demoMail("m-001"), /^Modell-Anbindung nicht verfügbar: Anbindung „requesty“ ist nicht bereit: .*REQUESTY_TEST_KEY/],
      [viaRouter, onUnknown, demoMail("m-005"), /^Modell-Anbindung nicht verfügbar: Anbindung „neu“ gibt es nicht\.$/],
      [stubbed, onRequesty, demoMail("m-001", "m-001-b"), /^Modell-Anbindung nicht verfügbar: Wartungsfenster\.$/],
    ];
    for (const [runner, job, msg, reason] of cases) {
      await env.mail.seed(msg);
      const result = await runner.processMail(job, msg);
      assert.equal(result.status, "escalated", msg.id);
      assert.deepEqual(result.events.map((e) => `${e.tool}:${e.status}`), ["agent.run:escalated"], msg.id);
      assert.match(result.events[0]?.detail ?? "", reason);
    }
    assert.equal((await env.store.listEscalations(true)).length, 3);
    assert.equal(server.requests.length, 0);
    assert.ok(!existsSync(join(env.dir, "mailbox", "_sent_buchhaltung")), "the demo heuristic did not stand in");
    assert.ok(!existsSync(join(env.ablageRoot, "rechnungen")));
  } finally {
    await cleanup(env);
  }
});

test("Modell-Einstellungen: thinking, display und effort des Agenten erreichen den Modellaufruf", async () => {
  const env = await makeEnv();
  try {
    const resolved: Array<ModelOverride | undefined> = [];
    const calls: ModelCallOptions[] = [];
    const resolveModel = (m: ModelOverride | undefined): Resolution => {
      resolved.push(m);
      return {
        provider: "",
        kind: "anthropic",
        model: m?.name ?? "default-model",
        call: async (opts) => {
          calls.push(opts);
          return endTurn();
        },
      };
    };
    const runner = new Runner({ ...env.deps, resolveModel }, env.tools);
    const runs: Array<[Record<string, unknown>, MailMessage]> = [
      // Everything set on the agent
      [
        buchhaltung({ name: "claude-opus-5", effort: "xhigh", thinking: "adaptive", display: "omitted", max_tokens: 16_000 }),
        demoMail("m-001"),
      ],
      // The trigger turns thinking off and lowers the effort
      [buchhaltung({ name: "claude-sonnet-5-5", effort: "xhigh" }, { thinking: "off", effort: "high" }), demoMail("m-005")],
      // Nothing set: the runner's defaults, no thinking settings at all
      [demoYaml("demo/de/agents/buchhaltung.yaml"), demoMail("m-001", "m-001-b")],
    ];
    for (const [spec, msg] of runs) {
      await env.mail.seed(msg);
      assert.equal((await runner.processMail(await savedJob(env, spec), msg)).status, "ok", msg.id);
    }

    assert.equal(calls.length, 3);
    const [all, override, plain] = calls;
    assert.equal(all?.model, "claude-opus-5");
    assert.equal(all?.effort, "xhigh");
    assert.equal(all?.thinking, "adaptive");
    assert.equal(all?.display, "omitted");
    assert.equal(all?.maxTokens, 16_000);

    assert.deepEqual(resolved[1], { name: "claude-sonnet-5-5", effort: "high", thinking: "off" }, "the merged model is resolved");
    assert.equal(override?.model, "claude-sonnet-5-5");
    assert.equal(override?.effort, "high");
    assert.equal(override?.thinking, "off");
    assert.ok(override && !("display" in override));

    assert.equal(plain?.model, "claude-opus-5-5");
    assert.equal(plain?.effort, "medium");
    assert.equal(plain?.maxTokens, 64_000);
    assert.ok(plain && !("thinking" in plain) && !("display" in plain));
  } finally {
    await cleanup(env);
  }
});

test("Rückfall: antwortet die Reserve-Anbindung, nennt der Lauf sie und rechnet mit ihren Preisen", async () => {
  const env = await makeEnv();
  try {
    const PRIMARY = "http://localhost:8001/v1";
    const RESERVE = "http://127.0.0.1:8002/v1";
    const reservePrice: PriceRow = { input: 1, output: 4, cache_read: 0.1 };
    const reserve = await env.t.registry.saveProvider({
      name: "reserve",
      kind: "openai",
      base_url: RESERVE,
      prices: { "gpt-test": reservePrice },
    });
    assert.ok(reserve.ok);
    const primary = await env.t.registry.saveProvider({
      name: "primaer",
      kind: "openai",
      base_url: PRIMARY,
      // Deliberately expensive: a cost from this table would stand out
      prices: { "gpt-test": { input: 1000, output: 1000, cache_read: 1000 } },
      fallback: "reserve",
    });
    assert.ok(primary.ok);
    const job = await savedJob(env, buchhaltung({ provider: "primaer", name: "gpt-test" }));
    const script = [
      toolCall("call_weiter", "mail__forward", '{"to":"buchhaltung@example.de"}', { prompt: 900, cached: 0, completion: 20 }),
      finalText("Ergebnis: an die Buchhaltung weitergeleitet.", { prompt: 1000, cached: 800, completion: 15 }),
    ];
    const server = fakeOpenAI({ [PRIMARY]: "unavailable", [RESERVE]: script });
    const logs: string[] = [];
    const router = await routerFor(env, server.fetch, (line) => logs.push(line));
    const runner = new Runner(
      { ...env.deps, resolveModel: (m) => router.resolve(m, "default-model"), demoHeuristic: false },
      env.tools,
    );
    const msg = demoMail("m-001");
    await env.mail.seed(msg);

    const result = await runner.processMail(job, msg);

    assert.equal(result.status, "ok");
    const run = await runOf(env, result);
    assert.equal(run.provider, "reserve", "the provider that answered, not the one the agent names");
    assert.equal(run.model, "gpt-test");
    assertCost(run.cost_usd, costOf(script, reservePrice));
    // Each turn asked the primary first, then the reserve
    assert.deepEqual(
      server.requests.map((r) => r.url),
      [PRIMARY, RESERVE, PRIMARY, RESERVE].map((b) => `${b}/chat/completions`),
    );
    assert.equal(logs.length, 2);
    for (const line of logs) {
      assert.match(line, /^Anbindung "primaer" fehlgeschlagen \(503/);
      assert.match(line, /weiter über "reserve"$/);
    }
    for (const turn of result.events.filter((e) => e.tool === "agent.turn")) assert.match(turn.detail, / USD$/);
    assert.ok(existsSync(join(env.dir, "mailbox", "_sent_buchhaltung")));
  } finally {
    await cleanup(env);
  }
});

test(
  "Denken aus ohne eigene Denkstufe: die Standard-Denkstufe hält die Grenze des Modells ein",
  async () => {
    const env = await makeEnv();
    try {
      const calls: ModelCallOptions[] = [];
      const runner = new Runner(
        {
          ...env.deps,
          effort: "xhigh",
          callModel: async (opts) => {
            calls.push(opts);
            return endTurn();
          },
        },
        env.tools,
      );
      // The registry accepts thinking off without an effort of its own
      const job = await savedJob(env, buchhaltung({ name: "claude-sonnet-5-5", thinking: "off" }));
      const msg = demoMail("m-001");
      await env.mail.seed(msg);
      await runner.processMail(job, msg);

      const opts = calls[0];
      assert.ok(opts, "the model was called");
      // What the Anthropic integration puts on the wire for these options
      const wire = thinkingParams(modelSupport(opts.model), opts) as { thinking?: unknown; output_config?: { effort?: Effort } };
      assert.deepEqual(wire.thinking, { type: "between_tools" });
      const effort = wire.output_config?.effort;
      assert.ok(
        effort === undefined || effortRank(effort) <= effortRank("high"),
        `thinking off goes out with effort "${String(effort)}", a combination the registry refuses when it is explicit`,
      );
    } finally {
      await cleanup(env);
    }
  },
);
