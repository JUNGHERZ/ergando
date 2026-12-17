// The small parts of the egress proxy: variable names and
// placeholders, the swap of placeholders and values (also across pieces of a
// stream), the journal of a run's accesses with its most, the token taken out
// of output, the relay, the redacted path, the rows of the run's log, and the
// variables a command with the network allowlist gets.

import { strict as assert } from "node:assert";
import test from "node:test";
import { createServer, connect, type AddressInfo, type Server } from "node:net";
import { Readable } from "node:stream";
import { PLACEHOLDER_RE, newPlaceholder, secretNameProblem } from "./names.js";
import { SwapStream, swapBuffer, swapText } from "./swap.js";
import { EgressJournal, EGRESS_EVENTS_MAX } from "./journal.js";
import { TOKEN_MARK, TokenScrubber, scrubToken } from "./scrub.js";
import { EgressRelay, parseHostPort } from "./relay.js";
import { redactPath } from "./proxy.js";
import { bindEntries, proxyEnv } from "./run.js";
import { egressLine, rowsOf, type SandboxEgressData } from "../core/run-log.js";
import { EGRESS_CA_BUNDLE, EGRESS_CA_FILE, sandboxIdOf } from "../sandbox/types.js";

test("Variablennamen: Großbuchstaben, Ziffern, Unterstriche; was Ergando, Shell, Lader oder TLS steuert, ist vergeben", () => {
  for (const ok of ["NOTION_API_KEY", "GITHUB_TOKEN", "_X", "A", "OPENAI_API_KEY", "MY_PROXYISH", "X".repeat(128)]) assert.equal(secretNameProblem(ok), null, ok);
  for (const bad of ["", "notion_key", "1KEY", "KEY-1", "KEY 1", "KÉY", "X".repeat(129)]) assert.equal(secretNameProblem(bad), "format", bad);
  for (const taken of [
    "PATH",
    "HOME",
    "LD_PRELOAD",
    "LC_ALL",
    "NODE_OPTIONS",
    "NODE_EXTRA_CA_CERTS",
    "NODE_USE_ENV_PROXY",
    "PYTHONPATH",
    "SSL_CERT_FILE",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    "GIT_SSL_CAINFO",
    "PIP_CERT",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "RUN_ID",
    "OUTPUT_DIR",
    "ERGANDO_MASTER_KEY",
    "BASH_ENV",
  ]) {
    assert.equal(secretNameProblem(taken), "reserved", taken);
  }
});

test("Ein Platzhalter: ergando_ph_ und 26 Zeichen Base32, jedes Mal ein anderer", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const p = newPlaceholder();
    assert.match(p, PLACEHOLDER_RE);
    seen.add(p);
  }
  assert.equal(seen.size, 200);
});

test("Tausch in Text und Bytes: jede Stelle, der früheste Treffer zuerst", () => {
  const swaps = [
    { from: "ergando_ph_aaaa", to: "VALUE-A" },
    { from: "ergando_ph_bbbb", to: "VALUE-B" },
  ];
  const t = swapText("Bearer ergando_ph_aaaa, again ergando_ph_aaaa", swaps);
  assert.equal(t.text, "Bearer VALUE-A, again VALUE-A");
  assert.deepEqual([...t.hit], [0]);
  const b = swapBuffer(Buffer.from("x ergando_ph_bbbb y ergando_ph_aaaa"), swaps.map((s) => ({ from: Buffer.from(s.from), to: Buffer.from(s.to) })));
  assert.equal(b.data.toString(), "x VALUE-B y VALUE-A");
  assert.deepEqual([...b.hit].sort(), [0, 1]);
  assert.equal(swapText("nothing here", swaps).hit.size, 0);
});

async function through(stream: SwapStream, pieces: string[]): Promise<string[]> {
  const out: string[] = [];
  stream.on("data", (c: Buffer) => out.push(c.toString()));
  await new Promise<void>((resolve, reject) => {
    Readable.from(pieces.map((p) => Buffer.from(p)))
      .pipe(stream)
      .on("finish", resolve)
      .on("error", reject);
  });
  await new Promise((r) => setImmediate(r));
  return out;
}

