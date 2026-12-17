// The offset of the clock, beyond the leases of review26-clock.test.ts: every
// core process measures the offset of its clock from the database's when it
// starts and with every beat. From 2 s on it says
// so in the log and in /health (clock_skew); from 15 s on it does not start,
// and one that gets there while it runs takes no new runs, leases or
// deliveries until the offset is below again. A used confirm token is kept ten
// minutes beyond its expiry. The database's time comes from a function here,
// so a test can move it.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MongoClient } from "mongodb";
import { CLOCK_BLOCK_MS, ClockSkewed, DbClock } from "../core/db-clock.js";
import { MongoStateStore } from "../core/store-mongo.js";
import { Cluster } from "../core/cluster.js";
import { SharedConfirm, USED_KEEP_MS } from "../api/confirm.js";
import { loadConfig } from "../core/config.js";
import { openInstallation } from "./runtime.js";
import { mongoTestUri, uniqueDbName } from "../testing/mongo.js";
import { TOKEN, withServer } from "../testing/server.js";

type Json = Record<string, unknown>;

/** The clock of "this host" runs `ms` ahead: Date.now() and new Date() (no argument) */
function skew(ms: number): () => void {
  const RealDate = Date;
  class SkewedDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(RealDate.now() + ms);
      else super(...(args as [string]));
    }
    static override now(): number {
      return RealDate.now() + ms;
    }
  }
  globalThis.Date = SkewedDate as unknown as DateConstructor;
  return () => {
    globalThis.Date = RealDate;
  };
}

async function dropDb(uri: string, dbName: string): Promise<void> {
  const admin = new MongoClient(uri);
  try {
    await admin.db(dbName).dropDatabase();
  } finally {
    await admin.close();
  }
}

test("Uhr der Datenbank: gemessen auf die halbe Laufzeit genau, ein Sprung der Host-Uhr ändert die Zeit der Leases nicht, eine langsame Antwort zählt nicht; der Log sagt nur, wenn sich der Zustand ändert", async () => {
  let behind = 5_000;
  let slow = 0;
  const lines: string[] = [];
  const clock = new DbClock(
    async () => {
      if (slow > 0) await new Promise((r) => setTimeout(r, slow));
      return new Date(Date.now() - behind);
    },
    { log: (l) => lines.push(l) },
  );
  // Before the first measurement: the host's clock
  assert.ok(Math.abs(clock.now() - Date.now()) < 50);
  assert.equal(clock.last(), null);
  const first = (await clock.measure())!;
  assert.ok(Math.abs(first.skewMs - 5_000) < 100, `5 s ahead (${first.skewMs} ms)`);
  assert.equal(first.state, "skewed");
  assert.ok(Math.abs(clock.now() - (Date.now() - 5_000)) < 100, "the database's time");
  assert.deepEqual(lines.length, 1);
  assert.match(lines[0]!, /^⚠️ {2}Uhrversatz 5 s: die Uhr dieses Hosts geht gegen die der Datenbank vor\..*NTP \(etwa chrony\)/);
  // The host's clock jumps 30 s: the time of the leases does not
  const restore = skew(30_000);
  try {
    assert.ok(Math.abs(clock.now() - (Date.now() - 35_000)) < 100, "still the database's time");
  } finally {
    restore();
  }
  // Within 5 s no new measurement unless forced; the same state says nothing again
  assert.equal(await clock.measure(), first);
  await clock.measure(true);
  assert.equal(lines.length, 1);
  // An answer that took longer than a second says too little: the last measurement stays
  slow = 1_100;
  behind = 60_000;
  const kept = await clock.measure(true);
  assert.ok(Math.abs(kept!.skewMs - 5_000) < 100, `kept (${kept!.skewMs} ms)`);
  assert.equal(clock.blocked(), false);
  slow = 0;
  // 20 s behind the database: blocked, said once; back within the limits: said once
  behind = -20_000;
  assert.equal((await clock.measure(true))!.state, "blocked");
  assert.equal(clock.blocked(), true);
  assert.match(lines[1]!, /^⛔ Uhrversatz 20 s: die Uhr dieses Hosts geht gegen die der Datenbank nach\. Ab 15 s nimmt dieser Core keine neuen Läufe, Leases und Zustellungen an/);
  behind = 0;
  assert.equal((await clock.measure(true))!.state, "ok");
  assert.match(lines[2]!, /^✓ Uhrversatz wieder 0 s: .*dieser Core nimmt wieder Läufe, Leases und Zustellungen an$/);
  assert.equal(lines.length, 3);
  assert.equal(CLOCK_BLOCK_MS, 15_000);
});

