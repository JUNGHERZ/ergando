// The sandbox of an agent: a container of its own in which the agent runs
// scripts. SandboxProvider is the one interface the core uses; the provider
// `local` talks to a Docker of this machine (dev, single), the provider
// `runner` to the runner's API (split).

import type { Text } from "../i18n/said.js";

/**
 * `none`: no network at all; `allowlist`: only the egress proxy of the core, which lets the hosts of the run's
 * allow_hosts through; `public`: the internet, never Ergando's own network
 */
export type SandboxNetwork = "none" | "allowlist" | "public";
/** `agent`: one sandbox for all runs of the agent, kept between them; `run`: one per run, removed at its end */
export type SandboxScope = "agent" | "run";

/**
 * How the core chooses among several runners that may take a new sandbox: the least loaded one, the
 * first in order that is not full (the next one when it is), or each one in turn
 */
export type RunnerStrategy = "least_loaded" | "first_fit" | "round_robin";
export const RUNNER_STRATEGIES = ["least_loaded", "first_fit", "round_robin"] as const satisfies readonly RunnerStrategy[];

/** What a runner must offer: node, location and labels as its record names them, the architecture it reports */
export interface RunnerRequirements {
  node?: string;
  location?: string;
  arch?: string;
  /** Each of them */
  labels?: string[];
}

/**
 * Where a sandbox may run: runners by name (one is a fixed runner; for first_fit their order counts),
 * what they must offer, and how to choose among them; nothing set is any runner. Only the core's pool of runners
 * reads it, a runner never gets it.
 */
export interface SandboxPlacement {
  runners?: string[];
  requires?: RunnerRequirements;
  strategy?: RunnerStrategy;
}

/** What a sandbox is to be: its id, owner and limits (from the agent's `sandbox` and `policy.network`). */
export interface SandboxSpec {
  /** `agent-<name>` or `run-<run id>` */
  id: string;
  agent: string;
  scope: SandboxScope;
  /** The run of a sandbox with scope `run` */
  run?: string;
  /** An image the sandbox's Docker already has; without, Ergando's own (built on first use) */
  image?: string;
  cpus: number;
  memory_bytes: number;
  /** Processes and threads at once */
  pids: number;
  network: SandboxNetwork;
  /** A running sandbox without a command for this long is stopped; its files stay */
  idle_stop_ms: number;
  /**
   * With the network allowlist: the certificate (PEM) of Ergando's egress CA, which the sandbox trusts so that the
   * proxy can open HTTPS where it puts values in. Only the certificate, never its key.
   */
  egress_ca?: string;
  /** Which runners may take it; the pool of runners decides by it and leaves it out towards the runner */
  placement?: SandboxPlacement;
}

export interface SandboxInfo {
  id: string;
  agent: string;
  scope: SandboxScope;
  run?: string;
  state: "running" | "stopped";
  image: string;
  cpus: number;
  memory_bytes: number;
  pids: number;
  network: SandboxNetwork;
  idle_stop_ms: number;
  created_at: string;
  /** When a command last ended or began here (as far as this process knows: after a restart, its start) */
  last_used_at?: string;
  /** Commands running now */
  active: number;
  /**
   * With the network allowlist: host:port where the sandbox reaches the egress proxy, the relay on its
   * bridge's gateway or, in dev, the core through host.docker.internal; the core adds the run's token
   */
  egress_proxy?: string;
  /** The runner it lives on, as the core's pool of runners says */
  runner?: string;
}

export interface ExecOptions {
  /** Run by bash -c, as the user agent */
  command: string;
  /** Absolute; default /home/agent */
  cwd?: string;
  env?: Record<string, string>;
  /** Ended with everything it started after this long */
  timeout_ms: number;
  /** Aborted: the command ends at once, with everything it started */
  signal?: AbortSignal;
  /** Output as it comes, per stream, as text */
  onOutput?: (stream: "stdout" | "stderr", text: string) => void;
  /** How much of the end of each stream the result keeps (default 64 KiB) */
  keep_bytes?: number;
}

