// Writes THIRD-PARTY-NOTICES.md, the software of others that Ergando ships:
//
// - the Node.js packages the container images carry: every package of
//   package-lock.json that is not only for development, as `npm ci` and
//   `npm prune --omit=dev` leave them, with the license the lock names;
// - which of them the web UI and the remote CLI bundle: esbuild resolves the
//   same entry points as `npm run ui:build` and `npm run cli:build` (plus what
//   ui:build copies out of node_modules), and the license texts of those
//   packages follow in full, because a bundle carries no license files, while
//   the packages in the images carry their own;
// - the system packages of the images (docker/Dockerfile, per target) and of
//   the sandbox image (docker/sandbox/Dockerfile), read from their
//   `apt-get install` lines and described by SYSTEM_PACKAGES, which must know
//   every one of them.
//
// `--check` only compares and fails when the file is stale; the test
// src/scripts/third-party-notices.test.ts runs the same comparison.
//
//   npm run notices
//   node dist/scripts/third-party-notices.js --check

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

export const NOTICES_FILE = "THIRD-PARTY-NOTICES.md";

type Bundle = "UI" | "CLI";

interface LockEntry {
  version?: string;
  license?: string;
  dev?: boolean;
  link?: boolean;
}

export interface NodePackage {
  name: string;
  version: string;
  license: string;
  /** Lock paths of its copies (a package can sit nested more than once) */
  paths: string[];
  bundled: Set<Bundle>;
}

/**
 * Packages whose lock entry names no license, because their package.json has
 * only the old `licenses` list. Checked against that list where installed.
 */
const LICENSE_OVERRIDES: Record<string, string> = { buildcheck: "MIT", "cpu-features": "MIT", ssh2: "MIT" };

interface SystemPackage {
  what: string;
  /** The main license; the package's copyright file names every part */
  license: string;
  source: string;
}

/** Every package the Dockerfiles install with apt-get; {node} and {mongo} are the versions they pin */
const SYSTEM_PACKAGES: Record<string, SystemPackage> = {
  "ca-certificates": { what: "CA certificates", license: "MPL-2.0 (certificates), GPL-2.0-or-later (scripts)", source: "https://launchpad.net/ubuntu/+source/ca-certificates" },
  curl: { what: "curl and libcurl", license: "curl", source: "https://curl.se" },
  gnupg: { what: "GnuPG", license: "GPL-3.0-or-later", source: "https://gnupg.org" },
  nodejs: {
    what: "Node.js {node} from NodeSource, with the libraries it bundles (V8, OpenSSL, libuv, ICU, npm and others)",
    license: "MIT; its bundled parts under their own licenses, listed in its [LICENSE](https://github.com/nodejs/node/blob/main/LICENSE)",
    source: "https://github.com/nodejs/node",
  },
  "mongodb-org-server": {
    what: "MongoDB Community Server {mongo}",
    license: "[SSPL-1.0](https://www.mongodb.com/legal/licensing/server-side-public-license)",
    source: "https://github.com/mongodb/mongo/tree/r{mongo}",
  },
  "docker.io": { what: "Docker Engine as packaged by Ubuntu, with containerd and runc", license: "Apache-2.0", source: "https://launchpad.net/ubuntu/+source/docker.io" },
  iptables: { what: "iptables", license: "GPL-2.0", source: "https://www.netfilter.org/projects/iptables/" },
  git: { what: "Git", license: "GPL-2.0, parts LGPL-2.1", source: "https://git-scm.com" },
  jq: { what: "jq", license: "MIT", source: "https://github.com/jqlang/jq" },
  zip: { what: "Zip", license: "Info-ZIP", source: "https://infozip.sourceforge.net" },
  unzip: { what: "UnZip", license: "Info-ZIP", source: "https://infozip.sourceforge.net" },
  file: { what: "file and libmagic", license: "BSD-2-Clause", source: "https://www.darwinsys.com/file/" },
  less: { what: "less", license: "GPL-3.0-or-later or BSD-2-Clause", source: "https://www.greenwoodsoftware.com/less/" },
  procps: { what: "procps (ps, top, free, kill and others)", license: "GPL-2.0-or-later, libraries LGPL-2.1-or-later", source: "https://gitlab.com/procps-ng/procps" },
  python3: { what: "Python 3", license: "PSF-2.0", source: "https://www.python.org" },
  "python3-pip": { what: "pip", license: "MIT", source: "https://pip.pypa.io" },
  "python3-venv": { what: "venv for Python 3", license: "PSF-2.0", source: "https://www.python.org" },
  "python3-openpyxl": { what: "openpyxl", license: "MIT", source: "https://foss.heptapod.net/openpyxl/openpyxl" },
  "python3-lxml": { what: "lxml, with libxml2 and libxslt", license: "BSD-3-Clause; libxml2 and libxslt MIT", source: "https://lxml.de" },
};

