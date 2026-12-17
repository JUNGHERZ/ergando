// The scheduler: the ONLY place where a pass is triggered.
//
// A daemon loop that calls `runTriggersOnce` in a while loop and a
// `POST /api/run` that does the same directly in the HTTP request would have no
// safeguard against each other. Two simultaneous passes, however, access the
// same imapflow connection (which does not tolerate parallel commands), and the
// idempotency gate in the runner has a check-then-act window in which the same
// mail can be processed twice.
//
// Hence: one queue, one job at a time. Whoever wants a pass enqueues it and
// gets a job ID; the result arrives via the event bus. A mail that came in by
// itself asks for a routing pass (route): it routes and works the queue, and
// collects from no source. News in a mailbox that waits with IMAP IDLE
// asks for a pass that collects from that source only (wake); the scheduler
// starts and ends those waits with the daemon, so the CLI never waits.
//
// With several core processes a source is collected on the timer
// and waited on by the process that holds its lease. With every beat a
// process takes the leases of sources nobody holds: one whose
// holder ended cleanly gave it back, one whose holder died let it run out.
// The source then waits for news here at once, and a pass for it collects
// what came meanwhile, instead of both waiting for the next timed pass.

import { randomUUID } from "node:crypto";
import type { InboxStore } from "../core/inbox.js";
import type { RunRow, StateStore } from "../core/store.js";
import type { Runner } from "./runner.js";
import type { TriggerRegistry } from "../triggers/index.js";
import type { EventBus } from "./bus.js";
import { routeOnce, runTriggersOnce, type TriggerRunSummary } from "./loop.js";
import { say } from "../i18n/said.js";
import type { Registry } from "../registry/store.js";
import type { Dispatcher } from "./dispatcher.js";
import type { Cluster } from "../core/cluster.js";

/** A source's lease: the process that holds it collects from it on its timer and waits for its news */
export const SOURCE_LEASE = "source:";
/**
 * Passes a person asked for (run now, agents.run, sources.backfill): they collect from every source, also from one
 * another core process holds; the inbox has each item once and a mark moves compare-and-set, so nothing doubles
 */
const EVERY_SOURCE_REASONS: ReadonlySet<string> = new Set(["api", "backfill"]);

/**
 * After this time a job counts as unusually long and is reported — it is
 * NOT aborted. Unlike systems that run each agent in its own process
 * (Paperclip does it that way and simply lets an expired lock run on),
 * our runs share one IMAP connection: overtaking a hung job would be exactly
 * the concurrency this scheduler is built to prevent. So serialization stays,
 * and instead of silence there is a warning — the operator sees
 * "läuft seit 12 min" (running for 12 min) instead of nothing at all.
 */
const JOB_STALL_WARN_MS = 5 * 60_000;

export interface SchedulerDeps {
  triggers: TriggerRegistry;
  store: StateStore;
  runner: Runner;
  bus: EventBus;
  /** Agents and sources (src/registry/) */
  agentRegistry: Registry;
  /** Where collected items wait for the router */
  inbox: InboxStore;
  /** Model providers, reloaded on every pass like the sources */
  models?: { refresh(): Promise<void> };
  pollIntervalMs: number;
  /** Days an item stays in the inbox once its runs have ended (0: for ever) */
  inboxRetentionDays?: number;
  /** The pool of workers: a pass collects and routes, the pool works the queue beside it */
  dispatcher?: Dispatcher;
  /**
   * Several core processes on one database: a source is collected on the timer and waited on by the one
   * process that holds its lease. Without it this process collects from every source
   */
  cluster?: Cluster;
  log: (line: string) => void;
}

export interface Job {
  id: string;
  reason: string;
  /** Only this agent's triggers run in the pass */
  onlyAgent?: string;
  /** Only routes what is in the inbox and works the queue: collects from no source (a mail that came in by itself) */
  routeOnly?: boolean;
  /** Collects from these sources only (news in a mailbox), then routes and works the queue like any pass */
  sources?: string[];
  queuedAt: string;
}

export interface EnqueueResult {
  jobId: string;
  /** Position in the queue (0 = runs next, or immediately) */
  queued: number;
  /** true if a job of the same kind was already waiting and was reused */
  deduped: boolean;
}

export interface SchedulerStatus {
  running: boolean;
  currentJob: Job | null;
  queueLength: number;
  nextPollAt: string | null;
  pollIntervalMs: number;
  /** Runs being worked now, and how many may be at once */
  workers?: { active: number; max: number };
}

