// The tenants of one process: the installation (one connection, the
// sandboxes, the egress proxy, the SMTP receiver, the places for runs) and a
// runtime per tenant on its own view of the database. The daemon's host runs
// each active tenant's loops (passes, the pool, webhooks, batches, libraries)
// and looks at the registry every few seconds: a tenant another process made,
// paused, resumed, changed or deleted is followed here too.
//
// A host of one runtime (`singleHost`) serves the tests and every caller that
// built its runtime itself: one tenant, the default one, no admin.

import { rm } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig, type AppConfig } from "../core/config.js";
import { DEFAULT_TENANT, TENANT_RE, tenantOfSecret } from "../core/tenant.js";
import {
  leftByRunner,
  measureTenant,
  removeTenantData,
  TenantDeleting,
  TenantExists,
  TenantRegistry,
  tenantView,
  type LeftSandbox,
  type LeftSandboxesRecord,
  type LeftSandboxesView,
  type TenantDoc,
  type TenantLimits,
  type TenantSettings,
  type TenantView,
} from "../core/tenant-registry.js";
import { installationCores } from "../core/cluster.js";
import { scopedDb } from "../core/tenant-db.js";
import { removeTenantSandboxes, sandboxPrefix } from "../sandbox/tenant.js";
import { say } from "../i18n/said.js";
import { endedRuns, removeEndedRunSandboxes } from "../sandbox/run.js";
import { MailInbound, normalizeAddress, systemResolver, databaseReady, type RawMailDelivery, type RawMailReceipt } from "../triggers/inbound.js";
import { EventBus } from "./bus.js";
import { assembleTenant, openInstallation, type Installation, type Runtime } from "./runtime.js";
import type { SandboxProvider } from "../sandbox/types.js";
import type { Said } from "../i18n/said.js";
import { bearerMatches } from "../server/auth.js";

export type TenantRefusal = "unknown" | "paused" | "deleting";

/** What the admin token reads of a tenant's use: per day, its storage and sandboxes now */
export interface TenantUsage {
  tenant: string;
  days: Array<{ day: string; runs: number; tokens: number; cost_usd: number }>;
  storage_bytes: number | null;
  storage_measured_at: string | null;
  sandboxes_running: number | null;
}

export interface TenantHost {
  readonly config: AppConfig;
  /** The default tenant's runtime: the installation's in everything that belongs to no tenant */
  readonly main: Runtime;
  /** The tenants' registry; null for a host of one runtime */
  readonly registry: TenantRegistry | null;
  /** The runtime of a tenant that serves now (built on first need), or why none does */
  runtime(tenant: string): Promise<Runtime | { refused: TenantRefusal }>;
  /** The same without waiting: only what is built already (the SMTP receiver asks so) */
  serving(tenant: string): Runtime | { refused: TenantRefusal };
  /**
   * The runtime of a tenant that is active or paused (its tokens are checked there, and a paused tenant's get a clear
   * answer), or null for one that is unknown or being deleted
   */
  any(tenant: string): Promise<Runtime | null>;
  /** The tenant whose start token this is ("default" for API_TOKEN), or null */
  startTenant(token: string): Promise<string | null>;
  /** Whether this is the admin token (ERGANDO_ADMIN_TOKEN) */
  isAdmin(header: string | undefined): boolean;
  /** Every runtime built in this process */
  runtimes(): Runtime[];
  /** Called for each runtime built from now on (alive) and each one that ends; awaited before it serves or closes */
  watch(fn: (rt: Runtime, alive: boolean) => void | Promise<void>): void;
  list(): Promise<TenantView[]>;
  /** Sandboxes of deleted tenants still on runners when their ids were freed: to be removed there by hand */
  leftSandboxes(): Promise<Array<{ tenant: string; since: string; freed_at: string; runners: LeftSandboxesView[] }>>;
  get(id: string): Promise<TenantView | null>;
  create(t: { id: string; name: string; limits?: TenantLimits; settings?: TenantSettings }): Promise<{ tenant: TenantView; start_token: string; webhook_token: string }>;
  update(id: string, patch: { name?: string; limits?: TenantLimits; settings?: TenantSettings }): Promise<TenantView | null>;
  pause(id: string, reason?: string): Promise<TenantView | null>;
  resume(id: string): Promise<TenantView | null>;
  renew(id: string, which: { start: boolean; webhook: boolean }): Promise<{ tenant: TenantView; start_token?: string; webhook_token?: string } | null>;
  remove(id: string): Promise<boolean>;
  usage(id: string, days: number): Promise<TenantUsage | null>;
  /** Measures a tenant's storage now (its cap holds by this) */
  measure(id: string): Promise<void>;
  close(): Promise<void>;
}

/** A host of one runtime: the default tenant only, without registry or admin (tests, the local CLI) */
export function singleHost(rt: Runtime): TenantHost {
  const off = async (): Promise<never> => {
    throw new Error("Mandanten gibt es hier nicht");
  };
  const host: TenantHost = {
    config: rt.config,
    main: rt,
    registry: null,
    runtime: async (tenant) => (tenant === DEFAULT_TENANT ? rt : { refused: "unknown" }),
    serving: (tenant) => (tenant === DEFAULT_TENANT ? rt : { refused: "unknown" }),
    any: async (tenant) => (tenant === DEFAULT_TENANT ? rt : null),
    startTenant: async (token) => (bearerMatches(`Bearer ${token}`, rt.config.apiToken) ? DEFAULT_TENANT : null),
    isAdmin: (header) => Boolean(rt.config.adminToken) && bearerMatches(header, rt.config.adminToken),
    runtimes: () => [rt],
    // One runtime, built already: nothing comes or goes
    watch: () => undefined,
    list: off,
    leftSandboxes: off,
    get: off,
    create: off,
    update: off,
    pause: off,
    resume: off,
    renew: off,
    remove: off,
    usage: off,
    measure: off,
    close: () => rt.close(),
  };
  rt.host ??= host;
  return host;
}

