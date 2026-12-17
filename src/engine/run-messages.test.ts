// Messages into running runs. A message waits beside its run,
// and the run's worker takes it into the log before its next model request,
// after the results of the last answer; a run about to end that finds a
// message waiting goes on instead. A trigger with delivery join_running puts
// a reply in the same mail thread (or a webhook with the same key) into the
// open run of that conversation; the race "the run ends right now" makes
// exactly one new run. overlap skip drops an item while a run of the trigger
// is open.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { Runner, type RunnerDeps } from "./runner.js";
import { jobFromAgent, agentJobs, type Job } from "./jobs.js";
import { routeInbox } from "./router.js";
import type { Runtime } from "./runtime.js";
import type { ModelCallOptions, ModelTurn } from "../model/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerMailTools } from "../tools/mail.js";
import { registerStorageTools } from "../tools/storage.js";
import { registerNotifyTools } from "../tools/notify.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { makeTestRegistry } from "../testing/registry.js";
import { TOKEN, withServer } from "../testing/server.js";
import { MessagesPending, frameOf, messagesOf, requestOf, type RunMessageData } from "../core/run-log.js";
import { mailToItem, threadOf, type IncomingItem } from "../triggers/types.js";
import type { MailMessage } from "../core/types.js";
import type { StateStore } from "../core/store.js";

const BOX = "korrespondenz";

function mail(id: string, subject: string, extra: Partial<MailMessage> = {}): MailMessage {
  return { id, folder: "INBOX", from: "kunde@example.de", to: ["postfach@example.de"], subject, date: "2026-12-08T08:00:00.000Z", bodyText: `Text von ${id}`, seen: false, attachments: [], ...extra };
}

const AGENT = {
  name: "korrespondenz",
  description: "Beantwortet Anfragen",
  tools: ["notify.log", "mail.forward", "notify.escalate"],
  policy: { forward_recipients: ["team@example.de"] },
  triggers: [{ id: "anfragen", source: BOX, match: { unseen_only: false }, task: "Lies die Anfrage.", delivery: "join_running" }],
};

const turn = (text: string): ModelTurn => ({ stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 10, out: 5 } });

/** A runner on the runtime's store with a scripted model (the runtime's own one answers with the demo heuristic) */
function scriptedRunner(rt: Runtime, model: (o: ModelCallOptions) => Promise<ModelTurn>): Runner {
  const tools = new ToolRegistry();
  registerMailTools(tools);
  registerStorageTools(tools, rt.ablageRoot);
  registerNotifyTools(tools);
  return new Runner({ mail: rt.mail, store: rt.store, ablageRoot: rt.ablageRoot, model: "test", log: () => {}, owner: "test", callModel: model, resolveMail: (n) => rt.triggers.resolveMail(n) }, tools);
}

async function setup(rt: Runtime, agent: Record<string, unknown> = AGENT, source: Record<string, unknown> = { name: BOX, kind: "fake" }): Promise<void> {
  assert.ok((await rt.agentRegistry.saveSource(source)).ok);
  const saved = await rt.agentRegistry.saveAgent(agent);
  assert.ok(saved.ok, JSON.stringify(saved));
  await rt.triggers.refresh();
}

async function route(rt: Runtime): Promise<number> {
  return routeInbox({ inbox: rt.inbox, store: rt.store, log: () => {} }, await rt.agentRegistry.listAgents(), new Map());
}

async function jobOf(rt: Runtime, name: string): Promise<Job> {
  const record = await rt.agentRegistry.getAgent(name);
  assert.ok(record);
  const job = agentJobs(record, new Map()).jobs[0];
  assert.ok(job);
  return job;
}

test("Thread: eine Mail kennt ihren Vorgang aus Message-ID, In-Reply-To und References", () => {
  assert.deepEqual(threadOf({ id: "<c@x>", inReplyTo: "<b@x>", references: ["<a@x>", "<b@x>"] }), ["c@x", "b@x", "a@x"]);
  assert.deepEqual(threadOf({ id: "m-1" }), ["m-1"]);
  const item = mailToItem(BOX, "INBOX", mail("<antwort@x>", "Re: Anfrage", { inReplyTo: " <anfrage@x> " }));
  assert.deepEqual(item.thread, ["antwort@x", "anfrage@x"]);
});

