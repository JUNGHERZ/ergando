// A memory redaction at work: beyond the version, the content goes from the
// logs of the runs that read the version with memory.read or wrote it
// (src/core/memory-redact.ts has the rules), from the webhook deliveries of
// those runs and from the assistant's conversations.
//
// The steps: the writer and the readers known at the start are scrubbed, then
// the memory is redacted (the version holds the marker from then on), then
// every run whose latest read is at or after the start is scrubbed again (a
// known one too: it may have read once more meanwhile), with the writer, and
// every conversation. A conversation busy with a message is looked at again
// once it is free, and the conversations written since the start once more.
// A request does at most `inRequestRuns` runs itself; a version read by more
// goes on in the background, and the answer says how many runs are pending.
// The readers are read a page at a time, never all at once.
//
// A read whose result is not in its run's log yet: memory.read notes its call
// as open, and the runner takes it out once the result is written. Before a
// run is scrubbed its open reads are looked at; a run with one is watched, and
// once its reads are written (or the run ended, or `readsSettleMs` went by) it
// is scrubbed again. A read noted after the commit gets the marker in place of
// what it fetched (MemoryStore.noteRead). So no read's result reaches a log
// after its run was scrubbed for the last time, however slow the run: no sweep
// after a fixed time.
//
// With ERGANDO_MASTER_KEY the redaction keeps a pending document while it
// works (`memory_redactions`): the content as text and the `also` strings,
// sealed with AES-256-GCM under the master key and bound to the document, with
// a lease the worker renews. A daemon takes over a pending one whose lease ran
// out (the process died, or ended before the background was done), at its
// start and every minute after, and finishes it: the memory if it was not
// redacted yet, every run, the sweep, the conversations. The sealed copy goes
// when the redaction is done. Without a master key nothing is kept: the
// redaction finishes in the process that began it, and of one cut short
// memory.redact called again can only apply the exact rules and `also`.

import { randomUUID } from "node:crypto";
import type { Collection, Db } from "mongodb";
import type { StateStore } from "./store.js";
import { TERMINAL } from "./run-log.js";
import type { SecretBox, Sealed } from "./secret-box.js";
import { MEMORY_REDACT_REASON_MAX, MemoryError, redactionMarker, type MemoryDoor, type MemoryStore } from "./memory.js";
import { contentText, scrubberOf, scrubDetail, scrubEvent, scrubFree, scrubPayload, type RedactTarget, type Scrubber } from "./memory-redact.js";

/** How many runs a request scrubs itself before the rest goes on in the background */
export const REDACTION_IN_REQUEST_RUNS = 200;
/** Runs read a page at a time */
const PAGE = 100;
/** A pending redaction's lease, renewed while it is worked on */
const LEASE_MS = 2 * 60_000;
/** How long a redaction waits for reads on their way into a log: longer than a run's lease and its takeover */
export const READS_SETTLE_MS = 5 * 60_000;
/** How often a daemon looks for pending redactions nobody works on */
const RESUME_EVERY_MS = 60_000;
/** A conversation busy with a message is waited for at most this long (the assistant's longest message and more) */
const BUSY_WAIT_MS = 7 * 60_000;

/** The texts a redaction rewrites outside the run logs: the assistant's conversations (src/assistant/store.ts) */
export interface ConversationTexts {
  rewriteTexts(edit: (text: string) => string, opts?: { since?: Date; ids?: readonly string[]; dryRun?: boolean; owners?: readonly string[] }): Promise<{ changed: number; busy: string[] }>;
}

/** A redaction under way, as the database keeps it while it works */
interface PendingDoc {
  _id: string;
  store: string;
  path: string;
  version: number;
  sha256: string;
  /** The redaction as the version gets it: the marker is made from these */
  reason: string;
  who: string;
  via: MemoryDoor;
  at: Date;
  writer?: string;
  /** `{ text, also }` as JSON, sealed under ERGANDO_MASTER_KEY and bound to this document */
  sealed: Sealed;
  /** Before the first run was scrubbed: a read at or after it is scrubbed again */
  started_at: Date;
  /** The memory holds the marker */
  committed_at?: Date;
  /** The owners of the conversations it cleans; absent: every one */
  owners?: string[];
  owner: string;
  lease_until: Date;
  created_at: Date;
}

/** Where a redaction's runs are: the version, and the run that wrote it */
export interface RedactWhere {
  store: string;
  path: string;
  version: number;
  sha256: string;
  writer?: string;
}

