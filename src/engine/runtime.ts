// Runtime assembly: wires up config, store, mail adapter, tool registry
// and runner. Shared by main.ts (daemon) and the CLI.
//
// createRuntime() is an asynchronous factory: it opens the store and
// explicitly prepares it (init), but does not modify any data. Cleanup
// at startup (orphaned runs) is the daemon's job, not part of opening — the
// local CLI uses the same factory while the daemon is running.

import { MongoClient, MongoServerError, type Db } from "mongodb";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig, type AppConfig } from "../core/config.js";
import type { StateStore } from "../core/store.js";
import { MongoStateStore, redactMongoUri } from "../core/store-mongo.js";
import { InboxStore } from "../core/inbox.js";
import type { MailAdapter } from "../core/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerMailTools } from "../tools/mail.js";
import { registerStorageTools } from "../tools/storage.js";
import { registerNotifyTools } from "../tools/notify.js";
import { registerWaitTools } from "../tools/wait.js";
import { registerHumanTools } from "../tools/human.js";
import { registerScheduleTools } from "../tools/schedule.js";
import { approvalMail, createEscalationNotifier } from "../tools/notify-mail.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { ImapMailAdapter } from "../tools/mail-imap.js";
import { buildTriggerRegistry } from "../triggers/index.js";
import type { TriggerRegistry } from "../triggers/index.js";
import { Runner, type DelegateTarget, type RunnerDeps, type Rights } from "./runner.js";
import { MemoryRedactions } from "../core/memory-redactions.js";
import { agentPolicy, effectiveTrigger, type EffectivePolicy } from "../registry/index.js";
import { skillTexts } from "./jobs.js";
import { registerAgentTools } from "../tools/agent.js";
import { ModelRouter } from "../model/router.js";
import { TokenStore } from "../core/tokens.js";
import { GroupStore } from "../core/groups.js";
import { OAuthStore } from "../core/oauth-store.js";
import type { ClientDocumentGet } from "../server/oauth-cimd.js";
import { NoMailboxAdapter } from "../tools/mail-none.js";
import { EventBus } from "./bus.js";
import { MongoRegistry } from "../registry/store-mongo.js";
import type { Registry } from "../registry/store.js";
import { Scheduler } from "./scheduler.js";
import { Dispatcher } from "./dispatcher.js";
import { WebhookSender } from "./webhooks.js";
import { BatchService } from "./batches.js";
import { isAnthropicDirect } from "../model/anthropic.js";
import { MemoryStore } from "../core/memory.js";
import { registerMemoryTools } from "../tools/memory.js";
import { registerNotionTools } from "../tools/notion.js";
import { LibraryStore } from "../library/store.js";
import { LibraryService } from "../library/sync.js";
import { VaultStore } from "../core/vault.js";
import { SecretBox } from "../core/secret-box.js";
import { createSandboxProvider, type SandboxProvider } from "../sandbox/index.js";
import { RunnerFleet, RunnerPool, type FleetDeps } from "../sandbox/pool.js";
import { RunnerStore } from "../sandbox/runners.js";
import { resolveSecretRefs } from "../triggers/specs.js";
import { ArtifactStore } from "../core/artifacts.js";
import { UploadStore } from "../core/uploads.js";
import { AssistantStore } from "../assistant/store.js";
import { AssistantService } from "../assistant/service.js";
import { resolveAssistantModel } from "../assistant/model.js";
import { registerSandboxTools } from "../tools/sandbox.js";
import { sandboxWatcher } from "../sandbox/watch.js";
import { EgressService } from "../egress/service.js";
import { McpService } from "../mcp-client/service.js";
import { said, say, type Said } from "../i18n/said.js";
import { databaseReady, MailInbound, systemResolver } from "../triggers/inbound.js";
import { DEFAULT_TENANT, tenantKey, tenantPath } from "../core/tenant.js";
import { scopedDb, type TenantGate } from "../core/tenant-db.js";
import { migrateToTenants, TenantRegistry, type TenantDoc } from "../core/tenant-registry.js";
import { bearerMatches } from "../server/auth.js";
import { RunSlots } from "./run-slots.js";
import type { TenantHost } from "./host.js";
import { CORE_ALIVE_MS, Cluster, installationCores } from "../core/cluster.js";
import { DbClock } from "../core/db-clock.js";
import { LiveFeed } from "../server/live-feed.js";
import { SharedConfirm, type Confirmer } from "../api/confirm.js";
import { VERSION } from "../core/version.js";

