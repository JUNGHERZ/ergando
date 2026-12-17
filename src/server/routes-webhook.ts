// Webhook route (moved out of main.ts, Fastify request/reply):
// POST /trigger/webhook/:name — external systems hand in items; each is in the
// inbox before the answer 202, and `Idempotency-Key` makes a repeat the same item.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Runtime } from "../engine/runtime.js";
import { bearerMatches } from "./auth.js";
import { WebhookKeyError } from "../triggers/webhook.js";
import { t } from "../i18n/index.js";
import { reasonOf } from "../i18n/said.js";
import { requestLocale } from "./rest.js";
import { runtimeOf } from "./tenancy.js";

/** The value at a dotted path of a posted body, as a signal's key; empty when there is none */
function keyAt(body: unknown, path: string): string {
  let v: unknown = body;
  for (const part of path.split(".")) {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return "";
    v = (v as Record<string, unknown>)[part];
  }
  if (typeof v === "string") return v.trim().slice(0, 200);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

/**
 * The signal a post carries: with signal_key on its source and a
 * value there, a signal with that key for every agent with a trigger on the
 * source; the post's item id makes a repeated post (Idempotency-Key) count once.
 */
async function signalOf(rt: Runtime, name: string, body: unknown, itemId: string): Promise<{ key: string } | null> {
  const path = rt.triggers.webhookSignalKey(name);
  if (!path) return null;
  const key = keyAt(body, path);
  if (!key || !/^[\x21-\x7e]{1,200}$/.test(key)) return null;
  const agents = (await rt.agentRegistry.listAgents()).filter((a) => !a.archived_at && a.spec.triggers.some((t) => t.source === name)).map((a) => a.name);
  if (agents.length === 0) return null;
  const data = typeof body === "string" ? body : JSON.stringify(body ?? null);
  const res = await rt.store.signal({ agents, key, data: data.slice(0, 2_000), id: itemId, by: `webhook:${name}` });
  if (res.woke.length > 0) {
    for (const runId of res.woke) rt.bus.emit("run:changed", { runId, status: "queued", why: "woken" });
    if (rt.dispatcher) rt.dispatcher.wake();
  }
  if (res.full.length > 0) console.log(`[signal] webhook:${name} ${key}: nicht aufbewahrt für ${res.full.join(", ")}, zu viele Signale warten`);
  // Whether runs slept on the key is nobody's business who can post: the answer names the key only
  return { key };
}

export function registerWebhookRoute(app: FastifyInstance): void {
  app.post(
    "/trigger/webhook/:name",
    async (req: FastifyRequest<{ Params: { name: string } }>, reply: FastifyReply) => {
      // The tenant its address names (/t/<tenant>/trigger/webhook/…), the default one without
      const rt = runtimeOf(req);
      const { config } = rt;
      const hook = rt.triggers.webhook;
      // In the caller's language: `?lang=` or Accept-Language, English for most senders
      const locale = requestLocale(req);
      if (!hook || !config.webhookEnabled) {
        return reply.code(404).send({ error: t(locale, "webhook.disabled") });
      }
      if (!config.webhookToken) {
        return reply.code(503).send({ error: t(locale, "webhook.no_token") });
      }
      // The tenant's own webhook token; the default tenant's is WEBHOOK_TOKEN
      const tokenOk = rt.tenant ? rt.tenant.webhookMatches(req.headers.authorization) : bearerMatches(req.headers.authorization, config.webhookToken);
      if (!tokenOk) {
        return reply.code(401).send({ error: t(locale, "webhook.bad_token") });
      }
      // A tenant over its storage takes nothing in until it has room again: the sender tries later
      if (rt.tenant?.storageFull()) {
        return reply.code(507).send({ error: t(locale, "error.tenant_storage_full"), code: "tenant_storage_full" });
      }
      const name = req.params.name;
      if (!name || !/^[a-z0-9-]+$/i.test(name)) {
        return reply.code(400).send({ error: t(locale, "webhook.bad_name") });
      }
      // Every hook name is a webhook source of the registry; triggers refer to it.
      if (!rt.triggers.hasWebhook(name)) {
        return reply.code(404).send({ error: t(locale, "webhook.unknown_source", { name }) });
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        headers[k] = Array.isArray(v) ? v.join(", ") : String(v ?? "");
      }
      try {
        const receipt = await hook.enqueue(name, req.body ?? {}, headers);
        // A post with a value at the source's signal_key is also a signal for the agents on this source
        const signal = await signalOf(rt, name, req.body, receipt.id);
        return reply.code(202).send({ accepted: true, id: receipt.id, ...(receipt.duplicate ? { duplicate: true } : {}), ...(signal ? { signal } : {}) });
      } catch (err) {
        if (err instanceof WebhookKeyError) return reply.code(400).send({ error: reasonOf(locale, err) });
        throw err;
      }
    },
  );
}
