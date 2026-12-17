// The inbox's own duties beside storing: routing reads an item's head, never
// its body or files; items past the retention whose runs have all ended leave,
// with their files, and an item with a run still going stays. The cleanup goes
// on where the last one stopped, so thousands of old items in use cannot hold
// up what lies behind them.

import { strict as assert } from "node:assert";
import test from "node:test";
import { makeMongoTestStore } from "../testing/store.js";
import { testInbox } from "../testing/inbox.js";
import type { MongoStateStore } from "./store-mongo.js";
import { mailToItem } from "../triggers/types.js";
import type { MailMessage } from "./types.js";

function mail(id: string, extra: Partial<MailMessage> = {}): MailMessage {
  return { id, folder: "INBOX", from: "lieferant@example.de", to: ["eingang@example.de"], subject: `Mail ${id}`, date: "2026-12-08T08:00:00.000Z", bodyText: "Text", seen: false, attachments: [], ...extra };
}

test("Inbox: der Router liest den Kopf eines Items; ein Item von vor 0.3.3 bekommt seinen Kopf einmal nachgetragen", async () => {
  const t = await makeMongoTestStore();
  try {
    const inbox = await testInbox(t.store);
    const big = mailToItem("eingang", "INBOX", mail("m-1", { attachments: [{ filename: "a.pdf", contentType: "application/pdf", size: 400_000, content: "x".repeat(400_000) }] }));
    await inbox.ingest([big]);
    const [head] = await inbox.unrouted();
    assert.deepEqual(
      { ...head, received_at: undefined },
      // With its conversation, for delivery join_running
      { id: big.id, source: "eingang", kind: "email", folder: "INBOX", from: "lieferant@example.de", subject: "Mail m-1", seen: false, attachments: 1, thread: ["m-1"], received_at: undefined },
    );
    // As 0.3.1/0.3.2 stored an item: without a head
    const { db } = (t.store as MongoStateStore).connection();
    const old = mailToItem("eingang", "INBOX", mail("m-2"));
    await db.collection("inbox").insertOne({ _id: old.id as never, source: "eingang", kind: "email", received_at: new Date().toISOString(), routed_at: null, runs: [], item: JSON.stringify(old) });
    const heads = await inbox.unrouted();
    assert.equal(heads.find((h) => h.id === old.id)?.subject, "Mail m-2");
    assert.ok((await db.collection("inbox").findOne({ _id: old.id as never }))?.head, "der Kopf ist jetzt gespeichert");
  } finally {
    await t.cleanup();
  }
});

test("Inbox: nach der Frist gehen Items, deren Läufe alle geendet haben, samt Datei; eins mit offenem Lauf bleibt", async () => {
  const t = await makeMongoTestStore();
  try {
    const inbox = await testInbox(t.store);
    const items = ["m-1", "m-2", "m-3"].map((id) => mailToItem("eingang", "INBOX", mail(id, id === "m-3" ? { bodyText: "y".repeat(300_000) } : {})));
    await inbox.ingest(items);
    for (const item of items) await inbox.markRouted(item.id, []);
    // m-2 has a run that waits; m-1 and m-3 ended (or never had one)
    await t.store.createRun({ runId: "r-2", skill: "a/t", agent: "a", trigger: "t", itemId: items[1]!.id, mode: "agent", attempt: 1 });
    const { db } = (t.store as MongoStateStore).connection();
    assert.equal(await db.collection("inbox_data.files").countDocuments({}), 1, "m-3 liegt in GridFS");
    const past = "2000-01-01T00:00:00.000Z";
    const notYet = await inbox.prune(past, (ids) => t.store.itemsInUse(ids, past));
    assert.equal(notYet, 0, "nichts ist älter als die Frist");
    const cutoff = new Date(Date.now() + 60_000).toISOString();
    const removed = await inbox.prune(cutoff, (ids) => t.store.itemsInUse(ids, cutoff));
    assert.equal(removed, 2);
    assert.deepEqual(await inbox.counts(), { total: 1, unrouted: 0 });
    assert.equal(await inbox.has(items[1]!.id), true, "das Item mit wartendem Lauf bleibt");
    assert.equal(await db.collection("inbox_data.files").countDocuments({}), 0, "die Datei ist mit weg");
  } finally {
    await t.cleanup();
  }
});

