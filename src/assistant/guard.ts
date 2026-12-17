// What a change of the assistant does, against what is saved. The
// tool policy (policy.ts) runs changes that are versions at once; but such a
// change must not start runs or lift a person's guard without a click. So the
// server decides each call by what it does compared with the saved state, not
// by the operation's name:
//
// - agents.create always creates the agent switched off (an update that makes
//   an agent, or brings one back from the trash, too); switching it on is the
//   person's, as a proposal (agents.enable, which policy.ts always proposes);
// - agents.update runs at once only when the agent it leaves is no wider than
//   the saved one and lifts no guard: the narrowing rule of
//   src/registry/narrow.ts decides, with the saved agent (or trigger) in the
//   place of the agent and the new one in the place of its trigger. It is a
//   proposal when it switches the agent or a trigger on, lifts a pause, a lock
//   or an approval, changes who approves, widens anything, or changes the
//   instruction, the model, the skills, the sandbox or a trigger's work of an
//   agent that is on (a paused one counts as on: it goes on once the pause is
//   lifted);
// - sources.update is a proposal when a switched-on trigger of a switched-on
//   agent listens to the source; sources.create stays at once (nothing listens
//   to a new source);
// - skills.upload is a proposal when it is a new version of a bundle an agent
//   binds; a new bundle stays at once.
//
// The card of such a proposal says why it needs the click (Why, store.ts).
//
// Secrets never pass through the model. A source with a secret
// (imap's password, mailverse's signing secret, notion's token: the fields its
// schema takes only as a reference) is always a proposal, which runs with the
// person's rights: the model leaves the secret out, the server puts in the
// reference to the source's own entry of the vault, named as the web UI's
// source form names it, and the person types the value on the card ("Set
// value"). An MCP server with a key (auth bearer) is prepared the same way, and
// its card shows the host it connects to. A value in such a field, or a
// reference the model chose (an existing secret aimed at a host of its
// choosing), is refused before anything is proposed.
//
// Groups: the guard reads what is saved only as far as the
// person's token reaches it. An agent, a source or an MCP server in a group
// out of reach is to it as if it did not exist, as it is to the operations: its
// approvals, vault entries and host reach neither the model nor a card, and a
// group out of reach named for a new thing is refused before its vault is read.
// Moving a vault or an external MCP server into another group stays with the
// person, as changing them does.

import { z } from "zod";
import { OpError, type OpContext, type Operation } from "../api/catalog.js";
import { entryName, freeEntry } from "../api/vault-usage.js";
import { t } from "../i18n/index.js";
import { localizeIssue } from "../registry/issues.js";
import { bundleFilesOf } from "../registry/bundle.js";
import {
  NAME_RE,
  SECRET_REF_RE,
  SOURCE_PARAMS,
  SecretRef,
  agentPolicy,
  effectiveTrigger,
  parseAgent,
  parseSource,
  type Agent,
  type EffectivePolicy,
  type Policy,
  type Sandbox,
  type Trigger,
} from "../registry/index.js";
import { canonical } from "../registry/store-mongo.js";
import { DEFAULT_OAUTH_VAULT } from "../mcp-client/store.js";
import type { ProposalSecret, Reach, Why } from "./store.js";
import { agentsInReach, groupForNew, groupOfNew, inReach, reaches } from "../api/group-access.js";
import { DEFAULT_GROUP, groupOfDoc, groupVault } from "../core/groups.js";

/** How the assistant runs one call */
export interface Verdict {
  way: "direct" | "propose" | "refuse";
  /** Why it needs the person's click: on its card, and told to the model */
  why: Why[];
  /** The arguments to run or propose, when they are not the model's */
  args?: Record<string, unknown>;
  /** Told to the model with the result */
  note?: string;
  /** Entries of the vault the proposed document names, whose value the person sets on the card */
  secrets?: ProposalSecret[];
  /** Where the proposed operation connects to */
  reach?: Reach;
  /** A call refused before it runs or is proposed */
  refusal?: Refusal;
}

/** Why a call was refused: the row's status, the person's line in their language, and what the model reads */
export interface Refusal {
  status: number;
  error: string;
  body: Record<string, unknown>;
}

