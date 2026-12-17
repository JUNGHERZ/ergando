// The pool of runners: the one SandboxProvider the core uses when
// sandboxes may run on several runners. Its members are the implicit runner
// `default` (RUNNER_URL, or the Docker of this machine) and the runners of the
// collection `runners`, each reached over its API with its own token.
//
// Where a sandbox lives is remembered in `sandbox_placements`, and every call
// for it goes there. A new sandbox goes to a runner the agent's placement
// allows (runners by name, required attributes) that is switched on, reachable,
// offers the sandbox's network and is not full, chosen by the strategy: the
// least loaded (default), the first that fits (the next when it is full), or
// each in turn. An agent's sandbox stays where it was made, its home is there:
// a runner deleted, or one the agent no longer allows, strands it until a
// human resets it (sandboxes.reset). A run's sandbox whose runner fails begins
// anew on another one, as after a crash. A sandbox from before the runners
// lives on the implicit runner and is found there.
//
// Runners belong to the installation, not to a tenant: one fleet per process
// holds them with what the last look at each found, shared by every tenant's
// pool. A runner that names tenants serves those only, every tenant with "*";
// one that names none serves the default tenant only, except
// the implicit runner, which serves every tenant until runners.update names
// some. A tenant's pool places its sandboxes on the runners that serve it,
// keeps their placements in the tenant's view of the database, and sees its
// own sandboxes only: on a runner their ids carry the tenant's prefix
// (src/sandbox/tenant.ts).

import { createHmac } from "node:crypto";
import { said, say, type Said, type Text } from "../i18n/said.js";
import { serialized } from "../core/serial.js";
import { RemoteProvider } from "./remote.js";
import { tenantSandboxes } from "./tenant.js";
import { DEFAULT_TENANT } from "../core/tenant.js";
import { DEFAULT_PRIORITY, DEFAULT_RUNNER, type Placement, type RunnerAttributes, type RunnerRecord, type RunnerStore } from "./runners.js";
import {
  SandboxNoRunner,
  SandboxNotFound,
  SandboxRefusal,
  SandboxStranded,
  SandboxUnavailable,
  type EgressHealth,
  type ExecOptions,
  type ExecResult,
  type FileEntry,
  type MemoryOp,
  type MemoryOpResult,
  type MemorySurvey,
  type RunnerStrategy,
  type SandboxFile,
  type SandboxHealth,
  type SandboxInfo,
  type SandboxLoad,
  type SandboxPlacement,
  type SandboxProvider,
  type SandboxSpec,
} from "./types.js";

/** How often the pool reads its runners again and looks at each (health, load) */
export const POOL_CHECK_MS = 20_000;
/** A look at a runner, or its list of sandboxes, takes at most this long */
const LOOK_MS = 8_000;
/** An agent's sandbox whose runner has been unreachable this long is stranded: a human decides */
export const RUNNER_GONE_MS = 5 * 60_000;
/** From this pressure a runner is full for first_fit: new sandboxes go to the next one */
export const FULL_PRESSURE = 0.9;
/** Placements this process keeps in memory */
const PLACEMENTS_KEPT = 10_000;
/** Only to tell a runner's address and token apart from before: no secret */
const FINGERPRINT_KEY = "ergando runner fingerprint";

/** A runner as the pool holds it */
interface Member {
  name: string;
  /** The runner of the environment (RUNNER_URL, or the Docker of this machine) */
  implicit: boolean;
  /** Its record; for the implicit runner the one of its name, when there is one */
  record: RunnerRecord | null;
  /** null when its token cannot be opened (`problem` says why) */
  provider: SandboxProvider | null;
  problem: Text | null;
  /** The token as it is sent, for the egress tunnel (src/egress/tunnel.ts); null for the Docker of this machine */
  token: string | null;
  url: string | null;
  fingerprint: string;
  health: SandboxHealth | null;
  load: SandboxLoad | null;
  /** When it was last looked at (0: never) */
  checkedAt: number;
  /** Since when it has been unreachable */
  downSince: number | null;
  looking: Promise<void> | null;
}

/** A runner's state for the operations: its record's fields and what the last look found */
export interface RunnerState {
  name: string;
  implicit: boolean;
  kind: "local" | "runner";
  /** Its address; null for the Docker of this machine */
  url: string | null;
  /** The reference of its token, never a value; null for the implicit runner (RUNNER_TOKEN) */
  token: string | null;
  description?: string;
  enabled: boolean;
  attributes: RunnerAttributes;
  max_sandboxes?: number;
  priority: number;
  /** ready: sandboxes start; down: unreachable; starting: reachable, the image not ready; unusable: its token cannot be opened; unknown: not looked at yet */
  state: "ready" | "starting" | "down" | "unusable" | "unknown";
  detail: Text | null;
  health: SandboxHealth | null;
  load: SandboxLoad | null;
  checked_at: string | null;
  down_since: string | null;
  record: RunnerRecord | null;
}

export interface FleetDeps {
  /** The runners' records: the installation's, the same for every tenant */
  store: RunnerStore;
  /** The implicit runner as createSandboxProvider made it: null with the reason when there is none; its address and token in split */
  implicit: { provider: SandboxProvider | null; reason: Said | null; url?: string; token?: string };
  /** Opens a token reference (${vault:…} or ${env:…}): the value, or why not */
  resolve: (ref: string) => Promise<{ value: string; errors: Said[] }>;
  /** The provider of a registered runner; by default its API over HTTP(S) */
  connect?: (url: string, token: string) => SandboxProvider;
  /**
   * How many core processes work on this database now (src/core/cluster.ts), over the whole installation. With more
   * than one no runner offers the network allowlist: the egress proxy holds a run's lease in the memory of the core
   * that works it, and a runner's relay or tunnel reaches whichever core its address leads to (fail closed, before a
   * sandbox is made)
   */
  cores?: () => Promise<number>;
  log: (line: string) => void;
  now?: () => number;
}

