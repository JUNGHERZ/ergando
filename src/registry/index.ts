// The registry model: agents, triggers, sources, providers and
// skill bundles as data, with strict validation and the narrowing rule.
// It is stored in MongoDB, and the core reads
// agents and sources only from there.

export * from "./schema.js";
export * from "./names.js";
export { formatPath, type IssueCode, type RegistryIssue } from "./issues.js";
export {
  checkBatch,
  checkFallbackDependents,
  checkModel,
  checkModels,
  checkProviderBatch,
  checkProviderFallback,
  offersBatches,
  type CapabilityLookup,
  type ModelDefaults,
} from "./models.js";
export { parseAgent, parseProvider, parseSkillManifest, parseSource, type ParseResult } from "./parse.js";
export {
  POLICY_DEFAULTS,
  agentPolicy,
  checkAgent,
  checkReferences,
  checkSkillManifest,
  effectiveTrigger,
  pathWithin,
  skillWidens,
  type EffectivePolicy,
  type EffectiveTrigger,
} from "./narrow.js";
