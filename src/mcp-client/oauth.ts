// OAuth for external MCP servers, the protocol part: how
// Ergando finds a server's authorization server, registers itself there,
// builds the authorization request and asks for and renews tokens. As the MCP
// specification (2025-11-25, "Authorization") asks:
//
// - Discovery from the server's 401 and its WWW-Authenticate header
//   (resource_metadata, scope), else the well-known Protected Resource
//   Metadata (RFC 9728), path-aware first, then at the root. A server without
//   it is asked as its own authorization server (what servers of the
//   2025-03-26 specification do).
// - The authorization server's metadata by RFC 8414, with OpenID Connect
//   Discovery as the fallback; the issuer it names must be the one asked.
// - PKCE with S256 only, and only where the metadata announces it
//   (code_challenge_methods_supported): without it the specification says to
//   refuse, and Ergando does.
// - `resource` (RFC 8707) on the authorization request, the code exchange and
//   every refresh: the resource the server's metadata names, verbatim, or the
//   server's address without a fragment.
// - Registration: a client set by hand on the server, else Ergando's client
//   metadata document (CIMD) at ERGANDO_PUBLIC_URL where the authorization
//   server takes one, else dynamic registration (RFC 7591) as a public client.
//
// Every request goes through the guarded fetch (src/mcp-client/fetch.ts). No
// token, code or secret ever goes into an error text.

import { createHash, randomBytes } from "node:crypto";
import { discoverAuthorizationServerMetadata, discoverOAuthProtectedResourceMetadata, extractWWWAuthenticateParams } from "@modelcontextprotocol/sdk/client/auth.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { SaidError, said } from "../i18n/said.js";
import { VERSION } from "../core/version.js";
import { isBearerValue } from "../core/vault.js";
import { McpFetchError, type FetchLike } from "./fetch.js";
import type { ClientAuthMethod, OAuthClient, OAuthTokens, Registration } from "./oauth-entry.js";

/** The authorization server's metadata, as far as Ergando reads it */
export interface AsMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  revocation_endpoint?: string;
  scopes_supported?: string[];
  response_types_supported?: string[];
  code_challenge_methods_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
  client_id_metadata_document_supported?: boolean;
  authorization_response_iss_parameter_supported?: boolean;
}

export interface Discovery {
  /** What goes into `resource` */
  resource: string;
  /** The authorization server as named (PRM) or assumed (the server's origin) */
  authorizationServer: string;
  metadata: AsMetadata;
  /** The scope to ask for, if any */
  scope?: string;
  /** Whether the server has Protected Resource Metadata; without, its origin was taken as the authorization server */
  prm: boolean;
}

/** The redirect of Ergando's MCP client logins, below ERGANDO_PUBLIC_URL */
export const CALLBACK_PATH = "/oauth/mcp-callback";
/** Ergando's client metadata document (CIMD), below ERGANDO_PUBLIC_URL */
export const CLIENT_DOCUMENT_PATH = "/oauth/mcp-client.json";

/** An issuer or URL compared without its trailing slash (RFC 8414 asks for identity; many servers differ by a slash) */
function sameIssuer(a: string, b: string): boolean {
  return a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}

/** Whether `resource` covers `url`: same origin, and the url's path lies at or below the resource's */
export function resourceCovers(resource: string, url: string): boolean {
  try {
    const r = new URL(resource);
    const u = new URL(url);
    if (r.origin !== u.origin) return false;
    const rp = r.pathname.endsWith("/") ? r.pathname : `${r.pathname}/`;
    const up = u.pathname.endsWith("/") ? u.pathname : `${u.pathname}/`;
    return up.startsWith(rp);
  } catch {
    return false;
  }
}

/** The server's address as a resource: without fragment, without a trailing slash */
export function canonicalResource(url: string): string {
  const u = new URL(url);
  u.hash = "";
  return !u.search && u.href.endsWith("/") ? u.href.slice(0, -1) : u.href;
}

/** A metadata request: a redirect is "not here" (the next candidate address is tried), never followed */
function metadataFetch(fetchFn: FetchLike): FetchLike {
  return async (input, init) => {
    try {
      return await fetchFn(input, init);
    } catch (err) {
      if (err instanceof McpFetchError && err.code === "redirect") return new Response(null, { status: 404 });
      throw err;
    }
  };
}

