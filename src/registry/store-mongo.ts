// The registry in MongoDB. Collections:
//   agents          current state per agent (_id = name)
//   agent_versions  every state ever saved, unique over (name, version)
//   sources         current state per source (_id = name), without versions
//   providers       model connections (_id = name), without versions
//   skills          current state per skill bundle (_id = name), without file contents
//   skill_versions  every bundle version with its files as binary data, unique over (name, version)
//
// A save runs in a transaction: the new version and the current state are
// written together or not at all. Two saves racing for the same version both
// try to insert it; the unique index lets exactly one through.

import { Binary, MongoServerError, type ClientSession, type Collection, type Db, type MongoClient } from "mongodb";
import { parseBundle, type BundleFile } from "./bundle.js";
import { parseAgent, parseProvider, parseSource } from "./parse.js";
import { checkReferences, checkSkillManifest, skillWidens } from "./narrow.js";
import {
  checkFallbackDependents,
  checkModels,
  checkProviderBatch,
  checkProviderFallback,
  type CapabilityLookup,
  type ModelDefaults,
} from "./models.js";
import type { Agent, Provider, SkillManifest, Source } from "./schema.js";
import { keyed, type RegistryIssue } from "./issues.js";
import { MCP_TOOL_RE } from "./names.js";
import {
  LibraryLeaseLost,
  type AgentRecord,
  type AgentVersionRecord,
  type CheckOptions,
  type LibraryLease,
  type ProviderRecord,
  type Registry,
  type SaveOptions,
  type SaveOrigin,
  type SaveResult,
  type SkillCheck,
  type SkillNarrowing,
  type SkillOrigin,
  type SkillRecord,
  type SkillVersionRecord,
  type SourceRecord,
} from "./store.js";
import type { Text } from "../i18n/said.js";
import { DEFAULT_GROUP, groupOfDoc } from "../core/groups.js";

interface AgentDoc {
  _id: string;
  name: string;
  version: number;
  spec: Agent;
  created_at: string;
  updated_at: string;
  archived_at?: string;
  archived_by?: SaveOrigin;
  /** Its group; absent: "default" */
  group?: string;
}

interface AgentVersionDoc {
  name: string;
  version: number;
  spec: Agent;
  created_at: string;
  /** Who saved it */
  by?: SaveOrigin;
}

interface SourceDoc {
  _id: string;
  name: string;
  spec: Source;
  created_at: string;
  updated_at: string;
  /** Its group; absent: "default" */
  group?: string;
}

interface ProviderDoc {
  _id: string;
  name: string;
  spec: Provider;
  created_at: string;
  updated_at: string;
}

/** JSON with sorted keys, so two specs compare equal regardless of key order. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

function toAgent({ _id, archived_at, archived_by, group, ...rest }: AgentDoc): AgentRecord {
  return { ...rest, ...(archived_at ? { archived_at, ...(archived_by ? { archived_by } : {}) } : {}), group: groupOfDoc({ group }) };
}

function toSource({ _id, group, ...rest }: SourceDoc): SourceRecord {
  return { ...rest, group: groupOfDoc({ group }) };
}

function toProvider({ _id, ...rest }: ProviderDoc): ProviderRecord {
  return rest;
}

interface SkillDoc extends SkillRecord {
  _id: string;
  hash: string;
}

interface SkillVersionDoc {
  name: string;
  version: number;
  manifest: SkillManifest;
  body: string;
  files: Array<{ path: string; size: number; data: Binary }>;
  size: number;
  hash: string;
  created_at: string;
  /** Who uploaded it */
  by?: SaveOrigin;
}

function toSkill({ _id, hash: _hash, ...rest }: SkillDoc): SkillRecord {
  return rest;
}

/** Each agent with the tools of a bundle's allowed-tools it lacks: the narrowing rule, as saving applies it */
function narrowingOf(users: readonly AgentDoc[], manifest: SkillManifest): SkillNarrowing[] {
  return users.map((u) => ({ agent: u.name, missing: skillWidens(u.spec, manifest), ...(u.group !== undefined ? { group: u.group } : {}) }));
}

const WITHOUT_ID = { projection: { _id: 0 } } as const;

