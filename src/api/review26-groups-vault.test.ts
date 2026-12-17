// Vaults stay in their group. A vault in the trash comes back only for those
// who reach its group, and only in its own group: mcp_servers.create (auth
// oauth) by a token of group sued must not take group nord's vault from the
// trash as if it were missing and make it again in sued's group, with nord's
// archived entries, which credentials.set brings back. And as a second line,
// a source or an MCP server opens only vaults of its own group when it
// resolves a ${vault:…} reference: one saved past the check (by a token that
// reaches every group) gets a clear reason instead of another group's value.

import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { withTenants, type TenantWorld } from "../testing/tenants.js";

const ENV = { ERGANDO_MASTER_KEY: randomBytes(32).toString("base64"), ERGANDO_MCP_ALLOW_LOCAL: "true" };

async function ok(w: TenantWorld, token: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: unknown): Promise<Record<string, unknown>> {
  const res = await w.call(token, method, url, body);
  assert.ok(res.status === 200 || res.status === 201, `${method} ${url}: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
}

async function groups(w: TenantWorld): Promise<{ start: string; sued: string }> {
  const start = w.tenants["alpha"]!.start;
  await ok(w, start, "POST", "/api/groups", { id: "nord", name: "Nord" });
  await ok(w, start, "POST", "/api/groups", { id: "sued", name: "Süd" });
  const sued = String((await ok(w, start, "POST", "/api/tokens", { name: "sued-token", rights: "full", groups: ["sued"] }))["token"]);
  return { start, sued };
}

async function vaultRow(w: TenantWorld, start: string, name: string): Promise<{ group?: string; archived_at?: string } | undefined> {
  const vaults = (await ok(w, start, "GET", "/api/vaults"))["vaults"] as Array<{ name: string; group?: string; archived_at?: string }>;
  return vaults.find((v) => v.name === name);
}

test("Gruppen: ein Tresor im Papierkorb kommt nur in seiner Gruppe zurück, nicht über mcp_servers.create", () =>
  withTenants(
    ["alpha"],
    async (w) => {
      const { start, sued } = await groups(w);
      await ok(w, start, "POST", "/api/vaults", { name: "nord-tresor", description: "Nord", group: "nord" });
      await ok(w, start, "PUT", "/api/credentials/nord-tresor/imap-passwort", { value: "geheim-nord", description: "IMAP von Nord" });
      const preview = await ok(w, start, "DELETE", "/api/vaults/nord-tresor");
      await ok(w, start, "DELETE", `/api/vaults/nord-tresor?confirm_token=${encodeURIComponent(String(preview["confirm_token"]))}`);

      // sued makes it neither directly nor as the vault of an OAuth login
      assert.equal((await w.call(sued, "POST", "/api/vaults", { name: "nord-tresor" })).status, 409);
      const made = await w.call(sued, "POST", "/api/mcp-servers", { name: "sued-mcp", url: "http://127.0.0.1:9/mcp", auth: "oauth", credential: "${vault:nord-tresor/mcp-sued}" });
      assert.equal(made.status, 404, JSON.stringify(made.json));
      const row = await vaultRow(w, start, "nord-tresor");
      assert.equal(row?.group, "nord");
      assert.ok(row?.archived_at, "still in the trash");
      assert.equal((await w.call(sued, "PUT", "/api/credentials/nord-tresor/imap-passwort", { value: "von-sued" })).status, 404);

      // Not even a token that reaches every group brings it back in another group
      const elsewhere = await w.call(start, "POST", "/api/mcp-servers", { name: "sued-mcp", url: "http://127.0.0.1:9/mcp", auth: "oauth", credential: "${vault:nord-tresor/mcp-sued}", group: "sued" });
      assert.equal(elsewhere.status, 409, JSON.stringify(elsewhere.json));
      assert.equal(elsewhere.json["code"], "other_group");
      const named = await w.call(start, "POST", "/api/vaults", { name: "nord-tresor", group: "sued" });
      assert.equal(named.status, 409, JSON.stringify(named.json));
      assert.equal(named.json["code"], "other_group");
      assert.equal((await vaultRow(w, start, "nord-tresor"))?.group, "nord");
      // Made again without a group, it is nord's again
      const back = await ok(w, start, "POST", "/api/vaults", { name: "nord-tresor" });
      assert.equal((back["vault"] as { group: string }).group, "nord");
      // An OAuth login of nord's own server may bring a vault of nord back from the trash
      const nord = String((await ok(w, start, "POST", "/api/tokens", { name: "nord-token", rights: "full", groups: ["nord"] }))["token"]);
      await ok(w, start, "POST", "/api/vaults", { name: "nord-oauth", group: "nord" });
      const p2 = await ok(w, start, "DELETE", "/api/vaults/nord-oauth");
      await ok(w, start, "DELETE", `/api/vaults/nord-oauth?confirm_token=${encodeURIComponent(String(p2["confirm_token"]))}`);
      await ok(w, nord, "POST", "/api/mcp-servers", { name: "nord-mcp", url: "http://127.0.0.1:9/mcp", auth: "oauth", credential: "${vault:nord-oauth/mcp-nord}" });
      const again = await vaultRow(w, start, "nord-oauth");
      assert.equal(again?.group, "nord");
      assert.equal(again?.archived_at, undefined);
    },
    ENV,
  ));

test("Gruppen: Quellen und MCP-Server lösen ${vault:…} nur in Tresoren ihrer Gruppe auf", () =>
  withTenants(
    ["alpha"],
    async (w) => {
      const { start } = await groups(w);
      await ok(w, start, "POST", "/api/vaults", { name: "sued-tresor", group: "sued" });
      await ok(w, start, "PUT", "/api/credentials/sued-tresor/pw", { value: "geheim-sued" });
      // Saved by a token that reaches every group, past the check a token of a group meets
      const params = { host: "imap.example.com", user: "postfach@example.com", password: "${vault:sued-tresor/pw}" };
      await ok(w, start, "POST", "/api/sources", { source: { name: "nord-postfach", kind: "imap", params }, group: "nord" });
      await ok(w, start, "POST", "/api/sources", { source: { name: "sued-postfach", kind: "imap", params }, group: "sued" });
      const list = (await ok(w, start, "GET", "/api/sources"))["sources"] as Array<{ name: string; error?: unknown }>;
      const nordRow = list.find((s) => s.name === "nord-postfach");
      assert.match(JSON.stringify(nordRow?.error ?? null), /another group|anderen Gruppe/, JSON.stringify(nordRow));
      assert.equal(list.find((s) => s.name === "sued-postfach")?.error, undefined, "a source of the vault's own group opens it");

      const rt = await w.host.runtime("alpha");
      assert.ok(!("refused" in rt));
      // An MCP server's key or client secret: the same
      await assert.rejects(rt.mcp!.resolveSecret("${vault:sued-tresor/pw}", "nord"), /another group|anderen Gruppe/);
      assert.equal(await rt.mcp!.resolveSecret("${vault:sued-tresor/pw}", "sued"), "geheim-sued");
      // What belongs to the whole tenant (a provider, a library) names no group and opens it as before
      assert.equal(await rt.vault!.resolve("sued-tresor", "pw"), "geheim-sued");
    },
    ENV,
  ));
