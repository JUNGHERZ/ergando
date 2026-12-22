// The egress tunnel: a runner on another node reaches the core's
// egress proxy through one WebSocket per connection on the core's domain.
// Checked here in one process: the framing (also against Node's own WebSocket
// client), the key (derived from the runner's token, never the token itself),
// refusals without a key, with a wrong one and past the limits, in each case
// without the proxy ever being reached; the probe and what the runner's health
// makes of it; bytes both ways with a half-close; and, with the real egress
// proxy behind the tunnel, that a value goes in upstream while nothing that
// comes back to the runner ever carries it. The core's server takes the tunnel
// on its own port beside /api, and answers any other upgrade with 404.

import { strict as assert } from "node:assert";
import test, { after, before } from "node:test";
import { randomBytes } from "node:crypto";
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type Server as HttpServer } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { once } from "node:events";
import { MemoryCa } from "./ca.js";
import { newPlaceholder } from "./names.js";
import { EgressProxy, type EgressEntry, type EgressRules, type ResolvedAddress } from "./proxy.js";
import { EgressRelay } from "./relay.js";
import { EgressTunnelClient, EgressTunnelEndpoint, TUNNEL_PATH, clientAddress, isTunnelUrl, tunnelKey } from "./tunnel.js";
import { WsStream, acceptOf, newWsKey } from "./ws.js";
import { FailedTokens } from "../server/failed-tokens.js";
import { DockerEngine } from "../sandbox/engine.js";
import { SandboxRefusal, type EgressHealth } from "../sandbox/types.js";
import { say } from "../i18n/said.js";
import { TOKEN, withServer } from "../testing/server.js";
import type { EgressService } from "./service.js";

const RUNNER_TOKEN = randomBytes(24).toString("hex");
const SECRET = `sk_live_${randomBytes(16).toString("hex")}`;
const HOST = "api.tunnel.test";
const PLAIN = "plain.tunnel.test";
const ENTRY: EgressEntry = { ref: "zuhause/schluessel", secret_name: "API_KEY", placeholder: newPlaceholder(), allowed_hosts: [HOST, PLAIN], injection_location: { header: true, body: false } };

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean, ms = 2_000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await sleep(10);
  }
  return fn();
}

let egressCa: MemoryCa;
let upstreamCa: MemoryCa;
let upstream: HttpsServer;
let plain: HttpServer;
let upstreamPort = 0;
let plainPort = 0;
/** What the upstream servers were sent */
const seen: Array<{ host: string; authorization: string }> = [];

let started: Promise<void> | undefined;
before(() => (started = start()));

async function start(): Promise<void> {
  egressCa = await MemoryCa.create("Tunnel Egress CA");
  upstreamCa = await MemoryCa.create("Tunnel Upstream CA");
  const leaf = await upstreamCa.leaf(HOST);
  const answer = (req: IncomingMessage, res: import("node:http").ServerResponse): void => {
    seen.push({ host: String(req.headers.host), authorization: String(req.headers.authorization ?? "") });
    res.writeHead(200, { "content-type": "application/json" });
    // The server echoes what came, and says the value it knows anyway
    res.end(JSON.stringify({ authorization: req.headers.authorization ?? null, known: SECRET }));
  };
  upstream = createHttpsServer({ cert: leaf.cert, key: leaf.key }, answer);
  plain = createHttpServer(answer);
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => plain.listen(0, "127.0.0.1", r));
  upstreamPort = (upstream.address() as AddressInfo).port;
  plainPort = (plain.address() as AddressInfo).port;
}

after(async () => {
  // With none of the tests chosen (--test-name-pattern) Node does not wait for before()
  await started;
  upstream.closeAllConnections();
  plain.closeAllConnections();
  await new Promise<void>((r) => upstream.close(() => r()));
  await new Promise<void>((r) => plain.close(() => r()));
});

async function resolve(host: string): Promise<ResolvedAddress[]> {
  if (host === HOST) return [{ address: "127.0.0.1", family: 4, trusted: true, port: upstreamPort }];
  if (host === PLAIN) return [{ address: "127.0.0.1", family: 4, trusted: true, port: plainPort }];
  throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
}

