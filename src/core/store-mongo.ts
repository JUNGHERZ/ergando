// MongoDB behind the StateStore interface, the only store there is —
// official driver, no ODM. The field names are those of the API
// (snake_case); sequential numbers for escalations come from the `counters`
// collection.
//
// Runs and their events: every event is written together with the run's new
// state in one transaction, guarded by the writer's epoch and the status
// model. Event data goes in as JSON text (keys from a model never become field
// names); data larger than 256 KB goes to GridFS, the event keeps a reference.
// Runs and events written before 0.3.0 are brought into the current shape when
// the store opens.
//
// What the contract test (src/testing/store-contract.ts) demands applies here
// without compromise — above all: opening touches no current data, and the
// webhook drain returns each item exactly once, even with two simultaneous drains.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { GridFSBucket, MongoClient, MongoServerError, ObjectId, type AnyBulkWriteOperation, type ChangeStream, type ChangeStreamOptions, type ClientSession, type Collection, type Db, type Document, type Filter, type ResumeToken } from "mongodb";
import type { EventStatus } from "./types.js";
import {
  BudgetExhausted,
  IllegalTransition,
  LEASE_MS,
  LeaseLost,
  MessagesPending,
  NotSleeping,
  WaitChanged,
  SIGNAL_KEEP_HOURS,
  SIGNAL_WAKE_BATCH,
  SignalPending,
  RunCancelled,
  RunExists,
  NotWaiting,
  NotAsking,
  RunNotRetryable,
  RunTaken,
  SlotsFull,
  MAIN_THREAD,
  THREAD_RE,
  MAX_EVENT_DATA,
  MAX_KEPT_SIGNALS,
  OUTBOX_RETRY_MS,
  ROW_TYPES,
  ROW_LINE_KEEP,
  TERMINAL,
  cancelledEnd,
  compactRows,
  expandRows,
  rowsOf,
  runOfCustomId,
  type BatchWaitState,
  type ModelBatchedData,
  type ModelBatchResultData,
  type ActivityRow,
  type StoredRow,
  fromLegacyStatus,
  statesBefore,
  type Appended,
  APPROVAL_LINK_HOURS,
  type ApprovalLink,
  type ApprovalMailRow,
  type CancelRequest,
  type EffectBegin,
  type EffectRow,
  type EscalationMailRow,
  type NewEvent,
  type OutboxRow,
  type QuestionAnsweredData,
  type QuestionAskedData,
  type QuestionLink,
  type QuestionMailRow,
  type RunEventType,
  type RunMessageData,
  type WaitCheck,
  type WaitCursor,
  type WaitFiredData,
  type WaitExtendedData,
  type EscalationResolvedData,
  type WaitKind,
  type WaitRow,
  type WakeReason,
  type RunOutcome,
  type RunStatus,
  type StoredEvent,
  type ThreadRow,
} from "./run-log.js";
import type {
  AgentMetrics,
  BatchRow,
  ChangeSink,
  ChangeWatch,
  ClaimOptions,
  DeliveryAttempt,
  DeliveryRow,
  EscalationRow,
  EventHead,
  FlowCounts,
  NewRun,
  QueueSkip,
  RunFilter,
  RunRow,
  RunningScope,
  RunSort,
  RunsSummary,
  SummaryBuckets,
  StateStore,
  StoreStats,
  WebhookEvent,
  WebhookItemRow,
  WebhookRow,
} from "./store.js";
import type { Sealed } from "./secret-box.js";
import { uuidv7 } from "./ids.js";
import { TOOL_RE } from "../registry/names.js";
import type { NewSchedule, ScheduleCancelledData, ScheduleCreatedData, ScheduleEndReason, ScheduleRow, ScheduleState } from "./schedule.js";
import type { ScheduleFire, ScheduleFired } from "./store.js";
import type { SaveOrigin } from "../registry/store.js";
import { headOf, type IncomingItem } from "../triggers/types.js";
import { TENANT_FIELD, tenantOfDb } from "./tenant-db.js";
import { DEFAULT_TENANT } from "./tenant.js";
import type { RowLine } from "./row-lines.js";
import { ClockSkewed, DbClock } from "./db-clock.js";

interface ProcessedDoc {
  item_id: string;
  skill: string;
  status: EventStatus;
  updated_at: string;
}

/** A run as stored: the row plus who owns it and since which epoch; a run without a try has no field for it */
interface RunDoc extends Omit<RunRow, "attempt"> {
  attempt?: number;
  epoch: number;
  owner: string;
  /** How often a worker took the run over after another's ended */
  resumes?: number;
  /** Until when the worker holds the run: it renews this while it works, another takes over after it */
  lease_until?: string;
  /** The conversation keys of its item and of the items that joined it */
  thread_keys?: string[];
  /** Numbers the run's messages */
  message_seq?: number;
  /** Its threads by id: runs.get lists them; a turn of unknown cost marks its thread */
  threads?: Record<string, ThreadRow & { cost_unknown?: boolean }>;
}

/**
 * How the router gave an item to an agent: a run of its own or a join into an
 * open run, under item and agent. createRun and joinRun both write it in their
 * transactions, so two routers at once cannot give the same item both ways.
 */
interface RouteDoc {
  _id: string;
  kind: "run" | "join";
  run_id: string;
  at: string;
}

const routeId = (itemId: string, agent: string): string => `${itemId}|${agent}`;

/** A signal from outside: it woke runs at once, or waits up to a day for a run to sleep on its key */
interface SignalDoc {
  _id: string;
  agent: string;
  key: string;
  data?: string;
  by: string;
  at: string;
  /** A date, so the TTL index removes it */
  expires_at: Date;
  /** The runs it woke, or the run that took it later; absent while it is kept */
  taken_by?: string;
}

/** One document per agent and key: a signal and a run going to sleep on the key both write it, so they never pass each other */
interface SignalKeyDoc {
  _id: string;
  seq: number;
  /**
   * When it was last used, or the deadline of a run asleep on it if that is later: a key nobody needs for
   * SIGNAL_KEY_DAYS goes; it comes back with its next use
   */
  at?: Date;
}

/** How long a signal's key document stays without use; it only orders a signal and a sleep that meet */
const SIGNAL_KEY_DAYS = 30;

/** A subscription to changes of runs */
interface WebhookSubDoc {
  _id: string;
  url: string;
  events: WebhookEvent[];
  agents: string[];
  description: string;
  secret: Sealed;
  secret_prefix: string;
  created_at: string;
}

/** One message to a subscription: written in the transaction of the change it tells of */
interface DeliveryDoc {
  _id: string;
  webhook_id: string;
  event: DeliveryRow["event"];
  run_id: string | null;
  agent: string | null;
  /** The body as it goes out, every try the same */
  payload: string;
  state: DeliveryRow["state"];
  created_at: string;
  next_at: string;
  delivered_at?: string;
  attempts: DeliveryAttempt[];
  owner?: string;
  lease_until?: string;
  /** When it was delivered, given up or cancelled: a TTL index removes it DELIVERY_KEEP_DAYS later */
  done_at?: Date;
}

/** How long a finished delivery stays readable */
const DELIVERY_KEEP_DAYS = 30;

function toWebhookRow(d: WebhookSubDoc): WebhookRow {
  return { id: d._id, url: d.url, events: d.events, agents: d.agents, description: d.description, secret_prefix: d.secret_prefix, created_at: d.created_at };
}

/**
 * The newest delivery of each of these subscriptions (webhooks.list), as a pipeline over webhook_deliveries: along
 * the index { webhook_id, _id }, newest first by the uuidv7 id, so the database reads one delivery per subscription
 * instead of sorting all of them in memory, and two of the same instant always give the same one.
 */
export function newestDeliveries(webhookIds: readonly string[]): Document[] {
  return [
    { $match: { webhook_id: { $in: [...webhookIds] } } },
    { $sort: { webhook_id: 1, _id: -1 } },
    { $group: { _id: "$webhook_id", state: { $first: "$state" }, at: { $first: "$created_at" }, attempts: { $first: "$attempts" } } },
  ];
}

function toDeliveryRow(d: DeliveryDoc): DeliveryRow {
  return {
    id: d._id,
    webhook_id: d.webhook_id,
    event: d.event,
    run_id: d.run_id,
    agent: d.agent,
    state: d.state,
    created_at: d.created_at,
    next_at: d.next_at,
    delivered_at: d.delivered_at ?? null,
    attempts: d.attempts,
  };
}

/** What a webhook says of a run: its row, without the item and without anything internal */
function webhookRun(d: RunDoc): Record<string, unknown> {
  return {
    run_id: d.run_id,
    agent: d.agent,
    skill: d.skill,
    trigger: d.trigger ?? "",
    agent_version: d.agent_version ?? null,
    source: d.source,
    item_id: d.item_id,
    subject: d.subject,
    mode: d.mode,
    status: d.status,
    outcome: d.outcome ?? null,
    // What it waits for: with run.waiting_approval an approval (step "approval") or a question's answer (step "question")
    current: d.current ?? null,
    attempt: d.attempt ?? null,
    ts_start: d.ts_start,
    ts_end: d.ts_end ?? null,
    started_at: d.started_at ?? null,
    tool_calls: d.tool_calls ?? 0,
    tokens_in: d.tokens_in ?? 0,
    tokens_out: d.tokens_out ?? 0,
    cost_usd: d.cost_usd ?? null,
    provider: d.provider ?? "",
    model: d.model ?? "",
    detail: d.detail ?? "",
  };
}

/** A signal's document id: a hash, so a ":" in key or id cannot make two signals one */
function signalId(agent: string, key: string, id: string): string {
  return `sig:${createHash("sha256").update(JSON.stringify([agent, key, id])).digest("hex").slice(0, 40)}`;
}

/** A wait of a sleeping run, under run:call */
interface WaitDoc {
  _id: string;
  run_id: string;
  call_id: string;
  tool: string;
  kind: WaitKind;
  note?: string;
  created_at: string;
  due_at: string;
  deadline: string;
  state: "open" | "fired" | "cancelled";
  fired_at?: string;
  reason?: WakeReason;
  checks?: number;
  /** When a run's end closed it (cancelled) */
  ended_at?: string;
  /** A watcher: what it checks, how often, failed checks in a row, the value it saw last and first */
  check?: WaitCheck;
  every_ms?: number;
  failures?: number;
  last_seen?: string;
  baseline?: string;
  /** A wait for a signal (part 3): its key, and agent:key for the lookup */
  key?: string;
  event_key?: string;
  /**
   * The number of the key's document when the run went to sleep: a signal
   * wakes the waits numbered below its own, an order the database keeps,
   * where clocks of two processes may not.
   */
  key_seq?: number;
  /** A mail watcher: where its next check goes on */
  cursor?: WaitCursor;
  /**
   * A turn waiting for a batch: its request (JSON, gone once its result came or nothing waits for
   * it any more) and its size, the submission that took it and the batch it went into. `budget`: the tokens it
   * reserved on its agent's budget document of that day, gone once its answer is booked or the run ended
   */
  batch?: BatchWaitState & { params?: string; bytes?: number; submission?: string; budget?: { agent: string; day: string; tokens: number } };
}

function toWaitRow(d: WaitDoc): WaitRow {
  return {
    id: d._id,
    run_id: d.run_id,
    call_id: d.call_id,
    tool: d.tool,
    kind: d.kind,
    note: d.note ?? "",
    created_at: d.created_at,
    due_at: d.due_at,
    deadline: d.deadline,
    state: d.state,
    fired_at: d.fired_at ?? null,
    reason: d.reason ?? null,
    checks: d.checks ?? 0,
    ...(d.check ? { check: d.check } : {}),
    ...(d.every_ms !== undefined ? { every_ms: d.every_ms } : {}),
    ...(d.last_seen !== undefined ? { last_seen: d.last_seen } : {}),
    ...(d.failures !== undefined ? { failures: d.failures } : {}),
    ...(d.baseline !== undefined ? { baseline: d.baseline } : {}),
    ...(d.key !== undefined ? { key: d.key } : {}),
    ...(d.cursor !== undefined ? { cursor: d.cursor } : {}),
    ...(d.batch
      ? {
          batch: {
            provider: d.batch.provider,
            turn: d.batch.turn,
            state: d.batch.state,
            ...(d.batch.batch_id ? { batch_id: d.batch.batch_id } : {}),
            ...(d.batch.submitted_at ? { submitted_at: d.batch.submitted_at } : {}),
            ...(d.batch.budget ? { reserved: d.batch.budget.tokens } : {}),
          },
        }
      : {}),
  };
}

/** A batch of model requests as stored; see BatchRow */
type BatchDoc = Omit<BatchRow, "id"> & {
  _id: string;
  /** The waits of its requests */
  waits: string[];
};

function toBatchRow(d: BatchDoc): BatchRow {
  const { _id, waits: _waits, ...rest } = d;
  return { id: _id, ...rest };
}

/**
 * Who holds a submission: the collector that took it while it is submitting (no `by`), or the recovery
 * `by` while its claim holds. Only the holder decides what becomes of it.
 */
function heldBy(by: string | undefined): Filter<BatchDoc> {
  return by === undefined ? { state: "submitting" } : { state: "recovering", "claim.owner": by };
}

/** A message waiting for a run, or taken into its log */
interface RunMessageDoc {
  /** msg:<run>:<n> for one by hand; item:<item>:<agent> for an item, so it joins once per agent; sch:<schedule>:<occurrence> for an occurrence */
  _id: string;
  run_id: string;
  n: number;
  at: string;
  from: string;
  kind: "text" | "item" | "schedule";
  text: string;
  item_id?: string;
  agent?: string;
  /** An occurrence of a schedule the run made: the schedule and the occurrence */
  schedule_id?: string;
  occurrence?: string;
  /**
   * The run the occurrence would have started had the run been closed: it starts it, should the
   * run end other than plainly without reading the occurrence. The item as JSON; overlap_skip when the
   * trigger skips while another run of it is open.
   */
  start?: { item: string; skill: string; agent_version: number; overlap_skip?: true };
  /** When the run took it into its log; absent while it waits */
  taken_at?: string;
}

/** A self-made schedule as stored; `end_call` names the call that ended it, so a resumed run does not end it twice */
interface ScheduleDoc extends Omit<ScheduleRow, "id"> {
  _id: string;
  end_call?: string;
}

function toScheduleRow(doc: ScheduleDoc): ScheduleRow {
  const { _id, end_call: _call, ...rest } = doc;
  return { id: _id, ...rest };
}

/** An agent's budget of one day (UTC): runs reserved when taken, tokens booked after each answer */
interface BudgetDoc {
  _id: string;
  agent: string;
  day: string;
  runs: number;
  tokens: number;
  /** Tokens reserved by turns that went into a batch that day and whose answer is not booked yet */
  reserved?: number;
}

/** An effect as stored: the row with its key as _id; a lock given up is absent */
interface EffectDoc extends Omit<EffectRow, "key" | "lock"> {
  _id: string;
  lock?: string;
}

/** A mail of the outbox as stored */
type OutboxDoc = (Omit<EscalationMailRow, "id"> | Omit<ApprovalMailRow, "id"> | Omit<QuestionMailRow, "id">) & {
  _id: string;
  created_at: string;
  owner?: string;
  started_at?: string;
  ended_at?: string;
  detail?: string;
  /** Tries that failed before the message was handed over */
  attempts?: number;
  /** A mail put back after such a try waits until then (ISO-8601) */
  not_before?: string;
};

/** One link of an approval mail, under the hash of its token */
interface ApprovalLinkDoc extends Omit<ApprovalLink, "expires_at" | "used_at"> {
  _id: string;
  /** A date, so the TTL index removes the link a week after it ran out */
  expires_at: Date;
  used_at?: string;
  created_at: string;
}

/** A link's token is kept only as its hash: whoever reads the database cannot click it */
function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The link of a question's mail, the token only as its hash */
interface QuestionLinkDoc extends Omit<QuestionLink, "expires_at" | "used_at"> {
  _id: string;
  /** A date, so the TTL index removes the link a week after it ran out */
  expires_at: Date;
  used_at?: string;
  created_at: string;
}

function questionLinkOf(doc: QuestionLinkDoc): QuestionLink {
  return { run_id: doc.run_id, call_id: doc.call_id, context: doc.context, expires_at: doc.expires_at.toISOString(), used_at: doc.used_at ?? null };
}

function linkOf(doc: ApprovalLinkDoc): ApprovalLink {
  return { run_id: doc.run_id, call_id: doc.call_id, decision: doc.decision, context: doc.context, expires_at: doc.expires_at.toISOString(), used_at: doc.used_at ?? null };
}

interface EventDoc {
  run_id: string;
  seq: number;
  thread_id: string;
  epoch: number;
  type: RunEventType;
  ts: string;
  /** The data as JSON text: keys from a model (such as `$where` or `a.b`) never become field names */
  data: string | null;
  /** Data above MAX_EVENT_DATA: the GridFS file that holds it */
  blob?: ObjectId;
  /** Its rows for the view, kept beside it; absent for kinds without rows and events from 0.3.26 and older */
  rows?: StoredRow[];
}

/** An event row as written before 0.3.0 */
interface LegacyEventDoc {
  _id: ObjectId;
  id: number;
  ts: string;
  run_id: string;
  tool: string;
  status: EventStatus;
  detail: string;
  args: string | null;
}

interface WebhookDoc {
  _id: string;
  name: string;
  event: string;
  text: string;
  headers: string;
  ts: string;
}

interface CounterDoc {
  _id: string;
  seq: number;
}

/** What the store keeps about itself: the shape its data is in, and who is bringing it there */
interface MetaDoc {
  _id: string;
  version?: number;
  ts?: string;
  /** The migration's lease: which opening holds it, and until when (ms) */
  owner?: string;
  until?: number;
}

/** How long an opening holds the migration before another may take it over; renewed after every chunk */
const MIGRATION_LEASE_MS = 60_000;

/**
 * The shape of the data this version writes. 1: up to 0.2.x (runs with the old
 * statuses, numbered event rows); 2: the event log; 3: the tools a run called
 * on the run; 4: the rows of each event beside it and the tools of runs from
 * before 0.3.0; 5: the number, model turns and duration on every run. Opening a
 * database below it brings the data up once, each step only from the version it
 * notes, then notes the version, so later openings read nothing to find out.
 */
const SCHEMA_VERSION = 6;

/** Without `_id`, and of a run without its owner and epoch: the rows go through the API as they are. */
const WITHOUT_ID = { projection: { _id: 0 } } as const;
const RUN_ROW = { projection: { _id: 0, epoch: 0, owner: 0, resumes: 0, thread_keys: 0, message_seq: 0, threads: 0 } } as const;

/** Safety limit per look at the older webhook queue; anything waiting beyond it is picked up in the next pass. */
const MAX_DRAIN = 1_000;

const DEFAULT_DB = "ergando";

/** Who woke a run when an item of its conversation joined it: never the sender, which comes from outside */
const JOINED_ITEM = "ein Item desselben Vorgangs";

/** States of a run that has not ended */
const OPEN: RunStatus[] = ["queued", "running", "waiting_approval", "waiting"];

/** A run that ended so that a new try makes sense: failed, cancelled, or escalated to a human */
function retryable(row: RunRow): boolean {
  return row.status === "failed" || row.status === "cancelled" || (row.status === "succeeded" && row.outcome === "escalated");
}

/** An index or collection that is not there: nothing to drop */
function absent(err: unknown): boolean {
  return err instanceof MongoServerError && (err.code === 27 || err.codeName === "IndexNotFound" || err.code === 26 || err.codeName === "NamespaceNotFound");
}


