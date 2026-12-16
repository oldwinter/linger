import type { ReactNode } from "react";

import type {
  TeamHubRoutine,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";

type Translate = typeof translate;

import { modeMessages } from "../interface-mode/mode.messages";
import {
  type AutomationEditorMode,
  browserTimeZone,
  draftFromRoutine,
  emptyRoutineDraft,
  normalizeGitHubPrReference,
  type RoutineDraft,
} from "./routine-cadence";
import { defaultEventRuleForSource } from "./routine-event-rules";
import { routineP2Messages as pm } from "./routine-p2.messages";
import { RRULE_PRESET_EXPRESSIONS } from "./routine-rrule";
import { routinesMessages as m } from "./routines.messages";

export interface RoutineDialogPrefill {
  readonly name?: string;
  readonly instruction?: string;
  readonly mode?: AutomationEditorMode;
  readonly banner?: ReactNode;
}

export type PrimaryModeTab = "recurring" | "once" | "once_wait";

export const GRACE_PRESETS: readonly (readonly [string, string])[] = [
  ["", ""],
  ["15", "15m"],
  ["60", "1h"],
  ["360", "6h"],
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
    return {
      ...emptyRoutineDraft(),
      ...(initialPrefill.mode ? { mode: initialPrefill.mode } : {}),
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

export function buildWebhookProvisioningToast(
  saved: TeamHubRoutine,
  t: Translate,
): { message: string; tone: "neutral" | "danger" } | null {
  const firstProvision = saved.webhook_provisioning?.[0];
  if (!firstProvision) return null;
  const provider =
    firstProvision.provider === "github"
      ? t(pm.eventListenerSourceGithub)
      : t(pm.eventListenerSourceLinear);
  const status =
    firstProvision.status === "active"
      ? t(pm.webhookProvisionStatusActive)
      : firstProvision.status === "reused"
        ? t(pm.webhookProvisionStatusReused)
        : firstProvision.status === "air_gapped_blocked"
          ? t(pm.webhookProvisionStatusAirgapBlocked)
          : t(pm.webhookProvisionStatusManualRequired);
  return {
    message: t(pm.webhookProvisionToastSummary, { provider, status }),
    tone:
      firstProvision.status === "active" || firstProvision.status === "reused"
        ? "neutral"
        : "danger",
  };
}