export interface PoolDeps {
  /** The placements of the tenant's sandboxes; without a fleet also the runners' records */
  store: RunnerStore;
  /** The runners of this process, shared by every tenant's pool; without it the pool has its own, made from these deps */
  fleet?: RunnerFleet;
  /**
   * The tenant whose sandboxes the pool routes: only runners that serve it take new ones, and on a runner its
   * sandboxes' ids carry its prefix. Without it the pool sees every sandbox under its own id (one tenant, tests)
   */
  tenant?: string;
  /** The most sandboxes the tenant has running at once: checked before a new one is placed */
  maxRunning?: () => number | undefined;
  /** ERGANDO_RUNNER_STRATEGY: how to choose where the agent says nothing */
  strategy: RunnerStrategy;
  implicit?: FleetDeps["implicit"];
  resolve?: FleetDeps["resolve"];
  connect?: FleetDeps["connect"];
  cores?: FleetDeps["cores"];
  log: (line: string) => void;
  now?: () => number;
}

/** In a runner's tenants: every tenant */
export const ALL_TENANTS = "*";

/**
 * The tenants a runner serves: those it names, every tenant with "*". One added
 * as data that names none serves the default tenant only, so a runner sees no tenant's data and run tokens unless
 * the operator says so. The implicit runner (the operator's own RUNNER_URL or Docker) serves every tenant while
 * nothing is set; a list emptied since (the last of its tenants deleted) leaves it the default tenant's
 */
export function tenantsServed(record: Pick<RunnerRecord, "tenants"> | null | undefined, implicit: boolean): string[] {
  const list = record?.tenants;
  if (list === undefined) return implicit ? [ALL_TENANTS] : [DEFAULT_TENANT];
  if (list.length === 0) return [DEFAULT_TENANT];
  return list.includes(ALL_TENANTS) ? [ALL_TENANTS] : list;
}

/** Whether a runner serves a tenant (tenantsServed) */
export function servesTenant(record: Pick<RunnerRecord, "tenants"> | null | undefined, tenant: string, implicit = false): boolean {
  const served = tenantsServed(record, implicit);
  return served.includes(ALL_TENANTS) || served.includes(tenant);
}

/** What `work` gives within `ms`, else the fallback's */
async function within<T>(work: Promise<T>, ms: number, fallback: () => T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback()), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How busy a runner is, 0 to 1 (and above): the highest of its processors' load, its memory and disk in use and its
 * sandboxes against its most; without numbers (an older runner) in the middle
 */
export function pressure(load: SandboxLoad | null, sandboxes: number, max?: number): number {
  const parts: number[] = [];
  if (load) {
    if (load.cpus > 0) parts.push(load.load1 / load.cpus);
    if (load.memory_total_bytes > 0) parts.push(1 - load.memory_free_bytes / load.memory_total_bytes);
    if (load.disk_total_bytes && load.disk_free_bytes !== undefined) parts.push(1 - load.disk_free_bytes / load.disk_total_bytes);
  } else {
    parts.push(0.5);
  }
  if (max) parts.push(sandboxes / max);
  return Math.max(0, ...parts);
}

/** One runner that may take a new sandbox, as the strategies see it */
export interface Candidate {
  name: string;
  ready: boolean;
  priority: number;
  sandboxes: number;
  pressure: number;
}

/**
 * The order in which runners are asked to take a new sandbox: ready ones first, then by the strategy. least_loaded:
 * the lowest pressure, then the fewest sandboxes, the priority and the name; first_fit: the agent's order of its
 * runners (else priority, then name), those not full first; round_robin: by name, from the turn on.
 */
export function orderCandidates(candidates: readonly Candidate[], strategy: RunnerStrategy, preferred: readonly string[] = [], turn = 0): Candidate[] {
  const byName = (a: Candidate, b: Candidate): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const byPriority = (a: Candidate, b: Candidate): number => a.priority - b.priority || byName(a, b);
  let ordered: Candidate[];
  if (strategy === "round_robin") {
    const sorted = [...candidates].sort(byName);
    const start = sorted.length > 0 ? turn % sorted.length : 0;
    ordered = [...sorted.slice(start), ...sorted.slice(0, start)];
  } else if (strategy === "first_fit") {
    const rank = (c: Candidate): number => {
      const i = preferred.indexOf(c.name);
      return i < 0 ? preferred.length : i;
    };
    const base = [...candidates].sort((a, b) => rank(a) - rank(b) || byPriority(a, b));
    ordered = [...base.filter((c) => c.pressure < FULL_PRESSURE), ...base.filter((c) => c.pressure >= FULL_PRESSURE).sort((a, b) => a.pressure - b.pressure)];
  } else {
    ordered = [...candidates].sort((a, b) => a.pressure - b.pressure || a.sandboxes - b.sandboxes || byPriority(a, b));
  }
  return [...ordered.filter((c) => c.ready), ...ordered.filter((c) => !c.ready)];
}

/** Whether a runner's record and reports meet the agent's placement (names and attributes), or why not */
export function placementMisfit(
  runner: { name: string; attributes: RunnerAttributes; arch?: string | null },
  placement: SandboxPlacement | undefined,
): string | null {
  if (!placement) return null;
  if (placement.runners && !placement.runners.includes(runner.name)) return "nicht unter den Runnern des Agenten";
  const req = placement.requires;
  if (!req) return null;
  const a = runner.attributes;
  if (req.node !== undefined && a.node !== req.node) return `Knoten ${a.node ?? "—"} statt ${req.node}`;
  if (req.location !== undefined && a.location !== req.location) return `Ort ${a.location ?? "—"} statt ${req.location}`;
  if (req.arch !== undefined && runner.arch !== req.arch) return `Architektur ${runner.arch ?? "unbekannt"} statt ${req.arch}`;
  const missing = (req.labels ?? []).filter((l) => !(a.labels ?? []).includes(l));
  if (missing.length > 0) return `ohne die Labels ${missing.join(", ")}`;
  return null;
}

function tag(info: SandboxInfo, runner: string): SandboxInfo {
  return { ...info, runner };
}

function fingerprintOf(url: string | undefined, token: string): string {
  return createHmac("sha256", FINGERPRINT_KEY).update(JSON.stringify({ url: url ?? null, token })).digest("hex");
}

/**
 * The runners of one process: their providers and what the last look at each found (health, load), read
 * again and looked at every POOL_CHECK_MS. Every tenant's pool uses the one fleet, so many tenants do not mean many
 * looks at a runner.
 */
