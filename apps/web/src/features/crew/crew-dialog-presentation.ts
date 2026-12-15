import type { useT } from "@/i18n/use-translation";

import { formatEffectivePlanBrief } from "./crew-effective-copy";
import type { EffectiveCrewOperationView } from "./crew-effective-plan";
import type { CrewHeroTone } from "./crew-hero-header";
import type {
  CrewActionError,
  CrewDialogStep,
  CrewDraftState,
  CrewOverview,
  CrewRevisionSummary,
  CrewSuggestion,
} from "./crew-model";
import { crewMessages as m } from "./crew.messages";

type Translate = ReturnType<typeof useT>;

export interface CrewHeroPresentation {
  readonly description: string;
  readonly stamp: string;
  readonly title: string;
  readonly tone: CrewHeroTone;
}

export function isCrewSuggestionStale(
  activeSuggestion: CrewSuggestion | undefined,
  overview: CrewOverview | undefined,
): boolean {
  if (!activeSuggestion) return false;
  return Boolean(
    activeSuggestion.stale ||
    activeSuggestion.status === "expired" ||
    Date.parse(activeSuggestion.expires_at) <= Date.now() ||
    (overview !== undefined &&
      activeSuggestion.base_crew_version !== overview.crew_state_version),
  );
}

export function resolveCrewStaleBannerText(
  activeSuggestion: CrewSuggestion | undefined,
  isStaleSuggestion: boolean,
  t: Translate,
): string | undefined {
  if (!activeSuggestion || !isStaleSuggestion) return undefined;
  switch (activeSuggestion.stale_reason) {
    case "helper_archived":
      return t(m.staleBannerHelperArchived);
    case "helper_unavailable":
      return t(m.staleBannerHelperUnavailable);
    case "expired":
      return t(m.staleBannerExpired);
    default:
      return activeSuggestion.status === "expired" ||
        Date.parse(activeSuggestion.expires_at) <= Date.now()
        ? t(m.staleBannerExpired)
        : t(m.staleBannerCrewChanged);
  }
}

export function resolveCrewStatusNoticeText(
  statusNotice: CrewDraftState["statusNotice"],
  t: Translate,
): string | undefined {
  switch (statusNotice) {
    case "undone":
      return t(m.undoSuccessNotice);
    case "kept":
      return t(m.reviewKeptNotice);
    case "adjusted":
      return t(m.reviewAdjustedNotice);
    case "restored":
      return t(m.reviewRestoredNotice);
    case "restored_without_undo":
      return t(m.reviewRestoredWithoutUndoNotice);
    default:
      return undefined;
  }
}

export function resolveCrewActionErrorText(
  error: CrewActionError,
  fallbackMessage: string,
  t: Translate,
): string {
  if (error.code === "CREW_OVERVIEW_SYNC_MISMATCH") {
    return t(m.diagnosisSyncMismatchNotice);
  }
  if (error.code === "CREW_CANCEL_UNSUPPORTED") {
    return t(m.diagnosisCancelUnsupportedNotice);
  }
  if (error.code === "CREW_CANCEL_UNCONFIRMED") {
    return t(m.diagnosisCancelUnconfirmedNotice);
  }
  if (error.code === "CREW_CANCEL_FAILED") {
    return t(m.diagnosisCancelFailedNotice);
  }
  if (error.kind === "diagnosis_timeout") {
    return t(m.diagnosisTimeoutNotice);
  }
  if (error.kind === "diagnosis_invalid") {
    return t(m.diagnosisInvalidNotice);
  }
  if (error.kind === "computer_offline") {
    return t(m.availabilityOfflineDescription);
  }
  if (error.kind === "model_unconfigured") {
    return t(m.availabilityUnconfiguredDescription);
  }
  return error.message?.trim() || fallbackMessage;
}

