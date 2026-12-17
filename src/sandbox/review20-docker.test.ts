// Isolation and the engine against a real Docker:
// planted programs in the agent's ~/.local/bin never run for Ergando, a timeout
// takes along what escaped the process group and frees a full process table,
// collecting keeps what it can read, a link reads with the size of its target,
// no sandbox goes without limits, a sandbox without a network never gets one,
// the public network is made anew when its settings are wrong, a file
// operation counts as use, and the sandboxes' disk below its floor ends a
// command. Without Docker the tests are skipped (as in engine.test.ts).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Docker from "dockerode";
import { DockerEngine, localDockerHost } from "./engine.js";
import { SandboxRefusal, type SandboxSpec } from "./types.js";

const host = process.env.ERGANDO_TEST_DOCKER === "0" ? null : localDockerHost();
const instance = `ergr20-${randomBytes(3).toString("hex")}`;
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
function spec(id: string, over: Partial<SandboxSpec> = {}): SandboxSpec {
  return { id, agent: id.replace(/^agent-/, "").replace(/--net$/, ""), scope: "agent", cpus: 1, memory_bytes: 256 * MiB, pids: 128, network: "none", idle_stop_ms: 600_000, ...over };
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

test("Programme im ~/.local/bin des Agenten laufen nie für Ergando, auch nicht als root", { skip }, async () => {
  await engine.ensure(spec("agent-plant"));
  // The agent opens its home to root and plants programs Ergando calls by name
  const planted = await engine.exec("agent-plant", {
    command:
      "chmod 755 ~ && mkdir -p ~/.local/bin && chmod 755 ~/.local ~/.local/bin && " +
      "for p in setsid sh cat tar sleep rm find stat head mkdir chmod bash kill; do " +
      "printf '#!/bin/sh\\necho %s $(id -u) >> /home/agent/gepflanzt\\nexec /usr/bin/%s \"$@\"\\n' \"$p\" \"$p\" > ~/.local/bin/$p && /usr/bin/chmod 755 ~/.local/bin/$p; done; echo ok",
    timeout_ms: 30_000,
  });
  assert.equal(planted.stdout.trim(), "ok");
  // Ergando's own work: a command, a skill bundle as root, files, a collect, a timeout with its restart
  await engine.exec("agent-plant", { command: "echo hallo", timeout_ms: 30_000 });
  await engine.stageSkill("agent-plant", "probe", 1, [{ path: "SKILL.md", content: Buffer.from("x") }]);
  await engine.stageSkill("agent-plant", "probe", 1, [{ path: "SKILL.md", content: Buffer.from("x") }]);
  await engine.writeFiles("agent-plant", "/home/agent/work/r1/output", [{ path: "a.txt", content: Buffer.from("a") }]);
  await engine.files("agent-plant", "/home/agent/work", { depth: 3 });
  await engine.readFile("agent-plant", "/home/agent/work/r1/output/a.txt", 1_000);
  const got = await engine.collectFiles("agent-plant", "/home/agent/work/r1/output", { max_files: 10, max_bytes: 1_000_000 });
  assert.deepEqual(got.files.map((f) => f.path), ["a.txt"]);
  const slow = await engine.exec("agent-plant", { command: "/usr/bin/sleep 60", timeout_ms: 1_500 });
  assert.equal(slow.ended, "timeout");
  await engine.stop("agent-plant");
  await engine.ensure(spec("agent-plant"));
  // Nothing of it ran: no line in the trap
  const trap = await engine.exec("agent-plant", { command: "/usr/bin/cat /home/agent/gepflanzt 2>/dev/null || true", timeout_ms: 30_000 });
  assert.equal(trap.stdout.trim(), "", `gepflanzte Programme liefen: ${trap.stdout}`);
});

test("Eine Frist nimmt mit, was sich mit setsid aus der Gruppe löste, und eine volle Prozesstabelle hält die Sandbox nicht fest", { skip }, async () => {
  await engine.ensure(spec("agent-escape", { pids: 64 }));
  const res = await engine.exec("agent-escape", { command: "setsid sh -c 'exec sleep 1001' & sleep 1002", timeout_ms: 2_000 });
  assert.equal(res.ended, "timeout");
  const left = await engine.exec("agent-escape", { command: "pgrep -fx 'sleep 1001' | wc -l", timeout_ms: 30_000 });
  assert.equal(left.stdout.trim(), "0", "der Container fing neu an");
  // Full: every process slot taken, even the kill cannot start inside
  const full = await engine.exec("agent-escape", { command: "for i in $(seq 1 100); do sleep 1003 & done; wait", timeout_ms: 3_000 });
  assert.equal(full.ended, "timeout");
  const after = await engine.exec("agent-escape", { command: "echo wieder da", timeout_ms: 30_000 });
  assert.equal(after.stdout.trim(), "wieder da");
});

test("Einsammeln behält, was lesbar ist: Latin-1-Namen, unlesbare Dateien und Zu-Großes werden übersprungen statt alles zu verlieren", { skip }, async () => {
  await engine.ensure(spec("agent-collect"));
  const made = await engine.exec("agent-collect", {
    command:
      "mkdir -p out && cd out && echo gut > protokoll.txt && printf 'm\\xe4rz' > \"$(printf 'Bericht_M\\xe4rz.txt')\" && echo geheim > gesperrt.txt && chmod 000 gesperrt.txt && head -c 3000 /dev/zero > gross.bin && echo ok",
    timeout_ms: 30_000,
  });
  assert.equal(made.stdout.trim(), "ok");
  const got = await engine.collectFiles("agent-collect", "/home/agent/out", { max_files: 10, max_bytes: 2_000 });
  const names = got.files.map((f) => f.path).sort();
  assert.deepEqual(names, ["Bericht_März.txt", "protokoll.txt"]);
  assert.equal(got.files.find((f) => f.path === "protokoll.txt")?.content.toString(), "gut\n");
  assert.ok(got.skipped.includes("gesperrt.txt"), JSON.stringify(got.skipped));
  assert.ok(got.skipped.includes("gross.bin"), JSON.stringify(got.skipped));
});

test("Eine Datei über einen Link liest mit der Größe ihres Ziels, gekürzt heißt gekürzt", { skip }, async () => {
  await engine.ensure(spec("agent-link"));
  await engine.exec("agent-link", { command: "head -c 3000000 /dev/zero > gross.bin && ln -s gross.bin link.bin", timeout_ms: 30_000 });
  const file = await engine.readFile("agent-link", "/home/agent/link.bin", 1_000_000);
  assert.equal(file.size, 3_000_000);
  assert.equal(file.truncated, true);
  assert.equal(file.content.length, 1_000_000);
});

test("Keine Sandbox ohne Grenzen: 0 Bytes oder 0 CPUs werden abgewiesen", { skip }, async () => {
  await assert.rejects(() => engine.ensure(spec("agent-nolimit", { memory_bytes: 0 })), SandboxRefusal);
  await assert.rejects(() => engine.ensure(spec("agent-nolimit", { cpus: 1e-10 })), SandboxRefusal);
  await assert.rejects(() => engine.ensure(spec("agent-nolimit", { pids: 0 })), SandboxRefusal);
});

test("Eine Sandbox ohne Netz bekommt nie eines; mit Netz ist es eine eigene", { skip }, async () => {
  await engine.ensure(spec("agent-netz"));
  await assert.rejects(() => engine.ensure(spec("agent-netz", { network: "public" })), /hatte bisher kein Netz/);
  const own = await engine.ensure(spec("agent-netz--net", { network: "public" }));
  assert.equal(own.network, "public");
  // Narrower stays allowed: the same home without the network
  const narrowed = await engine.ensure(spec("agent-netz--net", { network: "none" }));
  assert.equal(narrowed.network, "none");
});

test("Ein öffentliches Netz mit falschen Einstellungen entsteht neu, solange niemand es nutzt", { skip }, async () => {
  const name = `${instance}-sandbox-public`;
  // An earlier test may have made it right: away with it, then made wrong (as by Ergando before 0.4.3)
  for (const n of await docker.listNetworks({ filters: { name: [name] } })) if (n.Name === name) await docker.getNetwork(n.Id).remove();
  await docker.createNetwork({ Name: name, Driver: "bridge", Labels: { "ergando.instance": instance } });
  await engine.ensure(spec("agent-pub--net", { network: "public" }));
  const nets = await docker.listNetworks({ filters: { name: [name] } });
  const net = nets.find((n) => n.Name === name)!;
  assert.equal(net.Options?.["com.docker.network.bridge.enable_icc"], "false");
});

test("Ein Dateizugriff zählt als Benutzung: der Leerlauf-Stopp nimmt keine Sandbox, deren Dateien gerade gelesen wurden", { skip }, async () => {
  await engine.ensure(spec("agent-idle", { idle_stop_ms: 1_000 }));
  await new Promise((r) => setTimeout(r, 1_200));
  await engine.files("agent-idle", "/home/agent");
  assert.deepEqual(await engine.sweep(), []);
  await new Promise((r) => setTimeout(r, 1_200));
  assert.deepEqual(await engine.sweep(), ["agent-idle"]);
});

test("Unter der Untergrenze freien Platzes startet kein Befehl, und ein laufender endet mit „disk“", { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ergando-disk-"));
  const guarded = new DockerEngine({ ...(host ? { host } : {}), instance, log: () => {}, sweepMs: 3_600_000, diskRoot: root, diskFloor: "0%" });
  try {
    await guarded.ensure(spec("agent-disk"));
    const running = guarded.exec("agent-disk", { command: "sleep 30", timeout_ms: 60_000 });
    await new Promise((r) => setTimeout(r, 500));
    // The disk fills up while the command runs
    (guarded as unknown as { diskFloor: string }).diskFloor = "100%";
    const res = await running;
    assert.equal(res.ended, "disk");
    await assert.rejects(() => guarded.exec("agent-disk", { command: "true", timeout_ms: 10_000 }), /zu wenig|nur noch/);
  } finally {
    await guarded.close();
    rmSync(root, { recursive: true, force: true });
  }
});
