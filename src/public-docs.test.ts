// What the public reads holds nothing that only makes sense inside the company that builds Ergando: no steps,
// milestones, iterations, reviews or decisions of its plan, no screens of its mockup, no internal hosts, tools, other
// projects or mailboxes. Checked are the docs and the handbook in both languages (docs/API.md carries the catalog's
// descriptions), the READMEs, SKILL.md, SECURITY.md, LICENSE.md, the npm package's README and manifest, .env.example,
// the Compose files, the images' Dockerfile and entrypoint, the sandbox image's folder, the demo data the images
// carry, the workflows, the website's sources and the files of the web UI that every browser gets as they are
// (ui/index.html, ui/boot.js, ui/sw.js, ui/ergando.css). And what goes out built: the website as `npm run site:build`
// makes it, the changelog aside (its page, its Markdown and its entries in the search; llms-full.txt holds none of
// it), and the npm package as `npm run cli:pack` assembles it, both built here into a temporary folder. And the code
// the images run, comments included: the compiled dist/ as docker/Dockerfile leaves it (without the tests and their
// helpers) and the web UI's bundle, made here as `npm run ui:build` makes it.
//
// The internal names are not written here: the test compares every word with their SHA-256 values, and the address
// at a mail domain of the company likewise (the public contact of the imprint excepted). The self-test takes
// neutral stand-ins.

import { strict as assert } from "node:assert";
import test, { after } from "node:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build as bundle } from "esbuild";
import { stageCliPackage } from "./scripts/pack-cli.js";
import { buildSite } from "./site/build.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

// Reviews are counted past ten; "die erste Prüfung" is plain German for the first check
const ORDINAL_EN =
  "(?:tenth|eleventh|twelfth|(?:thir|four|fif|six|seven|eigh|nine)teenth|twentieth|thirtieth|fortieth|(?:twenty|thirty|forty)-(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth))";
const ORDINAL_DE =
  "(?:zehnte|elfte|zwölfte|(?:drei|vier|fünf|sech|sieb|acht|neun)zehnte|zwanzigste|dreißigste|vierzigste|(?:ein|zwei|drei|vier|fünf|sechs|sieben|acht|neun)und(?:zwanzig|dreißig|vierzig)ste)[nmrs]?";

