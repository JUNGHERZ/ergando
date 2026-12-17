// Tests for the guard against promises in API responses (forgotten await).

import { strict as assert } from "node:assert";
import test from "node:test";
import { findPromise } from "./payload-guard.js";

test("findPromise: findet ein Promise in verschachtelten Antworten und nennt den Pfad", () => {
  const pending = Promise.resolve({ runs: 1, tokens: 2 });
  assert.equal(findPromise({ agents: [{ name: "a" }, { name: "b", usageToday: pending }] }), "$.agents[1].usageToday");
  assert.equal(findPromise(pending), "$");
  assert.equal(findPromise({ ok: true, list: [1, "x", null], when: new Date(), buf: Buffer.from("x") }), null);
  assert.equal(findPromise(null), null);
  assert.equal(findPromise("text"), null);
});
