// The pool of workers: several runs at once within a
// global limit and one per agent; a run whose worker stops renewing its lease
// goes to another worker, and the old one writes nothing more; a send begins
// only with time left on the lease; eight workers against a daily budget of
// five runs start exactly five.

import { strict as assert } from "node:assert";
import test from "node:test";
import { makeMongoTestStore } from "../testing/store.js";
import { withServer } from "../testing/server.js";
import { BudgetExhausted, LeaseLost, RunTaken } from "../core/run-log.js";
import type { RunRow, StateStore } from "../core/store.js";
import type { Runtime } from "./runtime.js";
import { Dispatcher } from "./dispatcher.js";
import type { RunResult } from "../core/types.js";
import { routeInbox } from "./router.js";
import type { FakeMailAdapter } from "../tools/mail-fake.js";
import type { MailMessage } from "../core/types.js";

const BOX = "eingang";

function mail(id: string): MailMessage {
  return { id, folder: "INBOX", from: "lieferant@example.de", to: ["eingang@example.de"], subject: `Mail ${id}`, date: "2026-12-08T08:00:00.000Z", bodyText: "Text", seen: false, attachments: [] };
}

async function queue(store: StateStore, n: number, agent = "a"): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const runId = `r-${agent}-${i}`;
    await store.createRun({ runId, skill: `${agent}/t`, agent, trigger: "t", itemId: `item-${agent}-${i}`, mode: "agent", attempt: 1 });
    ids.push(runId);
  }
  return ids;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("Lease: ein Lauf, dessen Worker sie nicht verlängert, geht an einen anderen, und der alte schreibt nichts mehr", async () => {
  const t = await makeMongoTestStore();
  try {
    const [runId] = await queue(t.store, 1);
    const { epoch: first } = await t.store.claimRun(runId!, "worker-1");
    assert.deepEqual(await t.store.expiredRuns(10), [], "frisch genommen läuft die Lease");
    // The worker's last heartbeat grants a moment only, then it stops
    assert.equal(await t.store.renewLease(runId!, first, 50), true);
    await sleep(120);
    assert.deepEqual((await t.store.expiredRuns(10)).map((r) => r.run_id), [runId], "ohne Herzschlag läuft sie ab");
    const { epoch: second } = await t.store.claimRun(runId!, "worker-2", { takeover: true });
    assert.equal(second, first + 1);
    await assert.rejects(t.store.appendEvent(runId!, first, { type: "run.error", data: { message: "zu spät" } }), LeaseLost);
    assert.equal(await t.store.renewLease(runId!, first, 300), false, "der alte Worker verlängert nichts mehr");
    assert.equal(await t.store.renewLease(runId!, second, 300), true);
  } finally {
    await t.cleanup();
  }
});

test("Lease: ein Senden beginnt nur, wenn sie noch mindestens 30 s läuft", async () => {
  const t = await makeMongoTestStore({ leaseMs: 10_000 });
  try {
    const [runId] = await queue(t.store, 1);
    const { epoch } = await t.store.claimRun(runId!, "worker-1");
    const send = { callId: "c1", tool: "mail.forward", delivery: "at_most_once" as const, lock: "forward:item:x@example.de" };
    await assert.rejects(t.store.beginEffect(runId!, epoch, send, { minLeaseMs: 30_000 }), LeaseLost, "10 s reichen nicht");
    assert.deepEqual(await t.store.effectsOf(runId!), [], "nichts begonnen");
    assert.equal(await t.store.renewLease(runId!, epoch, 60_000), true);
    assert.deepEqual(await t.store.beginEffect(runId!, epoch, send, { minLeaseMs: 30_000 }), { begun: true });
  } finally {
    await t.cleanup();
  }
});

test("Budget: acht Worker gegen ein Tagesbudget von fünf Läufen nehmen genau fünf", async () => {
  const t = await makeMongoTestStore();
  try {
    const ids = await queue(t.store, 8);
    const results = await Promise.allSettled(ids.map((id, i) => t.store.claimRun(id, `worker-${i}`, { budget: { agent: "a", maxRuns: 5 } })));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 5);
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    assert.equal(refused.length, 3);
    assert.ok(refused.every((r) => r.reason instanceof BudgetExhausted), refused.map((r) => String(r.reason)).join("; "));
    assert.equal((await t.store.queuedRuns(20)).length, 3, "die übrigen warten weiter");
    assert.equal((await t.store.budgetDay("a")).runs, 5);
  } finally {
    await t.cleanup();
  }
});

