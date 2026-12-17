// Translating in the remote CLI: `t(key, params)` against the
// language chosen once per call. The rules are those of the server and the web
// UI: English is the base and holds every key (the compiler enforces that for
// German), placeholders are `{name}`, plurals go through `count` with the
// endings `_one`/`_other`. The descriptions of operations come from the
// server's catalog and stay English; everything the CLI says itself is here.

import { de } from "./de.js";
import { en, type CatalogKey, type MessageKey } from "./en.js";

export type { CatalogKey, MessageKey };
export type Locale = "de" | "en";
export const LOCALES: readonly Locale[] = ["de", "en"];

const CATALOGS: Record<Locale, Partial<Record<CatalogKey, string>>> = { de, en };
let current: Locale = "en";

export function isLocale(value: unknown): value is Locale {
  return value === "de" || value === "en";
}

/**
 * The language of this call: `--lang de|en` first, else the POSIX locale
 * (LC_ALL over LC_MESSAGES over LANG, the first one set; de… is German),
 * else English. Null for a `--lang` that names neither language.
 */
export function pickLocale(flag: string | undefined, env: Readonly<Record<string, string | undefined>>): Locale | null {
  if (flag !== undefined) {
    const base = flag.trim().toLowerCase().split(/[-_.]/)[0];
    return isLocale(base) ? base : null;
  }
  const posix = env.LC_ALL || env.LC_MESSAGES || env.LANG || "";
  return posix.trim().toLowerCase().startsWith("de") ? "de" : "en";
}

export function setLocale(next: Locale): void {
  current = next;
}

export function locale(): Locale {
  return current;
}

function lookup(loc: Locale, key: string): string | undefined {
  return CATALOGS[loc][key as CatalogKey];
}

/** The text for a key; missing in the current language, it answers in English. */
export function t(key: MessageKey, params?: Readonly<Record<string, string | number>>): string {
  let wanted: string = key;
  const count = params?.["count"];
  if (typeof count === "number") {
    const suffixed = `${key}${new Intl.PluralRules(current).select(count) === "one" ? "_one" : "_other"}`;
    if (lookup(current, suffixed) ?? lookup("en", suffixed)) wanted = suffixed;
  }
  const text = lookup(current, wanted) ?? lookup("en", wanted) ?? wanted;
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (match, name: string) => (params[name] === undefined ? match : String(params[name])));
}

/** A number in the current language's format. */
export function num(n: number): string {
  return n.toLocaleString(current === "de" ? "de-DE" : "en-US");
}
