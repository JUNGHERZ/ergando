// The registry model: agents, sources, providers and skill bundles as data.
// One schema per entity is the single source for validation,
// the TypeScript types and the JSON Schema of REST, MCP and
// OpenAPI.
//
// Every object is strict: an unknown field is an error, never dropped. A typo
// like `forward_recipents` must not quietly turn into "no restriction".
// Rules that span fields (the narrowing rule, fast path against policy) live in
// narrow.ts; this file only describes the shape.

import { z } from "zod";
import { EFFORTS, type Effort } from "../model/types.js";
import { LOCAL_PART_MESSAGE, LOCAL_PART_RE, MAIL_DOMAIN_MESSAGE, MAIL_DOMAIN_RE, NAME_MAX, NAME_RE, SECRET_REF_MESSAGE, SECRET_REF_RE, TOOL_RE } from "./names.js";
import { Cron } from "croner";
import { HOST_PATTERN_MESSAGE, HOST_PATTERN_RE } from "../egress/hosts.js";

// ---------- Building blocks ----------

export const Name = z
  .string()
  .max(NAME_MAX)
  .regex(NAME_RE, "use lowercase letters, digits and single hyphens (at most 64 characters)");

export const ToolName = z.string().regex(TOOL_RE, "not a valid tool name (e.g. mail.forward)");

export const Email = z.email("not a valid email address");
/** A host name as a watcher may reach it: letters, digits, dots and dashes, at least one dot */
export const HostName = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/, "a host name like status.example.com");

const PATH_SEGMENT = /^(?!\.{1,2}$)[\p{L}\p{N}._ -]+$/u;

/** A folder below the storage root: relative, segment by segment, never `..`. */
export const StoragePath = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (p) => !p.startsWith("/") && !p.endsWith("/") && p.split("/").every((s) => s.trim() === s && PATH_SEGMENT.test(s)),
    "a relative folder below the storage root, without '..' or a leading '/'",
  );

/** A mailbox folder, e.g. `Archiv/Buchhaltung`. */
export const MailFolder = z.string().min(1).max(200).regex(/^[^\p{Cc}]+$/u, "no control characters");

/** A regular expression that compiles. */
export const Pattern = z
  .string()
  .min(1)
  .max(500)
  .refine((p) => {
    try {
      new RegExp(p, "i");
      return true;
    } catch {
      return false;
    }
  }, "not a valid regular expression");

/** A secret is stored as a reference only, e.g. `${env:IMAP_PASSWORD}`. */
export const SecretRef = z.string().regex(SECRET_REF_RE, SECRET_REF_MESSAGE);

const Duration = z.string().regex(/^\d+[smh]$/, "a duration like 45s, 30m or 2h");
/** A longer span: minutes, hours or days (the longest a run may sleep) */
export const LongDuration = z.string().regex(/^[1-9]\d{0,4}[mhd]$/, "a duration like 30m, 12h or 7d");

/** A duration of the policy (s, m, h, d) in milliseconds */
export function durationMs(d: string): number {
  const n = Number(d.slice(0, -1));
  const unit = d.slice(-1);
  return n * (unit === "d" ? 86_400_000 : unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : 1_000);
}
const NonEmptyText = z.string().trim().min(1);

// ---------- Model ----------

export const Thinking = z.enum(["adaptive", "off"]);
export const ThinkingDisplay = z.enum(["summarized", "omitted"]);

/**
 * Which model an agent uses and how. `provider` names a provider;
 * without it the default provider applies. Whether a model supports a setting
 * (thinking off, an effort level) is checked against the provider when saving.
 */
const EffortLevel = z.enum(EFFORTS as unknown as [Effort, ...Effort[]]);

export const ModelConfig = z.strictObject({
  provider: Name.optional(),
  name: z.string().min(1).max(200),
  effort: EffortLevel.optional(),
  thinking: Thinking.optional(),
  display: ThinkingDisplay.optional(),
  /** Output limit per model call */
  max_tokens: z.number().int().min(1).max(200_000).optional(),
});

/** A trigger may override single model settings. */
export const ModelOverride = ModelConfig.partial();

// ---------- Policy ----------

/**
 * Network of the agent's sandbox: none, allowlist (only the hosts of
 * allow_hosts, through Ergando's egress proxy) or public.
 */
export const Network = z.enum(["none", "allowlist", "public"]);