export interface ExecResult {
  /** null when the command never ran to an exit status */
  exit_code: number | null;
  /**
   * `exited`: on its own; `timeout`, `cancelled`: ended by Ergando; `memory`:
   * the kernel ended it at the memory limit; `disk`: Ergando ended it because
   * the sandboxes' disk fell below its floor
   */
  ended: "exited" | "timeout" | "cancelled" | "memory" | "disk";
  /** The end of each stream (keep_bytes) */
  stdout: string;
  stderr: string;
  /** How much each stream wrote in all */
  stdout_bytes: number;
  stderr_bytes: number;
  duration_ms: number;
}

export interface FileEntry {
  /** Below the listed directory */
  path: string;
  type: "file" | "dir" | "link" | "other";
  size: number;
  modified_at: string;
}

/** A file to write, or one read: its path below a directory, its content, and its mode */
export interface SandboxFile {
  path: string;
  content: Buffer;
  mode?: number;
}

export interface SandboxHealth {
  /** Commands can run (Docker answers, the image is there) */
  ready: boolean;
  docker: "ok" | "unreachable";
  image: "ready" | "building" | "missing" | "failed";
  detail?: string;
  /** Whether sandboxes may have the network allowlist here, and how firmly */
  egress?: EgressHealth;
  /** Whether sandboxes may have the public network here (an older runner does not say: unknown) */
  public?: boolean;
  /** The runner's version, as it says it */
  version?: string;
}

/**
 * What a provider has to do right now, for the choice among several runners: its sandboxes, the
 * commands running in them, and the machine's processors, memory and disk as the runner sees them (in a container
 * often the node's)
 */
export interface SandboxLoad {
  /** Sandboxes there, and how many of them run */
  sandboxes: number;
  running: number;
  /** Commands running now */
  commands: number;
  cpus: number;
  /** The load average of the last minute; 0 where the system has none */
  load1: number;
  memory_total_bytes: number;
  memory_free_bytes: number;
  /** The disk of the sandboxes' data, where it can be read */
  disk_total_bytes?: number;
  disk_free_bytes?: number;
  /** The machine's architecture as Docker names it: amd64, arm64, … */
  arch: string;
}

/** Node's name of the architecture as Docker and image registries say it */
export function dockerArch(arch: string = process.arch): string {
  return arch === "x64" ? "amd64" : arch === "ia32" ? "386" : arch === "arm" ? "arm" : arch;
}

/**
 * The network allowlist on a sandbox's Docker: `enforced` where Ergando sets iptables (runner, all), so
 * that the proxy is the only way out; `cooperative` in dev, where a program that ignores the proxy reaches the
 * internet; `off` with the reason
 */
export interface EgressHealth {
  state: "enforced" | "cooperative" | "off";
  /** Why: a text of the server's catalog, said in the caller's language (a runner before 0.7.3 sends German words) */
  reason?: Text;
}

/** Where a sandbox with the network allowlist finds the egress CA alone (NODE_EXTRA_CA_CERTS) and with the system's CAs */
export const EGRESS_CA_DIR = "/skills/.ergando";
export const EGRESS_CA_FILE = "/skills/.ergando/egress-ca.pem";
export const EGRESS_CA_BUNDLE = "/skills/.ergando/ca-bundle.pem";
/** The port of the relay on the gateway of the allowlist network (runner, all) */
export const EGRESS_RELAY_PORT = 3128;

/** What lies below a store's folder in the sandbox */
export type MemoryEntryType = "file" | "dir" | "link" | "other";

export interface MemoryEntry {
  /** Relative to the store's folder, as UTF-8; a name that is no UTF-8 comes as Latin-1 with its bytes in `raw` (Base64) */
  path: string;
  raw?: string;
  type: MemoryEntryType;
  size: number;
  /** Owner, group and mode (octal): `uid:gid:mode` */
  owner: string;
  /** A regular file's SHA-256, when it could be read */
  sha256?: string;
}

export interface MemoryListing {
  /** Whole: the listing ended well and nothing was cut off; otherwise nothing may be read from what is missing */
  complete: boolean;
  /** The folder's own `uid:gid:mode` (root's look only) */
  folder?: string;
  entries: MemoryEntry[];
}

