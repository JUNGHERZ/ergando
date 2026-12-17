// Signals: wait.event puts a run to sleep until a
// signal with its key comes from outside, over runs.signal (REST, MCP) or a
// webhook of the agent's source with signal_key. A signal that came shortly
// before the wait is kept for a day and wakes the run at once; the same signal
// twice counts once; the deadline wakes the run when none comes; a run that
// keeps waking stops at its limit per hour.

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
import { registerWaitTools } from "../tools/wait.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { makeTestRegistry } from "../testing/registry.js";
import { TOKEN, withServer } from "../testing/server.js";
import { mailToItem, type IncomingItem } from "../triggers/types.js";
import type { MailMessage } from "../core/types.js";
import type { StateStore } from "../core/store.js";
import type { WaitFiredData } from "../core/run-log.js";

function agent(name: string, source = "eingang", policy: Record<string, unknown> = {}) {
  return { name, description: name, tools: ["wait.event", "wait.timer", "notify.log"], policy, triggers: [{ id: "t", source, match: { unseen_only: false }, task: "Warte auf das Signal." }] };
}

function mail(id: string): MailMessage {
  return { id, folder: "INBOX", from: "kunde@example.de", to: ["postfach@example.de"], subject: `Auftrag ${id}`, date: "2026-12-08T08:00:00.000Z", bodyText: "Text", seen: false, attachments: [] };
}

const toolTurn = (id: string, name: string, args: Record<string, unknown>): ModelTurn => ({
  stopReason: "tool_use",
  text: "",
  toolCalls: [{ id, name, args }],
  content: [{ type: "tool_use", id, name: name.replace(/\./g, "__"), input: args }],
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

async function env(model: (o: ModelCallOptions, n: number) => Promise<ModelTurn>, store?: StateStore) {
  const dir = mkdtempSync(join(tmpdir(), "ergando-sig-"));
  const reg = store ? undefined : await makeTestRegistry();
  const s = (store ?? reg!.store) as StateStore;
  const requests: ModelCallOptions[] = [];
  const callModel = async (o: ModelCallOptions): Promise<ModelTurn> => {
    requests.push(structuredClone(o));
    return model(o, requests.length);
  };
  const deps: RunnerDeps = { mail: new FakeMailAdapter(join(dir, "mailbox")), store: s, ablageRoot: join(dir, "ablage"), model: "test", log: () => {}, callModel };
  return {
    store: s,
    requests,
    runner: () => new Runner(deps, tools()),
    cleanup: async () => {
      await reg?.cleanup();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const itemOf = (j: Job, msg: MailMessage): IncomingItem => mailToItem(j.effective.source, msg.folder, msg);
const sleepOn = (key: string, deadline = "1d") => toolTurn("tu_e", "wait.event", { key, deadline, note: "Dann liefern." });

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

test("Signal über MCP: es weckt den Lauf des genannten Agenten, ein zweites mit derselben Kennung zählt nicht", () =>
  withServer(async (rt, app) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "eingang", kind: "fake" })).ok);
    for (const name of ["lieferung", "buchung"]) assert.ok((await rt.agentRegistry.saveAgent(agent(name))).ok);
    const e = await env(async (_o, n) => (n <= 2 ? sleepOn("auftrag-17") : endTurn("Ergebnis: geliefert.")), rt.store);
    try {
      const jobA = jobFromAgent(agent("lieferung"));
      const jobB = jobFromAgent(agent("buchung"));
      const a = await e.runner().processWithItem(jobA, itemOf(jobA, mail("m-1")), mail("m-1"));
      const b = await e.runner().processWithItem(jobB, itemOf(jobB, mail("m-2")), mail("m-2"));
      assert.deepEqual([a.status, b.status], ["sleeping", "sleeping"]);
      const { client, close } = await connect(app);
      try {
        const first = body(await client.callTool({ name: "runs_signal", arguments: { agent: "lieferung", key: "auftrag-17", data: '{"bezahlt": true}', id: "zahlung-1" } }));
        assert.deepEqual([first.woke, first.duplicate], [[a.runId], false]);
        const again = body(await client.callTool({ name: "runs_signal", arguments: { agent: "lieferung", key: "auftrag-17", data: "nochmal", id: "zahlung-1" } }));
        assert.deepEqual([again.woke, again.duplicate], [[], true]);
      } finally {
        await close();
      }
      assert.equal((await rt.store.getRun(b.runId!))?.status, "waiting", "der Lauf des anderen Agenten schläft weiter");
      const queued = await rt.store.getRun(a.runId!);
      assert.equal(queued?.status, "queued");
      await e.runner().runQueued(queued!, jobA, itemOf(jobA, mail("m-1")));
      const result = JSON.stringify(e.requests[2]!.messages[e.requests[2]!.messages.length - 1]!.content);
      assert.match(result, /Geweckt \(signal\): Ein Signal von außen ist eingetroffen/);
      assert.match(result, /Signal: auftrag-17/);
      assert.match(result, /DATENBLOCK [0-9a-f]{12} — ZULETZT GESEHENER WERT/);
      assert.match(result, /bezahlt/);
    } finally {
      await e.cleanup();
    }
  }));

