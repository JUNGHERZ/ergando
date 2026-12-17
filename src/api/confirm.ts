// Two-step deletes: the first call returns a preview and
// a confirm_token, the second call with that token deletes. The token is an
// HMAC over operation, target, the target's state and expiry with a key that
// lives only in this process, so it cannot be forged and dies with a restart.
// It holds once, and only for the state the preview showed: a target changed
// or created anew in between needs a new preview.
//
// With several core processes on one database the preview and the
// delete may reach different processes: the daemon's runtime then uses
// SharedConfirm, whose key all processes read from the database (made once,
// like the OAuth signing key) and whose used tokens are kept there until they
// would have expired, so a token holds once over all of them. Its expiry goes
// by the database's clock, and a used token is kept ten minutes beyond it:
// the database deletes it by its own clock, and a process whose
// clock lags behind must still find it used.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { MongoServerError, type Collection, type Db } from "mongodb";
import type { DbClock } from "../core/db-clock.js";

const KEY = randomBytes(32);
export const CONFIRM_MINUTES = 5;
/** A used token is kept this long beyond its expiry: longer than any offset between two clocks may be */
export const USED_KEEP_MS = 10 * 60_000;
/** Tokens already used, until they would have expired anyway */
const used = new Map<string, number>();

function macWith(key: Buffer, operation: string, target: string, state: string, expires: number): string {
  return createHmac("sha256", key).update(`${operation}\u0000${target}\u0000${state}\u0000${expires}`).digest("base64url");
}

function mac(operation: string, target: string, state: string, expires: number): string {
  return macWith(KEY, operation, target, state, expires);
}

/** `state` names what the preview showed, e.g. the version or `updated_at` of the target. */
export function confirmToken(operation: string, target: string, state = "", now = Date.now()): string {
  const expires = now + CONFIRM_MINUTES * 60_000;
  return `${expires}.${mac(operation, target, state, expires)}`;
}

/** `<expiry in ms>.<mac>` exactly: no sign, no exponent, nothing after the MAC */
const TOKEN_FORM = /^(\d{1,16})\.([A-Za-z0-9_-]{43})$/;

export function confirmValid(operation: string, target: string, token: string, state = "", now = Date.now()): boolean {
  const form = TOKEN_FORM.exec(token);
  if (!form) return false;
  const expires = Number(form[1]);
  const given = form[2] ?? "";
  // Used tokens are known by their MAC, so another spelling of the same expiry is no new token
  if (expires < now || used.has(given)) return false;
  const expected = Buffer.from(mac(operation, target, state, expires));
  const actual = Buffer.from(given);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Checks the token and uses it up: a second call with it is refused. */
export function confirmConsume(operation: string, target: string, token: string, state = "", now = Date.now()): boolean {
  if (!confirmValid(operation, target, token, state, now)) return false;
  for (const [m, expires] of used) if (expires < now) used.delete(m);
  const form = TOKEN_FORM.exec(token);
  used.set(form?.[2] ?? token, Number(form?.[1] ?? 0));
  return true;
}

/** What the operations ask for a two-step delete: a token for the preview, and the token used up by the delete */
export interface Confirmer {
  token(operation: string, target: string, state?: string): string;
  consume(operation: string, target: string, token: string, state?: string): Promise<boolean>;
}

/** The tokens of this process alone (the CLI, tests): its key and used tokens live in its memory */
export const localConfirmer: Confirmer = {
  token: (operation, target, state = "") => confirmToken(operation, target, state),
  consume: async (operation, target, token, state = "") => confirmConsume(operation, target, token, state),
};

interface ConfirmDoc {
  _id: string;
  key?: string;
  expires_at?: Date;
}

/** The tokens of every core process on one database: one key, and a token used in one is used in all */
export class SharedConfirm implements Confirmer {
  private constructor(
    private readonly key: Buffer,
    private readonly col: Collection<ConfirmDoc>,
    private readonly clock: Pick<DbClock, "now"> | null,
  ) {}

  /** Reads the installation's key, made once by whichever process came first; `clock`: the database's */
  static async open(db: Db, clock?: Pick<DbClock, "now">): Promise<SharedConfirm> {
    const col = db.collection<ConfirmDoc>("confirm_tokens");
    // A used token is kept until ten minutes after it would have expired anyway
    await col.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 });
    try {
      await col.updateOne({ _id: "key" }, { $setOnInsert: { key: randomBytes(32).toString("base64") } }, { upsert: true });
    } catch (err) {
      // Two processes started at the same moment: the other one made it
      if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
    }
    const doc = await col.findOne({ _id: "key" });
    if (!doc?.key) throw new Error("Kein Schlüssel für Bestätigungen in der Datenbank");
    return new SharedConfirm(Buffer.from(doc.key, "base64"), col, clock ?? null);
  }

  /** The database's time, so that a token one process made expires for every other at the same moment */
  private now(): number {
    return this.clock ? this.clock.now() : Date.now();
  }

  token(operation: string, target: string, state = "", now = this.now()): string {
    const expires = now + CONFIRM_MINUTES * 60_000;
    return `${expires}.${macWith(this.key, operation, target, state, expires)}`;
  }

  async consume(operation: string, target: string, token: string, state = "", now = this.now()): Promise<boolean> {
    const form = TOKEN_FORM.exec(token);
    if (!form) return false;
    const expires = Number(form[1]);
    const given = form[2] ?? "";
    if (expires < now) return false;
    const expected = Buffer.from(macWith(this.key, operation, target, state, expires));
    const actual = Buffer.from(given);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return false;
    // Used once over every process: the first to note it wins (known by its MAC, as above). Kept beyond its expiry,
    // since the database deletes it by its own clock
    try {
      await this.col.insertOne({ _id: `used:${given}`, expires_at: new Date(expires + USED_KEEP_MS) });
      return true;
    } catch (err) {
      if (err instanceof MongoServerError && err.code === 11000) return false;
      throw err;
    }
  }
}
