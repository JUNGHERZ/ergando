// A source whose lease holder is gone: every beat takes the leases nobody
// holds, waits for the source's news at once and collects what came
// meanwhile, so nobody waits for the next timed pass of another process (up to
// the poll interval) before the source is collected again. Two trigger
// registries with a scheduler and a Cluster each stand for two processes on
// the same data; nobody asks for a pass here, and the poll interval is an hour.

import { strict as assert } from "node:assert";
import test from "node:test";
import { FakeImapServer, type FakeImapClient } from "../testing/fake-imap.js";
import { withServer } from "../testing/server.js";
import { buildTriggerRegistry, type TriggerRegistry } from "../triggers/index.js";
import { Scheduler } from "./scheduler.js";
import { EventBus, type PollEndEvent } from "./bus.js";
import type { Runtime } from "./runtime.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { Cluster, type ClusterOptions } from "../core/cluster.js";
import type { Db } from "mongodb";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Generous: it returns as soon as the condition holds, and a loaded machine is slow
async function until(cond: () => boolean | Promise<boolean>, ms = 30_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await sleep(10);
  }
  return cond();
}

const watchers = (server: FakeImapServer): FakeImapClient[] => server.clients.filter((c) => c.role === "watch" && c.usable);

/** A process that can die: its beats stop, its leases stay in the database until they run out */
class Mortal extends Cluster {
  dead = false;
  private beatAt = Date.now();
  private longest = 0;
  constructor(db: Db, owner: string, opts: ClusterOptions) {
    super(db, owner, opts);
  }
  override async beat(): Promise<void> {
    if (this.dead) return;
    await super.beat();
    this.longest = this.longestPause();
    this.beatAt = Date.now();
  }
  /** Between two beats that got through while it lived: a lease that is not much longer may have run out meanwhile */
  longestPause(): number {
    return this.dead ? this.longest : Math.max(this.longest, Date.now() - this.beatAt);
  }
}

/** One core process with short beats (the daemon's are 10 s) and an hour between timed passes */
async function core(rt: Runtime, owner: string, server: FakeImapServer, leaseMs: number) {
  const { db } = (rt.store as MongoStateStore).connection();
  const triggers: TriggerRegistry = buildTriggerRegistry(rt.config, rt.store, rt.agentRegistry, {
    db,
    inbox: rt.inbox,
    imapClient: () => (role) => server.client(role),
    imapWatch: { settleMs: 50 },
    testTimeoutMs: 2_000,
  });
  await triggers.refresh();
  const cluster = new Mortal(db, owner, { beatMs: 200, leaseMs });
  await cluster.init();
  await cluster.start();
  const bus = new EventBus();
  const ends: PollEndEvent[] = [];
  bus.subscribe((e) => {
    if (e.type === "poll:end") ends.push(e.data);
  });
  const lines: string[] = [];
  const scheduler = new Scheduler({ triggers, store: rt.store, runner: rt.runner, bus, agentRegistry: rt.agentRegistry, inbox: rt.inbox, cluster, pollIntervalMs: 3_600_000, log: (l) => lines.push(l) });
  let stopped = false;
  return {
    owner,
    triggers,
    cluster,
    scheduler,
    ends,
    lines,
    /** Ends cleanly: the leases go back */
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      await scheduler.stop();
      await cluster.stop();
      await triggers.disposeAll();
    },
    /** Dies: no beat any more, its waiting connection is gone, its leases stay until they run out */
    async die(): Promise<void> {
      if (stopped) return;
      stopped = true;
      cluster.dead = true;
      await scheduler.stop();
      await triggers.disposeAll();
    },
  };
}

async function inboxCount(rt: Runtime): Promise<number> {
  const { db } = (rt.store as MongoStateStore).connection();
  return db.collection("inbox").countDocuments({});
}

async function mailbox(rt: Runtime): Promise<FakeImapServer> {
  const server = new FakeImapServer();
  server.folder("INBOX");
  process.env.ERGANDO_TEST_IMAP_PASSWORD = "geheim";
  const saved = await rt.agentRegistry.saveSource({ name: "postfach", kind: "imap", params: { host: "postfach.imap.test", user: "p@example.de", password: "${env:ERGANDO_TEST_IMAP_PASSWORD}" } });
  assert.ok(saved.ok, JSON.stringify(saved));
  return server;
}

