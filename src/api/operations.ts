// The operations of the command catalog. Each one is plain
// data plus a handler; rest.ts and mcp.ts turn them into routes and tools.
// Answers keep the shapes the current web UI and remote CLI read (agents,
// sources, runs, escalations, stats), so both keep working on the same routes.

import { z } from "zod";
import { exportPage, redact } from "./export.js";
import { secretBinding, webhookAddresses, webhookUrlProblem } from "../engine/webhooks.js";
import { RUN_SORTS, WEBHOOK_EVENTS } from "../core/store.js";
import { TOOL_RE } from "../registry/names.js";
import { MAX_KEPT_SIGNALS, MAX_MESSAGE_CHARS, MAX_WAIT_MS, NotAsking, NotSleeping, NotWaiting, RUN_OUTCOMES, RUN_STATUSES, RUN_STEPS, RunExists, RunNotRetryable, THREAD_ID_RE, WaitChanged, type RunStatus } from "../core/run-log.js";
import { localRows, localRun } from "../core/row-lines.js";
import { ANSWER_MAX, CHOICE_MAX, INPUT_MAX, checkAnswer } from "../engine/questions.js";
import { parseSpan } from "../tools/wait.js";
import { Name as RegistryName, durationMs } from "../registry/schema.js";
import { createHash, randomBytes } from "node:crypto";
import { uuidv7 } from "../core/ids.js";
import { offerAgain } from "../engine/router.js";
import { SOURCE_PARAMS, effectiveTrigger, type Agent, type RegistryIssue } from "../registry/index.js";
import { keyed, localizeIssue } from "../registry/issues.js";
import type { RunFilter, RunRow, RunSort } from "../core/store.js";
import type { AgentRecord, SaveOrigin, SaveResult, SkillNarrowing } from "../registry/store.js";
import { canonical } from "../registry/store-mongo.js";
import { CONFIRM_MINUTES, localConfirmer } from "./confirm.js";
import { dryRunAgent, dryRunInput, manualItem, type DryRunResult } from "../engine/dryrun.js";
import { MAX_ISSUES, OpError, UPLOAD_BODY_LIMIT, op, page, type OpContext, type Operation } from "./catalog.js";
import { RIGHTS, actorText, mayAdminister, refuseEnvRefsInTenant, requireAdminister, requireStartToken, tokenOrigin } from "./access.js";
import { BUNDLE_MAX_BYTES, BUNDLE_PATH_MAX, BundleBusyError, BundleLimitError, bundleChanges, bundleFilesOf, type BundleChanges, type BundleFile } from "../registry/bundle.js";
import { BUNDLE_ZIP_READ_MAX, bundleZip, bundleZipUrl, type BundleZip } from "./bundle-zip.js";
import {
  MEMORY_ACCESS_MAX,
  MEMORY_FILE_MAX_BYTES,
  MEMORY_REDACT_REASON_MAX,
  MEMORY_RETENTION_MAX_DAYS,
  MEMORY_RETENTION_MAX_KEEP,
  MEMORY_STORE_MAX_BYTES,
  MEMORY_STORE_MAX_FILES,
  MemoryError,
  isStoreName,
  memoryPath,
  narrowByAccess,
  redactionMarker,
  sha256 as memorySha256,
  type MemoryAccessMap,
  type MemoryOrigin,
  type MemoryStore,
  type MemoryStoreRow,
} from "../core/memory.js";
import { REDACT_ALSO_MAX, REDACT_ALSO_MAX_CHARS, REDACT_ALSO_MIN_CHARS, contentText, scrubberOf, type RedactTarget } from "../core/memory-redact.js";
import type { MemoryRedactions } from "../core/memory-redactions.js";
import type { MailSignInWait } from "../core/types.js";
import { CREDENTIAL_MAX_BYTES, CREDENTIAL_TYPES, ENV_HOSTS_MAX, VaultError, type VaultStore } from "../core/vault.js";
import { patternCovered } from "../egress/hosts.js";
import { bindEntries } from "../egress/run.js";
import { egressOn, sayEgress } from "../egress/service.js";
import { WrongMasterKey } from "../core/secret-box.js";
import { UPLOADS_PER_OWNER, UploadsFullError } from "../core/uploads.js";
import { MANUAL_MAX_BYTES, MANUAL_MAX_FILES, ManualBusyError, ManualInputError, manualSubject } from "../triggers/manual.js";
import { sourceActivity, sourceItems, sourceToday } from "./source-status.js";
import { vaultUsage } from "./vault-usage.js";
import type { SourceTest } from "../triggers/index.js";
import { headOf, type IncomingItem, type ItemHead, type SourceWatch } from "../triggers/types.js";
import { cronItem } from "../triggers/cron.js";
import { mailversePath, smtpAddressOf } from "../triggers/inbound.js";
import { DEFAULT_TENANT, tenantPath } from "../core/tenant.js";
import { tenantOps } from "./tenant-ops.js";
import { groupOps } from "./group-ops.js";
import { withGroupStances } from "./group-stances.js";
import { parseMcpToolName } from "../mcp-client/names.js";
import { agentsInReach, conversationOwnersInReach, groupForNew, groupToMoveTo, groupsOf, inReach, reaches, reachesAgent, schedulerInReach, vaultRefsInReach } from "./group-access.js";
import { DEFAULT_GROUP, MAX_TOKEN_GROUPS, groupOfDoc } from "../core/groups.js";
import { matchesCriteria, skillTexts, usageToday } from "../engine/jobs.js";
import { startOfZonedDay, startOfZonedHour, startOfZonedWeek, zonedInstant, zonedMonth, zonedMonthRange, zonedParts, zonedWeeks } from "../core/zoned.js";
import { cronTimes, StepBudget } from "../core/occurrences.js";
import { Cron } from "croner";
import { t, type Locale } from "../i18n/index.js";
import { reasonOf, said, SaidError, say, type Text } from "../i18n/said.js";
import { SandboxNotFound, SandboxRefusal, SandboxUnavailable, isSandboxId, type SandboxHealth, type SandboxProvider } from "../sandbox/index.js";
import { sandboxPath } from "../sandbox/paths.js";
import { artifactUri, artifactUrl } from "../core/artifact-links.js";
import { CHAPTER_ID, handbook } from "../core/handbook.js";
// Self-scheduled runs
import { scheduleOps, selfPlanned } from "./schedule-ops.js";
import { mcpServerOps, mcpToolsStartTokenOnly } from "./mcp-servers-ops.js";
import { poolOf, runnerOps, runnerRow } from "./runners-ops.js";
import { placementMisfit, type RunnerPool } from "../sandbox/pool.js";
import { DEFAULT_RUNNER } from "../sandbox/runners.js";
import { graphOps } from "./graph-ops.js";
import { libraryOps, originAnswer } from "./library-ops.js";
import { assistantOps } from "./assistant-ops.js";
import { assistantLocks, maskEscalation, maskRows, maskRun, maskThreads, maskWaits, withheld } from "./locked.js";

const Name = z.string().min(1).max(64);
const Limit = z.coerce.number().int().min(1).max(200).default(50);
/** A tool's name as the registry knows it: mail.forward */
const ToolName = z.string().regex(TOOL_RE).max(100);
const Cursor = z.string().max(64).optional();
const ConfirmToken = z.string().max(200).optional();
/** Query strings carry "true"/"1"; JSON carries booleans */
const Flag = z.union([z.boolean(), z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1")]);
/** A thread of a run: main, the run's own conversation, or t1, t2, … it delegated to */
const ThreadId = z.string().regex(THREAD_ID_RE, "main, or a thread like t1");
/** A whole document, checked in depth by the registry */
const Doc = z.record(z.string(), z.unknown());
/** A month of a calendar of runs, YYYY-MM, in the years 1970 to 2999: a year such as 0099 is no month of runs */
const CalendarMonth = z.string().regex(/^(19[7-9]\d|2\d{3})-(0[1-9]|1[0-2])$/, "YYYY-MM, a year from 1970 to 2999");

/** The rows runs.get shows: of the newest this many events that show as rows */
const LATEST_ROWS = 200;

/**
 * Where runs.events and runs.export go on from: after the page's last event, and once nothing more follows at least
 * at the number the run had when it was read before the page. Everything up to that number was in the log by then,
 * so a client following one thread passes over the other threads' events instead of reading them again with every
 * call while the thread is quiet; following the whole run, the page reaches that number anyway.
 */
function lastSeq(page: ReadonlyArray<{ seq: number }>, after: number, more: boolean, runSeq: number): number {
  const last = page[page.length - 1]?.seq ?? after;
  return more ? last : Math.max(last, runSeq);
}

function notFound(
  locale: Locale,
  what: "agent" | "version" | "source" | "provider" | "run" | "escalation" | "token" | "skill" | "file" | "webhook" | "sandbox" | "vault" | "credential" | "memory_store" | "schedule_trigger",
  name: string | number,
): OpError {
  return OpError.translated(404, "not_found", locale, "error.not_found", { what: t(locale, `what.${what}`), name });
}

function invalid(locale: Locale, issues: RegistryIssue[]): OpError {
  return OpError.translated(400, "invalid_input", locale, "error.invalid_input", undefined, {
    issues: issues.slice(0, MAX_ISSUES).map((i) => localizeIssue(i, locale)),
    ...(issues.length > MAX_ISSUES ? { issues_total: issues.length } : {}),
  });
}

/** A registry save as an answer: the record, or the issues, or the version conflict. */
function saved<T>(locale: Locale, result: SaveResult<T>): { record: T; created: boolean; changed: boolean } {
  if (result.ok) return { record: result.record, created: result.created, changed: result.changed };
  if ("issues" in result) throw invalid(locale, result.issues);
  throw OpError.translated(409, "conflict", locale, "error.conflict", { version: result.conflict.current }, {
    current_version: result.conflict.current,
  });
}

/**
 * First call: what would happen and a token. Second call with the token: go.
 * `state` is what the preview showed of the target (version, updated_at); the
 * token holds once and only while the target is still in that state.
 */
async function confirmStep(
  ctx: OpContext,
  operation: string,
  target: string,
  state: string,
  token: string | undefined,
  preview: Record<string, unknown>,
): Promise<{ done: false; preview: Record<string, unknown>; confirm_token: string; hint: string } | null> {
  // The tokens every core process shares, else this process's own
  const confirm = ctx.rt.confirm ?? localConfirmer;
  if (token === undefined) {
    return {
      done: false,
      preview,
      confirm_token: confirm.token(operation, target, state),
      hint: t(ctx.locale, "error.confirm_required", { minutes: CONFIRM_MINUTES }),
    };
  }
  if (!(await confirm.consume(operation, target, token, state))) throw OpError.translated(400, "confirm_invalid", ctx.locale, "error.confirm_invalid");
  return null;
}

/**
 * Model providers are the start token's (or a token's with full rights, src/api/access.ts): a provider decides
 * where Ergando sends requests, and one aimed at an internal address (the database, a cloud metadata service)
 * would read its answers back through providers.test and models.list.
 */
function providersStartTokenOnly(ctx: OpContext): void {
  requireAdminister(ctx, "error.forbidden_provider");
}

/**
 * A sandbox with a network is the start token's (or a full token's) to grant: what runs there is
 * steered by mails and uploads and may send anywhere (public), as a model
 * provider or a webhook would, or to the hosts of the
 * network allowlist, with the values of the vaults the agent binds put in by
 * the egress proxy. Whether the agent asks for it or one of its
 * triggers does; binding vaults (vaults) is the start token's too.
 */
/**
 * agents.update replaces the saved document, but leaving a switch out does not flip it: an
 * `enabled` the document does not name stays as saved, for the agent and for each trigger it keeps by id, so a
 * client that sends a partial document never switches a stopped agent on by accident. A new agent takes the
 * schema's default, as with agents.create.
 */
function keepSwitches(doc: Record<string, unknown>, saved: Agent | null): Record<string, unknown> {
  if (!saved) return doc;
  const out: Record<string, unknown> = { ...doc };
  if (!("enabled" in doc)) out.enabled = saved.enabled;
  if (Array.isArray(doc.triggers)) {
    const before = new Map(saved.triggers.map((t) => [t.id, t.enabled]));
    out.triggers = doc.triggers.map((tr: unknown) => {
      if (!tr || typeof tr !== "object" || Array.isArray(tr) || "enabled" in tr) return tr;
      const id = (tr as { id?: unknown }).id;
      return typeof id === "string" && before.has(id) ? { ...(tr as Record<string, unknown>), enabled: before.get(id) } : tr;
    });
  }
  return out;
}

/**
 * Lifting a lock (`restricted` on the agent, or on a trigger the document keeps) is the start token's or a full
 * token's: a lock says no model may see this work, and a client token, or a client talked
 * into it, must not take it away, not even by leaving the field out of the document.
 */
function liftLockAdministerOnly(ctx: OpContext, doc: Record<string, unknown>, saved: Agent | null): void {
  if (!saved || mayAdminister(ctx)) return;
  const named = (v: unknown): boolean => v !== undefined && v !== null;
  let lifts = Boolean(saved.restricted) && !named(doc.restricted);
  if (!lifts && Array.isArray(doc.triggers)) {
    const kept = new Map<unknown, Record<string, unknown>>();
    for (const tr of doc.triggers as unknown[]) if (tr && typeof tr === "object" && !Array.isArray(tr)) kept.set((tr as { id?: unknown }).id, tr as Record<string, unknown>);
    lifts = saved.triggers.some((t) => Boolean(t.restricted) && kept.has(t.id) && !named(kept.get(t.id)?.restricted));
  }
  if (lifts) throw OpError.translated(403, "forbidden", ctx.locale, "error.forbidden_lift_lock");
}

function publicNetworkStartTokenOnly(ctx: OpContext, doc: unknown): void {
  if (mayAdminister(ctx)) return;
  const d = doc as { policy?: { network?: unknown }; vaults?: unknown; triggers?: Array<{ policy?: { network?: unknown } }> } | null;
  const wide = (network: unknown): boolean => network === "public" || network === "allowlist";
  const asks =
    wide(d?.policy?.network) || (Array.isArray(d?.triggers) && d.triggers.some((t) => wide(t?.policy?.network))) || (Array.isArray(d?.vaults) && d.vaults.length > 0);
  if (asks) throw OpError.translated(403, "forbidden", ctx.locale, "error.forbidden_public_network");
}

/**
 * Sources and providers that point at environment variables (${env:…}) or at
 * the vault (${vault:…}) are the start token's (or a full token's): a client token
 * could otherwise aim a secret at a host of its choosing (an IMAP server, a
 * model endpoint) and read it there. The existing document counts too, so a
 * client cannot redirect such a source either.
 */
function envRefsStartTokenOnly(ctx: OpContext, ...docs: unknown[]): void {
  refuseEnvRefsInTenant(ctx, ...docs);
  if (mayAdminister(ctx)) return;
  const text = docs.map((d) => JSON.stringify(d ?? null)).join("\n");
  if (text.includes("${env:")) throw OpError.translated(403, "forbidden", ctx.locale, "error.forbidden_env_ref");
  if (text.includes("${vault:")) throw OpError.translated(403, "forbidden", ctx.locale, "error.forbidden_vault_ref");
}

/** The states of an agent as agents.list filters them and the web UI shows them */
const AGENT_STATES = ["active", "paused", "off", "locked"] as const;

function agentState(spec: Agent): (typeof AGENT_STATES)[number] {
  if (spec.restricted) return "locked";
  if (!spec.enabled) return "off";
  if (spec.paused_reason) return "paused";
  return "active";
}

/** Whether a tool list covers a tool, either side a pattern like mail.* */
function coversTool(tools: readonly string[], tool: string): boolean {
  const prefix = (p: string): string | null => (p.endsWith(".*") ? p.slice(0, -1) : null);
  return tools.some((t) => t === tool || (prefix(t) !== null && tool.startsWith(prefix(t)!)) || (prefix(tool) !== null && t.startsWith(prefix(tool)!)));
}

/** The filters of agents.list */
function agentMatches(
  name: string,
  spec: Agent,
  f: { state?: string; source?: string; tool?: string; skill?: string; model?: string; q?: string },
  defaultModel: string,
): boolean {
  if (f.state && agentState(spec) !== f.state) return false;
  if (f.source && !spec.triggers.some((tr) => tr.source === f.source)) return false;
  if (f.tool && !coversTool(spec.tools, f.tool)) return false;
  if (f.skill && !(spec.skills ?? []).some((s) => s === f.skill || s.split("@")[0] === f.skill)) return false;
  if (f.model) {
    const want = f.model.toLowerCase();
    const names = [spec.model?.name ?? defaultModel, ...spec.triggers.map((tr) => tr.model?.name ?? "")].filter(Boolean);
    if (!names.some((m) => m.toLowerCase().includes(want))) return false;
  }
  if (f.q) {
    const want = f.q.toLowerCase();
    if (!name.toLowerCase().includes(want) && !spec.description.toLowerCase().includes(want)) return false;
  }
  return true;
}

/** The agent row the web UI and the remote CLI read, plus the full document. */
async function agentRow(ctx: OpContext, r: { name: string; version: number; spec: Agent; archived_at?: string; archived_by?: SaveOrigin; group?: string }) {
  const usage = await usageToday(ctx.rt.store, r.name);
  return {
    name: r.name,
    version: r.version,
    // Its group in the tenant
    group: groupOfDoc(r),
    description: r.spec.description,
    model: r.spec.model?.name ?? null,
    provider: r.spec.model?.provider ?? null,
    // The thinking effort (the list of agents shows "model · effort"); null is the provider's default
    effort: r.spec.model?.effort ?? null,
    tools: r.spec.tools,
    policy: r.spec.policy,
    enabled: r.spec.enabled,
    pausedReason: r.spec.paused_reason ?? null,
    restricted: r.spec.restricted?.reason ?? null,
    budget: r.spec.budget ?? null,
    // What turns in batches reserved is in system.metrics' budgets; the row keeps its shape
    usageToday: { runs: usage.runs, tokens: usage.tokens },
    // The skill bundles the agent binds, as in its document (until 0.8.3 this key named its triggers as
    // "agent/trigger", which read as if the trigger were a skill)
    skills: r.spec.skills ?? [],
    triggers: r.spec.triggers.map((tr) => ({
      id: tr.id,
      source: tr.source,
      description: tr.description ?? null,
      enabled: tr.enabled,
      fastPath: Boolean(tr.fast_path),
    })),
    file: `registry:${r.name}@v${r.version}`,
    // In the trash: since when, and who moved it there
    ...(r.archived_at ? { archived_at: r.archived_at, ...(r.archived_by ? { archived_by: r.archived_by } : {}) } : {}),
  };
}

/** How many runs each agent had in all, whatever version they worked with (the trash, the delete preview) */
async function runTotals(ctx: OpContext, names: readonly string[]): Promise<Map<string, number>> {
  const totals = new Map<string, number>();
  for (const r of await ctx.rt.store.runsPerVersion(names)) totals.set(r.agent, (totals.get(r.agent) ?? 0) + r.runs);
  return totals;
}

async function loadAgent(ctx: OpContext, name: string) {
  const record = await ctx.rt.agentRegistry.getAgent(name);
  // An agent in a group out of the caller's reach is unknown to it
  if (!record || record.archived_at || !reaches(ctx, record.group)) throw notFound(ctx.locale, "agent", name);
  return record;
}

/** An agent of any state the caller reaches, the trash included; null when there is none or it lies out of reach */
async function agentInReach(ctx: OpContext, name: string): Promise<AgentRecord | null> {
  const record = await ctx.rt.agentRegistry.getAgent(name);
  return record && reaches(ctx, record.group) ? record : null;
}

/**
 * Items of `sources` already in the inbox, offered again from `since` on (to
 * `agent` alone if given): an agent gets a run only for an item it has had
 * none for. Returns how many runs were queued; a pass is queued for them.
 */
async function offerInbox(ctx: OpContext, opts: { sources: string[]; since: string; agent?: string }): Promise<number> {
  const agents = await ctx.rt.agentRegistry.listAgents();
  const skills = skillTexts(await ctx.rt.agentRegistry.listSkills());
  const records = await ctx.rt.agentRegistry.listSources();
  // Each source's group: an agent takes items from those of its own group alone
  const sourceGroups = new Map(records.map((s) => [s.name, groupOfDoc(s)] as const));
  // Each source's items from when it was made, and only of sources there are: a deleted source's items,
  // also those of one deleted before a source of the same name was made in another group, stay where they are
  const from = new Map(records.map((s) => [s.name, s.created_at] as const));
  const sources = opts.sources.filter((name) => from.has(name));
  const queued = await offerAgain({ inbox: ctx.rt.inbox, store: ctx.rt.store, log: (line) => console.log(line), sourceGroups }, agents, skills, { ...opts, sources, from });
  if (queued > 0) ctx.rt.scheduler.enqueue({ reason: "backfill" });
  return queued;
}

/**
 * A point in time as ISO-8601 with its offset (or a date alone, which means
 * UTC midnight) and a four-digit year. Date.parse alone also takes free text
 * and times without an offset in the server's own zone, and a year from 10000
 * on would compare wrongly as a string.
 */
/** An IANA time zone the runtime knows (Europe/Berlin, UTC) */
function knownZone(s: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: s });
    return /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(s);
  } catch {
    return false;
  }
}

function isoTime(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2}))?$/.test(s) && !Number.isNaN(Date.parse(s));
}

/**
 * The position a runs.list cursor names in the order asked for, or null for
 * anything that is not one of ours or belongs to another order. A cursor of
 * the start order holds the start time (`t`, also as written before 3.7);
 * one of cost or duration its sort (`s`, `d`) and the run's value (`v`, null
 * for a run without one).
 */
function runCursor(cursor: string, sort: { by: RunSort; dir: "asc" | "desc" }): { v: string | number | null; run_id: string } | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!value || typeof value !== "object") return null;
    const c = value as { t?: unknown; i?: unknown; s?: unknown; d?: unknown; v?: unknown };
    if (typeof c.i !== "string" || c.i.length > 64) return null;
    if ((c.s ?? "start") !== sort.by || (c.d ?? "desc") !== sort.dir) return null;
    if (sort.by === "start") {
      // Only the form the server writes: a start time as toISOString gives it
      if (typeof c.t === "string" && c.t.length <= 40 && !Number.isNaN(Date.parse(c.t)) && new Date(c.t).toISOString() === c.t) return { v: c.t, run_id: c.i };
      return null;
    }
    if (c.v === null || (typeof c.v === "number" && Number.isFinite(c.v))) return { v: c.v, run_id: c.i };
  } catch {
    // not base64url JSON
  }
  return null;
}

