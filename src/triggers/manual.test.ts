// The manual queue with several core processes on one database: two queues
// with their triggers and inboxes, each on a connection and a clock of its own,
// stand for two processes that collect the same manual source at the same
// moments (a timed pass in the process that holds the source, a pass a person
// asked for in another). An entry belongs to one pass: each is delivered by one
// pass, none twice and none dropped, and its files are not removed under the
// pass that holds it. A pass that claims and never commits (its process
// died) leaves its entries to a later pass once its claim has run out; one that
// fails gives them back at once; an entry whose files are gone is dropped by the
// pass that holds it.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../core/config.js";
import { InboxStore } from "../core/inbox.js";
import type { StateStore } from "../core/store.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { scopedDb } from "../core/tenant-db.js";
import { DEFAULT_TENANT } from "../core/tenant.js";
import { MongoRegistry } from "../registry/store-mongo.js";
import { makeTenantTestStore, makeTestStore, type TestStore } from "../testing/store.js";
import { buildTriggerRegistry, type TriggerRegistry } from "./index.js";
import { MANUAL_CLAIM_MS, MANUAL_PASS_ITEMS, ManualQueue, ManualTrigger } from "./manual.js";

const SOURCE = "hand";

/** One core process: its own connection and clock of the database, its queue, trigger and inbox on the shared data */
interface Proc {
  queue: ManualQueue;
  trigger: ManualTrigger;
  inbox: Pick<InboxStore, "ingest" | "countSince" | "get">;
  /** How far this process's clock of the database is moved ahead, in ms */
  ahead: number;
}

async function proc(store: StateStore, dataDir: string): Promise<Proc> {
  const mongo = store as MongoStateStore;
  const { db } = mongo.connection();
  const inbox = new InboxStore(db);
  await inbox.init();
  const clock = { ahead: 0 };
  const queue = new ManualQueue(db, dataDir, { now: () => mongo.clock.now() + clock.ahead });
  const trigger = new ManualTrigger(SOURCE, queue);
  return {
    queue,
    trigger,
    inbox,
    get ahead() {
      return clock.ahead;
    },
    set ahead(ms: number) {
      clock.ahead = ms;
    },
  };
}

/** One pass over the source as the trigger registry makes it: collect, into the inbox, commit; a failure gives back */
async function pass(p: { trigger: ManualTrigger; inbox: Pick<InboxStore, "ingest"> }): Promise<string[]> {
  const got = await p.trigger.collect();
  const ids = got.map((i) => i.id);
  try {
    if (got.length > 0) await p.inbox.ingest(got);
    await p.trigger.commit(ids);
  } catch (err) {
    await p.trigger.release(ids);
    throw err;
  }
  return ids;
}

/** Two processes on one test database (or one tenant's view of it) and one DATA_DIR, as the cores share a volume */
async function withProcesses(make: () => Promise<TestStore>, fn: (env: { a: Proc; b: Proc; dir: string; t: TestStore }) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "ergando-manual-"));
  const t = await make();
  try {
    const a = await proc(t.store, dir);
    const b = await proc(await t.reopen(), dir);
    await fn({ a, b, dir, t });
  } finally {
    await t.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The error lines written while `fn` runs (a dropped entry says so there) */
async function errorLines<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    return { result: await fn(), lines };
  } finally {
    console.error = original;
  }
}

const uploadsOf = (dir: string): string[] => readdirSync(join(dir, "uploads"));