/** The vault a source's secret goes to, as the web UI's source form names it (ui/src/blocks.ts SOURCE_VAULT) */
export const SOURCE_VAULT = "quellen";
/** The vault an MCP server's key goes to, as the web UI's form names it (ui/src/mcp-servers.ts MCP_VAULT) */
export const MCP_VAULT = DEFAULT_OAUTH_VAULT;
/** The end of a source's entry name per secret field, as the web UI's form names it (ui/src/blocks.ts SECRET_PARAM) */
const SOURCE_SECRET_SUFFIX: Readonly<Record<string, string>> = { password: "passwort", signing_secret: "secret", token: "token" };
/** The end of an MCP server's key entry, as the web UI's form names it (ui/src/mcp-servers.ts) */
const MCP_KEY_SUFFIX = "schluessel";

/** Told to the model when it created an agent: it is off, and switching it on is the person's */
export const CREATED_OFF_NOTE =
  "The agent was saved switched off (enabled: false), as the assistant saves every agent it creates. Switching it on is the person's: propose agents_enable. Keep enabled: false in an agents_update of it, or the update switches it on and becomes a proposal.";

const direct = (args?: Record<string, unknown>, note?: string): Verdict => ({ way: "direct", why: [], ...(args ? { args } : {}), ...(note ? { note } : {}) });

/** The operations whose way depends on what the call does */
const JUDGED = new Set([
  "agents.create",
  "agents.update",
  "agents.enable",
  "agents.restore",
  "sources.create",
  "sources.update",
  "skills.upload",
  "mcp_servers.create",
  "mcp_servers.test",
  "groups.move",
]);

/** A saved thing as the guard reads it: one in a group out of the caller's reach is as if it did not exist */
function reached<T extends { group?: string }>(ctx: OpContext, thing: T | null | undefined): T | null {
  return thing && reaches(ctx, groupOfDoc(thing)) ? thing : null;
}

/**
 * How a call runs: at once, or as a proposal with its reasons. `way` is the tool policy's (direct or propose);
 * a judged operation may turn a direct call into a proposal, never the other way, and refuses a call that would
 * let a secret pass through the model.
 */
export async function judge(ctx: OpContext, op: Operation, args: Record<string, unknown>, way: "direct" | "propose"): Promise<Verdict> {
  if (!JUDGED.has(op.name)) return { way, why: [] };
  const parsed = op.input.safeParse(args, { reportInput: true });
  // Input the operation refuses: it says why when it runs (and a proposal of it is refused before)
  if (!parsed.success) return { way, why: [] };
  const input = parsed.data as Record<string, unknown>;
  switch (op.name) {
    case "agents.enable":
      return { way: "propose", why: [{ code: "switches_on" }] };
    case "agents.restore":
      return { way: "propose", why: [{ code: "restores", ...(typeof input.version === "number" ? { items: [`v${input.version}`] } : {}) }] };
    case "agents.create":
      return direct(switchedOff(args, "agent"), CREATED_OFF_NOTE);
    case "agents.update":
      return judgeAgentUpdate(ctx, args, input);
    case "sources.create":
    case "sources.update": {
      const secret = await judgeSourceSecrets(ctx, op.name, args, input);
      if (secret) return secret;
      return op.name === "sources.update" ? judgeSourceUpdate(ctx, input) : { way, why: [] };
    }
    case "skills.upload":
      return judgeUpload(ctx, input);
    case "mcp_servers.create":
      return judgeMcpCreate(ctx, args, input);
    case "mcp_servers.test":
      return judgeMcpTest(ctx, input);
    case "groups.move":
      return judgeGroupMove(ctx, input, way);
  }
  return { way, why: [] };
}

/**
 * groups.move: an agent, a source or a memory store into another group is a proposal (the tool policy's); a vault
 * and an external MCP server stay with the person, as changing them does
 */
function judgeGroupMove(ctx: OpContext, input: Record<string, unknown>, way: "direct" | "propose"): Verdict {
  if (input.kind !== "vault" && input.kind !== "mcp_server") return { way, why: [] };
  const vault = input.kind === "vault";
  return refuse({
    status: 403,
    error: t(ctx.locale, vault ? "error.assistant_move_vault" : "error.assistant_move_mcp_server"),
    body: {
      error: `not run, not proposed: moving ${vault ? "a vault" : "an external MCP server"} into another group is not yours; the vault and external MCP servers stay with the person, who moves them in the web UI (${vault ? '"Blocks" → "Vault"' : '"Connections" → "External MCP servers"'})`,
    },
  });
}

