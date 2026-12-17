// Ergando's MCP client against a small external server with its own
// authorization server: the login through the one-time link
// with dynamic registration, PKCE and resource; what real authorization
// servers do (no expires_in, rotating refresh tokens) and how they fail (a
// refused refresh token, a wrong iss, a metadata issuer other than the one
// asked, no S256); two renewals at once that must not cross; a fixed key from
// the vault; the guards of every request; the old HTTP+SSE transport; a
// server with sessions and answers as event streams, as hosted servers are.
// No token ever stands in the database in clear or in a log line.

import { strict as assert } from "node:assert";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Db } from "mongodb";
import { makeMongoTestStore } from "../testing/store.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { SecretBox } from "../core/secret-box.js";
import { VaultStore } from "../core/vault.js";
import { ToolRegistry } from "../tools/registry.js";
import { SaidError } from "../i18n/said.js";
import { McpService, type McpServiceDeps } from "./service.js";
import { McpNeedsHuman } from "./errors.js";
import { McpFetchError, guardedFetch } from "./fetch.js";
import { entryRefOf } from "./oauth-entry.js";
import { followLogin, startFakeMcp, type FakeAsOptions, type FakeMcp } from "../testing/mcp-fake.js";
import type { McpAuth, McpServer } from "./store.js";

const KEY = randomBytes(32);
const PUBLIC = "http://127.0.0.1:8";

async function env(over: Partial<McpServiceDeps> = {}) {
  const t = await makeMongoTestStore();
  const { db } = (t.store as MongoStateStore).connection();
  const box = new SecretBox(KEY);
  const vault = new VaultStore(db, box);
  await vault.init();
  await vault.createVault({ name: "anbindungen", by: "Test" });
  const logs: string[] = [];
  const make = async (o: Partial<McpServiceDeps> = {}): Promise<McpService> => {
    const svc = new McpService({
      db,
      box,
      registry: new ToolRegistry(),
      vault,
      allowLocal: true,
      publicUrl: () => PUBLIC,
      owner: `test-${randomBytes(3).toString("hex")}`,
      log: (l) => logs.push(l),
      ...over,
      ...o,
    });
    await svc.init();
    return svc;
  };
  const svc = await make();
  return { t, db, box, vault, svc, logs, make, cleanup: () => t.cleanup() };
}

async function addServer(svc: McpService, name: string, url: string, auth: McpAuth): Promise<McpServer> {
  const now = new Date().toISOString();
  assert.ok(await svc.servers.create({ name, url, auth, enabled: true, timeout_s: 30, created_at: now, created_by: "Test", updated_at: now, updated_by: "Test" }));
  return (await svc.servers.get(name))!;
}

const oauth = (name: string): McpAuth => ({ type: "oauth", credential: `\${vault:anbindungen/mcp-${name}}` });

/** The key of the last login link */
let lastKey = "";

/** Signs in as a human does: the link opened, the authorization server's answer brought back */
async function login(svc: McpService, server: McpServer, publicUrl = PUBLIC): Promise<Awaited<ReturnType<McpService["logins"]["callback"]>>> {
  const started = await svc.logins.start(server, "Start-Token");
  assert.ok(started.link.startsWith(`${publicUrl}/oauth/mcp-login/`), started.link);
  lastKey = started.link.split("/").pop() ?? "";
  const query = await followLogin(started.link, (k) => svc.logins.open(k));
  return svc.logins.callback(query);
}

/** Everything the database holds, as text */
async function everything(db: Db): Promise<string> {
  const out: string[] = [];
  for (const c of await db.listCollections().toArray()) out.push(JSON.stringify(await db.collection(c.name).find({}).toArray()));
  return out.join("\n");
}

/** No token of the fake authorization server anywhere in these texts */
function noToken(fake: FakeMcp, texts: string[]): void {
  const secrets = [...fake.as.access.keys(), ...fake.as.currentRefresh];
  assert.ok(secrets.length > 0);
  for (const text of texts) for (const s of secrets) assert.ok(!text.includes(s), `ein Token steht im Klartext: …${s.slice(-6)}`);
}

