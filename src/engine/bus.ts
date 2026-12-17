// Runtime event bus: one place where everything that happens during a
// pass converges — poll, run, tool step, escalation.
//
// Why it exists: until now the state of a run was only visible after the fact
// (events in the store, text on stdout). Anyone who wants to watch live (web UI,
// `ergando watch`) needs the events at the moment they occur.
// The bus is deliberately a pure in-process dispatcher without persistence: the
// source of truth is still the database, the bus is just the fast way to it.

import { EventEmitter } from "node:events";
import type { RunEventType, StoredRow } from "../core/run-log.js";
import type { RunRow } from "../core/store.js";
import type { EventStatus } from "../core/types.js";
import type { RowLine } from "../core/row-lines.js";

/** Event types. The names go over the wire 1:1 as the SSE `event:` field. */
export type BusEventType =
  | "poll:start"
  | "poll:end"
  | "run:start"
  | "run:tool"
  | "run:end"
  | "run:changed"
  | "run:event"
  | "run:state"
  | "stream:reset"
  | "escalation"
  | "sources:refresh"
  | "log";

export interface BusEventBase {
  /** ISO-8601, set on publish */
  ts: string;
}

export interface PollStartEvent extends BusEventBase {
  reason: string;
  jobId: string;
  onlyAgent?: string;
  /** A pass for news (reason idle): the sources it collects from */
  sources?: string[];
}

export interface PollEndEvent extends BusEventBase {
  jobId: string;
  /** Runs the pass worked itself (none in the daemon: its pool of workers works them beside the pass) */
  runs: number;
  /** Runs the pass queued: new items for the agents whose triggers they match */
  queued: number;
  items: number;
  /**
   * The sources that delivered items in this pass, missing when none did (with several core processes a timed
   * pass collects only the sources whose lease its process holds; the global stream says which process told it)
   */
  sources?: string[];
  byStatus: Record<string, number>;
  /** ISO-8601 of the next scheduled poll (if the scheduler is running) */
  nextPollAt?: string;
  error?: string;
}

export interface RunStartEvent extends BusEventBase {
  runId: string;
  agent: string;
  skill: string;
  source: string;
  itemId: string;
  subject: string;
  mode: "fast_path" | "agent";
}

export interface RunToolEvent extends BusEventBase {
  runId: string;
  skill: string;
  tool: string;
  status: EventStatus;
  detail: string;
  /** The row's words as a code: the stream says them in the language its client asked for */
  line?: RowLine;
}

export interface RunEndEvent extends BusEventBase {
  runId: string;
  skill: string;
  status: EventStatus;
  toolCalls: number;
  detail: string;
}

/**
 * A run changed without a worker of this process telling:
 * cancelled from the queue, decided on, a message for it. Live views read it anew.
 */
export interface RunChangedEvent extends BusEventBase {
  runId: string;
  /** Its status now */
  status: string;
  /** answered: a human answered its question, or the question's deadline came */
  why: "cancelled" | "decided" | "message" | "woken" | "escalation_resolved" | "answered";
}

/**
 * A new event in a run's log, from the change stream: written by any
 * process, told once it is committed. Only the run's live stream reads it; the
 * global stream does not pass it on.
 */
export interface RunLoggedEvent extends BusEventBase {
  runId: string;
  seq: number;
  type: RunEventType;
  thread: string;
  /** When it was written (ISO-8601) */
  at: string;
  /** Its rows for the view (none for kinds without rows); null: read them from the store (an older event) */
  rows: StoredRow[] | null;
}

/** A run that is new, or whose status or current changed (its rev went up), from the change stream */
export interface RunStateEvent extends BusEventBase {
  run: RunRow;
}

/** A change stream lost its place: changes may be missing, whoever follows reads anew */
export type StreamResetEvent = BusEventBase;

export interface EscalationEvent extends BusEventBase {
  escalationId: number;
  skill: string;
  subject: string;
  reason: string;
}

export interface SourcesRefreshEvent extends BusEventBase {
  added: string[];
  removed: string[];
  errors: string[];
}

export interface LogEvent extends BusEventBase {
  line: string;
}

export interface BusEventMap {
  "poll:start": PollStartEvent;
  "poll:end": PollEndEvent;
  "run:start": RunStartEvent;
  "run:tool": RunToolEvent;
  "run:end": RunEndEvent;
  "run:changed": RunChangedEvent;
  "run:event": RunLoggedEvent;
  "run:state": RunStateEvent;
  "stream:reset": StreamResetEvent;
  escalation: EscalationEvent;
  "sources:refresh": SourcesRefreshEvent;
  log: LogEvent;
}

/** An event as it arrives at the subscriber (type + payload). */
export type BusEnvelope = {
  [K in BusEventType]: { type: K; data: BusEventMap[K] };
}[BusEventType];

export type BusListener = (envelope: BusEnvelope) => void;

/**
 * Typed dispatcher. `emit` adds the timestamp, `subscribe` receives
 * every event as an envelope — so an SSE endpoint can pass everything on
 * without subscribing to each type individually.
 */
export class EventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    // The bus must never be the reason the daemon dies: a subscriber
    // that throws is isolated (see emit()). Even so, a generous limit so that
    // many open SSE connections do not produce a warning.
    this.emitter.setMaxListeners(0);
  }

  emit<K extends BusEventType>(type: K, data: Omit<BusEventMap[K], "ts">): void {
    // The cast is safe because type and data come from the same generic
    // signature; TypeScript cannot track the coupling through K here.
    const envelope = {
      type,
      data: { ...data, ts: new Date().toISOString() },
    } as unknown as BusEnvelope;
    for (const listener of this.emitter.listeners("event") as BusListener[]) {
      try {
        listener(envelope);
      } catch {
        // A broken subscriber (e.g. an aborted SSE connection) must not
        // abort the pass.
      }
    }
  }

  /** Subscribes; the return value unsubscribes again (idempotent). */
  subscribe(listener: BusListener): () => void {
    this.emitter.on("event", listener);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.emitter.off("event", listener);
    };
  }

  /** Number of active subscribers (for /api/stats and tests). */
  get subscriberCount(): number {
    return this.emitter.listenerCount("event");
  }
}
