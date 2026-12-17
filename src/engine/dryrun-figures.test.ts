// Dry runs with their figures and with a given input:
// each item says how many model turns it took, its tokens and its cost
// as a real run would book them (from the provider's price table) and how long
// it took, and the totals add them up. A task and files go in as an item of
// the agent's manual trigger that is made up in memory: an agent that only
// takes manual input can be tried, and nothing is left behind — no item in the
// queue or the inbox, no run, no file under DATA_DIR/uploads.

import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { FakeMailAdapter } from "../tools/mail-fake.js";
import { ModelRouter } from "../model/router.js";
import { Runner } from "./runner.js";
import type { Runtime } from "./runtime.js";

type Json = Record<string, unknown>;

// In German: the rows a dry run shows say themselves in the language of the request
async function call(app: FastifyInstance, url: string, body?: Json) {
  const res = await app.inject({ method: "POST", url, headers: { authorization: `Bearer ${TOKEN}`, "accept-language": "de" }, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, json: res.json<Json>() };
}

const BASE = "http://localhost:11434/v1";

/** A chat completion of an OpenAI-compatible server with its usage (prompt tokens include the cached ones) */
interface Completion {
  message: { role: "assistant"; content: string | null; tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> };
  finish_reason: "stop" | "tool_calls";
  usage: { prompt: number; cached: number; completion: number };
}

/** An OpenAI-compatible server at BASE answering with these completions in order */
function fakeServer(script: readonly Completion[]): typeof fetch {
  let n = 0;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = JSON.parse(String(init?.body ?? "{}")) as Json;
    const next = url === `${BASE}/chat/completions` ? script[n++] : undefined;
    if (!next) return new Response(JSON.stringify({ error: { message: `unexpected request ${url}` } }), { status: 500, headers: { "content-type": "application/json", "x-should-retry": "false" } });
    return new Response(
      JSON.stringify({
        id: `chatcmpl-${n}`,
        object: "chat.completion",
        created: 1_765_000_000,
        model: body.model,
        choices: [{ index: 0, message: next.message, logprobs: null, finish_reason: next.finish_reason }],
        usage: {
          prompt_tokens: next.usage.prompt,
          completion_tokens: next.usage.completion,
          total_tokens: next.usage.prompt + next.usage.completion,
          prompt_tokens_details: { cached_tokens: next.usage.cached },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
}

/** The runtime's runner with the model behind a router over `fetchImpl` (no demo heuristic) */
async function withModel(rt: Runtime, fetchImpl: typeof fetch): Promise<void> {
  const router = new ModelRouter({ registry: rt.agentRegistry, env: { apiKey: "", baseUrl: "https://api.anthropic.com" }, fetch: fetchImpl, environment: {} });
  await router.refresh();
  rt.runner = new Runner(
    {
      mail: rt.mail,
      store: rt.store,
      ablageRoot: rt.ablageRoot,
      model: "default-model",
      log: () => {},
      owner: "test",
      resolveMail: (name) => rt.triggers.resolveMail(name),
      resolveModel: (m) => router.resolve(m, "default-model"),
      demoHeuristic: false,
    },
    rt.registry,
  );
}

/** Nothing of a run is in the database */
async function nothingStored(rt: Runtime): Promise<void> {
  const stats = await rt.store.stats();
  assert.equal(stats.runsTotal, 0, "kein Lauf");
  assert.equal(stats.events, 0, "kein Event");
  assert.equal(stats.processed, 0, "keine Idempotenz");
  assert.equal(stats.escalationsOpen, 0, "keine Eskalation");
}

test("Trockenlauf mit Modell: je Item Durchgänge, Tokens samt Cache, Kosten aus der Preistabelle und Dauer, zusammengezählt; gespeichert wird nichts", () =>
  withServer(async (rt, app) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "eingang", kind: "fake" })).ok);
    await rt.triggers.refresh();
    const box = rt.triggers.resolveMail("eingang") as FakeMailAdapter;
    await box.seed({ id: "m-1", folder: "INBOX", from: "lieferant@example.de", to: ["eingang@example.de"], subject: "Rechnung RE-1", date: new Date().toISOString(), bodyText: "Bitte prüfen.", seen: false, attachments: [] });
    // A pass collected it: a dry run reads the inbox
    await rt.triggers.pollAll(async (items) => {
      await rt.inbox.ingest(items);
    });
    // US dollars per million tokens
    assert.ok((await rt.agentRegistry.saveProvider({ name: "lokal", kind: "openai", base_url: BASE, prices: { "gpt-test": { input: 2.5, output: 10, cache_read: 0.25 } } })).ok);
    const saved = await rt.agentRegistry.saveAgent({
      name: "pruefer",
      description: "Prüft Rechnungen",
      tools: ["notify.log"],
      model: { provider: "lokal", name: "gpt-test" },
      enabled: false,
      triggers: [{ id: "rechnungen", source: "eingang", match: { subject_contains: ["Rechnung"] } }],
    });
    assert.ok(saved.ok, JSON.stringify(saved));
    // Two turns: a note, then the answer; the second reads 800 tokens from the cache
    await withModel(
      rt,
      fakeServer([
        { message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "notify__log", arguments: '{"message":"Rechnung geprüft"}' } }] }, finish_reason: "tool_calls", usage: { prompt: 1000, cached: 0, completion: 50 } },
        { message: { role: "assistant", content: "Ergebnis: geprüft." }, finish_reason: "stop", usage: { prompt: 1200, cached: 800, completion: 30 } },
      ]),
    );

    const res = await call(app, "/api/agents/pruefer/dryrun");
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const items = res.json.items as Array<{ trigger: string | null; status?: string; figures?: Json; events: Array<{ tool: string; turn?: number }> }>;
    assert.equal(items.length, 1);
    assert.equal(items[0]?.status, "ok");
    const f = items[0]?.figures ?? {};
    assert.equal(f.turns, 2);
    assert.equal(f.tokens_in, 1000 + 400, "input without what was read from the cache, as a run counts it");
    assert.equal(f.tokens_out, 80);
    assert.equal(f.cache_read, 800);
    assert.equal(f.cache_write, 0);
    // (1000 × 2.5 + 50 × 10 + 400 × 2.5 + 30 × 10 + 800 × 0.25) / 1e6
    assert.ok(Math.abs(Number(f.cost_usd) - 0.0045) < 1e-12, `cost ${String(f.cost_usd)}`);
    assert.equal(f.provider, "lokal");
    assert.equal(f.model, "gpt-test");
    assert.equal(typeof f.duration_ms, "number");
    assert.ok(Number(f.duration_ms) >= 0);
    // The model rows say which turn they belong to, for the steps of the sheet
    assert.deepEqual(items[0]?.events.filter((e) => e.tool === "agent.turn").map((e) => e.turn), [1, 2]);

    const totals = res.json.totals as Json;
    assert.deepEqual(
      [totals.items, totals.turns, totals.tokens_in, totals.tokens_out, totals.cache_read],
      [1, 2, 1400, 80, 800],
    );
    assert.ok(Math.abs(Number(totals.cost_usd) - 0.0045) < 1e-12);
    assert.ok(Number(totals.duration_ms) >= Number(f.duration_ms), "the whole dry run took at least as long as its item");
    await nothingStored(rt);
    assert.equal((await rt.agentRegistry.getAgent("pruefer"))?.spec.enabled, false, "still off");
    // Nothing booked on today's budget either
    assert.deepEqual(await rt.store.agentUsageToday("pruefer"), { runs: 0, tokens: 0 });
  }));

