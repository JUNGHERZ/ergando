// Client ID Metadata Documents (draft-ietf-oauth-client-id-metadata-document,
// the way the MCP specification of 2025-11-25 prefers): a client whose
// client_id is an https address describes itself in a JSON document at that
// very address. Ergando fetches it when the client asks for a sign-in, checks
// it and keeps a good one for a while; whoever controls that host controls the
// client, so its host is shown on the consent page as checked.
//
// Because the address comes from whoever opens the sign-in page, the fetch is
// fenced in like a watcher's check (src/tools/watch-http.ts): https on port
// 443 only, a host name (no IP address), every address it resolves to public,
// the connection pinned to those addresses, no redirect followed, 5 seconds,
// 64 KB, JSON only. A document that fails is not kept (the draft forbids
// caching errors), and only a few fetches run at once. Its name is looked up
// in a pool of its own (src/tools/names.ts), so that names that never answer
// hold up no webhook, watcher or sandbox; a host that gave no answer at all is
// not asked again for ten minutes, and the consent page lets one address
// fetch only so many documents a minute.

import { request } from "node:https";
import { isIP } from "node:net";
import { OAuthClientMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import { isInternalAddress, pinnedLookup } from "../tools/watch-http.js";
import { documentNames } from "../tools/names.js";
import type { ClientView } from "../core/oauth-store.js";
import { MAX_URI, cleanName } from "./oauth-rules.js";

/** How long one fetch may take, lookup included */
export const DOCUMENT_TIMEOUT_MS = 5000;
/** The most of a document Ergando reads */
export const DOCUMENT_MAX_BYTES = 64 * 1024;
/** How long a good document is kept without a cache-control of its own */
const KEEP_MS = 10 * 60_000;
/** The longest a document's max-age keeps it */
const KEEP_MAX_MS = 86_400_000;
/** Documents kept at most */
const MAX_KEPT = 100;
/** Fetches at once */
const MAX_FETCHES = 4;
/** A host that gave no answer (its name, its connection) is not asked again for this long */
const FAILED_KEEP_MS = 10 * 60_000;
/** Such hosts kept at most */
const MAX_FAILED = 1000;

/** Why a document did not do; the consent page says it in the user's language (oauth.why.*) */
export type DocumentProblem =
  | "form"
  | "unreachable"
  | "internal"
  | "status"
  | "redirect"
  | "type"
  | "size"
  | "json"
  | "client_id"
  | "public"
  | "redirect_uris"
  | "busy"
  | "recent"
  | "limited";

export class DocumentError extends Error {
  constructor(readonly why: DocumentProblem) {
    super(why);
  }
}

export interface DocumentAnswer {
  status: number;
  contentType: string;
  cacheControl: string;
  body: string;
  /** More than DOCUMENT_MAX_BYTES came */
  tooLarge: boolean;
}

/** Fetches a document; throws a DocumentError (internal, unreachable) when there is no answer */
export type ClientDocumentGet = (url: string) => Promise<DocumentAnswer>;

/** Whether a client_id is meant as a metadata document: an https address */
export function isDocumentClientId(clientId: string): boolean {
  return /^https:\/\//i.test(clientId);
}

/**
 * Why a client_id cannot name a document, or null: https without user name, port 443, a host name (no IP
 * address), a path other than "/" without dot segments, no fragment (draft §3).
 */
export function documentUrlProblem(clientId: string): DocumentProblem | null {
  if (clientId.length > MAX_URI || clientId.includes("#")) return "form";
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return "form";
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port !== "" && url.port !== "443")) return "form";
  if (url.pathname === "/" || /(^|\/)\.\.?(\/|$)/.test(clientId.replace(/^https:\/\/[^/]*/i, ""))) return "form";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return isInternalAddress(host) ? "internal" : "form";
  return null;
}

/**
 * The guarded GET: the name resolved once, every address public, the connection pinned to them, no redirect
 * followed (a 3xx is an answer like any other), at most DOCUMENT_MAX_BYTES read, all within DOCUMENT_TIMEOUT_MS.
 */
export const guardedDocumentGet: ClientDocumentGet = async (raw) => {
  const url = new URL(raw);
  const host = url.hostname.replace(/\.$/, "");
  const deadlineAt = Date.now() + DOCUMENT_TIMEOUT_MS;
  const left = (): number => deadlineAt - Date.now();
  let addresses;
  try {
    addresses = await documentNames.lookup(host, deadlineAt);
  } catch {
    throw new DocumentError("unreachable");
  }
  if (addresses.length === 0) throw new DocumentError("unreachable");
  if (addresses.some((a) => isInternalAddress(a.address))) throw new DocumentError("internal");
  const budget = Math.max(1, left());
  return new Promise<DocumentAnswer>((resolve, reject) => {
    const fail = (): void => reject(new DocumentError("unreachable"));
    const req = request(
      {
        protocol: "https:",
        hostname: host,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        servername: host,
        headers: { "user-agent": "Ergando-OAuth/1", accept: "application/json" },
        timeout: budget,
        lookup: pinnedLookup(host, addresses),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const answer = (tooLarge: boolean): DocumentAnswer => ({
          status: res.statusCode ?? 0,
          contentType: String(res.headers["content-type"] ?? ""),
          cacheControl: String(res.headers["cache-control"] ?? ""),
          body: tooLarge ? "" : Buffer.concat(chunks).toString("utf8"),
          tooLarge,
        });
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > DOCUMENT_MAX_BYTES) {
            res.destroy();
            resolve(answer(true));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve(answer(false)));
        res.on("error", fail);
      },
    );
    const deadline = setTimeout(() => req.destroy(new Error("timeout")), budget);
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => {
      clearTimeout(deadline);
      fail();
    });
    req.on("close", () => clearTimeout(deadline));
    req.end();
  });
};

