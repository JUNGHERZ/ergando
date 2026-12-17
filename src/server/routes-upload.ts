// The one-time upload address: PUT /upload/<key> takes the
// bytes of one file, once, without a bearer: the key in the address is the
// permission, as with the links of an approval mail. uploads.create hands it out.

import type { FastifyInstance } from "fastify";
import { runtimeOf } from "./tenancy.js";
import { MANUAL_MAX_BYTES } from "../triggers/manual.js";

const STATUS = { unknown: 404, used: 409, expired: 410, too_large: 413 } as const;

export function registerUploadRoute(app: FastifyInstance): void {
  void app.register(async (scope) => {
    // Without a valid address, or with a declared size above its limit, the answer comes before the body is read:
    // nobody without a key makes the server take in megabytes
    scope.addHook("onRequest", async (req, reply) => {
      const { key } = req.params as { key?: string };
      // The tenant its address names (/t/<tenant>/upload/…): a key of another tenant is unknown here
      const rt = runtimeOf(req);
      const store = rt.uploads;
      if (!key || !store) return;
      if (rt.tenant?.storageFull()) return reply.code(507).send({ error: "tenant_storage_full", code: "tenant_storage_full" });
      const state = await store.check(key);
      if (!state.ok) return reply.code(STATUS[state.why]).send({ error: state.why, code: state.why });
      const declared = Number(req.headers["content-length"] ?? NaN);
      if (Number.isFinite(declared) && declared > state.max_bytes) return reply.code(413).send({ error: "too_large", code: "too_large" });
    });
    // Any type of file, as its bytes; a little room above the limit so the store can say "too large"
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: MANUAL_MAX_BYTES + 1024 }, (_req, body, done) => done(null, body));
    scope.put("/upload/:key", { bodyLimit: MANUAL_MAX_BYTES + 1024 }, async (req, reply) => {
      const { key } = req.params as { key: string };
      const store = runtimeOf(req).uploads;
      if (!store) return reply.code(503).send({ error: "uploads unavailable", code: "unavailable" });
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const res = await store.put(key, body);
      if (res.ok) return { ok: true, size: res.size };
      return reply.code(STATUS[res.why]).send({ error: res.why, code: res.why });
    });
  });
}
