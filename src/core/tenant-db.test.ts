// Tests for a tenant's view of the database: two tenants on one
// database see, change and remove only their own documents, also with the same
// natural ids, through every way a store reaches them (filters, upserts,
// aggregations, bulk writes, GridFS, change streams); indexes begin with the
// tenant, and what would reach every tenant is refused.

import { strict as assert } from "node:assert";
import test from "node:test";
import { GridFSBucket, MongoClient, type Db, type ObjectId } from "mongodb";
import { mongoTestUri, uniqueDbName } from "../testing/mongo.js";
import { ID_SEPARATOR, scopedDb, tenantOfDb } from "./tenant-db.js";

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

type Doc = { _id: string; value?: number; tag?: string; n?: number };

test("Mandanten-Sicht: gleiche Namen in zwei Mandanten, jeder sieht nur seine", () =>
  withDb(async (db) => {
    const a = scopedDb(db, "default").collection<Doc>("things");
    const b = scopedDb(db, "acme").collection<Doc>("things");
    await a.insertOne({ _id: "x", value: 1 });
    await b.insertOne({ _id: "x", value: 2 });
    await b.insertOne({ _id: "y", value: 3 });
    // As the stores know them: the plain ids, no tenant field
    assert.deepEqual(await a.findOne({ _id: "x" }), { _id: "x", value: 1 });
    assert.deepEqual(await b.findOne({ _id: "x" }), { _id: "x", value: 2 });
    assert.deepEqual((await b.find({}).sort({ _id: 1 }).toArray()).map((d) => d._id), ["x", "y"]);
    assert.equal(await a.countDocuments({}), 1);
    assert.equal(await a.findOne({ _id: "y" }), null, "the other tenant's y is not there");
    assert.deepEqual(await b.distinct("_id"), ["x", "y"]);
    assert.deepEqual((await a.find({ _id: { $in: ["x", "y"] } }).toArray()).map((d) => d.value), [1]);
    // As they are stored: the default tenant's ids as before, the other's with its prefix
    const raw = await db.collection("things").find({}).sort({ _id: 1 }).toArray();
    assert.deepEqual(
      raw.map((d) => [d._id, d.tenant]),
      [
        [`acme${ID_SEPARATOR}x`, "acme"],
        [`acme${ID_SEPARATOR}y`, "acme"],
        ["x", "default"],
      ],
    );
    assert.equal(tenantOfDb(scopedDb(db, "acme")), "acme");
    assert.equal(tenantOfDb(db), null);
  }));

test("Mandanten-Sicht: Ändern, Upserts, Ersetzen und Löschen treffen nur den eigenen", () =>
  withDb(async (db) => {
    const a = scopedDb(db, "default").collection<Doc>("things");
    const b = scopedDb(db, "acme").collection<Doc>("things");
    await a.insertMany([{ _id: "x", value: 1 }, { _id: "z", value: 9 }]);
    await b.insertOne({ _id: "x", value: 2 });
    const upd = await b.updateMany({}, { $inc: { value: 10 } });
    assert.equal(upd.modifiedCount, 1);
    assert.equal((await a.findOne({ _id: "x" }))?.value, 1);
    // An upsert by id makes the tenant's own document
    const up = await b.updateOne({ _id: "z" }, { $set: { value: 5 } }, { upsert: true });
    assert.equal(up.upsertedId, "z");
    assert.equal((await a.findOne({ _id: "z" }))?.value, 9, "the default tenant's z is untouched");
    // $setOnInsert with an id, as counters and leases do
    const so = await b.updateOne({ tag: "new" }, { $setOnInsert: { _id: "w", value: 0 } }, { upsert: true });
    assert.equal(so.upsertedId, "w");
    assert.equal(await db.collection("things").countDocuments({ _id: `acme${ID_SEPARATOR}w` as never, tenant: "acme" }), 1);
    const after = await b.findOneAndUpdate({ _id: "x" }, { $set: { tag: "t" } }, { returnDocument: "after" });
    assert.deepEqual(after, { _id: "x", value: 12, tag: "t" });
    await b.replaceOne({ _id: "x" }, { _id: "x", value: 100 } as Doc);
    assert.deepEqual(await b.findOne({ _id: "x" }), { _id: "x", value: 100 });
    assert.equal((await a.findOne({ _id: "x" }))?.value, 1);
    const removed = await b.findOneAndDelete({ _id: "z" });
    assert.equal(removed?._id, "z");
    assert.equal((await b.deleteMany({})).deletedCount, 2);
    assert.equal(await a.countDocuments({}), 2, "the default tenant keeps its documents");
  }));