for (const { where, make, tenant } of [
  { where: "auf einer Datenbank", make: makeTestStore, tenant: false },
  { where: "in der Sicht eines Mandanten", make: makeTenantTestStore, tenant: true },
]) {
  test(`Manuelle Quelle, zwei Prozesse ${where}: jeder Eintrag geht an genau einen Durchlauf, keiner doppelt, keiner verworfen`, () =>
    withProcesses(make, async ({ a, b, dir, t }) => {
      // In a tenant's view: the default tenant's entry of a source with the same name, which none of these passes takes
      const { client, db } = (t.store as MongoStateStore).connection();
      const foreignDir = mkdtempSync(join(tmpdir(), "ergando-manual-other-"));
      const foreign = tenant ? new ManualQueue(scopedDb(client.db(db.databaseName), DEFAULT_TENANT), foreignDir) : null;
      if (foreign) await foreign.enqueue(SOURCE, { text: "fremd" });
      try {
        // Many entries, a third of them with files, handed in on either process
        const total = 6 * MANUAL_PASS_ITEMS;
        const ids: string[] = [];
        for (let i = 0; i < total; i++) {
          const files = i % 3 === 0 ? [{ filename: `beleg-${i}.txt`, data: Buffer.from(`Beleg ${i}`) }, { filename: `anlage-${i}.pdf`, data: Buffer.from(`%PDF ${i}`) }] : [];
          ids.push(await (i % 2 === 0 ? a : b).queue.enqueue(SOURCE, { text: `Eintrag ${i}`, files, agent: "belege" }));
        }
        assert.equal(uploadsOf(dir).length, total / 3);

        // Both processes collect the source at the same moments, pass after pass, until the queue is empty
        const byA: string[] = [];
        const byB: string[] = [];
        const { lines } = await errorLines(async () => {
          for (let round = 0; round < 20 && (await a.queue.count(SOURCE)) > 0; round++) {
            const [gotA, gotB] = await Promise.all([pass(a), pass(b)]);
            byA.push(...gotA);
            byB.push(...gotB);
            assert.ok(gotA.length <= MANUAL_PASS_ITEMS && gotB.length <= MANUAL_PASS_ITEMS, "a pass takes its share at most");
          }
        });
        const delivered = [...byA, ...byB];
        assert.equal(new Set(delivered).size, delivered.length, "no entry delivered by two passes");
        assert.deepEqual([...delivered].sort(), [...ids].sort(), "every entry delivered");
        assert.ok(byA.length > 0 && byB.length > 0, `both processes collected (${byA.length}, ${byB.length})`);
        assert.deepEqual(lines.filter((l) => l.includes("verworfen")), [], "no entry dropped");
        assert.deepEqual(await a.inbox.countSince(SOURCE, ""), { items: total, duplicates: 0 }, "each item once in the inbox, no repeated delivery");
        assert.equal(await a.queue.count(SOURCE), 0, "the queue is empty");
        assert.deepEqual(uploadsOf(dir), [], "every upload folder went once its item was in the inbox");
        // Each item's files came along whole: none was removed under the pass that read it
        for (const [i, id] of ids.entries()) {
          if (i % 3 !== 0) continue;
          const item = await a.inbox.get(id);
          assert.deepEqual(
            item?.payload.attachments.map((f) => [f.filename, Buffer.from(f.content, "base64").toString()]),
            [
              [`beleg-${i}.txt`, `Beleg ${i}`],
              [`anlage-${i}.pdf`, `%PDF ${i}`],
            ],
            id,
          );
        }
        if (foreign) {
          assert.equal(await foreign.count(SOURCE), 1, "the other tenant's entry stays");
          assert.equal((await foreign.waiting(SOURCE)).next, 1, "and nobody holds it");
        }
      } finally {
        rmSync(foreignDir, { recursive: true, force: true });
      }
    }));
}

test("Manuelle Quelle: ein Durchlauf, der belegt und nie committet (sein Prozess starb), lässt seine Einträge nach Ablauf der Frist einem späteren", () =>
  withProcesses(makeTestStore, async ({ a, b, dir }) => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(await a.queue.enqueue(SOURCE, { text: `Eintrag ${i}`, files: [{ filename: `beleg-${i}.txt`, data: Buffer.from(`Beleg ${i}`) }] }));
    const later = await b.queue.enqueue(SOURCE, { text: "später" });

    const all = [...ids, later].sort();
    // A takes them and ends before its commit
    const taken = await a.trigger.collect();
    assert.deepEqual(taken.map((i) => i.id).sort(), all);

    // While A's claim holds, B's passes find nothing; sources.test counts them as waiting, but not for the next pass
    assert.deepEqual(await pass(b), []);
    const held = await b.trigger.test();
    assert.deepEqual([held.waiting, held.new_items], [4, 0]);
    b.ahead = MANUAL_CLAIM_MS - 5_000;
    assert.deepEqual(await pass(b), [], "not before the claim has run out");

    // Past the claim a later pass takes them, with their files
    b.ahead = MANUAL_CLAIM_MS + 1_000;
    const free = await b.trigger.test();
    assert.deepEqual([free.waiting, free.new_items], [4, 4]);
    const got = await b.trigger.collect();
    assert.deepEqual(got.map((i) => i.id).sort(), all);
    const files = new Map(got.map((i) => [i.id, i.payload.attachments.map((f) => Buffer.from(f.content, "base64").toString())]));
    assert.deepEqual(ids.map((id) => files.get(id)), [["Beleg 0"], ["Beleg 1"], ["Beleg 2"]]);

    // A was only stalled and comes back: its commit removes nothing B holds now, nor their files; nor does any pass but B's
    await a.trigger.commit(taken.map((i) => i.id));
    assert.deepEqual(await a.queue.remove(ids, "another-pass"), [], "a pass that does not hold them removes nothing");
    assert.equal(await a.queue.count(SOURCE), 4, "the entries stay with B");
    assert.equal(uploadsOf(dir).length, 3, "and so do their files");

    await b.inbox.ingest(got);
    await b.trigger.commit(got.map((i) => i.id));
    assert.equal(await b.queue.count(SOURCE), 0);
    assert.deepEqual(uploadsOf(dir), []);
    assert.deepEqual(await b.inbox.countSince(SOURCE, ""), { items: 4, duplicates: 0 });
  }));

