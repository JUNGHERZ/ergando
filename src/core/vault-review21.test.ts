// The vault's hardening, one test per rule: a key with a line break never goes
// out through the HTTP client's error (answers, the run log, the export, the
// database); names with a slash never make two entries one; archiving a vault
// while a value is set leaves no value live; a slower refresh puts no archived
// key back; runs under way take the new key; a value never comes from the
// query string; a typo in the master key is guarded against; the GCM tag length
// is enforced; credentials_set counts as destructive for MCP clients;
// unexpected errors of the vault never go out word for word; a value from the
// environment is not read for references again; the refusal of a plaintext
// password comes in the caller's language; a set without type keeps the kind.

import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import { seedRun } from "../testing/runs.js";
import { runTriggersOnce } from "../engine/loop.js";
import type { Runtime } from "../engine/runtime.js";
import { DEFAULT_PROVIDER, ModelRouter } from "../model/router.js";
import type { ModelCallOptions } from "../model/types.js";
import { fromZod, localizeIssue } from "../registry/issues.js";
import { Source, type Provider } from "../registry/schema.js";
import type { ProviderRecord } from "../registry/store.js";
import { buildTriggerRegistry } from "../triggers/index.js";
import { resolveSecretRefs, type SecretVault } from "../triggers/specs.js";
import { SecretBox, parseMasterKey, type Sealed } from "./secret-box.js";
import type { MongoStateStore } from "./store-mongo.js";
import { VaultError, VaultStore } from "./vault.js";
import { say } from "../i18n/said.js";

const KEY = randomBytes(32).toString("base64");
const OTHER_KEY = randomBytes(32).toString("base64");
const THIRD_KEY = randomBytes(32).toString("base64");

type Method = "GET" | "POST" | "PUT" | "DELETE";
const inject = (app: FastifyInstance, method: Method, url: string, payload?: unknown, token = TOKEN) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": "de" }, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });

const json = (body: string) => JSON.parse(body) as Record<string, unknown>;

