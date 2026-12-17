// The vault: secrets that sources and providers name as
// ${vault:<vault>/<entry>} instead of a variable in the .env. A value is sealed
// with AES-256-GCM under ERGANDO_MASTER_KEY (src/core/secret-box.ts), bound to
// its entry, and never leaves the core: no operation gives it back, no log or
// event carries it, and it is opened only where a source or a provider is
// built. Archiving an entry deletes its value and keeps the entry for the
// audit; archiving a vault does so for each of its entries.
//
// Names follow the registry's pattern (no slash, so no two entries share an
// id), values hold no control characters and a fixed key only visible ASCII,
// setting and archiving a vault are transactions that cannot cross, an
// archived vault gives nothing out, and while values sealed under another
// master key are stored a value is set only with `rekey`.
//
// The kind environment_variable: its value never reaches a source or
// a provider. A sandbox with the network allowlist of an agent that binds the
// vault gets a placeholder in the variable `secret_name`, and the egress proxy
// puts the value in, only on requests to the entry's `allowed_hosts`, only in
// the places `injection_location` allows (src/egress/).

import type { ClientSession, Collection, Db } from "mongodb";
import { NAME_MAX, NAME_RE } from "../registry/names.js";
import { isHostPattern, normalizeHost } from "../egress/hosts.js";
import { newPlaceholder, secretNameProblem } from "../egress/names.js";
import { WrongMasterKey, type SecretBox, type Sealed } from "./secret-box.js";
import type { EgressUnavailableCode } from "./run-log.js";
import type { OAuthMeta } from "../mcp-client/oauth-entry.js";
import { DEFAULT_GROUP, groupOfDoc } from "./groups.js";

/** The kinds of entries; the last two belong to the egress proxy and the MCP client */
export const CREDENTIAL_TYPES = ["static_bearer", "secret", "environment_variable", "mcp_oauth"] as const;
export type CredentialType = (typeof CREDENTIAL_TYPES)[number];
/**
 * What sources and providers can use: a fixed key (a model provider) and a
 * password (IMAP, SMTP). An mcp_oauth entry is Ergando's own: its login writes
 * it, and only the MCP client opens it (src/mcp-client/oauth-entry.ts).
 */
export const USABLE_TYPES: ReadonlySet<CredentialType> = new Set(["static_bearer", "secret"]);
/** What credentials.set takes: environment_variable too, though only the egress proxy ever opens it */
export const SETTABLE_TYPES: ReadonlySet<CredentialType> = new Set(["static_bearer", "secret", "environment_variable"]);
/** The most hosts an environment_variable entry names */
export const ENV_HOSTS_MAX = 20;
/** The longest value one entry holds */
export const CREDENTIAL_MAX_BYTES = 64 * 1024;

/**
 * C0 control characters and DEL: no value holds them. A key with a line break
 * makes the HTTP client throw an error that carries the whole key, and that text
 * would go into answers, the run log and the database.
 */
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
/** A fixed key goes into an HTTP header as it is: visible ASCII only, no whitespace at all */
const BEARER_RE = /^[\x21-\x7e]+$/;

/** Whether a value holds a control character (C0 or DEL) */
export function hasControlChars(value: string): boolean {
  return CONTROL_RE.test(value);
}

/**
 * The shortest value of an environment_variable entry: the egress proxy
 * swaps the value back for its placeholder in what a sandbox reads, so a
 * short one would also replace ordinary text in answers
 */
export const ENV_VALUE_MIN = 8;

/** Whether a value can be a fixed key in an HTTP header: visible ASCII characters only */
export function isBearerValue(value: string): boolean {
  return BEARER_RE.test(value);
}

/** Vault and entry names as other names: lowercase letters, digits and single hyphens, never a slash */
export function isVaultName(name: string): boolean {
  return name.length <= NAME_MAX && NAME_RE.test(name);
}

export type VaultErrorCode =
  | "no_master_key"
  | "wrong_master_key"
  | "unknown_vault"
  | "vault_archived"
  | "unknown_credential"
  | "credential_archived"
  | "no_value"
  | "type_later"
  | "too_large"
  | "exists"
  | "bad_name"
  | "bad_value"
  | "rekey_needed"
  | "unreadable"
  /** An environment_variable entry asked of a source or a provider: it reaches only the egress proxy */
  | "proxy_only"
  /** A field of an environment_variable entry is missing or breaks a rule (params: field, rule) */
  | "bad_env"
  /** secret_name, allowed_hosts or injection_location for another kind */
  | "env_only"
  /** An mcp_oauth entry: only Ergando's login writes it, only the MCP client opens it */
  | "oauth_only"
  /**
   * A vault of another group than the thing that names it or the one it is made for: a vault in the trash
   * comes back in its own group only, and a thing of a group resolves only vaults of that group (params: vault, group)
   */
  | "other_group";