/**
 * Whose conversations of the assistant a redaction looks at and cleans: those of these owners only
 * (`client:<token>`, `start`), when the redaction comes from a token limited to groups; absent: every one
 */
export interface ConversationScope {
  owners?: readonly string[];
}

/** What a redaction changed: runs looked at, events, webhook deliveries and conversations changed, runs left for the background */
export interface RedactCounts {
  runs: number;
  events: number;
  deliveries: number;
  conversations: number;
  pending_runs: number;
}

type Redaction = { reason: string; who: string; via: MemoryDoor; at: Date };

const bound = (id: string): string => `memory-redaction:${id}`;
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class MemoryRedactions {
  /** How many runs a request scrubs itself (tests set fewer) */
  inRequestRuns = REDACTION_IN_REQUEST_RUNS;
  /** How long it waits at most for reads on their way into a log (tests set less) */
  readsSettleMs = READS_SETTLE_MS;
  /** How often it looks whether those reads are written (tests set less) */
  settlePollMs = 250;
  /** How often a conversation busy with a message is looked at again (tests set less) */
  busyPollMs = 2_000;
  stopping = false;
  private readonly work = new Set<Promise<void>>();
  private readonly sleepers = new Set<() => void>();
  private timer: NodeJS.Timeout | null = null;
  /** Pending ones this process could not open (no or another master key): said once, not tried every minute */
  private readonly unopened = new Set<string>();

  constructor(
    readonly deps: {
      db: Db;
      memory: MemoryStore;
      store: StateStore;
      conversations?: ConversationTexts;
      box: SecretBox | null;
      owner: string;
      log: (line: string) => void;
    },
  ) {}

  get pending(): Collection<PendingDoc> {
    return this.deps.db.collection<PendingDoc>("memory_redactions");
  }

  async init(): Promise<void> {
    await this.pending.createIndex({ store: 1, path: 1, version: 1 });
  }

  /** What a redaction would change outside the run logs (its preview): the conversations, the deliveries of its runs */
  async preview(s: Scrubber, where: RedactWhere, scope: ConversationScope = {}): Promise<{ conversations: number; deliveries: number }> {
    const conversations = this.deps.conversations
      ? (await this.deps.conversations.rewriteTexts((t) => scrubFree(t, s), { dryRun: true, ...(scope.owners ? { owners: scope.owners } : {}) })).changed
      : 0;
    const edit = (p: string): string | undefined => scrubPayload(p, s);
    let deliveries = where.writer !== undefined ? await this.deps.store.rewriteDeliveries([where.writer], edit, { dryRun: true }) : 0;
    let after: string | undefined;
    for (;;) {
      const page = await this.deps.memory.readerPage(where.store, where.path, where.version, { ...(after !== undefined ? { after } : {}), limit: 500 });
      const runs = page.runs.filter((r) => r !== where.writer);
      if (runs.length > 0) deliveries += await this.deps.store.rewriteDeliveries(runs, edit, { dryRun: true });
      if (page.last === undefined || page.runs.length < 500) break;
      after = page.last;
    }
    return { conversations, deliveries };
  }

  /**
   * A confirmed redaction: the known runs, the memory, the runs read since and the conversations, as far as the
   * request goes; the rest, the sweep and the conversations busy now in the background. Throws what memory.redact
   * throws (the version gone meanwhile), and then keeps nothing.
   */
  async redact(req: RedactWhere & ConversationScope & { content: Buffer; reason: string; who: string; via: MemoryDoor; also: readonly string[] }): Promise<{
    result: Awaited<ReturnType<MemoryStore["redact"]>>;
    counts: RedactCounts;
  }> {
    const memory = this.deps.memory;
    // The marker as the memory makes it (its reason cut the same way); a read at or after the start is looked at again
    const redaction: Redaction = { reason: req.reason.slice(0, MEMORY_REDACT_REASON_MAX), who: req.who, via: req.via, at: memory.now() };
    const startedAt = memory.now();
    const target: RedactTarget = { ...pick(req), text: contentText(req.content), marker: redactionMarker(redaction), also: [...req.also] };
    let docId: string | null = null;
    if (this.deps.box) {
      docId = randomUUID();
      await this.pending.insertOne({
        _id: docId,
        ...pick(req),
        ...redaction,
        sealed: this.deps.box.seal(JSON.stringify({ text: target.text, also: target.also }), bound(docId)),
        started_at: startedAt,
        ...(req.owners ? { owners: [...req.owners] } : {}),
        owner: this.deps.owner,
        lease_until: new Date(Date.now() + LEASE_MS),
        created_at: new Date(),
      });
    }
    const job = new Job(this, scrubberOf(target), pick(req), startedAt, docId, { committed: false, redaction }, req.owners);
    const budget = { left: this.inRequestRuns };
    let result: Awaited<ReturnType<MemoryStore["redact"]>>;
    let knownDone: boolean;
    try {
      // The runs' logs first, while the content is known; then the memory
      knownDone = await job.known(budget);
      result = await memory.redact(req.store, req.path, req.version, redaction);
    } catch (err) {
      // Nothing was redacted: nothing is kept, the caller hears why
      await job.close().catch(() => undefined);
      throw err;
    }
    // From here on the memory holds the marker: what fails now, the background does again
    let sinceDone = false;
    try {
      await job.committed();
      // The runs that read the version since the start (a known one again), the writer, the conversations
      sinceDone = knownDone ? await job.since(budget) : false;
      await job.allConversations();
    } catch (err) {
      knownDone = false;
      this.deps.log(`[memory] Schwärzung von ${req.store}/${req.path} Version ${req.version} geht im Hintergrund weiter: ${errText(err)}`);
    }
    const counts = { ...job.counts(), pending_runs: await job.pendingRuns(knownDone, sinceDone).catch(() => 0) };
    const done = knownDone;
    this.background(() => job.finish(done, sinceDone));
    return { result, counts };
  }

  /**
   * A version redacted already, asked again: a redaction of it cut short whose sealed copy is left goes on here;
   * else the logs of its runs are scrubbed by what is still known (the exact rules) and the `also` strings, these
   * also from the conversations
   */
  async again(req: RedactWhere & ConversationScope & { marker: string; also: readonly string[] }): Promise<RedactCounts & { resumed: boolean }> {
    for (const doc of await this.pending.find({ store: req.store, path: req.path, version: req.version, lease_until: { $lt: new Date() } }, { projection: { _id: 1 } }).toArray()) {
      const job = await this.take(doc._id);
      if (!job) continue;
      const budget = { left: this.inRequestRuns };
      const knownDone = await job.known(budget);
      if (!job.isCommitted) await job.commit();
      const sinceDone = knownDone ? await job.since(budget) : false;
      await job.allConversations();
      const counts = { ...job.counts(), pending_runs: await job.pendingRuns(knownDone, sinceDone) };
      this.background(() => job.finish(knownDone, sinceDone));
      return { ...counts, resumed: true };
    }
    const target: RedactTarget = { ...pick(req), text: null, marker: req.marker, also: [...req.also] };
    const job = new Job(this, scrubberOf(target), pick(req), this.deps.memory.now(), null, undefined, req.owners);
    const knownDone = await job.known({ left: this.inRequestRuns });
    if (req.also.length > 0) await job.allConversations();
    const counts = { ...job.counts(), pending_runs: await job.pendingRuns(knownDone, true) };
    if (!knownDone || job.watching) this.background(() => job.rest());
    return { ...counts, resumed: false };
  }

  /** Takes over a pending redaction whose lease ran out, opened with the master key; null when another holds it or it does not open */
  private async take(id: string): Promise<Job | null> {
    if (!this.deps.box || this.unopened.has(id)) return null;
    const now = new Date();
    const doc = await this.pending.findOneAndUpdate({ _id: id, lease_until: { $lt: now } }, { $set: { owner: this.deps.owner, lease_until: new Date(now.getTime() + LEASE_MS) } }, { returnDocument: "after" });
    if (!doc) return null;
    let opened: { text: string | null; also: string[] };
    try {
      opened = JSON.parse(this.deps.box.open(doc.sealed, bound(doc._id))) as { text: string | null; also: string[] };
    } catch (err) {
      this.unopened.add(id);
      this.deps.log(`[memory] Schwärzung von ${doc.store}/${doc.path} Version ${doc.version} lässt sich nicht fortsetzen: ${errText(err)}`);
      await this.pending.updateOne({ _id: id, owner: this.deps.owner }, { $set: { lease_until: new Date(0) } });
      return null;
    }
    const redaction: Redaction = { reason: doc.reason, who: doc.who, via: doc.via, at: doc.at };
    const target: RedactTarget = { ...pick(doc), text: opened.text, marker: redactionMarker(redaction), also: opened.also };
    return new Job(this, scrubberOf(target), pick(doc), doc.started_at, doc._id, { committed: doc.committed_at !== undefined, redaction }, doc.owners);
  }

  /** The pending redactions nobody works on, taken over and finished in the background; how many */
  async resumeDue(): Promise<number> {
    if (!this.deps.box || this.stopping) return 0;
    let n = 0;
    for (const d of await this.pending.find({ lease_until: { $lt: new Date() } }, { projection: { _id: 1 } }).toArray()) {
      const job = await this.take(d._id);
      if (!job) continue;
      n += 1;
      this.deps.log(`[memory] Schwärzung von ${job.where.store}/${job.where.path} Version ${job.where.version} wird fortgesetzt (begonnen ${job.startedAt.toISOString()})`);
      this.background(async () => {
        const knownDone = await job.known({ left: Infinity });
        if (!knownDone) return;
        if (!job.isCommitted) await job.commit();
        await job.finish(true, false);
      });
    }
    return n;
  }

  /** The daemon's part: pending redactions taken over at the start and every minute after */
  start(): void {
    if (this.timer || this.stopping) return;
    const tick = (): void => {
      void this.resumeDue().catch((err: unknown) => this.deps.log(`[memory] Offene Schwärzungen nicht geprüft: ${errText(err)}`));
    };
    tick();
    this.timer = setInterval(tick, RESUME_EVERY_MS);
    this.timer.unref();
  }

  /** Stops: the work under way ends at its next step, and what it left the next process takes over at once */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const wake of [...this.sleepers]) wake();
    await this.settled();
    if (this.deps.box) await this.pending.updateMany({ owner: this.deps.owner }, { $set: { lease_until: new Date(0) } }).catch(() => undefined);
  }

  /** Waits until the background work is done (tests) */
  async settled(): Promise<void> {
    while (this.work.size > 0) await Promise.allSettled([...this.work]);
  }

  background(fn: () => Promise<void>): void {
    const p: Promise<void> = fn()
      .catch((err: unknown) => this.deps.log(`[memory] Schwärzung nicht zu Ende gebracht: ${errText(err)}`))
      .finally(() => {
        this.work.delete(p);
      });
    this.work.add(p);
  }

  /** Waits, shorter when the process stops */
  pause(ms: number): Promise<void> {
    if (this.stopping) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.sleepers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.sleepers.add(done);
    });
  }
}

