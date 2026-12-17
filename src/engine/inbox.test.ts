// What waits for a human. An escalation knows its run, agent
// and number, and the run its escalation; resolving it takes a note, says who
// and when, and goes into the run's log. Escalations from before get their run
// once (schema 6). A sleeping run's wake-up can be put later (runs.extend),
// within the agent's longest wait, written into its log.

import { strict as assert } from "node:assert";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { makeMongoTestStore } from "../testing/store.js";
import { seedRun } from "../testing/runs.js";
import { TOKEN, withServer } from "../testing/server.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { NewEvent } from "../core/run-log.js";
import type { StateStore } from "../core/store.js";

type Json = Record<string, unknown>;

async function call(app: FastifyInstance, method: "GET" | "POST", url: string, body?: Json) {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${TOKEN}`, "accept-language": "de" }, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, body: res.json() as Json };
}

const BASE = { skill: "buchhaltung/rechnungen", agent: "buchhaltung", trigger: "rechnungen", mode: "agent" as const, source: "eingang" };

/** An escalated run with its escalation, as the runner writes it */
async function escalated(store: StateStore, runId: string, reason: string): Promise<void> {
  const escalation: NewEvent = {
    type: "run.escalation",
    data: { tool: "notify.escalate", reason },
    escalation: { skill: BASE.skill, message_id: `m-${runId}`, subject: `Rechnung ${runId}`, reason },
  };
  await seedRun(store, { ...BASE, runId, itemId: `i-${runId}`, subject: `Rechnung ${runId}`, status: "escalated", events: [escalation], summary: { detail: reason } });
}

/** A run asleep on a timer until `until` (as wait.timer leaves it) */
async function asleep(store: StateStore, runId: string, until: string, kind: "timer" | "until" = "timer"): Promise<void> {
  const { epoch } = await seedRun(store, { ...BASE, runId, itemId: `i-${runId}`, subject: "Lieferung", status: "running" });
  const now = new Date().toISOString();
  const due = kind === "timer" ? until : new Date(Date.now() + 5 * 60_000).toISOString();
  await store.appendEvent(runId, epoch, {
    type: "wait.started",
    data: { call_id: "c-1", tool: kind === "timer" ? "wait.timer" : "wait.until", kind, due_at: due, deadline: until },
    status: "waiting",
    current: { step: "wait", tool: kind === "timer" ? "wait.timer" : "wait.until", call: "c-1", until, since: now },
    wait: { callId: "c-1", tool: kind === "timer" ? "wait.timer" : "wait.until", kind, due_at: due, deadline: until },
  });
}

test("eine Eskalation kennt ihren Lauf, Agent und Nummer, der Lauf seine Eskalation", () =>
  withServer(async (rt, app) => {
    await escalated(rt.store, "r-esc", "Weiterleitung an eine fremde Adresse verlangt");
    const res = await call(app, "GET", "/api/escalations");
    assert.equal(res.status, 200);
    const [esc] = res.body.escalations as Array<Json>;
    assert.equal(esc?.run_id, "r-esc");
    assert.equal(esc?.agent, "buchhaltung");
    assert.equal(esc?.run_no, 1);
    assert.equal((await rt.store.getRun("r-esc"))?.escalation_id, esc?.id);
  }));

test("escalations.resolve mit Notiz: wer, wann und was, im Log des Laufs; ein zweites Mal ändert nichts, eine unbekannte ist 404", () =>
  withServer(async (rt, app) => {
    await escalated(rt.store, "r-esc", "Unklar, ob gesendet");
    const id = (await rt.store.listEscalations())[0]!.id;
    const res = await call(app, "POST", `/api/escalations/${id}/resolve`, { note: "In „Gesendet“ gefunden, nichts weiter zu tun." });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const esc = res.body.escalation as Json;
    assert.equal(esc.resolved, 1);
    assert.equal(esc.note, "In „Gesendet“ gefunden, nichts weiter zu tun.");
    assert.equal(esc.resolved_by, "Start-Token");
    assert.match(String(esc.resolved_at), /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(res.body.already, false);
    assert.deepEqual(await rt.store.listEscalations(), [], "nichts mehr offen");
    // The run's log has it, and the run knows
    const run = await rt.store.getRun("r-esc");
    assert.equal(run?.escalation_resolved, true);
    assert.equal(run?.status, "succeeded");
    assert.equal(run?.outcome, "escalated", "der Lauf endete eskaliert; aufgelöst ist die Eskalation");
    const rows = (await rt.store.lastActivity("r-esc", 50)).flatMap((x) => x.rows);
    assert.ok(rows.some((r) => r.type === "escalation.resolved" && r.detail === `Eskalation Nr. ${id} aufgelöst von Start-Token: In „Gesendet“ gefunden, nichts weiter zu tun.`), JSON.stringify(rows));
    // A second resolve keeps the first
    const again = await call(app, "POST", `/api/escalations/${id}/resolve`, { note: "anders" });
    assert.equal(again.status, 200);
    assert.equal(again.body.already, true);
    assert.equal((again.body.escalation as Json).note, "In „Gesendet“ gefunden, nichts weiter zu tun.");
    assert.equal((await rt.store.lastActivity("r-esc", 50)).flatMap((x) => x.rows).filter((r) => r.type === "escalation.resolved").length, 1);
    // Without a note, and an unknown one
    await escalated(rt.store, "r-esc2", "Grund");
    const id2 = (await rt.store.listEscalations())[0]!.id;
    assert.equal((await call(app, "POST", `/api/escalations/${id2}/resolve`)).status, 200);
    const missing = await call(app, "POST", "/api/escalations/999/resolve", { note: "x" });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, "not_found");
  }));

test("Schema 6 verknüpft ältere Eskalationen mit ihrem Lauf, eine aufgelöste auch am Lauf", async () => {
  const ts = await makeMongoTestStore();
  try {
    const db = (ts.store as MongoStateStore).connection().db;
    await escalated(ts.store, "r-alt-1", "Grund A");
    await escalated(ts.store, "r-alt-2", "Grund B");
    const [b, a] = await ts.store.listEscalations();
    await ts.store.resolveEscalation(b!.id, "Test");
    // As 0.3.31 left them: escalations without their run, runs without their escalation, schema 5
    await db.collection("escalations").updateMany({}, { $unset: { run_id: "", agent: "", run_no: "" } });
    await db.collection("runs").updateMany({}, { $unset: { escalation_id: "", escalation_resolved: "" } });
    await db.collection("meta").updateOne({ _id: "schema" as never }, { $set: { version: 5 } });
    const reopened = await ts.reopen();
    assert.equal((await db.collection("meta").findOne({ _id: "schema" as never }))?.version, 6);
    const all = await reopened.listEscalations(false);
    assert.deepEqual(
      all.map((e) => [e.id, e.run_id, e.agent, e.run_no]).sort(),
      [
        [a!.id, "r-alt-1", "buchhaltung", 1],
        [b!.id, "r-alt-2", "buchhaltung", 2],
      ].sort(),
    );
    assert.equal((await reopened.getRun("r-alt-1"))?.escalation_id, a!.id);
    assert.equal((await reopened.getRun("r-alt-1"))?.escalation_resolved, undefined);
    assert.equal((await reopened.getRun("r-alt-2"))?.escalation_resolved, true);
  } finally {
    await ts.cleanup();
  }
});

test("runs.extend: ein schlafender Lauf wacht später auf, im Log mit wer und bis wann; Grenzen und Fehler", () =>
  withServer(async (rt, app) => {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    await asleep(rt.store, "r-zzz", until);
    const res = await call(app, "POST", "/api/runs/r-zzz/extend", { by: "2h" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const later = new Date(Date.parse(until) + 2 * 3_600_000).toISOString();
    assert.equal(res.body.until, later);
    assert.equal(res.body.from, until);
    const [w] = await rt.store.waitsOf("r-zzz");
    assert.equal(w?.state, "open");
    assert.equal(w?.deadline, later);
    assert.equal(w?.due_at, later, "ein Wecker klingelt zur neuen Zeit");
    const run = await rt.store.getRun("r-zzz");
    assert.equal(run?.status, "waiting");
    assert.equal(run?.current?.until, later);
    const rows = (await rt.store.lastActivity("r-zzz", 50)).flatMap((x) => x.rows);
    assert.ok(rows.some((r) => r.type === "wait.extended" && r.detail.startsWith(`Verlängert bis ${later.slice(0, 16).replace("T", " ")} UTC von Start-Token`)), JSON.stringify(rows));
    // A time of its own
    const at = new Date(Date.parse(later) + 3_600_000).toISOString();
    assert.equal((await call(app, "POST", "/api/runs/r-zzz/extend", { until: at })).status, 200);
    assert.equal((await rt.store.waitsOf("r-zzz"))[0]?.deadline, at);
    // Exactly one of the two, later than now and than before, within the agent's longest wait (7 days)
    assert.equal((await call(app, "POST", "/api/runs/r-zzz/extend", {})).status, 400);
    assert.equal((await call(app, "POST", "/api/runs/r-zzz/extend", { by: "1h", until: at })).status, 400);
    assert.equal((await call(app, "POST", "/api/runs/r-zzz/extend", { until: until })).status, 400, "früher als jetzt ausgemacht");
    assert.equal((await call(app, "POST", "/api/runs/r-zzz/extend", { by: "zwei Tage" })).status, 400);
    const tooLong = await call(app, "POST", "/api/runs/r-zzz/extend", { by: "8d" });
    assert.equal(tooLong.status, 400);
    assert.match(String(tooLong.body.error), /168 Stunden/);
    // A run that does not sleep, and one that does not exist
    await seedRun(rt.store, { ...BASE, runId: "r-fertig", itemId: "i-fertig", subject: "x" });
    assert.equal((await call(app, "POST", "/api/runs/r-fertig/extend", { by: "1h" })).status, 409);
    assert.equal((await call(app, "POST", "/api/runs/r-nichts/extend", { by: "1h" })).status, 404);
  }));

test("runs.extend bei einem Wächter: die Frist rückt, die nächste Prüfung bleibt", () =>
  withServer(async (rt, app) => {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    await asleep(rt.store, "r-watch", until, "until");
    const before = (await rt.store.waitsOf("r-watch"))[0]!;
    assert.equal((await call(app, "POST", "/api/runs/r-watch/extend", { by: "1d" })).status, 200);
    const after = (await rt.store.waitsOf("r-watch"))[0]!;
    assert.equal(after.deadline, new Date(Date.parse(until) + 86_400_000).toISOString());
    assert.equal(after.due_at, before.due_at, "die nächste Prüfung bleibt, wann sie war");
  }));