const searchTool = {
  name: "suchen",
  description: "Sucht Seiten.",
  inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
  annotations: { readOnlyHint: true },
  run: (args: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: `Treffer für ${String(args.q)}` }] }),
};

test("MCP-Client: Anmeldung mit dynamischer Registrierung, PKCE und resource, ohne expires_in; Test, Anheften, Aufruf; kein Token im Klartext", async () => {
  const fake = await startFakeMcp({ as: { expiresIn: null }, tools: [searchTool] });
  const e = await env();
  try {
    let server = await addServer(e.svc, "fremd", fake.url, oauth("fremd"));
    // Before the login: the call needs a human
    await assert.rejects(e.svc.connections.call("lauf-0", server, "suchen", { q: "x" }), (err: unknown) => err instanceof McpNeedsHuman && /Anmeldung/.test(err.message));
    assert.equal((await e.svc.login(server))?.state, "needs_login");

    const done = await login(e.svc, server);
    assert.deepEqual(done, { ok: true, server: "fremd" });
    // Registered as a public client with the callback, asked with PKCE (S256) and the resource
    assert.equal(fake.as.registered.length, 1);
    assert.equal(fake.as.registered[0]?.token_endpoint_auth_method, "none");
    assert.deepEqual(fake.as.registered[0]?.redirect_uris, [`${PUBLIC}/oauth/mcp-callback`]);
    const asked = fake.as.authorizations[0]!;
    assert.equal(asked.code_challenge_method, "S256");
    assert.equal(asked.resource, fake.url);
    assert.equal(asked.scope, "lesen schreiben", "ohne scope am Server: die scopes_supported der Ressource");
    assert.deepEqual(
      fake.as.tokenRequests.map((r) => [r.grant_type, r.resource]),
      [["authorization_code", fake.url]],
    );
    const view = await e.svc.login(server);
    assert.equal(view?.state, "ok");
    assert.equal(view?.registration, "dcr");
    assert.equal(view?.expires_at, undefined, "ohne expires_in kein Ablauf");
    assert.equal(view?.issuer, fake.origin);
    // The vault lists the entry with its state, never a token
    const rows = await e.vault.listCredentials("anbindungen");
    const row = rows.find((r) => r.name === "mcp-fremd");
    assert.equal(row?.type, "mcp_oauth");
    assert.equal(row?.oauth?.state, "ok");
    assert.equal(row?.oauth?.server, "fremd");
    // Not opened through the vault's own ways, not set by hand
    await assert.rejects(e.vault.resolve("anbindungen", "mcp-fremd"), /mcp_oauth/);
    await assert.rejects(e.vault.setCredential({ vault: "anbindungen", name: "mcp-fremd", value: "x".repeat(20), by: "Test" }), /mcp_oauth/);

    // The link works once only; an unknown one is unknown
    assert.deepEqual(await e.svc.logins.open(lastKey), { problem: "used" });
    assert.deepEqual(await e.svc.logins.open("x".repeat(43)), { problem: "unknown" });

    const tested = await e.svc.test(server);
    assert.equal(tested.ok, true);
    if (!tested.ok) return;
    assert.deepEqual(tested.diff, { added: ["suchen"], changed: [], removed: [] });
    assert.equal(tested.server_info?.name, "fake-mcp");
    assert.ok(tested.protocol_version);
    const pinned = await e.svc.pin(server, "Start-Token", tested.live_hash);
    assert.ok("server" in pinned);
    server = (await e.svc.servers.get("fremd"))!;
    const result = await e.svc.connections.call("lauf-1", server, "suchen", { q: "Rechnung" });
    assert.deepEqual(result.content, [{ type: "text", text: "Treffer für Rechnung" }]);
    assert.ok(fake.calls[0]?.authorization?.startsWith("Bearer fake-at-"));
    assert.equal(e.svc.connections.open(), 1, "die Verbindung des Laufs bleibt offen");
    await e.svc.release("lauf-1");
    assert.equal(e.svc.connections.open(), 0);

    noToken(fake, [await everything(e.db), e.logs.join("\n"), JSON.stringify(rows), JSON.stringify(view)]);
  } finally {
    await e.cleanup();
    await fake.close();
  }
});

