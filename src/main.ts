// Daemon entry point: optionally seeds the fake mailbox, starts the
// Fastify server (default :8787; /health open, /api/* Bearer-protected,
// /trigger/webhook/:name with its own token, /ui static) and the scheduler.
// SIGTERM/SIGINT trigger a clean shutdown (the scheduler waits for the
// running job, the server is closed, connections and DB are closed).
//
// The pass does not run here in a loop of its own: the scheduler owns the
// timer and the queue, so that poll and /api/run do not get in each
// other's way (see engine/scheduler.ts).
//
// Tenants: the host opens the installation and a runtime per
// tenant; each active tenant's loops start once the server listens and the
// egress proxy is up (host.begin()), and the host follows the tenants' registry.

// Load .env from the working directory (Node 22 builtin; does not override
// variables that are already set; an error when no .env exists is fine).
try {
  process.loadEnvFile();
} catch {
  // no .env present — ENV then comes from the environment / the container
}

import { Host } from "./engine/host.js";
import { DEMO_SOURCES, seedDemoMailbox } from "./scripts/seed-demo-mailbox.js";
import { demoFolder, demoLanguage, seedDemoRegistry, summarizeSeed } from "./scripts/seed-demo-registry.js";
import { buildServer, shutdown as stopAll } from "./server/app.js";
import { VERSION } from "./core/version.js";
import { DockerEngine } from "./sandbox/engine.js";
import { buildRunnerServer } from "./runner/server.js";
import { say } from "./i18n/said.js";
import { parseHostPort } from "./egress/relay.js";
import { EgressTunnelClient, isTunnelUrl } from "./egress/tunnel.js";
import { START_TOKEN_MIN, loadConfig, parseTrustProxy, startTokenShort } from "./core/config.js";

let shuttingDown = false;