/** What went wrong with the vault, said so that a human can fix it; never with a value */
export class VaultError extends Error {
  constructor(
    readonly code: VaultErrorCode,
    message: string,
    /** What the message names (vault, entry, kind), for a translated answer */
    readonly params: Record<string, string> = {},
    /** rekey_needed: the other master keys that sealed values */
    readonly foreignKeys: ForeignKey[] = [],
  ) {
    super(message);
    this.name = "VaultError";
  }
}

/** Where the egress proxy puts an environment_variable's value in: header values, the body, or both */
export interface InjectionLocation {
  header: boolean;
  body: boolean;
}

/** An mcp_oauth entry is neither set nor opened through the vault's own ways */
function oauthOnly(ref: string): VaultError {
  return new VaultError("oauth_only", `${ref} ist von der Art mcp_oauth: Ergando schreibt den Eintrag bei der Anmeldung am MCP-Server (mcp_servers.login), und nur der MCP-Client öffnet ihn`, { ref });
}

/** The clear part of an mcp_oauth entry as a row: its state, wrong_key where another master key sealed the tokens */
function oauthRow(d: { sealed?: Pick<Sealed, "key">; oauth?: OAuthMeta }, box: SecretBox | null): CredentialOAuthRow {
  const m = d.oauth;
  const state: CredentialOAuthRow["state"] = d.sealed && box && d.sealed.key !== box.keyId ? "wrong_key" : !d.sealed || !m || m.state === "needs_login" ? "needs_login" : m.state;
  return {
    server: m?.server ?? "",
    state,
    ...(m?.issuer ? { issuer: m.issuer } : {}),
    ...(m?.scope ? { scope: m.scope } : {}),
    ...(m?.expires_at ? { expires_at: new Date(m.expires_at).toISOString() } : {}),
    ...(m?.registration ? { registration: m.registration } : {}),
    ...(m?.logged_in_at ? { logged_in_at: new Date(m.logged_in_at).toISOString() } : {}),
    ...(m?.refreshed_at ? { refreshed_at: new Date(m.refreshed_at).toISOString() } : {}),
    ...(m?.error ? { error: m.error } : {}),
  };
}

/** A kind of entry that cannot be set through the vault's own ways (each kind that exists has its own answer; this one guards a new kind) */
function typeLater(type: CredentialType): VaultError {
  return new VaultError("type_later", `Einträge der Art ${type} lassen sich hier nicht setzen`, { type });
}

interface VaultDoc {
  _id: string;
  description?: string;
  /** Its group in the tenant (src/core/groups.ts); absent: "default" */
  group?: string;
  created_at: Date;
  created_by: string;
  archived_at?: Date;
  archived_by?: string;
  /**
   * Counts the writes into the vault: setting a value and archiving the vault
   * both write this document in their transaction, so the two conflict and
   * never cross (a value set while the vault was archived stayed live before)
   */
  rev?: number;
}

interface CredentialDoc {
  /** `<vault>/<name>` */
  _id: string;
  vault: string;
  name: string;
  type: CredentialType;
  description?: string;
  /** The value, sealed; gone once the entry is archived */
  sealed?: Sealed;
  created_at: Date;
  set_at?: Date;
  set_by?: string;
  archived_at?: Date;
  archived_by?: string;
  /** environment_variable: the variable in the sandbox, the hosts the value may go to, where it goes */
  secret_name?: string;
  allowed_hosts?: string[];
  injection_location?: InjectionLocation;
  /** Made when the entry first became an environment_variable, kept with every new value; no secret */
  placeholder?: string;
  /** mcp_oauth: the login's clear part, never a token (src/mcp-client/oauth-entry.ts) */
  oauth?: OAuthMeta;
}

/** An mcp_oauth entry's login as the lists show it: the server, its state and when it runs out; never a token */
export interface CredentialOAuthRow {
  server: string;
  /** ok, needs_login, refresh_failed, or wrong_key: the tokens were sealed with another master key */
  state: "ok" | "needs_login" | "refresh_failed" | "wrong_key";
  issuer?: string;
  scope?: string;
  expires_at?: string;
  registration?: "cimd" | "dcr" | "manual";
  logged_in_at?: string;
  refreshed_at?: string;
  error?: string;
}