/** Thrown inside a transaction to abort it with a known outcome. */
class Outcome<T> extends Error {
  constructor(readonly result: SaveResult<T>) {
    super("registry outcome");
  }
}

export class MongoRegistry implements Registry {
  /** Live model capabilities (Models API), set by the runtime once the model router exists */
  private capabilities: CapabilityLookup | undefined;
  /** The default model from the environment, for models without a name */
  private defaults: ModelDefaults = {};

  constructor(
    private readonly client: MongoClient,
    private readonly db: Db,
  ) {}

  /** Lets agent saves check models against what a provider's Models API reported. */
  useCapabilities(lookup: CapabilityLookup): void {
    this.capabilities = lookup;
  }

  /** Lets agent saves check a model without a name against the default model (LLM_MODEL). */
  useDefaults(defaults: ModelDefaults): void {
    this.defaults = defaults;
  }

  private get agents(): Collection<AgentDoc> {
    return this.db.collection<AgentDoc>("agents");
  }
  private get agentVersionsCol(): Collection<AgentVersionDoc> {
    return this.db.collection<AgentVersionDoc>("agent_versions");
  }
  private get sources(): Collection<SourceDoc> {
    return this.db.collection<SourceDoc>("sources");
  }
  private get providers(): Collection<ProviderDoc> {
    return this.db.collection<ProviderDoc>("providers");
  }
  private get skills(): Collection<SkillDoc> {
    return this.db.collection<SkillDoc>("skills");
  }
  private get skillVersionsCol(): Collection<SkillVersionDoc> {
    return this.db.collection<SkillVersionDoc>("skill_versions");
  }

  async init(): Promise<void> {
    await Promise.all([
      this.agentVersionsCol.createIndexes([{ key: { name: 1, version: 1 }, unique: true }]),
      this.skillVersionsCol.createIndexes([{ key: { name: 1, version: 1 }, unique: true }]),
      this.agents.createIndexes([{ key: { "spec.triggers.source": 1 } }, { key: { archived_at: 1 } }]),
    ]);
  }

  async listAgents(opts: { archived?: boolean } = {}): Promise<AgentRecord[]> {
    const filter = opts.archived ? { archived_at: { $exists: true } } : { archived_at: { $exists: false } };
    const docs = await this.agents.find(filter).sort({ _id: 1 }).toArray();
    return docs.map(toAgent);
  }

  async getAgent(name: string): Promise<AgentRecord | null> {
    const doc = await this.agents.findOne({ _id: name });
    return doc ? toAgent(doc) : null;
  }

  async agentVersions(name: string): Promise<AgentVersionRecord[]> {
    return this.agentVersionsCol.find({ name }, WITHOUT_ID).sort({ version: -1 }).toArray();
  }

  async getAgentVersion(name: string, version: number): Promise<AgentVersionRecord | null> {
    return this.agentVersionsCol.findOne({ name, version }, WITHOUT_ID);
  }

