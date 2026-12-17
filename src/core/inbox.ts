// The inbox: every item a source delivers is stored here before anything else
// happens to it — once, by its source-qualified ID. Only then does a source
// move on (a schedule sets its position, the manual queue lets go of its
// entries), and the router reads the items not routed yet. An item collected
// twice is stored once; a crash between collecting and routing loses nothing,
// because the item is already here. A repeated delivery (the same mail again,
// a post with the same Idempotency-Key) leaves its time with the item, so a
// source can show it as a duplicate.
//
// The item is kept as JSON text (keys from outside never become field names);
// one larger than 256 KB, e.g. a mail with big attachments, goes to GridFS and
// the document keeps a reference. Beside it lies the item's head (sender,
// subject, folder, …): routing decides from the head alone and never reads
// the body or a file. Items older than the retention whose runs have all
// ended are removed (prune).
//
// A source that is deleted leaves its items for the runs that read them:
// they are retired, no source of the same name made later sees,
// counts or is offered them, and an item of the new source whose id a retired
// one holds is stored as its successor (`<id>~1`, `~2`, …).

import { once } from "node:events";
import { GridFSBucket, MongoServerError, ObjectId, type Collection, type Db, type Filter } from "mongodb";
import { headOf, type IncomingItem, type ItemHead } from "../triggers/types.js";
import { MAX_EVENT_DATA } from "./run-log.js";

/** Characters of an item's JSON written to GridFS at once */
const BLOB_SLICE = 1 << 20;

interface InboxDoc {
  _id: string;
  source: string;
  kind: string;
  /** ISO-8601: when the item arrived here */
  received_at: string;
  /** ISO-8601 once the router has made its runs; null until then */
  routed_at: string | null;
  /** The runs the router made for it */
  runs: string[];
  /**
   * Counts the releases of the item: a run that ended without reading the
   * item gives it back, unrouted, for the agents in `reoffer` only. A routing
   * under way marks the item routed only while the count is still the one it
   * read, so a release in between is not lost.
   */
  route_gen?: number;
  reoffer?: string[];
  /** What routing needs; missing on items stored before 0.3.3 (read from the item then) */
  head?: ItemHead;
  /** The item as JSON text, or null when it lies in GridFS */
  item: string | null;
  blob?: ObjectId;
  /**
   * Repeated deliveries of the item: the same mail again (the same
   * Message-ID), a post with the same Idempotency-Key. When the newest came, and
   * the times of the last KEPT_REPEATS of them.
   */
  dup_at?: string;
  dups?: string[];
  /** When its source was deleted: kept for its runs, never offered, counted or shown for the name again */
  retired_at?: string;
  /** The id this item has by its source and key, when a retired item holds that one */
  succeeds?: string;
}

/** Items no deleted source left behind */
const LIVE = { retired_at: { $exists: false } } as const;

/** Of how many retired items of the same id a new one can be the successor (a source deleted that often under one name) */
const MAX_SUCCESSORS = 20;

function later(a: string, b: string | undefined): string {
  return b !== undefined && b > a ? b : a;
}

/** The times of repeated deliveries an item keeps (the newest) */
const KEPT_REPEATS = 20;

/** One arrival at the inbox (sources.items): an item as it first came, or a repeated delivery of one */
export interface InboxArrival {
  /** When it arrived */
  at: string;
  duplicate: boolean;
  head: InboxHead;
  /** Whether the router has made its runs for the item */
  routed: boolean;
}

export interface InboxCounts {
  total: number;
  unrouted: number;
}

/** An item's head with the time it arrived here; a released item also its count of releases and the agents it goes to again */
export type InboxHead = ItemHead & { received_at: string; route_gen?: number; reoffer?: string[] };

/** An item with the time it arrived here */
export interface InboxItem {
  item: IncomingItem;
  received_at: string;
}

/** Without the item itself: what routing reads */
const HEAD_ONLY = { projection: { item: 0 } } as const;