export class Scheduler {
  private readonly deps: SchedulerDeps;
  private queue: Job[] = [];
  private current: Job | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;
  /** Set by stop(): the running pass ends between two runs */
  private stopping = false;
  /** Runs of an ended process the next pass resumes first */
  private orphans: RunRow[] = [];
  private draining = false;
  private nextPollAt: number | null = null;
  /** Awaited on stop so that the shutdown does not cut off the running job. */
  private drainPromise: Promise<void> = Promise.resolve();
  private unlisten: (() => void) | null = null;
  /** The beat's look for sources nobody holds */
  private unbeat: (() => void) | null = null;

  constructor(deps: SchedulerDeps) {
    this.deps = deps;
  }

  /**
   * The leases of the sources: taken (or renewed) for every source that needs one, those of sources that
   * are gone given back; the registry then collects and waits on the ones this process holds
   */
  private async claimSources(): Promise<void> {
    const { cluster, triggers } = this.deps;
    if (!cluster || !triggers.leasable || !triggers.own) return;
    const names = triggers.leasable();
    for (const name of names) await cluster.acquire(`${SOURCE_LEASE}${name}`);
    const wanted = new Set(names);
    for (const key of cluster.heldKeys(SOURCE_LEASE)) if (!wanted.has(key.slice(SOURCE_LEASE.length))) await cluster.release(key);
    // What the cluster holds now: a lease the beat took meanwhile (takeFreeSources) stays this process's
    await triggers.own(this.heldSources());
  }

  /** The sources whose leases this process holds, as far as it knows */
  private heldSources(): Set<string> {
    return new Set((this.deps.cluster?.heldKeys(SOURCE_LEASE) ?? []).map((k) => k.slice(SOURCE_LEASE.length)));
  }

  /**
   * With every beat: the sources nobody holds (their holder gave them back or died) are taken here, wait
   * for news at once, and a pass collects from them what came while nobody waited, instead of waiting for the next
   * timed pass of a process, up to the poll interval
   */
  private async takeFreeSources(): Promise<void> {
    const { cluster, triggers } = this.deps;
    if (this.stopping || !cluster || !triggers.leasable || !triggers.own) return;
    const free = await cluster.free(triggers.leasable().map((name) => `${SOURCE_LEASE}${name}`));
    const taken: string[] = [];
    for (const key of free) {
      if (this.stopping) break;
      if (await cluster.acquire(key)) taken.push(key.slice(SOURCE_LEASE.length));
    }
    if (taken.length === 0 || this.stopping) return;
    this.deps.log(`Quelle(n) übernommen, die kein Core-Prozess mehr hielt: ${taken.join(", ")}`);
    await triggers.own(this.heldSources());
    for (const name of taken) this.wake(name);
  }

  /** Runs a worker of an ended process had: resumed before the queue */
  adopt(runs: readonly RunRow[]): void {
    if (this.deps.dispatcher) this.deps.dispatcher.adopt(runs);
    else this.orphans.push(...runs);
  }

