// The sandbox engine against a real Docker: the Docker of this
// machine (DOCKER_HOST, OrbStack, Docker Desktop). Without one, or with
// ERGANDO_TEST_DOCKER=0, the tests are skipped. They run under an instance name
// of their own and remove what they made; the image is Ergando's sandbox image
// (built once on the first run, a few minutes).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import Docker from "dockerode";
import { DockerEngine, localDockerHost } from "./engine.js";
import type { SandboxSpec } from "./types.js";

const host = process.env.ERGANDO_TEST_DOCKER === "0" ? null : localDockerHost();
const instance = `ergtest-${randomBytes(3).toString("hex")}`;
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
const engine = new DockerEngine({ ...(host ? { host } : {}), instance, log: () => {}, sweepMs: 3_600_000 });

const MiB = 1024 * 1024;
function spec(over: Partial<SandboxSpec> = {}): SandboxSpec {
  return { id: "agent-probe", agent: "probe", scope: "agent", cpus: 1, memory_bytes: 256 * MiB, pids: 128, network: "none", idle_stop_ms: 600_000, ...over };
}

after(async () => {
  await engine.close();
  if (!enabled) return;
  for (const c of await docker.listContainers({ all: true, filters: { label: [`ergando.instance=${instance}`] } })) {
    await docker.getContainer(c.Id).remove({ force: true }).catch(() => undefined);
  }
  const vols = await docker.listVolumes();
  for (const v of vols.Volumes ?? []) if (v.Name.startsWith(`${instance}-`)) await docker.getVolume(v.Name).remove().catch(() => undefined);
  for (const n of await docker.listNetworks()) if (n.Name.startsWith(`${instance}-`)) await docker.getNetwork(n.Id).remove().catch(() => undefined);
});

