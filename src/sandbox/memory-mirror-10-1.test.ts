// Access lists and redaction in the sandbox mirror, with a sandbox provider in
// memory: a store's access list decides what lies under /memory (to read for
// one agent, to write for another, not at all for one it does not list), and a
// redacted version reaches the mirror at the next checkpoint: a store to read
// is laid anew, a store to write gets the marker, and a change the sandbox
// made on the redacted content stays a conflict (cause `redacted`), never a
// version. Against Docker itself: src/sandbox/memory-docker.test.ts.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, sha256, type MemoryOrigin } from "../core/memory.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { makeTestRegistry } from "../testing/registry.js";
import { FakeSandboxes } from "../testing/sandbox.js";
import { checkpointMemory, mirrorNotes, type MemoryMirrorData } from "./memory-mirror.js";
import type { SandboxSpec } from "./types.js";
import { Runner, type RunnerDeps } from "../engine/runner.js";
import { jobFromAgent } from "../engine/jobs.js";
import type { ModelTurn } from "../model/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerNotifyTools } from "../tools/notify.js";
import { registerSandboxTools } from "../tools/sandbox.js";
import { registerMemoryTools } from "../tools/memory.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { ArtifactStore } from "../core/artifacts.js";
import { DEMO } from "../scripts/seed-demo-mailbox.js";

const HUMAN: MemoryOrigin = { kind: "api", via: "ui", who: "Start-Token" };
const toolTurn = (id: string, name: string, args: Record<string, unknown>): ModelTurn => ({
  stopReason: "tool_use",
  text: "",
  toolCalls: [{ id, name, args }],
  content: [{ type: "tool_use", id, name: name.replace(/\./g, "__"), input: args }],
  usage: { in: 10, out: 5 },
});
const endTurn = (text: string): ModelTurn => ({ stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 10, out: 5 } });