test("endet der Core, der ein Postfach hält, sauber, wartet der andere mit seinem nächsten Herzschlag auf Neues und holt, was inzwischen kam, ohne einen Durchlauf abzuwarten", () =>
  withServer(async (rt) => {
    const server = await mailbox(rt);
    const a = await core(rt, "a", server, 60_000);
    const b = await core(rt, "b", server, 60_000);
    try {
      a.scheduler.start();
      assert.ok(await until(() => a.ends.length === 1), "a's first pass");
      b.scheduler.start();
      assert.ok(await until(() => b.ends.length === 1), "b's first pass");
      assert.ok(await until(() => a.triggers.watching!("postfach")?.mode === "idle"), "a waits for news");
      // Several beats of b: the source is a's, b does not wait
      await sleep(600);
      assert.notEqual(b.triggers.watching!("postfach")?.mode, "idle", "b leaves a's source alone");
      server.deliver("INBOX", "m-1@example.de", "Rechnung 1");
      assert.ok(await until(async () => (await inboxCount(rt)) === 1), "a's news pass collects it");

      // a ends; a mail comes before anyone waits again
      await a.stop();
      server.deliver("INBOX", "m-2@example.de", "Rechnung 2");
      const passes = b.ends.length;
      assert.ok(await until(() => b.triggers.watching!("postfach")?.mode === "idle"), `b waits for news by itself (${JSON.stringify(b.triggers.watching!("postfach"))})`);
      assert.deepEqual(
        (await b.cluster.leasesOf("source:")).map((l) => [l.key, l.owner]),
        [["source:postfach", "b"]],
      );
      assert.ok(await until(async () => (await inboxCount(rt)) === 2), "the mail that came meanwhile is collected");
      // The item is in the inbox before its pass ends
      assert.ok(await until(() => b.ends.slice(passes).some((e) => e.sources?.includes("postfach") === true)), `by a pass of b for the source (${JSON.stringify(b.ends)})`);
      assert.ok(b.lines.some((l) => l.includes("postfach")), `b says it took the source over (${b.lines.join(" | ")})`);
      // From now on its news
      server.deliver("INBOX", "m-3@example.de", "Rechnung 3");
      assert.ok(await until(async () => (await inboxCount(rt)) === 3), "b's news pass collects it");
      assert.equal(watchers(server).length, 1, "one waiting connection");
    } finally {
      await a.stop();
      await b.stop();
    }
  }));

/** a holds the mailbox and dies, b takes it over once the lease has run out; false if a beat came too late to tell */
async function takeover(leaseMs: number): Promise<boolean> {
  let told = true;
  await withServer(async (rt) => {
    const server = await mailbox(rt);
    const a = await core(rt, "a", server, leaseMs);
    const b = await core(rt, "b", server, leaseMs);
    try {
      a.scheduler.start();
      assert.ok(await until(() => a.ends.length === 1), "a's first pass");
      b.scheduler.start();
      assert.ok(await until(() => b.ends.length === 1), "b's first pass");
      assert.ok(await until(() => a.triggers.watching!("postfach")?.mode === "idle"), "a waits for news");
      // Longer than a lease: a's beats keep it, b does not take it
      await sleep(leaseMs + 500);
      assert.deepEqual(
        (await b.cluster.leasesOf("source:")).map((l) => [l.key, l.owner]),
        [["source:postfach", "a"]],
        "a lease its holder renews stays its holder's",
      );
      assert.notEqual(b.triggers.watching!("postfach")?.mode, "idle");

      // a dies without giving anything back; a mail comes meanwhile
      await a.die();
      server.deliver("INBOX", "m-1@example.de", "Rechnung 1");
      assert.ok(
        await until(() => b.triggers.watching!("postfach")?.mode === "idle", leaseMs + 30_000),
        `b waits for news once a's lease ran out (${JSON.stringify(b.triggers.watching!("postfach"))})`,
      );
      assert.deepEqual(
        (await b.cluster.leasesOf("source:")).map((l) => [l.key, l.owner]),
        [["source:postfach", "b"]],
      );
      assert.ok(await until(async () => (await inboxCount(rt)) === 1), "the mail that came meanwhile is collected");
      server.deliver("INBOX", "m-2@example.de", "Rechnung 2");
      assert.ok(await until(async () => (await inboxCount(rt)) === 2), "b's news pass collects it");
    } catch (err) {
      if (Math.max(a.cluster.longestPause(), b.cluster.longestPause()) < leaseMs / 2) throw err;
      told = false;
    } finally {
      await a.die();
      await a.cluster.stop();
      await b.stop();
    }
  });
  return told;
}

test("stirbt der Core, der ein Postfach hält, übernimmt der andere, sobald die Lease abgelaufen ist, von selbst", async () => {
  // Leases of 4 s instead of 60 s, renewed every 200 ms while the holder lives. A busy machine can hold a beat back for
  // that long, and a lease runs out although its holder lives: then once more, with leases no such pause outlasts
  if (await takeover(4_000)) return;
  assert.ok(await takeover(40_000), "the beats came too late again: the machine is too busy to tell");
});
