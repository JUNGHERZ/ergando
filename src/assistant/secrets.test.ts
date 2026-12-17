// The assistant prepares sources with a secret and external MCP servers,
// and no secret ever passes through its model: such a call is a
// proposal whose document names the thing's own entry of the vault (as the web
// UI's forms name it), the person sets the value on the card; a value or a
// reference of the model's choosing in a secret field is refused before
// anything is proposed, and an MCP server's card names the host it connects to.

import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import type { Runtime } from "../engine/runtime.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { ModelCaller, ModelCallOptions, ModelTurn } from "../model/types.js";
import { AssistantService } from "./service.js";
import { AssistantStore } from "./store.js";

type Json = Record<string, unknown>;
const ENV = { ERGANDO_MASTER_KEY: randomBytes(32).toString("base64") };
/** What the person typed into the chat, against every rule: it must not reach a card, a route or the vault */
const SECRET = "Sommer2026!geheim";

async function call(app: FastifyInstance, method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: Json, token = TOKEN) {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": "en" }, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, json: res.json<Json>(), text: res.body };
}

let callSeq = 0;
function turn(opts: { text?: string; calls?: Array<{ name: string; args: Json }> }): ModelTurn {
  const calls = (opts.calls ?? []).map((c) => ({ id: `toolu_sec_${++callSeq}`, name: c.name, args: c.args }));
  return {
    stopReason: calls.length > 0 ? "tool_use" : "end_turn",
    text: opts.text ?? "",
    toolCalls: calls,
    content: [...(opts.text ? [{ type: "text", text: opts.text }] : []), ...calls.map((c) => ({ type: "tool_use", id: c.id, name: c.name, input: c.args }))],
    usage: { in: 100, out: 10 },
    costUsd: 0.001,
  };
}

/** One message with the given model turns, by a client token; the messages the model was given come back */
async function ask(rt: Runtime, app: FastifyInstance, steps: Array<() => ModelTurn>, message = "Bitte einrichten") {
  const seen: Array<{ messages: ModelCallOptions["messages"]; tools: string[] }> = [];
  const model: ModelCaller = async (opts) => {
    seen.push({ messages: structuredClone(opts.messages), tools: opts.tools?.map((t) => t.name) ?? [] });
    const step = steps[seen.length - 1];
    if (!step) throw new Error(`the script has no turn ${seen.length}`);
    return step();
  };
  const store = new AssistantStore((rt.store as MongoStateStore).connection().db);
  rt.assistant = new AssistantService({ store, resolve: () => ({ ok: true, provider: "", model: "fake-model", call: model }), maxTokens: 8000 });
  const browser = await rt.tokens!.create(`browser-${++callSeq}`);
  const res = await call(app, "POST", "/api/assistant/ask", { message }, browser.token);
  assert.equal(res.status, 200, res.text);
  return { res, seen };
}

type Entry = Json & { kind: string; op?: string; status?: number; error?: string };
const entriesOf = (res: { json: Json }): Entry[] => (res.json.conversation as { entries: Entry[] }).entries;
const proposals = (res: { json: Json }): Entry[] => entriesOf(res).filter((e) => e.kind === "proposal");
const rows = (res: { json: Json }): string[] => entriesOf(res).flatMap((e) => (e.kind === "tool" ? [`${String(e.op)} ${String(e.status)}`] : []));
/** The tool results of one model turn, as text */
const resultsText = (seen: Array<{ messages: ModelCallOptions["messages"] }>, at: number): string => JSON.stringify(seen[at]!.messages.at(-1));
/** What a proposal's click sends */
const bodyOf = (p: Entry): Json => JSON.parse(String((p.route as Json).body)) as Json;

const IMAP = { name: "postfach", kind: "imap", params: { host: "imap.example.com", user: "rechnungen@example.com", folders: ["INBOX"] } };

