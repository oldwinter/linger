import { type Translate, formatLocale, translate } from "@/i18n/language";

import { formatMeetingDay } from "./meetings-calendar";
import { memorySubpagesMessages as m } from "./memory-subpages.messages";

export interface WeekMemoryDay {
  daily: boolean;
  date: string;
  meetings: number;
  note: boolean;
}

export function weekMemoryPath(tenantId: string) {
  return `/t/${encodeURIComponent(tenantId)}/library/week`;
}

/** Monday through Sunday that contain this calendar day. */
export function weekDays(today: string) {
  const day = new Date(`${today}T00:00:00Z`);
  const start = new Date(day);
  start.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return Array.from({ length: 7 }, (_, index) => {
    const next = new Date(start);
    next.setUTCDate(start.getUTCDate() + index);
    return next.toISOString().slice(0, 10);
  });
}

export interface WeekMemoryLine {
  date: string;
  text: string;
}

export function describeWeek(
  days: readonly WeekMemoryDay[],
  t: Translate = translate,
  locale: string = formatLocale(),
) {
  const meetings = days.reduce((sum, day) => sum + day.meetings, 0);
  const dailyDays = days.filter((day) => day.daily).length;
  const noteDays = days.filter((day) => day.note).length;
  if (meetings === 0 && dailyDays === 0 && noteDays === 0) {
    return {
      entries: [] as WeekMemoryLine[],
      lines: [] as string[],
      summary: t(m.weekStillOpen),
    };
  }
  const withMeetings = days.filter((day) => day.meetings > 0);
  const sentences: string[] = [];
  if (meetings === 0) sentences.push(t(m.weekNoMeetings));
  else if (meetings === 1) {
    sentences.push(
      t(m.weekMetOnce, {
        day: formatMeetingDay(withMeetings[0]!.date, locale),
      }),
    );
  } else {
    sentences.push(t(m.weekMetTimes, { count: meetings }));
    if (withMeetings.length > 1) {
      const fullest = [...withMeetings].sort(
        (left, right) =>
          right.meetings - left.meetings || right.date.localeCompare(left.date),
      )[0]!;
      sentences.push(
        t(m.weekFullestDay, {
          count: fullest.meetings,
          day: formatMeetingDay(fullest.date, locale),
        }),
      );
    }
  }
  sentences.push(
    dailyDays === 0
      ? t(m.weekNoDaily)
      : t(m.weekDailyDays, { count: dailyDays }),
  );
  sentences.push(
    noteDays === 0 ? t(m.weekNoNotes) : t(m.weekNoteDays, { count: noteDays }),
  );
  const entries: WeekMemoryLine[] = days
    .filter((day) => day.meetings > 0 || day.daily || day.note)
    .map((day) => {
      const parts = [formatMeetingDay(day.date, locale)];
      if (day.meetings > 0) {
        parts.push(t(m.weekDayMeetingCount, { count: day.meetings }));
      }
      if (day.daily) parts.push(t(m.weekDayDaily));
      if (day.note) parts.push(t(m.weekDayNote));
      return { date: day.date, text: parts.join(" · ") };
    });
  return {
    entries,
    lines: entries.map((entry) => entry.text),
    summary: sentences.join(" "),
  };
}
