// The egress proxy against hostile or odd traffic, one test per guard, each
// failing exactly where a proxy without that guard gives way. Against
// local servers only, as proxy.test.ts: an HTTPS server with certificates of
// its own test CA, a plain HTTP server, raw servers that answer odd status
// lines, and a raw recorder that shows which bytes of a tunnel reached the
// upstream side. A resolver maps the test hosts to 127.0.0.1 (trusted); its
// "slow" names take longer than the proxy waits.

import { strict as assert } from "node:assert";
import test, { after, before } from "node:test";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer as createHttpServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import { connect as tlsConnect, createSecureContext, createServer as createTlsServer, type SecureContext, type TLSSocket, type Server as TlsServer } from "node:tls";
import type { Transform } from "node:stream";
import { Worker } from "node:worker_threads";
import { createDeflate, createDeflateRaw } from "node:zlib";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryCa } from "./ca.js";
import { newPlaceholder } from "./names.js";
import { EgressProxy, type EgressEntry, type EgressLease, type EgressLimits, type EgressRules, type ResolvedAddress } from "./proxy.js";
import { EgressRelay } from "./relay.js";
import { TOKEN_MARK, TokenScrubber, scrubToken } from "./scrub.js";
import { swapBuffer } from "./swap.js";
import { EgressService } from "./service.js";
import type { SandboxEgressData } from "../core/run-log.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { withServer } from "../testing/server.js";
import { FakeSandboxes, type FakeBox } from "../testing/sandbox.js";
import { Runner, type Rights } from "../engine/runner.js";
import { jobFromAgent } from "../engine/jobs.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerNotifyTools } from "../tools/notify.js";
import { registerSandboxTools } from "../tools/sandbox.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { DEMO } from "../scripts/seed-demo-mailbox.js";
import { ArtifactStore } from "../core/artifacts.js";
import type { ModelTurn } from "../model/types.js";
import type { ExecOptions } from "../sandbox/types.js";

const SECRET_A = `sk_test_${randomBytes(16).toString("hex")}`;
const SECRET_B = `body_${randomBytes(16).toString("hex")}`;

/** Opened by the proxy: entries A and B cover it */
const HOST = "api.egress.test";
/** The plain http server */
const PLAIN = "plain.egress.test";
/** Raw servers with odd status lines: over plain http, and over TLS (opened: B covers *.egress.test) */
const ODD_PLAIN = "odd.plain.test";
const ODD_TLS = "odd.egress.test";
/** A tunnel to the raw recorder (no entry covers *.plain.test) */
const TUNNEL = "cdn.plain.test";
/** A tunnel to the HTTPS server */
const TUNNEL_TLS = "tls.plain.test";
const RUN_A = "0192f000-0000-7000-8000-00000000a001";
const RUN_B = "0192f000-0000-7000-8000-00000000b001";
/** How long a "slow" name takes: longer than the proxy waits (dnsMs 600 in these tests) */
const SLOW_MS = 1_500;

/** Header only, for api.egress.test alone */
const A: EgressEntry = { ref: "kunde/a", secret_name: "A_KEY", placeholder: newPlaceholder(), allowed_hosts: [HOST], injection_location: { header: true, body: false } };
/** Header and body, for every host of egress.test */
const B: EgressEntry = { ref: "kunde/b", secret_name: "B_KEY", placeholder: newPlaceholder(), allowed_hosts: ["*.egress.test"], injection_location: { header: true, body: true } };
const VALUES = new Map([
  [A.ref, SECRET_A],
  [B.ref, SECRET_B],
]);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(ok: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await sleep(10);
  return ok();
}

interface Seen {
  url: string;
  headers: IncomingHttpHeaders;
  hosts: string[];
  body: Buffer;
}

let egressCa: MemoryCa;
let upstreamCa: MemoryCa;
let https: HttpsServer;
let plain: HttpServer;
let oddPlain: NetServer;
let oddTls: TlsServer;
let recorder: NetServer;
const ports = { https: 0, plain: 0, oddPlain: 0, oddTls: 0, recorder: 0 };
const seen: Seen[] = [];
/** What the recorder got: per connection, its bytes */
const recorded: Array<{ data: Buffer; socket: Socket }> = [];
/** Requests in flight at the HTTPS server's /count, in all and per X-Sock */
const inflight = { now: 0, max: 0, bySock: new Map<string, { now: number; max: number }>() };
/** Compressed zeros: 64 MB once inflated, raw deflate and with the zlib wrapper */
const deflated: { raw: Buffer; zlib: Buffer } = { raw: Buffer.alloc(0), zlib: Buffer.alloc(0) };
/** Every name the resolver was asked for, and when */
const lookups: Array<{ host: string; at: number }> = [];

const STATUS_LINES: Record<string, string> = {
  "/s099": "HTTP/1.1 099 Odd",
  "/s000": "HTTP/1.1 000 Zero",
  "/r01": "HTTP/1.1 200 A\x01B",
  "/r7f": "HTTP/1.1 200 A\x7fB",
};

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = (req.url ?? "/").split("?")[0];
  if (path === "/count") {
    const key = String(req.headers["x-sock"] ?? "");
    const s = inflight.bySock.get(key) ?? { now: 0, max: 0 };
    inflight.bySock.set(key, s);
    s.now++;
    s.max = Math.max(s.max, s.now);
    inflight.now++;
    inflight.max = Math.max(inflight.max, inflight.now);
    await sleep(25);
    s.now--;
    inflight.now--;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
    return;
  }
  if (path === "/deflate-raw" || path === "/deflate-zlib") {
    res.writeHead(200, { "content-type": "application/octet-stream", "content-encoding": "deflate" });
    res.end(path === "/deflate-raw" ? deflated.raw : deflated.zlib);
    return;
  }
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = Buffer.concat(chunks);
  const hosts: string[] = [];
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) if (req.rawHeaders[i]!.toLowerCase() === "host") hosts.push(req.rawHeaders[i + 1]!);
  seen.push({ url: req.url ?? "", headers: req.headers, hosts, body });
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ url: req.url, body: body.toString("latin1") }));
}

