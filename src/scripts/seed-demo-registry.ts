// Demo data for the registry: reads demo/<lang>/sources/*.yaml and demo/<lang>/agents/*.yaml
// and saves them through the registry like any other client would. Saving the
// same content again creates no new version, so seeding twice changes nothing.

import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import * as yaml from "js-yaml";
import { DEMO_LANGS, type DemoLang } from "../core/config.js";
import type { RegistryIssue } from "../registry/issues.js";
import type { Registry, SaveResult } from "../registry/store.js";
import { DEMO_SOURCES } from "./seed-demo-mailbox.js";

export interface SeedReport {
  created: string[];
  changed: string[];
  unchanged: string[];
  failed: { file: string; problem: string }[];
}

async function yamlFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir))
      .filter((f) => /\.ya?ml$/i.test(f))
      .sort()
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

function describeProblem(result: SaveResult<unknown>): string {
  if (result.ok) return "";
  if ("conflict" in result) return `conflict with version ${result.conflict.current}`;
  return result.issues.map((i: RegistryIssue) => `${i.path || "(root)"}: ${i.message}`).join("; ");
}

/** One line for logs and the CLI. */
export function summarizeSeed(report: SeedReport): string {
  const parts = [`${report.created.length} neu`, `${report.changed.length} geändert`, `${report.unchanged.length} unverändert`];
  if (report.failed.length > 0) parts.push(`${report.failed.length} fehlerhaft`);
  return `Registry-Demo: ${parts.join(", ")}`;
}

/**
 * The folder of one language's demo: demo/<lang>/ (since 0.11.7), or DEMO_DIR itself when it has no such folder,
 * as a demo of one's own laid out before, with sources/ and agents/ directly in it
 */
export function demoFolder(demoDir: string, lang: DemoLang): string {
  return existsSync(join(demoDir, lang)) ? join(demoDir, lang) : demoDir;
}

/**
 * The demo's language: ERGANDO_DEMO_LANG if set; otherwise the language of the demo the database already holds (its
 * source), so that a demo seeded before 0.11.7, which was German, is not joined by the English one; otherwise English
 */
export async function demoLanguage(registry: Registry, configured: DemoLang | undefined): Promise<DemoLang> {
  if (configured) return configured;
  const held: DemoLang[] = [];
  for (const lang of DEMO_LANGS) if (await registry.getSource(DEMO_SOURCES[lang])) held.push(lang);
  return held.length === 1 ? held[0]! : "en";
}

/** Sources first: the agents' triggers refer to them. */
export async function seedDemoRegistry(registry: Registry, demoDir: string): Promise<SeedReport> {
  const report: SeedReport = { created: [], changed: [], unchanged: [], failed: [] };
  const steps: [string, (input: unknown) => Promise<SaveResult<{ name: string }>>][] = [
    ["sources", (input) => registry.saveSource(input)],
    // A version saved here says so (the versions name who saved them)
    ["agents", (input) => registry.saveAgent(input, { origin: { via: "seed" } })],
  ];
  for (const [folder, save] of steps) {
    for (const file of await yamlFiles(join(demoDir, folder))) {
      let result: SaveResult<{ name: string }>;
      try {
        result = await save(yaml.load(await readFile(file, "utf8")));
      } catch (err) {
        report.failed.push({ file, problem: err instanceof Error ? err.message : String(err) });
        continue;
      }
      if (!result.ok) {
        report.failed.push({ file, problem: describeProblem(result) });
        continue;
      }
      const label = `${folder === "sources" ? "source" : "agent"} ${result.record.name}`;
      (result.created ? report.created : result.changed ? report.changed : report.unchanged).push(label);
    }
  }
  return report;
}