/** A short reason of an error, without anything that could be a token: the first line, at most 300 characters */
export function shortReason(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return scrubSecrets(text.split("\n")[0] ?? "").slice(0, 300);
}

/** Blacks out what looks like a bearer token or a credential parameter */
export function scrubSecrets(text: string): string {
  return text
    .replace(/(authorization\s*[:=]\s*)(bearer|basic)\s+[^\s,;"']+/gi, "$1$2 [entfernt]")
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [entfernt]")
    .replace(/((?:access|refresh|id)_token|code|code_verifier|client_secret|password)(["']?\s*[:=]\s*["']?)[^\s&"',}]+/gi, "$1$2[entfernt]");
}

/**
 * Asks the server without a token (an initialize, as a client starts), for
 * its 401 and the WWW-Authenticate header: the address of its Protected
 * Resource Metadata and the scope it wants.
 */
async function probe(serverUrl: string, fetchFn: FetchLike): Promise<{ status: number; resourceMetadataUrl?: URL; scope?: string }> {
  const res = await fetchFn(serverUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "ergando", version: VERSION } },
    }),
  });
  await res.body?.cancel().catch(() => undefined);
  if (res.status !== 401) return { status: res.status };
  const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(res);
  return { status: 401, ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}), ...(scope ? { scope } : {}) };
}

/**
 * Finds the authorization server of an MCP server and checks what Ergando
 * needs of it: the authorization code flow and PKCE with S256.
 */
export async function discover(serverUrl: string, fetchFn: FetchLike, opts: { scope?: string } = {}): Promise<Discovery> {
  let probed: Awaited<ReturnType<typeof probe>>;
  try {
    probed = await probe(serverUrl, fetchFn);
  } catch (err) {
    throw new SaidError(said("mcp_client.discovery_failed", { url: serverUrl, reason: shortReason(err) }));
  }
  const find = metadataFetch(fetchFn);
  let prm: Awaited<ReturnType<typeof discoverOAuthProtectedResourceMetadata>> | undefined;
  try {
    prm = await discoverOAuthProtectedResourceMetadata(serverUrl, probed.resourceMetadataUrl ? { resourceMetadataUrl: probed.resourceMetadataUrl } : {}, find);
  } catch (err) {
    // Only "not there" lets Ergando go on without it; a guard's refusal (an internal address) ends the search
    if (err instanceof McpFetchError) throw new SaidError(said("mcp_client.discovery_failed", { url: serverUrl, reason: shortReason(err) }));
    prm = undefined;
  }
  if (!prm && probed.status >= 200 && probed.status < 300) throw new SaidError(said("mcp_client.no_auth_needed", { url: serverUrl }));
  let authorizationServer: string;
  let resource: string;
  if (prm) {
    if (!resourceCovers(prm.resource, serverUrl)) throw new SaidError(said("mcp_client.prm_mismatch", { resource: prm.resource.slice(0, 200), url: serverUrl }));
    const first = prm.authorization_servers?.[0];
    if (!first) throw new SaidError(said("mcp_client.prm_no_as", { url: serverUrl }));
    authorizationServer = first;
    resource = prm.resource;
  } else {
    authorizationServer = new URL(serverUrl).origin;
    resource = canonicalResource(serverUrl);
  }
  let raw: Awaited<ReturnType<typeof discoverAuthorizationServerMetadata>>;
  try {
    raw = await discoverAuthorizationServerMetadata(authorizationServer, { fetchFn: find });
  } catch (err) {
    throw new SaidError(said("mcp_client.as_metadata_invalid", { issuer: authorizationServer.slice(0, 200), reason: shortReason(err) }));
  }
  if (!raw) throw new SaidError(said("mcp_client.as_metadata_missing", { issuer: authorizationServer.slice(0, 200) }));
  const metadata = raw as unknown as AsMetadata;
  if (!sameIssuer(metadata.issuer, authorizationServer)) {
    throw new SaidError(said("mcp_client.issuer_mismatch", { asked: authorizationServer.slice(0, 200), issuer: String(metadata.issuer).slice(0, 200) }));
  }
  if (metadata.response_types_supported && !metadata.response_types_supported.includes("code")) throw new SaidError(said("mcp_client.no_code_flow", { issuer: metadata.issuer }));
  if (!metadata.code_challenge_methods_supported?.includes("S256")) throw new SaidError(said("mcp_client.no_pkce", { issuer: metadata.issuer }));
  const scope = opts.scope?.trim() || probed.scope?.trim() || (prm?.scopes_supported?.length ? prm.scopes_supported.join(" ") : undefined);
  return { resource, authorizationServer, metadata, ...(scope ? { scope } : {}), prm: Boolean(prm) };
}

