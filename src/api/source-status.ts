// What a source did, for sources.list, sources.get
// and sources.items: its last fetch and its newest item, what came in today in
// the caller's time zone, and its newest arrivals with what became of each —
// the run every agent got (its number and status), a repeated delivery of an
// item the inbox had already, or no run because no trigger took it. Items and
// fetches of an earlier source of the same name do not count: a source deleted
// and created anew is another one.

import type { Runtime } from "../engine/runtime.js";
import type { SourceRecord } from "../registry/store.js";
import type { FetchStatus } from "../triggers/fetches.js";
import type { RunOutcome, RunStatus, RunStep } from "../core/run-log.js";
import { startOfZonedDay } from "../core/zoned.js";
import type { Locale } from "../i18n/index.js";
import { say } from "../i18n/said.js";
import type { SenderAuth } from "../triggers/sender-auth.js";
import type { ItemHead } from "../triggers/types.js";

export interface SourceActivity {
  /** The last fetch of a pass; null before the first (a webhook is never fetched: its posts come in by themselves) */
  fetch: FetchStatus | null;
  /** When its newest item arrived in the inbox */
  last_item_at: string | null;
}

/** The last fetch and the newest item of each source; a failed fetch's reason in the caller's language where the server's catalog has it */
export async function sourceActivity(rt: Runtime, records: readonly SourceRecord[], locale: Locale): Promise<Map<string, SourceActivity>> {
  const [fetches, newest] = await Promise.all([rt.triggers.fetches(), rt.inbox.newestBySource()]);
  const out = new Map<string, SourceActivity>();
  for (const r of records) {
    const noted = fetches.get(r.name);
    let fetch: FetchStatus | null = null;
    if (noted && noted.since === r.created_at) {
      const { since: _since, said, ...status } = noted;
      fetch = said && status.error !== undefined ? { ...status, error: say(locale, said) } : status;
    }
    const at = newest.get(r.name);
    out.set(r.name, { fetch, last_item_at: at !== undefined && at >= r.created_at ? at : null });
  }
  return out;
}

/** What came in today in the time zone `tz`: items, and repeated deliveries of items the inbox had already */
export async function sourceToday(rt: Runtime, record: SourceRecord, tz: string): Promise<{ since: string; tz: string; items: number; duplicates: number }> {
  const midnight = new Date(startOfZonedDay(Date.now(), tz)).toISOString();
  const counts = await rt.inbox.countSince(record.name, midnight > record.created_at ? midnight : record.created_at);
  return { since: midnight, tz, ...counts };
}

/** One arrival as sources.items gives it */
export interface SourceItemRow {
  item_id: string;
  /** When it arrived; for a repeated delivery when the repeat came */
  at: string;
  /** When the item first arrived */
  received_at: string;
  kind: string;
  subject: string;
  from: string;
  folder: string;
  attachments: number;
  /** A mail over SMTP or Mailverse: its sender check, as the item carries it */
  sender_auth?: SenderAuth;
  duplicate: boolean;
  /** run: agents got runs; no_run: routed, and no trigger took it; pending: not routed yet; duplicate: a repeat, nothing new happened */
  outcome: "run" | "no_run" | "pending" | "duplicate";
  /** Per agent its run; `step` while the run is open, where it is (runs.list's step): a question and a batch wait apart */
  runs: Array<{ agent: string; trigger: string; run_id: string; no: number | null; status: RunStatus; outcome: RunOutcome | null; step?: RunStep; joined?: true }>;
}

/**
 * The newest arrivals of a source, newest first, and what became of each; `head` is the item's head as routing
 * reads it (whether a locked trigger takes it), not part of the answer
 */
export async function sourceItems(rt: Runtime, record: SourceRecord, limit: number): Promise<Array<SourceItemRow & { head: ItemHead }>> {
  const arrivals = await rt.inbox.arrivals(record.name, limit, record.created_at);
  const ids = [...new Set(arrivals.filter((a) => !a.duplicate).map((a) => a.head.id))];
  const byItem = new Map<string, Awaited<ReturnType<Runtime["store"]["itemRuns"]>>>();
  for (const r of await rt.store.itemRuns(ids)) byItem.set(r.item_id, [...(byItem.get(r.item_id) ?? []), r]);
  return arrivals.map((a) => {
    const runs = a.duplicate ? [] : [...(byItem.get(a.head.id) ?? [])].sort((x, y) => x.agent.localeCompare(y.agent));
    const outcome = a.duplicate ? "duplicate" : runs.length > 0 ? "run" : a.routed ? "no_run" : "pending";
    return {
      item_id: a.head.id,
      at: a.at,
      received_at: a.head.received_at,
      kind: a.head.kind,
      subject: a.head.subject,
      from: a.head.from,
      folder: a.head.folder,
      attachments: a.head.attachments,
      ...(a.head.auth ? { sender_auth: a.head.auth } : {}),
      duplicate: a.duplicate,
      outcome,
      runs: runs.map((r) => ({
        agent: r.agent,
        trigger: r.run.trigger,
        run_id: r.run.run_id,
        no: r.run.no ?? null,
        status: r.run.status,
        outcome: r.run.outcome,
        // Where an open run is: waiting_approval is an approval or a question, waiting a sleep or a batch
        ...(r.run.current ? { step: r.run.current.step } : {}),
        ...(r.joined ? { joined: true as const } : {}),
      })),
      head: a.head,
    };
  });
}
