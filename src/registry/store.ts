// Where the registry lives: agents with immutable versions and
// sources, behind an interface like the StateStore. Every save validates the
// whole document, checks its references and applies the narrowing rule; a
// save without a change in content creates no new version, so seeding the
// same data twice changes nothing.

import type { RegistryIssue } from "./issues.js";
import type { Bundle, BundleFile } from "./bundle.js";
import type { Agent, Provider, SkillManifest, Source } from "./schema.js";

/**
 * Who saved a version or moved an agent to the trash, as the version history
 * shows it: the door it came through, and through the API the token — its kind,
 * and a client token's name, so that a client says them in its own language.
 * Records from before 0.6.15 named the token as German
 * text, as the run log does ("Start-Token", `Token „n8n“`); they keep it in
 * `who` and are read as they are. Versions saved before 0.6.5 have none.
 */
export interface SaveOrigin {
  /** REST, MCP, the web UI (REST with its header), the local CLI, the demo data, a skills library's sync, the assistant */
  via: "rest" | "mcp" | "ui" | "cli" | "seed" | "library" | "assistant";
  /** The token, through the API only: the start token, or a client token by its name, and since 0.8.6 its full rights when it had them */
  token?: { kind: "start" } | { kind: "client"; name: string; rights?: "full" };
  /** The token as records from before 0.6.15 named it, in German; no longer written */
  who?: string;
  /** Through a library's sync: the library, its entry and the entry's version */
  library?: { name: string; entry: string; version: string | null };
}

/**
 * Where a bundle comes from when a skills library made it:
 * the library, its entry and the entry's version. Withdrawn while the entry
 * is not released (another status, archived, gone): agents that bind the
 * bundle hold their runs until it is released again.
 */
export interface SkillOrigin {
  library: string;
  /** The library's kind (notion; git later) */
  kind: string;
  entry: string;
  version: string | null;
  /** A link to the entry, if the library has one */
  url?: string;
  /** Why the bundle may not run now: said later in the caller's language */
  withdrawn?: { at: string; reason: import("../i18n/said.js").Text } | null;
}

/**
 * A library sync's hold on its library: the token of its lease in
 * `skill_libraries`. A write of the sync to a bundle checks the token and
 * extends the lease in the same transaction; another sync that took the
 * library over (after the lease ran out) has another token.
 */
export interface LibraryLease {
  library: string;
  token: string;
  /** How long the lease lasts from each write or renewal */
  ms: number;
}

/** A library's sync lost its lease to another sync: it writes nothing more */
export class LibraryLeaseLost extends Error {
  constructor(readonly library: string) {
    super(`the sync of library ${library} lost its lease`);
  }
}

export interface AgentRecord {
  name: string;
  /** Current version; every change adds one */
  version: number;
  spec: Agent;
  /** ISO-8601 */
  created_at: string;
  updated_at: string;
  /** Set while the agent is in the trash; saving it again restores it */
  archived_at?: string;
  /** Who moved it there, when they were named */
  archived_by?: SaveOrigin;
  /** Its group in the tenant (src/core/groups.ts); the registry always names it, absent counts as "default" */
  group?: string;
}

/** One immutable state of an agent; runs remember which version they ran with. */
export interface AgentVersionRecord {
  name: string;
  version: number;
  spec: Agent;
  created_at: string;
  /** Who saved it; absent for versions from before 0.6.5, and where the caller named no one */
  by?: SaveOrigin;
}

export interface SourceRecord {
  name: string;
  spec: Source;
  created_at: string;
  updated_at: string;
  /** Its group in the tenant; the registry always names it, absent counts as "default" */
  group?: string;
}

/** A model connection; the key itself stays in the environment. */
export interface ProviderRecord {
  name: string;
  spec: Provider;
  created_at: string;
  updated_at: string;
}

/** A skill bundle: its manifest, the SKILL.md text and the list of files. */
export interface SkillRecord {
  name: string;
  /** Current version; every change of content adds one */
  version: number;
  manifest: SkillManifest;
  /** SKILL.md without its frontmatter: what goes into the prompt */
  body: string;
  files: Array<{ path: string; size: number }>;
  /** Bytes of all files together */
  size: number;
  created_at: string;
  updated_at: string;
  /** Made by a skills library; absent for bundles uploaded by hand */
  origin?: SkillOrigin;
}

export interface SkillVersionRecord {
  name: string;
  version: number;
  manifest: SkillManifest;
  body: string;
  files: Array<{ path: string; size: number }>;
  size: number;
  created_at: string;
  /** Who uploaded it; absent for versions from before 0.6.5 */
  by?: SaveOrigin;
}

/** An agent using a skill bundle, and the tools of the bundle's allowed-tools it lacks */
export interface SkillNarrowing {
  agent: string;
  /** Empty: the allowed-tools lie within the agent's tools */
  missing: string[];
  /** The agent's group; absent: "default" (the API shows a caller only the agents it reaches) */
  group?: string;
}

/** A skill bundle checked as saveSkill checks it, without saving (the check before the upload) */
export interface SkillCheck {
  ok: boolean;
  issues: RegistryIssue[];
  /** The bundle as it parsed; absent when its files or its SKILL.md did not pass */
  bundle?: Bundle;
  /** Each agent using the bundle (not in the trash), once its allowed-tools were checked against them */
  narrowing?: SkillNarrowing[];
  /** Once it parsed under the right name: whether saving would make a new version (always for a new bundle) */
  changed?: boolean;
}

