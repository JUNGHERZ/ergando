// The narrowing rule, generalized: whatever hangs off an agent — a trigger,
// a skill bundle, later a subagent — may never do more than the agent itself.
// Asking for more is an error, not a silent trim: otherwise tightening the
// agent's policy would go unnoticed where a trigger repeats the old values.
//
// effectiveTrigger() is also what the core uses to learn which
// tools, recipients and paths apply to a run.

import { ASK_TOOL, FAST_PATH_TOOLS, MCP_TOOL_RE, SENDER_CHECKING_KINDS, WAIT_TOOL_NAMES } from "./names.js";
import { keyed, type RegistryIssue } from "./issues.js";
import { intersectPatterns, patternCovered, uncovered } from "../egress/hosts.js";
import { durationMs, type Agent, type FastPath, type ModelOverride, type Network, type Restricted, type SkillManifest, type Trigger } from "./schema.js";
import type { SandboxPlacement } from "../sandbox/types.js";

/** What applies when the agent leaves a limit open. */
export const POLICY_DEFAULTS = {
  max_turns: 8,
  network: "none" as Network,
  max_parallel: 1,
  max_wait: "7d",
  min_check_interval: "60s",
  max_wakes_per_hour: 12,
  // Self-scheduled runs (schedule.create)
  max_schedules: 5,
  min_schedule_interval: "15m",
  max_schedule_age: "30d",
  // notion.* reaches the item's own page only
  notion_targets: ["item"] as readonly string[],
  // Delegation within a run: threads at once, and in all
  max_threads: 3,
  max_delegations: 10,
} as const;

/** How much a network allows: allowlist (only allow_hosts, through the egress proxy) lies between none and public */
export const NETWORK_RANK: Record<Network, number> = { none: 0, allowlist: 1, public: 2 };

/**
 * The network both allow, and with allowlist the hosts both allow:
 * public allows every host, so with one side public the other's hosts hold.
 */
export function narrowNetwork(
  frozen: { network?: Network | undefined; allow_hosts?: readonly string[] | undefined },
  now: { network?: Network | undefined; allow_hosts?: readonly string[] | undefined },
): { network: Network; allow_hosts: string[] } {
  const a = frozen.network ?? "none";
  const b = now.network ?? "none";
  const network = NETWORK_RANK[a] <= NETWORK_RANK[b] ? a : b;
  if (network !== "allowlist") return { network, allow_hosts: [] };
  const hosts =
    a === "public" ? [...(now.allow_hosts ?? [])] : b === "public" ? [...(frozen.allow_hosts ?? [])] : intersectPatterns(frozen.allow_hosts ?? [], now.allow_hosts ?? []);
  return { network, allow_hosts: hosts };
}

export interface EffectivePolicy {
  forward_recipients: string[];
  /** Memory stores the run may read, and those it may write: the agent's, a trigger cannot change them */
  memory: Array<{ store: string; access: "read" | "write" }>;
  allowed_paths: string[];
  max_turns: number;
  max_tokens?: number;
  network: Network;
  max_parallel: number;
  /** Tools whose calls wait for a human's approval: the agent's and the trigger's together */
  approval: string[];
  /** Who gets the mail to approve or deny (the agent's; empty: the default address) */
  approvers: string[];
  /** The longest a run may sleep on a wait tool, in ms */
  max_wait_ms: number;
  /** Hosts a watcher may check over https; the shortest time between two checks, in ms */
  watch_hosts: string[];
  min_check_ms: number;
  /** How often a run may wake in an hour */
  max_wakes_per_hour: number;
  /** Self-scheduled runs: open schedules the agent may hold, the shortest time between two occurrences and the longest life of one, in ms */
  max_schedules: number;
  min_schedule_interval_ms: number;
  max_schedule_age_ms: number;
  /** Hosts a sandbox with the network allowlist reaches through the egress proxy: patterns, the trigger's within the agent's */
  allow_hosts: string[];
  /** Vaults whose environment_variable entries reach the sandbox as placeholders: the agent's, in its order */
  vaults: string[];
  /** Where notion.* may read and write: `item` and names of Notion sources, the trigger's within the agent's */
  notion_targets: string[];
  /** Agents whose role a thread may borrow, the trigger's within the agent's */
  delegate_to: string[];
  /** Threads of a run at once, and in all */
  max_threads: number;
  max_delegations: number;
}

