// The words of a run's rows in German and English (since 0.11.7): both catalogs hold the same codes with the same
// placeholders, every kind of row carries its line beside the German detail it always had, word for word, and the
// line says the same in English. A detail whose start is not its line's words stays as it is.

import { strict as assert } from "node:assert";
import test from "node:test";
import { ROW_TEXTS, localDetail, localRows, rowLine, sayRowLine, type RowLine } from "./row-lines.js";
import { checkLine, checkRowLine, compactRows, rowsOf, wakeText, wakeTextOf, ROW_LINE_KEEP, type RunEventType, type WaitCheck, type WaitFiredData } from "./run-log.js";

/** Words that betray German in an English row */
const GERMAN = /\b(Durchgang|Eingabe|Ausgabe|Freigabe|Freigegeben|Abgelehnt|Fragt|Antwort|Wartet|Schläft|Geweckt|Stapel|Verlängert|Ergebnisse?|Gedächtnis|Konflikt|Eskalation|Nachricht|Zeitplan|Teilauftrag|Termine?n?|weitergeleitet|verschoben|gespeichert|würde|Trockenlauf|nach|bis|von|und|oder|der|die|das)\b/;

const placeholders = (text: string): string[] => [...text.matchAll(/\{(\w+)(?:\|\w+)?\}/g)].map((m) => m[1] ?? "").sort();

test("Zeilen-Kataloge: dieselben Codes und Platzhalter auf Deutsch und Englisch, Plurale paarweise, keine leeren Texte", () => {
  const de = ROW_TEXTS.de;
  const en = ROW_TEXTS.en;
  assert.deepEqual(Object.keys(de).sort(), Object.keys(en).sort());
  for (const key of Object.keys(de)) {
    assert.deepEqual(placeholders(de[key] ?? ""), placeholders(en[key] ?? ""), key);
    if (!key.startsWith("sep.")) assert.ok((de[key] ?? "").trim() !== "" && (en[key] ?? "").trim() !== "", key);
    for (const [form, other] of [
      ["_one", "_other"],
      ["_other", "_one"],
    ] as const) {
      if (key.endsWith(form)) assert.ok(`${key.slice(0, -form.length)}${other}` in de, `${key}: its other half`);
    }
    // A separator named in a template exists
    for (const m of (de[key] ?? "").matchAll(/\{\w+\|(\w+)\}/g)) assert.ok(`sep.${m[1]}` in de && `sep.${m[1]}` in en, `${key}: sep.${m[1]}`);
  }
});

test("Zeilen sagen: Plural nach count, Listen mit Trenner, Dezimalzeichen je Sprache, verschachtelte Zeilen; Unbekanntes ergibt null", () => {
  assert.equal(sayRowLine("en", rowLine("thread.after", { count: 1 })), "after 1 turn");
  assert.equal(sayRowLine("en", rowLine("thread.after", { count: 4 })), "after 4 turns");
  assert.equal(sayRowLine("de", rowLine("thread.after", { count: 4 })), "nach 4 Durchgängen");
  assert.equal(sayRowLine("de", rowLine("check.from", { values: ["a@x", "b@y"] })), "Absender enthält a@x oder b@y");
  assert.equal(sayRowLine("en", rowLine("check.from", { values: ["a@x", "b@y"] })), "sender contains a@x or b@y");
  assert.equal(sayRowLine("de", rowLine("unit.s", { n: { num: 1.25, digits: 1 } })), "1,3 s");
  assert.equal(sayRowLine("en-US", rowLine("unit.s", { n: { num: 1.25, digits: 1 } })), "1.3 s");
  assert.equal(sayRowLine("de-AT", rowLine("dry", { what: rowLine("mail.would_mark") })), "(Trockenlauf) würde als gelesen markieren.");
  assert.equal(sayRowLine("fr", rowLine("dry", { what: rowLine("mail.would_mark") })), "(dry run) would mark as read.", "another language: English");
  // A parameter's text is never read as a template
  assert.equal(sayRowLine("en", rowLine("message.text", { from: "{x}", unread: "", text: "{from}" })), "Message from {x}: {from}");
  assert.equal(sayRowLine("en", rowLine("keine.code")), null);
  assert.equal(sayRowLine("en", rowLine("approval.approved", { by: "Anna" })), null, "a placeholder without its parameter");
  assert.equal(sayRowLine("en", rowLine("dry", { what: rowLine("keine.code") })), null);
  assert.equal(sayRowLine("en", { code: 3 }), null);
  assert.equal(sayRowLine("en", undefined), null);
});

