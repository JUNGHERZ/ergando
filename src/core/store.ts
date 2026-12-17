// The Ergando store as an interface. Everything that has to outlive a process
// goes through here: idempotency, runs with their event log, escalations and
// the webhook queue.
//
// Implemented by MongoStateStore (src/core/store-mongo.ts); every access is a
// network call, which is why everything is asynchronous. What every
// implementation has to deliver is set by the contract test
// (src/testing/store-contract.ts).
//
// Runs: a run is written only through its events. createRun queues it,
// claimRun hands it to a worker with a new epoch, and appendEvent writes one
// event and the run's state in one transaction, only while the writer's
// epoch is still the run's (otherwise LeaseLost) and only along the status
// model (otherwise IllegalTransition). See src/core/run-log.ts.
//
// The rows deliberately use the database's field names (snake_case): they go
// through the API to the UI and the remote CLI as they are.

import type { EventStatus } from "./types.js";
import type { Sealed } from "./secret-box.js";
import type {
  ActivityRow,
  Appended,
  ApprovalLink,
  CancelRequest,
  EffectBegin,
  ModelBatchResultData,
  EffectRow,
  NewEvent,
  OutboxRow,
  QuestionAskedData,
  QuestionLink,
  RunCurrent,
  RunEventType,
  RunOutcome,
  RunStatus,
  RunStep,
  StoredEvent,
  StoredRow,
  ThreadRow,
  WaitCursor,
  WaitKind,
  WaitRow,
  WakeReason,
} from "./run-log.js";
import type { NewSchedule, ScheduleCreatedData, ScheduleEndReason, ScheduleRow, ScheduleSkipReason, ScheduleState } from "./schedule.js";
import type { SaveOrigin } from "../registry/store.js";
import type { RowLine } from "./row-lines.js";
import type { IncomingItem } from "../triggers/types.js";

export type RunMode = "fast_path" | "agent";

export interface NewRun {
  runId: string;
  skill: string;
  agent?: string;
  source?: string;
  itemId: string;
  subject?: string;
  mode: RunMode;
  /** Trigger id within the agent */
  trigger?: string;
  /** Version of the agent the run worked with */
  agentVersion?: number;
  /**
   * The try for this item and agent: with it, the store keeps one run
   * per item, agent and attempt and refuses a second one (RunExists). Runs made
   * outside the router (tests, one-off runs) leave it out.
   */
  attempt?: number;
  /**
   * The conversation the run's item belongs to: a later item of the
   * same conversation can join the run (delivery join_running) while it is open.
   */
  threadKeys?: string[];
}

export interface RunRow {
  run_id: string;
  /** ISO-8601 */
  ts_start: string;
  /** ISO-8601; null while the run has not ended */
  ts_end: string | null;
  agent: string;
  skill: string;
  /** Trigger id within the agent; empty for runs from before 0.2.2 */
  trigger: string;
  /** Version of the agent the run worked with; null for runs from before 0.2.2 */
  agent_version: number | null;
  source: string;
  item_id: string;
  subject: string;
  mode: RunMode;
  status: RunStatus;
  /** How a finished run ended beside its status; null: plainly */
  outcome: RunOutcome | null;
  /** What the run is doing right now; null when nothing in particular */
  current: RunCurrent | null;
  /** The try for this item and agent; null for runs made outside the router */
  attempt: number | null;
  /** ISO-8601: when a worker first took the run; null while it waits */
  started_at: string | null;
  /** Number of the run's last event */
  seq: number;
  /** Counts the changes of status and current: whoever saw a higher rev saw a newer state */
  rev: number;
  tool_calls: number;
  tokens_in: number;
  tokens_out: number;
  /** Provider that served the agent rail; empty for the default connection, fast path and older runs */
  provider: string;
  /** Model of the agent rail; empty without a model. Known from the run's snapshot on; in older runs only at their end */
  model: string;
  /**
   * The thinking effort the run's model requests ran with, from the snapshot it began with (shown as
   * "claude-opus-5-5 · effort high"); absent without a model and for older runs
   */
  effort?: string;
  /** Cost in US dollars from the provider's price table; null if unknown */
  cost_usd: number | null;
  /** Last detail of the run, at most 500 characters */
  detail: string;
  /** The detail as a code with parameters (since 0.11.9, src/core/row-lines.ts): said in the reader's language; absent in older runs */
  detail_line?: RowLine;
  /** Someone asked to cancel the run (runs.cancel): who, when and why; its worker stops between two steps */
  cancel_requested?: CancelRequest;
  /** Messages waiting for the run: its worker takes them before its next model request */
  pending_messages?: number;
  /** The tools the run called, each once: runs.list filters by them */
  tools?: string[];
  /** Input tokens read from the provider's cache and written to it (from 0.3.24): the cache hit rate in system.metrics */
  cache_read?: number;
  cache_write?: number;
  /** The run's number, counted up as runs are made: #1042 */
  no?: number | null;
  /** Its model turns: one per model answer */
  turns?: number;
  /** From its start to its end in milliseconds, once it has ended; runs.list sorts by it */
  duration_ms?: number | null;
  /** Its escalation, and whether a human resolved it */
  escalation_id?: number;
  escalation_resolved?: boolean;
  /** The schedule that started it (self-scheduled runs) */
  schedule_id?: string;
  /** The threads it delegated to with agent.delegate, counted as they begin; absent: none */
  thread_count?: number;
  /** Model turns answered through a batch, and what the batch price saved (null: unknown), once it has ended */
  batch_turns?: number;
  batch_saved_usd?: number | null;
}

/**
 * A batch of model requests as the store keeps it: from the moment a collector takes requests for
 * it (submitting) through its creation at the provider (open) to its end, or a submission that made none (dropped),
 * or one whose creation stays unclear (unclear: its requests wait for their deadline, never submitted twice). A
 * submission whose collector ended or stalled before it noted its batch is looked for by one recovery at a time
 * (recovering)
 */
