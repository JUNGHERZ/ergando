// The runner's API: a small Fastify app in the internal
// network beside the core, serving one SandboxProvider (the engine on the
// runner's inner dockerd) over HTTP. It knows neither the database nor any of
// Ergando's secrets: only its own token (RUNNER_TOKEN), compared in constant
// time.
//
// A runner may also stand on another node, behind that node's
// reverse proxy (TLS ends there): an address with too many wrong tokens gets
// 429 before anything is compared (RUNNER_TRUST_PROXY says whose
// X-Forwarded-For to believe, as ERGANDO_TRUST_PROXY does for the core), a
// JSON body is small, commands at once and their streamed output are capped,
// and whoever has no token learns nothing but that the runner lives.
//
//   GET    /health                                   open: only {status}; with the token also version and health
//   GET    /v1/load                                  sandboxes, commands, processors, memory, disk
//   POST   /v1/sandboxes                             ensure (body: the spec)
//   GET    /v1/sandboxes?agent=                      list
//   GET    /v1/sandboxes/:id                         status
//   POST   /v1/sandboxes/:id/stop                    stop
//   DELETE /v1/sandboxes/:id                         remove
//   POST   /v1/sandboxes/:id/exec                    a command; NDJSON: output lines, then the result
//   POST   /v1/execs/:exec/cancel                    ends a command under way
//   POST   /v1/sandboxes/:id/files/list              entries below a folder
//   POST   /v1/sandboxes/:id/files/read              a file's bytes (size and cut in headers)
//   POST   /v1/sandboxes/:id/files/write?dir=        files as a tar body
//   POST   /v1/sandboxes/:id/files/collect           a folder's files as a tar (skipped names in a header);
//                                                    with `files`, only these
//   POST   /v1/sandboxes/:id/skills/:name?version=   a bundle as a tar body
//   POST   /v1/sandboxes/:id/memory                  a look at /memory (JSON: list, verify), answered as JSON
//   POST   /v1/sandboxes/:id/memory/:name            a change to a store's mirror: op.json and its contents as a tar