export class RunnerFleet {
  members = new Map<string, Member>();
  /** The record of the implicit runner's name (its description, attributes and limits), also while there is none */
  defaultRecord: RunnerRecord | null = null;
  /** Several core processes on this database at the last refresh: no network allowlist then (FleetDeps.cores) */
  private several = false;
  private timer: NodeJS.Timeout | null = null;
  private readonly refreshSerially = serialized(() => this.rebuild());

  constructor(readonly d: FleetDeps) {
    // The implicit runner at once: the pool serves before it first read the collection
    if (d.implicit.provider) this.members.set(DEFAULT_RUNNER, this.implicitMember(null));
  }

  now(): number {
    return this.d.now?.() ?? Date.now();
  }

  private implicitMember(record: RunnerRecord | null): Member {
    const provider = this.d.implicit.provider!;
    const remote = provider.kind === "runner";
    return {
      name: DEFAULT_RUNNER,
      implicit: true,
      record,
      provider,
      problem: null,
      token: remote ? (this.d.implicit.token ?? null) : null,
      url: remote ? (this.d.implicit.url ?? null) : null,
      fingerprint: "",
      health: null,
      load: null,
      checkedAt: 0,
      downSince: null,
      looking: null,
    };
  }

  /**
   * Reads the runners again: builds new and changed ones, keeps the rest with what was last seen of them. Calls
   * after a change and from the timer do not run side by side (src/core/serial.ts).
   */
  refresh(): Promise<void> {
    return this.refreshSerially();
  }

  private async rebuild(): Promise<void> {
    // A count that does not come keeps the last one
    if (this.d.cores) this.several = (await this.d.cores().catch(() => (this.several ? 2 : 1))) > 1;
    const records = await this.d.store.list();
    const next = new Map<string, Member>();
    this.defaultRecord = records.find((r) => r.name === DEFAULT_RUNNER) ?? null;
    const implicit = this.members.get(DEFAULT_RUNNER);
    if (implicit?.implicit) {
      implicit.record = this.defaultRecord;
      next.set(DEFAULT_RUNNER, implicit);
    }
    for (const record of records) {
      if (record.name === DEFAULT_RUNNER) continue;
      const opened = record.token ? await this.d.resolve(record.token) : { value: "", errors: [said("runner.token_missing")] };
      const fingerprint = fingerprintOf(record.url, opened.value);
      const old = this.members.get(record.name);
      if (old && !old.implicit && old.fingerprint === fingerprint) {
        old.record = record;
        next.set(record.name, old);
        continue;
      }
      const ok = opened.errors.length === 0 && opened.value !== "" && Boolean(record.url);
      const connect = this.d.connect ?? ((url: string, token: string) => new RemoteProvider({ url, token, log: this.d.log }));
      next.set(record.name, {
        name: record.name,
        implicit: false,
        record,
        provider: ok ? connect(record.url!, opened.value) : null,
        problem: ok ? null : opened.errors.length > 0 ? opened.errors : said("runner.token_missing"),
        token: ok ? opened.value : null,
        url: record.url ?? null,
        fingerprint,
        health: null,
        load: null,
        checkedAt: 0,
        downSince: null,
        looking: null,
      });
      if (old && !old.implicit) void old.provider?.close().catch(() => undefined);
    }
    for (const [name, old] of this.members) if (!next.has(name) && !old.implicit) void old.provider?.close().catch(() => undefined);
    this.members = next;
  }

  /** A runner's network allowlist as the pool offers it: off while several core processes work (FleetDeps.cores) */
  egressOf(health: SandboxHealth | null | undefined): EgressHealth | undefined {
    if (this.several) return { state: "off", reason: said("egress.several_cores") };
    return health?.egress;
  }

  withEgress(health: SandboxHealth): SandboxHealth {
    if (!this.several) return health;
    return { ...health, egress: this.egressOf(health)! };
  }

  /** Looks at a runner (health and load) when the last look is older than POOL_CHECK_MS, or at once with `force` */
  async look(m: Member, force = false): Promise<void> {
    const provider = m.provider;
    if (!provider) return;
    if (!force && m.checkedAt > 0 && this.now() - m.checkedAt < POOL_CHECK_MS) return;
    m.looking ??= (async () => {
      const [health, load] = await Promise.all([
        within(
          provider.health().catch((err: unknown): SandboxHealth => ({ ready: false, docker: "unreachable", image: "missing", detail: err instanceof Error ? err.message : String(err) })),
          LOOK_MS,
          (): SandboxHealth => ({ ready: false, docker: "unreachable", image: "missing", detail: `keine Antwort in ${LOOK_MS / 1000} s` }),
        ),
        within((provider.load?.() ?? Promise.resolve(null)).catch(() => null), LOOK_MS, () => null),
      ]);
      this.note(m, health);
      if (load) m.load = load;
    })().finally(() => {
      m.looking = null;
    });
    await m.looking;
  }

  /** What a look at a runner's health found */
  note(m: Member, health: SandboxHealth): void {
    const now = this.now();
    m.health = health;
    m.checkedAt = now;
    if (health.docker === "ok") m.downSince = null;
    else m.downSince ??= now;
  }

  /** A call to a runner failed as if it were gone: the next choice looks at it again first */
  suspect(m: Member): void {
    m.checkedAt = 0;
    void this.look(m, true).catch(() => undefined);
  }

  reachable(m: Member): boolean {
    return Boolean(m.provider && m.health && m.health.docker === "ok");
  }

  stateOf(m: Member): RunnerState {
    const r = m.record;
    const state: RunnerState["state"] = !m.provider ? "unusable" : !m.health ? "unknown" : m.health.docker !== "ok" ? "down" : m.health.ready ? "ready" : "starting";
    return {
      name: m.name,
      implicit: m.implicit,
      kind: m.provider?.kind ?? "runner",
      url: m.url,
      token: m.implicit ? null : (r?.token ?? null),
      ...(r?.description ? { description: r.description } : {}),
      enabled: r?.enabled ?? true,
      attributes: r?.attributes ?? {},
      ...(r?.max_sandboxes !== undefined ? { max_sandboxes: r.max_sandboxes } : {}),
      priority: r?.priority ?? DEFAULT_PRIORITY,
      state,
      detail: !m.provider ? m.problem : state === "ready" ? null : (m.health?.detail ?? null),
      health: m.health ? this.withEgress(m.health) : null,
      load: m.load,
      checked_at: m.checkedAt > 0 ? new Date(m.checkedAt).toISOString() : null,
      down_since: m.downSince !== null ? new Date(m.downSince).toISOString() : null,
      record: r,
    };
  }