export interface VaultRow {
  name: string;
  description?: string;
  /** Its group in the tenant */
  group: string;
  created_at: string;
  created_by: string;
  archived_at?: string;
  archived_by?: string;
  /** Entries not archived, and how many of them have a value */
  entries: number;
  set: number;
}

export interface CredentialRow {
  vault: string;
  name: string;
  ref: string;
  type: CredentialType;
  description?: string;
  /** Whether a value is there: never the value */
  set: boolean;
  /** The value was sealed with another master key than the configured one: set it again */
  wrong_key?: true;
  created_at: string;
  set_at?: string;
  set_by?: string;
  archived_at?: string;
  archived_by?: string;
  /** environment_variable: the variable, its placeholder in the sandbox, the hosts and places the proxy puts the value in */
  secret_name?: string;
  placeholder?: string;
  allowed_hosts?: string[];
  injection_location?: InjectionLocation;
  /** mcp_oauth: the server it signs in at, the login's state, issuer, scope and expiry; never a token */
  oauth?: CredentialOAuthRow;
}

/** An environment_variable entry as a sandbox and the egress proxy use it; the value only for the proxy */
export interface EnvEntry {
  vault: string;
  name: string;
  secret_name: string;
  placeholder: string;
  allowed_hosts: string[];
  injection_location: InjectionLocation;
  /** Whether a value is set; the proxy opens it, nothing else does */
  set: boolean;
}

/** A master key other than the configured one, by its fingerprint, and how many values it sealed */
export interface ForeignKey {
  key: string;
  entries: number;
}

/** How the master key fits the vault: none needed yet, set and right, missing, or another than the one that sealed */
export interface KeyState {
  state: "ok" | "unused" | "missing" | "wrong";
  /** Whether ERGANDO_MASTER_KEY is set at all: without it, no value can be set */
  configured: boolean;
  /** The fingerprint the values were sealed with, when it differs (the one that sealed the most) */
  sealed_with?: string;
  /** Every key other than the configured one that sealed values, most values first (state missing or wrong) */
  foreign_keys?: ForeignKey[];
}

const iso = (d: Date | undefined): string | undefined => (d ? d.toISOString() : undefined);

/**
 * Refuses what is not a name. A slash would make `a` + `b/c` and `a/b` + `c` one id
 * and one binding, so one entry would take over the other's place.
 */
function checkName(field: "vault" | "name", name: string): void {
  if (!isVaultName(name)) {
    throw new VaultError("bad_name", `Namen von Tresoren und Einträgen bestehen aus Kleinbuchstaben, Ziffern und einzelnen Bindestrichen (höchstens ${NAME_MAX} Zeichen)`, { field });
  }
}

export class VaultStore {
  constructor(
    private readonly db: Db,
    private readonly box: SecretBox | null,
  ) {}

  private get vaults(): Collection<VaultDoc> {
    return this.db.collection<VaultDoc>("vaults");
  }

  private get credentials(): Collection<CredentialDoc> {
    return this.db.collection<CredentialDoc>("credentials");
  }

  async init(): Promise<void> {
    await this.credentials.createIndex({ vault: 1, name: 1 }, { unique: true });
  }

  /** One transaction; the driver repeats it when it conflicts with another one */
  private async tx<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
    const session = this.db.client.startSession();
    try {
      return await session.withTransaction(fn, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
    } finally {
      await session.endSession();
    }
  }

  /** The keys other than the configured one that sealed values, most values first */
  private async foreignKeys(): Promise<{ sealed: boolean; foreign: ForeignKey[] }> {
    const keys = await this.credentials
      .aggregate<{ _id: string; entries: number }>([
        { $match: { "sealed.key": { $exists: true } } },
        { $group: { _id: "$sealed.key", entries: { $sum: 1 } } },
        { $sort: { entries: -1, _id: 1 } },
      ])
      .toArray();
    return { sealed: keys.length > 0, foreign: keys.filter((k) => k._id !== this.box?.keyId).map((k) => ({ key: k._id, entries: k.entries })) };
  }

  /** Whether the configured master key opens what is sealed, and which other keys sealed values */
  async keyState(): Promise<KeyState> {
    const { sealed, foreign } = await this.foreignKeys();
    const others = foreign.length > 0 ? { sealed_with: foreign[0]!.key, foreign_keys: foreign } : {};
    if (!this.box) return sealed ? { state: "missing", configured: false, ...others } : { state: "unused", configured: false };
    if (foreign.length > 0) return { state: "wrong", configured: true, ...others };
    return { state: sealed ? "ok" : "unused", configured: true };
  }

