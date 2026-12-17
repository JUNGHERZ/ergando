// Approvals: a tool in the agent's policy.approval
// waits for a human before each call. The run goes to waiting_approval and
// frees its lease and its place; runs.approve and runs.deny over REST and MCP
// put it back into the queue, and a worker goes on: the call runs, or the model
// learns of the denial (a fast path ends without the step).

import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { Runner, type RunnerDeps } from "./runner.js";
import { jobFromAgent, type Job } from "./jobs.js";
import { Dispatcher } from "./dispatcher.js";
import type { ModelCallOptions, ModelTurn } from "../model/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerMailTools } from "../tools/mail.js";
import { registerStorageTools } from "../tools/storage.js";
import { registerNotifyTools } from "../tools/notify.js";
import type { FakeMailAdapter } from "../tools/mail-fake.js";
import { FakeMailAdapter as Fake } from "../tools/mail-fake.js";
import { makeTestRegistry } from "../testing/registry.js";
import { TOKEN, withServer } from "../testing/server.js";
import { DEMO } from "../scripts/seed-demo-mailbox.js";
import { effectiveTrigger, checkAgent } from "../registry/narrow.js";
import { Agent } from "../registry/schema.js";
import type { Runtime } from "./runtime.js";
import type { MailMessage } from "../core/types.js";
import type { IncomingItem } from "../triggers/types.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function demoMail(id: string): MailMessage {
  const m = DEMO.find((d) => d.id === id);
  if (!m) throw new Error(`Demo-Mail ${id} fehlt`);
  return structuredClone(m);
}

// Generous: under the load of the whole suite a pass can take seconds; the wait ends as soon as the check holds
async function waitFor(check: () => Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(25);
  }
  throw new Error(`Zeit abgelaufen: ${what}`);
}

const BUCHHALTUNG = {
  name: "buchhaltung",
  description: "Rechnungen",
  tools: ["storage.save_attachments", "mail.forward", "mail.move", "notify.escalate"],
  policy: { forward_recipients: ["buchhaltung@example.de"], allowed_paths: ["rechnungen"], approval: ["mail.forward"] },
  triggers: [{ id: "rechnungen", source: "demo-postfach", match: { from_contains: ["@papeterie-mueller.example"] }, task: "Weiterleiten." }],
};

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

/** The demo mailbox with the agent that saves, forwards (with approval) and files invoices */
async function invoiceDesk(rt: Runtime, agent: Record<string, unknown> = BUCHHALTUNG): Promise<FakeMailAdapter> {
  assert.ok((await rt.agentRegistry.saveSource({ name: "demo-postfach", kind: "fake" })).ok);
  const saved = await rt.agentRegistry.saveAgent(agent);
  assert.ok(saved.ok, JSON.stringify(saved));
  await rt.triggers.refresh();
  return rt.triggers.resolveMail("demo-postfach") as FakeMailAdapter;
}

test("Freigaben über MCP: der Lauf wartet vor der Weiterleitung; freigegeben geht sie hinaus, abgelehnt nicht", () =>
  withServer(async (rt, app) => {
    const box = await invoiceDesk(rt);
    await box.seed(demoMail("m-001"));
    await box.seed(demoMail("m-005"));
    rt.scheduler.enqueue({ reason: "test" });
    await waitFor(async () => (await rt.store.listRuns(10)).filter((r) => r.status === "waiting_approval").length === 2, "zwei Läufe warten");
    const runs = await rt.store.listRuns(10);
    for (const r of runs) {
      assert.equal(r.current?.step, "approval");
      assert.equal(r.current?.tool, "mail.forward");
    }
    const sent = join(rt.config.dataDir, "mailbox", "demo-postfach", "_sent_buchhaltung");
    assert.equal(existsSync(sent), false, "nichts ging hinaus");

    const { client, close } = await connect(app);
    try {
      const [first, second] = runs;
      const approved = body(await client.callTool({ name: "runs_approve", arguments: { id: first!.run_id, note: "passt" } }));
      assert.equal(approved.decision, "approved");
      assert.equal(approved.tool, "mail.forward");
      await waitFor(async () => (await rt.store.getRun(first!.run_id))?.status === "succeeded", "der freigegebene Lauf endet");
      assert.equal(existsSync(sent), true, "die Weiterleitung ging hinaus");

      const denied = body(await client.callTool({ name: "runs_deny", arguments: { id: second!.run_id, note: "erst klären" } }));
      assert.equal(denied.decision, "denied");
      await waitFor(async () => (await rt.store.getRun(second!.run_id))?.status === "succeeded", "der abgelehnte Lauf endet");
      const events = await rt.store.eventsByRun(second!.run_id);
      const decided = events.find((e) => e.type === "approval.decided")?.data as { decision: string; by: string; note: string; channel: string };
      assert.deepEqual([decided.decision, decided.by, decided.note, decided.channel], ["denied", "Start-Token", "erst klären", "mcp"]);
      const forward = events.filter((e) => e.type === "tool.result").map((e) => e.data as { name: string; ok: boolean; denied?: boolean }).find((r) => r.name === "mail.forward");
      assert.deepEqual([forward?.ok, forward?.denied], [false, true], "die Weiterleitung lief nicht");

      // A run that waits for nothing: 409
      const again = await client.callTool({ name: "runs_approve", arguments: { id: first!.run_id } });
      assert.equal(again.isError, true);
      assert.match(JSON.stringify(again.content), /not_waiting/);
    } finally {
      await close();
    }
  }));