  /**
   * The implicit runner while there is none (no RUNNER_URL, no Docker): its name is taken, it says why, and what
   * runners.update gave it stays
   */
  implicitAbsent(): RunnerState {
    const r = this.defaultRecord;
    return {
      name: DEFAULT_RUNNER,
      implicit: true,
      // Without RUNNER_URL the implicit runner would be the Docker of this machine
      kind: this.d.implicit.url ? "runner" : "local",
      url: this.d.implicit.url || null,
      token: null,
      ...(r?.description ? { description: r.description } : {}),
      enabled: r?.enabled ?? true,
      attributes: r?.attributes ?? {},
      ...(r?.max_sandboxes !== undefined ? { max_sandboxes: r.max_sandboxes } : {}),
      priority: r?.priority ?? DEFAULT_PRIORITY,
      state: "unusable",
      detail: this.d.implicit.reason ?? said("runner.none"),
      health: null,
      load: null,
      checked_at: null,
      down_since: null,
      record: r,
    };
  }

  /** The runners whose relay may open the egress tunnel (src/egress/tunnel.ts), with their tokens */
  tunnelRunners(): Array<{ name: string; token: string }> {
    return [...this.members.values()].flatMap((m) => (m.token ? [{ name: m.name, token: m.token }] : []));
  }

  /** Every runner's provider: the installation's sweeps over all of them (a tenant's sandboxes when it is deleted) */
  providers(): SandboxProvider[] {
    return [...this.members.values()].flatMap((m) => (m.provider ? [m.provider] : []));
  }

  /** Looks at one runner now (runners.test): its health and load as they are */
  async test(name: string): Promise<{ state: RunnerState; ms: number } | null> {
    const m = this.members.get(name);
    if (!m) return null;
    const began = this.now();
    await this.look(m, true);
    return { state: this.stateOf(m), ms: Math.max(0, this.now() - began) };
  }

  /** Reads the runners and looks at each every POOL_CHECK_MS (the daemon starts it, once per process) */
  start(): void {
    if (this.timer) return;
    const tick = (): void => {
      void (async () => {
        await this.refresh();
        await Promise.all([...this.members.values()].map((m) => this.look(m, true)));
      })().catch((err: unknown) => this.d.log(`[runner] Runner nicht gelesen: ${err instanceof Error ? err.message : String(err)}`));
    };
    tick();
    this.timer = setInterval(tick, POOL_CHECK_MS);
    this.timer.unref();
  }

  prepare(): void {
    for (const m of this.members.values()) m.provider?.prepare();
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await Promise.all([...this.members.values()].flatMap((m) => (m.provider ? [m.provider.close().catch(() => undefined)] : [])));
  }
}

/** How long a sandbox's start holds a place under the tenant's max_sandboxes while it is made (an image may be built first) */
const START_HOLD_MS = 30 * 60_000;
/** How long it still holds one once it runs: until every look at the runners sees it running */
const START_SETTLE_MS = 60_000;

/** Why a tenant's sandbox on a runner that no longer serves the tenant cannot go on there */
const NOT_FOR_TENANT = "der Runner ist für diesen Mandanten nicht mehr zugelassen";

export class RunnerPool implements SandboxProvider {
  private readonly fleet: RunnerFleet;
  /** Whether the fleet is this pool's own (one tenant, tests): then the pool starts and closes it */
  private readonly ownFleet: boolean;
  private readonly tenant: string;
  private readonly placed = new Map<string, Placement>();
  private turn = 0;
  /** Each runner's provider as the tenant sees it (src/sandbox/tenant.ts) */
  private readonly views = new WeakMap<SandboxProvider, SandboxProvider>();

  constructor(private readonly d: PoolDeps) {
    this.ownFleet = !d.fleet;
    this.fleet =
      d.fleet ??
      new RunnerFleet({
        store: d.store,
        implicit: d.implicit ?? { provider: null, reason: null },
        resolve: d.resolve ?? (async () => ({ value: "", errors: [said("runner.token_missing")] })),
        ...(d.connect ? { connect: d.connect } : {}),
        ...(d.cores ? { cores: d.cores } : {}),
        log: d.log,
        ...(d.now ? { now: d.now } : {}),
      });
    this.tenant = d.tenant ?? DEFAULT_TENANT;
  }

  get kind(): "local" | "runner" {
    return this.fleet.d.implicit.provider?.kind ?? "runner";
  }

  /** The placements of the tenant's sandboxes and the runners' records */
  get store(): RunnerStore {
    return this.d.store;
  }

  /** How the pool chooses where an agent says nothing */
  get strategy(): RunnerStrategy {
    return this.d.strategy;
  }

  /** Whether a runner serves this pool's tenant */
  private serves(m: Member): boolean {
    return servesTenant(m.record, this.tenant, m.implicit);
  }

  /** The runners that serve this pool's tenant */
  private mine(): Member[] {
    return [...this.fleet.members.values()].filter((m) => this.serves(m));
  }

  /** Whether a runner that serves the tenant is there: the implicit one or a registered one */
  usable(): boolean {
    return this.mine().length > 0;
  }

  /** Why no sandbox can run here, while no runner is there for the tenant */
  reason(): Said | null {
    if (this.usable()) return null;
    return this.fleet.members.size > 0 ? said("runner.none_for_tenant") : this.fleet.d.implicit.reason;
  }

  private now(): number {
    return this.fleet.now();
  }

  /** A runner's provider as the tenant sees it: its own sandboxes, under the ids it gave them */
  private via(m: Member): SandboxProvider | null {
    const provider = m.provider;
    if (!provider || this.d.tenant === undefined) return provider;
    let view = this.views.get(provider);
    if (!view) {
      view = tenantSandboxes(provider, this.tenant, () => undefined);
      this.views.set(provider, view);
    }
    return view;
  }

  /** Reads the runners again (after a change): every tenant's pool sees it at once */
  refresh(): Promise<void> {
    return this.fleet.refresh();
  }