test("Sperre: ab 15 s Versatz nimmt ein Prozess keinen neuen Lauf, keine neue Lease und keine Zustellung an, was er hält, erneuert er; darunter wieder alles", async () => {
  const uri = await mongoTestUri();
  const dbName = uniqueDbName();
  // The database's clock stays as it is; this host's clock goes ahead
  const realNow = Date.now.bind(Date);
  const clock = new DbClock(async () => new Date(realNow()));
  const store = new MongoStateStore({ uri, dbName, clock });
  await store.init();
  const cluster = new Cluster(store.connection().db, "A", { beatMs: 60_000, clock });
  try {
    await cluster.init();
    for (const n of [0, 1]) await store.createRun({ runId: `r-${n}`, skill: "a/t", agent: "a", trigger: "t", itemId: `i-${n}`, mode: "agent", attempt: 1 });
    const { epoch } = await store.claimRun("r-0", "A");
    assert.equal(await cluster.acquire("source:eins"), true);
    await store.addDelivery({ webhook_id: "w-1", event: "ping", body: (id) => JSON.stringify({ id }) });

    let restore = skew(20_000);
    try {
      await clock.measure(true);
      assert.equal(clock.blocked(), true);
      await assert.rejects(store.claimRun("r-1", "A"), (err: unknown) => err instanceof ClockSkewed && /geht 20 s gegen die der Datenbank vor/.test(err.message));
      assert.equal(await cluster.acquire("source:zwei"), false, "no new lease");
      assert.equal(await cluster.acquire("source:eins"), true, "the one it holds it renews");
      assert.equal(await store.renewLease!("r-0", epoch, 60_000), true, "the run it works on goes on");
      assert.deepEqual(await store.claimDeliveries("A", 10, 60_000), [], "no delivery");
      await cluster.beat();
      assert.deepEqual(cluster.heldKeys("source:"), ["source:eins"], "the beat renews what it holds and takes nothing");
    } finally {
      restore();
    }

    // 1 s ahead: below the limit, it takes work again
    restore = skew(1_000);
    try {
      await clock.measure(true);
      assert.equal(clock.blocked(), false);
      await store.claimRun("r-1", "A");
      assert.equal(await cluster.acquire("source:zwei"), true);
      assert.equal((await store.claimDeliveries("A", 10, 60_000)).length, 1);
    } finally {
      restore();
    }
  } finally {
    await cluster.stop();
    await store.close();
    await dropDb(uri, dbName);
  }
});

