// The hand-written renderings of the remote CLI, shared by its commands and its
// menu: stats, sources, agents, triggers, escalations, events and runs, in the
// CLI's language. Every other answer goes through render.ts. Each makes the
// answer visible first: a subject or a name with escape sequences shows them
// instead of acting on the terminal.

import pc from "picocolors";
import type { ErgandoClient } from "./client.js";
import { t } from "./i18n/index.js";
import { visibleDeep } from "./visible.js";

type Stats = Awaited<ReturnType<ErgandoClient["stats"]>>;
type Sources = Awaited<ReturnType<ErgandoClient["sources"]>>;
type Agents = Awaited<ReturnType<ErgandoClient["agents"]>>;
type Triggers = Awaited<ReturnType<ErgandoClient["skills"]>>;
type Row = Record<string, unknown>;

function str(v: unknown): string {
  return typeof v === "string" ? v : v === undefined || v === null ? "" : String(v);
}

export function statsLines(raw: Stats): string[] {
  const s = visibleDeep(raw);
  const st = s.stats;
  const open = Number(st.escalationsOpen ?? 0);
  const rows: Array<[string, string]> = [
    [t("stats.processed"), String(st.processed ?? 0)],
    [t("stats.events"), String(st.events ?? 0)],
    [t("stats.escalations"), open === 0 ? pc.green("0") : pc.yellow(t("stats.open", { count: open }))],
    [t("stats.webhook_queue"), String(st.webhookQueue ?? 0)],
    [t("stats.runs"), t("stats.runs_detail", { total: Number(st.runsTotal ?? 0), running: Number(st.runsRunning ?? 0), today: Number(st.runsToday ?? 0) })],
  ];
  const w = Math.max(...rows.map(([k]) => k.length));
  return [pc.dim(t("stats.mode", { mode: s.mode, model: s.model })), ...rows.map(([k, v]) => `${pc.bold(k.padEnd(w))}  ${v}`)];
}

export function sourceLines(raw: Sources, opts: { params?: boolean } = {}): string[] {
  const r = visibleDeep(raw);
  const lines: string[] = [];
  for (const src of r.sources) {
    lines.push(
      `${src.enabled ? pc.green("●") : pc.dim("○")} ${pc.bold(src.name)} ${pc.dim(`(${src.kind})`)}${src.description ? ` — ${src.description}` : ""}${src.enabled ? "" : ` (${t("state.disabled")})`}${src.error ? ` — ${pc.red(`⚠️  ${src.error}`)}` : ""}`,
    );
    if (opts.params && src.params && Object.keys(src.params).length > 0) lines.push(pc.dim(`    params: ${JSON.stringify(src.params)}`));
  }
  if (lines.length === 0) lines.push(pc.dim(t("sources.none")));
  lines.push(t("sources.webhook_queue", { count: r.webhookQueue }));
  return lines;
}

export function agentLines(raw: Agents): string[] {
  const r = visibleDeep(raw);
  const lines: string[] = [];
  for (const e of r.errors) lines.push(pc.red(`⚠️  ${e}`));
  for (const a of r.agents) {
    const state = !a.enabled ? pc.dim(` (${t("state.disabled")})`) : a.pausedReason ? pc.yellow(` (${t("state.paused", { reason: a.pausedReason })})`) : "";
    const lock = a.restricted ? pc.yellow(` 🔒 ${a.restricted}`) : "";
    lines.push(`• ${pc.bold(a.name)}${a.version !== undefined ? pc.dim(` v${a.version}`) : ""}${state}${lock} — ${a.description}`);
    const model = a.model ?? t("agents.model_default");
    lines.push(pc.dim(`    ${t("agents.model")}: ${model}${a.provider ? ` (${a.provider})` : ""} · ${t("agents.tools")}: ${a.tools.join(", ") || t("agents.tools_default")}`));
    if (a.budget) {
      const parts: string[] = [];
      if (a.budget.max_runs_per_day !== undefined) parts.push(t("agents.budget_runs", { used: a.usageToday.runs, max: a.budget.max_runs_per_day }));
      if (a.budget.max_tokens_per_day !== undefined) parts.push(t("agents.budget_tokens", { used: a.usageToday.tokens, max: a.budget.max_tokens_per_day }));
      if (parts.length > 0) lines.push(pc.dim(`    ${t("agents.budget_today")}: ${parts.join(" · ")}`));
    }
    if (a.skills.length > 0) lines.push(pc.dim(`    ${t("agents.skills")}: ${a.skills.join(", ")}`));
    const triggers = a.triggers ?? [];
    for (const tr of triggers) {
      const flags = [tr.fastPath ? "⚡ fast path" : "", tr.enabled ? "" : t("state.off")].filter(Boolean).join(", ");
      lines.push(pc.dim(`    ${t("agents.trigger")} ${tr.id} ← ${tr.source}${flags ? ` (${flags})` : ""}${tr.description ? ` — ${tr.description}` : ""}`));
    }
    if (triggers.length === 0) lines.push(pc.dim(`    ${t("agents.triggers")}: ${t("agents.none_short")}`));
  }
  if (r.unbound.length > 0) lines.push(pc.dim(t("agents.unbound", { list: r.unbound.join(", ") })));
  return lines;
}

export function triggerLines(raw: Triggers): string[] {
  const r = visibleDeep(raw);
  const lines = r.skills.map((s) => `${s.name}${s.enabled ? "" : ` (${t("state.disabled")})`}${s.fastPath ? " ⚡" : ""} — ${s.description}`);
  for (const e of r.errors) lines.push(pc.red(`⚠️  ${e}`));
  if (lines.length === 0) lines.push(pc.dim(t("triggers.none")));
  return lines;
}

export function escalationLines(raw: Row[]): string[] {
  const rows = visibleDeep(raw);
  if (rows.length === 0) return [t("escalations.none")];
  return rows.map((e) => t("escalations.line", { id: str(e.id), skill: str(e.skill), subject: str(e.subject), reason: str(e.reason), ts: str(e.ts) }));
}

export function eventLines(raw: Row[]): string[] {
  const rows = visibleDeep(raw);
  if (rows.length === 0) return [pc.dim(t("events.none"))];
  return rows.map((e) => `${str(e.ts)}  [${str(e.status)}] ${str(e.skill)} :: ${str(e.tool)} — ${str(e.detail).slice(0, 100)}`);
}

export function runLines(raw: { runs: Row[]; running: Row[] }): string[] {
  const r = visibleDeep(raw);
  const lines: string[] = [];
  // Running only: waiting for an approval or asleep is not running
  const going = r.running.filter((x) => x.status === undefined || x.status === "running");
  if (going.length > 0) lines.push(t("runs.running_now", { list: going.map((x) => `${str(x.skill)} (${str(x.run_id)})`).join(", ") }));
  for (const run of r.runs) {
    lines.push(
      `${str(run.ts_start)}  [${str(run.status)}${run.outcome ? `/${str(run.outcome)}` : ""}] ${str(run.skill)} · ${str(run.mode)} · ${t("runs.tool_calls", { count: Number(run.tool_calls ?? 0) })} — ${str(run.subject).slice(0, 60)}  ${str(run.run_id)}`,
    );
  }
  if (r.runs.length === 0) lines.push(pc.dim(t("runs.none")));
  return lines;
}
