import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { type Translate, formatLocale, translate } from "@/i18n/language";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { meetingPath } from "./meeting-routes";
import { meetingStartMs, meetingWhen } from "./meeting-time";
import { formatMeetingWhen } from "./meetings-calendar";
import { memorySubpagesMessages as m } from "./memory-subpages.messages";

export { meetingStartMs };

export type UpNextScheduleEvent =
  components["schemas"]["VoiceCompanionBriefingCalendarEvent"];

/** A meeting still counts as underway for this long after it starts. */
const underwayMs = 90 * 60 * 1000;
const soonMs = 15 * 60 * 1000;

export type UpNextPhase = "later" | "soon" | "underway";

export interface UpNextMeeting {
  id: string;
  kind?: "calendar" | "meeting";
  label: string;
  location?: string;
  notes?: string;
  phase: UpNextPhase;
  startMs: number;
}

export interface UpcomingScheduleItem {
  id: string;
  location?: string;
  notes?: string;
  startMs?: number;
  startText: string;
  title: string;
}

export function upNextPath(tenantId: string) {
  return `/t/${encodeURIComponent(tenantId)}/library/up-next`;
}

const LOCAL_DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/u;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;

/** Parses a calendar event timestamp with clock time into epoch ms, or undefined if date-only/unparseable. */
export function parseScheduleStartMs(
  startTime: string | undefined,
): number | undefined {
  const raw = startTime?.trim();
  if (!raw || DATE_ONLY_RE.test(raw)) return undefined;
  const localMatch = LOCAL_DATE_TIME_RE.exec(raw);
  if (localMatch) {
    const year = Number(localMatch[1]);
    const month = Number(localMatch[2]);
    const day = Number(localMatch[3]);
    const hour = Number(localMatch[4]);
    const minute = Number(localMatch[5]);
    const second = Number(localMatch[6] ?? "0");
    const date = new Date(year, month - 1, day, hour, minute, second);
    return Number.isNaN(date.getTime()) ? undefined : date.getTime();
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** The scheduled event or meeting happening now, or the next one that has not started. */
export function chooseUpNext(
  entries: readonly TeamHubMemoryEntry[],
  now: Date,
  t: Translate = translate,
  locale: string = formatLocale(),
  scheduleEvents: readonly UpNextScheduleEvent[] = [],
): UpNextMeeting | undefined {
  const nowMs = now.getTime();
  const timedMeetings = entries.flatMap((entry) => {
    const startMs = meetingStartMs(entry.path);
    const when = meetingWhen(entry.path);
    if (!entry.meeting || startMs === undefined || !when) return [];
    return [
      {
        endMs: startMs + underwayMs,
        id: entry.id,
        kind: "meeting" as const,
        label: t(m.meetingHeading, {
          when: formatMeetingWhen(when.date, when.time, t, locale),
        }),
        startMs,
      },
    ];
  });
  const timedSchedule = scheduleEvents.flatMap((event, index) => {
    const title = event.title?.trim();
    const startMs = parseScheduleStartMs(event.start_time);
    if (!title || startMs === undefined) return [];
    const parsedEnd = parseScheduleStartMs(event.end_time);
    const endMs =
      parsedEnd !== undefined && parsedEnd > startMs
        ? parsedEnd
        : startMs + underwayMs;
    return [
      {
        endMs,
        id: `schedule-${index}`,
        kind: "calendar" as const,
        label: title,
        ...(event.location?.trim() ? { location: event.location.trim() } : {}),
        ...(event.notes?.trim() ? { notes: event.notes.trim() } : {}),
        startMs,
      },
    ];
  });
  const timed = [...timedSchedule, ...timedMeetings];
  const underway = timed
    .filter((item) => item.startMs <= nowMs && nowMs < item.endMs)
    .sort((left, right) => right.startMs - left.startMs)[0];
  if (underway) {
    const { endMs: _endMs, ...rest } = underway;
    return { ...rest, phase: "underway" };
  }
  const next = timed
    .filter((item) => item.startMs > nowMs)
    .sort((left, right) => left.startMs - right.startMs)[0];
  if (!next) return;
  const { endMs: _endMs, ...rest } = next;
  return {
    ...rest,
    phase: next.startMs - nowMs <= soonMs ? "soon" : "later",
  };
}

/** Upcoming scheduled items (timed or date-only today/future) ordered chronologically. */
export function listUpcomingSchedule(
  scheduleEvents: readonly UpNextScheduleEvent[],
  now: Date,
  locale: string = formatLocale(),
): UpcomingScheduleItem[] {
  const nowMs = now.getTime();
  const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const formatter = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return scheduleEvents
    .flatMap<UpcomingScheduleItem>((event, index) => {
      const title = event.title?.trim();
      if (!title) return [];
      const startMs = parseScheduleStartMs(event.start_time);
      const parsedEnd = parseScheduleStartMs(event.end_time);
      if (startMs !== undefined) {
        const endMs =
          parsedEnd !== undefined && parsedEnd > startMs
            ? parsedEnd
            : startMs + underwayMs;
        if (nowMs >= endMs) return [];
        return [
          {
            id: `schedule-${index}`,
            ...(event.location?.trim()
              ? { location: event.location.trim() }
              : {}),
            ...(event.notes?.trim() ? { notes: event.notes.trim() } : {}),
            startMs,
            startText: formatter.format(new Date(startMs)),
            title,
          },
        ];
      }
      const raw = event.start_time?.trim() ?? "";
      if (DATE_ONLY_RE.test(raw) && raw < todayKey) return [];
      return [
        {
          id: `schedule-${index}`,
          ...(event.location?.trim()
            ? { location: event.location.trim() }
            : {}),
          ...(event.notes?.trim() ? { notes: event.notes.trim() } : {}),
          startText: raw,
          title,
        },
      ];
    })
    .sort((left, right) => {
      if (left.startMs !== undefined && right.startMs !== undefined) {
        return left.startMs - right.startMs;
      }
      if (left.startMs !== undefined) return -1;
      if (right.startMs !== undefined) return 1;
      return left.startText.localeCompare(right.startText);
    });
}

export function meetingOpenPath(tenantId: string, entryId: string) {
  return meetingPath(tenantId, entryId);
}

export function countdownClock(ms: number) {
  const remaining = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(remaining / 3600);
  const minutes = Math.floor((remaining % 3600) / 60);
  const seconds = remaining % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0
    ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}

export function countdownPhrase(ms: number, t: Translate = translate) {
  if (ms <= 60_000) return t(m.startsNow);
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) {
    return t(m.startsInDuration, {
      duration: t(m.countdownMinutes, { count: minutes }),
    });
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const hourLabel = t(m.countdownHours, { count: hours });
  if (rest === 0) return t(m.startsInDuration, { duration: hourLabel });
  return t(m.startsInDuration, {
    duration: `${hourLabel} ${t(m.countdownMinutes, { count: rest })}`,
  });
}

export function describeUpNext(
  meeting: UpNextMeeting | undefined,
  now: Date,
  t: Translate = translate,
) {
  if (!meeting) {
    return {
      clock: undefined,
      detail: t(m.noMeetingComingUp),
      headline: t(m.clockClear),
    };
  }
  if (meeting.phase === "underway") {
    return {
      clock: undefined,
      detail: t(m.startedAWhileAgo),
      headline: t(m.meetingUnderway, { label: meeting.label }),
    };
  }
  const ms = meeting.startMs - now.getTime();
  return {
    clock: countdownClock(ms),
    detail: countdownPhrase(ms, t),
    headline:
      meeting.phase === "soon"
        ? t(m.meetingClose, { label: meeting.label })
        : t(m.meetingNext, { label: meeting.label }),
  };
}