/**
 * A group the call names for a new thing that does not exist or lies out of the caller's reach: refused as the
 * operation refuses it (404), before a free entry is looked for in that group's vault
 */
async function groupRefused(ctx: OpContext, requested: unknown): Promise<Verdict | null> {
  if (requested === undefined) return null;
  try {
    await groupForNew(ctx, typeof requested === "string" ? requested : "");
    return null;
  } catch (err) {
    if (!(err instanceof OpError)) throw err;
    return refuse({
      status: err.status,
      error: err.message,
      body: { error: `not run, not proposed: there is no group "${String(requested)}" within reach of the person's token; leave group out for theirs, or name one of groups_list`, code: err.code },
    });
  }
}

/** The arguments with the agent document at `key` switched off */
function switchedOff(args: Record<string, unknown>, key: string): Record<string, unknown> {
  const doc = args[key];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return args;
  return { ...args, [key]: { ...(doc as Record<string, unknown>), enabled: false } };
}

async function judgeAgentUpdate(ctx: OpContext, args: Record<string, unknown>, input: Record<string, unknown>): Promise<Verdict> {
  const name = String(input.name);
  // One in a group out of reach is unknown: the update answers 404 for it
  const current = reached(ctx, await ctx.rt.agentRegistry.getAgent(name));
  // An update that makes the agent, or brings it back from the trash, makes it as agents.create does: switched off
  if (!current || current.archived_at) return direct(switchedOff(args, "agent"), CREATED_OFF_NOTE);
  // Against the version judged: a save in between makes the call fail (409) instead of running unjudged
  const pinned = input.expected_version === undefined ? { ...args, expected_version: current.version } : args;
  const parsed = parseAgent({ ...(input.agent as Record<string, unknown>), name });
  // A document saving refuses: the save says why
  if (!parsed.ok) return direct(pinned);
  const why = agentChanges(current.spec, parsed.value);
  return why.length > 0 ? { way: "propose", why, args: pinned } : direct(pinned);
}

async function judgeSourceUpdate(ctx: OpContext, input: Record<string, unknown>): Promise<Verdict> {
  const name = String(input.name);
  const current = reached(ctx, await ctx.rt.agentRegistry.getSource(name));
  // A new source: nothing listens to it yet (one out of reach the update answers with 404)
  if (!current) return direct();
  const parsed = parseSource({ ...(input.source as Record<string, unknown>), name });
  if (!parsed.ok || canonical(parsed.value) === canonical(current.spec)) return direct();
  const listening = await listenersOf(ctx, name);
  return listening.length > 0 ? { way: "propose", why: [{ code: "source_live", items: listening }] } : direct();
}

/** The switched-on triggers of switched-on agents (a paused one counts) on a source, as agent/trigger */
export async function listenersOf(ctx: OpContext, source: string): Promise<string[]> {
  // Those the caller reaches
  const agents = inReach(ctx, await ctx.rt.agentRegistry.listAgents());
  return agents.flatMap((a) => (a.spec.enabled ? a.spec.triggers.filter((tr) => tr.enabled && tr.source === source).map((tr) => `${a.name}/${tr.id}`) : []));
}

async function judgeUpload(ctx: OpContext, input: Record<string, unknown>): Promise<Verdict> {
  let checked;
  try {
    const files = await bundleFilesOf(input as { zip?: string; files?: Record<string, string | { base64: string }> });
    checked = await ctx.rt.agentRegistry.checkSkill(files, typeof input.name === "string" ? { name: input.name } : {});
  } catch {
    // A ZIP that cannot be read: the upload says why
    return direct();
  }
  // A bundle that does not pass saves nothing; one with the same content makes no new version
  if (!checked.bundle || checked.changed === false) return direct();
  const users = (checked.narrowing ?? []).map((n) => n.agent);
  if (users.length === 0) return direct();
  // The reason names only the agents the caller reaches (an upload is closed to a token limited to
  // groups anyway, access.ts doorOf)
  const reach = await agentsInReach(ctx);
  const named = reach === null ? users : users.filter((agent) => reach.includes(agent));
  return { way: "propose", why: [{ code: "bundle_bound", ...(named.length > 0 ? { items: named } : {}) }] };
}

