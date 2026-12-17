// The egress proxy: the only way out of a sandbox with the network
// allowlist. A forward proxy in the core process: `CONNECT host:443` and
// absolute `http://` requests to port 80, each with Proxy-Authorization Basic
// `run-<run id>:<token>` (the run's token, held only in this process while the
// run's sandbox is open). A host must be covered by the run's allow_hosts, is
// resolved here and reached only at a public address that was checked (the
// guard of watch-http.ts), never through a redirect.
//
// Where a value could be put in (the run binds an environment_variable entry
// whose allowed_hosts cover the host, and a CA is there), the proxy opens the
// TLS connection with a certificate for the host signed by Ergando's egress CA
// and reads the requests: placeholders in header values (and in the body, if
// the entry allows it) become the values, never in the request line; the
// answers come back with every value replaced by its placeholder, decoded if
// compressed. Every other connection is a tunnel of bytes. Every access is
// handed to the run's journal; a refused one also gets a line in the core's
// log. Never a value or a token in either.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { LookupAddress } from "node:dns";
import { STATUS_CODES, createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, isIP, type AddressInfo, type Socket } from "node:net";
import { Transform, pipeline, type Duplex, type TransformCallback } from "node:stream";
import { TLSSocket, createSecureContext } from "node:tls";
import * as zlib from "node:zlib";
import type { EgressBlock, EgressErrorCode, EgressUnavailableCode, SandboxEgressData } from "../core/run-log.js";
import { isInternalAddress, pinnedLookup } from "../tools/watch-http.js";
import { egressNames } from "../tools/names.js";
import type { Leaf } from "./ca.js";
import { say, type Text } from "../i18n/said.js";
import { HOST_PATTERN_RE, hostAllowed, normalizeHost } from "./hosts.js";
import { SwapStream, swapBuffer, swapText, type Swap } from "./swap.js";

/** An entry the proxy may put in: where it comes from, its variable, placeholder, hosts and places */
export interface EgressEntry {
  /** `<vault>/<entry>` */
  ref: string;
  secret_name: string;
  placeholder: string;
  allowed_hosts: string[];
  injection_location: { header: boolean; body: boolean };
}

/** What a run may do through the proxy right now: its hosts, and the entries it binds */
export interface EgressRules {
  allowHosts: string[];
  entries: EgressEntry[];
}

export interface EgressLeaseOptions {
  runId: string;
  /** The token again (a run's worker that opens its lease anew keeps its token, so output naming it is still cleaned) */
  token?: string;
  /** The run's hosts and entries as they are now, read at every connection and every request it opens */
  rules: () => Promise<EgressRules>;
  /** An access for the run's log */
  record: (data: SandboxEgressData) => void;
  /** The values of the run's entries, from its tenant's vault; without it the proxy's own */
  values?: EgressProxyOptions["values"];
}

/** A run's access to the proxy while its sandbox is open */
export interface EgressLease {
  readonly runId: string;
  /** For the proxy URL of the run's commands; nowhere else */
  readonly token: string;
  /** The run's sandbox closed: the token goes, the run's connections end; resolves once their accesses are recorded */
  close(): Promise<void>;
}

/** An address a name resolved to; tests mark theirs trusted (past the internal-address guard) and give a port */
export interface ResolvedAddress extends LookupAddress {
  trusted?: boolean;
  port?: number;
}
export type EgressResolver = (host: string) => Promise<ResolvedAddress[]>;

export interface EgressLimits {
  /** Connections of one run at a time, and of all runs */
  perRun: number;
  total: number;
  /** Until a connection upstream stands, without traffic, for a name to resolve */
  connectMs: number;
  idleMs: number;
  dnsMs: number;
  /** The most of a request's body the proxy reads to put a value in */
  bodyMax: number;
  /**
   * The most of all request bodies the proxy holds at once to put values in; over it a body goes on as it is. One
   * run holds at most a quarter of it, and never less than one body of bodyMax
   */
  bodyTotal: number;
  /** How long a body the proxy reads to put a value in may take to come whole; after it the request is refused (408) */
  bodyMs: number;
  /** Lookups of one run at once: its slow names wait for each other, never for another run's */
  dnsPerRun: number;
  /** Requests a client may send ahead on one opened connection (pipelining); they go out one at a time */
  pipelined: number;
  /** Until a new connection to the proxy has named its run with a valid token; then it is closed */
  preAuthMs: number;
}

export const EGRESS_LIMITS: EgressLimits = {
  perRun: 32,
  total: 512,
  connectMs: 10_000,
  idleMs: 60_000,
  dnsMs: 5_000,
  bodyMax: 8 * 1024 * 1024,
  bodyTotal: 64 * 1024 * 1024,
  bodyMs: 30_000,
  dnsPerRun: 4,
  pipelined: 16,
  preAuthMs: 10_000,
};

/** How long a run keeps a name it resolved, and how many */
const NAME_TTL_MS = 60_000;
const NAMES_KEPT = 256;
/** The most of a tunnel's first bytes the proxy reads for the TLS ClientHello */
const HELLO_MAX = 64 * 1024;
/** A fatal TLS alert, unrecognized_name: what a client gets whose TLS name the proxy refuses in a tunnel */
const TLS_REFUSAL = Buffer.from([0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 112]);

export interface EgressProxyOptions {
  /** Signs a certificate for a host; null (or a null answer): no value is put in, every connection is a tunnel */
  ca: { leaf(host: string): Promise<Leaf | null>; readonly unavailable?: Text | null } | null;
  /** The values of entries by reference (the vault opens them); what cannot be opened is left out, with why */
  values: (refs: string[]) => Promise<{ values: Map<string, string>; failed: Array<{ ref: string; reason: string; code?: EgressUnavailableCode }> }>;
  log?: (line: string) => void;
  /** Tests: names to addresses (default: the name servers, sixteen lookups at once, src/tools/names.ts) */
  resolve?: EgressResolver;
  /** Tests: the CAs upstream servers are checked against (default: the system's) */
  upstreamCa?: string[];
  limits?: Partial<EgressLimits>;
}

/** What the core's log and a refused client read, per reason (German, like the run's log) */
const BLOCK_TEXT: Record<EgressBlock, string> = {
  not_allowed: "ist für diesen Lauf nicht erlaubt (policy.allow_hosts)",
  ip_literal: "ist eine IP-Adresse; der Proxy nimmt nur Hostnamen",
  port: "Port nicht erlaubt: CONNECT nur zu 443, http:// nur zu 80",
  protocol: "nur CONNECT zu Port 443 und http:// zu Port 80",
  internal_address: "zeigt auf eine interne Adresse",
  host_mismatch: "anderer Host als beim Verbindungsaufbau",
  sni_mismatch: "TLS-Name passt nicht zum Host",
  limit: "zu viele Verbindungen",
  upgrade: "Upgrade (WebSocket) geht nur durch einen Tunnel ohne eingesetzte Werte",
  encoding: "Antwort in einer Kodierung, die der Proxy nicht lesen kann",
};

const STATUS_OF: Record<EgressBlock, number> = {
  not_allowed: 403,
  ip_literal: 403,
  port: 403,
  protocol: 400,
  internal_address: 403,
  host_mismatch: 403,
  sni_mismatch: 403,
  limit: 429,
  upgrade: 501,
  encoding: 502,
};

/** Headers that belong to one connection, never passed on */
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authorization", "proxy-authenticate", "te", "trailer", "transfer-encoding", "upgrade"]);

/** A path for the log: the query's values left out */
export function redactPath(raw: string): string {
  const q = raw.indexOf("?");
  const path = (q < 0 ? raw : raw.slice(0, q)).slice(0, 300);
  if (q < 0) return path;
  const query = raw
    .slice(q + 1)
    .split("&")
    .filter(Boolean)
    .slice(0, 20)
    .map((p) => {
      const eq = p.indexOf("=");
      return eq < 0 ? p.slice(0, 50) : `${p.slice(0, Math.min(eq, 50))}=…`;
    })
    .join("&");
  return `${path}?${query}`;
}

/** host:port of a CONNECT, the host normalized; null when it is none */
function authority(raw: string): { host: string; port: number } | null {
  const m = /^\[?([^\]\s]+?)\]?:(\d{1,5})$/.exec(raw.trim());
  if (!m) return null;
  return { host: normalizeHost(m[1]!), port: Number(m[2]) };
}