export interface Runtime {
  config: AppConfig;
  /** The store (idempotency, runs, log, escalations, webhook queue) */
  store: StateStore;
  /** Agents and sources as versioned data: the registry the core reads them from */
  agentRegistry: Registry;
  /** Model providers: which connection serves an agent */
  models: ModelRouter;
  /** API tokens per client; without it only API_TOKEN opens the API */
  tokens?: TokenStore;
  /** The tenant's groups (src/core/groups.ts); without it there is only the default group */
  groups?: GroupStore;
  /** OAuth for the MCP server: registered clients, consent requests, codes, grants (src/server/oauth.ts) */
  oauth?: OAuthStore;
  /** Tests only: fetches a client's metadata document (CIMD) instead of the guarded https GET */
  oauthDocumentGet?: ClientDocumentGet;
  mail: MailAdapter;
  registry: ToolRegistry;
  runner: Runner;
  ablageRoot: string;
  /** Active trigger sources (mail, webhook, …) — basis for the loop, CLI and UI */
  triggers: TriggerRegistry;
  /** Where collected items wait for the router */
  inbox: InboxStore;
  /** Runtime events (live view in UI and CLI) */
  bus: EventBus;
  /** Serialized execution: the only way to trigger a pass */
  scheduler: Scheduler;
  /** The pool of workers that works the queued runs beside the passes */
  dispatcher?: Dispatcher;
  /** Seals secrets at rest with ERGANDO_MASTER_KEY; null without it */
  secretBox?: SecretBox | null;
  /** Posts the deliveries of outgoing webhooks; the daemon starts it */
  webhooks?: WebhookSender;
  /** Collects the requests of runs without hurry into batches and polls them; the daemon starts it */
  batches?: BatchService;
  /** The agents' sandboxes; null when none can run here, and sandboxReason says why */
  sandboxes?: SandboxProvider | null;
  sandboxReason?: Said | null;
  /** The runners sandboxes run on: their records, the placements, and the pool that routes every sandbox (rt.sandboxes) */
  runners?: RunnerPool;
  /** The files runs left in their sandboxes' output folders */
  artifacts?: ArtifactStore;
  /** One-time upload addresses for the files of agents.run */
  uploads?: UploadStore;
  /** The vault */
  vault?: VaultStore;
  /** The memory */
  memory?: MemoryStore;
  /** Memory redactions at work: their runs, conversations and sweep; the daemon resumes those cut short */
  redactions?: MemoryRedactions;
  /** The egress proxy of sandboxes with the network allowlist; the daemon starts its listener */
  egress?: EgressService;
  /** Mail that comes in by itself: the SMTP receiver (the daemon starts it) and Mailverse's way into the inbox */
  inbound?: MailInbound;
  /** Ergando as a client of external MCP servers: the servers, their logins, the runs' connections */
  mcp?: McpService;
  /** Skills libraries: their syncs; the daemon starts the timer */
  libraries?: LibraryService;
  /** The assistant of the web UI and "Filter with a sentence" */
  assistant?: AssistantService;
  /** This process as the owner of the runs it takes (pid and a boot ID) */
  owner: string;
  /** The tenant this runtime serves; absent: an installation without tenants (tests), as the default one */
  tenant?: RuntimeTenant;
  /** The installation's tenants and their runtimes; the admin token's operations reach them here */
  host?: TenantHost;
  /**
   * Several core processes on one database: this process in the tenant's registry of the processes that
   * serve it, and the leases of the work one process at a time does (a source's collecting and waiting), both on the
   * tenant's view of the database; the daemon starts it with the tenant's loops
   */
  cluster?: Cluster;
  /**
   * The database's clock, the installation's: leases and claims go by it; its offset from this host's
   * clock shows in /health from 2 s on, and from 15 s on this process takes no new runs, leases or deliveries
   */
  clock?: DbClock;
  /**
   * The tokens of two-step deletes: with a key all core processes share and used tokens kept in the
   * database, so a preview and its delete may reach different processes; without it, this process's own. Each
   * tenant has its key in its view of the database: a token of one tenant holds in no other
   */
  confirm?: Confirmer;
  /**
   * The global live stream over every core process: what this process's bus tells for /api/stream is
   * written for all of them, and the server follows what any of them wrote; the tenant's events only
   */
  live?: LiveFeed;
  /** Releases resources (mail connections, triggers, DB). Idempotent. */
  close(): Promise<void>;
}

/** The tenant of a runtime */
export interface RuntimeTenant {
  readonly id: string;
  /** The tenant as last read: name, state, limits, settings */
  doc(): TenantDoc;
  /** Whether an Authorization header carries the token of the tenant's webhook sources */
  webhookMatches(header: string | undefined): boolean;
  /** Whether a token is the tenant's start token */
  startMatches(token: string): boolean;
  /** Whether its storage is over its cap: then incoming mail, posts and uploads are refused and new runs wait */
  storageFull(): boolean;
  /**
   * Closes its view of the database for good: the tenant is being deleted, and a request or run still
   * under way finds nothing and writes nothing behind the removal of its data
   */
  seal(reason: string): void;
}

