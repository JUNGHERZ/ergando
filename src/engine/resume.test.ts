// Resuming a run: a worker that ended between a model
// answer and the decision it called for (an escalation) leaves the decision
// undone; the resuming worker takes it, and runs nothing of that answer. The
// resumer takes the run over before it reads the log, so the old worker can
// write nothing in between. A queued run that has nothing to do is taken and
// ended in one transaction. Actions go to the source's adapter as it is now.

import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
import type { StateStore } from "../core/store.js";
import { LeaseLost, RunTaken, type NewEvent } from "../core/run-log.js";
import { makeTestRegistry } from "../testing/registry.js";
import { DEMO } from "../scripts/seed-demo-mailbox.js";
import type { MailAdapter, MailMessage } from "../core/types.js";
import type { IncomingItem } from "../triggers/types.js";

const SOURCE = "demo-postfach";

function demoMail(id: string): MailMessage {
  const m = DEMO.find((d) => d.id === id);
  if (!m) throw new Error(`Demo-Mail ${id} fehlt`);
  return structuredClone(m);
}

function job(agent: Record<string, unknown> = {}): Job {
  return jobFromAgent({
    name: "buchhaltung",
    description: "Test",
    instruction: "Du arbeitest für die Buchhaltung.",
    tools: ["storage.save_attachments", "mail.forward", "mail.move", "mail.mark_seen", "notify.escalate", "notify.log"],
    policy: { forward_recipients: ["buchhaltung@example.de"], allowed_paths: ["rechnungen"] },
    ...agent,
    triggers: [{ id: "rechnungen", source: SOURCE, match: { from_contains: ["@papeterie-mueller.example"] }, task: "Weiterleiten." }],
  });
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

/** The store as a process sees it that ends right before it writes an event of type `at` */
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

function toolTurn(id: string, tool: string, args: Record<string, unknown>, usage = { in: 100, out: 20 }): ModelTurn {
  return { stopReason: "tool_use", text: "", toolCalls: [{ id, name: tool, args }], content: [{ type: "tool_use", id, name: tool.replace(/\./g, "__"), input: args }], usage };
}

/** A first worker writes the answer and ends before the escalation; a second resumes the run */
async function endedBeforeEscalation(answer: ModelTurn, agent: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ergando-resume-"));
  const reg = await makeTestRegistry();
  const store = reg.store;
  const mail = new FakeMailAdapter(join(dir, "mailbox"));
  const tools = new ToolRegistry();
  registerMailTools(tools);
  registerStorageTools(tools, join(dir, "ablage"));
  registerNotifyTools(tools);
  const msg = demoMail("m-001");
  await mail.seed(msg);
  const j = job(agent);
  const deps: RunnerDeps = { mail, store, ablageRoot: join(dir, "ablage"), model: "test-model", log: () => {} };
  try {
    const first = new Runner({ ...deps, store: endingAt(store, "run.escalation"), callModel: async () => answer }, tools);
    const r1 = await first.processMail(j, msg);
    const run = await store.getRun(r1.runId!);
    assert.equal(run?.status, "running", "der erste Prozess hinterlässt den Lauf laufend");
    const calls: ModelCallOptions[] = [];
    const second = new Runner(
      {
        ...deps,
        owner: "second",
        callModel: async (o) => {
          calls.push(o);
          return { stopReason: "end_turn", text: "Ergebnis: fertig.", toolCalls: [], content: [{ type: "text", text: "Ergebnis: fertig." }], usage: { in: 1, out: 1 } };
        },
      },
      tools,
    );
    const r2 = await second.resumeRun({ run_id: r1.runId!, agent_version: run!.agent_version }, j, itemOf(j, msg));
    return {
      status: r2.status,
      run: await store.getRun(r1.runId!),
      escalations: (await store.listEscalations(false)).length,
      processed: await store.isProcessed(msg.id, "buchhaltung"),
      forwarded: existsSync(join(dir, "mailbox", "_sent_buchhaltung")),
      modelCalls: calls.length,
    };
  } finally {
    await reg.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Fortsetzen: eine Ablehnung des Modells eskaliert auch, wenn der Prozess davor endete", async () => {
  const out = await endedBeforeEscalation({ stopReason: "refusal", text: "", toolCalls: [], content: [], usage: { in: 40, out: 0 }, stopDetails: { category: "cyber", explanation: null } });
  assert.equal(out.status, "escalated");
  assert.equal(out.run?.outcome, "escalated");
  assert.equal(out.escalations, 1);
  assert.equal(out.modelCalls, 0, "kein neuer Modellaufruf");
});

test("Fortsetzen: eine bei max_tokens abgeschnittene Antwort eskaliert, und ihre Werkzeuge laufen nicht", async () => {
  const out = await endedBeforeEscalation({ ...toolTurn("tu_1", "mail.forward", { to: "buchhaltung@example.de" }), stopReason: "max_tokens" });
  assert.equal(out.status, "escalated");
  assert.equal(out.escalations, 1);
  assert.equal(out.forwarded, false);
  assert.equal(out.modelCalls, 0);
});

test("Fortsetzen: über der Token-Grenze des Laufs eskaliert er, statt die Weiterleitung der Antwort zu senden", async () => {
  const out = await endedBeforeEscalation(toolTurn("tu_1", "mail.forward", { to: "buchhaltung@example.de" }, { in: 900, out: 200 }), {
    policy: { forward_recipients: ["buchhaltung@example.de"], allowed_paths: ["rechnungen"], max_tokens: 1000 },
  });
  assert.equal(out.status, "escalated");
  assert.equal(out.escalations, 1);
  assert.equal(out.forwarded, false, "nichts aus dieser Antwort läuft");
  assert.equal(out.modelCalls, 0);
});

test("Fortsetzen: ruft das Werkzeug nach einem Menschen und endet der Prozess vor der Eskalation, holt der nächste sie nach", async () => {
  const out = await endedBeforeEscalation(toolTurn("tu_1", "notify.escalate", { reason: "Unklar, bitte prüfen" }));
  assert.equal(out.status, "escalated");
  assert.equal(out.escalations, 1);
  assert.equal(out.modelCalls, 0, "das Modell bekommt keinen weiteren Durchgang");
  assert.equal(out.processed, true);
});

test("Fortsetzen: erst übernommen, dann gelesen; der alte Worker schreibt dazwischen nichts mehr", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-resume-"));
  const reg = await makeTestRegistry();
  const store = reg.store;
  const mail = new FakeMailAdapter(join(dir, "mailbox"));
  const tools = new ToolRegistry();
  registerMailTools(tools);
  registerNotifyTools(tools);
  const msg = demoMail("m-001");
  await mail.seed(msg);
  const j = job();
  try {
    await store.createRun({ runId: "r-1", skill: j.label, agent: j.agent, trigger: j.trigger, itemId: msg.id, mode: "agent", attempt: 1 });
    const { epoch: old } = await store.claimRun("r-1", "worker-1");
    // The old worker writes right when the resumer reads the log
    let late: Promise<unknown> | undefined;
    const watched = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "eventsByRun") {
          return async (runId: string) => {
            late = target.appendEvent(runId, old, { type: "run.error", data: { message: "spät" } });
            await late.catch(() => undefined);
            return target.eventsByRun(runId);
          };
        }
        const v = Reflect.get(target, prop, receiver) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const resumer = new Runner(
      {
        mail,
        store: watched,
        ablageRoot: join(dir, "ablage"),
        model: "m",
        owner: "worker-2",
        log: () => {},
        callModel: async () => ({ stopReason: "end_turn", text: "Fertig.", toolCalls: [], content: [{ type: "text", text: "Fertig." }], usage: { in: 1, out: 1 } }),
      },
      tools,
    );
    await resumer.resumeRun({ run_id: "r-1", agent_version: 1 }, j, itemOf(j, msg));
    await assert.rejects(late!, LeaseLost, "der alte Worker hat den Lauf schon verloren");
    assert.equal((await store.eventsByRun("r-1")).filter((e) => e.type === "run.error").length, 0);
  } finally {
    await reg.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Überspringen: genommen und beendet in einer Transaktion, ein laufender Lauf wird nicht übersprungen", async () => {
  const reg = await makeTestRegistry();
  const store = reg.store;
  try {
    await store.createRun({ runId: "r-1", skill: "a/t", agent: "a", trigger: "t", itemId: "i-1", mode: "agent", attempt: 1 });
    await store.skipRun("r-1", "worker-1", "bereits verarbeitet");
    const run = await store.getRun("r-1");
    assert.equal(run?.status, "succeeded");
    assert.equal(run?.outcome, "skipped");
    // After its creation: taken and ended
    assert.deepEqual(
      (await store.eventsByRun("r-1")).slice(1).map((e) => `${e.type}:${(e.data as { to?: string }).to}`),
      ["run.status:running", "run.status:succeeded"],
    );
    await assert.rejects(store.skipRun("r-1", "worker-2", "nochmal"), RunTaken);
  } finally {
    await reg.cleanup();
  }
});