test("Der Strom tauscht auch über Stücke hinweg und hält nur zurück, was ein Wert sein könnte (SSE)", async () => {
  const secret = "sk-live-0123456789abcdef";
  const ph = "ergando_ph_cccccccccccccccccccccccccc";
  // The value split over three pieces: it never leaves whole or in part
  const s1 = new SwapStream([{ from: secret, to: ph }]);
  const out1 = await through(s1, ["data: key=sk-li", "ve-0123456", "789abcdef\n\n", "data: next\n\n"]);
  const all = out1.join("");
  assert.equal(all, `data: key=${ph}\n\ndata: next\n\n`);
  assert.ok(out1.every((piece) => !piece.includes("sk-li") || piece.includes(ph)), "kein Teil des Werts geht vorher hinaus");
  assert.equal(s1.replaced, true);
  // An event that does not end in the start of a value goes on at once, piece by piece
  const s2 = new SwapStream([{ from: secret, to: ph }]);
  const out2 = await through(s2, ["data: one\n\n", "data: two\n\n"]);
  assert.deepEqual(out2, ["data: one\n\n", "data: two\n\n"]);
  // What only looked like a start goes out at the end
  const s3 = new SwapStream([{ from: secret, to: ph }]);
  assert.equal((await through(s3, ["tail sk-li"])).join(""), "tail sk-li");
});

test("Das Journal eines Laufs: höchstens 500 einzeln, dann eine Zusammenfassung; Hinweise zählen immer", () => {
  const j = new EgressJournal(3, 1);
  j.push({ kind: "tunnel", host: "a.example.com" });
  j.push({ kind: "tunnel", host: "b.example.com" });
  j.push({ kind: "tunnel", host: "c.example.com", blocked: "not_allowed" });
  j.push({ kind: "tunnel", host: "d.example.com" });
  j.push({ kind: "shadowed", secret_name: "K", vault: "a", shadowed: ["b"] });
  assert.deepEqual(
    j.drain().map((r) => r.host ?? r.kind),
    ["a.example.com", "b.example.com", "shadowed"],
  );
  assert.deepEqual(j.final(), [{ kind: "summary", dropped: 2, dropped_blocked: 1 }]);
  assert.deepEqual(j.final(), []);
  assert.equal(EGRESS_EVENTS_MAX, 500);
});

test("Das Token verschwindet aus der Ausgabe, auch geteilt über zwei Stücke oder am Anfang abgeschnitten", () => {
  const token = "0123456789abcdef0123456789abcdef0123456789abcdef";
  assert.equal(scrubToken(`HTTPS_PROXY=http://run-x:${token}@host:3128`, token), `HTTPS_PROXY=http://run-x:${TOKEN_MARK}@host:3128`);
  assert.equal(scrubToken(`${token.slice(-20)}@host:3128`, token), `${TOKEN_MARK}@host:3128`);
  assert.equal(scrubToken("nothing", token), "nothing");
  assert.equal(scrubToken("abc", null), "abc");
  const s = new TokenScrubber();
  const a = s.push(`proxy=http://run-x:${token.slice(0, 10)}`, token);
  const b = s.push(`${token.slice(10)}@host`, token);
  const rest = s.end();
  assert.equal(a + b + rest, `proxy=http://run-x:${TOKEN_MARK}@host`);
  assert.ok(!a.includes(token.slice(0, 10)), "der Anfang des Tokens wartet");
  // Without a token everything goes on at once
  const n = new TokenScrubber();
  assert.equal(n.push("abc", null), "abc");
});

test("Der Pfad im Protokoll: die Werte der Query fallen weg", () => {
  assert.equal(redactPath("/v1/pages?api_key=secret&limit=10&flag"), "/v1/pages?api_key=…&limit=…&flag");
  assert.equal(redactPath("/plain"), "/plain");
  assert.equal(redactPath(`/x?${"k=v&".repeat(40)}`).split("&").length, 20);
});

test("Zeilen im Protokoll: Zugriff mit eingesetztem Wert, Sperre, Tunnel, Zusammenfassung, verdeckter Eintrag", () => {
  const lines = (d: SandboxEgressData): string => egressLine(d);
  assert.equal(lines({ kind: "https", host: "api.example.com", port: 443, method: "GET", path: "/v1/pages", status: 200, substituted: ["NOTION_API_KEY"] }), "GET api.example.com/v1/pages → 200 · NOTION_API_KEY eingesetzt");
  assert.equal(lines({ kind: "tunnel", host: "evil.example.com", port: 443, blocked: "not_allowed", status: 403 }), "blockiert: evil.example.com (nicht erlaubt)");
  assert.equal(lines({ kind: "tunnel", host: "api.example.com", port: 8443, blocked: "port" }), "blockiert: api.example.com:8443 (Port nicht erlaubt 8443)");
  assert.equal(lines({ kind: "tunnel", host: "files.example.com", port: 443, bytes_out: 512, bytes_in: 4096 }), "Tunnel files.example.com · 512 B hin, 4 KB zurück");
  assert.equal(
    lines({ kind: "https", host: "api.example.com", method: "POST", path: "/x", status: 201, kept: ["body_encoded"], unavailable: [{ secret_name: "K2", reason: "kein Wert gesetzt" }] }),
    "POST api.example.com/x → 201 · Platzhalter im komprimierten Body nicht ersetzt · K2 nicht eingesetzt (kein Wert gesetzt)",
  );
  assert.equal(lines({ kind: "summary", dropped: 12, dropped_blocked: 2 }), "weitere 12 Zugriffe nicht einzeln protokolliert (davon 2 blockiert)");
  assert.equal(lines({ kind: "shadowed", secret_name: "KEY", vault: "a", shadowed: ["b", "c"] }), "KEY aus Tresor a; verdeckt: b, c");
  const [row] = rowsOf({ seq: 3, ts: "2026-12-10T10:00:00.000Z", thread_id: "t1", type: "sandbox.egress", data: { kind: "tunnel", host: "evil.example.com", blocked: "not_allowed", status: 403 } });
  assert.equal(row?.tool, "sandbox.egress");
  assert.equal(row?.status, "error");
  assert.equal(row?.policy, true);
});

