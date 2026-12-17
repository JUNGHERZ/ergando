// The network allowlist on a real Docker in dev mode: a run whose
// agent binds a vault with an environment_variable entry; in its sandbox
// curl, Python's urllib and Node's fetch call an API with the placeholder,
// through the egress proxy of this test process (reached at
// host.docker.internal, as the dev daemon's), and the API gets the value.
// `env` in the sandbox shows the placeholder and no value, its output not the
// run's token; a host that is not allowed is blocked and logged in the run;
// no value or token stands in the run's events, rows, export, the log or the
// database. Skipped without a Docker (or with ERGANDO_TEST_DOCKER=0); every
// container, volume and network it made goes at the end.

import { strict as assert } from "node:assert";
import test, { after } from "node:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import Docker from "dockerode";
import type { FastifyInstance } from "fastify";
import { DockerEngine, localDockerHost } from "../sandbox/engine.js";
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
import type { ModelCallOptions, ModelTurn } from "../model/types.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { SandboxEgressData, SandboxOutputData } from "../core/run-log.js";
import type { Runtime } from "../engine/runtime.js";
import { sandboxSpecOf } from "../sandbox/run.js";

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

const KEY = randomBytes(32).toString("base64");
const SECRET = `ntn_${randomBytes(20).toString("hex")}`;
const API = "api.egress.test";

let engine: DockerEngine | null = null;

after(async () => {
  await engine?.close();
  if (!enabled) return;
  for (const c of await docker.listContainers({ all: true, filters: { label: [`ergando.instance=${instance}`] } })) {
    await docker.getContainer(c.Id).remove({ force: true }).catch(() => undefined);
  }
  for (const v of (await docker.listVolumes()).Volumes ?? []) if (v.Name.startsWith(`${instance}-`)) await docker.getVolume(v.Name).remove().catch(() => undefined);
  for (const n of await docker.listNetworks({ filters: { name: [instance] } })) if (n.Name.startsWith(`${instance}-`)) await docker.getNetwork(n.Id).remove().catch(() => undefined);
});