test("Trockenlauf mit Fast Path: ohne Modell kein Durchgang und keine Kosten, die Summe zählt nur Items, die ein Trigger nahm", () =>
  withServer(async (rt, app) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "eingang", kind: "fake" })).ok);
    await rt.triggers.refresh();
    const box = rt.triggers.resolveMail("eingang") as FakeMailAdapter;
    const mail = (id: string, subject: string) => ({ id, folder: "INBOX", from: "x@example.de", to: [], subject, date: new Date().toISOString(), bodyText: "", seen: false, attachments: [] });
    await box.seed(mail("m-1", "Lieferschein 1"));
    await box.seed(mail("m-2", "Newsletter"));
    await rt.triggers.pollAll(async (items) => {
      await rt.inbox.ingest(items);
    });
    assert.ok(
      (await rt.agentRegistry.saveAgent({
        name: "ablage",
        description: "Lieferscheine",
        tools: ["mail.mark_seen"],
        triggers: [{ id: "ls", source: "eingang", match: { subject_contains: ["Lieferschein"] }, fast_path: { action: "mark_seen" } }],
      })).ok,
    );
    const res = await call(app, "/api/agents/ablage/dryrun");
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const items = res.json.items as Array<{ trigger: string | null; figures?: Json }>;
    assert.equal(items.length, 2);
    const taken = items.find((i) => i.trigger === "ls");
    assert.deepEqual([taken?.figures?.turns, taken?.figures?.tokens_in, taken?.figures?.cost_usd], [0, 0, 0]);
    assert.equal(items.find((i) => i.trigger === null)?.figures, undefined, "an item no trigger took has no figures");
    const totals = res.json.totals as Json;
    assert.deepEqual([totals.items, totals.turns, totals.cost_usd], [1, 0, 0]);
    await nothingStored(rt);
  }));

