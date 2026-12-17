// The run sheet files a call the policy refused under
// "Policy" and one a human denied under "Approvals". The marks come from the
// tool (a recipient not pinned, a path outside the allowed roots, a tool the
// agent lacks), go into the log with the result and onto the row. A fast path
// step a human denied stays denied when a worker resumes the run after its
// result: the run ends as decided, and no model takes over.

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
import type { NewEvent } from "../core/run-log.js";
import type { StateStore } from "../core/store.js";
import type { MailMessage, ToolContext } from "../core/types.js";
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
  const dir = mkdtempSync(join(tmpdir(), "ergando-policy-rows-"));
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
    tools,
    runner: (over: Partial<RunnerDeps> = {}) => new Runner({ ...deps, ...over }, tools),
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

test("eine Ablehnung der Policy steht als solche im Log und in der Zeile: Empfänger, Pfad", async () => {
  const answers = [
    toolTurn([
      ["tu_1", "mail.forward", { to: "fremd@evil.example" }],
      ["tu_2", "storage.save_attachments", { folder: "../draussen" }],
      ["tu_3", "storage.save_attachments", { folder: "rechnungen" }],
    ]),
    endTurn("Erledigt."),
  ];
  let calls = 0;
  const e = await env(async () => answers[calls++]!);
  try {
    const job = jobFromAgent(BUCHHALTUNG);
    const msg = demoMail("m-001");
    await e.mail.seed(msg);
    const res = await e.runner().processMail(job, msg);
    const results = (await e.store.eventsByRun(res.runId!)).filter((ev) => ev.type === "tool.result").map((ev) => ev.data as { name: string; ok: boolean; policy?: true; content?: string });
    assert.deepEqual(
      results.map((r) => [r.name, r.ok, r.policy ?? false]),
      [
        ["mail.forward", false, true],
        ["storage.save_attachments", false, true],
        ["storage.save_attachments", true, false],
      ],
    );
    // The model reads the mark too, beside the error it always got
    assert.match(results[0]!.content ?? "", /"policy":true/);
    const rows = (await e.store.lastActivity(res.runId!, 50)).flatMap((x) => x.rows).filter((r) => r.tool !== "agent.turn" && r.tool !== "agent.finish");
    assert.deepEqual(
      rows.map((r) => [r.tool, r.status, r.policy ?? false]),
      [
        ["mail.forward", "error", true],
        ["storage.save_attachments", "error", true],
        ["storage.save_attachments", "ok", false],
      ],
    );
  } finally {
    await e.cleanup();
  }
});

test("ein Werkzeug, das der Agent nicht hat, lehnt die Registry als Policy ab; ein unbekanntes ist ein Fehler", async () => {
  const e = await env();
  try {
    const ctx = { policy: { _allowedTools: ["mail.move"], forward_recipients: [], allowed_paths: [] } } as unknown as ToolContext;
    const notAllowed = await e.tools.dispatch("mail.forward", { to: "buchhaltung@example.de" }, ctx);
    assert.equal(notAllowed.ok, false);
    assert.equal(!notAllowed.ok && notAllowed.policy, true);
    const unknown = await e.tools.dispatch("mail.nichts", {}, ctx);
    assert.equal(unknown.ok, false);
    assert.equal(!unknown.ok && unknown.policy, undefined);
  } finally {
    await e.cleanup();
  }
});

test("eine Ablehnung durch einen Menschen trägt ihre Marke in der Entscheidung und im Ergebnis", async () => {
  const answers = [toolTurn([["tu_1", "mail.forward", { to: "buchhaltung@example.de" }]]), endTurn("Verstanden.")];
  let calls = 0;
  const e = await env(async () => answers[calls++]!);
  try {
    const job = jobFromAgent({ ...BUCHHALTUNG, policy: { ...BUCHHALTUNG.policy, approval: ["mail.forward"] } });
    const msg = demoMail("m-001");
    await e.mail.seed(msg);
    const first = await e.runner().processMail(job, msg);
    assert.equal(first.status, "waiting");
    await e.store.decideApproval(first.runId!, { decision: "denied", by: "Test", channel: "rest" });
    const queued = (await e.store.queuedRuns(5))[0]!;
    await e.runner().runQueued(queued, job, itemOf(job, msg));
    const rows = (await e.store.lastActivity(first.runId!, 50)).flatMap((x) => x.rows.map((r) => ({ ...r, type: r.type ?? x.seq })));
    const marked = rows.filter((r) => r.denied).map((r) => [r.type, r.tool]);
    assert.deepEqual(marked, [
      ["approval.decided", "mail.forward"],
      ["tool.result", "mail.forward"],
    ]);
  } finally {
    await e.cleanup();
  }
});