export interface BatchRow {
  /** Ergando's id of the submission */
  id: string;
  /** The provider ("" for the default connection) */
  provider: string;
  state: "submitting" | "recovering" | "open" | "ended" | "dropped" | "unclear";
  /** The collector that took the requests */
  owner: string;
  /** While recovering: the process whose recovery holds it, and until when; a claim that ran out is taken over */
  claim?: { owner: string; until: string };
  started_at: string;
  /** The requests in it */
  custom_ids: string[];
  /** The provider's id, once created, and its times */
  batch_id?: string;
  created_at?: string;
  expires_at?: string;
  /** When the poller looks next, how often it looked, what it saw last */
  next_poll_at?: string;
  polls: number;
  status?: string;
  counts?: { processing: number; succeeded: number; errored: number; canceled: number; expired: number };
  /** Every request in it was withdrawn: the batch was cancelled at the provider */
  cancel_sent_at?: string;
  ended_at?: string;
  /**
   * Found again at the provider after its collector ended before it could note it. Such a batch may be another
   * installation's (one API key shared): it is never cancelled
   */
  recovered?: boolean;
  /** Why it was dropped or is unclear */
  note?: string;
}

/**
 * One occurrence of a self-made schedule, as the scheduler decided it: deliver
 * it (into the run that made the schedule while that is open, else as a new
 * run of that run's trigger), skip it with a reason, or end the schedule.
 */
export interface ScheduleFire {
  /** The occurrence handled: the schedule's next_at as it was read */
  due: string;
  action:
    | {
        kind: "deliver";
        /** What the run that made the schedule reads, while it is open */
        message: { from: string; text: string };
        /**
         * The run it starts otherwise, with its item (the inbox keeps it, routed to this run alone); also when the
         * open run ends other than plainly without reading the message, unless the trigger skips
         * while another run of it is open (overlapSkip) and one is
         */
        run: { runId: string; item: IncomingItem; skill: string; agentVersion: number; overlapSkip?: boolean };
      }
    | { kind: "skip"; reason: ScheduleSkipReason }
    | { kind: "end"; reason: ScheduleEndReason };
  /** The occurrence after it, or null when there is none */
  next: string | null;
  /** The schedule ends with this occurrence, for this reason */
  end?: ScheduleEndReason;
}

/** What became of an occurrence */
export type ScheduleFired =
  | { kind: "message"; run_id: string; woke: boolean }
  | { kind: "run"; run_id: string }
  | { kind: "skipped"; reason: ScheduleSkipReason }
  | { kind: "ended"; reason: ScheduleEndReason };

/** What runs.list sorts by: the start, the cost or the duration; runs without a cost or duration come last newest first */
export const RUN_SORTS = ["start", "cost", "duration"] as const;
export type RunSort = (typeof RUN_SORTS)[number];

/** What a webhook subscription can be told of */
export const WEBHOOK_EVENTS = ["run.finished", "run.failed", "run.escalated", "run.waiting_approval"] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/** A subscription of an outside address to changes of runs; its signing secret is never shown again */
export interface WebhookRow {
  id: string;
  url: string;
  events: WebhookEvent[];
  /** Only the runs of these agents; empty: of every agent */
  agents: string[];
  description: string;
  /** The first characters of the signing secret, to tell secrets apart */
  secret_prefix: string;
  created_at: string;
  /** The newest delivery: its state and when it was made (the dot in the list) */
  last_delivery?: { state: string; at: string; status: number | null };
}

export interface DeliveryAttempt {
  at: string;
  /** The HTTP status that came back; null when none came (no connection, timeout) */
  status: number | null;
  error?: string;
  ms: number;
}

/** One message to a subscription, with its tries (webhook_deliveries) */
export interface DeliveryRow {
  /** The receiver tells doubles apart by it */
  id: string;
  webhook_id: string;
  event: WebhookEvent | "ping";
  run_id: string | null;
  agent: string | null;
  state: "pending" | "delivered" | "failed" | "cancelled";
  created_at: string;
  next_at: string;
  delivered_at: string | null;
  attempts: DeliveryAttempt[];
}

/** The runs of a filter, added up (runs.summary) */
export interface RunsSummary {
  total: number;
  /** Runs per status, only those that occur */
  status: Partial<Record<RunStatus, number>>;
  /** Runs per outcome beside their status, only those that occur */
  outcome: Partial<Record<RunOutcome, number>>;
  /** The share of runs that escalated, 0 to 1; null without runs */
  escalated_share: number | null;
  /** Runs per ISO week of their start, oldest first: 2026-W50 */
  weeks: Array<{ week: string; runs: number }>;
  /** Over the runs with a known cost */
  cost_usd: { sum: number; mean: number | null; runs: number };
  /** Over the runs that ended */
  duration_ms: { mean: number | null; max: number | null; runs: number };
  /** Runs per agent, the most first, at most 20 */
  agents: Array<{ agent: string; runs: number }>;
  /** How many sources the runs came from */
  sources: number;
  /** Tokens in and out, over the runs that used any */
  tokens: { sum: number; mean: number | null; runs: number };
  /** Model turns and tool calls per run, over the runs that had any */
  turns: { mean: number | null; runs: number };
  tool_calls: { mean: number | null; runs: number };
  /** The runs still open per step they are at (current.step), only those that occur: approval and question split waiting_approval */
  steps: Partial<Record<RunStep, number>>;
  /**
   * With `buckets`: the runs per day (2026-12-09) or hour (2026-12-09T14) of
   * their start in the time zone asked for, oldest first, as the list's
   * statuses count them
   */
  buckets?: SummaryBucket[];
}

export interface SummaryBucket {
  at: string;
  runs: number;
  /** Ended plainly (succeeded without an outcome), escalated, skipped, failed (also interrupted), cancelled, still open */
  ok: number;
  escalated: number;
  skipped: number;
  failed: number;
  cancelled: number;
  open: number;
}

/** How runs.summary counts per time: by day or hour, and its weeks, in an IANA time zone */
export interface SummaryBuckets {
  by?: "day" | "hour";
  tz: string;
}

/** One agent's figures over a time (system.metrics) */
export interface AgentMetrics {
  agent: string;
  runs: number;
  tokens_in: number;
  tokens_out: number;
  cache_read: number;
  cache_write: number;
  /** Input tokens read from the cache out of all input tokens, over the runs that report the cache (from 0.3.24); null without such */
  cache_hit_rate: number | null;
  /** The input tokens of those runs, read from the cache or not: the rate's base, to sum it up over agents */
  cache_input: number;
  cost_usd: number;
  /** Model turns answered through a batch and what their batch price saved */
  batch_turns: number;
  batch_saved_usd: number;
}