const INTERNAL: ReadonlyArray<{ what: string; pattern: RegExp }> = [
  { what: "a step of the plan", pattern: /\bplan ?steps?\b|Planschritt|\b(?:[Ss]teps?|Schritte?) \d+\.\d+/i },
  // A milestone is written with a capital M: m0 and m1 in code are names of variables
  { what: "a milestone", pattern: /\bM\d{1,2}\b|[Mm]ilestone|MILESTONE|[Mm]eilenstein/ },
  { what: "a review", pattern: /\b[Rr]eview \d+|\b\d+\. Review|\bPrüfung \d+|\b[1-9]\d\.\s*Prüfung\b|\b[1-9]\d(?:st|nd|rd|th)\s+review\b/ },
  { what: "a review by its ordinal", pattern: new RegExp(`\\b${ORDINAL_EN}\\s+review\\b|\\b${ORDINAL_DE}\\s+Prüfung\\b`, "i") },
  { what: "a decision of the plan", pattern: /\bdecisions? D\d+\b|\bEntscheidung(?:en)? D\d+\b|\(D\d+\b/ },
  { what: "an iteration", pattern: /\biteration \d/i },
  { what: "the mockup", pattern: /\bmock-?up/i },
  { what: "a screen of the mockup", pattern: /\b(?:AH|DS)\d{1,2}\b/ },
  { what: "the internal test server", pattern: /Testserver|\bthe test server\b|\bauf einem Knoten\b|\bon a node\b/ },
];

/** What only the company knows, as SHA-256 values */
interface Names {
  /** Words in lower case: internal tools and hosts (a host's number at the end, with an "h" after it, does not count), other projects of the company, the mail host of a real mailbox */
  words: ReadonlySet<string>;
  /** The company's mail domains: an address there is internal */
  mailDomains: ReadonlySet<string>;
  /** Unless it is public: the contact the imprint names */
  publicAddresses: ReadonlySet<string>;
}

const COMPANY: Names = {
  words: new Set([
    "3f6a8cacaf85fe6c534097605f05b49ccb31985c3e325f6fcae804c0239b621d",
    "a012deb3f95feda2731373f2d9e2861394f78d2d570408bb3193e04a630e2c96",
    "01840d7ad37be32035928eb0c3581e5607325ca624bd1caf2c95500271336703",
    "054dc481469755517c5df2fb63556f73dbd771a20d3664acbfa583ad74df6065",
    "184945b50c1f6898d5cce60dd94511958c04ed6bcfc348ca2068297ffb760e21",
    "85d8b9167ab314cecd9460c88b8a7950e68f10413bed607e6d41286a0048bd40",
    "404d487a9fc37b2c0ea3d07837dba45eb18c32a8fbd54e8d7dcbfc56b1b69ef5",
    "d3953fa618cb25da0d9cf853f02849454539154f9ac7f972a8b0fa9ba24b5e27",
    "ee15deda71879db6390d9bbdaa6e04df8e7c1fcf2dd0d46689418b2b1497b354",
    "86b468bf8549504c71446c7d81b1f5299e0d0cb7834d4bab278b35d42e39f94b",
  ]),
  mailDomains: new Set([
    "a114ecaf43d739b0e4ed82ca5f8b2516ad1e99a2e4908818bf386f26c133ed11",
    "bf0edfa4d551eb6c930ee6dcf1fd82c38ee562e299a2eed5b8e28ce92cd34a7f",
  ]),
  publicAddresses: new Set(["3c2c421b9609b631004d58ee123892de305320886db87c47ebd93b64f1325978"]),
};

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const hashes = new Map<string, string>();
function hashOf(text: string): string {
  let hash = hashes.get(text);
  if (hash === undefined) {
    hash = sha256(text);
    hashes.set(text, hash);
  }
  return hash;
}

/** The geometry of a drawing is no text: "M15 3l…" in a path is no milestone */
const withoutGeometry = (line: string): string => line.replace(/\b(?:d|points|viewBox)=(?:"[^"]*"|'[^']*')/g, "");

/** What a line names that only makes sense inside the company: what it is, and what was found */
function internal(line: string, names: Names = COMPANY): { what: string; found: string }[] {
  const text = withoutGeometry(line);
  const found: { what: string; found: string }[] = [];
  for (const { what, pattern } of INTERNAL) {
    const m = pattern.exec(text);
    if (m) found.push({ what, found: m[0] });
  }
  for (const word of new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])) {
    if (names.words.has(hashOf(word)) || names.words.has(hashOf(word.replace(/\d+h?$/, "")))) found.push({ what: "an internal name", found: word });
  }
  for (const m of text.matchAll(/[\p{L}\p{N}._%+-]+@([\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)/gu)) {
    const labels = m[1]!.toLowerCase().split(".");
    const domains = labels.slice(0, -1).map((_label, i) => labels.slice(i).join("."));
    if (domains.some((d) => names.mailDomains.has(hashOf(d))) && !names.publicAddresses.has(hashOf(m[0].toLowerCase()))) {
      found.push({ what: "an internal mailbox", found: m[0] });
    }
  }
  return found;
}

/** Every finding of some files, line by line */
function scan(files: Iterable<{ name: string; text: string }>): string[] {
  const found: string[] = [];
  for (const { name, text } of files) {
    text.split("\n").forEach((line, i) => {
      for (const f of internal(line)) found.push(`${name}:${i + 1}: ${f.what} („${f.found}“)`);
    });
  }
  return found;
}

/** Files that are text, by their names */
const TEXT = /\.(?:md|html|css|js|mjs|json|txt|xml|ya?ml|sh|svg|webmanifest)$|(?:^|\/)(?:Dockerfile|CNAME|ergando-run)$/;

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
}

/** The text files of a folder, as paths relative to `base` with forward slashes */
const textsIn = (dir: string, base = ROOT): string[] =>
  walk(dir)
    .map((f) => relative(base, f).split(sep).join("/"))
    .filter((f) => TEXT.test(f));

