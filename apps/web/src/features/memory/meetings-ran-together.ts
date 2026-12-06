import { type Translate, formatLocale, translate } from "@/i18n/language";

import { formatMeetingWhen } from "./meetings-calendar";
import { meetingsMessages as m } from "./meetings.messages";
import { meetingStartMs } from "./up-next";

/** A meeting still counts as underway for this long after it starts. */
const underwayMs = 90 * 60 * 1000;

export interface MeetingsRanTogether {
  earlier: string;
  later: string;
  minutesApart: number;
}

/**
 * The closest pair of meetings where the later one began while the earlier
 * one was still underway. The window is the same ninety minutes Up next uses.
 */
export function meetingsRanTogether(
  meetings: readonly { date: string; time: string }[],
  t: Translate = translate,
  locale: string = formatLocale(),
): MeetingsRanTogether | undefined {
  const timed = meetings.flatMap((meeting) => {
    const path = `Meetings/${meeting.date.replaceAll("-", "/")}/Meeting ${meeting.time.replaceAll(":", "-")}`;
    const startMs = meetingStartMs(path);
    if (startMs === undefined) return [];
    return [
      {
        label: t(m.meetingHeading, {
          when: formatMeetingWhen(meeting.date, meeting.time, t, locale),
        }),
        startMs,
      },
    ];
  });
  timed.sort((left, right) => left.startMs - right.startMs);
  let closest: MeetingsRanTogether | undefined;
  for (let index = 1; index < timed.length; index += 1) {
    const gap = timed[index]!.startMs - timed[index - 1]!.startMs;
    if (gap <= 0 || gap >= underwayMs) continue;
    const minutesApart = Math.max(1, Math.round(gap / 60_000));
    if (closest && minutesApart >= closest.minutesApart) continue;
    closest = {
      earlier: timed[index - 1]!.label,
      later: timed[index]!.label,
      minutesApart,
    };
  }
  return closest;
}

export function meetingsRanTogetherText(
  overlap: MeetingsRanTogether,
  t: Translate = translate,
) {
  return t(m.ranTogether, {
    earlier: overlap.earlier,
    later: overlap.later,
    minutes: t(m.minutesCount, { count: overlap.minutesApart }),
  });
}
