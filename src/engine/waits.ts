// Waking sleeping runs. A run that went to sleep on a wait
// tool has a wait in `waits`; once it is due, the store wakes the run in one
// transaction (the wait fired, wait.fired in its log, the run back in the
// queue), exactly once even with two processes at it. The pool calls this in
// every round, so a timer fires within its sweep (15 s); after a pause of the
// daemon every due wait fires once, not once per time it was missed.
//
// A watcher (wait.until, part 2) is due for its next check: Ergando makes the
// check itself, without a model — another run has ended, a new mail in the
// run's source matches, a page over https answers as expected. Met, the run
// wakes with the value seen; not yet, the next check comes after `every`; a
// check that fails waits longer each time and wakes the run with
// check_failing after five in a row; the deadline wakes it in any case.
//
// Timers and deadlines cost the database only and fire first; the checks go
// out to pages and mailboxes and may take seconds. The pool makes them beside
// its rounds with a time budget, so a slow page never holds
// up the queue.

import { createHash } from "node:crypto";
import type { RunRow, StateStore } from "../core/store.js";
import type { InboxHead, InboxStore } from "../core/inbox.js";
import { TERMINAL, type WaitCheck, type WaitCursor, type WaitRow } from "../core/run-log.js";
import type { AgentRecord } from "../registry/store.js";
import type { Match } from "../registry/schema.js";
import { effectiveTrigger } from "../registry/narrow.js";
import { guardedGet, urlProblem, type HttpAnswer, type HttpGet } from "../tools/watch-http.js";
import { matchesCriteria } from "./jobs.js";
import type { EventBus } from "./bus.js";
import { expireDueQuestions } from "./questions.js";

/** Failed checks in a row after which the run wakes with check_failing */
export const MAX_CHECK_FAILURES = 5;
/** The longest a failing check waits before the next try */
const MAX_BACKOFF_MS = 3_600_000;
/** How long a check belongs to the process that took it: longer than the slowest check (a command, 60 s) */
export const CHECK_CLAIM_MS = 5 * 60_000;
/** Checks made side by side in one round */
const CHECKS_AT_ONCE = 5;

export interface WakeDeps {
  now?: Date;
  bus?: EventBus;
  log?: (line: string) => void;
  /** For mail checks: the items of the run's source */
  inbox?: Pick<InboxStore, "since">;
  /** For http checks (tests put a fake here) */
  httpGet?: HttpGet;
  /** The run's trigger as saved now: its hosts (one taken away holds at once), its match and its least pause; null: the agent or trigger is gone */
  triggerNow?: (agent: string, trigger: string) => Promise<TriggerNow | null>;
  /** For sandbox checks: runs the command in the agent's sandbox; without it (the local CLI) such a check waits for the daemon */
  sandboxCheck?: (run: RunRow, check: { command: string; network?: "none" | "allowlist" | "public"; allow_hosts?: string[]; vaults?: string[] }) => Promise<CheckOutcome>;
}

/** What a watcher takes from its run's trigger as it is now */
export interface TriggerNow {
  hosts: string[];
  match: Match;
  /** policy.min_check_interval: a raise holds for watchers that exist already */
  minCheckMs: number;
}

/** The trigger of an agent as saved now, read through `getAgent` */
export function triggerOf(getAgent: (name: string) => Promise<AgentRecord | null | undefined>): (agent: string, trigger: string) => Promise<TriggerNow | null> {
  return async (agent, trigger) => {
    const record = await getAgent(agent);
    const tr = record && !record.archived_at ? record.spec.triggers.find((t) => t.id === trigger) : undefined;
    if (!record || !tr) return null;
    const { effective } = effectiveTrigger(record.spec, tr);
    return { hosts: effective.policy.watch_hosts, match: tr.match ?? {}, minCheckMs: effective.policy.min_check_ms };
  };
}

export type CheckOutcome =
  | { met: boolean; observed: string; baseline?: string; cursor?: WaitCursor }
  | { error: string; fatal?: boolean }
  /** Not checked in this process (a sandbox check outside the daemon): no check, no failure, later again */
  | { skip: true };

