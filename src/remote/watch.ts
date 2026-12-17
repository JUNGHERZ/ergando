// Follow live in the terminal: the same events that the web UI shows.
//
// Three uses:
//   ergando watch        → runs until Ctrl+C
//   ergando watch <run>  → follows one run to its end, going on after a break
//   ergando run [agent]  → enqueues and follows exactly this job to the end
//
// With --json each event goes out as one line of JSON (NDJSON) instead, as the
// server sent it; the lines for people show the characters a terminal would act
// on as escapes.

import pc from "picocolors";
import { ApiError, type ErgandoClient } from "./client.js";
import { t } from "./i18n/index.js";
import { visible, visibleDeep } from "./visible.js";

const c = pc;

function color(status: string, text: string): string {
  if (status === "ok") return c.green(text);
  if (status === "error") return c.red(text);
  if (status === "escalated") return c.yellow(text);
  return c.dim(text);
}

/** The time of an event in the terminal's zone */
export function clock(iso: unknown): string {
  const at = typeof iso === "string" && !Number.isNaN(Date.parse(iso)) ? new Date(iso) : new Date();
  const two = (n: number): string => String(n).padStart(2, "0");
  return c.dim(`${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`);
}

/** The zone the times are in, named once when watch begins */
export function terminalZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** The width of the terminal the lines go to; undefined when they go to a pipe or a file */
export function terminalWidth(): number | undefined {
  return process.stdout.isTTY ? process.stdout.columns : undefined;
}

/**
 * A text cut to the room the terminal has left after `used` characters, with
 * "…" at the cut; whole without a width (piped, written to a file).
 */
export function fit(text: string, used: number, width: number | undefined): string {
  if (!width) return text;
  const room = Math.max(20, width - used);
  const chars = Array.from(text);
  return chars.length > room ? `${chars.slice(0, room - 1).join("")}…` : text;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : v === undefined || v === null ? "" : String(v);
}

/** Running only: one waiting for an approval or asleep holds no place */
function isGoing(r: { status?: unknown }): boolean {
  return r.status === undefined || r.status === "running";
}

/** A bus event as a terminal line — or null if there is nothing to show. */
export function formatEvent(type: string, raw: Record<string, unknown>, width = terminalWidth()): string | null {
  const d = visibleDeep(raw);
  switch (type) {
    case "hello": {
      const running = Array.isArray(d.running) ? (d.running as Array<{ status?: unknown }>).filter(isGoing).length : 0;
      return `${clock(d.ts)} ${c.cyan(t("watch.connected"))} — ${t("watch.running", { count: running })}`;
    }
    case "poll:start":
      return `${clock(d.ts)} ${c.blue(`▶ ${t("watch.pass")}`)} ${c.dim(`(${str(d.reason)}, ${t("watch.job", { id: str(d.jobId) })})`)}`;
    case "poll:end": {
      const runs = Number(d.runs ?? 0);
      // Since 0.3.10 the daemon's pool of workers works the runs beside the pass: the pass queues them
      const detail = d.error
        ? c.red(str(d.error))
        : runs > 0 || d.queued === undefined
          ? `${t("watch.runs", { count: runs })} · ${JSON.stringify(d.byStatus ?? {})}`
          : t("watch.queued", { count: Number(d.queued) });
      return `${clock(d.ts)} ${c.blue(`■ ${t("watch.pass_done")}`)} ${detail}`;
    }
    case "run:start": {
      const head = `${str(d.skill)} ${t("watch.starts")} — `;
      return `${clock(d.ts)} ${c.bold(str(d.skill))} ${c.dim(t("watch.starts"))} — ${fit(str(d.subject), 9 + head.length, width)}`;
    }
    case "run:tool":
      return `${clock(d.ts)}   ${color(str(d.status), `↳ ${str(d.tool)}`)} ${c.dim(fit(str(d.detail), 14 + str(d.tool).length, width))}`;
    case "run:end":
      return `${clock(d.ts)} ${c.bold(str(d.skill))} ${color(str(d.status), str(d.status))} ${c.dim(`(${t("watch.steps", { count: Number(d.toolCalls ?? 0) })})`)}`;
    case "run:changed": {
      const why =
        d.why === "cancelled" ? t("watch.why_cancelled") : d.why === "decided" ? t("watch.why_decided") : d.why === "woken" ? t("watch.why_woken") : t("watch.why_message");
      return `${clock(d.ts)} ${c.dim(t("watch.run_changed", { id: str(d.runId).slice(0, 8), why }))}`;
    }
    case "escalation":
      return `${clock(d.ts)} ${c.yellow(`🚨 ${t("watch.escalation")}`)} #${str(d.escalationId)} ${str(d.subject)} — ${c.dim(str(d.reason))}`;
    case "sources:refresh": {
      const errors = Array.isArray(d.errors) ? (d.errors as string[]) : [];
      return errors.length > 0 ? `${clock(d.ts)} ${c.red(t("watch.source_errors"))} ${errors.join(" · ")}` : null;
    }
    case "log":
      return `${clock(d.ts)} ${c.dim(str(d.line))}`;
    default:
      return null;
  }
}

/** A row of a run's activity as a terminal line */
export function formatRow(raw: Record<string, unknown>, width = terminalWidth()): string {
  const row = visibleDeep(raw);
  return `${clock(row.ts)}   ${color(str(row.status), `↳ ${str(row.tool)}`)} ${c.dim(fit(str(row.detail), 14 + str(row.tool).length, width))}`;
}

/** One event of a stream as a line of JSON */
export function eventJson(ev: { type: string; data: Record<string, unknown>; id?: number }): string {
  return JSON.stringify({ type: ev.type, ...(ev.id !== undefined ? { id: ev.id } : {}), data: ev.data });
}

