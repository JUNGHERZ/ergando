// Remote client: talks to the Fastify API of a running Ergando server. The login
// lives in ~/.ergando/config.json; which server and token a call uses (flags,
// ERGANDO_URL/ERGANDO_TOKEN, the login) decides dispatch.ts. Every request names
// the CLI's language, so the server's error hints come in it too. A token is
// visible ASCII or is not sent, and no error it causes shows it.

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { locale, t } from "./i18n/index.js";

export interface RemoteConfig {
  url: string;
  token: string;
}

/** ~/.ergando: the login and the cached catalogs of the servers */
export function configDir(home: string = homedir()): string {
  return join(home, ".ergando");
}

export function configFile(dir: string = configDir()): string {
  return join(dir, "config.json");
}

/** What a token may hold: visible ASCII (RFC 6750 allows less); anything else would break the header */
const TOKEN_TEXT = /^[\x21-\x7e]+$/;

export function isTokenText(token: string): boolean {
  return TOKEN_TEXT.test(token);
}

export function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export async function loadConfig(dir: string = configDir()): Promise<RemoteConfig | null> {
  try {
    const parsed = JSON.parse(await readFile(configFile(dir), "utf8")) as Partial<RemoteConfig>;
    if (typeof parsed.url === "string" && typeof parsed.token === "string" && parsed.url && parsed.token) {
      return { url: normalizeUrl(parsed.url), token: parsed.token };
    }
    return null;
  } catch {
    return null;
  }
}

/** Saves the login, readable by its owner only; answers the file's path. */
export async function saveConfig(cfg: RemoteConfig, dir: string = configDir()): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = configFile(dir);
  await writeFile(file, JSON.stringify({ url: normalizeUrl(cfg.url), token: cfg.token }, null, 2) + "\n", { mode: 0o600 });
  return file;
}

export async function clearConfig(dir: string = configDir()): Promise<string> {
  const file = configFile(dir);
  await rm(file, { force: true });
  return file;
}

/** An answer of the server that is not 2xx: its status, its sentence, its code and the whole body. */
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    readonly code?: string,
    readonly body?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** The server could not be reached, or did not answer in time. */
export class NetworkError extends Error {}

export interface RequestOptions {
  /** Query parameters; a key may repeat */
  query?: Array<[string, string]>;
  /** Sent as JSON */
  body?: unknown;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;

async function apiError(res: Response, scrub: (text: string) => string): Promise<ApiError> {
  const text = await res.text().catch(() => "");
  try {
    const body = JSON.parse(text) as Record<string, unknown>;
    if (body && typeof body === "object" && !Array.isArray(body)) {
      const message = typeof body.error === "string" ? body.error : res.statusText;
      return new ApiError(res.status, scrub(message), typeof body.code === "string" ? body.code : undefined, body);
    }
  } catch {
    // not JSON: the text, or the status line
  }
  return new ApiError(res.status, scrub(text.trim().slice(0, 300) || res.statusText || String(res.status)));
}

export class ErgandoClient {
  constructor(private cfg: RemoteConfig) {}

  get url(): string {
    return this.cfg.url;
  }

  /** A text with the token taken out, should anything quote it */
  private scrub(text: string): string {
    const token = this.cfg.token;
    return token.length >= 4 ? text.split(token).join("***") : text;
  }

  /** A token that is not visible ASCII is not sent: fetch would refuse it with an error that quotes it */
  private checkToken(): void {
    if (!isTokenText(this.cfg.token)) throw new NetworkError(t("error.bad_token"));
  }

  private headers(json: boolean): Record<string, string> {
    return {
      authorization: `Bearer ${this.cfg.token}`,
      "accept-language": locale(),
      ...(json ? { "content-type": "application/json" } : {}),
    };
  }

  /** A failed fetch as the CLI says it: no answer in time, or which reason the connection gave. */
  private unreachable(err: unknown, timeoutMs: number): NetworkError {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      return new NetworkError(t("error.timeout", { url: this.cfg.url, seconds: Math.round(timeoutMs / 1000) }));
    }
    const cause = err instanceof Error ? (err.cause as { code?: unknown; message?: unknown } | undefined) : undefined;
    const reason = typeof cause?.code === "string" ? cause.code : typeof cause?.message === "string" ? cause.message : err instanceof Error ? err.message : String(err);
    return new NetworkError(t("error.unreachable", { url: this.cfg.url, reason: this.scrub(reason) }));
  }

  /** One call: the parsed JSON of a 2xx answer, an ApiError for any other, a NetworkError without one. */
  async request<T = Record<string, unknown>>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const query = opts.query && opts.query.length > 0 ? `?${new URLSearchParams(opts.query).toString()}` : "";
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.checkToken();
    let res: Response;
    try {
      res = await fetch(`${this.cfg.url}${path}${query}`, {
        method,
        headers: this.headers(opts.body !== undefined),
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw this.unreachable(err, timeoutMs);
    }
    if (!res.ok) throw await apiError(res, (text) => this.scrub(text));
    return (await res.json()) as T;
  }

  private call<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.request<T>(method, path, body !== undefined ? { body } : {});
  }