test("Freigaben über REST: ein unbekannter Lauf 404, ein Aufruf, auf den er nicht wartet, 409", () =>
  withServer(async (rt, app) => {
    const box = await invoiceDesk(rt);
    await box.seed(demoMail("m-001"));
    rt.scheduler.enqueue({ reason: "test" });
    await waitFor(async () => (await rt.store.listRuns(5))[0]?.status === "waiting_approval", "der Lauf wartet");
    const [run] = await rt.store.listRuns(5);
    const post = (path: string, payload: Record<string, unknown> = {}) =>
      app.inject({ method: "POST", url: path, headers: { authorization: `Bearer ${TOKEN}`, "accept-language": "de" }, payload });
    assert.equal((await post("/api/runs/gibt-es-nicht/approve")).statusCode, 404);
    const wrong = await post(`/api/runs/${run!.run_id}/approve`, { call_id: "ein-anderer" });
    assert.equal(wrong.statusCode, 409);
    assert.equal(wrong.json<{ code: string }>().code, "not_waiting");
    assert.equal((await rt.store.getRun(run!.run_id))?.status, "waiting_approval", "er wartet weiter");
    const ok = await post(`/api/runs/${run!.run_id}/approve`, { call_id: run!.current!.call });
    assert.equal(ok.statusCode, 200, ok.body);
    await waitFor(async () => (await rt.store.getRun(run!.run_id))?.status === "succeeded", "er endet");
  }));

test("Freigaben: ein wartender Lauf hält keinen Platz im Pool", () =>
  withServer(async (rt) => {
    const box = await invoiceDesk(rt);
    await box.seed(demoMail("m-001"));
    await box.seed(demoMail("m-005"));
    // Collect and route only; the pool works the runs
    await rt.triggers.pollAll(async (items) => {
      await rt.inbox.ingest(items);
    });
    const { routeInbox } = await import("./router.js");
    const skills = new Map((await rt.agentRegistry.listSkills()).map((s) => [s.name, { name: s.name, version: s.version, body: s.body }]));
    await routeInbox({ store: rt.store, inbox: rt.inbox, log: () => {} } as never, await rt.agentRegistry.listAgents(), skills);
    const dispatcher = new Dispatcher({ store: rt.store, runner: rt.runner, agentRegistry: rt.agentRegistry, inbox: rt.inbox, log: () => {}, maxParallel: 1 });
    dispatcher.start();
    await dispatcher.idle();
    await dispatcher.stop();
    const runs = await rt.store.listRuns(10);
    assert.deepEqual(runs.map((r) => r.status), ["waiting_approval", "waiting_approval"], "mit einem Platz kamen beide bis zur Freigabe");
    assert.equal(dispatcher.status().active, 0);
  }));