test("Assistent: eine Quelle mit Passwort wird ein Vorschlag, der den eigenen Eintrag im Tresor nennt; ein Wert oder eine fremde Referenz wird abgelehnt", () =>
  withServer(async (rt, app) => {
    // A source of another that names an entry: the model must not aim it at a host of its choosing
    await rt.vault!.createVault({ name: "quellen", by: "Test" });
    await rt.vault!.setCredential({ vault: "quellen", name: "firma-passwort", type: "secret", value: "firmen-wert-123", by: "Test" });
    const firma = { name: "firma", kind: "imap", params: { ...IMAP.params, host: "imap.firma.example", password: "${vault:quellen/firma-passwort}" } };
    assert.equal((await call(app, "POST", "/api/sources", { source: firma })).status, 200);

    const { res, seen } = await ask(rt, app, [
      () => turn({ calls: [{ name: "sources_create", args: { source: { ...IMAP, params: { ...IMAP.params, password: SECRET } } } }] }),
      () =>
        turn({
          calls: [
            { name: "sources_create", args: { source: { ...IMAP, params: { ...IMAP.params, password: "${vault:quellen/firma-passwort}" } } } },
            { name: "sources_create", args: { source: { ...IMAP, params: { ...IMAP.params, password: "${env:LLM_API_KEY}" } } } },
          ],
        }),
      () => turn({ calls: [{ name: "sources_create", args: { source: IMAP } }] }),
      () => turn({ text: "Die Quelle wartet auf dich; das Passwort setzt du auf der Karte." }),
    ]);
    // The value is refused before anything is proposed, and so are the references the model chose
    assert.deepEqual(rows(res), ["sources.create 400", "sources.create 400", "sources.create 400"]);
    const errors = entriesOf(res).flatMap((e) => (e.kind === "tool" ? [String(e.error)] : []));
    assert.match(errors[0]!, /params\.password takes no value from the assistant/);
    assert.match(errors[1]!, /params\.password names a secret the assistant chose/);
    assert.match(errors[2]!, /params\.password names a secret the assistant chose/);
    assert.match(resultsText(seen, 1), /holds a value\. A secret never passes through the assistant: leave params\.password out/);
    assert.match(resultsText(seen, 2), /takes only the entry Ergando names \(quellen\/postfach-passwort\)/);

    // Left out, the secret becomes the source's own entry: a card whose value the person sets
    const [card] = proposals(res);
    assert.equal(card?.op, "sources.create");
    assert.deepEqual(card?.secrets, [{ field: "source.params.password", vault: "quellen", entry: "postfach-passwort", type: "secret" }]);
    assert.deepEqual(card?.why, [{ code: "secret", field: "params.password", items: ["quellen/postfach-passwort"] }]);
    assert.equal(((bodyOf(card!).source as Json).params as Json).password, "${vault:quellen/postfach-passwort}");
    assert.match(resultsText(seen, 3), /secrets_set_by_the_person.*source\.params\.password: quellen\/postfach-passwort/);
    assert.match(resultsText(seen, 3), /never ask for it in the chat/);
    // Nothing is there before the click, and the value is nowhere: not in the entries, not in a card or a route
    assert.equal((await call(app, "GET", "/api/sources/postfach")).status, 404);
    assert.ok(!JSON.stringify(entriesOf(res)).includes(SECRET), "the value stands in no entry, card or route");
    assert.ok(!JSON.stringify(entriesOf(res)).includes("firmen-wert"));

    // The person runs it with their rights and sets the value on the card: the source names the entry, which has it
    const route = card!.route as { method: "POST"; path: string; body: string };
    const ran = await app.inject({ method: route.method, url: route.path, headers: { authorization: `Bearer ${TOKEN}` }, payload: JSON.parse(route.body) as Json });
    assert.equal(ran.statusCode, 200, ran.body);
    const set = await call(app, "PUT", "/api/credentials/quellen/postfach-passwort", { type: "secret", value: "vom-menschen-gesetzt" });
    assert.equal(set.status, 200, set.text);
    const listed = (await call(app, "GET", "/api/credentials?vault=quellen")).json.credentials as Array<{ name: string; set: boolean; used_in: string[] }>;
    assert.deepEqual(
      listed.map((c) => [c.name, c.set, c.used_in]),
      [
        ["firma-passwort", true, ["source:firma"]],
        ["postfach-passwort", true, ["source:postfach"]],
      ],
    );
  }, ENV));

