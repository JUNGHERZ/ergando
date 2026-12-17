// What runs: the registry's agents turned into jobs, one per
// enabled trigger, each with the rights the narrowing rule leaves it. Which
// item a job takes is decided here and only here.
//
// Per item and agent, the first trigger that matches wins; idempotency is per
// (item, agent), so an agent handles an item at most once.

import type { StateStore } from "../core/store.js";
import { headOf, type IncomingItem, type ItemHead } from "../triggers/types.js";
import { effectiveTrigger, parseAgent, type Agent, type EffectiveTrigger, type Match } from "../registry/index.js";
import type { AgentRecord } from "../registry/store.js";
import type { Sandbox as AgentSandbox } from "../registry/schema.js";
import { say, type Text } from "../i18n/said.js";

export interface Job {
  /** Shown in logs and runs: `agent/trigger` */
  label: string;
  agent: string;
  agentVersion: number;
  trigger: string;
  /** What the trigger is for; falls back to the agent's description */
  description: string;
  match: Match;
  effective: EffectiveTrigger;
  /** The agent's skill bundles: their SKILL.md text goes into the prompt after the task */
  skills?: SkillText[];
  /** The agent's daily budget: a run reserves one of its runs when taken, and its tokens are checked before each model call */
  budget?: { max_runs_per_day?: number; max_tokens_per_day?: number };
  /** The agent's sandbox: limits, idle stop, scope; the network comes from the policy */
  sandbox?: AgentSandbox;
  /** An item of a conversation with an open run: a run of its own, or into that run */
  delivery: "new_run" | "join_running";
  /** Webhook sources: where in the posted JSON the conversation's key is */
  deliveryKey?: string;
  /** While a run of the trigger is open: queue another, or skip the item */
  overlap: "queue" | "skip";
}

/** What the prompt needs of a bundle: name, version and SKILL.md without frontmatter. */
export interface SkillText {
  name: string;
  version: number;
  body: string;
  /** Withdrawn by its library: why, in German, with the library; runs of agents that bind it wait */
  withdrawn?: string;
}

/** The skill texts of the registry's bundles, a withdrawn one with its reason (run texts stay German) */
export function skillTexts(records: ReadonlyArray<{ name: string; version: number; body: string; origin?: { library: string; withdrawn?: { reason: Text } | null } }>): Map<string, SkillText> {
  return new Map(
    records.map((s) => [
      s.name,
      {
        name: s.name,
        version: s.version,
        body: s.body,
        ...(s.origin?.withdrawn ? { withdrawn: `Bibliothek „${s.origin.library}“: ${say("de", s.origin.withdrawn.reason)}` } : {}),
      },
    ]),
  );
}

/** The bound bundles a library has withdrawn, with why ("name (reason)") */
function withdrawnOf(names: readonly string[], skills: ReadonlyMap<string, SkillText>): string[] {
  return names.flatMap((s) => {
    const w = skills.get(s)?.withdrawn;
    return w ? [`${s} (${w})`] : [];
  });
}

export interface JobPlan {
  /** Jobs per agent in trigger order */
  byAgent: Map<string, Job[]>;
  /** Log lines: agents or triggers that do not run in this pass, and why */
  notes: string[];
}

function jobsOf(agent: Agent, version: number, notes: string[], includeDisabled = false): Job[] {
  const jobs: Job[] = [];
  for (const trigger of agent.triggers) {
    const label = `${agent.name}/${trigger.id}`;
    const { effective, issues } = effectiveTrigger(agent, trigger);
    if (issues.length > 0) {
      // Saving rejects such agents; this only guards data written around the registry.
      notes.push(`⚠️  ${label} nicht ausgeführt: ${issues.map((i) => `${i.path}: ${i.message}`).join(" · ")}`);
      continue;
    }
    if (!trigger.enabled && !includeDisabled) continue;
    jobs.push({
      label,
      agent: agent.name,
      agentVersion: version,
      trigger: trigger.id,
      description: trigger.description ?? agent.description,
      match: trigger.match,
      effective,
      ...(agent.budget ? { budget: { ...agent.budget } } : {}),
      ...(agent.sandbox ? { sandbox: { ...agent.sandbox } } : {}),
      delivery: trigger.delivery ?? "new_run",
      ...(trigger.delivery_key ? { deliveryKey: trigger.delivery_key } : {}),
      overlap: trigger.overlap ?? "queue",
    });
  }
  return jobs;
}

/**
 * The jobs of one agent: one per enabled trigger, with the
 * agent's skill texts, whether the agent is on, paused or over its budget —
 * the router queues runs for all of them, the dispatcher decides when they
 * run. `missing` names skill bundles that are gone.
 */