/** The cursor of the page after `last` in the order asked for (runCursor reads it) */
function runCursorOf(last: RunRow, sort: { by: RunSort; dir: "asc" | "desc" }): string {
  const value =
    sort.by === "start"
      ? { t: last.ts_start, i: last.run_id, ...(sort.dir === "asc" ? { d: "asc" } : {}) }
      : { s: sort.by, d: sort.dir, v: sort.by === "cost" ? (last.cost_usd ?? null) : (last.duration_ms ?? null), i: last.run_id };
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/**
 * The content of one version with the state of another: whether the agent is
 * on, its pause and its lock are not content. Bringing an old version back
 * must neither lift a pause or a lock nor switch an agent on.
 */
function withState(content: Agent, current: Agent, switchOff: boolean): Agent {
  const { paused_reason: _paused, restricted: _restricted, ...rest } = content;
  // The same holds for every trigger the agent still has: its switch and its lock stay as they are.
  // One the agent no longer has comes back switched off: bringing it back must not start it.
  const now = new Map(current.triggers.map((tr) => [tr.id, tr]));
  const triggers = rest.triggers.map((tr) => {
    const live = now.get(tr.id);
    if (!live) return { ...tr, enabled: false };
    const { restricted: _lock, ...trRest } = tr;
    return { ...trRest, enabled: live.enabled, ...(live.restricted !== undefined ? { restricted: live.restricted } : {}) };
  });
  return {
    ...rest,
    triggers,
    enabled: switchOff ? false : current.enabled,
    ...(current.paused_reason !== undefined ? { paused_reason: current.paused_reason } : {}),
    ...(current.restricted !== undefined ? { restricted: current.restricted } : {}),
  };
}

/**
 * A draft never lifts a saved lock: the agent's own, that of each trigger it
 * still has by id, and that of a locked trigger's source for every draft
 * trigger on it, so renaming a trigger does not lift its lock either. Content
 * that must not reach a model must not reach it in a dry run.
 */
function keepLocks(draft: Agent, saved: Agent): Agent {
  const locked = saved.triggers.filter((tr) => tr.restricted);
  const byId = new Map(locked.map((tr) => [tr.id, tr.restricted]));
  const bySource = new Map(locked.map((tr) => [tr.source, tr.restricted]));
  return {
    ...draft,
    ...(saved.restricted ? { restricted: saved.restricted } : {}),
    triggers: draft.triggers.map((tr) => {
      const lock = byId.get(tr.id) ?? bySource.get(tr.source);
      return lock ? { ...tr, restricted: lock } : tr;
    }),
  };
}

/** A task and files for a dry run: files as agents.run takes them inline */
type DryFiles = Record<string, string | { base64: string; content_type?: string | undefined }>;

/**
 * The item a dry run with a task and files works on: made up in memory as
 * agents.run would hand it in, through the agent's first trigger on a source
 * of kind manual whose match takes it. A dry run tries every trigger, switched
 * on or not, as it does with the inbox; nothing of the item is stored.
 */
async function dryItem(ctx: OpContext, record: AgentRecord, input: { subject?: string | undefined; text?: string | undefined; files?: DryFiles | undefined }): Promise<IncomingItem> {
  const named = Object.entries(input.files ?? {});
  // Count and size before anything is decoded, with the limits of a manual run
  const bytes = Math.floor((named.reduce((n, [, f]) => n + (typeof f === "string" ? f.length : f.base64.length), 0) * 3) / 4);
  if (bytes > MANUAL_MAX_BYTES || named.length > MANUAL_MAX_FILES) {
    throw OpError.translated(400, "unavailable", ctx.locale, "error.unavailable", {
      reason: named.length > MANUAL_MAX_FILES ? t(ctx.locale, "reason.dryrun_files", { files: named.length, max: MANUAL_MAX_FILES }) : t(ctx.locale, "reason.dryrun_bytes", { bytes, max: MANUAL_MAX_BYTES }),
    });
  }
  const files = named.map(([filename, f]) =>
    typeof f === "string"
      ? { filename, data: Buffer.from(f, "base64") }
      : { filename, data: Buffer.from(f.base64, "base64"), ...(f.content_type ? { contentType: f.content_type } : {}) },
  );
  const kinds = new Map((await ctx.rt.agentRegistry.listSources()).map((s) => [s.name, s.spec.kind]));
  const manual = record.spec.triggers.filter((tr) => kinds.get(tr.source) === "manual");
  if (manual.length === 0) throw OpError.translated(400, "no_manual_trigger", ctx.locale, "error.no_manual_trigger", { name: record.name });
  const given = { ...(input.subject !== undefined ? { subject: input.subject } : {}), ...(input.text !== undefined ? { text: input.text } : {}), files };
  for (const tr of manual) {
    const item = manualItem(tr.source, record.name, given);
    if (matchesCriteria(tr.match, item)) return item;
  }
  throw OpError.translated(400, "manual_no_match", ctx.locale, "error.manual_no_match", { name: record.name, triggers: manual.map((tr) => tr.id).join(", ") });
}

/** What a trigger may do, without the texts the document carries anyway (a large answer otherwise). */
function rights(agent: Agent) {
  return agent.triggers.map((tr) => {
    const { instruction: _instruction, task: _task, ...rest } = effectiveTrigger(agent, tr).effective;
    return rest;
  });
}

/** Who called, for the log: the start token or a client token's name, with full rights when it has them. */
function who(ctx: OpContext): string {
  return actorText(ctx.caller);
}

/**
 * Who saves through the API, as a version and the trash keep it: the door and the token, the
 * token's kind and a client token's name apart, never as German text (so the English web UI does not show
 * "REST · Start-Token"); a client words them in its language
 */
function saveOrigin(ctx: OpContext): SaveOrigin {
  return { via: ctx.via ?? "rest", token: tokenOrigin(ctx.caller) };
}

/** runs.approve and runs.deny: the decision goes into the run's log, the run back into the queue, and the pool takes it */
function decideOn(decision: "approved" | "denied") {
  return async (ctx: OpContext, input: { id: string; note?: string | undefined; input?: string | undefined; call_id?: string | undefined }) => {
    const given = input.input?.trim() ?? "";
    try {
      const res = await ctx.rt.store.decideApproval(input.id, {
        decision,
        by: who(ctx),
        ...(input.note ? { note: input.note } : {}),
        ...(given ? { input: given } : {}),
        channel: ctx.via ?? "rest",
        ...(input.call_id ? { callId: input.call_id } : {}),
      });
      if (!res) throw notFound(ctx.locale, "run", input.id);
      ctx.rt.bus.emit("run:changed", { runId: input.id, status: "queued", why: "decided" });
      if (ctx.rt.dispatcher) ctx.rt.dispatcher.wake();
      else ctx.rt.scheduler.enqueue({ reason: "approval" });
      console.log(`[approval] ${input.id}: ${res.tool} ${decision === "approved" ? "freigegeben" : "abgelehnt"} (${who(ctx)}, ${ctx.via ?? "rest"})`);
      const run = await ctx.rt.store.getRun(input.id);
      // Where an input goes: to the run's model, or only into the log of a fast path, which has none
      return { run, tool: res.tool, call_id: res.callId, decision, ...(given ? { input: run?.mode === "fast_path" ? "recorded_only" : "for_model" } : {}) };
    } catch (err) {
      if (err instanceof NotWaiting) throw OpError.translated(409, "not_waiting", ctx.locale, "error.run_not_waiting", { id: input.id, status: err.status });
      throw err;
    }
  };
}

const decisionInput = z.object({
  id: z.string().min(1).max(64),
  /** What the human notes on it for the run's log; a denial without `input` tells it to the model as its reason */
  note: z.string().max(500).optional(),
  /** What the human gives the run's model with the decision: after the call's result, or as the reason of a denial */
  input: z.string().max(INPUT_MAX).optional(),
  /** The call the decision is for, to be sure it is still the one that waits */
  call_id: z.string().min(1).max(128).optional(),
});

/** runs.answer: the answer goes into the run's log, the run back into the queue, and the pool takes it */
async function answerOn(ctx: OpContext, input: { id: string; answer?: string | undefined; choice?: string | undefined; call_id?: string | undefined }) {
  const run = await ctx.rt.store.getRun(input.id);
  if (!run) throw notFound(ctx.locale, "run", input.id);
  const question = await ctx.rt.store.openQuestion(input.id);
  if (!question || (input.call_id !== undefined && input.call_id !== question.call_id)) {
    throw OpError.translated(409, "not_waiting", ctx.locale, "error.run_not_asking", { id: input.id, status: run.status });
  }
  const checked = checkAnswer(question, input);
  if ("error" in checked) throw OpError.translated(400, "invalid_answer", ctx.locale, checked.error, checked.values ?? {});
  try {
    const res = await ctx.rt.store.answerQuestion(input.id, { reason: "answered", ...checked, by: who(ctx), channel: ctx.via ?? "rest", callId: question.call_id });
    if (!res) throw notFound(ctx.locale, "run", input.id);
  } catch (err) {
    // Answered (or ended) meanwhile: the first answer counts
    if (err instanceof NotAsking) throw OpError.translated(409, "not_waiting", ctx.locale, "error.run_not_asking", { id: input.id, status: err.status });
    throw err;
  }
  ctx.rt.bus.emit("run:changed", { runId: input.id, status: "queued", why: "answered" });
  if (ctx.rt.dispatcher) ctx.rt.dispatcher.wake();
  else ctx.rt.scheduler.enqueue({ reason: "answer" });
  console.log(`[question] ${input.id}: beantwortet (${who(ctx)}, ${ctx.via ?? "rest"})`);
  return { run: await ctx.rt.store.getRun(input.id), call_id: question.call_id, ...checked };
}

/** The version saving would make: the same for an unchanged agent, the next one otherwise; numbering goes on from the trash. */
function nextVersion(current: { version: number; spec: Agent; archived_at?: string } | null, spec: Agent): number {
  if (!current) return 1;
  return !current.archived_at && canonical(current.spec) === canonical(spec) ? current.version : current.version + 1;
}

/** Saves a changed copy of an agent, guarded by its version. */
async function changeAgent(ctx: OpContext, name: string, change: (spec: Agent) => Agent) {
  const record = await loadAgent(ctx, name);
  const result = saved(
    ctx.locale,
    await ctx.rt.agentRegistry.saveAgent(change(structuredClone(record.spec)), { expectedVersion: record.version, origin: saveOrigin(ctx) }),
  );
  return { agent: await agentRow(ctx, result.record), changed: result.changed };
}

// ---------- Agents ----------

/**
 * A dry run as the assistant reads it: an item a locked trigger took, or one any locked trigger takes,
 * keeps what happened but not what it was about
 */
async function maskDryRun(ctx: OpContext, record: AgentRecord, said: DryRunResult): Promise<DryRunResult> {
  // The rows in the caller's language, their lines beside them
  const result = { ...said, items: said.items.map((it) => ({ ...it, events: localRows(ctx.locale, it.events) })) };
  const locks = await assistantLocks(ctx);
  if (!locks) return result;
  const triggers = new Map(record.spec.triggers.map((tr) => [tr.id, record.spec.restricted ?? tr.restricted]));
  return {
    ...result,
    items: result.items.map((it) => {
      // Its own trigger's lock (a draft keeps the saved ones), else that of any locked trigger on its source
      const lock = (it.trigger !== null ? triggers.get(it.trigger) : undefined) ?? locks.source(it.item.source);
      if (!lock) return it;
      return {
        ...it,
        item: { ...it.item, subject: withheld(lock), from: withheld(lock) },
        events: it.events.map((e) => {
          const { args: _args, line: _line, ...rest } = e;
          return { ...rest, detail: withheld(lock) };
        }),
      };
    }),
  };
}

const agents: Operation[] = [
  op({
    name: "agents.list",
    description:
      "List the agents with their group, triggers, model, budget and today's usage. A token limited to groups sees those of its groups; group narrows the list to one. With archived, the agents in the trash instead, each with archived_at, archived_by (who moved it there, when known) and runs (how many it had in all). Filters (as \"Filter with a sentence\" sets them), each narrowing the list: state (active, paused, off: switched off, locked: its content may reach no model), source (a trigger listens to it), tool (the agent may call it; a pattern like mail.* covers mail.forward), skill (it binds the bundle), model (a part of its model's name, the agent's or a trigger's, the default model LLM_MODEL where neither names one) and q (a part of the name or the description; case does not matter).",
    method: "GET",
    path: "/api/agents",
    effect: "read",
    input: z.object({
      archived: Flag.optional(),
      state: z.enum(AGENT_STATES).optional(),
      source: Name.optional(),
      tool: z.string().min(1).max(100).optional(),
      skill: z.string().min(1).max(200).optional(),
      model: z.string().min(1).max(200).optional(),
      q: z.string().trim().min(1).max(100).optional(),
      group: Name.optional(),
      limit: Limit,
      cursor: Cursor,
    }),
    async run(ctx, input) {
      // Only the groups the caller reaches, or the one asked for
      const all = inReach(ctx, await ctx.rt.agentRegistry.listAgents(input.archived ? { archived: true } : {}));
      const records = all.filter((r) => agentMatches(r.name, r.spec, input, ctx.rt.config.llm.model) && (input.group === undefined || groupOfDoc(r) === input.group));
      const { items, next_cursor } = page(records, input.cursor, input.limit);
      const rows = await Promise.all(items.map((r) => agentRow(ctx, r)));
      // The trash says how many runs each agent had; the list of agents has its figures in system.metrics
      const totals = input.archived ? await runTotals(ctx, items.map((r) => r.name)) : null;
      const agents = totals ? rows.map((row) => ({ ...row, runs: totals.get(row.name) ?? 0 })) : rows;
      return { agents, unbound: [], errors: [], ...(next_cursor ? { next_cursor } : {}) };
    },
  }),
  op({
    name: "agents.get",
    description: "Get one agent: its full document, current version and the effective rights of each trigger.",
    method: "GET",
    path: "/api/agents/:name",
    effect: "read",
    input: z.object({ name: Name }),
    async run(ctx, input) {
      const record = await loadAgent(ctx, input.name);
      return {
        agent: await agentRow(ctx, record),
        spec: record.spec,
        effective: rights(record.spec),
      };
    },
  }),
  op({
    name: "agents.create",
    description:
      "Create an agent from a full document (name, description, instruction, tools, policy, model, triggers). Fails if the name exists. group: the group it goes into, default the caller's first group (default for a token without groups); it uses only sources, memory stores, vaults, MCP servers and agents to delegate to of that group.",
    method: "POST",
    path: "/api/agents",
    effect: "write",
    input: z.object({ agent: Doc, group: Name.optional() }),
    async run(ctx, input) {
      publicNetworkStartTokenOnly(ctx, input.agent);
      const name = typeof input.agent.name === "string" ? input.agent.name : "";
      const existing = name ? await ctx.rt.agentRegistry.getAgent(name) : null;
      // A name in the trash of a group out of reach is taken as well: its versions are not the caller's
      if (existing && (!existing.archived_at || !reaches(ctx, existing.group))) {
        throw OpError.translated(409, "exists", ctx.locale, "error.exists", { what: t(ctx.locale, "what.agent"), name });
      }
      const group = existing && input.group === undefined ? groupOfDoc(existing) : existing ? await groupToMoveTo(ctx, input.group!) : await groupForNew(ctx, input.group);
      await mcpToolsStartTokenOnly(ctx, input.agent, null);
      const result = saved(
        ctx.locale,
        await ctx.rt.agentRegistry.saveAgent(input.agent, { ...(existing ? {} : { expectedVersion: 0 }), origin: saveOrigin(ctx), group, visible: groupsOf(ctx) }),
      );
      return { agent: await agentRow(ctx, result.record), created: true };
    },
  }),
  op({
    name: "agents.update",
    description:
      "Replace an agent's document; every change becomes a new version. Send the whole document as agents.get returns it under spec: a field left out takes its default, except enabled (of the agent and of each trigger it keeps by id), which stays as saved; leaving out paused_reason lifts a pause, and lifting a lock (restricted, also by leaving it out) takes the start token or a token with full rights. Pass expected_version to refuse a save over someone else's.",
    method: "PUT",
    path: "/api/agents/:name",
    effect: "write",
    input: z.object({ name: Name, agent: Doc, expected_version: z.coerce.number().int().min(0).optional() }),
    async run(ctx, input) {
      const current = await ctx.rt.agentRegistry.getAgent(input.name);
      // One in a group out of reach is unknown; a new one goes into the caller's first group
      if (current && !reaches(ctx, current.group)) throw notFound(ctx.locale, "agent", input.name);
      const group = current ? undefined : await groupForNew(ctx, undefined);
      const stored = current && !current.archived_at ? current.spec : null;
      const doc = keepSwitches({ ...input.agent, name: input.name }, stored);
      publicNetworkStartTokenOnly(ctx, doc);
      liftLockAdministerOnly(ctx, doc, stored);
      await mcpToolsStartTokenOnly(ctx, doc, stored);
      const result = saved(
        ctx.locale,
        await ctx.rt.agentRegistry.saveAgent(doc, {
          ...(input.expected_version !== undefined ? { expectedVersion: input.expected_version } : {}),
          origin: saveOrigin(ctx),
          ...(group ? { group } : {}),
          visible: groupsOf(ctx),
        }),
      );
      return { agent: await agentRow(ctx, result.record), created: result.created, changed: result.changed };
    },
  }),
  op({
    name: "agents.validate",
    description:
      "Check an agent document exactly as agents.create and agents.update would (schema, sources, skill bundles, model, narrowing, its group: group names the one to check against, default where it is or would go), without saving it. Answers valid with the issues; for an existing agent its current version and whether saving would change it; next_version is the version saving would make (an agent in the trash continues its numbering, in_trash says so). A valid document may come with notes (code, path, message): what saving allows but will not work as meant, for the network allowlist: allow_hosts empty, vaults with environment_variable entries without the network allowlist, an entry whose allowed_hosts the agent's allow_hosts do not cover, the same secret_name in two vaults (the first vault wins), no master key (no value goes in), no allowlist network in this installation.",
    method: "POST",
    path: "/api/agents/validate",
    effect: "read",
    input: z.object({ agent: Doc, group: Name.optional() }),
    async run(ctx, input) {
      const name = typeof input.agent.name === "string" ? input.agent.name : "";
      // One in a group out of reach is unknown: checked as a new agent
      const current = name ? await agentInReach(ctx, name) : null;
      const existing = current && !current.archived_at ? current : null;
      const trash = current?.archived_at ? { in_trash: true } : {};
      // In the group named, else where it is, else where a new one would go
      const group = input.group !== undefined ? await groupToMoveTo(ctx, input.group) : current ? groupOfDoc(current) : await groupForNew(ctx, undefined);
      const checked = await ctx.rt.agentRegistry.checkAgent(input.agent, { group, visible: groupsOf(ctx) });
      if (!checked.ok) {
        return {
          valid: false,
          issues: checked.issues.slice(0, MAX_ISSUES).map((i) => localizeIssue(i, ctx.locale)),
          ...(checked.issues.length > MAX_ISSUES ? { issues_total: checked.issues.length } : {}),
          current_version: existing?.version ?? null,
          changed: null,
          ...trash,
        };
      }
      // What saving allows but will not work as meant: the network allowlist and the vaults it binds
      const notes = await egressNotes(ctx, checked.spec);
      // A bound bundle its library withdrew: saving works, the runs wait until it is released again
      notes.push(...(await withdrawnNotes(ctx, checked.spec)));
      // Where its sandbox may run: runners no runner fits, or where its sandbox lives now
      notes.push(...(await placementNotes(ctx, checked.spec)));
      return {
        valid: true,
        issues: [],
        current_version: existing?.version ?? null,
        changed: existing ? canonical(existing.spec) !== canonical(checked.spec) : null,
        next_version: nextVersion(current, checked.spec),
        ...trash,
        effective: rights(checked.spec),
        ...(notes.length > 0 ? { notes } : {}),
      };
    },
  }),
  op({
    name: "agents.versions",
    description:
      "List an agent's versions, newest first, with the document of each, who saved it (by: the door rest, mcp, ui, cli, seed or assistant and, through the API, the token) and runs, how many runs worked with it.",
    method: "GET",
    path: "/api/agents/:name/versions",
    effect: "read",
    input: z.object({ name: Name, limit: Limit, cursor: Cursor }),
    async run(ctx, input) {
      // An agent of a group out of reach has no versions to show
      if (!(await agentInReach(ctx, input.name))) throw notFound(ctx.locale, "agent", input.name);
      const versions = await ctx.rt.agentRegistry.agentVersions(input.name);
      if (versions.length === 0) throw notFound(ctx.locale, "agent", input.name);
      const { items, next_cursor } = page(versions, input.cursor, input.limit);
      // Runs keep the version they worked with, so the history can say "212 runs ran with v6"
      const runs = new Map((await ctx.rt.store.runsPerVersion([input.name])).map((r) => [r.version, r.runs]));
      return { versions: items.map((v) => ({ ...v, runs: runs.get(v.version) ?? 0 })), ...(next_cursor ? { next_cursor } : {}) };
    },
  }),
  op({
    name: "agents.month",
    description:
      "The month of an agent's triggers on a schedule (in the web UI \"1 ran · 3 planned\"), by the calendar of the time zone `tz` (an IANA name, default UTC): for each trigger whose source is a cron source, or only `trigger`, its schedule and time zone, the runs it started in the month (`month`, YYYY-MM in the years 1970 to 2999, default the current one) — how many (`ran`), per day as runs.summary counts them (`days`: ended plainly, escalated, skipped, failed, cancelled, still open) and the newest 200 with number, start and status (`runs`, newest first; runs.list with agent and trigger has them all; an open run with the step it is at, `step` as runs.list names it: approval or question in waiting_approval, wait or batch in waiting) — and the runs its schedule will still start from now to the month's end (`planned`, per day in `planned_days`, the soonest 200 times in `next`), counted as system.metrics counts month.planned: each occurrence of a switched-on schedule starts one run of a switched-on agent, by its first switched-on trigger on it whose match accepts the occurrence's item (from cron:<source>, folder cron, subject \"Zeitplan <source>: <local date and time>\", unseen, no attachments), as the router decides; a pass takes one occurrence of a schedule, so of a schedule faster than the poll interval (POLL_INTERVAL_MS) one per interval counts; at most 2000 occurrences of a schedule are counted, and one call steps through the calendar at most 50000 times (in slices that leave the server free, from a cache of the occurrences per expression, zone and day); `planned_capped` is true when the count stopped at either (`planned` is then at least that). `idle` says why the schedule starts no runs of a trigger: agent_off, trigger_off, source_off, no_match (its match accepts none of the occurrences, or of the next one when none lies ahead in the month) or earlier_trigger (an earlier trigger of the agent takes the occurrences). Self-made schedules (self-scheduled runs; schedules.list) are counted apart: for each trigger the occurrences its active schedules will deliver from now to the month's end (`planned_self`, per day in `planned_self_days`, the soonest 200 in `next_self`; one run each, or one message into the open run that made the schedule; only while agent, trigger and tools let them deliver; at most 2000 of a schedule and within the same steps, `planned_self_capped`), and a trigger that is not on a cron source is listed too while it has active self-made schedules (its `schedule` and `timezone` empty, `planned` 0).",
    method: "GET",
    path: "/api/agents/:name/month",
    effect: "read",
    input: z.object({
      name: Name,
      month: CalendarMonth.optional(),
      tz: z.string().max(64).refine(knownZone, "issue.time_zone").optional(),
      trigger: Name.optional(),
    }),
    async run(ctx, input) {
      const record = await loadAgent(ctx, input.name);
      const tz = input.tz ?? "UTC";
      const now = Date.now();
      const iso = (n: number): string => new Date(n).toISOString();
      const month = input.month ?? zonedMonth(now, tz);
      const range = zonedMonthRange(month, tz);
      const sources = new Map((await ctx.rt.agentRegistry.listSources()).map((s) => [s.name, s.spec as SourceSpec]));
      // The occurrences in slices, within one budget of steps for the call
      const steps = new StepBudget();
      // Self-scheduled runs: a trigger with active self-made schedules has a month too, whatever its source
      const selfMade = await selfPlanned(ctx, Math.max(now, range.from), range.to, PLANNED_MAX, record.name, steps);
      const withOwn = new Set((await ctx.rt.store.listSchedules({ agent: record.name, state: "active" }, 1000)).map((s) => s.trigger));
      const onSchedule = record.spec.triggers.filter((t) => (sources.get(t.source)?.kind === "cron" || withOwn.has(t.id)) && (input.trigger === undefined || t.id === input.trigger));
      if (input.trigger !== undefined && onSchedule.length === 0) throw notFound(ctx.locale, "schedule_trigger", input.trigger);
      // What the schedules will start from now to the month's end, as system.metrics counts it, for this agent alone
      const planned = await schedules(ctx, Math.max(now, range.from), range.to, record.name, steps);
      try {
        const triggers = await Promise.all(
          onSchedule.map(async (tr) => {
            const filter: RunFilter = { agent: record.name, trigger: tr.id, since: iso(range.from), until: iso(range.to) };
            const [summary, rows] = await Promise.all([ctx.rt.store.summarizeRuns(filter, { tz, by: "day" }), ctx.rt.store.listRuns(MONTH_LIST_MAX + 1, filter)]);
            const source = sources.get(tr.source);
            const onCron = source?.kind === "cron";
            // The occurrences start runs of this trigger only where it is the one the agent takes them by
            const schedule = onCron ? planned.find((s) => s.source === tr.source) : undefined;
            const at = schedule?.takes.find((k) => k.agent === record.name && k.trigger === tr.id)?.at ?? [];
            // Why it takes none: judged by the occurrences in view, or without any there, by the schedule's next one
            const idle = onCron ? idleOf(record, tr, source, schedule && schedule.heads.length > 0 ? schedule.heads : nextHeads(tr.source, source, now)) : undefined;
            // Self-scheduled runs: what the trigger's own schedules will deliver, apart from the source's
            const own = selfMade.filter((p) => p.schedule.trigger === tr.id);
            const ownAt = own.flatMap((p) => p.at).sort((a, b) => a - b);
            return {
              trigger: tr.id,
              source: tr.source,
              schedule: onCron && typeof source?.params?.schedule === "string" ? source.params.schedule : "",
              timezone: onCron ? scheduleZone(source) : "",
              ran: summary.total,
              days: summary.buckets ?? [],
              runs: rows.slice(0, MONTH_LIST_MAX).map((r) => ({ run_id: r.run_id, no: r.no ?? null, ts_start: r.ts_start, status: r.status, outcome: r.outcome, ...(r.current ? { step: r.current.step } : {}) })),
              ...(rows.length > MONTH_LIST_MAX ? { more_runs: true } : {}),
              planned: at.length,
              // The schedule had more occurrences than are counted (PLANNED_MAX): `planned` is at least this
              planned_capped: schedule?.capped === true && at.length > 0,
              planned_days: perDay(at.map((n) => ({ at: n, weight: 1 })), tz),
              next: at.slice(0, MONTH_LIST_MAX).map(iso),
              ...(idle ? { idle } : {}),
              planned_self: ownAt.length,
              planned_self_capped: own.some((p) => p.capped),
              planned_self_days: perDay(ownAt.map((n) => ({ at: n, weight: 1 })), tz),
              next_self: ownAt.slice(0, MONTH_LIST_MAX).map(iso),
            };
          }),
        );
        return { agent: record.name, month, tz, from: iso(range.from), to: iso(range.to), triggers };
      } catch (err) {
        // A zone the runtime knows but the database does not (an old alias): the caller's mistake, as in runs.summary
        if (err instanceof Error && /time ?zone/i.test(err.message)) throw OpError.translated(400, "invalid_input", ctx.locale, "error.invalid_input", undefined, { issues: [{ path: "tz", message: t(ctx.locale, "issue.time_zone") }] });
        throw err;
      }
    },
  }),
  op({
    name: "agents.enable",
    description: "Switch an agent on and lift a pause.",
    method: "POST",
    path: "/api/agents/:name/enable",
    effect: "write",
    input: z.object({ name: Name }),
    run: (ctx, input) =>
      changeAgent(ctx, input.name, (spec) => {
        const { paused_reason: _paused, ...rest } = spec;
        return { ...rest, enabled: true };
      }),
  }),
  op({
    name: "agents.disable",
    description: "Switch an agent off; its triggers stop until it is enabled again.",
    method: "POST",
    path: "/api/agents/:name/disable",
    effect: "write",
    input: z.object({ name: Name }),
    run: (ctx, input) => changeAgent(ctx, input.name, (spec) => ({ ...spec, enabled: false })),
  }),
  op({
    name: "agents.backfill",
    description:
      "Hand a switched-on agent the items of its sources that came in at or after `since` (ISO-8601) and that it has not had: it takes those its triggers take now, as queued runs (they wait while it is paused). An item is routed once, when it arrives; this is how items from before the agent existed, was switched on or changed its triggers reach it — for example those a dry run showed (agents.dryrun answers with `since` for them). Items the agent had a run for are left alone.",
    method: "POST",
    path: "/api/agents/:name/backfill",
    effect: "write",
    costs: true,
    input: z.object({ name: Name, since: z.string().max(40).refine(isoTime, "issue.datetime") }),
    async run(ctx, input) {
      const record = await loadAgent(ctx, input.name);
      if (!record.spec.enabled) throw OpError.translated(409, "agent_disabled", ctx.locale, "error.agent_disabled", { name: input.name });
      const since = new Date(input.since).toISOString();
      const sources = [...new Set(record.spec.triggers.map((tr) => tr.source))];
      const runs = await offerInbox(ctx, { sources, since, agent: record.name });
      console.log(`[backfill] ${input.name} ab ${since} durch ${who(ctx)}: ${runs} Lauf/Läufe eingereiht`);
      return { agent: input.name, since, runs };
    },
  }),
  op({
    name: "agents.pause",
    description: "Pause an agent with a reason that the UI and the log show; agents.enable lifts it.",
    method: "POST",
    path: "/api/agents/:name/pause",
    effect: "write",
    input: z.object({ name: Name, reason: z.string().trim().min(1).max(500) }),
    run: (ctx, input) => changeAgent(ctx, input.name, (spec) => ({ ...spec, paused_reason: input.reason })),
  }),
  op({
    name: "agents.delete",
    description:
      "Move an agent to the trash (its versions and runs stay readable; agents.restore brings it back, switched off). Two calls: preview with confirm_token (it names the versions and runs that stay, the triggers that end and how many of its self-made schedules end with it), then confirm. Its self-made schedules end (agent_deleted); a restore does not bring them back.",
    method: "DELETE",
    path: "/api/agents/:name",
    effect: "delete",
    input: z.object({ name: Name, confirm_token: ConfirmToken }),
    async run(ctx, input) {
      const record = await loadAgent(ctx, input.name);
      const step = await confirmStep(ctx, "agents.delete", input.name, `${record.version}@${record.updated_at}`, input.confirm_token, {
        agent: input.name,
        version: record.version,
        // What stays for the audit: every version, numbered from 1 without gaps, and every run
        versions: record.version,
        runs: (await runTotals(ctx, [input.name])).get(input.name) ?? 0,
        triggers: record.spec.triggers.map((tr) => tr.id),
        // Self-scheduled runs: its open schedules end with it
        schedules: (await ctx.rt.store.listSchedules({ agent: input.name, state: "active" }, 1000)).length,
        effect: "moves the agent to the trash; runs and versions stay",
      });
      if (step) return step;
      await ctx.rt.agentRegistry.archiveAgent(input.name, saveOrigin(ctx));
      // Self-scheduled runs: its open schedules end (agent_deleted); a restore does not bring them back
      const schedulesEnded = await ctx.rt.store.endSchedules(input.name, "agent_deleted");
      return { done: true, agent: input.name, ...(schedulesEnded > 0 ? { schedules_ended: schedulesEnded } : {}) };
    },
  }),
  op({
    name: "agents.restore",
    description:
      "Bring back an older version, or an agent from the trash, as a new version. The content comes from the given version (default: the newest); whether the agent is on, its pause and its lock stay as they are now, and so do those of each trigger it still has; a trigger it no longer has comes back switched off. From the trash an agent comes back switched off.",
    method: "POST",
    path: "/api/agents/:name/restore",
    effect: "write",
    input: z.object({
      name: Name,
      version: z.coerce.number().int().min(1).optional(),
      expected_version: z.coerce.number().int().min(0).optional(),
    }),
    async run(ctx, input) {
      const record = await agentInReach(ctx, input.name);
      if (!record) throw notFound(ctx.locale, "agent", input.name);
      const from = input.version ?? record.version;
      const source = from === record.version ? record : await ctx.rt.agentRegistry.getAgentVersion(input.name, from);
      if (!source) throw notFound(ctx.locale, "version", `${input.name} v${from}`);
      const fromTrash = Boolean(record.archived_at);
      const spec = withState(structuredClone(source.spec), record.spec, fromTrash);
      publicNetworkStartTokenOnly(ctx, spec);
      await mcpToolsStartTokenOnly(ctx, spec, fromTrash ? null : record.spec);
      const result = saved(
        ctx.locale,
        await ctx.rt.agentRegistry.saveAgent(spec, { expectedVersion: input.expected_version ?? record.version, origin: saveOrigin(ctx), visible: groupsOf(ctx) }),
      );
      return { agent: await agentRow(ctx, result.record), restored_from: from, from_trash: fromTrash, changed: result.changed };
    },
  }),
  op({
    name: "agents.copy",
    description:
      "Copy an agent with its current version under a new name: the copy is switched off (without a pause reason), keeps a lock (restricted), starts at version 1 without runs, and goes into the agent's group or into `group`. What it uses (the sources of its triggers, memory stores, vaults, MCP servers, agents to delegate to) must lie in that group, as when it is saved (400 with issues otherwise); the start token's rules of a save hold too. A name taken, by an agent or one in the trash, is refused (409).",
    method: "POST",
    path: "/api/agents/:name/copy",
    effect: "write",
    input: z.object({ name: Name, new_name: Name, group: Name.optional() }),
    async run(ctx, input) {
      const record = await loadAgent(ctx, input.name);
      const group = input.group !== undefined ? await groupToMoveTo(ctx, input.group) : groupOfDoc(record);
      // A copy never takes over a name, nor the versions of one in the trash
      if (await ctx.rt.agentRegistry.getAgent(input.new_name)) {
        throw OpError.translated(409, "exists", ctx.locale, "error.exists", { what: t(ctx.locale, "what.agent"), name: input.new_name });
      }
      const { paused_reason: _paused, ...rest } = structuredClone(record.spec);
      const spec = { ...rest, name: input.new_name, enabled: false };
      publicNetworkStartTokenOnly(ctx, spec);
      await mcpToolsStartTokenOnly(ctx, spec, null);
      const result = saved(ctx.locale, await ctx.rt.agentRegistry.saveAgent(spec, { expectedVersion: 0, origin: saveOrigin(ctx), group, visible: groupsOf(ctx) }));
      console.log(`[agents] ${input.name} (v${record.version}) als ${input.new_name} in die Gruppe „${group}“ kopiert (${who(ctx)})`);
      return { agent: await agentRow(ctx, result.record), copied_from: { name: record.name, version: record.version }, created: true };
    },
  }),
  op({
    name: "agents.dryrun",
    description:
      "Dry run: the agent works through the newest items of its sources in the inbox (newest first, at most `limit`) as it would for real (the model is asked, the policy checked), but nothing changes and nothing is recorded; an event of a changing tool carries simulated: true. Also for agents still switched off; model calls cost tokens. Each item a trigger took has figures: model turns, tokens_in, tokens_out, cache_read, cache_write and cost_usd as a real run would book them (null: a price or the usage was missing), and duration_ms; totals adds them up. `since` is when the oldest item a trigger took came in: agents.backfill with it hands those items to the agent for real. With subject, text or files (name → Base64 or { base64, content_type }, at most 100 files and 10 MB; no one-time uploads) it tests that input instead of the inbox, as agents.run would hand it in: one item through the agent's first trigger on a source of kind manual whose match takes it, switched on or not, made up in memory and never stored (input: true). With `agent` (a whole document, checked as saving would, what only the start token or a token with full rights may give an agent included) it tests that draft instead of the saved agent, also one not created yet; nothing is saved. `group` (only with `agent`, as agents.validate takes it) names the group to check and test the draft in; without it, where the agent is or a new one would go. Through the assistant the dry run ends with the assistant's message: stopped: true when items were left; an item of a locked trigger reaches its model as a marker, and what its dry runs cost counts for the assistant (in the message's usage and system.metrics under assistant.dryrun), never in the agent's budget.",
    method: "POST",
    path: "/api/agents/:name/dryrun",
    effect: "read",
    costs: true,
    bodyLimit: UPLOAD_BODY_LIMIT,
    input: z.object({
      name: Name,
      limit: z.coerce.number().int().min(1).max(50).default(10),
      agent: Doc.optional(),
      /** The group a draft is checked and tested in, as agents.validate takes it */
      group: Name.optional(),
      subject: z.string().max(500).optional(),
      text: z.string().max(200_000).optional(),
      files: z.record(z.string().min(1).max(200), z.union([z.string(), z.object({ base64: z.string(), content_type: z.string().max(200).optional() })])).optional(),
    }),
    async run(ctx, input) {
      let record: AgentRecord;
      // A saved agent is tested where it is
      if (!input.agent && input.group !== undefined) throw invalid(ctx.locale, [keyed(["group"], "invalid", "issue.dryrun_group_draft")]);
      if (!input.agent) record = await loadAgent(ctx, input.name);
      else {
        // A draft: checked like a save, run as the version it would become, under the saved agent's locks
        const draft = { ...input.agent, name: input.name };
        // The start token's rules of a save hold for a draft too: a dry run calls tools that
        // only read for real, with the login of their MCP server, and its sandbox gets the draft's network
        publicNetworkStartTokenOnly(ctx, draft);
        // One in a group out of reach is unknown: the draft is tested as a new agent of the caller's group
        const current = await agentInReach(ctx, input.name);
        await mcpToolsStartTokenOnly(ctx, draft, current && !current.archived_at ? current.spec : null);
        // In the group named (the agent form's choice), else where it is, else where a new one would go
        const group = input.group !== undefined ? await groupToMoveTo(ctx, input.group) : current ? groupOfDoc(current) : await groupForNew(ctx, undefined);
        const checked = await ctx.rt.agentRegistry.checkAgent(draft, { group, visible: groupsOf(ctx) });
        if (!checked.ok) throw invalid(ctx.locale, checked.issues);
        const spec = current ? keepLocks(checked.spec, current.spec) : checked.spec;
        const now = new Date().toISOString();
        // The version is the one saving the draft as sent would make; the locks only shape the test
        record = { name: input.name, version: nextVersion(current, checked.spec), spec, created_at: current?.created_at ?? now, updated_at: now, group };
      }
      const given = input.subject !== undefined || input.text !== undefined || input.files !== undefined;
      // The caller's time (the assistant's message) stops it; what ran until then is the answer
      const result = given ? await dryRunInput(ctx.rt, record, await dryItem(ctx, record, input), ctx.signal) : await dryRunAgent(ctx.rt, record, input.limit, ctx.signal);
      // Model calls cost money and the dry run keeps no run: the log is its trace
      const what = `${input.agent ? "Entwurf von " : ""}${input.name} (v${record.version})${given ? " mit Eingabe" : ""}`;
      const cost = result.totals.cost_usd === null ? "Kosten unbekannt" : `${result.totals.cost_usd.toFixed(6)} USD`;
      console.log(`[dryrun] ${what} durch ${who(ctx)}: ${result.items.length} Item(s), ${result.totals.turns} Durchgang/Durchgänge, ${cost}`);
      const shown = await maskDryRun(ctx, record, result);
      return input.agent ? { ...shown, draft: true } : shown;
    },
  }),
  op({
    name: "agents.run",
    description:
      "Queue one pass for this agent now; the result arrives in runs.list. With subject, text or files (name → Base64, or name → { upload: <upload_id> } for a file sent to an address of uploads.create; at most 100 files and 10 MB) the input goes in as an item through the agent's trigger on a source of kind manual.",
    method: "POST",
    path: "/api/agents/:name/run",
    effect: "write",
    costs: true,
    bodyLimit: UPLOAD_BODY_LIMIT,
    input: z.object({
      name: Name,
      subject: z.string().max(500).optional(),
      text: z.string().max(200_000).optional(),
      files: z
        .record(
          z.string().min(1).max(200),
          z.union([z.string(), z.object({ base64: z.string(), content_type: z.string().max(200).optional() }), z.object({ upload: z.string().min(1).max(64) })]),
        )
        .optional(),
    }),
    async run(ctx, input) {
      const record = await loadAgent(ctx, input.name);
      let item: { item_id: string; source: string } | undefined;
      if (input.subject !== undefined || input.text !== undefined || input.files !== undefined) {
        if (!record.spec.enabled || record.spec.paused_reason) {
          throw OpError.translated(409, "agent_off", ctx.locale, "error.agent_off", { name: input.name });
        }
        // Files sent to a one-time address (uploads.create) are taken here; a run that does not come of it gives them back
        const owner = uploadOwner(ctx);
        const taken: Array<{ id: string; file: { filename: string; content_type: string; data: Buffer } }> = [];
        // Sizes and count before any upload is read: a call over the limits takes nothing
        const named = Object.values(input.files ?? {}).flatMap((f) => (typeof f === "object" && "upload" in f ? [f.upload] : []));
        if (named.length > 0) {
          const sizes = ctx.rt.uploads ? await ctx.rt.uploads.sizes(named, owner) : new Map<string, number>();
          const missing = named.find((id) => !sizes.has(id));
          if (missing) throw OpError.translated(400, "upload_missing", ctx.locale, "error.upload_missing", { id: missing });
          const inline = Object.values(input.files ?? {}).reduce((n, f) => n + (typeof f === "string" ? f.length : "base64" in f ? f.base64.length : 0), 0);
          const bytes = [...sizes.values()].reduce((n, b) => n + b, 0) + Math.floor((inline * 3) / 4);
          const count = Object.keys(input.files ?? {}).length;
          if (bytes > MANUAL_MAX_BYTES || count > MANUAL_MAX_FILES) {
            throw OpError.translated(400, "unavailable", ctx.locale, "error.unavailable", {
              reason: count > MANUAL_MAX_FILES ? t(ctx.locale, "reason.manual_files", { files: count, max: MANUAL_MAX_FILES }) : t(ctx.locale, "reason.manual_bytes", { bytes, max: MANUAL_MAX_BYTES }),
            });
          }
        }
        try {
          const files: Array<{ filename: string; data: Buffer; contentType?: string }> = [];
          for (const [filename, f] of Object.entries(input.files ?? {})) {
            if (typeof f === "string") files.push({ filename, data: Buffer.from(f, "base64") });
            else if ("upload" in f) {
              const got = ctx.rt.uploads ? await ctx.rt.uploads.take(f.upload, owner) : null;
              if (!got) throw OpError.translated(400, "upload_missing", ctx.locale, "error.upload_missing", { id: f.upload });
              taken.push({ id: f.upload, file: got });
              files.push({ filename, data: got.data, contentType: got.content_type });
            } else files.push({ filename, data: Buffer.from(f.base64, "base64"), ...(f.content_type ? { contentType: f.content_type } : {}) });
          }
          // The agent's first enabled trigger on a manual source whose match takes this
          // input; the pass picks the same trigger, so the item cannot fall through
          // Manual sources that are switched on: a trigger on one that is off takes nothing
          const kinds = new Map((await ctx.rt.agentRegistry.listSources()).filter((s) => s.spec.enabled).map((s) => [s.name, s.spec.kind]));
          const manual = record.spec.triggers.filter((tr) => tr.enabled && kinds.get(tr.source) === "manual");
          if (manual.length === 0) throw OpError.translated(400, "no_manual_trigger", ctx.locale, "error.no_manual_trigger", { name: input.name });
          const probe = (source: string): IncomingItem => ({
            source,
            kind: "manual",
            id: "",
            folder: "manual",
            payload: {
              from: "manual:api",
              to: [],
              subject: manualSubject(source, input.subject),
              date: new Date().toISOString(),
              bodyText: input.text ?? "",
              seen: false,
              attachments: files.map((f) => ({ filename: f.filename, contentType: f.contentType ?? "application/octet-stream", size: f.data.length, content: "" })),
              meta: { by: "api", agent: input.name },
            },
          });
          const trigger = manual.find((tr) => matchesCriteria(tr.match, probe(tr.source)));
          if (!trigger) {
            throw OpError.translated(400, "manual_no_match", ctx.locale, "error.manual_no_match", { name: input.name, triggers: manual.map((tr) => tr.id).join(", ") });
          }
          await ctx.rt.triggers.refresh();
          try {
            const id = await ctx.rt.triggers.enqueueManual(trigger.source, {
              ...(input.subject !== undefined ? { subject: input.subject } : {}),
              ...(input.text !== undefined ? { text: input.text } : {}),
              files,
              agent: input.name,
            });
            item = { item_id: id, source: trigger.source };
          } catch (err) {
            if (err instanceof ManualBusyError) throw OpError.translated(503, "busy", ctx.locale, "error.queue_full");
            if (!(err instanceof ManualInputError)) {
              // File system or database: the details go to the log, not to the caller
              console.error(`[agents.run] ${input.name}: ${err instanceof Error ? err.message : String(err)}`);
              throw OpError.translated(503, "unavailable", ctx.locale, "error.unavailable", { reason: t(ctx.locale, "reason.uploads_failed") });
            }
            // The refusal in the caller's language
            throw OpError.translated(400, "unavailable", ctx.locale, "error.unavailable", { reason: reasonOf(ctx.locale, err) });
          }
        } catch (err) {
          for (const tk of taken) await ctx.rt.uploads?.restore(tk.id, owner, tk.file).catch(() => undefined);
          throw err;
        }
      }
      const res = ctx.rt.scheduler.enqueue({ reason: "api", onlyAgent: input.name });
      return { ...res, ...(item ?? {}), scheduler: await schedulerInReach(ctx, ctx.rt.scheduler.status()) };
    },
  }),
];

/** Who an upload belongs to: the start token, or one client token */
function uploadOwner(ctx: OpContext): string {
  return ctx.caller.kind === "client" ? `client:${ctx.caller.id}` : ctx.caller.kind;
}

const uploadOps: Operation[] = [
  op({
    name: "uploads.create",
    description:
      "A one-time address to upload one file without the bearer, for clients that cannot send a file as Base64 inside a call: PUT the file's bytes to `url` (a full address when ERGANDO_PUBLIC_URL is set, else a path on this server) within 15 minutes (at most 10 MB, once), then name it within the hour in agents.run as files: { \"<name>\": { upload: \"<upload_id>\" } }. Only runs started with the same token take it; at most 20 uploads wait per token.",
    method: "POST",
    path: "/api/uploads",
    effect: "write",
    input: z.object({ filename: z.string().min(1).max(200), content_type: z.string().min(1).max(200).optional() }),
    async run(ctx, input) {
      const store = ctx.rt.uploads;
      if (!store) throw OpError.translated(503, "unavailable", ctx.locale, "error.unavailable", { reason: "uploads" });
      let made;
      try {
        made = await store.create({ filename: input.filename, ...(input.content_type ? { content_type: input.content_type } : {}), max_bytes: MANUAL_MAX_BYTES, owner: uploadOwner(ctx) });
      } catch (err) {
        if (err instanceof UploadsFullError) throw OpError.translated(429, "uploads_full", ctx.locale, "error.uploads_full", { count: UPLOADS_PER_OWNER });
        throw err;
      }
      const { id, token, expires_at } = made;
      const path = `/upload/${token}`;
      // Under the tenant's address: its public address carries /t/<tenant> already
      return { upload_id: id, url: ctx.rt.config.publicUrl ? `${ctx.rt.config.publicUrl}${path}` : `${tenantPath(ctx.rt.tenant?.id ?? DEFAULT_TENANT)}${path}`, method: "PUT", expires_at, max_bytes: MANUAL_MAX_BYTES };
    },
  }),
];

// ---------- Vault ----------

/**
 * A vault's or an entry's name: as the registry's names, so never a slash
 * (else `a` + `b/c` and `a/b` + `c` would be one entry). The
 * memory's operations keep their own Name.
 */
const VaultName = RegistryName;

/** The vault, or why there is none in this process */
function vaultOf(ctx: OpContext): VaultStore {
  if (!ctx.rt.vault) throw OpError.translated(503, "unavailable", ctx.locale, "error.unavailable", { reason: "no vault in this process" });
  return ctx.rt.vault;
}

/** A vault the caller reaches: one in a group out of reach is unknown, as one that is not there */
async function vaultInReach(ctx: OpContext, name: string): Promise<void> {
  if (groupsOf(ctx) === null) return;
  const vault = await vaultOf(ctx).getVault(name);
  if (vault && !reaches(ctx, vault.group)) throw notFound(ctx.locale, "vault", name);
}

/** Of the places an entry is named, those the caller reaches: providers and libraries belong to the whole tenant */
async function usedInReach(ctx: OpContext, used: Map<string, string[]>): Promise<Map<string, string[]>> {
  if (groupsOf(ctx) === null) return used;
  const [agents, sources, servers] = await Promise.all([
    ctx.rt.agentRegistry.listAgents(),
    ctx.rt.agentRegistry.listSources(),
    ctx.rt.mcp ? ctx.rt.mcp.servers.list() : Promise.resolve([]),
  ]);
  const shown = new Set([
    ...inReach(ctx, agents).map((a) => `agent:${a.name}`),
    ...inReach(ctx, sources).map((x) => `source:${x.name}`),
    ...servers.filter((x) => reaches(ctx, groupOfDoc(x))).map((x) => `mcp_server:${x.name}`),
  ]);
  return new Map([...used].map(([k, list]) => [k, list.filter((w) => w.startsWith("provider:") || w.startsWith("library:") || shown.has(w))]));
}

/**
 * Secrets are the start token's (or a full token's) to set: whoever sets an entry decides what a
 * source or a provider sends where; reading the names is for every token.
 */
function startTokenForVault(ctx: OpContext): void {
  requireAdminister(ctx, "error.forbidden_vault");
}

/** A vault's refusal as an answer: never with a value */
function vaultFailure(ctx: OpContext, err: unknown): never {
  if (err instanceof WrongMasterKey) throw OpError.translated(409, "wrong_master_key", ctx.locale, "error.vault_wrong_key", { sealed: err.sealedWith });
  if (!(err instanceof VaultError)) throw err;
  const p = err.params;
  switch (err.code) {
    case "no_master_key":
      throw OpError.translated(503, "no_master_key", ctx.locale, "error.vault_no_key");
    case "bad_name":
      throw invalid(ctx.locale, [keyed(p["field"] ?? "name", "invalid", "issue.name_format")]);
    case "bad_value":
      // Which rule the value breaks, never the value
      throw invalid(ctx.locale, [
        p["rule"] === "short"
          ? keyed("value", "invalid", "error.credential_env_short", { min: Number(p["min"] ?? 8) })
          : keyed("value", "invalid", p["rule"] === "bearer" ? "error.credential_bearer_chars" : p["rule"] === "visible" ? "error.credential_visible_chars" : "error.credential_control_chars"),
      ]);
    // Egress proxy and environment_variable entries
    case "bad_env":
      throw invalid(ctx.locale, [envIssue(p)]);
    case "env_only":
      throw OpError.translated(400, "env_only", ctx.locale, "error.credential_env_only");
    case "rekey_needed":
      throw OpError.translated(409, "vault_rekey_needed", ctx.locale, "error.vault_rekey_needed", { sealed: p["sealed"] ?? "", current: p["current"] ?? "" }, {
        foreign_keys: err.foreignKeys,
      });
    case "unknown_vault":
      throw notFound(ctx.locale, "vault", p["vault"] ?? "");
    case "vault_archived":
      throw OpError.translated(409, "archived", ctx.locale, "error.vault_archived", { name: p["vault"] ?? "" });
    case "unknown_credential":
      throw notFound(ctx.locale, "credential", p["ref"] ?? "");
    case "type_later":
      throw OpError.translated(400, "type_later", ctx.locale, "error.credential_type_later", { type: p["type"] ?? "" });
    // An mcp_oauth entry is the MCP client's
    case "oauth_only":
      throw OpError.translated(400, "oauth_only", ctx.locale, "error.credential_oauth_only", { ref: p["ref"] ?? "" });
    case "too_large":
      throw OpError.translated(413, "too_large", ctx.locale, "error.credential_too_large", { kb: CREDENTIAL_MAX_BYTES / 1024 });
    case "exists":
      throw OpError.translated(409, "exists", ctx.locale, "error.vault_exists", { name: p["vault"] ?? "" });
    case "other_group":
      throw OpError.translated(409, "other_group", ctx.locale, "error.vault_other_group", { name: p["vault"] ?? "", group: p["group"] ?? "" });
    default:
      // no_value and credential_archived come only from resolving, which no operation does
      throw OpError.translated(400, err.code, ctx.locale, "error.invalid_input");
  }
}

// ---------- Egress proxy and environment_variable entries ----------

/** allowed_hosts of an environment_variable entry: 1 to 20 host patterns (the remote CLI takes them comma-separated); the vault checks each */
const HostList = z.array(z.string().max(255)).min(1).max(ENV_HOSTS_MAX);

/** Which rule of an environment_variable entry a request breaks, as an issue at its field */
function envIssue(p: Record<string, string>): RegistryIssue {
  const field = p["field"] ?? "secret_name";
  switch (p["rule"]) {
    case "format":
      return keyed(field, "invalid", "issue.secret_name_format");
    case "reserved":
      return keyed(field, "invalid", "issue.secret_name_reserved", { name: p["name"] ?? "" });
    case "taken":
      return keyed(field, "duplicate", "issue.secret_name_taken", { vault: p["vault"] ?? "", other: p["other"] ?? "", name: p["name"] ?? "" });
    case "required":
      return keyed(field, "missing", "issue.env_required");
    case "pattern":
      return keyed(p["index"] !== undefined ? `${field}[${p["index"]}]` : field, "invalid", "issue.host_pattern");
    case "count":
      return keyed(field, "invalid", "issue.too_big", { max: ENV_HOSTS_MAX });
    case "none":
      return keyed(field, "invalid", "issue.injection_none");
    default:
      return keyed(field, "invalid", "error.invalid_input");
  }
}

/**
 * What agents.validate notes for a valid document: what saving
 * allows, but will not work as the author likely means it.
 */
/** The bound bundles a library has withdrawn, as notes of agents.validate */
async function withdrawnNotes(ctx: OpContext, spec: Agent): Promise<Array<{ code: string; path: string; message: string }>> {
  if (spec.skills.length === 0) return [];
  const bundles = new Map((await ctx.rt.agentRegistry.listSkills()).map((s) => [s.name, s]));
  return spec.skills.flatMap((name, i) => {
    const o = bundles.get(name)?.origin;
    if (!o?.withdrawn) return [];
    return [{ code: "skill_withdrawn", path: `skills[${i}]`, message: t(ctx.locale, "note.skill_withdrawn", { name, library: o.library, reason: say(ctx.locale, o.withdrawn.reason) }) }];
  });
}

async function egressNotes(ctx: OpContext, spec: Agent): Promise<Array<{ code: string; path: string; message: string }>> {
  const notes: Array<{ code: string; path: string; message: string }> = [];
  const network = spec.policy?.network ?? "none";
  const allow = spec.policy?.allow_hosts ?? [];
  if (network === "allowlist" && allow.length === 0) notes.push({ code: "allowlist_without_hosts", path: "policy.allow_hosts", message: t(ctx.locale, "note.allowlist_without_hosts") });
  // Each trigger's network as its runs get it: hosts a trigger names make the agent's public network the allowlist
  // of just these, and hosts under the network none do nothing
  let allowlist = network === "allowlist";
  spec.triggers.forEach((tr, i) => {
    const own = tr.policy ?? {};
    const eff = effectiveTrigger(spec, tr).effective.policy;
    const at = `triggers[${i}].policy.allow_hosts`;
    if (eff.network === "allowlist") allowlist = true;
    if (eff.network === "allowlist" && network === "public" && own.allow_hosts && own.network !== "allowlist") {
      notes.push({ code: "trigger_hosts_allowlist", path: at, message: t(ctx.locale, "note.trigger_hosts_allowlist", { trigger: tr.id }) });
    }
    if (eff.network === "allowlist" && eff.allow_hosts.length === 0 && !(network === "allowlist" && allow.length === 0 && !own.allow_hosts)) {
      notes.push({ code: "trigger_allowlist_without_hosts", path: at, message: t(ctx.locale, "note.trigger_allowlist_without_hosts", { trigger: tr.id }) });
    }
    if (eff.network === "none" && (own.allow_hosts?.length ?? 0) > 0) {
      notes.push({ code: "trigger_hosts_unused", path: at, message: t(ctx.locale, "note.trigger_hosts_unused", { trigger: tr.id }) });
    }
  });
  const vaults = spec.vaults ?? [];
  const entries = vaults.length > 0 && ctx.rt.vault ? await ctx.rt.vault.envEntries(vaults) : [];
  if (entries.length > 0 && !allowlist) {
    const list = [...new Set(entries.map((e) => e.secret_name))].join(", ");
    notes.push({ code: "vaults_without_allowlist", path: "vaults", message: t(ctx.locale, "note.vaults_without_allowlist", { list, network }) });
  }
  if (entries.length > 0 && allowlist) {
    const { active, shadowed } = bindEntries(entries);
    for (const e of active) {
      // With the agent's public network every host is allowed; a trigger that narrows it names its own hosts
      const outside = network === "public" ? [] : e.allowed_hosts.filter((h) => !patternCovered(h, allow));
      if (outside.length > 0) {
        notes.push({ code: "entry_hosts_outside", path: "vaults", message: t(ctx.locale, "note.entry_hosts_outside", { ref: `${e.vault}/${e.name}`, secret_name: e.secret_name, list: outside.join(", ") }) });
      }
    }
    for (const sh of shadowed) {
      notes.push({ code: "secret_name_shadowed", path: "vaults", message: t(ctx.locale, "note.secret_name_shadowed", { secret_name: sh.secret_name, vault: sh.vault, shadowed: sh.shadowed.join(", ") }) });
    }
    if (!ctx.rt.config.masterKey) notes.push({ code: "egress_no_master_key", path: "vaults", message: t(ctx.locale, "note.egress_no_master_key") });
  }
  if (allowlist) {
    const reason = await egressOff(ctx);
    if (reason) notes.push({ code: "egress_unavailable", path: "policy.network", message: t(ctx.locale, "note.egress_unavailable", { reason: say(ctx.locale, reason) }) });
  }
  return notes;
}

/**
 * Placements no runner can serve, as notes of agents.validate: runners it names that are not there, the
 * agent's or a trigger's placement that no runner fits (with its network: the allowlist only where a runner reaches
 * the egress proxy), only runners switched off, and the agent's sandbox living on a runner it no longer allows
 */
async function placementNotes(ctx: OpContext, spec: Agent): Promise<Array<{ code: string; path: string; message: string }>> {
  const pool = ctx.rt.runners;
  // Nothing named is any runner: whether sandboxes run at all, and with which network, the notes on the egress say
  if (!pool || (!spec.sandbox?.runners && !spec.sandbox?.requires && !spec.triggers.some((tr) => tr.sandbox))) return [];
  const notes: Array<{ code: string; path: string; message: string }> = [];
  const states = await pool.states(false);
  const names = new Set(states.map((s) => s.name));
  const unknown = [...new Set([...(spec.sandbox?.runners ?? []), ...spec.triggers.flatMap((tr) => tr.sandbox?.runners ?? [])])].filter((r) => !names.has(r));
  if (unknown.length > 0) notes.push({ code: "runner_unknown", path: "sandbox.runners", message: t(ctx.locale, "note.runner_unknown", { list: unknown.join(", ") }) });
  const said = new Set<string>();
  const check = (path: string, network: string, placement: Parameters<typeof placementMisfit>[1], trigger?: string): void => {
    const fit = states.filter((s) => s.state !== "unusable" && !placementMisfit({ name: s.name, attributes: s.attributes, arch: s.load?.arch ?? null }, placement));
    const who = trigger ? t(ctx.locale, "note.placement_trigger", { trigger }) : t(ctx.locale, "note.placement_agent");
    let note: { code: string; message: string } | null = null;
    if (fit.length === 0) note = { code: "placement_impossible", message: t(ctx.locale, "note.placement_impossible", { who }) };
    else if (fit.every((s) => !s.enabled)) note = { code: "placement_disabled", message: t(ctx.locale, "note.placement_disabled", { who, list: fit.map((s) => s.name).join(", ") }) };
    else if (network === "allowlist" && fit.every((s) => s.health !== null && (s.health.egress?.state ?? "off") === "off")) {
      note = { code: "placement_no_egress", message: t(ctx.locale, "note.placement_no_egress", { who, list: fit.map((s) => s.name).join(", ") }) };
    } else if (network === "public" && fit.every((s) => s.health?.public === false)) {
      note = { code: "placement_no_public", message: t(ctx.locale, "note.placement_no_public", { who, list: fit.map((s) => s.name).join(", ") }) };
    }
    if (note && !said.has(`${note.code}|${note.message}`)) {
      said.add(`${note.code}|${note.message}`);
      notes.push({ ...note, path });
    }
  };
  const own = { ...(spec.sandbox?.runners ? { runners: spec.sandbox.runners } : {}), ...(spec.sandbox?.requires ? { requires: spec.sandbox.requires } : {}) };
  check("sandbox", spec.policy?.network ?? "none", own);
  const shared = (spec.sandbox?.scope ?? "agent") === "agent";
  spec.triggers.forEach((tr, i) => {
    const eff = effectiveTrigger(spec, tr).effective;
    if (tr.sandbox || eff.policy.network !== (spec.policy?.network ?? "none")) check(`triggers[${i}].sandbox`, eff.policy.network, eff.placement, tr.id);
    // One sandbox for all triggers: a trigger's narrowing is met only while it lives where the trigger allows
    if (shared && (tr.sandbox?.runners || tr.sandbox?.requires)) notes.push({ code: "placement_shared", path: `triggers[${i}].sandbox`, message: t(ctx.locale, "note.placement_shared", { trigger: tr.id }) });
  });
  // The agent's sandboxes live where they were made: one on a runner the agent no longer allows waits for a reset
  for (const p of await pool.store.placementsOf({ agent: spec.name })) {
    if (p.scope !== "agent") continue;
    const s = states.find((x) => x.name === p.runner);
    const misfit = s ? placementMisfit({ name: s.name, attributes: s.attributes, arch: s.load?.arch ?? null }, own) : null;
    if (misfit) notes.push({ code: "placement_stranded", path: "sandbox.runners", message: t(ctx.locale, "note.placement_stranded", { id: p.id, runner: p.runner }) });
  }
  return notes;
}

/** What `work` gives within `ms`, else the fallback's (a later rejection of `work` is handled by the race) */
async function within<T>(work: Promise<T>, ms: number, fallback: () => T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback()), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Why this installation's sandboxes have no allowlist network, or null (the provider asked for at most 3 s); codes until said */
async function egressOff(ctx: OpContext): Promise<Text | null> {
  const provider = ctx.rt.sandboxes;
  if (!provider) return ctx.rt.sandboxReason ?? said("egress.no_sandboxes");
  if (!ctx.rt.egress) return said("egress.no_proxy");
  let timer: NodeJS.Timeout | undefined;
  const health = await Promise.race([
    provider.health().catch(() => null),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), 3_000);
    }),
  ]);
  clearTimeout(timer);
  if (!health) return null;
  const state = ctx.rt.egress.state(health.egress);
  return state.state === "off" ? (state.reason ?? said("egress.off")) : null;
}

