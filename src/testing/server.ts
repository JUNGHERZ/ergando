// A runtime and server for tests that talk HTTP (app.inject) or MCP to
// Ergando: the store and the registry on a test database, a fake mailbox, no
// model key (the demo heuristic answers). Shared by src/server/app.test.ts and
// src/api/catalog.test.ts.

import { mkdtempSync, rmSync } from "node:fs";
import { InboxStore } from "../core/inbox.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../server/app.js";
import { loadConfig } from "../core/config.js";
import { makeTestStore } from "./store.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerMailTools } from "../tools/mail.js";
import { registerStorageTools } from "../tools/storage.js";
import { registerNotifyTools } from "../tools/notify.js";
import { registerWaitTools } from "../tools/wait.js";
import { registerHumanTools } from "../tools/human.js";
import { registerScheduleTools } from "../tools/schedule.js";
import { registerAgentTools } from "../tools/agent.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { Runner } from "../engine/runner.js";
import { buildTriggerRegistry } from "../triggers/index.js";
import { EventBus } from "../engine/bus.js";
import { Scheduler } from "../engine/scheduler.js";
import { delegateTargets, type Runtime } from "../engine/runtime.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { MongoRegistry } from "../registry/store-mongo.js";
import { ModelRouter } from "../model/router.js";
import { TokenStore } from "../core/tokens.js";
import { OAuthStore } from "../core/oauth-store.js";
import { approvalMail } from "../tools/notify-mail.js";
import { WebhookSender } from "../engine/webhooks.js";
import { MemoryStore } from "../core/memory.js";
import { GroupStore } from "../core/groups.js";
import { registerMemoryTools } from "../tools/memory.js";
import { registerNotionTools } from "../tools/notion.js";
import { LibraryStore } from "../library/store.js";
import { LibraryService } from "../library/sync.js";
import { VaultStore } from "../core/vault.js";
import { SecretBox } from "../core/secret-box.js";
import { ArtifactStore } from "../core/artifacts.js";
import { UploadStore } from "../core/uploads.js";
import { registerSandboxTools } from "../tools/sandbox.js";
import { say } from "../i18n/said.js";
import type { DNSResolver } from "mailauth";
import { MailInbound } from "../triggers/inbound.js";
import { McpService } from "../mcp-client/service.js";
import { AssistantStore } from "../assistant/store.js";
import { MemoryRedactions } from "../core/memory-redactions.js";
import { AssistantService } from "../assistant/service.js";
import { resolveAssistantModel } from "../assistant/model.js";
import { RunnerPool } from "../sandbox/pool.js";
import { RunnerStore } from "../sandbox/runners.js";
import { resolveSecretRefs } from "../triggers/specs.js";
import { said } from "../i18n/said.js";

export const TOKEN = "test-token-123";

/** A DNS that knows nothing: a sender check in a test never asks the real one */
export const noDns: DNSResolver = async () => {
  throw Object.assign(new Error("no DNS in tests"), { code: "ENOTFOUND" });
};

