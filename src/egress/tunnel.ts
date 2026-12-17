// The egress tunnel: how the relay of a runner on another node
// reaches the core's egress proxy. Beside the core (compose.split) the relay
// dials core:8790 over the Compose network; across nodes there is only the
// core's HTTPS domain behind the reverse proxy (Traefik), which carries no
// HTTP CONNECT but does carry WebSocket. So each connection of a sandbox
// becomes one WebSocket to /egress/tunnel on the core's domain (TLS ends at
// the proxy, as for every other request), and the core passes its bytes to
// its own egress proxy on 127.0.0.1, nowhere else.
//
// The key is not the runner's token: it is derived from it
// (HMAC-SHA256(RUNNER_TOKEN, "ergando egress tunnel v1")), so a key that got
// out (a proxy's log) opens no runner API. The core knows every runner's token
// and so every key, compares them in constant time, and counts wrong ones in
// the same table as wrong tokens at /api. Through the tunnel go the same bytes
// as over the Compose network: the egress proxy still asks every connection for
// a run's token (Proxy-Authorization), keeps its limits, and puts values in only
// where it opens TLS itself; what comes back carries placeholders. No secret
// value ever travels to the runner.
//
// A probe (X-Ergando-Probe: 1) opens a tunnel that the core closes at once once
// it reached its proxy: the runner learns that the way works, through every
// proxy in between, and says so in its health (egress `enforced` or `off` with
// why); a runner whose tunnel fails takes no sandbox with the network allowlist.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { BlockList, connect as netConnect, isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { FailedTokens } from "../server/failed-tokens.js";
import { said } from "../i18n/said.js";
import type { EgressHealth } from "../sandbox/types.js";
import { acceptOf, isWsKey, newWsKey, WsStream } from "./ws.js";

/** Where the core takes tunnels */
export const TUNNEL_PATH = "/egress/tunnel";
const KEY_LABEL = "ergando egress tunnel v1";
/** Tunnels at once per runner (the relay's 512) and in all */
const PER_RUNNER = 512;
const TOTAL = 2_048;
/** A tunnel without traffic this long ends (the relay ends its side after 60 s) */
const IDLE_MS = 120_000;
/** How often a runner probes its tunnel, and how long a probe may take */
export const PROBE_EVERY_MS = 30_000;
const PROBE_MS = 10_000;

/** The tunnel's key for a runner's token */
export function tunnelKey(runnerToken: string): string {
  return createHmac("sha256", runnerToken).update(KEY_LABEL).digest("hex");
}

/** Whether a value is the address of a tunnel (ws:// or wss://) rather than host:port */
export function isTunnelUrl(text: string): boolean {
  try {
    const u = new URL(text);
    return (u.protocol === "wss:" || u.protocol === "ws:") && u.hostname !== "" && u.username === "" && u.password === "";
  } catch {
    return false;
  }
}

// ---------- The client's address behind trusted proxies ----------

/** Names proxy-addr knows, as ERGANDO_TRUST_PROXY takes them */
const NAMED: Record<string, Array<[string, number, "ipv4" | "ipv6"]>> = {
  loopback: [
    ["127.0.0.0", 8, "ipv4"],
    ["::1", 128, "ipv6"],
  ],
  linklocal: [
    ["169.254.0.0", 16, "ipv4"],
    ["fe80::", 10, "ipv6"],
  ],
  uniquelocal: [
    ["10.0.0.0", 8, "ipv4"],
    ["172.16.0.0", 12, "ipv4"],
    ["192.168.0.0", 16, "ipv4"],
    ["fc00::", 7, "ipv6"],
  ],
};

const plainV4 = (a: string): string => a.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");

/**
 * The client's address as Fastify's request.ip says it for the same trust (proxy-addr): from the socket's address
 * back through X-Forwarded-For, as long as the address at hand is trusted
 */