/** A host as a client names it in a Host header: the name and the port, if one is given */
function hostHeader(raw: string): { host: string; port?: number } {
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(raw.trim());
  if (!m) return { host: normalizeHost(raw) };
  return { host: normalizeHost(m[1]!), ...(m[2] ? { port: Number(m[2]) } : {}) };
}

/** Every Host header of a request (Node's headers.host keeps only the first) */
function hostsOf(raw: readonly string[]): Array<{ host: string; port?: number }> {
  const out: Array<{ host: string; port?: number }> = [];
  for (let i = 0; i + 1 < raw.length; i += 2) if (raw[i]!.toLowerCase() === "host") out.push(hostHeader(raw[i + 1]!));
  return out;
}

/** A decoder for a compressed answer; null for an encoding the proxy does not know */
function decoderFor(encoding: string): Transform | null {
  switch (encoding) {
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip();
    case "br":
      return zlib.createBrotliDecompress();
    case "deflate":
      return new DeflateSniffer();
    case "zstd": {
      const make = (zlib as unknown as { createZstdDecompress?: () => Transform }).createZstdDecompress;
      return make ? make() : null;
    }
    default:
      return null;
  }
}

/**
 * deflate as servers send it: with the zlib wrapper, as the standard says, or raw. What the inner inflate makes
 * waits while the reader does not take it: a few KB of compressed zeros are megabytes once inflated.
 */
class DeflateSniffer extends Transform {
  private inner: Transform | null = null;

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    if (!this.inner) {
      const b0 = chunk[0] ?? 0;
      const b1 = chunk[1] ?? 0;
      const wrapped = (b0 & 0x0f) === 8 && ((b0 << 8) | b1) % 31 === 0;
      const inner = wrapped ? zlib.createInflate() : zlib.createInflateRaw();
      inner.on("data", (d: Buffer) => {
        if (!this.push(d)) inner.pause();
      });
      inner.on("error", (err) => this.destroy(err));
      this.inner = inner;
    }
    this.inner.write(chunk, cb);
  }

  override _read(size: number): void {
    // The reader wants more: the inner inflate goes on
    this.inner?.resume();
    super._read(size);
  }

  override _flush(cb: TransformCallback): void {
    if (!this.inner) {
      cb();
      return;
    }
    this.inner.once("end", () => cb());
    this.inner.end();
  }

  override _destroy(err: Error | null, cb: (error?: Error | null) => void): void {
    this.inner?.destroy();
    cb(err);
  }
}

/**
 * A tunnel's first bytes: once a whole TLS ClientHello is there, its TLS name (null without one) and whether it
 * offers Encrypted Client Hello; "not_tls" or "malformed" for anything else; null while more bytes are needed.
 */
export function parseClientHello(data: Buffer): { name: string | null; ech: boolean } | "not_tls" | "malformed" | null {
  if (data.length === 0) return null;
  if (data[0] !== 0x16) return "not_tls";
  // The handshake message may come in several records
  const fragments: Buffer[] = [];
  let pos = 0;
  for (;;) {
    if (data.length < pos + 5) return null;
    const len = data.readUInt16BE(pos + 3);
    if (data[pos] !== 0x16 || data[pos + 1] !== 3 || len === 0 || len > 16_384) return "malformed";
    if (data.length < pos + 5 + len) return null;
    fragments.push(data.subarray(pos + 5, pos + 5 + len));
    pos += 5 + len;
    const hs = fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments);
    if (hs.length < 4) continue;
    if (hs[0] !== 0x01) return "malformed";
    const size = hs.readUIntBE(1, 3);
    if (4 + size > HELLO_MAX) return "malformed";
    if (hs.length < 4 + size) continue;
    // A client's first flight is its ClientHello alone
    if (hs.length > 4 + size) return "malformed";
    return helloName(hs.subarray(4)) ?? "malformed";
  }
}

/** The TLS name of a ClientHello's body and whether it offers ECH; null when it is malformed */
function helloName(b: Buffer): { name: string | null; ech: boolean } | null {
  // legacy_version and random
  let p = 34;
  if (b.length < p + 1) return null;
  p += 1 + b[p]!;
  if (b.length < p + 2) return null;
  const suites = b.readUInt16BE(p);
  if (suites < 2 || suites % 2 !== 0) return null;
  p += 2 + suites;
  if (b.length < p + 1) return null;
  const methods = b[p]!;
  if (methods < 1) return null;
  p += 1 + methods;
  if (p > b.length) return null;
  if (p === b.length) return { name: null, ech: false };
  if (b.length < p + 2) return null;
  const total = b.readUInt16BE(p);
  p += 2;
  if (p + total !== b.length) return null;
  let name: string | null = null;
  let ech = false;
  const types = new Set<number>();
  while (p < b.length) {
    if (b.length < p + 4) return null;
    const type = b.readUInt16BE(p);
    const len = b.readUInt16BE(p + 2);
    p += 4;
    if (p + len > b.length || types.has(type)) return null;
    types.add(type);
    if (type === 0x0000) {
      const ext = b.subarray(p, p + len);
      if (ext.length < 2 || ext.readUInt16BE(0) !== ext.length - 2) return null;
      for (let q = 2; q < ext.length; ) {
        if (ext.length < q + 3) return null;
        const kind = ext[q]!;
        const n = ext.readUInt16BE(q + 1);
        q += 3;
        if (n === 0 || q + n > ext.length) return null;
        if (kind === 0) {
          // One host name at most
          if (name !== null) return null;
          name = ext.subarray(q, q + n).toString("latin1");
        }
        q += n;
      }
    } else if (type === 0xfe0d) ech = true;
    p += len;
  }
  return { name, ech };
}

/** What a run holds open: a socket, a TLS connection, an answer under way */
interface Held {
  once(event: "close", listener: () => void): unknown;
  destroy(): unknown;
  readonly destroyed?: boolean;
  readonly closed?: boolean;
}

interface LeaseState {
  runId: string;
  hash: Buffer;
  rules: () => Promise<EgressRules>;
  record: (data: SandboxEgressData) => void;
  /** Where the run's values come from: its tenant's vault */
  values: EgressProxyOptions["values"];
  active: number;
  sockets: Set<Held>;
  closed: boolean;
  /** Bytes of the run's request bodies the proxy holds right now to put values in */
  bodyHeld: number;
  /** The run's lookups under way, those waiting for one of them, and the names it resolved (each for a minute) */
  lookups: number;
  waiting: Array<() => void>;
  names: Map<string, { addresses: ResolvedAddress[]; until: number }>;
  /** When the core's log last had a line of the run, and the lines held back since */
  said: number;
  quiet: number;
}

/** An entry whose hosts cover the host, but whose value the proxy cannot put in, and why */
type Unavailable = NonNullable<SandboxEgressData["unavailable"]>;

/** What failed: the run log's German words, and a code with its parameters the web UI says in its language */
interface Failure {
  error: string;
  error_code: EgressErrorCode;
  error_params?: Record<string, string | number>;
}

function failure(error_code: EgressErrorCode, error: string, error_params?: Record<string, string | number>): Failure {
  return { error, error_code, ...(error_params ? { error_params } : {}) };
}

/** An error the proxy raises itself (a timeout), carrying its failure to the handler that records it */
class EgressFailure extends Error {
  constructor(readonly failure: Failure) {
    super(failure.error);
  }
}

/** The failure an error stands for: its own, or the code with the error's message as the run log's words and the detail */
function failureOf(err: unknown, code: EgressErrorCode): Failure {
  if (err instanceof EgressFailure) return err.failure;
  const message = (err instanceof Error ? err.message : String(err)).slice(0, 200);
  return failure(code, message, { detail: message });
}

/** A connection the proxy opened to put values in */
interface Opened {
  lease: LeaseState;
  host: string;
  addresses: ResolvedAddress[];
  /** The entries whose hosts covered this one when it opened, with their values */
  entries: Array<EgressEntry & { value: string }>;
  /** Entries that cover the host without a value to put in: said with the connection's first request */
  unavailable: Unavailable;
  /** Its requests one at a time, in order: the one under way and those sent ahead; once false, the rest are dropped */
  turn: Promise<void>;
  waiting: number;
  open: boolean;
  /** Resolves when the connection closes */
  ended: Promise<void>;
}

const tokenHash = (token: string): Buffer => createHash("sha256").update(token, "utf8").digest();
/** What a token is compared with when the run is unknown: the same work either way */
const NO_LEASE = tokenHash(randomBytes(24).toString("hex"));