/** The version and the writer of a request or a pending document */
function pick(r: RedactWhere): RedactWhere {
  return { store: r.store, path: r.path, version: r.version, sha256: r.sha256, ...(r.writer !== undefined ? { writer: r.writer } : {}) };
}

/** One redaction's runs and conversations, step by step */
class Job {
  private readonly seen = new Set<string>();
  private events = 0;
  private deliveries = 0;
  private conversations = 0;
  /** The known readers: the record of the last one scrubbed, and how many */
  private cursor: string | undefined;
  private knownCount = 0;
  private writerDone = false;
  private busy = new Set<string>();
  /**
   * Runs with a read of the version on its way into their log when they were scrubbed, with those reads' calls:
   * scrubbed again once these are written (a read after the commit gets the marker and is not waited for)
   */
  private readonly watched = new Map<string, Set<string>>();
  /** Every conversation was looked at once (at the end only those written since the start are looked at again) */
  private allSeen = false;
  private renewedAt = Date.now();
  isCommitted: boolean;

  constructor(
    private readonly svc: MemoryRedactions,
    readonly s: Scrubber,
    readonly where: RedactWhere,
    readonly startedAt: Date,
    private readonly docId: string | null,
    /** The redaction as the memory gets it; without it the memory is redacted already */
    private readonly redaction?: { committed: boolean; redaction: Redaction },
    /** The owners of the conversations it cleans; absent: every one */
    private readonly owners?: readonly string[],
  ) {
    this.isCommitted = redaction?.committed ?? true;
  }

