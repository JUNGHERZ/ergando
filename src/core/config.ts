// Configuration: exclusively via environment variables (Docker-compatible).
// Secrets (API keys, IMAP password) NEVER end up in agents, sources or state.

import { EFFORTS, type Effort } from "../model/types.js";
import { isIP } from "node:net";
import { parseMasterKey } from "./secret-box.js";
import { RUNNER_STRATEGIES, type RunnerStrategy } from "../sandbox/types.js";

export interface AppConfig {
  mode: "fake" | "imap";
  dataDir: string;
  /** Seed data for the registry (demo/): sources and agents as YAML, a folder per language (en/, de/) */
  demoDir: string;
  /**
   * ERGANDO_DEMO_LANG: the language of the demo that fake mode seeds (since 0.11.7); unset: the language of the demo
   * the database already holds, else English (demoLanguage in src/scripts/seed-demo-registry.ts)
   */
  demoLang?: DemoLang;
  /** Store: MongoDB as a replica set (locally `npm run dev:mongo`, built into the container) */
  mongo: {
    /** MONGO_URI (default mongodb://127.0.0.1:27017/ergando?replicaSet=rs0) */
    uri: string;
    /** MONGO_DB: database if the URI names none (otherwise "ergando") */
    db?: string;
  };
  pollIntervalMs: number;
  /** ERGANDO_MAX_PARALLEL: runs worked at once in all (default 4) */
  maxParallel: number;
  /** Days an item stays in the inbox once its runs have ended (0: for ever) */
  inboxRetentionDays: number;
  maxEmailsPerRun: number;
  /** Health/stats/webhook HTTP port; 0 = off */
  httpPort: number;
  /** LLM backend: Requesty router (Anthropic-compatible), endpoint + key from ENV */
  llm: {
    /** API key (REQUESTY_API_KEY) */
    apiKey?: string;
    /** Base URL (without /v1/messages); default: Requesty */
    baseUrl: string;
    /** Default model (overridable per agent or trigger via model:) */
    model: string;
    /** Cap on output per model call (LLM_MAX_TOKENS, default 64000, streamed) */
    maxTokens: number;
    /** Thinking effort for models with adaptive thinking (LLM_EFFORT, default medium) */
    effort: Effort;
  };
  /**
   * ERGANDO_ASSISTANT: the assistant's model in the web UI as `<provider>/<model>`, or a model of
   * the default provider; empty: the default provider with LLM_MODEL
   */
  assistant: string;
  /** Fake mode: fill the mailbox with sample mails on first start */
  fakeSeedOnStart: boolean;
  smtp: {
    host: string;
    port: number;
    user: string;
    password: string;
    tls: boolean;
    /** Sender for forwards/escalation mails (default: SMTP_USER) */
    from: string;
  };
  /** Escalation notification by mail; empty = disabled */
  escalationNotifyTo: string;
  /** ERGANDO_PUBLIC_URL: where people reach Ergando, for the links in approval mails; empty: no such mails */
  publicUrl: string;
  /** ERGANDO_MASTER_KEY: the key that seals secrets at rest (the signing secrets of webhooks among them); null: not set */
  masterKey: Buffer | null;
  /**
   * ERGANDO_WEBHOOK_ALLOW_LOCAL: outgoing webhooks may go to http://localhost
   * (development and tests only); otherwise only https to public addresses.
   */
  webhookAllowLocal: boolean;
  /**
   * ERGANDO_MCP_ALLOW_LOCAL: external MCP servers and their authorization
   * servers may be reached over http and at localhost, 127.0.0.1 and [::1]
   * (development and tests only); otherwise only https to public addresses.
   */
  mcpAllowLocal: boolean;
  /**
   * ERGANDO_MCP_CIMD (default true): where an authorization server reads
   * client metadata documents, Ergando signs in with its own
   * (<ERGANDO_PUBLIC_URL>/oauth/mcp-client.json), as the MCP specification
   * prefers; false registers it by dynamic client registration instead, for
   * a document the authorization server cannot fetch or does not accept.
   */
  mcpCimd: boolean;
  /** API token for /api/* (Bearer). Empty = /api/* responds with 503. */
  apiToken: string;
  /**
   * ERGANDO_ADMIN_TOKEN: the token that manages the tenants (tenants.*) and reads their usage; it acts in
   * no tenant. Empty: no tenants can be managed.
   */
  adminToken: string;
  /**
   * ERGANDO_TRUST_PROXY: whose X-Forwarded-For Fastify believes, for the client's address that the
   * limits per address use: the number of proxies in front, or their addresses and networks; false: nobody's.
   */
  trustProxy: false | number | string[];
  /** Directory of the web UI (default ./ui) */
  uiDir: string;
  /** Webhook trigger enabled (POST /trigger/webhook/:name)? */
  webhookEnabled: boolean;
  /** The agents' sandboxes: where they run and the most one gets */
  sandbox: {
    /**
     * ERGANDO_MODE: `dev` (the Docker of this machine, default), `single` (the
     * inner dockerd of the one container), `split` (the runner)
     */
    mode: "dev" | "single" | "split";
    /** DOCKER_HOST for dev and single; empty: the usual sockets (dev), /var/run/docker.sock (single) */
    dockerHost: string;
    /** split: where the runner answers, and its token (RUNNER_URL, RUNNER_TOKEN) */
    runnerUrl: string;
    runnerToken: string;
    /** SANDBOX_MAX_CPUS, SANDBOX_MAX_MEMORY: the most a sandbox gets, whatever an agent asks for (default 2 and 4g) */
    maxCpus: number;
    maxMemoryBytes: number;
    /**
     * ERGANDO_RUNNER_STRATEGY: how a new sandbox chooses among the runners its agent allows, where the
     * agent says nothing: least_loaded (default), first_fit or round_robin
     */
    strategy: RunnerStrategy;
  };
  /**
   * The egress proxy of sandboxes with the network allowlist: its port (ERGANDO_EGRESS_PORT, default 8790)
   * and address (ERGANDO_EGRESS_HOST; default 0.0.0.0 in split, where the runner reaches it over the compose
   * network, 127.0.0.1 otherwise)
   */
  egress: {
    port: number;
    host: string;
  };
  /** Required token for webhook POSTs (Authorization: Bearer <token>) */
  webhookToken: string;
  /**
   * Mail that comes in by itself: Ergando's own SMTP receiver for sources of kind
   * smtp, and the size limit it shares with Mailverse's posts
   */
  inbound: {
    /** ERGANDO_INBOUND_SMTP_PORT: where the receiver listens (2525 in the container, published as 25); 0: off */
    smtpPort: number;
    /** ERGANDO_INBOUND_SMTP_HOST: the address it listens on (default 0.0.0.0) */
    smtpHost: string;
    /** ERGANDO_INBOUND_DOMAIN: the domain of smtp sources that name none of their own */
    domain: string;
    /**
     * A tenant other than the default one: its smtp sources live at <local part>@<tenant>.<domain> and
     * name no domain of their own (the receiver hands a mail only to the tenant its domain names)
     */
    ownDomain?: boolean;
    /** ERGANDO_INBOUND_HOSTNAME: the name the receiver greets with, the MX name its certificate is for (default: the domain) */
    hostname: string;
    /** ERGANDO_INBOUND_TLS_KEY, ERGANDO_INBOUND_TLS_CERT: files of the key and certificate; both set: STARTTLS */
    tlsKey: string;
    tlsCert: string;
    /** ERGANDO_INBOUND_MAX_SIZE: the largest mail taken, like 25m (default 25 MB) */
    maxBytes: number;
  };
}