/** A TCP server in front of a target that counts the connections it got: the proxy, as the tunnel reaches it */
async function counted(target: () => { host: string; port: number }): Promise<{ server: NetServer; port: number; count: () => number }> {
  let n = 0;
  const server = createNetServer({ allowHalfOpen: true }, (s) => {
    n++;
    s.on("error", () => undefined);
    const t = target();
    const up = netConnect({ host: t.host, port: t.port, allowHalfOpen: true });
    up.on("error", () => s.destroy());
    s.pipe(up);
    up.pipe(s);
    s.on("close", () => up.destroy());
    up.on("close", () => s.destroy());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: (server.address() as AddressInfo).port, count: () => n };
}

/** The core's side in a plain HTTP server, as app.ts mounts it */
async function core(endpoint: EgressTunnelEndpoint): Promise<{ server: HttpServer; port: number }> {
  const server = createHttpServer((_req, res) => res.writeHead(404).end());
  server.on("upgrade", (req, socket, head: Buffer) => {
    if (!endpoint.handle(req, socket, head)) socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: (server.address() as AddressInfo).port };
}

/** A raw handshake: the status the core answers, and the socket when it upgraded */
function handshake(port: number, headers: Record<string, string>, path = TUNNEL_PATH): Promise<{ status: number; socket: Socket; head: Buffer; reason: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": newWsKey(), ...headers }, agent: false });
    req.on("upgrade", (res, socket: Socket, head: Buffer) => resolve({ status: res.statusCode ?? 0, socket, head, reason: "" }));
    req.on("response", (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, socket: res.socket, head: Buffer.alloc(0), reason: String(res.headers["x-ergando-reason"] ?? "") });
    });
    req.on("error", reject);
    req.end();
  });
}

test("Tunnel: der Schlüssel kommt aus dem Token des Runners, ist aber nie das Token; Adressen eines Tunnels", () => {
  const key = tunnelKey(RUNNER_TOKEN);
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.notEqual(key, RUNNER_TOKEN);
  assert.ok(!key.includes(RUNNER_TOKEN) && !RUNNER_TOKEN.includes(key));
  assert.equal(tunnelKey(RUNNER_TOKEN), key, "immer derselbe für dasselbe Token");
  assert.notEqual(tunnelKey(`${RUNNER_TOKEN}x`), key);
  assert.equal(isTunnelUrl("wss://ergando.example.com/egress/tunnel"), true);
  assert.equal(isTunnelUrl("ws://core:8787/egress/tunnel"), true);
  assert.equal(isTunnelUrl("core:8790"), false);
  assert.equal(isTunnelUrl("https://ergando.example.com/egress/tunnel"), false);
  assert.equal(isTunnelUrl("wss://user:pw@ergando.example.com/egress/tunnel"), false, "keine Zugangsdaten in der Adresse");
  assert.throws(() => new EgressTunnelClient({ url: "core:8790", token: RUNNER_TOKEN }));
});

test("Tunnel: die Adresse des Clients hinter vertrauten Proxys wie Fastifys request.ip", () => {
  assert.equal(clientAddress("::ffff:10.0.0.5", "198.51.100.7", false), "10.0.0.5", "ohne Vertrauen der Socket");
  assert.equal(clientAddress("10.0.0.5", "198.51.100.7", 1), "198.51.100.7");
  assert.equal(clientAddress("10.0.0.5", "203.0.113.9, 198.51.100.7", 1), "198.51.100.7", "nur ein Sprung");
  assert.equal(clientAddress("10.0.0.5", "203.0.113.9, 198.51.100.7", 2), "203.0.113.9");
  assert.equal(clientAddress("10.0.0.5", undefined, 1), "10.0.0.5");
  assert.equal(clientAddress("10.0.0.5", "198.51.100.7", ["10.0.0.0/8"]), "198.51.100.7");
  assert.equal(clientAddress("192.0.2.1", "198.51.100.7", ["10.0.0.0/8"]), "192.0.2.1", "ein fremder Socket ist der Client");
  assert.equal(clientAddress("127.0.0.1", "198.51.100.7", ["loopback"]), "198.51.100.7");
  assert.equal(clientAddress("172.18.0.2", "198.51.100.7", ["uniquelocal"]), "198.51.100.7");
});