/** Everything that applies when a trigger fires. */
export interface EffectiveTrigger {
  agent: string;
  trigger: string;
  source: string;
  instruction: string;
  task?: string;
  tools: string[];
  policy: EffectivePolicy;
  /** Agent model with the trigger's overrides; may lack a name (then the default model applies) */
  model?: ModelOverride;
  skills: string[];
  fast_path?: FastPath;
  /** Set if no model may see the content: only the fast path may run */
  restricted?: Restricted;
  /** Set if nothing runs: agent disabled or paused, trigger disabled */
  blocked?: string;
  /**
   * No hurry: the run's model turns go through batches at half the price, where its provider
   * offers them; never for a fast path, a dry run or the assistant
   */
  batch?: true;
  /** Where the run's sandbox may run: the agent's runners and requirements, narrowed by the trigger's */
  placement?: SandboxPlacement;
}

/** A path lies within a root if it is the root or a folder below it. */
export function pathWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}


function quoted(list: readonly string[]): string {
  return list.map((x) => `"${x}"`).join(", ");
}

/**
 * Applies the narrowing rule to one trigger. `at` is the trigger's path for
 * messages (e.g. `["triggers", 1]`). The effective values never contain
 * anything the agent does not allow, even where issues are reported.
 */
export function effectiveTrigger(
  agent: Agent,
  trigger: Trigger,
  at: readonly PropertyKey[] = [],
): { effective: EffectiveTrigger; issues: RegistryIssue[] } {
  const issues: RegistryIssue[] = [];
  const ap = agent.policy;
  const tp = trigger.policy ?? {};

  // Tools: a subset of the agent's
  let tools = agent.tools;
  if (trigger.tools) {
    const extra = trigger.tools.filter((t) => !agent.tools.includes(t));
    if (extra.length > 0) {
      issues.push(keyed([...at, "tools"], "widens", "issue.widens_tools", { list: quoted(extra) }));
    }
    tools = trigger.tools.filter((t) => agent.tools.includes(t));
  }

  // Recipients: a subset of the agent's
  const agentRecipients = ap.forward_recipients ?? [];
  let recipients = agentRecipients;
  if (tp.forward_recipients) {
    const extra = tp.forward_recipients.filter((r) => !agentRecipients.includes(r));
    if (extra.length > 0) {
      issues.push(
        keyed([...at, "policy", "forward_recipients"], "widens", "issue.widens_recipients", { list: quoted(extra) }),
      );
    }
    recipients = tp.forward_recipients.filter((r) => agentRecipients.includes(r));
  }

  // Paths: each one inside one of the agent's folders
  const agentPaths = ap.allowed_paths ?? [];
  let paths = agentPaths;
  if (tp.allowed_paths) {
    const outside = tp.allowed_paths.filter((p) => !agentPaths.some((root) => pathWithin(p, root)));
    if (outside.length > 0) {
      issues.push(keyed([...at, "policy", "allowed_paths"], "widens", "issue.widens_paths", { list: quoted(outside) }));
    }
    paths = tp.allowed_paths.filter((p) => agentPaths.some((root) => pathWithin(p, root)));
  }

  // Notion targets: the agent's, or `item` alone; a trigger only names fewer
  const agentTargets = [...new Set(ap.notion_targets ?? POLICY_DEFAULTS.notion_targets)];
  let notionTargets = agentTargets;
  if (tp.notion_targets) {
    const extra = tp.notion_targets.filter((x) => !agentTargets.includes(x));
    if (extra.length > 0) issues.push(keyed([...at, "policy", "notion_targets"], "widens", "issue.widens_notion_targets", { list: quoted(extra) }));
    notionTargets = [...new Set(tp.notion_targets.filter((x) => agentTargets.includes(x)))];
  }

  // Agents a thread may borrow a role from: a trigger only names fewer
  const agentDelegates = [...new Set(ap.delegate_to ?? [])];
  let delegates = agentDelegates;
  if (tp.delegate_to) {
    const extra = tp.delegate_to.filter((x) => !agentDelegates.includes(x));
    if (extra.length > 0) issues.push(keyed([...at, "policy", "delegate_to"], "widens", "issue.widens_delegate_to", { list: quoted(extra) }));
    delegates = [...new Set(tp.delegate_to.filter((x) => agentDelegates.includes(x)))];
  }
  const agentThreads = ap.max_threads ?? POLICY_DEFAULTS.max_threads;
  let maxThreads = agentThreads;
  if (tp.max_threads !== undefined) {
    if (tp.max_threads > agentThreads) issues.push(keyed([...at, "policy", "max_threads"], "widens", "issue.above_agent", { value: tp.max_threads, max: agentThreads }));
    maxThreads = Math.min(tp.max_threads, agentThreads);
  }
  const agentDelegations = ap.max_delegations ?? POLICY_DEFAULTS.max_delegations;
  let maxDelegations = agentDelegations;
  if (tp.max_delegations !== undefined) {
    if (tp.max_delegations > agentDelegations) {
      issues.push(keyed([...at, "policy", "max_delegations"], "widens", "issue.above_agent", { value: tp.max_delegations, max: agentDelegations }));
    }
    maxDelegations = Math.min(tp.max_delegations, agentDelegations);
  }

  // Limits: never above the agent's (or its default)
  const agentTurns = ap.max_turns ?? POLICY_DEFAULTS.max_turns;
  let maxTurns = agentTurns;
  if (tp.max_turns !== undefined) {
    if (tp.max_turns > agentTurns) {
      issues.push(keyed([...at, "policy", "max_turns"], "widens", "issue.above_agent", { value: tp.max_turns, max: agentTurns }));
    }
    maxTurns = Math.min(tp.max_turns, agentTurns);
  }

  let maxTokens = ap.max_tokens;
  if (tp.max_tokens !== undefined) {
    if (ap.max_tokens !== undefined && tp.max_tokens > ap.max_tokens) {
      issues.push(keyed([...at, "policy", "max_tokens"], "widens", "issue.above_agent", { value: tp.max_tokens, max: ap.max_tokens }));
    }
    maxTokens = ap.max_tokens === undefined ? tp.max_tokens : Math.min(tp.max_tokens, ap.max_tokens);
  }

  // The longest sleep: never above the agent's (or its default)
  const agentWait = durationMs(ap.max_wait ?? POLICY_DEFAULTS.max_wait);
  let maxWait = agentWait;
  if (tp.max_wait !== undefined) {
    if (durationMs(tp.max_wait) > agentWait) {
      issues.push(keyed([...at, "policy", "max_wait"], "widens", "issue.above_agent", { value: tp.max_wait, max: ap.max_wait ?? POLICY_DEFAULTS.max_wait }));
    }
    maxWait = Math.min(durationMs(tp.max_wait), agentWait);
  }

  // Hosts a watcher may check: a trigger may name fewer, never others
  const agentHosts = ap.watch_hosts ?? [];
  let watchHosts = [...agentHosts];
  if (tp.watch_hosts) {
    const foreign = tp.watch_hosts.filter((h) => !agentHosts.includes(h));
    if (foreign.length > 0) issues.push(keyed([...at, "policy", "watch_hosts"], "widens", "issue.widens_hosts", { list: quoted(foreign) }));
    watchHosts = tp.watch_hosts.filter((h) => agentHosts.includes(h));
  }
  // Checks no more often than the agent allows: a trigger may only space them out more
  const agentCheck = durationMs(ap.min_check_interval ?? POLICY_DEFAULTS.min_check_interval);
  let minCheck = agentCheck;
  if (tp.min_check_interval !== undefined) {
    if (durationMs(tp.min_check_interval) < agentCheck) {
      issues.push(keyed([...at, "policy", "min_check_interval"], "widens", "issue.below_agent", { value: tp.min_check_interval, min: ap.min_check_interval ?? POLICY_DEFAULTS.min_check_interval }));
    }
    minCheck = Math.max(durationMs(tp.min_check_interval), agentCheck);
  }

  // Wakes per hour: never more than the agent's
  const agentWakes = ap.max_wakes_per_hour ?? POLICY_DEFAULTS.max_wakes_per_hour;
  let maxWakes = agentWakes;
  if (tp.max_wakes_per_hour !== undefined) {
    if (tp.max_wakes_per_hour > agentWakes) {
      issues.push(keyed([...at, "policy", "max_wakes_per_hour"], "widens", "issue.above_agent", { value: tp.max_wakes_per_hour, max: agentWakes }));
    }
    maxWakes = Math.min(tp.max_wakes_per_hour, agentWakes);
  }

  // Self-scheduled runs: a trigger may allow fewer schedules, space them out more and let them live shorter, never the other way
  const agentSchedules = ap.max_schedules ?? POLICY_DEFAULTS.max_schedules;
  let maxSchedules = agentSchedules;
  if (tp.max_schedules !== undefined) {
    if (tp.max_schedules > agentSchedules) {
      issues.push(keyed([...at, "policy", "max_schedules"], "widens", "issue.above_agent", { value: tp.max_schedules, max: agentSchedules }));
    }
    maxSchedules = Math.min(tp.max_schedules, agentSchedules);
  }
  const agentInterval = durationMs(ap.min_schedule_interval ?? POLICY_DEFAULTS.min_schedule_interval);
  let minInterval = agentInterval;
  if (tp.min_schedule_interval !== undefined) {
    if (durationMs(tp.min_schedule_interval) < agentInterval) {
      issues.push(keyed([...at, "policy", "min_schedule_interval"], "widens", "issue.below_agent", { value: tp.min_schedule_interval, min: ap.min_schedule_interval ?? POLICY_DEFAULTS.min_schedule_interval }));
    }
    minInterval = Math.max(durationMs(tp.min_schedule_interval), agentInterval);
  }
  const agentAge = durationMs(ap.max_schedule_age ?? POLICY_DEFAULTS.max_schedule_age);
  let maxAge = agentAge;
  if (tp.max_schedule_age !== undefined) {
    if (durationMs(tp.max_schedule_age) > agentAge) {
      issues.push(keyed([...at, "policy", "max_schedule_age"], "widens", "issue.above_agent", { value: tp.max_schedule_age, max: ap.max_schedule_age ?? POLICY_DEFAULTS.max_schedule_age }));
    }
    maxAge = Math.min(durationMs(tp.max_schedule_age), agentAge);
  }

  const agentNetwork = ap.network ?? POLICY_DEFAULTS.network;
  let network = agentNetwork;
  if (tp.network !== undefined) {
    if (NETWORK_RANK[tp.network] > NETWORK_RANK[agentNetwork]) {
      issues.push(keyed([...at, "policy", "network"], "widens", "issue.widens_network", { value: tp.network, agent: agentNetwork }));
    } else {
      network = tp.network;
    }
  }

  // Hosts the egress proxy lets through: a trigger may name fewer, never others; a host or wildcard the
  // agent's patterns do not cover widens. With the agent's public network every host is allowed, so any a trigger
  // names are a narrowing: they make its network the allowlist of just these hosts, also when the trigger keeps
  // the agent's network or says public (otherwise the runs would reach every host, and an agent
  // switched from allowlist to public would take the narrowing of its triggers away without a word)
  const agentAllow = ap.allow_hosts ?? [];
  let allowHosts = [...agentAllow];
  if (tp.allow_hosts) {
    if (agentNetwork === "public") {
      allowHosts = [...tp.allow_hosts];
      if (network === "public") network = "allowlist";
    } else {
      const foreign = uncovered(tp.allow_hosts, agentAllow);
      if (foreign.length > 0) issues.push(keyed([...at, "policy", "allow_hosts"], "widens", "issue.widens_allow_hosts", { list: quoted(foreign) }));
      allowHosts = tp.allow_hosts.filter((h) => patternCovered(h, agentAllow));
    }
  }

  // Approvals: a trigger may add some (more approvals are fewer rights), never drop the agent's;
  // one for a tool the agent does not have would never apply
  const strayApprovals = (tp.approval ?? []).filter((t) => !agent.tools.includes(t));
  if (strayApprovals.length > 0) {
    issues.push(keyed([...at, "policy", "approval"], "unknown_reference", "issue.approval_not_a_tool", { list: quoted(strayApprovals) }));
  }
  // A wait tool changes nothing outside and never waits for an approval: saving rejects a rule for one
  // (checkAgent); one stored before that is left out here instead of stopping the trigger.
  // Nor does human.ask, which waits for a human already
  const approval = [...new Set([...(ap.approval ?? []), ...(tp.approval ?? [])])].filter((t) => tools.includes(t) && !WAIT_TOOL_NAMES.has(t) && t !== ASK_TOOL);

  const policy: EffectivePolicy = {
    forward_recipients: recipients,
    memory: (agent.memory ?? []).map((b) => ({ store: b.store, access: b.access })),
    allowed_paths: paths,
    max_turns: maxTurns,
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
    network,
    max_parallel: ap.max_parallel ?? POLICY_DEFAULTS.max_parallel,
    approval,
    approvers: [...(ap.approvers ?? [])],
    max_wait_ms: maxWait,
    watch_hosts: watchHosts,
    min_check_ms: minCheck,
    max_wakes_per_hour: maxWakes,
    max_schedules: maxSchedules,
    min_schedule_interval_ms: minInterval,
    max_schedule_age_ms: maxAge,
    allow_hosts: allowHosts,
    vaults: [...(agent.vaults ?? [])],
    notion_targets: notionTargets,
    delegate_to: delegates,
    max_threads: maxThreads,
    max_delegations: maxDelegations,
  };

  // The fast path must fit into what the trigger may do
  if (trigger.fast_path) {
    const fp = trigger.fast_path;
    const tool = FAST_PATH_TOOLS[fp.action];
    if (!tools.includes(tool)) {
      issues.push(keyed([...at, "fast_path", "action"], "not_allowed", "issue.fast_path_tool", { action: fp.action, tool }));
    }
    if (fp.action === "forward" && !recipients.includes(fp.params.to)) {
      issues.push(keyed([...at, "fast_path", "params", "to"], "not_allowed", "issue.fast_path_recipient", { to: fp.params.to }));
    }
    if (fp.action === "save_attachments" && !paths.some((root) => pathWithin(fp.params.folder, root))) {
      issues.push(keyed([...at, "fast_path", "params", "folder"], "not_allowed", "issue.fast_path_folder", { folder: fp.params.folder }));
    }
    // No hurry is for model turns: a fast path has none
    if (trigger.batch) issues.push(keyed([...at, "batch"], "not_allowed", "issue.batch_fast_path"));
  }

  const placement = narrowPlacement(agent, trigger, at, issues);

  const model = agent.model || trigger.model ? { ...agent.model, ...trigger.model } : undefined;
  const restricted = agent.restricted ?? trigger.restricted;
  const blocked = !agent.enabled
    ? `agent "${agent.name}" is disabled`
    : agent.paused_reason
      ? `agent "${agent.name}" is paused: ${agent.paused_reason}`
      : !trigger.enabled
        ? `trigger "${trigger.id}" is disabled`
        : undefined;

  const effective: EffectiveTrigger = {
    agent: agent.name,
    trigger: trigger.id,
    source: trigger.source,
    instruction: agent.instruction,
    ...(trigger.task !== undefined ? { task: trigger.task } : {}),
    tools,
    policy,
    ...(model ? { model } : {}),
    skills: agent.skills,
    ...(trigger.fast_path ? { fast_path: trigger.fast_path } : {}),
    ...(restricted ? { restricted } : {}),
    ...(blocked ? { blocked } : {}),
    ...(trigger.batch ? { batch: true as const } : {}),
    ...(placement ? { placement } : {}),
  };
  return { effective, issues };
}

