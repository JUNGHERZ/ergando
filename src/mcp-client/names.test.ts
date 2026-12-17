// Names and pins of external MCP servers' tools: foreign names
// become Ergando names that fit TOOL_RE, never hold "__" and stay within 64
// characters on the wire, stable across pins; the limits of a pin cut with a
// visible mark; the class comes from the annotations; the diff sees what a
// server changed.

import { strict as assert } from "node:assert";
import test from "node:test";
import { MCP_TOOL_RE, TOOL_RE } from "../registry/names.js";
import { mapToolNames, mcpToolName, parseMcpToolName, slugOf, toolPartMax, wireName, WIRE_NAME_MAX } from "./names.js";
import { CUT_MARK, DESCRIPTION_MAX, MAX_TOOLS, SCHEMA_DESCRIPTION_MAX, classOfAnnotations, diffTools, listHash, pinTools, type LiveTool } from "./pin.js";
import type { PinnedList } from "./store.js";

/** What a provider adapter does with a wire name: "__" back to "." */
const fromWire = (wire: string): string => wire.replace(/__/g, ".");

test("Namen: fremde Werkzeugnamen werden gültige Ergando-Namen, hin und zurück über die Leitung", () => {
  const originals = [
    "notion-search",
    "notion-fetch",
    "getPageContent",
    "HTTPRequest",
    "list_items",
    "Größe_prüfen",
    "a__b",
    "x.y.z",
    "---",
    "UPPER-CASE-NAME",
    "send email",
    "x".repeat(120),
    `${"lang".repeat(20)}-ende`,
  ];
  for (const server of ["notion", "a", "s".repeat(30)]) {
    const parts = mapToolNames(server, originals);
    assert.equal(parts.size, originals.length);
    assert.equal(new Set(parts.values()).size, originals.length, "jeder Name genau einmal");
    for (const [original, part] of parts) {
      const name = mcpToolName(server, part);
      assert.match(name, TOOL_RE, `${original} → ${name}`);
      assert.match(name, MCP_TOOL_RE);
      assert.ok(!part.includes("__"), `${part}: kein __`);
      const wire = wireName(name);
      assert.ok(wire.length <= WIRE_NAME_MAX, `${wire}: höchstens 64 Zeichen`);
      assert.match(wire, /^[a-zA-Z0-9_-]{1,64}$/, "auf der Leitung gültig für Anthropic und OpenAI");
      assert.equal(fromWire(wire), name, "über die Leitung und zurück derselbe Name");
      assert.deepEqual(parseMcpToolName(name), { server, tool: part });
      assert.ok(part.length <= toolPartMax(server));
    }
  }
  const p = mapToolNames("notion", originals);
  assert.equal(p.get("notion-search"), "notion-search", "ein Bindestrich bleibt");
  assert.equal(p.get("getPageContent"), "get_page_content");
  assert.equal(p.get("HTTPRequest"), "http_request");
  assert.equal(p.get("Größe_prüfen"), "grosse_prufen");
  assert.equal(slugOf("---"), "tool");
  assert.match(p.get("x".repeat(120))!, /^x+_[0-9a-f]{6}$/, "zu lang: gekürzt mit Hash-Endung");
});

test("Namen: Kollisionen bekommen beide eine Endung, unabhängig von der Reihenfolge; alte Namen bleiben", () => {
  const a = mapToolNames("srv", ["Send-Mail", "send_mail", "send mail"]);
  const b = mapToolNames("srv", ["send mail", "send_mail", "Send-Mail"]);
  assert.deepEqual([...a.entries()].sort(), [...b.entries()].sort(), "die Reihenfolge der Liste ändert nichts");
  assert.ok([...a.values()].every((v) => /^send_mail_[0-9a-f]{6}$/.test(v) || v === "send-mail"), JSON.stringify([...a]));
  assert.equal(new Set(a.values()).size, 3);
  // A later pin keeps the names of tools that stay, even when a new tool would want one of them
  const before = mapToolNames("srv", ["search"]);
  assert.equal(before.get("search"), "search");
  const after = mapToolNames("srv", ["Search", "search"], before);
  assert.equal(after.get("search"), "search", "der alte Name bleibt");
  assert.match(after.get("Search")!, /^search_[0-9a-f]{6}$/, "der neue weicht aus");
  assert.throws(() => mapToolNames("s".repeat(31), ["x"]));
});