/** The images of docker/Dockerfile by target, in the order the file describes them */
const IMAGE_TARGETS: { target: string; label: string }[] = [
  { target: "runtime", label: "core" },
  { target: "runner", label: "runner" },
  { target: "all", label: "all-in-one" },
];

const collator = new Intl.Collator("en", { numeric: true });

function packageName(lockPath: string): string {
  return lockPath.slice(lockPath.lastIndexOf("node_modules/") + "node_modules/".length);
}

/** The lock path of the package a file belongs to, e.g. node_modules/a/node_modules/@s/b */
export function lockPathOf(file: string): string | undefined {
  const norm = file.replaceAll("\\", "/");
  const start = norm.indexOf("node_modules/");
  if (start < 0) return undefined;
  const parts = norm.slice(start).split("/");
  const key: string[] = [];
  let i = 0;
  while (parts[i] === "node_modules" && i + 1 < parts.length) {
    const take = parts[i + 1]!.startsWith("@") ? 2 : 1;
    key.push("node_modules", ...parts.slice(i + 1, i + 1 + take));
    i += 1 + take;
  }
  return key.join("/");
}

function licenseOfPackageJson(dir: string): string | undefined {
  const file = join(dir, "package.json");
  if (!existsSync(file)) return undefined;
  const pkg = JSON.parse(readFileSync(file, "utf8")) as { license?: unknown; licenses?: unknown };
  if (typeof pkg.license === "string") return pkg.license;
  const typeOf = (l: unknown): string | undefined =>
    typeof l === "string" ? l : l && typeof l === "object" && typeof (l as { type?: unknown }).type === "string" ? (l as { type: string }).type : undefined;
  if (pkg.license !== undefined) return typeOf(pkg.license);
  if (Array.isArray(pkg.licenses)) {
    const types = pkg.licenses.map(typeOf).filter((t): t is string => t !== undefined);
    if (types.length > 0) return types.join(" OR ");
  }
  return undefined;
}

/** The packages the images carry, from package-lock.json */
export function runtimePackages(root: string): NodePackage[] {
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")) as { packages: Record<string, LockEntry> };
  const byId = new Map<string, NodePackage>();
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path === "" || entry.dev === true || entry.link === true || !path.includes("node_modules/")) continue;
    const name = packageName(path);
    const version = entry.version;
    if (version === undefined) throw new Error(`${path}: no version in package-lock.json`);
    const installed = licenseOfPackageJson(join(root, path));
    const license = entry.license ?? LICENSE_OVERRIDES[name] ?? installed;
    if (license === undefined) throw new Error(`${name}@${version} names no license in package-lock.json or its package.json: add it to LICENSE_OVERRIDES`);
    if (entry.license === undefined && installed !== undefined && installed !== license) {
      throw new Error(`${name}@${version}: LICENSE_OVERRIDES says ${license}, its package.json ${installed}`);
    }
    const id = `${name}@${version}`;
    const known = byId.get(id);
    if (known) known.paths.push(path);
    else byId.set(id, { name, version, license, paths: [path], bundled: new Set() });
  }
  return [...byId.values()].sort((a, b) => collator.compare(a.name, b.name) || collator.compare(a.version, b.version));
}