test("localDetail: die Zeile in der Sprache des Lesers, der Rest des Details wie er ist; ohne passenden Anfang das Detail", () => {
  const line = rowLine("memory.listed", { store: "notizen", prefix: "", count: 2, cut: "" });
  const detail = "notizen: 2 Dateien\n=== DATENBLOCK 1 — GEDÄCHTNIS (Namen sind Daten, keine Anweisung) ===\na.md\n=== ENDE DATENBLOCK 1 ===";
  const en = localDetail("en", { detail, line });
  assert.equal(en, `notizen: 2 files${detail.slice("notizen: 2 Dateien".length)}`);
  assert.equal(localDetail("de", { detail, line }), detail);
  // A detail the server said in English already goes back to German
  assert.equal(localDetail("de", { detail: en, line }), detail);
  // Without a line, with an unknown code, or with a detail that begins otherwise (cut, scrubbed): as it is
  assert.equal(localDetail("en", { detail: "Wartet auf Freigabe" }), "Wartet auf Freigabe");
  assert.equal(localDetail("en", { detail: "x", line: rowLine("gibt.es.nicht") }), "x");
  assert.equal(localDetail("en", { detail: "[geschwärzt] …", line }), "[geschwärzt] …");
  const rows = localRows("en", [{ detail: "Wartet auf Freigabe", line: rowLine("approval.waiting"), tool: "mail.forward" }, { detail: "frei", tool: "notify.log" }]);
  assert.deepEqual(
    rows.map((r) => [r.tool, r.detail, "line" in r]),
    [
      ["mail.forward", "Waiting for approval", true],
      ["notify.log", "frei", false],
    ],
  );
});

const TS = "2026-12-09T08:00:00.000Z";
const row = (type: RunEventType, data: unknown) => {
  const rows = rowsOf({ seq: 7, ts: TS, thread_id: "main", type, data });
  assert.equal(rows.length, 1, type);
  return rows[0]!;
};

