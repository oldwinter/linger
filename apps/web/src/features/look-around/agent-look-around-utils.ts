import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type { Message } from "@/i18n/messages";

import { agentLookAroundMessages as m } from "./agent-look-around.messages";

export type LookAroundConfig = components["schemas"]["AgentLookAroundConfig"];
export type LookAroundCadencePreset =
  components["schemas"]["LookAroundCadencePreset"];
export type LookAroundLastStatus =
  components["schemas"]["LookAroundLastStatus"];
export type LookAroundSuggestion =
  components["schemas"]["AgentLookAroundSuggestion"];
export type LookAroundSuggestionCategory =
  components["schemas"]["LookAroundSuggestionCategory"];
export type LookAroundSuggestionPriority =
  components["schemas"]["LookAroundSuggestionPriority"];
export type LookAroundSuggestionStatus =
  components["schemas"]["LookAroundSuggestionStatus"];
export type SuggestionStatusFilter =
  | "open"
  | "snoozed"
  | "promoted"
  | "dismissed"
  | "all";

export interface ConfigDraft {
  cadencePreset: LookAroundCadencePreset;
  intervalHours: string;
  weekdaysOnly: boolean;
  activeHoursStart: string;
  activeHoursEnd: string;
  timezone: string;
  maxDurationSec: string;
  scopeReposText: string;
  scopeChannelsText: string;
  focusPrompt: string;
}

export interface ConfigFieldErrors {
  intervalHours?: string;
  maxDurationSec?: string;
  activeHoursStart?: string;
  activeHoursEnd?: string;
  focusPrompt?: string;
}

export const FOCUS_PROMPT_MAX_LENGTH = 1000;
export const DISMISS_UNDO_SECONDS = 5;

export const STATUS_FILTERS: readonly (readonly [
  SuggestionStatusFilter,
  Message<string>,
])[] = [
  ["open", m.filterOpen],
  ["snoozed", m.filterSnoozed],
  ["promoted", m.filterPromoted],
  ["dismissed", m.filterDismissed],
  ["all", m.filterAll],
];

export const LAST_STATUS_LABELS: Record<
  LookAroundLastStatus,
  Message<string>
> = {
  idle: m.statusIdle,
  queued: m.statusQueued,
  running: m.statusRunning,
  succeeded: m.statusSucceeded,
  skipped_unchanged: m.statusSkippedUnchanged,
  skipped_asleep: m.statusSkippedAsleep,
  failed: m.statusFailed,
  auto_disabled: m.statusAutoDisabled,
};

export const PRIORITY_LABELS: Record<
  LookAroundSuggestionPriority,
  Message<string>
> = {
  low: m.priorityLow,
  medium: m.priorityMedium,
  high: m.priorityHigh,
  urgent: m.priorityUrgent,
};

export const CATEGORY_LABELS: Record<
  LookAroundSuggestionCategory,
  Message<string>
> = {
  pr_review: m.categoryPrReview,
  ci_failure: m.categoryCiFailure,
  issue_triage: m.categoryIssueTriage,
  stale_branch: m.categoryStaleBranch,
  code_health: m.categoryCodeHealth,
  channel_followup: m.categoryChannelFollowup,
  general: m.categoryGeneral,
};

export const SUGGESTION_STATUS_LABELS: Record<
  LookAroundSuggestionStatus,
  Message<string>
> = {
  open: m.suggestionStatusOpen,
  snoozed: m.suggestionStatusSnoozed,
  promoted: m.suggestionStatusPromoted,
  dismissed: m.suggestionStatusDismissed,
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwnMessage(
  table: Record<string, Message<string>>,
  key: string,
): boolean {
  return Object.prototype.hasOwnProperty.call(table, key);
}

export function resolveEnumLabel(
  table: Record<string, Message<string>>,
  value: unknown,
  t: (message: Message<string>) => string,
  fallback: Message<string>,
): string {
  if (typeof value === "string" && value.trim().length > 0) {
    return hasOwnMessage(table, value) ? t(table[value]!) : value;
  }
  return t(fallback);
}

function formatFiniteNumberInput(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value)
    ? String(value)
    : "";
}

export function parseStrictIntegerInRange(
  raw: string,
  min: number,
  max: number,
): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/u.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return null;
  }
  return parsed;
}

export function draftFromConfig(config: LookAroundConfig): ConfigDraft {
  const cadencePreset: LookAroundCadencePreset =
    typeof config.cadence_preset === "string" && config.cadence_preset
      ? config.cadence_preset
      : "weekdays_4h";
  return {
    cadencePreset,
    intervalHours: formatFiniteNumberInput(config.interval_hours),
    weekdaysOnly:
      cadencePreset === "weekdays_4h"
        ? true
        : typeof config.weekdays_only === "boolean"
          ? config.weekdays_only
          : false,
    activeHoursStart: formatFiniteNumberInput(config.active_hours_start),
    activeHoursEnd: formatFiniteNumberInput(config.active_hours_end),
    timezone: typeof config.timezone === "string" ? config.timezone : "UTC",
    maxDurationSec: formatFiniteNumberInput(config.max_duration_sec),
    scopeReposText: Array.isArray(config.scope_repos)
      ? config.scope_repos.join(", ")
      : "",
    scopeChannelsText: Array.isArray(config.scope_channels)
      ? config.scope_channels.join(", ")
      : "",
    focusPrompt:
      typeof config.focus_prompt === "string" ? config.focus_prompt : "",
  };
}

export function splitCommaList(value: string): string[] {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function isSafeExternalUrl(raw?: string): raw is string {
  if (!raw) return false;
  return raw.startsWith("https://") || raw.startsWith("http://");
}

export function formatShortTimestamp(iso?: string, locale?: string): string {
  if (!iso) return "";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