/** What the runtimes of one process share: one connection, the tenants, the sandboxes, the egress proxy, the places for runs */
export interface Installation {
  config: AppConfig;
  client: MongoClient;
  /** The whole database: only the tenants' registry and the step to tenants read it so; every store sees a tenant's view */
  db: Db;
  tenants: TenantRegistry;
  owner: string;
  /**
   * The database's clock: measured at the opening (an offset of 15 s or more and the process does not
   * start) and with every beat; every tenant's leases, claims and day of the budget go by it
   */
  clock: DbClock;
  /** The implicit runner (RUNNER_URL, or the Docker of this machine): null with the reason when there is none */
  sandboxes: SandboxProvider | null;
  sandboxReason: Said | null;
  /**
   * The runners: the implicit one and those added as data, with what the last look at each found; one
   * fleet for every tenant, each tenant's pool places on the runners that serve it
   */
  fleet: RunnerFleet;
  /** How a runner's token opens: in the default tenant's vault (or the environment), handed over by its runtime */
  openRunnerTokens(resolve: FleetDeps["resolve"]): void;
  slots: RunSlots;
  /** The egress proxy and its CA, made with the default tenant's runtime; the other tenants use it with their vault */
  egress?: EgressService;
  /**
   * Whose live stream a line of the egress proxy about a run goes to: the log of the run's tenant, by run
   * id, noted when its runtime opens the run's side; a line about no run, or a run not noted, goes to processLog
   */
  egressLogs: Map<string, (line: string) => void>;
  /** The process's own log, no tenant's live stream: the lines of the installation that name no tenant */
  processLog: (line: string) => void;
  /** The installation's OAuth signing key (the default tenant's), for the other tenants' OAuth stores */
  oauthKey?: () => Promise<Buffer>;
  /** The SMTP receiver of every tenant, when the daemon's host made one; a tenant's runtime then has none of its own */
  receiver?: MailInbound;
  close(): Promise<void>;
}

/**
 * Opens the installation: one connection to MongoDB, the step to tenants (once), the tenants' registry, the
 * sandboxes' provider. Changes no data but that step.
 */
export async function openInstallation(
  config: AppConfig,
  log: (line: string) => void,
  opts: { sandboxes?: { provider: SandboxProvider | null; reason: Said | null }; processLog?: (line: string) => void } = {},
): Promise<Installation> {
  const client = new MongoClient(config.mongo.uri, { appName: "ergando", serverSelectionTimeoutMS: 10_000 });
  // The driver sets "test" when the URI names no database (as the store did before tenants)
  const fromUri = client.options.dbName;
  const db = client.db(config.mongo.db || (fromUri && fromUri !== "test" ? fromUri : "ergando"));
  let tenants: TenantRegistry;
  // The database's clock: several core processes compare their leases and signs of life by it. Measured
  // before anything is written: an offset from 2 s on is said, from 15 s on this process does not start
  const clock = new DbClock(client, { log });
  let skewed: Error | null = null;
  try {
    await client.connect();
    await clock.measure(true);
    try {
      clock.refuseSkewedStart();
    } catch (err) {
      skewed = err as Error;
      throw err;
    }
    await migrateToTenants(db, log);
    tenants = new TenantRegistry(db);
    await tenants.init();
  } catch (err) {
    await client.close();
    if (skewed) throw skewed;
    const reason = err instanceof Error ? err.message : String(err);
    if (err instanceof MongoServerError) {
      throw new Error(`MongoDB unter ${redactMongoUri(config.mongo.uri)}: Öffnen der Datenbank fehlgeschlagen (${reason}).`);
    }
    throw new Error(
      `MongoDB unter ${redactMongoUri(config.mongo.uri)} nicht erreichbar (${reason}). ` +
        "Lokal startet `npm run dev:mongo` eine, im Container läuft sie eingebaut.",
    );
  }
  // The agents' sandboxes: the Docker of this machine, the inner one, or the runner; one for every tenant
  const { provider, reason } = opts.sandboxes ?? createSandboxProvider(config, log);
  // This process as the owner of the runs it takes, in every tenant: a run of another one is someone else's
  const owner = `${process.pid}:${randomUUID()}`;
  // The runners: the installation's records, read whole; a runner's token opens once the default tenant's
  // runtime handed over its vault. Whether more than one core process lives counts over every tenant's registry
  let openToken: FleetDeps["resolve"] | null = null;
  const fleet = new RunnerFleet({
    store: new RunnerStore(db),
    implicit: {
      provider,
      reason,
      ...(config.sandbox.mode === "split" ? { url: config.sandbox.runnerUrl, token: config.sandbox.runnerToken } : {}),
    },
    resolve: (ref) => (openToken ? openToken(ref) : Promise.resolve({ value: "", errors: [said("runner.token_missing")] })),
    cores: async () => (await installationCores(db, owner, CORE_ALIVE_MS, clock.now())).length,
    log,
  });
  let closed = false;
  const inst: Installation = {
    config,
    client,
    db,
    tenants,
    owner,
    clock,
    sandboxes: provider,
    sandboxReason: reason,
    fleet,
    openRunnerTokens(resolve) {
      openToken = resolve;
    },
    slots: new RunSlots(() => config.maxParallel),
    egressLogs: new Map(),
    processLog: opts.processLog ?? log,
    async close() {
      if (closed) return;
      closed = true;
      await inst.receiver?.close();
      // The runners' providers, the implicit one among them
      await fleet.close();
      await inst.egress?.close();
      await client.close();
    },
  };
  return inst;
}

