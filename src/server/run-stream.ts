// Follows one run for its live stream: what GET /api/runs/:id/stream
// hands out, without the HTTP around it, so it can be tested on its own.
//
// The order is what keeps it exact: first subscribe to the bus and keep what
// comes, then hand out what the log has after the client's last number, then
// what came meanwhile, never twice and always in the order of the log. Every
// step runs in one queue, one after the other. An event that does not follow
// the last one handed out (a gap: a change stream that restarted, a bus event
// lost) or whose data lies in a file is read from the store instead of the bus.
// Rows only: a model request and the like show as none and only move the
// position on, so the client's Last-Event-ID can be any number of the log.
// With a thread only that thread's rows go out; the events of
// the others move the position on as events without rows do, also those the
// store passes over when it reads only the thread's events.
// The rows come as the store keeps them beside each event: following a run
// never loads its events' data.

import { expandRows, TERMINAL, type ActivityRow } from "../core/run-log.js";
import type { RunRow, StateStore } from "../core/store.js";
import type { EventBus, RunLoggedEvent } from "../engine/bus.js";

/** Events read from the store at a time */
const PAGE = 200;

export interface RunStreamOut {
  /** The rows of one event, under its number (the SSE id); events without rows are not handed out */
  activity(seq: number, rows: ActivityRow[]): void;
  /** The run as it is now: first right away, then after every change of status or current (its rev) */
  run(row: RunRow): void;
  /** The run has ended and everything up to its last event is out */
  end(row: RunRow): void;
  /** Something failed while following: the stream ends, the client connects again */
  fail(err: unknown): void;
  /**
   * Resolves once the reader has taken what waits for it:
   * the log goes out page by page, so a reader that reads nothing holds one
   * page in the server's memory, not the whole log
   */
  ready?(): Promise<void>;
}

export interface RunFollower {
  /** Looks again without a change from the bus (the heartbeat): what the change stream may have missed */
  check(): void;
  stop(): void;
}

export function followRun(
  deps: { store: Pick<StateStore, "getRun" | "activityAfter">; bus: EventBus },
  runId: string,
  after: number,
  out: RunStreamOut,
  opts: { thread?: string } = {},
): RunFollower {
  const { store, bus } = deps;
  const thread = opts.thread;
  /** The highest number handed out (or passed over as a row-less event) */
  let last = after;
  /** The highest rev of the run handed out */
  let rev = -1;
  let stopped = false;
  let ended = false;
  let chain: Promise<void> = Promise.resolve();

  const queue = (job: () => Promise<void>): void => {
    chain = chain.then(async () => {
      if (stopped || ended) return;
      try {
        await job();
      } catch (err) {
        if (stopped) return;
        stopped = true;
        unsubscribe();
        out.fail(err);
      }
    });
  };

  const hand = (seq: number, rows: ActivityRow[]): void => {
    const shown = thread === undefined ? rows : rows.filter((r) => r.thread_id === thread);
    if (shown.length > 0) out.activity(seq, shown);
    last = seq;
  };

  /**
   * Everything the log has after the last number, page by page. `upTo` is a number the run had before the first page
   * was read: everything up to it is in the log by then (a run's number and its event are written together), so once
   * the log has nothing more, the position stands at least there. Following one thread, the store returns only that
   * thread's events, and without this a thread gone quiet would read the run's later events again with every event of
   * the others and every heartbeat. Never a number read after a page: an event of the thread
   * written in between would be passed over.
   */
  const catchUp = async (upTo: number): Promise<void> => {
    for (;;) {
      const page = await store.activityAfter(runId, last, PAGE, thread !== undefined ? { thread } : {});
      for (const ev of page) {
        if (stopped) return;
        if (ev.seq > last) hand(ev.seq, ev.rows);
      }
      if (page.length < PAGE) {
        if (upTo > last) last = upTo;
        return;
      }
      await out.ready?.();
      if (stopped) return;
    }
  };

  const state = async (row: RunRow): Promise<void> => {
    if (row.rev > rev) {
      rev = row.rev;
      out.run(row);
    }
    if (TERMINAL.has(row.status) && !ended) {
      // The end after its last event: whatever the log has up to it goes first
      await catchUp(row.seq);
      if (stopped) return;
      ended = true;
      unsubscribe();
      out.end(row);
    }
  };

  const logged = async (e: RunLoggedEvent): Promise<void> => {
    if (e.seq <= last) return;
    if (e.seq === last + 1 && e.rows !== null) {
      hand(e.seq, expandRows({ seq: e.seq, ts: e.at, thread_id: e.thread, type: e.type }, e.rows));
      return;
    }
    // A gap, or an older event without its rows beside it: the store has it in order, and every event up to it (the
    // change stream tells of committed ones only, and a run's events are written one after the other)
    await catchUp(e.seq);
  };

  /** The run and its log again, as the store has them now */
  const look = async (): Promise<void> => {
    const row = await store.getRun(runId);
    if (!row) throw new Error(`Lauf ${runId} gibt es nicht mehr`);
    if (row.seq > last) await catchUp(row.seq);
    await state(row);
  };

  const unsubscribe = bus.subscribe((env) => {
    if (env.type === "run:event") {
      if (env.data.runId === runId) {
        const data = env.data;
        queue(() => logged(data));
      }
    } else if (env.type === "run:state") {
      if (env.data.run.run_id === runId) {
        const row = env.data.run;
        queue(() => state(row));
      }
    } else if (env.type === "stream:reset") {
      queue(look);
    }
  });

  // Subscribed: now the run as it is (an ended one ends here, after its log), then its log after the client's number
  queue(async () => {
    const row = await store.getRun(runId);
    if (!row) throw new Error(`Lauf ${runId} gibt es nicht`);
    await state(row);
    if (!ended) await catchUp(row.seq);
  });

  return {
    check: () => queue(look),
    stop: () => {
      stopped = true;
      unsubscribe();
    },
  };
}
