// OAuth 2.1 for the MCP server: Ergando is its own authorization server, at
// the origin of ERGANDO_PUBLIC_URL, so that claude.ai (web, desktop, phone) and
// Claude Code connect as a custom connector without a token copied by hand.
// Without that address (or with one OAuth cannot use) every route here answers
// 404 and the 401 of /mcp names no metadata.
//
//   GET  /.well-known/oauth-protected-resource[/mcp]   RFC 9728: where to sign in; ?lang= is echoed in resource
//   GET  /.well-known/oauth-authorization-server       RFC 8414
//   POST /oauth/register                               RFC 7591, public clients only
//   GET  /oauth/authorize                              the consent page (start token), POST decides
//   POST /oauth/token                                  codes with PKCE (S256), rotating refresh tokens
//   POST /oauth/revoke                                 RFC 7009
//
// A client is known either by a registration (DCR) or by an https address
// that serves its description (CIMD, oauth-cimd.ts). The person allows with
// the start token (API_TOKEN) on Ergando's own page; what the client gets is a
// grant that acts like a client token, listed and revoked with the API tokens:
// with standard rights, or with full rights when the person ticks the box for
// them on the page (unticked at first, granted only with the start
// token). Its access tokens count only at /mcp, the resource they were issued for.
//
// What keeps it safe (RFC 6749 §10, RFC 9700, MCP authorization 2025-11-25):
// return addresses are compared exactly (a loopback one without its port);
// for an unknown client or a foreign return address Ergando shows a page and
// redirects nowhere; before the start token is checked it redirects on its
// own only to the user's own computer, any other app gets a link the person
// follows or not; PKCE with S256 is required; the code lives 60 seconds, is
// used once, and a second use ends its grant; refresh tokens rotate, and a
// replaced one presented again ends the grant (within a minute of its
// replacement it gives the parallel requests of a client pairs of their own);
// the answer carries iss (RFC 9207); the page cannot be framed, sends no
// referrer and runs no script. Values of tokens, codes and the start token
// never reach a log, an event or an error: the store keeps hashes only.
//
// What anyone may do without a token costs little and stores nothing:
// a registration's client_id carries the client, signed; the consent
// page's request travels signed in its form, and only a wrong start token makes
// a record of it; wrong start tokens count per client address with the failed
// bearer tokens of /api and /mcp (failed-tokens.ts); one address fetches at
// most ten client documents a minute.

import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Runtime } from "../engine/runtime.js";
import { ACCESS_PREFIX, MAX_CLIENT_ID, MAX_CLIENT_PAYLOAD, MAX_REQUEST_KEY, REFRESH_PREFIX, type Authorization, type ClientView, type Issued, type OAuthStore } from "../core/oauth-store.js";
import type { TenantHost } from "../engine/host.js";
import { DEFAULT_TENANT, tenantOfSecret } from "../core/tenant.js";
import type { TokenScope } from "../core/token-scope.js";
import { t, type MessageKey } from "../i18n/index.js";
import type { Locale } from "../i18n/locales.js";
import { bearerMatches } from "./auth.js";
import { FailedTokens } from "./failed-tokens.js";
import { localeOf } from "./rest.js";
import { ClientDocuments, DocumentError, guardedDocumentGet, isDocumentClientId } from "./oauth-cimd.js";
import { backPage, consentPage, noticePage } from "./oauth-page.js";
import { MAX_STATE, SCOPE, checkRegistration, isLoopbackRedirect, langOf, oauthIssuer, redirectMatches, resourceOf, scopeOf } from "./oauth-rules.js";

/** The resource every grant is bound to: the MCP endpoint, without a query */
export function mcpResource(issuer: string): string {
  return `${issuer}/mcp`;
}

function pathOf(url: string): string {
  const q = url.indexOf("?");
  return q >= 0 ? url.slice(0, q) : url;
}

/**
 * The grant behind an OAuth access token presented at the MCP endpoint, or null: anywhere else (the REST API
 * among them) such a token counts as unknown, and at /mcp only for the resource it was issued for.
 */
