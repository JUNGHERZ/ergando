// The vault entries of kind mcp_oauth: what Ergando keeps of
// a login at an external MCP server. They live in the vault's collection
// `credentials` like every entry, so archiving the entry or its vault deletes
// the tokens, and vaults.list counts them; but only Ergando writes them: the
// login's callback, a refresh, a failed refresh. The value is a JSON document,
// sealed under ERGANDO_MASTER_KEY and bound to the entry like every value:
// the registered client (with a secret, if the authorization server gave one)
// and the tokens. Beside it, in the clear and never secret: the server it
// belongs to, its state, the issuer, the scope, when the access token runs
// out, how the client was registered, and the revision and lease that keep
// two refreshes from crossing.

import type { Collection, Db } from "mongodb";
import { WrongMasterKey, type SecretBox, type Sealed } from "../core/secret-box.js";
import { VaultError } from "../core/vault.js";

export type OAuthState = "needs_login" | "ok" | "refresh_failed";
export type Registration = "cimd" | "dcr" | "manual";
export type ClientAuthMethod = "none" | "client_secret_basic" | "client_secret_post";

/** A client of Ergando's at an authorization server: registered by DCR, a CIMD address, or set by hand on the server */
export interface OAuthClient {
  client_id: string;
  client_secret?: string;
  /** Epoch seconds; 0 or absent: does not run out */
  client_secret_expires_at?: number;
  auth_method: ClientAuthMethod;
  registration: Registration;
  /** The authorization server it is registered at, and the redirect it was registered with */
  issuer: string;
  redirect_uri: string;
}

export interface OAuthTokens {
  access_token: string;
  refresh_token?: string;
  token_type: string;
  /** Epoch milliseconds; absent: the authorization server did not say */
  expires_at?: number;
  /** Epoch milliseconds, when it came (from 0.8.3 on): its life decides when it is renewed */
  issued_at?: number;
  scope?: string;
}

/** The sealed value of an mcp_oauth entry */
export interface OAuthValue {
  v: 1;
  /** Only a client registered by DCR: a CIMD client and one set by hand are known without it */
  client?: OAuthClient;
  tokens?: OAuthTokens;
  /** Where the tokens are renewed, and with which client method (the login's choice) */
  token_endpoint?: string;
  auth_method?: ClientAuthMethod;
  client_id?: string;
}

/** The clear part of an mcp_oauth entry; no secret */
export interface OAuthMeta {
  server: string;
  state: OAuthState;
  /** Counts every write of the value: a refresh writes only over the revision it read */
  rev: number;
  issuer?: string;
  resource?: string;
  scope?: string;
  expires_at?: Date;
  registration?: Registration;
  logged_in_at?: Date;
  refreshed_at?: Date;
  /** Why the last refresh failed, in German, without a token */
  error?: string;
  /** A refresh at work: who, and until when the others wait */
  lease?: { owner: string; until: Date };
}

interface EntryDoc {
  _id: string;
  vault: string;
  name: string;
  type: string;
  sealed?: Sealed;
  description?: string;
  created_at: Date;
  set_at?: Date;
  set_by?: string;
  archived_at?: Date;
  archived_by?: string;
  oauth?: OAuthMeta;
}

export interface EntryRef {
  vault: string;
  name: string;
}

/** An entry as read: its clear part, its value (empty when there is none), and whether the value was sealed under another master key */
export interface OAuthEntry {
  meta: OAuthMeta;
  value: OAuthValue;
  wrongKey: boolean;
}

const idOf = (ref: EntryRef): string => `${ref.vault}/${ref.name}`;

/** `${vault:<vault>/<entry>}` as vault and entry; null for anything else */
export function entryRefOf(ref: string): EntryRef | null {
  const m = /^\$\{vault:([a-z0-9]+(?:-[a-z0-9]+)*)\/([a-z0-9]+(?:-[a-z0-9]+)*)\}$/.exec(ref);
  return m ? { vault: m[1]!, name: m[2]! } : null;
}

export class OAuthEntries {
  constructor(
    private readonly db: Db,
    private readonly box: SecretBox | null,
  ) {}

