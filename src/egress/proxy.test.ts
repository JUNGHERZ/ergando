// The egress proxy in the test process, against local servers: an
// HTTPS server with certificates of its own test CA, and a plain HTTP server.
// A resolver maps the test hosts to 127.0.0.1 (trusted), and leaves the guard
// on for everything else. What a sandbox's client does is done here by hand:
// CONNECT with the run's token, TLS that trusts the egress CA, a request.
// Checked: values go in only in headers (and the body where allowed), never in
// the request line, only for the entry's hosts; an answer comes back with the
// placeholder, also compressed and as a stream (SSE); a request for another
// host, a host not allowed, an IP, another port and an internal address are
// refused with an event; no token, a wrong one and an ended run's get 407; an
// allowed host without an entry is a plain tunnel; the limits hold; and no
// value or token stands in an event, a row, the log or an answer.

import { strict as assert } from "node:assert";
import test, { after, before } from "node:test";
import { randomBytes } from "node:crypto";
import { Agent as HttpAgent, request as httpRequest, createServer as createHttpServer, type IncomingHttpHeaders, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { connect as tlsConnect, createSecureContext, type SecureContext, type TLSSocket } from "node:tls";
import type { AddressInfo, Socket } from "node:net";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { MemoryCa } from "./ca.js";
import { newPlaceholder } from "./names.js";
import { EgressProxy, type EgressEntry, type EgressLease, type EgressRules, type ResolvedAddress } from "./proxy.js";
import { egressLine, type SandboxEgressData } from "../core/run-log.js";

const SECRET_A = `sk_test_${randomBytes(16).toString("hex")}`;
const SECRET_B = `body_${randomBytes(16).toString("hex")}`;

const HOST = "api.egress.test";
const BEYOND = "beyond.egress.test";
const PLAIN_HOST = "plain.egress.test";
const TUNNEL_HOST = "cdn.plain.test";
const INTERNAL = "intern.plain.test";
const LOOP = "loop.plain.test";
const SLOW = "slow.plain.test";

/** Header only, for api.egress.test alone */
const A: EgressEntry = { ref: "kunde/notion", secret_name: "NOTION_API_KEY", placeholder: newPlaceholder(), allowed_hosts: [HOST], injection_location: { header: true, body: false } };
/** Header and body, for every host of egress.test */
const B: EgressEntry = { ref: "kunde/body", secret_name: "BODY_KEY", placeholder: newPlaceholder(), allowed_hosts: ["*.egress.test"], injection_location: { header: true, body: true } };
const VALUES = new Map([
  [A.ref, SECRET_A],
  [B.ref, SECRET_B],
]);

interface Seen {
  host: string;
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  chunks: Array<{ at: number; text: string }>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let egressCa: MemoryCa;
let upstreamCa: MemoryCa;
let https: HttpsServer;
let plain: HttpServer;
let httpsPort = 0;
let plainPort = 0;
const seen: Seen[] = [];
/** Everything a client got back: no value and no token may be in it */
const answers: string[] = [];
const logLines: string[] = [];

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = Buffer.concat(chunks);
  seen.push({ host: String(req.headers.host), method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
  const echo = JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body: body.toString("latin1") });
  const path = (req.url ?? "/").split("?")[0];
  switch (path) {
    case "/gzip":
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      res.end(gzipSync(echo));
      return;
    case "/br":
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "br" });
      res.end(brotliCompressSync(echo));
      return;
    case "/sse": {
      // The value split over two pieces of a stream, then another event a while later
      const value = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: first ${value.slice(0, 12)}`);
      await sleep(100);
      res.write(`${value.slice(12)}\n\n`);
      await sleep(200);
      res.write("data: second\n\n");
      await sleep(100);
      res.end();
      return;
    }
    case "/odd":
      res.writeHead(200, { "content-encoding": "x-odd" });
      res.end("unreadable");
      return;
    case "/redirect":
      res.writeHead(302, { location: "https://evil.other.test/stolen" });
      res.end();
      return;
    case "/header-echo":
      res.writeHead(200, { "x-echo": String(req.headers.authorization ?? ""), "content-type": "text/plain" });
      res.end("ok");
      return;
    case "/knows":
      // A server that knows the value anyway: it never reaches the sandbox
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`value=${SECRET_B}`);
      return;
    case "/hold":
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("held");
      return;
    default:
      res.writeHead(200, { "content-type": "application/json" });
      res.end(echo);
  }
}

let started: Promise<void> | undefined;
before(() => (started = start()));

async function start(): Promise<void> {
  egressCa = await MemoryCa.create("Egress Test CA");
  upstreamCa = await MemoryCa.create("Upstream Test CA");
  const contexts = new Map<string, SecureContext>();
  for (const name of [HOST, BEYOND, TUNNEL_HOST]) {
    const leaf = await upstreamCa.leaf(name);
    contexts.set(name, createSecureContext({ cert: leaf.cert, key: leaf.key }));
  }
  const first = await upstreamCa.leaf(HOST);
  https = createHttpsServer({ cert: first.cert, key: first.key, SNICallback: (name, cb) => cb(null, contexts.get(name)) }, (req, res) => void handle(req, res));
  plain = createHttpServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => https.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => plain.listen(0, "127.0.0.1", r));
  httpsPort = (https.address() as AddressInfo).port;
  plainPort = (plain.address() as AddressInfo).port;
}

after(async () => {
  // With none of the tests chosen (--test-name-pattern) Node does not wait for before()
  await started;
  https.closeAllConnections();
  plain.closeAllConnections();
  await new Promise<void>((r) => https.close(() => r()));
  await new Promise<void>((r) => plain.close(() => r()));
});

/** Names as the tests need them: the test servers trusted, an internal address and loopback not */
async function resolve(host: string): Promise<ResolvedAddress[]> {
  if ([HOST, BEYOND, TUNNEL_HOST].includes(host)) return [{ address: "127.0.0.1", family: 4, trusted: true, port: httpsPort }];
  if (host === PLAIN_HOST) return [{ address: "127.0.0.1", family: 4, trusted: true, port: plainPort }];
  if (host === INTERNAL) return [{ address: "10.1.2.3", family: 4 }];
  if (host === LOOP) return [{ address: "127.0.0.1", family: 4 }];
  if (host === SLOW) return new Promise(() => undefined);
  throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
}

interface World {
  proxy: EgressProxy;
  port: number;
  lease: EgressLease;
  auth: string;
  records: SandboxEgressData[];
  rules: EgressRules;
}

async function world(opts: { ca?: boolean; limits?: Partial<import("./proxy.js").EgressLimits> } = {}): Promise<World> {
  const records: SandboxEgressData[] = [];
  const rules: EgressRules = { allowHosts: ["*.egress.test", "*.plain.test"], entries: [A, B] };
  const proxy = new EgressProxy({
    ca: opts.ca === false ? null : egressCa,
    values: async (refs) => ({
      values: new Map(refs.filter((r) => VALUES.has(r)).map((r) => [r, VALUES.get(r)!])),
      failed: refs.filter((r) => !VALUES.has(r)).map((ref) => ({ ref, reason: "kein Wert gesetzt" })),
    }),
    log: (line) => logLines.push(line),
    resolve,
    upstreamCa: [upstreamCa.cert],
    limits: { dnsMs: 300, ...opts.limits },
  });
  const at = await proxy.listen(0, "127.0.0.1");
  const lease = proxy.open({ runId: "0192f000-0000-7000-8000-000000000001", rules: async () => rules, record: (d) => records.push(d) });
  return { proxy, port: at.port, lease, auth: basic(lease.runId, lease.token), records, rules };
}

const basic = (runId: string, token: string): string => `Basic ${Buffer.from(`run-${runId}:${token}`).toString("base64")}`;

/** CONNECT through the proxy: 200 and the socket, or the refusal's status and text */
function connectTo(w: World, target: string, auth: string | null = w.auth): Promise<{ status: number; socket: Socket; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: w.port, method: "CONNECT", path: target, headers: auth ? { "proxy-authorization": auth } : {} });
    req.once("connect", (res: IncomingMessage, socket: Socket, head: Buffer) => {
      socket.on("error", () => undefined);
      if (res.statusCode === 200) {
        if (head.length > 0) socket.unshift(head);
        resolve({ status: 200, socket, text: "" });
        return;
      }
      let text = head.toString();
      socket.on("data", (d: Buffer) => (text += d.toString()));
      socket.on("close", () => {
        answers.push(text);
        resolve({ status: res.statusCode ?? 0, socket, text });
      });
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

/** An agent that keeps one connection (the TLS of a CONNECT) for several requests */
function keeping(sock: Socket): HttpAgent {
  const agent = new HttpAgent({ keepAlive: true, maxSockets: 1 });
  (agent as unknown as { createConnection: () => Socket }).createConnection = () => sock;
  return agent;
}

/** One request on a connection (the TLS of a CONNECT); its answer piece by piece with the time each came */
function ask(sock: Socket | HttpAgent, o: { method?: string; path: string; host: string; headers?: Record<string, string>; body?: Buffer | string }): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const via = sock instanceof HttpAgent ? { agent: sock } : { createConnection: () => sock };
    const req = httpRequest({ ...via, method: o.method ?? "GET", path: o.path, headers: { host: o.host, ...o.headers } });
    req.once("response", (res) => {
      const chunks: Array<{ at: number; text: string }> = [];
      res.on("data", (d: Buffer) => chunks.push({ at: Date.now() - started, text: d.toString() }));
      res.on("end", () => {
        const body = chunks.map((c) => c.text).join("");
        answers.push(JSON.stringify(res.headers), body);
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, chunks });
      });
      res.on("error", reject);
    });
    req.once("error", reject);
    req.end(o.body);
  });
}

/** A request through a CONNECT to `host` with the proxy's TLS */
async function viaTls(w: World, host: string, o: { method?: string; path: string; headers?: Record<string, string>; body?: Buffer | string; hostHeader?: string }): Promise<Answer> {
  const c = await connectTo(w, `${host}:443`);
  assert.equal(c.status, 200, c.text);
  const tls = await openTls(c.socket, host);
  try {
    return await ask(tls, { ...o, host: o.hostHeader ?? host });
  } finally {
    tls.destroy();
  }
}

/** An absolute http:// request through the proxy */
function plainAsk(w: World, url: string, headers: Record<string, string> = {}, auth: string | null = w.auth): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = httpRequest({ host: "127.0.0.1", port: w.port, method: "GET", path: url, headers: { host: u.host, ...(auth ? { "proxy-authorization": auth } : {}), ...headers } });
    req.once("response", (res) => {
      let body = "";
      res.on("data", (d: Buffer) => (body += d.toString()));
      res.on("end", () => {
        answers.push(JSON.stringify(res.headers), body);
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, chunks: [] });
      });
    });
    req.once("error", reject);
    req.end();
  });
}

async function settle(w: World, count: number): Promise<void> {
  for (let i = 0; i < 100 && w.records.length < count; i++) await sleep(10);
}

async function done(w: World): Promise<void> {
  await w.lease.close();
  await w.proxy.close();
}

/** No value and no token anywhere the sandbox or a reader sees */
function assertNoLeak(w: World, extra: string[] = []): void {
  const texts = [JSON.stringify(w.records), w.records.map((r) => egressLine(r)).join("\n"), logLines.join("\n"), answers.join("\n"), ...extra];
  for (const t of texts) {
    assert.ok(!t.includes(SECRET_A), "Wert A steht nirgends");
    assert.ok(!t.includes(SECRET_B), "Wert B steht nirgends");
    assert.ok(!t.includes(w.lease.token), "das Token steht nirgends");
  }
}

test("Proxy: der Wert kommt in den Header, nie in Pfad oder Query; das Echo bringt den Platzhalter zurück", async () => {
  const w = await world();
  try {
    seen.length = 0;
    const res = await viaTls(w, HOST, {
      path: `/echo/${A.placeholder}?key=${A.placeholder}&n=1`,
      headers: { authorization: `Bearer ${A.placeholder}`, "x-body-key": `k=${B.placeholder}`, "accept-encoding": "gzip" },
    });
    assert.equal(res.status, 200);
    const up = seen.at(-1)!;
    // Upstream: the values in the headers, the placeholder left in the request line, no Proxy-Authorization
    assert.equal(up.headers.authorization, `Bearer ${SECRET_A}`);
    assert.equal(up.headers["x-body-key"], `k=${SECRET_B}`);
    assert.equal(up.url, `/echo/${A.placeholder}?key=${A.placeholder}&n=1`);
    assert.equal(up.headers["proxy-authorization"], undefined);
    assert.equal(up.headers["accept-encoding"], "identity", "wo ein Wert hinausging, kommt die Antwort unkomprimiert");
    // The sandbox: the echo has the placeholders again, never the values
    const echo = JSON.parse(res.body) as { headers: Record<string, string> };
    assert.equal(echo.headers.authorization, `Bearer ${A.placeholder}`);
    assert.equal(echo.headers["x-body-key"], `k=${B.placeholder}`);
    await settle(w, 1);
    const ev = w.records.at(-1)!;
    assert.equal(ev.kind, "https");
    assert.equal(ev.host, HOST);
    assert.equal(ev.method, "GET");
    assert.equal(ev.path, `/echo/${A.placeholder}?key=…&n=…`);
    assert.equal(ev.status, 200);
    assert.deepEqual(ev.substituted, ["BODY_KEY", "NOTION_API_KEY"]);
    assert.deepEqual(ev.kept, ["in_url"]);
    assert.ok((ev.bytes_in ?? 0) > 0);
    assert.match(egressLine(ev), /^GET api\.egress\.test\/echo\/ergando_ph_[a-z2-7]{26}\?key=…&n=… → 200 · BODY_KEY, NOTION_API_KEY eingesetzt · Platzhalter in Pfad oder Query nicht ersetzt$/);
    // A header that only answers the value back: the placeholder too
    const echoed = await viaTls(w, HOST, { path: "/header-echo", headers: { authorization: `Bearer ${A.placeholder}` } });
    assert.equal(echoed.headers["x-echo"], `Bearer ${A.placeholder}`);
    assertNoLeak(w);
  } finally {
    await done(w);
  }
});

test("Proxy: im Body nur, wo der Eintrag es erlaubt; die Länge stimmt; ein komprimierter Body bleibt, wie er ist", async () => {
  const w = await world();
  try {
    seen.length = 0;
    const body = JSON.stringify({ a: A.placeholder, b: B.placeholder });
    const res = await viaTls(w, HOST, { method: "POST", path: "/echo", headers: { "content-type": "application/json" }, body });
    assert.equal(res.status, 200);
    const up = seen.at(-1)!;
    assert.equal(up.body.toString(), JSON.stringify({ a: A.placeholder, b: SECRET_B }), "B (body erlaubt) ersetzt, A (nur Header) nicht");
    assert.equal(Number(up.headers["content-length"]), up.body.length);
    const echo = JSON.parse(res.body) as { body: string };
    assert.equal(echo.body, body, "das Echo hat wieder den Platzhalter");
    await settle(w, 1);
    assert.deepEqual(w.records.at(-1)!.substituted, ["BODY_KEY"]);
    // Chunked without a length: read, replaced, sent with a length
    const chunked = await viaTls(w, HOST, { method: "PUT", path: "/echo", headers: { "transfer-encoding": "chunked" }, body: `x=${B.placeholder}` });
    assert.equal(chunked.status, 200);
    assert.equal(seen.at(-1)!.body.toString(), `x=${SECRET_B}`);
    // A compressed body goes on as it is, and the event says why
    const packed = gzipSync(`b=${B.placeholder}`);
    await viaTls(w, HOST, { method: "POST", path: "/echo", headers: { "content-encoding": "gzip" }, body: packed });
    assert.ok(seen.at(-1)!.body.equals(packed));
    await settle(w, 3);
    const ev = w.records.at(-1)!;
    assert.deepEqual(ev.kept, ["body_encoded"]);
    assert.equal(ev.substituted, undefined);
    assert.match(egressLine(ev), /Platzhalter im komprimierten Body nicht ersetzt/);
    assertNoLeak(w);
  } finally {
    await done(w);
  }
});

test("Proxy: ein Body, der mittendrin abbricht, nimmt den Proxy nicht mit; über den Grenzen für Bodys geht der Platzhalter weiter, und das Ereignis sagt warum", async () => {
  // bodyMax 64 for one body, 100 for all bodies the proxy holds at once
  const w = await world({ limits: { bodyMax: 64, bodyTotal: 100 } });
  try {
    seen.length = 0;
    // Broken off: the sandbox sends a part of the body and closes its connection
    {
      const c = await connectTo(w, `${HOST}:443`);
      assert.equal(c.status, 200, c.text);
      const tls = await openTls(c.socket, HOST);
      tls.write(`POST /echo HTTP/1.1\r\nHost: ${HOST}\r\nContent-Length: 50\r\n\r\nx=${B.placeholder.slice(0, 5)}`);
      await sleep(50);
      tls.destroy();
      await sleep(100);
    }
    // The proxy is still there, and the room the broken body held (what it sent) is free again: 60 more fit in the
    // run's room (a quarter of 100, but at least one body of bodyMax: 64)
    const sixty = `x=${B.placeholder}&f=${"f".repeat(60 - 3 - Buffer.byteLength(`x=${B.placeholder}`))}`;
    assert.equal(Buffer.byteLength(sixty), 60);
    const after = await viaTls(w, HOST, { method: "POST", path: "/echo", body: sixty });
    assert.equal(after.status, 200);
    assert.equal(seen.at(-1)!.body.toString(), sixty.replace(B.placeholder, SECRET_B));
    // Longer than bodyMax by its length: not read, the placeholder goes on
    const long = `x=${B.placeholder}&pad=${"p".repeat(40)}`;
    assert.ok(Buffer.byteLength(long) > 64);
    const big = await viaTls(w, HOST, { method: "POST", path: "/echo", body: long });
    assert.equal(big.status, 200);
    assert.equal(seen.at(-1)!.body.toString(), long);
    await settle(w, 2);
    assert.deepEqual(w.records.at(-1)!.kept, ["body_too_large"]);
    // A body that is still coming holds what came of it so far, not its declared length (which would let a run hold
    // all the room without sending): the next one over the run's room goes on as it is
    const c = await connectTo(w, `${HOST}:443`);
    const slow = await openTls(c.socket, HOST);
    const slowBody = `y=${B.placeholder}&z=${"q".repeat(20)}`;
    const slowLen = Buffer.byteLength(slowBody);
    assert.ok(slowLen <= 64 && slowLen > 40 && 40 + 39 > 64);
    let slowAnswer = "";
    slow.on("data", (d: Buffer) => (slowAnswer += d.toString()));
    slow.write(`POST /echo HTTP/1.1\r\nHost: ${HOST}\r\nContent-Length: ${slowLen}\r\nConnection: close\r\n\r\n${slowBody.slice(0, 40)}`);
    await sleep(100);
    const busy = await viaTls(w, HOST, { method: "POST", path: "/echo", body: `x=${B.placeholder}` });
    assert.equal(busy.status, 200);
    assert.equal(seen.at(-1)!.body.toString(), `x=${B.placeholder}`, "kein Platz: der Platzhalter geht weiter");
    await settle(w, 3);
    const ev = w.records.at(-1)!;
    assert.deepEqual(ev.kept, ["body_busy"]);
    assert.match(egressLine(ev), /Platzhalter im Body nicht ersetzt \(zu viele Bodys zugleich\)/);
    // The slow one ends and has its value
    slow.write(slowBody.slice(40));
    for (let i = 0; i < 100 && !slowAnswer.includes("\r\n\r\n"); i++) await sleep(10);
    assert.match(slowAnswer, /^HTTP\/1\.1 200/);
    assert.equal(seen.at(-1)!.body.toString(), slowBody.replace(B.placeholder, SECRET_B));
    slow.destroy();
    assertNoLeak(w);
  } finally {
    await done(w);
  }
});

test("Proxy: für einen Host außerhalb der Hosts des Eintrags kein Wert; ein Host ohne Eintrag ist ein bloßer Tunnel", async () => {
  const w = await world();
  try {
    seen.length = 0;
    // beyond.egress.test: B covers it (opened), A does not: its placeholder goes on as it is
    const res = await viaTls(w, BEYOND, { path: "/echo", headers: { authorization: `Bearer ${A.placeholder}`, "x-b": B.placeholder } });
    assert.equal(res.status, 200);
    assert.equal(seen.at(-1)!.headers.authorization, `Bearer ${A.placeholder}`);
    assert.equal(seen.at(-1)!.headers["x-b"], SECRET_B);
    // cdn.plain.test: no entry covers it, so the proxy reads nothing: TLS goes to the server itself
    const c = await connectTo(w, `${TUNNEL_HOST}:443`);
    assert.equal(c.status, 200);
    const tls = await openTls(c.socket, TUNNEL_HOST);
    const issuer = tls.getPeerCertificate().issuer;
    assert.match(String(issuer.CN), /^Upstream Test CA/, "das Zertifikat des Servers selbst, nicht das der Egress-CA");
    const tunneled = await ask(tls, { path: "/echo", host: TUNNEL_HOST, headers: { authorization: `Bearer ${A.placeholder}` } });
    tls.destroy();
    assert.equal(tunneled.status, 200);
    assert.equal(seen.at(-1)!.headers.authorization, `Bearer ${A.placeholder}`);
    await settle(w, 2);
    for (let i = 0; i < 50 && !w.records.some((r) => r.kind === "tunnel"); i++) await sleep(10);
    const ev = w.records.find((r) => r.kind === "tunnel")!;
    assert.equal(ev.host, TUNNEL_HOST);
    assert.ok((ev.bytes_out ?? 0) > 0 && (ev.bytes_in ?? 0) > 0);
    assert.equal(ev.substituted, undefined);
    assert.match(egressLine(ev), /^Tunnel cdn\.plain\.test · \d+ (B|KB) hin, \d+ (B|KB) zurück$/);
    assertNoLeak(w);
  } finally {
    await done(w);
  }
});

test("Proxy: komprimierte Antworten (gzip, br) kommen entpackt mit dem Platzhalter zurück; eine unbekannte Kodierung gibt 502", async () => {
  const w = await world();
  try {
    for (const path of ["/gzip", "/br"]) {
      const res = await viaTls(w, HOST, { path, headers: { authorization: `Bearer ${A.placeholder}`, "accept-encoding": "gzip, br" } });
      assert.equal(res.status, 200);
      assert.equal(res.headers["content-encoding"], undefined);
      const echo = JSON.parse(res.body) as { headers: Record<string, string> };
      assert.equal(echo.headers.authorization, `Bearer ${A.placeholder}`);
    }
    const odd = await viaTls(w, HOST, { path: "/odd", headers: { authorization: `Bearer ${A.placeholder}` } });
    assert.equal(odd.status, 502);
    assert.ok(!odd.body.includes("unreadable"));
    await settle(w, 3);
    const ev = w.records.at(-1)!;
    assert.equal(ev.blocked, "encoding");
    assert.equal(ev.status, 502);
    assert.equal(w.records.filter((r) => r.blocked === "encoding").length, 1, "ein Ereignis, nicht zwei");
    assert.match(egressLine(ev), /^blockiert: GET api\.egress\.test\/odd \(Antwort in unbekannter Kodierung\)$/);
    // A redirect goes back as it came: the proxy follows none
    const moved = await viaTls(w, HOST, { path: "/redirect" });
    assert.equal(moved.status, 302);
    assert.equal(moved.headers.location, "https://evil.other.test/stolen");
    assertNoLeak(w);
  } finally {
    await done(w);
  }
});

test("Proxy: ein Strom (SSE) fließt weiter, und ein über zwei Stücke geteilter Wert kommt als Platzhalter an", async () => {
  const w = await world();
  try {
    const res = await viaTls(w, HOST, { path: "/sse", headers: { authorization: `Bearer ${A.placeholder}`, accept: "text/event-stream" } });
    assert.equal(res.status, 200);
    assert.equal(res.body, `data: first ${A.placeholder}\n\ndata: second\n\n`);
    // The first event came whole before the second was even written
    const firstDone = res.chunks.find((c) => c.text.includes(`${A.placeholder.slice(-6)}\n\n`))!;
    const second = res.chunks.find((c) => c.text.includes("data: second"))!;
    assert.ok(second.at - firstDone.at >= 120, `gestreamt: ${firstDone.at} ms, dann ${second.at} ms`);
    assert.ok(res.chunks.every((c) => !c.text.includes(SECRET_A.slice(0, 12))), "kein Teil des Werts");
    assertNoLeak(w);
  } finally {
    await done(w);
  }
});

test("Proxy: ein anderer Host im Host-Header oder in der absoluten Form wird abgewiesen, ein anderer TLS-Name auch", async () => {
  const w = await world();
  try {
    seen.length = 0;
    const other = await viaTls(w, HOST, { path: "/echo", headers: { authorization: `Bearer ${A.placeholder}` }, hostHeader: "evil.other.test" });
    assert.equal(other.status, 403);
    const absolute = await viaTls(w, HOST, { path: "https://evil.other.test/echo", headers: { authorization: `Bearer ${A.placeholder}` } });
    assert.equal(absolute.status, 403);
    const port = await viaTls(w, HOST, { path: "/echo", hostHeader: `${HOST}:8443` });
    assert.equal(port.status, 403);
    assert.equal(seen.length, 0, "nichts ging hinaus");
    await settle(w, 3);
    assert.deepEqual(
      w.records.map((r) => [r.blocked, r.status]),
      [
        ["host_mismatch", 403],
        ["host_mismatch", 403],
        ["host_mismatch", 403],
      ],
    );
    // TLS for another name than the CONNECT's host
    const c = await connectTo(w, `${HOST}:443`);
    await assert.rejects(openTls(c.socket, BEYOND));
    await settle(w, 4);
    assert.equal(w.records.at(-1)!.blocked, "sni_mismatch");
    assertNoLeak(w);
  } finally {
    await done(w);
  }
});

test("Proxy: 403 mit Ereignis für einen nicht erlaubten Host, eine IP, einen anderen Port und eine interne Adresse", async () => {
  const w = await world();
  try {
    const cases: Array<[string, string]> = [
      ["evil.other.test:443", "not_allowed"],
      ["127.0.0.1:443", "ip_literal"],
      ["[::1]:443", "ip_literal"],
      [`${HOST}:8443`, "port"],
      [`${INTERNAL}:443`, "internal_address"],
      [`${LOOP}:443`, "internal_address"],
      ["*.egress.test:443", "not_allowed"],
    ];
    for (const [target, reason] of cases) {
      const r = await connectTo(w, target);
      assert.equal(r.status, 403, target);
      assert.match(r.text, /Ergando-Egress/);
    }
    await settle(w, cases.length);
    assert.deepEqual(
      w.records.map((r) => r.blocked),
      cases.map(([, reason]) => reason),
    );
    assert.ok(w.records.every((r) => r.status === 403));
    assert.equal(egressLine(w.records[0]!), "blockiert: evil.other.test (nicht erlaubt)");
    assert.equal(egressLine(w.records[3]!), "blockiert: api.egress.test:8443 (Port nicht erlaubt 8443)");
    // One line per blocked access in the core's log
    assert.equal(logLines.filter((l) => l.includes("blockiert") && l.includes("evil.other.test")).length >= 1, true);
    // Plain http: the same rules, and port 80 only
    const n = w.records.length;
    assert.equal((await plainAsk(w, "http://evil.other.test/x")).status, 403);
    assert.equal((await plainAsk(w, `http://${PLAIN_HOST}:8080/x`)).status, 403);
    assert.equal((await plainAsk(w, "http://10.0.0.1/x")).status, 403);
    await settle(w, n + 3);
    assert.deepEqual(
      w.records.slice(n).map((r) => [r.kind, r.blocked]),
      [
        ["http", "not_allowed"],
        ["http", "port"],
        ["http", "ip_literal"],
      ],
    );
    // A name that does not resolve: an error, not a block; one that takes too long, the same
    assert.equal((await connectTo(w, "nowhere.plain.test:443")).status, 502);
    assert.equal((await connectTo(w, `${SLOW}:443`)).status, 502);
    await settle(w, n + 5);
    assert.match(w.records.at(-1)!.error ?? "", /keine Antwort des Namensdienstes/);
    // Also as codes with their parameters, for the web UI's language
    const nowhere = w.records.find((r) => r.host === "nowhere.plain.test");
    assert.equal(nowhere?.error_code, "unresolvable");
    assert.deepEqual(nowhere?.error_params, { host: "nowhere.plain.test", detail: "ENOTFOUND" });
    const slow = w.records.find((r) => r.host === SLOW);
    assert.equal(slow?.error_code, "dns_timeout");
    assert.deepEqual(slow?.error_params, { host: SLOW, seconds: 0.3 });
    assertNoLeak(w);
  } finally {
    await done(w);
  }
});