/** A host the egress proxy lets through: api.example.com, or *.example.com for every subdomain (not the name itself) */
export const HostPattern = z.string().trim().toLowerCase().max(255).regex(HOST_PATTERN_RE, HOST_PATTERN_MESSAGE);

/** A place notion.* may reach: `item` (the item's own page) or the name of a Notion source */
export const NotionTarget = z.union([z.literal("item"), Name]);

export const Policy = z.strictObject({
  /** The only addresses mail.forward may ever send to */
  forward_recipients: z.array(Email).optional(),
  /** Folders below the storage root that storage.* may write to */
  allowed_paths: z.array(StoragePath).optional(),
  /** Model turns per run (default 8) */
  max_turns: z.number().int().min(1).max(100).optional(),
  /** Tokens per run, input and output together */
  max_tokens: z.number().int().min(1000).optional(),
  network: Network.optional(),
  /**
   * Tools whose every call waits for a human's approval: the run pauses
   * until runs.approve or runs.deny. A trigger may add tools, never take one away.
   */
  approval: z.array(ToolName).optional(),
  /** Who gets the mail with the links to approve or deny; without, ESCALATION_NOTIFY_TO */
  approvers: z.array(Email).optional(),
  /** Runs of this agent at the same time (default 1) */
  max_parallel: z.number().int().min(1).max(64).optional(),
  /** The longest a run may sleep on a wait tool (default 7d) */
  max_wait: LongDuration.optional(),
  /** Hosts a watcher (wait.until) may check over https; empty: no checks over http */
  watch_hosts: z.array(HostName).max(50).optional(),
  /**
   * Hosts a sandbox with the network allowlist reaches through the egress proxy: host names or
   * *.<name> for every subdomain; a trigger may only name fewer. Not the watcher's hosts (watch_hosts).
   */
  allow_hosts: z.array(HostPattern).max(50).optional(),
  /** The shortest time between two checks of a watcher (default 60s) */
  min_check_interval: z.string().regex(/^[1-9]\d{0,5}[smh]$/, "a duration like 60s, 5m or 1h").optional(),
  /** How often a run may wake in an hour (default 12): a run that spins on short sleeps stops there */
  max_wakes_per_hour: z.number().int().min(1).max(600).optional(),
  /** Self-scheduled runs (schedule.create): how many open schedules the agent may hold (default 5) */
  max_schedules: z.number().int().min(0).max(100).optional(),
  /** The shortest time between two occurrences of a schedule (default 15m) */
  min_schedule_interval: LongDuration.optional(),
  /** How long a schedule may live after it was made (default 30d): a recurring one ends then */
  max_schedule_age: LongDuration.optional(),
  /**
   * Where notion.* may read and write: `item`, only the page the item came from (the default),
   * or the name of a Notion source, any page of that source's data source with that source's token. A trigger
   * may only name fewer.
   */
  notion_targets: z.array(NotionTarget).max(20).optional(),
  /**
   * Delegation within a run: the saved agents whose role, model and skill bundles a thread
   * (agent.delegate with `agent`) may borrow; a thread never gets more rights than the run. A trigger may only name fewer.
   */
  delegate_to: z.array(Name).max(20).optional(),
  /** Threads of a run at the same time (default 3) */
  max_threads: z.number().int().min(1).max(8).optional(),
  /** Threads a run may start in all (default 10) */
  max_delegations: z.number().int().min(1).max(50).optional(),
});

/** What a trigger may narrow; parallelism and who approves are properties of the whole agent. */
export const TriggerPolicy = Policy.omit({ max_parallel: true, approvers: true });

// ---------- Trigger ----------

/** Filters on the item envelope; all given criteria must hold. Empty = every item of the source. */
export const Match = z.strictObject({
  folder: MailFolder.optional(),
  from_contains: z.array(NonEmptyText).min(1).optional(),
  subject_contains: z.array(NonEmptyText).min(1).optional(),
  from_regex: z.array(Pattern).min(1).optional(),
  subject_regex: z.array(Pattern).min(1).optional(),
  has_attachment: z.boolean().optional(),
  /** Unread mails only (mail sources; default true) */
  unseen_only: z.boolean().optional(),
  /**
   * Sender authentication: `pass` takes only mails whose sender
   * passed DMARC, as Ergando's SMTP receiver or Mailverse checked it; `any` takes
   * every mail. Default `pass` on sources of kind smtp and mailverse, the only
   * kinds that check a sender; on any other source a mail is never confirmed,
   * so `pass` would take nothing there (refused when the agent is saved).
   */
  sender_auth: z.enum(["pass", "any"]).optional(),
});

