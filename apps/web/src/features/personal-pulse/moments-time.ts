import { dayKey } from "@/lib/date-format";

import type { PersonalMomentsEditionSlot } from "./queries";

export function shiftDayKey(rawDay: string, deltaDays: number): string {
  const parts = rawDay.split("-").map(Number);
  const year = parts[0] ?? new Date().getFullYear();
  const month = (parts[1] ?? 1) - 1;
  const day = parts[2] ?? 1;
  const d = new Date(year, month, day + deltaDays);
  return dayKey(d);
}

function localHourForDate(date: Date, timeZone?: string): number {
  if (!timeZone) {
    return date.getHours();
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    hour: "2-digit",
    hourCycle: "h23",
    timeZone,
  }).formatToParts(date);
  const raw = Number(parts.find((part) => part.type === "hour")?.value);
  return Number.isFinite(raw) ? raw % 24 : date.getHours();
}

export function editionSlotForDate(
  date: Date,
  timeZone?: string,
): PersonalMomentsEditionSlot {
  const hour = localHourForDate(date, timeZone);
  if (hour >= 5 && hour < 11) return "morning";
  if (hour >= 11 && hour < 17) return "midday";
  if (hour >= 17 && hour < 22) return "evening";
  return "late";
}

export function resolveLocalEditionSlot(
  generatedAt: string | undefined,
  fallbackSlot?: PersonalMomentsEditionSlot,
  timeZone?: string,
): PersonalMomentsEditionSlot {
  if (generatedAt) {
    const parsed = new Date(generatedAt);
    if (!Number.isNaN(parsed.getTime())) {
      return editionSlotForDate(parsed, timeZone);
    }
  }
  return fallbackSlot ?? editionSlotForDate(new Date(), timeZone);
}

function parseCalendarDay(dayStr: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayStr.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const candidate = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  if (
    Number.isNaN(candidate.getTime()) ||
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) {
    return null;
  }
  return candidate;
}

/**
 * Formats the editorial masthead date in the user's local timezone.
 *
 * TeamHub returns `generated_at` as an unambiguous UTC instant while
 * `reference_day` defaults to UTC unless `?day=YYYY-MM-DD` is provided.
 * Formatting `generated_at` in the local timezone keeps Moments aligned with
 * Pocket Notes and Library across timezone boundaries (e.g. UTC+8 after midnight).
 */
export function formatEditorialDate(
  generatedAt: string | undefined,
  referenceDay: string,
  locale: string,
  timeZone?: string,
): string {
  if (generatedAt) {
    const parsed = new Date(generatedAt);
    if (!Number.isNaN(parsed.getTime())) {
      try {
        return new Intl.DateTimeFormat(locale, {
          day: "numeric",
          month: "long",
          weekday: "long",
          year: "numeric",
          ...(timeZone ? { timeZone } : {}),
        }).format(parsed);
      } catch {
        // Fall through to referenceDay formatting.
      }
    }
  }
  const calendarDay = parseCalendarDay(referenceDay);
  if (!calendarDay) return referenceDay;
  try {
    return new Intl.DateTimeFormat(locale, {
      day: "numeric",
      month: "long",
      timeZone: "UTC",
      weekday: "long",
      year: "numeric",
    }).format(calendarDay);
  } catch {
    return referenceDay;
  }
}

export function formatMomentTime(
  iso: string,
  locale: string,
  timeZone?: string,
): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(locale, {
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      month: "short",
      ...(timeZone ? { timeZone } : {}),
    }).format(date);
  } catch {
    return "";
  }
}