test("Proxy: über http:// wird nichts eingesetzt, ein bekannter Wert aber aus der Antwort genommen", async () => {
  const w = await world();
  try {
    seen.length = 0;
    const res = await plainAsk(w, `http://${PLAIN_HOST}/echo`, { authorization: `Bearer ${B.placeholder}` });
    assert.equal(res.status, 200);
    assert.equal(seen.at(-1)!.headers.authorization, `Bearer ${B.placeholder}`, "nie über http://");
    assert.equal(seen.at(-1)!.headers["proxy-authorization"], undefined);
    const knows = await plainAsk(w, `http://${PLAIN_HOST}/knows`);
    assert.equal(knows.body, `value=${B.placeholder}`);
    await settle(w, 2);
    assert.deepEqual(w.records[0]!.kept, ["plain_http"]);
    assert.match(egressLine(w.records[0]!), /^GET plain\.egress\.test\/echo → 200 · Platzhalter über http:\/\/ nicht ersetzt \(nur HTTPS\)$/);
    assertNoLeak(w);
  } finally {
    await done(w);
  }
});

test("Proxy: 407 ohne Token, mit falschem Token und mit dem Token eines beendeten Laufs; nie mit dem Token im Log", async () => {
  const w = await world();
  try {
    const before = w.records.length;
    assert.equal((await connectTo(w, `${HOST}:443`, null)).status, 407);
    assert.equal((await connectTo(w, `${HOST}:443`, basic(w.lease.runId, "f".repeat(48)))).status, 407);
    assert.equal((await connectTo(w, `${HOST}:443`, basic("0192f000-0000-7000-8000-00000000ffff", w.lease.token))).status, 407, "das Token eines anderen Laufs");
    assert.equal((await connectTo(w, `${HOST}:443`, "Bearer x")).status, 407);
    assert.equal((await plainAsk(w, `http://${PLAIN_HOST}/echo`, {}, null)).status, 407);
    // A run that ended: its token is gone, and what it had open ends
    const ended = w.proxy.open({ runId: "0192f000-0000-7000-8000-000000000002", rules: async () => w.rules, record: () => undefined });
    const auth = basic(ended.runId, ended.token);
    const open = await connectTo(w, `${HOST}:443`, auth);
    assert.equal(open.status, 200);
    const tls = await openTls(open.socket, HOST);
    // Not events.once: it rejects on an 'error' before 'close', and ending the run may reset the connection
    const closed = new Promise<void>((resolve) => {
      tls.on("error", () => undefined); // ending the run resets the tunnel; only the close matters here
      tls.once("close", () => resolve());
    });
    await ended.close();
    await closed;
    assert.equal((await connectTo(w, `${HOST}:443`, auth)).status, 407);
    assert.equal(w.records.length, before, "ohne Lauf kein Ereignis");
    assert.ok(logLines.every((l) => !l.includes(ended.token)));
    assert.ok(answers.every((a) => !a.includes(ended.token)));
    assertNoLeak(w);
  } finally {
    await done(w);
  }
});

