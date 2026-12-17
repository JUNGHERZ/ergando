// The work of several core processes on one database, each part as
// a test with two connections to the same data standing for two processes:
// a watcher's check and a batch's poll are done by one process, also when both
// found them due at the same moment; an effect a run left under way when it
// ended without a worker (a process that died, a run given up) is settled once
// by whichever process looks, an at-most-once one as unclear with one
// escalation and never again; the token of a two-step delete made by one
// process holds in another, and only once over both.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeMongoTestStore } from "../testing/store.js";
import { checkDueWatchers } from "./waits.js";
import { BatchService } from "./batches.js";
import { Runner } from "./runner.js";
import { ToolRegistry } from "../tools/registry.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { EventBus, type BusEnvelope } from "./bus.js";
import { SharedConfirm, confirmToken } from "../api/confirm.js";
import type { NewEvent } from "../core/run-log.js";
import type { StateStore } from "../core/store.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { BatchClient, BatchInfo } from "../model/batches.js";

/** Lets `n` callers through only together: each first call of `method` waits until all have made theirs */
function together<T extends object>(target: T, method: string, gate: { arrived: number; n: number; open: Promise<void>; release: () => void }): T {
  let first = true;
  return new Proxy(target, {
    get(t, prop, receiver) {
      const v = Reflect.get(t, prop, receiver) as unknown;
      if (typeof v !== "function") return v;
      const bound = (v as (...a: unknown[]) => unknown).bind(t);
      if (prop !== method) return bound;
      return async (...args: unknown[]) => {
        const out = await bound(...args);
        if (first) {
          first = false;
          if (++gate.arrived === gate.n) gate.release();
          await gate.open;
        }
        return out;
      };
    },
  });
}

function gate(n: number) {
  let release!: () => void;
  const open = new Promise<void>((r) => (release = r));
  return { arrived: 0, n, open, release };
}

/** Counts the calls of `method` on a store into `counter` */
function counting<T extends object>(target: T, method: string, counter: { n: number }): T {
  return new Proxy(target, {
    get(t, prop, receiver) {
      const v = Reflect.get(t, prop, receiver) as unknown;
      if (typeof v !== "function") return v;
      const bound = (v as (...a: unknown[]) => unknown).bind(t);
      if (prop !== method) return bound;
      return (...args: unknown[]) => {
        counter.n++;
        return bound(...args);
      };
    },
  });
}

async function sleeper(store: StateStore, runId: string, wait: NonNullable<NewEvent["wait"]>): Promise<void> {
  await store.createRun({ runId, skill: "a/t", agent: "a", trigger: "t", itemId: `item-${runId}`, mode: "agent" });
  const { epoch } = await store.claimRun(runId, "test");
  await store.appendEvent(runId, epoch, { type: "wait.started", data: {}, status: "waiting", current: { step: "wait", tool: wait.tool, call: wait.callId, until: wait.deadline, since: new Date().toISOString() }, wait });
}

test("Wächter über alle Prozesse: zwei Prozesse finden ihn zugleich fällig, nur einer prüft", async () => {
  const t = await makeMongoTestStore();
  try {
    const other = await t.reopen();
    const due = new Date(Date.now() - 1_000).toISOString();
    const deadline = new Date(Date.now() + 86_400_000).toISOString();
    await t.store.createRun({ runId: "r-beobachtet", skill: "b/t", agent: "b", trigger: "t", itemId: "i-b", mode: "agent" });
    await sleeper(t.store, "r-wartet", { callId: "w", tool: "wait.until", kind: "until", due_at: due, deadline, check: { kind: "run", run_id: "r-beobachtet" }, every_ms: 60_000 });
    // Both read the due page before either checks; each check is noted with rescheduleWait
    const g = gate(2);
    const checks = { n: 0 };
    const one = counting(together(t.store, "dueWaits", g), "rescheduleWait", checks);
    const two = counting(together(other, "dueWaits", g), "rescheduleWait", checks);
    await Promise.all([checkDueWatchers(one), checkDueWatchers(two)]);
    assert.equal(checks.n, 1, "one check over both processes");
    const [w] = await t.store.waitsOf("r-wartet");
    assert.equal(w?.checks, 1);
    assert.ok(w && Date.parse(w.due_at) > Date.now(), "and the next one comes later");
  } finally {
    await t.cleanup();
  }
});

