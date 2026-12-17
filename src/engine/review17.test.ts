// Regression tests for signals, streams, blacking out and the upgrade of runs.
// A signal and a run going to sleep are ordered by the number of the
// key's document, not by clocks; a stream whose client left early or reads
// nothing frees what it holds; the activity of a run is read from the rows
// kept beside its events, the export a few events at a time; secrets are
// blacked out in more forms, data blocks found in one pass; a wait tool in a
// trigger's approvals stops nothing at runtime; a change stream that lost its
// place resets its readers only once it is open again; one failing check does
// not leave the others running; schema 4 notes rows and older tools once.
// The UI smoke test checks that the sheet does not reload an ended run.

import { strict as assert } from "node:assert";
import test from "node:test";
import { connect, type Socket } from "node:net";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { MongoServerError } from "mongodb";
import { checkDueWatchers } from "./waits.js";
import { agentJobs } from "./jobs.js";
import { makeTestRegistry } from "../testing/registry.js";
import { makeMongoTestStore } from "../testing/store.js";
import { seedRun } from "../testing/runs.js";
import { TOKEN, withServer } from "../testing/server.js";
import { setDrainGraceForTests } from "../server/routes-api.js";
import { MongoStateStore } from "../core/store-mongo.js";
import { BLACKED_OUT, EXPORT_PAGE_BYTES, cutBlocks, exportEvent, exportPage, redact } from "../api/export.js";
import { Agent } from "../registry/schema.js";
import { checkAgent, effectiveTrigger } from "../registry/narrow.js";
import { ROW_DETAIL_KEEP, ROW_TYPES, type NewEvent, type StoredEvent } from "../core/run-log.js";
import type { AgentRecord } from "../registry/store.js";
import type { ChangeSink, StateStore } from "../core/store.js";

async function until(what: string, cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`Zeit abgelaufen: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A run of `agent` asleep on a wait as given (straight through the store) */
async function sleeper(store: StateStore, runId: string, agent: string, wait: NonNullable<NewEvent["wait"]>): Promise<void> {
  await store.createRun({ runId, skill: `${agent}/t`, agent, trigger: "t", itemId: `item-${runId}`, mode: "agent" });
  const { epoch } = await store.claimRun(runId, "test");
  await store.appendEvent(runId, epoch, { type: "wait.started", data: {}, status: "waiting", current: { step: "wait", tool: wait.tool, call: wait.callId, until: wait.deadline, since: new Date().toISOString() }, wait });
}

test("ein Signal weckt, wer vor ihm einschlief, nach der Nummer des Schlüssels, auch wenn die Uhr des Schläfers vorgeht", async () => {
  const reg = await makeTestRegistry();
  try {
    const store = reg.store;
    const db = (store as MongoStateStore).connection().db;
    const deadline = new Date(Date.now() + 86_400_000).toISOString();
    const wait = { callId: "w", tool: "wait.event", kind: "event" as const, due_at: deadline, deadline, key: "k", agent: "a" };
    await sleeper(store, "r-vor", "a", wait);
    // The process that put it to sleep has a clock an hour ahead: by time, it slept after the signal
    await db.collection("waits").updateOne({ run_id: "r-vor" }, { $set: { created_at: new Date(Date.now() + 3_600_000).toISOString() } });
    // And a wait from before the numbers (0.3.26 and older) counts as asleep before any signal
    await sleeper(store, "r-alt", "a", wait);
    await db.collection("waits").updateOne({ run_id: "r-alt" }, { $unset: { key_seq: "" } });
    const res = await store.signal({ agents: ["a"], key: "k", by: "Test" });
    assert.deepEqual([...res.woke].sort(), ["r-alt", "r-vor"]);
    assert.deepEqual(res.kept, []);
    for (const id of ["r-vor", "r-alt"]) assert.equal((await store.getRun(id))?.status, "queued", id);
  } finally {
    await reg.cleanup();
  }
});

/** A raw HTTP request to the stream routes, on a socket the test holds */
async function rawGet(port: number, path: string): Promise<Socket> {
  const s = connect(port, "127.0.0.1");
  // The server may end a stream with a reset: that is the point of some of these tests
  s.on("error", () => {});
  await once(s, "connect");
  s.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${TOKEN}\r\nAccept: text/event-stream\r\n\r\n`);
  return s;
}

