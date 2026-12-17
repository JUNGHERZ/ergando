// The contract test for StateStore against MongoDB (replica set from mongodb-memory-server).

import { strict as assert } from "node:assert";
import test from "node:test";
import { redactMongoUri } from "./store-mongo.js";
import { storeContract } from "../testing/store-contract.js";
import { makeMongoTestStore, makeTenantTestStore } from "../testing/store.js";

storeContract("MongoDB", makeMongoTestStore);
// The same contract in a tenant's view, beside another tenant's data of the same names
storeContract("MongoDB im Mandanten", makeTenantTestStore);

test("redactMongoUri: Passwörter verschwinden aus Meldungen, der Rest bleibt lesbar", () => {
  assert.equal(redactMongoUri("mongodb://nutzer:geheim@db:27017/ergando?replicaSet=rs0"), "mongodb://nutzer:***@db:27017/ergando?replicaSet=rs0");
  assert.equal(redactMongoUri("mongodb+srv://a:b%40c@cluster.example.net/x"), "mongodb+srv://a:***@cluster.example.net/x");
  assert.equal(redactMongoUri("mongodb://127.0.0.1:27017/ergando?replicaSet=rs0"), "mongodb://127.0.0.1:27017/ergando?replicaSet=rs0");
});

// Filtered run lists have indexes in the list's order, and the ones they replace go away.
test("Mongo-Store: gefilterte Lauflisten haben Indizes in Listenreihenfolge, ersetzte verschwinden beim Öffnen", async () => {
  const { MongoStateStore } = await import("./store-mongo.js");
  const { mongoTestUri, uniqueDbName } = await import("../testing/mongo.js");
  const uri = await mongoTestUri();
  const dbName = uniqueDbName();
  const first = new MongoStateStore({ uri, dbName });
  await first.init();
  const runs = first.connection().db.collection("runs");
  // As an installation up to 0.2.34 had them
  await runs.createIndex({ ts_start: -1 });
  await runs.createIndex({ status: 1, ts_start: 1 });
  await runs.createIndex({ agent: 1, ts_start: 1 });
  await first.close();

  const second = new MongoStateStore({ uri, dbName });
  await second.init();
  const names = (await second.connection().db.collection("runs").indexes()).map((i) => i.name);
  await second.connection().db.dropDatabase();
  await second.close();
  assert.ok(names.includes("status_1_ts_start_1_run_id_1") && names.includes("agent_1_ts_start_1_run_id_1"), names.join(", "));
  for (const old of ["ts_start_-1", "status_1_ts_start_1", "agent_1_ts_start_1"]) assert.ok(!names.includes(old), `${old} ist weg`);
});

