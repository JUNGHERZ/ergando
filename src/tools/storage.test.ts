// Tests for the path police with real paths: a symlink in the storage must not
// lead out of it.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePolicyPath, sanitizeFilename } from "./storage.js";

test("resolvePolicyPath: Symlink aus der Ablage hinaus wird abgelehnt", () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-storage-"));
  try {
    const ablage = join(dir, "ablage");
    const draussen = join(dir, "draussen");
    mkdirSync(ablage, { recursive: true });
    mkdirSync(draussen);
    symlinkSync(draussen, join(ablage, "rechnungen"));

    assert.throws(() => resolvePolicyPath(["rechnungen"], ablage, "rechnungen"), /Symlink/);
    assert.throws(() => resolvePolicyPath(["rechnungen"], ablage, "rechnungen/2026"), /Symlink/);
    // Without a symlink everything stays as before, also for folders that do not exist yet
    assert.equal(resolvePolicyPath(["lieferscheine"], ablage, "lieferscheine"), join(ablage, "lieferscheine"));
    assert.equal(resolvePolicyPath(["lieferscheine"], ablage, "lieferscheine/2026/12"), join(ablage, "lieferscheine", "2026", "12"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolvePolicyPath: ohne erlaubte Ordner wird nichts geschrieben", () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-storage-"));
  try {
    const ablage = join(dir, "ablage");
    mkdirSync(ablage, { recursive: true });
    // An empty list means no folder, as in the registry model, not the whole
    // storage.
    assert.throws(() => resolvePolicyPath([], ablage, "lieferscheine"), /Keine Ablage-Ordner erlaubt/);
    assert.throws(() => resolvePolicyPath(["rechnungen"], ablage, "lieferscheine"), /nicht unter den erlaubten Wurzeln/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sanitizeFilename: kein Pfad, kein . oder .., keine Steuerzeichen", () => {
  assert.equal(sanitizeFilename("../../etc/passwd"), ".._.._etc_passwd");
  assert.equal(sanitizeFilename(".."), "anhang.bin");
  assert.equal(sanitizeFilename("."), "anhang.bin");
  assert.equal(sanitizeFilename("  "), "anhang.bin");
  assert.equal(sanitizeFilename("a\u0000b\nc.pdf"), "a_b_c.pdf");
  assert.equal(sanitizeFilename("C:\\temp\\x.pdf"), "C__temp_x.pdf");
  assert.equal(sanitizeFilename("Rechnung 2026-1186.pdf"), "Rechnung 2026-1186.pdf");
});
