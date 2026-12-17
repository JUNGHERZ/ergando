// Regression tests for streams, the export, time zones, escalations and waits.
// The stream of a run holds at most a page of its log for a reader
// that reads nothing, also after the run ended; runs.summary keeps the newest
// days or hours; a credential across the export's cut is blacked out whole; a
// time zone the database does not know is the caller's mistake; resolving an
// escalation tells every process; an extension binds to the wait it read; a
// timer a human put later between being found due and being fired does not
// fire. (What a human approves whole and a wait tool the agent lacks are tested
// in policy-rows.test.ts, the upgrade to schema 5 in runs-list.test.ts.)

import { strict as assert } from "node:assert";
import test from "node:test";
import http from "node:http";
import net from "node:net";
import { makeMongoTestStore } from "../testing/store.js";
import { seedRun } from "../testing/runs.js";
import { TOKEN, withServer } from "../testing/server.js";
import { setDrainGraceForTests, setHeartbeatForTests } from "../server/routes-api.js";
import { redact } from "../api/export.js";
import { WaitChanged, type NewEvent } from "../core/run-log.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { StateStore } from "../core/store.js";

const BASE = { skill: "a/t", agent: "a", trigger: "t", mode: "agent" as const, source: "eingang" };

/** A run asleep on a timer until `until` */
async function asleep(store: StateStore, runId: string, until: string): Promise<void> {
  const { epoch } = await seedRun(store, { ...BASE, runId, itemId: runId, subject: "Lieferung", status: "running" });
  await store.appendEvent(runId, epoch, {
    type: "wait.started",
    data: { call_id: "c-1", tool: "wait.timer", kind: "timer", due_at: until, deadline: until },
    status: "waiting",
    current: { step: "wait", tool: "wait.timer", call: "c-1", until, since: new Date().toISOString() },
    wait: { callId: "c-1", tool: "wait.timer", kind: "timer", due_at: until, deadline: until },
  });
}

test("ein Wecker, den ein Mensch zwischen Fälligwerden und Klingeln verlängert, klingelt nicht", async () => {
  const ts = await makeMongoTestStore();
  try {
    const now = new Date().toISOString();
    await asleep(ts.store, "r-due", new Date(Date.now() - 1_000).toISOString());
    const [due] = await ts.store.dueWaits(now, 10, { kinds: ["timer", "event"] });
    assert.ok(due, "der Wecker ist fällig");
    // Meanwhile a human extends it by an hour
    await ts.store.extendWait("r-due", new Date(Date.now() + 3_600_000).toISOString(), "Test");
    assert.equal(await ts.store.fireWait(due.id, { reason: "timer", at: now }), null, "er klingelt nicht mehr zur alten Zeit");
    assert.equal((await ts.store.getRun("r-due"))?.status, "waiting");
    assert.equal((await ts.store.waitsOf("r-due"))[0]?.state, "open");
    // One not extended fires as before
    await asleep(ts.store, "r-due2", new Date(Date.now() - 1_000).toISOString());
    const later = new Date().toISOString();
    const due2 = (await ts.store.dueWaits(later, 10, { kinds: ["timer", "event"] })).find((w) => w.run_id === "r-due2");
    assert.equal(await ts.store.fireWait(due2!.id, { reason: "timer", at: later }), "r-due2");
    assert.equal((await ts.store.getRun("r-due2"))?.status, "queued");
  } finally {
    await ts.cleanup();
  }
});

