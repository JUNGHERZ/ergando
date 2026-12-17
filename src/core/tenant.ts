// Tenants: one installation, several tenants, each with data of its
// own. This module holds what every layer needs to know about them and nothing
// that touches the database: what a tenant id looks like, how a secret Ergando
// hands out names its tenant, where a tenant's public addresses live, and the
// key that seals its vault.
//
// The tenant "default" is the installation as it was before tenants: its data,
// its addresses, its tokens and its sealed values stay exactly as they were.
// Every other tenant is named in what it presents: its tokens and secrets carry
// `<tenant>.` after their prefix, its public addresses begin with /t/<tenant>.

import { hkdfSync } from "node:crypto";

/** The tenant of an installation without tenants, and of everything that was there before them */
export const DEFAULT_TENANT = "default";

/** Lower case letters, digits and single hyphens inside, 2 to 32 characters, beginning with a letter */
export const TENANT_RE = /^[a-z](?:[a-z0-9]|-(?!-)){0,30}[a-z0-9]$/;

/**
 * Names no new tenant may take: the default one, words of Ergando's own addresses and the parts of its token
 * prefixes (a tenant "oat" would read like an OAuth access token).
 */
export const RESERVED_TENANTS: ReadonlySet<string> = new Set(["default", "admin", "system", "api", "ui", "mcp", "oauth", "cli", "health", "oat", "ort", "st", "wh", "erg", "ergando", "tenant", "tenants"]);

/** Whether an id can be a tenant's (the default one included) */
export function isTenantId(value: unknown): value is string {
  return typeof value === "string" && (value === DEFAULT_TENANT || TENANT_RE.test(value));
}

/** Whether a new tenant may be called so */
export function tenantNameFree(id: string): boolean {
  return TENANT_RE.test(id) && !RESERVED_TENANTS.has(id);
}

/**
 * A secret Ergando hands out, with its tenant (client tokens, OAuth codes and tokens, a login's state): the value of
 * the default tenant as before, of any other `<tenant>.<value>`. A value of the default tenant never holds a dot
 * (base64url has none), so the two never meet.
 */
export function withTenant(tenant: string, value: string): string {
  return tenant === DEFAULT_TENANT ? value : `${tenant}.${value}`;
}

/**
 * The tenant a presented secret names after its prefix, and the rest: `{ tenant: "default" }` for one without a dot,
 * null for one whose tenant part is no tenant id (never another tenant's by accident).
 */
export function tenantOfSecret(value: string, prefix = ""): { tenant: string; rest: string } | null {
  if (!value.startsWith(prefix)) return null;
  const body = value.slice(prefix.length);
  const dot = body.indexOf(".");
  if (dot < 0) return { tenant: DEFAULT_TENANT, rest: body };
  const tenant = body.slice(0, dot);
  if (!TENANT_RE.test(tenant) || tenant === DEFAULT_TENANT) return null;
  return { tenant, rest: body.slice(dot + 1) };
}

/** Where a tenant's public addresses begin below ERGANDO_PUBLIC_URL: nothing for the default tenant, /t/<tenant> else */
export function tenantPath(tenant: string): string {
  return tenant === DEFAULT_TENANT ? "" : `/t/${tenant}`;
}

/** An address that begins with /t/<tenant>/…: the tenant and the address without it; null for any other */
export function splitTenantPath(url: string): { tenant: string; url: string } | null {
  const m = /^\/t\/([a-z0-9-]{1,40})(\/[^]*|\?[^]*)?$/.exec(url);
  if (!m) return null;
  const rest = m[2] ?? "/";
  return { tenant: m[1]!, url: rest.startsWith("?") ? `/${rest}` : rest };
}

/**
 * The key that seals a tenant's secrets: the master key itself for the default tenant, so every value
 * sealed before tenants stays readable; for any other one derived with HKDF-SHA256 from the master key and the
 * tenant's id. Neither key gives away the other or the master key.
 */
export function tenantKey(masterKey: Buffer, tenant: string): Buffer {
  if (tenant === DEFAULT_TENANT) return masterKey;
  return Buffer.from(hkdfSync("sha256", masterKey, Buffer.from("ergando-tenant-key-v1", "utf8"), Buffer.from(tenant, "utf8"), 32));
}