export function clientAddress(remote: string | undefined, forwarded: string | string[] | undefined, trust: false | number | string[]): string {
  const chain = [plainV4(remote ?? "")];
  if (trust !== false) {
    const list = (Array.isArray(forwarded) ? forwarded.join(",") : (forwarded ?? "")).split(",").map((s) => plainV4(s.trim())).filter(Boolean);
    chain.push(...list.reverse());
  }
  let trusted: (address: string, hop: number) => boolean;
  if (trust === false) trusted = () => false;
  else if (typeof trust === "number") trusted = (_a, hop) => hop < trust;
  else {
    const block = new BlockList();
    for (const entry of trust) {
      const named = NAMED[entry];
      if (named) for (const [net, bits, family] of named) block.addSubnet(net, bits, family);
      else {
        const [address, bits] = entry.split("/");
        const family = isIP(address ?? "") === 6 ? "ipv6" : "ipv4";
        if (bits === undefined) block.addAddress(address!, family);
        else block.addSubnet(address!, Number(bits), family);
      }
    }
    trusted = (a) => {
      const family = isIP(a);
      return family !== 0 && block.check(a, family === 6 ? "ipv6" : "ipv4");
    };
  }
  for (let i = 0; i < chain.length - 1; i++) if (!trusted(chain[i]!, i)) return chain[i]!;
  return chain[chain.length - 1]!;
}

// ---------- The core's side ----------

export interface TunnelEndpointOptions {
  /** The runners whose relays may open tunnels, with their tokens (the keys are derived from them) */
  runners: () => Array<{ name: string; token: string }>;
  /** Where the egress proxy listens, or null without one */
  target: () => { host: string; port: number } | null;
  /** Whose X-Forwarded-For counts (ERGANDO_TRUST_PROXY) */
  trustProxy: false | number | string[];
  /** Wrong keys per address, the table of /api's wrong tokens */
  failures: FailedTokens;
  log?: (line: string) => void;
  perRunner?: number;
  total?: number;
  idleMs?: number;
  connectMs?: number;
  /** How often open tunnels are held against the runners' keys (tests: shorter) */
  sweepMs?: number;
}

/** How often the open tunnels are held against the runners as they are now: a runner deleted or given a new token ends its tunnels */
const SWEEP_MS = 5_000;

/** A tunnel passed on to the egress proxy */
interface OpenTunnel {
  ws: WsStream;
  up: Socket;
  /** The digest of the key it was opened with: once its runner no longer has it, the tunnel ends */
  key: Buffer;
}

/** A runner's tunnels: those open and the handshakes still on their way to the proxy, which hold their place too */
interface RunnerTunnels {
  open: Set<OpenTunnel>;
  pending: number;
}

