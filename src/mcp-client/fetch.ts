// The guarded fetch of the MCP client: every request Ergando
// makes to an external MCP server, to its authorization server's metadata,
// registration and token endpoints, goes through here. Only https to public
// addresses: the name is resolved once, every address checked, and the
// connection pinned to the checked ones (a second lookup could answer
// differently); no redirect is followed (a 3xx is refused with where it
// pointed); every request has a deadline and every answer a size cap, a
// stream of server-sent events included. ERGANDO_MCP_ALLOW_LOCAL=true allows
// http and https to localhost, 127.0.0.1 and [::1], for tests and `dev` only.
//
// It answers with a WHATWG Response whose body streams, so the SDK's
// Streamable HTTP transport reads server-sent events as they come.

import { request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { LookupAddress } from "node:dns";
import { isInternalAddress, pinnedLookup } from "../tools/watch-http.js";
import { mcpNames } from "../tools/names.js";
import { VERSION } from "../core/version.js";

/** The hosts ERGANDO_MCP_ALLOW_LOCAL opens, as webhooks know them */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** The most one answer of an MCP server holds (a JSON body or one stream of events) */
export const MCP_ANSWER_MAX_BYTES = 8 * 1024 * 1024;
/** The most an answer of an authorization server holds (metadata, registration, tokens) */
export const OAUTH_ANSWER_MAX_BYTES = 256 * 1024;
/** How long a request to an authorization server may take, name resolution included */
export const OAUTH_TIMEOUT_MS = 10_000;

export type McpFetchProblem = "invalid" | "https" | "credentials" | "ip" | "internal" | "unresolved" | "redirect" | "timeout" | "too_large" | "network" | "aborted";

/**
 * Why a request did not go out or did not come back whole. `sent`: the
 * request reached the server (an answer cut off, a deadline after sending),
 * so a call that changes something may have happened.
 */
export class McpFetchError extends Error {
  constructor(
    readonly code: McpFetchProblem,
    message: string,
    readonly sent = false,
  ) {
    super(message);
    this.name = "McpFetchError";
  }
}

/** What is wrong with an address before any request: scheme, credentials, IP literals, local hosts; null when it may be asked */
export function mcpUrlProblem(raw: string, allowLocal: boolean): { code: McpFetchProblem; message: string } | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { code: "invalid", message: `„${raw.slice(0, 80)}“ ist keine Adresse.` };
  }
  if (url.username || url.password) return { code: "credentials", message: "Eine Adresse mit Zugangsdaten nimmt Ergando nicht." };
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const local = LOCAL_HOSTS.has(host);
  if (url.protocol === "http:") return allowLocal && local ? null : { code: "https", message: "Nur https-Adressen (http nur für localhost mit ERGANDO_MCP_ALLOW_LOCAL)." };
  if (url.protocol !== "https:") return { code: "https", message: "Nur https-Adressen." };
  if (local) return allowLocal ? null : { code: "internal", message: `${host} ist eine interne Adresse; MCP-Server erreicht Ergando nur im öffentlichen Netz.` };
  if (isIP(host.replace(/^\[|\]$/g, ""))) return { code: "ip", message: "Nur Hostnamen, keine IP-Adressen." };
  return null;
}

/** The addresses a host may be reached at, checked: all public, or the loopback of a local host where allowed */
async function addressesOf(url: URL, allowLocal: boolean, left: () => number): Promise<LookupAddress[] | null> {
  const host = url.hostname.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  if (allowLocal && LOCAL_HOSTS.has(url.hostname.toLowerCase().replace(/\.$/, ""))) return null;
  let addresses: LookupAddress[];
  try {
    // The name servers asked directly, in a pool of its own, called off at the deadline
    addresses = await mcpNames.lookup(host, Date.now() + Math.max(1, left()));
  } catch {
    throw new McpFetchError("unresolved", `${host} lässt sich nicht auflösen.`);
  }
  if (addresses.length === 0) throw new McpFetchError("unresolved", `${host} lässt sich nicht auflösen.`);
  const internal = addresses.find((a) => isInternalAddress(a.address));
  if (internal) throw new McpFetchError("internal", `${host} zeigt auf eine interne Adresse (${internal.address}); MCP-Server erreicht Ergando nur im öffentlichen Netz.`);
  return addresses;
}

