// A schedule in words ("Jeden Montag um 07:00 Europe/Berlin · Cron 0 7 * * 1"):
// the common five-field cron expressions —
// daily, on weekdays, monthly, every n minutes or hours — in the language of
// the page; anything else stays the expression itself (null here).

import { locale, t } from "./i18n/index.js";

const NUM = /^\d+$/;

function two(n: number): string {
  return String(n).padStart(2, "0");
}

/** A weekday 0–7 (0 and 7 Sunday) by name, in the page's language */
function weekday(n: number): string {
  // 4 January 1970 was a Sunday
  return new Intl.DateTimeFormat(locale(), { weekday: "long", timeZone: "UTC" }).format(new Date(Date.UTC(1970, 0, 4 + (n % 7))));
}

/** The weekdays of a cron field ("1", "1-5", "1,3,5"), in words, or null */
function days(field: string): { one?: string; many?: string } | null {
  if (NUM.test(field)) return Number(field) <= 7 ? { one: weekday(Number(field)) } : null;
  const range = /^(\d)-(\d)$/.exec(field);
  if (range) return { many: t("cron.range", { from: weekday(Number(range[1])), to: weekday(Number(range[2])) }) };
  if (/^\d(,\d)+$/.test(field)) {
    const names = field.split(",").map((d) => weekday(Number(d)));
    return { many: new Intl.ListFormat(locale(), { style: "long", type: "conjunction" }).format(names) };
  }
  return null;
}

/** A cron expression in words, or null when it is not one of the common forms */
export function cronWords(expr: string): string | null {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return null;
  const [min, hour, dom, mon, dow] = f as [string, string, string, string, string];
  if (mon !== "*") return null;
  // Every n minutes, every hour, every n hours
  const everyMin = /^\*\/(\d+)$/.exec(min);
  if (everyMin && hour === "*" && dom === "*" && dow === "*") return t("cron.minutes", { n: Number(everyMin[1]) });
  if (NUM.test(min) && hour === "*" && dom === "*" && dow === "*") return t("cron.hourly", { m: Number(min) });
  const everyHour = /^\*\/(\d+)$/.exec(hour);
  if (NUM.test(min) && everyHour && dom === "*" && dow === "*") return t("cron.hours", { n: Number(everyHour[1]), m: Number(min) });
  if (!NUM.test(min) || !NUM.test(hour)) return null;
  const time = `${two(Number(hour))}:${two(Number(min))}`;
  if (dom === "*" && dow === "*") return t("cron.daily", { time });
  if (dom === "*") {
    const d = days(dow);
    if (!d) return null;
    return d.one ? t("cron.weekly", { day: d.one, time }) : t("cron.days", { days: d.many ?? "", time });
  }
  if (NUM.test(dom) && dow === "*") return t("cron.monthly", { day: Number(dom), time });
  return null;
}
