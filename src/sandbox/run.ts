// A run's sandbox: what the runner hands its sandbox tools.
// The first tool that needs it creates or starts the sandbox, lays the agent's
// skill bundles read-only under /skills and the item's files (mail attachments,
// a manual run's uploads) under the run's input folder. Every later call makes
// sure the sandbox still matches the agent as it is now (a narrower network
// applies at once). At the run's end the runner collects the output folder as
// the run's artifacts; a sandbox of scope `run` goes, and in the agent's the
// run's folder goes, so no later run reads another item's files. An agent's
// sandbox with the public network is another one than
// without, each with its own home. The memory stores the agent binds lie
// under /memory: mirrored when the sandbox opens, written back
// after each sandbox tool and at the run's end (src/sandbox/memory-mirror.ts).
// With the network allowlist a command gets the proxy variables
// with the run's token, the egress CA's paths and the placeholders of the
// entries the agent binds; the core's egress proxy does the rest.

import { randomBytes } from "node:crypto";
import { durationMs, type Sandbox as AgentSandbox } from "../registry/schema.js";
import { checkpointMemory, memoryBare, mirrorNotes, type MemoryMirrorData, type MemoryMirrorDeps } from "./memory-mirror.js";
import { TERMINAL } from "../core/run-log.js";
import type { StateStore } from "../core/store.js";
import { parseBytes } from "./paths.js";
import {
  SANDBOX_HOME,
  SandboxNotFound,
  SandboxRefusal,
  SandboxUnavailable,
  sandboxIdOf,
  type SandboxFile,
  type SandboxNetwork,
  type SandboxPlacement,
  type SandboxProvider,
  type SandboxSpec,
} from "./types.js";

/** What a sandbox gets when its agent says nothing (1 CPU, 1 GB, stopped after 10 minutes without a command) */
export const SANDBOX_DEFAULTS = { cpus: 1, memory: "1g", idle_stop: "10m", pids: 256 } as const;

/** The most a run leaves behind as artifacts: files and bytes */
export const ARTIFACT_LIMITS = { max_files: 100, max_bytes: 100 * 1024 * 1024 } as const;

/** The sandbox an agent's run uses: the agent's settings within the caps, the run's network */
export function sandboxSpecOf(opts: {
  agent: string;
  runId: string;
  sandbox?: AgentSandbox | undefined;
  network: SandboxNetwork;
  caps: { maxCpus: number; maxMemoryBytes: number };
  /** Where it may run: the trigger's effective placement */
  placement?: SandboxPlacement | undefined;
}): SandboxSpec {
  const sb = opts.sandbox;
  const scope = sb?.scope ?? "agent";
  return {
    id: sandboxIdOf(scope, opts.agent, opts.runId, opts.network),
    agent: opts.agent,
    scope,
    ...(scope === "run" ? { run: opts.runId } : {}),
    ...(sb?.image ? { image: sb.image } : {}),
    // Within the caps and above the floors: 0 would mean no limit to Docker
    cpus: Math.max(0.1, Math.min(sb?.cpus ?? SANDBOX_DEFAULTS.cpus, opts.caps.maxCpus)),
    memory_bytes: Math.max(64 * 1024 ** 2, Math.min(parseBytes(sb?.memory ?? SANDBOX_DEFAULTS.memory), opts.caps.maxMemoryBytes)),
    pids: SANDBOX_DEFAULTS.pids,
    network: opts.network,
    idle_stop_ms: durationMs(sb?.idle_stop ?? SANDBOX_DEFAULTS.idle_stop),
    ...(opts.placement ? { placement: opts.placement } : {}),
  };
}

/** Where a run works in its sandbox: its own folder below the agent's work folder */
export function runDirs(runId: string): { work: string; input: string; output: string } {
  const work = `${SANDBOX_HOME}/work/${runId}`;
  return { work, input: `${work}/input`, output: `${work}/output` };
}

/**
 * Where a thread of a run works: a folder of its own inside the run's, with its own output
 * folder; the run's input folder is its input too. The run's end takes the folders with it.
 */