function parseJson(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export interface MongoStoreOptions {
  /** Connection URI, e.g. mongodb://127.0.0.1:27017/ergando?replicaSet=rs0 (not with `shared`) */
  uri: string;
  /**
   * The installation's connection and the database the store works on, a tenant's view of it: the store
   * makes no connection of its own and leaves this one open when it closes. `whole` is the database seen whole, for
   * the limits over every tenant (a claim's place in ERGANDO_MAX_PARALLEL)
   */
  shared?: { client: MongoClient; db: Db; whole?: Db };
  /** Database; if omitted, the one from the URI, otherwise "ergando" */
  dbName?: string;
  /** How long an operation waits for a reachable server (default 10 s, not the driver's 30 s) */
  serverSelectionTimeoutMS?: number;
  /** Tests only (the crash matrix): called inside an event's transaction, before it commits */
  probe?: (point: "in_txn") => void;
  /** How long a worker holds a run without renewing its lease (default 60 s) */
  leaseMs?: number;
  /**
   * The database's clock, the installation's: leases, claims and the day of the budget go by it, so core
   * processes on hosts whose clocks differ agree; without it the store measures one of its own when it opens
   */
  clock?: DbClock;
  /**
   * The tenant the store works for: its caps of the day as they are now (runs counted at the first claim,
   * tokens as they are booked, under the day's `*` entry), and whether its storage is over its cap
   */
  tenant?: { limits(): { max_runs_per_day?: number; max_tokens_per_day?: number }; storageFull(): boolean };
}

/** The entry of a tenant's day in budget_days: no agent is called so */
const TENANT_DAY = "*";


/** URI for messages and logs: a password in it is masked. */
/**
 * The rows of an event for the view, as the store keeps them beside it. An
 * event whose data does not fit its kind shows none: it is written all the
 * same, and the export has its data.
 */
function rowsBeside(ev: Pick<StoredEvent, "seq" | "ts" | "thread_id" | "type" | "data">): StoredRow[] {
  try {
    return compactRows(rowsOf(ev));
  } catch {
    return [];
  }
}

export function redactMongoUri(uri: string): string {
  return uri.replace(/^(mongodb(?:\+srv)?:\/\/[^:/@]+):[^@]*@/, "$1:***@");
}

/** A run as the API shows it; a field an older version did not write reads as empty. */
function toRunRow(full: Omit<RunRow, "attempt"> & { attempt?: number | null; threads?: unknown }): RunRow {
  // A run's threads are listed by runs.get (threadsOf), not with every row of a list
  const { threads: _threads, ...doc } = full;
  const legacy = fromLegacyStatus(doc.status);
  return {
    ...doc,
    ...(legacy ? { status: legacy.status, outcome: legacy.outcome } : {}),
    trigger: doc.trigger ?? "",
    agent_version: doc.agent_version ?? null,
    attempt: doc.attempt ?? null,
    started_at: doc.started_at ?? null,
    outcome: legacy ? legacy.outcome : (doc.outcome ?? null),
    current: doc.current ?? null,
    seq: doc.seq ?? 0,
    rev: doc.rev ?? 0,
    provider: doc.provider ?? "",
    model: doc.model ?? "",
    cost_usd: doc.cost_usd ?? null,
    no: doc.no ?? null,
    turns: doc.turns ?? 0,
    duration_ms: doc.duration_ms ?? null,
  };
}

/** The field of a run each sort of runs.list goes by */
const RUN_SORT_FIELDS: Record<RunSort, "ts_start" | "cost_usd" | "duration_ms"> = { start: "ts_start", cost: "cost_usd", duration: "duration_ms" };

/**
 * The runs after one in the order of runs.list (keyset paging): by
 * the sort's field, then by run id. A cost or duration may be missing, and the
 * database sorts those lowest: last when descending, first when ascending.
 */
function runsAfter(field: string, dir: "asc" | "desc", v: string | number | null, id: string): Filter<RunDoc> {
  const beyond = dir === "desc" ? "$lt" : "$gt";
  if (v === null) {
    // Among the runs without a value; ascending, every run with one comes after them
    const rest: Filter<RunDoc> = { [field]: null, run_id: { [beyond]: id } } as Filter<RunDoc>;
    return dir === "desc" ? rest : ({ $or: [rest, { [field]: { $type: field === "ts_start" ? "string" : "number" } }] } as Filter<RunDoc>);
  }
  const ors: Filter<RunDoc>[] = [{ [field]: { [beyond]: v } } as Filter<RunDoc>, { [field]: v, run_id: { [beyond]: id } } as Filter<RunDoc>];
  // Descending, the runs without a value come at the end
  if (dir === "desc" && field !== "ts_start") ors.push({ [field]: null } as Filter<RunDoc>);
  return { $or: ors } as Filter<RunDoc>;
}

/** A new run as stored: queued, with its first event to come (seq 1) */
function newRunDoc(run: NewRun, ts: string): RunDoc {
  return {
    run_id: run.runId,
    ts_start: ts,
    ts_end: null,
    agent: run.agent ?? "",
    skill: run.skill,
    trigger: run.trigger ?? "",
    agent_version: run.agentVersion ?? null,
    source: run.source ?? "",
    item_id: run.itemId,
    subject: run.subject ?? "",
    mode: run.mode,
    status: "queued",
    outcome: null,
    current: null,
    // Absent, not null, without a try: the unique index counts only runs that have one
    ...(run.attempt !== undefined ? { attempt: run.attempt } : {}),
    ...(run.threadKeys && run.threadKeys.length > 0 ? { thread_keys: [...new Set(run.threadKeys)] } : {}),
    started_at: null,
    seq: 1,
    rev: 1,
    epoch: 0,
    owner: "",
    tool_calls: 0,
    tokens_in: 0,
    tokens_out: 0,
    provider: "",
    model: "",
    cost_usd: null,
    detail: "",
  };
}

function toEffectRow(doc: EffectDoc): EffectRow {
  const { _id, lock, ...rest } = doc;
  return { key: _id, lock: lock ?? null, ...rest };
}

/** The unique index on item, agent and try refused a run */
function duplicateTry(err: unknown): boolean {
  return err instanceof MongoServerError && err.code === 11000 && /item_id/.test(err.message);
}

/** A route for this item and agent was written by another router at the same time */
function duplicateRoute(err: unknown): boolean {
  return err instanceof MongoServerError && err.code === 11000 && /routes/.test(err.message);
}

export class MongoStateStore implements StateStore {
  private readonly client: MongoClient;
  private readonly db: Db;
  /** The tenant's caps; none without tenants */
  private readonly tenant: MongoStoreOptions["tenant"];
  /** The database seen whole, when the store works on a tenant's view of it */
  private readonly whole: Db | null = null;
  /** Whether the connection is the store's own (closed with it) or the installation's */
  private readonly ownsClient: boolean = true;
  private closed = false;
  private readonly probe: MongoStoreOptions["probe"];
  private readonly leaseMs: number;
  /** The database's clock: the times of leases and claims, and the day of the budget */
  readonly clock: DbClock;

  constructor(opts: MongoStoreOptions) {
    this.probe = opts.probe;
    this.leaseMs = opts.leaseMs ?? LEASE_MS;
    this.tenant = opts.tenant;
    if (opts.shared) {
      this.client = opts.shared.client;
      this.db = opts.shared.db;
      this.whole = opts.shared.whole ?? null;
      this.ownsClient = false;
      this.clock = opts.clock ?? new DbClock(this.client);
      return;
    }
    this.client = new MongoClient(opts.uri, {
      appName: "ergando",
      serverSelectionTimeoutMS: opts.serverSelectionTimeoutMS ?? 10_000,
    });
    // The driver sets "test" when the URI names no database.
    const fromUri = this.client.options.dbName;
    this.db = this.client.db(opts.dbName ?? (fromUri && fromUri !== "test" ? fromUri : DEFAULT_DB));
    this.clock = opts.clock ?? new DbClock(this.client);
  }

  /** The day of the budget (UTC), by the database's clock: every process counts a run or a token to the same day */
  private today(): string {
    return this.clock.iso().slice(0, 10);
  }

  /** Client and database for the registry, which shares this connection. */
  connection(): { client: MongoClient; db: Db } {
    return { client: this.client, db: this.db };
  }

  private get processed(): Collection<ProcessedDoc> {
    return this.db.collection<ProcessedDoc>("processed");
  }
  private get runs(): Collection<RunDoc> {
    return this.db.collection<RunDoc>("runs");
  }
  private get events(): Collection<EventDoc> {
    return this.db.collection<EventDoc>("events");
  }
  private get escalations(): Collection<EscalationRow> {
    return this.db.collection<EscalationRow>("escalations");
  }
  private get webhookItems(): Collection<WebhookDoc> {
    return this.db.collection<WebhookDoc>("webhook_items");
  }
  private get counters(): Collection<CounterDoc> {
    return this.db.collection<CounterDoc>("counters");
  }
  private get meta(): Collection<MetaDoc> {
    return this.db.collection<MetaDoc>("meta");
  }
  private get budgetDays(): Collection<BudgetDoc> {
    return this.db.collection<BudgetDoc>("budget_days");
  }
  private get effects(): Collection<EffectDoc> {
    return this.db.collection<EffectDoc>("effects");
  }
  private get outbox(): Collection<OutboxDoc> {
    return this.db.collection<OutboxDoc>("outbox");
  }
  private get routes(): Collection<RouteDoc> {
    return this.db.collection<RouteDoc>("routes");
  }
  private get signals(): Collection<SignalDoc> {
    return this.db.collection<SignalDoc>("signals");
  }
  private get signalKeys(): Collection<SignalKeyDoc> {
    return this.db.collection<SignalKeyDoc>("signal_keys");
  }
  private get waits(): Collection<WaitDoc> {
    return this.db.collection<WaitDoc>("waits");
  }
  private get runMessages(): Collection<RunMessageDoc> {
    return this.db.collection<RunMessageDoc>("run_messages");
  }
  private get approvalLinks(): Collection<ApprovalLinkDoc> {
    return this.db.collection<ApprovalLinkDoc>("approval_links");
  }
  private get questionLinks(): Collection<QuestionLinkDoc> {
    return this.db.collection<QuestionLinkDoc>("question_links");
  }
  private get webhookSubs(): Collection<WebhookSubDoc> {
    return this.db.collection<WebhookSubDoc>("webhooks");
  }
  private get deliveries(): Collection<DeliveryDoc> {
    return this.db.collection<DeliveryDoc>("webhook_deliveries");
  }
  private get blobs(): GridFSBucket {
    return new GridFSBucket(this.db, { bucketName: "event_data" });
  }
  private get schedules(): Collection<ScheduleDoc> {
    return this.db.collection<ScheduleDoc>("schedules");
  }
  private get batches(): Collection<BatchDoc> {
    return this.db.collection<BatchDoc>("batches");
  }
  /** One document per limited scope: every claim of the scope writes it, so claims of one scope go one by one */
  private get runSlots(): Collection<{ _id: string; claims?: number; at?: Date }> {
    return this.db.collection<{ _id: string; claims?: number; at?: Date }>("run_slots");
  }

  async init(): Promise<void> {
    await this.client.connect();
    // The database's clock: measured before the first lease; the installation's is measured already. One
    // that cannot be measured leaves the host's clock until the next try
    await this.clock.measure().catch(() => null);
    const migrating = await this.migrateLegacy();
    // One call per collection: several createIndex calls in parallel on the same,
    // not-yet-existing collection can get in each other's way while it is created.
    await Promise.all([
      this.processed.createIndexes([{ key: { item_id: 1, skill: 1 }, unique: true }, { key: { status: 1 } }]),
      // The list's order (start, then run id) also behind a filter: a page reads only its rows
      this.runs.createIndexes([
        { key: { run_id: 1 }, unique: true },
        { key: { ts_start: -1, run_id: -1 } },
        { key: { status: 1, ts_start: 1, run_id: 1 } },
        { key: { agent: 1, ts_start: 1, run_id: 1 } },
        // runs.list by cost and by duration
        { key: { cost_usd: -1, run_id: -1 } },
        { key: { duration_ms: -1, run_id: -1 } },
        // One run per item, agent and try; runs made outside the router have no try
        { key: { item_id: 1, agent: 1, attempt: 1 }, unique: true, partialFilterExpression: { attempt: { $exists: true } } },
        { key: { agent: 1, started_at: 1 } },
        // An agent's runs per version (versions and the trash count them)
        { key: { agent: 1, agent_version: 1 } },
        // The queue per agent and trigger, read from the index alone
        { key: { status: 1, agent: 1, trigger: 1 } },
        // Runs whose worker stopped renewing its lease
        { key: { status: 1, lease_until: 1 } },
        // The open run of a conversation
        { key: { thread_keys: 1, agent: 1 }, partialFilterExpression: { thread_keys: { $exists: true } } },
        // The runs that called a tool, newest first
        { key: { tools: 1, ts_start: -1 }, partialFilterExpression: { tools: { $exists: true } } },
        // The runs a self-made schedule started, newest first
        { key: { schedule_id: 1, ts_start: -1 }, partialFilterExpression: { schedule_id: { $exists: true } } },
      ]),
      // Self-made schedules: those due, an agent's newest first, and one per tool call that made it
      this.schedules.createIndexes([
        { key: { state: 1, next_at: 1 } },
        { key: { agent: 1, state: 1, _id: -1 } },
        { key: { run_id: 1, call_id: 1 }, unique: true },
      ]),
      this.runMessages.createIndexes([{ key: { run_id: 1, n: 1 } }]),
      // Due waits for the scheduler, a run's waits, and the open waits on a signal's key
      this.waits.createIndexes([
        { key: { state: 1, due_at: 1 } },
        { key: { state: 1, kind: 1, deadline: 1 } },
        { key: { run_id: 1, created_at: 1 } },
        { key: { event_key: 1, state: 1 }, partialFilterExpression: { event_key: { $exists: true } } },
        // Requests waiting for a batch per provider, the oldest first, and those of a submission
        { key: { "batch.state": 1, "batch.provider": 1, created_at: 1 }, partialFilterExpression: { kind: "batch" } },
        { key: { "batch.submission": 1 }, partialFilterExpression: { kind: "batch" } },
      ]),
      // Batches the poller looks at, submissions still being created, and a provider's id
      this.batches.createIndexes([
        { key: { state: 1, next_poll_at: 1 } },
        { key: { state: 1, started_at: 1 } },
        { key: { batch_id: 1 }, partialFilterExpression: { batch_id: { $type: "string" } } },
      ]),
      // A kept signal goes a day after it came (TTL); the kept ones of an agent's key, oldest first
      this.signals.createIndexes([{ key: { expires_at: 1 }, expireAfterSeconds: 0 }, { key: { agent: 1, key: 1, at: 1 } }]),
      this.signalKeys.createIndexes([{ key: { seq: 1 } }, { key: { at: 1 }, expireAfterSeconds: SIGNAL_KEY_DAYS * 86_400 }]),
      // One thread's events in order (the stream, runs.events and runs.export with a thread) without reading the
      // other threads'
      this.events.createIndexes([{ key: { run_id: 1, seq: 1 }, unique: true }, { key: { ts: -1 } }, { key: { run_id: 1, thread_id: 1, seq: 1 } }]),
      this.escalations.createIndexes([{ key: { id: 1 }, unique: true }, { key: { resolved: 1, id: -1 } }]),
      this.webhookItems.createIndexes([{ key: { ts: 1, _id: 1 } }]),
      // An at-most-once effect's lock is unique across runs and agents
      // and the ones still under way, which a run that ended left open, are found without reading the rest
      this.effects.createIndexes([
        { key: { lock: 1 }, unique: true, partialFilterExpression: { lock: { $type: "string" } } },
        { key: { run_id: 1 } },
        { key: { started_at: 1 }, partialFilterExpression: { state: "started" } },
      ]),
      this.outbox.createIndexes([{ key: { state: 1, created_at: 1 } }]),
      // Deliveries due, those of a subscription newest first, and finished ones go a month later
      this.deliveries.createIndexes([
        { key: { state: 1, next_at: 1 } },
        { key: { webhook_id: 1, _id: -1 } },
        { key: { done_at: 1 }, expireAfterSeconds: DELIVERY_KEEP_DAYS * 86_400 },
        // A memory redaction rewrites the deliveries of the runs it scrubs
        { key: { run_id: 1 }, partialFilterExpression: { run_id: { $type: "string" } } },
      ]),
      // A scope's document only orders the claims: one no claim wrote for a day goes, the next claim makes it anew
      this.runSlots.createIndexes([{ key: { at: 1 }, expireAfterSeconds: 86_400 }]),
      // A link of an approval mail goes a week after it ran out: until then its page says why it no longer works
      this.approvalLinks.createIndexes([{ key: { expires_at: 1 }, expireAfterSeconds: 7 * 86_400 }, { key: { run_id: 1 } }]),
      // The link of a question's mail, the same way
      this.questionLinks.createIndexes([{ key: { expires_at: 1 }, expireAfterSeconds: 7 * 86_400 }, { key: { run_id: 1 } }]),
    ]);
    // Indexes the ones above replace (up to 0.2.34); an index is no data
    await this.dropIndexes(this.runs, ["ts_start_-1", "status_1_ts_start_1", "agent_1_ts_start_1"]);
    if (migrating) {
      // Noted only once the unique indexes stand on the converted data: a failure before leaves it to the next opening
      await this.meta.updateOne({ _id: "schema" }, { $set: { version: SCHEMA_VERSION, ts: new Date().toISOString() } }, { upsert: true });
      await this.meta.deleteOne({ _id: "migration", owner: migrating });
    }
  }

  /** The lease on the migration for this opening: free, run out, or its own already */
  private async takeMigration(owner: string): Promise<boolean> {
    const now = this.clock.now();
    try {
      const doc = await this.meta.findOneAndUpdate(
        { _id: "migration", $or: [{ until: { $lt: now } }, { owner }] },
        { $set: { owner, until: now + MIGRATION_LEASE_MS } },
        { upsert: true, returnDocument: "after" },
      );
      return doc?.owner === owner;
    } catch (err) {
      // Another opening holds it: the upsert found the document taken
      if (err instanceof MongoServerError && err.code === 11000) return false;
      throw err;
    }
  }

  /** Keeps the lease while the migration works; one that was lost stops it, so two openings never number at once */
  private async renewMigration(): Promise<void> {
    const owner = this.migrationOwner;
    if (!owner) return;
    const res = await this.meta.updateOne({ _id: "migration", owner }, { $set: { until: this.clock.now() + MIGRATION_LEASE_MS } });
    if (res.matchedCount !== 1) throw new Error("Die Umstellung der Altdaten hat eine andere Öffnung übernommen; diese bricht ab");
  }

  private async dropIndexes(col: { dropIndex(name: string): Promise<unknown> }, names: readonly string[]): Promise<void> {
    for (const name of names) {
      try {
        await col.dropIndex(name);
      } catch (err) {
        if (!absent(err)) throw err;
      }
    }
  }

  /**
   * Runs and events an older version wrote, in the current shape:
   * the old statuses as status and outcome, the old event rows numbered per
   * run as events of type `legacy`. Runs once per database (the marker in
   * `meta` says it is done); idempotent, and it carries on where an opening cut
   * off halfway stopped. It touches nothing written in the current shape.
   */
  private async migrateLegacy(): Promise<string | null> {
    const done = async (): Promise<boolean> => ((await this.meta.findOne({ _id: "schema" }))?.version ?? 0) >= SCHEMA_VERSION;
    if (await done()) return null;
    // One opening at a time (the daemon and a CLI command at once): the other waits until it is done
    const owner = randomUUID();
    while (!(await this.takeMigration(owner))) {
      await new Promise((r) => setTimeout(r, 250));
      if (await done()) return null;
    }
    this.migrationOwner = owner;
    try {
      await this.migrateSteps();
    } catch (err) {
      await this.meta.deleteOne({ _id: "migration", owner }).catch(() => undefined);
      throw err;
    } finally {
      this.migrationOwner = null;
    }
    return owner;
  }

  private migrationOwner: string | null = null;

  private async migrateSteps(): Promise<void> {
    // Each step only for a database below it: one at 3 does not read every run and event again for 2
    const from = (await this.meta.findOne({ _id: "schema" }))?.version ?? 0;
    if (from < 2) {
      // Up to 0.2.x a unique number across all events, which new events do not have:
      // it goes before anything writes one, also from a database that never had an event
      await this.dropIndexes(this.events, ["id_1"]);
      for (const old of ["ok", "skipped", "escalated", "error", "interrupted"]) {
        const now = fromLegacyStatus(old);
        if (now) await this.runs.updateMany({ status: old as RunStatus }, { $set: { status: now.status, outcome: now.outcome } });
      }
      await this.runs.updateMany({ rev: { $exists: false } }, { $set: { rev: 0, epoch: 0, owner: "", current: null } });
      // Before 0.3.1 a run started when it was made
      await this.runs.updateMany({ started_at: { $exists: false }, status: { $ne: "queued" } }, [{ $set: { started_at: "$ts_start" } }]);
      await this.runs.updateMany({ outcome: { $exists: false } }, { $set: { outcome: null } });
      await this.numberLegacyEvents();
      await this.countLegacyRuns();
    }
    // 3: the tools a run called, on the run, for runs written before
    if (from < 3) await this.noteRunTools("tool.call");
    if (from < 4) {
      // 4: the tools of runs from before 0.3.0 too, whose calls are rows of type legacy
      await this.noteRunTools("legacy");
      // and the rows of each event beside it, so reading activity never loads an older event's data
      await this.noteEventRows();
    }
    if (from < 5) {
      // 5: the number, model turns and duration of runs made before them
      await this.numberRuns();
      await this.countTurns();
      await this.noteDurations();
    }
    if (from < 6) {
      // 6: each escalation knows its run, agent and number, and the run its escalation
      await this.linkEscalations();
    }
    // The old index per run served the lookups above; new events would collide on it too
    if (from < 2) await this.dropIndexes(this.events, ["run_id_1_id_1"]);
  }

  /**
   * Escalations made before 0.3.32 get their run, agent and number, and the
   * run its escalation: from the run.escalation events of escalated runs, read
   * per run through its index. One from before 0.3.0 has no run.
   */
  private async linkEscalations(): Promise<void> {
    let after: string | undefined;
    for (;;) {
      await this.renewMigration();
      const runs = await this.runs
        .find({ outcome: "escalated", ...(after ? { run_id: { $gt: after } } : {}) }, { projection: { run_id: 1, agent: 1, no: 1 } })
        .sort({ run_id: 1 })
        .limit(500)
        .toArray();
      if (runs.length === 0) return;
      for (const run of runs) {
        const evs = await this.events.find({ run_id: run.run_id, type: "run.escalation" }, { projection: { data: 1 } }).toArray();
        for (const ev of evs) {
          const id = (parseJson(ev.data as unknown as string) as { escalation_id?: unknown } | null)?.escalation_id;
          if (typeof id !== "number") continue;
          const esc = await this.escalations.findOneAndUpdate(
            { id, run_id: { $exists: false } },
            { $set: { run_id: run.run_id, agent: run.agent ?? "", run_no: run.no ?? null } },
            { returnDocument: "after" },
          );
          const linked = esc ?? (await this.escalations.findOne({ id }));
          if (linked) await this.runs.updateOne({ run_id: run.run_id }, { $set: { escalation_id: id, ...(linked.resolved === 1 ? { escalation_resolved: true } : {}) } });
        }
      }
      after = runs[runs.length - 1]?.run_id;
    }
  }

  /** Runs made before numbers get theirs in the order of their start, after the highest given so far; new runs go on from there */
  private async numberRuns(): Promise<void> {
    const highest = (await this.runs.find({ no: { $exists: true, $ne: null } }, { projection: { no: 1 } }).sort({ no: -1 }).limit(1).toArray())[0]?.no ?? 0;
    let next = Math.max(highest ?? 0, (await this.counters.findOne({ _id: "runs" }))?.seq ?? 0);
    let batch: AnyBulkWriteOperation<RunDoc>[] = [];
    const flush = async (): Promise<void> => {
      if (batch.length === 0) return;
      await this.renewMigration();
      await this.runs.bulkWrite(batch, { ordered: false });
      batch = [];
    };
    for await (const doc of this.runs.find({ no: { $exists: false } }, { projection: { run_id: 1 } }).sort({ ts_start: 1, run_id: 1 })) {
      next += 1;
      batch.push({ updateOne: { filter: { run_id: doc.run_id, no: { $exists: false } }, update: { $set: { no: next } } } });
      if (batch.length >= 500) await flush();
    }
    await flush();
    await this.counters.updateOne({ _id: "runs" }, { $max: { seq: next } }, { upsert: true });
  }

  /** The model turns of runs made before they were counted: their model answers */
  /**
   * The model turns of runs made before they were counted: page by
   * page of runs, each page's model answers counted through the index on
   * run_id, the migration's lease renewed between pages (one scan of all
   * events can take longer than the lease on a large database, and a second
   * opener would then take the migration over)
   */
  private async countTurns(): Promise<void> {
    let after: string | undefined;
    for (;;) {
      await this.renewMigration();
      const page = await this.runs
        .find({ turns: { $exists: false }, ...(after ? { run_id: { $gt: after } } : {}) }, { projection: { run_id: 1 } })
        .sort({ run_id: 1 })
        .limit(500)
        .toArray();
      if (page.length === 0) return;
      const ids = page.map((r) => r.run_id);
      const counts = await this.events
        .aggregate<{ _id: string; n: number }>([{ $match: { run_id: { $in: ids }, type: "model.response" } }, { $group: { _id: "$run_id", n: { $sum: 1 } } }])
        .toArray();
      const byRun = new Map(counts.map((c) => [c._id, c.n]));
      // A run without a model answer has no turns: 0 too, so the next opening does not look at it again
      await this.runs.bulkWrite(
        ids.map((id) => ({ updateOne: { filter: { run_id: id, turns: { $exists: false } }, update: { $set: { turns: byRun.get(id) ?? 0 } } } })),
        { ordered: false },
      );
      after = ids[ids.length - 1];
    }
  }

  /** The duration of runs that ended before it was noted */
  private async noteDurations(): Promise<void> {
    await this.renewMigration();
    const date = (field: string) => ({ $dateFromString: { dateString: field, onError: null, onNull: null } });
    await this.runs.updateMany({ ts_end: { $type: "string" }, duration_ms: { $exists: false } }, [{ $set: { duration_ms: { $subtract: [date("$ts_end"), date("$ts_start")] } } }]);
  }

  /**
   * The tools each run called, on the run: runs.list filters by
   * them. New runs note them as they go; this pass reads the calls of older
   * runs from their log, page by page, once: the calls (`tool.call`, their
   * name) or the rows from before 0.3.0 (`legacy`, their tool).
   */
  private async noteRunTools(type: "tool.call" | "legacy"): Promise<void> {
    let after: ObjectId | undefined;
    for (;;) {
      await this.renewMigration();
      const docs = await this.db
        .collection<EventDoc & { _id: ObjectId }>("events")
        .find({ type, ...(after ? { _id: { $gt: after } } : {}) }, { projection: { _id: 1, run_id: 1, seq: 1, type: 1, data: 1, blob: 1 } })
        .sort({ _id: 1 })
        .limit(1_000)
        .toArray();
      if (docs.length === 0) return;
      const byRun = new Map<string, Set<string>>();
      for (const d of docs) {
        // A call whose data lies in a file is read from there; one that cannot be read is left out
        let data: unknown = parseJson(d.data);
        if (data === null && d.blob) data = await this.toStored(d).then((ev) => ev.data, () => null);
        const parsed = data as { name?: unknown; tool?: unknown } | null;
        const name = type === "tool.call" ? parsed?.name : parsed?.tool;
        // A row from before 0.3.0 may name something other than a tool (the run itself, the model)
        if (typeof name !== "string" || !TOOL_RE.test(name)) continue;
        const set = byRun.get(d.run_id) ?? new Set<string>();
        set.add(name);
        byRun.set(d.run_id, set);
      }
      if (byRun.size > 0) {
        await this.runs.bulkWrite([...byRun].map(([run_id, names]) => ({ updateOne: { filter: { run_id }, update: { $addToSet: { tools: { $each: [...names] } } } } })));
      }
      after = docs[docs.length - 1]!._id;
    }
  }

  /**
   * The rows of each older event of a kind with rows, kept beside it as new
   * events have them: reading a run's activity then never loads an event's
   * data. Page by page in the order written, once.
   */
  private async noteEventRows(): Promise<void> {
    let after: ObjectId | undefined;
    for (;;) {
      await this.renewMigration();
      const docs = await this.db
        .collection<EventDoc & { _id: ObjectId }>("events")
        .find({ type: { $in: [...ROW_TYPES] }, rows: { $exists: false }, ...(after ? { _id: { $gt: after } } : {}) })
        .sort({ _id: 1 })
        .limit(200)
        .toArray();
      if (docs.length === 0) return;
      const writes: AnyBulkWriteOperation<EventDoc>[] = [];
      for (const d of docs) {
        // An event whose data cannot be read (a file of it gone) shows no row; it does not stop the opening
        let rows: StoredRow[] = [];
        try {
          rows = rowsBeside(await this.toStored(d));
        } catch (err) {
          console.error(`[migration] Event ${d.run_id}#${d.seq}: Daten nicht lesbar (${err instanceof Error ? err.message : String(err)}); keine Zeile`);
        }
        writes.push({ updateOne: { filter: { _id: d._id } as Filter<EventDoc>, update: { $set: { rows } } } });
      }
      await this.events.bulkWrite(writes, { ordered: false });
      after = docs[docs.length - 1]!._id;
    }
  }

  /**
   * The event rows from before 0.3.0, numbered per run after the highest number
   * the run has already, in the order they were written (_id). An opening cut
   * off halfway left a prefix numbered (the writes go in order), so the next
   * one carries on without a gap or a double; two openings at once give the
   * same numbers. Run by run in chunks, every lookup by run behind an index.
   */
  private async numberLegacyEvents(): Promise<void> {
    const legacy = this.db.collection<LegacyEventDoc>("events");
    const unnumbered = { seq: { $exists: false } } as Filter<LegacyEventDoc>;
    const work = async (ids: string[]): Promise<void> => {
      await this.renewMigration();
      const highest = new Map<string, number>();
      const maxima = legacy.aggregate<{ _id: string; max: number }>([
        { $match: { run_id: { $in: ids }, seq: { $exists: true } } },
        { $group: { _id: "$run_id", max: { $max: "$seq" } } },
      ]);
      for await (const row of maxima) highest.set(row._id, row.max);
      let batch: AnyBulkWriteOperation<LegacyEventDoc>[] = [];
      const cursor = legacy.find({ run_id: { $in: ids }, ...unnumbered } as Filter<LegacyEventDoc>).sort({ run_id: 1, _id: 1 });
      for await (const doc of cursor) {
        const seq = (highest.get(doc.run_id) ?? 0) + 1;
        highest.set(doc.run_id, seq);
        batch.push({
          updateOne: {
            filter: { _id: doc._id, ...unnumbered } as Filter<LegacyEventDoc>,
            update: {
              $set: {
                seq,
                thread_id: MAIN_THREAD,
                epoch: 0,
                type: "legacy",
                data: JSON.stringify({ tool: doc.tool, status: doc.status, detail: doc.detail, args: parseJson(doc.args) }),
              },
              $unset: { id: "", skill: "", message_id: "", tool: "", status: "", detail: "", args: "" },
            } as never,
          },
        });
        if (batch.length >= 500) {
          await legacy.bulkWrite(batch, { ordered: true });
          batch = [];
        }
      }
      if (batch.length > 0) await legacy.bulkWrite(batch, { ordered: true });
    };
    let chunk: string[] = [];
    for await (const { _id } of legacy.aggregate<{ _id: string }>([{ $match: unnumbered }, { $group: { _id: "$run_id" } }], { allowDiskUse: true })) {
      chunk.push(_id);
      if (chunk.length >= 200) {
        await work(chunk);
        chunk = [];
      }
    }
    if (chunk.length > 0) await work(chunk);
  }

  /** Runs from before 0.3.0 count their events: the number of their last one, chunk by chunk. */
  private async countLegacyRuns(): Promise<void> {
    const work = async (ids: string[]): Promise<void> => {
      await this.renewMigration();
      const last = new Map<string, number>();
      for await (const row of this.events.aggregate<{ _id: string; seq: number }>([
        { $match: { run_id: { $in: ids } } },
        { $group: { _id: "$run_id", seq: { $max: "$seq" } } },
      ])) {
        last.set(row._id, row.seq);
      }
      await this.runs.bulkWrite(
        ids.map((run_id) => ({ updateOne: { filter: { run_id, seq: { $exists: false } }, update: { $set: { seq: last.get(run_id) ?? 0 } } } })),
        { ordered: false },
      );
    };
    let chunk: string[] = [];
    for await (const { run_id } of this.runs.find({ seq: { $exists: false } }, { projection: { run_id: 1 } })) {
      chunk.push(run_id);
      if (chunk.length >= 500) {
        await work(chunk);
        chunk = [];
      }
    }
    if (chunk.length > 0) await work(chunk);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsClient) await this.client.close();
  }

  /** Next sequential number of a counter (atomic; creates the counter on first use), inside a transaction if given. */
  private async nextSeq(name: string, session?: ClientSession): Promise<number> {
    const doc = await this.counters.findOneAndUpdate(
      { _id: name },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: "after", ...(session ? { session } : {}) },
    );
    if (!doc) throw new Error(`Zähler "${name}" ließ sich nicht fortschreiben`);
    return doc.seq;
  }

  /** One transaction; the driver repeats it on transient errors. */
  private async tx<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
    const session = this.client.startSession();
    try {
      return await session.withTransaction(fn, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
    } finally {
      await session.endSession();
    }
  }

  // ---------- Idempotency ----------

  async isProcessed(itemId: string, skill: string): Promise<boolean> {
    const doc = await this.processed.findOne({ item_id: itemId, skill }, { projection: { _id: 1 } });
    return doc !== null;
  }

  async markProcessed(itemId: string, skill: string, status: EventStatus): Promise<void> {
    await this.processed.updateOne(
      { item_id: itemId, skill },
      { $set: { status, updated_at: new Date().toISOString() } },
      { upsert: true },
    );
  }

  // ---------- Runs and their events ----------

  async createRun(run: NewRun): Promise<void> {
    const ts = new Date().toISOString();
    const doc = newRunDoc(run, ts);
    try {
      await this.tx(async (session) => {
        // An item that joined an open run of its conversation has been routed for the agent
        if (run.attempt !== undefined && run.agent && (await this.runMessages.findOne({ _id: `item:${run.itemId}:${run.agent}` }, { session, projection: { _id: 1 } }))) {
          throw new RunExists(run.itemId, run.agent, run.attempt);
        }
        // The router's first try notes the route: a join of the same item at the same time then conflicts with it
        if (run.attempt === 1 && run.agent) await this.routes.insertOne({ _id: routeId(run.itemId, run.agent), kind: "run", run_id: run.runId, at: ts }, { session });
        // Its number with the run: a run that is not made takes none, so the numbers have no gaps
        doc.no = await this.nextSeq("runs", session);
        await this.runs.insertOne(doc, { session });
        await this.events.insertOne(
          { run_id: run.runId, seq: 1, thread_id: MAIN_THREAD, epoch: 0, type: "run.status", ts, data: JSON.stringify({ from: null, to: "queued" }) },
          { session },
        );
      });
    } catch (err) {
      // The unique index on item, agent and try, or the route: this item has been routed for the agent already
      if (run.attempt !== undefined && (duplicateTry(err) || duplicateRoute(err))) throw new RunExists(run.itemId, run.agent ?? "", run.attempt);
      throw err;
    }
  }

  async retryRun(runId: string, newRunId: string): Promise<RunRow> {
    const ts = new Date().toISOString();
    let attempt = 0;
    let old: RunDoc | null = null;
    try {
      return await this.tx(async (session) => {
        old = await this.runs.findOne({ run_id: runId }, { session });
        if (!old) throw new Error(`Lauf ${runId} gibt es nicht`);
        const row = toRunRow(old);
        if (!retryable(row)) throw new RunNotRetryable(runId, row.status, row.outcome);
        attempt = (old.attempt ?? 1) + 1;
        // Only the latest try is tried again
        if (await this.runs.findOne({ item_id: old.item_id, agent: old.agent, attempt: { $gte: attempt } }, { session, projection: { _id: 1 } })) {
          throw new RunExists(old.item_id, old.agent, attempt);
        }
        const doc = newRunDoc(
          {
            runId: newRunId,
            skill: old.skill,
            agent: old.agent,
            trigger: old.trigger,
            ...(old.agent_version !== null ? { agentVersion: old.agent_version } : {}),
            source: old.source,
            itemId: old.item_id,
            subject: old.subject,
            mode: old.mode,
            attempt,
            ...(old.thread_keys ? { threadKeys: old.thread_keys } : {}),
          },
          ts,
        );
        doc.no = await this.nextSeq("runs", session);
        await this.runs.insertOne(doc, { session });
        await this.events.insertOne(
          { run_id: newRunId, seq: 1, thread_id: MAIN_THREAD, epoch: 0, type: "run.status", ts, data: JSON.stringify({ from: null, to: "queued", retry_of: runId }) },
          { session },
        );
        // The failed try's mark would make the new one skip the item
        await this.processed.deleteOne({ item_id: old.item_id, skill: old.agent, status: { $in: ["error", "escalated"] } }, { session });
        return toRunRow(doc);
      });
    } catch (err) {
      const o = old as RunDoc | null;
      if (o && duplicateTry(err)) throw new RunExists(o.item_id, o.agent, attempt);
      throw err;
    }
  }

  async claimRun(runId: string, owner: string, opts: ClaimOptions = {}): Promise<{ epoch: number; resumes: number }> {
    return this.tx((session) => this.claimIn(session, runId, owner, opts));
  }

  async requestCancel(runId: string, req: { by: string; reason?: string }): Promise<{ status: RunStatus; outcome: RunOutcome | null; now: boolean } | null> {
    const request: CancelRequest = { at: new Date().toISOString(), by: req.by, ...(req.reason ? { reason: req.reason } : {}) };
    // The end in German for the log and the export, and as a line in the reader's language (since 0.11.9)
    const { detail, line } = cancelledEnd(request);
    // A worker may take the run at this very moment: then the look is repeated, now at a running run
    for (let look = 0; look < 10; look++) {
      const run = await this.runs.findOne({ run_id: runId }, { projection: { status: 1, outcome: 1, epoch: 1, cancel_requested: 1 } });
      if (!run) return null;
      const legacy = fromLegacyStatus(run.status);
      const status = legacy?.status ?? run.status;
      const outcome = legacy ? legacy.outcome : (run.outcome ?? null);
      if (status === "queued" || status === "waiting_approval" || status === "waiting") {
        try {
          // Nobody works it: it ends here, with the epoch it has, so a claim at the same time loses
          await this.appendEvent(runId, run.epoch, {
            type: "run.status",
            data: { cancelled_by: req.by, ...(req.reason ? { reason: req.reason } : {}) },
            status: "cancelled",
            outcome: null,
            summary: { detail, detail_line: line, cancel_requested: request },
          });
          return { status: "cancelled", outcome: null, now: true };
        } catch (err) {
          if (err instanceof LeaseLost || err instanceof IllegalTransition) continue;
          throw err;
        }
      }
      if (status === "running") {
        // Its worker stops between two steps; the first request counts
        if (run.cancel_requested) return { status, outcome: null, now: false };
        const marked = await this.runs.updateOne({ run_id: runId, status: "running", cancel_requested: { $exists: false } }, { $set: { cancel_requested: request } });
        if (marked.matchedCount === 1) return { status, outcome: null, now: false };
        continue;
      }
      return { status, outcome, now: false };
    }
    throw new Error(`Lauf ${runId} ändert sich gerade zu oft; bitte noch einmal versuchen`);
  }

  async decideApproval(
    runId: string,
    d: { decision: "approved" | "denied"; by: string; note?: string; input?: string; channel: string; callId?: string },
  ): Promise<{ tool: string; callId: string } | null> {
    for (let look = 0; look < 10; look++) {
      const run = await this.runs.findOne({ run_id: runId }, { projection: { status: 1, epoch: 1, current: 1 } });
      if (!run) return null;
      const call = run.current?.call;
      const tool = run.current?.tool;
      // A run waiting on a question waits for an answer, not for an approval
      if (run.status !== "waiting_approval" || run.current?.step === "question" || !call || !tool || (d.callId !== undefined && d.callId !== call)) {
        throw new NotWaiting(runId, run.status);
      }
      try {
        // Back into the queue with the decision: the next worker goes on from here
        await this.appendEvent(runId, run.epoch, {
          type: "approval.decided",
          data: {
            call_id: call,
            tool,
            decision: d.decision,
            by: d.by,
            ...(d.note ? { note: d.note } : {}),
            ...(d.input ? { input: d.input } : {}),
            channel: d.channel,
            at: new Date().toISOString(),
          },
          status: "queued",
          current: null,
        });
        return { tool, callId: call };
      } catch (err) {
        if (err instanceof LeaseLost || err instanceof IllegalTransition) continue;
        throw err;
      }
    }
    throw new Error(`Lauf ${runId} ändert sich gerade zu oft; bitte noch einmal versuchen`);
  }

  async answerQuestion(
    runId: string,
    a: { reason: "answered" | "deadline"; answer?: string; choice?: string; by?: string; channel?: string; callId?: string; at?: string },
  ): Promise<{ callId: string } | null> {
    for (let look = 0; look < 10; look++) {
      const run = await this.runs.findOne({ run_id: runId }, { projection: { status: 1, epoch: 1, current: 1 } });
      if (!run) return null;
      const call = run.current?.call;
      if (run.status !== "waiting_approval" || run.current?.step !== "question" || !call || (a.callId !== undefined && a.callId !== call)) throw new NotAsking(runId, run.status);
      const data: QuestionAnsweredData = {
        call_id: call,
        reason: a.reason,
        ...(a.choice ? { choice: a.choice } : {}),
        ...(a.answer ? { answer: a.answer } : {}),
        ...(a.by ? { by: a.by } : {}),
        ...(a.channel ? { channel: a.channel } : {}),
        at: a.at ?? new Date().toISOString(),
      };
      try {
        // Back into the queue with the answer: the next worker gives the call its result from here
        await this.appendEvent(runId, run.epoch, { type: "question.answered", data, status: "queued", current: null });
        return { callId: call };
      } catch (err) {
        if (err instanceof LeaseLost || err instanceof IllegalTransition) continue;
        throw err;
      }
    }
    throw new Error(`Lauf ${runId} ändert sich gerade zu oft; bitte noch einmal versuchen`);
  }

  async openQuestion(runId: string): Promise<QuestionAskedData | null> {
    const run = await this.runs.findOne({ run_id: runId }, { projection: { status: 1, current: 1 } });
    const call = run?.current?.call;
    if (!run || run.status !== "waiting_approval" || run.current?.step !== "question" || !call) return null;
    // The question is the newest a run asked: few events of the kind, read from the end
    for (const ev of await this.events.find({ run_id: runId, type: "question.asked" }).sort({ seq: -1 }).limit(5).toArray()) {
      const data = (await this.toStored(ev)).data as QuestionAskedData | null;
      if (data?.call_id === call) return data;
    }
    return null;
  }

  async dueQuestions(now: string, limit: number): Promise<Array<{ run_id: string; call_id: string; deadline: string }>> {
    const runs = await this.runs
      .find({ status: "waiting_approval", "current.step": "question", "current.until": { $lte: now } }, { projection: { run_id: 1, current: 1 } })
      .sort({ "current.until": 1 })
      .limit(limit)
      .toArray();
    return runs.flatMap((r) => (r.current?.call && r.current.until ? [{ run_id: r.run_id, call_id: r.current.call, deadline: r.current.until }] : []));
  }

  async peekQuestionLink(token: string): Promise<QuestionLink | null> {
    const doc = await this.questionLinks.findOne({ _id: tokenHash(token) });
    return doc ? questionLinkOf(doc) : null;
  }

  async useQuestionLink(token: string): Promise<{ link: QuestionLink; result: "ok" | "used" | "expired" } | null> {
    const now = new Date();
    const _id = tokenHash(token);
    // Once, and only before it runs out: atomic on the one document
    const taken = await this.questionLinks.findOneAndUpdate({ _id, used_at: { $exists: false }, expires_at: { $gt: now } }, { $set: { used_at: now.toISOString() } }, { returnDocument: "after" });
    if (taken) return { link: questionLinkOf(taken), result: "ok" };
    const doc = await this.questionLinks.findOne({ _id });
    if (!doc) return null;
    return { link: questionLinkOf(doc), result: doc.used_at ? "used" : "expired" };
  }

  async releaseQuestionLink(token: string): Promise<void> {
    await this.questionLinks.updateOne({ _id: tokenHash(token), used_at: { $exists: true } }, { $unset: { used_at: "" } });
  }

  async addRunMessage(
    runId: string,
    msg: { from: string; text: string },
  ): Promise<{ accepted: true; n: number; woke?: true } | { accepted: false; status: RunStatus; reason: "ended" | "fast_path" } | null> {
    const at = new Date().toISOString();
    return this.tx(async (session) => {
      const run = await this.runs.findOne({ run_id: runId }, { session, projection: { status: 1, mode: 1, epoch: 1 } });
      if (!run) return null;
      const status = fromLegacyStatus(run.status)?.status ?? run.status;
      if (TERMINAL.has(status)) return { accepted: false as const, status, reason: "ended" as const };
      if (run.mode !== "agent") return { accepted: false as const, status, reason: "fast_path" as const };
      // In the transaction of the run: an end written at the same time either comes first (the message is
      // refused) or finds it waiting (the run goes on and reads it)
      const updated = await this.runs.findOneAndUpdate(
        { run_id: runId, status: { $in: OPEN } },
        { $inc: { pending_messages: 1, message_seq: 1 } },
        { session, returnDocument: "after", projection: { message_seq: 1 } },
      );
      if (!updated) return { accepted: false as const, status, reason: "ended" as const };
      const n = updated.message_seq ?? 1;
      await this.runMessages.insertOne({ _id: `msg:${runId}:${n}`, run_id: runId, n, at, from: msg.from, kind: "text", text: msg.text }, { session });
      // A sleeping run wakes for it
      if (status === "waiting" && (await this.wakeIn(session, runId, run.epoch, "message", at, msg.from))) return { accepted: true as const, n, woke: true as const };
      return { accepted: true as const, n };
    });
  }

  async joinRun(j: { agent: string; itemId: string; keys: readonly string[]; from: string; text: string }): Promise<{ joined: string } | { routed: true } | null> {
    // A router that gave the item a run at the same moment wins the route: then this one says so
    for (let look = 0; ; look++) {
      try {
        return await this.joinOnce(j);
      } catch (err) {
        if (!duplicateRoute(err) || look >= 3) throw err;
      }
    }
  }

  private async joinOnce(j: { agent: string; itemId: string; keys: readonly string[]; from: string; text: string }): Promise<{ joined: string } | { routed: true } | null> {
    const id = `item:${j.itemId}:${j.agent}`;
    const at = new Date().toISOString();
    return this.tx(async (session) => {
      const route = await this.routes.findOne({ _id: routeId(j.itemId, j.agent) }, { session });
      if (route) return route.kind === "join" ? { joined: route.run_id } : { routed: true as const };
      // Once per item and agent: joined before, or a run of its own (also as written before 0.3.20, without a route)
      const before = await this.runMessages.findOne({ _id: id }, { session, projection: { run_id: 1 } });
      if (before) return { joined: before.run_id };
      if (await this.runs.findOne({ item_id: j.itemId, agent: j.agent, attempt: { $exists: true } }, { session, projection: { _id: 1 } })) return { routed: true as const };
      if (j.keys.length === 0) return null;
      const run = await this.runs.findOne(
        { thread_keys: { $in: [...j.keys] }, agent: j.agent, mode: "agent", status: { $in: OPEN } },
        { session, sort: { ts_start: -1, run_id: -1 }, projection: { run_id: 1, status: 1, epoch: 1 } },
      );
      if (!run) return null;
      const updated = await this.runs.findOneAndUpdate(
        { run_id: run.run_id, status: { $in: OPEN } },
        { $inc: { pending_messages: 1, message_seq: 1 }, $addToSet: { thread_keys: { $each: [...j.keys] } } },
        { session, returnDocument: "after", projection: { message_seq: 1 } },
      );
      if (!updated) return null;
      await this.routes.insertOne({ _id: routeId(j.itemId, j.agent), kind: "join", run_id: run.run_id, at }, { session });
      await this.runMessages.insertOne(
        { _id: id, run_id: run.run_id, n: updated.message_seq ?? 1, at, from: j.from, kind: "item", text: j.text, item_id: j.itemId, agent: j.agent },
        { session },
      );
      // A sleeping run wakes for the new item of its conversation. Who woke it is a fixed label: the
      // sender comes from outside and stands only in the item's data block
      if (run.status === "waiting") await this.wakeIn(session, run.run_id, run.epoch, "message", at, JOINED_ITEM);
      return { joined: run.run_id };
    });
  }

  async takeRunMessages(runId: string, epoch: number): Promise<StoredEvent[]> {
    const ts = new Date().toISOString();
    return this.tx((session) => this.takeIn(session, runId, epoch, ts, false));
  }

  /** The waiting messages into the run's log, inside a transaction; `unread` when the run ends without reading them */
  private async takeIn(session: ClientSession, runId: string, epoch: number, ts: string, unread: boolean): Promise<StoredEvent[]> {
    const waiting = await this.runMessages.find({ run_id: runId, taken_at: { $exists: false } }, { session }).sort({ n: 1 }).toArray();
    if (waiting.length === 0) return [];
    const out: StoredEvent[] = [];
    for (const m of waiting) {
      const data: RunMessageData = {
        n: m.n,
        from: m.from,
        kind: m.kind,
        text: m.text,
        ...(m.item_id !== undefined ? { item_id: m.item_id } : {}),
        ...(m.schedule_id !== undefined ? { schedule_id: m.schedule_id } : {}),
        ...(m.occurrence !== undefined ? { occurrence: m.occurrence } : {}),
        at: m.at,
        ...(unread ? { unread: true as const } : {}),
      };
      const { seq } = await this.appendIn(session, runId, epoch, { type: "run.message", data }, ts, undefined);
      out.push({ run_id: runId, seq, thread_id: MAIN_THREAD, epoch, type: "run.message", ts, data });
    }
    await this.runMessages.updateMany({ _id: { $in: waiting.map((m) => m._id) } }, { $set: { taken_at: ts } }, { session });
    await this.runs.updateOne({ run_id: runId, epoch }, { $inc: { pending_messages: -waiting.length } }, { session });
    if (unread) {
      // An item of the conversation the run never read is not lost for the agent: its marks go, and the router
      // offers it again, so it gets a run of its own. The log keeps it as unread.
      for (const m of waiting) {
        if (m.kind !== "item" || !m.item_id || !m.agent) continue;
        await this.runMessages.deleteOne({ _id: m._id }, { session });
        await this.routes.deleteOne({ _id: routeId(m.item_id, m.agent) }, { session });
        // Offered again to this agent only, and a routing under way does not mark it routed over this
        await this.db
          .collection<{ _id: string; routed_at: string | null; route_gen?: number; reoffer?: string[] }>("inbox")
          .updateOne({ _id: m.item_id }, { $set: { routed_at: null }, $inc: { route_gen: 1 }, $addToSet: { reoffer: m.agent } }, { session });
      }
      // Nor is an occurrence of a schedule the run made: it starts the run it would have started had the run
      // been closed, in this transaction
      for (const m of waiting) if (m.kind === "schedule") await this.startUnread(session, runId, m, ts);
    }
    return out;
  }

  /**
   * An occurrence the run that made its schedule ends without reading: it becomes what the occurrence makes when
   * that run is closed, a run of its own of the trigger, counted as a run of the schedule and no longer as a
   * message. Not when a human or the agent ended the schedule, the agent lost the tool or went to the trash;
   * skipped (overlap) when the trigger skips and another run of it is open.
   */
  private async startUnread(session: ClientSession, runId: string, m: RunMessageDoc, ts: string): Promise<void> {
    if (!m.start || !m.schedule_id || !m.occurrence) return;
    const s = await this.schedules.findOne({ _id: m.schedule_id }, { session });
    if (!s || (s.state === "ended" && s.end_reason !== "expired" && s.end_reason !== "max_runs")) return;
    if (m.start.overlap_skip && (await this.runs.findOne({ status: { $in: OPEN }, agent: s.agent, trigger: s.trigger, run_id: { $ne: runId } }, { session, projection: { _id: 1 } }))) {
      await this.schedules.updateOne({ _id: s._id }, { $inc: { messages: -1, skipped: 1 } }, { session });
      // The latest skip stays the one the schedule names
      await this.schedules.updateOne(
        { _id: s._id, $or: [{ last_skip: { $exists: false } }, { "last_skip.at": { $lte: m.occurrence } }] },
        { $set: { last_skip: { at: m.occurrence, reason: "overlap" } } },
        { session },
      );
      return;
    }
    const item = JSON.parse(m.start.item) as IncomingItem;
    // An occurrence goes one way: an item of it in the inbox means its run is there
    if (await this.db.collection<Document & { _id: string }>("inbox").findOne({ _id: item.id }, { session, projection: { _id: 1 } })) return;
    await this.schedules.updateOne({ _id: s._id }, { $inc: { messages: -1, runs: 1 } }, { session });
    await this.scheduleRun(session, s, { runId: uuidv7(), item, skill: m.start.skill, agentVersion: m.start.agent_version }, ts);
  }

  async dueWaits(now: string, limit: number, filter: { kinds?: readonly WaitKind[]; pastDeadline?: boolean } = {}): Promise<WaitRow[]> {
    const query: Filter<WaitDoc> = { state: "open", ...(filter.kinds ? { kind: { $in: [...filter.kinds] } } : {}) };
    if (filter.pastDeadline) query.deadline = { $lte: now };
    else query.due_at = { $lte: now };
    return (await this.waits.find(query).sort(filter.pastDeadline ? { deadline: 1 } : { due_at: 1 }).limit(limit).toArray()).map(toWaitRow);
  }

  async fireWait(waitId: string, f: { reason: WakeReason; by?: string; observed?: string; error?: string; checks?: number; at?: string }): Promise<string | null> {
    const ts = new Date().toISOString();
    return this.tx(async (session) => {
      const w = await this.waits.findOne({ _id: waitId, state: "open" }, { session, projection: { run_id: 1, due_at: 1, deadline: 1 } });
      if (!w) return null;
      // A timer or deadline that a human put later since it was found due (runs.extend) does not fire now;
      // "now" is the caller's, the moment it found the wait due
      const at = f.at ?? ts;
      if ((f.reason === "timer" && w.due_at > at) || (f.reason === "deadline" && w.deadline > at)) return null;
      const run = await this.runs.findOne({ run_id: w.run_id, status: "waiting" }, { session, projection: { epoch: 1 } });
      if (!run) return null;
      // The count of checks and what the last one saw go into the wait first, then into wait.fired
      if (f.checks !== undefined || f.observed !== undefined) {
        await this.waits.updateOne({ _id: waitId, state: "open" }, { $set: { ...(f.checks !== undefined ? { checks: f.checks } : {}), ...(f.observed !== undefined ? { last_seen: f.observed } : {}) } }, { session });
      }
      return (await this.wakeIn(session, w.run_id, run.epoch, f.reason, ts, f.by, { ...(f.observed !== undefined ? { observed: f.observed } : {}), ...(f.error ? { error: f.error } : {}) }))
        ? w.run_id
        : null;
    });
  }

  async claimWaitCheck(waitId: string, dueAt: string, until: string): Promise<boolean> {
    // Only as it was found due: another process that took it moved its time on
    const res = await this.waits.updateOne({ _id: waitId, state: "open", due_at: dueAt }, { $set: { due_at: until } });
    return res.modifiedCount === 1;
  }

  async rescheduleWait(waitId: string, next: { due_at: string; checks: number; failures: number; last_seen?: string; baseline?: string; cursor?: WaitCursor }): Promise<boolean> {
    const res = await this.waits.updateOne(
      { _id: waitId, state: "open" },
      {
        $set: {
          due_at: next.due_at,
          checks: next.checks,
          failures: next.failures,
          ...(next.last_seen !== undefined ? { last_seen: next.last_seen.slice(0, 2_000) } : {}),
          ...(next.baseline !== undefined ? { baseline: next.baseline.slice(0, 2_000) } : {}),
          ...(next.cursor !== undefined ? { cursor: next.cursor } : {}),
        },
      },
    );
    return res.matchedCount === 1;
  }

  async wakeRun(runId: string, by: string): Promise<{ callId: string } | null> {
    const ts = new Date().toISOString();
    return this.tx(async (session) => {
      const run = await this.runs.findOne({ run_id: runId }, { session, projection: { status: 1, epoch: 1, current: 1 } });
      if (!run) return null;
      const status = fromLegacyStatus(run.status)?.status ?? run.status;
      if (status !== "waiting" || !(await this.wakeIn(session, runId, run.epoch, "woken", ts, by))) throw new NotSleeping(runId, status);
      return { callId: run.current?.call ?? "" };
    });
  }

  async extendWait(runId: string, until: string, by: string, expect?: { waitId: string; deadline: string }): Promise<{ from: string; until: string; kind: WaitKind } | null> {
    const ts = new Date().toISOString();
    return this.tx(async (session) => {
      const run = await this.runs.findOne({ run_id: runId }, { session, projection: { status: 1, epoch: 1, current: 1 } });
      if (!run) return null;
      const status = fromLegacyStatus(run.status)?.status ?? run.status;
      const [w] = await this.waits.find({ run_id: runId, state: "open" }, { session }).sort({ created_at: 1 }).limit(1).toArray();
      if (status !== "waiting" || !w) throw new NotSleeping(runId, status);
      // The wait the caller read, at the deadline it read: otherwise an "extension" could shorten another
      if ((expect && (w._id !== expect.waitId || w.deadline !== expect.deadline)) || until <= w.deadline) throw new WaitChanged(runId);
      // A timer and a wait for a signal are due when they wake; a watcher keeps its next check, unless it lies beyond
      const dueAt = w.kind === "until" && w.due_at < until ? w.due_at : until;
      await this.waits.updateOne({ _id: w._id, state: "open" }, { $set: { deadline: until, due_at: dueAt } }, { session });
      // A signal's key keeps its document until 30 days after the new deadline
      if (w.event_key) await this.signalKeys.updateOne({ _id: w.event_key }, { $max: { at: new Date(until) } }, { session });
      const data: WaitExtendedData = { call_id: w.call_id, tool: w.tool, kind: w.kind, from: w.deadline, until, by };
      await this.appendIn(session, runId, run.epoch, { type: "wait.extended", data, current: { ...(run.current ?? { step: "wait", since: ts }), until } }, ts, undefined);
      return { from: w.deadline, until, kind: w.kind };
    });
  }

  async waitsOf(runId: string): Promise<WaitRow[]> {
    return (await this.waits.find({ run_id: runId }).sort({ created_at: 1 }).toArray()).map(toWaitRow);
  }

  /**
   * Wakes a sleeping run inside a transaction: its open waits are
   * fired, wait.fired goes into its log with the run's epoch, and the run back
   * into the queue. False when it has no open wait.
   */
  private async wakeIn(
    session: ClientSession,
    runId: string,
    epoch: number,
    reason: WakeReason,
    ts: string,
    by?: string,
    seen: { observed?: string; error?: string } = {},
  ): Promise<boolean> {
    const open = await this.waits.find({ run_id: runId, state: "open" }, { session }).sort({ created_at: 1 }).toArray();
    const w = open[0];
    if (!w) return false;
    // A turn waiting for its batch reads a message with its next request: no hurry, the message waits
    if (reason === "message" && w.kind === "batch") return false;
    await this.waits.updateMany({ run_id: runId, state: "open" }, { $set: { state: "fired", fired_at: ts, reason }, $unset: { "batch.params": "" } }, { session });
    const data: WaitFiredData = {
      call_id: w.call_id,
      kind: w.kind,
      reason,
      started_at: w.created_at,
      fired_at: ts,
      checks: w.checks ?? 0,
      ...(w.note ? { note: w.note } : {}),
      ...(by ? { by } : {}),
      ...(w.check ? { check: w.check } : {}),
      ...(w.key ? { key: w.key } : {}),
      // What the watcher saw last: the value of this check, or of the last one before a human or a message woke it
      ...(seen.observed !== undefined ? { observed: seen.observed.slice(0, 2_000) } : w.last_seen !== undefined ? { observed: w.last_seen } : {}),
      ...(seen.error ? { error: seen.error.slice(0, 500) } : {}),
    };
    await this.appendIn(session, runId, epoch, { type: "wait.fired", data, status: "queued", current: null }, ts, undefined);
    return true;
  }

  async signal(sig: { agents: readonly string[]; key: string; data?: string; id?: string; by: string }): Promise<{ woke: string[]; kept: string[]; full: string[]; duplicate: boolean }> {
    const woke: string[] = [];
    const kept: string[] = [];
    const full: string[] = [];
    let duplicate = false;
    const value = sig.data !== undefined ? { observed: sig.data } : {};
    for (const agent of new Set(sig.agents)) {
      const channel = `${agent}:${sig.key}`;
      const id = signalId(agent, sig.key, sig.id ?? randomUUID());
      const first = await this.tx(async (session) => {
        // The time inside the transaction: a retry after a write conflict takes a new one
        const ts = new Date().toISOString();
        // The key's document: a run going to sleep on it at the same moment conflicts here and comes after. Its
        // number orders the two: every wait numbered below the signal's slept before it
        const seq = await this.nextKeySeq(session, channel);
        if (sig.id && (await this.signals.findOne({ _id: id }, { session, projection: { _id: 1 } }))) return { duplicate: true as const };
        const batch = await this.wakeSleepers(session, channel, seq, ts, sig.by, value);
        // Nobody sleeps on the key: kept for a run that goes to sleep on it later, but not without end
        if (batch.woke.length === 0) {
          const waiting = await this.signals.countDocuments({ agent, key: sig.key, taken_by: { $exists: false }, expires_at: { $gt: new Date() } }, { session, limit: MAX_KEPT_SIGNALS });
          if (waiting >= MAX_KEPT_SIGNALS) return { full: true as const };
        }
        await this.signals.insertOne(
          {
            _id: id,
            agent,
            key: sig.key,
            ...(sig.data !== undefined ? { data: sig.data.slice(0, 2_000) } : {}),
            by: sig.by,
            at: ts,
            expires_at: new Date(Date.now() + SIGNAL_KEEP_HOURS * 3_600_000),
            ...(batch.woke.length > 0 ? { taken_by: batch.woke.length === 1 ? batch.woke[0]! : `${batch.woke.length}+ Läufe` } : {}),
          },
          { session },
        );
        return { ...batch, seq };
      });
      if ("duplicate" in first) {
        duplicate = true;
        continue;
      }
      if ("full" in first) {
        full.push(agent);
        continue;
      }
      if (first.woke.length === 0) {
        kept.push(agent);
        continue;
      }
      woke.push(...first.woke);
      // More sleepers than one transaction should wake: the rest in further ones, each only of waits numbered below the signal
      let batch: { found: number; woke: string[] } = first;
      while (batch.found >= SIGNAL_WAKE_BATCH && batch.woke.length > 0) {
        batch = await this.tx(async (session) => {
          await this.nextKeySeq(session, channel);
          return this.wakeSleepers(session, channel, first.seq, new Date().toISOString(), sig.by, value);
        });
        woke.push(...batch.woke);
      }
    }
    return { woke, kept, full, duplicate };
  }

  /**
   * The next number of a signal key's document: it orders a signal and a run
   * going to sleep on the key. The document lives until 30 days after the
   * latest time it was given (`until`: a run that sleeps longer keeps it to
   * its deadline), and one made anew, after it went, numbers on after the
   * waits still open on it: otherwise a signal after its key's document
   * expired would start at 1 again and miss every run asleep on the key.
   */
  private async nextKeySeq(session: ClientSession, channel: string, until = new Date()): Promise<number> {
    const doc = await this.signalKeys.findOneAndUpdate({ _id: channel }, { $inc: { seq: 1 }, $max: { at: until } }, { upsert: true, session, returnDocument: "after" });
    const seq = doc?.seq ?? Number.MAX_SAFE_INTEGER;
    if (seq !== 1) return seq;
    const [top] = await this.waits
      .find({ event_key: channel, state: "open", key_seq: { $exists: true } }, { session, projection: { key_seq: 1 } })
      .sort({ key_seq: -1 })
      .limit(1)
      .toArray();
    if (!top?.key_seq) return seq;
    const next = top.key_seq + 1;
    await this.signalKeys.updateOne({ _id: channel }, { $set: { seq: next } }, { session });
    return next;
  }

  /** Wakes up to SIGNAL_WAKE_BATCH runs that went to sleep on the channel before the signal numbered `seq`, the oldest first */
  private async wakeSleepers(
    session: ClientSession,
    channel: string,
    seq: number,
    ts: string,
    by: string,
    value: { observed?: string },
  ): Promise<{ found: number; woke: string[] }> {
    // A wait from before the numbers (0.3.26 and older) counts as asleep before any signal
    const waits = await this.waits
      .find({ event_key: channel, state: "open", $or: [{ key_seq: { $lt: seq } }, { key_seq: { $exists: false } }] }, { session })
      .sort({ created_at: 1 })
      .limit(SIGNAL_WAKE_BATCH)
      .toArray();
    const woke: string[] = [];
    for (const w of waits) {
      const run = await this.runs.findOne({ run_id: w.run_id, status: "waiting" }, { session, projection: { epoch: 1 } });
      if (run && (await this.wakeIn(session, w.run_id, run.epoch, "signal", ts, by, value))) woke.push(w.run_id);
    }
    return { found: waits.length, woke };
  }

  async takeSignal(agent: string, key: string, runId: string, epoch: number, wake: { callId: string; kind: WaitKind; note?: string }): Promise<StoredEvent | null> {
    const ts = new Date().toISOString();
    return this.tx(async (session) => {
      await this.nextKeySeq(session, `${agent}:${key}`);
      const doc = await this.signals.findOneAndUpdate(
        { agent, key, taken_by: { $exists: false }, expires_at: { $gt: new Date() } },
        { $set: { taken_by: runId } },
        { session, sort: { at: 1 }, returnDocument: "after" },
      );
      if (!doc) return null;
      // The answer to the call goes into the run's log with the signal: a worker that ends right after finds it there
      const data: WaitFiredData = {
        call_id: wake.callId,
        kind: wake.kind,
        reason: "signal",
        started_at: ts,
        fired_at: ts,
        checks: 0,
        key,
        by: doc.by,
        ...(wake.note ? { note: wake.note } : {}),
        ...(doc.data !== undefined ? { observed: doc.data } : {}),
      };
      const { seq } = await this.appendIn(session, runId, epoch, { type: "wait.fired", data }, ts, undefined);
      return { run_id: runId, seq, thread_id: MAIN_THREAD, epoch, type: "wait.fired", ts, data };
    });
  }

  async cancelQueued(runId: string, reason: string, line?: RowLine): Promise<boolean> {
    const ts = new Date().toISOString();
    return this.tx(async (session) => {
      const run = await this.runs.findOne({ run_id: runId, status: "queued" }, { session, projection: { epoch: 1 } });
      if (!run) return false;
      await this.appendIn(session, runId, run.epoch, { type: "run.status", data: { reason }, status: "cancelled", outcome: null, summary: { detail: reason, ...(line ? { detail_line: line } : {}) } }, ts, undefined);
      return true;
    });
  }

  async hasOpenRun(agent: string, trigger: string): Promise<boolean> {
    return (await this.runs.findOne({ status: { $in: OPEN }, agent, trigger }, { projection: { _id: 1 } })) !== null;
  }

  async cancelRequested(runId: string): Promise<CancelRequest | null> {
    const run = await this.runs.findOne({ run_id: runId }, { projection: { cancel_requested: 1 } });
    return run?.cancel_requested ?? null;
  }

  async skipRun(runId: string, owner: string, reason: string, line?: RowLine): Promise<void> {
    await this.tx(async (session) => {
      const { epoch } = await this.claimIn(session, runId, owner, {});
      const summary = { detail: reason, ...(line ? { detail_line: line } : {}) };
      await this.appendIn(session, runId, epoch, { type: "run.status", data: { reason }, status: "succeeded", outcome: "skipped", summary }, new Date().toISOString(), undefined);
    });
  }

  async requeueRun(runId: string, reason: string): Promise<boolean> {
    return this.tx(async (session) => {
      // By the database's clock, as the lease was written
      const ts = this.clock.iso();
      // Only a run whose worker is gone: its lease ran out (a run without a lease was written before 0.3.10)
      const before = await this.runs.findOne({ run_id: runId, status: "running", $or: [{ lease_until: { $lt: ts } }, { lease_until: { $exists: false } }] }, { session });
      if (!before) return false;
      // A new epoch: the worker that had it can write nothing more, and the next one claims it from the queue
      const updated = await this.runs.updateOne(
        { run_id: runId, epoch: before.epoch, status: "running" },
        { $inc: { epoch: 1, seq: 1, rev: 1 }, $set: { status: "queued", current: null } },
        { session },
      );
      if (updated.matchedCount !== 1) return false;
      await this.events.insertOne(
        {
          run_id: runId,
          seq: before.seq + 1,
          thread_id: MAIN_THREAD,
          epoch: before.epoch + 1,
          type: "run.status",
          ts,
          data: JSON.stringify({ reason, held: true, from: "running", to: "queued" }),
        },
        { session },
      );
      return true;
    });
  }

  /** A claim inside a transaction (claimRun, skipRun) */
  private async claimIn(session: ClientSession, runId: string, owner: string, opts: ClaimOptions): Promise<{ epoch: number; resumes: number }> {
    // A process whose clock is too far from the database's takes no new run until it is back within the limit
    if (this.clock.blocked()) throw new ClockSkewed(runId, this.clock.last()?.skewMs ?? 0);
    // Leases, the places of the limits and the day of the budget by the database's clock: every process
    // compares a lease another one wrote with the same "now"
    const now = this.clock.now();
    const ts = new Date(now).toISOString();
    // From the queue; a running run only when its worker is known to be gone. Either way a new epoch
    const from: RunStatus[] = opts.takeover ? ["queued", "running"] : ["queued"];
    const before = await this.runs.findOne({ run_id: runId, status: { $in: from } }, { session });
    if (!before) {
      const run = await this.runs.findOne({ run_id: runId }, { session });
      if (!run) throw new Error(`Lauf ${runId} gibt es nicht`);
      throw new RunTaken(runId, run.status);
    }
    // A takeover for an expired lease: only while it is still expired (its worker may have renewed it since it was seen)
    // A run without a lease (written before 0.3.10) has none to wait for
    if (opts.expiredOnly && before.status === "running" && before.lease_until !== undefined && before.lease_until >= ts) {
      throw new RunTaken(runId, before.status);
    }
    const takeover = before.status === "running";
    const resumes = (before.resumes ?? 0) + (takeover ? 1 : 0);
    // A place in every limited scope, over every core process. Each claim writes the scope's document, so two
    // claims of one scope at the same moment conflict and one of them runs again, now with the other's run in sight;
    // counting alone would let both see the last place free. A place is held by a running run whose lease holds: one
    // whose worker is gone holds none while it waits to be taken over, and the run itself never counts against its own
    for (const slot of opts.slots ?? []) {
      // A scope over every tenant counts in the database seen whole; its document is the installation's
      if (slot.installation && this.whole) {
        const whole = this.whole;
        const tenants = await whole.collection<{ _id: string }>("tenants").distinct("_id", {}, { session });
        await whole.collection<{ _id: string; claims?: number; at?: Date }>("installation").updateOne({ _id: `run_slot:${slot.key}` }, { $inc: { claims: 1 }, $set: { at: new Date(now) } }, { upsert: true, session });
        const self = { [TENANT_FIELD]: tenantOfDb(this.db) ?? DEFAULT_TENANT, run_id: runId };
        const running = await whole
          .collection("runs")
          .countDocuments(
            // By the tenants of the registry, so the count takes the index that begins with the tenant
            { ...(tenants.length > 0 ? { [TENANT_FIELD]: { $in: tenants } } : {}), ...slot.match, status: "running", lease_until: { $gte: ts }, $nor: [self] },
            { session, limit: slot.limit },
          );
        if (running >= slot.limit) throw new SlotsFull(runId, slot.key, slot.limit);
        continue;
      }
      await this.runSlots.updateOne({ _id: slot.key }, { $inc: { claims: 1 }, $set: { at: new Date(now) } }, { upsert: true, session });
      const running = await this.runs.countDocuments({ ...slot.match, status: "running", lease_until: { $gte: ts }, run_id: { $ne: runId } }, { session, limit: slot.limit });
      if (running >= slot.limit) throw new SlotsFull(runId, slot.key, slot.limit);
    }
    // The first claim of a run reserves one of the agent's runs of the day, in this transaction
    const max = opts.budget?.maxRuns;
    if (opts.budget && max !== undefined && !before.started_at) {
      const day = ts.slice(0, 10);
      const key = `${opts.budget.agent}:${day}`;
      await this.budgetDays.updateOne({ _id: key }, { $setOnInsert: { agent: opts.budget.agent, day, runs: 0, tokens: 0 } }, { upsert: true, session });
      const reserved = await this.budgetDays.updateOne({ _id: key, runs: { $lt: max } }, { $inc: { runs: 1 } }, { session });
      if (reserved.matchedCount !== 1) throw new BudgetExhausted(opts.budget.agent, max);
    }
    // The tenant's runs of the day: counted at every first claim, capped when the admin set a cap
    if (this.tenant && !before.started_at) {
      const day = ts.slice(0, 10);
      const cap = this.tenant.limits().max_runs_per_day;
      const key = `${TENANT_DAY}:${day}`;
      await this.budgetDays.updateOne({ _id: key }, { $setOnInsert: { agent: TENANT_DAY, day, runs: 0, tokens: 0 } }, { upsert: true, session });
      const counted = await this.budgetDays.updateOne({ _id: key, ...(cap !== undefined ? { runs: { $lt: cap } } : {}) }, { $inc: { runs: 1 } }, { session });
      if (counted.matchedCount !== 1) throw new BudgetExhausted(TENANT_DAY, cap ?? 0);
    }
    const lease_until = new Date(now + this.leaseMs).toISOString();
    const updated = await this.runs.updateOne(
      { run_id: runId, epoch: before.epoch },
      { $inc: { epoch: 1, seq: 1, rev: 1 }, $set: { status: "running", owner, current: null, lease_until, ...(takeover ? { resumes } : {}) } },
      { session },
    );
    if (updated.matchedCount !== 1) throw new RunTaken(runId, before.status);
    const epoch = before.epoch + 1;
    // The first worker that takes it starts it: from then on it counts for the daily budget
    if (!before.started_at) await this.runs.updateOne({ run_id: runId }, { $set: { started_at: ts } }, { session });
    await this.events.insertOne(
      {
        run_id: runId,
        seq: before.seq + 1,
        thread_id: MAIN_THREAD,
        epoch,
        type: "run.status",
        ts,
        data: JSON.stringify({ from: before.status, to: "running", owner, ...(takeover ? { takeover: true, resumes } : {}) }),
      },
      { session },
    );
    return { epoch, resumes };
  }

  async orphanedRuns(exceptOwner: string | readonly string[]): Promise<RunRow[]> {
    const owners = typeof exceptOwner === "string" ? [exceptOwner] : [...exceptOwner];
    const rows = (await this.runs.find({ status: "running", owner: { $nin: owners } }, RUN_ROW).sort({ ts_start: 1, run_id: 1 }).toArray()).map(toRunRow);
    // Their workers are gone: their leases end now, so they hold no place in a limit while they wait to be taken
    // over; several of one agent beyond its max_parallel would otherwise keep each other waiting
    if (rows.length > 0) {
      const ts = this.clock.iso();
      await this.runs.updateMany({ run_id: { $in: rows.map((r) => r.run_id) }, status: "running", owner: { $nin: owners }, lease_until: { $gt: ts } }, { $set: { lease_until: ts } });
    }
    return rows;
  }

  async renewLease(runId: string, epoch: number, ms: number): Promise<boolean> {
    const res = await this.runs.updateOne({ run_id: runId, epoch, status: "running" }, { $set: { lease_until: new Date(this.clock.now() + ms).toISOString() } });
    return res.matchedCount === 1;
  }

  async runningScopes(): Promise<RunningScope[]> {
    // The runs that hold a place: running with a lease that holds (as claimIn counts them)
    const docs = await this.runs.find({ status: "running", lease_until: { $gte: this.clock.iso() } }, { projection: { _id: 0, run_id: 1, agent: 1, item_id: 1 } }).toArray();
    return docs.map((d) => ({ run_id: d.run_id, agent: d.agent ?? "", item_id: d.item_id ?? "" }));
  }

  async expiredRuns(limit: number): Promise<RunRow[]> {
    const now = this.clock.iso();
    // A run without a lease was written before 0.3.10: nobody renews it
    return (await this.runs.find({ status: "running", $or: [{ lease_until: { $lt: now } }, { lease_until: { $exists: false } }] }, RUN_ROW).sort({ lease_until: 1 }).limit(limit).toArray()).map(toRunRow);
  }

  async bookTokens(agent: string, tokens: number, settle?: { runId: string; callId: string }): Promise<void> {
    const day = this.today();
    const book = { $setOnInsert: { agent, day, runs: 0 }, $inc: { tokens } };
    // The tenant's tokens of the day, beside the agent's
    if (this.tenant && tokens > 0) {
      await this.budgetDays.updateOne({ _id: `${TENANT_DAY}:${day}` }, { $setOnInsert: { agent: TENANT_DAY, day, runs: 0 }, $inc: { tokens } }, { upsert: true });
    }
    if (!settle) {
      if (tokens <= 0) return;
      await this.budgetDays.updateOne({ _id: `${agent}:${day}` }, book, { upsert: true });
      return;
    }
    // A turn that waited in a batch: the tokens its wait reserved go, exactly once, in the transaction
    // that books what it really used
    await this.tx(async (session) => {
      const w = await this.waits.findOneAndUpdate(
        { _id: `${settle.runId}:${settle.callId}`, kind: "batch", "batch.budget": { $exists: true } },
        { $unset: { "batch.budget": "" } },
        { session, returnDocument: "before", projection: { "batch.budget": 1 } },
      );
      await this.releaseBudget(session, w?.batch?.budget);
      if (tokens > 0) await this.budgetDays.updateOne({ _id: `${agent}:${day}` }, book, { upsert: true, session });
    });
  }

  /** Gives back what a batch wait reserved on its day's budget; the caller took it off the wait */
  private async releaseBudget(session: ClientSession, budget: { agent: string; day: string; tokens: number } | undefined): Promise<void> {
    if (!budget || !(budget.tokens > 0)) return;
    await this.budgetDays.updateOne({ _id: `${budget.agent}:${budget.day}` }, { $inc: { reserved: -budget.tokens } }, { session });
  }

  /** The tenant's day as last read, for a second at most: a round asks for every agent */
  private tenantDayRead: { at: number; day: Promise<{ runs: number; tokens: number; reserved: number }> } | null = null;

  private tenantDay(): Promise<{ runs: number; tokens: number; reserved: number }> {
    const now = Date.now();
    if (!this.tenantDayRead || now - this.tenantDayRead.at > 1_000) this.tenantDayRead = { at: now, day: this.budgetDay(TENANT_DAY) };
    return this.tenantDayRead.day;
  }

  async tenantHeld(): Promise<string | null> {
    if (!this.tenant) return null;
    if (this.tenant.storageFull()) return "Der Speicher des Mandanten ist voll";
    const { max_runs_per_day: maxRuns, max_tokens_per_day: maxTokens } = this.tenant.limits();
    if (maxRuns === undefined && maxTokens === undefined) return null;
    const day = await this.tenantDay();
    if (maxRuns !== undefined && day.runs >= maxRuns) return `Tagesbudget des Mandanten erreicht (${day.runs}/${maxRuns} Läufe)`;
    if (maxTokens !== undefined && day.tokens + day.reserved >= maxTokens) return `Token-Budget des Mandanten erreicht (${day.tokens}/${maxTokens})`;
    return null;
  }

  async tenantTokensSpent(): Promise<string | null> {
    const maxTokens = this.tenant?.limits().max_tokens_per_day;
    if (maxTokens === undefined) return null;
    const day = await this.budgetDay(TENANT_DAY);
    return day.tokens + day.reserved >= maxTokens ? `Tagesbudget des Mandanten an Tokens erschöpft (${day.tokens}/${maxTokens})` : null;
  }

  async budgetDay(agent: string): Promise<{ runs: number; tokens: number; reserved: number }> {
    const day = this.today();
    const doc = await this.budgetDays.findOne({ _id: `${agent}:${day}` });
    return { runs: doc?.runs ?? 0, tokens: doc?.tokens ?? 0, reserved: Math.max(0, doc?.reserved ?? 0) };
  }

  // ---------- Batches ----------

  async pendingBatchProviders(): Promise<Array<{ provider: string; count: number; oldest: string }>> {
    const rows = await this.waits
      .aggregate<{ _id: string; count: number; oldest: string }>([
        { $match: { "batch.state": "pending", kind: "batch", state: "open" } },
        { $group: { _id: "$batch.provider", count: { $sum: 1 }, oldest: { $min: "$created_at" } } },
        { $sort: { oldest: 1 } },
      ])
      .toArray();
    return rows.map((r) => ({ provider: r._id, count: r.count, oldest: r.oldest }));
  }

  async takeBatchRequests(provider: string, owner: string, limit: { count: number; bytes: number }): Promise<{ id: string; requests: Array<{ custom_id: string; params: string }> } | null> {
    return this.tx(async (session) => {
      const ts = new Date().toISOString();
      const found = await this.waits
        .find({ "batch.state": "pending", "batch.provider": provider, kind: "batch", state: "open" }, { session, projection: { _id: 1, call_id: 1, "batch.bytes": 1 } })
        .sort({ created_at: 1 })
        .limit(limit.count)
        .toArray();
      // Within the bytes a batch may hold; the first one always (a request alone is never too large for its batch)
      const taken: typeof found = [];
      let bytes = 0;
      for (const w of found) {
        const size = w.batch?.bytes ?? 0;
        if (taken.length > 0 && bytes + size > limit.bytes) break;
        taken.push(w);
        bytes += size;
      }
      if (taken.length === 0) return null;
      const id = randomUUID();
      const ids = taken.map((w) => w._id);
      await this.waits.updateMany({ _id: { $in: ids }, "batch.state": "pending", state: "open" }, { $set: { "batch.state": "submitting", "batch.submission": id } }, { session });
      await this.batches.insertOne({ _id: id, provider, state: "submitting", owner, started_at: ts, custom_ids: taken.map((w) => w.call_id), waits: ids, polls: 0 }, { session });
      const full = await this.waits.find({ _id: { $in: ids } }, { session, projection: { call_id: 1, created_at: 1, "batch.params": 1 } }).sort({ created_at: 1 }).toArray();
      return { id, requests: full.map((w) => ({ custom_id: w.call_id, params: w.batch?.params ?? "" })) };
    });
  }

  async recordBatch(id: string, b: { batch_id: string; created_at: string; expires_at: string; next_poll_at: string; recovered?: boolean }, by?: string): Promise<boolean> {
    const res = await this.batches.updateOne(
      // The collector's own answer names its batch for sure, also while a recovery looks for it; a recovery records
      // only what it found while its claim holds
      by === undefined ? { _id: id, state: { $in: ["submitting", "unclear", "recovering"] } } : { _id: id, ...heldBy(by) },
      {
        $set: { state: "open", batch_id: b.batch_id, created_at: b.created_at, expires_at: b.expires_at, next_poll_at: b.next_poll_at, ...(b.recovered ? { recovered: true } : {}) },
        $unset: { note: "", claim: "" },
      },
    );
    return res.matchedCount === 1;
  }

  async noteBatched(id: string): Promise<string[]> {
    const batch = await this.batches.findOne({ _id: id }, { projection: { batch_id: 1, created_at: 1, recovered: 1 } });
    const batchId = batch?.batch_id;
    if (!batchId) return [];
    const submittedAt = batch.created_at ?? new Date().toISOString();
    const written: string[] = [];
    const left = await this.waits.find({ "batch.submission": id, "batch.state": "submitting" }, { projection: { _id: 1 } }).toArray();
    for (const { _id } of left) {
      // One run at a time: a batch of thousands of requests is no transaction over thousands of runs
      const runId = await this.tx(async (session) => {
        const ts = new Date().toISOString();
        const w = await this.waits.findOneAndUpdate(
          { _id, "batch.submission": id, "batch.state": "submitting" },
          { $set: { "batch.state": "submitted", "batch.batch_id": batchId, "batch.submitted_at": submittedAt }, $unset: { "batch.params": "" } },
          { session, returnDocument: "after" },
        );
        // A run that ended or was woken meanwhile waits for nothing: it learns of no batch
        if (!w?.batch || w.state !== "open") return null;
        const run = await this.runs.findOne({ run_id: w.run_id, status: "waiting" }, { session, projection: { epoch: 1, current: 1 } });
        if (!run) return null;
        const data: ModelBatchedData = { custom_id: w.call_id, batch_id: batchId, turn: w.batch.turn, provider: w.batch.provider, submitted_at: submittedAt, ...(batch.recovered ? { recovered: true as const } : {}) };
        const current = { ...(run.current ?? { step: "batch" as const, since: ts }), batch_id: batchId, submitted_at: submittedAt };
        await this.appendIn(session, w.run_id, run.epoch, { type: "model.batched", data, current }, ts, undefined);
        return w.run_id;
      });
      if (runId) written.push(runId);
    }
    return written;
  }

  async dropSubmission(id: string, then: { retry: true; note: string } | { error: { type: string; message: string } }, by?: string): Promise<string[] | null> {
    const ts = new Date().toISOString();
    const note = ("retry" in then ? then.note : `${then.error.type}: ${then.error.message}`).slice(0, 500);
    // Only who holds the submission drops it: the collector that took it while it is submitting, or the recovery whose
    // claim holds; checked in the transaction that puts its requests back. Whoever else decided first,
    // a batch recorded or a drop, stands, and the requests stay where that left them
    const dropped = await this.tx(async (session) => {
      const res = await this.batches.updateOne({ _id: id, ...heldBy(by) }, { $set: { state: "dropped", ended_at: ts, note }, $unset: { claim: "" } }, { session });
      if (res.matchedCount !== 1) return false;
      if ("retry" in then) {
        await this.waits.updateMany({ "batch.submission": id, "batch.state": "submitting" }, { $set: { "batch.state": "pending" }, $unset: { "batch.submission": "" } }, { session });
      }
      return true;
    });
    if (!dropped) return null;
    if ("retry" in then) return [];
    const woke: string[] = [];
    for (const w of await this.waits.find({ "batch.submission": id, "batch.state": "submitting" }, { projection: { call_id: 1, "batch.turn": 1 } }).toArray()) {
      const run = await this.deliverBatchResult({ custom_id: w.call_id, batch_id: "", turn: w.batch?.turn ?? 0, type: "errored", error: then.error, ended_at: ts });
      if (run) woke.push(run);
    }
    return woke;
  }

  async markSubmissionUnclear(id: string, note: string, by: string): Promise<boolean> {
    const res = await this.batches.updateOne({ _id: id, ...heldBy(by) }, { $set: { state: "unclear", note: note.slice(0, 500) }, $unset: { claim: "" } });
    return res.matchedCount === 1;
  }

  async claimStranded(owner: string, at: { before: string; now: string; until: string }): Promise<BatchRow | null> {
    const doc = await this.batches.findOneAndUpdate(
      // Stranded and nobody looks for it, or the claim of a recovery whose process ended ran out
      { $or: [{ state: "submitting", started_at: { $lt: at.before } }, { state: "recovering", "claim.until": { $lt: at.now } }] },
      { $set: { state: "recovering", claim: { owner, until: at.until } } },
      { sort: { started_at: 1 }, returnDocument: "after" },
    );
    return doc ? toBatchRow(doc) : null;
  }

  async releaseClaim(id: string, owner: string): Promise<boolean> {
    const res = await this.batches.updateOne({ _id: id, state: "recovering", "claim.owner": owner }, { $set: { state: "submitting" }, $unset: { claim: "" } });
    return res.matchedCount === 1;
  }

  async knownBatchIds(ids: readonly string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const docs = await this.batches.find({ batch_id: { $in: [...ids] } }, { projection: { batch_id: 1 } }).toArray();
    return new Set(docs.map((d) => d.batch_id ?? ""));
  }

  async dueBatches(now: string, limit: number): Promise<BatchRow[]> {
    return (await this.batches.find({ state: "open", next_poll_at: { $lte: now } }).sort({ next_poll_at: 1 }).limit(limit).toArray()).map(toBatchRow);
  }

  async claimBatchPoll(id: string, dueAt: string, until: string): Promise<boolean> {
    // Only as it was found due: another process that polls it moved its time on
    const res = await this.batches.updateOne({ _id: id, state: "open", next_poll_at: dueAt }, { $set: { next_poll_at: until } });
    return res.modifiedCount === 1;
  }

  async notePoll(id: string, seen: { next_poll_at: string; polls: number; status: string; counts?: BatchRow["counts"]; cancel_sent_at?: string }): Promise<void> {
    await this.batches.updateOne(
      { _id: id, state: "open" },
      { $set: { next_poll_at: seen.next_poll_at, polls: seen.polls, status: seen.status, ...(seen.counts ? { counts: seen.counts } : {}), ...(seen.cancel_sent_at ? { cancel_sent_at: seen.cancel_sent_at } : {}) } },
    );
  }

  async openInBatch(id: string): Promise<number> {
    return this.waits.countDocuments({ "batch.submission": id, kind: "batch", state: "open" });
  }

  async deliverBatchResult(data: ModelBatchResultData): Promise<string | null> {
    const runId = runOfCustomId(data.custom_id);
    const waitId = `${runId}:${data.custom_id}`;
    // A result for no request of this installation (a batch found again that was another's) is left
    // alone before anything is written for it
    if (!runId || !(await this.waits.findOne({ _id: waitId, kind: "batch" }, { projection: { _id: 1 } }))) return null;
    const ts = new Date().toISOString();
    const json = JSON.stringify(data);
    // A large answer goes to a file first, as with any event (MAX_EVENT_DATA)
    const blob = json.length > MAX_EVENT_DATA ? await this.putBlob(runId, json) : undefined;
    let used = false;
    try {
      const woke = await this.tx(async (session) => {
        used = false;
        const w = await this.waits.findOne({ _id: waitId, kind: "batch" }, { session, projection: { run_id: 1, state: 1, "batch.state": 1, "batch.batch_id": 1 } });
        if (!w?.batch || w.batch.state === "ended") return null;
        // The result of another batch is not its own (a batch found again that was not its submission's)
        if (data.batch_id && w.batch.batch_id && w.batch.batch_id !== data.batch_id) return null;
        await this.waits.updateOne({ _id: waitId }, { $set: { "batch.state": "ended" }, $unset: { "batch.params": "" } }, { session });
        // Nothing waits for it any more: the run ended, or a human woke it and it ran the turn at once
        if (w.state !== "open") return null;
        const run = await this.runs.findOne({ run_id: w.run_id, status: "waiting" }, { session, projection: { epoch: 1 } });
        if (!run) return null;
        await this.appendIn(session, w.run_id, run.epoch, { type: "model.batch_result", data }, ts, blob);
        used = true;
        return (await this.wakeIn(session, w.run_id, run.epoch, "result", ts)) ? w.run_id : null;
      });
      if (blob && !used) await this.blobs.delete(blob).catch(() => {});
      return woke;
    } catch (err) {
      if (blob) await this.blobs.delete(blob).catch(() => {});
      throw err;
    }
  }

  async endBatch(id: string, seen: { status: string; ended_at: string; counts?: BatchRow["counts"] }): Promise<void> {
    await this.batches.updateOne({ _id: id, state: "open" }, { $set: { state: "ended", status: seen.status, ended_at: seen.ended_at, ...(seen.counts ? { counts: seen.counts } : {}) } });
  }

  async getBatch(id: string): Promise<BatchRow | null> {
    const doc = await this.batches.findOne({ _id: id });
    return doc ? toBatchRow(doc) : null;
  }

  async beginEffect(
    runId: string,
    epoch: number,
    effect: { callId: string; tool: string; delivery: EffectRow["delivery"]; lock?: string },
    opts: { minLeaseMs?: number } = {},
  ): Promise<EffectBegin> {
    const key = `${runId}:${effect.callId}`;
    const begin = (): Promise<EffectBegin> =>
      this.tx(async (session) => {
        // Only the worker that holds the run begins an effect
        const run = await this.runs.findOne({ run_id: runId }, { session, projection: { epoch: 1, status: 1, lease_until: 1 } });
        if (!run) throw new Error(`Lauf ${runId} gibt es nicht`);
        if (run.epoch !== epoch) throw new LeaseLost(runId, epoch);
        // An at-most-once effect begins only with time left on the lease: no takeover may meet it halfway
        if (opts.minLeaseMs !== undefined && run.lease_until !== undefined && Date.parse(run.lease_until) < this.clock.now() + opts.minLeaseMs) {
          throw new LeaseLost(runId, epoch);
        }
        const own = await this.effects.findOne({ _id: key }, { session });
        if (own) return { held: toEffectRow(own) };
        if (effect.lock) {
          const holder = await this.effects.findOne({ lock: effect.lock }, { session });
          if (holder) return { held: toEffectRow(holder) };
        }
        await this.effects.insertOne(
          {
            _id: key,
            run_id: runId,
            call_id: effect.callId,
            tool: effect.tool,
            delivery: effect.delivery,
            ...(effect.lock ? { lock: effect.lock } : {}),
            state: "started",
            started_at: new Date().toISOString(),
            ended_at: null,
            result: null,
          },
          { session },
        );
        return { begun: true };
      });
    try {
      return await begin();
    } catch (err) {
      // Two runs reached for the same lock at the same moment: the other one has it now
      if (err instanceof MongoServerError && err.code === 11000) {
        const holder = (await this.effects.findOne({ _id: key })) ?? (effect.lock ? await this.effects.findOne({ lock: effect.lock }) : null);
        if (holder) return { held: toEffectRow(holder) };
      }
      throw err;
    }
  }

  async strandedEffects(limit: number): Promise<EffectRow[]> {
    const open = await this.effects.find({ state: "started" }).sort({ started_at: 1 }).limit(Math.max(limit * 5, 50)).toArray();
    if (open.length === 0) return [];
    const ended = new Set(
      (await this.runs.find({ run_id: { $in: [...new Set(open.map((e) => e.run_id))] }, status: { $in: [...TERMINAL] } }, { projection: { _id: 0, run_id: 1 } }).toArray()).map((r) => r.run_id),
    );
    return open.filter((e) => ended.has(e.run_id)).slice(0, limit).map(toEffectRow);
  }

  async settleStrandedEffect(key: string, opts: { notify: boolean }): Promise<{ run_id: string; tool: string; delivery: EffectRow["delivery"]; escalation_id: number | null; subject: string; skill: string; reason: string } | null> {
    const ts = new Date().toISOString();
    return this.tx(async (session) => {
      // Still open, of a run that ended: another process that settled it first leaves nothing to do here
      const e = await this.effects.findOne({ _id: key, state: "started" }, { session });
      if (!e) return null;
      const run = await this.runs.findOne({ run_id: e.run_id, status: { $in: [...TERMINAL] } }, { session, projection: { epoch: 1, skill: 1, item_id: 1, subject: 1 } });
      if (!run) return null;
      const reason =
        e.delivery === "at_most_once"
          ? `Ob ${e.tool} geschah, ist unklar: der Lauf endete, bevor das Ergebnis feststand; es geschieht nicht noch einmal.`
          : `Ob ${e.tool} geschah, ist unklar: der Lauf endete, bevor das Ergebnis feststand.`;
      const result = JSON.stringify({ ok: false, error: reason, uncertain: true, ...(e.delivery === "at_most_once" ? { need_human: true } : {}) });
      if (e.delivery !== "at_most_once") {
        // An idempotent effect: what it did may be done again by whoever looks; it only no longer counts as under way
        await this.effects.updateOne({ _id: key, state: "started" }, { $set: { state: "unknown", ended_at: ts, result } }, { session });
        return { run_id: e.run_id, tool: e.tool, delivery: e.delivery, escalation_id: null, subject: run.subject ?? "", skill: run.skill ?? "", reason };
      }
      // An at-most-once effect stays done for good (its lock holds), and a human learns it is unclear, in the run's log
      const appended = await this.appendIn(
        session,
        e.run_id,
        run.epoch,
        {
          type: "run.escalation",
          data: { tool: e.tool, reason },
          escalation: { skill: run.skill ?? "", message_id: run.item_id ?? "", subject: run.subject ?? "", reason, ...(opts.notify ? { notify: true } : {}) },
          effectEnd: { key, state: "unknown", result },
        },
        ts,
        undefined,
      );
      const escalation_id = appended.escalation_id ?? null;
      return { run_id: e.run_id, tool: e.tool, delivery: e.delivery, escalation_id, subject: run.subject ?? "", skill: run.skill ?? "", reason };
    });
  }

  async effectsOf(runId: string): Promise<EffectRow[]> {
    return (await this.effects.find({ run_id: runId }).sort({ started_at: 1 }).toArray()).map(toEffectRow);
  }

  async claimOutbox(owner: string, limit: number, kinds: ReadonlyArray<OutboxRow["kind"]>): Promise<OutboxRow[]> {
    const out: OutboxRow[] = [];
    if (kinds.length === 0) return out;
    while (out.length < limit) {
      const now = new Date().toISOString();
      // One at a time and atomically: two senders never take the same mail. Only kinds this process can send
      // (another one may have the mailer), and none whose next try is still to come
      const doc = await this.outbox.findOneAndUpdate(
        { state: "pending", kind: { $in: [...kinds] }, $or: [{ not_before: { $exists: false } }, { not_before: { $lte: now } }] },
        { $set: { state: "sending", owner, started_at: now } },
        { sort: { created_at: 1 }, returnDocument: "after" },
      );
      if (!doc) break;
      const { _id, created_at: _c, owner: _o, started_at: _s, ended_at: _e, detail: _d, attempts: _a, not_before: _n, ...rest } = doc;
      out.push({ id: _id, ...rest } as OutboxRow);
    }
    return out;
  }

  async finishOutbox(id: string, state: "sent" | "failed" | "unknown", detail: string, opts: { retry?: boolean } = {}): Promise<boolean> {
    const now = Date.now();
    if (state === "failed" && opts.retry) {
      // It did not go out: it waits for its next try while it has tries left
      const doc = await this.outbox.findOne({ _id: id, state: "sending" }, { projection: { attempts: 1 } });
      const attempts = (doc?.attempts ?? 0) + 1;
      const wait = OUTBOX_RETRY_MS[attempts - 1];
      if (doc && wait !== undefined) {
        const res = await this.outbox.updateOne(
          { _id: id, state: "sending" },
          { $set: { state: "pending", attempts, not_before: new Date(now + wait).toISOString(), detail: detail.slice(0, 500) }, $unset: { owner: "", started_at: "" } },
        );
        if (res.matchedCount === 1) return true;
      }
    }
    // The links' tokens of an approval mail are no longer needed here once it went (or not)
    await this.outbox.updateOne(
      { _id: id, state: "sending" },
      { $set: { state, detail: detail.slice(0, 500), ended_at: new Date(now).toISOString() }, $unset: { "info.approve": "", "info.deny": "", "info.token": "" } },
    );
    return false;
  }

  async releaseApprovalLink(token: string): Promise<void> {
    await this.approvalLinks.updateOne({ _id: tokenHash(token), used_at: { $exists: true } }, { $unset: { used_at: "" } });
  }

  async peekApprovalLink(token: string): Promise<ApprovalLink | null> {
    const doc = await this.approvalLinks.findOne({ _id: tokenHash(token) });
    return doc ? linkOf(doc) : null;
  }

  async useApprovalLink(token: string): Promise<{ link: ApprovalLink; result: "ok" | "used" | "expired" } | null> {
    const now = new Date();
    const _id = tokenHash(token);
    // Once, and only before it runs out: atomic on the one document
    const taken = await this.approvalLinks.findOneAndUpdate(
      { _id, used_at: { $exists: false }, expires_at: { $gt: now } },
      { $set: { used_at: now.toISOString() } },
      { returnDocument: "after" },
    );
    if (taken) return { link: linkOf(taken), result: "ok" };
    const doc = await this.approvalLinks.findOne({ _id });
    if (!doc) return null;
    return { link: linkOf(doc), result: doc.used_at ? "used" : "expired" };
  }

  async strandOutbox(exceptOwner: string | readonly string[]): Promise<number> {
    const owners = typeof exceptOwner === "string" ? [exceptOwner] : [...exceptOwner];
    const res = await this.outbox.updateMany(
      { state: "sending", owner: { $nin: owners } },
      {
        $set: { state: "unknown", detail: "Prozess beendet, während die Mail ging: nicht noch einmal gesendet", ended_at: new Date().toISOString() },
        // The links' tokens go as with every mail that ended
        $unset: { "info.approve": "", "info.deny": "", "info.token": "" },
      },
    );
    return res.modifiedCount;
  }

  async appendWhileWaiting(runId: string, events: readonly NewEvent[]): Promise<boolean> {
    if (events.length === 0) return true;
    const ts = new Date().toISOString();
    return this.tx(async (session) => {
      const run = await this.runs.findOne({ run_id: runId, status: "waiting" }, { session, projection: { epoch: 1 } });
      if (!run) return false;
      for (const event of events) await this.appendIn(session, runId, run.epoch, event, ts, undefined);
      return true;
    });
  }

  async appendEvent(runId: string, epoch: number, event: NewEvent): Promise<Appended> {
    const ts = new Date().toISOString();
    const json = JSON.stringify(event.data ?? null);
    // Large data goes to a file first; a transaction that fails leaves no reference to it.
    // An escalation's data gets its number inside the transaction, so it stays in the event (it is small)
    const blob = json.length > MAX_EVENT_DATA && !event.escalation ? await this.putBlob(runId, json) : undefined;
    try {
      return await this.tx((session) => this.appendIn(session, runId, epoch, event, ts, blob));
    } catch (err) {
      if (blob) await this.blobs.delete(blob).catch(() => {});
      throw err;
    }
  }

  /** An event inside a transaction (appendEvent, skipRun); `blob` holds data too large for the event */
  private async appendIn(session: ClientSession, runId: string, epoch: number, event: NewEvent, ts: string, blob: ObjectId | undefined): Promise<Appended> {
    // A run going to sleep on a signal's key: a signal kept for it is taken instead; the key's document
    // makes a signal at the same moment come strictly before or after
    const w = event.wait;
    let keySeq: number | undefined;
    if (w?.kind === "event" && w.agent && w.key) {
      // The key's document lives until 30 days after the deadline of the run that sleeps on it
      keySeq = await this.nextKeySeq(session, `${w.agent}:${w.key}`, new Date(Math.max(Date.now(), Date.parse(w.deadline) || 0)));
      if (await this.signals.findOne({ agent: w.agent, key: w.key, taken_by: { $exists: false }, expires_at: { $gt: new Date() } }, { session, projection: { _id: 1 } })) {
        throw new SignalPending(runId, w.key);
      }
    }
    // An end that cannot go on takes the messages still waiting into the log first, unread
    const ending = event.status !== undefined && TERMINAL.has(event.status);
    const unread = ending && !event.openForMessages ? await this.takeIn(session, runId, epoch, ts, true) : [];
    const json = JSON.stringify(event.data ?? null);
    // A thread that begins or ends changes what the run shows: its rev goes up as for a status
    const threadChanges = event.thread?.set?.status !== undefined;
    const changes = event.status !== undefined || event.current !== undefined || threadChanges;
    const set: Record<string, unknown> = {};
    if (event.current !== undefined) set.current = event.current;
    // A thread's figures on the run: its row as it began, then turn by turn, then its end
    const threadInc: Record<string, number> = {};
    if (event.thread) {
      const t = event.thread;
      if (!THREAD_RE.test(t.id)) throw new Error(`Kein Thread: ${t.id}`);
      for (const [key, value] of Object.entries(t.set ?? {})) if (value !== undefined) set[`threads.${t.id}.${key}`] = value;
      for (const [key, value] of Object.entries(t.inc ?? {})) if (typeof value === "number" && value !== 0) threadInc[`threads.${t.id}.${key}`] = value;
      if (t.cost_unknown) set[`threads.${t.id}.cost_unknown`] = true;
    }
    const unset: Record<string, ""> = {};
    for (const [key, value] of Object.entries(event.summary ?? {})) {
      if (value === undefined || key === "detail_line") continue;
      set[key] = key === "detail" ? String(value).slice(0, 500) : value;
    }
    // A new detail brings its line, or drops the one before it (since 0.11.9); a line beyond its bound goes, the detail
    // then says the end in German
    if (event.summary?.detail !== undefined) {
      const line = event.summary.detail_line;
      if (line !== undefined && JSON.stringify(line).length <= ROW_LINE_KEEP) set.detail_line = line;
      else unset.detail_line = "";
    }
    const filter: Filter<RunDoc> = { run_id: runId, epoch };
    if (event.status !== undefined) {
      filter.status = { $in: statesBefore(event.status) };
      set.status = event.status;
      if (event.outcome !== undefined) set.outcome = event.outcome;
      if (TERMINAL.has(event.status)) {
        set.ts_end = ts;
        set.current = null;
        // The plain end of a run that can go on holds only while no message waits
        if (event.openForMessages) filter.pending_messages = { $not: { $gt: 0 } };
      }
      // A run asked to cancel does not start waiting for an approval, nor go to sleep: it ends instead
      if (event.status === "waiting_approval" || event.status === "waiting") filter.cancel_requested = { $exists: false };
      // Nor does it fall asleep while a message waits for it: nothing would wake it for that one
      if (event.status === "waiting") filter.pending_messages = { $not: { $gt: 0 } };
    }
    // A tool call notes its tool on the run: runs.list filters by it
    const tool = event.type === "tool.call" ? (event.data as { name?: unknown } | null)?.name : undefined;
    // A thread that begins counts on the run: the list's column "Threads"
    const begins = event.type === "thread.started" && event.thread !== undefined;
    const before = await this.runs.findOneAndUpdate(
      filter,
      // rev only when it changes: the change stream of the runs follows rev
      {
        $inc: {
          ...(changes ? { seq: 1, rev: 1 } : { seq: 1 }),
          ...(event.type === "model.response" ? { turns: 1 } : {}),
          ...(begins ? { thread_count: 1 } : {}),
          ...threadInc,
        },
        ...(Object.keys(set).length > 0 ? { $set: set } : {}),
        ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
        ...(typeof tool === "string" ? { $addToSet: { tools: tool } } : {}),
      },
      { session, returnDocument: "before" },
    );
    if (!before) {
      const run = await this.runs.findOne({ run_id: runId }, { session });
      if (!run) throw new Error(`Lauf ${runId} gibt es nicht`);
      if (run.epoch !== epoch) throw new LeaseLost(runId, epoch);
      if (event.openForMessages && event.status !== undefined && (run.pending_messages ?? 0) > 0 && statesBefore(event.status).includes(run.status)) {
        throw new MessagesPending(runId, run.pending_messages ?? 0);
      }
      if ((event.status === "waiting_approval" || event.status === "waiting") && run.cancel_requested) throw new RunCancelled(runId, run.cancel_requested);
      if (event.status === "waiting" && (run.pending_messages ?? 0) > 0) throw new MessagesPending(runId, run.pending_messages ?? 0);
      throw new IllegalTransition(runId, run.status, event.status ?? run.status);
    }
    const seq = before.seq + 1;
    // The duration of a run that ends, from its start: runs.list sorts by it
    if (ending) {
      const ms = Date.parse(ts) - Date.parse(before.ts_start);
      if (Number.isFinite(ms)) await this.runs.updateOne({ run_id: runId }, { $set: { duration_ms: Math.max(0, ms) } }, { session });
    }
    // A change a subscription asks for leaves its delivery in this transaction: none is lost, none twice
    if (event.status !== undefined) await this.queueDeliveries(session, before, event, set, ts);
    // A status event says where it came from and where it went, from the run itself
    let data =
      event.type === "run.status" && event.status !== undefined
        ? JSON.stringify({ ...(event.data as object | null), from: before.status, to: event.status, ...(event.outcome ? { outcome: event.outcome } : {}) })
        : json;
    // Escalation and idempotency mark only with the run: a writer that lost it writes neither
    let escalationId: number | undefined;
    if (event.escalation) {
      const e = event.escalation;
      escalationId = await this.nextSeq("escalations", session);
      // It knows its run, agent and number, and the run its escalation
      await this.escalations.insertOne(
        { id: escalationId, ts, skill: e.skill, message_id: e.message_id, subject: e.subject, reason: e.reason, resolved: 0, run_id: runId, agent: before.agent ?? "", run_no: before.no ?? null },
        { session },
      );
      await this.runs.updateOne({ run_id: runId }, { $set: { escalation_id: escalationId } }, { session });
      data = JSON.stringify({ ...(event.data as object | null), escalation_id: escalationId });
      // The mail to the human waits in the outbox, written with the escalation: it goes out at most once
      if (e.notify) {
        await this.outbox.insertOne(
          {
            _id: `escalation-mail:${escalationId}`,
            kind: "escalation_mail",
            run_id: runId,
            epoch,
            escalation_id: escalationId,
            info: { skill: e.skill, message_id: e.message_id, subject: e.subject, reason: e.reason },
            state: "pending",
            created_at: ts,
          },
          { session },
        );
      }
    }
    if (event.approvalMail) {
      // The approval mail with a link to approve and one to deny, each used once and for APPROVAL_LINK_HOURS;
      // the store keeps the tokens only as hashes, the outbox row the tokens themselves until the mail went
      const m = event.approvalMail;
      const expires = new Date(Date.now() + APPROVAL_LINK_HOURS * 3_600_000);
      const approve = randomBytes(32).toString("base64url");
      const deny = randomBytes(32).toString("base64url");
      const link = (token: string, decision: "approved" | "denied"): ApprovalLinkDoc => ({
        _id: tokenHash(token),
        run_id: runId,
        call_id: m.callId,
        decision,
        context: m.context,
        expires_at: expires,
        created_at: ts,
      });
      await this.approvalLinks.insertMany([link(approve, "approved"), link(deny, "denied")], { session });
      await this.outbox.insertOne(
        {
          _id: `approval-mail:${runId}:${m.callId}`,
          kind: "approval_mail",
          run_id: runId,
          epoch,
          info: { ...m.context, run_id: runId, to: m.to, approve, deny, expires_at: expires.toISOString() },
          state: "pending",
          created_at: ts,
        },
        { session },
      );
    }
    if (event.questionMail) {
      // The mail with a question: one link to answer it, used once and for APPROVAL_LINK_HOURS,
      // made like the links of an approval mail
      const m = event.questionMail;
      const expires = new Date(Date.now() + APPROVAL_LINK_HOURS * 3_600_000);
      const token = randomBytes(32).toString("base64url");
      await this.questionLinks.insertOne({ _id: tokenHash(token), run_id: runId, call_id: m.callId, context: m.context, expires_at: expires, created_at: ts }, { session });
      await this.outbox.insertOne(
        {
          _id: `question-mail:${runId}:${m.callId}`,
          kind: "question_mail",
          run_id: runId,
          epoch,
          info: { ...m.context, run_id: runId, to: m.to, token, expires_at: expires.toISOString() },
          state: "pending",
          created_at: ts,
        },
        { session },
      );
    }
    if (event.effectEnd) {
      const f = event.effectEnd;
      // A failed effect did not happen: its lock is given up, so a later try may do it
      await this.effects.updateOne(
        { _id: f.key, run_id: runId },
        { $set: { state: f.state, ended_at: ts, result: f.result }, ...(f.state === "failed" ? { $unset: { lock: "" } } : {}) },
        { session },
      );
    }
    if (event.wait) {
      // The run sleeps on it until the scheduler, a human or a message wakes it
      const w = event.wait;
      // A turn into a batch holds its estimate on its agent's budget of the day until its answer is booked: the
      // budget counts it before any answer came, so the runs of an agent cannot all go out unchecked
      // The day by the database's clock, as the claim and the booking count it
      const reserve = w.batch?.reserve !== undefined && w.batch.reserve > 0 && before.agent ? { agent: before.agent, day: this.today(), tokens: Math.ceil(w.batch.reserve) } : undefined;
      if (reserve) {
        await this.budgetDays.updateOne(
          { _id: `${reserve.agent}:${reserve.day}` },
          { $setOnInsert: { agent: reserve.agent, day: reserve.day, runs: 0, tokens: 0 }, $inc: { reserved: reserve.tokens } },
          { upsert: true, session },
        );
      }
      await this.waits.insertOne(
        {
          _id: `${runId}:${w.callId}`,
          run_id: runId,
          call_id: w.callId,
          tool: w.tool,
          kind: w.kind,
          ...(w.note ? { note: w.note } : {}),
          created_at: ts,
          due_at: w.due_at,
          deadline: w.deadline,
          state: "open",
          checks: 0,
          ...(w.check ? { check: w.check, every_ms: w.every_ms ?? 0, failures: 0 } : {}),
          ...(w.key && w.agent ? { key: w.key, event_key: `${w.agent}:${w.key}` } : {}),
          ...(keySeq !== undefined ? { key_seq: keySeq } : {}),
          // A turn waiting for a batch: its request waits for the collector
          ...(w.batch
            ? { batch: { provider: w.batch.provider, turn: w.batch.turn, state: "pending" as const, params: w.batch.params, bytes: w.batch.params.length, ...(reserve ? { budget: reserve } : {}) } }
            : {}),
        },
        { session },
      );
    }
    if (ending) {
      // An end closes the run's waits: nothing wakes a run that has ended, and a request for a batch is withdrawn
      await this.waits.updateMany({ run_id: runId, state: "open" }, { $set: { state: "cancelled", ended_at: ts }, $unset: { "batch.params": "" } }, { session });
      // What its turns in batches still reserved goes back to their days' budgets: open, or woken and
      // never answered at once
      for (const held of await this.waits.find({ run_id: runId, kind: "batch", "batch.budget": { $exists: true } }, { session, projection: { "batch.budget": 1 } }).toArray()) {
        const taken = await this.waits.updateOne({ _id: held._id, "batch.budget": { $exists: true } }, { $unset: { "batch.budget": "" } }, { session });
        if (taken.modifiedCount === 1) await this.releaseBudget(session, held.batch?.budget);
      }
    }
    if (event.processed) {
      const p = event.processed;
      await this.processed.updateOne({ item_id: p.item_id, skill: p.agent }, { $set: { status: p.status, updated_at: ts } }, { upsert: true, session });
    }
    // Its rows for the view beside it: reading a run's activity never loads its data
    const thread = event.thread_id ?? MAIN_THREAD;
    const shown = ROW_TYPES.includes(event.type) ? rowsBeside({ seq, ts, thread_id: thread, type: event.type, data: parseJson(data) }) : undefined;
    await this.events.insertOne(
      { run_id: runId, seq, thread_id: thread, epoch, type: event.type, ts, data: blob ? null : data, ...(blob ? { blob } : {}), ...(shown ? { rows: shown } : {}) },
      { session },
    );
    this.probe?.("in_txn");
    return {
      seq,
      rev: before.rev + (changes ? 1 : 0),
      ...(escalationId !== undefined ? { escalation_id: escalationId } : {}),
      ...(unread.length > 0 ? { unread } : {}),
    };
  }

  private async putBlob(runId: string, json: string): Promise<ObjectId> {
    const id = new ObjectId();
    await new Promise<void>((resolve, reject) => {
      const upload = this.blobs.openUploadStreamWithId(id, runId, { metadata: { run_id: runId } });
      upload.once("finish", () => resolve());
      upload.once("error", reject);
      upload.end(Buffer.from(json, "utf8"));
    });
    return id;
  }

  private async readBlob(id: ObjectId): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of this.blobs.openDownloadStream(id)) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }

  private async toStored(doc: EventDoc): Promise<StoredEvent> {
    const raw = doc.blob ? await this.readBlob(doc.blob) : doc.data;
    return { run_id: doc.run_id, seq: doc.seq, thread_id: doc.thread_id, epoch: doc.epoch, type: doc.type, ts: doc.ts, data: parseJson(raw) };
  }

  async rewriteRunLog(runId: string, edit: { event: (ev: StoredEvent) => unknown; detail?: (text: string) => string | undefined }): Promise<number> {
    let changed = 0;
    for await (const doc of this.events.find({ run_id: runId }).sort({ seq: 1 })) {
      const ev = await this.toStored(doc);
      const data = edit.event(ev);
      if (data === undefined) continue;
      const json = JSON.stringify(data ?? null);
      const blob = json.length > MAX_EVENT_DATA ? await this.putBlob(runId, json) : undefined;
      const rows = ROW_TYPES.includes(doc.type) ? rowsBeside({ ...ev, data }) : undefined;
      await this.events.updateOne(
        { _id: (doc as EventDoc & { _id: ObjectId })._id },
        { $set: { data: blob ? null : json, ...(blob ? { blob } : {}), ...(rows ? { rows } : {}) }, ...(blob || !doc.blob ? {} : { $unset: { blob: "" } }) },
      );
      // The old file goes after its event no longer names it
      if (doc.blob) await this.blobs.delete(doc.blob).catch(() => undefined);
      changed += 1;
    }
    if (edit.detail) {
      const run = await this.runs.findOne({ run_id: runId }, { projection: { detail: 1 } });
      const next = typeof run?.detail === "string" ? edit.detail(run.detail) : undefined;
      if (next !== undefined) await this.runs.updateOne({ run_id: runId }, { $set: { detail: next.slice(0, 500) } });
    }
    return changed;
  }

  async rewriteDeliveries(runIds: readonly string[], edit: (payload: string) => string | undefined, opts: { dryRun?: boolean } = {}): Promise<number> {
    let changed = 0;
    const ids = [...new Set(runIds)];
    for (let i = 0; i < ids.length; i += 500) {
      for await (const doc of this.deliveries.find({ run_id: { $in: ids.slice(i, i + 500) } }, { projection: { payload: 1 } })) {
        const next = edit(doc.payload);
        if (next === undefined || next === doc.payload) continue;
        if (opts.dryRun) changed += 1;
        // Only as it was read: a delivery is never changed otherwise, so a miss is one gone meanwhile
        else changed += (await this.deliveries.updateOne({ _id: doc._id, payload: doc.payload }, { $set: { payload: next } })).modifiedCount;
      }
    }
    return changed;
  }

  async agentUsageToday(agent: string): Promise<{ runs: number; tokens: number }> {
    const today = this.today();
    const [row] = await this.runs
      .aggregate<{ runs: number; tokens: number }>([
        // Started today: a run still waiting in the queue has not cost anything yet,
        // and one that found nothing to do (already handled, no longer taken) neither
        { $match: { agent, started_at: { $gte: today }, outcome: { $ne: "skipped" } } },
        { $group: { _id: null, runs: { $sum: 1 }, tokens: { $sum: { $add: ["$tokens_in", "$tokens_out"] } } } },
      ])
      .toArray();
    return { runs: row?.runs ?? 0, tokens: row?.tokens ?? 0 };
  }

  /** The runs of a filter as a query (runs.list, runs.summary) */
  private runQuery(filter: Omit<RunFilter, "after">): Filter<RunDoc> {
    const query: Filter<RunDoc> = {};
    if (filter.skill) query.skill = filter.skill;
    if (filter.status) query.status = { $in: filter.status };
    if (filter.outcome) query.outcome = filter.outcome === "none" ? null : filter.outcome;
    if (filter.agent) query.agent = filter.agent;
    // Of the agents a token limited to groups reaches; with agent, that one if it is among them
    if (filter.agents) query.agent = filter.agent ? (filter.agents.includes(filter.agent) ? filter.agent : { $in: [] }) : { $in: [...filter.agents] };
    if (filter.trigger) query.trigger = filter.trigger;
    if (filter.tool) query.tools = filter.tool;
    if (filter.step) query["current.step"] = filter.step;
    if (filter.since || filter.until) query.ts_start = { ...(filter.since ? { $gte: filter.since } : {}), ...(filter.until ? { $lt: filter.until } : {}) };
    return query;
  }

  async summarizeRuns(filter: Omit<RunFilter, "after"> = {}, buckets?: SummaryBuckets): Promise<RunsSummary> {
    type Count = { _id: string; n: number };
    const date = (field: string) => ({ $dateFromString: { dateString: field, onError: null, onNull: null } });
    const [res] = await this.runs
      .aggregate<{
        total: Array<{ n: number }>;
        status: Count[];
        outcome: Count[];
        weeks: Count[];
        cost: Array<{ sum: number; mean: number | null; n: number }>;
        duration: Array<{ mean: number | null; max: number | null; n: number }>;
        agents: Count[];
        sources: Array<{ n: number }>;
        tokens: Array<{ sum: number; mean: number | null; n: number }>;
        turns: Array<{ mean: number | null; n: number }>;
        tools: Array<{ mean: number | null; n: number }>;
        steps: Count[];
        buckets?: Array<{ _id: string; runs: number; ok: number; escalated: number; skipped: number; failed: number; cancelled: number; open: number }>;
      }>([
        { $match: this.runQuery(filter) },
        {
          $facet: {
            // The figures of the summary row: per agent, the sources, tokens, turns and tool calls
            agents: [{ $match: { agent: { $type: "string", $ne: "" } } }, { $group: { _id: "$agent", n: { $sum: 1 } } }, { $sort: { n: -1, _id: 1 } }, { $limit: 20 }],
            sources: [{ $match: { source: { $type: "string", $ne: "" } } }, { $group: { _id: "$source" } }, { $count: "n" }],
            tokens: [
              { $project: { t: { $add: [{ $ifNull: ["$tokens_in", 0] }, { $ifNull: ["$tokens_out", 0] }] } } },
              { $match: { t: { $gt: 0 } } },
              { $group: { _id: null, sum: { $sum: "$t" }, mean: { $avg: "$t" }, n: { $sum: 1 } } },
            ],
            turns: [{ $match: { turns: { $gt: 0 } } }, { $group: { _id: null, mean: { $avg: "$turns" }, n: { $sum: 1 } } }],
            tools: [{ $match: { tool_calls: { $gt: 0 } } }, { $group: { _id: null, mean: { $avg: "$tool_calls" }, n: { $sum: 1 } } }],
            // The open runs per step: an ended run has no current step
            steps: [{ $match: { "current.step": { $type: "string" } } }, { $group: { _id: "$current.step", n: { $sum: 1 } } }],
            total: [{ $count: "n" }],
            status: [{ $group: { _id: "$status", n: { $sum: 1 } } }],
            outcome: [{ $match: { outcome: { $type: "string" } } }, { $group: { _id: "$outcome", n: { $sum: 1 } } }],
            // ISO weeks: 2026-W50
            // In the caller's time zone (else a run on Monday 00:30 in Berlin would belong to the week before)
            weeks: [
              { $group: { _id: { $dateToString: { format: "%G-W%V", date: date("$ts_start"), timezone: buckets?.tz ?? "UTC" } }, n: { $sum: 1 } } },
              { $match: { _id: { $type: "string" } } },
              { $sort: { _id: 1 } },
            ],
            cost: [{ $match: { cost_usd: { $type: "number" } } }, { $group: { _id: null, sum: { $sum: "$cost_usd" }, mean: { $avg: "$cost_usd" }, n: { $sum: 1 } } }],
            duration: [
              { $match: { ts_end: { $type: "string" } } },
              { $project: { d: { $subtract: [date("$ts_end"), date("$ts_start")] } } },
              { $match: { d: { $type: "number" } } },
              { $group: { _id: null, mean: { $avg: "$d" }, max: { $max: "$d" }, n: { $sum: 1 } } },
            ],
            // Per day or hour of the start in the time zone asked for: the overview's columns and month
            ...(buckets?.by
              ? {
                  buckets: [
                    { $project: { at: { $dateToString: { format: buckets.by === "hour" ? "%Y-%m-%dT%H" : "%Y-%m-%d", date: date("$ts_start"), timezone: buckets.tz } }, status: 1, outcome: 1 } },
                    { $match: { at: { $type: "string" } } },
                    {
                      $group: {
                        _id: "$at",
                        runs: { $sum: 1 },
                        // As the list's statuses count them (a day's entry opens exactly its runs)
                        escalated: { $sum: { $cond: [{ $eq: ["$outcome", "escalated"] }, 1, 0] } },
                        skipped: { $sum: { $cond: [{ $eq: ["$outcome", "skipped"] }, 1, 0] } },
                        failed: { $sum: { $cond: [{ $eq: ["$status", "failed"] }, 1, 0] } },
                        cancelled: { $sum: { $cond: [{ $eq: ["$status", "cancelled"] }, 1, 0] } },
                        open: { $sum: { $cond: [{ $in: ["$status", ["queued", "running", "waiting", "waiting_approval"]] }, 1, 0] } },
                        ok: { $sum: { $cond: [{ $and: [{ $eq: ["$status", "succeeded"] }, { $eq: [{ $ifNull: ["$outcome", null] }, null] }] }, 1, 0] } },
                      },
                    },
                    // The newest 1000 days or hours (the oldest would drop the ones a client asks for)
                    { $sort: { _id: -1 } },
                    { $limit: 1_000 },
                  ],
                }
              : {}),
          },
        },
      ])
      .toArray();
    const total = res?.total[0]?.n ?? 0;
    const byKey = (rows: Count[] | undefined) => Object.fromEntries((rows ?? []).filter((r) => typeof r._id === "string").map((r) => [r._id, r.n]));
    const outcome = byKey(res?.outcome) as RunsSummary["outcome"];
    const cost = res?.cost[0];
    const duration = res?.duration[0];
    return {
      total,
      status: byKey(res?.status) as RunsSummary["status"],
      outcome,
      escalated_share: total > 0 ? (outcome.escalated ?? 0) / total : null,
      weeks: (res?.weeks ?? []).map((w) => ({ week: w._id, runs: w.n })),
      cost_usd: { sum: cost?.sum ?? 0, mean: cost?.mean ?? null, runs: cost?.n ?? 0 },
      duration_ms: { mean: duration?.mean !== undefined && duration.mean !== null ? Math.round(duration.mean) : null, max: duration?.max ?? null, runs: duration?.n ?? 0 },
      agents: (res?.agents ?? []).filter((a) => typeof a._id === "string").map((a) => ({ agent: a._id, runs: a.n })),
      sources: res?.sources[0]?.n ?? 0,
      tokens: { sum: res?.tokens[0]?.sum ?? 0, mean: res?.tokens[0]?.mean ?? null, runs: res?.tokens[0]?.n ?? 0 },
      turns: { mean: res?.turns[0]?.mean ?? null, runs: res?.turns[0]?.n ?? 0 },
      tool_calls: { mean: res?.tools[0]?.mean ?? null, runs: res?.tools[0]?.n ?? 0 },
      steps: byKey(res?.steps) as RunsSummary["steps"],
      ...(buckets?.by
        ? {
            buckets: (res?.buckets ?? [])
              .map((b) => ({ at: b._id, runs: b.runs, ok: b.ok, escalated: b.escalated, skipped: b.skipped, failed: b.failed, cancelled: b.cancelled, open: b.open }))
              .reverse(),
          }
        : {}),
    };
  }

  async agentWeeks(since: string, tz: string): Promise<Array<{ agent: string; week: string; runs: number }>> {
    const date = (field: string) => ({ $dateFromString: { dateString: field, onError: null, onNull: null } });
    const rows = await this.runs
      .aggregate<{ _id: { agent: string; week: string | null }; n: number }>([
        { $match: { ts_start: { $gte: since } } },
        { $group: { _id: { agent: "$agent", week: { $dateToString: { format: "%G-W%V", date: date("$ts_start"), timezone: tz } } }, n: { $sum: 1 } } },
      ])
      .toArray();
    return rows.filter((r) => r._id.agent && r._id.week).map((r) => ({ agent: r._id.agent, week: r._id.week as string, runs: r.n }));
  }

  async runsPerVersion(agents: readonly string[]): Promise<Array<{ agent: string; version: number | null; runs: number }>> {
    if (agents.length === 0) return [];
    // Grouped by the two fields of the index over agent and version (init)
    const rows = await this.runs
      .aggregate<{ _id: { agent: string; version: number | null }; n: number }>([
        { $match: { agent: { $in: [...agents] } } },
        { $group: { _id: { agent: "$agent", version: "$agent_version" }, n: { $sum: 1 } } },
      ])
      .toArray();
    return rows.map((r) => ({ agent: r._id.agent, version: typeof r._id.version === "number" ? r._id.version : null, runs: r.n }));
  }

  async agentMetrics(since: string): Promise<AgentMetrics[]> {
    const rows = await this.runs
      .aggregate<{ _id: string; runs: number; tokens_in: number; tokens_out: number; cache_read: number; cache_write: number; cached_in: number; cost_usd: number; batch_turns: number; batch_saved_usd: number }>([
        { $match: { ts_start: { $gte: since }, agent: { $type: "string" } } },
        {
          $group: {
            _id: "$agent",
            runs: { $sum: 1 },
            tokens_in: { $sum: { $ifNull: ["$tokens_in", 0] } },
            tokens_out: { $sum: { $ifNull: ["$tokens_out", 0] } },
            cache_read: { $sum: { $ifNull: ["$cache_read", 0] } },
            cache_write: { $sum: { $ifNull: ["$cache_write", 0] } },
            // The input of the runs that report the cache: the rate goes over those alone
            cached_in: { $sum: { $cond: [{ $eq: [{ $type: "$cache_read" }, "missing"] }, 0, { $add: [{ $ifNull: ["$tokens_in", 0] }, "$cache_read"] }] } },
            cost_usd: { $sum: { $ifNull: ["$cost_usd", 0] } },
            // Turns through a batch and what their price saved
            batch_turns: { $sum: { $ifNull: ["$batch_turns", 0] } },
            batch_saved_usd: { $sum: { $ifNull: ["$batch_saved_usd", 0] } },
          },
        },
        { $sort: { _id: 1 } },
      ])
      .toArray();
    return rows.map((r) => ({
      agent: r._id,
      runs: r.runs,
      tokens_in: r.tokens_in,
      tokens_out: r.tokens_out,
      cache_read: r.cache_read,
      cache_write: r.cache_write,
      cache_hit_rate: r.cached_in > 0 ? r.cache_read / r.cached_in : null,
      cache_input: r.cached_in,
      cost_usd: r.cost_usd,
      batch_turns: r.batch_turns,
      batch_saved_usd: r.batch_saved_usd,
    }));
  }

  async flowCounts(since: string, opts: { agent?: string; agents?: readonly string[]; runs: number; groups: number }): Promise<FlowCounts> {
    const match: Filter<RunDoc> = { ts_start: { $gte: since }, ...(opts.agents ? { agent: { $in: [...opts.agents] } } : {}), ...(opts.agent ? { agent: opts.agent } : {}) };
    // The newest first, along the index of the start (with an agent, of agent and start): never more than `runs`
    const newest = { ts_start: -1, run_id: -1 } as const;
    const is = (field: string, value: string) => ({ $eq: [field, value] });
    // A tool's family: `mcp.<server>` for the tools of an external MCP server, else the part before the first dot
    const family = {
      $let: {
        vars: { p: { $split: ["$$t", "."] } },
        in: {
          $cond: [
            { $and: [{ $eq: [{ $arrayElemAt: ["$$p", 0] }, "mcp"] }, { $gte: [{ $size: "$$p" }, 3] }] },
            { $concat: ["mcp.", { $arrayElemAt: ["$$p", 1] }] },
            { $arrayElemAt: ["$$p", 0] },
          ],
        },
      },
    };
    type Group = { _id: { agent: unknown; trigger: unknown }; runs: number; ok: number; escalated: number; skipped: number; failed: number; cancelled: number; open: number };
    const [[window], open, beyond] = await Promise.all([
      this.runs
        .aggregate<{ triggers: Group[]; families: Array<{ _id: { agent: unknown; family: unknown }; runs: number }> }>([
          { $match: match },
          { $sort: newest },
          { $limit: opts.runs },
          { $project: { _id: 0, agent: 1, trigger: 1, status: 1, outcome: 1, tools: 1 } },
          {
            $facet: {
              triggers: [
                {
                  $group: {
                    _id: { agent: "$agent", trigger: "$trigger" },
                    runs: { $sum: 1 },
                    // As runs.summary's buckets count them
                    ok: { $sum: { $cond: [{ $and: [is("$status", "succeeded"), { $eq: [{ $ifNull: ["$outcome", null] }, null] }] }, 1, 0] } },
                    escalated: { $sum: { $cond: [is("$outcome", "escalated"), 1, 0] } },
                    skipped: { $sum: { $cond: [is("$outcome", "skipped"), 1, 0] } },
                    failed: { $sum: { $cond: [is("$status", "failed"), 1, 0] } },
                    cancelled: { $sum: { $cond: [is("$status", "cancelled"), 1, 0] } },
                    open: { $sum: { $cond: [{ $in: ["$status", OPEN] }, 1, 0] } },
                  },
                },
                { $sort: { runs: -1, "_id.agent": 1, "_id.trigger": 1 } },
                { $limit: opts.groups + 1 },
              ],
              // Each run once per family: it keeps the tools it called, not how often
              families: [
                { $match: { "tools.0": { $exists: true } } },
                {
                  $project: {
                    agent: 1,
                    f: { $setUnion: [{ $map: { input: { $filter: { input: "$tools", as: "t", cond: { $eq: [{ $type: "$$t" }, "string"] } } }, as: "t", in: family } }] },
                  },
                },
                { $unwind: "$f" },
                { $group: { _id: { agent: "$agent", family: "$f" }, runs: { $sum: 1 } } },
                { $sort: { runs: -1, "_id.agent": 1, "_id.family": 1 } },
                { $limit: opts.groups + 1 },
              ],
            },
          },
        ])
        .toArray(),
      // Open now, along the index of status, agent and trigger: nothing but the index is read
      this.runs
        .aggregate<{ _id: { agent: unknown; trigger: unknown; status: RunStatus }; runs: number }>([
          { $match: { status: { $in: OPEN }, ...(opts.agent ? { agent: opts.agent } : {}) } },
          { $group: { _id: { agent: "$agent", trigger: "$trigger", status: "$status" }, runs: { $sum: 1 } } },
          { $sort: { runs: -1 } },
          { $limit: opts.groups + 1 },
        ])
        .toArray(),
      // Whether the window holds a run beyond those read: one step past them on the index
      this.runs.find(match, { projection: { _id: 0, ts_start: 1, run_id: 1 } }).sort(newest).skip(opts.runs).limit(1).toArray(),
    ]);
    const name = (v: unknown): string => (typeof v === "string" ? v : "");
    const triggers = window?.triggers ?? [];
    const families = window?.families ?? [];
    return {
      triggers: triggers.slice(0, opts.groups).map(({ _id, ...n }) => ({ agent: name(_id.agent), trigger: name(_id.trigger), ...n })),
      families: families.slice(0, opts.groups).map((f) => ({ agent: name(f._id.agent), family: name(f._id.family), runs: f.runs })),
      open: open.slice(0, opts.groups).map((o) => ({ agent: name(o._id.agent), trigger: name(o._id.trigger), status: o._id.status, runs: o.runs })),
      capped: beyond.length > 0 || triggers.length > opts.groups || families.length > opts.groups || open.length > opts.groups,
    };
  }

  async listRuns(limit = 50, filter: RunFilter = {}): Promise<RunRow[]> {
    const query = this.runQuery(filter);
    const by = filter.sort?.by ?? "start";
    const dir = filter.sort?.dir ?? "desc";
    const field = RUN_SORT_FIELDS[by];
    if (filter.after) query.$and = [runsAfter(field, dir, filter.after.v, filter.after.run_id)];
    // Then by run id (UUIDv7, ordered by time): a strict order, so a page goes on exactly after the last row
    const sign = dir === "desc" ? -1 : 1;
    return (await this.runs.find(query, RUN_ROW).sort({ [field]: sign, run_id: sign }).limit(limit).toArray()).map(toRunRow);
  }

  async runningRuns(): Promise<RunRow[]> {
    return (await this.runs.find({ status: { $in: ["running", "waiting_approval", "waiting"] } }, RUN_ROW).sort({ ts_start: 1, _id: 1 }).toArray()).map(toRunRow);
  }

  async queuedRuns(limit: number, skip: QueueSkip = {}): Promise<RunRow[]> {
    const query: Filter<RunDoc> = { status: "queued" };
    if (skip.started !== undefined) query.started_at = skip.started ? { $ne: null } : null;
    if (skip.agents && skip.agents.length > 0) query.agent = { $nin: [...skip.agents] };
    if (skip.runs && skip.runs.length > 0) query.run_id = { $nin: [...skip.runs] };
    if (skip.triggers && skip.triggers.length > 0) query.$nor = skip.triggers.map((t) => ({ agent: t.agent, trigger: t.trigger }));
    return (await this.runs.find(query, RUN_ROW).sort({ ts_start: 1, run_id: 1 }).limit(limit).toArray()).map(toRunRow);
  }

  async queuedByTrigger(): Promise<Array<{ agent: string; trigger: string; count: number }>> {
    const rows = await this.runs
      .aggregate<{ _id: { agent: string; trigger: string }; count: number }>([
        { $match: { status: "queued" } },
        { $group: { _id: { agent: "$agent", trigger: "$trigger" }, count: { $sum: 1 } } },
      ])
      .toArray();
    return rows.map((r) => ({ agent: r._id.agent, trigger: r._id.trigger, count: r.count }));
  }

  async itemsInUse(itemIds: readonly string[], endedSince: string): Promise<Set<string>> {
    if (itemIds.length === 0) return new Set();
    // The router's runs carry a try: the unique index on item, agent and try serves the lookup
    const ids = await this.runs.distinct("item_id", {
      item_id: { $in: [...itemIds] },
      attempt: { $exists: true },
      $or: [{ status: { $in: OPEN } }, { ts_end: { $gte: endedSince } }],
    });
    return new Set(ids);
  }

  async itemRuns(itemIds: readonly string[]): Promise<Array<{ item_id: string; agent: string; joined: boolean; run: RunRow }>> {
    if (itemIds.length === 0) return [];
    const ids = [...new Set(itemIds)];
    // The router's runs carry a try: the unique index on item, agent and try serves the lookup; a retry is a newer try
    const newest = new Map<string, RunDoc>();
    for (const doc of await this.runs.find({ item_id: { $in: ids }, attempt: { $exists: true } }, RUN_ROW).toArray()) {
      const key = routeId(doc.item_id, doc.agent);
      const seen = newest.get(key);
      if (!seen || (doc.attempt ?? 0) > (seen.attempt ?? 0)) newest.set(key, doc);
    }
    const out = [...newest.values()].map((doc) => ({ item_id: doc.item_id, agent: doc.agent, joined: false, run: toRunRow(doc) }));
    // An item that went into an open run of its conversation has a route of kind join to that run
    const prefix = (id: string): RegExp => new RegExp(`^${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\|`);
    const joins = await this.routes.find({ $or: ids.map((id) => ({ _id: { $regex: prefix(id) } })), kind: "join" }).toArray();
    if (joins.length === 0) return out;
    const runs = new Map((await this.runs.find({ run_id: { $in: joins.map((j) => j.run_id) } }, RUN_ROW).toArray()).map((d) => [d.run_id, d]));
    for (const j of joins) {
      const cut = j._id.lastIndexOf("|");
      const item = j._id.slice(0, cut);
      const agent = j._id.slice(cut + 1);
      const run = runs.get(j.run_id);
      if (run && !newest.has(routeId(item, agent))) out.push({ item_id: item, agent, joined: true, run: toRunRow(run) });
    }
    return out;
  }

  async getRun(runId: string): Promise<RunRow | undefined> {
    const doc = await this.runs.findOne({ run_id: runId }, RUN_ROW);
    return doc ? toRunRow(doc) : undefined;
  }

  async eventsByRun(runId: string): Promise<StoredEvent[]> {
    const docs = await this.events.find({ run_id: runId }, WITHOUT_ID).sort({ seq: 1 }).toArray();
    return Promise.all(docs.map((d) => this.toStored(d)));
  }

  async recentEvents(limit = 50): Promise<StoredEvent[]> {
    const docs = await this.events.find({}, WITHOUT_ID).sort({ ts: -1, seq: -1 }).limit(limit).toArray();
    return Promise.all(docs.map((d) => this.toStored(d)));
  }

  async eventsAfter(runId: string, after: number, limit: number, opts: { data?: "rows" | "all"; thread?: string } = {}): Promise<StoredEvent[]> {
    // One thread's events, or all of them
    const match = { run_id: runId, seq: { $gt: after }, ...(opts.thread !== undefined ? { thread_id: opts.thread } : {}) };
    if (opts.data === "all") {
      const docs = await this.events.find(match, WITHOUT_ID).sort({ seq: 1 }).limit(Math.max(1, limit)).toArray();
      return Promise.all(docs.map((d) => this.toStored(d)));
    }
    // Data only for the kinds that show as rows: a run's snapshot and its input can be large, and nobody reads them here
    const rows = [...ROW_TYPES];
    const docs = await this.events
      .aggregate<EventDoc>([
        { $match: match },
        { $sort: { seq: 1 } },
        { $limit: Math.max(1, limit) },
        {
          $project: {
            _id: 0,
            run_id: 1,
            seq: 1,
            thread_id: 1,
            epoch: 1,
            type: 1,
            ts: 1,
            data: { $cond: [{ $in: ["$type", rows] }, "$data", null] },
            blob: { $cond: [{ $in: ["$type", rows] }, "$blob", "$$REMOVE"] },
          },
        },
      ])
      .toArray();
    return Promise.all(docs.map((d) => this.toStored(d)));
  }

  /** The rows of events, from what is kept beside them; events written before that read their data once */
  private async activityOf(docs: Array<EventDoc & { rows?: StoredRow[] }>): Promise<Array<{ seq: number; rows: ActivityRow[] }>> {
    const out: Array<{ seq: number; rows: ActivityRow[] }> = [];
    for (const d of docs) {
      if (d.rows) out.push({ seq: d.seq, rows: expandRows(d, d.rows) });
      else if (ROW_TYPES.includes(d.type)) {
        try {
          const ev = await this.toStored(d);
          out.push({ seq: d.seq, rows: expandRows(ev, rowsBeside(ev)) });
        } catch {
          // Its data cannot be read: no row, the others still show
          out.push({ seq: d.seq, rows: [] });
        }
      } else out.push({ seq: d.seq, rows: [] });
    }
    return out;
  }

  /** What reading activity takes of an event: its kept rows, and its data only where there are none (older events with rows) */
  private activityProjection(): Document {
    const rows = [...ROW_TYPES];
    const needsData = { $and: [{ $in: ["$type", rows] }, { $eq: [{ $type: "$rows" }, "missing"] }] };
    return { _id: 0, run_id: 1, seq: 1, thread_id: 1, epoch: 1, type: 1, ts: 1, rows: 1, data: { $cond: [needsData, "$data", null] }, blob: { $cond: [needsData, "$blob", "$$REMOVE"] } };
  }

  async activityAfter(runId: string, after: number, limit: number, opts: { thread?: string } = {}): Promise<Array<{ seq: number; rows: ActivityRow[] }>> {
    const match = { run_id: runId, seq: { $gt: after }, ...(opts.thread !== undefined ? { thread_id: opts.thread } : {}) };
    const docs = await this.events
      .aggregate<EventDoc>([{ $match: match }, { $sort: { seq: 1 } }, { $limit: Math.max(1, limit) }, { $project: this.activityProjection() }])
      .toArray();
    return this.activityOf(docs);
  }

  async threadsOf(runId: string): Promise<ThreadRow[]> {
    const doc = await this.runs.findOne({ run_id: runId }, { projection: { _id: 0, threads: 1 } });
    const number = (id: string): number => Number(id.slice(1)) || 0;
    return Object.values(doc?.threads ?? {})
      .sort((a, b) => number(a.id) - number(b.id))
      .map(({ cost_unknown, ...t }) => ({ ...t, cost_usd: cost_unknown ? null : (t.cost_usd ?? 0), title: t.title ?? null, agent: t.agent ?? null, ended_at: t.ended_at ?? null }));
  }

  async lastActivity(runId: string, limit: number, opts: { maxOutput?: number } = {}): Promise<Array<{ seq: number; rows: ActivityRow[] }>> {
    const newest = (types: string[], n: number) =>
      this.events
        .aggregate<EventDoc>([{ $match: { run_id: runId, type: { $in: types } } }, { $sort: { seq: -1 } }, { $limit: Math.max(1, n) }, { $project: this.activityProjection() }])
        .toArray();
    if (opts.maxOutput === undefined) return this.activityOf((await newest([...ROW_TYPES], limit)).reverse());
    // A command's output in pieces takes at most maxOutput of the places: a chatty command does not push the model's
    // turns out of a run's activity; the output stays whole in runs.events and the export
    const others = await newest([...ROW_TYPES].filter((t) => t !== "sandbox.output"), limit);
    const oldest = others[others.length - 1]?.seq ?? 0;
    const output = (await newest(["sandbox.output"], opts.maxOutput)).filter((d) => others.length < limit || d.seq > oldest);
    const docs = [...others, ...output].sort((a, b) => a.seq - b.seq);
    return this.activityOf(docs.slice(-limit));
  }

  async recentActivity(limit: number): Promise<Array<{ run_id: string; seq: number; rows: ActivityRow[] }>> {
    // Walks the ts index from the newest and stops at the limit
    const docs = await this.events
      .aggregate<EventDoc>([{ $match: { type: { $in: [...ROW_TYPES] } } }, { $sort: { ts: -1 } }, { $limit: Math.max(1, limit) }, { $project: this.activityProjection() }])
      .toArray();
    docs.sort((a, b) => (a.ts === b.ts ? b.seq - a.seq : a.ts < b.ts ? 1 : -1));
    const shown = await this.activityOf(docs);
    return shown.map((e, i) => ({ run_id: docs[i]?.run_id ?? "", ...e }));
  }

  // ---------- Outgoing webhooks ----------

  /** The deliveries a change of a run leaves for the subscriptions that ask for it */
  private async queueDeliveries(session: ClientSession, before: RunDoc, event: NewEvent, set: Record<string, unknown>, ts: string): Promise<void> {
    const to = event.status;
    if (to === undefined) return;
    const kinds: WebhookEvent[] = [];
    if (TERMINAL.has(to)) {
      kinds.push("run.finished");
      if (to === "failed") kinds.push("run.failed");
      if (event.outcome === "escalated") kinds.push("run.escalated");
    } else if (to === "waiting_approval") kinds.push("run.waiting_approval");
    if (kinds.length === 0) return;
    const subs = await this.webhookSubs.find({}, { session }).toArray();
    if (subs.length === 0) return;
    const run = webhookRun({ ...before, ...set } as RunDoc);
    const docs: DeliveryDoc[] = [];
    // Due by the database's clock, by which every process claims it
    const due = this.clock.iso();
    for (const sub of subs) {
      if (sub.agents.length > 0 && !sub.agents.includes(before.agent)) continue;
      for (const kind of kinds) {
        if (!sub.events.includes(kind)) continue;
        const id = uuidv7();
        docs.push({ _id: id, webhook_id: sub._id, event: kind, run_id: before.run_id, agent: before.agent, payload: JSON.stringify({ id, event: kind, created_at: ts, run }), state: "pending", created_at: ts, next_at: due, attempts: [] });
      }
    }
    if (docs.length > 0) await this.deliveries.insertMany(docs, { session });
  }

  async createWebhook(w: { id: string; url: string; events: WebhookEvent[]; agents: string[]; description: string; secret: Sealed; secret_prefix: string }): Promise<WebhookRow> {
    const doc: WebhookSubDoc = { _id: w.id, url: w.url, events: [...w.events], agents: [...w.agents], description: w.description, secret: w.secret, secret_prefix: w.secret_prefix, created_at: new Date().toISOString() };
    await this.webhookSubs.insertOne(doc);
    return toWebhookRow(doc);
  }

  async listWebhooks(): Promise<WebhookRow[]> {
    const rows = (await this.webhookSubs.find({}).sort({ created_at: 1, _id: 1 }).toArray()).map(toWebhookRow);
    if (rows.length === 0) return rows;
    // The newest delivery of each, for the dot in the list
    const last = await this.deliveries.aggregate<{ _id: string; state: string; at: string; attempts: DeliveryAttempt[] }>(newestDeliveries(rows.map((r) => r.id))).toArray();
    const byId = new Map(last.map((l) => [l._id, l]));
    return rows.map((r) => {
      const l = byId.get(r.id);
      return l ? { ...r, last_delivery: { state: l.state, at: l.at, status: l.attempts.at(-1)?.status ?? null } } : r;
    });
  }

  async updateWebhook(id: string, change: { url?: string; events?: WebhookEvent[]; agents?: string[]; description?: string }): Promise<WebhookRow | null> {
    const set: Partial<WebhookSubDoc> = {};
    if (change.url !== undefined) set.url = change.url;
    if (change.events !== undefined) set.events = [...change.events];
    if (change.agents !== undefined) set.agents = [...change.agents];
    if (change.description !== undefined) set.description = change.description;
    const doc = await this.webhookSubs.findOneAndUpdate({ _id: id }, { $set: set }, { returnDocument: "after" });
    return doc ? toWebhookRow(doc) : null;
  }

  async getWebhook(id: string): Promise<(WebhookRow & { secret: Sealed }) | null> {
    const doc = await this.webhookSubs.findOne({ _id: id });
    return doc ? { ...toWebhookRow(doc), secret: doc.secret } : null;
  }

  async deleteWebhook(id: string): Promise<boolean> {
    const res = await this.webhookSubs.deleteOne({ _id: id });
    if (res.deletedCount === 0) return false;
    await this.deliveries.updateMany({ webhook_id: id, state: "pending" }, { $set: { state: "cancelled", done_at: new Date() }, $unset: { owner: "", lease_until: "" } });
    return true;
  }

  async addDelivery(d: { webhook_id: string; event: DeliveryRow["event"]; body: (id: string) => string; owner?: string; leaseMs?: number }): Promise<DeliveryRow & { payload: string }> {
    // Due and leased by the database's clock, by which every process claims it
    const ts = this.clock.iso();
    const id = uuidv7();
    const doc: DeliveryDoc = {
      _id: id,
      webhook_id: d.webhook_id,
      event: d.event,
      run_id: null,
      agent: null,
      payload: d.body(id),
      state: "pending",
      created_at: ts,
      next_at: ts,
      attempts: [],
      ...(d.owner ? { owner: d.owner, lease_until: new Date(this.clock.now() + (d.leaseMs ?? 60_000)).toISOString() } : {}),
    };
    await this.deliveries.insertOne(doc);
    return { ...toDeliveryRow(doc), payload: doc.payload };
  }

  async claimDeliveries(owner: string, limit: number, leaseMs: number, skip: { webhooks?: readonly string[] } = {}): Promise<Array<DeliveryRow & { payload: string }>> {
    const out: Array<DeliveryRow & { payload: string }> = [];
    // A process whose clock is too far from the database's takes no delivery: another one does
    if (this.clock.blocked()) return out;
    // The lease of a delivery by the database's clock, as every process reads it
    const now = this.clock.iso();
    const until = new Date(this.clock.now() + leaseMs).toISOString();
    for (let i = 0; i < limit; i++) {
      const doc = await this.deliveries.findOneAndUpdate(
        {
          state: "pending",
          next_at: { $lte: now },
          $or: [{ lease_until: { $exists: false } }, { lease_until: { $lt: now } }],
          ...(skip.webhooks && skip.webhooks.length > 0 ? { webhook_id: { $nin: [...skip.webhooks] } } : {}),
        },
        { $set: { owner, lease_until: until } },
        { sort: { next_at: 1, _id: 1 }, returnDocument: "after" },
      );
      if (!doc) break;
      out.push({ ...toDeliveryRow(doc), payload: doc.payload });
    }
    return out;
  }

  async finishDelivery(id: string, owner: string, attempt: DeliveryAttempt, next: { delivered: true } | { retry_at: string } | { failed: true }): Promise<void> {
    const set: Record<string, unknown> =
      "delivered" in next ? { state: "delivered", delivered_at: attempt.at, done_at: new Date() } : "failed" in next ? { state: "failed", done_at: new Date() } : { next_at: next.retry_at };
    await this.deliveries.updateOne(
      { _id: id, owner, state: "pending" },
      { $push: { attempts: { $each: [{ ...attempt, ...(attempt.error ? { error: attempt.error.slice(0, 300) } : {}) }], $slice: -20 } }, $set: set, $unset: { owner: "", lease_until: "" } },
    );
  }

  async listDeliveries(filter: { webhook?: string; state?: DeliveryRow["state"]; limit: number; before?: string }): Promise<DeliveryRow[]> {
    const query: Filter<DeliveryDoc> = {};
    if (filter.webhook) query.webhook_id = filter.webhook;
    if (filter.state) query.state = filter.state;
    if (filter.before) query._id = { $lt: filter.before };
    return (await this.deliveries.find(query, { projection: { payload: 0 } }).sort({ _id: -1 }).limit(filter.limit).toArray()).map(toDeliveryRow);
  }

  // ---------- Changes as they happen ----------

  watch(sink: ChangeSink): ChangeWatch {
    const rows = [...ROW_TYPES];
    const events = this.follow(
      "events",
      this.events,
      [
        { $match: { operationType: "insert" } },
        // Lean: the head of the event and its rows for the view, never its data (a model answer can be megabytes)
        {
          $project: {
            operationType: 1,
            "fullDocument.run_id": 1,
            "fullDocument.seq": 1,
            "fullDocument.thread_id": 1,
            "fullDocument.type": 1,
            "fullDocument.ts": 1,
            "fullDocument.rows": 1,
          },
        },
      ],
      {},
      (change) => {
        const d = change.fullDocument as Partial<EventDoc> | undefined;
        if (!d?.run_id || typeof d.seq !== "number" || !d.type) return;
        const head: EventHead = {
          run_id: d.run_id,
          seq: d.seq,
          thread_id: d.thread_id ?? MAIN_THREAD,
          type: d.type,
          ts: d.ts ?? "",
          // Kinds without rows have none; a kind with rows always brings them
          rows: d.rows ?? (rows.includes(d.type) ? null : []),
        };
        sink.event(head);
      },
      sink,
    );
    const runs = this.follow(
      "runs",
      this.runs,
      [
        // A new run, or a change of its status or current: those count up its rev
        { $match: { $or: [{ operationType: "insert" }, { operationType: "update", "updateDescription.updatedFields.rev": { $exists: true } }] } },
        {
          $project: {
            updateDescription: 0,
            ns: 0,
            documentKey: 0,
            "fullDocument._id": 0,
            "fullDocument.epoch": 0,
            "fullDocument.owner": 0,
            "fullDocument.resumes": 0,
            "fullDocument.thread_keys": 0,
            "fullDocument.message_seq": 0,
            "fullDocument.threads": 0,
          },
        },
      ],
      { fullDocument: "updateLookup" },
      (change) => {
        const d = change.fullDocument as RunDoc | null | undefined;
        if (d?.run_id) sink.run(toRunRow(d));
      },
      sink,
    );
    return {
      ready: Promise.all([events.ready, runs.ready]).then(() => undefined),
      close: async () => {
        await Promise.all([events.close(), runs.close()]);
      },
    };
  }

  /**
   * One change stream that keeps going: after an error it opens again where it
   * was (its resume token, which the driver moves on even while nothing
   * matches), waiting longer each time; when the database no longer has that
   * place, it starts from now. Whenever a stream after the first opens without
   * a place, changes may be missed: the sink is told to reset once the new
   * stream is open on the server, so whoever reads anew then misses nothing
   * (told at the error instead, it would lose what came until the stream
   * opened again).
   */
  private follow<T extends Document>(
    name: string,
    coll: Collection<T>,
    pipeline: Document[],
    options: ChangeStreamOptions,
    onChange: (change: Document) => void,
    sink: ChangeSink,
  ): { ready: Promise<void>; close(): Promise<void> } {
    let token: ResumeToken | undefined;
    let stream: ChangeStream<T> | null = null;
    let closed = false;
    let wake: (() => void) | null = null;
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => (markReady = resolve));
    const handle = (change: Document): void => {
      token = change._id as ResumeToken;
      try {
        onChange(change);
      } catch (err) {
        // One odd change must not stop the stream
        console.error(`[changes] ${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    const loop = async (): Promise<void> => {
      let backoff = 1_000;
      // Whether anyone may rely on the stream yet: from the first open, or the first failure to open
      let promised = false;
      while (!closed) {
        try {
          const from = token;
          stream = coll.watch(pipeline, { ...options, ...(from ? { startAfter: from } : {}) });
          // tryNext opens the cursor on the server: from here on nothing committed is missed
          const first = await stream.tryNext();
          if (promised && !from) sink.reset();
          markReady();
          promised = true;
          backoff = 1_000;
          if (first) handle(first);
          else if (stream.resumeToken) token = stream.resumeToken as ResumeToken;
          while (!closed) handle(await stream.next());
        } catch (err) {
          markReady();
          promised = true;
          if (closed) break;
          // Where the stream was, also after a quiet time without a matching change
          if (stream?.resumeToken) token = stream.resumeToken as ResumeToken;
          const code = err instanceof MongoServerError ? err.code : undefined;
          // The place is gone (oplog moved on, token unknown): from now, and whoever follows reads anew once it is open
          if (code === 260 || code === 280 || code === 286) token = undefined;
          console.error(`[changes] ${name}: ${err instanceof Error ? err.message : String(err)}; neuer Versuch in ${backoff / 1000} s`);
          await stream?.close().catch(() => undefined);
          stream = null;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, backoff);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          wake = null;
          backoff = Math.min(backoff * 2, 30_000);
        }
      }
    };
    const running = loop();
    return {
      ready,
      close: async () => {
        closed = true;
        wake?.();
        await stream?.close().catch(() => undefined);
        await running;
      },
    };
  }

  // ---------- Self-scheduled runs ----------

  async createSchedule(
    s: NewSchedule,
    run: { runId: string; epoch: number },
    max: number,
    event: ScheduleCreatedData,
  ): Promise<{ created: ScheduleRow; event: StoredEvent } | { existing: ScheduleRow } | { full: number }> {
    const ts = new Date().toISOString();
    try {
      return await this.tx(async (session) => {
        // Once per call: a resumed run that made it before its result was written gets it again
        const before = await this.schedules.findOne({ run_id: run.runId, call_id: s.call_id }, { session });
        if (before) return { existing: toScheduleRow(before) };
        const owner = await this.runs.findOne({ run_id: run.runId }, { session, projection: { epoch: 1, no: 1 } });
        if (!owner || owner.epoch !== run.epoch) throw new LeaseLost(run.runId, run.epoch);
        // An agent's schedules are counted one transaction at a time: two runs at once cannot both make the last one allowed
        await this.nextSeq(`schedules:${s.agent}`, session);
        const open = await this.schedules.countDocuments({ agent: s.agent, state: "active" }, { session });
        if (open >= max) return { full: open };
        const { id, ...fields } = s;
        const doc: ScheduleDoc = { _id: id, ...fields, run_no: owner.no ?? null, runs: 0, messages: 0, skipped: 0, state: "active" };
        await this.schedules.insertOne(doc, { session });
        const { seq } = await this.appendIn(session, run.runId, run.epoch, { type: "schedule.created", data: event }, ts, undefined);
        const stored: StoredEvent = { run_id: run.runId, seq, thread_id: MAIN_THREAD, epoch: run.epoch, type: "schedule.created", ts, data: event };
        return { created: toScheduleRow(doc), event: stored };
      });
    } catch (err) {
      // The same call twice at once (a takeover meeting the old worker): the one that came first counts
      if (err instanceof MongoServerError && err.code === 11000) {
        const again = await this.schedules.findOne({ run_id: run.runId, call_id: s.call_id });
        if (again) return { existing: toScheduleRow(again) };
      }
      throw err;
    }
  }

  async cancelOwnSchedule(
    id: string,
    run: { runId: string; epoch: number; callId: string; agent: string },
  ): Promise<{ cancelled: ScheduleRow; event?: StoredEvent } | { ended: ScheduleRow } | null> {
    const ts = new Date().toISOString();
    return this.tx(async (session) => {
      const doc = await this.schedules.findOne({ _id: id, agent: run.agent }, { session });
      if (!doc) return null;
      if (doc.state !== "active") {
        // Ended by this very call before (a resumed run): answered as then, without a second event
        if (doc.end_reason === "cancelled_by_agent" && doc.ended_run === run.runId && doc.end_call === run.callId) return { cancelled: toScheduleRow(doc) };
        return { ended: toScheduleRow(doc) };
      }
      const owner = await this.runs.findOne({ run_id: run.runId }, { session, projection: { epoch: 1 } });
      if (!owner || owner.epoch !== run.epoch) throw new LeaseLost(run.runId, run.epoch);
      const set = { state: "ended" as const, end_reason: "cancelled_by_agent" as const, ended_at: ts, next_at: null, ended_run: run.runId, end_call: run.callId };
      await this.schedules.updateOne({ _id: id, state: "active" }, { $set: set }, { session });
      const data: ScheduleCancelledData = { schedule_id: id, call_id: run.callId, runs: doc.runs, messages: doc.messages };
      const { seq } = await this.appendIn(session, run.runId, run.epoch, { type: "schedule.cancelled", data }, ts, undefined);
      return {
        cancelled: toScheduleRow({ ...doc, ...set }),
        event: { run_id: run.runId, seq, thread_id: MAIN_THREAD, epoch: run.epoch, type: "schedule.cancelled", ts, data },
      };
    });
  }

  async cancelSchedule(id: string, by: SaveOrigin): Promise<{ schedule: ScheduleRow; cancelled: boolean } | null> {
    const ts = new Date().toISOString();
    const doc = await this.schedules.findOneAndUpdate(
      { _id: id, state: "active" },
      { $set: { state: "ended", end_reason: "cancelled", ended_at: ts, next_at: null, by } },
      { returnDocument: "after" },
    );
    if (doc) return { schedule: toScheduleRow(doc), cancelled: true };
    const now = await this.schedules.findOne({ _id: id });
    return now ? { schedule: toScheduleRow(now), cancelled: false } : null;
  }

  async endSchedules(agent: string, reason: ScheduleEndReason): Promise<number> {
    const ts = new Date().toISOString();
    const res = await this.schedules.updateMany({ agent, state: "active" }, { $set: { state: "ended", end_reason: reason, ended_at: ts, next_at: null } });
    return res.modifiedCount;
  }

  async getSchedule(id: string): Promise<ScheduleRow | null> {
    const doc = await this.schedules.findOne({ _id: id });
    return doc ? toScheduleRow(doc) : null;
  }

  async listSchedules(filter: { agent?: string; agents?: readonly string[]; state?: ScheduleState; run_id?: string }, limit: number, before?: string): Promise<ScheduleRow[]> {
    const query: Filter<ScheduleDoc> = {
      ...(filter.agents !== undefined ? { agent: { $in: [...filter.agents] } } : {}),
      ...(filter.agent !== undefined ? { agent: filter.agents === undefined || filter.agents.includes(filter.agent) ? filter.agent : { $in: [] } } : {}),
      ...(filter.state !== undefined ? { state: filter.state } : {}),
      ...(filter.run_id !== undefined ? { run_id: filter.run_id } : {}),
      ...(before !== undefined ? { _id: { $lt: before } } : {}),
    };
    return (await this.schedules.find(query).sort({ _id: -1 }).limit(limit).toArray()).map(toScheduleRow);
  }

  async dueSchedules(now: string, limit: number): Promise<ScheduleRow[]> {
    return (await this.schedules.find({ state: "active", next_at: { $lte: now } }).sort({ next_at: 1 }).limit(limit).toArray()).map(toScheduleRow);
  }

  async fireSchedule(id: string, f: ScheduleFire): Promise<ScheduleFired | null> {
    const ts = new Date().toISOString();
    try {
      return await this.tx(async (session) => {
        // Exactly once: only while the schedule is open and still due at this occurrence
        const due = { _id: id, state: "active" as const, next_at: f.due };
        const s = await this.schedules.findOne(due, { session });
        if (!s) return null;
        const ended = (reason: ScheduleEndReason) => ({ state: "ended" as const, end_reason: reason, ended_at: ts, next_at: null });
        if (f.action.kind === "end") {
          await this.schedules.updateOne(due, { $set: { ...ended(f.action.reason), last_at: f.due } }, { session });
          return { kind: "ended" as const, reason: f.action.reason };
        }
        const moved = f.end !== undefined || f.next === null ? ended(f.end ?? "expired") : { next_at: f.next };
        if (f.action.kind === "skip") {
          await this.schedules.updateOne(due, { $set: { ...moved, last_at: f.due, last_skip: { at: f.due, reason: f.action.reason } }, $inc: { skipped: 1 } }, { session });
          return { kind: "skipped" as const, reason: f.action.reason };
        }
        // Into the run that made the schedule while it is open, on the join_running way: it reads the occurrence
        // before its next model request, and a sleeping one wakes for it
        const creator = await this.runs.findOne({ run_id: s.run_id, mode: "agent", status: { $in: OPEN } }, { session, projection: { status: 1, epoch: 1 } });
        if (creator) {
          const updated = await this.runs.findOneAndUpdate(
            { run_id: s.run_id, status: { $in: OPEN } },
            { $inc: { pending_messages: 1, message_seq: 1 } },
            { session, returnDocument: "after", projection: { message_seq: 1 } },
          );
          if (updated) {
            const r = f.action.run;
            await this.schedules.updateOne(due, { $set: { ...moved, last_at: f.due }, $inc: { messages: 1 } }, { session });
            await this.runMessages.insertOne(
              {
                _id: `sch:${id}:${f.due}`,
                run_id: s.run_id,
                n: updated.message_seq ?? 1,
                at: ts,
                from: f.action.message.from,
                kind: "schedule",
                text: f.action.message.text,
                schedule_id: id,
                occurrence: f.due,
                // The run it starts instead, should the run end without reading it
                start: { item: JSON.stringify(r.item), skill: r.skill, agent_version: r.agentVersion, ...(r.overlapSkip ? { overlap_skip: true as const } : {}) },
              },
              { session },
            );
            const status = fromLegacyStatus(creator.status)?.status ?? creator.status;
            // Who woke it is a fixed label, as with an item that joins: the task stands only in the data block
            const woke = status === "waiting" && (await this.wakeIn(session, s.run_id, creator.epoch, "message", ts, `Zeitplan ${id}`));
            return { kind: "message" as const, run_id: s.run_id, woke };
          }
        }
        // A run of its own, of the trigger that made the schedule
        const r = f.action.run;
        await this.schedules.updateOne(due, { $set: { ...moved, last_at: f.due }, $inc: { runs: 1 } }, { session });
        await this.scheduleRun(session, s, r, ts);
        return { kind: "run" as const, run_id: r.runId };
      });
    } catch (err) {
      // The occurrence's item or run is there already: it was handled
      if (err instanceof MongoServerError && err.code === 11000) return null;
      throw err;
    }
  }

  /** A run an occurrence starts, queued: its item into the inbox, routed to this run alone, in the transaction */
  private async scheduleRun(session: ClientSession, s: ScheduleDoc, r: { runId: string; item: IncomingItem; skill: string; agentVersion: number }, ts: string): Promise<void> {
    await this.db
      .collection<Document & { _id: string }>("inbox")
      .insertOne({ _id: r.item.id, source: r.item.source, kind: r.item.kind, received_at: ts, routed_at: ts, runs: [r.runId], head: headOf(r.item), item: JSON.stringify(r.item) }, { session });
    await this.routes.insertOne({ _id: routeId(r.item.id, s.agent), kind: "run", run_id: r.runId, at: ts }, { session });
    const doc = newRunDoc(
      { runId: r.runId, skill: r.skill, agent: s.agent, trigger: s.trigger, agentVersion: r.agentVersion, source: r.item.source, itemId: r.item.id, subject: r.item.payload.subject, mode: "agent", attempt: 1 },
      ts,
    );
    doc.schedule_id = s._id;
    doc.no = await this.nextSeq("runs", session);
    await this.runs.insertOne(doc, { session });
    await this.events.insertOne(
      { run_id: r.runId, seq: 1, thread_id: MAIN_THREAD, epoch: 0, type: "run.status", ts, data: JSON.stringify({ from: null, to: "queued" }) },
      { session },
    );
  }

  async hasUnreadOccurrence(runId: string, scheduleId: string): Promise<boolean> {
    return (await this.runMessages.findOne({ run_id: runId, schedule_id: scheduleId, taken_at: { $exists: false } }, { projection: { _id: 1 } })) !== null;
  }

  async scheduleRuns(id: string, limit: number): Promise<RunRow[]> {
    return (await this.runs.find({ schedule_id: id }, RUN_ROW).sort({ ts_start: -1, run_id: -1 }).limit(limit).toArray()).map(toRunRow);
  }

  // ---------- Escalations ----------

  async insertEscalation(skill: string, messageId: string, subject: string, reason: string): Promise<number> {
    const id = await this.nextSeq("escalations");
    await this.escalations.insertOne({
      id,
      ts: new Date().toISOString(),
      skill,
      message_id: messageId,
      subject,
      reason,
      resolved: 0,
    });
    return id;
  }

  async listEscalations(onlyOpen = true): Promise<EscalationRow[]> {
    return this.escalations
      .find(onlyOpen ? { resolved: 0 } : {}, WITHOUT_ID)
      .sort({ id: -1 })
      .toArray();
  }

  async resolveEscalation(id: number, by = "", note?: string): Promise<{ escalation: EscalationRow; already: boolean } | null> {
    const ts = new Date().toISOString();
    return this.tx(async (session) => {
      const esc = await this.escalations.findOne({ id }, { session, projection: { _id: 0 } });
      if (!esc) return null;
      if (esc.resolved === 1) return { escalation: esc, already: true };
      const set = { resolved: 1 as const, resolved_at: ts, ...(by ? { resolved_by: by } : {}), ...(note ? { note } : {}) };
      await this.escalations.updateOne({ id, resolved: 0 }, { $set: set }, { session });
      // Into the log of its run, with the run's epoch: the run has ended, its log is the audit
      if (esc.run_id) {
        const run = await this.runs.findOne({ run_id: esc.run_id }, { session, projection: { epoch: 1 } });
        if (run) {
          const data: EscalationResolvedData = { escalation_id: id, by: by || "?", ...(note ? { note } : {}) };
          await this.appendIn(session, esc.run_id, run.epoch, { type: "escalation.resolved", data }, ts, undefined);
          // rev too: the change stream of the runs tells every process's views
          await this.runs.updateOne({ run_id: esc.run_id }, { $set: { escalation_resolved: true }, $inc: { rev: 1 } }, { session });
        }
      }
      return { escalation: { ...esc, ...set }, already: false };
    });
  }

  // ---------- Webhook queue ----------

  async pushWebhookItem(item: WebhookItemRow): Promise<void> {
    const { id, ...rest } = item;
    try {
      // $setOnInsert: an ID that already exists stays as it was — the first submission counts.
      await this.webhookItems.updateOne({ _id: id }, { $setOnInsert: rest }, { upsert: true });
    } catch (err) {
      // Two simultaneous submissions of the same ID: one wins, the other is a duplicate
      if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
    }
  }

  async peekWebhookItems(names: readonly string[] | undefined, limit: number): Promise<WebhookItemRow[]> {
    const docs = await this.webhookItems
      .find(names ? { name: { $in: [...names] } } : {})
      .sort({ ts: 1, _id: 1 })
      .limit(Math.max(1, Math.min(limit, MAX_DRAIN)))
      .toArray();
    return docs.map(({ _id, ...rest }) => ({ id: _id, ...rest }));
  }

  async removeWebhookItems(ids: readonly string[]): Promise<void> {
    if (ids.length > 0) await this.webhookItems.deleteMany({ _id: { $in: [...ids] } });
  }

  async countWebhookItems(): Promise<number> {
    return this.webhookItems.countDocuments({});
  }

  // ---------- Overview ----------

  async stats(agents?: readonly string[]): Promise<StoreStats> {
    const today = new Date().toISOString().slice(0, 10);
    if (agents) {
      // What a token limited to groups reaches: the items, escalations and runs of its agents
      const of = { $in: [...agents] };
      const [processed, escalationsOpen, runsTotal, runsRunning, runsToday] = await Promise.all([
        this.processed.countDocuments({ skill: of }),
        this.escalations.countDocuments({ resolved: 0, agent: of }),
        this.runs.countDocuments({ agent: of }),
        this.runs.countDocuments({ agent: of, status: "running" }),
        this.runs.countDocuments({ agent: of, ts_start: { $gte: today } }),
      ]);
      return { processed, events: null, escalationsOpen, webhookQueue: null, runsTotal, runsRunning, runsToday };
    }
    const [processed, events, escalationsOpen, webhookQueue, runsTotal, runsRunning, runsToday] = await Promise.all([
      this.processed.countDocuments({}),
      this.events.countDocuments({}),
      this.escalations.countDocuments({ resolved: 0 }),
      this.webhookItems.countDocuments({}),
      this.runs.countDocuments({}),
      this.runs.countDocuments({ status: "running" }),
      this.runs.countDocuments({ ts_start: { $gte: today } }),
    ]);
    return { processed, events, escalationsOpen, webhookQueue, runsTotal, runsRunning, runsToday };
  }
}