/** Agents on the fake mailbox, each with one trigger, and `mails` mails in the box, routed into queued runs */
async function routed(rt: Runtime, agents: Array<Record<string, unknown> & { name: string }>, mails: number): Promise<void> {
  assert.ok((await rt.agentRegistry.saveSource({ name: BOX, kind: "fake", params: { folder: "INBOX" } })).ok);
  for (const a of agents) {
    const res = await rt.agentRegistry.saveAgent({ description: "x", tools: ["notify.log"], triggers: [{ id: "t", source: BOX, match: { unseen_only: false } }], ...a });
    assert.ok(res.ok, JSON.stringify(res));
  }
  await rt.triggers.refresh();
  const box = rt.triggers.resolveMail(BOX) as FakeMailAdapter;
  for (let i = 0; i < mails; i++) await box.seed(mail(`m-${String(i).padStart(2, "0")}`));
  await rt.triggers.pollAll(async (items) => {
    await rt.inbox.ingest(items);
  });
  const skills = new Map((await rt.agentRegistry.listSkills()).map((s) => [s.name, { name: s.name, version: s.version, body: s.body }]));
  await routeInbox({ store: rt.store, inbox: rt.inbox, log: () => {} } as never, await rt.agentRegistry.listAgents(), skills);
}

test("Worker-Pool: global höchstens 3, je Agent einer, je Item einer, und alle 20 Läufe kommen dran", () =>
  withServer(async (rt) => {
    await routed(rt, [{ name: "a1" }, { name: "a2" }, { name: "a3" }, { name: "a4" }], 5);
    assert.equal((await rt.store.queuedRuns(50)).length, 20);
    let now = 0;
    let most = 0;
    const perAgent = new Map<string, number>();
    let worstAgent = 0;
    const perItem = new Map<string, number>();
    let worstItem = 0;
    const done: string[] = [];
    // A worker that takes the run as the runner does and holds it a moment
    const work = async (run: RunRow): Promise<RunResult> => {
      const { epoch } = await rt.store.claimRun(run.run_id, "test");
      now++;
      most = Math.max(most, now);
      perAgent.set(run.agent, (perAgent.get(run.agent) ?? 0) + 1);
      worstAgent = Math.max(worstAgent, perAgent.get(run.agent)!);
      perItem.set(run.item_id, (perItem.get(run.item_id) ?? 0) + 1);
      worstItem = Math.max(worstItem, perItem.get(run.item_id)!);
      await sleep(30);
      now--;
      perAgent.set(run.agent, perAgent.get(run.agent)! - 1);
      perItem.set(run.item_id, perItem.get(run.item_id)! - 1);
      await rt.store.appendEvent(run.run_id, epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null });
      done.push(run.run_id);
      return { status: "ok", events: [], runId: run.run_id };
    };
    const dispatcher = new Dispatcher({
      store: rt.store,
      runner: { runQueued: (run) => work(run as RunRow), resumeRun: (run) => work(run as RunRow), abandon: async () => {}, flushOutbox: async () => 0 },
      agentRegistry: rt.agentRegistry,
      inbox: rt.inbox,
      log: () => {},
      maxParallel: 3,
    });
    dispatcher.start();
    await dispatcher.idle();
    await dispatcher.stop();
    assert.equal(done.length, 20, "jeder Lauf kam dran");
    assert.equal(most, 3, "drei zugleich, nie mehr");
    assert.equal(worstAgent, 1, "nie zwei eines Agenten");
    assert.equal(worstItem, 1, "nie zwei zum selben Item (jede Mail geht an alle vier Agenten)");
  }));

test("Worker-Pool: acht Plätze gegen ein Tagesbudget von fünf Läufen starten genau fünf", () =>
  withServer(async (rt) => {
    await routed(rt, [{ name: "knapp", budget: { max_runs_per_day: 5 }, policy: { max_parallel: 8 } }], 8);
    assert.equal((await rt.store.queuedRuns(50)).length, 8);
    const dispatcher = new Dispatcher({ store: rt.store, runner: rt.runner, agentRegistry: rt.agentRegistry, inbox: rt.inbox, log: () => {}, maxParallel: 8 });
    dispatcher.start();
    await dispatcher.idle();
    await dispatcher.stop();
    const runs = await rt.store.listRuns(50, { agent: "knapp" });
    assert.equal(runs.filter((r) => r.status !== "queued").length, 5, runs.map((r) => r.status).join(", "));
    assert.equal(runs.filter((r) => r.status === "queued").length, 3, "drei warten auf morgen");
    assert.equal((await rt.store.budgetDay("knapp")).runs, 5);
  }));

// ---------- Take-overs and stopping the pool ----------

