// Tests for the constant-time token comparison.

import { strict as assert } from "node:assert";
import test from "node:test";
import { bearerMatches } from "./auth.js";

test("bearerMatches: nur exakt der richtige Token passt", () => {
  assert.equal(bearerMatches("Bearer s3cret", "s3cret"), true);
  assert.equal(bearerMatches("Bearer s3cre", "s3cret"), false, "zu kurz");
  assert.equal(bearerMatches("Bearer s3cret-und-mehr", "s3cret"), false, "zu lang");
  assert.equal(bearerMatches("bearer s3cret", "s3cret"), false, "Schreibweise zählt");
  assert.equal(bearerMatches(undefined, "s3cret"), false, "fehlender Header");
  assert.equal(bearerMatches("Bearer ", ""), false, "ein leerer Token gilt nie");
});