const inject = (app: FastifyInstance, method: "GET" | "POST" | "PUT", url: string, payload?: unknown) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${TOKEN}`, "accept-language": "de" }, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });

async function databaseText(rt: Runtime): Promise<string> {
  const { db } = (rt.store as MongoStateStore).connection();
  const parts: string[] = [];
  for (const c of await db.listCollections().toArray()) {
    if (c.type === "view") continue;
    for (const doc of await db.collection(c.name).find({}).toArray()) parts.push(JSON.stringify(doc));
  }
  return parts.join("\n");
}

const toolTurn = (id: string, tool: string, args: Record<string, unknown>): ModelTurn => ({
  stopReason: "tool_use",
  text: "",
  toolCalls: [{ id, name: tool, args }],
  content: [{ type: "tool_use", id, name: tool.replace(/\./g, "__"), input: args }],
  usage: { in: 100, out: 20 },
});
const endTurn = (text: string): ModelTurn => ({ stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 50, out: 10 } });

const PY = `import os, urllib.request
r = urllib.request.Request("https://${API}/v1/python", headers={"Authorization": "Bearer " + os.environ["NOTION_API_KEY"]})
print(urllib.request.urlopen(r, timeout=20).read().decode())`;
const NODE = `fetch("https://${API}/v1/node", { headers: { authorization: "Bearer " + process.env.NOTION_API_KEY } }).then((r) => r.text()).then((t) => console.log(t), (e) => { console.error(String(e.cause ?? e)); process.exit(1); });`;

test("Docker (dev): curl, Python und Node erreichen die API über den Proxy mit dem Platzhalter; nirgends Wert oder Token", { skip, timeout: 600_000 }, () =>
  withServer(
    async (rt, app) => {
      const dir = mkdtempSync(join(tmpdir(), "ergando-egress-docker-"));
      const upstreamCa = await MemoryCa.create("Upstream Test CA");
      const leaf = await upstreamCa.leaf(API);
      const got: Array<{ url: string; authorization?: string }> = [];
      const server = createHttpsServer({ cert: leaf.cert, key: leaf.key }, (req, res) => {
        got.push({ url: req.url ?? "", ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ path: req.url, seen: req.headers.authorization }));
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const port = (server.address() as AddressInfo).port;
      const logLines: string[] = [];
      const { db } = (rt.store as MongoStateStore).connection();
      const egress = new EgressService({
        db,
        box: rt.secretBox ?? null,
        vault: rt.vault ?? null,
        log: (l) => logLines.push(l),
        // As the dev daemon: on 127.0.0.1, reached from the sandbox at host.docker.internal
        listen: { port: 0, host: "127.0.0.1" },
        resolve: async (name) => {
          if (name === API) return [{ address: "127.0.0.1", family: 4, trusted: true, port }];
          throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: "ENOTFOUND" });
        },
        upstreamCa: [upstreamCa.cert],
      });
      await egress.start();
      engine = new DockerEngine({ ...(host ? { host } : {}), instance, log: (l) => logLines.push(l), sweepMs: 3_600_000, egress: { via: "host", address: `host.docker.internal:${egress.proxy.address!.port}` } });
      try {
        assert.equal((await engine.health()).egress?.state, "cooperative");
        assert.equal((await inject(app, "POST", "/api/vaults", { name: "notion" })).statusCode, 200);
        const set = await inject(app, "PUT", "/api/credentials/notion/api", { type: "environment_variable", value: SECRET, secret_name: "NOTION_API_KEY", allowed_hosts: [API] });
        assert.equal(set.statusCode, 200, set.body);
        const placeholder = (JSON.parse(set.body) as { credential: { placeholder: string } }).credential.placeholder;

        const tools = new ToolRegistry();
        registerNotifyTools(tools);
        registerSandboxTools(tools, join(dir, "ablage"));
        const mail = new FakeMailAdapter(join(dir, "mailbox"));
        const msg = structuredClone(DEMO.find((d) => d.id === "m-001")!);
        await mail.seed(msg);
        const artifacts = new ArtifactStore(db);
        await artifacts.init();
        const calls: ModelCallOptions[] = [];
        const turns = [
          toolTurn("tu_1", "sandbox.exec", { command: `curl -sS https://${API}/v1/curl -H "Authorization: Bearer $NOTION_API_KEY"`, timeout: "2m" }),
          toolTurn("tu_2", "sandbox.exec", { command: `python3 - <<'EOF'\n${PY}\nEOF`, timeout: "2m" }),
          toolTurn("tu_3", "sandbox.exec", { command: `node -e '${NODE}'`, timeout: "2m" }),
          toolTurn("tu_4", "sandbox.exec", { command: "env | sort", timeout: "1m" }),
          toolTurn("tu_5", "sandbox.exec", { command: "curl -sS https://evil.example.test/ ; echo exit=$?", timeout: "1m" }),
          endTurn("Ergebnis: gelesen."),
        ];
        const runner = new Runner(
          {
            mail,
            store: rt.store,
            ablageRoot: join(dir, "ablage"),
            model: "test-model",
            log: (l) => logLines.push(l),
            sandbox: { provider: () => engine, reason: () => null, caps: { maxCpus: 2, maxMemoryBytes: 4 * 1024 ** 3 }, skillFiles: async () => [], artifacts },
            egress,
            callModel: async (o) => {
              calls.push({ ...o, messages: structuredClone(o.messages) });
              const next = turns[calls.length - 1];
              if (!next) throw new Error(`kein Durchgang ${calls.length}`);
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
        const runId = res.runId!;
        const events = await rt.store.eventsByRun(runId);
        const outputs = events.filter((e) => e.type === "sandbox.output").map((e) => e.data as SandboxOutputData);
        const out = (id: string): string => outputs.filter((o) => o.call_id === id).map((o) => o.text).join("");

        // The API got the value three times, from curl, Python and Node; each got the placeholder back
        assert.deepEqual(
          got.map((g) => [g.url, g.authorization === `Bearer ${SECRET}`]),
          [
            ["/v1/curl", true],
            ["/v1/python", true],
            ["/v1/node", true],
          ],
          JSON.stringify({ curl: out("tu_1"), python: out("tu_2"), node: out("tu_3") }),
        );
        for (const id of ["tu_1", "tu_2", "tu_3"]) assert.match(out(id), new RegExp(`"seen":"Bearer ${placeholder}"`), id);
        // env: the placeholder, the CA bundle, the proxy without its token
        const env = out("tu_4");
        assert.match(env, new RegExp(`^NOTION_API_KEY=${placeholder}$`, "m"));
        assert.match(env, /^HTTPS_PROXY=http:\/\/run-[0-9a-f-]+:\[Proxy-Token\]@host\.docker\.internal:\d+$/m);
        assert.match(env, /^SSL_CERT_FILE=\/skills\/\.ergando\/ca-bundle\.pem$/m);
        // Blocked: curl says the tunnel failed with 403, the run's log says why
        assert.match(out("tu_5"), /403/);
        const accesses = events.filter((e) => e.type === "sandbox.egress").map((e) => e.data as SandboxEgressData);
        assert.deepEqual(
          accesses.map((a) => [a.kind, a.host, a.status, a.blocked ?? null, a.substituted ?? null]),
          [
            ["https", API, 200, null, ["NOTION_API_KEY"]],
            ["https", API, 200, null, ["NOTION_API_KEY"]],
            ["https", API, 200, null, ["NOTION_API_KEY"]],
            ["tunnel", "evil.example.test", 403, "not_allowed", null],
          ],
        );
        const detail = (await inject(app, "GET", `/api/runs/${runId}`)).body;
        assert.match(detail, /GET api\.egress\.test\/v1\/node → 200 · NOTION_API_KEY eingesetzt/);
        assert.match(detail, /blockiert: evil\.example\.test \(nicht erlaubt\)/);
        // The leak scan
        // The proxy and the placeholder are a command's variables, never the container's
        const containerEnv = (await docker.getContainer(`${instance}-agent-notion-leser--egress`).inspect()).Config.Env ?? [];
        assert.ok(!containerEnv.some((e) => e.startsWith("HTTPS_PROXY=") || e.startsWith("NOTION_API_KEY=")), containerEnv.join(" "));
        const exported = (await inject(app, "GET", `/api/runs/${runId}/export`)).body;
        for (const t of [JSON.stringify(events), detail, exported, JSON.stringify(calls), logLines.join("\n"), await databaseText(rt)]) {
          assert.ok(!t.includes(SECRET), "kein Wert");
          assert.doesNotMatch(t, /run-[0-9a-f-]+:[0-9a-f]{48}@/, "kein Token");
        }
      } finally {
        await egress.close();
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
        rmSync(dir, { recursive: true, force: true });
      }
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));

