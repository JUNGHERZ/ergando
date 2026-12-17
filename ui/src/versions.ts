// Versions in words: who saved a version and through which door, when, and
// what changed against the version before —
// "v7 · Denkstufe von mittel auf hoch", "heute, 08:12 · MCP · Token „Claude
// Code“". The change is read from the documents of two versions, as the
// comparison shows them line by line: at most two phrases and how many more.

import { dateTime, num, shortTime, t, type MessageKey } from "./i18n/index.js";
import type { AgentSpec, SaveOrigin } from "./api.js";

/** The server's words for a token from before it named the token apart (and in memory, the vault and a run's log still): German */
const OLD_START = "Start-Token";
const OLD_CLIENT = /^Token „(.+)“$/;
/** A client token with full rights, as the server names it since 0.8.6 */
const OLD_CLIENT_FULL = /^Token „(.+)“ \(volle Rechte\)$/;

/**
 * Who the server names, in the UI's language (so the English UI does not show "REST · Start-Token"):
 * the start token or a client token by its name. A text of the server's from before, or one it still writes in
 * German, is read in its two forms; any other stays as it is.
 */
export function whoText(who: string | undefined): string {
  if (!who) return "";
  if (who === OLD_START) return t("ver.token_start");
  const full = OLD_CLIENT_FULL.exec(who);
  if (full) return t("ver.token_client_full", { name: full[1]! });
  const client = OLD_CLIENT.exec(who);
  return client ? t("ver.token_client", { name: client[1]! }) : who;
}

/** The token of a version, as the API names it apart; older versions carry the German `who` */
function tokenText(by: SaveOrigin): string {
  if (by.token?.kind === "start") return t("ver.token_start");
  if (by.token?.kind === "client") return t(by.token.rights === "full" ? "ver.token_client_full" : "ver.token_client", { name: by.token.name });
  return whoText(by.who);
}

/** The door and the token a version names; "" for a version from before they were kept */
export function originText(by: SaveOrigin | undefined): string {
  if (!by) return "";
  if (by.via === "cli") return t("ver.by_cli");
  if (by.via === "seed") return t("ver.by_seed");
  // A skills library's sync: the library and the entry's version
  if (by.via === "library") {
    const lib = by.library;
    return lib?.version ? t("ver.by_library", { library: lib.name, version: lib.version }) : t("ver.by_library_plain", { library: lib?.name ?? "" });
  }
  const key: MessageKey = by.via === "ui" ? "ver.by_ui" : by.via === "mcp" ? "ver.by_mcp" : by.via === "assistant" ? "ver.by_assistant" : "ver.by_rest";
  return t(key, { who: tokenText(by) });
}

/** A point in time as a list says it: "heute, 08:12", "gestern, 16:40", else date and time */
export function whenText(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return dateTime(iso);
  const day = (x: Date) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (day(d) === day(now)) return t("ver.today", { time: shortTime(iso) });
  if (day(d) === day(yesterday)) return t("ver.yesterday", { time: shortTime(iso) });
  return dateTime(iso);
}

/** An effort level in words, as the form names them */
function effortWord(effort: string | undefined): string {
  if (!effort) return t("agent.default");
  return ["low", "medium", "high", "xhigh", "max"].includes(effort) ? t(`form.effort_${effort as "low"}`) : effort;
}

/** JSON with sorted keys: two parts compare equal whatever the order of their keys */
function same(a: unknown, b: unknown): boolean {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([k, x]) => [k, sorted(x)])) : v;
  return JSON.stringify(sorted(a ?? null)) === JSON.stringify(sorted(b ?? null));
}

/** What a list gained and lost */
function delta(before: readonly string[] | undefined, after: readonly string[] | undefined): { added: string[]; removed: string[] } {
  const a = before ?? [];
  const b = after ?? [];
  return { added: b.filter((x) => !a.includes(x)), removed: a.filter((x) => !b.includes(x)) };
}