  /** Starts the poll timer and the waits for news. The first pass is enqueued immediately. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.stopping = false;
    this.deps.dispatcher?.start();
    const { cluster, triggers } = this.deps;
    if (cluster && triggers.own) {
      // Nothing is this process's until a pass took its lease: no source waits here before
      void triggers.own(new Set());
      // A lease taken over by another process (this one stalled past its end): that source stops waiting here
      this.unlisten = cluster.onLost((keys) => {
        if (!keys.some((k) => k.startsWith(SOURCE_LEASE))) return;
        void triggers.own?.(this.heldSources());
      });
      // Sources nobody holds are taken with the next beat, not only by the next timed pass
      this.unbeat = cluster.onBeat(() => this.takeFreeSources());
    }
    void triggers.watch?.((source) => this.wake(source));
    this.enqueue({ reason: "start" });
    this.scheduleNextPoll();
  }

  /** Stops the timer and the waits for news, and lets the running job finish. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.stopping = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextPollAt = null;
    this.queue = [];
    this.unlisten?.();
    this.unlisten = null;
    this.unbeat?.();
    this.unbeat = null;
    // No news wakes a pass any more; the waiting connections log out while the running job ends
    await Promise.all([this.deps.triggers.watch?.(null), this.drainPromise]);
    // The runs under way end; no new one starts
    await this.deps.dispatcher?.stop();
  }

  /**
   * Enqueues a pass. If a job of the same kind (same onlyAgent) is already
   * waiting, its ID is returned — ten clicks on "Jetzt ausführen" (run now)
   * result in one pass, not ten.
   */
  enqueue(opts: { reason: string; onlyAgent?: string }): EnqueueResult {
    const existing = this.queue.find((j) => !j.routeOnly && j.onlyAgent === opts.onlyAgent);
    if (existing) {
      // A pass for news in one mailbox that waits becomes this one, which collects from every source
      if (existing.sources) {
        delete existing.sources;
        existing.reason = opts.reason;
      }
      return { jobId: existing.id, queued: this.queue.indexOf(existing), deduped: true };
    }
    // A routing pass that waits becomes this pass, which routes as well
    const routing = this.queue.find((j) => j.routeOnly);
    if (routing) {
      delete routing.routeOnly;
      routing.reason = opts.reason;
      if (opts.onlyAgent !== undefined) routing.onlyAgent = opts.onlyAgent;
      return { jobId: routing.id, queued: this.queue.indexOf(routing), deduped: true };
    }
    const job: Job = {
      id: randomUUID().slice(0, 8),
      reason: opts.reason,
      queuedAt: new Date().toISOString(),
      ...(opts.onlyAgent !== undefined ? { onlyAgent: opts.onlyAgent } : {}),
    };
    this.queue.push(job);
    const queued = this.queue.length - 1;
    void this.drain();
    return { jobId: job.id, queued, deduped: false };
  }

  /**
   * Enqueues a routing pass: the inbox's new items are routed and the queue is
   * worked, no source is collected from (a mail that came in by itself is in the
   * inbox already). Any pass that waits routes as well, so however many mails
   * come, one pass runs and one waits at most.
   */
  route(reason: string): EnqueueResult {
    const waiting = this.queue[0];
    if (waiting) return { jobId: waiting.id, queued: 0, deduped: true };
    const job: Job = { id: randomUUID().slice(0, 8), reason, routeOnly: true, queuedAt: new Date().toISOString() };
    // A stopping daemon starts nothing more; the mail is in the inbox, the next start routes it
    if (this.stopping) return { jobId: job.id, queued: 0, deduped: true };
    this.queue.push(job);
    void this.drain();
    return { jobId: job.id, queued: 0, deduped: false };
  }

  /**
   * News in a mailbox that waits with IMAP IDLE: a pass that collects
   * from that source only, then routes and works the queue like any pass. A
   * pass that waits takes it along (one for every source collects it anyway,
   * one for news gets the source added), so news in several mailboxes at once
   * waits as one pass. A stopping daemon starts nothing more: the mail waits in
   * the mailbox, and the first pass after the next start collects it.
   */
  wake(source: string): EnqueueResult | null {
    if (this.stopped || this.stopping) return null;
    const full = this.queue.find((j) => !j.routeOnly && !j.sources);
    if (full) return { jobId: full.id, queued: this.queue.indexOf(full), deduped: true };
    const news = this.queue.find((j) => j.sources);
    if (news) {
      if (!news.sources!.includes(source)) news.sources!.push(source);
      return { jobId: news.id, queued: this.queue.indexOf(news), deduped: true };
    }
    // A routing pass that waits collects this source as well
    const routing = this.queue.find((j) => j.routeOnly);
    if (routing) {
      delete routing.routeOnly;
      routing.reason = "idle";
      routing.sources = [source];
      return { jobId: routing.id, queued: this.queue.indexOf(routing), deduped: true };
    }
    const job: Job = { id: randomUUID().slice(0, 8), reason: "idle", sources: [source], queuedAt: new Date().toISOString() };
    this.queue.push(job);
    const queued = this.queue.length - 1;
    void this.drain();
    return { jobId: job.id, queued, deduped: false };
  }

  status(): SchedulerStatus {
    return {
      running: this.current !== null,
      currentJob: this.current,
      queueLength: this.queue.length,
      nextPollAt: this.nextPollAt !== null ? new Date(this.nextPollAt).toISOString() : null,
      pollIntervalMs: this.deps.pollIntervalMs,
      ...(this.deps.dispatcher ? { workers: { active: this.deps.dispatcher.status().active, max: this.deps.dispatcher.status().maxParallel } } : {}),
    };
  }