  private get col(): Collection<EntryDoc> {
    return this.db.collection<EntryDoc>("credentials");
  }

  /**
   * Makes sure the entry exists as this server's mcp_oauth entry: a new one
   * (or one archived before) starts without a value, waiting for a login. One
   * of another kind, or another server's, is refused; the vault must exist
   * and not be archived.
   */
  async ensure(ref: EntryRef, server: string, by: string): Promise<void> {
    const vault = await this.db.collection<{ _id: string; archived_at?: Date }>("vaults").findOne({ _id: ref.vault });
    if (!vault) throw new VaultError("unknown_vault", `Den Tresor ${ref.vault} gibt es nicht`, { vault: ref.vault });
    if (vault.archived_at) throw new VaultError("vault_archived", `Der Tresor ${ref.vault} ist archiviert`, { vault: ref.vault });
    const id = idOf(ref);
    const existing = await this.col.findOne({ _id: id }, { projection: { type: 1, oauth: 1, archived_at: 1 } });
    if (existing && !existing.archived_at) {
      if (existing.type !== "mcp_oauth") throw new VaultError("exists", `${id} ist ein Eintrag der Art ${existing.type}`, { vault: ref.vault, ref: id, type: existing.type });
      if (existing.oauth?.server && existing.oauth.server !== server) {
        throw new VaultError("exists", `${id} gehört zum MCP-Server ${existing.oauth.server}`, { vault: ref.vault, ref: id, server: existing.oauth.server });
      }
      if (!existing.oauth?.server) await this.col.updateOne({ _id: id }, { $set: { "oauth.server": server } });
      return;
    }
    const now = new Date();
    await this.col.updateOne(
      { _id: id },
      {
        $set: { vault: ref.vault, name: ref.name, type: "mcp_oauth", oauth: { server, state: "needs_login", rev: (existing?.oauth?.rev ?? 0) + 1 }, set_by: by },
        $unset: { sealed: "", archived_at: "", archived_by: "", set_at: "", secret_name: "", allowed_hosts: "", injection_location: "" },
        $setOnInsert: { created_at: now },
      },
      { upsert: true },
    );
  }

  /** The entry, its value opened; refuses an unknown, archived or other entry */
  async read(ref: EntryRef): Promise<OAuthEntry> {
    const id = idOf(ref);
    const doc = await this.col.findOne({ _id: id });
    if (!doc) throw new VaultError("unknown_credential", `Im Tresor ${ref.vault} gibt es keinen Eintrag ${ref.name}`, { ref: id, vault: ref.vault, name: ref.name });
    if (doc.archived_at) throw new VaultError("credential_archived", `Der Eintrag ${id} ist archiviert, sein Wert gelöscht`, { ref: id });
    if (doc.type !== "mcp_oauth") throw new VaultError("exists", `${id} ist ein Eintrag der Art ${doc.type}`, { ref: id, type: doc.type });
    const meta: OAuthMeta = doc.oauth ?? { server: "", state: "needs_login", rev: 0 };
    if (!doc.sealed) return { meta, value: { v: 1 }, wrongKey: false };
    if (!this.box) throw new VaultError("no_master_key", `ERGANDO_MASTER_KEY fehlt: ${id} lässt sich nicht öffnen`, { ref: id });
    try {
      const value = JSON.parse(this.box.open(doc.sealed, `credential:${id}`)) as OAuthValue;
      return { meta, value: value && value.v === 1 ? value : { v: 1 }, wrongKey: false };
    } catch (err) {
      if (err instanceof WrongMasterKey) return { meta, value: { v: 1 }, wrongKey: true };
      throw new VaultError("unreadable", `Der Wert von ${id} lässt sich nicht öffnen`, { ref: id });
    }
  }

