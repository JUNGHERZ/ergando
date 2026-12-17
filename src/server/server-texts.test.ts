// Server texts in the caller's language: what the server says
// outside the operations' own errors (sign-in, /cli and its installer) and
// the words it passes on from sources, providers and the vault come as codes
// with parameters and go out in English or German, per request. English
// without Accept-Language (curl sends none), German with Accept-Language de
// or ?lang=de; ?lang= decides first, as at /mcp.

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { said, SaidError } from "../i18n/said.js";
import type { SaveResult } from "../registry/store.js";
import { TOKEN, withServer } from "../testing/server.js";

const auth = { authorization: `Bearer ${TOKEN}` };
const de = { "accept-language": "de" };

function saved<T>(res: SaveResult<T>): void {
  assert.ok(res.ok, JSON.stringify(res));
}

test("Anmeldung: 401 und 503 tragen einen Code und sprechen die Sprache des Aufrufers", async () => {
  await withServer(async (rt, app) => {
    const bad = await app.inject({ method: "GET", url: "/api/agents", headers: { authorization: "Bearer falsch" } });
    assert.equal(bad.statusCode, 401);
    assert.deepEqual(bad.json(), { error: "Invalid or missing API token.", code: "unauthorized" });
    const badDe = await app.inject({ method: "GET", url: "/api/agents", headers: { authorization: "Bearer falsch", ...de } });
    assert.equal(badDe.json().error, "Ungültiger oder fehlender API-Token.");
    // ?lang= before Accept-Language, also at /mcp
    const lang = await app.inject({ method: "GET", url: "/api/agents?lang=de", headers: { authorization: "Bearer falsch", "accept-language": "en" } });
    assert.equal(lang.json().error, "Ungültiger oder fehlender API-Token.");
    const mcp = await app.inject({ method: "POST", url: "/mcp?lang=de", headers: { authorization: "Bearer falsch", "content-type": "application/json" }, payload: {} });
    assert.equal(mcp.statusCode, 401);
    assert.deepEqual(mcp.json(), { error: "Ungültiger oder fehlender API-Token.", code: "unauthorized" });

    // The database cannot check a client token: 503 without its details
    const tokens = rt.tokens;
    assert.ok(tokens, "the test server has client tokens");
    const keep = console.error;
    const logged: string[] = [];
    console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
    const verify = tokens.verify.bind(tokens);
    tokens.verify = async () => {
      throw new Error("MongoServerError: connection to mongodb://admin:Datenbank-Passwort@db:27017 refused");
    };
    try {
      const away = await app.inject({ method: "GET", url: "/api/agents", headers: { authorization: "Bearer ein-client-token" } });
      assert.equal(away.statusCode, 503);
      assert.deepEqual(away.json(), { error: "This is not available right now: the sign-in cannot be checked", code: "unavailable" });
      const awayDe = await app.inject({ method: "GET", url: "/api/agents", headers: { authorization: "Bearer ein-client-token", ...de } });
      assert.equal(awayDe.json().error, "Das geht gerade nicht: die Anmeldung lässt sich nicht prüfen");
      assert.ok(!away.body.includes("Datenbank-Passwort") && !awayDe.body.includes("MongoServerError"));
      assert.ok(logged.some((l) => l.includes("MongoServerError")), "the details go to the server log");
    } finally {
      tokens.verify = verify;
      console.error = keep;
    }
  });

  // Without API_TOKEN the API is off
  await withServer(
    async (_rt, app) => {
      const off = await app.inject({ method: "GET", url: "/api/agents", headers: auth });
      assert.equal(off.statusCode, 503);
      assert.deepEqual(off.json(), { error: "API switched off: API_TOKEN is not set.", code: "api_disabled" });
      const offDe = await app.inject({ method: "GET", url: "/api/agents", headers: { ...auth, ...de } });
      assert.equal(offDe.json().error, "API deaktiviert: API_TOKEN ist nicht gesetzt.");
    },
    { API_TOKEN: "" },
  );
});

