// The settings as deploy/compose.split.yaml hands them over: a value the app's .env does not set
// arrives as an empty string, which has to count as not set.
import { strict as assert } from "node:assert";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { load as loadYaml } from "js-yaml";
import { loadConfig } from "./config.js";

test("Konfiguration: leere Werte aus der Compose-Datei gelten als nicht gesetzt (Absender, Port, TLS, Eskalation)", () => {
  const cfg = loadConfig({ SMTP_HOST: "smtp.example.de", SMTP_PORT: "", SMTP_USER: "eingang@example.de", SMTP_PASS: "x", SMTP_TLS: "", SMTP_FROM: "", ESCALATION_NOTIFY_TO: "" });
  assert.equal(cfg.smtp.from, "eingang@example.de", "ohne Absender gilt der Benutzer");
  assert.equal(cfg.smtp.port, 587);
  assert.equal(cfg.smtp.tls, true);
  assert.equal(cfg.escalationNotifyTo, "");
  assert.equal(loadConfig({ SMTP_USER: "eingang@example.de" }).smtp.from, "eingang@example.de");
  assert.equal(loadConfig({ SMTP_USER: "eingang@example.de", SMTP_FROM: "ergando@example.de" }).smtp.from, "ergando@example.de");
});

test("Konfiguration: ein leerer LLM_API_KEY verdeckt REQUESTY_API_KEY nicht; leere Adresse, Modell, Effort und Grenze gelten als nicht gesetzt", () => {
  const cfg = loadConfig({ LLM_API_KEY: "", REQUESTY_API_KEY: "rq-key", LLM_BASE_URL: "", LLM_MODEL: "", LLM_EFFORT: "", LLM_MAX_TOKENS: "" });
  assert.equal(cfg.llm.apiKey, "rq-key", "der Schlüssel unter REQUESTY_API_KEY");
  assert.equal(cfg.llm.baseUrl, "https://router.requesty.ai");
  assert.equal(cfg.llm.model, "claude-opus-5-5");
  assert.equal(cfg.llm.effort, "medium");
  assert.equal(cfg.llm.maxTokens, 64_000);
  assert.equal(loadConfig({ LLM_API_KEY: "", REQUESTY_API_KEY: "" }).llm.apiKey, undefined, "beide leer: kein Schlüssel");
  assert.equal(loadConfig({ LLM_API_KEY: "llm-key", REQUESTY_API_KEY: "rq-key" }).llm.apiKey, "llm-key", "beide gesetzt: LLM_API_KEY");
  const set = loadConfig({ LLM_BASE_URL: "https://router.eu.requesty.ai/", LLM_MODEL: "claude-sonnet-5", LLM_EFFORT: "high", LLM_MAX_TOKENS: "8000" }).llm;
  assert.deepEqual([set.baseUrl, set.model, set.effort, set.maxTokens], ["https://router.eu.requesty.ai", "claude-sonnet-5", "high", 8000]);
});

test("deploy/compose.split.yaml reicht die Einstellungen des Standard-Anbieters an den Kern durch, leer als nicht gesetzt", async () => {
  const doc = loadYaml(await readFile(new URL("../../deploy/compose.split.yaml", import.meta.url), "utf8")) as { services: { core: { environment: Record<string, string> } } };
  const env = doc.services.core.environment;
  for (const name of ["LLM_API_KEY", "REQUESTY_API_KEY", "LLM_BASE_URL", "LLM_MODEL", "LLM_EFFORT", "LLM_MAX_TOKENS"]) {
    assert.equal(env[name], `\${${name}:-}`, `${name} kommt durch`);
  }
});

