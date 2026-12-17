// Translating in the web UI: `t(key, params)` against the current language.
// English is the base and holds every key; a text missing in German falls back
// to English, never to an empty field. The language is the stored choice, else
// the browser's, else English; a change fires `locale-changed` on window and
// sets <html lang>.

import { de } from "./de.js";
import { en, type CatalogKey, type MessageKey } from "./en.js";

export type { CatalogKey, MessageKey };
export type Locale = "de" | "en";
export const LOCALES: readonly Locale[] = ["de", "en"];

const CATALOGS: Record<Locale, Partial<Record<CatalogKey, string>>> = { de, en };
const STORAGE_KEY = "ergando.locale";

function isLocale(value: unknown): value is Locale {
  return value === "de" || value === "en";
}

function initialLocale(): Locale {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (isLocale(stored)) return stored;
  } catch {
    // storage unavailable: fall through to the browser
  }
  for (const tag of navigator.languages ?? [navigator.language]) {
    const base = tag.toLowerCase().split("-")[0];
    if (isLocale(base)) return base;
  }
  return "en";
}

let current: Locale = initialLocale();

export function locale(): Locale {
  return current;
}

/** Switches the language, remembers it on this device and tells the shell to draw again. */
export function setLocale(next: Locale): void {
  if (next === current) return;
  current = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // the choice holds for this page only
  }
  document.documentElement.lang = next;
  window.dispatchEvent(new CustomEvent("locale-changed", { detail: next }));
}

function lookup(loc: Locale, key: string): string | undefined {
  return CATALOGS[loc][key as CatalogKey];
}

/** Whether the catalog has a key: for texts named by a code of the server, which an older UI may not know */
export function known(key: string): key is MessageKey {
  return lookup("en", key) !== undefined;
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

/** An amount in US dollars, in the current language's format; amounts under a cent with up to `digits` decimals. */
export function usd(n: number, digits = 4): string {
  const small = n !== 0 && Math.abs(n) < 0.01;
  return new Intl.NumberFormat(current === "de" ? "de-DE" : "en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: small ? digits : 2,
  }).format(n);
}

/** A large number short, in the current language: 3,9 Mio. */
export function compact(n: number): string {
  return new Intl.NumberFormat(current === "de" ? "de-DE" : "en-US", { notation: "compact", maximumFractionDigits: 1 }).format(n);
}

/** A number with one decimal at most, in the current language: 2,6 */
export function dec(n: number): string {
  return new Intl.NumberFormat(current === "de" ? "de-DE" : "en-US", { maximumFractionDigits: 1 }).format(n);
}

/** A share from 0 to 1 as whole percent, in the current language: 90 % */
export function pct(share: number): string {
  return new Intl.NumberFormat(current === "de" ? "de-DE" : "en-US", { style: "percent", maximumFractionDigits: 0 }).format(share);
}

/**
 * The language tag dates are written with: the browser's own when it names a region for the current language, so
 * that a reader in the US reads 12/17/26 and one in the UK 17/12/2026, else de-DE or en-GB. The clock counts 24 hours
 * in every one of them (hourCycle h23).
 */
function dateTag(): string {
  for (const tag of navigator.languages ?? [navigator.language]) {
    const [base, region] = tag.split("-");
    if (base?.toLowerCase() === current && region) return tag;
  }
  return current === "de" ? "de-DE" : "en-GB";
}

/** Date and time, short, in the current language: 17.12.26, 09:30 */
export function dateTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(dateTag(), { dateStyle: "short", timeStyle: "short", hourCycle: "h23" }).format(d);
}

/** The time of day, short, in the current language: 09:30 */
export function shortTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(dateTag(), { timeStyle: "short", hourCycle: "h23" }).format(d);
}

/** The day alone, short, in the current language: 09.12.26 */
export function dateOnly(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(dateTag(), { dateStyle: "short" }).format(d);
}

/** The time of day with seconds, in the current language: 08:58:31 (an event of a run) */
export function clockTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(dateTag(), { timeStyle: "medium", hourCycle: "h23" }).format(d);
}

document.documentElement.lang = current;
