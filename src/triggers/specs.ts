// Source specs for the trigger plugins, built from the registry's sources:
// ${env:NAME} and ${vault:<vault>/<entry>} references are resolved only here,
// when a source is built, so the value never lands in the database, a log or
// an API answer. A secret field holds one whole reference and is resolved once
// from it: a value is never read for references again.

import { WrongMasterKey } from "../core/secret-box.js";
import { VaultError } from "../core/vault.js";
import { groupOfDoc } from "../core/groups.js";
import { said, type Said } from "../i18n/said.js";
import type { SourceRecord } from "../registry/store.js";
import type { SourceSpec } from "./types.js";

/** A whole reference, alone in its field: ${env:NAME} or ${vault:<vault>/<entry>} */
const WHOLE_REF_RE = /^\$\{(?:env:([A-Z][A-Z0-9_]*)|vault:([a-z0-9]+(?:-[a-z0-9]+)*)\/([a-z0-9]+(?:-[a-z0-9]+)*))\}$/;

/** Field names whose values are secrets and are masked in overviews. */
export function isSecretField(key: string): boolean {
  return /pass|token|secret|key/i.test(key);
}

/**
 * Ergando's own secrets: no source, provider, MCP server, library or runner may
 * point at them. Whoever may write one could otherwise read them back or send
 * them to a host of their choice, the start token and the admin token included
 * (a runner's token goes with every request to its address). Every setting of
 * docs/CONFIGURATION.md that holds a secret is here; the keys of model
 * providers are not, a provider names them (src/triggers/review26-own-secrets.test.ts
 * holds the two against each other).
 */
const OWN_SECRETS = new Set([
  "API_TOKEN",
  "ERGANDO_ADMIN_TOKEN",
  "WEBHOOK_TOKEN",
  "RUNNER_TOKEN",
  "ERGANDO_MASTER_KEY",
  "ERGANDO_TOKEN",
  "MONGO_URI",
  "MONGO_TEST_URI",
  "SMTP_PASS",
  "SMTP_PASSWORD",
]);

/** What is wrong with a field, in the caller's words when it is said: `'<field>': <reason>` */
const fieldError = (key: string, reason: Said | string): Said => said("ref.field", { field: key, reason });

/** A secret field with more than one reference, or text around one: nothing of it is resolved */
const notWhole = (key: string): Said => fieldError(key, said("ref.not_whole"));

/** The value of an environment variable for a secret field; a missing one or one of Ergando's own is an error */
function envValue(key: string, name: string, env: NodeJS.ProcessEnv, errors: Said[]): string {
  if (OWN_SECRETS.has(name)) {
    errors.push(fieldError(key, said("ref.env_own", { name })));
    return "";
  }
  const v = env[name];
  if (v === undefined || v === "") {
    errors.push(fieldError(key, said("ref.env_unset", { name })));
    return "";
  }
  return v;
}

/**
 * Resolves ${env:NAME} references, and only in secret fields (the fields that
 * overviews mask): a value in any other field could come back in a description,
 * a log line or a prompt. A missing variable is an error, not an empty value.
 * ${vault:…} references stay as they are (resolveSecretRefs opens them).
 */
export function resolveEnvRefs(
  params: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): { params: Record<string, unknown>; errors: Said[] } {
  const errors: Said[] = [];
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    out[key] = value;
    if (typeof value !== "string" || !value.includes("${env:")) continue;
    if (!isSecretField(key)) {
      errors.push(fieldError(key, said("ref.env_only_secret")));
      continue;
    }
    const ref = WHOLE_REF_RE.exec(value);
    if (!ref || ref[1] === undefined) {
      errors.push(notWhole(key));
      out[key] = "";
      continue;
    }
    out[key] = envValue(key, ref[1], env, errors);
  }
  return { params: out, errors };
}

/** Where ${vault:…} references are opened (src/core/vault.ts) */
export interface SecretVault {
  /** `group`: the group of the thing that names the entry; a vault of another group gives it nothing */
  resolve(vault: string, name: string, opts?: { group?: string }): Promise<string>;
}

/**
 * The value of an entry for a secret field. The vault's own refusals say why
 * and never carry a value; anything else (the database, a fault) goes to the
 * server log, and the field says only that it could not be opened: those words
 * could name more than they should, and every token reads the field's error.
 */