function digest(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

/** An answer to a handshake the core does not take: status line, nothing about why to whoever has no key */
function refuse(socket: Duplex, status: number, text: string, headers: Record<string, string> = {}): void {
  const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("");
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n${extra}\r\n`);
  setTimeout(() => socket.destroy(), 1_000).unref();
}

export class EgressTunnelEndpoint {
  /**
   * Per runner its open tunnels and pending handshakes: one entry per runner, made once and dropped when it holds
   * nothing, so handshakes that come at once all count against the same limits
   */
  private readonly byRunner = new Map<string, RunnerTunnels>();
  /** Places held in all: open tunnels and pending handshakes */
  private held = 0;
  private keys: { from: string; list: Array<{ name: string; key: Buffer }> } = { from: "", list: [] };
  private sweeper: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(private readonly opts: TunnelEndpointOptions) {}

  /** The derived keys, computed again only when the runners or their tokens changed */
  private keyList(): Array<{ name: string; key: Buffer }> {
    const runners = this.opts.runners().filter((r) => r.token !== "");
    const from = digest(JSON.stringify(runners.map((r) => [r.name, r.token]))).toString("hex");
    if (from !== this.keys.from) {
      const changed = this.keys.from !== "";
      this.keys = { from, list: runners.map((r) => ({ name: r.name, key: digest(tunnelKey(r.token)) })) };
      if (changed) this.sweep();
    }
    return this.keys.list;
  }

  /**
   * Ends every open tunnel whose runner is gone or has another key now: a tunnel lives longer than the handshake
   * that let it in, and a runner deleted (runners.delete) or given a new token must not keep a way to the egress
   * proxy
   */
  private sweep(): void {
    const valid = new Set(this.keys.list.map((k) => `${k.name}\u0000${k.key.toString("hex")}`));
    for (const [name, entry] of this.byRunner) {
      for (const t of entry.open) {
        if (valid.has(`${name}\u0000${t.key.toString("hex")}`)) continue;
        this.opts.log?.(`[egress] Tunnel von „${name}“ beendet: der Runner ist gelöscht oder hat ein neues Token`);
        t.up.destroy();
        t.ws.destroy();
      }
    }
  }

  /** The timer that sweeps, only while tunnels are open */
  private watch(): void {
    if (this.held > 0 && !this.sweeper && !this.closed) {
      this.sweeper = setInterval(() => {
        this.keyList();
        this.sweep();
      }, this.opts.sweepMs ?? SWEEP_MS);
      this.sweeper.unref();
    } else if (this.held === 0 && this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = null;
    }
  }

  /** A runner's entry, made on its first handshake */
  private entryOf(runner: string): RunnerTunnels {
    let entry = this.byRunner.get(runner);
    if (!entry) {
      entry = { open: new Set(), pending: 0 };
      this.byRunner.set(runner, entry);
    }
    return entry;
  }

  /** Drops a runner's entry once it holds nothing */
  private prune(runner: string, entry: RunnerTunnels): void {
    if (entry.open.size === 0 && entry.pending === 0 && this.byRunner.get(runner) === entry) this.byRunner.delete(runner);
    this.watch();
  }

  /** Tunnels open now, in all and by runner */
  stats(): { open: number; runners: Record<string, number> } {
    const runners: Record<string, number> = {};
    let open = 0;
    for (const [name, entry] of this.byRunner) {
      if (entry.open.size === 0) continue;
      runners[name] = entry.open.size;
      open += entry.open.size;
    }
    return { open, runners };
  }

  /** A request for an upgrade: true when it was the tunnel's (answered here), false for any other path */
  handle(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if ((req.url ?? "").split("?")[0] !== TUNNEL_PATH) return false;
    socket.on("error", () => undefined);
    if (req.method !== "GET" || String(req.headers.upgrade ?? "").toLowerCase() !== "websocket" || req.headers["sec-websocket-version"] !== "13" || !isWsKey(req.headers["sec-websocket-key"])) {
      refuse(socket, 400, "Bad Request");
      return true;
    }
    const ip = clientAddress(req.socket.remoteAddress, req.headers["x-forwarded-for"], this.opts.trustProxy);
    const header = req.headers.authorization;
    const tried = typeof header === "string" && header !== "";
    if (tried) {
      const wait = this.opts.failures.blocked(ip);
      if (wait > 0) {
        refuse(socket, 429, "Too Many Requests", { "Retry-After": String(wait) });
        return true;
      }
    }
    const given = tried && header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const presented = digest(given);
    // Every key compared, in constant time each, whichever matches
    let match: { name: string; key: Buffer } | null = null;
    for (const k of this.keyList()) if (timingSafeEqual(presented, k.key) && given !== "") match ??= k;
    if (!match) {
      if (tried) this.opts.failures.note(ip);
      refuse(socket, 401, "Unauthorized");
      return true;
    }
    const runner = match.name;
    const target = this.closed ? null : this.opts.target();
    if (!target) {
      refuse(socket, 503, "Service Unavailable", { "X-Ergando-Reason": "no-proxy" });
      return true;
    }
    // The place is taken now, before the proxy is dialled: handshakes that come at once each see the others
    const entry = this.entryOf(runner);
    if (entry.open.size + entry.pending >= (this.opts.perRunner ?? PER_RUNNER) || this.held >= (this.opts.total ?? TOTAL)) {
      this.prune(runner, entry);
      refuse(socket, 503, "Service Unavailable", { "X-Ergando-Reason": "limit" });
      return true;
    }
    entry.pending++;
    this.held++;
    this.watch();
    let reserved = true;
    /** Gives the place back of a handshake that came to nothing */
    const release = (): void => {
      if (!reserved) return;
      reserved = false;
      entry.pending--;
      this.held--;
      this.prune(runner, entry);
    };
    const probe = req.headers["x-ergando-probe"] === "1";
    const wsKey = req.headers["sec-websocket-key"] as string;
    // The proxy first: a tunnel the core cannot pass on is never accepted
    const up = netConnect({ host: target.host, port: target.port, allowHalfOpen: true });
    up.on("error", () => undefined);
    const timer = setTimeout(() => up.destroy(), this.opts.connectMs ?? 10_000);
    let accepted = false;
    up.once("close", () => {
      clearTimeout(timer);
      if (!accepted) {
        release();
        refuse(socket, 503, "Service Unavailable", { "X-Ergando-Reason": "no-proxy" });
      }
    });
    socket.once("close", () => {
      if (!accepted) up.destroy();
    });
    up.once("connect", () => {
      clearTimeout(timer);
      // Gone meanwhile: the client, the server, or the runner's key (a runner deleted while its handshake waited)
      if (socket.destroyed || this.closed || !this.keyList().some((k) => k.name === runner && k.key.equals(match.key))) {
        up.destroy();
        socket.destroy();
        return;
      }
      accepted = true;
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptOf(wsKey)}\r\n\r\n`);
      const ws = new WsStream(socket as Socket, "server", head);
      ws.on("error", () => undefined);
      if (probe) {
        // The way works up to the proxy: said with a clean close, nothing passed on
        release();
        up.destroy();
        ws.close(1000, "ok");
        return;
      }
      // The handshake's place becomes the tunnel's
      const tunnel: OpenTunnel = { ws, up, key: match.key };
      reserved = false;
      entry.pending--;
      entry.open.add(tunnel);
      const idle = this.opts.idleMs ?? IDLE_MS;
      (socket as Socket).setTimeout?.(idle, () => ws.destroy());
      up.setTimeout(idle, () => up.destroy());
      ws.pipe(up);
      up.pipe(ws);
      ws.once("close", () => {
        if (entry.open.delete(tunnel)) {
          this.held--;
          this.prune(runner, entry);
        }
        up.destroy();
      });
      up.once("close", () => {
        // The proxy ended the connection: whatever it still had to say goes first, then the tunnel ends
        if (ws.destroyed) return;
        if (!ws.writableEnded) ws.end();
        setTimeout(() => ws.destroy(), 5_000).unref();
      });
    });
    return true;
  }

  /** Every tunnel ends (the server stops); handshakes still on their way are not accepted any more */
  close(): void {
    this.closed = true;
    for (const entry of this.byRunner.values()) {
      for (const t of entry.open) {
        t.up.destroy();
        t.ws.destroy();
      }
    }
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
  }
}

