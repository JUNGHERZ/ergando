// Notion and skills libraries in the catalog:
// libraries.list, get, create, update, delete (two steps) and sync over REST
// and MCP (titled in English and German), writing only with the start token;
// a bundle's origin in skills.list and skills.get, a withdrawn one as a note
// of agents.validate; a Notion source saved with a vault reference only by the
// start token, tested in steps against the fake; notion_targets naming no
// Notion source refused; no token in any answer. The guarded download takes
// https host names with public addresses only.

import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TOKEN, withServer } from "../testing/server.js";
import { withFakeNotion, type FakeNotion } from "../testing/fake-notion.js";
import type { Runtime } from "../engine/runtime.js";
import { guardedDownload } from "../library/download.js";
import { say, SaidError } from "../i18n/said.js";

type Json = Record<string, unknown>;

async function call(app: FastifyInstance, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: Json, o: { lang?: string; token?: string } = {}) {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${o.token ?? TOKEN}`, "accept-language": o.lang ?? "en" }, ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: res.json() as Json, text: res.body };
}

async function mcp(app: FastifyInstance, query = ""): Promise<Client> {
  if (!app.server.listening) await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const client = new Client({ name: "ergando-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp${query}`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
  return client;
}

function body(result: unknown): Json {
  const content = (result as { content: Array<{ type: string; text: string }> }).content;
  return JSON.parse(content[0]?.text ?? "{}") as Json;
}

function withFake(fn: (fake: FakeNotion, rt: Runtime, app: FastifyInstance, ids: ReturnType<FakeNotion["liveLike"]>) => Promise<void>): Promise<void> {
  return withFakeNotion((fake) => {
    process.env.ERGANDO_NOTION_API_URL = fake.url;
    process.env.NOTION_TEST_TOKEN = fake.token;
    return withServer((rt, app) => fn(fake, rt, app, fake.liveLike()));
  });
}

const library = (database: string, over: Json = {}): Json => ({ name: "skills", kind: "notion", params: { token: "${env:NOTION_TEST_TOKEN}", database }, ...over });

