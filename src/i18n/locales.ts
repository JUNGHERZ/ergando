// Which languages exist and how one is chosen, without catalogs, so that any
// module can load this file without a cycle. English is the base: every key
// exists there, and a missing translation answers in English instead of an
// empty field (see index.ts). Same rules as the web UI.

export const LOCALES = ["de", "en"] as const;
export type Locale = (typeof LOCALES)[number];

/** The language in which every key exists. */
export const BASE_LOCALE: Locale = "en";

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && (LOCALES as readonly string[]).includes(value);
}

/**
 * Reads `Accept-Language`: "de-AT,de;q=0.9,en;q=0.8" → `de`. Only the language
 * part counts; without a usable entry the fallback stays.
 */
export function negotiate(header: string | undefined, fallback: Locale = BASE_LOCALE): Locale {
  if (!header) return fallback;
  const wanted = header
    .split(",")
    .map((part) => {
      const [tag = "", ...rest] = part.trim().split(";");
      const q = rest.find((r) => r.trim().startsWith("q="));
      const quality = q ? Number.parseFloat(q.trim().slice(2)) : 1;
      return { tag: tag.trim().toLowerCase(), quality: Number.isFinite(quality) ? quality : 0 };
    })
    .filter((entry) => entry.tag && entry.quality > 0)
    .sort((a, b) => b.quality - a.quality);
  for (const { tag } of wanted) {
    if (tag === "*") return fallback;
    const primary = tag.split("-")[0] ?? "";
    if (isLocale(primary)) return primary;
  }
  return fallback;
}