export function threadDirs(runId: string, thread: string): { work: string; input: string; output: string } {
  const run = runDirs(runId);
  const work = `${run.work}/${thread}`;
  return { work, input: run.input, output: `${work}/output` };
}

/**
 * What a sandbox tool sees of its run's sandbox: the run's own (RunSandbox), or a thread's view of it
 * with the thread's folders and the same sandbox, staging, memory mirror and egress.
 */
export interface SandboxAccess {
  readonly dirs: { work: string; input: string; output: string };
  /** Whether a tool opened the sandbox in this run */
  readonly used: boolean;
  /** The network of the run's rights as last applied */
  readonly network: SandboxNetwork;
  open(): Promise<OpenSandbox>;
  /** What the run changed in its memory under /memory goes back; returns what the model reads */
  checkpoint(): Promise<string[]>;
}

export interface OpenSandbox {
  provider: SandboxProvider;
  id: string;
  network: SandboxNetwork;
  memory_bytes: number;
  dirs: { work: string; input: string; output: string };
  /** For every command: where the run's folders are */
  env: Record<string, string>;
}

export interface RunSandboxDeps {
  provider: SandboxProvider | null;
  /** Why there is no provider */
  reason: string | null;
  runId: string;
  /** The sandbox as things are now: the agent's settings, the run's network narrowed by the current rights */
  spec: () => Promise<SandboxSpec>;
  /** The agent's skill bundles with their files, as the run's snapshot names them */
  skills: () => Promise<Array<{ name: string; version: number; files: SandboxFile[] }>>;
  /** The item's files: mail attachments, a manual run's uploads */
  inputs: () => SandboxFile[];
  /**
   * Of these run ids, the ones this database knows to have ended (endedRuns): their folders in an agent's
   * sandbox go. A run it does not know may be another installation's on the same Docker, alive.
   */
  ended?: (runIds: string[]) => Promise<Set<string>>;
  /** The memory stores of the run: mirrored under /memory and written back */
  memory?: MemoryMirrorDeps;
  /** With the network allowlist: the run's side of the egress proxy */
  egress?: {
    /** Why sandboxes with the network allowlist cannot run from this process, or null */
    unavailable: () => string | null;
    /** A command's variables: the proxy with the run's token at `address`, the CA (when laid), the placeholders */
    env: (address: string, withCa: boolean) => Promise<Record<string, string>>;
  };
  log?: (line: string) => void;
}

