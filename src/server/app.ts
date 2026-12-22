// Fastify server: replaces the previous node:http block. All /api/* routes
// are bearer-protected (API_TOKEN); /health is open (Docker healthcheck),
// /trigger/webhook/:name has its own WEBHOOK_TOKEN, /trigger/mailverse/:name
// Mailverse's signature, /ui/* serves the web UI statically and /cli/* the
// remote CLI for download (both are code only, no data).
//
// Tenants: a token names its tenant, and every request reaches that
// tenant's runtime only (req.rt, src/server/tenancy.ts); a tenant's public
// addresses begin with /t/<tenant>. The admin token (ERGANDO_ADMIN_TOKEN)
// manages the tenants and acts in none of them.
//
// buildServer(rt) is exported so that tests can run without a port via
// app.inject(); the daemon passes its host of tenants.

import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import { registerServiceWorkerRoute } from "./sw.js";
import { registerManifestRoute } from "./manifest.js";
import { registerApprovalPage } from "./approve-page.js";
import { registerAnswerPage } from "./answer-page.js";
import { registerUploadRoute } from "./routes-upload.js";
import { resolve } from "node:path";
import type { Runtime } from "../engine/runtime.js";
import { registerApiRoutes } from "./routes-api.js";
import { localeOf, registerCatalogRoutes, requestLocale } from "./rest.js";
import { t } from "../i18n/index.js";
import { said } from "../i18n/said.js";
import { registerMcpRoute } from "./mcp.js";
import { mcpChallenge, oauthCaller, registerOAuthRoutes } from "./oauth.js";
import { registerMcpClientRoutes } from "./mcp-client-routes.js";
import { oauthIssuer } from "./oauth-rules.js";
import { OPERATIONS } from "../api/operations.js";
import { openApiDocument } from "../api/openapi.js";
import { registerWebhookRoute } from "./routes-webhook.js";
import { registerMailverseRoute } from "./routes-mailverse.js";
import { registerCliRoutes } from "./routes-cli.js";
import { VERSION } from "../core/version.js";
import { bearerMatches } from "./auth.js";
import { FailedTokens } from "./failed-tokens.js";
import { startTokenShort } from "../core/config.js";
import { findPromise } from "./payload-guard.js";
import type { SandboxHealth } from "../sandbox/types.js";
import { egressOn, sayEgress } from "../egress/service.js";
import { hideKeys, isPublicPath, unlistedKey } from "./public-paths.js";
import { isHost, singleHost, type TenantHost, type TenantRefusal } from "../engine/host.js";
import { isTenantDataPath, pathTenantOf, rewriteTenantUrl } from "./tenancy.js";
import { DEFAULT_TENANT, tenantOfSecret } from "../core/tenant.js";
import { ACCESS_PREFIX } from "../core/oauth-store.js";
import type { Caller } from "../api/catalog.js";
import { EgressTunnelEndpoint } from "../egress/tunnel.js";