export class EgressProxy {
  /** Per run its open leases: the run's own, and one per watcher check while it sleeps, each with its token */
  private readonly leases = new Map<string, Set<LeaseState>>();
  private readonly outer: Server;
  private readonly inner: Server;
  private readonly opened = new WeakMap<Duplex, Opened>();
  private readonly limits: EgressLimits;
  private readonly log: (line: string) => void;
  private active = 0;
  /** 407s since the last line in the log: said at most every 10 s */
  private refused = 0;
  private refusedSaid = 0;
  /** Bytes of request bodies held right now to put values in (at most limits.bodyTotal) */
  private bodyHeld = 0;
  /** Connections that have not yet named a run with a valid token: each ends after preAuthMs */
  private readonly unnamed = new WeakMap<Duplex, NodeJS.Timeout>();
  private listening: AddressInfo | null = null;

  constructor(private readonly opts: EgressProxyOptions) {
    this.limits = { ...EGRESS_LIMITS, ...opts.limits };
    this.log = opts.log ?? ((l) => console.log(l));
    this.outer = createServer();
    this.outer.on("connection", (socket: Socket) => this.awaitToken(socket));
    this.outer.on("connect", (req: IncomingMessage, socket: Duplex, head: Buffer) => this.onConnect(req, socket as Socket, head));
    this.outer.on("request", (req: IncomingMessage, res: ServerResponse) => void this.onPlain(req, res).catch((err: unknown) => this.failed(err, res)));
    this.outer.on("upgrade", (req: IncomingMessage, socket: Duplex) => this.onPlainUpgrade(req, socket));
    this.outer.on("clientError", (_err, socket: Duplex) => socket.destroy());
    this.inner = createServer();
    this.inner.on("request", (req: IncomingMessage, res: ServerResponse) => this.onOpenedTurn(req, res));
    this.inner.on("upgrade", (req: IncomingMessage, socket: Duplex) => this.onOpenedUpgrade(req, socket));
    this.inner.on("clientError", (_err, socket: Duplex) => socket.destroy());
  }

  /**
   * A new connection has preAuthMs to send a request with a run's valid token; until then it holds no place of
   * a run, so without this a sandbox could keep the core's sockets busy for free
   */
  private awaitToken(socket: Socket): void {
    const timer = setTimeout(() => socket.destroy(), this.limits.preAuthMs);
    timer.unref();
    this.unnamed.set(socket, timer);
    socket.once("close", () => clearTimeout(timer));
  }

  private named(socket: Duplex): void {
    const timer = this.unnamed.get(socket);
    if (!timer) return;
    clearTimeout(timer);
    this.unnamed.delete(socket);
  }

  /** Where it listens, once it does */
  get address(): AddressInfo | null {
    return this.listening;
  }

