// Tests for a tenant's view of the installation's sandboxes: its own ids
// without the prefix and none of another tenant's, the same agent name in two
// tenants two sandboxes, the cap on sandboxes running at once, and deleting a
// tenant removes its sandboxes alone.

import { strict as assert } from "node:assert";
import test from "node:test";
import { FakeSandboxes } from "../testing/sandbox.js";
import { removeTenantSandboxes, tenantOfSandbox, tenantSandboxes } from "./tenant.js";
import { isSandboxId, SandboxRefusal, type SandboxSpec } from "./types.js";

function spec(id: string, agent: string): SandboxSpec {
  return { id, agent, scope: "agent", cpus: 1, memory_bytes: 256 * 1024 * 1024, pids: 64, network: "none", idle_stop_ms: 60_000 } as SandboxSpec;
}

test("Sandboxen je Mandant: eigene Kennungen ohne Präfix, keine des anderen, gleicher Agentenname zwei Sandboxen", async () => {
  const inner = new FakeSandboxes();
  const def = tenantSandboxes(inner, "default", () => undefined);
  const alpha = tenantSandboxes(inner, "alpha", () => undefined);
  const beta = tenantSandboxes(inner, "beta", () => undefined);
  assert.equal((await def.ensure(spec("agent-post", "post"))).id, "agent-post");
  assert.equal((await alpha.ensure(spec("agent-post", "post"))).id, "agent-post", "the tenant sees its id as before");
  assert.deepEqual([...inner.boxes.keys()].sort(), ["agent-post", "alpha.agent-post"], "two sandboxes, the default tenant's id unchanged");
  assert.ok(isSandboxId("alpha.agent-post"));
  assert.equal(tenantOfSandbox("alpha.agent-post"), "alpha");
  assert.equal(tenantOfSandbox("agent-post"), "default");

  assert.deepEqual((await alpha.list()).map((s) => s.id), ["agent-post"]);
  assert.deepEqual((await def.list()).map((s) => s.id), ["agent-post"]);
  assert.deepEqual(await beta.list(), []);
  assert.equal(await beta.status("agent-post"), null, "beta knows no sandbox of that id");
  assert.equal(await beta.stop("agent-post"), false);
  assert.equal(await beta.remove("agent-post"), false);
  assert.equal(inner.boxes.size, 2, "nothing of the others went");
  await alpha.exec("agent-post", { command: "true" } as never);
  assert.equal(inner.commands.at(-1)?.id, "alpha.agent-post");
});

test("Sandboxen je Mandant: höchstens so viele laufende wie erlaubt; Löschen des Mandanten nimmt nur seine mit", async () => {
  const inner = new FakeSandboxes();
  let max: number | undefined = 1;
  const alpha = tenantSandboxes(inner, "alpha", () => max);
  const beta = tenantSandboxes(inner, "beta", () => 1);
  await alpha.ensure(spec("agent-eins", "eins"));
  await beta.ensure(spec("agent-eins", "eins"));
  // The same sandbox again is no new one; another is one too many
  await alpha.ensure(spec("agent-eins", "eins"));
  await assert.rejects(alpha.ensure(spec("agent-zwei", "zwei")), SandboxRefusal);
  await alpha.stop("agent-eins");
  await alpha.ensure(spec("agent-zwei", "zwei"));
  max = undefined;
  await alpha.ensure(spec("agent-eins", "eins"));
  assert.equal(await removeTenantSandboxes(inner, "alpha"), 2);
  assert.deepEqual([...inner.boxes.keys()], ["beta.agent-eins"]);
  assert.equal(await removeTenantSandboxes(inner, "default"), 0);
});
