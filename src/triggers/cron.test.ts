// Tests for the trigger plugins: schedules with a fake clock,
// manual runs with uploaded files from the API to the storage, collection
// limited to the sources a pass needs, and the plugin manifests.

import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { CronTrigger, CursorStore } from "./cron.js";
import { parseSource } from "../registry/index.js";
import { makeTestStore } from "../testing/store.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { TOKEN, withServer } from "../testing/server.js";
import type { Runtime } from "../engine/runtime.js";
import type { PollEndEvent } from "../engine/bus.js";

type Json = Record<string, unknown>;

test("Zeitplan: Ausdruck und Zeitzone werden beim Speichern geprüft, Vorgabe Europe/Berlin", () => {
  const ok = parseSource({ name: "morgens", kind: "cron", params: { schedule: "0 7 * * 1-5" } });
  assert.ok(ok.ok, JSON.stringify(ok));
  assert.equal(ok.value.kind === "cron" ? ok.value.params.timezone : "", "Europe/Berlin");
  const badCron = parseSource({ name: "x", kind: "cron", params: { schedule: "jeden Morgen" } });
  assert.ok(!badCron.ok && badCron.issues.some((i) => i.path === "params.schedule"), JSON.stringify(badCron));
  const badZone = parseSource({ name: "x", kind: "cron", params: { schedule: "0 7 * * *", timezone: "Mars/Olympus" } });
  assert.ok(!badZone.ok && badZone.issues.some((i) => i.path === "params.timezone"));
  assert.ok(parseSource({ name: "hand", kind: "manual" }).ok);
});

test("Zeitplan mit Fake-Uhr: startet jetzt, einmal je Termin, Verpasstes wird ein Item, Zeitzone gilt", async () => {
  const t = await makeTestStore();
  try {
    const { db } = (t.store as MongoStateStore).connection();
    const cursors = new CursorStore(db);
    let now = new Date("2026-12-08T05:30:00Z"); // 06:30 in Berlin
    const cron = new CronTrigger("morgens", { schedule: "0 7 * * *", timezone: "Europe/Berlin", text: "Tagesbericht" }, cursors, () => now);

    assert.deepEqual(await cron.collect(), [], "ein neuer Zeitplan beginnt jetzt");
    now = new Date("2026-12-08T05:59:00Z");
    assert.deepEqual(await cron.collect(), [], "06:59 in Berlin: noch nicht fällig");

    now = new Date("2026-12-08T06:00:20Z"); // 07:00:20 in Berlin
    const [item] = await cron.collect();
    assert.ok(item, "um 7 Uhr Berliner Zeit fällig");
    assert.equal(item.kind, "cron");
    assert.equal(item.source, "morgens");
    assert.equal(item.payload.date, "2026-12-08T06:00:00.000Z");
    assert.equal(item.payload.bodyText, "Tagesbericht");
    assert.equal(item.payload.meta?.scheduled_for, "2026-12-08T06:00:00.000Z");
    assert.match(item.payload.subject, /08\.12\.26, 07:00/);
    // Not in the inbox yet (a crash before it): the same occurrence comes again, as the same item
    assert.equal((await cron.collect())[0]?.id, item.id, "ohne commit noch einmal derselbe Termin");
    await cron.commit();
    assert.deepEqual(await cron.collect(), [], "derselbe Termin nur einmal");

    // A restart in between: the position is in the database, a new instance continues from there
    const again = new CronTrigger("morgens", { schedule: "0 7 * * *", timezone: "Europe/Berlin" }, cursors, () => now);
    assert.deepEqual(await again.collect(), []);

    // Three days down: one item, the latest occurrence, with the number missed
    now = new Date("2026-12-11T09:00:00Z");
    const caught = await again.collect();
    assert.equal(caught.length, 1);
    assert.equal(caught[0]?.payload.date, "2026-12-11T06:00:00.000Z");
    assert.equal(caught[0]?.payload.meta?.missed, "2");
    await again.commit();
    // Item IDs carry the scheduled time: the same occurrence is the same item
    assert.notEqual(caught[0]?.id, item.id);

    // Deleted and created anew under the same name: a new source, it starts now
    // instead of firing what the old one missed
    const old = new CronTrigger("abends", { schedule: "0 19 * * *", timezone: "Europe/Berlin" }, cursors, () => now, "2026-12-01T00:00:00.000Z");
    now = new Date("2026-12-12T10:00:00Z");
    assert.deepEqual(await old.collect(), []);
    now = new Date("2026-12-14T10:00:00Z");
    const anew = new CronTrigger("abends", { schedule: "0 19 * * *", timezone: "Europe/Berlin" }, cursors, () => now, "2026-12-13T00:00:00.000Z");
    assert.deepEqual(await anew.collect(), [], "neu angelegt: nichts Verpasstes");
    assert.equal((await old.collect()).length, 1, "die alte Position hätte gefeuert");
    await cron.dispose();
    await again.dispose();
  } finally {
    await t.cleanup();
  }
});