test("Proxy: höchstens so viele Verbindungen je Lauf und insgesamt; ein Upgrade (WebSocket) mit Werten wird abgewiesen", async () => {
  const w = await world({ limits: { perRun: 2, total: 3 } });
  try {
    const held: Socket[] = [];
    for (let i = 0; i < 2; i++) {
      const c = await connectTo(w, `${TUNNEL_HOST}:443`);
      assert.equal(c.status, 200);
      held.push(c.socket);
    }
    const third = await connectTo(w, `${TUNNEL_HOST}:443`);
    assert.equal(third.status, 429);
    // Another run still gets one, up to the total
    const other = w.proxy.open({ runId: "0192f000-0000-7000-8000-000000000003", rules: async () => w.rules, record: () => undefined });
    const auth = basic(other.runId, other.token);
    const one = await connectTo(w, `${TUNNEL_HOST}:443`, auth);
    assert.equal(one.status, 200);
    held.push(one.socket);
    assert.equal((await connectTo(w, `${TUNNEL_HOST}:443`, auth)).status, 429, "alle zusammen");
    for (const s of held) s.destroy();
    await other.close();
    for (let i = 0; i < 100 && (await connectTo(w, `${TUNNEL_HOST}:443`)).status !== 200; i++) await sleep(10);
    await settle(w, 3);
    assert.ok(w.records.some((r) => r.blocked === "limit" && r.status === 429));
    // An Upgrade on a connection the proxy opened: refused, it would carry values unread
    const c = await connectTo(w, `${HOST}:443`);
    const tls = await openTls(c.socket, HOST);
    const up = await ask(tls, { path: "/socket", host: HOST, headers: { connection: "Upgrade", upgrade: "websocket", authorization: `Bearer ${A.placeholder}` } });
    tls.destroy();
    assert.equal(up.status, 501);
    for (let i = 0; i < 50 && !w.records.some((r) => r.blocked === "upgrade"); i++) await sleep(10);
    assert.ok(w.records.some((r) => r.blocked === "upgrade"));
    assertNoLeak(w);
  } finally {
    await done(w);
  }
});

