// The memory: stores of files that agents keep across runs, such as rules a
// human fills in ahead and notes an agent takes for itself. A store has a
// name and a description (it stands in the system prompt of every agent that
// binds the store); an agent binds stores to read or to write (`memory` in
// its document). Every file has a path, its content, a version and where that
// version came from: a run of an agent, or someone through the API (REST,
// MCP, the web UI). A write names the version it changes and fails as a
// conflict when another one came in between; every version stays for the
// audit. Writing happens in a transaction, so the file and its history never
// part.
//
// A store may name the agents that bind it and how far (`access`), a version
// can be gone back to (a revert writes its content as a new version) or
// redacted (its content replaced by a marker that says why, by whom and when;
// hash, size and origin stay), and the history is thinned by the store's
// retention: the newest versions whole, older ones one a day, then one a week,
// nothing past the retention days but the current version.

import { createHash, randomUUID } from "node:crypto";
import { Binary, MongoServerError, type ClientSession, type Collection, type Db, type MongoClient } from "mongodb";
import { NAME_MAX, NAME_RE } from "../registry/names.js";
import { DEFAULT_GROUP, groupOfDoc } from "./groups.js";
import { maybe, rowLine, type RowLine } from "./row-lines.js";

export type MemoryAccess = "read" | "write";

export interface MemoryBinding {
  store: string;
  access: MemoryAccess;
}

/**
 * Who wrote a version: a run of an agent, or someone through the API (REST, MCP, the web UI or the assistant); a
 * revert names the version it went back to
 */
export type MemoryOrigin = { kind: "run"; run: string; agent: string } | { kind: "api"; via: MemoryDoor; who: string; revert_of?: number };

/**
 * Which agents may bind a store, and at most how. A store without one is open to every agent; with one, an agent
 * not on it binds nothing there, and one listed to read never writes
 */
export type MemoryAccessMap = Record<string, MemoryAccess>;
/** At most this many agents on a store's access list */
export const MEMORY_ACCESS_MAX = 200;

/** How long a store keeps the history of its files: the newest `keep` versions whole, nothing older than `days` but the current one */
export interface MemoryRetention {
  keep: number;
  days: number;
}
/** What a store without a retention of its own keeps */
export const MEMORY_RETENTION_DEFAULT: Readonly<MemoryRetention> = { keep: 20, days: 90 };
export const MEMORY_RETENTION_MAX_KEEP = 1000;
export const MEMORY_RETENTION_MAX_DAYS = 3650;
/** Past the versions kept whole, one a day stays up to this age, then one a week */
export const MEMORY_THIN_DAILY_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** A version whose content was replaced by a marker: why, by whom, through which door, when */
export interface MemoryRedaction {
  reason: string;
  who: string;
  via: MemoryDoor;
  at: string;
}
/** The most a redaction's reason holds */
export const MEMORY_REDACT_REASON_MAX = 500;

/** The most one file holds */
export const MEMORY_FILE_MAX_BYTES = 256 * 1024;
/** The most one store holds, in files and in bytes (the current versions) */
export const MEMORY_STORE_MAX_FILES = 1000;
export const MEMORY_STORE_MAX_BYTES = 10 * 1024 * 1024;
/** How deep paths go */
export const MEMORY_MAX_DEPTH = 8;

/** A part of a path: letters, digits, `_`, `.` and `-`, never starting with a dot (no `..`, no hidden files) */
const SEGMENT_RE = /^[\p{L}\p{N}_][\p{L}\p{N}._-]{0,99}$/u;

export type MemoryErrorCode =
  | "unknown_store"
  | "bad_store"
  | "exists"
  | "bad_path"
  | "not_found"
  | "conflict"
  | "version_required"
  | "too_large"
  | "store_full"
  | "path_clash"
  /** The version was redacted: its content is gone */
  | "redacted"
  /** The version is a deletion: it has no content to go back to or redact */
  | "no_content"
  /** A new store needs its description */
  | "description_required";

/** What the memory refuses, said so that the writer can act on it */
export class MemoryError extends Error {
  constructor(
    readonly code: MemoryErrorCode,
    message: string,
    readonly params: Record<string, string | number> = {},
  ) {
    super(message);
    this.name = "MemoryError";
  }
}

/** A path as the memory keeps it: relative, NFC, parts checked; throws MemoryError otherwise */
export function memoryPath(raw: unknown): string {
  const text = typeof raw === "string" ? raw.normalize("NFC").trim() : "";
  const path = text.replace(/^\.\/+/, "");
  const parts = path.split("/");
  if (!path || path.startsWith("/") || parts.length > MEMORY_MAX_DEPTH || parts.some((p) => !SEGMENT_RE.test(p) || Buffer.byteLength(p, "utf8") > 200)) {
    throw new MemoryError(
      "bad_path",
      `Kein gültiger Pfad im Gedächtnis: „${text.slice(0, 120)}“ (relativ, höchstens ${MEMORY_MAX_DEPTH} Ebenen, Teile aus Buchstaben, Ziffern, _ . -, nicht mit einem Punkt beginnend)`,
      { path: text.slice(0, 120) },
    );
  }
  return path;
}

/** Whether a path is one the memory keeps exactly as it is written (no whitespace trimmed, NFC, every part allowed) */
export function isMemoryPath(raw: string): boolean {
  try {
    return memoryPath(raw) === raw;
  } catch {
    return false;
  }
}

/**
 * A store's name: as the registry's other names, lowercase letters, digits and
 * single hyphens. Never a "/": a file's id is `<store>/<path>`, and a store
 * named like another's folder would reach that store's files.
 */
export function isStoreName(name: unknown): name is string {
  return typeof name === "string" && name.length <= NAME_MAX && NAME_RE.test(name);
}