/** The value at a dotted path of parsed JSON; undefined when there is none */
function at(value: unknown, path: string): unknown {
  let v = value;
  for (const part of path.split(".")) {
    if (v === null || typeof v !== "object") return undefined;
    // Own fields only: "constructor" or "__proto__" are no value of the answer
    if (Array.isArray(v)) v = /^\d+$/.test(part) ? v[Number(part)] : undefined;
    else v = Object.prototype.hasOwnProperty.call(v, part) ? (v as Record<string, unknown>)[part] : undefined;
  }
  return v;
}

/** What an answer says about a check's expectations */
export function evaluate(c: Extract<WaitCheck, { kind: "http" }>, answer: HttpAnswer, baseline: string | undefined): CheckOutcome {
  const seen: string[] = [`Status ${answer.status}`];
  let met = true;
  let expected = false;
  if (c.status !== undefined) {
    expected = true;
    met &&= answer.status === c.status;
  }
  if (c.contains !== undefined) {
    expected = true;
    const has = answer.body.includes(c.contains);
    seen.push(has ? `enthält „${c.contains}“` : `enthält „${c.contains}“ nicht`);
    met &&= has;
  }
  let current: string | undefined;
  if (c.json_path !== undefined) {
    expected = true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(answer.body) as unknown;
    } catch {
      return { error: `Die Antwort ist kein JSON (Status ${answer.status}).` };
    }
    const v = at(parsed, c.json_path);
    current = v === undefined ? "(fehlt)" : JSON.stringify(v).slice(0, 500);
    seen.push(`${c.json_path} = ${current}`);
    if (c.equals !== undefined) met &&= v === c.equals || (v !== undefined && v !== null && String(v) === String(c.equals));
    if (c.greater !== undefined) met &&= typeof v === "number" && v > c.greater;
    if (c.less !== undefined) met &&= typeof v === "number" && v < c.less;
    if (c.equals === undefined && c.greater === undefined && c.less === undefined && !c.changed) met &&= v !== undefined && v !== null;
  }
  let first: string | undefined;
  if (c.changed) {
    expected = true;
    const now = current ?? createHash("sha256").update(answer.body).digest("hex").slice(0, 16);
    if (baseline === undefined) first = now;
    met &&= baseline !== undefined && now !== baseline;
    if (current === undefined) seen.push(baseline === undefined || now === baseline ? "Antwort unverändert" : "Antwort geändert");
  }
  // Without an expectation of its own a page counts when it answers with 2xx
  if (!expected) met = answer.status >= 200 && answer.status < 300;
  return { met, observed: seen.join(" · ").slice(0, 1_000), ...(first !== undefined ? { baseline: first } : {}) };
}

/** Mails a check looks at, at most: a busy source is read on from the cursor in the next check */
const MAIL_PAGE = 200;
const MAIL_PAGES = 5;

async function check(w: WaitRow, run: RunRow | undefined, trigger: TriggerNow | null | undefined, deps: { store: StateStore } & WakeDeps): Promise<CheckOutcome> {
  const c = w.check;
  if (!c) return { error: "Der Wartepunkt hat keine Prüfung.", fatal: true };
  if (!run) return { error: `Den Lauf ${w.run_id} gibt es nicht mehr.`, fatal: true };
  if (c.kind === "run") {
    const other = await deps.store.getRun(c.run_id);
    if (!other) return { error: `Den Lauf ${c.run_id} gibt es nicht.`, fatal: true };
    return { met: TERMINAL.has(other.status), observed: `Lauf ${c.run_id}: ${other.status}${other.outcome ? `/${other.outcome}` : ""}` };
  }
  if (trigger === null) return { error: "Den Agenten oder Trigger gibt es nicht mehr.", fatal: true };
  if (c.kind === "sandbox") {
    // The local CLI runs no sandbox check: it neither counts nor fails, the daemon checks
    if (!deps.sandboxCheck) return { skip: true };
    return deps.sandboxCheck(run, {
      command: c.command,
      ...(c.network ? { network: c.network } : {}),
      ...(c.allow_hosts ? { allow_hosts: c.allow_hosts } : {}),
      ...(c.vaults ? { vaults: c.vaults } : {}),
    });
  }
  if (c.kind === "mail") {
    if (!deps.inbox) return { error: "Keine Inbox zum Prüfen da." };
    // What the watcher asks for, within what the run's trigger takes: a mail its trigger leaves out stays unseen
    const wanted = { unseen_only: false, ...(c.from_contains ? { from_contains: c.from_contains } : {}), ...(c.subject_contains ? { subject_contains: c.subject_contains } : {}) } as Match;
    const taken = trigger ? ({ ...trigger.match, unseen_only: false } as Match) : undefined;
    // On from where the last check stopped, page by page: a busy source holds no mail back behind its first page
    let cursor = w.cursor;
    for (let page = 0; page < MAIL_PAGES; page++) {
      const heads = await deps.inbox.since([run.source], w.created_at, MAIL_PAGE, cursor ? ({ received_at: cursor.received_at, id: cursor.id } as InboxHead) : undefined);
      for (const h of heads) {
        if (h.id === run.item_id || (h.addressee !== undefined && h.addressee !== run.agent)) continue;
        if ((!taken || matchesCriteria(taken, h)) && matchesCriteria(wanted, h)) return { met: true, observed: `Von: ${h.from}\nBetreff: ${h.subject}` };
      }
      const last = heads[heads.length - 1];
      if (last) cursor = { received_at: last.received_at, id: last.id, seen: (cursor?.seen ?? 0) + heads.length };
      if (heads.length < MAIL_PAGE) break;
    }
    return { met: false, observed: `${cursor?.seen ?? 0} neue Mail(s) seit dem Einschlafen, keine passt`, ...(cursor ? { cursor } : {}) };
  }
  // http: the hosts as the agent allows them now, then a guarded GET
  if (trigger) {
    const problem = urlProblem(c.url, trigger.hosts);
    if (problem) return { error: problem, fatal: true };
  }
  const answer = await (deps.httpGet ?? guardedGet)(c.url);
  return evaluate(c, answer, w.baseline);
}

