// The rules of Ergando's OAuth in one place, without I/O: who the issuer is,
// which return addresses a client may register and when a requested one
// matches, which resource and which scopes there are, and what a registration
// (RFC 7591) may hold. The endpoints are in oauth.ts.
//
// The descriptions here go out as error_description: English, and only the
// characters RFC 6749 §5.2 allows there (printable ASCII without " and \).

import { OAuthClientMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js";

/** The one scope: the MCP tools, as a client token has them */
export const SCOPE = "ergando";
/** A redirect URI, a client_id address: at most this long */
export const MAX_URI = 1000;
export const MAX_REDIRECT_URIS = 10;
/** A client's name: at most this long */
export const MAX_NAME = 100;
/** Fields of a registration, at most */
export const MAX_FIELDS = 50;
/** A state: at most this long */
export const MAX_STATE = 1000;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** localhost, 127.0.0.1 or [::1] (as URL.hostname writes it) */
export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/**
 * The issuer: the origin of ERGANDO_PUBLIC_URL, without a trailing slash. Only https, http only on a loopback
 * host (development), and without a path: the endpoints and the metadata sit at the root of that origin. Null:
 * no OAuth here.
 */
export function oauthIssuer(publicUrl: string): string | null {
  if (!publicUrl) return null;
  let url: URL;
  try {
    url = new URL(publicUrl);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return url.origin;
  return null;
}

/** ?lang= on an address, when it names a language Ergando speaks */
export function langOf(query: unknown): "de" | "en" | null {
  const lang = (query as Record<string, unknown> | undefined)?.["lang"];
  return lang === "de" || lang === "en" ? lang : null;
}

/**
 * The MCP endpoint a resource indicator (RFC 8707) names, without its query, or null when it names anything else
 * (invalid_target). Scheme and host in any case, as the MCP specification asks; ?lang=de or ?lang=en may stay.
 */
export function resourceOf(raw: string, issuer: string): string | null {
  if (raw.length > MAX_URI || raw.includes("#")) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.origin !== issuer || url.pathname !== "/mcp" || url.username || url.password) return null;
  if (url.search !== "" && url.search !== "?lang=de" && url.search !== "?lang=en") return null;
  return `${issuer}/mcp`;
}

/**
 * The scope a grant gets: always "ergando", with offline_access when it was asked for (a client that may renew
 * gets a refresh token either way). Scopes Ergando does not have are dropped, not refused (RFC 6749 §3.3 lets
 * the server grant less than asked): clients ask for what other servers know, such as profile.
 */
export function scopeOf(raw: string | undefined): string {
  return (raw ?? "").split(" ").includes("offline_access") ? `${SCOPE} offline_access` : SCOPE;
}

/** Why a return address may not be registered, or null: https, or http on a loopback host; no fragment, no user name */
export function redirectUriProblem(raw: string): string | null {
  if (raw.length > MAX_URI) return `A redirect URI is longer than ${MAX_URI} characters.`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "A redirect URI is not a valid URL.";
  }
  if (url.hash || raw.includes("#")) return "A redirect URI may not have a fragment.";
  if (url.username || url.password) return "A redirect URI may not contain a user name or password.";
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return null;
  return "A redirect URI must use https, or http with localhost, 127.0.0.1 or [::1].";
}