  private toVaultRow(d: VaultDoc, counts: { entries: number; set: number }): VaultRow {
    return {
      name: d._id,
      ...(d.description ? { description: d.description } : {}),
      group: groupOfDoc(d),
      created_at: d.created_at.toISOString(),
      created_by: d.created_by,
      ...(d.archived_at ? { archived_at: iso(d.archived_at)!, archived_by: d.archived_by ?? "" } : {}),
      ...counts,
    };
  }

  private toCredentialRow(d: Omit<CredentialDoc, "sealed"> & { sealed?: Pick<Sealed, "key"> }): CredentialRow {
    return {
      vault: d.vault,
      name: d.name,
      ref: `\${vault:${d.vault}/${d.name}}`,
      type: d.type,
      ...(d.description ? { description: d.description } : {}),
      set: Boolean(d.sealed),
      ...(d.sealed && this.box && d.sealed.key !== this.box.keyId ? { wrong_key: true as const } : {}),
      created_at: d.created_at.toISOString(),
      ...(d.set_at ? { set_at: iso(d.set_at)!, set_by: d.set_by ?? "" } : {}),
      ...(d.archived_at ? { archived_at: iso(d.archived_at)!, archived_by: d.archived_by ?? "" } : {}),
      ...(d.type === "environment_variable"
        ? {
            ...(d.secret_name ? { secret_name: d.secret_name } : {}),
            ...(d.placeholder ? { placeholder: d.placeholder } : {}),
            ...(d.allowed_hosts ? { allowed_hosts: [...d.allowed_hosts] } : {}),
            injection_location: { header: d.injection_location?.header ?? true, body: d.injection_location?.body ?? false },
          }
        : {}),
      ...(d.type === "mcp_oauth" ? { oauth: oauthRow(d, this.box) } : {}),
    };
  }

  async listVaults(): Promise<VaultRow[]> {
    const docs = await this.vaults.find({}).sort({ _id: 1 }).toArray();
    const counts = await this.credentials
      .aggregate<{ _id: string; entries: number; set: number }>([
        { $match: { archived_at: { $exists: false } } },
        { $group: { _id: "$vault", entries: { $sum: 1 }, set: { $sum: { $cond: [{ $ifNull: ["$sealed", false] }, 1, 0] } } } },
      ])
      .toArray();
    const by = new Map(counts.map((c) => [c._id, c]));
    return docs.map((d) => this.toVaultRow(d, { entries: by.get(d._id)?.entries ?? 0, set: by.get(d._id)?.set ?? 0 }));
  }

  async getVault(name: string): Promise<VaultRow | null> {
    return (await this.listVaults()).find((v) => v.name === name) ?? null;
  }

  async createVault(opts: { name: string; description?: string; by: string; group?: string }): Promise<VaultRow> {
    checkName("name", opts.name);
    const existing = await this.vaults.findOne({ _id: opts.name });
    if (existing && !existing.archived_at) throw new VaultError("exists", `Den Tresor ${opts.name} gibt es schon`, { vault: opts.name });
    // A vault in the trash comes back in its own group, never in another one: its archived entries, which
    // credentials.set brings back, stay that group's
    const was = existing ? (existing.group ?? DEFAULT_GROUP) : undefined;
    if (was !== undefined && opts.group !== undefined && opts.group !== was) {
      throw new VaultError("other_group", `Der Tresor ${opts.name} im Papierkorb gehört der Gruppe ${was}`, { vault: opts.name, group: was });
    }
    const doc: VaultDoc = {
      _id: opts.name,
      ...(opts.description ? { description: opts.description } : {}),
      group: was ?? opts.group ?? DEFAULT_GROUP,
      created_at: new Date(),
      created_by: opts.by,
    };
    // A vault archived before comes back empty: its archived entries stay for the audit
    await this.vaults.replaceOne({ _id: opts.name }, doc, { upsert: true });
    return this.toVaultRow(doc, { entries: 0, set: 0 });
  }

