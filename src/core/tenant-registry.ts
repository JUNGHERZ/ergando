// The tenants of an installation and the one step that turned an
// installation without tenants into one with them.
//
//   tenants        one document per tenant: name, state, limits, settings, the
//                  hashes of its start and webhook tokens, its measured storage
//   installation   what belongs to no tenant: whether the step below is done,
//                  and its lease while a process takes it
//
// Both collections are read whole (never through a tenant's view): they are
// the installation's, and the admin token manages them.
//
// The step to tenants stamps every document of every other collection with the
// tenant "default" and gives every index the tenant as its first field; TTL
// indexes stay as they are. It runs once, before any store opens, one process
// at a time, and carries on where an earlier try stopped.

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { MongoServerError, type Collection, type Db, type IndexDescriptionInfo } from "mongodb";
import { DEFAULT_TENANT, withTenant } from "./tenant.js";
import { TENANT_FIELD } from "./tenant-db.js";

/** What an admin may cap per tenant; absent: no cap beyond the installation's */
export interface TenantLimits {
  /** Runs at once (beside ERGANDO_MAX_PARALLEL and each agent's max_parallel) */
  max_parallel?: number;
  /** Bytes of the tenant's documents and files; above it new runs wait and incoming mail and webhooks are refused */
  max_storage_bytes?: number;
  /** Sandboxes running at once */
  max_sandboxes?: number;
  /** Runs started per day (UTC) */
  max_runs_per_day?: number;
  /** Model tokens per day (UTC) */
  max_tokens_per_day?: number;
}

export const LIMIT_KEYS = ["max_parallel", "max_storage_bytes", "max_sandboxes", "max_runs_per_day", "max_tokens_per_day"] as const;

/** What an admin sets for a tenant besides its limits */
export interface TenantSettings {
  /** Who gets escalations and the approval mails of agents without approvers of their own (the default tenant: ERGANDO_NOTIFY_TO) */
  notify_to?: string[];
  /** Whether the tenant's agents may use the installation's model connection from the environment (the default tenant always may) */
  shared_model?: boolean;
}

export type TenantState = "active" | "paused" | "deleting";

/** A sandbox of a tenant being deleted that its runner did not let remove (it could not be reached) */
export interface LeftSandbox {
  runner: string;
  /** Its id on the runner, with the tenant's prefix */
  sandbox: string;
  /** Why not */
  error: string;
}

/**
 * A deletion under way: the tenant's document stays as its tombstone and holds the id until every core
 * process ended its runtime and removed its data there, and its sandboxes are removed (or `until` passed).
 */
export interface TenantDeletion {
  since: string;
  /** Until when sandboxes on runners that cannot be reached are tried again; after it the id is free anyway */
  until: string;
  /** The core processes that let go of it: runtime ended, documents and folder removed */
  cores: string[];
  /** Its sandboxes not removed yet */
  left?: LeftSandbox[];
  /** When those were last tried, by one process at a time */
  tried_at?: string;
  /** The process doing the last step, and since when */
  final?: { by: string; at: string };
}

/** A tenant's sandboxes still on runners when its id was freed (its deletion waited until `until` for them) */
export interface LeftSandboxesRecord {
  tenant: string;
  /** When its deletion began, and when the id was freed */
  since: string;
  freed_at: string;
  left: LeftSandbox[];
}

/** What the admin reads of sandboxes left: per runner */
export interface LeftSandboxesView {
  runner: string;
  sandboxes: string[];
  error: string;
}

export function leftByRunner(left: readonly LeftSandbox[]): LeftSandboxesView[] {
  const by = new Map<string, LeftSandboxesView>();
  for (const l of left) {
    const row = by.get(l.runner) ?? { runner: l.runner, sandboxes: [], error: l.error };
    row.sandboxes.push(l.sandbox);
    by.set(l.runner, row);
  }
  return [...by.values()];
}

export interface TenantDoc {
  _id: string;
  name: string;
  state: TenantState;
  created_at: string;
  updated_at: string;
  paused_at?: string;
  paused_reason?: string;
  /** SHA-256 of the start token (not for the default tenant: its start token is API_TOKEN) */
  start_hash?: string;
  /** The start token's beginning, to tell it apart */
  start_prefix?: string;
  /** SHA-256 of the token of its webhook sources (not for the default tenant: WEBHOOK_TOKEN) */
  webhook_hash?: string;
  limits: TenantLimits;
  settings: TenantSettings;
  /** The bytes of its documents and files, as last measured */
  storage?: { bytes: number; measured_at: string };
  /** While it is being deleted */
  deleting?: TenantDeletion;
}

