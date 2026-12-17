// Translating on the server: `t(locale, key, params)` for the hints of API and
// MCP errors. Three rules keep it small: English is the base
// and holds every key (the compiler enforces that for German), placeholders
// are `{name}`, and plurals go through `count` with the endings `_one`/`_other`.

import { de } from "./de.js";
import { en, type CatalogKey, type MessageKey } from "./en.js";
import { BASE_LOCALE, type Locale } from "./locales.js";

export { LOCALES, BASE_LOCALE, isLocale, negotiate, type Locale } from "./locales.js";
export type { CatalogKey, MessageKey };

const CATALOGS: Record<Locale, Partial<Record<CatalogKey, string>>> = { de, en };

function lookup(locale: Locale, key: string): string | undefined {
  return CATALOGS[locale]?.[key as CatalogKey] ?? undefined;
}

function fill(template: string, params?: Readonly<Record<string, string | number>>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

/** The text for a key; missing in the wanted language, it answers in English. */
export function t(locale: Locale, key: MessageKey, params?: Readonly<Record<string, string | number>>): string {
  let wanted: string = key;
  const count = params?.["count"];
  if (typeof count === "number") {
    const suffixed = `${key}${count === 1 ? "_one" : "_other"}`;
    if (lookup(locale, suffixed) ?? lookup(BASE_LOCALE, suffixed)) wanted = suffixed;
  }
  const text = lookup(locale, wanted) ?? lookup(BASE_LOCALE, wanted);
  return fill(text ?? wanted, params);
}