test("Postfach je Aktion: wird die Quelle während des Laufs neu gebaut, gehen die weiteren Aktionen an den neuen Adapter", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-resume-"));
  const reg = await makeTestRegistry();
  const msg = demoMail("m-001");
  const old = new FakeMailAdapter(join(dir, "mailbox"));
  const renewed = new FakeMailAdapter(join(dir, "mailbox"));
  await old.seed(msg);
  const used: string[] = [];
  const spy = (name: string, adapter: FakeMailAdapter): MailAdapter =>
    new Proxy(adapter, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver) as unknown;
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          if (prop === "move" || prop === "markSeen") used.push(`${name}:${String(prop)}`);
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }) as MailAdapter;
  let current = spy("alt", old);
  const tools = new ToolRegistry();
  registerMailTools(tools);
  registerNotifyTools(tools);
  const turns: ModelTurn[] = [
    toolTurn("tu_1", "mail.mark_seen", {}),
    toolTurn("tu_2", "mail.move", { folder: "Archiv" }),
    { stopReason: "end_turn", text: "Fertig.", toolCalls: [], content: [{ type: "text", text: "Fertig." }], usage: { in: 1, out: 1 } },
  ];
  let n = 0;
  try {
    const runner = new Runner(
      {
        mail: current,
        resolveMail: () => current,
        store: reg.store,
        ablageRoot: join(dir, "ablage"),
        model: "m",
        log: () => {},
        callModel: async () => {
          // The source is saved anew between the two actions: a new adapter takes its place
          if (n === 1) current = spy("neu", renewed);
          return turns[n++]!;
        },
      },
      tools,
    );
    const res = await runner.processMail(job(), msg);
    assert.equal(res.status, "ok", res.events.map((e) => `${e.tool}:${e.detail}`).join(" | "));
    assert.deepEqual(used, ["alt:markSeen", "neu:move"]);
  } finally {
    await reg.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
