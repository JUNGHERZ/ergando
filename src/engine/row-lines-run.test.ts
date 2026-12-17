// The rows of a run in the reader's language, in a real run: every tool's result carries its line
// beside the summary, whose start is the line's German words; the model reads exactly what it read before (no line
// in what it gets back), and the rows say the same in English. A dry run's rows begin with "(dry run)".

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "../core/memory.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { Runner, type RunnerDeps } from "./runner.js";
import { jobFromAgent, type Job } from "./jobs.js";
import type { ModelTurn } from "../model/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerMailTools } from "../tools/mail.js";
import { registerNotifyTools } from "../tools/notify.js";
import { registerMemoryTools } from "../tools/memory.js";
import { registerStorageTools } from "../tools/storage.js";
import { registerScheduleTools } from "../tools/schedule.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { makeTestRegistry } from "../testing/registry.js";
import { DEMO } from "../scripts/seed-demo-mailbox.js";
import { activityOf, type ToolResultData } from "../core/run-log.js";
import { isRowLine, localDetail, sayRowLine } from "../core/row-lines.js";

const toolTurn = (calls: Array<[string, string, Record<string, unknown>]>): ModelTurn => ({
  stopReason: "tool_use",
  text: "",
  toolCalls: calls.map(([id, name, args]) => ({ id, name, args })),
  content: calls.map(([id, name, args]) => ({ type: "tool_use", id, name: name.replace(/\./g, "__"), input: args })),
  usage: { in: 10, out: 5 },
});
const endTurn = (text: string): ModelTurn => ({ stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 10, out: 5 } });

const TOOLS = [
  "mail.list_attachments",
  "mail.forward",
  "mail.move",
  "mail.mark_seen",
  "storage.save_attachments",
  "storage.save_text_file",
  "memory.list",
  "memory.read",
  "memory.write",
  "schedule.create",
  "schedule.list",
  "notify.log",
];

const AGENT = {
  name: "buchhaltung",
  description: "Rechnungen",
  tools: TOOLS,
  memory: [{ store: "notizen", access: "write" }],
  policy: { forward_recipients: ["buchhaltung@example.de"], allowed_paths: ["rechnungen"] },
  triggers: [{ id: "rechnungen", source: "demo-postfach", match: { from_contains: ["@papeterie-mueller.example"] }, task: "Rechnungen ablegen." }],
};

/** Words that betray German in an English head */
const GERMAN = /\b(würde|Trockenlauf|weitergeleitet|verschoben|gespeichert|Anhänge?|Dateien|Geschrieben|Unverändert|Zeitplan|Termine?|Nächster|offene|markiert|Datei|Zeichen|Gelesen|geschrieben von|Lauf)\b/;

