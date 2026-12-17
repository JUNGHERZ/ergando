// The handbook's Markdown in the web UI: src/core/markdown.ts (re-exported by ui/src/markdown.ts)
// reads a chapter into blocks and inline pieces that ui/src/handbook.ts builds as text, never as HTML. Cases for
// each kind of block and mark, then the real chapters under docs/handbook (or HANDBOOK_DIR), as the server hands them
// out: every `##` heading meets its section, no mark is left in the text, and every link leads to a chapter and
// section that exist.

import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseChapter, plainText } from "../core/handbook.js";

type Inline = { t: "text" | "code"; v: string } | { t: "strong" | "em"; c: Inline[] } | { t: "link"; href: string; c: Inline[] };
type Block =
  | { t: "heading"; level: number; c: Inline[] }
  | { t: "paragraph"; c: Inline[] }
  | { t: "list"; ordered: boolean; start: number; tight: boolean; items: Block[][] }
  | { t: "table"; align: string[]; head: Inline[][]; rows: Inline[][][] }
  | { t: "code"; lang: string; text: string }
  | { t: "quote"; c: Block[] }
  | { t: "rule" };
interface Markdown {
  parseMarkdown(source: string): Block[];
  parseInline(source: string): Inline[];
  inlineText(nodes: Inline[]): string;
  markdownText(source: string): string;
  snippet(text: string, words: string[], size?: number): string;
  chapterLink(href: string, here: string): { chapter: string; section: string } | null;
}

const DOCS = process.env.HANDBOOK_DIR || resolve("docs", "handbook");

/** The reader is shared by the web UI and the website build (src/core/markdown.ts); the UI re-exports it */
async function markdown(): Promise<Markdown> {
  return (await import("../core/markdown.js")) as Markdown;
}

test("Markdown des Handbuchs: Blöcke, verschachtelte Listen, Tabellen und Code", async () => {
  const md = await markdown();
  const blocks = md.parseMarkdown(
    [
      "# Titel",
      "",
      "Ein Absatz,",
      "über zwei Zeilen.",
      "",
      "## Abschnitt",
      "",
      "1. Erstens",
      "   - innen a",
      "   - innen b",
      "2. Zweitens:",
      "",
      "   ```bash",
      "   ergando runs list",
      "     --status failed",
      "   ```",
      "",
      "3. Drittens",
      "",
      "| Was | Wie viel | Befehl |",
      "|:---|---:|:---:|",
      "| Läufe | 3 | `a | b` |",
      "| nur eine Zelle |",
      "",
      "### Unterabschnitt",
      "",
      "- eng",
      "- gepackt",
      "> zitiert",
      "",
      "---",
    ].join("\n"),
  );
  assert.deepEqual(
    blocks.map((b) => b.t),
    ["heading", "paragraph", "heading", "list", "table", "heading", "list", "quote", "rule"],
  );
  assert.equal(md.inlineText((blocks[1] as { c: Inline[] }).c), "Ein Absatz, über zwei Zeilen.");
  const ordered = blocks[3] as Extract<Block, { t: "list" }>;
  assert.equal(ordered.ordered, true);
  assert.equal(ordered.tight, false, "eine Leerzeile zwischen den Punkten: locker");
  assert.equal(ordered.items.length, 3);
  assert.deepEqual(ordered.items[0]!.map((b) => b.t), ["paragraph", "list"]);
  const inner = ordered.items[0]![1] as Extract<Block, { t: "list" }>;
  assert.equal(inner.tight, true);
  assert.equal(inner.items.length, 2);
  assert.deepEqual(ordered.items[1]!.map((b) => b.t), ["paragraph", "code"]);
  assert.deepEqual(ordered.items[1]![1], { t: "code", lang: "bash", text: "ergando runs list\n  --status failed" });
  const table = blocks[4] as Extract<Block, { t: "table" }>;
  assert.deepEqual(table.align, ["left", "right", "center"]);
  assert.equal(table.rows.length, 2);
  assert.deepEqual(table.rows[0]![2], [{ t: "code", v: "a | b" }], "ein Strich im Code trennt keine Zellen");
  assert.deepEqual(table.rows[1]!.map((c) => md.inlineText(c)), ["nur eine Zelle", "", ""]);
  assert.equal((blocks[5] as { level: number }).level, 3);
  assert.equal((blocks[6] as Extract<Block, { t: "list" }>).tight, true);
});

