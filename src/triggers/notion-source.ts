// A Notion data source as a trigger source. Each look asks
// Notion for the filter's whole current set (a queue, usually small; capped)
// and compares it with the set of the last look, kept in the cursors: a page
// new to the set is one item, once, however often it is edited while it stays
// (an episode); a page that left the set ends its episode, and when it comes
// back it is a new item. A page whose last edit was Ergando's own (the
// integration is its last_edited_by) starts nothing, so an agent that writes
// back cannot loop. The pages to deliver are written to the cursor before
// their items are built (compare-and-set), and marked delivered only after the
// inbox has them (commit): a failed look, a restart or two looks at once build
// the same item IDs again, and the inbox keeps each one once.
//
// Bounds: a filter with more pages than one look reads makes the
// source not ready (narrow the filter) rather than read in part; a page whose
// own read fails is tried at the next looks, after the others, and after
// three looks skipped for its episode (named in the source's mark) while the
// source delivers the rest; a look and a source's test end at a deadline.

import { createHash } from "node:crypto";
import { itemId } from "../core/ids.js";
import { said, say, SaidError } from "../i18n/said.js";
import { NotionClient, NotionError, sameId, type DataSource, type NotionClientOptions, type NotionFailure, type QueryPages } from "../notion/client.js";
import { capText, cleanMarkdown, fitFilter, oneLine, pageLink, pageTitle, propertyLines } from "../notion/content.js";
import type { CursorStore } from "./cron.js";
import { elapsed, type IncomingItem, type SourceMark, type SourceTestResult, type TestStep, type TriggerSource } from "./types.js";

/** The most pages of a filter's set one look reads (ten queries of 100); a larger set makes the source not ready */
export const NOTION_MAX_SET = 1000;
/** The longest text of an item (properties and content) */
const ITEM_TEXT_MAX = 12_000;
/** The longest subject and folder of an item, and the title at the head of its text */
const SUBJECT_MAX = 200;
const TITLE_MAX = 2_000;
/** How long a data source's schema is kept before it is read again */
const SCHEMA_TTL_MS = 2 * 60_000;
/** A look's deadline, and a test's (all its steps together) */
const LOOK_MS = 60_000;
const TEST_MS = 30_000;
/** Looks that try a page whose own read fails before the source goes on without it */
const PAGE_TRIES = 3;
/** Failures of a page's read that stop the look there (Notion as a whole may be at fault); the page is tried again later */
const STOPPING: ReadonlySet<string> = new Set(["timeout", "unavailable", "network", "deadline"]);
/** Failures of the source as a whole: no page is blamed */
const GLOBAL: ReadonlySet<NotionFailure> = new Set(["unauthorized", "rate_limited"]);

export interface NotionSourceParams {
  /** The integration's token, resolved from its reference */
  token: string;
  /** A database or data source: its ID or its link */
  database: string;
  /** Notion's filter object; without, every page of the data source */
  filter?: Record<string, unknown>;
  start: "now" | "all";
  /** Pages one look delivers at most; the rest the next time */
  max_pages: number;
}

/** What tools need of a Notion source: its client (with its token) and its data source */
export interface NotionHandle {
  readonly source: string;
  readonly client: NotionClient;
  /** The source's data source with its properties (kept for two minutes) */
  dataSource(signal?: AbortSignal): Promise<DataSource>;
  /** The integration's own user: its edits never start anything */
  botId(signal?: AbortSignal): Promise<string>;
}

interface Member {
  /** When the page came into the set this time (its episode) */
  ep: string;
  /** 0 to deliver, 1 delivered, 2 not delivered (there at the start, or Ergando's own edit), 3 skipped (its read failed in PAGE_TRIES looks) */
  d: 0 | 1 | 2 | 3;
  /** Looks whose read of the page failed in this episode */
  t?: number;
  /** Skipped: the last failure (a NotionFailure, or deadline) and when */
  why?: string;
  at?: string;
}