/** A raw server's answer: the status line its path names */
function oddAnswer(sock: Socket): void {
  let got = "";
  let answered = false;
  sock.on("error", () => undefined);
  sock.on("data", (d: Buffer) => {
    got += d.toString("latin1");
    if (answered || !got.includes("\r\n\r\n")) return;
    answered = true;
    const path = got.split(" ")[1] ?? "/";
    sock.end(`${STATUS_LINES[path] ?? "HTTP/1.1 200 OK"}\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok`);
  });
}

async function compressedZeros(make: () => Transform, mb: number): Promise<Buffer> {
  const z = make();
  const out: Buffer[] = [];
  z.on("data", (d: Buffer) => out.push(d));
  const ended = once(z, "end");
  const zero = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < mb; i++) if (!z.write(zero)) await once(z, "drain");
  z.end();
  await ended;
  return Buffer.concat(out);
}

let started: Promise<void> | undefined;
before(() => (started = start()));

async function start(): Promise<void> {
  egressCa = await MemoryCa.create("Egress Test CA");
  upstreamCa = await MemoryCa.create("Upstream Test CA");
  const contexts = new Map<string, SecureContext>();
  for (const name of [HOST, TUNNEL_TLS]) {
    const leaf = await upstreamCa.leaf(name);
    contexts.set(name, createSecureContext({ cert: leaf.cert, key: leaf.key }));
  }
  const first = await upstreamCa.leaf(HOST);
  https = createHttpsServer({ cert: first.cert, key: first.key, SNICallback: (name, cb) => cb(null, contexts.get(name)) }, (req, res) => void handle(req, res));
  plain = createHttpServer((req, res) => void handle(req, res));
  oddPlain = createNetServer(oddAnswer);
  const odd = await upstreamCa.leaf(ODD_TLS);
  oddTls = createTlsServer({ cert: odd.cert, key: odd.key }, (s) => oddAnswer(s as unknown as Socket));
  recorder = createNetServer((s) => {
    const r = { data: Buffer.alloc(0), socket: s };
    recorded.push(r);
    s.on("error", () => undefined);
    s.on("data", (d: Buffer) => (r.data = Buffer.concat([r.data, d])));
  });
  const listen = async (srv: NetServer): Promise<number> => {
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    return (srv.address() as AddressInfo).port;
  };
  ports.https = await listen(https);
  ports.plain = await listen(plain);
  ports.oddPlain = await listen(oddPlain);
  ports.oddTls = await listen(oddTls);
  ports.recorder = await listen(recorder);
  deflated.raw = await compressedZeros(() => createDeflateRaw({ level: 9 }), 64);
  deflated.zlib = await compressedZeros(() => createDeflate({ level: 9 }), 64);
}

after(async () => {
  // With none of the tests chosen (--test-name-pattern) Node does not wait for before()
  await started;
  https.closeAllConnections();
  plain.closeAllConnections();
  for (const r of recorded) r.socket.destroy();
  await Promise.all([https, plain, oddPlain, oddTls, recorder].map((s) => new Promise<void>((r) => s.close(() => r()))));
});

async function resolve(host: string): Promise<ResolvedAddress[]> {
  lookups.push({ host, at: Date.now() });
  const at = (port: number): ResolvedAddress[] => [{ address: "127.0.0.1", family: 4, trusted: true, port }];
  if (host === HOST || host === TUNNEL_TLS) return at(ports.https);
  if (host === PLAIN) return at(ports.plain);
  if (host === ODD_PLAIN) return at(ports.oddPlain);
  if (host === ODD_TLS) return at(ports.oddTls);
  if (host === TUNNEL || host.startsWith("fast-")) return at(ports.recorder);
  if (host.startsWith("slow-")) {
    await sleep(SLOW_MS);
    throw Object.assign(new Error(`getaddrinfo EAI_AGAIN ${host}`), { code: "EAI_AGAIN" });
  }
  throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
}

interface World {
  proxy: EgressProxy;
  port: number;
  lease: EgressLease;
  auth: string;
  records: SandboxEgressData[];
  logLines: string[];
  rules: EgressRules;
  rulesCalls: { n: number };
}

const basic = (runId: string, token: string): string => `Basic ${Buffer.from(`run-${runId}:${token}`).toString("base64")}`;

/** A proxy with run A's lease; a short DNS wait, the other limits as passed or the proxy's own */
async function world(o: { limits?: Record<string, number> } = {}): Promise<World> {
  const records: SandboxEgressData[] = [];
  const logLines: string[] = [];
  const rules: EgressRules = { allowHosts: ["*.egress.test", "*.plain.test"], entries: [A, B] };
  const rulesCalls = { n: 0 };
  const limits: Partial<EgressLimits> = Object.assign({ dnsMs: 600 }, o.limits);
  const proxy = new EgressProxy({
    ca: egressCa,
    values: async (refs) => ({
      values: new Map(refs.filter((r) => VALUES.has(r)).map((r) => [r, VALUES.get(r)!])),
      failed: refs.filter((r) => !VALUES.has(r)).map((ref) => ({ ref, reason: "kein Wert gesetzt" })),
    }),
    log: (line) => logLines.push(line),
    resolve,
    upstreamCa: [upstreamCa.cert],
    limits,
  });
  const at = await proxy.listen(0, "127.0.0.1");
  const lease = proxy.open({
    runId: RUN_A,
    rules: async () => {
      rulesCalls.n++;
      return rules;
    },
    record: (d) => records.push(d),
  });
  return { proxy, port: at.port, lease, auth: basic(lease.runId, lease.token), records, logLines, rules, rulesCalls };
}

/** Run B's lease on the same proxy */
function second(w: World): { lease: EgressLease; auth: string; records: SandboxEgressData[] } {
  const records: SandboxEgressData[] = [];
  const lease = w.proxy.open({ runId: RUN_B, rules: async () => w.rules, record: (d) => records.push(d) });
  return { lease, auth: basic(lease.runId, lease.token), records };
}

async function done(w: World): Promise<void> {
  await w.lease.close();
  await w.proxy.close();
}