/** A client as its document describes it */
export interface ClientDocument {
  client_id: string;
  name: string;
  host: string;
  redirect_uris: string[];
  refresh: boolean;
}

/** How long a document may be kept: its max-age up to a day, nothing with no-store or no-cache, else ten minutes */
function keepFor(cacheControl: string): number {
  const cc = cacheControl.toLowerCase();
  if (/(^|[\s,])(no-store|no-cache)([\s,=]|$)/.test(cc)) return 0;
  const m = /(^|[\s,])max-age=(\d{1,10})([\s,]|$)/.exec(cc);
  return m ? Math.min(Number(m[2]) * 1000, KEEP_MAX_MS) : KEEP_MS;
}

/** Reads and checks a fetched document (draft §4): its own address as client_id, a public client, return addresses */
export function readDocument(clientId: string, answer: DocumentAnswer): ClientDocument {
  if (answer.status >= 300 && answer.status < 400) throw new DocumentError("redirect");
  if (answer.status !== 200) throw new DocumentError("status");
  if (answer.tooLarge) throw new DocumentError("size");
  const type = answer.contentType.split(";")[0]!.trim().toLowerCase();
  if (type !== "application/json" && !/^application\/[a-z0-9.+-]+\+json$/.test(type)) throw new DocumentError("type");
  let raw: unknown;
  try {
    raw = JSON.parse(answer.body);
  } catch {
    throw new DocumentError("json");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new DocumentError("json");
  const doc = raw as Record<string, unknown>;
  // The document must name exactly the address it was fetched from: else anyone could copy another's
  if (doc["client_id"] !== clientId) throw new DocumentError("client_id");
  // Only public clients: no secret, and no other way to authenticate at the token endpoint
  if ("client_secret" in doc || "client_secret_expires_at" in doc) throw new DocumentError("public");
  const parsed = OAuthClientMetadataSchema.safeParse(doc);
  if (!parsed.success) throw new DocumentError("json");
  const m = parsed.data;
  if (m.token_endpoint_auth_method !== undefined && m.token_endpoint_auth_method !== "none") throw new DocumentError("public");
  if (m.redirect_uris.length === 0) throw new DocumentError("redirect_uris");
  const grants = m.grant_types ?? ["authorization_code", "refresh_token"];
  if (!grants.includes("authorization_code")) throw new DocumentError("json");
  const host = new URL(clientId).hostname.toLowerCase();
  return {
    client_id: clientId,
    name: cleanName(m.client_name) || host,
    host,
    redirect_uris: m.redirect_uris,
    refresh: grants.includes("refresh_token"),
  };
}

/**
 * The documents of the clients that identify by an address: fetched when needed, a good one kept as its
 * cache-control allows (ten minutes without, a day at most), the same document fetched once at a time.
 */
export class ClientDocuments {
  private readonly kept = new Map<string, { doc: ClientDocument; until: number }>();
  private readonly fetching = new Map<string, Promise<ClientDocument>>();
  /** Hosts that gave no answer lately, until when they are not asked */
  private readonly failed = new Map<string, number>();

  constructor(
    private readonly get: () => ClientDocumentGet,
    private readonly now: () => number = Date.now,
  ) {}

  private async load(clientId: string, beforeFetch?: () => void): Promise<ClientDocument> {
    const kept = this.kept.get(clientId);
    if (kept && kept.until > this.now()) return kept.doc;
    this.kept.delete(clientId);
    const running = this.fetching.get(clientId);
    if (running) return running;
    const host = new URL(clientId).hostname.toLowerCase();
    const failed = this.failed.get(host);
    if (failed !== undefined && failed > this.now()) throw new DocumentError("recent");
    this.failed.delete(host);
    if (this.fetching.size >= MAX_FETCHES) throw new DocumentError("busy");
    beforeFetch?.();
    const job = (async () => {
      let answer: DocumentAnswer;
      try {
        answer = await this.get()(clientId);
      } catch (err) {
        // No answer at all, or an internal address: the host is not asked again for a while
        if (!(err instanceof DocumentError) || err.why === "unreachable" || err.why === "internal") {
          if (this.failed.size >= MAX_FAILED) this.failed.delete(this.failed.keys().next().value!);
          this.failed.set(host, this.now() + FAILED_KEEP_MS);
        }
        throw err;
      }
      const doc = readDocument(clientId, answer);
      const keep = keepFor(answer.cacheControl);
      if (keep > 0) {
        if (this.kept.size >= MAX_KEPT) this.kept.delete(this.kept.keys().next().value!);
        this.kept.set(clientId, { doc, until: this.now() + keep });
      }
      return doc;
    })();
    this.fetching.set(clientId, job);
    try {
      return await job;
    } finally {
      this.fetching.delete(clientId);
    }
  }

  /**
   * The client an address names, with the return addresses its document lists (a requested one must be among
   * them, as with a registered client). Throws a DocumentError that says why not. `beforeFetch` runs when the
   * document has to be fetched (not when it is kept, or its host failed lately) and may refuse with a DocumentError.
   */
  async resolve(clientId: string, beforeFetch?: () => void): Promise<{ client: ClientView; redirect_uris: string[] }> {
    const problem = documentUrlProblem(clientId);
    if (problem) throw new DocumentError(problem);
    let doc: ClientDocument;
    try {
      doc = await this.load(clientId, beforeFetch);
    } catch (err) {
      throw err instanceof DocumentError ? err : new DocumentError("unreachable");
    }
    return {
      client: { client_id: doc.client_id, name: doc.name, host: doc.host, verified: true, refresh: doc.refresh },
      redirect_uris: doc.redirect_uris,
    };
  }
}
