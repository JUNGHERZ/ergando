// The provider `runner`: the sandboxes of a runner beside the
// core (ERGANDO_MODE=split), reached over its API (src/runner/server.ts) with
// RUNNER_URL and RUNNER_TOKEN. Plain node:http without timeouts of its own: a
// command may run half an hour, and the first sandbox may wait for the image.
// A command does end on the core's side, though, when its runner goes silent:
// after its own time and a margin, or a short grace after a cancel. A runner
// on another host is not the core's equal: what it answers has a cap per call,
// and a command's stream a cap per line and in all.

import http from "node:http";
import https from "node:https";
import { randomUUID } from "node:crypto";
import { memoryOpEntries, surveyFromWire, tarOf, untar, type MemorySurveyWire } from "../runner/server.js";
import type { MessageKey } from "../i18n/index.js";
import type { Said, SaidParam, Text } from "../i18n/said.js";
import {
  SandboxLost,
  SandboxNotFound,
  SandboxRefusal,
  SandboxUnavailable,
  type ExecOptions,
  type ExecResult,
  type FileEntry,
  type MemoryOp,
  type MemoryOpResult,
  type MemorySurvey,
  type SandboxFile,
  type SandboxHealth,
  type SandboxInfo,
  type SandboxLoad,
  type SandboxProvider,
  type SandboxSpec,
} from "./types.js";

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

const MiB = 1024 * 1024;
/** The most a runner's whole answer may hold, unless a call says otherwise */
const BODY_MAX = 16 * MiB;
/** Its health and its load: small */
const SMALL_MAX = 256 * 1024;
/** The look at a sandbox's memory: up to 32 MiB of the engine's survey, its manifests in base64 */
const SURVEY_MAX = 64 * MiB;
/** One line of a command's stream: a piece of output (the runner streams at most RUNNER_STREAM_MAX, 2 MiB) with room for its escapes */
const EXEC_LINE_MAX = 4 * MiB;
/** A command's whole stream: its output, at most 2 MiB from a runner, as JSON, and its result */
const EXEC_STREAM_MAX = 32 * MiB;
/** Beyond a command's own time, what a runner may still need: a container to start, a kill to take hold, a slow way */
const EXEC_MARGIN_MS = 5 * 60_000;
/** After a cancel, how long the runner has to send the command's result */
const CANCEL_GRACE_MS = 30_000;
/** A cancel or a quiet look must not hang on a runner that does not answer */
const QUIET_MS = 10_000;
/** The longest text of a runner the core passes on (its health, its errors), and how deep a reason may nest */
const TEXT_MAX = 500;
const TEXT_DEPTH = 3;

/** One request to the runner */
interface Send {
  json?: unknown;
  tar?: Buffer;
  /** exec: the answer as a stream, read by the caller instead of whole */
  stream?: (res: http.IncomingMessage) => Promise<void>;
  /** A deadline for a quiet socket, for calls that must not wait on a runner that hangs (its health) */
  idleMs?: number;
  /** The most the whole answer may hold (BODY_MAX unless said) */
  limit?: number;
  /** Ends the request (exec's deadline) */
  signal?: AbortSignal;
  /** Once the request went out whole: from here the runner may act on it */
  onSent?: () => void;
  /** A connection of its own: a break on one kept alive from an earlier call says nothing about this request */
  fresh?: boolean;
}

/** Bytes as MiB, for a message */
const mib = (n: number): string => `${Math.round(n / MiB)} MiB`;

/** A runner's error as the same error the engine throws */
function errorOf(status: number, body: Buffer): Error {
  let kind = "failed";
  let message = `Der Runner antwortete ${status}`;
  try {
    const parsed = JSON.parse(body.toString("utf8")) as { error?: { kind?: string; message?: string } };
    kind = parsed.error?.kind ?? kind;
    message = parsed.error?.message ?? message;
  } catch {
    // not JSON
  }
  message = message.slice(0, TEXT_MAX);
  if (kind === "not_found") return new SandboxNotFound(message);
  if (kind === "refused") return new SandboxRefusal(message);
  if (kind === "unauthorized") return new SandboxUnavailable(`Der Runner nimmt das Token nicht an (RUNNER_TOKEN prüfen)`);
  return new SandboxUnavailable(`Runner: ${message}`);
}

