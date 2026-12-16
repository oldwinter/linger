import type {
  TeamHubRoutine,
  TeamHubRoutineCadence,
  TeamHubRoutineEventRule,
  TeamHubRoutineReasoningEffort,
  TeamHubRoutineResultsToMode,
  TeamHubRoutineRunsInMode,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";
import { type Translate, formatLocale, translate } from "@/i18n/language";

import { routineFallbackMessages as fallbackMessages } from "@/features/routines/routine-fallback.messages";
import {
  sanitizeEventRulesForSubmit,
  validateEventRulesClient,
} from "./routine-event-rules";
import {
  describeRRuleExpression,
  stripRRulePrefix,
  validateRRuleClient,
} from "./routine-rrule";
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
export type EditableWaitEventSource =
  | "github"
  | "linear"
  | "webhook"
  | "channel";
export type WaitEventSourceValue = EditableWaitEventSource | (string & {});
export type RunsInModeValue = TeamHubRoutineRunsInMode | (string & {});
export type ResultsToModeValue = TeamHubRoutineResultsToMode | (string & {});
export type AutomationEditorMode =
  | "recurring"
  | "rrule"
  | "once"
  | "once_wait"
  | "watch_pr"
  | "event_listener";
export type WaitDeadlinePreset = "default" | "2h" | "24h" | "7d" | "custom";
export type WatchPrDurationPreset = "2h" | "6h" | "24h" | "7d" | "custom";

export const KNOWN_EDITABLE_WAIT_SOURCES = new Set<string>([
  "github",
  "linear",
  "webhook",
  "channel",
]);
export const KNOWN_RUNS_IN_MODES = new Set<string>([
  "room",
  "new_thread",
  "fresh_session",
]);
export const KNOWN_RESULTS_TO_MODES = new Set<string>([
  "room",
  "thread",
  "none",
]);

export type CadenceKind = TeamHubRoutineCadence["kind"];
export type EditableCadenceKind = CadenceKind;

const EDITABLE_CADENCE_KINDS = new Set<string>([
  "daily",
  "weekly",
  "every_n_hours",
  "every_n_minutes",
  "once",
  "cron",
  "rrule",
  "once_wait",
  "event_listener",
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
  /** Original server ISO run_at timestamp so sub-minute seconds survive lossless edits. */
  sourceRunAtIso?: string;
  /** Local date-time formatted from sourceRunAtIso at load time. */
  sourceRunAtLocal?: string;
  cronExpression: string;
  /** Preserved verbatim when editing an `rrule` Automation's metadata. */
  rruleExpression: string;
  waitEventSource: WaitEventSourceValue;
  waitEventKey: string;
  /** Comma-separated optional event kinds (includes workflow_finished even when a conclusion is active). */
  waitEventKindsText: string;
  waitWorkflowConclusion: "" | WorkflowConclusion;
  waitDeadlinePreset: WaitDeadlinePreset;
  watchPr: string;
  watchPrDurationPreset: WatchPrDurationPreset;
  watchPrMaxAttempts: 1 | 2 | 3;
  /** Preserved verbatim when editing an `event_listener` Automation. */
  eventRules: TeamHubRoutineEventRule[];
  // Quiet Automation & Missing-Source contract (both default ON)
  quietWhenUnchanged: boolean;
  failLoudOnMissingSource: boolean;
  // Advanced options (all lossless on round-trip)
  modelOverride: string;
  reasoningEffortOverride: "" | TeamHubRoutineReasoningEffort;
  precheckCommand: string;
  missedRunGraceMinutes: string;
  runsInMode: RunsInModeValue;
  resultsToMode: ResultsToModeValue;
  resultsToTarget: string;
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
  rruleExpression: "",
  waitEventSource: "github",
  waitEventKey: "",
  waitEventKindsText: "",
  waitWorkflowConclusion: "",
  waitDeadlinePreset: "default",
  watchPr: "",
  watchPrDurationPreset: "2h",
  watchPrMaxAttempts: 2,
  eventRules: [],
  quietWhenUnchanged: true,
  failLoudOnMissingSource: true,
  modelOverride: "",
  reasoningEffortOverride: "",
  precheckCommand: "",
  missedRunGraceMinutes: "",
  runsInMode: "room",
  resultsToMode: "room",
  resultsToTarget: "",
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

/**
 * Reports whether a disabled `once` or `once_wait` Automation has already
 * completed (past its run_at/deadline, watch-pr reached a terminal paused_reason,
 * or a plain once_wait fired early via `event_triggered` / `deadline_triggered`).
 */
export function isCompletedOneShotRoutine(
  routine: TeamHubRoutine,
  nowMs = Date.now(),
): boolean {
  if (routine.enabled || !isScheduled(routine)) return false;
  if (routine.cadence.kind === "once") {
    const at = Date.parse(
      typeof routine.cadence.run_at === "string" ? routine.cadence.run_at : "",
    );
    return !Number.isNaN(at) && at <= nowMs;
  }
  if (routine.cadence.kind === "once_wait") {
    if (routine.watch_pr) {
      if (routine.watch_pr.paused_reason) return true;
    } else if (
      routine.last_fire_status === "event_triggered" ||
      routine.last_fire_status === "deadline_triggered"
    ) {
      return true;
    }
    const at = Date.parse(
      typeof routine.cadence.run_at === "string" ? routine.cadence.run_at : "",
    );
    return !Number.isNaN(at) && at <= nowMs;
  }
  if (routine.cadence.kind === "rrule") {
    return routine.last_fire_status === "rrule_completed";
  }
  return false;
}

/** Whether a scheduled Automation also expands into a quick detail preview row. */
export function isInspectableRoutine(
  routine: TeamHubScheduledRoutine,
): boolean {
  const kind = routine?.cadence?.kind;
  return (
    kind === "cron" ||
    kind === "rrule" ||
    kind === "once_wait" ||
    kind === "event_listener"
  );
}

const SENSITIVE_RULE_VALUE_RE =
  /\/hooks\/v1\/[^\s"'`]+|\bwh_[A-Za-z0-9_-]{8,}\b|\bwhsec_[A-Za-z0-9+/=_-]{6,}|\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9_]{6,}|\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}|\b(?:github_pat_[A-Za-z0-9_]{6,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,})|\bxox[baprs]-[A-Za-z0-9-]{8,}|\blin_api_[A-Za-z0-9_-]{8,}|\bAKIA[A-Z0-9_-]{8,}|\b(?:ASIA|ABIA|ACCA)[A-Z0-9]{16}\b|\b(?:bearer|basic)[ \t]+\S{8,}/iu;

const EXTERNAL_TARGET_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const LINEAR_ISSUE_KEY_RE = /^[A-Za-z][A-Za-z0-9]{0,15}-[1-9]\d*$/u;
const EXTERNAL_SECRET_PREFIXES = [
  "xox[baprs]-",
  "sk_[a-z0-9]+_",
  "gh[pousr]_",
  "lin_api_",
  "whsec_",
  "hooks\\.slack\\.com",
  "bearer_",
] as const;
const EXTERNAL_SECRET_PREFIX_RE = new RegExp(
  `^(?:${EXTERNAL_SECRET_PREFIXES.join("|")})`,
  "iu",
);

function isSafeExternalToken(token: string): boolean {
  return (
    EXTERNAL_TARGET_TOKEN_RE.test(token) &&
    !EXTERNAL_SECRET_PREFIX_RE.test(token) &&
    !SENSITIVE_RULE_VALUE_RE.test(token)
  );
}

/**
 * Validates and sanitizes an external delivery target (`results_to_target`)
 * before rendering it in chips, badges, selects, or search projections.
 * Secret-shaped or malformed targets return `""` so callers fall back to a
 * generic localized label without leaking raw strings.
 */
export function sanitizeExternalTargetDisplay(
  raw: string | null | undefined,
  mode?: string | null,
): string {
  if (typeof raw !== "string") return "";
  let cleaned = raw.trim();
  if (!cleaned || cleaned.length > 256 || /[\s\r\n\0/\\]/u.test(cleaned)) {
    return "";
  }
  if (SENSITIVE_RULE_VALUE_RE.test(cleaned)) {
    return "";
  }
  if (mode === "linear_issue") {
    cleaned = cleaned.replace(/^linear:/iu, "").trim();
    const colonIdx = cleaned.indexOf(":");
    if (colonIdx === -1) {
      return LINEAR_ISSUE_KEY_RE.test(cleaned) ? cleaned.toUpperCase() : "";
    }
    const scope = cleaned.slice(0, colonIdx).trim();
    const issueKey = cleaned.slice(colonIdx + 1).trim();
    if (
      issueKey.includes(":") ||
      !isSafeExternalToken(scope) ||
      !LINEAR_ISSUE_KEY_RE.test(issueKey)
    ) {
      return "";
    }
    return `${scope}:${issueKey.toUpperCase()}`;
  }
  cleaned = cleaned
    .replace(/^channel:/iu, "")
    .replace(/^#/u, "")
    .trim();
  const colonIdx = cleaned.indexOf(":");
  if (colonIdx === -1) {
    return isSafeExternalToken(cleaned) ? cleaned : "";
  }
  const scope = cleaned.slice(0, colonIdx).trim();
  const channel = cleaned.slice(colonIdx + 1).trim();
  if (
    channel.includes(":") ||
    !isSafeExternalToken(scope) ||
    !isSafeExternalToken(channel)
  ) {
    return "";
  }
  return `${scope}:${channel}`;
}

function formatSafeRuleValue(raw: string, maxLen = 48): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (SENSITIVE_RULE_VALUE_RE.test(trimmed)) return "•••";
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
}

/**
 * Formats one structured `--on` rule into a compact, redacted chip label.
 * Sensitive values (`webhook_id`, `contains`, and secret-shaped `subject`
 * strings) are always masked as `•••` so UI chips never leak secrets or raw
 * webhook handles.
 */
export function formatEventRuleChip(
  rule: TeamHubRoutineEventRule | null | undefined,
): string {
  if (!rule || typeof rule !== "object") return "";
  const source = typeof rule.source === "string" ? rule.source.trim() : "";
  const event = typeof rule.event === "string" ? rule.event.trim() : "";
  const head = [source, event].filter(Boolean).join(".");
  const parts: string[] = head ? [head] : [];
  if (Array.isArray(rule.in) && rule.in.length > 0) {
    const channels = rule.in.filter((v): v is string => typeof v === "string");
    if (channels.length > 0) {
      parts.push(`in=${formatSafeRuleValue(channels.join(","))}`);
    }
  }
  if (typeof rule.subject === "string" && rule.subject.trim()) {
    parts.push(`subject=${formatSafeRuleValue(rule.subject)}`);
  }
  if (typeof rule.project === "string" && rule.project.trim()) {
    parts.push(`project=${formatSafeRuleValue(rule.project)}`);
  }
  if (typeof rule.label === "string" && rule.label.trim()) {
    parts.push(`label=${formatSafeRuleValue(rule.label)}`);
  }
  if (typeof rule.on === "string" && rule.on.trim()) {
    parts.push(`on=${formatSafeRuleValue(rule.on)}`);
  }
  if (Array.isArray(rule.from) && rule.from.length > 0) {
    const senders = rule.from.filter((v): v is string => typeof v === "string");
    if (senders.length > 0) {
      parts.push(`from=${formatSafeRuleValue(senders.join(","))}`);
    }
  }
  if (Array.isArray(rule.except) && rule.except.length > 0) {
    const excluded = rule.except.filter(
      (v): v is string => typeof v === "string",
    );
    if (excluded.length > 0) {
      parts.push(`except=${formatSafeRuleValue(excluded.join(","))}`);
    }
  }
  if (typeof rule.contains === "string" && rule.contains.trim()) {
    parts.push("contains=•••");
  }
  if (typeof rule.webhook_id === "string" && rule.webhook_id.trim()) {
    parts.push("webhook_id=•••");
  }
  return parts.join(" ");
}

/** Returns the structured `--on` rules on a routine cadence, if any. */
export function routineEventRules(
  cadence: TeamHubRoutineCadence | null | undefined,
): readonly TeamHubRoutineEventRule[] {
  if (!cadence || cadence.kind !== "event_listener") return [];
  return Array.isArray(cadence.event_rules)
    ? cadence.event_rules.filter(
        (rule): rule is TeamHubRoutineEventRule =>
          Boolean(rule) && typeof rule === "object",
      )
    : [];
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
  source: WaitEventSourceValue | null | undefined,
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
    case "channel":
      return t(m.eventSourceChannel);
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

const CRON_MONTH_NAMES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const CRON_WEEKDAY_NUMBERS: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

function parseCronFieldAtom(
  raw: string,
  min: number,
  max: number,
  names?: Record<string, number>,
): number | undefined {
  if (!raw) return undefined;
  if (names) {
    const lower = raw.toLowerCase();
    if (Object.hasOwn(names, lower)) {
      return names[lower];
    }
  }
  return parseCronInt(raw, min, max);
}

function parseCronFieldValues(
  field: string,
  min: number,
  max: number,
  options?: {
    names?: Record<string, number>;
    wrapSunday?: boolean;
  },
): { values: number[]; wildcard: boolean } | null {
  const trimmed = field.trim();
  if (!trimmed) return null;
  const wrap = Boolean(options?.wrapSunday);
  const addVal = (set: Set<number>, v: number) => {
    set.add(wrap && v === 7 ? 0 : v);
  };
  if (trimmed === "*") {
    const set = new Set<number>();
    for (let v = min; v <= max; v += 1) addVal(set, v);
    return { values: [...set].sort((a, b) => a - b), wildcard: true };
  }
  const values = new Set<number>();
  for (const rawSegment of trimmed.split(",")) {
    const segment = rawSegment.trim();
    if (!segment) return null;
    const [rangePart, stepPart, extra] = segment.split("/");
    if (extra !== undefined || !rangePart) return null;
    const step = stepPart !== undefined ? parseCronInt(stepPart, 1, max) : 1;
    if (step === undefined || step <= 0) return null;
    if (rangePart === "*") {
      for (let v = min; v <= max; v += step) addVal(values, v);
    } else if (rangePart.includes("-")) {
      const [startRaw, endRaw, rangeExtra] = rangePart.split("-");
      if (rangeExtra !== undefined || !startRaw || !endRaw) return null;
      const start = parseCronFieldAtom(startRaw, min, max, options?.names);
      const end = parseCronFieldAtom(endRaw, min, max, options?.names);
      if (start === undefined || end === undefined || start > end) return null;
      for (let v = start; v <= end; v += step) addVal(values, v);
    } else {
      const val = parseCronFieldAtom(rangePart, min, max, options?.names);
      if (val === undefined) return null;
      if (stepPart !== undefined) {
        for (let v = val; v <= max; v += step) addVal(values, v);
      } else {
        addVal(values, val);
      }
    }
  }
  if (values.size === 0) return null;
  return { values: [...values].sort((a, b) => a - b), wildcard: false };
}

function cronHasConsecutiveMatchingDays(
  domSet: ReadonlySet<number>,
  domWildcard: boolean,
  monthSet: ReadonlySet<number>,
  dowSet: ReadonlySet<number>,
  dowWildcard: boolean,
): boolean {
  const matchesDay = (day: number, weekday: number) => {
    if (domWildcard && dowWildcard) return true;
    if (domWildcard) return dowSet.has(weekday);
    if (dowWildcard) return domSet.has(day);
    return domSet.has(day) || dowSet.has(weekday);
  };
  let prevMatched = false;
  const cursor = new Date(Date.UTC(2024, 0, 1));
  const endMs = Date.UTC(2052, 0, 2);
  while (cursor.getTime() <= endMs) {
    const matched =
      monthSet.has(cursor.getUTCMonth() + 1) &&
      matchesDay(cursor.getUTCDate(), cursor.getUTCDay());
    if (matched && prevMatched) {
      return true;
    }
    prevMatched = matched;
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return false;
}

/**
 * Client-side 5-field cron validator matching TeamHub's ≥10-minute minimum
 * interval policy across within-hour, adjacent-hour, and midnight boundaries.
 * Returns null when valid, or a localized error message.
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
  const [minuteField, hourField, domField, monthField, dowField] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];
  const parsedMinutes = parseCronFieldValues(minuteField, 0, 59);
  const parsedHours = parseCronFieldValues(hourField, 0, 23);
  const parsedDom = parseCronFieldValues(domField, 1, 31);
  const parsedMonth = parseCronFieldValues(monthField, 1, 12, {
    names: CRON_MONTH_NAMES,
  });
  const parsedDow = parseCronFieldValues(dowField, 0, 7, {
    names: CRON_WEEKDAY_NUMBERS,
    wrapSunday: true,
  });
  if (
    !parsedMinutes ||
    !parsedHours ||
    !parsedDom ||
    !parsedMonth ||
    !parsedDow
  ) {
    return t(m.cronInvalid);
  }
  const minutes = parsedMinutes.values;
  if (minutes.length > 1) {
    for (let i = 1; i < minutes.length; i += 1) {
      if (minutes[i]! - minutes[i - 1]! < 10) {
        return t(m.cronTooFrequent);
      }
    }
    // Check wrap-around across the hour boundary only when consecutive hours can fire.
    const wrapGap = 60 - minutes[minutes.length - 1]! + minutes[0]!;
    if (wrapGap < 10) {
      const hourSet = new Set(parsedHours.values);
      for (let h = 0; h < 23; h += 1) {
        if (hourSet.has(h) && hourSet.has(h + 1)) {
          return t(m.cronTooFrequent);
        }
      }
      if (
        hourSet.has(23) &&
        hourSet.has(0) &&
        cronHasConsecutiveMatchingDays(
          new Set(parsedDom.values),
          parsedDom.wildcard,
          new Set(parsedMonth.values),
          new Set(parsedDow.values),
          parsedDow.wildcard,
        )
      ) {
        return t(m.cronTooFrequent);
      }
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
        if (!otherKinds.includes("workflow_finished")) {
          otherKinds.push("workflow_finished");
        }
        continue;
      }
    }
    if (!otherKinds.includes(normalized)) {
      otherKinds.push(normalized);
    }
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
    // Match backend P1-9: fold bare workflow_finished into workflow_finished:<conclusion> in place.
    const qualified = `workflow_finished:${conclusion}`;
    const bareIdx = parsed.indexOf("workflow_finished");
    if (bareIdx >= 0) {
      const next = [...parsed];
      if (next.includes(qualified)) {
        next.splice(bareIdx, 1);
      } else {
        next[bareIdx] = qualified;
      }
      return next;
    }
    if (!parsed.includes(qualified)) {
      return [...parsed, qualified];
    }
    return parsed;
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
  const isWatchPr = kind === "once_wait" && Boolean(routine.watch_pr);
  const mode: AutomationEditorMode =
    kind === "event_listener"
      ? "event_listener"
      : kind === "rrule"
        ? "rrule"
        : isWatchPr
          ? "watch_pr"
          : kind === "once"
            ? "once"
            : kind === "once_wait"
              ? "once_wait"
              : "recurring";
  const eventRules = routineEventRules(routine.cadence).map((rule) => ({
    ...rule,
    ...(Array.isArray(rule.in) ? { in: [...rule.in] } : {}),
    ...(Array.isArray(rule.from) ? { from: [...rule.from] } : {}),
    ...(Array.isArray(rule.except) ? { except: [...rule.except] } : {}),
  }));
  const intervalHours = routine.cadence.interval_hours ?? 1;
  const intervalMinutes =
    kind === "every_n_minutes"
      ? (routine.cadence.interval_minutes ?? 10)
      : kind === "every_n_hours"
        ? intervalHours * 60
        : base.intervalMinutes;
  const rawWaitSource =
    typeof routine.cadence.wait_event_source === "string"
      ? routine.cadence.wait_event_source.trim()
      : "";
  const waitSource: WaitEventSourceValue = rawWaitSource || "github";
  const { conclusion, otherKinds } = extractWorkflowConclusionFromKinds(
    routine.cadence.wait_event_kinds,
  );
  const sourceRunAtIso =
    typeof routine.cadence.run_at === "string" && routine.cadence.run_at.trim()
      ? routine.cadence.run_at.trim()
      : undefined;
  const runAt = sourceRunAtIso ? localDateTime(sourceRunAtIso) : "";
  const rawMaxAttempts = isWatchPr ? routine.watch_pr?.max_attempts : undefined;
  const watchPrMaxAttempts: 1 | 2 | 3 =
    rawMaxAttempts === 1 || rawMaxAttempts === 3 ? rawMaxAttempts : 2;
  const rawRunsInMode =
    typeof routine.runs_in_mode === "string" ? routine.runs_in_mode.trim() : "";
  const runsInMode: RunsInModeValue = rawRunsInMode || "room";
  const rawResultsToMode =
    typeof routine.results_to_mode === "string"
      ? routine.results_to_mode.trim()
      : "";
  const resultsToMode: ResultsToModeValue =
    rawResultsToMode || (runsInMode === "new_thread" ? "thread" : "room");

  return {
    ...base,
    mode,
    instruction:
      typeof routine.instruction === "string" ? routine.instruction : "",
    kind,
    time: kind === "once" && runAt ? runAt.slice(11, 16) : `${hour}:${minute}`,
    weekdays,
    timezone:
      !routine.cadence.timezone ||
      /^local(time)?$/i.test(routine.cadence.timezone.trim())
        ? browserTimeZone()
        : routine.cadence.timezone,
    intervalHours,
    intervalMinutes,
    runAt,
    ...(sourceRunAtIso ? { sourceRunAtIso } : {}),
    ...(runAt ? { sourceRunAtLocal: runAt } : {}),
    cronExpression:
      typeof routine.cadence.cron_expression === "string" &&
      routine.cadence.cron_expression.trim()
        ? routine.cadence.cron_expression
        : base.cronExpression,
    rruleExpression:
      typeof routine.cadence.rrule === "string"
        ? routine.cadence.rrule.trim()
        : "",
    waitEventSource: waitSource,
    waitEventKey:
      typeof routine.cadence.wait_event_key === "string"
        ? routine.cadence.wait_event_key
        : "",
    waitEventKindsText: otherKinds.join(", "),
    waitWorkflowConclusion: conclusion,
    waitDeadlinePreset: runAt ? "custom" : "default",
    watchPr: isWatchPr ? (routine.watch_pr?.pr_subject ?? "") : "",
    watchPrDurationPreset: runAt ? "custom" : "2h",
    watchPrMaxAttempts,
    eventRules,
    quietWhenUnchanged: routine.quiet_when_unchanged ?? true,
    failLoudOnMissingSource: routine.fail_loud_on_missing_source ?? true,
    modelOverride:
      typeof routine.model_override === "string" ? routine.model_override : "",
    reasoningEffortOverride: routine.reasoning_effort_override ?? "",
    precheckCommand:
      kind === "event_listener"
        ? ""
        : typeof routine.precheck_command === "string"
          ? routine.precheck_command
          : "",
    missedRunGraceMinutes:
      typeof routine.missed_run_grace_minutes === "number"
        ? String(routine.missed_run_grace_minutes)
        : "",
    runsInMode,
    resultsToMode,
    resultsToTarget:
      typeof routine.results_to_target === "string"
        ? routine.results_to_target.trim()
        : "",
    workItemId:
      typeof routine.work_item_id === "string"
        ? routine.work_item_id
        : isWatchPr
          ? (routine.watch_pr?.work_item_id ?? "")
          : "",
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
  preserved?: { sourceRunAtIso?: string; sourceRunAtLocal?: string },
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
    if (
      preserved?.sourceRunAtIso &&
      preserved.sourceRunAtLocal &&
      runAt === preserved.sourceRunAtLocal
    ) {
      const parsedPreserved = Date.parse(preserved.sourceRunAtIso);
      if (!Number.isNaN(parsedPreserved) && parsedPreserved > nowMs) {
        return preserved.sourceRunAtIso;
      }
    }
    const parsed = new Date(runAt);
    if (!runAt || Number.isNaN(parsed.getTime()) || parsed.getTime() <= nowMs) {
      throw new Error(translate(m.waitTimeoutPastError));
    }
    return parsed.toISOString();
  }
  return new Date(nowMs + DEFAULT_ONCE_WAIT_TTL_MS).toISOString();
}

export function resolveWatchPrDeadlineIso(
  preset: WatchPrDurationPreset,
  runAt: string,
  nowMs = Date.now(),
  preserved?: { sourceRunAtIso?: string; sourceRunAtLocal?: string },
): string {
  const hoursByPreset: Record<
    Exclude<WatchPrDurationPreset, "custom">,
    number
  > = {
    "2h": 2,
    "6h": 6,
    "24h": 24,
    "7d": 24 * 7,
  };
  if (preset === "custom") {
    if (
      preserved?.sourceRunAtIso &&
      preserved.sourceRunAtLocal &&
      runAt === preserved.sourceRunAtLocal
    ) {
      const parsedPreserved = Date.parse(preserved.sourceRunAtIso);
      if (!Number.isNaN(parsedPreserved) && parsedPreserved > nowMs) {
        return preserved.sourceRunAtIso;
      }
    }
    const parsed = new Date(runAt);
    if (!runAt || Number.isNaN(parsed.getTime()) || parsed.getTime() <= nowMs) {
      throw new Error(translate(m.waitTimeoutPastError));
    }
    return parsed.toISOString();
  }
  return new Date(nowMs + hoursByPreset[preset] * 60 * 60 * 1000).toISOString();
}

export function cadenceFromDraft(
  draft: RoutineDraft,
  nowMs = Date.now(),
): TeamHubRoutineCadence {
  const timezone = draft.timezone.trim() || browserTimeZone();
  if (draft.kind === "once") {
    if (
      draft.sourceRunAtIso &&
      draft.sourceRunAtLocal &&
      draft.runAt === draft.sourceRunAtLocal
    ) {
      return { kind: "once", timezone, run_at: draft.sourceRunAtIso };
    }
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
  if (draft.kind === "rrule") {
    const rruleError = validateRRuleClient(draft.rruleExpression);
    if (rruleError) {
      throw new Error(rruleError);
    }
    return {
      kind: "rrule",
      timezone,
      rrule: stripRRulePrefix(draft.rruleExpression),
    };
  }
  if (draft.kind === "event_listener") {
    const cleanedRules = sanitizeEventRulesForSubmit(draft.eventRules);
    const rulesError = validateEventRulesClient(cleanedRules);
    if (rulesError) {
      throw new Error(rulesError);
    }
    return {
      kind: "event_listener",
      timezone,
      event_rules: cleanedRules,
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
      {
        sourceRunAtIso: draft.sourceRunAtIso,
        sourceRunAtLocal: draft.sourceRunAtLocal,
      },
    );
    return {
      kind: "once_wait",
      timezone,
      run_at: runAtIso,
      wait_event_source:
        draft.waitEventSource as TeamHubRoutineCadence["wait_event_source"],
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
 * Reports whether any cadence-defining field differs between the initial loaded
 * draft and the current edited draft. Used to omit unchanged `cadence` from
 * PATCH requests so renaming or editing non-schedule fields never resets timers
 * or truncates sub-minute ISO timestamps.
 */
export function hasCadenceDraftChanged(
  initial: RoutineDraft,
  current: RoutineDraft,
): boolean {
  if (initial.mode !== current.mode) return true;
  if (
    current.kind !== "event_listener" &&
    initial.timezone.trim() !== current.timezone.trim()
  ) {
    return true;
  }
  if (current.mode === "watch_pr") {
    return (
      initial.watchPrDurationPreset !== current.watchPrDurationPreset ||
      initial.runAt !== current.runAt
    );
  }
  if (initial.kind !== current.kind) return true;
  switch (current.kind) {
    case "rrule":
      return (
        stripRRulePrefix(initial.rruleExpression).toUpperCase() !==
        stripRRulePrefix(current.rruleExpression).toUpperCase()
      );
    case "daily":
      return initial.time !== current.time;
    case "weekly": {
      const leftDays = WEEKDAYS.filter((d) => initial.weekdays.includes(d));
      const rightDays = WEEKDAYS.filter((d) => current.weekdays.includes(d));
      return (
        initial.time !== current.time ||
        leftDays.join(",") !== rightDays.join(",")
      );
    }
    case "every_n_hours":
      return initial.intervalHours !== current.intervalHours;
    case "every_n_minutes":
      return initial.intervalMinutes !== current.intervalMinutes;
    case "cron":
      return (
        initial.cronExpression.trim().replace(/\s+/gu, " ") !==
        current.cronExpression.trim().replace(/\s+/gu, " ")
      );
    case "once":
      return initial.runAt !== current.runAt;
    case "once_wait":
      return (
        initial.waitEventSource !== current.waitEventSource ||
        initial.waitEventKey.trim() !== current.waitEventKey.trim() ||
        initial.waitEventKindsText.trim() !==
          current.waitEventKindsText.trim() ||
        initial.waitWorkflowConclusion !== current.waitWorkflowConclusion ||
        initial.waitDeadlinePreset !== current.waitDeadlinePreset ||
        initial.runAt !== current.runAt
      );
    case "event_listener":
      return (
        JSON.stringify(initial.eventRules) !==
        JSON.stringify(current.eventRules)
      );
    default:
      return false;
  }
}

/**
 * Validates `runs_in_mode` + `results_to_mode` + target Agent against
 * TeamHub's `ValidateOrchestrationCombination` constraints. Unknown future
 * backend enum values pass through unchanged without blocking edits.
 */
export function validateOrchestrationModes(
  runsInMode: RunsInModeValue,
  resultsToMode: ResultsToModeValue,
  hasMention: boolean,
  t: Translate = translate,
): string | null {
  if (!KNOWN_RUNS_IN_MODES.has(runsInMode)) {
    return null;
  }
  if (
    resultsToMode === "external_channel" ||
    resultsToMode === "linear_issue"
  ) {
    if (runsInMode === "new_thread") {
      return t(m.resultsToNewThreadLockedHint);
    }
    if (!hasMention) {
      return t(m.orchestrationRequiresAgentHint);
    }
    return null;
  }
  if (!KNOWN_RESULTS_TO_MODES.has(resultsToMode)) {
    return null;
  }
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
  if (cadence.kind === "rrule") {
    const described = describeRRuleExpression(cadence.rrule, t);
    if (described) return described;
    return t(m.rruleSchedule, {
      expression: cadence.rrule ?? "FREQ=DAILY",
    });
  }
  if (cadence.kind === "event_listener") {
    const rules = routineEventRules(cadence);
    if (rules.length === 0) {
      return t(m.eventListenerSummaryEmpty);
    }
    const first = formatEventRuleChip(rules[0]);
    if (rules.length === 1) {
      return t(m.eventListenerSummarySingle, { rule: first });
    }
    return t(m.eventListenerSummaryMultiple, {
      rule: first,
      extra: rules.length - 1,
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
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    return { day: "—", distance: "" };
  }
  const safeNow =
    now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const startOf = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((startOf(date) - startOf(safeNow)) / 86_400_000);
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