/** /memory as a checkpoint sees it: one look, before it writes back or lays anything */
export interface MemorySurvey {
  /** /memory is root's with 0755: only then does a store to read stay read-only (`detail`: owner, mode, type) */
  root: { ok: boolean; detail: string };
  /** What lies directly under /memory besides .ergando: store folders and leftovers of earlier lays */
  top: Array<{ name: string; type: MemoryEntryType; owner: "root" | "agent" | "other" }>;
  /** The manifests under /memory/.ergando that are root's regular files, by store */
  manifests: Record<string, Buffer>;
  /** With `list`: every folder of the agent's under /memory, listed with hashes as the agent sees it */
  listed: Record<string, MemoryListing>;
  /** With `verify`: these stores as root sees them, with owners, modes and hashes */
  verified: Record<string, MemoryListing>;
}

/**
 * A change to a store's mirror:
 * - `lay-read`: the files root's and read-only in a folder laid anew beside the old one and swapped in, then checked
 * - `lay-write`: an empty folder of the agent's in place of the old one (the agent's own `update` fills it)
 * - `update`: in a folder of the agent's, as the agent: remove, then write, each path only while it holds what
 *   `expect` says (its hash, `-` for nothing, `?` for no regular file, `*` for whatever)
 * - `manifest`: root's manifest under /memory/.ergando written (null: removed)
 * - `remove`: the manifest and the folder go (also a leftover `.ergando-old-…` or `.ergando-new-…`)
 * The two lays remove the old manifest first: one that fails half-way leaves none behind.
 */
export type MemoryOp =
  | { op: "lay-read"; files: SandboxFile[] }
  | { op: "lay-write" }
  | { op: "update"; write: Array<{ path: string; content: Buffer; expect: string }>; remove: Array<{ path: string; raw?: string; expect: string }> }
  | { op: "manifest"; manifest: Buffer | null }
  | { op: "remove" };

export interface MemoryOpResult {
  /** update: what each path of it holds afterwards: its hash, `-` (nothing) or `?` (no regular file) */
  after?: Array<{ path: string; raw?: string; state: string }>;
}

/** A leftover of an earlier lay directly under /memory: an old folder moved away, a new one not swapped in */
export const MEMORY_LEFTOVER_RE = /^\.ergando-(?:old|new)-[0-9a-f]{12}$/;
/** The agent's user and group in the image (docker/sandbox/Dockerfile) */
export const SANDBOX_AGENT_UID = 1000;

/** A sandbox that does not exist (yet), or a path that is not there */
export class SandboxNotFound extends Error {}
/** A request the sandbox refuses: a path outside it, a file too large, a busy sandbox */
export class SandboxRefusal extends Error {}
/** No sandbox can run: Docker unreachable, the image failed, the runner down */
export class SandboxUnavailable extends Error {}

/**
 * The runner went away while a command ran: whether the command ended, and what it did, nobody knows. A
 * command with a network may have acted outside, so it is never simply run again.
 */
export class SandboxLost extends SandboxUnavailable {}

/**
 * An agent's sandbox whose runner is gone: deleted, no longer one the agent allows, or unreachable for
 * long. Its home lies there, so nothing moves it by itself: a human waits for the runner or resets the sandbox
 * (sandboxes.reset), and it starts anew on another runner.
 */
export class SandboxStranded extends SandboxUnavailable {
  constructor(
    message: string,
    readonly runner: string,
    readonly why: "deleted" | "not_allowed" | "unreachable",
  ) {
    super(message);
  }
}

/** No runner may take a new sandbox: none fits the agent's placement, or none of those offers its network */
export class SandboxNoRunner extends SandboxRefusal {}

