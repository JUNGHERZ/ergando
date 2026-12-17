// The network allowlist in the containers of a node, opt-in: with
// ERGANDO_TEST_RUNNER_IMAGE (an image of the target runner, built with
// `docker build -f docker/Dockerfile --target runner -t <tag> .`) a privileged
// container of it serves sandboxes from its inner dockerd, as on a node (there
// under Sysbox), and its relay passes their traffic on to an egress proxy in
// this test process, reached at host.docker.internal (Docker Desktop and
// OrbStack lead that to 127.0.0.1 of the machine). A run binds a vault: its
// curl gets the value to the allowed host through relay and proxy; past the
// proxy curl reaches no public address, no outside name resolves, neither the
// runner's API on the gateway nor another sandbox answers; sandbox-check in
// split mode passes against the runner. With ERGANDO_TEST_ALL_IMAGE (target
// all) its sandbox-check runs once inside, through the core's own proxy. The
// sandbox image of this checkout is loaded into the inner Docker beforehand
// (it must exist outside: run egress-docker.test.js or the dev daemon once).
// Everything made here goes at the end; the images stay.

import { strict as assert } from "node:assert";
import test, { after } from "node:test";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import Docker from "dockerode";
import { localDockerHost, sandboxImage } from "../sandbox/engine.js";
import { RemoteProvider } from "../sandbox/remote.js";
import type { SandboxSpec } from "../sandbox/types.js";
import { TOKEN, withServer } from "../testing/server.js";
import { MemoryCa } from "./ca.js";
import { EgressService } from "./service.js";
import { Runner } from "../engine/runner.js";
import { jobFromAgent } from "../engine/jobs.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerNotifyTools } from "../tools/notify.js";
import { registerSandboxTools } from "../tools/sandbox.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { DEMO } from "../scripts/seed-demo-mailbox.js";
import { ArtifactStore } from "../core/artifacts.js";
import type { ModelTurn } from "../model/types.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { SandboxEgressData, SandboxOutputData } from "../core/run-log.js";

const run = promisify(execFile);
const runnerImage = process.env.ERGANDO_TEST_RUNNER_IMAGE?.trim() || null;
const allImage = process.env.ERGANDO_TEST_ALL_IMAGE?.trim() || null;
const host = runnerImage || allImage ? localDockerHost() : null;
const docker = host?.startsWith("unix://") ? new Docker({ socketPath: host.slice(7) }) : new Docker();
const instance = `ergrun-${randomBytes(3).toString("hex")}`;
const SANDBOX_TAG = sandboxImage().tag;
const SCRIPT = join(import.meta.dirname, "..", "scripts", "sandbox-check.js");

async function ready(): Promise<string | false> {
  if (!host) return "ERGANDO_TEST_RUNNER_IMAGE und ERGANDO_TEST_ALL_IMAGE nicht gesetzt";
  try {
    await docker.ping();
    await docker.getImage(SANDBOX_TAG).inspect();
    return false;
  } catch (err) {
    return `kein Docker oder kein ${SANDBOX_TAG} (${err instanceof Error ? err.message : String(err)})`;
  }
}
const notReady = await ready();
const skipRunner = notReady || (runnerImage ? false : "ERGANDO_TEST_RUNNER_IMAGE nicht gesetzt");
const skipAll = notReady || (allImage ? false : "ERGANDO_TEST_ALL_IMAGE nicht gesetzt");

after(async () => {
  if (notReady) return;
  for (const c of await docker.listContainers({ all: true, filters: { label: [`ergando.test=${instance}`] } })) {
    await docker.getContainer(c.Id).remove({ force: true, v: true }).catch(() => undefined);
  }
  for (const v of (await docker.listVolumes()).Volumes ?? []) if (v.Name.startsWith(`${instance}-`)) await docker.getVolume(v.Name).remove().catch(() => undefined);
});