/** A changed value holds from the next run on, without a restart: sources and providers are built anew */
async function afterVaultChange(ctx: OpContext): Promise<void> {
  await ctx.rt.triggers.refresh();
  await ctx.rt.models.refresh();
  // Runners too: a token set anew holds for the next call
  await ctx.rt.runners?.refresh();
}

const vaultOps: Operation[] = [
  op({
    name: "vaults.list",
    description:
      "List the vaults with how many entries each has and how many have a value, and how the master key fits: master_key.state (ok, unused, missing, wrong), master_key.configured (whether ERGANDO_MASTER_KEY is set; without it no value can be set), and for missing or wrong the fingerprints of the other keys that sealed values (sealed_with, foreign_keys with how many values each). Values are never given out, by no operation.",
    method: "GET",
    path: "/api/vaults",
    effect: "read",
    input: z.object({}),
    async run(ctx) {
      const store = vaultOf(ctx);
      // Those of the groups the caller reaches
      return { master_key: await store.keyState(), vaults: inReach(ctx, await store.listVaults()) };
    },
  }),
  op({
    name: "vaults.create",
    description:
      "Create a vault, a named folder of secrets that sources and providers name as ${vault:<vault>/<entry>}. group: the group it goes into, default the caller's first group (default for a token without groups); only agents, sources and MCP servers of that group use it. Only the start token (API_TOKEN) or a token with full rights may do this.",
    method: "POST",
    path: "/api/vaults",
    effect: "write",
    input: z.object({ name: VaultName, description: z.string().max(500).optional(), group: Name.optional() }),
    async run(ctx, input) {
      startTokenForVault(ctx);
      // A vault in the trash of a group out of reach is not the caller's to make again
      const was = await vaultOf(ctx).getVault(input.name);
      if (was && !reaches(ctx, was.group)) throw OpError.translated(409, "exists", ctx.locale, "error.exists", { what: t(ctx.locale, "what.vault"), name: input.name });
      // One in the trash comes back in its own group; createVault refuses another one named
      const group = was?.archived_at && input.group === undefined ? was.group : await groupForNew(ctx, input.group);
      try {
        const vault = await vaultOf(ctx).createVault({ name: input.name, ...(input.description ? { description: input.description } : {}), by: who(ctx), group });
        console.log(`[vault] Tresor ${input.name} angelegt durch ${who(ctx)}`);
        return { vault };
      } catch (err) {
        vaultFailure(ctx, err);
      }
    },
  }),
  op({
    name: "vaults.archive",
    description:
      "Archive a vault: every value in it is deleted, its entries stay (archived) for the audit, and sources or providers that name one of them stop until they get another. Two calls: preview with confirm_token, then confirm. Only the start token (API_TOKEN) or a token with full rights may do this.",
    method: "DELETE",
    path: "/api/vaults/:name",
    effect: "delete",
    input: z.object({ name: VaultName, confirm_token: ConfirmToken }),
    async run(ctx, input) {
      startTokenForVault(ctx);
      const store = vaultOf(ctx);
      await vaultInReach(ctx, input.name);
      const vault = await store.getVault(input.name);
      if (!vault) throw notFound(ctx.locale, "vault", input.name);
      // Archived already: nothing to confirm, and saying so lets a client repeat the call
      if (vault.archived_at) return { done: true, name: input.name, archived: 0, already: true };
      // Of the places the caller reaches
      const used = await usedInReach(ctx, await vaultUsage(ctx));
      const users = [...used.entries()].filter(([k]) => k.startsWith(`${input.name}/`)).flatMap(([, v]) => v);
      // The state of the preview: a vault created anew, or entries set since, need a new one
      const state = `${vault.created_at}|${vault.entries}|${vault.set}`;
      const step = await confirmStep(ctx, "vaults.archive", input.name, state, input.confirm_token, {
        name: input.name,
        entries: vault.entries,
        used_in: [...new Set(users)],
        effect: "every value in it is deleted; the entries stay for the audit",
      });
      if (step) return step;
      let archived: number;
      try {
        ({ archived } = await store.archiveVault(input.name, who(ctx)));
      } catch (err) {
        vaultFailure(ctx, err);
      }
      console.log(`[vault] Tresor ${input.name} archiviert durch ${who(ctx)} (${archived} Einträge)`);
      await afterVaultChange(ctx);
      return { done: true, name: input.name, archived };
    },
  }),
  op({
    name: "credentials.list",
    description:
      "List the entries of the vaults (or of one): name, reference ${vault:<vault>/<entry>}, kind, whether a value is set, when and by whom, whether archived, and where it is used (sources, providers, external MCP servers, skills libraries, runners, and agents that bind the vault of an environment_variable entry). An mcp_oauth entry (the login at an external MCP server) shows under oauth its server, the state (ok, needs_login, refresh_failed, wrong_key), the authorization server (issuer), scope, expiry and how Ergando registered there, never a token. An environment_variable entry also shows its secret_name (the variable a sandbox with the network allowlist sees), allowed_hosts, injection_location {header, body} and placeholder (what the variable holds in the sandbox; stable, not secret). Never a value: there is no operation that gives one out.",
    method: "GET",
    path: "/api/credentials",
    effect: "read",
    input: z.object({ vault: VaultName.optional() }),
    async run(ctx, input) {
      const store = vaultOf(ctx);
      if (input.vault) await vaultInReach(ctx, input.vault);
      const used = await usedInReach(ctx, await vaultUsage(ctx));
      // The entries of the vaults the caller reaches
      const vaults = groupsOf(ctx) === null ? null : new Set(inReach(ctx, await store.listVaults()).map((v) => v.name));
      const rows = (await store.listCredentials(input.vault)).filter((r) => vaults === null || vaults.has(r.vault));
      return { credentials: rows.map((r) => ({ ...r, used_in: used.get(`${r.vault}/${r.name}`) ?? [] })) };
    },
  }),
  op({
    name: "credentials.set",
    description:
      "Set the value of an entry in a vault, creating the entry when it is new (an archived one comes back); the value it had is replaced and cannot be brought back. Kind (type) secret (a password, as for IMAP), static_bearer (a fixed key, as for a model provider: visible ASCII only, no spaces) or environment_variable (a key a script in a sandbox with the network allowlist uses; visible ASCII only); without type an entry keeps its kind and a new one is a secret; an mcp_oauth entry (the login at an external MCP server) is written only by mcp_servers.login and its renewals and refused here (400 oauth_only), and an existing one keeps its kind until it is archived. An environment_variable entry needs secret_name (the variable, like NOTION_API_KEY: capital letters, digits, _; not one Ergando or a program uses, such as PATH, HOME, *_PROXY, NODE_*, PYTHON*, SSL_CERT_*, LD_*, ERGANDO_*) and allowed_hosts (1 to 20 hosts like api.notion.com, or *.example.com for every subdomain); injection_location says where the proxy puts the value in (header: in header values, the default; body: also in a request body without Content-Encoding, up to 8 MB), never in the path or query. The sandbox sees only a placeholder (credentials.list shows it): the egress proxy replaces it with the value for the entry's hosts that the agent's allow_hosts cover, over HTTPS, and replaces the value in answers with the placeholder again. Its fields given again replace those it had; left out, they stay. Sources and providers never use such an entry (${vault:…} resolves secret and static_bearer only). No value holds control characters (line breaks, tabs). The value goes in the JSON body only, never in the address. While values sealed under another master key are stored (vaults.list: master_key.state wrong), setting needs rekey: true, so a typo in ERGANDO_MASTER_KEY does not seal new values under the wrong key (409 vault_rekey_needed). The value is sealed with ERGANDO_MASTER_KEY and never given back; sources and providers that name the entry use it from their next request, without a restart. Only the start token (API_TOKEN) or a token with full rights may do this; with rekey only the start token.",
    method: "PUT",
    path: "/api/credentials/:vault/:name",
    effect: "write",
    // It replaces a secret for good and brings archived entries back (MCP: destructive)
    destructive: true,
    // A value in the address ends up in proxy logs and histories
    bodyOnly: ["value"],
    input: z.object({
      vault: VaultName,
      name: VaultName,
      type: z.enum(CREDENTIAL_TYPES).optional(),
      value: z.string().min(1).max(CREDENTIAL_MAX_BYTES),
      description: z.string().max(500).optional(),
      rekey: Flag.optional(),
      // Egress proxy and environment_variable entries
      secret_name: z.string().max(128).optional(),
      allowed_hosts: HostList.optional(),
      injection_location: z.object({ header: Flag.optional(), body: Flag.optional() }).strict().optional(),
    }),
    async run(ctx, input) {
      startTokenForVault(ctx);
      // Sealing anew under another master key is the start token's alone, a full token's not
      if (input.rekey === true) requireStartToken(ctx, "error.forbidden_rekey");
      await vaultInReach(ctx, input.vault);
      let row;
      try {
        row = await vaultOf(ctx).setCredential({
          vault: input.vault,
          name: input.name,
          ...(input.type !== undefined ? { type: input.type } : {}),
          value: input.value,
          ...(input.description !== undefined ? { description: input.description } : {}),
          by: who(ctx),
          rekey: input.rekey === true,
          ...(input.secret_name !== undefined ? { secret_name: input.secret_name } : {}),
          ...(input.allowed_hosts !== undefined ? { allowed_hosts: input.allowed_hosts } : {}),
          ...(input.injection_location !== undefined
            ? {
                injection_location: {
                  ...(input.injection_location.header !== undefined ? { header: input.injection_location.header } : {}),
                  ...(input.injection_location.body !== undefined ? { body: input.injection_location.body } : {}),
                },
              }
            : {}),
        });
      } catch (err) {
        vaultFailure(ctx, err);
      }
      console.log(`[vault] ${input.vault}/${input.name} gesetzt durch ${who(ctx)}`);
      await afterVaultChange(ctx);
      return { credential: row };
    },
  }),
  op({
    name: "credentials.archive",
    description:
      "Archive an entry of a vault: its value is deleted, the entry stays for the audit, and what names it stops until it gets another. Two calls: preview with confirm_token, then confirm. Only the start token (API_TOKEN) or a token with full rights may do this.",
    method: "DELETE",
    path: "/api/credentials/:vault/:name",
    effect: "delete",
    input: z.object({ vault: VaultName, name: VaultName, confirm_token: ConfirmToken }),
    async run(ctx, input) {
      startTokenForVault(ctx);
      await vaultInReach(ctx, input.vault);
      const store = vaultOf(ctx);
      const ref = `${input.vault}/${input.name}`;
      const row = await store.getCredential(input.vault, input.name);
      if (!row) throw notFound(ctx.locale, "credential", ref);
      if (row.archived_at) return { done: true, already: true, credential: row };
      const step = await confirmStep(ctx, "credentials.archive", ref, row.set_at ?? row.created_at, input.confirm_token, {
        ref: row.ref,
        used_in: (await usedInReach(ctx, await vaultUsage(ctx))).get(ref) ?? [],
        effect: "its value is deleted; the entry stays for the audit",
      });
      if (step) return step;
      let archived;
      try {
        archived = await store.archiveCredential(input.vault, input.name, who(ctx));
      } catch (err) {
        vaultFailure(ctx, err);
      }
      console.log(`[vault] ${ref} archiviert durch ${who(ctx)}`);
      await afterVaultChange(ctx);
      return { done: true, credential: archived };
    },
  }),
];