  /**
   * Writes the value and the clear part. With `rev`, only over that revision
   * (a refresh); with `lease`, only while this owner holds the lease, which
   * the write gives back. False when the entry changed meanwhile, is gone or
   * archived.
   */
  async write(
    ref: EntryRef,
    value: OAuthValue,
    meta: Partial<Omit<OAuthMeta, "rev" | "lease" | "server">>,
    opts: { by: string; rev?: number; lease?: string; unset?: Array<keyof OAuthMeta> },
  ): Promise<boolean> {
    if (!this.box) throw new VaultError("no_master_key", "Ohne ERGANDO_MASTER_KEY gibt es keinen Tresor: der Schlüssel versiegelt die Werte");
    const id = idOf(ref);
    const sealed = this.box.seal(JSON.stringify(value), `credential:${id}`);
    const set: Record<string, unknown> = { sealed, set_at: new Date(), set_by: opts.by };
    for (const [k, v] of Object.entries(meta)) if (v !== undefined) set[`oauth.${k}`] = v;
    // A refresh gives its lease back with its write; any other write leaves another's lease alone
    const unset: Record<string, ""> = opts.lease !== undefined ? { "oauth.lease": "" } : {};
    for (const k of opts.unset ?? []) unset[`oauth.${k}`] = "";
    const res = await this.col.updateOne(
      {
        _id: id,
        type: "mcp_oauth",
        archived_at: { $exists: false },
        ...(opts.rev !== undefined ? { "oauth.rev": opts.rev } : {}),
        ...(opts.lease !== undefined ? { "oauth.lease.owner": opts.lease } : {}),
      },
      { $set: set, ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}), $inc: { "oauth.rev": 1 } },
    );
    return res.matchedCount === 1;
  }

  /** Only the clear part (a failed refresh says so), while this owner holds the lease or none is held */
  async mark(ref: EntryRef, meta: Partial<Omit<OAuthMeta, "rev" | "lease" | "server">>, lease?: string): Promise<void> {
    const set: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(meta)) if (v !== undefined) set[`oauth.${k}`] = v;
    await this.col.updateOne(
      { _id: idOf(ref), type: "mcp_oauth", archived_at: { $exists: false }, ...(lease !== undefined ? { "oauth.lease.owner": lease } : {}) },
      { $set: set, ...(lease !== undefined ? { $unset: { "oauth.lease": "" } } : {}) },
    );
  }

  /** Takes the lease for a refresh: when none is held, the held one ran out, or it is this owner's already */
  async lease(ref: EntryRef, owner: string, ms: number, now = Date.now()): Promise<boolean> {
    const res = await this.col.updateOne(
      {
        _id: idOf(ref),
        type: "mcp_oauth",
        archived_at: { $exists: false },
        $or: [{ "oauth.lease": { $exists: false } }, { "oauth.lease.until": { $lte: new Date(now) } }, { "oauth.lease.owner": owner }],
      },
      { $set: { "oauth.lease": { owner, until: new Date(now + ms) } } },
    );
    return res.matchedCount === 1;
  }

  async release(ref: EntryRef, owner: string): Promise<void> {
    await this.col.updateOne({ _id: idOf(ref), "oauth.lease.owner": owner }, { $unset: { "oauth.lease": "" } });
  }

  /** The clear part alone, for the lists; null when the entry is not there */
  async meta(ref: EntryRef): Promise<{ meta: OAuthMeta; set: boolean; wrongKey: boolean; archived: boolean; type: string } | null> {
    const doc = await this.col.findOne({ _id: idOf(ref) }, { projection: { "sealed.data": 0, "sealed.iv": 0, "sealed.tag": 0 } });
    if (!doc) return null;
    return {
      meta: doc.oauth ?? { server: "", state: "needs_login", rev: 0 },
      set: Boolean(doc.sealed),
      wrongKey: Boolean(doc.sealed && this.box && doc.sealed.key !== this.box.keyId),
      archived: Boolean(doc.archived_at),
      type: doc.type,
    };
  }

  /** Archives the entry (a server deleted): the value goes, the entry stays for the audit */
  async archive(ref: EntryRef, by: string): Promise<void> {
    await this.col.updateOne(
      { _id: idOf(ref), type: "mcp_oauth", archived_at: { $exists: false } },
      { $set: { archived_at: new Date(), archived_by: by }, $unset: { sealed: "", "oauth.lease": "" } },
    );
  }
}
