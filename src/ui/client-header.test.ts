// Every request of the web UI names its client, checked in its sources: a token used only in the browser counts as
// used through the web UI in tokens.list — the sign-in check, the calls, the downloads and both live streams alike.
// The server reads the door from the header x-ergando-client (src/server/app.ts); the UI's requests take their
// headers from uiHeaders() in ui/src/api.ts, which sets it.
import { strict as assert } from "node:assert";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const DIR = resolve("ui", "src");
const FILES = readdirSync(DIR)
  .filter((f) => f.endsWith(".ts"))
  .map((f) => ({ name: f, text: readFileSync(join(DIR, f), "utf8") }));

/** The text of a call from its opening parenthesis to the one that closes it, skipping quoted text */
function callAt(text: string, open: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
}

const lineOf = (text: string, at: number): number => text.slice(0, at).split("\n").length;

test("Jede Anfrage der Oberfläche nennt sich als Client ui: Anmeldeprüfung, Aufrufe, Downloads und beide Live-Streams", () => {
  const calls: string[] = [];
  const unnamed: string[] = [];
  for (const f of FILES) {
    // fetch( with an argument: "fetch()" in a comment is no call
    for (const m of f.text.matchAll(/\bfetch\((?=\s*[^)\s])/g)) {
      const where = `${f.name}:${lineOf(f.text, m.index)}`;
      calls.push(where);
      if (!/\buiHeaders\(/.test(callAt(f.text, m.index + "fetch".length))) unnamed.push(where);
    }
  }
  assert.ok(calls.length >= 4, `nur ${calls.length} Aufrufe von fetch gefunden: ${calls.join(", ")}`);
  assert.deepEqual(unnamed, [], "Anfragen ohne die Kopfzeilen der Oberfläche");
  // uiHeaders itself names the client
  const api = FILES.find((f) => f.name === "api.ts")!.text;
  const helper = /export function uiHeaders\([^)]*\)[^{]*\{([\s\S]*?)\n\}/.exec(api)?.[1] ?? "";
  assert.match(helper, /"x-ergando-client": "ui"/);
  // The live streams (fetch, not EventSource) take them too
  const stream = FILES.find((f) => f.name === "stream.ts")!.text;
  assert.match(stream, /\.\.\.uiHeaders\(token\)/);
  assert.doesNotMatch(FILES.map((f) => f.text).join("\n"), /new EventSource\(/, "EventSource kann keine Kopfzeilen senden");
});
