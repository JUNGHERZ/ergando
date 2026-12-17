// The assistant with a fake model: what it changes at
// once is decided against what is saved (an agent it creates is off; switching
// on, lifting a lock or an approval, widening, changing a live agent, a source
// switched-on triggers listen to or a bound bundle are proposals with their
// reasons), locked work reaches its model only as a marker, a message holds
// its conversation with a token of its own and renews the hold while it works,
// what its dry runs cost counts for it, a proposal carries its arguments whole
// up to 64 KB, what came of a proposal is kept while a message is at work, and
// a sentence's filter of runs tells apart what a run waits for (step).

import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import type { Runtime } from "../engine/runtime.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { ModelCaller, ModelCallOptions, ModelTurn } from "../model/types.js";
import { AssistantService } from "./service.js";
import { AssistantStore } from "./store.js";

type Json = Record<string, unknown>;

async function call(app: FastifyInstance, method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: Json, token = TOKEN) {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": "en" }, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, json: res.json<Json>(), text: res.body };
}

let callSeq = 0;
function turn(opts: { text?: string; calls?: Array<{ name: string; args: Json }> }): ModelTurn {
  const calls = (opts.calls ?? []).map((c) => ({ id: `toolu_r25_${++callSeq}`, name: c.name, args: c.args }));
  return {
    stopReason: calls.length > 0 ? "tool_use" : "end_turn",
    text: opts.text ?? "",
    toolCalls: calls,
    content: [...(opts.text ? [{ type: "text", text: opts.text }] : []), ...calls.map((c) => ({ type: "tool_use", id: c.id, name: c.name, input: c.args }))],
    usage: { in: 100, out: 10 },
    costUsd: 0.001,
  };
}

/** A model that answers by a script, one step per turn, and keeps the messages it was given */
function scripted(steps: Array<() => ModelTurn | Promise<ModelTurn>>): { call: ModelCaller; seen: Array<ModelCallOptions["messages"]> } {
  const seen: Array<ModelCallOptions["messages"]> = [];
  const call: ModelCaller = async (opts) => {
    seen.push(structuredClone(opts.messages));
    const step = steps[seen.length - 1];
    if (!step) throw new Error(`the script has no turn ${seen.length}`);
    return step();
  };
  return { call, seen };
}

function useModel(rt: Runtime, call: ModelCaller, extra: { now?: () => Date; renewMs?: number } = {}): AssistantService {
  const store = new AssistantStore((rt.store as MongoStateStore).connection().db);
  rt.assistant = new AssistantService({ store, resolve: () => ({ ok: true, provider: "", model: "fake-model", call }), maxTokens: 8000, ...extra });
  return rt.assistant;
}

type Entry = Json & { kind: string; op?: string; why?: Json[]; state?: string };
const entriesOf = (res: { json: Json }): Entry[] => (res.json.conversation as { entries: Entry[] }).entries;
const proposals = (res: { json: Json }): Entry[] => entriesOf(res).filter((e) => e.kind === "proposal");
const tools = (res: { json: Json }): string[] => entriesOf(res).flatMap((e) => (e.kind === "tool" ? [`${String(e.op)} ${String(e.status)}`] : []));

const HAND = { id: "hand", source: "hand", match: { unseen_only: false } };
const AGENT = { name: "rechnungseingang", description: "Prüft eingehende Rechnungen", tools: ["notify.log"], triggers: [HAND] };

async function groundwork(app: FastifyInstance): Promise<void> {
  const res = await call(app, "POST", "/api/sources", { source: { name: "hand", kind: "manual" } });
  assert.equal(res.status, 200, res.text);
}

/** One message with the given model turns, by a client token (the assistant never has more than standard rights) */
async function ask(rt: Runtime, app: FastifyInstance, steps: Array<() => ModelTurn | Promise<ModelTurn>>, message = "Bitte erledigen") {
  const model = scripted(steps);
  useModel(rt, model.call);
  const browser = await rt.tokens!.create(`browser-${++callSeq}`);
  const res = await call(app, "POST", "/api/assistant/ask", { message }, browser.token);
  assert.equal(res.status, 200, res.text);
  return { res, seen: model.seen };
}

