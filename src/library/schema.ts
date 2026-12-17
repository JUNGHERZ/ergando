// A skills library: a connected collection of skill bundles,
// synchronised with version and release. One kind per place the skills live:
// `notion` now (one entry per skill in a Notion database), `git` later; a new
// kind adds its params here and its reader in kinds.ts, nothing else changes.

import { z } from "zod";
import { LongDuration, Name, NotionRef, SecretRef } from "../registry/schema.js";

const PropertyName = z.string().trim().min(1).max(100);

/** The property names of a Notion library, with English defaults */
export const NotionLibraryProperties = z.strictObject({
  /** The entry's title: the bundle's name */
  name: PropertyName.default("Name"),
  /** Text: the bundle's description (SKILL.md frontmatter) */
  description: PropertyName.default("Description"),
  /** Status or select: only the released value runs */
  status: PropertyName.default("Status"),
  /** Text or number: the entry's version */
  version: PropertyName.default("Version"),
  /** Multi-select, or text with names separated by commas: allowed-tools */
  allowed_tools: PropertyName.default("Allowed tools"),
  /** Files: at most one ZIP with the bundle's further files */
  files: PropertyName.default("Files"),
});

export const NotionLibraryParams = z.strictObject({
  /** The internal integration's token: ${vault:<vault>/<entry>} or ${env:NAME} */
  token: SecretRef,
  /** The library's database or data source: the ID or the link */
  database: NotionRef,
  properties: NotionLibraryProperties.prefault({}),
  /** The status value that releases an entry */
  released: z.string().trim().min(1).max(100).default("Released"),
});

/** How often a library is synchronised: at least every five minutes, at most daily-ish (default 1h) */
const Interval = LongDuration.refine((v) => durationMs(v) >= 5 * 60_000, "issue.library_interval");

const base = {
  name: Name,
  enabled: z.boolean().default(true),
  interval: Interval.default("1h"),
};

export const SkillLibrary = z.discriminatedUnion(
  "kind",
  [z.strictObject({ ...base, kind: z.literal("notion"), params: NotionLibraryParams })],
  { error: "issue.library_kind" },
);
export type SkillLibrary = z.output<typeof SkillLibrary>;

/** The kinds a library may have, for the docs and the UI */
export const LIBRARY_KINDS = ["notion"] as const;

/** A duration like 30m, 12h or 7d in milliseconds */
export function durationMs(v: string): number {
  const n = Number(v.slice(0, -1));
  const unit = v.slice(-1);
  return n * (unit === "d" ? 86_400_000 : unit === "h" ? 3_600_000 : 60_000);
}
