// The global live stream over several core processes. What a
// process tells on its bus (passes, runs, tool steps, escalations, log lines)
// happens in that process only; with several cores behind one address the web
// UI and `ergando watch` are connected to any one of them. So each process
// writes what the global stream shows into a capped collection (live), and
// every process follows that collection with a change stream and hands it to
// its stream's clients: what any core tells arrives at every client, once and
// in the order it was written. The changes of runs (run:state) come from the
// runs themselves in every process already and stay on the bus.
//
// Each event gets a number (id:) for Last-Event-ID: unique over all processes
// (each takes a block of numbers at a time), and a client that comes back gets
// what was written after the event of its number, in the collection's order,
// as long as that event is still among the newest ones kept.

import { MongoServerError, type ChangeStream, type ChangeStreamDocument, type Collection, type Db, type ResumeToken } from "mongodb";
import type { BusEnvelope, BusEventType, EventBus } from "../engine/bus.js";

/** What goes through the feed: what the global stream shows, but a run's state and log (those come from the runs) */
export const FEED_TYPES: ReadonlySet<BusEventType> = new Set<BusEventType>(["poll:start", "poll:end", "run:start", "run:tool", "run:end", "run:changed", "escalation", "sources:refresh", "log"]);

/** An event of the feed as a stream hands it out */
export interface FeedEvent {
  id: number;
  type: BusEventType;
  data: Record<string, unknown>;
}

interface LiveDoc {
  n: number;
  /** The process that told it */
  origin: string;
  type: BusEventType;
  data: Record<string, unknown>;
  at: Date;
}

/** How many numbers a process takes at a time */
const BLOCK = 1_000;
/** An event larger than this goes with its detail cut, or not at all */
const MAX_EVENT_BYTES = 32_000;
/** How often at most a write that failed is said: the warning is a log line, which goes to the feed itself */
const WARN_EVERY_MS = 60_000;

export interface LiveFeedOptions {
  /** The most events kept and the most bytes (a capped collection: the oldest go first) */
  maxEvents?: number;
  maxBytes?: number;
  log?: (line: string) => void;
  /**
   * The database seen whole, when `db` is a tenant's view of it (which makes no collections): the capped collection is
   * made there, once for every tenant; each tenant's feed then reads and writes its own events through its view
   */
  whole?: Db;
}

export class LiveFeed {
  private readonly listeners = new Set<(e: FeedEvent) => void>();
  private readonly resets = new Set<() => void>();
  private readonly queue: LiveDoc[] = [];
  private flushing: Promise<void> | null = null;
  private next = 0;
  private last = 0;
  private unsubscribe: (() => void) | null = null;
  private stream: ChangeStream<LiveDoc> | null = null;
  private closed = false;
  private following: Promise<void> | null = null;
  /** When a failed write was said last, and how many events went unwritten since */
  private warnedAt = 0;
  private unwritten = 0;
  private ready: Promise<void> | null = null;
  private wake: (() => void) | null = null;

  private constructor(
    private readonly db: Db,
    private readonly col: Collection<LiveDoc>,
    private readonly origin: string,
    private readonly log: (line: string) => void,
  ) {}

  /** Makes the collection (once, by whichever process comes first) and starts writing what `bus` tells */
  static async open(db: Db, bus: EventBus, origin: string, opts: LiveFeedOptions = {}): Promise<LiveFeed> {
    try {
      await (opts.whole ?? db).createCollection("live", { capped: true, size: opts.maxBytes ?? 16 * 1024 * 1024, max: opts.maxEvents ?? 5_000 });
    } catch (err) {
      // There already (48: NamespaceExists)
      if (!(err instanceof MongoServerError && err.code === 48)) throw err;
    }
    const col = db.collection<LiveDoc>("live");
    await col.createIndex({ n: 1 });
    const feed = new LiveFeed(db, col, origin, opts.log ?? (() => {}));
    feed.unsubscribe = bus.subscribe((e) => feed.tell(e));
    return feed;
  }

  /** Follows the collection: resolves once the change stream listens (or its first try failed; it keeps trying) */
  follow(): Promise<void> {
    if (!this.ready) {
      let markReady!: () => void;
      this.ready = new Promise<void>((r) => (markReady = r));
      this.following = this.loop(markReady);
    }
    return this.ready;
  }

  /** What any process wrote from now on; the return value unsubscribes */
  subscribe(listener: (e: FeedEvent) => void, onReset?: () => void): () => void {
    this.listeners.add(listener);
    if (onReset) this.resets.add(onReset);
    return () => {
      this.listeners.delete(listener);
      if (onReset) this.resets.delete(onReset);
    };
  }