/** Wakes the run of a wait, once; says so on the bus and in the log */
async function wakeOne(store: StateStore, w: WaitRow, f: Parameters<StateStore["fireWait"]>[1], opts: WakeDeps): Promise<boolean> {
  const runId = await store.fireWait(w.id, f);
  if (!runId) return false;
  opts.bus?.emit("run:changed", { runId, status: "queued", why: "woken" });
  opts.log?.(`⏰ Lauf ${runId} geweckt (${f.reason})`);
  return true;
}

/**
 * Fires what costs the database only: timers, waits for a signal at their
 * deadline, and watchers whose deadline has come; and questions to humans
 * whose deadline came without an answer. Each wait once per
 * call: one that could not fire (its run does not sleep) is not taken again
 * and again. Returns how many runs woke.
 */
export async function fireDueTimers(store: StateStore, opts: WakeDeps = {}): Promise<number> {
  const now = (opts.now ?? new Date()).toISOString();
  let woke = 0;
  // A turn waiting for its batch wakes at its deadline only: then it runs at once
  for (const filter of [{ kinds: ["timer", "event"] as const }, { kinds: ["until", "batch"] as const, pastDeadline: true }]) {
    const seen = new Set<string>();
    for (;;) {
      const page = await store.dueWaits(now, 50, filter);
      const due = page.filter((w) => !seen.has(w.id));
      for (const w of due) {
        seen.add(w.id);
        // A wait for a signal is due at its deadline only: no signal came; a watcher's deadline wakes it whatever its check says
        // With the moment it was found due: a timer a human put later meanwhile does not fire (runs.extend)
        const f = w.kind === "timer" ? { reason: "timer" as const, at: now } : { reason: "deadline" as const, at: now, ...(w.kind === "until" && w.last_seen !== undefined ? { observed: w.last_seen } : {}) };
        if (await wakeOne(store, w, f, opts)) woke++;
      }
      if (page.length < 50 || due.length === 0) break;
    }
  }
  return woke + (await expireDueQuestions(store, { now: new Date(now), ...(opts.bus ? { bus: opts.bus } : {}), ...(opts.log ? { log: opts.log } : {}) }));
}

/**
 * Makes the checks of the watchers due by now, CHECKS_AT_ONCE side by side,
 * until none is due, `budgetMs` has passed or `stopped` says so; what is left
 * comes in the next call. Returns how many runs woke.
 */