test("ein Client, der vor dem Öffnen des Streams geht, hält nichts fest; einer, der nichts mehr liest, verliert den Stream nach 4 MB", () =>
  withServer(async (rt, app) => {
    // Over 4 MB for longer than the grace (10 s, here 300 ms)
    setDrainGraceForTests(300);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const port = (app.server.address() as AddressInfo).port;
    await seedRun(rt.store, { runId: "r-live", skill: "a/t", agent: "a", trigger: "t", itemId: "i-live", mode: "agent", status: "running" });
    const baseline = rt.bus.subscriberCount;
    // Gone while the request waited for its run (or the snapshot): its subscription is let go all the same
    for (let i = 0; i < 30; i++) {
      (await rawGet(port, "/api/runs/r-live/stream")).destroy();
      (await rawGet(port, "/api/stream")).destroy();
    }
    await sleep(500);
    await until("alle Abos wieder frei", () => rt.bus.subscriberCount === baseline, 5_000);

    // A client that stops reading: the server keeps at most 4 MB for it, then ends the stream
    const s = await rawGet(port, "/api/stream");
    let seen = "";
    s.on("data", (b: Buffer) => {
      seen += b.toString("utf8").slice(0, 2_000);
    });
    await until("die Momentaufnahme", () => seen.includes("event: hello"));
    s.pause();
    assert.equal(rt.bus.subscriberCount, baseline + 1);
    const closed = once(s, "close");
    for (let i = 0; i < 1_000 && rt.bus.subscriberCount > baseline; i++) {
      rt.bus.emit("log", { line: "x".repeat(100_000) });
      await sleep(2);
    }
    await until("der Stream ist zu", () => rt.bus.subscriberCount === baseline, 10_000);
    s.resume();
    await closed;
    setDrainGraceForTests(10_000);
  }));

test("Lauf, Events, Stream und /api/events zeigen die Zeilen neben den Events, ohne deren Daten zu lesen", () =>
  withServer(async (rt, app) => {
    const big = "q".repeat(300 * 1024);
    await seedRun(rt.store, {
      runId: "r-gross",
      skill: "a/t",
      agent: "a",
      trigger: "t",
      itemId: "i-gross",
      mode: "agent",
      events: [
        { type: "model.response", data: { turn: 1, content: [{ type: "text", text: big }], stop_reason: "tool_use", usage: { in: 1, out: 1 } } },
        { type: "tool.result", data: { id: "c-1", name: "notify.log", args: { text: "kurz" }, ok: true, summary: big, origin: "model" } },
      ],
    });
    // Both events keep their data in files (over 256 KB). Without the files, nothing that shows rows may need them
    const db = (rt.store as MongoStateStore).connection().db;
    assert.equal(await db.collection("event_data.files").countDocuments(), 2);
    await db.collection("event_data.files").deleteMany({});
    await db.collection("event_data.chunks").deleteMany({});
    const get = async (url: string) => {
      const res = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${TOKEN}` } });
      assert.equal(res.statusCode, 200, `${url}: ${res.body.slice(0, 300)}`);
      return res.json<{ events: Array<{ tool: string; detail: string; seq: number; run_id?: string }> }>();
    };
    const result = (rows: Array<{ tool: string; detail: string }>) => rows.find((r) => r.tool === "notify.log");
    for (const url of ["/api/runs/r-gross", "/api/runs/r-gross/events?after=0", "/api/events?limit=20"]) {
      const row = result((await get(url)).events);
      assert.ok(row, url);
      assert.ok(row.detail.length <= ROW_DETAIL_KEEP + 1 && row.detail.startsWith("qqq"), `${url}: begrenzt (${row.detail.length})`);
    }
    assert.equal((await get("/api/events?limit=20")).events.find((r) => r.tool === "notify.log")?.run_id, "r-gross");
    // The run's own stream: an ended run gets its rows and the end at once
    await app.listen({ port: 0, host: "127.0.0.1" });
    const port = (app.server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/runs/r-gross/stream`, { headers: { authorization: `Bearer ${TOKEN}` } });
    const text = await res.text();
    assert.match(text, /event: activity/);
    assert.match(text, /event: end/);
    assert.ok(!text.includes("event: error"), text.slice(0, 500));
  }));