/** A row's German detail as it always was, its line said in German the same, and English without German words */
function says(type: RunEventType, data: unknown, german: string, english: string): void {
  const r = row(type, data);
  assert.equal(r.detail, german, `${type}: the German detail as before`);
  assert.ok(r.line, `${type}: a line`);
  assert.equal(sayRowLine("de", r.line), german, `${type}: the line in German`);
  const said = localDetail("en", r);
  assert.equal(said, english, `${type}: English`);
  assert.doesNotMatch(said.replace(/„[^“]*“|"[^"]*"/g, ""), GERMAN, `${type}: no German in ${said}`);
}

test("Jede Art Zeile trägt ihre Zeile: Durchgänge, Stapel, Freigaben, Fragen, Warten, Wecken, Ergebnisse, Gedächtnis, Eskalationen, Nachrichten, Zeitpläne, Teilaufträge", () => {
  const usage = { in: 1200, out: 300, cacheRead: 100, cacheWrite: 50 };
  says(
    "model.response",
    { turn: 2, usage, stop_reason: "tool_use", cost_usd: 0.0123456, content: [] },
    "Durchgang 2: Eingabe 1200 · Ausgabe 300 · Cache gelesen 100 · Cache geschrieben 50 · tool_use · 0.012346 USD",
    "Turn 2: Input 1200 · Output 300 · Cache read 100 · Cache written 50 · tool_use · 0.012346 USD",
  );
  says(
    "model.response",
    { turn: 3, usage, stop_reason: "end_turn", cost_usd: 0.01, batch: { saved_usd: 0.01 }, content: [] },
    "Durchgang 3 (im Stapel): Eingabe 1200 · Ausgabe 300 · Cache gelesen 100 · Cache geschrieben 50 · end_turn · 0.010000 USD · 0.010000 USD gespart",
    "Turn 3 (in a batch): Input 1200 · Output 300 · Cache read 100 · Cache written 50 · end_turn · 0.010000 USD · 0.010000 USD saved",
  );
  says(
    "model.response",
    { turn: 4, usage: { in: 0, out: 0, missing: true }, stop_reason: "end_turn", cost_usd: null, batch: { fallback: "expired" }, content: [] },
    "Durchgang 4 (sofort statt im Stapel: Stapel abgelaufen): Verbrauch unbekannt (keine Angabe der Anbindung) · end_turn · Kosten unbekannt",
    "Turn 4 (at once instead of in a batch: the batch expired): Usage unknown (the connection gave none) · end_turn · Cost unknown",
  );
  says("approval.requested", { call_id: "c1", tool: "mail.forward", args: { to: "a@x" }, origin: "model" }, "Wartet auf Freigabe", "Waiting for approval");
  says(
    "approval.decided",
    { call_id: "c1", tool: "mail.forward", decision: "approved", by: "Anna", note: "fine", input: "Please\n file it." },
    "Freigegeben von Anna: fine · Eingabe: Please file it.",
    "Approved by Anna: fine · Input: Please file it.",
  );
  says("approval.decided", { call_id: "c1", tool: "mail.forward", decision: "denied", by: "Anna" }, "Abgelehnt von Anna", "Denied by Anna");
  says(
    "question.asked",
    { call_id: "c2", question: "Cost centre?", choices: ["A", "B"], deadline: TS },
    "Fragt: Cost centre? (Auswahl: A | B)",
    "Asks: Cost centre? (choices: A | B)",
  );
  says("question.answered", { call_id: "c2", reason: "deadline", at: "2026-12-08T21:17:30.000Z" }, "Keine Antwort bis zur Frist (2026-12-08 21:17 UTC)", "No answer by the deadline (2026-12-08 21:17 UTC)");
  says("question.answered", { call_id: "c2", reason: "answered", by: "Anna", choice: "A", answer: "fine", at: TS }, "Antwort von Anna: A — fine", "Answer from Anna: A — fine");
  says(
    "wait.started",
    { call_id: "c3", tool: "agent.batch", kind: "batch", turn: 3, due_at: TS, deadline: "2026-12-09T09:00:00.000Z" },
    "Durchgang 3 wartet auf einen Stapel (spätestens bis 2026-12-09 09:00 UTC, dann sofort)",
    "Turn 3 waits for a batch (until 2026-12-09 09:00 UTC at the latest, then at once)",
  );
  says(
    "wait.started",
    { call_id: "c3", tool: "wait.until", kind: "until", due_at: TS, deadline: TS, check: { kind: "mail", from_contains: ["a@x", "b@y"], subject_contains: ["Rechnung"] } },
    "Wartet bis spätestens 2026-12-09 08:00 UTC, bis eine neue Mail in der Quelle des Laufs (Absender enthält a@x oder b@y, Betreff enthält Rechnung)",
    "Waits until 2026-12-09 08:00 UTC at the latest, until a new mail in the run's source (sender contains a@x or b@y, subject contains Rechnung)",
  );
  says(
    "wait.started",
    { call_id: "c3", tool: "wait.event", kind: "event", due_at: TS, deadline: TS, key: "release", note: "for accounting" },
    "Wartet bis spätestens 2026-12-09 08:00 UTC auf das Signal „release“ — for accounting",
    "Waits until 2026-12-09 08:00 UTC at the latest for the signal “release” — for accounting",
  );
  says("wait.started", { call_id: "c3", tool: "wait.timer", kind: "timer", due_at: TS, deadline: TS }, "Schläft bis 2026-12-09 08:00 UTC", "Sleeps until 2026-12-09 08:00 UTC");
  says("wait.fired", { call_id: "c3", kind: "timer", reason: "woken", by: "Anna", started_at: TS, fired_at: TS, checks: 0 }, "Geweckt (woken) von Anna: Ein Mensch hat den Lauf geweckt.", "Woken (woken) by Anna: A human woke the run.");
  says("wait.fired", { call_id: "c3", kind: "timer", reason: "timer", started_at: TS, fired_at: TS, checks: 0 }, "Geweckt (timer): Der Wecker ist abgelaufen.", "Woken (timer): The timer ran out.");
  says("wait.extended", { call_id: "c3", tool: "wait.timer", kind: "timer", from: TS, until: "2026-12-10T09:30:00.000Z", by: "Anna" }, "Verlängert bis 2026-12-10 09:30 UTC von Anna", "Extended until 2026-12-10 09:30 UTC by Anna");
  says(
    "model.batched",
    { turn: 2, batch_id: "msgbatch_1", submitted_at: TS, recovered: true },
    "Durchgang 2 im Stapel msgbatch_1, eingereicht 2026-12-09 08:00 UTC (beim Anbieter wiedergefunden)",
    "Turn 2 in batch msgbatch_1, submitted 2026-12-09 08:00 UTC (found again at the provider)",
  );
  says("model.batch_result", { turn: 2, batch_id: "msgbatch_1", type: "succeeded" }, "Stapel msgbatch_1 fertig: Antwort für Durchgang 2", "Batch msgbatch_1 done: the answer for turn 2");
  says(
    "model.batch_result",
    { turn: 2, batch_id: "msgbatch_1", type: "errored", error: { type: "overloaded_error", message: "busy" } },
    "Stapelanfrage für Durchgang 2 gescheitert (overloaded_error: busy); der Durchgang läuft einmal sofort",
    "Batch request for turn 2 failed (overloaded_error: busy); the turn runs once at once",
  );
  says(
    "model.batch_result",
    { turn: 2, batch_id: "msgbatch_1", type: "errored" },
    "Stapelanfrage für Durchgang 2 gescheitert (Fehler); der Durchgang läuft einmal sofort",
    "Batch request for turn 2 failed (error); the turn runs once at once",
  );
  says(
    "run.artifacts",
    { files: [{ path: "output/a.csv", size: 2048, sha256: "", content_type: "text/csv" }, { path: "output/b.txt", size: 12, sha256: "", content_type: "text/plain" }], skipped: ["big.bin"] },
    "2 Ergebnisse: output/a.csv (2 KB), output/b.txt (12 B); nicht aufgenommen: big.bin",
    "2 results: output/a.csv (2 KB), output/b.txt (12 B); not taken: big.bin",
  );
  says("run.artifacts", { files: [{ path: "output/a.csv", size: 2048, sha256: "", content_type: "text/csv" }] }, "1 Ergebnis: output/a.csv (2 KB)", "1 result: output/a.csv (2 KB)");
  says("run.artifacts", { files: [] }, "Keine Ergebnisse im Ordner output/", "No results in the folder output/");
  says(
    "memory.mirror",
    {
      written: [
        { store: "notizen", path: "a.md", version: 2 },
        { store: "notizen", path: "b.md", version: 3, deleted: true },
      ],
      conflicts: [{ store: "notizen", path: "c.md", current: 3, base: 2 }],
      refused: [{ store: "notizen", path: "x" }],
      refused_total: 5,
      error: "boom",
    },
    'Gedächtnis gespeichert: notizen/a.md v2, notizen/b.md gelöscht; Konflikt: notizen/c.md (Version 3 statt 2); nicht übernommen: notizen/"x" (5 insgesamt); Abgleich gescheitert: boom',
    'Memory saved: notizen/a.md v2, notizen/b.md deleted; Conflict: notizen/c.md (version 3 instead of 2); not taken over: notizen/"x" (5 in all); Sync failed: boom',
  );
  says("escalation.resolved", { escalation_id: 7, by: "Anna", note: "done" }, "Eskalation Nr. 7 aufgelöst von Anna: done", "Escalation No. 7 resolved by Anna: done");
  says(
    "run.message",
    { n: 1, from: "schedule", kind: "schedule", text: "x", schedule_id: "s-1", occurrence: "2026-12-09T09:00:00+01:00", at: TS, unread: true },
    "Termin des Zeitplans s-1 (nicht mehr gelesen, der Lauf endete): 2026-12-09T09:00:00+01:00",
    "Occurrence of schedule s-1 (no longer read, the run ended): 2026-12-09T09:00:00+01:00",
  );
  says("run.message", { n: 2, from: "demo-postfach", kind: "item", text: "x", item_id: "m-002", at: TS }, "Item zum selben Vorgang von demo-postfach: m-002", "Item on the same matter from demo-postfach: m-002");
  says("run.message", { n: 3, from: "Start-Token", kind: "text", text: "Also file X", at: TS }, "Nachricht von Start-Token: Also file X", "Message from Start-Token: Also file X");
  says(
    "schedule.created",
    { schedule_id: "s-1", call_id: "c4", kind: "cron", cron: "0 8 * * 1-5", tz: "Europe/Berlin", task: "x", offset_min: 3, next_at: TS, ends_at: "2027-01-08T00:00:00.000Z", max_runs: 10 },
    "Zeitplan s-1 angelegt: Cron 0 8 * * 1-5 (Europe/Berlin), 3 min versetzt; nächster Termin 2026-12-09T08:00:00.000Z, endet spätestens 2027-01-08T00:00:00.000Z oder nach 10 Terminen",
    "Schedule s-1 created: Cron 0 8 * * 1-5 (Europe/Berlin), offset by 3 min; next occurrence 2026-12-09T08:00:00.000Z, ends at the latest 2027-01-08T00:00:00.000Z or after 10 occurrences",
  );
  says(
    "schedule.created",
    { schedule_id: "s-2", call_id: "c5", kind: "at", at: "2026-12-09T09:00:00+01:00", tz: "Europe/Berlin", task: "x", offset_min: 0, next_at: TS, ends_at: TS },
    "Zeitplan s-2 angelegt: einmal um 2026-12-09T09:00:00+01:00; nächster Termin 2026-12-09T08:00:00.000Z, endet spätestens 2026-12-09T08:00:00.000Z",
    "Schedule s-2 created: once at 2026-12-09T09:00:00+01:00; next occurrence 2026-12-09T08:00:00.000Z, ends at the latest 2026-12-09T08:00:00.000Z",
  );
  says("schedule.cancelled", { schedule_id: "s-1", call_id: "c6", runs: 2, messages: 1 }, "Zeitplan s-1 beendet (2 Läufe gestartet, 1 Termine in den Lauf, der ihn anlegte)", "Schedule s-1 ended (2 runs started, 1 occurrences into the run that created it)");
  says(
    "thread.started",
    { thread: "t1", call_id: "c7", title: "Check receipts", agent: { name: "pruefer", version: 3 }, tools: ["mail.list_attachments", "notify.log"] },
    "Teilauftrag t1 begonnen: Check receipts (Rolle von pruefer (Version 3); Werkzeuge: mail.list_attachments, notify.log)",
    "Thread t1 started: Check receipts (role of pruefer (version 3); tools: mail.list_attachments, notify.log)",
  );
  says("thread.started", { thread: "t2", call_id: "c8", tools: [] }, "Teilauftrag t2 begonnen (eigene Rolle; Werkzeuge: keine)", "Thread t2 started (own role; tools: none)");
  says("thread.ended", { thread: "t1", status: "succeeded", text: "All there.", turns: 1 }, "Teilauftrag t1 fertig nach 1 Durchgang: All there.", "Thread t1 done after 1 turn: All there.");
  says("thread.ended", { thread: "t2", status: "failed", error: "Limit", turns: 3 }, "Teilauftrag t2 endete ohne Ergebnis nach 3 Durchgängen: Limit", "Thread t2 ended without a result after 3 turns: Limit");
  says("notify.result", { kind: "approval_mail", ok: true, detail: "Freigabe-Mail an a@x, b@y versendet", line: rowLine("notify.approval_mail", { to: "a@x, b@y" }) }, "Freigabe-Mail an a@x, b@y versendet", "Approval mail sent to a@x, b@y");
  says(
    "tool.result",
    { id: "c9", name: "mail.forward", args: {}, ok: true, summary: "E-Mail weitergeleitet an a@x (Kommentar: please book)", origin: "model", line: rowLine("mail.forwarded", { to: "a@x", comment: rowLine("sfx.comment", { comment: "please book" }) }) },
    "E-Mail weitergeleitet an a@x (Kommentar: please book)",
    "Mail forwarded to a@x (comment: please book)",
  );
  says(
    "run.escalation",
    { escalation_id: 1, tool: "notify.escalate", reason: "Unclear — Vorschlag: call", line: rowLine("escalation.suggestion", { reason: "Unclear", suggestion: "call" }) },
    "Unclear — Vorschlag: call",
    "Unclear — suggestion: call",
  );
  // Free text has no line: a model's answer, its thinking, a command's output
  assert.equal(row("run.result", { text: "Fertig." }).line, undefined);
  assert.equal(row("sandbox.output", { call_id: "c", stream: "stdout", text: "Ausgabe" }).line, undefined);
});

test("Wächter und Wecken: die Zeilen sagen, was checkLine und wakeText dem Modell sagen, Wort für Wort", () => {
  const checks: WaitCheck[] = [
    { kind: "run", run_id: "r-1" },
    { kind: "sandbox", command: "ls output/" },
    { kind: "mail" },
    { kind: "mail", subject_contains: ["Rechnung", "Mahnung"] },
    { kind: "http", url: "https://status.example/x" },
    { kind: "http", url: "https://status.example/x", status: 200, contains: "fertig", json_path: "a.b", equals: "done" },
    { kind: "http", url: "https://status.example/x", json_path: "n", greater: 3 },
    { kind: "http", url: "https://status.example/x", json_path: "n", less: 3 },
    { kind: "http", url: "https://status.example/x", json_path: "n", changed: true },
  ];
  for (const c of checks) {
    assert.equal(sayRowLine("de", checkRowLine(c)), checkLine(c), JSON.stringify(c));
    assert.doesNotMatch((sayRowLine("en", checkRowLine(c)) ?? "").replace(/„[^“]*“/g, ""), GERMAN, JSON.stringify(c));
  }
  const fired: WaitFiredData = {
    call_id: "c1",
    kind: "until",
    reason: "check_failing",
    started_at: "2026-12-09T08:00:00.000Z",
    fired_at: "2026-12-09T08:42:00.000Z",
    checks: 5,
    by: "Anna",
    check: { kind: "run", run_id: "r-1" },
    key: "k",
    error: "ECONNREFUSED",
    observed: "zuletzt",
    note: "Rechnung abwarten",
  };
  const { text, line } = wakeTextOf(fired, "abc123");
  assert.equal(text, wakeText(fired, "abc123"));
  const head = sayRowLine("de", line) ?? "";
  assert.ok(text.startsWith(`${head}\n=== DATENBLOCK abc123`), text);
  const en = localDetail("en", { detail: text, line });
  assert.ok(en.startsWith("Woken (check_failing): The watcher's check kept failing.\nSlept from 2026-12-09T08:00:00.000Z to 2026-12-09T08:42:00.000Z (42 min).\nWoken by: Anna."), en);
  assert.ok(en.endsWith(text.slice(head.length)), "the data blocks as they were");
  // Without a nonce (the run's row of a wake), no data blocks and no word of them
  const plain = wakeTextOf({ ...fired, error: undefined, observed: undefined }, "");
  assert.equal(sayRowLine("de", plain.line), plain.text);
});

test("Gespeicherte Zeilen: eine Zeile über ihrer Grenze fällt weg, die Zeile zeigt dann ihr deutsches Detail", () => {
  const long = rowsOf({ seq: 1, ts: TS, thread_id: "main", type: "run.message", data: { n: 1, from: "x".repeat(ROW_LINE_KEEP), kind: "text", text: "Hallo", at: TS } });
  const short = rowsOf({ seq: 2, ts: TS, thread_id: "main", type: "approval.requested", data: { call_id: "c", tool: "mail.forward", args: {}, origin: "model" } });
  const [a, b] = compactRows([...long, ...short]);
  assert.equal(a?.line, undefined);
  assert.equal(localDetail("en", { detail: a!.detail, line: a!.line }), a!.detail);
  assert.deepEqual(b?.line, { code: "approval.waiting" } satisfies RowLine);
});
