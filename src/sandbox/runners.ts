// Runners as data, like model providers: the collection `runners`
// holds each runner's name, address, its token as a reference
// (${vault:…} or ${env:…}, never a value), whether it takes new sandboxes, its
// attributes (node, location, labels), how many sandboxes it holds at most and
// its priority. The runner of RUNNER_URL (or the Docker of this machine) is the
// implicit runner `default`; a record of that name only adds what the
// environment cannot say (description, attributes, limits, switch).
//
// The collection `sandbox_placements` remembers on which runner each sandbox
// lives: an agent's sandbox stays where its home is, a run's goes where the
// strategy says. Nothing here is a secret.
//
// Runners belong to the installation: `runners` lies outside every
// tenant, like `tenants`, and a runner that names tenants serves those only
// ("*": every tenant; none: the default tenant, see tenantsServed in
// src/sandbox/pool.ts). The placements are a tenant's: each tenant's view of
// the database holds its own, and what a runner holds is counted over all of
// them. So are the starts a tenant's max_sandboxes holds (`sandbox_starts`).

import type { Collection, Db } from "mongodb";
import { DEFAULT_TENANT } from "../core/tenant.js";
import { TENANT_FIELD } from "../core/tenant-db.js";
import type { SandboxScope } from "./types.js";

/** The implicit runner: RUNNER_URL with RUNNER_TOKEN, or the Docker of this machine */
export const DEFAULT_RUNNER = "default";
/** A node, location or label: lowercase letters and digits, inside also dots, hyphens and underscores, at most 64 characters */
export const LABEL_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
/** The most labels a runner carries, and a requirement names */
export const LABELS_MAX = 10;
/** The order of runners where nothing else decides: lower first */
export const DEFAULT_PRIORITY = 100;

export interface RunnerAttributes {
  /** The node (machine) it runs on, e.g. node1 */
  node?: string;
  /** Where that is, e.g. home or fsn1 */
  location?: string;
  labels?: string[];
}

export interface RunnerDoc {
  _id: string;
  name: string;
  description?: string;
  /** Where its API answers; absent for the record of `default` (RUNNER_URL) */
  url?: string;
  /** Its token, ${vault:<vault>/<entry>} or ${env:NAME}; absent for the record of `default` (RUNNER_TOKEN) */
  token?: string;
  /** Takes new sandboxes; one switched off keeps serving those it has */
  enabled: boolean;
  attributes: RunnerAttributes;
  /** The most sandboxes it holds (running or stopped); absent: no limit but its load */
  max_sandboxes?: number;
  /** Lower first where the order counts (first_fit, ties) */
  priority?: number;
  /** The tenants it serves, "*" for every tenant; absent or empty: the default tenant (the implicit runner: every tenant while absent) */
  tenants?: string[];
  created_at: string;
  created_by: string;
  updated_at: string;
  updated_by: string;
  /** Counts every change: a confirm token checks it */
  rev: number;
}

/** A runner as it is stored, without the _id */
export type RunnerRecord = Omit<RunnerDoc, "_id">;

export interface PlacementDoc {
  /** The sandbox's id */
  _id: string;
  runner: string;
  agent: string;
  scope: SandboxScope;
  run?: string;
  at: string;
}

/** Where a sandbox lives */
export type Placement = Omit<PlacementDoc, "_id"> & { id: string };

/** The starts a tenant's cap on running sandboxes holds (max_sandboxes): one document per tenant */
interface StartsDoc {
  _id: string;
  held?: Array<{ id: string; until: number }>;
  /** What the last hold counted, and whether it was granted */
  count?: number;
  granted?: boolean;
}
const STARTS_ID = "running";

/** An agent, of any tenant, whose sandbox or a trigger's names a runner */
export interface RunnerUser {
  tenant: string;
  agent: string;
  triggers: string[];
}

export interface RunnerStoreOptions {
  /** Where the runners' records lie: the database seen whole, since runners belong to no tenant */
  runners?: Db;
  /** The placements of every tenant seen whole: what a runner holds counts them all */
  everyPlacement?: Db;
}

export class RunnerStore {
  constructor(
    private readonly db: Db,
    private readonly opts: RunnerStoreOptions = {},
  ) {}

  private get runners(): Collection<RunnerDoc> {
    return (this.opts.runners ?? this.db).collection<RunnerDoc>("runners");
  }

  private get placements(): Collection<PlacementDoc> {
    return this.db.collection<PlacementDoc>("sandbox_placements");
  }

