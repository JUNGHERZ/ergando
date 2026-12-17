// A run with the network allowlist end to end, without Docker: the
// agent binds a vault with an environment_variable entry, its sandbox (the
// fake provider) gets the proxy's address, the egress CA in its spec and the
// placeholder as a variable, and its "command" calls a local HTTPS server
// through the core's egress proxy as curl would: CONNECT with the run's token,
// TLS that trusts the egress CA, the placeholder in a header. The server gets
// the value; the run's output, events, rows, export, the model's view, the log
// and the database hold neither the value nor the run's token; a host that is
// not allowed is blocked and logged in the run; after the run the token is
// worthless.

import { strict as assert } from "node:assert";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as tlsConnect } from "node:tls";
import type { AddressInfo, Socket } from "node:net";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import { FakeSandboxes, type FakeBox } from "../testing/sandbox.js";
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
import type { ExecOptions } from "../sandbox/types.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { SandboxEgressData, SandboxOutputData } from "../core/run-log.js";
import type { Runtime } from "../engine/runtime.js";

const KEY = randomBytes(32).toString("base64");
const SECRET = `ntn_${randomBytes(20).toString("hex")}`;
const HOST = "api.notion.test";

type Method = "GET" | "POST" | "PUT";
const inject = (app: FastifyInstance, method: Method, url: string, payload?: unknown) =>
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

function toolTurn(id: string, tool: string, args: Record<string, unknown>): ModelTurn {
  return { stopReason: "tool_use", text: "", toolCalls: [{ id, name: tool, args }], content: [{ type: "tool_use", id, name: tool.replace(/\./g, "__"), input: args }], usage: { in: 100, out: 20 } };
}

function endTurn(text: string): ModelTurn {
  return { stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 50, out: 10 } };
}

