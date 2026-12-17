// Limits over several core processes on one database:
// ERGANDO_MAX_PARALLEL for all runs, an agent's policy.max_parallel and one run
// per item hold over every process together. Each claim takes its places in
// its transaction; two connections to the same data stand for two processes,
// two dispatchers for two pools of workers. A run whose process died keeps its
// place until it is taken over; the daily budget holds across processes too.

import { strict as assert } from "node:assert";
import test from "node:test";
import { makeMongoTestStore } from "../testing/store.js";
import { withServer } from "../testing/server.js";
import { BudgetExhausted, SlotsFull } from "../core/run-log.js";
import type { ClaimSlot, RunRow, StateStore } from "../core/store.js";
import { MongoStateStore } from "../core/store-mongo.js";
import { mongoTestUri } from "../testing/mongo.js";
import { Dispatcher } from "./dispatcher.js";
import type { RunResult } from "../core/types.js";
import { routeInbox } from "./router.js";
import type { Runtime } from "./runtime.js";
import type { FakeMailAdapter } from "../tools/mail-fake.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function queue(store: StateStore, runs: Array<{ agent: string; item: string }>): Promise<string[]> {
  const ids: string[] = [];
  for (const [i, r] of runs.entries()) {
    const runId = `r-${i}`;
    await store.createRun({ runId, skill: `${r.agent}/t`, agent: r.agent, trigger: "t", itemId: r.item, mode: "agent", attempt: 1 });
    ids.push(runId);
  }
  return ids;
}

const GLOBAL = (limit: number): ClaimSlot => ({ key: "global", limit, match: {} });

/** Claims every run at once, half of them through each of the two processes */
async function claimAll(stores: [StateStore, StateStore], ids: string[], slots: (id: string) => ClaimSlot[]): Promise<{ won: string[]; full: number }> {
  const results = await Promise.allSettled(ids.map((id, i) => stores[i % 2]!.claimRun(id, `p-${i % 2}`, { slots: slots(id) })));
  const won = ids.filter((_, i) => results[i]!.status === "fulfilled");
  const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.ok(refused.every((r) => r.reason instanceof SlotsFull), refused.map((r) => String(r.reason)).join("; "));
  return { won, full: refused.length };
}

test("Grenzen über alle Prozesse: zwei Prozesse nehmen zugleich zehn Läufe, global höchstens drei laufen", async () => {
  const t = await makeMongoTestStore();
  try {
    const other = await t.reopen();
    const ids = await queue(
      t.store,
      Array.from({ length: 10 }, (_, i) => ({ agent: `a${i}`, item: `i${i}` })),
    );
    const { won, full } = await claimAll([t.store, other], ids, () => [GLOBAL(3)]);
    assert.equal(won.length, 3);
    assert.equal(full, 7);
    assert.equal((await t.store.queuedRuns(20)).length, 7, "the others stay queued");
    assert.equal((await other.runningScopes!()).length, 3);
  } finally {
    await t.cleanup();
  }
});

test("Grenzen über alle Prozesse: je Agent höchstens max_parallel, je Item einer, auch zugleich aus zwei Prozessen", async () => {
  const t = await makeMongoTestStore();
  try {
    const other = await t.reopen();
    // Six runs of agent a on six items (max_parallel 2), and four agents on one item
    const runs = [...Array.from({ length: 6 }, (_, i) => ({ agent: "a", item: `a-item-${i}` })), ...["b", "c", "d", "e"].map((agent) => ({ agent, item: "gemeinsam" }))];
    const ids = await queue(t.store, runs);
    const slotsOf = (id: string): ClaimSlot[] => {
      const r = runs[ids.indexOf(id)]!;
      return [GLOBAL(100), { key: `agent:${r.agent}`, limit: r.agent === "a" ? 2 : 1, match: { agent: r.agent } }, { key: `item:${r.item}`, limit: 1, match: { item_id: r.item } }];
    };
    const { won } = await claimAll([t.store, other], ids, slotsOf);
    const scopes = await t.store.runningScopes!();
    assert.equal(scopes.filter((s) => s.agent === "a").length, 2, "two of agent a");
    assert.equal(scopes.filter((s) => s.item_id === "gemeinsam").length, 1, "one on the shared item");
    assert.equal(won.length, 3);
  } finally {
    await t.cleanup();
  }
});

