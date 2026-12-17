// Tests for the tenants' registry and the step to tenants: an installation
// without tenants becomes the tenant "default" unnoticed (every document
// stamped, every index with the tenant first, TTL indexes kept), the step runs
// once and carries on where it stopped; tenants are made with tokens shown once
// and kept as hashes; a tenant's data goes with it, the default one's never.

import { strict as assert } from "node:assert";
import test from "node:test";
import { MongoClient, type Db } from "mongodb";
import { mongoTestUri, uniqueDbName } from "../testing/mongo.js";
import { measureTenant, migrateToTenants, removeTenantData, TenantExists, TenantRegistry, tenantView } from "./tenant-registry.js";
import { scopedDb } from "./tenant-db.js";
import { tenantKey, tenantOfSecret } from "./tenant.js";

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

/** An installation as it was before tenants: documents without a tenant, unique and TTL indexes */
async function oldInstallation(db: Db): Promise<void> {
  await db.collection("runs").insertMany([
    { _id: "r-1" as never, agent: "a", status: "done" },
    { _id: "r-2" as never, agent: "b", status: "queued" },
  ]);
  await db.collection("runs").createIndex({ agent: 1, status: 1 });
  await db.collection("processed").insertOne({ _id: "p-1" as never, key: "k" });
  await db.collection("processed").createIndex({ key: 1 }, { unique: true });
  await db.collection("sessions").insertOne({ _id: "s-1" as never, expires_at: new Date() });
  await db.collection("sessions").createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 });
  await db.collection("partial").createIndex({ ref: 1 }, { unique: true, partialFilterExpression: { ref: { $type: "string" } } });
}

async function indexKeys(db: Db, name: string): Promise<string[]> {
  return (await db.collection(name).indexes()).map((i) => JSON.stringify(i.key)).sort();
}

test("Schritt zu Mandanten: stempelt alles mit default, Indizes beginnen mit dem Mandanten, TTL bleibt", () =>
  withDb(async (db) => {
    await oldInstallation(db);
    await migrateToTenants(db);
    for (const name of ["runs", "processed", "sessions"]) {
      assert.equal(await db.collection(name).countDocuments({ tenant: { $ne: "default" } }), 0, `${name}: every document stamped`);
    }
    assert.deepEqual(await indexKeys(db, "runs"), ['{"_id":1}', '{"tenant":1,"agent":1,"status":1}']);
    assert.deepEqual(await indexKeys(db, "processed"), ['{"_id":1}', '{"tenant":1,"key":1}']);
    assert.deepEqual(await indexKeys(db, "sessions"), ['{"_id":1}', '{"expires_at":1}'], "a TTL index keeps its single field");
    const unique = (await db.collection("processed").indexes()).find((i) => "tenant" in i.key);
    assert.equal(unique?.unique, true, "unique stays unique, now per tenant");
    const partial = (await db.collection("partial").indexes()).find((i) => "tenant" in i.key);
    assert.deepEqual(partial?.partialFilterExpression, { ref: { $type: "string" } });
    // The same key in another tenant is no clash any more
    await scopedDb(db, "acme").collection("processed").insertOne({ _id: "p-1" as never, key: "k" });
    await assert.rejects(scopedDb(db, "default").collection("processed").insertOne({ _id: "p-2" as never, key: "k" }), /E11000/);
    // The default tenant reads its data as before
    assert.deepEqual(await scopedDb(db, "default").collection("runs").findOne({ _id: "r-1" as never }), { _id: "r-1", agent: "a", status: "done" });
  }));

test("Schritt zu Mandanten: einmal, und ein abgebrochener Schritt geht weiter", () =>
  withDb(async (db) => {
    await oldInstallation(db);
    // A step cut short: documents stamped in part, an index already moved, the lease of a process that died
    await db.collection("runs").updateOne({ _id: "r-1" as never }, { $set: { tenant: "default" } });
    await db.collection("processed").createIndex({ tenant: 1, key: 1 }, { unique: true });
    await db.collection("installation").insertOne({ _id: "tenancy-lease" as never, owner: "dead", until: new Date(Date.now() - 1000) });
    const lines: string[] = [];
    await migrateToTenants(db, (l) => lines.push(l));
    assert.equal(await db.collection("runs").countDocuments({ tenant: "default" }), 2);
    assert.deepEqual(await indexKeys(db, "processed"), ['{"_id":1}', '{"tenant":1,"key":1}'], "the old index went, the new one stayed once");
    assert.ok(lines.length > 0, "the step says what it did");
    // A second time it does nothing: a document of another tenant is not touched, no index changes
    await db.collection("runs").insertOne({ _id: "acme\u001fr-9" as never, tenant: "acme", agent: "x" });
    const before = await indexKeys(db, "runs");
    await migrateToTenants(db);
    assert.equal(await db.collection("runs").countDocuments({ tenant: "acme" }), 1);
    assert.deepEqual(await indexKeys(db, "runs"), before);
    const done = await db.collection("installation").findOne({ _id: "tenancy" as never });
    assert.equal(done?.["version"], 1);
  }));