  /**
   * Archives a vault and all its entries: every value goes, the entries stay
   * for the audit. One transaction that writes the vault first: a value being
   * set at the same time writes it too, so either the value is archived with
   * the others or setting it finds the vault archived.
   */
  async archiveVault(name: string, by: string): Promise<{ archived: number }> {
    checkName("name", name);
    return this.tx(async (session) => {
      const now = new Date();
      const vault = await this.vaults.findOneAndUpdate({ _id: name }, { $set: { archived_at: now, archived_by: by }, $inc: { rev: 1 } }, { session });
      if (!vault) throw new VaultError("unknown_vault", `Den Tresor ${name} gibt es nicht`, { vault: name });
      const res = await this.credentials.updateMany(
        { vault: name, archived_at: { $exists: false } },
        { $set: { archived_at: now, archived_by: by }, $unset: { sealed: "" } },
        { session },
      );
      return { archived: res.modifiedCount };
    });
  }

  async listCredentials(vault?: string): Promise<CredentialRow[]> {
    // Only the fingerprint of the key comes out of the database, never the sealed value
    const docs = await this.credentials
      .find(vault ? { vault } : {}, { projection: { "sealed.data": 0, "sealed.iv": 0, "sealed.tag": 0 } })
      .sort({ vault: 1, name: 1 })
      .toArray();
    return docs.map((d) => this.toCredentialRow(d));
  }

  async getCredential(vault: string, name: string): Promise<CredentialRow | null> {
    return (await this.listCredentials(vault)).find((c) => c.name === name) ?? null;
  }