/** How many runs' logs the egress proxy keeps by run id; the oldest go first (their lines then go to the process's log) */
const EGRESS_LOGS_MAX = 10_000;

/** A line of the egress proxy: to the log of the run it names, when a runtime noted that run; else the process's log */
function egressLine(inst: Installation): (line: string) => void {
  return (line) => {
    const run = /^\[egress\] Lauf ([^\s:]+):/.exec(line)?.[1];
    const to = run !== undefined ? inst.egressLogs.get(run) : undefined;
    (to ?? inst.processLog)(line);
  };
}

/** A tenant's side of the egress proxy that notes its runs with its log; listening and closing stay the proxy's */
function egressOf(shared: EgressService, inst: Installation, log: (line: string) => void): EgressService {
  const mine = Object.create(shared) as EgressService;
  mine.run = (runId, rights, logged, refresh) => {
    inst.egressLogs.delete(runId);
    inst.egressLogs.set(runId, log);
    if (inst.egressLogs.size > EGRESS_LOGS_MAX) inst.egressLogs.delete(inst.egressLogs.keys().next().value!);
    return shared.run(runId, rights, logged, refresh);
  };
  mine.start = () => shared.start();
  mine.close = () => shared.close();
  return mine;
}

/** A tenant's settings as its runtime's configuration: its addresses, its data folder, its mail and model */
export function tenantConfig(config: AppConfig, doc: TenantDoc): AppConfig {
  if (doc._id === DEFAULT_TENANT) return config;
  return {
    ...config,
    publicUrl: config.publicUrl ? `${config.publicUrl}${tenantPath(doc._id)}` : "",
    dataDir: join(config.dataDir, "tenants", doc._id),
    // Its start and webhook tokens are checked by their hashes (RuntimeTenant), never against these
    apiToken: "",
    webhookToken: doc.webhook_hash ? PLACEHOLDER_TOKEN : "",
    escalationNotifyTo: (doc.settings?.notify_to ?? []).join(", "),
    llm: { ...config.llm, apiKey: doc.settings?.shared_model ? config.llm.apiKey : "" },
    inbound: { ...config.inbound, domain: config.inbound.domain ? `${doc._id}.${config.inbound.domain}` : "", ownDomain: true },
    fakeSeedOnStart: false,
  };
}

/** Stands in a tenant's configuration for a token it has (only its hash is kept); never compared, never handed out */
const PLACEHOLDER_TOKEN = randomUUID();

/** Whether a tenant's storage is over its cap, as last measured */
export function storageFull(doc: TenantDoc): boolean {
  const max = doc.limits?.max_storage_bytes;
  return max !== undefined && (doc.storage?.bytes ?? 0) > max;
}

/**
 * A tenant's runtime: its stores on its view of the database, its vault sealed with its own key, its
 * sandboxes with its prefix, its places for runs within the installation's. `live` holds the tenant as last read
 * (the host renews it); limits are read from it as they are now.
 */
export async function assembleTenant(inst: Installation, live: { doc: TenantDoc }, bus: EventBus, log: (line: string) => void): Promise<Runtime> {
  const tenant = live.doc._id;
  const config = tenantConfig(inst.config, live.doc);
  await mkdir(config.dataDir, { recursive: true });
  // The default tenant is never deleted: its view needs no gate
  const gate: TenantGate = { closed: null };
  const view = scopedDb(inst.db, tenant, tenant === DEFAULT_TENANT ? undefined : gate);
  const store = new MongoStateStore({
    uri: config.mongo.uri,
    shared: { client: inst.client, db: view, whole: inst.db },
    clock: inst.clock,
    tenant: { limits: () => live.doc.limits ?? {}, storageFull: () => storageFull(live.doc) },
  });
  try {
    await store.init();
    const agentRegistry = new MongoRegistry(inst.client, view);
    await agentRegistry.init();
    const tokens = new TokenStore(view, Date.now, tenant);
    await tokens.init();
    // The grants of OAuth are client tokens: the token list shows and revokes them. One authorization server for the
    // installation: the other tenants read what the default tenant's key signed
    const oauth = new OAuthStore(view, { tenant, ...(tenant !== DEFAULT_TENANT && inst.oauthKey ? { signingKey: inst.oauthKey } : {}) });
    await oauth.init();
    tokens.useGrants(oauth);
    if (tenant === DEFAULT_TENANT) inst.oauthKey = () => oauth.signingKey();
    const rt = await assemble(config, store, agentRegistry, bus, log, { inst, live });
    const runtimeTenant: RuntimeTenant = {
      id: tenant,
      doc: () => live.doc,
      webhookMatches: (header) =>
        tenant === DEFAULT_TENANT ? bearerMatches(header, inst.config.webhookToken) : typeof header === "string" && header.startsWith("Bearer ") && TenantRegistry.webhookMatches(live.doc, header.slice(7).trim()),
      startMatches: (token) => (tenant === DEFAULT_TENANT ? bearerMatches(`Bearer ${token}`, inst.config.apiToken) : TenantRegistry.startMatches(live.doc, token)),
      storageFull: () => storageFull(live.doc),
      seal: (reason) => {
        if (tenant !== DEFAULT_TENANT) gate.closed ??= reason;
      },
    };
    return { ...rt, tokens, oauth, tenant: runtimeTenant };
  } catch (err) {
    await store.close();
    throw err;
  }
}

