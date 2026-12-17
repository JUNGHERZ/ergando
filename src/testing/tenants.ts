// An installation with tenants for tests: the host on a test
// database, its server for app.inject(), the admin token, and tenants made
// through tenants.create with their start and webhook tokens. No sandboxes, no
// model key, no timer that reads the registry (a test that wants the host to
// follow a change calls the operation that makes it).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { MongoClient } from "mongodb";
import { loadConfig } from "../core/config.js";
import { Host, type HostOptions } from "../engine/host.js";
import { buildServer } from "../server/app.js";
import { mongoTestUri, uniqueDbName } from "./mongo.js";
import { TOKEN } from "./server.js";

export const ADMIN = "admin-token-0123456789-0123456789-abcdef";

export interface TenantKeys {
  id: string;
  start: string;
  webhook: string;
}

export interface TenantWorld {
  host: Host;
  app: FastifyInstance;
  dir: string;
  /** The tokens of the tenants made for the test, by id */
  tenants: Record<string, TenantKeys>;
  /** A call with a bearer token: the JSON answer and its status */
  call(token: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; json: Record<string, unknown> }>;
}

/** What a test may change of the host: sandboxes of its own, the deletion's times, a log to read */
export interface TenantHostOptions {
  sandboxes?: HostOptions["sandboxes"];
  deletion?: HostOptions["deletion"];
  log?: (line: string) => void;
}

/** The host and its server with the default tenant and the tenants named (each made with the admin token) */
export async function withTenants(ids: readonly string[], fn: (w: TenantWorld) => Promise<void>, env: NodeJS.ProcessEnv = {}, opts: TenantHostOptions = {}): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "ergando-tenants-"));
  const uri = await mongoTestUri();
  const dbName = uniqueDbName();
  const config = loadConfig({
    MODE: "fake",
    DATA_DIR: dir,
    API_TOKEN: TOKEN,
    ERGANDO_ADMIN_TOKEN: ADMIN,
    MONGO_URI: uri,
    MONGO_DB: dbName,
    FAKE_SEED_ON_START: "false",
    ...env,
  });
  const host = await Host.open(config, opts.log ?? (() => {}), {
    sandboxes: opts.sandboxes ?? { provider: null, reason: null },
    noRefresh: true,
    ...(opts.deletion ? { deletion: opts.deletion } : {}),
  });
  let app: FastifyInstance | null = null;
  try {
    app = await buildServer(host);
    const server = app;
    const call: TenantWorld["call"] = async (token, method, url, body, headers = {}) => {
      const res = await server.inject({
        method,
        url,
        headers: { authorization: `Bearer ${token}`, ...headers },
        ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
      });
      let json: Record<string, unknown> = {};
      try {
        json = res.json();
      } catch {
        json = { raw: res.body };
      }
      return { status: res.statusCode, json };
    };
    const tenants: Record<string, TenantKeys> = {};
    for (const id of ids) {
      const made = await call(ADMIN, "POST", "/api/tenants", { id, name: `Tenant ${id}` });
      if (made.status !== 200) throw new Error(`tenants.create ${id}: ${made.status} ${JSON.stringify(made.json)}`);
      tenants[id] = { id, start: String(made.json["start_token"]), webhook: String(made.json["webhook_token"]) };
    }
    await fn({ host, app, dir, tenants, call });
  } finally {
    await app?.close();
    await host.close();
    const client = new MongoClient(uri);
    await client.db(dbName).dropDatabase().catch(() => undefined);
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