// ---------- An agent against its saved version ----------

/** What a saved agent (or one of its triggers) may do: its tools and effective policy */
interface Rights {
  tools: string[];
  policy: EffectivePolicy;
}

/** Milliseconds as a duration the schema reads (7d, 2h, 30m, 45s) */
function duration(ms: number): string {
  for (const [unit, size] of [
    ["d", 86_400_000],
    ["h", 3_600_000],
    ["m", 60_000],
  ] as const) {
    if (ms % size === 0) return `${ms / size}${unit}`;
  }
  return `${Math.round(ms / 1000)}s`;
}

/** An effective policy written back as a policy (with every default filled in) */
function asPolicy(p: EffectivePolicy, withAllowHosts: boolean): Policy {
  return {
    forward_recipients: p.forward_recipients,
    allowed_paths: p.allowed_paths,
    max_turns: p.max_turns,
    ...(p.max_tokens !== undefined ? { max_tokens: p.max_tokens } : {}),
    network: p.network,
    approval: p.approval,
    max_wait: duration(p.max_wait_ms),
    watch_hosts: p.watch_hosts,
    ...(withAllowHosts ? { allow_hosts: p.allow_hosts } : {}),
    min_check_interval: duration(p.min_check_ms),
    max_wakes_per_hour: p.max_wakes_per_hour,
    max_schedules: p.max_schedules,
    min_schedule_interval: duration(p.min_schedule_interval_ms),
    max_schedule_age: duration(p.max_schedule_age_ms),
    notion_targets: p.notion_targets,
    delegate_to: p.delegate_to,
    max_threads: p.max_threads,
    max_delegations: p.max_delegations,
  };
}

/** The names a narrowing issue lists ("a", "b") or the value it names */
function issueItems(params: Readonly<Record<string, string | number>> | undefined): string[] {
  const list = params?.list;
  if (typeof list === "string") return [...list.matchAll(/"([^"]*)"/g)].map((m) => m[1] ?? "");
  return params?.value !== undefined ? [String(params.value)] : [];
}

/**
 * What `after` allows beyond `before`: the narrowing rule itself, `before` as the agent and `after` as a trigger
 * that would have to lie within it, plus what a trigger cannot name (the most runs at once, the memory stores,
 * the vaults) and the approvals it would take away.
 */
function widened(before: Rights, after: Rights, trigger?: string): Why[] {
  const at = trigger !== undefined ? { trigger } : {};
  const agent: Agent = {
    name: "saved",
    description: "saved",
    instruction: "",
    tools: before.tools,
    policy: asPolicy(before.policy, true),
    skills: [],
    triggers: [],
    enabled: true,
  };
  // Hosts the egress proxy lets through count only with the network allowlist
  const probe: Trigger = { id: "next", source: "next", enabled: true, match: {}, tools: after.tools, policy: asPolicy(after.policy, after.policy.network === "allowlist") };
  const why: Why[] = effectiveTrigger(agent, probe)
    .issues.filter((i) => i.code === "widens")
    .map((i) => ({ code: "widens" as const, ...at, field: i.path.split(".").at(-1) ?? i.path, items: issueItems(i.params) }));
  // No limit where there was one
  if (before.policy.max_tokens !== undefined && after.policy.max_tokens === undefined) why.push({ code: "widens", ...at, field: "max_tokens", items: [] });
  if (after.policy.max_parallel > before.policy.max_parallel) why.push({ code: "widens", ...at, field: "max_parallel", items: [String(after.policy.max_parallel)] });
  const stores = new Map(before.policy.memory.map((b) => [b.store, b.access]));
  const memory = after.policy.memory.filter((b) => !stores.has(b.store) || (b.access === "write" && stores.get(b.store) === "read")).map((b) => `${b.store} (${b.access})`);
  if (memory.length > 0) why.push({ code: "widens", ...at, field: "memory", items: memory });
  const vaults = after.policy.vaults.filter((v) => !before.policy.vaults.includes(v));
  if (vaults.length > 0) why.push({ code: "widens", ...at, field: "vaults", items: vaults });
  // An approval taken away from a tool that stays
  const lifted = before.policy.approval.filter((tool) => !after.policy.approval.includes(tool) && after.tools.includes(tool));
  if (lifted.length > 0) why.push({ code: "lifts_approval", ...at, items: lifted });
  return why;
}