export function sha256(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** The doors a person writes the memory through: REST, MCP, the web UI, or the assistant in it */
export type MemoryDoor = "rest" | "mcp" | "ui" | "assistant";

const door = (via: MemoryDoor): string =>
  via === "ui" ? "die Oberfläche" : via === "mcp" ? "MCP" : via === "assistant" ? "den Assistenten" : "REST";

/**
 * What a redacted version holds instead of its content: the word every reader sees, the reason,
 * who and when. German, like a run's texts: agents read it where the file was.
 */
export function redactionMarker(r: { reason: string; who: string; via: MemoryDoor; at: Date }): string {
  return `[geschwärzt] Grund: ${r.reason} · von ${r.who} über ${door(r.via)} · am ${r.at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** An access list as given (agent names, read or write), or why not; null takes the list away */
export function accessMapOf(raw: unknown): MemoryAccessMap | null {
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new MemoryError("bad_store", "Die Zugriffsliste ist ein Objekt aus Agentennamen und read oder write");
  const out: MemoryAccessMap = {};
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MEMORY_ACCESS_MAX) throw new MemoryError("bad_store", `Höchstens ${MEMORY_ACCESS_MAX} Agenten auf der Zugriffsliste`);
  for (const [agent, access] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!isStoreName(agent) || (access !== "read" && access !== "write")) throw new MemoryError("bad_store", `Kein gültiger Eintrag der Zugriffsliste: ${agent.slice(0, 80)}`);
    out[agent] = access;
  }
  return out;
}

const sameAccess = (a: MemoryAccessMap | null | undefined, b: MemoryAccessMap | null | undefined): boolean =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The bindings an access list leaves an agent: a store that names it at most as far as it names it,
 * one that does not name it none; a store without a list (or not known here) as bound
 */
export function narrowByAccess(agent: string, bindings: readonly MemoryBinding[], lists: ReadonlyMap<string, MemoryAccessMap | undefined>): MemoryBinding[] {
  return bindings.flatMap((b) => {
    const list = lists.get(b.store);
    if (!list) return [{ ...b }];
    const granted = Object.hasOwn(list, agent) ? list[agent] : undefined;
    if (!granted) return [];
    return [{ store: b.store, access: b.access === "write" && granted === "write" ? ("write" as const) : ("read" as const) }];
  });
}

/** The UTC day of a time, and the Monday of its ISO week: the buckets the history is thinned by */
function dayKey(t: number): string {
  return new Date(t).toISOString().slice(0, 10);
}
function weekKey(t: number): string {
  const d = new Date(t);
  const monday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - ((d.getUTCDay() + 6) % 7) * DAY_MS;
  return new Date(monday).toISOString().slice(0, 10);
}

/**
 * Which versions of a file the retention removes, given newest first: the current one always
 * stays; any other older than `days` goes; of the rest the newest `keep` (the current one counted) stay whole;
 * past them one version stays per UTC day for versions up to 30 days old, one per ISO week for older ones, the
 * newest of each, a day or week already holding a version that stays keeping no other.
 */
export function thinVersions(versions: ReadonlyArray<{ version: number; at: Date }>, current: number, retention: MemoryRetention, now: Date): number[] {
  const cutoff = now.getTime() - retention.days * DAY_MS;
  const daily = now.getTime() - Math.min(MEMORY_THIN_DAILY_DAYS, retention.days) * DAY_MS;
  const remove: number[] = [];
  const held = new Set<string>();
  let whole = 0;
  for (const v of [...versions].sort((a, b) => b.version - a.version)) {
    const t = v.at.getTime();
    const bucket = t >= daily ? `d${dayKey(t)}` : `w${weekKey(t)}`;
    if (v.version === current) {
      whole += 1;
      held.add(bucket);
      continue;
    }
    if (t < cutoff) remove.push(v.version);
    else if (whole < retention.keep) {
      whole += 1;
      held.add(bucket);
    } else if (held.has(bucket)) remove.push(v.version);
    else held.add(bucket);
  }
  return remove.sort((a, b) => a - b);
}

interface StoreDoc {
  _id: string;
  description: string;
  /** Its group in the tenant (src/core/groups.ts); absent: "default" */
  group?: string;
  created_at: Date;
  created_by: string;
  updated_at?: Date;
  updated_by?: string;
  /**
   * Its current files and their bytes, changed in the same transaction as a
   * file: two writers at once meet on this document, so neither goes past
   * the store's bounds. A store from before 0.5.4 gets them at init.
   */
  files?: number;
  bytes?: number;
  /** Which agents may bind it and how far; absent: every agent */
  access?: MemoryAccessMap;
  /** How long its history stays; absent: MEMORY_RETENTION_DEFAULT */
  retention?: MemoryRetention;
  /** When its history was last thinned, by the daemon or memory.compact */
  compacted_at?: Date;
}

/** A redaction as the database keeps it */
interface RedactionDoc {
  reason: string;
  who: string;
  via: MemoryDoor;
  at: Date;
}

const redactionRow = (r: RedactionDoc): MemoryRedaction => ({ reason: r.reason, who: r.who, via: r.via, at: r.at.toISOString() });

interface FileDoc {
  /** `<store>/<path>` */
  _id: string;
  store: string;
  path: string;
  version: number;
  sha256: string;
  size: number;
  content?: Binary;
  updated_at: Date;
  by: MemoryOrigin;
  /** Deleted: the path keeps its count, so a file made anew goes on from it */
  deleted?: true;
  /** Its version was redacted: the content is the marker, sha256 and size are the marker's */
  redacted?: RedactionDoc;
}

interface VersionDoc {
  /** `<store>/<path>@<version>` */
  _id: string;
  store: string;
  path: string;
  version: number;
  sha256: string;
  size: number;
  content?: Binary;
  at: Date;
  by: MemoryOrigin;
  deleted?: true;
  /** Redacted: the content is the marker; sha256 and size stay the original's, for the audit */
  redacted?: RedactionDoc;
}

/** A run that read a version with memory.read: a redaction finds its log there */
interface ReadDoc {
  /** `<store>/<path>@<version>#<run>` */
  _id: string;
  store: string;
  path: string;
  version: number;
  run: string;
  agent: string;
  /** Its latest read: a run writes on a version redacted since only after reading the marker */
  at: Date;
  /**
   * The read calls whose result is not yet in the run's log, by readCallKey: a redaction waits for
   * them and then scrubs the run again; the runner takes a call out once its result is written (readLogged)
   */
  open?: string[];
}

/** The key of a read call while its result is on its way into the run's log: the run, a thread's id, the call */
export function readCallKey(run: string, thread: string | undefined, call: string): string {
  return `${run}#${thread ? `${thread}:` : ""}${call}`;
}

export interface MemoryStoreRow {
  name: string;
  description: string;
  /** Its group in the tenant */
  group: string;
  created_at: string;
  created_by: string;
  updated_at?: string;
  updated_by?: string;
  /** Current files and their bytes */
  files: number;
  bytes: number;
  /** When a file was last written or deleted */
  last_write_at?: string;
  /** Which agents may bind it and how far; absent: every agent */
  access?: MemoryAccessMap;
  /** How long its history stays; `retention_default` when it is the default */
  retention: MemoryRetention;
  retention_default?: true;
  /** When its history was last thinned */
  compacted_at?: string;
}

/** A current file without its content: what a checkpoint compares */
export interface MemoryIndexRow {
  path: string;
  version: number;
  sha256: string;
  size: number;
}

export interface MemoryFileRow {
  store: string;
  path: string;
  version: number;
  size: number;
  sha256: string;
  updated_at: string;
  by: MemoryOrigin;
  /** The version was redacted: what it holds is the marker */
  redacted?: MemoryRedaction;
}

/**
 * A write that could not go in: a sandbox's file changed on a
 * version that another writer had replaced meanwhile. Its content stays here
 * until a person takes it over or discards it.
 */
interface ConflictDoc {
  _id: string;
  store: string;
  path: string;
  /** The version the sandbox had, and the one the memory held instead */
  base_version: number;
  current_version: number;
  /** What the run wrote; a deletion has none */
  content?: Binary;
  deleted?: true;
  sha256: string;
  size: number;
  at: Date;
  by: MemoryOrigin;
  resolved_at?: Date;
  resolved_by?: string;
  /** Taken over: the version it became */
  taken_version?: number;
  /** Why it is kept, when not because another writer came in between (see MemoryConflictCause) */
  cause?: MemoryConflictCause;
  /** It held the content of a version that was redacted: it holds the marker now */
  redacted?: RedactionDoc;
}

/**
 * Why a run's change is kept as a conflict other than for another writer in
 * between: the run could no longer write the store (`revoked`), its file had
 * no mirrored version to go on (`unmatched`), the memory has a folder
 * where the file is, or a file where its folder would be (`clash`), or the
 * version the sandbox's file was based on was redacted meanwhile (`redacted`):
 * a change on content that is gone never goes in unasked
 */
export type MemoryConflictCause = "revoked" | "unmatched" | "clash" | "redacted";

export interface MemoryConflictRow {
  id: string;
  store: string;
  path: string;
  base_version: number;
  current_version: number;
  size: number;
  deleted?: true;
  at: string;
  by: MemoryOrigin;
  resolved_at?: string;
  resolved_by?: string;
  taken_version?: number;
  cause?: MemoryConflictCause;
  redacted?: MemoryRedaction;
}

const conflictRow = (d: ConflictDoc): MemoryConflictRow => ({
  id: d._id,
  store: d.store,
  path: d.path,
  base_version: d.base_version,
  current_version: d.current_version,
  size: d.size,
  ...(d.deleted ? { deleted: true as const } : {}),
  at: d.at.toISOString(),
  by: d.by,
  ...(d.resolved_at ? { resolved_at: d.resolved_at.toISOString(), resolved_by: d.resolved_by ?? "" } : {}),
  ...(d.taken_version !== undefined ? { taken_version: d.taken_version } : {}),
  ...(d.cause ? { cause: d.cause } : {}),
  ...(d.redacted ? { redacted: redactionRow(d.redacted) } : {}),
});

export interface MemoryVersionRow {
  version: number;
  size: number;
  sha256: string;
  at: string;
  by: MemoryOrigin;
  deleted?: true;
  /** Redacted: its content is gone, sha256 and size are the original's */
  redacted?: MemoryRedaction;
}

const versionRow = (v: VersionDoc): MemoryVersionRow => ({
  version: v.version,
  size: v.size,
  sha256: v.sha256,
  at: v.at.toISOString(),
  by: v.by,
  ...(v.deleted ? { deleted: true as const } : {}),
  ...(v.redacted ? { redacted: redactionRow(v.redacted) } : {}),
});

/** What redacting a version would touch: the preview of memory.redact, and what the runs are scrubbed of */
export interface MemoryRedactPlan {
  version: MemoryVersionRow;
  /** It is the file's current version: the file holds the marker afterwards */
  current: boolean;
  /** The content as it is before (null: redacted already) */
  content: Buffer | null;
  /** The first runs that read it with memory.read (at most READERS_LISTED), and how many did */
  readers: string[];
  readers_total: number;
  /** The run that wrote it, and whether it read the version too (then it counts among the readers) */
  writer?: string;
  writer_read?: boolean;
  /** Conflicts holding the same content */
  conflicts: number;
  /** Other versions of the file with the same content: they keep it until redacted too */
  same_content: number[];
}

/** What thinning a store's history removes */
export interface MemoryCompactResult {
  store: string;
  retention: MemoryRetention;
  /** Removed or, in a dry run, to be removed */
  dry_run: boolean;
  /** Versions of files that stay, per path (at most COMPACT_LISTED paths listed) */
  versions: Array<{ path: string; versions: number[] }>;
  /** Deleted files gone whole, with how many versions they had */
  files: Array<{ path: string; versions: number }>;
  /** Resolved conflicts gone */
  conflicts: number;
  /** All versions removed, also those of files gone whole */
  total_versions: number;
  /** More paths than listed */
  truncated?: true;
}
/** How many paths a compaction's answer lists */
const COMPACT_LISTED = 200;
/** How many readers of a version a redaction's plan names (a heavily read version is never loaded whole) */
export const READERS_LISTED = 50;

/** The outcome of a write: a new version, or nothing to do (the same content is there) */
export interface MemoryWriteResult {
  file: MemoryFileRow;
  changed: boolean;
}

const fileRow = (d: FileDoc): MemoryFileRow => ({
  store: d.store,
  path: d.path,
  version: d.version,
  size: d.size,
  sha256: d.sha256,
  updated_at: d.updated_at.toISOString(),
  by: d.by,
  ...(d.redacted ? { redacted: redactionRow(d.redacted) } : {}),
});

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function originText(by: MemoryOrigin): string {
  if (by.kind === "run") return `Lauf ${by.run} (Agent ${by.agent})`;
  return `${by.who} über ${door(by.via)}${by.revert_of !== undefined ? `, zurück auf Version ${by.revert_of}` : ""}`;
}

/** Who wrote a version, as a row's line (since 0.11.7): originText's words in any language */
export function originLine(by: MemoryOrigin): RowLine {
  if (by.kind === "run") return rowLine("memory.by_run", { run: by.run, agent: by.agent });
  return rowLine("memory.by_person", { who: by.who, door: rowLine(`door.${by.via}`), revert: maybe(by.revert_of !== undefined, "memory.revert", { version: by.revert_of }) });
}

export class MemoryStore {
  constructor(
    private readonly client: MongoClient,
    private readonly db: Db,
    /** The clock versions, conflicts and the thinning go by (a test's fake one) */
    private readonly opts: { now?: () => Date } = {},
  ) {}

  private clock(): Date {
    return this.opts.now?.() ?? new Date();
  }

  /** The time by the memory's clock: what a read's time is compared with (a redaction's start) */
  now(): Date {
    return this.clock();
  }

  private get stores(): Collection<StoreDoc> {
    return this.db.collection<StoreDoc>("memory_stores");
  }

  private get files(): Collection<FileDoc> {
    return this.db.collection<FileDoc>("memory_files");
  }

  private get versions(): Collection<VersionDoc> {
    return this.db.collection<VersionDoc>("memory_versions");
  }

  private get conflictsCol(): Collection<ConflictDoc> {
    return this.db.collection<ConflictDoc>("memory_conflicts");
  }

  private get reads(): Collection<ReadDoc> {
    return this.db.collection<ReadDoc>("memory_reads");
  }

  async init(): Promise<void> {
    await this.files.createIndex({ store: 1, path: 1 }, { unique: true });
    await this.versions.createIndex({ store: 1, path: 1, version: -1 });
    await this.conflictsCol.createIndex({ store: 1, at: -1 });
    await this.reads.createIndex({ store: 1, path: 1, version: 1 });
    // The reads whose result is on its way into a run's log: few at any time, found by their call
    await this.reads.createIndex({ open: 1 }, { partialFilterExpression: { open: { $exists: true } } });
    // Stores from before their counters: counted once (a write meanwhile counts for itself, see change())
    for (const doc of await this.stores.find({ files: { $exists: false } }, { projection: { _id: 1 } }).toArray()) {
      const totals = await this.totals(doc._id);
      await this.stores.updateOne({ _id: doc._id, files: { $exists: false } }, { $set: totals });
    }
  }

  /** The current files of a store and their bytes, counted from the files themselves */
  private async totals(store: string, session?: ClientSession): Promise<{ files: number; bytes: number }> {
    const [t] = await this.files
      .aggregate<{ files: number; bytes: number }>(
        [{ $match: { store, deleted: { $exists: false } } }, { $group: { _id: null, files: { $sum: 1 }, bytes: { $sum: "$size" } } }],
        session ? { session } : {},
      )
      .toArray();
    return { files: t?.files ?? 0, bytes: t?.bytes ?? 0 };
  }

  /** A store's name as a lookup takes it: one that cannot be a store's is a store that is not there */
  private named(store: string): void {
    if (!isStoreName(store)) throw new MemoryError("unknown_store", `Den Store ${String(store).slice(0, 80)} gibt es nicht`, { store: String(store).slice(0, 80) });
  }

  /** A store's name as one that is made: refused unless it is a name like the registry's */
  private newName(store: string): void {
    if (!isStoreName(store)) {
      throw new MemoryError("bad_store", `Kein gültiger Name für einen Store: „${String(store).slice(0, 80)}“ (Kleinbuchstaben, Ziffern und einzelne Bindestriche, höchstens ${NAME_MAX} Zeichen)`, {
        store: String(store).slice(0, 80),
      });
    }
  }

  // ---------- Conflicts ----------

  /** A sandbox's change that met another version: kept with its content, open until a person decides */
  async recordConflict(opts: { store: string; path: string; base: number; current: number; content: Buffer | null; by: MemoryOrigin; cause?: MemoryConflictCause }): Promise<string> {
    this.named(opts.store);
    const id = randomUUID();
    await this.conflictsCol.insertOne({
      _id: id,
      store: opts.store,
      path: opts.path,
      base_version: opts.base,
      current_version: opts.current,
      ...(opts.content ? { content: new Binary(opts.content) } : { deleted: true as const }),
      sha256: opts.content ? sha256(opts.content) : "",
      size: opts.content?.length ?? 0,
      at: this.clock(),
      by: opts.by,
      ...(opts.cause ? { cause: opts.cause } : {}),
    });
    return id;
  }

  /** The conflicts of a store, newest first; open ones only, or all */
  async conflicts(store: string, opts: { open?: boolean; limit?: number } = {}): Promise<MemoryConflictRow[]> {
    await this.mustExist(store);
    const docs = await this.conflictsCol
      .find({ store, ...(opts.open ? { resolved_at: { $exists: false } } : {}) }, { projection: { content: 0 } })
      .sort({ at: -1 })
      .limit(Math.min(Math.max(1, opts.limit ?? 50), 500))
      .toArray();
    return docs.map(conflictRow);
  }

  /** One conflict with what the run wrote */
  async conflict(store: string, id: string): Promise<{ conflict: MemoryConflictRow; content: Buffer | null }> {
    this.named(store);
    const d = await this.conflictsCol.findOne({ _id: id, store });
    if (!d) throw new MemoryError("not_found", `Den Konflikt ${id} gibt es in ${store} nicht`, { store, path: id });
    return { conflict: conflictRow(d), content: d.content ? Buffer.from(d.content.buffer) : null };
  }

  /**
   * A person decides a conflict: `take` writes what the run wrote onto the
   * current version (or deletes the file), else it is discarded. Either way
   * the conflict is resolved; taking it over can meet yet another version.
   */
  async resolveConflict(store: string, id: string, opts: { take: boolean; by: MemoryOrigin; who: string }): Promise<{ conflict: MemoryConflictRow; file?: MemoryFileRow }> {
    const { conflict, content } = await this.conflict(store, id);
    if (conflict.resolved_at) return { conflict };
    // What it held was redacted: taking it over would write the marker; it can only be discarded
    if (opts.take && conflict.redacted) throw new MemoryError("redacted", `Der Konflikt ${id} hielt einen geschwärzten Inhalt; er lässt sich nur verwerfen`, { store, path: conflict.path });
    let file: MemoryFileRow | undefined;
    if (opts.take) {
      const current = await this.files.findOne({ _id: `${store}/${conflict.path}`, store });
      const live = current && !current.deleted ? current : null;
      const res = content ? await this.write(store, conflict.path, content, live?.version, opts.by) : live ? await this.remove(store, conflict.path, live.version, opts.by) : null;
      file = res?.file;
    }
    await this.conflictsCol.updateOne(
      { _id: id, resolved_at: { $exists: false } },
      { $set: { resolved_at: this.clock(), resolved_by: opts.who, ...(file && opts.take ? { taken_version: file.version } : {}) } },
    );
    return { conflict: (await this.conflict(store, id)).conflict, ...(file ? { file } : {}) };
  }

  /** Who a writer is, as a version names it */
  static describe(by: MemoryOrigin): string {
    return originText(by);
  }

  // ---------- Stores ----------

  async listStores(): Promise<MemoryStoreRow[]> {
    const docs = await this.stores.find({}, { projection: { _id: 1, description: 1, group: 1, created_at: 1, created_by: 1, updated_at: 1, updated_by: 1, access: 1, retention: 1, compacted_at: 1 } }).sort({ _id: 1 }).toArray();
    const totals = await this.files
      .aggregate<{ _id: string; files: number; bytes: number; last: Date }>([
        { $group: { _id: "$store", files: { $sum: { $cond: [{ $ifNull: ["$deleted", false] }, 0, 1] } }, bytes: { $sum: { $cond: [{ $ifNull: ["$deleted", false] }, 0, "$size"] } }, last: { $max: "$updated_at" } } },
      ])
      .toArray();
    const by = new Map(totals.map((t) => [t._id, t]));
    return docs.map((d) => {
      const t = by.get(d._id);
      return {
        name: d._id,
        description: d.description,
        group: groupOfDoc(d),
        created_at: d.created_at.toISOString(),
        created_by: d.created_by,
        ...(d.updated_at ? { updated_at: d.updated_at.toISOString(), updated_by: d.updated_by ?? "" } : {}),
        files: t?.files ?? 0,
        bytes: t?.bytes ?? 0,
        ...(t?.last ? { last_write_at: t.last.toISOString() } : {}),
        ...(d.access ? { access: { ...d.access } } : {}),
        retention: d.retention ? { keep: d.retention.keep, days: d.retention.days } : { ...MEMORY_RETENTION_DEFAULT },
        ...(d.retention ? {} : { retention_default: true as const }),
        ...(d.compacted_at ? { compacted_at: d.compacted_at.toISOString() } : {}),
      };
    });
  }

  async getStore(name: string): Promise<MemoryStoreRow | null> {
    return (await this.listStores()).find((s) => s.name === name) ?? null;
  }

  async storeNames(): Promise<Set<string>> {
    return new Set((await this.stores.find({}, { projection: { _id: 1 } }).toArray()).map((d) => d._id));
  }

  /** The descriptions of stores, for the system prompt; a store that is gone is left out */
  async descriptions(names: readonly string[]): Promise<Map<string, string>> {
    if (names.length === 0) return new Map();
    const docs = await this.stores.find({ _id: { $in: [...names] } }).toArray();
    return new Map(docs.map((d) => [d._id, d.description]));
  }

  /**
   * Creates a store, or changes one that is there: its description, its access list (null takes
   * it away, so every agent may bind the store again) and its retention (null: the default). What is left out
   * stays; a new store needs its description. `changed` says which of access and retention became different.
   */
  async defineStore(opts: {
    name: string;
    /** The group a new store goes into; an existing one keeps its own */
    group?: string;
    description?: string;
    access?: MemoryAccessMap | null;
    retention?: MemoryRetention | null;
    by: string;
  }): Promise<{ store: MemoryStoreRow; created: boolean; changed: { access: boolean; retention: boolean } }> {
    this.newName(opts.name);
    const now = this.clock();
    const before = await this.stores.findOne({ _id: opts.name }, { projection: { access: 1, retention: 1 } });
    if (!before && opts.description === undefined) throw new MemoryError("description_required", `Ein neuer Store braucht eine Beschreibung: ${opts.name}`, { store: opts.name });
    const access = opts.access === undefined ? undefined : opts.access === null ? null : accessMapOf(opts.access);
    const retention = opts.retention === undefined ? undefined : opts.retention === null ? null : { keep: opts.retention.keep, days: opts.retention.days };
    const set: Partial<StoreDoc> = {};
    const unset: Record<string, ""> = {};
    if (opts.description !== undefined) set.description = opts.description;
    if (access) set.access = access;
    else if (access === null) unset.access = "";
    if (retention) set.retention = retention;
    else if (retention === null) unset.retention = "";
    const res = await this.stores.updateOne(
      { _id: opts.name },
      {
        ...(Object.keys(set).length > 0 ? { $set: set } : {}),
        ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
        $setOnInsert: { created_at: now, created_by: opts.by, files: 0, bytes: 0, group: opts.group ?? DEFAULT_GROUP },
      },
      { upsert: true },
    );
    const created = res.upsertedCount === 1;
    if (!created) await this.stores.updateOne({ _id: opts.name }, { $set: { updated_at: now, updated_by: opts.by } });
    const changed = {
      access: access !== undefined && !sameAccess(before?.access, access),
      retention: retention !== undefined && JSON.stringify(before?.retention ?? null) !== JSON.stringify(retention),
    };
    return { store: (await this.getStore(opts.name))!, created, changed };
  }

  /** The access lists of these stores: a store without one, or not there, is left out */
  async accessLists(names: readonly string[]): Promise<Map<string, MemoryAccessMap>> {
    if (names.length === 0) return new Map();
    const docs = await this.stores.find({ _id: { $in: [...new Set(names)] }, access: { $exists: true } }, { projection: { _id: 1, access: 1 } }).toArray();
    return new Map(docs.map((d) => [d._id, d.access ?? {}]));
  }

  /**
   * The bindings an agent keeps under the access lists of the stores as they are now: checked
   * when a run begins and at every step after, so a store or a write right taken away holds at the next one
   */
  async permitted(agent: string, bindings: readonly MemoryBinding[]): Promise<MemoryBinding[]> {
    if (bindings.length === 0) return [];
    return narrowByAccess(agent, bindings, await this.accessLists(bindings.map((b) => b.store)));
  }

  async createStore(opts: { name: string; description: string; by: string; group?: string }): Promise<MemoryStoreRow> {
    this.newName(opts.name);
    try {
      await this.stores.insertOne({ _id: opts.name, description: opts.description, group: opts.group ?? DEFAULT_GROUP, created_at: this.clock(), created_by: opts.by, files: 0, bytes: 0 });
    } catch (err) {
      if (err instanceof MongoServerError && err.code === 11000) throw new MemoryError("exists", `Den Store ${opts.name} gibt es schon`, { store: opts.name });
      throw err;
    }
    return (await this.getStore(opts.name))!;
  }

  async updateStore(name: string, opts: { description: string; by: string }): Promise<MemoryStoreRow> {
    this.named(name);
    const res = await this.stores.updateOne({ _id: name }, { $set: { description: opts.description, updated_at: this.clock(), updated_by: opts.by } });
    if (res.matchedCount === 0) throw new MemoryError("unknown_store", `Den Store ${name} gibt es nicht`, { store: name });
    return (await this.getStore(name))!;
  }

  private async mustExist(store: string, session?: ClientSession): Promise<void> {
    this.named(store);
    const found = await this.stores.findOne({ _id: store }, { projection: { _id: 1 }, ...(session ? { session } : {}) });
    if (!found) throw new MemoryError("unknown_store", `Den Store ${store} gibt es nicht`, { store });
  }

  // ---------- Files ----------

  /** The current files of a store (below a prefix), by path; without content */
  async list(store: string, opts: { prefix?: string; limit?: number } = {}): Promise<{ files: MemoryFileRow[]; truncated: boolean }> {
    await this.mustExist(store);
    const limit = Math.min(Math.max(1, opts.limit ?? MEMORY_STORE_MAX_FILES), MEMORY_STORE_MAX_FILES);
    const filter: Record<string, unknown> = { store, deleted: { $exists: false } };
    if (opts.prefix) {
      const prefix = opts.prefix.normalize("NFC").replace(/^\.\/+/, "");
      filter.path = { $regex: `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}` };
    }
    const docs = await this.files.find(filter, { projection: { content: 0 } }).sort({ path: 1 }).limit(limit + 1).toArray();
    return { files: docs.slice(0, limit).map(fileRow), truncated: docs.length > limit };
  }

  /**
   * The current files of a store without their content, by path: what a
   * checkpoint compares with a sandbox's mirror. Contents come
   * only for the files to be laid (contents()).
   */
  async index(store: string): Promise<MemoryIndexRow[]> {
    await this.mustExist(store);
    const docs = await this.files
      .find({ store, deleted: { $exists: false } }, { projection: { path: 1, version: 1, sha256: 1, size: 1 } })
      .sort({ path: 1 })
      .toArray();
    return docs.map((d) => ({ path: d.path, version: d.version, sha256: d.sha256, size: d.size }));
  }

  /** These current files of a store with their content, as they are now (a path deleted meanwhile is left out) */
  async contents(store: string, paths: readonly string[]): Promise<Array<MemoryIndexRow & { content: Buffer }>> {
    if (paths.length === 0) return [];
    await this.mustExist(store);
    const out: Array<MemoryIndexRow & { content: Buffer }> = [];
    for (let i = 0; i < paths.length; i += 500) {
      const docs = await this.files.find({ store, path: { $in: paths.slice(i, i + 500) }, deleted: { $exists: false } }).toArray();
      for (const d of docs) out.push({ path: d.path, version: d.version, sha256: d.sha256, size: d.size, content: Buffer.from(d.content?.buffer ?? new Uint8Array()) });
    }
    return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  /** A file as it is, or one of its versions */
  async read(store: string, rawPath: string, version?: number): Promise<{ file: MemoryFileRow; content: Buffer }> {
    const path = memoryPath(rawPath);
    await this.mustExist(store);
    if (version !== undefined) {
      const v = await this.versions.findOne({ _id: `${store}/${path}@${version}`, store });
      if (!v || v.deleted) throw new MemoryError("not_found", `${store}/${path} hat keine Version ${version}`, { store, path, version });
      // A redacted version holds its marker; sha256 and size stay the original's, as the history shows them
      return {
        file: { store, path, version: v.version, size: v.size, sha256: v.sha256, updated_at: v.at.toISOString(), by: v.by, ...(v.redacted ? { redacted: redactionRow(v.redacted) } : {}) },
        content: Buffer.from(v.content?.buffer ?? new Uint8Array()),
      };
    }
    const d = await this.files.findOne({ _id: `${store}/${path}`, store });
    if (!d || d.deleted) throw new MemoryError("not_found", `${store}/${path} gibt es nicht`, { store, path });
    return { file: fileRow(d), content: Buffer.from(d.content?.buffer ?? new Uint8Array()) };
  }

  /** The versions of a file, newest first, with where each came from */
  async history(store: string, rawPath: string, limit = 50): Promise<MemoryVersionRow[]> {
    const path = memoryPath(rawPath);
    await this.mustExist(store);
    const docs = await this.versions
      .find({ store, path }, { projection: { content: 0 } })
      .sort({ version: -1 })
      .limit(Math.min(Math.max(1, limit), 500))
      .toArray();
    return docs.map(versionRow);
  }

  // ---------- Going back, redacting, who read what ----------

  /**
   * Goes back to an earlier version: its content written as a new version on `expected`, the version the caller
   * saw as current (a deleted file's deletion too, which brings it back). Another version in between is a
   * conflict; the same content as now changes nothing. A deletion and a redacted version cannot be gone back to.
   */
  async revert(store: string, rawPath: string, version: number, expected: number, by: Extract<MemoryOrigin, { kind: "api" }>): Promise<MemoryWriteResult> {
    this.named(store);
    const path = memoryPath(rawPath);
    return this.change(store, path, { from: version }, expected, { ...by, revert_of: version }, { revive: true });
  }

  /**
   * A run read this version with memory.read: a redaction scrubs its log (dry runs keep no log and note nothing).
   * `at` is its latest read: a run that read the version before it was redacted writes on it only after reading
   * the marker (see write's `reader`). `call` (readCallKey) marks the read as on its way into the run's log until
   * the runner says its result is there (readLogged); a redaction that meets it waits for it and scrubs the run
   * again.
   *
   * Answers the version's content as it is right after the note when the version was redacted by then (the
   * marker), else null. The caller hands on that marker instead of what it fetched before: a read noted after a
   * redaction's commit never brings the content into a log, and one noted before is found by the redaction
   * (with its call still open, if its result is not written yet).
   */
  async noteRead(store: string, path: string, version: number, run: string, agent: string, call?: string): Promise<Buffer | null> {
    await this.reads.updateOne(
      { _id: `${store}/${path}@${version}#${run}` },
      { $set: { at: this.clock() }, $setOnInsert: { store, path, version, run, agent }, ...(call !== undefined ? { $addToSet: { open: call } } : {}) },
      { upsert: true },
    );
    const id = `${store}/${path}@${version}`;
    const now = await this.versions.findOne({ _id: id, store }, { projection: { redacted: 1 } });
    if (!now?.redacted) return null;
    const marked = await this.versions.findOne({ _id: id, store }, { projection: { content: 1 } });
    return Buffer.from(marked?.content?.buffer ?? new Uint8Array());
  }

  /** The result of the read call `call` (readCallKey) is in its run's log now: a redaction need not wait for it */
  async readLogged(call: string): Promise<void> {
    await this.reads.updateMany({ open: call }, [
      { $set: { open: { $filter: { input: "$open", cond: { $ne: ["$$this", call] } } } } },
      { $set: { open: { $cond: [{ $gt: [{ $size: "$open" }, 0] }, "$open", "$$REMOVE"] } } },
    ]);
  }

  /** Of these runs, those whose read of a version is on its way into their log, with the open calls */
  async openReads(store: string, path: string, version: number, runs: readonly string[]): Promise<Array<{ run: string; open: string[] }>> {
    if (runs.length === 0) return [];
    const id = `${store}/${path}@${version}`;
    const docs = await this.reads.find({ _id: { $in: runs.map((r) => `${id}#${r}`) }, open: { $exists: true } }, { projection: { run: 1, open: 1 } }).toArray();
    return docs.map((d) => ({ run: d.run, open: [...(d.open ?? [])] }));
  }

  /** Open reads of runs that ended without writing their result (a crash between the two): nothing comes any more */
  async dropOpenReads(store: string, path: string, version: number, runs: readonly string[]): Promise<void> {
    if (runs.length === 0) return;
    const id = `${store}/${path}@${version}`;
    await this.reads.updateMany({ _id: { $in: runs.map((r) => `${id}#${r}`) } }, { $unset: { open: "" } });
  }

  /** The first runs that read a version with memory.read, oldest read first; at most `limit` */
  async readers(store: string, path: string, version: number, limit = READERS_LISTED): Promise<string[]> {
    const docs = await this.reads.find({ store, path, version }, { projection: { run: 1 } }).sort({ at: 1 }).limit(Math.max(1, limit)).toArray();
    return docs.map((d) => d.run);
  }

  /** How many runs read a version with memory.read (since a time: their latest read) */
  async readerCount(store: string, path: string, version: number, since?: Date): Promise<number> {
    return this.reads.countDocuments({ store, path, version, ...(since ? { at: { $gte: since } } : {}) });
  }

  /**
   * The runs that read a version, a page at a time in the order of their records (a redaction never
   * loads them all): after the last record of the page before, only those whose latest read is at `since` or later.
   * `last` goes into the next call's `after`.
   */
  async readerPage(store: string, path: string, version: number, opts: { after?: string; since?: Date; limit: number }): Promise<{ runs: string[]; last?: string }> {
    const docs = await this.reads
      .find({ store, path, version, ...(opts.after !== undefined ? { _id: { $gt: opts.after } } : {}), ...(opts.since ? { at: { $gte: opts.since } } : {}) }, { projection: { run: 1 } })
      .sort({ _id: 1 })
      .limit(Math.max(1, opts.limit))
      .toArray();
    const last = docs[docs.length - 1];
    return { runs: docs.map((d) => d.run), ...(last ? { last: last._id } : {}) };
  }

  /** What redacting a version would touch, and its content as it is */
  async redactPlan(store: string, rawPath: string, version: number): Promise<MemoryRedactPlan> {
    const path = memoryPath(rawPath);
    await this.mustExist(store);
    const id = `${store}/${path}`;
    const v = await this.versions.findOne({ _id: `${id}@${version}`, store });
    if (!v) throw new MemoryError("not_found", `${id} hat keine Version ${version}`, { store, path, version });
    if (v.deleted) throw new MemoryError("no_content", `Version ${version} von ${id} ist eine Löschung; sie hat keinen Inhalt`, { store, path, version });
    const file = await this.files.findOne({ _id: id, store }, { projection: { version: 1, deleted: 1 } });
    const same = await this.versions.find({ store, path, sha256: v.sha256, version: { $ne: version }, redacted: { $exists: false }, deleted: { $exists: false } }, { projection: { version: 1 } }).toArray();
    const writer = v.by.kind === "run" ? v.by.run : undefined;
    return {
      version: versionRow({ ...v, content: undefined }),
      current: Boolean(file && !file.deleted && file.version === version),
      content: v.redacted ? null : Buffer.from(v.content?.buffer ?? new Uint8Array()),
      readers: await this.readers(store, path, version),
      readers_total: await this.readerCount(store, path, version),
      ...(writer !== undefined ? { writer, writer_read: (await this.reads.countDocuments({ _id: `${id}@${version}#${writer}` }, { limit: 1 })) > 0 } : {}),
      conflicts: await this.conflictsCol.countDocuments({ store, path, sha256: v.sha256, content: { $exists: true }, redacted: { $exists: false } }),
      same_content: same.map((d) => d.version).sort((a, b) => a - b),
    };
  }

  /**
   * Redacts a version: its content becomes the marker, in one transaction with the file when it
   * is the current version (the file then holds the marker; its hash changes, so a sandbox's mirror lays the
   * marker at its next checkpoint) and with conflicts that hold the same content. The version keeps its hash,
   * size and origin for the audit, and the redaction itself: reason, who, the door and when. A version redacted
   * already stays as it is (`already`). A deletion has nothing to redact.
   */
  async redact(
    store: string,
    rawPath: string,
    version: number,
    r: { reason: string; who: string; via: MemoryDoor; at?: Date },
  ): Promise<{ version: MemoryVersionRow; current: boolean; already: boolean; conflicts: number; marker: string }> {
    this.named(store);
    const path = memoryPath(rawPath);
    const id = `${store}/${path}`;
    const at = r.at ?? this.clock();
    const rec: RedactionDoc = { reason: r.reason.slice(0, MEMORY_REDACT_REASON_MAX), who: r.who, via: r.via, at };
    const markerText = redactionMarker(rec);
    const marker = Buffer.from(markerText, "utf8");
    const session = this.client.startSession();
    try {
      let out: { version: MemoryVersionRow; current: boolean; already: boolean; conflicts: number; marker: string } | undefined;
      await session.withTransaction(async () => {
        const storeDoc = await this.stores.findOne({ _id: store }, { session, projection: { _id: 1, bytes: 1 } });
        if (!storeDoc) throw new MemoryError("unknown_store", `Den Store ${store} gibt es nicht`, { store });
        const v = await this.versions.findOne({ _id: `${id}@${version}`, store }, { session });
        if (!v) throw new MemoryError("not_found", `${id} hat keine Version ${version}`, { store, path, version });
        if (v.deleted) throw new MemoryError("no_content", `Version ${version} von ${id} ist eine Löschung; sie hat keinen Inhalt`, { store, path, version });
        const file = await this.files.findOne({ _id: id, store }, { session });
        const current = Boolean(file && !file.deleted && file.version === version);
        if (v.redacted) {
          out = { version: versionRow(v), current, already: true, conflicts: 0, marker: Buffer.from(v.content?.buffer ?? new Uint8Array()).toString("utf8") };
          return;
        }
        await this.versions.updateOne({ _id: v._id }, { $set: { content: new Binary(marker), redacted: rec } }, { session });
        if (current && file) {
          await this.files.updateOne({ _id: id, version }, { $set: { content: new Binary(marker), sha256: sha256(marker), size: marker.length, redacted: rec } }, { session });
          await this.stores.updateOne({ _id: store, bytes: { $exists: true } }, { $inc: { bytes: marker.length - file.size } }, { session });
        }
        const conflicts = await this.conflictsCol.updateMany(
          { store, path, sha256: v.sha256, content: { $exists: true }, redacted: { $exists: false } },
          { $set: { content: new Binary(marker), redacted: rec } },
          { session },
        );
        out = { version: versionRow({ ...v, redacted: rec }), current, already: false, conflicts: conflicts.modifiedCount, marker: markerText };
      });
      return out!;
    } finally {
      await session.endSession();
    }
  }

  /**
   * Writes a file as a new version. `expected` is the version the writer
   * changes (0 or absent for a file that is not there yet); another version
   * in between is a conflict. The same content as now changes nothing and is
   * no conflict: a repeated write (a resumed run) goes through. `base` is the hash the writer's copy came from (a
   * sandbox's mirror), `reader` the run that writes with memory.write: both keep a change made on content redacted
   * since from becoming a version on top of the marker.
   */
  async write(
    store: string,
    rawPath: string,
    content: Buffer,
    expected: number | undefined,
    by: MemoryOrigin,
    opts: { base?: string; reader?: string } = {},
  ): Promise<MemoryWriteResult> {
    this.named(store);
    const path = memoryPath(rawPath);
    if (content.length > MEMORY_FILE_MAX_BYTES) {
      throw new MemoryError("too_large", `${path}: ${content.length} Bytes, eine Datei im Gedächtnis hat höchstens ${MEMORY_FILE_MAX_BYTES / 1024} KB`, { path, max_kb: MEMORY_FILE_MAX_BYTES / 1024 });
    }
    return this.change(store, path, { content }, expected, by, {
      ...(opts.base !== undefined ? { base: opts.base } : {}),
      ...(opts.reader !== undefined ? { reader: opts.reader } : {}),
    });
  }

  // ---------- Thinning the history ----------

  /**
   * Thins a store's history by its retention (see thinVersions), or says what that would remove
   * (`dryRun`). Never a file's current version. A deleted file whose deletion is older than the retention days
   * goes whole (a file made anew under its path counts from 1 again), and so do conflicts resolved before then;
   * open ones stay. A file written meanwhile keeps its new versions: the removal names the versions it looked at.
   */
  async compact(store: string, opts: { dryRun?: boolean; now?: Date } = {}): Promise<MemoryCompactResult> {
    this.named(store);
    const doc = await this.stores.findOne({ _id: store }, { projection: { retention: 1 } });
    if (!doc) throw new MemoryError("unknown_store", `Den Store ${store} gibt es nicht`, { store });
    const retention: MemoryRetention = doc.retention ? { keep: doc.retention.keep, days: doc.retention.days } : { ...MEMORY_RETENTION_DEFAULT };
    const now = opts.now ?? this.clock();
    const cutoff = new Date(now.getTime() - retention.days * DAY_MS);
    const dry = opts.dryRun === true;
    const out: MemoryCompactResult = { store, retention, dry_run: dry, versions: [], files: [], conflicts: 0, total_versions: 0 };
    const listed = (): boolean => {
      if (out.versions.length + out.files.length < COMPACT_LISTED) return true;
      out.truncated = true;
      return false;
    };
    const files = await this.files.find({ store }, { projection: { path: 1, version: 1, deleted: 1, updated_at: 1 } }).sort({ path: 1 }).toArray();
    for (const f of files) {
      if (f.deleted && f.updated_at < cutoff) {
        // Every version up to the deletion is older than the retention days: they go first, then the file while it
        // is still that deletion (one made anew meanwhile stays, with its own versions)
        const count = await this.versions.countDocuments({ store, path: f.path, version: { $lte: f.version } });
        if (!dry) {
          await this.versions.deleteMany({ store, path: f.path, version: { $lte: f.version } });
          await this.reads.deleteMany({ store, path: f.path, version: { $lte: f.version } });
          await this.files.deleteOne({ _id: f._id, deleted: true, version: f.version });
        }
        if (listed()) out.files.push({ path: f.path, versions: count });
        out.total_versions += count;
        continue;
      }
      const versions = await this.versions.find({ store, path: f.path, version: { $lte: f.version } }, { projection: { version: 1, at: 1 } }).toArray();
      const remove = thinVersions(versions, f.version, retention, now);
      if (remove.length === 0) continue;
      if (!dry) {
        await this.versions.deleteMany({ store, path: f.path, version: { $in: remove, $lt: f.version } });
        await this.reads.deleteMany({ store, path: f.path, version: { $in: remove } });
      }
      if (listed()) out.versions.push({ path: f.path, versions: remove });
      out.total_versions += remove.length;
    }
    const resolved = { store, resolved_at: { $lt: cutoff } };
    out.conflicts = dry ? await this.conflictsCol.countDocuments(resolved) : (await this.conflictsCol.deleteMany(resolved)).deletedCount;
    if (!dry) await this.stores.updateOne({ _id: store }, { $set: { compacted_at: now } });
    return out;
  }

  private compactTimers: NodeJS.Timeout[] = [];
  private compacting: Promise<unknown> | null = null;

  /**
   * Thins every store whose history was last thinned a day ago or longer (the daemon's daily pass). Each store is
   * taken by moving its mark first, so of several processes one thins it.
   */
  async compactDue(opts: { now?: Date; log?: (line: string) => void } = {}): Promise<MemoryCompactResult[]> {
    const now = opts.now ?? this.clock();
    const log = opts.log ?? (() => undefined);
    const before = new Date(now.getTime() - DAY_MS);
    const due = { $or: [{ compacted_at: { $exists: false } }, { compacted_at: { $lte: before } }] };
    const out: MemoryCompactResult[] = [];
    for (const d of await this.stores.find(due, { projection: { _id: 1 } }).sort({ _id: 1 }).toArray()) {
      const taken = await this.stores.updateOne({ _id: d._id, ...due }, { $set: { compacted_at: now } });
      if (taken.modifiedCount === 0) continue;
      try {
        const res = await this.compact(d._id, { now });
        out.push(res);
        if (res.total_versions > 0 || res.conflicts > 0) {
          log(
            `[memory] Verlauf von ${d._id} verdichtet: ${res.total_versions} Versionen (${res.files.length} gelöschte Dateien ganz) und ${res.conflicts} entschiedene Konflikte entfernt; Aufbewahrung ${res.retention.keep} Versionen ganz, ${res.retention.days} Tage`,
          );
        }
      } catch (err) {
        log(`[memory] Verlauf von ${d._id} nicht verdichtet: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return out;
  }

  /** The daemon's daily thinning: a look every hour (the first a minute after the start), each store once a day */
  startCompaction(log: (line: string) => void, everyMs = 60 * 60_000): void {
    if (this.compactTimers.length > 0) return;
    const tick = (): void => {
      if (this.compacting) return;
      this.compacting = this.compactDue({ log })
        .catch((err: unknown) => log(`[memory] Verdichten nicht gelungen: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => {
          this.compacting = null;
        });
    };
    const first = setTimeout(tick, Math.min(60_000, everyMs));
    const every = setInterval(tick, everyMs);
    first.unref();
    every.unref();
    this.compactTimers = [first, every];
  }

  async stopCompaction(): Promise<void> {
    for (const t of this.compactTimers) clearTimeout(t);
    this.compactTimers = [];
    await this.compacting;
  }

  /** Deletes a file: a version that says so; the file's history stays */
  async remove(store: string, rawPath: string, expected: number, by: MemoryOrigin): Promise<MemoryWriteResult> {
    this.named(store);
    return this.change(store, memoryPath(rawPath), null, expected, by);
  }

  /**
   * A new version in one transaction: content, a deletion (null), or the content of an earlier version (`from`, a
   * revert, read in the same transaction so a redaction cannot slip in between). `revive` lets `expected` name a
   * deletion (a revert brings a deleted file back); `base` is the hash of what the writer changed (a sandbox's
   * mirror), and a current version redacted since then is a conflict, never a version on top of it.
   */
  private async change(
    store: string,
    path: string,
    given: { content: Buffer } | { from: number } | null,
    expected: number | undefined,
    by: MemoryOrigin,
    opts: { revive?: boolean; base?: string; reader?: string } = {},
  ): Promise<MemoryWriteResult> {
    const id = `${store}/${path}`;
    const session = this.client.startSession();
    try {
      let result: MemoryWriteResult | undefined;
      await session.withTransaction(async () => {
        const storeDoc = await this.stores.findOne({ _id: store }, { session });
        if (!storeDoc) throw new MemoryError("unknown_store", `Den Store ${store} gibt es nicht`, { store });
        let next: { content: Buffer } | null = null;
        if (given && "from" in given) {
          const v = await this.versions.findOne({ _id: `${id}@${given.from}`, store }, { session });
          if (!v) throw new MemoryError("not_found", `${id} hat keine Version ${given.from}`, { store, path, version: given.from });
          if (v.deleted) throw new MemoryError("no_content", `Version ${given.from} von ${id} ist eine Löschung; dorthin führt kein Zurückspringen`, { store, path, version: given.from });
          if (v.redacted) throw new MemoryError("redacted", `Version ${given.from} von ${id} ist geschwärzt; ihr Inhalt ist fort`, { store, path, version: given.from });
          next = { content: Buffer.from(v.content?.buffer ?? new Uint8Array()) };
        } else if (given) next = given;
        const hash = next ? sha256(next.content) : "";
        const current = await this.files.findOne({ _id: id, store }, { session });
        const live = current && !current.deleted ? current : null;
        // The version the writer changed was redacted since it read it (a sandbox holding the old content): its
        // change is no version on top of the marker
        if (next && live && opts.base !== undefined && live.redacted && expected === live.version && live.sha256 !== opts.base) {
          throw new MemoryError("conflict", `${id}: Version ${live.version} ist inzwischen geschwärzt`, { store, path, current: live.version, expected, redacted: 1 });
        }
        // A run writing with memory.write on a redacted version it has not read since the redaction: it may still
        // hold the content, read before; it reads the marker first
        if (next && live && opts.reader !== undefined && live.redacted && expected === live.version) {
          const seen = await this.reads.findOne({ _id: `${id}@${live.version}#${opts.reader}`, at: { $gte: live.redacted.at } }, { session, projection: { _id: 1 } });
          if (!seen) {
            throw new MemoryError("conflict", `${id}: Version ${live.version} ist inzwischen geschwärzt; lies sie mit memory.read neu, bevor du sie änderst`, {
              store,
              path,
              current: live.version,
              expected,
              redacted: 1,
            });
          }
        }
        // The same content as now: nothing to do, and no conflict (a repeated write, two writers agreeing)
        if (next && live && live.sha256 === hash) {
          result = { file: fileRow(live), changed: false };
          return;
        }
        if (!next && !live) {
          // Deleted by this very run already (a resumed run deletes again): done, not an error
          const again = current?.deleted && by.kind === "run" && current.by.kind === "run" && current.by.run === by.run && current.version === (expected ?? 0) + 1;
          if (again && current) {
            result = { file: fileRow(current), changed: false };
            return;
          }
          throw new MemoryError("not_found", `${id} gibt es nicht`, { store, path });
        }
        if (live) {
          if (expected === undefined || expected === 0) {
            throw new MemoryError("version_required", `${id} gibt es schon (Version ${live.version}): nenne die Version, die du änderst`, { store, path, current: live.version });
          }
          if (expected !== live.version) {
            throw new MemoryError("conflict", `${id} ist inzwischen Version ${live.version} (geschrieben von ${originText(live.by)}), nicht ${expected}`, { store, path, current: live.version, expected });
          }
        } else if (expected !== undefined && expected !== 0 && !(opts.revive && current?.deleted && expected === current.version)) {
          throw new MemoryError("conflict", `${id} gibt es ${current ? "nicht mehr" : "nicht"}; zum Neuanlegen ohne Version schreiben`, { store, path, current: current?.deleted && opts.revive ? current.version : 0, expected });
        }
        if (next && !live) {
          // A path is a file or a folder, never both: the mirror could not lay it otherwise
          const parts = path.split("/");
          const above = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
          const clash =
            (above.length > 0 ? await this.files.findOne({ store, path: { $in: above }, deleted: { $exists: false } }, { session, projection: { path: 1 } }) : null) ??
            (await this.files.findOne({ store, path: { $regex: `^${escapeRegex(path)}/` }, deleted: { $exists: false } }, { session, projection: { path: 1 } }));
          if (clash) {
            throw new MemoryError("path_clash", `${id}: ${clash.path} liegt im Weg (ein Pfad ist entweder eine Datei oder ein Ordner)`, { store, path, other: clash.path });
          }
        }
        // The store's bounds, kept on its document: two writers at once meet there (a write conflict, tried again),
        // so neither goes past them (a store from before its counters is counted here)
        const counted = storeDoc.files !== undefined && storeDoc.bytes !== undefined ? { files: storeDoc.files, bytes: storeDoc.bytes } : null;
        const totals = counted ?? (await this.totals(store, session));
        const dFiles = (next ? 1 : 0) - (live ? 1 : 0);
        const dBytes = (next ? next.content.length : 0) - (live ? live.size : 0);
        if (next && (totals.files + dFiles > MEMORY_STORE_MAX_FILES || totals.bytes + dBytes > MEMORY_STORE_MAX_BYTES)) {
          throw new MemoryError("store_full", `Der Store ${store} ist voll (höchstens ${MEMORY_STORE_MAX_FILES} Dateien und ${MEMORY_STORE_MAX_BYTES / 1024 / 1024} MB)`, {
            store,
            max_files: MEMORY_STORE_MAX_FILES,
            max_mb: MEMORY_STORE_MAX_BYTES / 1024 / 1024,
          });
        }
        await this.stores.updateOne(
          { _id: store },
          counted ? { $inc: { files: dFiles, bytes: dBytes } } : { $set: { files: totals.files + dFiles, bytes: totals.bytes + dBytes } },
          { session },
        );
        const version = (current?.version ?? 0) + 1;
        const at = this.clock();
        const size = next ? next.content.length : 0;
        const body = next ? { content: new Binary(next.content) } : {};
        const doc: FileDoc = { _id: id, store, path, version, sha256: hash, size, ...body, updated_at: at, by, ...(next ? {} : { deleted: true as const }) };
        await this.files.replaceOne({ _id: id, store }, doc, { upsert: true, session });
        await this.versions.insertOne({ _id: `${id}@${version}`, store, path, version, sha256: hash, size, ...body, at, by, ...(next ? {} : { deleted: true as const }) }, { session });
        result = { file: fileRow(doc), changed: true };
      });
      return result!;
    } finally {
      await session.endSession();
    }
  }
}
