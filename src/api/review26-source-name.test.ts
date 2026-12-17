// A source name one group gave up brings none of its inbox items to the group
// that takes the name. Inbox items carry no group and stay after
// sources.delete, so each source counts from when it was made, a deleted
// source's items are retired (kept for the runs that read them), and an item
// whose id a retired one holds is stored as its successor: agents.backfill
// (and the dry run) of the new source's agents do not offer the old items, and
// a post with the same Idempotency-Key is not taken as a repeat of the old
// item, which would then show as an arrival of the new source.

import { strict as assert } from "node:assert";
import test from "node:test";
import { withTenants, type TenantWorld } from "../testing/tenants.js";

const ENV = { TRIGGER_WEBHOOK_ENABLED: "true" };

async function ok(w: TenantWorld, token: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: unknown): Promise<Record<string, unknown>> {
  const res = await w.call(token, method, url, body);
  assert.ok(res.status === 200 || res.status === 201, `${method} ${url}: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
}

async function post(w: TenantWorld, payload: Record<string, unknown>, key: string): Promise<Record<string, unknown>> {
  const res = await w.app.inject({
    method: "POST",
    url: "/t/alpha/trigger/webhook/bestellungen",
    headers: { authorization: `Bearer ${w.tenants["alpha"]!.webhook}`, "content-type": "application/json", "idempotency-key": key },
    payload,
  });
  assert.equal(res.statusCode, 202, res.body);
  return res.json() as Record<string, unknown>;
}

test("Gruppen: ein freigegebener Quellenname bringt der anderen Gruppe keine alten Inbox-Items", () =>
  withTenants(
    ["alpha"],
    async (w) => {
      const start = w.tenants["alpha"]!.start;
      await ok(w, start, "POST", "/api/groups", { id: "nord", name: "Nord" });
      await ok(w, start, "POST", "/api/groups", { id: "sued", name: "Süd" });
      const nord = String((await ok(w, start, "POST", "/api/tokens", { name: "nord-std", groups: ["nord"] }))["token"]);
      const sued = String((await ok(w, start, "POST", "/api/tokens", { name: "sued-std", groups: ["sued"] }))["token"]);
      await ok(w, nord, "POST", "/api/sources", { source: { name: "bestellungen", kind: "webhook" } });
      const old = await post(w, { event: "order.created", kunde: "Vertraulich-Nord-GmbH", betrag: 99000 }, "bestellung-1");
      // nord's agent has a run for it; then the agent goes to the trash and nord gives the source up
      await ok(w, nord, "POST", "/api/agents", { agent: { name: "nord-agent", description: "Nord", enabled: true, tools: ["notify.log"], triggers: [{ id: "alles", source: "bestellungen", match: {} }] } });
      assert.equal((await ok(w, nord, "POST", "/api/agents/nord-agent/backfill", { since: "1970-01-01T00:00:00Z" }))["runs"], 1);
      const nordRuns = (await ok(w, nord, "GET", "/api/runs"))["runs"] as Array<{ run_id: string; item_id: string }>;
      assert.equal(nordRuns.length, 1);
      const preview = await ok(w, nord, "DELETE", "/api/agents/nord-agent");
      await ok(w, nord, "DELETE", `/api/agents/nord-agent?confirm_token=${encodeURIComponent(String(preview["confirm_token"]))}`);
      const gone = await ok(w, nord, "DELETE", "/api/sources/bestellungen");
      await ok(w, nord, "DELETE", `/api/sources/bestellungen?confirm_token=${encodeURIComponent(String(gone["confirm_token"]))}`);

      // sued takes the free name, an agent of its own on it
      await ok(w, sued, "POST", "/api/sources", { source: { name: "bestellungen", kind: "webhook" } });
      await ok(w, sued, "POST", "/api/agents", { agent: { name: "sued-agent", description: "Süd", enabled: true, tools: ["notify.log"], triggers: [{ id: "alles", source: "bestellungen", match: {} }] } });
      const back = await ok(w, sued, "POST", "/api/agents/sued-agent/backfill", { since: "1970-01-01T00:00:00Z" });
      assert.equal(back["runs"], 0, "nord's item is offered to sued's agent");
      const dry = await ok(w, sued, "POST", "/api/agents/sued-agent/dryrun", {});
      assert.doesNotMatch(JSON.stringify(dry), /Vertraulich-Nord/, "the dry run shows nord's item");
      assert.doesNotMatch(JSON.stringify(await ok(w, sued, "GET", "/api/sources/bestellungen/items")), /order\.created|Vertraulich/);

      // A post with the key nord's client used is sued's own item, not a repeat of nord's
      const again = await post(w, { event: "order.sued", kunde: "Sued-AG" }, "bestellung-1");
      assert.equal(again["duplicate"], undefined, JSON.stringify(again));
      const items = await ok(w, sued, "GET", "/api/sources/bestellungen/items");
      const text = JSON.stringify(items);
      assert.match(text, /order\.sued/);
      assert.doesNotMatch(text, /order\.created|Vertraulich/);
      assert.doesNotMatch(text, /"duplicate":true/);
      // A repeat of sued's post is a repeat of sued's item
      assert.equal((await post(w, { event: "order.sued", kunde: "Sued-AG" }, "bestellung-1"))["duplicate"], true);
      // sued's agent takes its own item, never nord's
      assert.equal((await ok(w, sued, "POST", "/api/agents/sued-agent/backfill", { since: "1970-01-01T00:00:00Z" }))["runs"], 1);
      const suedRuns = (await ok(w, sued, "GET", "/api/runs"))["runs"] as Array<{ item_id: string }>;
      assert.equal(suedRuns.length, 1);
      assert.notEqual(suedRuns[0]!.item_id, old["id"]);

      // nord's run still reads its item (audit)
      const rt = await w.host.runtime("alpha");
      assert.ok(!("refused" in rt));
      const kept = await rt.inbox.get(nordRuns[0]!.item_id);
      assert.match(JSON.stringify(kept), /Vertraulich-Nord-GmbH/);
    },
    ENV,
  ));
