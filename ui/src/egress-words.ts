// What the web UI says about the network allowlist: a
// network's name, and a list of host patterns checked as the server checks it,
// in the UI's language. The rules themselves are in egress-rules.ts.

import { t } from "./i18n/index.js";
import { badPatterns, normalizePattern } from "./egress-rules.js";
import type { CredentialRow } from "./api.js";

export type Network = "none" | "allowlist" | "public";

/** A network as a document holds it: none when it names none */
export function networkOf(raw: string | undefined): Network {
  return raw === "public" || raw === "allowlist" ? raw : "none";
}

/** A network as the agent's pages name it: none, allowlist, public */
export function networkWord(raw: string | undefined): string {
  const network = networkOf(raw);
  return network === "public" ? t("agent.net_public") : network === "allowlist" ? t("agent.net_allowlist") : t("agent.net_none");
}

/** The networks from the narrowest: a trigger may only pick one up to its agent's */
export const NETWORK_RANK: Readonly<Record<Network, number>> = { none: 0, allowlist: 1, public: 2 };

/** Host patterns as typed into a chip field: trimmed, in lower case, each once */
export function patternList(list: readonly string[]): string[] {
  return [...new Set(list.map(normalizePattern).filter(Boolean))];
}

/** What is wrong with a list of patterns before the server says it: one that is none, or too many; "" when nothing */
export function hostsProblem(list: readonly string[], max: number): string {
  const bad = badPatterns(list);
  if (bad.length > 0) return t("form.host_bad", { host: bad[0] ?? "" });
  return list.length > max ? t("form.hosts_max", { max }) : "";
}

/** The variables (secret_name) of each vault's live environment_variable entries, in the order the vault lists them */
export function envNamesOf(entries: readonly CredentialRow[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const c of entries) {
    if (c.type !== "environment_variable" || c.archived_at || !c.secret_name) continue;
    (out[c.vault] ??= []).push(c.secret_name);
  }
  return out;
}

/** The variables a sandbox gets from the bound vaults: each name once, the first vault in the list wins it */
export function sandboxVariables(vaults: readonly string[], envNames: Readonly<Record<string, string[]>>): string[] {
  return [...new Set(vaults.flatMap((v) => envNames[v] ?? []))];
}