import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { createHash, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import tar from "tar-stream";
import { VERSION } from "../core/version.js";
import { FailedTokens } from "../server/failed-tokens.js";
import {
  SandboxNotFound,
  SandboxRefusal,
  SandboxUnavailable,
  isSandboxId,
  type MemoryListing,
  type MemoryOp,
  type MemorySurvey,
  type SandboxFile,
  type SandboxProvider,
  type SandboxSpec,
} from "../sandbox/types.js";

/** Files up to 64 MB move in one request (as a tar); a collected output folder up to 100 MB answers */
const BODY_LIMIT = 160 * 1024 * 1024;
/** Every other body is JSON: a spec, a command with its environment, a list of files to collect */
const JSON_LIMIT = 8 * 1024 * 1024;
/** Commands at once: more are refused until one ends */
export const RUNNER_MAX_EXECS = 128;
/**
 * Output streamed per command while it runs: the core keeps at most 1 MiB of it in the run's log, so
 * beyond this the runner sends nothing more; the result still carries the end of each stream and their sizes
 */
export const RUNNER_STREAM_MAX = 2 * 1024 * 1024;

function digest(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

/** A sandbox error as an answer the client turns back into the same error */
function errorReply(reply: FastifyReply, err: unknown): FastifyReply {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof SandboxNotFound) return reply.code(404).send({ error: { kind: "not_found", message } });
  if (err instanceof SandboxRefusal) return reply.code(400).send({ error: { kind: "refused", message } });
  if (err instanceof SandboxUnavailable) return reply.code(503).send({ error: { kind: "unavailable", message } });
  return reply.code(500).send({ error: { kind: "failed", message: message.slice(0, 500) } });
}

/** Files from a tar body */
export async function untar(body: Buffer): Promise<SandboxFile[]> {
  const files: SandboxFile[] = [];
  const extract = tar.extract();
  const done = new Promise<void>((resolve, reject) => {
    extract.on("entry", (header, stream, next) => {
      const chunks: Buffer[] = [];
      stream.on("data", (c: unknown) => chunks.push(c as Buffer));
      stream.on("end", () => {
        if (header.type === "file") files.push({ path: header.name, content: Buffer.concat(chunks), ...(header.mode !== undefined ? { mode: header.mode } : {}) });
        next();
      });
      stream.resume();
    });
    extract.on("finish", resolve);
    extract.on("error", reject);
  });
  extract.end(body);
  await done;
  return files;
}

/** Files as a tar */
export async function tarOf(files: readonly SandboxFile[]): Promise<Buffer> {
  const pack = tar.pack();
  for (const f of files) pack.entry({ name: f.path, mode: f.mode ?? 0o644 }, f.content);
  pack.finalize();
  const chunks: Buffer[] = [];
  for await (const c of pack) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

/**
 * The skipped names as a header the core's HTTP client takes (16 KB for all
 * headers): as many as fit in 4 KB, then "…", so that long names cannot
 * overflow it and fail the whole collect
 */
export function skippedHeader(skipped: string[]): string {
  const kept: string[] = [];
  let header = encodeURIComponent("[]");
  for (const name of skipped.slice(0, 50)) {
    const next = encodeURIComponent(JSON.stringify([...kept, name, "…"]));
    if (next.length > 4_096) break;
    kept.push(name);
    header = encodeURIComponent(JSON.stringify(kept.length < skipped.length ? [...kept, "…"] : kept));
  }
  if (kept.length === 0 && skipped.length > 0) header = encodeURIComponent(JSON.stringify(["…"]));
  return header;
}

/** A look at /memory as JSON: the manifests' bytes as Base64 */
export type MemorySurveyWire = Omit<MemorySurvey, "manifests"> & { manifests: Record<string, string> };

export function surveyToWire(s: MemorySurvey): MemorySurveyWire {
  return { ...s, manifests: Object.fromEntries(Object.entries(s.manifests).map(([k, v]) => [k, v.toString("base64")])) };
}

export function surveyFromWire(w: MemorySurveyWire): MemorySurvey {
  const listings = (x: Record<string, MemoryListing> | undefined): Record<string, MemoryListing> => x ?? {};
  return {
    root: w.root,
    top: w.top ?? [],
    manifests: Object.fromEntries(Object.entries(w.manifests ?? {}).map(([k, v]) => [k, Buffer.from(v, "base64")])),
    listed: listings(w.listed),
    verified: listings(w.verified),
  };
}

/** A change to a store's mirror as tar entries: op.json says what, c/<n> hold the contents, `manifest` the manifest */
export function memoryOpEntries(op: MemoryOp): SandboxFile[] {
  switch (op.op) {
    case "lay-read":
      return [{ path: "op.json", content: Buffer.from(JSON.stringify({ op: op.op, files: op.files.map((f) => f.path) })) }, ...op.files.map((f, i) => ({ path: `c/${i}`, content: f.content }))];
    case "update":
      return [
        { path: "op.json", content: Buffer.from(JSON.stringify({ op: op.op, write: op.write.map((w) => ({ path: w.path, expect: w.expect })), remove: op.remove })) },
        ...op.write.map((w, i) => ({ path: `c/${i}`, content: w.content })),
      ];
    case "manifest":
      return [{ path: "op.json", content: Buffer.from(JSON.stringify({ op: op.op })) }, ...(op.manifest ? [{ path: "manifest", content: op.manifest }] : [])];
    default:
      return [{ path: "op.json", content: Buffer.from(JSON.stringify({ op: op.op })) }];
  }
}

export function memoryOpOf(entries: SandboxFile[]): MemoryOp {
  const raw = entries.find((e) => e.path === "op.json");
  if (!raw) throw new SandboxRefusal("Ohne op.json keine Änderung am Gedächtnis");
  const spec = JSON.parse(raw.content.toString("utf8")) as {
    op?: string;
    files?: string[];
    write?: Array<{ path: string; expect: string }>;
    remove?: Array<{ path: string; raw?: string; expect: string }>;
  };
  const byPath = new Map(entries.map((e) => [e.path, e.content]));
  const content = (i: number): Buffer => {
    const c = byPath.get(`c/${i}`);
    if (!c) throw new SandboxRefusal(`Inhalt ${i} fehlt`);
    return c;
  };
  switch (spec.op) {
    case "lay-read":
      return { op: "lay-read", files: (spec.files ?? []).map((path, i) => ({ path: String(path), content: content(i) })) };
    case "update":
      return {
        op: "update",
        write: (spec.write ?? []).map((w, i) => ({ path: String(w.path), expect: String(w.expect), content: content(i) })),
        remove: (spec.remove ?? []).map((r) => ({ path: String(r.path), ...(r.raw !== undefined ? { raw: String(r.raw) } : {}), expect: String(r.expect) })),
      };
    case "manifest":
      return { op: "manifest", manifest: byPath.get("manifest") ?? null };
    case "lay-write":
      return { op: "lay-write" };
    case "remove":
      return { op: "remove" };
    default:
      throw new SandboxRefusal("Unbekannte Änderung am Gedächtnis");
  }
}

export interface RunnerServerOptions {
  provider: SandboxProvider;
  token: string;
  log?: (line: string) => void;
  /**
   * Whose X-Forwarded-For to believe for the client's address (RUNNER_TRUST_PROXY, the syntax of
   * ERGANDO_TRUST_PROXY): the number of proxies in front, or their addresses; without, the socket's address
   */
  trustProxy?: false | number | string[];
  /** Commands at once (default RUNNER_MAX_EXECS) and output streamed per command (default RUNNER_STREAM_MAX), for tests */
  maxExecs?: number;
  streamMax?: number;
}

export function buildRunnerServer(opts: RunnerServerOptions): FastifyInstance {
  const { provider } = opts;
  const expected = digest(opts.token);
  const hops = opts.trustProxy ?? false;
  const trustProxy = typeof hops === "number" ? (_address: string, hop: number): boolean => hop < hops : hops;
  const app = Fastify({ logger: false, bodyLimit: JSON_LIMIT, trustProxy });
  /** Commands under way, by the id their caller gave: a cancel reaches them */
  const execs = new Map<string, AbortController>();
  let running = 0;
  const maxExecs = opts.maxExecs ?? RUNNER_MAX_EXECS;
  const streamMax = opts.streamMax ?? RUNNER_STREAM_MAX;
  /** Wrong tokens per client address, as for the core's /api */
  const failures = new FailedTokens();
  /** Requests that came with the runner's token */
  const known = new WeakSet<FastifyRequest>();
  /** For bodies of files: the tar routes take up to BODY_LIMIT, everything else JSON_LIMIT */
  const tarBody = { bodyLimit: BODY_LIMIT };

  app.addContentTypeParser(["application/x-tar", "application/octet-stream"], { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    const header = req.headers.authorization;
    const tried = typeof header === "string" && header !== "";
    // Without a token, /health says only that the runner lives (the Docker health check): no version, no state
    if (!tried && req.url.split("?")[0] === "/health") return;
    if (tried) {
      const wait = failures.blocked(req.ip);
      if (wait > 0) return reply.code(429).header("retry-after", String(wait)).send({ error: { kind: "too_many_failures", message: "Zu viele falsche Tokens von dieser Adresse; später noch einmal" } });
    }
    const given = tried && header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!given || !timingSafeEqual(digest(given), expected)) {
      if (tried) failures.note(req.ip);
      return reply.code(401).send({ error: { kind: "unauthorized", message: "Kein gültiges Token des Runners" } });
    }
    known.add(req);
  });

  const idOf = (req: FastifyRequest): string => {
    const id = (req.params as { id: string }).id;
    if (!isSandboxId(id)) throw new SandboxRefusal(`Keine gültige Sandbox-ID: ${JSON.stringify(id.slice(0, 100))}`);
    return id;
  };

  // With the token (every core sends it): its version and the engine's health
  app.get("/health", async (req) => (known.has(req) ? { status: "ok", version: VERSION, health: await provider.health() } : { status: "ok" }));

  app.get("/v1/load", async (_req, reply) => {
    try {
      return { load: (await provider.load?.()) ?? null };
    } catch (err) {
      return errorReply(reply, err);
    }
  });

  app.post("/v1/sandboxes", async (req, reply) => {
    try {
      return await provider.ensure(req.body as SandboxSpec);
    } catch (err) {
      return errorReply(reply, err);
    }
  });

  app.get("/v1/sandboxes", async (req, reply) => {
    const agent = (req.query as { agent?: string }).agent;
    try {
      return { sandboxes: await provider.list(agent ? { agent } : {}) };
    } catch (err) {
      return errorReply(reply, err);
    }
  });

  app.get("/v1/sandboxes/:id", async (req, reply) => {
    try {
      const info = await provider.status(idOf(req));
      return info ?? reply.code(404).send({ error: { kind: "not_found", message: "Diese Sandbox gibt es nicht" } });
    } catch (err) {
      return errorReply(reply, err);
    }
  });

  app.post("/v1/sandboxes/:id/stop", async (req, reply) => {
    try {
      return { stopped: await provider.stop(idOf(req)) };
    } catch (err) {
      return errorReply(reply, err);
    }
  });

  app.delete("/v1/sandboxes/:id", async (req, reply) => {
    try {
      return { removed: await provider.remove(idOf(req)) };
    } catch (err) {
      return errorReply(reply, err);
    }
  });

  // A command: its output as NDJSON lines while it runs, then its result. The caller ends it with a cancel,
  // and a caller that goes ends it too.
  app.post("/v1/sandboxes/:id/exec", async (req, reply) => {
    let id: string;
    try {
      id = idOf(req);
    } catch (err) {
      return errorReply(reply, err);
    }
    if (running >= maxExecs) return errorReply(reply, new SandboxRefusal(`Der Runner führt schon ${maxExecs} Befehle aus; später noch einmal`));
    const body = req.body as { exec_id?: string; command: string; cwd?: string; env?: Record<string, string>; timeout_ms: number; keep_bytes?: number };
    const control = new AbortController();
    const execId = typeof body.exec_id === "string" && body.exec_id.length <= 64 ? body.exec_id : null;
    if (execId) execs.set(execId, control);
    running++;
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
    // At once, not with the first line: the core knows the runner took the command, and a connection that breaks
    // from here leaves open whether it ran, even for a command that prints nothing
    res.flushHeaders();
    const line = (o: unknown): void => {
      if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(o)}\n`);
    };
    // The output while it runs, up to streamMax: the rest comes only as the result's end of each stream
    let streamed = 0;
    const output = (stream: "stdout" | "stderr", text: string): void => {
      if (streamed >= streamMax) return;
      const size = Buffer.byteLength(text);
      if (streamed + size > streamMax) {
        streamed = streamMax;
        return;
      }
      streamed += size;
      line({ o: stream, t: text });
    };
    let finished = false;
    // A caller that goes ends the command. The response's close, not the request's: a request closes as soon as
    // its body has been read
    res.on("close", () => {
      if (!finished) control.abort();
    });
    try {
      const result = await provider.exec(id, {
        command: body.command,
        ...(body.cwd ? { cwd: body.cwd } : {}),
        ...(body.env ? { env: body.env } : {}),
        timeout_ms: body.timeout_ms,
        ...(body.keep_bytes ? { keep_bytes: body.keep_bytes } : {}),
        signal: control.signal,
        onOutput: output,
      });
      line({ result });
    } catch (err) {
      const kind = err instanceof SandboxNotFound ? "not_found" : err instanceof SandboxRefusal ? "refused" : err instanceof SandboxUnavailable ? "unavailable" : "failed";
      line({ error: { kind, message: (err instanceof Error ? err.message : String(err)).slice(0, 500) } });
    } finally {
      finished = true;
      running--;
      if (execId) execs.delete(execId);
      res.end();
    }
  });

  app.post("/v1/execs/:exec/cancel", async (req) => {
    const control = execs.get((req.params as { exec: string }).exec);
    control?.abort();
    return { cancelled: Boolean(control) };
  });

  app.post("/v1/sandboxes/:id/files/list", async (req, reply) => {
    const body = req.body as { dir: string; depth?: number; limit?: number };
    try {
      return await provider.files(idOf(req), body.dir, { ...(body.depth ? { depth: body.depth } : {}), ...(body.limit ? { limit: body.limit } : {}) });
    } catch (err) {
      return errorReply(reply, err);
    }
  });

  app.post("/v1/sandboxes/:id/files/read", async (req, reply) => {
    const body = req.body as { path: string; max_bytes: number };
    try {
      const file = await provider.readFile(idOf(req), body.path, body.max_bytes);
      return reply
        .header("content-type", "application/octet-stream")
        .header("x-ergando-size", String(file.size))
        .header("x-ergando-truncated", file.truncated ? "1" : "0")
        .send(file.content);
    } catch (err) {
      return errorReply(reply, err);
    }
  });

  app.post("/v1/sandboxes/:id/files/write", tarBody, async (req, reply) => {
    const dir = String((req.query as { dir?: string }).dir ?? "");
    try {
      await provider.writeFiles(idOf(req), dir, await untar(req.body as Buffer));
      return reply.code(204).send();
    } catch (err) {
      return errorReply(reply, err);
    }
  });

  app.post("/v1/sandboxes/:id/files/collect", async (req, reply) => {
    const body = req.body as { dir: string; max_files: number; max_bytes: number; files?: Array<{ path: string; size: number }> };
    try {
      const only = Array.isArray(body.files) ? { files: body.files.map((f) => ({ path: String(f.path), size: Number(f.size) || 0 })) } : {};
      const { files, skipped } = await provider.collectFiles(idOf(req), body.dir, { max_files: body.max_files, max_bytes: body.max_bytes }, only);
      return reply
        .header("content-type", "application/x-tar")
        .header("x-ergando-skipped", skippedHeader(skipped))
        .send(Readable.from([await tarOf(files)]));
    } catch (err) {
      return errorReply(reply, err);
    }
  });

  app.post("/v1/sandboxes/:id/skills/:name", tarBody, async (req, reply) => {
    const { name } = req.params as { name: string };
    const version = Number((req.query as { version?: string }).version);
    try {
      if (!Number.isInteger(version) || version < 0) throw new SandboxRefusal("Keine Version des Bündels");
      await provider.stageSkill(idOf(req), name, version, await untar(req.body as Buffer));
      return reply.code(204).send();
    } catch (err) {
      return errorReply(reply, err);
    }
  });

  app.post("/v1/sandboxes/:id/memory", async (req, reply) => {
    const body = (req.body ?? {}) as { list?: boolean; verify?: unknown };
    try {
      const verify = Array.isArray(body.verify) ? body.verify.map(String) : [];
      return surveyToWire(await provider.surveyMemory(idOf(req), { list: body.list === true, verify }));
    } catch (err) {
      return errorReply(reply, err);
    }
  });

  app.post("/v1/sandboxes/:id/memory/:name", tarBody, async (req, reply) => {
    const { name } = req.params as { name: string };
    try {
      const id = idOf(req);
      return await provider.stageMemory(id, name, memoryOpOf(await untar(req.body as Buffer)));
    } catch (err) {
      return errorReply(reply, err);
    }
  });

  app.addHook("onClose", async () => {
    for (const c of execs.values()) c.abort();
  });
  return app;
}
