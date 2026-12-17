// Inbox, router and queue: every item is stored once before
// anything happens to it, the router queues one run per item and agent, and
// neither collecting twice nor a crash between the steps makes a run twice or
// loses an item. Paused agents get their runs too; they wait.

import { strict as assert } from "node:assert";
import test from "node:test";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { TOKEN, withServer } from "../testing/server.js";
import type { Runtime } from "./runtime.js";
import { runTriggersOnce, type TriggerRunSummary } from "./loop.js";
import { dispatchQueued, routeInbox, type DispatchDeps } from "./router.js";
import type { Runner } from "./runner.js";
import type { FakeMailAdapter } from "../tools/mail-fake.js";
import type { MailMessage } from "../core/types.js";
import { mailToItem } from "../triggers/types.js";

const BOX = "eingang";

function mail(id: string, subject: string): MailMessage {
  return { id, folder: "INBOX", from: "lieferant@example.de", to: ["postfach@example.de"], subject, date: "2026-12-08T08:00:00.000Z", bodyText: "Text", seen: false, attachments: [] };
}

function pass(rt: Runtime): Promise<TriggerRunSummary> {
  return runTriggersOnce({ triggers: rt.triggers, store: rt.store, agentRegistry: rt.agentRegistry, runner: rt.runner, inbox: rt.inbox, log: () => {} });
}

/** A mailbox source and agents that log every mail on it */
async function setup(rt: Runtime, agents: string[], extra: Record<string, unknown> = {}): Promise<FakeMailAdapter> {
  assert.ok((await rt.agentRegistry.saveSource({ name: BOX, kind: "fake" })).ok);
  for (const name of agents) {
    const res = await rt.agentRegistry.saveAgent({ name, description: "x", tools: ["notify.log"], ...extra, triggers: [{ id: "t", source: BOX, match: { unseen_only: false } }] });
    assert.ok(res.ok, JSON.stringify(res));
  }
  await rt.triggers.refresh();
  return rt.triggers.resolveMail(BOX) as FakeMailAdapter;
}

test("Inbox: zweimal einsammeln ergibt je Item und Agent genau einen Lauf", () =>
  withServer(async (rt) => {
    const box = await setup(rt, ["agent-a", "agent-b"]);
    await box.seed(mail("m-1", "Rechnung 1"));
    const first = await pass(rt);
    assert.equal(first.queued, 2);
    assert.equal(first.runs, 2);
    // The mail stays in the mailbox (notify.log moves nothing): above the mark there is nothing, and
    // collected again it would be routed never again
    const second = await pass(rt);
    assert.deepEqual([second.items, second.queued, second.runs], [0, 0, 0]);
    const runs = await rt.store.listRuns(10);
    assert.deepEqual(runs.map((r) => r.agent).sort(), ["agent-a", "agent-b"]);
    assert.ok(runs.every((r) => r.attempt === 1 && r.status === "succeeded"));
    assert.deepEqual(await rt.inbox.counts(), { total: 1, unrouted: 0 });
  }));

test("Inbox: ein Absturz zwischen Einsammeln und Routing verliert nichts und doppelt nichts", () =>
  withServer(async (rt) => {
    await setup(rt, ["agent-a"]);
    // Collected and stored, then the process ended before the router ran
    const item = mailToItem(BOX, "INBOX", mail("m-1", "Rechnung 1"));
    assert.deepEqual(await rt.inbox.ingest([item]), [item.id]);
    assert.deepEqual(await rt.inbox.ingest([item]), [], "dasselbe Item nur einmal");
    // The router made the run, then the process ended before the item was marked
    const record = await rt.agentRegistry.getAgent("agent-a");
    assert.ok(record);
    await rt.store.createRun({ runId: "0195-crash-1", skill: "agent-a/t", agent: "agent-a", trigger: "t", itemId: item.id, mode: "agent", attempt: 1 });
    // After the restart: the item is routed once more, the run exists already
    const queued = await routeInbox({ inbox: rt.inbox, store: rt.store, log: () => {} }, await rt.agentRegistry.listAgents(), new Map());
    assert.equal(queued, 0, "kein zweiter Lauf");
    assert.deepEqual(await rt.inbox.counts(), { total: 1, unrouted: 0 });
    const done = await pass(rt);
    assert.equal(done.runs, 1, "der eine Lauf wird abgearbeitet");
    assert.deepEqual((await rt.store.listRuns(10)).map((r) => [r.run_id, r.status]), [["0195-crash-1", "succeeded"]]);
  }));

