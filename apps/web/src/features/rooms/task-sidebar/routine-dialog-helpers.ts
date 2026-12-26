import type { ReactNode } from "react";

import type {
  TeamHubRoutine,
  TeamHubRoutineUpdateRequest,
  TeamHubRoutineWatchPrRequest,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

type Translate = typeof translate;

import { modeMessages } from "../interface-mode/mode.messages";
import {
  type AutomationEditorMode,
  browserTimeZone,
  draftFromRoutine,
  emptyRoutineDraft,
  normalizeGitHubPrReference,
  resolveWatchPrDeadlineIso,
  type RoutineDraft,
} from "./routine-cadence";
import {
  defaultEventRuleForSource,
  redactProvisioningSecrets,
} from "./routine-event-rules";
import { routineP2Messages as pm } from "./routine-p2.messages";
import { RRULE_PRESET_EXPRESSIONS } from "./routine-rrule";
import { routinesMessages as m } from "./routines.messages";

export interface RoutineDialogPrefill {
  /** Optional schedule fields used by guided Automation entry points. */
  readonly cadenceKind?: "every_n_minutes";
  readonly intervalMinutes?: number;
  readonly quietWhenUnchanged?: boolean;
  readonly name?: string;
  readonly instruction?: string;
  readonly mode?: AutomationEditorMode;
  readonly banner?: ReactNode;
}

export type PrimaryModeTab = "recurring" | "once" | "once_wait";

export interface GracePreset {
  readonly value: string;
  readonly label: Message<"{count}m" | "{count}h"> | null;
  readonly count?: number;
}

export const GRACE_PRESETS: readonly GracePreset[] = [
  { value: "", label: null },
  { value: "15", label: m.minutesShort, count: 15 },
  { value: "60", label: m.hoursShort, count: 1 },
  { value: "360", label: m.hoursShort, count: 6 },
];

export const COMMON_TIMEZONES = [
  "UTC",
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Asia/Singapore",
  "Asia/Hong_Kong",
  "Asia/Seoul",
  "Asia/Kolkata",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "Australia/Sydney",
  "Pacific/Auckland",
];

export const NONE_OPTION = "__none__";
export const CUSTOM_TZ_OPTION = "__custom__";

export function buildInitialRoutineDraft(
  routine: TeamHubScheduledRoutine | undefined,
  meetingRoom: string | undefined,
  initialPrefill: RoutineDialogPrefill | undefined,
  t: Translate,
): RoutineDraft {
  if (meetingRoom && !routine) {
    return {
      ...emptyRoutineDraft(),
      mode: "recurring",
      instruction: t(modeMessages.instruction),
      kind: "weekly",
      weekdays: ["friday"],
      time: "17:00",
    };
  }
  if (!routine && initialPrefill) {
    const base = emptyRoutineDraft();
    return {
      ...base,
      ...(initialPrefill.mode ? { mode: initialPrefill.mode } : {}),
      ...(initialPrefill.cadenceKind
        ? { kind: initialPrefill.cadenceKind }
        : {}),
      ...(initialPrefill.intervalMinutes !== undefined
        ? { intervalMinutes: initialPrefill.intervalMinutes }
        : {}),
      ...(initialPrefill.quietWhenUnchanged !== undefined
        ? { quietWhenUnchanged: initialPrefill.quietWhenUnchanged }
        : {}),
      ...(initialPrefill.mode === "event_listener"
        ? {
            kind: "event_listener" as const,
            eventRules: [defaultEventRuleForSource("slack")],
          }
        : initialPrefill.mode === "rrule"
          ? {
              kind: "rrule" as const,
              rruleExpression: RRULE_PRESET_EXPRESSIONS.every_weekday,
            }
          : {}),
      ...(initialPrefill.instruction
        ? { instruction: initialPrefill.instruction }
        : {}),
    };
  }
  return routine ? draftFromRoutine(routine) : emptyRoutineDraft();
}

export function deriveRoutineName(draft: RoutineDraft): string {
  if (draft.mode === "watch_pr") {
    const normalized =
      normalizeGitHubPrReference(draft.watchPr) ?? draft.watchPr.trim();
    return normalized ? `Watch PR ${normalized}`.slice(0, 120) : "";
  }
  return draft.instruction.trim().split("\n")[0]!.slice(0, 60).trim();
}

export function countConfiguredAdvanced(
  draft: RoutineDraft,
  options: {
    readonly isCreatingWatchPr: boolean;
    readonly isEventListener: boolean;
  },
): number {
  let count = 0;
  if (
    !options.isEventListener &&
    draft.timezone &&
    draft.timezone !== browserTimeZone()
  ) {
    count += 1;
  }
  if (draft.modelOverride.trim()) count += 1;
  if (draft.reasoningEffortOverride) count += 1;
  if (draft.workItemId.trim()) count += 1;
  if (!options.isCreatingWatchPr) {
    if (!options.isEventListener && draft.precheckCommand.trim()) count += 1;
    if (!options.isEventListener && draft.missedRunGraceMinutes.trim()) {
      count += 1;
    }
    if (draft.runsInMode !== "room") count += 1;
    if (draft.resultsToMode !== "room") count += 1;
  }
  return count;
}

export function parseOptionalGraceMinutes(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d+$/u.test(trimmed)) {
    throw new Error(translate(m.missedRunGraceInvalid));
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 1 || value > 10_080) {
    throw new Error(translate(m.missedRunGraceInvalid));
  }
  return value;
}

