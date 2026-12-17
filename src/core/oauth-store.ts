// OAuth 2.1 for the MCP server: Ergando is its own authorization server, so
// that claude.ai and Claude Code connect without a token copied by hand
// (src/server/oauth.ts has the endpoints). This store keeps what a flow needs
// between its requests, on the store's connection, and of everything secret
// only its SHA-256 hash: a code and a token are found by the hash of their own.
//
// What anyone may start without a token stores nothing: a client
// registered by DCR gets a client_id that carries its name and return
// addresses, signed with the installation's key, and a consent request travels
// signed in its page's form. The key is random, made once and kept in
// oauth_keys; it is derived from nothing else.
//
//   oauth_keys      the installation's signing key
//   oauth_clients   clients registered by DCR up to 0.7.2 (read only); one that never completed a grant goes after 7 days
//   oauth_requests  consent requests that were decided or got a wrong start token (until they run out: 10 minutes)
//   oauth_codes     authorization codes (60 s, one use; kept an hour longer, so that a second use is recognised)
//   oauth_grants    one per authorization: listed and revoked with the API tokens (kind "oauth")
//   oauth_tokens    access tokens (1 hour) and refresh tokens (30 days after their last use, rotating)
//
// A grant is a client token: its caller is { kind: "client", id: grant id }, so
// it may do what a client token may and nothing only the start token may, unless
// the person gave it full rights on the consent page (0.8.6): the code carries
// that scope to the grant, and the grant to every access token and renewal. Its
// access tokens count only for the resource they were issued for (the MCP
// endpoint); a refresh token is replaced on every use, and presenting a
// replaced one again ends the whole grant (reuse detection, RFC 9700 §4.14),
// unless it comes within a minute of its replacement while none of the pairs
// it gave was used yet: parallel requests of one client each refresh with the
// same token, and each gets a pair of its own. Using one of these
// pairs ends the others.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { MongoServerError, type Collection, type Db } from "mongodb";
import { uuidv7 } from "./ids.js";
import type { ApiTokenRow, GrantRows, TokenDoor } from "./tokens.js";
import { tokenScope, type TokenScope } from "./token-scope.js";
import { DEFAULT_TENANT, withTenant } from "./tenant.js";

/** An access token lives an hour */
export const ACCESS_TTL_S = 3600;
/** A refresh token lives 30 days after the use that made it */
export const REFRESH_TTL_MS = 30 * 86_400_000;
/** A code must be exchanged within a minute */
export const CODE_TTL_MS = 60_000;
/** A consent request waits ten minutes for the start token */
export const REQUEST_TTL_MS = 10 * 60_000;
/** Wrong start tokens one consent request takes before it ends */
export const MAX_WRONG_TRIES = 5;
/** A registered client's name and return addresses together, at most, in bytes: they travel in its client_id */
export const MAX_CLIENT_PAYLOAD = 1024;
/** The JSON they travel in, at most: room for its frame (about 100 bytes) and for characters it escapes */
const MAX_CLIENT_JSON = 1200;
/** A client_id Ergando hands out is at most this long: "dcr_", the JSON in base64url, ".", the signature */
export const MAX_CLIENT_ID = 4 + Math.ceil(MAX_CLIENT_JSON / 3) * 4 + 1 + 43;
/** A consent request in its form is at most this long */
export const MAX_REQUEST_KEY = 32_768;
/** A grant that ended stays in the list this long */
const GRANT_KEEP_MS = 30 * 86_400_000;
/** A used code stays this long after it ran out, to recognise a second use */
const CODE_KEEP_S = 3600;
/** Writes of a grant's last use at most this often */
const TOUCH_EVERY_MS = 60_000;
/** A replaced refresh token gives further pairs this long after its replacement, while none of them was used */
export const REUSE_WINDOW_MS = 60_000;
/** Pairs one refresh token gives at most (its first replacement and the ones in the window) */
const MAX_PAIRS = 20;