/**
 * Where a trigger's runs may place their sandbox: runners the agent names (a trigger may name fewer; where
 * the agent names none, any it names are a narrowing) and the agent's requirements with the trigger's added (a
 * trigger that asks for another node, location or architecture than the agent widens); the agent's strategy.
 */
function narrowPlacement(agent: Agent, trigger: Trigger, at: readonly PropertyKey[], issues: RegistryIssue[]): SandboxPlacement | undefined {
  const as = agent.sandbox;
  const ts = trigger.sandbox;
  let runners = as?.runners ? [...as.runners] : undefined;
  if (ts?.runners) {
    if (runners) {
      const allowed = runners;
      const extra = ts.runners.filter((r) => !allowed.includes(r));
      if (extra.length > 0) issues.push(keyed([...at, "sandbox", "runners"], "widens", "issue.widens_runners", { list: quoted(extra) }));
      runners = ts.runners.filter((r) => allowed.includes(r));
    } else {
      runners = [...ts.runners];
    }
  }
  const requires: NonNullable<SandboxPlacement["requires"]> = { ...(as?.requires ?? {}) };
  if (as?.requires?.labels) requires.labels = [...as.requires.labels];
  for (const field of ["node", "location", "arch"] as const) {
    const want = ts?.requires?.[field];
    if (want === undefined) continue;
    const has = requires[field];
    if (has !== undefined && has !== want) issues.push(keyed([...at, "sandbox", "requires", field], "widens", "issue.widens_requires", { field, value: want, agent: has }));
    else requires[field] = want;
  }
  if (ts?.requires?.labels) requires.labels = [...new Set([...(requires.labels ?? []), ...ts.requires.labels])];
  const hasRequires = Object.keys(requires).length > 0;
  if (!runners && !hasRequires && !as?.strategy) return undefined;
  return {
    ...(runners ? { runners: [...new Set(runners)] } : {}),
    ...(hasRequires ? { requires } : {}),
    ...(as?.strategy ? { strategy: as.strategy } : {}),
  };
}

