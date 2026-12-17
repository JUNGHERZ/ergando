// Tests for skill bundles: reading and checking a bundle, its
// versions in the registry, the binding to agents through allowed-tools, the
// guard against deleting a bundle in use, and the SKILL.md text in the prompt;
// a version packed as a ZIP, two versions compared file by
// file, and the registry's check without saving.

import { strict as assert } from "node:assert";
import test from "node:test";
import { deflateSync, strToU8, unzipSync, zipSync } from "fflate";
import { randomBytes } from "node:crypto";
import { crc32 } from "node:zlib";
import {
  BUNDLE_MAX_BYTES,
  BUNDLE_PATH_MAX,
  BundleBusyError,
  BundleLimitError,
  SKILL_MD_MAX_BYTES,
  bundleChanges,
  normalizePath,
  parseBundle,
  unzipBundle,
  zipBundle,
  type BundleFile,
} from "./bundle.js";
import { makeTestRegistry } from "../testing/registry.js";
import { parseAgent } from "./parse.js";
import { jobFromAgent, planJobs } from "../engine/jobs.js";
import { systemPrompt } from "../engine/runner.js";

const SKILL_MD = `---
name: rechnungspruefung
description: Prüft Eingangsrechnungen auf Pflichtangaben.
allowed-tools: storage.save_attachments notify.escalate
---

# Rechnungsprüfung

Prüfe Rechnungsnummer, Datum und Betrag.
`;

function files(extra: Record<string, string> = {}, skill = SKILL_MD): BundleFile[] {
  return Object.entries({ "SKILL.md": skill, "references/pflichtangaben.md": "§ 14 UStG", ...extra }).map(([path, text]) => ({
    path,
    data: Buffer.from(text, "utf8"),
  }));
}

test("Bündel: SKILL.md mit Frontmatter wird gelesen, Dateien sortiert, gleicher Inhalt gleicher Hash", () => {
  const parsed = parseBundle(files({ "scripts/pruefe.py": "print('ok')" }));
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.equal(parsed.value.manifest.name, "rechnungspruefung");
  assert.deepEqual(parsed.value.manifest["allowed-tools"], ["storage.save_attachments", "notify.escalate"]);
  assert.match(parsed.value.body, /^# Rechnungsprüfung/);
  assert.doesNotMatch(parsed.value.body, /allowed-tools/, "ohne Frontmatter");
  assert.deepEqual(parsed.value.files.map((f) => f.path), ["SKILL.md", "references/pflichtangaben.md", "scripts/pruefe.py"]);
  const again = parseBundle(files({ "scripts/pruefe.py": "print('ok')" }).reverse());
  assert.ok(again.ok);
  assert.equal(again.value.hash, parsed.value.hash, "Reihenfolge egal");
  const changed = parseBundle(files({ "scripts/pruefe.py": "print('anders')" }));
  assert.ok(changed.ok);
  assert.notEqual(changed.value.hash, parsed.value.hash);
});

test("Bündel: ein einzelner Oberordner (wie ihn ZIP-Werkzeuge anlegen) fällt weg", () => {
  const wrapped = files().map((f) => ({ ...f, path: `rechnungspruefung/${f.path}` }));
  const parsed = parseBundle(wrapped);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.deepEqual(parsed.value.files.map((f) => f.path), ["SKILL.md", "references/pflichtangaben.md"]);
});

test("Bündel: unsichere Pfade, fehlende SKILL.md und kaputte Frontmatter werden abgewiesen", () => {
  for (const bad of ["../etc/passwd", "/etc/passwd", "a//b", "./../x", "C:/win.ini", "scripts/../../x"]) {
    assert.equal(normalizePath(bad), null, bad);
  }
  assert.equal(normalizePath("./scripts/a.py"), "scripts/a.py");
  assert.equal(normalizePath("scripts\\a.py"), "scripts/a.py");

  const traversal = parseBundle([...files(), { path: "../x", data: Buffer.from("x") }]);
  assert.equal(traversal.ok, false);

  const noSkill = parseBundle([{ path: "README.md", data: Buffer.from("x") }]);
  assert.ok(!noSkill.ok && noSkill.issues.some((i) => i.path === "SKILL.md" && i.code === "missing"));

  const noFront = parseBundle(files({}, "# Nur Text"));
  assert.ok(!noFront.ok && noFront.issues[0]?.message.includes("frontmatter"));

  const brokenYaml = parseBundle(files({}, "---\nname: [kaputt\n---\nText"));
  assert.ok(!brokenYaml.ok && brokenYaml.issues[0]?.message.includes("YAML"));

  // An old field from the file-based model: the error says where it belongs now
  const legacy = parseBundle(files({}, "---\nname: alt\ndescription: x\ntrigger:\n  kind: email\n---\nText"));
  assert.ok(!legacy.ok);
  const issue = legacy.issues.find((i) => i.path === "SKILL.md.trigger");
  assert.equal(issue?.code, "unknown_field");
  assert.match(issue?.message ?? "", /triggers belong to the agent/);
});

test("Bündel: höchstens 10 MB und 500 Dateien", () => {
  const big = parseBundle([...files(), { path: "assets/gross.bin", data: Buffer.alloc(BUNDLE_MAX_BYTES) }]);
  assert.ok(!big.ok && big.issues.some((i) => i.message.includes("10 MB")));
  const many = parseBundle([...files(), ...Array.from({ length: 500 }, (_v, i) => ({ path: `assets/f${i}.txt`, data: Buffer.from("x") }))]);
  assert.ok(!many.ok && many.issues.some((i) => i.message.includes("500")));
});

test("Bündel: ZIP wird entpackt, Ordnereinträge fallen weg", async () => {
  const zip = Buffer.from(zipSync({ "paket/": {}, "paket/SKILL.md": strToU8(SKILL_MD), "paket/scripts/a.py": strToU8("x = 1") }));
  const unpacked = await unzipBundle(zip);
  assert.deepEqual(unpacked.map((f) => f.path).sort(), ["paket/SKILL.md", "paket/scripts/a.py"]);
  const parsed = parseBundle(unpacked);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value.files.map((f) => f.path), ["SKILL.md", "scripts/a.py"]);
});