// ---------- The runner's side ----------

export interface TunnelClientOptions {
  /** wss://<core's domain>/egress/tunnel (ws:// only in tests and inside one network) */
  url: string;
  /** The runner's own token: the tunnel's key is derived from it, the token itself never goes out */
  token: string;
  log?: (line: string) => void;
  /** Tests: CAs to trust for the core's certificate */
  ca?: string[];
}

/** Why a tunnel did not open, as the runner's health says it */
class TunnelRefused extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
  ) {
    super(`HTTP ${status}${reason ? ` (${reason})` : ""}`);
  }
}

export class EgressTunnelClient {
  readonly url: URL;
  private readonly key: string;
  private last: EgressHealth = { state: "off", reason: said("egress.tunnel_pending") };
  private checked = 0;
  private timer: NodeJS.Timeout | null = null;
  private probing: Promise<EgressHealth> | null = null;

  constructor(private readonly opts: TunnelClientOptions) {
    if (!isTunnelUrl(opts.url)) throw new Error(`Keine Adresse eines Tunnels: ${JSON.stringify(opts.url.slice(0, 100))} (wss://…/egress/tunnel)`);
    this.url = new URL(opts.url);
    this.key = tunnelKey(opts.token);
  }

  /** Where the tunnel goes, without anything secret (for logs) */
  get where(): string {
    return `${this.url.protocol}//${this.url.host}${this.url.pathname}`;
  }

