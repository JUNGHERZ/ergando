// The hand-written commands of the remote CLI: one word each, beside the
// operations of the server's catalog, because they read well and
// some of them do more than one call (run follows its pass, watch the stream).
// With --json each prints the raw answer instead of its rendering; texts of the
// server in a rendering show the characters a terminal acts on as escapes.

import type { ErgandoClient } from "./client.js";
import { CliError, UsageError } from "./args.js";
import type { Ctx } from "./context.js";
import { t } from "./i18n/index.js";
import { followRun, runAndFollow, terminalZone, watch } from "./watch.js";
import { agentLines, escalationLines, eventLines, runLines, sourceLines, statsLines, triggerLines } from "./views.js";
import { visible } from "./visible.js";

/** A hand-written command: its words, and the options of its own that take a value (see Command.options) */
export type Handler = (ctx: Ctx, client: ErgandoClient, args: string[], options?: Readonly<Record<string, string>>) => Promise<number>;

function lines(ctx: Ctx, list: string[]): void {
  for (const line of list) ctx.out(line);
}

/** n of `runs [n]` and `events [n]`: a whole number from 1 */
function count(args: string[], command: string, fallback: number): number {
  const raw = args[0];
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new UsageError(t("usage.expects_count", { command, value: raw }), t("hint.help_command", { command }));
  return Number(raw);
}

const stats: Handler = async (ctx, client) => {
  const s = await client.stats();
  if (ctx.globals.json) ctx.json(s);
  else lines(ctx, statsLines(s));
  return 0;
};

const sources: Handler = async (ctx, client) => {
  const r = await client.sources();
  if (ctx.globals.json) ctx.json(r);
  else lines(ctx, sourceLines(r, { params: true }));
  return 0;
};

const agents: Handler = async (ctx, client) => {
  const r = await client.agents();
  if (ctx.globals.json) ctx.json(r);
  else {
    const shown = agentLines(r);
    lines(ctx, shown.length > 0 ? shown : [t("agents.none")]);
  }
  return 0;
};

const triggers: Handler = async (ctx, client) => {
  const r = await client.skills();
  if (ctx.globals.json) ctx.json(r);
  else lines(ctx, triggerLines(r));
  return 0;
};

const trigger: Handler = async (ctx, client, args) => {
  const name = args[0];
  if (!name) throw new UsageError(t("usage.command", { usage: "ergando trigger <agent/trigger>" }));
  const d = await client.skill(name);
  if (ctx.globals.json) ctx.json(d);
  else ctx.out(visible(d.raw).replace(/\n$/, ""));
  return 0;
};

const escalations: Handler = async (ctx, client) => {
  const r = await client.escalations();
  if (ctx.globals.json) ctx.json(r);
  else lines(ctx, escalationLines(r.escalations));
  return 0;
};

const resolve: Handler = async (ctx, client, args) => {
  const id = Number(args[0]);
  if (!/^\d+$/.test(args[0] ?? "") || id < 1) throw new UsageError(t("usage.command", { usage: "ergando resolve <id>" }));
  const res = await client.resolveEscalation(id);
  if (ctx.globals.json) ctx.json(res);
  else ctx.out(res.already ? t("escalations.already", { id }) : t("escalations.resolved", { id }));
  return 0;
};

const events: Handler = async (ctx, client, args) => {
  const r = await client.events(count(args, "events", 20));
  if (ctx.globals.json) ctx.json(r);
  else lines(ctx, eventLines(r.events));
  return 0;
};

const runs: Handler = async (ctx, client, args) => {
  const r = await client.runs(count(args, "runs", 20));
  if (ctx.globals.json) ctx.json(r);
  else lines(ctx, runLines(r));
  return 0;
};

/**
 * Enqueues a pass and follows the job: the pass runs asynchronously in the
 * scheduler, and the acknowledgment alone would be worthless to a script.
 */
const run: Handler = async (ctx, client, args) => {
  const json = ctx.globals.json;
  const outcome = await runAndFollow(client, json ? () => undefined : (line) => ctx.out(line), args[0]);
  if (!outcome) throw new CliError(t("run.connection_ended"));
  if (json) {
    ctx.json(outcome);
    return outcome.error ? 1 : 0;
  }
  if (outcome.error) {
    ctx.out(t("run.error", { error: visible(outcome.error) }));
    return 1;
  }
  ctx.out(
    outcome.runs > 0 || outcome.queued === 0
      ? `${t("watch.runs", { count: outcome.runs })} → ${visible(JSON.stringify(outcome.byStatus))}`
      : t("run.queued_watch", { count: outcome.queued }),
  );
  return 0;
};

const watchCommand: Handler = async (ctx, client, args, options = {}) => {
  const json = ctx.globals.json;
  // One thread of the run: its rows only; the server checks the name (main, t1, t2, …)
  const thread = options.thread;
  const runId = args[0];
  if (thread !== undefined && !runId) throw new UsageError(t("usage.thread_needs_run"), t("hint.help_command", { command: "watch" }));
  const signal = ctx.signal();
  // --json: each event as the server sent it; otherwise lines for people
  const print = (line: string): void => (json ? ctx.raw(line) : ctx.out(line));
  if (runId) {
    // One run to its end, going on after a break where it stopped
    if (!json) ctx.out(thread !== undefined ? t("watch.follow_thread", { id: visible(runId), thread: visible(thread), zone: terminalZone() }) : t("watch.follow_run", { id: visible(runId), zone: terminalZone() }));
    const end = await followRun(client, runId, print, signal, { json, notice: (line) => ctx.err(line), ...(thread !== undefined ? { thread } : {}) });
    if (!end) return 0;
    if (!json) ctx.out(t("watch.run_ended", { status: visible(end.status), outcome: end.outcome ? ` (${visible(end.outcome)})` : "" }));
    return end.status === "failed" ? 1 : 0;
  }
  if (!json) ctx.out(t("watch.follow_live", { zone: terminalZone() }));
  try {
    await watch(client, print, signal, { json });
    if (!signal.aborted && !json) ctx.out(t("watch.closed"));
  } catch (err) {
    if (!signal.aborted) throw err;
  }
  return 0;
};

const reload: Handler = async (ctx, client) => {
  const r = await client.reload();
  if (ctx.globals.json) {
    ctx.json(r);
    return 0;
  }
  ctx.out(t("reload.done"));
  for (const e of r.sources?.errors ?? []) ctx.out(`⚠️  ${visible(String(e))}`);
  return 0;
};

export const HANDLERS: Readonly<Record<string, Handler>> = {
  stats,
  sources,
  agents,
  triggers,
  trigger,
  escalations,
  resolve,
  events,
  runs,
  run,
  watch: watchCommand,
  reload,
};
