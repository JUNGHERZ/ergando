// The database's clock: with several core processes, a lease or a
// sign of life one process writes is compared by another with its own "now".
// Hosts whose clocks are apart by more than a lease's margin would count a run
// another process works on as gone, a beat of a moment ago as old, and the
// last place of a limit as free. So every process goes by one clock, the
// database's: it measures the offset of its own clock from it when it starts
// and with every beat (the command hello and its localTime, corrected by half
// the round trip), and takes the times of leases, signs of life and claims
// from the database time it measured last and the monotonic time passed since
// (a step of the host's clock in between changes nothing).
//
// An offset from 2 s on is said in the log and in /health (clock_skew); from
// 15 s on the process does not start, and one that gets there while it runs
// takes no new runs, leases or deliveries until the offset is below again.
// What still goes by the host's clock (a schedule's due times, the times in a
// run's log) is right only with NTP (or chrony) on every host.

import type { MongoClient } from "mongodb";

/** From this offset on it is said in the log and in /health */
export const CLOCK_WARN_MS = 2_000;
/** From this offset on a process does not start, and one that runs takes no new runs, leases or deliveries */
export const CLOCK_BLOCK_MS = 15_000;
/** A measurement whose round trip took longer says too little about the moment: the one before stays */
const MAX_ROUND_TRIP_MS = 1_000;
/** Measurements come at most this often (the beats of several tenants share them) */
const MEASURE_EVERY_MS = 5_000;

/** ok: below 2 s; skewed: from 2 s on (said); blocked: from 15 s on (no new runs, leases or deliveries) */
export type ClockState = "ok" | "skewed" | "blocked";

export interface ClockReading {
  /** This process's clock minus the database's, in ms: positive when this one runs ahead */
  skewMs: number;
  /** The round trip of the measurement, in ms */
  roundTripMs: number;
  state: ClockState;
  /** When it was measured, by the database's clock */
  at: string;
}

/** Where the time of the database comes from: by default the server's localTime in the answer to hello */
export type ServerTime = () => Promise<Date>;

export interface DbClockOptions {
  log?: (line: string) => void;
  /** Tests: other limits than 2 s and 15 s */
  warnMs?: number;
  blockMs?: number;
}

/** A run is not taken while this process's clock is too far from the database's */
export class ClockSkewed extends Error {
  constructor(
    readonly runId: string,
    readonly skewMs: number,
  ) {
    super(`Lauf ${runId} wartet: die Uhr dieses Prozesses geht ${seconds(skewMs)} s gegen die der Datenbank ${skewMs > 0 ? "vor" : "nach"}; so nimmt er keine neuen Läufe an`);
    this.name = "ClockSkewed";
  }
}

/** The offset in seconds with one decimal, as the log says it (German) */
function seconds(ms: number): string {
  return (Math.round(Math.abs(ms) / 100) / 10).toLocaleString("de-DE");
}

export class DbClock {
  /** The database's time at the last measurement, and the monotonic time then */
  private base: { db: number; mono: number } | null = null;
  private reading: ClockReading | null = null;
  /** The monotonic time of the last measurement that counted */
  private measuredAt = -Infinity;
  private pending: Promise<ClockReading | null> | null = null;
  private readonly serverTime: ServerTime;

  constructor(
    source: MongoClient | ServerTime,
    private readonly opts: DbClockOptions = {},
  ) {
    this.serverTime =
      typeof source === "function"
        ? source
        : async () => {
            const hello = await source.db("admin").command({ hello: 1 });
            const at: unknown = hello.localTime;
            if (!(at instanceof Date)) throw new Error("Die Datenbank nennt ihre Uhrzeit nicht (hello ohne localTime)");
            return at;
          };
  }

  /** The database's time now (ms since 1970): its last measurement and the monotonic time since; the host's clock before the first */
  now(): number {
    return this.base ? Math.floor(this.base.db + (performance.now() - this.base.mono)) : Date.now();
  }

  date(): Date {
    return new Date(this.now());
  }

  iso(): string {
    return this.date().toISOString();
  }

  /** The last measurement; null before the first */
  last(): ClockReading | null {
    return this.reading;
  }

  /** From 15 s on: no new runs, leases or deliveries */
  blocked(): boolean {
    return this.reading?.state === "blocked";
  }

