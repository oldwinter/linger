import type {
  TeamHubRoutine,
  TeamHubRoutineCadence,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";
import { type Translate, formatLocale, translate } from "@/i18n/language";

import { routineFallbackMessages as fallbackMessages } from "@/features/routines/routine-fallback.messages";
import { routinesMessages as m } from "./routines.messages";

export const WEEKDAYS = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;

export type CadenceKind = TeamHubRoutineCadence["kind"];
export type EditableCadenceKind = Exclude<
  CadenceKind,
  "every_n_minutes" | "cron" | "once_wait"
>;

export interface RoutineDraft {
  instruction: string;
  kind: EditableCadenceKind;
  time: string;
  weekdays: (typeof WEEKDAYS)[number][];
  timezone: string;
  intervalHours: number;
  /** Local date-time (YYYY-MM-DDTHH:mm) for a once Routine. */
  runAt: string;
}

export const emptyRoutineDraft = (): RoutineDraft => ({
  instruction: "",
  kind: "daily",
  time: "09:00",
  weekdays: ["monday"],
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  intervalHours: 1,
  runAt: "",
});

export function isScheduled(
  routine: TeamHubRoutine,
): routine is TeamHubScheduledRoutine {
  return (
    routine != null &&
    routine.cadence != null &&
    typeof routine.cadence === "object" &&
    typeof routine.cadence.kind === "string" &&
    routine.cadence.kind.length > 0
  );
}

export function isEditableRoutine(routine: TeamHubScheduledRoutine): boolean {
  const kind = routine?.cadence?.kind;
  return (
    kind === "daily" ||
    kind === "weekly" ||
    kind === "every_n_hours" ||
    kind === "once"
  );
}

/** Whether a non-inline-editable Routine expands into an inline detail view. */
export function isInspectableRoutine(
  routine: TeamHubScheduledRoutine,
): boolean {
  const kind = routine?.cadence?.kind;
  return kind === "cron" || kind === "once_wait";
}

/** Localized display name for a `once_wait` event trigger source. */
export function waitEventSourceLabel(
  source: TeamHubRoutineCadence["wait_event_source"] | null | undefined,
  t: Translate = translate,
): string {
  switch (source) {
    case "github":
      return t(m.eventSourceGithub);
    case "linear":
      return t(m.eventSourceLinear);
    case "quota_reset":
      return t(m.eventSourceQuotaReset);
    case "webhook":
      return t(m.eventSourceWebhook);
    default:
      return t(fallbackMessages.eventSourceOther);
  }
}

const CRON_DOW_BY_TOKEN: Record<string, (typeof WEEKDAYS)[number]> = {
  "0": "sunday",
  "1": "monday",
  "2": "tuesday",
  "3": "wednesday",
  "4": "thursday",
  "5": "friday",
  "6": "saturday",
  "7": "sunday",
  mon: "monday",
  tue: "tuesday",
  wed: "wednesday",
  thu: "thursday",
  fri: "friday",
  sat: "saturday",
  sun: "sunday",
};

function parseCronInt(
  token: string,
  min: number,
  max: number,
): number | undefined {
  if (!/^\d{1,2}$/u.test(token)) return undefined;
  const value = Number(token);
  return Number.isInteger(value) && value >= min && value <= max
    ? value
    : undefined;
}

function cronWeekdayToken(
  token: string,
): (typeof WEEKDAYS)[number] | undefined {
  return Object.hasOwn(CRON_DOW_BY_TOKEN, token)
    ? CRON_DOW_BY_TOKEN[token]
    : undefined;
}

function parseCronWeekdays(
  dowField: string,
): (typeof WEEKDAYS)[number][] | undefined {
  const days = new Set<(typeof WEEKDAYS)[number]>();
  for (const part of dowField.toLowerCase().split(",")) {
    const trimmed = part.trim();
    if (!trimmed) return undefined;
    if (trimmed.includes("-")) {
      const [startRaw, endRaw] = trimmed.split("-");
      if (!startRaw || !endRaw || trimmed.split("-").length !== 2) {
        return undefined;
      }
      const startDay = cronWeekdayToken(startRaw);
      const endDay = cronWeekdayToken(endRaw);
      if (!startDay || !endDay) return undefined;
      const startIdx = WEEKDAYS.indexOf(startDay);
      const endIdx = WEEKDAYS.indexOf(endDay);
      if (startIdx > endIdx) return undefined;
      for (let i = startIdx; i <= endIdx; i++) {
        days.add(WEEKDAYS[i]!);
      }
    } else {
      const day = cronWeekdayToken(trimmed);
      if (!day) return undefined;
      days.add(day);
    }
  }
  return days.size > 0 ? WEEKDAYS.filter((day) => days.has(day)) : undefined;
}

/**
 * Translates common 5-field cron expressions (`minute hour dom month dow`)
 * into a localized human-readable summary; returns `null` for complex expressions.
 */
export function describeCronExpression(
  expression: string | null | undefined,
  t: Translate = translate,
): string | null {
  if (typeof expression !== "string" || !expression.trim()) return null;
  const parts = expression.trim().split(/\s+/u);
  if (parts.length !== 5) return null;
  const [minuteField, hourField, domField, monthField, dowField] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];
  if (monthField !== "*") return null;

  const everyMinMatch = /^\*\/(\d+)$/u.exec(minuteField);
  if (
    everyMinMatch &&
    hourField === "*" &&
    domField === "*" &&
    dowField === "*"
  ) {
    const interval = Number(everyMinMatch[1]);
    if (interval > 0) return t(m.everyMinutes, { count: interval });
  }

  const everyHourMatch = /^\*\/(\d+)$/u.exec(hourField);
  if (
    minuteField === "0" &&
    everyHourMatch &&
    domField === "*" &&
    dowField === "*"
  ) {
    const interval = Number(everyHourMatch[1]);
    if (interval > 0) return t(m.everyHours, { count: interval });
  }

  const minute = parseCronInt(minuteField, 0, 59);
  const hour = parseCronInt(hourField, 0, 23);
  if (minute === undefined || hour === undefined) return null;
  const time = formatClock(hour, minute);

  if (domField === "*" && dowField === "*") {
    return t(m.dailyAt, { time });
  }
  if (domField === "*" && dowField !== "*") {
    const ordered = parseCronWeekdays(dowField);
    if (!ordered) return null;
    if (ordered.length === 7) return t(m.everyDayAt, { time });
    if (ordered.join(",") === WEEKDAYS.slice(0, 5).join(",")) {
      return t(m.mondayToFridayAt, { time });
    }
    const width = ordered.length === 1 ? "long" : "short";
    return t(m.weekdaysAt, {
      days: ordered
        .map((day) => weekdayName(day, width))
        .join(t(m.weekdaySeparator)),
      time,
    });
  }
  const dayOfMonth = parseCronInt(domField, 1, 31);
  if (dayOfMonth !== undefined && dowField === "*") {
    return t(m.monthlyAt, { day: dayOfMonth, time });
  }
  return null;
}

