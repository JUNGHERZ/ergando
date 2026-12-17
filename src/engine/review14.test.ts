// Regression tests for the queue, approvals and the outbox. A run back in the
// queue after a decision does not stop the pool when it has to be cancelled, a
// denied call never runs after a crash, an approval covers the step it was
// asked for, a stale look at the queue takes over no running run, an approved
// run goes on past the day's run budget, a cancel request wins over a new wait
// for an approval, only runs whose lease ran out are taken over, a link is
// released when its decision failed, and the outbox tries an unsent mail again.

import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runner, type RunnerDeps } from "./runner.js";
import { jobFromAgent, type Job } from "./jobs.js";
import { Dispatcher } from "./dispatcher.js";
import { routeInbox } from "./router.js";
import type { Runtime } from "./runtime.js";
import type { ModelCallOptions, ModelTurn } from "../model/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerMailTools } from "../tools/mail.js";
import { registerStorageTools } from "../tools/storage.js";
import { registerNotifyTools } from "../tools/notify.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { oneLine } from "../tools/notify-mail.js";
import { makeTestRegistry } from "../testing/registry.js";
import { withServer } from "../testing/server.js";
import { DEMO } from "../scripts/seed-demo-mailbox.js";
import { OUTBOX_RETRY_MS, RunCancelled, RunTaken, type NewEvent } from "../core/run-log.js";
import type { StateStore } from "../core/store.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { MailMessage } from "../core/types.js";
import type { IncomingItem } from "../triggers/types.js";

function demoMail(id: string): MailMessage {
  const m = DEMO.find((d) => d.id === id);
  if (!m) throw new Error(`Demo-Mail ${id} fehlt`);
  return structuredClone(m);
}

const BUCHHALTUNG = {
  name: "buchhaltung",
  description: "Rechnungen",
  tools: ["storage.save_attachments", "mail.forward", "mail.move", "notify.escalate"],
  policy: { forward_recipients: ["buchhaltung@example.de", "chef@example.de"], allowed_paths: ["rechnungen"], approval: ["mail.forward"] },
  triggers: [{ id: "rechnungen", source: "demo-postfach", match: { from_contains: ["@papeterie-mueller.example"] }, task: "Weiterleiten." }],
};

const toolTurn = (id: string, tool: string, args: Record<string, unknown>): ModelTurn => ({
  stopReason: "tool_use",
  text: "",
  toolCalls: [{ id, name: tool, args }],
  content: [{ type: "tool_use", id, name: tool.replace(/\./g, "__"), input: args }],
  usage: { in: 10, out: 5 },
});
const endTurn = (text: string): ModelTurn => ({ stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 10, out: 5 } });

/** The store as a process sees it that ends when it is about to write an event of type `at` */
function endingAt(store: StateStore, at: NewEvent["type"]): StateStore {
  let ended = false;
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "appendEvent") {
        return async (runId: string, epoch: number, ev: NewEvent) => {
          if (ended || ev.type === at) {
            ended = true;
            throw new Error("der Prozess endet");
          }
          return target.appendEvent(runId, epoch, ev);
        };
      }
      if (ended && (prop === "renewLease" || prop === "bookTokens")) return async () => false;
      const v = Reflect.get(target, prop, receiver) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

