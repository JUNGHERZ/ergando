// Several core processes on one database: the registry of those
// alive and the leases of the work one process at a time does. Two Cluster
// objects on one database stand for two processes; a lease set to have run out
// shows the takeover without waiting a minute.

import { strict as assert } from "node:assert";
import test from "node:test";
import { Cluster } from "./cluster.js";
import type { MongoStateStore } from "./store-mongo.js";
import { makeTestStore } from "../testing/store.js";

async function env() {
  const t = await makeTestStore();
  const db = (t.store as MongoStateStore).connection().db;
  const made: Cluster[] = [];
  const cluster = async (owner: string, opts: ConstructorParameters<typeof Cluster>[2] = {}): Promise<Cluster> => {
    const c = new Cluster(db, owner, { beatMs: 60_000, ...opts });
    await c.init();
    made.push(c);
    return c;
  };
  return {
    store: t.store,
    db,
    cluster,
    async cleanup() {
      for (const c of made) await c.stop().catch(() => undefined);
      await t.cleanup();
    },
  };
}

test("Cluster: eine Lease hat einen Halter; abgelaufen übernimmt sie ein anderer Prozess, und der alte gibt sie beim nächsten Herzschlag auf", async () => {
  const e = await env();
  try {
    const a = await e.cluster("a");
    const b = await e.cluster("b");
    const lost: string[] = [];
    a.onLost((keys) => lost.push(...keys));
    assert.equal(await a.acquire("source:eingang"), true);
    assert.equal(await a.acquire("source:eingang"), true, "der Halter erneuert sie");
    assert.equal(await b.acquire("source:eingang"), false, "solange sie läuft, bleibt sie beim Halter");
    assert.deepEqual(
      (await b.leasesOf("source:")).map((l) => [l.key, l.owner]),
      [["source:eingang", "a"]],
    );
    // a beats no more (a stalled process): the lease runs out and b takes it
    await e.db.collection("leases").updateOne({ _id: "source:eingang" as never }, { $set: { until: new Date(Date.now() - 1_000) } });
    assert.equal(await b.acquire("source:eingang"), true);
    assert.equal(a.holds("source:eingang"), true, "a weiß es noch nicht");
    await a.beat();
    assert.equal(a.holds("source:eingang"), false, "beim Herzschlag erfährt a, dass sie weg ist");
    assert.deepEqual(lost, ["source:eingang"]);
    assert.equal(await a.acquire("source:eingang"), false);
  } finally {
    await e.cleanup();
  }
});

test("Cluster: zwei Prozesse greifen zugleich nach denselben Leases, jede bekommt genau einer", async () => {
  const e = await env();
  try {
    const a = await e.cluster("a");
    const b = await e.cluster("b");
    const keys = Array.from({ length: 25 }, (_, i) => `source:q${i}`);
    const [byA, byB] = await Promise.all([Promise.all(keys.map((k) => a.acquire(k))), Promise.all(keys.map((k) => b.acquire(k)))]);
    for (let i = 0; i < keys.length; i++) assert.notEqual(byA[i], byB[i], `${keys[i]}: genau ein Halter`);
    const held = await a.leasesOf("source:");
    assert.equal(held.length, keys.length);
    assert.deepEqual(new Set(held.filter((l) => l.owner === "a").map((l) => l.key)), new Set(a.heldKeys("source:")));
  } finally {
    await e.cleanup();
  }
});

test("Cluster: wer sauber endet, gibt seine Leases zurück und verlässt die Liste der Lebenden; der andere übernimmt sofort", async () => {
  const e = await env();
  try {
    const a = await e.cluster("a");
    const b = await e.cluster("b");
    await a.start();
    await b.start();
    assert.deepEqual((await b.alive()).map((c) => c.id).sort(), ["a", "b"]);
    assert.equal(await a.acquire("source:x"), true);
    assert.equal(await b.acquire("source:x"), false);
    await a.stop();
    assert.deepEqual(await b.aliveIds(), ["b"]);
    assert.equal(await b.acquire("source:x"), true, "ohne auf das Ende der Lease zu warten");
    // One whose beat is older than the time alive counts as gone
    await e.db.collection("cores").updateOne({ _id: "b" as never }, { $set: { beat_at: new Date(Date.now() - 60_000) } });
    const c = await e.cluster("c");
    assert.deepEqual(await c.aliveIds(), ["c"], "b schlägt nicht mehr: nur der Fragende selbst lebt");
  } finally {
    await e.cleanup();
  }
});

test("Ausgang: eine Mail, die ein lebender Prozess gerade sendet, bleibt seine; die eines toten wird unklar, nie noch einmal gesendet", async () => {
  const e = await env();
  try {
    const mail = async (runId: string, owner: string): Promise<string> => {
      await e.store.createRun({ runId, skill: "a/t", agent: "a", trigger: "t", itemId: `i-${runId}`, mode: "agent" });
      const { epoch } = await e.store.claimRun(runId, owner);
      await e.store.appendEvent(runId, epoch, {
        type: "approval.requested",
        data: { call_id: "c1", tool: "mail.forward", args: { to: "x@example.de" }, origin: "model" },
        status: "waiting_approval",
        current: { step: "approval", tool: "mail.forward", call: "c1", since: new Date().toISOString() },
        approvalMail: { callId: "c1", to: ["chef@example.de"], context: { agent: "a", skill: "a/t", subject: "Rechnung", tool: "mail.forward", args: { to: "x@example.de" } } },
      });
      const [row] = await e.store.claimOutbox(owner, 1, ["approval_mail"]);
      assert.ok(row);
      return row.id;
    };
    const living = await mail("r-1", "lebt");
    const dead = await mail("r-2", "tot");
    // The process "neu" starts beside "lebt", which is sending right now; "tot" died while sending
    assert.equal(await e.store.strandOutbox(["neu", "lebt"]), 1);
    const states = new Map((await e.db.collection("outbox").find({}).toArray()).map((d) => [String(d._id), d.state as string]));
    assert.equal(states.get(living), "sending", "die Mail des lebenden Prozesses geht weiter");
    assert.equal(states.get(dead), "unknown");
    // Before several processes, a start marked every other owner's mail (one name)
    assert.equal(await e.store.strandOutbox("neu"), 1);
  } finally {
    await e.cleanup();
  }
});