test("Markdown des Handbuchs: Code, fett, kursiv und Verweise im Text; alles andere bleibt Text", async () => {
  const md = await markdown();
  assert.deepEqual(md.parseInline("**„Freigaben“:** mit `runs_approve` und *Notiz*"), [
    { t: "strong", c: [{ t: "text", v: "„Freigaben“:" }] },
    { t: "text", v: " mit " },
    { t: "code", v: "runs_approve" },
    { t: "text", v: " und " },
    { t: "em", c: [{ t: "text", v: "Notiz" }] },
  ]);
  assert.deepEqual(md.parseInline("siehe [Läufe](runs.md#waiting)."), [
    { t: "text", v: "siehe " },
    { t: "link", href: "runs.md#waiting", c: [{ t: "text", v: "Läufe" }] },
    { t: "text", v: "." },
  ]);
  // Words with underscores, a cron expression, HTML and escapes stay as they are written
  assert.equal(md.inlineText(md.parseInline("max_tokens und API_TOKEN")), "max_tokens und API_TOKEN");
  assert.deepEqual(md.parseInline("(cron 0 7 * * 1)"), [{ t: "text", v: "(cron 0 7 * * 1)" }]);
  assert.deepEqual(md.parseInline('<img src=x onerror="alert(1)"> &amp; \\*kein\\* Bild ![Bild](a.png)'), [
    { t: "text", v: '<img src=x onerror="alert(1)"> & *kein* Bild ' },
    { t: "text", v: "Bild" },
  ]);
  // Only links between chapters lead somewhere
  assert.deepEqual(md.chapterLink("runs.md#waiting", "vault"), { chapter: "runs", section: "waiting" });
  assert.deepEqual(md.chapterLink("./sources.md", "vault"), { chapter: "sources", section: "" });
  assert.deepEqual(md.chapterLink("#entries", "vault"), { chapter: "vault", section: "entries" });
  for (const href of ["https://example.com", "javascript:alert(1)", "../README.md", "runs.md#Wartet", "/ui/x.md"]) assert.equal(md.chapterLink(href, "vault"), null, href);
  // A hit's snippet: plain text around the first word found, cut at words
  const text = md.markdownText(`Vorne steht **viel** Text. ${"Füllwort ".repeat(40)}Hier ist die Freigabe per Mail, und danach ${"mehr ".repeat(40)}`);
  const cut = md.snippet(text, ["freigabe"], 80);
  assert.match(cut, /^… .*Freigabe per Mail.* …$/);
  assert.ok(cut.length <= 90, cut);
  assert.ok(!text.includes("**"));
});

test(
  "Die Kapitel des Handbuchs lesen sich in der Oberfläche: jede Überschrift trifft ihren Abschnitt, keine Marke bleibt stehen, jeder Verweis findet sein Ziel",
  // The chapters come with their own branch; until they are there, this test waits for them
  { skip: existsSync(join(DOCS, "en")) && existsSync(join(DOCS, "de")) ? false : `keine Kapitel unter ${DOCS}` },
  async () => {
    const md = await markdown();
    const problems: string[] = [];
    let chapters = 0;
    for (const lang of ["en", "de"] as const) {
      const files = readdirSync(join(DOCS, lang)).filter((f) => f.endsWith(".md"));
      const sectionsOf = new Map(files.map((f) => [f.slice(0, -3), parseChapter(f.slice(0, -3), lang, readFileSync(join(DOCS, lang, f), "utf8"))]));
      for (const [id, chapter] of sectionsOf) {
        chapters++;
        const where = `${lang}/${id}`;
        // As the server hands it out (handbook.get): the ids taken out of the headings
        const blocks = md.parseMarkdown(chapter.markdown);
        const heads = blocks.filter((b): b is Extract<Block, { t: "heading" }> => b.t === "heading" && b.level === 2).map((b) => md.inlineText(b.c).trim());
        assert.deepEqual(heads, chapter.sections.map((s) => plainText(s.title)), `${where}: Überschriften und Abschnitte`);
        const visit = (nodes: Inline[]): void => {
          for (const n of nodes) {
            if (n.t === "text" && /\*\*|`|\]\(/.test(n.v)) problems.push(`${where}: Marke im Text: ${n.v}`);
            if (n.t === "link") {
              const to = md.chapterLink(n.href, id);
              const target = to ? sectionsOf.get(to.chapter) : undefined;
              if (!to || !target) problems.push(`${where}: Verweis ohne Kapitel: ${n.href}`);
              else if (to.section && !target.sections.some((s) => s.id === to.section)) problems.push(`${where}: Verweis ohne Abschnitt: ${n.href}`);
            }
            if ("c" in n) visit(n.c);
          }
        };
        const walk = (list: Block[]): void => {
          for (const b of list) {
            if (b.t === "heading" || b.t === "paragraph") visit(b.c);
            else if (b.t === "list") b.items.forEach(walk);
            else if (b.t === "quote") walk(b.c);
            else if (b.t === "table") [b.head, ...b.rows].forEach((row) => row.forEach(visit));
          }
        };
        walk(blocks);
        const fences = (readFileSync(join(DOCS, lang, `${id}.md`), "utf8").match(/^\s*```/gm) ?? []).length;
        const code = (list: Block[]): number => list.reduce((n, b) => n + (b.t === "code" ? 1 : b.t === "list" ? b.items.reduce((k, item) => k + code(item), 0) : b.t === "quote" ? code(b.c) : 0), 0);
        assert.equal(code(blocks) * 2, fences, `${where}: jeder Codeblock`);
      }
    }
    assert.ok(chapters >= 2, `nur ${chapters} Kapitel gelesen`);
    assert.deepEqual(problems, []);
  },
);
