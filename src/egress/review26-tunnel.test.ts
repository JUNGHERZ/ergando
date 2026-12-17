// The egress tunnel (runners on other hosts) under load and change, one test
// per guard: the limits of tunnels per runner and in all hold while many
// handshakes come at once; a runner that pings and never reads makes the core
// hold no pongs without end; a runner deleted, or given a new token, ends its
// open tunnels. Against local servers only.

import { strict as assert } from "node:assert";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { once } from "node:events";
import type { Duplex } from "node:stream";
import { EgressTunnelClient, EgressTunnelEndpoint, TUNNEL_PATH, tunnelKey, type TunnelEndpointOptions } from "./tunnel.js";
import { newWsKey, WsStream } from "./ws.js";
import { FailedTokens } from "../server/failed-tokens.js";

const TOKEN_A = randomBytes(24).toString("hex");
const TOKEN_B = randomBytes(24).toString("hex");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function core(endpoint: EgressTunnelEndpoint): Promise<{ server: HttpServer; port: number; close: () => Promise<void> }> {
  const server = createHttpServer((_req, res) => res.writeHead(404).end());
  server.on("upgrade", (req, socket, head: Buffer) => {
    if (!endpoint.handle(req, socket, head)) socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    server,
    port: (server.address() as AddressInfo).port,
    close: async () => {
      endpoint.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

async function echoServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const echo = createNetServer({ allowHalfOpen: true }, (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
    s.on("error", () => undefined);
    s.pipe(s);
  });
  await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
  return {
    port: (echo.address() as AddressInfo).port,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise<void>((r) => echo.close(() => r()));
    },
  };
}

function endpointFor(runners: TunnelEndpointOptions["runners"], port: number, more: Partial<TunnelEndpointOptions> = {}): EgressTunnelEndpoint {
  return new EgressTunnelEndpoint({ runners, target: () => ({ host: "127.0.0.1", port }), trustProxy: false, failures: new FailedTokens(), ...more });
}

/** Raw sockets, all connected first, then every handshake written in one tick */
async function burst(port: number, token: string, n: number): Promise<Socket[]> {
  const sockets = await Promise.all(
    Array.from({ length: n }, async () => {
      const s = netConnect({ host: "127.0.0.1", port });
      s.on("error", () => undefined);
      await once(s, "connect");
      return s;
    }),
  );
  const key = tunnelKey(token);
  for (const s of sockets) {
    s.write(
      `GET ${TUNNEL_PATH} HTTP/1.1\r\nHost: core\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${newWsKey()}\r\nAuthorization: Bearer ${key}\r\n\r\n`,
    );
  }
  return sockets;
}

/** The status line each socket got first, or "none" */
function answers(sockets: Socket[]): Promise<string[]> {
  return Promise.all(
    sockets.map(
      (s) =>
        new Promise<string>((resolve) => {
          s.once("data", (d: Buffer) => resolve(d.toString("latin1").split("\r\n")[0]!));
          setTimeout(() => resolve("none"), 5_000).unref();
        }),
    ),
  );
}

/** A tunnel the ordinary way: accepted, or why not */
async function dial(port: number, token: string): Promise<string> {
  const runner = new EgressTunnelClient({ url: `ws://127.0.0.1:${port}${TUNNEL_PATH}`, token });
  return runner.dial(new AbortController().signal).then(
    (t) => {
      t.destroy();
      return "angenommen";
    },
    (err: unknown) => String(err instanceof Error ? err.message : err),
  );
}

async function until(what: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error("Frist überschritten");
    await sleep(20);
  }
}

test("Die Grenzen der Tunnel je Runner und insgesamt halten auch bei vielen gleichzeitigen Handshakes; abgewiesene und fehlgeschlagene geben ihren Platz frei", async () => {
  const echo = await echoServer();
  const endpoint = endpointFor(
    () => [
      { name: "zuhause", token: TOKEN_A },
      { name: "buero", token: TOKEN_B },
    ],
    echo.port,
    { perRunner: 2, total: 3 },
  );
  const c = await core(endpoint);
  const sockets: Socket[] = [];
  try {
    sockets.push(...(await burst(c.port, TOKEN_A, 30)));
    const first = await answers(sockets);
    const switchedA = first.filter((a) => a.startsWith("HTTP/1.1 101")).length;
    assert.equal(first.filter((a) => a.startsWith("HTTP/1.1 503")).length, 30 - switchedA, JSON.stringify(first));
    assert.ok(switchedA <= 2, `${switchedA} Tunnel für einen Runner angenommen, die Grenze je Runner ist 2`);
    // The second runner meets the limit in all
    const more = await burst(c.port, TOKEN_B, 30);
    sockets.push(...more);
    const second = await answers(more);
    const switchedB = second.filter((a) => a.startsWith("HTTP/1.1 101")).length;
    const stats = endpoint.stats();
    assert.ok(switchedA + switchedB <= 3, `${switchedA + switchedB} Tunnel angenommen, die Grenze insgesamt ist 3`);
    assert.ok(stats.open <= 3 && (stats.runners["zuhause"] ?? 0) <= 2, JSON.stringify(stats));
    assert.equal(stats.open, switchedA + switchedB, `stats zählt jeden offenen Tunnel: ${JSON.stringify(stats)}`);
    // Past the limit a tunnel the ordinary way is refused too
    assert.match(await dial(c.port, TOKEN_A), /HTTP 503 \(limit\)/);
    // Once they end, their places are free again: none is held by a handshake that was refused
    for (const s of sockets) s.destroy();
    await until(() => endpoint.stats().open === 0);
    assert.equal(await dial(c.port, TOKEN_A), "angenommen");
    assert.equal(await dial(c.port, TOKEN_B), "angenommen");
  } finally {
    for (const s of sockets) s.destroy();
    await c.close();
    await echo.close();
  }
});

test("Ein Handshake, dessen Proxy nicht erreichbar ist, gibt seinen Platz wieder frei", async () => {
  // A port nobody listens on: every tunnel fails at the proxy
  const closed = createNetServer();
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
  const port = (closed.address() as AddressInfo).port;
  await new Promise<void>((r) => closed.close(() => r()));
  const endpoint = endpointFor(() => [{ name: "zuhause", token: TOKEN_A }], port, { perRunner: 2, total: 2 });
  const c = await core(endpoint);
  try {
    for (let i = 0; i < 5; i++) assert.equal(await dial(c.port, TOKEN_A), "HTTP 503 (no-proxy)", `Versuch ${i + 1}`);
    assert.deepEqual(endpoint.stats(), { open: 0, runners: {} });
  } finally {
    await c.close();
  }
});

/** A frame as a client sends it: masked */
function masked(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const head = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i++) body[i]! ^= mask[i & 3]!;
  return Buffer.concat([head, mask, body]);
}

