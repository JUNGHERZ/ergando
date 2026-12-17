// The server's part of a sign-in at an external MCP server through the
// one-time link: how it ended is noted on the server, so the web UI can show a
// failure on the server's page.

import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import { startFakeMcp } from "../testing/mcp-fake.js";

type Json = Record<string, unknown>;
const auth = { authorization: `Bearer ${TOKEN}` };

async function call(app: FastifyInstance, method: "GET" | "POST", url: string, body?: Json): Promise<{ status: number; json: Json; text: string }> {
  const res = await app.inject({ method, url, headers: auth, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, json: res.json<Json>(), text: res.body };
}

/** A sign-in up to the authorization server's answer: the link opened, the authorization server asked; its answer's address */
async function signInUntilAnswer(app: FastifyInstance, server: string): Promise<URL> {
  const login = await call(app, "POST", `/api/mcp-servers/${server}/login`);
  assert.equal(login.status, 200, login.text);
  const opened = await app.inject({ method: "GET", url: new URL(String(login.json.link)).pathname });
  assert.equal(opened.statusCode, 302, opened.body);
  const answer = await fetch(String(opened.headers.location), { redirect: "manual" });
  assert.equal(answer.status, 302);
  return new URL(answer.headers.get("location") ?? "");
}

test("Oberfläche: wie eine Anmeldung über den Link ausging, steht am Server, ein Fehlschlag mit Grund und Einzelheit, ohne seine rev zu ändern; eine fremde Antwort vermerkt nichts", async () => {
  // The authorization server answers with an iss other than its own: the callback refuses it
  const fake = await startFakeMcp({ auth: "oauth", as: { iss: "wrong" }, tools: [{ name: "suchen", description: "Sucht." }] });
  try {
    await withServer(
      async (rt, app) => {
        (rt.config as { publicUrl: string }).publicUrl = "http://127.0.0.1:9";
        const created = await call(app, "POST", "/api/mcp-servers", { name: "wiki", url: fake.url, auth: "oauth" });
        assert.equal(created.status, 200, created.text);
        const rev = Number((created.json.server as Json).rev);
        assert.equal((created.json.server as Json).last_login, undefined, "noch keine Anmeldung");

        // A wrong iss: the page says so, and the server notes it
        const back = await signInUntilAnswer(app, "wiki");
        const page = await app.inject({ method: "GET", url: `${back.pathname}${back.search}` });
        assert.equal(page.statusCode, 502, page.body.slice(0, 300));
        let server = (await call(app, "GET", "/api/mcp-servers/wiki")).json.server as Json;
        let last = server.last_login as Json | undefined;
        assert.ok(last, "der Ausgang steht am Server");
        assert.equal(last.ok, false);
        assert.equal(last.problem, "iss");
        assert.ok(!Number.isNaN(Date.parse(String(last.at))), String(last.at));
        assert.equal(server.rev, rev, "ein Anmeldeversuch ändert die rev nicht");
        assert.equal(((server.login as Json).state), "needs_login");
        const listed = ((await call(app, "GET", "/api/mcp-servers")).json.servers as Json[]).find((s) => s.name === "wiki");
        assert.equal((listed?.last_login as Json | undefined)?.problem, "iss", "auch in der Liste");

        // Refused at the authorization server: the problem and its words
        const second = await signInUntilAnswer(app, "wiki");
        const state = second.searchParams.get("state") ?? "";
        const denied = await app.inject({ method: "GET", url: `/oauth/mcp-callback?state=${encodeURIComponent(state)}&error=access_denied&error_description=${encodeURIComponent("Nicht freigegeben")}` });
        assert.equal(denied.statusCode, 502);
        server = (await call(app, "GET", "/api/mcp-servers/wiki")).json.server as Json;
        last = server.last_login as Json;
        assert.equal(last.problem, "denied");
        assert.equal(last.detail, "access_denied: Nicht freigegeben");

        // An answer that belongs to no sign-in names no server: nothing is noted
        const stray = await app.inject({ method: "GET", url: `/oauth/mcp-callback?state=${randomBytes(8).toString("hex")}&code=x` });
        assert.equal(stray.statusCode, 400);
        assert.deepEqual(((await call(app, "GET", "/api/mcp-servers/wiki")).json.server as Json).last_login, last);
      },
      { ERGANDO_MCP_ALLOW_LOCAL: "true", ERGANDO_MASTER_KEY: randomBytes(32).toString("base64") },
    );
  } finally {
    await fake.close();
  }
});