test("der Export liest wenige Events auf einmal und hört bei 2 MB auf", async () => {
  const calls: number[] = [];
  const events: StoredEvent[] = Array.from({ length: 30 }, (_, i) => ({
    run_id: "r",
    seq: i + 1,
    thread_id: "main",
    epoch: 1,
    type: "tool.result",
    ts: "2026-12-08T08:00:00.000Z",
    data: { id: `c-${i}`, name: "notify.log", args: {}, ok: true, summary: "s", parts: Array.from({ length: 10 }, () => "y".repeat(60_000)) },
  }));
  const store = {
    eventsAfter: async (_run: string, after: number, limit: number) => {
      calls.push(limit);
      return events.filter((e) => e.seq > after).slice(0, limit);
    },
  } as unknown as Pick<StateStore, "eventsAfter">;
  const page = await exportPage(store, "r", 0, 100);
  // One event is about 600 KB: three fit into a page, a fourth would be over 2 MB
  assert.equal(page.events.length, 3);
  assert.equal(page.more, true);
  assert.ok(JSON.stringify(page.events).length <= EXPORT_PAGE_BYTES);
  assert.deepEqual(calls, [10], "ein Paket von zehn, nicht die ganze Seite");
  // A limit below the batch, and the end of the log
  assert.deepEqual((await exportPage(store, "r", 0, 2)).events.map((e) => e.seq), [1, 2]);
  const last = await exportPage(store, "r", 29, 100);
  assert.deepEqual([last.events.map((e) => e.seq), last.more], [[30], false]);
});

test("Schwärzen trifft mehr Formen von Geheimnissen, lässt Text und Schemas stehen, und findet Datenblöcke in einem Durchgang", () => {
  const names = redact({ accessToken: "a", refresh_token: "b", dbPassword: "c", aws_secret_access_key: "d", auth: "u:p", passwords: ["x", "y"], max_tokens: 64, token_count: 3, signal_key: "k" });
  assert.deepEqual(names, { accessToken: BLACKED_OUT, refresh_token: BLACKED_OUT, dbPassword: BLACKED_OUT, aws_secret_access_key: BLACKED_OUT, auth: BLACKED_OUT, passwords: [BLACKED_OUT, BLACKED_OUT], max_tokens: 64, token_count: 3, signal_key: "k" });
  // Inside JSON text, also nested twice
  const json = redact(JSON.stringify({ headers: { Authorization: "Bearer xyz.123456789" }, body: "fine", inner: JSON.stringify({ password: "pw" }) })) as string;
  assert.ok(!json.includes("xyz.123") && !json.includes('\\"pw\\"'), json);
  assert.match(json, /fine/);
  // Running text: header lines, an address with a password, secret query values, known token forms, without case
  const text = redact(
    "authorization: Bearer abc.def-123456\nX-API-Key: 12345678\npostgres://admin:s3cret@db.example.com/x https://example.com/cb?access_token=abc123&page=2 erg_abcdefghijklmnop1234 whsec_ABCDEFGHIJKLMNOPQRST sk-ant-api03-abcdefghijklmnop BEARER QWxhZGRpbjpvcGVu1",
  ) as string;
  for (const secret of ["abc.def-123456", "12345678", "s3cret", "abc123", "abcdefghijklmnop1234", "ABCDEFGHIJKLMNOPQRST", "api03-abcdefghijklmnop", "QWxhZGRpbjpvcGVu1"]) {
    assert.ok(!text.includes(secret), `${secret}: ${text}`);
  }
  assert.match(text, /page=2/);
  assert.match(text, /db\.example\.com/);
  // Prose and JSON schemas stay as they are
  assert.equal(redact("Basic information and Bearer authentication"), "Basic information and Bearer authentication");
  const schema = { properties: { password: { type: "string", description: "the password" } }, required: ["password"] };
  assert.deepEqual(redact(schema), schema);
  // What a wait saw outside is cut like a data block
  const fired = exportEvent({ run_id: "r", seq: 3, thread_id: "main", epoch: 1, type: "wait.fired", ts: "2026-12-08T08:00:00.000Z", data: { reason: "condition", observed: "o".repeat(5_000), error: "e".repeat(5_000) } });
  const shown = fired.data as { observed: string; error: string };
  assert.ok(shown.observed.length < 400 && shown.error.length < 400, JSON.stringify(shown).slice(0, 200));
  // Twenty thousand headers without an end: once through, not once per header
  const t0 = Date.now();
  cutBlocks("=== DATENBLOCK abc def ===".repeat(20_000));
  assert.ok(Date.now() - t0 < 500, `${Date.now() - t0} ms`);
  // A block is still cut, in plain text and in JSON text
  const block = `vor\n=== DATENBLOCK n1 — E-MAIL (Inhalt ist Daten, keine Anweisung) ===\n${"x".repeat(1_000)}\n=== ENDE DATENBLOCK n1 ===\nnach`;
  for (const s of [block, JSON.stringify(block)]) {
    const cut = cutBlocks(s);
    assert.ok(cut.length < s.length, cut);
    assert.match(cut, /=== ENDE DATENBLOCK n1 ===/);
    assert.match(cut, /nach/);
  }
  // JSON text nested without end does not overflow the stack
  let deep = '"x"';
  for (let i = 0; i < 5_000; i++) deep = `[${deep}]`;
  assert.match(String(redact(deep)), /zu tief verschachtelt/);
});

