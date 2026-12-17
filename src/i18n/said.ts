// Texts the server says later, to whoever asks: a key of the
// server's catalog with its params, put into words when an answer goes out, in
// the caller's language. A source's or provider's error lives in memory for as
// long as the source or provider does, and every caller reads it in the
// language of their UI or client. The server log and stored run data stay
// German (say("de", …)).

import { t, type Locale, type MessageKey } from "./index.js";

/** A param of a Said: a number, or a text to say itself (a reason inside a reason) */
export type SaidParam = number | Text;

/** A text to say later: a catalog key and its params */
export interface Said {
  readonly key: MessageKey;
  readonly params?: Readonly<Record<string, SaidParam>>;
}

/** What the server says: a Said, words from elsewhere (a mail server, a driver) passed on as they came, or several of them */
export type Text = string | Said | readonly Text[];

export function said(key: MessageKey, params?: Readonly<Record<string, SaidParam>>): Said {
  return params ? { key, params } : { key };
}

export function isSaid(value: unknown): value is Said {
  return typeof value === "object" && value !== null && !Array.isArray(value) && typeof (value as { key?: unknown }).key === "string";
}

/** A text in words, in the language asked for; several texts are joined with "; " */
export function say(locale: Locale, text: Text): string {
  if (typeof text === "string") return text;
  if (isSaid(text)) {
    const params: Record<string, string | number> = {};
    for (const [name, value] of Object.entries(text.params ?? {})) params[name] = typeof value === "number" ? value : say(locale, value);
    return t(locale, text.key, params);
  }
  return (text as readonly Text[]).map((x) => say(locale, x)).join("; ");
}

/** Whether two texts say the same (for "did the error change?") */
export function sameText(a: Text | undefined, b: Text | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** An error whose words reach the caller in their language; its message (the server log, stored run data) is German */
export class SaidError extends Error {
  constructor(
    readonly said: Said,
    options?: ErrorOptions,
  ) {
    super(say("de", said), options);
    this.name = "SaidError";
  }
}

/** What an error says: its Said where it carries one (a SaidError, or another error with a `said`), else its message */
export function textOf(err: unknown): Text {
  const s = (err as { said?: unknown } | null | undefined)?.said;
  if (isSaid(s)) return s;
  return err instanceof Error ? err.message : String(err);
}

/** An error in the caller's words */
export function reasonOf(locale: Locale, err: unknown): string {
  return say(locale, textOf(err));
}
