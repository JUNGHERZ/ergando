// The version from package.json, read once at startup. The compiled file lives in
// dist/core/, two levels below the package root, both in the repo and in the
// container (/app/dist/core/version.js → /app/package.json).
import { readFileSync } from "node:fs";

function readVersion(): string {
  try {
    const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    const version = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof version === "string" && version !== "" ? version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const VERSION = readVersion();
