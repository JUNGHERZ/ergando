// The facts of a run: it names its model, connection and
// the effort its requests run with from its snapshot on, so a run that waits
// for an approval names them too, not only one that ended. Every tool call
// carries its tool's class in the log — none for a tool that changes nothing
// outside, idempotent or at_most_once — as the effect executor decides it: in
// the result's event (and so in runs.export), in the row the run sheet shows,
// and with a call that waits for an approval; a refused or skipped call too.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runner, type RunnerDeps } from "./runner.js";
import { jobFromAgent, type Job } from "./jobs.js";
import type { ModelCallOptions, ModelTurn } from "../model/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerMailTools } from "../tools/mail.js";
import { registerStorageTools } from "../tools/storage.js";
import { registerNotifyTools } from "../tools/notify.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { makeTestRegistry } from "../testing/registry.js";
import { DEMO } from "../scripts/seed-demo-mailbox.js";
import { exportPage } from "../api/export.js";
import type { ApprovalRequestData, ToolResultData } from "../core/run-log.js";
import type { MailMessage } from "../core/types.js";
import type { IncomingItem } from "../triggers/types.js";

function demoMail(id: string): MailMessage {
  const m = DEMO.find((d) => d.id === id);
  if (!m) throw new Error(`Demo-Mail ${id} fehlt`);
  return structuredClone(m);
}

const AGENT = {
  name: "buchhaltung",
  description: "Rechnungen",
  tools: ["mail.list_attachments", "storage.save_attachments", "mail.forward", "notify.log", "notify.escalate"],
  model: { name: "claude-opus-5-5", effort: "high" },
  policy: { forward_recipients: ["buchhaltung@example.de"], allowed_paths: ["rechnungen"] },
  triggers: [{ id: "rechnungen", source: "demo-postfach", match: { from_contains: ["@papeterie-mueller.example"] }, task: "Ablegen und weiterleiten." }],
};

const toolTurn = (calls: Array<[string, string, Record<string, unknown>]>): ModelTurn => ({
  stopReason: "tool_use",
  text: "",
  toolCalls: calls.map(([id, name, args]) => ({ id, name, args })),
  content: calls.map(([id, name, args]) => ({ type: "tool_use", id, name: name.replace(/\./g, "__"), input: args })),
  usage: { in: 10, out: 5 },
});
const endTurn = (text: string): ModelTurn => ({ stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 10, out: 5 } });