/**
 * What an agent allows by itself, without a trigger: a thread that borrows its role is
 * narrowed by these besides the run's rights. Its tools and policy as a trigger that narrows nothing sees them.
 */
export function agentPolicy(agent: Agent): { tools: string[]; policy: EffectivePolicy } {
  const { effective } = effectiveTrigger(agent, { id: "delegate", source: "delegate", enabled: true, match: {} });
  return { tools: effective.tools, policy: effective.policy };
}

function duplicates(list: readonly string[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const x of list) (seen.has(x) ? dup : seen).add(x);
  return [...dup];
}

/** Every rule inside one agent document that the schema alone cannot express. */
export function checkAgent(agent: Agent): RegistryIssue[] {
  const issues: RegistryIssue[] = [];
  const lists: [string, readonly string[]][] = [
    ["tools", agent.tools],
    ["skills", agent.skills],
    ["memory", (agent.memory ?? []).map((b) => b.store)],
    ["vaults", agent.vaults ?? []],
    ["triggers", agent.triggers.map((t) => t.id)],
  ];
  for (const [field, list] of lists) {
    const dup = duplicates(list);
    if (dup.length > 0) issues.push(keyed([field], "duplicate", "issue.duplicate", { list: quoted(dup) }));
  }
  // The runners of the sandbox, each once
  const dupRunners = duplicates(agent.sandbox?.runners ?? []);
  if (dupRunners.length > 0) issues.push(keyed(["sandbox", "runners"], "duplicate", "issue.duplicate", { list: quoted(dupRunners) }));
  // An approval for a tool the agent does not have would never apply
  const stray = (agent.policy.approval ?? []).filter((t) => !agent.tools.includes(t));
  if (stray.length > 0) issues.push(keyed(["policy", "approval"], "unknown_reference", "issue.approval_not_a_tool", { list: quoted(stray) }));
  // A wait tool changes nothing outside and never waits for an approval: a rule for it would not hold.
  // Checked here, on saving, and not in effectiveTrigger, which the runtime also
  // uses: an agent saved before the rule keeps its triggers, the rule is just left out
  const waiting = (agent.policy.approval ?? []).filter((t) => WAIT_TOOL_NAMES.has(t));
  if (waiting.length > 0) issues.push(keyed(["policy", "approval"], "invalid", "issue.approval_wait_tool", { list: quoted(waiting) }));
  // A question waits for a human already: an approval of it would ask twice
  if ((agent.policy.approval ?? []).includes(ASK_TOOL)) issues.push(keyed(["policy", "approval"], "invalid", "issue.approval_ask_tool", { tool: ASK_TOOL }));
  agent.triggers.forEach((trigger, i) => {
    issues.push(...effectiveTrigger(agent, trigger, ["triggers", i]).issues);
    const waitApprovals = (trigger.policy?.approval ?? []).filter((t) => WAIT_TOOL_NAMES.has(t));
    if (waitApprovals.length > 0) issues.push(keyed(["triggers", i, "policy", "approval"], "invalid", "issue.approval_wait_tool", { list: quoted(waitApprovals) }));
    if ((trigger.policy?.approval ?? []).includes(ASK_TOOL)) issues.push(keyed(["triggers", i, "policy", "approval"], "invalid", "issue.approval_ask_tool", { tool: ASK_TOOL }));
  });
  return issues;
}