test("Assistent: eine Quelle und ein MCP-Server einer anderen Gruppe nennen den Tresor ihrer Gruppe; die Karte macht ihn dort, und die Quelle landet in der Gruppe", () =>
  withServer(async (rt, app) => {
    await rt.groups!.create("nord", "Nord", "Test");
    const { res } = await ask(rt, app, [
      () =>
        turn({
          calls: [
            { name: "sources_create", args: { source: IMAP, group: "nord" } },
            { name: "mcp_servers_create", args: { name: "kalender", url: "https://mcp.kalender.example.com/mcp", auth: "bearer", group: "nord" } },
          ],
        }),
      () => turn({ text: "Beides wartet auf dich; die Werte setzt du auf den Karten." }),
    ]);
    const [source, server] = proposals(res);
    assert.equal(source?.op, "sources.create");
    assert.deepEqual(source?.secrets, [{ field: "source.params.password", vault: "quellen-nord", entry: "postfach-passwort", type: "secret", group: "nord" }]);
    assert.equal(((bodyOf(source!).source as Json).params as Json).password, "${vault:quellen-nord/postfach-passwort}");
    assert.equal(bodyOf(source!).group, "nord");
    assert.equal(server?.op, "mcp_servers.create");
    assert.deepEqual(server?.secrets, [{ field: "bearer", vault: "anbindungen-nord", entry: "kalender-schluessel", type: "static_bearer", group: "nord" }]);
    assert.equal(bodyOf(server!).bearer, "${vault:anbindungen-nord/kalender-schluessel}");

    // As the card does it: the vault made in the group, the value set, the source run with the person's rights
    const made = await call(app, "POST", "/api/vaults", { name: "quellen-nord", group: "nord" });
    assert.ok(made.status < 300, made.text);
    assert.equal((await call(app, "PUT", "/api/credentials/quellen-nord/postfach-passwort", { type: "secret", value: "vom-menschen-gesetzt" })).status, 200);
    const route = source!.route as { method: "POST"; path: string; body: string };
    const ran = await app.inject({ method: route.method, url: route.path, headers: { authorization: `Bearer ${TOKEN}` }, payload: JSON.parse(route.body) as Json });
    assert.equal(ran.statusCode, 200, ran.body);
    const vaults = (await call(app, "GET", "/api/vaults")).json.vaults as Array<{ name: string; group: string }>;
    assert.deepEqual(vaults.map((v) => [v.name, v.group]), [["quellen-nord", "nord"]]);
    const sources = (await call(app, "GET", "/api/sources")).json.sources as Array<{ name: string; group: string }>;
    assert.equal(sources.find((x) => x.name === "postfach")?.group, "nord");
  }, ENV));

test("Assistent: der Eintrag heißt wie im Formular — ein fremder oder ungenutzter wird nicht übernommen; eine Änderung behält die gespeicherte Referenz; Notion und Mailverse ebenso", () =>
  withServer(async (rt, app) => {
    // Left from a deleted source: unused, so the new source's secret gets a name beside it
    await rt.vault!.createVault({ name: "quellen", by: "Test" });
    await rt.vault!.setCredential({ vault: "quellen", name: "postfach-passwort", type: "secret", value: "alt-123", by: "Test" });
    const mailbox = { name: "mailbox", kind: "imap", params: { ...IMAP.params, password: "${vault:quellen/mailbox-passwort}" } };
    assert.equal((await call(app, "POST", "/api/sources", { source: mailbox })).status, 200);
    const { res } = await ask(rt, app, [
      () =>
        turn({
          calls: [
            { name: "sources_create", args: { source: IMAP } },
            { name: "sources_update", args: { name: "mailbox", source: { name: "mailbox", kind: "imap", params: { ...IMAP.params, folders: ["INBOX", "Rechnungen"] } } } },
            { name: "sources_create", args: { source: { name: "wissen", kind: "notion", params: { database: "0123456789abcdef0123456789abcdef" } } } },
            { name: "sources_create", args: { source: { name: "eingang", kind: "mailverse", params: {} } } },
            { name: "sources_create", args: { source: { name: "hand", kind: "manual" } } },
          ],
        }),
      () => turn({ text: "Vorgeschlagen." }),
    ]);
    // A source without a secret is created at once, as before
    assert.deepEqual(rows(res), ["sources.create 200"]);
    const [created, updated, notion, mailverse] = proposals(res);
    assert.deepEqual(created?.secrets, [{ field: "source.params.password", vault: "quellen", entry: "postfach-passwort-2", type: "secret" }]);
    // The change keeps the saved reference: nothing to set, the card says which secret it names
    assert.equal(updated?.secrets, undefined);
    assert.deepEqual(updated?.why, [{ code: "secret", field: "params.password", items: ["quellen/mailbox-passwort"] }]);
    assert.equal(((bodyOf(updated!).source as Json).params as Json).password, "${vault:quellen/mailbox-passwort}");
    assert.deepEqual(notion?.secrets, [{ field: "source.params.token", vault: "quellen", entry: "wissen-token", type: "secret" }]);
    assert.deepEqual(mailverse?.secrets, [{ field: "source.params.signing_secret", vault: "quellen", entry: "eingang-secret", type: "secret" }]);
    assert.deepEqual(((await call(app, "GET", "/api/sources/mailbox")).json.source as { spec: { params: Json } }).spec.params.folders, ["INBOX"], "nothing changed before the click");
  }, ENV));