/** The deterministic path: one action without a model. */
export const FastPath = z.discriminatedUnion(
  "action",
  [
    z.strictObject({
      action: z.literal("forward"),
      params: z.strictObject({
        to: Email,
        comment: z.string().max(2000).optional(),
        then_mark_seen: z.boolean().default(true),
      }),
    }),
    z.strictObject({
      action: z.literal("save_attachments"),
      params: z.strictObject({ folder: StoragePath }),
    }),
    z.strictObject({
      action: z.literal("mark_seen"),
      params: z.strictObject({}).default({}),
    }),
    z.strictObject({
      action: z.literal("move"),
      params: z.strictObject({ folder: MailFolder }),
    }),
  ],
  { error: "must be one of forward, save_attachments, mark_seen, move" },
);

/** Marks work that must never reach a model (contract bans AI, classified material). */
export const Restricted = z.strictObject({ reason: NonEmptyText.max(500) });

// ---------- Runners ----------

/** A node, location, architecture or label of a runner: lowercase letters and digits, inside also . _ - */
export const RunnerLabel = z
  .string()
  .max(64)
  .regex(/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/, "lowercase letters and digits, inside also . _ -");

/** What a runner must offer: node, location and labels as its record names them, the architecture it reports */
export const RunnerRequires = z.strictObject({
  node: RunnerLabel.optional(),
  location: RunnerLabel.optional(),
  arch: RunnerLabel.optional(),
  /** Each of them */
  labels: z.array(RunnerLabel).min(1).max(10).optional(),
});

/** Runners by name (one: a fixed runner; for first_fit their order counts); nothing named is any runner */
const RunnerNames = z.array(Name).min(1).max(20);

/** A trigger's narrowing of where its runs' sandbox may run */
export const TriggerSandbox = z.strictObject({
  runners: RunnerNames.optional(),
  requires: RunnerRequires.optional(),
});

export const Trigger = z.strictObject({
  /** Stable within the agent; runs remember which trigger fired */
  id: Name,
  description: z.string().max(500).optional(),
  /** Name of the source whose items this trigger looks at */
  source: Name,
  enabled: z.boolean().default(true),
  match: Match.default({}),
  /** The task for this trigger; comes after the agent's instruction in the prompt */
  task: z.string().max(20_000).optional(),
  fast_path: FastPath.optional(),
  model: ModelOverride.optional(),
  /** Narrows the agent's tools, never extends them */
  tools: z.array(ToolName).optional(),
  /** Narrows the agent's policy, never extends it */
  policy: TriggerPolicy.optional(),
  /** Adds a restriction; a trigger can never lift the agent's */
  restricted: Restricted.optional(),
  /**
   * How an item of a conversation that has an open run reaches the agent:
   * new_run (the default) makes a run of its own; join_running puts it
   * into the newest open run of the agent on the model rail that belongs to
   * the same conversation (mail: In-Reply-To and References; webhook: the
   * value at delivery_key) and makes a run of its own only when none is open.
   */
  delivery: z.enum(["new_run", "join_running"]).optional(),
  /** Webhook sources: the dotted path in the posted JSON whose value names the conversation, e.g. order.id */
  delivery_key: z
    .string()
    .max(200)
    .regex(/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/, "a dotted path like order.id")
    .optional(),
  /** While a run of this trigger has not ended: queue (the default) another run for a new item, or skip the item */
  overlap: z.enum(["queue", "skip"]).optional(),
  /**
   * No hurry: every model turn of the trigger's runs goes as a request into a batch, at the batch
   * price (half the price table at Anthropic); the answer comes mostly within an hour, at the latest after 24 hours.
   * Only where the trigger's model runs on a provider that offers batches: Anthropic directly (api.anthropic.com),
   * or a provider with `batch: true`. Never for a fast path, a dry run or the assistant
   */
  batch: z.boolean().optional(),
  /** Where the sandbox of the trigger's runs may run: within the agent's runners and requirements, never beyond */
  sandbox: TriggerSandbox.optional(),
});

// ---------- Agent ----------

/** A size like 512m or 1g in bytes (as the sandbox reads it) */
function sizeBytes(raw: string): number {
  const m = /^(\d+(?:\.\d+)?)([kmg])$/i.exec(raw.trim());
  if (!m) return 0;
  return Number(m[1]) * { k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2]!.toLowerCase() as "k" | "m" | "g"];
}