/** CONNECT through the proxy: 200 and the socket, or the refusal's status and text */
function connectTo(port: number, target: string, auth: string | null): Promise<{ status: number; socket: Socket; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method: "CONNECT", path: target, headers: auth ? { "proxy-authorization": auth } : {} });
    req.once("connect", (res: IncomingMessage, socket: Socket, head: Buffer) => {
      socket.on("error", () => undefined);
      if (res.statusCode === 200) {
        if (head.length > 0) socket.unshift(head);
        resolve({ status: 200, socket, text: "" });
        return;
      }
      let text = head.toString();
      socket.on("data", (d: Buffer) => (text += d.toString()));
      socket.on("close", () => resolve({ status: res.statusCode ?? 0, socket, text }));
    });
    req.once("error", reject);
    req.end();
  });
}

async function openTls(socket: Socket, servername: string): Promise<TLSSocket> {
  const tls = tlsConnect({ socket, servername, ca: [egressCa.cert, upstreamCa.cert], ALPNProtocols: ["http/1.1"] });
  await new Promise<void>((resolve, reject) => {
    tls.once("secureConnect", () => resolve());
    tls.once("error", reject);
  });
  tls.on("error", () => undefined);
  return tls;
}

/** One request on a connection; its status, headers, status text and body */
function ask(
  sock: Socket,
  o: { method?: string; path: string; host: string; headers?: Record<string, string>; body?: Buffer | string },
): Promise<{ status: number; message: string; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ createConnection: () => sock, method: o.method ?? "GET", path: o.path, headers: { host: o.host, ...o.headers } });
    req.once("response", (res) => {
      let body = "";
      res.on("data", (d: Buffer) => (body += d.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, message: res.statusMessage ?? "", headers: res.headers, body }));
      res.on("error", reject);
    });
    req.once("error", reject);
    req.end(o.body);
  });
}

/** A request through a CONNECT to `host` with the proxy's TLS */
async function viaTls(port: number, auth: string, host: string, o: { method?: string; path: string; headers?: Record<string, string>; body?: string }) {
  const c = await connectTo(port, `${host}:443`, auth);
  assert.equal(c.status, 200, c.text);
  const tls = await openTls(c.socket, host);
  try {
    return await ask(tls, { ...o, host });
  } finally {
    tls.destroy();
  }
}

/** An absolute http:// request through the proxy */
function plainAsk(w: World, url: string, headers: Record<string, string> = {}): Promise<{ status: number; message: string; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = httpRequest({ host: "127.0.0.1", port: w.port, method: "GET", path: url, headers: { host: u.host, "proxy-authorization": w.auth, ...headers } });
    req.once("response", (res) => {
      let body = "";
      res.on("data", (d: Buffer) => (body += d.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, message: res.statusMessage ?? "", body }));
    });
    req.once("error", reject);
    req.end();
  });
}

/** Raw bytes to the proxy, and what comes back until it closes (or `ms` pass) */
async function rawExchange(port: number, text: string, ms = 2_000): Promise<{ text: string; closed: boolean }> {
  const s = netConnect(port, "127.0.0.1");
  s.on("error", () => undefined);
  await once(s, "connect");
  let got = "";
  let closed = false;
  s.on("data", (d: Buffer) => (got += d.toString("latin1")));
  s.once("close", () => (closed = true));
  s.write(text);
  await until(() => closed, ms);
  s.destroy();
  return { text: got, closed };
}

// ---------- A TLS ClientHello by hand (the TLS name in a tunnel) ----------