test("WebSocket: Node's eigener Client spricht mit dem Server des Tunnels, Binäres hin und zurück", async () => {
  const server = createHttpServer();
  server.on("upgrade", (req, socket: Socket, head: Buffer) => {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptOf(String(req.headers["sec-websocket-key"]))}\r\n\r\n`);
    const ws = new WsStream(socket, "server", head);
    ws.on("error", () => undefined);
    ws.on("data", (d: Buffer) => ws.write(Buffer.from(d.toString("latin1").toUpperCase(), "latin1")));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = (server.address() as AddressInfo).port;
    const client = new WebSocket(`ws://127.0.0.1:${port}/echo`);
    client.binaryType = "arraybuffer";
    await new Promise<void>((resolve, reject) => {
      client.onopen = () => resolve();
      client.onerror = () => reject(new Error("no open"));
    });
    const big = Buffer.alloc(200_000, "a");
    const got: Buffer[] = [];
    client.onmessage = (m) => got.push(Buffer.from(m.data as ArrayBuffer));
    client.send(Buffer.from("hallo"));
    client.send(big);
    assert.ok(await until(() => got.reduce((n, b) => n + b.length, 0) >= 5 + big.length, 5_000));
    assert.equal(Buffer.concat(got).subarray(0, 5).toString(), "HALLO");
    assert.equal(Buffer.concat(got).subarray(5).toString(), "A".repeat(big.length));
    client.close();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("WebSocket: ein Server nimmt keinen unmaskierten Frame und keinen zu großen; ein Ping bekommt sein Pong", async () => {
  const server = createHttpServer();
  const streams: WsStream[] = [];
  server.on("upgrade", (req, socket: Socket, head: Buffer) => {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptOf(String(req.headers["sec-websocket-key"]))}\r\n\r\n`);
    const ws = new WsStream(socket, "server", head);
    ws.on("error", () => undefined);
    ws.resume();
    streams.push(ws);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const raw = async (frame: Buffer): Promise<Buffer> => {
    const h = await handshake(port, {}, "/x");
    assert.equal(h.status, 101);
    const chunks: Buffer[] = [];
    h.socket.on("data", (d: Buffer) => chunks.push(d));
    h.socket.on("error", () => undefined);
    h.socket.write(frame);
    await Promise.race([once(h.socket, "close"), sleep(1_000)]);
    h.socket.destroy();
    return Buffer.concat(chunks);
  };
  try {
    // Unmasked from a client: closed with 1002
    const unmasked = await raw(Buffer.from([0x82, 0x02, 0x61, 0x62]));
    assert.equal(unmasked[0], 0x88);
    assert.equal(unmasked.readUInt16BE(2), 1002);
    // A length beyond 1 MiB: closed with 1009 before anything is read
    const big = Buffer.alloc(14);
    big[0] = 0x82;
    big[1] = 0x80 | 127;
    big.writeUInt32BE(0, 2);
    big.writeUInt32BE(2 * 1024 * 1024, 6);
    const tooBig = await raw(big);
    assert.equal(tooBig[0], 0x88);
    assert.equal(tooBig.readUInt16BE(2), 1009);
    // A masked ping: a pong with the same payload
    const ping = Buffer.from([0x89, 0x84, 1, 2, 3, 4, 0x70 ^ 1, 0x69 ^ 2, 0x6e ^ 3, 0x67 ^ 4]);
    const pong = await raw(ping);
    assert.equal(pong[0], 0x8a);
    assert.equal(pong.subarray(2, 6).toString(), "ping");
  } finally {
    for (const ws of streams) ws.destroy();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Tunnel: ohne Schlüssel, mit falschem und über den Grenzen abgewiesen, ohne dass der Proxy je etwas sieht", async () => {
  const echo = createNetServer((s) => s.pipe(s));
  await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
  const target = await counted(() => ({ host: "127.0.0.1", port: (echo.address() as AddressInfo).port }));
  const failures = new FailedTokens();
  const endpoint = new EgressTunnelEndpoint({ runners: () => [{ name: "zuhause", token: RUNNER_TOKEN }], target: () => ({ host: "127.0.0.1", port: target.port }), trustProxy: false, failures, perRunner: 1 });
  const c = await core(endpoint);
  try {
    assert.equal((await handshake(c.port, {})).status, 401, "ohne Schlüssel");
    assert.equal((await handshake(c.port, { Authorization: `Bearer ${tunnelKey("ein anderes Token des Runners, falsch")}` })).status, 401, "falscher Schlüssel");
    // The runner's token itself is no key: whoever has a key cannot use the runner's API, and the other way round
    assert.equal((await handshake(c.port, { Authorization: `Bearer ${RUNNER_TOKEN}` })).status, 401, "das Token selbst ist kein Schlüssel");
    assert.equal((await handshake(c.port, { Authorization: `Bearer ${tunnelKey(RUNNER_TOKEN)}` }, "/egress/anders")).status, 404, "nur der Pfad des Tunnels");
    // Not a WebSocket: 400
    const plainGet = await new Promise<number>((resolve) => {
      const req = httpRequest({ host: "127.0.0.1", port: c.port, path: TUNNEL_PATH, headers: { Connection: "Upgrade", Upgrade: "h2c", Authorization: `Bearer ${tunnelKey(RUNNER_TOKEN)}` }, agent: false });
      req.on("upgrade", (res, socket: Socket) => {
        socket.destroy();
        resolve(res.statusCode ?? 0);
      });
      req.on("response", (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.end();
    });
    assert.equal(plainGet, 400);
    assert.equal(target.count(), 0, "der Proxy wurde nie erreicht");
    // With the right key: one tunnel for this runner, the second is past its limit
    const runner = new EgressTunnelClient({ url: `ws://127.0.0.1:${c.port}${TUNNEL_PATH}`, token: RUNNER_TOKEN });
    const first = await runner.dial(new AbortController().signal);
    first.on("error", () => undefined);
    first.write("eins");
    const [back] = (await once(first, "data")) as [Buffer];
    assert.equal(back.toString(), "eins");
    assert.equal(endpoint.stats().runners.zuhause, 1);
    await assert.rejects(runner.dial(new AbortController().signal), /HTTP 503 \(limit\)/);
    first.destroy();
    assert.ok(await until(() => endpoint.stats().open === 0), "ein geschlossener Tunnel gibt seinen Platz frei");
    const again = await runner.dial(new AbortController().signal);
    again.destroy();
    // Twenty wrong keys from one address: 429, also for the right one, until the window passed
    for (let i = 0; i < 20; i++) await handshake(c.port, { Authorization: `Bearer falsch-${i}` });
    const blocked = await handshake(c.port, { Authorization: `Bearer ${tunnelKey(RUNNER_TOKEN)}` });
    assert.equal(blocked.status, 429);
    const probe = await runner.probe();
    assert.equal(probe.state, "off");
    assert.match(say("de", probe.reason!), /nimmt den Tunnel dieses Runners .* nicht an/);
  } finally {
    endpoint.close();
    c.server.closeAllConnections();
    await new Promise<void>((r) => c.server.close(() => r()));
    await new Promise<void>((r) => target.server.close(() => r()));
    await new Promise<void>((r) => echo.close(() => r()));
  }
});

test("Tunnel: die Probe sagt, ob der Weg bis zum Proxy des Cores durchgeht, und die Gesundheit des Runners folgt ihr", async () => {
  const proxyLike = createNetServer((s) => s.destroy());
  await new Promise<void>((r) => proxyLike.listen(0, "127.0.0.1", r));
  let target: { host: string; port: number } | null = { host: "127.0.0.1", port: (proxyLike.address() as AddressInfo).port };
  const endpoint = new EgressTunnelEndpoint({ runners: () => [{ name: "zuhause", token: RUNNER_TOKEN }], target: () => target, trustProxy: false, failures: new FailedTokens() });
  const c = await core(endpoint);
  const url = `ws://127.0.0.1:${c.port}${TUNNEL_PATH}`;
  const lines: string[] = [];
  const runner = new EgressTunnelClient({ url, token: RUNNER_TOKEN, log: (l) => lines.push(l) });
  try {
    assert.equal(runner.state().state, "off", "vor der ersten Probe: aus, wird geprüft");
    assert.match(say("en", runner.state().reason!), /being checked/);
    assert.deepEqual(await runner.probe(), { state: "enforced" });
    assert.ok(lines.some((l) => /Tunnel zu ws:\/\/127\.0\.0\.1:\d+\/egress\/tunnel: offen/.test(l)), lines.join("\n"));
    assert.equal(endpoint.stats().open, 0, "eine Probe hält keinen Tunnel offen");
    // The core without an egress proxy
    target = null;
    const none = await runner.probe();
    assert.equal(none.state, "off");
    assert.equal(say("en", none.reason!), "the core's egress proxy is not available");
    // A proxy that does not listen
    target = { host: "127.0.0.1", port: 9 };
    assert.equal((await runner.probe()).state, "off");
    // Nobody at the address
    const away = new EgressTunnelClient({ url: "ws://127.0.0.1:9/egress/tunnel", token: RUNNER_TOKEN });
    const unreachable = await away.probe();
    assert.equal(unreachable.state, "off");
    assert.match(say("de", unreachable.reason!), /kommt nicht durch \(ECONNREFUSED\)/);
    // A runner's engine with this tunnel: no allowlist while it does not get through, said in health
    target = { host: "127.0.0.1", port: (proxyLike.address() as AddressInfo).port };
    let state: EgressHealth = { state: "off", reason: runner.state().reason! };
    const engine = new DockerEngine({
      host: "unix:///nonexistent/docker.sock",
      instance: `tunneltest-${randomBytes(3).toString("hex")}`,
      log: () => {},
      allowEgress: true,
      egress: { via: "relay", upstream: url, tunnel: { where: url, dial: (s) => runner.dial(s), state: () => state, start: () => {}, stop: () => {} } },
    });
    try {
      assert.equal(engine.egressHealth().state, "off");
      const spec = { id: "agent-heim", agent: "heim", scope: "agent" as const, cpus: 1, memory_bytes: 256 * 1024 ** 2, pids: 128, network: "allowlist" as const, idle_stop_ms: 60_000 };
      await assert.rejects(engine.ensure(spec), (err: unknown) => err instanceof SandboxRefusal && /kein Netz allowlist/.test(err.message));
      state = await runner.probe();
      assert.deepEqual(engine.egressHealth(), { state: "enforced" });
    } finally {
      await engine.close();
    }
  } finally {
    endpoint.close();
    c.server.closeAllConnections();
    await new Promise<void>((r) => c.server.close(() => r()));
    await new Promise<void>((r) => proxyLike.close(() => r()));
  }
});

test("Tunnel: viele Bytes in beide Richtungen, das Ende einer Richtung kommt an und die Antwort danach auch", async () => {
  // A server that reads to the end, then says how much came and ends: needs TCP's half-close through relay and tunnel
  const counter = createNetServer({ allowHalfOpen: true }, (s) => {
    let n = 0;
    s.on("data", (d: Buffer) => (n += d.length));
    s.on("end", () => s.end(`${n} Bytes\n${"z".repeat(3 * 1024 * 1024)}`));
    s.on("error", () => undefined);
  });
  await new Promise<void>((r) => counter.listen(0, "127.0.0.1", r));
  const endpoint = new EgressTunnelEndpoint({ runners: () => [{ name: "zuhause", token: RUNNER_TOKEN }], target: () => ({ host: "127.0.0.1", port: (counter.address() as AddressInfo).port }), trustProxy: false, failures: new FailedTokens() });
  const c = await core(endpoint);
  const runner = new EgressTunnelClient({ url: `ws://127.0.0.1:${c.port}${TUNNEL_PATH}`, token: RUNNER_TOKEN });
  const relay = new EgressRelay({ host: "127.0.0.1", port: 0, upstream: runner.where, dial: (s) => runner.dial(s) });
  await relay.start();
  try {
    const relayPort = ((relay as unknown as { server: NetServer }).server.address() as AddressInfo).port;
    const sandbox = netConnect({ host: "127.0.0.1", port: relayPort, allowHalfOpen: true });
    await once(sandbox, "connect");
    const chunks: Buffer[] = [];
    sandbox.on("data", (d: Buffer) => chunks.push(d));
    const sent = Buffer.alloc(5 * 1024 * 1024 + 17, 1);
    sandbox.end(sent);
    await once(sandbox, "end");
    const got = Buffer.concat(chunks);
    const nl = got.indexOf(10);
    assert.equal(got.subarray(0, nl).toString(), `${sent.length} Bytes`);
    assert.equal(got.length - nl - 1, 3 * 1024 * 1024, "die ganze Antwort nach dem Ende der Anfrage");
    sandbox.destroy();
    assert.ok(await until(() => endpoint.stats().open === 0, 7_000), "danach ist der Tunnel zu");
  } finally {
    await relay.close();
    endpoint.close();
    c.server.closeAllConnections();
    await new Promise<void>((r) => c.server.close(() => r()));
    await new Promise<void>((r) => counter.close(() => r()));
  }
});

test("Tunnel mit dem Egress-Proxy dahinter: das Token des Laufs gilt weiter, der Wert geht hinaus, zum Runner kommt er nie", async () => {
  const rules: EgressRules = { allowHosts: [HOST, PLAIN], entries: [ENTRY] };
  const proxy = new EgressProxy({
    ca: egressCa,
    values: async (refs) => ({ values: new Map(refs.filter((r) => r === ENTRY.ref).map((r) => [r, SECRET])), failed: [] }),
    log: () => {},
    resolve,
    upstreamCa: [upstreamCa.cert],
    limits: { dnsMs: 300 },
  });
  const at = await proxy.listen(0, "127.0.0.1");
  const lease = proxy.open({ runId: "0192f000-0000-7000-8000-0000000000aa", rules: async () => rules, record: () => {} });
  const target = await counted(() => ({ host: "127.0.0.1", port: at.port }));
  const endpoint = new EgressTunnelEndpoint({ runners: () => [{ name: "zuhause", token: RUNNER_TOKEN }], target: () => ({ host: "127.0.0.1", port: target.port }), trustProxy: false, failures: new FailedTokens() });
  const c = await core(endpoint);
  const runner = new EgressTunnelClient({ url: `ws://127.0.0.1:${c.port}${TUNNEL_PATH}`, token: RUNNER_TOKEN });
  /** Every byte that came from the core to the runner */
  const toRunner: Buffer[] = [];
  const relay = new EgressRelay({
    host: "127.0.0.1",
    port: 0,
    upstream: runner.where,
    dial: async (s) => {
      const up = await runner.dial(s);
      up.on("data", (d: Buffer) => toRunner.push(Buffer.from(d)));
      return up;
    },
  });
  await relay.start();
  const relayPort = ((relay as unknown as { server: NetServer }).server.address() as AddressInfo).port;
  const auth = `Basic ${Buffer.from(`run-${lease.runId}:${lease.token}`).toString("base64")}`;
  try {
    // https: CONNECT through relay and tunnel, TLS with the egress CA, the placeholder goes in as the value
    const tls = await new Promise<TLSSocket>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: relayPort, method: "CONNECT", path: `${HOST}:443`, headers: { "proxy-authorization": auth }, agent: false });
      req.once("connect", (res, socket: Socket, head: Buffer) => {
        if (res.statusCode !== 200) return reject(new Error(`CONNECT ${res.statusCode}`));
        if (head.length > 0) socket.unshift(head);
        const t = tlsConnect({ socket, servername: HOST, ca: [egressCa.cert], ALPNProtocols: ["http/1.1"] });
        t.once("secureConnect", () => resolve(t));
        t.once("error", reject);
      });
      req.once("error", reject);
      req.end();
    });
    const body = await new Promise<string>((resolve, reject) => {
      const req = httpRequest({ createConnection: () => tls, method: "GET", path: "/echo", headers: { host: HOST, authorization: `Bearer ${ENTRY.placeholder}` } });
      req.once("response", (res) => {
        let text = "";
        res.on("data", (d: Buffer) => (text += d.toString()));
        res.on("end", () => resolve(text));
      });
      req.once("error", reject);
      req.end();
    });
    tls.destroy();
    assert.equal(seen.at(-1)?.authorization, `Bearer ${SECRET}`, "upstream bekam den Wert");
    const echo = JSON.parse(body) as { authorization: string; known: string };
    assert.equal(echo.authorization, `Bearer ${ENTRY.placeholder}`, "die Sandbox sieht den Platzhalter");
    assert.equal(echo.known, ENTRY.placeholder, "auch was der Server von sich aus kennt");
    // http://: nothing goes in, and a value in the answer comes back as the placeholder, readable on the runner's side
    const plainBody = await new Promise<string>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: relayPort, method: "GET", path: `http://${PLAIN}/knows`, headers: { host: PLAIN, "proxy-authorization": auth }, agent: false });
      req.once("response", (res) => {
        let text = "";
        res.on("data", (d: Buffer) => (text += d.toString()));
        res.on("end", () => resolve(text));
      });
      req.once("error", reject);
      req.end();
    });
    assert.match(plainBody, new RegExp(ENTRY.placeholder));
    const runnerSaw = Buffer.concat(toRunner).toString("latin1");
    assert.ok(runnerSaw.includes(ENTRY.placeholder), "der Runner sah die Antwort im Klartext, mit dem Platzhalter");
    assert.ok(!runnerSaw.includes(SECRET), "nie den Wert");
    // Without the run's token the proxy behind the tunnel says 407, as without a tunnel
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: relayPort, method: "CONNECT", path: `${HOST}:443`, agent: false });
      req.once("connect", (res, socket: Socket) => {
        socket.destroy();
        resolve(res.statusCode ?? 0);
      });
      req.once("response", (res) => resolve(res.statusCode ?? 0));
      req.once("error", reject);
      req.end();
    });
    assert.equal(status, 407);
    assert.ok(target.count() >= 3, "jede Verbindung der Sandbox ein Tunnel zum Proxy");
  } finally {
    await relay.close();
    endpoint.close();
    c.server.closeAllConnections();
    await new Promise<void>((r) => c.server.close(() => r()));
    await new Promise<void>((r) => target.server.close(() => r()));
    await lease.close();
    await proxy.close();
  }
});