export const Sandbox = z.strictObject({
  image: z.string().min(1).max(200).optional(),
  // A floor: 0 would mean no limit to Docker
  cpus: z.number().min(0.1).max(64).optional(),
  memory: z
    .string()
    .regex(/^\d+(?:\.\d+)?[kmg]$/i, "a size like 512m or 1g")
    .refine((m) => sizeBytes(m) >= 64 * 1024 ** 2, "at least 64m")
    .optional(),
  idle_stop: Duration.optional(),
  scope: z.enum(["agent", "run"]).default("agent"),
  /**
   * Where the sandbox may run: these runners only (one is a fixed runner), runners that offer what
   * `requires` names, and how to choose among them (default ERGANDO_RUNNER_STRATEGY); nothing set is any runner.
   * An agent's sandbox stays on the runner it was made on.
   */
  runners: RunnerNames.optional(),
  requires: RunnerRequires.optional(),
  strategy: z.enum(["least_loaded", "first_fit", "round_robin"]).optional(),
});

export const Budget = z.strictObject({
  max_runs_per_day: z.number().int().min(1).optional(),
  max_tokens_per_day: z.number().int().min(1).optional(),
});

/**
 * An agent is a role (shared model, tools, policy and budget) or a single job
 * (an agent with one trigger). Everything that hangs off it — triggers, skill
 * bundles, later subagents — may only narrow what it allows.
 */
/** A memory store the agent binds: to read, or to read and write */
export const MemoryBinding = z.strictObject({
  store: Name,
  access: z.enum(["read", "write"]).default("read"),
});

export const Agent = z.strictObject({
  name: Name,
  description: NonEmptyText.max(500),
  /** Persona and base task; comes right after the harness frame */
  instruction: z.string().max(20_000).default(""),
  /** Upper bound for every trigger and skill bundle */
  tools: z.array(ToolName).default([]),
  model: ModelConfig.optional(),
  policy: Policy.default({}),
  /** Skill bundles by name */
  skills: z.array(Name).default([]),
  /** Memory stores: their descriptions stand in the system prompt; absent is none (older documents stay as they were) */
  memory: z.array(MemoryBinding).max(20).optional(),
  /**
   * Vaults whose entries of the kind environment_variable reach the sandbox, as placeholders the
   * egress proxy replaces for the entries' hosts; the first vault wins a name; a trigger cannot change them
   */
  vaults: z.array(Name).max(10).optional(),
  triggers: z.array(Trigger).default([]),
  sandbox: Sandbox.optional(),
  budget: Budget.optional(),
  enabled: z.boolean().default(true),
  /** An agent is rarely just off: it is off for a reason, and the UI shows it */
  paused_reason: NonEmptyText.max(500).optional(),
  restricted: Restricted.optional(),
});

// ---------- Skill bundle ----------

/** `allowed-tools` as a YAML list or as a space- or comma-separated string. */
const AllowedTools = z.preprocess(
  (v) => (typeof v === "string" ? v.split(/[\s,]+/).filter(Boolean) : v),
  z.array(ToolName),
);

/**
 * Frontmatter of a bundle's SKILL.md in the open Agent Skills format. The
 * bundle is knowledge and scripts; when it runs and with which rights is
 * decided by the agent and its triggers.
 */
export const SkillManifest = z.strictObject({
  name: Name,
  description: NonEmptyText.max(1024),
  license: z.string().max(500).optional(),
  compatibility: z.string().max(500).optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  /** Must lie within the tools of every agent that uses the bundle */
  "allowed-tools": AllowedTools.optional(),
});

// ---------- Source ----------

const ImapParams = z.strictObject({
  host: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65_535).default(993),
  tls: z.boolean().default(true),
  /** Check the server's TLS certificate; false only for a server with a certificate of its own */
  tls_verify: z.boolean().default(true),
  /** Without tls (port 143): STARTTLS before the login, or no login; false only for a server without any TLS (plain text) */
  starttls: z.boolean().default(true),
  user: z.string().min(1).max(320),
  password: SecretRef,
  folders: z.array(MailFolder).min(1).default(["INBOX"]),
  max_emails: z.number().int().min(1).max(1000).optional(),
  /** Where a newly connected mailbox begins: with the mails arriving from now on, or with all in the folder */
  start: z.enum(["now", "all"]).default("now"),
  /**
   * Wait for news with IMAP IDLE: a second connection sits in IDLE on the folder, and a new mail wakes a pass
   * within seconds; only where the server offers IDLE. false: the poll interval alone collects (one connection less)
   */
  idle: z.boolean().default(true),
});