async function main(): Promise<void> {
  const config = loadConfig();
  const log = (line: string) => console.log(`[${new Date().toISOString()}] ${line}`);

  log(`Ergando ${VERSION} startet (mode=${config.mode}, model=${config.llm.model})`);
  // Every tenant's runtime on the one connection; the step to tenants runs here once
  const host = await Host.open(config, (line) => console.log(line), { daemon: true });
  // The default tenant's runtime: the installation as it was before tenants
  const rt = host.main;
  const tenants = await host.list();
  if (tenants.length > 1) log(`Mandanten: ${tenants.length} (${tenants.filter((t) => t.state === "paused").length} pausiert)`);
  if (config.adminToken && startTokenShort(config.adminToken)) log(`⚠️  ERGANDO_ADMIN_TOKEN ist kürzer als ${START_TOKEN_MIN} Zeichen — zu leicht zu erraten`);

  if (config.mode === "fake" && config.fakeSeedOnStart) {
    // First the demo agents and their source, saved through the registry like any
    // client would; then the demo mails into that source's mailbox. In the language
    // of ERGANDO_DEMO_LANG, or of the demo the database already holds, or English.
    const lang = await demoLanguage(rt.agentRegistry, config.demoLang);
    const report = await seedDemoRegistry(rt.agentRegistry, demoFolder(config.demoDir, lang));
    log(summarizeSeed(report));
    for (const f of report.failed) log(`⚠️  ${f.file}: ${f.problem}`);
    await rt.triggers.refresh();
    const n = await seedDemoMailbox(rt, lang);
    log(`Demo-Postfach ${DEMO_SOURCES[lang]} bereit (${n} Mails, Sprache ${lang}; ERGANDO_DEMO_LANG=en|de wählt sie, FAKE_SEED_ON_START=false schaltet die Demo ab)`);
  }

  let app: Awaited<ReturnType<typeof buildServer>> | null = null;
  if (config.httpPort > 0) {
    app = await buildServer(host);
    await app.listen({ port: config.httpPort, host: "0.0.0.0" });
    log(`Server: http://localhost:${config.httpPort}/health · UI: /ui/ · API: /api/* (Bearer)`);
    if (config.webhookEnabled) log(`Webhook-Endpunkt: POST /trigger/webhook/:name`);
    log(`Mailverse-Eingang: POST /trigger/mailverse/:name (Quellen der Art mailverse)`);
    if (!config.apiToken) log(`⚠️  API_TOKEN nicht gesetzt — /api/* antwortet 503`);
    else if (startTokenShort(config.apiToken)) {
      log(`⚠️  API_TOKEN ist kürzer als ${START_TOKEN_MIN} Zeichen — zu leicht zu erraten, sobald Ergando im Internet erreichbar ist; ein neues etwa mit: openssl rand -base64 32`);
    }
  }

  // Ergando's own SMTP receiver: only with ERGANDO_INBOUND_SMTP_PORT; a port it cannot take is said and kept
  // for /health, the daemon goes on without it. One for every tenant: an address reaches the tenant its domain names
  const receiver = host.installation.receiver;
  if (receiver?.smtp) await receiver.start();
  else log("SMTP-Eingang aus (ERGANDO_INBOUND_SMTP_PORT nicht gesetzt)");

  // The egress proxy: sandboxes with the network allowlist go out only through it; it listens before a run starts.
  // With runners as data also while no runner is there yet: one added later reaches it at once
  if (rt.egress && (rt.sandboxes || rt.runners)) {
    const egress = rt.egress;
    await egress.start();
    if (!config.masterKey) log("Hinweis: Ohne ERGANDO_MASTER_KEY setzt der Egress-Proxy keine Werte ein; Sandboxen mit dem Netz allowlist erreichen ihre Hosts nur durch Tunnel");
    // Said once: where Ergando sets no rules around the network (dev), a program that ignores the proxy goes around it
    if (rt.sandboxes) void rt.sandboxes.health().then(
      (h) => {
        // The log stays German (the reasons are codes of the catalog)
        if (h.egress?.state === "cooperative") log(`Hinweis: Netz allowlist nur kooperativ — ${say("de", h.egress.reason ?? "ein Programm, das den Proxy übergeht, erreicht das Internet")}`);
        else if (h.egress?.state === "off") log(`Hinweis: kein Netz allowlist — ${say("de", h.egress.reason ?? "aus")}`);
      },
      () => undefined,
    );
  }

  // From here on, execution runs through each tenant's scheduler (one job at a time): runs a worker had when the last
  // process ended are resumed by the first pass, where they stopped; queued runs stay queued. A mail that
  // was going out then is unknown and not sent again. The local CLI deliberately does not do this. Then outgoing
  // webhooks, runs without hurry, skills libraries, the memory's history and memory redactions cut short, per tenant
  // (src/engine/host.ts)
  host.begin();
  log(`Scheduler gestartet (Poll alle ${config.pollIntervalMs} ms)`);
  // The runners: read again and looked at every 20 s, once for every tenant, so a runner added, changed or
  // gone counts. Sandboxes: the image is built ahead of the first run, idle ones stop; the host sweeps the
  // sandboxes of runs that ended without taking theirs along, per tenant, every ten minutes
  const fleet = host.installation.fleet;
  fleet.start();
  if (rt.sandboxes) {
    fleet.prepare();
    log(`Sandboxen: ${rt.sandboxes.kind === "local" ? "Docker dieser Maschine" : "Runner"} (ERGANDO_MODE=${config.sandbox.mode})`);
  } else {
    log(`Hinweis: keine Sandboxen — ${rt.sandboxReason ? say("de", rt.sandboxReason) : "nicht eingerichtet"}`);
  }
  if (!config.masterKey) log("Hinweis: ERGANDO_MASTER_KEY nicht gesetzt — ausgehende Webhooks und der Tresor lassen sich nicht nutzen");
  // The vault: a missing or wrong master key is said at the start, not only when a source fails
  if (rt.vault) {
    const key = await rt.vault.keyState().catch(() => null);
    if (key?.state === "wrong") {
      log(`Achtung: ERGANDO_MASTER_KEY passt nicht zum Tresor (Werte versiegelt mit Schlüssel ${key.sealed_with ?? "?"}); Quellen und Anbindungen mit Verweisen auf ihn bleiben aus, bis der Schlüssel stimmt oder ihre Werte neu gesetzt sind`);
    } else if (key?.state === "missing") {
      log("Achtung: Der Tresor hält Werte, aber ERGANDO_MASTER_KEY fehlt; Quellen und Anbindungen mit Verweisen auf ihn bleiben aus");
    }
  }
  // One-time uploads that no run took: their files go after an hour, looked at every ten minutes, per tenant
  const sweepUploads = setInterval(() => {
    for (const r of host.runtimes()) void r.uploads?.sweep().catch(() => undefined);
  }, 10 * 60_000);
  sweepUploads.unref();

  // Graceful shutdown: SIGTERM (docker stop, or the platform the container runs on) and SIGINT (Ctrl+C)
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${signal} empfangen — fahre sauber herunter …`);
    void (async () => {
      // Passes first (the running one ends between two runs), then the server with its live streams, then the rest
      await stopAll(host, app);
      log("Heruntergefahren. Auf Wiedersehen.");
      process.exit(0);
    })();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  // The process is kept alive by the Fastify server and the scheduler timer;
  // it ends exclusively via the signals above.
}

/**
 * The runner: only the sandboxes, served to the core over HTTP
 * from the inner dockerd. No database, none of Ergando's secrets: its own
 * token is all it needs.
 */
async function runner(): Promise<void> {
  const log = (line: string) => console.log(`[${new Date().toISOString()}] ${line}`);
  const token = process.env.RUNNER_TOKEN ?? "";
  if (token.length < 32) {
    console.error("RUNNER_TOKEN fehlt oder ist kürzer als 32 Zeichen — der Runner startet nicht");
    process.exit(1);
  }
  // What a runner must not hold: said when it is there anyway (a runner holds no secrets)
  const foreign = ["API_TOKEN", "ERGANDO_ADMIN_TOKEN", "ERGANDO_MASTER_KEY", "MONGO_URI", "ANTHROPIC_API_KEY", "LLM_API_KEY", "REQUESTY_API_KEY", "SMTP_PASS", "WEBHOOK_TOKEN"].filter((k) => process.env[k]);
  if (foreign.length > 0) log(`⚠️  Der Runner sieht ${foreign.join(", ")} — er braucht nur RUNNER_TOKEN`);
  const host = process.env.DOCKER_HOST || "unix:///var/run/docker.sock";
  // The network allowlist: a relay on the network's gateway passes the sandboxes' bytes to the core's egress
  // proxy (compose.split: core:8790); without it, sandboxes here get no allowlist. On another node it is the
  // tunnel on the core's domain, wss://<domain>/egress/tunnel, with a key derived from RUNNER_TOKEN
  const upstream = (process.env.SANDBOX_EGRESS_UPSTREAM ?? "").trim();
  const tunnel = upstream && isTunnelUrl(upstream) ? new EgressTunnelClient({ url: upstream, token, log }) : null;
  if (upstream && !tunnel && !parseHostPort(upstream)) {
    log(`⚠️  SANDBOX_EGRESS_UPSTREAM ist weder host:port noch wss://…/egress/tunnel (${JSON.stringify(upstream.slice(0, 100))}) — kein Netz allowlist`);
  }
  if (tunnel?.url.protocol === "ws:") log(`⚠️  SANDBOX_EGRESS_UPSTREAM ohne TLS (ws://): nur in einem Netz, dem man traut — sonst wss://`);
  // Behind the reverse proxy of another node: whose X-Forwarded-For counts for the limit of wrong tokens
  let trustProxy: false | number | string[];
  try {
    trustProxy = parseTrustProxy(process.env.RUNNER_TRUST_PROXY, "RUNNER_TRUST_PROXY");
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  const egress = tunnel ? { egress: { via: "relay" as const, upstream: tunnel.where, tunnel } } : upstream && parseHostPort(upstream) ? { egress: { via: "relay" as const, upstream } } : {};
  const engine = new DockerEngine({ host, log, ...egress });
  engine.prepare();
  const app = buildRunnerServer({ provider: engine, token, log, trustProxy });
  const port = Number(process.env.RUNNER_PORT || 8788);
  await app.listen({ port, host: "0.0.0.0" });
  log(`Ergando-Runner ${VERSION} hört auf :${port} (Docker unter ${host})`);
  const stop = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${signal} empfangen — Runner fährt herunter`);
    void (async () => {
      await app.close();
      await engine.close();
      process.exit(0);
    })();
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}

// The role: `core` (default), `runner`, or `all` (core with the sandboxes of the same container)
const role = process.argv[2] ?? process.env.ERGANDO_ROLE ?? "core";
if (role === "all" && !process.env.ERGANDO_MODE) process.env.ERGANDO_MODE = "single";
if (!["core", "runner", "all"].includes(role)) {
  console.error(`Unbekannte Rolle „${role}“: core, runner oder all`);
  process.exit(1);
}
(role === "runner" ? runner() : main()).catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