test("Antwort-Mail im selben Thread landet im laufenden Lauf, der sie vor seiner nächsten Anfrage liest", () =>
  withServer(async (rt) => {
    await setup(rt);
    const first = mailToItem(BOX, "INBOX", mail("<anfrage-1@example.de>", "Anfrage Lieferung"));
    await rt.inbox.ingest([first]);
    assert.equal(await route(rt), 1);
    const [run] = await rt.store.listRuns(5);
    assert.ok(run);

    const requests: ModelCallOptions[] = [];
    const reply = mailToItem(BOX, "INBOX", mail("<antwort-1@example.de>", "Re: Anfrage Lieferung", { inReplyTo: "<anfrage-1@example.de>", references: ["<anfrage-1@example.de>"], bodyText: "Bitte an Lager 3 liefern." }));
    const runner = scriptedRunner(rt, async (o) => {
      requests.push(structuredClone(o));
      if (requests.length === 1) {
        // While the model thinks, the reply comes in and is routed
        await rt.inbox.ingest([reply]);
        assert.equal(await route(rt), 0, "kein neuer Lauf für die Antwort");
        return turn("Ergebnis: Anfrage gelesen.");
      }
      return turn("Ergebnis: Antwort berücksichtigt.");
    });
    const item = await rt.inbox.get(first.id);
    const res = await runner.runQueued(run, await jobOf(rt, "korrespondenz"), item!);
    assert.equal(res.status, "ok");
    assert.equal(requests.length, 2, "die Antwort kam zum Ende: der Lauf ging einen Durchgang weiter");
    const lastUser = requests[1]!.messages[requests[1]!.messages.length - 1]!;
    assert.equal(lastUser.role, "user");
    assert.match(JSON.stringify(lastUser.content), /Bitte an Lager 3 liefern/);
    assert.match(JSON.stringify(lastUser.content), /DATENBLOCK [0-9a-f]{12} — E-MAIL/, "die Antwort steht in einem eigenen Datenblock");

    const events = await rt.store.eventsByRun(run.run_id);
    const msg = events.find((e) => e.type === "run.message")?.data as RunMessageData;
    assert.deepEqual([msg.kind, msg.item_id, msg.from], ["item", reply.id, "kunde@example.de"]);
    // The request rebuilt from the log is the one that was sent, byte for byte (the log ends with the last answer)
    assert.deepEqual(requestOf(frameOf(events)!, messagesOf(events)).messages.slice(0, -1), requests[1]!.messages);
    const runs = await rt.store.listRuns(5);
    assert.equal(runs.length, 1, "genau ein Lauf");
    assert.equal(runs[0]?.status, "succeeded");
    assert.equal(runs[0]?.pending_messages, 0);

    // Once the run has ended, the next reply of the thread gets a run of its own
    await rt.inbox.ingest([mailToItem(BOX, "INBOX", mail("<antwort-2@example.de>", "Re: Re: Anfrage", { inReplyTo: "<antwort-1@example.de>" }))]);
    assert.equal(await route(rt), 1);
  }));

test("Rennen „Lauf endet genau jetzt“: die Antwort geht in den Lauf oder bekommt genau einen neuen", () =>
  withServer(async (rt) => {
    await setup(rt);
    const outcomes = { joined: 0, newRun: 0 };
    for (let i = 0; i < 20; i++) {
      const first = mailToItem(BOX, "INBOX", mail(`<frage-${i}@example.de>`, `Frage ${i}`));
      await rt.inbox.ingest([first]);
      await route(rt);
      const run = (await rt.store.listRuns(50)).find((r) => r.item_id === first.id)!;
      const { epoch } = await rt.store.claimRun(run.run_id, "test");
      const reply = mailToItem(BOX, "INBOX", mail(`<antwort-${i}@example.de>`, `Re: Frage ${i}`, { inReplyTo: `<frage-${i}@example.de>` }));
      await rt.inbox.ingest([reply]);
      const [end] = await Promise.allSettled([
        rt.store.appendEvent(run.run_id, epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null, openForMessages: true }),
        route(rt),
      ]);
      const after = await rt.store.getRun(run.run_id);
      const replyRuns = (await rt.store.listRuns(100)).filter((r) => r.item_id === reply.id);
      if (end.status === "fulfilled") {
        // The end came first: the reply has exactly one run of its own, the run ended without it
        assert.equal(after?.status, "succeeded", `#${i}`);
        assert.equal(replyRuns.length, 1, `#${i}: genau ein neuer Lauf`);
        outcomes.newRun++;
      } else {
        // The reply came first: the end was refused, the run goes on and reads it
        assert.ok(end.reason instanceof MessagesPending, `#${i}: ${String(end.reason)}`);
        assert.equal(after?.status, "running", `#${i}`);
        assert.equal(after?.pending_messages, 1, `#${i}`);
        assert.equal(replyRuns.length, 0, `#${i}: kein neuer Lauf`);
        const taken = await rt.store.takeRunMessages(run.run_id, epoch);
        assert.deepEqual(taken.map((e) => (e.data as RunMessageData).item_id), [reply.id]);
        await rt.store.appendEvent(run.run_id, epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null, openForMessages: true });
        outcomes.joined++;
      }
    }
    assert.equal(outcomes.joined + outcomes.newRun, 20);
  }));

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