/** The fake mailbox of the demo and the tests begins with every mail in its folder */
const FakeParams = z.strictObject({ folder: MailFolder.default("INBOX"), start: z.enum(["now", "all"]).default("all") });
const NoParams = z.strictObject({});

function validCron(pattern: string): boolean {
  try {
    new Cron(pattern, { paused: true }).stop();
    return true;
  } catch {
    return false;
  }
}

function validTimezone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** A schedule: one item each time the cron expression comes due. */
const CronParams = z.strictObject({
  /** Cron expression with five or six fields, e.g. `0 7 * * 1-5` */
  schedule: z.string().trim().min(1).max(120).refine(validCron, "not a valid cron expression"),
  timezone: z.string().min(1).max(64).refine(validTimezone, "not a known time zone").default("Europe/Berlin"),
  /** Text the item carries, e.g. what the run is for */
  text: z.string().max(20_000).optional(),
});

/** A webhook source: with `signal_key`, a post with a value at that dotted path is also a signal */
export const WebhookParams = z.strictObject({
  /** A dotted path in the posted JSON whose value is the key of a signal for the agents on this source, e.g. order.id */
  signal_key: z
    .string()
    .max(200)
    .regex(/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/, "a dotted path like order.id")
    .optional(),
});

/** A mail domain: letters, digits and hyphens between dots, at least one dot */
const MailDomain = z.string().trim().toLowerCase().max(253).regex(MAIL_DOMAIN_RE, MAIL_DOMAIN_MESSAGE);

/**
 * Ergando's own SMTP receiver: the source takes the mails for
 * <local_part>@<domain>, and for <local_part>+<tag>@<domain>.
 */
export const SmtpParams = z.strictObject({
  /** The local part of the source's address; default: the source's name */
  local_part: z.string().trim().toLowerCase().max(64).regex(LOCAL_PART_RE, LOCAL_PART_MESSAGE).optional(),
  /** The domain of the source's address, whose MX points here; default: ERGANDO_INBOUND_DOMAIN */
  domain: MailDomain.optional(),
});

/**
 * Mailverse's Mail-to-API: an endpoint there posts every mail,
 * signed, as inbound.message in the format json+raw to /trigger/mailverse/<name>.
 */
export const MailverseParams = z.strictObject({
  /** The endpoint's signing secret (whsec_…), as a reference: ${vault:…} or ${env:…} */
  signing_secret: SecretRef,
});

/** A Notion ID or link: 32 hex digits (with or without dashes) or an http(s) link whose path ends in one */
export const NotionRef = z
  .string()
  .trim()
  .min(32)
  .max(2000)
  .refine((v) => /[0-9a-f]{32}/i.test(v.replace(/-/g, "")), "a Notion ID (32 hex digits) or a Notion link");

/**
 * A Notion data source: pages that come into the filter are
 * items, once per time they come in. Ergando's own edits start nothing.
 */
export const NotionParams = z.strictObject({
  /** The internal integration's token: ${vault:<vault>/<entry>} or ${env:NAME} */
  token: SecretRef,
  /** The database or its data source: the ID or the link from Notion */
  database: NotionRef,
  /** Notion's filter object (e.g. {"property": "Status", "status": {"equals": "Ready"}}); without, every page */
  filter: z.record(z.string(), z.unknown()).optional(),
  /** Where a new source begins: with the pages that come into the filter from now on (default), or with all already in it */
  start: z.enum(["now", "all"]).default("now"),
  /** Pages one look delivers at most (default 10); the rest come with the next looks */
  max_pages: z.number().int().min(1).max(50).default(10),
});

/** The parameters of each source kind, for the trigger plugin manifests (triggers.kinds). */
export const SOURCE_PARAMS = {
  imap: ImapParams,
  fake: FakeParams,
  webhook: WebhookParams,
  cron: CronParams,
  manual: NoParams,
  smtp: SmtpParams,
  mailverse: MailverseParams,
  notion: NotionParams,
} as const;

const sourceBase = { name: Name, enabled: z.boolean().default(true) };