// Runs and events an older version wrote are brought into the current shape on opening.
test("Mongo-Store: Läufe und Events von vor 0.3.0 werden beim Öffnen umgestellt, ohne Neues anzufassen", async () => {
  const { MongoStateStore } = await import("./store-mongo.js");
  const { mongoTestUri, uniqueDbName } = await import("../testing/mongo.js");
  const { activityOf } = await import("./run-log.js");
  const uri = await mongoTestUri();
  const dbName = uniqueDbName();
  // As 0.2.x wrote them: old statuses, a global event number with its unique index
  const { MongoClient } = await import("mongodb");
  const raw = new MongoClient(uri);
  await raw.connect();
  const db = raw.db(dbName);
  const run = (run_id: string, status: string) => ({
    run_id, ts_start: "2026-12-01T08:00:00.000Z", ts_end: status === "running" ? null : "2026-12-01T08:00:05.000Z", agent: "a", skill: "a/t", trigger: "t",
    agent_version: 1, source: "s", item_id: run_id, subject: run_id, mode: "agent", status, tool_calls: 1, tokens_in: 0, tokens_out: 0, provider: "", model: "", cost_usd: null, detail: "",
  });
  await db.collection("runs").insertMany([run("r-ok", "ok"), run("r-esc", "escalated"), run("r-int", "interrupted"), run("r-run", "running")]);
  await db.collection("events").createIndex({ id: 1 }, { unique: true });
  await db.collection("events").insertMany([
    { id: 1, ts: "2026-12-01T08:00:01.000Z", run_id: "r-ok", skill: "a/t", message_id: "r-ok", tool: "agent.turn", status: "ok", detail: "Durchgang 1", args: null },
    { id: 2, ts: "2026-12-01T08:00:02.000Z", run_id: "r-esc", skill: "a/t", message_id: "r-esc", tool: "notify.escalate", status: "escalated", detail: "Grund", args: JSON.stringify({ reason: "Grund" }) },
    { id: 3, ts: "2026-12-01T08:00:03.000Z", run_id: "r-ok", skill: "a/t", message_id: "r-ok", tool: "mail.forward", status: "ok", detail: "weitergeleitet", args: JSON.stringify({ to: "x@example.de" }) },
  ]);
  await raw.close();

  const store = new MongoStateStore({ uri, dbName });
  await store.init();
  try {
    const byId = async (id: string) => {
      const r = await store.getRun(id);
      return [r?.status, r?.outcome, r?.seq];
    };
    assert.deepEqual(await byId("r-ok"), ["succeeded", null, 2]);
    assert.deepEqual(await byId("r-esc"), ["succeeded", "escalated", 1]);
    assert.deepEqual(await byId("r-int"), ["failed", "interrupted", 0]);
    assert.deepEqual(await byId("r-run"), ["running", null, 0], "ein laufender bleibt laufend, bis der Daemon aufräumt");
    const events = await store.eventsByRun("r-ok");
    assert.deepEqual(events.map((e) => [e.seq, e.type]), [[1, "legacy"], [2, "legacy"]]);
    assert.deepEqual(
      activityOf(events).map((r) => [r.tool, r.status, r.detail, r.args ?? null]),
      [
        ["agent.turn", "ok", "Durchgang 1", null],
        ["mail.forward", "ok", "weitergeleitet", { to: "x@example.de" }],
      ],
    );
    // A new process takes the old running run over and writes on the converted data
    assert.deepEqual((await store.orphanedRuns("neu")).map((r) => r.run_id), ["r-run"]);
    const taken = await store.claimRun("r-run", "neu", { takeover: true });
    await store.appendEvent("r-run", taken.epoch, { type: "run.status", data: {}, status: "failed", outcome: "interrupted" });
    assert.deepEqual(await byId("r-run"), ["failed", "interrupted", 2]);
    await store.createRun({ runId: "r-neu", skill: "a/t", itemId: "i", mode: "agent" });
    const names = (await store.connection().db.collection("events").indexes()).map((i) => i.name);
    assert.ok(!names.includes("id_1"), "der alte eindeutige Index ist weg");
    // Opening again changes nothing more
    const again = new MongoStateStore({ uri, dbName });
    await again.init();
    assert.deepEqual(await byId("r-esc"), ["succeeded", "escalated", 1]);
    assert.equal((await again.eventsByRun("r-ok")).length, 2);
    await again.close();
  } finally {
    await store.connection().db.dropDatabase();
    await store.close();
  }
});

