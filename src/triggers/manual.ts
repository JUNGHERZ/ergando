// Manual runs as a trigger plugin: a source of kind `manual`
// takes items that a person or an agent hands in through `agents.run` (REST,
// MCP, the web UI) — a text and optionally files. The files land under
// DATA_DIR/uploads/<item>/ and travel with the item as attachments, so the
// storage tools and the fast path can file them like mail attachments. Once
// the item is in the inbox, which keeps them, the folder goes.
//
// The queue lives in the collection `manual_items`; each manual source takes
// only its own entries, and lets go of them once they are in the inbox.
//
// An entry belongs to one pass at a time: a pass claims each entry it takes
// (an owner of its own and a time limit, by the database's clock), takes only
// entries no pass holds, and removes after its commit, or drops, only those it
// still holds. So with several core processes on one database (a timed pass in
// the process that holds the source, a pass a person asked for in another) an
// entry is read and delivered once, and its files are not removed under the
// pass that holds it. A pass that fails gives its entries back; those of a
// process that died wait until the time limit has run out, and then go to a
// later pass, where the inbox keeps each item once as before.

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Collection, Db, Filter } from "mongodb";
import { itemId } from "../core/ids.js";
import type { MailAttachment } from "../core/types.js";
import { sanitizeFilename } from "../tools/storage.js";
import { said, SaidError, type Said, type Text } from "../i18n/said.js";
import { elapsed, type IncomingItem, type SourceTestResult, type TriggerSource } from "./types.js";

/** Together at most as much as a skill bundle */
export const MANUAL_MAX_BYTES = 10 * 1024 * 1024;
/** Files per manual run */
export const MANUAL_MAX_FILES = 100;
/** One pass takes at most this much of a source's queue (files are read into memory); the rest waits for the next */
export const MANUAL_PASS_BYTES = 32 * 1024 * 1024;
export const MANUAL_PASS_ITEMS = 25;
/** Files waiting on one source: past this, agents.run answers busy */
export const MANUAL_WAITING_BYTES = 200 * 1024 * 1024;
/**
 * How long a pass holds the entries it took. Between taking them and its commit a pass reads their files (at most
 * MANUAL_PASS_BYTES) and writes them into the inbox, which takes seconds even on a slow shared disk or a busy
 * database; the claim is never renewed, so it leaves a wide margin over that, and over the error of the measured
 * database clock (below a second). Run out while its pass still works, another pass would deliver the entry once
 * more (the inbox notes a repeat); kept longer, the entries of a pass whose process died would wait longer for the
 * next one.
 */
export const MANUAL_CLAIM_MS = 2 * 60_000;

/** Too much waits on this source already: try again once passes have taken some. */
export class ManualBusyError extends Error {}

/** Whether a pass takes one more entry after `items` entries with `bytes` of files: always the first */
function passHasRoom(items: number, bytes: number): boolean {
  return items < MANUAL_PASS_ITEMS && bytes < MANUAL_PASS_BYTES;
}

/** Entries no pass holds at `now`: never taken, given back, or taken by a pass whose time ran out (its process died) */
function unclaimed(now: Date): Filter<ManualDoc> {
  return { $or: [{ claim: { $exists: false } }, { "claim.until": { $lt: now } }] };
}

/** The bytes of an entry's files */
function filesSize(doc: Pick<ManualDoc, "files">): number {
  return (doc.files ?? []).reduce((n, f) => n + f.size, 0);
}

export interface ManualInput {
  subject?: string;
  text?: string;
  files?: Array<{ filename: string; contentType?: string; data: Buffer }>;
  /** Who handed it in, e.g. the API token's client name */
  by?: string;
  /** The agent the run is for (agents.run): other agents on the same source leave it alone */
  agent?: string;
}

/** A refusal of the input itself (too large, no such source): safe to show to the caller, in their language. */
export class ManualInputError extends SaidError {
  constructor(text: Said) {
    super(text);
    this.name = "ManualInputError";
  }
}

interface ManualDoc {
  _id: string;
  source: string;
  subject: string;
  text: string;
  by: string;
  agent?: string;
  files: Array<{ filename: string; contentType: string; size: number; path: string }>;
  ts: string;
  /** The pass that holds it and until when, by the database's clock; absent while it waits for one */
  claim?: { owner: string; until: Date };
}

export interface ManualQueueOptions {
  /** The time in ms since 1970 by which claims are set and compared: the database's (DbClock); the host's without it */
  now?: () => number;
}

/** The subject a manual item gets: the given one, or a default naming the source. */
export function manualSubject(source: string, subject?: string): string {
  return subject?.trim() || `Manueller Lauf über ${source}`;
}

export class ManualQueue {
  private readonly now: () => number;

  constructor(
    private readonly db: Db,
    private readonly dataDir: string,
    opts: ManualQueueOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
  }