test("Manuelle Quelle: einen Eintrag, dessen Dateien fehlen, verwirft der Durchlauf, der ihn hält; die anderen gehen weiter", () =>
  withProcesses(makeTestStore, async ({ a, b, dir, t }) => {
    const broken = await a.queue.enqueue(SOURCE, { text: "kaputt", files: [{ filename: "weg.txt", data: Buffer.from("weg") }] });
    const fine = await a.queue.enqueue(SOURCE, { text: "heil", files: [{ filename: "da.txt", data: Buffer.from("da") }] });
    const { db } = (t.store as MongoStateStore).connection();
    const doc = await db.collection<{ _id: string; files: Array<{ path: string }> }>("manual_items").findOne({ _id: broken });
    rmSync(dirname(doc!.files[0]!.path), { recursive: true, force: true });
    const { result, lines } = await errorLines(() => pass(a));
    assert.deepEqual(result, [fine]);
    assert.equal(lines.filter((l) => l.includes(`Manueller Eintrag ${broken}`) && l.includes("verworfen")).length, 1, lines.join("\n"));
    assert.equal(await a.queue.count(SOURCE), 0, "the dropped entry left the queue, the other one is in the inbox");
    assert.deepEqual(await pass(b), []);
    assert.deepEqual(uploadsOf(dir), []);
  }));

test("Manuelle Quelle: ein Durchlauf, der scheitert, gibt seine Einträge gleich frei", () =>
  withProcesses(makeTestStore, async ({ a, b }) => {
    const id = await a.queue.enqueue(SOURCE, { text: "eins", files: [{ filename: "beleg.txt", data: Buffer.from("Beleg") }] });
    // A's inbox refuses the write: A gives the entry back, and B's next pass takes it at once
    await assert.rejects(pass({ trigger: a.trigger, inbox: { ingest: () => Promise.reject(new Error("Datenbank weg")) } }), /Datenbank weg/);
    assert.equal((await b.trigger.test()).new_items, 1, "free again");
    assert.deepEqual(await pass(b), [id]);
    assert.equal(await a.queue.count(SOURCE), 0);
  }));

test("Manuelle Quelle über die Trigger-Registry zweier Prozesse: Durchläufe zugleich bringen jeden Eintrag einmal, ein gescheiterter gibt frei, Nachsehen nimmt nichts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-manual-reg-"));
  const t = await makeTestStore();
  try {
    const config = loadConfig({ MODE: "fake", DATA_DIR: dir });
    const registries: Array<{ triggers: TriggerRegistry; inbox: InboxStore }> = [];
    for (const store of [t.store, await t.reopen()]) {
      const mongo = store as MongoStateStore;
      const { client, db } = mongo.connection();
      const agents = new MongoRegistry(client, db);
      await agents.init();
      const inbox = new InboxStore(db);
      await inbox.init();
      if (registries.length === 0) assert.ok((await agents.saveSource({ name: SOURCE, kind: "manual" })).ok);
      const triggers = buildTriggerRegistry(config, store, agents, { db, inbox, clock: mongo.clock });
      assert.deepEqual((await triggers.refresh()).errors, []);
      registries.push({ triggers, inbox });
    }
    const [a, b] = registries as [(typeof registries)[number], (typeof registries)[number]];
    try {
      // A look at the source collects without taking: the entry is there for the next look and the next pass
      const first = await a.triggers.enqueueManual(SOURCE, { text: "eins", files: [{ filename: "beleg.txt", data: Buffer.from("Beleg") }] });
      assert.deepEqual((await a.triggers.collectAll()).map((i) => i.id), [first]);
      assert.deepEqual((await b.triggers.collectAll()).map((i) => i.id), [first], "looking takes nothing");

      // A pass whose inbox refuses the write gives the entry back: the next pass, in the other process, takes it at once
      const failed = await a.triggers.pollAll(async () => {
        throw new Error("Datenbank weg");
      });
      assert.equal(failed.errors.length, 1);
      const ok = await b.triggers.pollAll((items) => b.inbox.ingest(items), undefined, { everySource: true });
      assert.deepEqual([ok.errors, ok.items], [[], 1]);

      // Passes of both processes at the same moments (a timed one and one a person asked for)
      const ids: string[] = [];
      for (let i = 0; i < 4 * MANUAL_PASS_ITEMS; i++) ids.push(await (i % 2 === 0 ? a : b).triggers.enqueueManual(SOURCE, { text: `Eintrag ${i}`, files: i % 4 === 0 ? [{ filename: `f-${i}.txt`, data: Buffer.from(String(i)) }] : [] }));
      const { lines } = await errorLines(async () => {
        for (let round = 0; round < 20; round++) {
          const [pa, pb] = await Promise.all([
            a.triggers.pollAll((items) => a.inbox.ingest(items)),
            b.triggers.pollAll((items) => b.inbox.ingest(items), undefined, { everySource: true }),
          ]);
          assert.deepEqual([...pa.errors, ...pb.errors], []);
          if (pa.items + pb.items === 0) break;
        }
      });
      assert.deepEqual(lines.filter((l) => l.includes("verworfen")), [], "no entry dropped");
      assert.deepEqual(await a.inbox.countSince(SOURCE, ""), { items: ids.length + 1, duplicates: 0 }, "each item once, no repeated delivery");
      assert.equal(await (t.store as MongoStateStore).connection().db.collection("manual_items").countDocuments({}), 0);
      assert.deepEqual(uploadsOf(dir), []);
    } finally {
      for (const r of registries) await r.triggers.disposeAll();
    }
  } finally {
    await t.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
