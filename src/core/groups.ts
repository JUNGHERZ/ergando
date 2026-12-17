// Groups: one level below the tenant. Agents, sources, external MCP
// servers, vaults and memory stores belong to one group of their tenant; a
// client token may be limited to some groups (its scope, src/core/token-scope.ts)
// and then sees and changes only what is in them (src/api/group-access.ts).
//
//   groups   one document per group: its id (a name, fixed), its display name,
//            who made and renamed it
//
// Every tenant has the group "default". It needs no document: what was there
// before groups, and every document without a group field, is in it, and its
// document only holds a new display name. The group of a thing is the field
// `group` of its own document (agents, sources, mcp_servers, vaults,
// memory_stores), read by its store; an agent uses only what is in its own
// group (src/registry/narrow.ts checks it when the agent is saved, the runner
// when it runs).

import { MongoServerError, type Collection, type Db, type Filter } from "mongodb";
import { NAME_RE } from "../registry/names.js";

export const DEFAULT_GROUP = "default";

/** The collections whose documents belong to a group */
export const GROUPED = ["agents", "sources", "mcp_servers", "vaults", "memory_stores"] as const;
export type GroupedKind = (typeof GROUPED)[number];

/** At most this many groups a token can be limited to */
export const MAX_TOKEN_GROUPS = 20;

export interface GroupDoc {
  _id: string;
  /** The display name; the default group without one is called by the caller's language */
  name?: string;
  created_at: string;
  created_by: string;
  updated_at?: string;
  updated_by?: string;
}

export interface GroupRow {
  id: string;
  /** null: the default group without a name of its own (the API names it in the caller's language) */
  name: string | null;
  created_at: string | null;
  created_by: string | null;
  updated_at?: string;
  updated_by?: string;
}

/** The group of a stored document: its field, or the default group for one from before groups */
export function groupOfDoc(doc: { group?: unknown } | null | undefined): string {
  return typeof doc?.group === "string" && doc.group.length > 0 ? doc.group : DEFAULT_GROUP;
}

/** A query for the documents in some groups; the default group takes those without the field */
export function inGroups(groups: readonly string[]): Filter<{ group?: string }> {
  const list = [...groups];
  return list.includes(DEFAULT_GROUP) ? { $or: [{ group: { $in: list } }, { group: { $exists: false } }] } : { group: { $in: list } };
}

/** Whether a string can be a group's id: a name like an agent's */
/**
 * The vault the secrets of a group's things go to when nobody names one (the forms' typed passwords and keys, an
 * OAuth login's entry, the assistant's proposals): the base name in the default group, base-<group> in another, so
 * a token limited to that group reaches it
 */
export function groupVault(base: string, group: string): string {
  return group === DEFAULT_GROUP ? base : `${base}-${group}`.slice(0, 64).replace(/-+$/, "");
}

export function isGroupId(id: unknown): id is string {
  return typeof id === "string" && id.length <= 64 && NAME_RE.test(id);
}