// The retention counts from when an item's runs ended, and a backlog in use does not hold up the rest.
test("Inbox: die Frist zählt ab dem Ende der Läufe, und belegte alte Items halten das Aufräumen nicht auf", async () => {
  const t = await makeMongoTestStore();
  try {
    const inbox = await testInbox(t.store);
    const { db } = (t.store as MongoStateStore).connection();
    // 600 old items whose runs wait (a paused agent's backlog), then one old item whose run ended long ago,
    // and one whose run ended just now
    const backlog = Array.from({ length: 600 }, (_, i) => mailToItem("eingang", "INBOX", mail(`warte-${String(i).padStart(3, "0")}`)));
    const done = mailToItem("eingang", "INBOX", mail("fertig"));
    const fresh = mailToItem("eingang", "INBOX", mail("gerade"));
    await inbox.ingest([...backlog, done, fresh]);
    const old = "2026-10-01T08:00:00.000Z";
    await db.collection("inbox").updateMany({}, { $set: { received_at: old, routed_at: old } });
    await db.collection("inbox").updateOne({ _id: done.id as never }, { $set: { received_at: "2026-10-02T08:00:00.000Z" } });
    await db.collection("inbox").updateOne({ _id: fresh.id as never }, { $set: { received_at: "2026-10-02T08:00:00.000Z" } });
    for (const [i, item] of backlog.entries()) {
      await t.store.createRun({ runId: `w-${i}`, skill: "a/t", agent: "a", trigger: "t", itemId: item.id, mode: "agent", attempt: 1 });
    }
    const { seedRun } = await import("../testing/runs.js");
    await seedRun(t.store, { runId: "r-done", skill: "a/t", agent: "a", trigger: "t", itemId: done.id, mode: "agent", attempt: 1 });
    await db.collection("runs").updateOne({ run_id: "r-done" }, { $set: { ts_end: "2026-10-03T08:00:00.000Z" } });
    await seedRun(t.store, { runId: "r-fresh", skill: "a/t", agent: "a", trigger: "t", itemId: fresh.id, mode: "agent", attempt: 1 });
    const cutoff = "2026-11-08T00:00:00.000Z";
    const removed = await inbox.prune(cutoff, (ids) => t.store.itemsInUse(ids, cutoff));
    assert.equal(removed, 1, "nur das Item, dessen Lauf vor der Frist endete");
    assert.equal(await inbox.has(done.id), false);
    assert.equal(await inbox.has(fresh.id), true, "eins, dessen Lauf gerade endete, bleibt, auch wenn es alt ankam");
    assert.equal((await inbox.counts()).total, 601);
  } finally {
    await t.cleanup();
  }
});

test("Inbox: mehr als 5000 alte Items in Gebrauch halten das Aufräumen dahinter nicht auf", async () => {
  const t = await makeMongoTestStore();
  try {
    const inbox = await testInbox(t.store);
    const { db } = (t.store as MongoStateStore).connection();
    const base = Date.parse("2026-01-01T00:00:00.000Z");
    const busy = Array.from({ length: 5_001 }, (_, i) => ({
      _id: `email:box:${String(i).padStart(6, "0")}`,
      source: "box",
      kind: "email",
      received_at: new Date(base + i * 1_000).toISOString(),
      routed_at: new Date(base).toISOString(),
      runs: [],
      item: "null",
    }));
    // Newer than all of them, long past the retention, and in use by nothing
    const free = { ...busy[0]!, _id: "email:box:frei", received_at: new Date(base + 6_000_000).toISOString() };
    await db.collection("inbox").insertMany([...busy, free] as never[]);
    const inUse = new Set(busy.map((d) => d._id));
    const check = async (ids: string[]) => new Set(ids.filter((id) => inUse.has(id)));
    const before = "2026-06-01T00:00:00.000Z";
    assert.equal(await inbox.prune(before, check), 0, "der erste Durchlauf sieht nur Items in Gebrauch");
    assert.equal(await inbox.prune(before, check), 1, "der nächste geht dort weiter");
    assert.equal(await inbox.has("email:box:frei"), false);
    // At the end it starts from the oldest again: an item no longer in use leaves with the next round
    inUse.delete("email:box:000000");
    assert.equal(await inbox.prune(before, check), 1);
    assert.equal(await inbox.has("email:box:000000"), false);
  } finally {
    await t.cleanup();
  }
});