interface State {
  v: 1;
  /** The data source the set belongs to */
  ds: string;
  /** The filter's fingerprint: another filter is another set */
  f: string;
  /** The last look */
  at: string;
  members: Record<string, Member>;
}

function parseState(raw: string | null): State | null {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as State;
    return s && s.v === 1 && typeof s.ds === "string" && s.members && typeof s.members === "object" ? s : null;
  } catch {
    return null;
  }
}

function fingerprint(filter: unknown): string {
  return createHash("sha256").update(JSON.stringify(filter ?? null)).digest("hex").slice(0, 16);
}

export class NotionTriggerSource implements TriggerSource, NotionHandle {
  readonly kind = "notion";
  readonly client: NotionClient;
  private schema: { at: number; ds: DataSource } | null = null;
  private bot: string | null = null;
  /** Items handed out by the last collect and not committed yet: item ID → page and episode */
  private readonly handed = new Map<string, { page: string; ep: string }>();
  private readonly stop = new AbortController();
  private readonly key: string;

  constructor(
    readonly name: string,
    private readonly params: NotionSourceParams,
    private readonly cursors: CursorStore | undefined,
    opts: { client?: Partial<NotionClientOptions>; now?: () => Date; lookMs?: number; testMs?: number } = {},
  ) {
    this.client = new NotionClient({ token: params.token, ...(opts.client ?? {}) });
    this.key = `notion:${name}`;
    this.now = opts.now ?? (() => new Date());
    this.lookMs = opts.lookMs ?? LOOK_MS;
    this.testMs = opts.testMs ?? TEST_MS;
  }

  private readonly now: () => Date;
  private readonly lookMs: number;
  private readonly testMs: number;

  get source(): string {
    return this.name;
  }

  get description() {
    return said("source.desc.notion", { database: this.params.database });
  }

  async dataSource(signal?: AbortSignal): Promise<DataSource> {
    if (this.schema && Date.now() - this.schema.at < SCHEMA_TTL_MS) return this.schema.ds;
    const ds = await this.client.resolveDataSource(this.params.database, signal ?? this.stop.signal);
    this.schema = { at: Date.now(), ds };
    return ds;
  }

  async botId(signal?: AbortSignal): Promise<string> {
    if (this.bot) return this.bot;
    const me = await this.client.me(signal ?? this.stop.signal);
    this.bot = me.id;
    return me.id;
  }

  /**
   * The filter's current set, newest edits first. More pages than one look
   * reads make the source not ready: read in part, pages beyond
   * the limit would come in again and again as new, and those it holds would
   * fall out of the set unnoticed.
   */
  private async matching(ds: DataSource, signal: AbortSignal): Promise<QueryPages> {
    const set = await this.client.queryAll(ds.id, {
      ...(this.params.filter ? { filter: fitFilter(this.params.filter, ds) } : {}),
      sorts: [{ timestamp: "last_edited_time", direction: "descending" }],
      limit: NOTION_MAX_SET,
      signal,
    });
    if (set.more) throw new SaidError(said("source.notion_too_many", { name: this.name, max: NOTION_MAX_SET }));
    return set;
  }

  /** A signal that ends at the source's stop or after `ms` */
  private deadline(ms: number): AbortSignal {
    return AbortSignal.any([this.stop.signal, AbortSignal.timeout(ms)]);
  }

  /** The error a call ended with, as said at the deadline that ended it (the source not stopped) */
  private atDeadline(err: unknown, signal: AbortSignal, key: "source.notion_look_timeout" | "source.test_timeout", ms: number): unknown {
    if (!signal.aborted || this.stop.signal.aborted || err instanceof SaidError) return err;
    return new SaidError(said(key, { name: this.name, seconds: Math.max(1, Math.round(ms / 1000)) }));
  }

