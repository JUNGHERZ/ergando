// Regression tests for runs with a sandbox, as far as they need no Docker:
// results written after a late message are kept, relative paths mean the
// run's folder, uploads are measured before any is taken and capped per token,
// long attachment names are shortened, an upload's key stays out of the live
// stream, a watcher's check keeps the run's network and runs in its folder, the
// local CLI does not count sandbox checks, a new container is staged again,
// folders of ended runs go, an agent's sandbox with a network is another one,
// the public network is the start token's, no sandbox goes without limits, the
// runner's stream keeps characters whole and its header within bounds, text cut
// at a limit stays text, runs.get keeps the model's turns and their numbers,
// and MCP never hands out text with replacement characters. The isolation
// tests against Docker: src/sandbox/review20-docker.test.ts.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Runner, shortName, type RunnerDeps } from "./runner.js";
import { jobFromAgent, type Job } from "./jobs.js";
import { fireDueWaits } from "./waits.js";
import type { ModelCallOptions, ModelTurn } from "../model/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerNotifyTools } from "../tools/notify.js";
import { registerSandboxTools } from "../tools/sandbox.js";
import { registerWaitTools } from "../tools/wait.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { ArtifactStore } from "../core/artifacts.js";
import { artifactUri } from "../core/artifact-links.js";
import { makeTestRegistry, type TestRegistry } from "../testing/registry.js";
import { FakeSandboxes } from "../testing/sandbox.js";
import { TOKEN, withServer } from "../testing/server.js";
import { seedRun } from "../testing/runs.js";
import { DEMO } from "../scripts/seed-demo-mailbox.js";
import type { MailMessage } from "../core/types.js";
import { mailToItem, type IncomingItem } from "../triggers/types.js";
import { sandboxWatcher } from "../sandbox/watch.js";
import { RunSandbox, sandboxSpecOf } from "../sandbox/run.js";
import { RemoteProvider } from "../sandbox/remote.js";
import { buildRunnerServer, skippedHeader } from "../runner/server.js";
import { isSandboxId, type SandboxSpec } from "../sandbox/types.js";
import { parseAgent } from "../registry/index.js";

type Json = Record<string, unknown>;
const auth = { authorization: `Bearer ${TOKEN}` };

// ---------- A runner with a sandbox in memory (as in sandbox-run.test.ts) ----------

interface Env {
  dir: string;
  reg: TestRegistry;
  fake: FakeSandboxes;
  artifacts: ArtifactStore;
  tools: ToolRegistry;
  deps: RunnerDeps;
  msg: MailMessage;
}

async function setup(): Promise<Env> {
  const dir = mkdtempSync(join(tmpdir(), "ergando-r20-"));
  const reg = await makeTestRegistry();
  const { db } = (reg.store as MongoStateStore).connection();
  const artifacts = new ArtifactStore(db);
  await artifacts.init();
  const fake = new FakeSandboxes();
  const tools = new ToolRegistry();
  registerNotifyTools(tools);
  registerWaitTools(tools);
  registerSandboxTools(tools, join(dir, "ablage"));
  const mail = new FakeMailAdapter(join(dir, "mailbox"));
  const msg = structuredClone(DEMO.find((d) => d.id === "m-001")!);
  await mail.seed(msg);
  const deps: RunnerDeps = {
    mail,
    store: reg.store,
    ablageRoot: join(dir, "ablage"),
    model: "test-model",
    log: () => {},
    sandbox: {
      provider: () => fake,
      reason: () => null,
      caps: { maxCpus: 2, maxMemoryBytes: 4 * 1024 ** 3 },
      skillFiles: async () => [],
      artifacts,
    },
  };
  return { dir, reg, fake, artifacts, tools, deps, msg };
}

async function cleanup(env: Env): Promise<void> {
  await env.reg.cleanup();
  rmSync(env.dir, { recursive: true, force: true });
}

function agent(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "protokollant",
    description: "Test",
    instruction: "Du schreibst Protokolle.",
    tools: ["sandbox.exec", "sandbox.files", "wait.until", "notify.escalate"],
    policy: { forward_recipients: [], allowed_paths: [] },
    ...over,
    triggers: [{ id: "protokolle", source: "demo-postfach", match: {}, task: "Protokoll schreiben." }],
  };
}

