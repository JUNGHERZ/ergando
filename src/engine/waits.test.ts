// Waits in a run: an agent puts its run to sleep with
// wait.timer. Asleep, the run costs nothing and holds no place; the pool wakes
// it exactly once when its time has come, also after a restart, and a message
// or runs.wake wakes it earlier. The model reads why it woke as the result of
// its wait call. A cancel ends the sleep, and nothing wakes a run that ended.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { Runner, type RunnerDeps } from "./runner.js";
import { jobFromAgent, type Job } from "./jobs.js";
import { fireDueWaits } from "./waits.js";
import type { ModelCallOptions, ModelTurn } from "../model/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerMailTools } from "../tools/mail.js";
import { registerNotifyTools } from "../tools/notify.js";
import { registerWaitTools, parseSpan, planTimer } from "../tools/wait.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { makeTestRegistry } from "../testing/registry.js";
import { TOKEN, withServer } from "../testing/server.js";
import { effectiveTrigger } from "../registry/narrow.js";
import { Agent } from "../registry/schema.js";
import { mailToItem, type IncomingItem } from "../triggers/types.js";
import type { MailMessage } from "../core/types.js";
import type { StateStore } from "../core/store.js";

const HOUR = 3_600_000;

const AGENT = {
  name: "nachfasser",
  description: "Fasst nach",
  tools: ["wait.timer", "notify.log"],
  triggers: [{ id: "anfragen", source: "eingang", match: { unseen_only: false }, task: "Warte eine Stunde, dann prüfe." }],
};

function mail(id: string): MailMessage {
  return { id, folder: "INBOX", from: "kunde@example.de", to: ["postfach@example.de"], subject: `Anfrage ${id}`, date: "2026-12-08T08:00:00.000Z", bodyText: "Bitte melden.", seen: false, attachments: [] };
}

const sleepTurn = (args: Record<string, unknown>, id = "tu_wait"): ModelTurn => ({
  stopReason: "tool_use",
  text: "",
  toolCalls: [{ id, name: "wait.timer", args }],
  content: [{ type: "tool_use", id, name: "wait__timer", input: args }],
  usage: { in: 10, out: 5 },
});
const endTurn = (text: string): ModelTurn => ({ stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 10, out: 5 } });

function tools(): ToolRegistry {
  const t = new ToolRegistry();
  registerMailTools(t);
  registerNotifyTools(t);
  registerWaitTools(t);
  return t;
}