function num(v: string | undefined, dflt: number): number {
  const n = Number(v);
  return Number.isFinite(n) && v !== undefined && v !== "" ? n : dflt;
}

/** A size like 512m or 4g in bytes; the default when unset or not a size */
function bytes(v: string | undefined, dflt: number): number {
  const m = /^(\d+(?:\.\d+)?)([kmg])$/i.exec((v ?? "").trim());
  if (!m) return dflt;
  return Math.round(Number(m[1]) * { k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2]!.toLowerCase() as "k" | "m" | "g"]);
}

/** A start token shorter than this is named at start and in /health */
export const START_TOKEN_MIN = 32;

/** Whether a start token is set but shorter than START_TOKEN_MIN characters */
export function startTokenShort(token: string): boolean {
  return token.length > 0 && token.length < START_TOKEN_MIN;
}

/** An entry of ERGANDO_TRUST_PROXY: an address, a network with its prefix length, or a name proxy-addr knows */
function trustEntry(entry: string): boolean {
  if (entry === "loopback" || entry === "linklocal" || entry === "uniquelocal") return true;
  const [address, bits, more] = entry.split("/");
  const family = isIP(address ?? "");
  if (more !== undefined || family === 0) return false;
  return bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= (family === 4 ? 32 : 128));
}

/**
 * ERGANDO_TRUST_PROXY: the number of proxies in front of Ergando (1 behind one Traefik), or their
 * addresses and networks, comma-separated (also loopback, linklocal, uniquelocal); unset or 0: nobody's
 * X-Forwarded-For counts. true would believe a header anyone can send and is refused, like anything else unclear.
 */