/** A run id as the folders under work/ are named (UUIDv7) */
const RUN_DIR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class RunSandbox implements SandboxAccess {
  readonly dirs: { work: string; input: string; output: string };
  /** Whether a tool opened it in this run (its output is collected at the end) */
  used = false;
  /** The network of the run's rights as the runner last applied them (a send-like command over a public network happens at most once) */
  network: SandboxNetwork = "none";
  private staged: Promise<void> | null = null;
  /** The sandbox the staging went to: another one, or the same made anew, is staged again */
  private stagedFor: string | null = null;
  private lastId: string | null = null;
  private lastScope: SandboxSpec["scope"] | null = null;
  /** Agent sandboxes whose folders of ended runs were tidied in this run */
  private readonly tidied = new Set<string>();
  /** What the memory's checkpoint at opening said, for the tool that opened the sandbox */
  private pendingNotes: string[] = [];
  /** Checkpoints one after the other: the threads of a run share its memory mirror */
  private checkpointing: Promise<unknown> = Promise.resolve();
  /** The threads that opened the sandbox: their output folders are collected too */
  private readonly threads = new Set<string>();

  constructor(private readonly d: RunSandboxDeps) {
    this.dirs = runDirs(d.runId);
  }

  /** The run's sandbox, ready to work in */
  async open(): Promise<OpenSandbox> {
    const provider = this.d.provider;
    if (!provider) throw new SandboxUnavailable(this.d.reason ?? "keine Sandbox eingerichtet");
    const spec = await this.d.spec();
    // The network allowlist only where the proxy listens: refused before the sandbox is made, not after
    if (spec.network === "allowlist") {
      const why = this.d.egress ? this.d.egress.unavailable() : "kein Egress-Proxy in diesem Prozess";
      if (why) throw new SandboxRefusal(`Kein Netz allowlist: ${why}`);
    }
    const info = await provider.ensure(spec);
    this.used = true;
    this.lastId = spec.id;
    this.lastScope = spec.scope;
    const key = `${spec.id}@${info.created_at}`;
    if (this.stagedFor !== key) {
      this.stagedFor = key;
      this.staged = null;
    }
    this.staged ??= this.stage(provider, spec).catch((err: unknown) => {
      this.staged = null;
      this.stagedFor = null;
      throw err;
    });
    await this.staged;
    // The proxy, the CA and the placeholders; the run's own variables after them, so none stands in for one
    let egress: Record<string, string> = {};
    if (spec.network === "allowlist") {
      if (!info.egress_proxy) throw new SandboxRefusal("Kein Netz allowlist: Der Sandbox-Anbieter nennt keinen Weg zum Egress-Proxy.");
      egress = await this.d.egress!.env(info.egress_proxy, Boolean(spec.egress_ca));
    }
    return {
      provider,
      id: spec.id,
      network: spec.network,
      memory_bytes: spec.memory_bytes,
      dirs: this.dirs,
      env: { ...egress, RUN_ID: this.d.runId, WORK_DIR: this.dirs.work, INPUT_DIR: this.dirs.input, OUTPUT_DIR: this.dirs.output },
    };
  }

  private async stage(provider: SandboxProvider, spec: SandboxSpec): Promise<void> {
    const id = spec.id;
    if (spec.scope === "agent" && !this.tidied.has(id)) {
      this.tidied.add(id);
      await this.tidy(provider, id).catch((err: unknown) => this.d.log?.(`Sandbox ${id}: alte Lauf-Ordner nicht aufgeräumt: ${err instanceof Error ? err.message : String(err)}`));
    }
    for (const skill of await this.d.skills()) await provider.stageSkill(id, skill.name, skill.version, skill.files);
    // The memory: what an earlier run left unsaved goes back first, then the mirror holds what the memory holds
    this.pendingNotes.push(...(await this.mirror(provider, id, true)));
    try {
      await provider.writeFiles(id, this.dirs.input, this.d.inputs());
    } catch (err) {
      // Names of attachments come from outside: the model reads no tar error with them
      this.d.log?.(`Sandbox ${id}: Dateien des Auftrags nicht abgelegt: ${err instanceof Error ? err.message : String(err)}`);
      throw new SandboxRefusal("Die Dateien des Auftrags ließen sich nicht in die Sandbox legen.");
    }
    await provider.writeFiles(id, this.dirs.output, []);
  }

  /**
   * The folders of ended runs in an agent's sandbox (a run before 0.4.6, a worker that died): they go.
   * Only those this database knows to have ended (as for the run sandboxes in removeEndedRunSandboxes):
   * the agent's sandbox is shared by every installation on the same Docker that has an agent of its name.
   */
  private async tidy(provider: SandboxProvider, id: string): Promise<void> {
    if (!this.d.ended) return;
    let listed;
    try {
      listed = await provider.files(id, `${SANDBOX_HOME}/work`, { depth: 1, limit: 5_000 });
    } catch {
      return;
    }
    const others = listed.entries.filter((e) => e.type === "dir" && RUN_DIR_RE.test(e.path) && e.path !== this.d.runId).map((e) => e.path);
    if (others.length === 0) return;
    const gone = [...(await this.d.ended(others))];
    for (let i = 0; i < gone.length; i += 100) {
      const paths = gone.slice(i, i + 100).map((r) => `'${SANDBOX_HOME}/work/${r}'`).join(" ");
      await provider.exec(id, { command: `/bin/rm -rf -- ${paths}`, timeout_ms: 120_000 });
    }
  }

  /** A run resumed after a crash that had used its sandbox: its end collects and discards like one that opened it */
  markUsed(): void {
    this.used = true;
  }

  /**
   * One checkpoint of the memory; a failure says so in the log (with why) and
   * to the model (without: the reason may carry names from the sandbox), and
   * changes nothing. Nothing bound, and nothing under /memory as far as this
   * process knows: no command at all (an agent without memory). A store taken
   * away still goes, the sandbox is not bare until it went.
   */
  private async mirror(provider: SandboxProvider, id: string, fresh = false): Promise<string[]> {
    const memory = this.d.memory;
    if (!memory) return [];
    if (!fresh && memory.bindings().length === 0 && memoryBare(provider, id)) return [];
    let data: MemoryMirrorData;
    try {
      data = await checkpointMemory(provider, id, memory, { fresh });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.d.log?.(`Sandbox ${id}: Gedächtnis nicht abgeglichen: ${message}`);
      data = { written: [], conflicts: [], refused: [], error: message.slice(0, 500) };
      // Into the run's log when the run has stores; one without any is not burdened with a mirror it does not use
      if (memory.bindings().length > 0) await memory.record?.(data).catch(() => undefined);
    }
    // A run without any store is not told of a mirror it does not use (what it had not saved stays a conflict, and that it hears)
    if (memory.bindings().length === 0) data = { written: data.written, conflicts: data.conflicts, refused: data.refused };
    return mirrorNotes(data, randomBytes(6).toString("hex"));
  }

  /**
   * After a sandbox tool and at the run's end: what the run
   * changed in its memory stores goes back as new versions, and the mirror
   * holds what the memory holds now. Returns what the model is to read.
   */
  async checkpoint(): Promise<string[]> {
    const notes = this.pendingNotes;
    this.pendingNotes = [];
    if (!this.used || !this.d.provider || !this.d.memory) return notes;
    const provider = this.d.provider;
    // One at a time: two checkpoints of the same mirror at once would each write back what the other did
    const turn = this.checkpointing.then(async () => {
      const { id } = await this.target();
      return [...notes, ...(await this.mirror(provider, id))];
    });
    this.checkpointing = turn.catch(() => undefined);
    return turn;
  }

  /**
   * A thread's view of the run's sandbox: the same sandbox, staging, memory mirror and egress,
   * with the thread's own folder as its working folder and its own output folder; the run's input folder is its
   * input. `skills` are the bundles of an agent whose role the thread borrows, laid under /skills beside the run's.
   */
  thread(thread: string, skills: () => Promise<Array<{ name: string; version: number; files: SandboxFile[] }>> = async () => []): SandboxAccess {
    const dirs = threadDirs(this.d.runId, thread);
    const run = this;
    let laidFor: string | null = null;
    let laying: Promise<void> | null = null;
    return {
      dirs,
      get used() {
        return run.used;
      },
      get network() {
        return run.network;
      },
      async open(): Promise<OpenSandbox> {
        const box = await run.open();
        run.threads.add(thread);
        // Its folders and the borrowed bundles, once per sandbox (another one after a narrower network is laid anew)
        if (laidFor !== box.id) {
          laidFor = box.id;
          laying = (async () => {
            for (const skill of await skills()) await box.provider.stageSkill(box.id, skill.name, skill.version, skill.files);
            await box.provider.writeFiles(box.id, dirs.output, []);
            // input/ in its folder is the run's, so a relative input/ reads as in the run's own folder
            await box.provider.exec(box.id, { command: 'ln -sfn -- ../input "$THREAD_WORK_DIR/input"', env: { THREAD_WORK_DIR: dirs.work }, timeout_ms: 15_000 });
          })().catch((err: unknown) => {
            laidFor = null;
            throw err;
          });
        }
        await laying;
        return { ...box, dirs, env: { ...box.env, THREAD_ID: thread, WORK_DIR: dirs.work, INPUT_DIR: dirs.input, OUTPUT_DIR: dirs.output } };
      },
      checkpoint: () => run.checkpoint(),
    };
  }

  /** The sandbox's id and scope: as last opened, or as the spec says now */
  private async target(): Promise<{ id: string; scope: SandboxSpec["scope"] }> {
    if (this.lastId && this.lastScope) return { id: this.lastId, scope: this.lastScope };
    const spec = await this.d.spec();
    return { id: spec.id, scope: spec.scope };
  }

  /**
   * At the run's end: the files of its output folder, within the limits, and those of its threads' output
   * folders under the thread's name (t1/report.xlsx), within what the limits leave. A thread's
   * file whose name the run's own output already has is named as skipped.
   */
  async collect(threads: readonly string[] = []): Promise<{ files: SandboxFile[]; skipped: string[] } | null> {
    if (!this.used || !this.d.provider) return null;
    const { id } = await this.target();
    if (!(await this.d.provider.status(id))) return null;
    const got = await this.d.provider.collectFiles(id, this.dirs.output, ARTIFACT_LIMITS);
    const files = [...got.files];
    const skipped = [...got.skipped];
    const names = new Set(files.map((f) => f.path));
    let bytes = files.reduce((n, f) => n + f.content.length, 0);
    for (const thread of [...new Set([...threads, ...this.threads])].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))) {
      const left = { max_files: ARTIFACT_LIMITS.max_files - files.length, max_bytes: ARTIFACT_LIMITS.max_bytes - bytes };
      let part: { files: SandboxFile[]; skipped: string[] };
      try {
        part = left.max_files > 0 && left.max_bytes > 0 ? await this.d.provider.collectFiles(id, threadDirs(this.d.runId, thread).output, left) : { files: [], skipped: [`${thread}/`] };
      } catch (err) {
        // A thread that never made its folder has nothing to give
        if (err instanceof SandboxNotFound) continue;
        throw err;
      }
      for (const f of part.files) {
        const path = `${thread}/${f.path}`;
        if (names.has(path)) {
          skipped.push(path);
          continue;
        }
        names.add(path);
        files.push({ ...f, path });
        bytes += f.content.length;
      }
      skipped.push(...part.skipped.map((p) => (p.startsWith(`${thread}/`) ? p : `${thread}/${p}`)));
    }
    return { files, skipped };
  }

  /** After the run: a sandbox of its own goes with it; in the agent's, the run's folder goes */
  async discard(): Promise<void> {
    if (!this.used || !this.d.provider) return;
    const { id, scope } = await this.target();
    if (scope === "run") {
      await this.d.provider.remove(id);
      return;
    }
    if (!(await this.d.provider.status(id))) return;
    await this.d.provider.exec(id, { command: `/bin/rm -rf -- '${this.dirs.work}'`, timeout_ms: 120_000 });
  }
}

