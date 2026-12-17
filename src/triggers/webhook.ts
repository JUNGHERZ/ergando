// Webhook trigger: external systems (Notion, forms, monitoring …) POST
// events to /trigger/webhook/:name. The request goes into the
// inbox as an IncomingItem before the answer 202, and the router hands it to
// the agents in the next pass. A header `Idempotency-Key` makes a repeated
// post the same item. The older queue in the store (webhook_items) is only
// emptied into the inbox.
//
// Like the mail trigger it is a plugin of its own: another kind of source
// adds another plugin (and a tool module for the action side), not a rework
// of the core.

import { randomUUID } from "node:crypto";
import type { StateStore } from "../core/store.js";
import type { InboxStore } from "../core/inbox.js";
import { itemId } from "../core/ids.js";
import { said, SaidError, type Text } from "../i18n/said.js";
import type { IncomingItem, TriggerSource } from "./types.js";

/** What the caller gets back: the item's ID, and whether it was there already (a repeated key) */
export interface WebhookReceipt {
  id: string;
  duplicate: boolean;
}

/** An Idempotency-Key as given: printable, at most 200 characters */
const KEY = /^[\x21-\x7e]{1,200}$/;

/** Headers that are never stored: credentials do not belong in the queue. */
const SENSITIVE_HEADERS = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key)$/i;

export class WebhookTrigger implements TriggerSource {
  name = "webhook";
  kind = "webhook";
  description: Text = said("source.desc.webhook");

  constructor(
    private store: StateStore,
    private inbox?: InboxStore,
  ) {}

  /**
   * Takes a post into the inbox, before the route answers. Without a key every
   * post is an item of its own; with `Idempotency-Key` a repeated post is the
   * same item and changes nothing (`duplicate`).
   */
  async enqueue(name: string, body: unknown, headers: Record<string, string>): Promise<WebhookReceipt> {
    const key = headers["idempotency-key"]?.trim();
    if (key !== undefined && key !== "" && !KEY.test(key)) throw new WebhookKeyError();
    const id = itemId("webhook", name, key ? `key:${key}` : `${Date.now()}-${randomUUID()}`);
    const safeHeaders = Object.fromEntries(Object.entries(headers).filter(([k]) => !SENSITIVE_HEADERS.test(k)));
    const text = typeof body === "string" ? body : JSON.stringify(body, null, 2);
    const event =
      body && typeof body === "object" && !Array.isArray(body)
        ? String((body as Record<string, unknown>).event ?? (body as Record<string, unknown>).type ?? name)
        : name;
    const row = { id, name, event, text: text.slice(0, 60_000), headers: JSON.stringify(safeHeaders).slice(0, 4_000), ts: new Date().toISOString() };
    if (!this.inbox) {
      // Without a database for the inbox (old setups): the queue in the store
      await this.store.pushWebhookItem(row);
      return { id, duplicate: false };
    }
    const fresh = await this.inbox.ingest([itemOf(row)]);
    return { id, duplicate: fresh.length === 0 };
  }

  /** Every queued post in the older queue: the shared queue as one source (tests, tools); commit() removes them. */
  async collect(): Promise<IncomingItem[]> {
    return this.peekHooks();
  }

  async commit(ids: readonly string[]): Promise<void> {
    await this.removeHooks(ids);
  }

  /**
   * The posts still in the older queue, only those of the
   * named hooks if given, without taking them: they leave the queue only once the
   * inbox has them (removeHooks), so a failure in between loses nothing.
   */
  async peekHooks(names?: readonly string[], limit = 1_000): Promise<IncomingItem[]> {
    return (await this.store.peekWebhookItems(names, limit)).map(itemOf);
  }

  /** Removes posts from the older queue by their item IDs (those are the queue's IDs). */
  async removeHooks(ids: readonly string[]): Promise<void> {
    await this.store.removeWebhookItems(ids);
  }

  async dispose(): Promise<void> {
    // The queue lives in the store (StateStore) — nothing to close
  }
}

/** A refused Idempotency-Key: safe to show to the caller. */
/** An Idempotency-Key the route refuses, said in the caller's language */
export class WebhookKeyError extends SaidError {
  constructor() {
    super(said("webhook.bad_key"));
    this.name = "WebhookKeyError";
  }
}

/** A post as an item. Every hook name is a webhook source of its own in the registry; triggers refer to it by that name. */
function itemOf(r: { id: string; name: string; event: string; text: string; headers: string; ts: string }): IncomingItem {
  return {
    source: r.name,
    kind: "webhook",
    id: r.id,
    folder: `hooks/${r.name}`,
    payload: {
      from: `webhook:${r.name}`,
      to: [],
      subject: `[webhook:${r.name}] ${r.event}`,
      date: r.ts,
      bodyText: r.text,
      seen: false,
      attachments: [],
      meta: { hook: r.name, event: r.event, headers: r.headers },
    },
  };
}