test("MCP-Client: ein abgelehnter Refresh-Token (invalid_grant) beendet die Anmeldung: needs_login, ein Mensch ist gefragt, kein Token bleibt", async () => {
  const as: FakeAsOptions = { expiresIn: 30 };
  let clock = Date.now();
  const fake = await startFakeMcp({ as, tools: [searchTool], clock: () => clock });
  const e = await env({ now: () => clock });
  try {
    const server = await addServer(e.svc, "fremd", fake.url, oauth("fremd"));
    assert.equal((await login(e.svc, server)).ok, true);
    // 20 of the token's 30 seconds gone, within half its life: renewed before the call, and the authorization server refuses
    clock += 20_000;
    as.refuseRefresh = true;
    await assert.rejects(e.svc.connections.call("lauf-1", server, "suchen", { q: "x" }), (err: unknown) => err instanceof McpNeedsHuman && /invalid_grant/.test(err.message) && /neu an/.test(err.message));
    const view = await e.svc.login(server);
    assert.equal(view?.state, "needs_login");
    assert.match(view?.error ?? "", /invalid_grant/);
    const entry = await e.svc.entries.read(entryRefOf("${vault:anbindungen/mcp-fremd}")!);
    assert.equal(entry.value.tokens, undefined, "die Tokens sind gelöscht");
    assert.ok(entry.value.client, "der registrierte Client bleibt für die nächste Anmeldung");
    assert.ok(e.logs.some((l) => /Erneuerung abgelehnt \(invalid_grant\)/.test(l)));
    noToken(fake, [await everything(e.db), e.logs.join("\n")]);
    // A new login with the same client works again
    as.refuseRefresh = false;
    as.expiresIn = 3600;
    assert.equal((await login(e.svc, server)).ok, true);
    assert.equal(fake.as.registered.length, 1, "kein zweites Mal registriert");
    assert.deepEqual((await e.svc.connections.call("lauf-2", server, "suchen", { q: "y" })).content, [{ type: "text", text: "Treffer für y" }]);
    await e.svc.release("lauf-2");
  } finally {
    await e.cleanup();
    await fake.close();
  }
});

test("MCP-Client: falsches iss in der Antwort speichert nichts; ein fremder Issuer in den Metadaten und fehlendes S256 brechen ab", async () => {
  const wrongIss = await startFakeMcp({ as: { iss: "wrong" }, tools: [searchTool] });
  const otherIssuer = await startFakeMcp({ as: { metadataIssuer: "https://anders.example" }, tools: [searchTool] });
  const noPkce = await startFakeMcp({ as: { pkce: ["plain"] }, tools: [searchTool] });
  const e = await env();
  try {
    const a = await addServer(e.svc, "iss", wrongIss.url, oauth("iss"));
    assert.deepEqual(await login(e.svc, a), { ok: false, problem: "iss", server: "iss" });
    assert.equal(wrongIss.as.tokenRequests.length, 0, "der Code wurde nicht eingetauscht");
    assert.equal((await e.svc.login(a))?.state, "needs_login");

    const b = await addServer(e.svc, "issuer", otherIssuer.url, oauth("issuer"));
    await assert.rejects(e.svc.logins.start(b, "Start-Token"), (err: unknown) => err instanceof SaidError && /anderen Issuer/.test(err.message) && /anders\.example/.test(err.message));
    assert.equal(otherIssuer.as.registered.length, 0, "dort registriert sich Ergando nicht");

    const c = await addServer(e.svc, "pkce", noPkce.url, oauth("pkce"));
    await assert.rejects(e.svc.logins.start(c, "Start-Token"), (err: unknown) => err instanceof SaidError && /S256/.test(err.message));
  } finally {
    await e.cleanup();
    await Promise.all([wrongIss.close(), otherIssuer.close(), noPkce.close()]);
  }
});