test("Grenzen über alle Prozesse: ein Lauf hält seinen Platz, solange seine Lease hält; danach nimmt ihn seine Übernahme wie jeder andere", async () => {
  const t = await makeMongoTestStore();
  try {
    const ids = await queue(t.store, [
      { agent: "a", item: "i1" },
      { agent: "b", item: "i2" },
    ]);
    // The process "tot" took r-0 and stops renewing
    const { epoch } = await t.store.claimRun(ids[0]!, "tot", { slots: [GLOBAL(1)] });
    await assert.rejects(t.store.claimRun(ids[1]!, "lebt", { slots: [GLOBAL(1)] }), SlotsFull, "its place is taken while its lease holds");
    assert.equal(await t.store.renewLease(ids[0]!, epoch, 1), true);
    await sleep(20);
    // Its lease ran out: it holds no place, the next run takes it
    await t.store.claimRun(ids[1]!, "lebt", { slots: [GLOBAL(1)] });
    await assert.rejects(t.store.claimRun(ids[0]!, "lebt", { takeover: true, expiredOnly: true, slots: [GLOBAL(1)] }), SlotsFull, "its takeover waits for a place");
    const [r1] = await t.store.runningScopes!();
    assert.equal(r1?.run_id, ids[1]);
  } finally {
    await t.cleanup();
  }
});

test("Grenzen über alle Prozesse: Läufe eines Prozesses, der endete, über max_parallel ihres Agenten hinaus, gehen einer nach dem anderen weiter", async () => {
  const t = await makeMongoTestStore();
  try {
    const ids = await queue(
      t.store,
      Array.from({ length: 3 }, (_, i) => ({ agent: "a", item: `i${i}` })),
    );
    // A process that ended had all three (max_parallel was lowered since); their leases still hold
    for (const id of ids) await t.store.claimRun(id, "tot");
    const agentSlot: ClaimSlot = { key: "agent:a", limit: 1, match: { agent: "a" } };
    // Found at the start of another process: their leases end, none holds a place against the others
    assert.deepEqual((await t.store.orphanedRuns(["lebt"])).map((r) => r.run_id), ids);
    const first = await t.store.claimRun(ids[0]!, "lebt", { takeover: true, slots: [agentSlot] });
    await assert.rejects(t.store.claimRun(ids[1]!, "lebt", { takeover: true, slots: [agentSlot] }), SlotsFull, "one at a time");
    await t.store.appendEvent(ids[0]!, first.epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null });
    await t.store.claimRun(ids[1]!, "lebt", { takeover: true, slots: [agentSlot] });
  } finally {
    await t.cleanup();
  }
});

test("Budget über alle Prozesse: acht Läufe aus zwei Prozessen gegen ein Tagesbudget von fünf, genau fünf", async () => {
  const t = await makeMongoTestStore();
  try {
    const other = await t.reopen();
    const ids = await queue(
      t.store,
      Array.from({ length: 8 }, (_, i) => ({ agent: "a", item: `i${i}` })),
    );
    const results = await Promise.allSettled(ids.map((id, i) => (i % 2 ? other : t.store).claimRun(id, `p-${i % 2}`, { budget: { agent: "a", maxRuns: 5 } })));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 5);
    assert.ok(results.every((r) => r.status === "fulfilled" || r.reason instanceof BudgetExhausted));
    assert.equal((await other.budgetDay("a")).runs, 5);
  } finally {
    await t.cleanup();
  }
});