export function applyMentionGuardrails(
  draft: RoutineDraft,
  hasMention: boolean,
): RoutineDraft {
  if (hasMention) return draft;
  let next = draft;
  if (next.runsInMode === "fresh_session") {
    next = { ...next, runsInMode: "room" };
  }
  if (
    next.resultsToMode === "none" ||
    next.resultsToMode === "external_channel" ||
    next.resultsToMode === "linear_issue"
  ) {
    next = {
      ...next,
      resultsToMode: next.runsInMode === "new_thread" ? "thread" : "room",
      resultsToTarget: "",
    };
  }
  return next;
}

import {
  deriveProvisioningTargetKey,
  provisioningEntries,
  type RoutineProvisioningOutcomeItem,
} from "./routine-provisioning-store";
export type { RoutineProvisioningOutcomeItem };

export function formatProvisioningProvider(
  provider: string,
  t: Translate,
): string {
  return provider === "github"
    ? t(pm.eventListenerSourceGithub)
    : provider === "linear"
      ? t(pm.eventListenerSourceLinear)
      : provider;
}

export function formatProvisioningStatus(status: string, t: Translate): string {
  switch (status.trim().toLowerCase()) {
    case "active":
      return t(pm.webhookProvisionStatusActive);
    case "reused":
      return t(pm.webhookProvisionStatusReused);
    case "air_gapped_blocked":
      return t(pm.webhookProvisionStatusAirgapBlocked);
    case "forbidden":
      return t(pm.webhookProvisionStatusForbidden);
    case "failed":
      return t(pm.webhookProvisionStatusFailed);
    default:
      return t(pm.webhookProvisionStatusManualRequired);
  }
}

export function sanitizeProvisioningHint(raw: string | undefined): string {
  return typeof raw === "string" ? redactProvisioningSecrets(raw.trim()) : "";
}

export function collectNonSuccessProvisioningItems(
  saved: TeamHubRoutine,
): RoutineProvisioningOutcomeItem[] {
  const out: RoutineProvisioningOutcomeItem[] = [];
  for (const entry of provisioningEntries(saved)) {
    if (entry.success) continue;
    const { provider, status } = entry;
    out.push({
      targetKey: deriveProvisioningTargetKey(provider, entry.target),
      provider,
      target: sanitizeProvisioningHint(entry.target),
      status,
      hint: sanitizeProvisioningHint(entry.hint),
    });
  }
  return out;
}