/** Phrases for a list that gained or lost entries: one named, several counted, both ways at once as changed */
function listPhrases(
  d: { added: string[]; removed: string[] },
  keys: { added: MessageKey; addedMany: MessageKey; removed: MessageKey; removedMany: MessageKey; changed: MessageKey },
): string[] {
  if (d.added.length > 0 && d.removed.length > 0) return [t(keys.changed)];
  if (d.added.length === 1) return [t(keys.added, { name: d.added[0]! })];
  if (d.added.length > 1) return [t(keys.addedMany, { count: d.added.length })];
  if (d.removed.length === 1) return [t(keys.removed, { name: d.removed[0]! })];
  if (d.removed.length > 1) return [t(keys.removedMany, { count: d.removed.length })];
  return [];
}

/** Every change from one version to the next, the weightiest first */
export function versionChanges(before: AgentSpec | undefined, after: AgentSpec): string[] {
  if (!before) return [t("ver.c_created")];
  const out: string[] = [];
  const m0 = before.model ?? {};
  const m1 = after.model ?? {};
  if (m0.effort !== m1.effort) out.push(t("ver.c_effort", { from: effortWord(m0.effort), to: effortWord(m1.effort) }));
  if (m0.name !== m1.name) out.push(t("ver.c_model", { from: m0.name ?? t("agent.default"), to: m1.name ?? t("agent.default") }));
  if (m0.provider !== m1.provider) out.push(t("ver.c_provider", { from: m0.provider ?? t("agent.default"), to: m1.provider ?? t("agent.default") }));
  const { effort: _e0, name: _n0, provider: _p0, ...rest0 } = m0;
  const { effort: _e1, name: _n1, provider: _p1, ...rest1 } = m1;
  if (!same(rest0, rest1)) out.push(t("ver.c_model_settings"));

  // Triggers by id: added, removed, switched, changed, moved
  const ids0 = before.triggers.map((tr) => tr.id);
  const ids1 = after.triggers.map((tr) => tr.id);
  out.push(
    ...listPhrases(delta(ids0, ids1), {
      added: "ver.c_trigger_added",
      addedMany: "ver.c_triggers_added",
      removed: "ver.c_trigger_removed",
      removedMany: "ver.c_triggers_removed",
      changed: "ver.c_triggers",
    }),
  );
  for (const tr of after.triggers) {
    const old = before.triggers.find((x) => x.id === tr.id);
    if (!old) continue;
    const { enabled: on0, ...o } = old;
    const { enabled: on1, ...n } = tr;
    if (!same(o, n)) out.push(t("ver.c_trigger_changed", { name: tr.id }));
    else if ((on0 ?? true) !== (on1 ?? true)) out.push(t(on1 ?? true ? "ver.c_trigger_on" : "ver.c_trigger_off", { name: tr.id }));
  }
  const kept0 = ids0.filter((id) => ids1.includes(id));
  const kept1 = ids1.filter((id) => ids0.includes(id));
  if (kept0.join("\n") !== kept1.join("\n")) out.push(t("ver.c_trigger_order"));

  out.push(
    ...listPhrases(delta(before.tools, after.tools), {
      added: "ver.c_tool_added",
      addedMany: "ver.c_tools_added",
      removed: "ver.c_tool_removed",
      removedMany: "ver.c_tools_removed",
      changed: "ver.c_tools",
    }),
  );

  // The policy: recipients, paths, turns and approvals by name, the rest together
  const p0 = before.policy ?? {};
  const p1 = after.policy ?? {};
  out.push(
    ...listPhrases(delta(p0.forward_recipients, p1.forward_recipients), {
      added: "ver.c_recipient_added",
      addedMany: "ver.c_recipients",
      removed: "ver.c_recipient_removed",
      removedMany: "ver.c_recipients",
      changed: "ver.c_recipients",
    }),
    ...listPhrases(delta(p0.allowed_paths, p1.allowed_paths), {
      added: "ver.c_path_added",
      addedMany: "ver.c_paths",
      removed: "ver.c_path_removed",
      removedMany: "ver.c_paths",
      changed: "ver.c_paths",
    }),
  );
  if (p0.max_turns !== p1.max_turns) {
    out.push(t("ver.c_turns", { from: p0.max_turns !== undefined ? num(p0.max_turns) : t("agent.default"), to: p1.max_turns !== undefined ? num(p1.max_turns) : t("agent.default") }));
  }
  out.push(
    ...listPhrases(delta(p0.approval, p1.approval), {
      added: "ver.c_approval_added",
      addedMany: "ver.c_approvals",
      removed: "ver.c_approval_removed",
      removedMany: "ver.c_approvals",
      changed: "ver.c_approvals",
    }),
  );
  const { forward_recipients: _r0, allowed_paths: _a0, max_turns: _t0, approval: _ap0, ...q0 } = p0;
  const { forward_recipients: _r1, allowed_paths: _a1, max_turns: _t1, approval: _ap1, ...q1 } = p1;
  if (!same(q0, q1)) out.push(t("ver.c_policy"));

  if ((before.instruction ?? "") !== (after.instruction ?? "")) out.push(t("ver.c_instruction"));
  out.push(
    ...listPhrases(delta(before.skills, after.skills), {
      added: "ver.c_skill_added",
      addedMany: "ver.c_skills",
      removed: "ver.c_skill_removed",
      removedMany: "ver.c_skills",
      changed: "ver.c_skills",
    }),
  );
  const stores0 = (before.memory ?? []).map((b) => b.store);
  const stores1 = (after.memory ?? []).map((b) => b.store);
  const memory = listPhrases(delta(stores0, stores1), {
    added: "ver.c_memory_added",
    addedMany: "ver.c_memory",
    removed: "ver.c_memory_removed",
    removedMany: "ver.c_memory",
    changed: "ver.c_memory",
  });
  out.push(...(memory.length > 0 ? memory : same(before.memory, after.memory) ? [] : [t("ver.c_memory")]));
  if (!same(before.sandbox, after.sandbox)) out.push(t("ver.c_sandbox"));

  const b0 = before.budget ?? {};
  const b1 = after.budget ?? {};
  if (b0.max_runs_per_day !== b1.max_runs_per_day) {
    out.push(b1.max_runs_per_day !== undefined ? t("ver.c_budget_runs", { count: b1.max_runs_per_day, n: num(b1.max_runs_per_day) }) : t("ver.c_budget_off"));
  }
  if (b0.max_tokens_per_day !== b1.max_tokens_per_day) {
    out.push(b1.max_tokens_per_day !== undefined ? t("ver.c_budget_tokens", { n: num(b1.max_tokens_per_day) }) : t("ver.c_budget_off"));
  }
  if (before.description !== after.description) out.push(t("ver.c_description"));

  // State last: on and off, a pause, a lock
  if ((before.enabled ?? true) !== (after.enabled ?? true)) out.push(t(after.enabled ?? true ? "ver.c_on" : "ver.c_off"));
  if (before.paused_reason !== after.paused_reason) out.push(after.paused_reason ? t("ver.c_paused", { reason: after.paused_reason }) : t("ver.c_resumed"));
  if (!same(before.restricted, after.restricted)) out.push(t(after.restricted ? "ver.c_locked" : "ver.c_unlocked"));
  return out.length > 0 ? out : [t("ver.c_same")];
}

/** What changed, short: at most two phrases and how many more */
export function changeLine(before: AgentSpec | undefined, after: AgentSpec): string {
  const all = versionChanges(before, after);
  const shown = all.slice(0, 2).join(" · ");
  return all.length > 2 ? `${shown} ${t("ver.c_more", { count: all.length - 2 })}` : shown;
}