  private get col(): Collection<ManualDoc> {
    return this.db.collection<ManualDoc>("manual_items");
  }

  /** Stores the files and queues the item; returns the item ID. */
  async enqueue(source: string, input: ManualInput): Promise<string> {
    const files = input.files ?? [];
    const size = files.reduce((n, f) => n + f.data.length, 0);
    if (size > MANUAL_MAX_BYTES) throw new ManualInputError(said("reason.manual_bytes", { bytes: size, max: MANUAL_MAX_BYTES }));
    if (files.length > MANUAL_MAX_FILES) throw new ManualInputError(said("reason.manual_files", { files: files.length, max: MANUAL_MAX_FILES }));
    if (size > 0) {
      const [waiting] = await this.col
        .aggregate<{ bytes: number }>([{ $match: { source } }, { $unwind: "$files" }, { $group: { _id: null, bytes: { $sum: "$files.size" } } }])
        .toArray();
      if ((waiting?.bytes ?? 0) + size > MANUAL_WAITING_BYTES) throw new ManualBusyError(`more than ${MANUAL_WAITING_BYTES} bytes of files wait on source ${source}`);
    }
    const key = randomUUID();
    const id = itemId("manual", source, key);
    const dir = join(this.dataDir, "uploads", key);
    const stored: ManualDoc["files"] = [];
    try {
      if (files.length > 0) await mkdir(dir, { recursive: true });
      const used = new Set<string>();
      for (const f of files) {
        let name = sanitizeFilename(f.filename);
        while (used.has(name)) name = `_${name}`;
        used.add(name);
        const path = join(dir, name);
        await writeFile(path, f.data);
        stored.push({ filename: name, contentType: f.contentType ?? "application/octet-stream", size: f.data.length, path });
      }
      await this.col.insertOne({
        _id: id,
        source,
        subject: manualSubject(source, input.subject),
        text: input.text ?? "",
        by: input.by ?? "api",
        ...(input.agent ? { agent: input.agent } : {}),
        files: stored,
        ts: new Date().toISOString(),
      });
    } catch (err) {
      // An item that did not get queued leaves no files behind
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
    return id;
  }

  /**
   * Takes waiting entries of one source for the pass `owner`: oldest first and only a share (their files are read
   * into memory), and only entries no pass holds. Each is taken with a conditional update of its own, so of two
   * passes at the same moment (in two core processes, say) one gets it and the other goes on with the next. They
   * stay queued, held by this pass, until `remove`, which the pass calls once they are in the inbox, or `release`;
   * which agent an entry is for is the router's business.
   */
  async claim(source: string, owner: string): Promise<ManualDoc[]> {
    const now = new Date(this.now());
    const claim = { owner, until: new Date(now.getTime() + MANUAL_CLAIM_MS) };
    const out: ManualDoc[] = [];
    let bytes = 0;
    try {
      for await (const doc of this.col.find({ source, ...unclaimed(now) }).sort({ ts: 1, _id: 1 })) {
        if (!passHasRoom(out.length, bytes)) break;
        // Still unclaimed when it is written: otherwise another pass took it in between (or it is gone), and this one goes on
        const taken = await this.col.updateOne({ _id: doc._id, ...unclaimed(now) }, { $set: { claim } });
        if (taken.matchedCount === 0) continue;
        out.push({ ...doc, claim });
        bytes += filesSize(doc);
      }
    } catch (err) {
      // What this pass took before the database failed waits for the next pass at once, not for its time to run out
      await this.release(out.map((d) => d._id), owner).catch(() => undefined);
      throw err;
    }
    return out;
  }

  /**
   * How many entries wait on a source, and how many of them the next pass takes (claim's share), without reading
   * their files (sources.test). An entry a pass holds right now still waits until it is in the inbox, and its files
   * are still here: it counts among those waiting, but the next pass does not take it.
   */
  async waiting(source: string): Promise<{ waiting: number; next: number }> {
    let next = 0;
    let bytes = 0;
    const cursor = this.col.find({ source, ...unclaimed(new Date(this.now())) }, { projection: { "files.size": 1 } }).sort({ ts: 1, _id: 1 });
    for await (const doc of cursor) {
      if (!passHasRoom(next, bytes)) break;
      next++;
      bytes += filesSize(doc);
    }
    // A pass that took entries in between leaves fewer waiting: never more brought than wait
    const waiting = await this.count(source);
    return { waiting, next: Math.min(next, waiting) };
  }

  /**
   * Lets go of entries the pass `owner` took that are in the inbox now, or that it drops: only those it still holds,
   * one at a time, so an entry another pass took over after this one's time ran out stays with that pass, and so do
   * its files. Their files in the inbox are the inbox's, the copies on disk go. Returns the IDs it removed.
   */
  async remove(ids: readonly string[], owner: string): Promise<string[]> {
    const removed: string[] = [];
    const root = join(this.dataDir, "uploads");
    for (const id of new Set(ids)) {
      const doc = await this.col.findOneAndDelete({ _id: id, "claim.owner": owner }, { projection: { files: 1 } });
      if (!doc) continue;
      removed.push(id);
      for (const dir of new Set((doc.files ?? []).map((f) => dirname(f.path)))) {
        if (dir.startsWith(`${root}/`)) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    return removed;
  }

  /** Gives back entries the pass `owner` took and did not get into the inbox (it failed): the next pass takes them at once */
  async release(ids: readonly string[], owner: string): Promise<void> {
    if (ids.length === 0) return;
    await this.col.updateMany({ _id: { $in: [...ids] }, "claim.owner": owner }, { $unset: { claim: "" } });
  }

  async count(source?: string): Promise<number> {
    return this.col.countDocuments(source ? { source } : {});
  }
}

export class ManualTrigger implements TriggerSource {
  readonly kind = "manual";
  readonly description: Text;
  /** The entries that passes of this source took and did not commit or give back yet: the owner of each one's claim */
  private readonly taken = new Map<string, string>();

  constructor(
    readonly name: string,
    private readonly queue: ManualQueue,
  ) {
    this.description = said("source.desc.manual", { name });
  }

  async collect(): Promise<IncomingItem[]> {
    // Each pass claims its entries under an owner of its own: only that pass removes them or gives them back
    const pass = randomUUID();
    const docs = await this.queue.claim(this.name, pass);
    const items: IncomingItem[] = [];
    try {
      for (const d of docs) {
        try {
          items.push(await this.itemOf(d));
        } catch (err) {
          // An entry whose files cannot be read is dropped alone, if this pass still holds it; the others still run
          const dropped = await this.queue.remove([d._id], pass);
          if (dropped.length > 0) console.error(`[triggers] Manueller Eintrag ${d._id} der Quelle "${this.name}" verworfen: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (err) {
      // The database failed while an entry was dropped: what this pass took waits for the next pass at once
      await this.queue.release(docs.map((d) => d._id), pass).catch(() => undefined);
      throw err;
    }
    for (const item of items) this.taken.set(item.id, pass);
    return items;
  }

  /** The items are in the inbox: their entries leave the queue, as far as their pass still holds them */
  async commit(ids: readonly string[]): Promise<void> {
    for (const [pass, own] of this.byPass(ids)) {
      await this.queue.remove(own, pass);
      // Forgotten only once removed: should the removal fail, the pass gives them back
      for (const id of own) this.taken.delete(id);
    }
  }

  /** The items did not get into the inbox (the pass failed), or were only looked at: their entries wait for the next pass at once */
  async release(ids: readonly string[]): Promise<void> {
    const passes = this.byPass(ids);
    // Forgotten either way: a claim that cannot be given back runs out by itself
    for (const own of passes.values()) for (const id of own) this.taken.delete(id);
    for (const [pass, own] of passes) await this.queue.release(own, pass);
  }

  /** Of these item IDs, those a pass of this source took and still has under way, by the pass that took them */
  private byPass(ids: readonly string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const id of ids) {
      const pass = this.taken.get(id);
      if (pass === undefined) continue;
      const own = out.get(pass);
      if (own) own.push(id);
      else out.set(pass, [id]);
    }
    return out;
  }

  /**
   * How many entries wait (sources.test), and how many of them the next pass takes: at most MANUAL_PASS_ITEMS and
   * MANUAL_PASS_BYTES of files, none a pass holds right now; the queue stays as it is
   */
  async test(): Promise<SourceTestResult> {
    const start = performance.now();
    const { waiting, next } = await this.queue.waiting(this.name);
    return { ok: true, steps: [{ step: "queue", ok: true, ms: elapsed(start), waiting, new_items: next }], new_items: next, waiting };
  }

  private async itemOf(d: ManualDoc): Promise<IncomingItem> {
    const attachments: MailAttachment[] = [];
    for (const f of d.files) {
      const data = await readFile(f.path);
      attachments.push({ filename: f.filename, contentType: f.contentType, size: f.size, content: data.toString("base64") });
    }
    return {
      source: this.name,
      kind: "manual",
      id: d._id,
      folder: "manual",
      payload: {
        from: `manual:${d.by}`,
        to: [],
        subject: d.subject,
        date: d.ts,
        bodyText: d.text,
        seen: false,
        attachments,
        meta: {
          by: d.by,
          ...(d.agent ? { agent: d.agent } : {}),
          ...(d.files.length > 0 ? { uploads: d.files.map((f) => f.filename).join(", ") } : {}),
        },
      },
    };
  }

  async dispose(): Promise<void> {}
}