test("Stapel über alle Prozesse: zwei Prozesse finden ihn zugleich fällig, nur einer fragt beim Anbieter nach", async () => {
  const t = await makeMongoTestStore();
  try {
    const other = await t.reopen();
    const now = new Date().toISOString();
    const db = (t.store as MongoStateStore).connection().db;
    await db.collection<Record<string, unknown> & { _id: string }>("batches").insertOne({
      _id: "s-1",
      provider: "",
      state: "open",
      owner: "tot",
      started_at: now,
      custom_ids: [],
      batch_id: "msgbatch_1",
      created_at: now,
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      next_poll_at: new Date(Date.now() - 1_000).toISOString(),
      polls: 0,
      cancel_sent_at: now,
    });
    let retrieved = 0;
    const info: BatchInfo = { id: "msgbatch_1", status: "in_progress", created_at: now, expires_at: now, ended_at: null, counts: { processing: 1, succeeded: 0, errored: 0, canceled: 0, expired: 0 } };
    const client = {
      retrieve: async () => {
        retrieved++;
        return info;
      },
    } as unknown as BatchClient;
    const g = gate(2);
    const service = (store: StateStore, owner: string) => new BatchService({ store: together(store, "dueBatches", g), client: () => client, owner, log: () => {} });
    await Promise.all([service(t.store, "eins").poll(), service(other, "zwei").poll()]);
    assert.equal(retrieved, 1, "one poll over both processes");
    const [b] = await t.store.dueBatches(new Date(Date.now() + 3_600_000).toISOString(), 5);
    assert.equal(b?.polls, 1);
  } finally {
    await t.cleanup();
  }
});

/** A run that took an effect and ended without settling it, as a process that died and a run given up leave it */
async function strandedRun(store: StateStore, runId: string, delivery: "at_most_once" | "idempotent"): Promise<string> {
  await store.createRun({ runId, skill: "rechnungen/t", agent: "rechnungen", trigger: "t", itemId: `<${runId}@example.de>`, mode: "agent", subject: `Rechnung ${runId}` });
  const { epoch } = await store.claimRun(runId, "tot");
  const lock = `forward:${runId}:buchhaltung@example.de`;
  assert.deepEqual(await store.beginEffect(runId, epoch, { callId: "c1", tool: "mail.forward", delivery, lock }), { begun: true });
  // Given up: it ends failed, its effect still under way
  await store.appendEvent(runId, epoch, { type: "run.status", data: { reason: "aufgegeben" }, status: "failed", outcome: null });
  return lock;
}

function runnerOn(store: StateStore, dir: string, bus: EventBus, lines: string[]): Runner {
  return new Runner({ mail: new FakeMailAdapter(join(dir, "mailbox")), store, ablageRoot: join(dir, "ablage"), model: "x", log: (l) => lines.push(l), bus }, new ToolRegistry());
}