/** A loopback http address with any port: written exactly, but without its port */
const LOOPBACK_URI = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?([/?][^#]*)?$/;

function loopbackKey(uri: string): string | null {
  const m = LOOPBACK_URI.exec(uri);
  if (!m) return null;
  if (m[2] !== undefined && (Number(m[2]) < 1 || Number(m[2]) > 65535)) return null;
  return `http://${m[1]}${m[3] ?? ""}`;
}

/** A return address on the user's own machine: errors and a denial may go there without asking */
export function isLoopbackRedirect(uri: string): boolean {
  return loopbackKey(uri) !== null;
}

/**
 * Whether a requested return address is one of the registered ones: the same text (RFC 9700 §2.1), for a
 * loopback address the same but for the port, which a native client picks when it starts (RFC 8252 §7.3).
 */
export function redirectMatches(registered: readonly string[], requested: string): boolean {
  if (redirectUriProblem(requested)) return false;
  if (registered.includes(requested)) return true;
  const want = loopbackKey(requested);
  return want !== null && registered.some((r) => loopbackKey(r) === want);
}

/** Control characters and the marks that turn the direction of text: a name with them could pretend to be another */
const HIDDEN = /[\u0000-\u001f\u007f-\u009f؜​-‏‪-‮⁦-⁩﻿]/g;

/** A name as it may be shown: without hidden characters, trimmed, at most MAX_NAME long */
export function cleanName(raw: unknown): string {
  return typeof raw === "string" ? raw.replace(HIDDEN, "").trim().slice(0, MAX_NAME) : "";
}

const GRANT_TYPES = ["authorization_code", "refresh_token"];
/** Methods of a registration that Ergando registers as none */
const PUBLIC_AS = ["none", "client_secret_post", "client_secret_basic"];

export type RegistrationCheck =
  | { ok: true; name: string; redirect_uris: string[]; grant_types: string[]; metadata: Record<string, unknown> }
  | { ok: false; error: "invalid_redirect_uri" | "invalid_client_metadata"; description: string };

function bad(error: "invalid_redirect_uri" | "invalid_client_metadata", description: string): RegistrationCheck {
  return { ok: false, error, description };
}

/** Optional text fields a registration may carry, with their longest length; what is not named here is dropped */
const TEXT_FIELDS: Record<string, number> = {
  client_uri: MAX_URI,
  logo_uri: MAX_URI,
  tos_uri: MAX_URI,
  policy_uri: MAX_URI,
  software_id: 200,
  software_version: 200,
};

/**
 * A registration (RFC 7591) as Ergando takes it: public clients only (token_endpoint_auth_method none, which is
 * also what an omitted one, client_secret_post and client_secret_basic become), the grant types authorization_code and refresh_token, the response type
 * code, one to ten return addresses by the rules above, a name without hidden characters. The answer repeats
 * what was registered (RFC 7591 §3.2.1), with the scope "ergando".
 */
export function checkRegistration(raw: unknown): RegistrationCheck {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad("invalid_client_metadata", "The body must be a JSON object.");
  const body = raw as Record<string, unknown>;
  if (Object.keys(body).length > MAX_FIELDS) return bad("invalid_client_metadata", `At most ${MAX_FIELDS} fields.`);
  const uris = body["redirect_uris"];
  if (!Array.isArray(uris) || uris.length === 0) return bad("invalid_redirect_uri", "redirect_uris must list at least one address.");
  if (uris.length > MAX_REDIRECT_URIS) return bad("invalid_redirect_uri", `At most ${MAX_REDIRECT_URIS} redirect_uris.`);
  for (const uri of uris) {
    if (typeof uri !== "string") return bad("invalid_redirect_uri", "Each redirect URI must be a string.");
    const problem = redirectUriProblem(uri);
    if (problem) return bad("invalid_redirect_uri", problem);
  }
  const parsed = OAuthClientMetadataSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return bad("invalid_client_metadata", `Invalid field ${issue?.path.join(".") || "(body)"}.`);
  }
  const m = parsed.data;
  // A client that asks for a secret it would send itself becomes a public client: the answer says none, and the
  // SDKs then send none. Methods built on keys or certificates Ergando cannot check stay refused.
  if (m.token_endpoint_auth_method !== undefined && !PUBLIC_AS.includes(m.token_endpoint_auth_method)) {
    return bad("invalid_client_metadata", "Only public clients: token_endpoint_auth_method must be none.");
  }
  const grants = m.grant_types ?? GRANT_TYPES;
  if (!grants.includes("authorization_code") || grants.some((g) => !GRANT_TYPES.includes(g))) {
    return bad("invalid_client_metadata", "grant_types: authorization_code and refresh_token only.");
  }
  if ((m.response_types ?? ["code"]).some((r) => r !== "code") || m.response_types?.length === 0) {
    return bad("invalid_client_metadata", "response_types: code only.");
  }
  const name = typeof m.client_name === "string" ? m.client_name.trim() : "";
  if (name.length > MAX_NAME || name.replace(HIDDEN, "") !== name) {
    return bad("invalid_client_metadata", `client_name: at most ${MAX_NAME} characters, no control characters.`);
  }
  const kept: Record<string, unknown> = {};
  for (const [field, max] of Object.entries(TEXT_FIELDS)) {
    const value = (m as Record<string, unknown>)[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length > max) return bad("invalid_client_metadata", `${field}: at most ${max} characters.`);
    kept[field] = value;
  }
  if (typeof m.scope === "string" && m.scope.length > MAX_URI) return bad("invalid_client_metadata", "scope is too long.");
  if (m.contacts !== undefined) {
    if (m.contacts.length > 10 || m.contacts.some((c) => c.length > 200)) return bad("invalid_client_metadata", "contacts: at most 10 of at most 200 characters.");
    kept["contacts"] = m.contacts;
  }
  const redirectUris = uris as string[];
  return {
    ok: true,
    name,
    redirect_uris: redirectUris,
    grant_types: [...new Set(grants)],
    metadata: {
      ...(name ? { client_name: name } : {}),
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: [...new Set(grants)],
      response_types: ["code"],
      scope: SCOPE,
      ...kept,
    },
  };
}