test("Mandanten-Sicht: Upserts auf dieselbe ID zugleich gelingen alle, wie ohne Mandanten (keine doppelte ID nach außen)", () =>
  withDb(async (db) => {
    for (const tenant of ["default", "acme"]) {
      const counters = scopedDb(db, tenant).collection<Doc>("counters");
      // As every process numbers its live stream: twenty at once on a counter nobody made yet
      await Promise.all(Array.from({ length: 20 }, () => counters.updateOne({ _id: "live" }, { $inc: { n: 1 } }, { upsert: true })));
      const docs = await Promise.all(Array.from({ length: 10 }, () => counters.findOneAndUpdate({ _id: "seq" }, { $inc: { n: 1 } }, { upsert: true, returnDocument: "after" })));
      assert.equal((await counters.findOne({ _id: "live" }))?.n, 20, tenant);
      assert.deepEqual(docs.map((d) => d?.n).sort((x, y) => (x ?? 0) - (y ?? 0)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], tenant);
    }
    // A duplicate id that is no race stays an error
    const things = scopedDb(db, "acme").collection<Doc>("things");
    await things.insertOne({ _id: "x", value: 1 });
    await assert.rejects(things.insertOne({ _id: "x", value: 2 }), /E11000/);
  }));

test("Mandanten-Sicht: Muster auf der ID, $or und Massenschreiben bleiben im Mandanten", () =>
  withDb(async (db) => {
    const a = scopedDb(db, "default").collection<Doc>("routes");
    const b = scopedDb(db, "acme").collection<Doc>("routes");
    await a.insertMany([{ _id: "item-1|agent" }, { _id: "item-2|agent" }]);
    await b.insertMany([{ _id: "item-1|agent" }, { _id: "item-1|other" }]);
    // An anchored pattern as the inbox deletes an item's routes with
    assert.equal((await b.deleteMany({ _id: { $regex: "^item-1\\|" } })).deletedCount, 2);
    assert.equal(await a.countDocuments({ _id: { $regex: /^item-1\|/ } }), 1);
    assert.equal(await a.countDocuments({ $or: [{ _id: "item-1|agent" }, { _id: "item-2|agent" }] }), 2);
    await b.bulkWrite([
      { insertOne: { document: { _id: "n-1", value: 1 } } },
      { updateOne: { filter: { _id: "item-1|agent" }, update: { $set: { value: 2 } }, upsert: true } },
      { deleteMany: { filter: {} as never } },
    ]);
    assert.equal(await b.countDocuments({}), 0);
    assert.equal(await a.countDocuments({}), 2);
  }));

test("Mandanten-Sicht: Aggregationen beginnen beim Mandanten, Stufen nach außen sind verboten", () =>
  withDb(async (db) => {
    const a = scopedDb(db, "default").collection<Doc>("runs");
    const b = scopedDb(db, "acme").collection<Doc>("runs");
    await a.insertMany([{ _id: "r1", tag: "x", n: 1 }, { _id: "r2", tag: "x", n: 2 }]);
    await b.insertMany([{ _id: "r1", tag: "x", n: 10 }]);
    const sums = await b.aggregate<{ _id: string; total: number }>([{ $match: { _id: { $in: ["r1", "r2"] } } }, { $group: { _id: "$tag", total: { $sum: "$n" } } }]).toArray();
    assert.deepEqual(sums, [{ _id: "x", total: 10 }]);
    const docs = await a.aggregate([{ $match: { _id: "r2" } }]).toArray();
    assert.deepEqual(docs, [{ _id: "r2", tag: "x", n: 2 }]);
    assert.throws(() => b.aggregate([{ $lookup: { from: "runs", localField: "_id", foreignField: "_id", as: "all" } }]), /\$lookup/);
    assert.throws(() => b.aggregate([{ $facet: { a: [{ $unionWith: "runs" }] } }]), /\$unionWith/);
    assert.throws(() => b.find({ tenant: "default" } as never), /tenant/);
    assert.throws(() => b.drop(), /nicht erlaubt/);
    assert.throws(() => (scopedDb(db, "acme") as Db).dropDatabase(), /nicht erlaubt/);
  }));