// ---------- Memory ----------

/** The memory, or why there is none in this process */
function memoryOf(ctx: OpContext): MemoryStore {
  if (!ctx.rt.memory) throw OpError.translated(503, "unavailable", ctx.locale, "error.unavailable", { reason: "no memory in this process" });
  return ctx.rt.memory;
}

/** The memory, for a store the caller reaches: one in a group out of reach is unknown, as one that is not there */
async function memoryFor(ctx: OpContext, store: string): Promise<MemoryStore> {
  const memory = memoryOf(ctx);
  if (groupsOf(ctx) !== null) {
    const row = await memory.getStore(store);
    if (row && !reaches(ctx, row.group)) throw notFound(ctx.locale, "memory_store", store);
  }
  return memory;
}

/** Memory redactions at work: the runs, deliveries and conversations a redaction cleans */
function redactionsOf(ctx: OpContext): MemoryRedactions {
  if (!ctx.rt.redactions) throw OpError.translated(503, "unavailable", ctx.locale, "error.unavailable", { reason: "no memory redactions in this process" });
  return ctx.rt.redactions;
}

/** Who writes through the API, as a version names it: the token and the door (REST, MCP, the web UI) */
function memoryOrigin(ctx: OpContext): Extract<MemoryOrigin, { kind: "api" }> {
  return { kind: "api", via: ctx.via ?? "rest", who: who(ctx) };
}

/** The memory's refusal as an answer */
function memoryFailure(ctx: OpContext, err: unknown): never {
  if (!(err instanceof MemoryError)) throw err;
  const p = err.params;
  const path = `${String(p["store"] ?? "")}/${String(p["path"] ?? "")}`;
  switch (err.code) {
    case "unknown_store":
      throw notFound(ctx.locale, "memory_store", String(p["store"] ?? ""));
    case "exists":
      throw OpError.translated(409, "exists", ctx.locale, "error.exists", { what: t(ctx.locale, "what.memory_store"), name: String(p["store"] ?? "") });
    case "bad_path":
      throw OpError.translated(400, "invalid_input", ctx.locale, "error.memory_path", { path: String(p["path"] ?? "") });
    case "bad_store":
      throw OpError.translated(400, "invalid_input", ctx.locale, "error.memory_store_name", { name: String(p["store"] ?? "") });
    case "path_clash":
      throw OpError.translated(409, "conflict", ctx.locale, "error.memory_path_clash", { path, other: `${String(p["store"] ?? "")}/${String(p["other"] ?? "")}` });
    case "not_found":
      throw notFound(ctx.locale, "file", p["version"] !== undefined ? `${path}@${String(p["version"])}` : path);
    case "conflict":
      throw OpError.translated(409, "conflict", ctx.locale, "error.memory_conflict", { path, current: Number(p["current"] ?? 0), expected: Number(p["expected"] ?? 0) });
    case "version_required":
      throw OpError.translated(409, "version_required", ctx.locale, "error.memory_version_required", { path, current: Number(p["current"] ?? 0) });
    case "too_large":
      throw OpError.translated(413, "too_large", ctx.locale, "error.memory_too_large", { kb: MEMORY_FILE_MAX_BYTES / 1024 });
    case "store_full":
      throw OpError.translated(413, "store_full", ctx.locale, "error.memory_store_full", { store: String(p["store"] ?? ""), files: MEMORY_STORE_MAX_FILES, mb: MEMORY_STORE_MAX_BYTES / 1024 / 1024 });
    // A redacted version's content is gone; a deletion has none; a new store needs its description
    case "redacted":
      if (p["version"] === undefined) throw OpError.translated(410, "redacted", ctx.locale, "error.memory_conflict_redacted");
      throw OpError.translated(410, "redacted", ctx.locale, "error.memory_redacted", { path, version: Number(p["version"]) });
    case "no_content":
      throw OpError.translated(400, "no_content", ctx.locale, "error.memory_no_content", { path, version: Number(p["version"] ?? 0) });
    case "description_required":
      throw OpError.translated(400, "invalid_input", ctx.locale, "error.memory_description_required");
    default:
      throw err;
  }
}

type BoundBy = { agent: string; access: "read" | "write"; narrowed_to?: "read" | "none" };

/** Which agents bind each store, and how: of the agents the caller reaches */
async function memoryBindings(ctx: OpContext): Promise<Map<string, BoundBy[]>> {
  const out = new Map<string, BoundBy[]>();
  for (const a of inReach(ctx, await ctx.rt.agentRegistry.listAgents())) {
    for (const b of a.spec.memory ?? []) {
      const list = out.get(b.store) ?? [];
      list.push({ agent: a.name, access: b.access });
      out.set(b.store, list);
    }
  }
  return out;
}

/**
 * The bindings of a store with what its access list leaves each agent: `narrowed_to` where the
 * list grants less than the agent binds (read instead of write, or nothing)
 */
function underAccess(store: string, bound: readonly BoundBy[], access: MemoryAccessMap | undefined): BoundBy[] {
  if (!access) return bound.map((b) => ({ agent: b.agent, access: b.access }));
  const lists = new Map([[store, access]]);
  return bound.map((b) => {
    const left = narrowByAccess(b.agent, [{ store, access: b.access }], lists)[0]?.access ?? "none";
    return left === b.access ? { agent: b.agent, access: b.access } : { agent: b.agent, access: b.access, narrowed_to: left === "write" ? "read" : left };
  });
}

/** A store as memory.stores lists it: with the agents that bind it, under its access list */
function storeRow(s: MemoryStoreRow, bound: readonly BoundBy[]) {
  return { ...s, bound_by: underAccess(s.name, bound, s.access) };
}

/** An access list or a retention as stored, for comparing what a caller sends with what is there */
const storedAccess = (a: MemoryAccessMap | null | undefined): string => JSON.stringify(a ? Object.fromEntries(Object.entries(a).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) : null);

/** Run ids in versions get their run numbers, so a person sees “run #1042” */
async function withRunNumbers<T extends { by: MemoryOrigin }>(ctx: OpContext, rows: T[]): Promise<Array<T & { run_no?: number }>> {
  const ids = [...new Set(rows.flatMap((r) => (r.by.kind === "run" ? [r.by.run] : [])))];
  const numbers = new Map<string, number>();
  for (const id of ids.slice(0, 100)) {
    const run = await ctx.rt.store.getRun(id).catch(() => null);
    if (typeof run?.no === "number") numbers.set(id, run.no);
  }
  return rows.map((r) => (r.by.kind === "run" && numbers.has(r.by.run) ? { ...r, run_no: numbers.get(r.by.run)! } : r));
}

const MemoryPath = z.string().min(1).max(1024);
/** A store's name as the registry's other names, never with a "/": a file's id is `<store>/<path>` */
const StoreName = z
  .string()
  .max(64)
  .refine((s) => isStoreName(s), "use lowercase letters, digits and single hyphens (at most 64 characters)");

const memoryOps: Operation[] = [
  op({
    name: "memory.stores",
    description:
      "List the memory stores: name, description (it stands in the system prompt of every agent that binds the store), files and bytes, the last write, and which agents bind each store to read or to write. Also its access list (`access`, absent when every agent may bind it), its retention (`retention`, `retention_default` when it has none of its own) and when its history was last thinned (`compacted_at`); a binding the access list cuts carries `narrowed_to` (read or none), which is what its runs get.",
    method: "GET",
    path: "/api/memory/stores",
    effect: "read",
    input: z.object({}),
    async run(ctx) {
      const bound = await memoryBindings(ctx);
      // Those of the groups the caller reaches
      const stores = inReach(ctx, await memoryOf(ctx).listStores());
      return { stores: stores.map((s) => storeRow(s, bound.get(s.name) ?? [])) };
    },
  }),
  op({
    name: "memory.define",
    description:
      "Create a memory store, or change one: its description (what it holds and how an agent is to use it; it stands in the system prompt of every agent that binds the store, and runs that begin from now on have the new one), its access list and its retention. `access` maps agent names to read or write: only the agents on it may bind the store, each at most as far as it says (an agent bound beyond it keeps no more, in runs under way from their next step); null takes the list away, so every agent may bind the store again (the default). `retention` is { keep, days }: the newest `keep` versions of a file stay whole, older ones one a day up to 30 days old and one a week after that, nothing older than `days` but the current version; null is the default { keep: 20, days: 90 } (memory.compact). Setting or changing access or retention takes the start token or a token with full rights (never a call capped at standard rights, as the assistant's). A new store needs its description; what is left out stays as it is. `narrowed` names the agents whose bindings the new list cuts. Agents bind a store with `memory: [{ store, access: read | write }]`; fill it ahead with memory.write, for instance with rules.",
    method: "PUT",
    path: "/api/memory/stores/:name",
    effect: "write",
    input: z.object({
      name: StoreName,
      // The group a new store goes into; an existing one stays where it is (groups.move moves it)
      group: Name.optional(),
      description: z.string().trim().min(1).max(2000).optional(),
      access: z
        .record(
          z.string().refine((s) => isStoreName(s), "an agent's name: lowercase letters, digits and single hyphens"),
          z.enum(["read", "write"]),
        )
        .refine((m) => Object.keys(m).length <= MEMORY_ACCESS_MAX, `at most ${MEMORY_ACCESS_MAX} agents`)
        .nullable()
        .optional(),
      retention: z
        .strictObject({ keep: z.number().int().min(1).max(MEMORY_RETENTION_MAX_KEEP), days: z.number().int().min(1).max(MEMORY_RETENTION_MAX_DAYS) })
        .nullable()
        .optional(),
    }),
    async run(ctx, input) {
      const memory = memoryOf(ctx);
      try {
        // The access list decides which agents read and write the store, the retention how long its history stays
        // for the audit: setting or changing either takes administering, like a vault
        const before = await memory.getStore(input.name);
        // One in a group out of reach is unknown; a new one goes into the group named or the caller's first
        if (before && !reaches(ctx, before.group)) throw notFound(ctx.locale, "memory_store", input.name);
        const group = before ? undefined : await groupForNew(ctx, input.group);
        const accessChanges = input.access !== undefined && storedAccess(input.access) !== storedAccess(before?.access);
        const was = before && !before.retention_default ? before.retention : null;
        const retentionChanges = input.retention !== undefined && JSON.stringify(input.retention) !== JSON.stringify(was);
        if (accessChanges || retentionChanges) requireAdminister(ctx, "error.forbidden_memory_rights");
        const res = await memory.defineStore({
          name: input.name,
          ...(group ? { group } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.access !== undefined ? { access: input.access } : {}),
          ...(input.retention !== undefined ? { retention: input.retention } : {}),
          by: who(ctx),
        });
        const bound = (await memoryBindings(ctx)).get(input.name) ?? [];
        const row = storeRow(res.store, bound);
        if (res.changed.access) {
          const list = res.store.access ? Object.entries(res.store.access).map(([a, x]) => `${a} (${x === "write" ? "schreiben" : "lesen"})`).join(", ") || "niemand" : "jeder Agent";
          console.log(`[memory] Zugriffsliste von ${input.name} geändert durch ${who(ctx)}: ${list}`);
        }
        if (res.changed.retention) console.log(`[memory] Aufbewahrung von ${input.name} geändert durch ${who(ctx)}: ${res.store.retention.keep} Versionen ganz, ${res.store.retention.days} Tage${res.store.retention_default ? " (Standard)" : ""}`);
        const narrowed = row.bound_by.filter((b) => b.narrowed_to !== undefined);
        return { store: row, created: res.created, changed: res.changed, ...(narrowed.length > 0 ? { narrowed } : {}) };
      } catch (err) {
        memoryFailure(ctx, err);
      }
    },
  }),
  op({
    name: "memory.list",
    description: "List the files of a memory store (below a prefix): path, version, size, when and by whom (a run of an agent, or a token through REST, MCP or the web UI) it was last written. Without content.",
    method: "GET",
    path: "/api/memory/files/:store",
    effect: "read",
    input: z.object({ store: StoreName, prefix: z.string().max(1024).optional() }),
    async run(ctx, input) {
      try {
        const listed = await (await memoryFor(ctx, input.store)).list(input.store, input.prefix ? { prefix: input.prefix } : {});
        return { store: input.store, files: await withRunNumbers(ctx, listed.files), truncated: listed.truncated };
      } catch (err) {
        memoryFailure(ctx, err);
      }
    },
  }),
  op({
    name: "memory.read",
    description:
      "Read a file of a memory store as it is, or one of its versions (`version`): text as UTF-8, anything else as Base64, with its version and where it came from. A redacted version holds its marker instead of its content, and `redacted` says why, by whom, through which door and when; a version the store's retention thinned is gone (404).",
    method: "GET",
    path: "/api/memory/file/:store",
    effect: "read",
    input: z.object({ store: StoreName, path: MemoryPath, version: z.coerce.number().int().min(1).optional() }),
    async run(ctx, input) {
      try {
        const { file, content } = await (await memoryFor(ctx, input.store)).read(input.store, input.path, input.version);
        const [row] = await withRunNumbers(ctx, [file]);
        return { file: row, ...fileContent(content) };
      } catch (err) {
        memoryFailure(ctx, err);
      }
    },
  }),
  op({
    name: "memory.write",
    description:
      "Write a file of a memory store as a new version (at most 256 KB; a store holds at most 1000 files and 10 MB). To change an existing file, give `version`, the one you read: when another came in between, the answer is 409 conflict with the current version. The same content as now changes nothing. `encoding: base64` for binary content.",
    method: "PUT",
    path: "/api/memory/file/:store",
    effect: "write",
    input: z.object({
      store: StoreName,
      path: MemoryPath,
      content: z.string().max(Math.ceil((MEMORY_FILE_MAX_BYTES * 4) / 3) + 4),
      encoding: z.enum(["utf8", "base64"]).default("utf8"),
      version: z.coerce.number().int().min(0).optional(),
    }),
    async run(ctx, input) {
      const content = input.encoding === "base64" ? Buffer.from(input.content, "base64") : Buffer.from(input.content, "utf8");
      try {
        const res = await (await memoryFor(ctx, input.store)).write(input.store, input.path, content, input.version, memoryOrigin(ctx));
        if (res.changed) console.log(`[memory] ${input.store}/${res.file.path} Version ${res.file.version} geschrieben durch ${who(ctx)}`);
        return { file: res.file, changed: res.changed };
      } catch (err) {
        memoryFailure(ctx, err);
      }
    },
  }),
  op({
    name: "memory.delete",
    description:
      "Delete a file of a memory store, naming the version you delete; its versions stay for the audit until the store's retention lets them go (memory.compact), and a file made anew under the path goes on from them. Two calls: preview with confirm_token, then confirm.",
    method: "DELETE",
    path: "/api/memory/file/:store",
    effect: "delete",
    input: z.object({ store: StoreName, path: MemoryPath, version: z.coerce.number().int().min(1), confirm_token: ConfirmToken }),
    async run(ctx, input) {
      const memory = await memoryFor(ctx, input.store);
      try {
        const { file } = await memory.read(input.store, input.path);
        const step = await confirmStep(ctx, "memory.delete", `${input.store}/${file.path}`, `${file.version}`, input.confirm_token, {
          path: `${input.store}/${file.path}`,
          version: file.version,
          size: file.size,
          bound_by: (await memoryBindings(ctx)).get(input.store) ?? [],
          effect: "the file is gone from the store and from the sandboxes of agents that bind it; its versions stay",
        });
        if (step) return step;
        const res = await memory.remove(input.store, input.path, input.version, memoryOrigin(ctx));
        console.log(`[memory] ${input.store}/${res.file.path} gelöscht durch ${who(ctx)}`);
        return { done: true, file: res.file };
      } catch (err) {
        memoryFailure(ctx, err);
      }
    },
  }),
  op({
    name: "memory.conflicts",
    description:
      "The conflicts of a memory store: changes a run made in its sandbox to a file that another writer had changed meanwhile; they did not go in. `cause` says when it was something else: `revoked` (the run could no longer write the store), `unmatched` (the version the run's file was based on is unknown, after a checkpoint failed) or `clash` (a file where the memory has a folder, or the other way round) or `redacted` (the run changed a version that was redacted meanwhile: check what it wrote before taking it over). A conflict that held content redacted since holds the marker and `redacted`; it can only be discarded. Open ones only (`open=true`) or all, newest first; with `id`, one with the content the run wrote, beside the version it met, for a diff.",
    method: "GET",
    path: "/api/memory/conflicts/:store",
    effect: "read",
    input: z.object({ store: StoreName, open: Flag.optional(), id: z.string().uuid().optional(), limit: Limit }),
    async run(ctx, input) {
      const memory = await memoryFor(ctx, input.store);
      try {
        if (input.id) {
          const { conflict, content } = await memory.conflict(input.store, input.id);
          const [row] = await withRunNumbers(ctx, [conflict]);
          return { conflict: row, ...(content ? fileContent(content) : { deleted: true }) };
        }
        const rows = await memory.conflicts(input.store, { open: input.open ?? false, limit: input.limit });
        return { store: input.store, conflicts: await withRunNumbers(ctx, rows) };
      } catch (err) {
        memoryFailure(ctx, err);
      }
    },
  }),
  op({
    name: "memory.resolve",
    description:
      "Decide a conflict of a memory store: `take: true` writes what the run wrote onto the current version of the file (or deletes it, when the run deleted it), as a new version from you; `take: false` discards it. Either way the conflict is resolved; taking it over can meet yet another version (409). A conflict whose content was redacted can only be discarded (410 redacted).",
    method: "POST",
    path: "/api/memory/conflicts/:store/:id",
    effect: "write",
    input: z.object({ store: StoreName, id: z.string().uuid(), take: z.boolean() }),
    async run(ctx, input) {
      try {
        const res = await (await memoryFor(ctx, input.store)).resolveConflict(input.store, input.id, { take: input.take, by: memoryOrigin(ctx), who: who(ctx) });
        console.log(`[memory] Konflikt ${input.id} in ${input.store} ${input.take ? "übernommen" : "verworfen"} durch ${who(ctx)}`);
        return res;
      } catch (err) {
        memoryFailure(ctx, err);
      }
    },
  }),
  op({
    name: "memory.history",
    description:
      "The versions of a file in a memory store, newest first: version, size, time, and where each came from (the run and its agent, or the token and the door: REST, MCP, the web UI or the assistant). A deleted file shows its deletion as a version. Read an older one with memory.read and `version`. A version made by going back names the one it went back to (`by.revert_of`), a redacted version carries its redaction (`redacted`: reason, who, door, time) for the audit, and versions the store's retention let go are no longer listed.",
    method: "GET",
    path: "/api/memory/history/:store",
    effect: "read",
    input: z.object({ store: StoreName, path: MemoryPath, limit: Limit }),
    async run(ctx, input) {
      try {
        const versions = await (await memoryFor(ctx, input.store)).history(input.store, input.path, input.limit);
        return { store: input.store, path: input.path, versions: await withRunNumbers(ctx, versions) };
      } catch (err) {
        memoryFailure(ctx, err);
      }
    },
  }),
  op({
    name: "memory.revert",
    description:
      "Go back to an earlier version of a file in a memory store: its content is written as a new version on `expected_version`, the version you saw as current (for a deleted file its deletion, which brings the file back). The new version names the one it went back to (`by.revert_of`) and who did it. When another version came in between, the answer is 409 conflict with the current one; the same content as now changes nothing. A deletion cannot be gone back to (400 no_content), a redacted version neither (410 redacted).",
    method: "POST",
    path: "/api/memory/revert/:store",
    effect: "write",
    input: z.object({ store: StoreName, path: MemoryPath, version: z.coerce.number().int().min(1), expected_version: z.coerce.number().int().min(0) }),
    async run(ctx, input) {
      try {
        const res = await (await memoryFor(ctx, input.store)).revert(input.store, input.path, input.version, input.expected_version, memoryOrigin(ctx));
        if (res.changed) console.log(`[memory] ${input.store}/${res.file.path} auf Version ${input.version} zurückgesprungen (jetzt Version ${res.file.version}) durch ${who(ctx)}`);
        return { file: res.file, changed: res.changed, reverted_to: input.version };
      } catch (err) {
        memoryFailure(ctx, err);
      }
    },
  }),
  op({
    name: "memory.redact",
    description:
      "Redact a version of a file in a memory store: its content is replaced for good by a marker, “[geschwärzt]” with the reason, who and when; the version keeps its hash, size and origin, and memory.history shows the redaction (reason, who, door, time) as long as the version stays. Redacting the current version leaves the file with the marker as its content: agents read the marker, and a sandbox holding the old content gets it at its next checkpoint (a change made there on the old content stays a conflict, cause redacted). The content also goes from conflicts holding it and from the logs of the runs that read the version with memory.read or wrote it: the data blocks of their reads, the write by its hash, and in free text (model answers and their tool calls, tool calls and results, the run's result, a thread's result, messages into the run, the run's detail) every passage of at least 16 characters that the text shares with the content, as it stands or JSON-escaped. The events a resumed run reads back as they are (its snapshot, input, approvals, waits, questions, batches, schedules, a thread's start) lose only the data blocks, the write and the whole content. `also` names up to 20 more strings (6 to 500 characters each, no control characters) that go wherever the passages go, for short secrets the passage rule misses; they are never stored or logged, only counted. The same rules clean the webhook deliveries of these runs and every conversation of the assistant; for a token limited to groups only those of the tokens limited to its groups, which are all its preview counts. Not reached: a model's signed thinking, what a model said about the content in its own words, mails and messages already sent, external systems and MCP servers, Notion pages, the item itself. Start token or a token with full rights, never a call capped at standard rights. Two calls: preview with confirm_token (the runs, conflicts, conversations, deliveries and other versions with the same content it touches), then confirm with the same reason and the same `also`. The answer counts the runs, events, deliveries and conversations it changed; runs that read the version during the redaction are scrubbed again, a run whose read was not in its log yet when it was scrubbed is waited for until the read is written and then scrubbed again, and a read noted after the redaction gets the marker; a version read by many runs goes on in the background (`pending_runs` counts the runs left, those waited for included). With ERGANDO_MASTER_KEY the content stays sealed under the master key until the redaction is done, so a daemon finishes one cut short; without it the redaction finishes in the process that began it. Called again for a version redacted already, it answers `already: true`: it finishes a redaction cut short whose sealed copy is left, or scrubs the logs of those runs once more by what is still known (the data blocks of their reads, the write by its hash) and the strings in `also` (with `also`, in two calls).",
    method: "POST",
    path: "/api/memory/redact/:store",
    effect: "delete",
    input: z.object({
      store: StoreName,
      path: MemoryPath,
      version: z.coerce.number().int().min(1),
      reason: z.string().trim().min(1).max(MEMORY_REDACT_REASON_MAX),
      also: z
        .array(
          z
            .string()
            .trim()
            .min(REDACT_ALSO_MIN_CHARS)
            .max(REDACT_ALSO_MAX_CHARS)
            .refine((s) => !/[\u0000-\u001f\u007f-\u009f]/.test(s), "no control characters"),
        )
        .max(REDACT_ALSO_MAX)
        .optional(),
      confirm_token: ConfirmToken,
    }),
    async run(ctx, input) {
      // Its content goes for good, from the memory, the logs of runs and the assistant's conversations: administering,
      // as a vault's secrets are (a token with full rights too, never a call capped at standard rights)
      requireAdminister(ctx, "error.forbidden_memory_redact");
      const memory = await memoryFor(ctx, input.store);
      const redactions = redactionsOf(ctx);
      // The assistant's conversations of the tokens of the caller's groups only, for a token limited to groups
      const owners = await conversationOwnersInReach(ctx);
      const scope = owners ? { owners } : {};
      // The strings named besides: each once, in one order, so the confirm token binds them whatever their order
      const also = [...new Set(input.also ?? [])].sort();
      const alsoState = also.length > 0 ? `:${memorySha256(Buffer.from(JSON.stringify(also), "utf8"))}` : "";
      try {
        const path = memoryPath(input.path);
        const filePath = `${input.store}/${path}`;
        const plan = await memory.redactPlan(input.store, path, input.version);
        const where = { store: input.store, path, version: input.version, sha256: plan.version.sha256, ...(plan.writer !== undefined ? { writer: plan.writer } : {}) };
        const runs = [...new Set([...plan.readers, ...(plan.writer !== undefined ? [plan.writer] : [])])].slice(0, 50);
        const runsTotal = plan.readers_total + (plan.writer !== undefined && !plan.writer_read ? 1 : 0);
        const via = ctx.via ?? "rest";
        if (plan.version.redacted || !plan.content) {
          // Redacted already: a redaction cut short whose sealed copy is left goes on; else the logs of the runs that
          // read or wrote it are scrubbed once more by what is still known (the data blocks of their reads, the write
          // by its hash) and the strings named now, so a redaction cut short between its steps ends here
          const marker = (await memory.read(input.store, path, input.version)).content.toString("utf8");
          if (also.length > 0) {
            const target: RedactTarget = { ...where, text: null, marker, also };
            const step = await confirmStep(
              ctx,
              "memory.redact",
              `${filePath}@${input.version}`,
              `${plan.version.sha256}:redacted${alsoState}`,
              input.confirm_token,
              input.confirm_token === undefined
                ? {
                    path: filePath,
                    version: (await withRunNumbers(ctx, [plan.version]))[0],
                    already: true,
                    also: also.length,
                    runs,
                    runs_total: runsTotal,
                    ...(await redactions.preview(scrubberOf(target), where, scope)),
                    effect:
                      "the version is redacted already; the strings named in also go from the logs of these runs (and passages of the content, if a redaction cut short left its sealed copy), from the webhook deliveries of these runs and from the assistant's conversations",
                  }
                : {},
            );
            if (step) return step;
          }
          const res = await redactions.again({ ...where, marker, also, ...scope });
          if (res.events > 0 || res.deliveries > 0 || res.conversations > 0 || res.resumed) {
            console.log(
              `[memory] ${input.store}/${path} Version ${input.version} war schon geschwärzt${res.resumed ? "; die abgebrochene Schwärzung wird fortgesetzt" : ""}; ${res.events} Ereignisse in ${res.runs} Läufen, ${res.deliveries} Webhook-Zustellungen und ${res.conversations} Gespräche des Assistenten nachträglich bereinigt${also.length > 0 ? ` (dazu ${also.length} genannte Zeichenfolgen)` : ""}`,
            );
          }
          const [row] = await withRunNumbers(ctx, [plan.version]);
          const { resumed, ...counts } = res;
          return { done: true, already: true, version: row, ...counts, ...(also.length > 0 ? { also: also.length } : {}), ...(resumed ? { resumed: true } : {}) };
        }
        const [version] = await withRunNumbers(ctx, [plan.version]);
        // What it would change outside the run logs, counted only for the preview (no marker yet: one like it)
        const sketch = (): RedactTarget => ({ ...where, text: contentText(plan.content!), marker: redactionMarker({ reason: input.reason, who: who(ctx), via, at: new Date() }), also });
        const step = await confirmStep(
          ctx,
          "memory.redact",
          `${filePath}@${input.version}`,
          `${plan.version.sha256}:${plan.current ? "current" : "old"}:${memorySha256(Buffer.from(input.reason, "utf8"))}${alsoState}`,
          input.confirm_token,
          input.confirm_token === undefined
            ? {
                path: filePath,
                version,
                current: plan.current,
                reason: input.reason,
                runs,
                runs_total: runsTotal,
                conflicts: plan.conflicts,
                same_content: plan.same_content,
                ...(await redactions.preview(scrubberOf(sketch()), where, scope)),
                ...(also.length > 0 ? { also: also.length } : {}),
                bound_by: (await memoryBindings(ctx)).get(input.store) ?? [],
                effect:
                  "the version's content is replaced for good by a marker with the reason, who and when (its hash, size and origin stay); " +
                  (plan.current ? "the file holds the marker from now on, and sandboxes of the agents that bind the store get it at their next checkpoint; " : "") +
                  "the content also goes from these conflicts and from the logs of these runs: the data blocks of their reads, the write by its hash, and in free text every passage of 16 characters or more it shares with the content, also one the version shares with versions that stay (same_content, or another file), which then leaves these logs too; fragments shorter than 16 characters stay unless named in also; the same goes for the webhook deliveries of these runs (deliveries) and the assistant's conversations (conversations); " +
                  "versions in same_content keep the content until they are redacted too; a model's signed thinking, mails and messages already sent, external systems and MCP servers, Notion pages and the item itself are not reached",
              }
            : {},
        );
        if (step) return step;
        const { result, counts } = await redactions.redact({ ...where, content: plan.content, reason: input.reason, who: who(ctx), via, also, ...scope });
        console.log(
          `[memory] ${filePath} Version ${input.version} geschwärzt durch ${who(ctx)}: ${input.reason} (${counts.runs} Läufe, ${counts.events} Ereignisse, ${counts.deliveries} Webhook-Zustellungen, ${counts.conversations} Gespräche des Assistenten bereinigt${also.length > 0 ? `; dazu ${also.length} genannte Zeichenfolgen` : ""}${counts.pending_runs > 0 ? `; ${counts.pending_runs} Läufe folgen im Hintergrund` : ""})`,
        );
        const [row] = await withRunNumbers(ctx, [result.version]);
        return { done: true, already: result.already, version: row, current: result.current, conflicts: result.conflicts, ...counts, ...(also.length > 0 ? { also: also.length } : {}) };
      } catch (err) {
        memoryFailure(ctx, err);
      }
    },
  }),
  op({
    name: "memory.compact",
    description:
      "Thin the history of a memory store by its retention now, as the daemon does once a day; not a summary of contents. Of each file the newest `keep` versions stay whole, older ones one a day up to 30 days old and one a week after that, and nothing older than the retention days but the current version, which always stays (a redacted version's marker goes with its version); a deleted file whose deletion is older than the retention days goes whole, and so do conflicts resolved before then (open ones stay). `dry_run: true` only says what would go. Any token: it removes only what the retention lets go, which the daemon would remove within a day; the retention is set with memory.define by the start token or a token with full rights.",
    method: "POST",
    path: "/api/memory/compact/:store",
    effect: "write",
    destructive: true,
    input: z.object({ store: StoreName, dry_run: Flag.optional() }),
    async run(ctx, input) {
      try {
        const res = await (await memoryFor(ctx, input.store)).compact(input.store, { dryRun: input.dry_run ?? false });
        if (!res.dry_run && (res.total_versions > 0 || res.conflicts > 0)) {
          console.log(`[memory] Verlauf von ${input.store} verdichtet durch ${who(ctx)}: ${res.total_versions} Versionen (${res.files.length} gelöschte Dateien ganz) und ${res.conflicts} entschiedene Konflikte entfernt`);
        }
        return res;
      } catch (err) {
        memoryFailure(ctx, err);
      }
    },
  }),
];