export function draftFromRoutine(
  routine: TeamHubScheduledRoutine,
): RoutineDraft {
  if (!isEditableRoutine(routine)) {
    throw new Error(translate(m.minuteIntervalAgentOnly));
  }
  const kind = routine.cadence.kind as EditableCadenceKind;
  const hour = String(routine.cadence.hour ?? 9).padStart(2, "0");
  const minute = String(routine.cadence.minute ?? 0).padStart(2, "0");
  const weekdays =
    Array.isArray(routine.cadence.weekdays) &&
    routine.cadence.weekdays.length > 0
      ? routine.cadence.weekdays
      : (["monday"] as (typeof WEEKDAYS)[number][]);
  return {
    instruction:
      typeof routine.instruction === "string" ? routine.instruction : "",
    kind,
    time: `${hour}:${minute}`,
    weekdays,
    timezone:
      kind === "every_n_hours"
        ? Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
        : routine.cadence.timezone ||
          Intl.DateTimeFormat().resolvedOptions().timeZone ||
          "UTC",
    intervalHours: routine.cadence.interval_hours ?? 1,
    runAt:
      typeof routine.cadence.run_at === "string" && routine.cadence.run_at
        ? localDateTime(routine.cadence.run_at)
        : "",
  };
}

function localDateTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function cadenceFromDraft(draft: RoutineDraft): TeamHubRoutineCadence {
  const timezone = draft.timezone;
  if (draft.kind === "once") {
    const runAt = new Date(draft.runAt);
    if (!draft.runAt || Number.isNaN(runAt.getTime()))
      throw new Error(translate(m.chooseWhen));
    return { kind: "once", timezone, run_at: runAt.toISOString() };
  }
  if (draft.kind === "every_n_hours") {
    return {
      kind: "every_n_hours",
      timezone,
      interval_hours: draft.intervalHours,
    };
  }
  const [hourRaw, minuteRaw] = draft.time.split(":");
  const hour = Number(hourRaw);
  const minute = Number(minuteRaw);
  if (draft.kind === "weekly") {
    if (draft.weekdays.length === 0)
      throw new Error(translate(m.chooseWeekday));
    return {
      kind: "weekly",
      timezone,
      hour,
      minute,
      weekdays: WEEKDAYS.filter((day) => draft.weekdays.includes(day)),
    };
  }
  return { kind: "daily", timezone, hour, minute };
}