export async function oauthCaller(
  rt: Runtime,
  url: string,
  presented: string,
  /** The installation's address: one authorization server for every tenant */
  publicUrl: string = rt.config.publicUrl,
): Promise<{ id: string; name: string; scope: TokenScope } | null> {
  if (!rt.oauth || !presented.startsWith(ACCESS_PREFIX) || pathOf(url) !== "/mcp") return null;
  const issuer = oauthIssuer(publicUrl);
  return issuer ? rt.oauth.verifyAccess(presented, mcpResource(issuer), "mcp") : null;
}

/**
 * What a 401 of the MCP endpoint says in WWW-Authenticate (RFC 9728 §5.1, RFC 6750 §3): where the metadata is,
 * with the request's ?lang=, and the scope; invalid_token when a token came. Null without OAuth.
 */
export function mcpChallenge(rt: Runtime, url: string, query: unknown, presented: boolean): string | null {
  if (!rt.oauth || pathOf(url) !== "/mcp") return null;
  const issuer = oauthIssuer(rt.config.publicUrl);
  if (!issuer) return null;
  const lang = langOf(query);
  const metadata = `${issuer}/.well-known/oauth-protected-resource/mcp${lang ? `?lang=${lang}` : ""}`;
  return `Bearer resource_metadata="${metadata}", scope="${SCOPE}"${presented ? ', error="invalid_token"' : ""}`;
}

function resourceMetadata(issuer: string, lang: "de" | "en" | null): Record<string, unknown> {
  return {
    resource: `${mcpResource(issuer)}${lang ? `?lang=${lang}` : ""}`,
    authorization_servers: [issuer],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Ergando",
    resource_documentation: `${issuer}/ui/?place=handbook&chapter=claude-code&section=connect`,
  };
}

function serverMetadata(issuer: string): Record<string, unknown> {
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${issuer}/ui/?place=handbook&chapter=claude-code&section=oauth`,
  };
}

// ---------- Forms ----------

/** A form's fields with all their values: a parameter must not repeat (RFC 6749 §3.1) */
type Form = Map<string, string[]>;

function parseForm(body: string): Form {
  const form: Form = new Map();
  for (const [key, value] of new URLSearchParams(body)) {
    const values = form.get(key);
    if (values) values.push(value);
    else form.set(key, [value]);
  }
  return form;
}

/** One parameter: its value, undefined when absent, null when it repeats */
function one(source: Form | URLSearchParams, name: string): string | undefined | null {
  const values = source instanceof URLSearchParams ? source.getAll(name) : (source.get(name) ?? []);
  return values.length > 1 ? null : values[0];
}

function formOf(req: FastifyRequest): Form | null {
  return req.body instanceof Map ? (req.body as Form) : null;
}

// ---------- Answers ----------

/** Without OAuth its routes are as absent as any unknown address */
function notFound(reply: FastifyReply): FastifyReply {
  reply.callNotFound();
  return reply;
}

function json(reply: FastifyReply, status: number, body: unknown): FastifyReply {
  return reply.code(status).header("cache-control", "no-store").header("pragma", "no-cache").send(body);
}

/** An error as RFC 6749 §5.2 shapes it; the description is English and fixed, never a value from the request */
function oauthError(reply: FastifyReply, status: number, error: string, description: string): FastifyReply {
  return json(reply, status, { error, error_description: description });
}

function tokenAnswer(reply: FastifyReply, issued: Issued): FastifyReply {
  return json(reply, 200, {
    access_token: issued.access_token,
    token_type: "Bearer",
    expires_in: issued.expires_in,
    ...(issued.refresh_token ? { refresh_token: issued.refresh_token } : {}),
    scope: issued.scope,
  });
}

/**
 * An HTML page of the sign-in: no script, no framing, no referrer, not cached, not indexed. The form may post
 * to Ergando, and its answer may lead on to the app's return address (browsers check a form's redirect too).
 */
function page(reply: FastifyReply, status: number, html: string, returnTo?: string): FastifyReply {
  let target = "";
  if (returnTo) {
    try {
      target = ` ${new URL(returnTo).origin}`;
    } catch {
      target = "";
    }
  }
  return reply
    .code(status)
    .header("content-security-policy", `default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'${target}; frame-ancestors 'none'; base-uri 'none'`)
    .header("x-frame-options", "DENY")
    .header("referrer-policy", "no-referrer")
    .header("cache-control", "no-store")
    .header("x-robots-tag", "noindex")
    .header("x-content-type-options", "nosniff")
    .type("text/html; charset=utf-8")
    .send(html);
}