test("libraries.* über REST: anlegen, auflisten, abrufen, ändern, synchronisieren, löschen in zwei Schritten; schreiben nur mit dem Start-Token", () =>
  withFake(async (fake, rt, app, { skills }) => {
    const entry = fake.addPage(skills.dataSource, { Name: "notion-zusammenfassung", Description: "Fasst zusammen", Status: "Released", Version: "1.0.0", "Allowed tools": ["notion.read", "notion.update"] }, "# Zusammenfassen\n1. Lesen");
    fake.addPage(skills.dataSource, { Name: "notion-entwurf", Description: "Entwurf", Status: "Draft", Version: "0.1.0" }, "# Entwurf");
    const client = await call(app, "POST", "/api/tokens", { name: "n8n" });
    const clientToken = String(client.body.token);

    const bad = await call(app, "POST", "/api/libraries", { library: library(skills.database, { interval: "1m", kind: "git" }) });
    assert.equal(bad.status, 400);
    assert.match(JSON.stringify(bad.body.issues), /must be notion/);
    const short = await call(app, "POST", "/api/libraries", { library: library(skills.database, { interval: "1m" }) }, { lang: "de" });
    assert.equal(short.status, 400);
    assert.match(JSON.stringify(short.body.issues), /mindestens 5m/);
    const forbidden = await call(app, "POST", "/api/libraries", { library: library(skills.database) }, { token: clientToken, lang: "de" });
    assert.equal(forbidden.status, 403);
    assert.match(String(forbidden.body.message ?? forbidden.text), /Start-Token/);

    const created = await call(app, "POST", "/api/libraries", { library: library(skills.database) });
    assert.equal(created.status, 200, created.text);
    const row = created.body.library as Json;
    assert.deepEqual([row.name, row.kind, row.interval, row.enabled, row.last_sync], ["skills", "notion", "1h", true, null]);
    assert.deepEqual((row.spec as Json).params, {
      token: "${env:NOTION_TEST_TOKEN}",
      database: skills.database,
      properties: { name: "Name", description: "Description", status: "Status", version: "Version", allowed_tools: "Allowed tools", files: "Files" },
      released: "Released",
    });
    assert.equal((await call(app, "POST", "/api/libraries", { library: library(skills.database) })).status, 409);

    // Reading with any token; syncing with the start token only
    const listed = await call(app, "GET", "/api/libraries", undefined, { token: clientToken });
    assert.equal(listed.status, 200);
    assert.deepEqual((listed.body.libraries as Json[]).map((l) => l.name), ["skills"]);
    assert.equal((await call(app, "POST", "/api/libraries/skills/sync", undefined, { token: clientToken })).status, 403);
    const synced = await call(app, "POST", "/api/libraries/skills/sync");
    assert.equal(synced.status, 200, synced.text);
    const sync = synced.body.sync as { ok: boolean; entries: Json[]; counts: Json };
    assert.ok(sync.ok);
    assert.deepEqual(
      sync.entries.map((e) => [e.name, e.action, e.released, e.version]),
      [
        ["notion-zusammenfassung", "created", true, "1.0.0"],
        ["notion-entwurf", "skipped", false, "0.1.0"],
      ],
    );
    const got = await call(app, "GET", "/api/libraries/skills", undefined, { lang: "de" });
    const lib = got.body.library as Json;
    assert.equal((lib.last_sync as Json).ok, true);
    assert.equal(lib.bundles, 1);
    assert.deepEqual((lib.skills as Json[]).map((s) => [s.name, s.version, (s.origin as Json).released]), [["notion-zusammenfassung", 1, true]]);

    // A bundle's origin in skills.list and skills.get
    const skillsList = await call(app, "GET", "/api/skills");
    const origin = ((skillsList.body.skills as Json[])[0]!.origin ?? null) as Json;
    assert.deepEqual([origin.library, origin.entry, origin.version, origin.released, origin.withdrawn], ["skills", entry, "1.0.0", true, null]);
    const skill = await call(app, "GET", "/api/skills/notion-zusammenfassung");
    assert.equal(((skill.body.skill as Json).origin as Json).library, "skills");

    // Withdrawn: a note in agents.validate, said in the caller's language
    assert.ok((await rt.agentRegistry.saveSource({ name: "aufgaben", kind: "manual" })).ok);
    const agent = { name: "helfer", description: "x", tools: ["notion.read", "notion.update"], skills: ["notion-zusammenfassung"], triggers: [{ id: "t", source: "aufgaben" }] };
    assert.ok((await rt.agentRegistry.saveAgent(agent)).ok);
    fake.edit(entry, { Status: "Review" });
    const withdrawn = await call(app, "POST", "/api/libraries/skills/sync", undefined, { lang: "de" });
    assert.equal((withdrawn.body.sync as { entries: Json[] }).entries[0]!.action, "withdrawn");
    const validated = await call(app, "POST", "/api/agents/validate", { agent }, { lang: "de" });
    assert.equal(validated.body.valid, true);
    const notes = validated.body.notes as Json[];
    assert.deepEqual(notes.map((n) => [n.code, n.path]), [["skill_withdrawn", "skills[0]"]]);
    assert.match(String(notes[0]!.message), /von der Bibliothek „skills“ zurückgezogen \(Status „Review“ statt „Released“\)/);
    const originNow = ((await call(app, "GET", "/api/skills/notion-zusammenfassung", undefined, { lang: "de" })).body.skill as Json).origin as Json;
    assert.equal(originNow.released, false);
    assert.match(String((originNow.withdrawn as Json).reason), /Status „Review“/);

    // Changing it
    const changed = await call(app, "PUT", "/api/libraries/skills", { library: library(skills.database, { interval: "30m", enabled: false }) });
    assert.equal(changed.status, 200, changed.text);
    assert.equal(changed.body.changed, true);
    assert.equal((changed.body.library as Json).next_sync, null, "ausgeschaltet: kein nächster Sync");
    assert.equal((await call(app, "PUT", "/api/libraries/skills", { library: library(skills.database) }, { token: clientToken })).status, 403);

    // Deleting: preview, then confirm; its bundles stay
    const preview = await call(app, "DELETE", "/api/libraries/skills");
    assert.equal(preview.body.done, false);
    assert.deepEqual((preview.body.preview as Json).skills, ["notion-zusammenfassung"]);
    const done = await call(app, "DELETE", `/api/libraries/skills?confirm_token=${encodeURIComponent(String(preview.body.confirm_token))}`);
    assert.equal(done.body.done, true, done.text);
    assert.equal((await call(app, "GET", "/api/libraries/skills")).status, 404);
    assert.ok(await rt.agentRegistry.getSkill("notion-zusammenfassung"), "das Bündel bleibt");

    for (const answer of [created, listed, synced, got, skillsList, validated, changed, preview, done]) assert.ok(!answer.text.includes(fake.token));
  }));

