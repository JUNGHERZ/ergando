// A sandbox provider for tests without Docker: sandboxes as maps of files,
// commands answered by a function the test sets. The real engine has tests of
// its own against Docker (src/sandbox/engine.test.ts).

import { createHash } from "node:crypto";
import { posix } from "node:path";
import {
  SandboxNotFound,
  SandboxRefusal,
  type EgressHealth,
  type ExecOptions,
  type ExecResult,
  type FileEntry,
  type MemoryEntry,
  type MemoryListing,
  type MemoryOp,
  type MemoryOpResult,
  type MemorySurvey,
  type SandboxFile,
  type SandboxHealth,
  type SandboxInfo,
  type SandboxLoad,
  type SandboxProvider,
  type SandboxSpec,
} from "../sandbox/types.js";

export interface FakeBox {
  spec: SandboxSpec;
  state: "running" | "stopped";
  created_at: string;
  /** Absolute path → content */
  files: Map<string, Buffer>;
  /** Skill name → staged version */
  skills: Map<string, number>;
  /** Folders directly under /memory: a store to read is root's, one to write the agent's */
  memory: Map<string, "root" | "agent">;
  /** Entries that are no regular file (a link, a FIFO), by absolute path */
  special: Map<string, "link" | "other">;
}

const hashOf = (c: Buffer): string => createHash("sha256").update(c).digest("hex");
const byPath = <T extends { path: string }>(a: T, b: T): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** What a command does in the fake: its output and exit; `wait` lets a test hold it until aborted */
export type FakeExec = (box: FakeBox, opts: ExecOptions) => Promise<Partial<ExecResult>> | Partial<ExecResult>;

export class FakeSandboxes implements SandboxProvider {
  readonly kind = "local" as const;
  readonly boxes = new Map<string, FakeBox>();
  /** Every command, in order */
  readonly commands: Array<{ id: string; command: string; cwd?: string; env?: Record<string, string> }> = [];
  ready = true;
  handler: FakeExec = () => ({ exit_code: 0 });
  /** Commands running per sandbox, as a test says (a checkpoint waits for none of them, it defers) */
  readonly active = new Map<string, number>();
  /** What /memory is (`uid mode type`); anything but "0 755 directory" and no store is laid */
  memoryRoot = "0 755 directory";
  /** Stores whose listing comes back incomplete (a folder find could not read, a listing cut off) */
  readonly incomplete = new Set<string>();
  /** Files (absolute) the look cannot hash, and files the collect leaves out */
  readonly unhashed = new Set<string>();
  readonly collectSkip = new Set<string>();
  /** Runs when an update begins, after the look: what another command does meanwhile */
  beforeUpdate: ((box: FakeBox, store: string) => void) | null = null;
  /** A failure for a change to the memory: before it (nothing done), or after it (done, but the answer was lost) */
  failMemory: ((op: MemoryOp["op"], name: string) => Error | undefined) | null = null;
  failMemoryAfter: ((op: MemoryOp["op"], name: string) => Error | undefined) | null = null;
  /** Every look and change at /memory, in order */
  readonly memoryLog: Array<{ id: string; op: MemoryOp["op"] | "survey" | "collect"; name: string }> = [];
  /** Where sandboxes with the network allowlist reach the egress proxy: a test sets its proxy's address */
  egressProxy: string | null = null;
  /** What health says of the network allowlist when a test sets it; otherwise enforced once egressProxy is set */
  egressHealth: EgressHealth | null = null;

  private box(id: string): FakeBox {
    const box = this.boxes.get(id);
    if (!box) throw new SandboxNotFound(`Die Sandbox ${id} gibt es nicht`);
    box.state = "running";
    return box;
  }

  private infoOf(box: FakeBox): SandboxInfo {
    const s = box.spec;
    return {
      id: s.id,
      agent: s.agent,
      scope: s.scope,
      ...(s.run ? { run: s.run } : {}),
      state: box.state,
      image: s.image ?? "ergando-sandbox:fake",
      cpus: s.cpus,
      memory_bytes: s.memory_bytes,
      pids: s.pids,
      network: s.network,
      idle_stop_ms: s.idle_stop_ms,
      created_at: box.created_at,
      active: this.active.get(s.id) ?? 0,
      ...(s.network === "allowlist" && this.egressProxy ? { egress_proxy: this.egressProxy } : {}),
    };
  }

  async ensure(spec: SandboxSpec): Promise<SandboxInfo> {
    const box = this.boxes.get(spec.id);
    if (box) {
      box.spec = spec;
      box.state = "running";
      return this.infoOf(box);
    }
    const fresh: FakeBox = { spec, state: "running", created_at: new Date().toISOString(), files: new Map(), skills: new Map(), memory: new Map(), special: new Map() };
    this.boxes.set(spec.id, fresh);
    return this.infoOf(fresh);
  }

