// Tests for the MCP server with the official SDK client in the
// same process, over real HTTP: parity (every catalog operation is a REST
// route and an MCP tool), bearer auth, and an agent's life by MCP alone.

import { strict as assert } from "node:assert";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { OPERATIONS } from "../api/operations.js";
import { toolName } from "../api/catalog.js";
import { TOKEN, withServer } from "../testing/server.js";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { de } from "../i18n/de.js";
import { en } from "../i18n/en.js";
import { publicBase, toolTitle } from "./mcp.js";

type Json = Record<string, unknown>;

async function connect(app: FastifyInstance, token = TOKEN): Promise<{ client: Client; close: () => Promise<void> }> {
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const client = new Client({ name: "ergando-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return { client, close: () => client.close() };
}

/** The JSON a tool answered with. */
function body(result: unknown): Json {
  const content = (result as { content: Array<{ type: string; text: string }> }).content;
  return JSON.parse(content[0]?.text ?? "{}") as Json;
}

test("MCP: jede Operation ist REST-Route und MCP-Werkzeug (Parität)", () =>
  withServer(async (_rt, app) => {
    const { client, close } = await connect(app);
    try {
      const { tools } = await client.listTools();
      // The tenants' operations are the admin token's: a tenant's token does not see them, the admin token sees them alone
      const inTenant = OPERATIONS.filter((o) => !o.admin);
      assert.deepEqual(tools.map((t) => t.name).sort(), inTenant.map(toolName).sort(), "MCP-Werkzeuge = Katalog ohne die Mandanten-Verwaltung");
      assert.deepEqual(
        OPERATIONS.filter((o) => o.admin).map((o) => o.name).sort(),
        ["tenants.create", "tenants.delete", "tenants.get", "tenants.list", "tenants.pause", "tenants.renew", "tenants.resume", "tenants.update", "tenants.usage"],
      );
      for (const o of OPERATIONS) {
        assert.ok(app.hasRoute({ method: o.method, url: o.path }), `${o.name}: REST-Route ${o.method} ${o.path}`);
        if (o.admin) continue;
        const tool = tools.find((t) => t.name === toolName(o));
        assert.equal(tool?.description, o.description, `${o.name}: dieselbe Beschreibung`);
        assert.equal(tool?.inputSchema.type, "object");
        assert.equal(tool?.annotations?.destructiveHint, o.effect === "delete" || Boolean(o.destructive), `${o.name}: Löschen und endgültiges Ersetzen sind gekennzeichnet`);
        assert.equal(tool?.annotations?.readOnlyHint, o.effect === "read");
        // A dry run changes nothing, but it calls a model and costs: not idempotent, open world
        assert.equal(tool?.annotations?.idempotentHint, o.effect === "read" && !o.costs, `${o.name}: idempotent nur ohne Kosten`);
        assert.equal(tool?.annotations?.openWorldHint, Boolean(o.costs || o.external));
      }
      // Named here, not taken from the flags: an operation that calls a model or leaves Ergando must say so
      assert.deepEqual(OPERATIONS.filter((o) => o.costs).map((o) => o.name).sort(), ["agents.backfill", "agents.dryrun", "agents.run", "assistant.ask", "assistant.filter", "providers.test", "runs.retry", "sources.backfill"]);
      assert.deepEqual(OPERATIONS.filter((o) => o.external).map((o) => o.name).sort(), ["libraries.sync", "mcp_servers.login", "mcp_servers.pin", "mcp_servers.test", "models.list", "runners.test", "sources.backfill", "sources.test"]);
      // Replacing a secret cannot be undone: a client that runs harmless tools on its own asks first;
      // neither can thinning a memory store's history, nor replacing a tenant's tokens
      assert.deepEqual(OPERATIONS.filter((o) => o.destructive).map((o) => o.name).sort(), ["credentials.set", "memory.compact", "tenants.renew"]);
      assert.equal(tools.find((t) => t.name === "credentials_set")?.annotations?.destructiveHint, true);
      const info = client.getServerVersion();
      assert.equal(info?.name, "ergando");
      assert.match(client.getInstructions() ?? "", /confirm_token/);
    } finally {
      await close();
    }
  }));

test("MCP: ohne gültiges Token kein Zugang", () =>
  withServer(async (_rt, app) => {
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer falsch" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, 401);
    const get = await fetch(`http://127.0.0.1:${port}/mcp`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(get.status, 405, "zustandslos: kein GET-Stream");
  }));

test("MCP: keine Batches, und die ganze Nachricht unter derselben Grenze", () =>
  withServer(async (_rt, app) => {
    const post = (body: unknown) =>
      app.inject({
        method: "POST",
        url: "/mcp",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${TOKEN}` },
        payload: JSON.stringify(body),
      });
    // A hundred calls in one request would multiply the bound on each call's input
    const batch = await post(Array.from({ length: 3 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "tools/list" })));
    assert.equal(batch.statusCode, 400);
    assert.match(batch.body, /Batches are not supported/);
    // Values outside the tool's arguments count too
    const meta = await post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { many: Array.from({ length: 6000 }, () => 0) } } });
    assert.equal(meta.statusCode, 400);
    assert.match(meta.body, /more than 5000 values/);
  }));

test("MCP: ein Agent allein über MCP — anlegen, lesen, Fehler mit Hinweis, löschen in zwei Schritten", () =>
  withServer(async (_rt, app) => {
    const { client, close } = await connect(app);
    try {
      const source = await client.callTool({ name: "sources_create", arguments: { source: { name: "mcp-postfach", kind: "fake" } } });
      assert.notEqual(source.isError, true, JSON.stringify(source));

      const agent = {
        name: "mcp-agent",
        description: "Über MCP angelegt",
        tools: ["notify.log"],
        triggers: [{ id: "alles", source: "mcp-postfach", match: { subject_contains: ["MCP"] } }],
      };
      const created = await client.callTool({ name: "agents_create", arguments: { agent } });
      assert.notEqual(created.isError, true, JSON.stringify(created));
      assert.equal((created.structuredContent as Json | undefined)?.created, true);

      const got = await client.callTool({ name: "agents_get", arguments: { name: "mcp-agent" } });
      assert.equal((body(got).spec as Json).description, "Über MCP angelegt");

      // An invalid change: the model sees code and issues, not a transport error
      const bad = await client.callTool({
        name: "agents_update",
        arguments: { name: "mcp-agent", agent: { ...agent, policy: { forward_recipents: ["x@example.de"] } } },
      });
      assert.equal(bad.isError, true);
      assert.equal(body(bad).code, "invalid_input");
      assert.ok(JSON.stringify(body(bad).issues).includes("forward_recipents"));

      const run = await client.callTool({ name: "agents_run", arguments: { name: "mcp-agent" } });
      assert.equal(typeof body(run).jobId, "string");

      const preview = await client.callTool({ name: "agents_delete", arguments: { name: "mcp-agent" } });
      assert.equal(body(preview).done, false);
      const token = String(body(preview).confirm_token);
      const done = await client.callTool({ name: "agents_delete", arguments: { name: "mcp-agent", confirm_token: token } });
      assert.equal(body(done).done, true);
      const gone = await client.callTool({ name: "agents_get", arguments: { name: "mcp-agent" } });
      assert.equal(gone.isError, true);
      assert.equal(body(gone).code, "not_found");

      const unknown = await client.callTool({ name: "gibt_es_nicht", arguments: {} });
      assert.equal(unknown.isError, true);
    } finally {
      await close();
    }
  }));

test("MCP: Titel, Website und Icons des Servers, Werkzeug-Titel in der Sprache des Aufrufers", () =>
  withServer(async (rt, app) => {
    // Every operation has a title in both languages, and no title is left over
    const titles = (catalog: Record<string, string>) => Object.keys(catalog).filter((k) => k.startsWith("tool.")).sort();
    const wanted = OPERATIONS.map((o) => `tool.${o.name}`).sort();
    assert.deepEqual(titles(en), wanted, "en: ein Titel je Operation");
    assert.deepEqual(titles(de), wanted, "de: ein Titel je Operation");
    for (const o of OPERATIONS) {
      assert.ok(toolTitle("de", o) && toolTitle("de", o) !== toolTitle("en", o), `${o.name}: deutscher Titel`);
    }
    // The icons are files of the web UI, served without a token
    for (const file of ["icon-512.png", "icon-192.png", "ergando-favicon.svg"]) {
      assert.ok(existsSync(fileURLToPath(new URL(`../../ui/assets/${file}`, import.meta.url))), `ui/assets/${file}`);
    }

    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const open = async (query: string, headers: Record<string, string> = {}) => {
      const client = new Client({ name: "ergando-test", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp${query}`), {
        requestInit: { headers: { Authorization: `Bearer ${TOKEN}`, ...headers } },
      });
      await client.connect(transport);
      return client;
    };
    const titleOf = async (client: Client, tool: string) => {
      const { tools } = await client.listTools();
      const found = tools.find((t) => t.name === tool);
      assert.equal(found?.annotations?.title, found?.title, `${tool}: annotations.title wie title`);
      return found?.title;
    };

    const plain = await open("");
    try {
      const info = plain.getServerVersion();
      assert.equal(info?.name, "ergando");
      assert.equal(info?.title, "Ergando");
      assert.equal(info?.websiteUrl, `http://127.0.0.1:${port}/ui/`, "ohne ERGANDO_PUBLIC_URL die Adresse der Anfrage");
      assert.deepEqual(
        info?.icons?.map((i) => [i.src, i.mimeType, i.sizes]),
        [
          [`http://127.0.0.1:${port}/ui/assets/icon-512.png`, "image/png", ["512x512"]],
          [`http://127.0.0.1:${port}/ui/assets/icon-192.png`, "image/png", ["192x192"]],
          [`http://127.0.0.1:${port}/ui/assets/ergando-favicon.svg`, "image/svg+xml", ["any"]],
        ],
      );
      assert.equal(await titleOf(plain, "agents_list"), "List agents", "ohne Sprache Englisch");
      const { tools } = await plain.listTools();
      const op = OPERATIONS.find((o) => o.name === "runs.approve")!;
      assert.equal(tools.find((t) => t.name === "runs_approve")?.description, op.description, "Beschreibungen bleiben englisch");
    } finally {
      await plain.close();
    }

    const german = await open("?lang=de");
    try {
      assert.equal(await titleOf(german, "agents_list"), "Agenten auflisten");
      assert.equal(await titleOf(german, "credentials_set"), "Wert im Tresor setzen");
      const { resourceTemplates } = await german.listResourceTemplates();
      assert.deepEqual(resourceTemplates.map((r) => r.title).sort(), ["Ergebnis eines Laufs", "Kapitel des Handbuchs"]);
      // Errors follow the same language
      const res = await german.callTool({ name: "agents_get", arguments: { name: "gibt-es-nicht" } });
      assert.equal(res.isError, true);
      assert.match(body(res).error as string, /existiert nicht|gibt es nicht/);
    } finally {
      await german.close();
    }

    const header = await open("", { "accept-language": "de-DE,de;q=0.9" });
    try {
      assert.equal(await titleOf(header, "runs_cancel"), "Lauf abbrechen", "Accept-Language ohne ?lang=");
    } finally {
      await header.close();
    }
    const wins = await open("?lang=en", { "accept-language": "de" });
    try {
      assert.equal(await titleOf(wins, "runs_cancel"), "Cancel a run", "?lang= vor Accept-Language");
    } finally {
      await wins.close();
    }
    const unknown = await open("?lang=fr", { "accept-language": "de" });
    try {
      assert.equal(await titleOf(unknown, "runs_cancel"), "Lauf abbrechen", "eine unbekannte Sprache zählt nicht");
    } finally {
      await unknown.close();
    }

    // ERGANDO_PUBLIC_URL wins over the address of the request
    (rt.config as { publicUrl: string }).publicUrl = "https://ergando.example";
    const pub = await open("");
    try {
      const info = pub.getServerVersion();
      assert.equal(info?.websiteUrl, "https://ergando.example/ui/");
      assert.equal(info?.icons?.[0]?.src, "https://ergando.example/ui/assets/icon-512.png");
    } finally {
      await pub.close();
    }
  }));

test("MCP: die Adresse für Website und Icons", () => {
  const req = (headers: Record<string, string | undefined>, protocol = "http") => ({ headers, protocol }) as unknown as FastifyRequest;
  assert.equal(publicBase(req({ host: "localhost:8787" }), "https://ergando.example"), "https://ergando.example", "ERGANDO_PUBLIC_URL zuerst");
  assert.equal(publicBase(req({ host: "localhost:8787" }), ""), "http://localhost:8787");
  assert.equal(publicBase(req({ host: "ergando.example.com", "x-forwarded-proto": "https" }), ""), "https://ergando.example.com", "hinter einem Proxy");
  assert.equal(publicBase(req({ host: "ergando.example.com", "x-forwarded-proto": "javascript" }), ""), "http://ergando.example.com", "nur http oder https");
  assert.equal(publicBase(req({ host: "[::1]:8787" }), ""), "http://[::1]:8787");
  for (const host of [undefined, "", "evil.example/pfad", "a b", "x\"onerror", "host:99999999"]) {
    assert.equal(publicBase(req({ host }), ""), undefined, `kein Host aus ${JSON.stringify(host)}`);
  }
});