// A 0.2.x database that never had an event still has the old unique index on events.
test("Mongo-Store: eine 0.2.x-Datenbank ohne Events verliert die alten Indizes, neue Events lassen sich schreiben", async () => {
  const { MongoStateStore } = await import("./store-mongo.js");
  const { mongoTestUri, uniqueDbName } = await import("../testing/mongo.js");
  const { MongoClient } = await import("mongodb");
  const uri = await mongoTestUri();
  const dbName = uniqueDbName();
  const raw = new MongoClient(uri);
  await raw.connect();
  const db = raw.db(dbName);
  // As 0.2.35 created them on every opening, also without a single event
  await db.collection("events").createIndex({ id: 1 }, { unique: true });
  await db.collection("events").createIndex({ run_id: 1, id: 1 }, { unique: true });
  const store = new MongoStateStore({ uri, dbName });
  await store.init();
  try {
    await store.createRun({ runId: "r-1", skill: "a/t", itemId: "i-1", mode: "agent" });
    await store.createRun({ runId: "r-2", skill: "a/t", itemId: "i-2", mode: "agent" });
    const { epoch } = await store.claimRun("r-1", "w");
    await store.appendEvent("r-1", epoch, { type: "model.request", data: { turn: 1 } });
    // Another process takes it over and writes on: no clash with the old index either
    const taken = await store.claimRun("r-1", "anderer", { takeover: true });
    await store.appendEvent("r-1", taken.epoch, { type: "model.request", data: { turn: 2 } });
    const names = (await db.collection("events").indexes()).map((i) => i.name);
    assert.ok(!names.includes("id_1") && !names.includes("run_id_1_id_1"), names.join(", "));
    // Schema 5 since 0.3.29 (number, turns and duration of every run)
    assert.equal((await db.collection("meta").findOne({ _id: "schema" as never }))?.version, 6, "die Umstellung ist vermerkt");
  } finally {
    await db.dropDatabase();
    await raw.close();
    await store.close();
  }
});