  /**
   * Sets the value of an entry, creating it when it is new (an archived one
   * comes back with the new value). The value is sealed before it is stored.
   * Without `type` an entry keeps its kind, and a new one is a secret. While
   * values sealed under another master key are stored, setting one needs
   * `rekey`: a typo in ERGANDO_MASTER_KEY would otherwise seal new values under
   * the wrong key, and fixing the typo would lose them.
   */
  async setCredential(opts: {
    vault: string;
    name: string;
    type?: CredentialType;
    value: string;
    description?: string;
    by: string;
    rekey?: boolean;
    /** environment_variable only: the variable, the hosts (1 to 20 patterns), where the proxy puts the value in */
    secret_name?: string;
    allowed_hosts?: string[];
    injection_location?: Partial<InjectionLocation>;
  }): Promise<CredentialRow> {
    if (!this.box) throw new VaultError("no_master_key", "Ohne ERGANDO_MASTER_KEY gibt es keinen Tresor: der Schlüssel versiegelt die Werte");
    const box = this.box;
    checkName("vault", opts.vault);
    checkName("name", opts.name);
    if (opts.type === "mcp_oauth") throw oauthOnly(`${opts.vault}/${opts.name}`);
    if (opts.type !== undefined && !SETTABLE_TYPES.has(opts.type)) throw typeLater(opts.type);
    // The fields of an environment_variable, each on its own first: what is wrong with them needs no database
    if (opts.secret_name !== undefined) {
      const problem = secretNameProblem(opts.secret_name);
      if (problem) throw new VaultError("bad_env", `secret_name ${opts.secret_name} geht nicht (${problem})`, { field: "secret_name", rule: problem, name: opts.secret_name });
    }
    const hosts = opts.allowed_hosts?.map(normalizeHost);
    if (hosts !== undefined) {
      if (hosts.length === 0 || hosts.length > ENV_HOSTS_MAX) throw new VaultError("bad_env", `allowed_hosts nennt 1 bis ${ENV_HOSTS_MAX} Hosts`, { field: "allowed_hosts", rule: "count" });
      const at = hosts.findIndex((h) => !isHostPattern(h));
      if (at >= 0) throw new VaultError("bad_env", `${hosts[at]!.slice(0, 100)} ist kein Hostmuster`, { field: "allowed_hosts", rule: "pattern", index: String(at) });
    }
    if (opts.injection_location?.header === false && opts.injection_location.body === false) {
      throw new VaultError("bad_env", "injection_location braucht header oder body", { field: "injection_location", rule: "none" });
    }
    if (opts.value === "") throw new VaultError("no_value", "Ein leerer Wert ist kein Wert");
    if (Buffer.byteLength(opts.value, "utf8") > CREDENTIAL_MAX_BYTES) throw new VaultError("too_large", `Ein Wert hat höchstens ${CREDENTIAL_MAX_BYTES / 1024} KB`);
    // Never the value in a message: only which rule it breaks
    if (hasControlChars(opts.value)) throw new VaultError("bad_value", "Ein Wert enthält keine Steuerzeichen (Zeilenumbrüche, Tabulatoren, Nullbytes)", { rule: "control" });
    if (!opts.rekey) {
      const { foreign } = await this.foreignKeys();
      if (foreign.length > 0) {
        throw new VaultError(
          "rekey_needed",
          `Werte im Tresor sind mit einem anderen Hauptschlüssel versiegelt (${foreign.map((f) => f.key).join(", ")}) als dem eingestellten (${box.keyId}): erst den Schlüssel prüfen, bewusst neu setzen mit rekey`,
          { sealed: foreign.map((f) => f.key).join(", "), current: box.keyId },
          foreign,
        );
      }
    }
    const id = `${opts.vault}/${opts.name}`;
    const now = new Date();
    const sealed = box.seal(opts.value, `credential:${id}`);
    await this.tx(async (session) => {
      // Setting writes the vault too, on the condition that it is not archived: archiving writes it in its
      // own transaction, so one of the two waits for the other and a value never stays in an archived vault
      const touched = await this.vaults.updateOne({ _id: opts.vault, archived_at: { $exists: false } }, { $inc: { rev: 1 } }, { session });
      if (touched.matchedCount === 0) {
        const there = await this.vaults.findOne({ _id: opts.vault }, { projection: { _id: 1 }, session });
        throw there
          ? new VaultError("vault_archived", `Der Tresor ${opts.vault} ist archiviert`, { vault: opts.vault })
          : new VaultError("unknown_vault", `Den Tresor ${opts.vault} gibt es nicht`, { vault: opts.vault });
      }
      // Without a kind the entry keeps its own; a new one is a secret
      const existing = await this.credentials.findOne(
        { _id: id },
        { projection: { type: 1, secret_name: 1, allowed_hosts: 1, injection_location: 1, placeholder: 1, archived_at: 1 }, session },
      );
      const type: CredentialType = opts.type ?? existing?.type ?? "secret";
      // An mcp_oauth entry stays one while it is not archived: a server signs in with it
      if (type === "mcp_oauth" || (existing?.type === "mcp_oauth" && !existing.archived_at)) throw oauthOnly(id);
      if (!SETTABLE_TYPES.has(type)) throw typeLater(type);
      if (type === "static_bearer" && !isBearerValue(opts.value)) {
        throw new VaultError("bad_value", "Ein fester Schlüssel (static_bearer) besteht nur aus sichtbaren ASCII-Zeichen, ohne Leerzeichen", { rule: "bearer" });
      }
      const env = type === "environment_variable" ? await this.envFields(opts, hosts, existing, id, session) : null;
      if (!env && (opts.secret_name !== undefined || hosts !== undefined || opts.injection_location !== undefined)) {
        throw new VaultError("env_only", "secret_name, allowed_hosts und injection_location gehören nur zur Art environment_variable");
      }
      await this.credentials.updateOne(
        { _id: id },
        {
          $set: { vault: opts.vault, name: opts.name, type, sealed, set_at: now, set_by: opts.by, ...(opts.description !== undefined ? { description: opts.description } : {}), ...(env ?? {}) },
          // Another kind keeps no variable or hosts; the placeholder stays, should the entry become one again
          $unset: { archived_at: "", archived_by: "", oauth: "", ...(env ? {} : { secret_name: "", allowed_hosts: "", injection_location: "" }) },
          $setOnInsert: { created_at: now },
        },
        { upsert: true, session },
      );
    });
    return (await this.getCredential(opts.vault, opts.name))!;
  }

