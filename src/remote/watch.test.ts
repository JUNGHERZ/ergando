// Times and details in `ergando watch`: a line shows the terminal's local time, watch names the zone once when it
// begins, and a detail is cut to the width of the terminal, whole when the lines go to a pipe.

process.env.TZ = "Europe/Berlin";

import { strict as assert } from "node:assert";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { t } from "./i18n/index.js";
import { clock, fit, formatEvent, formatRow, terminalZone } from "./watch.js";

const plain = (s: string | null): string => stripVTControlCharacters(s ?? "");

test("Zeiten in der Zone des Terminals, die watch zu Beginn nennt", () => {
  assert.equal(terminalZone(), "Europe/Berlin");
  assert.equal(plain(clock("2026-12-10T08:00:00.000Z")), "09:00:00", "Winterzeit");
  assert.equal(plain(clock("2026-07-10T08:00:00.000Z")), "10:00:00", "Sommerzeit");
  assert.match(plain(clock("kein Datum")), /^\d\d:\d\d:\d\d$/, "ohne lesbare Zeit die Uhr von jetzt");
  assert.ok(t("watch.follow_live", { zone: terminalZone() }).includes("Europe/Berlin"));
  assert.ok(t("watch.follow_run", { id: "019b", zone: terminalZone() }).includes("Europe/Berlin"));
});

test("Einzelheiten passen in die Breite des Terminals, in eine Pipe gehen sie ganz", () => {
  assert.equal(fit("kurz", 20, 80), "kurz");
  const cut = fit("a".repeat(100), 20, 80);
  assert.equal(cut.length, 60);
  assert.ok(cut.endsWith("…"));
  assert.equal(fit("a".repeat(100), 20, undefined), "a".repeat(100), "ohne Terminal ganz");
  assert.equal(fit("a".repeat(100), 75, 80).length, 20, "mindestens 20 Zeichen Platz");
  assert.equal(Array.from(fit("😀".repeat(50), 0, 30)).length, 30, "gezählt in Zeichen, nicht in UTF-16");

  const ts = "2026-12-10T08:00:00.000Z";
  const detail = "x".repeat(300);
  for (const line of [
    formatRow({ ts, status: "ok", tool: "mail.forward", detail }, 100),
    formatEvent("run:tool", { ts, status: "ok", tool: "mail.forward", detail }, 100),
    formatEvent("run:start", { ts, skill: "buchhaltung/rechnungen", subject: detail }, 100),
  ]) {
    const shown = plain(line);
    assert.ok(Array.from(shown).length <= 100, `höchstens 100 Zeichen: ${shown.length}`);
    assert.ok(shown.endsWith("…"), shown);
    assert.ok(shown.startsWith("09:00:00"), shown);
  }
  // A wide terminal shows more than 90 characters, a pipe everything
  assert.ok(plain(formatRow({ ts, status: "ok", tool: "t", detail: "y".repeat(150) }, 200)).includes("y".repeat(150)));
  assert.ok(plain(formatRow({ ts, status: "ok", tool: "t", detail }, undefined)).includes(detail));
});