test("der Stream eines beendeten Laufs hält für einen Leser, der nichts liest, nicht seinen ganzen Verlauf im Speicher", () =>
  withServer(async (rt, app) => {
    // Which response is the stream's: every response that writes is noted
    const seen = new Set<http.ServerResponse>();
    const write = http.ServerResponse.prototype.write;
    http.ServerResponse.prototype.write = function (this: http.ServerResponse, ...args: Parameters<typeof write>) {
      seen.add(this);
      return write.apply(this, args);
    } as typeof write;
    setHeartbeatForTests(300);
    setDrainGraceForTests(800);
    const sock = new net.Socket();
    try {
      await seedRun(rt.store, { ...BASE, runId: "big", itemId: "big", subject: "Viel" });
      const row = { tool: "mail.read", status: "ok", detail: "d".repeat(4000), args: { a: "x".repeat(8000) } };
      const docs = Array.from({ length: 3000 }, (_, i) => ({ run_id: "big", seq: 100 + i, thread_id: "main", epoch: 1, type: "tool.result", ts: new Date().toISOString(), data: "{}", rows: [row] }));
      await (rt.store as MongoStateStore).connection().db.collection("events").insertMany(docs);
      await app.listen({ port: 0, host: "127.0.0.1" });
      const port = (app.server.address() as net.AddressInfo).port;
      await new Promise<void>((resolve) => sock.connect(port, "127.0.0.1", resolve));
      sock.pause();
      sock.write(`GET /api/runs/big/stream?after=0 HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\n\r\n`);
      let most = 0;
      let destroyed = false;
      let overAt: number | undefined;
      let goneAt: number | undefined;
      // Under the load of the whole suite the pages come slowly: wait for the stream to pass the limit, then for its end
      // (a stream that never ends fails after two minutes)
      const started = Date.now();
      while (!destroyed && Date.now() - started < 120_000) {
        await new Promise((r) => setTimeout(r, 100));
        const res = [...seen].find((r) => r.req?.url?.includes("/api/runs/big/stream"));
        if (res?.destroyed) {
          destroyed = true;
          goneAt = Date.now();
        } else if (res) {
          most = Math.max(most, res.writableLength);
          if (res.writableLength > 4 * 1024 * 1024) overAt ??= Date.now();
        }
      }
      // Not the whole log at once (about 36 MB here), held after the end until the client goes: the log waits
      // page by page for the reader (at most the limit and a page), and one that reads nothing loses the stream
      assert.ok(most > 0, "der Stream schrieb");
      assert.ok(most < 8 * 1024 * 1024, `gepuffert ${(most / 1048576).toFixed(1)} MB`);
      assert.equal(destroyed, true, `ein Leser, der nichts liest, verliert den Stream nach der Frist, sein Puffer wird frei (höchstens ${(most / 1048576).toFixed(1)} MB gepuffert)`);
      // Over the limit, the grace (0.8 s here) and a heartbeat or two: then the stream goes
      if (overAt !== undefined && goneAt !== undefined) assert.ok(goneAt - overAt < 10_000, `${goneAt - overAt} ms über der Grenze`);
    } finally {
      sock.destroy();
      http.ServerResponse.prototype.write = write;
      setHeartbeatForTests(15_000);
      setDrainGraceForTests(10_000);
    }
  }));

test("runs.summary behält über 1000 Stunden die neuesten, nicht die ältesten", () =>
  withServer(async (rt, app) => {
    const base = Date.parse("2026-12-09T00:00:00.000Z");
    const docs = Array.from({ length: 1005 }, (_, i) => ({ run_id: `h${i}`, ts_start: new Date(base - i * 3_600_000).toISOString(), status: "succeeded", outcome: null, agent: "a", skill: "a/t" }));
    await (rt.store as MongoStateStore).connection().db.collection("runs").insertMany(docs);
    const res = await app.inject({ method: "GET", url: "/api/runs/summary?buckets=hour", headers: { authorization: `Bearer ${TOKEN}` } });
    const buckets = (res.json() as { summary: { buckets: Array<{ at: string }> ; total: number } }).summary.buckets;
    assert.equal(buckets.length, 1000);
    assert.equal(buckets[buckets.length - 1]?.at, "2026-12-09T00", "die neueste Stunde ist dabei");
    assert.ok((buckets[0]?.at ?? "") > "2026-10-28", "die ältesten fallen weg");
  }));