  private remember(p: Placement): void {
    this.placed.delete(p.id);
    this.placed.set(p.id, p);
    if (this.placed.size > PLACEMENTS_KEPT) this.placed.delete(this.placed.keys().next().value!);
  }

  /**
   * Where a sandbox lives: as remembered, as stored, or found on a runner (a sandbox from before the runners, a
   * placement lost); `everywhere` asks every reachable runner that serves the tenant, otherwise only the implicit one
   */
  private async locate(id: string, everywhere: boolean): Promise<Placement | null> {
    const cached = this.placed.get(id);
    if (cached) return cached;
    const stored = await this.d.store.placement(id);
    if (stored) {
      this.remember(stored);
      return stored;
    }
    const asked = this.mine().filter((m) => m.provider && (m.implicit || (everywhere && m.downSince === null)));
    const found = await Promise.all(
      asked.map(async (m) => {
        try {
          const info = await within(this.via(m)!.status(id), LOOK_MS, () => null);
          return info ? { m, info } : null;
        } catch {
          return null;
        }
      }),
    );
    const hit = found.find((x) => x !== null);
    if (!hit) return null;
    const p = await this.d.store.place({ id, runner: hit.m.name, agent: hit.info.agent, scope: hit.info.scope, ...(hit.info.run ? { run: hit.info.run } : {}), at: new Date(this.now()).toISOString() });
    this.remember(p);
    return p;
  }

  /** The stranded error of an agent's sandbox on a runner that is gone */
  private strandedError(id: string, runner: string, why: "deleted" | "not_allowed" | "unreachable", detail?: string): SandboxStranded {
    const cause = {
      deleted: `den es nicht mehr gibt`,
      not_allowed: `den der Agent nicht mehr zulässt${detail ? ` (${detail})` : ""}`,
      unreachable: `der seit mehr als ${RUNNER_GONE_MS / 60_000} Minuten nicht erreichbar ist${detail ? ` (${detail})` : ""}`,
    }[why];
    return new SandboxStranded(
      `Die Sandbox ${id} liegt auf dem Runner „${runner}“, ${cause}; ihr Home ist dort. Ein Mensch entscheidet: auf den Runner warten oder die Sandbox zurücksetzen (sandboxes.reset), dann beginnt sie auf einem anderen Runner neu, ohne die Dateien ihres Homes.`,
      runner,
      why,
    );
  }

  /** The runner a sandbox lives on, for a call to it (also one that no longer serves the tenant: its sandbox is still there) */
  private async route(id: string): Promise<{ m: Member; provider: SandboxProvider; p: Placement }> {
    const p = await this.locate(id, true);
    if (!p) throw new SandboxNotFound(`Die Sandbox ${id} gibt es nicht`);
    const m = this.fleet.members.get(p.runner);
    if (!m) throw this.strandedError(id, p.runner, "deleted");
    const provider = this.via(m);
    if (!provider) throw new SandboxUnavailable(`Runner ${m.name}: ${say("de", m.problem ?? said("runner.token_missing"))}`);
    return { m, provider, p };
  }

  /**
   * A call to the runner a sandbox lives on. One that does not know the sandbox while this process remembered its
   * placement may be behind another process (a reset): the stored placement decides, and the call goes there once.
   */
  private async routed<T>(id: string, fn: (provider: SandboxProvider, m: Member) => Promise<T>): Promise<T> {
    const first = await this.route(id);
    try {
      return await fn(first.provider, first.m);
    } catch (err) {
      if (err instanceof SandboxUnavailable) this.fleet.suspect(first.m);
      if (!(err instanceof SandboxNotFound)) throw err;
      this.placed.delete(id);
      const stored = await this.d.store.placement(id);
      if (!stored || stored.runner === first.p.runner) throw err;
      this.remember(stored);
      const again = await this.route(id);
      return fn(again.provider, again.m);
    }
  }

  async ensure(spec: SandboxSpec): Promise<SandboxInfo> {
    const { placement, ...bare } = spec;
    // The tenant's cap on sandboxes running at once holds before any runner is asked, also for sandboxes its runs ask
    // for at the same moment, in this core process or another: each start is held in the tenant's view of the
    // database and granted only while the sandboxes running and the starts held, each once, stay below the cap
    const max = this.d.maxRunning?.();
    let held = false;
    if (max !== undefined) {
      const running = (await this.list()).filter((s) => s.state === "running").map((s) => s.id);
      if (!running.includes(spec.id)) {
        const hold = await this.d.store.holdStart(spec.id, running, max, START_HOLD_MS, this.now());
        if (!hold.granted) throw new SandboxRefusal(`Der Mandant hat schon ${hold.count} laufende Sandbox(en), so viele wie erlaubt (${max}; gerade startende eingerechnet).`);
        held = true;
      }
    }
    if (!held) return this.ensurePlaced(spec, bare, placement);
    try {
      const info = await this.ensurePlaced(spec, bare, placement);
      // Running now: held a little longer, until every look at the runners sees it
      await this.d.store.settleStart(spec.id, START_SETTLE_MS, this.now()).catch(() => undefined);
      return info;
    } catch (err) {
      await this.d.store.releaseStart(spec.id).catch(() => undefined);
      throw err;
    }
  }

  /** A sandbox where it is placed, or placed anew */
  private async ensurePlaced(spec: SandboxSpec, bare: SandboxSpec, placement: SandboxPlacement | undefined): Promise<SandboxInfo> {
    // Only the implicit runner is asked for a sandbox without a placement: before the runners every one lived there
    const p = await this.locate(spec.id, false);
    if (p) {
      const m = this.fleet.members.get(p.runner);
      const misfit = !m ? "gone" : !this.serves(m) ? NOT_FOR_TENANT : placementMisfit({ name: m.name, attributes: m.record?.attributes ?? {}, arch: m.load?.arch ?? null }, placement);
      if (m && !misfit) {
        const provider = this.via(m);
        if (!provider) throw new SandboxUnavailable(`Runner ${m.name}: ${say("de", m.problem ?? said("runner.token_missing"))}`);
        try {
          return tag(await provider.ensure(bare), m.name);
        } catch (err) {
          if (!(err instanceof SandboxUnavailable)) throw err;
          this.fleet.suspect(m);
          if (spec.scope === "agent") {
            // Its home is there: it waits for the runner, and after long a human decides
            if (m.downSince !== null && this.now() - m.downSince >= RUNNER_GONE_MS) throw this.strandedError(spec.id, m.name, "unreachable", err.message);
            throw err;
          }
          // A run's sandbox begins anew elsewhere, as after a crash: what it held is lost with the runner
          this.d.log(`[runner] Sandbox ${spec.id}: Runner ${m.name} nicht erreichbar (${err.message}); sie beginnt auf einem anderen Runner neu`);
          return this.placeAnew(spec, bare, placement, new Set([m.name]), p);
        }
      }
      if (spec.scope === "agent") throw this.strandedError(spec.id, p.runner, m ? "not_allowed" : "deleted", m ? (misfit ?? undefined) : undefined);
      // A run's sandbox on a runner gone, or one no longer allowed: anew on one that is
      const old = m ? this.via(m) : null;
      if (old) void old.remove(spec.id).catch(() => undefined);
      return this.placeAnew(spec, bare, placement, new Set(m ? [m.name] : []), p);
    }
    return this.placeAnew(spec, bare, placement, new Set(), null);
  }

