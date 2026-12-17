// Several core processes on one database. Each process announces
// itself in `cores` and beats every CORE_BEAT_MS; one whose beat is older than
// CORE_ALIVE_MS counts as gone. Work that one process at a time should do
// (collecting from a source and waiting for its news) is held under a lease in
// `leases`: one owner, renewed with the beat, taken over by another process
// once it ran out. A process that ends cleanly gives its leases back and
// leaves the registry; one that dies is no longer alive after CORE_ALIVE_MS,
// and its leases run out after LEASE_MS. The others look for leases nobody
// holds with every beat (`free`): a source's is taken there, not only by the
// next pass.
//
// A lease keeps work apart, it never alone keeps it correct: whatever a lease
// guards stays idempotent (items are unique in the inbox, marks are changed
// compare-and-set), so a process that lost its lease without noticing (a
// stalled event loop) does no harm with the pass it is in.
//
// Every time here goes by the database's clock (src/core/db-clock.ts),
// measured with every beat: a beat, a lease's end and the look at who is alive
// compare times other processes wrote, on hosts whose clocks may differ. A
// process whose clock is 15 s or more off takes no new lease (it keeps renewing
// the ones it holds) until it is back within the limit.

import { hostname } from "node:os";
import { MongoServerError, type Collection, type Db } from "mongodb";
import { ID_SEPARATOR } from "./tenant-db.js";
import { DbClock } from "./db-clock.js";

/** How often a process beats and renews its leases */
export const CORE_BEAT_MS = 10_000;
/** A process whose last beat is older than this counts as gone */
export const CORE_ALIVE_MS = 45_000;
/** How long a lease holds without a beat: then another process takes it over */
export const LEASE_MS = 60_000;

/** A process as the registry knows it */
export interface CoreInfo {
  id: string;
  host: string;
  pid: number;
  version: string;
  started_at: string;
  beat_at: string;
}

/** A lease as held now */
export interface LeaseInfo {
  key: string;
  owner: string;
  since: string;
  until: string;
}

interface CoreDoc {
  _id: string;
  host: string;
  pid: number;
  version: string;
  started_at: Date;
  beat_at: Date;
}

interface LeaseDoc {
  _id: string;
  owner: string;
  since: Date;
  until: Date;
}

export interface ClusterOptions {
  version?: string;
  beatMs?: number;
  aliveMs?: number;
  leaseMs?: number;
  log?: (line: string) => void;
  /** The database's clock, the installation's; without it the cluster measures one of its own */
  clock?: DbClock;
}

export class Cluster {
  private readonly held = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private beating: Promise<void> | null = null;
  private started = false;
  private readonly startedAt = new Date();
  private readonly lostListeners = new Set<(keys: string[]) => void>();
  private readonly beatHooks = new Set<() => Promise<unknown>>();
  /** The database's clock: every beat, lease and look at who is alive goes by it */
  readonly clock: DbClock;

  constructor(
    private readonly db: Db,
    /** This process: the owner of the runs, mails and leases it takes */
    readonly owner: string,
    private readonly opts: ClusterOptions = {},
  ) {
    this.clock = opts.clock ?? new DbClock(db.client);
  }

  private get cores(): Collection<CoreDoc> {
    return this.db.collection<CoreDoc>("cores");
  }

  private get leases(): Collection<LeaseDoc> {
    return this.db.collection<LeaseDoc>("leases");
  }

  get leaseMs(): number {
    return this.opts.leaseMs ?? LEASE_MS;
  }

  private get aliveMs(): number {
    return this.opts.aliveMs ?? CORE_ALIVE_MS;
  }

  async init(): Promise<void> {
    await this.clock.measure().catch(() => null);
    await Promise.all([
      // A process gone for a day leaves the registry; a lease nobody renewed for a day goes too
      this.cores.createIndexes([{ key: { beat_at: 1 }, expireAfterSeconds: 86_400 }]),
      this.leases.createIndexes([{ key: { until: 1 }, expireAfterSeconds: 86_400 }, { key: { owner: 1 } }]),
    ]);
  }