  async checkAgent(input: unknown, opts: CheckOptions = {}): Promise<{ ok: true; spec: Agent } | { ok: false; issues: RegistryIssue[] }> {
    const parsed = parseAgent(input);
    if (!parsed.ok) return parsed;
    const spec = parsed.value;
    // Its group: what it uses must be there; what lies in a group the caller does not reach counts as
    // unknown, so that the issues tell nothing of other groups
    const group = opts.group ?? groupOfDoc(await this.agents.findOne({ _id: spec.name }, { projection: { group: 1 } }));
    const visible = opts.visible ?? null;
    const seen = (d: { group?: string }): boolean => visible === null || visible.includes(groupOfDoc(d));
    // With their kinds: `match.sender_auth: pass` needs a source that checks a sender, and
    // notion_targets name Notion sources
    const sourceDocs = (await this.sources.find({}, { projection: { _id: 1, "spec.kind": 1, group: 1 } }).toArray()).filter(seen);
    const sourceKinds = new Map(sourceDocs.map((d) => [d._id, String(d.spec?.kind ?? "")] as const));
    const sourceNames = new Set(sourceKinds.keys());
    const notionSources = new Set(sourceDocs.filter((d) => d.spec?.kind === "notion").map((d) => d._id));
    // Memory stores live in the same database, kept by src/core/memory.ts; with their access lists
    const storeDocs = (
      await this.db.collection<{ _id: string; access?: Record<string, "read" | "write">; group?: string }>("memory_stores").find({}, { projection: { _id: 1, access: 1, group: 1 } }).toArray()
    ).filter(seen);
    const memory = new Set(storeDocs.map((d) => d._id));
    const memoryAccess = new Map(storeDocs.flatMap((d) => (d.access ? [[d._id, d.access] as const] : [])));
    // Vaults too, kept by src/core/vault.ts: only read when the agent binds some
    const vaultDocs = spec.vaults?.length
      ? (await this.db.collection<{ _id: string; archived_at?: Date; group?: string }>("vaults").find({ _id: { $in: spec.vaults } }, { projection: { _id: 1, archived_at: 1, group: 1 } }).toArray()).filter(seen)
      : undefined;
    const vaults = vaultDocs ? new Map(vaultDocs.map((d) => [d._id, Boolean(d.archived_at)] as const)) : undefined;
    // External MCP servers, kept by src/mcp-client/store.ts: only read when the agent names their tools
    const servers = [...new Set(spec.tools.map((x) => MCP_TOOL_RE.exec(x)?.[1]).filter((s): s is string => s !== undefined))];
    const serverDocs =
      servers.length > 0
        ? (
            await this.db
              .collection<{ _id: string; pinned?: { tools: Array<{ name: string }> }; group?: string }>("mcp_servers")
              .find({ _id: { $in: servers } }, { projection: { _id: 1, "pinned.tools.name": 1, group: 1 } })
              .toArray()
          ).filter(seen)
        : undefined;
    const mcp = serverDocs ? new Map(serverDocs.map((d) => [d._id, new Set((d.pinned?.tools ?? []).map((x) => x.name))] as const)) : undefined;
    // Agents a thread may borrow a role from: only read when the agent or a trigger names some
    const delegates = [...new Set([...(spec.policy.delegate_to ?? []), ...spec.triggers.flatMap((t) => t.policy?.delegate_to ?? [])])];
    const agentDocs =
      delegates.length > 0 ? (await this.agents.find({ _id: { $in: delegates }, archived_at: { $exists: false } }, { projection: { _id: 1, group: 1 } }).toArray()).filter(seen) : undefined;
    const agents = agentDocs ? new Set(agentDocs.map((d) => d._id)) : undefined;
    const groupsOf = (docs: ReadonlyArray<{ _id: string; group?: string }> | undefined): Map<string, string> => new Map((docs ?? []).map((d) => [d._id, groupOfDoc(d)] as const));
    const refIssues = checkReferences(spec, {
      sources: sourceNames,
      sourceKinds,
      notionSources,
      skills: await this.skillManifests(),
      memory,
      memoryAccess,
      ...(vaults ? { vaults } : {}),
      ...(mcp ? { mcp } : {}),
      ...(agents ? { agents } : {}),
      groups: { group, sources: groupsOf(sourceDocs), memory: groupsOf(storeDocs), vaults: groupsOf(vaultDocs), mcp: groupsOf(serverDocs), agents: groupsOf(agentDocs) },
    });
    refIssues.push(...checkModels(spec, await this.providerMap(), this.capabilities, this.defaults));
    return refIssues.length > 0 ? { ok: false, issues: refIssues } : { ok: true, spec };
  }