export class GroupError extends Error {
  constructor(
    readonly code: "exists" | "unknown" | "default" | "in_use",
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

function toRow(doc: GroupDoc): GroupRow {
  return {
    id: doc._id,
    name: doc.name ?? null,
    created_at: doc.created_at || null,
    created_by: doc.created_by || null,
    ...(doc.updated_at ? { updated_at: doc.updated_at } : {}),
    ...(doc.updated_by ? { updated_by: doc.updated_by } : {}),
  };
}

const DEFAULT_ROW: GroupRow = { id: DEFAULT_GROUP, name: null, created_at: null, created_by: null };

export class GroupStore {
  constructor(
    private readonly db: Db,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  private get groups(): Collection<GroupDoc> {
    return this.db.collection<GroupDoc>("groups");
  }

  private things(kind: GroupedKind): Collection<{ _id: string; group?: string; archived_at?: unknown }> {
    return this.db.collection<{ _id: string; group?: string; archived_at?: unknown }>(kind);
  }

  /** Every group of the tenant, the default group first */
  async list(): Promise<GroupRow[]> {
    const docs = await this.groups.find({}).sort({ _id: 1 }).toArray();
    const own = docs.find((d) => d._id === DEFAULT_GROUP);
    return [own ? toRow(own) : DEFAULT_ROW, ...docs.filter((d) => d._id !== DEFAULT_GROUP).map(toRow)];
  }

  async get(id: string): Promise<GroupRow | null> {
    const doc = await this.groups.findOne({ _id: id });
    if (doc) return toRow(doc);
    return id === DEFAULT_GROUP ? DEFAULT_ROW : null;
  }

  async exists(id: string): Promise<boolean> {
    return (await this.get(id)) !== null;
  }

  async create(id: string, name: string, by: string): Promise<GroupRow> {
    if (id === DEFAULT_GROUP) throw new GroupError("exists", `Die Gruppe ${id} gibt es schon`, { group: id });
    const doc: GroupDoc = { _id: id, name, created_at: this.clock().toISOString(), created_by: by };
    try {
      await this.groups.insertOne(doc);
    } catch (err) {
      if (err instanceof MongoServerError && err.code === 11000) throw new GroupError("exists", `Die Gruppe ${id} gibt es schon`, { group: id });
      throw err;
    }
    return toRow(doc);
  }

  /** A new display name; the default group gets its document now */
  async rename(id: string, name: string, by: string): Promise<GroupRow> {
    const at = this.clock().toISOString();
    if (id === DEFAULT_GROUP) {
      await this.groups.updateOne({ _id: id }, { $set: { name, updated_at: at, updated_by: by }, $setOnInsert: { created_at: "", created_by: "" } }, { upsert: true });
    } else {
      const res = await this.groups.updateOne({ _id: id }, { $set: { name, updated_at: at, updated_by: by } });
      if (res.matchedCount === 0) throw new GroupError("unknown", `Die Gruppe ${id} gibt es nicht`, { group: id });
    }
    return (await this.get(id))!;
  }

  /**
   * What is in a group, by kind: agents and vaults in the trash do not count (they go to the default group when
   * the group goes), at most `limit` names per kind
   */
  async contents(id: string, limit = 20): Promise<Record<GroupedKind, string[]>> {
    const out = {} as Record<GroupedKind, string[]>;
    for (const kind of GROUPED) {
      const live = kind === "agents" || kind === "vaults" ? { archived_at: { $exists: false } } : {};
      const docs = await this.things(kind)
        .find({ ...inGroups([id]), ...live } as Filter<{ _id: string; group?: string; archived_at?: unknown }>, { projection: { _id: 1 } })
        .sort({ _id: 1 })
        .limit(limit)
        .toArray();
      out[kind] = docs.map((d) => d._id);
    }
    return out;
  }

  /**
   * Deletes an empty group. What is in the trash of it (archived agents and vaults) goes to the default group, so
   * that it never comes back in a group of the same id made later.
   */
  async remove(id: string): Promise<boolean> {
    if (id === DEFAULT_GROUP) throw new GroupError("default", "Die Standard-Gruppe bleibt", { group: id });
    const contents = await this.contents(id, 5);
    if (GROUPED.some((k) => contents[k].length > 0)) throw new GroupError("in_use", `In der Gruppe ${id} ist noch etwas`, { group: id, contents });
    for (const kind of GROUPED) await this.things(kind).updateMany({ group: id }, { $set: { group: DEFAULT_GROUP } });
    const res = await this.groups.deleteOne({ _id: id });
    return res.deletedCount === 1;
  }

  /** The group of one thing; null when there is no such thing */
  async groupOf(kind: GroupedKind, name: string): Promise<string | null> {
    const doc = await this.things(kind).findOne({ _id: name }, { projection: { _id: 1, group: 1 } });
    return doc ? groupOfDoc(doc) : null;
  }

  /** The names of the things of a kind in some groups, those in the trash included */
  async namesIn(kind: GroupedKind, groups: readonly string[]): Promise<string[]> {
    const docs = await this.things(kind)
      .find(inGroups(groups) as Filter<{ _id: string; group?: string; archived_at?: unknown }>, { projection: { _id: 1 } })
      .toArray();
    return docs.map((d) => d._id);
  }

  /** Moves a thing into another group (the checks are the caller's) */
  async move(kind: GroupedKind, name: string, group: string): Promise<boolean> {
    const res = await this.things(kind).updateOne({ _id: name }, { $set: { group } });
    return res.matchedCount === 1;
  }
}