/**
 * Sandboxes of runs that have ended without taking theirs along (a worker that
 * died, a run ended by another process): removed once no command runs in them.
 * A run that sleeps keeps its sandbox. Returns the ids removed.
 *
 * Only runs this database knows to have ended: a sandbox whose run it does not
 * know may belong to another installation on the same Docker (two daemons in
 * `dev` share its instance), whose live run would lose its files. Runs are
 * never deleted, so an own sandbox is not left behind this way.
 */
export async function removeEndedRunSandboxes(provider: SandboxProvider, store: Pick<StateStore, "getRun">): Promise<string[]> {
  const removed: string[] = [];
  for (const s of await provider.list()) {
    if (s.scope !== "run" || !s.run || s.active > 0) continue;
    if (!(await endedRuns(store, [s.run])).has(s.run)) continue;
    if (await provider.remove(s.id)) removed.push(s.id);
  }
  return removed;
}

/**
 * Of these run ids, the ones this database knows to have ended. A run it does
 * not know is never counted as ended: it may be another installation's on the
 * same Docker, alive (for run sandboxes as for the run folders in an agent's
 * sandbox). Runs are never deleted, so an own run is not missed this way.
 */
export async function endedRuns(store: Pick<StateStore, "getRun">, runIds: readonly string[]): Promise<Set<string>> {
  const ended = new Set<string>();
  for (const id of runIds) {
    const run = await store.getRun(id);
    if (run && TERMINAL.has(run.status)) ended.add(id);
  }
  return ended;
}