test("runs.message über MCP: ein offener Lauf nimmt sie an, ein beendeter und ein Fast Path nicht; REST 404", () =>
  withServer(async (rt, app) => {
    await setup(rt);
    await rt.store.createRun({ runId: "run-offen", skill: "korrespondenz/anfragen", agent: "korrespondenz", trigger: "anfragen", itemId: "i-1", mode: "agent" });
    await rt.store.createRun({ runId: "run-fast", skill: "korrespondenz/anfragen", agent: "korrespondenz", trigger: "anfragen", itemId: "i-2", mode: "fast_path" });
    const { client, close } = await connect(app);
    try {
      const sent = body(await client.callTool({ name: "runs_message", arguments: { id: "run-offen", text: "Bitte auch Lager 3 prüfen." } }));
      assert.equal(sent.accepted, true);
      assert.equal(sent.message, 1);
      assert.equal((sent.run as { pending_messages: number }).pending_messages, 1);
      // A cancel ends it: the message goes into its log, unread
      await rt.store.requestCancel("run-offen", { by: "Test" });
      const events = await rt.store.eventsByRun("run-offen");
      const msg = events.find((e) => e.type === "run.message")?.data as RunMessageData;
      assert.deepEqual([msg.text, msg.from, msg.unread], ["Bitte auch Lager 3 prüfen.", "Start-Token", true]);
      assert.ok(events.findIndex((e) => e.type === "run.message") < events.findIndex((e) => e.type === "run.status" && (e.data as { to?: string }).to === "cancelled"));
      assert.equal((await rt.store.getRun("run-offen"))?.pending_messages, 0);

      const ended = await client.callTool({ name: "runs_message", arguments: { id: "run-offen", text: "Noch etwas" } });
      assert.equal(ended.isError, true);
      assert.match(JSON.stringify(ended.content), /run_ended/);
      const fast = await client.callTool({ name: "runs_message", arguments: { id: "run-fast", text: "Hallo" } });
      assert.equal(fast.isError, true);
      assert.match(JSON.stringify(fast.content), /not_agent_rail/);
    } finally {
      await close();
    }
    const missing = await app.inject({ method: "POST", url: "/api/runs/gibt-es-nicht/message", headers: { authorization: `Bearer ${TOKEN}` }, payload: { text: "x" } });
    assert.equal(missing.statusCode, 404);
    const empty = await app.inject({ method: "POST", url: "/api/runs/run-fast/message", headers: { authorization: `Bearer ${TOKEN}` }, payload: { text: "   " } });
    assert.equal(empty.statusCode, 400);
  }));

