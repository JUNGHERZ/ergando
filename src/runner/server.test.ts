// The runner's API and the provider `runner`: the core talks
// to the runner's sandboxes over HTTP as if they were its own. With a sandbox
// provider in memory behind the API (always), and with the engine on a real
// Docker behind it (skipped without one).

import { strict as assert } from "node:assert";
import test, { after } from "node:test";
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import Docker from "dockerode";
import Fastify, { type FastifyInstance } from "fastify";
import { buildRunnerServer, type RunnerServerOptions } from "./server.js";
import { RemoteProvider } from "../sandbox/remote.js";
import { FakeSandboxes } from "../testing/sandbox.js";
import { DockerEngine, localDockerHost } from "../sandbox/engine.js";
import { SandboxNotFound, SandboxRefusal, SandboxUnavailable, type SandboxProvider, type SandboxSpec } from "../sandbox/types.js";

const TOKEN = randomBytes(24).toString("hex");
const spec: SandboxSpec = { id: "agent-protokollant", agent: "protokollant", scope: "agent", cpus: 1, memory_bytes: 256 * 1024 ** 2, pids: 128, network: "none", idle_stop_ms: 600_000 };

async function serve(provider: SandboxProvider, more: Partial<RunnerServerOptions> = {}): Promise<{ app: FastifyInstance; url: string }> {
  const app = buildRunnerServer({ provider, token: TOKEN, log: () => {}, ...more });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { app, url: `http://127.0.0.1:${port}` };
}

const bearer = { authorization: `Bearer ${TOKEN}` };

/**
 * The answer to a POST that announces a body of this size and sends none of it. Sending a body over the limit races
 * the refusal: the server closes the connection after its 413 (Fastify does, so as not to read on), and a client still
 * sending may get a reset instead of the answer
 */
function announced(url: string, path: string, bytes: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(`${url}${path}`, { method: "POST", headers: { ...bearer, "content-type": "application/json", "content-length": String(bytes) } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
      req.destroy();
    });
    req.on("error", reject);
    req.flushHeaders();
  });
}

test("Der Runner prüft sein Token in konstanter Zeit; /health ohne Token sagt nur, dass er lebt", async () => {
  const { app, url } = await serve(new FakeSandboxes());
  try {
    // Without a token: alive, nothing more (no version, no state of Docker or of the network allowlist)
    const open = await fetch(`${url}/health`);
    assert.equal(open.status, 200);
    assert.deepEqual(await open.json(), { status: "ok" });
    // With the token, as every core asks: version and health
    const health = await fetch(`${url}/health`, { headers: bearer });
    const body = (await health.json()) as { status: string; version: string; health: { ready: boolean } };
    assert.equal(body.status, "ok");
    assert.equal(body.health.ready, true);
    assert.match(body.version, /^\d+\.\d+\.\d+/);
    // A wrong token at /health is a wrong token
    assert.equal((await fetch(`${url}/health`, { headers: { authorization: "Bearer falsch" } })).status, 401);
    assert.equal((await fetch(`${url}/v1/sandboxes`)).status, 401);
    assert.equal((await fetch(`${url}/v1/sandboxes`, { headers: { authorization: "Bearer falsch" } })).status, 401);
    assert.equal((await fetch(`${url}/v1/sandboxes`, { headers: bearer })).status, 200);
    // A path nobody knows tells nobody without the token that it does not exist
    const unknown = await fetch(`${url}/v1/gibt-es-nicht`);
    assert.equal(unknown.status, 401);
    assert.doesNotMatch(await unknown.text(), /gibt-es-nicht|Route/);
    // A wrong token reads as a runner that is not there for the core, and its health says why
    const wrong = new RemoteProvider({ url, token: "x".repeat(48) });
    await assert.rejects(wrong.list(), (err: unknown) => err instanceof SandboxUnavailable && /RUNNER_TOKEN/.test(err.message));
    const said = await wrong.health();
    assert.equal(said.ready, false);
    assert.match(said.detail ?? "", /RUNNER_TOKEN/);
  } finally {
    await app.close();
  }
});