test("MCP-Client: zwei Läufe und ein zweiter Prozess brauchen zugleich ein neues Token: eine Erneuerung, alle gehen durch, der neueste Refresh-Token bleibt", async () => {
  const as: FakeAsOptions = { expiresIn: 30, tokenDelayMs: 400 };
  let clock = Date.now();
  const fake = await startFakeMcp({ as, tools: [searchTool], clock: () => clock });
  const e = await env({ now: () => clock });
  try {
    const server = await addServer(e.svc, "fremd", fake.url, oauth("fremd"));
    assert.equal((await login(e.svc, server)).ok, true);
    as.expiresIn = 3600;
    // 20 of the token's 30 seconds gone, within half its life: the next calls renew it first
    clock += 20_000;
    // Another process on the same database: its own connection and owner
    const other = await e.t.reopen();
    const second = await e.make({ db: (other as MongoStateStore).connection().db });
    const results = await Promise.all([
      e.svc.connections.call("lauf-a", server, "suchen", { q: "a" }),
      e.svc.connections.call("lauf-b", server, "suchen", { q: "b" }),
      second.connections.call("lauf-c", server, "suchen", { q: "c" }),
    ]);
    assert.deepEqual(
      results.map((r) => (r.content as Array<{ text: string }>)[0]?.text),
      ["Treffer für a", "Treffer für b", "Treffer für c"],
    );
    assert.equal(fake.as.tokenRequests.filter((r) => r.grant_type === "refresh_token").length, 1, "genau eine Erneuerung");
    const entry = await e.svc.entries.read(entryRefOf("${vault:anbindungen/mcp-fremd}")!);
    assert.equal(fake.as.currentRefresh.size, 1);
    assert.equal(entry.value.tokens?.refresh_token, [...fake.as.currentRefresh][0], "der neueste Refresh-Token ist gespeichert");
    assert.equal(entry.meta.lease, undefined, "keine Sperre bleibt zurück");
    await Promise.all([e.svc.connections.closeAll(), second.connections.closeAll()]);
  } finally {
    await e.cleanup();
    await fake.close();
  }
});

test("MCP-Client: ein 401 mitten im Lauf erneuert einmal und sendet die Anfrage noch einmal", async () => {
  const fake = await startFakeMcp({ tools: [searchTool] });
  const e = await env();
  try {
    const server = await addServer(e.svc, "fremd", fake.url, oauth("fremd"));
    assert.equal((await login(e.svc, server)).ok, true);
    assert.equal((await e.svc.connections.call("lauf-1", server, "suchen", { q: "eins" })).isError, undefined);
    // The authorization server ends the token early (revoked, or its clock runs ahead)
    const refusedBefore = fake.refusals;
    fake.expireAll();
    const second = await e.svc.connections.call("lauf-1", server, "suchen", { q: "zwei" });
    assert.deepEqual(second.content, [{ type: "text", text: "Treffer für zwei" }]);
    assert.equal(fake.as.tokenRequests.filter((r) => r.grant_type === "refresh_token").length, 1);
    assert.equal(fake.calls.length, 2, "jeder Aufruf genau einmal angekommen");
    assert.equal(fake.refusals - refusedBefore, 1, "einmal abgelehnt, dann mit dem neuen Token angenommen");
    // The server refuses even the renewed token (access revoked there): no loop, a human signs in anew
    fake.refuseAll = true;
    await assert.rejects(e.svc.connections.call("lauf-1", server, "suchen", { q: "drei" }), (err: unknown) => err instanceof McpNeedsHuman && /lehnt auch den erneuerten Zugang ab/.test(err.message));
    assert.equal(fake.as.tokenRequests.filter((r) => r.grant_type === "refresh_token").length, 2, "einmal erneuert, nicht öfter");
    assert.equal(fake.calls.length, 2, "der Aufruf kam nicht an");
    assert.equal((await e.svc.login(server))?.state, "needs_login");
    await e.svc.release("lauf-1");
  } finally {
    await e.cleanup();
    await fake.close();
  }
});