  /** The runners that may take a new sandbox, in the order to ask them: only those that serve the tenant */
  private async choose(spec: SandboxSpec, placement: SandboxPlacement | undefined, exclude: ReadonlySet<string>): Promise<Member[]> {
    if (this.fleet.members.size === 0) throw new SandboxUnavailable(say("de", this.fleet.d.implicit.reason ?? said("runner.none")));
    const all = this.mine().filter((m) => !exclude.has(m.name));
    // A fresh look where the last one is old, so a runner that came back counts
    await Promise.all(all.map((m) => this.fleet.look(m)));
    const refused: string[] = [];
    const fit: Member[] = [];
    for (const m of all) {
      const why =
        m.record?.enabled === false
          ? "ausgeschaltet"
          : (placementMisfit({ name: m.name, attributes: m.record?.attributes ?? {}, arch: m.load?.arch ?? null }, placement) ?? (m.provider ? null : say("de", m.problem ?? said("runner.token_missing"))));
      if (why) refused.push(`${m.name}: ${why}`);
      else fit.push(m);
    }
    if (fit.length === 0) {
      throw new SandboxNoRunner(`Kein Runner darf die Sandbox ${spec.id} nehmen: ${refused.join("; ") || "es gibt keinen"}`);
    }
    const up = fit.filter((m) => this.fleet.reachable(m));
    if (up.length === 0) {
      throw new SandboxUnavailable(`Kein Runner für die Sandbox ${spec.id} erreichbar: ${fit.map((m) => `${m.name} (${m.health?.detail ?? "nicht erreichbar"})`).join("; ")}`);
    }
    // The network: the allowlist only where the runner reaches the egress proxy, the public one where it offers it
    const able = up.filter((m) => (spec.network === "allowlist" ? (this.fleet.egressOf(m.health)?.state ?? "off") !== "off" : spec.network === "public" ? m.health?.public !== false : true));
    if (able.length === 0) {
      const why = up.map((m) => `${m.name}: ${spec.network === "allowlist" ? say("de", this.fleet.egressOf(m.health)?.reason ?? said("egress.off")) : "kein öffentliches Netz"}`).join("; ");
      throw new SandboxRefusal(`Kein Netz ${spec.network} auf einem Runner, der die Sandbox nehmen darf: ${why}`);
    }
    // The most sandboxes a runner holds: those it reports and those placed on it (by every tenant), the more of the two
    const counted = await Promise.all(able.map(async (m) => ({ m, n: Math.max(m.load?.sandboxes ?? 0, await this.d.store.countOn(m.name)) })));
    const room = counted.filter(({ m, n }) => m.record?.max_sandboxes === undefined || n < m.record.max_sandboxes);
    if (room.length === 0) {
      throw new SandboxUnavailable(`Alle Runner, die die Sandbox ${spec.id} nehmen dürfen, sind voll: ${counted.map(({ m, n }) => `${m.name} ${n}/${m.record?.max_sandboxes}`).join(", ")}`);
    }
    const byName = new Map(room.map(({ m }) => [m.name, m]));
    const strategy = placement?.strategy ?? this.d.strategy;
    const order = orderCandidates(
      room.map(({ m, n }) => ({
        name: m.name,
        ready: Boolean(m.health?.ready),
        priority: m.record?.priority ?? DEFAULT_PRIORITY,
        sandboxes: n,
        pressure: pressure(m.load, n, m.record?.max_sandboxes),
      })),
      strategy,
      placement?.runners ?? [],
      strategy === "round_robin" ? this.turn++ : 0,
    );
    return order.map((c) => byName.get(c.name)!);
  }

  /** A new sandbox on the first runner in order that takes it; its placement stored before it is made */
  private async placeAnew(spec: SandboxSpec, bare: SandboxSpec, placement: SandboxPlacement | undefined, exclude: Set<string>, previous: Placement | null): Promise<SandboxInfo> {
    const order = await this.choose(spec, placement, exclude);
    let before = previous;
    let last: Error | null = null;
    for (const m of order) {
      const at = new Date(this.now()).toISOString();
      const fresh = { id: spec.id, runner: m.name, agent: spec.agent, scope: spec.scope, ...(spec.run ? { run: spec.run } : {}), at };
      // A placement that another process forgot meanwhile (a reset) is placed anew: a sandbox made without one would
      // be found by nobody, and the next call would make another one elsewhere
      const p = before ? ((await this.d.store.move(spec.id, before.runner, m.name, at)) ?? (await this.d.store.place(fresh))) : await this.d.store.place(fresh);
      this.remember(p);
      // Placed by another process meanwhile: it lives there
      if (p.runner !== m.name) {
        const there = this.fleet.members.get(p.runner);
        const provider = there ? this.via(there) : null;
        if (!there || !provider) throw new SandboxUnavailable(`Die Sandbox ${spec.id} liegt auf dem Runner ${p.runner}, der hier nicht erreichbar ist`);
        return tag(await provider.ensure(bare), there.name);
      }
      try {
        const info = await this.via(m)!.ensure(bare);
        if (before || order.length > 1) this.d.log(`[runner] Sandbox ${spec.id} auf Runner ${m.name}`);
        return tag(info, m.name);
      } catch (err) {
        // A refusal is the sandbox's own (its image, its limits), not the runner's
        if (!(err instanceof SandboxUnavailable)) throw err;
        this.fleet.suspect(m);
        last = err;
        before = p;
      }
    }
    // None took it: the next attempt chooses anew
    if (before) {
      await this.d.store.forget(spec.id, before.runner).catch(() => undefined);
      this.placed.delete(spec.id);
    }
    throw new SandboxUnavailable(`Kein Runner nahm die Sandbox ${spec.id}: ${last?.message ?? "keiner erreichbar"}`);
  }