function publicFiles(): string[] {
  const md = (dir: string) =>
    readdirSync(join(ROOT, dir))
      .filter((f) => f.endsWith(".md"))
      .map((f) => `${dir}/${f}`);
  return [
    ...md("docs"),
    ...md("docs/handbook/en"),
    ...md("docs/handbook/de"),
    ...readdirSync(join(ROOT, "deploy"))
      .filter((f) => /\.ya?ml$/.test(f))
      .map((f) => `deploy/${f}`),
    "README.md",
    "README.de.md",
    "SKILL.md",
    "SECURITY.md",
    "LICENSE.md",
    "packages/cli/README.md",
    "packages/cli/package.json",
    ".env.example",
    "docker/Dockerfile",
    "docker/entrypoint.sh",
    ...textsIn(join(ROOT, "docker/sandbox")),
    ...textsIn(join(ROOT, "demo")),
    ...textsIn(join(ROOT, ".github")),
    ...textsIn(join(ROOT, "site")),
    "ui/index.html",
    "ui/boot.js",
    "ui/sw.js",
    "ui/ergando.css",
  ];
}

const BUILT = mkdtempSync(join(tmpdir(), "ergando-public-"));
after(() => rmSync(BUILT, { recursive: true, force: true }));

test("Öffentliche Dateien: keine Schritte, Meilensteine, Reviews oder Entscheidungen des Plans, keine internen Hosts, Werkzeuge, Projekte oder Postfächer", () => {
  const files = publicFiles();
  assert.ok(files.length > 90, `${files.length} Dateien`);
  for (const dir of ["site/", ".github/workflows/", "docker/sandbox/", "demo/"]) assert.ok(files.some((f) => f.startsWith(dir)), `nichts aus ${dir}`);
  assert.deepEqual(scan(files.map((name) => ({ name, text: readFileSync(join(ROOT, name), "utf8") }))), []);
});

test("Öffentliche Dateien: die gebaute Website nennt nichts davon, ihr Changelog ausgenommen", () => {
  const out = join(BUILT, "_site");
  buildSite({ root: ROOT, out });
  const files: { name: string; text: string }[] = [];
  for (const name of textsIn(out, out)) {
    // The changelog's page and its Markdown
    if (/^docs\/changelog(?:\/|\.md$)/.test(name)) continue;
    let text = readFileSync(join(out, name), "utf8");
    if (name.endsWith("search-index.json")) {
      // One entry per line, without the changelog's
      text = (JSON.parse(text) as { url: string }[])
        .filter((e) => !e.url.startsWith("/docs/changelog/"))
        .map((e) => JSON.stringify(e))
        .join("\n");
    }
    files.push({ name: `_site/${name}`, text });
  }
  for (const name of ["index.html", "de/index.html", "llms.txt", "llms-full.txt", "search-index.json", "de/search-index.json", "docs/handbook/runs/index.html"]) {
    assert.ok(files.some((f) => f.name === `_site/${name}`), `_site/${name} fehlt`);
  }
  assert.deepEqual(scan(files), []);
});

test("Öffentliche Dateien: das npm-Paket der Remote-CLI nennt nichts davon, auch sein Bündel nicht", () => {
  const out = join(BUILT, "npm");
  stageCliPackage(ROOT, out);
  const files = textsIn(out, out).map((name) => ({ name: `npm/${name}`, text: readFileSync(join(out, name), "utf8") }));
  for (const name of ["bin/ergando.mjs", "SKILL.md", "README.md", "package.json"]) assert.ok(files.some((f) => f.name === `npm/${name}`), `npm/${name} fehlt`);
  assert.deepEqual(scan(files), []);
});

/** The compiled code as docker/Dockerfile leaves it in the image: without the tests, the test helpers and the scripts that run them */
const IMAGE_DROPS = new Set(["dist/scripts/run-tests.js", "dist/scripts/screenshots.js"]);
const inImage = (name: string): boolean => !/\.(?:test|uitest)\.js$/.test(name) && !name.startsWith("dist/testing/") && !IMAGE_DROPS.has(name);