test("MCP-Client: ohne Protected Resource Metadata ist der Server sein eigener Autorisierungsserver; ein Refresh-Token, der nicht wechselt, bleibt und trägt weiter", async () => {
  const fake = await startFakeMcp({ as: { noPrm: true, rotate: false, scope: "lesen" }, tools: [searchTool] });
  const e = await env();
  try {
    const server = await addServer(e.svc, "fremd", fake.url, oauth("fremd"));
    assert.equal((await login(e.svc, server)).ok, true);
    const asked = fake.as.authorizations[0]!;
    assert.equal(asked.resource, fake.url, "ohne Metadaten der Ressource: die Adresse des Servers");
    assert.equal(asked.scope, "lesen", "der scope aus dem WWW-Authenticate");
    assert.equal((await e.svc.login(server))?.issuer, fake.origin);
    const first = [...fake.as.currentRefresh][0]!;
    for (const q of ["eins", "zwei", "drei"]) {
      fake.expireAll();
      const res = await e.svc.connections.call("lauf-1", server, "suchen", { q });
      assert.deepEqual(res.content, [{ type: "text", text: `Treffer für ${q}` }]);
    }
    const refreshes = fake.as.tokenRequests.filter((r) => r.grant_type === "refresh_token");
    assert.equal(refreshes.length, 3, "jedes Mal einmal erneuert");
    assert.ok(
      refreshes.every((r) => r.refresh_token === first && r.resource === fake.url),
      "immer derselbe Refresh-Token, immer mit resource",
    );
    assert.equal((await e.svc.login(server))?.state, "ok");
    noToken(fake, [await everything(e.db), e.logs.join("\n")]);
    await e.svc.release("lauf-1");
  } finally {
    await e.cleanup();
    await fake.close();
  }
});

test("MCP-Client: ein Autorisierungsserver mit Client-Metadaten-Dokumenten: keine Registrierung, die client_id ist Ergandos Adresse", async () => {
  const fake = await startFakeMcp({ as: { cimd: true }, tools: [searchTool] });
  const publicUrl = "https://ergando.example.de";
  const e = await env({ publicUrl: () => publicUrl });
  try {
    const server = await addServer(e.svc, "fremd", fake.url, oauth("fremd"));
    assert.deepEqual(await login(e.svc, server, publicUrl), { ok: true, server: "fremd" });
    assert.equal(fake.as.registered.length, 0);
    assert.equal(fake.as.authorizations[0]?.client_id, `${publicUrl}/oauth/mcp-client.json`);
    assert.equal(fake.as.authorizations[0]?.redirect_uri, `${publicUrl}/oauth/mcp-callback`);
    assert.equal((await e.svc.login(server))?.registration, "cimd");
    assert.deepEqual(e.svc.logins.clientDocument()?.redirect_uris, [`${publicUrl}/oauth/mcp-callback`]);
    assert.deepEqual((await e.svc.connections.call("lauf-1", server, "suchen", { q: "z" })).content, [{ type: "text", text: "Treffer für z" }]);
    await e.svc.release("lauf-1");
    // ERGANDO_MCP_CIMD=false: registered by DCR all the same, for a document the authorization server cannot fetch
    const dcr = await env({ publicUrl: () => publicUrl, cimd: false });
    try {
      const s = await addServer(dcr.svc, "fremd", fake.url, oauth("fremd"));
      assert.deepEqual(await login(dcr.svc, s, publicUrl), { ok: true, server: "fremd" });
      assert.equal(fake.as.registered.length, 1);
      assert.match(fake.as.authorizations[1]?.client_id ?? "", /^client-/, "die client_id der Registrierung, nicht Ergandos Adresse");
      assert.equal((await dcr.svc.login(s))?.registration, "dcr");
    } finally {
      await dcr.cleanup();
    }
    // Without a public address there is no login, and the reason says so
    const none = await env({ publicUrl: () => "" });
    try {
      const s = await addServer(none.svc, "fremd", fake.url, oauth("fremd"));
      await assert.rejects(none.svc.logins.start(s, "Start-Token"), (err: unknown) => err instanceof SaidError && /ERGANDO_PUBLIC_URL/.test(err.message));
    } finally {
      await none.cleanup();
    }
  } finally {
    await e.cleanup();
    await fake.close();
  }
});