/** A connection with its access, e.g. a mailbox; triggers refer to it by name. */
export const Source = z.discriminatedUnion(
  "kind",
  [
    z.strictObject({ ...sourceBase, kind: z.literal("imap"), params: ImapParams }),
    z.strictObject({ ...sourceBase, kind: z.literal("fake"), params: FakeParams.default({ folder: "INBOX", start: "all" }) }),
    z.strictObject({ ...sourceBase, kind: z.literal("webhook"), params: WebhookParams.default({}) }),
    z.strictObject({ ...sourceBase, kind: z.literal("cron"), params: CronParams }),
    z.strictObject({ ...sourceBase, kind: z.literal("manual"), params: NoParams.default({}) }),
    z.strictObject({ ...sourceBase, kind: z.literal("smtp"), params: SmtpParams.default({}) }),
    z.strictObject({ ...sourceBase, kind: z.literal("mailverse"), params: MailverseParams }),
    z.strictObject({ ...sourceBase, kind: z.literal("notion"), params: NotionParams }),
  ],
  { error: "must be one of imap, fake, webhook, cron, manual, smtp, mailverse, notion" },
);

// ---------- Provider ----------

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "host.docker.internal"]);

/** US dollars per million tokens */
const Price = z.strictObject({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cache_write: z.number().nonnegative().optional(),
  cache_read: z.number().nonnegative().optional(),
});

/**
 * What a model of an OpenAI-compatible provider accepts. Claude models need no
 * entry: their rules come from Ergando's table and the Anthropic Models API, and
 * a name with "claude" in it gets cache breakpoints on its own.
 */
const ProviderModel = z.strictObject({
  /** Levels the model accepts as `reasoning_effort`; without it no effort is sent */
  effort: z.array(EffortLevel).min(1).max(10).optional(),
  /** Anthropic cache breakpoints (`cache_control`) on system prompt and history; without it on for names containing "claude" */
  cache_control: z.boolean().optional(),
});

/** A model connection: Anthropic Messages API or OpenAI-compatible. */
export const Provider = z.strictObject({
  name: Name,
  kind: z.enum(["anthropic", "openai"]),
  base_url: z.url({ protocol: /^https?$/ }).refine((u) => {
    const url = new URL(u);
    return url.protocol === "https:" || LOCAL_HOSTS.has(url.hostname);
  }, "https is required, plain http only for local endpoints"),
  /** Optional for local endpoints without a key (e.g. Ollama) */
  api_key: SecretRef.optional(),
  /** Prepended to model names, e.g. `anthropic/` for Requesty */
  model_prefix: z.string().max(100).optional(),
  /** At most 300 models each: a provider document stays well within the bound on an operation's input */
  prices: z.record(z.string().min(1).max(200), Price).refine((r) => Object.keys(r).length <= 300, "at most 300 models with prices").optional(),
  /** Per model: what it accepts (OpenAI-compatible providers) */
  models: z.record(z.string().min(1).max(200), ProviderModel).refine((r) => Object.keys(r).length <= 300, "at most 300 models").optional(),
  /** Another provider of the same kind to use when this one fails */
  fallback: Name.optional(),
  /**
   * The provider offers Anthropic's Message Batches API at its base URL: triggers on it may go
   * without hurry. Anthropic directly (api.anthropic.com) offers it without this; an OpenAI-compatible provider never
   */
  batch: z.boolean().optional(),
  /** What a turn answered through a batch costs of the price table, 0 to 1 (default 0.5: Anthropic's half price) */
  batch_discount: z.number().min(0).max(1).optional(),
});

// ---------- Types ----------

export type AgentInput = z.input<typeof Agent>;
export type Agent = z.output<typeof Agent>;
export type Trigger = z.output<typeof Trigger>;
export type Match = z.output<typeof Match>;
export type FastPath = z.output<typeof FastPath>;
export type Policy = z.output<typeof Policy>;
export type TriggerPolicy = z.output<typeof TriggerPolicy>;
export type ModelConfig = z.output<typeof ModelConfig>;
export type ModelOverride = z.output<typeof ModelOverride>;
export type Network = z.output<typeof Network>;
export type Restricted = z.output<typeof Restricted>;
export type Sandbox = z.output<typeof Sandbox>;
export type Budget = z.output<typeof Budget>;
export type SkillManifest = z.output<typeof SkillManifest>;
export type Source = z.output<typeof Source>;
export type Provider = z.output<typeof Provider>;
export type Price = z.output<typeof Price>;