test("Docker (dev): was ein Lauf in der Sandbox mit allowlist laufen lässt, endet vor dem ersten Befehl des nächsten Laufs; die Dateien bleiben", { skip, timeout: 600_000 }, async () => {
  // A process left running could read the next run's proxy token from /proc
  const runA = "0192f000-0000-7000-8000-0000000d0c0a";
  const runB = "0192f000-0000-7000-8000-0000000d0c0b";
  const own = new DockerEngine({ ...(host ? { host } : {}), instance, log: () => undefined, sweepMs: 3_600_000, egress: { via: "host", address: "host.docker.internal:9" } });
  try {
    const spec = sandboxSpecOf({ agent: "proc-test", runId: runA, network: "allowlist", caps: { maxCpus: 1, maxMemoryBytes: 1024 ** 3 } });
    await own.ensure(spec);
    const as = (run: string, command: string) =>
      own.exec(spec.id, { command, env: { RUN_ID: run, HTTPS_PROXY: `http://run-${run}:${"0".repeat(48)}@host.docker.internal:9` }, timeout_ms: 60_000 });
    // The pattern in brackets: the search does not find itself
    const left = "grep -ls 'ergando-left-[b]ehind' /proc/[0-9]*/cmdline | wc -l";
    const started = await as(runA, "setsid -f bash -c 'exec -a ergando-left-behind sleep 300' </dev/null >/dev/null 2>&1; echo kept > ~/kept.txt; echo ok");
    assert.equal(started.exit_code, 0, started.stderr);
    // The same run's next command still sees it: no restart within a run
    assert.equal((await as(runA, left)).stdout.trim(), "1");
    // The next run's first command: the container started anew, the process is gone, the file is there
    const next = await as(runB, `${left}; cat ~/kept.txt`);
    assert.equal(next.exit_code, 0, next.stderr);
    assert.deepEqual(next.stdout.trim().split("\n"), ["0", "kept"]);
    // A command without the allowlist variables changes nothing
    assert.equal((await own.exec(spec.id, { command: "echo plain", timeout_ms: 30_000 })).stdout.trim(), "plain");
  } finally {
    await own.close();
  }
});