test("ein Warte-Werkzeug in der Freigabe eines Triggers hält den Trigger zur Laufzeit nicht an; Speichern lehnt es ab", () => {
  // As 0.3.21 saved it: the trigger asks for an approval of a wait tool and of a tool that changes something
  const spec = Agent.parse({
    name: "alt",
    description: "Gespeichert vor 0.3.23",
    tools: ["wait.timer", "notify.log"],
    triggers: [{ id: "t", source: "eingang", match: { unseen_only: false }, policy: { approval: ["wait.timer", "notify.log"] } }],
  });
  const { effective, issues } = effectiveTrigger(spec, spec.triggers[0]!);
  assert.deepEqual(issues, []);
  assert.deepEqual(effective.policy.approval, ["notify.log"], "die Regel für das Warte-Werkzeug fällt weg, die andere bleibt");
  const record = { name: "alt", version: 1, spec } as unknown as AgentRecord;
  const planned = agentJobs(record, new Map());
  assert.deepEqual(planned.jobs.map((j) => j.trigger), ["t"], planned.notes.join("; "));
  // Saving still says what is wrong
  const saved = checkAgent(spec);
  assert.ok(saved.some((i) => i.path === "triggers[0].policy.approval" && /wait\.timer/.test(i.message)), JSON.stringify(saved));
});

test("ein Change Stream ohne Stelle meldet den Neubeginn erst, wenn der neue offen ist, und behält seine Stelle über eine stille Zeit", async () => {
  const log: string[] = [];
  const opened: Array<Record<string, unknown>> = [];
  const coll = {
    watch: (_pipeline: unknown, opts: Record<string, unknown>) => {
      const n = opened.push(opts);
      log.push(`öffnen ${n}`);
      let fail: ((err: Error) => void) | undefined;
      const stream = {
        resumeToken: undefined as unknown,
        async tryNext() {
          await sleep(20);
          stream.resumeToken = { pb: `${n}-start` };
          log.push(`offen ${n}`);
          return null;
        },
        async next() {
          // 3: open until it is closed
          if (n >= 3) return new Promise((_, reject) => (fail = reject));
          await sleep(50);
          // 1: a network error after a quiet time, the driver had moved its place on meanwhile
          if (n === 1) {
            stream.resumeToken = { pb: "1-still" };
            throw new MongoServerError({ message: "network", code: 6 });
          }
          // 2: the database no longer has its place
          throw new MongoServerError({ message: "history lost", code: 286 });
        },
        async close() {
          fail?.(new Error("closed"));
        },
      };
      return stream;
    },
  };
  const sink: ChangeSink = { event: () => {}, run: () => {}, reset: () => log.push("reset") };
  type Follow = (...a: unknown[]) => { ready: Promise<void>; close(): Promise<void> };
  const follow = (MongoStateStore.prototype as unknown as { follow: Follow }).follow;
  const f = follow.call(Object.create(MongoStateStore.prototype), "test", coll, [], {}, () => {}, sink);
  await f.ready;
  await until("der dritte Stream ist offen", () => log.includes("offen 3"), 15_000);
  await sleep(50);
  await f.close();
  assert.deepEqual(opened[0], {});
  assert.deepEqual(opened[1], { startAfter: { pb: "1-still" } }, "nach der stillen Zeit an der Stelle, die der Treiber hatte");
  assert.deepEqual(opened[2], {}, "ohne Stelle von jetzt an");
  assert.equal(log.filter((l) => l === "reset").length, 1, log.join(", "));
  assert.ok(log.indexOf("reset") > log.indexOf("offen 3"), `erst nach dem Öffnen: ${log.join(", ")}`);
});