const u16 = (n: number): Buffer => Buffer.from([(n >> 8) & 0xff, n & 0xff]);
const u24 = (n: number): Buffer => Buffer.from([(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);

/** A ClientHello with the given TLS name (none for null), an ECH extension if asked; in one record or split over two */
function clientHello(o: { name: string | null; ech?: boolean; records?: 1 | 2 }): Buffer {
  const exts: Buffer[] = [];
  if (o.name !== null) {
    const name = Buffer.from(o.name, "latin1");
    const entry = Buffer.concat([Buffer.from([0]), u16(name.length), name]);
    const list = Buffer.concat([u16(entry.length), entry]);
    exts.push(Buffer.concat([u16(0x0000), u16(list.length), list]));
  }
  // supported_groups, so that the extensions are more than the name
  exts.push(Buffer.concat([u16(0x000a), u16(4), u16(2), u16(0x001d)]));
  if (o.ech) exts.push(Buffer.concat([u16(0xfe0d), u16(5), Buffer.from([0, 0, 1, 0, 1])]));
  const block = Buffer.concat(exts);
  const body = Buffer.concat([Buffer.from([0x03, 0x03]), randomBytes(32), Buffer.from([0]), u16(2), Buffer.from([0x13, 0x01]), Buffer.from([1, 0]), u16(block.length), block]);
  const hs = Buffer.concat([Buffer.from([0x01]), u24(body.length), body]);
  const record = (frag: Buffer): Buffer => Buffer.concat([Buffer.from([0x16, 0x03, 0x01]), u16(frag.length), frag]);
  if (o.records === 2) {
    const cut = Math.floor(hs.length / 2);
    return Buffer.concat([record(hs.subarray(0, cut)), record(hs.subarray(cut))]);
  }
  return record(hs);
}

/** A CONNECT to the recorder, then `pieces` one after the other: what the client got back, and what reached the recorder */
async function tunnelWith(w: World, pieces: Buffer[], waitMs = 400): Promise<{ status: number; back: Buffer; closed: boolean; upstream: Buffer | null }> {
  const before = recorded.length;
  const c = await connectTo(w.port, `${TUNNEL}:443`, w.auth);
  if (c.status !== 200) return { status: c.status, back: Buffer.from(c.text), closed: true, upstream: null };
  let back = Buffer.alloc(0);
  let closed = false;
  c.socket.on("data", (d: Buffer) => (back = Buffer.concat([back, d])));
  c.socket.once("close", () => (closed = true));
  for (const p of pieces) {
    c.socket.write(p);
    await sleep(30);
  }
  await until(() => closed, waitMs);
  await sleep(50);
  const upstream = recorded.length > before ? recorded[recorded.length - 1]!.data : null;
  c.socket.destroy();
  return { status: 200, back, closed, upstream };
}

// ---------- The old swapBuffer (slow on long bodies), to compare results with ----------

function oldSwapBuffer(data: Buffer, swaps: ReadonlyArray<{ from: Buffer; to: Buffer }>): { data: Buffer; hit: Set<number>; tail: number } {
  const hit = new Set<number>();
  const parts: Buffer[] = [];
  let at = 0;
  for (;;) {
    let best = -1;
    let which = -1;
    swaps.forEach((s, i) => {
      if (s.from.length === 0) return;
      const p = data.indexOf(s.from, at);
      if (p >= 0 && (best < 0 || p < best || (p === best && s.from.length > swaps[which]!.from.length))) {
        best = p;
        which = i;
      }
    });
    if (best < 0) break;
    parts.push(data.subarray(at, best), swaps[which]!.to);
    hit.add(which);
    at = best + swaps[which]!.from.length;
  }
  if (hit.size === 0) return { data, hit, tail: 0 };
  const head = Buffer.concat(parts);
  return { data: Buffer.concat([head, data.subarray(at)]), hit, tail: head.length };
}

// ---------- The tests ----------

test("Eine ungültige Statuszeile des Servers nimmt den Kern nicht mit; 502 oder der Standardtext, nie der des Servers", async () => {
  const w = await world();
  try {
    // Plain http: 099 and 000 are no status the core can write, a control character none it may pass on
    for (const path of ["/s099", "/s000"]) {
      const res = await plainAsk(w, `http://${ODD_PLAIN}${path}`);
      assert.equal(res.status, 502, path);
    }
    for (const path of ["/r01", "/r7f"]) {
      const res = await plainAsk(w, `http://${ODD_PLAIN}${path}`);
      assert.equal(res.status, 200, path);
      assert.equal(res.message, "OK", "the standard text, never the server's");
      assert.equal(res.body, "ok");
    }
    // The same on a connection the proxy opened
    for (const path of ["/s099", "/s000"]) {
      const res = await viaTls(w.port, w.auth, ODD_TLS, { path });
      assert.equal(res.status, 502, path);
    }
    for (const path of ["/r01", "/r7f"]) {
      const res = await viaTls(w.port, w.auth, ODD_TLS, { path });
      assert.equal(res.status, 200, path);
      assert.equal(res.message, "OK");
    }
    await until(() => w.records.length >= 8, 1_000);
    const odd = w.records.filter((r) => r.status === 502);
    assert.equal(odd.length, 4);
    assert.ok(odd.every((r) => /Status/.test(r.error ?? "")), JSON.stringify(odd));
    assert.ok(odd.every((r) => r.error_code === "bad_status" && typeof r.error_params?.["status"] === "string"), JSON.stringify(odd));
    // The proxy still answers
    assert.equal((await plainAsk(w, `http://${PLAIN}/echo`)).status, 200);
  } finally {
    await done(w);
  }
});

/** Pipelined requests on one opened connection: how many answers came, and whether the connection closed */
async function pipelined(w: World, auth: string, n: number, key: string, ms = 4_000): Promise<{ answers: number; closed: boolean }> {
  const c = await connectTo(w.port, `${HOST}:443`, auth);
  assert.equal(c.status, 200, c.text);
  const tls = await openTls(c.socket, HOST);
  let text = "";
  let closed = false;
  tls.on("data", (d: Buffer) => (text += d.toString("latin1")));
  tls.once("close", () => (closed = true));
  tls.write(Array.from({ length: n }, (_, i) => `GET /count?i=${i} HTTP/1.1\r\nHost: ${HOST}\r\nX-Sock: ${key}\r\n\r\n`).join(""));
  const count = (): number => (text.match(/HTTP\/1\.1 200/g) ?? []).length;
  await until(() => closed || count() >= n, ms);
  tls.destroy();
  return { answers: count(), closed };
}

test("Anfragen auf Vorrat (Pipelining) gehen eine nach der anderen hinaus, und die Grenzen halten über alle Verbindungen", async () => {
  const w = await world({ limits: { perRun: 3, total: 8, pipelined: 8 } });
  try {
    inflight.max = 0;
    inflight.bySock.clear();
    // Six on one connection: all answered, never two at once upstream
    const one = await pipelined(w, w.auth, 6, "p1");
    assert.equal(one.answers, 6);
    assert.equal(inflight.bySock.get("p1")?.max, 1, "one at a time on a connection");
    // Three connections (the run's most), five each: never more upstream at once than the run may hold
    inflight.max = 0;
    const three = await Promise.all(["p2", "p3", "p4"].map((k) => pipelined(w, w.auth, 5, k)));
    assert.deepEqual(
      three.map((r) => r.answers),
      [5, 5, 5],
    );
    assert.ok(inflight.max <= 3, `at most 3 at once upstream, were ${inflight.max}`);
    for (const k of ["p2", "p3", "p4"]) assert.equal(inflight.bySock.get(k)?.max, 1, k);
    // More sent ahead than the proxy keeps (8): the connection ends, with one event, and never two at once upstream
    const many = await pipelined(w, w.auth, 20, "p5");
    assert.ok(many.closed && many.answers < 20, JSON.stringify(many));
    assert.ok((inflight.bySock.get("p5")?.max ?? 0) <= 1);
    await until(() => w.records.some((r) => r.blocked === "limit"), 1_000);
    assert.equal(w.records.filter((r) => r.blocked === "limit").length, 1);
  } finally {
    await done(w);
  }
});

test("Ersetzen in einem langen Body dauert linear; das Ergebnis gleicht dem der alten Funktion", async () => {
  // 8 MB, a placeholder every 64 bytes, a second entry that never occurs: in a worker, which is ended after 5 s
  const code = `
    const { parentPort, workerData } = require("node:worker_threads");
    import(workerData.url).then(({ swapBuffer }) => {
      const ph = workerData.ph;
      const unit = Buffer.from("x".repeat(64 - ph.length) + ph);
      const data = Buffer.alloc(8 * 1024 * 1024);
      for (let i = 0; i + unit.length <= data.length; i += unit.length) unit.copy(data, i);
      const t = Date.now();
      const out = swapBuffer(data, [{ from: Buffer.from(ph), to: Buffer.from("VALUE") }, { from: Buffer.from("ergando_ph_absentabsentabsentabsen"), to: Buffer.from("y") }]);
      parentPort.postMessage({ ms: Date.now() - t, hits: [...out.hit], length: out.data.length });
    });`;
  const worker = new Worker(code, { eval: true, workerData: { url: new URL("./swap.js", import.meta.url).href, ph: B.placeholder } });
  const result = await new Promise<{ ms: number; hits: number[]; length: number } | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), 5_000);
    worker.once("message", (m: { ms: number; hits: number[]; length: number }) => {
      clearTimeout(timer);
      resolve(m);
    });
  });
  await worker.terminate();
  assert.ok(result, "8 MB in under 5 s (0.7.2 took minutes)");
  assert.ok(result.ms < 1_000, `8 MB in ${result.ms} ms`);
  assert.deepEqual(result.hits, [0]);
  const matches = Math.floor((8 * 1024 * 1024) / 64);
  assert.equal(result.length, 8 * 1024 * 1024 - matches * (B.placeholder.length - "VALUE".length));
  // The same result as the old function on random small inputs, with overlapping needles and an empty one
  const pick = (alphabet: string, n: number): string => Array.from({ length: n }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join("");
  for (let i = 0; i < 2_000; i++) {
    const data = Buffer.from(pick("ab", Math.floor(Math.random() * 40)));
    const swaps = Array.from({ length: 1 + Math.floor(Math.random() * 4) }, () => ({ from: Buffer.from(pick("ab", Math.floor(Math.random() * 4))), to: Buffer.from(pick("XYZ", Math.floor(Math.random() * 3))) }));
    const a = swapBuffer(data, swaps);
    const b = oldSwapBuffer(data, swaps);
    assert.ok(a.data.equals(b.data), `${data.toString()} ${JSON.stringify(swaps.map((s) => s.from.toString()))}`);
    assert.deepEqual([...a.hit].sort(), [...b.hit].sort());
    assert.equal(a.tail, b.tail);
  }
});