test("Store: das Ende wartet auf Nachrichten, ein Item geht je Agent nur einmal in einen Lauf", async () => {
  const reg = await makeTestRegistry();
  const store: StateStore = reg.store;
  try {
    await store.createRun({ runId: "r-1", skill: "a/t", agent: "a", trigger: "t", itemId: "item-1", mode: "agent", attempt: 1, threadKeys: ["mail:box:x"] });
    const { epoch } = await store.claimRun("r-1", "test");
    assert.deepEqual(await store.addRunMessage("r-1", { from: "Test", text: "eins" }), { accepted: true, n: 1 });
    const seqBefore = (await store.getRun("r-1"))!.seq;
    await assert.rejects(store.appendEvent("r-1", epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null, openForMessages: true }), MessagesPending);
    assert.equal((await store.getRun("r-1"))!.seq, seqBefore, "nichts geschrieben");

    // An item of the conversation joins once; again it answers the same run
    const join = { agent: "a", itemId: "item-2", keys: ["mail:box:y", "mail:box:x"], from: "kunde@example.de", text: "zwei" };
    assert.deepEqual(await store.joinRun(join), { joined: "r-1" });
    assert.deepEqual(await store.joinRun(join), { joined: "r-1" });
    assert.equal((await store.getRun("r-1"))!.pending_messages, 2);
    // Another agent, or another conversation: no run to join
    assert.equal(await store.joinRun({ ...join, agent: "b" }), null);
    assert.equal(await store.joinRun({ ...join, itemId: "item-3", keys: ["mail:box:z"] }), null);
    // The item has its own run for the agent: routed, it does not join
    assert.deepEqual(await store.joinRun({ ...join, itemId: "item-1" }), { routed: true });
    // An item that joined does not get a run of its own for that agent
    await assert.rejects(store.createRun({ runId: "r-2", skill: "a/t", agent: "a", trigger: "t", itemId: "item-2", mode: "agent", attempt: 1 }), /item-2/);

    const taken = await store.takeRunMessages("r-1", epoch);
    assert.deepEqual(taken.map((e) => (e.data as RunMessageData).text), ["eins", "zwei"]);
    assert.equal((await store.getRun("r-1"))!.pending_messages, 0);
    assert.deepEqual(await store.takeRunMessages("r-1", epoch), [], "nichts zweimal");
    await store.appendEvent("r-1", epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null, openForMessages: true });
    assert.deepEqual(await store.addRunMessage("r-1", { from: "Test", text: "zu spät" }), { accepted: false, status: "succeeded", reason: "ended" });
    assert.equal(await store.addRunMessage("gibt-es-nicht", { from: "Test", text: "x" }), null);

    // An escalated end does not go on: what waits goes into the log unread
    await store.createRun({ runId: "r-3", skill: "a/t", agent: "a", trigger: "t", itemId: "item-4", mode: "agent", attempt: 1 });
    const c3 = await store.claimRun("r-3", "test");
    await store.addRunMessage("r-3", { from: "Test", text: "kommt zu spät" });
    const end = await store.appendEvent("r-3", c3.epoch, { type: "run.status", data: {}, status: "succeeded", outcome: "escalated" });
    assert.deepEqual(end.unread?.map((e) => [(e.data as RunMessageData).text, (e.data as RunMessageData).unread]), [["kommt zu spät", true]]);
    assert.equal(end.seq, end.unread![0]!.seq + 1, "die Nachricht steht vor dem Ende");
    assert.equal(await store.hasOpenRun("a", "t"), false);
  } finally {
    await reg.cleanup();
  }
});

