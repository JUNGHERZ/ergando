// The dispatcher: a pool of workers in the daemon. It takes
// queued runs and works several at once, within two limits: at most
// `maxParallel` runs in all (ERGANDO_MAX_PARALLEL, default 4), and at most an
// agent's `policy.max_parallel` of one agent (default 1). A run that ends
// frees its place, and the next queued run takes it. Runs of one item never
// run at once (they form a chain): of two that may start, the older goes
// first and the younger waits until it ends, so a second agent finds the
// first one's work done (a forward under its lock) instead of under way.
//
// Before the queue come the runs whose worker is gone: those a process that
// ended had (adopted at the daemon's start) and those whose lease ran out
// (their worker stopped renewing it); they are taken over and resumed.
//
// What may not start waits in the queue: runs of a switched-off,
// paused or over-budget agent, of one whose skill bundle is missing, of a
// switched-off trigger. The daily budget is reserved when a run is taken, in
// the claim's transaction, so eight workers against a budget of five start
// five. A run whose agent, trigger or item is gone is cancelled.
//
// With several core processes on one database the limits hold over
// all of them: a round counts the runs running anywhere (runningScopes) beside
// its own, and each claim takes its places (all runs, the agent's, the item's)
// in its transaction, so two processes never start more than the limits allow
// between them; one that found no place leaves the run queued. A run another
// process queued, ended or put to sleep wakes this one's next round.
//
// A process whose clock is 15 s or more off the database's starts
// no round: no new run, no takeover, no timer or schedule that comes due by its
// clock, until the offset is below again; the runs under way go on.

import type { InboxStore } from "../core/inbox.js";
import type { ClaimSlot, QueueSkip, RunRow, RunningScope, StateStore } from "../core/store.js";
import { BudgetExhausted, RunTaken, SlotsFull } from "../core/run-log.js";
import { ClockSkewed, type DbClock } from "../core/db-clock.js";
import type { AgentRecord } from "../registry/store.js";
import type { Registry } from "../registry/store.js";
import type { Runner } from "./runner.js";
import { agentJobs, heldReason, skillTexts } from "./jobs.js";
import type { RunSlots } from "./run-slots.js";
import { cancelQueued } from "./router.js";
import { checkDueWatchers, fireDueTimers, triggerOf, type WakeDeps } from "./waits.js";
import { fireDueSchedules } from "./schedules.js";
import type { EventBus } from "./bus.js";

export interface DispatcherDeps {
  store: StateStore;
  runner: Pick<Runner, "runQueued" | "resumeRun" | "abandon" | "flushOutbox">;
  agentRegistry: Registry;
  inbox: InboxStore;
  log: (line: string) => void;
  /** At most this many runs at once */
  maxParallel: number;
  /** How often it looks for runs whose lease ran out, and for queued runs nobody woke it for (default 15 s) */
  sweepMs?: number;
  /** Live views learn of runs it wakes from their sleep */
  bus?: EventBus;
  /** Watchers that check with a command in the agent's sandbox */
  sandboxCheck?: WakeDeps["sandboxCheck"];
  /** Settles effects that runs which ended left under way (the runner's settleStranded), about once a minute */
  settle?: () => Promise<number>;
  /** The places of this process, shared with the pools of its other tenants: a place one of them gives back wakes the others */
  slots?: RunSlots;
  /**
   * ERGANDO_MAX_PARALLEL: runs at once over every tenant and every core process. `maxParallel` is the pool's own
   * limit, the tenant's (its max_parallel within this one); absent: the same
   */
  installationMax?: number;
  /** The database's clock: while it says blocked (an offset of 15 s or more), no round starts */
  clock?: Pick<DbClock, "blocked">;
}

export interface DispatcherStatus {
  active: number;
  maxParallel: number;
}

/** A page of the queue read at a time */
const PAGE = 20;
/** How long one sweep of the watchers' checks may take; what is left comes with the next round */
const CHECK_BUDGET_MS = 20_000;
/** At most one sweep of the checks per this long: rounds come often, due watchers do not */
const CHECK_EVERY_MS = 1_000;
/** How often a round looks for effects that ended runs left under way */
const SETTLE_EVERY_MS = 60_000;

/** A remote run's change wakes a round at most this often */
const REMOTE_WAKE_MS = 250;

