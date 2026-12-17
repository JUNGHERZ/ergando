// Schedules as a trigger plugin: a source of kind `cron` yields
// one item each time its cron expression comes due, in its time zone (default
// Europe/Berlin), computed with `croner`. The loop polls, so an item arrives
// within one poll interval after its time.
//
// - A new schedule starts now: nothing is fetched up from before it existed.
// - Occurrences missed while Ergando was down become one item, the latest,
//   with the number missed in its meta: no flood after a restart. So does
//   every pass: a schedule faster than the poll interval makes one item per
//   pass, and the planned runs (agents.month, system.metrics) count it so.
// - The item ID holds the scheduled time, so an agent takes each occurrence
//   once even if it is collected twice.
// - The last occurrence handed out is kept per source in `cursors`, set once
//   the item is in the inbox.

import { Cron } from "croner";
import { MongoServerError, type Collection, type Db } from "mongodb";
import { itemId } from "../core/ids.js";
import { said, type Text } from "../i18n/said.js";
import { elapsed, type IncomingItem, type SourceMark, type SourceSpec, type SourceTestResult, type TestStep, type TriggerSource } from "./types.js";

interface CursorDoc {
  _id: string;
  value: string;
  updated_at: string;
}

/** Positions of the trigger plugins that survive a restart, e.g. a schedule's last occurrence. */
export class CursorStore {
  constructor(private readonly db: Db) {}

  private get col(): Collection<CursorDoc> {
    return this.db.collection<CursorDoc>("cursors");
  }

  async get(key: string): Promise<string | null> {
    return (await this.col.findOne({ _id: key }))?.value ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    await this.col.updateOne({ _id: key }, { $set: { value, updated_at: new Date().toISOString() } }, { upsert: true });
  }

  /** Whether any key begins with `prefix` (e.g. any mark of a mailbox, whatever its folder) */
  async anyWithPrefix(prefix: string): Promise<boolean> {
    const pattern = `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`;
    return (await this.col.findOne({ _id: { $regex: pattern } }, { projection: { _id: 1 } })) !== null;
  }

  /**
   * Sets the value only while it is still `expected` (null: while there is none):
   * a pass does not write back over a mark someone changed in the meantime.
   * Returns whether it wrote.
   */
  async replace(key: string, expected: string | null, value: string): Promise<boolean> {
    const updated_at = new Date().toISOString();
    if (expected === null) {
      try {
        await this.col.insertOne({ _id: key, value, updated_at } as CursorDoc);
        return true;
      } catch (err) {
        if (err instanceof MongoServerError && err.code === 11000) return false;
        throw err;
      }
    }
    const res = await this.col.updateOne({ _id: key, value: expected }, { $set: { value, updated_at } });
    return res.matchedCount === 1;
  }
}

/** At most this many occurrences are walked through after a long downtime. */
const MAX_STEPS = 100_000;

/** The local date and time of an occurrence, as a German calendar writes it in the schedule's zone: 01.03.27, 09:00 */
const subjectTimes = new Map<string, Intl.DateTimeFormat>();
function localTime(at: Date, timezone: string): string {
  let format = subjectTimes.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat("de-DE", { timeZone: timezone, dateStyle: "short", timeStyle: "short" });
    subjectTimes.set(timezone, format);
  }
  return format.format(at);
}

/**
 * The item a schedule hands out for an occurrence: from cron:<source>, in the folder cron, unseen, without
 * attachments, the subject naming the source and the local time, the ID holding the scheduled time. A trigger's
 * match sees this; agents.month and system.metrics judge the runs a schedule will start by the same item.
 */
export function cronItem(source: string, due: Date, opts: { schedule: string; timezone: string; text?: string; missed?: number }): IncomingItem {
  const scheduled = due.toISOString();
  return {
    source,
    kind: "cron",
    id: itemId("cron", source, scheduled),
    folder: "cron",
    payload: {
      from: `cron:${source}`,
      to: [],
      subject: `Zeitplan ${source}: ${localTime(due, opts.timezone)}`,
      date: scheduled,
      bodyText: opts.text ?? "",
      seen: false,
      attachments: [],
      meta: {
        schedule: opts.schedule,
        timezone: opts.timezone,
        scheduled_for: scheduled,
        ...(opts.missed ? { missed: String(opts.missed) } : {}),
      },
    },
  };
}