async function vaultValue(key: string, vaultName: string, entry: string, vault: SecretVault | null | undefined, errors: Said[], group?: string): Promise<string> {
  if (!vault) {
    errors.push(fieldError(key, said("ref.no_vault")));
    return "";
  }
  try {
    return await vault.resolve(vaultName, entry, group !== undefined ? { group } : {});
  } catch (err) {
    if (err instanceof VaultError || err instanceof WrongMasterKey) {
      errors.push(fieldError(key, vaultReason(err)));
      return "";
    }
    console.error(`[vault] ${vaultName}/${entry} ließ sich für '${key}' nicht öffnen: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    errors.push(fieldError(key, said("ref.vault_unopened", { ref: `${vaultName}/${entry}` })));
    return "";
  }
}

/** Why the vault would not give a field its value, in words of the catalog; a refusal no field meets stays the vault's own words */
function vaultReason(err: VaultError | WrongMasterKey): Said | string {
  if (err instanceof WrongMasterKey) return said("ref.vault_wrong_key", { sealed: err.sealedWith });
  const p = err.params;
  switch (err.code) {
    case "unknown_vault":
      return said("ref.vault_unknown", { vault: p["vault"] ?? "" });
    case "vault_archived":
      return said("ref.vault_archived", { vault: p["vault"] ?? "" });
    case "other_group":
      return said("ref.vault_other_group", { vault: p["vault"] ?? "", group: p["group"] ?? "" });
    case "unknown_credential":
      return said("ref.credential_unknown", { vault: p["vault"] ?? "", name: p["name"] ?? p["ref"] ?? "" });
    case "credential_archived":
      return said("ref.credential_archived", { ref: p["ref"] ?? "" });
    case "type_later":
      return said("ref.credential_type_later", { type: p["type"] ?? "" });
    case "proxy_only":
      return said("ref.credential_proxy_only", { ref: p["ref"] ?? "" });
    case "oauth_only":
      return said("ref.credential_oauth_only", { ref: p["ref"] ?? "" });
    case "no_value":
      return said("ref.credential_no_value", { ref: p["ref"] ?? "" });
    case "no_master_key":
      return said("ref.vault_no_key", { ref: p["ref"] ?? "" });
    case "unreadable":
      return said("ref.credential_unreadable", { ref: p["ref"] ?? "" });
    default:
      return err.message;
  }
}

/**
 * Resolves ${env:NAME} and ${vault:<vault>/<entry>} references, both only in
 * secret fields, each field once from the reference it
 * holds: an environment variable whose value reads ${vault:…} stays that text.
 * Without a vault, or for an entry that is missing, archived or without a
 * value, the error says why; never a value.
 */
export async function resolveSecretRefs(
  params: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
  vault?: SecretVault | null,
  /** The group of the thing whose fields these are (a source, an MCP server): only that group's vaults give values */
  group?: string,
): Promise<{ params: Record<string, unknown>; errors: Said[] }> {
  const errors: Said[] = [];
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    out[key] = value;
    if (typeof value !== "string") continue;
    const envRef = value.includes("${env:");
    const vaultRef = value.includes("${vault:");
    if (!envRef && !vaultRef) continue;
    if (!isSecretField(key)) {
      if (envRef) errors.push(fieldError(key, said("ref.env_only_secret")));
      if (vaultRef) errors.push(fieldError(key, said("ref.vault_only_secret")));
      continue;
    }
    const ref = WHOLE_REF_RE.exec(value);
    if (!ref) {
      errors.push(notWhole(key));
      out[key] = "";
    } else if (ref[1] !== undefined) {
      out[key] = envValue(key, ref[1], env, errors);
    } else {
      out[key] = await vaultValue(key, ref[2]!, ref[3]!, vault, errors, group);
    }
  }
  return { params: out, errors };
}

/** The trigger plugin's view of a registry source. */
export async function specFromSource(
  record: SourceRecord,
  env: NodeJS.ProcessEnv = process.env,
  vault?: SecretVault | null,
): Promise<{
  spec: SourceSpec;
  errors: Said[];
}> {
  // A source of a group opens only its group's vaults, as saving names only those
  const { params, errors } = await resolveSecretRefs(record.spec.params as Record<string, unknown>, env, vault, groupOfDoc(record));
  return {
    spec: { name: record.name, kind: record.spec.kind, enabled: record.spec.enabled, params, file: `registry:${record.name}`, since: record.created_at },
    errors,
  };
}

/** Redacted version of a spec for overviews and logs (secrets masked). */
export function redactSpec(spec: SourceSpec): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(spec.params)) {
    params[k] = isSecretField(k) ? "***" : v;
  }
  return { name: spec.name, kind: spec.kind, enabled: spec.enabled, params };
}