export function parseTrustProxy(raw: string | undefined, name = "ERGANDO_TRUST_PROXY"): false | number | string[] {
  const value = (raw ?? "").trim();
  if (value === "") return false;
  if (/^\d{1,2}$/.test(value)) return Number(value) === 0 ? false : Number(value);
  const entries = value.split(",").map((e) => e.trim()).filter(Boolean);
  const wrong = entries.find((e) => !trustEntry(e));
  if (wrong !== undefined || entries.length === 0) {
    throw new Error(
      `${name}: „${(wrong ?? value).slice(0, 60)}“ ist weder die Zahl der Proxys noch eine Adresse oder ein Netz (etwa 1, 10.0.0.0/8 oder loopback); true glaubt jedem und wird abgelehnt`,
    );
  }
  return entries;
}

/** ERGANDO_RUNNER_STRATEGY: unset or empty is least_loaded; anything unknown is refused, not guessed */
export function parseStrategy(raw: string | undefined): RunnerStrategy {
  const value = (raw ?? "").trim();
  if (value === "") return "least_loaded";
  if ((RUNNER_STRATEGIES as readonly string[]).includes(value)) return value as RunnerStrategy;
  throw new Error(`ERGANDO_RUNNER_STRATEGY: „${value.slice(0, 40)}“ ist keine Strategie (least_loaded, first_fit oder round_robin)`);
}

function bool(v: string | undefined, dflt: boolean): boolean {
  if (v === undefined || v === "") return dflt;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

/** The languages the demo comes in (demo/en/, demo/de/) */
export type DemoLang = "en" | "de";
export const DEMO_LANGS: readonly DemoLang[] = ["en", "de"];

/**
 * ERGANDO_DEMO_LANG: en or de, in any case; empty counts as not set. Another value stops the start in fake mode,
 * where it would seed a demo nobody asked for, and is of no account in imap mode, which seeds none.
 */
export function parseDemoLang(raw: string | undefined, mode: AppConfig["mode"]): DemoLang | undefined {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "") return undefined;
  if ((DEMO_LANGS as readonly string[]).includes(value)) return value as DemoLang;
  if (mode === "imap") return undefined;
  throw new Error(`ERGANDO_DEMO_LANG: „${value.slice(0, 20)}“ ist keine Sprache der Demo (en oder de)`);
}

