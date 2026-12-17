// A run with its sandbox on a real Docker: a Python script from a
// skill bundle reads the run's input, writes an Excel file to the output
// folder, and the file comes back as the run's artifact; a cancel ends a
// command at once. Skipped without a Docker (or with ERGANDO_TEST_DOCKER=0).

import { strict as assert } from "node:assert";
import test, { after } from "node:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Docker from "dockerode";
import { DockerEngine, localDockerHost } from "./engine.js";
import { Runner } from "../engine/runner.js";
import { jobFromAgent, type Job } from "../engine/jobs.js";
import type { ModelCallOptions, ModelTurn } from "../model/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerNotifyTools } from "../tools/notify.js";
import { registerSandboxTools } from "../tools/sandbox.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { ArtifactStore } from "../core/artifacts.js";
import { makeTestRegistry } from "../testing/registry.js";
import type { MailMessage } from "../core/types.js";
import type { SandboxOutputData } from "../core/run-log.js";

const host = process.env.ERGANDO_TEST_DOCKER === "0" ? null : localDockerHost();
const docker = host?.startsWith("unix://") ? new Docker({ socketPath: host.slice(7) }) : new Docker();
async function reachable(): Promise<boolean> {
  if (!host) return false;
  try {
    await docker.ping();
    return true;
  } catch {
    return false;
  }
}
const enabled = await reachable();
const skip = enabled ? false : "kein Docker erreichbar (ERGANDO_TEST_DOCKER=0 oder kein Socket)";
const instance = `ergtest-${randomBytes(3).toString("hex")}`;
const engine = new DockerEngine({ ...(host ? { host } : {}), instance, log: () => {}, sweepMs: 3_600_000 });

after(async () => {
  await engine.close();
  if (!enabled) return;
  for (const c of await docker.listContainers({ all: true, filters: { label: [`ergando.instance=${instance}`] } })) {
    await docker.getContainer(c.Id).remove({ force: true }).catch(() => undefined);
  }
  for (const v of (await docker.listVolumes()).Volumes ?? []) if (v.Name.startsWith(`${instance}-`)) await docker.getVolume(v.Name).remove().catch(() => undefined);
});

const SCRIPT = [
  "import os, sys",
  "from openpyxl import Workbook",
  "agenda = open(os.path.join(os.environ['INPUT_DIR'], 'agenda.txt'), encoding='utf-8').read().splitlines()",
  "wb = Workbook(); ws = wb.active; ws.title = 'Protokoll'",
  "ws.append(['Punkt', 'Beschluss'])",
  "for line in agenda: ws.append([line, 'vertagt'])",
  "wb.save(os.path.join(os.environ['OUTPUT_DIR'], 'protokoll.xlsx'))",
  "print(f'{len(agenda)} Punkte, zuerst: {agenda[0]}')",
].join("\n");

const BUNDLE = [
  { path: "SKILL.md", content: Buffer.from("---\nname: protokoll\ndescription: Protokolle aus einer Agenda\n---\n# Protokoll\n") },
  { path: "scripts/make.py", content: Buffer.from(SCRIPT) },
];

function msg(): MailMessage {
  return {
    id: "m-agenda",
    folder: "INBOX",
    from: "sekretariat@example.de",
    to: ["agent@example.de"],
    subject: "Jour fixe",
    date: new Date().toISOString(),
    bodyText: "Bitte das Protokoll.",
    seen: false,
    attachments: [{ filename: "agenda.txt", contentType: "text/plain", size: 40, content: Buffer.from("TOP 1: Begrüßung\nTOP 2: Haushalt\n").toString("base64") }],
  };
}

function job(): Job {
  return {
    ...jobFromAgent({
      name: "protokollant",
      description: "Test",
      instruction: "Du schreibst Protokolle.",
      tools: ["sandbox.exec", "notify.escalate"],
      policy: { forward_recipients: [], allowed_paths: [] },
      sandbox: { memory: "512m" },
      triggers: [{ id: "manuell", source: "manuell", match: {}, task: "Protokoll aus der Agenda." }],
    }),
    skills: [{ name: "protokoll", version: 1, body: "# Protokoll" }],
  };
}

function scripted(turns: ModelTurn[]): { call: (o: ModelCallOptions) => Promise<ModelTurn>; calls: ModelCallOptions[] } {
  const calls: ModelCallOptions[] = [];
  return {
    calls,
    call: async (o) => {
      calls.push({ ...o, messages: structuredClone(o.messages) });
      const next = turns[calls.length - 1];
      if (!next) throw new Error(`kein Durchgang ${calls.length}`);
      return next;
    },
  };
}