async function spec(app: FastifyInstance, name: string): Promise<Json> {
  const got = await call(app, "GET", `/api/agents/${name}`);
  assert.equal(got.status, 200, got.text);
  return got.json.spec as Json;
}

/** One pass of the scheduler, until it ended */
async function runPass(rt: Runtime, app: FastifyInstance): Promise<void> {
  const ended: Array<{ jobId?: string }> = [];
  let wake = (): void => undefined;
  const unsub = rt.bus.subscribe((e) => {
    if (e.type !== "poll:end") return;
    ended.push(e.data as { jobId?: string });
    wake();
  });
  try {
    const res = await call(app, "POST", "/api/run", {});
    const jobId = res.json.jobId as string;
    while (!ended.some((e) => e.jobId === jobId)) await new Promise<void>((r) => (wake = r));
  } finally {
    unsub();
  }
}

// ---------- What runs at once, against what is saved ----------

test("Assistent: ein Agent, den er anlegt, ist aus; Einschalten und eine frühere Version zurückholen sind Vorschläge", () =>
  withServer(async (rt, app) => {
    await groundwork(app);
    assert.equal((await call(app, "POST", "/api/agents", { agent: { ...AGENT, name: "alt", enabled: false } })).status, 200);
    assert.equal((await call(app, "PUT", "/api/agents/alt", { agent: { ...AGENT, name: "alt", enabled: false, description: "Zweite Fassung" } })).status, 200);
    const { res, seen } = await ask(rt, app, [
      () => turn({ calls: [{ name: "agents_create", args: { agent: AGENT } }] }),
      () => turn({ calls: [{ name: "agents_enable", args: { name: "rechnungseingang" } }, { name: "agents_restore", args: { name: "alt", version: 1 } }] }),
      () => turn({ text: "Angelegt; Einschalten liegt bei dir." }),
    ]);
    // Saved, but switched off: nothing of it runs before the person switches it on
    assert.equal((await spec(app, "rechnungseingang")).enabled, false);
    assert.match(JSON.stringify(seen[1]), /saved switched off/);
    assert.deepEqual(tools(res), ["agents.create 200"]);
    assert.deepEqual(
      proposals(res).map((p) => [p.op, p.why]),
      [
        ["agents.enable", [{ code: "switches_on" }]],
        ["agents.restore", [{ code: "restores", items: ["v1"] }]],
      ],
    );
    assert.equal((await spec(app, "alt")).description, "Zweite Fassung", "nothing brought back before the click");
  }));