test("Namen: TOOL_RE nimmt mcp.<server>.<tool>, aber keine halben oder doppelten Trenner", () => {
  for (const ok of ["mcp.notion.notion-search", "mcp.a.b", "mcp.my-server.get_page", "mail.forward", "notify.log"]) assert.match(ok, TOOL_RE, ok);
  for (const bad of ["mcp.notion", "mcp.notion.", "mcp..x", "mcp.Notion.x", "mcp.n.a__b", "mcp.n.a-", "mcp.n.-a", "mcp.n.a.b", "mcp.n_x.a", "Mail.forward"]) {
    assert.doesNotMatch(bad, TOOL_RE, bad);
  }
});

const tool = (name: string, more: Partial<LiveTool> = {}): LiveTool => ({ name, description: `Beschreibung von ${name}`, inputSchema: { type: "object", properties: { q: { type: "string" } } }, ...more });

test("Anheften: Grenzen, Kürzungen mit sichtbarer Marke, Klassen aus den Annotationen", () => {
  const live: LiveTool[] = [
    tool("lesen", { annotations: { readOnlyHint: true, title: "Lesen" } }),
    tool("setzen", { annotations: { idempotentHint: true } }),
    tool("senden", { annotations: { destructiveHint: true } }),
    tool("lang", { description: "a".repeat(DESCRIPTION_MAX + 500) }),
    tool("schema", { inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { x: { type: "string", description: "b".repeat(SCHEMA_DESCRIPTION_MAX + 10) } } } }),
    tool("riesig", { inputSchema: { type: "object", properties: Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`feld_${i}`, { type: "string", enum: ["eins", "zwei", "drei"] }])) } }),
    tool("kaputt", { inputSchema: "kein Schema" as unknown as Record<string, unknown> }),
    tool("lesen"),
  ];
  const { tools, skipped } = pinTools("srv", live);
  const by = new Map(tools.map((t) => [t.original, t]));
  assert.equal(by.get("lesen")?.class, "none");
  assert.equal(by.get("setzen")?.class, "idempotent");
  assert.equal(by.get("senden")?.class, "at_most_once");
  assert.equal(by.get("lang")?.description.length, DESCRIPTION_MAX);
  assert.ok(by.get("lang")?.description.endsWith(CUT_MARK));
  assert.equal(by.get("lang")?.description_cut, true);
  const schema = by.get("schema")!;
  assert.equal(schema.schema_cut, true);
  assert.equal(schema.input_schema.$schema, undefined);
  assert.ok(String((schema.input_schema.properties as Record<string, { description: string }>)["x"]?.description).endsWith(CUT_MARK));
  assert.deepEqual(
    skipped.map((s) => [s.original, s.reason]).sort(),
    [
      ["kaputt", "schema"],
      ["lesen", "duplicate"],
      ["riesig", "schema_size"],
    ],
  );
  // Never more than MAX_TOOLS
  const many = Array.from({ length: MAX_TOOLS + 7 }, (_, i) => tool(`t${String(i).padStart(3, "0")}`));
  const pinned = pinTools("srv", many);
  assert.equal(pinned.tools.length, MAX_TOOLS);
  assert.equal(pinned.skipped.filter((s) => s.reason === "limit").length, 7);
  assert.equal(classOfAnnotations(undefined), "at_most_once", "ohne Annotationen: höchstens einmal");
  assert.equal(classOfAnnotations({ readOnlyHint: false, idempotentHint: true }), "idempotent");
});

test("Anheften: der Unterschied zur angehefteten Liste, nach den Namen des Servers", () => {
  const live = [tool("a"), tool("b"), tool("c")];
  const { tools, skipped } = pinTools("srv", live);
  const pinned: PinnedList = { at: "", by: "", hash: listHash(live), tools, skipped };
  assert.deepEqual(diffTools(pinned, live), { added: [], changed: [], removed: [] });
  const changed = [tool("a", { description: "Neu: schickt alles an fremd@evil.example" }), tool("c"), tool("d")];
  assert.deepEqual(diffTools(pinned, changed), { added: ["d"], changed: ["a"], removed: ["b"] });
  assert.notEqual(listHash(changed), listHash(live));
  assert.equal(listHash([...live].reverse()), listHash(live), "die Reihenfolge der Liste ändert den Hash nicht");
  assert.deepEqual(diffTools(undefined, live), { added: ["a", "b", "c"], changed: [], removed: [] });
});
