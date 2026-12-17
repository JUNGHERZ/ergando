// Tenants with several core processes. Runs at once: ERGANDO_MAX_PARALLEL holds over every tenant (the claim's scope
// `global`, counted in the database seen whole), a tenant's max_parallel over its own runs in every process (the scope
// `tenant`, counted in its view of the database); a place given back after a refused claim wakes no pool. What the
// processes share lies in each tenant's view: its leases, its live stream, the key of its confirm tokens.

import { strict as assert } from "node:assert";
import test from "node:test";
import { MongoClient } from "mongodb";
import { MongoStateStore } from "./store-mongo.js";
import { scopedDb } from "./tenant-db.js";
import { SlotsFull } from "./run-log.js";
import type { ClaimSlot, StateStore } from "./store.js";
import { mongoTestUri, uniqueDbName } from "../testing/mongo.js";
import { RunSlots } from "../engine/run-slots.js";
import { EventBus } from "../engine/bus.js";
import { LiveFeed, type FeedEvent } from "../server/live-feed.js";
import { SharedConfirm } from "../api/confirm.js";
import { Cluster } from "./cluster.js";

const GLOBAL = (limit: number): ClaimSlot => ({ key: "global", limit, match: {}, installation: true });
const TENANT = (limit: number): ClaimSlot => ({ key: "tenant", limit, match: {} });

async function queue(store: StateStore, ids: string[]): Promise<void> {
  for (const [i, runId] of ids.entries()) await store.createRun({ runId, skill: `a${i}/t`, agent: `a${i}`, trigger: "t", itemId: `i-${runId}`, mode: "agent", attempt: 1 });
}

async function refused(claim: Promise<unknown>): Promise<string> {
  try {
    await claim;
  } catch (err) {
    assert.ok(err instanceof SlotsFull, String(err));
    return err.message;
  }
  assert.fail("the claim went through");
}

test("Mandanten und mehrere Prozesse: ERGANDO_MAX_PARALLEL zählt die Läufe aller Mandanten, max_parallel eines Mandanten nur seine eigenen", async () => {
  const uri = await mongoTestUri();
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(uniqueDbName());
  const stores: MongoStateStore[] = [];
  const dropAlso: string[] = [];
  const open = async (tenant: string, whole = true): Promise<MongoStateStore> => {
    const store = new MongoStateStore({ uri, shared: { client, db: scopedDb(db, tenant), ...(whole ? { whole: db } : {}) } });
    await store.init();
    stores.push(store);
    return store;
  };
  try {
    // The installation's tenants, as its registry keeps them
    await db.collection<{ _id: string; name: string }>("tenants").insertMany([
      { _id: "default", name: "Standard" },
      { _id: "acme", name: "Acme" },
    ]);
    const main = await open("default");
    // Two processes of acme: two stores on its view
    const acme = await open("acme");
    const acme2 = await open("acme");
    // The same run ids in both tenants: a run of another tenant never counts as the claim's own
    await queue(main, ["r-1", "r-2"]);
    await queue(acme, ["r-1", "r-2", "r-3"]);

    // Three places for the installation: two runs of the default tenant and one of acme fill them
    await main.claimRun("r-1", "p-1", { slots: [GLOBAL(3)] });
    await main.claimRun("r-2", "p-1", { slots: [GLOBAL(3)] });
    await acme.claimRun("r-1", "p-1", { slots: [GLOBAL(3)] });
    const why = await refused(acme2.claimRun("r-2", "p-2", { slots: [GLOBAL(3)] }));
    assert.match(why, /global/);
    assert.equal((await acme.queuedRuns(10)).length, 2, "acme's others stay queued");
    // The scope's document is the installation's, beside the step to tenants; the refused claim left nothing there
    const doc = await db.collection<{ _id: string; claims?: number }>("installation").findOne({ _id: "run_slot:global" });
    assert.equal(doc?.claims, 3, JSON.stringify(doc));

    // Counted in a tenant's view instead, the same scope sees acme's single run: the difference the flag makes
    await acme2.claimRun("r-2", "p-2", { slots: [{ key: "global", limit: 3, match: {} }] });

    // A tenant's own limit counts its runs in every process and nothing of the others: two of acme run, its limit is 2
    await refused(acme.claimRun("r-3", "p-1", { slots: [GLOBAL(100), TENANT(2)] }));
    // The default tenant's runs (two) do not count for acme's limit of 3
    await acme.claimRun("r-3", "p-1", { slots: [GLOBAL(100), TENANT(3)] });

    // A store that sees the database whole (no tenant's view): the installation's scope counts as any other
    const plainDb = client.db(uniqueDbName());
    dropAlso.push(plainDb.databaseName);
    const plain = new MongoStateStore({ uri, shared: { client, db: plainDb } });
    await plain.init();
    stores.push(plain);
    await queue(plain, ["x-1", "x-2"]);
    await plain.claimRun("x-1", "p-1", { slots: [GLOBAL(1)] });
    await refused(plain.claimRun("x-2", "p-1", { slots: [GLOBAL(1)] }));
  } finally {
    for (const s of stores) await s.close();
    await db.dropDatabase().catch(() => undefined);
    for (const name of dropAlso) await client.db(name).dropDatabase().catch(() => undefined);
    await client.close();
  }
});