  /**
   * Measures the offset anew (at the start and with every beat): at most every 5 s unless `force`, one at a time. A
   * measurement that fails throws, and the last one stays
   */
  measure(force = false): Promise<ClockReading | null> {
    if (this.pending) return this.pending;
    if (!force && this.reading && performance.now() - this.measuredAt < MEASURE_EVERY_MS) return Promise.resolve(this.reading);
    const pending = this.take().finally(() => {
      if (this.pending === pending) this.pending = null;
    });
    this.pending = pending;
    return pending;
  }

  /**
   * At the start: from 15 s on the process does not start, with a message that says why and what helps;
   * from 2 s on it is said in the log
   */
  refuseSkewedStart(): void {
    const r = this.reading;
    if (r?.state !== "blocked") return;
    const block = this.opts.blockMs ?? CLOCK_BLOCK_MS;
    throw new Error(
      `Die Uhr dieses Hosts geht ${seconds(r.skewMs)} s gegen die der Datenbank ${r.skewMs > 0 ? "vor" : "nach"}. ` +
        `Ab ${seconds(block)} s startet Ergando nicht: Leases und Lebenszeichen mehrerer Core-Prozesse, Tagesgrenzen und Zeitpläne stimmten sonst nicht. ` +
        "NTP (etwa chrony) auf diesem Host und dem der Datenbank einrichten, dann neu starten.",
    );
  }

  private async take(): Promise<ClockReading | null> {
    const mono0 = performance.now();
    const wall0 = Date.now();
    const server = (await this.serverTime()).getTime();
    const mono1 = performance.now();
    const wall1 = Date.now();
    const roundTrip = mono1 - mono0;
    // An answer that took long (a busy database, a stalled event loop) says too little; the very first counts all the same
    if (roundTrip > MAX_ROUND_TRIP_MS && this.base) return this.reading;
    // The server read its clock somewhere within the round trip: in its middle, at worst half of it off
    this.base = { db: server, mono: (mono0 + mono1) / 2 };
    this.measuredAt = mono1;
    const skewMs = Math.round((wall0 + wall1) / 2 - server);
    const before = this.reading?.state ?? "ok";
    const reading: ClockReading = { skewMs, roundTripMs: Math.round(roundTrip), state: this.stateOf(skewMs), at: new Date(server).toISOString() };
    this.reading = reading;
    if (reading.state !== before) this.tell(before, reading);
    return reading;
  }

  private stateOf(skewMs: number): ClockState {
    const off = Math.abs(skewMs);
    if (off >= (this.opts.blockMs ?? CLOCK_BLOCK_MS)) return "blocked";
    if (off >= (this.opts.warnMs ?? CLOCK_WARN_MS)) return "skewed";
    return "ok";
  }

  /** Said once when the state changes, not with every beat; the log stays German like the daemon's other lines */
  private tell(before: ClockState, r: ClockReading): void {
    const log = this.opts.log;
    if (!log) return;
    const off = `${seconds(r.skewMs)} s`;
    const way = r.skewMs > 0 ? "vor" : "nach";
    const block = `${seconds(this.opts.blockMs ?? CLOCK_BLOCK_MS)} s`;
    if (r.state === "blocked") {
      log(`⛔ Uhrversatz ${off}: die Uhr dieses Hosts geht gegen die der Datenbank ${way}. Ab ${block} nimmt dieser Core keine neuen Läufe, Leases und Zustellungen an, bis der Versatz wieder darunter liegt; NTP (etwa chrony) einrichten`);
    } else if (r.state === "skewed") {
      log(
        before === "blocked"
          ? `✓ Uhrversatz wieder ${off} (unter ${block}): dieser Core nimmt wieder Läufe, Leases und Zustellungen an; die Uhr geht noch ${way}, NTP (etwa chrony) einrichten`
          : `⚠️  Uhrversatz ${off}: die Uhr dieses Hosts geht gegen die der Datenbank ${way}. Leases und Lebenszeichen rechnet Ergando nach der Uhr der Datenbank; NTP (etwa chrony) auf jedem Host einrichten, ab ${block} nimmt dieser Core keine neuen Läufe, Leases und Zustellungen mehr an`,
      );
    } else {
      log(`✓ Uhrversatz wieder ${off}: die Uhr dieses Hosts stimmt mit der der Datenbank überein${before === "blocked" ? "; dieser Core nimmt wieder Läufe, Leases und Zustellungen an" : ""}`);
    }
  }
}