/** A runner on its own test store, with a scripted model */
async function runnerEnv(model: (o: ModelCallOptions) => Promise<ModelTurn>) {
  const dir = mkdtempSync(join(tmpdir(), "ergando-messages-"));
  const reg = await makeTestRegistry();
  const mailbox = new FakeMailAdapter(join(dir, "mailbox"));
  const tools = new ToolRegistry();
  registerMailTools(tools);
  registerStorageTools(tools, join(dir, "ablage"));
  registerNotifyTools(tools);
  const deps: RunnerDeps = { mail: mailbox, store: reg.store, ablageRoot: join(dir, "ablage"), model: "test-model", log: () => {}, callModel: model };
  return {
    dir,
    store: reg.store,
    mailbox,
    runner: new Runner(deps, tools),
    cleanup: async () => {
      await reg.cleanup();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function itemOf(j: Job, msg: MailMessage): IncomingItem {
  return mailToItem(j.effective.source, msg.folder, msg);
}

test("Eine Nachricht an einen wartenden Lauf wartet mit ihm und steht nach dem Freigeben hinter dem Ergebnis des Werkzeugs", async () => {
  const requests: ModelCallOptions[] = [];
  const answers: ModelTurn[] = [
    { stopReason: "tool_use", text: "", toolCalls: [{ id: "tu_1", name: "mail.forward", args: { to: "team@example.de" } }], content: [{ type: "tool_use", id: "tu_1", name: "mail__forward", input: { to: "team@example.de" } }], usage: { in: 10, out: 5 } },
    turn("Ergebnis: weitergeleitet."),
  ];
  const env = await runnerEnv(async (o) => {
    requests.push(structuredClone(o));
    return answers[requests.length - 1]!;
  });
  try {
    const job = jobFromAgent({ ...AGENT, policy: { ...AGENT.policy, approval: ["mail.forward"] } });
    const msg = mail("m-1", "Anfrage");
    await env.mailbox.seed(msg);
    const first = await env.runner.processWithItem(job, itemOf(job, msg), msg);
    assert.equal(first.status, "waiting");
    assert.deepEqual(await env.store.addRunMessage(first.runId!, { from: "Test", text: "Achtung: Team ist heute im Lager." }), { accepted: true, n: 1 });
    await env.store.decideApproval(first.runId!, { decision: "approved", by: "Test", channel: "rest" });
    const queued = (await env.store.queuedRuns(5))[0]!;
    const res = await env.runner.runQueued(queued, job, itemOf(job, msg));
    assert.equal(res.status, "ok");
    assert.equal(requests.length, 2);
    const lastUser = requests[1]!.messages[requests[1]!.messages.length - 1]!;
    const blocks = lastUser.content as Array<{ type: string; text?: string }>;
    assert.deepEqual(blocks.map((b) => b.type), ["tool_result", "text"], "die Nachricht steht hinter dem Ergebnis, im selben Zug");
    assert.equal(blocks[1]?.text, "Achtung: Team ist heute im Lager.");
    // Earlier messages are unchanged: the first request's turn is a prefix of the second
    assert.deepEqual(requests[1]!.messages.slice(0, requests[0]!.messages.length), requests[0]!.messages);
  } finally {
    await env.cleanup();
  }
});

test("Eine Nachricht an einen Lauf, der noch wartet, steht in seiner ersten Anfrage hinter dem Item", async () => {
  const requests: ModelCallOptions[] = [];
  const env = await runnerEnv(async (o) => {
    requests.push(structuredClone(o));
    return turn("Ergebnis: gelesen.");
  });
  try {
    const job = jobFromAgent(AGENT);
    const msg = mail("m-2", "Anfrage");
    await env.store.createRun({ runId: "r-q", skill: job.label, agent: job.agent, trigger: job.trigger, itemId: msg.id, mode: "agent" });
    await env.store.addRunMessage("r-q", { from: "Test", text: "Kurz halten." });
    const queued = (await env.store.queuedRuns(5))[0]!;
    const res = await env.runner.runQueued(queued, job, itemOf(job, msg));
    assert.equal(res.status, "ok");
    assert.equal(requests.length, 1);
    const [only] = requests[0]!.messages;
    const blocks = only!.content as Array<{ type: string; text: string }>;
    assert.equal(blocks.length, 2);
    assert.match(blocks[0]!.text, /DATENBLOCK/);
    assert.equal(blocks[1]!.text, "Kurz halten.");
  } finally {
    await env.cleanup();
  }
});

test("Webhook: dasselbe Feld delivery_key führt in den offenen Lauf; overlap skip lässt Items liegen, solange ein Lauf offen ist", () =>
  withServer(async (rt) => {
    const agent = {
      name: "bestellungen",
      description: "Bestellungen",
      tools: ["notify.log"],
      triggers: [
        { id: "auftrag", source: "shop", delivery: "join_running", delivery_key: "order.id" },
        { id: "takt", source: BOX, match: { unseen_only: false }, overlap: "skip" },
      ],
    };
    assert.ok((await rt.agentRegistry.saveSource({ name: "shop", kind: "webhook" })).ok);
    await setup(rt, agent);
    const hook = (id: string, order: string): IncomingItem => ({
      source: "shop",
      kind: "webhook",
      id,
      folder: "hooks/shop",
      payload: { from: "webhook:shop", to: [], subject: `[webhook:shop] ${id}`, date: "2026-12-08T08:00:00.000Z", bodyText: JSON.stringify({ order: { id: order } }), seen: false, attachments: [], meta: {} },
    });
    await rt.inbox.ingest([hook("wh:shop:1", "A-17")]);
    assert.equal(await route(rt), 1);
    await rt.inbox.ingest([hook("wh:shop:2", "A-17"), hook("wh:shop:3", "B-2")]);
    assert.equal(await route(rt), 1, "A-17 geht in den offenen Lauf, B-2 bekommt einen eigenen");
    const runs = await rt.store.listRuns(10);
    const a17 = runs.find((r) => r.item_id === "wh:shop:1");
    assert.equal(a17?.pending_messages, 1);

    // overlap skip: the second mail waits for nothing, it is dropped while the first run is open
    await rt.inbox.ingest([mailToItem(BOX, "INBOX", mail("m-a", "Takt 1")), mailToItem(BOX, "INBOX", mail("m-b", "Takt 2"))]);
    assert.equal(await route(rt), 1);
    assert.equal((await rt.store.listRuns(10)).filter((r) => r.trigger === "takt").length, 1);
  }));
