// A reference ${env:NAME} in a secret field (a runner's token, a source's
// password, a provider's or an MCP server's key, a library's token) never
// opens one of Ergando's own secrets: a runner with
// `token: "${env:ERGANDO_ADMIN_TOKEN}"` would send the admin token to the
// runner's address. The test holds every setting of docs/CONFIGURATION.md
// that holds a secret (tokens, keys, passwords, connection URIs that carry a
// login) against the list, so a setting added later cannot be missing; the
// model keys stay open, since providers use them through ${env:…}.

import { strict as assert } from "node:assert";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveSecretRefs } from "./specs.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** The variables docs/CONFIGURATION.md lists: the backticked names in the first cell of its table rows */
function documented(): string[] {
  const names: string[] = [];
  for (const line of readFileSync(join(ROOT, "docs/CONFIGURATION.md"), "utf8").split("\n")) {
    if (!line.startsWith("| `")) continue;
    for (const m of line.split("|")[1]!.matchAll(/`([A-Z][A-Z0-9_]+)`/g)) names.push(m[1]!);
  }
  return [...new Set(names)];
}

/** A name that says it holds a secret: a token, a key, a password, a secret, or a connection URI (it may carry a login) */
const SECRETISH = /(?:TOKEN|KEY|PASS|PASSWORD|SECRET)$|_URI$/;

/**
 * What stays open on purpose, each with why: the keys of model providers (a provider names them as ${env:…}, the
 * Compose files pass them to the core for that), and a path to a file, which is no secret itself
 */
const OPEN: Record<string, string> = {
  LLM_API_KEY: "the default provider's key, a provider may name it",
  REQUESTY_API_KEY: "another name for LLM_API_KEY",
  ANTHROPIC_API_KEY: "a provider on the Anthropic API names it (docs/CONFIGURATION.md, before the tables)",
  ERGANDO_INBOUND_TLS_KEY: "the path of the receiver's key file, not the key",
};

async function opens(name: string, value = "geheim-0123456789"): Promise<{ value: unknown; errors: string[] }> {
  const { params, errors } = await resolveSecretRefs({ token: `\${env:${name}}` }, { [name]: value }, null);
  return { value: params.token, errors: errors.map((e) => JSON.stringify(e)) };
}

test("Keine eigene geheime Einstellung aus docs/CONFIGURATION.md lässt sich per ${env:…} öffnen, das Admin-Token eingeschlossen", async () => {
  const names = documented();
  assert.ok(names.length > 70, `${names.length} Einstellungen gelesen`);
  const secret = names.filter((n) => SECRETISH.test(n) && !(n in OPEN));
  // The most important ones by name, so the pattern cannot lose them unnoticed
  for (const must of ["API_TOKEN", "ERGANDO_ADMIN_TOKEN", "ERGANDO_MASTER_KEY", "WEBHOOK_TOKEN", "RUNNER_TOKEN", "ERGANDO_TOKEN", "SMTP_PASS", "MONGO_URI", "MONGO_TEST_URI"]) {
    assert.ok(secret.includes(must), `${must} unter den geheimen Einstellungen`);
  }
  const open: string[] = [];
  for (const name of secret) {
    const got = await opens(name);
    if (got.value !== "" || !got.errors.some((e) => e.includes("ref.env_own"))) open.push(name);
  }
  assert.deepEqual(open, [], `per \${env:…} zu öffnen, obwohl Ergandos eigenes Geheimnis: ${open.join(", ")}`);
});

test("Die Schlüssel der Modelle und Variablen des Betreibers bleiben per ${env:…} offen", async () => {
  for (const name of ["LLM_API_KEY", "REQUESTY_API_KEY", "ANTHROPIC_API_KEY", "IMAP_PASSWORD", "NOTION_TOKEN"]) {
    const got = await opens(name, `wert-${name}`);
    assert.deepEqual(got, { value: `wert-${name}`, errors: [] }, name);
  }
  // Each exception is a setting the docs name (or, for ANTHROPIC_API_KEY, the text before the tables)
  const names = documented();
  for (const name of Object.keys(OPEN)) if (name !== "ANTHROPIC_API_KEY") assert.ok(names.includes(name), `${name} steht in docs/CONFIGURATION.md`);
});