/**
 * The tools of a skill bundle's allowed-tools the agent does not have, in their order: what the bundle would widen.
 * Empty when they lie within its tools or the bundle names none. Saving checks it (checkSkillManifest), and the
 * detail of a bundle on the skills page shows it.
 */
export function skillWidens(agent: Agent, manifest: SkillManifest): string[] {
  return (manifest["allowed-tools"] ?? []).filter((t) => !agent.tools.includes(t));
}

/** A skill bundle's allowed-tools must lie within the agent's tools. */
export function checkSkillManifest(agent: Agent, manifest: SkillManifest, at: readonly PropertyKey[] = []): RegistryIssue[] {
  const extra = skillWidens(agent, manifest);
  return extra.length > 0
    ? [keyed([...at, "allowed-tools"], "widens", "issue.skill_widens", { skill: manifest.name, list: quoted(extra), agent: agent.name })]
    : [];
}

/** Everything an agent uses lies in its own group; what is unknown the other checks name */
function checkGroups(
  agent: Agent,
  g: { group: string; sources: ReadonlyMap<string, string>; memory: ReadonlyMap<string, string>; vaults: ReadonlyMap<string, string>; mcp: ReadonlyMap<string, string>; agents: ReadonlyMap<string, string> },
): RegistryIssue[] {
  const issues: RegistryIssue[] = [];
  const other = (of: ReadonlyMap<string, string>, name: string, path: Array<string | number>, key: "issue.other_group_source" | "issue.other_group_memory" | "issue.other_group_vault" | "issue.other_group_mcp" | "issue.other_group_agent"): void => {
    const group = of.get(name);
    if (group !== undefined && group !== g.group) issues.push(keyed(path, "not_allowed", key, { name, group: g.group }));
  };
  agent.triggers.forEach((t, i) => other(g.sources, t.source, ["triggers", i, "source"], "issue.other_group_source"));
  const targets = (list: readonly string[] | undefined, at: Array<string | number>): void =>
    (list ?? []).forEach((name, i) => {
      if (name !== "item") other(g.sources, name, [...at, i], "issue.other_group_source");
    });
  targets(agent.policy?.notion_targets, ["policy", "notion_targets"]);
  agent.triggers.forEach((t, i) => targets(t.policy?.notion_targets, ["triggers", i, "policy", "notion_targets"]));
  (agent.memory ?? []).forEach((b, i) => other(g.memory, b.store, ["memory", i, "store"], "issue.other_group_memory"));
  (agent.vaults ?? []).forEach((name, i) => other(g.vaults, name, ["vaults", i], "issue.other_group_vault"));
  agent.tools.forEach((name, i) => {
    const m = MCP_TOOL_RE.exec(name);
    if (m) other(g.mcp, m[1]!, ["tools", i], "issue.other_group_mcp");
  });
  const delegates = (list: readonly string[] | undefined, at: Array<string | number>): void =>
    (list ?? []).forEach((name, i) => {
      if (name !== agent.name) other(g.agents, name, [...at, i], "issue.other_group_agent");
    });
  delegates(agent.policy?.delegate_to, ["policy", "delegate_to"]);
  agent.triggers.forEach((t, i) => delegates(t.policy?.delegate_to, ["triggers", i, "policy", "delegate_to"]));
  return issues;
}