test("Einträge eines Laufs: der erste Tresor in der Reihenfolge des Agenten gewinnt, die anderen sind verdeckt", () => {
  const e = (vault: string, name: string, secret_name: string): Parameters<typeof bindEntries>[0][number] => ({
    vault,
    name,
    secret_name,
    placeholder: `ergando_ph_${vault}${name}`,
    allowed_hosts: ["api.example.com"],
    injection_location: { header: true, body: false },
    set: true,
  });
  const bound = bindEntries([e("a", "k1", "KEY"), e("a", "k2", "OTHER"), e("b", "k1", "KEY"), e("c", "x", "KEY")]);
  assert.deepEqual(
    bound.active.map((x) => `${x.vault}/${x.name}`),
    ["a/k1", "a/k2"],
  );
  assert.deepEqual(bound.shadowed, [{ secret_name: "KEY", vault: "a", shadowed: ["b", "c"] }]);
});

test("Variablen eines Befehls mit allowlist: Proxy in beiden Schreibweisen, NO_PROXY, Node, und die CA nur mit CA", () => {
  const env = proxyEnv("http://run-r:t@10.0.0.1:3128", true);
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) assert.equal(env[k], "http://run-r:t@10.0.0.1:3128");
  assert.equal(env.NO_PROXY, "localhost,127.0.0.1,::1");
  assert.equal(env.NODE_USE_ENV_PROXY, "1");
  assert.equal(env.NODE_OPTIONS, "--disable-warning=UNDICI-EHPA", "no warning about the experimental proxy agent on every command");
  assert.equal(env.NODE_EXTRA_CA_CERTS, EGRESS_CA_FILE);
  for (const k of ["SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO", "PIP_CERT"]) assert.equal(env[k], EGRESS_CA_BUNDLE);
  const bare = proxyEnv("http://run-r:t@10.0.0.1:3128", false);
  assert.equal(bare.NODE_EXTRA_CA_CERTS, undefined);
  assert.equal(bare.SSL_CERT_FILE, undefined);
  // A sandbox of its own for an agent with allowlist
  assert.equal(sandboxIdOf("agent", "abrufer", "r1", "allowlist"), "agent-abrufer--egress");
  assert.equal(sandboxIdOf("agent", "abrufer", "r1", "public"), "agent-abrufer--net");
});

async function echoServer(): Promise<{ server: Server; port: number }> {
  const server = createServer((s) => s.pipe(s));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

test("Das Relais reicht Bytes durch und sonst nichts; ohne Ziel kein Relais", async () => {
  assert.deepEqual(parseHostPort("core:8790"), { host: "core", port: 8790 });
  assert.deepEqual(parseHostPort("[::1]:3128"), { host: "::1", port: 3128 });
  assert.equal(parseHostPort("core"), null);
  assert.equal(parseHostPort("core:0"), null);
  assert.equal(parseHostPort("http://core:8790"), null);
  assert.throws(() => new EgressRelay({ host: "127.0.0.1", port: 0, upstream: "nothing" }));
  const echo = await echoServer();
  const relay = new EgressRelay({ host: "127.0.0.1", port: 0, upstream: `127.0.0.1:${echo.port}` });
  // Port 0: the relay picks one; its address comes from the listening server
  await relay.start();
  try {
    assert.equal(relay.listening, true);
    const port = (relay as unknown as { server: Server }).server.address() as AddressInfo;
    const got = await new Promise<string>((resolve, reject) => {
      const c = connect(port.port, "127.0.0.1", () => c.end("hallo relais"));
      let data = "";
      c.on("data", (d) => (data += d.toString()));
      c.on("end", () => resolve(data));
      c.on("error", reject);
    });
    assert.equal(got, "hallo relais");
  } finally {
    await relay.close();
    echo.server.close();
  }
  assert.equal(relay.listening, false);
});