// ---------- Sources ----------

/** A source the caller reaches: one in a group out of reach is unknown */
async function loadSource(ctx: OpContext, name: string) {
  const record = await ctx.rt.agentRegistry.getSource(name);
  if (!record || !reaches(ctx, record.group)) throw notFound(ctx.locale, "source", name);
  return record;
}

async function sourceRows(ctx: OpContext) {
  const [all, status] = await Promise.all([ctx.rt.agentRegistry.listSources(), Promise.resolve(ctx.rt.triggers.describe())]);
  // Those of the groups the caller reaches
  const records = inReach(ctx, all);
  const byName = new Map(status.map((s) => [s.name, s]));
  // What each source did: its last fetch and its newest item
  const activity = await sourceActivity(ctx.rt, records, ctx.locale);
  return records.map((r) => {
    const s = byName.get(r.name);
    // Its passes after refused sign-ins: how often, why, and when they sign in again
    const signIn = saySignIn(ctx.locale, ctx.rt.triggers.signInWait?.(r.name) ?? null);
    return {
      name: r.name,
      kind: r.spec.kind,
      // Its group in the tenant
      group: groupOfDoc(r),
      // Description and error in the caller's language
      description: s ? say(ctx.locale, s.description) : "",
      enabled: r.spec.enabled,
      // The registry keeps secrets as ${vault:…} or ${env:…} references, so the document can be shown as it is
      params: r.spec.params,
      ...(s?.error ? { error: say(ctx.locale, s.error) } : {}),
      ...inboundAddress(ctx, r.name, r.spec),
      ...(activity.get(r.name) ?? { fetch: null, last_item_at: null }),
      ...(signIn ? { sign_in: signIn } : {}),
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  });
}

/**
 * Where mail reaches a source that takes it by itself: a source of kind smtp its address (null while
 * no domain is known), one of kind mailverse the endpoint to paste into Mailverse — its path, and the whole address
 * when ERGANDO_PUBLIC_URL says where Ergando is reached
 */
function inboundAddress(ctx: OpContext, name: string, spec: { kind: string; params?: unknown }): { address?: string | null; endpoint?: { path: string; url: string | null } } {
  const params = (spec.params ?? {}) as Record<string, unknown>;
  // A tenant's smtp sources live at its own domain; a mailverse source's endpoint under its tenant's address
  if (spec.kind === "smtp") return { address: smtpAddressOf(name, ctx.rt.config.inbound.ownDomain ? { ...params, domain: undefined } : params, ctx.rt.config.inbound.domain) };
  if (spec.kind === "mailverse") {
    const route = mailversePath(name);
    return { endpoint: { path: `${tenantPath(ctx.rt.tenant?.id ?? DEFAULT_TENANT)}${route}`, url: ctx.rt.config.publicUrl ? `${ctx.rt.config.publicUrl}${route}` : null } };
  }
  return {};
}

/** An IMAP mailbox's passes after refused sign-ins, the server's words in the caller's language */
function saySignIn(locale: Locale, w: MailSignInWait | null) {
  return w ? { ...w, error: say(locale, w.error) } : null;
}

/** How a source learns of new mail, its error in the caller's language */
function sayWatch(locale: Locale, w: SourceWatch | null) {
  if (!w) return null;
  return { ...w, ...(w.error !== undefined ? { error: say(locale, w.error) } : {}) };
}

/** A source's test in the caller's language: its error and those of its steps */
function sayTest(locale: Locale, res: SourceTest) {
  return {
    ...res,
    ...(res.error !== undefined ? { error: say(locale, res.error) } : {}),
    steps: res.steps.map((s) => (s.error !== undefined ? { ...s, error: say(locale, s.error) } : s)),
  };
}

const sources: Operation[] = [
  op({
    name: "sources.list",
    description:
      "List the sources (mailboxes, webhooks, mail over SMTP or Mailverse) with their group and state; secrets appear only as ${vault:…} or ${env:…} references. A token limited to groups sees those of its groups; group narrows the list to one. A source of kind smtp names its `address` (null while no domain is known), one of kind mailverse its `endpoint`: the `path` to paste into Mailverse, and the whole `url` when ERGANDO_PUBLIC_URL is set; `inbound` says the `domain` addresses get by default (ERGANDO_INBOUND_DOMAIN, null without) and whether Ergando's SMTP receiver is `listening`. Each with its last fetch (kept across restarts; null before the first, and for a webhook and a source of kind smtp or mailverse, whose items come in by themselves): `fetch.at` when a pass last fetched from it, `ok`, and for a failed one `stage` (collect: the source itself, `error` says why; store: Ergando's database, the details are in the server log only), `ok_at` the last fetch that went through and what it brought (`items`, of them `fresh` new to the inbox and `duplicates` it had already), `ms` how long the last one took; and `last_item_at`, when its newest item arrived. An IMAP mailbox whose passes the server refused to sign in names it in `sign_in` (absent while their last sign-in went through; with several core processes the wait of the process that answers): how many times in a row (`refused`), the first refusal (`since`) and the last (`last_at`), why in the server's words (`error`), and when they sign in again (`retry_at`, null: with the next pass). They wait 1 minute after the first refusal, then 2, 4 … at most 30 minutes, instead of signing in with every pass, and a run's actions on the mailbox fail at once meanwhile and say so; a changed source or credential, and a test that signs in (sources.test), begin anew at once. A refusal for now (UNAVAILABLE and the like) and a connection that breaks keep the short waits.",
    method: "GET",
    path: "/api/sources",
    effect: "read",
    input: z.object({ group: Name.optional(), limit: Limit, cursor: Cursor }),
    async run(ctx, input) {
      // A token limited to groups sees the sources of its groups; group narrows the list to one
      const rows = (await sourceRows(ctx)).filter((r) => input.group === undefined || r.group === input.group);
      const { items, next_cursor } = page(rows, input.cursor, input.limit);
      // Mail that comes in by itself: the domain addresses get by default, whether the receiver listens
      const inbound = { domain: ctx.rt.config.inbound.domain || null, listening: ctx.rt.inbound?.smtpState()?.listening ?? false };
      return { sources: items, webhookQueue: await ctx.rt.store.countWebhookItems(), inbound, ...(next_cursor ? { next_cursor } : {}) };
    },
  }),
  op({
    name: "sources.get",
    description:
      "Get one source with its parameters and state, its last fetch and newest item and an IMAP mailbox's wait after refused sign-ins (`sign_in`) as sources.list gives them, where it stands (`mark`: a mailbox's high-water mark in its folder — UIDVALIDITY, the last UID handed to the inbox, when the mark began and was last read, a backfill still running, and with CONDSTORE the folder's `uidnext` and `modseq` (HIGHESTMODSEQ) when a pass last took everything above the mark: a pass that finds both so skips its search —, a schedule's position, the last occurrence handed out, and its next time; a Notion source's pages in its filter at the last look, those delivered and those still to deliver, and `skipped`, pages whose read failed in three looks, each with its failure and since when, until they leave the filter; null before its first pass or while it is switched off), how an IMAP mailbox learns of new mail (`watch`; null for other sources and while it is off: `mode` idle — it waits for news with IMAP IDLE on a connection of its own and a new mail wakes a pass within seconds — or polling — the poll interval collects —, `since` when it went into that mode, and for polling the `reason`: off (idle: false in the source), stopped (no daemon waits, e.g. while it stops), connecting, failed (the waiting connection could not be made or broke; `error`, next attempt at `retry_at`; after a refused sign-in 1 and then 2 minutes later), auth_failed (the server refused the waiting connection's sign-in three times in a row; `error`; it signs in no more until the source or its credential changes, or the connection of the passes signs in again, then once more 4, 8 … at most 30 minutes after the last refusal; the passes go on and report their own failure) or unsupported (the server offers no IDLE)) and what came in today (`today`) by the calendar of the time zone `tz` (an IANA name, default UTC): its items, and `duplicates`, repeated deliveries of items the inbox had already (the same mail again, a post with the same Idempotency-Key). `spec` is the source's document as sources.update takes it back, its secrets only as references.",
    method: "GET",
    path: "/api/sources/:name",
    effect: "read",
    input: z.object({ name: Name, tz: z.string().max(64).refine(knownZone, "issue.time_zone").optional() }),
    async run(ctx, input) {
      const record = await loadSource(ctx, input.name);
      const row = (await sourceRows(ctx)).find((s) => s.name === input.name);
      if (!row) throw notFound(ctx.locale, "source", input.name);
      const [mark, today] = await Promise.all([ctx.rt.triggers.mark(input.name), sourceToday(ctx.rt, record, input.tz ?? "UTC")]);
      // How it learns of new mail: waiting in IDLE, or polling and why
      const watch = sayWatch(ctx.locale, ctx.rt.triggers.watching?.(input.name) ?? null);
      // `spec`: the document as sources.update takes it back (secrets in it are only ever references)
      return { source: { ...row, mark, today, watch, spec: record.spec } };
    },
  }),
  op({
    name: "sources.items",
    description:
      "The newest items of a source, newest first, at most `limit` (default 10, at most 50), and what became of each: when it arrived (`at`), its kind, subject (a webhook: [webhook:<name>] and its event), sender and folder, for a mail over SMTP or Mailverse its sender check (`sender_auth`: `result` pass, fail or none, and `spf`, `dkim`, `dmarc`, `arc`, `by` ergando or mailverse), and `outcome` — run: agents got runs (`runs`: per agent its trigger, the run's id, number `no`, status and how it ended, an open run with the step it is at, `step` as runs.list names it: approval or question in waiting_approval, wait or batch in waiting; joined: the item went into an open run of the same conversation), no_run: routed and no trigger took it, pending: not routed yet. A repeated delivery of an item the inbox had already (the same mail again, a post with the same Idempotency-Key) is an entry of its own with duplicate: true and outcome duplicate: nothing new happened.",
    method: "GET",
    path: "/api/sources/:name/items",
    effect: "read",
    input: z.object({ name: Name, limit: z.coerce.number().int().min(1).max(50).default(10) }),
    async run(ctx, input) {
      const record = await loadSource(ctx, input.name);
      const [items, locks] = await Promise.all([sourceItems(ctx.rt, record, input.limit), assistantLocks(ctx)]);
      // An item a locked trigger takes, or one of whose runs is locked, reaches the assistant's model as a marker
      return {
        source: input.name,
        items: items.map((row) => {
          const lock = locks?.item(row.head, row.runs);
          const { head: _head, ...shown } = row;
          return lock ? { ...shown, subject: withheld(lock), from: withheld(lock) } : shown;
        }),
      };
    },
  }),
  op({
    name: "sources.create",
    description:
      "Create a source: name, kind and params; passwords only as a reference to the vault (${vault:<vault>/<entry>}, see credentials.set) or an environment variable (${env:NAME}), which only the start token (API_TOKEN) or a token with full rights may set. group: the group it goes into, default the caller's first group (default for a token without groups); only agents of that group use it, and a token limited to groups names only vaults of its groups.",
    method: "POST",
    path: "/api/sources",
    effect: "write",
    input: z.object({ source: Doc, group: Name.optional() }),
    async run(ctx, input) {
      const name = typeof input.source.name === "string" ? input.source.name : "";
      if (name && (await ctx.rt.agentRegistry.getSource(name))) {
        throw OpError.translated(409, "exists", ctx.locale, "error.exists", { what: t(ctx.locale, "what.source"), name });
      }
      envRefsStartTokenOnly(ctx, input.source);
      const group = await groupForNew(ctx, input.group);
      await vaultRefsInReach(ctx, input.source);
      const result = saved(ctx.locale, await ctx.rt.agentRegistry.saveSource(input.source, { group }));
      await ctx.rt.triggers.refresh();
      return { source: result.record, created: true };
    },
  }),
  op({
    name: "sources.update",
    description: "Replace a source's document; the source is rebuilt on the next pass.",
    method: "PUT",
    path: "/api/sources/:name",
    effect: "write",
    input: z.object({ name: Name, source: Doc }),
    async run(ctx, input) {
      const current = await ctx.rt.agentRegistry.getSource(input.name);
      // One in a group out of reach is unknown; a new one goes into the caller's first group
      if (current && !reaches(ctx, current.group)) throw notFound(ctx.locale, "source", input.name);
      const group = current ? undefined : await groupForNew(ctx, undefined);
      envRefsStartTokenOnly(ctx, input.source, current?.spec);
      await vaultRefsInReach(ctx, input.source);
      const result = saved(ctx.locale, await ctx.rt.agentRegistry.saveSource({ ...input.source, name: input.name }, group ? { group } : {}));
      await ctx.rt.triggers.refresh();
      return { source: result.record, created: result.created, changed: result.changed };
    },
  }),
  op({
    name: "sources.delete",
    description:
      "Delete a source that no trigger uses and no agent names as a Notion target (policy.notion_targets; 409 in_use names those agents). Two calls: preview with confirm_token, then confirm.",
    method: "DELETE",
    path: "/api/sources/:name",
    effect: "delete",
    input: z.object({ name: Name, confirm_token: ConfirmToken }),
    async run(ctx, input) {
      const record = await loadSource(ctx, input.name);
      const step = await confirmStep(ctx, "sources.delete", input.name, record.updated_at, input.confirm_token, {
        source: input.name,
        kind: record.spec.kind,
        effect: "deletes the source; agents that name it can no longer be saved",
      });
      if (step) return step;
      const res = await ctx.rt.agentRegistry.deleteSource(input.name);
      if (!res.ok) {
        throw OpError.translated(409, "in_use", ctx.locale, "error.in_use", { what: t(ctx.locale, "what.source"), name: input.name, users: res.usedBy.join(", ") }, { used_by: res.usedBy });
      }
      await ctx.rt.triggers.refresh();
      // Its items stay for the runs that read them, but no source of the same name made later sees or is offered them
      if (res.deleted) await ctx.rt.inbox.retire(input.name);
      return { done: true, source: input.name, deleted: res.deleted };
    },
  }),
  op({
    name: "sources.test",
    description:
      "Build the source now and test it as a pass would use it, changing nothing: whether it is ready or why not (e.g. a missing environment variable), and its `steps`, each with `ok` and its duration `ms` — a mailbox: connect and sign in (imap, on a connection of its own, so the server's TLS certificate shows here too; with what the server offers: `idle` — the source can wait for news —, `condstore` — an unchanged folder is not searched —, both also in the answer), its folder opened read-only (`exists` mails, `uidvalidity`, `uidnext`), then the mails above its mark counted without downloading them; a schedule: its next time, then whether an occurrence is due; a manual source: the entries waiting; a Notion source: the token (connect, the integration's name), the database or data source (access), then the pages in the filter (matching) and how many the next look would bring, not ready when the filter matches more pages than one look reads (1000); a webhook: whether the server takes posts (TRIGGER_WEBHOOK_ENABLED and WEBHOOK_TOKEN); a source of kind smtp (`listen`): whether Ergando's SMTP receiver listens, on which `port`, as which `hostname`, with `starttls` or not, the largest mail (`max_bytes`) and the source's `address`; one of kind mailverse (`ready`): its signing secret was read, and the `path` and `url` Mailverse posts to. `new_items` is what the next pass would bring, at most what one pass takes — a mailbox's max_emails (MAX_EMAILS_PER_RUN by default), a manual source's 25 entries or 32 MB of files, a schedule's one occurrence — and for a mailbox or a manual source `waiting` all that waits (a mailbox without a mark yet: none, or every mail with start: all; null when not known, e.g. a folder renumbered since). No mark moves, no flag changes, nothing goes into the inbox; a mailbox whose passes wait after refused sign-ins (`sign_in` in sources.get) begins anew at once when the test signs in. `ms` is the whole test; a mailbox's or a Notion source's test waits 30 s at most, all steps together, and then names the step under way. A mailbox's answer also names `folder` and `uidvalidity`.",
    method: "POST",
    path: "/api/sources/:name/test",
    effect: "read",
    external: true,
    input: z.object({ name: Name }),
    async run(ctx, input) {
      await loadSource(ctx, input.name);
      await ctx.rt.triggers.refresh();
      // What fails here would fail the next pass too
      return sayTest(ctx.locale, await ctx.rt.triggers.test(input.name));
    },
  }),
  op({
    name: "sources.backfill",
    description:
      "Collect a mailbox's older mails (imap, fake): from the next pass on, after the new mail, one page per pass of the mails that arrived on or after the day of `since` (ISO-8601; the server searches by arrival date) up to the mailbox's mark at the time of the request, skipping those the inbox has without downloading them. A newly connected mailbox begins with the mails arriving from then on; this is how older ones come in. A new request replaces one still running. Mails of the source already in the inbox since then are offered again to every switched-on agent that has not had them (`runs`: runs queued for those).",
    method: "POST",
    path: "/api/sources/:name/backfill",
    effect: "write",
    // It reads the mailbox and queues runs that call models and act
    external: true,
    costs: true,
    input: z.object({ name: Name, since: z.string().max(40).refine(isoTime, "issue.datetime") }),
    async run(ctx, input) {
      const record = await loadSource(ctx, input.name);
      if (record.spec.kind !== "imap" && record.spec.kind !== "fake") throw invalid(ctx.locale, [keyed("name", "invalid", "issue.not_mailbox", { kind: record.spec.kind })]);
      await ctx.rt.triggers.refresh();
      const since = new Date(input.since).toISOString();
      try {
        await ctx.rt.triggers.backfill(input.name, since);
      } catch (err) {
        if (err instanceof ManualInputError) throw OpError.translated(409, "not_ready", ctx.locale, "error.source_not_ready", { name: input.name });
        // A mailbox that cannot look back (no UIDs) refuses, in the caller's language, instead of a server error
        if (err instanceof SaidError) throw OpError.translated(409, "not_ready", ctx.locale, "error.unavailable", { reason: reasonOf(ctx.locale, err) });
        throw err;
      }
      // What the inbox has of the source since then goes to the agents that have not had it
      const runs = await offerInbox(ctx, { sources: [input.name], since });
      const res = ctx.rt.scheduler.enqueue({ reason: "backfill" });
      return { source: input.name, since, queued: true, runs, job_id: res.jobId };
    },
  }),
];

// ---------- Providers and models ----------

const providers: Operation[] = [
  op({
    name: "providers.list",
    description:
      "List the model providers, the default one from the environment first; keys appear only as ${vault:…} or ${env:…} references. `batch` says whether triggers on a provider may go without hurry: Anthropic directly (api.anthropic.com), or a provider of kind anthropic with `batch: true`.",
    method: "GET",
    path: "/api/providers",
    effect: "read",
    input: z.object({}),
    async run(ctx) {
      await ctx.rt.models.refresh();
      const specs = new Map((await ctx.rt.agentRegistry.listProviders()).map((r) => [r.name, r.spec]));
      // A provider's state comes in the caller's language
      return {
        providers: ctx.rt.models.describe().map(({ error, ...row }) => ({
          ...row,
          ...(error !== undefined ? { error: say(ctx.locale, error) } : {}),
          ...(specs.get(row.name) ? { spec: specs.get(row.name) } : {}),
        })),
      };
    },
  }),
  op({
    name: "providers.get",
    description: "Get one provider's document and state.",
    method: "GET",
    path: "/api/providers/:name",
    effect: "read",
    input: z.object({ name: Name }),
    async run(ctx, input) {
      const record = await ctx.rt.agentRegistry.getProvider(input.name);
      if (!record) throw notFound(ctx.locale, "provider", input.name);
      await ctx.rt.models.refresh();
      const row = ctx.rt.models.describe().find((r) => r.name === input.name);
      return { provider: record, ready: row?.ready ?? false, ...(row?.error !== undefined ? { error: say(ctx.locale, row.error) } : {}) };
    },
  }),
  op({
    name: "providers.create",
    description: "Create a provider: name, kind (anthropic or openai), base_url, api_key as ${vault:<vault>/<entry>} or ${env:NAME}, model_prefix, prices, models, fallback. Only the start token (API_TOKEN) or a token with full rights may do this.",
    method: "POST",
    path: "/api/providers",
    effect: "write",
    input: z.object({ provider: Doc }),
    async run(ctx, input) {
      const name = typeof input.provider.name === "string" ? input.provider.name : "";
      if (name && (await ctx.rt.agentRegistry.getProvider(name))) {
        throw OpError.translated(409, "exists", ctx.locale, "error.exists", { what: t(ctx.locale, "what.provider"), name });
      }
      providersStartTokenOnly(ctx);
      refuseEnvRefsInTenant(ctx, input.provider);
      const result = saved(ctx.locale, await ctx.rt.agentRegistry.saveProvider(input.provider));
      await ctx.rt.models.refresh();
      return { provider: result.record, created: true };
    },
  }),
  op({
    name: "providers.update",
    description: "Replace a provider's document; its connection is rebuilt. Only the start token (API_TOKEN) or a token with full rights may do this.",
    method: "PUT",
    path: "/api/providers/:name",
    effect: "write",
    input: z.object({ name: Name, provider: Doc }),
    async run(ctx, input) {
      providersStartTokenOnly(ctx);
      refuseEnvRefsInTenant(ctx, input.provider);
      const result = saved(ctx.locale, await ctx.rt.agentRegistry.saveProvider({ ...input.provider, name: input.name }));
      await ctx.rt.models.refresh();
      return { provider: result.record, created: result.created, changed: result.changed };
    },
  }),
  op({
    name: "providers.delete",
    description: "Delete a provider no agent and no other provider's fallback uses. Two calls: preview with confirm_token, then confirm. Only the start token (API_TOKEN) or a token with full rights may do this.",
    method: "DELETE",
    path: "/api/providers/:name",
    effect: "delete",
    input: z.object({ name: Name, confirm_token: ConfirmToken }),
    async run(ctx, input) {
      providersStartTokenOnly(ctx);
      const record = await ctx.rt.agentRegistry.getProvider(input.name);
      if (!record) throw notFound(ctx.locale, "provider", input.name);
      const step = await confirmStep(ctx, "providers.delete", input.name, record.updated_at, input.confirm_token, {
        provider: input.name,
        kind: record.spec.kind,
        effect: "deletes the provider; the key stays in the environment",
      });
      if (step) return step;
      const res = await ctx.rt.agentRegistry.deleteProvider(input.name);
      if (!res.ok) {
        throw OpError.translated(409, "in_use", ctx.locale, "error.in_use", { what: t(ctx.locale, "what.provider"), name: input.name, users: res.usedBy.join(", ") }, { used_by: res.usedBy });
      }
      await ctx.rt.models.refresh();
      return { done: true, provider: input.name, deleted: res.deleted };
    },
  }),
  op({
    name: "providers.test",
    description: "Make one small model call through a provider (empty name: the default) and report answer time, tokens and cache.",
    method: "POST",
    path: "/api/providers/test",
    effect: "read",
    costs: true,
    input: z.object({ name: z.string().max(64).default(""), model: z.string().min(1).max(200).optional() }),
    async run(ctx, input) {
      await ctx.rt.models.refresh();
      const model = input.model ?? ctx.rt.config.llm.model;
      const res = await ctx.rt.models.test(input.name, model);
      if (!res.ok) return { ok: false, ms: res.ms, model, error: say(ctx.locale, res.error) };
      return { ok: true, ms: res.ms, model, provider: res.turn.provider ?? input.name, text: res.text, usage: res.turn.usage, cost_usd: res.turn.costUsd ?? null };
    },
  }),
  op({
    name: "models.list",
    description: "List a provider's models (empty name: the default provider); with the Anthropic Models API also effort levels and how thinking turns off.",
    method: "GET",
    path: "/api/models",
    effect: "read",
    external: true,
    input: z.object({ provider: z.string().max(64).default("") }),
    async run(ctx, input) {
      await ctx.rt.models.refresh();
      try {
        return { models: await ctx.rt.models.listModels(input.provider) };
      } catch (err) {
        throw OpError.translated(502, "unavailable", ctx.locale, "error.unavailable", { reason: reasonOf(ctx.locale, err) });
      }
    },
  }),
];

// ---------- Skill bundles ----------

/**
 * Who uses which bundle: agent names per bundle, of the agents the caller reaches; those of groups out of its reach
 * only counted (a bundle belongs to the whole tenant, the agents using it do not)
 */
async function bundleUsers(ctx: OpContext): Promise<{ users: Map<string, string[]>; others: Map<string, number> }> {
  const users = new Map<string, string[]>();
  const others = new Map<string, number>();
  for (const a of await ctx.rt.agentRegistry.listAgents()) {
    const near = reaches(ctx, a.group);
    for (const s of a.spec.skills) {
      if (near) users.set(s, [...(users.get(s) ?? []), a.name]);
      else others.set(s, (others.get(s) ?? 0) + 1);
    }
  }
  return { users, others };
}

/**
 * A bundle's narrowing as a caller may see it: the agents it reaches with what they lack; how many use it
 * in other groups only as a number, without their result, so no guessed allowed-tools tell what their agents have
 */
function narrowingInReach(ctx: OpContext, list: readonly SkillNarrowing[]): { near: SkillNarrowing[]; others: number } {
  const near = list.filter((a) => reaches(ctx, a.group));
  return { near, others: list.length - near.length };
}

/** The largest bundle file skills.file returns as text */
const SKILL_FILE_TEXT_MAX = 512 * 1024;

/** A file in a JSON upload: text as it is, or binary as { base64 } */
const UploadFile = z.union([z.string(), z.object({ base64: z.string() })]);

/** A bundle as skills.upload and skills.validate take it: a ZIP or its files, and the name it must have */
const BundleInput = z
  .object({
    name: Name.optional(),
    zip: z.string().max(UPLOAD_BODY_LIMIT).optional(),
    // A path holds BUNDLE_PATH_MAX characters inside the bundle; a folder around it (a bundle's name and a slash)
    // falls away first, and the bundle's check names a longer one with its length
    files: z.record(z.string().min(1).max(BUNDLE_PATH_MAX + 65), UploadFile).optional(),
  })
  .refine((v) => (v.zip === undefined) !== (v.files === undefined), "give either zip or files");

/** The files of a bundle as given (registry: bundleFilesOf); a ZIP that cannot be read throws (BundleLimitError, BundleBusyError, or what reading hit) */
function bundleFiles(input: z.output<typeof BundleInput>): Promise<BundleFile[]> {
  return bundleFilesOf(input);
}

/** Why a ZIP could not be read, in the words of an upload's issue */
function unreadable(err: unknown): string {
  return err instanceof BundleLimitError ? err.message : `not a readable ZIP archive: ${err instanceof Error ? err.message : String(err)}`;
}

/**
 * Whether a bundle's allowed-tools lie within the tools of every agent using it, and per agent what it lacks;
 * the registry's narrowing rule, as saving applies it.
 */
function narrowingAnswer(list: readonly SkillNarrowing[]): { ok: boolean; agents: Array<{ agent: string; ok: boolean; missing: string[] }> } {
  const agents = list.map((a) => ({ agent: a.agent, ok: a.missing.length === 0, missing: a.missing }));
  return { ok: agents.every((a) => a.ok), agents };
}

/** The checks of an upload, in the order they are shown before saving */
type BundleCheckName = "archive" | "manifest" | "size" | "narrowing";

/** Which check an issue of an upload belongs to: the ZIP and its paths, SKILL.md with its frontmatter and name, the limits, allowed-tools */
function checkOf(issue: RegistryIssue): BundleCheckName {
  if (issue.code === "widens") return "narrowing";
  if (issue.key === "issue.bundle_size" || issue.key === "issue.bundle_files") return "size";
  if (issue.path === "zip" || issue.key === "issue.bundle_path" || issue.key === "issue.bundle_path_long" || issue.key === "issue.bundle_twice") return "archive";
  return "manifest";
}

const skills: Operation[] = [
  op({
    name: "skills.list",
    description:
      "List the skill bundles (Agent Skills format): name, version, description, allowed tools, size and the agents using each. A token limited to groups sees the agents of its groups; other_groups counts those of other groups, without names.",
    method: "GET",
    path: "/api/skills",
    effect: "read",
    input: z.object({ limit: Limit, cursor: Cursor }),
    async run(ctx, input) {
      const { users, others } = await bundleUsers(ctx);
      const rows = (await ctx.rt.agentRegistry.listSkills()).map((s) => ({
        name: s.name,
        version: s.version,
        description: s.manifest.description,
        allowed_tools: s.manifest["allowed-tools"] ?? null,
        files: s.files.length,
        size: s.size,
        used_by: users.get(s.name) ?? [],
        ...(others.has(s.name) ? { other_groups: others.get(s.name) } : {}),
        updated_at: s.updated_at,
        // Made by a skills library: which, its entry and version, released or withdrawn
        origin: originAnswer(ctx.locale, s),
      }));
      const { items, next_cursor } = page(rows, input.cursor, input.limit);
      return { skills: items, ...(next_cursor ? { next_cursor } : {}) };
    },
  }),
  op({
    name: "skills.get",
    description:
      "Get one skill bundle: its manifest, the SKILL.md text that goes into the prompt, its files, the agents using it and the narrowing: whether its allowed-tools lie within the tools of every one of them (ok, and per agent the tools it lacks as missing). For a token limited to groups both cover the agents of its groups; other_groups counts those of other groups, without names or result.",
    method: "GET",
    path: "/api/skills/:name",
    effect: "read",
    input: z.object({ name: Name }),
    async run(ctx, input) {
      const skill = await ctx.rt.agentRegistry.getSkill(input.name);
      if (!skill) throw notFound(ctx.locale, "skill", input.name);
      const { near, others } = narrowingInReach(ctx, await ctx.rt.agentRegistry.skillNarrowing(skill.name, skill.manifest));
      return {
        skill: { ...skill, origin: originAnswer(ctx.locale, skill) },
        used_by: near.map((a) => a.agent),
        narrowing: narrowingAnswer(near),
        ...(others > 0 ? { other_groups: others } : {}),
      };
    },
  }),
  op({
    name: "skills.file",
    description:
      "Read one file of a skill bundle (default: its current version), e.g. SKILL.md or a script. Text up to 512 KB comes as `text`; a larger or binary file only with its size.",
    method: "GET",
    path: "/api/skills/:name/file",
    effect: "read",
    input: z.object({ name: Name, path: z.string().min(1).max(240), version: z.coerce.number().int().min(1).optional() }),
    async run(ctx, input) {
      const skill = await ctx.rt.agentRegistry.getSkill(input.name);
      if (!skill) throw notFound(ctx.locale, "skill", input.name);
      const version = input.version ?? skill.version;
      const file = await ctx.rt.agentRegistry.skillFile(input.name, version, input.path, SKILL_FILE_TEXT_MAX);
      if (!file) throw notFound(ctx.locale, "file", `${input.name} v${version}: ${input.path}`);
      const head = { name: input.name, version, path: input.path, size: file.size };
      if (!file.data) return { ...head, too_large: true };
      try {
        // fatal: bytes that are not UTF-8 make it a binary file, not mojibake
        return { ...head, text: new TextDecoder("utf-8", { fatal: true }).decode(file.data) };
      } catch {
        return { ...head, binary: true };
      }
    },
  }),
  op({
    name: "skills.download",
    description:
      "Download a version of a skill bundle (default: the current one) as a ZIP, its files in a folder named after the bundle, as skills.upload takes it back. Base64 in `content` up to 10 MB, with file name, size, SHA-256 and a download address (GET with the same bearer, the ZIP as it is).",
    method: "GET",
    path: "/api/skills/:name/download",
    effect: "read",
    input: z.object({ name: Name, version: z.coerce.number().int().min(1).optional() }),
    async run(ctx, input) {
      let found: BundleZip | null;
      try {
        found = await bundleZip(ctx.rt.agentRegistry, input.name, input.version);
      } catch (err) {
        if (err instanceof BundleBusyError) throw OpError.translated(503, "busy", ctx.locale, "error.busy");
        throw err;
      }
      if (!found) {
        if (input.version !== undefined && (await ctx.rt.agentRegistry.getSkill(input.name))) throw notFound(ctx.locale, "version", `${input.name} v${input.version}`);
        throw notFound(ctx.locale, "skill", input.name);
      }
      const url = bundleZipUrl(found.name, found.version);
      if (found.zip.length > BUNDLE_ZIP_READ_MAX) {
        throw OpError.translated(413, "too_large", ctx.locale, "error.bundle_zip_too_large", { size: found.zip.length, max: BUNDLE_ZIP_READ_MAX, url });
      }
      return {
        name: found.name,
        version: found.version,
        filename: found.filename,
        content_type: "application/zip",
        files: found.files,
        size: found.zip.length,
        sha256: createHash("sha256").update(found.zip).digest("hex"),
        download: url,
        encoding: "base64",
        content: found.zip.toString("base64"),
      };
    },
  }),
  op({
    name: "skills.upload",
    description:
      "Upload a skill bundle, new or as a new version: either `zip` (Base64 of a ZIP) or `files` (path → text, or { base64 } for binary files). SKILL.md with frontmatter (name, description, allowed-tools …) must be at the root; at most 10 MB. With `name`, only a bundle of that name. Agents attach bundles through their `skills` list. skills.validate checks the same without saving.",
    method: "POST",
    path: "/api/skills",
    effect: "write",
    bodyLimit: UPLOAD_BODY_LIMIT,
    input: BundleInput,
    async run(ctx, input) {
      let files: BundleFile[];
      try {
        files = await bundleFiles(input);
      } catch (err) {
        if (err instanceof BundleBusyError) throw OpError.translated(503, "busy", ctx.locale, "error.busy");
        throw invalid(ctx.locale, [{ path: "zip", code: "invalid", message: unreadable(err) }]);
      }
      const result = saved(ctx.locale, await ctx.rt.agentRegistry.saveSkill(files, { ...(input.name !== undefined ? { name: input.name } : {}), origin: saveOrigin(ctx) }));
      return { skill: result.record, created: result.created, changed: result.changed };
    },
  }),
  op({
    name: "skills.validate",
    description:
      "Check a skill bundle exactly as skills.upload would (the ZIP and its paths, SKILL.md with its frontmatter and the name, at most 10 MB and 500 files, allowed-tools against every agent using the bundle), without saving it. Answers valid with the issues, each naming its check; the checks in order (archive, manifest, size, narrowing) as ok, failed or skipped (not reached after a failed one); the bundle's name, description, allowed-tools, files and size; the narrowing per agent using it; current_version, changed and next_version, the version saving would make; and changes, what it would change against the current version: files added, removed and changed, allowed-tools added and removed. For a token limited to groups the narrowing and its issues cover the agents of its groups; narrowing.other_groups counts those of other groups, whose check it does not see.",
    method: "POST",
    path: "/api/skills/validate",
    effect: "read",
    bodyLimit: UPLOAD_BODY_LIMIT,
    input: BundleInput,
    async run(ctx, input) {
      const registry = ctx.rt.agentRegistry;
      let files: BundleFile[] | null = null;
      let unread: RegistryIssue | null = null;
      try {
        files = await bundleFiles(input);
      } catch (err) {
        if (err instanceof BundleBusyError) throw OpError.translated(503, "busy", ctx.locale, "error.busy");
        // A ZIP that cannot be read is the first check failing, not an error of the call
        unread = { path: "zip", code: "invalid", message: unreadable(err) };
      }
      const checked = files ? await registry.checkSkill(files, input.name !== undefined ? { name: input.name } : {}) : null;
      // The narrowing against the agents the caller reaches; those of other groups only counted
      const reach = checked?.narrowing ? narrowingInReach(ctx, checked.narrowing) : null;
      const hidden = new Set((checked?.narrowing ?? []).filter((a) => !reaches(ctx, a.group)).map((a) => a.agent));
      const shown = (checked?.issues ?? []).filter((i) => !(i.code === "widens" && typeof i.params?.["agent"] === "string" && hidden.has(i.params["agent"])));
      const issues = unread ? [unread] : shown;
      const bundle = checked?.bundle;
      // The bundle it is meant for: the name asked for, else the one in its SKILL.md
      const name = input.name ?? bundle?.manifest.name ?? null;
      const current = name !== null ? await registry.getSkill(name) : null;
      const changed = checked?.changed ?? null;
      // A check runs only after the ones before it passed: the paths first, then size, file count and SKILL.md
      // together, then the frontmatter and the name, last allowed-tools against the agents (registry: checkSkill).
      // In the order shown, no check after a failed one counts as passed: it was not reached,
      // or not to the end
      const failed = new Set(issues.map(checkOf));
      let failedBefore = false;
      const checks = (
        [
          ["archive", files !== null],
          ["manifest", bundle !== undefined],
          ["size", files !== null],
          ["narrowing", reach !== null],
        ] as Array<[BundleCheckName, boolean]>
      ).map(([check, reached]) => {
        const status: "ok" | "failed" | "skipped" = failed.has(check) ? "failed" : reached && !failedBefore ? "ok" : "skipped";
        if (status === "failed") failedBefore = true;
        return { check, status };
      });
      // What it changes against the current version, once it parsed under its name
      let changes: (BundleChanges & { allowed_tools?: { added: string[]; removed: string[] } }) | undefined;
      if (bundle && current && changed !== null) {
        const before = changed ? await registry.skillFiles(current.name, current.version) : null;
        const was = current.manifest["allowed-tools"] ?? [];
        const now = bundle.manifest["allowed-tools"] ?? [];
        const tools = { added: now.filter((x) => !was.includes(x)), removed: was.filter((x) => !now.includes(x)) };
        changes = {
          ...(before ? bundleChanges(before, bundle.files) : { added: [], removed: [], changed: [], unchanged: bundle.files.length }),
          ...(tools.added.length > 0 || tools.removed.length > 0 ? { allowed_tools: tools } : {}),
        };
      }
      return {
        valid: issues.length === 0,
        issues: issues.slice(0, MAX_ISSUES).map((i) => ({ ...localizeIssue(i, ctx.locale), check: checkOf(i) })),
        ...(issues.length > MAX_ISSUES ? { issues_total: issues.length } : {}),
        checks,
        name,
        ...(bundle ? { description: bundle.manifest.description, allowed_tools: bundle.manifest["allowed-tools"] ?? null } : {}),
        files: bundle ? bundle.files.length : (files?.length ?? null),
        size: bundle ? bundle.size : files ? files.reduce((n, f) => n + f.data.length, 0) : null,
        max_size: BUNDLE_MAX_BYTES,
        ...(reach ? { narrowing: { ...narrowingAnswer(reach.near), ...(reach.others > 0 ? { other_groups: reach.others } : {}) } } : {}),
        current_version: current?.version ?? null,
        changed,
        // Unchanged content makes no new version; anything else the next one, once it passes
        next_version: name === null ? null : changed === false ? (current?.version ?? null) : (current?.version ?? 0) + 1,
        ...(changes ? { changes } : {}),
      };
    },
  }),
  op({
    name: "skills.versions",
    description:
      "List a skill bundle's versions, newest first, with manifest, file list and who uploaded each (by: the door and, through the API, the token).",
    method: "GET",
    path: "/api/skills/:name/versions",
    effect: "read",
    input: z.object({ name: Name, limit: Limit, cursor: Cursor }),
    async run(ctx, input) {
      const versions = await ctx.rt.agentRegistry.skillVersions(input.name);
      if (versions.length === 0) throw notFound(ctx.locale, "skill", input.name);
      const { items, next_cursor } = page(versions, input.cursor, input.limit);
      return { versions: items, ...(next_cursor ? { next_cursor } : {}) };
    },
  }),
  op({
    name: "skills.delete",
    description: "Delete a skill bundle with all its versions, if no agent uses it. Two calls: preview with confirm_token, then confirm.",
    method: "DELETE",
    path: "/api/skills/:name",
    effect: "delete",
    input: z.object({ name: Name, confirm_token: ConfirmToken }),
    async run(ctx, input) {
      const skill = await ctx.rt.agentRegistry.getSkill(input.name);
      if (!skill) throw notFound(ctx.locale, "skill", input.name);
      const step = await confirmStep(ctx, "skills.delete", input.name, `${skill.version}@${skill.updated_at}`, input.confirm_token, {
        skill: input.name,
        version: skill.version,
        effect: "deletes the bundle with all its versions",
      });
      if (step) return step;
      const res = await ctx.rt.agentRegistry.deleteSkill(input.name);
      if (!res.ok) {
        throw OpError.translated(409, "in_use", ctx.locale, "error.in_use", { what: t(ctx.locale, "what.skill"), name: input.name, users: res.usedBy.join(", ") }, { used_by: res.usedBy });
      }
      return { done: true, skill: input.name, deleted: res.deleted };
    },
  }),
];

// ---------- Triggers, runs, escalations, system ----------

/** The trigger plugin manifests: kind, what it does, the schema of its params. */
const SOURCE_KINDS: Array<{ kind: keyof typeof SOURCE_PARAMS; description: string }> = [
  { kind: "imap", description: "A mailbox over IMAP; forwards go out over the global SMTP settings. The password only as ${vault:<vault>/<entry>} or ${env:NAME}." },
  { kind: "fake", description: "A mailbox simulated in the file system (DATA_DIR/mailbox/<name>), for tests and the demo." },
  { kind: "webhook", description: "Items posted to POST /trigger/webhook/<name> with the webhook token." },
  { kind: "cron", description: "A schedule: one item each time the cron expression comes due, in its time zone (default Europe/Berlin)." },
  { kind: "manual", description: "Items handed in through agents.run with subject, text and files; the files wait under DATA_DIR/uploads/<item>/ until the item is in the inbox." },
  {
    kind: "smtp",
    description:
      "Mails to <local_part>@<domain> (default: the source's name at ERGANDO_INBOUND_DOMAIN; a +tag reaches the same source) over Ergando's own SMTP receiver, which listens when ERGANDO_INBOUND_SMTP_PORT is set (2525 in the container, published as 25) and the domain's MX points here. Ergando checks each sender (SPF, DKIM, DMARC, ARC): triggers on it take only mails whose sender passed DMARC unless match.sender_auth is any. Forwards work from the stored original; there is no mailbox to move a mail in or mark it read.",
  },
  {
    kind: "mailverse",
    description:
      "Mails posted by an endpoint of Mailverse's Mail-to-API to POST /trigger/mailverse/<name> (format json+raw), signed with the endpoint's signing secret (whsec_…), given only as ${vault:<vault>/<entry>} or ${env:NAME}. Mailverse's own sender check comes with each mail: triggers on it take only mails whose sender passed DMARC unless match.sender_auth is any. Forwards work from the stored original; there is no mailbox to move a mail in or mark it read.",
  },
  {
    kind: "notion",
    description:
      "A Notion data source with an internal integration's token (only as ${vault:<vault>/<entry>} or ${env:NAME}): a page that comes into the filter is one item, once, however often it is edited while it stays; one that leaves and comes back is a new one. Ergando's own edits start nothing. The item: subject the page title, text its properties and its content as Markdown, the page in the metadata (page_id).",
  },
];

function kindManifest(k: (typeof SOURCE_KINDS)[number]) {
  const { $schema: _schema, ...params } = z.toJSONSchema(SOURCE_PARAMS[k.kind], { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  return { kind: k.kind, description: k.description, params };
}


/**
 * Occurrences of one schedule counted at most, per source and span (a schedule every minute is 44 640 a month, and
 * croner takes some 40 µs for each): past them the count stops, and the answer says so (`planned_capped`).
 */
const PLANNED_MAX = 2000;

/** A source's spec as the schedules read it */
type SourceSpec = { kind: string; enabled?: boolean; params?: Record<string, unknown> };

/** The time zone a schedule runs in: its own, Europe/Berlin by default (as the cron source keeps it) */
const scheduleZone = (spec: SourceSpec | undefined): string => (typeof spec?.params?.timezone === "string" ? spec.params.timezone : "Europe/Berlin");

/** A schedule's expression as the cron source reads it (src/triggers/cron.ts); null for one croner refuses */
function cronOf(spec: SourceSpec): Cron | null {
  try {
    return new Cron(String(spec.params?.schedule ?? ""), { timezone: scheduleZone(spec), paused: true });
  } catch {
    return null;
  }
}

/** What a trigger's match sees of an occurrence: the item the cron source hands out for it */
function scheduleHead(source: string, spec: SourceSpec, at: number): ItemHead {
  return headOf(cronItem(source, new Date(at), { schedule: String(spec.params?.schedule ?? ""), timezone: scheduleZone(spec) }));
}

/**
 * The trigger by which an agent takes an occurrence of a schedule, as the router gives an item (src/engine/jobs.ts):
 * its first switched-on trigger on the source whose match accepts the occurrence's item, if the agent is switched
 * on; undefined when it takes none. An agent takes an occurrence once.
 */
function scheduleTaker(agent: AgentRecord, source: string, head: ItemHead): string | undefined {
  if (agent.spec.enabled === false) return undefined;
  return agent.spec.triggers.find((t) => t.source === source && t.enabled !== false && matchesCriteria(t.match, head))?.id;
}

/** One schedule (a switched-on cron source) in a span: the occurrences that start runs, and who takes each */
interface Schedule {
  source: string;
  /** Epoch milliseconds: at most one per poll interval, at most PLANNED_MAX */
  at: number[];
  /** The item of each occurrence, as a trigger's match sees it */
  heads: ItemHead[];
  /** The span holds more than PLANNED_MAX: the count stopped there */
  capped: boolean;
  /** The occurrences each trigger takes, per agent */
  takes: Array<{ agent: string; trigger: string; at: number[] }>;
}

/**
 * A schedule's occurrences from `from` (itself included) to `to`. A pass hands out one item per schedule, its latest
 * occurrence due (src/triggers/cron.ts): of the occurrences within one poll interval only one makes a run. At most
 * PLANNED_MAX. Stepped in slices with the event loop in between, within the call's `steps`: an
 * expression of five fields with a poll interval of a minute at most has each occurrence make a run, and those come
 * from the cache by the day the self-made schedules use too; past the steps the count stops, capped.
 */
async function occurrences(cron: Cron, spec: SourceSpec, from: number, to: number, pollMs: number, steps: StepBudget): Promise<{ at: number[]; capped: boolean }> {
  const gap = Math.max(pollMs, 1000);
  const expr = String(spec.params?.schedule ?? "").trim();
  if (gap <= 60_000 && expr.split(/\s+/).length === 5) {
    const { at, capped } = await cronTimes(expr, scheduleZone(spec), from, to, PLANNED_MAX, steps);
    return { at, capped };
  }
  const at: number[] = [];
  // croner looks after the instant it is given: from just before, an occurrence at `from` (a month's first midnight) counts
  if (!steps.take()) return { at, capped: true };
  let next = cron.nextRun(new Date(from - 1));
  while (next && next.getTime() < to) {
    if (at.length >= PLANNED_MAX) return { at, capped: true };
    at.push(next.getTime());
    await steps.pause();
    if (!steps.take()) return { at, capped: true };
    next = cron.nextRun(new Date(next.getTime() + gap - 1));
  }
  return { at, capped: false };
}

/**
 * The runs schedules will start between two instants (the planned runs of the calendar, a
 * schedule trigger's month): each occurrence of a switched-on cron source makes a run for every switched-on
 * agent that takes it, by its first switched-on trigger on the source whose match accepts the occurrence's item
 * (as the router decides). With `agent`, only what that agent takes. system.metrics counts
 * them per day for all agents, agents.month per trigger. In slices, within the call's `steps`.
 */
async function schedules(ctx: OpContext, from: number, to: number, agent: string | undefined, steps: StepBudget): Promise<Schedule[]> {
  if (from >= to) return [];
  const agents = (await ctx.rt.agentRegistry.listAgents()).filter((a) => a.spec.enabled !== false && (agent === undefined || a.name === agent));
  const out: Schedule[] = [];
  for (const source of await ctx.rt.agentRegistry.listSources()) {
    const spec = source.spec as SourceSpec;
    if (spec.kind !== "cron" || spec.enabled === false) continue;
    const users = agents.filter((a) => a.spec.triggers.some((t) => t.source === source.name && t.enabled !== false));
    if (users.length === 0) continue;
    const cron = cronOf(spec);
    if (!cron) continue;
    const { at, capped } = await occurrences(cron, spec, from, to, ctx.rt.config.pollIntervalMs, steps);
    const heads: ItemHead[] = [];
    const takes = new Map<string, { agent: string; trigger: string; at: number[] }>();
    for (const n of at) {
      const head = scheduleHead(source.name, spec, n);
      heads.push(head);
      for (const a of users) {
        const trigger = scheduleTaker(a, source.name, head);
        if (trigger === undefined) continue;
        const key = `${a.name}/${trigger}`;
        const take = takes.get(key) ?? { agent: a.name, trigger, at: [] };
        take.at.push(n);
        takes.set(key, take);
      }
      await steps.pause();
    }
    out.push({ source: source.name, at, heads, capped, takes: [...takes.values()] });
  }
  return out;
}

/** The item of a schedule's next occurrence after an instant, to judge a trigger by when none lies in view; none when it never comes due again */
function nextHeads(source: string, spec: SourceSpec | undefined, after: number): ItemHead[] {
  const next = spec ? cronOf(spec)?.nextRun(new Date(after)) : null;
  return spec && next ? [scheduleHead(source, spec, next.getTime())] : [];
}

/** The day of an instant in the caller's calendar: 2026-12-07 */
function zonedDay(instant: number, tz: string): string {
  const p = zonedParts(instant, tz);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/**
 * Instants counted per day of the caller's calendar, each `weight` times, oldest day first. The calendar is asked
 * for each day's local midnight once, and the instants are sorted in among them: a month of a hundred thousand
 * occurrences asks it some thirty times instead of once per instant, some 5 µs each.
 */
function perDay(instants: Array<{ at: number; weight: number }>, tz: string): Array<{ at: string; runs: number }> {
  if (instants.length === 0) return [];
  let lo = Infinity;
  let hi = -Infinity;
  for (const { at } of instants) {
    if (at < lo) lo = at;
    if (at > hi) hi = at;
  }
  const first = zonedParts(lo, tz);
  const starts: number[] = [];
  const keys: string[] = [];
  for (let i = 0; ; i++) {
    const start = zonedInstant(tz, first.year, first.month, first.day + i);
    if (start > hi) break;
    starts.push(start);
    keys.push(zonedDay(start, tz));
  }
  const runs = new Array<number>(starts.length).fill(0);
  const seen = new Array<boolean>(starts.length).fill(false);
  for (const { at, weight } of instants) {
    // The last midnight at or before the instant
    let a = 0;
    let b = starts.length - 1;
    while (a < b) {
      const mid = (a + b + 1) >> 1;
      if (starts[mid]! <= at) a = mid;
      else b = mid - 1;
    }
    runs[a]! += weight;
    seen[a] = true;
  }
  return keys.flatMap((at, i) => (seen[i] ? [{ at, runs: runs[i]! }] : []));
}

/**
 * The runs the schedules will start between two instants, per day of the caller's calendar, and whether the count
 * of a schedule that starts runs stopped at PLANNED_MAX (system.metrics)
 */
async function plannedRuns(ctx: OpContext, from: number, to: number, tz: string, steps: StepBudget): Promise<{ days: Array<{ at: string; runs: number }>; capped: boolean }> {
  const [found, reach] = await Promise.all([schedules(ctx, from, to, undefined, steps), agentsInReach(ctx)]);
  // Of the agents a token limited to groups reaches
  const all = reach ? found.map((s) => ({ ...s, takes: s.takes.filter((k) => reach.includes(k.agent)) })) : found;
  return {
    days: perDay(all.flatMap((s) => s.takes.flatMap((k) => k.at.map((at) => ({ at, weight: 1 })))), tz),
    capped: all.some((s) => s.capped && s.takes.length > 0),
  };
}

/** Runs and planned runs agents.month lists at most per trigger: the newest runs, the soonest planned ones */
const MONTH_LIST_MAX = 200;

/** Why a schedule starts no runs of a trigger (agents.month) */
type Idle = "agent_off" | "trigger_off" | "source_off" | "no_match" | "earlier_trigger";

/**
 * Why a schedule starts no runs of a trigger, judged by the items of its occurrences (`heads`: those in view, else
 * the schedule's next one): the agent, the trigger or the source switched off; its match accepts none of them
 * (no_match); or an earlier trigger of the agent takes each one it accepts (earlier_trigger). undefined while it
 * takes some.
 */
function idleOf(agent: AgentRecord, trigger: Agent["triggers"][number], source: SourceSpec | undefined, heads: readonly ItemHead[]): Idle | undefined {
  if (agent.spec.enabled === false) return "agent_off";
  if (trigger.enabled === false) return "trigger_off";
  if (source?.enabled === false) return "source_off";
  if (heads.length === 0 || heads.some((h) => scheduleTaker(agent, trigger.source, h) === trigger.id)) return undefined;
  return heads.some((h) => matchesCriteria(trigger.match, h)) ? "earlier_trigger" : "no_match";
}

const runsAndMore: Operation[] = [
  op({
    name: "tools.list",
    description: "List the tools an agent can be given, with their description; agents name them in tools, triggers narrow them.",
    method: "GET",
    path: "/api/tools",
    effect: "read",
    input: z.object({}),
    // The external MCP servers' pinned tools as they are now, another process may have pinned
    run: async (ctx) => {
      await ctx.rt.mcp?.refresh();
      // A token limited to groups sees the tools of the external MCP servers of its groups
      if (groupsOf(ctx) === null || !ctx.rt.mcp) return { tools: ctx.rt.registry.list() };
      const servers = new Set((await ctx.rt.mcp.servers.list()).filter((s) => reaches(ctx, groupOfDoc(s))).map((s) => s.name));
      return { tools: ctx.rt.registry.list().filter((x) => { const mcp = parseMcpToolName(x.name); return !mcp || servers.has(mcp.server); }) };
    },
  }),
  op({
    name: "triggers.kinds",
    description: "List the trigger plugins (kinds of sources) with a description and the JSON schema of their params.",
    method: "GET",
    path: "/api/triggers/kinds",
    effect: "read",
    input: z.object({}),
    run: async () => ({ kinds: SOURCE_KINDS.map(kindManifest) }),
  }),
  op({
    name: "runs.list",
    description:
      "List runs, newest first, optionally of one agent and one of its triggers (trigger, its id), with a status (queued, running, waiting_approval, waiting, succeeded, failed, cancelled; several separated by commas), an outcome (escalated, skipped, interrupted; none for runs without one: still open, failed, cancelled or ended plainly, so status=succeeded&outcome=none for a plain end), that called a tool (tool, e.g. mail.forward), at a step now (step: model, tool, approval, wait, question or batch; step=approval and step=question tell apart the runs in waiting_approval that wait for an approval and for the answer to a question, step=wait and step=batch the runs in waiting that sleep and that wait for a batch), started since a time and before another (ISO-8601); pages through next_cursor. sort=cost or sort=duration orders by cost or duration instead of the start (direction=asc for the smallest first; runs without one come last when descending). Every run has its number (no), model turns and, once ended, its duration in milliseconds; a run with a model names it, its connection and the effort its requests run with (effort) from its start on, and one that delegated with agent.delegate how many threads it began (thread_count). A run's detail, how it ended, is in the language of the request where Ergando wrote it (detail_line beside it). Also the runs going on now.",
    method: "GET",
    path: "/api/runs",
    effect: "read",
    input: z.object({
      agent: Name.optional(),
      trigger: Name.optional(),
      // One status, or several separated by commas: running,waiting_approval
      status: z
        .string()
        .max(120)
        .refine((s) => s.split(",").every((x) => (RUN_STATUSES as readonly string[]).includes(x)), "issue.status_list")
        .optional(),
      outcome: z.enum([...RUN_OUTCOMES, "none"]).optional(),
      skill: z.string().max(200).optional(),
      tool: ToolName.optional(),
      step: z.enum(RUN_STEPS).optional(),
      since: z.string().max(40).refine(isoTime, "issue.datetime").optional(),
      until: z.string().max(40).refine(isoTime, "issue.datetime").optional(),
      sort: z.enum(RUN_SORTS).default("start"),
      direction: z.enum(["asc", "desc"]).default("desc"),
      limit: Limit,
      // Longer than the cursors of other lists: it holds a start time or a value of the sort, and a run id
      cursor: z.string().max(200).optional(),
    }),
    async run(ctx, input) {
      const filter: RunFilter = {};
      if (input.skill) filter.skill = input.skill;
      if (input.tool) filter.tool = input.tool;
      if (input.step) filter.step = input.step;
      if (input.status) filter.status = input.status.split(",") as RunStatus[];
      if (input.outcome) filter.outcome = input.outcome;
      if (input.agent) filter.agent = input.agent;
      if (input.trigger) filter.trigger = input.trigger;
      if (input.since) filter.since = new Date(input.since).toISOString();
      if (input.until) filter.until = new Date(input.until).toISOString();
      const sort = { by: input.sort, dir: input.direction };
      if (sort.by !== "start" || sort.dir !== "desc") filter.sort = sort;
      if (input.cursor) {
        const after = runCursor(input.cursor, sort);
        if (!after) throw invalid(ctx.locale, [keyed("cursor", "invalid", "issue.cursor")]);
        filter.after = after;
      }
      // Of the agents a token limited to groups reaches
      const reach = await agentsInReach(ctx);
      if (reach) filter.agents = reach;
      // One more than asked tells whether another page follows
      const [rows, allRunning, locks] = await Promise.all([ctx.rt.store.listRuns(input.limit + 1, filter), ctx.rt.store.runningRuns(), assistantLocks(ctx)]);
      const running = reach ? allRunning.filter((r) => reach.includes(r.agent ?? "")) : allRunning;
      const runs = rows.slice(0, input.limit);
      const last = runs[runs.length - 1];
      const next = rows.length > input.limit && last ? runCursorOf(last, sort) : undefined;
      // Locked work reaches the assistant's model as a marker; an end in the caller's language
      const shown = (r: RunRow): RunRow => localRun(ctx.locale, maskRun(locks, r));
      return { runs: runs.map(shown), running: running.map(shown), ...(next ? { next_cursor: next } : {}) };
    },
  }),
  op({
    name: "runs.summary",
    description:
      "Sum up the runs of a filter, with the same filters as runs.list: how many per status and per outcome, the share that escalated, runs per ISO week of their start, the sum and mean of their cost in US dollars (over the runs with a known cost), the mean and longest duration in milliseconds (over the runs that ended), the runs per agent (the most first, at most 20), how many sources they came from, the sum and mean of their tokens, the mean of their model turns and tool calls (over the runs that had any), and the open runs per step they are at (steps; approval and question split waiting_approval, wait and batch split waiting). With buckets=day or hour, also the runs per day or hour of their start in the time zone tz (an IANA name, default UTC), oldest first, at most the newest 1000: ended plainly (ok), escalated, skipped, failed, cancelled and still open. tz also sets the ISO weeks.",
    method: "GET",
    path: "/api/runs/summary",
    effect: "read",
    input: z.object({
      agent: Name.optional(),
      trigger: Name.optional(),
      status: z
        .string()
        .max(120)
        .refine((s) => s.split(",").every((x) => (RUN_STATUSES as readonly string[]).includes(x)), "issue.status_list")
        .optional(),
      outcome: z.enum([...RUN_OUTCOMES, "none"]).optional(),
      skill: z.string().max(200).optional(),
      tool: ToolName.optional(),
      step: z.enum(RUN_STEPS).optional(),
      since: z.string().max(40).refine(isoTime, "issue.datetime").optional(),
      until: z.string().max(40).refine(isoTime, "issue.datetime").optional(),
      buckets: z.enum(["day", "hour"]).optional(),
      tz: z.string().max(64).refine(knownZone, "issue.time_zone").optional(),
    }),
    async run(ctx, input) {
      const filter: Omit<RunFilter, "after"> = {};
      if (input.agent) filter.agent = input.agent;
      if (input.trigger) filter.trigger = input.trigger;
      if (input.status) filter.status = input.status.split(",") as RunStatus[];
      if (input.outcome) filter.outcome = input.outcome;
      if (input.skill) filter.skill = input.skill;
      if (input.tool) filter.tool = input.tool;
      if (input.step) filter.step = input.step;
      if (input.since) filter.since = new Date(input.since).toISOString();
      if (input.until) filter.until = new Date(input.until).toISOString();
      // Of the agents a token limited to groups reaches
      const reach = await agentsInReach(ctx);
      if (reach) filter.agents = reach;
      const zone = input.buckets || input.tz ? { tz: input.tz ?? "UTC", ...(input.buckets ? { by: input.buckets } : {}) } : undefined;
      try {
        return { summary: await ctx.rt.store.summarizeRuns(filter, zone) };
      } catch (err) {
        // A zone the runtime knows but the database does not (an old alias): the caller's mistake, not the server's
        if (err instanceof Error && /time ?zone/i.test(err.message)) throw OpError.translated(400, "invalid_input", ctx.locale, "error.invalid_input", undefined, { issues: [{ path: "tz", message: t(ctx.locale, "issue.time_zone") }] });
        throw err;
      }
    },
  }),
  op({
    name: "runs.retry",
    description:
      "Try a run again that failed, was cancelled or escalated: a new queued run for the same item, agent and trigger with the next attempt; the run tried stays as it is. The next pass works it with the agent as it is saved now. Only the latest try of an item can be tried again, and only while the item is in the inbox.",
    method: "POST",
    path: "/api/runs/:id/retry",
    effect: "write",
    costs: true,
    input: z.object({ id: z.string().min(1).max(64) }),
    async run(ctx, input) {
      const run = await ctx.rt.store.getRun(input.id);
      if (!run) throw notFound(ctx.locale, "run", input.id);
      if (!(await ctx.rt.inbox.has(run.item_id))) {
        throw OpError.translated(409, "item_gone", ctx.locale, "error.item_gone", { id: input.id, days: ctx.rt.config.inboxRetentionDays });
      }
      try {
        const retry = await ctx.rt.store.retryRun(run.run_id, uuidv7());
        const res = ctx.rt.scheduler.enqueue({ reason: "retry" });
        console.log(`[retry] ${input.id} → ${retry.run_id} (Versuch ${retry.attempt ?? "?"}) durch ${who(ctx)}`);
        return { run: retry, job_id: res.jobId };
      } catch (err) {
        if (err instanceof RunNotRetryable) {
          throw OpError.translated(409, "not_retryable", ctx.locale, "error.run_not_retryable", { id: input.id, status: err.outcome ? `${err.status}/${err.outcome}` : err.status });
        }
        if (err instanceof RunExists) throw OpError.translated(409, "retry_exists", ctx.locale, "error.run_retry_exists", { id: input.id, attempt: err.attempt });
        throw err;
      }
    },
  }),
  op({
    name: "runs.cancel",
    description:
      "Cancel a run. A queued run, or one waiting for an approval or for the answer to a question, ends at once as cancelled. A running run stops between two steps: a model call under way is aborted, a tool call under way (a send that has begun included) runs to its end and is logged, then the run ends as cancelled. The item does not count as handled for the agent; runs.retry tries it again. Cancelling a run twice changes nothing; a run that has ended cannot be cancelled.",
    method: "POST",
    path: "/api/runs/:id/cancel",
    effect: "write",
    input: z.object({ id: z.string().min(1).max(64), reason: z.string().max(500).optional() }),
    async run(ctx, input) {
      const res = await ctx.rt.store.requestCancel(input.id, { by: who(ctx), ...(input.reason ? { reason: input.reason } : {}) });
      if (!res) throw notFound(ctx.locale, "run", input.id);
      if (res.status === "running") {
        // A run of this process stops at once; one of another process with its next heartbeat
        ctx.rt.runner.cancelLocal(input.id);
      } else if (!res.now && res.status !== "cancelled") {
        throw OpError.translated(409, "run_finished", ctx.locale, "error.run_finished", { id: input.id, status: res.outcome ? `${res.status}/${res.outcome}` : res.status });
      }
      console.log(`[cancel] ${input.id}: ${res.now ? "abgebrochen" : res.status === "running" ? "hält nach dem laufenden Schritt an" : "war schon abgebrochen"} (${who(ctx)})`);
      // A run nobody worked on ended here, with no worker to tell the live views
      if (res.now) ctx.rt.bus.emit("run:changed", { runId: input.id, status: "cancelled", why: "cancelled" });
      return { run: await ctx.rt.store.getRun(input.id), cancelled: res.now || res.status === "cancelled" };
    },
  }),
  op({
    name: "runs.message",
    description:
      "Send a message into a run that has not ended. It waits beside the run, and the run's worker adds it to the conversation before its next model request, after the results of the last answer; nothing earlier is rewritten. A run about to end that finds a message waiting goes on and reads it instead. A queued run, or one waiting for an approval or for the answer to a question, keeps the message until it goes on. Only runs on the model rail take messages (not a fast path).",
    method: "POST",
    path: "/api/runs/:id/message",
    effect: "write",
    input: z.object({ id: z.string().min(1).max(64), text: z.string().trim().min(1).max(MAX_MESSAGE_CHARS) }),
    async run(ctx, input) {
      const res = await ctx.rt.store.addRunMessage(input.id, { from: who(ctx), text: input.text });
      if (!res) throw notFound(ctx.locale, "run", input.id);
      if (!res.accepted) {
        if (res.reason === "fast_path") throw OpError.translated(409, "not_agent_rail", ctx.locale, "error.run_fast_path", { id: input.id });
        throw OpError.translated(409, "run_ended", ctx.locale, "error.run_ended_message", { id: input.id, status: res.status });
      }
      console.log(`[message] ${input.id}: Nachricht ${res.n} von ${who(ctx)}`);
      const run = await ctx.rt.store.getRun(input.id);
      ctx.rt.bus.emit("run:changed", { runId: input.id, status: run?.status ?? "", why: "message" });
      // A sleeping run woke for it and is back in the queue: the pool takes it
      if (res.woke) {
        if (ctx.rt.dispatcher) ctx.rt.dispatcher.wake();
        else ctx.rt.scheduler.enqueue({ reason: "message" });
      }
      return { accepted: true, message: res.n, run };
    },
  }),
  op({
    name: "runs.waits",
    description:
      "List the waits of a run: when it went to sleep on a wait tool, what wakes it (kind, when it is due, its deadline, the agent's note) and how it woke (fired with a reason: timer, deadline, woken, message; or cancelled with the run's end). A sleeping run has status waiting.",
    method: "GET",
    path: "/api/runs/:id/waits",
    effect: "read",
    input: z.object({ id: z.string().min(1).max(64) }),
    async run(ctx, input) {
      const run = await ctx.rt.store.getRun(input.id);
      if (!run) throw notFound(ctx.locale, "run", input.id);
      const lock = (await assistantLocks(ctx))?.of(run.agent, run.trigger);
      return { run_id: input.id, status: run.status, waits: maskWaits(lock, await ctx.rt.store.waitsOf(input.id)) };
    },
  }),
  op({
    name: "runs.wake",
    description:
      "Wake a sleeping run now (status waiting): its wait fires with the reason woken and who woke it, the run goes back into the queue and on from there; the model reads why it woke as the result of its wait call. Only a sleeping run can be woken; runs.message also wakes one, with the message.",
    method: "POST",
    path: "/api/runs/:id/wake",
    effect: "write",
    input: z.object({ id: z.string().min(1).max(64) }),
    async run(ctx, input) {
      try {
        const res = await ctx.rt.store.wakeRun(input.id, who(ctx));
        if (!res) throw notFound(ctx.locale, "run", input.id);
      } catch (err) {
        if (err instanceof NotSleeping) throw OpError.translated(409, "not_sleeping", ctx.locale, "error.run_not_sleeping", { id: input.id, status: err.status });
        throw err;
      }
      ctx.rt.bus.emit("run:changed", { runId: input.id, status: "queued", why: "woken" });
      if (ctx.rt.dispatcher) ctx.rt.dispatcher.wake();
      else ctx.rt.scheduler.enqueue({ reason: "wake" });
      console.log(`[wake] ${input.id}: geweckt von ${who(ctx)}`);
      return { run: await ctx.rt.store.getRun(input.id), woken: true };
    },
  }),
  op({
    name: "runs.extend",
    description:
      "Put a sleeping run's wake-up later (status waiting): it wakes at `until` at the latest, or `by` later than its current deadline (a span like 90m, 2h, 1d). A timer then wakes at that time, a watcher keeps checking until then, a wait for a signal waits until then. The new time lies after the current one and at most the agent's policy.max_wait (default 7d) from now; who extended it goes into the run's log (wait.extended). runs.wake wakes it now instead.",
    method: "POST",
    path: "/api/runs/:id/extend",
    effect: "write",
    input: z.object({
      id: z.string().min(1).max(64),
      until: z.string().max(40).refine(isoTime, "issue.datetime").optional(),
      by: z.string().trim().min(1).max(20).optional(),
    }),
    async run(ctx, input) {
      if ((input.until === undefined) === (input.by === undefined)) throw OpError.translated(400, "invalid_input", ctx.locale, "error.extend_either");
      const run = await ctx.rt.store.getRun(input.id);
      if (!run) throw notFound(ctx.locale, "run", input.id);
      const [open] = (await ctx.rt.store.waitsOf(input.id)).filter((w) => w.state === "open");
      if (run.status !== "waiting" || !open) throw OpError.translated(409, "not_sleeping", ctx.locale, "error.run_not_sleeping", { id: input.id, status: run.status });
      let until: number;
      if (input.by !== undefined) {
        const span = parseSpan(input.by);
        if (span === null || span < 60_000) throw OpError.translated(400, "invalid_input", ctx.locale, "error.extend_span", { by: input.by });
        until = Date.parse(open.deadline) + span;
      } else until = Date.parse(input.until ?? "");
      // Later than now and than its current time, at most the agent's longest wait from now
      const record = run.agent ? await ctx.rt.agentRegistry.getAgent(run.agent) : null;
      const maxWait = record?.spec.policy?.max_wait ? durationMs(record.spec.policy.max_wait) : MAX_WAIT_MS;
      if (!(until > Date.now() + 60_000) || !(until > Date.parse(open.deadline))) throw OpError.translated(400, "invalid_input", ctx.locale, "error.extend_not_later", { deadline: open.deadline });
      if (until > Date.now() + maxWait) throw OpError.translated(400, "invalid_input", ctx.locale, "error.extend_too_long", { hours: Math.round(maxWait / 3_600_000) });
      try {
        const res = await ctx.rt.store.extendWait(input.id, new Date(until).toISOString(), who(ctx), { waitId: open.id, deadline: open.deadline });
        if (!res) throw notFound(ctx.locale, "run", input.id);
        console.log(`[extend] ${input.id}: schläft bis ${res.until} (${who(ctx)})`);
        return { run: await ctx.rt.store.getRun(input.id), from: res.from, until: res.until };
      } catch (err) {
        if (err instanceof NotSleeping) throw OpError.translated(409, "not_sleeping", ctx.locale, "error.run_not_sleeping", { id: input.id, status: err.status });
        if (err instanceof WaitChanged) throw OpError.translated(409, "wait_changed", ctx.locale, "error.wait_changed", { id: input.id });
        throw err;
      }
    },
  }),
  op({
    name: "runs.signal",
    description:
      "Send a signal from outside to an agent's runs: every run of the agent that sleeps on this key (wait.event) wakes with the reason signal and the data, which the model reads in a data block. When no run sleeps on the key yet, the signal is kept for 24 hours and a run that goes to sleep on it later wakes at once; a key keeps at most 100 such signals (429 too_many_signals beyond). With id, sending the same signal twice within those 24 hours counts once.",
    method: "POST",
    path: "/api/runs/signal",
    effect: "write",
    input: z.object({
      agent: z.string().min(1).max(64),
      key: z.string().regex(/^[\x21-\x7e]{1,200}$/, "1 to 200 printable characters without spaces"),
      data: z.string().max(2_000).optional(),
      id: z.string().regex(/^[\x21-\x7e]{1,200}$/).optional(),
    }),
    async run(ctx, input) {
      const agent = await ctx.rt.agentRegistry.getAgent(input.agent);
      if (!agent || agent.archived_at) throw notFound(ctx.locale, "agent", input.agent);
      const res = await ctx.rt.store.signal({ agents: [input.agent], key: input.key, ...(input.data !== undefined ? { data: input.data } : {}), ...(input.id ? { id: input.id } : {}), by: who(ctx) });
      // A key that keeps its most signals already keeps no more
      if (res.full.length > 0) throw OpError.translated(429, "too_many_signals", ctx.locale, "error.signals_full", { name: input.agent, key: input.key, max: MAX_KEPT_SIGNALS });
      for (const runId of res.woke) ctx.rt.bus.emit("run:changed", { runId, status: "queued", why: "woken" });
      if (res.woke.length > 0) {
        if (ctx.rt.dispatcher) ctx.rt.dispatcher.wake();
        else ctx.rt.scheduler.enqueue({ reason: "signal" });
      }
      console.log(`[signal] ${input.agent}:${input.key}: ${res.duplicate ? "schon da" : res.woke.length > 0 ? `${res.woke.length} Lauf/Läufe geweckt` : "aufbewahrt"} (${who(ctx)})`);
      return { woke: res.woke, kept: res.kept.length > 0, duplicate: res.duplicate };
    },
  }),
  op({
    name: "runs.approve",
    description:
      "Approve the step a run waits for: a tool call that needs a human's approval (the agent's policy.approval). The decision goes into the run's log, the run back into the queue, and a worker goes on: the call runs. Only a run waiting for an approval (status waiting_approval, current.step approval) can be approved; call_id makes sure it still waits for that call. note is for the log; input (at most 4,000 characters) is for the run's model: it reads it after the call's result, in a data block that names who decided and when. A fast path has no model: there the input is only recorded, and the answer says input: recorded_only (else for_model).",
    method: "POST",
    path: "/api/runs/:id/approve",
    effect: "write",
    input: decisionInput,
    run: decideOn("approved"),
  }),
  op({
    name: "runs.deny",
    description:
      "Deny the step a run waits for: the tool call does not run. The decision goes into the run's log and the run back into the queue; on the agent rail the model learns that a human said no and goes on, a fast path ends without the step. input (at most 4,000 characters) is the reason the model reads, in a data block that names who decided and when; without input the note is the reason. A fast path only records the input (input: recorded_only). Only a run waiting for an approval can be denied.",
    method: "POST",
    path: "/api/runs/:id/deny",
    effect: "write",
    input: decisionInput,
    run: decideOn("denied"),
  }),
  op({
    name: "runs.answer",
    description:
      "Answer the question a run waits on: its agent asked a human with the tool human.ask, and the run waits in status waiting_approval with current.step question (the question and its choices are in runs.get, the row of the event question.asked). With choices, choice is one of them and answer an optional remark; without choices, answer is the text. The answer goes into the run's log (question.answered), the run back into the queue, and its model reads the answer as the call's result, in a data block that names who answered and how. The first answer counts: a second, or one after the deadline or a cancel, is refused (409 not_waiting). call_id makes sure it still waits on that question.",
    method: "POST",
    path: "/api/runs/:id/answer",
    effect: "write",
    input: z.object({
      id: z.string().min(1).max(64),
      /** The answer's text; with choices a remark beside the choice */
      answer: z.string().max(ANSWER_MAX).optional(),
      /** With choices: the one chosen, as the question names it */
      choice: z.string().max(CHOICE_MAX).optional(),
      /** The question's call, to be sure it is still the one that waits */
      call_id: z.string().min(1).max(128).optional(),
    }),
    run: answerOn,
  }),
  op({
    name: "runs.get",
    description:
      "Get one run as it is now (status, current step, model and effort, tokens, cost) with its latest activity: one row per model turn (with its number, turn), tool call (with arguments, result and the class of its tool, delivery: none for one that changes nothing, idempotent or at_most_once), escalation and error, of its newest 200 such events, in the order of the run's events (seq); a sandbox command's output pieces take at most 50 of them (all are in runs.events). Every row names its thread (thread_id: main for the run's own conversation, t1, t2, … for a thread it delegated to with agent.delegate). A row of a call the policy refused carries policy: true, one a human denied denied: true. threads lists the run's threads in the order they began: id, the agent.delegate call (call_id), title, the agent whose role it borrows (agent; null and mode inline for a role the call wrote), status (running, succeeded, failed, escalated, cancelled), model turns, tokens, cost in US dollars (null once a turn's cost was unknown), started_at and ended_at; the run's own figures include them. A human's decision carries input, what it gave the run's model; a question the run asked (human.ask, type question.asked) its question, choices and deadline as args, its answer (question.answered) the answer as input and the choice made as choice. A row Ergando wrote itself (a turn, an approval, a wait and its wake, a tool's result, a schedule, a thread) carries line, its code and parameters, and its detail in the language of the request (Accept-Language: de or en); free text (the model's answer, a command's output, most errors) keeps the words it was written with. The run's detail, how it ended (cancelled and by whom, skipped, given up, escalated), comes the same way with detail_line beside it; runs.export keeps the German words. last_seq is the number to follow on from with runs.events; more_before says that older rows exist.",
    method: "GET",
    path: "/api/runs/:id",
    effect: "read",
    input: z.object({ id: z.string().min(1).max(64) }),
    async run(ctx, input) {
      // The run first, then its rows: whatever came in between is in the rows, and last_seq covers both
      const run = await ctx.rt.store.getRun(input.id);
      if (!run) throw notFound(ctx.locale, "run", input.id);
      const events = await ctx.rt.store.lastActivity(input.id, LATEST_ROWS + 1, { maxOutput: 50 });
      const shown = events.slice(-LATEST_ROWS);
      // Locked work reaches the assistant's model as a marker
      const locks = await assistantLocks(ctx);
      const lock = locks?.of(run.agent, run.trigger);
      return {
        // Its end in the caller's language, the German words in the log and the export
        run: localRun(ctx.locale, maskRun(locks, run)),
        // Delegation within the run: its threads with their figures
        threads: maskThreads(lock, await ctx.rt.store.threadsOf(input.id)),
        events: maskRows(lock, localRows(ctx.locale, shown.flatMap((e) => e.rows))),
        last_seq: Math.max(run.seq, shown[shown.length - 1]?.seq ?? 0),
        ...(events.length > LATEST_ROWS ? { more_before: true } : {}),
      };
    },
  }),
  op({
    name: "runs.events",
    description:
      "Follow a run without holding a stream open: the activity rows of its events numbered above `after`, oldest first, reading at most `limit` events (events such as model requests show no row but count). Call again with after=last_seq while more is true or the run has not ended (status). With thread (main, or t1, t2, … as runs.get lists them) only the events of that thread, numbered as in the whole run. The rows say their detail in the language of the request, as runs.get does. The REST stream of the same rows is GET /api/runs/:id/stream with Last-Event-ID (and ?thread=).",
    method: "GET",
    path: "/api/runs/:id/events",
    effect: "read",
    input: z.object({
      id: z.string().min(1).max(64),
      after: z.coerce.number().int().min(0).max(1e12).default(0),
      limit: z.coerce.number().int().min(1).max(500).default(200),
      thread: ThreadId.optional(),
    }),
    async run(ctx, input) {
      const run = await ctx.rt.store.getRun(input.id);
      if (!run) throw notFound(ctx.locale, "run", input.id);
      // One more than asked tells whether more follow
      const events = await ctx.rt.store.activityAfter(input.id, input.after, input.limit + 1, input.thread ? { thread: input.thread } : {});
      const page = events.slice(0, input.limit);
      const more = events.length > input.limit;
      const lock = (await assistantLocks(ctx))?.of(run.agent, run.trigger);
      return {
        run_id: run.run_id,
        status: run.status,
        rev: run.rev,
        events: maskRows(lock, localRows(ctx.locale, page.flatMap((e) => e.rows))),
        last_seq: lastSeq(page, input.after, more, run.seq),
        more,
      };
    },
  }),
  op({
    name: "runs.export",
    description:
      "Export a run's whole log as JSON to trace what happened: the run (status, tokens, cost, agent version), then its events in order: the snapshot it began with (prompt, tools, policy), every model turn with usage and cost, every tool call with its arguments, result and class (delivery), refusals by the policy, approvals (with the input a human gave the model), questions to humans and their answers, waits, messages and the end. Every event names its thread (thread_id); a thread the run delegated to begins with thread.started (its role, tools, policy and request) and ends with thread.ended (its answer and figures), and with thread (main, or t1, t2, …) the export holds only that thread's events. Content from outside stands in data blocks, cut to 300 characters; secrets are blacked out: texts under names that mean a secret (also inside JSON text) and credentials in text (authorization and cookie headers, passwords in addresses, secret query values, known token forms). A page holds up to `limit` events and at most 2 MB; go on with after=last_seq while more is true.",
    method: "GET",
    path: "/api/runs/:id/export",
    effect: "read",
    input: z.object({
      id: z.string().min(1).max(64),
      after: z.coerce.number().int().min(0).max(1e12).default(0),
      limit: z.coerce.number().int().min(1).max(500).default(100),
      thread: ThreadId.optional(),
    }),
    async run(ctx, input) {
      const run = await ctx.rt.store.getRun(input.id);
      if (!run) throw notFound(ctx.locale, "run", input.id);
      const page = await exportPage(ctx.rt.store, input.id, input.after, input.limit, input.thread);
      // Locked work reaches the assistant's model as a marker: the events keep what happened, not their data
      const locks = await assistantLocks(ctx);
      const lock = locks?.of(run.agent, run.trigger);
      return {
        format: "ergando.run-export/1",
        // Blacked out as the events are: its detail is the last error's text
        run: redact(maskRun(locks, run)),
        agent: { name: run.agent, version: run.agent_version },
        events: lock ? page.events.map((e) => ({ ...e, data: { withheld: withheld(lock) } })) : page.events,
        last_seq: lastSeq(page.events, input.after, page.more, run.seq),
        more: page.more,
      };
    },
  }),
  op({
    name: "runs.artifacts",
    description:
      "The artifacts of a run: the files it left in its sandbox's output folder, kept when it ended. Without path: the list with size, SHA-256, content type, a download address (GET with the same bearer, the file as it is) and the MCP resource URI. With path: that file, at most 10 MB here (text as UTF-8, anything else as Base64).",
    method: "GET",
    path: "/api/runs/:id/artifacts",
    effect: "read",
    input: z.object({ id: z.string().min(1).max(64), path: z.string().min(1).max(1024).optional() }),
    async run(ctx, input) {
      const run = await ctx.rt.store.getRun(input.id);
      if (!run) throw notFound(ctx.locale, "run", input.id);
      // A locked run's files, even their names, do not reach the assistant's model
      const lock = (await assistantLocks(ctx))?.of(run.agent, run.trigger);
      if (lock) return input.path === undefined ? { run_id: input.id, artifacts: [], withheld: withheld(lock) } : { run_id: input.id, withheld: withheld(lock) };
      const store = ctx.rt.artifacts;
      if (input.path === undefined) {
        const files = store ? await store.list(input.id) : [];
        return { run_id: input.id, artifacts: files.map((f) => ({ ...f, download: artifactUrl(input.id, f.path), resource: artifactUri(input.id, f.path) })) };
      }
      const info = store ? await store.info(input.id, input.path) : null;
      if (!store || !info) throw notFound(ctx.locale, "file", input.path);
      const url = artifactUrl(input.id, input.path);
      if (info.size > ARTIFACT_READ_MAX) throw OpError.translated(413, "too_large", ctx.locale, "error.artifact_too_large", { size: info.size, max: ARTIFACT_READ_MAX, url });
      const file = await store.read(input.id, input.path);
      if (!file) throw notFound(ctx.locale, "file", input.path);
      return { ...file.info, download: url, resource: artifactUri(input.id, input.path), ...fileContent(file.content) };
    },
  }),
  op({
    name: "escalations.list",
    description:
      "List the escalations waiting for a human (all=true includes resolved ones), newest first. Each names its run (run_id, agent, run_no; not for escalations from early versions) and, once resolved, who resolved it, when and their note.",
    method: "GET",
    path: "/api/escalations",
    effect: "read",
    input: z.object({ all: Flag.optional() }),
    async run(ctx, input) {
      const [all, locks, reach] = await Promise.all([ctx.rt.store.listEscalations(input.all !== true), assistantLocks(ctx), agentsInReach(ctx)]);
      // Those of the agents a token limited to groups reaches
      const escalations = reach ? all.filter((e) => reach.includes(e.agent ?? "")) : all;
      // Locked work reaches the assistant's model as a marker
      return { escalations: escalations.map((e) => maskEscalation(locks, e)) };
    },
  }),
  op({
    name: "escalations.resolve",
    description:
      "Resolve an escalation, with a note on what a human did about it: who and when go with it, and the resolution into the log of its run (escalation.resolved). One resolved before stays as it was (already: true).",
    method: "POST",
    path: "/api/escalations/:id/resolve",
    effect: "write",
    input: z.object({ id: z.coerce.number().int().min(1), note: z.string().trim().max(2_000).optional() }),
    async run(ctx, input) {
      const res = await ctx.rt.store.resolveEscalation(input.id, who(ctx), input.note || undefined);
      if (!res) throw notFound(ctx.locale, "escalation", input.id);
      if (!res.already) {
        // The run's own status: an escalation is listed before its run has ended, and a run can end cancelled
        const run = res.escalation.run_id ? await ctx.rt.store.getRun(res.escalation.run_id) : null;
        if (run) ctx.rt.bus.emit("run:changed", { runId: run.run_id, status: run.status, why: "escalation_resolved" });
        console.log(`[escalation] Nr. ${input.id} aufgelöst (${who(ctx)})`);
      }
      return { ok: true, id: input.id, escalation: res.escalation, already: res.already };
    },
  }),
  op({
    name: "system.metrics",
    description:
      "The figures of the overview in one call, by the calendar of the time zone `tz` (an IANA name, default UTC): today's runs, the runs per hour of the last `hours` hours (default 8, the current one last), this ISO week's runs, the runs per day of a month (`month`, YYYY-MM in the years 1970 to 2999, default the current one) — each as runs.summary gives them (per status and outcome, cost, duration, tokens; the hours and days as buckets: ended plainly, escalated, skipped, failed, cancelled, still open) — the runs the schedules (cron sources) will start from now to the end of that month, per day (`month.planned`; counted as agents.month counts them: one run per occurrence for each switched-on agent, by its first switched-on trigger whose match accepts the occurrence's item, and of a schedule faster than the poll interval one occurrence per interval; at most 2000 occurrences of a schedule are counted, and the call steps through the calendar at most 50000 times, `month.planned_capped` is true when a count stopped at either), apart from them what the agents' self-made schedules (schedules.list) will deliver from now to the end of that month, per day (`month.planned_self`, counted as agents.month counts planned_self; `month.planned_self_capped`), the daily budget of every agent that has one (runs and tokens used today, the day going by UTC as the budget does, against its limits, and `tokens_reserved` while turns waiting in a batch hold tokens until their answer is booked, which count against the limit too), the runs per agent in each of the last twelve ISO weeks (`weeks`), and per agent over the last `days` (default 7, at most 90) runs started, tokens in and out, tokens read from and written to the provider's cache, the cache hit rate (tokens read from the cache out of all input tokens, over runs that report the cache; null without such runs), the cost in US dollars and the model turns answered through a batch with what their batch price saved against the price table (`batch_turns`, `batch_saved_usd`; runs without hurry), with the cache and the batches summed over all agents (`cache`, `batch`); `assistant` is what the assistant of the web UI used over the same days (in no agent's budget): answers and filters, model turns, tool calls, tokens and cost_usd, with cost_unknown counting the answers and filters whose cost is not known, and apart from that under `dryrun` the dry runs it ran: runs, model turns, tokens, cost_usd and cost_unknown (the answers whose dry runs' cost is not known).",
    method: "GET",
    path: "/api/metrics",
    effect: "read",
    input: z.object({
      days: z.coerce.number().int().min(1).max(90).default(7),
      tz: z.string().max(64).refine(knownZone, "issue.time_zone").optional(),
      hours: z.coerce.number().int().min(1).max(48).default(8),
      month: CalendarMonth.optional(),
    }),
    async run(ctx, input) {
      const since = new Date(Date.now() - input.days * 86_400_000).toISOString();
      const tz = input.tz ?? "UTC";
      const now = Date.now();
      const iso = (n: number): string => new Date(n).toISOString();
      const month = input.month ?? zonedMonth(now, tz);
      const range = zonedMonthRange(month, tz);
      const store = ctx.rt.store;
      try {
        // Twelve ISO weeks, the current one last: runs per agent and week (the list of agents); the
        // oldest begins at its local Monday midnight, across a change of daylight saving time too
        const twelve = zonedWeeks(now, tz, 12);
        const weekKeys = twelve.map((w) => w.key);
        // A token limited to groups counts the agents of its groups
        const reach = await agentsInReach(ctx);
        const of = reach ? { agents: reach } : {};
        const mine = <T extends { agent: string }>(rows: T[]): T[] => (reach ? rows.filter((r) => reach.includes(r.agent)) : rows);
        const [agents, today, hours, week, days, perWeek] = await Promise.all([
          store.agentMetrics(since).then(mine),
          store.summarizeRuns({ ...of, since: iso(startOfZonedDay(now, tz)) }, { tz }),
          store.summarizeRuns({ ...of, since: iso(startOfZonedHour(now, tz, input.hours - 1)) }, { tz, by: "hour" }),
          store.summarizeRuns({ ...of, since: iso(startOfZonedWeek(now, tz)) }, { tz }),
          store.summarizeRuns({ ...of, since: iso(range.from), until: iso(range.to) }, { tz, by: "day" }),
          store.agentWeeks(iso(twelve[0]!.start), tz).then(mine),
        ]);
        const weeksOf = new Map<string, number[]>();
        for (const row of perWeek) {
          const at = weekKeys.indexOf(row.week);
          if (at < 0) continue;
          const list = weeksOf.get(row.agent) ?? new Array<number>(12).fill(0);
          list[at] = (list[at] ?? 0) + row.runs;
          weeksOf.set(row.agent, list);
        }
        // The daily budget of each agent that has one: what the dispatcher counts against it
        const budgets = [];
        for (const r of inReach(ctx, await ctx.rt.agentRegistry.listAgents())) {
          const b = r.spec.budget;
          if (b?.max_runs_per_day === undefined && b?.max_tokens_per_day === undefined) continue;
          const used = await usageToday(store, r.name);
          budgets.push({
            agent: r.name,
            runs_today: used.runs,
            tokens_today: used.tokens,
            // What turns waiting in batches reserved, while they do: it counts against the budget like booked tokens
            ...(used.reserved > 0 ? { tokens_reserved: used.reserved } : {}),
            ...(b.max_runs_per_day !== undefined ? { max_runs_per_day: b.max_runs_per_day } : {}),
            ...(b.max_tokens_per_day !== undefined ? { max_tokens_per_day: b.max_tokens_per_day } : {}),
          });
        }
        const read = agents.reduce((sum, a) => sum + a.cache_read, 0);
        const cacheInput = agents.reduce((sum, a) => sum + (a.cache_input ?? 0), 0);
        // What batches answered and saved, over all agents
        const batch = { turns: agents.reduce((sum, a) => sum + (a.batch_turns ?? 0), 0), saved_usd: agents.reduce((sum, a) => sum + (a.batch_saved_usd ?? 0), 0) };
        // The occurrences in slices, within one budget of steps for the call
        const steps = new StepBudget();
        const planned = await plannedRuns(ctx, Math.max(now, range.from), range.to, tz, steps);
        // Self-scheduled runs: what the agents' own schedules will deliver from now to the month's end, apart
        const selfMade = (await selfPlanned(ctx, Math.max(now, range.from), range.to, PLANNED_MAX, undefined, steps)).filter((p) => !reach || reach.includes(p.schedule.agent));
        return {
          since,
          days: input.days,
          tz,
          agents,
          cache: { read, input: cacheInput, hit_rate: cacheInput > 0 ? read / cacheInput : null },
          batch,
          today,
          hours: hours.buckets ?? [],
          week,
          // What the schedules will start from now to the month's end, per day (only ahead of now), and whether a
          // schedule's count stopped at its cap
          month: { month, from: iso(range.from), to: iso(range.to), days: days.buckets ?? [], planned: planned.days, planned_capped: planned.capped, planned_self: perDay(selfMade.flatMap((p) => p.at.map((at) => ({ at, weight: 1 }))), tz), planned_self_capped: selfMade.some((p) => p.capped) },
          budgets,
          // Runs per agent in each of the last twelve ISO weeks, oldest first (agents without runs left out)
          weeks: { keys: weekKeys, agents: [...weeksOf].map(([agent, runs]) => ({ agent, runs })) },
          // The assistant of the web UI over the same `days`: its own costs, in no agent's budget;
          // the whole tenant's, so not for a token limited to groups
          assistant: ctx.rt.assistant && !reach ? await ctx.rt.assistant.totals(new Date(since)) : null,
        };
      } catch (err) {
        // A zone the runtime knows but the database does not (an old alias): the caller's mistake, as in runs.summary
        if (err instanceof Error && /time ?zone/i.test(err.message)) throw OpError.translated(400, "invalid_input", ctx.locale, "error.invalid_input", undefined, { issues: [{ path: "tz", message: t(ctx.locale, "issue.time_zone") }] });
        throw err;
      }
    },
  }),
  // The process as a graph, beside the figures of the overview
  ...graphOps,
  op({
    name: "system.stats",
    description:
      "Counts of processed items, events, open escalations and runs, plus the scheduler state. A token limited to groups gets the counts of the agents of its groups; events and webhookQueue are null for it.",
    method: "GET",
    path: "/api/stats",
    effect: "read",
    input: z.object({}),
    run: async (ctx) => ({
      mode: ctx.rt.config.mode,
      model: ctx.rt.config.llm.model,
      stats: await ctx.rt.store.stats((await agentsInReach(ctx)) ?? undefined),
      scheduler: await schedulerInReach(ctx, ctx.rt.scheduler.status()),
      streamSubscribers: ctx.rt.bus.subscriberCount,
    }),
  }),
];

// ---------- API tokens ----------

/**
 * Managing tokens is for the start token alone, a token with full rights included: a client token that
 * leaked or was talked into it could otherwise make itself a spare that outlives its revocation, or cut off the others.
 */
function startTokenOnly(ctx: OpContext): void {
  requireStartToken(ctx, "error.forbidden_token");
}

function tokenStore(ctx: OpContext) {
  if (!ctx.rt.tokens) throw OpError.translated(503, "unavailable", ctx.locale, "error.unavailable", { reason: "no token store" });
  return ctx.rt.tokens;
}

const tokens: Operation[] = [
  op({
    name: "tokens.list",
    description:
      "List the API tokens per client and the clients connected with OAuth (kind oauth: the client's host, checked or not, and until when its access lasts unless renewed): name, prefix, scope (rights: standard, or full, which may also do what only the start token may, except managing tokens and rekey), created, last used and through which door (rest, mcp or ui), revoked. Never the token itself.",
    method: "GET",
    path: "/api/tokens",
    effect: "read",
    input: z.object({}),
    run: async (ctx) => ({ tokens: await tokenStore(ctx).list() }),
  }),
  op({
    name: "tokens.create",
    description:
      "Create an API token for one client (Claude Code, n8n, another agent). The token appears only in this answer. rights: standard (the default: read everything, change agents, triggers, runs, skill bundles and memory) or full (also what only the start token may otherwise: model providers, webhooks, the vault, sources and providers with references, a sandbox's network and vaults, external MCP servers and their tools with a login, skills libraries; never managing tokens or rekey). Give full rights only to a client you trust like the start token. groups: the groups of the tenant it is limited to (at most 20); such a token sees and changes only the agents, sources, external MCP servers, vaults and memory stores of those groups and the runs of their agents, what it makes goes into its first group (or the one it names), and operations on what belongs to the whole tenant (providers, webhooks, libraries, tokens, groups) stay closed to it (403 group_scope). A token keeps its rights and groups: to change them, create a new token and revoke the old one. Only the start token (API_TOKEN) may do this, not a token with full rights either.",
    method: "POST",
    path: "/api/tokens",
    effect: "write",
    input: z.object({
      name: z.string().trim().min(1).max(64),
      rights: z.enum(RIGHTS).optional(),
      // The groups it is limited to; without, every group of the tenant
      groups: z.array(Name).min(1).max(MAX_TOKEN_GROUPS).optional(),
    }),
    async run(ctx, input) {
      startTokenOnly(ctx);
      const groups = input.groups ? [...new Set(input.groups)].sort() : undefined;
      for (const g of groups ?? []) await groupToMoveTo(ctx, g);
      const { token, row } = await tokenStore(ctx).create(input.name, { rights: input.rights ?? "standard", ...(groups ? { groups } : {}) });
      const full = row.scope.rights === "full";
      // The audit: who made which token with which rights, never its value
      console.log(`[tokens] Token „${row.name}“ angelegt${full ? " mit vollen Rechten" : ""} (${who(ctx)})`);
      return { token, ...row, hint: t(ctx.locale, full ? "hint.token_once_full" : "hint.token_once") };
    },
  }),
  op({
    name: "tokens.revoke",
    description:
      "Revoke one API token or one client connected with OAuth (its access and refresh tokens); its client loses access at once, an open live stream included. Two calls: preview with confirm_token, then confirm. Only the start token (API_TOKEN) may do this, not a token with full rights either.",
    method: "DELETE",
    path: "/api/tokens/:id",
    effect: "delete",
    input: z.object({ id: z.string().min(1).max(64), confirm_token: ConfirmToken }),
    async run(ctx, input) {
      startTokenOnly(ctx);
      const row = await tokenStore(ctx).get(input.id);
      if (!row || row.revoked_at) throw notFound(ctx.locale, "token", input.id);
      const step = await confirmStep(ctx, "tokens.revoke", input.id, row.created_at, input.confirm_token, {
        token: row.name,
        prefix: row.prefix,
        effect: "the client using this token loses access at once",
      });
      if (step) return step;
      await tokenStore(ctx).revoke(input.id);
      console.log(`[tokens] ${row.kind === "oauth" ? "Zugang" : "Token"} „${row.name}“${row.scope.rights === "full" ? " mit vollen Rechten" : ""} widerrufen (${who(ctx)})`);
      return { done: true, id: input.id };
    },
  }),
];

/** Every operation, in the order of the documentation. */
// ---------- Outgoing webhooks ----------

/** Subscriptions make the server post to an address: created, tested and deleted with the start token (or a full token) only */
function startTokenForWebhooks(ctx: OpContext): void {
  requireAdminister(ctx, "error.forbidden_webhook");
}

function webhookSender(ctx: OpContext) {
  if (!ctx.rt.webhooks) throw OpError.translated(503, "unavailable", ctx.locale, "error.unavailable", { reason: "no webhook sender" });
  return ctx.rt.webhooks;
}

/** An address that may receive webhooks, checked as it is now; an issue otherwise */
async function checkWebhookUrl(ctx: OpContext, url: string): Promise<void> {
  const allowLocal = ctx.rt.config.webhookAllowLocal;
  const problem = webhookUrlProblem(url, allowLocal) ?? (await webhookAddresses(url, allowLocal))?.problem;
  if (problem) throw invalid(ctx.locale, [keyed(["url"], "invalid", `issue.webhook_${problem.code}`, { host: hostOf(url) })]);
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url.slice(0, 80);
  }
}

const webhookOps: Operation[] = [
  op({
    name: "webhooks.list",
    description: "List the outgoing webhooks: address, events, agents, description, the first characters of the signing secret (never the secret itself) and the newest delivery with its state and the last HTTP status.",
    method: "GET",
    path: "/api/webhooks",
    effect: "read",
    input: z.object({}),
    run: async (ctx) => ({ webhooks: await ctx.rt.store.listWebhooks() }),
  }),
  op({
    name: "webhooks.create",
    description:
      "Subscribe an address to changes of runs: run.finished (any end), run.failed, run.escalated, run.waiting_approval, optionally of some agents only. Each post is a JSON body {id, event, created_at, run} signed with HMAC-SHA256 in the header X-Ergando-Signature: t=<unix seconds>,v1=<hex HMAC of \"<t>.<body>\" with the secret>; X-Ergando-Delivery carries the delivery id, the same in every try, so doubles can be told apart. A try that fails comes again, waiting longer each time, for up to 24 hours. Only https to public addresses. The signing secret appears only in this answer. Only the start token (API_TOKEN) or a token with full rights may do this.",
    method: "POST",
    path: "/api/webhooks",
    effect: "write",
    input: z.object({
      url: z.string().trim().min(1).max(2_000),
      events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(WEBHOOK_EVENTS.length),
      agents: z.array(Name).max(50).optional(),
      description: z.string().trim().max(200).optional(),
    }),
    async run(ctx, input) {
      startTokenForWebhooks(ctx);
      const box = ctx.rt.secretBox;
      if (!box) throw OpError.translated(503, "unavailable", ctx.locale, "error.unavailable", { reason: "ERGANDO_MASTER_KEY" });
      await checkWebhookUrl(ctx, input.url);
      const id = uuidv7();
      const secret = `whsec_${randomBytes(32).toString("base64url")}`;
      const webhook = await ctx.rt.store.createWebhook({
        id,
        url: input.url,
        events: [...new Set(input.events)],
        agents: [...new Set(input.agents ?? [])],
        description: input.description ?? "",
        secret: box.seal(secret, secretBinding(id)),
        secret_prefix: secret.slice(0, 12),
      });
      return { webhook, secret, hint: t(ctx.locale, "hint.webhook_secret_once") };
    },
  }),
  op({
    name: "webhooks.update",
    description: "Change an outgoing webhook's address, events, agents or description (what is left out stays); its signing secret stays. Only the start token (API_TOKEN) or a token with full rights may do this.",
    method: "PUT",
    path: "/api/webhooks/:id",
    effect: "write",
    input: z.object({
      id: z.string().min(1).max(64),
      url: z.string().trim().min(1).max(2_000).optional(),
      events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(WEBHOOK_EVENTS.length).optional(),
      agents: z.array(Name).max(50).optional(),
      description: z.string().trim().max(200).optional(),
    }),
    async run(ctx, input) {
      startTokenForWebhooks(ctx);
      if (!(await ctx.rt.store.getWebhook(input.id))) throw notFound(ctx.locale, "webhook", input.id);
      if (input.url !== undefined) await checkWebhookUrl(ctx, input.url);
      const webhook = await ctx.rt.store.updateWebhook(input.id, {
        ...(input.url !== undefined ? { url: input.url } : {}),
        ...(input.events ? { events: [...new Set(input.events)] } : {}),
        ...(input.agents ? { agents: [...new Set(input.agents)] } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
      });
      if (!webhook) throw notFound(ctx.locale, "webhook", input.id);
      return { webhook };
    },
  }),
  op({
    name: "webhooks.delete",
    description: "Delete an outgoing webhook; its deliveries still waiting are cancelled. Two calls: preview with confirm_token, then confirm. Only the start token (API_TOKEN) or a token with full rights may do this.",
    method: "DELETE",
    path: "/api/webhooks/:id",
    effect: "delete",
    input: z.object({ id: z.string().min(1).max(64), confirm_token: ConfirmToken }),
    async run(ctx, input) {
      startTokenForWebhooks(ctx);
      const hook = await ctx.rt.store.getWebhook(input.id);
      if (!hook) throw notFound(ctx.locale, "webhook", input.id);
      const step = await confirmStep(ctx, "webhooks.delete", input.id, hook.created_at, input.confirm_token, { url: hook.url, events: hook.events, effect: "no more deliveries go to this address" });
      if (step) return step;
      await ctx.rt.store.deleteWebhook(input.id);
      return { done: true, id: input.id };
    },
  }),
  op({
    name: "webhooks.test",
    description: "Send a ping to an outgoing webhook now, signed like every delivery, one try; answers the HTTP status and the time it took. Only the start token (API_TOKEN) or a token with full rights may do this.",
    method: "POST",
    path: "/api/webhooks/:id/test",
    effect: "write",
    input: z.object({ id: z.string().min(1).max(64) }),
    async run(ctx, input) {
      startTokenForWebhooks(ctx);
      const hook = await ctx.rt.store.getWebhook(input.id);
      if (!hook) throw notFound(ctx.locale, "webhook", input.id);
      const { delivery, attempt } = await webhookSender(ctx).test(hook);
      const ok = attempt.status !== null && attempt.status >= 200 && attempt.status < 300;
      return { ok, status: attempt.status, ms: attempt.ms, ...(attempt.error ? { error: attempt.error } : {}), delivery };
    },
  }),
  op({
    name: "webhooks.deliveries",
    description: "List deliveries of outgoing webhooks, newest first, of one webhook or all, optionally by state (pending, delivered, failed, cancelled): event, run, tries with HTTP status, error and time. Pages through next_cursor.",
    method: "GET",
    path: "/api/webhooks/deliveries",
    effect: "read",
    input: z.object({
      webhook: z.string().min(1).max(64).optional(),
      state: z.enum(["pending", "delivered", "failed", "cancelled"]).optional(),
      limit: Limit,
      cursor: z.string().max(64).optional(),
    }),
    async run(ctx, input) {
      const rows = await ctx.rt.store.listDeliveries({ ...(input.webhook ? { webhook: input.webhook } : {}), ...(input.state ? { state: input.state } : {}), limit: input.limit + 1, ...(input.cursor ? { before: input.cursor } : {}) });
      const deliveries = rows.slice(0, input.limit);
      const last = deliveries[deliveries.length - 1];
      return { deliveries, ...(rows.length > input.limit && last ? { next_cursor: last.id } : {}) };
    },
  }),
];

// ---------- Sandboxes ----------

/** The most sandboxes.files reads of one file */
const SANDBOX_READ_MAX = 512 * 1024;
/** The most runs.artifacts gives of one file in its answer; larger ones over the download address */
const ARTIFACT_READ_MAX = 10 * 1024 * 1024;
const SandboxId = z.string().min(1).max(100).refine(isSandboxId, "a sandbox id like agent-<name> or run-<run id>");

/** The sandbox provider, or 503 with the reason there is none */
function sandboxesOf(ctx: OpContext): SandboxProvider {
  const provider = ctx.rt.sandboxes;
  if (!provider) throw OpError.translated(503, "sandbox_unavailable", ctx.locale, "error.sandbox_unavailable", { reason: ctx.rt.sandboxReason ? say(ctx.locale, ctx.rt.sandboxReason) : "-" });
  return provider;
}

/** A sandbox call with its errors as answers: refused 400, missing 404, no Docker 503 */
async function inSandbox<T>(ctx: OpContext, fn: () => Promise<T>, missing?: () => OpError): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SandboxNotFound) throw missing ? missing() : OpError.translated(404, "not_found", ctx.locale, "error.sandbox_missing", { reason: err.message });
    if (err instanceof SandboxRefusal) throw OpError.translated(400, "sandbox_refused", ctx.locale, "error.sandbox_refused", { reason: err.message });
    if (err instanceof SandboxUnavailable) throw OpError.translated(503, "sandbox_unavailable", ctx.locale, "error.sandbox_unavailable", { reason: err.message });
    throw err;
  }
}

/** A sandbox that exists, or 404 */
async function sandboxOr404(ctx: OpContext, id: string) {
  const info = await inSandbox(ctx, () => sandboxesOf(ctx).status(id));
  // One of an agent out of the caller's reach is unknown
  if (!info || !(await reachesAgent(ctx, info.agent))) throw notFound(ctx.locale, "sandbox", id);
  return info;
}

/** Text when it is UTF-8 without NUL bytes, otherwise Base64 */
function fileContent(content: Buffer, truncated = false): { encoding: "utf8" | "base64"; content: string } {
  if (!content.includes(0)) {
    // Cut off at the limit: an incomplete last character (up to 3 bytes) is no sign of a binary file
    for (let drop = 0; drop <= (truncated ? 3 : 0) && drop < content.length; drop++) {
      try {
        return { encoding: "utf8", content: new TextDecoder("utf-8", { fatal: true }).decode(content.subarray(0, content.length - drop)) };
      } catch {
        // not UTF-8 (yet)
      }
    }
  }
  return { encoding: "base64", content: content.toString("base64") };
}

/** Each runner as sandboxes.list shows it: from the pool's last look, without waiting */
async function runnerStates(ctx: OpContext, pool: RunnerPool) {
  return Promise.all((await pool.states(false)).map((s) => runnerRow(ctx, s)));
}

/**
 * The sandboxes that cannot be reached where they were placed: their runner deleted or unreachable for long,
 * or an agent's sandbox on a runner its agent no longer allows; an agent's stays so until it is reset
 */
async function strandedOf(ctx: OpContext, pool: RunnerPool, filter: { agent?: string }) {
  const gone = await pool.stranded(filter);
  const out: Array<{ id: string; agent: string; scope: string; runner: string; why: string }> = gone.map((p) => ({ id: p.id, agent: p.agent, scope: p.scope, runner: p.runner, why: p.why }));
  const seen = new Set(out.map((x) => x.id));
  const states = new Map((await pool.states(false)).map((s) => [s.name, s]));
  const agents = new Map((await ctx.rt.agentRegistry.listAgents()).map((a) => [a.name, a.spec]));
  for (const p of await pool.store.placementsOf(filter.agent ? { agent: filter.agent } : {})) {
    if (p.scope !== "agent" || seen.has(p.id)) continue;
    const spec = agents.get(p.agent)?.sandbox;
    const s = states.get(p.runner);
    if (!spec || !s) continue;
    const misfit = placementMisfit(
      { name: s.name, attributes: s.attributes, arch: s.load?.arch ?? null },
      { ...(spec.runners ? { runners: spec.runners } : {}), ...(spec.requires ? { requires: spec.requires } : {}) },
    );
    if (misfit) out.push({ id: p.id, agent: p.agent, scope: p.scope, runner: p.runner, why: "not_allowed" });
  }
  return out;
}

const sandboxOps: Operation[] = [
  op({
    name: "sandboxes.list",
    description:
      "List the sandboxes: one container per agent and network (scope agent, kept between runs: agent-<name> without a network, agent-<name>--net with the public one, agent-<name>--egress with the network allowlist, whose egress_proxy says where it reaches the egress proxy) or per run (scope run), with state, image, limits, network, idle stop and what runs in them now (active). Also says whether sandboxes can run here (available: ready now; while the image is built health.image says building), how the Docker and the image are (health.egress: whether the network allowlist is enforced, cooperative in dev, or off, and why), and the caps an agent's settings are cut to. With runners every sandbox names its runner, runners has each runner's state as runners.list shows it, unanswered the runners whose list did not come (incomplete: true), and stranded the sandboxes whose runner is gone (why: deleted, unreachable for five minutes and more, or not_allowed: an agent's sandbox on a runner its agent no longer allows); their agent's runs escalate until sandboxes.reset. Waits at most 3 s for the sandbox provider: without its answer health says so (ready false), and a list that did not come is empty with incomplete: true.",
    method: "GET",
    path: "/api/sandboxes",
    effect: "read",
    input: z.object({ agent: Name.optional() }),
    async run(ctx, input) {
      const provider = ctx.rt.sandboxes;
      const caps = { max_cpus: ctx.rt.config.sandbox.maxCpus, max_memory_bytes: ctx.rt.config.sandbox.maxMemoryBytes };
      if (!provider) return { available: false, reason: ctx.rt.sandboxReason ? say(ctx.locale, ctx.rt.sandboxReason) : null, mode: ctx.rt.config.sandbox.mode, caps, sandboxes: [] };
      // At most 3 s for the provider: a runner or Docker that hangs held this answer, and the agent form that waited
      // for it never opened; without its answer the sandboxes are not ready, and the list says it is
      // incomplete
      // Several runners: every runner's sandboxes with their runner, and the runners whose list did not come
      const pool = ctx.rt.runners && provider === ctx.rt.runners ? ctx.rt.runners : null;
      const filter = input.agent ? { agent: input.agent } : {};
      const [health, listed] = await Promise.all([
        within(provider.health(), 3_000, (): SandboxHealth => ({ ready: false, docker: "unreachable", image: "missing", detail: t(ctx.locale, "sandbox.no_answer", { seconds: 3 }) })),
        within(
          inSandbox(ctx, async () => (pool ? pool.survey(filter) : { sandboxes: await provider.list(filter), missing: [] as string[] })).catch((err: unknown) => {
            if (err instanceof OpError && err.status === 503) return { sandboxes: [], missing: [] as string[] };
            throw err;
          }),
          3_000,
          () => null,
        ),
      ]);
      // Those of the agents a token limited to groups reaches
      const reach = await agentsInReach(ctx);
      const sandboxes = (listed?.sandboxes ?? []).filter((x) => !reach || reach.includes(x.agent));
      // The network allowlist as /health says it: the engine's state and whether the core's egress proxy
      // runs, its reasons in the caller's language
      const egress = egressOn(ctx.rt.egress, health.egress);
      const spoken = egress ? { ...health, egress: sayEgress(ctx.locale, egress) } : health;
      const incomplete = listed === null || listed.missing.length > 0;
      return {
        available: health.ready,
        mode: ctx.rt.config.sandbox.mode,
        provider: provider.kind,
        health: spoken,
        caps,
        sandboxes,
        ...(incomplete ? { incomplete: true } : {}),
        // Each runner's state with its network allowlist, and the sandboxes stranded on a runner that is gone
        ...(pool
          ? {
              runners: await runnerStates(ctx, pool),
              ...(listed && listed.missing.length > 0 ? { unanswered: listed.missing } : {}),
              stranded: (await strandedOf(ctx, pool, filter)).filter((x) => !reach || reach.includes(x.agent)),
            }
          : {}),
      };
    },
  }),
  op({
    name: "sandboxes.get",
    description: "One sandbox by id (agent-<name> or run-<run id>): state, image, limits, network, idle stop, when it was created and last used, commands running now.",
    method: "GET",
    path: "/api/sandboxes/:id",
    effect: "read",
    input: z.object({ id: SandboxId }),
    async run(ctx, input) {
      return { sandbox: await sandboxOr404(ctx, input.id) };
    },
  }),
  op({
    name: "sandboxes.stop",
    description: "Stop a sandbox now; its files stay, and the next command starts it again. Commands running in it end.",
    method: "POST",
    path: "/api/sandboxes/:id/stop",
    effect: "write",
    input: z.object({ id: SandboxId }),
    async run(ctx, input) {
      await sandboxOr404(ctx, input.id);
      await inSandbox(ctx, () => sandboxesOf(ctx).stop(input.id));
      return { stopped: true, sandbox: await sandboxOr404(ctx, input.id) };
    },
  }),
  op({
    name: "sandboxes.delete",
    description:
      "Delete a sandbox with its files (home and skill bundles); the agent's next run starts with an empty home. Commands running in it end. Two calls: preview with confirm_token, then confirm.",
    method: "DELETE",
    path: "/api/sandboxes/:id",
    effect: "delete",
    input: z.object({ id: SandboxId, confirm_token: ConfirmToken }),
    async run(ctx, input) {
      const info = await sandboxOr404(ctx, input.id);
      const step = await confirmStep(ctx, "sandboxes.delete", input.id, info.created_at, input.confirm_token, {
        sandbox: info,
        effect: `the container and its files are removed${info.active > 0 ? `; ${info.active} command(s) running in it end` : ""}`,
      });
      if (step) return step;
      await inSandbox(ctx, () => sandboxesOf(ctx).remove(input.id));
      return { done: true, id: input.id };
    },
  }),
  op({
    name: "sandboxes.reset",
    description:
      "Start a sandbox anew on whichever runner the strategy chooses: for an agent's sandbox stranded on a runner that is gone (deleted, unreachable for long, or one its agent no longer allows; its runs escalate) or to move it on purpose. Removes the sandbox with its files (home and skill bundles) where its runner answers, and forgets where it lived in any case; on a runner that does not answer its files stay there. The agent's next run makes it anew. Two calls: preview with confirm_token, then confirm.",
    method: "POST",
    path: "/api/sandboxes/:id/reset",
    effect: "delete",
    input: z.object({ id: SandboxId, confirm_token: ConfirmToken }),
    async run(ctx, input) {
      const pool = poolOf(ctx);
      const placement = await pool.store.placement(input.id);
      const info = await pool.status(input.id).catch((err: unknown) => {
        if (err instanceof SandboxUnavailable) return null;
        throw err;
      });
      if (!placement && !info) throw notFound(ctx.locale, "sandbox", input.id);
      // A sandbox of an agent out of a limited token's reach is unknown to it
      if (!(await reachesAgent(ctx, placement?.agent ?? info?.agent))) throw notFound(ctx.locale, "sandbox", input.id);
      const runner = placement?.runner ?? info?.runner ?? DEFAULT_RUNNER;
      // Also a runner that no longer serves the tenant: the sandbox is still there
      const state = await pool.state(runner, false, true);
      const step = await confirmStep(ctx, "sandboxes.reset", input.id, placement?.at ?? info?.created_at ?? "", input.confirm_token, {
        sandbox: info,
        runner,
        runner_state: state?.state ?? "deleted",
        effect: info ? "the sandbox and its files are removed; the agent's next run makes it anew where the strategy says" : "where it lived is forgotten; the agent's next run makes it anew where the strategy says (its files stay on the runner's host)",
      });
      if (step) return step;
      const res = await inSandbox(ctx, () => pool.reset(input.id));
      ctx.rt.bus.emit("log", { line: `🔁 Sandbox ${input.id} zurückgesetzt (Runner ${runner}, ${actorText(ctx.caller)})` });
      return { done: true, id: input.id, runner: res.runner, removed: res.removed, reachable: res.reachable };
    },
  }),
  op({
    name: "sandboxes.files",
    description:
      "Look into a sandbox as its agent sees it: list a folder (path, default /home/agent; depth 1 to 5) or, with read=true, read one file (at most 512 KB; text as UTF-8, anything else as Base64). Readable are /home/agent and the skill bundles under /skills. A stopped sandbox starts for it.",
    method: "GET",
    path: "/api/sandboxes/:id/files",
    effect: "read",
    input: z.object({
      id: SandboxId,
      path: z.string().min(1).max(1024).default("/home/agent"),
      depth: z.coerce.number().int().min(1).max(5).default(1),
      read: Flag.optional(),
    }),
    async run(ctx, input) {
      const info = await sandboxOr404(ctx, input.id);
      // What a locked agent keeps does not reach the assistant's model
      const lock = (await assistantLocks(ctx))?.anyOf(info.agent);
      if (lock) return { path: input.path, withheld: withheld(lock) };
      const path = await inSandbox(ctx, async () => sandboxPath(input.path));
      const missing = (): OpError => notFound(ctx.locale, "file", path);
      if (input.read) {
        const file = await inSandbox(ctx, () => sandboxesOf(ctx).readFile(input.id, path, SANDBOX_READ_MAX), missing);
        return { path, size: file.size, truncated: file.truncated, ...fileContent(file.content, file.truncated) };
      }
      const listed = await inSandbox(ctx, () => sandboxesOf(ctx).files(input.id, path, { depth: input.depth }), missing);
      return { path, ...listed };
    },
  }),
];

// ---------- The handbook ----------
const HandbookLang = z.enum(["en", "de"]);
const ChapterId = z.string().min(1).max(64).regex(CHAPTER_ID, "a chapter id like runs or getting-started");

const handbookOps: Operation[] = [
  op({
    name: "handbook.list",
    description:
      "The handbook: how to use Ergando, in chapters. Lists them in the caller's language (lang, else Accept-Language; a chapter not yet written in it comes in the other, its own lang says so) with title, a summary and the sections (id and title). Read one with handbook.get, look something up with handbook.search; MCP clients also find the chapters as resources ergando://handbook/<lang>/<chapter>. Look up how Ergando works here instead of guessing.",
    method: "GET",
    path: "/api/handbook",
    effect: "read",
    input: z.object({ lang: HandbookLang.optional() }),
    run(ctx, input) {
      const lang = input.lang ?? ctx.locale;
      return Promise.resolve({
        lang,
        chapters: handbook()
          .chapters(lang)
          .map((c) => ({ id: c.id, lang: c.lang, title: c.title, summary: c.summary, sections: c.sections })),
      });
    },
  }),
  op({
    name: "handbook.search",
    description:
      "Look something up in the handbook: the sections that hold every word of `query` (at least two letters each), the best first, words in a heading counting double; each hit names its chapter and section (ids for handbook.get) and gives the section's text, cut at about 1500 characters. In the caller's language (lang, else Accept-Language).",
    method: "GET",
    path: "/api/handbook/search",
    effect: "read",
    input: z.object({ query: z.string().trim().min(2).max(200), lang: HandbookLang.optional(), limit: z.coerce.number().int().min(1).max(20).default(8) }),
    run(ctx, input) {
      const lang = input.lang ?? ctx.locale;
      return Promise.resolve({ lang, query: input.query, hits: handbook().search(lang, input.query, input.limit) });
    },
  }),
  op({
    name: "handbook.get",
    description:
      "One chapter of the handbook as Markdown, with its title, summary and sections (id and title, in the order of the `##` headings). In the caller's language (lang, else Accept-Language); a chapter not yet written in it comes in the other, `lang` says which. An unknown chapter answers 404 with the ids there are.",
    method: "GET",
    path: "/api/handbook/:chapter",
    effect: "read",
    input: z.object({ chapter: ChapterId, lang: HandbookLang.optional() }),
    run(ctx, input) {
      const lang = input.lang ?? ctx.locale;
      const c = handbook().chapter(lang, input.chapter);
      if (!c) {
        const ids = handbook()
          .chapters(lang)
          .map((x) => x.id);
        throw OpError.translated(404, "not_found", ctx.locale, "error.not_found", { what: t(ctx.locale, "what.chapter"), name: input.chapter }, { chapters: ids });
      }
      return Promise.resolve({ chapter: { id: c.id, lang: c.lang, title: c.title, summary: c.summary, sections: c.sections, markdown: c.markdown } });
    },
  }),
];

export const OPERATIONS: readonly Operation[] = withGroupStances([
  ...agents,
  ...uploadOps,
  ...sources,
  ...vaultOps,
  ...memoryOps,
  ...skills,
  ...libraryOps,
  ...providers,
  ...runsAndMore,
  ...tokens,
  ...webhookOps,
  ...sandboxOps,
  ...runnerOps,
  ...handbookOps,
  ...scheduleOps,
  ...mcpServerOps,
  // The tenants: the admin token's; system.whoami for every token
  ...tenantOps,
  // The groups of a tenant
  ...groupOps,
  // The assistant: its tools are the operations above, read when a message comes
  ...assistantOps(() => OPERATIONS),
]);