test("Zu viele falsche Tokens von einer Adresse: 429 vor jedem Vergleich, auch für das richtige; hinter dem Proxy zählt die Adresse des Clients", async () => {
  const { app, url } = await serve(new FakeSandboxes(), { trustProxy: 1 });
  try {
    const from = (ip: string, token: string): Promise<Response> => fetch(`${url}/v1/sandboxes`, { headers: { authorization: `Bearer ${token}`, "x-forwarded-for": ip } });
    for (let i = 0; i < 20; i++) assert.equal((await from("198.51.100.7", `falsch-${i}`)).status, 401);
    const blocked = await from("198.51.100.7", TOKEN);
    assert.equal(blocked.status, 429, "auch das richtige Token wartet");
    assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
    // Another client behind the same proxy goes on
    assert.equal((await from("198.51.100.8", TOKEN)).status, 200);
    // A request without a token counts nothing and stays open for /health
    assert.equal((await fetch(`${url}/health`, { headers: { "x-forwarded-for": "198.51.100.7" } })).status, 200);
    // The core says what it is: too many wrong tokens, not a runner that is away
    const remote = new RemoteProvider({ url, token: TOKEN });
    assert.equal((await remote.list()).length, 0, "der Kern selbst (127.0.0.1) ist nicht gesperrt");
  } finally {
    await app.close();
  }
});

test("Ohne RUNNER_TRUST_PROXY zählt die Adresse des Sockets, ein X-Forwarded-For ändert nichts", async () => {
  const { app, url } = await serve(new FakeSandboxes());
  try {
    for (let i = 0; i < 20; i++) await fetch(`${url}/v1/sandboxes`, { headers: { authorization: "Bearer falsch", "x-forwarded-for": `203.0.113.${i}` } });
    assert.equal((await fetch(`${url}/v1/sandboxes`, { headers: { ...bearer, "x-forwarded-for": "203.0.113.200" } })).status, 429);
  } finally {
    await app.close();
  }
});

test("Grenzen des Runners: JSON klein, Dateien groß, Befehle gleichzeitig und ihre gestreamte Ausgabe begrenzt", async () => {
  const fake = new FakeSandboxes();
  const { app, url } = await serve(fake, { maxExecs: 1, streamMax: 64 });
  const remote = new RemoteProvider({ url, token: TOKEN });
  try {
    await remote.ensure(spec);
    // A JSON body over 8 MiB is refused before it is read; files as a tar may be larger
    assert.equal(await announced(url, "/v1/sandboxes/agent-protokollant/files/list", 9 * 1024 * 1024), 413);
    assert.equal((await fetch(`${url}/v1/sandboxes/agent-protokollant/files/list`, { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify({ dir: "/home/agent" }) })).status, 200);
    await remote.writeFiles("agent-protokollant", "/home/agent/gross", [{ path: "daten.bin", content: Buffer.alloc(9 * 1024 * 1024, 7) }]);
    assert.equal(fake.boxes.get("agent-protokollant")!.files.get("/home/agent/gross/daten.bin")?.length, 9 * 1024 * 1024);
    // Output beyond the stream's limit is not sent while the command runs; the result still has the end and the sizes
    fake.handler = (_box, opts) => {
      for (let i = 0; i < 10; i++) opts.onOutput?.("stdout", `zeile ${i} ${"y".repeat(10)}\n`);
      return { exit_code: 0, stdout: "ende\n" };
    };
    const pieces: string[] = [];
    const res = await remote.exec("agent-protokollant", { command: "viel", timeout_ms: 10_000, onOutput: (_s, t) => pieces.push(t) });
    assert.equal(res.exit_code, 0);
    assert.equal(res.stdout, "ende\n");
    assert.ok(Buffer.byteLength(pieces.join("")) <= 64, `gestreamt: ${Buffer.byteLength(pieces.join(""))} Bytes`);
    assert.ok(pieces.length >= 1);
    // One command at a time here: a second one meanwhile is refused, the first one goes on
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    fake.handler = async () => {
      await held;
      return { exit_code: 0, stdout: "fertig\n" };
    };
    const first = remote.exec("agent-protokollant", { command: "warten", timeout_ms: 10_000 });
    await new Promise((r) => setTimeout(r, 50));
    await assert.rejects(remote.exec("agent-protokollant", { command: "noch einer", timeout_ms: 10_000 }), (err: unknown) => err instanceof SandboxRefusal && /schon 1 Befehle/.test(err.message));
    release();
    assert.equal((await first).stdout, "fertig\n");
    // Once it ended, the next one runs
    fake.handler = () => ({ exit_code: 0, stdout: "wieder\n" });
    assert.equal((await remote.exec("agent-protokollant", { command: "danach", timeout_ms: 10_000 })).stdout, "wieder\n");
  } finally {
    await app.close();
  }
});