  /** Runs with a read on its way into their log are waited for */
  get watching(): boolean {
    return this.watched.size > 0;
  }

  counts(): Omit<RedactCounts, "pending_runs"> {
    return { runs: this.seen.size, events: this.events, deliveries: this.deliveries, conversations: this.conversations };
  }

  /**
   * Runs' logs and details one by one, the webhook deliveries of them at once. A run whose read of the version is
   * on its way into its log is watched first (before its log is read: a read written before that is in the log)
   */
  private async scrub(runs: readonly string[], watch = true): Promise<void> {
    if (runs.length === 0) return;
    const store = this.svc.deps.store;
    if (watch) {
      const { store: s, path, version } = this.where;
      for (const r of await this.svc.deps.memory.openReads(s, path, version, runs)) {
        const calls = this.watched.get(r.run) ?? new Set<string>();
        for (const call of r.open) calls.add(call);
        this.watched.set(r.run, calls);
      }
    }
    for (const run of runs) {
      this.events += await store.rewriteRunLog(run, { event: (ev) => scrubEvent(ev, this.s), detail: (d) => scrubDetail(d, this.s) });
      this.seen.add(run);
    }
    this.deliveries += await store.rewriteDeliveries(runs, (p) => scrubPayload(p, this.s));
  }

  /** The lease, renewed while it is worked on */
  private async renew(): Promise<void> {
    if (!this.docId || Date.now() - this.renewedAt < LEASE_MS / 3) return;
    this.renewedAt = Date.now();
    await this.svc.pending.updateOne({ _id: this.docId, owner: this.svc.deps.owner }, { $set: { lease_until: new Date(Date.now() + LEASE_MS) } });
  }