/**
 * What the process graph counts (system.graph), from the runs alone: the runs
 * started since an instant per agent and trigger, as runs.summary counts them,
 * and per agent and tool family the runs that called a tool of it (each run
 * once: a run keeps the tools it called, not how often); the runs open now per
 * agent, trigger and status. Every read has its limit.
 */
export interface FlowCounts {
  triggers: Array<{ agent: string; trigger: string } & Omit<SummaryBucket, "at">>;
  /** A family is a tool name's first part (mail, storage, notion, …), an external MCP server's tools `mcp.<server>` */
  families: Array<{ agent: string; family: string; runs: number }>;
  /** Queued, running, waiting for an approval and asleep */
  open: Array<{ agent: string; trigger: string; status: RunStatus; runs: number }>;
  /** More runs started in the window than `runs` (the newest were counted), or more groups than `groups` */
  capped: boolean;
}

/** A new event as the change stream tells of it */
export interface EventHead {
  run_id: string;
  seq: number;
  thread_id: string;
  type: RunEventType;
  /** ISO-8601 */
  ts: string;
  /** Its rows for the view (none for kinds without rows); null when they must be read from the store (an older event) */
  rows: StoredRow[] | null;
}

/** Where the changes go */
export interface ChangeSink {
  event(head: EventHead): void;
  /** A run that is new, or whose status or current changed */
  run(row: RunRow): void;
  /** A change stream lost its place: changes may be missing, whoever follows reads anew */
  reset(): void;
}

export interface ChangeWatch {
  /** Resolves once both change streams listen (or the first try failed; they keep trying) */
  ready: Promise<void>;
  close(): Promise<void>;
}

export interface EscalationRow {
  /** Sequential number; the escalation is resolved by it */
  id: number;
  ts: string;
  skill: string;
  message_id: string;
  subject: string;
  reason: string;
  /** 0 = open, 1 = resolved (as the API serves it) */
  resolved: 0 | 1;
  /** The run that escalated, its agent and number (absent for escalations from before 0.3.0) */
  run_id?: string;
  agent?: string;
  run_no?: number | null;
  /** Who resolved it, when, and what they noted */
  resolved_at?: string;
  resolved_by?: string;
  note?: string;
}

export interface WebhookItemRow {
  id: string;
  name: string;
  event: string;
  text: string;
  /** JSON of the stored (filtered) headers */
  headers: string;
  ts: string;
}

export interface StoreStats {
  processed: number;
  /** null for a token limited to groups: the log's events are counted for the whole tenant only */
  events: number | null;
  escalationsOpen: number;
  /** null for a token limited to groups */
  webhookQueue: number | null;
  runsTotal: number;
  runsRunning: number;
  runsToday: number;
}

export interface RunFilter {
  skill?: string;
  /** One of these statuses */
  status?: RunStatus[];
  /** How the run ended; none: plainly, without an outcome */
  outcome?: RunOutcome | "none";
  /** Runs of this agent (all its triggers) */
  agent?: string;
  /** Runs of one of these agents (those a token limited to groups reaches) */
  agents?: readonly string[];
  /** Runs of the trigger with this id; with `agent`, of that agent's trigger (a schedule's month) */
  trigger?: string;
  /** Runs started at or after this time (ISO-8601) */
  since?: string;
  /** Runs started before this time (ISO-8601) */
  until?: string;
  /** Runs that called this tool */
  tool?: string;
  /** Runs at this step now (current.step): approval and question tell apart the runs in waiting_approval */
  step?: RunStep;
  /** The order: by start (the default), cost or duration, descending unless ascending */
  sort?: { by: RunSort; dir: "asc" | "desc" };
  /** Keyset paging: only runs after this one in the order of the list; `v` is its value of the sort (null: none) */
  after?: { v: string | number | null; run_id: string };
}

/** Runs the dispatcher leaves out when it reads the queue */
export interface QueueSkip {
  /** Runs of these agents (they wait: switched off, paused, over budget, …) */
  agents?: readonly string[];
  /** true: only runs that began and came back to the queue (after a decision on an approval); false: only runs that never began */
  started?: boolean;
  /** Runs of these triggers (switched off) */
  triggers?: ReadonlyArray<{ agent: string; trigger: string }>;
  /** These runs (already looked at in this pass) */
  runs?: readonly string[];
}

/** How a worker takes a run */
export interface ClaimOptions {
  /** A running run whose worker is known to be gone */
  takeover?: boolean;
  /**
   * With takeover: only when the run's lease has run out, checked in the claim's
   * transaction (a worker that renewed it in the meantime keeps its run; RunTaken)
   */
  expiredOnly?: boolean;
  /** The agent's daily budget: the first claim of a run reserves one of `maxRuns` (BudgetExhausted when none is left) */
  budget?: { agent: string; maxRuns?: number };
  /**
   * Limits over every core process on the database: the claim takes a place in each scope, in its
   * transaction, or none (SlotsFull, the run stays where it was)
   */
  slots?: readonly ClaimSlot[];
}

/**
 * A scope whose running runs are limited over every core process: ERGANDO_MAX_PARALLEL for all runs, an
 * agent's policy.max_parallel, one run per item. Its place frees when a run leaves `running` (it ends, sleeps or waits
 * for a decision); a run whose process died keeps its place until another process takes it over. A further scope
 * (a tenant's, say) is one more entry with the fields its runs carry.
 */
export interface ClaimSlot {
  /** The scope's name, the same in every process: `global`, `agent:<name>`, `item:<id>` */
  key: string;
  /** At most this many of its runs at once */
  limit: number;
  /** The runs that count for it: those running whose fields have these values (none: every run) */
  match: Readonly<Record<string, string>>;
  /**
   * Counted over every tenant of the installation (ERGANDO_MAX_PARALLEL), not in the tenant's view of the database
   * the store works on; a store that sees the database whole counts as for any scope
   */
  installation?: boolean;
}

/** A running run and the fields its limits count by */
export interface RunningScope {
  run_id: string;
  agent: string;
  item_id: string;
}

export interface StateStore {
  /**
   * Create collections and indexes, and bring data an older version wrote into
   * the current shape (idempotent). Touches no current data: opening never cuts
   * off a run another process is working on.
   */
  init(): Promise<void>;
  /** Release the connection (graceful shutdown). Idempotent. */
  close(): Promise<void>;