  async collect(): Promise<IncomingItem[]> {
    if (!this.cursors) throw new SaidError(said("source.notion_needs_db"));
    // One look has a deadline of its own: a Notion that does not answer must not hold the other sources
    const signal = this.deadline(this.lookMs);
    try {
      return await this.look(this.cursors, signal);
    } catch (err) {
      throw this.atDeadline(err, signal, "source.notion_look_timeout", this.lookMs);
    }
  }

  private async look(cursors: CursorStore, signal: AbortSignal): Promise<IncomingItem[]> {
    const ds = await this.dataSource(signal);
    const bot = await this.botId(signal);
    const filterTag = fingerprint(this.params.filter);
    // Another process may move the cursor between reading and writing: then the look starts over with its state
    for (let attempt = 0; attempt < 3; attempt++) {
      const raw = await cursors.get(this.key);
      const state = parseState(raw);
      const { pages, complete } = await this.matching(ds, signal);
      const now = this.now().toISOString();
      const fresh = !state || !sameId(state.ds, ds.id) || state.f !== filterTag;
      if (fresh && this.params.start === "now") {
        // Begins now: what waits in the filter already is not delivered; only what comes in from here on
        const members: Record<string, Member> = {};
        for (const p of pages) members[p.id] = { ep: now, d: 2 };
        const next: State = { v: 1, ds: ds.id, f: filterTag, at: now, members };
        if (await cursors.replace(this.key, raw, JSON.stringify(next))) return [];
        continue;
      }
      const members: Record<string, Member> = fresh ? {} : { ...state.members };
      const inSet = new Set(pages.map((p) => p.id));
      // A page that left the set ends its episode; only a complete read knows which left
      if (complete) for (const id of Object.keys(members)) if (!inSet.has(id)) delete members[id];
      let waiting = Object.values(members).filter((m) => m.d === 0).length;
      const newcomers = pages.filter((p) => !members[p.id]).sort((a, b) => a.last_edited_time.localeCompare(b.last_edited_time));
      for (const p of newcomers) {
        if (sameId(p.last_edited_by?.id, bot)) {
          members[p.id] = { ep: now, d: 2 };
          continue;
        }
        // One look does bounded work: the rest come at the next
        if (waiting >= this.params.max_pages) continue;
        members[p.id] = { ep: now, d: 0 };
        waiting++;
      }
      const next: State = { v: 1, ds: ds.id, f: filterTag, at: now, members };
      const written = JSON.stringify(next);
      if (!(await cursors.replace(this.key, raw, written))) continue;
      const items: IncomingItem[] = [];
      const failed = new Map<string, { ep: string; why: string; reason: string }>();
      let stopped: unknown = null;
      // Pages whose read failed before come after the others: one page cannot hold the rest back
      const due = Object.entries(members)
        .filter(([, m]) => m.d === 0)
        .sort(([, a], [, b]) => (a.t ?? 0) - (b.t ?? 0));
      for (const [page, m] of due) {
        try {
          const item = await this.item(ds, page, m.ep, signal);
          this.handed.set(item.id, { page, ep: m.ep });
          items.push(item);
        } catch (err) {
          if (this.stop.signal.aborted) throw err;
          const atDeadline = signal.aborted && !(err instanceof NotionError);
          if (!atDeadline && !(err instanceof NotionError)) throw err;
          if (err instanceof NotionError && GLOBAL.has(err.failure)) {
            stopped = err;
            break;
          }
          // The page's own failure (gone since the query, refused, too large, unreadable, or its read ran out of
          // time): it waits, after the others, and after PAGE_TRIES looks the source goes on without it
          const told = this.atDeadline(err, signal, "source.notion_look_timeout", this.lookMs);
          const why = atDeadline ? "deadline" : (err as NotionError).failure;
          failed.set(page, { ep: m.ep, why, reason: told instanceof SaidError ? say("de", told.said) : why });
          if (STOPPING.has(why)) {
            stopped = told;
            break;
          }
        }
      }
      if (failed.size > 0) await this.recordTries(cursors, written, failed, now);
      if (items.length === 0 && stopped) throw stopped;
      return items;
    }
    // Others are looking right now: the next look goes on from their state
    return [];
  }