test("Eine ungelesene deflate-Antwort hält den Speicher klein (roh und mit zlib-Hülle)", async () => {
  const w = await world();
  const open: TLSSocket[] = [];
  try {
    const base = process.memoryUsage().arrayBuffers;
    let peak = base;
    for (const path of ["/deflate-raw", "/deflate-zlib"]) {
      const c = await connectTo(w.port, `${HOST}:443`, w.auth);
      assert.equal(c.status, 200, c.text);
      const tls = await openTls(c.socket, HOST);
      open.push(tls);
      // The sandbox's client asks and never reads
      tls.write(`GET ${path} HTTP/1.1\r\nHost: ${HOST}\r\n\r\n`);
    }
    const end = Date.now() + 1_200;
    while (Date.now() < end) {
      peak = Math.max(peak, process.memoryUsage().arrayBuffers);
      await sleep(25);
    }
    const growth = peak - base;
    assert.ok(growth < 16 * 1024 * 1024, `grew by ${Math.round(growth / (1024 * 1024))} MB for two unread answers of 64 MB each`);
  } finally {
    for (const t of open) t.destroy();
    await done(w);
  }
});

test("Die langsamen Namen eines Laufs halten höchstens seinen Anteil der Auflösungen; ein anderer Lauf wartet nicht hinter ihnen", async () => {
  const w = await world({ limits: { dnsMs: 600, dnsPerRun: 4 } });
  const b = second(w);
  try {
    lookups.length = 0;
    const started = Date.now();
    const slow = Array.from({ length: 10 }, (_, i) => connectTo(w.port, `slow-a${i}.plain.test:443`, w.auth));
    await sleep(100);
    // Run B: its name resolves at once, not behind run A's
    const t = Date.now();
    const fast = await connectTo(w.port, "fast-b.plain.test:443", b.auth);
    assert.equal(fast.status, 200, fast.text);
    assert.ok(Date.now() - t < 400, `run B waited ${Date.now() - t} ms`);
    fast.socket.destroy();
    const results = await Promise.all(slow);
    assert.ok(Date.now() - started < 2_500, `run A's names answered after ${Date.now() - started} ms`);
    assert.ok(
      results.every((r) => r.status === 429 || r.status === 502),
      JSON.stringify(results.map((r) => r.status)),
    );
    const early = lookups.filter((l) => l.host.startsWith("slow-a") && l.at - started < 500);
    assert.ok(early.length <= 4, `run A asked for ${early.length} names at once`);
    // Run B again: its name comes from its own cache
    const again = await connectTo(w.port, "fast-b.plain.test:443", b.auth);
    assert.equal(again.status, 200);
    again.socket.destroy();
    assert.equal(lookups.filter((l) => l.host === "fast-b.plain.test").length, 1, "one lookup for the name within the minute");
  } finally {
    await b.lease.close();
    await done(w);
  }
});

