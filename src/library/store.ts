// Skills libraries in MongoDB, collection `skill_libraries`:
// one document per library with its spec (kind, params, interval), who saved
// it, the state of its last sync (when, how it went, what became of each
// entry) and a lease, so that two processes never sync the same library at
// once. The lease carries a token: the sync renews it while it works, and its
// writes to bundles and its result go through only while the token is still
// the library's. The bundles a sync makes live in the registry
// (skills, skill_versions) with their origin; this collection only describes
// the libraries.

import { randomUUID } from "node:crypto";
import type { Collection, Db } from "mongodb";
import { fromZod, type RegistryIssue } from "../registry/issues.js";
import type { LibraryLease, SaveOrigin } from "../registry/store.js";
import type { Text } from "../i18n/said.js";
import { durationMs, SkillLibrary } from "./schema.js";

/** What became of an entry in a sync */
export type EntryAction = "created" | "updated" | "unchanged" | "released" | "withdrawn" | "skipped" | "issue";

export const ENTRY_ACTIONS: readonly EntryAction[] = ["created", "updated", "unchanged", "released", "withdrawn", "skipped", "issue"];

export interface LibraryEntryState {
  /** The entry's ID in the library (a Notion page) */
  entry: string;
  /** The bundle name the entry gives */
  name: string;
  url?: string;
  status: string | null;
  released: boolean;
  version: string | null;
  action: EntryAction;
  /** The bundle's version after the sync */
  bundle_version?: number;
  /** Why the entry was not synchronised, said in the caller's language */
  issue?: Text;
}

export interface LibrarySync {
  at: string;
  ms: number;
  /** false: the library could not be read at all (token, access, a property missing); entries are those of the sync before */
  ok: boolean;
  error?: Text;
  counts: Record<EntryAction, number>;
  entries: LibraryEntryState[];
  /** Bundles of the library whose entries are gone, withdrawn by this sync */
  gone: string[];
  /** Whether the library was read completely (a very large one is read in part, and nothing is withdrawn as gone) */
  complete: boolean;
}

export interface LibraryRecord {
  name: string;
  spec: SkillLibrary;
  created_at: string;
  updated_at: string;
  by?: SaveOrigin;
  sync: LibrarySync | null;
}

interface LibraryDoc extends LibraryRecord {
  _id: string;
  /** A sync at work: by which process, until when, and the token of this one hold */
  lease?: { owner: string; until: Date; token?: string } | null;
}

export function zeroCounts(): Record<EntryAction, number> {
  return { created: 0, updated: 0, unchanged: 0, released: 0, withdrawn: 0, skipped: 0, issue: 0 };
}

function toRecord({ _id, lease: _lease, ...rest }: LibraryDoc): LibraryRecord {
  return { ...rest, sync: rest.sync ?? null };
}

export function parseLibrary(input: unknown): { ok: true; value: SkillLibrary } | { ok: false; issues: RegistryIssue[] } {
  const result = SkillLibrary.safeParse(input, { reportInput: true });
  return result.success ? { ok: true, value: result.data } : { ok: false, issues: fromZod(result.error.issues) };
}

/** When a library is due next: after its interval since the last sync; at once before its first */
export function nextSync(record: Pick<LibraryRecord, "spec" | "sync" | "created_at">): string | null {
  if (!record.spec.enabled) return null;
  // Never synced: due since it was created, so the next look of the daemon takes it
  if (!record.sync) return record.created_at;
  return new Date(Date.parse(record.sync.at) + durationMs(record.spec.interval)).toISOString();
}

export class LibraryStore {
  constructor(private readonly db: Db) {}

  private get col(): Collection<LibraryDoc> {
    return this.db.collection<LibraryDoc>("skill_libraries");
  }

  async init(): Promise<void> {
    await this.col.createIndex({ "spec.kind": 1 });
  }

  async list(): Promise<LibraryRecord[]> {
    return (await this.col.find({}).sort({ _id: 1 }).toArray()).map(toRecord);
  }

  async get(name: string): Promise<LibraryRecord | null> {
    const doc = await this.col.findOne({ _id: name });
    return doc ? toRecord(doc) : null;
  }

  /** A new library; false when the name is taken */
  async create(spec: SkillLibrary, by?: SaveOrigin): Promise<LibraryRecord | null> {
    const now = new Date().toISOString();
    const doc: LibraryDoc = { _id: spec.name, name: spec.name, spec, created_at: now, updated_at: now, ...(by ? { by } : {}), sync: null, lease: null };
    try {
      await this.col.insertOne(doc);
    } catch (err) {
      if ((err as { code?: number }).code === 11000) return null;
      throw err;
    }
    return toRecord(doc);
  }

  /** Replaces the spec; null when there is no such library. The last sync stays (it says what is there now) */
  async update(name: string, spec: SkillLibrary, by?: SaveOrigin): Promise<{ record: LibraryRecord; changed: boolean } | null> {
    const current = await this.col.findOne({ _id: name });
    if (!current) return null;
    if (JSON.stringify(current.spec) === JSON.stringify(spec)) return { record: toRecord(current), changed: false };
    const now = new Date().toISOString();
    const doc = await this.col.findOneAndUpdate({ _id: name }, { $set: { spec, updated_at: now, ...(by ? { by } : {}) } }, { returnDocument: "after" });
    return doc ? { record: toRecord(doc), changed: true } : null;
  }

  async delete(name: string): Promise<boolean> {
    return (await this.col.deleteOne({ _id: name })).deletedCount === 1;
  }

  /**
   * Takes the library for a sync, with a token of its own: busy while another
   * sync holds it, null when it does not exist. A lease that ran out is taken
   * over; the sync that held it can then write nothing more.
   */
  async claim(name: string, owner: string, ms: number): Promise<{ record: LibraryRecord; lease: LibraryLease } | "busy" | null> {
    const now = new Date();
    const token = randomUUID();
    const doc = await this.col.findOneAndUpdate(
      { _id: name, $or: [{ lease: null }, { lease: { $exists: false } }, { "lease.until": { $lt: now } }] },
      { $set: { lease: { owner, until: new Date(now.getTime() + ms), token } } },
      { returnDocument: "after" },
    );
    if (doc) return { record: toRecord(doc), lease: { library: name, token, ms } };
    return (await this.col.countDocuments({ _id: name }, { limit: 1 })) > 0 ? "busy" : null;
  }

  /** Extends the lease while the sync works; false when it was lost (another sync took the library over) */
  async renew(lease: LibraryLease): Promise<boolean> {
    const res = await this.col.updateOne({ _id: lease.library, "lease.token": lease.token }, { $set: { "lease.until": new Date(Date.now() + lease.ms) } });
    return res.matchedCount === 1;
  }

  /** Keeps the result and lets go of the library; false (nothing kept) when the lease was lost */
  async finish(lease: LibraryLease, sync: LibrarySync): Promise<boolean> {
    const res = await this.col.updateOne({ _id: lease.library, "lease.token": lease.token }, { $set: { sync, lease: null } });
    return res.matchedCount === 1;
  }

  /** The libraries due for a sync now, by name */
  async due(now: Date): Promise<string[]> {
    const docs = await this.col.find({ "spec.enabled": true }).toArray();
    return docs
      .filter((d) => {
        const next = nextSync(toRecord(d));
        const leased = d.lease && d.lease.until > now;
        return next !== null && Date.parse(next) <= now.getTime() && !leased;
      })
      .map((d) => d._id);
  }
}