test("libraries.* über MCP, auf Englisch und Deutsch betitelt; dieselben Antworten", () =>
  withFake(async (fake, _rt, app, { skills }) => {
    fake.addPage(skills.dataSource, { Name: "notion-zusammenfassung", Description: "Fasst zusammen", Status: "Released" }, "Text");
    const english = await mcp(app);
    try {
      const { tools } = await english.listTools();
      const title = (name: string) => tools.find((t) => t.name === name)?.title;
      assert.deepEqual(
        ["libraries_list", "libraries_get", "libraries_create", "libraries_update", "libraries_delete", "libraries_sync"].map(title),
        ["List skills libraries", "Get a skills library", "Create a skills library", "Change a skills library", "Delete a skills library", "Sync a skills library now"],
      );
      const created = body(await english.callTool({ name: "libraries_create", arguments: { library: library(skills.database) } }));
      assert.equal((created.library as Json).name, "skills");
      const synced = body(await english.callTool({ name: "libraries_sync", arguments: { name: "skills" } }));
      assert.equal(((synced.sync as Json).entries as Json[])[0]!.action, "created");
      const listed = body(await english.callTool({ name: "libraries_list", arguments: {} }));
      assert.equal((((listed.libraries as Json[])[0]!.last_sync as Json).counts as Json).created, 1);
    } finally {
      await english.close();
    }
    const german = await mcp(app, "?lang=de");
    try {
      const { tools } = await german.listTools();
      assert.equal(tools.find((t) => t.name === "libraries_sync")?.title, "Skill-Bibliothek jetzt synchronisieren");
    } finally {
      await german.close();
    }
  }));

test("Notion-Quelle über REST: Tresor-Verweis nur mit dem Start-Token, Test in Schritten gegen den Fake, kein Token in den Antworten; notion_targets nur Notion-Quellen", () =>
  withFake(async (fake, rt, app, { tasks }) => {
    const client = await call(app, "POST", "/api/tokens", { name: "n8n" });
    const source = { name: "aufgaben", kind: "notion", params: { token: "${vault:notion/workspace}", database: `https://www.notion.so/acme/Aufgaben-${tasks.database.replace(/-/g, "")}?v=1`, filter: { property: "Status", status: { equals: "Bereit" } } } };
    const refused = await call(app, "POST", "/api/sources", { source }, { token: String(client.body.token) });
    assert.equal(refused.status, 403);
    const bad = await call(app, "POST", "/api/sources", { source: { ...source, params: { ...source.params, database: "keine-id" } } });
    assert.equal(bad.status, 400);
    assert.match(JSON.stringify(bad.body.issues), /a Notion ID \(32 hex digits\) or a Notion link/);
    const saved = await call(app, "POST", "/api/sources", { source: { ...source, params: { ...source.params, token: "${env:NOTION_TEST_TOKEN}" } } });
    assert.equal(saved.status, 200, saved.text);
    const tested = await call(app, "POST", "/api/sources/aufgaben/test", undefined, { lang: "de" });
    assert.equal(tested.status, 200, tested.text);
    assert.equal(tested.body.ok, true, tested.text);
    const steps = tested.body.steps as Json[];
    assert.deepEqual(steps.map((s) => [s.step, s.ok]), [["connect", true], ["access", true], ["new", true]]);
    assert.equal(steps[0]!.bot, "Ergando");
    assert.equal(steps[1]!.data_source, tasks.dataSource);
    assert.equal(steps[1]!.title, "Aufgaben");
    assert.equal(steps[2]!.matching, 0);
    assert.ok(!tested.text.includes(fake.token));
    assert.ok(!fake.requests.some((r) => r.method !== "GET" && !r.path.endsWith("/query")), "der Test ändert nichts");

    // Not shared: the step names the hint, in the caller's language
    fake.hidden.add(tasks.database);
    fake.hidden.add(tasks.dataSource);
    const hidden = await call(app, "POST", "/api/sources/aufgaben/test", undefined, { lang: "de" });
    assert.equal(hidden.body.ok, false);
    assert.match(String((hidden.body.steps as Json[])[1]!.error), /mit der Integration teilen/);

    // The source's kinds manifest names the Notion params
    const kinds = await call(app, "GET", "/api/triggers/kinds");
    const notion = (kinds.body.kinds as Json[]).find((k) => k.kind === "notion") as { params: { properties: Json } };
    assert.deepEqual(Object.keys(notion.params.properties).sort(), ["database", "filter", "max_pages", "start", "token"]);

    // notion_targets: item and names of Notion sources only
    assert.ok((await rt.agentRegistry.saveSource({ name: "post", kind: "fake" })).ok);
    const agent = { name: "helfer", description: "x", tools: ["notion.read"], policy: { notion_targets: ["item", "post", "gibt-es-nicht"] }, triggers: [{ id: "t", source: "aufgaben" }] };
    const validated = await call(app, "POST", "/api/agents/validate", { agent });
    assert.equal(validated.body.valid, false);
    const issues = validated.body.issues as Json[];
    assert.deepEqual(issues.map((i) => i.path).sort(), ["policy.notion_targets[1]", "policy.notion_targets[2]"]);
    const fine = await call(app, "POST", "/api/agents/validate", { agent: { ...agent, policy: { notion_targets: ["item", "aufgaben"] } } });
    assert.equal(fine.body.valid, true, fine.text);
    assert.deepEqual(((fine.body.effective as Json[])[0]!.policy as Json).notion_targets, ["item", "aufgaben"]);
  }));