async function runOf(answers: ModelTurn[], over: Partial<RunnerDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ergando-rowlines-"));
  const reg = await makeTestRegistry();
  const { client, db } = (reg.store as MongoStateStore).connection();
  const memory = new MemoryStore(client, db);
  await memory.init();
  await memory.createStore({ name: "notizen", description: "Notizen", by: "test" });
  const mail = new FakeMailAdapter(join(dir, "mailbox"));
  const tools = new ToolRegistry();
  registerMailTools(tools);
  registerNotifyTools(tools);
  registerMemoryTools(tools);
  registerStorageTools(tools, join(dir, "ablage"));
  registerScheduleTools(tools);
  let calls = 0;
  const deps: RunnerDeps = {
    mail,
    store: reg.store,
    ablageRoot: join(dir, "ablage"),
    model: "test-model",
    log: () => {},
    memory,
    callModel: async () => answers[calls++] ?? endTurn("Ende."),
    ...over,
  };
  const job: Job = jobFromAgent(AGENT);
  const msg = structuredClone(DEMO.find((d) => d.id === "m-001")!);
  await mail.seed(msg);
  try {
    const res = await new Runner(deps, tools).processMail(job, msg);
    assert.ok(res.runId);
    const events = await reg.store.eventsByRun(res.runId);
    return { events, rows: activityOf(events) };
  } finally {
    await reg.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
}

const AT = new Date(Date.now() + 3 * 86_400_000).toISOString();

const CALLS: Array<[string, string, Record<string, unknown>]> = [
  ["tu_1", "mail.list_attachments", {}],
  ["tu_2", "storage.save_attachments", { folder: "rechnungen/2026-12" }],
  ["tu_3", "storage.save_text_file", { folder: "rechnungen", filename: "re.json", content: '{"n":1}' }],
  ["tu_4", "memory.write", { store: "notizen", path: "a.md", content: "RE-2026-0847" }],
  ["tu_5", "memory.list", { store: "notizen" }],
  ["tu_6", "schedule.create", { at: AT, task: "Zahlung prüfen" }],
  ["tu_7", "schedule.list", {}],
  ["tu_8", "mail.forward", { to: "buchhaltung@example.de", comment: "bitte buchen" }],
  ["tu_9", "mail.move", { folder: "Archiv/Buchhaltung" }],
  ["tu_10", "mail.mark_seen", {}],
  ["tu_11", "mail.forward", { to: "fremd@evil.example" }],
  ["tu_12", "sandbox.exec", { command: "ls" }],
];

test("Zeilen in einem Lauf: jedes Werkzeugergebnis trägt seine Zeile, ihr Deutsch beginnt die Zusammenfassung, das Modell liest dasselbe wie zuvor", async () => {
  const { events, rows } = await runOf([toolTurn(CALLS), toolTurn([["tu_13", "memory.read", { store: "notizen", path: "a.md" }]]), endTurn("Ergebnis: abgelegt.")]);
  const results = events.filter((e) => e.type === "tool.result").map((e) => e.data as ToolResultData);
  assert.equal(results.length, 13, JSON.stringify(results.map((r) => r.name)));
  for (const r of results) {
    const text = (r.ok ? r.summary : r.error) ?? "";
    // What the model got back: as before lines came, without one
    assert.ok(r.content, r.name);
    const back = JSON.parse(r.content!) as Record<string, unknown>;
    assert.equal("line" in back, false, `${r.name}: no line for the model`);
    assert.equal(r.content, JSON.stringify(r.ok ? { ok: true, summary: text, ...(r.location ? { location: r.location } : {}) } : { ok: false, error: text, ...(r.policy ? { policy: true } : {}) }), r.name);
    // An unknown tool (sandbox.exec is not registered here) keeps its German words; every other one has its line
    if (r.name === "sandbox.exec") continue;
    assert.ok(isRowLine(r.line), `${r.name}: a line`);
    const head = sayRowLine("de", r.line) ?? "";
    assert.ok(head !== "" && text.startsWith(head), `${r.name}: ${JSON.stringify(head)} begins ${JSON.stringify(text.slice(0, 120))}`);
    const en = localDetail("en", { detail: text, line: r.line });
    const enHead = sayRowLine("en", r.line) ?? "";
    assert.ok(en.startsWith(enHead) && enHead !== head, `${r.name}: English ${JSON.stringify(enHead)}`);
    assert.doesNotMatch(enHead.replace(/"[^"]*"/g, ""), GERMAN, `${r.name}: ${enHead}`);
  }
  const en = (name: string, n = 0) => {
    const row = rows.filter((x) => x.tool === name)[n];
    assert.ok(row, name);
    return localDetail("en", row);
  };
  assert.equal(en("mail.forward"), "Mail forwarded to buchhaltung@example.de (comment: bitte buchen)");
  assert.equal(en("mail.move"), "Mail moved: INBOX → Archiv/Buchhaltung");
  assert.equal(en("mail.mark_seen"), "Mail marked as read.");
  assert.match(en("mail.list_attachments"), /^1 attachment:\n1\. RE-2026-0847\.pdf \(application\/pdf, 82 KB\)$/);
  assert.match(en("storage.save_attachments"), /^1 attachment saved under .*rechnungen\/2026-12: RE-2026-0847\.pdf$/);
  assert.match(en("storage.save_text_file"), /^File saved: .*rechnungen\/re\.json \(7 characters\)$/);
  assert.match(en("memory.write"), /^Written: notizen\/a\.md, now version 1 \(12 B\)$/);
  assert.match(en("memory.list"), /^notizen: 1 file\n=== DATENBLOCK/);
  assert.match(en("memory.read"), /^notizen\/a\.md · version 1 · 12 B · written by run \S+ \(agent buchhaltung\)\n=== DATENBLOCK/);
  assert.match(en("schedule.create"), /^Schedule \S+ created: once at .+\. Next occurrence: .+\. It ends after this one occurrence\. Every occurrence goes into this run/);
  assert.match(en("schedule.list"), /^1 open schedule \(5 allowed\); its task stands in the data block below:\n- /);
  // Refused by the policy: the row in English, the error for the model in German as before
  assert.equal(en("mail.forward", 1), 'The policy does not allow the recipient "fremd@evil.example". Allowed are only: buchhaltung@example.de');
  assert.equal(rows.filter((x) => x.tool === "mail.forward")[1]?.detail, 'Empfänger "fremd@evil.example" ist laut Policy nicht erlaubt. Erlaubt sind nur: buchhaltung@example.de');
});

test("Zeilen im Trockenlauf: „(dry run)“ und was das Werkzeug täte, in der Sprache des Lesers", async () => {
  const calls = CALLS.filter(([, name]) => ["mail.forward", "mail.move", "mail.mark_seen", "storage.save_attachments", "storage.save_text_file", "memory.write", "schedule.create"].includes(name)).slice(0, 7);
  const { rows } = await runOf([toolTurn(calls), endTurn("Ergebnis: geprüft.")], { dryRun: true });
  const dry = rows.filter((r) => r.simulated);
  assert.equal(dry.length, 7, JSON.stringify(rows.map((r) => [r.tool, r.detail])));
  for (const r of dry) {
    assert.ok(isRowLine(r.line) && r.line.code === "dry", r.tool);
    assert.ok(r.detail.startsWith(sayRowLine("de", r.line) ?? "-"), r.detail);
    assert.match(localDetail("en", r), /^\(dry run\) would /, r.tool);
  }
  const forward = dry.find((r) => r.tool === "mail.forward");
  assert.equal(localDetail("en", forward!), "(dry run) would forward to buchhaltung@example.de (comment: bitte buchen)");
  assert.equal(forward!.detail, "(Trockenlauf) würde weiterleiten an buchhaltung@example.de (Kommentar: bitte buchen)");
  assert.match(localDetail("en", dry.find((r) => r.tool === "schedule.create")!), /^\(dry run\) would be: Schedule \S+ created: once at /);
});