test("Inbox: eine manuelle Warteschlange gibt ihre Einträge erst frei, wenn sie in der Inbox sind", () =>
  withServer(async (rt) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "hand", kind: "manual" })).ok);
    assert.ok((await rt.agentRegistry.saveAgent({ name: "agent-a", description: "x", tools: ["notify.log"], triggers: [{ id: "t", source: "hand", match: { unseen_only: false } }] })).ok);
    await rt.triggers.refresh();
    await rt.triggers.enqueueManual("hand", { text: "eins", agent: "agent-a" });
    // The inbox refuses the write: the entry must stay queued
    const failing = await rt.triggers.pollAll(async () => {
      throw new Error("Datenbank weg");
    });
    assert.equal(failing.errors.length, 1);
    const { db } = (rt.store as unknown as { connection(): { db: import("mongodb").Db } }).connection();
    assert.equal(await db.collection("manual_items").countDocuments({}), 1, "der Eintrag wartet weiter");
    const ok = await pass(rt);
    assert.equal(ok.runs, 1);
    assert.equal(await db.collection("manual_items").countDocuments({}), 0);
  }));

test("Warteschlange: ein pausierter Agent bekommt seinen Lauf, der wartet und zählt nicht zum Tagesbudget", () =>
  withServer(async (rt) => {
    const box = await setup(rt, ["agent-a"], { budget: { max_runs_per_day: 1 } });
    const record = await rt.agentRegistry.getAgent("agent-a");
    assert.ok(record);
    assert.ok((await rt.agentRegistry.saveAgent({ ...record.spec, paused_reason: "Urlaub" })).ok);
    await box.seed(mail("m-1", "Rechnung 1"));
    await box.seed(mail("m-2", "Rechnung 2"));
    const paused = await pass(rt);
    assert.deepEqual([paused.queued, paused.runs, paused.waiting], [2, 0, 2]);
    assert.deepEqual(await rt.store.agentUsageToday("agent-a"), { runs: 0, tokens: 0 }, "wartende Läufe kosten nichts");

    // Back from the break: the budget allows one run today, the other keeps waiting
    const now = await rt.agentRegistry.getAgent("agent-a");
    assert.ok(now);
    const { paused_reason: _p, ...active } = now.spec;
    assert.ok((await rt.agentRegistry.saveAgent(active)).ok);
    const resumed = await pass(rt);
    assert.deepEqual([resumed.runs, resumed.waiting], [1, 1]);
    const states = (await rt.store.listRuns(10)).map((r) => r.status).sort();
    assert.deepEqual(states, ["queued", "succeeded"]);
  }));

test("Warteschlange: ein gelöschter Agent oder Trigger bricht seine wartenden Läufe ab", () =>
  withServer(async (rt) => {
    const box = await setup(rt, ["agent-a"]);
    const record = await rt.agentRegistry.getAgent("agent-a");
    assert.ok(record);
    assert.ok((await rt.agentRegistry.saveAgent({ ...record.spec, paused_reason: "kurz" })).ok);
    await box.seed(mail("m-1", "Rechnung 1"));
    assert.equal((await pass(rt)).waiting, 1);
    await rt.agentRegistry.archiveAgent("agent-a");
    const after = await pass(rt);
    assert.equal(after.waiting, 0);
    const [run] = await rt.store.listRuns(10);
    assert.deepEqual([run?.status, run?.detail], ["cancelled", 'Den Agenten "agent-a" gibt es nicht mehr']);
  }));

