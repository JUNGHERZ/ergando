// Entry points: unknown input in, a typed value or a list of issues out.
// Nothing here throws on bad input — the API answers with the issues, the
// import reports them per file.

import { z } from "zod";
import { fromZod, keyed, type RegistryIssue } from "./issues.js";
import { checkAgent } from "./narrow.js";
import { Agent, Provider, SkillManifest, Source } from "./schema.js";

export type ParseResult<T> = { ok: true; value: T } | { ok: false; issues: RegistryIssue[] };

function run<S extends z.ZodType>(schema: S, input: unknown): ParseResult<z.output<S>> {
  const result = schema.safeParse(input, { reportInput: true });
  return result.success ? { ok: true, value: result.data } : { ok: false, issues: fromZod(result.error.issues) };
}

export function parseAgent(input: unknown): ParseResult<Agent> {
  const result = run(Agent, input);
  if (!result.ok) return result;
  const issues = checkAgent(result.value);
  return issues.length > 0 ? { ok: false, issues } : result;
}

/**
 * Fields of the old SKILL.md that belong elsewhere in the registry model. A
 * bundle carrying them is an old skill: the message says where they went.
 */
const LEGACY_SKILL_FIELDS: Record<string, string> = {
  agent: "a bundle is attached through the agent's skills list",
  trigger: "triggers belong to the agent",
  tools: "tools belong to the agent; a bundle may narrow them with allowed-tools",
  policy: "the policy belongs to the agent and its triggers",
  fast_path: "the fast path belongs to the agent's trigger",
  model: "the model belongs to the agent or its trigger",
  enabled: "agents and triggers are switched on and off, bundles are not",
  version: "the registry versions every change itself",
};

export function parseSkillManifest(input: unknown): ParseResult<SkillManifest> {
  const result = run(SkillManifest, input);
  if (result.ok) return result;
  return {
    ok: false,
    issues: result.issues.map((i) =>
      i.code === "unknown_field" && i.path in LEGACY_SKILL_FIELDS
        ? // The hint where the field went is English only; without the key it reaches the API as it is
          { path: i.path, code: i.code, message: `${i.message}: ${LEGACY_SKILL_FIELDS[i.path]} (see docs/CONCEPTS.md)` }
        : i,
    ),
  };
}

export function parseSource(input: unknown): ParseResult<Source> {
  return run(Source, input);
}

export function parseProvider(input: unknown): ParseResult<Provider> {
  const result = run(Provider, input);
  if (result.ok && result.value.fallback === result.value.name) {
    return { ok: false, issues: [keyed("fallback", "invalid", "issue.fallback_self")] };
  }
  return result;
}