export interface FollowOptions {
  /** Each event as a line of JSON instead of the formatted lines */
  json?: boolean;
  /** Where the notes about a broken connection go (default: print) */
  notice?: (line: string) => void;
  /** Only the rows of this thread of the run (main, t1, t2, …) */
  thread?: string;
}

/**
 * Follows one run to its end: its rows as they are written, its
 * status when it changes. A dropped connection is taken up again after the
 * last row it had (Last-Event-ID), so nothing shows twice and nothing is
 * missing; the terminal says so, waiting longer each time (up to 30 s).
 * Returns how the run ended, or null when the signal aborted first.
 */
export async function followRun(
  client: ErgandoClient,
  runId: string,
  print: (line: string) => void,
  signal: AbortSignal,
  opts: FollowOptions = {},
): Promise<{ status: string; outcome: string | null } | null> {
  const notice = opts.notice ?? print;
  let last: number | undefined;
  let status = "";
  let delay = 1_000;
  for (;;) {
    try {
      const path = `/api/runs/${encodeURIComponent(runId)}/stream${opts.thread !== undefined ? `?thread=${encodeURIComponent(opts.thread)}` : ""}`;
      for await (const ev of client.stream(signal, { path, ...(last !== undefined ? { lastEventId: last } : {}) })) {
        delay = 1_000;
        if (ev.id !== undefined) last = ev.id;
        if (ev.type === "error" && ev.data.code === "unauthorized") throw new ApiError(401, t("error.token_revoked"));
        if (opts.json) {
          print(eventJson(ev));
          if (ev.type === "end") return { status: str(ev.data.status), outcome: ev.data.outcome ? str(ev.data.outcome) : null };
          continue;
        }
        if (ev.type === "activity") {
          for (const row of (ev.data.rows as Array<Record<string, unknown>> | undefined) ?? []) print(formatRow(row));
        } else if (ev.type === "run") {
          const now = str(ev.data.status);
          if (now !== status) {
            status = now;
            print(`${clock(new Date().toISOString())} ${c.bold(t("watch.run_label", { id: visible(runId.slice(0, 8)) }))} ${c.dim(visible(now))}`);
          }
        } else if (ev.type === "end") {
          return { status: str(ev.data.status), outcome: ev.data.outcome ? str(ev.data.outcome) : null };
        }
      }
    } catch (err) {
      if (signal.aborted) return null;
      // Wrong token, unknown run, bad number: trying again changes nothing
      if (err instanceof ApiError && err.status < 500) throw err;
    }
    if (signal.aborted) return null;
    notice(c.dim(t("watch.reconnect", { seconds: delay / 1000 })));
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delay);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
    delay = Math.min(delay * 2, 30_000);
  }
}

/** Runs until the signal aborts (Ctrl+C). */
export async function watch(
  client: ErgandoClient,
  print: (line: string) => void,
  signal: AbortSignal,
  opts: FollowOptions = {},
): Promise<void> {
  for await (const ev of client.stream(signal)) {
    if (opts.json) {
      print(eventJson(ev));
      continue;
    }
    const line = formatEvent(ev.type, ev.data);
    if (line) print(line);
  }
}

export interface JobOutcome {
  /** The job the pass ran as */
  jobId: string;
  runs: number;
  /** Runs the pass queued (the daemon's pool works them beside the pass) */
  queued: number;
  byStatus: Record<string, number>;
  error?: string;
}

/**
 * Enqueues a pass and follows it to the end.
 *
 * The order matters: **listen first, then enqueue.** A pass over an empty
 * mailbox finishes within milliseconds — anyone who enqueues first and opens the
 * stream afterwards misses their own `poll:end` and waits forever.
 */
export async function runAndFollow(
  client: ErgandoClient,
  print: (line: string) => void,
  skill?: string,
  timeoutMs = 10 * 60_000,
): Promise<JobOutcome | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let jobId: string | null = null;
  let enqueueError: unknown = null;
  // poll:end events that arrive before the acknowledgment is in
  const pending: Array<Record<string, unknown>> = [];

  const toOutcome = (id: string, d: Record<string, unknown>): JobOutcome => ({
    jobId: id,
    runs: Number(d.runs ?? 0),
    queued: Number(d.queued ?? 0),
    byStatus: (d.byStatus as Record<string, number>) ?? {},
    ...(d.error ? { error: str(d.error) } : {}),
  });

  // The daemon log lines essentially repeat what the run:* events already say.
  // When following a pass that would be redundant — warnings and errors
  // stay visible, though (the daemon writes its log in German). `watch` still shows everything.
  const isNoise = (type: string, d: Record<string, unknown>): boolean => type === "log" && !/⚠️|Fehler|error/i.test(str(d.line));

  try {
    for await (const ev of client.stream(ac.signal)) {
      const line = isNoise(ev.type, ev.data) ? null : formatEvent(ev.type, ev.data);
      if (line) print(line);

      if (ev.type === "hello" && jobId === null && enqueueError === null) {
        // Someone is listening now — only from here on may the job be created.
        try {
          const receipt = await client.run(skill);
          jobId = receipt.jobId;
          const shown = visible(String(receipt.jobId));
          print(c.dim(receipt.deduped ? t("run.job_deduped", { id: shown }) : t("run.job_queued", { id: shown })));
          const early = pending.find((d) => str(d.jobId) === jobId);
          if (early) return toOutcome(jobId, early);
        } catch (err) {
          enqueueError = err;
          throw err;
        }
        continue;
      }

      if (ev.type === "poll:end") {
        if (jobId === null) pending.push(ev.data);
        else if (str(ev.data.jobId) === jobId) return toOutcome(jobId, ev.data);
      }
    }
    return null;
  } catch (err) {
    if (ac.signal.aborted && enqueueError === null) return null;
    throw err;
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
}