/** The pongs in what a server sent (unmasked frames), their payloads in order */
function pongsIn(bytes: Buffer): string[] {
  const out: string[] = [];
  let at = 0;
  while (at + 2 <= bytes.length) {
    const opcode = bytes[at]! & 0x0f;
    let length = bytes[at + 1]! & 0x7f;
    let head = 2;
    if (length === 126) {
      length = bytes.readUInt16BE(at + 2);
      head = 4;
    } else if (length === 127) {
      length = bytes.readUInt32BE(at + 6);
      head = 10;
    }
    if (at + head + length > bytes.length) break;
    if (opcode === 0xa) out.push(bytes.subarray(at + head, at + head + length).toString("latin1"));
    at += head + length;
  }
  return out;
}

test("Ein Gegenüber, das pingt und nicht liest, lässt keinen unbegrenzten Puffer an Pongs entstehen; das letzte Ping bekommt sein Pong", async () => {
  let served: Socket | null = null;
  const server = createNetServer((socket) => {
    served = socket;
    socket.on("error", () => undefined);
    const ws = new WsStream(socket, "server");
    ws.on("error", () => undefined);
    ws.resume();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const client = netConnect({ host: "127.0.0.1", port: (server.address() as AddressInfo).port });
  client.on("error", () => undefined);
  await once(client, "connect");
  try {
    await until(() => served !== null);
    // From here the peer reads nothing
    client.pause();
    const ping = masked(0x9, Buffer.alloc(125, 0x61));
    const many = Buffer.concat(Array.from({ length: 8_000 }, () => ping));
    // About 40 MB of pings, written as fast as the other side takes them
    for (let i = 0; i < 40; i++) {
      if (!client.write(many)) await once(client, "drain");
    }
    client.write(masked(0x9, Buffer.from("das-letzte")));
    let held = 0;
    for (let i = 0; i < 50; i++) {
      held = Math.max(held, served!.writableLength);
      await sleep(20);
    }
    assert.ok(held < 1024 * 1024, `das Gegenüber hält ${(held / 1024 / 1024).toFixed(1)} MiB an Pongs für eine Verbindung im Speicher`);
    // Read again: the last ping is answered (RFC 6455 5.5.3: at least the most recent one)
    const got: Buffer[] = [];
    client.on("data", (d: Buffer) => got.push(d));
    client.resume();
    await until(() => pongsIn(Buffer.concat(got)).includes("das-letzte"), 10_000);
  } finally {
    client.destroy();
    server.close();
  }
});

test("Ein gelöschter Runner oder ein neues Token beendet die offenen Tunnel; ein unveränderter Runner behält seine", async () => {
  const echo = await echoServer();
  let runners = [
    { name: "zuhause", token: TOKEN_A },
    { name: "buero", token: TOKEN_B },
  ];
  const endpoint = endpointFor(() => runners, echo.port, { sweepMs: 50 });
  const c = await core(endpoint);
  const open = async (token: string): Promise<Duplex> => {
    const t = await new EgressTunnelClient({ url: `ws://127.0.0.1:${c.port}${TUNNEL_PATH}`, token }).dial(new AbortController().signal);
    t.on("error", () => undefined);
    return t;
  };
  const roundTrip = async (t: Duplex, text: string): Promise<string> =>
    Promise.race([
      new Promise<string>((resolve) => {
        t.once("data", (d: Buffer) => resolve(d.toString()));
        t.write(text);
      }),
      once(t, "close").then(() => "geschlossen"),
      sleep(1_000).then(() => "still"),
    ]);
  try {
    const a = await open(TOKEN_A);
    const b = await open(TOKEN_B);
    assert.equal(await roundTrip(a, "vorher"), "vorher");
    assert.equal(await roundTrip(b, "vorher"), "vorher");
    // zuhause is deleted (runners.delete): its open tunnel ends, buero's stays
    runners = [{ name: "buero", token: TOKEN_B }];
    await until(() => a.destroyed || (endpoint.stats().runners["zuhause"] ?? 0) === 0, 3_000).catch(() => undefined);
    await sleep(200);
    assert.notEqual(await roundTrip(a, "danach"), "danach", "der Tunnel eines gelöschten Runners trägt weiter Bytes zum Egress-Proxy");
    assert.equal(await roundTrip(b, "danach"), "danach", "der Tunnel eines unveränderten Runners bleibt");
    // buero gets a new token: its tunnel with the old key ends, a new one with the new key opens
    const NEW = randomBytes(24).toString("hex");
    runners = [{ name: "buero", token: NEW }];
    await sleep(300);
    assert.notEqual(await roundTrip(b, "neu"), "neu", "der Tunnel mit dem alten Schlüssel trägt weiter Bytes");
    const fresh = await open(NEW);
    assert.equal(await roundTrip(fresh, "frisch"), "frisch");
    fresh.destroy();
    assert.deepEqual(Object.keys(endpoint.stats().runners).filter((r) => r === "zuhause"), []);
  } finally {
    await c.close();
    await echo.close();
  }
});