/** A runner with a scripted model, for the agent rail and the fast path */
async function runnerEnv(model?: (o: ModelCallOptions) => Promise<ModelTurn>) {
  const dir = mkdtempSync(join(tmpdir(), "ergando-approval-"));
  const reg = await makeTestRegistry();
  const mail = new Fake(join(dir, "mailbox"));
  const tools = new ToolRegistry();
  registerMailTools(tools);
  registerStorageTools(tools, join(dir, "ablage"));
  registerNotifyTools(tools);
  const deps: RunnerDeps = { mail, store: reg.store, ablageRoot: join(dir, "ablage"), model: "test-model", log: () => {}, ...(model ? { callModel: model } : {}) };
  return {
    dir,
    reg,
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

test("Freigaben, Agenten-Schiene: abgelehnt erfährt das Modell den Grund und macht ohne die Weiterleitung weiter", async () => {
  const requests: ModelCallOptions[] = [];
  const answers: ModelTurn[] = [
    { stopReason: "tool_use", text: "", toolCalls: [{ id: "tu_1", name: "mail.forward", args: { to: "buchhaltung@example.de" } }], content: [{ type: "tool_use", id: "tu_1", name: "mail__forward", input: { to: "buchhaltung@example.de" } }], usage: { in: 10, out: 5 } },
    { stopReason: "end_turn", text: "Verstanden, ohne Weiterleitung.", toolCalls: [], content: [{ type: "text", text: "Verstanden, ohne Weiterleitung." }], usage: { in: 10, out: 5 } },
  ];
  const env = await runnerEnv(async (o) => {
    requests.push(o);
    return answers[requests.length - 1]!;
  });
  try {
    const job = jobFromAgent(BUCHHALTUNG);
    const msg = demoMail("m-001");
    await env.mail.seed(msg);
    const first = await env.runner.processMail(job, msg);
    assert.equal(first.status, "waiting");
    const run = await env.reg.store.getRun(first.runId!);
    assert.equal(run?.status, "waiting_approval");
    assert.ok(await env.reg.store.decideApproval(run!.run_id, { decision: "denied", by: "Test", note: "Lieferant gesperrt", channel: "rest" }));
    assert.equal((await env.reg.store.getRun(run!.run_id))?.status, "queued");
    const queued = (await env.reg.store.queuedRuns(5))[0]!;
    const res = await env.runner.runQueued(queued, job, itemOf(job, msg));
    assert.equal(res.status, "ok");
    assert.equal(existsSync(join(env.dir, "mailbox", "_sent_buchhaltung")), false);
    // The model's second request carries the denial as the call's result
    assert.match(JSON.stringify(requests[1]?.messages ?? []), /Abgelehnt von Test \(Lieferant gesperrt\)/);
    assert.equal(requests.length, 2);
  } finally {
    await env.cleanup();
  }
});

test("Freigaben, Fast Path: er wartet vor der Weiterleitung; abgelehnt endet der Lauf ohne sie, freigegeben geht sie hinaus", async () => {
  const env = await runnerEnv();
  try {
    const agent = {
      ...BUCHHALTUNG,
      triggers: [{ ...BUCHHALTUNG.triggers[0]!, fast_path: { action: "forward", params: { to: "buchhaltung@example.de", then_mark_seen: false } } }],
    };
    const job = jobFromAgent(agent);
    for (const [id, decision] of [["m-001", "denied"], ["m-005", "approved"]] as const) {
      const msg = demoMail(id);
      await env.mail.seed(msg);
      const first = await env.runner.processMail(job, msg);
      assert.equal(first.status, "waiting", id);
      await env.reg.store.decideApproval(first.runId!, { decision, by: "Test", channel: "rest" });
      const queued = (await env.reg.store.queuedRuns(5)).find((r) => r.run_id === first.runId)!;
      const res = await env.runner.runQueued(queued, job, itemOf(job, msg));
      assert.equal(res.status, "ok", id);
      const run = await env.reg.store.getRun(first.runId!);
      assert.equal(run?.status, "succeeded");
      if (decision === "denied") assert.match(run?.detail ?? "", /nicht freigegeben/);
    }
    const sentDir = join(env.dir, "mailbox", "_sent_buchhaltung");
    assert.equal(existsSync(sentDir), true, "die freigegebene ging hinaus");
  } finally {
    await env.cleanup();
  }
});

test("Freigaben beim Speichern: nur für Werkzeuge des Agenten, und ein Trigger kann welche hinzufügen, keine wegnehmen", () => {
  const base = Agent.parse({ ...BUCHHALTUNG, policy: { ...BUCHHALTUNG.policy, approval: ["mail.forward", "mail.delete_all"] } });
  assert.ok(checkAgent(base).some((i) => i.path === "policy.approval" && i.message.includes("mail.delete_all")));
  const agent = Agent.parse({
    ...BUCHHALTUNG,
    triggers: [{ ...BUCHHALTUNG.triggers[0]!, policy: { approval: ["mail.move"] } }],
  });
  const { effective, issues } = effectiveTrigger(agent, agent.triggers[0]!);
  assert.deepEqual(issues, []);
  assert.deepEqual([...effective.policy.approval].sort(), ["mail.forward", "mail.move"], "die des Agenten bleiben, der Trigger fügt hinzu");
});