/** Whether something is a host (and not a runtime) */
export function isHost(x: Runtime | TenantHost): x is TenantHost {
  return "main" in x && "runtime" in x;
}

/** How often a process looks at the tenants' registry */
const REFRESH_MS = 5_000;
/** At most one look on demand per this long (a token naming an unknown tenant asks for one) */
const LOOK_EVERY_MS = 2_000;
/** How often the storage of each tenant is measured */
const MEASURE_MS = 30 * 60_000;
/** How long a deletion tries sandboxes on runners that cannot be reached before the id is free anyway */
export const DELETION_WAIT_MS = 24 * 60 * 60_000;
/** How often it tries them, one process at a time */
const DELETION_RETRY_MS = 60_000;
/** A process doing the last step of a deletion that has not finished after this long is taken over */
const DELETION_FINAL_STALE_MS = 5 * 60_000;
/** The record of sandboxes left after a deletion, in `installation` */
const LEFT_PREFIX = "left_sandboxes:";

interface Entry {
  live: { doc: TenantDoc };
  rt: Runtime | null;
  building: Promise<Runtime> | null;
  /** Whether its loops run in this process */
  looping: boolean;
  /** Its runtime's log (its live stream), once built */
  log?: (line: string) => void;
}

export interface HostOptions {
  /** The daemon: each active tenant's loops run here, the SMTP receiver listens, sandboxes are swept */
  daemon?: boolean;
  /** Tests: a provider of sandboxes of their own (or none) instead of the one the configuration names */
  sandboxes?: { provider: SandboxProvider | null; reason: Said | null };
  /** Tests: no timer that looks at the registry */
  noRefresh?: boolean;
  /** Tests: how long a deletion waits for sandboxes on runners that cannot be reached, and how often it tries them */
  deletion?: { waitMs?: number; retryMs?: number };
}

export class Host implements TenantHost {
  private readonly entries = new Map<string, Entry>();
  private readonly watchers: Array<(rt: Runtime, alive: boolean) => void | Promise<void>> = [];
  private timer: NodeJS.Timeout | null = null;
  private measureTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private lastLook = 0;
  private looking: Promise<void> | null = null;
  private closed = false;
  /** Whether the daemon's loops run (begin()): before, runtimes are built but run nothing */
  private begun = false;
  /** Tenants whose removal runs in this process now */
  private readonly removing = new Map<string, Promise<void>>();

  private constructor(
    private readonly inst: Installation,
    readonly main: Runtime,
    private readonly opts: HostOptions,
    private readonly log: (line: string) => void,
  ) {}

  get config(): AppConfig {
    return this.inst.config;
  }

  get registry(): TenantRegistry {
    return this.inst.tenants;
  }

  /** Opens the installation and builds every tenant's runtime (the daemon's loops start with begin()) */
  static async open(config: AppConfig = loadConfig(), baseLog: (line: string) => void = (l) => console.log(l), opts: HostOptions = {}): Promise<Host> {
    const mainBus = new EventBus();
    const logFor = (bus: EventBus, tenant: string) => (line: string): void => {
      baseLog(tenant === DEFAULT_TENANT ? line : `[${tenant}] ${line}`);
      bus.emit("log", { line });
    };
    // Lines of the installation that name no tenant go to the process's log alone, no tenant's live stream
    const inst = await openInstallation(config, logFor(mainBus, DEFAULT_TENANT), { ...(opts.sandboxes ? { sandboxes: opts.sandboxes } : {}), processLog: baseLog });
    let host: Host | null = null;
    try {
      // The receiver of every tenant: an address reaches the tenant its domain names
      if (opts.daemon && config.inbound.smtpPort > 0) {
        inst.receiver = new MailInbound({
          // Never used: the receiver hands every mail to its tenants
          inbox: null as never,
          resolver: systemResolver(),
          ready: databaseReady(inst.db),
          targets: (address) => host?.inboundTargets(address) ?? [],
          route: (delivery) => host!.routeMail(delivery),
          smtp: {
            port: config.inbound.smtpPort,
            host: config.inbound.smtpHost,
            hostname: config.inbound.hostname,
            tlsKey: config.inbound.tlsKey,
            tlsCert: config.inbound.tlsCert,
            maxBytes: config.inbound.maxBytes,
          },
          // A line about a mail goes to the tenants it was for, any other only to the process's log
          log: baseLog,
          logFor: (targets, line) => (host ? host.logDelivery(targets, line) : baseLog(line(targets))),
        });
      }
      const defaultDoc = await inst.tenants.get(DEFAULT_TENANT);
      if (!defaultDoc) throw new Error("Der Mandant „default“ fehlt");
      const mainLive = { doc: defaultDoc };
      const main = await assembleTenant(inst, mainLive, mainBus, logFor(mainBus, DEFAULT_TENANT));
      host = new Host(inst, main, opts, baseLog);
      main.host = host;
      host.entries.set(DEFAULT_TENANT, { live: mainLive, rt: main, building: null, looping: false, log: logFor(mainBus, DEFAULT_TENANT) });
      host.makeBus = (tenant) => {
        const bus = new EventBus();
        return { bus, log: logFor(bus, tenant) };
      };
      await host.look();
      if (!opts.noRefresh) {
        host.timer = setInterval(() => void host!.look().catch((err: unknown) => baseLog(`[mandanten] Register nicht gelesen: ${err instanceof Error ? err.message : String(err)}`)), REFRESH_MS);
        host.timer.unref();
      }
      if (opts.daemon) {
        host.measureTimer = setInterval(() => void host!.measureAll(), MEASURE_MS);
        host.measureTimer.unref();
        void host.measureAll();
        // Sandboxes of runs that ended without taking theirs along (a worker that died): every ten minutes, per tenant,
        // on every runner there is by then (also one added while none was there)
        host.sweepTimer = setInterval(() => void host!.sweepSandboxes(), 10 * 60_000);
        host.sweepTimer.unref();
      }
      return host;
    } catch (err) {
      if (host) await host.close();
      else await inst.close();
      throw err;
    }
  }