export interface SandboxProvider {
  readonly kind: "local" | "runner";
  /** Creates the sandbox when it is missing (or differs from the spec, when it is idle), and starts it */
  ensure(spec: SandboxSpec): Promise<SandboxInfo>;
  /** A command in a running sandbox (a stopped one starts again) */
  exec(id: string, opts: ExecOptions): Promise<ExecResult>;
  /** Entries below an absolute directory, `depth` levels deep, as the agent sees them */
  files(id: string, dir: string, opts?: { depth?: number; limit?: number }): Promise<{ entries: FileEntry[]; truncated: boolean }>;
  /** A file's content, at most `max_bytes` of it */
  readFile(id: string, path: string, max_bytes: number): Promise<{ content: Buffer; size: number; truncated: boolean }>;
  /** Files into a directory, written as the agent: they are its own */
  writeFiles(id: string, dir: string, files: SandboxFile[]): Promise<void>;
  /**
   * The regular files below a directory, as the agent reads them, within limits; what did not fit is named.
   * With `files`: only these (relative, with the size they were listed at; one grown since is skipped).
   */
  collectFiles(
    id: string,
    dir: string,
    limits: { max_files: number; max_bytes: number },
    opts?: { files?: Array<{ path: string; size: number }> },
  ): Promise<{ files: SandboxFile[]; skipped: string[] }>;
  /** A skill bundle read-only under /skills/<name>; nothing happens when that version lies there already */
  stageSkill(id: string, name: string, version: number, files: SandboxFile[]): Promise<void>;
  /**
   * The memory under /memory, as a checkpoint sees it: /memory itself, its folders, the
   * manifests, the agent's folders listed with hashes as the agent (`list`), stores to read checked as root
   * (`verify`). Reads only; a listing it could not finish says so.
   */
  surveyMemory(id: string, opts: { list: boolean; verify?: string[] }): Promise<MemorySurvey>;
  /**
   * A change to the mirror of the store `name`: a store to read lies under /memory/<name>
   * root's and read-only, one to write as the agent's own; its manifest (what was mirrored) lies root's under
   * /memory/.ergando/<name>.json. Neither Docker nor root ever unpacks into a folder of the agent's.
   */
  stageMemory(id: string, name: string, op: MemoryOp): Promise<MemoryOpResult>;
  status(id: string): Promise<SandboxInfo | null>;
  list(filter?: { agent?: string }): Promise<SandboxInfo[]>;
  /** Stops a sandbox; its files stay. False when there is none */
  stop(id: string): Promise<boolean>;
  /** Removes a sandbox with its files. False when there is none */
  remove(id: string): Promise<boolean>;
  health(): Promise<SandboxHealth>;
  /** What it has to do right now; null when it cannot say (an older runner) */
  load?(): Promise<SandboxLoad | null>;
  /** Builds the image ahead of the first run (does not wait for it) */
  prepare(): void;
  close(): Promise<void>;
}

/** Where an agent's files live in its sandbox */
export const SANDBOX_HOME = "/home/agent";
export const SANDBOX_SKILLS = "/skills";
/** The memory stores an agent binds, mirrored, and what each mirror holds */
export const SANDBOX_MEMORY = "/memory";
export const MEMORY_MANIFESTS = "/memory/.ergando";

// A tenant other than the default one puts its id and a dot in front: `acme.agent-<name>`
const ID_RE = /^(?:[a-z](?:[a-z0-9]|-(?!-)){0,30}[a-z0-9]\.)?(agent|run)-[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/;

/**
 * A sandbox id as the core names them: `agent-<name>`, `agent-<name>--net` (public network), `agent-<name>--egress`
 * (allowlist) or `run-<run id>`, for a tenant other than the default one with `<tenant>.` in front
 */
export function isSandboxId(id: string): boolean {
  return ID_RE.test(id);
}

export function sandboxIdOf(scope: SandboxScope, agent: string, runId: string, network: SandboxNetwork = "none"): string {
  if (scope === "run") return `run-${runId}`;
  // An agent's sandbox with the public network is another one, with a home of its own: what a run without a network
  // leaves in a home never runs with one. Agent names have single hyphens only, so `--` is free.
  // The same holds for the network allowlist: its home sees placeholders and the egress CA, nothing else does
  if (network === "allowlist") return `agent-${agent}--egress`;
  return network === "public" ? `agent-${agent}--net` : `agent-${agent}`;
}