  /**
   * What was written after the event numbered `id`, at most `limit`, oldest first; null when that event is no
   * longer among the newest `limit` kept (the client gets a snapshot instead)
   */
  async after(id: number, limit = 500): Promise<FeedEvent[] | null> {
    const newest = await this.col.find({}, { sort: { $natural: -1 }, limit: limit + 1 }).toArray();
    const at = newest.findIndex((d) => d.n === id);
    if (at < 0) return null;
    return newest
      .slice(0, at)
      .reverse()
      .map((d) => ({ id: d.n, type: d.type, data: d.data }));
  }

  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.flushing) await this.flushing.catch(() => undefined);
    await this.stream?.close().catch(() => undefined);
    this.wake?.();
    await this.following?.catch(() => undefined);
    this.listeners.clear();
    this.resets.clear();
  }

  /** An event of this process's bus: written for every process (a few at a time, in order) */
  private tell(e: BusEnvelope): void {
    if (this.closed || !FEED_TYPES.has(e.type)) return;
    const data = fit(e.data as unknown as Record<string, unknown>);
    if (!data) return;
    this.queue.push({ n: 0, origin: this.origin, type: e.type, data, at: new Date() });
    this.flushing ??= this.drain();
  }

  /** Writes until nothing waits, one batch after the other: this process's events keep their order */
  private async drain(): Promise<void> {
    try {
      while (this.queue.length > 0) await this.flush();
    } finally {
      this.flushing = null;
    }
  }

  private async flush(): Promise<void> {
    // The events of this tick go together
    await new Promise((r) => setImmediate(r));
    const batch = this.queue.splice(0);
    if (batch.length === 0) return;
    try {
      for (const doc of batch) doc.n = await this.number();
      await this.col.insertMany(batch, { ordered: true });
    } catch (err) {
      // The live stream must never stop a run: what could not be written is missing from it (the snapshot holds).
      // Said once a minute at most: the warning goes through the bus to this feed again, and with a database that
      // refuses at once it would write itself in a circle
      this.unwritten += batch.length;
      if (Date.now() - this.warnedAt < WARN_EVERY_MS) return;
      this.warnedAt = Date.now();
      const n = this.unwritten;
      this.unwritten = 0;
      this.log(`⚠️  Live-Stream: ${n} Ereignis(se) nicht geschrieben: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The next number of this process: unique over all of them */
  private async number(): Promise<number> {
    if (this.next === 0 || this.next > this.last) {
      const doc = await this.db.collection<{ _id: string; seq: number }>("counters").findOneAndUpdate({ _id: "live" }, { $inc: { seq: BLOCK } }, { upsert: true, returnDocument: "after" });
      if (!doc) throw new Error("Zähler live ließ sich nicht fortschreiben");
      this.last = doc.seq;
      this.next = doc.seq - BLOCK + 1;
    }
    return this.next++;
  }

  /** One change stream that keeps going; after it lost its place, the followers are told to read anew */
  private async loop(markReady: () => void): Promise<void> {
    let token: ResumeToken | undefined;
    let promised = false;
    let backoff = 500;
    while (!this.closed) {
      try {
        const from = token;
        this.stream = this.col.watch<LiveDoc>([{ $match: { operationType: "insert" } }], from ? { startAfter: from } : {});
        const first = await this.stream.tryNext();
        if (promised && !from) for (const r of this.resets) r();
        markReady();
        promised = true;
        backoff = 500;
        if (first) token = this.hand(first);
        else if (this.stream.resumeToken) token = this.stream.resumeToken;
        while (!this.closed) token = this.hand(await this.stream.next());
      } catch (err) {
        if (this.closed) break;
        markReady();
        // A place the database no longer has: from now on, and the followers read anew
        if (err instanceof MongoServerError && (err.code === 286 || err.code === 280 || err.hasErrorLabel("NonResumableChangeStreamError"))) token = undefined;
        this.log(`⚠️  Live-Stream folgt nicht: ${err instanceof Error ? err.message : String(err)}`);
        await this.stream?.close().catch(() => undefined);
        await new Promise<void>((r) => {
          const timer = setTimeout(r, backoff);
          timer.unref?.();
          this.wake = () => {
            clearTimeout(timer);
            r();
          };
        });
        this.wake = null;
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  }

  private hand(change: ChangeStreamDocument<LiveDoc>): ResumeToken {
    if (change.operationType === "insert") {
      const d = change.fullDocument;
      const event: FeedEvent = { id: d.n, type: d.type, data: d.data };
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch {
          // One broken stream must not stop the others
        }
      }
    }
    return change._id as ResumeToken;
  }
}

/** The event as it can go: as it is, with its detail cut, or not at all */
function fit(data: Record<string, unknown>): Record<string, unknown> | null {
  if (Buffer.byteLength(JSON.stringify(data)) <= MAX_EVENT_BYTES) return data;
  const cut: Record<string, unknown> = { ...data };
  for (const key of ["detail", "line", "reason", "subject", "error"]) {
    if (typeof cut[key] === "string") cut[key] = (cut[key] as string).slice(0, 2_000);
  }
  return Buffer.byteLength(JSON.stringify(cut)) <= MAX_EVENT_BYTES ? cut : null;
}