  private makeBus: (tenant: string) => { bus: EventBus; log: (line: string) => void } = () => {
    throw new Error("not ready");
  };

  // ---------- The tenants' runtimes ----------

  /** Reads the registry and follows it: new tenants built, paused ones stopped, deleted ones removed */
  private look(): Promise<void> {
    if (this.looping()) return this.looking!;
    this.lastLook = Date.now();
    this.looking = (async () => {
      const docs = await this.inst.tenants.list();
      const seen = new Set<string>();
      for (const doc of docs) {
        seen.add(doc._id);
        await this.follow(doc).catch((err: unknown) => this.log(`[mandanten] ${doc._id}: ${err instanceof Error ? err.message : String(err)}`));
      }
      // Gone from the registry (deleted while this process did not look): its runtime ends here too, writing nothing more
      for (const id of [...this.entries.keys()]) if (!seen.has(id) && id !== DEFAULT_TENANT) await this.drop(id, "gelöscht");
    })().finally(() => {
      this.looking = null;
    });
    return this.looking;
  }

  private looping(): boolean {
    return this.looking !== null;
  }

  /** One tenant as the registry has it now */
  private async follow(doc: TenantDoc): Promise<void> {
    if (doc.state === "deleting") {
      // Every process lets go of it (its runtime ends, its data goes once more); the last step frees the id
      await this.finishRemoval(doc._id);
      return;
    }
    let entry = this.entries.get(doc._id);
    // Another tenant of the same id (the old one deleted while this process did not look): the old runtime ends
    if (entry && doc._id !== DEFAULT_TENANT && entry.live.doc.created_at !== doc.created_at) {
      await this.drop(doc._id, "gelöscht");
      entry = undefined;
    }
    const before = entry?.live.doc;
    if (!entry) {
      entry = { live: { doc }, rt: null, building: null, looping: false };
      this.entries.set(doc._id, entry);
    } else entry.live.doc = doc;
    // Settings shape the runtime (its mail, its model): a change builds it anew
    if (entry.rt && before && JSON.stringify(before.settings ?? {}) !== JSON.stringify(doc.settings ?? {}) && doc._id !== DEFAULT_TENANT) {
      await this.rebuild(doc._id);
    }
    if (this.opts.daemon) {
      const rt = entry.rt ?? (await this.build(doc._id));
      if (!this.begun) return;
      if (doc.state === "active") this.startLoops(doc._id, rt);
      else await this.stopLoops(doc._id);
    }
  }

  /**
   * The daemon's loops from now on: every active tenant's passes, pool, webhooks, batches and libraries, and each
   * tenant made, resumed or changed later. Called once the server listens and the egress proxy is up.
   */
  begin(): void {
    if (!this.opts.daemon || this.begun) return;
    this.begun = true;
    for (const [id, entry] of this.entries) if (entry.rt && entry.live.doc.state === "active") this.startLoops(id, entry.rt);
  }

  /** Tells every watcher (the server's feeds) that a runtime serves now, or no more */
  private async tell(rt: Runtime, alive: boolean): Promise<void> {
    await Promise.all(this.watchers.map(async (w) => w(rt, alive)));
  }

  private build(id: string): Promise<Runtime> {
    const entry = this.entries.get(id);
    if (!entry) return Promise.reject(new Error(`Mandant ${id} unbekannt`));
    if (entry.rt) return Promise.resolve(entry.rt);
    entry.building ??= (async () => {
      const { bus, log } = this.makeBus(id);
      const rt = await assembleTenant(this.inst, entry.live, bus, log);
      rt.host = this;
      entry.log = log;
      // Its feed of changes listens before it serves anyone (the server's watcher), so a stream misses nothing
      try {
        await this.tell(rt, true);
      } catch (err) {
        await this.tell(rt, false).catch(() => undefined);
        await rt.close();
        throw err;
      }
      entry.rt = rt;
      return rt;
    })().finally(() => {
      entry.building = null;
    });
    return entry.building;
  }