export async function makeRuntime(dir: string, env: NodeJS.ProcessEnv = {}): Promise<Runtime> {
  const config = loadConfig({
    MODE: "fake",
    DATA_DIR: dir,
    API_TOKEN: TOKEN,
    ...env,
  });
  const testStore = await makeTestStore();
  const store = testStore.store;
  // Agents and sources live in the registry, on the connection of the store (as in the runtime)
  const { client, db } = (store as MongoStateStore).connection();
  const agentRegistry = new MongoRegistry(client, db);
  await agentRegistry.init();
  const registry = new ToolRegistry();
  const ablageRoot = join(dir, "ablage");
  registerMailTools(registry);
  registerStorageTools(registry, ablageRoot);
  registerNotifyTools(registry);
  registerWaitTools(registry);
  registerHumanTools(registry);
  registerScheduleTools(registry);
  registerAgentTools(registry);
  registerSandboxTools(registry, ablageRoot);
  registerMemoryTools(registry);
  const mail = new FakeMailAdapter(join(dir, "mailbox"));
  // The bus must come BEFORE the runner: without it in the deps there are no
  // run:* events and the live view would stay silent.
  const bus = new EventBus();
  // The registry starts empty: the tests save sources and agents, and every pass reloads them.
  const inbox = new InboxStore(db);
  await inbox.init();
  // The vault as in the runtime
  const secretBox = config.masterKey ? new SecretBox(config.masterKey) : null;
  const vault = new VaultStore(db, secretBox);
  await vault.init();
  // The memory as in the runtime
  const memory = new MemoryStore(client, db);
  await memory.init();
  // The tenant's groups as in the runtime
  const groups = new GroupStore(db);
  const holder: { rt?: Runtime } = {};
  // A source of kind smtp asks the runtime's receiver how it stands: a test that starts one puts it into rt.inbound
  const triggers = buildTriggerRegistry(config, store, agentRegistry, {
    db,
    inbox,
    vault,
    smtpReceiver: () => holder.rt?.inbound?.smtpState() ?? null,
    notionClient: { sleep: async () => {} },
    // The store's clock of the database, as the runtime passes the installation's
    clock: (store as MongoStateStore).clock,
  });
  await triggers.refresh();
  // Notion as in the runtime: through the source as it is built now
  registerNotionTools(registry, { resolve: (name) => triggers.notion?.(name) });
  // The runs' artifacts; a test sets rt.sandboxes to give runs a sandbox
  const artifacts = new ArtifactStore(db);
  await artifacts.init();
  const uploads = new UploadStore(db, join(dir, "pending-uploads"));
  await uploads.init();
  // External MCP servers as in the runtime; a test may put another service with its own clock or network in rt.mcp
  const mcp = new McpService({
    db,
    box: secretBox,
    registry,
    vault,
    allowLocal: config.mcpAllowLocal,
    publicUrl: () => config.publicUrl ?? "",
    cimd: config.mcpCimd,
    owner: "test",
    log: () => {},
  });
  await mcp.init();
  const runner = new Runner(
    // Actions go to the mailbox of the item's source, as in the runtime
    {
      mail,
      store,
      ablageRoot,
      model: "test",
      bus,
      resolveMail: (name) => triggers.resolveMail(name),
      log: () => {},
      owner: "test",
      // Approval mails as in the runtime, when a test sets SMTP and ERGANDO_PUBLIC_URL
      ...approvalMail(config),
      memory,
      groupOf: (kind, name) => groups.groupOf(kind, name),
      sandbox: {
        provider: () => holder.rt?.sandboxes ?? null,
        reason: () => (holder.rt?.sandboxReason ? say("de", holder.rt.sandboxReason) : "keine Sandbox im Test"),
        caps: { maxCpus: config.sandbox.maxCpus, maxMemoryBytes: config.sandbox.maxMemoryBytes },
        skillFiles: async (name, version) => ((await agentRegistry.skillFiles(name, version)) ?? []).map((f) => ({ path: f.path, content: f.data })),
        artifacts,
      },
      mcp: {
        refresh: () => holder.rt?.mcp?.refresh() ?? Promise.resolve(),
        release: (runId) => holder.rt?.mcp?.release(runId) ?? Promise.resolve(),
      },
      // Delegation within a run, as in the runtime
      delegateTarget: delegateTargets(agentRegistry),
    },
    registry,
  );
  const scheduler = new Scheduler({
    triggers, store, runner, bus, agentRegistry, inbox,
    pollIntervalMs: config.pollIntervalMs,
    log: () => {},
  });
  // No key: no model connection, the demo heuristic answers
  const models = new ModelRouter({ registry: agentRegistry, env: { apiKey: "", baseUrl: "https://api.anthropic.com" }, vault });
  const tokens = new TokenStore(db);
  await tokens.init();
  // OAuth as in the runtime: its grants are in the token list
  const oauth = new OAuthStore(db);
  await oauth.init();
  tokens.useGrants(oauth);
  // Outgoing webhooks as in the runtime; tests start the sender or call its round themselves
  const webhooks = new WebhookSender({ store, box: secretBox, owner: "test", log: () => {}, allowLocal: config.webhookAllowLocal });
  // Mail that comes in by itself: Mailverse's way into the inbox; no SMTP receiver (a test starts its
  // own), and no DNS: every lookup of a sender check finds nothing, a test passes a resolver of its own
  const inbound = new MailInbound({ inbox, resolver: noDns, ready: async () => true, targets: (address) => rt.triggers.inboundTargets(address), smtp: null, log: () => {} });
  // Skills libraries as in the runtime; tests sync them themselves (libraries.sync)
  const libraryStore = new LibraryStore(db);
  await libraryStore.init();
  const libraries = new LibraryService({ store: libraryStore, registry: agentRegistry, vault, owner: "test", log: () => {}, notionClient: { sleep: async () => {} } });
  // The assistant as in the runtime: its model through rt.models as it is when a message comes (no key
  // here: none can run); a test gives it a fake model with an AssistantService of its own
  const assistantStore = new AssistantStore(db);
  await assistantStore.init();
  const assistant = new AssistantService({
    store: assistantStore,
    resolve: () => resolveAssistantModel(config.assistant, config.llm.model, holder.rt?.models ?? models),
    maxTokens: config.llm.maxTokens,
    effort: config.llm.effort,
  });
  // Memory redactions as in the runtime; the daemon's resume is started by a test that needs it
  const redactions = new MemoryRedactions({ db, memory, store, conversations: assistantStore, box: secretBox, owner: "test", log: () => {} });
  await redactions.init();
  // Runners as data: their records and placements as in the runtime, without an implicit runner; a test
  // that wants sandboxes through the pool adds runners and sets rt.sandboxes = rt.runners
  const runnerStore = new RunnerStore(db);
  await runnerStore.init();
  const runners = new RunnerPool({
    store: runnerStore,
    implicit: { provider: null, reason: said("sandbox.no_docker") },
    strategy: config.sandbox.strategy,
    resolve: async (ref) => {
      const { params, errors } = await resolveSecretRefs({ token: ref }, env, vault);
      return { value: typeof params.token === "string" ? params.token : "", errors };
    },
    log: () => {},
  });
  const rt: Runtime = {
    config, store, agentRegistry, models, tokens, oauth, mail, registry, runner, ablageRoot, triggers, inbox, bus, scheduler, owner: "test", secretBox, webhooks, artifacts, uploads, vault, memory, redactions, inbound, mcp, libraries, assistant, groups, runners,
    close: async () => { await rt.inbound?.close(); await scheduler.stop(); await webhooks.stop(); await redactions.stop(); await holder.rt?.mcp?.close(); await rt.runners?.close(); await triggers.disposeAll(); await testStore.cleanup(); },
  };
  holder.rt = rt;
  return rt;
}

/**
 * A runtime with its server for one test, closed again right after it. The
 * store is cleaned up per test, not at the end of the file: when a test file runs
 * on its own, its replica set is gone by then.
 */
export async function withServer(
  fn: (rt: Runtime, app: FastifyInstance) => Promise<void>,
  env: NodeJS.ProcessEnv = {},
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "ergando-srv-"));
  const rt = await makeRuntime(dir, env);
  const app = await buildServer(rt);
  try {
    await fn(rt, app);
  } finally {
    await app.close();
    await rt.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