test("deploy/compose.split.yaml reicht jede Einstellung des Kerns durch, außer denen des Containers, der Entwicklung und des eigenen SMTP-Eingangs", async () => {
  // The compose file hands over only what it names: a setting in the app's .env that it leaves out (such as
  // TRIGGER_WEBHOOK_ENABLED or WEBHOOK_TOKEN) never reaches the core. So every setting config.ts reads has to be
  // named here, or be one of those left out on purpose
  const doc = loadYaml(await readFile(new URL("../../deploy/compose.split.yaml", import.meta.url), "utf8")) as { services: { core: { environment: Record<string, string> } } };
  const env = doc.services.core.environment;
  const source = await readFile(new URL("../../src/core/config.ts", import.meta.url), "utf8");
  const read = new Set([...source.matchAll(/\benv\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]!));
  const leftOut = new Set([
    // set by the image and the entrypoint
    "DATA_DIR", "DEMO_DIR", "UI_DIR", "HTTP_PORT", "MONGO_URI", "MONGO_DB", "DOCKER_HOST", "FAKE_SEED_ON_START",
    // only for development on one machine, never in this deployment
    "ERGANDO_MCP_ALLOW_LOCAL", "ERGANDO_WEBHOOK_ALLOW_LOCAL", "ERGANDO_EGRESS_HOST",
    // Ergando's own SMTP receiver needs port 25, an MX and a certificate: not in this file (OPERATIONS)
    "ERGANDO_INBOUND_DOMAIN", "ERGANDO_INBOUND_HOSTNAME", "ERGANDO_INBOUND_SMTP_HOST", "ERGANDO_INBOUND_SMTP_PORT", "ERGANDO_INBOUND_TLS_CERT", "ERGANDO_INBOUND_TLS_KEY",
  ]);
  const missing = [...read].filter((name) => !leftOut.has(name) && !(name in env));
  assert.deepEqual(missing, [], "jede dieser Einstellungen fehlt in der Compose-Datei");
  for (const name of ["TRIGGER_WEBHOOK_ENABLED", "WEBHOOK_TOKEN", "POLL_INTERVAL_MS", "ERGANDO_MAX_PARALLEL", "INBOX_RETENTION_DAYS", "MAX_EMAILS_PER_RUN", "ERGANDO_INBOUND_MAX_SIZE", "ERGANDO_MCP_CIMD"]) {
    assert.equal(env[name], `\${${name}:-}`, `${name} kommt durch, leer als nicht gesetzt`);
  }
  for (const name of ["ERGANDO_MCP_ALLOW_LOCAL", "ERGANDO_WEBHOOK_ALLOW_LOCAL"]) assert.equal(name in env, false, `${name} bleibt draußen`);
  // Empty from the compose file counts as not set; true switches the webhooks on
  assert.equal(loadConfig({ TRIGGER_WEBHOOK_ENABLED: "", WEBHOOK_TOKEN: "" }).webhookEnabled, false);
  assert.equal(loadConfig({ TRIGGER_WEBHOOK_ENABLED: "true", WEBHOOK_TOKEN: "t" }).webhookEnabled, true);
  assert.equal(loadConfig({ POLL_INTERVAL_MS: "", ERGANDO_MAX_PARALLEL: "" }).maxParallel, 4);
});

test("deploy/compose.scale.yaml: jeder Kern bekommt die Einstellungen von compose.split.yaml und die Datenbank als eigenen Dienst, startet keinen mongod und hat kein Netz allowlist", async () => {
  type Service = { environment?: Record<string, string>; command?: string[]; depends_on?: Record<string, { condition: string }>; deploy?: { replicas: unknown }; volumes?: string[] };
  const read = async (name: string) => (loadYaml(await readFile(new URL(`../../deploy/${name}`, import.meta.url), "utf8")) as { services: Record<string, Service> }).services;
  const split = await read("compose.split.yaml");
  const scale = await read("compose.scale.yaml");
  const env = scale.core!.environment!;
  // The same settings as the production file, but the way to the egress proxy, and MONGO_URI on the mongo service
  const expected = Object.entries(split.core!.environment!).filter(([name]) => name !== "ERGANDO_EGRESS_PORT");
  assert.deepEqual(Object.fromEntries(Object.entries(env).filter(([name]) => name !== "MONGO_URI")), Object.fromEntries(expected));
  assert.equal(env.MONGO_URI, "mongodb://mongo:27017/ergando?replicaSet=rs0");
  assert.equal(scale.core!.deploy?.replicas, "${CORE_REPLICAS:-2}");
  assert.deepEqual(scale.core!.depends_on, { mongo: { condition: "service_healthy" } });
  assert.deepEqual(scale.core!.volumes, ["files:/data/files"], "one files volume for every replica");
  // The database as the built-in one starts it: replica set rs0, transactions end after 10 s
  const command = scale.mongo!.command!.join(" ");
  assert.match(command, /--replSet rs0\b/);
  assert.match(command, /transactionLifetimeLimitSeconds=10\b/);
  // No relay to an egress proxy: the allowlist is not there yet with several cores (fail closed)
  assert.equal("SANDBOX_EGRESS_UPSTREAM" in (scale.runner!.environment ?? {}), false);
  assert.equal("SANDBOX_EGRESS_UPSTREAM" in (split.runner!.environment ?? {}), true, "compose.split.yaml keeps its relay");
  // The entrypoint starts its own mongod only for a MONGO_URI on this machine: the case of docker/entrypoint.sh, run as it is
  const entry = await readFile(new URL("../../docker/entrypoint.sh", import.meta.url), "utf8");
  const decision = /case "\$MONGO_URI" in[\s\S]*?esac/.exec(entry)?.[0];
  assert.ok(decision, "the decision is in the entrypoint");
  const { execFileSync } = await import("node:child_process");
  const embedded = (uri: string) => execFileSync("/bin/sh", ["-c", `${decision}\nprintf %s "$EMBEDDED_MONGO"`], { env: { PATH: process.env.PATH ?? "", MONGO_URI: uri } }).toString();
  assert.equal(embedded(env.MONGO_URI), "0", "no mongod of its own with the mongo service");
  assert.equal(embedded("mongodb://127.0.0.1:27017/ergando?replicaSet=rs0"), "1", "the built-in one as before");
});