test("MCP-Client: ein fester Schlüssel aus dem Tresor; ein abgelehnter Schlüssel braucht einen Menschen", async () => {
  const fake = await startFakeMcp({ auth: { bearer: "schluessel-123456" }, tools: [searchTool] });
  const e = await env();
  try {
    await e.vault.setCredential({ vault: "anbindungen", name: "fremd-key", type: "static_bearer", value: "schluessel-123456", by: "Test" });
    const server = await addServer(e.svc, "fremd", fake.url, { type: "bearer", bearer: "${vault:anbindungen/fremd-key}" });
    const tested = await e.svc.test(server);
    assert.equal(tested.ok, true, JSON.stringify(tested));
    assert.deepEqual((await e.svc.connections.call("lauf-1", server, "suchen", { q: "a" })).content, [{ type: "text", text: "Treffer für a" }]);
    await e.svc.release("lauf-1");
    await e.vault.setCredential({ vault: "anbindungen", name: "fremd-key", value: "falsch-falsch-falsch", by: "Test" });
    await assert.rejects(e.svc.connections.call("lauf-2", server, "suchen", { q: "a" }), (err: unknown) => err instanceof McpNeedsHuman && /lehnt den Schlüssel ab/.test(err.message));
    const failed = await e.svc.test(server, "en");
    assert.equal(failed.ok, false);
    if (!failed.ok) assert.match(failed.error, /refuses the key/);
    // Without a login at a server that wants one
    const none = await addServer(e.svc, "ohne", fake.url, { type: "none" });
    await assert.rejects(e.svc.connections.call("lauf-3", none, "suchen", { q: "a" }), (err: unknown) => err instanceof McpNeedsHuman && /auf none gestellt/.test(err.message));
    assert.ok(!e.logs.join("\n").includes("schluessel-123456"));
  } finally {
    await e.cleanup();
    await fake.close();
  }
});

test("MCP-Client: der alte Transport (HTTP+SSE) wird erkannt und genannt", async () => {
  const fake = await startFakeMcp({ auth: "none", postStatus: 405, oldSse: true, tools: [] });
  const e = await env();
  try {
    const server = await addServer(e.svc, "alt", fake.url, { type: "none" });
    const tested = await e.svc.test(server);
    assert.equal(tested.ok, false);
    if (!tested.ok) assert.equal(tested.transport, "sse");
  } finally {
    await e.cleanup();
    await fake.close();
  }
});

