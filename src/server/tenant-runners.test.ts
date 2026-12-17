// The runner operations in tenants: runners belong to the installation and
// are managed in the default tenant. Another tenant, and a token limited to
// groups, read only the runners the tenant may use, without address, token
// reference and tenants; adding, changing, testing and deleting answer 403
// (installation_scope in another tenant, group_scope to a token limited to
// groups). A runner that names tenants serves those only; the implicit runner
// serves every tenant until runners.update names some, and an empty list makes
// it serve every tenant again.

import { strict as assert } from "node:assert";
import test from "node:test";
import { withTenants } from "../testing/tenants.js";
import { TOKEN } from "../testing/server.js";

type Json = Record<string, unknown>;

const rowsOf = (json: Json): Json[] => (json["runners"] as Json[] | undefined) ?? [];
const names = (json: Json): string[] => rowsOf(json).map((r) => String(r["name"]));

test("Runner in Mandanten: andere Mandanten lesen nur die Runner, die sie nutzen dürfen, ohne Adresse und Token, und ändern keinen", () =>
  withTenants(["acme"], async (w) => {
    const acme = w.tenants["acme"]!.start;
    // The implicit runner serves every tenant while it names none
    const listed = await w.call(acme, "GET", "/api/runners");
    assert.equal(listed.status, 200, JSON.stringify(listed.json));
    assert.deepEqual(names(listed.json), ["default"]);
    for (const row of rowsOf(listed.json)) {
      for (const key of ["url", "token", "tenants", "description", "priority", "max_sandboxes", "rev"]) assert.ok(!(key in row), `no ${key} for another tenant`);
    }
    // Adding, changing, testing and deleting are the installation's
    const refused = [
      await w.call(acme, "POST", "/api/runners", { name: "acme-runner", url: "https://runner.example.org", token: "${vault:anbindungen/r}" }),
      await w.call(acme, "PUT", "/api/runners/default", { description: "acme" }),
      await w.call(acme, "POST", "/api/runners/default/test", {}),
      await w.call(acme, "DELETE", "/api/runners/default"),
    ];
    assert.deepEqual(
      refused.map((r) => [r.status, r.json["code"]]),
      Array.from({ length: 4 }, () => [403, "installation_scope"]),
    );

    // In the default tenant the manager names the tenants a runner serves; one that is not there is refused
    const unknown = await w.call(TOKEN, "PUT", "/api/runners/default", { tenants: ["nirgends"] });
    assert.equal(unknown.status, 400, JSON.stringify(unknown.json));
    assert.match(JSON.stringify(unknown.json), /nirgends/);
    const own = await w.call(TOKEN, "PUT", "/api/runners/default", { tenants: ["default"] });
    assert.equal(own.status, 200, JSON.stringify(own.json));
    assert.deepEqual((own.json["runner"] as Json)["tenants"], ["default"]);
    // The manager sees it with its tenants; acme no longer at all
    const managed = await w.call(TOKEN, "GET", "/api/runners");
    assert.deepEqual(rowsOf(managed.json).map((r) => [r["name"], r["tenants"], "url" in r]), [["default", ["default"], true]]);
    assert.deepEqual(names((await w.call(acme, "GET", "/api/runners")).json), []);
    assert.equal((await w.call(acme, "GET", "/api/runners/default")).status, 404);
    // Named for acme (by a comma-separated list as the remote CLI sends it), it serves acme again; empty: every tenant again (the implicit runner)
    const both = await w.call(TOKEN, "PUT", "/api/runners/default", { tenants: "default, acme" });
    assert.deepEqual((both.json["runner"] as Json)["tenants"], ["default", "acme"]);
    assert.deepEqual(names((await w.call(acme, "GET", "/api/runners")).json), ["default"]);
    const got = await w.call(acme, "GET", "/api/runners/default");
    assert.equal(got.status, 200);
    assert.ok(!("url" in (got.json["runner"] as Json)) && !("tenants" in (got.json["runner"] as Json)));
    const every = await w.call(TOKEN, "PUT", "/api/runners/default", { tenants: [] });
    assert.deepEqual((every.json["runner"] as Json)["tenants"], ["*"]);
    assert.deepEqual(names((await w.call(acme, "GET", "/api/runners")).json), ["default"]);
    assert.equal((await w.call(TOKEN, "GET", "/api/runners/default")).json["runner"] !== undefined, true);

    // A token limited to groups in the default tenant reads as another tenant does and changes nothing
    const made = await w.call(TOKEN, "POST", "/api/tokens", { name: "nur-standard", rights: "full", groups: ["default"] });
    assert.equal(made.status, 200, JSON.stringify(made.json));
    const limited = String(made.json["token"]);
    const seen = await w.call(limited, "GET", "/api/runners");
    assert.equal(seen.status, 200);
    assert.deepEqual(names(seen.json), ["default"]);
    assert.ok(!("url" in rowsOf(seen.json)[0]!) && !("tenants" in rowsOf(seen.json)[0]!));
    const write = await w.call(limited, "PUT", "/api/runners/default", { description: "x" });
    assert.deepEqual([write.status, write.json["code"]], [403, "group_scope"]);
  }));