/** A text as a pattern that matches it literally */
function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class InboxStore {
  /** Where the last prune stopped before the end: the next one goes on from here */
  private pruneFrom: { received_at: string; _id: string } | undefined;

  constructor(private readonly db: Db) {}

  private get col(): Collection<InboxDoc> {
    return this.db.collection<InboxDoc>("inbox");
  }

  private get blobs(): GridFSBucket {
    return new GridFSBucket(this.db, { bucketName: "inbox_data" });
  }

  async init(): Promise<void> {
    await this.col.createIndexes([
      { key: { routed_at: 1, received_at: 1 } },
      { key: { source: 1, received_at: -1 } },
      // The retention looks at the oldest items first
      { key: { received_at: 1 } },
      // Repeated deliveries of a source: only items that had one are in it
      { key: { source: 1, dup_at: -1 }, partialFilterExpression: { dup_at: { $exists: true } } },
      // The successors of retired items
      { key: { succeeds: 1 }, partialFilterExpression: { succeeds: { $exists: true } } },
    ]);
  }

  /**
   * Retires the items of a source that is deleted: they stay for the runs that read them and go with the
   * retention, but are never offered again (one not routed yet counts as routed) nor seen by a source of that name
   * made later. Returns how many.
   */
  async retire(source: string): Promise<number> {
    const now = new Date().toISOString();
    await this.col.updateMany({ source, ...LIVE, routed_at: null }, { $set: { routed_at: now } });
    const res = await this.col.updateMany({ source, ...LIVE }, { $set: { retired_at: now }, $unset: { reoffer: "" } });
    return res.modifiedCount;
  }

  /**
   * Stores the items not here yet, in their order; returns the IDs that were
   * new. An item the inbox has already stays as it is; only the time of the
   * repeated delivery is noted with it.
   */
  async ingest(items: readonly IncomingItem[]): Promise<string[]> {
    const fresh: string[] = [];
    for (const item of items) {
      const now = new Date().toISOString();
      if (await this.repeated(item.id, now)) continue;
      // Its own id, or the next one a retired item of a deleted source of the same name does not hold
      for (let n = 0; n <= MAX_SUCCESSORS; n++) {
        const id = n === 0 ? item.id : `${item.id}~${n}`;
        const stored = n === 0 ? item : { ...item, id };
        const json = JSON.stringify(stored);
        const blob = json.length > MAX_EVENT_DATA ? await this.putBlob(id, json) : undefined;
        try {
          await this.col.insertOne({
            _id: id,
            source: item.source,
            kind: item.kind,
            received_at: now,
            routed_at: null,
            runs: [],
            head: headOf(stored),
            item: blob ? null : json,
            ...(blob ? { blob } : {}),
            ...(n > 0 ? { succeeds: item.id } : {}),
          });
          // Whoever stored it reads the id it has now
          if (n > 0) (item as { id: string }).id = id;
          fresh.push(id);
          break;
        } catch (err) {
          if (blob) await this.blobs.delete(blob).catch(() => {});
          if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
          // The same item from two places at once: the first one counts, the other is a repeat
          if (await this.repeated(item.id, now)) break;
        }
      }
    }
    return fresh;
  }

  /** Notes a repeated delivery of an item that is here (as itself or as a retired item's successor); false when it is not */
  private async repeated(id: string, at: string): Promise<boolean> {
    const change = { $max: { dup_at: at }, $push: { dups: { $each: [at], $slice: -KEPT_REPEATS } } };
    if ((await this.col.updateOne({ _id: id, ...LIVE }, change)).matchedCount > 0) return true;
    return (await this.col.updateOne({ succeeds: id, ...LIVE }, change)).matchedCount > 0;
  }

  /**
   * How many items of a source arrived at or after `since`, and how many
   * repeated deliveries of items it had came then; of one item at
   * most the newest KEPT_REPEATS count.
   */
  async countSince(source: string, since: string): Promise<{ items: number; duplicates: number }> {
    const [items, repeats] = await Promise.all([
      this.col.countDocuments({ source, received_at: { $gte: since }, ...LIVE }),
      this.col
        .aggregate<{ n: number }>([
          { $match: { source, dup_at: { $exists: true, $gte: since }, ...LIVE } },
          { $project: { n: { $size: { $filter: { input: { $ifNull: ["$dups", []] }, cond: { $gte: ["$$this", since] } } } } } },
          { $group: { _id: null, n: { $sum: "$n" } } },
        ])
        .toArray(),
    ]);
    return { items, duplicates: repeats[0]?.n ?? 0 };
  }

  /**
   * The newest arrivals of a source at or after `from`, newest first, at most
   * `limit` (sources.items): each item as it first came, and each
   * repeated delivery of one as an arrival of its own.
   */
  async arrivals(source: string, limit: number, from = ""): Promise<InboxArrival[]> {
    const [firsts, repeats] = await Promise.all([
      this.col.find({ source, received_at: { $gte: from }, ...LIVE }, HEAD_ONLY).sort({ received_at: -1, _id: -1 }).limit(limit).toArray(),
      this.col.find({ source, dup_at: { $exists: true, $gte: from }, ...LIVE }, HEAD_ONLY).sort({ dup_at: -1, _id: -1 }).limit(limit).toArray(),
    ]);
    const all: Array<{ at: string; duplicate: boolean; doc: (typeof firsts)[number] }> = firsts.map((doc) => ({ at: doc.received_at, duplicate: false, doc }));
    for (const doc of repeats) for (const at of doc.dups ?? []) if (at >= from) all.push({ at, duplicate: true, doc });
    // Newest first; of two at the same time the repeat after the item it repeats
    all.sort((a, b) => b.at.localeCompare(a.at) || Number(a.duplicate) - Number(b.duplicate) || b.doc._id.localeCompare(a.doc._id));
    return Promise.all(all.slice(0, limit).map(async (e) => ({ at: e.at, duplicate: e.duplicate, routed: e.doc.routed_at !== null, head: await this.headOfDoc(e.doc) })));
  }

  /** When the newest item of each source arrived (sources.list) */
  async newestBySource(): Promise<Map<string, string>> {
    const rows = await this.col
      .aggregate<{ _id: string; at: string }>([{ $match: LIVE }, { $sort: { source: 1, received_at: -1 } }, { $group: { _id: "$source", at: { $first: "$received_at" } } }])
      .toArray();
    return new Map(rows.map((r) => [r._id, r.at]));
  }

  /** Heads of the items the router has not handled yet, oldest first. */
  async unrouted(limit = 500): Promise<InboxHead[]> {
    const docs = await this.col.find({ routed_at: null, ...LIVE }, HEAD_ONLY).sort({ received_at: 1, _id: 1 }).limit(limit).toArray();
    return Promise.all(docs.map((d) => this.headOfDoc(d)));
  }

  /**
   * Which items of these sources count from when: each from `since`, or from when the source was made (`from`, by
   * name) if that is later: a source deleted and made anew under the same name is another source
   */
  private bySource(sources: readonly string[], since: string, from?: ReadonlyMap<string, string>): Filter<InboxDoc> {
    if (!from) return { source: { $in: [...sources] }, received_at: { $gte: since } };
    return { $or: sources.map((source) => ({ source, received_at: { $gte: later(since, from.get(source)) } })) };
  }

  /**
   * Heads of the items of these sources that arrived at or after `since` (and after their source was made, `from`),
   * oldest first, a page at a time: `after` is the last head of the page before.
   */
  async since(sources: readonly string[], since: string, limit: number, after?: InboxHead, from?: ReadonlyMap<string, string>): Promise<InboxHead[]> {
    if (sources.length === 0) return [];
    const docs = await this.col
      .find(
        {
          $and: [
            this.bySource(sources, since, from),
            LIVE,
            ...(after ? [{ $or: [{ received_at: { $gt: after.received_at } }, { received_at: after.received_at, _id: { $gt: after.id } }] }] : []),
          ],
        } as Filter<InboxDoc>,
        HEAD_ONLY,
      )
      .sort({ received_at: 1, _id: 1 })
      .limit(limit)
      .toArray();
    return Promise.all(docs.map((d) => this.headOfDoc(d)));
  }

  /** The newest items of these sources (each since it was made, `from`), newest first (dry runs). */
  async latest(sources: readonly string[], limit: number, from?: ReadonlyMap<string, string>): Promise<InboxItem[]> {
    if (sources.length === 0) return [];
    const docs = await this.col
      .find({ $and: [this.bySource(sources, "", from), LIVE] } as Filter<InboxDoc>)
      .sort({ received_at: -1, _id: -1 })
      .limit(limit)
      .toArray();
    return Promise.all(docs.map(async (d) => ({ item: await this.itemOf(d), received_at: d.received_at })));
  }

  async get(id: string): Promise<IncomingItem | undefined> {
    const doc = await this.col.findOne({ _id: id });
    return doc ? this.itemOf(doc) : undefined;
  }

  async has(id: string): Promise<boolean> {
    return (await this.col.findOne({ _id: id }, { projection: { _id: 1 } })) !== null;
  }

  /** Which of these IDs are here: as themselves or as a retired item's successor, never a retired item alone */
  async existing(ids: readonly string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const docs = await this.col.find({ _id: { $in: [...ids] }, ...LIVE }, { projection: { _id: 1 } }).toArray();
    const found = new Set(docs.map((d) => d._id));
    const rest = ids.filter((id) => !found.has(id));
    if (rest.length > 0) {
      for (const d of await this.col.find({ succeeds: { $in: rest }, ...LIVE }, { projection: { succeeds: 1 } }).toArray()) if (d.succeeds) found.add(d.succeeds);
    }
    return found;
  }

  /**
   * When the newest item of a source arrived here; null when there is none.
   * With `folder`, only items from that folder count (and items from before
   * 0.3.3, which know no folder in their head); with `since`, only items that
   * arrived then or later (a source deleted and created anew under the same
   * name is another source).
   */
  async newestReceived(source: string, opts: { folder?: string; since?: string } = {}): Promise<string | null> {
    const doc = await this.col
      .find(
        {
          source,
          ...LIVE,
          ...(opts.since ? { received_at: { $gte: opts.since } } : {}),
          ...(opts.folder ? { $or: [{ "head.folder": opts.folder }, { head: { $exists: false } }] } : {}),
        },
        { projection: { received_at: 1 } },
      )
      .sort({ received_at: -1 })
      .limit(1)
      .next();
    return doc?.received_at ?? null;
  }

  /**
   * The router made its runs for the item: routed, unless a release came in
   * between (`gen` is the count of releases it read). Then the item stays
   * unrouted for the agent that gave it back, and only the runs are noted.
   */
  async markRouted(id: string, runs: readonly string[], gen = 0): Promise<void> {
    const res = await this.col.updateOne(
      { _id: id, route_gen: gen === 0 ? { $in: [0, null] } : gen } as Filter<InboxDoc>,
      { $set: { routed_at: new Date().toISOString() }, $unset: { reoffer: "" }, $addToSet: { runs: { $each: [...runs] } } },
    );
    if (res.matchedCount === 0 && runs.length > 0) await this.col.updateOne({ _id: id }, { $addToSet: { runs: { $each: [...runs] } } });
  }

  /** Runs made for an item after its routing (a source's or an agent's backfill). */
  async addRuns(id: string, runs: readonly string[]): Promise<void> {
    if (runs.length > 0) await this.col.updateOne({ _id: id }, { $addToSet: { runs: { $each: [...runs] } } });
  }

  /**
   * Removes routed items that arrived before `before` and that `inUse` does
   * not name (a run still going, or one that ended after `before`), with their
   * files. Pages past items in use, so a backlog that waits cannot hold up the
   * rest; looks at most at `scan` items per call and removes at most `limit`.
   * A call that stops before the end leaves its place, and the next call goes
   * on from there (from the oldest again once one reached the end): thousands
   * of old items in use cannot keep the cleanup from what lies behind them.
   * Returns how many it removed.
   */
  async prune(before: string, inUse: (ids: string[]) => Promise<Set<string>>, limit = 200, scan = 5_000): Promise<number> {
    const PAGE = 500;
    let removed = 0;
    let scanned = 0;
    let after = this.pruneFrom;
    let end = false;
    while (removed < limit && scanned < scan) {
      const docs = await this.col
        .find(
          {
            $and: [
              { received_at: { $lt: before }, routed_at: { $ne: null } },
              ...(after ? [{ $or: [{ received_at: { $gt: after.received_at } }, { received_at: after.received_at, _id: { $gt: after._id } }] }] : []),
            ],
          },
          { projection: { _id: 1, blob: 1, received_at: 1 } },
        )
        .sort({ received_at: 1, _id: 1 })
        .limit(PAGE)
        .toArray();
      if (docs.length === 0) {
        end = true;
        break;
      }
      scanned += docs.length;
      const busy = await inUse(docs.map((d) => d._id));
      const gone = docs.filter((d) => !busy.has(d._id)).slice(0, limit - removed);
      if (gone.length > 0) {
        await this.col.deleteMany({ _id: { $in: gone.map((d) => d._id) } });
        for (const d of gone) if (d.blob) await this.blobs.delete(d.blob).catch(() => {});
        // How the router gave each item to its agents goes with it: routes live as long as their item
        for (const d of gone) await this.db.collection<{ _id: string }>("routes").deleteMany({ _id: { $regex: `^${escapeRegex(d._id)}\\|` } });
        removed += gone.length;
      }
      const last = docs[docs.length - 1]!;
      after = { received_at: last.received_at, _id: last._id };
      if (docs.length < PAGE) {
        end = true;
        break;
      }
    }
    this.pruneFrom = end ? undefined : after;
    return removed;
  }

  async counts(): Promise<InboxCounts> {
    const [total, unrouted] = await Promise.all([this.col.countDocuments({}), this.col.countDocuments({ routed_at: null })]);
    return { total, unrouted };
  }

  /** The head as stored; an item from before 0.3.3 gets its head written once. */
  private async headOfDoc(doc: Omit<InboxDoc, "item"> & { item?: string | null }): Promise<InboxHead> {
    const routing = { ...(doc.route_gen ? { route_gen: doc.route_gen } : {}), ...(doc.reoffer && doc.reoffer.length > 0 ? { reoffer: doc.reoffer } : {}) };
    if (doc.head) return { ...doc.head, received_at: doc.received_at, ...routing };
    const full = await this.col.findOne({ _id: doc._id });
    if (!full) throw new Error(`Inbox: Item ${doc._id} ist verschwunden`);
    const head = headOf(await this.itemOf(full));
    await this.col.updateOne({ _id: doc._id, head: { $exists: false } }, { $set: { head } });
    return { ...head, received_at: doc.received_at, ...routing };
  }

  private async itemOf(doc: InboxDoc): Promise<IncomingItem> {
    const json = doc.blob ? await this.readBlob(doc.blob) : (doc.item ?? "null");
    return JSON.parse(json) as IncomingItem;
  }

  private async putBlob(id: string, json: string): Promise<ObjectId> {
    const blob = new ObjectId();
    const upload = this.blobs.openUploadStreamWithId(blob, id, { metadata: { item: id } });
    const finished = new Promise<void>((resolve, reject) => {
      upload.once("finish", () => resolve());
      upload.once("error", reject);
    });
    // Awaited below; an error while a slice waits is thrown there and must not count as unhandled here
    finished.catch(() => undefined);
    // In slices, so that the item's JSON (a mail of 25 MB is about 70 MB of it) is not copied once more whole; the two
    // halves of a character beyond the BMP stay in one slice
    for (let at = 0; at < json.length; ) {
      let end = Math.min(json.length, at + BLOB_SLICE);
      const last = json.charCodeAt(end - 1);
      if (end < json.length && last >= 0xd800 && last <= 0xdbff) end--;
      if (!upload.write(json.slice(at, end), "utf8")) await once(upload, "drain");
      at = end;
    }
    upload.end();
    await finished;
    return blob;
  }

  private async readBlob(id: ObjectId): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of this.blobs.openDownloadStream(id)) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }
}