/** Ergando's client metadata, as the CIMD document says it and dynamic registration sends it */
export function clientMetadata(publicUrl: string, redirectUri: string): Record<string, unknown> {
  return {
    client_name: "Ergando",
    client_uri: publicUrl,
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    software_id: "ergando",
    software_version: VERSION,
  };
}

/** Whether a public address may carry a client metadata document: https, not a local host */
export function cimdPossible(publicUrl: string): boolean {
  try {
    const u = new URL(publicUrl);
    return u.protocol === "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

/** A JSON answer of an authorization server: its body read within the cap, or null */
async function jsonOf(res: Response): Promise<Record<string, unknown> | null> {
  const text = await res.text().catch(() => "");
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** An OAuth error answer (RFC 6749 §5.2): its code, and the description cut and cleaned */
export class OAuthAnswerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly description: string,
  ) {
    super(`${code}${description ? `: ${description}` : ""} (HTTP ${status})`);
    this.name = "OAuthAnswerError";
  }
}

async function oauthError(res: Response): Promise<OAuthAnswerError> {
  const body = await jsonOf(res);
  const code = typeof body?.error === "string" ? body.error.slice(0, 64) : `http_${res.status}`;
  const description = typeof body?.error_description === "string" ? scrubSecrets(body.error_description).slice(0, 200) : "";
  return new OAuthAnswerError(res.status, code, description);
}

/**
 * Registers Ergando at the authorization server by RFC 7591, as a public
 * client (PKCE, no secret); an authorization server that gives a secret
 * anyway gets it back with the method it named.
 */
export async function registerClient(metadata: AsMetadata, publicUrl: string, redirectUri: string, scope: string | undefined, fetchFn: FetchLike): Promise<OAuthClient> {
  if (!metadata.registration_endpoint) throw new SaidError(said("mcp_client.no_registration", { issuer: metadata.issuer }));
  let res: Response;
  try {
    res = await fetchFn(metadata.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ ...clientMetadata(publicUrl, redirectUri), ...(scope ? { scope } : {}) }),
    });
  } catch (err) {
    throw new SaidError(said("mcp_client.registration_failed", { issuer: metadata.issuer, reason: shortReason(err) }));
  }
  if (!res.ok) throw new SaidError(said("mcp_client.registration_failed", { issuer: metadata.issuer, reason: (await oauthError(res)).message }));
  const body = await jsonOf(res);
  const clientId = typeof body?.client_id === "string" ? body.client_id : "";
  if (!clientId || clientId.length > 512) throw new SaidError(said("mcp_client.registration_failed", { issuer: metadata.issuer, reason: "client_id fehlt" }));
  const secret = typeof body?.client_secret === "string" && body.client_secret !== "" ? body.client_secret : undefined;
  const named = typeof body?.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : undefined;
  const method: ClientAuthMethod = !secret ? "none" : named === "client_secret_post" ? "client_secret_post" : "client_secret_basic";
  const expires = typeof body?.client_secret_expires_at === "number" ? body.client_secret_expires_at : undefined;
  return {
    client_id: clientId,
    ...(secret ? { client_secret: secret } : {}),
    ...(expires ? { client_secret_expires_at: expires } : {}),
    auth_method: method,
    registration: "dcr",
    issuer: metadata.issuer,
    redirect_uri: redirectUri,
  };
}

/** How a client set by hand authenticates: with a secret basic where allowed (the OAuth default), else post; without one none */
export function manualAuthMethod(metadata: AsMetadata, hasSecret: boolean): ClientAuthMethod {
  if (!hasSecret) return "none";
  const supported = metadata.token_endpoint_auth_methods_supported;
  if (!supported || supported.includes("client_secret_basic")) return "client_secret_basic";
  return supported.includes("client_secret_post") ? "client_secret_post" : "client_secret_basic";
}