async function env(answers: ModelTurn[]) {
  const dir = mkdtempSync(join(tmpdir(), "ergando-waits-"));
  const reg = await makeTestRegistry();
  const requests: ModelCallOptions[] = [];
  const model = async (o: ModelCallOptions): Promise<ModelTurn> => {
    requests.push(structuredClone(o));
    return answers[requests.length - 1] ?? endTurn("Ergebnis: fertig.");
  };
  const deps: RunnerDeps = { mail: new FakeMailAdapter(join(dir, "mailbox")), store: reg.store, ablageRoot: join(dir, "ablage"), model: "test-model", log: () => {}, callModel: model };
  return {
    store: reg.store as StateStore,
    requests,
    /** A runner, as a process would have one (a new one is a restart) */
    runner: () => new Runner(deps, tools()),
    cleanup: async () => {
      await reg.cleanup();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const itemOf = (j: Job, msg: MailMessage): IncomingItem => mailToItem(j.effective.source, msg.folder, msg);

function lastUser(o: ModelCallOptions): string {
  return JSON.stringify(o.messages[o.messages.length - 1]?.content ?? "");
}

test("Wecker: ein Lauf schläft eine Stunde ohne Modellaufruf und wird genau einmal geweckt, auch nach einem Neustart", async () => {
  const e = await env([sleepTurn({ after: "60m", note: "Dann im Postfach nachsehen." }), endTurn("Ergebnis: nachgesehen.")]);
  try {
    const job = jobFromAgent(AGENT);
    const msg = mail("m-1");
    const first = await e.runner().processWithItem(job, itemOf(job, msg), msg);
    assert.equal(first.status, "sleeping");
    const run = await e.store.getRun(first.runId!);
    assert.equal(run?.status, "waiting");
    assert.equal(run?.current?.step, "wait");
    const [wait] = await e.store.waitsOf(first.runId!);
    assert.ok(wait && wait.state === "open" && wait.note === "Dann im Postfach nachsehen.");
    const due = Date.parse(wait.due_at);
    assert.ok(Math.abs(due - (Date.now() + HOUR)) < 60_000, "in einer Stunde");
    assert.equal(e.requests.length, 1);

    // Not yet: nothing wakes it
    assert.equal(await fireDueWaits(e.store), 0);
    // An hour later, after a restart (a new runner, the same database): it wakes once
    assert.equal(await fireDueWaits(e.store, { now: new Date(due + 1_000) }), 1);
    assert.equal(await fireDueWaits(e.store, { now: new Date(due + 2_000) }), 0, "nicht zweimal");
    const queued = await e.store.getRun(first.runId!);
    assert.equal(queued?.status, "queued");
    const res = await e.runner().runQueued(queued!, job, itemOf(job, msg));
    assert.equal(res.status, "ok");
    assert.equal(e.requests.length, 2, "ein Modellaufruf nach dem Aufwachen, keiner beim Schlafen");
    assert.match(lastUser(e.requests[1]!), /Geweckt \(timer\): Der Wecker ist abgelaufen/);
    assert.match(lastUser(e.requests[1]!), /Deine Notiz: Dann im Postfach nachsehen/);
    const events = await e.store.eventsByRun(first.runId!);
    assert.equal(events.filter((ev) => ev.type === "wait.fired").length, 1);
    assert.equal((await e.store.waitsOf(first.runId!))[0]?.state, "fired");
  } finally {
    await e.cleanup();
  }
});

test("Wecker: eine Nachricht weckt den schlafenden Lauf, er liest den Grund und gleich danach die Nachricht", async () => {
  const e = await env([sleepTurn({ after: "2h" }), endTurn("Ergebnis: gelesen.")]);
  try {
    const job = jobFromAgent(AGENT);
    const msg = mail("m-2");
    const first = await e.runner().processWithItem(job, itemOf(job, msg), msg);
    assert.equal(first.status, "sleeping");
    assert.deepEqual(await e.store.addRunMessage(first.runId!, { from: "Test", text: "Die Ware ist da." }), { accepted: true, n: 1, woke: true });
    const queued = await e.store.getRun(first.runId!);
    assert.equal(queued?.status, "queued", "die Nachricht hat ihn geweckt");
    assert.equal(await fireDueWaits(e.store, { now: new Date(Date.now() + 3 * HOUR) }), 0, "der Wecker kommt nicht mehr");
    await e.runner().runQueued(queued!, job, itemOf(job, msg));
    const blocks = e.requests[1]!.messages[e.requests[1]!.messages.length - 1]!.content as Array<{ type: string; content?: string; text?: string }>;
    assert.deepEqual(blocks.map((b) => b.type), ["tool_result", "text"]);
    assert.match(blocks[0]!.content ?? "", /Geweckt \(message\)/);
    assert.equal(blocks[1]!.text, "Die Ware ist da.");
  } finally {
    await e.cleanup();
  }
});

test("Wecker: zu kurz, zu lang oder ohne Zeit lehnt das Werkzeug ab, und das Modell erfährt es", async () => {
  assert.equal(parseSpan("90m"), 90 * 60_000);
  assert.equal(parseSpan("1.5h"), 1.5 * HOUR);
  assert.equal(parseSpan("PT2H30M"), 2.5 * HOUR);
  assert.equal(parseSpan(45), 45 * 60_000);
  assert.equal(parseSpan("bald"), null);
  const now = Date.parse("2026-12-08T10:00:00.000Z");
  assert.match((planTimer({}, now, HOUR) as { error: string }).error, /Genau eins/);
  assert.match((planTimer({ after: "30s" }, now, HOUR) as { error: string }).error, /Minute/);
  assert.match((planTimer({ after: "2h" }, now, HOUR) as { error: string }).error, /policy.max_wait/);
  assert.deepEqual(planTimer({ at: "2026-12-08T10:30:00Z", note: " ok " }, now, HOUR), { kind: "timer", due_at: "2026-12-08T10:30:00.000Z", deadline: "2026-12-08T10:30:00.000Z", note: "ok" });

  const e = await env([sleepTurn({ after: "9d" }), endTurn("Ergebnis: ohne Warten.")]);
  try {
    const job = jobFromAgent(AGENT);
    const msg = mail("m-3");
    const res = await e.runner().processWithItem(job, itemOf(job, msg), msg);
    assert.equal(res.status, "ok", "kein Schlaf über die Grenze von 7 Tagen");
    assert.match(lastUser(e.requests[1]!), /Länger als 168 Stunden/);
  } finally {
    await e.cleanup();
  }
  // A trigger may shorten the longest sleep, never lengthen it
  const agent = Agent.parse({ ...AGENT, policy: { max_wait: "1d" }, triggers: [{ ...AGENT.triggers[0]!, policy: { max_wait: "2d" } }] });
  const { effective, issues } = effectiveTrigger(agent, agent.triggers[0]!);
  assert.ok(issues.some((i) => i.path === "policy.max_wait"));
  assert.equal(effective.policy.max_wait_ms, 86_400_000);
});

async function connect(app: FastifyInstance): Promise<{ client: Client; close: () => Promise<void> }> {
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const client = new Client({ name: "ergando-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
  return { client, close: () => client.close() };
}

function body(result: unknown): Record<string, unknown> {
  const content = (result as { content: Array<{ type: string; text: string }> }).content;
  return JSON.parse(content[0]?.text ?? "{}") as Record<string, unknown>;
}

test("Wecker über MCP: runs_waits zeigt den Wartepunkt, runs_wake weckt jetzt, ein zweites Mal 409; Abbrechen beendet das Warten für immer", () =>
  withServer(async (rt, app) => {
    const job = jobFromAgent(AGENT);
    const runner = new Runner({ mail: rt.mail, store: rt.store, ablageRoot: rt.ablageRoot, model: "test", log: () => {}, owner: "test", callModel: async () => sleepTurn({ after: "1d" }) }, tools());
    const a = await runner.processWithItem(job, itemOf(job, mail("m-4")), mail("m-4"));
    const b = await runner.processWithItem(job, itemOf(job, mail("m-5")), mail("m-5"));
    assert.deepEqual([a.status, b.status], ["sleeping", "sleeping"]);
    const { client, close } = await connect(app);
    try {
      const waits = body(await client.callTool({ name: "runs_waits", arguments: { id: a.runId } }));
      assert.equal(waits.status, "waiting");
      assert.deepEqual((waits.waits as Array<{ state: string; kind: string }>).map((w) => [w.kind, w.state]), [["timer", "open"]]);
      const woke = body(await client.callTool({ name: "runs_wake", arguments: { id: a.runId } }));
      assert.equal(woke.woken, true);
      assert.equal((await rt.store.getRun(a.runId!))?.status, "queued");
      const fired = (await rt.store.eventsByRun(a.runId!)).find((ev) => ev.type === "wait.fired")?.data as { reason: string; by: string };
      assert.deepEqual([fired.reason, fired.by], ["woken", "Start-Token"]);
      const again = await client.callTool({ name: "runs_wake", arguments: { id: a.runId } });
      assert.equal(again.isError, true);
      assert.match(JSON.stringify(again.content), /not_sleeping/);
    } finally {
      await close();
    }
    // A cancelled sleep never wakes
    const cancelled = await rt.store.requestCancel(b.runId!, { by: "Test" });
    assert.deepEqual(cancelled, { status: "cancelled", outcome: null, now: true });
    assert.equal((await rt.store.waitsOf(b.runId!))[0]?.state, "cancelled");
    assert.equal(await fireDueWaits(rt.store, { now: new Date(Date.now() + 3 * 86_400_000) }), 0);
    assert.equal((await rt.store.getRun(b.runId!))?.status, "cancelled");
  }));