  // ---------- Idempotency: (item ID, skill) — the skill field holds the agent name ----------
  isProcessed(itemId: string, skill: string): Promise<boolean>;
  /** Creates the entry or overwrites its status. */
  markProcessed(itemId: string, skill: string, status: EventStatus): Promise<void>;

  // ---------- Runs and their events ----------
  /** A new run, queued, with its first event (seq 1). With `attempt`: RunExists if that try exists already. */
  createRun(run: NewRun): Promise<void>;
  /**
   * Hands a queued run to a worker: a new epoch, status running, recorded as an
   * event. A run that is not queued any more (another worker has it, or it has
   * ended) gives RunTaken. Taking over a running run needs `takeover` — only
   * for a run whose worker is known to be gone; whoever wrote with the older
   * epoch gets LeaseLost from then on.
   */
  claimRun(runId: string, owner: string, opts?: ClaimOptions): Promise<{ epoch: number; resumes: number }>;
  /**
   * Takes a queued run and ends it at once as succeeded/skipped (it had nothing
   * to do), in one transaction: no crash leaves it taken without its end.
   * RunTaken when it is no longer queued.
   */
  skipRun(runId: string, owner: string, reason: string, line?: RowLine): Promise<void>;
  /**
   * Puts a run whose worker is gone (still running, its lease run out) back
   * into the queue instead of taking it over, in one transaction with a new
   * epoch: it waits there as a run back from an approval waits, while
   * `reason` holds it (such as a skill bundle withdrawn since). False when
   * the run is no longer such a run (renewed, taken, ended).
   */
  requeueRun(runId: string, reason: string): Promise<boolean>;
  /**
   * Cancels a run. A queued run, or one waiting for an approval,
   * ends at once as cancelled, with who and why in its log; a running one gets
   * the request, and its worker ends it between two steps (only the worker that
   * holds the run writes its end). Answers the run's status afterwards and
   * whether it ended right here; null when there is no such run. A run that has
   * ended stays as it is.
   */
  requestCancel(runId: string, req: { by: string; reason?: string }): Promise<{ status: RunStatus; outcome: RunOutcome | null; now: boolean } | null>;
  /** The cancel request of a run, if one was made */
  cancelRequested(runId: string): Promise<CancelRequest | null>;
  /**
   * Decides on the approval a run waits for: the decision goes into its log,
   * and the run back into the queue, where a worker takes it and goes on (the
   * call runs, or the model learns of the denial). Null when there is no such
   * run; NotWaiting when it waits for no approval, or for another call than
   * `callId` (a run waiting on a question waits for no approval). Of two
   * decisions at the same time the first counts. An `input` is for the run's
   * model: the worker gives it to it with the call's result, or as the reason
   * of a denial.
   */
  decideApproval(
    runId: string,
    d: { decision: "approved" | "denied"; by: string; note?: string; input?: string; channel: string; callId?: string },
  ): Promise<{ tool: string; callId: string } | null>;
  /**
   * Answers the question a run waits on (human.ask): the answer
   * goes into its log as question.answered, and the run back into the queue,
   * where a worker gives the call its result. With reason "deadline" the
   * question's deadline came and nobody answered. Null when there is no such
   * run; NotAsking when it waits for no answer, or on another call than
   * `callId`. Of two answers at the same time the first counts.
   */
  answerQuestion(
    runId: string,
    a: { reason: "answered" | "deadline"; answer?: string; choice?: string; by?: string; channel?: string; callId?: string; at?: string },
  ): Promise<{ callId: string } | null>;
  /** The question a run waits on as its call asked it; null when it waits on none */
  openQuestion(runId: string): Promise<QuestionAskedData | null>;
  /** Runs whose question's deadline has come by `now` (ISO-8601), the earliest deadline first */
  dueQuestions(now: string, limit: number): Promise<Array<{ run_id: string; call_id: string; deadline: string }>>;
  /** The link of a question's mail by its token, without using it (its page shows the question) */
  peekQuestionLink(token: string): Promise<QuestionLink | null>;
  /**
   * Uses the link of a question's mail: once, and only before it runs out.
   * Says whether it could be used now, or was used or ran out before; null
   * for a token that is no link.
   */
  useQuestionLink(token: string): Promise<{ link: QuestionLink; result: "ok" | "used" | "expired" } | null>;
  /** A link of a question's mail used for an answer that then failed: it can be used again */
  releaseQuestionLink(token: string): Promise<void>;
  /** A link of an approval mail by its token, without using it (its page shows what it would decide) */
  peekApprovalLink(token: string): Promise<ApprovalLink | null>;
  /**
   * Uses a link of an approval mail: once, and only before it runs out.
   * Says whether it could be used now, or was used or ran out before;
   * null for a token that is no link.
   */
  useApprovalLink(token: string): Promise<{ link: ApprovalLink; result: "ok" | "used" | "expired" } | null>;
  /**
   * A message into a run (runs.message). It waits beside the run,
   * and the run's worker takes it into the log before its next model request;
   * a run that would end meanwhile goes on instead. Only a run on the agent
   * rail that has not ended takes one (a queued run, and one waiting for an
   * approval, keep it until they go on). Null when there is no such run.
   */
  addRunMessage(
    runId: string,
    msg: { from: string; text: string },
  ): Promise<{ accepted: true; n: number; woke?: true } | { accepted: false; status: RunStatus; reason: "ended" | "fast_path" } | null>;
  /**
   * An item into the newest open run of its conversation (delivery
   * join_running): a run of `agent` on the agent rail whose thread
   * keys meet `keys`; the item's keys join the run's. Once per item and agent:
   * an item put into a run before answers that run again, and one the agent
   * has a run of its own for answers `routed`. Null when no such run is open:
   * the item gets a run of its own.
   */
  joinRun(j: { agent: string; itemId: string; keys: readonly string[]; from: string; text: string }): Promise<{ joined: string } | { routed: true } | null>;
  /**
   * The messages waiting for a run, written into its log as run.message events
   * in one transaction, only while `epoch` is still the run's. Returns the
   * events, oldest first.
   */
  takeRunMessages(runId: string, epoch: number): Promise<StoredEvent[]>;
  /**
   * Ends a queued run that cannot run any more (its agent, trigger or item is
   * gone) as cancelled, with the run's own epoch: a run back in the queue after
   * a decision has one above 0. False when it is no longer queued.
   */
  cancelQueued(runId: string, reason: string, line?: RowLine): Promise<boolean>;
  /**
   * Open waits due by `now` (ISO-8601), the oldest first: the scheduler fires
   * them. With `kinds` only those; with `pastDeadline` the waits
   * whose deadline has come instead of those whose next check has (a watcher
   * wakes at its deadline whatever its check says).
   */
  dueWaits(now: string, limit: number, filter?: { kinds?: readonly WaitKind[]; pastDeadline?: boolean }): Promise<WaitRow[]>;
  /**
   * Wakes the run of an open wait, once, in one transaction: the wait is
   * fired, wait.fired goes into the run's log and the run back into the queue.
   * Returns the run, or null when the wait was no longer open or its run did
   * not sleep.
   */
  fireWait(waitId: string, f: { reason: WakeReason; by?: string; observed?: string; error?: string; checks?: number; at?: string }): Promise<string | null>;
  /**
   * A watcher checked and its condition did not hold yet, or its check failed:
   * its next check, the count and the value it saw, only while it
   * is still open. False when it was not.
   */
  /**
   * Takes a watcher's check: its time moves to `until` while this process checks, only if it is still as it
   * was found due (`dueAt`); false when another process took it. A process that dies while checking leaves it due again
   * at `until`.
   */
  claimWaitCheck?(waitId: string, dueAt: string, until: string): Promise<boolean>;
  rescheduleWait(waitId: string, next: { due_at: string; checks: number; failures: number; last_seen?: string; baseline?: string; cursor?: WaitCursor }): Promise<boolean>;
  /** runs.wake: wakes a sleeping run now. Null when there is no such run; NotSleeping when it does not sleep. */
  wakeRun(runId: string, by: string): Promise<{ callId: string } | null>;
  /**
   * runs.extend: a sleeping run wakes at `until` at the latest instead (a
   * timer then, a watcher's or a signal's deadline), written into its log
   * as wait.extended. Null when there is no such run; NotSleeping when it
   * does not sleep.
   */
  extendWait(runId: string, until: string, by: string, expect?: { waitId: string; deadline: string }): Promise<{ from: string; until: string; kind: WaitKind } | null>;
  /** A run's waits, the oldest first (runs.waits) */
  waitsOf(runId: string): Promise<WaitRow[]>;
  /**
   * A signal from outside: wakes every run of these agents that
   * sleeps on `key` (wait.event), with `data` as the value it brought; when
   * none sleeps on it, the signal is kept for SIGNAL_KEEP_HOURS for a run that
   * goes to sleep on it later. With `id`, the same signal twice counts once
   * (while it is kept, SIGNAL_KEEP_HOURS). Many sleepers wake in several
   * transactions, those after the first only if they slept before the signal
   * came; a key with MAX_KEPT_SIGNALS kept already keeps no more (`full`).
   */
  signal(s: { agents: readonly string[]; key: string; data?: string; id?: string; by: string }): Promise<{ woke: string[]; kept: string[]; full: string[]; duplicate: boolean }>;
  /**
   * A signal kept for the agent's key, taken for this run's wait call, in one
   * transaction with a wait.fired event for the call, only while `epoch` is
   * still the run's: a worker that ends right after finds the answer in the
   * log. Returns that event; null when none is kept.
   */
  takeSignal(agent: string, key: string, runId: string, epoch: number, wake: { callId: string; kind: WaitKind; note?: string }): Promise<StoredEvent | null>;
  /** Whether the agent has a run of this trigger that has not ended (overlap skip) */
  hasOpenRun(agent: string, trigger: string): Promise<boolean>;
  /**
   * Runs still running under another owner: at the daemon's start, those of a process that ended. With
   * several core processes every owner alive is named, and only the runs of the others count; their leases
   * end now, so they hold no place in a limit while they wait to be taken over.
   */
  orphanedRuns(exceptOwner: string | readonly string[]): Promise<RunRow[]>;
  /**
   * Extends the worker's lease on a run by `ms` from now, only while
   * `epoch` is still the run's and it runs; false when the lease is lost.
   */
  renewLease(runId: string, epoch: number, ms: number): Promise<boolean>;
  /** Running runs whose lease has run out (their worker stopped renewing it): another worker takes them over. */
  expiredRuns(limit: number): Promise<RunRow[]>;
  /**
   * The runs running now in every core process, with the fields the limits count by: a dispatcher starts
   * what fits beside them, and its claim checks again in its transaction
   */
  runningScopes?(): Promise<RunningScope[]>;
  /**
   * Books tokens on the agent's budget of today (UTC). With `settle`, a turn that waited in a batch: the tokens
   * its wait reserved leave the budget in the same transaction, once
   */
  bookTokens(agent: string, tokens: number, settle?: { runId: string; callId: string }): Promise<void>;
  /**
   * What the agent used of today's budget (UTC): runs started, tokens booked, and the tokens reserved by turns that
   * went into a batch today and whose answer is not booked yet
   */
  budgetDay(agent: string): Promise<{ runs: number; tokens: number; reserved: number }>;
  /**
   * Why the tenant's new runs wait now: its runs or tokens of the day used up, its storage over its cap;
   * null when they may start. A store without a tenant never holds anything.
   */
  tenantHeld?(): Promise<string | null>;
  /** Why the tenant's runs call no model any more today (its tokens of the day used up), or null */
  tenantTokensSpent?(): Promise<string | null>;

