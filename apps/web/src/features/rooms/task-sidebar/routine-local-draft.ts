import { isRecord } from "@linger/service-kit";

import {
  KNOWN_EDITABLE_WAIT_SOURCES,
  KNOWN_RESULTS_TO_MODES,
  KNOWN_RUNS_IN_MODES,
  type RoutineDraft,
  WEEKDAYS,
  WORKFLOW_CONCLUSIONS,
} from "./routine-cadence";
import {
  containsSensitiveRuleValue,
  getEventSourceSpec,
  MAX_EVENT_LISTENER_RULES,
  MAX_EVENT_RULE_LIST_ITEMS,
} from "./routine-event-rules";

export interface LocalRoutineDraft {
  enabled: false;
  revision: number | null;
  name: string;
  mention: string;
  draft: RoutineDraft;
}

export function routineDraftKey(
  accountId: string | undefined,
  tenantId: string | undefined,
  roomId: string,
  routineId?: string,
  targetId?: string,
) {
  if (!accountId?.trim() || !tenantId?.trim() || !roomId.trim()) return null;
  return (
    "linger.routine-draft.v1:" +
    JSON.stringify([
      accountId,
      tenantId,
      roomId,
      routineId ?? null,
      routineId ? null : (targetId ?? null),
    ])
  );
}

const maxBytes = 32 * 1024;
const text = (value: unknown): value is string =>
  typeof value === "string" &&
  !containsSensitiveRuleValue(value) &&
  !/(?:token|api[_-]?key|secret|password|authorization)["']?\s*[:=]|:\/\/[^/\s]+:[^/\s]+@/iu.test(
    value,
  );
const bool = (value: unknown) => typeof value === "boolean";
const integer = (value: unknown) =>
  Number.isSafeInteger(value) && Number(value) > 0;
const oneOf =
  (...options: readonly (string | number)[]) =>
  (value: unknown) =>
    options.some((item) => item === value);
const list =
  (valid: (item: unknown) => boolean, limit: number) => (value: unknown) =>
    Array.isArray(value) && value.length <= limit && value.every(valid);

function eventRule(value: unknown) {
  if (!isRecord(value) || !text(value.source) || !text(value.event))
    return false;
  const spec = getEventSourceSpec(value.source);
  if (!spec?.events.some(({ event }) => event === value.event)) return false;
  return Object.entries(value).every(([key, item]) => {
    if (["in", "from", "except"].includes(key))
      return list(text, MAX_EVENT_RULE_LIST_ITEMS)(item);
    if (key === "on") return item === "mine";
    return (
      [
        "source",
        "event",
        "subject",
        "contains",
        "label",
        "project",
        "webhook_id",
      ].includes(key) && text(item)
    );
  });
}

const kinds = {
  recurring: [
    "daily",
    "weekly",
    "every_n_hours",
    "every_n_minutes",
    "cron",
    "rrule",
  ],
  once: ["once"],
  once_wait: ["once_wait"],
  watch_pr: ["once_wait"],
  event_listener: ["event_listener"],
  rrule: ["rrule"],
} satisfies Record<RoutineDraft["mode"], string[]>;

const draftFields = {
  mode: oneOf(...Object.keys(kinds)),
  kind: text,
  instruction: text,
  time: text,
  timezone: text,
  weekdays: list(oneOf(...WEEKDAYS), 7),
  intervalHours: integer,
  intervalMinutes: integer,
  runAt: text,
  sourceRunAtIso: (value) =>
    value === undefined || (text(value) && Number.isFinite(Date.parse(value))),
  sourceRunAtLocal: (value) => value === undefined || text(value),
  cronExpression: text,
  rruleExpression: text,
  waitEventSource: oneOf(...KNOWN_EDITABLE_WAIT_SOURCES),
  waitEventKey: text,
  waitEventKindsText: text,
  waitWorkflowConclusion: oneOf("", ...WORKFLOW_CONCLUSIONS),
  waitDeadlinePreset: oneOf("default", "2h", "24h", "7d", "custom"),
  watchPr: text,
  watchPrDurationPreset: oneOf("2h", "6h", "24h", "7d", "custom"),
  watchPrMaxAttempts: oneOf(1, 2, 3),
  eventRules: list(eventRule, MAX_EVENT_LISTENER_RULES),
  quietWhenUnchanged: bool,
  failLoudOnMissingSource: bool,
  modelOverride: text,
  reasoningEffortOverride: oneOf("", "low", "medium", "high", "xhigh"),
  precheckCommand: text,
  missedRunGraceMinutes: text,
  runsInMode: oneOf(...KNOWN_RUNS_IN_MODES),
  resultsToMode: oneOf(
    ...KNOWN_RESULTS_TO_MODES,
    "external_channel",
    "linear_issue",
  ),
  resultsToTarget: text,
  workItemId: text,
} satisfies Record<keyof RoutineDraft, (value: unknown) => boolean>;

function valid(value: unknown): value is LocalRoutineDraft {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 5 ||
    value.enabled !== false ||
    !(value.revision === null || integer(value.revision)) ||
    !text(value.name) ||
    !text(value.mention)
  )
    return false;
  const draft = value.draft;
  return (
    isRecord(draft) &&
    Object.keys(draft).every((key) => Object.hasOwn(draftFields, key)) &&
    Object.entries(draftFields).every(([key, check]) => check(draft[key])) &&
    kinds[draft.mode as RoutineDraft["mode"]].includes(String(draft.kind))
  );
}

function withinLimit(raw: string) {
  return (
    raw.length <= maxBytes && new TextEncoder().encode(raw).length <= maxBytes
  );
}

export function readRoutineDraft(key: string | null): LocalRoutineDraft | null {
  try {
    const raw = key && localStorage.getItem(key);
    if (!raw || !withinLimit(raw)) return null;
    const parsed: unknown = JSON.parse(raw);
    return valid(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function saveRoutineDraft(key: string | null, value: LocalRoutineDraft) {
  try {
    if (!key || !valid(value)) return false;
    const raw = JSON.stringify(value);
    if (!withinLimit(raw)) return false;
    localStorage.setItem(key, raw);
    return true;
  } catch {
    return false;
  }
}

export function discardRoutineDraft(
  key: string | null,
  value: LocalRoutineDraft,
) {
  try {
    if (!key) return false;
    // Another tab may have replaced the draft during a server save.
    const raw = localStorage.getItem(key);
    if (raw === null) return true;
    if (raw !== JSON.stringify(value)) return false;
    localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}