test("Spiegel mit Zugriffsliste: der Leser bekommt den Store schreibgeschützt, der Schreiber schreibt zurück, ein Fremder sieht ihn nicht", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-mirror101-"));
  const reg = await makeTestRegistry();
  try {
    const { client, db } = (reg.store as MongoStateStore).connection();
    const memory = new MemoryStore(client, db);
    await memory.init();
    await memory.defineStore({ name: "gemeinsam", description: "Gemeinsame Notizen", access: { leser: "read", schreiber: "write" }, by: "test" });
    await memory.write("gemeinsam", "regeln.md", Buffer.from("Rechnungen nur ablegen."), undefined, HUMAN);
    const artifacts = new ArtifactStore(db);
    await artifacts.init();
    const fake = new FakeSandboxes();
    // Every command writes a note into the shared store, as whoever runs it
    fake.handler = (box, opts) => {
      if (opts.command.includes("notiz")) box.files.set("/memory/gemeinsam/notiz.md", Buffer.from(`Notiz von ${box.spec.agent}`));
      return { exit_code: 0 };
    };
    const tools = new ToolRegistry();
    registerNotifyTools(tools);
    registerSandboxTools(tools, join(dir, "ablage"));
    registerMemoryTools(tools);
    const mail = new FakeMailAdapter(join(dir, "mailbox"));
    const run = async (agent: string, access: "read" | "write", mailId: string) => {
      const msg = { ...structuredClone(DEMO.find((d) => d.id === "m-001")!), id: mailId };
      await mail.seed(msg);
      const systems: string[] = [];
      const answers = [toolTurn("tu_1", "sandbox.exec", { command: "python3 notiz.py" }), endTurn("Ergebnis: fertig.")];
      let n = 0;
      const deps: RunnerDeps = {
        mail,
        store: reg.store,
        ablageRoot: join(dir, "ablage"),
        model: "test-model",
        log: () => {},
        memory,
        callModel: async (o) => {
          systems.push(o.system);
          return answers[n++]!;
        },
        sandbox: { provider: () => fake, reason: () => null, caps: { maxCpus: 2, maxMemoryBytes: 4 * 1024 ** 3 }, skillFiles: async () => [], artifacts },
      };
      // Each agent saved binding the store to write: the list decides what it gets
      const job = jobFromAgent({
        name: agent,
        description: "Rechnungen",
        tools: ["sandbox.exec"],
        memory: [{ store: "gemeinsam", access }],
        triggers: [{ id: "rechnungen", source: "demo-postfach", match: {}, task: "Notiere." }],
      });
      const res = await new Runner(deps, tools).processMail(job, msg);
      const mirrors = (await reg.store.eventsByRun(res.runId!)).filter((ev) => ev.type === "memory.mirror").map((ev) => ev.data as MemoryMirrorData);
      return { runId: res.runId!, systems, mirrors, box: fake.boxes.get(`agent-${agent}`)! };
    };

    // The reader, saved before the list said "read": the store lies read-only, its note never goes back
    const reader = await run("leser", "write", "m-201");
    assert.match(reader.systems[0] ?? "", /- gemeinsam \(nur lesen\)/);
    assert.ok(fake.readOnly.has("agent-leser:gemeinsam"), "für den Leser schreibgeschützt");
    assert.equal(reader.box.files.get("/memory/gemeinsam/regeln.md")?.toString(), "Rechnungen nur ablegen.");
    assert.deepEqual(reader.mirrors.flatMap((m) => m.written), []);
    assert.deepEqual((await memory.list("gemeinsam")).files.map((f) => f.path), ["regeln.md"]);
    // The writer: its note goes back as a version of its run
    const writer = await run("schreiber", "write", "m-202");
    assert.ok(!fake.readOnly.has("agent-schreiber:gemeinsam"));
    assert.deepEqual(writer.mirrors.flatMap((m) => m.written.map((w) => [w.store, w.path, w.version])), [["gemeinsam", "notiz.md", 1]]);
    assert.deepEqual((await memory.read("gemeinsam", "notiz.md")).file.by, { kind: "run", run: writer.runId, agent: "schreiber" });
    assert.equal((await memory.read("gemeinsam", "notiz.md")).content.toString(), "Notiz von schreiber");
    // One the list does not name: nothing of the store in its sandbox, its note goes nowhere
    const outsider = await run("fremd", "read", "m-203");
    assert.equal(outsider.box.files.get("/memory/gemeinsam/regeln.md"), undefined);
    assert.equal(outsider.box.memory.has("gemeinsam"), false);
    assert.deepEqual(outsider.mirrors.flatMap((m) => m.written), []);
    assert.equal((await memory.read("gemeinsam", "notiz.md")).file.version, 1);
  } finally {
    await reg.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

const SPEC: SandboxSpec = { id: "agent-buchhaltung", agent: "buchhaltung", scope: "agent", cpus: 1, memory_bytes: 1024 ** 3, pids: 256, network: "none", idle_stop_ms: 600_000 };
const RUN: MemoryOrigin = { kind: "run", run: "0193e9d4-0000-7000-8000-000000000101", agent: "buchhaltung" };
const SECRET = "Kontonummer DE02 1203 0000 0000 2020 51";

test("Spiegel und Schwärzen: der Vermerk erreicht die Sandbox beim nächsten Abgleich; eine Änderung auf geschwärztem Inhalt bleibt ein Konflikt", async () => {
  const reg = await makeTestRegistry();
  try {
    const { client, db } = (reg.store as MongoStateStore).connection();
    const memory = new MemoryStore(client, db);
    await memory.init();
    await memory.createStore({ name: "regeln", description: "Regeln", by: "test" });
    await memory.createStore({ name: "notizen", description: "Notizen", by: "test" });
    await memory.write("regeln", "kunde.md", Buffer.from(SECRET), undefined, HUMAN);
    await memory.write("notizen", "offen.md", Buffer.from(SECRET), undefined, HUMAN);
    await memory.write("notizen", "b.md", Buffer.from(`${SECRET}, offen`), undefined, HUMAN);
    const fake = new FakeSandboxes();
    await fake.ensure(SPEC);
    const deps = {
      memory,
      bindings: () => [
        { store: "regeln", access: "read" as const },
        { store: "notizen", access: "write" as const },
      ],
      origin: RUN,
      record: async () => {},
    };
    const checkpoint = () => checkpointMemory(fake, SPEC.id, deps, { fresh: false });
    const file = (path: string) => fake.boxes.get(SPEC.id)!.files.get(path)?.toString("utf8");
    await checkpointMemory(fake, SPEC.id, deps, { fresh: true });
    assert.equal(file("/memory/regeln/kunde.md"), SECRET);
    assert.equal(file("/memory/notizen/offen.md"), SECRET);

    // Both current versions redacted; the sandbox changed none of them: the next checkpoint lays the marker
    const r1 = await memory.redact("regeln", "kunde.md", 1, { reason: "Kontodaten", who: "Start-Token", via: "ui" });
    const r2 = await memory.redact("notizen", "offen.md", 1, { reason: "Kontodaten", who: "Start-Token", via: "ui" });
    const quiet = await checkpoint();
    assert.deepEqual(quiet, { written: [], conflicts: [], refused: [] }, "nichts zurückgeschrieben, kein Konflikt");
    assert.equal(file("/memory/regeln/kunde.md"), r1.marker);
    assert.equal(file("/memory/notizen/offen.md"), r2.marker);
    const manifest = JSON.parse(file("/memory/.ergando/notizen.json") ?? "{}") as { files: Record<string, { version: number; sha256: string }> };
    assert.deepEqual(manifest.files["offen.md"], { version: 1, sha256: sha256(Buffer.from(r2.marker)) }, "dieselbe Version, der Hash des Vermerks");

    // The run changes b.md on what it holds; meanwhile a person redacts the version it changed
    await fake.writeFiles(SPEC.id, "/memory/notizen", [{ path: "b.md", content: Buffer.from(`${SECRET}, bezahlt`) }]);
    const r3 = await memory.redact("notizen", "b.md", 1, { reason: "Kontodaten", who: "Start-Token", via: "rest" });
    const held = await checkpoint();
    assert.deepEqual(held.written, [], "keine neue Version auf geschwärztem Inhalt");
    assert.deepEqual(held.conflicts.map((c) => [c.store, c.path, c.base, c.cause]), [["notizen", "b.md", 1, "redacted"]]);
    const now = await memory.read("notizen", "b.md");
    assert.deepEqual([now.file.version, now.content.toString()], [1, r3.marker]);
    assert.equal(file("/memory/notizen/b.md"), r3.marker, "die Sandbox bekommt den Vermerk");
    const [conflict] = await memory.conflicts("notizen");
    assert.equal(conflict?.cause, "redacted");
    assert.match(mirrorNotes(held, "abc123").join("\n"), /inzwischen geschwärzt; deine Änderung ist nicht gespeichert/);
    // From the marker on, the run writes as always
    await fake.writeFiles(SPEC.id, "/memory/notizen", [{ path: "b.md", content: Buffer.from("Kunde B: bezahlt") }]);
    const after = await checkpoint();
    assert.deepEqual(after.written.map((w) => [w.path, w.version]), [["b.md", 2]]);
  } finally {
    await reg.cleanup();
  }
});