/**
 * Delegation within a run: the saved agent a thread borrows its role from, as it is now (null when
 * there is none or it is in the trash), with its own rights as a further limit and why it cannot lend its role now.
 */
export function delegateTargets(agentRegistry: Pick<Registry, "getAgent" | "getSkill">): (name: string) => Promise<DelegateTarget | null> {
  return async (name) => {
    const record = await agentRegistry.getAgent(name);
    if (!record || record.archived_at) return null;
    const spec = record.spec;
    const found = await Promise.all(spec.skills.map((s) => agentRegistry.getSkill(s)));
    const skills = skillTexts(found.flatMap((s) => (s ? [s] : [])));
    const missing = spec.skills.filter((s) => !skills.has(s));
    const withdrawn = spec.skills.flatMap((s) => (skills.get(s)?.withdrawn ? [s] : []));
    const own = agentPolicy(spec);
    // A switched-off agent still lends its role (an agent kept for that alone); one paused, locked or without its bundles does not
    const unavailable = spec.paused_reason
      ? `pausiert (${spec.paused_reason})`
      : spec.restricted
        ? `gesperrt (${spec.restricted.reason})`
        : missing.length > 0
          ? `Skill-Bündel fehlt: ${missing.join(", ")}`
          : withdrawn.length > 0
            ? `Skill-Bündel zurückgezogen: ${withdrawn.join(", ")}`
            : undefined;
    return {
      name: spec.name,
      version: record.version,
      instruction: spec.instruction,
      ...(spec.model ? { model: spec.model } : {}),
      skills: spec.skills.flatMap((s) => {
        const text = skills.get(s);
        return text ? [text] : [];
      }),
      rights: rightsOf(own.tools, own.policy, undefined),
      ...(unavailable ? { unavailable } : {}),
    };
  };
}

/** The rights an agent grants (a trigger's, or the agent's own for a borrowed role): what a run's rights are narrowed by */
export function rightsOf(tools: string[], policy: EffectivePolicy, restricted: { reason: string } | undefined): Rights {
  return {
    tools,
    forward_recipients: policy.forward_recipients,
    allowed_paths: policy.allowed_paths,
    max_turns: policy.max_turns,
    ...(policy.max_tokens !== undefined ? { max_tokens: policy.max_tokens } : {}),
    restricted: restricted ?? null,
    approval: policy.approval,
    max_wait_ms: policy.max_wait_ms,
    watch_hosts: policy.watch_hosts,
    min_check_ms: policy.min_check_ms,
    max_wakes_per_hour: policy.max_wakes_per_hour,
    network: policy.network,
    memory: policy.memory,
    max_schedules: policy.max_schedules,
    min_schedule_interval_ms: policy.min_schedule_interval_ms,
    max_schedule_age_ms: policy.max_schedule_age_ms,
    allow_hosts: policy.allow_hosts,
    vaults: policy.vaults,
    notion_targets: policy.notion_targets,
    delegate_to: policy.delegate_to,
    max_threads: policy.max_threads,
    max_delegations: policy.max_delegations,
  };
}

/**
 * The default tenant's runtime on an installation of its own: the local CLI, which works on the database the daemon
 * works on. Closing it closes the installation.
 */
export async function createRuntime(
  baseLog: (line: string) => void = (l) => console.log(l),
): Promise<Runtime> {
  const config = loadConfig();
  await mkdir(config.dataDir, { recursive: true });

  // Every log line additionally goes onto the bus — so the live view sees
  // the same as the container log, without having to tap stdout.
  const bus = new EventBus();
  const log = (line: string): void => {
    baseLog(line);
    bus.emit("log", { line });
  };

  const inst = await openInstallation(config, log);
  try {
    const doc = await inst.tenants.get(DEFAULT_TENANT);
    if (!doc) throw new Error("Der Mandant „default“ fehlt");
    const rt = await assembleTenant(inst, { doc }, bus, log);
    const close = rt.close;
    return {
      ...rt,
      async close() {
        await close();
        await inst.close();
      },
    };
  } catch (err) {
    // Assembly failed (e.g. a source): do not leave the connection open
    await inst.close();
    throw err;
  }
}