  /**
   * Counts a failed read against each page in its episode; a page that failed
   * in PAGE_TRIES looks is skipped (d 3) with a log line. Written over the
   * state the look wrote, or merged into another process's newer one.
   */
  private async recordTries(cursors: CursorStore, written: string, failed: ReadonlyMap<string, { ep: string; why: string; reason: string }>, now: string): Promise<void> {
    let raw: string | null = written;
    for (let attempt = 0; attempt < 3; attempt++) {
      const state = parseState(raw);
      if (!state) return;
      const skipped: string[] = [];
      for (const [page, f] of failed) {
        const m = state.members[page];
        if (!m || m.ep !== f.ep || m.d !== 0) continue;
        m.t = (m.t ?? 0) + 1;
        if (m.t >= PAGE_TRIES) {
          m.d = 3;
          m.why = f.why;
          m.at = now;
          skipped.push(page);
        }
      }
      if (await cursors.replace(this.key, raw, JSON.stringify(state))) {
        for (const page of skipped) {
          console.warn(
            `[triggers] Quelle "${this.name}": Die Notion-Seite ${page} lässt sich nicht lesen (${failed.get(page)!.reason}); nach ${PAGE_TRIES} Blicken geht es ohne sie weiter, bis sie den Filter verlässt und wieder hineinkommt`,
          );
        }
        return;
      }
      raw = await cursors.get(this.key);
    }
  }

  async commit(ids: readonly string[]): Promise<void> {
    const done = ids.map((id) => this.handed.get(id)).filter((x): x is { page: string; ep: string } => !!x);
    for (const id of ids) this.handed.delete(id);
    if (done.length === 0 || !this.cursors) return;
    for (let attempt = 0; attempt < 5; attempt++) {
      const raw = await this.cursors.get(this.key);
      const state = parseState(raw);
      if (!state) return;
      let changed = false;
      for (const { page, ep } of done) {
        const m = state.members[page];
        if (m && m.ep === ep && m.d === 0) {
          m.d = 1;
          changed = true;
        }
      }
      if (!changed || (await this.cursors.replace(this.key, raw, JSON.stringify(state)))) return;
    }
  }

  /** The item of a page in its episode: the same page and episode give the same ID */
  async item(ds: DataSource, pageId: string, ep: string, signal: AbortSignal = this.stop.signal): Promise<IncomingItem> {
    const page = await this.client.page(pageId, signal);
    let content = "";
    try {
      const md = await this.client.pageMarkdown(pageId, signal);
      content = cleanMarkdown(md.markdown ?? "").trim();
      if (md.truncated) content += "\n… (Notion hat den Inhalt gekürzt)";
    } catch (err) {
      if (!(err instanceof NotionError) || err.failure !== "not_found") throw err;
    }
    // A title is foreign content and can be long, with line breaks: the subject (also outside the item's data block,
    // in the list of runs and in log lines) on one line and cut; the whole title, on one line, heads the item's text
    const title = pageTitle(page);
    const body = capText(`Titel: ${oneLine(title, TITLE_MAX) || "(ohne Titel)"}\n\nEigenschaften:\n${propertyLines(page).join("\n")}\n\nInhalt:\n${content || "(leer)"}`, ITEM_TEXT_MAX);
    const dsTitle = oneLine((ds.title ?? []).map((r) => r.plain_text ?? "").join(""), SUBJECT_MAX);
    return {
      source: this.name,
      kind: "notion",
      id: itemId("notion", this.name, `${pageId}@${ep}`),
      folder: dsTitle || "Notion",
      // The conversation of an item is its page: with delivery join_running a second delivery goes into the open run
      thread: [pageId],
      payload: {
        from: "Notion",
        to: [],
        subject: oneLine(title, SUBJECT_MAX) || "(ohne Titel)",
        date: page.last_edited_time,
        bodyText: body,
        seen: false,
        attachments: [],
        meta: {
          page_id: page.id,
          url: pageLink(page),
          data_source: ds.id,
          ...(ds.parent?.database_id ? { database: ds.parent.database_id } : {}),
          last_edited_time: page.last_edited_time,
          ...(page.last_edited_by?.id ? { last_edited_by: page.last_edited_by.id } : {}),
          entered_at: ep,
        },
      },
    };
  }

