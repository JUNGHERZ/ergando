// The fetch status of the sources: when a pass
// last fetched from each source, whether that went through, and what it
// brought — items, of them new in the inbox, and those the inbox had already.
// Kept per source in the collection `source_fetches`, so the list of sources
// still says "last fetch 09:44" after a restart. A source deleted and created
// anew under the same name is another one: its status starts over.

import { MongoError, type Collection, type Db } from "mongodb";
import type { Said } from "../i18n/said.js";

/** The last fetch of a source as the API gives it */
export interface FetchStatus {
  /** When a pass last fetched from the source (ISO-8601) */
  at: string;
  ok: boolean;
  /**
   * Where a failed fetch broke: `collect` the source itself (the mailbox, its
   * server; `error` says why), `store` Ergando's own database (the details are
   * in the server log only: a driver's message can name hosts)
   */
  stage?: "collect" | "store";
  error?: string;
  /** The same as a text of the server's catalog, kept beside it: sources.list and sources.get say it in the caller's language */
  said?: Said;
  /** When a fetch last went through */
  ok_at?: string;
  /** What the last fetch that went through brought; fresh and duplicates are missing where the inbox did not say */
  items: number;
  fresh?: number;
  duplicates?: number;
  /** How long the last fetch took */
  ms: number;
}

interface FetchDoc extends FetchStatus {
  _id: string;
  /** When the source was created: a status of an earlier source of the same name does not count */
  since: string | null;
}

/** A failed fetch's message is cut here: it is a hint, not a log */
const MAX_ERROR = 500;
/** A catalog text larger than this (as JSON) is not kept: the German message, cut, stands alone */
const MAX_SAID = 2000;

/** Whether an error came from the database driver rather than from the source */
export function isStoreError(err: unknown): boolean {
  return err instanceof MongoError;
}

export class FetchLog {
  constructor(private readonly db: Db) {}

  private get col(): Collection<FetchDoc> {
    return this.db.collection<FetchDoc>("source_fetches");
  }

  /** A fetch that went through: what it brought replaces what the last one brought */
  async succeeded(source: string, since: string | undefined, f: { at: string; items: number; fresh?: number; ms: number }): Promise<void> {
    await this.col.updateOne(
      { _id: source },
      {
        $set: {
          since: since ?? null,
          at: f.at,
          ok: true,
          ok_at: f.at,
          items: f.items,
          ms: f.ms,
          ...(f.fresh !== undefined ? { fresh: f.fresh, duplicates: Math.max(0, f.items - f.fresh) } : {}),
        },
        $unset: { stage: "", error: "", said: "", ...(f.fresh === undefined ? { fresh: "", duplicates: "" } : {}) },
      },
      { upsert: true },
    );
  }

  /** A fetch that failed: the last one that went through stays, unless it was an earlier source's */
  async failed(source: string, since: string | undefined, f: { at: string; stage: "collect" | "store"; error?: string; said?: Said; ms: number }): Promise<void> {
    const said = f.error && f.said && JSON.stringify(f.said).length <= MAX_SAID ? f.said : undefined;
    const fields = { at: f.at, ok: false, stage: f.stage, ms: f.ms, ...(f.error ? { error: f.error.slice(0, MAX_ERROR) } : {}), ...(said ? { said } : {}) };
    const unset = { ...(f.error ? {} : { error: "" as const }), ...(said ? {} : { said: "" as const }) };
    const res = await this.col.updateOne({ _id: source, since: since ?? null }, { $set: fields, ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}) });
    if (res.matchedCount === 0) await this.col.replaceOne({ _id: source }, { since: since ?? null, items: 0, ...fields }, { upsert: true });
  }

  /** The status of every source by name, each with the creation time of the source it belongs to */
  async all(): Promise<Map<string, FetchStatus & { since: string | null }>> {
    const out = new Map<string, FetchStatus & { since: string | null }>();
    for (const { _id, ...rest } of await this.col.find({}).toArray()) out.set(_id, rest);
    return out;
  }
}
