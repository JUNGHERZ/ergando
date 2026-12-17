// memory.redact by a token limited to a group reaches only the assistant's
// conversations of that group's tokens: its preview counts, and its
// confirmation rewrites, no conversation of another owner, so with `also` a
// token of group sued cannot ask whether a string stands in a conversation of
// group nord, nor clean it there. A token without groups still cleans every
// conversation of the tenant.

import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { AssistantService } from "../assistant/service.js";
import { AssistantStore } from "../assistant/store.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { withTenants, type TenantWorld } from "../testing/tenants.js";

const ENV = { ERGANDO_MASTER_KEY: randomBytes(32).toString("base64") };
const SECRET = "IBAN DE89 3704 0044 0532 0130 00";

async function ok(w: TenantWorld, token: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: unknown): Promise<Record<string, unknown>> {
  const res = await w.call(token, method, url, body);
  assert.ok(res.status === 200 || res.status === 201, `${method} ${url}: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
}

test("Gruppen: memory.redact einer Gruppe zählt und ändert nur die Gespräche ihrer Tokens", () =>
  withTenants(
    ["alpha"],
    async (w) => {
      const start = w.tenants["alpha"]!.start;
      await ok(w, start, "POST", "/api/groups", { id: "nord", name: "Nord" });
      await ok(w, start, "POST", "/api/groups", { id: "sued", name: "Süd" });
      const nord = String((await ok(w, start, "POST", "/api/tokens", { name: "nord-std", groups: ["nord"] }))["token"]);
      const suedStd = String((await ok(w, start, "POST", "/api/tokens", { name: "sued-std", groups: ["sued"] }))["token"]);
      const sued = String((await ok(w, start, "POST", "/api/tokens", { name: "sued-full", rights: "full", groups: ["sued"] }))["token"]);
      const rt = await w.host.runtime("alpha");
      assert.ok(!("refused" in rt));
      const call = async () => ({ stopReason: "end_turn", text: "Notiert.", toolCalls: [], content: [{ type: "text", text: "Notiert." }], usage: { in: 1, out: 1 }, costUsd: 0 });
      rt.assistant = new AssistantService({ store: new AssistantStore((rt.store as MongoStateStore).connection().db), resolve: () => ({ ok: true, provider: "", model: "fake-model", call }) as never, maxTokens: 8000 });
      // A person of nord and one of sued tell the assistant the same secret
      const nordConv = String(((await ok(w, nord, "POST", "/api/assistant/ask", { message: `Unsere Bank: ${SECRET}` }))["conversation"] as { id: string }).id);
      const suedConv = String(((await ok(w, suedStd, "POST", "/api/assistant/ask", { message: `Bank von Süd: ${SECRET}` }))["conversation"] as { id: string }).id);

      await ok(w, sued, "PUT", "/api/memory/stores/sued-speicher", { description: "Süd", group: "sued" });
      await ok(w, sued, "PUT", "/api/memory/file/sued-speicher", { path: "a.md", content: "irgendwas von sued" });
      const probe = async (guess: string): Promise<Record<string, unknown>> => (await w.call(sued, "POST", "/api/memory/redact/sued-speicher", { path: "a.md", version: 1, reason: "Test", also: [guess] })).json;
      const counted = (preview: Record<string, unknown>): unknown => (preview["preview"] as Record<string, unknown> | undefined)?.["conversations"];
      // sued's preview counts sued's conversation alone: it says nothing about nord's
      const hit = await probe(SECRET);
      assert.equal(counted(hit), 1, JSON.stringify(hit));
      assert.equal(counted(await probe("IBAN DE00 0000 0000 0000 0000 00")), 0);
      await ok(w, sued, "POST", "/api/memory/redact/sued-speicher", { path: "a.md", version: 1, reason: "Test", also: [SECRET], confirm_token: hit["confirm_token"] });
      const nordAfter = JSON.stringify((await w.call(nord, "GET", `/api/assistant/conversations/${nordConv}`)).json);
      assert.ok(nordAfter.includes(SECRET), "nord's conversation was changed by sued's redaction");
      const suedAfter = JSON.stringify((await w.call(suedStd, "GET", `/api/assistant/conversations/${suedConv}`)).json);
      assert.equal(suedAfter.includes(SECRET), false, "sued's own conversation is cleaned");

      // The start token reaches every conversation: the version is redacted, the string named again goes from nord's
      const again = await ok(w, start, "POST", "/api/memory/redact/sued-speicher", { path: "a.md", version: 1, reason: "Test", also: [SECRET] });
      assert.equal(counted(again), 1, JSON.stringify(again));
      await ok(w, start, "POST", "/api/memory/redact/sued-speicher", { path: "a.md", version: 1, reason: "Test", also: [SECRET], confirm_token: again["confirm_token"] });
      assert.equal(JSON.stringify((await w.call(nord, "GET", `/api/assistant/conversations/${nordConv}`)).json).includes(SECRET), false);
    },
    ENV,
  ));
