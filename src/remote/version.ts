// The remote CLI's own version, as `ergando --version` says it. The bundle
// (dist/ergando-cli.mjs, served as /cli/ergando.mjs and published as @jungherz-de/ergando)
// stands alone, without a package.json beside it: `npm run cli:build` writes the version of
// Ergando's package.json into it (esbuild --define). Run from dist/remote/ as the tests do,
// the CLI reads it from that package.json, two levels up.

import { readFileSync } from "node:fs";

declare const ERGANDO_CLI_VERSION: string | undefined;

function fromPackage(): string {
  try {
    const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    const version = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof version === "string" && version !== "" ? version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** The CLI's version: the one built into the bundle, else Ergando's package.json */
export function cliVersion(): string {
  return typeof ERGANDO_CLI_VERSION === "string" && ERGANDO_CLI_VERSION !== "" ? ERGANDO_CLI_VERSION : fromPackage();
}