  async saveAgent(input: unknown, opts: SaveOptions = {}): Promise<SaveResult<AgentRecord>> {
    const checked = await this.checkAgent(input, { ...(opts.group !== undefined ? { group: opts.group } : {}), visible: opts.visible ?? null });
    if (!checked.ok) return checked;
    const spec = checked.spec;

    const result = await this.inTransaction(async (session) => {
      const current = await this.agents.findOne({ _id: spec.name }, { session });
      if (opts.expectedVersion !== undefined && (current?.version ?? 0) !== opts.expectedVersion) {
        throw new Outcome<AgentRecord>({ ok: false, conflict: { current: current?.version ?? 0 } });
      }
      // Where it is, or where it is moved; a new one into the default group unless one is named
      const group = opts.group ?? (current ? groupOfDoc(current) : DEFAULT_GROUP);
      if (current && !current.archived_at && canonical(current.spec) === canonical(spec)) {
        if (groupOfDoc(current) === group) return { ok: true, record: toAgent(current), created: false, changed: false };
        // Only moved: no new version, the document names its new group
        const moved: AgentDoc = { ...current, group, updated_at: new Date().toISOString() };
        await this.agents.updateOne({ _id: spec.name }, { $set: { group, updated_at: moved.updated_at } }, { session });
        return { ok: true, record: toAgent(moved), created: false, changed: true };
      }
      const now = new Date().toISOString();
      const version = (current?.version ?? 0) + 1;
      await this.agentVersionsCol.insertOne({ name: spec.name, version, spec, created_at: now, ...(opts.origin ? { by: opts.origin } : {}) }, { session });
      const doc: AgentDoc = {
        _id: spec.name,
        name: spec.name,
        version,
        spec,
        created_at: current?.created_at ?? now,
        updated_at: now,
        group,
      };
      await this.agents.replaceOne({ _id: spec.name }, doc, { upsert: true, session });
      return { ok: true, record: toAgent(doc), created: !current, changed: true };
    });
    // A lost race does not know the winner's version; look it up for the caller.
    if (!result.ok && "conflict" in result && result.conflict.current < 0) {
      return { ok: false, conflict: { current: (await this.getAgent(spec.name))?.version ?? 0 } };
    }
    return result;
  }

  async archiveAgent(name: string, origin?: SaveOrigin): Promise<boolean> {
    const res = await this.agents.updateOne(
      { _id: name, archived_at: { $exists: false } },
      { $set: { archived_at: new Date().toISOString(), ...(origin ? { archived_by: origin } : {}) } },
    );
    return res.modifiedCount === 1;
  }

  async listSources(): Promise<SourceRecord[]> {
    const docs = await this.sources.find({}).sort({ _id: 1 }).toArray();
    return docs.map(toSource);
  }

  async getSource(name: string): Promise<SourceRecord | null> {
    const doc = await this.sources.findOne({ _id: name });
    return doc ? toSource(doc) : null;
  }

  async saveSource(input: unknown, opts: { group?: string } = {}): Promise<SaveResult<SourceRecord>> {
    const parsed = parseSource(input);
    if (!parsed.ok) return parsed;
    const spec = parsed.value;
    const current = await this.sources.findOne({ _id: spec.name });
    // Where it is, or where it is moved; a new one into the default group unless one is named
    const group = opts.group ?? (current ? groupOfDoc(current) : DEFAULT_GROUP);
    if (current && canonical(current.spec) === canonical(spec)) {
      if (groupOfDoc(current) === group) return { ok: true, record: toSource(current), created: false, changed: false };
      const updated_at = new Date().toISOString();
      await this.sources.updateOne({ _id: spec.name }, { $set: { group, updated_at } });
      return { ok: true, record: toSource({ ...current, group, updated_at }), created: false, changed: true };
    }
    const now = new Date().toISOString();
    const doc: SourceDoc = { _id: spec.name, name: spec.name, spec, created_at: current?.created_at ?? now, updated_at: now, group };
    await this.sources.replaceOne({ _id: spec.name }, doc, { upsert: true });
    return { ok: true, record: toSource(doc), created: !current, changed: true };
  }

  async deleteSource(name: string): Promise<{ ok: true; deleted: boolean } | { ok: false; usedBy: string[] }> {
    // A Notion target counts as a use: a source made later under the name, in another group too, would
    // otherwise become the target of the agent that names it
    const users = await this.agents
      .find(
        { $or: [{ "spec.triggers.source": name }, { "spec.policy.notion_targets": name }, { "spec.triggers.policy.notion_targets": name }], archived_at: { $exists: false } },
        { projection: { _id: 1 } },
      )
      .toArray();
    if (users.length > 0) return { ok: false, usedBy: users.map((u) => u._id).sort() };
    const res = await this.sources.deleteOne({ _id: name });
    return { ok: true, deleted: res.deletedCount === 1 };
  }

  async listProviders(): Promise<ProviderRecord[]> {
    const docs = await this.providers.find({}).sort({ _id: 1 }).toArray();
    return docs.map(toProvider);
  }