  /** One WebSocket to the core, open once the core took it and reached its proxy */
  private open(signal: AbortSignal, probe: boolean): Promise<WsStream> {
    const secure = this.url.protocol === "wss:";
    const lib = secure ? https : http;
    const wsKey = newWsKey();
    return new Promise<WsStream>((resolve, reject) => {
      const req = lib.request({
        protocol: secure ? "https:" : "http:",
        hostname: this.url.hostname.replace(/^\[|\]$/g, ""),
        port: this.url.port || (secure ? 443 : 80),
        path: `${this.url.pathname}${this.url.search}`,
        method: "GET",
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": wsKey,
          Authorization: `Bearer ${this.key}`,
          ...(probe ? { "X-Ergando-Probe": "1" } : {}),
        },
        ...(secure && this.opts.ca ? { ca: this.opts.ca } : {}),
        // One socket per tunnel, never pooled
        agent: false,
      });
      const onAbort = (): void => {
        req.destroy(new Error("aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      req.on("upgrade", (res, socket: Socket, head: Buffer) => {
        signal.removeEventListener("abort", onAbort);
        if (res.headers["sec-websocket-accept"] !== acceptOf(wsKey)) {
          socket.destroy();
          reject(new TunnelRefused(res.statusCode ?? 0, "accept"));
          return;
        }
        resolve(new WsStream(socket, "client", head));
      });
      req.on("response", (res) => {
        signal.removeEventListener("abort", onAbort);
        res.resume();
        reject(new TunnelRefused(res.statusCode ?? 0, String(res.headers["x-ergando-reason"] ?? "")));
      });
      req.on("error", (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      });
      req.end();
    });
  }

  /** A connection to the egress proxy through the tunnel, for the relay */
  dial(signal: AbortSignal): Promise<Duplex> {
    return this.open(signal, false);
  }

  /** Whether a tunnel opens now and reaches the core's proxy */
  async probe(): Promise<EgressHealth> {
    this.probing ??= (async () => {
      const control = new AbortController();
      const timer = setTimeout(() => control.abort(), PROBE_MS);
      let health: EgressHealth;
      try {
        const ws = await this.open(control.signal, true);
        ws.on("error", () => undefined);
        // The core closes it once its proxy answered; one that does not within the probe's time is no way
        const code = await new Promise<number | null>((resolve) => {
          const quiet = setTimeout(() => ws.destroy(), PROBE_MS);
          ws.on("close", () => {
            clearTimeout(quiet);
            resolve(ws.closeCode);
          });
          ws.resume();
        });
        health = code === 1000 ? { state: "enforced" } : { state: "off", reason: said("egress.tunnel_unreachable", { at: this.where, error: `close ${code ?? "-"}` }) };
      } catch (err) {
        if (err instanceof TunnelRefused && (err.status === 401 || err.status === 429)) health = { state: "off", reason: said("egress.tunnel_refused", { at: this.where }) };
        else if (err instanceof TunnelRefused && err.reason === "no-proxy") health = { state: "off", reason: said("egress.tunnel_no_proxy") };
        else {
          const error = control.signal.aborted ? "timeout" : ((err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err)));
          health = { state: "off", reason: said("egress.tunnel_unreachable", { at: this.where, error: error.slice(0, 200) }) };
        }
      } finally {
        clearTimeout(timer);
      }
      const before = this.last;
      this.last = health;
      this.checked = Date.now();
      if (health.state !== before.state) this.opts.log?.(`[egress] Tunnel zu ${this.where}: ${health.state === "enforced" ? "offen" : "geht nicht"}`);
      return health;
    })().finally(() => {
      this.probing = null;
    });
    return this.probing;
  }

  /** The last probe's result (before the first one: off, being checked) */
  state(): EgressHealth {
    return this.last;
  }

  /** When the last probe ended */
  get lastChecked(): number {
    return this.checked;
  }

  /** Probes now and then every PROBE_EVERY_MS */
  start(): void {
    if (this.timer) return;
    void this.probe();
    this.timer = setInterval(() => void this.probe(), PROBE_EVERY_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
