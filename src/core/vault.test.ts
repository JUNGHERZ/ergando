// The vault: values are sealed under the master key, never given back by any
// operation, never in a log, an event or the database in plain text, and
// opened only where a source or a provider is built. The IMAP password of a
// mailbox comes from the vault (no .env needed), and a new value holds from
// the next connection on without a restart; a wrong master key says so clearly
// and sends nothing.

import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { createServer, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import { SecretBox, WrongMasterKey, parseMasterKey } from "./secret-box.js";
import { VaultError, VaultStore } from "./vault.js";
import type { MongoStateStore } from "./store-mongo.js";
import type { Runtime } from "../engine/runtime.js";
import { resolveSecretRefs } from "../triggers/specs.js";
import { say } from "../i18n/said.js";

const KEY = randomBytes(32).toString("base64");
const OTHER_KEY = randomBytes(32).toString("base64");
const FIRST = "Sehr-Geheim-1!";
const SECOND = "Sehr-Geheim-2?";

type Method = "GET" | "POST" | "PUT" | "DELETE";
const inject = (app: FastifyInstance, method: Method, url: string, payload?: unknown, token = TOKEN) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": "de" }, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });

/** Everything the process says while `fn` runs: console lines and bus events */
async function watched<T>(rt: Runtime, fn: () => Promise<T>): Promise<{ result: T; said: string }> {
  const lines: string[] = [];
  const keep = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const k of ["log", "error", "warn", "info"] as const) {
    console[k] = (...args: unknown[]) => {
      lines.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack ?? ""}` : typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    };
  }
  const off = rt.bus.subscribe((e) => lines.push(JSON.stringify(e)));
  try {
    const result = await fn();
    return { result, said: lines.join("\n") };
  } finally {
    off();
    Object.assign(console, keep);
  }
}

/** Every document of every collection, as text: a value must not be in it in plain text */
async function databaseText(rt: Runtime): Promise<string> {
  const { db } = (rt.store as MongoStateStore).connection();
  const parts: string[] = [];
  for (const c of await db.listCollections().toArray()) {
    if (c.type === "view") continue;
    for (const doc of await db.collection(c.name).find({}).toArray()) parts.push(JSON.stringify(doc));
  }
  return parts.join("\n");
}

/** A plain IMAP server that writes down each LOGIN and refuses it; nothing else works there */
async function imapServer(): Promise<{ port: number; logins: string[]; close: () => void }> {
  const logins: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.write("* OK [CAPABILITY IMAP4rev1] ready\r\n");
    let buffered = "";
    socket.on("data", (data) => {
      buffered += data.toString("utf8");
      let at: number;
      while ((at = buffered.indexOf("\r\n")) >= 0) {
        const line = buffered.slice(0, at);
        buffered = buffered.slice(at + 2);
        const [tag, command] = line.split(" ");
        const verb = (command ?? "").toUpperCase();
        if (verb === "CAPABILITY") socket.write(`* CAPABILITY IMAP4rev1\r\n${tag} OK done\r\n`);
        else if (verb === "LOGIN") {
          logins.push(line);
          socket.write(`${tag} NO [AUTHENTICATIONFAILED] nicht hier\r\n`);
        } else if (verb === "LOGOUT") {
          socket.write(`* BYE\r\n${tag} OK bye\r\n`);
          socket.end();
        } else socket.write(`${tag} BAD nicht hier\r\n`);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as AddressInfo).port,
    logins,
    close: () => {
      for (const s of sockets) s.destroy();
      server.close();
    },
  };
}

const imapSource = (port: number, password = "${vault:buchhaltung/imap-passwort}") => ({
  name: "postfach",
  kind: "imap",
  params: { host: "127.0.0.1", port, tls: false, starttls: false, user: "rechnung@example.de", password },
});

test("Tresor: das IMAP-Passwort kommt aus dem Tresor, ein neuer Wert gilt ohne Neustart, und kein Wert steht in einer Antwort, einem Log, einem Ereignis oder der Datenbank", () =>
  withServer(
    async (rt, app) => {
      const imap = await imapServer();
      try {
        const bodies: string[] = [];
        const { said } = await watched(rt, async () => {
          const call = async (method: Method, url: string, payload?: unknown, status = 200) => {
            const res = await inject(app, method, url, payload);
            bodies.push(res.body);
            assert.equal(res.statusCode, status, `${method} ${url}: ${res.body}`);
            return JSON.parse(res.body) as Record<string, unknown>;
          };
          await call("POST", "/api/vaults", { name: "buchhaltung", description: "Postfach der Buchhaltung" });
          const set = await call("PUT", "/api/credentials/buchhaltung/imap-passwort", { type: "secret", value: FIRST });
          assert.deepEqual(
            { ref: (set.credential as Record<string, unknown>).ref, set: (set.credential as Record<string, unknown>).set, by: (set.credential as Record<string, unknown>).set_by },
            { ref: "${vault:buchhaltung/imap-passwort}", set: true, by: "Start-Token" },
          );
          await call("POST", "/api/sources", { source: imapSource(imap.port) });
          const first = await call("POST", "/api/sources/postfach/test");
          assert.equal(first.ok, false, "der Server lehnt jede Anmeldung ab");
          assert.equal(imap.logins.length, 1, "genau eine Anmeldung");
          assert.ok(imap.logins[0]!.includes(FIRST), "angemeldet mit dem Wert aus dem Tresor");

          // A new value: the next connection takes it, without a restart
          await call("PUT", "/api/credentials/buchhaltung/imap-passwort", { type: "secret", value: SECOND });
          await call("POST", "/api/sources/postfach/test");
          assert.ok(imap.logins.at(-1)!.includes(SECOND), `der neue Wert gilt: ${imap.logins.length} Anmeldungen`);
          assert.ok(!imap.logins.at(-1)!.includes(FIRST));

          // Reading: names, kind, whether set, where used; never a value
          const list = await call("GET", "/api/credentials");
          const row = (list.credentials as Array<Record<string, unknown>>)[0]!;
          assert.equal(row.set, true);
          assert.deepEqual(row.used_in, ["source:postfach"]);
          const vaults = await call("GET", "/api/vaults");
          assert.deepEqual(vaults.master_key, { state: "ok", configured: true });
          assert.deepEqual((vaults.vaults as Array<Record<string, unknown>>).map((v) => [v.name, v.entries, v.set]), [["buchhaltung", 1, 1]]);
          await call("GET", "/api/sources/postfach");
          await call("GET", "/api/sources");

          // Archiving deletes the value: the source stops and says why, the entry stays
          const preview = await call("DELETE", "/api/credentials/buchhaltung/imap-passwort");
          assert.deepEqual((preview.preview as Record<string, unknown>).used_in, ["source:postfach"]);
          const done = await call("DELETE", `/api/credentials/buchhaltung/imap-passwort?confirm_token=${String(preview.confirm_token)}`);
          assert.equal((done.credential as Record<string, unknown>).set, false);
          assert.ok((done.credential as Record<string, unknown>).archived_at);
          const logins = imap.logins.length;
          const after = await call("POST", "/api/sources/postfach/test");
          assert.equal(after.ok, false);
          assert.match(String(after.error), /archiviert, sein Wert gelöscht/);
          assert.equal(imap.logins.length, logins, "ohne Wert keine Anmeldung");
          // Set again, it comes back with a new value
          await call("PUT", "/api/credentials/buchhaltung/imap-passwort", { type: "secret", value: FIRST });
          await call("POST", "/api/sources/postfach/test");
          assert.ok(imap.logins.at(-1)!.includes(FIRST));
        });
        const everything = [said, ...bodies].join("\n");
        for (const value of [FIRST, SECOND]) {
          assert.ok(!everything.includes(value), `der Wert steht nirgends: ${value}`);
        }
        const stored = await databaseText(rt);
        for (const value of [FIRST, SECOND]) assert.ok(!stored.includes(value), "die Datenbank hält den Wert nur versiegelt");
        assert.ok(!stored.includes(Buffer.from(FIRST).toString("base64")), "auch nicht als Base64");
      } finally {
        imap.close();
      }
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));

test("Tresor: ein falscher Hauptschlüssel sagt es klar und meldet sich nirgends an; ein neu gesetzter Wert gilt wieder", () =>
  withServer(
    async (rt, app) => {
      const imap = await imapServer();
      try {
        // Sealed under another key (the one before a key change, or a typo in the .env)
        const { db } = (rt.store as MongoStateStore).connection();
        const before = new VaultStore(db, new SecretBox(parseMasterKey(OTHER_KEY)!));
        await before.createVault({ name: "buchhaltung", by: "Start-Token" });
        await before.setCredential({ vault: "buchhaltung", name: "imap-passwort", type: "secret", value: FIRST, by: "Start-Token" });
        assert.equal((await inject(app, "POST", "/api/sources", { source: imapSource(imap.port) })).statusCode, 200);

        const test1 = JSON.parse((await inject(app, "POST", "/api/sources/postfach/test")).body) as Record<string, unknown>;
        assert.equal(test1.ok, false);
        assert.match(String(test1.error), /ERGANDO_MASTER_KEY passt nicht/);
        assert.match(String(test1.error), new RegExp(new SecretBox(parseMasterKey(OTHER_KEY)!).keyId));
        assert.equal(imap.logins.length, 0, "ohne den richtigen Schlüssel keine Anmeldung");

        const vaults = JSON.parse((await inject(app, "GET", "/api/vaults")).body) as { master_key: { state: string; sealed_with?: string } };
        assert.equal(vaults.master_key.state, "wrong");
        assert.equal(vaults.master_key.sealed_with, new SecretBox(parseMasterKey(OTHER_KEY)!).keyId);
        const list = JSON.parse((await inject(app, "GET", "/api/credentials")).body) as { credentials: Array<Record<string, unknown>> };
        assert.equal(list.credentials[0]!.wrong_key, true, "die Liste zeigt, welcher Eintrag neu gesetzt werden muss");

        // Setting the value anew under the configured key brings the entry back; while a value sealed under
        // another key is stored, only on purpose (rekey), since the configured key may be the typo
        const unasked = await inject(app, "PUT", "/api/credentials/buchhaltung/imap-passwort", { type: "secret", value: SECOND });
        assert.equal(unasked.statusCode, 409, unasked.body);
        assert.equal((JSON.parse(unasked.body) as { code: string }).code, "vault_rekey_needed");
        assert.equal((await inject(app, "PUT", "/api/credentials/buchhaltung/imap-passwort", { type: "secret", value: SECOND, rekey: true })).statusCode, 200);
        await inject(app, "POST", "/api/sources/postfach/test");
        assert.ok(imap.logins.at(-1)?.includes(SECOND));
        const again = JSON.parse((await inject(app, "GET", "/api/vaults")).body) as { master_key: { state: string } };
        assert.equal(again.master_key.state, "ok");
      } finally {
        imap.close();
      }
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));

test("Tresor: ohne Hauptschlüssel lässt sich kein Wert setzen, und die Meldung sagt, was fehlt", () =>
  withServer(async (_rt, app) => {
    assert.equal((await inject(app, "POST", "/api/vaults", { name: "buchhaltung" })).statusCode, 200);
    const res = await inject(app, "PUT", "/api/credentials/buchhaltung/imap-passwort", { type: "secret", value: FIRST });
    assert.equal(res.statusCode, 503);
    assert.match(res.body, /ERGANDO_MASTER_KEY/);
    assert.ok(!res.body.includes(FIRST));
    const vaults = JSON.parse((await inject(app, "GET", "/api/vaults")).body) as { master_key: { state: string; configured: boolean } };
    assert.deepEqual(vaults.master_key, { state: "unused", configured: false }, "ohne Schlüssel sagt die Liste, dass sich nichts setzen lässt");
  }));

test("Tresor: schreiben darf nur das Start-Token, lesen jedes; Quellen mit Verweis auf den Tresor nur das Start-Token", () =>
  withServer(
    async (rt, app) => {
      const client = await rt.tokens!.create("n8n");
      assert.equal((await inject(app, "POST", "/api/vaults", { name: "kunde" }, client.token)).statusCode, 403);
      assert.equal((await inject(app, "POST", "/api/vaults", { name: "kunde" })).statusCode, 200);
      const refused = await inject(app, "PUT", "/api/credentials/kunde/requesty", { type: "static_bearer", value: FIRST }, client.token);
      assert.equal(refused.statusCode, 403);
      assert.match(refused.body, /Start-Token/);
      assert.equal((await inject(app, "PUT", "/api/credentials/kunde/requesty", { type: "static_bearer", value: FIRST })).statusCode, 200);
      assert.equal((await inject(app, "GET", "/api/credentials?vault=kunde", undefined, client.token)).statusCode, 200);
      assert.equal((await inject(app, "GET", "/api/vaults", undefined, client.token)).statusCode, 200);
      assert.equal((await inject(app, "DELETE", "/api/credentials/kunde/requesty", undefined, client.token)).statusCode, 403);
      assert.equal((await inject(app, "DELETE", "/api/vaults/kunde", undefined, client.token)).statusCode, 403);

      // A client token cannot aim a vault entry at a host of its choosing
      const source = { name: "fremd", kind: "imap", params: { host: "imap.evil.example", user: "x@example.de", password: "${vault:kunde/requesty}" } };
      const res = await inject(app, "POST", "/api/sources", { source }, client.token);
      assert.equal(res.statusCode, 403);
      assert.match(res.body, /\$\{vault:/);
      assert.equal((await inject(app, "POST", "/api/sources", { source })).statusCode, 200, "das Start-Token darf");
      // nor change an existing one, even into one without a reference
      const moved = await inject(app, "PUT", "/api/sources/fremd", { source: { name: "fremd", kind: "manual", params: {} } }, client.token);
      assert.equal(moved.statusCode, 403);
      assert.match(moved.body, /\$\{vault:/);
      // Only references, never the value itself
      const plain = await inject(app, "POST", "/api/sources", { source: { ...source, name: "klartext", params: { ...source.params, password: "geheim" } } });
      assert.equal(plain.statusCode, 400);
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));

test("Tresor: Arten, Grenzen, Archivieren eines Tresors und die Verweise in Geheimnis-Feldern", () =>
  withServer(
    async (rt, app) => {
      assert.equal((await inject(app, "POST", "/api/vaults", { name: "kunde" })).statusCode, 200);
      assert.equal((await inject(app, "POST", "/api/vaults", { name: "kunde" })).statusCode, 409, "gibt es schon");
      // environment_variable needs its variable and hosts (src/egress/ops.test.ts)
      const later = await inject(app, "PUT", "/api/credentials/kunde/github", { type: "environment_variable", value: FIRST });
      assert.equal(later.statusCode, 400);
      assert.match(later.body, /secret_name/);
      // mcp_oauth is written by the login at an MCP server only, never set by hand
      const oauth = await inject(app, "PUT", "/api/credentials/kunde/notion", { type: "mcp_oauth", value: FIRST });
      assert.equal(oauth.statusCode, 400);
      assert.equal((JSON.parse(oauth.body) as { code: string }).code, "oauth_only");
      assert.match(oauth.body, /mcp_servers\.login/);
      assert.equal((await inject(app, "PUT", "/api/credentials/fehlt/x", { type: "secret", value: FIRST })).statusCode, 404);
      assert.equal((await inject(app, "PUT", "/api/credentials/kunde/leer", { type: "secret", value: "" })).statusCode, 400);
      assert.equal((await inject(app, "PUT", "/api/credentials/kunde/riesig", { type: "secret", value: "x".repeat(70_000) })).statusCode, 400);
      assert.equal((await inject(app, "PUT", "/api/credentials/kunde/a", { type: "secret", value: FIRST })).statusCode, 200);
      assert.equal((await inject(app, "PUT", "/api/credentials/kunde/b", { type: "static_bearer", value: SECOND })).statusCode, 200);

      // A provider names its key in the vault: the router opens it when it builds the provider
      const provider = await inject(app, "POST", "/api/providers", { provider: { name: "requesty", kind: "anthropic", base_url: "https://router.requesty.ai", api_key: "${vault:kunde/b}" } });
      assert.equal(provider.statusCode, 200, provider.body);
      const used = JSON.parse((await inject(app, "GET", "/api/credentials?vault=kunde")).body) as { credentials: Array<{ name: string; used_in: string[] }> };
      assert.deepEqual(used.credentials.find((c) => c.name === "b")?.used_in, ["provider:requesty"]);

      // Archiving the vault deletes every value; the entries stay for the audit
      const preview = JSON.parse((await inject(app, "DELETE", "/api/vaults/kunde")).body) as { confirm_token: string; preview: { used_in: string[]; entries: number } };
      assert.deepEqual(preview.preview.used_in, ["provider:requesty"]);
      assert.equal(preview.preview.entries, 2);
      const done = await inject(app, "DELETE", `/api/vaults/kunde?confirm_token=${preview.confirm_token}`);
      assert.equal(done.statusCode, 200, done.body);
      const rows = JSON.parse((await inject(app, "GET", "/api/credentials?vault=kunde")).body) as { credentials: Array<{ set: boolean; archived_at?: string }> };
      assert.ok(rows.credentials.length === 2 && rows.credentials.every((c) => !c.set && c.archived_at));
      assert.equal((await inject(app, "PUT", "/api/credentials/kunde/a", { type: "secret", value: FIRST })).statusCode, 409, "ein archivierter Tresor nimmt nichts");
      const { db } = (rt.store as MongoStateStore).connection();
      assert.equal(await db.collection("credentials").countDocuments({ sealed: { $exists: true } }), 0, "kein versiegelter Wert bleibt");
      // created again, it is empty
      assert.equal((await inject(app, "POST", "/api/vaults", { name: "kunde" })).statusCode, 200);
      const vaults = JSON.parse((await inject(app, "GET", "/api/vaults")).body) as { vaults: Array<{ name: string; entries: number }> };
      assert.deepEqual(vaults.vaults.map((v) => [v.name, v.entries]), [["kunde", 0]]);

      // References: only in secret fields, and only to what the vault has
      const vault = { resolve: (v: string, n: string) => (v === "kunde" && n === "a" ? Promise.resolve("wert") : Promise.reject(new VaultError("unknown_credential", `Im Tresor ${v} gibt es keinen Eintrag ${n}`, { ref: `${v}/${n}`, vault: v, name: n }))) };
      assert.deepEqual((await resolveSecretRefs({ password: "${vault:kunde/a}" }, {}, vault)).params, { password: "wert" });
      const elsewhere = await resolveSecretRefs({ host: "${vault:kunde/a}" }, {}, vault);
      assert.equal(elsewhere.params.host, "${vault:kunde/a}", "kein Geheimnis-Feld: bleibt, wie es ist");
      assert.match(say("de", elsewhere.errors), /nur in Geheimnis-Feldern/);
      assert.match(say("de", (await resolveSecretRefs({ password: "${vault:kunde/x}" }, {}, vault)).errors), /keinen Eintrag x/);
      assert.match(say("de", (await resolveSecretRefs({ password: "${vault:kunde/a}" }, {}, null)).errors), /keinen Tresor/);
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));

test("Tresor: ein Wert ist an seinen Eintrag gebunden und lässt sich nicht umhängen", () =>
  withServer(
    async (rt) => {
      const vault = rt.vault!;
      await vault.createVault({ name: "kunde", by: "test" });
      await vault.setCredential({ vault: "kunde", name: "a", type: "secret", value: FIRST, by: "test" });
      await vault.setCredential({ vault: "kunde", name: "b", type: "secret", value: SECOND, by: "test" });
      assert.equal(await vault.resolve("kunde", "a"), FIRST);
      // Someone with access to the database copies the sealed value of a to b: it does not open
      const { db } = (rt.store as MongoStateStore).connection();
      const a = await db.collection<{ _id: string; sealed: unknown }>("credentials").findOne({ _id: "kunde/a" });
      await db.collection<{ _id: string; sealed: unknown }>("credentials").updateOne({ _id: "kunde/b" }, { $set: { sealed: a!.sealed } });
      await assert.rejects(vault.resolve("kunde", "b"));
      // Another key does not open it either, and says which key sealed it
      const other = new VaultStore(db, new SecretBox(parseMasterKey(OTHER_KEY)!));
      await assert.rejects(other.resolve("kunde", "a"), (err: unknown) => err instanceof WrongMasterKey);
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));