test("ein Passwort über die Schnittkante des Exports wird ganz geschwärzt, bevor gekürzt wird", () => {
  // The cut keeps 8 KB of a text over 64 KB: the address with the password begins just before it
  const text = `${"a".repeat(8 * 1024 - 30)} postgres://admin:Sup3rS3cretPassw0rdValue1234@db.example.org/x ${"b".repeat(70_000)}`;
  const out = String((redact({ text }) as { text: string }).text);
  assert.ok(!out.includes("Sup3r"), out.slice(8 * 1024 - 60, 8 * 1024 + 40));
  assert.match(out, /gekürzt, \d+ Zeichen\]$/);
  for (const secret of [`ghp_${"A".repeat(36)}`, `Bearer abcdefghij${"k1".repeat(20)}`]) {
    const t = `${"c".repeat(8 * 1024 - 8)} ${secret} ${"d".repeat(70_000)}`;
    const o = String((redact({ t }) as { t: string }).t);
    assert.ok(!o.includes(secret.slice(0, 12)), `${secret.slice(0, 12)}: ${o.slice(8 * 1024 - 30, 8 * 1024 + 30)}`);
  }
});

test("eine Zeitzone, die die Datenbank nicht kennt, ist ein Fehler des Aufrufers (400), kein 500", () =>
  withServer(async (_rt, app) => {
    for (const tz of ["europe/berlin", "US/Pacific-New", "Mars/Olympus"]) {
      const res = await app.inject({ method: "GET", url: `/api/runs/summary?buckets=day&tz=${encodeURIComponent(tz)}`, headers: { authorization: `Bearer ${TOKEN}` } });
      assert.equal(res.statusCode, 400, `${tz}: ${res.body}`);
    }
    const ok = await app.inject({ method: "GET", url: "/api/runs/summary?buckets=day&tz=Europe/Berlin", headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(ok.statusCode, 200);
  }));

test("das Auflösen einer Eskalation zählt rev weiter, so sehen es die Ansichten aller Prozesse", async () => {
  const ts = await makeMongoTestStore();
  try {
    const escalation: NewEvent = { type: "run.escalation", data: { tool: "notify.escalate", reason: "x" }, escalation: { skill: BASE.skill, message_id: "m", subject: "s", reason: "x" } };
    await seedRun(ts.store, { ...BASE, runId: "r-e", itemId: "r-e", subject: "s", status: "escalated", events: [escalation], summary: { detail: "x" } });
    const before = (await ts.store.getRun("r-e"))!.rev;
    const [esc] = await ts.store.listEscalations();
    await ts.store.resolveEscalation(esc!.id, "Test", "erledigt");
    const after = await ts.store.getRun("r-e");
    assert.equal(after?.rev, before + 1);
    assert.equal(after?.escalation_resolved, true);
  } finally {
    await ts.cleanup();
  }
});

test("Verlängern gilt nur dem Wartepunkt und der Frist, die gelesen wurden; nie verkürzt es", async () => {
  const ts = await makeMongoTestStore();
  try {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    await asleep(ts.store, "r-x", until);
    const [w] = await ts.store.waitsOf("r-x");
    const later = new Date(Date.now() + 7_200_000).toISOString();
    // Another wait than the one read, or a deadline moved meanwhile: refused
    await assert.rejects(ts.store.extendWait("r-x", later, "Test", { waitId: "anders", deadline: until }), WaitChanged);
    await assert.rejects(ts.store.extendWait("r-x", later, "Test", { waitId: w!.id, deadline: new Date(Date.now() + 1_800_000).toISOString() }), WaitChanged);
    // Not later than the current deadline: refused too (it would shorten)
    await assert.rejects(ts.store.extendWait("r-x", new Date(Date.now() + 1_000_000).toISOString(), "Test", { waitId: w!.id, deadline: until }), WaitChanged);
    const res = await ts.store.extendWait("r-x", later, "Test", { waitId: w!.id, deadline: until });
    assert.equal(res?.until, later);
  } finally {
    await ts.cleanup();
  }
});