  private scheduleNextPoll(): void {
    if (this.stopped) return;
    this.nextPollAt = Date.now() + this.deps.pollIntervalMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.enqueue({ reason: "poll" });
      this.scheduleNextPoll();
    }, this.deps.pollIntervalMs);
    // The timer deliberately keeps the process open: with HTTP_PORT=0 the daemon runs
    // without a server, and without this reference Node would exit immediately. It is
    // stopped exclusively via stop() (signal handler in main.ts).
  }

  /** Works through the queue strictly sequentially. */
  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    this.drainPromise = (async () => {
      while (this.queue.length > 0) {
        const job = this.queue.shift()!;
        this.current = job;
        await this.runJob(job);
        this.current = null;
      }
    })();
    try {
      await this.drainPromise;
    } finally {
      this.draining = false;
    }
  }

  private async runJob(job: Job): Promise<void> {
    const { bus, log } = this.deps;
    const startedAt = Date.now();
    const stallTimer = setInterval(() => {
      const minutes = Math.round((Date.now() - startedAt) / 60_000);
      log(`⏳ Job ${job.id} (${job.reason}) läuft seit ${minutes} min — Warteschlange: ${this.queue.length}`);
    }, JOB_STALL_WARN_MS);
    bus.emit("poll:start", {
      jobId: job.id,
      reason: job.reason,
      ...(job.onlyAgent !== undefined ? { onlyAgent: job.onlyAgent } : {}),
      ...(job.sources ? { sources: [...job.sources] } : {}),
    });
    let summary: TriggerRunSummary | null = null;
    let error: string | undefined;
    try {
      const loopDeps = {
        store: this.deps.store,
        agentRegistry: this.deps.agentRegistry,
        runner: this.deps.runner,
        inbox: this.deps.inbox,
        log,
        // A stopping daemon ends the pass between two runs, not in the middle of one
        shouldStop: () => this.stopping,
        ...(this.deps.dispatcher ? { dispatcher: this.deps.dispatcher } : {}),
        ...(this.orphans.length > 0 ? { resume: this.orphans.splice(0) } : {}),
      };
      if (job.routeOnly) {
        // A mail that came in by itself: routed, no source reloaded or collected from
        summary = await routeOnce(loopDeps);
      } else {
        // Reload sources fresh on every pass: a saved change takes effect without a restart
        const ref = await this.deps.triggers.refresh();
        // The log and the live lines stay German, like the rest of the daemon's lines
        const errors = ref.errors.map((e) => say("de", e));
        for (const e of errors) log(`⚠️  Quell-Fehler: ${e}`);
        if (ref.added.length > 0 || ref.removed.length > 0 || errors.length > 0) {
          bus.emit("sources:refresh", { added: ref.added, removed: ref.removed, errors });
        }
        if (ref.added.length > 0) log(`Quellen aktualisiert: ${ref.added.join(", ")}`);
        await this.deps.models?.refresh();
        await this.claimSources();

        summary = await runTriggersOnce(
          {
            ...loopDeps,
            triggers: this.deps.triggers,
            ...(this.deps.inboxRetentionDays !== undefined ? { retentionDays: this.deps.inboxRetentionDays } : {}),
            ...(EVERY_SOURCE_REASONS.has(job.reason) ? { everySource: true } : {}),
          },
          job.onlyAgent,
          job.sources,
        );
      }
      if (summary.runs > 0) {
        log(`Durchlauf: ${summary.runs} Run(s) → ${JSON.stringify(summary.byStatus)}`);
      }
      // More in the queue than one pass works: the next pass comes at once (it polls first)
      if (summary.more && !this.stopping) this.enqueue({ reason: "more" });
    } catch (err) {
      // The bus reaches every live stream: the details (a database host, a
      // driver's message) go to the server log only
      console.error(`[scheduler] Fehler im Durchlauf: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      error = "Durchlauf fehlgeschlagen; Einzelheiten im Server-Log";
      log(error);
    } finally {
      clearInterval(stallTimer);
    }
    bus.emit("poll:end", {
      jobId: job.id,
      runs: summary?.runs ?? 0,
      queued: summary?.queued ?? 0,
      items: summary?.items ?? 0,
      ...(summary && summary.sources.length > 0 ? { sources: [...summary.sources] } : {}),
      byStatus: summary?.byStatus ?? {},
      ...(this.nextPollAt !== null ? { nextPollAt: new Date(this.nextPollAt).toISOString() } : {}),
      ...(error !== undefined ? { error } : {}),
    });
  }
}