/** The client a login uses, and how it came to be */
export interface ClientChoice {
  client_id: string;
  client_secret?: string;
  auth_method: ClientAuthMethod;
  registration: Registration;
  /** A client registered now by DCR: the entry keeps it */
  registered?: OAuthClient;
}

/** PKCE (RFC 7636): a verifier of 43 characters and its S256 challenge */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** The authorization request's address: the endpoint with its own query kept, and Ergando's parameters */
export function authorizationUrl(metadata: AsMetadata, p: { clientId: string; redirectUri: string; state: string; challenge: string; scope?: string; resource: string }): string {
  const url = new URL(metadata.authorization_endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", p.clientId);
  url.searchParams.set("redirect_uri", p.redirectUri);
  url.searchParams.set("state", p.state);
  url.searchParams.set("code_challenge", p.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (p.scope) url.searchParams.set("scope", p.scope);
  url.searchParams.set("resource", p.resource);
  return url.href;
}

/** A request at the token endpoint with the client's authentication */
async function tokenRequest(
  tokenEndpoint: string,
  client: { client_id: string; client_secret?: string; auth_method: ClientAuthMethod },
  params: Record<string, string>,
  fetchFn: FetchLike,
  now: number,
): Promise<OAuthTokens> {
  const body = new URLSearchParams(params);
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  if (client.auth_method === "client_secret_basic" && client.client_secret) {
    const user = encodeURIComponent(client.client_id);
    const pass = encodeURIComponent(client.client_secret);
    headers.authorization = `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
  } else {
    body.set("client_id", client.client_id);
    if (client.auth_method === "client_secret_post" && client.client_secret) body.set("client_secret", client.client_secret);
  }
  const res = await fetchFn(tokenEndpoint, { method: "POST", headers, body });
  if (!res.ok) throw await oauthError(res);
  const json = await jsonOf(res);
  const access = typeof json?.access_token === "string" ? json.access_token : "";
  if (!access) throw new OAuthAnswerError(res.status, "invalid_response", "access_token fehlt");
  // It goes into a header as it is: a line break in it would carry it into an error text
  if (!isBearerValue(access)) throw new OAuthAnswerError(res.status, "invalid_response", "access_token enthält Zeichen, die in keinem Token stehen");
  const type = typeof json?.token_type === "string" ? json.token_type : "Bearer";
  if (type.toLowerCase() !== "bearer") throw new OAuthAnswerError(res.status, "unsupported_token_type", type.slice(0, 40));
  const rawExpires = json?.expires_in;
  const expiresIn = typeof rawExpires === "number" ? rawExpires : typeof rawExpires === "string" && /^\d+$/.test(rawExpires) ? Number(rawExpires) : undefined;
  return {
    access_token: access,
    token_type: "Bearer",
    ...(typeof json?.refresh_token === "string" && json.refresh_token !== "" ? { refresh_token: json.refresh_token } : {}),
    ...(expiresIn !== undefined && expiresIn > 0 ? { expires_at: now + expiresIn * 1000, issued_at: now } : {}),
    ...(typeof json?.scope === "string" ? { scope: json.scope.slice(0, 2000) } : {}),
  };
}

/** Exchanges the code of a login for tokens (with the PKCE verifier and the resource) */
export function exchangeCode(
  tokenEndpoint: string,
  client: { client_id: string; client_secret?: string; auth_method: ClientAuthMethod },
  p: { code: string; verifier: string; redirectUri: string; resource: string },
  fetchFn: FetchLike,
  now = Date.now(),
): Promise<OAuthTokens> {
  return tokenRequest(tokenEndpoint, client, { grant_type: "authorization_code", code: p.code, code_verifier: p.verifier, redirect_uri: p.redirectUri, resource: p.resource }, fetchFn, now);
}

/** Renews the tokens with the refresh token; an answer without a new refresh token keeps the old one */
export async function refreshTokens(
  tokenEndpoint: string,
  client: { client_id: string; client_secret?: string; auth_method: ClientAuthMethod },
  p: { refreshToken: string; resource: string },
  fetchFn: FetchLike,
  now = Date.now(),
): Promise<OAuthTokens> {
  const tokens = await tokenRequest(tokenEndpoint, client, { grant_type: "refresh_token", refresh_token: p.refreshToken, resource: p.resource }, fetchFn, now);
  return tokens.refresh_token ? tokens : { ...tokens, refresh_token: p.refreshToken };
}