  /** The writer, then the readers a page at a time, while the budget lasts; true when every one was scrubbed */
  async known(budget: { left: number }): Promise<boolean> {
    const { store, path, version, writer } = this.where;
    if (writer !== undefined && !this.writerDone) {
      if (budget.left <= 0) return false;
      await this.scrub([writer]);
      this.writerDone = true;
      budget.left -= 1;
    }
    for (;;) {
      if (this.svc.stopping || budget.left <= 0) return false;
      const limit = Math.min(PAGE, budget.left);
      const page = await this.svc.deps.memory.readerPage(store, path, version, { ...(this.cursor !== undefined ? { after: this.cursor } : {}), limit });
      await this.scrub(page.runs.filter((r) => !this.seen.has(r)));
      this.knownCount += page.runs.length;
      budget.left -= page.runs.length;
      if (page.last !== undefined) this.cursor = page.last;
      await this.renew();
      if (page.runs.length < limit) return true;
    }
  }

  /** Every run whose latest read is at or after the start (a known one again), then the writer; true when all were */
  async since(budget: { left: number }): Promise<boolean> {
    const { store, path, version, writer } = this.where;
    let after: string | undefined;
    for (;;) {
      if (this.svc.stopping || budget.left <= 0) return false;
      const limit = Math.min(PAGE, budget.left);
      const page = await this.svc.deps.memory.readerPage(store, path, version, { ...(after !== undefined ? { after } : {}), since: this.startedAt, limit });
      await this.scrub(page.runs);
      budget.left -= page.runs.length;
      if (page.last !== undefined) after = page.last;
      await this.renew();
      if (page.runs.length < limit) break;
    }
    if (writer !== undefined) {
      if (budget.left <= 0) return false;
      await this.scrub([writer]);
      budget.left -= 1;
    }
    return true;
  }

  /** How many runs are left for the background: those not looked at yet, and those watched for a read on its way */
  async pendingRuns(knownDone: boolean, sinceDone: boolean): Promise<number> {
    const { store, path, version, writer } = this.where;
    if (!knownDone) return Math.max(0, (await this.svc.deps.memory.readerCount(store, path, version)) - this.knownCount) + (writer !== undefined && !this.writerDone ? 1 : 0) + this.watched.size;
    return (sinceDone ? 0 : await this.svc.deps.memory.readerCount(store, path, version, this.startedAt)) + this.watched.size;
  }

  /**
   * Waits until the reads of the version that were on their way into a log when their run was scrubbed are written,
   * then scrubs those runs again. Every read noted before the commit had its run scrubbed after it was
   * noted (the readers known at the start, or those read since the start), and a read noted after the commit gets
   * the marker: so these are all there is to wait for. A run that ended writes nothing more; after `readsSettleMs`
   * it goes on anyway and says which runs still had a read open. False when the process stops (the pending copy
   * stays for the next one).
   */
  private async settle(): Promise<boolean> {
    const svc = this.svc;
    const { store, path, version } = this.where;
    const until = Date.now() + svc.readsSettleMs;
    for (;;) {
      if (svc.stopping) return false;
      const ended: string[] = [];
      const live: string[] = [];
      for (const r of await svc.deps.memory.openReads(store, path, version, [...this.watched.keys()])) {
        const calls = this.watched.get(r.run);
        if (!calls || !r.open.some((call) => calls.has(call))) continue;
        const row = await svc.deps.store.getRun(r.run);
        (row && !TERMINAL.has(row.status) ? live : ended).push(r.run);
      }
      // A run that ended between its read and writing its result (a crash) writes nothing more
      await svc.deps.memory.dropOpenReads(store, path, version, ended);
      if (live.length === 0) break;
      if (Date.now() >= until) {
        svc.deps.log(`[memory] Schwärzung von ${store}/${path} Version ${version}: ${live.length} Läufe mit einem noch nicht geschriebenen Lesen nach ${Math.round(svc.readsSettleMs / 1000)} s ohne Ergebnis, trotzdem bereinigt: ${live.slice(0, 10).join(", ")}`);
        break;
      }
      await svc.pause(svc.settlePollMs);
      await this.renew();
    }
    const runs = [...this.watched.keys()];
    for (let i = 0; i < runs.length; i += PAGE) {
      if (svc.stopping) return false;
      await this.scrub(runs.slice(i, i + PAGE), false);
      await this.renew();
    }
    this.watched.clear();
    return true;
  }