// ---------- Restarts, two dispatchers and the limits of a pass ----------

/** Items into the inbox and routed, but not worked yet */
async function collectAndRoute(rt: Runtime): Promise<number> {
  await rt.triggers.pollAll(async (items) => {
    await rt.inbox.ingest(items);
  });
  return routeInbox({ inbox: rt.inbox, store: rt.store, log: () => {} }, await rt.agentRegistry.listAgents(), new Map());
}

/** Waits until `check` holds: the operations queue a pass of the scheduler, which runs on its own */
async function until(check: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`nicht eingetreten: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function dispatchDeps(rt: Runtime, runner: Runner = rt.runner): DispatchDeps {
  return { inbox: rt.inbox, store: rt.store, log: () => {}, runner, agent: (name) => rt.agentRegistry.getAgent(name) };
}

test("Neustart: wartende Läufe bleiben in der Warteschlange und laufen, sobald ihr Agent darf", () =>
  withServer(async (rt) => {
    const box = await setup(rt, ["agent-a"], { paused_reason: "Urlaub" });
    await box.seed(mail("m-1", "Rechnung 1"));
    const first = await pass(rt);
    assert.deepEqual([first.queued, first.runs, first.waiting], [1, 0, 1]);
    // The daemon starts anew: it takes over what a worker had (nothing here), the queue stays
    assert.deepEqual(await rt.store.orphanedRuns("neu"), []);
    const [queued] = await rt.store.queuedRuns(10);
    assert.ok(queued, "der Lauf wartet noch");
    // Resumed: the next pass works it
    const record = await rt.agentRegistry.getAgent("agent-a");
    assert.ok(record);
    const { paused_reason: _paused, ...spec } = record.spec;
    assert.ok((await rt.agentRegistry.saveAgent(spec)).ok);
    const second = await pass(rt);
    assert.equal(second.runs, 1);
    assert.equal((await rt.store.getRun(queued.run_id))?.status, "succeeded");
  }));

test("Zwei Dispatcher zugleich auf derselben Warteschlange: jeder Lauf läuft genau einmal, keiner wird übernommen", () =>
  withServer(async (rt) => {
    const box = await setup(rt, ["agent-a"]);
    for (let i = 1; i <= 6; i++) await box.seed(mail(`m-${i}`, `Rechnung ${i}`));
    assert.equal(await collectAndRoute(rt), 6);
    const agents = await rt.agentRegistry.listAgents();
    const [a, b] = await Promise.all([dispatchQueued(dispatchDeps(rt), agents, new Map()), dispatchQueued(dispatchDeps(rt), agents, new Map())]);
    assert.equal(a.runs + b.runs, 6, "jeder Lauf einmal");
    for (const run of await rt.store.listRuns(10)) {
      assert.equal(run.status, "succeeded");
      const taken = (await rt.store.eventsByRun(run.run_id)).filter((e) => (e.data as { to?: string } | null)?.to === "running");
      assert.equal(taken.length, 1, `${run.run_id}: genau ein Worker hat ihn genommen`);
    }
  }));

test("Ein Lauf, der bricht, hält die anderen nicht auf und bleibt für den nächsten Durchlauf stehen", () =>
  withServer(async (rt) => {
    const box = await setup(rt, ["agent-a"]);
    for (let i = 1; i <= 3; i++) await box.seed(mail(`m-${i}`, `Rechnung ${i}`));
    assert.equal(await collectAndRoute(rt), 3);
    const [broken] = await rt.store.queuedRuns(1);
    assert.ok(broken);
    // A runner that breaks on one run before it takes it (the database for a moment)
    const flaky = {
      runQueued: (run: { run_id: string }, job: unknown, item: unknown) =>
        run.run_id === broken.run_id ? Promise.reject(new Error("Datenbank kurz weg")) : rt.runner.runQueued(run as never, job as never, item as never),
    } as unknown as Runner;
    const lines: string[] = [];
    const done = await dispatchQueued({ ...dispatchDeps(rt, flaky), log: (l) => lines.push(l) }, await rt.agentRegistry.listAgents(), new Map());
    assert.equal(done.runs, 2, "die anderen beiden laufen");
    assert.ok(lines.some((l) => l.includes("Datenbank kurz weg")));
    assert.equal((await rt.store.getRun(broken.run_id))?.status, "queued", "er wartet auf den nächsten Durchlauf");
    assert.equal((await pass(rt)).runs, 1);
  }));

test("Ein Durchlauf arbeitet höchstens seine Grenze ab und sagt, dass mehr wartet", () =>
  withServer(async (rt) => {
    const box = await setup(rt, ["agent-a"]);
    for (let i = 1; i <= 5; i++) await box.seed(mail(`m-${i}`, `Rechnung ${i}`));
    assert.equal(await collectAndRoute(rt), 5);
    const agents = await rt.agentRegistry.listAgents();
    const first = await dispatchQueued(dispatchDeps(rt), agents, new Map(), 3);
    assert.deepEqual([first.runs, first.more], [3, true]);
    const second = await dispatchQueued(dispatchDeps(rt), agents, new Map(), 3);
    assert.deepEqual([second.runs, second.more], [2, false]);
    // A stopping daemon ends the pass before the next run
    await box.seed(mail("m-6", "Rechnung 6"));
    assert.equal(await collectAndRoute(rt), 1);
    const stopping = await dispatchQueued({ ...dispatchDeps(rt), shouldStop: () => true }, agents, new Map());
    assert.deepEqual([stopping.runs, stopping.more], [0, true]);
  }));

test("Fast Path: ein Empfänger, der während des Durchlaufs wegfällt, bekommt nichts mehr", () =>
  withServer(async (rt) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: BOX, kind: "fake" })).ok);
    const agent = (to: string) => ({
      name: "weiterleiter",
      description: "x",
      tools: ["mail.forward", "mail.mark_seen", "notify.log"],
      policy: { forward_recipients: [to] },
      triggers: [{ id: "t", source: BOX, match: { unseen_only: false }, fast_path: { action: "forward", params: { to } } }],
    });
    assert.ok((await rt.agentRegistry.saveAgent(agent("alt@example.de"))).ok);
    await rt.triggers.refresh();
    const box = rt.triggers.resolveMail(BOX) as FakeMailAdapter;
    await box.seed(mail("m-1", "Rechnung 1"));
    await box.seed(mail("m-2", "Rechnung 2"));
    assert.equal(await collectAndRoute(rt), 2);
    // The pass read the agents before the change; the recipient is replaced while it goes on
    const stale = await rt.agentRegistry.listAgents();
    assert.ok((await rt.agentRegistry.saveAgent(agent("neu@example.de"))).ok);
    const done = await dispatchQueued(dispatchDeps(rt), stale, new Map());
    assert.equal(done.runs, 2);
    const root = join(rt.config.dataDir, "mailbox", BOX);
    assert.equal(existsSync(join(root, "_sent_alt")), false, "an die entzogene Adresse geht nichts");
    assert.equal(existsSync(join(root, "_sent_neu")), true, "der Lauf nimmt den Agenten, wie er jetzt ist");
  }));

test("runs.retry: ein gescheiterter Lauf läuft als nächster Versuch, der erste bleibt; Grenzen werden genannt", () =>
  withServer(async (rt, app) => {
    const box = await setup(rt, ["agent-a"]);
    await box.seed(mail("m-1", "Rechnung 1"));
    assert.equal(await collectAndRoute(rt), 1);
    const [queued] = await rt.store.queuedRuns(1);
    assert.ok(queued);
    // The run fails (the model connection broke, say)
    const { epoch } = await rt.store.claimRun(queued.run_id, "test");
    await rt.store.appendEvent(queued.run_id, epoch, { type: "run.status", data: {}, status: "failed", outcome: null, processed: { item_id: queued.item_id, agent: "agent-a", status: "error" } });
    const post = (id: string) => app.inject({ method: "POST", url: `/api/runs/${id}/retry`, headers: { authorization: `Bearer ${TOKEN}` }, payload: {} });
    const res = await post(queued.run_id);
    assert.equal(res.statusCode, 200, res.body);
    const retry = res.json<{ run: { run_id: string; attempt: number; status: string } }>().run;
    assert.deepEqual([retry.attempt, retry.status], [2, "queued"]);
    // runs.retry queued a pass of the scheduler: it works the new try
    await until(async () => (await rt.store.getRun(retry.run_id))?.status === "succeeded", "der neue Versuch läuft durch");
    assert.equal((await rt.store.getRun(queued.run_id))?.status, "failed", "der erste bleibt, wie er war");
    // Only the latest try, only what did not end well, only while the item is there
    assert.equal(res.statusCode, 200);
    assert.equal((await post(queued.run_id)).json<{ code: string }>().code, "retry_exists");
    assert.equal((await post(retry.run_id)).json<{ code: string }>().code, "not_retryable");
    assert.equal((await post("gibt-es-nicht")).statusCode, 404);
    await rt.store.createRun({ runId: "ohne-item", skill: "agent-a/t", agent: "agent-a", trigger: "t", itemId: "weg", mode: "agent", attempt: 1 });
    await rt.store.appendEvent("ohne-item", 0, { type: "run.status", data: {}, status: "cancelled", outcome: null });
    const gone = await post("ohne-item");
    assert.deepEqual([gone.statusCode, gone.json<{ code: string }>().code], [409, "item_gone"]);
  }));

test("sources.backfill bietet Items, die schon in der Inbox liegen, den Agenten an, die sie nicht hatten", () =>
  withServer(async (rt, app) => {
    const box = await setup(rt, ["agent-a"]);
    await box.seed(mail("m-1", "Rechnung 1"));
    assert.equal((await pass(rt)).runs, 1);
    // An agent that came later: the mail was routed before it existed
    assert.ok((await rt.agentRegistry.saveAgent({ name: "agent-b", description: "x", tools: ["notify.log"], triggers: [{ id: "t", source: BOX, match: { unseen_only: false } }] })).ok);
    assert.equal((await pass(rt)).runs, 0, "von allein bekommt es nichts");
    const res = await app.inject({
      method: "POST",
      url: `/api/sources/${BOX}/backfill`,
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: { since: "2026-01-01T00:00:00Z" },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json<{ runs: number }>().runs, 1, "nur agent-b bekommt einen Lauf, agent-a hatte das Item");
    // The backfill queued a pass of the scheduler: it works the run
    await until(async () => (await rt.store.listRuns(10)).every((r) => r.status === "succeeded"), "der Lauf von agent-b ist fertig");
    assert.deepEqual((await rt.store.listRuns(10)).map((r) => r.agent).sort(), ["agent-a", "agent-b"]);
  }));


test("Inbox: ein Item geht nur an Agenten der Gruppe seiner Quelle, auch wenn eine Quelle die Gruppe gewechselt hat", () =>
  withServer(async (rt) => {
    const box = await setup(rt, ["agent-a", "agent-b"]);
    assert.ok(rt.groups);
    await rt.groups.create("nord", "Nord", "test");
    // Moved past the checks of groups.move, as a race or old data could leave it
    await rt.groups.move("sources", BOX, "nord");
    await rt.groups.move("agents", "agent-b", "nord");
    await box.seed(mail("m-1", "Rechnung 1"));
    const first = await pass(rt);
    assert.equal(first.queued, 1);
    assert.deepEqual((await rt.store.listRuns(10)).map((r) => r.agent), ["agent-b"], "only the agent of the source's group");
  }));