test("Offene Wirkungen: ein Senden, das ein beendeter Lauf offen ließ, wird von genau einem Prozess als unklar eskaliert und nie wiederholt", async () => {
  const t = await makeMongoTestStore();
  const dir = mkdtempSync(join(tmpdir(), "ergando-stranded-"));
  try {
    const other = await t.reopen();
    const lock = await strandedRun(t.store, "r-send", "at_most_once");
    await strandedRun(t.store, "r-lesen", "idempotent");
    assert.equal((await t.store.effectsOf("r-send"))[0]?.state, "started");
    const busOne = new EventBus();
    const busTwo = new EventBus();
    const seen: unknown[] = [];
    for (const bus of [busOne, busTwo]) bus.subscribe((e: BusEnvelope) => (e.type === "escalation" ? seen.push(e.data) : undefined));
    const lines: string[] = [];
    const settled = await Promise.all([runnerOn(t.store, dir, busOne, lines).settleStranded(), runnerOn(other, dir, busTwo, lines).settleStranded()]);
    assert.equal(settled[0]! + settled[1]!, 2, "each effect once over both processes");
    const [send] = await t.store.effectsOf("r-send");
    assert.equal(send?.state, "unknown");
    assert.ok(send?.result?.includes("unklar"), send?.result ?? "");
    const escalations = await t.store.listEscalations();
    assert.equal(escalations.filter((e) => e.run_id === "r-send").length, 1, "one escalation");
    assert.equal(escalations.filter((e) => e.run_id === "r-lesen").length, 0, "an idempotent effect needs none");
    assert.equal(seen.length, 1);
    assert.equal((await t.store.effectsOf("r-lesen"))[0]?.state, "unknown");
    const log = await t.store.eventsByRun("r-send");
    assert.equal(log.filter((e) => e.type === "run.escalation").length, 1);
    assert.equal((await t.store.getRun("r-send"))?.status, "failed", "the run stays as it ended");
    // Never again: another run that would send the same is refused by the lock
    await t.store.createRun({ runId: "r-wieder", skill: "rechnungen/t", agent: "rechnungen", trigger: "t", itemId: "<r-send@example.de>", mode: "agent" });
    const { epoch } = await t.store.claimRun("r-wieder", "lebt");
    const again = await t.store.beginEffect("r-wieder", epoch, { callId: "c1", tool: "mail.forward", delivery: "at_most_once", lock });
    assert.ok("held" in again && again.held.state === "unknown", JSON.stringify(again));
    // A second look finds nothing more
    assert.equal(await runnerOn(t.store, dir, busOne, lines).settleStranded(), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await t.cleanup();
  }
});

test("Offene Wirkungen: ein Lauf, der noch läuft oder übernommen wird, behält seine (die Wiederaufnahme klärt sie)", async () => {
  const t = await makeMongoTestStore();
  const dir = mkdtempSync(join(tmpdir(), "ergando-stranded-"));
  try {
    await t.store.createRun({ runId: "r-laeuft", skill: "a/t", agent: "a", trigger: "t", itemId: "i", mode: "agent" });
    const { epoch } = await t.store.claimRun("r-laeuft", "tot");
    await t.store.beginEffect("r-laeuft", epoch, { callId: "c1", tool: "mail.forward", delivery: "at_most_once", lock: "forward:x" });
    assert.equal(await runnerOn(t.store, dir, new EventBus(), []).settleStranded(), 0);
    assert.equal((await t.store.effectsOf("r-laeuft"))[0]?.state, "started");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await t.cleanup();
  }
});

test("Bestätigungen über alle Prozesse: ein Token des einen gilt im anderen, nur einmal über beide, ein fremder nie", async () => {
  const t = await makeMongoTestStore();
  try {
    const other = await t.reopen();
    const db = (s: StateStore) => (s as MongoStateStore).connection().db;
    // Two processes start at the same moment: they agree on one key
    const [one, two] = await Promise.all([SharedConfirm.open(db(t.store)), SharedConfirm.open(db(other))]);
    const token = one.token("agents.delete", "rechnungen", "3@2026-12-17T00:00:00.000Z");
    assert.equal(await two.consume("agents.delete", "rechnungen", token, "4@2026-12-17T00:01:00.000Z"), false, "another state");
    assert.equal(await two.consume("agents.delete", "andere", token, "3@2026-12-17T00:00:00.000Z"), false, "another target");
    const both = await Promise.all([one.consume("agents.delete", "rechnungen", token, "3@2026-12-17T00:00:00.000Z"), two.consume("agents.delete", "rechnungen", token, "3@2026-12-17T00:00:00.000Z")]);
    assert.deepEqual(both.sort(), [false, true], "once over both");
    // A token of a process's own key (the CLI's) holds nowhere else
    assert.equal(await two.consume("agents.delete", "rechnungen", confirmToken("agents.delete", "rechnungen", "x"), "x"), false);
    // Expired: refused
    const old = one.token("agents.delete", "rechnungen", "y", Date.now() - 10 * 60_000);
    assert.equal(await two.consume("agents.delete", "rechnungen", old, "y"), false);
  } finally {
    await t.cleanup();
  }
});