/** What curl does with HTTPS_PROXY: CONNECT with the proxy URL's user and password, TLS that trusts the bundle, one request */
async function viaProxy(env: Record<string, string>, ca: string, host: string, path: string, headers: Record<string, string>): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> {
  const proxy = new URL(env.HTTPS_PROXY!);
  const auth = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`;
  const { status, socket, text } = await new Promise<{ status: number; socket: Socket; text: string }>((resolve, reject) => {
    const req = httpRequest({ host: proxy.hostname, port: Number(proxy.port), method: "CONNECT", path: `${host}:443`, headers: { "proxy-authorization": auth } });
    req.once("connect", (res: IncomingMessage, sock: Socket, head: Buffer) => {
      sock.on("error", () => undefined);
      if (res.statusCode === 200) return resolve({ status: 200, socket: sock, text: "" });
      let body = head.toString();
      sock.on("data", (d: Buffer) => (body += d.toString()));
      sock.on("close", () => resolve({ status: res.statusCode ?? 0, socket: sock, text: body }));
    });
    req.once("error", reject);
    req.end();
  });
  if (status !== 200) return { status, body: text, headers: {} };
  const tls = tlsConnect({ socket, servername: host, ca: [ca] });
  await new Promise<void>((resolve, reject) => {
    tls.once("secureConnect", () => resolve());
    tls.once("error", reject);
  });
  return new Promise((resolve, reject) => {
    const req = httpRequest({ createConnection: () => tls, path, headers: { host, ...headers } });
    req.once("response", (res) => {
      let body = "";
      res.on("data", (d: Buffer) => (body += d.toString()));
      res.on("end", () => {
        tls.destroy();
        resolve({ status: res.statusCode ?? 0, body, headers: res.headers });
      });
    });
    req.once("error", reject);
    req.end();
  });
}

test("Ein Lauf mit allowlist: das Skript nutzt den Platzhalter, der Server bekommt den Wert, und nirgends steht Wert oder Token", () =>
  withServer(
    async (rt, app) => {
      const dir = mkdtempSync(join(tmpdir(), "ergando-egress-run-"));
      const upstreamCa = await MemoryCa.create("Upstream Test CA");
      const leaf = await upstreamCa.leaf(HOST);
      const got: Array<{ url: string; headers: IncomingHttpHeaders }> = [];
      const server = createHttpsServer({ cert: leaf.cert, key: leaf.key }, (req, res) => {
        got.push({ url: req.url ?? "", headers: req.headers });
        // An API that answers with what it got: the value would come back to the sandbox
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, seen: req.headers.authorization }));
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
        listen: { port: 0, host: "127.0.0.1" },
        // The test's API on 127.0.0.1; every other name stays behind the guard (and resolves nowhere)
        resolve: async (host) => {
          if (host === HOST) return [{ address: "127.0.0.1", family: 4, trusted: true, port }];
          throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
        },
        upstreamCa: [upstreamCa.cert],
      });
      await egress.start();
      try {
        // The vault entry, as an operator sets it
        assert.equal((await inject(app, "POST", "/api/vaults", { name: "notion" })).statusCode, 200);
        const set = await inject(app, "PUT", "/api/credentials/notion/api", { type: "environment_variable", value: SECRET, secret_name: "NOTION_API_KEY", allowed_hosts: [HOST] });
        assert.equal(set.statusCode, 200, set.body);
        const placeholder = (JSON.parse(set.body) as { credential: { placeholder: string } }).credential.placeholder;

        const fake = new FakeSandboxes();
        fake.egressProxy = `127.0.0.1:${egress.proxy.address!.port}`;
        const answers: string[] = [];
        let token = "";
        fake.handler = async (box: FakeBox, opts: ExecOptions) => {
          const env = opts.env ?? {};
          token = decodeURIComponent(new URL(env.HTTPS_PROXY!).password);
          if (opts.command.startsWith("env")) return { stdout: Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") };
          if (opts.command.includes("evil")) {
            const r = await viaProxy(env, box.spec.egress_ca!, "evil.example.test", "/", {});
            answers.push(r.body);
            return { exit_code: r.status === 200 ? 0 : 22, stderr: `curl: (56) CONNECT tunnel failed, response ${r.status}\n` };
          }
          const r = await viaProxy(env, box.spec.egress_ca!, HOST, "/v1/pages?token=abc", { authorization: `Bearer ${env.NOTION_API_KEY}` });
          answers.push(r.body, JSON.stringify(r.headers));
          return { stdout: `${r.body}\n`, exit_code: r.status === 200 ? 0 : 1 };
        };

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
          toolTurn("tu_1", "sandbox.exec", { command: "curl -s https://api.notion.test/v1/pages -H \"Authorization: Bearer $NOTION_API_KEY\"" }),
          toolTurn("tu_2", "sandbox.exec", { command: "curl -s https://evil.example.test/" }),
          toolTurn("tu_3", "sandbox.exec", { command: "env" }),
          endTurn("Ergebnis: Seiten gelesen."),
        ];
        const runner = new Runner(
          {
            mail,
            store: rt.store,
            ablageRoot: join(dir, "ablage"),
            model: "test-model",
            log: (l) => logLines.push(l),
            sandbox: {
              provider: () => fake,
              reason: () => null,
              caps: { maxCpus: 2, maxMemoryBytes: 4 * 1024 ** 3 },
              skillFiles: async () => [],
              artifacts,
            },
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
          policy: { forward_recipients: [], allowed_paths: [], network: "allowlist", allow_hosts: [HOST] },
          triggers: [{ id: "lesen", source: "demo-postfach", match: {}, task: "Seiten lesen." }],
        };
        const res = await runner.processMail(jobFromAgent(agent), msg);
        assert.equal(res.status, "ok");
        const runId = res.runId!;

        // The sandbox: its own (agent-…--egress), the egress CA in its spec, the placeholder as the variable
        const box = fake.boxes.get("agent-notion-leser--egress")!;
        assert.equal(box.spec.network, "allowlist");
        assert.match(box.spec.egress_ca ?? "", /BEGIN CERTIFICATE/);
        const cmd = fake.commands.find((c) => c.command.startsWith("curl -s https://api"))!;
        assert.equal(cmd.env?.NOTION_API_KEY, placeholder);
        assert.match(cmd.env?.HTTPS_PROXY ?? "", new RegExp(`^http://run-${runId}:[0-9a-f]{48}@127\\.0\\.0\\.1:\\d+$`));
        assert.equal(cmd.env?.NODE_USE_ENV_PROXY, "1");
        // The API got the value, in the header only; the sandbox got the placeholder back
        assert.equal(got[0]?.headers.authorization, `Bearer ${SECRET}`);
        assert.equal(got[0]?.url, "/v1/pages?token=abc");
        assert.equal((JSON.parse(answers[0]!) as { seen: string }).seen, `Bearer ${placeholder}`);

        // The run's log: the accesses as events, with rows
        const events = await rt.store.eventsByRun(runId);
        const egressEvents = events.filter((e) => e.type === "sandbox.egress").map((e) => e.data as SandboxEgressData);
        assert.deepEqual(
          egressEvents.map((e) => [e.kind, e.host, e.status, e.blocked, e.substituted]),
          [
            ["https", HOST, 200, undefined, ["NOTION_API_KEY"]],
            ["tunnel", "evil.example.test", 403, "not_allowed", undefined],
          ],
        );
        // Each before the command's result, as it happened
        const types = events.map((e) => e.type);
        assert.ok(types.indexOf("sandbox.egress") < types.indexOf("tool.result"), "das Ereignis vor dem Ergebnis des Befehls");
        const detail = JSON.parse((await inject(app, "GET", `/api/runs/${runId}`)).body) as { activity?: Array<{ tool: string; detail: string; status: string }>; rows?: unknown };
        const text = JSON.stringify(detail);
        assert.match(text, /GET api\.notion\.test\/v1\/pages\?token=… → 200 · NOTION_API_KEY eingesetzt/);
        assert.match(text, /blockiert: evil\.example\.test \(nicht erlaubt\)/);
        // The output: the placeholder, and the token cleaned out of `env`
        const output = events.filter((e) => e.type === "sandbox.output").map((e) => (e.data as SandboxOutputData).text).join("");
        assert.ok(output.includes(placeholder));
        assert.match(output, /HTTPS_PROXY=http:\/\/run-[0-9a-f-]+:\[Proxy-Token\]@/);
        // A line in the core's log for the blocked access
        assert.ok(logLines.some((l) => l.includes("blockiert") && l.includes("evil.example.test")));

        // Nowhere the value or the token: events, rows, export, the model's view, the log, answers, the database
        const exported = (await inject(app, "GET", `/api/runs/${runId}/export`)).body;
        const all = [JSON.stringify(events), text, exported, JSON.stringify(calls), logLines.join("\n"), answers.join("\n"), await databaseText(rt)];
        assert.ok(token.length === 48);
        for (const t of all) {
          assert.ok(!t.includes(SECRET), "kein Wert");
          assert.ok(!t.includes(token), "kein Token");
        }
        // The run ended: its token opens nothing any more
        const after = await viaProxy({ HTTPS_PROXY: `http://run-${runId}:${token}@${fake.egressProxy}` }, box.spec.egress_ca!, HOST, "/", {});
        assert.equal(after.status, 407);
        assert.equal(egress.proxy.runs, 0);
      } finally {
        await egress.close();
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
        rmSync(dir, { recursive: true, force: true });
      }
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));