  // ---------- Batches ----------
  /** The providers with requests waiting for a batch, how many, and when the oldest came */
  pendingBatchProviders(): Promise<Array<{ provider: string; count: number; oldest: string }>>;
  /**
   * Takes the waiting requests of a provider for a new batch, the oldest first, at most `limit.count` of them and
   * `limit.bytes` of requests, in one transaction: a submission held by `owner` (submitting) and its requests marked
   * with it. Null when none waits.
   */
  takeBatchRequests(provider: string, owner: string, limit: { count: number; bytes: number }): Promise<{ id: string; requests: Array<{ custom_id: string; params: string }> } | null>;
  /**
   * The batch of a submission was created: the provider's id on it, looked at from `next_poll_at` on. From the
   * collector that created it (no `by`): while the submission is submitting, unclear or recovering (its own answer
   * wins over a recovery under way). From a recovery (`by`, with `recovered`): only while that recovery holds it.
   * False otherwise.
   */
  recordBatch(id: string, batch: { batch_id: string; created_at: string; expires_at: string; next_poll_at: string; recovered?: boolean }, by?: string): Promise<boolean>;
  /**
   * The requests of a created batch not yet in their runs' logs: each run gets model.batched (with its epoch, while
   * it waits) and its `current` names the batch. Returns the runs written.
   */
  noteBatched(id: string): Promise<string[]>;
  /**
   * A submission that made no batch: its requests wait for the next one (`retry`), or each run gets `error` as its
   * result and goes back into the queue, where it runs the turn at once. Only while the submission is submitting
   * (the collector that took it, no `by`) or recovering held by `by` (a recovery), checked in the same transaction
   * that puts its requests back. Returns the runs woken; null when it was neither: another process
   * decided, and nothing changed.
   */
  dropSubmission(id: string, then: { retry: true; note: string } | { error: { type: string; message: string } }, by?: string): Promise<string[] | null>;
  /**
   * A submission whose batch could not be found again nor ruled out: its requests wait for their deadline. Only while
   * the recovery `by` holds it; false otherwise
   */
  markSubmissionUnclear(id: string, note: string, by: string): Promise<boolean>;
  /**
   * Claims a stranded submission for a recovery, the oldest first, in one step: one still submitting
   * that began before `at.before` (its collector ended or stalled), or one whose recovery's claim ran out by `at.now`
   * (that process ended). It is then recovering, held by `owner` until `at.until`; of two processes only one gets
   * it. Null when none is stranded.
   */
  claimStranded(owner: string, at: { before: string; now: string; until: string }): Promise<BatchRow | null>;
  /** A recovery that could not decide (the provider's list failed) gives its claim back: submitting again. False when it held none */
  releaseClaim(id: string, owner: string): Promise<boolean>;
  /** Which of these provider ids the store knows as batches */
  knownBatchIds(ids: readonly string[]): Promise<Set<string>>;
  /** Created batches the poller looks at by `now`, the most overdue first */
  dueBatches(now: string, limit: number): Promise<BatchRow[]>;
  /** What the poller saw, and when it looks next */
  /**
   * Takes a batch's poll: its next poll moves to `until` while this process polls, only if it is still as it
   * was found due (`dueAt`); false when another process polls it. One that dies while polling leaves it due at `until`.
   */
  claimBatchPoll?(id: string, dueAt: string, until: string): Promise<boolean>;
  notePoll(id: string, seen: { next_poll_at: string; polls: number; status: string; counts?: BatchRow["counts"]; cancel_sent_at?: string }): Promise<void>;
  /** How many requests of a batch some run still waits for */
  openInBatch(id: string): Promise<number>;
  /**
   * The result of one request into its run, in one transaction: model.batch_result into its log and the run back
   * into the queue (wait.fired). Null when nothing waits for it any more (the run ended, or was woken before).
   */
  deliverBatchResult(data: ModelBatchResultData): Promise<string | null>;
  /** The batch has ended and its results are delivered */
  endBatch(id: string, seen: { status: string; ended_at: string; counts?: BatchRow["counts"] }): Promise<void>;
  /** A batch by the store's id (tests and runs.get) */
  getBatch(id: string): Promise<BatchRow | null>;

