// Tests for the webhook trigger: credentials from headers are never stored,
// item IDs carry the source.

import { strict as assert } from "node:assert";
import { testInbox } from "../testing/inbox.js";
import test from "node:test";
import { makeTestStore } from "../testing/store.js";
import { WebhookTrigger } from "./webhook.js";

test("Webhook: authorization, cookie und x-api-key landen nie in der Queue", async () => {
  const t = await makeTestStore();
  try {
    const hook = new WebhookTrigger(t.store);
    const { id } = await hook.enqueue("crm", { event: "deal.won" }, {
      authorization: "Bearer geheim",
      cookie: "sid=geheim",
      "x-api-key": "geheim",
      "content-type": "application/json",
      "x-request-id": "abc-123",
    });
    assert.match(id, /^webhook:crm:[0-9a-f]{32}$/);

    const [item] = await hook.collect();
    assert.ok(item);
    assert.equal(item.id, id);
    const stored = item.payload.meta.headers ?? "";
    assert.deepEqual(Object.keys(JSON.parse(stored) as Record<string, string>).sort(), ["content-type", "x-request-id"]);
    assert.ok(!stored.includes("geheim"));
  } finally {
    await t.cleanup();
  }
});

// A post is in the inbox before the answer; Idempotency-Key makes a repeat the same item.
test("Webhook: der Eintrag liegt vor der Antwort in der Inbox, Idempotency-Key macht eine Wiederholung zum selben Item", async () => {
  const t = await makeTestStore();
  try {
    const inbox = await testInbox(t.store);
    const hook = new WebhookTrigger(t.store, inbox);
    const first = await hook.enqueue("crm", { event: "deal.won" }, { "idempotency-key": "deal-4711" });
    const again = await hook.enqueue("crm", { event: "deal.won", n: 2 }, { "idempotency-key": "deal-4711" });
    const other = await hook.enqueue("crm", { event: "deal.won" }, {});
    assert.deepEqual([first.duplicate, again.duplicate, other.duplicate], [false, true, false]);
    assert.equal(again.id, first.id);
    assert.notEqual(other.id, first.id);
    const stored = await inbox.get(first.id);
    assert.equal(stored?.source, "crm");
    assert.match(stored?.payload.bodyText ?? "", /deal\.won/);
    assert.doesNotMatch(stored?.payload.bodyText ?? "", /"n": 2/, "die erste Einreichung zählt");
    assert.deepEqual((await inbox.counts()).unrouted, 2);
    await assert.rejects(hook.enqueue("crm", {}, { "idempotency-key": "mit leerzeichen" }), /Idempotency-Key/);
    assert.equal(await t.store.countWebhookItems(), 0, "die alte Warteschlange bleibt leer");
  } finally {
    await t.cleanup();
  }
});