export function agentJobs(
  record: AgentRecord,
  skills: ReadonlyMap<string, SkillText>,
  /** includeDisabled: also switched-off triggers, for a run that began before (it is resumed, not dropped) */
  opts: { includeDisabled?: boolean } = {},
): { jobs: Job[]; notes: string[]; missing: string[] } {
  const notes: string[] = [];
  const missing = record.spec.skills.filter((s) => !skills.has(s));
  const texts = record.spec.skills.flatMap((s) => {
    const t = skills.get(s);
    return t ? [t] : [];
  });
  const jobs = jobsOf(record.spec, record.version, notes, opts.includeDisabled).map((j) => (texts.length > 0 ? { ...j, skills: texts } : j));
  return { jobs, notes, missing };
}

/**
 * What an agent used of its budget today: the runs started today and what the
 * budget of the day has reserved and booked, the higher of each, and
 * the tokens that turns waiting in batches reserved, which count
 * against the budget too. The pool decides by this, and the views show it.
 */
export async function usageToday(store: StateStore, agent: string): Promise<{ runs: number; tokens: number; reserved: number }> {
  const [started, day] = await Promise.all([store.agentUsageToday(agent), store.budgetDay(agent)]);
  return { runs: Math.max(started.runs, day.runs), tokens: Math.max(started.tokens, day.tokens), reserved: day.reserved };
}

/** Whether the tokens used and reserved today reach the daily limit, and how to say so */
function tokensSpent(used: { tokens: number; reserved: number }, max: number): string | null {
  if (used.tokens + used.reserved < max) return null;
  return used.reserved > 0 ? `${used.tokens} + ${used.reserved} vorgemerkt/${max}` : `${used.tokens}/${max}`;
}

/**
 * Why an agent's queued runs have to wait now, or null when they may run:
 * switched off, paused, a skill bundle missing, or its daily budget used up
 * (asked anew before each run, because every run uses some of it).
 */
export async function heldReason(
  record: AgentRecord,
  store: StateStore,
  skills: ReadonlyMap<string, SkillText>,
  /**
   * started: for a run that began and came back to the queue (after a decision
   * on an approval). It goes on even when its agent was switched off since,
   * and holds its place of the day already: only a pause or a missing skill
   * bundle hold it. Tokens are checked before each model call.
   */
  opts: { started?: boolean } = {},
): Promise<string | null> {
  const agent = record.spec;
  if (!agent.enabled && !opts.started) return `Agent "${agent.name}" ist ausgeschaltet`;
  if (agent.paused_reason) return `Agent "${agent.name}" ist pausiert: ${agent.paused_reason}`;
  const missing = agent.skills.filter((s) => !skills.has(s));
  if (missing.length > 0) return `Agent "${agent.name}": Skill-Bündel fehlt: ${missing.join(", ")}`;
  // Only released skills run: a bundle its library withdrew holds the runs until it is released again
  const withdrawn = withdrawnOf(agent.skills, skills);
  if (withdrawn.length > 0) return `Agent "${agent.name}": Skill-Bündel zurückgezogen: ${withdrawn.join(", ")}`;
  // The tenant's day and storage: its new runs wait as those over their agent's budget do
  if (!opts.started) {
    const tenant = await store.tenantHeld?.();
    if (tenant) return tenant;
  }
  if (agent.budget && !opts.started) {
    const used = await usageToday(store, agent.name);
    const { max_runs_per_day: maxRuns, max_tokens_per_day: maxTokens } = agent.budget;
    if (maxRuns !== undefined && used.runs >= maxRuns) return `Agent "${agent.name}": Tagesbudget erreicht (${used.runs}/${maxRuns} Läufe)`;
    const spent = maxTokens !== undefined ? tokensSpent(used, maxTokens) : null;
    if (spent) return `Agent "${agent.name}": Token-Budget erreicht (${spent})`;
  }
  return null;
}

/** Jobs for one pass: disabled, paused and over-budget agents are left out with a note. */
export async function planJobs(
  agents: readonly AgentRecord[],
  store: StateStore,
  onlyAgent?: string,
  skills: ReadonlyMap<string, SkillText> = new Map(),
): Promise<JobPlan> {
  const byAgent = new Map<string, Job[]>();
  const notes: string[] = [];
  for (const record of agents) {
    const agent = record.spec;
    if (onlyAgent !== undefined && agent.name !== onlyAgent) continue;
    if (!agent.enabled) {
      notes.push(`⏸  Agent "${agent.name}" übersprungen — deaktiviert`);
      continue;
    }
    if (agent.paused_reason) {
      notes.push(`⏸  Agent "${agent.name}" übersprungen — pausiert: ${agent.paused_reason}`);
      continue;
    }
    if (agent.budget) {
      const used = await usageToday(store, agent.name);
      const { max_runs_per_day: maxRuns, max_tokens_per_day: maxTokens } = agent.budget;
      if (maxRuns !== undefined && used.runs >= maxRuns) {
        notes.push(`⏸  Agent "${agent.name}": Tagesbudget erreicht (${used.runs}/${maxRuns} Läufe)`);
        continue;
      }
      const spent = maxTokens !== undefined ? tokensSpent(used, maxTokens) : null;
      if (spent) {
        notes.push(`⏸  Agent "${agent.name}": Token-Budget erreicht (${spent})`);
        continue;
      }
    }
    const missing = agent.skills.filter((s) => !skills.has(s));
    if (missing.length > 0) {
      // Saving refuses unknown bundles; an agent whose instructions lean on a vanished one does not run
      notes.push(`⚠️  Agent "${agent.name}" übersprungen — Skill-Bündel fehlt: ${missing.join(", ")}`);
      continue;
    }
    const withdrawn = withdrawnOf(agent.skills, skills);
    if (withdrawn.length > 0) {
      notes.push(`⏸  Agent "${agent.name}" übersprungen — Skill-Bündel zurückgezogen: ${withdrawn.join(", ")}`);
      continue;
    }
    const texts = agent.skills.map((s) => skills.get(s) as SkillText);
    const jobs = jobsOf(agent, record.version, notes).map((j) => (texts.length > 0 ? { ...j, skills: texts } : j));
    if (jobs.length > 0) byAgent.set(agent.name, jobs);
  }
  return { byAgent, notes };
}