  async getProvider(name: string): Promise<ProviderRecord | null> {
    const doc = await this.providers.findOne({ _id: name });
    return doc ? toProvider(doc) : null;
  }

  async saveProvider(input: unknown): Promise<SaveResult<ProviderRecord>> {
    const parsed = parseProvider(input);
    if (!parsed.ok) return parsed;
    const spec = parsed.value;
    const providers = await this.providerMap();
    const issues = [...checkProviderFallback(spec, providers), ...checkFallbackDependents(spec, providers), ...checkProviderBatch(spec)];
    // The agents on this provider must still be valid with the changed provider
    providers.set(spec.name, spec);
    const users = await this.agents
      .find({ $or: [{ "spec.model.provider": spec.name }, { "spec.triggers.model.provider": spec.name }], archived_at: { $exists: false } })
      .toArray();
    for (const user of users) {
      for (const i of checkModels(user.spec, providers, this.capabilities, this.defaults)) {
        issues.push({ ...i, path: `agents.${user.name}.${i.path}`, message: `agent "${user.name}": ${i.message}`, context: { agent: user.name } });
      }
    }
    if (issues.length > 0) return { ok: false, issues };
    const current = await this.providers.findOne({ _id: spec.name });
    if (current && canonical(current.spec) === canonical(spec)) {
      return { ok: true, record: toProvider(current), created: false, changed: false };
    }
    const now = new Date().toISOString();
    const doc: ProviderDoc = { _id: spec.name, name: spec.name, spec, created_at: current?.created_at ?? now, updated_at: now };
    await this.providers.replaceOne({ _id: spec.name }, doc, { upsert: true });
    return { ok: true, record: toProvider(doc), created: !current, changed: true };
  }

  async deleteProvider(name: string): Promise<{ ok: true; deleted: boolean } | { ok: false; usedBy: string[] }> {
    const [agents, providers] = await Promise.all([
      this.agents
        .find(
          { $or: [{ "spec.model.provider": name }, { "spec.triggers.model.provider": name }], archived_at: { $exists: false } },
          { projection: { _id: 1 } },
        )
        .toArray(),
      this.providers.find({ "spec.fallback": name }, { projection: { _id: 1 } }).toArray(),
    ]);
    const usedBy = [...agents.map((a) => a._id), ...providers.map((p) => `provider:${p._id}`)].sort();
    if (usedBy.length > 0) return { ok: false, usedBy };
    const res = await this.providers.deleteOne({ _id: name });
    return { ok: true, deleted: res.deletedCount === 1 };
  }

  async listSkills(): Promise<SkillRecord[]> {
    return (await this.skills.find({}).sort({ _id: 1 }).toArray()).map(toSkill);
  }

  async getSkill(name: string): Promise<SkillRecord | null> {
    const doc = await this.skills.findOne({ _id: name });
    return doc ? toSkill(doc) : null;
  }

  async skillVersions(name: string): Promise<SkillVersionRecord[]> {
    const docs = await this.skillVersionsCol
      .find({ name }, { projection: { _id: 0, hash: 0, "files.data": 0 } })
      .sort({ version: -1 })
      .toArray();
    return docs as unknown as SkillVersionRecord[];
  }

