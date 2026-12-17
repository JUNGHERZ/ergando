// Which things name which entries of the vault (credentials.list's used_in),
// and the entry a thing's secret goes to. The web UI's forms choose that entry
// in the browser (ui/src/vault.ts secretEntry and entryName); the assistant's
// proposals choose it here, by the same rule, so a source the
// assistant prepares names the entry the source form would have named.

import type { OpContext } from "./catalog.js";

/** Where each entry is named, as "<vault>/<entry>": sources, model providers, external MCP servers, libraries, runners, agents */
export async function vaultUsage(ctx: OpContext): Promise<Map<string, string[]>> {
  const used = new Map<string, string[]>();
  const note = (doc: unknown, where: string): void => {
    for (const m of JSON.stringify(doc ?? null).matchAll(/\$\{vault:([a-z0-9-]+)\/([a-z0-9-]+)\}/g)) {
      const key = `${m[1]}/${m[2]}`;
      const list = used.get(key) ?? [];
      if (!list.includes(where)) list.push(where);
      used.set(key, list);
    }
  };
  for (const s of await ctx.rt.agentRegistry.listSources()) note(s.spec.params, `source:${s.name}`);
  for (const p of await ctx.rt.agentRegistry.listProviders()) note(p.spec.api_key, `provider:${p.name}`);
  // External MCP servers name a key, the entry of their login and a client secret
  for (const s of (await ctx.rt.mcp?.servers.list()) ?? []) note(s.auth, `mcp_server:${s.name}`);
  // Skills libraries name their token too
  for (const l of (await ctx.rt.libraries?.store.list()) ?? []) note(l.spec.params, `library:${l.name}`);
  // And runners theirs
  for (const r of (await ctx.rt.runners?.store.list()) ?? []) note(r.token, `runner:${r.name}`);
  // Agents that bind a vault use its environment_variable entries
  const binding = (await ctx.rt.agentRegistry.listAgents()).filter((a) => (a.spec.vaults ?? []).length > 0);
  if (binding.length > 0 && ctx.rt.vault) {
    const entries = await ctx.rt.vault.envEntries([...new Set(binding.flatMap((a) => a.spec.vaults ?? []))]);
    for (const a of binding) {
      for (const e of entries) {
        if (!(a.spec.vaults ?? []).includes(e.vault)) continue;
        const key = `${e.vault}/${e.name}`;
        const list = used.get(key) ?? [];
        if (!list.includes(`agent:${a.name}`)) list.push(`agent:${a.name}`);
        used.set(key, list);
      }
    }
  }
  return used;
}

/** A vault entry's name for a thing's secret: its name and a suffix, within the rules for names (as ui/src/vault.ts entryName) */
export function entryName(thing: string, suffix: string): string {
  return `${thing.slice(0, 63 - suffix.length).replace(/-+$/, "")}-${suffix}`;
}

/**
 * The entry of `vault` a thing's secret goes to, as the web UI's forms choose it (ui/src/vault.ts secretEntry): the
 * thing's own entry, named after it (imap-passwort for the source imap). One that anything else names, or that stands
 * unused (left from a deleted source, set over the API), is never taken over, nor one of another kind than secret and
 * static_bearer: the secret gets a free name beside it (imap-passwort-2, …). `owner` is the thing as used_in names it
 * (source:imap, mcp_server:crm).
 */
export async function freeEntry(ctx: OpContext, vault: string, thing: string, suffix: string, owner: string): Promise<string> {
  const rows = ctx.rt.vault ? await ctx.rt.vault.listCredentials(vault) : [];
  const used = await vaultUsage(ctx);
  for (let i = 1; ; i++) {
    const name = entryName(thing, i === 1 ? suffix : `${suffix}-${i}`);
    const row = rows.find((c) => c.name === name);
    const users = used.get(`${vault}/${name}`) ?? [];
    const own = users.length === 0 || (users.length === 1 && users[0] === owner);
    // Unlike the form, an entry no row holds yet but another thing names is not taken either
    if (row ? own && users.length === 1 && (row.type === "secret" || row.type === "static_bearer") : own) return name;
  }
}