  private get starts(): Collection<StartsDoc> {
    return this.db.collection<StartsDoc>("sandbox_starts");
  }

  async init(): Promise<void> {
    // The _id is the name or the sandbox; besides, placements are counted per runner and listed per agent
    await this.placements.createIndex({ runner: 1 });
    await this.placements.createIndex({ agent: 1 });
    // Counted per runner over every tenant
    if (this.opts.everyPlacement) await this.opts.everyPlacement.collection("sandbox_placements").createIndex({ runner: 1 });
  }

  async list(): Promise<RunnerRecord[]> {
    return (await this.runners.find({}).sort({ _id: 1 }).toArray()).map(stripRunner);
  }

  async get(name: string): Promise<RunnerRecord | null> {
    const doc = await this.runners.findOne({ _id: name });
    return doc ? stripRunner(doc) : null;
  }

  /** Creates a runner; false when the name is taken */
  async create(runner: Omit<RunnerRecord, "rev">): Promise<boolean> {
    try {
      await this.runners.insertOne({ _id: runner.name, ...runner, rev: 1 });
      return true;
    } catch (err) {
      if ((err as { code?: number }).code === 11000) return false;
      throw err;
    }
  }

  /** Changes a runner that is still at `rev`; null when it is gone or changed meanwhile */
  async update(
    name: string,
    rev: number,
    set: Partial<Omit<RunnerRecord, "name" | "rev" | "created_at" | "created_by">>,
    unset: Array<keyof RunnerRecord> = [],
  ): Promise<RunnerRecord | null> {
    const res = await this.runners.findOneAndUpdate(
      { _id: name, rev },
      { $set: set, $inc: { rev: 1 }, ...(unset.length > 0 ? { $unset: Object.fromEntries(unset.map((k) => [k, ""])) } : {}) },
      { returnDocument: "after" },
    );
    return res ? stripRunner(res) : null;
  }

  async delete(name: string, rev: number): Promise<boolean> {
    return (await this.runners.deleteOne({ _id: name, rev })).deletedCount === 1;
  }

  async placement(id: string): Promise<Placement | null> {
    const doc = await this.placements.findOne({ _id: id });
    return doc ? placementOf(doc) : null;
  }

  /** Placements by runner, agent (one, or any of a list) and scope */
  async placementsOf(filter: { runner?: string; agent?: string | readonly string[]; scope?: "agent" | "run" } = {}, limit = 10_000): Promise<Placement[]> {
    const { agent, ...rest } = filter;
    const query = { ...rest, ...(agent === undefined ? {} : typeof agent === "string" ? { agent } : { agent: { $in: [...agent] } }) };
    return (await this.placements.find(query).sort({ _id: 1 }).limit(limit).toArray()).map(placementOf);
  }

  /** The sandboxes placed on a runner: by every tenant where the store sees them all */
  async countOn(runner: string): Promise<number> {
    if (this.opts.everyPlacement) return this.opts.everyPlacement.collection("sandbox_placements").countDocuments({ runner });
    return this.placements.countDocuments({ runner });
  }

  /** The sandboxes of this store's tenant placed on a runner; with `agents` only theirs (a token limited to groups) */
  async countOwnOn(runner: string, agents?: readonly string[]): Promise<number> {
    return this.placements.countDocuments({ runner, ...(agents ? { agent: { $in: [...agents] } } : {}) });
  }

  /**
   * The agents of every tenant whose sandbox or a trigger's names a runner: a runner stays
   * while any names it. From the database seen whole; archived agents name none
   */
  async agentsNaming(runner: string): Promise<RunnerUser[]> {
    const db = this.opts.runners ?? this.db;
    const docs = await db
      .collection<{ name: string; tenant?: string; spec?: { sandbox?: { runners?: string[] }; triggers?: Array<{ id?: string; sandbox?: { runners?: string[] } }> } }>("agents")
      .find(
        { archived_at: { $exists: false }, $or: [{ "spec.sandbox.runners": runner }, { "spec.triggers.sandbox.runners": runner }] },
        { projection: { name: 1, [TENANT_FIELD]: 1, "spec.sandbox.runners": 1, "spec.triggers.id": 1, "spec.triggers.sandbox.runners": 1 } },
      )
      .toArray();
    return docs.map((d) => ({
      tenant: d.tenant ?? DEFAULT_TENANT,
      agent: d.name,
      triggers: (d.spec?.triggers ?? []).filter((tr) => (tr.sandbox?.runners ?? []).includes(runner)).map((tr) => String(tr.id ?? "")),
    }));
  }