/** Does the item belong to this job? Source first, then every given criterion. */
export function matches(job: Job, item: IncomingItem | ItemHead): boolean {
  const head = "payload" in item ? headOf(item) : item;
  // An occurrence of a self-made schedule is for its agent and the trigger whose run made it, whatever their source
  if (head.kind === "schedule" && head.source.startsWith("schedule:")) return head.addressee === job.agent && head.trigger === job.trigger;
  if (head.source !== job.effective.source) return false;
  // A manual run (agents.run) is meant for one agent, even on a shared source
  if (head.addressee !== undefined && head.addressee !== job.agent) return false;
  return matchesCriteria(job.match, head);
}

/**
 * Does the sender fit one text of `from_contains`? A text with a domain after
 * its "@" (`@bank.example`, `billing@bank.example`) must end the address, so
 * its domain is the address's whole domain: `@bank.example` takes
 * `billing@bank.example`, but not `x@bank.example.evil.example`, whose DMARC
 * passes for the attacker's own domain, nor `x@bank.examples.org`. Any other
 * text, one without "@" or ending in it, is a part of the sender, case ignored.
 */
export function senderFits(from: string, text: string): boolean {
  const sender = from.trim().toLowerCase();
  const wanted = text.toLowerCase();
  const at = wanted.lastIndexOf("@");
  if (at === -1 || at === wanted.length - 1) return sender.includes(wanted);
  // The address itself, also where a sender still reads "Name <address>"
  const address = /<([^<>]*)>$/.exec(sender)?.[1]?.trim() ?? sender;
  return address.endsWith(wanted);
}

/** The criteria of a trigger's `match` alone, without source and addressee. */
export function matchesCriteria(m: Match, item: IncomingItem | ItemHead): boolean {
  const head = "payload" in item ? headOf(item) : item;
  const { from, subject } = head;
  if ((m.unseen_only ?? true) && head.seen) return false;
  if (m.folder !== undefined && head.folder !== m.folder) return false;
  if (m.from_contains && !m.from_contains.some((s) => senderFits(from, s))) return false;
  if (m.from_regex && !m.from_regex.some((r) => new RegExp(r, "i").test(from))) return false;
  if (m.subject_contains && !m.subject_contains.some((s) => subject.toLowerCase().includes(s.toLowerCase()))) {
    return false;
  }
  if (m.subject_regex && !m.subject_regex.some((r) => new RegExp(r, "i").test(subject))) return false;
  if (m.has_attachment !== undefined && head.attachments > 0 !== m.has_attachment) return false;
  if (senderAuthRule(m, head) === "pass" && head.auth?.result !== "pass") return false;
  return true;
}

/**
 * What a trigger asks of a mail's sender: `match.sender_auth`
 * as given, else `pass` for a mail whose sender was checked (it came over the
 * SMTP receiver or Mailverse, so its item carries the result) and `any` for
 * every other item. An item from a source that checks no sender never passes:
 * `pass` takes nothing there.
 */
export function senderAuthRule(m: Match, head: Pick<ItemHead, "auth">): "pass" | "any" {
  return m.sender_auth ?? (head.auth ? "pass" : "any");
}

/**
 * A job straight from an agent document, without the store — for tests and
 * one-off runs. Throws if the agent is invalid or has no such trigger.
 */
export function jobFromAgent(input: unknown, triggerId?: string, version = 1): Job {
  const parsed = parseAgent(input);
  if (!parsed.ok) {
    throw new Error(`invalid agent: ${parsed.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`);
  }
  const notes: string[] = [];
  const jobs = jobsOf(parsed.value, version, notes);
  const job = triggerId === undefined ? jobs[0] : jobs.find((j) => j.trigger === triggerId);
  if (!job) throw new Error(`no runnable trigger ${triggerId ?? "(first)"} in agent ${parsed.value.name}: ${notes.join("; ")}`);
  return job;
}