/** An address checked as it is now, before it is stored: what is wrong with it, or null */
export async function mcpAddressProblem(raw: string, allowLocal: boolean): Promise<{ code: McpFetchProblem; message: string } | null> {
  const problem = mcpUrlProblem(raw, allowLocal);
  if (problem) return problem;
  const deadline = Date.now() + OAUTH_TIMEOUT_MS;
  try {
    await addressesOf(new URL(raw), allowLocal, () => deadline - Date.now());
    return null;
  } catch (err) {
    if (err instanceof McpFetchError) return { code: err.code, message: err.message };
    throw err;
  }
}

function bodyBytes(body: RequestInit["body"]): Buffer | null {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new McpFetchError("invalid", "Diese Art von Anfragekörper sendet der MCP-Client nicht.");
}

/** Statuses whose answers have no body (a 1xx never gets this far) */
const NULL_BODY = new Set([204, 205, 304]);

/** Bytes the answers of one fetch may hold together: what is left, and the whole */
export interface ByteBudget {
  left: number;
  max: number;
}

export interface GuardedFetchOptions {
  allowLocal: boolean;
  /** For the whole request: name resolution, sending, and reading the answer to its end */
  deadlineMs: number;
  maxBytes: number;
  /** Bytes all answers of this fetch share (a listing's pages together): an answer that goes beyond is cut off */
  budget?: ByteBudget;
  /** Aborts the request, whatever it is doing */
  signal?: AbortSignal;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** A fetch through the guard, for the SDK's transport and its OAuth functions */
export function guardedFetch(opts: GuardedFetchOptions): FetchLike {
  return (input, init = {}) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return fetchOnce(raw, init, opts);
  };
}