  /**
   * Begins an effect of the run, only while `epoch` is still the
   * run's: its key is run_id:call_id, and an at-most-once effect takes its lock.
   * When the key or the lock is taken already, it returns that effect instead.
   */
  beginEffect(
    runId: string,
    epoch: number,
    effect: { callId: string; tool: string; delivery: EffectRow["delivery"]; lock?: string },
    opts?: { minLeaseMs?: number },
  ): Promise<EffectBegin>;
  /** The run's effects, for resuming it */
  effectsOf(runId: string): Promise<EffectRow[]>;
  /**
   * Effects still under way whose run has ended: a process that died, a run given up or cancelled left
   * them open, and no resume will settle them. The oldest first, at most `limit`.
   */
  strandedEffects?(limit: number): Promise<EffectRow[]>;
  /**
   * Settles one such effect, once over every process: an at-most-once one ends as unknown with an escalation in its
   * run's log (written in the same transaction; with `notify` its mail waits in the outbox), its lock kept, so it never
   * happens again; an idempotent one only ends as unknown. Null when it was settled already or its run goes on.
   */
  settleStrandedEffect?(
    key: string,
    opts: { notify: boolean },
  ): Promise<{ run_id: string; tool: string; delivery: EffectRow["delivery"]; escalation_id: number | null; subject: string; skill: string; reason: string } | null>;
  /**
   * Takes up to `limit` mails waiting in the outbox for this owner (each goes
   * out at most once): only of the kinds it can send, and none whose next try
   * is still to come.
   */
  claimOutbox(owner: string, limit: number, kinds: ReadonlyArray<OutboxRow["kind"]>): Promise<OutboxRow[]>;
  /**
   * How a mail from the outbox went: sent, failed (it did not go out) or
   * unknown (it may have). With `retry`, a failed mail waits for its next try
   * (OUTBOX_RETRY_MS) until its tries are used up; then it counts as failed.
   * Returns whether it was put back for another try.
   */
  finishOutbox(id: string, state: "sent" | "failed" | "unknown", detail: string, opts?: { retry?: boolean }): Promise<boolean>;
  /**
   * Mails another process was sending when it ended: unknown, never sent again. Returns how many. With several core
   * processes every owner alive is named: a mail one of them is sending right now is no stray.
   */
  strandOutbox(exceptOwner: string | readonly string[]): Promise<number>;
  /** A link of an approval mail used for a decision that then failed: it can be used again */
  releaseApprovalLink(token: string): Promise<void>;
  /**
   * One event and the run's new state, in one transaction: only while `epoch`
   * is still the run's (LeaseLost otherwise) and only along the status model
   * (IllegalTransition otherwise). The event's `processed` mark and its
   * `escalation` are written in the same transaction. Returns the event's
   * number, the run's rev and the escalation's number.
   */
  appendEvent(runId: string, epoch: number, event: NewEvent): Promise<Appended>;
  /**
   * Events of a sleeping run that no worker of it writes (such as what a
   * watcher's check did through the egress proxy), with the run's epoch, in
   * one transaction; false when the run no longer sleeps.
   */
  appendWhileWaiting(runId: string, events: readonly NewEvent[]): Promise<boolean>;
  /**
   * A new try for a run that failed or escalated: a queued run for the same
   * item, agent and trigger with the next attempt, and the item's idempotency
   * entry of the failed try removed. RunNotRetryable for a run that has not
   * ended or ended well, RunExists when a later try exists already.
   */
  retryRun(runId: string, newRunId: string): Promise<RunRow>;
  /**
   * An agent's usage on today's calendar day (UTC): runs started (not those
   * still waiting, nor those that ended without work) and tokens (input plus output).
   */
  agentUsageToday(agent: string): Promise<{ runs: number; tokens: number }>;
  /** Newest first. */
  listRuns(limit?: number, filter?: RunFilter): Promise<RunRow[]>;
  /** What the runs of a filter add up to (runs.summary) */
  summarizeRuns(filter?: Omit<RunFilter, "after">, buckets?: SummaryBuckets): Promise<RunsSummary>;
  /** Per agent, the runs started since `since` (ISO-8601) with their tokens, cache and cost (system.metrics) */
  agentMetrics(since: string): Promise<AgentMetrics[]>;
  /** Runs started per agent and ISO week (2026-W50) since an instant, weeks in a time zone */
  agentWeeks(since: string, tz: string): Promise<Array<{ agent: string; week: string; runs: number }>>;
  /** The process graph's counts: at most the newest `runs` runs since `since`, at most `groups` rows per list */
  flowCounts(since: string, opts: { agent?: string; agents?: readonly string[]; runs: number; groups: number }): Promise<FlowCounts>;
  /**
   * All runs of these agents, counted by the agent version each worked with
   * (for the views of versions and of the trash); runs from before
   * versions count under null.
   */
  runsPerVersion(agents: readonly string[]): Promise<Array<{ agent: string; version: number | null; runs: number }>>;

