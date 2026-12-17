// Tests for the IDs: UUIDv7 for runs (format, time ordering, uniqueness) and
// item IDs with source (same mail in two mailboxes = two items).

import { strict as assert } from "node:assert";
import test from "node:test";
import { itemId, uuidv7 } from "./ids.js";

const UUIDV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("uuidv7: Format mit Version 7 und Variante 10xx", () => {
  for (let i = 0; i < 50; i++) assert.match(uuidv7(), UUIDV7);
});

test("uuidv7: Zeitstempel in den ersten 48 Bit, sortiert nach Zeit, eindeutig", () => {
  const t = 1_765_000_000_123;
  assert.equal(parseInt(uuidv7(t).replace(/-/g, "").slice(0, 12), 16), t);
  assert.ok(uuidv7(1_700_000_000_000) < uuidv7(1_700_000_000_001));
  assert.ok(uuidv7(1_000) < uuidv7(2_000_000_000_000));
  const many = new Set(Array.from({ length: 5000 }, () => uuidv7(1_800_000_000_000)));
  assert.equal(many.size, 5000);
});

test("itemId: Quelle macht den Unterschied, der Schlüssel wird gehasht", () => {
  const a = itemId("email", "postfach-a", "<abc@example.de>");
  assert.match(a, /^email:postfach-a:[0-9a-f]{32}$/);
  assert.equal(a, itemId("email", "postfach-a", "<abc@example.de>"), "stabil");
  assert.notEqual(a, itemId("email", "postfach-b", "<abc@example.de>"), "andere Quelle, anderes Item");
  assert.ok(!a.includes("<") && !a.includes("@"), "keine Sonderzeichen aus der Message-ID");
});
