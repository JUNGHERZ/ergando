// Model settings against what the model can do. Checked when
// an agent is saved: its model and every trigger's override, merged with the
// agent's. Without `provider` the default connection from the environment
// applies, which speaks the Anthropic Messages API. Providers are checked for
// their fallback when they are saved. A trigger without hurry
// needs a provider that offers batches.

import { isAnthropicDirect } from "../model/anthropic.js";
import { effortRank, modelSupport, type LiveCapabilities } from "../model/capabilities.js";
import { keyed, type RegistryIssue } from "./issues.js";
import type { Agent, ModelOverride, Provider } from "./schema.js";

/** Live capabilities a provider's Models API reported, if any were loaded. */
export type CapabilityLookup = (provider: string | undefined, model: string) => LiveCapabilities | undefined;

/** Defaults from the environment that a model without a name falls back to. */
export interface ModelDefaults {
  /** LLM_MODEL: the model a run uses without a name, on the default connection and on a named Anthropic provider alike */
  model?: string;
  /** Whether the default connection offers batches: LLM_BASE_URL is Anthropic directly */
  batch?: boolean;
}

/**
 * Whether a provider offers Anthropic's Message Batches API: Anthropic directly
 * (api.anthropic.com) or a provider of kind anthropic with `batch: true`; without a provider, the default
 * connection as `defaults` says. An OpenAI-compatible provider never does.
 */
export function offersBatches(provider: Provider | undefined, defaults: ModelDefaults = {}): boolean {
  if (!provider) return defaults.batch === true;
  return provider.kind === "anthropic" && (provider.batch === true || isAnthropicDirect(provider.base_url));
}

/** A trigger without hurry: its model, merged with the agent's, runs on a provider that offers batches */
export function checkBatch(model: ModelOverride, at: readonly PropertyKey[], providers: ReadonlyMap<string, Provider>, defaults: ModelDefaults = {}): RegistryIssue[] {
  const name = model.provider;
  const provider = name === undefined ? undefined : providers.get(name);
  // An unknown provider is said by the model's check
  if (name !== undefined && !provider) return [];
  if (offersBatches(provider, defaults)) return [];
  return [provider ? keyed(at, "not_allowed", "issue.batch_provider", { provider: provider.name }) : keyed(at, "not_allowed", "issue.batch_default")];
}

/** A provider's batches: only one of kind anthropic speaks Anthropic's Message Batches API */
export function checkProviderBatch(spec: Provider): RegistryIssue[] {
  return spec.batch && spec.kind !== "anthropic" ? [keyed(["batch"], "not_allowed", "issue.batch_openai")] : [];
}

/** The agent's model and every trigger's override (merged with the agent's model). */
export function checkModels(
  agent: Agent,
  providers: ReadonlyMap<string, Provider>,
  live?: CapabilityLookup,
  defaults: ModelDefaults = {},
): RegistryIssue[] {
  const issues: RegistryIssue[] = [];
  if (agent.model) issues.push(...checkModel(agent.model, ["model"], providers, live, defaults));
  agent.triggers.forEach((t, i) => {
    if (t.model) issues.push(...checkModel({ ...agent.model, ...t.model }, ["triggers", i, "model"], providers, live, defaults));
    if (t.batch) issues.push(...checkBatch({ ...agent.model, ...t.model }, ["triggers", i, "batch"], providers, defaults));
  });
  return issues;
}