/** What the agent refers to must exist; known skill bundles must fit into the agent. */
export function checkReferences(
  agent: Agent,
  refs: {
    sources?: ReadonlySet<string>;
    /** The kind of each source by name: `match.sender_auth: pass` needs one that checks a sender */
    sourceKinds?: ReadonlyMap<string, string>;
    skills?: ReadonlyMap<string, SkillManifest>;
    memory?: ReadonlySet<string>;
    /** The access lists of the stores that have one: agent name to read or write */
    memoryAccess?: ReadonlyMap<string, Readonly<Record<string, "read" | "write">>>;
    /** The vaults by name, and whether each is archived */
    vaults?: ReadonlyMap<string, boolean>;
    /** External MCP servers by name with the names of their pinned tools */
    mcp?: ReadonlyMap<string, ReadonlySet<string>>;
    /** The sources of kind notion: the only names notion_targets takes beside `item` */
    notionSources?: ReadonlySet<string>;
    /** The saved agents not in the trash: delegate_to names only these, or the agent itself */
    agents?: ReadonlySet<string>;
    /**
     * The agent's group and the groups of what it names: it uses only sources, memory stores, vaults,
     * external MCP servers and agents to delegate to of its own group
     */
    groups?: {
      group: string;
      sources: ReadonlyMap<string, string>;
      memory: ReadonlyMap<string, string>;
      vaults: ReadonlyMap<string, string>;
      mcp: ReadonlyMap<string, string>;
      agents: ReadonlyMap<string, string>;
    };
  },
): RegistryIssue[] {
  const issues: RegistryIssue[] = [];
  if (refs.groups) issues.push(...checkGroups(agent, refs.groups));
  if (refs.agents) {
    const check = (list: readonly string[] | undefined, at: Array<string | number>): void => {
      (list ?? []).forEach((name, i) => {
        if (name !== agent.name && !refs.agents?.has(name)) issues.push(keyed([...at, i], "unknown_reference", "issue.unknown_agent", { name }));
      });
    };
    check(agent.policy?.delegate_to, ["policy", "delegate_to"]);
    agent.triggers.forEach((t, i) => check(t.policy?.delegate_to, ["triggers", i, "policy", "delegate_to"]));
  }
  // A tool of an external MCP server must be pinned there: one that is gone (the server deleted, the tool no
  // longer in its pinned list) is named until it is removed
  if (refs.mcp) {
    agent.tools.forEach((name, i) => {
      const m = MCP_TOOL_RE.exec(name);
      if (!m) return;
      const pinned = refs.mcp?.get(m[1]!);
      if (!pinned) issues.push(keyed(["tools", i], "unknown_reference", "issue.unknown_mcp_server", { name: m[1]!, tool: name }));
      else if (!pinned.has(m[2]!)) issues.push(keyed(["tools", i], "unknown_reference", "issue.unknown_mcp_tool", { name: m[2]!, server: m[1]!, tool: name }));
    });
  }
  if (refs.notionSources) {
    const check = (list: readonly string[] | undefined, at: Array<string | number>): void => {
      (list ?? []).forEach((name, i) => {
        if (name !== "item" && !refs.notionSources?.has(name)) issues.push(keyed([...at, i], "unknown_reference", "issue.notion_target_unknown", { name }));
      });
    };
    check(agent.policy?.notion_targets, ["policy", "notion_targets"]);
    agent.triggers.forEach((t, i) => check(t.policy?.notion_targets, ["triggers", i, "policy", "notion_targets"]));
  }
  if (refs.sources) {
    agent.triggers.forEach((t, i) => {
      if (!refs.sources?.has(t.source)) {
        issues.push(keyed(["triggers", i, "source"], "unknown_reference", "issue.unknown_source", { name: t.source }));
      }
    });
  }
  // Only a mail over the SMTP receiver or Mailverse carries a checked sender: `pass` elsewhere would take nothing
  if (refs.sourceKinds) {
    agent.triggers.forEach((t, i) => {
      const kind = refs.sourceKinds?.get(t.source);
      if (t.match.sender_auth === "pass" && kind !== undefined && !SENDER_CHECKING_KINDS.has(kind)) {
        issues.push(keyed(["triggers", i, "match", "sender_auth"], "invalid", "issue.sender_auth_kind", { name: t.source, kind }));
      }
      // Such a mail lies in no mailbox: nothing to move it in, nothing to mark as read
      const action = t.fast_path?.action;
      if ((action === "move" || action === "mark_seen") && kind !== undefined && SENDER_CHECKING_KINDS.has(kind)) {
        issues.push(keyed(["triggers", i, "fast_path", "action"], "invalid", "issue.fast_path_no_mailbox", { action, name: t.source, kind }));
      }
    });
  }
  if (refs.skills) {
    agent.skills.forEach((name, i) => {
      const manifest = refs.skills?.get(name);
      if (!manifest) issues.push(keyed(["skills", i], "unknown_reference", "issue.unknown_skill", { name }));
      else issues.push(...checkSkillManifest(agent, manifest, ["skills", i]));
    });
  }
  if (refs.memory) {
    (agent.memory ?? []).forEach((b, i) => {
      if (!refs.memory?.has(b.store)) issues.push(keyed(["memory", i, "store"], "unknown_reference", "issue.unknown_memory_store", { name: b.store }));
    });
  }
  // A store with an access list: only the agents on it bind it, and one listed to read never writes
  if (refs.memoryAccess) {
    (agent.memory ?? []).forEach((b, i) => {
      const list = refs.memoryAccess?.get(b.store);
      if (!list) return;
      const granted = Object.hasOwn(list, agent.name) ? list[agent.name] : undefined;
      if (!granted) issues.push(keyed(["memory", i, "store"], "not_allowed", "issue.memory_not_granted", { name: b.store, agent: agent.name }));
      else if (granted === "read" && b.access === "write") issues.push(keyed(["memory", i, "access"], "widens", "issue.memory_read_only", { name: b.store, agent: agent.name }));
    });
  }
  // A bound vault must exist and be in use: an archived one has no values left
  if (refs.vaults) {
    (agent.vaults ?? []).forEach((name, i) => {
      const archived = refs.vaults?.get(name);
      if (archived === undefined) issues.push(keyed(["vaults", i], "unknown_reference", "issue.unknown_vault", { name }));
      else if (archived) issues.push(keyed(["vaults", i], "unknown_reference", "issue.vault_archived", { name }));
    });
  }
  return issues;
}
