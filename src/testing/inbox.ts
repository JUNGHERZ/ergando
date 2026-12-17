// The inbox for tests: on the test store's database, and a
// pass over stub sources that only know how to collect.

import { InboxStore } from "../core/inbox.js";
import type { StateStore } from "../core/store.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { TriggerRegistry } from "../triggers/index.js";
import type { IncomingItem } from "../triggers/types.js";

export async function testInbox(store: StateStore): Promise<InboxStore> {
  const inbox = new InboxStore((store as MongoStateStore).connection().db);
  await inbox.init();
  return inbox;
}

/** pollAll for a stub registry: what `collect` hands out goes to the inbox. */
export function pollFrom(collect: () => Promise<IncomingItem[]>): TriggerRegistry["pollAll"] {
  return async (ingest) => {
    const items = await collect();
    if (items.length > 0) await ingest(items);
    return { sources: [...new Set(items.map((i) => i.source))], items: items.length, errors: [] };
  };
}