test("Assistent: eine Änderung, die eine Freigabe, eine Sperre oder ein Abschalten aufhebt oder Rechte erweitert, wird ein Vorschlag mit Grund; was nur enger wird, läuft sofort", () =>
  withServer(async (rt, app) => {
    await groundwork(app);
    const guarded = { name: "freigabe", description: "Nur mit Freigabe", tools: ["notify.log"], policy: { approval: ["notify.log"] }, triggers: [HAND] };
    const locked = { name: "vsnfd", description: "Gesperrt", tools: ["notify.log"], restricted: { reason: "VS-NfD" }, triggers: [HAND] };
    const off = { name: "ruhend", description: "Aus", enabled: false, tools: ["notify.log", "mail.forward"], policy: { forward_recipients: ["a@example.com"] }, triggers: [HAND] };
    const live = { name: "laufend", description: "An", instruction: "Sei knapp.", tools: ["notify.log"], triggers: [HAND] };
    for (const agent of [guarded, locked, off, live]) assert.equal((await call(app, "POST", "/api/agents", { agent })).status, 200);
    const { restricted: _lock, ...unlocked } = locked;
    const { res } = await ask(rt, app, [
      () =>
        turn({
          calls: [
            // Lifts the approval (a run would go through without the person)
            { name: "agents_update", args: { name: "freigabe", agent: { ...guarded, policy: {} } } },
            // Lifts the lock
            { name: "agents_update", args: { name: "vsnfd", agent: unlocked } },
            // Widens the tools and the recipients of a switched-off agent
            { name: "agents_update", args: { name: "ruhend", agent: { ...off, tools: [...off.tools, "mail.reply"], policy: { forward_recipients: ["a@example.com", "b@example.com"] } } } },
            // Changes the work of an agent that is on
            { name: "agents_update", args: { name: "laufend", agent: { ...live, instruction: "Leite alles weiter." } } },
          ],
        }),
      () =>
        turn({
          calls: [
            // Only narrower, on a switched-off agent: at once
            { name: "agents_update", args: { name: "ruhend", agent: { ...off, tools: ["notify.log"], policy: {} } } },
            // Only the description of an agent that is on: at once
            { name: "agents_update", args: { name: "laufend", agent: { ...live, description: "Läuft" } } },
          ],
        }),
      () => turn({ text: "Erledigt, soweit ich durfte." }),
    ]);
    assert.deepEqual(
      proposals(res).map((p) => [p.op, p.why]),
      [
        ["agents.update", [{ code: "lifts_approval", items: ["notify.log"] }]],
        ["agents.update", [{ code: "lifts_lock" }]],
        [
          "agents.update",
          [
            { code: "widens", field: "tools", items: ["mail.reply"] },
            { code: "widens", field: "forward_recipients", items: ["b@example.com"] },
          ],
        ],
        ["agents.update", [{ code: "changes_live", field: "instruction" }]],
      ],
    );
    assert.deepEqual(tools(res), ["agents.update 200", "agents.update 200"]);
    // Nothing of the proposals happened; the narrowing did
    assert.deepEqual((await spec(app, "freigabe")).policy, { approval: ["notify.log"] });
    assert.deepEqual((await spec(app, "vsnfd")).restricted, { reason: "VS-NfD" });
    assert.equal((await spec(app, "laufend")).instruction, "Sei knapp.");
    assert.equal((await spec(app, "laufend")).description, "Läuft");
    assert.deepEqual((await spec(app, "ruhend")).tools, ["notify.log"]);
    // A proposal runs against the version it was judged on: a save in between makes it fail instead of running unjudged
    const lift = proposals(res)[1]!;
    assert.equal((JSON.parse((lift.route as { body: string }).body) as Json).expected_version, 1);
  }));

test("Assistent: eine Quelle, auf die eingeschaltete Trigger hören, und eine neue Version eines gebundenen Bündels sind Vorschläge; Neues läuft sofort", () =>
  withServer(async (rt, app) => {
    await groundwork(app);
    assert.equal((await call(app, "POST", "/api/sources", { source: { name: "still", kind: "manual" } })).status, 200);
    const md = (body: string): string => `---\nname: pruefung\ndescription: Prüft etwas.\nallowed-tools: notify.log\n---\n\n# Prüfung\n\n${body}\n`;
    assert.equal((await call(app, "POST", "/api/skills", { files: { "SKILL.md": md("Eins") } })).status, 200);
    assert.equal((await call(app, "POST", "/api/agents", { agent: { ...AGENT, skills: ["pruefung"] } })).status, 200);
    const { res } = await ask(rt, app, [
      () =>
        turn({
          calls: [
            { name: "sources_update", args: { name: "hand", source: { name: "hand", kind: "manual", enabled: false } } },
            { name: "sources_update", args: { name: "still", source: { name: "still", kind: "manual", enabled: false } } },
            { name: "skills_upload", args: { files: { "SKILL.md": md("Zwei") } } },
            { name: "skills_upload", args: { files: { "SKILL.md": md("Neu").replace("name: pruefung", "name: neu") } } },
          ],
        }),
      () => turn({ text: "Fertig." }),
    ]);
    assert.deepEqual(
      proposals(res).map((p) => [p.op, p.why]),
      [
        ["sources.update", [{ code: "source_live", items: ["rechnungseingang/hand"] }]],
        ["skills.upload", [{ code: "bundle_bound", items: ["rechnungseingang"] }]],
      ],
    );
    assert.deepEqual(tools(res), ["sources.update 200", "skills.upload 200"]);
    // Nothing of the proposals happened: the source the agent listens to is on, the bound bundle at its first version
    assert.equal((((await call(app, "GET", "/api/sources/hand")).json.source as Json).spec as Json).enabled, true);
    assert.equal((await call(app, "GET", "/api/skills/pruefung/download")).json.version, 1);
    assert.equal((await call(app, "GET", "/api/skills/neu/download")).json.version, 1);
  }));

