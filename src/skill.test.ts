// The repository's SKILL.md (Agent Skills format) teaches an AI assistant how to operate Ergando. It stays a skill
// Ergando's own checks for bundles accept, and it cannot drift from the API: every operation it names in code, as an
// MCP tool (agents_create, also as Claude Code shows it, mcp__ergando__agents_create), as an operation
// (agents.create) or as a remote CLI command (ergando agents create), is in the command catalog, and its links lead
// to files that exist.

import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OPERATIONS } from "./api/operations.js";
import { toolName } from "./api/catalog.js";
import { parseBundle } from "./registry/bundle.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SKILL = readFileSync(join(ROOT, "SKILL.md"), "utf8");

const KNOWN = new Set([...OPERATIONS.map((o) => o.name), ...OPERATIONS.map(toolName)]);
/** The catalog's areas, `mcp_servers` included: a name in one of them must be an operation */
const AREAS = [...new Set(OPERATIONS.map((o) => o.name.split(".")[0]!))];

/** The code of a Markdown text: the lines of fenced blocks (also indented ones in a list) and the inline spans. */
function codeOf(markdown: string): string[] {
  const pieces: string[] = [];
  const prose = markdown.replace(/^[ \t]*```[^\n]*\n([\s\S]*?)^[ \t]*```[ \t]*$/gm, (_block, body: string) => {
    pieces.push(...body.split("\n"));
    return "";
  });
  for (const m of prose.matchAll(/`([^`\n]+)`/g)) pieces.push(m[1]!);
  return pieces;
}

/**
 * The catalog names a piece of code mentions: `area.verb`, `area_verb` (also behind Claude Code's
 * `mcp__<server>__`) and `ergando <area> <verb>`, wherever area is one of the catalog's. Other names with a dot or
 * an underscore are tools of agents, fields or files (mail.forward, policy.approval, confirm_token, docs/API.md).
 */
function namesIn(piece: string): string[] {
  const names: string[] = [];
  for (const raw of piece.split(/[\s,;:()[\]{}"'=|]+/)) {
    const word = raw.replace(/^mcp__[a-z0-9-]+__/, "");
    if (/\.(md|ya?ml|json|zip|ts|js)$/.test(word)) continue;
    const dotted = /^([a-z][a-z0-9_]*)\.[a-z][a-z0-9_]*$/.exec(word);
    if (dotted) {
      if (AREAS.includes(dotted[1]!)) names.push(word);
    } else if (/^[a-z][a-z0-9_]*$/.test(word) && AREAS.some((area) => word.startsWith(`${area}_`))) {
      names.push(word);
    }
  }
  const cli = /^ergando\s+([a-z][a-z0-9_]*)\s+([a-z][a-z0-9_]*)(?![\w.])/.exec(piece.trim());
  if (cli && AREAS.includes(cli[1]!)) names.push(`${cli[1]}.${cli[2]}`);
  return names;
}

test("SKILL.md: eine Skill-Datei im Agent-Skills-Format, die Ergandos eigene Bündelprüfung annimmt, Name ergando, Beschreibung höchstens 1024 Zeichen", () => {
  const parsed = parseBundle([{ path: "SKILL.md", data: Buffer.from(SKILL) }]);
  if (!parsed.ok) assert.fail(`SKILL.md ist kein gültiger Skill: ${JSON.stringify(parsed.issues)}`);
  const { name, description } = parsed.value.manifest;
  assert.equal(name, "ergando");
  assert.ok(description.length <= 1024, `Beschreibung mit ${description.length} Zeichen`);
  assert.match(description, /\bUse when\b/, "die Beschreibung sagt, wann der Skill dran ist");
  assert.ok(parsed.value.body.startsWith("# Ergando"), "nach der Frontmatter der Titel");
});

test("SKILL.md: jede Operation, jedes MCP-Werkzeug und jeder CLI-Befehl, den sie nennt, steht im Befehlskatalog", () => {
  // The check itself: a wrong name is caught in every form, a tool of an agent, a field or a file is none
  assert.deepEqual(
    ["agents_activate", "runs.approval", "mcp__ergando__runs_aprove", "ergando agents activate --name x", "mcp_servers_ping"].flatMap(namesIn),
    ["agents_activate", "runs.approval", "runs_aprove", "agents.activate", "mcp_servers_ping"],
  );
  assert.deepEqual(["mail.forward", "policy.approval", "confirm_token", "docs/handbook/en/agents.md", "ergando watch 12", "ergando runs 20"].flatMap(namesIn), []);

  const named = codeOf(SKILL).flatMap(namesIn);
  for (const core of ["agents_validate", "agents_create", "agents_dryrun", "agents_enable", "runs_get", "runs_events", "runs_approve", "handbook_search"]) {
    assert.ok(named.includes(core), `SKILL.md nennt ${core}`);
  }
  const unknown = [...new Set(named.filter((n) => !KNOWN.has(n)))];
  assert.deepEqual(unknown, [], `SKILL.md nennt, was der Katalog (src/api/operations.ts) nicht hat: ${unknown.join(", ")}`);
});

test("SKILL.md: Verweise und Pfade im Repo führen zu Dateien, die es gibt", () => {
  const targets = [
    ...[...SKILL.matchAll(/\]\(([^)\s#]+)(?:#[^)\s]*)?\)/g)].map((m) => m[1]!).filter((t) => !/^[a-z]+:/.test(t)),
    ...codeOf(SKILL).filter((piece) => /^(?:docs|src|demo|deploy)\/[\w./-]*$/.test(piece)),
  ];
  assert.ok(targets.length >= 5, `${targets.length} Verweise`);
  for (const target of targets) assert.ok(existsSync(join(ROOT, target)), `${target} gibt es nicht`);
});