// A migration cut off halfway, and two openings at once, number without gaps or doubles.
test("Mongo-Store: eine abgebrochene Umstellung macht ohne Lücke und Doppel weiter, auch bei zwei Öffnungen zugleich", async () => {
  const { MongoStateStore } = await import("./store-mongo.js");
  const { mongoTestUri, uniqueDbName } = await import("../testing/mongo.js");
  const { MongoClient } = await import("mongodb");
  const uri = await mongoTestUri();
  const dbName = uniqueDbName();
  const raw = new MongoClient(uri);
  await raw.connect();
  const db = raw.db(dbName);
  const run = (run_id: string) => ({
    run_id, ts_start: "2026-12-01T08:00:00.000Z", ts_end: "2026-12-01T08:00:05.000Z", agent: "a", skill: "a/t", trigger: "t",
    agent_version: 1, source: "s", item_id: run_id, subject: run_id, mode: "agent", status: "ok", tool_calls: 1, tokens_in: 0, tokens_out: 0, provider: "", model: "", cost_usd: null, detail: "",
  });
  await db.collection("runs").insertMany([run("r-1"), run("r-2")]);
  let id = 0;
  const row = (run_id: string) => ({ id: ++id, ts: "2026-12-01T08:00:01.000Z", run_id, skill: "a/t", message_id: run_id, tool: "notify.log", status: "ok", detail: `Zeile ${id}`, args: null });
  for (let i = 0; i < 6; i++) await db.collection("events").insertOne(row("r-1"));
  for (let i = 0; i < 3; i++) await db.collection("events").insertOne(row("r-2"));
  // An opening of 0.3.0 numbered the first three rows of r-1, then the process ended
  const done = await db.collection("events").find({ run_id: "r-1" }).sort({ _id: 1 }).limit(3).toArray();
  for (const [i, d] of done.entries()) {
    await db.collection("events").updateOne({ _id: d._id }, { $set: { seq: i + 1, thread_id: "main", epoch: 0, type: "legacy", data: "{}" }, $unset: { id: "" } });
  }
  const a = new MongoStateStore({ uri, dbName });
  const b = new MongoStateStore({ uri, dbName });
  try {
    await Promise.all([a.init(), b.init()]);
    assert.deepEqual((await a.eventsByRun("r-1")).map((e) => e.seq), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual((await a.eventsByRun("r-2")).map((e) => e.seq), [1, 2, 3]);
    assert.deepEqual([(await a.getRun("r-1"))?.seq, (await a.getRun("r-2"))?.seq], [6, 3]);
    // Read in the order they were written: the cut-off prefix first, then the rest
    const details = (await a.eventsByRun("r-1")).map((e) => (e.data as { detail?: string }).detail ?? "");
    assert.deepEqual(details.slice(3), ["Zeile 4", "Zeile 5", "Zeile 6"]);
  } finally {
    await db.dropDatabase();
    await raw.close();
    await a.close();
    await b.close();
  }
});

// Once converted, an opening reads nothing more to find out.
test("Mongo-Store: ist die Umstellung vermerkt, sieht ein weiteres Öffnen nicht mehr nach", async () => {
  const { MongoStateStore } = await import("./store-mongo.js");
  const { mongoTestUri, uniqueDbName } = await import("../testing/mongo.js");
  const uri = await mongoTestUri();
  const dbName = uniqueDbName();
  const store = new MongoStateStore({ uri, dbName });
  await store.init();
  const db = store.connection().db;
  try {
    // A row in the old shape written afterwards (no version writes one any more) stays as it is
    await db.collection("runs").insertOne({ run_id: "r-alt", status: "ok", ts_start: "2026-12-01T08:00:00.000Z" });
    await store.init();
    assert.equal((await db.collection("runs").findOne({ run_id: "r-alt" }))?.status, "ok");
  } finally {
    await db.dropDatabase();
    await store.close();
  }
});

// Two openings that both migrate could number the same run twice; one waits for the other.
test("Mongo-Store: die Umstellung macht nur eine Öffnung zur Zeit, eine zweite wartet, und vermerkt wird erst nach den Indizes", async () => {
  const { MongoStateStore } = await import("./store-mongo.js");
  const { mongoTestUri, uniqueDbName } = await import("../testing/mongo.js");
  const { MongoClient } = await import("mongodb");
  const uri = await mongoTestUri();
  const dbName = uniqueDbName();
  const raw = new MongoClient(uri);
  await raw.connect();
  const db = raw.db(dbName);
  const run = (run_id: string) => ({
    run_id, ts_start: "2026-12-01T08:00:00.000Z", ts_end: "2026-12-01T08:00:05.000Z", agent: "a", skill: "a/t", trigger: "t",
    agent_version: 1, source: "s", item_id: run_id, subject: run_id, mode: "agent", status: "ok", tool_calls: 1, tokens_in: 0, tokens_out: 0, provider: "", model: "", cost_usd: null, detail: "",
  });
  let id = 0;
  for (let r = 0; r < 40; r++) {
    await db.collection("runs").insertOne(run(`r-${r}`));
    for (let e = 0; e < 3; e++) {
      await db.collection("events").insertOne({ id: ++id, ts: "2026-12-01T08:00:01.000Z", run_id: `r-${r}`, skill: "a/t", message_id: `r-${r}`, tool: "notify.log", status: "ok", detail: `Zeile ${id}`, args: null });
    }
  }
  // Another opening holds the migration for a moment
  await db.collection("meta").insertOne({ _id: "migration" as never, owner: "andere", until: Date.now() + 1_500 });
  const a = new MongoStateStore({ uri, dbName });
  const b = new MongoStateStore({ uri, dbName });
  try {
    const t0 = Date.now();
    await Promise.all([a.init(), b.init()]);
    assert.ok(Date.now() - t0 >= 1_000, "erst nach dem Ablauf der fremden Sperre");
    for (let r = 0; r < 40; r++) assert.deepEqual((await a.eventsByRun(`r-${r}`)).map((e) => e.seq), [1, 2, 3], `r-${r}`);
    assert.equal((await db.collection("meta").findOne({ _id: "schema" as never }))?.version, 6);
    assert.equal(await db.collection("meta").countDocuments({ _id: "migration" as never }), 0, "die Sperre ist wieder frei");
  } finally {
    await db.dropDatabase();
    await raw.close();
    await a.close();
    await b.close();
  }
});