test("Signal vor dem Warten: es bleibt liegen und weckt den Lauf sofort, ohne Einschlafen; ohne Signal weckt die Frist", async () => {
  const e = await env(async (_o, n) => (n === 1 || n === 3 ? sleepOn("paket-9") : endTurn("Ergebnis: Paket ist da.")));
  try {
    const job = jobFromAgent(agent("paketdienst"));
    const kept = await e.store.signal({ agents: ["paketdienst"], key: "paket-9", data: "zugestellt", by: "Test" });
    assert.deepEqual(kept, { woke: [], kept: ["paketdienst"], full: [], duplicate: false });
    const res = await e.runner().processWithItem(job, itemOf(job, mail("m-3")), mail("m-3"));
    assert.equal(res.status, "ok", "kein Schlaf: das Signal lag schon bereit");
    assert.equal(e.requests.length, 2);
    assert.match(JSON.stringify(e.requests[1]!.messages[e.requests[1]!.messages.length - 1]!.content), /Geweckt \(signal\)/);
    const types = (await e.store.eventsByRun(res.runId!)).map((ev) => ev.type);
    assert.equal(types.includes("wait.started"), false);
    // A second run does not get the same signal again: it sleeps
    const second = await e.runner().processWithItem(job, itemOf(job, mail("m-4")), mail("m-4"));
    assert.equal(second.status, "sleeping");
  } finally {
    await e.cleanup();
  }
  const d = await env(async (_o, n) => (n === 1 ? sleepOn("nie", "2h") : endTurn("Ergebnis: ohne Signal.")));
  try {
    const job = jobFromAgent(agent("wartender"));
    const run = await d.runner().processWithItem(job, itemOf(job, mail("m-5")), mail("m-5"));
    assert.equal(run.status, "sleeping");
    const [w] = await d.store.waitsOf(run.runId!);
    assert.equal(await fireDueWaits(d.store, { now: new Date(Date.parse(w!.deadline) - 60_000) }), 0, "vor der Frist nichts");
    assert.equal(await fireDueWaits(d.store, { now: new Date(Date.parse(w!.deadline) + 1_000) }), 1);
    const fired = (await d.store.eventsByRun(run.runId!)).find((ev) => ev.type === "wait.fired")?.data as WaitFiredData;
    assert.deepEqual([fired.reason, fired.key], ["deadline", "nie"]);
  } finally {
    await d.cleanup();
  }
});

test("Signal per Webhook: ein Post mit signal_key weckt die Läufe der Agenten dieser Quelle", () =>
  withServer(
    async (rt, app) => {
      assert.ok((await rt.agentRegistry.saveSource({ name: "shop", kind: "webhook", params: { signal_key: "order.id" } })).ok);
      assert.ok((await rt.agentRegistry.saveAgent(agent("versand", "shop"))).ok);
      await rt.triggers.refresh();
      const e = await env(async () => sleepOn("A-17"), rt.store);
      try {
        const job = jobFromAgent(agent("versand", "shop"));
        const item: IncomingItem = { source: "shop", kind: "webhook", id: "wh:shop:start", folder: "hooks/shop", payload: { from: "webhook:shop", to: [], subject: "Bestellung", date: "2026-12-08T08:00:00.000Z", bodyText: "{}", seen: false, attachments: [], meta: {} } };
        const run = await e.runner().processWithItem(job, item);
        assert.equal(run.status, "sleeping");
        const res = await app.inject({ method: "POST", url: "/trigger/webhook/shop", headers: { authorization: "Bearer hook-token" }, payload: { event: "paid", order: { id: "A-17" } } });
        assert.equal(res.statusCode, 202, res.body);
        // The answer names the key only: whether runs slept on it is nobody's business who can post
        assert.deepEqual(res.json<{ signal: unknown }>().signal, { key: "A-17" });
        assert.equal((await rt.store.getRun(run.runId!))?.status, "queued");
      } finally {
        await e.cleanup();
      }
    },
    { TRIGGER_WEBHOOK_ENABLED: "true", WEBHOOK_TOKEN: "hook-token" },
  ));

test("Weckungen je Stunde: ein Lauf, der immer wieder kurz schläft, hört an seiner Grenze auf", async () => {
  const e = await env(async (_o, n) => (n <= 3 ? toolTurn(`tu_${n}`, "wait.timer", { after: "1m" }) : endTurn("Ergebnis: aufgehört.")));
  try {
    const job = jobFromAgent(agent("ungeduldig", "eingang", { max_wakes_per_hour: 2 }));
    const msg = mail("m-6");
    let res = await e.runner().processWithItem(job, itemOf(job, msg), msg);
    for (let i = 0; i < 2; i++) {
      assert.equal(res.status, "sleeping", `Schlaf ${i + 1}`);
      const [w] = (await e.store.waitsOf(res.runId!)).filter((x) => x.state === "open");
      assert.equal(await fireDueWaits(e.store, { now: new Date(Date.parse(w!.due_at) + 1_000) }), 1);
      res = await e.runner().runQueued((await e.store.getRun(res.runId!))!, job, itemOf(job, msg));
    }
    assert.equal(res.status, "ok", "der dritte Schlaf wird abgelehnt");
    assert.match(JSON.stringify(e.requests[3]!.messages[e.requests[3]!.messages.length - 1]!.content), /schon 2-mal geweckt/);
  } finally {
    await e.cleanup();
  }
});