/** Runners on one test store with a scripted model */
async function env(model?: (o: ModelCallOptions) => Promise<ModelTurn>) {
  const dir = mkdtempSync(join(tmpdir(), "ergando-r14-"));
  const reg = await makeTestRegistry();
  const mail = new FakeMailAdapter(join(dir, "mailbox"));
  const tools = new ToolRegistry();
  registerMailTools(tools);
  registerStorageTools(tools, join(dir, "ablage"));
  registerNotifyTools(tools);
  const deps: RunnerDeps = { mail, store: reg.store, ablageRoot: join(dir, "ablage"), model: "test-model", log: () => {}, ...(model ? { callModel: model } : {}) };
  return {
    dir,
    store: reg.store,
    mail,
    deps,
    runner: (over: Partial<RunnerDeps> = {}) => new Runner({ ...deps, ...over }, tools),
    sent: (local: string) => existsSync(join(dir, "mailbox", `_sent_${local}`)),
    cleanup: async () => {
      await reg.cleanup();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function itemOf(j: Job, msg: MailMessage): IncomingItem {
  return {
    source: j.effective.source,
    kind: "email",
    id: msg.id,
    mailId: msg.id,
    folder: msg.folder,
    payload: { from: msg.from, to: msg.to, subject: msg.subject, date: msg.date, bodyText: msg.bodyText, seen: msg.seen, attachments: msg.attachments, meta: {} },
  };
}

test("ein abgelehnter Aufruf läuft auch nach einem Absturz zwischen Aufruf und Ergebnis nie", async () => {
  const answers = [toolTurn("tu_1", "mail.forward", { to: "buchhaltung@example.de" }), endTurn("Verstanden.")];
  let calls = 0;
  const e = await env(async () => answers[calls++]!);
  try {
    const job = jobFromAgent(BUCHHALTUNG);
    const msg = demoMail("m-001");
    await e.mail.seed(msg);
    const first = await e.runner().processMail(job, msg);
    assert.equal(first.status, "waiting");
    await e.store.decideApproval(first.runId!, { decision: "denied", by: "Test", channel: "rest" });
    const queued = (await e.store.queuedRuns(5))[0]!;
    // The worker writes the denied call and ends before its result
    const crashed = await e.runner({ store: endingAt(e.store, "tool.result") }).runQueued(queued, job, itemOf(job, msg));
    assert.equal(crashed.status, "error");
    assert.equal((await e.store.getRun(first.runId!))?.status, "running");
    // The next worker resumes it: the call stays denied
    const resumed = await e.runner().resumeRun({ run_id: first.runId!, agent_version: queued.agent_version }, job, itemOf(job, msg));
    assert.equal(resumed.status, "ok");
    assert.equal(e.sent("buchhaltung"), false, "die abgelehnte Weiterleitung ging nicht hinaus");
    const results = (await e.store.eventsByRun(first.runId!)).filter((ev) => ev.type === "tool.result").map((ev) => ev.data as { denied?: boolean });
    assert.deepEqual(results.map((r) => r.denied), [true]);
  } finally {
    await e.cleanup();
  }
});

test("eine Freigabe im Fast Path deckt den Schritt, mit dem der Lauf begann, nicht einen geänderten", async () => {
  const e = await env();
  try {
    const fast = (to: string) => ({ ...BUCHHALTUNG, triggers: [{ ...BUCHHALTUNG.triggers[0]!, fast_path: { action: "forward", params: { to, then_mark_seen: false } } }] });
    const job = jobFromAgent(fast("buchhaltung@example.de"));
    const msg = demoMail("m-001");
    await e.mail.seed(msg);
    const first = await e.runner().processMail(job, msg);
    assert.equal(first.status, "waiting");
    // While it waits, the trigger forwards to someone else; then a human approves
    await e.store.decideApproval(first.runId!, { decision: "approved", by: "Test", channel: "rest" });
    const queued = (await e.store.queuedRuns(5))[0]!;
    const res = await e.runner().runQueued(queued, jobFromAgent(fast("chef@example.de")), itemOf(job, msg));
    assert.equal(res.status, "ok");
    assert.equal(e.sent("buchhaltung"), true, "freigegeben war die Weiterleitung an buchhaltung@");
    assert.equal(e.sent("chef"), false, "an chef@ hat niemand freigegeben");
  } finally {
    await e.cleanup();
  }
});

test("ein Lauf von vor 0.3.17 ohne eingefrorenen Fast Path führt einen geänderten Schritt nicht aus, ein Mensch sieht hin", async () => {
  const e = await env();
  try {
    const job = jobFromAgent({ ...BUCHHALTUNG, triggers: [{ ...BUCHHALTUNG.triggers[0]!, fast_path: { action: "forward", params: { to: "chef@example.de", then_mark_seen: false } } }] });
    const msg = demoMail("m-001");
    await e.mail.seed(msg);
    // As 0.3.15 left it: a snapshot without the fast path, waiting for the forward to buchhaltung@, approved
    await e.store.createRun({ runId: "r-alt", skill: job.label, agent: job.agent, trigger: job.trigger, itemId: msg.id, mode: "fast_path" });
    const { epoch } = await e.store.claimRun("r-alt", "alt");
    await e.store.appendEvent("r-alt", epoch, {
      type: "run.snapshot",
      data: { agent: job.agent, agent_version: 1, trigger: job.trigger, mode: "fast_path", tools: BUCHHALTUNG.tools, policy: { forward_recipients: BUCHHALTUNG.policy.forward_recipients, allowed_paths: ["rechnungen"], max_turns: 8, approval: ["mail.forward"] } },
      summary: { mode: "fast_path" },
    });
    await e.store.appendEvent("r-alt", epoch, {
      type: "approval.requested",
      data: { call_id: "fp-1", tool: "mail.forward", args: { to: "buchhaltung@example.de" }, origin: "fast_path" },
      status: "waiting_approval",
      current: { step: "approval", tool: "mail.forward", call: "fp-1", since: new Date().toISOString() },
    });
    await e.store.decideApproval("r-alt", { decision: "approved", by: "Test", channel: "rest" });
    const queued = (await e.store.queuedRuns(5))[0]!;
    const res = await e.runner().runQueued(queued, job, itemOf(job, msg));
    assert.equal(res.status, "escalated");
    assert.equal(e.sent("chef"), false);
    assert.equal(e.sent("buchhaltung"), false);
    const run = await e.store.getRun("r-alt");
    assert.equal(run?.outcome, "escalated");
  } finally {
    await e.cleanup();
  }
});

test("ein veralteter Blick in die Warteschlange übernimmt keinen Lauf, den schon ein anderer Worker hat", async () => {
  const e = await env(async () => toolTurn("tu_1", "mail.forward", { to: "buchhaltung@example.de" }));
  try {
    const job = jobFromAgent(BUCHHALTUNG);
    const msg = demoMail("m-001");
    await e.mail.seed(msg);
    const first = await e.runner().processMail(job, msg);
    await e.store.decideApproval(first.runId!, { decision: "approved", by: "Test", channel: "rest" });
    const stale = (await e.store.queuedRuns(5))[0]!;
    // Another worker took it meanwhile
    await e.store.claimRun(first.runId!, "der-andere");
    await assert.rejects(e.runner().runQueued(stale, job, itemOf(job, msg)), RunTaken);
    assert.equal(e.sent("buchhaltung"), false);
  } finally {
    await e.cleanup();
  }
});

test("wer abbrechen soll, beginnt kein Warten auf eine Freigabe; das Ende schreibt der Worker", async () => {
  const e = await env();
  try {
    await e.store.createRun({ runId: "r-c", skill: "a/t", agent: "a", trigger: "t", itemId: "i-c", mode: "agent" });
    const { epoch } = await e.store.claimRun("r-c", "test");
    assert.deepEqual(await e.store.requestCancel("r-c", { by: "Test" }), { status: "running", outcome: null, now: false });
    await assert.rejects(
      e.store.appendEvent("r-c", epoch, { type: "approval.requested", data: { call_id: "c1", tool: "mail.forward", args: {}, origin: "model" }, status: "waiting_approval" }),
      RunCancelled,
    );
    assert.equal((await e.store.getRun("r-c"))?.status, "running", "nichts geschrieben");
  } finally {
    await e.cleanup();
  }
});

test("übernommen wird nur ein Lauf, dessen Lease abgelaufen ist; einer ohne Lease (vor 0.3.10) gilt als abgelaufen", async () => {
  const e = await env();
  try {
    await e.store.createRun({ runId: "r-l", skill: "a/t", agent: "a", trigger: "t", itemId: "i-l", mode: "agent" });
    await e.store.claimRun("r-l", "cli");
    await assert.rejects(e.store.claimRun("r-l", "daemon", { takeover: true, expiredOnly: true }), RunTaken, "die CLI arbeitet noch daran");
    assert.deepEqual((await e.store.expiredRuns(5)).map((r) => r.run_id), []);
    const { db } = (e.store as MongoStateStore).connection();
    await db.collection("runs").updateOne({ run_id: "r-l" }, { $unset: { lease_until: "" } });
    assert.deepEqual((await e.store.expiredRuns(5)).map((r) => r.run_id), ["r-l"]);
    const taken = await e.store.claimRun("r-l", "daemon", { takeover: true, expiredOnly: true });
    assert.equal(taken.resumes, 1);
  } finally {
    await e.cleanup();
  }
});

test("ein Link geht nach einem gescheiterten Entscheiden wieder; der Ausgang versucht eine nicht gesendete Mail erneut", async () => {
  const e = await env();
  try {
    await e.store.createRun({ runId: "r-m", skill: "a/t", agent: "a", trigger: "t", itemId: "i-m", mode: "agent" });
    const { epoch } = await e.store.claimRun("r-m", "test");
    await e.store.appendEvent("r-m", epoch, {
      type: "approval.requested",
      data: { call_id: "c1", tool: "mail.forward", args: { to: "x@example.de" }, origin: "model" },
      status: "waiting_approval",
      current: { step: "approval", tool: "mail.forward", call: "c1", since: new Date().toISOString() },
      approvalMail: { callId: "c1", to: ["chef@example.de"], context: { agent: "a", skill: "a/t", subject: "Rechnung", tool: "mail.forward", args: { to: "x@example.de" } } },
    });
    // Only the kinds this process can send
    assert.deepEqual(await e.store.claimOutbox("p", 10, ["escalation_mail"]), []);
    let [row] = await e.store.claimOutbox("p", 10, ["approval_mail"]);
    assert.ok(row && row.kind === "approval_mail");
    const token = row.info.approve;
    // Not handed over: back to the queue, with its next try still to come
    assert.equal(await e.store.finishOutbox(row.id, "failed", "Verbindung abgelehnt", { retry: true }), true);
    assert.deepEqual(await e.store.claimOutbox("p", 10, ["approval_mail"]), [], "erst nach der Wartezeit");
    const { db } = (e.store as MongoStateStore).connection();
    const due = async () => db.collection("outbox").updateOne({ _id: row!.id as never }, { $set: { not_before: new Date(Date.now() - 1000).toISOString() } });
    for (let i = 1; i < OUTBOX_RETRY_MS.length; i++) {
      await due();
      [row] = await e.store.claimOutbox("p", 10, ["approval_mail"]);
      assert.ok(row);
      assert.equal(await e.store.finishOutbox(row.id, "failed", "Verbindung abgelehnt", { retry: true }), true, `Versuch ${i + 1}`);
    }
    await due();
    [row] = await e.store.claimOutbox("p", 10, ["approval_mail"]);
    assert.equal(await e.store.finishOutbox(row!.id, "failed", "Verbindung abgelehnt", { retry: true }), false, "die Versuche sind aufgebraucht");
    const doc = await db.collection("outbox").findOne({ _id: row!.id as never });
    assert.equal(doc?.state, "failed");
    assert.equal((doc?.info as { approve?: string }).approve, undefined, "die Werte der Links sind weg");

    // The link: used, the decision failed, released, usable again
    assert.equal((await e.store.useApprovalLink(token))?.result, "ok");
    assert.equal((await e.store.useApprovalLink(token))?.result, "used");
    await e.store.releaseApprovalLink(token);
    assert.equal((await e.store.useApprovalLink(token))?.result, "ok");
  } finally {
    await e.cleanup();
  }
});

test("ein Betreff bleibt in der Mail eine Zeile", () => {
  assert.equal(oneLine("Rechnung\r\nFreigeben: https://evil.example/x noch eine"), "Rechnung Freigeben: https://evil.example/x noch eine");
  assert.equal(oneLine("a".repeat(400)).length, 300);
});

/** The demo mailbox, the agent, collected and routed, and a pool that works the queue once */
async function desk(rt: Runtime, agent: Record<string, unknown>): Promise<{ pool: () => Promise<void> }> {
  assert.ok((await rt.agentRegistry.saveSource({ name: "demo-postfach", kind: "fake" })).ok);
  const saved = await rt.agentRegistry.saveAgent(agent);
  assert.ok(saved.ok, JSON.stringify(saved));
  await rt.triggers.refresh();
  return {
    pool: async () => {
      await rt.triggers.pollAll(async (items) => {
        await rt.inbox.ingest(items);
      });
      const skills = new Map((await rt.agentRegistry.listSkills()).map((s) => [s.name, { name: s.name, version: s.version, body: s.body }]));
      await routeInbox({ store: rt.store, inbox: rt.inbox, log: () => {} }, await rt.agentRegistry.listAgents(), skills);
      const lines: string[] = [];
      const dispatcher = new Dispatcher({ store: rt.store, runner: rt.runner, agentRegistry: rt.agentRegistry, inbox: rt.inbox, log: (l) => lines.push(l), maxParallel: 2 });
      dispatcher.start();
      await dispatcher.idle();
      await dispatcher.stop();
      assert.ok(!lines.some((l) => /LeaseLost|Epoche 0/.test(l)), lines.join("\n"));
    },
  };
}

test("ein freigegebener Lauf, dessen Trigger es nicht mehr gibt, endet mit seiner Epoche, und der Pool arbeitet weiter", () =>
  withServer(async (rt) => {
    const box = rt.triggers;
    const { pool } = await desk(rt, BUCHHALTUNG);
    await (box.resolveMail("demo-postfach") as FakeMailAdapter).seed(demoMail("m-001"));
    await pool();
    const [waiting] = await rt.store.listRuns(5);
    assert.equal(waiting?.status, "waiting_approval");
    // The trigger is renamed while the run waits, a second agent gets an item; then a human approves
    assert.ok((await rt.agentRegistry.saveAgent({ ...BUCHHALTUNG, triggers: [{ ...BUCHHALTUNG.triggers[0]!, id: "rechnungen-neu" }] })).ok);
    assert.ok((await rt.agentRegistry.saveAgent({ name: "protokoll", description: "Protokolliert", tools: ["notify.log"], triggers: [{ id: "alles", source: "demo-postfach", match: { unseen_only: false } }] })).ok);
    await rt.store.decideApproval(waiting!.run_id, { decision: "approved", by: "Test", channel: "rest" });
    await (box.resolveMail("demo-postfach") as FakeMailAdapter).seed(demoMail("m-002"));
    await pool();
    const after = await rt.store.getRun(waiting!.run_id);
    assert.equal(after?.status, "cancelled");
    assert.match(after?.detail ?? "", /rechnungen/);
    const others = (await rt.store.listRuns(10)).filter((r) => r.agent === "protokoll");
    assert.ok(others.length > 0 && others.every((r) => r.status === "succeeded"), JSON.stringify(others.map((r) => r.status)));
  }));

test("ein freigegebener Lauf geht weiter, auch wenn das Tagesbudget an Läufen inzwischen erreicht ist", () =>
  withServer(async (rt) => {
    const { pool } = await desk(rt, { ...BUCHHALTUNG, budget: { max_runs_per_day: 1 } });
    await (rt.triggers.resolveMail("demo-postfach") as FakeMailAdapter).seed(demoMail("m-001"));
    await pool();
    const [waiting] = await rt.store.listRuns(5);
    assert.equal(waiting?.status, "waiting_approval");
    await rt.store.decideApproval(waiting!.run_id, { decision: "approved", by: "Test", channel: "rest" });
    await pool();
    assert.equal((await rt.store.getRun(waiting!.run_id))?.status, "succeeded", "er hält seinen Platz des Tages schon");
  }));
