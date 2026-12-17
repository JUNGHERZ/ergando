// API tokens per client: Claude Code, n8n or another agent each get their own
// token. Only its SHA-256 hash is stored; the token itself is shown once, when
// it is created, and each one can be revoked on its own. API_TOKEN from the
// environment stays the start token with which the first tokens are created.
//
// Collection `api_tokens` on the store's connection: { _id, name, hash, prefix,
// scope?, created_at, last_used_at?, revoked_at? }, unique over the hash. The
// scope (0.8.6, src/core/token-scope.ts) is fixed when the token is made; a
// token without one has standard rights.
//
// The grants of OAuth (clients connected through Ergando's sign-in page, such
// as claude.ai) are client tokens too: they live in a collection of their own
// (src/core/oauth-store.ts), and the list, a lookup and revoking here take
// them in, with the kind "oauth".

import { createHash, randomBytes } from "node:crypto";
import { DEFAULT_TENANT, withTenant } from "./tenant.js";
import type { Collection, Db } from "mongodb";
import { uuidv7 } from "./ids.js";
import { tokenScope, type TokenScope } from "./token-scope.js";

export interface ApiTokenRow {
  id: string;
  /** A token made with tokens.create, or the grant of a client connected with OAuth */
  kind: "token" | "oauth";
  /** Who uses it, e.g. "claude-code" */
  name: string;
  /** The first characters, so that a person can tell tokens apart */
  prefix: string;
  /** What it may do (0.8.6): standard or full rights; fixed when it was made or allowed */
  scope: TokenScope;
  created_at: string;
  last_used_at: string | null;
  /** Through which door it was last used: rest, mcp or ui */
  last_used_via: TokenDoor | null;
  revoked_at: string | null;
  /**
   * OAuth: the host the client is known by. With a metadata document (CIMD) the host of its client_id, from where
   * Ergando fetched the document (client_verified); with a registration (DCR) the host its codes went to.
   */
  client_host?: string;
  client_verified?: boolean;
  /** OAuth: when the grant ends unless the client renews it */
  expires_at?: string;
}

/** The doors a token comes through */
export type TokenDoor = "rest" | "mcp" | "ui";

/** The OAuth grants, as the token list shows and revokes them (src/core/oauth-store.ts) */
export interface GrantRows {
  listGrants(): Promise<ApiTokenRow[]>;
  getGrant(id: string): Promise<ApiTokenRow | null>;
  revokeGrant(id: string): Promise<boolean>;
}

interface TokenDoc {
  _id: string;
  name: string;
  hash: string;
  prefix: string;
  /** Since 0.8.6; absent: standard rights */
  scope?: TokenScope;
  created_at: string;
  last_used_at?: string;
  last_used_via?: TokenDoor;
  revoked_at?: string;
}

/** Recognisable for secret scanners; 32 random bytes after the prefix. */
const TOKEN_PREFIX = "erg_";
/** Writes of last_used_at at most this often per token */
const TOUCH_EVERY_MS = 60_000;

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function toRow(d: TokenDoc): ApiTokenRow {
  return {
    id: d._id,
    kind: "token",
    name: d.name,
    prefix: d.prefix,
    scope: tokenScope(d.scope),
    created_at: d.created_at,
    last_used_at: d.last_used_at ?? null,
    last_used_via: d.last_used_via ?? null,
    revoked_at: d.revoked_at ?? null,
  };
}

export class TokenStore {
  private readonly touched = new Map<string, number>();
  /** The OAuth grants, listed and revoked with the tokens */
  private grants: GrantRows | null = null;

  constructor(
    private readonly db: Db,
    /** Tests only: the clock of the once-a-minute note */
    private readonly now: () => number = Date.now,
    /** The tenant whose tokens these are: a token of another tenant than the default one names it */
    private readonly tenant: string = DEFAULT_TENANT,
  ) {}

  private get col(): Collection<TokenDoc> {
    return this.db.collection<TokenDoc>("api_tokens");
  }

  /** Takes the OAuth grants into the list, the lookup and revoking */
  useGrants(grants: GrantRows): void {
    this.grants = grants;
  }

  async init(): Promise<void> {
    await this.col.createIndexes([{ key: { hash: 1 }, unique: true }]);
  }

  /** A new token, with standard rights unless the scope says full; the plain value is in the answer only. */
  async create(name: string, scope?: TokenScope): Promise<{ token: string; row: ApiTokenRow }> {
    const token = `${TOKEN_PREFIX}${withTenant(this.tenant, randomBytes(32).toString("base64url"))}`;
    const doc: TokenDoc = {
      _id: uuidv7(),
      name,
      hash: hashToken(token),
      prefix: token.slice(0, TOKEN_PREFIX.length + (this.tenant === DEFAULT_TENANT ? 0 : this.tenant.length + 1) + 6),
      scope: tokenScope(scope),
      created_at: new Date().toISOString(),
    };
    await this.col.insertOne(doc);
    return { token, row: toRow(doc) };
  }

  /** The tokens and the OAuth grants, oldest first */
  async list(): Promise<ApiTokenRow[]> {
    const tokens = (await this.col.find({}).sort({ created_at: 1 }).toArray()).map(toRow);
    if (!this.grants) return tokens;
    return [...tokens, ...(await this.grants.listGrants())].sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  async get(id: string): Promise<ApiTokenRow | null> {
    const doc = await this.col.findOne({ _id: id });
    if (doc) return toRow(doc);
    return this.grants ? this.grants.getGrant(id) : null;
  }

  /** False if there was no such token or grant or it was revoked already. A grant ends with its access and refresh tokens. */
  async revoke(id: string): Promise<boolean> {
    const res = await this.col.updateOne({ _id: id, revoked_at: { $exists: false } }, { $set: { revoked_at: new Date().toISOString() } });
    if (res.modifiedCount === 1) return true;
    return this.grants ? this.grants.revokeGrant(id) : false;
  }

  /**
   * Whether a presented token is valid: looked up by its hash, never compared
   * in plain text. Notes the use at most once a minute per token, with the door
   * it came through then: a token used through two doors in turn does not
   * write on every call.
   */
  async verify(token: string, via?: TokenDoor): Promise<ApiTokenRow | null> {
    // OAuth's access and refresh tokens (erg_oat_, erg_ort_) are no API tokens: they count only where oauth-store.ts checks them
    if (!token.startsWith(TOKEN_PREFIX) || token.startsWith("erg_oat_") || token.startsWith("erg_ort_")) return null;
    const doc = await this.col.findOne({ hash: hashToken(token), revoked_at: { $exists: false } });
    if (!doc) return null;
    const now = this.now();
    if ((this.touched.get(doc._id) ?? 0) + TOUCH_EVERY_MS < now) {
      this.touched.set(doc._id, now);
      await this.col.updateOne({ _id: doc._id }, { $set: { last_used_at: new Date(now).toISOString(), ...(via ? { last_used_via: via } : {}) } });
    }
    return toRow(doc);
  }
}
