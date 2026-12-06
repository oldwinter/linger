import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { type Translate, formatLocale, translate } from "@/i18n/language";

import { meetingPath } from "./meeting-routes";
import { meetingStartMs, meetingWhen } from "./meeting-time";
import { formatMeetingWhen } from "./meetings-calendar";
import { memorySubpagesMessages as m } from "./memory-subpages.messages";

export { meetingStartMs };

/** A meeting still counts as underway for this long after it starts. */
const underwayMs = 90 * 60 * 1000;
const soonMs = 15 * 60 * 1000;

export type UpNextPhase = "later" | "soon" | "underway";

export interface UpNextMeeting {
  id: string;
  label: string;
  phase: UpNextPhase;
  startMs: number;
}

export function upNextPath(tenantId: string) {
  return `/t/${encodeURIComponent(tenantId)}/library/up-next`;
}

/** The meeting happening now, or the next one that has not started. */
export function chooseUpNext(
  entries: readonly TeamHubMemoryEntry[],
  now: Date,
  t: Translate = translate,
  locale: string = formatLocale(),
): UpNextMeeting | undefined {
  const nowMs = now.getTime();
  const timed = entries.flatMap((entry) => {
    const startMs = meetingStartMs(entry.path);
    const when = meetingWhen(entry.path);
    if (!entry.meeting || startMs === undefined || !when) return [];
    return [
      {
        id: entry.id,
        label: t(m.meetingHeading, {
          when: formatMeetingWhen(when.date, when.time, t, locale),
        }),
        startMs,
      },
    ];
  });
  const underway = timed
    .filter(
      (item) => item.startMs <= nowMs && nowMs - item.startMs < underwayMs,
    )
    .sort((left, right) => right.startMs - left.startMs)[0];
  if (underway) return { ...underway, phase: "underway" };
  const next = timed
    .filter((item) => item.startMs > nowMs)
    .sort((left, right) => left.startMs - right.startMs)[0];
  if (!next) return;
  return {
    ...next,
    phase: next.startMs - nowMs <= soonMs ? "soon" : "later",
  };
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