/** The content security policy of every answer that brings none of its own */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export async function buildServer(target: Runtime | TenantHost): Promise<FastifyInstance> {
  const host = isHost(target) ? target : singleHost(target);
  // The default tenant's runtime: the installation's in what belongs to no tenant (health, OAuth's registrations)
  const rt = host.main;
  const { config } = host;
  // The client's address behind the proxies ERGANDO_TRUST_PROXY names; without it, the socket's. A
  // number of proxies trusts that many hops from the socket on, as proxy-addr counts them
  const hops = config.trustProxy;
  const trustProxy = typeof hops === "number" ? (_address: string, hop: number): boolean => hop < hops : hops;
  // A tenant's public addresses begin with /t/<tenant>: taken off before routing, kept for the request
  const app = Fastify({ logger: false, trustProxy, rewriteUrl: rewriteTenantUrl });
  // A public route with a parameter in its path says whether that is a key: one in neither list
  // of public-paths.ts is not registered, so a new kind of link never reaches a log with its key
  app.addHook("onRoute", (route) => {
    const problem = unlistedKey(route.url);
    if (problem) throw new Error(problem);
  });
  // Failed tokens per address, at the consent page, /api and /mcp alike
  const failures = new FailedTokens();

  // The egress tunnel: runners on other nodes reach the egress proxy through the core's own domain, one
  // WebSocket per connection of a sandbox; every other request for an upgrade is answered 404
  const tunnels = new EgressTunnelEndpoint({
    // Every runner with a token: the implicit one of RUNNER_TOKEN and those added as data
    runners: () => {
      const list = rt.runners?.tunnelRunners() ?? [];
      if (config.sandbox.runnerToken && !list.some((r) => r.name === "default")) list.unshift({ name: "default", token: config.sandbox.runnerToken });
      return list;
    },
    target: () => rt.egress?.listening ?? null,
    trustProxy: config.trustProxy,
    failures,
    log: (line) => console.log(line),
  });
  app.server.on("upgrade", (req, socket, head: Buffer) => {
    if (!tunnels.handle(req, socket, head)) {
      socket.on("error", () => undefined);
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    }
  });
  app.addHook("onClose", async () => {
    tunnels.close();
  });

  // Changes from the database into the bus: what any process writes, once it is
  // committed, for the live streams. Listening before the server does, so nothing is missed.
  // One feed per tenant, on its view of the database: its bus carries its changes only
  const feeds = new Map<Runtime, { close(): Promise<void> }>();
  const follow = async (r: Runtime): Promise<void> => {
    if (feeds.has(r)) return;
    const feed = r.store.watch({
      event: (e) => r.bus.emit("run:event", { runId: e.run_id, seq: e.seq, type: e.type, thread: e.thread_id, at: e.ts, rows: e.rows }),
      run: (row) => r.bus.emit("run:state", { run: row }),
      reset: () => r.bus.emit("stream:reset", {}),
    });
    feeds.set(r, feed);
    await feed.ready;
    // What any core process tells for the tenant's global stream: followed before the server listens
    await r.live?.follow();
  };
  host.watch(async (r, alive) => {
    if (alive) return follow(r);
    const feed = feeds.get(r);
    feeds.delete(r);
    await feed?.close();
  });
  for (const r of host.runtimes()) await follow(r);
  app.addHook("onClose", async () => {
    for (const feed of feeds.values()) await feed.close();
    feeds.clear();
  });

  // The policy of every answer without one of its own, the web UI's first: scripts, styles, fonts and pictures come from
  // Ergando itself, forms go back to it, and no other page may frame it. A route with a policy of its own keeps it (an
  // artifact's download is sandboxed, the OAuth consent sets its own)
  app.addHook("onSend", async (_req, reply) => {
    if (!reply.hasHeader("content-security-policy")) reply.header("content-security-policy", CONTENT_SECURITY_POLICY);
    if (!reply.hasHeader("x-frame-options")) reply.header("x-frame-options", "DENY");
    if (!reply.hasHeader("x-content-type-options")) reply.header("x-content-type-options", "nosniff");
  });

  // Auth hook: bearer on /api/* and /mcp; notes who calls for the operations and the runtime of the caller's tenant
  app.decorateRequest("caller", null);
  app.decorateRequest("rt", null);
  /** A tenant that cannot be reached now: paused (503 at its public addresses, 403 for its tokens) or unknown (404) */
  const refuse = (req: FastifyRequest, reply: FastifyReply, why: TenantRefusal, status?: number): FastifyReply => {
    const locale = requestLocale(req);
    if (why === "paused") return reply.code(status ?? 503).send({ error: t(locale, "error.tenant_paused"), code: "tenant_paused" });
    return reply.code(404).send({ error: t(locale, "error.tenant_unknown"), code: "tenant_unknown" });
  };
  const unavailable = (req: FastifyRequest, reply: FastifyReply, err: unknown): FastifyReply => {
    // The database is away: say so without its details (host names, drivers); the
    // details go to the server log, not to the bus, whose events every stream sees
    console.error(`[auth] Anmeldung nicht prüfbar: ${err instanceof Error ? err.message : String(err)}`);
    const locale = requestLocale(req);
    return reply.code(503).send({ error: t(locale, "error.unavailable", { reason: t(locale, "http.auth_unchecked") }), code: "unavailable" });
  };
  /** Who a token is in a tenant: its start token, an OAuth grant (at /mcp) or a client token; null when none */
  const callerIn = async (r: Runtime, req: FastifyRequest, header: string | undefined, presented: string): Promise<Caller | null> => {
    const start = r.tenant && r.tenant.id !== DEFAULT_TENANT ? r.tenant.startMatches(presented) : bearerMatches(header, config.apiToken);
    if (start) return { kind: "start" };
    if (!presented) return null;
    // An access token of OAuth: only at the MCP endpoint, for the resource it was issued for (src/server/oauth.ts);
    // one authorization server for the installation, at its address
    const grant = await oauthCaller(r, req.url, presented, config.publicUrl);
    // With the rights the person gave on the consent page, read from the grant on every call
    if (grant) return { kind: "client", id: grant.id, name: grant.name, scope: grant.scope };
    if (!r.tokens) return null;
    // The door it comes through, for "last used · MCP"
    const via = req.url.startsWith("/mcp") ? "mcp" : req.headers["x-ergando-client"] === "ui" ? "ui" : "rest";
    const row = await r.tokens.verify(presented, via);
    return row ? { kind: "client", id: row.id, name: row.name, scope: row.scope } : null;
  };
  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    const pathTenant = pathTenantOf(req);
    if (isPublicPath(req.url)) {
      // A public address of a tenant's data (its webhook and Mailverse sources, its links, its uploads) reaches that
      // tenant's runtime only; /t/<tenant> names it, none the default tenant
      if (isTenantDataPath(req.url)) {
        let got: Awaited<ReturnType<TenantHost["runtime"]>>;
        try {
          got = await host.runtime(pathTenant ?? DEFAULT_TENANT);
        } catch (err) {
          return unavailable(req, reply, err);
        }
        if ("refused" in got) return refuse(req, reply, got.refused);
        req.rt = got;
      } else req.rt = rt;
      return;
    }
    if (!config.apiToken && !config.adminToken) {
      // In the caller's language, with a code like the operations' errors
      return reply.code(503).send({ error: t(requestLocale(req), "http.api_disabled"), code: "api_disabled" });
    }
    const header = req.headers.authorization;
    // An address with too many failed tokens gets nothing compared, a right token neither; a request
    // without one (an MCP client asking where to sign in) counts nothing
    const tried = typeof header === "string" && header !== "";
    if (tried) {
      const wait = failures.blocked(req.ip);
      if (wait > 0) return reply.code(429).header("retry-after", String(wait)).send({ error: t(requestLocale(req), "http.too_many_failures"), code: "too_many_failures" });
    }
    const presented = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const start = bearerMatches(header, config.apiToken);
    // The admin token: the tenants' operations and nothing of any tenant
    if (!start && host.isAdmin(header)) {
      req.caller = { kind: "admin" };
      req.rt = rt;
      return;
    }
    // A token that names its tenant (erg_<tenant>.…, erg_oat_<tenant>.…) is that tenant's or nobody's
    const tenant = (start ? null : tenantOfToken(presented)) ?? DEFAULT_TENANT;
    if (tenant === DEFAULT_TENANT && !config.apiToken) {
      // Without API_TOKEN the default tenant's API stays off, as before tenants; another tenant's tokens work
      return reply.code(503).send({ error: t(requestLocale(req), "http.api_disabled"), code: "api_disabled" });
    }
    let r: Runtime | null;
    let caller: Caller | null = null;
    try {
      r = tenant === DEFAULT_TENANT ? rt : await host.any(tenant);
      if (r) caller = await callerIn(r, req, header, presented);
    } catch (err) {
      return unavailable(req, reply, err);
    }
    if (r && caller) {
      // An address that names another tenant than the token's is none of its addresses
      if (pathTenant !== undefined && pathTenant !== tenant) return refuse(req, reply, "unknown");
      // A paused tenant's tokens get a clear answer, not a 401 that sends people looking for a typo
      const state = r.tenant?.doc().state ?? "active";
      if (state !== "active") return refuse(req, reply, state === "paused" ? "paused" : "unknown", 403);
      req.caller = caller;
      req.rt = r;
      return;
    }
    if (tried) failures.note(req.ip);
    // At the MCP endpoint the 401 says where to sign in with OAuth (RFC 9728 §5.1), when it is on
    const challenge = mcpChallenge(rt, req.url, req.query, Boolean(presented));
    if (challenge) void reply.header("www-authenticate", challenge);
    return reply.code(401).send({ error: t(requestLocale(req), "http.bad_token"), code: "unauthorized" });
  });

  // Errors no route handled: a client error keeps its message, a server error is
  // logged and answered without details, so no database host or path gets out
  app.setErrorHandler((err: FastifyError, req, reply) => {
    const status = err.statusCode ?? 500;
    if (status < 500) return reply.code(status).send({ error: err.message, code: err.code ?? "bad_request" });
    // The key in the address of a link or an upload never goes into a log or onto the live stream, nor does the query
    // of an OAuth address: which addresses hold one, says public-paths.ts
    const url = hideKeys(req.url);
    console.error(`[server] Fehler bei ${req.method} ${url}: ${err.stack ?? err.message}`);
    // On the live stream of the request's tenant only
    (req.rt ?? rt).bus.emit("log", { line: `Interner Fehler bei ${req.method} ${url.split("?")[0]}; Einzelheiten im Server-Log` });
    return reply.code(500).send({ error: t(localeOf(req), "error.internal"), code: "internal" });
  });

  // A promise in a response is a forgotten `await`: JSON.stringify silently
  // turned it into `{}`, and neither tsc nor ESLint sees that. Better a
  // clear 500 than wrong data.
  app.addHook("preSerialization", async (req, _reply, payload) => {
    const where = findPromise(payload);
    if (where !== null) {
      throw new Error(`Antwort auf ${req.method} ${hideKeys(req.url)} enthält ein Promise (${where}) — fehlendes await`);
    }
    return payload;
  });

  // Health (open). Whether sandboxes can run comes from the last look at the provider (a runner, a Docker), taken
  // in the background at most every 20 s: a runner that hangs never holds up the core's health
  let sandboxHealth: SandboxHealth | null = null;
  let sandboxChecked = 0;
  const lookAtSandboxes = (): void => {
    const provider = rt.sandboxes;
    if (!provider || Date.now() - sandboxChecked < 20_000) return;
    sandboxChecked = Date.now();
    void provider.health().then(
      (h) => {
        sandboxHealth = h;
      },
      () => undefined,
    );
  };
  app.get("/health", async (req) => {
    lookAtSandboxes();
    // What only the owner should learn: to a caller with the start token, compared under the limit of
    // failed tokens like at /api, never to anyone on the internet
    const warnings = startTokenShort(config.apiToken) ? ["start_token_short"] : [];
    const header = req.headers.authorization;
    let owner = false;
    if (typeof header === "string" && header !== "" && failures.blocked(req.ip) === 0) {
      owner = bearerMatches(header, config.apiToken);
      if (!owner) failures.note(req.ip);
    }
    // The runners: how many there are and are ready, to anyone; each one's state and network allowlist
    // only to the owner (names and addresses are nobody else's business)
    const runnerStates = rt.runners ? await rt.runners.states(false, true) : null;
    const locale = requestLocale(req);
    // The offset of this process's clock from the database's as last measured, to anyone, like the
    // sandboxes' state: from 2 s on the warning clock_skew, from 15 s on also clock_blocked (no new runs, leases or
    // deliveries in this process until it is below again)
    const clock = rt.clock?.last() ?? null;
    const shown = [
      ...(clock && clock.state !== "ok" ? ["clock_skew"] : []),
      ...(clock?.state === "blocked" ? ["clock_blocked"] : []),
      ...(owner ? warnings : []),
    ];
    return {
      status: "ok",
      version: VERSION,
      mode: config.mode,
      sandbox: {
        mode: config.sandbox.mode,
        available: Boolean(rt.sandboxes),
        ...(sandboxHealth ? { ready: sandboxHealth.ready, image: sandboxHealth.image } : {}),
        // The network allowlist: enforced, cooperative (dev) or off with why, and whether values go in
        ...(rt.sandboxes && rt.egress && sandboxHealth ? { egress: sayEgress(locale, rt.egress.state(sandboxHealth.egress)) } : {}),
        ...(runnerStates
          ? {
              runners: {
                total: runnerStates.filter((r) => r.state !== "unusable" || !r.implicit).length,
                ready: runnerStates.filter((r) => r.state === "ready").length,
                ...(owner
                  ? {
                      list: runnerStates.map((r) => ({
                        name: r.name,
                        state: r.state,
                        enabled: r.enabled,
                        ...(r.health?.version ? { version: r.health.version } : {}),
                        ...(r.health ? { egress: sayEgress(locale, egressOn(rt.egress, r.health.egress) ?? { state: "off" as const, reason: said("egress.no_engine") }) } : {}),
                      })),
                    }
                  : {}),
              },
            }
          : {}),
      },
      // Mail that comes in by itself: whether the SMTP receiver listens, and with what
      inbound: { smtp: rt.inbound?.smtpState() ?? { listening: false } },
      // The default tenant's: the installation's own; another tenant's counts are its own business
      stats: await rt.store.stats(),
      ...(clock ? { clock: { skew_s: Math.round(clock.skewMs / 100) / 10, state: clock.state, measured_at: clock.at } } : {}),
      ...(shown.length > 0 ? { warnings: shown } : {}),
    };
  });

  // The command catalog: every operation as a route (and from mcp.ts as a tool), in the caller's tenant
  registerCatalogRoutes(app, OPERATIONS);
  app.get("/api/openapi.json", async () => openApiDocument(OPERATIONS, VERSION));
  // The same operations as MCP tools (Streamable HTTP, bearer like /api)
  registerMcpRoute(app, OPERATIONS);
  // OAuth for the MCP server, at the origin of ERGANDO_PUBLIC_URL: claude.ai and Claude Code connect without a token;
  // one authorization server for every tenant, the start token given on the consent page decides which one
  registerOAuthRoutes(app, host, failures);
  // Signing in at external MCP servers: the one-time link, the callback, Ergando's client document
  registerMcpClientRoutes(app, host);
  if (config.publicUrl && !oauthIssuer(config.publicUrl)) {
    console.log(`[oauth] ERGANDO_PUBLIC_URL (${config.publicUrl}) taugt nicht für OAuth: https ohne Pfad, oder http auf localhost. Die Anmeldung per OAuth bleibt aus.`);
  }
  // What the catalog does not cover yet: live stream, events, the old run and reload routes, the trigger view
  registerApiRoutes(app);
  registerWebhookRoute(app);
  registerMailverseRoute(app, config);
  registerCliRoutes(app);

  // The interface's service worker, with the state of its files filled in (before the static mount)
  registerServiceWorkerRoute(app, resolve(config.uiDir));
  // The web app manifest in the browser's language: what makes the interface installable (before the static mount)
  registerManifestRoute(app);
  // The page behind the links of an approval mail: GET shows, POST decides
  registerApprovalPage(app);
  registerAnswerPage(app);
  registerUploadRoute(app);
  // Static UI (if present). The images hold a Brotli and a gzip version beside each text file
  // (src/scripts/compress-ui.ts), and the browser gets the one it takes; a checkout has none and serves the
  // files as they are. Only these fixed files are ever compressed, no answer of the API, of /mcp or of a
  // one-time link: the packed size of an answer that holds a secret next to input from outside gives the
  // secret away piece by piece.
  await app.register(fastifyStatic, {
    root: resolve(config.uiDir),
    prefix: "/ui/",
    decorateReply: false,
    preCompressed: true,
  });
  app.get("/", async (_req, reply) => reply.redirect("/ui/"));

  return app;
}

/**
 * A clean stop: first no new run (the scheduler ends the running pass between
 * two runs and waits for it), then the server with its open live streams, then
 * the runtime. In that order, because closing the server waits for its open
 * requests, and the UI always has a stream open.
 */
export async function shutdown(target: Runtime | TenantHost, app: FastifyInstance | null): Promise<void> {
  // Every tenant's passes first
  const runtimes = isHost(target) ? target.runtimes() : [target];
  await Promise.all(runtimes.map((r) => r.scheduler.stop()));
  if (app) {
    try {
      await app.close();
    } catch {
      // The server may already have been closed
    }
  }
  await target.close();
}

/** The tenant a token names after its prefix (erg_<tenant>.…, erg_oat_<tenant>.…); null for the default tenant's */
function tenantOfToken(presented: string): string | null {
  const prefix = presented.startsWith(ACCESS_PREFIX) ? ACCESS_PREFIX : presented.startsWith("erg_") ? "erg_" : null;
  if (!prefix) return null;
  const named = tenantOfSecret(presented, prefix);
  return named && named.tenant !== DEFAULT_TENANT ? named.tenant : null;
}
