import type {
  TeamHubRoutine,
  TeamHubRoutineCadence,
  TeamHubRoutineReasoningEffort,
  TeamHubRoutineResultsToMode,
  TeamHubRoutineRunsInMode,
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

export const WORKFLOW_CONCLUSIONS = [
  "failure",
  "success",
  "cancelled",
  "timed_out",
] as const;

export type WorkflowConclusion = (typeof WORKFLOW_CONCLUSIONS)[number];
export type EditableWaitEventSource = "github" | "linear" | "webhook";
export type AutomationEditorMode =
  | "recurring"
  | "once"
  | "once_wait"
  | "watch_pr";
export type WaitDeadlinePreset = "default" | "2h" | "24h" | "7d" | "custom";
export type WatchPrDurationPreset = "2h" | "6h" | "24h" | "7d" | "custom";

export type CadenceKind = TeamHubRoutineCadence["kind"];
export type EditableCadenceKind = CadenceKind;

const EDITABLE_CADENCE_KINDS = new Set<string>([
  "daily",
  "weekly",
  "every_n_hours",
  "every_n_minutes",
  "once",
  "cron",
  "once_wait",
]);

const DEFAULT_ONCE_WAIT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const GITHUB_RUN_URL_PATTERN =
  /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/actions\/runs\/(\d+)(?:\/.*)?(?:\?.*)?(?:#.*)?$/u;
const GITHUB_RUN_KEY_PATTERN =
  /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#run:(\d+)$/u;
const GITHUB_PR_URL_PATTERN =
  /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:\/.*)?(?:\?.*)?(?:#.*)?$/u;
const GITHUB_PR_REF_PATTERN = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/u;
const WAIT_EVENT_KIND_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,63}$/u;

export interface RoutineDraft {
  mode: AutomationEditorMode;
  instruction: string;
  kind: EditableCadenceKind;
  time: string;
  weekdays: (typeof WEEKDAYS)[number][];
  timezone: string;
  intervalHours: number;
  intervalMinutes: number;
  /** Local date-time (YYYY-MM-DDTHH:mm) for a once / once_wait / watch_pr deadline. */
  runAt: string;
  cronExpression: string;
  waitEventSource: EditableWaitEventSource;
  waitEventKey: string;
  /** Comma-separated optional event kinds (excluding workflow_finished:<conclusion>). */
  waitEventKindsText: string;
  waitWorkflowConclusion: "" | WorkflowConclusion;
  waitDeadlinePreset: WaitDeadlinePreset;
  watchPr: string;
  watchPrDurationPreset: WatchPrDurationPreset;
  watchPrMaxAttempts: 1 | 2 | 3;
  // Advanced options (all lossless on round-trip)
  modelOverride: string;
  reasoningEffortOverride: "" | TeamHubRoutineReasoningEffort;
  precheckCommand: string;
  missedRunGraceMinutes: string;
  runsInMode: TeamHubRoutineRunsInMode;
  resultsToMode: TeamHubRoutineResultsToMode;
  workItemId: string;
}

export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export const emptyRoutineDraft = (): RoutineDraft => ({
  mode: "recurring",
  instruction: "",
  kind: "daily",
  time: "09:00",
  weekdays: ["monday"],
  timezone: browserTimeZone(),
  intervalHours: 1,
  intervalMinutes: 30,
  runAt: "",
  cronExpression: "0 9 * * 1-5",
  waitEventSource: "github",
  waitEventKey: "",
  waitEventKindsText: "",
  waitWorkflowConclusion: "",
  waitDeadlinePreset: "default",
  watchPr: "",
  watchPrDurationPreset: "2h",
  watchPrMaxAttempts: 2,
  modelOverride: "",
  reasoningEffortOverride: "",
  precheckCommand: "",
  missedRunGraceMinutes: "",
  runsInMode: "room",
  resultsToMode: "room",
  workItemId: "",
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

/**
 * Every known scheduled Automation type is editable through RoutineDialog,
 * except system-managed `quota_reset` waits (which TeamHub forbids editing)
 * and unknown future cadence kinds.
 */
export function isEditableRoutine(routine: TeamHubScheduledRoutine): boolean {
  const kind = routine?.cadence?.kind;
  if (typeof kind !== "string" || !EDITABLE_CADENCE_KINDS.has(kind)) {
    return false;
  }
  if (
    kind === "once_wait" &&
    routine.cadence.wait_event_source === "quota_reset"
  ) {
    return false;
  }
  return true;
}

/** Whether a scheduled Automation also expands into a quick detail preview row. */
export function isInspectableRoutine(
  routine: TeamHubScheduledRoutine,
): boolean {
  const kind = routine?.cadence?.kind;
  return kind === "cron" || kind === "once_wait";
}

/**
 * Normalizes either a GitHub Actions Run URL or canonical `owner/repo#run:123`
 * key into its lowercase backend key form.
 */
export function normalizeGitHubWorkflowRunKey(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const urlMatch = GITHUB_RUN_URL_PATTERN.exec(trimmed);
  if (urlMatch) {
    return `${urlMatch[1]}/${urlMatch[2]}#run:${urlMatch[3]}`.toLowerCase();
  }
  const keyMatch = GITHUB_RUN_KEY_PATTERN.exec(trimmed);
  if (keyMatch) {
    return `${keyMatch[1]}/${keyMatch[2]}#run:${keyMatch[3]}`.toLowerCase();
  }
  return null;
}

/** Normalizes a GitHub PR URL or `owner/repo#n` reference into `owner/repo#n`. */
export function normalizeGitHubPrReference(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const urlMatch = GITHUB_PR_URL_PATTERN.exec(trimmed);
  if (urlMatch) {
    return `${urlMatch[1]}/${urlMatch[2]}#${urlMatch[3]}`.toLowerCase();
  }
  const refMatch = GITHUB_PR_REF_PATTERN.exec(trimmed);
  if (refMatch) {
    return `${refMatch[1]}/${refMatch[2]}#${refMatch[3]}`.toLowerCase();
  }
  return null;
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

const CRON_FIELD_RE = /^[A-Za-z0-9*,/-]+$/u;

function parseMinuteFieldValues(minuteField: string): number[] | null {
  const values = new Set<number>();
  for (const rawSegment of minuteField.split(",")) {
    const segment = rawSegment.trim();
    if (!segment) return null;
    const [rangePart, stepPart, extra] = segment.split("/");
    if (extra !== undefined || !rangePart) return null;
    const step = stepPart !== undefined ? parseCronInt(stepPart, 1, 59) : 1;
    if (step === undefined) return null;
    if (rangePart === "*") {
      for (let v = 0; v <= 59; v += step) values.add(v);
    } else if (rangePart.includes("-")) {
      const [startRaw, endRaw, rangeExtra] = rangePart.split("-");
      if (rangeExtra !== undefined || !startRaw || !endRaw) return null;
      const start = parseCronInt(startRaw, 0, 59);
      const end = parseCronInt(endRaw, 0, 59);
      if (start === undefined || end === undefined || start > end) return null;
      for (let v = start; v <= end; v += step) values.add(v);
    } else {
      const val = parseCronInt(rangePart, 0, 59);
      if (val === undefined) return null;
      if (stepPart !== undefined) {
        for (let v = val; v <= 59; v += step) values.add(v);
      } else {
        values.add(val);
      }
    }
  }
  return [...values].sort((a, b) => a - b);
}

/**
 * Lightweight client-side 5-field cron validator matching TeamHub's ≥10-minute
 * minimum interval policy. Returns null when valid, or a localized error message.
 */
export function validateCronExpressionClient(
  expression: string,
  t: Translate = translate,
): string | null {
  const trimmed = expression.trim();
  const parts = trimmed.split(/\s+/u);
  if (parts.length !== 5 || trimmed.length < 9 || trimmed.length > 120) {
    return t(m.cronInvalid);
  }
  if (!parts.every((part) => CRON_FIELD_RE.test(part))) {
    return t(m.cronInvalid);
  }
  const [minuteField] = parts as [string, string, string, string, string];
  const minutes = parseMinuteFieldValues(minuteField);
  if (!minutes || minutes.length === 0) {
    return t(m.cronInvalid);
  }
  if (minutes.length > 1) {
    for (let i = 1; i < minutes.length; i += 1) {
      if (minutes[i]! - minutes[i - 1]! < 10) {
        return t(m.cronTooFrequent);
      }
    }
    // Check wrap-around across the hour boundary (e.g. 55 and 0 => 5 min gap).
    if (60 - minutes[minutes.length - 1]! + minutes[0]! < 10) {
      return t(m.cronTooFrequent);
    }
  }
  return null;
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

export function extractWorkflowConclusionFromKinds(
  kinds: readonly string[] | undefined,
): {
  conclusion: "" | WorkflowConclusion;
  otherKinds: string[];
} {
  let conclusion: "" | WorkflowConclusion = "";
  const otherKinds: string[] = [];
  for (const raw of kinds ?? []) {
    const normalized = raw.trim().toLowerCase();
    if (!normalized) continue;
    if (normalized.startsWith("workflow_finished:")) {
      const candidate = normalized.slice("workflow_finished:".length);
      if (
        (WORKFLOW_CONCLUSIONS as readonly string[]).includes(candidate) &&
        !conclusion
      ) {
        conclusion = candidate as WorkflowConclusion;
        continue;
      }
    }
    otherKinds.push(normalized);
  }
  return { conclusion, otherKinds };
}

export function composeWaitEventKinds(
  kindsText: string,
  conclusion: "" | WorkflowConclusion,
): string[] | undefined {
  const parsed: string[] = [];
  for (const token of kindsText.split(",")) {
    const normalized = token.trim().toLowerCase();
    if (!normalized) continue;
    if (!WAIT_EVENT_KIND_PATTERN.test(normalized)) {
      throw new Error(translate(m.waitEventKeyRequired));
    }
    if (!parsed.includes(normalized)) {
      parsed.push(normalized);
    }
  }
  if (conclusion) {
    // Match backend P1-9: fold bare workflow_finished into workflow_finished:<conclusion>.
    const filtered = parsed.filter((entry) => entry !== "workflow_finished");
    const qualified = `workflow_finished:${conclusion}`;
    if (!filtered.includes(qualified)) {
      filtered.push(qualified);
    }
    return filtered;
  }
  return parsed.length > 0 ? parsed : undefined;
}

export function draftFromRoutine(
  routine: TeamHubScheduledRoutine,
): RoutineDraft {
  if (!isEditableRoutine(routine)) {
    throw new Error(translate(m.minuteIntervalAgentOnly));
  }
  const base = emptyRoutineDraft();
  const kind = routine.cadence.kind;
  const hour = String(routine.cadence.hour ?? 9).padStart(2, "0");
  const minute = String(routine.cadence.minute ?? 0).padStart(2, "0");
  const weekdays =
    Array.isArray(routine.cadence.weekdays) &&
    routine.cadence.weekdays.length > 0
      ? routine.cadence.weekdays
      : (["monday"] as (typeof WEEKDAYS)[number][]);
  const isWatchPr = Boolean(routine.watch_pr);
  const mode: AutomationEditorMode = isWatchPr
    ? "watch_pr"
    : kind === "once"
      ? "once"
      : kind === "once_wait"
        ? "once_wait"
        : "recurring";
  const intervalHours = routine.cadence.interval_hours ?? 1;
  const intervalMinutes =
    kind === "every_n_minutes"
      ? (routine.cadence.interval_minutes ?? 10)
      : kind === "every_n_hours"
        ? intervalHours * 60
        : base.intervalMinutes;
  const waitSource: EditableWaitEventSource =
    routine.cadence.wait_event_source === "linear" ||
    routine.cadence.wait_event_source === "webhook"
      ? routine.cadence.wait_event_source
      : "github";
  const { conclusion, otherKinds } = extractWorkflowConclusionFromKinds(
    routine.cadence.wait_event_kinds,
  );
  const runAt =
    typeof routine.cadence.run_at === "string" && routine.cadence.run_at
      ? localDateTime(routine.cadence.run_at)
      : "";
  const rawMaxAttempts = routine.watch_pr?.max_attempts;
  const watchPrMaxAttempts: 1 | 2 | 3 =
    rawMaxAttempts === 1 || rawMaxAttempts === 3 ? rawMaxAttempts : 2;
  const runsInMode: TeamHubRoutineRunsInMode =
    routine.runs_in_mode === "new_thread" ||
    routine.runs_in_mode === "fresh_session"
      ? routine.runs_in_mode
      : "room";
  const resultsToMode: TeamHubRoutineResultsToMode =
    runsInMode === "new_thread"
      ? "thread"
      : routine.results_to_mode === "thread" ||
          routine.results_to_mode === "none"
        ? routine.results_to_mode
        : "room";

  return {
    ...base,
    mode,
    instruction:
      typeof routine.instruction === "string" ? routine.instruction : "",
    kind,
    time: kind === "once" && runAt ? runAt.slice(11, 16) : `${hour}:${minute}`,
    weekdays,
    timezone:
      kind === "every_n_hours"
        ? browserTimeZone()
        : routine.cadence.timezone || browserTimeZone(),
    intervalHours,
    intervalMinutes,
    runAt,
    cronExpression:
      typeof routine.cadence.cron_expression === "string" &&
      routine.cadence.cron_expression.trim()
        ? routine.cadence.cron_expression
        : base.cronExpression,
    waitEventSource: waitSource,
    waitEventKey:
      typeof routine.cadence.wait_event_key === "string"
        ? routine.cadence.wait_event_key
        : "",
    waitEventKindsText: otherKinds.join(", "),
    waitWorkflowConclusion: conclusion,
    waitDeadlinePreset: runAt ? "custom" : "default",
    watchPr: routine.watch_pr?.pr_subject ?? "",
    watchPrDurationPreset: runAt ? "custom" : "2h",
    watchPrMaxAttempts,
    modelOverride:
      typeof routine.model_override === "string" ? routine.model_override : "",
    reasoningEffortOverride: routine.reasoning_effort_override ?? "",
    precheckCommand:
      typeof routine.precheck_command === "string"
        ? routine.precheck_command
        : "",
    missedRunGraceMinutes:
      typeof routine.missed_run_grace_minutes === "number"
        ? String(routine.missed_run_grace_minutes)
        : "",
    runsInMode,
    resultsToMode,
    workItemId:
      typeof routine.work_item_id === "string"
        ? routine.work_item_id
        : (routine.watch_pr?.work_item_id ?? ""),
  };
}

export function localDateTime(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function resolveWaitDeadlineIso(
  preset: WaitDeadlinePreset,
  runAt: string,
  nowMs = Date.now(),
): string {
  if (preset === "2h") {
    return new Date(nowMs + 2 * 60 * 60 * 1000).toISOString();
  }
  if (preset === "24h") {
    return new Date(nowMs + 24 * 60 * 60 * 1000).toISOString();
  }
  if (preset === "7d") {
    return new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString();
  }
  if (preset === "custom") {
    const parsed = new Date(runAt);
    if (!runAt || Number.isNaN(parsed.getTime()) || parsed.getTime() <= nowMs) {
      throw new Error(translate(m.waitTimeoutPastError));
    }
    return parsed.toISOString();
  }
  return new Date(nowMs + DEFAULT_ONCE_WAIT_TTL_MS).toISOString();
}

export function cadenceFromDraft(
  draft: RoutineDraft,
  nowMs = Date.now(),
): TeamHubRoutineCadence {
  const timezone = draft.timezone.trim() || browserTimeZone();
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
  if (draft.kind === "every_n_minutes") {
    const mins = draft.intervalMinutes;
    if (
      !Number.isInteger(mins) ||
      mins < 10 ||
      mins > 10_080 ||
      mins % 10 !== 0
    ) {
      throw new Error(translate(m.intervalMinutesInvalid));
    }
    return {
      kind: "every_n_minutes",
      timezone,
      interval_minutes: mins,
    };
  }
  if (draft.kind === "cron") {
    const cronError = validateCronExpressionClient(draft.cronExpression);
    if (cronError) {
      throw new Error(cronError);
    }
    return {
      kind: "cron",
      timezone,
      cron_expression: draft.cronExpression.trim().replace(/\s+/gu, " "),
    };
  }
  if (draft.kind === "once_wait") {
    const rawKey = draft.waitEventKey.trim();
    if (!rawKey) {
      throw new Error(translate(m.waitEventKeyRequired));
    }
    const normalizedKey =
      draft.waitEventSource === "github"
        ? (normalizeGitHubWorkflowRunKey(rawKey) ??
          normalizeGitHubPrReference(rawKey) ??
          rawKey.toLowerCase())
        : rawKey.toLowerCase();
    const waitKinds = composeWaitEventKinds(
      draft.waitEventKindsText,
      draft.waitEventSource === "github" ? draft.waitWorkflowConclusion : "",
    );
    const runAtIso = resolveWaitDeadlineIso(
      draft.waitDeadlinePreset,
      draft.runAt,
      nowMs,
    );
    return {
      kind: "once_wait",
      timezone,
      run_at: runAtIso,
      wait_event_source: draft.waitEventSource,
      wait_event_key: normalizedKey,
      ...(waitKinds && waitKinds.length > 0
        ? { wait_event_kinds: waitKinds }
        : {}),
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
 * Validates `runs_in_mode` + `results_to_mode` + target Agent against
 * TeamHub's `ValidateOrchestrationCombination` constraints.
 */
export function validateOrchestrationModes(
  runsInMode: TeamHubRoutineRunsInMode,
  resultsToMode: TeamHubRoutineResultsToMode,
  hasMention: boolean,
  t: Translate = translate,
): string | null {
  if (runsInMode === "new_thread" && resultsToMode !== "thread") {
    return t(m.resultsToNewThreadLockedHint);
  }
  if (
    (runsInMode === "fresh_session" || resultsToMode === "none") &&
    !hasMention
  ) {
    return t(m.orchestrationRequiresAgentHint);
  }
  if (runsInMode === "fresh_session" && resultsToMode === "thread") {
    return t(m.resultsToNewThreadLockedHint);
  }
  return null;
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