/** A sandbox that may do more: another image, or files kept between runs where each run began empty */
function sandboxWidens(before: Sandbox | undefined, after: Sandbox | undefined): string[] {
  const fields: string[] = [];
  if ((before?.image ?? null) !== (after?.image ?? null)) fields.push("image");
  if ((before?.scope ?? "agent") === "run" && (after?.scope ?? "agent") === "agent") fields.push("scope");
  return fields;
}

const same = (a: unknown, b: unknown): boolean => canonical(a ?? null) === canonical(b ?? null);

/** A trigger's fields that say what its runs do, and where their sandbox runs */
const TRIGGER_WORK = ["source", "match", "task", "fast_path", "model", "batch", "delivery", "delivery_key", "overlap", "sandbox"] as const;

/** Why saving `next` over `saved` needs the person's click; empty when it only narrows or changes nothing that matters */
export function agentChanges(saved: Agent, next: Agent): Why[] {
  const why: Why[] = [];
  const add = (w: Why): void => {
    const { trigger: _trigger, ...whole } = w;
    // A trigger's reason its agent gives already as a whole (a trigger inherits the agent's lock and rights) says nothing more
    if (why.some((x) => same(x, w) || (w.trigger !== undefined && x.trigger === undefined && same(x, whole)))) return;
    why.push(w);
  };
  // Switched on, a pause lifted
  if (!saved.enabled && next.enabled) add({ code: "switches_on" });
  if (saved.paused_reason && !next.paused_reason && next.enabled) add({ code: "lifts_pause" });
  // A lock lifted: the agent's, a trigger's by its id, and that of a locked trigger's source for a trigger renamed on it
  const lockedNow = (tr: Trigger): boolean => Boolean(next.restricted ?? tr.restricted);
  if (saved.restricted && !next.restricted) add({ code: "lifts_lock" });
  const nextById = new Map(next.triggers.map((tr) => [tr.id, tr]));
  for (const tr of saved.triggers) {
    if (!(saved.restricted ?? tr.restricted)) continue;
    const kept = nextById.get(tr.id);
    const open = kept ? !lockedNow(kept) : next.triggers.some((n) => n.source === tr.source && !lockedNow(n));
    if (open) add({ code: "lifts_lock", trigger: tr.id });
  }
  // Who approves
  const approvers = (a: Agent): string[] => [...new Set(a.policy.approvers ?? [])].sort();
  if (!same(approvers(saved), approvers(next))) add({ code: "changes_approvers" });
  // Wider: the agent as a whole, then each trigger it keeps
  for (const w of widened(agentPolicy(saved), agentPolicy(next))) add(w);
  const savedById = new Map(saved.triggers.map((tr) => [tr.id, tr]));
  for (const tr of next.triggers) {
    const before = savedById.get(tr.id);
    if (!before) continue;
    const a = effectiveTrigger(saved, before).effective;
    const b = effectiveTrigger(next, tr).effective;
    for (const w of widened({ tools: a.tools, policy: a.policy }, { tools: b.tools, policy: b.policy }, tr.id)) add(w);
    if (!before.enabled && tr.enabled) add({ code: "switches_on", trigger: tr.id });
  }
  for (const key of ["max_runs_per_day", "max_tokens_per_day"] as const) {
    const was = saved.budget?.[key];
    const now = next.budget?.[key];
    if (was !== undefined && (now === undefined || now > was)) add({ code: "widens", field: `budget.${key}`, items: now === undefined ? [] : [String(now)] });
  }
  for (const field of sandboxWidens(saved.sandbox, next.sandbox)) add({ code: "widens", field: `sandbox.${field}`, items: [] });
  // What an agent that is on does: its own words, model and bundles, and each trigger's work; a new trigger that is on starts runs
  if (next.enabled) {
    if (saved.instruction !== next.instruction) add({ code: "changes_live", field: "instruction" });
    if (!same(saved.model, next.model)) add({ code: "changes_live", field: "model" });
    if (!same(saved.skills, next.skills)) add({ code: "changes_live", field: "skills" });
    if (!same(saved.sandbox, next.sandbox)) add({ code: "changes_live", field: "sandbox" });
    for (const tr of next.triggers) {
      const before = savedById.get(tr.id);
      if (!before) {
        if (tr.enabled) add({ code: "switches_on", trigger: tr.id });
        continue;
      }
      for (const field of TRIGGER_WORK) if (!same(before[field], tr[field])) add({ code: "changes_live", trigger: tr.id, field });
    }
  }
  return why;
}