export async function checkDueWatchers(store: StateStore, opts: WakeDeps & { budgetMs?: number; stopped?: () => boolean } = {}): Promise<number> {
  const started = Date.now();
  const nowMs = (opts.now ?? new Date()).getTime();
  const now = new Date(nowMs).toISOString();
  let woke = 0;
  const over = (): boolean => (opts.stopped?.() ?? false) || (opts.budgetMs !== undefined && Date.now() - started >= opts.budgetMs);
  const one = async (w: WaitRow): Promise<void> => {
    if (Date.parse(w.deadline) <= nowMs) {
      if (await wakeOne(store, w, { reason: "deadline", at: now, ...(w.last_seen !== undefined ? { observed: w.last_seen } : {}) }, opts)) woke++;
      return;
    }
    // One process checks it: taken by moving its time on, as it was found due; a check of another process
    // that found it at the same moment stays undone. One that dies while checking leaves it due again after the claim
    if (store.claimWaitCheck && !(await store.claimWaitCheck(w.id, w.due_at, new Date(Date.now() + CHECK_CLAIM_MS).toISOString()))) return;
    let outcome: CheckOutcome;
    let trigger: TriggerNow | null | undefined;
    try {
      const run = await store.getRun(w.run_id);
      trigger = run && opts.triggerNow ? await opts.triggerNow(run.agent, run.trigger) : undefined;
      outcome = await check(w, run, trigger, { store, ...opts });
    } catch (err) {
      outcome = { error: err instanceof Error ? err.message : String(err) };
    }
    // The pause the trigger asks for now: a raised min_check_interval holds for this watcher too
    const every = Math.max(w.every_ms ?? 300_000, trigger?.minCheckMs ?? 0);
    if ("skip" in outcome) {
      await store.rescheduleWait(w.id, { due_at: new Date(Math.min(nowMs + Math.min(every, 60_000), Date.parse(w.deadline))).toISOString(), checks: w.checks, failures: w.failures ?? 0 });
      return;
    }
    const checks = w.checks + 1;
    if ("met" in outcome) {
      if (outcome.met) {
        if (await wakeOne(store, w, { reason: "condition", observed: outcome.observed, checks }, opts)) woke++;
        return;
      }
      await store.rescheduleWait(w.id, {
        due_at: new Date(Math.min(nowMs + every, Date.parse(w.deadline))).toISOString(),
        checks,
        failures: 0,
        last_seen: outcome.observed,
        ...(outcome.baseline !== undefined ? { baseline: outcome.baseline } : {}),
        ...(outcome.cursor !== undefined ? { cursor: outcome.cursor } : {}),
      });
      return;
    }
    // A failing check waits longer each time, and after five in a row the run wakes and learns why
    const failures = (w.failures ?? 0) + 1;
    if (outcome.fatal || failures >= MAX_CHECK_FAILURES) {
      if (await wakeOne(store, w, { reason: "check_failing", error: outcome.error, checks, ...(w.last_seen !== undefined ? { observed: w.last_seen } : {}) }, opts)) woke++;
      return;
    }
    const backoff = Math.min(every * 2 ** failures, Math.max(every, MAX_BACKOFF_MS));
    await store.rescheduleWait(w.id, { due_at: new Date(Math.min(nowMs + backoff, Date.parse(w.deadline))).toISOString(), checks, failures });
    opts.log?.(`⚠️  Wächter von Lauf ${w.run_id}: Prüfung gescheitert (${failures}/${MAX_CHECK_FAILURES}): ${outcome.error}`);
  };
  // Each wait once per call: one whose check could not be noted is not taken again and again
  const seen = new Set<string>();
  for (;;) {
    if (over()) return woke;
    const page = await store.dueWaits(now, 50, { kinds: ["until"] });
    const due = page.filter((w) => !seen.has(w.id));
    for (const w of due) seen.add(w.id);
    for (let i = 0; i < due.length; i += CHECKS_AT_ONCE) {
      if (over()) return woke;
      // Every check of the batch ends before the next begins, also when one of them fails to note its
      // result: with Promise.all the others would run on unawaited into the next pass
      const settled = await Promise.allSettled(due.slice(i, i + CHECKS_AT_ONCE).map(one));
      for (const r of settled) {
        if (r.status === "rejected") opts.log?.(`⚠️  Wächter: Prüfung nicht vermerkt: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
      }
    }
    // A full page may have more behind it; a page with nothing new ends the call
    if (page.length < 50 || due.length === 0) return woke;
  }
}

/** Fires the timers and checks the watchers due by `now`; returns how many runs woke (the local CLI's pass, tests) */
export async function fireDueWaits(store: StateStore, opts: WakeDeps = {}): Promise<number> {
  return (await fireDueTimers(store, opts)) + (await checkDueWatchers(store, opts));
}
