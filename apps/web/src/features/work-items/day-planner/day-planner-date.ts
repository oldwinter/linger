import { formatLocale } from "@/i18n/language";

const dateFormatters = new Map<string, Intl.DateTimeFormat>();

function dateFormatter(locale: string) {
  let formatter = dateFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      day: "numeric",
      month: "short",
      timeZone: "UTC",
      year: "numeric",
    });
    dateFormatters.set(locale, formatter);
  }
  return formatter;
}

/** A saved day is a calendar date, so UTC keeps it on that date in every zone. */
export function formatPlanDate(value: string, locale: string = formatLocale()) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return value;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return value;
  if (new Date(parsed).toISOString().slice(0, 10) !== value) return value;
  return dateFormatter(locale).format(parsed);
}