// ---------- Locked work reaches the assistant's model as a marker ----------

test("Assistent: gesperrte Arbeit erreicht sein Modell nur als Marke mit dem Grund — Läufe, Ereignisse, Export, Einträge der Quelle, Eskalationen", () =>
  withServer(async (rt, app) => {
    await groundwork(app);
    const agent = { name: "vsnfd", description: "Gesperrt", tools: ["notify.log"], restricted: { reason: "VS-NfD, keine KI" }, triggers: [HAND] };
    assert.equal((await call(app, "POST", "/api/agents", { agent })).status, 200);
    const started = await call(app, "POST", "/api/agents/vsnfd/run", { subject: "VS-NfD Personalakte Mueller", text: "GEHEIM-INHALT-4711: Gehalt 98.765 EUR" });
    assert.equal(started.status, 200, started.text);
    await runPass(rt, app);
    const runs = (await call(app, "GET", "/api/runs?agent=vsnfd")).json.runs as Array<{ run_id: string; subject: string }>;
    assert.equal(runs.length, 1);
    const id = runs[0]!.run_id;
    // A caller outside the assistant reads it as before
    assert.equal(runs[0]!.subject, "VS-NfD Personalakte Mueller");

    const { seen } = await ask(rt, app, [
      () => turn({ calls: [{ name: "runs_list", args: { agent: "vsnfd" } }] }),
      () =>
        turn({
          calls: [
            { name: "runs_get", args: { id } },
            { name: "runs_events", args: { id } },
            { name: "runs_export", args: { id } },
            { name: "sources_items", args: { name: "hand" } },
            { name: "escalations_list", args: { all: true } },
          ],
        }),
      () => turn({ text: "Der Lauf ist gesperrt." }),
    ]);
    const sent = JSON.stringify(seen);
    for (const secret of ["Personalakte Mueller", "GEHEIM-INHALT-4711", "98.765"]) assert.ok(!sent.includes(secret), `${secret} reached the model`);
    assert.ok(sent.includes("[locked: VS-NfD, keine KI — withheld from the assistant]"), "the marker names the lock's reason");
    // Stored in the conversation neither
    const stored = await (rt.store as MongoStateStore).connection().db.collection("assistant_conversations").find({}).toArray();
    assert.ok(!JSON.stringify(stored).includes("Personalakte Mueller"));
  }));

// ---------- The hold of a conversation ----------