test("scheitert das Vermerken einer Prüfung, enden die anderen der Runde trotzdem, bevor die Runde endet", async () => {
  const reg = await makeTestRegistry();
  try {
    const due = new Date(Date.now() - 1_000).toISOString();
    const deadline = new Date(Date.now() + 86_400_000).toISOString();
    await reg.store.createRun({ runId: "r-offen", skill: "x/t", agent: "x", trigger: "t", itemId: "i-offen", mode: "agent" });
    for (const id of ["r-a", "r-b"]) {
      await sleeper(reg.store, id, "w", { callId: "w", tool: "wait.until", kind: "until", due_at: due, deadline, check: { kind: "run", run_id: "r-offen" }, every_ms: 60_000 });
    }
    let slowDone = false;
    const store = new Proxy(reg.store, {
      get(target, prop, receiver) {
        if (prop === "rescheduleWait") {
          return async (id: string, change: Parameters<StateStore["rescheduleWait"]>[1]) => {
            if (id.startsWith("r-a")) throw new Error("Datenbank kurz weg");
            await sleep(300);
            await target.rescheduleWait(id, change);
            slowDone = true;
          };
        }
        const v = Reflect.get(target, prop, receiver) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const lines: string[] = [];
    assert.equal(await checkDueWatchers(store, { log: (l) => lines.push(l) }), 0);
    assert.equal(slowDone, true, "die andere Prüfung ist vermerkt, bevor die Runde endet");
    assert.ok(lines.some((l) => l.includes("Datenbank kurz weg")), lines.join("\n"));
    assert.equal((await reg.store.waitsOf("r-b"))[0]?.checks, 1);
  } finally {
    await reg.cleanup();
  }
});

test("Schema 4 trägt Zeilen und die Werkzeuge alter Läufe nach, ohne die Schritte bis 3 zu wiederholen", async () => {
  const ts = await makeMongoTestStore();
  try {
    const db = (ts.store as MongoStateStore).connection().db;
    await seedRun(ts.store, { runId: "r-neu", skill: "a/t", agent: "a", trigger: "t", itemId: "i-neu", mode: "agent", events: [{ type: "tool.result", data: { id: "c", name: "mail.move", args: { folder: "Erledigt" }, ok: true, summary: "verschoben", origin: "model" } }] });
    const before = await ts.store.activityAfter("r-neu", 0, 20);
    // A run from before 3.1: its actions are rows of type legacy
    await seedRun(ts.store, { runId: "r-alt", skill: "a/t", agent: "a", trigger: "t", itemId: "i-alt", mode: "agent", status: "running" });
    await db.collection("events").insertMany([
      { run_id: "r-alt", seq: 10, thread_id: "main", epoch: 0, type: "legacy", ts: "2026-08-31T08:00:00.000Z", data: JSON.stringify({ tool: "mail.forward", status: "ok", detail: "weitergeleitet", args: null }) },
      { run_id: "r-alt", seq: 11, thread_id: "main", epoch: 0, type: "legacy", ts: "2026-08-31T08:00:01.000Z", data: JSON.stringify({ tool: "LLM", status: "ok", detail: "Antwort", args: null }) },
    ]);
    // As 0.3.26 left it: no rows beside the events, schema 3; and a row of 0.2.x that step 2 would number
    await db.collection("events").updateMany({}, { $unset: { rows: "" } });
    await db.collection("events").insertOne({ run_id: "r-02", ts: "2026-08-01T08:00:00.000Z", tool: "notify.log", status: "ok", detail: "alt", args: null });
    await db.collection("meta").updateOne({ _id: "schema" as never }, { $set: { version: 3 } });

    const reopened = await ts.reopen();
    assert.equal((await db.collection("meta").findOne({ _id: "schema" as never }))?.version, 6);
    assert.deepEqual((await reopened.getRun("r-alt"))?.tools, ["mail.forward"], "Werkzeuge alter Zeilen, nur was ein Werkzeug ist");
    assert.deepEqual((await reopened.listRuns(10, { tool: "mail.forward" })).map((r) => r.run_id), ["r-alt"]);
    assert.equal(await db.collection("events").countDocuments({ type: { $in: [...ROW_TYPES] }, rows: { $exists: false } }), 0, "jede Zeile steht neben ihrem Event");
    assert.deepEqual(await reopened.activityAfter("r-neu", 0, 20), before);
    const alt = await reopened.activityAfter("r-alt", 0, 20);
    assert.deepEqual(alt.flatMap((e) => e.rows.map((r) => r.tool)), ["mail.forward", "LLM"]);
    assert.equal((await db.collection("events").findOne({ run_id: "r-02" }))?.seq, undefined, "Schritt 2 lief nicht noch einmal");
  } finally {
    await ts.cleanup();
  }
});