async function env(model?: (o: ModelCallOptions) => Promise<ModelTurn>) {
  const dir = mkdtempSync(join(tmpdir(), "ergando-run-facts-"));
  const reg = await makeTestRegistry();
  const mail = new FakeMailAdapter(join(dir, "mailbox"));
  const tools = new ToolRegistry();
  registerMailTools(tools);
  registerStorageTools(tools, join(dir, "ablage"));
  registerNotifyTools(tools);
  const deps: RunnerDeps = { mail, store: reg.store, ablageRoot: join(dir, "ablage"), model: "test-model", log: () => {}, ...(model ? { callModel: model } : {}) };
  return {
    store: reg.store,
    mail,
    runner: new Runner(deps, tools),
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

test("ein Lauf nennt Modell, Anbindung und Denkstufe ab seinem Schnappschuss, auch wartend auf eine Freigabe; die wartende Freigabe nennt die Klasse des Aufrufs", async () => {
  const answers = [toolTurn([["tu_1", "mail.forward", { to: "buchhaltung@example.de" }]]), endTurn("Ohne Weiterleitung fertig.")];
  let calls = 0;
  const e = await env(async () => answers[calls++]!);
  try {
    const job = jobFromAgent({ ...AGENT, policy: { ...AGENT.policy, approval: ["mail.forward"] } });
    const msg = demoMail("m-001");
    await e.mail.seed(msg);
    const first = await e.runner.processMail(job, msg);
    assert.equal(first.status, "waiting");
    // Waiting, not ended: the model line has what it needs already, not only at the end
    const waiting = await e.store.getRun(first.runId!);
    assert.equal(waiting?.status, "waiting_approval");
    assert.deepEqual([waiting?.model, waiting?.provider, waiting?.effort], ["claude-opus-5-5", "", "high"]);
    // The call that waits says what kind of step a human approves
    const asked = (await e.store.eventsByRun(first.runId!)).find((ev) => ev.type === "approval.requested")?.data as ApprovalRequestData;
    assert.equal(asked.delivery, "at_most_once");
    const rows = (await e.store.lastActivity(first.runId!, 50)).flatMap((x) => x.rows);
    assert.deepEqual(
      rows.filter((r) => r.type === "approval.requested").map((r) => [r.tool, r.delivery]),
      [["mail.forward", "at_most_once"]],
    );

    // Denied, the run goes on and ends: the effort stays, the model is the one that answered
    assert.ok(await e.store.decideApproval(first.runId!, { decision: "denied", by: "Test", channel: "rest" }));
    const queued = (await e.store.queuedRuns(5))[0]!;
    assert.equal((await e.runner.runQueued(queued, job, itemOf(job, msg))).status, "ok");
    const ended = await e.store.getRun(first.runId!);
    assert.equal(ended?.status, "succeeded");
    assert.deepEqual([ended?.model, ended?.effort], ["claude-opus-5-5", "high"]);
    // The denied call keeps its class in the log
    const denied = (await e.store.eventsByRun(first.runId!)).filter((ev) => ev.type === "tool.result").map((ev) => ev.data as ToolResultData);
    assert.deepEqual(
      denied.map((r) => [r.name, r.denied ?? false, r.delivery]),
      [["mail.forward", true, "at_most_once"]],
    );
  } finally {
    await e.cleanup();
  }
});

test("jeder Werkzeugaufruf nennt die Klasse seines Werkzeugs: im Ereignis, in der Zeile und im Export, auch ein abgelehnter", async () => {
  const answers = [
    toolTurn([
      ["tu_1", "mail.list_attachments", {}],
      ["tu_2", "mail.forward", { to: "fremd@evil.example" }],
      ["tu_3", "storage.save_attachments", { folder: "rechnungen" }],
      ["tu_4", "notify.log", { message: "abgelegt" }],
    ]),
    endTurn("Erledigt."),
  ];
  let calls = 0;
  const e = await env(async () => answers[calls++]!);
  try {
    const job = jobFromAgent(AGENT);
    const msg = demoMail("m-001");
    await e.mail.seed(msg);
    const res = await e.runner.processMail(job, msg);
    const want = [
      ["mail.list_attachments", "none"],
      ["mail.forward", "at_most_once"],
      ["storage.save_attachments", "idempotent"],
      ["notify.log", "none"],
    ];
    // In the log: the class the effect executor ran the call by; the refused forward is a sending tool all the same
    const results = (await e.store.eventsByRun(res.runId!)).filter((ev) => ev.type === "tool.result").map((ev) => ev.data as ToolResultData);
    assert.deepEqual(results.map((r) => [r.name, r.delivery]), want);
    assert.equal(results[1]?.policy, true);
    // On the rows of runs.get and runs.events
    const rows = (await e.store.lastActivity(res.runId!, 50)).flatMap((x) => x.rows).filter((r) => r.type === "tool.result");
    assert.deepEqual(rows.map((r) => [r.tool, r.delivery]), want);
    // In runs.export, with the call's data
    const exported = (await exportPage(e.store, res.runId!, 0, 100)).events.filter((ev) => ev.type === "tool.result");
    assert.deepEqual(exported.map((ev) => [(ev.data as ToolResultData).name, (ev.data as ToolResultData).delivery]), want);
    // The run has its model and effort; the rows of the model's turns have no class
    const run = await e.store.getRun(res.runId!);
    assert.deepEqual([run?.model, run?.effort], ["claude-opus-5-5", "high"]);
    assert.ok((await e.store.lastActivity(res.runId!, 50)).flatMap((x) => x.rows).filter((r) => r.tool === "agent.turn").every((r) => r.delivery === undefined));
  } finally {
    await e.cleanup();
  }
});

test("ein Lauf ohne Modell nennt keine Denkstufe, seine Aufrufe aber ihre Klasse", async () => {
  // No model connection: the demo heuristic stands in
  const e = await env();
  try {
    const job = jobFromAgent({ ...AGENT, model: undefined });
    const msg = demoMail("m-001");
    await e.mail.seed(msg);
    const res = await e.runner.processMail(job, msg);
    const run = await e.store.getRun(res.runId!);
    assert.equal(run?.model, "");
    assert.equal(run?.effort, undefined);
    const results = (await e.store.eventsByRun(res.runId!)).filter((ev) => ev.type === "tool.result").map((ev) => ev.data as ToolResultData);
    assert.ok(results.length > 0, "die Heuristik rief Werkzeuge");
    for (const r of results) assert.ok(r.delivery === "none" || r.delivery === "idempotent" || r.delivery === "at_most_once", `${r.name}: ${String(r.delivery)}`);
  } finally {
    await e.cleanup();
  }
});
