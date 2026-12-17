// Notion's REST API, with an internal integration's token:
// one version pinned, the base fixed to api.notion.com (only tests point it
// elsewhere, through ERGANDO_NOTION_API_URL), paging within bounds (a cursor
// never twice, a bounded number of requests, smaller pages when an answer is
// too large), waits on 429 with Retry-After (else the backoff) and bounded
// retries on 5xx for calls that may run twice, a deadline per request. A write
// whose outcome cannot be known (cut off, a 5xx, an answer that cannot be
// read) is unclear and never repeated. Errors are codes said in the caller's
// language; the token never appears in an error, a log line or an event.

import { createHash } from "node:crypto";
import { said, SaidError, type Said } from "../i18n/said.js";

/** The Notion-Version every request names (data sources since 2025-09-03; Markdown v2 the default since 2026-12-01) */
export const NOTION_VERSION = "2026-12-01";
export const NOTION_API = "https://api.notion.com";
/** Tests only: where the client goes instead of api.notion.com */
export const NOTION_API_ENV = "ERGANDO_NOTION_API_URL";

/** The base of every request: api.notion.com, or the test's fake */
export function notionBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const own = env[NOTION_API_ENV]?.trim();
  return own ? own.replace(/\/+$/, "") : NOTION_API;
}

/** Whether the base is a test's fake (ERGANDO_NOTION_API_URL): files then come from it without the guarded fetch */
export function testBase(env: NodeJS.ProcessEnv = process.env): string | null {
  const own = env[NOTION_API_ENV]?.trim();
  return own ? own.replace(/\/+$/, "") : null;
}

// ---------- IDs ----------

