// Batches: the collector and the poller of runs without hurry.
//
// A turn of such a run leaves its request in `waits` (kind "batch") and the run
// waits, its lease and its place in the pool free. The collector bundles the
// waiting requests of all runs into one batch per provider, once the oldest has
// waited `collectMs`; the poller looks at open batches, at first a minute after
// they went out, then less and less often (at most every ten minutes). When a
// batch has ended, each result goes into its run's log and the run back into the
// queue, where its worker records the turn as an interactive answer would.
//
// No request goes out twice for the same turn: the store marks a request taken
// before the batch is created, and a create whose answer got lost (a crash, a cut
// connection) is looked for among the provider's batches before its requests may
// go out again. One that cannot be told apart from others stays unclear: its runs
// run the turn at once when their deadline comes, never twice in a batch. Every
// process runs this service: a lost create is looked for by one process at a time,
// which claims it first; only the holder of a submission records,
// drops or marks it, so a second process never drops a batch the first just found
// nor sends its requests again.

import type { StateStore, BatchRow } from "../core/store.js";
import { BatchCreateError, requestsIn, type BatchClient, type BatchInfo, type BatchRequestLine, BATCH_CREATE_TIMEOUT_MS } from "../model/batches.js";

export interface BatchServiceDeps {
  store: StateStore;
  /** The batch client of a provider ("" for the default connection); null when it offers no batches now */
  client: (provider: string) => BatchClient | null;
  /** Who collects (written with each submission) */
  owner: string;
  log: (line: string) => void;
  /** Runs back in the queue (their results came): the dispatcher takes them now */
  woke?: (runIds: readonly string[]) => void;
  /** How long the oldest request waits before its batch goes out (default 60 s) */
  collectMs?: number;
  /** The first look at a batch after it went out (default 60 s), and the longest between two (default 10 min) */
  firstPollMs?: number;
  maxPollMs?: number;
  /** When a submission without a recorded batch counts as stranded: its collector ended or stalled (default 10 min) */
  strandedMs?: number;
  /** How long a recovery's claim on a stranded submission holds before another process takes it over (default 5 min) */
  claimMs?: number;
  /** The most a batch holds: requests and bytes (the API allows 100,000 and 256 MB) */
  limits?: { count: number; bytes: number };
  /** Tests only (the crash matrix): after the batch was created, and after its requests' runs know of it */
  probe?: (point: "batch_submitted" | "batch_recorded", detail: { batch_id: string }) => void;
  now?: () => number;
}

const DEFAULT_LIMITS = { count: 100_000, bytes: 200_000_000 };

/** A recovery's claim: well above what listing the provider's batches takes; a claim of a process that ended runs out after it */
const CLAIM_MS = 5 * 60_000;
/** A poll's claim: well above a poll with its results; a process that dies while polling leaves it due after it */
const POLL_CLAIM_MS = 5 * 60_000;

export class BatchService {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = true;

  constructor(private readonly deps: BatchServiceDeps) {}

