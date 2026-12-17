// The relay of the allowlist network: where Ergando sets iptables
// around the network's bridge (the roles runner and all), a sandbox reaches
// nothing but this relay on the bridge's gateway, and the relay passes bytes
// on to the egress proxy in the core (SANDBOX_EGRESS_UPSTREAM, in `all` the
// core's own listener). It holds no secret and reads nothing: who may go
// where is the proxy's to decide, with the run's token. On a runner of
// another node each connection goes through a tunnel to the core
// instead (src/egress/tunnel.ts), which `dial` opens.

import { connect as netConnect, createServer, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";

export interface RelayOptions {
  /** The bridge's gateway address and the port (3128) */
  host: string;
  port: number;
  /** host:port of the egress proxy; with `dial`, only where that goes, for the log */
  upstream: string;
  /** Opens the way to the proxy for one connection (the tunnel to a core on another node) */
  dial?: (signal: AbortSignal) => Promise<Duplex>;
  log?: (line: string) => void;
  /** Connections at once (default 512), and how long one may stand without traffic (default 60 s) */
  maxConnections?: number;
  idleMs?: number;
  connectMs?: number;
  /**
   * Connections at once from one address (default 64): each sandbox has its own address on the bridge, so one
   * sandbox cannot take all the relay's places from the others
   */
  perSource?: number;
}

/** host:port as given (a name, an IPv4 address, or an IPv6 address in brackets) */
export function parseHostPort(text: string): { host: string; port: number } | null {
  const m = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/.exec(text.trim());
  if (!m) return null;
  const port = Number(m[2]);
  if (port < 1 || port > 65_535) return null;
  return { host: m[1]!.replace(/^\[|\]$/g, ""), port };
}

export class EgressRelay {
  private server: Server | null = null;
  private readonly sockets = new Set<Duplex>();
  private readonly dial: (signal: AbortSignal) => Promise<Duplex>;
  /** Connections at once per client address, and the ones refused since the last line in the log */
  private readonly bySource = new Map<string, number>();
  private refused = 0;
  private refusedSaid = 0;

  constructor(private readonly opts: RelayOptions) {
    if (opts.dial) {
      this.dial = opts.dial;
      return;
    }
    const up = parseHostPort(opts.upstream);
    if (!up) throw new Error(`Kein Ziel für das Relais: ${JSON.stringify(opts.upstream.slice(0, 100))} (host:port)`);
    this.dial = (signal) =>
      new Promise<Duplex>((resolve, reject) => {
        const socket = netConnect({ host: up.host, port: up.port, allowHalfOpen: true });
        const onAbort = (): void => {
          socket.destroy();
          reject(new Error("timeout"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        socket.once("connect", () => {
          signal.removeEventListener("abort", onAbort);
          resolve(socket);
        });
        socket.once("error", (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        });
      });
  }

  get listening(): boolean {
    return this.server?.listening ?? false;
  }

  async start(): Promise<void> {
    if (this.server?.listening) return;
    // Half-open both ways: a client that ends its side still gets the rest of the answer
    const server = createServer({ allowHalfOpen: true }, (client) => this.pass(client));
    server.maxConnections = this.opts.maxConnections ?? 512;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.opts.port, this.opts.host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.on("error", (err) => this.opts.log?.(`[egress] Relais ${this.opts.host}:${this.opts.port}: ${err.message}`));
    this.server = server;
  }

  private pass(client: Socket): void {
    client.on("error", () => undefined);
    // An IPv4 client of a dual-stack listener is ::ffff:a.b.c.d
    const source = (client.remoteAddress ?? "?").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
    const now = this.bySource.get(source) ?? 0;
    if (now >= (this.opts.perSource ?? 64)) {
      client.destroy();
      this.refused++;
      if (Date.now() - this.refusedSaid >= 10_000) {
        this.refusedSaid = Date.now();
        this.opts.log?.(`[egress] Relais: ${this.refused} Verbindung${this.refused === 1 ? "" : "en"} abgewiesen, ${source} hielt schon ${now} (höchstens ${this.opts.perSource ?? 64} je Sandbox)`);
        this.refused = 0;
      }
      return;
    }
    this.bySource.set(source, now + 1);
    client.once("close", () => {
      const left = (this.bySource.get(source) ?? 1) - 1;
      if (left > 0) this.bySource.set(source, left);
      else this.bySource.delete(source);
    });
    this.sockets.add(client);
    let upstream: Duplex | null = null;
    const dialing = new AbortController();
    const timer = setTimeout(() => dialing.abort(), this.opts.connectMs ?? 10_000);
    // The client's socket counts both ways: what comes from the proxy is written to it
    const idle = this.opts.idleMs ?? 60_000;
    client.setTimeout(idle, () => client.destroy());
    client.on("close", () => {
      this.sockets.delete(client);
      dialing.abort();
      upstream?.destroy();
    });
    this.dial(dialing.signal).then(
      (up) => {
        clearTimeout(timer);
        if (client.destroyed) {
          up.destroy();
          return;
        }
        upstream = up;
        this.sockets.add(up);
        up.on("error", () => client.destroy());
        up.on("close", () => {
          this.sockets.delete(up);
          client.destroy();
        });
        client.pipe(up);
        up.pipe(client);
      },
      () => {
        clearTimeout(timer);
        client.destroy();
      },
    );
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    this.bySource.clear();
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