test("Lease: eine Übernahme wegen abgelaufener Lease gilt nur, solange sie abgelaufen ist", async () => {
  const t = await makeMongoTestStore();
  try {
    const [runId] = await queue(t.store, 1);
    const { epoch } = await t.store.claimRun(runId!, "worker-1");
    await assert.rejects(t.store.claimRun(runId!, "worker-2", { takeover: true, expiredOnly: true }), RunTaken, "die Lease läuft noch");
    assert.equal(await t.store.renewLease(runId!, epoch, 30), true);
    await sleep(80);
    const taken = await t.store.claimRun(runId!, "worker-2", { takeover: true, expiredOnly: true });
    assert.equal(taken.epoch, epoch + 1);
  } finally {
    await t.cleanup();
  }
});

/** A runner for the pool that takes a run as the runner does and holds it a moment; it counts what runs at once */
function countingRunner(rt: Runtime) {
  const seen = { now: new Map<string, number>(), most: new Map<string, number>(), resumed: [] as string[], abandoned: [] as string[], started: [] as string[] };
  const work = async (run: RunRow, opts: { takeover?: boolean } = {}): Promise<RunResult> => {
    const { epoch } = await rt.store.claimRun(run.run_id, "test", opts.takeover ? { takeover: true } : {});
    seen.started.push(run.run_id);
    seen.now.set(run.agent, (seen.now.get(run.agent) ?? 0) + 1);
    seen.most.set(run.agent, Math.max(seen.most.get(run.agent) ?? 0, seen.now.get(run.agent)!));
    await sleep(40);
    seen.now.set(run.agent, seen.now.get(run.agent)! - 1);
    await rt.store.appendEvent(run.run_id, epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null });
    return { status: "ok", events: [], runId: run.run_id };
  };
  const runner = {
    runQueued: (run: Parameters<Runtime["runner"]["runQueued"]>[0]) => work(run as RunRow),
    resumeRun: (run: Parameters<Runtime["runner"]["resumeRun"]>[0]) => {
      seen.resumed.push(run.run_id);
      return work(run as RunRow, { takeover: true });
    },
    abandon: async (runId: string) => {
      seen.abandoned.push(runId);
    },
    flushOutbox: async () => 0,
  };
  return { runner, seen };
}

test("Worker-Pool: stop() wartet auf eine Runde, die gerade läuft, und danach startet nichts mehr", () =>
  withServer(async (rt) => {
    await routed(rt, [{ name: "a1" }], 1);
    // The look at the queue takes a moment: stop() comes while the round waits for it
    const slow = new Proxy(rt.store, {
      get(target, prop, receiver) {
        if (prop === "queuedRuns") return async (...args: unknown[]) => (await sleep(250), (target.queuedRuns as (...a: unknown[]) => Promise<RunRow[]>)(...args));
        const v = Reflect.get(target, prop, receiver) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const { runner, seen } = countingRunner(rt);
    const dispatcher = new Dispatcher({ store: slow, runner, agentRegistry: rt.agentRegistry, inbox: rt.inbox, log: () => {}, maxParallel: 2 });
    dispatcher.start();
    await sleep(30);
    await dispatcher.stop();
    await sleep(400);
    assert.deepEqual(seen.started, [], "kein Lauf nach dem Anhalten");
    assert.equal((await rt.store.queuedRuns(10)).length, 1, "er wartet weiter");
  }));

test("Worker-Pool: übernommene Läufe halten max_parallel ihres Agenten ein, und einer eines ausgeschalteten Triggers geht weiter", () =>
  withServer(async (rt) => {
    await routed(rt, [{ name: "a1" }], 3);
    const runs = await rt.store.queuedRuns(10);
    // A process that ended had them all
    for (const r of runs) await rt.store.claimRun(r.run_id, "ended-process");
    // Since then the trigger was switched off: the runs that began go on anyway
    const record = await rt.agentRegistry.getAgent("a1");
    const saved = await rt.agentRegistry.saveAgent({ ...record!.spec, triggers: record!.spec.triggers.map((t) => ({ ...t, enabled: false })) });
    assert.ok(saved.ok, JSON.stringify(saved));
    const { runner, seen } = countingRunner(rt);
    const dispatcher = new Dispatcher({ store: rt.store, runner, agentRegistry: rt.agentRegistry, inbox: rt.inbox, log: () => {}, maxParallel: 3 });
    dispatcher.adopt(await rt.store.orphanedRuns("test"));
    dispatcher.start();
    await dispatcher.idle();
    await dispatcher.stop();
    assert.deepEqual([...seen.resumed].sort(), runs.map((r) => r.run_id).sort(), "alle fortgesetzt");
    assert.deepEqual(seen.abandoned, [], "keiner aufgegeben");
    assert.equal(seen.most.get("a1"), 1, "nie zwei des Agenten zugleich");
  }));