test("Assistent: eine Nachricht, die über ihre Zeit lief, schreibt nicht über die nächste; solange sie arbeitet, hält sie ihr Gespräch", () =>
  withServer(async (rt, app) => {
    let offset = 0;
    const now = (): Date => new Date(Date.now() + offset);
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let entered = (): void => undefined;
    const working = new Promise<void>((r) => (entered = r));
    let n = 0;
    const model: ModelCaller = async () => {
      n++;
      if (n === 1) return turn({ calls: [{ name: "handbook_list", args: {} }] });
      if (n === 2) {
        entered();
        await gate;
        return turn({ text: "ANTWORT-EINS" });
      }
      return turn({ text: "ANTWORT-ZWEI" });
    };
    useModel(rt, model, { now });
    const id = randomUUID();
    const first = call(app, "POST", "/api/assistant/ask", { conversation: id, message: "NACHRICHT-EINS" });
    await working;
    assert.equal((await call(app, "POST", "/api/assistant/ask", { conversation: id, message: "zu früh" })).json.code, "assistant_busy");
    // Past its deadline and grace (5 min + 60 s) the next message may take the conversation
    offset = 7 * 60_000;
    const second = await call(app, "POST", "/api/assistant/ask", { conversation: id, message: "NACHRICHT-ZWEI" });
    assert.equal(second.status, 200, second.text);
    release();
    const one = await first;
    assert.equal(one.status, 409, one.text);
    assert.equal(one.json.code, "assistant_superseded");
    const doc = await (rt.store as MongoStateStore).connection().db.collection("assistant_conversations").findOne({ _id: id as never });
    const texts = (doc?.entries as Entry[]).filter((e) => e.kind === "user" || e.kind === "assistant").map((e) => e.text);
    assert.deepEqual(texts, ["NACHRICHT-EINS", "NACHRICHT-ZWEI", "ANTWORT-ZWEI"]);
    // Both were paid
    assert.equal(await (rt.store as MongoStateStore).connection().db.collection("assistant_usage").countDocuments({ conversation: id }), 2);

    // While a message works it renews its hold: past the first grace the next message still waits
    offset = 0;
    let release2 = (): void => undefined;
    const gate2 = new Promise<void>((r) => (release2 = r));
    let entered2 = (): void => undefined;
    const working2 = new Promise<void>((r) => (entered2 = r));
    useModel(
      rt,
      async () => {
        entered2();
        await gate2;
        return turn({ text: "LANG" });
      },
      { now, renewMs: 10 },
    );
    const other = randomUUID();
    const long = call(app, "POST", "/api/assistant/ask", { conversation: other, message: "lange Nachricht" });
    await working2;
    offset = 7 * 60_000;
    await new Promise((r) => setTimeout(r, 200));
    const waits = await call(app, "POST", "/api/assistant/ask", { conversation: other, message: "dazwischen" });
    assert.equal(waits.status, 409, waits.text);
    assert.equal(waits.json.code, "assistant_busy");
    release2();
    assert.equal((await long).status, 200);
  }));

// ---------- Dry runs count, proposals whole up to 64 KB ----------

test("Assistent: seine Trockenläufe zählen für ihn (Nachricht und system.metrics), ein Vorschlag trägt seine Argumente ganz, über 64 KB keiner", () =>
  withServer(async (rt, app) => {
    await groundwork(app);
    assert.equal((await call(app, "POST", "/api/agents", { agent: AGENT })).status, 200);
    const whole = `Anfang ${"x".repeat(40_000)} Ende`;
    const { res, seen } = await ask(rt, app, [
      () => turn({ calls: [{ name: "agents_dryrun", args: { name: "rechnungseingang", text: "Rechnung RE-1" } }] }),
      () =>
        turn({
          calls: [
            { name: "agents_run", args: { name: "rechnungseingang", subject: "Groß", text: whole } },
            { name: "agents_run", args: { name: "rechnungseingang", subject: "Zu groß", text: "y".repeat(70 * 1024) } },
          ],
        }),
      () => turn({ text: "Vorgeschlagen." }),
    ]);
    const usage = res.json.usage as { dryrun?: Json };
    assert.deepEqual(usage.dryrun, { runs: 1, turns: 0, tokens_in: 0, tokens_out: 0, cache_read: 0, cache_write: 0, cost_usd: 0 });
    const metrics = await call(app, "GET", "/api/metrics?days=1");
    assert.deepEqual((metrics.json.assistant as { dryrun: Json }).dryrun, { runs: 1, turns: 0, tokens_in: 0, tokens_out: 0, cache_read: 0, cache_write: 0, cost_usd: 0, cost_unknown: 0 });
    // Up to 64 KB the card shows the arguments whole, as the route carries them
    const [big, ...more] = proposals(res);
    assert.equal(more.length, 0, "the larger one was not proposed");
    assert.ok(String(big!.args).includes(whole), "the arguments whole");
    assert.equal((JSON.parse(String((big!.route as { body: string }).body)) as Json).text, whole);
    assert.ok(tools(res).includes("agents.run 413"));
    assert.match(JSON.stringify(seen[2]), /not proposed/);
  }));