/**
 * A Routine's schedule as one sentence in the language on screen, such as
 * "Mon–Fri · 9:00 AM". Times and weekday names come from Intl.
 */
export function cadenceLabel(
  cadence: TeamHubRoutineCadence | null | undefined,
  t: Translate = translate,
) {
  if (!cadence || typeof cadence !== "object") {
    return t(fallbackMessages.customSchedule);
  }
  if (cadence.kind === "every_n_minutes") {
    return t(m.everyMinutes, { count: cadence.interval_minutes ?? 10 });
  }
  if (cadence.kind === "every_n_hours") {
    return t(m.everyHours, { count: cadence.interval_hours ?? 1 });
  }
  if (cadence.kind === "once") {
    return typeof cadence.run_at === "string" && cadence.run_at
      ? t(m.onceAt, { when: formatWhen(cadence.run_at) })
      : t(m.once);
  }
  if (cadence.kind === "cron") {
    return t(m.cronSchedule, {
      expression: cadence.cron_expression ?? "* * * * *",
    });
  }
  if (cadence.kind === "once_wait") {
    const source = waitEventSourceLabel(cadence.wait_event_source, t);
    const key =
      typeof cadence.wait_event_key === "string"
        ? cadence.wait_event_key.trim()
        : "";
    if (typeof cadence.run_at === "string" && cadence.run_at) {
      return key
        ? t(m.onceWaitBy, { source, key, when: formatWhen(cadence.run_at) })
        : t(m.onceWaitSourceBy, { source, when: formatWhen(cadence.run_at) });
    }
    return key
      ? t(m.onceWait, { source, key })
      : t(m.onceWaitSource, { source });
  }
  if (cadence.kind === "daily") {
    const time = formatClock(cadence.hour ?? 0, cadence.minute ?? 0);
    return t(m.dailyAt, { time });
  }
  if (cadence.kind === "weekly") {
    const time = formatClock(cadence.hour ?? 0, cadence.minute ?? 0);
    const days = Array.isArray(cadence.weekdays) ? cadence.weekdays : [];
    const ordered = WEEKDAYS.filter((day) => days.includes(day));
    if (ordered.length === 7) return t(m.everyDayAt, { time });
    if (ordered.join(",") === WEEKDAYS.slice(0, 5).join(",")) {
      return t(m.mondayToFridayAt, { time });
    }
    if (ordered.length === 0) return t(m.weeklyAt, { time });
    const width = ordered.length === 1 ? "long" : "short";
    return t(m.weekdaysAt, {
      days: ordered
        .map((day) => weekdayName(day, width))
        .join(t(m.weekdaySeparator)),
      time,
    });
  }
  return t(fallbackMessages.customSchedule);
}

/** The name of a weekday in the language on screen, such as "Monday" or "Mon". */
export function weekdayName(
  weekday: (typeof WEEKDAYS)[number],
  width: "long" | "short",
) {
  // 1 January 2024 was a Monday.
  return new Intl.DateTimeFormat(formatLocale(), {
    weekday: width,
    timeZone: "UTC",
  }).format(new Date(Date.UTC(2024, 0, 1 + WEEKDAYS.indexOf(weekday))));
}

export function formatTimeOfDay(value: string) {
  if (typeof value !== "string" || !value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : clockFormat().format(date);
}

/** "Today", "Tomorrow", or the date, plus how many days away it is. */
export function dayHeading(
  date: Date,
  now = new Date(),
  t: Translate = translate,
) {
  const startOf = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((startOf(date) - startOf(now)) / 86_400_000);
  if (days <= 0) return { day: t(m.today), distance: "" };
  if (days === 1) return { day: t(m.tomorrow), distance: "" };
  return {
    day: new Intl.DateTimeFormat(formatLocale(), {
      month: "short",
      day: "numeric",
    }).format(date),
    distance: t(m.inDays, { count: days }),
  };
}

export function formatWhen(value: string) {
  if (typeof value !== "string" || !value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(formatLocale(), {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

/** A time of day such as "9:00 AM", in the language on screen. */
export function formatClock(hour: number, minute: number) {
  const date = new Date();
  date.setHours(hour, minute, 0, 0);
  return clockFormat().format(date);
}

/** A whole hour such as "9 AM", in the language on screen. */
export function formatHour(hour: number) {
  const date = new Date();
  date.setHours(hour, 0, 0, 0);
  return new Intl.DateTimeFormat(formatLocale(), { hour: "numeric" }).format(
    date,
  );
}

function clockFormat() {
  return new Intl.DateTimeFormat(formatLocale(), {
    hour: "numeric",
    minute: "2-digit",
  });
}