test("Öffentliche Dateien: der Code, den die Images ausführen, nennt nichts davon, auch das Bündel der Oberfläche nicht", async () => {
  const dist = textsIn(join(ROOT, "dist")).filter(inImage);
  for (const name of ["dist/main.js", "dist/engine/runner.js", "dist/registry/store.js", "dist/core/vault.js"]) assert.ok(dist.includes(name), `${name} fehlt`);
  assert.ok(!dist.some((name) => name.endsWith(".test.js")), "Tests sind nicht im Image");
  // The web UI's bundle as `npm run ui:build` makes it (the image builds it the same way)
  const ui = join(BUILT, "ui");
  await bundle({ entryPoints: [join(ROOT, "ui/src/app.ts")], bundle: true, outfile: join(ui, "app.js"), format: "esm", loader: { ".css": "css" }, logLevel: "silent" });
  const bundled = textsIn(ui, ui).map((name) => ({ name: `ui/dist/${name}`, text: readFileSync(join(ui, name), "utf8") }));
  assert.ok(bundled.some((f) => f.name === "ui/dist/app.js"), "ui/dist/app.js fehlt");
  assert.deepEqual(scan([...dist.map((name) => ({ name, text: readFileSync(join(ROOT, name), "utf8") })), ...bundled]), []);
});

test("Öffentliche Dateien: die Prüfung erkennt, wofür sie da ist", () => {
  // Neutral stand-ins for the company's names, hashed as they are
  const names: Names = {
    words: new Set(["examplehost", "sampletool"].map(sha256)),
    mailDomains: new Set(["example.org"].map(sha256)),
    publicAddresses: new Set(["contact@example.org"].map(sha256)),
  };
  const hits = (line: string): string[] => internal(line, names).map(({ what }) => what);
  assert.deepEqual(hits("since step 6.2, import only"), ["a step of the plan"]);
  assert.deepEqual(hits("seit Schritt 8.3"), ["a step of the plan"]);
  assert.deepEqual(hits("Sandboxes (M4)"), ["a milestone"]);
  assert.deepEqual(hits("ab dem Meilenstein; the next milestone"), ["a milestone"]);
  assert.deepEqual(hits("(since review 23 B)"), ["a review"]);
  assert.deepEqual(hits("Konfiguration (22. Review)"), ["a review"]);
  assert.deepEqual(hits("seit der 25. Prüfung"), ["a review"]);
  assert.deepEqual(hits("its login stands (24th review)"), ["a review"]);
  assert.deepEqual(hits("past a firewall (twentieth review)"), ["a review by its ordinal"]);
  assert.deepEqual(hits("a dashed edge (twenty-second review)"), ["a review by its ordinal"]);
  assert.deepEqual(hits("seit der zwanzigsten Prüfung"), ["a review by its ordinal"]);
  assert.deepEqual(hits("The website (decision D14) builds"), ["a decision of the plan"]);
  assert.deepEqual(hits("one stylesheet (decisions D3, D14, D15)"), ["a decision of the plan"]);
  assert.deepEqual(hits("The summary row (D10): a second header row"), ["a decision of the plan"]);
  assert.deepEqual(hits("nach Entscheidung D4"), ["a decision of the plan"]);
  assert.deepEqual(hits("Cards as in the mockup"), ["the mockup"]);
  assert.deepEqual(hits("rows as before (AH21 rm84px)"), ["a screen of the mockup"]);
  assert.deepEqual(hits("deployed with sampletool on examplehost2"), ["an internal name", "an internal name"]);
  assert.deepEqual(hits("on Examplehost1h, see SampleTool's docs"), ["an internal name", "an internal name"]);
  assert.deepEqual(hits("mail input@example.org or ops@mail.example.org"), ["an internal mailbox", "an internal mailbox"]);
  // What may stay: versions, dates, a test's own server, Microsoft 365, the public contact, other domains, drawings,
  // the first check, colours, words that only contain a name
  assert.deepEqual(hits("since 0.8.4, Notion-Version: 2026-12-01, against a test server, M365 and step 1 of 3"), []);
  assert.deepEqual(hits('Email: <a href="mailto:contact@example.org">contact@example.org</a> or someone@example.com'), []);
  assert.deepEqual(hits('<path d="M15 3l6 6M5 12h14"/><polygon points="12,2 22,8"/>'), []);
  assert.deepEqual(hits("die erste Prüfung nach dem ersten Abstand; the first review of a tool; --bg: #0B1D26"), []);
  assert.deepEqual(hits("sampletools and myexamplehost are other words"), []);
  assert.deepEqual(hits("const m0 = before.model ?? {}; const m1 = after.model ?? {};"), []);
  // The company's own lists hold hashes only
  for (const set of [COMPANY.words, COMPANY.mailDomains, COMPANY.publicAddresses]) for (const hash of set) assert.match(hash, /^[0-9a-f]{64}$/);
});