  /**
   * The fields of an environment_variable as they will be stored: given
   * ones replace, missing ones stay as the entry had them; a new entry needs
   * secret_name and allowed_hosts. The value is visible ASCII only (it goes
   * into headers), a vault holds a variable once, and the placeholder is made
   * once and kept.
   */
  private async envFields(
    opts: { vault: string; value: string; secret_name?: string; injection_location?: Partial<InjectionLocation> },
    hosts: string[] | undefined,
    existing: Pick<CredentialDoc, "type" | "secret_name" | "allowed_hosts" | "injection_location" | "placeholder"> | null,
    id: string,
    session: ClientSession,
  ): Promise<Required<Pick<CredentialDoc, "secret_name" | "allowed_hosts" | "injection_location" | "placeholder">>> {
    if (!isBearerValue(opts.value)) throw new VaultError("bad_value", "Ein Wert der Art environment_variable besteht nur aus sichtbaren ASCII-Zeichen, ohne Leerzeichen", { rule: "visible" });
    // The proxy swaps the value back for its placeholder in every answer: a short one would also replace ordinary text
    if (opts.value.length < ENV_VALUE_MIN) throw new VaultError("bad_value", `Ein Wert der Art environment_variable hat mindestens ${ENV_VALUE_MIN} Zeichen`, { rule: "short", min: String(ENV_VALUE_MIN) });
    const was = existing?.type === "environment_variable" ? existing : null;
    const secretName = opts.secret_name ?? was?.secret_name;
    if (!secretName) throw new VaultError("bad_env", "secret_name fehlt", { field: "secret_name", rule: "required" });
    const allowed = hosts ?? was?.allowed_hosts;
    if (!allowed?.length) throw new VaultError("bad_env", "allowed_hosts fehlt", { field: "allowed_hosts", rule: "required" });
    const before = was?.injection_location ?? { header: true, body: false };
    const injection = { header: opts.injection_location?.header ?? before.header, body: opts.injection_location?.body ?? before.body };
    if (!injection.header && !injection.body) throw new VaultError("bad_env", "injection_location braucht header oder body", { field: "injection_location", rule: "none" });
    const twin = await this.credentials.findOne(
      { vault: opts.vault, type: "environment_variable", secret_name: secretName, archived_at: { $exists: false }, _id: { $ne: id } },
      { projection: { name: 1 }, session },
    );
    if (twin) throw new VaultError("bad_env", `Im Tresor ${opts.vault} heißt schon ${twin.name} so`, { field: "secret_name", rule: "taken", vault: opts.vault, other: twin.name, name: secretName });
    return { secret_name: secretName, allowed_hosts: [...new Set(allowed)], injection_location: injection, placeholder: existing?.placeholder ?? newPlaceholder() };
  }

  /**
   * The environment_variable entries of these vaults that a sandbox may
   * see, in the vaults' order: archived vaults and entries give none. Without
   * values: the placeholders, names and hosts. A vault named twice counts once.
   */
  async envEntries(vaults: readonly string[]): Promise<EnvEntry[]> {
    const names = [...new Set(vaults)].filter((v) => isVaultName(v));
    if (names.length === 0) return [];
    const live = new Set((await this.vaults.find({ _id: { $in: names }, archived_at: { $exists: false } }, { projection: { _id: 1 } }).toArray()).map((d) => d._id));
    const docs = await this.credentials
      .find({ vault: { $in: [...live] }, type: "environment_variable", archived_at: { $exists: false } }, { projection: { "sealed.data": 0, "sealed.iv": 0, "sealed.tag": 0 } })
      .sort({ name: 1 })
      .toArray();
    const out: EnvEntry[] = [];
    for (const vault of names) {
      for (const d of docs) {
        if (d.vault !== vault || !d.secret_name || !d.placeholder || !d.allowed_hosts?.length) continue;
        out.push({
          vault,
          name: d.name,
          secret_name: d.secret_name,
          placeholder: d.placeholder,
          allowed_hosts: [...d.allowed_hosts],
          injection_location: { header: d.injection_location?.header ?? true, body: d.injection_location?.body ?? false },
          set: Boolean(d.sealed),
        });
      }
    }
    return out;
  }

  /**
   * The values of environment_variable entries, for the egress proxy only:
   * the one place besides resolve() where a value is opened. An entry whose
   * value cannot be opened (no master key, another key, archived meanwhile) is
   * left out with the reason, never with a value.
   */
  async openEnvValues(
    entries: readonly Pick<EnvEntry, "vault" | "name">[],
  ): Promise<{ values: Map<string, string>; failed: Array<{ ref: string; reason: string; code: EgressUnavailableCode }> }> {
    const values = new Map<string, string>();
    // The reason in the run log's German, and as a code the web UI says in its language
    const failed: Array<{ ref: string; reason: string; code: EgressUnavailableCode }> = [];
    if (entries.length === 0) return { values, failed };
    const ids = entries.map((e) => `${e.vault}/${e.name}`);
    const docs = await this.credentials.find({ _id: { $in: ids }, type: "environment_variable", archived_at: { $exists: false } }).toArray();
    const live = new Set((await this.vaults.find({ _id: { $in: entries.map((e) => e.vault) }, archived_at: { $exists: false } }, { projection: { _id: 1 } }).toArray()).map((d) => d._id));
    const byId = new Map(docs.map((d) => [d._id, d]));
    for (const id of ids) {
      const doc = byId.get(id);
      if (!doc || !live.has(doc.vault)) failed.push({ ref: id, reason: "archiviert oder nicht mehr da", code: "gone" });
      else if (!doc.sealed) failed.push({ ref: id, reason: "kein Wert gesetzt", code: "no_value" });
      else if (!this.box) failed.push({ ref: id, reason: "ERGANDO_MASTER_KEY fehlt", code: "no_master_key" });
      else {
        try {
          values.set(id, this.box.open(doc.sealed, `credential:${id}`));
        } catch (err) {
          failed.push(
            err instanceof WrongMasterKey
              ? { ref: id, reason: "mit einem anderen Hauptschlüssel versiegelt", code: "wrong_key" }
              : { ref: id, reason: "lässt sich nicht öffnen", code: "unreadable" },
          );
        }
      }
    }
    return { values, failed };
  }

