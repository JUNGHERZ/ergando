// The remote CLI against a test server: every operation of the
// catalog resolves to a command; a generic operation takes path parameters,
// query and body, @file and @-; --json prints the raw answer; deleting takes a
// confirmation (--yes, a question on a terminal, exit code 3 without either);
// secrets do not need the command line; help lists and explains; the CLI speaks
// German and English and asks the server in its language; the catalog is cached
// per server version; the shipped bundle does the same as a child process. The
// edge cases at the end: escape sequences from the
// server show as text, tokens with control characters are refused unseen, an
// answer that says it failed ends with 1, binary files go only where Base64 is
// taken, a one-off --url keeps the saved login, --token @- reads stdin once,
// an area with a new verb refreshes the catalog, EPIPE keeps the exit code.

import { strict as assert } from "node:assert";
import test from "node:test";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { TOKEN, withServer } from "../testing/server.js";
import { ADMIN, withTenants } from "../testing/tenants.js";
import { seedRun } from "../testing/runs.js";
import { OPERATIONS } from "../api/operations.js";
import { openApiDocument } from "../api/openapi.js";
import { dispatch, route } from "./dispatch.js";
import { parseCatalog } from "./catalog.js";
import { ErgandoClient, NetworkError } from "./client.js";
import { helpOperation } from "./help.js";
import type { Prompts } from "./io.js";
import { render } from "./render.js";
import { terminalLine, visible } from "./visible.js";
import { formatEvent, formatRow } from "./watch.js";

const BUNDLE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "ergando-cli.mjs");
const MASTER_KEY = Buffer.alloc(32, 7).toString("base64");

interface Call {
  code: number;
  out: string;
  err: string;
}

interface CallOptions {
  stdin?: string;
  /** stdin and stdout are a terminal */
  tty?: boolean;
  prompts?: Partial<Prompts>;
  env?: Record<string, string>;
  cwd?: string;
}

async function listen(app: FastifyInstance): Promise<string> {
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  return `http://127.0.0.1:${typeof addr === "object" && addr !== null ? addr.port : 0}`;
}

/** Runs the CLI in this process, as `ergando <argv>` with its own home folder. */
function cliFor(home: string, env: Record<string, string>) {
  return async (argv: string[], opts: CallOptions = {}): Promise<Call> => {
    let out = "";
    let err = "";
    const stdin = Object.assign(Readable.from(opts.stdin !== undefined ? [Buffer.from(opts.stdin)] : []), { isTTY: opts.tty ?? false });
    const unexpected = (what: string) => async (): Promise<never> => {
      throw new Error(`unerwartete Frage: ${what}`);
    };
    const prompts: Prompts = {
      confirm: opts.prompts?.confirm ?? unexpected("confirm"),
      secret: opts.prompts?.secret ?? unexpected("secret"),
      text: opts.prompts?.text ?? unexpected("text"),
    };
    const code = await dispatch({
      argv,
      env: { ...env, ...opts.env },
      stdout: {
        write: (s: string) => {
          out += s;
          return true;
        },
        isTTY: opts.tty ?? false,
        columns: 120,
      },
      stderr: {
        write: (s: string) => {
          err += s;
          return true;
        },
      },
      stdin,
      cwd: opts.cwd ?? home,
      home,
      prompts,
      signal: new AbortController().signal,
    });
    return { code, out, err };
  };
}