/** Agents on a fake mailbox with one trigger each and `mails` mails, routed into queued runs */
async function routed(rt: Runtime, agents: string[], mails: number): Promise<void> {
  assert.ok((await rt.agentRegistry.saveSource({ name: "eingang", kind: "fake", params: { folder: "INBOX" } })).ok);
  for (const name of agents) {
    const res = await rt.agentRegistry.saveAgent({ name, description: "x", tools: ["notify.log"], triggers: [{ id: "t", source: "eingang", match: { unseen_only: false } }] });
    assert.ok(res.ok, JSON.stringify(res));
  }
  await rt.triggers.refresh();
  const box = rt.triggers.resolveMail("eingang") as FakeMailAdapter;
  for (let i = 0; i < mails; i++) {
    await box.seed({ id: `m-${i}`, folder: "INBOX", from: "l@example.de", to: ["e@example.de"], subject: `Mail ${i}`, date: "2026-12-08T08:00:00.000Z", bodyText: "Text", seen: false, attachments: [] });
  }
  await rt.triggers.pollAll(async (items) => {
    await rt.inbox.ingest(items);
  });
  const skills = new Map((await rt.agentRegistry.listSkills()).map((s) => [s.name, { name: s.name, version: s.version, body: s.body }]));
  await routeInbox({ store: rt.store, inbox: rt.inbox, log: () => {} } as never, await rt.agentRegistry.listAgents(), skills);
}

test("Worker-Pools zweier Prozesse: zusammen global höchstens 3, je Agent einer, je Item einer, und alle 20 Läufe kommen dran", () =>
  withServer(async (rt) => {
    await routed(rt, ["a1", "a2", "a3", "a4"], 5);
    assert.equal((await rt.store.queuedRuns(50)).length, 20);
    // The second process: a connection of its own to the same data
    const other = new MongoStateStore({ uri: await mongoTestUri(), dbName: (rt.store as MongoStateStore).connection().db.databaseName });
    let now = 0;
    let most = 0;
    const perAgent = new Map<string, number>();
    let worstAgent = 0;
    const perItem = new Map<string, number>();
    let worstItem = 0;
    const done: string[] = [];
    // A worker of process `owner` that takes the run with its places, as the runner does, and holds it a moment
    const work = async (store: StateStore, owner: string, run: RunRow, slots: readonly ClaimSlot[] | undefined): Promise<RunResult> => {
      const { epoch } = await store.claimRun(run.run_id, owner, slots ? { slots } : {});
      now++;
      most = Math.max(most, now);
      perAgent.set(run.agent, (perAgent.get(run.agent) ?? 0) + 1);
      worstAgent = Math.max(worstAgent, perAgent.get(run.agent)!);
      perItem.set(run.item_id, (perItem.get(run.item_id) ?? 0) + 1);
      worstItem = Math.max(worstItem, perItem.get(run.item_id)!);
      await sleep(40);
      now--;
      perAgent.set(run.agent, perAgent.get(run.agent)! - 1);
      perItem.set(run.item_id, perItem.get(run.item_id)! - 1);
      await store.appendEvent(run.run_id, epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null });
      done.push(run.run_id);
      return { status: "ok", events: [], runId: run.run_id };
    };
    const pool = (store: StateStore, owner: string) =>
      new Dispatcher({
        store,
        runner: {
          runQueued: (run, _job, _item, opts) => work(store, owner, run as RunRow, opts?.slots),
          resumeRun: (run, _job, _item, opts) => work(store, owner, run as RunRow, opts?.slots),
          abandon: async () => {},
          flushOutbox: async () => 0,
        },
        agentRegistry: rt.agentRegistry,
        inbox: rt.inbox,
        log: () => {},
        maxParallel: 3,
        // Each process wakes on its own timer here: the change of a run in the other one has no stream between them
        sweepMs: 50,
      });
    await other.init();
    const one = pool(rt.store, "eins");
    const two = pool(other, "zwei");
    try {
      one.start();
      two.start();
      for (let i = 0; i < 400 && done.length < 20; i++) await sleep(25);
      await Promise.all([one.idle(), two.idle()]);
    } finally {
      await one.stop();
      await two.stop();
      await other.close();
    }
    assert.equal(done.length, 20, "jeder Lauf kam dran");
    assert.ok(most <= 3, `höchstens drei zugleich über beide Prozesse (${most})`);
    assert.equal(worstAgent, 1, "nie zwei eines Agenten");
    assert.equal(worstItem, 1, "nie zwei zum selben Item");
  }));