test("Ein Befehl läuft als agent mit getrennten Strömen und Exit-Code, in einem Container mit Grenzen", { skip }, async () => {
  const info = await engine.ensure(spec());
  assert.equal(info.state, "running");
  assert.equal(info.network, "none");
  const res = await engine.exec("agent-probe", { command: "echo out; echo err >&2; id -un; exit 3", timeout_ms: 30_000 });
  assert.equal(res.exit_code, 3);
  assert.equal(res.ended, "exited");
  assert.equal(res.stdout, "out\nagent\n");
  assert.equal(res.stderr, "err\n");
  const c = await docker.getContainer(`${instance}-agent-probe`).inspect();
  assert.equal(c.Config.User, "agent");
  assert.equal(c.HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(c.HostConfig.CapDrop, ["ALL"]);
  assert.equal(c.HostConfig.NetworkMode, "none");
  assert.equal(c.HostConfig.Memory, 256 * MiB);
  assert.equal(c.HostConfig.MemorySwap, 256 * MiB);
  assert.equal(c.HostConfig.NanoCpus, 1e9);
  assert.equal(c.HostConfig.PidsLimit, 128);
  // The root filesystem stays as it is, and the skill bundles are not the agent's
  const ro = await engine.exec("agent-probe", { command: "touch /etc/x 2>&1; touch /skills/x 2>&1; touch /tmp/x && echo tmp-ok", timeout_ms: 30_000 });
  assert.match(ro.stdout, /Read-only file system/);
  assert.match(ro.stdout, /Permission denied/);
  assert.match(ro.stdout, /tmp-ok/);
});

test("Python mit openpyxl schreibt eine Excel-Datei, die sich lesen lässt", { skip }, async () => {
  await engine.ensure(spec());
  const script = [
    "from openpyxl import Workbook",
    "wb = Workbook(); ws = wb.active; ws['A1'] = 'Protokoll'; ws['B2'] = 42",
    "wb.save('/home/agent/out.xlsx')",
    "import lxml.etree; print('lxml', lxml.etree.LXML_VERSION[0] > 0)",
  ].join("\n");
  await engine.writeFiles("agent-probe", "/home/agent", [{ path: "make.py", content: Buffer.from(script) }]);
  const res = await engine.exec("agent-probe", { command: "python3 make.py && node -e 'console.log(process.versions.node.split(\".\")[0])' && git --version >/dev/null && echo git-ok", timeout_ms: 60_000 });
  assert.equal(res.exit_code, 0, res.stderr);
  assert.match(res.stdout, /lxml True/);
  assert.match(res.stdout, /^22$/m);
  assert.match(res.stdout, /git-ok/);
  const file = await engine.readFile("agent-probe", "/home/agent/out.xlsx", 1024 * 1024);
  assert.equal(file.content.subarray(0, 2).toString(), "PK");
  assert.equal(file.truncated, false);
});

test("Ohne Netzwerk kommt curl nicht hinaus", { skip }, async () => {
  await engine.ensure(spec());
  const res = await engine.exec("agent-probe", { command: "curl -sS -m 5 https://example.org", timeout_ms: 30_000 });
  assert.notEqual(res.exit_code, 0);
  assert.match(res.stderr, /resolve|network|connect/i);
});

test("Die Speichergrenze beendet den Befehl mit einem eigenen Ende", { skip }, async () => {
  await engine.ensure(spec({ id: "agent-small", agent: "small", memory_bytes: 96 * MiB }));
  const res = await engine.exec("agent-small", { command: "python3 -c \"x = bytearray(400 * 1024 * 1024); print(len(x))\"", timeout_ms: 60_000 });
  assert.equal(res.ended, "memory");
  assert.equal(res.exit_code, 137);
  // The sandbox goes on
  const again = await engine.exec("agent-small", { command: "echo noch-da", timeout_ms: 30_000 });
  assert.equal(again.stdout, "noch-da\n");
});

test("Frist und Abbruch beenden einen Befehl samt allem, was er startete", { skip }, async () => {
  await engine.ensure(spec());
  const t0 = Date.now();
  const timed = await engine.exec("agent-probe", { command: "sleep 30 & sleep 30; wait", timeout_ms: 800 });
  assert.equal(timed.ended, "timeout");
  assert.ok(Date.now() - t0 < 10_000, `${Date.now() - t0} ms`);
  const control = new AbortController();
  setTimeout(() => control.abort(), 500);
  const t1 = Date.now();
  const cancelled = await engine.exec("agent-probe", { command: "bash -c 'sleep 40 & sleep 40; wait'", timeout_ms: 60_000, signal: control.signal });
  assert.equal(cancelled.ended, "cancelled");
  assert.ok(Date.now() - t1 < 10_000, `${Date.now() - t1} ms`);
  // `sleep infinity` keeps the container going; none of the commands' sleeps is left
  const left = await engine.exec("agent-probe", { command: "pgrep -c -f 'sleep (30|40)' || true", timeout_ms: 30_000 });
  assert.equal(left.stdout.trim(), "0");
  // An abort before the start runs nothing
  const pre = new AbortController();
  pre.abort();
  const none = await engine.exec("agent-probe", { command: "touch /home/agent/never", timeout_ms: 30_000, signal: pre.signal });
  assert.equal(none.ended, "cancelled");
  assert.equal(none.exit_code, null);
});

test("Die Ausgabe kommt, während der Befehl läuft; das Ergebnis behält ihr Ende", { skip }, async () => {
  await engine.ensure(spec());
  const chunks: Array<{ at: number; text: string }> = [];
  const res = await engine.exec("agent-probe", {
    command: "for i in 1 2 3 4 5; do echo \"Zeile $i\"; sleep 0.3; done; echo ö-ende",
    timeout_ms: 30_000,
    keep_bytes: 20,
    onOutput: (stream, text) => {
      if (stream === "stdout") chunks.push({ at: Date.now(), text });
    },
  });
  const end = Date.now();
  assert.ok(chunks.length >= 3, `${chunks.length} Stücke`);
  assert.ok(end - chunks[0]!.at > 800, "die erste Zeile kam lange vor dem Ende");
  assert.equal(chunks.map((c) => c.text).join(""), "Zeile 1\nZeile 2\nZeile 3\nZeile 4\nZeile 5\nö-ende\n");
  assert.ok(res.stdout.length <= 20);
  assert.ok(res.stdout.endsWith("ö-ende\n"));
  assert.equal(res.stdout_bytes, 48);
});

test("Dateien schreibt der Agent selbst; dieselbe Sandbox-ID behält sie, Löschen nimmt sie mit", { skip }, async () => {
  await engine.ensure(spec({ id: "agent-files", agent: "files" }));
  await engine.writeFiles("agent-files", "/home/agent/work/r1/input", [
    { path: "a.txt", content: Buffer.from("hallo\n") },
    { path: "sub/b.bin", content: Buffer.from([0, 1, 2, 255]) },
  ]);
  const listed = await engine.files("agent-files", "/home/agent/work/r1/input", { depth: 2 });
  assert.deepEqual(
    listed.entries.map((e) => [e.path, e.type, e.size]),
    [["a.txt", "file", 6], ["sub", "dir", listed.entries[1]!.size], ["sub/b.bin", "file", 4]],
  );
  const owner = await engine.exec("agent-files", { command: "stat -c %U /home/agent/work/r1/input/sub/b.bin", timeout_ms: 30_000 });
  assert.equal(owner.stdout.trim(), "agent");
  const bin = await engine.readFile("agent-files", "/home/agent/work/r1/input/sub/b.bin", 3);
  assert.deepEqual([...bin.content], [0, 1, 2]);
  assert.equal(bin.size, 4);
  assert.equal(bin.truncated, true);
  await assert.rejects(engine.readFile("agent-files", "/home/agent/fehlt.txt", 10), /gibt es nicht/);
  await assert.rejects(engine.readFile("agent-files", "/home/agent/work", 10), /keine Datei/);
  await assert.rejects(engine.writeFiles("agent-files", "/home/agent", [{ path: "../etc/x", content: Buffer.from("x") }]), /Dateiname/);
  // Stopped and started again: the files stay
  assert.equal(await engine.stop("agent-files"), true);
  assert.equal((await engine.status("agent-files"))?.state, "stopped");
  await engine.ensure(spec({ id: "agent-files", agent: "files" }));
  assert.equal((await engine.readFile("agent-files", "/home/agent/work/r1/input/a.txt", 100)).content.toString(), "hallo\n");
  // Removed: gone with its files
  assert.equal(await engine.remove("agent-files"), true);
  assert.equal(await engine.status("agent-files"), null);
  await engine.ensure(spec({ id: "agent-files", agent: "files" }));
  await assert.rejects(engine.readFile("agent-files", "/home/agent/work/r1/input/a.txt", 100), /gibt es nicht/);
  assert.equal(await engine.remove("agent-files"), true);
  assert.equal(await engine.remove("agent-files"), false);
});

test("Skill-Bündel liegen schreibgeschützt unter /skills, eine neue Version ersetzt die alte", { skip }, async () => {
  await engine.ensure(spec());
  await engine.stageSkill("agent-probe", "demo", 3, [
    { path: "SKILL.md", content: Buffer.from("# Demo v3\n") },
    { path: "scripts/run.py", content: Buffer.from("print('aus dem Bündel')\n") },
  ]);
  const res = await engine.exec("agent-probe", { command: "cat /skills/demo/SKILL.md && python3 /skills/demo/scripts/run.py && (echo x > /skills/demo/neu 2>/dev/null || echo gesperrt) && (rm -f /skills/demo/SKILL.md 2>/dev/null; test -f /skills/demo/SKILL.md && echo bleibt)", timeout_ms: 30_000 });
  assert.equal(res.stdout, "# Demo v3\naus dem Bündel\ngesperrt\nbleibt\n");
  await engine.stageSkill("agent-probe", "demo", 4, [{ path: "SKILL.md", content: Buffer.from("# Demo v4\n") }]);
  const v4 = await engine.exec("agent-probe", { command: "cat /skills/demo/SKILL.md; ls /skills/demo", timeout_ms: 30_000 });
  assert.equal(v4.stdout, "# Demo v4\nSKILL.md\n");
  const listed = await engine.files("agent-probe", "/skills");
  assert.deepEqual(listed.entries.map((e) => e.path), ["demo"]);
});

test("Andere Einstellungen legen den Container neu an, die Dateien bleiben; ein Netz kommt nie dazu", { skip }, async () => {
  await engine.ensure(spec({ id: "agent-net--net", agent: "net", network: "public" }));
  await engine.writeFiles("agent-net--net", "/home/agent", [{ path: "bleibt.txt", content: Buffer.from("ja") }]);
  const before = await docker.getContainer(`${instance}-agent-net--net`).inspect();
  assert.equal(before.HostConfig.NetworkMode, `${instance}-sandbox-public`);
  // Narrower and with other limits: anew, the files in their volumes
  const info = await engine.ensure(spec({ id: "agent-net--net", agent: "net", network: "none", cpus: 0.5 }));
  assert.equal(info.network, "none");
  const now = await docker.getContainer(`${instance}-agent-net--net`).inspect();
  assert.notEqual(now.Id, before.Id);
  assert.equal(now.HostConfig.NetworkMode, "none");
  assert.equal(now.HostConfig.NanoCpus, 5e8);
  assert.equal((await engine.readFile("agent-net--net", "/home/agent/bleibt.txt", 10)).content.toString(), "ja");
  // The same settings again: the same container
  await engine.ensure(spec({ id: "agent-net--net", agent: "net", network: "none", cpus: 0.5 }));
  assert.equal((await docker.getContainer(`${instance}-agent-net--net`).inspect()).Id, now.Id);
  // A home that ran without a network never gets one
  await assert.rejects(() => engine.ensure(spec({ id: "agent-net--net", agent: "net", network: "public", cpus: 0.5 })), /hatte bisher kein Netz/);
});

test("Ohne Befehl stoppt eine Sandbox nach ihrem Leerlauf, der nächste Befehl startet sie", { skip }, async () => {
  await engine.ensure(spec({ id: "agent-idle", agent: "idle", idle_stop_ms: 1_000 }));
  await engine.exec("agent-idle", { command: "true", timeout_ms: 30_000 });
  assert.deepEqual(await engine.sweep(Date.now()), []);
  const stopped = await engine.sweep(Date.now() + 2_000);
  assert.deepEqual(stopped, ["agent-idle"]);
  assert.equal((await engine.status("agent-idle"))?.state, "stopped");
  const res = await engine.exec("agent-idle", { command: "echo wieder-da", timeout_ms: 30_000 });
  assert.equal(res.stdout, "wieder-da\n");
  assert.equal((await engine.status("agent-idle"))?.state, "running");
});

test("Gesammelt werden Dateien bis zu den Grenzen; was nicht passt, wird genannt", { skip }, async () => {
  await engine.ensure(spec());
  await engine.exec("agent-probe", { command: "mkdir -p out/sub && printf a > out/1.txt && printf bb > out/sub/2.txt && head -c 5000 /dev/zero > out/3.bin", timeout_ms: 30_000 });
  const two = await engine.collectFiles("agent-probe", "/home/agent/out", { max_files: 2, max_bytes: 1_000_000 });
  assert.deepEqual(two.files.map((f) => [f.path, f.content.toString()]), [["1.txt", "a"], ["3.bin", "\0".repeat(5000)]]);
  assert.deepEqual(two.skipped, ["sub/2.txt"]);
  const small = await engine.collectFiles("agent-probe", "/home/agent/out", { max_files: 10, max_bytes: 100 });
  assert.deepEqual(small.files.map((f) => f.path), ["1.txt", "sub/2.txt"]);
  assert.deepEqual(small.skipped, ["3.bin"]);
  assert.deepEqual(await engine.collectFiles("agent-probe", "/home/agent/nichts", { max_files: 10, max_bytes: 100 }), { files: [], skipped: [] });
});

test("Liste und Zustand nennen nur die Sandboxen dieser Instanz", { skip }, async () => {
  await engine.ensure(spec());
  const all = await engine.list();
  assert.ok(all.every((s) => s.id.startsWith("agent-") || s.id.startsWith("run-")));
  assert.ok(all.some((s) => s.id === "agent-probe" && s.agent === "probe" && s.memory_bytes === 256 * MiB));
  assert.deepEqual((await engine.list({ agent: "probe" })).map((s) => s.id), ["agent-probe"]);
  const health = await engine.health();
  assert.equal(health.ready, true);
  assert.equal(health.docker, "ok");
  const other = new DockerEngine({ ...(host ? { host } : {}), instance: `${instance}x`, log: () => {} });
  assert.deepEqual(await other.list(), []);
  await assert.rejects(other.exec("agent-probe", { command: "true", timeout_ms: 1000 }), /gibt es nicht/);
  await other.close();
});