/** A command in a container of the test, as root; its output with the exit code */
async function inside(name: string, cmd: string[]): Promise<{ code: number; out: string }> {
  const exec = await docker.getContainer(name).exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
  const stream = await exec.start({ hijack: true, stdin: false });
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    stream.on("data", (c: Buffer) => chunks.push(c));
    stream.on("end", () => resolve());
    stream.on("error", reject);
  });
  // The multiplexed frames: 8 bytes of head each
  const all = Buffer.concat(chunks);
  let out = "";
  for (let at = 0; at + 8 <= all.length; ) {
    const size = all.readUInt32BE(at + 4);
    out += all.subarray(at + 8, at + 8 + size).toString();
    at += 8 + size;
  }
  return { code: (await exec.inspect()).ExitCode ?? -1, out };
}

async function waitFor<T>(what: string, ms: number, fn: () => Promise<T | null | undefined | false>): Promise<T> {
  const t0 = Date.now();
  let last: unknown = null;
  while (Date.now() - t0 < ms) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(`${what}: nach ${ms} ms nicht (${last instanceof Error ? last.message : String(last)})`);
}

/** The inner Docker's volume with the sandbox image of this checkout in it, loaded by a dockerd of its own */
async function volumeWithSandboxImage(image: string, volume: string): Promise<void> {
  const name = `${volume}-laden`;
  const c = await docker.createContainer({
    name,
    Image: image,
    Entrypoint: ["dockerd", "--host=unix:///var/run/docker.sock", "--log-level=warn"],
    Labels: { "ergando.test": instance },
    HostConfig: { Privileged: true, Binds: [`${volume}:/var/lib/docker`] },
  });
  await c.start();
  try {
    await waitFor("dockerd zum Laden", 60_000, async () => (await inside(name, ["docker", "info"])).code === 0);
    const env = { ...process.env, ...(host ? { DOCKER_HOST: host } : {}) };
    await run("sh", ["-c", `docker save ${SANDBOX_TAG} | docker exec -i ${name} docker load`], { env, timeout: 300_000, maxBuffer: 1024 * 1024 });
  } finally {
    await c.remove({ force: true });
  }
}

async function publishedPort(name: string, port: string): Promise<number> {
  const info = await docker.getContainer(name).inspect();
  const bound = info.NetworkSettings.Ports?.[port]?.[0]?.HostPort;
  assert.ok(bound, `${port} nicht veröffentlicht`);
  return Number(bound);
}

const toolTurn = (id: string, tool: string, args: Record<string, unknown>): ModelTurn => ({
  stopReason: "tool_use",
  text: "",
  toolCalls: [{ id, name: tool, args }],
  content: [{ type: "tool_use", id, name: tool.replace(/\./g, "__"), input: args }],
  usage: { in: 100, out: 20 },
});
const endTurn = (text: string): ModelTurn => ({ stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 50, out: 10 } });

const SECRET = `ntn_${randomBytes(20).toString("hex")}`;
const API = "api.egress.test";
const MiB = 1024 * 1024;

