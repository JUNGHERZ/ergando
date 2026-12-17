// One-time upload addresses: uploads.create hands out an
// address, a PUT without the bearer sends the file there once, and agents.run
// takes it as a file of a manual run, once, for the token that asked for it.

import { strict as assert } from "node:assert";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import type { Runtime } from "../engine/runtime.js";

type Json = Record<string, unknown>;
const auth = { authorization: `Bearer ${TOKEN}` };

async function call(app: FastifyInstance, method: "GET" | "POST", url: string, body?: Json, headers: Record<string, string> = auth) {
  const res = await app.inject({ method, url, headers, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, json: res.json<Json>() };
}

async function setup(app: FastifyInstance): Promise<void> {
  assert.equal((await call(app, "POST", "/api/sources", { source: { name: "hand", kind: "manual" } })).status, 200);
  const agent = await call(app, "POST", "/api/agents", {
    agent: {
      name: "belege",
      description: "Nimmt Belege von Hand entgegen",
      tools: ["storage.save_attachments"],
      policy: { allowed_paths: ["eingang"] },
      triggers: [{ id: "upload", source: "hand", match: { unseen_only: false }, fast_path: { action: "save_attachments", params: { folder: "eingang" } } }],
    },
  });
  assert.equal(agent.status, 200, JSON.stringify(agent.json));
}

/** The files of the queued manual item */
async function queuedFiles(rt: Runtime): Promise<Array<{ filename: string; size: number }>> {
  const { db } = (rt.store as unknown as { connection(): { db: import("mongodb").Db } }).connection();
  const doc = await db.collection<{ files: Array<{ filename: string; size: number }> }>("manual_items").findOne({}, { sort: { _id: -1 } });
  return (doc?.files ?? []).map((f) => ({ filename: f.filename, size: f.size }));
}

test("Eine Datei über eine Einmal-Adresse: PUT ohne Token, einmal; agents.run nimmt sie, einmal", () =>
  withServer(async (rt, app) => {
    await setup(app);
    const created = await call(app, "POST", "/api/uploads", { filename: "agenda.xlsx", content_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const { upload_id, url, method, max_bytes } = created.json as { upload_id: string; url: string; method: string; max_bytes: number };
    assert.equal(method, "PUT");
    assert.match(url, /^\/upload\/[A-Za-z0-9_-]{43}$/);
    assert.equal(max_bytes, 10 * 1024 * 1024);
    // Not taken before it is there
    const early = await call(app, "POST", "/api/agents/belege/run", { files: { "agenda.xlsx": { upload: upload_id } } });
    assert.equal(early.status, 400);
    assert.equal(early.json.code, "upload_missing");
    // The address needs no bearer, and takes the file once
    const body = Buffer.from("PK\u0003\u0004 Agenda");
    const put = await app.inject({ method: "PUT", url, headers: { "content-type": "application/octet-stream" }, payload: body });
    assert.equal(put.statusCode, 200, put.body);
    assert.deepEqual(put.json(), { ok: true, size: body.length });
    assert.equal((await app.inject({ method: "PUT", url, headers: { "content-type": "text/plain" }, payload: "noch einmal" })).statusCode, 409);
    assert.equal((await app.inject({ method: "PUT", url: "/upload/gibt-es-nicht", payload: "x", headers: { "content-type": "text/plain" } })).statusCode, 404);
    // A run takes it, beside a file in Base64
    const run = await call(app, "POST", "/api/agents/belege/run", {
      subject: "Jour fixe",
      files: { "agenda.xlsx": { upload: upload_id }, "notiz.txt": Buffer.from("Bitte ablegen").toString("base64") },
    });
    assert.equal(run.status, 200, JSON.stringify(run.json));
    assert.deepEqual((await queuedFiles(rt)).sort((a, b) => a.filename.localeCompare(b.filename)), [
      { filename: "agenda.xlsx", size: body.length },
      { filename: "notiz.txt", size: 13 },
    ]);
    // Taken once
    const again = await call(app, "POST", "/api/agents/belege/run", { files: { "agenda.xlsx": { upload: upload_id } } });
    assert.equal(again.json.code, "upload_missing");
  }));

test("Fremde Tokens, abgelaufene Adressen, zu Großes; ein Lauf, der scheitert, gibt den Upload zurück", () =>
  withServer(async (rt, app) => {
    await setup(app);
    const create = async (): Promise<{ upload_id: string; url: string }> => (await call(app, "POST", "/api/uploads", { filename: "a.bin" })).json as { upload_id: string; url: string };
    // Too large
    const big = await create();
    const tooLarge = await app.inject({ method: "PUT", url: big.url, headers: { "content-type": "application/octet-stream" }, payload: Buffer.alloc(10 * 1024 * 1024 + 1) });
    assert.equal(tooLarge.statusCode, 413);
    // Refused by its declared size before the body was read: the address still takes a file that fits
    assert.equal((await app.inject({ method: "PUT", url: big.url, headers: { "content-type": "text/plain" }, payload: "passt" })).statusCode, 200);
    // Expired
    const late = await create();
    const { db } = (rt.store as unknown as { connection(): { db: import("mongodb").Db } }).connection();
    await db.collection("uploads").updateOne({ _id: late.upload_id as never }, { $set: { expires_at: new Date(Date.now() - 1000) } });
    assert.equal((await app.inject({ method: "PUT", url: late.url, headers: { "content-type": "text/plain" }, payload: "x" })).statusCode, 410);
    // Another token's upload is not this token's
    const mine = await create();
    assert.equal((await app.inject({ method: "PUT", url: mine.url, headers: { "content-type": "text/plain" }, payload: "inhalt" })).statusCode, 200);
    const client = await call(app, "POST", "/api/tokens", { name: "n8n" });
    assert.equal(client.status, 200, JSON.stringify(client.json));
    const other = await call(app, "POST", "/api/agents/belege/run", { files: { "a.bin": { upload: mine.upload_id } } }, { authorization: `Bearer ${String(client.json.token)}` });
    assert.equal(other.json.code, "upload_missing");
    // A run that fails after taking it (too many files for one manual run) gives the upload back for the next try
    const many: Json = { "a.bin": { upload: mine.upload_id } };
    for (let i = 0; i < 100; i++) many[`f${i}.txt`] = Buffer.from("x").toString("base64");
    const tooMany = await call(app, "POST", "/api/agents/belege/run", { files: many });
    assert.equal(tooMany.status, 400, JSON.stringify(tooMany.json));
    assert.notEqual(tooMany.json.code, "upload_missing", "der Upload war da und wurde genommen");
    const later = await call(app, "POST", "/api/agents/belege/run", { files: { "a.bin": { upload: mine.upload_id } }, subject: "x" });
    assert.equal(later.status, 200, JSON.stringify(later.json));
  }));