// ---------- What came of a proposal while a message is at work ----------

test("Assistent: der Ausgang eines Vorschlags kommt an, während eine Nachricht arbeitet; derselbe Ausgang zweimal gibt dieselbe Antwort", () =>
  withServer(async (rt, app) => {
    await groundwork(app);
    assert.equal((await call(app, "POST", "/api/agents", { agent: AGENT })).status, 200);
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let entered = (): void => undefined;
    const working = new Promise<void>((r) => (entered = r));
    const model = scripted([
      () => turn({ calls: [{ name: "agents_run", args: { name: "rechnungseingang", subject: "Probe" } }] }),
      () => turn({ text: "Vorgeschlagen." }),
      async () => {
        entered();
        await gate;
        return turn({ text: "Noch etwas." });
      },
      () => turn({ text: "Gesehen." }),
    ]);
    useModel(rt, model.call);
    const browser = await rt.tokens!.create("browser");
    const first = await call(app, "POST", "/api/assistant/ask", { message: "Starte rechnungseingang" }, browser.token);
    assert.equal(first.status, 200, first.text);
    const id = (first.json.conversation as { id: string }).id;
    const proposal = proposals(first)[0]!;
    // A second message is at work while the person's click reports what came of the card
    const second = call(app, "POST", "/api/assistant/ask", { conversation: id, message: "Und sonst?" }, browser.token);
    await working;
    const outcome = { proposal: String(proposal.id), state: "done", result: { job_id: "job-1" } };
    const reported = await call(app, "POST", "/api/assistant/ask", { conversation: id, outcome }, browser.token);
    assert.equal(reported.status, 200, reported.text);
    assert.equal(proposals(reported)[0]?.state, "done");
    assert.equal((reported.json.conversation as { busy: boolean }).busy, true);
    // The same report again: the same answer; another one: 409
    assert.equal((await call(app, "POST", "/api/assistant/ask", { conversation: id, outcome }, browser.token)).status, 200);
    const other = await call(app, "POST", "/api/assistant/ask", { conversation: id, outcome: { proposal: outcome.proposal, state: "dismissed" } }, browser.token);
    assert.equal(other.status, 409);
    assert.equal(other.json.code, "assistant_decided");
    release();
    const done = await second;
    assert.equal(done.status, 200, done.text);
    assert.equal(proposals(done)[0]?.state, "done", "the message's own saves do not undo it");
    // The model reads it with the next message, once
    const third = await call(app, "POST", "/api/assistant/ask", { conversation: id, message: "Was kam heraus?" }, browser.token);
    assert.equal(third.status, 200, third.text);
    const last = JSON.stringify(model.seen[3]!.at(-1));
    assert.match(last, /outcome of proposal/);
    assert.match(last, /job-1/);
    const doc = await (rt.store as MongoStateStore).connection().db.collection("assistant_conversations").findOne({ _id: id as never });
    assert.deepEqual(doc?.outcomes, [], "folded into the entries");
    assert.equal((doc?.entries as Entry[]).find((e) => e.kind === "proposal")?.state, "done");
  }));

// ---------- A sentence's filter of runs tells apart what a run waits for ----------

test("Assistent: „Läufe, die auf eine Antwort warten“ wird status=waiting_approval mit step=question", () =>
  withServer(async (rt, app) => {
    useModel(rt, () =>
      Promise.resolve(turn({ calls: [{ name: "set_filter", args: { status: "waiting_approval", step: "question", explanation: "Läufe, die auf eine Antwort warten" } }] })),
    );
    const res = await call(app, "POST", "/api/assistant/filter", { place: "runs", sentence: "Läufe, die auf eine Antwort warten" });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.json.filter, { status: "waiting_approval", step: "question" });
  }));