async function assemble(
  config: AppConfig,
  store: StateStore,
  agentRegistry: Registry,
  bus: EventBus,
  log: (line: string) => void,
  shared: { inst: Installation; live: { doc: TenantDoc } },
): Promise<Runtime> {
  const { inst, live } = shared;
  const tenant = live.doc._id;
  // Mail adapter from the registry (several sources possible) — the default
  // is only set on the first refresh(); the tools then route there.
  const registry = new ToolRegistry();
  const ablageRoot = join(config.dataDir, "ablage");
  registerStorageTools(registry, ablageRoot);
  registerNotifyTools(registry);
  registerWaitTools(registry);
  registerHumanTools(registry);
  registerScheduleTools(registry);
  registerAgentTools(registry);
  registerSandboxTools(registry, ablageRoot);
  registerMemoryTools(registry);

  // Schedules and manual runs keep their state in the store's database
  // The inbox: every collected item waits there for the router
  if (!(store instanceof MongoStateStore)) throw new Error("Die Inbox braucht den MongoDB-Speicher");
  const inbox = new InboxStore(store.connection().db);
  await inbox.init();
  // The vault: sealed with the master key, opened only where a source or a provider is built
  // Each tenant its own key, derived from the master key; the default tenant's is the master key
  const secretBox = config.masterKey ? new SecretBox(tenantKey(config.masterKey, tenant)) : null;
  const vault = new VaultStore(store.connection().db, secretBox);
  await vault.init();
  // The memory: stores of files that agents keep across runs
  const memory = new MemoryStore(store.connection().client, store.connection().db);
  // The tenant's groups: what a token limited to groups reaches, and what a run of an agent may use
  const groups = new GroupStore(store.connection().db);
  await memory.init();
  // Mail that comes in by itself: its sources ask the receiver how it stands, the receiver asks the
  // registry which source an address reaches; a fresh item wakes a routing pass
  const receiver: { inbound?: MailInbound } = {};
  // ${env:…} references read the installation's environment: the default tenant's alone; any other tenant's
  // sources, providers, libraries and MCP servers find none there and use the vault
  const environment = tenant === DEFAULT_TENANT ? process.env : {};
  const triggers = buildTriggerRegistry(config, store, agentRegistry, { db: store.connection().db, inbox, vault, smtpReceiver: () => receiver.inbound?.smtpState() ?? null, environment, clock: inst.clock });
  // Build the registry's sources once; every pass reloads them
  await triggers.refresh();
  let wakePass: () => void = () => undefined;
  const inbound = new MailInbound({
    inbox,
    resolver: systemResolver(),
    ...(config.inbound.hostname ? { hostname: config.inbound.hostname } : {}),
    wake: () => wakePass(),
    ready: databaseReady(store.connection().db),
    targets: (address) => triggers.inboundTargets(address),
    // The installation's receiver serves every tenant when the daemon's host made one
    receiverState: () => inst.receiver?.smtpState() ?? null,
    smtp:
      !inst.receiver && config.inbound.smtpPort > 0
        ? {
            port: config.inbound.smtpPort,
            host: config.inbound.smtpHost,
            hostname: config.inbound.hostname,
            tlsKey: config.inbound.tlsKey,
            tlsCert: config.inbound.tlsCert,
            maxBytes: config.inbound.maxBytes,
          }
        : null,
    log,
  });
  receiver.inbound = inbound;

  // Providers likewise; agent saves then also check against what a provider's
  // Models API reported (models <provider> loads it).
  const models = new ModelRouter({
    registry: agentRegistry,
    env: { apiKey: config.llm.apiKey ?? "", baseUrl: config.llm.baseUrl },
    vault,
    environment,
    log,
  });
  await models.refresh();
  if (agentRegistry instanceof MongoRegistry) {
    agentRegistry.useCapabilities((p, m) => models.capabilities(p, m));
    // No hurry on the default connection only where it is Anthropic directly
    agentRegistry.useDefaults({ model: config.llm.model, batch: isAnthropicDirect(config.llm.baseUrl) });
  }

  // Only for the demo mailbox at startup and for older callers; an item's actions
  // go through resolveMail to the mailbox of its source.
  const defaultMail: MailAdapter = triggers.primaryMail() ?? new NoMailboxAdapter("(keine Mail-Quelle)");
  registerMailTools(registry);
  // Notion: the tools reach a page through the Notion source as it is built now
  registerNotionTools(registry, { resolve: (name) => triggers.notion?.(name) });

  // This process as the owner of the runs it takes: a run of another one is someone else's
  const owner = inst.owner;
  // Several core processes on one database: who serves this tenant, and who holds which of its sources; each
  // tenant's on its view of the database, like the confirm tokens and the live stream
  const cluster = new Cluster(store.connection().db, owner, { version: VERSION, log, clock: inst.clock });
  await cluster.init();
  const confirm = await SharedConfirm.open(store.connection().db, inst.clock);
  const liveFeed = await LiveFeed.open(store.connection().db, bus, owner, { log, whole: inst.db });
  // A mail a process that died was sending stays unknown, never sent again; one a process alive sends is its own
  cluster.onBeat(async () => {
    const stranded = await store.strandOutbox(await cluster.aliveIds());
    if (stranded > 0) log(`${stranded} Mail(s) gingen gerade, als ihr Prozess endete: unklar, nicht noch einmal gesendet`);
  });
  // The agents' sandboxes on the installation's runners: the implicit one (RUNNER_URL, or the
  // Docker of this machine) and those added as data, in one fleet for every tenant. The tenant's pool places its
  // sandboxes on the runners that serve it, keeps their placements in its view of the database and its cap on those
  // running at once; without any runner for it there are no sandboxes
  const runnerStore = new RunnerStore(store.connection().db, { runners: inst.db, everyPlacement: inst.db });
  await runnerStore.init();
  if (tenant === DEFAULT_TENANT) {
    // A runner's token opens in the default tenant's vault or the environment, like a provider's key: runners are
    // managed there
    inst.openRunnerTokens(async (ref) => {
      const { params, errors } = await resolveSecretRefs({ token: ref }, process.env, vault);
      return { value: typeof params.token === "string" ? params.token : "", errors };
    });
  }
  const runners = new RunnerPool({
    fleet: inst.fleet,
    store: runnerStore,
    tenant,
    maxRunning: () => live.doc.limits?.max_sandboxes,
    strategy: config.sandbox.strategy,
    log,
  });
  await runners.refresh();
  const sandboxes = (): SandboxProvider | null => (runners.usable() ? runners : null);
  const sandboxReason = (): Said | null => runners.reason();
  const artifacts = new ArtifactStore(store.connection().db);
  await artifacts.init();
  const uploads = new UploadStore(store.connection().db, join(config.dataDir, "pending-uploads"));
  await uploads.init();
  // The egress proxy: its CA sealed with the master key, the values from the vault; it listens once the daemon starts it
  // One proxy and CA for the installation, made with the default tenant; another tenant's runs open its own vault
  // A line of the proxy about a run goes to the live stream of the run's tenant, any other to the process's log
  const proxyOf = inst.egress ? inst.egress.forVault(vault) : new EgressService({ db: store.connection().db, box: secretBox, vault, log: egressLine(inst), listen: config.egress });
  if (!inst.egress && tenant === DEFAULT_TENANT) inst.egress = proxyOf;
  const egress = egressOf(proxyOf, inst, log);
  // External MCP servers: their pinned tools join the registry, their logins are mcp_oauth entries of the vault
  const mcp = new McpService({
    db: store.connection().db,
    box: secretBox,
    registry,
    vault,
    allowLocal: config.mcpAllowLocal,
    // One callback address and client document for the installation: the login's link and state name the tenant
    publicUrl: () => inst.config.publicUrl ?? "",
    cimd: config.mcpCimd,
    owner,
    tenant,
    environment,
    log,
  });
  await mcp.init();
  const deps: RunnerDeps = {
    mail: defaultMail,
    // Resolved fresh for every item: the current mailbox, even after a hot reload.
    resolveMail: (sourceName) => triggers.resolveMail(sourceName),
    store,
    ablageRoot,
    model: config.llm.model,
    maxTokens: config.llm.maxTokens,
    effort: config.llm.effort,
    // The agent's provider, or the default connection from the environment. Without
    // any connection the demo heuristic runs — but only in demo mode.
    resolveModel: (m) => models.resolve(m, config.llm.model),
    demoHeuristic: config.mode === "fake",
    notifyEscalation: createEscalationNotifier(config),
    // The approval mail with its links: with SMTP and ERGANDO_PUBLIC_URL
    ...approvalMail(config),
    bus,
    log,
    // This process, for every run it takes: a run of another one is someone else's
    owner,
    // The agent as it is now: a run's rights are those of its snapshot narrowed by these
    currentRights: async (agent, trigger): Promise<Rights | null> => {
      const record = await agentRegistry.getAgent(agent);
      if (!record || record.archived_at) return null;
      const tr = record.spec.triggers.find((x) => x.id === trigger);
      if (!tr) return null;
      const { effective, issues } = effectiveTrigger(record.spec, tr);
      if (issues.length > 0) return null;
      return rightsOf(effective.tools, effective.policy, effective.restricted);
    },
    // Delegation within a run: the saved agent a thread borrows its role from, as it is now
    delegateTarget: delegateTargets(agentRegistry),
    // A run uses what lies in its agent's group alone
    groupOf: (kind, name) => groups.groupOf(kind, name),
    memory,
    // Sandboxes: a run opens the agent's sandbox with its first sandbox tool
    sandbox: {
      provider: () => sandboxes(),
      // Tool results stay German, like the rest of a run's log
      reason: () => {
        const reason = sandboxReason();
        return reason ? say("de", reason) : null;
      },
      caps: { maxCpus: config.sandbox.maxCpus, maxMemoryBytes: config.sandbox.maxMemoryBytes },
      skillFiles: async (name, version) => ((await agentRegistry.skillFiles(name, version)) ?? []).map((f) => ({ path: f.path, content: f.data })),
      artifacts,
    },
    egress,
    mcp,
  };
  const runner = new Runner(deps, registry);

  // The pool of workers: several runs at once, within the limits
  const dispatcher = new Dispatcher({
    store,
    runner,
    agentRegistry,
    inbox,
    log,
    // The installation's limit, and the tenant's as the admin set it now, each over every core process
    get maxParallel() {
      return Math.min(config.maxParallel, live.doc.limits?.max_parallel ?? Infinity);
    },
    installationMax: inst.config.maxParallel,
    slots: inst.slots,
    // A clock 15 s or more off the database's takes no new runs
    clock: inst.clock,
    bus,
    // Effects runs that ended left under way: an at-most-once one escalates as unclear, once
    settle: () => runner.settleStranded(),
    // Watchers that check in the agent's sandbox
    sandboxCheck: sandboxWatcher({
      provider: () => sandboxes(),
      reason: () => {
        const reason = sandboxReason();
        return reason ? say("de", reason) : null;
      },
      agent: async (name) => (await agentRegistry.getAgent(name)) ?? null,
      caps: { maxCpus: config.sandbox.maxCpus, maxMemoryBytes: config.sandbox.maxMemoryBytes },
      // A check with the network allowlist: through the egress proxy, its accesses into the sleeping run's log
      egress,
      record: async (run, events) => {
        await store.appendWhileWaiting(
          run.run_id,
          events.map((data) => ({ type: "sandbox.egress" as const, data })),
        );
      },
      logged: async (runId) => (await store.eventsByRun(runId)).filter((e) => e.type === "sandbox.egress").length,
    }),
  });
  const scheduler = new Scheduler({
    triggers,
    store,
    runner,
    bus,
    agentRegistry,
    inbox,
    models,
    dispatcher,
    cluster,
    pollIntervalMs: config.pollIntervalMs,
    inboxRetentionDays: config.inboxRetentionDays,
    log,
  });
  // A mail over SMTP or Mailverse is in the inbox: a routing pass routes it now, not at the next poll, and collects from
  // no source (one runs and one waits at most, however many mails come)
  wakePass = () => void scheduler.route("mail");

  // Outgoing webhooks: the secrets sealed with the master key, the deliveries posted by the daemon
  // Their times (a delivery's next try, the signature's timestamp) by the database's clock, like the deliveries' leases
  const webhooks = new WebhookSender({ store, box: secretBox, owner, log, allowLocal: config.webhookAllowLocal, now: () => inst.clock.now() });
  // Runs without hurry: their requests into batches, their results back into their runs (the daemon starts it)
  // Its claims and polls by the database's clock, as every process reads them
  const batches = new BatchService({ store, client: (provider) => models.batchClient(provider), owner, log, woke: () => dispatcher.wake(), now: () => inst.clock.now() });

  // Skills libraries: their bundles in the registry, synchronised by the daemon when due
  const libraryStore = new LibraryStore(store.connection().db);
  await libraryStore.init();
  const libraries = new LibraryService({ store: libraryStore, registry: agentRegistry, vault, owner, log, env: environment });

  // The assistant: its conversations and costs on the same connection, its model from ERGANDO_ASSISTANT
  const assistantStore = new AssistantStore(store.connection().db);
  await assistantStore.init();
  const assistant = new AssistantService({
    store: assistantStore,
    resolve: () => resolveAssistantModel(config.assistant, config.llm.model, models),
    maxTokens: config.llm.maxTokens,
    effort: config.llm.effort,
  });
  // Memory redactions: the run logs, webhook deliveries and the assistant's conversations
  const redactions = new MemoryRedactions({ db: store.connection().db, memory, store, conversations: assistantStore, box: secretBox, owner, log });
  await redactions.init();

  let closed = false;
  return {
    config,
    owner,
    cluster,
    clock: inst.clock,
    confirm,
    live: liveFeed,
    secretBox,
    webhooks,
    batches,
    libraries,
    store,
    agentRegistry,
    models,
    mail: defaultMail,
    registry,
    runner,
    ablageRoot,
    triggers,
    inbox,
    bus,
    scheduler,
    dispatcher,
    // Whether sandboxes can run changes with the runners: asked each time
    get sandboxes() {
      return sandboxes();
    },
    get sandboxReason() {
      return sandboxReason();
    },
    runners,
    artifacts,
    uploads,
    vault,
    memory,
    redactions,
    egress,
    inbound,
    mcp,
    assistant,
    groups,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      // No new mail first: open SMTP sessions get a moment, then 421 (the sender tries again)
      await inbound.close();
      // Stop the scheduler first (it waits for the running job), then cut the
      // connections — otherwise the shutdown pulls the DB out from under the run.
      await scheduler.stop();
      await webhooks.stop();
      await batches.stop();
      await libraries.stop();
      await memory.stopCompaction();
      await redactions.stop();
      // The tenant's pool forgets what it remembered; the runners, their providers and the egress proxy are the
      // installation's: it closes them
      await runners.close();
      await mcp.close();
      try {
        await triggers.disposeAll();
      } catch {
        // The connections may already be gone — no reason to fail
      }
      // Its leases given back and gone from the registry: another process takes its sources over at once
      await cluster.stop();
      await liveFeed.close();
      await store.close();
    },
  };
}