const job = (over: Record<string, unknown> = {}): Job => jobFromAgent(agent(over));
const itemOf = (j: Job, msg: MailMessage): IncomingItem => mailToItem(j.effective.source, msg.folder, msg);

function toolTurn(id: string, tool: string, args: Record<string, unknown>): ModelTurn {
  return { stopReason: "tool_use", text: "", toolCalls: [{ id, name: tool, args }], content: [{ type: "tool_use", id, name: tool.replace(/\./g, "__"), input: args }], usage: { in: 100, out: 20 } };
}

function endTurn(text: string): ModelTurn {
  return { stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 50, out: 10 } };
}

async function call(app: FastifyInstance, method: "GET" | "POST" | "PUT", url: string, body?: Json, headers: Record<string, string> = auth) {
  const res = await app.inject({ method, url, headers, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, json: res.json<Json>() };
}

// ---------- Runs ----------

test("was nach einer späten Nachricht nach output/ kommt, wird am echten Ende noch eingesammelt", async () => {
  const env = await setup();
  try {
    const runId = "r-spaet";
    env.fake.handler = (box, opts) => {
      box.files.set(`${opts.env!.OUTPUT_DIR}/${opts.command}.txt`, Buffer.from(opts.command));
      return { exit_code: 0 };
    };
    let n = 0;
    const callModel = async (_o: ModelCallOptions): Promise<ModelTurn> => {
      n += 1;
      if (n === 1) return toolTurn("tu_1", "sandbox.exec", { command: "eins" });
      if (n === 2) {
        // The model ends, and right then a human writes to the run: the end is refused, the run goes on
        await env.reg.store.addRunMessage(runId, { from: "Test", text: "Bitte auch zwei." });
        return endTurn("Fertig.");
      }
      if (n === 3) return toolTurn("tu_2", "sandbox.exec", { command: "zwei" });
      return endTurn("Jetzt fertig.");
    };
    const j = job();
    await env.reg.store.createRun({ runId, skill: j.label, agent: j.agent, trigger: j.trigger, itemId: env.msg.id, mode: "agent" });
    const res = await new Runner({ ...env.deps, callModel }, env.tools).runQueued((await env.reg.store.queuedRuns(5))[0]!, j, itemOf(j, env.msg));
    assert.equal(res.status, "ok");
    assert.equal(n, 4);
    assert.deepEqual((await env.artifacts.list(runId)).map((a) => a.path).sort(), ["eins.txt", "zwei.txt"]);
  } finally {
    await cleanup(env);
  }
});

test("ein Anhang mit sehr langem Namen kommt gekürzt in die Sandbox, mit seiner Endung", async () => {
  assert.equal(shortName("kurz.pdf"), "kurz.pdf");
  const long = `${"Übersicht der Maßnahmen für Grünflächen ".repeat(7)}.pdf`;
  const short = shortName(long);
  assert.ok(Buffer.byteLength(short) <= 200, `${Buffer.byteLength(short)} Bytes`);
  assert.ok(short.endsWith("….pdf"), short);
  const env = await setup();
  try {
    env.msg.attachments = [{ filename: long, contentType: "application/pdf", size: 4, content: Buffer.from("%PDF").toString("base64") }];
    let staged: string[] = [];
    env.fake.handler = (box, opts) => {
      staged = [...box.files.keys()].filter((k) => k.startsWith(opts.env!.INPUT_DIR!));
      return { exit_code: 0 };
    };
    const model = [toolTurn("tu_1", "sandbox.exec", { command: "ls input" }), endTurn("ok")];
    let i = 0;
    const res = await new Runner({ ...env.deps, callModel: async () => model[i++]! }, env.tools).processMail(job(), env.msg);
    assert.equal(res.status, "ok");
    assert.equal(staged.length, 1);
    assert.ok(staged[0]!.endsWith("….pdf"));
  } finally {
    await cleanup(env);
  }
});

test("ein Wächter prüft mit dem engeren Netz von Lauf und Agent, im Ordner des Laufs", async () => {
  const fake = new FakeSandboxes();
  const reg = await makeTestRegistry();
  try {
    assert.ok((await reg.registry.saveSource({ name: "demo-postfach", kind: "fake" })).ok);
    assert.ok((await reg.registry.saveAgent(agent({ policy: { forward_recipients: [], allowed_paths: [], network: "public" } }))).ok);
    const run = { run_id: "0193-run-w", agent: "protokollant", trigger: "protokolle" } as never;
    const check = sandboxWatcher({ provider: () => fake, reason: () => null, agent: (n) => reg.registry.getAgent(n), caps: { maxCpus: 2, maxMemoryBytes: 4 * 1024 ** 3 } });
    fake.handler = () => ({ exit_code: 0, stdout: "fertig\n" });
    // The run fell asleep without a network: the agent's public one now does not reach the check
    await check(run, { command: "test -f output/fertig && echo fertig", network: "none" });
    assert.equal(fake.boxes.get("agent-protokollant")?.spec.network, "none");
    assert.equal(fake.boxes.has("agent-protokollant--net"), false);
    assert.equal(fake.commands.at(-1)?.cwd, "/home/agent/work/0193-run-w");
    // A run with the network, the agent with it: its own sandbox with the network
    await check(run, { command: "echo da", network: "public" });
    assert.equal(fake.boxes.get("agent-protokollant--net")?.spec.network, "public");
    // A wait from before 0.4.6 knows no network: none
    await check(run, { command: "echo da" });
    assert.equal(fake.commands.at(-1)?.id, "agent-protokollant");
  } finally {
    await reg.cleanup();
  }
});

test("ohne Sandbox-Prüfung im Prozess (lokale CLI) zählt ein Sandbox-Wächter weder Prüfung noch Fehlschlag", async () => {
  const env = await setup();
  try {
    const model = [toolTurn("tu_w", "wait.until", { check: "sandbox", command: "test -f output/x && echo da", every: "1m", deadline: "1d" }), endTurn("ok")];
    let i = 0;
    const res = await new Runner({ ...env.deps, callModel: async () => model[i++]! }, env.tools).processMail(job(), env.msg);
    assert.equal(res.status, "sleeping");
    const [before] = await env.reg.store.waitsOf(res.runId!);
    assert.deepEqual(before?.check, { kind: "sandbox", command: "test -f output/x && echo da", network: "none" });
    for (let round = 0; round < 6; round++) {
      const [w] = await env.reg.store.waitsOf(res.runId!);
      assert.equal(await fireDueWaits(env.reg.store, { now: new Date(Date.parse(w!.due_at) + 1_000) }), 0);
    }
    const [after] = await env.reg.store.waitsOf(res.runId!);
    assert.equal(after?.checks, before?.checks, "keine Prüfung gezählt");
    assert.equal(after?.failures ?? 0, 0, "kein Fehlschlag");
    assert.equal((await env.reg.store.getRun(res.runId!))?.status, "waiting", "der Lauf schläft weiter");
  } finally {
    await cleanup(env);
  }
});

test("ein neuer Container wird neu bestückt; Ordner beendeter Läufe gehen beim Öffnen", async () => {
  const fake = new FakeSandboxes();
  const runId = "0193a4b2-7c1d-7e00-8000-0123456789ab";
  const old = "0193a4b2-7c1d-7e00-8000-00000000aaaa";
  const open = "0193a4b2-7c1d-7e00-8000-00000000bbbb";
  const spec: SandboxSpec = sandboxSpecOf({ agent: "protokollant", runId, network: "none", caps: { maxCpus: 2, maxMemoryBytes: 4 * 1024 ** 3 } });
  await fake.ensure(spec);
  const box = fake.boxes.get(spec.id)!;
  box.files.set(`/home/agent/work/${old}/input/fremd.pdf`, Buffer.from("alt"));
  box.files.set(`/home/agent/work/${open}/input/laufend.pdf`, Buffer.from("offen"));
  box.files.set("/home/agent/notizen.md", Buffer.from("bleibt"));
  const rs = new RunSandbox({
    provider: fake,
    reason: null,
    runId,
    spec: async () => spec,
    skills: async () => [],
    inputs: () => [{ path: "auftrag.pdf", content: Buffer.from("%PDF") }],
    ended: async (ids) => new Set(ids.filter((id) => id === old)),
  });
  await rs.open();
  const files = (id: string) => [...fake.boxes.get(id)!.files.keys()];
  assert.ok(!files(spec.id).some((k) => k.includes(old)), "der Ordner eines beendeten Laufs ist weg");
  assert.ok(files(spec.id).some((k) => k.includes(open)), "der eines offenen bleibt");
  assert.ok(files(spec.id).includes("/home/agent/notizen.md"));
  assert.ok(files(spec.id).includes(`/home/agent/work/${runId}/input/auftrag.pdf`));
  // Deleted by a human during the run: the next open makes it anew and lays the inputs again
  await fake.remove(spec.id);
  await new Promise((r) => setTimeout(r, 5));
  await rs.open();
  assert.ok(files(spec.id).includes(`/home/agent/work/${runId}/input/auftrag.pdf`), "neu bestückt");
  // At the end the run's folder goes, the agent's sandbox stays
  await rs.discard();
  assert.ok(!files(spec.id).some((k) => k.includes(runId)));
  assert.ok(fake.boxes.has(spec.id));
});

// ---------- Ids, limits, rights ----------

test("die Sandbox eines Agenten mit Netz ist eine eigene; Grenzen haben Untergrenzen", async () => {
  const caps = { maxCpus: 2, maxMemoryBytes: 4 * 1024 ** 3 };
  const none = sandboxSpecOf({ agent: "a-b", runId: "r", network: "none", caps });
  const pub = sandboxSpecOf({ agent: "a-b", runId: "r", network: "public", caps });
  assert.equal(none.id, "agent-a-b");
  assert.equal(pub.id, "agent-a-b--net");
  assert.ok(isSandboxId(pub.id));
  assert.equal(sandboxSpecOf({ agent: "a", runId: "0193-x", sandbox: { scope: "run" }, network: "public", caps }).id, "run-0193-x");
  // Floors: below them a save fails; the spec never goes under them
  const bad = parseAgent(agent({ sandbox: { memory: "0m", cpus: 0.01 } }));
  assert.equal(bad.ok, false);
  const issues = JSON.stringify((bad as { issues?: unknown }).issues);
  assert.match(issues, /sandbox\.memory/);
  assert.match(issues, /sandbox\.cpus/);
  assert.equal(sandboxSpecOf({ agent: "a", runId: "r", sandbox: { memory: "1k", scope: "agent" } as never, network: "none", caps }).memory_bytes, 64 * 1024 ** 2);
});

test("das öffentliche Netz für eine Sandbox gibt nur das Start-Token", () =>
  withServer(async (_rt, app) => {
    assert.equal((await call(app, "POST", "/api/sources", { source: { name: "demo-postfach", kind: "fake" } })).status, 200);
    const client = await call(app, "POST", "/api/tokens", { name: "n8n" });
    const as = { authorization: `Bearer ${String(client.json.token)}` };
    const pub = { ...agent({ policy: { forward_recipients: [], allowed_paths: [], network: "public" } }), name: "mitnetz" };
    const denied = await call(app, "POST", "/api/agents", { agent: pub }, as);
    assert.equal(denied.status, 403);
    assert.equal(denied.json.code, "forbidden");
    // Through a trigger too
    const viaTrigger = { ...agent(), name: "pertrigger", triggers: [{ id: "t", source: "demo-postfach", match: {}, policy: { network: "public" } }] };
    assert.equal((await call(app, "POST", "/api/agents", { agent: viaTrigger }, as)).status, 403);
    // Without the network the client token creates it; the start token gives the network
    assert.equal((await call(app, "POST", "/api/agents", { agent: { ...agent(), name: "ohnenetz" } }, as)).status, 200);
    assert.equal((await call(app, "POST", "/api/agents", { agent: pub })).status, 200);
    assert.equal((await call(app, "PUT", "/api/agents/mitnetz", { agent: pub }, as)).status, 403);
  }));

// ---------- Uploads ----------

test("agents.run misst die Uploads, bevor es einen nimmt; je Token warten höchstens 20", () =>
  withServer(async (_rt, app) => {
    assert.equal((await call(app, "POST", "/api/sources", { source: { name: "hand", kind: "manual" } })).status, 200);
    const created = await call(app, "POST", "/api/agents", {
      agent: { name: "belege", description: "x", tools: ["storage.save_attachments"], policy: { allowed_paths: ["eingang"] }, triggers: [{ id: "u", source: "hand", match: { unseen_only: false }, fast_path: { action: "save_attachments", params: { folder: "eingang" } } }] },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const upload = async (bytes: number): Promise<string> => {
      const made = (await call(app, "POST", "/api/uploads", { filename: "a.bin" })).json as { upload_id: string; url: string };
      const put = await app.inject({ method: "PUT", url: made.url, headers: { "content-type": "application/octet-stream" }, payload: Buffer.alloc(bytes, 1) });
      assert.equal(put.statusCode, 200);
      return made.upload_id;
    };
    const ids = [await upload(4 * 1024 * 1024), await upload(4 * 1024 * 1024), await upload(4 * 1024 * 1024)];
    const tooMuch = await call(app, "POST", "/api/agents/belege/run", { files: { "a.bin": { upload: ids[0] }, "b.bin": { upload: ids[1] }, "c.bin": { upload: ids[2] } } });
    assert.equal(tooMuch.status, 400);
    assert.match(String(tooMuch.json.error), /10485760|10 MB/);
    // Nothing was taken: each can still go into a run
    assert.equal((await call(app, "POST", "/api/agents/belege/run", { files: { "a.bin": { upload: ids[0] } } })).status, 200);
    // At most 20 wait for one token
    for (let i = 0; i < 18; i++) assert.equal((await call(app, "POST", "/api/uploads", { filename: `x${i}.bin` })).status, 200);
    const full = await call(app, "POST", "/api/uploads", { filename: "zu-viel.bin" });
    assert.equal(full.status, 429);
    assert.equal(full.json.code, "uploads_full");
  }));

test("der Schlüssel einer Upload-Adresse steht nie im Live-Strom, auch nicht bei einem Fehler", () =>
  withServer(async (rt, app) => {
    const made = (await call(app, "POST", "/api/uploads", { filename: "a.bin" })).json as { url: string };
    const key = made.url.split("/").pop()!;
    const lines: string[] = [];
    const off = rt.bus.subscribe((e) => {
      if (e.type === "log") lines.push(String((e.data as { line?: string }).line ?? ""));
    });
    try {
      // The store fails: the server answers 500
      rt.uploads!.check = async () => {
        throw new Error("Datenbank weg");
      };
      const res = await app.inject({ method: "PUT", url: made.url, headers: { "content-type": "text/plain" }, payload: "x" });
      assert.equal(res.statusCode, 500);
      assert.ok(lines.some((l) => l.includes("/upload/…")), JSON.stringify(lines));
      assert.ok(lines.every((l) => !l.includes(key)), "kein Schlüssel im Strom");
    } finally {
      off();
    }
  }));

test("die Dateien eines manuellen Laufs gehen von der Platte, sobald das Item in der Inbox ist", () =>
  withServer(async (rt, app) => {
    assert.equal((await call(app, "POST", "/api/sources", { source: { name: "hand", kind: "manual" } })).status, 200);
    const { ManualQueue } = await import("../triggers/manual.js");
    const { db } = (rt.store as unknown as { connection(): { db: import("mongodb").Db } }).connection();
    const q = new ManualQueue(db, rt.config.dataDir);
    const id = await q.enqueue("hand", { files: [{ filename: "beleg.pdf", data: Buffer.from("%PDF") }] });
    const { readdirSync, existsSync } = await import("node:fs");
    const uploads = join(rt.config.dataDir, "uploads");
    assert.equal(readdirSync(uploads).length, 1);
    // A pass takes the entry, and lets go of it once the item is in the inbox
    assert.deepEqual((await q.claim("hand", "pass-1")).map((d) => d._id), [id]);
    assert.deepEqual(await q.remove([id], "pass-1"), [id]);
    assert.equal(existsSync(uploads) ? readdirSync(uploads).length : 0, 0);
  }));

// ---------- Runner, API, MCP ----------

test("über den Runner bleiben Umlaute ganz, und viele lange übersprungene Namen sprengen keinen Kopf", async () => {
  const token = randomBytes(24).toString("hex");
  const fake = new FakeSandboxes();
  const app = buildRunnerServer({ provider: fake, token, log: () => {} });
  await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const address = app.server.address();
    const url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    const remote = new RemoteProvider({ url, token });
    const spec = sandboxSpecOf({ agent: "a", runId: "r", network: "none", caps: { maxCpus: 2, maxMemoryBytes: 4 * 1024 ** 3 } });
    await remote.ensure(spec);
    const text = "ä€".repeat(400_000);
    fake.handler = () => ({ exit_code: 0, stdout: text });
    let live = "";
    const res = await remote.exec(spec.id, { command: "x", timeout_ms: 10_000, keep_bytes: 4 * 1024 * 1024, onOutput: (_s, t) => (live += t) });
    assert.ok(!res.stdout.includes("�"), "keine Ersatzzeichen im Ergebnis");
    assert.ok(!live.includes("�"), "keine Ersatzzeichen in der Ausgabe");
    // The skipped names fit a header the core takes
    const names = Array.from({ length: 200 }, (_, i) => `${"Überlänge ".repeat(20)}${i}.txt`);
    const header = skippedHeader(names);
    assert.ok(header.length <= 4_200, String(header.length));
    const parsed = JSON.parse(decodeURIComponent(header)) as string[];
    assert.equal(parsed.at(-1), "…");
    assert.ok(parsed.length > 1);
  } finally {
    await app.close();
  }
});

test("eine Textdatei, deren Lesegrenze in einem Zeichen endet, bleibt Text", () =>
  withServer(async (rt, app) => {
    const fake = new FakeSandboxes();
    rt.sandboxes = fake;
    const spec = sandboxSpecOf({ agent: "a", runId: "r", network: "none", caps: { maxCpus: 2, maxMemoryBytes: 4 * 1024 ** 3 } });
    await fake.ensure(spec);
    fake.boxes.get(spec.id)!.files.set("/home/agent/log.txt", Buffer.from("€".repeat(200_000)));
    const res = await call(app, "GET", `/api/sandboxes/${spec.id}/files?path=/home/agent/log.txt&read=true`);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.truncated, true);
    assert.equal(res.json.encoding, "utf8");
  }));

test("runs.get behält die Durchgänge des Modells mit ihren Nummern, auch neben viel Ausgabe", () =>
  withServer(async (rt, app) => {
    const events = [
      { type: "model.response" as const, data: { turn: 1, content: [], stop_reason: "tool_use", usage: { in: 1, out: 1 } } },
      { type: "tool.call" as const, data: { id: "c-1", name: "sandbox.exec", args: { command: "pip install" }, origin: "model" } },
      ...Array.from({ length: 230 }, (_, i) => ({ type: "sandbox.output" as const, data: { call_id: "c-1", stream: "stdout", text: `Zeile ${i}\n` } })),
      { type: "tool.result" as const, data: { id: "c-1", name: "sandbox.exec", args: { command: "pip install" }, ok: true, summary: "Exit-Code 0", origin: "model" } },
      { type: "model.response" as const, data: { turn: 2, content: [], stop_reason: "end_turn", usage: { in: 1, out: 1 } } },
    ];
    await seedRun(rt.store, { runId: "0193-viel", itemId: "0193-viel", agent: "a", trigger: "t", skill: "a/t", agentVersion: 1, mode: "agent", source: "s", subject: "x", events: events as never });
    const res = await call(app, "GET", "/api/runs/0193-viel");
    const rows = res.json.events as Array<{ tool: string; turn?: number }>;
    assert.ok(rows.filter((r) => r.tool === "sandbox.output").length <= 50);
    assert.deepEqual(rows.filter((r) => r.tool === "agent.turn").map((r) => r.turn), [1, 2]);
    assert.ok(rows.some((r) => r.tool === "sandbox.exec"));
  }));

test("MCP gibt Text, der kein UTF-8 ist, als seine Bytes heraus, nie mit Ersatzzeichen", () =>
  withServer(async (rt, app) => {
    const RUN = { runId: "0193-cp", agent: "a", trigger: "t", skill: "a/t", itemId: "manual:x:9", subject: "x", source: "s", mode: "agent" as const };
    await seedRun(rt.store, RUN);
    const cp1252 = Buffer.from([0x4d, 0xfc, 0x6c, 0x6c, 0x65, 0x72, 0x3b, 0x31, 0x0a]);
    await rt.artifacts!.save(RUN.runId, [{ path: "liste.csv", content: cp1252 }]);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const client = new Client({ name: "ergando-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: auth } }));
    try {
      const csv = await client.readResource({ uri: artifactUri(RUN.runId, "liste.csv") });
      const c = csv.contents[0] as { text?: string; blob?: string };
      assert.equal(c.text, undefined);
      assert.deepEqual([...Buffer.from(c.blob ?? "", "base64")], [...cp1252]);
    } finally {
      await client.close();
    }
  }));