  exec(id: string, opts: ExecOptions): Promise<ExecResult> {
    return this.routed(id, (p) => p.exec(id, opts));
  }

  files(id: string, dir: string, opts?: { depth?: number; limit?: number }): Promise<{ entries: FileEntry[]; truncated: boolean }> {
    return this.routed(id, (p) => p.files(id, dir, opts));
  }

  readFile(id: string, path: string, max_bytes: number): Promise<{ content: Buffer; size: number; truncated: boolean }> {
    return this.routed(id, (p) => p.readFile(id, path, max_bytes));
  }

  writeFiles(id: string, dir: string, files: SandboxFile[]): Promise<void> {
    return this.routed(id, (p) => p.writeFiles(id, dir, files));
  }

  collectFiles(
    id: string,
    dir: string,
    limits: { max_files: number; max_bytes: number },
    opts?: { files?: Array<{ path: string; size: number }> },
  ): Promise<{ files: SandboxFile[]; skipped: string[] }> {
    return this.routed(id, (p) => p.collectFiles(id, dir, limits, opts));
  }

  stageSkill(id: string, name: string, version: number, files: SandboxFile[]): Promise<void> {
    return this.routed(id, (p) => p.stageSkill(id, name, version, files));
  }

  surveyMemory(id: string, opts: { list: boolean; verify?: string[] }): Promise<MemorySurvey> {
    return this.routed(id, (p) => p.surveyMemory(id, opts));
  }

  stageMemory(id: string, name: string, op: MemoryOp): Promise<MemoryOpResult> {
    return this.routed(id, (p) => p.stageMemory(id, name, op));
  }

  /** A sandbox where it lives; null when there is none, or its runner is gone (sandboxes.list names it among the stranded) */
  async status(id: string): Promise<SandboxInfo | null> {
    const p = await this.locate(id, true);
    if (!p) return null;
    const m = this.fleet.members.get(p.runner);
    const provider = m ? this.via(m) : null;
    if (!m || !provider) return null;
    try {
      const info = await provider.status(id);
      return info ? tag(info, m.name) : null;
    } catch (err) {
      if (err instanceof SandboxUnavailable) this.fleet.suspect(m);
      throw err;
    }
  }

  /** Every runner's sandboxes of the tenant, each with its runner; a runner that does not answer is left out (survey names it) */
  async list(filter: { agent?: string } = {}): Promise<SandboxInfo[]> {
    return (await this.survey(filter)).sandboxes;
  }

  /** The tenant's sandboxes on the runners that serve it or hold one of them, and the runners whose list did not come */
  async survey(filter: { agent?: string } = {}): Promise<{ sandboxes: SandboxInfo[]; missing: string[] }> {
    const used = this.d.tenant === undefined ? null : new Set(await this.d.store.runnersUsed().catch(() => [] as string[]));
    const members = [...this.fleet.members.values()].filter((m) => this.serves(m) || used?.has(m.name));
    const parts = await Promise.all(
      members.map(async (m) => {
        const provider = this.via(m);
        if (!provider) return { m, list: null };
        try {
          return { m, list: await within(provider.list(filter), LOOK_MS, () => null) };
        } catch (err) {
          if (err instanceof SandboxUnavailable) this.fleet.suspect(m);
          return { m, list: null };
        }
      }),
    );
    const sandboxes: SandboxInfo[] = [];
    const missing: string[] = [];
    for (const { m, list } of parts) {
      if (!list) missing.push(m.name);
      else for (const info of list) sandboxes.push(tag(info, m.name));
    }
    return { sandboxes, missing };
  }

  /**
   * Placements whose runner is gone (deleted), no longer serves the tenant (an agent's sandbox) or is unreachable for
   * long: their sandboxes cannot be reached, an agent's stays stranded until it is reset
   */
  async stranded(filter: { agent?: string } = {}): Promise<Array<Placement & { why: "deleted" | "unreachable" | "not_allowed" }>> {
    const out: Array<Placement & { why: "deleted" | "unreachable" | "not_allowed" }> = [];
    for (const p of await this.d.store.placementsOf(filter.agent ? { agent: filter.agent } : {})) {
      const m = this.fleet.members.get(p.runner);
      if (!m) out.push({ ...p, why: "deleted" });
      else if (p.scope === "agent" && !this.serves(m)) out.push({ ...p, why: "not_allowed" });
      else if (m.downSince !== null && this.now() - m.downSince >= RUNNER_GONE_MS) out.push({ ...p, why: "unreachable" });
    }
    return out;
  }

  /**
   * Forgets where the sandboxes of ended runs lived on a runner that is gone (deleted): nothing can remove them
   * there, and they would stay among the stranded. The ids it forgot
   */
  async forgetEndedOnGone(ended: (runs: string[]) => Promise<Set<string>>): Promise<string[]> {
    const gone = (await this.d.store.placementsOf({ scope: "run" })).filter((p) => p.run && !this.fleet.members.has(p.runner));
    if (gone.length === 0) return [];
    const done = await ended(gone.map((p) => p.run!));
    const out: string[] = [];
    for (const p of gone) {
      if (!done.has(p.run!) || !(await this.d.store.forget(p.id, p.runner))) continue;
      this.placed.delete(p.id);
      out.push(p.id);
    }
    return out;
  }

  async stop(id: string): Promise<boolean> {
    const stopped = await this.routed(id, (p) => p.stop(id));
    // A start it held under the tenant's max_sandboxes is over: its place is free at once
    if (this.d.maxRunning) await this.d.store.releaseStart(id).catch(() => undefined);
    return stopped;
  }