test("Die Last des Runners: Sandboxen, Befehle, Rechner; ein älterer Runner ohne /v1/load sagt keine", async () => {
  const fake = new FakeSandboxes();
  fake.machine = { cpus: 8, load1: 2.5, memory_total_bytes: 16 * 1024 ** 3, memory_free_bytes: 4 * 1024 ** 3, disk_total_bytes: 100, disk_free_bytes: 40, arch: "arm64" };
  fake.publicNetwork = false;
  const { app, url } = await serve(fake);
  const remote = new RemoteProvider({ url, token: TOKEN });
  try {
    await remote.ensure(spec);
    await remote.ensure({ ...spec, id: "agent-andere", agent: "andere" });
    await remote.stop("agent-andere");
    const load = await remote.load();
    assert.deepEqual(load, { sandboxes: 2, running: 1, commands: 0, cpus: 8, load1: 2.5, memory_total_bytes: 16 * 1024 ** 3, memory_free_bytes: 4 * 1024 ** 3, disk_total_bytes: 100, disk_free_bytes: 40, arch: "arm64" });
    assert.equal((await fetch(`${url}/v1/load`)).status, 401, "nur mit dem Token");
    assert.equal((await remote.health()).public, false, "ob es öffentliches Netz gibt, sagt die Gesundheit");
  } finally {
    await app.close();
  }
  // An older runner knows no /v1/load: no load, no error
  const old = Fastify();
  old.get("/v1/load", async (_req, reply) => reply.code(404).send({ message: "Route GET:/v1/load not found" }));
  await old.listen({ port: 0, host: "127.0.0.1" });
  try {
    const address = old.server.address();
    const before = new RemoteProvider({ url: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`, token: TOKEN });
    assert.equal(await before.load(), null);
  } finally {
    await old.close();
  }
});

test("Über den Runner wie zu Hause: anlegen, Befehle mit Ausgabe, Dateien, Bündel, Einsammeln, Stoppen, Löschen", async () => {
  const fake = new FakeSandboxes();
  const { app, url } = await serve(fake);
  const remote = new RemoteProvider({ url, token: TOKEN });
  try {
    const info = await remote.ensure(spec);
    assert.equal(info.id, "agent-protokollant");
    fake.handler = (_box, opts) => ({ exit_code: 0, stdout: `cwd=${opts.cwd} run=${opts.env?.RUN_ID}\n`, stderr: "warnung\n" });
    const pieces: string[] = [];
    const res = await remote.exec("agent-protokollant", { command: "pwd", cwd: "/home/agent/work/r1", env: { RUN_ID: "r1" }, timeout_ms: 10_000, onOutput: (s, t) => pieces.push(`${s}:${t}`) });
    assert.equal(res.exit_code, 0);
    assert.equal(res.stdout, "cwd=/home/agent/work/r1 run=r1\n");
    assert.deepEqual(pieces, ["stdout:cwd=/home/agent/work/r1 run=r1\n", "stderr:warnung\n"]);
    await remote.writeFiles("agent-protokollant", "/home/agent/work/r1/input", [{ path: "a.txt", content: Buffer.from("hallo") }, { path: "sub/b.bin", content: Buffer.from([0, 255]) }]);
    assert.deepEqual([...fake.boxes.get("agent-protokollant")!.files.get("/home/agent/work/r1/input/sub/b.bin")!], [0, 255]);
    // A command that takes a while is not taken for a caller that went (a request closes when its body was read)
    fake.handler = async (_box, opts) => {
      await new Promise((r) => setTimeout(r, 300));
      return { exit_code: 0, stdout: opts.signal?.aborted ? "abgebrochen\n" : "durchgelaufen\n" };
    };
    const slow = await remote.exec("agent-protokollant", { command: "sleep 0.3", timeout_ms: 10_000 });
    assert.equal(slow.stdout, "durchgelaufen\n");
    const read = await remote.readFile("agent-protokollant", "/home/agent/work/r1/input/a.txt", 3);
    assert.deepEqual([read.content.toString(), read.size, read.truncated], ["hal", 5, true]);
    const listed = await remote.files("agent-protokollant", "/home/agent/work/r1/input", { depth: 2 });
    assert.deepEqual(listed.entries.map((e) => e.path), ["a.txt", "sub", "sub/b.bin"]);
    await remote.stageSkill("agent-protokollant", "protokoll", 2, [{ path: "SKILL.md", content: Buffer.from("# P") }]);
    assert.equal(fake.boxes.get("agent-protokollant")!.skills.get("protokoll"), 2);
    // The memory's mirror: a store to read laid, its manifest, a look, a store to write updated, the store gone
    const box = fake.boxes.get("agent-protokollant")!;
    await remote.stageMemory("agent-protokollant", "regeln", { op: "lay-read", files: [{ path: "lieferanten/m.md", content: Buffer.from("Regel") }] });
    await remote.stageMemory("agent-protokollant", "regeln", { op: "manifest", manifest: Buffer.from('{"v":1}') });
    assert.equal(box.files.get("/memory/regeln/lieferanten/m.md")?.toString(), "Regel");
    assert.equal(box.files.get("/memory/.ergando/regeln.json")?.toString(), '{"v":1}');
    assert.ok(fake.readOnly.has("agent-protokollant:regeln"));
    await remote.stageMemory("agent-protokollant", "regeln", { op: "manifest", manifest: Buffer.from('{"v":2}') });
    assert.equal(box.files.get("/memory/regeln/lieferanten/m.md")?.toString(), "Regel", "nur das Manifest");
    assert.equal(box.files.get("/memory/.ergando/regeln.json")?.toString(), '{"v":2}');
    await remote.stageMemory("agent-protokollant", "notizen", { op: "lay-write" });
    const updated = await remote.stageMemory("agent-protokollant", "notizen", {
      op: "update",
      write: [
        { path: "a.md", content: Buffer.from("A"), expect: "-" },
        { path: "tief/b.bin", content: Buffer.from([0, 255]), expect: "-" },
      ],
      remove: [{ path: "x", raw: Buffer.from([0xff]).toString("base64"), expect: "*" }],
    });
    assert.deepEqual(updated.after?.map((a) => [a.path, a.raw ?? null, a.state.length]), [
      ["x", Buffer.from([0xff]).toString("base64"), 1],
      ["a.md", null, 64],
      ["tief/b.bin", null, 64],
    ]);
    assert.deepEqual([...box.files.get("/memory/notizen/tief/b.bin")!], [0, 255]);
    const survey = await remote.surveyMemory("agent-protokollant", { list: true, verify: ["regeln"] });
    assert.deepEqual(survey.root, { ok: true, detail: "0 755 directory" });
    assert.equal(survey.manifests["regeln"]?.toString(), '{"v":2}', "Manifeste kommen Byte für Byte");
    assert.deepEqual(survey.listed["notizen"]?.entries.map((e) => [e.path, e.type]), [
      ["a.md", "file"],
      ["tief", "dir"],
      ["tief/b.bin", "file"],
    ]);
    assert.equal(survey.verified["regeln"]?.folder, "0:0:555");
    // Only the files asked for come back
    const some = await remote.collectFiles("agent-protokollant", "/memory/notizen", { max_files: 10, max_bytes: 1_000 }, { files: [{ path: "tief/b.bin", size: 2 }] });
    assert.deepEqual(some.files.map((f) => f.path), ["tief/b.bin"]);
    await remote.stageMemory("agent-protokollant", "regeln", { op: "remove" });
    assert.equal(box.files.has("/memory/regeln/lieferanten/m.md"), false);
    assert.equal(box.files.has("/memory/.ergando/regeln.json"), false);
    const collected = await remote.collectFiles("agent-protokollant", "/home/agent/work/r1/input", { max_files: 1, max_bytes: 1_000 });
    assert.deepEqual(collected.files.map((f) => [f.path, f.content.toString()]), [["a.txt", "hallo"]]);
    assert.deepEqual(collected.skipped, ["sub/b.bin"]);
    assert.equal((await remote.list({ agent: "protokollant" })).length, 1);
    assert.equal((await remote.status("agent-protokollant"))?.state, "running");
    assert.equal(await remote.stop("agent-protokollant"), true);
    assert.equal((await remote.status("agent-protokollant"))?.state, "stopped");
    assert.equal(await remote.remove("agent-protokollant"), true);
    assert.equal(await remote.status("agent-protokollant"), null);
    // The engine's errors come back as the same errors
    await assert.rejects(remote.exec("agent-fehlt", { command: "true", timeout_ms: 1_000 }), SandboxNotFound);
    await assert.rejects(remote.status("nicht gültig"), SandboxRefusal);
  } finally {
    await app.close();
  }
});

test("Ein Abbruch erreicht den Befehl im Runner, und sein Ergebnis kommt noch zurück", async () => {
  const fake = new FakeSandboxes();
  const { app, url } = await serve(fake);
  const remote = new RemoteProvider({ url, token: TOKEN });
  try {
    await remote.ensure(spec);
    fake.handler = async (_box, opts) => {
      opts.onOutput?.("stdout", "läuft\n");
      while (!opts.signal?.aborted) await new Promise((r) => setTimeout(r, 10));
      return { exit_code: 137, ended: "cancelled" };
    };
    const control = new AbortController();
    const pieces: string[] = [];
    const running = remote.exec("agent-protokollant", { command: "sleep 100", timeout_ms: 60_000, signal: control.signal, onOutput: (_s, t) => pieces.push(t) });
    for (let i = 0; i < 100 && pieces.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    control.abort();
    const res = await running;
    assert.equal(res.ended, "cancelled");
    assert.equal(res.exit_code, 137);
    assert.deepEqual(pieces, ["läuft\n"]);
  } finally {
    await app.close();
  }
});

test("Ohne Runner sagt der Provider, dass er nicht erreichbar ist", async () => {
  const remote = new RemoteProvider({ url: "http://127.0.0.1:9", token: TOKEN });
  await assert.rejects(remote.ensure(spec), (err: unknown) => err instanceof SandboxUnavailable && /nicht erreichbar/.test(err.message));
  const health = await remote.health();
  assert.equal(health.ready, false);
  assert.equal(health.docker, "unreachable");
});

// ---------- Against Docker ----------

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

test("Mit Docker hinter dem Runner: Ausgabe während des Befehls, Abbruch samt Kindern, eine Datei hin und zurück", { skip }, async () => {
  const { app, url } = await serve(engine);
  const remote = new RemoteProvider({ url, token: TOKEN });
  try {
    await remote.ensure(spec);
    const seen: number[] = [];
    const started = Date.now();
    const res = await remote.exec("agent-protokollant", { command: "for i in 1 2 3; do echo $i; sleep 0.3; done", timeout_ms: 30_000, onOutput: () => seen.push(Date.now() - started) });
    assert.equal(res.stdout, "1\n2\n3\n");
    assert.ok(seen.length >= 2 && seen[0]! < 600, `die erste Zeile kam nach ${seen[0]} ms`);
    const control = new AbortController();
    setTimeout(() => control.abort(), 500);
    const t0 = Date.now();
    const cancelled = await remote.exec("agent-protokollant", { command: "sleep 60 & sleep 60; wait", timeout_ms: 120_000, signal: control.signal });
    assert.equal(cancelled.ended, "cancelled");
    assert.ok(Date.now() - t0 < 10_000);
    const left = await remote.exec("agent-protokollant", { command: "pgrep -c -f 'sleep 6[0]' || true", timeout_ms: 10_000 });
    assert.equal(left.stdout.trim(), "0");
    await remote.writeFiles("agent-protokollant", "/home/agent/out", [{ path: "x.bin", content: Buffer.from([1, 2, 3]) }]);
    const back = await remote.collectFiles("agent-protokollant", "/home/agent/out", { max_files: 10, max_bytes: 1_000 });
    assert.deepEqual(back.files.map((f) => [f.path, [...f.content]]), [["x.bin", [1, 2, 3]]]);
    // The engine's load: its sandboxes, the machine's processors and memory, the architecture as Docker says it
    const load = await remote.load();
    assert.ok(load && load.sandboxes >= 1 && load.running >= 1, JSON.stringify(load));
    assert.ok(load.cpus >= 1 && load.memory_total_bytes > 0 && load.memory_free_bytes >= 0);
    assert.ok(["amd64", "arm64"].includes(load.arch), load.arch);
  } finally {
    await app.close();
  }
});