test("Im Tunnel muss der TLS-Name der Host des CONNECT sein; bei http:// der Host-Header der der Adresse", async () => {
  const w = await world({ limits: { connectMs: 400 } });
  try {
    // The right name, in one piece and split over two records and three writes: the bytes reach the server as they were
    const hello = clientHello({ name: TUNNEL });
    const ok = await tunnelWith(w, [hello, Buffer.from("rest")]);
    assert.ok(ok.upstream?.equals(Buffer.concat([hello, Buffer.from("rest")])), "the ClientHello and what followed went on");
    const split = clientHello({ name: TUNNEL.toUpperCase(), records: 2 });
    const parts = await tunnelWith(w, [split.subarray(0, 3), split.subarray(3, 60), split.subarray(60)]);
    assert.ok(parts.upstream?.equals(split), "split over records and pieces");
    // A real TLS client through the tunnel
    const c = await connectTo(w.port, `${TUNNEL_TLS}:443`, w.auth);
    const tls = await openTls(c.socket, TUNNEL_TLS);
    assert.equal((await ask(tls, { path: "/echo", host: TUNNEL_TLS })).status, 200);
    tls.destroy();
    // Another name, none, Encrypted Client Hello, not TLS: nothing reaches the server, an event says why
    for (const [why, bytes] of [
      ["another name", clientHello({ name: "evil.other.test" })],
      ["no name", clientHello({ name: null })],
      ["ech", clientHello({ name: TUNNEL, ech: true })],
      ["broken", Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 0x01, 0x00, 0x00, 0x01, 0x00])],
    ] as const) {
      const r = await tunnelWith(w, [bytes]);
      assert.equal(r.upstream?.length ?? 0, 0, `${why}: nothing went on`);
      assert.ok(r.closed, `${why}: closed`);
      assert.equal(r.back[0], 0x15, `${why}: a TLS alert`);
    }
    const http = await tunnelWith(w, [Buffer.from(`GET / HTTP/1.1\r\nHost: ${TUNNEL}\r\n\r\n`)]);
    assert.equal(http.upstream?.length ?? 0, 0);
    assert.match(http.back.toString(), /^HTTP\/1\.1 403/);
    const refused = (): SandboxEgressData[] => w.records.filter((r) => r.blocked === "sni_mismatch");
    await until(() => refused().length >= 5, 1_000);
    assert.deepEqual(
      refused().map((r) => [r.kind, r.host, r.status]),
      Array.from({ length: 5 }, () => ["tunnel", TUNNEL, 403]),
    );
    // The tunnels that passed are events as before, without a refusal
    assert.ok(w.records.some((r) => r.kind === "tunnel" && r.host === TUNNEL_TLS && r.blocked === undefined));
    // Nothing comes: the tunnel ends after connectMs
    const silent = await tunnelWith(w, [], 1_500);
    assert.ok(silent.closed, "a tunnel without a ClientHello ends");
    // Plain http: the Host header must name the address's host, once
    seen.length = 0;
    assert.equal((await plainAsk(w, `http://${PLAIN}/echo`, { host: "not-allowed.example.net" })).status, 403);
    const two = await rawExchange(w.port, `GET http://${PLAIN}/echo HTTP/1.1\r\nHost: ${PLAIN}\r\nHost: not-allowed.example.net\r\nProxy-Authorization: ${w.auth}\r\n\r\n`);
    assert.match(two.text, /^HTTP\/1\.1 403/);
    assert.equal(seen.length, 0, "nothing reached the server");
    assert.equal((await plainAsk(w, `http://${PLAIN}/echo`, { host: `${PLAIN}:80` })).status, 200, "the port of http:// is fine");
    await until(() => w.records.filter((r) => r.blocked === "host_mismatch").length >= 2, 1_000);
    assert.equal(w.records.filter((r) => r.kind === "http" && r.blocked === "host_mismatch").length, 2);
  } finally {
    await done(w);
  }
});

test("Ein Lauf hält nicht den ganzen Platz für Bodys; ein Body, der tröpfelt, endet mit einer Abweisung", async () => {
  // bodyMax 64, 128 for all bodies at once: a run's share is 64
  const w = await world({ limits: { bodyMax: 64, bodyTotal: 128, bodyMs: 500 } });
  const b = second(w);
  const slow: Array<{ tls: TLSSocket; text: () => string }> = [];
  try {
    seen.length = 0;
    // Run A: four bodies that say 30 bytes and send 10
    for (let i = 0; i < 4; i++) {
      const c = await connectTo(w.port, `${HOST}:443`, w.auth);
      const tls = await openTls(c.socket, HOST);
      let text = "";
      tls.on("data", (d: Buffer) => (text += d.toString()));
      tls.write(`POST /trickle-${i} HTTP/1.1\r\nHost: ${HOST}\r\nContent-Length: 30\r\n\r\n${"t".repeat(10)}`);
      slow.push({ tls, text: () => text });
    }
    await sleep(150);
    // Run B's body has room, and its value goes in
    const body = `z=${B.placeholder}`;
    assert.equal((await viaTls(w.port, b.auth, HOST, { method: "POST", path: "/b", body })).status, 200);
    assert.equal(seen.at(-1)!.body.toString(), `z=${SECRET_B}`, "run B's body has its value");
    // Run A holds 40 of its 64: one more body of 39 goes on as it is
    assert.equal((await viaTls(w.port, w.auth, HOST, { method: "POST", path: "/a", body: `y=${B.placeholder}` })).status, 200);
    assert.equal(seen.at(-1)!.body.toString(), `y=${B.placeholder}`);
    await until(() => w.records.some((r) => r.path === "/a"), 1_000);
    assert.deepEqual(w.records.find((r) => r.path === "/a")?.kept, ["body_busy"]);
    // The four never come whole: refused after bodyMs, nothing went to the server
    assert.ok(await until(() => slow.every((s) => /^HTTP\/1\.1 408/.test(s.text())), 2_000), slow.map((s) => s.text().slice(0, 20)).join(" | "));
    assert.ok(!seen.some((s) => s.url.startsWith("/trickle-")));
    await until(() => w.records.filter((r) => r.status === 408).length >= 4, 1_000);
    const refused = w.records.filter((r) => r.status === 408);
    assert.equal(refused.length, 4);
    assert.ok(refused.every((r) => r.method === "POST" && /Body/.test(r.error ?? "")));
    assert.ok(refused.every((r) => r.error_code === "body_timeout" && typeof r.error_params?.["seconds"] === "number"), JSON.stringify(refused));
    // Their room is free again
    assert.equal((await viaTls(w.port, w.auth, HOST, { method: "POST", path: "/again", body })).status, 200);
    assert.equal(seen.at(-1)!.body.toString(), `z=${SECRET_B}`);
  } finally {
    for (const s of slow) s.tls.destroy();
    await b.lease.close();
    await done(w);
  }
});

async function ipv6(): Promise<boolean> {
  const s = createNetServer();
  try {
    await new Promise<void>((resolve, reject) => {
      s.once("error", reject);
      s.listen(0, "::1", () => resolve());
    });
    return true;
  } catch {
    return false;
  } finally {
    s.close();
  }
}