  /** Archives an entry: its value goes, the entry stays for the audit */
  async archiveCredential(vault: string, name: string, by: string): Promise<CredentialRow> {
    checkName("vault", vault);
    checkName("name", name);
    const id = `${vault}/${name}`;
    const res = await this.credentials.updateOne({ _id: id, archived_at: { $exists: false } }, { $set: { archived_at: new Date(), archived_by: by }, $unset: { sealed: "" } });
    if (res.matchedCount === 0) {
      const there = await this.credentials.findOne({ _id: id }, { projection: { _id: 1 } });
      if (!there) throw new VaultError("unknown_credential", `Den Eintrag ${id} gibt es nicht`, { ref: id });
    }
    return (await this.getCredential(vault, name))!;
  }

  /**
   * The value of an entry, for a source or a provider being built: the only
   * place a value is opened. Says clearly why there is none.
   */
  /**
   * The value of an entry for a source, a provider or an MCP server. `group`: the group of the thing that names it:
   * a vault of another group gives it nothing, as saving names only vaults of the thing's group; a thing
   * of the whole tenant (a provider, a library) names none
   */
  async resolve(vault: string, name: string, opts: { group?: string } = {}): Promise<string> {
    checkName("vault", vault);
    checkName("name", name);
    const id = `${vault}/${name}`;
    // An archived vault gives nothing out, whatever state an entry of it is in
    const v = await this.vaults.findOne({ _id: vault }, { projection: { archived_at: 1, group: 1 } });
    if (!v) throw new VaultError("unknown_vault", `Den Tresor ${vault} gibt es nicht`, { vault });
    if (v.archived_at) throw new VaultError("vault_archived", `Der Tresor ${vault} ist archiviert, seine Werte sind gelöscht`, { vault });
    if (opts.group !== undefined && (v.group ?? DEFAULT_GROUP) !== opts.group) {
      throw new VaultError("other_group", `Der Tresor ${vault} gehört einer anderen Gruppe als ${opts.group}`, { vault, group: opts.group });
    }
    const doc = await this.credentials.findOne({ _id: id });
    if (!doc) throw new VaultError("unknown_credential", `Im Tresor ${vault} gibt es keinen Eintrag ${name}`, { ref: id, vault, name });
    if (doc.archived_at) throw new VaultError("credential_archived", `Der Eintrag ${id} ist archiviert, sein Wert gelöscht`, { ref: id });
    // An environment_variable reaches nothing but the egress proxy, never a source or a provider
    if (doc.type === "environment_variable") throw new VaultError("proxy_only", `${id} ist von der Art environment_variable und geht nur über den Egress-Proxy`, { ref: id });
    // An mcp_oauth entry's tokens go only to the MCP server it belongs to
    if (doc.type === "mcp_oauth") throw oauthOnly(id);
    if (!USABLE_TYPES.has(doc.type)) throw new VaultError("type_later", `Einträge der Art ${doc.type} lassen sich hier nicht verwenden`, { type: doc.type });
    if (!doc.sealed) throw new VaultError("no_value", `Für ${id} ist kein Wert gesetzt`, { ref: id });
    if (!this.box) throw new VaultError("no_master_key", `ERGANDO_MASTER_KEY fehlt: ${id} lässt sich nicht öffnen`, { ref: id });
    try {
      return this.box.open(doc.sealed, `credential:${id}`);
    } catch (err) {
      // A wrong key says which key sealed the value: a clear message, no value
      if (err instanceof WrongMasterKey) throw err;
      // Anything else (a value copied from another entry, a damaged or cut record) says the same, without the crypto's words
      throw new VaultError("unreadable", `Der Wert von ${id} lässt sich nicht öffnen: er ist beschädigt oder gehört nicht zu diesem Eintrag; neu setzen`, { ref: id });
    }
  }
}