export class Dispatcher {
  /** The runs being worked now: run id → its agent and item */
  private readonly active = new Map<string, { agent: string; item: string }>();
  /** The runs running in every process as the round began, beside those this one starts */
  private elsewhere: RunningScope[] = [];
  private unsubscribe: (() => void) | null = null;
  private remoteWake: NodeJS.Timeout | null = null;
  private readonly working = new Set<Promise<void>>();
  private orphans: RunRow[] = [];
  /** Why an agent's runs wait, as last logged: said again only when it changes */
  private readonly told = new Map<string, string>();
  private filling = false;
  /** The round under way, so stop() can wait for it */
  private filled: Promise<void> | null = null;
  private again = false;
  private stopping = true;
  private timer: NodeJS.Timeout | null = null;
  /** The watchers' checks under way: beside the rounds, so a slow page never holds up the queue */
  private checking: Promise<void> | null = null;
  private lastCheck = 0;
  private lastSettle = 0;

  constructor(private readonly deps: DispatcherDeps) {}

  /** Runs a worker of an ended process had: the next round resumes them before the queue */
  adopt(runs: readonly RunRow[]): void {
    this.orphans.push(...runs);
    this.wake();
  }

  start(): void {
    if (!this.stopping) return;
    this.stopping = false;
    this.timer = setInterval(() => this.wake(), this.deps.sweepMs ?? 15_000);
    this.timer.unref?.();
    // A place another tenant's run gave back may be this pool's next
    this.unslot = this.deps.slots?.onFree(() => this.wake()) ?? null;
    // A run another process queued, ended or put to sleep brings work or frees a place: a round comes soon
    this.unsubscribe =
      this.deps.bus?.subscribe((e) => {
        if (e.type !== "run:state" || e.data.run.status === "running" || this.active.has(e.data.run.run_id) || this.remoteWake) return;
        this.remoteWake = setTimeout(() => {
          this.remoteWake = null;
          this.wake();
        }, REMOTE_WAKE_MS);
        this.remoteWake.unref?.();
      }) ?? null;
    this.wake();
  }

  private unslot: (() => void) | null = null;