  async exec(id: string, opts: ExecOptions): Promise<ExecResult> {
    const box = this.box(id);
    this.commands.push({ id, command: opts.command, ...(opts.cwd ? { cwd: opts.cwd } : {}), ...(opts.env ? { env: opts.env } : {}) });
    const started = Date.now();
    // Ergando's own removal of run folders: done here, the test's handler never sees it
    const rm = /^\/bin\/rm -rf -- (.+)$/.exec(opts.command);
    if (rm) {
      for (const [, path] of rm[1]!.matchAll(/'([^']+)'/g)) {
        for (const key of [...box.files.keys()]) if (key === path || key.startsWith(`${path}/`)) box.files.delete(key);
      }
      return { exit_code: 0, ended: "exited", stdout: "", stderr: "", stdout_bytes: 0, stderr_bytes: 0, duration_ms: 0 };
    }
    const out = await this.handler(box, opts);
    if (out.stdout) opts.onOutput?.("stdout", out.stdout);
    if (out.stderr) opts.onOutput?.("stderr", out.stderr);
    return {
      exit_code: out.exit_code === undefined ? 0 : out.exit_code,
      ended: out.ended ?? "exited",
      stdout: out.stdout ?? "",
      stderr: out.stderr ?? "",
      stdout_bytes: Buffer.byteLength(out.stdout ?? ""),
      stderr_bytes: Buffer.byteLength(out.stderr ?? ""),
      duration_ms: out.duration_ms ?? Date.now() - started,
    };
  }

  async files(id: string, dir: string, opts: { depth?: number; limit?: number } = {}): Promise<{ entries: FileEntry[]; truncated: boolean }> {
    const box = this.box(id);
    const depth = opts.depth ?? 1;
    const prefix = `${dir}/`;
    const entries = new Map<string, FileEntry>();
    let found = false;
    for (const [path, content] of box.files) {
      if (!path.startsWith(prefix)) continue;
      found = true;
      const rel = path.slice(prefix.length).split("/");
      for (let i = 1; i <= Math.min(rel.length, depth); i++) {
        const p = rel.slice(0, i).join("/");
        const isFile = i === rel.length;
        if (!entries.has(p)) entries.set(p, { path: p, type: isFile ? "file" : "dir", size: isFile ? content.length : 0, modified_at: new Date(0).toISOString() });
      }
    }
    if (!found && ![...box.files.keys()].some((p) => p === dir)) {
      if (dir !== "/home/agent") throw new SandboxNotFound(`${dir} gibt es nicht`);
    }
    const list = [...entries.values()].sort((a, b) => a.path.localeCompare(b.path));
    const limit = opts.limit ?? 500;
    return { entries: list.slice(0, limit), truncated: list.length > limit };
  }

  async readFile(id: string, path: string, max_bytes: number): Promise<{ content: Buffer; size: number; truncated: boolean }> {
    const content = this.box(id).files.get(path);
    if (!content) throw new SandboxNotFound(`${path} gibt es nicht`);
    return { content: content.subarray(0, max_bytes), size: content.length, truncated: content.length > max_bytes };
  }

  async writeFiles(id: string, dir: string, files: SandboxFile[]): Promise<void> {
    const box = this.box(id);
    for (const f of files) {
      if (f.path.startsWith("/") || f.path.split("/").includes("..")) throw new SandboxRefusal(`Kein gültiger Dateiname: ${f.path}`);
      const target = posix.join(dir, f.path);
      // Under /memory the agent writes only into a store to write: /memory, .ergando and a store to read are root's
      const store = /^\/memory\/([^/]+)\//.exec(`${target}`)?.[1];
      if (target.startsWith("/memory/") && (!store || box.memory.get(store) !== "agent")) throw new SandboxRefusal(`Keine Berechtigung: ${target}`);
      box.files.set(target, f.content);
    }
  }

  async collectFiles(
    id: string,
    dir: string,
    limits: { max_files: number; max_bytes: number },
    opts: { files?: Array<{ path: string; size: number }> } = {},
  ): Promise<{ files: SandboxFile[]; skipped: string[] }> {
    const box = this.box(id);
    const files: SandboxFile[] = [];
    const skipped: string[] = [];
    let total = 0;
    if (opts.files) {
      this.memoryLog.push({ id, op: "collect", name: dir });
      for (const f of opts.files) {
        const abs = `${dir}/${f.path}`;
        const content = box.files.get(abs);
        if (!content || box.special.has(abs) || this.collectSkip.has(abs) || content.length > f.size || files.length >= limits.max_files || total + content.length > limits.max_bytes) {
          skipped.push(f.path);
          continue;
        }
        files.push({ path: f.path, content });
        total += content.length;
      }
      return { files, skipped };
    }
    for (const [path, content] of [...box.files].sort(([a], [b]) => a.localeCompare(b))) {
      if (!path.startsWith(`${dir}/`)) continue;
      const rel = path.slice(dir.length + 1);
      if (files.length < limits.max_files && total + content.length <= limits.max_bytes) {
        files.push({ path: rel, content });
        total += content.length;
      } else skipped.push(rel);
    }
    return { files, skipped };
  }

  async stageSkill(id: string, name: string, version: number, files: SandboxFile[]): Promise<void> {
    const box = this.box(id);
    if (box.skills.get(name) === version) return;
    for (const key of [...box.files.keys()]) if (key.startsWith(`/skills/${name}/`)) box.files.delete(key);
    for (const f of files) box.files.set(`/skills/${name}/${f.path}`, f.content);
    box.skills.set(name, version);
  }

  /** Stores to read as the fake keeps them (`<id>:<store>`): writing into them fails, as for the agent in a real sandbox */
  readonly readOnly = new Set<string>();

  /** A store's folder as find lists it: hidden names once and not below them (the agent's look), with hashes */
  private listing(box: FakeBox, name: string, asRoot: boolean): MemoryListing {
    const dir = `/memory/${name}/`;
    const root = box.memory.get(name) === "root";
    const entries = new Map<string, MemoryEntry>();
    for (const [abs, content] of box.files) {
      if (!abs.startsWith(dir)) continue;
      const parts = abs.slice(dir.length).split("/");
      const hidden = asRoot ? -1 : parts.findIndex((p) => p.startsWith("."));
      const stop = hidden === -1 ? parts.length : hidden + 1;
      for (let i = 1; i <= stop; i++) {
        const path = parts.slice(0, i).join("/");
        if (entries.has(path)) continue;
        const file = i === parts.length;
        const special = box.special.get(`${dir}${path}`);
        const type = special ?? (file ? "file" : "dir");
        entries.set(path, {
          path,
          type,
          size: file ? content.length : 0,
          owner: root ? (type === "dir" ? "0:0:555" : "0:0:444") : type === "dir" ? "1000:1000:755" : "1000:1000:644",
          ...(type === "file" && !this.unhashed.has(abs) ? { sha256: hashOf(content) } : {}),
        });
      }
    }
    for (const [abs, kind] of box.special) {
      if (!abs.startsWith(dir) || entries.has(abs.slice(dir.length))) continue;
      entries.set(abs.slice(dir.length), { path: abs.slice(dir.length), type: kind, size: 0, owner: "1000:1000:777" });
    }
    return { complete: !this.incomplete.has(name), ...(asRoot ? { folder: root ? "0:0:555" : "1000:1000:755" } : {}), entries: [...entries.values()].sort(byPath) };
  }

  async surveyMemory(id: string, opts: { list: boolean; verify?: string[] }): Promise<MemorySurvey> {
    const box = this.box(id);
    this.memoryLog.push({ id, op: "survey", name: "" });
    const survey: MemorySurvey = { root: { ok: this.memoryRoot === "0 755 directory", detail: this.memoryRoot }, top: [], manifests: {}, listed: {}, verified: {} };
    if (!survey.root.ok) return survey;
    for (const [name, owner] of box.memory) survey.top.push({ name, type: "dir", owner });
    for (const [path, content] of box.files) {
      const m = /^\/memory\/\.ergando\/([^/]+)\.json$/.exec(path);
      if (m) survey.manifests[m[1]!] = content;
    }
    if (opts.list) for (const [name, owner] of box.memory) if (owner === "agent") survey.listed[name] = this.listing(box, name, false);
    for (const name of opts.verify ?? []) survey.verified[name] = box.memory.has(name) ? this.listing(box, name, true) : { complete: false, entries: [] };
    return survey;
  }

  async stageMemory(id: string, name: string, op: MemoryOp): Promise<MemoryOpResult> {
    const box = this.box(id);
    this.memoryLog.push({ id, op: op.op, name });
    const failure = this.failMemory?.(op.op, name);
    if (failure) throw failure;
    const result = this.changeMemory(id, box, name, op);
    const late = this.failMemoryAfter?.(op.op, name);
    if (late) throw late;
    return result;
  }

  private changeMemory(id: string, box: FakeBox, name: string, op: MemoryOp): MemoryOpResult {
    const dir = `/memory/${name}/`;
    const meta = `/memory/.ergando/${name}.json`;
    const clear = (): void => {
      for (const k of [...box.files.keys()]) if (k.startsWith(dir)) box.files.delete(k);
      for (const k of [...box.special.keys()]) if (k.startsWith(dir)) box.special.delete(k);
    };
    switch (op.op) {
      case "manifest":
        if (op.manifest) box.files.set(meta, op.manifest);
        else box.files.delete(meta);
        return {};
      case "remove":
        box.files.delete(meta);
        clear();
        box.memory.delete(name);
        this.readOnly.delete(`${id}:${name}`);
        return {};
      case "lay-read":
        box.files.delete(meta);
        clear();
        box.memory.set(name, "root");
        this.readOnly.add(`${id}:${name}`);
        for (const f of op.files) box.files.set(`${dir}${f.path}`, f.content);
        return {};
      case "lay-write":
        box.files.delete(meta);
        clear();
        box.memory.set(name, "agent");
        this.readOnly.delete(`${id}:${name}`);
        return {};
      case "update": {
        if (box.memory.get(name) !== "agent") throw new SandboxRefusal(`kein Ordner des Agenten: /memory/${name}`);
        this.beforeUpdate?.(box, name);
        const state = (rel: string): string => {
          const abs = `${dir}${rel}`;
          if (box.special.has(abs)) return "?";
          const c = box.files.get(abs);
          if (c) return hashOf(c);
          return [...box.files.keys(), ...box.special.keys()].some((k) => k.startsWith(`${abs}/`)) ? "?" : "-";
        };
        const after: NonNullable<MemoryOpResult["after"]> = [];
        for (const r of op.remove) {
          if (r.expect === "*" || state(r.path) === r.expect) {
            const abs = `${dir}${r.path}`;
            for (const k of [...box.files.keys()]) if (k === abs || k.startsWith(`${abs}/`)) box.files.delete(k);
            for (const k of [...box.special.keys()]) if (k === abs || k.startsWith(`${abs}/`)) box.special.delete(k);
          }
          after.push({ path: r.path, ...(r.raw !== undefined ? { raw: r.raw } : {}), state: state(r.path) });
        }
        for (const w of op.write) {
          if (w.expect === "*" || state(w.path) === w.expect) {
            // A file where a folder of the path must be stops it, as mkdir -p would
            const parts = w.path.split("/");
            const blocked = parts.slice(0, -1).some((_, i) => {
              const abs = `${dir}${parts.slice(0, i + 1).join("/")}`;
              return box.files.has(abs) || box.special.has(abs);
            });
            if (!blocked) box.files.set(`${dir}${w.path}`, w.content);
          }
          after.push({ path: w.path, state: state(w.path) });
        }
        return { after };
      }
    }
  }

  async status(id: string): Promise<SandboxInfo | null> {
    const box = this.boxes.get(id);
    return box ? this.infoOf(box) : null;
  }

  async list(filter: { agent?: string } = {}): Promise<SandboxInfo[]> {
    return [...this.boxes.values()].filter((b) => !filter.agent || b.spec.agent === filter.agent).map((b) => this.infoOf(b));
  }

  async stop(id: string): Promise<boolean> {
    const box = this.boxes.get(id);
    if (!box) return false;
    box.state = "stopped";
    return true;
  }

  async remove(id: string): Promise<boolean> {
    return this.boxes.delete(id);
  }

  async health(): Promise<SandboxHealth> {
    const state: EgressHealth | null = this.egressHealth ?? (this.egressProxy ? { state: "enforced" } : null);
    const egress = { ...(state ? { egress: state } : {}), ...(this.publicNetwork !== undefined ? { public: this.publicNetwork } : {}) };
    return this.ready
      ? { ready: true, docker: "ok", image: "ready", ...egress }
      : { ready: false, docker: "unreachable", image: "missing", detail: "Docker nicht erreichbar (Test)", ...egress };
  }

  /** Whether health offers the public network; undefined says nothing, as an older runner that does not report it */
  publicNetwork: boolean | undefined = undefined;
  /** The machine as load says it: a test sets its numbers; sandboxes and commands come from the boxes */
  machine: Partial<SandboxLoad> = {};

  async load(): Promise<SandboxLoad> {
    let commands = 0;
    for (const n of this.active.values()) commands += n;
    const boxes = [...this.boxes.values()];
    return {
      sandboxes: boxes.length,
      running: boxes.filter((b) => b.state === "running").length,
      commands,
      cpus: 4,
      load1: 0,
      memory_total_bytes: 8 * 1024 ** 3,
      memory_free_bytes: 6 * 1024 ** 3,
      arch: "amd64",
      ...this.machine,
    };
  }

  prepare(): void {}

  async close(): Promise<void> {}
}
