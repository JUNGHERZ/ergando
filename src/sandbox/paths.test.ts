// Paths in a sandbox: what may be named, and how sizes are read.

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBytes, relativeName, sandboxPath } from "./paths.js";
import { isSandboxId, sandboxIdOf } from "./types.js";

test("Pfade zählen vom Home aus und bleiben in Home und Skills; geschrieben wird nur im Home", () => {
  assert.equal(sandboxPath("work/r1/output"), "/home/agent/work/r1/output");
  assert.equal(sandboxPath("/home/agent/"), "/home/agent");
  assert.equal(sandboxPath("/home/agent/a/../b"), "/home/agent/b");
  assert.equal(sandboxPath("/skills/demo/SKILL.md"), "/skills/demo/SKILL.md");
  assert.throws(() => sandboxPath("/skills/demo/x", { write: true }), /außerhalb/);
  assert.throws(() => sandboxPath("../../etc/passwd"), /außerhalb/);
  assert.throws(() => sandboxPath("/home/agentx"), /außerhalb/);
  assert.throws(() => sandboxPath("/etc"), /außerhalb/);
  assert.throws(() => sandboxPath("a\0b"), /Kein gültiger Pfad/);
  assert.throws(() => sandboxPath(""), /Kein gültiger Pfad/);
  assert.throws(() => sandboxPath(42), /Kein gültiger Pfad/);
});

test("Namen in einem Archiv sind relativ und ohne `..`", () => {
  assert.equal(relativeName("./a/b.txt"), "a/b.txt");
  for (const bad of ["/abs", "../x", "a/../../x", "a//b", "a/./b", ""]) assert.throws(() => relativeName(bad), /Dateiname/, bad);
});

test("Größen und Sandbox-IDs", () => {
  assert.equal(parseBytes("512m"), 512 * 1024 ** 2);
  assert.equal(parseBytes("1.5g"), Math.round(1.5 * 1024 ** 3));
  assert.throws(() => parseBytes("viel"));
  assert.equal(sandboxIdOf("agent", "buchhaltung", "x"), "agent-buchhaltung");
  assert.equal(sandboxIdOf("run", "buchhaltung", "0193a4b2-7c1d-7e00-8000-0123456789ab"), "run-0193a4b2-7c1d-7e00-8000-0123456789ab");
  assert.ok(isSandboxId("agent-buchhaltung"));
  assert.ok(isSandboxId("run-0193a4b2-7c1d-7e00-8000-0123456789ab"));
  for (const bad of ["buchhaltung", "agent-", "agent-Groß", "agent-a/b", "run-a-", "agent-../x"]) assert.ok(!isSandboxId(bad), bad);
});
