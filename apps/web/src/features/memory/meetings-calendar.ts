import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { type Translate, formatLocale, translate } from "@/i18n/language";

import { meetingWhen } from "./meeting-time";
import { meetingsMessages as m } from "./meetings.messages";

export { meetingWhen };

export interface CalendarMeeting {
  id: string;
  captureId: string;
  date: string;
  time: string;
  /** Generated meeting title from the backend when present. */
  title?: string;
  /** Meaningful entry title when no generated meeting title is set. */
  customTitle?: string;
  recordingFilename: string;
  summaryReady: boolean;
  /** Plain-text summary excerpt when present on the memory entry. */
  summary?: string;
}

export interface CalendarDay {
  date: string;
  count: number;
  future: boolean;
}

/** One month block: Monday-first week columns; days outside the month are null. */
export interface CalendarMonth {
  key: string;
  label: string;
  weeks: (CalendarDay | null)[][];
}

const monthsShown = 12;

const generatedMeetingTitle = /^Meeting\s+\d{2}[-:]\d{2}[-:]\d{2}$/iu;

function meetingCustomTitle(entry: Pick<TeamHubMemoryEntry, "path" | "title">) {
  const title = (entry.title ?? "").trim();
  if (!title) return undefined;
  const basename = entry.path.split("/").at(-1)?.trim();
  if (title === basename || generatedMeetingTitle.test(title)) return undefined;
  return title;
}

function meetingSummaryPreview(summary: string | undefined) {
  const plain = markdownPlainText(summary ?? "")
    .replace(/\s+/gu, " ")
    .trim();
  return plain || undefined;
}

/** Meetings by folder date, each day sorted by start time. */
export function meetingsByDate(
  entries: readonly TeamHubMemoryEntry[],
): Map<string, CalendarMeeting[]> {
  const days = new Map<string, CalendarMeeting[]>();
  for (const entry of entries) {
    const when = meetingWhen(entry.path);
    if (!entry.meeting || !when) continue;
    const { date, time } = when;
    const meetings = days.get(date) ?? [];
    const title = entry.meeting.title?.trim() || undefined;
    const customTitle = title ? undefined : meetingCustomTitle(entry);
    const summaryPreview = meetingSummaryPreview(entry.summary);
    meetings.push({
      id: entry.id,
      captureId: entry.meeting.capture_id,
      date,
      time,
      ...(title ? { title } : {}),
      ...(customTitle ? { customTitle } : {}),
      recordingFilename: entry.meeting.recording_filename,
      summaryReady: entry.meeting.summary_ready,
      ...(summaryPreview ? { summary: summaryPreview } : {}),
    });
    days.set(date, meetings);
  }
  for (const meetings of days.values())
    meetings.sort((a, b) => a.time.localeCompare(b.time));
  return days;
}

/** LeetCode-style month blocks for the last year, ending with this month. */
export function calendarMonths(
  today: string,
  counts: ReadonlyMap<string, number>,
  locale: string = formatLocale(),
): CalendarMonth[] {
  const [year, month] = today.split("-").map(Number) as [number, number];
  const months: CalendarMonth[] = [];
  for (let back = monthsShown - 1; back >= 0; back--) {
    const first = new Date(Date.UTC(year, month - 1 - back, 1));
    const days = new Date(
      Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0),
    ).getUTCDate();
    const lead = (first.getUTCDay() + 6) % 7;
    const weeks: (CalendarDay | null)[][] = [];
    for (let slot = 0; slot < lead + days; slot++) {
      if (slot % 7 === 0) weeks.push(Array<CalendarDay | null>(7).fill(null));
      if (slot < lead) continue;
      const day = new Date(first);
      day.setUTCDate(slot - lead + 1);
      const date = day.toISOString().slice(0, 10);
      weeks.at(-1)![slot % 7] = {
        date,
        count: counts.get(date) ?? 0,
        future: date > today,
      };
    }
    months.push({
      key: first.toISOString().slice(0, 7),
      label: dateFormat(locale, "month").format(first),
      weeks,
    });
  }
  return months;
}

/** 0 (none) to 4 (busiest) shades of gray. */
export function meetingLevel(count: number): 0 | 1 | 2 | 3 | 4 {
  if (count <= 0) return 0;
  if (count === 1) return 1;
  if (count === 2) return 2;
  if (count <= 4) return 3;
  return 4;
}

type DateParts = "month" | "monthDay" | "weekday" | "weekdayMonthDay";
const dateParts: Record<DateParts, Intl.DateTimeFormatOptions> = {
  month: { month: "short" },
  monthDay: { month: "short", day: "numeric" },
  weekday: { weekday: "short" },
  weekdayMonthDay: { weekday: "short", month: "short", day: "numeric" },
};
const dateFormats = new Map<string, Intl.DateTimeFormat>();

// Meeting dates are calendar days already; UTC keeps them on that day.
function dateFormat(locale: string, parts: DateParts) {
  const key = `${locale}:${parts}`;
  let format = dateFormats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, {
      ...dateParts[parts],
      timeZone: "UTC",
    });
    dateFormats.set(key, format);
  }
  return format;
}

function utcDay(date: string) {
  return new Date(`${date}T00:00:00Z`);
}

/** "2026-10-01" -> "Oct 1" in the language on screen. */
export function formatMeetingMonthDay(
  date: string,
  locale: string = formatLocale(),
) {
  return dateFormat(locale, "monthDay").format(utcDay(date));
}

/** "2026-10-01" -> "Thu" in the language on screen. */
export function formatMeetingWeekday(
  date: string,
  locale: string = formatLocale(),
) {
  return dateFormat(locale, "weekday").format(utcDay(date));
}

/** "2026-10-01", "09:05:00" -> "Oct 1, 09:05". */
export function formatMeetingWhen(
  date: string,
  time: string,
  t: Translate = translate,
  locale: string = formatLocale(),
) {
  return t(m.whenFormat, {
    day: formatMeetingMonthDay(date, locale),
    time: time.slice(0, 5),
  });
}

/** The reader title of a meeting: its generated title when set, otherwise a localized start-time heading. */
export function meetingTitle(
  entry: Pick<TeamHubMemoryEntry, "path" | "title"> & {
    meeting?: Pick<NonNullable<TeamHubMemoryEntry["meeting"]>, "title">;
  },
  t: Translate = translate,
  locale: string = formatLocale(),
) {
  const generated = entry.meeting?.title?.trim();
  if (generated) return generated;
  const when = meetingWhen(entry.path);
  return when
    ? t(m.meetingHeading, {
        when: formatMeetingWhen(when.date, when.time, t, locale),
      })
    : entry.title;
}

/** "2026-10-01" -> "Thu, Oct 1"; the date is already a local day. */
export function formatMeetingDay(
  date: string,
  locale: string = formatLocale(),
) {
  return dateFormat(locale, "weekdayMonthDay").format(utcDay(date));
}