/** Recognisable for secret scanners, and told apart from the API tokens (erg_) */
export const ACCESS_PREFIX = "erg_oat_";
export const REFRESH_PREFIX = "erg_ort_";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** 32 random bytes: 256 bits, far beyond what RFC 6749 §10.10 asks */
/** A code or token: its prefix, the tenant it belongs to unless that is the default one, 32 random bytes */
function secret(prefix = "", tenant: string = DEFAULT_TENANT): string {
  return `${prefix}${withTenant(tenant, randomBytes(32).toString("base64url"))}`;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** Two base64url signatures alike, in constant time */
function sameSignature(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** A signed value: base64url of the JSON, a dot, its signature (43 characters) */
const SIGNED = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/;

function readJson(b64: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(b64, "base64url").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** An Authorization as a signed request carries it, checked for its shape */
function authorizationOf(raw: unknown): Authorization | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>;
  const c = a["client"] as Record<string, unknown> | undefined;
  if (!c || typeof c["client_id"] !== "string" || typeof c["name"] !== "string" || typeof c["host"] !== "string") return null;
  if (typeof c["verified"] !== "boolean" || typeof c["refresh"] !== "boolean") return null;
  for (const field of ["redirect_uri", "code_challenge", "resource", "scope"]) if (typeof a[field] !== "string") return null;
  if (a["state"] !== undefined && typeof a["state"] !== "string") return null;
  return authOf({
    client: { client_id: c["client_id"], name: c["name"], host: c["host"], verified: c["verified"], refresh: c["refresh"] },
    redirect_uri: a["redirect_uri"] as string,
    code_challenge: a["code_challenge"] as string,
    resource: a["resource"] as string,
    scope: a["scope"] as string,
    ...(typeof a["state"] === "string" ? { state: a["state"] } : {}),
  });
}

/** Who a client is, as the consent page and the token list name it */
export interface ClientView {
  client_id: string;
  /** What the client calls itself */
  name: string;
  /** CIMD: the host of its client_id, whose document Ergando fetched (verified); DCR: the host of its redirect URI */
  host: string;
  verified: boolean;
  /** Whether it may renew its access with a refresh token (its grant_types) */
  refresh: boolean;
}

/** A client registered by DCR */
export interface DcrClient {
  client_id: string;
  client_id_issued_at: number;
  name: string;
  redirect_uris: string[];
  grant_types: string[];
  /** The metadata as registered (what the registration answer repeats) */
  metadata: Record<string, unknown>;
}

/** A client registered up to 0.7.2, stored; clients registered since are not (their client_id says it all) */
interface ClientDoc {
  _id: string;
  client_id_issued_at: number;
  name: string;
  redirect_uris: string[];
  grant_types: string[];
  metadata: Record<string, unknown>;
  registered_via: "dcr";
  created_at: Date;
  /** Its first completed grant; from then on it stays */
  used_at?: Date;
  /** Until its first grant: when it goes (TTL) */
  expires_at?: Date;
}

/** What a consent request, and the code after it, are bound to */
export interface Authorization {
  client: ClientView;
  /** Exactly as the request named it */
  redirect_uri: string;
  /** PKCE, S256 */
  code_challenge: string;
  /** The MCP endpoint without a query: ?lang= never splits a grant */
  resource: string;
  scope: string;
  state?: string;
}

export interface PendingRequest extends Authorization {
  expires_at: string;
  wrong: number;
}

/** A consent request with a wrong start token or a decision: found by the hash of its form's value */
interface RequestDoc {
  _id: string;
  expires_at: Date;
  wrong: number;
  /** Decided (allowed or denied): it gives nothing more */
  taken?: true;
}

interface CodeDoc extends Authorization {
  _id: string;
  /** What the grant from it may do, as the person allowed it (0.8.6); absent: standard rights */
  token_scope?: TokenScope;
  created_at: Date;
  expires_at: Date;
  used_at?: Date;
  /** The grant its exchange produced: a second use ends it */
  grant_id?: string;
  /** A second use came */
  reused?: boolean;
}

interface GrantDoc {
  _id: string;
  name: string;
  client_id: string;
  client_host: string;
  client_verified: boolean;
  redirect_uri: string;
  resource: string;
  /** OAuth's scope string, as the token answers name it ("ergando", with offline_access) */
  scope: string;
  /** What the grant may do as a client token (0.8.6, tokens.list shows it as scope); absent: standard rights */
  token_scope?: TokenScope;
  refresh: boolean;
  created_at: string;
  /** When it ends without a renewal: the newest refresh token's end, or the access token's without refresh */
  expires_at: string;
  last_used_at?: string;
  last_used_via?: TokenDoor;
  revoked_at?: string;
  /** When it leaves the list (TTL): 30 days after it ended */
  purge_at: Date;
}

interface TokenDoc {
  /** The token's SHA-256 */
  _id: string;
  kind: "access" | "refresh";
  grant_id: string;
  client_id: string;
  resource: string;
  created_at: Date;
  expires_at: Date;
  /** refresh: the hash of the refresh token it replaced (the rotation chain) */
  parent?: string;
  /** refresh: replaced by a newer one; presenting it again ends the grant (after REUSE_WINDOW_MS) */
  rotated_at?: Date;
  /** access: the hash of the refresh token issued with it (a pair ends together) */
  pair?: string;
}

/** What the token endpoint hands out */
export interface Issued {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope: string;
  grant_id: string;
}

/** Why a code or a refresh token gives nothing; spent: a refresh token gave as many pairs in its window as it may */
export type GrantRefusal = "unknown" | "used" | "expired" | "revoked" | "client" | "spent";

function dcrOf(d: ClientDoc): DcrClient {
  return {
    client_id: d._id,
    client_id_issued_at: d.client_id_issued_at,
    name: d.name,
    redirect_uris: d.redirect_uris,
    grant_types: d.grant_types,
    metadata: d.metadata,
  };
}

function authOf(d: Authorization): Authorization {
  return {
    client: { client_id: d.client.client_id, name: d.client.name, host: d.client.host, verified: d.client.verified, refresh: d.client.refresh },
    redirect_uri: d.redirect_uri,
    code_challenge: d.code_challenge,
    resource: d.resource,
    scope: d.scope,
    ...(d.state !== undefined ? { state: d.state } : {}),
  };
}

function rowOf(g: GrantDoc): ApiTokenRow {
  return {
    id: g._id,
    kind: "oauth",
    name: g.name,
    prefix: ACCESS_PREFIX,
    scope: tokenScope(g.token_scope),
    created_at: g.created_at,
    last_used_at: g.last_used_at ?? null,
    last_used_via: g.last_used_via ?? null,
    revoked_at: g.revoked_at ?? null,
    client_host: g.client_host,
    client_verified: g.client_verified,
    expires_at: g.expires_at,
  };
}

export class OAuthStore implements GrantRows {
  private readonly touched = new Map<string, number>();
  /** The installation's signing key, read (or made) once */
  private keyLoad: Promise<Buffer> | null = null;

  constructor(
    private readonly db: Db,
    private readonly opts: {
      /** Tests: the clock */
      now?: () => number;
      /**
       * The tenant whose grants these are: its codes and tokens name it, so the one authorization server
       * of the installation finds them again
       */
      tenant?: string;
      /** The installation's signing key: a tenant's store reads the client_ids and requests it signed */
      signingKey?: () => Promise<Buffer>;
    } = {},
  ) {}

  /** The tenant these grants belong to */
  get tenant(): string {
    return this.opts.tenant ?? DEFAULT_TENANT;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private get clients(): Collection<ClientDoc> {
    return this.db.collection<ClientDoc>("oauth_clients");
  }

  private get requests(): Collection<RequestDoc> {
    return this.db.collection<RequestDoc>("oauth_requests");
  }

  private get codes(): Collection<CodeDoc> {
    return this.db.collection<CodeDoc>("oauth_codes");
  }

  private get grants(): Collection<GrantDoc> {
    return this.db.collection<GrantDoc>("oauth_grants");
  }

  private get tokens(): Collection<TokenDoc> {
    return this.db.collection<TokenDoc>("oauth_tokens");
  }

  async init(): Promise<void> {
    await Promise.all([
      this.clients.createIndexes([{ key: { expires_at: 1 }, expireAfterSeconds: 0 }]),
      this.requests.createIndexes([{ key: { expires_at: 1 }, expireAfterSeconds: 0 }]),
      this.codes.createIndexes([{ key: { expires_at: 1 }, expireAfterSeconds: CODE_KEEP_S }]),
      this.grants.createIndexes([{ key: { purge_at: 1 }, expireAfterSeconds: 0 }, { key: { created_at: 1 } }]),
      this.tokens.createIndexes([
        { key: { expires_at: 1 }, expireAfterSeconds: 0 },
        { key: { grant_id: 1 } },
        { key: { parent: 1 }, sparse: true },
        { key: { pair: 1 }, sparse: true },
      ]),
    ]);
    await this.signingKey();
  }

  signingKey(): Promise<Buffer> {
    if (this.opts.signingKey) return this.opts.signingKey();
    this.keyLoad ??= this.installationKey().catch((err: unknown) => {
      this.keyLoad = null;
      throw err;
    });
    return this.keyLoad;
  }

  /** The signing key: made once (random, 32 bytes), the same for every process on this database */
  private async installationKey(): Promise<Buffer> {
    const keys = this.db.collection<{ _id: string; key: string; created_at: Date }>("oauth_keys");
    try {
      await keys.updateOne({ _id: "signing" }, { $setOnInsert: { key: randomBytes(32).toString("base64"), created_at: new Date() } }, { upsert: true });
    } catch (err) {
      // Another process made it at the same moment
      if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
    }
    const doc = await keys.findOne({ _id: "signing" });
    if (!doc) throw new Error("oauth_keys: kein Schlüssel");
    return Buffer.from(doc.key, "base64");
  }

  /** The signature of a value of one kind: a client_id's payload cannot pass for a consent request's */
  private async sign(kind: "client" | "request", payload: string): Promise<string> {
    return createHmac("sha256", await this.signingKey()).update(`${kind}\n${payload}`).digest("base64url");
  }

  // ---------- Clients (DCR) ----------

  /**
   * Registers a client without storing it: its client_id carries its name, return addresses, whether it may renew,
   * when it was issued and a random part (every registration its own client_id, RFC 7591 §3.2.1), signed, so
   * registrations cannot fill anything up. Null when name and return addresses have more than
   * MAX_CLIENT_PAYLOAD bytes together.
   */
  async registerClient(c: { name: string; redirect_uris: string[]; grant_types: string[]; metadata: Record<string, unknown> }): Promise<DcrClient | null> {
    const size = c.redirect_uris.reduce((n, uri) => n + Buffer.byteLength(uri), Buffer.byteLength(c.name));
    const issuedAt = Math.floor(this.now() / 1000);
    const json = JSON.stringify({
      v: 1,
      n: c.name,
      r: c.redirect_uris,
      f: c.grant_types.includes("refresh_token") ? 1 : 0,
      t: issuedAt,
      k: randomBytes(12).toString("base64url"),
    });
    if (size > MAX_CLIENT_PAYLOAD || Buffer.byteLength(json) > MAX_CLIENT_JSON) return null;
    const payload = Buffer.from(json).toString("base64url");
    return {
      client_id: `dcr_${payload}.${await this.sign("client", payload)}`,
      client_id_issued_at: issuedAt,
      name: c.name,
      redirect_uris: c.redirect_uris,
      grant_types: c.grant_types,
      metadata: c.metadata,
    };
  }

  /** A registered client: one whose client_id carries its signed description, or one stored up to 0.7.2 */
  async getClient(clientId: string): Promise<DcrClient | null> {
    if (clientId.length > MAX_CLIENT_ID || !clientId.startsWith("dcr_")) return null;
    const signed = SIGNED.exec(clientId.slice(4));
    if (signed) {
      if (!sameSignature(await this.sign("client", signed[1]!), signed[2]!)) return null;
      const p = readJson(signed[1]!);
      if (!p || p["v"] !== 1 || typeof p["n"] !== "string" || !isStrings(p["r"]) || typeof p["t"] !== "number") return null;
      const grantTypes = p["f"] === 1 ? ["authorization_code", "refresh_token"] : ["authorization_code"];
      return { client_id: clientId, client_id_issued_at: p["t"], name: p["n"], redirect_uris: p["r"], grant_types: grantTypes, metadata: {} };
    }
    const doc = await this.clients.findOne({ _id: clientId });
    // The TTL monitor runs once a minute: what ran out counts as gone already
    if (!doc || (doc.expires_at && doc.expires_at.getTime() <= this.now())) return null;
    return dcrOf(doc);
  }

  // ---------- Consent requests ----------

  /**
   * A consent request: the value its page's form carries, signed, with an expiry and a random part, so that it is
   * unguessable and every page its own. Nothing is stored here.
   */
  async openRequest(a: Authorization): Promise<{ key: string; expires_at: string }> {
    const expires = this.now() + REQUEST_TTL_MS;
    const payload = Buffer.from(JSON.stringify({ v: 1, a: authOf(a), e: expires, k: randomBytes(16).toString("base64url") })).toString("base64url");
    return { key: `${payload}.${await this.sign("request", payload)}`, expires_at: iso(expires) };
  }

  /** The request a form's value carries when its signature holds and it has not run out; its record's id */
  private async readRequest(key: string): Promise<{ auth: Authorization; expires: number; id: string } | null> {
    if (key.length > MAX_REQUEST_KEY) return null;
    const signed = SIGNED.exec(key);
    if (!signed || !sameSignature(await this.sign("request", signed[1]!), signed[2]!)) return null;
    const p = readJson(signed[1]!);
    if (!p || p["v"] !== 1 || typeof p["e"] !== "number" || p["e"] <= this.now()) return null;
    const auth = authorizationOf(p["a"]);
    return auth ? { auth, expires: p["e"], id: sha256(key) } : null;
  }

  /** A request still open: not run out, not decided, fewer than five wrong start tokens */
  async peekRequest(key: string): Promise<PendingRequest | null> {
    const r = await this.readRequest(key);
    if (!r) return null;
    const doc = await this.requests.findOne({ _id: r.id });
    if (doc && (doc.taken || doc.wrong >= MAX_WRONG_TRIES)) return null;
    return { ...r.auth, expires_at: iso(r.expires), wrong: doc?.wrong ?? 0 };
  }

  /** A wrong start token: the tries left; the first one makes the request's record, with none left it is over */
  async wrongTry(key: string): Promise<number> {
    const r = await this.readRequest(key);
    if (!r) return 0;
    try {
      const doc = await this.requests.findOneAndUpdate(
        { _id: r.id, taken: { $exists: false } },
        { $inc: { wrong: 1 }, $setOnInsert: { expires_at: new Date(r.expires) } },
        { upsert: true, returnDocument: "after" },
      );
      return doc ? Math.max(0, MAX_WRONG_TRIES - doc.wrong) : 0;
    } catch (err) {
      // Decided meanwhile
      if (err instanceof MongoServerError && err.code === 11000) return 0;
      throw err;
    }
  }

  /** The request, once: whoever decides it first (allowed or denied); null when it is over */
  async takeRequest(key: string): Promise<Authorization | null> {
    const r = await this.readRequest(key);
    if (!r) return null;
    try {
      await this.requests.updateOne(
        { _id: r.id, taken: { $exists: false }, wrong: { $lt: MAX_WRONG_TRIES } },
        { $set: { taken: true }, $setOnInsert: { expires_at: new Date(r.expires), wrong: 0 } },
        { upsert: true },
      );
      return r.auth;
    } catch (err) {
      // Its record says decided, or five wrong tries
      if (err instanceof MongoServerError && err.code === 11000) return null;
      throw err;
    }
  }

  // ---------- Codes ----------

  /** A code for an allowed request, with the rights the person gave (standard unless the scope says full) */
  async issueCode(a: Authorization, scope?: TokenScope): Promise<string> {
    const code = secret("", this.tenant);
    const now = this.now();
    const { state: _state, ...bound } = authOf(a);
    await this.codes.insertOne({ _id: sha256(code), ...bound, token_scope: tokenScope(scope), created_at: new Date(now), expires_at: new Date(now + CODE_TTL_MS) });
    return code;
  }

  /**
   * Takes a code once (it is used from now on, whatever the checks after say). A second use ends the grant the
   * first one produced (RFC 6749 §4.1.2), also when it comes while that grant is being made.
   */
  async redeemCode(code: string): Promise<{ ok: true; id: string; auth: Authorization; scope: TokenScope } | { ok: false; why: GrantRefusal }> {
    const _id = sha256(code);
    const now = new Date(this.now());
    const taken = await this.codes.findOneAndUpdate({ _id, used_at: { $exists: false } }, { $set: { used_at: now } }, { returnDocument: "after" });
    if (taken) {
      if (taken.expires_at.getTime() <= now.getTime()) return { ok: false, why: "expired" };
      return { ok: true, id: _id, auth: authOf(taken), scope: tokenScope(taken.token_scope) };
    }
    const again = await this.codes.findOneAndUpdate({ _id }, { $set: { reused: true } }, { returnDocument: "after" });
    if (!again) return { ok: false, why: "unknown" };
    if (again.grant_id) await this.revokeGrant(again.grant_id);
    return { ok: false, why: "used" };
  }

  // ---------- Grants and their tokens ----------

  /**
   * The grant of a redeemed code, with its first access token (and refresh token, when the client may renew), and
   * the rights its code carries
   */
  async createGrant(codeId: string, a: Authorization, scope?: TokenScope): Promise<Issued | null> {
    const now = this.now();
    const id = uuidv7(now);
    const access = secret(ACCESS_PREFIX, this.tenant);
    const refresh = a.client.refresh ? secret(REFRESH_PREFIX, this.tenant) : undefined;
    const ends = refresh ? now + REFRESH_TTL_MS : now + ACCESS_TTL_S * 1000;
    await this.grants.insertOne({
      _id: id,
      // A client without a name is listed by its host
      name: a.client.name || a.client.host,
      client_id: a.client.client_id,
      client_host: a.client.host,
      client_verified: a.client.verified,
      redirect_uri: a.redirect_uri,
      resource: a.resource,
      scope: a.scope,
      token_scope: tokenScope(scope),
      refresh: Boolean(refresh),
      created_at: iso(now),
      expires_at: iso(ends),
      purge_at: new Date(ends + GRANT_KEEP_MS),
    });
    await this.tokens.insertMany([
      this.tokenDoc("access", access, id, a, now),
      ...(refresh ? [this.tokenDoc("refresh", refresh, id, a, now)] : []),
    ]);
    // The code names its grant now; a second use that came meanwhile ends it at once
    const code = await this.codes.findOneAndUpdate({ _id: codeId }, { $set: { grant_id: id } }, { returnDocument: "after" });
    if (!code || code.reused) {
      await this.revokeGrant(id);
      return null;
    }
    // A client stored up to 0.7.2 that completed a grant stays registered (one registered since stores nothing)
    await this.clients.updateOne({ _id: a.client.client_id }, { $set: { used_at: new Date(now) }, $unset: { expires_at: "" } });
    return { access_token: access, ...(refresh ? { refresh_token: refresh } : {}), expires_in: ACCESS_TTL_S, scope: a.scope, grant_id: id };
  }

  private tokenDoc(
    kind: "access" | "refresh",
    token: string,
    grantId: string,
    a: { client: { client_id: string }; resource: string },
    now: number,
    link: { parent?: string; pair?: string } = {},
  ): TokenDoc {
    return {
      _id: sha256(token),
      kind,
      grant_id: grantId,
      client_id: a.client.client_id,
      resource: a.resource,
      created_at: new Date(now),
      expires_at: new Date(now + (kind === "access" ? ACCESS_TTL_S * 1000 : REFRESH_TTL_MS)),
      ...(link.parent ? { parent: link.parent } : {}),
      ...(link.pair ? { pair: link.pair } : {}),
    };
  }

  /**
   * A refresh token for a new pair (RFC 6749 §6, rotated as OAuth 2.1 §4.3.1 asks of public clients). A refresh
   * token that was replaced already ends the whole grant: either it was stolen, or the thief was first. Within
   * REUSE_WINDOW_MS of its replacement, while none of the pairs it gave was used, it gives another pair instead:
   * the requests a client sends at once each refresh with the same token.
   */
  async refresh(token: string, clientId: string, resource: string): Promise<{ ok: true; issued: Issued } | { ok: false; why: GrantRefusal }> {
    if (!token.startsWith(REFRESH_PREFIX)) return { ok: false, why: "unknown" };
    const hash = sha256(token);
    const now = this.now();
    const doc = await this.tokens.findOne({ _id: hash, kind: "refresh" });
    // A grant for another address (ERGANDO_PUBLIC_URL changed) gives nothing here
    if (!doc || doc.resource !== resource) return { ok: false, why: "unknown" };
    if (doc.client_id !== clientId) return { ok: false, why: "client" };
    if (doc.rotated_at) return this.again(doc, now);
    if (doc.expires_at.getTime() <= now) return { ok: false, why: "expired" };
    const grant = await this.grants.findOne({ _id: doc.grant_id, revoked_at: { $exists: false } });
    if (!grant) return { ok: false, why: "revoked" };
    // Once: of two uses at the same moment one replaces it, and the other comes again just after it
    const claimed = await this.tokens.findOneAndUpdate({ _id: hash, rotated_at: { $exists: false } }, { $set: { rotated_at: new Date(now) } });
    if (!claimed) {
      const replaced = await this.tokens.findOne({ _id: hash, kind: "refresh" });
      return replaced?.rotated_at ? this.again(replaced, now) : { ok: false, why: "unknown" };
    }
    // The client goes on with this pair: the others its parent gave in the window end
    if (doc.parent) await this.endSiblings(doc.parent, hash);
    return this.issuePair(grant, doc, now);
  }

  /** A replaced refresh token once more: another pair within the window while none of its pairs was used, else the grant ends */
  private async again(doc: TokenDoc, now: number): Promise<{ ok: true; issued: Issued } | { ok: false; why: GrantRefusal }> {
    const inWindow = now - doc.rotated_at!.getTime() < REUSE_WINDOW_MS && doc.expires_at.getTime() > now;
    if (inWindow) {
      const pairs = await this.tokens.find({ parent: doc._id, kind: "refresh" }, { projection: { rotated_at: 1 } }).toArray();
      if (!pairs.some((p) => p.rotated_at)) {
        if (pairs.length >= MAX_PAIRS) return { ok: false, why: "spent" };
        const grant = await this.grants.findOne({ _id: doc.grant_id, revoked_at: { $exists: false } });
        if (!grant) return { ok: false, why: "revoked" };
        const issued = await this.issuePair(grant, doc, now);
        // One of its pairs was used meanwhile: then this was a reuse after all
        if (!issued.ok || !(await this.tokens.findOne({ parent: doc._id, kind: "refresh", rotated_at: { $exists: true } }, { projection: { _id: 1 } }))) return issued;
      }
    }
    await this.revokeGrant(doc.grant_id);
    return { ok: false, why: "used" };
  }

  /** A new pair from a refresh token (its parent); the grant is renewed for REFRESH_TTL_MS */
  private async issuePair(grant: GrantDoc, from: TokenDoc, now: number): Promise<{ ok: true; issued: Issued } | { ok: false; why: GrantRefusal }> {
    const access = secret(ACCESS_PREFIX, this.tenant);
    const next = secret(REFRESH_PREFIX, this.tenant);
    const bound = { client: { client_id: from.client_id }, resource: from.resource };
    await this.tokens.insertMany([
      this.tokenDoc("access", access, grant._id, bound, now, { pair: sha256(next) }),
      this.tokenDoc("refresh", next, grant._id, bound, now, { parent: from._id }),
    ]);
    const ends = now + REFRESH_TTL_MS;
    const renewed = await this.grants.findOneAndUpdate(
      { _id: grant._id, revoked_at: { $exists: false } },
      { $set: { expires_at: iso(ends), purge_at: new Date(ends + GRANT_KEEP_MS) } },
    );
    if (!renewed) {
      // Revoked meanwhile: what was just made goes with it
      await this.tokens.deleteMany({ grant_id: grant._id });
      return { ok: false, why: "revoked" };
    }
    return { ok: true, issued: { access_token: access, refresh_token: next, expires_in: ACCESS_TTL_S, scope: grant.scope, grant_id: grant._id } };
  }

  /** The pairs a refresh token gave besides the one now used end, each refresh token with its access token */
  private async endSiblings(parent: string, used: string): Promise<void> {
    const siblings = (await this.tokens.find({ parent, kind: "refresh", _id: { $ne: used } }, { projection: { _id: 1 } }).toArray()).map((d) => d._id);
    if (siblings.length === 0) return;
    await this.tokens.deleteMany({ $or: [{ _id: { $in: siblings } }, { pair: { $in: siblings }, kind: "access" }] });
  }

  /**
   * Whether an access token is valid for this resource (its audience), and for whom: the grant, as a client, with
   * the rights the grant has (read from the grant on every call: a renewal carries them, revoking ends them).
   * Notes the use at most once a minute per grant.
   */
  async verifyAccess(token: string, resource: string, via: TokenDoor = "mcp"): Promise<{ id: string; name: string; scope: TokenScope } | null> {
    if (!token.startsWith(ACCESS_PREFIX)) return null;
    const now = this.now();
    const doc = await this.tokens.findOne({ _id: sha256(token), kind: "access" });
    if (!doc || doc.expires_at.getTime() <= now || doc.resource !== resource) return null;
    const grant = await this.grants.findOne({ _id: doc.grant_id, revoked_at: { $exists: false } });
    if (!grant) return null;
    if ((this.touched.get(grant._id) ?? 0) + TOUCH_EVERY_MS < now) {
      this.touched.set(grant._id, now);
      await this.grants.updateOne({ _id: grant._id }, { $set: { last_used_at: iso(now), last_used_via: via } });
    }
    return { id: grant._id, name: grant.name, scope: tokenScope(grant.token_scope) };
  }

  /**
   * RFC 7009: ends the token presented, a refresh token with its whole grant. Only for the client it was issued
   * to, when the request names one; anything else changes nothing and says nothing. Answers the grant a refresh
   * token ended, for the log.
   */
  async revokeValue(token: string, clientId?: string): Promise<ApiTokenRow | null> {
    const doc = await this.tokens.findOne({ _id: sha256(token) });
    if (!doc || (clientId !== undefined && doc.client_id !== clientId)) return null;
    if (doc.kind === "access") {
      await this.tokens.deleteOne({ _id: doc._id });
      return null;
    }
    return (await this.revokeGrant(doc.grant_id)) ? this.getGrant(doc.grant_id) : null;
  }

  // ---------- The grants in the token list (GrantRows) ----------

  async listGrants(): Promise<ApiTokenRow[]> {
    return (await this.grants.find({}).sort({ created_at: 1 }).toArray()).map(rowOf);
  }

  async getGrant(id: string): Promise<ApiTokenRow | null> {
    const doc = await this.grants.findOne({ _id: id });
    return doc ? rowOf(doc) : null;
  }

  /** Ends a grant with all its tokens; false if there was none or it had ended already */
  async revokeGrant(id: string): Promise<boolean> {
    const now = this.now();
    const res = await this.grants.updateOne({ _id: id, revoked_at: { $exists: false } }, { $set: { revoked_at: iso(now), purge_at: new Date(now + GRANT_KEEP_MS) } });
    await this.tokens.deleteMany({ grant_id: id });
    return res.modifiedCount === 1;
  }
}
