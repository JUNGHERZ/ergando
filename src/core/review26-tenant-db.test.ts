// A tenant's view of the database lets through only what it knows. A method it
// does not wrap throws (count() would count every tenant), a cursor's builders
// that would replace its filter or reach another collection throw, filters and
// documents that are not plain objects throw, and no update names the field
// `tenant` (a $set of it would move a document to another tenant). A closed
// view (its tenant is being deleted) finds nothing and writes nothing.

import { strict as assert } from "node:assert";
import test from "node:test";
import { MongoClient, type Db } from "mongodb";
import { mongoTestUri, uniqueDbName } from "../testing/mongo.js";
import { scopedDb, TenantClosed, type TenantGate } from "./tenant-db.js";

async function withDb(fn: (db: Db) => Promise<void>): Promise<void> {
  const client = new MongoClient(await mongoTestUri());
  const db = client.db(uniqueDbName());
  try {
    await fn(db);
  } finally {
    await db.dropDatabase();
    await client.close();
  }
}

type Doc = { _id: string; v?: number; tag?: string; tenant?: string };

async function twoTenants(db: Db): Promise<void> {
  await scopedDb(db, "beta").collection<Doc>("things").insertMany([{ _id: "b1", v: 1 }, { _id: "b2", v: 2 }]);
  await scopedDb(db, "acme").collection<Doc>("things").insertOne({ _id: "a1", v: 3 });
}

test("Mandanten-Sicht: unbekannte Methoden werfen, count zählt nicht über alle Mandanten", () =>
  withDb(async (db) => {
    await twoTenants(db);
    const acme = scopedDb(db, "acme").collection<Doc>("things");
    const loose = acme as unknown as Record<string, unknown>;
    assert.throws(() => (loose["count"] as () => unknown)(), /count ist in der Sicht eines Mandanten nicht erlaubt/);
    assert.throws(() => (loose["dropIndexes"] as () => unknown)(), /nicht erlaubt/);
    assert.throws(() => (loose["initializeUnorderedBulkOp"] as () => unknown)(), /nicht erlaubt/);
    assert.throws(() => (loose["listSearchIndexes"] as () => unknown)(), /nicht erlaubt/);
    assert.equal(loose["s"], undefined, "the driver's state (and with it the bare collection) stays inside");
    // What it wraps counts the tenant's own; the names and the indexes pass as they are
    assert.equal(await acme.countDocuments({}), 1);
    assert.equal(await acme.estimatedDocumentCount(), 1);
    assert.equal(acme.collectionName, "things");
    assert.ok((await acme.indexes()).some((i) => i.name === "_id_"));
    // Awaiting a collection finds no `then`
    assert.equal(await Promise.resolve(acme), acme);
    const view = scopedDb(db, "acme") as unknown as Record<string, unknown>;
    assert.throws(() => (view["stats"] as () => unknown)(), /nicht erlaubt/);
    assert.throws(() => (view["listCollections"] as () => unknown)(), /nicht erlaubt/);
    assert.equal(view["s"], undefined);
    assert.equal((view["client"] as MongoClient) instanceof MongoClient, true, "sessions for transactions come from the client");
  }));

test("Mandanten-Sicht: Cursor behalten ihren Filter, Aggregationen ihre Pipeline", () =>
  withDb(async (db) => {
    await twoTenants(db);
    const acme = scopedDb(db, "acme").collection<Doc>("things");
    assert.throws(() => acme.find({}).filter({}), /filter\(\) an einem Cursor/);
    // Also after a builder that hands back the cursor itself
    assert.throws(() => acme.find({}).sort({ _id: 1 }).map((d) => d).filter({}), /filter\(\) an einem Cursor/);
    assert.throws(() => acme.find({}).addQueryModifier("$query", {}), /addQueryModifier\(\) an einem Cursor/);
    // A clone is the tenant's cursor, read like it
    const cloned = await acme.find({}).sort({ _id: 1 }).clone().toArray();
    assert.deepEqual(cloned, [{ _id: "a1", v: 3 }]);
    assert.deepEqual(await acme.find({}).limit(5).toArray(), [{ _id: "a1", v: 3 }]);
    assert.throws(() => acme.aggregate([]).lookup({ from: "things", pipeline: [], as: "all" }), /lookup\(\) an einem Cursor/);
    assert.throws(() => acme.aggregate([]).addStage({ $unionWith: "things" }), /addStage\(\) an einem Cursor/);
    assert.throws(() => acme.aggregate([]).out("elsewhere"), /out\(\) an einem Cursor/);
    // The builders that stay within the documents are as they were
    const grouped = await acme.aggregate<{ _id: null; n: number }>([]).match({ v: { $gte: 0 } }).group({ _id: null, n: { $sum: 1 } }).toArray();
    assert.deepEqual(grouped, [{ _id: null, n: 1 }]);
    let seen = 0;
    for await (const d of acme.find({})) seen += d.v ?? 0;
    assert.equal(seen, 3);
  }));