// The limits hold before unpacking, so a ZIP bomb gets no memory
test("Bündel: ZIP über den Grenzen wird vor dem Entpacken abgewiesen", async () => {
  // 11 MB of zeros pack into a few KB; the declared size gives it away
  const bomb = Buffer.from(zipSync({ "SKILL.md": strToU8(SKILL_MD), "assets/nullen.bin": new Uint8Array(BUNDLE_MAX_BYTES + 1024 * 1024) }));
  assert.ok(bomb.length < 100_000, `gepackt ${bomb.length} Bytes`);
  await assert.rejects(() => unzipBundle(bomb), (err: unknown) => err instanceof BundleLimitError && /10 MB/.test(err.message));
  const many: Record<string, Uint8Array> = { "SKILL.md": strToU8(SKILL_MD) };
  for (let i = 0; i < 500; i++) many[`assets/f${i}.txt`] = strToU8("x");
  await assert.rejects(() => unzipBundle(Buffer.from(zipSync(many))), (err: unknown) => err instanceof BundleLimitError && /500/.test(err.message));
});

// Stored entries are copied by their packed size, and
// many directory entries may point at the same data
test("Bündel: gespeicherte Einträge, die lügen oder sich überlappen, werden abgewiesen", async () => {
  const storedZip = (declared: number, entries: number): Buffer => {
    const DATA = 1024 * 1024;
    const name = Buffer.from("a.bin");
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(DATA, 18);
    local.writeUInt32LE(declared, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    const cds = Array.from({ length: entries }, (_v, i) => {
      const n = Buffer.from(`f${i}.bin`);
      const cd = Buffer.alloc(46 + n.length);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt32LE(DATA, 20); // packed size
      cd.writeUInt32LE(declared, 24); // declared size
      cd.writeUInt16LE(n.length, 28);
      cd.writeUInt32LE(0, 42); // all at the same local header
      n.copy(cd, 46);
      return cd;
    });
    const cd = Buffer.concat(cds);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries, 8);
    end.writeUInt16LE(entries, 10);
    end.writeUInt32LE(cd.length, 12);
    end.writeUInt32LE(local.length + DATA, 16);
    return Buffer.concat([local, Buffer.alloc(DATA, 0x41), cd, end]);
  };
  await assert.rejects(() => unzipBundle(storedZip(0, 100)), (err: unknown) => err instanceof BundleLimitError && /declares 0/.test(err.message));
  await assert.rejects(() => unzipBundle(storedZip(1024 * 1024, 100)), (err: unknown) => err instanceof BundleLimitError && /10 MB/.test(err.message));
});