test("Bibliothek mit dem Token im Tresor: sie synchronisiert, credentials.list nennt sie unter used_in, der Wert steht in keiner Antwort", () =>
  withFakeNotion((fake) => {
    process.env.ERGANDO_NOTION_API_URL = fake.url;
    return withServer(
      async (_rt, app) => {
        const { skills } = fake.liveLike();
        fake.addPage(skills.dataSource, { Name: "notion-zusammenfassung", Description: "Fasst zusammen", Status: "Released", Version: "1.0.0" }, "# Zusammenfassen");
        assert.equal((await call(app, "POST", "/api/vaults", { name: "notion" })).status, 200);
        const set = await call(app, "PUT", "/api/credentials/notion/workspace", { type: "secret", value: fake.token });
        assert.equal(set.status, 200, set.text);
        const lib = { name: "skills", kind: "notion", params: { token: "${vault:notion/workspace}", database: skills.database } };
        assert.equal((await call(app, "POST", "/api/libraries", { library: lib })).status, 200);
        const synced = await call(app, "POST", "/api/libraries/skills/sync", {});
        assert.equal(synced.status, 200, synced.text);
        assert.deepEqual(((synced.body.sync as Json).entries as Json[]).map((e) => [e.name, e.action]), [["notion-zusammenfassung", "created"]]);
        const listed = await call(app, "GET", "/api/credentials?vault=notion");
        const row = (listed.body.credentials as Json[]).find((c) => c.name === "workspace");
        assert.deepEqual(row?.used_in, ["library:skills"]);
        for (const res of [set, synced, listed, await call(app, "GET", "/api/libraries/skills")]) assert.ok(!res.text.includes(fake.token), "kein Token in einer Antwort");
      },
      { ERGANDO_MASTER_KEY: randomBytes(32).toString("base64") },
    );
  }));

test("Gesicherter Download: nur https mit Hostnamen und öffentlichen Adressen", async () => {
  const reason = async (url: string): Promise<string> => {
    try {
      await guardedDownload(url, 1024);
      return "geladen";
    } catch (err) {
      return err instanceof SaidError ? say("en", err.said) : String(err);
    }
  };
  assert.match(await reason("http://files.example/a.zip"), /only https/);
  assert.match(await reason("https://127.0.0.1/a.zip"), /no IP addresses/);
  assert.match(await reason("https://[::1]/a.zip"), /no IP addresses/);
  assert.match(await reason("https://localhost/a.zip"), /internal address/);
  assert.match(await reason("kein link"), /only https/);
});