test("ein abgelehnter Schritt im Fast Path bleibt abgelehnt, wenn ein Worker den Lauf nach seinem Ergebnis fortsetzt: kein Modell übernimmt", async () => {
  let modelCalls = 0;
  const e = await env(async () => {
    modelCalls++;
    return endTurn("Ich übernehme.");
  });
  try {
    const job = jobFromAgent({
      ...BUCHHALTUNG,
      policy: { ...BUCHHALTUNG.policy, approval: ["mail.forward"] },
      triggers: [{ ...BUCHHALTUNG.triggers[0]!, fast_path: { action: "forward", params: { to: "buchhaltung@example.de", then_mark_seen: false } } }],
    });
    const msg = demoMail("m-001");
    await e.mail.seed(msg);
    const first = await e.runner().processMail(job, msg);
    assert.equal(first.status, "waiting");
    await e.store.decideApproval(first.runId!, { decision: "denied", by: "Test", channel: "rest" });
    const queued = (await e.store.queuedRuns(5))[0]!;
    // The worker writes the denied step's result and ends before the run's end
    let ended = false;
    const ending = new Proxy(e.store, {
      get(target, prop, receiver) {
        if (prop === "appendEvent") {
          return async (runId: string, epoch: number, ev: NewEvent) => {
            if (ended || (ev.type === "run.status" && ev.status === "succeeded")) {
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
    }) as StateStore;
    await e.runner({ store: ending }).runQueued(queued, job, itemOf(job, msg));
    assert.equal(ended, true);
    assert.equal((await e.store.getRun(first.runId!))?.status, "running");
    const resumed = await e.runner().resumeRun({ run_id: first.runId!, agent_version: queued.agent_version }, job, itemOf(job, msg));
    assert.equal(resumed.status, "ok");
    assert.equal(modelCalls, 0, "kein Modell übernimmt einen Schritt, den ein Mensch abgelehnt hat");
    const run = await e.store.getRun(first.runId!);
    assert.equal(run?.status, "succeeded");
    assert.match(run?.detail ?? "", /nicht freigegeben/);
  } finally {
    await e.cleanup();
  }
});

test("ein Mensch gibt frei, was er ganz sieht; was dafür zu groß ist, lehnt die Policy ab", async () => {
  const comment = `Bitte mit IBAN DE00 1234 buchen. ${"x".repeat(9_000)} Ende des Kommentars`;
  const huge = "y".repeat(70_000);
  const answers = [toolTurn([["tu_1", "mail.forward", { to: "buchhaltung@example.de", comment }]]), endTurn("Gut.")];
  const answersHuge = [toolTurn([["tu_9", "mail.forward", { to: "buchhaltung@example.de", comment: huge }]]), endTurn("Gut.")];
  let calls = 0;
  let script = answers;
  const e = await env(async () => script[calls++]!);
  try {
    const job = jobFromAgent({ ...BUCHHALTUNG, policy: { ...BUCHHALTUNG.policy, approval: ["mail.forward"] } });
    const msg = demoMail("m-001");
    await e.mail.seed(msg);
    // Over 8000 characters: the request keeps the arguments whole, the row too
    const first = await e.runner().processMail(job, msg);
    assert.equal(first.status, "waiting");
    const asked = (await e.store.eventsByRun(first.runId!)).find((ev) => ev.type === "approval.requested")?.data as { args: { comment?: string } };
    assert.equal(asked.args.comment, comment);
    const row = (await e.store.lastActivity(first.runId!, 50)).flatMap((x) => x.rows).find((r) => r.type === "approval.requested");
    assert.equal((row?.args as { comment?: string } | undefined)?.comment, comment);
    // Over 64 KB: no human could read it, the call is refused by the policy and the run does not wait
    calls = 0;
    script = answersHuge;
    const msg2 = demoMail("m-005");
    await e.mail.seed(msg2);
    const second = await e.runner().processMail(job, msg2);
    assert.notEqual(second.status, "waiting");
    const results = (await e.store.eventsByRun(second.runId!)).filter((ev) => ev.type === "tool.result").map((ev) => ev.data as { policy?: true; error?: string });
    assert.equal(results[0]?.policy, true);
    assert.match(results[0]?.error ?? "", /zu groß/);
    assert.equal((await e.store.eventsByRun(second.runId!)).some((ev) => ev.type === "approval.requested"), false);
  } finally {
    await e.cleanup();
  }
});

test("ein Warte-Werkzeug, das der Agent nicht hat, lehnt die Policy ab, mit ihrer Marke", async () => {
  const answers = [toolTurn([["tu_1", "wait.timer", { after: "1h" }]]), endTurn("Dann nicht.")];
  let calls = 0;
  const e = await env(async () => answers[calls++]!);
  try {
    const job = jobFromAgent(BUCHHALTUNG);
    const msg = demoMail("m-001");
    await e.mail.seed(msg);
    const res = await e.runner().processMail(job, msg);
    const result = (await e.store.eventsByRun(res.runId!)).find((ev) => ev.type === "tool.result")?.data as { name: string; policy?: true };
    assert.equal(result.name, "wait.timer");
    assert.equal(result.policy, true);
  } finally {
    await e.cleanup();
  }
});