test("Schritt zu Mandanten: zwei Prozesse zugleich, einer stempelt, beide sind danach fertig", () =>
  withDb(async (db) => {
    await oldInstallation(db);
    await Promise.all([migrateToTenants(db), migrateToTenants(db)]);
    assert.equal(await db.collection("runs").countDocuments({ tenant: "default" }), 2);
    assert.deepEqual(await indexKeys(db, "runs"), ['{"_id":1}', '{"tenant":1,"agent":1,"status":1}']);
  }));

test("Mandanten-Register: default ist immer da, Tokens nur einmal und nur als Hash", () =>
  withDb(async (db) => {
    const reg = new TenantRegistry(db);
    await reg.init();
    await reg.init();
    const def = await reg.get("default");
    assert.equal(def?.state, "active");
    assert.equal(def?.settings.shared_model, true, "the default tenant uses the installation's model key as before");
    const made = await reg.create({ id: "acme", name: "ACME GmbH", limits: { max_parallel: 2 } });
    assert.match(made.start_token, /^erg_acme\.[A-Za-z0-9_-]{43}$/);
    assert.match(made.webhook_token, /^erg_wh_[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(tenantOfSecret(made.start_token, "erg_")?.tenant, "acme");
    const stored = JSON.stringify(await db.collection("tenants").findOne({ _id: "acme" as never }));
    assert.ok(!stored.includes(made.start_token) && !stored.includes(made.webhook_token), "only hashes are kept");
    assert.ok(!JSON.stringify(tenantView(made.doc)).includes("hash"), "the view shows no hash");
    assert.equal(TenantRegistry.startMatches(made.doc, made.start_token), true);
    assert.equal(TenantRegistry.startMatches(made.doc, `${made.start_token}x`), false);
    assert.equal(TenantRegistry.webhookMatches(made.doc, made.webhook_token), true);
    assert.equal(TenantRegistry.startMatches(made.doc, made.webhook_token), false);
    await assert.rejects(reg.create({ id: "acme", name: "again" }), TenantExists);
    // New tokens: the old ones stop
    const renewed = await reg.renew("acme", { start: true, webhook: false });
    assert.ok(renewed?.start_token && !renewed.webhook_token);
    assert.equal(TenantRegistry.startMatches(renewed.doc, made.start_token), false);
    assert.equal(TenantRegistry.startMatches(renewed.doc, renewed.start_token), true);
    assert.equal(TenantRegistry.webhookMatches(renewed.doc, made.webhook_token), true);
    assert.equal(await reg.renew("default", { start: true, webhook: true }), null, "the default tenant's tokens are API_TOKEN and WEBHOOK_TOKEN");
    // Pause and resume
    const paused = await reg.pause("acme", "Rechnung offen");
    assert.equal(paused?.state, "paused");
    assert.equal(paused?.paused_reason, "Rechnung offen");
    const resumed = await reg.resume("acme");
    assert.equal(resumed?.state, "active");
    assert.equal(resumed?.paused_reason, undefined);
    assert.equal(await reg.pause("default", undefined), null, "the default tenant is not paused");
    // Deleting: never the default tenant
    assert.equal(await reg.markDeleting("default", 60_000), null);
    const marked = await reg.markDeleting("acme", 60_000);
    assert.equal(marked?.state, "deleting");
    assert.deepEqual(marked?.deleting?.cores, []);
    assert.equal(await reg.markDeleting("acme", 60_000), null, "marked once");
    assert.equal(await reg.update("acme", { name: "x" }), null, "a tenant in deletion does not change any more");
    // The tombstone goes only by the process doing the last step
    assert.equal(await reg.remove("acme", "p1"), false);
    assert.ok(await reg.claimFinal("acme", "p1", 60_000));
    assert.equal(await reg.claimFinal("acme", "p2", 60_000), null, "one process at a time");
    assert.equal(await reg.remove("acme", "p2"), false);
    assert.equal(await reg.remove("acme", "p1"), true);
    assert.equal(await reg.get("acme"), null);
  }));

test("Mandanten-Daten: Messen und Löschen treffen nur den einen Mandanten", () =>
  withDb(async (db) => {
    await scopedDb(db, "default").collection("runs").insertOne({ _id: "r-1" as never, text: "a".repeat(1000) });
    await scopedDb(db, "acme").collection("runs").insertOne({ _id: "r-1" as never, text: "b".repeat(5000) });
    await scopedDb(db, "acme").collection("events").insertOne({ _id: "e-1" as never, text: "c" });
    const acme = await measureTenant(db, "acme");
    const def = await measureTenant(db, "default");
    assert.ok(acme > 5000 && acme < 6000, `acme ${acme}`);
    assert.ok(def > 1000 && def < 2000, `default ${def}`);
    assert.equal(await removeTenantData(db, "acme"), 2);
    assert.equal(await db.collection("runs").countDocuments({}), 1);
    assert.equal(await removeTenantData(db, "default"), 0, "the default tenant's data never goes this way");
    assert.equal(await db.collection("runs").countDocuments({}), 1);
  }));

test("Mandanten-Schlüssel: default behält den Hauptschlüssel, jeder andere hat seinen eigenen", () => {
  const master = Buffer.alloc(32, 7);
  assert.equal(tenantKey(master, "default"), master);
  const a = tenantKey(master, "acme");
  const b = tenantKey(master, "beta");
  assert.equal(a.length, 32);
  assert.notDeepEqual(a, master);
  assert.notDeepEqual(a, b);
  assert.deepEqual(tenantKey(master, "acme"), a, "the same key every time");
});