  async mark(): Promise<SourceMark | null> {
    if (!this.cursors) return null;
    const state = parseState(await this.cursors.get(this.key));
    if (!state) return null;
    const members = Object.values(state.members);
    // Pages the source went on without in their episode: which, why, since when
    const skipped = Object.entries(state.members)
      .filter(([, m]) => m.d === 3)
      .map(([page, m]) => ({ page, failure: m.why ?? "", at: m.at ?? state.at }));
    return {
      kind: "notion",
      data_source: state.ds,
      in_filter: members.length,
      delivered: members.filter((m) => m.d === 1).length,
      waiting: members.filter((m) => m.d === 0).length,
      checked_at: state.at,
      ...(skipped.length > 0 ? { skipped } : {}),
    };
  }

  /**
   * Token, access and the filter, step by step; changes nothing (no cursor
   * moves, nothing goes into the inbox). All steps together end at a deadline,
   * which names the step under way.
   */
  async test(): Promise<SourceTestResult> {
    const steps: TestStep[] = [];
    const signal = this.deadline(this.testMs);
    const errorOf = (err: unknown) => {
      const e = this.atDeadline(err, signal, "source.test_timeout", this.testMs);
      return e instanceof SaidError ? e.said : String(e);
    };
    let t = performance.now();
    let bot: string;
    try {
      const me = await this.client.me(signal);
      bot = me.id;
      steps.push({ step: "connect", ok: true, ms: elapsed(t), bot: me.name ?? me.id });
    } catch (err) {
      const error = errorOf(err);
      steps.push({ step: "connect", ok: false, ms: elapsed(t), error });
      return { ok: false, steps, error };
    }
    t = performance.now();
    let ds: DataSource;
    try {
      ds = await this.client.resolveDataSource(this.params.database, signal);
      const title = oneLine((ds.title ?? []).map((r) => r.plain_text ?? "").join(""), SUBJECT_MAX);
      steps.push({ step: "access", ok: true, ms: elapsed(t), data_source: ds.id, title, properties: Object.keys(ds.properties ?? {}).length });
    } catch (err) {
      const error = errorOf(err);
      steps.push({ step: "access", ok: false, ms: elapsed(t), error });
      return { ok: false, steps, error };
    }
    t = performance.now();
    try {
      const { pages, complete } = await this.matching(ds, signal);
      const state = this.cursors ? parseState(await this.cursors.get(this.key)) : null;
      const fresh = !state || !sameId(state.ds, ds.id) || state.f !== fingerprint(this.params.filter);
      let next: number | null;
      let waiting: number | null;
      if (fresh && this.params.start === "now") {
        next = 0;
        waiting = 0;
      } else {
        const members = fresh ? {} : state.members;
        const count = pages.filter((p) => !members[p.id] && !sameId(p.last_edited_by?.id, bot)).length + Object.values(members).filter((m) => m.d === 0).length;
        waiting = count;
        next = Math.min(count, this.params.max_pages);
      }
      steps.push({ step: "new", ok: true, ms: elapsed(t), matching: pages.length, complete, new_items: next, waiting, start: this.params.start, mark: fresh ? null : state.at });
      return { ok: true, steps, new_items: next, waiting };
    } catch (err) {
      const error = errorOf(err);
      steps.push({ step: "new", ok: false, ms: elapsed(t), error });
      return { ok: false, steps, error };
    }
  }

  async dispose(): Promise<void> {
    this.stop.abort();
  }
}