  /** The memory redacted, for a redaction taken over before it got there (a version gone meanwhile has nothing left) */
  async commit(): Promise<void> {
    const r = this.redaction?.redaction;
    if (r) {
      try {
        await this.svc.deps.memory.redact(this.where.store, this.where.path, this.where.version, r);
      } catch (err) {
        if (!(err instanceof MemoryError) || (err.code !== "not_found" && err.code !== "no_content" && err.code !== "unknown_store")) throw err;
      }
    }
    await this.committed();
  }

  async committed(): Promise<void> {
    this.isCommitted = true;
    if (this.docId) await this.svc.pending.updateOne({ _id: this.docId }, { $set: { committed_at: new Date() } });
  }

  private readonly edit = (text: string): string => scrubFree(text, this.s);

  /** Every conversation of the assistant (or those written since a time); the busy ones are noted */
  async allConversations(since?: Date): Promise<void> {
    const c = this.svc.deps.conversations;
    if (!c) return;
    const res = await c.rewriteTexts(this.edit, { ...(since ? { since } : {}), ...(this.owners ? { owners: this.owners } : {}) });
    this.conversations += res.changed;
    for (const id of res.busy) this.busy.add(id);
    if (!since) this.allSeen = true;
  }

  /** The conversations busy with a message, looked at again once free: that message writes back what it held */
  private async busyConversations(): Promise<void> {
    const c = this.svc.deps.conversations;
    if (!c) return;
    const until = Date.now() + BUSY_WAIT_MS;
    while (this.busy.size > 0 && !this.svc.stopping && Date.now() < until) {
      await this.svc.pause(this.svc.busyPollMs);
      await this.renew();
      const res = await c.rewriteTexts(this.edit, { ids: [...this.busy], ...(this.owners ? { owners: this.owners } : {}) });
      this.conversations += res.changed;
      this.busy = new Set(res.busy);
    }
  }

  /** The rest of a redaction in the background: runs not done, reads on their way, the conversations; then the sealed copy goes */
  async finish(knownDone: boolean, sinceDone: boolean): Promise<void> {
    const before = this.counts();
    const all = { left: Infinity };
    if (!knownDone && !(await this.known(all))) return;
    if (!sinceDone && !(await this.since(all))) return;
    // Reads whose result was not in their run's log yet when the run was looked at
    if (!(await this.settle())) return;
    await this.allConversations(this.allSeen ? this.startedAt : undefined);
    await this.busyConversations();
    if (this.svc.stopping) return;
    await this.close();
    const after = this.counts();
    const more = { events: after.events - before.events, deliveries: after.deliveries - before.deliveries, conversations: after.conversations - before.conversations };
    if (this.docId !== null || more.events > 0 || more.deliveries > 0 || more.conversations > 0) {
      this.svc.deps.log(
        `[memory] Schwärzung von ${this.where.store}/${this.where.path} Version ${this.where.version} abgeschlossen: ${after.runs} Läufe; im Hintergrund ${more.events} Ereignisse, ${more.deliveries} Webhook-Zustellungen und ${more.conversations} Gespräche des Assistenten bereinigt`,
      );
    }
  }

  /** The rest of the known runs and their reads on their way (a redaction asked again without its sealed copy) */
  async rest(): Promise<void> {
    if (await this.known({ left: Infinity })) await this.settle();
  }

  /** The pending document goes: the redaction is done, or the memory was never redacted */
  async close(): Promise<void> {
    if (this.docId) await this.svc.pending.deleteOne({ _id: this.docId });
  }
}