  // ---------- Outgoing webhooks ----------
  /**
   * A subscription with its sealed signing secret. From then on every change
   * of a run into a state it asks for (an end, an escalation, waiting for an
   * approval) leaves a delivery for it, in the transaction of the change.
   */
  createWebhook(w: { id: string; url: string; events: WebhookEvent[]; agents: string[]; description: string; secret: Sealed; secret_prefix: string }): Promise<WebhookRow>;
  listWebhooks(): Promise<WebhookRow[]>;
  /** Changes a subscription's address, events, agents or description; its secret stays. Null when there is none. */
  updateWebhook(id: string, change: { url?: string; events?: WebhookEvent[]; agents?: string[]; description?: string }): Promise<WebhookRow | null>;
  getWebhook(id: string): Promise<(WebhookRow & { secret: Sealed }) | null>;
  /** Removes the subscription; its deliveries still waiting are cancelled. False when there was none. */
  deleteWebhook(id: string): Promise<boolean>;
  /**
   * A delivery made by hand (webhooks.test: a ping), its body made from its
   * id; with `owner` it is taken by that process right away (it posts it
   * itself), otherwise it waits for the sender.
   */
  addDelivery(d: { webhook_id: string; event: DeliveryRow["event"]; body: (id: string) => string; owner?: string; leaseMs?: number }): Promise<DeliveryRow & { payload: string }>;
  /**
   * Takes up to `limit` deliveries due now for this owner, each for `leaseMs` (another process takes none of them
   * meanwhile); `skip.webhooks`: none of these subscriptions (they have one under way)
   */
  claimDeliveries(owner: string, limit: number, leaseMs: number, skip?: { webhooks?: readonly string[] }): Promise<Array<DeliveryRow & { payload: string }>>;
  /** Notes a try of a delivery taken by `owner`: delivered, to try again at `retry_at`, or given up */
  finishDelivery(id: string, owner: string, attempt: DeliveryAttempt, next: { delivered: true } | { retry_at: string } | { failed: true }): Promise<void>;
  /** Deliveries, newest first, of one subscription or all; `before` pages on from a delivery id */
  listDeliveries(filter: { webhook?: string; state?: DeliveryRow["state"]; limit: number; before?: string }): Promise<DeliveryRow[]>;
  /** Runs a worker has or that wait for an approval (not the queue), oldest first. */
  runningRuns(): Promise<RunRow[]>;
  /** The queue, oldest first: at most `limit` runs, without those `skip` names. */
  queuedRuns(limit: number, skip?: QueueSkip): Promise<RunRow[]>;
  /** How many runs wait in the queue, per agent and trigger. */
  queuedByTrigger(): Promise<Array<{ agent: string; trigger: string; count: number }>>;
  /** Of these items, those with a router run that has not ended, or that ended at or after `endedSince` (ISO-8601). */
  itemsInUse(itemIds: readonly string[], endedSince: string): Promise<Set<string>>;
  /**
   * What the router made of these items (sources.items): per item and
   * agent the newest try of the run it got, or the open run of the same
   * conversation the item joined (`joined`).
   */
  itemRuns(itemIds: readonly string[]): Promise<Array<{ item_id: string; agent: string; joined: boolean; run: RunRow }>>;
  getRun(runId: string): Promise<RunRow | undefined>;
  /** The run's events in order (seq), large data read back from its file. */
  eventsByRun(runId: string): Promise<StoredEvent[]>;
  /**
   * Rewrites what a run keeps (redacting a memory version): `event` gets each event and returns
   * its new data, or undefined to leave it as it is; the rows beside a changed event are made anew. `detail`
   * rewrites the run's last detail the same way. Returns how many events changed. Nothing else changes an event
   * after it was written.
   */
  rewriteRunLog(runId: string, edit: { event: (ev: StoredEvent) => unknown; detail?: (text: string) => string | undefined }): Promise<number>;
  /**
   * Rewrites the payloads of the webhook deliveries of these runs (a memory redaction), those still to go and
   * those kept after they went: `edit` returns the new payload, or undefined to leave it. With `dryRun` nothing
   * changes. Returns how many deliveries changed (or would).
   */
  rewriteDeliveries(runIds: readonly string[], edit: (payload: string) => string | undefined, opts?: { dryRun?: boolean }): Promise<number>;
  /**
   * The run's events after number `after`, oldest first, at most `limit`:
   * with data only for the kinds that show as rows (ROW_TYPES), large
   * data read back from its file; the others keep their place with null data.
   * With `data: "all"` every event with its data (runs.export).
   */
  eventsAfter(runId: string, after: number, limit: number, opts?: { data?: "rows" | "all"; thread?: string }): Promise<StoredEvent[]>;
  /**
   * The rows of the run's events after `after`, one entry per event
   * (also those without rows: they move the position), oldest first, at
   * most `limit`: from the rows kept beside each event, so the events'
   * data is never loaded.
   */
  activityAfter(runId: string, after: number, limit: number, opts?: { thread?: string }): Promise<Array<{ seq: number; rows: ActivityRow[] }>>;
  /** The run's threads in the order they began, with their figures; none for a run that delegated nothing */
  threadsOf(runId: string): Promise<ThreadRow[]>;
  /** The rows of the run's newest `limit` events of kinds with rows, oldest first (runs.get) */
  /** The newest `limit` events with rows; with maxOutput, a command's output pieces take at most that many of them */
  lastActivity(runId: string, limit: number, opts?: { maxOutput?: number }): Promise<Array<{ seq: number; rows: ActivityRow[] }>>;
  /**
   * Committed changes as they happen, from any process: every new
   * event, and every run that is new or whose status or current changed (its
   * rev went up). One change stream per collection; when one loses its place,
   * `reset` says that whoever follows has to read anew.
   */
  watch(sink: ChangeSink): ChangeWatch;
  /** The newest events across all runs, newest first. */
  recentEvents(limit?: number): Promise<StoredEvent[]>;
  /**
   * The rows of the newest `limit` events of kinds with rows across all runs,
   * newest first (the log of /api/events and the local CLI), from the rows
   * kept beside each event, so no event's data is loaded.
   */
  recentActivity(limit: number): Promise<Array<{ run_id: string; seq: number; rows: ActivityRow[] }>>;