const toolTurn = (id: string, tool: string, args: Record<string, unknown>): ModelTurn => ({
  stopReason: "tool_use",
  text: "",
  toolCalls: [{ id, name: tool, args }],
  content: [{ type: "tool_use", id, name: tool.replace(/\./g, "__"), input: args }],
  usage: { in: 100, out: 20 },
});
const endTurn = (text: string): ModelTurn => ({ stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 50, out: 10 } });

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ergando-sbdock-"));
  const reg = await makeTestRegistry();
  const artifacts = new ArtifactStore((reg.store as MongoStateStore).connection().db);
  await artifacts.init();
  const tools = new ToolRegistry();
  registerNotifyTools(tools);
  registerSandboxTools(tools, join(dir, "ablage"));
  const mail = new FakeMailAdapter(join(dir, "mailbox"));
  const deps = {
    mail,
    store: reg.store,
    ablageRoot: join(dir, "ablage"),
    model: "test-model",
    log: () => {},
    sandbox: { provider: () => engine, reason: () => null, caps: { maxCpus: 2, maxMemoryBytes: 4 * 1024 ** 3 }, skillFiles: async () => BUNDLE, artifacts },
  };
  return { reg, artifacts, tools, deps, cleanup: async () => { await reg.cleanup(); rmSync(dir, { recursive: true, force: true }); } };
}

test("Ein Python-Skript aus einem Bündel liest die Eingabe des Laufs und schreibt eine Excel-Datei; sie kommt als Artefakt zurück", { skip }, async () => {
  const env = await setup();
  try {
    const model = scripted([toolTurn("tu_1", "sandbox.exec", { command: "python3 /skills/protokoll/scripts/make.py", timeout: "5m" }), endTurn("Ergebnis: Protokoll geschrieben.")]);
    const res = await new Runner({ ...env.deps, callModel: model.call }, env.tools).processMail(job(), msg());
    assert.equal(res.status, "ok");
    const answer = String((model.calls[1]?.messages[2] as { content: Array<{ content?: unknown }> }).content[0]?.content);
    assert.match(answer, /Exit-Code 0/);
    assert.match(answer, /2 Punkte, zuerst: TOP 1: Begrüßung/);
    const events = await env.reg.store.eventsByRun(res.runId!);
    assert.ok(events.some((e) => e.type === "sandbox.output" && (e.data as SandboxOutputData).text.includes("2 Punkte")));
    const files = await env.artifacts.list(res.runId!);
    assert.deepEqual(files.map((f) => f.path), ["protokoll.xlsx"]);
    const xlsx = await env.artifacts.read(res.runId!, "protokoll.xlsx");
    assert.equal(xlsx?.content.subarray(0, 2).toString(), "PK");
    assert.ok((xlsx?.content.length ?? 0) > 1_000);
  } finally {
    await env.cleanup();
  }
});

test("Ein Abbruch beendet einen Befehl in Docker sofort, samt allem, was er startete", { skip }, async () => {
  const env = await setup();
  try {
    const model = scripted([toolTurn("tu_1", "sandbox.exec", { command: "sleep 120 & sleep 120; wait", timeout: "10m" }), endTurn("nie")]);
    const runner = new Runner({ ...env.deps, callModel: model.call }, env.tools);
    const running = runner.processMail(job(), msg());
    // Once the command runs, cancel
    let runId = "";
    for (let i = 0; i < 600 && !runId; i++) {
      const [run] = await env.reg.store.listRuns(5);
      const outputs = run ? (await env.reg.store.eventsByRun(run.run_id)).filter((e) => e.type === "tool.call") : [];
      if (run && outputs.length > 0) runId = run.run_id;
      else await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(runId, "der Befehl begann");
    // The command is under way inside the sandbox (the bracket keeps pgrep from finding its own command line)
    for (let i = 0; i < 100; i++) {
      const ps = await engine.exec("agent-protokollant", { command: "pgrep -c -f 'sleep 12[0]' || true", timeout_ms: 10_000 });
      if (ps.stdout.trim() !== "0") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const started = Date.now();
    await env.reg.store.requestCancel(runId, { by: "Test" });
    runner.cancelLocal(runId);
    const res = await running;
    assert.equal(res.status, "cancelled");
    assert.ok(Date.now() - started < 15_000, `${Date.now() - started} ms`);
    const left = await engine.exec("agent-protokollant", { command: "pgrep -c -f 'sleep 12[0]' || true", timeout_ms: 10_000 });
    assert.equal(left.stdout.trim(), "0");
  } finally {
    await env.cleanup();
  }
});
