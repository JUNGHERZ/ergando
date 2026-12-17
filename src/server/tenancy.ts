// Which tenant a request is for. A tenant's public addresses begin
// with /t/<tenant> (its links in mails, its upload addresses, its webhook and
// Mailverse endpoints); the server takes that part off before routing and keeps
// the tenant for the request. /api and /mcp go by the token: a token names its
// tenant, and an address that names another one is refused. The default
// tenant's addresses are those of an installation without tenants.
//
// Every route reaches its tenant's runtime through runtimeOf(req), never
// through a runtime captured when it was registered: a request without one, and
// every request of the admin token, fails closed there.

import type { IncomingMessage } from "node:http";
import type { FastifyRequest } from "fastify";
import type { Runtime } from "../engine/runtime.js";
import { splitTenantPath } from "../core/tenant.js";
import { negotiate, t } from "../i18n/index.js";

declare module "fastify" {
  interface FastifyRequest {
    /** The runtime of the request's tenant (set by the auth hook in app.ts); null where none belongs to it */
    rt: Runtime | null;
  }
}

const PATH_TENANT = new WeakMap<IncomingMessage, string>();

/** Fastify's rewriteUrl: /t/<tenant>/… becomes /…, the tenant is kept for the request */
export function rewriteTenantUrl(raw: IncomingMessage): string {
  const url = raw.url ?? "/";
  const split = splitTenantPath(url);
  if (!split) return url;
  PATH_TENANT.set(raw, split.tenant);
  return split.url;
}

/** The tenant the request's address named (/t/<tenant>/…), or undefined */
export function pathTenantOf(req: FastifyRequest): string | undefined {
  return PATH_TENANT.get(req.raw);
}

/**
 * The runtime of the request's tenant. The admin token acts in no tenant: 403 tenant_only; a request without a
 * runtime (a route the auth hook did not prepare) fails closed with 500.
 */
export function runtimeOf(req: FastifyRequest): Runtime {
  if (req.caller?.kind === "admin") {
    const header = req.headers["accept-language"];
    const locale = negotiate(Array.isArray(header) ? header[0] : header);
    throw Object.assign(new Error(t(locale, "error.tenant_only")), { statusCode: 403, code: "tenant_only" });
  }
  if (!req.rt) throw new Error(`Keine Laufzeit eines Mandanten für ${req.method} ${req.url.split("?")[0]}`);
  return req.rt;
}

/**
 * The runtime an operation of the catalog runs on: the caller's tenant's, or for the admin token the installation's
 * (its operations reach the tenants through rt.host; every other operation refuses it, doorOf in src/api/access.ts)
 */
export function catalogRuntime(req: FastifyRequest): Runtime {
  if (req.caller?.kind === "admin" && req.rt) return req.rt;
  return runtimeOf(req);
}

/** Public paths that hold a tenant's data: they need its runtime, and a paused tenant's answer 503 */
export function isTenantDataPath(url: string): boolean {
  return ["/trigger/webhook/", "/trigger/mailverse/", "/approve/", "/answer/", "/upload/"].some((p) => url.startsWith(p));
}
