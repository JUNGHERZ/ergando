// What a Claude model can do when it thinks, from the documented model rules.
// Where a provider offers the Anthropic Models API, its answers win (see
// catalog.ts): adaptive thinking, how thinking is turned off, the effort
// levels. The highest effort allowed with thinking off is not part of that
// capability tree, so it always comes from this table. Unknown models are sent
// neither thinking nor effort.

import { EFFORTS, type Effort } from "./types.js";

/**
 * How `thinking: off` reaches the API: leave the parameter out (models that
 * only think when asked), `{type: "disabled"}`, `{type: "between_tools"}`
 * (Claude Sonnet 5.5), or null when the model cannot stop thinking.
 */
export type ThinkingOff = "omit" | "disabled" | "between_tools" | null;

export interface ModelSupport {
  /** Listed in the table (or described by a provider's Models API) */
  known: boolean;
  /** `thinking: {type: "adaptive"}` with `display` */
  adaptiveThinking: boolean;
  /** Effort levels the model accepts; empty means no effort parameter */
  effortLevels: readonly Effort[];
  thinkingOff: ThinkingOff;
  /** Highest effort allowed while thinking is off */
  offMaxEffort?: Effort;
  /** Server fallback on refusals (`fallbacks: "default"`, only with Anthropic direct) */
  serverFallback: boolean;
}

/** What a provider's Models API says about a model. */
export interface LiveCapabilities {
  adaptiveThinking?: boolean;
  effortLevels?: Effort[];
  thinkingOff?: ThinkingOff;
}

interface Rule {
  re: RegExp;
  adaptive: boolean;
  effort: readonly Effort[];
  off: ThinkingOff;
  offMax?: Effort;
  fallback?: boolean;
}

const NO_XHIGH: readonly Effort[] = ["low", "medium", "high", "max"];

const RULES: readonly Rule[] = [
  // Thinking is always on: effort is the only control
  { re: /^claude-fable-5-[12]$/, adaptive: true, effort: EFFORTS, off: null, fallback: true },
  { re: /^claude-(fable-5|mythos-5(-[12])?)$/, adaptive: true, effort: EFFORTS, off: null },
  { re: /^claude-opus-5-5$/, adaptive: true, effort: EFFORTS, off: null, fallback: true },
  // On by default; off only at effort high or below
  { re: /^claude-opus-5$/, adaptive: true, effort: EFFORTS, off: "disabled", offMax: "high", fallback: true },
  { re: /^claude-sonnet-5-5$/, adaptive: true, effort: EFFORTS, off: "between_tools", offMax: "high", fallback: true },
  { re: /^claude-haiku-5-5$/, adaptive: true, effort: EFFORTS, off: "disabled", offMax: "high" },
  // On by default; off at every effort level (the request surface of Opus 4.7/4.8)
  { re: /^claude-sonnet-5$/, adaptive: true, effort: EFFORTS, off: "disabled" },
  // Think only when asked: off means the parameter stays out
  { re: /^claude-opus-4-[78]$/, adaptive: true, effort: EFFORTS, off: "omit" },
  { re: /^claude-(opus|sonnet)-4-6$/, adaptive: true, effort: NO_XHIGH, off: "omit" },
  { re: /^claude-haiku-4-5(-\d{8})?$/, adaptive: false, effort: [], off: "omit" },
];

/** Model ID without provider prefix (`anthropic/claude-opus-5-5` → `claude-opus-5-5`). */
export function bareModelId(model: string): string {
  const slash = model.lastIndexOf("/");
  return slash >= 0 ? model.slice(slash + 1) : model;
}

export function modelSupport(model: string, live?: LiveCapabilities): ModelSupport {
  const id = bareModelId(model);
  const rule = RULES.find((r) => r.re.test(id));
  const base: ModelSupport = rule
    ? {
        known: true,
        adaptiveThinking: rule.adaptive,
        effortLevels: rule.effort,
        thinkingOff: rule.off,
        ...(rule.offMax ? { offMaxEffort: rule.offMax } : {}),
        serverFallback: rule.fallback === true,
      }
    : { known: false, adaptiveThinking: false, effortLevels: [], thinkingOff: "omit", serverFallback: false };
  if (!live) return base;
  return {
    ...base,
    known: true,
    ...(live.adaptiveThinking !== undefined ? { adaptiveThinking: live.adaptiveThinking } : {}),
    ...(live.effortLevels !== undefined ? { effortLevels: live.effortLevels } : {}),
    ...(live.thinkingOff !== undefined ? { thinkingOff: live.thinkingOff } : {}),
  };
}

/** Position of an effort level, for "at most" comparisons. */
export function effortRank(effort: Effort): number {
  return EFFORTS.indexOf(effort);
}