test("Proxy: ein entzogener Host gilt bei der nächsten Anfrage; ohne CA nur Tunnel, und das Ereignis sagt warum", async () => {
  const w = await world();
  try {
    const c = await connectTo(w, `${HOST}:443`);
    const tls = await openTls(c.socket, HOST);
    const agent = keeping(tls);
    const first = await ask(agent, { path: "/echo", host: HOST });
    assert.equal(first.status, 200);
    w.rules.allowHosts = ["*.plain.test"];
    const second = await ask(agent, { path: "/echo", host: HOST });
    assert.equal(second.status, 403);
    agent.destroy();
    tls.destroy();
    await settle(w, 2);
    assert.equal(w.records.at(-1)!.blocked, "not_allowed");
  } finally {
    await done(w);
  }
  const bare = await world({ ca: false });
  try {
    seen.length = 0;
    const c = await connectTo(bare, `${HOST}:443`);
    assert.equal(c.status, 200);
    const tls = await openTls(c.socket, HOST);
    assert.match(String(tls.getPeerCertificate().issuer.CN), /^Upstream Test CA/);
    await ask(tls, { path: "/echo", host: HOST, headers: { authorization: `Bearer ${A.placeholder}` } });
    tls.destroy();
    assert.equal(seen.at(-1)!.headers.authorization, `Bearer ${A.placeholder}`);
    for (let i = 0; i < 50 && bare.records.length === 0; i++) await sleep(10);
    const ev = bare.records[0]!;
    assert.equal(ev.kind, "tunnel");
    assert.deepEqual(
      ev.unavailable?.map((u) => u.secret_name),
      ["NOTION_API_KEY", "BODY_KEY"],
    );
    assert.match(egressLine(ev), /NOTION_API_KEY nicht eingesetzt \(keine Egress-CA/);
    assert.deepEqual(ev.unavailable?.map((u) => u.code), ["no_master_key", "no_master_key"]);
    assertNoLeak(bare);
  } finally {
    await done(bare);
  }
});