  /** The open health check: status, version and mode of the server */
  health(): Promise<{ status?: string; version?: string; mode?: string }> {
    return this.request("GET", "/health", { timeoutMs: 10_000 });
  }

  /** The OpenAPI description of the server's command catalog */
  openapi(): Promise<Record<string, unknown>> {
    return this.request("GET", "/api/openapi.json");
  }

  stats(): Promise<{ mode: string; model: string; stats: Record<string, number>; scheduler?: Record<string, unknown> }> {
    return this.call("GET", "/api/stats");
  }
  sources(): Promise<{ sources: Array<{ name: string; kind: string; description: string; enabled: boolean; error?: string | null; params?: Record<string, unknown> }>; webhookQueue: number }> {
    return this.call("GET", "/api/sources");
  }
  agents(): Promise<{
    agents: Array<{
      name: string;
      version?: number;
      description: string;
      model: string | null;
      provider?: string | null;
      tools: string[];
      enabled: boolean;
      pausedReason: string | null;
      restricted?: string | null;
      budget: { max_runs_per_day?: number; max_tokens_per_day?: number } | null;
      usageToday: { runs: number; tokens: number };
      // The skill bundles the agent binds (before 0.8.3 its triggers as "agent/trigger")
      skills: string[];
      triggers?: Array<{ id: string; source: string; description: string | null; enabled: boolean; fastPath: boolean }>;
    }>;
    unbound: string[];
    errors: string[];
  }> {
    return this.call("GET", "/api/agents");
  }
  skills(): Promise<{ skills: Array<{ name: string; description: string; enabled: boolean; fastPath: boolean; agent?: string; blocked?: string | null }>; errors: string[] }> {
    return this.call("GET", "/api/triggers");
  }
  skill(name: string): Promise<{ name: string; frontmatter: Record<string, unknown>; raw: string }> {
    return this.call("GET", `/api/triggers/${encodeURIComponent(name)}`);
  }
  escalations(all = false): Promise<{ escalations: Array<Record<string, unknown>> }> {
    return this.call("GET", `/api/escalations${all ? "?all=1" : ""}`);
  }
  resolveEscalation(id: number): Promise<{ ok: boolean; id: number; already?: boolean }> {
    return this.call("POST", `/api/escalations/${id}/resolve`);
  }
  events(limit = 20): Promise<{ events: Array<Record<string, unknown>> }> {
    return this.call("GET", `/api/events?limit=${limit}`);
  }
  runs(limit = 20): Promise<{ runs: Array<Record<string, unknown>>; running: Array<Record<string, unknown>> }> {
    return this.call("GET", `/api/runs?limit=${limit}`);
  }
  runDetail(id: string): Promise<{ run: Record<string, unknown>; events: Array<Record<string, unknown>> }> {
    return this.call("GET", `/api/runs/${encodeURIComponent(id)}`);
  }
  /** Enqueues a pass — does not execute it. The result arrives via stream(). */
  run(skill?: string): Promise<{ jobId: string; queued: number; deduped: boolean }> {
    return this.call("POST", "/api/run", skill ? { skill } : {});
  }

  /**
   * Follows live events (SSE): /api/stream, or with `path` one run's stream,
   * going on after `lastEventId` (the id: of its last event read).
   * Runs until the signal aborts; a dropped connection is reported to the
   * caller instead of ending silently.
   *
   * Deliberately without automatic reconnect: in the terminal it should be
   * visible when the connection is gone — unlike in the UI, which silently
   * keeps running. Whoever follows a run connects again with the last id.
   */
  async *stream(signal: AbortSignal, opts: { path?: string; lastEventId?: number } = {}): AsyncGenerator<{ type: string; data: Record<string, unknown>; id?: number }> {
    this.checkToken();
    let res: Response;
    try {
      res = await fetch(`${this.cfg.url}${opts.path ?? "/api/stream"}`, {
        headers: { ...this.headers(false), ...(opts.lastEventId !== undefined ? { "last-event-id": String(opts.lastEventId) } : {}) },
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw err;
      throw this.unreachable(err, 0);
    }
    if (!res.ok || !res.body) {
      if (!res.ok) throw await apiError(res, (text) => this.scrub(text));
      throw new ApiError(res.status, t("error.stream", { status: res.status }));
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let sep = buffer.indexOf("\n\n");
      while (sep !== -1) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        sep = buffer.indexOf("\n\n");
        let type = "message";
        let id: number | undefined;
        const dataLines: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith(":")) continue;
          if (line.startsWith("event:")) type = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          else if (line.startsWith("id:")) {
            const n = Number(line.slice(3).trim());
            if (Number.isInteger(n) && n >= 0) id = n;
          }
        }
        if (dataLines.length === 0) continue;
        try {
          yield { type, data: JSON.parse(dataLines.join("\n")) as Record<string, unknown>, ...(id !== undefined ? { id } : {}) };
        } catch {
          // skip incomplete JSON
        }
      }
    }
  }
  reload(): Promise<{ sources?: { added?: string[]; removed?: string[]; errors?: string[] }; agents?: { count?: number } }> {
    return this.call("POST", "/api/reload");
  }
}
