import { commonMessages } from "@/i18n/common.messages";
import { formatLocale, type Translation } from "@/i18n/language";

export const APP_LOCALE = "en-US";

const DEFAULT_DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  dateStyle: "medium",
  timeStyle: "short",
};
const SHORT_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  timeStyle: "short",
};
const defaultDateTimeFormatters = new Map<string, Intl.DateTimeFormat>();
const shortTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function defaultDateTimeFormatter(locale: string): Intl.DateTimeFormat {
  let formatter = defaultDateTimeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, DEFAULT_DATE_TIME_OPTIONS);
    defaultDateTimeFormatters.set(locale, formatter);
  }
  return formatter;
}

function shortTimeFormatter(locale: string): Intl.DateTimeFormat {
  let formatter = shortTimeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, SHORT_TIME_OPTIONS);
    shortTimeFormatters.set(locale, formatter);
  }
  return formatter;
}

const BARE_NUMERIC_RE = /^-?\d+(?:\.\d+)?$/u;
const ISO_CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s]|$)/u;

function hasRolledCalendarDate(raw: string): boolean {
  const match = ISO_CALENDAR_DATE_RE.exec(raw);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  );
}

function toValidDate(
  value: Date | string | number | null | undefined,
): Date | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      trimmed === "" ||
      BARE_NUMERIC_RE.test(trimmed) ||
      hasRolledCalendarDate(trimmed)
    ) {
      return null;
    }
    const date = new Date(trimmed);
    return Number.isFinite(date.getTime()) ? date : null;
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value : null;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
  }
  return null;
}

/**
 * Parses a timestamp value into a valid `Date`, failing closed (`null`) on
 * empty/whitespace strings, bare numeric strings (`"0"`), non-positive numeric
 * epochs (`<= 0`), or impossible ISO calendar dates (`2026-02-30`).
 */
export function parseValidTimestamp(
  value: Date | string | number | null | undefined,
): Date | null {
  if (typeof value === "number" && (!Number.isFinite(value) || value <= 0)) {
    return null;
  }
  return toValidDate(value);
}

/**
 * Text that is translated passes the locale of the language on screen
 * (`formatLocale()` of `@/i18n/language`); everything else stays in English.
 */
export function dateTimeFormat(
  options?: Intl.DateTimeFormatOptions,
  locale: string = APP_LOCALE,
): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(locale, options);
}

export function formatDateTime(
  value: Date | string | number | null | undefined,
  options?: Intl.DateTimeFormatOptions,
  locale: string = APP_LOCALE,
): string {
  const date = toValidDate(value);
  if (!date) return "";
  const formatter = options
    ? dateTimeFormat(options, locale)
    : defaultDateTimeFormatter(locale);
  return formatter.format(date);
}

export function formatShortTime(
  value: Date | string | number | null | undefined,
  locale: string = APP_LOCALE,
): string {
  const date = toValidDate(value);
  if (!date) return "";
  return shortTimeFormatter(locale).format(date);
}

export interface AdaptiveTimestampOptions {
  readonly locale?: string;
  readonly now?: Date | number;
  readonly seconds?: boolean;
}

/**
 * Formats a timestamp compactly as local clock time on the current local day,
 * adds month and day when crossing a day boundary within the same year, and
 * adds the year when crossing a year boundary. Returns `""` for invalid inputs.
 */
export function formatAdaptiveTimestamp(
  value: Date | string | number | null | undefined,
  options: AdaptiveTimestampOptions = {},
): string {
  const date = parseValidTimestamp(value);
  if (!date) return "";
  const locale = options.locale ?? APP_LOCALE;
  const seconds = options.seconds ?? false;
  const referenceDate =
    options.now !== undefined
      ? (toValidDate(options.now) ?? new Date())
      : new Date();
  const valueDay = dayKey(date);
  const nowDay = dayKey(referenceDate);
  const sameDay = valueDay === nowDay;
  const sameYear = valueDay.slice(0, 4) === nowDay.slice(0, 4);

  if (sameDay) {
    if (seconds) {
      return dateTimeFormat(
        {
          hour: "2-digit",
          hourCycle: "h23",
          minute: "2-digit",
          second: "2-digit",
        },
        locale,
      ).format(date);
    }
    return dateTimeFormat({ timeStyle: "short" }, locale).format(date);
  }

  const dateParts: Intl.DateTimeFormatOptions = sameYear
    ? { day: "numeric", month: "short" }
    : { day: "numeric", month: "short", year: "numeric" };

  if (seconds) {
    return dateTimeFormat(
      {
        ...dateParts,
        hour: "2-digit",
        hourCycle: "h23",
        minute: "2-digit",
        second: "2-digit",
      },
      locale,
    ).format(date);
  }

  return dateTimeFormat(
    {
      ...dateParts,
      hour: "2-digit",
      minute: "2-digit",
    },
    locale,
  ).format(date);
}

/** `YYYY-MM-DD` of the instant in the browser's time zone. Memory, Pocket Notes
 * and the Wiki partition days in the server's local zone; on one machine the
 * two are the same. */
export function dayKey(value: Date): string {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    return "";
  }
  const parts = dateTimeFormat({
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(value);
  const part = (type: string) =>
    parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

const relativeFormatters = new Map<string, Intl.RelativeTimeFormat>();

function relativeFormatter(locale: string) {
  let formatter = relativeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    relativeFormatters.set(locale, formatter);
  }
  return formatter;
}

const relativeUnits = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
] as const;
const RELATIVE_WINDOW_MS = 7 * 86_400_000;

/**
 * Relative timestamp for lists and cards: "2 hours ago" or "in 2 hours" within
 * a week, then "Nov 7", with the year only when it is not this one.
 * A translated surface passes its `translation`; without it the text is
 * English.
 */
export function formatUpdatedAt(
  value: Date | string | number | null | undefined,
  now = Date.now(),
  translation?: Translation,
): string {
  const date = toValidDate(value);
  if (!date) return "—";
  const safeNow =
    typeof now === "number" && Number.isFinite(now) ? now : Date.now();
  const time = date.getTime();
  const locale = translation ? formatLocale(translation.language) : APP_LOCALE;
  const diff = time - safeNow;
  const distance = Math.abs(diff);
  if (distance < 60_000)
    return translation ? translation.t(commonMessages.justNow) : "just now";
  if (distance < RELATIVE_WINDOW_MS) {
    const [unit, size] = relativeUnits.find(([, size]) => distance >= size)!;
    const count = Math.floor(distance / size);
    return relativeFormatter(locale).format(diff < 0 ? -count : count, unit);
  }
  const sameYear =
    new Date(time).getFullYear() === new Date(safeNow).getFullYear();
  return dateTimeFormat(
    {
      day: "numeric",
      month: "short",
      ...(sameYear ? {} : { year: "numeric" }),
    },
    locale,
  ).format(time);
}