test("Mandanten-Sicht: Indizes beginnen beim Mandanten, eindeutig je Mandant, TTL bleibt einfach", () =>
  withDb(async (db) => {
    const a = scopedDb(db, "default").collection<Doc>("versions");
    const b = scopedDb(db, "acme").collection<Doc>("versions");
    await a.createIndexes([{ key: { tag: 1, n: 1 }, unique: true }, { key: { value: 1 }, expireAfterSeconds: 3600 }]);
    await b.createIndex({ tag: 1, n: 1 }, { unique: true });
    const keys = (await db.collection("versions").indexes()).map((i) => i.key);
    assert.deepEqual(keys, [{ _id: 1 }, { tenant: 1, tag: 1, n: 1 }, { value: 1 }]);
    await a.insertOne({ _id: "1", tag: "agent", n: 1 });
    await b.insertOne({ _id: "1", tag: "agent", n: 1 });
    await assert.rejects(b.insertOne({ _id: "2", tag: "agent", n: 1 }), /E11000/);
    // Dropping by the name a store knows reaches the index the view made
    await b.dropIndex("tag_1_n_1");
    assert.deepEqual((await db.collection("versions").indexes()).map((i) => i.name), ["_id_", "value_1"]);
  }));

test("Mandanten-Sicht: GridFS hält Dateien und Stücke im Mandanten", () =>
  withDb(async (db) => {
    const read = async (bucket: GridFSBucket, id: string): Promise<string> => {
      const parts: Buffer[] = [];
      for await (const chunk of bucket.openDownloadStream(id as never)) parts.push(chunk as Buffer);
      return Buffer.concat(parts).toString("utf8");
    };
    const write = (bucket: GridFSBucket, id: string, text: string): Promise<void> =>
      new Promise((resolve, reject) => {
        const up = bucket.openUploadStreamWithId(id as never, "f.txt", { chunkSizeBytes: 4 });
        up.on("finish", () => resolve());
        up.on("error", reject);
        up.end(Buffer.from(text));
      });
    const a = new GridFSBucket(scopedDb(db, "default"), { bucketName: "blobs" });
    const b = new GridFSBucket(scopedDb(db, "acme"), { bucketName: "blobs" });
    await write(a, "same", "default content");
    await write(b, "same", "acme content!");
    assert.equal(await read(a, "same"), "default content");
    assert.equal(await read(b, "same"), "acme content!");
    assert.deepEqual((await b.find({}).toArray()).map((f) => f._id), ["same"]);
    await b.delete("same" as never);
    assert.equal(await read(a, "same"), "default content", "the default tenant's file stays");
    assert.equal(await db.collection("blobs.chunks").countDocuments({ tenant: "acme" }), 0);
    assert.ok((await db.collection("blobs.chunks").countDocuments({ tenant: "default" })) > 1);
  }));

test("Mandanten-Sicht: ein Änderungsstrom sieht nur den eigenen Mandanten", () =>
  withDb(async (db) => {
    const a = scopedDb(db, "default").collection<Doc>("events");
    const b = scopedDb(db, "acme").collection<Doc>("events");
    await db.createCollection("events");
    const stream = b.watch([{ $match: { operationType: "insert" } }]);
    try {
      assert.equal(await stream.tryNext(), null);
      await a.insertOne({ _id: "e1", value: 1 });
      await b.insertOne({ _id: "e1", value: 2 });
      const change = (await stream.next()) as unknown as { fullDocument: Doc; documentKey: { _id: string } };
      assert.deepEqual(change.fullDocument, { _id: "e1", value: 2 });
      assert.deepEqual(change.documentKey, { _id: "e1" });
    } finally {
      await stream.close();
    }
  }));

test("Mandanten-Sicht: ein Dokument ohne ID bekommt seine wie sonst auch", () =>
  withDb(async (db) => {
    const b = scopedDb(db, "acme").collection("plain");
    const doc: { _id?: ObjectId; v: number } = { v: 1 };
    const res = await b.insertOne(doc);
    assert.ok(doc._id, "the driver's id on the document");
    assert.deepEqual(res.insertedId, doc._id);
    assert.deepEqual((await b.findOne({ _id: res.insertedId }))?.v, 1);
  }));