/** A local server answering every request with what `answer` does */
async function local(answer: Parameters<typeof createServer>[1]): Promise<{ url: string; server: Server }> {
  const server = createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

test("MCP-Client: jede Anfrage geschützt: http und localhost nur mit dem Schalter, keine IP-Adressen, keine Weiterleitung, Frist und Größe", async () => {
  const strict = guardedFetch({ allowLocal: false, deadlineMs: 2_000, maxBytes: 1024 });
  await assert.rejects(strict("http://example.com/mcp"), (err: unknown) => err instanceof McpFetchError && err.code === "https");
  await assert.rejects(strict("https://localhost/mcp"), (err: unknown) => err instanceof McpFetchError && err.code === "internal");
  await assert.rejects(strict("https://127.0.0.1/mcp"), (err: unknown) => err instanceof McpFetchError && err.code === "internal");
  await assert.rejects(strict("https://10.1.2.3/mcp"), (err: unknown) => err instanceof McpFetchError && err.code === "ip");
  await assert.rejects(strict("https://user:pw@example.com/mcp"), (err: unknown) => err instanceof McpFetchError && err.code === "credentials");

  const redirect = await local((_req, res) => res.writeHead(302, { location: "https://anderswo.example/mcp" }).end());
  const big = await local((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("x".repeat(4096));
  });
  const slow = await local(() => undefined);
  try {
    const open = guardedFetch({ allowLocal: true, deadlineMs: 500, maxBytes: 1024 });
    await assert.rejects(open(redirect.url, { method: "POST", body: "{}" }), (err: unknown) => err instanceof McpFetchError && err.code === "redirect" && /anderswo\.example/.test(err.message));
    const res = await open(big.url);
    await assert.rejects(res.text(), /größer als 1 KB/);
    const started = Date.now();
    await assert.rejects(open(slow.url), (err: unknown) => err instanceof McpFetchError && err.code === "timeout");
    assert.ok(Date.now() - started < 2_000);
  } finally {
    for (const s of [redirect.server, big.server, slow.server]) {
      s.closeAllConnections();
      s.close();
    }
  }
});

test("MCP-Client: ein Server mit Sitzungen und Antworten als Ereignisstrom, wie gehostete Server: Anmeldung, Test, Aufrufe; eine verlorene Sitzung wird einmal neu geöffnet, das Ende des Laufs beendet sie", async () => {
  const fake = await startFakeMcp({ sse: true, sessions: true, tools: [searchTool] });
  const e = await env();
  try {
    let server = await addServer(e.svc, "gehostet", fake.url, oauth("gehostet"));
    assert.deepEqual(await login(e.svc, server), { ok: true, server: "gehostet" });
    const tested = await e.svc.test(server);
    assert.equal(tested.ok, true, JSON.stringify(tested));
    if (!tested.ok) return;
    assert.deepEqual(tested.diff.added, ["suchen"]);
    // The test's session is ended with DELETE, not left open at the server
    assert.equal(fake.sessions.started.length, 1);
    assert.deepEqual(fake.sessions.ended, fake.sessions.started);
    // The pin reads the list once more, in a session of its own, ended as well
    assert.ok("server" in (await e.svc.pin(server, "Start-Token", tested.live_hash)));
    assert.equal(fake.sessions.started.length, 2);
    assert.deepEqual(fake.sessions.ended, fake.sessions.started);
    server = (await e.svc.servers.get("gehostet"))!;

    // Two calls of a run share one session
    assert.deepEqual((await e.svc.connections.call("lauf-1", server, "suchen", { q: "Rechnung" })).content, [{ type: "text", text: "Treffer für Rechnung" }]);
    assert.deepEqual((await e.svc.connections.call("lauf-1", server, "suchen", { q: "Angebot" })).content, [{ type: "text", text: "Treffer für Angebot" }]);
    assert.equal(fake.sessions.started.length, 3, "beide Aufrufe des Laufs in einer Sitzung");

    // The server restarts and no longer knows the session (404): a new one, the call sent once more, nothing twice
    fake.dropSessions();
    assert.deepEqual((await e.svc.connections.call("lauf-1", server, "suchen", { q: "Vertrag" })).content, [{ type: "text", text: "Treffer für Vertrag" }]);
    assert.equal(fake.sessions.started.length, 4);
    assert.deepEqual(
      fake.calls.map((c) => c.args.q),
      ["Rechnung", "Angebot", "Vertrag"],
    );
    assert.ok(fake.calls.every((c) => c.authorization?.startsWith("Bearer fake-at-")));

    // The end of the run ends its session
    await e.svc.release("lauf-1");
    assert.equal(fake.sessions.ended.at(-1), fake.sessions.started.at(-1));
    assert.equal(e.svc.connections.open(), 0);
    noToken(fake, [await everything(e.db), e.logs.join("\n")]);
  } finally {
    await e.cleanup();
    await fake.close();
  }
});