function problem(reply: FastifyReply, locale: Locale, status: number, key: MessageKey, params?: Record<string, string>): FastifyReply {
  return page(reply, status, noticePage(locale, t(locale, "oauth.title_problem"), t(locale, key, params)));
}

/** The return address with the answer's parameters; a query it has stays (RFC 6749 §3.1.2) */
function withParams(uri: string, params: Record<string, string | undefined>): string {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined) q.set(key, value);
  return `${uri}${uri.includes("?") ? "&" : "?"}${q.toString()}`;
}

function goTo(reply: FastifyReply, status: 302 | 303, location: string): FastifyReply {
  return reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer").redirect(location, status);
}

type AuthorizeError = "invalid_request" | "unsupported_response_type" | "invalid_target";

const ERROR_TEXT: Record<AuthorizeError | "access_denied", string> = {
  invalid_request: "The request is incomplete or malformed; PKCE with S256 is required.",
  unsupported_response_type: "Only response_type=code is supported.",
  invalid_target: "The resource is not this server's MCP endpoint.",
  access_denied: "The user denied the access.",
};

/**
 * An answer to the app at its (registered) return address. On the user's own computer it goes there at once;
 * elsewhere the person gets a page with the way back: before the start token was checked, Ergando does not send
 * a browser to another site on its own (RFC 9700 §4.11.2, open redirector).
 */
function answerApp(
  reply: FastifyReply,
  locale: Locale,
  issuer: string,
  a: { redirect_uri: string; state?: string | undefined },
  error: AuthorizeError | "access_denied",
  how: 302 | 303,
): FastifyReply {
  const back = withParams(a.redirect_uri, { error, error_description: ERROR_TEXT[error], state: a.state, iss: issuer });
  if (isLoopbackRedirect(a.redirect_uri)) return goTo(reply, how, back);
  if (error === "access_denied") return page(reply, 200, backPage(locale, t(locale, "oauth.title_denied"), t(locale, "oauth.denied"), back));
  return page(reply, 400, backPage(locale, t(locale, "oauth.title_refused"), t(locale, `oauth.err.${error}`), back));
}