  /** Takes no new runs and waits for those under way (a stopping daemon cuts no run off halfway) */
  async stop(): Promise<void> {
    this.stopping = true;
    this.unslot?.();
    this.unslot = null;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.remoteWake) clearTimeout(this.remoteWake);
    this.remoteWake = null;
    // A round under way ends first; from now on it starts nothing
    if (this.filled) await this.filled;
    // Checks under way end within their deadline; no new one starts
    if (this.checking) await this.checking;
    while (this.working.size > 0) await Promise.allSettled([...this.working]);
  }

  status(): DispatcherStatus {
    return { active: this.active.size, maxParallel: this.deps.maxParallel };
  }

  /** Fills free places (after a pass, when a run ends, on its timer) */
  wake(): void {
    void this.fill();
  }

  /** Resolves once no run is under way and nothing is left to start (tests) */
  async idle(): Promise<void> {
    for (;;) {
      while (this.filling || this.working.size > 0 || this.checking) {
        if (this.working.size > 0) await Promise.allSettled([...this.working]);
        else if (this.checking) await this.checking;
        else await new Promise((r) => setTimeout(r, 5));
      }
      await this.fill();
      if (!this.filling && this.working.size === 0 && !this.checking) return;
    }
  }

  /** The watchers due for a check, beside the rounds; runs they wake start with the next one */
  private checkWatchers(): void {
    if (this.checking || this.stopping || Date.now() - this.lastCheck < CHECK_EVERY_MS) return;
    this.lastCheck = Date.now();
    const { store, agentRegistry, log } = this.deps;
    this.checking = (async () => {
      try {
        const woke = await checkDueWatchers(store, {
          ...(this.deps.bus ? { bus: this.deps.bus } : {}),
          log,
          inbox: this.deps.inbox,
          triggerNow: triggerOf((name) => agentRegistry.getAgent(name)),
          ...(this.deps.sandboxCheck ? { sandboxCheck: this.deps.sandboxCheck } : {}),
          budgetMs: CHECK_BUDGET_MS,
          stopped: () => this.stopping,
        });
        if (woke > 0) this.wake();
      } catch (err) {
        log(`✖ Wächter: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        this.checking = null;
      }
    })();
  }

  private fill(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (this.filling) {
      this.again = true;
      return this.filled ?? Promise.resolve();
    }
    this.filling = true;
    this.filled = (async () => {
      try {
        do {
          this.again = false;
          await this.round();
        } while (this.again && !this.stopping);
      } catch (err) {
        this.deps.log(`✖ Dispatcher: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        this.filling = false;
      }
    })();
    return this.filled;
  }

  /** The runs running now as this process sees them: its own and those of every process at the round's start */
  private runningNow(except?: string): Array<{ run: string; agent: string; item: string }> {
    const out = new Map<string, { run: string; agent: string; item: string }>();
    for (const r of this.elsewhere) out.set(r.run_id, { run: r.run_id, agent: r.agent, item: r.item_id });
    for (const [run, a] of this.active) out.set(run, { run, agent: a.agent, item: a.item });
    if (except !== undefined) out.delete(except);
    return [...out.values()];
  }

  /**
   * Places left within the pool's limit over every process, and within this process's places its tenants share; a run
   * taken over keeps its own place (`except`). The limit over every tenant is checked by the claim
   */
  private free(except?: string): number {
    const own = this.deps.maxParallel - this.runningNow(except).length;
    return this.deps.slots ? Math.min(own, this.deps.slots.free()) : own;
  }

  /**
   * The places a run's claim takes over every core process: all runs of the installation, its tenant's when
   * the tenant has a limit of its own (counted in the tenant's view of the database), its agent's, its item's
   */
  private slotsFor(run: RunRow, record: AgentRecord | undefined): ClaimSlot[] {
    const all = this.deps.installationMax ?? this.deps.maxParallel;
    return [
      { key: "global", limit: all, match: {}, installation: true },
      ...(this.deps.maxParallel < all ? [{ key: "tenant", limit: this.deps.maxParallel, match: {} }] : []),
      ...(record ? [{ key: `agent:${run.agent}`, limit: record.spec.policy.max_parallel ?? 1, match: { agent: run.agent } }] : []),
      { key: `item:${run.item_id}`, limit: 1, match: { item_id: run.item_id } },
    ];
  }

  /** One look at the work: who is gone first, then the queue, until the places are taken */
  private async round(): Promise<void> {
    const { store, agentRegistry, log } = this.deps;
    // A clock too far off the database's takes nothing new; the clock says so in the log, and the beat
    // that finds it back within the limit lets the next round (the sweep, a run that ends) take work again
    if (this.deps.clock?.blocked()) return;
    // Sleeping runs whose time has come go back into the queue first; a failure waits for the next round.
    // Timers and deadlines here, the watchers' checks beside the round
    await fireDueTimers(store, { ...(this.deps.bus ? { bus: this.deps.bus } : {}), log }).catch((err: unknown) => {
      log(`✖ Wecken: ${err instanceof Error ? err.message : String(err)}`);
    });
    // Self-made schedules whose occurrence has come: into the run that made them, or a new run in the queue
    await fireDueSchedules(store, { agent: (name) => agentRegistry.getAgent(name), ...(this.deps.bus ? { bus: this.deps.bus } : {}), log }).catch((err: unknown) => {
      log(`✖ Zeitpläne: ${err instanceof Error ? err.message : String(err)}`);
    });
    this.checkWatchers();
    // Effects a run left under way when it ended without a worker: settled once, by whichever process looks
    if (this.deps.settle && Date.now() - this.lastSettle >= SETTLE_EVERY_MS) {
      this.lastSettle = Date.now();
      await this.deps.settle().catch((err: unknown) => {
        log(`✖ Offene Wirkungen: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    // What runs in every process now; a store without the look sees only this process's runs. With no place
    // left, only a run taken over may still go on (it keeps the place its run has)
    this.elsewhere = (await store.runningScopes?.()) ?? [];
    if (this.free() <= 0 && this.orphans.length === 0 && (await store.expiredRuns(1)).length === 0) return;
    const agents = await agentRegistry.listAgents();
    const records = new Map(agents.filter((a) => !a.archived_at).map((a) => [a.name, a]));
    const skills = skillTexts(await agentRegistry.listSkills());

    // 1) Runs whose worker is gone: resumed where they stopped. Runs of this
    // process whose lease ran out (a step past its deadline) are still worked
    // here and stay with their worker, so the look asks for enough to see past them.
    // A run adopted at the start is kept until a place frees; one whose lease ran
    // out comes again from the store. Either is taken over only while its lease
    // has run out (its worker may have renewed it since, or still works on it).
    const gone = new Map<string, { run: RunRow; adopted: boolean }>();
    for (const run of this.orphans.splice(0)) if (!gone.has(run.run_id)) gone.set(run.run_id, { run, adopted: true });
    for (const run of await store.expiredRuns(this.deps.maxParallel)) if (!gone.has(run.run_id)) gone.set(run.run_id, { run, adopted: false });
    for (const { run, adopted } of gone.values()) {
      const later = (): void => {
        if (adopted) this.orphans.push(run);
      };
      if (this.stopping) {
        later();
        continue;
      }
      // A run taken over keeps the place it has: only the others count
      if (this.free(run.run_id) <= 0) {
        later();
        continue;
      }
      if (this.active.has(run.run_id)) continue;
      const record = records.get(run.agent);
      // Another run of its item is under way, or its agent has all the runs it may have: it goes on after them
      if (this.itemBusy(run.item_id, run.run_id) || (record && this.runningOf(run.agent, run.run_id) >= (record.spec.policy.max_parallel ?? 1))) {
        later();
        continue;
      }
      // A run that began goes on even when its trigger was switched off since
      const job = record ? agentJobs(record, skills, { includeDisabled: true }).jobs.find((j) => j.trigger === run.trigger) : undefined;
      let item: Awaited<ReturnType<typeof this.deps.inbox.get>>;
      try {
        item = await this.deps.inbox.get(run.item_id);
      } catch (err) {
        // The next round looks again; one run does not stop the round
        log(`✖ Lauf ${run.run_id} (${run.agent}): ${err instanceof Error ? err.message : String(err)}`);
        later();
        continue;
      }
      if (this.stopping) {
        later();
        continue;
      }
      // Only once its lease ran out, adopted at the start too: a run a live process works on (the local
      // CLI) stays with it, and one of an ended process comes back here when its lease has run out
      const take = { expiredOnly: true };
      if (!job || !item) {
        await this.deps.runner
          .abandon(run.run_id, !job ? `Den Agenten oder Trigger von ${run.agent} gibt es nicht mehr; der Lauf lässt sich nicht fortsetzen` : "Das Item fehlt in der Inbox; der Lauf lässt sich nicht fortsetzen", take)
          .catch(() => undefined);
        continue;
      }
      // What holds a run back from the queue holds one taken over too: a skill bundle withdrawn since,
      // a pause. It waits in the queue instead, and goes on from there when nothing holds it any more
      const why = record ? await heldReason(record, store, skills, { started: true }) : null;
      if (why) {
        try {
          if (await store.requeueRun(run.run_id, why)) log(`⏸  Lauf ${run.run_id} (${run.agent}) wartet wieder in der Warteschlange: ${why}`);
        } catch (err) {
          log(`✖ Lauf ${run.run_id} (${run.agent}): ${err instanceof Error ? err.message : String(err)}`);
          later();
        }
        continue;
      }
      this.launch(run, () => this.deps.runner.resumeRun(run, job, item, { ...take, slots: this.slotsFor(run, record) }));
    }

    // 2) Runs back in the queue after a decision on an approval: they began, so they go on first, even when
    // their trigger or agent was switched off since or the day's runs are used up (they hold their place of
    // the day already); a pause or a missing skill bundle still holds them
    const held = new Map<string, string>();
    // Page by page, past agents that wait or are at their limit and past runs seen: a few blocked ones at the
    // front never hide the runs of other agents behind them
    const seenStarted: string[] = [];
    while (this.free() > 0 && !this.stopping) {
      const busyNow = [...records.values()].filter((r) => this.runningOf(r.name) >= (r.spec.policy.max_parallel ?? 1)).map((r) => r.name);
      const page = await store.queuedRuns(PAGE, { started: true, agents: [...new Set([...held.keys(), ...busyNow])], runs: [...seenStarted, ...this.active.keys()] });
      if (page.length === 0) break;
      let startedAny = false;
      for (const run of page) {
        if (this.free() <= 0 || this.stopping) break;
        seenStarted.push(run.run_id);
        try {
          if (held.has(run.agent) || this.itemBusy(run.item_id)) continue;
          const record = records.get(run.agent);
          if (!record) {
            await cancelQueued(store, run, `Den Agenten "${run.agent}" gibt es nicht mehr`);
            continue;
          }
          if (this.runningOf(run.agent) >= (record.spec.policy.max_parallel ?? 1)) continue;
          const why = await heldReason(record, store, skills, { started: true });
          if (why) {
            held.set(run.agent, why);
            continue;
          }
          const job = agentJobs(record, skills, { includeDisabled: true }).jobs.find((j) => j.trigger === run.trigger);
          const item = await this.deps.inbox.get(run.item_id);
          if (this.stopping) break;
          if (!job || !item) {
            await cancelQueued(store, run, !job ? `Den Trigger "${run.trigger}" von "${run.agent}" gibt es nicht mehr` : "Das Item fehlt in der Inbox");
            continue;
          }
          this.launch(run, () => this.deps.runner.runQueued(run, job, item, { slots: this.slotsFor(run, record) }));
          startedAny = true;
        } catch (err) {
          // One run that breaks does not stop the others
          log(`✖ Lauf ${run.run_id} (${run.agent}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // A page where nothing could start: the next one is read past it, until the queue has no more
      if (!startedAny && page.length < PAGE) break;
    }

    // 3) The queue of runs that never began, oldest first, past what waits and past agents at their limit
    const offTriggers: Array<{ agent: string; trigger: string }> = [];
    const seen: string[] = [];
    while (this.free() > 0 && !this.stopping) {
      const busy = [...records.values()].filter((r) => this.runningOf(r.name) >= (r.spec.policy.max_parallel ?? 1)).map((r) => r.name);
      const skip: QueueSkip = { agents: [...new Set([...held.keys(), ...busy])], triggers: offTriggers, runs: [...seen, ...this.active.keys()], started: false };
      const page = await store.queuedRuns(PAGE, skip);
      if (page.length === 0) break;
      let started = false;
      for (const run of page) {
        if (this.free() <= 0 || this.stopping) break;
        seen.push(run.run_id);
        try {
          if (held.has(run.agent) || this.itemBusy(run.item_id)) continue;
          const record = records.get(run.agent);
          if (!record) {
            await cancelQueued(store, run, `Den Agenten "${run.agent}" gibt es nicht mehr`);
            continue;
          }
          if (this.runningOf(run.agent) >= (record.spec.policy.max_parallel ?? 1)) continue;
          const trigger = record.spec.triggers.find((t) => t.id === run.trigger);
          if (!trigger) {
            await cancelQueued(store, run, `Den Trigger "${run.trigger}" von "${run.agent}" gibt es nicht mehr`);
            continue;
          }
          if (!trigger.enabled) {
            offTriggers.push({ agent: run.agent, trigger: run.trigger });
            continue;
          }
          const why = await heldReason(record, store, skills);
          if (why) {
            held.set(run.agent, why);
            continue;
          }
          this.told.delete(run.agent);
          const job = agentJobs(record, skills).jobs.find((j) => j.trigger === run.trigger);
          const item = await this.deps.inbox.get(run.item_id);
          if (this.stopping) break;
          if (!job || !item) {
            await cancelQueued(store, run, !job ? `Der Trigger "${run.trigger}" läuft nicht` : "Das Item fehlt in der Inbox");
            continue;
          }
          this.launch(run, () => this.deps.runner.runQueued(run, job, item, { slots: this.slotsFor(run, record) }));
          started = true;
        } catch (err) {
          // One run that breaks does not stop the round, nor every round after it
          log(`✖ Lauf ${run.run_id} (${run.agent}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // A page where nothing could start: the next one is read past it
      if (!started && page.length < PAGE) break;
    }
    for (const [agent, why] of held) {
      if (this.told.get(agent) === why) continue;
      this.told.set(agent, why);
      log(`⏸  ${why} — wartende Läufe bleiben stehen`);
    }
  }

  private runningOf(agent: string, except?: string): number {
    return this.runningNow(except).filter((r) => r.agent === agent).length;
  }

  private itemBusy(item: string, except?: string): boolean {
    return this.runningNow(except).some((r) => r.item === item);
  }

  /** Works one run in the background; its place frees when it ends, and the next round fills it */
  private launch(run: RunRow, work: () => Promise<unknown>): void {
    this.active.set(run.run_id, { agent: run.agent, item: run.item_id });
    this.deps.slots?.take();
    let full = false;
    const done = (async () => {
      try {
        await work();
      } catch (err) {
        // Another process took the last place of a limit meanwhile, or this process's clock went too far
        // off: the run stays queued, and the end of a run (here or in another process) or the sweep
        // brings the next round, not this refusal at once
        if (err instanceof SlotsFull || err instanceof ClockSkewed) {
          full = true;
          return;
        }
        // Another worker took it, or the agent's budget of the day is used up: it stays as it is
        if (err instanceof RunTaken || err instanceof BudgetExhausted) return;
        this.deps.log(`✖ Lauf ${run.run_id} (${run.agent}): ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        this.active.delete(run.run_id);
        // A refused claim frees its place without waking the pools: they would only meet the same full limit
        this.deps.slots?.give(!full);
        // Escalation mails a run left in the outbox go out now
        await this.deps.runner.flushOutbox().catch(() => 0);
        if (!full) this.wake();
      }
    })();
    this.working.add(done);
    void done.finally(() => this.working.delete(done));
  }
}