  /**
   * Holds a sandbox's start against the tenant's cap on running sandboxes (max_sandboxes), in one step for every
   * core process: granted while the sandboxes running and the starts held, each once, stay
   * below the cap. A start is held until it runs (then a little longer) or fails; one whose process died lapses
   */
  async holdStart(id: string, running: readonly string[], max: number, holdMs: number, now: number): Promise<{ granted: boolean; count: number }> {
    const doc = await this.starts.findOneAndUpdate(
      { _id: STARTS_ID },
      [
        // The starts still held, without this one's own (asked again)
        { $set: { held: { $filter: { input: { $ifNull: ["$held", []] }, as: "h", cond: { $and: [{ $gt: ["$$h.until", now] }, { $ne: ["$$h.id", { $literal: id }] }] } } } } },
        { $set: { count: { $size: { $setUnion: [{ $map: { input: "$held", as: "h", in: "$$h.id" } }, { $literal: [...running] }] } } } },
        { $set: { granted: { $lt: ["$count", max] } } },
        { $set: { held: { $cond: ["$granted", { $concatArrays: ["$held", [{ id: { $literal: id }, until: now + holdMs }]] }, "$held"] } } },
      ],
      { upsert: true, returnDocument: "after" },
    );
    return { granted: doc?.granted === true, count: doc?.count ?? running.length };
  }

  /** A held start that runs now: held `ms` more, until every look at the runners sees it */
  async settleStart(id: string, ms: number, now: number): Promise<void> {
    await this.starts.updateOne({ _id: STARTS_ID, "held.id": id }, { $set: { "held.$.until": now + ms } });
  }

  /** A held start that failed: its place is free again */
  async releaseStart(id: string): Promise<void> {
    await this.starts.updateOne({ _id: STARTS_ID }, { $pull: { held: { id } } });
  }

  /** The runners this store's sandboxes are placed on */
  async runnersUsed(): Promise<string[]> {
    return (await this.placements.distinct("runner")).map(String);
  }

  /** Remembers where a sandbox lives; when another process placed it first, its placement wins and comes back */
  async place(p: Placement): Promise<Placement> {
    const { id, ...rest } = p;
    try {
      await this.placements.insertOne({ _id: id, ...rest });
      return p;
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      return (await this.placement(id)) ?? p;
    }
  }

  /** Moves a sandbox's placement from one runner to another (a run's sandbox after its runner failed); what holds afterwards */
  async move(id: string, from: string, to: string, at: string): Promise<Placement | null> {
    await this.placements.updateOne({ _id: id, runner: from }, { $set: { runner: to, at } });
    return this.placement(id);
  }

  /** Forgets where a sandbox lived (removed, or reset); with `runner` only while it is still placed there */
  async forget(id: string, runner?: string): Promise<boolean> {
    return (await this.placements.deleteOne({ _id: id, ...(runner ? { runner } : {}) })).deletedCount === 1;
  }
}

function stripRunner(doc: RunnerDoc): RunnerRecord {
  // A record that an older version's move to tenants stamped with a tenant keeps no trace of it: runners are no tenant's
  const { _id: _ignored, tenant: _tenant, ...rest } = doc as RunnerDoc & { tenant?: unknown };
  return rest;
}

function placementOf(doc: PlacementDoc): Placement {
  const { _id, ...rest } = doc;
  return { id: _id, ...rest };
}

/**
 * What is wrong with a runner's address, or null: https, or plain http only inside a private network (a name without
 * a dot as in a compose network, localhost, a loopback, private or shared address, a name under .internal, .local,
 * .lan or .home.arpa), since the token goes with every request; no login in it, no query, no fragment
 */
export function runnerUrlProblem(raw: string): "invalid" | "credentials" | "https" | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "invalid";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "invalid";
  if (url.search || url.hash || !url.hostname) return "invalid";
  if (url.username || url.password) return "credentials";
  if (url.protocol === "http:" && !privateHost(url.hostname)) return "https";
  return null;
}

/** A host inside a private network: where a token may go over plain http */
function privateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (host.includes(":")) return host === "::1" || /^f[cd][0-9a-f]{2}:/.test(host);
  if (!host.includes(".")) return true;
  return [".internal", ".local", ".lan", ".home.arpa"].some((suffix) => host.endsWith(suffix));
}