export type SaveResult<T> =
  /** `created`: did not exist before; `changed`: a new state was written */
  | { ok: true; record: T; created: boolean; changed: boolean }
  | { ok: false; issues: RegistryIssue[] }
  /** Someone saved in between: `expectedVersion` no longer matches */
  | { ok: false; conflict: { current: number } };

export interface SaveOptions {
  /** Optimistic locking: save only if the agent is still at this version (0 = must not exist yet) */
  expectedVersion?: number;
  /** Who saves: the new version keeps it */
  origin?: SaveOrigin;
  /** Its group: a new one goes there, one that is there moves there; absent: where it is, a new one into "default" */
  group?: string;
  /**
   * The groups the caller reaches; absent or null: all. What the agent names in a group out of reach
   * counts as unknown, so the issues say nothing of other groups
   */
  visible?: readonly string[] | null;
}

/** What checking an agent takes beside its document */
export interface CheckOptions {
  /** Its group; absent: where it is saved, a new one "default" */
  group?: string;
  /** The groups the caller reaches; absent or null: all */
  visible?: readonly string[] | null;
}

export interface Registry {
  /** Indexes; idempotent */
  init(): Promise<void>;

  listAgents(opts?: { archived?: boolean }): Promise<AgentRecord[]>;
  getAgent(name: string): Promise<AgentRecord | null>;
  /** Newest first */
  agentVersions(name: string): Promise<AgentVersionRecord[]>;
  getAgentVersion(name: string, version: number): Promise<AgentVersionRecord | null>;
  saveAgent(input: unknown, opts?: SaveOptions): Promise<SaveResult<AgentRecord>>;
  /** Checks a document exactly as saveAgent would, without saving it. */
  checkAgent(input: unknown, opts?: CheckOptions): Promise<{ ok: true; spec: Agent } | { ok: false; issues: RegistryIssue[] }>;
  /** Moves the agent to the trash, noting who did; its versions stay. False if there was nothing to archive. */
  archiveAgent(name: string, origin?: SaveOrigin): Promise<boolean>;

  listSources(): Promise<SourceRecord[]>;
  getSource(name: string): Promise<SourceRecord | null>;
  /** opts.group: a new source goes there, one that is there moves there; absent: where it is, a new one into "default" */
  saveSource(input: unknown, opts?: { group?: string }): Promise<SaveResult<SourceRecord>>;
  /** Refused while an agent's trigger still uses the source */
  deleteSource(name: string): Promise<{ ok: true; deleted: boolean } | { ok: false; usedBy: string[] }>;

  listSkills(): Promise<SkillRecord[]>;
  getSkill(name: string): Promise<SkillRecord | null>;
  /** Newest first, without file contents */
  skillVersions(name: string): Promise<SkillVersionRecord[]>;
  /**
   * One file of a bundle version with its size; its bytes only up to `max`
   * (a larger file is never loaded). null if there is no such file.
   */
  skillFile(name: string, version: number, path: string, max?: number): Promise<{ size: number; data?: Buffer } | null>;
  /** All files of a bundle version with their bytes (at most 10 MB in all), for a sandbox; null if there is no such version */
  skillFiles(name: string, version: number): Promise<Array<{ path: string; data: Buffer }> | null>;
  /**
   * One version of a bundle (the newest without `version`) with when it was saved and all its files' bytes, for its
   * ZIP (skills.download): nothing of the other versions is read. null if there is no such version.
   */
  skillVersionFiles(name: string, version?: number): Promise<{ version: number; created_at: string; files: BundleFile[] } | null>;
  /**
   * Checks the bundle and the agents using it; a new version only if the
   * content changed, keeping who uploaded it. Saved without `library` (by
   * hand), a library's bundle is no library's any more, even with the same
   * content. With `lease`, only while that library sync holds its
   * lease (LibraryLeaseLost otherwise, nothing saved).
   */
  saveSkill(files: BundleFile[], opts?: { name?: string; origin?: SaveOrigin; library?: SkillOrigin; lease?: LibraryLease }): Promise<SaveResult<SkillRecord>>;
  /**
   * Withdraws a library's bundle or releases it again; only the
   * library that made it may. False when the bundle is not that library's.
   * With `lease`, only while that library sync holds its lease.
   */
  setSkillWithdrawn(name: string, library: string, withdrawn: { at: string; reason: import("../i18n/said.js").Text } | null, lease?: LibraryLease): Promise<boolean>;
  /**
   * Checks a bundle exactly as saveSkill does (its files, SKILL.md, the name, allowed-tools against every agent
   * using it), without saving it; saveSkill goes through this check itself.
   */
  checkSkill(files: BundleFile[], opts?: { name?: string }): Promise<SkillCheck>;
  /** Each agent using the bundle (not in the trash, by name) with the tools of `manifest`'s allowed-tools it lacks */
  skillNarrowing(name: string, manifest: SkillManifest): Promise<SkillNarrowing[]>;
  /** Refused while an agent uses the bundle; removes it with all versions */
  deleteSkill(name: string): Promise<{ ok: true; deleted: boolean } | { ok: false; usedBy: string[] }>;

  listProviders(): Promise<ProviderRecord[]>;
  getProvider(name: string): Promise<ProviderRecord | null>;
  saveProvider(input: unknown): Promise<SaveResult<ProviderRecord>>;
  /** Refused while an agent uses the provider or another provider falls back to it */
  deleteProvider(name: string): Promise<{ ok: true; deleted: boolean } | { ok: false; usedBy: string[] }>;
}