/** Everything the process says while `fn` runs: console lines and bus events */
async function watched<T>(rt: Runtime, fn: () => Promise<T>): Promise<{ result: T; said: string }> {
  const lines: string[] = [];
  const keep = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const k of ["log", "error", "warn", "info"] as const) {
    console[k] = (...args: unknown[]) => {
      lines.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack ?? ""}` : typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    };
  }
  const off = rt.bus.subscribe((e) => lines.push(JSON.stringify(e)));
  try {
    const result = await fn();
    return { result, said: lines.join("\n") };
  } finally {
    off();
    Object.assign(console, keep);
  }
}

/** Every document of every collection, as text */
async function databaseText(rt: Runtime): Promise<string> {
  const { db } = (rt.store as MongoStateStore).connection();
  const parts: string[] = [];
  for (const c of await db.listCollections().toArray()) {
    if (c.type === "view") continue;
    for (const doc of await db.collection(c.name).find({}).toArray()) parts.push(JSON.stringify(doc));
  }
  return parts.join("\n");
}

function record(spec: Provider): ProviderRecord {
  return { name: spec.name, spec, created_at: "2026-12-09T09:00:00.000Z", updated_at: "2026-12-09T09:00:00.000Z" };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function callOptions(model: string): ModelCallOptions {
  return { model, system: "SYSTEM", tools: [], messages: [{ role: "user", content: "Hallo" }], maxTokens: 64 };
}

/** An OpenAI-compatible endpoint that answers every chat completion and notes the key it was sent */
function chatNet(): { fetch: typeof fetch; keys: string[] } {
  const keys: string[] = [];
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    keys.push(new Headers(init?.headers).get("authorization") ?? "");
    const body = {
      id: "chatcmpl-test",
      object: "chat.completion",
      created: 1_765_000_000,
      model: "gpt-x",
      choices: [{ index: 0, message: { role: "assistant", content: "OK", refusal: null }, finish_reason: "stop", logprobs: null }],
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: fetchImpl, keys };
}

/** A model API that refuses every key and says it back in its answer, as some proxies do */
async function echoingApi(): Promise<{ url: string; seen: string[]; close: () => Promise<void> }> {
  const seen: string[] = [];
  const server: Server = createServer((req, res) => {
    const key = String(req.headers["x-api-key"] ?? req.headers.authorization ?? "");
    seen.push(key);
    req.resume();
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: `invalid x-api-key: ${key}` } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** A vault whose first answer waits for `release`, and that refuses once `archived` is set */
function gatedVault(value: string): { vault: SecretVault; archive: () => void; release: () => void } {
  let archived = false;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let calls = 0;
  return {
    vault: {
      resolve: async (v: string, n: string): Promise<string> => {
        calls++;
        if (calls === 1) {
          await gate;
          return value;
        }
        if (archived) throw new VaultError("credential_archived", `Der Eintrag ${v}/${n} ist archiviert, sein Wert gelöscht`, { ref: `${v}/${n}` });
        return value;
      },
    },
    archive: () => {
      archived = true;
    },
    release: () => release(),
  };
}

// ---------- Line breaks in keys, keys in error texts ----------

test("Tresor: Werte mit Steuerzeichen und feste Schlüssel mit Leer- oder Nicht-ASCII-Zeichen werden abgelehnt, ohne den Wert zu nennen", () =>
  withServer(
    async (rt, app) => {
      assert.equal((await inject(app, "POST", "/api/vaults", { name: "anbindungen" })).statusCode, 200);
      const cases: Array<[string, string, RegExp]> = [
        ["static_bearer", "sk-ant-TOPSECRET0123456789\nTAILSECRET-XYZ", /Steuerzeichen/],
        ["secret", "Passwort\r\nTOPSECRET", /Steuerzeichen/],
        ["secret", "TOPSECRET\u0000NUL", /Steuerzeichen/],
        ["secret", "TOPSECRET\tTAB", /Steuerzeichen/],
        ["secret", "TOPSECRET\u007fDEL", /Steuerzeichen/],
        ["static_bearer", "sk-ant TOPSECRET mit Leerzeichen", /sichtbaren ASCII-Zeichen/],
        ["static_bearer", "sk-ant-TOPSECRET-ä", /sichtbaren ASCII-Zeichen/],
      ];
      const { said } = await watched(rt, async () => {
        for (const [type, value, why] of cases) {
          const res = await inject(app, "PUT", "/api/credentials/anbindungen/p-schluessel", { type, value });
          assert.equal(res.statusCode, 400, `${type} ${JSON.stringify(value)}: ${res.body}`);
          assert.ok(!res.body.includes("TOPSECRET"), "nie der Wert in der Antwort");
          const body = json(res.body) as { code: string; issues: Array<{ path: string; message: string }> };
          assert.equal(body.code, "invalid_input");
          assert.equal(body.issues[0]?.path, "value");
          assert.match(body.issues[0]?.message ?? "", why);
        }
      });
      assert.ok(!said.includes("TOPSECRET"), "und nicht im Log");
      assert.equal(await rt.vault!.getCredential("anbindungen", "p-schluessel"), null, "nichts gesetzt");
      // A password may hold spaces and umlauts; a fixed key every visible ASCII character
      assert.equal((await inject(app, "PUT", "/api/credentials/anbindungen/imap", { type: "secret", value: "Sehr Geheim – mit Ümlaut" })).statusCode, 200);
      assert.equal((await inject(app, "PUT", "/api/credentials/anbindungen/p-schluessel", { type: "static_bearer", value: "sk-ant-abc_DEF.123~+/=\"\\!" })).statusCode, 200);
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));

test("Tresor: ein Schlüssel, den kein Header trägt, lässt die Anbindung aus, mit Grund und ohne den Schlüssel; es geht nichts hinaus", async () => {
  const BAD = "sk-ant-TOPSECRET0123456789\nTAILSECRET-XYZ";
  const requests: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    requests.push(String(input));
    return new Response("{}", { status: 500 });
  }) as typeof fetch;
  const router = new ModelRouter({
    registry: {
      listProviders: async () => [
        record({ name: "p", kind: "anthropic", base_url: "http://localhost:9", api_key: "${vault:anbindungen/p-schluessel}" }),
        record({ name: "q", kind: "openai", base_url: "http://localhost:9/v1", api_key: "${env:Q_TEST_KEY}" }),
      ],
    },
    // LLM_API_KEY with a line break as well
    env: { apiKey: BAD, baseUrl: "http://localhost:9" },
    vault: { resolve: async () => BAD },
    environment: { Q_TEST_KEY: "sk-q-TOPSECRET\r\nTAILSECRET" },
    fetch: fetchImpl,
  });
  await router.refresh();
  const rows = router.describe();
  assert.deepEqual(rows.map((r) => [r.name, r.ready]), [[DEFAULT_PROVIDER, false], ["p", false], ["q", false]]);
  for (const r of rows) assert.match(say("de", r.error ?? ""), /sichtbare ASCII-Zeichen/, r.name);
  const fromDefault = router.resolve(undefined, "claude-sonnet-5-5");
  assert.ok(fromDefault && "error" in fromDefault, "ein unbrauchbarer LLM_API_KEY ist ein Fehler, nicht „keine Anbindung“");
  const everything = JSON.stringify([
    rows,
    router.resolve({ provider: "p", name: "claude-sonnet-5-5" }, "d"),
    fromDefault,
    await router.test("p", "claude-sonnet-5-5"),
    await router.test("q", "gpt-x"),
    await router.test(DEFAULT_PROVIDER, "claude-sonnet-5-5"),
    await router.listModels("p").catch((err: Error) => err.message),
    await router.listModels(DEFAULT_PROVIDER).catch((err: Error) => err.message),
  ]);
  assert.ok(!everything.includes("TOPSECRET") && !everything.includes("TAILSECRET"), everything);
  assert.deepEqual(requests, [], "mit so einem Schlüssel geht keine Anfrage hinaus");

  // Spaces and line breaks around a key (a .env with CRLF) are dropped, as the HTTP client did: such a key still works
  const net = chatNet();
  const around = new ModelRouter({
    registry: { listProviders: async () => [record({ name: "q", kind: "openai", base_url: "https://one.example/v1", api_key: "${env:Q_TEST_KEY}" })] },
    env: { apiKey: "sk-standard-0123\r\n", baseUrl: "http://localhost:9" },
    environment: { Q_TEST_KEY: " sk-q-0123456789\r\n" },
    fetch: net.fetch,
  });
  await around.refresh();
  assert.deepEqual(around.describe().map((r) => [r.name, r.ready]), [[DEFAULT_PROVIDER, true], ["q", true]]);
  const q = around.resolve({ provider: "q", name: "gpt-x" }, "d");
  assert.ok(q && !("error" in q));
  await q.call(callOptions("gpt-x"));
  assert.deepEqual(net.keys, ["Bearer sk-q-0123456789"]);
});

test("Tresor: kein Schlüssel in providers.test, models.list, einem Lauf, seinem Export, dem Log oder der Datenbank — auch wenn die Gegenseite ihn zurückgibt", () =>
  withServer(
    async (rt, app) => {
      // Visible ASCII, with a quote and a backslash: in the JSON of the provider's answer it stands escaped
      const SECRET = 'sk-ant-ECHO"TOPSECRET\\0123456789';
      const api = await echoingApi();
      try {
        const client = await rt.tokens!.create("n8n");
        const bodies: string[] = [];
        const { said } = await watched(rt, async () => {
          const call = async (method: Method, url: string, payload?: unknown, token = TOKEN) => {
            const res = await inject(app, method, url, payload, token);
            bodies.push(res.body);
            return res;
          };
          assert.equal((await call("POST", "/api/vaults", { name: "anbindungen" })).statusCode, 200);
          assert.equal((await call("PUT", "/api/credentials/anbindungen/p-schluessel", { type: "static_bearer", value: SECRET })).statusCode, 200);
          const provider = await call("POST", "/api/providers", { provider: { name: "p", kind: "anthropic", base_url: api.url, api_key: "${vault:anbindungen/p-schluessel}" } });
          assert.equal(provider.statusCode, 200, provider.body);

          const tested = await call("POST", "/api/providers/test", { name: "p", model: "claude-sonnet-5-5" }, client.token);
          assert.equal(json(tested.body).ok, false);
          assert.match(String(json(tested.body).error), /401/);
          const models = await call("GET", "/api/models?provider=p", undefined, client.token);
          assert.equal(models.statusCode, 502);

          // A run on that provider
          const runner = rt.runner as unknown as { deps: { resolveModel?: (m: unknown) => unknown; demoHeuristic?: boolean } };
          runner.deps.resolveModel = (m) => rt.models.resolve(m as Parameters<typeof rt.models.resolve>[0], "claude-sonnet-5-5");
          runner.deps.demoHeuristic = false;
          assert.equal((await call("POST", "/api/sources", { source: { name: "hand", kind: "manual" } })).statusCode, 200);
          const agent = { name: "a1", description: "Test", tools: ["notify.log"], model: { provider: "p", name: "claude-sonnet-5-5" }, triggers: [{ id: "t", source: "hand" }] };
          assert.equal((await call("POST", "/api/agents", { agent })).statusCode, 200);
          assert.equal((await call("POST", "/api/agents/a1/run", { subject: "Hallo", text: "Test" })).statusCode, 200);
          await runTriggersOnce({ triggers: rt.triggers, store: rt.store, agentRegistry: rt.agentRegistry, runner: rt.runner, inbox: rt.inbox, log: () => {} });
          // The scheduler's own pass (agents.run queues one) may have taken the run: wait for its end
          let runs: Array<{ run_id: string; status: string; ts_end: string | null }> = [];
          for (let i = 0; i < 100; i++) {
            runs = json((await call("GET", "/api/runs", undefined, client.token)).body).runs as typeof runs;
            if (runs.length > 0 && runs.every((r) => r.ts_end)) break;
            await sleep(100);
          }
          assert.equal(runs.length, 1);
          assert.equal(runs[0]!.status, "failed");
          const id = runs[0]!.run_id;
          await call("GET", `/api/runs/${id}`, undefined, client.token);
          await call("GET", `/api/runs/${id}/events`, undefined, client.token);
          await call("GET", `/api/runs/${id}/export`, undefined, client.token);
        });
        assert.deepEqual(api.seen, [`Bearer ${SECRET}`, `Bearer ${SECRET}`, `Bearer ${SECRET}`], "der Schlüssel ging wirklich zur Gegenseite: Test, Modellliste, Lauf");
        const escaped = JSON.stringify(SECRET).slice(1, -1);
        const everything = [said, ...bodies, await databaseText(rt)].join("\n");
        for (const piece of ["TOPSECRET", SECRET, escaped]) assert.ok(!everything.includes(piece), `nirgends: ${piece}`);
      } finally {
        await api.close();
      }
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));

test("Tresor: der Export schwärzt auch die Zeile des Laufs, und die Absage des HTTP-Clients ganz, über den Zeilenumbruch hinaus", () =>
  withServer(async (rt, app) => {
    // A run stored by an older version: its error text carries a key with a line break
    const LEAK = 'Headers.append: "Bearer sk-ant-OLDSECRET0123456789\nOLDTAIL-SECRET" is an invalid header value.';
    await seedRun(rt.store, {
      runId: "r-alt",
      skill: "a1/t",
      agent: "a1",
      trigger: "t",
      agentVersion: 1,
      itemId: "i-alt",
      mode: "agent",
      status: "failed",
      events: [{ type: "run.error", data: { message: LEAK } }],
      summary: { detail: LEAK },
    });
    assert.match((await rt.store.getRun("r-alt"))!.detail, /OLDSECRET/, "der Lauf hält den alten Text");
    const res = await inject(app, "GET", "/api/runs/r-alt/export");
    assert.equal(res.statusCode, 200);
    assert.ok(!res.body.includes("OLDSECRET") && !res.body.includes("OLDTAIL"), res.body);
    const page = json(res.body) as { run: { detail: string; run_id: string }; events: Array<{ type: string; data: { message?: string } }> };
    assert.equal(page.run.run_id, "r-alt");
    assert.equal(page.run.detail, 'Headers.append: "[geschwärzt]" is an invalid header value.');
    assert.equal(page.events.find((e) => e.type === "run.error")?.data.message, 'Headers.append: "[geschwärzt]" is an invalid header value.');
  }));

// ---------- Names ----------

test("Tresor: Namen von Tresoren und Einträgen folgen dem Muster der Registry, ein Schrägstrich macht keine zwei Einträge zu einem", () =>
  withServer(
    async (rt, app) => {
      for (const name of ["a/b", "Kunde Müller <b>", "Gross", "-x", "a--b", "x".repeat(65), ""]) {
        const res = await inject(app, "POST", "/api/vaults", { name });
        assert.equal(res.statusCode, 400, `${JSON.stringify(name)}: ${res.body}`);
      }
      assert.equal((await inject(app, "POST", "/api/vaults", { name: "a" })).statusCode, 200);
      const slashed = await inject(app, "PUT", "/api/credentials/a/b%2Fc", { type: "secret", value: "ERSTER-WERT" });
      assert.equal(slashed.statusCode, 400, slashed.body);
      assert.equal((json(slashed.body).issues as Array<{ path: string }>)[0]?.path, "name");
      assert.equal((await inject(app, "PUT", "/api/credentials/a%2Fb/c", { type: "secret", value: "ZWEITER-WERT" })).statusCode, 400);
      assert.equal((await inject(app, "GET", "/api/credentials?vault=a%2Fb")).statusCode, 400);
      assert.equal((await inject(app, "DELETE", "/api/credentials/a/B")).statusCode, 400);
      assert.equal((await inject(app, "DELETE", "/api/vaults/a%2Fb")).statusCode, 400);
      // The store refuses on its own too
      const vault = rt.vault!;
      const badName = (err: unknown) => err instanceof VaultError && err.code === "bad_name";
      await assert.rejects(vault.createVault({ name: "a/b", by: "test" }), badName);
      await assert.rejects(vault.setCredential({ vault: "a", name: "b/c", type: "secret", value: "x", by: "test" }), badName);
      await assert.rejects(vault.setCredential({ vault: "a/b", name: "c", type: "secret", value: "x", by: "test" }), badName);
      await assert.rejects(vault.resolve("a", "b/c"), badName);
      await assert.rejects(vault.archiveCredential("a", "b/c", "test"), badName);
      await assert.rejects(vault.archiveVault("a/b", "test"), badName);
      assert.deepEqual(json((await inject(app, "GET", "/api/credentials")).body).credentials, []);
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));

// ---------- Archiving a vault while a value is set ----------

test("Tresor: Archivieren eines Tresors und Setzen eines Werts kreuzen sich nicht, und ein archivierter Tresor gibt nichts heraus", () =>
  withServer(
    async (rt) => {
      const vault = rt.vault!;
      let live = 0;
      for (let i = 0; i < 30; i++) {
        const v = `race-${i}`;
        await vault.createVault({ name: v, by: "test" });
        await vault.setCredential({ vault: v, name: "x", type: "secret", value: "alt", by: "test" });
        await Promise.all([vault.setCredential({ vault: v, name: "y", type: "secret", value: "NEU", by: "test" }).catch(() => null), vault.archiveVault(v, "test")]);
        if ((await vault.listCredentials(v)).some((r) => !r.archived_at && r.set)) live++;
        await assert.rejects(vault.resolve(v, "y"), (err: unknown) => err instanceof VaultError);
      }
      assert.equal(live, 0, `${live} von 30 ließen einen Wert in einem archivierten Tresor`);
      // Setting into an archived vault fails and says so
      await assert.rejects(vault.setCredential({ vault: "race-0", name: "z", type: "secret", value: "x", by: "test" }), (err: unknown) => err instanceof VaultError && err.code === "vault_archived");
      // Even a live entry in an archived vault (as such a race could leave one) gives nothing out
      await vault.createVault({ name: "alt", by: "test" });
      await vault.setCredential({ vault: "alt", name: "geheim", type: "secret", value: "NOCH-DA", by: "test" });
      const { db } = (rt.store as MongoStateStore).connection();
      await db.collection<{ _id: string; archived_at?: Date }>("vaults").updateOne({ _id: "alt" }, { $set: { archived_at: new Date() } });
      await assert.rejects(vault.resolve("alt", "geheim"), (err: unknown) => err instanceof VaultError && err.code === "vault_archived");
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));

// ---------- Refresh one pass at a time ----------

test("Tresor: ein langsamer älterer Durchgang bringt einen archivierten Schlüssel nicht zurück, bei Anbindungen wie bei Quellen", () =>
  withServer(async (rt) => {
    // The model providers
    const gated = gatedVault("KEY-V1-0123456789");
    const router = new ModelRouter({
      registry: { listProviders: async () => [record({ name: "p", kind: "anthropic", base_url: "http://localhost:9", api_key: "${vault:anbindungen/p-schluessel}" })] },
      env: { apiKey: "", baseUrl: "" },
      vault: gated.vault,
    });
    const pass = router.refresh(); // the scheduler's pass reads the value and is slow
    await sleep(20);
    gated.archive(); // credentials.archive …
    const after = router.refresh(); // … and its afterVaultChange
    gated.release();
    await Promise.all([pass, after]);
    const row = router.describe().find((r) => r.name === "p");
    assert.equal(row?.ready, false, JSON.stringify(row));
    assert.match(say("de", row?.error ?? ""), /archiviert/);

    // The sources
    const saved = await rt.agentRegistry.saveSource({ name: "postfach", kind: "imap", params: { host: "127.0.0.1", port: 9, tls: false, starttls: false, user: "u@example.de", password: "${vault:kunde/imap}" } });
    assert.ok(saved.ok);
    const gatedSource = gatedVault("IMAP-V1");
    const triggers = buildTriggerRegistry(rt.config, rt.store, rt.agentRegistry, { vault: gatedSource.vault });
    try {
      const first = triggers.refresh();
      await sleep(20);
      gatedSource.archive();
      const second = triggers.refresh();
      gatedSource.release();
      await Promise.all([first, second]);
      const source = triggers.describe().find((s) => s.name === "postfach");
      assert.equal(source?.enabled, false, JSON.stringify(source));
      assert.match(say("de", source?.error ?? ""), /archiviert/);
    } finally {
      await triggers.disposeAll();
    }
  }));

// ---------- Runs under way ----------

test("Tresor: ein laufender Lauf nimmt einen neuen Schlüssel mit der nächsten Anfrage und hält bei einem archivierten an", async () => {
  let value = "sk-eins-0123456789";
  let archived = false;
  const vault: SecretVault = {
    resolve: async (v, n) => {
      if (archived) throw new VaultError("credential_archived", `Der Eintrag ${v}/${n} ist archiviert, sein Wert gelöscht`);
      return value;
    },
  };
  const net = chatNet();
  const router = new ModelRouter({
    registry: { listProviders: async () => [record({ name: "llm", kind: "openai", base_url: "https://one.example/v1", api_key: "${vault:kunde/llm}" })] },
    env: { apiKey: "", baseUrl: "" },
    vault,
    fetch: net.fetch,
  });
  await router.refresh();
  // A run resolves its provider once, when it begins
  const resolved = router.resolve({ provider: "llm", name: "gpt-x" }, "d");
  assert.ok(resolved && !("error" in resolved));
  await resolved.call(callOptions("gpt-x"));
  value = "sk-zwei-0123456789";
  await router.refresh();
  await resolved.call(callOptions("gpt-x"));
  assert.deepEqual(net.keys, ["Bearer sk-eins-0123456789", "Bearer sk-zwei-0123456789"], "die nächste Anfrage nimmt den neuen Wert");
  archived = true;
  await router.refresh();
  await assert.rejects(resolved.call(callOptions("gpt-x")), /archiviert/);
  assert.equal(net.keys.length, 2, "mit archiviertem Schlüssel geht nichts hinaus");
});

// ---------- The value from the body only ----------

test("Tresor: credentials.set nimmt den Wert nur aus dem Body, nie aus der Adresse", () =>
  withServer(
    async (rt, app) => {
      assert.equal((await inject(app, "POST", "/api/vaults", { name: "kunde" })).statusCode, 200);
      const res = await inject(app, "PUT", "/api/credentials/kunde/imap?type=secret&value=GEHEIM-IN-DER-URL");
      assert.equal(res.statusCode, 400, res.body);
      assert.equal(json(res.body).code, "body_only");
      assert.match(String(json(res.body).error), /JSON-Body/);
      assert.ok(!res.body.includes("GEHEIM-IN-DER-URL"));
      // Also with a value in the body beside it: nothing is set
      assert.equal((await inject(app, "PUT", "/api/credentials/kunde/imap?value=GEHEIM-IN-DER-URL", { type: "secret", value: "aus-dem-body" })).statusCode, 400);
      assert.equal(await rt.vault!.getCredential("kunde", "imap"), null, "nichts gesetzt");
      // Everything else still comes from the query
      assert.equal((await inject(app, "PUT", "/api/credentials/kunde/imap?type=static_bearer", { value: "sk-aus-dem-body" })).statusCode, 200);
      assert.equal((await rt.vault!.getCredential("kunde", "imap"))?.type, "static_bearer");
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));

// ---------- A typo in the master key ----------

test("Tresor: stehen Werte unter einem fremden Hauptschlüssel, setzt credentials.set nur mit rekey, und die Liste nennt alle fremden Schlüssel", () =>
  withServer(
    async (rt, app) => {
      const { db } = (rt.store as MongoStateStore).connection();
      const other = new SecretBox(parseMasterKey(OTHER_KEY)!);
      const third = new SecretBox(parseMasterKey(THIRD_KEY)!);
      const current = new SecretBox(parseMasterKey(KEY)!);
      const before = new VaultStore(db, other);
      await before.createVault({ name: "kunde", by: "test" });
      await before.setCredential({ vault: "kunde", name: "a", type: "secret", value: "ALT-A", by: "test" });
      await before.setCredential({ vault: "kunde", name: "b", type: "secret", value: "ALT-B", by: "test" });
      await new VaultStore(db, third).setCredential({ vault: "kunde", name: "c", type: "secret", value: "ALT-C", by: "test", rekey: true });

      const listed = json((await inject(app, "GET", "/api/vaults")).body).master_key;
      assert.deepEqual(listed, {
        state: "wrong",
        configured: true,
        sealed_with: other.keyId,
        foreign_keys: [
          { key: other.keyId, entries: 2 },
          { key: third.keyId, entries: 1 },
        ],
      });

      // The configured key may be the typo: setting without rekey is refused and says what to check
      const refused = await inject(app, "PUT", "/api/credentials/kunde/neu", { type: "secret", value: "NEU-WERT" });
      assert.equal(refused.statusCode, 409, refused.body);
      const body = json(refused.body) as { code: string; error: string; foreign_keys: unknown };
      assert.equal(body.code, "vault_rekey_needed");
      assert.match(body.error, /vertippt/);
      for (const id of [other.keyId, third.keyId, current.keyId]) assert.ok(body.error.includes(id), `nennt ${id}`);
      assert.deepEqual(body.foreign_keys, listed && (listed as { foreign_keys: unknown }).foreign_keys);
      assert.ok(!refused.body.includes("NEU-WERT"));
      assert.equal(await rt.vault!.getCredential("kunde", "neu"), null, "nichts gesetzt");
      const en = await app.inject({ method: "PUT", url: "/api/credentials/kunde/neu", headers: { authorization: `Bearer ${TOKEN}`, "accept-language": "en" }, payload: { value: "NEU-WERT" } });
      assert.match(json(en.body).error as string, /typo/);

      // On purpose: with rekey, under the configured key
      assert.equal((await inject(app, "PUT", "/api/credentials/kunde/a", { value: "NEU-A", rekey: true })).statusCode, 200);
      assert.equal(await rt.vault!.resolve("kunde", "a"), "NEU-A");
      const left = (json((await inject(app, "GET", "/api/vaults")).body).master_key as { foreign_keys: Array<{ key: string; entries: number }> }).foreign_keys;
      assert.deepEqual(new Set(left.map((k) => `${k.key}:${k.entries}`)), new Set([`${other.keyId}:1`, `${third.keyId}:1`]));
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));

// ---------- The GCM tag ----------

test("Tresor: ein versiegelter Wert öffnet sich nur im vollen Format — 16-Byte-Tag, 12-Byte-IV, Version 1", () =>
  withServer(
    async (rt) => {
      const box = new SecretBox(randomBytes(32));
      const sealed = box.seal("hallo", "credential:a/b");
      assert.equal(box.open(sealed, "credential:a/b"), "hallo");
      const tag = Buffer.from(sealed.tag, "base64");
      for (const n of [4, 8, 12, 15]) {
        assert.throws(() => box.open({ ...sealed, tag: tag.subarray(0, n).toString("base64") }, "credential:a/b"), `Tag mit ${n} Byte`);
      }
      assert.throws(() => box.open({ ...sealed, iv: Buffer.from(sealed.iv, "base64").subarray(0, 8).toString("base64") }, "credential:a/b"));
      assert.throws(() => box.open({ ...sealed, v: 2 } as unknown as Sealed, "credential:a/b"));

      // In the vault: a cut tag says the value cannot be opened, without crypto words and without a value
      const vault = rt.vault!;
      await vault.createVault({ name: "kunde", by: "test" });
      await vault.setCredential({ vault: "kunde", name: "a", type: "secret", value: "GEHEIM-A", by: "test" });
      const { db } = (rt.store as MongoStateStore).connection();
      const credentials = db.collection<{ _id: string; sealed: Sealed }>("credentials");
      const doc = await credentials.findOne({ _id: "kunde/a" });
      await credentials.updateOne({ _id: "kunde/a" }, { $set: { "sealed.tag": Buffer.from(doc!.sealed.tag, "base64").subarray(0, 4).toString("base64") } });
      await assert.rejects(vault.resolve("kunde", "a"), (err: unknown) => err instanceof VaultError && err.code === "unreadable" && !err.message.includes("GEHEIM"));
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));

// ---------- credentials_set is destructive for MCP clients ----------

test("Tresor: credentials_set gilt für MCP-Clients als destruktiv, in OpenAPI als x-destructive", () =>
  withServer(async (_rt, app) => {
    await app.listen({ port: 0, host: "127.0.0.1" });
    const port = (app.server.address() as AddressInfo).port;
    const client = new Client({ name: "ergando-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
    try {
      const { tools } = await client.listTools();
      const set = tools.find((t) => t.name === "credentials_set");
      assert.equal(set?.annotations?.destructiveHint, true);
      assert.equal(set?.annotations?.readOnlyHint, false);
      assert.equal(tools.find((t) => t.name === "credentials_list")?.annotations?.destructiveHint, false);
    } finally {
      await client.close();
    }
    const doc = json((await inject(app, "GET", "/api/openapi.json")).body) as { paths: Record<string, Record<string, Record<string, unknown>>> };
    assert.equal(doc.paths["/api/credentials/{vault}/{name}"]?.put?.["x-destructive"], true);
  }));

// ---------- Unexpected errors of the vault ----------

test("Tresor: ein unerwarteter Fehler beim Öffnen geht nicht wörtlich hinaus, nur ins Server-Log", async () => {
  const lines: string[] = [];
  const keep = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  let res: Awaited<ReturnType<typeof resolveSecretRefs>>;
  try {
    const broken: SecretVault = {
      resolve: async () => {
        throw new Error("MongoServerError: connection to mongodb://admin:Datenbank-Passwort@db:27017 refused");
      },
    };
    res = await resolveSecretRefs({ password: "${vault:kunde/imap}" }, {}, broken);
  } finally {
    console.error = keep;
  }
  assert.equal(res.params.password, "");
  assert.equal(res.errors.length, 1);
  assert.match(say("de", res.errors[0] ?? ""), /kunde\/imap ließ sich nicht öffnen; Einzelheiten stehen im Server-Log/);
  // Neither the words nor the params of the text carry the database's details
  const told = JSON.stringify(res.errors);
  assert.ok(!told.includes("Datenbank-Passwort") && !told.includes("MongoServerError"), told);
  assert.ok(lines.some((l) => l.includes("MongoServerError")), "die Einzelheiten stehen im Server-Log");
  // The vault's own refusals still say why
  const archived: SecretVault = {
    resolve: async () => {
      throw new VaultError("credential_archived", "Der Eintrag kunde/imap ist archiviert, sein Wert gelöscht", { ref: "kunde/imap" });
    },
  };
  const refused = (await resolveSecretRefs({ password: "${vault:kunde/imap}" }, {}, archived)).errors[0] ?? "";
  assert.match(say("de", refused), /kunde\/imap ist archiviert, sein Wert gelöscht/);
  // … in the caller's language
  assert.match(say("en", refused), /kunde\/imap is archived/);
});

// ---------- One reference per field, resolved once ----------

test("Tresor: jedes Geheimnis-Feld wird genau einmal aus seinem Verweis aufgelöst — ein Wert aus der Umgebung wird nicht noch einmal gelesen", async () => {
  const asked: string[] = [];
  const vault: SecretVault = {
    resolve: async (v, n) => {
      asked.push(`${v}/${n}`);
      return "AUS-DEM-TRESOR";
    },
  };
  const once = await resolveSecretRefs({ password: "${env:INDIRECT}" }, { INDIRECT: "${vault:kunde/geheim}" }, vault);
  assert.deepEqual(once, { params: { password: "${vault:kunde/geheim}" }, errors: [] });
  assert.deepEqual(asked, [], "der Tresor wurde nicht gefragt");
  // A field is one whole reference: text around one, or two of them, resolve nothing
  for (const value of ["x${env:A}", "${env:A}${env:A}", "${vault:kunde/geheim} ", "${env:A}${vault:kunde/geheim}"]) {
    const r = await resolveSecretRefs({ password: value }, { A: "wert-a" }, vault);
    assert.equal(r.params.password, "", value);
    assert.match(say("de", r.errors), /genau einen Verweis/, value);
  }
  assert.deepEqual(asked, []);
  // Whole references work as before
  const whole = await resolveSecretRefs({ password: "${vault:kunde/geheim}", api_key: "${env:A}", host: "imap.example.de" }, { A: "wert-a" }, vault);
  assert.deepEqual(whole, { params: { password: "AUS-DEM-TRESOR", api_key: "wert-a", host: "imap.example.de" }, errors: [] });
});

// ---------- The refusal of a plaintext password, translated ----------

test("Tresor: die Ablehnung eines Klartext-Passworts kommt in der Sprache des Aufrufers und nennt den Tresor", () =>
  withServer(async (_rt, app) => {
    const parsed = Source.safeParse({ name: "x", kind: "imap", params: { host: "h", user: "u", password: "klartext" } }, { reportInput: true });
    assert.ok(!parsed.success);
    const issues = fromZod(parsed.error.issues as Parameters<typeof fromZod>[0]);
    assert.equal(localizeIssue(issues[0]!, "de").message, "ein Verweis wie ${vault:<tresor>/<eintrag>} oder ${env:NAME}, nie das Geheimnis selbst");
    assert.equal(localizeIssue(issues[0]!, "en").message, "a reference like ${vault:<vault>/<entry>} or ${env:NAME}, never the secret itself");
    const res = await inject(app, "POST", "/api/sources", { source: { name: "klartext", kind: "imap", params: { host: "imap.example.de", user: "u@example.de", password: "geheim" } } });
    assert.equal(res.statusCode, 400);
    const issue = (json(res.body).issues as Array<{ path: string; message: string }>).find((i) => i.path.endsWith("password"));
    assert.equal(issue?.message, "ein Verweis wie ${vault:<tresor>/<eintrag>} oder ${env:NAME}, nie das Geheimnis selbst");
  }));

// ---------- A set without type keeps the kind ----------

test("Tresor: ohne type behält ein Eintrag seine Art, ein neuer ist ein secret", () =>
  withServer(
    async (rt, app) => {
      assert.equal((await inject(app, "POST", "/api/vaults", { name: "kunde" })).statusCode, 200);
      assert.equal((await inject(app, "PUT", "/api/credentials/kunde/key", { type: "static_bearer", value: "k1-abcdef" })).statusCode, 200);
      assert.equal((await inject(app, "PUT", "/api/credentials/kunde/key", { value: "k2-abcdef" })).statusCode, 200);
      assert.equal((await rt.vault!.getCredential("kunde", "key"))?.type, "static_bearer", "die Art bleibt");
      // The kept kind's rules hold too
      assert.equal((await inject(app, "PUT", "/api/credentials/kunde/key", { value: "mit Leerzeichen" })).statusCode, 400);
      assert.equal(await rt.vault!.resolve("kunde", "key"), "k2-abcdef");
      assert.equal((await inject(app, "PUT", "/api/credentials/kunde/neu", { value: "ein Passwort" })).statusCode, 200);
      assert.equal((await rt.vault!.getCredential("kunde", "neu"))?.type, "secret");
      // An archived entry comes back with its kind
      const preview = json((await inject(app, "DELETE", "/api/credentials/kunde/key")).body);
      assert.equal((await inject(app, "DELETE", `/api/credentials/kunde/key?confirm_token=${String(preview.confirm_token)}`)).statusCode, 200);
      assert.equal((await inject(app, "PUT", "/api/credentials/kunde/key", { value: "k3-abcdef" })).statusCode, 200);
      assert.equal((await rt.vault!.getCredential("kunde", "key"))?.type, "static_bearer");
      // A kind named on purpose changes it
      assert.equal((await inject(app, "PUT", "/api/credentials/kunde/key", { type: "secret", value: "jetzt ein Passwort" })).statusCode, 200);
      assert.equal((await rt.vault!.getCredential("kunde", "key"))?.type, "secret");
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));

// ---------- Whether a master key is configured ----------

test("Tresor: vaults.list sagt mit master_key.configured, ob sich überhaupt ein Wert setzen lässt", () =>
  withServer(async (_rt, app) => {
    const without = json((await inject(app, "GET", "/api/vaults")).body).master_key;
    assert.deepEqual(without, { state: "unused", configured: false });
  }).then(() =>
    withServer(
      async (_rt, app) => {
        const withKey = json((await inject(app, "GET", "/api/vaults")).body).master_key;
        assert.deepEqual(withKey, { state: "unused", configured: true });
      },
      { ERGANDO_MASTER_KEY: KEY },
    ),
  ));