/**
 * A runner's health as the core passes it on: the fields it knows, with values it knows, texts
 * cut short and a reason nested at most a few levels deep. What else a runner says stays with it: its words reach the
 * runners' pages, the tenants it serves and, for the network allowlist, the public /health.
 */
function healthOf(raw: unknown): SandboxHealth | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const h = raw as Record<string, unknown>;
  const image = h.image === "ready" || h.image === "building" || h.image === "missing" || h.image === "failed" ? h.image : "missing";
  const e = h.egress && typeof h.egress === "object" && !Array.isArray(h.egress) ? (h.egress as Record<string, unknown>) : null;
  const state = e && (e.state === "enforced" || e.state === "cooperative" || e.state === "off") ? e.state : null;
  const reason = e ? textFrom(e.reason, TEXT_DEPTH) : undefined;
  return {
    ready: h.ready === true,
    docker: h.docker === "ok" ? "ok" : "unreachable",
    image,
    ...(typeof h.detail === "string" ? { detail: h.detail.slice(0, TEXT_MAX) } : {}),
    ...(state ? { egress: { state, ...(reason !== undefined ? { reason } : {}) } } : {}),
    ...(typeof h.public === "boolean" ? { public: h.public } : {}),
  };
}

/** A runner's text for the core's catalog: words, a key with its params, or a few of them, at most `depth` deep */
function textFrom(raw: unknown, depth: number): Text | undefined {
  if (typeof raw === "string") return raw.slice(0, TEXT_MAX);
  if (depth <= 0 || !raw || typeof raw !== "object") return undefined;
  if (Array.isArray(raw)) return raw.slice(0, 8).flatMap((x) => textFrom(x, depth - 1) ?? []);
  const { key, params } = raw as { key?: unknown; params?: unknown };
  if (typeof key !== "string") return undefined;
  const kept: Record<string, SaidParam> = {};
  if (params && typeof params === "object" && !Array.isArray(params)) {
    for (const [name, value] of Object.entries(params).slice(0, 8)) {
      const v = typeof value === "number" ? (Number.isFinite(value) ? value : undefined) : textFrom(value, depth - 1);
      if (v !== undefined) kept[name.slice(0, 40)] = v;
    }
  }
  const said: Said = { key: key.slice(0, 80) as MessageKey, ...(Object.keys(kept).length > 0 ? { params: kept } : {}) };
  return said;
}

export class RemoteProvider implements SandboxProvider {
  readonly kind = "runner" as const;
  private readonly base: URL;

  private readonly timing: { execMarginMs: number; cancelGraceMs: number };

  constructor(
    private readonly opts: {
      url: string;
      token: string;
      log?: (line: string) => void;
      /** Tests: the margin after a command's own time and the grace after a cancel */
      timing?: { execMarginMs?: number; cancelGraceMs?: number };
    },
  ) {
    this.base = new URL(opts.url.endsWith("/") ? opts.url : `${opts.url}/`);
    this.timing = { execMarginMs: opts.timing?.execMarginMs ?? EXEC_MARGIN_MS, cancelGraceMs: opts.timing?.cancelGraceMs ?? CANCEL_GRACE_MS };
  }