/** Matches `npm run dev:mongo` and the built-in mongod in the container. */
export const DEFAULT_MONGO_URI = "mongodb://127.0.0.1:27017/ergando?replicaSet=rs0";

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const dataDir = env.DATA_DIR ?? "/data";
  const demoDir = env.DEMO_DIR ?? "./demo";
  const mode = (env.MODE ?? "fake") === "imap" ? "imap" : "fake";
  const demoLang = parseDemoLang(env.ERGANDO_DEMO_LANG, mode);

  // LLM backend: Requesty router (Anthropic-compatible Messages API).
  // LLM_API_KEY (or alias REQUESTY_API_KEY), LLM_BASE_URL (default: Requesty),
  // LLM_MODEL (default: claude-opus-5-5; overridable per agent/trigger via model:),
  // LLM_EFFORT (low | medium | high | xhigh | max, default medium).
  // Empty counts as not set: deploy/compose.split.yaml hands an unset one over as ""
  const llmApiKey = env.LLM_API_KEY || env.REQUESTY_API_KEY || undefined;
  const llmBaseUrl = (env.LLM_BASE_URL || "https://router.requesty.ai").replace(/\/+$/, "");
  const llmModel = env.LLM_MODEL || "claude-opus-5-5";
  const llmEffort: Effort = EFFORTS.includes(env.LLM_EFFORT as Effort) ? (env.LLM_EFFORT as Effort) : "medium";

  return {
    mode,
    dataDir,
    demoDir,
    ...(demoLang ? { demoLang } : {}),
    mongo: {
      uri: env.MONGO_URI || DEFAULT_MONGO_URI,
      ...(env.MONGO_DB ? { db: env.MONGO_DB } : {}),
    },
    pollIntervalMs: num(env.POLL_INTERVAL_MS, 30_000),
    maxParallel: Math.max(1, num(env.ERGANDO_MAX_PARALLEL, 4)),
    inboxRetentionDays: num(env.INBOX_RETENTION_DAYS, 30),
    maxEmailsPerRun: num(env.MAX_EMAILS_PER_RUN, 25),
    httpPort: num(env.HTTP_PORT, 8787),
    llm: {
      apiKey: llmApiKey,
      baseUrl: llmBaseUrl,
      model: llmModel,
      maxTokens: num(env.LLM_MAX_TOKENS, 64_000),
      effort: llmEffort,
    },
    assistant: (env.ERGANDO_ASSISTANT ?? "").trim(),
    fakeSeedOnStart: bool(env.FAKE_SEED_ON_START, true),
    smtp: {
      host: env.SMTP_HOST ?? "",
      port: num(env.SMTP_PORT, 587),
      user: env.SMTP_USER ?? "",
      password: env.SMTP_PASS ?? "",
      tls: bool(env.SMTP_TLS, true),
      // Empty counts as not set: the compose file hands an unset SMTP_FROM over as ""
      from: env.SMTP_FROM || env.SMTP_USER || "",
    },
    escalationNotifyTo: env.ESCALATION_NOTIFY_TO ?? "",
    publicUrl: (env.ERGANDO_PUBLIC_URL ?? "").trim().replace(/\/+$/, ""),
    masterKey: parseMasterKey(env.ERGANDO_MASTER_KEY),
    webhookAllowLocal: bool(env.ERGANDO_WEBHOOK_ALLOW_LOCAL, false),
    mcpAllowLocal: bool(env.ERGANDO_MCP_ALLOW_LOCAL, false),
    mcpCimd: bool(env.ERGANDO_MCP_CIMD, true),
    apiToken: env.API_TOKEN ?? "",
    adminToken: (env.ERGANDO_ADMIN_TOKEN ?? "").trim(),
    trustProxy: parseTrustProxy(env.ERGANDO_TRUST_PROXY),
    uiDir: env.UI_DIR ?? "./ui",
    webhookEnabled: bool(env.TRIGGER_WEBHOOK_ENABLED, false),
    webhookToken: env.WEBHOOK_TOKEN ?? "",
    sandbox: {
      mode: env.ERGANDO_MODE === "split" || env.ERGANDO_MODE === "single" ? env.ERGANDO_MODE : "dev",
      dockerHost: (env.DOCKER_HOST ?? "").trim(),
      runnerUrl: (env.RUNNER_URL ?? "").trim().replace(/\/+$/, ""),
      runnerToken: env.RUNNER_TOKEN ?? "",
      maxCpus: Math.max(0.1, num(env.SANDBOX_MAX_CPUS, 2)),
      maxMemoryBytes: bytes(env.SANDBOX_MAX_MEMORY, 4 * 1024 ** 3),
      strategy: parseStrategy(env.ERGANDO_RUNNER_STRATEGY),
    },
    egress: {
      port: Math.min(65_535, Math.max(0, Math.trunc(num(env.ERGANDO_EGRESS_PORT, 8790)))),
      host: (env.ERGANDO_EGRESS_HOST ?? "").trim() || (env.ERGANDO_MODE === "split" ? "0.0.0.0" : "127.0.0.1"),
    },
    inbound: inboundConfig(env),
  };
}

/** The SMTP receiver and the size limit of mail that comes in by itself */
function inboundConfig(env: NodeJS.ProcessEnv): AppConfig["inbound"] {
  const domain = (env.ERGANDO_INBOUND_DOMAIN ?? "").trim().toLowerCase();
  return {
    smtpPort: Math.min(65_535, Math.max(0, Math.trunc(num(env.ERGANDO_INBOUND_SMTP_PORT, 0)))),
    smtpHost: (env.ERGANDO_INBOUND_SMTP_HOST ?? "").trim() || "0.0.0.0",
    domain,
    hostname: (env.ERGANDO_INBOUND_HOSTNAME ?? "").trim().toLowerCase() || domain,
    tlsKey: (env.ERGANDO_INBOUND_TLS_KEY ?? "").trim(),
    tlsCert: (env.ERGANDO_INBOUND_TLS_CERT ?? "").trim(),
    maxBytes: Math.max(64 * 1024, bytes(env.ERGANDO_INBOUND_MAX_SIZE, 25 * 1024 ** 2)),
  };
}