  /** Looks every `everyMs` (default 15 s): collects, polls, finds stranded submissions */
  start(everyMs = 15_000): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.timer = setInterval(() => this.kick(), everyMs);
    this.timer.unref?.();
    this.kick();
  }

  /** Takes nothing new; a round under way ends first */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.running) await this.running;
  }

  /** A round soon, unless one is under way */
  kick(): void {
    if (this.running || this.stopped) return;
    this.running = this.tick()
      .catch((err: unknown) => this.deps.log(`✖ Stapel: ${message(err)}`))
      .finally(() => {
        this.running = null;
      });
  }

  /** One round: stranded submissions first, then new batches, then the open ones (tests call it directly) */
  async tick(): Promise<void> {
    await this.guard("Stapel wiederfinden", () => this.recover());
    await this.guard("Stapel einreichen", () => this.collect());
    await this.guard("Stapel abfragen", () => this.poll());
  }

  private async guard(what: string, step: () => Promise<void>): Promise<void> {
    try {
      await step();
    } catch (err) {
      this.deps.log(`✖ ${what}: ${message(err)}`);
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** The waiting requests into batches: per provider, once its oldest has waited long enough */
  async collect(): Promise<void> {
    const collectMs = this.deps.collectMs ?? 60_000;
    const limits = this.deps.limits ?? DEFAULT_LIMITS;
    for (const p of await this.deps.store.pendingBatchProviders()) {
      if (this.now() - Date.parse(p.oldest) < collectMs && p.count < limits.count) continue;
      const client = this.deps.client(p.provider);
      // More than a batch holds goes out in several, one after the other
      for (;;) {
        const taken = await this.deps.store.takeBatchRequests(p.provider, this.deps.owner, limits);
        if (!taken) break;
        if (!client) {
          // The provider offers no batches any more (changed or gone): each turn runs at once
          const woke = await this.deps.store.dropSubmission(taken.id, { error: { type: "no_batches", message: `Die Anbindung „${p.provider || "Standard"}“ bietet keine Stapel (mehr)` } });
          this.deps.log(`📦 Anbindung „${p.provider || "Standard"}“ bietet keine Stapel (mehr): ${taken.requests.length} Anfrage(n) laufen sofort`);
          if (woke && woke.length > 0) this.deps.woke?.(woke);
          break;
        }
        const more = await this.submit(p.provider, client, taken);
        if (!more || taken.requests.length < limits.count) break;
      }
    }
  }

  /** One batch to the provider; false when the provider asks to wait or it stays unclear whether the batch was made */
  private async submit(provider: string, client: BatchClient, taken: { id: string; requests: Array<{ custom_id: string; params: string }> }): Promise<boolean> {
    const lines: BatchRequestLine[] = taken.requests.map((r) => ({ custom_id: r.custom_id, params: JSON.parse(r.params) as BatchRequestLine["params"] }));
    const who = provider || "Standard";
    let info: BatchInfo;
    try {
      info = await client.create(lines);
    } catch (err) {
      if (err instanceof BatchCreateError && err.kind === "retry") {
        // Too many requests: no batch, the requests wait for the next round
        await this.deps.store.dropSubmission(taken.id, { retry: true, note: `${err.type}: ${err.message}` });
        this.deps.log(`📦 Stapel bei „${who}“ nicht angenommen (${err.type}), nächster Versuch in der nächsten Runde`);
        return false;
      }
      if (err instanceof BatchCreateError && err.kind === "refused") {
        // The provider refused the batch as it is: each turn runs once at once
        const woke = await this.deps.store.dropSubmission(taken.id, { error: { type: err.type, message: err.message.slice(0, 500) } });
        this.deps.log(`📦 Stapel bei „${who}“ abgelehnt (${err.type}): ${woke?.length ?? 0} Lauf/Läufe rufen sofort`);
        if (woke && woke.length > 0) this.deps.woke?.(woke);
        return true;
      }
      // No answer: the batch may exist. Its requests stay taken until the recovery looked for it
      this.deps.log(`📦 Stapel bei „${who}“: unklar, ob er angelegt wurde (${message(err)}); er wird gesucht, bevor seine Anfragen erneut gehen`);
      return false;
    }
    this.deps.probe?.("batch_submitted", { batch_id: info.id });
    const recorded = await this.deps.store.recordBatch(taken.id, {
      batch_id: info.id,
      created_at: info.created_at,
      expires_at: info.expires_at,
      next_poll_at: new Date(this.now() + (this.deps.firstPollMs ?? 60_000)).toISOString(),
    });
    if (!recorded && (await this.deps.store.getBatch(taken.id))?.batch_id !== info.id) {
      // The answer came so late that a recovery decided without this batch (a collector stalled past strandedMs):
      // its requests went back or ran at once, and nobody polls this one. It is cancelled, so it does not run as well
      await this.orphaned(client, info.id, who);
      return false;
    }
    await this.deps.store.noteBatched(taken.id);
    this.deps.probe?.("batch_recorded", { batch_id: info.id });
    this.deps.log(`📦 Stapel ${info.id} bei „${who}“ eingereicht: ${lines.length} Anfrage(n)`);
    return true;
  }

  /** A batch of ours that no submission names any more: cancelled at the provider, once tried */
  private async orphaned(client: BatchClient, batchId: string, who: string): Promise<void> {
    try {
      await client.cancel(batchId);
      this.deps.log(`⚠️  Stapel ${batchId} bei „${who}“ kam zu spät, über seine Anfragen war schon entschieden: abgebrochen`);
    } catch (err) {
      this.deps.log(`⚠️  Stapel ${batchId} bei „${who}“ kam zu spät und ließ sich nicht abbrechen: ${message(err)}`);
    }
  }

  /**
   * Submissions whose collector ended before it noted the batch (or stalled): the provider's batches made since are
   * looked through. Exactly one unknown batch of that size: it is theirs. None: no batch was made, the requests wait for
   * the next one. Several: it stays unclear, and the runs run the turn at once at their deadline. Each process looks
   * only at a submission it claimed first, and decides only while its claim holds: of two processes,
   * one looks, and the other leaves it alone.
   */
  async recover(): Promise<void> {
    const strandedMs = this.deps.strandedMs ?? 600_000;
    const claimMs = this.deps.claimMs ?? CLAIM_MS;
    for (let n = 0; n < 50; n++) {
      const now = this.now();
      const sub = await this.deps.store.claimStranded(this.deps.owner, {
        before: new Date(now - strandedMs).toISOString(),
        now: new Date(now).toISOString(),
        until: new Date(now + claimMs).toISOString(),
      });
      if (!sub) return;
      await this.recoverOne(sub);
    }
  }

  /** One stranded submission this process holds: found, none made, or unclear */
  private async recoverOne(sub: BatchRow): Promise<void> {
    const owner = this.deps.owner;
    const who = sub.provider || "Standard";
    const client = this.deps.client(sub.provider);
    if (!client) {
      // Its provider is gone: whatever it made, nobody can poll it; each turn runs at once
      const woke = await this.deps.store.dropSubmission(sub.id, { error: { type: "no_batches", message: `Die Anbindung „${who}“ bietet keine Stapel (mehr)` } }, owner);
      if (woke && woke.length > 0) this.deps.woke?.(woke);
      return;
    }
    const from = Date.parse(sub.started_at);
    let listed: BatchInfo[];
    try {
      // A minute of leeway for clocks; a create lasts at most its timeout
      listed = await client.createdSince(new Date(from - 60_000).toISOString());
    } catch (err) {
      // Nothing decided: the claim goes back, and the next round of any process looks again
      await this.deps.store.releaseClaim(sub.id, owner);
      throw err;
    }
    const known = await this.deps.store.knownBatchIds(listed.map((b) => b.id));
    const candidates = listed.filter(
      (b) => !known.has(b.id) && requestsIn(b) === sub.custom_ids.length && Date.parse(b.created_at) <= from + BATCH_CREATE_TIMEOUT_MS + 60_000,
    );
    if (candidates.length === 1) {
      const b = candidates[0]!;
      const recorded = await this.deps.store.recordBatch(
        sub.id,
        { batch_id: b.id, created_at: b.created_at, expires_at: b.expires_at, next_poll_at: new Date(this.now()).toISOString(), recovered: true },
        owner,
      );
      if (!recorded) {
        this.deps.log(`📦 Einreichung ${sub.id} bei „${who}“: inzwischen anders entschieden, Stapel ${b.id} nicht übernommen`);
        return;
      }
      await this.deps.store.noteBatched(sub.id);
      this.deps.log(`📦 Stapel ${b.id} bei „${who}“ wiedergefunden (${sub.custom_ids.length} Anfrage(n))`);
    } else if (candidates.length === 0) {
      if (!(await this.deps.store.dropSubmission(sub.id, { retry: true, note: "kein Stapel angelegt" }, owner))) {
        this.deps.log(`📦 Einreichung ${sub.id} bei „${who}“: inzwischen anders entschieden, ihre Anfragen bleiben, wo sie sind`);
        return;
      }
      this.deps.log(`📦 Einreichung ${sub.id} bei „${who}“ legte keinen Stapel an: ihre ${sub.custom_ids.length} Anfrage(n) gehen mit dem nächsten`);
    } else {
      if (!(await this.deps.store.markSubmissionUnclear(sub.id, `${candidates.length} mögliche Stapel: ${candidates.map((b) => b.id).join(", ")}`.slice(0, 500), owner))) {
        this.deps.log(`📦 Einreichung ${sub.id} bei „${who}“: inzwischen anders entschieden`);
        return;
      }
      this.deps.log(
        `⚠️  Einreichung ${sub.id} bei „${who}“: ${candidates.length} mögliche Stapel, keiner sicher der ihre; ihre Läufe rufen sofort, wenn ihre Frist kommt (spätestens nach 25 Stunden)`,
      );
    }
  }

  /** Open batches that are due: not ended yet, they are looked at later; ended, their results go to their runs */
  async poll(): Promise<void> {
    const nowIso = new Date(this.now()).toISOString();
    for (const b of await this.deps.store.dueBatches(nowIso, 20)) {
      // One process polls it: taken by moving its next poll on, as it was found due; one that dies while
      // polling leaves it due again after the claim
      const store = this.deps.store;
      if (store.claimBatchPoll && b.next_poll_at && !(await store.claimBatchPoll(b.id, b.next_poll_at, new Date(this.now() + POLL_CLAIM_MS).toISOString()))) continue;
      await this.guard(`Stapel ${b.batch_id ?? b.id}`, () => this.pollOne(b));
    }
  }

  private async pollOne(b: BatchRow): Promise<void> {
    const batchId = b.batch_id;
    if (!batchId) return;
    const polls = b.polls + 1;
    const later = (): string => new Date(this.now() + this.backoff(polls)).toISOString();
    const client = this.deps.client(b.provider);
    if (!client) {
      // Its provider is gone: its runs run the turn at once when their deadline comes
      await this.deps.store.notePoll(b.id, { next_poll_at: new Date(this.now() + (this.deps.maxPollMs ?? 600_000)).toISOString(), polls, status: b.status ?? "unknown" });
      return;
    }
    // What a collector left undone: the runs whose request went in learn of their batch
    await this.deps.store.noteBatched(b.id);
    // Nobody waits for any of its requests (their runs were cancelled or ended): the batch is cancelled, once. Not a
    // batch a recovery found again: it may be another installation's with the same API key
    let cancelSent: string | undefined;
    if (!b.cancel_sent_at && !b.recovered && (await this.deps.store.openInBatch(b.id)) === 0) {
      try {
        await client.cancel(batchId);
        cancelSent = new Date(this.now()).toISOString();
        this.deps.log(`📦 Stapel ${batchId} abgebrochen: kein Lauf wartet mehr auf ihn`);
      } catch (err) {
        this.deps.log(`📦 Stapel ${batchId} nicht abgebrochen: ${message(err)}`);
      }
    }
    let info: BatchInfo;
    try {
      info = await client.retrieve(batchId);
    } catch (err) {
      await this.deps.store.notePoll(b.id, { next_poll_at: later(), polls, status: b.status ?? "unknown", ...(cancelSent ? { cancel_sent_at: cancelSent } : {}) });
      this.deps.log(`📦 Stapel ${batchId} nicht abgefragt: ${message(err)}`);
      return;
    }
    if (info.status !== "ended") {
      await this.deps.store.notePoll(b.id, { next_poll_at: later(), polls, status: info.status, counts: info.counts, ...(cancelSent ? { cancel_sent_at: cancelSent } : {}) });
      return;
    }
    // Ended: each result into its run, which goes back into the queue
    const endedAt = info.ended_at ?? new Date(this.now()).toISOString();
    const woke: string[] = [];
    const seen = new Set<string>();
    // A batch found again may hold requests that are not this submission's: a result goes only to a
    // request of this installation that waits for it; the store leaves alone one that names none (another
    // installation's with the same API key), before it writes anything for it
    const mine = new Set(b.custom_ids);
    let others = 0;
    try {
      for await (const r of client.results(batchId)) {
        seen.add(r.custom_id);
        if (!mine.has(r.custom_id)) others++;
        const run = await this.deps.store.deliverBatchResult({
          custom_id: r.custom_id,
          batch_id: batchId,
          turn: turnOf(r.custom_id),
          type: r.type,
          ...(r.type === "succeeded" ? { message: r.message } : {}),
          ...(r.type === "errored" ? { error: r.error } : {}),
          ended_at: endedAt,
        });
        if (run) woke.push(run);
      }
    } catch (err) {
      // The rest next time: what went into runs stays, and is not delivered twice
      await this.deps.store.notePoll(b.id, { next_poll_at: later(), polls, status: info.status, counts: info.counts, ...(cancelSent ? { cancel_sent_at: cancelSent } : {}) });
      if (woke.length > 0) this.deps.woke?.(woke);
      this.deps.log(`📦 Ergebnisse des Stapels ${batchId} nicht ganz gelesen: ${message(err)}`);
      return;
    }
    // A request without a result line (the provider lost it): its turn runs at once
    for (const id of b.custom_ids.filter((c) => !seen.has(c))) {
      const run = await this.deps.store.deliverBatchResult({ custom_id: id, batch_id: batchId, turn: turnOf(id), type: "errored", error: { type: "missing_result", message: "Der Stapel nannte kein Ergebnis für diese Anfrage" }, ended_at: endedAt });
      if (run) woke.push(run);
    }
    await this.deps.store.endBatch(b.id, { status: info.status, ended_at: endedAt, counts: info.counts });
    this.deps.log(`📦 Stapel ${batchId} fertig: ${woke.length} Lauf/Läufe gehen weiter${others > 0 ? `; ${others} Ergebnis(se) für Anfragen, die nicht diese Einreichung stellte` : ""}`);
    if (woke.length > 0) this.deps.woke?.(woke);
  }

  /** The time to the next look: a minute, then twice as long each time, at most ten minutes */
  private backoff(polls: number): number {
    const first = this.deps.firstPollMs ?? 60_000;
    const max = this.deps.maxPollMs ?? 600_000;
    return Math.min(max, first * 2 ** Math.min(polls, 16));
  }
}

/** The turn of a custom_id (`<run>_<thread>_<turn>`) */
function turnOf(customId: string): number {
  const n = Number(customId.slice(customId.lastIndexOf("_") + 1));
  return Number.isInteger(n) ? n : 0;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