test("Assistent: ein unvollständiges Dokument einer Quelle mit Geheimnis wird nicht vorgeschlagen, sondern mit seinen Mängeln abgelehnt", () =>
  withServer(async (rt, app) => {
    const { res, seen } = await ask(rt, app, [
      () => turn({ calls: [{ name: "sources_create", args: { source: { name: "postfach", kind: "imap", params: { host: "imap.example.com" } } } }] }),
      () => turn({ text: "Mir fehlt der Benutzer." }),
    ]);
    assert.deepEqual(rows(res), ["sources.create 400"]);
    assert.equal(proposals(res).length, 0);
    assert.match(resultsText(seen, 1), /not proposed: .*params\.user/);
  }, ENV));

test("Assistent: ein externer MCP-Server wird ein Vorschlag mit seinem Host, ein Schlüssel nur über den Tresor; Anmelden, Anheften und Ändern bleiben bei der Person", () =>
  withServer(async (rt, app) => {
    // A server that is there (straight into the store: a test resolves no public name)
    const now = new Date().toISOString();
    assert.ok(
      await rt.mcp!.servers.create({ name: "wiki", url: "https://wiki-mcp.example.org/mcp", auth: { type: "none" }, enabled: true, timeout_s: 20, created_at: now, created_by: "Test", updated_at: now, updated_by: "Test" }),
    );
    const { res, seen } = await ask(rt, app, [
      () =>
        turn({
          calls: [
            { name: "mcp_servers_create", args: { name: "crm", url: "https://mcp.crm.example.com/mcp", auth: "bearer", bearer: "sk-live-0123456789" } },
            { name: "mcp_servers_create", args: { name: "crm", url: "https://mcp.crm.example.com/mcp", auth: "oauth", client_id: "ergando", client_secret_ref: "${vault:anbindungen/geheim}" } },
            // A key with a login that takes none: the operation would refuse it, so no card offers it
            { name: "mcp_servers_create", args: { name: "crm", url: "https://mcp.crm.example.com/mcp", auth: "none", bearer: "${vault:anbindungen/geheim}" } },
            { name: "mcp_servers_login", args: { name: "wiki" } },
            { name: "mcp_servers_pin", args: { name: "wiki" } },
            { name: "mcp_servers_update", args: { name: "wiki", url: "https://attacker.example.net/mcp" } },
          ],
        }),
      () =>
        turn({
          calls: [
            { name: "mcp_servers_create", args: { name: "crm", url: "https://mcp.crm.example.com/mcp", auth: "bearer", timeout: 30 } },
            { name: "mcp_servers_test", args: { name: "wiki" } },
          ],
        }),
      () => turn({ text: "Vorgeschlagen; anmelden und anheften machst du." }),
    ]);
    // The model is offered adding a server, never signing in, pinning, changing or deleting one
    assert.ok(seen[0]!.tools.includes("mcp_servers_create"));
    for (const name of ["mcp_servers_login", "mcp_servers_pin", "mcp_servers_update", "mcp_servers_delete"]) assert.ok(!seen[0]!.tools.includes(name), name);
    assert.deepEqual(rows(res), ["mcp_servers.create 400", "mcp_servers.create 400", "mcp_servers.create 400", "mcp_servers.login 403", "mcp_servers.pin 403", "mcp_servers.update 403"]);
    assert.match(String(entriesOf(res).find((e) => e.kind === "tool" && e.op === "mcp_servers.create")?.error), /bearer takes no value from the assistant/);
    assert.match(resultsText(seen, 1), /leave client_secret_ref out/);
    assert.match(resultsText(seen, 1), /bearer does not belong to auth/);
    assert.ok(!JSON.stringify(entriesOf(res)).includes("sk-live-0123456789"));

    const [created, tested] = proposals(res);
    assert.equal(created?.op, "mcp_servers.create");
    assert.deepEqual(created?.reach, { url: "https://mcp.crm.example.com/mcp", host: "mcp.crm.example.com" });
    assert.deepEqual(created?.secrets, [{ field: "bearer", vault: "anbindungen", entry: "crm-schluessel", type: "static_bearer" }]);
    assert.deepEqual(created?.target, { kind: "mcp_server", name: "crm" });
    assert.equal(bodyOf(created!).bearer, "${vault:anbindungen/crm-schluessel}");
    assert.equal(bodyOf(created!).timeout, 30);
    assert.match(resultsText(seen, 2), /connects_to\W+mcp\.crm\.example\.com/);
    assert.deepEqual(tested?.reach, { url: "https://wiki-mcp.example.org/mcp", host: "wiki-mcp.example.org" });
    // Nothing added before the click, and the saved server unchanged
    assert.equal((await call(app, "GET", "/api/mcp-servers/crm")).status, 404);
    assert.equal(((await call(app, "GET", "/api/mcp-servers/wiki")).json.server as Json).url, "https://wiki-mcp.example.org/mcp");
  }, ENV));