export function buildWebhookProvisioningToast(
  saved: TeamHubRoutine,
  t: Translate,
): { message: string; tone: "neutral" | "danger"; durationMs?: number } | null {
  const entries = provisioningEntries(saved);
  if (entries.length === 0) return null;

  const failedOrManual = entries.filter((entry) => !entry.success);

  if (failedOrManual.length > 0) {
    const formatted = failedOrManual.map((entry) => {
      const provider = formatProvisioningProvider(entry.provider, t);
      const status = formatProvisioningStatus(entry.status, t);
      const target = sanitizeProvisioningHint(entry.target);
      const hint = sanitizeProvisioningHint(entry.hint);
      if (target && hint) {
        return t(pm.webhookProvisionTargetEntryWithHint, {
          provider,
          target,
          status,
          hint,
        });
      }
      if (target) {
        return t(pm.webhookProvisionTargetEntry, { provider, target, status });
      }
      return t(pm.webhookProvisionToastSummary, { provider, status });
    });
    return {
      message: formatted.join("; "),
      tone: "danger",
      durationMs: 0,
    };
  }

  if (entries.length === 1) {
    const first = entries[0]!;
    return {
      message: t(pm.webhookProvisionToastSummary, {
        provider: formatProvisioningProvider(first.provider, t),
        status: formatProvisioningStatus(first.status, t),
      }),
      tone: "neutral",
    };
  }

  const formatted = entries.map((entry) => {
    const provider = formatProvisioningProvider(entry.provider, t);
    const status = formatProvisioningStatus(entry.status, t);
    const target = sanitizeProvisioningHint(entry.target);
    return target
      ? t(pm.webhookProvisionTargetEntry, { provider, target, status })
      : t(pm.webhookProvisionToastSummary, { provider, status });
  });
  return {
    message: formatted.join("; "),
    tone: "neutral",
  };
}

export function buildWatchPrEditPatch(
  baselineRoutine: TeamHubScheduledRoutine,
  draft: RoutineDraft,
  name: string,
  trimmedTimezone: string,
  cadenceChanged: boolean,
  advancedPatch: Partial<TeamHubRoutineUpdateRequest>,
  nowMs: number,
): TeamHubRoutineUpdateRequest {
  const trimmedInstruction = draft.instruction.trim();
  const nextName = name.trim() || baselineRoutine.name;
  if (
    trimmedInstruction !== baselineRoutine.instruction.trim() &&
    !trimmedInstruction
  ) {
    throw new Error(translate(m.instructionRequired));
  }
  return {
    expected_revision: baselineRoutine.revision,
    ...(nextName !== baselineRoutine.name ? { name: nextName } : {}),
    ...(trimmedInstruction !== baselineRoutine.instruction.trim()
      ? { instruction: trimmedInstruction }
      : {}),
    ...(cadenceChanged
      ? {
          cadence: {
            ...baselineRoutine.cadence,
            kind: "once_wait",
            timezone: trimmedTimezone,
            run_at: resolveWatchPrDeadlineIso(
              draft.watchPrDurationPreset,
              draft.runAt,
              nowMs,
              {
                sourceRunAtIso: draft.sourceRunAtIso,
                sourceRunAtLocal: draft.sourceRunAtLocal,
              },
            ),
            wait_event_source: "github",
            wait_event_key:
              baselineRoutine.cadence.wait_event_key ??
              baselineRoutine.watch_pr!.pr_subject,
          },
        }
      : {}),
    ...advancedPatch,
  };
}

export function buildWatchPrCreateRequest(
  draft: RoutineDraft,
  name: string,
  mention: string,
  trimmedTimezone: string,
  nowMs: number,
): TeamHubRoutineWatchPrRequest {
  const trimmedModel = draft.modelOverride.trim();
  const trimmedWorkItem = draft.workItemId.trim();
  return {
    pr: draft.watchPr.trim(),
    max_attempts: draft.watchPrMaxAttempts,
    timezone: trimmedTimezone,
    quiet_when_unchanged: draft.quietWhenUnchanged,
    fail_loud_on_missing_source: draft.failLoudOnMissingSource,
    ...(name.trim() ? { name: name.trim() } : {}),
    ...(draft.instruction.trim()
      ? { instruction: draft.instruction.trim() }
      : {}),
    ...(mention ? { mention_actor_id: mention } : {}),
    ...(trimmedModel ? { model_override: trimmedModel } : {}),
    ...(draft.reasoningEffortOverride
      ? { reasoning_effort_override: draft.reasoningEffortOverride }
      : {}),
    ...(trimmedWorkItem ? { work_item_id: trimmedWorkItem } : {}),
    ...(draft.watchPrDurationPreset === "custom"
      ? {
          by: resolveWatchPrDeadlineIso("custom", draft.runAt, nowMs, {
            sourceRunAtIso: draft.sourceRunAtIso,
            sourceRunAtLocal: draft.sourceRunAtLocal,
          }),
        }
      : { for_duration: draft.watchPrDurationPreset }),
  };
}