function pkceMatches(verifier: string, challenge: string): boolean {
  const computed = Buffer.from(createHash("sha256").update(verifier).digest("base64url"));
  const expected = Buffer.from(challenge);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

/** Client documents one address may have fetched per minute; more get 429 before any fetch */
export const DOCUMENT_FETCHES_PER_ADDRESS = 10;

const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
/** Codes, keys and tokens Ergando hands out are far shorter: anything longer is not one */
const MAX_SECRET = 200;

export function registerOAuthRoutes(app: FastifyInstance, host: TenantHost, tries: FailedTokens = new FailedTokens()): void {
  // The installation's: registrations, consent requests and the signing key live with the default tenant
  const rt = host.main;
  const documents = new ClientDocuments(() => rt.oauthDocumentGet ?? guardedDocumentGet);
  // Fetches of client documents per address: counted like failures, the limit is lower
  const fetches = new FailedTokens(DOCUMENT_FETCHES_PER_ADDRESS);
  /** The issuer and the store, or null: then there is no OAuth here */
  const on = (): { issuer: string; store: OAuthStore } | null => {
    const issuer = oauthIssuer(rt.config.publicUrl);
    return issuer && rt.oauth ? { issuer, store: rt.oauth } : null;
  };
  /** Whether any tenant can sign in here: the default one with API_TOKEN, the others once the admin token made them */
  const signInOn = (): boolean => Boolean(rt.config.apiToken || host.config.adminToken);
  /**
   * The OAuth store of the tenant a code or token names after its prefix: the default tenant's for one
   * without a tenant, null for a tenant that does not serve now (paused, unknown): its codes and tokens count as unknown
   */
  const storeNamed = async (value: string, prefix: string): Promise<OAuthStore | null> => {
    const named = tenantOfSecret(value, prefix);
    if (!named) return null;
    if (named.tenant === DEFAULT_TENANT) return rt.oauth ?? null;
    const got = await host.runtime(named.tenant);
    return "refused" in got ? null : (got.oauth ?? null);
  };

  void app.register(async (scope) => {
    // The sign-in page and the token and revocation endpoints take forms; each field kept with all its values. The
    // consent page's form carries its request, signed: up to some 16 KB with the longest state and return address
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 65_536 }, (_req, body, done) => {
      done(null, parseForm(String(body)));
    });
    // Errors in OAuth's words, never with a value from the request (a body may hold a code or a token)
    scope.setErrorHandler((err: FastifyError, req, reply) => {
      const status = err.statusCode ?? 500;
      const path = pathOf(req.url);
      if (status >= 500) console.error(`[oauth] Fehler bei ${req.method} ${path}: ${err.message}`);
      if (path === "/oauth/authorize") {
        const locale = localeOf(req);
        return page(reply, status >= 500 ? 500 : 400, noticePage(locale, t(locale, "oauth.title_problem"), t(locale, status >= 500 ? "error.internal" : "oauth.bad_request")));
      }
      if (status >= 500) return oauthError(reply, 500, "server_error", "Internal error.");
      return oauthError(reply, status === 413 || status === 415 ? status : 400, "invalid_request", "The request body cannot be read.");
    });

    // ---------- Metadata ----------

    const protectedResource = async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
      const o = on();
      if (!o) return notFound(reply);
      return json(reply, 200, resourceMetadata(o.issuer, langOf(req.query)));
    };
    scope.get("/.well-known/oauth-protected-resource", protectedResource);
    scope.get("/.well-known/oauth-protected-resource/mcp", protectedResource);
    scope.get("/.well-known/oauth-authorization-server", async (_req, reply) => {
      const o = on();
      if (!o) return notFound(reply);
      return json(reply, 200, serverMetadata(o.issuer));
    });

    // ---------- Registration (RFC 7591) ----------

    scope.post("/oauth/register", async (req, reply) => {
      const o = on();
      if (!o) return notFound(reply);
      if (req.body instanceof Map) return oauthError(reply, 400, "invalid_client_metadata", "The body must be a JSON object.");
      const check = checkRegistration(req.body);
      if (!check.ok) return oauthError(reply, 400, check.error, check.description);
      // Nothing is stored: the client_id carries the client, signed
      const client = await o.store.registerClient({ name: check.name, redirect_uris: check.redirect_uris, grant_types: check.grant_types, metadata: check.metadata });
      if (!client) {
        return oauthError(reply, 400, "invalid_client_metadata", `The client name and the redirect URIs together are too long (at most ${MAX_CLIENT_PAYLOAD} bytes).`);
      }
      return json(reply, 201, { client_id: client.client_id, client_id_issued_at: client.client_id_issued_at, ...client.metadata });
    });

    // ---------- The consent page ----------

    scope.get("/oauth/authorize", async (req, reply) => {
      const locale = localeOf(req);
      const o = on();
      if (!o) return problem(reply, locale, 404, "oauth.off");
      if (!signInOn()) return problem(reply, locale, 503, "oauth.api_off");
      const q = new URL(req.url, "http://ergando.invalid").searchParams;
      const clientId = one(q, "client_id");
      const redirectUri = one(q, "redirect_uri");
      if (clientId === null || redirectUri === null) return problem(reply, locale, 400, "oauth.bad_request");
      if (!clientId) return problem(reply, locale, 400, "oauth.no_client");

      // Who asks: a document at the client_id's address, or a registration
      let known: { client: ClientView; redirect_uris: string[] };
      if (isDocumentClientId(clientId)) {
        try {
          // A fetch counts for the address that asks; one kept from before, or a host that failed lately, does not
          known = await documents.resolve(clientId, () => {
            if (fetches.blocked(req.ip) > 0) throw new DocumentError("limited");
            fetches.note(req.ip);
          });
        } catch (err) {
          const why = err instanceof DocumentError ? err.why : "unreachable";
          return problem(reply, locale, why === "limited" ? 429 : 400, "oauth.document", { url: clientId, reason: t(locale, `oauth.why.${why}`) });
        }
      } else {
        const registered = await o.store.getClient(clientId);
        if (!registered) return problem(reply, locale, 400, "oauth.unknown_client");
        known = {
          client: { client_id: registered.client_id, name: registered.name, host: "", verified: false, refresh: registered.grant_types.includes("refresh_token") },
          redirect_uris: registered.redirect_uris,
        };
      }
      // Where the answer goes: one of the client's own addresses, or nowhere (RFC 6749 §4.1.2.1)
      if (!redirectUri) return problem(reply, locale, 400, "oauth.no_redirect");
      if (!redirectMatches(known.redirect_uris, redirectUri)) return problem(reply, locale, 400, "oauth.redirect_mismatch", { uri: redirectUri });
      // A registered client is known by the host its codes go to; one with a document by the document's host
      const client: ClientView = known.client.verified ? known.client : { ...known.client, host: new URL(redirectUri).hostname };

      // From here errors go back to the app, which learns why
      const state = one(q, "state");
      const back = { redirect_uri: redirectUri, state: typeof state === "string" && state.length <= MAX_STATE ? state : undefined };
      if (state === null || (typeof state === "string" && state.length > MAX_STATE)) return answerApp(reply, locale, o.issuer, back, "invalid_request", 302);
      const responseType = one(q, "response_type");
      const challenge = one(q, "code_challenge");
      const method = one(q, "code_challenge_method");
      const scopeParam = one(q, "scope");
      if (responseType === null || challenge === null || method === null || scopeParam === null) return answerApp(reply, locale, o.issuer, back, "invalid_request", 302);
      if (responseType !== "code") return answerApp(reply, locale, o.issuer, back, "unsupported_response_type", 302);
      if (method !== "S256" || !challenge || !CHALLENGE.test(challenge)) return answerApp(reply, locale, o.issuer, back, "invalid_request", 302);
      const resources = q.getAll("resource");
      if (resources.length > 1) return answerApp(reply, locale, o.issuer, back, "invalid_target", 302);
      const resource = resources[0] === undefined ? mcpResource(o.issuer) : resourceOf(resources[0], o.issuer);
      if (!resource) return answerApp(reply, locale, o.issuer, back, "invalid_target", 302);
      const auth: Authorization = { client, redirect_uri: redirectUri, code_challenge: challenge, resource, scope: scopeOf(scopeParam), ...(back.state !== undefined ? { state: back.state } : {}) };
      const opened = await o.store.openRequest(auth);
      return page(
        reply,
        200,
        consentPage(locale, { client, redirect_uri: redirectUri, local: isLoopbackRedirect(redirectUri), key: opened.key, expires_at: opened.expires_at }),
        redirectUri,
      );
    });

    scope.post("/oauth/authorize", async (req, reply) => {
      const locale = localeOf(req);
      const o = on();
      if (!o) return problem(reply, locale, 404, "oauth.off");
      if (!signInOn()) return problem(reply, locale, 503, "oauth.api_off");
      const form = formOf(req);
      if (!form) return problem(reply, locale, 400, "oauth.bad_request");
      const key = one(form, "request");
      const decision = one(form, "decision");
      const given = one(form, "start_token");
      // The box for full rights: absent is standard, ticked is "full", anything else is no form of this page
      const rights = one(form, "rights");
      if (typeof key !== "string" || key.length > MAX_REQUEST_KEY || (decision !== "allow" && decision !== "deny") || given === null || (rights !== undefined && rights !== "full")) {
        return problem(reply, locale, 400, "oauth.bad_request");
      }
      const full = rights === "full";
      const pending = await o.store.peekRequest(key);
      if (!pending) return problem(reply, locale, 400, "oauth.request_gone");

      if (decision === "deny") {
        const taken = await o.store.takeRequest(key);
        if (!taken) return problem(reply, locale, 400, "oauth.request_gone");
        return answerApp(reply, locale, o.issuer, taken, "access_denied", 303);
      }

      // Allow: only with a start token, compared in constant time and never written anywhere; whose it is decides the
      // tenant the access is for: API_TOKEN the default one, a tenant's start token that tenant
      if (tries.blocked(req.ip) > 0) return problem(reply, locale, 429, "oauth.too_many");
      const tenant = typeof given === "string" && given.length > 0 && given.length <= 1000 ? await host.startTenant(given) : null;
      const ok = tenant !== null;
      if (!ok) {
        tries.note(req.ip);
        const left = await o.store.wrongTry(key);
        if (left <= 0) return problem(reply, locale, 403, "oauth.locked");
        // The box stays as the person left it: a wrong token does not quietly take full rights back
        return page(
          reply,
          403,
          consentPage(locale, { client: pending.client, redirect_uri: pending.redirect_uri, local: isLoopbackRedirect(pending.redirect_uri), key, expires_at: pending.expires_at, left, full }),
          pending.redirect_uri,
        );
      }
      // A paused tenant gives no new access; the request stays for when it is back
      const target = tenant === DEFAULT_TENANT ? rt : await host.runtime(tenant);
      if ("refused" in target || !target.oauth) return problem(reply, locale, 403, "oauth.tenant_paused");
      const taken = await o.store.takeRequest(key);
      if (!taken) return problem(reply, locale, 400, "oauth.request_gone");
      // Full rights only here, with the right start token: the code carries them to the grant, in the tenant's data
      const code = await target.oauth.issueCode(taken, { rights: full ? "full" : "standard" });
      // 303: the browser fetches the return address with GET, and the form with the start token is not sent again
      return goTo(reply, 303, withParams(taken.redirect_uri, { code, state: taken.state, iss: o.issuer }));
    });

    // ---------- Tokens ----------

    scope.post("/oauth/token", async (req, reply) => {
      const o = on();
      if (!o) return notFound(reply);
      const form = formOf(req);
      if (!form) return oauthError(reply, 400, "invalid_request", "The body must be application/x-www-form-urlencoded.");
      for (const values of form.values()) if (values.length > 1) return oauthError(reply, 400, "invalid_request", "A parameter repeats.");
      const grantType = one(form, "grant_type");
      const clientId = one(form, "client_id");
      if (!grantType) return oauthError(reply, 400, "invalid_request", "grant_type is missing.");
      if (grantType !== "authorization_code" && grantType !== "refresh_token") return oauthError(reply, 400, "unsupported_grant_type", "Only authorization_code and refresh_token.");
      if (!clientId) return oauthError(reply, 400, "invalid_request", "client_id is missing.");
      const givenResource = one(form, "resource");
      const resource = givenResource ? resourceOf(givenResource, o.issuer) : undefined;
      if (resource === null) return oauthError(reply, 400, "invalid_target", "The resource is not this server's MCP endpoint.");

      if (grantType === "authorization_code") {
        const code = one(form, "code");
        const redirectUri = one(form, "redirect_uri");
        const verifier = one(form, "code_verifier");
        if (!code || !redirectUri || !verifier) return oauthError(reply, 400, "invalid_request", "code, redirect_uri and code_verifier are required.");
        if (!VERIFIER.test(verifier)) return oauthError(reply, 400, "invalid_request", "code_verifier is malformed.");
        if (code.length > MAX_SECRET) return oauthError(reply, 400, "invalid_grant", "The code is unknown, used or expired.");
        if (!isDocumentClientId(clientId) && !(clientId.length <= MAX_CLIENT_ID && (await o.store.getClient(clientId)))) {
          return oauthError(reply, 401, "invalid_client", "The client is unknown.");
        }
        // The tenant the code names keeps it; a code of a tenant that does not serve now is unknown
        const codes = await storeNamed(code, "");
        if (!codes) return oauthError(reply, 400, "invalid_grant", "The code is unknown, used or expired.");
        // The code is used from here, whatever the checks below find
        const redeemed = await codes.redeemCode(code);
        if (!redeemed.ok) {
          if (redeemed.why === "used") console.log(`[oauth] Ein Code wurde ein zweites Mal eingelöst; ein Zugang aus ihm ist beendet.`);
          return oauthError(reply, 400, "invalid_grant", "The code is unknown, used or expired.");
        }
        const a = redeemed.auth;
        if (a.client.client_id !== clientId || a.redirect_uri !== redirectUri) return oauthError(reply, 400, "invalid_grant", "The code was issued to another client or return address.");
        if (!pkceMatches(verifier, a.code_challenge)) return oauthError(reply, 400, "invalid_grant", "code_verifier does not match the code_challenge.");
        if (resource !== undefined && resource !== a.resource) return oauthError(reply, 400, "invalid_target", "The resource differs from the authorization request.");
        const issued = await codes.createGrant(redeemed.id, a, redeemed.scope);
        if (!issued) return oauthError(reply, 400, "invalid_grant", "The code is unknown, used or expired.");
        console.log(`[oauth] Zugang erteilt${redeemed.scope.rights === "full" ? " mit vollen Rechten" : ""}: ${a.client.name || a.client.host} (${a.client.host})`);
        return tokenAnswer(reply, issued);
      }

      const refresh = one(form, "refresh_token");
      if (!refresh) return oauthError(reply, 400, "invalid_request", "refresh_token is missing.");
      // A scope asked for here changes nothing: the answer names the grant's
      if (refresh.length > MAX_SECRET) return oauthError(reply, 400, "invalid_grant", "The refresh token is unknown, expired or revoked.");
      const refreshes = await storeNamed(refresh, REFRESH_PREFIX);
      if (!refreshes) return oauthError(reply, 400, "invalid_grant", "The refresh token is unknown, expired or revoked.");
      const renewed = await refreshes.refresh(refresh, clientId, mcpResource(o.issuer));
      if (!renewed.ok) {
        if (renewed.why === "used") console.log(`[oauth] Ein ersetztes Refresh-Token kam noch einmal; sein Zugang ist beendet.`);
        return oauthError(reply, 400, "invalid_grant", "The refresh token is unknown, expired or revoked.");
      }
      return tokenAnswer(reply, renewed.issued);
    });

    // ---------- Revocation (RFC 7009) ----------

    scope.post("/oauth/revoke", async (req, reply) => {
      const o = on();
      if (!o) return notFound(reply);
      const form = formOf(req);
      if (!form) return oauthError(reply, 400, "invalid_request", "The body must be application/x-www-form-urlencoded.");
      const token = one(form, "token");
      const clientId = one(form, "client_id");
      if (!token || clientId === null) return oauthError(reply, 400, "invalid_request", "token is missing.");
      // An unknown token, or one of another client, changes nothing and is answered the same (RFC 7009 §2.2)
      // In the data of the tenant the token names
      const tokens = token.length <= MAX_SECRET ? await storeNamed(token, token.startsWith(REFRESH_PREFIX) ? REFRESH_PREFIX : token.startsWith(ACCESS_PREFIX) ? ACCESS_PREFIX : "") : null;
      if (tokens) {
        const ended = await tokens.revokeValue(token, clientId);
        if (ended) console.log(`[oauth] Zugang „${ended.name}“${ended.scope.rights === "full" ? " mit vollen Rechten" : ""} von der App beendet`);
      }
      return reply.code(200).header("cache-control", "no-store").send();
    });
  });
}