async function fetchOnce(raw: string, init: RequestInit, opts: GuardedFetchOptions): Promise<Response> {
  const problem = mcpUrlProblem(raw, opts.allowLocal);
  if (problem) throw new McpFetchError(problem.code, problem.message);
  const signals = [opts.signal, init.signal ?? undefined].filter((s): s is AbortSignal => Boolean(s));
  if (signals.some((s) => s.aborted)) throw new McpFetchError("aborted", "Abgebrochen.");
  const url = new URL(raw);
  const deadlineAt = Date.now() + opts.deadlineMs;
  const left = (): number => deadlineAt - Date.now();
  const addresses = await addressesOf(url, opts.allowLocal, left);
  const host = url.hostname.replace(/\.$/, "").replace(/^\[|\]$/g, "");
  const body = bodyBytes(init.body);
  const headers: OutgoingHttpHeaders = { "user-agent": `Ergando/${VERSION}` };
  new Headers(init.headers).forEach((value, key) => {
    headers[key] = value;
  });
  // Answers are read as they come and nothing is unpacked: none compressed
  headers["accept-encoding"] = "identity";
  if (body && !headers["content-type"] && init.body instanceof URLSearchParams) headers["content-type"] = "application/x-www-form-urlencoded;charset=UTF-8";
  if (body) headers["content-length"] = String(body.length);
  const method = (init.method ?? "GET").toUpperCase();
  const https = url.protocol === "https:";
  const send = https ? httpsRequest : httpRequest;
  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    let sent = false;
    let res: IncomingMessage | null = null;
    const fail = (err: McpFetchError): void => {
      if (!settled) {
        settled = true;
        reject(err);
      }
      req.destroy(err);
      res?.destroy(err);
    };
    const req = send(
      {
        protocol: url.protocol,
        hostname: host,
        port: url.port || (https ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        ...(https && !isIP(host) ? { servername: host } : {}),
        headers,
        // Only the addresses that were checked: a second lookup could answer differently
        ...(addresses ? { lookup: pinnedLookup(host, addresses) } : {}),
      },
      (answer) => {
        res = answer;
        const status = answer.statusCode ?? 0;
        if (status >= 300 && status < 400 && status !== 304) {
          const to = answer.headers.location;
          let target = "";
          try {
            target = to ? new URL(to, raw).host : "";
          } catch {
            target = "";
          }
          fail(new McpFetchError("redirect", `${url.host} leitet weiter (${status}${target ? ` nach ${target}` : ""}); Weiterleitungen folgt Ergando nicht.`, true));
          return;
        }
        // A status a WHATWG Response cannot carry is no answer: building one threw in this callback, where
        // nothing caught it, and the core ended
        if (status < 200 || status > 599) {
          fail(new McpFetchError("network", `${url.host} antwortet mit dem Status ${status}, den Ergando nicht liest.`, true));
          return;
        }
        const out = new Headers();
        for (let i = 0; i + 1 < answer.rawHeaders.length; i += 2) {
          try {
            out.append(answer.rawHeaders[i]!, answer.rawHeaders[i + 1]!);
          } catch {
            // A header the WHATWG rules refuse is left out
          }
        }
        // The answer counts as come only once its Response stands: whatever its building throws ends the
        // request as an error. The reason phrase is left out, Ergando reads none (a DEL in it threw).
        const answered = (body: ReadableStream<Uint8Array> | null): void => {
          let response: Response;
          try {
            response = new Response(body, { status, headers: out });
          } catch (err) {
            fail(new McpFetchError("network", `${url.host}: Die Antwort lässt sich nicht lesen (${err instanceof Error ? err.message : String(err)}).`, true));
            return;
          }
          settled = true;
          resolve(response);
        };
        if (NULL_BODY.has(status) || method === "HEAD") {
          answer.resume();
          answer.on("end", () => clearTimeout(timer));
          answered(null);
          return;
        }
        // The body as a web stream, built here rather than with Readable.toWeb: a reader that cancels
        // (the transport, a probe) must not meet a chunk arriving after it, and the cap ends the answer
        let size = 0;
        let done = false;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const finish = (err?: Error): void => {
              clearTimeout(timer);
              if (done) return;
              done = true;
              if (err) controller.error(err instanceof McpFetchError ? err : new McpFetchError("network", `${url.host}: ${err.message}`, true));
              else controller.close();
            };
            answer.on("data", (chunk: Buffer) => {
              if (done) return;
              size += chunk.length;
              if (opts.budget) opts.budget.left -= chunk.length;
              if (opts.budget && opts.budget.left < 0 && size <= opts.maxBytes) {
                const err = new McpFetchError("too_large", `Die Antworten von ${url.host} sind zusammen größer als ${Math.round(opts.budget.max / (1024 * 1024))} MB und wurden abgebrochen.`, true);
                finish(err);
                answer.destroy(err);
                return;
              }
              if (size > opts.maxBytes) {
                const err = new McpFetchError("too_large", `Die Antwort von ${url.host} ist größer als ${Math.round(opts.maxBytes / 1024)} KB und wurde abgebrochen.`, true);
                finish(err);
                answer.destroy(err);
                return;
              }
              controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
              if ((controller.desiredSize ?? 1) <= 0) answer.pause();
            });
            answer.on("end", () => finish());
            answer.on("error", (err) => finish(err));
            answer.on("close", () => finish(answer.complete ? undefined : new McpFetchError("network", `${url.host}: Die Antwort brach ab.`, true)));
          },
          pull() {
            answer.resume();
          },
          cancel() {
            done = true;
            clearTimeout(timer);
            answer.destroy();
          },
        });
        answered(stream);
      },
    );
    const timer = setTimeout(() => fail(new McpFetchError("timeout", `Keine Antwort von ${url.host} nach ${Math.round(opts.deadlineMs / 1000)} s.`, sent)), Math.max(1, left()));
    const onAbort = (): void => fail(new McpFetchError("aborted", "Abgebrochen.", sent));
    for (const s of signals) s.addEventListener("abort", onAbort, { once: true });
    req.on("finish", () => {
      sent = true;
    });
    req.on("error", (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err instanceof McpFetchError ? err : new McpFetchError("network", `${url.host}: ${err.message}`, sent));
      }
    });
    req.on("close", () => {
      for (const s of signals) s.removeEventListener("abort", onAbort);
      if (!res) clearTimeout(timer);
    });
    req.end(body ?? undefined);
  });
}