// ---------- Secrets: never through the model ----------

/** A schema as it stands under optional, default and nullable */
function bare(schema: unknown): unknown {
  let x = schema;
  while (x instanceof z.ZodOptional || x instanceof z.ZodDefault || x instanceof z.ZodNullable) x = x.unwrap();
  return x;
}

/** The fields of a source kind's params that hold a secret: those its schema takes only as a reference */
export function secretFieldsOf(kind: string): string[] {
  const params = (SOURCE_PARAMS as unknown as Record<string, { shape: Record<string, unknown> } | undefined>)[kind];
  if (!params) return [];
  return Object.entries(params.shape)
    .filter(([, schema]) => bare(schema) === SecretRef)
    .map(([field]) => field);
}

/** A reference as a reason names it: quellen/imap-passwort, env:IMAP_PASSWORD */
function refLabel(ref: string): string {
  return ref.replace(/^\$\{vault:(.+)\}$/, "$1").replace(/^\$\{env:(.+)\}$/, "env:$1");
}

/** Every reference to a secret a document holds */
function refsIn(doc: unknown): string[] {
  return [...new Set([...JSON.stringify(doc ?? null).matchAll(/\$\{(?:vault|env):[^}"]{1,200}\}/g)].map((m) => refLabel(m[0])))];
}

/** Whether a field holds nothing: left out, empty or null */
function empty(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === "string" && v.trim() === "");
}

const refuse = (refusal: Refusal): Verdict => ({ way: "refuse", why: [], refusal });

/** A value in a secret field: refused, the model told how the secret reaches the vault instead */
function valueRefused(ctx: OpContext, field: string, entry: string): Verdict {
  return refuse({
    status: 400,
    error: t(ctx.locale, "error.assistant_secret_value", { field }),
    body: {
      error: `not run, not proposed: ${field} holds a value. A secret never passes through the assistant: leave ${field} out. Ergando puts in the reference to its own entry of the vault (${entry}), the call becomes a card, and the person types the value there with "Set value". Never ask the person for a secret in the chat; if they wrote one, do not use it: tell them to set it on the card, and that what they wrote has reached the model, so they may want to change it.`,
    },
  });
}

/** A reference the model chose: an existing secret aimed at a host of its choosing, refused */
function refRefused(ctx: OpContext, field: string, entry: string): Verdict {
  return refuse({
    status: 400,
    error: t(ctx.locale, "error.assistant_secret_ref", { field }),
    body: {
      error: `not run, not proposed: ${field} names a secret Ergando did not name for it. A reference of the assistant's choosing could send an existing secret to a host of its choosing, so it takes only the entry Ergando names (${entry}): leave ${field} out, and the person sets the value on the card.`,
    },
  });
}

/** A document the operation would refuse: refused before the card, with the issues, so the model can fix it */
function invalidRefused(ctx: OpContext, issues: Array<{ path: string; message: string }>): Verdict {
  return refuse({
    status: 400,
    error: issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ") || t(ctx.locale, "error.invalid_input"),
    body: { error: `not proposed: ${t(ctx.locale, "error.invalid_input")}`, issues },
  });
}

/**
 * sources.create and sources.update of a source with a secret: a proposal whose document names the source's own
 * entry of the vault (or keeps the reference the saved source has), with the entries the person sets on the card.
 * Null for a source without a secret field, which the other rules judge.
 */
async function judgeSourceSecrets(ctx: OpContext, opName: string, args: Record<string, unknown>, input: Record<string, unknown>): Promise<Verdict | null> {
  const doc = input.source as Record<string, unknown>;
  const name = opName === "sources.update" ? String(input.name) : typeof doc.name === "string" ? doc.name : "";
  const kind = typeof doc.kind === "string" ? doc.kind : "";
  const fields = secretFieldsOf(kind);
  const params = doc.params && typeof doc.params === "object" && !Array.isArray(doc.params) ? (doc.params as Record<string, unknown>) : {};
  // One in a group out of reach is unknown, its references too
  const saved = NAME_RE.test(name) ? reached(ctx, await ctx.rt.agentRegistry.getSource(name)) : null;
  // The vault of the source's group: a new one's as asked for, a saved one's own
  const group = opName === "sources.update" && saved ? groupOfDoc(saved) : groupOfNew(ctx, input.group);
  const sourceVault = groupVault(SOURCE_VAULT, group);
  // A value is refused before anything else, whatever else the document holds
  for (const field of fields) {
    const given = params[field];
    if (!empty(given) && (typeof given !== "string" || !SECRET_REF_RE.test(given))) return valueRefused(ctx, `params.${field}`, `${sourceVault}/${entryHint(name, suffixOf(field))}`);
  }
  // A name that is taken: sources.create refuses it when it runs (409)
  if (opName === "sources.create" && saved) return null;
  if (fields.length === 0) {
    // The saved source names a secret: only the person's rights replace it (a client may not redirect it either)
    const refs = saved ? refsIn(saved.spec) : [];
    if (refs.length === 0) return null;
    const check = parseSource({ ...doc, name });
    if (!check.ok) return invalidRefused(ctx, check.issues.map((i) => localizeIssue(i, ctx.locale)));
    return { way: "propose", why: [{ code: "secret", items: refs }] };
  }
  // A group out of reach is refused before its vault is read for a free entry (sources.update keeps the saved one's)
  if (opName === "sources.create") {
    const refused = await groupRefused(ctx, input.group);
    if (refused) return refused;
  }
  const kept = saved && saved.spec.kind === kind ? (saved.spec.params as Record<string, unknown>) : {};
  const placeholder = `\${vault:${sourceVault}/x}`;
  // The rest of the document as the operation will read it, the secrets standing for themselves
  const check = parseSource({ ...doc, name, params: { ...params, ...Object.fromEntries(fields.map((f) => [f, placeholder])) } });
  if (!check.ok) return invalidRefused(ctx, check.issues.map((i) => localizeIssue(i, ctx.locale)));
  const filled: Record<string, unknown> = { ...params };
  const secrets: ProposalSecret[] = [];
  const why: Why[] = [];
  for (const field of fields) {
    const given = params[field];
    const before = typeof kept[field] === "string" ? (kept[field] as string) : "";
    if (before && (empty(given) || given === before)) {
      // The saved reference stays
      filled[field] = before;
      why.push({ code: "secret", field: `params.${field}`, items: [refLabel(before)] });
      continue;
    }
    const entry = await freeEntry(ctx, sourceVault, name, suffixOf(field), `source:${name}`);
    const ref = `\${vault:${sourceVault}/${entry}}`;
    if (!empty(given) && given !== ref) return refRefused(ctx, `params.${field}`, `${sourceVault}/${entry}`);
    filled[field] = ref;
    secrets.push({ field: `source.params.${field}`, vault: sourceVault, entry, type: "secret", ...(group !== DEFAULT_GROUP ? { group } : {}) });
    why.push({ code: "secret", field: `params.${field}`, items: [`${sourceVault}/${entry}`] });
  }
  return { way: "propose", why, args: { ...args, source: { ...doc, params: filled } }, secrets };
}

/** The end of a source's entry name for a secret field */
function suffixOf(field: string): string {
  return SOURCE_SECRET_SUFFIX[field] ?? field.replace(/_/g, "-");
}

/** An entry's name as the model is told it (the free one is found when the call is proposed) */
function entryHint(thing: string, suffix: string): string {
  return NAME_RE.test(thing) ? entryName(thing, suffix) : `<name>-${suffix}`;
}

/** Where an address connects to, for the card */
function reachOf(url: unknown): Reach | undefined {
  if (typeof url !== "string") return undefined;
  try {
    const u = new URL(url);
    return u.host ? { url, host: u.host } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * mcp_servers.create: a proposal (the tool policy's) whose card shows the host it connects to. With a key (auth
 * bearer) the document names the server's own entry of the vault, which the person sets on the card; the entry of an
 * OAuth login and a client secret are the person's to set in the web UI.
 */
async function judgeMcpCreate(ctx: OpContext, args: Record<string, unknown>, input: Record<string, unknown>): Promise<Verdict> {
  const name = String(input.name);
  const reach = reachOf(input.url);
  const at = reach ? { reach } : {};
  // The vault of the server's group
  const group = groupOfNew(ctx, input.group);
  const mcpVault = groupVault(MCP_VAULT, group);
  for (const field of ["credential", "client_secret_ref"] as const) {
    if (empty(input[field])) continue;
    return refuse({
      status: 400,
      error: t(ctx.locale, "error.assistant_secret_person", { field }),
      body: {
        error: `not run, not proposed: leave ${field} out. The entry of an OAuth login is the server's own (${mcpVault}/mcp-<name>), and a client secret the person adds in the web UI ("Connections" → "External MCP servers") after the server is created; signing in and pinning its tools are the person's too.`,
      },
    });
  }
  const auth = typeof input.auth === "string" ? input.auth : "none";
  const given = input.bearer;
  // A value never stands on a card, whatever else the call holds
  if (!empty(given) && (typeof given !== "string" || !SECRET_REF_RE.test(given))) return valueRefused(ctx, "bearer", `${mcpVault}/${entryHint(name, MCP_KEY_SUFFIX)}`);
  // A group out of reach is refused before its vault is read, and before a card offers a server in it
  const refused = await groupRefused(ctx, input.group);
  if (refused) return refused;
  if (auth !== "bearer") {
    // A key with another login the operation refuses, so no card offers it
    if (!empty(given)) return invalidRefused(ctx, [{ path: "bearer", message: t(ctx.locale, "issue.mcp_auth_field", { field: "bearer", auth }) }]);
    return { way: "propose", why: [], ...at };
  }
  // A name the operation refuses has no entry: it says why when the person runs it
  if (!NAME_RE.test(name)) return invalidRefused(ctx, [{ path: "name", message: t(ctx.locale, "issue.name_format") }]);
  const entry = await freeEntry(ctx, mcpVault, name, MCP_KEY_SUFFIX, `mcp_server:${name}`);
  const ref = `\${vault:${mcpVault}/${entry}}`;
  if (!empty(given) && given !== ref) return refRefused(ctx, "bearer", `${mcpVault}/${entry}`);
  return {
    way: "propose",
    why: [{ code: "secret", field: "bearer", items: [`${mcpVault}/${entry}`] }],
    args: { ...args, bearer: ref },
    secrets: [{ field: "bearer", vault: mcpVault, entry, type: "static_bearer", ...(group !== DEFAULT_GROUP ? { group } : {}) }],
    ...at,
  };
}

/**
 * mcp_servers.test: a proposal (it reaches outside) whose card shows the host of the saved server; one in a group out
 * of reach is unknown, as to mcp_servers.get (its test answers 404), and no card names its host
 */
async function judgeMcpTest(ctx: OpContext, input: Record<string, unknown>): Promise<Verdict> {
  const server = reached(ctx, await ctx.rt.mcp?.servers.get(String(input.name)));
  const reach = server ? reachOf(server.url) : undefined;
  return { way: "propose", why: [], ...(reach ? { reach } : {}) };
}

/** A reason in English words, for the model */
export function whyText(w: Why): string {
  const of = w.trigger !== undefined ? ` (trigger ${w.trigger})` : "";
  const items = w.items && w.items.length > 0 ? `: ${w.items.join(", ")}` : "";
  switch (w.code) {
    case "switches_on":
      return w.trigger !== undefined ? `switches trigger ${w.trigger} on` : "switches the agent on";
    case "lifts_pause":
      return "lifts the agent's pause";
    case "lifts_lock":
      return `lifts the lock${of}`;
    case "lifts_approval":
      return `lifts the approval${of}${items}`;
    case "changes_approvers":
      return "changes who approves";
    case "widens":
      return `widens ${w.field ?? "the rights"}${of}${items}`;
    case "changes_live":
      return `changes ${w.field ?? "the work"}${of} of an agent that is on`;
    case "source_live":
      return `switched-on triggers listen to this source${items}`;
    case "bundle_bound":
      return `a new version of a bundle that agents bind${items}`;
    case "restores":
      return `brings an earlier version back${items}`;
    case "secret":
      return `names a secret${w.field !== undefined ? ` in ${w.field}` : ""}, which only the person's rights may set${items}`;
  }
}