function dashed(hex: string): string {
  const h = hex.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * A Notion ID from what a person pastes: the ID with or without dashes, a
 * `collection://` data source URL, or a page's or database's link (the ID is
 * the last 32 hex digits of the path; `?v=` names a view and is ignored,
 * `?p=` a page opened on top). Null when there is none.
 */
export function notionId(input: string): string | null {
  const s = input.trim().replace(/^collection:\/\//i, "");
  if (!s) return null;
  if (/^[0-9a-f-]+$/i.test(s)) {
    const hex = s.replace(/-/g, "");
    return hex.length === 32 ? dashed(hex) : null;
  }
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const peek = url.searchParams.get("p");
  if (peek && /^[0-9a-f]{32}$/i.test(peek.replace(/-/g, ""))) return dashed(peek.replace(/-/g, ""));
  const segments = url.pathname.split("/").filter(Boolean).reverse();
  for (const seg of segments) {
    const m = /([0-9a-f]{32})$/i.exec(seg.replace(/-/g, ""));
    if (m) return dashed(m[1]!);
  }
  return null;
}

/** IDs compare without dashes and case */
export function sameId(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a.replace(/-/g, "").toLowerCase() === b.replace(/-/g, "").toLowerCase();
}

// ---------- Errors ----------

export type NotionFailure =
  | "unauthorized"
  | "not_found"
  | "restricted"
  | "rate_limited"
  | "invalid"
  | "conflict"
  | "unavailable"
  | "timeout"
  | "network"
  | "bad_answer"
  | "too_large";

/** A refusal or failure of Notion's API, said in the caller's language; never with the token */
export class NotionError extends SaidError {
  constructor(
    readonly failure: NotionFailure,
    said: Said,
    readonly detail: { status?: number; code?: string; uncertain?: boolean } = {},
  ) {
    super(said);
    this.name = "NotionError";
  }
  /** A change that may have happened (cut off, or a 5xx to a write): never repeated */
  get uncertain(): boolean {
    return this.detail.uncertain === true;
  }
}

/** What the error is about, for "not found": a page, a database or data source, a comment's page */
export type NotionWhat = { kind: "page" | "database" | "data_source" | "user" | "file"; id: string };

// ---------- Objects (the parts Ergando reads) ----------

export interface RichText {
  plain_text?: string;
  href?: string | null;
}

export interface NotionUser {
  object: "user";
  id: string;
  name?: string | null;
  type?: string;
  person?: { email?: string };
}

export interface PropertySchema {
  id: string;
  name: string;
  type: string;
  select?: { options?: Array<{ id?: string; name: string }> };
  multi_select?: { options?: Array<{ id?: string; name: string }> };
  status?: { options?: Array<{ id?: string; name: string }>; groups?: Array<{ name: string; option_ids?: string[] }> };
}

export interface DataSource {
  object: "data_source";
  id: string;
  title?: RichText[];
  parent?: { type?: string; database_id?: string };
  properties: Record<string, PropertySchema>;
}

export interface Database {
  object: "database";
  id: string;
  title?: RichText[];
  data_sources?: Array<{ id: string; name?: string }>;
}

export type PropertyValue = { id?: string; type: string } & Record<string, unknown>;

export interface NotionPage {
  object: "page";
  id: string;
  created_time?: string;
  last_edited_time: string;
  created_by?: { id: string };
  last_edited_by?: { id: string };
  parent?: { type?: string; data_source_id?: string; database_id?: string; page_id?: string };
  in_trash?: boolean;
  archived?: boolean;
  is_archived?: boolean;
  url?: string;
  properties: Record<string, PropertyValue>;
}

export interface PageMarkdown {
  object: "page_markdown";
  id: string;
  markdown: string;
  truncated?: boolean;
  unknown_block_ids?: string[];
}

export interface QueryAnswer {
  results: Array<NotionPage | { object: string; id: string }>;
  has_more: boolean;
  next_cursor: string | null;
  request_status?: { type?: string; incomplete_reason?: string };
}

/** The pages of a query as far as they were read */
export interface QueryPages {
  pages: NotionPage[];
  /** Notion had no more pages and called no answer incomplete: whatever is not among them is not in the set */
  complete: boolean;
  /** Notion still had pages when the read stopped (the limit, or the most requests one read makes) */
  more: boolean;
}

// ---------- Client ----------

export interface NotionClientOptions {
  token: string;
  /** Default: notionBaseUrl() */
  baseUrl?: string;
  /** The deadline of one request (default 30 s) */
  timeoutMs?: number;
  /** Tries in all for a request that may be repeated (default 4) */
  maxAttempts?: number;
  /** The longest Ergando waits on one Retry-After (default 30 s); a longer wait ends the call */
  maxWaitMs?: number;
  /** Tests: the wait between two tries */
  sleep?: (ms: number) => Promise<void>;
  /** Tests: another fetch */
  fetch?: typeof fetch;
}

interface RequestOptions {
  query?: Record<string, string | readonly string[] | undefined>;
  body?: unknown;
  /** May the request run twice? GETs, queries and setting properties may; creating, appending and commenting may not */
  idempotent: boolean;
  /** What a 404 is about */
  what?: NotionWhat;
  signal?: AbortSignal;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** The most of an answer Ergando reads (a page's Markdown is the largest) */
const MAX_ANSWER_BYTES = 16 * 1024 * 1024;
/**
 * Requests one read of a query makes at most, for each page of `limit` pages
 * it may need, and a few more: answers with few or no pages and has_more
 * end there instead of paging on forever.
 */
const QUERY_REQUESTS_PER_PAGE = 2;
const QUERY_REQUESTS_SLACK = 10;

export class NotionClient {
  private readonly base: string;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly maxWaitMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly fetcher: typeof fetch;

  constructor(private readonly o: NotionClientOptions) {
    this.base = (o.baseUrl ?? notionBaseUrl()).replace(/\/+$/, "");
    this.timeoutMs = o.timeoutMs ?? 30_000;
    this.maxAttempts = Math.max(1, o.maxAttempts ?? 4);
    this.maxWaitMs = o.maxWaitMs ?? 30_000;
    this.sleep = o.sleep ?? realSleep;
    this.fetcher = o.fetch ?? fetch;
  }

  /** A short fingerprint of the token (which integration), never the token */
  get tokenTag(): string {
    return createHash("sha256").update(this.o.token).digest("hex").slice(0, 12);
  }

  /** Words from Notion, cleaned of the token should it ever appear in them, and kept short */
  private scrub(text: string): string {
    const t = this.o.token ? text.split(this.o.token).join("***") : text;
    return t.length > 300 ? `${t.slice(0, 300)}…` : t;
  }

  private backoff(attempt: number): number {
    return Math.min(500 * 2 ** (attempt - 1), 8_000) + Math.floor(Math.random() * 250);
  }

  /** The wait between two tries, cut short when the caller's signal ends the call (a look's deadline) */
  private async pause(ms: number, signal?: AbortSignal): Promise<void> {
    if (!signal) return this.sleep(ms);
    signal.throwIfAborted();
    let stop = (): void => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      const on = (): void => reject(signal.reason as Error);
      signal.addEventListener("abort", on, { once: true });
      stop = () => signal.removeEventListener("abort", on);
    });
    try {
      await Promise.race([this.sleep(ms), aborted]);
    } finally {
      stop();
    }
  }

  async request<T>(method: "GET" | "POST" | "PATCH", path: string, opts: RequestOptions): Promise<T> {
    const url = new URL(`${this.base}${path}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v === undefined) continue;
      if (typeof v === "string") url.searchParams.append(k, v);
      else for (const x of v) url.searchParams.append(k, x);
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.o.token}`,
      "notion-version": NOTION_VERSION,
      accept: "application/json",
      "user-agent": "Ergando",
    };
    const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    if (body !== undefined) headers["content-type"] = "application/json";
    let lastUnavailable: { status: number; code: string } | null = null;
    for (let attempt = 1; ; attempt++) {
      const timer = AbortSignal.timeout(this.timeoutMs);
      const signal = opts.signal ? AbortSignal.any([timer, opts.signal]) : timer;
      let res: Response;
      try {
        res = await this.fetcher(url, { method, headers, ...(body !== undefined ? { body } : {}), signal, redirect: "error" });
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        const timedOut = timer.aborted;
        if (opts.idempotent && attempt < this.maxAttempts) {
          await this.pause(this.backoff(attempt), opts.signal);
          continue;
        }
        if (!opts.idempotent && method !== "GET") {
          // The request may have reached Notion: a change is never repeated
          throw new NotionError(
            timedOut ? "timeout" : "network",
            said("notion.uncertain", { reason: timedOut ? said("notion.timeout", { seconds: Math.round(this.timeoutMs / 1000) }) : this.scrub(causeOf(err)) }),
            { uncertain: true },
          );
        }
        throw timedOut
          ? new NotionError("timeout", said("notion.timeout", { seconds: Math.round(this.timeoutMs / 1000) }))
          : new NotionError("network", said("notion.network", { message: this.scrub(causeOf(err)) }));
      }
      // A change Notion may have made (a 2xx, or a 5xx) whose answer cannot be read is unclear: never repeated, a
      // human looks; a refusal (4xx) changed nothing
      const unclear = !opts.idempotent && method !== "GET" && (res.ok || res.status >= 500);
      let text: string;
      try {
        text = await readCapped(res, MAX_ANSWER_BYTES);
      } catch (err) {
        if (err instanceof NotionError) {
          if (unclear) throw new NotionError(err.failure, said("notion.uncertain", { reason: err.said }), { status: res.status, uncertain: true });
          throw err;
        }
        if (unclear) throw new NotionError("network", said("notion.uncertain", { reason: this.scrub(causeOf(err)) }), { status: res.status, uncertain: true });
        if (opts.signal?.aborted) throw err;
        if (opts.idempotent && attempt < this.maxAttempts) {
          await this.pause(this.backoff(attempt), opts.signal);
          continue;
        }
        throw new NotionError("network", said("notion.network", { message: this.scrub(causeOf(err)) }), { uncertain: !opts.idempotent });
      }
      if (res.ok) {
        try {
          return JSON.parse(text) as T;
        } catch {
          if (unclear) throw new NotionError("bad_answer", said("notion.uncertain", { reason: said("notion.bad_answer") }), { status: res.status, uncertain: true });
          throw new NotionError("bad_answer", said("notion.bad_answer"), { status: res.status });
        }
      }
      const error = parseError(text);
      const code = error.code ?? "";
      const message = this.scrub(error.message ?? "");
      if (res.status === 429 || res.status === 529 || code === "rate_limited") {
        // Blocked for good: no wait helps
        if (error.reason === "public_api_request_blocked") {
          throw new NotionError("restricted", said("notion.restricted", { message: message || code }), { status: res.status, code });
        }
        // Seconds as Notion gives them; without the header (or an empty one) the backoff: Number(null) is 0
        const raw = res.headers.get("retry-after")?.trim() ?? "";
        const header = raw === "" ? Number.NaN : Number(raw);
        const waitMs = Number.isFinite(header) && header >= 0 ? header * 1000 : this.backoff(attempt);
        if (attempt < this.maxAttempts && waitMs <= this.maxWaitMs) {
          await this.pause(waitMs + Math.floor(Math.random() * 100), opts.signal);
          continue;
        }
        throw new NotionError("rate_limited", said("notion.rate_limited", { seconds: Math.ceil(waitMs / 1000), tries: attempt }), { status: res.status, code: code || "rate_limited" });
      }
      if (res.status >= 500) {
        lastUnavailable = { status: res.status, code: code || "server_error" };
        if (opts.idempotent && attempt < this.maxAttempts) {
          await this.pause(this.backoff(attempt), opts.signal);
          continue;
        }
        if (!opts.idempotent) {
          throw new NotionError("unavailable", said("notion.uncertain", { reason: `${res.status} ${lastUnavailable.code}` }), { status: res.status, code, uncertain: true });
        }
        throw new NotionError("unavailable", said("notion.unavailable", { status: res.status, code: lastUnavailable.code, tries: attempt }), { status: res.status, code });
      }
      if (res.status === 401) throw new NotionError("unauthorized", said("notion.unauthorized"), { status: 401, code });
      if (res.status === 404) throw new NotionError("not_found", notFoundSaid(opts.what), { status: 404, code });
      if (res.status === 403) throw new NotionError("restricted", said("notion.restricted", { message: message || code }), { status: 403, code });
      if (res.status === 409) throw new NotionError("conflict", said("notion.conflict", { message: message || code }), { status: 409, code });
      throw new NotionError("invalid", said("notion.invalid", { code: code || String(res.status), message }), { status: res.status, code });
    }
  }

  me(signal?: AbortSignal): Promise<NotionUser> {
    return this.request<NotionUser>("GET", "/v1/users/me", { idempotent: true, ...(signal ? { signal } : {}) });
  }

  /**
   * A user of the workspace, a person or a bot (`type`). Notion answers 403
   * when the integration may not read user information.
   */
  user(id: string, signal?: AbortSignal): Promise<NotionUser> {
    const clean = notionId(id);
    if (!clean) return Promise.reject(new NotionError("invalid", said("notion.bad_id", { value: id.slice(0, 200) })));
    return this.request<NotionUser>("GET", `/v1/users/${clean}`, { idempotent: true, what: { kind: "user", id: clean }, ...(signal ? { signal } : {}) });
  }

  database(id: string, signal?: AbortSignal): Promise<Database> {
    return this.request<Database>("GET", `/v1/databases/${id}`, { idempotent: true, what: { kind: "database", id }, ...(signal ? { signal } : {}) });
  }

  dataSource(id: string, signal?: AbortSignal): Promise<DataSource> {
    return this.request<DataSource>("GET", `/v1/data_sources/${id}`, { idempotent: true, what: { kind: "data_source", id }, ...(signal ? { signal } : {}) });
  }

  /**
   * The data source a person means: a database's (when it holds exactly one)
   * or the data source itself. A database with several asks for the one.
   */
  async resolveDataSource(input: string, signal?: AbortSignal): Promise<DataSource> {
    const id = notionId(input);
    if (!id) throw new NotionError("invalid", said("notion.bad_id", { value: input.slice(0, 200) }));
    try {
      const db = await this.database(id, signal);
      const sources = db.data_sources ?? [];
      if (sources.length === 0) throw new NotionError("invalid", said("notion.no_sources", { id }));
      if (sources.length > 1) {
        throw new NotionError("invalid", said("notion.several_sources", { id, count: sources.length, list: sources.map((s) => `${s.name ?? "?"} (${s.id})`).join(", ") }));
      }
      return await this.dataSource(sources[0]!.id, signal);
    } catch (err) {
      // Not a database (or none the integration sees): perhaps the data source itself
      if (!(err instanceof NotionError) || err.failure !== "not_found") throw err;
      try {
        return await this.dataSource(id, signal);
      } catch (inner) {
        if (inner instanceof NotionError && inner.failure === "not_found") {
          throw new NotionError("not_found", notFoundSaid({ kind: "database", id }), inner.detail);
        }
        throw inner;
      }
    }
  }

  /** One page of a query; `properties` names the properties the pages carry (only the title without) */
  query(
    dataSourceId: string,
    o: { filter?: unknown; sorts?: unknown[]; cursor?: string; pageSize?: number; properties?: readonly string[]; signal?: AbortSignal },
  ): Promise<QueryAnswer> {
    return this.request<QueryAnswer>("POST", `/v1/data_sources/${dataSourceId}/query`, {
      idempotent: true,
      what: { kind: "data_source", id: dataSourceId },
      ...(o.properties && o.properties.length > 0 ? { query: { filter_properties: o.properties } } : {}),
      body: {
        ...(o.filter !== undefined ? { filter: o.filter } : {}),
        ...(o.sorts ? { sorts: o.sorts } : {}),
        ...(o.cursor ? { start_cursor: o.cursor } : {}),
        page_size: Math.min(100, Math.max(1, o.pageSize ?? 100)),
      },
      ...(o.signal ? { signal: o.signal } : {}),
    });
  }

  /**
   * The pages of a query up to `limit`, within bounds: a cursor
   * Notion gives twice is refused, one read makes a bounded number of
   * requests, and an answer too large to read is asked for again in smaller
   * pages, down to one page at a time. Complete only when Notion had no more
   * and called none of the answers incomplete.
   */
  async queryAll(
    dataSourceId: string,
    o: { filter?: unknown; sorts?: unknown[]; properties?: readonly string[]; limit: number; signal?: AbortSignal },
  ): Promise<QueryPages> {
    const pages: NotionPage[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let complete = true;
    let size = Math.min(100, Math.max(1, o.limit));
    let requests = 0;
    for (;;) {
      // Answers with few or no pages and has_more: the read ends after its requests, as one that reached its limit
      if (requests >= QUERY_REQUESTS_PER_PAGE * Math.ceil(o.limit / size) + QUERY_REQUESTS_SLACK) return { pages, complete: false, more: true };
      requests++;
      const left = o.limit - pages.length;
      let answer: QueryAnswer;
      try {
        answer = await this.query(dataSourceId, { ...o, pageSize: Math.min(size, Math.max(1, left)), ...(cursor ? { cursor } : {}) });
      } catch (err) {
        // Too large to read at once (long titles, many properties): the same place again, in smaller pages
        if (err instanceof NotionError && err.failure === "too_large" && size > 1) {
          size = Math.max(1, Math.floor(size / 2));
          continue;
        }
        throw err;
      }
      for (const r of answer.results) if (r.object === "page") pages.push(r as NotionPage);
      // Any answer Notion calls incomplete makes the whole read incomplete, not only the last one
      if (answer.request_status?.type === "incomplete") complete = false;
      if (!answer.has_more || !answer.next_cursor) return { pages, complete, more: false };
      if (pages.length >= o.limit) return { pages: pages.slice(0, o.limit), complete: false, more: true };
      if (cursors.has(answer.next_cursor)) throw new NotionError("bad_answer", said("notion.cursor_repeated"));
      cursors.add(answer.next_cursor);
      cursor = answer.next_cursor;
    }
  }

  page(id: string, signal?: AbortSignal): Promise<NotionPage> {
    return this.request<NotionPage>("GET", `/v1/pages/${id}`, { idempotent: true, what: { kind: "page", id }, ...(signal ? { signal } : {}) });
  }

  pageMarkdown(id: string, signal?: AbortSignal): Promise<PageMarkdown> {
    return this.request<PageMarkdown>("GET", `/v1/pages/${id}/markdown`, {
      idempotent: true,
      what: { kind: "page", id },
      query: { markdown_version: "v2" },
      ...(signal ? { signal } : {}),
    });
  }

  /** Sets properties; the same values twice change nothing more (idempotent) */
  updateProperties(id: string, properties: Record<string, unknown>, signal?: AbortSignal): Promise<NotionPage> {
    return this.request<NotionPage>("PATCH", `/v1/pages/${id}`, { idempotent: true, what: { kind: "page", id }, body: { properties }, ...(signal ? { signal } : {}) });
  }

  /** Markdown as blocks at the end of the page; never repeated */
  appendMarkdown(id: string, markdown: string, signal?: AbortSignal): Promise<PageMarkdown> {
    return this.request<PageMarkdown>("PATCH", `/v1/pages/${id}/markdown`, {
      idempotent: false,
      what: { kind: "page", id },
      body: { type: "insert_content", insert_content: { content: markdown, position: { type: "end" } }, markdown_version: "v2" },
      ...(signal ? { signal } : {}),
    });
  }

  /** A page in a data source, with properties and Markdown content; never repeated */
  createPage(dataSourceId: string, properties: Record<string, unknown>, markdown?: string, signal?: AbortSignal): Promise<NotionPage> {
    return this.request<NotionPage>("POST", "/v1/pages", {
      idempotent: false,
      what: { kind: "data_source", id: dataSourceId },
      body: {
        parent: { type: "data_source_id", data_source_id: dataSourceId },
        properties,
        ...(markdown ? { markdown, markdown_version: "v2" } : {}),
      },
      ...(signal ? { signal } : {}),
    });
  }

  /** A comment on a page; never repeated */
  comment(pageId: string, markdown: string, signal?: AbortSignal): Promise<{ object: "comment"; id: string }> {
    return this.request<{ object: "comment"; id: string }>("POST", "/v1/comments", {
      idempotent: false,
      what: { kind: "page", id: pageId },
      body: { parent: { page_id: pageId }, markdown, markdown_version: "v2" },
      ...(signal ? { signal } : {}),
    });
  }
}

function causeOf(err: unknown): string {
  const cause = (err as { cause?: { code?: string; message?: string } } | null)?.cause;
  if (cause?.code) return cause.code;
  if (cause?.message) return cause.message;
  return err instanceof Error ? err.message : String(err);
}

function notFoundSaid(what?: NotionWhat): Said {
  if (!what) return said("notion.not_found", { what: said("notion.what_object") });
  const key = what.kind === "page" ? "notion.what_page" : what.kind === "user" ? "notion.what_user" : what.kind === "file" ? "notion.what_file" : "notion.what_database";
  return said("notion.not_found", { what: said(key, { id: what.id }) });
}

function parseError(text: string): { code?: string; message?: string; reason?: string } {
  try {
    const e = JSON.parse(text) as { code?: unknown; message?: unknown; additional_data?: { rate_limit_reason?: unknown } };
    return {
      ...(typeof e.code === "string" ? { code: e.code } : {}),
      ...(typeof e.message === "string" ? { message: e.message } : {}),
      ...(typeof e.additional_data?.rate_limit_reason === "string" ? { reason: e.additional_data.rate_limit_reason } : {}),
    };
  } catch {
    return {};
  }
}

async function readCapped(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new NotionError("too_large", said("notion.too_large", { max: Math.round(max / (1024 * 1024)) }));
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