  // ---------- Self-scheduled runs ----------
  /**
   * A schedule a run makes for its agent (schedule.create), in one transaction
   * with schedule.created in the run's log, only while `epoch` is still the
   * run's (otherwise LeaseLost). Once per call: a call that made one before (a
   * resumed run) gets it again (existing). Refused while the agent holds `max`
   * open schedules (full, with their count).
   */
  createSchedule(
    s: NewSchedule,
    run: { runId: string; epoch: number },
    max: number,
    event: ScheduleCreatedData,
  ): Promise<{ created: ScheduleRow; event: StoredEvent } | { existing: ScheduleRow } | { full: number }>;
  /**
   * schedule.cancel: a run ends one of its agent's schedules, with
   * schedule.cancelled in its log (only while `epoch` is still the run's). Null
   * when the agent has no such schedule; `ended` when it had ended before.
   */
  cancelOwnSchedule(id: string, run: { runId: string; epoch: number; callId: string; agent: string }): Promise<{ cancelled: ScheduleRow; event?: StoredEvent } | { ended: ScheduleRow } | null>;
  /** schedules.cancel: a human ends a schedule. Null when there is none; cancelled false when it had ended before */
  cancelSchedule(id: string, by: SaveOrigin): Promise<{ schedule: ScheduleRow; cancelled: boolean } | null>;
  /** Ends every open schedule of an agent (it went to the trash); returns how many */
  endSchedules(agent: string, reason: ScheduleEndReason): Promise<number>;
  getSchedule(id: string): Promise<ScheduleRow | null>;
  /** Schedules, the newest first; `before`: the id after which a page goes on */
  listSchedules(filter: { agent?: string; agents?: readonly string[]; state?: ScheduleState; run_id?: string }, limit: number, before?: string): Promise<ScheduleRow[]>;
  /** Open schedules whose next occurrence has come by `now` (ISO-8601), the oldest first */
  dueSchedules(now: string, limit: number): Promise<ScheduleRow[]>;
  /**
   * One occurrence, exactly once, in one transaction: only while the schedule is
   * open and its next occurrence is still `due` (else null: another process
   * handled it). Delivered, it goes into the run that made the schedule while
   * that is open (a message on the join_running way; a sleeping run wakes), or
   * starts a run of that run's trigger: the item into the inbox, routed to it
   * alone. Then the schedule moves to `next`, or ends. A message the run then
   * never reads, because it ends other than plainly, starts that run at the
   * run's end, in the transaction of the end.
   */
  fireSchedule(id: string, f: ScheduleFire): Promise<ScheduleFired | null>;
  /** Whether a run holds an occurrence of a schedule it has not read yet (a run holds one at most) */
  hasUnreadOccurrence(runId: string, scheduleId: string): Promise<boolean>;
  /** The runs a schedule started, the newest first */
  scheduleRuns(id: string, limit: number): Promise<RunRow[]>;

  // ---------- Escalations ----------
  /** New open escalation; returns its number. */
  insertEscalation(skill: string, messageId: string, subject: string, reason: string): Promise<number>;
  /** Newest first; with `onlyOpen` (the default), only the open ones. */
  listEscalations(onlyOpen?: boolean): Promise<EscalationRow[]>;
  /**
   * Resolves an escalation: who and when, with a note, and into the
   * log of its run as escalation.resolved. Null when there is none; one
   * resolved before stays as it was (already: true).
   */
  resolveEscalation(id: number, by?: string, note?: string): Promise<{ escalation: EscalationRow; already: boolean } | null>;

  // ---------- Webhook queue ----------
  /** Enqueue; an ID that already exists is ignored. */
  pushWebhookItem(item: WebhookItemRow): Promise<void>;
  /**
   * The waiting items, oldest first, at most `limit`, without taking them (only
   * posts stored before 0.3.1 wait here; they go to the inbox first and are
   * removed after). With `names`, only the items of these hooks.
   */
  peekWebhookItems(names: readonly string[] | undefined, limit: number): Promise<WebhookItemRow[]>;
  /** Remove these items from the queue (once they are in the inbox). */
  removeWebhookItems(ids: readonly string[]): Promise<void>;
  countWebhookItems(): Promise<number>;

  // ---------- Overview ----------
  /** The counts; with `agents` (what a token limited to groups reaches) those of these agents, events and the webhook queue left out */
  stats(agents?: readonly string[]): Promise<StoreStats>;
}
