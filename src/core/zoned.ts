/**
 * Calendar instants in a time zone: local midnight of a day, the
 * start of an ISO week, of a month and of an hour, as UTC instants, for figures
 * that go by the caller's calendar (system.metrics). The zone is an IANA name
 * the runtime knows; daylight saving time is honoured: of an hour the clocks go
 * through twice the first, and a time they jump over (Santiago and Havana jump
 * at midnight) begins where they jump.
 */

interface Parts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 1 Monday … 7 Sunday */
  weekday: number;
}

const formats = new Map<string, Intl.DateTimeFormat>();
const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

function format(tz: string): Intl.DateTimeFormat {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      weekday: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formats.set(tz, f);
  }
  return f;
}

/** The wall clock of an instant in a zone */
export function zonedParts(instant: number, tz: string): Parts {
  const p = Object.fromEntries(format(tz).formatToParts(instant).map((x) => [x.type, x.value]));
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour) % 24,
    minute: Number(p.minute),
    second: Number(p.second),
    weekday: WEEKDAYS[p.weekday ?? "Mon"] ?? 1,
  };
}

const DAY_MS = 86_400_000;

/** Date.UTC for every year: Date.UTC reads the years 0–99 as 1900–1999. Months, days and hours may run over. */
function utc(year: number, monthIndex: number, day: number, hour = 0, minute = 0, second = 0): number {
  const d = new Date(0);
  d.setUTCFullYear(year, monthIndex, day);
  d.setUTCHours(hour, minute, second, 0);
  return d.getTime();
}

/** How far the zone's wall clock is ahead of UTC at an instant, in milliseconds */
function offset(instant: number, tz: string): number {
  const p = zonedParts(instant, tz);
  return utc(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(instant / 1000) * 1000;
}

/**
 * The instant a wall-clock time in a zone is (month 1–12; days and hours may run over, as with Date.UTC). Of an
 * hour the clocks go through twice (autumn), the first; a time they jump over (spring, in Santiago and Havana at
 * midnight) begins where they jump, the first instant of the day or hour asked for.
 */
export function zonedInstant(tz: string, year: number, month: number, day: number, hour = 0): number {
  const wall = utc(year, month - 1, day, hour);
  // The offsets the zone has around that time: before and after a change of daylight saving time near it
  const offsets = new Set([offset(wall - DAY_MS, tz), offset(wall + DAY_MS, tz)]);
  for (const o of [...offsets]) offsets.add(offset(wall - o, tz));
  const candidates = [...offsets].map((o) => wall - o).sort((a, b) => a - b);
  // The earliest instant whose wall clock reads as asked
  const exact = candidates.find((at) => at + offset(at, tz) === wall);
  if (exact !== undefined) return exact;
  // None does: the clocks jump over it. The first instant at or after it, where they jump
  return firstReading(wall, candidates[0]!, candidates[candidates.length - 1]!, tz);
}

/** The first instant, to the second, whose wall clock reads `wall` or later; `lo` reads earlier, `hi` not */
function firstReading(wall: number, lo: number, hi: number, tz: string): number {
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
    if (mid + offset(mid, tz) >= wall) hi = mid;
    else lo = mid;
  }
  return hi;
}

/** Local midnight of the day an instant falls on */
export function startOfZonedDay(instant: number, tz: string): number {
  const p = zonedParts(instant, tz);
  return zonedInstant(tz, p.year, p.month, p.day);
}

/** Local midnight of the Monday of the ISO week an instant falls in */
export function startOfZonedWeek(instant: number, tz: string): number {
  const p = zonedParts(instant, tz);
  return zonedInstant(tz, p.year, p.month, p.day - (p.weekday - 1));
}

/** The start of the local hour an instant falls in, `back` hours before */
export function startOfZonedHour(instant: number, tz: string, back = 0): number {
  const p = zonedParts(instant, tz);
  return zonedInstant(tz, p.year, p.month, p.day, p.hour) - back * 3_600_000;
}

/** The ISO week (2026-W50) an instant falls in, by the zone's calendar, as MongoDB's %G-W%V names it */
export function zonedIsoWeek(instant: number, tz: string): string {
  const p = zonedParts(instant, tz);
  // The Thursday of its week decides the year
  const day = utc(p.year, p.month - 1, p.day);
  const thursday = new Date(day + (4 - p.weekday) * DAY_MS);
  const year = thursday.getUTCFullYear();
  const first = utc(year, 0, 1);
  const week = Math.floor((thursday.getTime() - first) / (7 * DAY_MS)) + 1;
  return `${year}-W${String(week).padStart(2, "0")}`;
}

/**
 * The last `count` ISO weeks up to the one an instant falls in, oldest first: each week's local Monday midnight and
 * its key (2026-W50). The Mondays come from the calendar, not by 7 × 24 hours back: a change of daylight saving time
 * in between moves no week's start.
 */
export function zonedWeeks(instant: number, tz: string, count: number): Array<{ start: number; key: string }> {
  const p = zonedParts(startOfZonedWeek(instant, tz), tz);
  return Array.from({ length: count }, (_, i) => {
    const start = zonedInstant(tz, p.year, p.month, p.day - 7 * (count - 1 - i));
    // Noon of the Monday names the week, whatever its midnight did
    return { start, key: zonedIsoWeek(start + DAY_MS / 2, tz) };
  });
}

/** The month (YYYY-MM) an instant falls in */
export function zonedMonth(instant: number, tz: string): string {
  const p = zonedParts(instant, tz);
  return `${p.year}-${String(p.month).padStart(2, "0")}`;
}

/** A month YYYY-MM as the instants of its first local midnight and of the next month's */
export function zonedMonthRange(month: string, tz: string): { from: number; to: number } {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return { from: zonedInstant(tz, y, m, 1), to: zonedInstant(tz, y, m + 1, 1) };
}
