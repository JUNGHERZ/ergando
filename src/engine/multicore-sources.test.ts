// Several core processes on one database: a source is collected on
// the timer and waited on (IMAP IDLE) by the one process that holds its lease.
// Two trigger registries with a scheduler and a Cluster each stand for two
// processes on the same data; a fake IMAP server counts their connections.
// A pass a person asks for collects from every source, and the inbox and the
// marks keep it to one item; a schedule's position moves compare-and-set, so a
// slower process never moves it back.

import { strict as assert } from "node:assert";
import test from "node:test";
import { FakeImapServer, type FakeImapClient } from "../testing/fake-imap.js";
import { withServer } from "../testing/server.js";
import { buildTriggerRegistry, type TriggerRegistry } from "../triggers/index.js";
import { CronTrigger, CursorStore } from "../triggers/cron.js";
import { Scheduler } from "./scheduler.js";
import { EventBus, type PollEndEvent } from "./bus.js";
import type { Runtime } from "./runtime.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { Cluster } from "../core/cluster.js";
import { makeTestStore } from "../testing/store.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Generous: it returns as soon as the condition holds, and a loaded machine (the whole suite at once) is slow
async function until(cond: () => boolean | Promise<boolean>, ms = 30_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await sleep(10);
  }
  return cond();
}

const watchers = (server: FakeImapServer): FakeImapClient[] => server.clients.filter((c) => c.role === "watch" && c.usable);

/** One core process: its own trigger registry, scheduler, bus and place in the cluster, on the runtime's data */
async function core(rt: Runtime, owner: string, server: FakeImapServer) {
  const { db } = (rt.store as MongoStateStore).connection();
  const triggers: TriggerRegistry = buildTriggerRegistry(rt.config, rt.store, rt.agentRegistry, {
    db,
    inbox: rt.inbox,
    imapClient: () => (role) => server.client(role),
    imapWatch: { settleMs: 50 },
    testTimeoutMs: 2_000,
  });
  await triggers.refresh();
  const cluster = new Cluster(db, owner, { beatMs: 60_000 });
  await cluster.init();
  await cluster.start();
  const bus = new EventBus();
  const ends: PollEndEvent[] = [];
  bus.subscribe((e) => {
    if (e.type === "poll:end") ends.push(e.data);
  });
  const scheduler = new Scheduler({ triggers, store: rt.store, runner: rt.runner, bus, agentRegistry: rt.agentRegistry, inbox: rt.inbox, cluster, pollIntervalMs: 3_600_000, log: () => {} });
  let stopped = false;
  return {
    owner,
    triggers,
    cluster,
    scheduler,
    ends,
    /** A pass and its end: the number of items it collected */
    async pass(reason: "poll" | "api" = "poll"): Promise<number> {
      const before = ends.length;
      scheduler.enqueue({ reason });
      assert.ok(await until(() => ends.length > before), `${owner}: pass ${reason} ends`);
      return ends[ends.length - 1]!.items;
    },
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      await scheduler.stop();
      await cluster.stop();
      await triggers.disposeAll();
    },
  };
}

async function inboxCount(rt: Runtime): Promise<number> {
  const { db } = (rt.store as MongoStateStore).connection();
  return db.collection("inbox").countDocuments({});
}

test("Mehrere Core-Prozesse: ein Postfach holt und wartet (IDLE) nur einer ab; endet er, übernimmt der andere", () =>
  withServer(async (rt) => {
    const server = new FakeImapServer();
    server.folder("INBOX");
    process.env.ERGANDO_TEST_IMAP_PASSWORD = "geheim";
    const saved = await rt.agentRegistry.saveSource({ name: "postfach", kind: "imap", params: { host: "postfach.imap.test", user: "p@example.de", password: "${env:ERGANDO_TEST_IMAP_PASSWORD}" } });
    assert.ok(saved.ok, JSON.stringify(saved));
    const a = await core(rt, "a", server);
    const b = await core(rt, "b", server);
    try {
      a.scheduler.start();
      assert.ok(await until(() => a.ends.length === 1), "a's first pass");
      b.scheduler.start();
      assert.ok(await until(() => b.ends.length === 1), "b's first pass");
      assert.deepEqual(
        (await a.cluster.leasesOf("source:")).map((l) => [l.key, l.owner]),
        [["source:postfach", "a"]],
      );
      assert.ok(await until(() => a.triggers.watching!("postfach")?.mode === "idle"), "a waits for news");
      assert.notEqual(b.triggers.watching!("postfach")?.mode, "idle", "b does not wait");
      assert.equal(watchers(server).length, 1, "one waiting connection for both processes");
      // News wakes a's pass; b's timed pass does not collect the source
      server.deliver("INBOX", "m-1@example.de", "Rechnung 1");
      assert.ok(await until(() => a.ends.length === 2), "news wakes a pass of a");
      assert.equal(a.ends[1]!.items, 1);
      assert.deepEqual(a.ends[1]!.sources, ["postfach"], "its end names the source that delivered");
      assert.equal(await b.pass("poll"), 0, "b's timed pass leaves the source to a");
      assert.equal(b.ends.at(-1)!.sources, undefined, "and names none");
      assert.equal(await inboxCount(rt), 1);
      // A pass a person asks for on b collects from every source: the mail is known, the inbox has it once
      server.deliver("INBOX", "m-2@example.de", "Rechnung 2");
      const [byA, byB] = await Promise.all([a.pass("poll"), b.pass("api")]);
      assert.ok(byA + byB >= 1, `the new mail was collected (${byA}, ${byB})`);
      assert.equal(await inboxCount(rt), 2, "each mail once in the inbox");
      // a ends: its lease goes back, b's next pass takes the source over and waits for its news
      await a.stop();
      assert.equal(watchers(server).length, 0, "a's waiting connection logged out");
      await b.pass("poll");
      assert.deepEqual(
        (await b.cluster.leasesOf("source:")).map((l) => [l.key, l.owner]),
        [["source:postfach", "b"]],
      );
      assert.ok(await until(() => b.triggers.watching!("postfach")?.mode === "idle"), "b waits for news now");
      server.deliver("INBOX", "m-3@example.de", "Rechnung 3");
      assert.ok(await until(async () => (await inboxCount(rt)) === 3), "b's news pass collects it");
      assert.equal(watchers(server).length, 1);
    } finally {
      await a.stop();
      await b.stop();
    }
  }));