  async remove(id: string): Promise<boolean> {
    const p = await this.locate(id, true);
    if (!p) return false;
    const m = this.fleet.members.get(p.runner);
    const provider = m ? this.via(m) : null;
    if (!m || !provider) return false;
    let removed: boolean;
    try {
      removed = await provider.remove(id);
    } catch (err) {
      if (err instanceof SandboxUnavailable) this.fleet.suspect(m);
      throw err;
    }
    await this.d.store.forget(id, m.name);
    this.placed.delete(id);
    if (this.d.maxRunning) await this.d.store.releaseStart(id).catch(() => undefined);
    return removed;
  }

  /**
   * Starts a sandbox anew (sandboxes.reset): removed with its files where its runner answers, its placement
   * forgotten in any case, so the next run places it as the strategy says. On a runner that does not answer its
   * files stay until it is removed there. The stored placement counts, not this process's memory of it, and only
   * that one is forgotten: one another process made meanwhile stays with its sandbox
   */
  async reset(id: string): Promise<{ runner: string | null; removed: boolean; reachable: boolean }> {
    this.placed.delete(id);
    const p = await this.locate(id, true);
    if (!p) return { runner: null, removed: false, reachable: true };
    const m = this.fleet.members.get(p.runner);
    const provider = m ? this.via(m) : null;
    let removed = false;
    let reachable = false;
    if (m && provider) {
      try {
        const answer = await within(provider.remove(id), 60_000, () => null);
        if (answer === null) throw new SandboxUnavailable(`Runner ${m.name} antwortete nicht in 60 s`);
        removed = answer;
        reachable = true;
      } catch (err) {
        if (!(err instanceof SandboxUnavailable)) throw err;
        this.fleet.suspect(m);
      }
    }
    // Forgotten where it was: placed anew meanwhile by another process, the new placement stays with its sandbox
    await this.d.store.forget(id, p.runner);
    this.placed.delete(id);
    this.d.log(`[runner] Sandbox ${id} zurückgesetzt (war auf ${p.runner}${removed ? ", entfernt" : reachable ? "" : ", Runner nicht erreichbar"})`);
    return { runner: p.runner, removed, reachable };
  }

  /**
   * One health for the runners that serve the tenant: ready when one is; the network allowlist as firm as the best
   * runner that is switched on offers it; with one runner exactly its own, as before the runners
   */
  async health(): Promise<SandboxHealth> {
    const members = this.mine();
    if (members.length === 0) return { ready: false, docker: "unreachable", image: "missing", detail: say("de", this.reason() ?? said("runner.none")) };
    const only = members.length === 1 ? members[0]! : null;
    if (only?.provider) {
      const health = await only.provider.health();
      this.fleet.note(only, health);
      return this.fleet.withEgress(health);
    }
    await Promise.all(members.map((m) => this.fleet.look(m)));
    const seen = members.filter((m) => m.health);
    const ready = seen.filter((m) => m.health!.ready);
    const on = seen.filter((m) => m.record?.enabled !== false && m.health!.docker === "ok");
    const rank = { enforced: 2, cooperative: 1, off: 0 } as const;
    const best = on.map((m) => this.fleet.egressOf(m.health)).filter((e): e is EgressHealth => Boolean(e)).sort((a, b) => rank[b.state] - rank[a.state])[0];
    const egress = best ?? this.fleet.egressOf(seen.find((m) => m.health!.egress)?.health ?? null);
    const publics = on.map((m) => m.health!.public);
    const implicit = this.fleet.members.get(DEFAULT_RUNNER);
    const main = ready[0] ?? (implicit && this.serves(implicit) ? implicit : undefined) ?? seen[0];
    return {
      ready: ready.length > 0,
      docker: seen.some((m) => m.health!.docker === "ok") ? "ok" : "unreachable",
      image: main?.health?.image ?? "missing",
      ...(ready.length === 0 ? { detail: members.map((m) => `${m.name}: ${m.health?.detail ?? (m.problem ? say("de", m.problem) : "nicht erreichbar")}`).join("; ") } : {}),
      ...(egress ? { egress } : {}),
      // A runner that says nothing of it (an older one) offers it as it always did, but the pool does not claim it
      ...(publics.includes(true) ? { public: true } : publics.length > 0 && publics.every((x) => x === false) ? { public: false } : {}),
    };
  }

  /**
   * Each runner that serves the tenant as the operations show it, or with `all` every runner of the installation, from
   * the last look (`fresh`: looked at again first, at most LOOK_MS)
   */
  async states(fresh = false, all = false): Promise<RunnerState[]> {
    const members = all ? [...this.fleet.members.values()] : this.mine();
    if (fresh) await Promise.all(members.map((m) => this.fleet.look(m)));
    const states = members.map((m) => this.fleet.stateOf(m));
    if (!this.fleet.members.has(DEFAULT_RUNNER) && (all || servesTenant(this.fleet.defaultRecord, this.tenant, true))) states.unshift(this.fleet.implicitAbsent());
    return states;
  }

  /** One runner's state, or null when there is none of that name (for the tenant, or with `all` at all) */
  async state(name: string, fresh = false, all = false): Promise<RunnerState | null> {
    return (await this.states(fresh, all)).find((s) => s.name === name) ?? null;
  }

  /** Whether a runner serves this pool's tenant (a runner of that name that is there) */
  servesByName(name: string): boolean {
    const m = this.fleet.members.get(name);
    return m ? this.serves(m) : servesTenant(name === DEFAULT_RUNNER ? this.fleet.defaultRecord : null, this.tenant, name === DEFAULT_RUNNER);
  }

  /** The runners whose relay may open the egress tunnel (src/egress/tunnel.ts), with their tokens: every runner of the installation */
  tunnelRunners(): Array<{ name: string; token: string }> {
    return this.fleet.tunnelRunners();
  }

  /** Looks at one runner now (runners.test): its health and load as they are */
  test(name: string): Promise<{ state: RunnerState; ms: number } | null> {
    return this.fleet.test(name);
  }

  /** Reads the runners and looks at each every POOL_CHECK_MS: the fleet's own timer, once per process */
  start(): void {
    if (this.ownFleet) this.fleet.start();
  }

  prepare(): void {
    if (this.ownFleet) this.fleet.prepare();
  }

  async close(): Promise<void> {
    this.placed.clear();
    if (this.ownFleet) await this.fleet.close();
  }
}
