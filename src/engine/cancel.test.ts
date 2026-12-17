// Cancelling a run: a queued run ends at once; a
// running one stops between two steps, its model call aborted, an action under
// way (a send) runs to its end and is logged; only the worker holding the run
// writes its end. A request from another process reaches the run with the next
// heartbeat. Over REST and MCP as runs.cancel.

import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runner, type RunnerDeps } from "./runner.js";
import { jobFromAgent, type Job } from "./jobs.js";
import type { ModelCallControl, ModelCallOptions, ModelTurn } from "../model/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerMailTools } from "../tools/mail.js";
import { registerNotifyTools } from "../tools/notify.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { RunTaken } from "../core/run-log.js";
import { makeTestRegistry } from "../testing/registry.js";
import { withServer, TOKEN } from "../testing/server.js";
import { DEMO } from "../scripts/seed-demo-mailbox.js";
import type { MailMessage } from "../core/types.js";

function demoMail(id: string): MailMessage {
  const m = DEMO.find((d) => d.id === id);
  if (!m) throw new Error(`Demo-Mail ${id} fehlt`);
  return structuredClone(m);
}

function job(): Job {
  return jobFromAgent({
    name: "buchhaltung",
    description: "Test",
    instruction: "Du arbeitest für die Buchhaltung.",
    tools: ["mail.forward", "mail.move", "notify.escalate", "notify.log"],
    policy: { forward_recipients: ["buchhaltung@example.de"] },
    triggers: [{ id: "rechnungen", source: "demo-postfach", match: { from_contains: ["@papeterie-mueller.example"] }, task: "Weiterleiten." }],
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A model that answers only when it is aborted: it stands for a long model call */
function endlessModel(seen: { calls: number; started?: () => void }) {
  return (_o: ModelCallOptions, ctl?: ModelCallControl): Promise<ModelTurn> => {
    seen.calls++;
    seen.started?.();
    return new Promise((_, reject) => {
      const signal = ctl?.signal;
      if (!signal) return;
      if (signal.aborted) reject(new Error("abgebrochen"));
      signal.addEventListener("abort", () => reject(new Error("abgebrochen")), { once: true });
    });
  };
}

async function setup(extra: Partial<RunnerDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ergando-cancel-"));
  const reg = await makeTestRegistry();
  const mail = new FakeMailAdapter(join(dir, "mailbox"));
  const tools = new ToolRegistry();
  registerMailTools(tools);
  registerNotifyTools(tools);
  const msg = demoMail("m-001");
  await mail.seed(msg);
  const deps: RunnerDeps = { mail, store: reg.store, ablageRoot: join(dir, "ablage"), model: "test-model", log: () => {}, ...extra };
  return {
    dir,
    reg,
    mail,
    msg,
    tools,
    deps,
    cleanup: async () => {
      await reg.cleanup();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("Abbrechen: ein wartender Lauf endet sofort, nimmt ihn danach niemand, zweimal ändert nichts", async () => {
  const reg = await makeTestRegistry();
  const store = reg.store;
  try {
    await store.createRun({ runId: "r-1", skill: "a/t", agent: "a", trigger: "t", itemId: "i-1", mode: "agent", attempt: 1 });
    assert.deepEqual(await store.requestCancel("r-1", { by: "Test", reason: "falsch eingereiht" }), { status: "cancelled", outcome: null, now: true });
    const run = await store.getRun("r-1");
    assert.equal(run?.status, "cancelled");
    assert.equal(run?.detail, "Abgebrochen von Test: falsch eingereiht");
    assert.equal(run?.cancel_requested?.by, "Test");
    await assert.rejects(store.claimRun("r-1", "worker-1"), RunTaken);
    assert.deepEqual(await store.requestCancel("r-1", { by: "Test" }), { status: "cancelled", outcome: null, now: false });
    assert.equal(await store.requestCancel("gibt-es-nicht", { by: "Test" }), null);
    // A finished run stays as it is
    await store.createRun({ runId: "r-2", skill: "a/t", agent: "a", trigger: "t", itemId: "i-2", mode: "agent", attempt: 1 });
    const { epoch } = await store.claimRun("r-2", "worker-1");
    await store.appendEvent("r-2", epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null });
    assert.deepEqual(await store.requestCancel("r-2", { by: "Test" }), { status: "succeeded", outcome: null, now: false });
    assert.equal((await store.getRun("r-2"))?.cancel_requested, undefined);
  } finally {
    await reg.cleanup();
  }
});

test("Abbrechen gegen Übernahme im selben Moment: genau eines gewinnt", async () => {
  const reg = await makeTestRegistry();
  const store = reg.store;
  try {
    for (let i = 0; i < 12; i++) {
      const runId = `r-${i}`;
      await store.createRun({ runId, skill: "a/t", agent: "a", trigger: "t", itemId: `i-${i}`, mode: "agent", attempt: 1 });
      const [claim, cancel] = await Promise.allSettled([store.claimRun(runId, "worker-1"), store.requestCancel(runId, { by: "Test" })]);
      const run = await store.getRun(runId);
      assert.equal(cancel.status, "fulfilled");
      if (claim.status === "fulfilled") {
        // Taken first: it runs, with the request for its worker
        assert.equal(run?.status, "running");
        assert.equal(run?.cancel_requested?.by, "Test");
      } else {
        assert.ok(claim.reason instanceof RunTaken, String(claim.reason));
        assert.equal(run?.status, "cancelled");
      }
    }
  } finally {
    await reg.cleanup();
  }
});

test("Abbrechen während des Modellaufrufs: der Aufruf bricht ab, der Lauf endet als abgebrochen, das Item gilt nicht als erledigt", async () => {
  const seen: { calls: number; started?: () => void } = { calls: 0 };
  const inModel = new Promise<void>((r) => (seen.started = r));
  const env = await setup({ callModel: endlessModel(seen) });
  const ends: string[] = [];
  try {
    const runner = new Runner(env.deps, env.tools);
    const running = runner.processMail(job(), env.msg);
    await inModel;
    const [run] = await env.reg.store.listRuns(5);
    const started = Date.now();
    assert.equal((await env.reg.store.requestCancel(run!.run_id, { by: "Test" }))?.status, "running");
    assert.equal(runner.cancelLocal(run!.run_id), true, "der Lauf läuft in diesem Prozess");
    const res = await running;
    // Without the abort the model never answers; the bound only says it came promptly, also on a busy machine
    assert.ok(Date.now() - started < 5_000, "sofort, nicht erst nach dem Modell");
    assert.equal(res.status, "cancelled");
    const after = await env.reg.store.getRun(run!.run_id);
    assert.equal(after?.status, "cancelled");
    assert.equal(after?.detail, "Abgebrochen von Test");
    const types = (await env.reg.store.eventsByRun(run!.run_id)).map((e) => e.type);
    assert.equal(types.filter((t) => t === "model.response").length, 0, "keine Antwort im Log");
    assert.equal(await env.reg.store.isProcessed(env.msg.id, "buchhaltung"), false);
    assert.equal(seen.calls, 1);
    ends.push(after!.status);
  } finally {
    await env.cleanup();
  }
  assert.deepEqual(ends, ["cancelled"]);
});

test("Abbrechen aus einem anderen Prozess: der Herzschlag bringt die Bitte zum Lauf", async () => {
  const seen: { calls: number; started?: () => void } = { calls: 0 };
  const inModel = new Promise<void>((r) => (seen.started = r));
  const env = await setup({ callModel: endlessModel(seen), heartbeatMs: 30 });
  try {
    const runner = new Runner(env.deps, env.tools);
    const running = runner.processMail(job(), env.msg);
    await inModel;
    const [run] = await env.reg.store.listRuns(5);
    // Only the store learns of it, as when another process (the API of another core) asks
    await env.reg.store.requestCancel(run!.run_id, { by: "Anderer Prozess" });
    const res = await running;
    assert.equal(res.status, "cancelled");
    assert.equal((await env.reg.store.getRun(run!.run_id))?.detail, "Abgebrochen von Anderer Prozess");
  } finally {
    await env.cleanup();
  }
});

test("Abbrechen während einer Weiterleitung: sie läuft zu Ende und steht im Log, danach kommt kein Schritt mehr", async () => {
  let release: () => void = () => {};
  const sending = new Promise<void>((r) => (release = r));
  let forwards = 0;
  const env = await setup();
  // The forward takes a moment; the test cancels while it runs
  const original = env.mail.forward.bind(env.mail);
  env.mail.forward = async (...args: Parameters<FakeMailAdapter["forward"]>) => {
    forwards++;
    release();
    await sleep(200);
    return original(...args);
  };
  const answers: ModelTurn[] = [
    { stopReason: "tool_use", text: "", toolCalls: [{ id: "tu_1", name: "mail.forward", args: { to: "buchhaltung@example.de" } }], content: [{ type: "tool_use", id: "tu_1", name: "mail__forward", input: { to: "buchhaltung@example.de" } }], usage: { in: 10, out: 5 } },
    { stopReason: "tool_use", text: "", toolCalls: [{ id: "tu_2", name: "mail.move", args: { folder: "Archiv" } }], content: [{ type: "tool_use", id: "tu_2", name: "mail__move", input: { folder: "Archiv" } }], usage: { in: 10, out: 5 } },
  ];
  let modelCalls = 0;
  try {
    const runner = new Runner({ ...env.deps, callModel: async () => answers[modelCalls++]! }, env.tools);
    const running = runner.processMail(job(), env.msg);
    await sending;
    const [run] = await env.reg.store.listRuns(5);
    await env.reg.store.requestCancel(run!.run_id, { by: "Test" });
    runner.cancelLocal(run!.run_id);
    const res = await running;
    assert.equal(res.status, "cancelled");
    assert.equal(forwards, 1);
    assert.ok(existsSync(join(env.dir, "mailbox", "_sent_buchhaltung")), "die Weiterleitung ging hinaus");
    assert.equal(modelCalls, 1, "nach der Weiterleitung fragt der Lauf das Modell nicht mehr");
    const events = await env.reg.store.eventsByRun(run!.run_id);
    const result = events.find((e) => e.type === "tool.result");
    assert.equal((result?.data as { name?: string; ok?: boolean } | undefined)?.name, "mail.forward");
    assert.equal((result?.data as { ok?: boolean } | undefined)?.ok, true, "das Ergebnis steht im Log");
    assert.equal(events.filter((e) => e.type === "tool.call").length, 1, "kein weiterer Werkzeugaufruf");
    assert.equal((await env.reg.store.effectsOf(run!.run_id))[0]?.state, "done");
  } finally {
    await env.cleanup();
  }
});

test("runs.cancel über REST: wartend sofort, ein beendeter Lauf 409, ein unbekannter 404", () =>
  withServer(async (rt, app) => {
    await rt.store.createRun({ runId: "r-q", skill: "a/t", agent: "a", trigger: "t", itemId: "i-q", mode: "agent", attempt: 1 });
    const post = (id: string) =>
      app.inject({ method: "POST", url: `/api/runs/${id}/cancel`, headers: { authorization: `Bearer ${TOKEN}`, "accept-language": "de" }, payload: { reason: "Test" } });
    const res = await post("r-q");
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json<{ run: { status: string; detail: string }; cancelled: boolean }>();
    assert.equal(body.cancelled, true);
    assert.equal(body.run.status, "cancelled");
    assert.match(body.run.detail, /^Abgebrochen von Start-Token: Test$/);
    await rt.store.createRun({ runId: "r-done", skill: "a/t", agent: "a", trigger: "t", itemId: "i-d", mode: "agent", attempt: 1 });
    const { epoch } = await rt.store.claimRun("r-done", "w");
    await rt.store.appendEvent("r-done", epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null });
    const done = await post("r-done");
    assert.equal(done.statusCode, 409);
    assert.equal(done.json<{ code: string }>().code, "run_finished");
    assert.equal((await post("gibt-es-nicht")).statusCode, 404);
  }));