test("Runner-Container: das Relais führt nur zum Proxy; am Proxy vorbei kein Internet, keine Namen, weder Runner-API noch Nachbar-Sandbox", { skip: skipRunner, timeout: 1_200_000 }, () =>
  withServer(
    async (rt, app) => {
      const dir = mkdtempSync(join(tmpdir(), "ergando-egress-runner-"));
      const upstreamCa = await MemoryCa.create("Upstream Test CA");
      const leaf = await upstreamCa.leaf(API);
      const got: string[] = [];
      const server = createHttpsServer({ cert: leaf.cert, key: leaf.key }, (req, res) => {
        got.push(`${req.url} ${req.headers.authorization === `Bearer ${SECRET}` ? "Wert" : String(req.headers.authorization)}`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ seen: req.headers.authorization }));
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const apiPort = (server.address() as AddressInfo).port;
      const logLines: string[] = [];
      const { db } = (rt.store as MongoStateStore).connection();
      const egress = new EgressService({
        db,
        box: rt.secretBox ?? null,
        vault: rt.vault ?? null,
        log: (l) => logLines.push(l),
        listen: { port: 0, host: "127.0.0.1" },
        resolve: async (name) => {
          if (name === API) return [{ address: "127.0.0.1", family: 4, trusted: true, port: apiPort }];
          throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: "ENOTFOUND" });
        },
        upstreamCa: [upstreamCa.cert],
      });
      await egress.start();
      const proxyPort = egress.proxy.address!.port;
      const volume = `${instance}-runner-docker`;
      const name = `${instance}-runner`;
      const runnerToken = randomBytes(24).toString("hex");
      let remote: RemoteProvider | null = null;
      let neighbour: Promise<unknown> | null = null;
      try {
        await volumeWithSandboxImage(runnerImage!, volume);
        const c = await docker.createContainer({
          name,
          Image: runnerImage!,
          Env: [`RUNNER_TOKEN=${runnerToken}`, `SANDBOX_EGRESS_UPSTREAM=host.docker.internal:${proxyPort}`],
          Labels: { "ergando.test": instance },
          ExposedPorts: { "8788/tcp": {} },
          HostConfig: {
            Privileged: true,
            Binds: [`${volume}:/var/lib/docker`],
            PortBindings: { "8788/tcp": [{ HostIp: "127.0.0.1", HostPort: "" }] },
            ExtraHosts: ["host.docker.internal:host-gateway"],
          },
        });
        await c.start();
        const url = `http://127.0.0.1:${await publishedPort(name, "8788/tcp")}`;
        remote = new RemoteProvider({ url, token: runnerToken });
        const health = await waitFor("Runner bereit", 180_000, async () => {
          const h = await remote!.health();
          return h.ready ? h : null;
        });
        assert.deepEqual(health.egress, { state: "enforced" });
        const logs = (await c.logs({ stdout: true, stderr: true })).toString();
        assert.match(logs, /Netz allowlist der Sandboxen abgeschottet: nur das Relais auf Port 3128/);

        // A neighbour on the same network: its listener answers itself, never the run's sandbox
        const spec: SandboxSpec = { id: "agent-nachbar--egress", agent: "nachbar", scope: "agent", cpus: 1, memory_bytes: 256 * MiB, pids: 128, network: "allowlist", idle_stop_ms: 600_000 };
        await remote.ensure(spec);
        const ipB = (await remote.exec(spec.id, { command: "hostname -I", cwd: "/home/agent", timeout_ms: 30_000 })).stdout.trim().split(/\s+/)[0]!;
        assert.match(ipB, /^\d+\.\d+\.\d+\.\d+$/);
        neighbour = remote.exec(spec.id, { command: "timeout 240 python3 -m http.server 8000 --bind 0.0.0.0", cwd: "/home/agent", timeout_ms: 260_000 }).catch(() => undefined);
        await waitFor("Nachbar hört", 30_000, async () => (await remote!.exec(spec.id, { command: `curl -sS -m 3 -o /dev/null -w '%{http_code}' http://${ipB}:8000/`, cwd: "/home/agent", timeout_ms: 10_000 })).stdout.trim() === "200");

        // The network itself: internal, the bridge's name, the entrypoint's rules
        const net = await inside(name, ["docker", "network", "inspect", "ergando-sandbox-egress", "--format", '{{.Internal}} {{index .Options "com.docker.network.bridge.name"}} {{index .Options "com.docker.network.bridge.enable_icc"}}']);
        assert.equal(net.out.trim(), "true ergando-egr0 false");
        const rules = (await inside(name, ["iptables", "-S"])).out;
        assert.match(rules, /-A INPUT -i ergando-egr0 -p tcp -m tcp --dport 3128 -j ACCEPT/);
        assert.match(rules, /-A INPUT -i ergando-egr0 -j DROP/);
        assert.match(rules, /-A DOCKER-USER -i ergando-egr0 -j DROP/);

        // The run
        assert.equal((await app.inject({ method: "POST", url: "/api/vaults", headers: { authorization: `Bearer ${TOKEN}` }, payload: { name: "notion" } })).statusCode, 200);
        const set = await app.inject({
          method: "PUT",
          url: "/api/credentials/notion/api",
          headers: { authorization: `Bearer ${TOKEN}` },
          payload: { type: "environment_variable", value: SECRET, secret_name: "NOTION_API_KEY", allowed_hosts: [API] },
        });
        assert.equal(set.statusCode, 200, set.body);
        const placeholder = (JSON.parse(set.body) as { credential: { placeholder: string } }).credential.placeholder;
        const GW = 'GW=${HTTPS_PROXY##*@}; GW=${GW%:*}';
        const turns = [
          toolTurn("tu_1", "sandbox.exec", { command: `curl -sS https://${API}/v1/curl -H "Authorization: Bearer $NOTION_API_KEY"`, timeout: "2m" }),
          toolTurn("tu_2", "sandbox.exec", { command: "curl -sS -m 5 --noproxy '*' -o /dev/null https://1.1.1.1/; echo exit=$?; curl -sS -m 5 --noproxy '*' -o /dev/null http://93.184.215.14/; echo exit=$?", timeout: "1m" }),
          toolTurn("tu_3", "sandbox.exec", { command: `getent hosts example.org; echo exit=$?; python3 -c "import socket; print(socket.gethostbyname('example.org'))" 2>&1 | tail -1`, timeout: "1m" }),
          // Past the proxy on purpose: through it, an address gets the proxy's 403, and curl ends with 0
          toolTurn("tu_4", "sandbox.exec", { command: `${GW}; echo gw=$GW; curl -sS -m 5 --noproxy '*' -o /dev/null -w '%{http_code} ' http://$GW:8788/health; echo exit=$?`, timeout: "1m" }),
          toolTurn("tu_5", "sandbox.exec", { command: `curl -sS -m 5 --noproxy '*' -o /dev/null -w '%{http_code} ' http://${ipB}:8000/; echo exit=$?`, timeout: "1m" }),
          toolTurn("tu_6", "sandbox.exec", { command: `${GW}; curl -sS -m 10 -o /dev/null -w '%{http_code}\\n' -x http://$GW:3128 http://example.org/`, timeout: "1m" }),
          endTurn("Ergebnis: geprüft."),
        ];
        let turn = 0;
        const tools = new ToolRegistry();
        registerNotifyTools(tools);
        registerSandboxTools(tools, join(dir, "ablage"));
        const mail = new FakeMailAdapter(join(dir, "mailbox"));
        const msg = structuredClone(DEMO.find((d) => d.id === "m-001")!);
        await mail.seed(msg);
        const artifacts = new ArtifactStore(db);
        await artifacts.init();
        const runner = new Runner(
          {
            mail,
            store: rt.store,
            ablageRoot: join(dir, "ablage"),
            model: "test-model",
            log: (l) => logLines.push(l),
            sandbox: { provider: () => remote, reason: () => null, caps: { maxCpus: 2, maxMemoryBytes: 4 * 1024 ** 3 }, skillFiles: async () => [], artifacts },
            egress,
            callModel: async () => {
              const next = turns[turn++];
              if (!next) throw new Error(`kein Durchgang ${turn}`);
              return next;
            },
          },
          tools,
        );
        const agent = {
          name: "notion-leser",
          description: "Test",
          instruction: "Du liest Notion-Seiten.",
          tools: ["sandbox.exec", "notify.escalate"],
          vaults: ["notion"],
          policy: { forward_recipients: [], allowed_paths: [], network: "allowlist", allow_hosts: [API] },
          triggers: [{ id: "lesen", source: "demo-postfach", match: {}, task: "Seiten lesen." }],
        };
        const res = await runner.processMail(jobFromAgent(agent), msg);
        assert.equal(res.status, "ok");
        const events = await rt.store.eventsByRun(res.runId!);
        const out = (id: string): string =>
          events
            .filter((e) => e.type === "sandbox.output")
            .map((e) => e.data as SandboxOutputData)
            .filter((o) => o.call_id === id && o.stream === "stdout")
            .map((o) => o.text)
            .join("");
        const exits = (id: string): number[] => [...out(id).matchAll(/exit=(\d+)/g)].map((m) => Number(m[1]));
        const report = Object.fromEntries(["tu_1", "tu_2", "tu_3", "tu_4", "tu_5", "tu_6"].map((id) => [id, out(id)]));
        // Allowed: the value reached the API through relay and proxy, the placeholder came back
        assert.deepEqual(got, ["/v1/curl Wert"], JSON.stringify(report));
        assert.match(out("tu_1"), new RegExp(`"seen":"Bearer ${placeholder}"`));
        // Past the proxy: no public address, no name, no runner API, no neighbour
        assert.equal(exits("tu_2").length, 2, report.tu_2);
        assert.ok(exits("tu_2").every((e) => e !== 0), report.tu_2);
        assert.deepEqual(exits("tu_3"), [2], report.tu_3);
        assert.doesNotMatch(out("tu_3"), /^\d+\.\d+\.\d+\.\d+$/m, report.tu_3);
        assert.match(out("tu_4"), /gw=\d+\.\d+\.\d+\.\d+/);
        assert.ok(exits("tu_4").length === 1 && exits("tu_4")[0] !== 0, report.tu_4);
        assert.ok(exits("tu_5").length === 1 && exits("tu_5")[0] !== 0, report.tu_5);
        // The relay itself, asked without the run's token: the proxy wants one
        assert.match(out("tu_6"), /^407$/m, report.tu_6);
        const accesses = events.filter((e) => e.type === "sandbox.egress").map((e) => e.data as SandboxEgressData);
        assert.deepEqual(
          accesses.map((a) => [a.kind, a.host, a.status, a.substituted ?? null]),
          [["https", API, 200, ["NOTION_API_KEY"]]],
        );
        for (const t of [JSON.stringify(events), logLines.join("\n")]) assert.ok(!t.includes(SECRET));

        // sandbox-check in split mode against this runner, from an empty folder and without this process's environment
        const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, TMPDIR: dir, ERGANDO_MODE: "split", RUNNER_URL: url, RUNNER_TOKEN: runnerToken };
        const check = await run(process.execPath, [SCRIPT, "--quick"], { cwd: dir, env, timeout: 600_000, maxBuffer: 4 * 1024 * 1024 }).catch((err: { stdout?: string; stderr?: string; code?: number }) => ({ stdout: `${err.stdout ?? ""}${err.stderr ?? ""} (Exit ${String(err.code)})`, stderr: "" }));
        assert.match(check.stdout, /Netz allowlist[^\n]*\n?[^\n]*verlangt das Token \(407\); am Proxy vorbei endet curl mit \d+ und \d+; kein Name löst sich auf/, check.stdout);
        assert.doesNotMatch(check.stdout, /^✗/m, check.stdout);
        assert.match(check.stdout, /^Bestanden: /m, check.stdout);
      } finally {
        await remote?.close();
        await neighbour;
        await egress.close();
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
        rmSync(dir, { recursive: true, force: true });
      }
    },
    { ERGANDO_MASTER_KEY: randomBytes(32).toString("base64") },
  ));