  /** Announces this process and beats from now on */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.beat();
    this.timer = setInterval(() => void this.beat(), this.opts.beatMs ?? CORE_BEAT_MS);
    this.timer.unref();
  }

  /** Gives its leases back and leaves the registry: the others take over with their next beat, not after LEASE_MS */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.started = false;
    await this.beating;
    const keys = [...this.held];
    this.held.clear();
    await this.leases.deleteMany({ owner: this.owner }).catch(() => undefined);
    await this.cores.deleteOne({ _id: this.owner }).catch(() => undefined);
    if (keys.length > 0) this.lost(keys);
  }

  /** Work for every beat (keeping the outbox clear of mails of processes that died, say); a failure waits for the next */
  onBeat(hook: () => Promise<unknown>): () => void {
    this.beatHooks.add(hook);
    return () => this.beatHooks.delete(hook);
  }

  /** Told of leases this process held and no longer holds (taken over, given back) */
  onLost(listener: (keys: string[]) => void): () => void {
    this.lostListeners.add(listener);
    return () => this.lostListeners.delete(listener);
  }

  private lost(keys: string[]): void {
    for (const l of this.lostListeners) {
      try {
        l(keys);
      } catch {
        // A listener that throws does not stop the beat
      }
    }
  }

  /**
   * One beat: the offset from the database's clock measured, the registry, the leases renewed (those taken
   * over meanwhile are given up here), the hooks
   */
  beat(): Promise<void> {
    if (this.beating) return this.beating;
    this.beating = (async () => {
      try {
        // A measurement that fails leaves the last one: the beat itself goes on
        await this.clock.measure().catch((err: unknown) => this.opts.log?.(`[cluster] Uhr der Datenbank nicht gemessen: ${err instanceof Error ? err.message : String(err)}`));
        const now = this.clock.date();
        await this.cores.updateOne(
          { _id: this.owner },
          { $set: { beat_at: now }, $setOnInsert: { host: hostname(), pid: process.pid, version: this.opts.version ?? "", started_at: this.startedAt } },
          { upsert: true },
        );
        await this.renew(now);
        for (const hook of this.beatHooks) await hook().catch((err: unknown) => this.opts.log?.(`[cluster] ${err instanceof Error ? err.message : String(err)}`));
      } catch (err) {
        this.opts.log?.(`[cluster] Herzschlag nicht geschrieben: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        this.beating = null;
      }
    })();
    return this.beating;
  }

  private async renew(now: Date): Promise<void> {
    if (this.held.size === 0) return;
    const keys = [...this.held];
    await this.leases.updateMany({ _id: { $in: keys }, owner: this.owner }, { $set: { until: new Date(now.getTime() + this.leaseMs) } });
    const still = new Set((await this.leases.find({ _id: { $in: keys }, owner: this.owner }, { projection: { _id: 1 } }).toArray()).map((d) => d._id));
    const gone = keys.filter((k) => !still.has(k));
    for (const k of gone) this.held.delete(k);
    if (gone.length > 0) this.lost(gone);
  }

  /**
   * Takes a lease, or renews it when this process has it: true when it is this process's now. One that another
   * process holds and that has not run out stays with it.
   */
  async acquire(key: string): Promise<boolean> {
    // A clock 15 s or more off takes no new lease; one it holds it renews
    if (!this.held.has(key) && this.clock.blocked()) return false;
    const now = this.clock.date();
    try {
      // Taken anew or over from another process, `since` says from when it is this one's
      const doc = await this.leases.findOneAndUpdate(
        { _id: key, $or: [{ owner: this.owner }, { until: { $lt: now } }] },
        [{ $set: { since: { $cond: [{ $eq: ["$owner", this.owner] }, "$since", now] }, owner: this.owner, until: new Date(now.getTime() + this.leaseMs) } }],
        { upsert: true, returnDocument: "after" },
      );
      if (doc?.owner === this.owner) {
        this.held.add(key);
        return true;
      }
    } catch (err) {
      // Another process holds it: the upsert found the document taken
      if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
    }
    if (this.held.delete(key)) this.lost([key]);
    return false;
  }

  /** Gives a lease back (a source deleted, say): another process may take it at once */
  async release(key: string): Promise<void> {
    this.held.delete(key);
    await this.leases.deleteOne({ _id: key, owner: this.owner });
  }

  /** Whether this process holds the lease, as far as it knows (its last beat or acquire) */
  holds(key: string): boolean {
    return this.held.has(key);
  }

  /** The leases this process holds whose key begins with `prefix` */
  heldKeys(prefix = ""): string[] {
    return [...this.held].filter((k) => k.startsWith(prefix));
  }

  /** Of these keys, those nobody holds now: no lease, or one that ran out (a beat takes them) */
  async free(keys: readonly string[]): Promise<string[]> {
    if (keys.length === 0) return [];
    const taken = await this.leases.find({ _id: { $in: [...keys] }, until: { $gte: this.clock.date() } }, { projection: { _id: 1 } }).toArray();
    const held = new Set(taken.map((d) => d._id));
    return keys.filter((k) => !held.has(k));
  }

  /** The leases as held now, whose key begins with `prefix` */
  async leasesOf(prefix = ""): Promise<LeaseInfo[]> {
    const pattern = `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`;
    const docs = await this.leases.find({ _id: { $regex: pattern }, until: { $gte: this.clock.date() } }).sort({ _id: 1 }).toArray();
    return docs.map((d) => ({ key: d._id, owner: d.owner, since: d.since.toISOString(), until: d.until.toISOString() }));
  }

  /** The processes alive now (a beat within CORE_ALIVE_MS), the oldest first */
  async alive(): Promise<CoreInfo[]> {
    const docs = await this.cores
      .find({ beat_at: { $gte: new Date(this.clock.now() - this.aliveMs) } })
      .sort({ started_at: 1, _id: 1 })
      .toArray();
    return docs.map((d) => ({ id: d._id, host: d.host, pid: d.pid, version: d.version, started_at: d.started_at.toISOString(), beat_at: d.beat_at.toISOString() }));
  }

  /** The owners of the processes alive now, this one always among them */
  async aliveIds(): Promise<string[]> {
    const ids = (await this.alive()).map((c) => c.id);
    return ids.includes(this.owner) ? ids : [...ids, this.owner];
  }
}

/**
 * The core processes alive now over the whole installation: each tenant keeps its own registry of the
 * processes that serve it, all in the one collection `cores` seen whole; a process counts once, whichever tenants it
 * serves. `self` is always among them. `now`: the database's time
 */
export async function installationCores(db: Db, self: string, aliveMs = CORE_ALIVE_MS, now = Date.now()): Promise<string[]> {
  const docs = await db
    .collection<{ _id: string }>("cores")
    .find({ beat_at: { $gte: new Date(now - aliveMs) } }, { projection: { _id: 1 } })
    .toArray();
  const owners = new Set(docs.map((d) => String(d._id).split(ID_SEPARATOR).pop() ?? ""));
  owners.delete("");
  owners.add(self);
  return [...owners];
}