/** A tenant as the catalog shows it: never a hash */
export interface TenantView {
  id: string;
  name: string;
  state: TenantState;
  created_at: string;
  updated_at: string;
  paused_at?: string;
  paused_reason?: string;
  start_prefix?: string;
  limits: TenantLimits;
  settings: TenantSettings;
  storage?: { bytes: number; measured_at: string };
  /**
   * While it is being deleted: since when, how many core processes let go of it, until when sandboxes on runners that
   * cannot be reached are tried (its id is free once all let go and those are removed, at the latest then)
   */
  deletion?: { since: string; until: string; cores_done: number; sandboxes_left: LeftSandboxesView[] };
  /** Sandboxes of an earlier tenant of this id still on runners when its id was freed: to be removed there by hand */
  left_sandboxes?: LeftSandboxesView[];
}

export function tenantView(doc: TenantDoc): TenantView {
  return {
    id: doc._id,
    name: doc.name,
    state: doc.state,
    created_at: doc.created_at,
    updated_at: doc.updated_at,
    ...(doc.paused_at ? { paused_at: doc.paused_at } : {}),
    ...(doc.paused_reason ? { paused_reason: doc.paused_reason } : {}),
    ...(doc.start_prefix ? { start_prefix: doc.start_prefix } : {}),
    limits: doc.limits ?? {},
    settings: doc.settings ?? {},
    ...(doc.storage ? { storage: doc.storage } : {}),
    ...(doc.state === "deleting" && doc.deleting
      ? { deletion: { since: doc.deleting.since, until: doc.deleting.until, cores_done: doc.deleting.cores.length, sandboxes_left: leftByRunner(doc.deleting.left ?? []) } }
      : {}),
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sameHash(hash: string | undefined, value: string): boolean {
  if (!hash) return false;
  const a = Buffer.from(hash, "hex");
  const b = Buffer.from(sha256(value), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A tenant's start token: `erg_<tenant>.<32 random bytes>`, like the client tokens of its tenant */
function newStartToken(tenant: string): string {
  return `erg_${withTenant(tenant, randomBytes(32).toString("base64url"))}`;
}

/** The token of a tenant's webhook sources (Authorization: Bearer) */
function newWebhookToken(): string {
  return `erg_wh_${randomBytes(32).toString("base64url")}`;
}

export class TenantExists extends Error {}

/** The id is held by a tenant being deleted: free once that is done */
export class TenantDeleting extends Error {
  constructor(
    readonly id: string,
    readonly until: string,
  ) {
    super(`Der Mandant ${id} wird gerade gelöscht`);
  }
}

export class TenantRegistry {
  constructor(private readonly db: Db) {}

  private get col(): Collection<TenantDoc> {
    return this.db.collection<TenantDoc>("tenants");
  }

  async init(): Promise<void> {
    await this.col.createIndexes([{ key: { state: 1 } }]);
    // The default tenant is always there: the installation as it was before tenants
    const now = new Date().toISOString();
    await this.col.updateOne(
      { _id: DEFAULT_TENANT },
      { $setOnInsert: { name: "Default", state: "active", created_at: now, updated_at: now, limits: {}, settings: { shared_model: true } } },
      { upsert: true },
    );
  }

  async list(): Promise<TenantDoc[]> {
    return this.col.find({}).sort({ created_at: 1, _id: 1 }).toArray();
  }

  async get(id: string): Promise<TenantDoc | null> {
    return this.col.findOne({ _id: id });
  }

  /** A new tenant with its start and webhook tokens, each given out only here */
  async create(t: { id: string; name: string; limits?: TenantLimits; settings?: TenantSettings }): Promise<{ doc: TenantDoc; start_token: string; webhook_token: string }> {
    const now = new Date().toISOString();
    const start = newStartToken(t.id);
    const webhook = newWebhookToken();
    const doc: TenantDoc = {
      _id: t.id,
      name: t.name,
      state: "active",
      created_at: now,
      updated_at: now,
      start_hash: sha256(start),
      start_prefix: start.slice(0, t.id.length + 9),
      webhook_hash: sha256(webhook),
      limits: t.limits ?? {},
      settings: t.settings ?? {},
    };
    try {
      await this.col.insertOne(doc);
    } catch (err) {
      if (err instanceof MongoServerError && err.code === 11000) throw new TenantExists(t.id);
      throw err;
    }
    return { doc, start_token: start, webhook_token: webhook };
  }

  /** Name, limits and settings; what is not given stays. Null when there is no such tenant (or it is being deleted) */
  async update(id: string, patch: { name?: string; limits?: TenantLimits; settings?: TenantSettings }): Promise<TenantDoc | null> {
    const set: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (patch.name !== undefined) set["name"] = patch.name;
    if (patch.limits !== undefined) set["limits"] = patch.limits;
    if (patch.settings !== undefined) set["settings"] = patch.settings;
    return this.col.findOneAndUpdate({ _id: id, state: { $ne: "deleting" } }, { $set: set }, { returnDocument: "after" });
  }

  /** Null for the default tenant: the installation's own runs on (and for one that is unknown or being deleted) */
  async pause(id: string, reason: string | undefined): Promise<TenantDoc | null> {
    if (id === DEFAULT_TENANT) return null;
    const now = new Date().toISOString();
    return this.col.findOneAndUpdate(
      { _id: id, state: { $ne: "deleting" } },
      { $set: { state: "paused", paused_at: now, updated_at: now, ...(reason ? { paused_reason: reason } : {}) }, ...(reason ? {} : { $unset: { paused_reason: "" } }) },
      { returnDocument: "after" },
    );
  }

  async resume(id: string): Promise<TenantDoc | null> {
    return this.col.findOneAndUpdate(
      { _id: id, state: { $ne: "deleting" } },
      { $set: { state: "active", updated_at: new Date().toISOString() }, $unset: { paused_at: "", paused_reason: "" } },
      { returnDocument: "after" },
    );
  }

  /** New tokens: the old ones stop at once. Null for the default tenant (its tokens are API_TOKEN and WEBHOOK_TOKEN) */
  async renew(id: string, which: { start: boolean; webhook: boolean }): Promise<{ doc: TenantDoc; start_token?: string; webhook_token?: string } | null> {
    if (id === DEFAULT_TENANT) return null;
    const start = which.start ? newStartToken(id) : undefined;
    const webhook = which.webhook ? newWebhookToken() : undefined;
    const doc = await this.col.findOneAndUpdate(
      { _id: id, state: { $ne: "deleting" } },
      {
        $set: {
          updated_at: new Date().toISOString(),
          ...(start ? { start_hash: sha256(start), start_prefix: start.slice(0, id.length + 9) } : {}),
          ...(webhook ? { webhook_hash: sha256(webhook) } : {}),
        },
      },
      { returnDocument: "after" },
    );
    if (!doc) return null;
    return { doc, ...(start ? { start_token: start } : {}), ...(webhook ? { webhook_token: webhook } : {}) };
  }

  /**
   * Marks a tenant for deletion: from now on nothing of it serves, its data goes, and its document stays
   * as the tombstone that holds the id until every core process let go of it. Null when unknown or already marked.
   */
  async markDeleting(id: string, waitMs: number): Promise<TenantDoc | null> {
    if (id === DEFAULT_TENANT) return null;
    const now = new Date();
    const deleting: TenantDeletion = { since: now.toISOString(), until: new Date(now.getTime() + waitMs).toISOString(), cores: [] };
    return this.col.findOneAndUpdate({ _id: id, state: { $ne: "deleting" } }, { $set: { state: "deleting", updated_at: now.toISOString(), deleting } }, { returnDocument: "after" });
  }

  /** A tenant being deleted, its deletion's record made for a tombstone of an older version that has none */
  async deletion(id: string, waitMs: number): Promise<TenantDoc | null> {
    const doc = await this.col.findOne({ _id: id, state: "deleting" });
    if (!doc || doc.deleting) return doc;
    const since = doc.updated_at;
    const deleting: TenantDeletion = { since, until: new Date(Date.parse(since) + waitMs).toISOString(), cores: [] };
    await this.col.updateOne({ _id: id, state: "deleting", deleting: { $exists: false } }, { $set: { deleting } });
    return this.col.findOne({ _id: id, state: "deleting" });
  }

  /** A core process let go of a tenant being deleted; `left` are the sandboxes it could not remove */
  async letGo(id: string, owner: string, left: readonly LeftSandbox[]): Promise<void> {
    await this.col.updateOne(
      { _id: id, state: "deleting" },
      { $addToSet: { "deleting.cores": owner, ...(left.length > 0 ? { "deleting.left": { $each: [...left] } } : {}) } } as never,
    );
  }

  /** Whether this process tries the sandboxes left now: one process at a time, at most every `everyMs` */
  async claimRetry(id: string, everyMs: number): Promise<TenantDoc | null> {
    const now = Date.now();
    return this.col.findOneAndUpdate(
      {
        _id: id,
        state: "deleting",
        "deleting.left.0": { $exists: true },
        $or: [{ "deleting.tried_at": { $exists: false } }, { "deleting.tried_at": { $lte: new Date(now - everyMs).toISOString() } }],
      },
      { $set: { "deleting.tried_at": new Date(now).toISOString() } },
      { returnDocument: "after" },
    );
  }

  /** Sandboxes left that are gone now */
  async resolveLeft(id: string, done: readonly LeftSandbox[]): Promise<void> {
    const byRunner = new Map<string, string[]>();
    for (const d of done) byRunner.set(d.runner, [...(byRunner.get(d.runner) ?? []), d.sandbox]);
    for (const [runner, sandboxes] of byRunner) {
      await this.col.updateOne({ _id: id, state: "deleting" }, { $pull: { "deleting.left": { runner, sandbox: { $in: sandboxes } } } } as never);
    }
  }

  /**
   * The last step of a deletion, by one process: null when another does it now (one that has not finished after
   * `staleMs` is taken over) or the tombstone is gone
   */
  async claimFinal(id: string, owner: string, staleMs: number): Promise<TenantDoc | null> {
    const now = Date.now();
    return this.col.findOneAndUpdate(
      {
        _id: id,
        state: "deleting",
        $or: [{ "deleting.final": { $exists: false } }, { "deleting.final.by": owner }, { "deleting.final.at": { $lte: new Date(now - staleMs).toISOString() } }],
      },
      { $set: { "deleting.final": { by: owner, at: new Date(now).toISOString() } } },
      { returnDocument: "after" },
    );
  }

  /** The tombstone goes, by the process doing the last step: the id is free */
  async remove(id: string, owner: string): Promise<boolean> {
    if (id === DEFAULT_TENANT) return false;
    return (await this.col.deleteOne({ _id: id, state: "deleting", "deleting.final.by": owner })).deletedCount === 1;
  }

  async setStorage(id: string, bytes: number): Promise<void> {
    await this.col.updateOne({ _id: id }, { $set: { storage: { bytes, measured_at: new Date().toISOString() } } });
  }

  /** Whether a token is this tenant's start token (compared by its hash, in constant time) */
  static startMatches(doc: TenantDoc, presented: string): boolean {
    return doc._id !== DEFAULT_TENANT && sameHash(doc.start_hash, presented);
  }

  /** Whether a token is the token of this tenant's webhook sources */
  static webhookMatches(doc: TenantDoc, presented: string): boolean {
    return doc._id !== DEFAULT_TENANT && sameHash(doc.webhook_hash, presented);
  }
}

// ---------- The step to tenants ----------

/**
 * Collections of the installation: never stamped, never through a tenant's view. The runners serve the tenants their
 * records name, as src/sandbox/pool.ts reads them, and are managed in the default tenant
 */
export const INSTALLATION_COLLECTIONS: ReadonlySet<string> = new Set(["tenants", "installation", "runners"]);

/** The step's version in `installation`; a database at it needs nothing */
const TENANCY_VERSION = 1;
/** How long a process holds the step without renewing it */
const LEASE_MS = 120_000;

type InstallationDoc = { _id: string; version?: number; owner?: string; until?: Date; done_at?: Date };

/**
 * Brings a database without tenants to one with them: every document of every collection (GridFS's files and chunks
 * among them) belongs to the tenant "default", and every index begins with the tenant. Idempotent; one process at a
 * time, the others wait. Old processes that still write without the field must be stopped before (their documents
 * would belong to no tenant).
 */
export async function migrateToTenants(db: Db, log: (line: string) => void = () => {}): Promise<void> {
  const installation = db.collection<InstallationDoc>("installation");
  const done = async (): Promise<boolean> => ((await installation.findOne({ _id: "tenancy" }))?.version ?? 0) >= TENANCY_VERSION;
  if (await done()) return;
  const owner = randomUUID();
  const take = async (): Promise<boolean> => {
    const now = new Date();
    try {
      const res = await installation.updateOne(
        { _id: "tenancy-lease", $or: [{ owner }, { until: { $lt: now } }] },
        { $set: { owner, until: new Date(now.getTime() + LEASE_MS) } },
        { upsert: true },
      );
      return res.matchedCount + res.upsertedCount === 1;
    } catch (err) {
      // Another process holds it
      if (err instanceof MongoServerError && err.code === 11000) return false;
      throw err;
    }
  };
  while (!(await take())) {
    await new Promise((r) => setTimeout(r, 250));
    if (await done()) return;
  }
  try {
    if (await done()) return;
    const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => !INSTALLATION_COLLECTIONS.has(n) && !n.startsWith("system."));
    let stamped = 0;
    for (const name of names.sort()) {
      await take();
      const coll = db.collection(name);
      const res = await coll.updateMany({ [TENANT_FIELD]: { $exists: false } }, { $set: { [TENANT_FIELD]: DEFAULT_TENANT } });
      stamped += res.modifiedCount;
      await tenantIndexes(coll);
    }
    await installation.updateOne({ _id: "tenancy" }, { $set: { version: TENANCY_VERSION, done_at: new Date() } }, { upsert: true });
    if (stamped > 0) log(`[mandanten] ${stamped} Dokument(e) gehören jetzt dem Mandanten „${DEFAULT_TENANT}“; die Indizes beginnen beim Mandanten`);
  } finally {
    await installation.deleteOne({ _id: "tenancy-lease", owner }).catch(() => undefined);
  }
}

/** Every index of a collection that does not begin with the tenant gets one that does, and goes (TTL indexes stay) */
async function tenantIndexes(coll: Collection): Promise<void> {
  const indexes = (await coll.indexes()) as IndexDescriptionInfo[];
  for (const index of indexes) {
    const key = index.key as Record<string, unknown>;
    const first = Object.keys(key)[0];
    if (index.name === "_id_" || first === TENANT_FIELD || typeof index.expireAfterSeconds === "number") continue;
    const options: Record<string, unknown> = {};
    for (const opt of ["unique", "sparse", "partialFilterExpression", "collation", "hidden"] as const) {
      if (index[opt] !== undefined) options[opt] = index[opt];
    }
    try {
      await coll.createIndex({ [TENANT_FIELD]: 1, ...key } as never, options);
    } catch (err) {
      // Made by an earlier try with other options: the one there is kept
      if (!(err instanceof MongoServerError && (err.code === 85 || err.code === 86))) throw err;
    }
    try {
      await coll.dropIndex(index.name!);
    } catch (err) {
      if (!(err instanceof MongoServerError && err.code === 27)) throw err;
    }
  }
}

/**
 * Removes everything of a tenant: its documents in every collection and their files. The installation's own
 * collections are not touched; the default tenant is never removed.
 */
export async function removeTenantData(db: Db, tenant: string): Promise<number> {
  if (tenant === DEFAULT_TENANT) return 0;
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => !INSTALLATION_COLLECTIONS.has(n) && !n.startsWith("system."));
  let removed = 0;
  for (const name of names) removed += (await db.collection(name).deleteMany({ [TENANT_FIELD]: tenant })).deletedCount;
  return removed;
}

/** The bytes of a tenant's documents and files (BSON size, without indexes) */
export async function measureTenant(db: Db, tenant: string): Promise<number> {
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => !INSTALLATION_COLLECTIONS.has(n) && !n.startsWith("system."));
  let bytes = 0;
  for (const name of names) {
    const [row] = await db
      .collection(name)
      .aggregate<{ bytes: number }>([{ $match: { [TENANT_FIELD]: tenant } }, { $group: { _id: null, bytes: { $sum: { $bsonSize: "$$ROOT" } } } }])
      .toArray();
    bytes += row?.bytes ?? 0;
  }
  return bytes;
}