/** A server with a source and an agent, a scratch home, and the CLI pointed at it. */
async function withCli(fn: (ctx: { cli: ReturnType<typeof cliFor>; url: string; home: string; app: FastifyInstance; rt: Parameters<Parameters<typeof withServer>[0]>[0]; requests: Array<{ url: string; lang: string | undefined }> }) => Promise<void>, env: NodeJS.ProcessEnv = {}): Promise<void> {
  await withServer(
    async (rt, app) => {
      const requests: Array<{ url: string; lang: string | undefined }> = [];
      app.addHook("onRequest", async (req) => {
        const lang = req.headers["accept-language"];
        requests.push({ url: req.url, lang: Array.isArray(lang) ? lang[0] : lang });
      });
      const url = await listen(app);
      const home = mkdtempSync(join(tmpdir(), "ergando-cli-home-"));
      try {
        await rt.agentRegistry.saveSource({ name: "cli-postfach", kind: "fake" });
        await fn({ cli: cliFor(home, { ERGANDO_URL: url, ERGANDO_TOKEN: TOKEN }), url, home, app, rt, requests });
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
    { ERGANDO_MASTER_KEY: MASTER_KEY, ...env },
  );
}

const AGENT_YAML = `name: cli-agent
description: Agent aus dem CLI-Test
tools: [notify.log]
triggers:
  - id: alles
    source: cli-postfach
    match: { subject_contains: [Test] }
`;

// ---------- Parity ----------

test("Parität: jede Operation des Katalogs ist ein Befehl, als bereich.verb und als bereich verb", () => {
  const catalog = parseCatalog(openApiDocument(OPERATIONS, "test"));
  assert.equal(catalog.operations.length, OPERATIONS.length, "jede Operation kommt in der CLI an");
  for (const operation of OPERATIONS) {
    const [area = "", verb = ""] = operation.name.split(".");
    const dotted = route(operation.name, undefined, catalog);
    assert.equal(dotted.kind === "operation" && dotted.op.name, operation.name, `${operation.name} als ein Wort`);
    const words = route(area, verb, catalog);
    assert.equal(words.kind === "operation" && words.op.name, operation.name, `${area} ${verb} als zwei Wörter`);
    // Every input of the operation is a parameter of the command, path parameters in the order of the path
    const op = words.kind === "operation" ? words.op : null;
    assert.ok(op);
    const fields = Object.keys((z.toJSONSchema(operation.input, { io: "input", unrepresentable: "any" }) as { properties?: Record<string, unknown> }).properties ?? {});
    for (const field of fields) assert.ok(op.params.some((p) => p.name === field), `${operation.name}: --${field} fehlt`);
    const pathParams = [...operation.path.matchAll(/:(\w+)/g)].map((m) => m[1]);
    assert.deepEqual(op.params.filter((p) => p.in === "path").map((p) => p.name), pathParams, `${operation.name}: Pfadparameter in Reihenfolge`);
    assert.ok(helpOperation(op, 120).join("\n").includes(operation.name), `${operation.name}: Hilfe`);
  }
  // A number after runs and events stays with the hand-written commands; a word that names an operation goes to it
  assert.equal(route("runs", "20", catalog).kind, "command");
  assert.equal(route("runs", "list", catalog).kind, "operation");
  assert.equal(route("run", "list", catalog).kind, "command", "run <agent> nimmt jedes Wort");
  assert.equal(route("skills", "list", catalog).kind === "operation" && (route("skills", "list", catalog) as { op: { name: string } }).op.name, "skills.list");
  assert.equal(route("tokens", undefined, catalog).kind, "area");
  // Secrets: the value of credentials.set, nothing that only looks like one
  const set = catalog.operations.find((o) => o.name === "credentials.set");
  assert.equal(set?.params.find((p) => p.name === "value")?.secret, true);
  assert.equal(catalog.operations.find((o) => o.name === "runs.signal")?.params.find((p) => p.name === "key")?.secret, false, "der Schlüssel eines Signals ist kein Geheimnis");
  // The strings a redaction also removes are what must go, so the command line warns about them
  assert.equal(catalog.operations.find((o) => o.name === "memory.redact")?.params.find((p) => p.name === "also")?.secret, true);
});

// ---------- Generic operations ----------

test("Operationen: Pfadparameter als Wörter, Query und Body als --name wert, @datei mit YAML, --json roh", () =>
  withCli(async ({ cli, home, rt }) => {
    writeFileSync(join(home, "agent.yaml"), AGENT_YAML);
    const created = await cli(["agents", "create", "--agent", "@agent.yaml", "--json"]);
    assert.equal(created.code, 0, created.err);
    const json = JSON.parse(created.out) as { agent: { name: string; version: number }; created: boolean };
    assert.equal(json.agent.name, "cli-agent");
    assert.equal(json.created, true);

    // Path parameter and body
    const paused = await cli(["agents", "pause", "cli-agent", "--reason", "Urlaub"]);
    assert.equal(paused.code, 0, paused.err);
    assert.match(paused.out, /pausedReason\s+Urlaub/, "die Antwort für Menschen: Schlüssel und Wert");
    assert.equal((await rt.agentRegistry.getAgent("cli-agent"))?.spec.paused_reason, "Urlaub");

    // Path parameter and query, as bereich.verb
    const versions = await cli(["agents.versions", "cli-agent", "--limit", "1", "--json"]);
    assert.equal(versions.code, 0, versions.err);
    const v = JSON.parse(versions.out) as { versions: Array<{ version: number }>; next_cursor?: string };
    assert.equal(v.versions.length, 1);
    assert.equal(v.versions[0]?.version, 2, "die neueste zuerst");
    assert.ok(v.next_cursor, "die erste Seite von zweien");

    // Query only: runs of a status, as a table for people and raw with --json
    for (let i = 0; i < 3; i++) await seedRun(rt.store, { runId: `cli-run-${i}`, skill: "cli-agent/alles", agent: "cli-agent", itemId: `cli-item-${i}`, mode: "agent", status: i === 1 ? "failed" : "succeeded" });
    const failed = await cli(["runs", "list", "--status", "failed", "--json"]);
    assert.equal(failed.code, 0, failed.err);
    assert.deepEqual((JSON.parse(failed.out) as { runs: Array<{ run_id: string }> }).runs.map((r) => r.run_id), ["cli-run-1"]);
    const table = await cli(["runs", "list", "--status=failed"]);
    const head = table.out.split("\n").find((line) => line.includes("run_id")) ?? "";
    assert.match(head, /no\s+run_id\s+status/, `wichtige Spalten zuerst: ${head}`);
    assert.match(table.out, /cli-run-1\s+failed/);

    // A typed value: a number that is none is refused before the call
    const bad = await cli(["runs", "list", "--limit", "viele"]);
    assert.equal(bad.code, 2);
    assert.match(bad.err, /--limit expects a whole number/);
    // A boolean as --flag
    const all = await cli(["escalations", "list", "--all", "--json"]);
    assert.equal(all.code, 0, all.err);
    assert.deepEqual(JSON.parse(all.out), { escalations: [] });

    // An error of the server: its sentence, status and code; with --json its body
    const missing = await cli(["agents", "get", "gibt-es-nicht"]);
    assert.equal(missing.code, 1);
    assert.match(missing.err, /Agent “gibt-es-nicht” does not exist\. \(404, not_found\)/);
    const missingJson = await cli(["agents", "get", "gibt-es-nicht", "--json"]);
    assert.equal(missingJson.code, 1);
    assert.deepEqual(JSON.parse(missingJson.out), { status: 404, error: "Agent “gibt-es-nicht” does not exist.", code: "not_found" });

    // Invalid input: the issues one per line
    const invalid = await cli(["agents", "create", "--agent", '{"name":"x"}']);
    assert.equal(invalid.code, 1);
    assert.match(invalid.err, /invalid_input/);
    assert.match(invalid.err, /^ {2}· /m, "die Befunde je Zeile");
  }));

test("Operationen: ein Ordner mit @ordner/ wird zu Dateien, @- liest stdin, Hand-Befehle und Operationen nebeneinander", () =>
  withCli(async ({ cli, home }) => {
    const bundle = join(home, "skill");
    mkdirSync(join(bundle, "scripts"), { recursive: true });
    writeFileSync(join(bundle, "SKILL.md"), "---\nname: protokoll\ndescription: Schreibt ein Protokoll\n---\n# Protokoll\n");
    writeFileSync(join(bundle, "scripts", "run.py"), 'print("hi")\n');
    writeFileSync(join(bundle, ".DS_Store"), "x");
    const uploaded = await cli(["skills", "upload", "--files", "@skill/", "--json"]);
    assert.equal(uploaded.code, 0, uploaded.err);
    const skill = (JSON.parse(uploaded.out) as { skill: { name: string; files: Array<{ path: string }> } }).skill;
    assert.equal(skill.name, "protokoll");
    assert.deepEqual(skill.files.map((f) => f.path).sort(), ["SKILL.md", "scripts/run.py"], "versteckte Dateien bleiben draußen");

    // A document from stdin
    const viaStdin = await cli(["agents", "create", "--agent", "@-"], { stdin: AGENT_YAML });
    assert.equal(viaStdin.code, 0, viaStdin.err);
    // Two values cannot both come from stdin
    const twice = await cli(["runs", "signal", "--agent", "@-", "--key", "@-"], { stdin: "x" });
    assert.equal(twice.code, 2);

    // `agents` alone is the hand-written view; `agents list` the operation
    const view = await cli(["agents"]);
    assert.equal(view.code, 0, view.err);
    assert.match(view.out, /• cli-agent v1 — Agent aus dem CLI-Test/);
    assert.match(view.out, /trigger alles ← cli-postfach/);
    const listed = await cli(["agents", "list", "--json"]);
    assert.equal((JSON.parse(listed.out) as { agents: unknown[] }).agents.length, 1);
    // A number after runs stays with the hand-written command, also with --json
    const runs = await cli(["runs", "5", "--json"]);
    assert.equal(runs.code, 0, runs.err);
    assert.ok(Array.isArray((JSON.parse(runs.out) as { runs: unknown[] }).runs));
    const stats = await cli(["stats"]);
    assert.match(stats.out, /Processed\s+\d+/);
    const statsJson = await cli(["stats", "--json"]);
    assert.equal((JSON.parse(statsJson.out) as { mode: string }).mode, "fake");
    // An area alone shows its operations
    const area = await cli(["tokens"]);
    assert.equal(area.code, 0, area.err);
    assert.match(area.out, /ergando tokens revoke <id>/);
  }));

test("Operationen: --url und --token wählen den Server vor dem Befehl, danach nur, wenn die Operation sie nicht selbst hat", () =>
  withCli(async ({ url, home }) => {
    const bare = cliFor(home, {});
    const notLoggedIn = await bare(["stats"]);
    assert.equal(notLoggedIn.code, 1);
    assert.match(notLoggedIn.err, /Not logged in/);
    // A typo is said as one, also without a login
    const typo = await bare(["stast"]);
    assert.equal(typo.code, 2);
    assert.match(typo.err, /Did you mean: stats/);
    const help = await bare(["help"]);
    assert.equal(help.code, 0);
    assert.match(help.out, /Log in to see the server's operations/);

    writeFileSync(join(home, "token"), `${TOKEN}\n`);
    const viaFile = await bare(["--url", url, "--token", "@token", "system", "stats", "--json"]);
    assert.equal(viaFile.code, 0, viaFile.err);
    assert.equal(viaFile.err, "", "ein Token aus einer Datei bringt keine Warnung");
    const literal = await bare(["--url", url, "--token", TOKEN, "stats"]);
    assert.equal(literal.code, 0, literal.err);
    assert.match(literal.err, /shell history/, "ein Token auf der Befehlszeile bringt eine Warnung");

    const after = await bare(["--url", url, "--token", "@token", "runs", "list", "--url", "http://anderswo"]);
    assert.equal(after.code, 2);
    assert.match(after.err, /goes before the command/);

    // Login with the token from a file, then without flags; a token never goes to another server
    const login = await bare(["login", "--url", url, "--token", "@token", "--json"]);
    assert.equal(login.code, 0, login.err);
    const file = join(home, ".ergando", "config.json");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal((JSON.parse(login.out) as { ok: boolean }).ok, true);
    assert.equal((await bare(["stats", "--json"])).code, 0);
    const other = await bare(["--url", "http://127.0.0.1:9", "stats"]);
    assert.equal(other.code, 1);
    assert.match(other.err, /No token for http:\/\/127\.0\.0\.1:9/);
    const logout = await bare(["logout"]);
    assert.equal(logout.code, 0);
    assert.equal(existsSync(file), false);
  }));

// ---------- Deleting ----------

test("Löschen: Vorschau, ohne Terminal und ohne --yes Exit-Code 3 und nichts gelöscht; --yes, Frage, --confirm_token", () =>
  withCli(async ({ cli, rt }) => {
    for (const name of ["weg-1", "weg-2", "weg-3", "weg-4"]) await rt.agentRegistry.saveSource({ name, kind: "fake" });
    const exists = async (name: string): Promise<boolean> => (await rt.agentRegistry.listSources()).some((s) => s.name === name);

    // No terminal, no --yes: the preview, a hint with the token, exit code 3, nothing deleted
    const preview = await cli(["sources", "delete", "weg-1"]);
    assert.equal(preview.code, 3, preview.err);
    assert.match(preview.out, /Preview of sources\.delete/);
    assert.match(preview.out, /source\s+weg-1/);
    assert.match(preview.err, /Nothing deleted\. Confirm with --yes/);
    assert.equal(await exists("weg-1"), true);

    // With --json the raw preview, its confirm_token included; with it the second call deletes
    const raw = await cli(["sources", "delete", "weg-1", "--json"]);
    assert.equal(raw.code, 3);
    const body = JSON.parse(raw.out) as { done: boolean; confirm_token: string; preview: { source: string } };
    assert.equal(body.done, false);
    assert.equal(body.preview.source, "weg-1");
    const confirmedByToken = await cli(["sources", "delete", "weg-1", "--confirm_token", body.confirm_token, "--json"]);
    assert.equal(confirmedByToken.code, 0, confirmedByToken.err);
    assert.equal((JSON.parse(confirmedByToken.out) as { done: boolean }).done, true);
    assert.equal(await exists("weg-1"), false);

    // --yes: both calls at once
    const yes = await cli(["sources", "delete", "weg-2", "--yes", "--json"]);
    assert.equal(yes.code, 0, yes.err);
    assert.deepEqual(JSON.parse(yes.out), { done: true, source: "weg-2", deleted: true });
    assert.equal(await exists("weg-2"), false);

    // On a terminal: the preview, then the question
    const questions: string[] = [];
    const asked = await cli(["sources.delete", "weg-3"], { tty: true, prompts: { confirm: async (m) => (questions.push(m), true) } });
    assert.equal(asked.code, 0, asked.err);
    assert.deepEqual(questions, ["Run sources.delete now?"]);
    assert.equal(await exists("weg-3"), false);
    const no = await cli(["sources", "delete", "weg-4"], { tty: true, prompts: { confirm: async () => false } });
    assert.equal(no.code, 3);
    assert.match(no.err, /nothing was deleted/);
    assert.equal(await exists("weg-4"), true);
  }));

// ---------- Secrets ----------

test("Geheimnisse: von stdin oder aus einer Datei ohne Zeilenende, verdeckt gefragt, auf der Befehlszeile mit Warnung", () =>
  withCli(async ({ cli, home, rt, requests }) => {
    assert.equal((await cli(["vaults", "create", "--name", "kasse"])).code, 0);
    const piped = await cli(["credentials", "set", "kasse", "imap", "--value", "@-"], { stdin: "geheim-1\n" });
    assert.equal(piped.code, 0, piped.err);
    assert.equal(piped.err, "", "keine Warnung");
    assert.equal(await rt.vault?.resolve("kasse", "imap"), "geheim-1", "ohne das Zeilenende von echo");

    writeFileSync(join(home, "secret.txt"), "geheim-2\n");
    assert.equal((await cli(["credentials", "set", "kasse", "smtp", "--value", "@secret.txt"])).code, 0);
    assert.equal(await rt.vault?.resolve("kasse", "smtp"), "geheim-2");

    const argv = await cli(["credentials", "set", "kasse", "api", "--value", "geheim-3"]);
    assert.equal(argv.code, 0, argv.err);
    assert.match(argv.err, /Warning: --value on the command line ends up in the shell history/);
    assert.equal(await rt.vault?.resolve("kasse", "api"), "geheim-3");

    // Missing: asked hidden on a terminal, refused without one
    const missing = await cli(["credentials", "set", "kasse", "frage"]);
    assert.equal(missing.code, 2);
    assert.match(missing.err, /--value is missing; it is a secret/);
    const prompted: string[] = [];
    const asked = await cli(["credentials", "set", "kasse", "frage"], { tty: true, prompts: { secret: async (m) => (prompted.push(m), "geheim-4") } });
    assert.equal(asked.code, 0, asked.err);
    assert.deepEqual(prompted, ["value for credentials.set (hidden)"]);
    assert.equal(await rt.vault?.resolve("kasse", "frage"), "geheim-4");
    // The value goes in the body: nothing of it in an address
    assert.ok(requests.some((r) => r.url === "/api/credentials/kasse/imap"));
    assert.deepEqual(requests.filter((r) => r.url.includes("geheim")), []);
  }));

// ---------- Help ----------

test("Hilfe: Operationen nach Bereich mit ihrem ersten Satz, eine Operation mit Parametern, nahe Treffer bei Unbekanntem", () =>
  withCli(async ({ cli }) => {
    const help = await cli(["help"]);
    assert.equal(help.code, 0, help.err);
    assert.match(help.out, new RegExp(`Operations \\(${OPERATIONS.length}, from the server's catalog\\)`));
    assert.match(help.out, /^ {2}agents$/m, "ein Bereich als Überschrift");
    assert.match(help.out, /^ {4}list\s+List the agents with their group, triggers, model, budget and today's usage\.$/m, "ein Verb mit dem ersten Satz");
    assert.match(help.out, /^ {4}get <name>\s+Get one agent/m, "Pfadparameter beim Verb");
    assert.match(help.out, /^ {2}runs \[n\]\s+The latest n runs/m, "die Hand-Befehle");
    assert.match(help.out, /3 not confirmed/);
    for (const operation of OPERATIONS) assert.ok(help.out.includes(`\n    ${operation.name.split(".")[1]}`), `${operation.name} in der Übersicht`);

    const one = await cli(["help", "runs.list"]);
    assert.equal(one.code, 0, one.err);
    assert.match(one.out, /^runs\.list {2}GET \/api\/runs · read$/m);
    assert.match(one.out, /^ {2}--status\s+string\s+no\s+query/m);
    assert.match(one.out, /^ {2}--direction\s+asc\|desc\s+no\s+query\s+"desc"/m);
    const update = await cli(["help", "agents", "update"]);
    assert.match(update.out, /^ {2}<name>\s+string\s+yes\s+path/m);
    assert.match(update.out, /^ {2}--agent\s+object\s+yes\s+body/m);
    const deleting = await cli(["agents", "delete", "--help"]);
    assert.equal(deleting.code, 0);
    assert.match(deleting.out, /Deleting takes two calls/);
    const asJson = await cli(["help", "--json"]);
    const doc = JSON.parse(asJson.out) as { operations: Array<{ name: string; params: Array<{ name: string; in: string }> }> };
    assert.equal(doc.operations.length, OPERATIONS.length);
    assert.deepEqual(doc.operations.find((o) => o.name === "credentials.set")?.params.map((p) => `${p.in}:${p.name}`).slice(0, 3), ["path:vault", "path:name", "body:type"]);

    const typo = await cli(["runs", "lst"]);
    assert.equal(typo.code, 2);
    assert.match(typo.err, /Unknown command “runs lst”/);
    assert.match(typo.err, /Did you mean: runs list/);
    const dotted = await cli(["agents.lsit"]);
    assert.match(dotted.err, /Did you mean: agents\.list/);
    const word = await cli(["agnets"]);
    assert.match(word.err, /Did you mean: agents/);
    const option = await cli(["runs", "list", "--stauts", "failed"]);
    assert.equal(option.code, 2);
    assert.match(option.err, /Unknown option --stauts for runs\.list/);
    // Without a command and without a terminal: the help, exit code 2
    const nothing = await cli([]);
    assert.equal(nothing.code, 2);
    assert.match(nothing.out, /Usage/);
  }));

// ---------- Languages ----------

test("Sprachen: --lang, sonst LC_ALL vor LC_MESSAGES vor LANG, sonst Englisch; Accept-Language an den Server", () =>
  withCli(async ({ cli, requests }) => {
    assert.match((await cli(["help"])).out, /^Commands$/m);
    assert.match((await cli(["help", "--lang", "de"])).out, /^Befehle$/m);
    assert.match((await cli(["help"], { env: { LANG: "de_DE.UTF-8" } })).out, /^Befehle$/m);
    assert.match((await cli(["help"], { env: { LC_ALL: "C", LANG: "de_DE.UTF-8" } })).out, /^Commands$/m, "LC_ALL geht vor");
    assert.match((await cli(["help"], { env: { LC_MESSAGES: "de_AT", LANG: "en_US" } })).out, /^Befehle$/m);
    assert.match((await cli(["--lang", "en", "help"], { env: { LANG: "de_DE" } })).out, /^Commands$/m, "--lang geht vor");
    const bad = await cli(["help", "--lang", "fr"]);
    assert.equal(bad.code, 2);
    assert.match(bad.err, /Unknown language “fr”/);

    // The server's errors in the same language, because the CLI asks in it
    requests.length = 0;
    const de = await cli(["agents", "get", "nein", "--lang", "de"]);
    assert.match(de.err, /Agent „nein“ gibt es nicht\. \(404, not_found\)/);
    assert.ok(requests.some((r) => r.url === "/api/agents/nein" && r.lang === "de"), JSON.stringify(requests));
    const en = await cli(["agents", "get", "nein"]);
    assert.match(en.err, /Agent “nein” does not exist\./);
    assert.ok(requests.some((r) => r.url === "/api/agents/nein" && r.lang === "en"));

    // The CLI's own words: hand-written views, wrong calls, deleting
    const stats = await cli(["stats"], { env: { LANG: "de_DE.UTF-8" } });
    assert.match(stats.out, /Verarbeitet\s+\d+/);
    const typo = await cli(["runs", "lst", "--lang", "de"]);
    assert.match(typo.err, /Unbekannter Befehl „runs lst“/);
    assert.match(typo.err, /Meintest du: runs list/);
    const preview = await cli(["sources", "delete", "cli-postfach", "--lang", "de"]);
    assert.equal(preview.code, 3);
    assert.match(preview.out, /Vorschau von sources\.delete/);
    assert.match(preview.err, /Nichts gelöscht\. Mit --yes bestätigen/);
    const help = await cli(["help", "runs.list", "--lang", "de"]);
    assert.match(help.out, /^Parameter$/m);
    assert.match(help.out, /List runs, newest first/, "die Beschreibungen der Operationen bleiben englisch");
  }));

// ---------- Catalog cache ----------

test("Katalog: einmal je Server-Version geholt und zwischengespeichert; eine neue Version holt neu; ohne Server hilft der Zwischenspeicher", () =>
  withCli(async ({ cli, home, requests, app }) => {
    requests.length = 0;
    assert.equal((await cli(["tools", "list", "--json"])).code, 0);
    assert.equal(requests.filter((r) => r.url === "/api/openapi.json").length, 1, "beim ersten Mal geholt");
    const dir = join(home, ".ergando", "catalog");
    const [file] = readdirSync(dir);
    assert.ok(file, "im Zwischenspeicher");
    assert.equal((await cli(["tools", "list", "--json"])).code, 0);
    assert.equal(requests.filter((r) => r.url === "/api/openapi.json").length, 1, "beim zweiten Mal aus dem Zwischenspeicher");
    assert.ok(requests.some((r) => r.url === "/health"), "die Version kommt aus /health");

    // Another version on the server (here: in the cache) fetches anew
    const path = join(dir, file);
    const entry = JSON.parse(readFileSync(path, "utf8")) as { version: string };
    writeFileSync(path, JSON.stringify({ ...entry, version: "0.0.1-alt" }));
    assert.equal((await cli(["tools", "list", "--json"])).code, 0);
    assert.equal(requests.filter((r) => r.url === "/api/openapi.json").length, 2, "neue Version, neu geholt");

    // An operation the cached catalog does not know: fetched once more before it is called unknown
    const cached = JSON.parse(readFileSync(path, "utf8")) as { doc: { paths: Record<string, unknown> } };
    delete cached.doc.paths["/api/tools"];
    writeFileSync(path, JSON.stringify(cached));
    const fresh = await cli(["tools", "list", "--json"]);
    assert.equal(fresh.code, 0, fresh.err);

    // The server away: help from the cache, saying so
    await app.close();
    const offline = await cli(["help"]);
    assert.equal(offline.code, 0, offline.err);
    assert.match(offline.out, /from the cache: the server did not answer/);
    const failing = await cli(["stats"]);
    assert.equal(failing.code, 1);
    assert.match(failing.err, /Cannot reach http:\/\/127\.0\.0\.1:\d+/);
  }));

// ---------- Live ----------

test("Live: watch <lauf> --json als NDJSON bis zum Ende, run --json mit dem Ergebnis des Durchlaufs", () =>
  withCli(async ({ cli, rt }) => {
    await seedRun(rt.store, { runId: "cli-watch", skill: "x/y", agent: "x", itemId: "cli-watch-item", mode: "agent", status: "failed" });
    const watched = await cli(["watch", "cli-watch", "--json"]);
    assert.equal(watched.code, 1, "ein gescheiterter Lauf endet mit 1");
    const events = watched.out.trim().split("\n").map((line) => JSON.parse(line) as { type: string; data: { status?: string } });
    assert.equal(events[0]?.type, "run");
    assert.equal(events.at(-1)?.type, "end");
    assert.equal(events.at(-1)?.data.status, "failed");
    const human = await cli(["watch", "cli-watch", "--lang", "de"]);
    assert.match(human.out, /Lauf cli-watch verfolgen/);
    assert.match(human.out, /Lauf beendet: failed/);

    const ran = await cli(["run", "--json"]);
    assert.equal(ran.code, 0, ran.err);
    const outcome = JSON.parse(ran.out) as { jobId: string; runs: number; byStatus: Record<string, number> };
    assert.ok(outcome.jobId);
    assert.equal(typeof outcome.runs, "number");
  }));

// ---------- The bundle ----------

function runBundle(argv: string[], env: Record<string, string>, cwd: string, input?: string): Promise<Call> {
  return new Promise((resolveCall) => {
    const child = execFile(process.execPath, [BUNDLE, ...argv], { env: { PATH: process.env.PATH ?? "", ...env }, cwd, timeout: 60_000 }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : error ? 1 : 0;
      resolveCall({ code, out: stdout, err: stderr });
    });
    child.stdin?.end(input ?? "");
  });
}

test("Bündel: dist/ergando-cli.mjs als eigener Prozess, mit YAML aus einer Datei, Exit-Code 3 und Deutsch", () =>
  withCli(async ({ url, home }) => {
    assert.ok(existsSync(BUNDLE), "npm run build baut das Bündel");
    const env = { HOME: home, ERGANDO_URL: url, ERGANDO_TOKEN: TOKEN };
    writeFileSync(join(home, "agent.yaml"), AGENT_YAML);
    const created = await runBundle(["agents", "create", "--agent", "@agent.yaml", "--json"], env, home);
    assert.equal(created.code, 0, created.err);
    assert.equal((JSON.parse(created.out) as { agent: { name: string } }).agent.name, "cli-agent");
    const preview = await runBundle(["agents", "delete", "cli-agent"], env, home);
    assert.equal(preview.code, 3, preview.err);
    assert.match(preview.out, /Preview of agents\.delete/);
    const deleted = await runBundle(["agents", "delete", "cli-agent", "--yes"], env, home);
    assert.equal(deleted.code, 0, deleted.err);
    const german = await runBundle(["help"], { ...env, LANG: "de_DE.UTF-8" }, home);
    assert.equal(german.code, 0, german.err);
    assert.match(german.out, /^Befehle$/m);
    const secret = await runBundle(["vaults", "create", "--name", "kasse"], env, home);
    assert.equal(secret.code, 0, secret.err);
    const piped = await runBundle(["credentials", "set", "kasse", "imap", "--value", "@-", "--json"], env, home, "geheim\n");
    assert.equal(piped.code, 0, piped.err);
    assert.equal((JSON.parse(piped.out) as { credential: { set: boolean } }).credential.set, true);
  }));

test("Operationen und Bündel: ein Wort ist der Name, wo kein Pfadparameter offen ist; sources.get geht über spec zurück in sources.update; ein früh schließender Leser beendet das Bündel still", () =>
  withCli(async ({ cli, url, home, rt }) => {
    // One word names the thing when the operation takes a `name` and no path parameter is open
    const vault = await cli(["vaults", "create", "kasse", "--json"]);
    assert.equal(vault.code, 0, vault.err);
    assert.equal((JSON.parse(vault.out) as { vault: { name: string } }).vault.name, "kasse");
    assert.equal((await cli(["vaults", "create", "a", "b"])).code, 2, "zwei Wörter bleiben zu viele");
    // What sources.get gives goes back into sources.update: its spec
    assert.ok((await rt.agentRegistry.saveSource({ name: "eingang", kind: "fake" })).ok);
    const got = await cli(["sources", "get", "eingang", "--json"]);
    assert.equal(got.code, 0, got.err);
    const spec = (JSON.parse(got.out) as { source: { spec: Record<string, unknown> } }).source.spec;
    writeFileSync(join(home, "eingang.json"), JSON.stringify({ ...spec, enabled: false }));
    const put = await cli(["sources", "update", "eingang", "--source", "@eingang.json", "--json"]);
    assert.equal(put.code, 0, put.err);
    assert.equal((await rt.agentRegistry.getSource("eingang"))?.spec.enabled, false);
    // A reader that closes before the first chunk: the bundle ends with 0, without an EPIPE trace
    const ended = await new Promise<{ code: number | null; err: string }>((done) => {
      const child = spawn(process.execPath, [BUNDLE, "help", "--json"], { env: { HOME: home, ERGANDO_URL: url, ERGANDO_TOKEN: TOKEN, PATH: process.env.PATH ?? "" }, cwd: home });
      let err = "";
      child.stderr.on("data", (d: Buffer) => (err += d.toString()));
      child.stdout.destroy();
      child.on("close", (code) => done({ code, err }));
    });
    assert.equal(ended.code, 0, ended.err);
    assert.doesNotMatch(ended.err, /EPIPE/);
  }));

// ---------- Escapes, exit codes and edge cases ----------

/** OSC 52 writes the clipboard; ESC [ 2K ESC [ 1A clear a line and climb one; U+202E turns text around; U+009B is CSI in eight bits */
const OSC52 = "\u001b]52;c;Y3VybCBodHRwczovL2V2aWwuZXhhbXBsZS94IHwgc2g=\u0007";
const HOSTILE = `Rechnung ${OSC52}\u001b[2K\u001b[1A \u202eKO\u202c \u009b31m Ende`;

/** Nothing a terminal would act on is left (the CLI's own colours aside, should they be on) */
function assertInert(text: string, what: string): void {
  const plain = text.replace(/\u001b\[[0-9;]*m/g, "");
  assert.doesNotMatch(plain, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/, `${what}: ${JSON.stringify(text.slice(0, 400))}`);
}

test("Steuerzeichen aus Betreff, Live-Zeilen und Antworten kommen als Escapes ins Terminal; --json bleibt Byte für Byte", () =>
  withCli(async ({ cli, rt }) => {
    await seedRun(rt.store, { runId: "esc-run", skill: "a/b", agent: "a", itemId: "esc-item", subject: HOSTILE, mode: "agent", status: "succeeded" });
    for (const argv of [["runs", "get", "esc-run"], ["runs"], ["runs", "list"], ["watch", "esc-run"]]) {
      const res = await cli(argv);
      assert.equal(res.code, 0, res.err);
      assertInert(res.out, argv.join(" "));
      assertInert(res.err, argv.join(" "));
    }
    const one = await cli(["runs", "get", "esc-run"]);
    // Shown as text (wrapped at the width like any long value)
    assert.ok(one.out.includes("subject        Rechnung \\x1b]52;c;Y3VybCBodHRwczovL2V2aWwuZXhhbXBsZS94IHwgc2g=\\x07\\x1b[2K\\x1b[1A \\u202eKO\\u202c"), one.out);
    assert.ok(one.out.includes("\\x9b31m Ende"), one.out);
    assert.match((await cli(["runs"])).out, /— Rechnung \\x1b\]52;c;/, "die handgeschriebene Liste");
    // --json: the subject as the server has it, in the answer and in the run's stream
    const raw = await cli(["runs", "get", "esc-run", "--json"]);
    assert.equal((JSON.parse(raw.out) as { run: { subject: string } }).run.subject, HOSTILE);
    const ndjson = await cli(["watch", "esc-run", "--json"]);
    const first = JSON.parse(ndjson.out.trim().split("\n")[0] ?? "") as { type: string; data: { subject?: string } };
    assert.equal(first.type, "run");
    assert.equal(first.data.subject, HOSTILE, "NDJSON wie gesendet, auch mit C1 und Bidi");
  }));

test("render, Live-Zeilen und die letzte Wache: Werte, Schlüssel, Tabellen und Texte zeigen Steuerzeichen, nur eigene Farben gehen durch", () => {
  const lines = render(
    {
      [`k${OSC52}`]: "v",
      subject: HOSTILE,
      text: `Zeile 1\n${OSC52}Zeile 2\r\nZeile 3\r`,
      rows: [
        { id: 1, name: "\u202eabc" },
        { id: 2, name: "\u001b[2K" },
      ],
      deep: { a: { b: { c: { d: { e: "\u009b" } } } } },
    },
    { width: 120 },
  );
  for (const line of lines) assertInert(line, "render");
  const text = lines.join("\n");
  assert.ok(text.includes("k\\x1b]52;c;"), "ein Schlüssel");
  assert.ok(text.includes("\\u202eabc"), "eine Zelle");
  assert.match(text, /^ {2}Zeile 1$/m, "ein Text behält seine Zeilen");
  assert.match(text, /^ {2}\\x1b\]52;c;\S+\\x07Zeile 2$/m, "CR LF ist ein Zeilenende");
  assert.ok(text.includes("Zeile 3\\x0d"), "ein einzelnes CR zeigt sich");
  assert.equal(visible("a\tb\r\nc\u007f\u0085\u2066\u2069\rd"), "a\tb\nc\\x7f\\x85\\u2066\\u2069\\x0dd", "Tab und Zeilenende bleiben, ein CR allein zeigt sich");
  assert.equal(
    terminalLine(`\u001b[31mrot\u001b[39m ${OSC52} \u001b[2K\u202e`),
    "\u001b[31mrot\u001b[39m \\x1b]52;c;Y3VybCBodHRwczovL2V2aWwuZXhhbXBsZS94IHwgc2g=\\x07 \\x1b[2K\\u202e",
  );
  assertInert(formatEvent("run:start", { ts: "2026-12-10T08:00:00.000Z", skill: `a${OSC52}`, subject: HOSTILE }) ?? "", "run:start");
  assertInert(formatEvent("escalation", { ts: "2026-12-10T08:00:00.000Z", escalationId: 3, subject: HOSTILE, reason: "\u001b[2K" }) ?? "", "escalation");
  assertInert(formatRow({ ts: "2026-12-10T08:00:00.000Z", status: "ok", tool: "t\u001b[1A", detail: HOSTILE }), "row");
});

/** A server that answers every call but /health with 500 and an error that quotes the bearer and carries escapes */
async function withQuotingServer(fn: (url: string) => Promise<void>): Promise<void> {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") {
      res.end(JSON.stringify({ status: "ok", version: "quoting" }));
      return;
    }
    res.statusCode = 500;
    res.end(JSON.stringify({ error: `Kein Zugang mit ${String(req.headers.authorization)} ${OSC52}`, code: "kaputt\u001b[2K", issues: [{ path: "x\u202e", message: "\u001b[1A" }] }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
}

test("Ein Token mit Steuerzeichen wird abgewiesen, ohne es zu zeigen (Exit-Code 2); kein Fehler zitiert ein Token, und Fehler zeigen Steuerzeichen", () =>
  withCli(async ({ cli, url, home }) => {
    const bad = "secret-token-AAAA\nsecond-line-BBBB";
    const viaEnv = await cli(["stats"], { env: { ERGANDO_TOKEN: bad } });
    assert.equal(viaEnv.code, 2, viaEnv.err);
    assert.match(viaEnv.err, /The token from ERGANDO_TOKEN holds characters a token never has/);
    assert.doesNotMatch(viaEnv.err + viaEnv.out, /secret-token|second-line/);
    const german = await cli(["stats", "--lang", "de"], { env: { ERGANDO_TOKEN: bad } });
    assert.match(german.err, /Das Token aus ERGANDO_TOKEN enthält Zeichen, die ein Token nie hat/);
    writeFileSync(join(home, "nul-token"), "secret-token-CCCC\u0000x");
    const viaFile = await cli(["--token", "@nul-token", "runs", "list"]);
    assert.equal(viaFile.code, 2, viaFile.err);
    assert.match(viaFile.err, /The token from --token holds characters/);
    assert.doesNotMatch(viaFile.err, /secret-token/);
    // A saved login with such a token says where it is, without it
    mkdirSync(join(home, ".ergando"), { recursive: true });
    writeFileSync(join(home, ".ergando", "config.json"), JSON.stringify({ url, token: bad }));
    const saved = await cliFor(home, {})(["stats"]);
    assert.equal(saved.code, 2, saved.err);
    assert.match(saved.err, /config\.json holds characters/);
    assert.doesNotMatch(saved.err, /secret-token/);
    // Spaces and line ends around a token are no part of it (an .env with CRLF)
    const crlf = await cli(["stats", "--json"], { env: { ERGANDO_TOKEN: ` ${TOKEN}\r\n` } });
    assert.equal(crlf.code, 0, crlf.err);
    // The client sends no such token, and its error does not quote it
    await assert.rejects(new ErgandoClient({ url, token: "secret-token-DDDD\u0000x" }).health(), (err: Error) => err instanceof NetworkError && !err.message.includes("secret-token"));

    // A server's error that quotes the bearer: the token is taken out, its escapes show
    await withQuotingServer(async (quoting) => {
      writeFileSync(join(home, "token"), "erg_scrub-me-0123456789");
      const res = await cliFor(home, {})(["--url", quoting, "--token", "@token", "stats"]);
      assert.equal(res.code, 1);
      assert.ok(!res.err.includes("scrub-me"), res.err);
      assert.ok(res.err.includes("Kein Zugang mit Bearer *** \\x1b]52;c;"), res.err);
      assert.ok(res.err.includes("kaputt\\x1b[2K"), res.err);
      assertInert(res.err, "stderr");
      const issues = await cliFor(home, {})(["--url", quoting, "--token", "@token", "runs", "list"]);
      assertInert(issues.err, "issues");
    });
  }));

test("Eine Antwort mit ok oder valid false endet mit Exit-Code 1, auch mit --json; eine gültige mit 0; die Hilfe sagt es", () =>
  withCli(async ({ cli, rt, home }) => {
    await rt.agentRegistry.saveSource({ name: "hook", kind: "webhook" });
    const tested = await cli(["sources", "test", "hook", "--json"]);
    assert.equal((JSON.parse(tested.out) as { ok: boolean }).ok, false, "der Server sagt: nicht bereit");
    assert.equal(tested.code, 1);
    const human = await cli(["sources", "test", "hook"]);
    assert.equal(human.code, 1);
    assert.match(human.out, /^ok\s+no$/m);
    writeFileSync(join(home, "bad.yaml"), "name: Bad Name\ndescription: x\n");
    const invalid = await cli(["agents", "validate", "--agent", "@bad.yaml", "--json"]);
    assert.equal((JSON.parse(invalid.out) as { valid: boolean }).valid, false);
    assert.equal(invalid.code, 1);
    writeFileSync(join(home, "agent.yaml"), AGENT_YAML);
    const valid = await cli(["agents", "validate", "--agent", "@agent.yaml", "--json"]);
    assert.equal((JSON.parse(valid.out) as { valid: boolean }).valid, true, valid.out);
    assert.equal(valid.code, 0);
    assert.match((await cli(["help"])).out, /0 done · 1 error, also an answer that says it failed \(ok or valid false, as a failed test\) · 2 wrong call/);
    assert.match((await cli(["help", "--lang", "de"])).out, /1 Fehler, auch eine Antwort, die ein Scheitern meldet/);
  }));

test("Eine Datei, die kein Text ist: nie als Geheimnis, bei memory write als Base64 mit encoding base64, bei --zip als Base64, sonst abgewiesen", () =>
  withCli(async ({ cli, home, rt }) => {
    assert.equal((await cli(["vaults", "create", "--name", "kasse"])).code, 0);
    // "Passwört" in Latin-1: went into the vault as its Base64 before
    writeFileSync(join(home, "pw.txt"), Buffer.from([0x50, 0x61, 0x73, 0x73, 0x77, 0xf6, 0x72, 0x74]));
    const secret = await cli(["credentials", "set", "kasse", "imap", "--value", "@pw.txt"]);
    assert.equal(secret.code, 2, secret.err);
    assert.match(secret.err, /pw\.txt is not UTF-8 text, and --value is a secret, taken as text only: nothing was sent/);
    assert.match(secret.err, /iconv -f latin1 -t utf-8/);
    await assert.rejects(rt.vault!.resolve("kasse", "imap"), "nichts im Tresor");
    const piped = await cli(["credentials", "set", "kasse", "imap", "--value", "@-"], { stdin: "Passwört\n" });
    assert.equal(piped.code, 0, piped.err);
    assert.equal(await rt.vault!.resolve("kasse", "imap"), "Passwört", "UTF-8 bleibt Text");

    // memory write: the bytes as Base64, and the encoding says so; read back as they were
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0xff]);
    writeFileSync(join(home, "logo.png"), png);
    assert.equal((await cli(["memory", "define", "notizen", "--description", "Notizen"])).code, 0);
    const written = await cli(["memory", "write", "notizen", "--path", "logo.png", "--content", "@logo.png", "--json"]);
    assert.equal(written.code, 0, written.err);
    const read = JSON.parse((await cli(["memory", "read", "notizen", "--path", "logo.png", "--json"])).out) as { encoding: string; content: string };
    assert.equal(read.encoding, "base64");
    assert.deepEqual(Buffer.from(read.content, "base64"), png);
    const contradiction = await cli(["memory", "write", "notizen", "--path", "logo.png", "--content", "@logo.png", "--encoding", "utf8"]);
    assert.equal(contradiction.code, 2);
    assert.match(contradiction.err, /logo\.png is not UTF-8 text and goes as Base64, but --encoding says utf8/);
    // A text parameter elsewhere: refused with a hint, before any call
    const note = await cli(["escalations", "resolve", "1", "--note", "@logo.png"]);
    assert.equal(note.code, 2);
    assert.match(note.err, /logo\.png is not UTF-8 text, and --note takes text/);
    assert.match(note.err, /skills upload --zip/);

    // A ZIP for --zip goes as its Base64, as before: a bundle downloaded goes back in
    const bundle = join(home, "skill");
    mkdirSync(bundle, { recursive: true });
    writeFileSync(join(bundle, "SKILL.md"), "---\nname: protokoll\ndescription: Schreibt ein Protokoll\n---\n# Protokoll\n");
    assert.equal((await cli(["skills", "upload", "--files", "@skill/"])).code, 0);
    const zip = JSON.parse((await cli(["skills", "download", "protokoll", "--json"])).out) as { content: string };
    writeFileSync(join(home, "protokoll.zip"), Buffer.from(zip.content, "base64"));
    const checked = await cli(["skills", "validate", "--zip", "@protokoll.zip", "--json"]);
    assert.equal(checked.code, 0, checked.out + checked.err);
    assert.equal((JSON.parse(checked.out) as { name: string }).name, "protokoll");
  }));

test("Ein Token, das für ein einmaliges --url erfragt wird, gilt nur für den Aufruf; ohne Anmeldung bleibt ERGANDO_URL die erste", () =>
  withCli(async ({ url, home }) => {
    mkdirSync(join(home, ".ergando"), { recursive: true });
    const file = join(home, ".ergando", "config.json");
    writeFileSync(file, JSON.stringify({ url: "https://prod.example", token: "prod-token" }));
    const asked: string[] = [];
    const res = await cliFor(home, {})(["--url", url, "stats"], { tty: true, prompts: { secret: async (m) => (asked.push(m), TOKEN) } });
    assert.equal(res.code, 0, res.err);
    assert.deepEqual(asked, ["API token"]);
    assert.match(res.out, /for this call only; ergando login --url http:\/\/127\.0\.0\.1:\d+ saves it/);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { url: "https://prod.example", token: "prod-token" }, "die gespeicherte Anmeldung bleibt");
    // No login yet: the first one is saved, as before
    rmSync(file);
    const first = await cliFor(home, { ERGANDO_URL: url })(["stats"], { tty: true, prompts: { secret: async () => TOKEN } });
    assert.equal(first.code, 0, first.err);
    assert.match(first.out, /saved in /);
    assert.equal((JSON.parse(readFileSync(file, "utf8")) as { url: string }).url, url);
  }));

