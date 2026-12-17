// The words of GlassKit's month view (glk-month) in the UI's language: the
// overview's month and a schedule trigger's month say them alike.

import { t } from "./i18n/index.js";

/** The labels of a glk-month, as JSON for its `labels` attribute */
export function monthLabels(): string {
  return JSON.stringify({
    prev: t("overview.month_prev"),
    next: t("overview.month_next"),
    prevWeek: t("overview.month_prev_week"),
    nextWeek: t("overview.month_next_week"),
    today: t("overview.month_today"),
    more: t("overview.month_more"),
    items: t("overview.month_items"),
    item: t("overview.month_item"),
    none: t("overview.month_none"),
    before: t("overview.month_before"),
    after: t("overview.month_after"),
  });
}

/** The day of an instant in the browser's calendar, as glk-month keys its items: 2026-12-07 */
export function localDay(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