export function checkModel(
  model: ModelOverride,
  at: readonly PropertyKey[],
  providers: ReadonlyMap<string, Provider>,
  live?: CapabilityLookup,
  defaults: ModelDefaults = {},
): RegistryIssue[] {
  const issues: RegistryIssue[] = [];
  const providerName = model.provider;
  const provider = providerName === undefined ? undefined : providers.get(providerName);
  if (providerName !== undefined && !provider) {
    return [keyed([...at, "provider"], "unknown_reference", "issue.unknown_provider", { name: providerName })];
  }

  if (provider?.kind === "openai") {
    if (model.thinking !== undefined) {
      issues.push(keyed([...at, "thinking"], "not_allowed", "issue.openai_no_thinking"));
    }
    if (model.display !== undefined) {
      issues.push(keyed([...at, "display"], "not_allowed", "issue.openai_no_display"));
    }
    const name = model.name;
    if (name === undefined) {
      // The default model belongs to the default provider, not to this one
      issues.push(keyed([...at, "name"], "missing", "issue.openai_needs_model", { provider: provider.name }));
      return issues;
    }
    if (model.effort !== undefined) {
      const allowed = provider.models?.[name]?.effort;
      if (!allowed) {
        issues.push(keyed([...at, "effort"], "not_allowed", "issue.openai_no_effort", { provider: provider.name, model: name }));
      } else if (!allowed.includes(model.effort)) {
        issues.push(keyed([...at, "effort"], "not_allowed", "issue.effort_levels", { model: `"${name}"`, levels: allowed.join(", "), effort: model.effort }));
      }
    }
    return issues;
  }

  // Without a name a run uses the default model (LLM_MODEL), on the default
  // connection and on a named Anthropic provider alike; it is checked if known
  const name = model.name ?? defaults.model;
  if (name === undefined) return issues;
  // The model as the words name it: the default one says where it comes from
  const what = model.name === undefined ? `"${name}" (LLM_MODEL)` : `"${name}"`;
  const support = modelSupport(name, live?.(providerName, name));
  if (!support.known) {
    if (model.effort !== undefined || model.thinking !== undefined || model.display !== undefined) {
      issues.push(
        keyed([...at, "name"], "not_allowed", "issue.model_unknown", { model: what }),
      );
    }
    return issues;
  }
  if (model.effort !== undefined && !support.effortLevels.includes(model.effort)) {
    issues.push(
      support.effortLevels.length > 0
        ? keyed([...at, "effort"], "not_allowed", "issue.effort_levels", { model: what, levels: support.effortLevels.join(", "), effort: model.effort })
        : keyed([...at, "effort"], "not_allowed", "issue.no_effort", { model: what }),
    );
  }
  if (model.thinking === "adaptive" && !support.adaptiveThinking) {
    issues.push(keyed([...at, "thinking"], "not_allowed", "issue.no_adaptive", { model: what }));
  }
  if (model.thinking === "off") {
    if (support.thinkingOff === null) {
      issues.push(keyed([...at, "thinking"], "not_allowed", "issue.thinking_off", { model: what }));
    } else if (support.offMaxEffort && model.effort && effortRank(model.effort) > effortRank(support.offMaxEffort)) {
      issues.push(
        keyed([...at, "effort"], "not_allowed", "issue.off_max_effort", { model: what, max: support.offMaxEffort, effort: model.effort }),
      );
    }
    if (model.display !== undefined) {
      issues.push(keyed([...at, "display"], "not_allowed", "issue.display_needs_thinking"));
    }
  } else if (model.display !== undefined && !support.adaptiveThinking) {
    issues.push(keyed([...at, "display"], "not_allowed", "issue.display_no_adaptive", { model: what }));
  }
  return issues;
}

/** A provider's fallback: exists, is another provider and speaks the same API. */
export function checkProviderFallback(spec: Provider, providers: ReadonlyMap<string, Provider>): RegistryIssue[] {
  if (spec.fallback === undefined) return [];
  if (spec.fallback === spec.name) return [keyed(["fallback"], "invalid", "issue.fallback_self")];
  const fallback = providers.get(spec.fallback);
  if (!fallback) return [keyed(["fallback"], "unknown_reference", "issue.unknown_provider", { name: spec.fallback })];
  if (fallback.kind !== spec.kind) {
    return [
      keyed(["fallback"], "not_allowed", "issue.fallback_kind", { fallback: fallback.name, fallback_kind: fallback.kind, kind: spec.kind }),
    ];
  }
  // Follow the chain: it must not come back to this provider or run in a circle
  const seen = new Set([spec.name, fallback.name]);
  for (let next = fallback; next.fallback !== undefined; ) {
    if (seen.has(next.fallback)) {
      return [keyed(["fallback"], "invalid", "issue.fallback_cycle", { from: fallback.name, to: next.fallback })];
    }
    seen.add(next.fallback);
    const after = providers.get(next.fallback);
    if (!after) break;
    next = after;
  }
  return [];
}

/** Providers that fall back to this one must still speak its API after a change. */
export function checkFallbackDependents(spec: Provider, providers: ReadonlyMap<string, Provider>): RegistryIssue[] {
  const issues: RegistryIssue[] = [];
  for (const other of providers.values()) {
    if (other.name !== spec.name && other.fallback === spec.name && other.kind !== spec.kind) {
      issues.push(
        keyed(["kind"], "not_allowed", "issue.fallback_dependent", { other: other.name, name: spec.name, kind: other.kind }),
      );
    }
  }
  return issues;
}
