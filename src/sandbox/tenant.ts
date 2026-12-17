// A tenant's sandboxes: one provider of the installation (the
// Docker of this machine, or the runner), seen by one tenant. The sandboxes of a
// tenant other than the default one carry `<tenant>.` in front of their id, so
// two tenants' agents of the same name never share a sandbox, a home or a
// memory mirror; the tenant sees its own ids without the prefix and none of
// another's.
// The default tenant's sandboxes keep their ids. The tenant's cap on sandboxes
// running at once holds here.

import { DEFAULT_TENANT } from "../core/tenant.js";
import { SandboxNotFound, SandboxRefusal, type SandboxInfo, type SandboxProvider } from "./types.js";

/** The prefix of a tenant's sandbox ids: none for the default tenant */
export function sandboxPrefix(tenant: string): string {
  return tenant === DEFAULT_TENANT ? "" : `${tenant}.`;
}

/** The tenant a sandbox of the provider belongs to, by its id */
export function tenantOfSandbox(id: string): string {
  const dot = id.indexOf(".");
  return dot < 0 ? DEFAULT_TENANT : id.slice(0, dot);
}

export function tenantSandboxes(inner: SandboxProvider, tenant: string, maxRunning: () => number | undefined): SandboxProvider {
  const prefix = sandboxPrefix(tenant);
  const own = (id: string): string => `${prefix}${id}`;
  const mine = (info: SandboxInfo): boolean => tenantOfSandbox(info.id) === tenant;
  const shown = (info: SandboxInfo): SandboxInfo => ({ ...info, id: info.id.slice(prefix.length) });
  return {
    kind: inner.kind,
    async ensure(spec) {
      const id = own(spec.id);
      const max = maxRunning();
      if (max !== undefined) {
        const running = (await inner.list()).filter((s) => mine(s) && s.state === "running");
        if (!running.some((s) => s.id === id) && running.length >= max) {
          throw new SandboxRefusal(`Der Mandant hat schon ${running.length} laufende Sandbox(en), so viele wie erlaubt (${max}).`);
        }
      }
      return shown(await inner.ensure({ ...spec, id }));
    },
    exec: (id, opts) => inner.exec(own(id), opts),
    files: (id, dir, opts) => inner.files(own(id), dir, opts),
    readFile: (id, path, max) => inner.readFile(own(id), path, max),
    writeFiles: (id, dir, files) => inner.writeFiles(own(id), dir, files),
    collectFiles: (id, dir, limits, opts) => inner.collectFiles(own(id), dir, limits, opts),
    stageSkill: (id, name, version, files) => inner.stageSkill(own(id), name, version, files),
    surveyMemory: (id, opts) => inner.surveyMemory(own(id), opts),
    stageMemory: (id, name, op) => inner.stageMemory(own(id), name, op),
    async status(id) {
      const info = await inner.status(own(id));
      return info && mine(info) ? shown(info) : null;
    },
    async list(filter) {
      return (await inner.list(filter)).filter(mine).map(shown);
    },
    stop: (id) => inner.stop(own(id)),
    remove: (id) => inner.remove(own(id)),
    health: () => inner.health(),
    // The installation's provider: prepared and closed by the installation, not by a tenant
    prepare: () => undefined,
    close: async () => undefined,
  };
}

/** Removes every sandbox of a tenant (when it is deleted); the default tenant's are never touched this way */
export async function removeTenantSandboxes(inner: SandboxProvider, tenant: string): Promise<number> {
  if (tenant === DEFAULT_TENANT) return 0;
  let removed = 0;
  for (const s of await inner.list()) {
    if (tenantOfSandbox(s.id) !== tenant) continue;
    try {
      if (await inner.remove(s.id)) removed++;
    } catch (err) {
      if (!(err instanceof SandboxNotFound)) throw err;
    }
  }
  return removed;
}
