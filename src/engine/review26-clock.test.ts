// Every lease and every "alive" check compares a time another process wrote
// with the clock of the process that reads it, so both go by the database's
// clock. Two stores on one database stand for two processes; the second one's
// clock runs ahead by more than the margins a lease leaves (60 s lease, 15 s
// beat, 45 s alive window). Each test states what must hold.

import { strict as assert } from "node:assert";
import test from "node:test";
import { makeMongoTestStore } from "../testing/store.js";
import { SlotsFull } from "../core/run-log.js";
import type { ClaimSlot } from "../core/store.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { Cluster } from "../core/cluster.js";

/** The clock of "this process" runs `ms` ahead: Date.now() and new Date() (no argument) */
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

const GLOBAL = (limit: number): ClaimSlot => ({ key: "global", limit, match: {} });

test("Uhrversatz: ein Prozess, dessen Uhr 61 s vorgeht, zählt den laufenden Lauf des anderen nicht (ERGANDO_MAX_PARALLEL 1, zwei laufen)", async () => {
  const t = await makeMongoTestStore();
  try {
    const other = await t.reopen();
    await t.store.createRun({ runId: "r-0", skill: "a/t", agent: "a", trigger: "t", itemId: "i-0", mode: "agent", attempt: 1 });
    await t.store.createRun({ runId: "r-1", skill: "b/t", agent: "b", trigger: "t", itemId: "i-1", mode: "agent", attempt: 1 });
    // Process A (correct clock) works r-0; its lease holds for 60 s by its clock
    await t.store.claimRun("r-0", "A", { slots: [GLOBAL(1)] });
    const restore = skew(61_000);
    let claimed = false;
    try {
      await other.claimRun("r-1", "B", { slots: [GLOBAL(1)] });
      claimed = true;
    } catch (err) {
      assert.ok(err instanceof SlotsFull, String(err));
    } finally {
      restore();
    }
    const running = (await t.store.runningScopes!()).length;
    assert.equal(claimed, false, `B must not get a place while A's run holds the only one (running now: ${running})`);
  } finally {
    await t.cleanup();
  }
});

test("Uhrversatz: derselbe Prozess hält einen Lauf, dessen Lease eben erneuert wurde, für abgelaufen und übernimmt ihn", async () => {
  const t = await makeMongoTestStore();
  try {
    const other = await t.reopen();
    await t.store.createRun({ runId: "r-0", skill: "a/t", agent: "a", trigger: "t", itemId: "i-0", mode: "agent", attempt: 1 });
    const { epoch } = await t.store.claimRun("r-0", "A");
    // A's heartbeat just renewed the lease (60 s by A's clock)
    assert.equal(await t.store.renewLease!("r-0", epoch, 60_000), true);
    const restore = skew(65_000);
    let expired: string[];
    try {
      expired = (await other.expiredRuns!(10)).map((r) => r.run_id);
    } finally {
      restore();
    }
    assert.deepEqual(expired, [], "a run whose worker beat a moment ago is not expired");
  } finally {
    await t.cleanup();
  }
});

test("Uhrversatz: ein lebender Prozess gilt dem anderen als tot, seine Mail im Versand wird unklar", async () => {
  const t = await makeMongoTestStore();
  const db = (t.store as MongoStateStore).connection().db;
  const a = new Cluster(db, "A", { beatMs: 60_000 });
  const b = new Cluster(db, "B", { beatMs: 60_000 });
  try {
    await a.init();
    await b.init();
    await a.beat();
    const restore = skew(46_000);
    let alive: string[];
    try {
      await b.beat();
      alive = await b.aliveIds();
    } finally {
      restore();
    }
    assert.ok(alive.includes("A"), `A beat a moment ago and is alive (B sees ${alive.join(", ")}); strandOutbox(${alive.join(", ")}) would mark A's mail in sending "unknown"`);
  } finally {
    await a.stop().catch(() => undefined);
    await b.stop().catch(() => undefined);
    await t.cleanup();
  }
});