export function resolveCrewHeroContent({
  activeSuggestion,
  appliedCustomized = false,
  appliedPartial,
  availabilityStatus,
  hasSelectionOverrides = false,
  isAppliedOrReview,
  isColdStart,
  isNoChangeNeeded,
  isOptedOut,
  isPaused,
  isStaleSuggestion,
  isUnavailable,
  operationsCount,
  selectableOperationsCount = operationsCount,
  selectedItems = [],
  selectedRevision,
  step,
  t,
}: {
  readonly activeSuggestion: CrewSuggestion | undefined;
  readonly appliedCustomized?: boolean;
  readonly appliedPartial?: boolean;
  readonly availabilityStatus: CrewOverview["availability"]["status"];
  readonly hasSelectionOverrides?: boolean;
  readonly isAppliedOrReview: boolean;
  readonly isColdStart: boolean;
  readonly isNoChangeNeeded: boolean;
  readonly isOptedOut: boolean;
  readonly isPaused: boolean;
  readonly isStaleSuggestion: boolean;
  readonly isUnavailable: boolean;
  readonly operationsCount: number;
  readonly selectableOperationsCount?: number;
  readonly selectedItems?: readonly EffectiveCrewOperationView[];
  readonly selectedRevision: CrewRevisionSummary | undefined;
  readonly step: CrewDialogStep;
  readonly t: Translate;
}): CrewHeroPresentation {
  if (isPaused) {
    return {
      description: t(m.pausedDescription),
      stamp: t(m.stampPaused),
      title: t(m.pausedTitle),
      tone: "paused",
    };
  }
  if (isOptedOut) {
    return {
      description: t(m.optedOutDescription),
      stamp: t(m.stampPaused),
      title: t(m.optedOutTitle),
      tone: "paused",
    };
  }
  if (isAppliedOrReview && selectedRevision) {
    if (step === "review") {
      return {
        description: t(m.reviewHeroDescription, {
          count: Math.max(1, selectedRevision.applied_operation_ids.length),
        }),
        stamp: t(m.stampReview),
        title: t(m.reviewTitle),
        tone: "success",
      };
    }
    const isPartial =
      appliedPartial ??
      (operationsCount > 0 &&
        selectedRevision.applied_operation_ids.length < operationsCount);
    return {
      description: isPartial
        ? t(m.appliedPartialSubtitle)
        : appliedCustomized
          ? t(m.appliedCustomizedSubtitle)
          : selectedRevision.warm_note?.trim() || t(m.appliedFullSubtitle),
      stamp: t(m.stampApplied, {
        count: selectedRevision.applied_operation_ids.length,
      }),
      title: t(m.appliedTitle),
      tone: "success",
    };
  }
  if (isUnavailable && !activeSuggestion) {
    return {
      description:
        availabilityStatus === "offline"
          ? t(m.availabilityOfflineDescription)
          : t(m.availabilityUnconfiguredDescription),
      stamp: t(m.stampConflict),
      title:
        availabilityStatus === "offline"
          ? t(m.availabilityOfflineTitle)
          : t(m.availabilityUnconfiguredTitle),
      tone: "conflict",
    };
  }
  if (!activeSuggestion) {
    return {
      description: t(m.preDiagnoseDescription),
      stamp: t(m.stampManual),
      title: t(m.preDiagnoseTitle),
      tone: "default",
    };
  }
  if (isColdStart) {
    return {
      description: activeSuggestion.summary || t(m.coldStartDescription),
      stamp: t(m.stampColdStart),
      title:
        activeSuggestion.clarifying_question ||
        activeSuggestion.headline ||
        t(m.coldStartTitle),
      tone: "default",
    };
  }
  if (isNoChangeNeeded) {
    return {
      description: activeSuggestion.summary || t(m.noChangeDescription),
      stamp: t(m.stampQuiet),
      title: activeSuggestion.headline || t(m.noChangeTitle),
      tone: "success",
    };
  }

  const isPartialSelection =
    operationsCount > 0 && selectedItems.length < operationsCount;
  const hasPartialSelectableDrift =
    selectableOperationsCount > 0 &&
    selectedItems.length < selectableOperationsCount;
  const hasLocalSelectionOrEditDrift =
    hasSelectionOverrides || hasPartialSelectableDrift;

  if (step === "confirm") {
    return {
      description: formatEffectivePlanBrief(
        selectedItems,
        isPartialSelection,
        t,
      ),
      stamp: isStaleSuggestion ? t(m.stampStale) : t(m.stampConfirm),
      title: isPartialSelection
        ? t(m.confirmHeroPartialTitle, {
            count: selectedItems.length,
            total: operationsCount,
          })
        : t(m.confirmHeroTitle, { count: selectedItems.length }),
      tone: isStaleSuggestion ? "conflict" : "default",
    };
  }

  if (hasLocalSelectionOrEditDrift) {
    const stamp = isStaleSuggestion
      ? t(m.stampStale)
      : activeSuggestion.origin === "proactive"
        ? t(m.stampProactive)
        : t(m.stampManual);
    if (selectedItems.length === 0) {
      return {
        description: t(m.previewNoneSelectedDescription),
        stamp,
        title: t(m.previewNoneSelectedTitle),
        tone: isStaleSuggestion ? "conflict" : "default",
      };
    }
    return {
      description: formatEffectivePlanBrief(
        selectedItems,
        isPartialSelection,
        t,
      ),
      stamp,
      title: isPartialSelection
        ? t(m.previewUpdatedPartialTitle, {
            count: selectedItems.length,
            total: operationsCount,
          })
        : t(m.previewUpdatedTitle, { count: selectedItems.length }),
      tone: isStaleSuggestion ? "conflict" : "default",
    };
  }

  return {
    description: activeSuggestion.summary,
    stamp: isStaleSuggestion
      ? t(m.stampStale)
      : activeSuggestion.origin === "proactive"
        ? t(m.stampProactive)
        : t(m.stampManual),
    title: activeSuggestion.headline,
    tone: isStaleSuggestion ? "conflict" : "default",
  };
}