async function call(app: FastifyInstance, method: "GET" | "POST", url: string, body?: Json) {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${TOKEN}` }, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, json: res.json<Json>() };
}

/** Starts the agent's manual run and waits for the end of its pass. */
async function runAndWait(rt: Runtime, app: FastifyInstance, name: string, body: Json): Promise<{ res: { status: number; json: Json }; pass?: PollEndEvent }> {
  let wake = (): void => {};
  const ended: PollEndEvent[] = [];
  const unsubscribe = rt.bus.subscribe((e) => {
    if (e.type !== "poll:end") return;
    ended.push(e.data);
    wake();
  });
  try {
    const res = await call(app, "POST", `/api/agents/${name}/run`, body);
    if (res.status !== 200) return { res };
    while (!ended.some((e) => e.jobId === res.json.jobId)) await new Promise<void>((r) => (wake = r));
    return { res, pass: ended.find((e) => e.jobId === res.json.jobId) as PollEndEvent };
  } finally {
    unsubscribe();
  }
}

test("Manueller Lauf: Text und Datei über die API landen als Item beim Agenten, die Datei in der Ablage", () =>
  withServer(async (rt, app) => {
    assert.equal((await call(app, "POST", "/api/sources", { source: { name: "hand", kind: "manual" } })).status, 200);
    const agent = await call(app, "POST", "/api/agents", {
      agent: {
        name: "belege",
        description: "Nimmt Belege von Hand entgegen",
        tools: ["storage.save_attachments"],
        policy: { allowed_paths: ["eingang"] },
        triggers: [{ id: "upload", source: "hand", match: { unseen_only: false }, fast_path: { action: "save_attachments", params: { folder: "eingang" } } }],
      },
    });
    assert.equal(agent.status, 200, JSON.stringify(agent.json));

    const pdf = Buffer.from("%PDF-1.7 Beleg 42").toString("base64");
    const { res, pass } = await runAndWait(rt, app, "belege", {
      subject: "Beleg 42",
      text: "Bitte ablegen.",
      files: { "beleg 42.pdf": { base64: pdf, content_type: "application/pdf" } },
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.match(String(res.json.item_id), /^manual:hand:/);
    assert.equal(pass?.runs, 1);
    assert.equal(pass?.byStatus.ok, 1);

    // The file waited under uploads/<item>/ until the item was in the inbox, then went; the fast path filed it
    const uploads = join(rt.config.dataDir, "uploads");
    assert.equal(readdirSync(uploads).length, 0);
    const filed = join(rt.ablageRoot, "eingang", "beleg 42.pdf");
    assert.ok(existsSync(filed));
    assert.equal(readFileSync(filed, "utf8"), "%PDF-1.7 Beleg 42");
    const runs = await call(app, "GET", "/api/runs?agent=belege");
    const run = (runs.json.runs as Json[])[0];
    assert.equal(run?.subject, "Beleg 42");
    assert.equal(run?.source, "hand");

    // A manual source that is switched off takes nothing: no trigger is left to take the input
    assert.ok((await rt.agentRegistry.saveSource({ name: "hand", kind: "manual", enabled: false })).ok);
    const offSource = await call(app, "POST", "/api/agents/belege/run", { text: "x" });
    assert.equal(offSource.status, 400, JSON.stringify(offSource.json));
    assert.equal(offSource.json.code, "no_manual_trigger");
    assert.ok((await rt.agentRegistry.saveSource({ name: "hand", kind: "manual" })).ok);

    // More than 100 files: refused, and nothing stays on disk
    const many: Record<string, string> = {};
    for (let i = 0; i < 101; i++) many[`f${i}.txt`] = Buffer.from("x").toString("base64");
    const tooMany = await call(app, "POST", "/api/agents/belege/run", { files: many });
    assert.equal(tooMany.status, 400, JSON.stringify(tooMany.json));
    assert.match(JSON.stringify(tooMany.json), /at most 100/);
    assert.equal(readdirSync(uploads).length, 0, "ein abgewiesener Lauf hinterlässt keine Dateien");

    // Without a manual trigger, or switched off: a clear refusal, nothing queued
    await call(app, "POST", "/api/sources", { source: { name: "postfach", kind: "fake" } });
    await call(app, "POST", "/api/agents", { agent: { name: "nur-mail", description: "x", tools: ["notify.log"], triggers: [{ id: "a", source: "postfach" }] } });
    const none = await call(app, "POST", "/api/agents/nur-mail/run", { text: "x" });
    assert.equal(none.status, 400);
    assert.equal(none.json.code, "no_manual_trigger");
    await call(app, "POST", "/api/agents/belege/disable");
    const off = await call(app, "POST", "/api/agents/belege/run", { text: "x" });
    assert.equal(off.status, 409);
    assert.equal(off.json.code, "agent_off");
  }));

test("Ein Durchlauf bringt jede Warteschlange in die Inbox, jeder Agent bekommt sein Item", () =>
  withServer(async (rt, app) => {
    for (const name of ["hand-a", "hand-b"]) await call(app, "POST", "/api/sources", { source: { name, kind: "manual" } });
    for (const [agent, source] of [["agent-a", "hand-a"], ["agent-b", "hand-b"]] as const) {
      const res = await call(app, "POST", "/api/agents", {
        agent: { name: agent, description: "x", tools: ["notify.log"], triggers: [{ id: "t", source, match: { unseen_only: false } }] },
      });
      assert.equal(res.status, 200, JSON.stringify(res.json));
    }
    await rt.triggers.refresh();
    // The inbox keeps every item: a pass started for A takes B's queue too, and B runs
    await rt.triggers.enqueueManual("hand-b", { text: "für B" });
    const { pass } = await runAndWait(rt, app, "agent-a", { text: "für A" });
    assert.equal(pass?.runs, 2, "A und B je ihr Item");
    const { db } = (rt.store as MongoStateStore).connection();
    assert.equal(await db.collection("manual_items").countDocuments({}), 0, "beide Warteschlangen sind in der Inbox");
    const { pass: passB } = await runAndWait(rt, app, "agent-b", { text: "noch eins für B" });
    assert.equal(passB?.runs, 1, "B bekommt das neue");
  }));

// Collecting uses a source up, so a pass for one agent must
// take every agent on that source along, and a manual run stays with its agent.
test("Geteilte Quelle: Ein Durchlauf für einen Agenten nimmt den anderen nichts weg", () =>
  withServer(async (rt, app) => {
    await call(app, "POST", "/api/sources", { source: { name: "hand", kind: "manual" } });
    for (const agent of ["agent-a", "agent-b"]) {
      const res = await call(app, "POST", "/api/agents", {
        agent: { name: agent, description: "x", tools: ["notify.log"], triggers: [{ id: "t", source: "hand", match: { unseen_only: false } }] },
      });
      assert.equal(res.status, 200, JSON.stringify(res.json));
    }
    await rt.triggers.refresh();
    // B's manual run waits while A's pass takes the shared source
    await rt.triggers.enqueueManual("hand", { text: "für B", agent: "agent-b" });
    const { pass } = await runAndWait(rt, app, "agent-a", { subject: "für A" });
    assert.equal(pass?.runs, 2, "A und B je ihr eigenes Item");
    const runsA = (await call(app, "GET", "/api/runs?agent=agent-a")).json.runs as Json[];
    const runsB = (await call(app, "GET", "/api/runs?agent=agent-b")).json.runs as Json[];
    assert.deepEqual(runsA.map((r) => r.subject), ["für A"]);
    assert.deepEqual(runsB.map((r) => r.subject), ["Manueller Lauf über hand"]);
    const { db } = (rt.store as MongoStateStore).connection();
    assert.equal(await db.collection("manual_items").countDocuments({}), 0, "nichts bleibt liegen, nichts geht verloren");
  }));

// An item for a paused agent becomes a run of that agent waiting in the queue, instead of
// vanishing in another one's pass
test("Manuelles Item für einen pausierten Agenten wird ein wartender Lauf, statt im Durchlauf eines anderen zu verschwinden", () =>
  withServer(async (rt, app) => {
    await call(app, "POST", "/api/sources", { source: { name: "hand", kind: "manual" } });
    for (const agent of ["agent-a", "agent-b"]) {
      const res = await call(app, "POST", "/api/agents", {
        agent: { name: agent, description: "x", tools: ["notify.log"], triggers: [{ id: "t", source: "hand", match: { unseen_only: false } }] },
      });
      assert.equal(res.status, 200, JSON.stringify(res.json));
    }
    await rt.triggers.refresh();
    await rt.triggers.enqueueManual("hand", { text: "für A", agent: "agent-a" });
    assert.equal((await call(app, "POST", "/api/agents/agent-a/pause", { reason: "Test" })).status, 200);

    const { pass } = await runAndWait(rt, app, "agent-b", { subject: "für B" });
    assert.equal(pass?.runs, 1, "nur B läuft");
    const { db } = (rt.store as MongoStateStore).connection();
    assert.equal(await db.collection("manual_items").countDocuments({}), 0, "beide Items sind in der Inbox");
    const waiting = (await call(app, "GET", "/api/runs?agent=agent-a&status=queued")).json.runs as Json[];
    assert.equal(waiting.length, 1, "A's Lauf wartet in der Warteschlange");
    assert.equal(waiting[0]?.status, "queued");

    assert.equal((await call(app, "POST", "/api/agents/agent-a/enable")).status, 200);
    const { pass: again } = await runAndWait(rt, app, "agent-a", {});
    assert.equal(again?.runs, 1, "nach dem Fortsetzen arbeitet A sein Item ab");
    assert.equal(((await call(app, "GET", "/api/runs?agent=agent-a&status=queued")).json.runs as Json[]).length, 0);

    // An item for an agent that no longer exists is taken and dropped, not kept forever
    await rt.triggers.enqueueManual("hand", { text: "für niemand", agent: "geloescht" });
    const { pass: third } = await runAndWait(rt, app, "agent-b", {});
    assert.equal(third?.runs, 0);
    assert.equal(await db.collection("manual_items").countDocuments({}), 0, "nichts bleibt ewig liegen");
  }));

test("agents.run nimmt nur einen Trigger, dessen match die Eingabe annimmt", () =>
  withServer(async (rt, app) => {
    await call(app, "POST", "/api/sources", { source: { name: "hand", kind: "manual" } });
    const res = await call(app, "POST", "/api/agents", {
      agent: {
        name: "belege",
        description: "x",
        tools: ["notify.log"],
        triggers: [{ id: "mit-datei", source: "hand", match: { unseen_only: false, has_attachment: true } }],
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const refused = await call(app, "POST", "/api/agents/belege/run", { text: "ohne Datei" });
    assert.equal(refused.status, 400);
    assert.equal(refused.json.code, "manual_no_match");
    const { db } = (rt.store as MongoStateStore).connection();
    assert.equal(await db.collection("manual_items").countDocuments({}), 0, "nichts eingereiht");
    // A file name of dots alone is stored under a safe name, not refused with a server path
    const { res: ok, pass } = await runAndWait(rt, app, "belege", { files: { "..": Buffer.from("x").toString("base64") } });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(pass?.runs, 1);
  }));

test("Trigger-Manifeste: jede Art mit Beschreibung und Schema ihrer Parameter", () =>
  withServer(async (_rt, app) => {
    const res = await call(app, "GET", "/api/triggers/kinds");
    const kinds = res.json.kinds as Array<{ kind: string; description: string; params: { properties?: Record<string, unknown>; required?: string[] } }>;
    assert.deepEqual(kinds.map((k) => k.kind), ["imap", "fake", "webhook", "cron", "manual", "smtp", "mailverse", "notion"]);
    assert.ok(kinds.find((k) => k.kind === "notion")?.params.required?.includes("token"));
    const cron = kinds.find((k) => k.kind === "cron");
    assert.ok(cron?.params.properties?.schedule && cron.params.properties.timezone);
    assert.deepEqual(cron?.params.required, ["schedule"]);
    assert.ok(kinds.find((k) => k.kind === "imap")?.params.required?.includes("password"));
  }));

test("Manuelle Warteschlange: ein Durchlauf nimmt höchstens 25 Einträge, der Rest wartet", () =>
  withServer(async (rt, app) => {
    assert.equal((await call(app, "POST", "/api/sources", { source: { name: "hand", kind: "manual" } })).status, 200);
    await rt.triggers.refresh();
    for (let i = 0; i < 30; i++) await rt.triggers.enqueueManual("hand", { text: `Eintrag ${i}` });
    const source = rt.triggers.sources.find((s) => s.name === "hand");
    assert.ok(source);
    const first = await source.collect();
    assert.equal(first.length, 25);
    assert.equal(first[0]?.payload.bodyText, "Eintrag 0", "die ältesten zuerst");
    // Until they are in the inbox the entries stay queued, held by their pass: another pass meanwhile takes only the rest
    const { db } = (rt.store as MongoStateStore).connection();
    const second = await source.collect();
    assert.equal(second.length, 5);
    assert.ok(second.every((i) => !first.some((f) => f.id === i.id)), "nie dieselben zweimal");
    assert.equal(await db.collection("manual_items").countDocuments({}), 30, "ohne commit bleiben alle eingereiht");
    // The second pass failed and gives its entries back; the first one's are in the inbox: then the rest comes again
    await source.release?.(second.map((i) => i.id));
    await source.commit?.(first.map((i) => i.id));
    assert.deepEqual((await source.collect()).map((i) => i.id), second.map((i) => i.id));
  }));