  async listen(port: number, host: string): Promise<AddressInfo> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      this.outer.once("error", onError);
      this.outer.listen(port, host, () => {
        this.outer.off("error", onError);
        resolve();
      });
    });
    this.listening = this.outer.address() as AddressInfo;
    return this.listening;
  }

  async close(): Promise<void> {
    await Promise.all([...this.leases.values()].flatMap((set) => [...set].map((lease) => this.drop(lease))));
    this.outer.closeAllConnections();
    await new Promise<void>((resolve) => (this.listening ? this.outer.close(() => resolve()) : resolve()));
    this.listening = null;
  }

  /** A run's access while its sandbox is open (or a watcher's check runs): a token of its own */
  open(opts: EgressLeaseOptions): EgressLease {
    const token = opts.token && /^[0-9a-f]{48}$/.test(opts.token) ? opts.token : randomBytes(24).toString("hex");
    const state: LeaseState = {
      runId: opts.runId,
      hash: tokenHash(token),
      rules: opts.rules,
      record: opts.record,
      values: opts.values ?? this.opts.values,
      active: 0,
      sockets: new Set(),
      closed: false,
      bodyHeld: 0,
      lookups: 0,
      waiting: [],
      names: new Map(),
      said: 0,
      quiet: 0,
    };
    const set = this.leases.get(opts.runId) ?? new Set<LeaseState>();
    set.add(state);
    this.leases.set(opts.runId, set);
    return {
      runId: opts.runId,
      token,
      close: () => this.drop(state),
    };
  }

  /** Runs with an open lease (health, tests) */
  get runs(): number {
    return this.leases.size;
  }

  /** A lease ends: no new access with its token; what is open ends, and its access is recorded before this resolves */
  private async drop(state: LeaseState): Promise<void> {
    if (!state.closed && state.quiet > 0) this.log(`[egress] Lauf ${state.runId}: ${state.quiet} weitere Meldung${state.quiet === 1 ? "" : "en"} nicht einzeln im Log (Ereignisse des Laufs)`);
    state.closed = true;
    state.quiet = 0;
    state.names.clear();
    // Accesses waiting for a lookup of the run end now, not at their deadline
    for (const wake of state.waiting.splice(0)) wake();
    const set = this.leases.get(state.runId);
    if (set?.delete(state) && set.size === 0) this.leases.delete(state.runId);
    const open = [...state.sockets].filter((s) => !s.closed);
    const closed = open.map((s) => new Promise<void>((resolve) => s.once("close", () => resolve())));
    for (const s of open) s.destroy();
    state.sockets.clear();
    if (closed.length > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.all(closed), new Promise<void>((resolve) => (timer = setTimeout(resolve, 1_000)))]);
      clearTimeout(timer);
    }
    // What a closed socket ends (an answer under way, the upstream side) records itself in the next turns
    for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  }

  // ---------- Who asks ----------

  /** The lease the Proxy-Authorization names with its right token; null otherwise */
  private authorize(header: string | string[] | undefined): LeaseState | null {
    const m = /^Basic\s+([A-Za-z0-9+/=]{1,512})\s*$/i.exec(typeof header === "string" ? header : "");
    if (!m) return null;
    const decoded = Buffer.from(m[1]!, "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon < 0) return null;
    const user = decoded.slice(0, colon);
    if (!user.startsWith("run-")) return null;
    const given = tokenHash(decoded.slice(colon + 1));
    // Compared as hashes, with every lease of the run: the same length always, and in constant time
    let found: LeaseState | null = null;
    for (const lease of this.leases.get(user.slice(4)) ?? []) if (timingSafeEqual(given, lease.hash) && !lease.closed) found = lease;
    if (!found) timingSafeEqual(given, NO_LEASE);
    return found;
  }

  private noteRefused(): void {
    this.refused++;
    const now = Date.now();
    if (now - this.refusedSaid < 10_000) return;
    this.refusedSaid = now;
    this.log(`[egress] ${this.refused} Zugriff${this.refused === 1 ? "" : "e"} ohne gültiges Lauf-Token abgewiesen (407)`);
    this.refused = 0;
  }

  /** A refusal on a raw socket (CONNECT, Upgrade): status, a short text, the connection closed */
  private answerRaw(socket: Duplex, status: number, text: string, extra = ""): void {
    const body = `${text}\n`;
    socket.end(
      `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\n${extra}Content-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
  }

  /** A refused access: its event, a line in the core's log (see note), and the answer; `detail` says more than the reason */
  private blocked(lease: LeaseState, data: SandboxEgressData & { blocked: EgressBlock }, answer: (status: number, text: string) => void, detail?: string): void {
    const status = STATUS_OF[data.blocked];
    lease.record({ ...data, status });
    const where = `${data.host ?? "?"}${data.port ? `:${data.port}` : ""}`;
    const why = `${BLOCK_TEXT[data.blocked]}${detail ? `: ${detail}` : ""}`;
    this.note(lease, `[egress] Lauf ${lease.runId}: blockiert ${data.method ? `${data.method} ` : ""}${where} (${why})`);
    answer(status, `Ergando-Egress: ${data.host ?? "?"} ${why}.`);
  }

  /**
   * A line about a run in the core's log: at most one per run in 10 s, the others counted and said with the next
   * one (and when the run's lease closes). Every access stays an event of the run; the log only points to it.
   */
  private note(lease: LeaseState, line: string): void {
    const now = Date.now();
    if (now - lease.said < 10_000) {
      lease.quiet++;
      return;
    }
    lease.said = now;
    const more = lease.quiet;
    lease.quiet = 0;
    this.log(more > 0 ? `${line} (dazu ${more} weitere Meldung${more === 1 ? "" : "en"} seit der letzten Zeile)` : line);
  }

  // ---------- Names and addresses ----------

  private async resolveChecked(host: string): Promise<{ addresses: ResolvedAddress[] } | { blocked: EgressBlock } | { failure: Failure }> {
    let addresses: ResolvedAddress[];
    const deadline = Date.now() + this.limits.dnsMs;
    try {
      // A pool of its own, asked directly and called off at the deadline
      const lookup = this.opts.resolve ? this.opts.resolve(host) : egressNames.lookup(host, deadline);
      addresses = await new Promise<ResolvedAddress[]>((resolve, reject) => {
        const timer = setTimeout(() => reject(new EgressFailure(this.dnsLate(host))), this.limits.dnsMs);
        lookup.then(
          (a) => {
            clearTimeout(timer);
            resolve(a);
          },
          (err: unknown) => {
            clearTimeout(timer);
            reject(err instanceof Error ? err : new Error(String(err)));
          },
        );
      });
    } catch (err) {
      if (err instanceof EgressFailure) return { failure: err.failure };
      const message = err instanceof Error ? err.message.slice(0, 120) : String(err);
      // The resolver's code (ENOTFOUND, ESERVFAIL …) says it in every language; its message only where there is none
      const code = err !== null && typeof err === "object" ? (err as { code?: unknown }).code : undefined;
      const detail = typeof code === "string" && /^E[A-Z_]{2,30}$/.test(code) ? code : message;
      return { failure: failure("unresolvable", `${host} lässt sich nicht auflösen (${message})`, { host, detail }) };
    }
    if (addresses.length === 0) return { failure: failure("unresolvable", `${host} lässt sich nicht auflösen`, { host, detail: "ENODATA" }) };
    if (addresses.some((a) => !a.trusted && isInternalAddress(a.address))) return { blocked: "internal_address" };
    return { addresses };
  }

  /** Whether a name may be asked for at all: a host name (no address), on the port of its kind */
  private checkTarget(host: string, port: number, wanted: number): EgressBlock | null {
    if (isIP(host)) return "ip_literal";
    if (port !== wanted) return "port";
    if (!HOST_PATTERN_RE.test(host) || host.startsWith("*.")) return "not_allowed";
    return null;
  }

  /**
   * A name for a run: what it resolved within the last minute comes from its own cache (only answers that were
   * found, and checked); otherwise at most dnsPerRun of its lookups run at once, and one more waits for one of
   * its own, never for another run's. Waiting included, the answer comes within dnsMs: a run that found no
   * place gets 429 (limit), one whose lookup did not answer in time 502.
   */
  /** No answer of the name service in time */
  private dnsLate(host: string): Failure {
    const seconds = this.limits.dnsMs / 1000;
    return failure("dns_timeout", `${host} lässt sich nicht auflösen (keine Antwort des Namensdienstes nach ${seconds} s)`, { host, seconds });
  }

  /** The proxy's own timeouts, as errors that carry their failure */
  private timedOut(code: "connect_timeout" | "idle"): EgressFailure {
    if (code === "idle") {
      const seconds = this.limits.idleMs / 1000;
      return new EgressFailure(failure("idle", `keine Daten seit ${seconds} s`, { seconds }));
    }
    const seconds = this.limits.connectMs / 1000;
    return new EgressFailure(failure("connect_timeout", `keine Verbindung nach ${seconds} s`, { seconds }));
  }

  private async resolveFor(lease: LeaseState, host: string): Promise<{ addresses: ResolvedAddress[] } | { blocked: EgressBlock } | { failure: Failure }> {
    const now = Date.now();
    const known = lease.names.get(host);
    if (known && known.until > now) return { addresses: known.addresses };
    lease.names.delete(host);
    const deadline = now + this.limits.dnsMs;
    while (lease.lookups >= this.limits.dnsPerRun) {
      if (!(await this.lookupTurn(lease, deadline))) return { blocked: "limit" };
    }
    if (Date.now() >= deadline || lease.closed) return { blocked: "limit" };
    lease.lookups++;
    // The place is the lookup's until it answers (resolveChecked gives up after dnsMs), also past the deadline
    // of the access that asked; a name found late is still kept for the next access
    const answer = this.resolveChecked(host)
      .then((out) => {
        if ("addresses" in out && !lease.closed) {
          if (lease.names.size >= NAMES_KEPT) lease.names.delete(lease.names.keys().next().value!);
          lease.names.set(host, { addresses: out.addresses, until: Date.now() + NAME_TTL_MS });
        }
        return out;
      })
      .finally(() => {
        lease.lookups--;
        lease.waiting.shift()?.();
      });
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()))));
    const out = await Promise.race([answer, late]);
    clearTimeout(timer);
    if (out === null) return { failure: this.dnsLate(host) };
    return out;
  }

  /** Waits for a place among the run's lookups until the deadline: true when one is free */
  private lookupTurn(lease: LeaseState, deadline: number): Promise<boolean> {
    const left = deadline - Date.now();
    if (left <= 0 || lease.closed) return Promise.resolve(false);
    return new Promise((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        const i = lease.waiting.indexOf(wake);
        if (i >= 0) lease.waiting.splice(i, 1);
        resolve(false);
      }, left);
      lease.waiting.push(wake);
    });
  }

  private overLimit(lease: LeaseState): boolean {
    return lease.active >= this.limits.perRun || this.active >= this.limits.total;
  }

  /** Counts a connection of the run until it closes, and ends it with the run */
  private hold(lease: LeaseState, socket: Held): void {
    lease.active++;
    this.active++;
    lease.sockets.add(socket);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      lease.active--;
      this.active--;
      lease.sockets.delete(socket);
    };
    socket.once("close", release);
  }

  // ---------- CONNECT ----------

  private onConnect(req: IncomingMessage, socket: Socket, head: Buffer): void {
    socket.on("error", () => undefined);
    const started = Date.now();
    const lease = this.authorize(req.headers["proxy-authorization"]);
    if (!lease) {
      this.noteRefused();
      this.answerRaw(socket, 407, "Ergando-Egress: Proxy-Authorization mit dem Token des Laufs fehlt oder stimmt nicht.", 'Proxy-Authenticate: Basic realm="Ergando egress"\r\n');
      return;
    }
    this.named(socket);
    const target = authority(req.url ?? "");
    const host = target?.host ?? normalizeHost(req.url ?? "").slice(0, 200);
    const port = target?.port ?? 0;
    const base: SandboxEgressData = { kind: "tunnel", host, port };
    const refuse = (blocked: EgressBlock): void => this.blocked(lease, { ...base, blocked, duration_ms: Date.now() - started }, (status, text) => this.answerRaw(socket, status, text));
    const problem = target ? this.checkTarget(host, port, 443) : "protocol";
    if (problem) return refuse(problem);
    void this.connectChecked(lease, socket, head, host, started, refuse).catch((err: unknown) => {
      lease.record({ ...base, status: 502, ...failureOf(err, "proxy"), duration_ms: Date.now() - started });
      this.answerRaw(socket, 502, "Ergando-Egress: Fehler im Proxy.");
    });
  }

  private async connectChecked(lease: LeaseState, socket: Socket, head: Buffer, host: string, started: number, refuse: (b: EgressBlock) => void): Promise<void> {
    // Over the limit before the rules are even asked for: a flood of connections costs no lookups in the store
    if (this.overLimit(lease)) return refuse("limit");
    const rules = await lease.rules();
    if (lease.closed || socket.destroyed) return void socket.destroy();
    if (!hostAllowed(host, rules.allowHosts)) return refuse("not_allowed");
    if (this.overLimit(lease)) return refuse("limit");
    this.hold(lease, socket);
    const resolved = await this.resolveFor(lease, host);
    // The run's lease closed meanwhile: its sockets are gone, nothing goes out any more
    if (lease.closed || socket.destroyed) return void socket.destroy();
    if ("blocked" in resolved) return refuse(resolved.blocked);
    if ("failure" in resolved) {
      lease.record({ kind: "tunnel", host, port: 443, status: 502, ...resolved.failure, duration_ms: Date.now() - started });
      this.answerRaw(socket, 502, `Ergando-Egress: ${resolved.failure.error}.`);
      return;
    }
    // The proxy opens only a connection where it could put a value in: an entry of the run whose hosts cover this one,
    // with a value it can open, and a certificate for the host
    const covering = rules.entries.filter((e) => hostAllowed(host, e.allowed_hosts));
    let unavailable: Unavailable = [];
    if (covering.length > 0) {
      const ca = this.opts.ca;
      // The run's log stays German (its reasons are words); the web UI says the code in its language
      const caReason = (): { reason: string; code: EgressUnavailableCode } => {
        const why = ca?.unavailable;
        if (!why) return { reason: "keine Egress-CA (ERGANDO_MASTER_KEY fehlt)", code: "no_master_key" };
        const failed = typeof why === "object" && "key" in why && why.key === "egress.ca_failed";
        return { reason: say("de", why), code: failed ? "ca_failed" : "no_master_key" };
      };
      const noCa = (): Unavailable => covering.map((e) => ({ secret_name: e.secret_name, ...caReason() }));
      if (!ca) unavailable = noCa();
      else {
        const opened = await lease.values(covering.map((e) => e.ref));
        const entries = covering.flatMap((e) => (opened.values.has(e.ref) ? [{ ...e, value: opened.values.get(e.ref)! }] : []));
        unavailable = opened.failed.map((f) => ({ secret_name: covering.find((e) => e.ref === f.ref)?.secret_name ?? f.ref, reason: f.reason, ...(f.code ? { code: f.code } : {}) }));
        const leaf = entries.length > 0 ? await ca.leaf(host) : null;
        if (lease.closed || socket.destroyed) return void socket.destroy();
        if (leaf) {
          this.openTls(lease, socket, head, host, resolved.addresses, entries, unavailable, leaf, started);
          return;
        }
        // No certificate for the host: the entries with a value go unused too, for the CA's reason
        const why = caReason();
        unavailable = [...unavailable, ...entries.map((e) => ({ secret_name: e.secret_name, ...why }))];
      }
    }
    this.tunnel(lease, socket, head, host, resolved.addresses, started, unavailable);
  }

  /**
   * Bytes both ways, nothing read but the client's TLS ClientHello: its TLS name must be the CONNECT's host, or
   * a shared front (a CDN) would take the bytes to another site. What the run sent and got, and how long.
   */
  private tunnel(lease: LeaseState, client: Socket, head: Buffer, host: string, addresses: ResolvedAddress[], started: number, unavailable: Unavailable): void {
    const port = addresses[0]?.port ?? 443;
    const upstream = netConnect({ host, port, lookup: pinnedLookup(host, addresses.map((a) => ({ address: a.address, family: a.family }))) });
    lease.sockets.add(upstream);
    let failed: Failure | undefined;
    let connected = false;
    let done = false;
    let refused = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      lease.sockets.delete(upstream);
      lease.record({
        kind: "tunnel",
        host,
        port: 443,
        ...(connected ? {} : { status: 502 }),
        bytes_out: upstream.bytesWritten,
        bytes_in: upstream.bytesRead,
        duration_ms: Date.now() - started,
        ...(unavailable.length > 0 ? { unavailable } : {}),
        ...(failed ?? {}),
      });
    };
    const timer = setTimeout(() => upstream.destroy(this.timedOut("connect_timeout")), this.limits.connectMs);
    upstream.once("connect", () => {
      clearTimeout(timer);
      connected = true;
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      void this.readHello(client, head).then((hello) => {
        if (hello === "closed" || client.destroyed || upstream.destroyed) return;
        if (hello === "timeout") {
          const seconds = this.limits.connectMs / 1000;
          failed = failure("no_client_hello", `kein TLS-ClientHello nach ${seconds} s`, { seconds });
          client.destroy();
          return;
        }
        const { parsed, bytes } = hello;
        const name = typeof parsed === "object" ? parsed.name : null;
        if (typeof parsed === "object" && !parsed.ech && name !== null && normalizeHost(name) === host) {
          upstream.write(bytes);
          client.pipe(upstream);
          upstream.pipe(client);
          return;
        }
        // Refused, and recorded as that alone: what the sandbox sent never reaches the server
        refused = true;
        done = true;
        lease.sockets.delete(upstream);
        upstream.destroy();
        const detail =
          parsed === "not_tls"
            ? "kein TLS"
            : parsed === "malformed"
              ? "kein lesbares TLS-ClientHello"
              : parsed.ech
                ? "Encrypted Client Hello wird nicht durchgelassen"
                : name === null
                  ? "ohne TLS-Namen"
                  : `TLS-Name ${name.slice(0, 100)}`;
        this.blocked(lease, { kind: "tunnel", host, port: 443, blocked: "sni_mismatch", duration_ms: Date.now() - started }, (status, text) => {
          // A client that speaks plain http in the tunnel reads why; a TLS client gets a TLS alert
          if (parsed === "not_tls") this.answerRaw(client, status, text);
          else client.end(TLS_REFUSAL);
          // Read on (and drop) until the client closes, so that the socket and the run's place end with it
          client.resume();
          setTimeout(() => client.destroy(), 2_000).unref();
        }, detail);
      });
    });
    const idle = (): void => {
      failed ??= this.timedOut("idle").failure;
      client.destroy();
      upstream.destroy();
    };
    client.setTimeout(this.limits.idleMs, idle);
    upstream.setTimeout(this.limits.idleMs, idle);
    upstream.on("error", (err) => {
      clearTimeout(timer);
      failed ??= failureOf(err, "upstream");
      if (!connected && !client.destroyed) this.answerRaw(client, 502, `Ergando-Egress: ${host} nicht erreichbar (${failed.error}).`);
      else client.destroy();
    });
    upstream.on("close", () => {
      clearTimeout(timer);
      // A refused tunnel's client still gets its alert (or text) before it closes
      if (connected && !refused) client.destroy();
      finish();
    });
    client.on("close", () => {
      upstream.destroy();
      finish();
    });
  }

  /**
   * A tunnel's first bytes, up to a whole TLS ClientHello (at most HELLO_MAX, within connectMs): what it says, and
   * every byte read so far, for the server once it passes. The client's socket is left paused.
   */
  private readHello(
    client: Socket,
    head: Buffer,
  ): Promise<{ parsed: NonNullable<ReturnType<typeof parseClientHello>>; bytes: Buffer } | "timeout" | "closed"> {
    return new Promise((resolve) => {
      let data = head;
      let settled = false;
      const settle = (out: { parsed: NonNullable<ReturnType<typeof parseClientHello>>; bytes: Buffer } | "timeout" | "closed"): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.off("data", onData);
        client.off("end", onEnd);
        client.off("close", onClose);
        client.pause();
        resolve(out);
      };
      const look = (): void => {
        const parsed = parseClientHello(data);
        if (parsed) settle({ parsed, bytes: data });
        else if (data.length > HELLO_MAX) settle({ parsed: "malformed", bytes: data });
      };
      const onData = (chunk: Buffer): void => {
        data = data.length === 0 ? chunk : Buffer.concat([data, chunk]);
        look();
      };
      const onClose = (): void => settle("closed");
      // The proxy's sockets stay half open: a client that ends its side before a ClientHello is done with the tunnel
      const onEnd = (): void => {
        settle("closed");
        client.destroy();
      };
      const timer = setTimeout(() => settle("timeout"), this.limits.connectMs);
      client.on("data", onData);
      client.once("end", onEnd);
      client.once("close", onClose);
      if (data.length > 0) look();
    });
  }

  /** Opens the client's TLS with a certificate for the host: from here on the proxy reads its requests */
  private openTls(
    lease: LeaseState,
    client: Socket,
    head: Buffer,
    host: string,
    addresses: ResolvedAddress[],
    entries: Opened["entries"],
    unavailable: Unavailable,
    leaf: Leaf,
    started: number,
  ): void {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) client.unshift(head);
    const context = createSecureContext({ cert: leaf.cert, key: leaf.key });
    let sniWrong: string | null = null;
    const tls = new TLSSocket(client, {
      isServer: true,
      secureContext: context,
      ALPNProtocols: ["http/1.1"],
      SNICallback: (name, cb) => {
        if (normalizeHost(name) === host) cb(null, context);
        else {
          sniWrong = name.slice(0, 200);
          cb(new Error("SNI"));
        }
      },
    });
    lease.sockets.add(tls);
    client.setTimeout(this.limits.idleMs, () => client.destroy());
    let secured = false;
    tls.on("error", (err) => {
      if (secured) return;
      // The handshake failed: the client's TLS name was another host, or it does not trust the egress CA
      if (sniWrong !== null) {
        this.blocked(lease, { kind: "https", host, port: 443, blocked: "sni_mismatch", duration_ms: Date.now() - started }, () => undefined);
      } else {
        const detail = err.message.slice(0, 120);
        lease.record({ kind: "https", host, port: 443, ...failure("tls_handshake", `TLS-Handshake mit der Sandbox gescheitert (${detail}); vertraut sie der Egress-CA?`, { detail }), duration_ms: Date.now() - started });
      }
      client.destroy();
    });
    tls.on("close", () => lease.sockets.delete(tls));
    tls.once("secure", () => {
      secured = true;
      // Without a TLS name the client said nothing of the host: refused like another one
      if (typeof tls.servername !== "string" || normalizeHost(tls.servername) !== host) {
        this.blocked(lease, { kind: "https", host, port: 443, blocked: "sni_mismatch", duration_ms: Date.now() - started }, () => undefined);
        tls.destroy();
        return;
      }
      const ended = new Promise<void>((resolve) => tls.once("close", () => resolve()));
      this.opened.set(tls, { lease, host, addresses, entries, unavailable, turn: Promise.resolve(), waiting: 0, open: true, ended });
      this.inner.emit("connection", tls);
    });
  }

  // ---------- Requests on an opened connection ----------

  /**
   * A request on an opened connection waits for the answer to the one before it: requests a client sends ahead
   * (pipelining) go out one at a time, so a connection never holds more than one upstream connection, and the
   * limits per run and for all hold. More than `pipelined` sent ahead end the connection.
   */
  private onOpenedTurn(req: IncomingMessage, res: ServerResponse): void {
    const ctx = this.opened.get(req.socket);
    if (!ctx || !ctx.open) {
      res.destroy();
      return;
    }
    if (ctx.waiting >= this.limits.pipelined) {
      ctx.open = false;
      this.blocked(ctx.lease, { kind: "https", host: ctx.host, port: 443, method: (req.method ?? "GET").toUpperCase(), path: redactPath(req.url ?? "/"), blocked: "limit", duration_ms: 0 }, () => undefined, `mehr als ${this.limits.pipelined} Anfragen auf Vorrat`);
      req.socket.destroy();
      return;
    }
    ctx.waiting++;
    ctx.turn = ctx.turn
      .then(async () => {
        if (!ctx.open || req.socket.destroyed) return void res.destroy();
        const answered = new Promise<void>((resolve) => res.once("close", () => resolve()));
        await this.onOpened(ctx, req, res).catch((err: unknown) => this.failed(err, res));
        await Promise.race([answered, ctx.ended]);
      })
      .catch(() => undefined)
      .finally(() => {
        ctx.waiting--;
      });
  }

  private async onOpened(ctx: Opened, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = Date.now();
    const method = (req.method ?? "GET").toUpperCase();
    let path = req.url ?? "/";
    const answer = (status: number, text: string): void => {
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8", connection: "close" }).end(`${text}\n`);
    };
    const base: SandboxEgressData = { kind: "https", host: ctx.host, port: 443, method };
    // The target is always the host connected to: a value meant for one host never goes to another
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) {
      let url: URL | null = null;
      try {
        url = new URL(path);
      } catch {
        url = null;
      }
      if (!url || url.protocol !== "https:" || normalizeHost(url.hostname) !== ctx.host || (url.port !== "" && url.port !== "443")) {
        return this.blocked(ctx.lease, { ...base, path: redactPath(url ? `${url.pathname}${url.search}` : "/"), blocked: "host_mismatch", duration_ms: 0 }, answer);
      }
      path = `${url.pathname}${url.search}`;
    }
    base.path = redactPath(path);
    // Exactly one Host, the host connected to: a second one would go on upstream, and a front may route by it
    const named = hostsOf(req.rawHeaders);
    if (named.length !== 1 || named[0]!.host !== ctx.host || (named[0]!.port !== undefined && named[0]!.port !== 443)) {
      return this.blocked(ctx.lease, { ...base, blocked: "host_mismatch", duration_ms: 0 }, answer);
    }
    // A right taken away holds at the next request: the host, and which entries still apply
    const rules = await ctx.lease.rules();
    if (ctx.lease.closed || res.destroyed) return void res.destroy();
    if (!hostAllowed(ctx.host, rules.allowHosts)) return this.blocked(ctx.lease, { ...base, blocked: "not_allowed", duration_ms: 0 }, answer);
    const live = new Set(rules.entries.filter((e) => hostAllowed(ctx.host, e.allowed_hosts)).map((e) => e.ref));
    const entries = ctx.entries.filter((e) => live.has(e.ref));
    const used = new Set<string>();
    const kept: NonNullable<SandboxEgressData["kept"]> = [];
    // Never in the request line: a placeholder there goes on as it is, and the event says so
    if (entries.some((e) => path.includes(e.placeholder))) kept.push("in_url");
    const unavailable = ctx.unavailable;
    ctx.unavailable = [];

    // Headers: placeholders become values in the values of headers (entries that allow it), never in their names
    const headerEntries = entries.filter((e) => e.injection_location.header);
    const headerSwaps: Swap[] = headerEntries.map((e) => ({ from: e.placeholder, to: e.value }));
    const connectionTokens = new Set(
      String(req.headers.connection ?? "")
        .toLowerCase()
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
    );
    const headers: string[] = [];
    const raw = req.rawHeaders;
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const name = raw[i]!;
      const lower = name.toLowerCase();
      if (HOP.has(lower) || connectionTokens.has(lower)) continue;
      let value = raw[i + 1]!;
      if (headerSwaps.length > 0) {
        const swapped = swapText(value, headerSwaps);
        for (const k of swapped.hit) used.add(headerEntries[k]!.secret_name);
        value = swapped.text;
      }
      headers.push(name, value);
    }

    // The body: read (up to bodyMax) only where an entry allows it there; a compressed one goes as it is
    const bodyEntries = entries.filter((e) => e.injection_location.body);
    const length = req.headers["content-length"];
    const hasBody = length !== undefined ? Number(length) > 0 : req.headers["transfer-encoding"] !== undefined;
    let body: Buffer | null = null;
    let prefix: Buffer[] = [];
    // What this request holds of the room for bodies, by the bytes read; given back once it is sent or its answer
    // ends. A run holds at most its share of the room (a quarter, at least one body of bodyMax).
    const lease = ctx.lease;
    const share = Math.max(this.limits.bodyMax, Math.floor(this.limits.bodyTotal / 4));
    let held = 0;
    const release = (): void => {
      this.bodyHeld -= held;
      lease.bodyHeld -= held;
      held = 0;
    };
    const room = (n: number): boolean => this.bodyHeld + n <= this.limits.bodyTotal && lease.bodyHeld + n <= share;
    const take = (n: number): boolean => {
      if (!room(n)) return false;
      held += n;
      this.bodyHeld += n;
      lease.bodyHeld += n;
      return true;
    };
    if (bodyEntries.length > 0 && hasBody) {
      const encoding = String(req.headers["content-encoding"] ?? "").trim().toLowerCase();
      // Node's parser lets only a plain number through; checked again so that the count can never become NaN
      const declared = length !== undefined && /^\d{1,15}$/.test(length) ? Number(length) : null;
      if (encoding && encoding !== "identity") kept.push("body_encoded");
      // Longer than bodyMax by its own length: not read at all
      else if (declared !== null && declared > this.limits.bodyMax) kept.push("body_too_large");
      // The bodies held right now leave no room for this one's length: it goes on as it is (no proxy holds
      // gigabytes for its sandboxes, and no run all of it)
      else if (declared !== null && !room(declared)) kept.push("body_busy");
      else {
        res.once("close", release);
        const read = await this.readBody(req, take);
        if (ctx.lease.closed || res.destroyed) return void res.destroy();
        if (read.kind === "complete") {
          const swapped = swapBuffer(read.data, bodyEntries.map((e) => ({ from: Buffer.from(e.placeholder), to: Buffer.from(e.value) })));
          for (const k of swapped.hit) used.add(bodyEntries[k]!.secret_name);
          body = swapped.data;
        } else if (read.kind === "late") {
          // Not whole within bodyMs: refused, nothing of it went on; its room is free again
          release();
          const seconds = this.limits.bodyMs / 1000;
          const slow = failure("body_timeout", `der Body kam nicht in ${seconds} s`, { seconds });
          lease.record({ ...base, status: 408, ...slow, duration_ms: Date.now() - started, ...(unavailable.length > 0 ? { unavailable } : {}) });
          answer(408, `Ergando-Egress: ${slow.error}; nichts ging an ${ctx.host}.`);
          return;
        } else {
          kept.push(read.kind === "busy" ? "body_busy" : "body_too_large");
          prefix = read.chunks;
        }
      }
    }
    if (body) {
      // The length anew: a value is not as long as its placeholder
      for (let i = headers.length - 2; i >= 0; i -= 2) if (headers[i]!.toLowerCase() === "content-length") headers.splice(i, 2);
      headers.push("Content-Length", String(body.length));
    } else if (length === undefined && hasBody) {
      headers.push("Transfer-Encoding", "chunked");
    }
    // Where a value went out, the answer comes plain, so that the proxy can take it out again
    if (used.size > 0) {
      for (let i = headers.length - 2; i >= 0; i -= 2) if (headers[i]!.toLowerCase() === "accept-encoding") headers.splice(i, 2);
      headers.push("Accept-Encoding", "identity");
    }

    const port = ctx.addresses[0]?.port ?? 443;
    let bytesOut = 0;
    let bytesIn = 0;
    let recorded = false;
    const record = (extra: Partial<SandboxEgressData>): void => {
      if (recorded) return;
      recorded = true;
      ctx.lease.record({
        ...base,
        bytes_out: bytesOut,
        bytes_in: bytesIn,
        duration_ms: Date.now() - started,
        ...(used.size > 0 ? { substituted: [...used].sort() } : {}),
        ...(kept.length > 0 ? { kept } : {}),
        ...(unavailable.length > 0 ? { unavailable } : {}),
        ...extra,
      });
    };
    const upstream = httpsRequest({
      host: ctx.host,
      servername: ctx.host,
      port,
      method,
      path,
      headers: headers as unknown as Record<string, string>,
      // Only the addresses checked at CONNECT: a second lookup could answer differently
      lookup: pinnedLookup(ctx.host, ctx.addresses.map((a) => ({ address: a.address, family: a.family }))),
      // One connection per request: none is shared between runs, or kept past the request
      agent: false,
      ...(this.opts.upstreamCa ? { ca: this.opts.upstreamCa } : {}),
    });
    const connectTimer = setTimeout(() => upstream.destroy(this.timedOut("connect_timeout")), this.limits.connectMs);
    upstream.on("socket", (s) => {
      s.once("secureConnect", () => clearTimeout(connectTimer));
      s.setTimeout(this.limits.idleMs, () => upstream.destroy(this.timedOut("idle")));
    });
    upstream.on("error", (err) => {
      clearTimeout(connectTimer);
      const failed = failureOf(err, "upstream");
      if (!res.headersSent) answer(502, `Ergando-Egress: ${ctx.host} nicht erreichbar (${failed.error}).`);
      else res.destroy();
      record({ status: 502, ...failed });
    });
    upstream.on("response", (up) => {
      clearTimeout(connectTimer);
      this.relayAnswer(up, res, method, ctx.entries, (n) => (bytesIn += n), (status, extra) => record({ status, ...extra }), ctx.lease, base, answer);
    });
    res.on("close", () => {
      if (!res.writableFinished) upstream.destroy();
    });
    upstream.once("finish", release);
    upstream.once("close", release);
    if (body) {
      bytesOut = body.length;
      upstream.end(body);
    } else {
      for (const c of prefix) {
        bytesOut += c.length;
        upstream.write(c);
      }
      req.on("data", (c: Buffer) => (bytesOut += c.length));
      req.pipe(upstream);
    }
  }

  /**
   * A request whose handling failed (the sandbox broke it off mid-body, the
   * store did not answer): its answer ends, the proxy goes on. Never a
   * rejection left behind, which would end the whole process.
   */
  private failed(err: unknown, res: ServerResponse): void {
    const message = err instanceof Error ? err.message : String(err);
    if (!(err instanceof Error && (err as NodeJS.ErrnoException).code === "ECONNRESET")) this.log(`Egress-Proxy: eine Anfrage scheiterte (${message.slice(0, 200)})`);
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8", connection: "close" }).end("Ergando-Egress: die Anfrage scheiterte im Proxy.\n");
    } else res.destroy();
  }

  /**
   * Reads a body to put a value in, up to bodyMax bytes, each piece taken from the room for bodies as it comes:
   * all of it; or the pieces read, when it is longer ("too_large") or the room is gone ("busy"), to go on as they
   * are; or "late" when it has not come whole within bodyMs (then nothing of it goes on).
   */
  private readBody(req: IncomingMessage, take: (n: number) => boolean): Promise<{ kind: "complete"; data: Buffer } | { kind: "too_large" | "busy"; chunks: Buffer[] } | { kind: "late" }> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const stop = (): void => {
        clearTimeout(timer);
        req.off("data", onData);
        req.off("end", onEnd);
        req.off("error", onError);
      };
      const onData = (c: Buffer): void => {
        chunks.push(c);
        size += c.length;
        const over = size > this.limits.bodyMax;
        if (over || !take(c.length)) {
          stop();
          req.pause();
          resolve({ kind: over ? "too_large" : "busy", chunks });
        }
      };
      const onEnd = (): void => {
        stop();
        resolve({ kind: "complete", data: Buffer.concat(chunks) });
      };
      const onError = (err: Error): void => {
        stop();
        reject(err);
      };
      const timer = setTimeout(() => {
        stop();
        req.pause();
        resolve({ kind: "late" });
      }, this.limits.bodyMs);
      req.on("data", onData);
      req.once("end", onEnd);
      req.once("error", onError);
    });
  }

  /**
   * An answer back to the sandbox: every value of the connection's entries
   * replaced by its placeholder, in the headers and in the body (decoded first
   * if compressed); an encoding the proxy cannot read is refused.
   */
  private relayAnswer(
    up: IncomingMessage,
    res: ServerResponse,
    method: string,
    entries: ReadonlyArray<EgressEntry & { value: string }>,
    countIn: (n: number) => void,
    done: (status: number, extra?: Partial<SandboxEgressData>) => void,
    lease: LeaseState,
    base: SandboxEgressData,
    answer: (status: number, text: string) => void,
  ): void {
    const status = up.statusCode ?? 0;
    // A status no client takes and the core cannot write (099, 000): 502, the server's answer dropped
    if (!Number.isInteger(status) || status < 100 || status > 999) {
      up.destroy();
      const shown = String(up.statusCode).slice(0, 12);
      this.note(lease, `[egress] Lauf ${lease.runId}: ${method} ${base.host ?? "?"} antwortete mit dem ungültigen Status ${shown}; 502 an die Sandbox`);
      answer(502, `Ergando-Egress: ${base.host ?? "?"} antwortete mit einem ungültigen Status.`);
      done(502, failure("bad_status", `ungültiger Status ${shown} vom Server`, { status: shown }));
      return;
    }
    const swaps: Swap[] = entries.map((e) => ({ from: e.value, to: e.placeholder }));
    const encoding = String(up.headers["content-encoding"] ?? "").trim().toLowerCase();
    const noBody = method === "HEAD" || status === 204 || status === 304 || (status >= 100 && status < 200);
    let decoder: Transform | null = null;
    if (!noBody && encoding && encoding !== "identity" && swaps.length > 0) {
      decoder = decoderFor(encoding);
      if (!decoder) {
        up.destroy();
        this.note(lease, `[egress] Lauf ${lease.runId}: blockiert ${method} ${base.host ?? "?"} (${BLOCK_TEXT.encoding}: ${encoding.slice(0, 40)})`);
        answer(STATUS_OF.encoding, `Ergando-Egress: ${base.host ?? "?"} ${BLOCK_TEXT.encoding}.`);
        done(STATUS_OF.encoding, { blocked: "encoding" });
        return;
      }
    }
    try {
      const headers: string[] = [];
      const raw = up.rawHeaders;
      for (let i = 0; i + 1 < raw.length; i += 2) {
        const lower = raw[i]!.toLowerCase();
        if (HOP.has(lower)) continue;
        // The body may change its length; a decoded one has no encoding left
        if (swaps.length > 0 && !noBody && lower === "content-length") continue;
        if (decoder && lower === "content-encoding") continue;
        headers.push(raw[i]!, swaps.length > 0 ? swapText(raw[i + 1]!, swaps).text : raw[i + 1]!);
      }
      // The status's own text, never the server's: a control character in it would end the core
      res.writeHead(status, headers);
    } catch (err) {
      // Whatever else the core cannot write: 502, never an exception that ends the process
      up.destroy();
      decoder?.destroy();
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 120);
      this.note(lease, `[egress] Lauf ${lease.runId}: die Antwort von ${base.host ?? "?"} ließ sich nicht weitergeben (${message}); 502 an die Sandbox`);
      if (!res.headersSent) {
        // The text the failed head set would stay
        res.statusMessage = "";
        answer(502, `Ergando-Egress: die Antwort von ${base.host ?? "?"} ließ sich nicht weitergeben.`);
      } else res.destroy();
      done(502, failure("not_forwarded", `Antwort nicht weitergegeben (${message})`, { detail: message }));
      return;
    }
    up.on("data", (c: Buffer) => countIn(c.length));
    const stages: NodeJS.ReadWriteStream[] = [];
    if (decoder) stages.push(decoder);
    if (swaps.length > 0) stages.push(new SwapStream(swaps));
    pipeline([up, ...stages, res], (err) => {
      done(status, err && !res.writableFinished ? failureOf(err, "transfer") : {});
    });
  }

  private onOpenedUpgrade(req: IncomingMessage, socket: Duplex): void {
    const ctx = this.opened.get(socket);
    if (!ctx) {
      socket.destroy();
      return;
    }
    this.blocked(ctx.lease, { kind: "https", host: ctx.host, port: 443, method: req.method ?? "GET", path: redactPath(req.url ?? "/"), blocked: "upgrade", duration_ms: 0 }, (status, text) =>
      this.answerRaw(socket, status, text),
    );
  }

  // ---------- Plain http ----------

  private onPlainUpgrade(req: IncomingMessage, socket: Duplex): void {
    socket.on("error", () => undefined);
    const lease = this.authorize(req.headers["proxy-authorization"]);
    if (!lease) {
      this.noteRefused();
      this.answerRaw(socket, 407, "Ergando-Egress: Proxy-Authorization mit dem Token des Laufs fehlt oder stimmt nicht.", 'Proxy-Authenticate: Basic realm="Ergando egress"\r\n');
      return;
    }
    let host = "?";
    try {
      host = normalizeHost(new URL(req.url ?? "").hostname);
    } catch {
      // not an address: the host stays unknown
    }
    this.blocked(lease, { kind: "http", host, port: 80, method: req.method ?? "GET", blocked: "upgrade", duration_ms: 0 }, (status, text) => this.answerRaw(socket, status, text));
  }

  /** An absolute http:// request: passed on as it is, never with a value put in */
  private async onPlain(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = Date.now();
    const method = (req.method ?? "GET").toUpperCase();
    const answer = (status: number, text: string, extra: Record<string, string> = {}): void => {
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8", connection: "close", ...extra }).end(`${text}\n`);
    };
    const lease = this.authorize(req.headers["proxy-authorization"]);
    if (!lease) {
      this.noteRefused();
      answer(407, "Ergando-Egress: Proxy-Authorization mit dem Token des Laufs fehlt oder stimmt nicht.", { "proxy-authenticate": 'Basic realm="Ergando egress"' });
      return;
    }
    this.named(req.socket);
    let url: URL | null = null;
    try {
      url = new URL(req.url ?? "");
    } catch {
      url = null;
    }
    const host = url ? normalizeHost(url.hostname) : "?";
    const port = url ? Number(url.port || (url.protocol === "http:" ? 80 : 0)) : 0;
    const path = url ? `${url.pathname}${url.search}` : "/";
    const base: SandboxEgressData = { kind: "http", host, port, method, path: redactPath(path) };
    if (!url || url.protocol !== "http:") return this.blocked(lease, { ...base, blocked: "protocol", duration_ms: 0 }, answer);
    const problem = this.checkTarget(host, port, 80);
    if (problem) return this.blocked(lease, { ...base, blocked: problem, duration_ms: 0 }, answer);
    // Exactly one Host, the address's host: the request goes on with its headers, and a server or front that
    // routes by Host would otherwise take it to a host nobody allowed
    const named = hostsOf(req.rawHeaders);
    if (named.length !== 1 || named[0]!.host !== host || (named[0]!.port !== undefined && named[0]!.port !== port)) {
      return this.blocked(lease, { ...base, blocked: "host_mismatch", duration_ms: 0 }, answer);
    }
    // Over the limit before the rules are even asked for
    if (this.overLimit(lease)) return this.blocked(lease, { ...base, blocked: "limit", duration_ms: 0 }, answer);
    const rules = await lease.rules();
    if (lease.closed || res.destroyed) return void res.destroy();
    if (!hostAllowed(host, rules.allowHosts)) return this.blocked(lease, { ...base, blocked: "not_allowed", duration_ms: 0 }, answer);
    if (this.overLimit(lease)) return this.blocked(lease, { ...base, blocked: "limit", duration_ms: 0 }, answer);
    this.hold(lease, res);
    const resolved = await this.resolveFor(lease, host);
    if (lease.closed || res.destroyed) return void res.destroy();
    if ("blocked" in resolved) return this.blocked(lease, { ...base, blocked: resolved.blocked, duration_ms: Date.now() - started }, answer);
    if ("failure" in resolved) {
      lease.record({ ...base, status: 502, ...resolved.failure, duration_ms: Date.now() - started });
      answer(502, `Ergando-Egress: ${resolved.failure.error}.`);
      return;
    }
    // Nothing is put in over plain http; a value the host knows anyway is still taken out of its answer
    const covering = rules.entries.filter((e) => hostAllowed(host, e.allowed_hosts));
    const values = covering.length > 0 ? (await lease.values(covering.map((e) => e.ref))).values : new Map<string, string>();
    if (lease.closed || res.destroyed) return void res.destroy();
    const entries = covering.flatMap((e) => (values.has(e.ref) ? [{ ...e, value: values.get(e.ref)! }] : []));
    // A placeholder sent over plain http goes on as it is: said in the event
    const plainKept = rules.entries.some((e) => req.rawHeaders.some((v, i) => i % 2 === 1 && v.includes(e.placeholder)) || path.includes(e.placeholder));
    const connectionTokens = new Set(
      String(req.headers.connection ?? "")
        .toLowerCase()
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
    );
    const headers: string[] = [];
    const raw = req.rawHeaders;
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const lower = raw[i]!.toLowerCase();
      if (HOP.has(lower) || connectionTokens.has(lower)) continue;
      headers.push(raw[i]!, raw[i + 1]!);
    }
    if (req.headers["content-length"] === undefined && req.headers["transfer-encoding"] !== undefined) headers.push("Transfer-Encoding", "chunked");
    if (entries.length > 0) {
      for (let i = headers.length - 2; i >= 0; i -= 2) if (headers[i]!.toLowerCase() === "accept-encoding") headers.splice(i, 2);
      headers.push("Accept-Encoding", "identity");
    }
    let bytesOut = 0;
    let bytesIn = 0;
    let recorded = false;
    const record = (extra: Partial<SandboxEgressData>): void => {
      if (recorded) return;
      recorded = true;
      lease.record({ ...base, bytes_out: bytesOut, bytes_in: bytesIn, duration_ms: Date.now() - started, ...(plainKept ? { kept: ["plain_http" as const] } : {}), ...extra });
    };
    const upstream = httpRequest({
      host,
      port: resolved.addresses[0]?.port ?? 80,
      method,
      path,
      headers: headers as unknown as Record<string, string>,
      lookup: pinnedLookup(host, resolved.addresses.map((a) => ({ address: a.address, family: a.family }))),
      agent: false,
    });
    const connectTimer = setTimeout(() => upstream.destroy(this.timedOut("connect_timeout")), this.limits.connectMs);
    upstream.on("socket", (s) => {
      s.once("connect", () => clearTimeout(connectTimer));
      s.setTimeout(this.limits.idleMs, () => upstream.destroy(this.timedOut("idle")));
    });
    upstream.on("error", (err) => {
      clearTimeout(connectTimer);
      const failed = failureOf(err, "upstream");
      if (!res.headersSent) answer(502, `Ergando-Egress: ${host} nicht erreichbar (${failed.error}).`);
      else res.destroy();
      record({ status: 502, ...failed });
    });
    upstream.on("response", (up) => {
      clearTimeout(connectTimer);
      this.relayAnswer(up, res, method, entries, (n) => (bytesIn += n), (status, extra) => record({ status, ...extra }), lease, base, answer);
    });
    res.on("close", () => {
      if (!res.writableFinished) upstream.destroy();
    });
    req.on("data", (c: Buffer) => (bytesOut += c.length));
    req.pipe(upstream);
  }
}