test("Mandanten-Sicht: keine Änderung nennt das Feld tenant, auch keine Pipeline", () =>
  withDb(async (db) => {
    await twoTenants(db);
    const acme = scopedDb(db, "acme").collection<Doc>("things");
    const beta = scopedDb(db, "beta").collection<Doc>("things");
    await assert.rejects(acme.updateOne({ _id: "a1" }, { $set: { tenant: "beta" } }), /Feld tenant \(\$set\)/);
    await assert.rejects(acme.updateOne({ _id: "a1" }, { $unset: { tenant: "" } }), /Feld tenant/);
    await assert.rejects(acme.updateOne({ _id: "a1" }, { $rename: { tag: "tenant" } }), /Feld tenant \(\$rename\)/);
    await assert.rejects(acme.updateOne({ _id: "neu" }, { $setOnInsert: { tenant: "beta" } }, { upsert: true }), /Feld tenant/);
    await assert.rejects(acme.findOneAndUpdate({ _id: "a1" }, { $set: { "tenant.x": 1 } }), /Feld tenant/);
    await assert.rejects(acme.updateMany({}, [{ $set: { tenant: "beta" } }]), /Feld tenant \(\$set\)/);
    await assert.rejects(acme.updateMany({}, [{ $unset: ["tenant"] }]), /Feld tenant \(\$unset\)/);
    await assert.rejects(acme.bulkWrite([{ updateOne: { filter: { _id: "a1" }, update: { $set: { tenant: "beta" } } } }]), /Feld tenant/);
    // A pipeline that replaces the whole document leaves it with its tenant
    await acme.updateOne({ _id: "a1" }, [{ $replaceWith: { v: 9 } }]);
    assert.deepEqual(await acme.findOne({ _id: "a1" }), { _id: "a1", v: 9 });
    assert.equal(await db.collection("things").countDocuments({ tenant: "acme" }), 1);
    assert.equal(await beta.countDocuments({}), 2, "nothing moved to beta");
    // An ordinary update and a pipeline over other fields as before
    await acme.updateOne({ _id: "a1" }, [{ $set: { tag: { $concat: ["t-", { $toString: "$v" }] } } }]);
    assert.equal((await acme.findOne({ _id: "a1" }))?.tag, "t-9");
  }));

test("Mandanten-Sicht: Filter und Dokumente, die keine einfachen Objekte sind, werfen", () =>
  withDb(async (db) => {
    await twoTenants(db);
    const acme = scopedDb(db, "acme").collection<Doc>("things");
    class Query {
      _id = "a1";
    }
    // Taken as no filter, it would have deleted every document of the tenant
    assert.throws(() => acme.deleteMany(new Query() as never), /Filter in der Sicht eines Mandanten ist ein einfaches Objekt/);
    assert.throws(() => acme.find(new Map() as never), /einfaches Objekt/);
    // Written as it is, it would keep the tenant it names
    const sneaky = Object.assign(Object.create(null) as Record<string, unknown>, { _id: "s1", tenant: "beta" });
    await assert.rejects(acme.insertOne(sneaky as never), /Dokument in der Sicht eines Mandanten ist ein einfaches Objekt/);
    await assert.rejects(acme.replaceOne({ _id: "a1" }, sneaky as never), /einfaches Objekt/);
    assert.equal(await scopedDb(db, "beta").collection("things").countDocuments({}), 2);
    // No filter at all is every document of the tenant, as before
    assert.equal(await acme.countDocuments(), 1);
  }));

test("Mandanten-Sicht: eine geschlossene Sicht findet nichts und schreibt nichts", () =>
  withDb(async (db) => {
    await twoTenants(db);
    const gate: TenantGate = { closed: null };
    const acme = scopedDb(db, "acme", gate).collection<Doc>("things");
    assert.equal(await acme.countDocuments({}), 1);
    gate.closed = "gelöscht";
    assert.deepEqual(await acme.find({}).toArray(), []);
    assert.deepEqual(await acme.aggregate([]).toArray(), []);
    await assert.rejects(acme.findOne({ _id: "a1" }), TenantClosed);
    await assert.rejects(acme.insertOne({ _id: "spät", v: 1 }), /Der Mandant acme nimmt nichts mehr an/);
    await assert.rejects(acme.updateOne({ _id: "a1" }, { $set: { v: 2 } }), TenantClosed);
    await assert.rejects(acme.deleteMany({}), TenantClosed);
    assert.throws(() => acme.watch(), TenantClosed);
    assert.equal(await db.collection("things").countDocuments({ tenant: "acme" }), 1, "nothing written, nothing removed through the closed view");
    assert.equal(await scopedDb(db, "beta").collection("things").countDocuments({}), 2);
  }));