  private async rebuild(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry?.rt) return;
    const looping = entry.looping;
    await this.stopLoops(id);
    const old = entry.rt;
    entry.rt = null;
    await this.tell(old, false);
    await old.close();
    const rt = await this.build(id);
    if (looping && entry.live.doc.state === "active") this.startLoops(id, rt);
  }

  /**
   * A tenant's runtime ends in this process (paused ones keep theirs; deleted ones do not). `seal` closes its view of
   * the database first: a tenant being deleted, whose requests and runs under way write nothing more.
   */
  private async drop(id: string, seal?: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    if (entry.building) await entry.building.catch(() => undefined);
    if (entry.rt) {
      const ending = entry.rt;
      if (seal) ending.tenant?.seal(seal);
      try {
        if (entry.looping) await stopTenantLoops(ending);
        await this.tell(ending, false);
        await ending.close();
      } catch (err) {
        // A sealed view fails what is still under way: the runtime ends all the same
        if (!seal) throw err;
        this.log(`[mandanten] ${id}: Laufzeit beendet mit Fehler: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private startLoops(id: string, rt: Runtime): void {
    const entry = this.entries.get(id);
    if (!entry || entry.looping || this.closed) return;
    entry.looping = true;
    void startTenantLoops(rt, id === DEFAULT_TENANT ? this.log : (line) => this.log(`[${id}] ${line}`)).catch((err: unknown) =>
      this.log(`[mandanten] ${id}: Start nicht gelungen: ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  private async stopLoops(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry?.looping || !entry.rt) return;
    entry.looping = false;
    await stopTenantLoops(entry.rt);
  }

  async runtime(tenant: string): Promise<Runtime | { refused: TenantRefusal }> {
    if (tenant !== DEFAULT_TENANT && !TENANT_RE.test(tenant)) return { refused: "unknown" };
    let entry = this.entries.get(tenant);
    // A tenant another process made a moment ago: one look, not more than every two seconds
    if (!entry && Date.now() - this.lastLook > LOOK_EVERY_MS) {
      await this.look();
      entry = this.entries.get(tenant);
    }
    if (!entry) return { refused: "unknown" };
    if (entry.live.doc.state !== "active") return { refused: entry.live.doc.state === "paused" ? "paused" : "deleting" };
    return entry.rt ?? this.build(tenant);
  }

  serving(tenant: string): Runtime | { refused: TenantRefusal } {
    const entry = this.entries.get(tenant);
    if (!entry) return { refused: "unknown" };
    if (entry.live.doc.state !== "active") return { refused: entry.live.doc.state === "paused" ? "paused" : "deleting" };
    return entry.rt ?? { refused: "unknown" };
  }

  async any(tenant: string): Promise<Runtime | null> {
    if (tenant !== DEFAULT_TENANT && !TENANT_RE.test(tenant)) return null;
    let entry = this.entries.get(tenant);
    if (!entry && Date.now() - this.lastLook > LOOK_EVERY_MS) {
      await this.look();
      entry = this.entries.get(tenant);
    }
    if (!entry || entry.live.doc.state === "deleting") return null;
    return entry.rt ?? this.build(tenant);
  }

  async startTenant(token: string): Promise<string | null> {
    if (bearerMatches(`Bearer ${token}`, this.config.apiToken)) return DEFAULT_TENANT;
    const named = tenantOfSecret(token, "erg_");
    if (!named || named.tenant === DEFAULT_TENANT) return null;
    let entry = this.entries.get(named.tenant);
    if (!entry && Date.now() - this.lastLook > LOOK_EVERY_MS) {
      await this.look();
      entry = this.entries.get(named.tenant);
    }
    return entry && TenantRegistry.startMatches(entry.live.doc, token) ? named.tenant : null;
  }

  isAdmin(header: string | undefined): boolean {
    return Boolean(this.config.adminToken) && bearerMatches(header, this.config.adminToken);
  }

  runtimes(): Runtime[] {
    return [...this.entries.values()].flatMap((e) => (e.rt ? [e.rt] : []));
  }

  watch(fn: (rt: Runtime, alive: boolean) => void | Promise<void>): void {
    this.watchers.push(fn);
  }

  // ---------- Mail that comes in over SMTP ----------

  /** The tenant an address belongs to: the one its domain names below ERGANDO_INBOUND_DOMAIN, else the default one */
  private tenantOfAddress(address: string): string {
    const normal = normalizeAddress(address);
    const base = this.config.inbound.domain.toLowerCase();
    if (!normal || !base) return DEFAULT_TENANT;
    const domain = normal.slice(normal.lastIndexOf("@") + 1);
    if (!domain.endsWith(`.${base}`)) return DEFAULT_TENANT;
    const sub = domain.slice(0, -(base.length + 1));
    return TENANT_RE.test(sub) && this.entries.has(sub) ? sub : DEFAULT_TENANT;
  }

  /**
   * The sources an address reaches, as `<tenant>:<source>` for a tenant other than the default one. A tenant that
   * is paused or whose storage is full makes the sender try again later (451), never lose the mail (550).
   */
  inboundTargets(address: string): string[] {
    const tenant = this.tenantOfAddress(address);
    const rt = this.serving(tenant);
    if ("refused" in rt) {
      if (rt.refused === "paused") throw new Error(`Mandant ${tenant} pausiert`);
      return [];
    }
    if (rt.tenant?.storageFull()) throw new Error(`Speicher des Mandanten ${tenant} voll`);
    return rt.triggers.inboundTargets(address).map((name) => (tenant === DEFAULT_TENANT ? name : `${tenant}:${name}`));
  }

  /**
   * A line of the receiver about a mail: each tenant it was for reads it in its own live stream with its own
   * sources only; a tenant without a runtime here, in the process's log
   */
  logDelivery(targets: readonly string[], line: (targets: readonly string[]) => string): void {
    const byTenant = new Map<string, string[]>();
    for (const target of targets) {
      const colon = target.indexOf(":");
      const tenant = colon < 0 ? DEFAULT_TENANT : target.slice(0, colon);
      byTenant.set(tenant, [...(byTenant.get(tenant) ?? []), colon < 0 ? target : target.slice(colon + 1)]);
    }
    for (const [tenant, sources] of byTenant) {
      const log = this.entries.get(tenant)?.log;
      if (log) log(line(sources));
      else this.log(tenant === DEFAULT_TENANT ? line(sources) : `[${tenant}] ${line(sources)}`);
    }
  }

  /** A mail the receiver took: into the inbox of each tenant it reached, for that tenant's sources */
  async routeMail(delivery: RawMailDelivery): Promise<RawMailReceipt> {
    const byTenant = new Map<string, Array<{ source: string; recipients: readonly string[] }>>();
    for (const target of delivery.targets) {
      const colon = target.source.indexOf(":");
      const tenant = colon < 0 ? DEFAULT_TENANT : target.source.slice(0, colon);
      const source = colon < 0 ? target.source : target.source.slice(colon + 1);
      byTenant.set(tenant, [...(byTenant.get(tenant) ?? []), { source, recipients: target.recipients }]);
    }
    const receipts: RawMailReceipt[] = [];
    for (const [tenant, targets] of byTenant) {
      const rt = this.serving(tenant);
      if ("refused" in rt || !rt.inbound) throw new Error(`Mandant ${tenant} nimmt gerade nichts an`);
      const got = await rt.inbound.deliver({ ...delivery, targets });
      receipts.push({ ...got, items: got.items.map((i) => ({ ...i, source: tenant === DEFAULT_TENANT ? i.source : `${tenant}:${i.source}` })) });
    }
    const [first] = receipts;
    if (!first) throw new Error("Keine Quelle mehr für diese Mail");
    return { ...first, items: receipts.flatMap((r) => r.items) };
  }

  // ---------- The admin's operations ----------

  async list(): Promise<TenantView[]> {
    return (await this.inst.tenants.list()).map(tenantView);
  }

  private get leftRecords() {
    return this.inst.db.collection<LeftSandboxesRecord & { _id: string }>("installation");
  }

  async leftSandboxes(): Promise<Array<{ tenant: string; since: string; freed_at: string; runners: LeftSandboxesView[] }>> {
    const rows = await this.leftRecords.find({ _id: { $regex: `^${LEFT_PREFIX}` } }).sort({ freed_at: 1 }).toArray();
    return rows.map((r) => ({ tenant: r.tenant, since: r.since, freed_at: r.freed_at, runners: leftByRunner(r.left) }));
  }

  /** The sandboxes an earlier tenant of this id left on runners, by runner */
  private async leftOf(id: string): Promise<LeftSandboxesView[]> {
    const row = await this.leftRecords.findOne({ _id: `${LEFT_PREFIX}${id}` });
    return row ? leftByRunner(row.left) : [];
  }

  async get(id: string): Promise<TenantView | null> {
    const doc = await this.inst.tenants.get(id);
    if (!doc) return null;
    const left = await this.leftOf(id);
    return { ...tenantView(doc), ...(left.length > 0 ? { left_sandboxes: left } : {}) };
  }

  async create(t: { id: string; name: string; limits?: TenantLimits; settings?: TenantSettings }): Promise<{ tenant: TenantView; start_token: string; webhook_token: string }> {
    const there = await this.inst.tenants.get(t.id);
    // The id of a tenant being deleted is free once that is done
    if (there?.state === "deleting") throw new TenantDeleting(t.id, there.deleting?.until ?? there.updated_at);
    if (there) throw new TenantExists(t.id);
    // What a request of a deleted tenant of this id wrote late into its folder goes before the new tenant has one
    await rm(join(this.config.dataDir, "tenants", t.id), { recursive: true, force: true });
    const made = await this.inst.tenants.create(t);
    await this.follow(made.doc);
    const left = await this.leftOf(t.id);
    return { tenant: { ...tenantView(made.doc), ...(left.length > 0 ? { left_sandboxes: left } : {}) }, start_token: made.start_token, webhook_token: made.webhook_token };
  }

  async update(id: string, patch: { name?: string; limits?: TenantLimits; settings?: TenantSettings }): Promise<TenantView | null> {
    const doc = await this.inst.tenants.update(id, patch);
    if (!doc) return null;
    await this.follow(doc);
    return tenantView(doc);
  }

  async pause(id: string, reason?: string): Promise<TenantView | null> {
    const doc = await this.inst.tenants.pause(id, reason);
    if (!doc) return null;
    // Nothing new starts from now on; the runs under way end their step in the background
    const entry = this.entries.get(id);
    if (entry) entry.live.doc = doc;
    void this.follow(doc).catch(() => undefined);
    return tenantView(doc);
  }

  async resume(id: string): Promise<TenantView | null> {
    const doc = await this.inst.tenants.resume(id);
    if (!doc) return null;
    await this.follow(doc);
    return tenantView(doc);
  }

  async renew(id: string, which: { start: boolean; webhook: boolean }): Promise<{ tenant: TenantView; start_token?: string; webhook_token?: string } | null> {
    const renewed = await this.inst.tenants.renew(id, which);
    if (!renewed) return null;
    const entry = this.entries.get(id);
    if (entry) entry.live.doc = renewed.doc;
    return { tenant: tenantView(renewed.doc), ...(renewed.start_token ? { start_token: renewed.start_token } : {}), ...(renewed.webhook_token ? { webhook_token: renewed.webhook_token } : {}) };
  }

  /**
   * Deletes a tenant with everything it has: it is marked, from then on nothing of it serves, and every
   * core process lets go of it (its runtime ends, its documents, folder and sandboxes go). Its document stays as the
   * tombstone that holds the id until all of them did and its sandboxes are removed; then the id is free. In one
   * process that is done before this returns.
   */
  async remove(id: string): Promise<boolean> {
    if (id === DEFAULT_TENANT) return false;
    const doc = await this.inst.tenants.markDeleting(id, this.opts.deletion?.waitMs ?? DELETION_WAIT_MS);
    if (!doc) return false;
    // Nothing of it serves here from now on, also before its runtime ended
    const entry = this.entries.get(id);
    if (entry) entry.live.doc = doc;
    await this.finishRemoval(id);
    return true;
  }

  private finishRemoval(id: string): Promise<void> {
    // Once per process at a time, however many looks see the tenant in deletion meanwhile
    const running = this.removing.get(id);
    if (running) return running;
    const done = this.removeStep(id)
      .catch((err: unknown) => this.log(`[mandanten] ${id}: Löschen geht weiter: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => this.removing.delete(id));
    this.removing.set(id, done);
    return done;
  }

  /** This process's part of a deletion, the sandboxes left tried again, and the last step once that may come */
  private async removeStep(id: string): Promise<void> {
    let doc = await this.inst.tenants.deletion(id, this.opts.deletion?.waitMs ?? DELETION_WAIT_MS);
    if (!doc?.deleting) {
      await this.drop(id, "gelöscht");
      return;
    }
    if (!doc.deleting.cores.includes(this.inst.owner)) {
      await this.letGo(id);
      doc = await this.inst.tenants.get(id);
      if (doc?.state !== "deleting" || !doc.deleting) return;
    }
    if ((doc.deleting.left?.length ?? 0) > 0) {
      const claimed = await this.inst.tenants.claimRetry(id, this.opts.deletion?.retryMs ?? DELETION_RETRY_MS);
      if (claimed?.deleting?.left) {
        await this.inst.tenants.resolveLeft(id, await this.tryLeft(id, claimed.deleting.left));
        doc = await this.inst.tenants.get(id);
        if (doc?.state !== "deleting" || !doc.deleting) return;
      }
    }
    await this.finalize(doc);
  }

  /**
   * This process lets go of a tenant being deleted: its view closed and its runtime ended, its sandboxes removed on
   * every runner this process reaches, its documents and folder removed; then it marks itself on the tombstone
   */
  private async letGo(id: string): Promise<void> {
    await this.drop(id, "gelöscht");
    // Where its sandboxes are, before the placements go with its documents
    const placed = await scopedDb(this.inst.db, id)
      .collection<{ _id: string; runner: string }>("sandbox_placements")
      .find({}, { projection: { runner: 1 } })
      .toArray();
    const left = await this.removeSandboxes(
      id,
      placed.map((p) => ({ runner: p.runner, sandbox: `${sandboxPrefix(id)}${p._id}` })),
    );
    const removed = await removeTenantData(this.inst.db, id);
    await rm(join(this.config.dataDir, "tenants", id), { recursive: true, force: true });
    await this.inst.tenants.letGo(id, this.inst.owner, left);
    this.log(`[mandanten] ${id}: in diesem Prozess beendet, ${removed} Dokument(e) entfernt${left.length > 0 ? `, ${left.length} Sandbox(en) auf Runnern noch nicht` : ""}`);
  }

  /** Removes a tenant's sandboxes on every runner this process reaches; what is placed on one it cannot reach is left */
  private async removeSandboxes(id: string, placed: Array<{ runner: string; sandbox: string }>): Promise<LeftSandbox[]> {
    const left: LeftSandbox[] = [];
    const members = [...this.inst.fleet.members.values()];
    for (const m of members) {
      try {
        if (!m.provider) throw new Error(m.problem ? say("de", m.problem) : "kein Zugang");
        await removeTenantSandboxes(m.provider, id);
      } catch (err) {
        const why = (err instanceof Error ? err.message : String(err)).slice(0, 300);
        this.log(`[mandanten] ${id}: Sandboxen auf Runner ${m.name} nicht entfernt: ${why}`);
        for (const p of placed) if (p.runner === m.name) left.push({ runner: m.name, sandbox: p.sandbox, error: why });
      }
    }
    // Placed on a runner of the installation this process does not know yet: whoever knows it tries again
    const known = new Set(members.map((m) => m.name));
    const unknown = placed.filter((p) => !known.has(p.runner));
    if (unknown.length > 0) {
      const records = new Set((await this.inst.db.collection("runners").distinct("_id")).map(String));
      for (const p of unknown) if (records.has(p.runner)) left.push({ runner: p.runner, sandbox: p.sandbox, error: "Runner in diesem Prozess noch nicht bekannt" });
    }
    return left;
  }

  /**
   * The runners that held sandboxes left, tried again: on one reached now every sandbox of the tenant goes (also one
   * whose placement went missing; the tombstone holds the id, so none of them is a new tenant's). Returns those done,
   * also those on a runner deleted meanwhile.
   */
  private async tryLeft(id: string, left: readonly LeftSandbox[]): Promise<LeftSandbox[]> {
    const done: LeftSandbox[] = [];
    const records = new Set((await this.inst.db.collection("runners").distinct("_id")).map(String));
    for (const runner of new Set(left.map((l) => l.runner))) {
      const items = left.filter((l) => l.runner === runner);
      const m = this.inst.fleet.members.get(runner);
      if (!m && !records.has(runner)) {
        this.log(`[mandanten] ${id}: Runner ${runner} gibt es nicht mehr; ${items.length} Sandbox(en) dort nicht mehr verfolgt`);
        done.push(...items);
        continue;
      }
      if (!m?.provider) continue;
      try {
        await removeTenantSandboxes(m.provider, id);
        done.push(...items);
        this.log(`[mandanten] ${id}: Sandboxen auf Runner ${runner} jetzt entfernt`);
      } catch {
        // Still not reached: another time
      }
    }
    return done;
  }

  /**
   * The last step, by one process, once every core process alive let go of the tenant and its sandboxes are removed
   * (or the time for them is over): what was written late goes once more, the runners forget it, the id is free
   */
  private async finalize(doc: TenantDoc): Promise<void> {
    const d = doc.deleting!;
    const alive = await installationCores(this.inst.db, this.inst.owner);
    if (alive.some((core) => !d.cores.includes(core))) return;
    if ((d.left?.length ?? 0) > 0 && Date.parse(d.until) > Date.now()) return;
    const id = doc._id;
    const claimed = await this.inst.tenants.claimFinal(id, this.inst.owner, DELETION_FINAL_STALE_MS);
    if (!claimed?.deleting) return;
    const late = await removeTenantData(this.inst.db, id);
    await rm(join(this.config.dataDir, "tenants", id), { recursive: true, force: true });
    await this.releaseRunners(id);
    const left = claimed.deleting.left ?? [];
    if (left.length > 0) {
      const record: LeftSandboxesRecord = { tenant: id, since: claimed.deleting.since, freed_at: new Date().toISOString(), left };
      await this.leftRecords.replaceOne({ _id: `${LEFT_PREFIX}${id}` }, record, { upsert: true });
      for (const row of leftByRunner(left)) {
        this.log(`[mandanten] ${id}: auf Runner ${row.runner} bleiben Sandboxen des gelöschten Mandanten, von Hand zu entfernen: ${row.sandboxes.join(", ")} (${row.error})`);
      }
    }
    if (await this.inst.tenants.remove(id, this.inst.owner)) {
      this.log(`[mandanten] Mandant ${id} gelöscht; die ID ist wieder frei${late > 0 ? ` (${late} spät geschriebene(s) Dokument(e) entfernt)` : ""}`);
    }
  }

  /**
   * The runners that named the tenant forget it ($pull; a runner for every tenant stays as it is): a new tenant of the
   * same id is served by none of them unless the admin says so. One kept to this tenant alone is switched off as well:
   * it stood for the deleted tenant (on its host, perhaps), and with its list empty it would pass to another tenant,
   * which only the admin decides (runners.update)
   */
  private async releaseRunners(id: string): Promise<void> {
    const runners = this.inst.db.collection<{ _id: string; tenants?: string[]; enabled?: boolean }>("runners");
    const stamp = { updated_at: new Date().toISOString(), updated_by: "Admin-Token" };
    const alone = await runners.find({ tenants: [id] }, { projection: { _id: 1 } }).toArray();
    if (alone.length > 0) {
      await runners.updateMany({ tenants: [id] }, { $set: { tenants: [], enabled: false, ...stamp }, $inc: { rev: 1 } } as never);
      this.log(`[mandanten] ${id}: Runner ${alone.map((r) => r._id).join(", ")} diente(n) nur diesem Mandanten und ist/sind jetzt ausgeschaltet`);
    }
    const pulled = await runners.updateMany({ tenants: id }, { $pull: { tenants: id }, $set: stamp, $inc: { rev: 1 } } as never);
    // This process's fleet at once; the others' read the records again within POOL_CHECK_MS
    if (alone.length > 0 || pulled.modifiedCount > 0) await this.inst.fleet.refresh().catch(() => undefined);
  }

  async usage(id: string, days: number): Promise<TenantUsage | null> {
    const doc = await this.inst.tenants.get(id);
    if (!doc) return null;
    const since = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
    const rows = await this.inst.db
      .collection("runs")
      .aggregate<{ _id: string; runs: number; tokens: number; cost_usd: number }>([
        { $match: { tenant: id, started_at: { $gte: since } } },
        {
          $group: {
            _id: { $substrBytes: ["$started_at", 0, 10] },
            runs: { $sum: 1 },
            tokens: { $sum: { $add: [{ $ifNull: ["$tokens_in", 0] }, { $ifNull: ["$tokens_out", 0] }] } },
            cost_usd: { $sum: { $ifNull: ["$cost_usd", 0] } },
          },
        },
        { $sort: { _id: 1 } },
      ])
      .toArray();
    // Its sandboxes running now on every runner of the installation
    let sandboxes: number | null = null;
    const providers = this.inst.fleet.providers();
    if (providers.length > 0) {
      const prefix = id === DEFAULT_TENANT ? "" : `${id}.`;
      const lists = await Promise.all(providers.map((p) => p.list().catch(() => [])));
      sandboxes = lists.flat().filter((s) => s.state === "running" && (prefix ? s.id.startsWith(prefix) : !s.id.includes("."))).length;
    }
    return {
      tenant: id,
      days: rows.map((r) => ({ day: r._id, runs: r.runs, tokens: r.tokens, cost_usd: Math.round(r.cost_usd * 1e6) / 1e6 })),
      storage_bytes: doc.storage?.bytes ?? null,
      storage_measured_at: doc.storage?.measured_at ?? null,
      sandboxes_running: sandboxes,
    };
  }

  /** Measures every tenant's storage (its cap holds by this) */
  async measureAll(): Promise<void> {
    for (const doc of await this.inst.tenants.list().catch(() => [])) {
      if (doc.state === "deleting") continue;
      try {
        const bytes = await measureTenant(this.inst.db, doc._id);
        await this.inst.tenants.setStorage(doc._id, bytes);
        const entry = this.entries.get(doc._id);
        if (entry) entry.live.doc = { ...entry.live.doc, storage: { bytes, measured_at: new Date().toISOString() } };
      } catch (err) {
        this.log(`[mandanten] ${doc._id}: Speicher nicht gemessen: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private async sweepSandboxes(): Promise<void> {
    for (const rt of this.runtimes()) {
      const tag = rt.tenant && rt.tenant.id !== DEFAULT_TENANT ? `[${rt.tenant.id}] ` : "";
      if (rt.sandboxes) {
        const ids = await removeEndedRunSandboxes(rt.sandboxes, rt.store).catch(() => []);
        if (ids.length > 0) this.log(`${tag}${ids.length} Sandbox(en) beendeter Läufe entfernt`);
      }
      // Of a runner deleted meanwhile only the placements are left: forgotten once their runs ended
      const forgotten = (await rt.runners?.forgetEndedOnGone((runs) => endedRuns(rt.store, runs)).catch(() => [])) ?? [];
      if (forgotten.length > 0) this.log(`${tag}${forgotten.length} Platzierung(en) beendeter Läufe auf gelöschten Runnern vergessen`);
    }
  }

  /** Measures one tenant now (tests, tenants.usage with measure) */
  async measure(id: string): Promise<void> {
    const bytes = await measureTenant(this.inst.db, id);
    await this.inst.tenants.setStorage(id, bytes);
    const entry = this.entries.get(id);
    if (entry) entry.live.doc = { ...entry.live.doc, storage: { bytes, measured_at: new Date().toISOString() } };
  }

  /** The installation (main.ts: the SMTP receiver, the egress listener, the sandboxes) */
  get installation(): Installation {
    return this.inst;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const t of [this.timer, this.measureTimer, this.sweepTimer]) if (t) clearInterval(t);
    if (this.looking) await this.looking.catch(() => undefined);
    // The other tenants first, the default one last: its runtime made the egress proxy
    const ids = [...this.entries.keys()].sort((a, b) => (a === DEFAULT_TENANT ? 1 : b === DEFAULT_TENANT ? -1 : 0));
    for (const id of ids) await this.drop(id);
    await this.inst.close();
  }
}

/**
 * A tenant's loops in the daemon: the runs a worker had when the last process ended resumed, the passes and the
 * pool, outgoing webhooks, batches, libraries, the memory's compaction and redactions cut short
 */
export async function startTenantLoops(rt: Runtime, log: (line: string) => void): Promise<void> {
  // Among the core processes that serve the tenant on this database: the runs and mails of the others are theirs; the
  // first beat marks a mail a process that died was sending as unknown (never sent again)
  await rt.cluster?.start();
  const alive = rt.cluster ? await rt.cluster.aliveIds() : [rt.owner];
  if (alive.length > 1 && (!rt.tenant || rt.tenant.id === DEFAULT_TENANT)) log(`${alive.length - 1} weitere(r) Core-Prozess(e) an derselben Datenbank`);
  const orphans = await rt.store.orphanedRuns(alive);
  if (orphans.length > 0) {
    rt.scheduler.adopt(orphans);
    log(`${orphans.length} abgebrochene(r) Lauf/Läufe werden fortgesetzt`);
  }
  if (!rt.cluster) {
    const stranded = await rt.store.strandOutbox(rt.owner);
    if (stranded > 0) log(`${stranded} Mail(s) gingen gerade, als der Prozess endete: unklar, nicht noch einmal gesendet`);
  }
  rt.scheduler.start();
  rt.webhooks?.start();
  rt.batches?.start();
  rt.libraries?.start();
  rt.memory?.startCompaction(log);
  rt.redactions?.start();
}

/** A paused tenant runs nothing: no pass, no new run, no webhook delivery, batch or sync; the runs under way end */
export async function stopTenantLoops(rt: Runtime): Promise<void> {
  await rt.scheduler.stop();
  await rt.webhooks?.stop();
  await rt.batches?.stop();
  await rt.libraries?.stop();
}