export class CronTrigger implements TriggerSource {
  readonly kind = "cron";
  readonly description: Text;
  private readonly cron: Cron;
  /** The occurrence collected and not yet in the inbox, and the position it was collected from */
  private pending: string | null = null;
  private read: string | null = null;
  private readonly schedule: string;
  private readonly timezone: string;
  private readonly text: string;

  constructor(
    readonly name: string,
    params: SourceSpec["params"],
    private readonly cursors: CursorStore,
    private readonly now: () => Date = () => new Date(),
    /** The source's creation time: a schedule created anew under the same name starts now */
    private readonly since?: string,
  ) {
    this.schedule = String(params.schedule);
    this.timezone = typeof params.timezone === "string" ? params.timezone : "Europe/Berlin";
    this.text = typeof params.text === "string" ? params.text : "";
    this.cron = new Cron(this.schedule, { timezone: this.timezone, paused: true });
    this.description = said("source.desc.cron", { schedule: this.schedule, timezone: this.timezone });
  }

  private get key(): string {
    return this.since ? `cron:${this.name}:${this.since}` : `cron:${this.name}`;
  }

  /** The latest occurrence due after `cursor` up to `now`, and how many before it were missed */
  private dueSince(cursor: string, now: Date): { due: Date | null; missed: number } {
    let due: Date | null = null;
    let missed = 0;
    let next = this.cron.nextRun(new Date(cursor));
    for (let i = 0; next !== null && next.getTime() <= now.getTime() && i < MAX_STEPS; i++) {
      if (due !== null) missed++;
      due = next;
      next = this.cron.nextRun(next);
    }
    return { due, missed };
  }

  async collect(): Promise<IncomingItem[]> {
    const now = this.now();
    const cursor = await this.cursors.get(this.key);
    if (cursor === null) {
      // New schedule: it starts now (another core process that started it at the same moment keeps its start)
      await this.cursors.replace(this.key, null, now.toISOString());
      return [];
    }
    const { due, missed } = this.dueSince(cursor, now);
    if (due === null) return [];
    // The position moves once the item is in the inbox (commit): a crash before loses no occurrence
    this.pending = due.toISOString();
    this.read = cursor;
    return [cronItem(this.name, due, { schedule: this.schedule, timezone: this.timezone, text: this.text, missed })];
  }

  async commit(): Promise<void> {
    if (this.pending === null) return;
    // Only from where it was read: two core processes that collected the same occurrence put one item into
    // the inbox, and a slower one never moves the position back behind what the other wrote since
    await this.cursors.replace(this.key, this.read, this.pending);
    this.pending = null;
    this.read = null;
  }

  /** Its position (the last occurrence handed out, or when it began) and the next time after now */
  async mark(): Promise<SourceMark | null> {
    const cursor = await this.cursors.get(this.key);
    if (cursor === null) return null;
    const next = this.cron.nextRun(this.now());
    return { kind: "schedule", position: cursor, next: next ? next.toISOString() : null, timezone: this.timezone };
  }

  /** The expression and its next time, then what the next pass would hand out; the position stays */
  async test(): Promise<SourceTestResult> {
    const steps: TestStep[] = [];
    let start = performance.now();
    const now = this.now();
    const next = this.cron.nextRun(now);
    if (next === null) {
      const error = said("source.cron_never", { schedule: this.schedule });
      steps.push({ step: "schedule", ok: false, ms: elapsed(start), error, schedule: this.schedule, timezone: this.timezone, next: null });
      return { ok: false, steps, error };
    }
    steps.push({ step: "schedule", ok: true, ms: elapsed(start), schedule: this.schedule, timezone: this.timezone, next: next.toISOString() });
    start = performance.now();
    const cursor = await this.cursors.get(this.key);
    // A new schedule starts with its first pass: nothing from before it comes
    const { due, missed } = cursor === null ? { due: null, missed: 0 } : this.dueSince(cursor, now);
    const fresh = due === null ? 0 : 1;
    steps.push({ step: "new", ok: true, ms: elapsed(start), new_items: fresh, position: cursor, ...(due ? { due: due.toISOString() } : {}), ...(missed > 0 ? { missed } : {}) });
    return { ok: true, steps, new_items: fresh };
  }

  async dispose(): Promise<void> {
    this.cron.stop();
  }
}