test("Eine Sandbox nimmt nicht alle Plätze des Relais; eine stumme Verbindung zum Proxy endet", async () => {
  // The relay: two per source address
  const held: Socket[] = [];
  const hold = createNetServer((s) => {
    s.on("error", () => undefined);
    held.push(s);
  });
  await new Promise<void>((r) => hold.listen(0, "127.0.0.1", r));
  const dual = await ipv6();
  const relayOptions: Record<string, unknown> = { host: dual ? "::" : "127.0.0.1", port: 0, upstream: `127.0.0.1:${(hold.address() as AddressInfo).port}`, perSource: 2 };
  const relay = new EgressRelay(relayOptions as unknown as ConstructorParameters<typeof EgressRelay>[0]);
  await relay.start();
  const relayPort = ((relay as unknown as { server: NetServer }).server.address() as AddressInfo).port;
  const clients: Socket[] = [];
  const dial = async (from: string): Promise<Socket> => {
    const s = netConnect({ host: from, port: relayPort });
    s.on("error", () => undefined);
    await once(s, "connect");
    clients.push(s);
    return s;
  };
  try {
    for (let i = 0; i < 3; i++) await dial("127.0.0.1");
    await sleep(200);
    assert.equal(held.length, 2, "two of one sandbox reach the proxy");
    assert.ok(clients[2]!.destroyed || (await until(() => clients[2]!.destroyed, 500)), "the third is closed");
    if (dual) {
      await dial("::1");
      assert.ok(await until(() => held.length === 3, 1_000), "another sandbox still gets one");
    }
    clients[0]!.destroy();
    await sleep(100);
    await dial("127.0.0.1");
    assert.ok(await until(() => held.length === (dual ? 4 : 3), 1_000), "a place freed is free again");
  } finally {
    for (const s of [...clients, ...held]) s.destroy();
    await relay.close();
    await new Promise<void>((r) => hold.close(() => r()));
  }
  // The core's proxy: a connection that names no run within preAuthMs ends
  const w = await world({ limits: { preAuthMs: 300 } });
  try {
    const silent = await rawExchange(w.port, "", 1_500);
    assert.ok(silent.closed, "a silent connection ends");
    const partial = await rawExchange(w.port, `CONNECT ${TUNNEL}:443 HTTP/1.1\r\n`, 1_500);
    assert.ok(partial.closed, "half a request ends too");
    // One with the run's token stays past it
    const c = await connectTo(w.port, `${TUNNEL_TLS}:443`, w.auth);
    const tls = await openTls(c.socket, TUNNEL_TLS);
    await sleep(600);
    assert.equal((await ask(tls, { path: "/echo", host: TUNNEL_TLS })).status, 200);
    tls.destroy();
  } finally {
    await done(w);
  }
});

const toolTurn = (id: string, tool: string, args: Record<string, unknown>): ModelTurn => ({
  stopReason: "tool_use",
  text: "",
  toolCalls: [{ id, name: tool, args }],
  content: [{ type: "tool_use", id, name: tool.replace(/\./g, "__"), input: args }],
  usage: { in: 100, out: 20 },
});
const endTurn = (text: string): ModelTurn => ({ stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 50, out: 10 } });

/** CONNECT as the sandbox's client would with HTTPS_PROXY: the status */
async function connectStatus(env: Record<string, string>, target: string): Promise<number> {
  const proxy = new URL(env.HTTPS_PROXY!);
  const auth = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`;
  const r = await connectTo(Number(proxy.port), target, auth);
  r.socket.destroy();
  return r.status;
}

test("Ein entzogenes Recht erreicht den Proxy während eines Befehls", () =>
  withServer(async (rt) => {
    const dir = mkdtempSync(join(tmpdir(), "ergando-review23-"));
    const ONE = "one.plain.test";
    const TWO = "two.plain.test";
    const { db } = (rt.store as MongoStateStore).connection();
    const egress = new EgressService({
      db,
      box: rt.secretBox ?? null,
      vault: rt.vault ?? null,
      log: () => undefined,
      listen: { port: 0, host: "127.0.0.1" },
      resolve: async (host) => {
        if (host === ONE || host === TWO) return [{ address: "127.0.0.1", family: 4, trusted: true, port: ports.recorder }];
        throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
      },
    });
    await egress.start();
    try {
      const agent = {
        name: "abrufer",
        description: "Test",
        instruction: "Du rufst ab.",
        tools: ["sandbox.exec", "notify.escalate"],
        policy: { forward_recipients: [], allowed_paths: [], network: "allowlist", allow_hosts: [ONE, TWO] },
        triggers: [{ id: "abrufen", source: "demo-postfach", match: {}, task: "Abrufen." }],
      };
      const job = jobFromAgent(agent);
      const rights = (over: Partial<Rights>): Rights => ({ tools: [...job.effective.tools], forward_recipients: [], allowed_paths: [], max_turns: 8, network: "allowlist", allow_hosts: [ONE, TWO], vaults: [], ...over });
      let now: Rights = rights({});
      const seenBy: { first?: number; hostGoneAfter?: number; otherStill?: number; netGoneAfter?: number } = {};
      const fake = new FakeSandboxes();
      fake.egressProxy = `127.0.0.1:${egress.proxy.address!.port}`;
      fake.handler = async (_box: FakeBox, opts: ExecOptions) => {
        const env = opts.env ?? {};
        seenBy.first = await connectStatus(env, `${ONE}:443`);
        // While the command runs, the agent loses the host
        now = rights({ allow_hosts: [TWO] });
        let t = Date.now();
        while (Date.now() - t < 3_000) {
          if ((await connectStatus(env, `${ONE}:443`)) === 403) {
            seenBy.hostGoneAfter = Date.now() - t;
            break;
          }
          await sleep(100);
        }
        seenBy.otherStill = await connectStatus(env, `${TWO}:443`);
        // ...and then its network
        now = rights({ network: "none", allow_hosts: [] });
        t = Date.now();
        while (Date.now() - t < 3_000) {
          if ((await connectStatus(env, `${TWO}:443`)) === 403) {
            seenBy.netGoneAfter = Date.now() - t;
            break;
          }
          await sleep(100);
        }
        return { exit_code: 0, stdout: "fertig\n" };
      };
      const tools = new ToolRegistry();
      registerNotifyTools(tools);
      registerSandboxTools(tools, join(dir, "ablage"));
      const mail = new FakeMailAdapter(join(dir, "mailbox"));
      const msg = structuredClone(DEMO.find((d) => d.id === "m-001")!);
      await mail.seed(msg);
      const artifacts = new ArtifactStore(db);
      await artifacts.init();
      const turns = [toolTurn("tu_1", "sandbox.exec", { command: "lange arbeiten" }), endTurn("Ergebnis: fertig.")];
      let turn = 0;
      const runner = new Runner(
        {
          mail,
          store: rt.store,
          ablageRoot: join(dir, "ablage"),
          model: "test-model",
          log: () => undefined,
          sandbox: { provider: () => fake, reason: () => null, caps: { maxCpus: 2, maxMemoryBytes: 4 * 1024 ** 3 }, skillFiles: async () => [], artifacts },
          egress,
          currentRights: async () => now,
          callModel: async () => {
            const next = turns[turn++];
            if (!next) throw new Error(`kein Durchgang ${turn}`);
            return next;
          },
        },
        tools,
      );
      const res = await runner.processMail(job, msg);
      assert.equal(res.status, "ok");
      assert.equal(seenBy.first, 200);
      assert.ok(seenBy.hostGoneAfter !== undefined && seenBy.hostGoneAfter <= 2_000, `the host taken away held after ${String(seenBy.hostGoneAfter)} ms`);
      assert.equal(seenBy.otherStill, 200, "the other host still goes");
      assert.ok(seenBy.netGoneAfter !== undefined && seenBy.netGoneAfter <= 2_000, `the network taken away held after ${String(seenBy.netGoneAfter)} ms`);
    } finally {
      await egress.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }));

test("Blockierte Zugriffe fluten das Log des Kerns nicht; über der Grenze fragt der Proxy nicht erst nach den Regeln", async () => {
  const w = await world();
  try {
    for (let round = 0; round < 10; round++) {
      const answers = await Promise.all(Array.from({ length: 100 }, () => connectTo(w.port, "evil.other.test:443", w.auth)));
      assert.ok(answers.every((a) => a.status === 403));
    }
    await until(() => w.records.length >= 1_000, 2_000);
    assert.equal(w.records.filter((r) => r.blocked === "not_allowed").length, 1_000, "every access is still an event");
    const lines = w.logLines.filter((l) => l.includes(RUN_A));
    assert.ok(lines.length <= 3, `${lines.length} lines in the core's log`);
  } finally {
    await done(w);
  }
  const one = await world({ limits: { perRun: 1 } });
  try {
    const c = await connectTo(one.port, `${TUNNEL_TLS}:443`, one.auth);
    assert.equal(c.status, 200);
    one.rulesCalls.n = 0;
    const over = await Promise.all(Array.from({ length: 20 }, () => connectTo(one.port, `${TUNNEL_TLS}:443`, one.auth)));
    assert.ok(over.every((r) => r.status === 429));
    assert.equal(one.rulesCalls.n, 0, "over the limit, no question to the store");
    c.socket.destroy();
  } finally {
    await done(one);
  }
});

