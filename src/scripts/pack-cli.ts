// Assembles the npm package of the remote CLI, @jungherz-de/ergando, from the
// build into a folder: packages/cli/package.json with the version of Ergando's
// own package.json and without `private` (which keeps the template itself from
// being published), the CLI bundle as bin/ergando.mjs, the package's README,
// LICENSE.md, THIRD-PARTY-NOTICES.md and SKILL.md. The bundle carries all its
// dependencies inline, so the package has none; it names no path of the
// machine that built it (npm run cli:build keeps the paths below the checkout
// and drops the comments). In the Markdown files a link to a file the package
// holds stays relative, a link to the docs becomes its page on ergando.dev and
// one to another file of the repository its address on GitHub, so that none
// leads nowhere. The release workflow packs the folder and publishes the
// packed package with provenance; `npm pack <folder>` shows what would go out.
//
//   npm run cli:pack                         into dist/npm/cli
//   node dist/scripts/pack-cli.js <folder>

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, posix, resolve } from "node:path";
import { absoluteLink, collectDocs, rewriteMarkdownLinks, type DocPage } from "../site/docs.js";

export const CLI_TEMPLATE = "packages/cli/package.json";
export const CLI_BUNDLE = "dist/ergando-cli.mjs";
export const CLI_STAGE = "dist/npm/cli";

/** What the package holds besides package.json: its path there and where it comes from */
export const CLI_PACKAGE_FILES: readonly { to: string; from: string }[] = [
  { to: "bin/ergando.mjs", from: CLI_BUNDLE },
  { to: "README.md", from: "packages/cli/README.md" },
  { to: "LICENSE.md", from: "LICENSE.md" },
  { to: "THIRD-PARTY-NOTICES.md", from: "THIRD-PARTY-NOTICES.md" },
  { to: "SKILL.md", from: "SKILL.md" },
];

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

/** The package.json that goes out: the template with Ergando's version, publishable */
export function cliPackageJson(root: string): Record<string, unknown> {
  const { name, version: _templateVersion, private: _private, ...rest } = readJson(join(root, CLI_TEMPLATE));
  const { version } = readJson(join(root, "package.json"));
  if (typeof version !== "string") throw new Error("package.json has no version");
  return { name, version, ...rest };
}

/** The bare packages a bundle imports that are not part of Node.js (a published bundle must import none) */
export function foreignImports(bundle: string): string[] {
  const builtins = new Set(builtinModules);
  const found = new Set<string>();
  // Statements at the start of a line, as esbuild writes them; a comment that quotes an import starts with `*` or `//`
  for (const re of [/^\s*(?:import|export)\s[^;]*?\bfrom\s*["']([^"']+)["']/gm, /^\s*import\s*["']([^"']+)["']/gm, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, /\b__require\s*\(\s*["']([^"']+)["']\s*\)/g]) {
    for (const m of bundle.matchAll(re)) {
      const spec = m[1]!;
      if (spec.startsWith("node:") || spec.startsWith(".") || builtins.has(spec) || builtins.has(spec.split("/")[0]!)) continue;
      found.add(spec);
    }
  }
  return [...found].sort();
}

/**
 * Paths of the machine that built a bundle: a path that climbs out of the checkout (esbuild writes the paths of the
 * modules relative to it, so node_modules linked from elsewhere shows as ../../Users/…/node_modules), a home folder,
 * the checkout's own place
 */
export function machinePaths(bundle: string, root: string): string[] {
  const found = new Set<string>();
  const patterns = [
    /(?:\.\.[\\/])+[^\s"'`)]*?node_modules[\\/][^\s"'`)]*/g,
    /(?:\.\.[\\/])+(?:Users|home)[\\/][^\s"'`)]*/g,
    /(?<![\w.-])\/(?:Users|home)\/(?!agent\b)[\w.-]+\/[^\s"'`)]*/g,
    /\b[A-Za-z]:\\{1,2}Users\\{1,2}[^\s"'`)]*/g,
  ];
  for (const re of patterns) for (const m of bundle.matchAll(re)) found.add(m[0]);
  // The checkout's place, when it is more than a folder at the top (/app is a word as much as a place)
  const checkout = resolve(root).replace(/[\\/]+$/, "");
  if (checkout.split(/[\\/]/).filter(Boolean).length >= 2) {
    for (const place of new Set([checkout, checkout.replace(/\\/g, "/"), checkout.replace(/\\/g, "\\\\")])) {
      let at = bundle.indexOf(place);
      while (at >= 0) {
        found.add(bundle.slice(at, at + place.length + 40).split(/[\s"'`)]/)[0]!);
        at = bundle.indexOf(place, at + place.length);
      }
    }
  }
  return [...found].sort();
}

/**
 * A Markdown file of the package with links that lead somewhere: to a file the package holds by its path there, to a
 * docs page by its address on ergando.dev, to another file of the repository by its address on GitHub
 */
export function packageMarkdown(root: string, docs: readonly DocPage[], file: { to: string; from: string }, text: string): string {
  return rewriteMarkdownLinks(text, (href) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(href)) return href;
    const hashAt = href.indexOf("#");
    const anchor = hashAt >= 0 ? href.slice(hashAt) : "";
    const target = posix.normalize(posix.join(posix.dirname(file.from), hashAt >= 0 ? href.slice(0, hashAt) : href));
    const inPackage = CLI_PACKAGE_FILES.find((f) => f.from === target);
    if (inPackage) return `${posix.relative(posix.dirname(file.to), inPackage.to)}${anchor}`;
    const address = absoluteLink(root, docs, file.from, href);
    if (address === null) throw new Error(`${file.from} links to ${href}, which leads nowhere`);
    return address;
  });
}

/** Writes the package into `out`, which it empties first */
export function stageCliPackage(root: string, out: string): Record<string, unknown> {
  const bundlePath = join(root, CLI_BUNDLE);
  if (!existsSync(bundlePath)) throw new Error(`${CLI_BUNDLE} is missing: npm run build`);
  const bundle = readFileSync(bundlePath, "utf8");
  if (!bundle.startsWith("#!/usr/bin/env node\n")) throw new Error(`${CLI_BUNDLE} does not start with #!/usr/bin/env node`);
  const foreign = foreignImports(bundle);
  if (foreign.length > 0) throw new Error(`${CLI_BUNDLE} imports packages it does not bundle: ${foreign.join(", ")}`);
  const paths = machinePaths(bundle, root);
  if (paths.length > 0) throw new Error(`${CLI_BUNDLE} names paths of the machine that built it (${paths.slice(0, 3).join(", ")}): build it with npm run cli:build`);
  const pkg = cliPackageJson(root);
  const docs = collectDocs({ root, operations: 0 });
  rmSync(out, { recursive: true, force: true });
  for (const file of CLI_PACKAGE_FILES) {
    const { to, from } = file;
    mkdirSync(dirname(join(out, to)), { recursive: true });
    if (to.endsWith(".md")) writeFileSync(join(out, to), packageMarkdown(root, docs, file, readFileSync(join(root, from), "utf8")));
    else copyFileSync(join(root, from), join(out, to));
  }
  chmodSync(join(out, "bin/ergando.mjs"), 0o755);
  writeFileSync(join(out, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  return pkg;
}

if (process.argv[1]?.endsWith("pack-cli.js")) {
  try {
    const out = resolve(process.argv[2] ?? CLI_STAGE);
    const pkg = stageCliPackage(process.cwd(), out);
    console.log(`${String(pkg.name)}@${String(pkg.version)} → ${out}`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  }
}