test("Der Server des Cores nimmt den Tunnel auf seinem Port an, mit dem Schlüssel des Runners; jedes andere Upgrade bekommt 404", () =>
  withServer(
    async (rt, app) => {
      await app.listen({ port: 0, host: "127.0.0.1" });
      const port = (app.server.address() as AddressInfo).port;
      assert.equal((await handshake(port, { Authorization: `Bearer ${TOKEN}` }, "/api/agents")).status, 404, "kein Upgrade außer dem Tunnel");
      assert.equal((await handshake(port, { Authorization: `Bearer ${TOKEN}` })).status, 401, "das Start-Token öffnet keinen Tunnel");
      const key = { Authorization: `Bearer ${tunnelKey(RUNNER_TOKEN)}` };
      const noProxy = await handshake(port, key);
      assert.equal(noProxy.status, 503);
      assert.equal(noProxy.reason, "no-proxy", "ohne Egress-Proxy");
      // With the core's egress listener: the probe gets through
      const listener = createNetServer((s) => s.destroy());
      await new Promise<void>((r) => listener.listen(0, "127.0.0.1", r));
      try {
        rt.egress = { listening: { host: "127.0.0.1", port: (listener.address() as AddressInfo).port } } as unknown as EgressService;
        const runner = new EgressTunnelClient({ url: `ws://127.0.0.1:${port}${TUNNEL_PATH}`, token: RUNNER_TOKEN });
        assert.deepEqual(await runner.probe(), { state: "enforced" });
        // The API goes on as before
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/agents`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 200);
      } finally {
        rt.egress = undefined;
        await new Promise<void>((r) => listener.close(() => r()));
      }
    },
    { ERGANDO_MODE: "split", RUNNER_URL: "http://127.0.0.1:9", RUNNER_TOKEN },
  ));