test("Ein zweiter Host-Header auf einer geöffneten Verbindung wird abgewiesen", async () => {
  const w = await world();
  try {
    seen.length = 0;
    const c = await connectTo(w.port, `${HOST}:443`, w.auth);
    const tls = await openTls(c.socket, HOST);
    let text = "";
    tls.on("data", (d: Buffer) => (text += d.toString()));
    tls.write(`GET /echo HTTP/1.1\r\nHost: ${HOST}\r\nHost: evil.other.test\r\nAuthorization: Bearer ${A.placeholder}\r\n\r\n`);
    await until(() => text.includes("\r\n\r\n"), 1_000);
    tls.destroy();
    assert.match(text, /^HTTP\/1\.1 403/);
    assert.equal(seen.length, 0, "nothing reached the server");
    await until(() => w.records.length >= 1, 1_000);
    assert.equal(w.records.at(-1)!.blocked, "host_mismatch");
  } finally {
    await done(w);
  }
});

/** Whether a text still holds a piece of the token's Base64 (8 characters that encode the token's bytes only) */
function holdsBase64Token(text: string, runId: string, token: string): boolean {
  const b64 = Buffer.from(`run-${runId}:${token}`).toString("base64");
  // Bytes 0..40 are run-<id>: ; characters from 55 to 117 encode only bytes of the token
  for (let i = 55; i + 8 <= 118; i++) if (text.includes(b64.slice(i, i + 8))) return true;
  return false;
}

test("Das Token in Base64 (curl -v) verschwindet auch aus der Ausgabe, ganz und über Stücke geteilt", async () => {
  const runId = RUN_A;
  const token = randomBytes(24).toString("hex");
  const header = `> Proxy-Authorization: Basic ${Buffer.from(`run-${runId}:${token}`).toString("base64")}\r\n`;
  assert.ok(holdsBase64Token(header, runId, token));
  const once1 = scrubToken(`* Proxy auth\r\n${header}> User-Agent: curl\r\n`, token);
  assert.ok(!holdsBase64Token(once1, runId, token), once1);
  assert.ok(once1.includes(TOKEN_MARK));
  // Split at every place over two pieces
  for (let cut = 1; cut < header.length; cut++) {
    const s = new TokenScrubber();
    const out = s.push(header.slice(0, cut), token) + s.push(header.slice(cut), token) + s.end();
    assert.ok(!holdsBase64Token(out, runId, token), `cut at ${cut}: ${out}`);
  }
  // A tail cut off at the start of a kept output
  const tail = header.slice(header.indexOf("Basic ") + 70);
  assert.ok(!holdsBase64Token(scrubToken(tail, token), runId, token));
  // What curl -v prints through the proxy (curl on this machine, against the local proxy only)
  const curl = await new Promise<boolean>((resolve) => execFile("curl", ["--version"], (err) => resolve(!err)));
  if (!curl) return;
  const w = await world();
  try {
    const proxyUrl = `http://run-${w.lease.runId}:${w.lease.token}@127.0.0.1:${w.port}`;
    const stderr = await new Promise<string>((resolve) => {
      execFile("curl", ["-q", "-sv", "--max-time", "5", `https://${HOST}/`], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl } }, (_e, _o, err) => resolve(String(err)));
    });
    assert.ok(holdsBase64Token(stderr, w.lease.runId, w.lease.token) || stderr.includes(w.lease.token), "curl -v prints the credentials");
    assert.ok(!holdsBase64Token(scrubToken(stderr, w.lease.token), w.lease.runId, w.lease.token));
    assert.ok(!scrubToken(stderr, w.lease.token).includes(w.lease.token));
    const s = new TokenScrubber();
    let streamed = "";
    for (let i = 0; i < stderr.length; i += 7) streamed += s.push(stderr.slice(i, i + 7), w.lease.token);
    streamed += s.end();
    assert.ok(!holdsBase64Token(streamed, w.lease.runId, w.lease.token), streamed);
  } finally {
    await done(w);
  }
});