test("Start: ab 15 s Versatz startet der Core nicht und sagt warum und was hilft; ab 2 s sagt er es im Log und startet", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-clock-"));
  const uri = await mongoTestUri();
  const dbName = uniqueDbName();
  const config = loadConfig({ MODE: "fake", DATA_DIR: dir, API_TOKEN: TOKEN, MONGO_URI: uri, MONGO_DB: dbName, FAKE_SEED_ON_START: "false" });
  try {
    let restore = skew(20_000);
    try {
      await assert.rejects(openInstallation(config, () => {}, { sandboxes: { provider: null, reason: null } }), (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /^Die Uhr dieses Hosts geht 20 s gegen die der Datenbank vor\. Ab 15 s startet Ergando nicht/);
        assert.match(err.message, /NTP \(etwa chrony\) auf diesem Host und dem der Datenbank einrichten/);
        return true;
      });
    } finally {
      restore();
    }
    const lines: string[] = [];
    restore = skew(-3_000);
    try {
      const inst = await openInstallation(config, (l) => lines.push(l), { sandboxes: { provider: null, reason: null } });
      try {
        assert.equal(inst.clock.last()?.state, "skewed");
        assert.ok(Math.abs(inst.clock.last()!.skewMs + 3_000) < 300, String(inst.clock.last()!.skewMs));
      } finally {
        await inst.close();
      }
    } finally {
      restore();
    }
    assert.ok(lines.some((l) => l.startsWith("⚠️") && l.includes("Uhrversatz 3 s") && l.includes("nach")), lines.join("\n"));
  } finally {
    await dropDb(uri, dbName);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/health: ab 2 s Versatz clock_skew mit dem gemessenen Wert, für jeden; ab 15 s auch clock_blocked", () =>
  withServer(async (rt, app) => {
    let ahead = 0;
    const clock = new DbClock(async () => new Date(Date.now() - ahead));
    rt.clock = clock;
    await clock.measure(true);
    let health = (await app.inject({ method: "GET", url: "/health" })).json<Json>();
    assert.equal(health["warnings"], undefined, "in step: nothing to say");
    assert.equal((health["clock"] as Json)["state"], "ok");

    ahead = 3_000;
    await clock.measure(true);
    health = (await app.inject({ method: "GET", url: "/health" })).json<Json>();
    assert.equal(health["status"], "ok");
    assert.deepEqual(health["warnings"], ["clock_skew"]);
    const shown = health["clock"] as Json;
    assert.equal(shown["state"], "skewed");
    assert.ok(Math.abs(Number(shown["skew_s"]) - 3) <= 0.2, String(shown["skew_s"]));
    assert.match(String(shown["measured_at"]), /^\d{4}-\d\d-\d\dT/);
    const own = (await app.inject({ method: "GET", url: "/health", headers: { authorization: `Bearer ${TOKEN}` } })).json<Json>();
    assert.deepEqual(own["warnings"], ["clock_skew", "start_token_short"]);

    ahead = -20_000;
    await clock.measure(true);
    health = (await app.inject({ method: "GET", url: "/health" })).json<Json>();
    assert.deepEqual(health["warnings"], ["clock_skew", "clock_blocked"]);
    assert.ok(Math.abs(Number((health["clock"] as Json)["skew_s"]) + 20) <= 0.2);
  }));

test("Bestätigung: ein Token läuft nach der Uhr der Datenbank ab, in jedem Prozess gleich, und ein benutzter bleibt zehn Minuten über seinen Ablauf hinaus vermerkt", async () => {
  const uri = await mongoTestUri();
  const dbName = uniqueDbName();
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const db = client.db(dbName);
    let now = Date.parse("2026-12-17T08:00:00.000Z");
    const a = await SharedConfirm.open(db, { now: () => now });
    const b = await SharedConfirm.open(db, { now: () => now });
    const token = a.token("agents.delete", "x", "v1");
    const expires = Number(token.split(".")[0]);
    assert.equal(expires, now + 5 * 60_000, "five minutes by the database's clock, not this host's");
    now += 4 * 60_000;
    assert.equal(await b.consume("agents.delete", "x", token, "v1"), true);
    assert.equal(await a.consume("agents.delete", "x", token, "v1"), false, "used once over every process");
    const used = await db.collection<{ _id: string; expires_at: Date }>("confirm_tokens").findOne({ _id: { $regex: "^used:" } as never });
    assert.equal(used?.expires_at.getTime(), expires + USED_KEEP_MS, "kept ten minutes beyond its expiry");
    const late = a.token("agents.delete", "y", "v1");
    now += 6 * 60_000;
    assert.equal(await b.consume("agents.delete", "y", late, "v1"), false, "expired by the database's clock");
  } finally {
    await client.db(dbName).dropDatabase();
    await client.close();
  }
});