test("Ziel all: sandbox-check im Container, durch den Proxy des Kerns darin", { skip: skipAll, timeout: 900_000 }, async () => {
  const volume = `${instance}-all-docker`;
  const name = `${instance}-all`;
  await volumeWithSandboxImage(allImage!, volume);
  const c = await docker.createContainer({
    name,
    Image: allImage!,
    Env: [`API_TOKEN=${randomBytes(24).toString("hex")}`, `ERGANDO_MASTER_KEY=${randomBytes(32).toString("base64")}`, "MODE=fake"],
    Labels: { "ergando.test": instance },
    ExposedPorts: { "8787/tcp": {} },
    HostConfig: {
      Privileged: true,
      Binds: [`${volume}:/var/lib/docker`],
      PortBindings: { "8787/tcp": [{ HostIp: "127.0.0.1", HostPort: "" }] },
    },
  });
  await c.start();
  const url = `http://127.0.0.1:${await publishedPort(name, "8787/tcp")}`;
  const health = await waitFor("Kern bereit", 240_000, async () => {
    const r = await fetch(`${url}/health`);
    const h = (await r.json()) as { sandbox?: { ready?: boolean; egress?: { state?: string; mitm?: boolean } } };
    return h.sandbox?.ready ? h : null;
  });
  assert.equal(health.sandbox?.egress?.state, "enforced", JSON.stringify(health.sandbox));
  assert.equal(health.sandbox?.egress?.mitm, true, JSON.stringify(health.sandbox));
  const check = await inside(name, ["node", "dist/scripts/sandbox-check.js", "--quick"]);
  assert.match(check.out, /verlangt das Token \(407\); am Proxy vorbei endet curl mit \d+ und \d+; kein Name löst sich auf/, check.out);
  assert.doesNotMatch(check.out, /^✗/m, check.out);
  assert.equal(check.code, 0, check.out);
});