test("Mehrere Core-Prozesse: verliert einer die Lease, ohne es zu merken (zu lange stehen geblieben), gibt er beim Herzschlag das Warten auf", () =>
  withServer(async (rt) => {
    const server = new FakeImapServer();
    server.folder("INBOX");
    process.env.ERGANDO_TEST_IMAP_PASSWORD = "geheim";
    assert.ok((await rt.agentRegistry.saveSource({ name: "postfach", kind: "imap", params: { host: "postfach.imap.test", user: "p@example.de", password: "${env:ERGANDO_TEST_IMAP_PASSWORD}" } })).ok);
    const a = await core(rt, "a", server);
    const b = await core(rt, "b", server);
    try {
      a.scheduler.start();
      assert.ok(await until(() => a.ends.length === 1));
      assert.ok(await until(() => a.triggers.watching!("postfach")?.mode === "idle"));
      // a stood still past its lease: b took it over meanwhile
      const { db } = (rt.store as MongoStateStore).connection();
      await db.collection("leases").updateOne({ _id: "source:postfach" as never }, { $set: { until: new Date(Date.now() - 1_000) } });
      b.scheduler.start();
      assert.ok(await until(() => b.ends.length === 1));
      assert.ok(await until(() => b.triggers.watching!("postfach")?.mode === "idle"), "b waits now");
      // a's next beat finds the lease gone and ends its wait
      await a.cluster.beat();
      assert.ok(await until(() => a.triggers.watching!("postfach")?.mode !== "idle"), "a waits no more");
      assert.ok(await until(() => watchers(server).length === 1), "one waiting connection");
    } finally {
      await a.stop();
      await b.stop();
    }
  }));

test("Zeitplan-Quelle: zwei Prozesse holen dieselbe Fälligkeit, ein Item; der langsamere setzt die Stelle nie zurück", async () => {
  const t = await makeTestStore();
  try {
    const cursors = new CursorStore((t.store as MongoStateStore).connection().db);
    let now = new Date("2026-12-17T08:00:30.000Z");
    const clock = () => now;
    const a = new CronTrigger("taeglich", { schedule: "* * * * *", timezone: "UTC" }, cursors, clock);
    const b = new CronTrigger("taeglich", { schedule: "* * * * *", timezone: "UTC" }, cursors, clock);
    assert.deepEqual(await a.collect(), [], "the schedule starts now");
    assert.deepEqual(await b.collect(), [], "b keeps a's start");
    now = new Date("2026-12-17T08:01:30.000Z");
    const [fromA, fromB] = await Promise.all([a.collect(), b.collect()]);
    assert.equal(fromA.length, 1);
    assert.deepEqual(fromB.map((i) => i.id), fromA.map((i) => i.id), "the same occurrence: the inbox keeps one");
    // a goes on; b, slower, commits only after a moved past the next occurrence
    await a.commit();
    now = new Date("2026-12-17T08:02:30.000Z");
    const next = await a.collect();
    assert.equal(next.length, 1);
    await a.commit();
    await b.commit();
    assert.equal(await cursors.get("cron:taeglich"), "2026-12-17T08:02:00.000Z", "b did not move it back");
    assert.deepEqual(await a.collect(), [], "nothing is collected twice");
  } finally {
    await t.cleanup();
  }
});