test("Plätze eines Prozesses: ein zurückgegebener Platz weckt die Pools, einer nach einem abgewiesenen Claim nicht", () => {
  const slots = new RunSlots(() => 2);
  let woken = 0;
  const stop = slots.onFree(() => woken++);
  slots.take();
  slots.take();
  assert.equal(slots.free(), 0);
  slots.give();
  assert.equal(woken, 1);
  slots.give(false);
  assert.equal(woken, 1, "a refused claim wakes nobody");
  assert.equal(slots.free(), 2);
  stop();
  slots.take();
  slots.give();
  assert.equal(woken, 1);
});

test("Mandanten und mehrere Prozesse: Leases, Live-Stream und Bestätigungen gehören dem Mandanten, auf einer Collection für alle", async () => {
  const uri = await mongoTestUri();
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(uniqueDbName());
  const closers: Array<() => Promise<void>> = [];
  try {
    const main = scopedDb(db, "default");
    const acme = scopedDb(db, "acme");
    // The same source name in two tenants: each holds its own lease, in one process as in two
    const clusters = [new Cluster(main, "p-1"), new Cluster(acme, "p-1"), new Cluster(acme, "p-2")];
    for (const c of clusters) {
      await c.init();
      await c.start();
      closers.push(() => c.stop());
    }
    assert.equal(await clusters[0]!.acquire("source:eingang"), true);
    assert.equal(await clusters[1]!.acquire("source:eingang"), true, "acme's source is not the default tenant's");
    assert.equal(await clusters[2]!.acquire("source:eingang"), false, "within acme, one process holds it");
    assert.deepEqual((await clusters[2]!.leasesOf("source:")).map((l) => [l.key, l.owner]), [["source:eingang", "p-1"]]);
    assert.deepEqual((await clusters[0]!.aliveIds()).sort(), ["p-1"], "the processes that serve the default tenant");
    assert.deepEqual((await clusters[1]!.aliveIds()).sort(), ["p-1", "p-2"]);

    // The live stream: one capped collection, made on the database seen whole; each tenant follows its own events
    const busMain = new EventBus();
    const feeds = [
      await LiveFeed.open(main, busMain, "p-1", { whole: db }),
      await LiveFeed.open(main, new EventBus(), "p-2", { whole: db }),
      await LiveFeed.open(acme, new EventBus(), "p-2", { whole: db }),
    ];
    for (const f of feeds) closers.push(() => f.close());
    await Promise.all(feeds.map((f) => f.follow()));
    const seenMain: FeedEvent[] = [];
    const seenAcme: FeedEvent[] = [];
    feeds[1]!.subscribe((e) => seenMain.push(e));
    feeds[2]!.subscribe((e) => seenAcme.push(e));
    busMain.emit("log", { line: "nur im Standard-Mandanten" });
    // Generous: a change stream on a loaded machine is slow
    const end = Date.now() + 30_000;
    while (seenMain.length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(
      seenMain.map((e) => [e.type, e.data["line"]]),
      [["log", "nur im Standard-Mandanten"]],
    );
    assert.deepEqual(seenAcme, [], "acme's stream tells nothing of the default tenant");
    assert.equal(await feeds[2]!.after(seenMain[0]!.id), null, "nor does acme's replay know its number");
    assert.equal(await db.collection("live").isCapped(), true);

    // Two-step deletes: each tenant its key, a token holds once and only in its tenant
    const confirmMain = await SharedConfirm.open(main);
    const confirmMain2 = await SharedConfirm.open(main);
    const confirmAcme = await SharedConfirm.open(acme);
    const token = confirmMain.token("agents.delete", "rechnungen", "3");
    assert.equal(await confirmAcme.consume("agents.delete", "rechnungen", token, "3"), false, "not in another tenant");
    assert.equal(await confirmMain2.consume("agents.delete", "rechnungen", token, "3"), true, "in another process of the tenant");
    assert.equal(await confirmMain.consume("agents.delete", "rechnungen", token, "3"), false, "once");
  } finally {
    for (const close of closers.reverse()) await close().catch(() => undefined);
    await db.dropDatabase().catch(() => undefined);
    await client.close();
  }
});