test("Trockenlauf mit Auftrag und Dateien: ein Agent mit nur manuellem Trigger lässt sich probieren, und nichts bleibt liegen", () =>
  withServer(async (rt, app) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "hand", kind: "manual" })).ok);
    assert.ok((await rt.agentRegistry.saveSource({ name: "eingang", kind: "fake" })).ok);
    await rt.triggers.refresh();
    const agent = {
      name: "protokoll",
      description: "Legt Unterlagen ab",
      tools: ["storage.save_attachments"],
      policy: { allowed_paths: ["protokolle"] },
      // Switched off: a dry run is how it gets tried before it runs
      enabled: false,
      triggers: [{ id: "upload", source: "hand", match: { unseen_only: false, has_attachment: true }, fast_path: { action: "save_attachments", params: { folder: "protokolle" } } }],
    };
    assert.ok((await rt.agentRegistry.saveAgent(agent)).ok);

    // The inbox has nothing of a manual source: without input the dry run has nothing to show
    const empty = await call(app, "/api/agents/protokoll/dryrun");
    assert.equal(empty.status, 200, JSON.stringify(empty.json));
    assert.deepEqual(empty.json.items, []);
    assert.deepEqual((empty.json.skipped as Array<{ source: string }>).map((s) => s.source), ["hand"]);

    // A task and a file: one item through the manual trigger, its file as an attachment
    const res = await call(app, "/api/agents/protokoll/dryrun", { text: "Nur die Beschlüsse.", files: { "agenda.txt": Buffer.from("TOP 1: Budget").toString("base64") } });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.input, true);
    assert.equal(res.json.since, undefined, "nothing of it is in the inbox to hand over later");
    const items = res.json.items as Array<{ item: Json; trigger: string | null; mode?: string; status?: string; figures?: Json; events: Array<{ tool: string; detail: string; simulated?: boolean }> }>;
    assert.equal(items.length, 1);
    assert.equal(items[0]?.trigger, "upload");
    assert.equal(items[0]?.mode, "fast_path");
    assert.equal(items[0]?.item.source, "hand");
    assert.equal(items[0]?.item.subject, "Manueller Lauf über hand");
    const save = items[0]?.events.find((e) => e.tool === "storage.save_attachments");
    assert.equal(save?.simulated, true);
    assert.match(save?.detail ?? "", /würde 1 Anhang\/Anhänge speichern unter .*protokolle: agenda\.txt/);
    assert.deepEqual([items[0]?.figures?.turns, items[0]?.figures?.cost_usd], [0, 0]);

    // Nothing left: no queued manual item, no inbox item, no run, no file on disk
    const { db } = (rt.store as MongoStateStore).connection();
    assert.equal(await db.collection("manual_items").countDocuments({}), 0);
    assert.equal((await rt.inbox.latest(["hand"], 10)).length, 0);
    assert.equal(existsSync(join(rt.config.dataDir, "uploads")), false, "no upload folder");
    assert.equal(existsSync(join(rt.config.dataDir, "ablage")), false, "nothing filed");
    await nothingStored(rt);

    // A draft takes an input too, and a subject names the item
    const draft = await call(app, "/api/agents/protokoll/dryrun", { agent: { ...agent, description: "Entwurf" }, subject: "Jour fixe", files: { "a.txt": { base64: Buffer.from("x").toString("base64"), content_type: "text/plain" } } });
    assert.equal(draft.status, 200, JSON.stringify(draft.json));
    assert.deepEqual([draft.json.draft, draft.json.input, (draft.json.items as Array<{ item: Json }>)[0]?.item.subject], [true, true, "Jour fixe"]);

    // Refused as agents.run refuses: the trigger's match, a mail-only agent, too much
    const nofile = await call(app, "/api/agents/protokoll/dryrun", { text: "Ohne Datei" });
    assert.deepEqual([nofile.status, nofile.json.code], [400, "manual_no_match"]);
    assert.ok((await rt.agentRegistry.saveAgent({ name: "nur-mail", description: "Mail", tools: ["notify.log"], triggers: [{ id: "t", source: "eingang" }] })).ok);
    const mailOnly = await call(app, "/api/agents/nur-mail/dryrun", { text: "Hallo" });
    assert.deepEqual([mailOnly.status, mailOnly.json.code], [400, "no_manual_trigger"]);
    const many = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`f${i}.txt`, "eA=="]));
    assert.equal((await call(app, "/api/agents/protokoll/dryrun", { files: many })).status, 400);
    // A one-time upload is not taken by a dry run
    const upload = await call(app, "/api/agents/protokoll/dryrun", { files: { "a.txt": { upload: "u-1" } } });
    assert.deepEqual([upload.status, upload.json.code], [400, "invalid_input"]);
    await nothingStored(rt);
  }));