  /** One request; the answer whole, up to its limit, or its stream for exec */
  private send(method: string, path: string, o: Send = {}): Promise<Answer> {
    const url = new URL(path.replace(/^\//, ""), this.base);
    const payload = o.json !== undefined ? Buffer.from(JSON.stringify(o.json)) : o.tar;
    const lib = url.protocol === "https:" ? https : http;
    const limit = o.limit ?? BODY_MAX;
    const unreachable = (err: Error): SandboxUnavailable => new SandboxUnavailable(`Runner unter ${this.base.origin} nicht erreichbar (${(err as NodeJS.ErrnoException).code ?? err.message})`);
    return new Promise<Answer>((resolve, reject) => {
      const req = lib.request(
        url,
        {
          method,
          headers: {
            authorization: `Bearer ${this.opts.token}`,
            ...(payload ? { "content-type": o.json !== undefined ? "application/json" : "application/x-tar", "content-length": String(payload.length) } : {}),
          },
          ...(o.signal ? { signal: o.signal } : {}),
          ...(o.fresh ? { agent: false } : {}),
        },
        (res) => {
          if (o.stream && res.statusCode === 200) {
            o.stream(res).then(() => resolve({ status: 200, headers: res.headers, body: Buffer.alloc(0) }), reject);
            return;
          }
          // Read up to the limit: a runner that answers without end is cut off
          const declared = Number(res.headers["content-length"] ?? 0);
          if (declared > limit) {
            req.destroy();
            reject(new SandboxUnavailable(`Die Antwort des Runners unter ${this.base.origin} ist größer als ${mib(limit)}`));
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (c: Buffer) => {
            size += c.length;
            if (size > limit) {
              req.destroy();
              reject(new SandboxUnavailable(`Die Antwort des Runners unter ${this.base.origin} ist größer als ${mib(limit)}`));
              return;
            }
            chunks.push(c);
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
          res.on("error", (err) => reject(unreachable(err)));
        },
      );
      req.on("error", (err) => reject(unreachable(err)));
      if (o.onSent) req.once("finish", o.onSent);
      if (o.idleMs) req.setTimeout(o.idleMs, () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
      if (payload) req.write(payload);
      req.end();
    });
  }

  private async json<T>(method: string, path: string, json?: unknown, limit?: number): Promise<T> {
    const res = await this.send(method, path, { ...(json !== undefined ? { json } : {}), ...(limit ? { limit } : {}) });
    if (res.status >= 400) throw errorOf(res.status, res.body);
    return JSON.parse(res.body.toString("utf8")) as T;
  }

  private sandbox(id: string): string {
    return `v1/sandboxes/${encodeURIComponent(id)}`;
  }

  async ensure(spec: SandboxSpec): Promise<SandboxInfo> {
    // Where it may run is the core's business: the runner never gets it
    const { placement: _placement, ...bare } = spec;
    return this.json<SandboxInfo>("POST", "v1/sandboxes", bare);
  }

  async exec(id: string, opts: ExecOptions): Promise<ExecResult> {
    if (opts.signal?.aborted) {
      return { exit_code: null, ended: "cancelled", stdout: "", stderr: "", stdout_bytes: 0, stderr_bytes: 0, duration_ms: 0 };
    }
    const execId = randomUUID();
    let result: ExecResult | null = null;
    let failure: Error | null = null;
    /**
     * The request went out whole: from here the runner may have taken the command, even before its first bytes came
     * back, so a connection that breaks leaves open whether and how it ran
     */
    let sent = false;
    /** Why the core ended the request itself, if it did */
    let gaveUp: string | null = null;
    const ending = new AbortController();
    const giveUp = (why: string): void => {
      if (gaveUp !== null) return;
      gaveUp = why;
      ending.abort();
    };
    const cancel = (): void => {
      void this.send("POST", `v1/execs/${execId}/cancel`, { idleMs: QUIET_MS, limit: SMALL_MAX }).catch(() => undefined);
    };
    // A runner that goes silent does not hold the command for ever: after its own time and a margin the core ends it
    const margin = this.timing.execMarginMs;
    const deadline = setTimeout(() => {
      cancel();
      giveUp(`Der Runner meldete sich ${Math.round((opts.timeout_ms + margin) / 1000)} s nach dem Start des Befehls nicht mehr (Frist des Befehls und ${Math.round(margin / 1000)} s Rand)`);
    }, opts.timeout_ms + margin);
    deadline.unref();
    // A cancel asks the runner to end the command; its result still comes over the stream, within a short grace
    let grace: NodeJS.Timeout | null = null;
    const onAbort = (): void => {
      cancel();
      if (grace) return;
      grace = setTimeout(() => giveUp(`Der Runner bestätigte den Abbruch nicht innerhalb von ${Math.round(this.timing.cancelGraceMs / 1000)} s`), this.timing.cancelGraceMs);
      grace.unref();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    let answer: Answer | null = null;
    try {
      answer = await this.send("POST", `${this.sandbox(id)}/exec`, {
        json: { exec_id: execId, command: opts.command, cwd: opts.cwd, env: opts.env, timeout_ms: opts.timeout_ms, keep_bytes: opts.keep_bytes },
        signal: ending.signal,
        fresh: true,
        onSent: () => {
          sent = true;
        },
        stream: async (stream) => {
          // Its answer came: it took the command
          sent = true;
          // Split into lines as bytes: a character split between two pieces stays whole, and a line is looked for
          // only in what is new (the stream as one string, searched again for each piece, took seconds)
          let pending: Buffer[] = [];
          let pendingBytes = 0;
          let total = 0;
          const take = (raw: string): void => {
            if (!raw.trim()) return;
            const msg = JSON.parse(raw) as { o?: "stdout" | "stderr"; t?: string; result?: ExecResult; error?: { kind: string; message: string } };
            if (msg.o && msg.t !== undefined) opts.onOutput?.(msg.o, msg.t);
            else if (msg.result) result = msg.result;
            else if (msg.error) failure = errorOf(msg.error.kind === "not_found" ? 404 : 400, Buffer.from(JSON.stringify({ error: msg.error })));
          };
          for await (const piece of stream as AsyncIterable<Buffer>) {
            total += piece.length;
            if (total > EXEC_STREAM_MAX) throw new Error(`der Runner schickte mehr als ${mib(EXEC_STREAM_MAX)} zu einem Befehl`);
            let at = 0;
            let nl: number;
            while ((nl = piece.indexOf(0x0a, at)) >= 0) {
              const part = piece.subarray(at, nl);
              const line = pendingBytes > 0 ? Buffer.concat([...pending, part]) : part;
              pending = [];
              pendingBytes = 0;
              at = nl + 1;
              take(line.toString("utf8"));
            }
            if (at < piece.length) {
              pendingBytes += piece.length - at;
              if (pendingBytes > EXEC_LINE_MAX) throw new Error(`eine Zeile des Runners ist länger als ${mib(EXEC_LINE_MAX)}`);
              pending.push(piece.subarray(at));
            }
          }
        },
      });
    } catch (err) {
      const why = gaveUp ?? ((err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err)));
      // The way broke, or the core ended it, after the command went out: it may have run, and may run on
      if (sent && !result && !failure) {
        throw err instanceof SandboxLost ? err : new SandboxLost(gaveUp ?? `Die Verbindung zum Runner brach ab, nachdem er den Befehl bekam (${why})`);
      }
      if (!result && !failure) throw err instanceof SandboxUnavailable ? err : new SandboxUnavailable(`Runner unter ${this.base.origin} nicht erreichbar (${why})`);
    } finally {
      clearTimeout(deadline);
      if (grace) clearTimeout(grace);
      opts.signal?.removeEventListener("abort", onAbort);
    }
    // A refusal is an answer: the runner did not take the command (too many at once, no such sandbox)
    if (answer && answer.status >= 400) throw errorOf(answer.status, answer.body);
    if (failure) throw failure;
    if (!result) throw new SandboxLost(gaveUp ?? "Der Runner brach die Verbindung ab, bevor der Befehl endete");
    return result;
  }

  async files(id: string, dir: string, opts: { depth?: number; limit?: number } = {}): Promise<{ entries: FileEntry[]; truncated: boolean }> {
    return this.json("POST", `${this.sandbox(id)}/files/list`, { dir, ...opts });
  }

  async readFile(id: string, path: string, max_bytes: number): Promise<{ content: Buffer; size: number; truncated: boolean }> {
    const res = await this.send("POST", `${this.sandbox(id)}/files/read`, { json: { path, max_bytes }, limit: Math.max(max_bytes + 64 * 1024, MiB) });
    if (res.status >= 400) throw errorOf(res.status, res.body);
    return { content: res.body, size: Number(res.headers["x-ergando-size"] ?? res.body.length), truncated: res.headers["x-ergando-truncated"] === "1" };
  }

  async writeFiles(id: string, dir: string, files: SandboxFile[]): Promise<void> {
    const res = await this.send("POST", `${this.sandbox(id)}/files/write?dir=${encodeURIComponent(dir)}`, { tar: await tarOf(files), limit: MiB });
    if (res.status >= 400) throw errorOf(res.status, res.body);
  }

  async collectFiles(
    id: string,
    dir: string,
    limits: { max_files: number; max_bytes: number },
    opts: { files?: Array<{ path: string; size: number }> } = {},
  ): Promise<{ files: SandboxFile[]; skipped: string[] }> {
    // The skipped names come in a header, at most as many as fit; whoever asked for `files` knows what came
    // The files up to max_bytes, in a tar: a header and padding per file, a long name's own header
    const limit = limits.max_bytes + limits.max_files * 4 * 1024 + MiB;
    const res = await this.send("POST", `${this.sandbox(id)}/files/collect`, { json: { dir, ...limits, ...(opts.files ? { files: opts.files } : {}) }, limit });
    if (res.status >= 400) throw errorOf(res.status, res.body);
    let skipped: string[] = [];
    try {
      skipped = JSON.parse(decodeURIComponent(String(res.headers["x-ergando-skipped"] ?? "%5B%5D"))) as string[];
    } catch {
      skipped = ["…"];
    }
    return { files: await untar(res.body), skipped };
  }

  async stageSkill(id: string, name: string, version: number, files: SandboxFile[]): Promise<void> {
    const res = await this.send("POST", `${this.sandbox(id)}/skills/${encodeURIComponent(name)}?version=${version}`, { tar: await tarOf(files), limit: MiB });
    if (res.status >= 400) throw errorOf(res.status, res.body);
  }

  async surveyMemory(id: string, opts: { list: boolean; verify?: string[] }): Promise<MemorySurvey> {
    // The whole look in the body, however long: nothing is cut off in a header
    return surveyFromWire(await this.json<MemorySurveyWire>("POST", `${this.sandbox(id)}/memory`, { list: opts.list, verify: opts.verify ?? [] }, SURVEY_MAX));
  }

  async stageMemory(id: string, name: string, op: MemoryOp): Promise<MemoryOpResult> {
    const res = await this.send("POST", `${this.sandbox(id)}/memory/${encodeURIComponent(name)}`, { tar: await tarOf(memoryOpEntries(op)) });
    if (res.status >= 400) throw errorOf(res.status, res.body);
    return JSON.parse(res.body.toString("utf8")) as MemoryOpResult;
  }

  async status(id: string): Promise<SandboxInfo | null> {
    const res = await this.send("GET", this.sandbox(id));
    if (res.status === 404) return null;
    if (res.status >= 400) throw errorOf(res.status, res.body);
    return JSON.parse(res.body.toString("utf8")) as SandboxInfo;
  }

  async list(filter: { agent?: string } = {}): Promise<SandboxInfo[]> {
    const q = filter.agent ? `?agent=${encodeURIComponent(filter.agent)}` : "";
    return (await this.json<{ sandboxes: SandboxInfo[] }>("GET", `v1/sandboxes${q}`)).sandboxes;
  }

  async stop(id: string): Promise<boolean> {
    return (await this.json<{ stopped: boolean }>("POST", `${this.sandbox(id)}/stop`)).stopped;
  }

  async remove(id: string): Promise<boolean> {
    return (await this.json<{ removed: boolean }>("DELETE", this.sandbox(id))).removed;
  }

  async health(): Promise<SandboxHealth> {
    try {
      // A runner that accepts and never answers would otherwise hold up every caller of its health
      const res = await this.send("GET", "health", { idleMs: QUIET_MS, limit: SMALL_MAX });
      // A token it does not take, or too many wrong ones from here: said as such
      if (res.status !== 200) return { ready: false, docker: "unreachable", image: "missing", detail: errorOf(res.status, res.body).message };
      const answer = JSON.parse(res.body.toString("utf8")) as { health?: SandboxHealth; version?: unknown };
      // Its version with it, so a runner older than the core shows
      const version = typeof answer.version === "string" ? { version: answer.version.slice(0, 40) } : {};
      const health = healthOf(answer.health);
      return health ? { ...health, ...version } : { ready: false, docker: "unreachable", image: "missing", detail: "Der Runner sagt nichts über seine Sandboxen", ...version };
    } catch (err) {
      return { ready: false, docker: "unreachable", image: "missing", detail: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Its sandboxes, commands, processors, memory and disk; null from an older runner that does not know v1/load */
  async load(): Promise<SandboxLoad | null> {
    const res = await this.send("GET", "v1/load", { idleMs: QUIET_MS, limit: SMALL_MAX });
    if (res.status === 404) return null;
    if (res.status >= 400) throw errorOf(res.status, res.body);
    return (JSON.parse(res.body.toString("utf8")) as { load: SandboxLoad | null }).load;
  }

  /** The runner builds its image at its own start */
  prepare(): void {}

  async close(): Promise<void> {}
}