test("/cli und Installer: Englisch für curl, Deutsch mit ?lang=de, beide Skripte gültig für sh", () =>
  withServer(async (_rt, app) => {
    const host = { host: "ergando.example.com", "x-forwarded-proto": "https" };
    const usage = await app.inject({ method: "GET", url: "/cli", headers: host });
    assert.equal(usage.statusCode, 200);
    assert.match(usage.body, /guided by a menu/);
    assert.match(usage.body, /curl -fsSL "https:\/\/ergando\.example\.com\/cli\/install\.sh" \| sh/);
    // ?lang= is no token: /cli stays public with it
    const usageDe = await app.inject({ method: "GET", url: "/cli?lang=de", headers: host });
    assert.equal(usageDe.statusCode, 200);
    assert.match(usageDe.body, /menügeführt/);
    // … and its installer line asks for the German installer
    assert.match(usageDe.body, /curl -fsSL "https:\/\/ergando\.example\.com\/cli\/install\.sh\?lang=de" \| sh/);
    // Accept-Language works as well (a browser)
    assert.match((await app.inject({ method: "GET", url: "/cli", headers: { ...host, ...de } })).body, /menügeführt/);

    const dir = mkdtempSync(join(tmpdir(), "ergando-installer-"));
    try {
      for (const [url, words] of [
        ["/cli/install.sh", /# Ergando remote CLI – installer\n/],
        ["/cli/install.sh?lang=de", /# Ergando Remote-CLI – Installer\n/],
      ] as const) {
        const res = await app.inject({ method: "GET", url, headers: host });
        assert.equal(res.statusCode, 200, url);
        assert.match(res.body, words);
        // {base} and {dest} of the texts are the script's own variables, inside double quotes
        assert.match(res.body, /^echo ".*\$BASE\/cli\/ergando\.mjs"$/m, url);
        assert.match(res.body, /^echo ".*\$DEST\/ergando"$/m, url);
        assert.match(res.body, /^echo "  ergando login --url \$BASE"$/m, url);
        // sh reads it (no quote left open by a text of the catalog)
        const file = join(dir, url.includes("lang") ? "de.sh" : "en.sh");
        writeFileSync(file, res.body);
        execFileSync("sh", ["-n", file]);
      }
      const german = (await app.inject({ method: "GET", url: "/cli/install.sh?lang=de", headers: host })).body;
      assert.match(german, /^echo "→ Lade die Ergando-CLI von \$BASE\/cli\/ergando\.mjs"$/m);
      assert.match(german, /^# {3}curl -fsSL "https:\/\/ergando\.example\.com\/cli\/install\.sh\?lang=de" \| sh$/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }));

test("Anbindungen, Quellen und Neuladen: Beschreibungen und Gründe in der Sprache des Aufrufers", () =>
  withServer(async (rt, app) => {
    // The default provider without LLM_API_KEY
    const providers = async (headers: Record<string, string>) =>
      (await app.inject({ method: "GET", url: "/api/providers", headers: { ...auth, ...headers } })).json<{ providers: Array<{ name: string; ready: boolean; error?: string }> }>().providers;
    const fallback = (await providers({})).find((p) => p.name === "");
    assert.equal(fallback?.ready, false);
    assert.equal(fallback?.error, "LLM_API_KEY is not set");
    assert.equal((await providers(de)).find((p) => p.name === "")?.error, "LLM_API_KEY ist nicht gesetzt");

    // A demo mailbox and a mailbox whose password names a variable nobody set
    saved(await rt.agentRegistry.saveSource({ name: "demo", kind: "fake" }));
    saved(
      await rt.agentRegistry.saveSource({
        name: "fern",
        kind: "imap",
        params: { host: "imap.example.de", port: 993, user: "postfach@example.de", password: "${env:ERGANDO_TEST_GIBT_ES_NICHT}" },
      }),
    );
    const reload = await app.inject({ method: "POST", url: "/api/reload", headers: { ...auth, ...de } });
    assert.equal(reload.statusCode, 200);
    assert.deepEqual(reload.json<{ sources: { errors: string[] } }>().sources.errors, ["fern: 'password': Umgebungsvariable ERGANDO_TEST_GIBT_ES_NICHT ist nicht gesetzt"]);

    const sources = async (headers: Record<string, string>) =>
      (await app.inject({ method: "GET", url: "/api/sources", headers: { ...auth, ...headers } })).json<{ sources: Array<{ name: string; description: string; error?: string }> }>().sources;
    const en = await sources({});
    assert.match(en.find((s) => s.name === "demo")?.description ?? "", /^Demo mailbox in the file system \(/);
    assert.equal(en.find((s) => s.name === "fern")?.error, "'password': environment variable ERGANDO_TEST_GIBT_ES_NICHT is not set");
    const german = await sources(de);
    assert.match(german.find((s) => s.name === "demo")?.description ?? "", /^Demo-Postfach im Dateisystem \(/);
    assert.equal(german.find((s) => s.name === "fern")?.error, "'password': Umgebungsvariable ERGANDO_TEST_GIBT_ES_NICHT ist nicht gesetzt");
    // sources.get says the same
    const one = await app.inject({ method: "GET", url: "/api/sources/fern", headers: auth });
    assert.equal(one.json<{ source: { error?: string } }>().source.error, "'password': environment variable ERGANDO_TEST_GIBT_ES_NICHT is not set");
  }));

test("Nachholen: ein Postfach, das nicht zurückblicken kann, antwortet 409 in der Sprache des Aufrufers", () =>
  withServer(async (rt, app) => {
    saved(await rt.agentRegistry.saveSource({ name: "postfach", kind: "fake" }));
    // As a mailbox without UIDs would answer (the adapters of Ergando have them)
    rt.triggers.backfill = async (name: string) => {
      throw new SaidError(said("source.no_uids", { name }));
    };
    const ask = (headers: Record<string, string>) =>
      app.inject({ method: "POST", url: "/api/sources/postfach/backfill", headers: { ...auth, ...headers }, payload: { since: "2026-11-01" } });
    const en = await ask({});
    assert.equal(en.statusCode, 409);
    assert.equal(en.json<{ code: string }>().code, "not_ready");
    assert.equal(en.json<{ error: string }>().error, "This is not available right now: Source “postfach” cannot collect older mails (no UIDs)");
    const german = await ask(de);
    assert.equal(german.json<{ error: string }>().error, "Das geht gerade nicht: Quelle „postfach“ kann keine älteren Mails nachholen (keine UIDs)");
  }));