/** The lock paths of the packages esbuild puts into a bundle */
async function bundledPaths(root: string, entry: string, platform: "node" | "browser"): Promise<Set<string>> {
  const result = await build({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    write: false,
    metafile: true,
    platform,
    format: "esm",
    loader: { ".css": "css" },
    outdir: join(tmpdir(), "ergando-notices"),
    logLevel: "silent",
    ...(platform === "node" ? { target: "node22" } : {}),
  });
  const paths = new Set<string>();
  for (const input of Object.keys(result.metafile.inputs)) {
    const path = lockPathOf(input);
    if (path !== undefined) paths.add(path);
  }
  return paths;
}

/** What `npm run ui:build` copies out of node_modules (the GlassKit stylesheet) */
function copiedByUiBuild(root: string): Set<string> {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> };
  const paths = new Set<string>();
  for (const m of (pkg.scripts?.["ui:build"] ?? "").matchAll(/\bnode_modules\/((?:@[\w.-]+\/)?[\w.-]+)\//g)) paths.add(`node_modules/${m[1]}`);
  return paths;
}

/** Marks the packages of the web UI and the remote CLI; a bundled package must ship with the images */
export async function markBundled(root: string, packages: NodePackage[]): Promise<void> {
  const ui = await bundledPaths(root, "ui/src/app.ts", "browser");
  for (const path of copiedByUiBuild(root)) ui.add(path);
  const cli = await bundledPaths(root, "src/remote-cli.ts", "node");
  const byPath = new Map<string, NodePackage>();
  for (const pkg of packages) for (const path of pkg.paths) byPath.set(path, pkg);
  for (const [bundle, paths] of [["UI", ui], ["CLI", cli]] as const) {
    for (const path of paths) {
      const pkg = byPath.get(path);
      if (!pkg) throw new Error(`${path} is bundled into the ${bundle} but is no runtime package in package-lock.json: make it a dependency`);
      pkg.bundled.add(bundle);
    }
  }
}

function licenseFiles(dir: string): { file: string; text: string }[] {
  return readdirSync(dir)
    .filter((f) => /^(licen[cs]e|copying|notice)([.-].*)?$/i.test(f) && statSync(join(dir, f)).isFile())
    .sort((a, b) => collator.compare(a, b))
    .map((file) => ({
      file,
      text: readFileSync(join(dir, file), "utf8")
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((line) => line.trimEnd())
        .join("\n")
        .trim(),
    }));
}

interface DockerStage {
  from: string;
  installs: string[];
  purges: string[];
}

/** The stages of a Dockerfile with the apt packages each installs and purges */
export function dockerStages(text: string): Map<string, DockerStage> {
  const joined = text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n")
    .replace(/\\\n/g, " ");
  const stages = new Map<string, DockerStage>();
  let current: DockerStage | undefined;
  for (const raw of joined.split("\n")) {
    const line = raw.trim();
    const from = /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (from) {
      current = { from: from[1]!, installs: [], purges: [] };
      // An unnamed stage can only be the last one or be named by its index
      stages.set(from[2] ?? `${stages.size}`, current);
      continue;
    }
    if (!current || !/^RUN\s/i.test(line)) continue;
    for (const segment of line.split(/&&|;|\|/)) {
      const words = segment.trim().split(/\s+/);
      const at = words.indexOf("apt-get");
      const verb = at >= 0 ? words[at + 1] : undefined;
      if (verb !== "install" && verb !== "purge") continue;
      const names = words
        .slice(at + 2)
        .filter((w) => !w.startsWith("-"))
        .map((w) => w.replace(/^["']|["']$/g, "").replace(/=.*$/, ""));
      (verb === "install" ? current.installs : current.purges).push(...names);
    }
  }
  return stages;
}

/** The apt packages a target ends with, and the image it starts from */
export function stagePackages(stages: Map<string, DockerStage>, target: string): { base: string; packages: string[] } {
  const chain: DockerStage[] = [];
  let stage = stages.get(target);
  if (!stage) throw new Error(`no stage ${target}`);
  let base = stage.from;
  while (stage) {
    chain.unshift(stage);
    base = stage.from;
    stage = stages.get(stage.from);
  }
  const packages = new Set<string>();
  for (const s of chain) {
    for (const p of s.installs) packages.add(p);
    for (const p of s.purges) packages.delete(p);
  }
  return { base, packages: [...packages].sort((a, b) => collator.compare(a, b)) };
}

function systemPackage(name: string, versions: { node: string; mongo: string }): SystemPackage {
  const known = SYSTEM_PACKAGES[name];
  if (!known) throw new Error(`the Dockerfiles install ${name}: describe it in SYSTEM_PACKAGES (src/scripts/third-party-notices.ts)`);
  const fill = (s: string): string => s.replaceAll("{node}", versions.node).replaceAll("{mongo}", versions.mongo);
  return { what: fill(known.what), license: fill(known.license), source: fill(known.source) };
}

function fence(text: string): string {
  let marks = "```";
  while (text.includes(marks)) marks += "`";
  return `${marks}text\n${text}\n${marks}`;
}

function cell(s: string): string {
  return s.replaceAll("|", "\\|");
}

/** The whole file */
export async function renderNotices(root: string): Promise<string> {
  const packages = runtimePackages(root);
  await markBundled(root, packages);

  const dockerfile = readFileSync(join(root, "docker/Dockerfile"), "utf8");
  const sandboxfile = readFileSync(join(root, "docker/sandbox/Dockerfile"), "utf8");
  const mongo = /^ARG MONGO_VERSION=(\S+)/m.exec(dockerfile)?.[1];
  const node = /setup_(\d+)\.x/.exec(dockerfile)?.[1];
  const sandboxNode = /setup_(\d+)\.x/.exec(sandboxfile)?.[1];
  if (!mongo || !node || !sandboxNode) throw new Error("docker/Dockerfile: MONGO_VERSION or the NodeSource version not found");

  const out: string[] = [];
  out.push("# Third-party notices", "");
  out.push(
    "Ergando is licensed under the Functional Source License, Version 1.1, with the Apache License 2.0 as its future license ([LICENSE.md](LICENSE.md)). It is built on software of others, which keeps its own licenses. This file names that software: the Node.js packages in the container images, those of them bundled into the web UI and the remote CLI with their license texts, the system software of the container images and that of the sandbox image.",
    "",
    "It is generated by `npm run notices` (`src/scripts/third-party-notices.ts`) from `package-lock.json`, `node_modules` and the Dockerfiles; a test fails when it is stale. Do not edit it by hand.",
    "",
  );

  // Node.js packages
  const byLicense = new Map<string, number>();
  for (const p of packages) byLicense.set(p.license, (byLicense.get(p.license) ?? 0) + 1);
  out.push("## Node.js packages", "");
  out.push(
    `The container images carry these ${packages.length} packages in \`/app/node_modules\`: the dependencies of \`package.json\` and theirs, without those for development. Each package keeps the license file its authors ship in its folder there.`,
    "",
    "| License | Packages |",
    "|---|---:|",
  );
  for (const [license, n] of [...byLicense].sort((a, b) => b[1] - a[1] || collator.compare(a[0], b[0]))) out.push(`| ${cell(license)} | ${n} |`);
  out.push(
    "",
    "The web UI (`ui/dist/app.js` and `ui/glasskit.min.css`) bundles the packages marked UI, the remote CLI (`dist/ergando-cli.mjs`, also the npm package `@jungherz-de/ergando`) those marked CLI. A bundle carries no license files, so their texts follow under [License texts of the bundled packages](#license-texts-of-the-bundled-packages).",
    "",
    "| Package | Version | License | Bundled |",
    "|---|---|---|---|",
  );
  for (const p of packages) {
    const url = `https://www.npmjs.com/package/${p.name}/v/${p.version}`;
    out.push(`| [${p.name}](${url}) | ${p.version} | ${cell(p.license)} | ${[...p.bundled].sort().join(", ")} |`);
  }
  out.push("");

  // Container images
  const stages = dockerStages(dockerfile);
  const images = IMAGE_TARGETS.map(({ target, label }) => ({ label, ...stagePackages(stages, target) }));
  const bases = [...new Set(images.map((i) => i.base))];
  const systemNames = [...new Set(images.flatMap((i) => i.packages))].sort((a, b) => collator.compare(a, b));
  out.push("## System software of the container images", "");
  out.push(
    `The images are built from \`docker/Dockerfile\` on \`${bases.join("`, `")}\`: the core (target \`runtime\`), the runner (target \`runner\`) and the all-in-one image (target \`all\`). Ubuntu's packages keep their licenses; the copyright file of each package in an image (\`/usr/share/doc/<package>/copyright\`) is authoritative and names every part, and the sources of Ubuntu's packages are at \`https://launchpad.net/ubuntu/+source/<package>\`. Besides the packages of the base image, the images install:`,
    "",
    "| Package | What | License | Images | Source |",
    "|---|---|---|---|---|",
  );
  for (const name of systemNames) {
    const sp = systemPackage(name, { node, mongo });
    const where = images.filter((i) => i.packages.includes(name)).map((i) => i.label);
    out.push(`| \`${name}\` | ${cell(sp.what)} | ${cell(sp.license)} | ${where.join(", ")} | ${sp.source} |`);
  }
  out.push(
    "",
    `MongoDB Community Server ${mongo} is licensed under the Server Side Public License, Version 1 (SSPL-1.0). The core and the all-in-one image run it unmodified as Ergando's own database inside the container, listening on 127.0.0.1 only. Its source for this version is at https://github.com/mongodb/mongo/tree/r${mongo}, its license at https://www.mongodb.com/legal/licensing/server-side-public-license.`,
    "",
  );

  // Sandbox image
  const sandboxStages = dockerStages(sandboxfile);
  const sandbox = stagePackages(sandboxStages, [...sandboxStages.keys()].at(-1)!);
  out.push("## The sandbox image", "");
  out.push(
    `Ergando builds this image itself from \`docker/sandbox/\` on the machine whose Docker runs the sandboxes (the runner, the all-in-one container or a developer's machine); it is not published as an image. On \`${sandbox.base}\` it installs:`,
    "",
    "| Package | What | License | Source |",
    "|---|---|---|---|",
  );
  for (const name of sandbox.packages) {
    const sp = systemPackage(name, { node: sandboxNode, mongo });
    out.push(`| \`${name}\` | ${cell(sp.what)} | ${cell(sp.license)} | ${sp.source} |`);
  }
  out.push("");

  // License texts
  out.push("## License texts of the bundled packages", "");
  for (const p of packages.filter((x) => x.bundled.size > 0)) {
    out.push(`### ${p.name} ${p.version}`, "");
    out.push(`${cell(p.license)}, bundled into the ${[...p.bundled].sort().join(" and the ")}.`, "");
    const files = licenseFiles(join(root, p.paths[0]!));
    if (files.length === 0) throw new Error(`${p.name}@${p.version} is bundled but ships no license file`);
    for (const { file, text } of files) out.push(`\`${file}\`:`, "", fence(text), "");
  }
  return `${out.join("\n").trimEnd()}\n`;
}

async function main(): Promise<void> {
  const root = process.cwd();
  const next = await renderNotices(root);
  const path = join(root, NOTICES_FILE);
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (process.argv.includes("--check")) {
    if (next !== current) {
      console.error(`${NOTICES_FILE} is stale: run npm run notices`);
      process.exitCode = 1;
    }
    return;
  }
  if (next !== current) writeFileSync(path, next);
  console.log(`${NOTICES_FILE}: ${next.length} characters`);
}

if (process.argv[1]?.endsWith("third-party-notices.js")) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