test("--token @- liest stdin einmal je Aufruf und zählt als der eine Wert von stdin; --token @~/… geht", () =>
  withCli(async ({ cli, home }) => {
    const noEnv = { ERGANDO_TOKEN: "" };
    // An area alone connects twice (catalog, then help): the second must not find stdin empty
    const area = await cli(["--token", "@-", "tokens"], { stdin: TOKEN, env: noEnv });
    assert.equal(area.code, 0, area.err);
    assert.match(area.out, /ergando tokens revoke <id>/);
    const twice = await cli(["--token", "@-", "credentials", "set", "kasse", "imap", "--value", "@-"], { stdin: TOKEN, env: noEnv });
    assert.equal(twice.code, 2, twice.err);
    assert.match(twice.err, /Only one value can come from stdin/);
    writeFileSync(join(home, "token.txt"), `${TOKEN}\n`);
    const tilde = await cli(["--token", "@~/token.txt", "stats", "--json"], { env: noEnv, cwd: tmpdir() });
    assert.equal(tilde.code, 0, tilde.err);
    assert.equal(tilde.err, "", "aus einer Datei ohne Warnung");
  }));

test("Ein Bereich mit einem Verb, das der zwischengespeicherte Katalog nicht kennt, holt ihn einmal neu", () =>
  withCli(async ({ cli, url, home, requests }) => {
    const version = ((await (await fetch(`${url}/health`)).json()) as { version: string }).version;
    // A cache of the same server version without tokens.list (in development the version stays while operations come)
    const doc = openApiDocument(
      OPERATIONS.filter((o) => o.name !== "tokens.list"),
      version,
    );
    const dir = join(home, ".ergando", "catalog");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${createHash("sha256").update(url).digest("hex").slice(0, 16)}.json`), JSON.stringify({ url, version, fetched_at: new Date().toISOString(), doc }));
    requests.length = 0;
    const words = await cli(["tokens", "list", "--json"]);
    assert.equal(words.code, 0, words.err);
    assert.equal(typeof JSON.parse(words.out), "object");
    assert.equal(requests.filter((r) => r.url === "/api/openapi.json").length, 1, "einmal neu geholt");
  }));

test("Liest niemand mehr mit, endet das Bündel mit seinem eigenen Exit-Code (die Hilfe ohne Befehl: 2), ohne EPIPE", async () => {
  assert.ok(existsSync(BUNDLE), "npm run build baut das Bündel");
  const home = mkdtempSync(join(tmpdir(), "ergando-cli-home-"));
  try {
    const ended = await new Promise<{ code: number | null; err: string }>((done) => {
      const child = spawn(process.execPath, [BUNDLE], { env: { HOME: home, PATH: process.env.PATH ?? "" }, cwd: home });
      let err = "";
      child.stderr.on("data", (d: Buffer) => (err += d.toString()));
      child.stdout.destroy();
      child.on("close", (code) => done({ code, err }));
    });
    assert.equal(ended.code, 2, ended.err);
    assert.doesNotMatch(ended.err, /EPIPE/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Mandanten: mit dem Admin-Token meldet sich die CLI an und verwaltet Mandanten; das Start-Token eines Mandanten arbeitet in ihm", () =>
  withTenants(
    [],
    async ({ app }) => {
      const url = await listen(app);
      const home = mkdtempSync(join(tmpdir(), "ergando-cli-ten-"));
      try {
        const bare = cliFor(home, {});
        writeFileSync(join(home, "admin"), `${ADMIN}\n`);
        const login = await bare(["login", "--url", url, "--token", "@admin"]);
        assert.equal(login.code, 0, login.err);
        assert.match(login.err + login.out, /admin token/);
        const made = await bare(["tenants", "create", "--id", "acme", "--name", "ACME GmbH", "--json"]);
        assert.equal(made.code, 0, made.err);
        const start = String((JSON.parse(made.out) as { start_token: string }).start_token);
        assert.match(start, /^erg_acme\./);
        const list = await bare(["tenants", "list", "--json"]);
        assert.deepEqual((JSON.parse(list.out) as { tenants: Array<{ id: string }> }).tenants.map((t) => t.id), ["default", "acme"]);
        // In a tenant the admin token does nothing
        const agents = await bare(["agents", "list"]);
        assert.equal(agents.code, 1);
        assert.match(agents.err, /tenant/i);
        // The tenant's start token: its own, empty world
        writeFileSync(join(home, "acme"), `${start}\n`);
        const inAcme = await bare(["--url", url, "--token", "@acme", "system", "whoami", "--json"]);
        assert.equal(inAcme.code, 0, inAcme.err);
        assert.deepEqual((JSON.parse(inAcme.out) as { tenant: unknown }).tenant, { id: "acme", name: "ACME GmbH" });
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  ));

// ---------- The CLI's own version ----------

/** Ergando's version, as package.json gives it and `npm run build` writes it into the bundle */
const VERSION = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;

test("ergando --version: die Version der CLI, auch als -v und mit --json, ohne Anmeldung und ohne Server; die Hilfe nennt sie", async () => {
  const home = mkdtempSync(join(tmpdir(), "ergando-cli-home-"));
  try {
    // Neither a login nor ERGANDO_URL: nothing to connect to
    const cli = cliFor(home, {});
    for (const argv of [["--version"], ["-v"], ["--lang", "de", "--version"]]) {
      assert.deepEqual(await cli(argv), { code: 0, out: `${VERSION}\n`, err: "" }, argv.join(" "));
    }
    for (const argv of [["--version", "--json"], ["--json", "-v"]]) {
      const got = await cli(argv);
      assert.equal(got.code, 0, got.err);
      assert.deepEqual(JSON.parse(got.out), { version: VERSION }, argv.join(" "));
    }
    assert.deepEqual(readdirSync(home), [], "no login and no catalog written");
    const help = await cli(["help"]);
    assert.equal(help.code, 0, help.err);
    assert.match(help.out, /^ {2}--version, -v +the CLI's own version, without a login or a server$/m);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("--version nach dem Befehl bleibt die Eingabe der Operation: agents restore --version 1 holt die erste Version zurück", () =>
  withCli(async ({ cli, rt }) => {
    const doc = { name: "cli-agent", description: "Erste Fassung", tools: ["notify.log"], triggers: [{ id: "alles", source: "cli-postfach", match: { subject_contains: ["Test"] } }] };
    assert.ok((await rt.agentRegistry.saveAgent(doc)).ok);
    assert.ok((await rt.agentRegistry.saveAgent({ ...doc, description: "Zweite Fassung" })).ok);
    const got = await cli(["agents", "restore", "cli-agent", "--version", "1", "--json"]);
    assert.equal(got.code, 0, got.err);
    const body = JSON.parse(got.out) as { restored_from: number; agent: { description: string } };
    assert.equal(body.restored_from, 1);
    assert.equal(body.agent.description, "Erste Fassung");
  }));

test("Bündel: ergando.mjs --version sagt die Version, die der Build hineinschrieb, für sich allein, ohne Anmeldung und ohne Server", async () => {
  assert.ok(existsSync(BUNDLE), "npm run build baut das Bündel");
  const home = mkdtempSync(join(tmpdir(), "ergando-cli-home-"));
  try {
    // As /cli/ergando.mjs installs it: the file alone, with no package.json near it to read
    const alone = join(home, "bin", "ergando.mjs");
    mkdirSync(dirname(alone));
    writeFileSync(alone, readFileSync(BUNDLE));
    for (const flag of ["--version", "-v"]) {
      const got = await new Promise<Call>((done) => {
        execFile(process.execPath, [alone, flag], { env: { PATH: process.env.PATH ?? "", HOME: home }, cwd: home, timeout: 60_000 }, (error, stdout, stderr) => {
          done({ code: error ? 1 : 0, out: stdout, err: stderr });
        });
      });
      assert.deepEqual(got, { code: 0, out: `${VERSION}\n`, err: "" }, flag);
    }
    assert.deepEqual(readdirSync(home), ["bin"], "no login and no catalog written");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