// A deflated entry that declares 1 byte but carries
// megabytes must not keep the unpacking busy for minutes; zlib stops at once
test("Bündel: ein Eintrag, der mehr entpackt als er angibt, wird sofort abgewiesen", async () => {
  const packed = deflateSync(new Uint8Array(4 * 1024 * 1024)); // zeros: tiny packed, 4 MB unpacked
  const zip = Buffer.from(zipSync({ "SKILL.md": [strToU8(SKILL_MD), { level: 0 }], "a.bin": new Uint8Array(1) }));
  // Rebuild with a.bin's data swapped for the big stream, declared size left at 1
  const name = Buffer.from("a.bin");
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(1, 22);
  local.writeUInt16LE(name.length, 26);
  name.copy(local, 30);
  const cd = Buffer.alloc(46 + name.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(packed.length, 20);
  cd.writeUInt32LE(1, 24);
  cd.writeUInt16LE(name.length, 28);
  name.copy(cd, 46);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(local.length + packed.length, 16);
  const hostile = Buffer.concat([local, Buffer.from(packed), cd, end]);
  const started = Date.now();
  // Refused unread: packed far beyond what it declares (and zlib would stop at 1 byte anyway)
  await assert.rejects(() => unzipBundle(hostile), (err: unknown) => err instanceof BundleLimitError && /declares only 1/.test(err.message));
  assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
  // An honest archive still reads, CRC included
  assert.deepEqual((await unzipBundle(zip)).map((f) => f.path).sort(), ["SKILL.md", "a.bin"]);
});

// Many directory entries on the same packed data would make
// zlib read it again and again; overlapping entries are refused
test("Bündel: Einträge, die sich ihre Daten teilen, werden abgewiesen", async () => {
  const data = strToU8("geteilt");
  const packed = deflateSync(data);
  const crc = crc32(Buffer.from(data));
  const local = (name: Buffer) => {
    const h = Buffer.alloc(30 + name.length);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(8, 8);
    h.writeUInt32LE(crc, 14);
    h.writeUInt32LE(packed.length, 18);
    h.writeUInt32LE(data.length, 22);
    h.writeUInt16LE(name.length, 26);
    name.copy(h, 30);
    return h;
  };
  const head = local(Buffer.from("a.txt"));
  const cds = ["a.txt", "b.txt"].map((n) => {
    const name = Buffer.from(n);
    const cd = Buffer.alloc(46 + name.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(packed.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(0, 42); // both at the same local header
    name.copy(cd, 46);
    return cd;
  });
  const cd = Buffer.concat(cds);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(2, 8);
  end.writeUInt16LE(2, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(head.length + packed.length, 16);
  const zip = Buffer.concat([head, Buffer.from(packed), cd, end]);
  await assert.rejects(() => unzipBundle(zip), (err: unknown) => err instanceof BundleLimitError && /overlap/.test(err.message));
});

test("Bündel: ein Archiv entpackt zur Zeit, vier warten, weitere werden sofort abgewiesen", async () => {
  const zip = Buffer.from(zipSync({ "SKILL.md": strToU8(SKILL_MD), "scripts/a.py": strToU8("x = 1\n".repeat(2000)) }));
  const results = await Promise.all(Array.from({ length: 7 }, () => unzipBundle(zip).then(() => "ok", (err: unknown) => err)));
  assert.equal(results.filter((r) => r === "ok").length, 5);
  assert.equal(results.filter((r) => r instanceof BundleBusyError).length, 2);
  // The slots are free again afterwards
  assert.equal((await unzipBundle(zip)).length, 2);
});

test("Bündel: eine SKILL.md über 1 MB wird abgewiesen", () => {
  const res = parseBundle(files({}, SKILL_MD + "x".repeat(SKILL_MD_MAX_BYTES)));
  assert.equal(res.ok, false);
  assert.ok(!res.ok && res.issues.some((i) => i.path === "SKILL.md" && /1 MB/.test(i.message)), JSON.stringify(res));
});

test("Bündel: Oberordner fällt nur weg, wenn alles darin liegt", () => {
  // A file named like the folder would otherwise end up with an empty path
  const parsed = parseBundle([...files().map((f) => ({ ...f, path: `x/${f.path}` })), { path: "x", data: Buffer.from("x") }]);
  assert.equal(parsed.ok, false);
  if (parsed.ok) return;
  assert.ok(parsed.issues.some((i) => i.path === "SKILL.md" && i.code === "missing"));
  assert.ok(!parsed.issues.some((i) => i.path === ""), JSON.stringify(parsed.issues));
});

/** The entries of a ZIP's central directory by name: flags, method and stamp */
function central(zip: Buffer): Map<string, { flags: number; method: number; time: number; date: number }> {
  const end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end), 0x06054b50, "ohne Kommentar endet das Archiv mit seinem Verzeichnis-Ende");
  const entries = new Map<string, { flags: number; method: number; time: number; date: number }>();
  let at = zip.readUInt32LE(end + 16);
  for (let n = 0; n < zip.readUInt16LE(end + 10); n++) {
    const length = zip.readUInt16LE(at + 28);
    const name = zip.subarray(at + 46, at + 46 + length).toString("utf8");
    entries.set(name, { flags: zip.readUInt16LE(at + 8), method: zip.readUInt16LE(at + 10), time: zip.readUInt16LE(at + 12), date: zip.readUInt16LE(at + 14) });
    at += 46 + length + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return entries;
}

test("Bündel als ZIP (6.1): unter einem Ordner mit seinem Namen, gepackt oder gespeichert, gleiche Version gleiche Bytes, zurück derselbe Inhalt", async () => {
  const noise = randomBytes(4096);
  const parsed = parseBundle([
    ...files({ "scripts/prüfe.py": "print('ok')\n".repeat(200) }),
    { path: "assets/leer.txt", data: Buffer.alloc(0) },
    { path: "assets/rauschen.bin", data: noise },
  ]);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  const at = new Date("2026-12-09T08:10:43Z");
  const zip = await zipBundle(parsed.value.files, { folder: "rechnungspruefung", modified: at });

  // Another reader (fflate) sees the folder, the names in UTF-8 and the bytes
  const read = unzipSync(new Uint8Array(zip));
  assert.deepEqual(Object.keys(read).sort(), parsed.value.files.map((f) => `rechnungspruefung/${f.path}`).sort());
  for (const f of parsed.value.files) assert.ok(Buffer.from(read[`rechnungspruefung/${f.path}`]!).equals(f.data), f.path);

  // Ergando's own reader takes it back, the folder falls away: the same content, so an upload makes no new version
  const back = parseBundle(await unzipBundle(zip));
  assert.ok(back.ok, JSON.stringify(back));
  assert.equal(back.value.hash, parsed.value.hash);
  assert.ok((await zipBundle(parsed.value.files, { folder: "rechnungspruefung", modified: at })).equals(zip), "dieselbe Version, dieselben Bytes");

  // Text deflated, noise and the empty file stored; names flagged as UTF-8; the stamp is the version's time (UTC, two-second steps)
  const entries = central(zip);
  assert.equal(entries.get("rechnungspruefung/scripts/prüfe.py")?.method, 8);
  assert.equal(entries.get("rechnungspruefung/assets/rauschen.bin")?.method, 0);
  assert.equal(entries.get("rechnungspruefung/assets/leer.txt")?.method, 0);
  for (const e of entries.values()) {
    assert.equal(e.flags & 0x0800, 0x0800);
    assert.equal(e.date, ((2026 - 1980) << 9) | (12 << 5) | 9);
    assert.equal(e.time, (8 << 11) | (10 << 5) | 21);
  }
  // Without a folder the files lie at the top
  assert.deepEqual(Object.keys(unzipSync(new Uint8Array(await zipBundle(files())))).sort(), ["SKILL.md", "references/pflichtangaben.md"]);
});

test("Bündel: Packen und Entpacken haben je ihren Platz, Herunterladen in Schleife macht das Hochladen nicht busy", async () => {
  const many = files({ "scripts/a.py": "x = 1\n".repeat(2000) });
  const zip = Buffer.from(zipSync({ "SKILL.md": strToU8(SKILL_MD), "scripts/a.py": strToU8("x = 1\n".repeat(2000)) }));
  // Six downloads at once: one packs, four wait, the sixth is refused; an upload beside them is not
  const downloads = Array.from({ length: 6 }, () => zipBundle(many).then(() => "ok", (err: unknown) => err));
  const upload = unzipBundle(zip).then((f) => f.length, (err: unknown) => err);
  const results = await Promise.all(downloads);
  assert.equal(results.filter((r) => r === "ok").length, 5);
  assert.equal(results.filter((r) => r instanceof BundleBusyError).length, 1);
  assert.match(String((results.find((r) => r instanceof BundleBusyError) as Error).message), /being packed/);
  assert.equal(await upload, 2, "das Hochladen hat seinen eigenen Platz");
  // And the other way round: unpacking at its limit leaves packing free
  const uploads = Array.from({ length: 6 }, () => unzipBundle(zip).then(() => "ok", (err: unknown) => err));
  const download = zipBundle(many).then((z) => z.length > 0, (err: unknown) => err);
  assert.equal((await Promise.all(uploads)).filter((r) => r instanceof BundleBusyError).length, 1);
  assert.equal(await download, true);
  assert.ok((await zipBundle(many)).length > 0, "danach ist der Platz wieder frei");
});

test("Bündel: ein Pfad zählt ohne den Oberordner, ein heruntergeladenes ZIP mit langem Pfad kommt wieder an", async () => {
  // 239 characters inside the bundle: the ZIP puts the bundle's folder before it
  const long = `references/${"a".repeat(225)}.md`;
  assert.equal(long.length, 239);
  const parsed = parseBundle(files({ [long]: "x" }));
  assert.ok(parsed.ok, JSON.stringify(parsed));
  const zip = await zipBundle(parsed.value.files, { folder: "rechnungspruefung" });
  const unpacked = await unzipBundle(zip);
  assert.ok(unpacked.some((f) => f.path === `rechnungspruefung/${long}` && f.path.length > BUNDLE_PATH_MAX), "im ZIP länger als 240");
  const back = parseBundle(unpacked);
  assert.ok(back.ok, JSON.stringify(back));
  assert.equal(back.value.hash, parsed.value.hash, "derselbe Inhalt");

  // A path over 240 inside the bundle is refused with its length, also below a wrapping folder
  const tooLong = `references/${"b".repeat(231)}.md`;
  assert.equal(tooLong.length, 245);
  for (const input of [files({ [tooLong]: "x" }), files({ [tooLong]: "x" }).map((f) => ({ ...f, path: `paket/${f.path}` }))]) {
    const res = parseBundle(input);
    assert.equal(res.ok, false);
    if (res.ok) continue;
    assert.deepEqual(
      res.issues.map((i) => [i.path, i.key, i.message]),
      [[tooLong, "issue.bundle_path_long", "245 characters, longer than the 240 characters a path inside the bundle may have"]],
    );
  }
  // Unsafe stays unsafe, however short
  assert.equal(normalizePath("../x"), null);
});

test("Bündel (6.1): zwei Versionen Datei für Datei verglichen", () => {
  const before = files({ "scripts/a.py": "1", "assets/alt.png": "x" });
  const after = files({ "scripts/a.py": "22", "scripts/neu.py": "neu" });
  assert.deepEqual(bundleChanges(before, after), {
    added: [{ path: "scripts/neu.py", size: 3 }],
    removed: [{ path: "assets/alt.png", size: 1 }],
    changed: [{ path: "scripts/a.py", size: 2, before: 1 }],
    unchanged: 2,
  });
  assert.deepEqual(bundleChanges(after, after), { added: [], removed: [], changed: [], unchanged: 4 });
});

const SOURCE = { name: "postfach", kind: "fake" };
function agent(tools: string[], skills = ["rechnungspruefung"]) {
  return {
    name: "buchhaltung",
    description: "Belege",
    tools,
    skills,
    triggers: [{ id: "rechnungen", source: "postfach", task: "Rechnungen bearbeiten." }],
  };
}

test("Registry: Bündel-Versionen, Bindung an Agenten über allowed-tools, Löschschutz", async () => {
  const t = await makeTestRegistry();
  try {
    const { registry } = t;
    const first = await registry.saveSkill(files());
    assert.ok(first.ok && first.created && first.record.version === 1, JSON.stringify(first));
    const same = await registry.saveSkill(files());
    assert.ok(same.ok && !same.changed && same.record.version === 1, "gleicher Inhalt, keine neue Version");
    const second = await registry.saveSkill(files({ "scripts/neu.py": "pass" }));
    assert.ok(second.ok && second.changed && second.record.version === 2);
    const versions = await registry.skillVersions("rechnungspruefung");
    assert.deepEqual(versions.map((v) => v.version), [2, 1]);
    assert.equal(JSON.stringify(versions).includes('"data"'), false, "ohne Dateiinhalte");
    assert.equal((await registry.skillFile("rechnungspruefung", 2, "scripts/neu.py"))?.data?.toString(), "pass");
    assert.equal(await registry.skillFile("rechnungspruefung", 1, "scripts/neu.py"), null);
    // Above the limit only the size comes back, the bytes stay in the database
    assert.deepEqual(await registry.skillFile("rechnungspruefung", 2, "scripts/neu.py", 3), { size: 4 });
    const renamed = await registry.saveSkill(files(), { name: "anders" });
    assert.equal(renamed.ok, false, "der Name steht im Frontmatter");

    // An agent may only use a bundle whose allowed-tools it has
    assert.ok((await registry.saveSource(SOURCE)).ok);
    const narrow = await registry.saveAgent(agent(["storage.save_attachments"]));
    assert.ok(!narrow.ok && "issues" in narrow && narrow.issues.some((i) => i.code === "widens"), JSON.stringify(narrow));
    const unknown = await registry.saveAgent(agent(["notify.log"], ["gibt-es-nicht"]));
    assert.ok(!unknown.ok && "issues" in unknown && unknown.issues.some((i) => i.code === "unknown_reference"));
    const fits = await registry.saveAgent(agent(["storage.save_attachments", "notify.escalate", "notify.log"]));
    assert.ok(fits.ok, JSON.stringify(fits));

    // A new bundle version may not allow more than its agents have
    const wider = await registry.saveSkill(files({}, SKILL_MD.replace("notify.escalate", "notify.escalate mail.forward")));
    assert.ok(!wider.ok && "issues" in wider && wider.issues.some((i) => i.path.startsWith("agents.buchhaltung")), JSON.stringify(wider));

    // The same check without saving: the issues saving gave, the narrowing per agent, nothing stored
    const checked = await registry.checkSkill(files({}, SKILL_MD.replace("notify.escalate", "notify.escalate mail.forward")));
    assert.equal(checked.ok, false);
    assert.deepEqual(checked.issues, !wider.ok && "issues" in wider ? wider.issues : null, "dieselben Befunde wie beim Speichern");
    assert.deepEqual(checked.narrowing, [{ agent: "buchhaltung", missing: ["mail.forward"], group: "default" }]);
    assert.equal(checked.changed, true);
    assert.equal((await registry.getSkill("rechnungspruefung"))?.version, 2, "nichts gespeichert");
    const unchanged = await registry.checkSkill(files({ "scripts/neu.py": "pass" }));
    assert.ok(unchanged.ok && unchanged.changed === false, "gleicher Inhalt wie v2: keine neue Version");
    assert.deepEqual(unchanged.narrowing, [{ agent: "buchhaltung", missing: [], group: "default" }]);
    const elsewhere = await registry.checkSkill(files(), { name: "anders" });
    assert.ok(!elsewhere.ok && elsewhere.bundle && elsewhere.narrowing === undefined && elsewhere.changed === undefined, "falscher Name: Bündel gelesen, Verengung nicht geprüft");
    assert.deepEqual(elsewhere.issues.map((i) => i.path), ["SKILL.md.name"]);
    const broken = await registry.checkSkill([{ path: "../x", data: Buffer.from("x") }]);
    assert.ok(!broken.ok && broken.bundle === undefined);
    // What the detail of the bundle shows: the stored manifest against each agent using it
    const current = await registry.getSkill("rechnungspruefung");
    assert.deepEqual(await registry.skillNarrowing("rechnungspruefung", current!.manifest), [{ agent: "buchhaltung", missing: [], group: "default" }]);
    assert.deepEqual(await registry.skillNarrowing("rechnungspruefung", { ...current!.manifest, "allowed-tools": ["sandbox.exec", "notify.log"] }), [
      { agent: "buchhaltung", missing: ["sandbox.exec"], group: "default" },
    ]);
    assert.deepEqual(await registry.skillNarrowing("niemand-nutzt-es", current!.manifest), []);

    // In use: no delete; after the agent goes to the trash the bundle can go, with its versions
    assert.deepEqual(await registry.deleteSkill("rechnungspruefung"), { ok: false, usedBy: ["buchhaltung"] });
    assert.ok(await registry.archiveAgent("buchhaltung"));
    assert.deepEqual(await registry.deleteSkill("rechnungspruefung"), { ok: true, deleted: true });
    assert.deepEqual(await registry.skillVersions("rechnungspruefung"), []);
  } finally {
    await t.cleanup();
  }
});

test("Prompt: SKILL.md der Bündel steht nach dem Auftrag; fehlt ein Bündel, läuft der Agent nicht", async () => {
  const spec = agent(["storage.save_attachments", "notify.escalate"]);
  const job = { ...jobFromAgent(spec, "rechnungen", 3), skills: [{ name: "rechnungspruefung", version: 2, body: "# Rechnungsprüfung\n\nPrüfe Pflichtangaben." }] };
  const prompt = systemPrompt(job);
  const task = prompt.indexOf("# AUFTRAG: rechnungen");
  const skill = prompt.indexOf("# SKILL: rechnungspruefung (Version 2)");
  assert.ok(task > 0 && skill > task, "Rahmen → Rolle → Auftrag → Skill");
  assert.match(prompt, /Prüfe Pflichtangaben\.$/);

  const t = await makeTestRegistry();
  try {
    const record = { name: "buchhaltung", version: 1, spec: jobFromAgentSpec(spec), created_at: "", updated_at: "" };
    const without = await planJobs([record], t.store, undefined, new Map());
    assert.equal(without.byAgent.size, 0);
    assert.match(without.notes.join("\n"), /Skill-Bündel fehlt: rechnungspruefung/);
    const withSkill = await planJobs([record], t.store, undefined, new Map([["rechnungspruefung", { name: "rechnungspruefung", version: 2, body: "x" }]]));
    assert.equal(withSkill.byAgent.get("buchhaltung")?.[0]?.skills?.[0]?.version, 2);
  } finally {
    await t.cleanup();
  }
});

/** The agent document as the registry stores it: parsed, with its defaults. */
function jobFromAgentSpec(spec: ReturnType<typeof agent>) {
  const parsed = parseAgent(spec);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.value;
}