  async skillFile(name: string, version: number, path: string, max = Infinity): Promise<{ size: number; data?: Buffer } | null> {
    // The sizes first: a file too large to show is never loaded (a bundle file may hold almost 10 MB)
    const meta = await this.skillVersionsCol.findOne({ name, version }, { projection: { _id: 0, "files.path": 1, "files.size": 1 } });
    const entry = meta?.files?.find((f) => f.path === path);
    if (!entry) return null;
    if (entry.size > max) return { size: entry.size };
    const doc = await this.skillVersionsCol.findOne({ name, version }, { projection: { files: { $elemMatch: { path } } } });
    const bytes = doc?.files?.[0]?.data.buffer;
    if (!bytes) return null;
    // A view of the bytes the driver read, not a copy
    return { size: entry.size, data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
  }

  async skillFiles(name: string, version: number): Promise<Array<{ path: string; data: Buffer }> | null> {
    return (await this.skillVersionFiles(name, version))?.files ?? null;
  }

  async skillVersionFiles(name: string, version?: number): Promise<{ version: number; created_at: string; files: BundleFile[] } | null> {
    // One document by the index { name, version }: the newest, or the one asked for; no manifest, no SKILL.md text
    const doc = await this.skillVersionsCol.findOne(version === undefined ? { name } : { name, version }, {
      sort: { version: -1 },
      projection: { _id: 0, version: 1, created_at: 1, "files.path": 1, "files.data": 1 },
    });
    if (!doc) return null;
    const files = (doc.files ?? []).map((f) => {
      const bytes = f.data.buffer;
      // A view of the bytes the driver read, not a copy
      return { path: f.path, data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
    });
    return { version: doc.version, created_at: doc.created_at, files };
  }

  async checkSkill(files: BundleFile[], opts: { name?: string } = {}): Promise<SkillCheck> {
    const parsed = parseBundle(files);
    if (!parsed.ok) return { ok: false, issues: parsed.issues };
    const bundle = parsed.value;
    const name = bundle.manifest.name;
    if (opts.name !== undefined && opts.name !== name) {
      return { ok: false, issues: [keyed("SKILL.md.name", "invalid", "issue.bundle_name", { name, expected: opts.name })], bundle };
    }
    // Every agent using the bundle must still contain its allowed-tools
    const [users, current] = await Promise.all([this.skillUsers(name), this.skills.findOne({ _id: name }, { projection: { hash: 1 } })]);
    const issues = users.flatMap((u) => checkSkillManifest(u.spec, bundle.manifest, ["agents", u.name]));
    // Equal content, equal hash: saving would make no new version
    return { ok: issues.length === 0, issues, bundle, narrowing: narrowingOf(users, bundle.manifest), changed: current?.hash !== bundle.hash };
  }

  async skillNarrowing(name: string, manifest: SkillManifest): Promise<SkillNarrowing[]> {
    return narrowingOf(await this.skillUsers(name), manifest);
  }

  /**
   * A library sync writes only while it holds its lease: checked
   * and extended in the transaction of the write, so a sync that lost its
   * lease to another can no longer undo what the newer one did.
   */
  private async holdLease(lease: LibraryLease, session: ClientSession): Promise<void> {
    const res = await this.db
      .collection<{ _id: string }>("skill_libraries")
      .updateOne({ _id: lease.library, "lease.token": lease.token }, { $set: { "lease.until": new Date(Date.now() + lease.ms) } }, { session });
    if (res.matchedCount !== 1) throw new LibraryLeaseLost(lease.library);
  }

  async saveSkill(files: BundleFile[], opts: { name?: string; origin?: SaveOrigin; library?: SkillOrigin; lease?: LibraryLease } = {}): Promise<SaveResult<SkillRecord>> {
    const checked = await this.checkSkill(files, opts.name !== undefined ? { name: opts.name } : {});
    if (!checked.ok || !checked.bundle) return { ok: false, issues: checked.issues };
    const bundle = checked.bundle;
    const name = bundle.manifest.name;

    const result = await this.inTransaction<SkillRecord>(async (session) => {
      if (opts.lease) await this.holdLease(opts.lease, session);
      const current = await this.skills.findOne({ _id: name }, { session });
      // A library never overwrites a bundle it did not make: the sync reports it as foreign
      if (opts.library && current && current.origin?.library !== opts.library.library) return { ok: false, conflict: { current: current.version } };
      // A library's bundle saved again by it: its origin follows the entry (version, link), released
      const origin: SkillOrigin | undefined = opts.library ? { ...opts.library, withdrawn: null } : undefined;
      if (current && current.hash === bundle.hash) {
        if (origin && JSON.stringify(current.origin ?? null) !== JSON.stringify(origin)) {
          await this.skills.updateOne({ _id: name }, { $set: { origin } }, { session });
          return { ok: true, record: toSkill({ ...current, origin }), created: false, changed: false };
        }
        // Uploaded by hand with the same content: no new version, but no library's any more either, as with new
        // content; a withdrawn bundle runs again (the way back after its library was deleted)
        if (!opts.library && current.origin) {
          await this.skills.updateOne({ _id: name }, { $unset: { origin: "" } }, { session });
          const { origin: _gone, ...rest } = current;
          return { ok: true, record: toSkill(rest), created: false, changed: false };
        }
        return { ok: true, record: toSkill(current), created: false, changed: false };
      }
      const now = new Date().toISOString();
      const version = (current?.version ?? 0) + 1;
      const meta = bundle.files.map((f) => ({ path: f.path, size: f.data.length }));
      await this.skillVersionsCol.insertOne(
        {
          name,
          version,
          manifest: bundle.manifest,
          body: bundle.body,
          files: bundle.files.map((f) => ({ path: f.path, size: f.data.length, data: new Binary(f.data) })),
          size: bundle.size,
          hash: bundle.hash,
          created_at: now,
          ...(opts.origin ? { by: opts.origin } : {}),
        },
        { session },
      );
      const doc: SkillDoc = {
        _id: name,
        name,
        version,
        manifest: bundle.manifest,
        body: bundle.body,
        files: meta,
        size: bundle.size,
        hash: bundle.hash,
        created_at: current?.created_at ?? now,
        updated_at: now,
        // Uploaded by hand, a bundle is no library's any more: the library leaves it alone from then on
        ...(origin ? { origin } : {}),
      };
      await this.skills.replaceOne({ _id: name }, doc, { upsert: true, session });
      return { ok: true, record: toSkill(doc), created: !current, changed: true };
    });
    if (!result.ok && "conflict" in result && result.conflict.current < 0) {
      return { ok: false, conflict: { current: (await this.getSkill(name))?.version ?? 0 } };
    }
    return result;
  }

  async setSkillWithdrawn(name: string, library: string, withdrawn: { at: string; reason: Text } | null, lease?: LibraryLease): Promise<boolean> {
    if (!lease) {
      const res = await this.skills.updateOne({ _id: name, "origin.library": library }, { $set: { "origin.withdrawn": withdrawn } });
      return res.matchedCount === 1;
    }
    const session = this.client.startSession();
    try {
      let matched = false;
      await session.withTransaction(async () => {
        await this.holdLease(lease, session);
        const res = await this.skills.updateOne({ _id: name, "origin.library": library }, { $set: { "origin.withdrawn": withdrawn } }, { session });
        matched = res.matchedCount === 1;
      });
      return matched;
    } finally {
      await session.endSession();
    }
  }

  async deleteSkill(name: string): Promise<{ ok: true; deleted: boolean } | { ok: false; usedBy: string[] }> {
    const users = await this.agents.find({ "spec.skills": name, archived_at: { $exists: false } }, { projection: { _id: 1 } }).toArray();
    if (users.length > 0) return { ok: false, usedBy: users.map((u) => u._id).sort() };
    const res = await this.skills.deleteOne({ _id: name });
    await this.skillVersionsCol.deleteMany({ name });
    return { ok: true, deleted: res.deletedCount === 1 };
  }

  /** The agents using a bundle, not those in the trash, by name */
  private skillUsers(name: string): Promise<AgentDoc[]> {
    return this.agents.find({ "spec.skills": name, archived_at: { $exists: false } }).sort({ _id: 1 }).toArray();
  }

  private async skillManifests(): Promise<Map<string, SkillManifest>> {
    const docs = await this.skills.find({}, { projection: { manifest: 1 } }).toArray();
    return new Map(docs.map((d) => [d._id, d.manifest]));
  }

  private async providerMap(): Promise<Map<string, Provider>> {
    const docs = await this.providers.find({}).toArray();
    return new Map(docs.map((d) => [d._id, d.spec]));
  }

  /** Runs `work` in a transaction; a lost race on the version index becomes a conflict. */
  private async inTransaction<T>(work: (session: ClientSession) => Promise<SaveResult<T>>): Promise<SaveResult<T>> {
    const session = this.client.startSession();
    try {
      let result: SaveResult<T> | undefined;
      await session.withTransaction(async () => {
        result = await work(session);
      });
      if (!result) throw new Error("registry transaction ended without a result");
      return result;
    } catch (err) {
      if (err instanceof Outcome) return err.result as SaveResult<T>;
      if (err instanceof MongoServerError && err.code === 11000) {
        return { ok: false, conflict: { current: -1 } };
      }
      throw err;
    } finally {
      await session.endSession();
    }
  }
}
