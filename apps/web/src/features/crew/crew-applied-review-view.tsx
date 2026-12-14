import {
  AlertCircleIcon,
  ArrowDown01Icon,
  SquareLock02Icon,
  Undo02Icon,
} from "@hugeicons/core-free-icons";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type {
  CrewActionError,
  CrewEffectiveTemplateKind,
  CrewFeedbackOutcome,
  CrewRevisionReview,
  CrewRevisionSummary,
} from "./crew-model";
import {
  CREW_AFTER_PANE_STYLE,
  CREW_DISCLOSURE_TOGGLE_CLASS,
  CREW_JADE_NOTICE_STYLE,
  CREW_JADE_TEXT_STYLE,
} from "./crew-styles";
import { crewMessages as m } from "./crew.messages";

function templateKindMessage(kind: CrewEffectiveTemplateKind) {
  switch (kind) {
    case "by_purpose":
      return m.templateByPurpose;
    case "expert_panel":
      return m.templateExpertPanel;
    case "life_assistant":
      return m.templateLifeAssistant;
    case "life_wheel":
      return m.templateLifeWheel;
    case "mixed":
      return m.templateMixed;
  }
}

function formatRevisionTimestamp(
  iso: string,
  language: string,
): string | undefined {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return undefined;
  try {
    return new Intl.DateTimeFormat(language, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(parsed));
  } catch {
    return undefined;
  }
}

export function CrewAppliedReviewView({
  actionError,
  appliedSummaryItems = [],
  feedbackPending,
  feedbackSavedText,
  isReviewStep,
  liveReview,
  onBackToOverview,
  onClose,
  onFeedback,
  onUndo,
  revision,
  undoing,
}: {
  readonly actionError: CrewActionError | null;
  readonly appliedSummaryItems?: readonly {
    readonly id: string;
    readonly targetLabel: string;
    readonly afterSummary: string;
    readonly impactScope: string;
  }[];
  readonly feedbackPending: boolean;
  readonly feedbackSavedText?: string;
  readonly isReviewStep: boolean;
  readonly liveReview?: CrewRevisionReview;
  readonly onBackToOverview?: () => void;
  readonly onClose: () => void;
  readonly onFeedback: (outcome: CrewFeedbackOutcome) => void;
  readonly onUndo: () => void;
  readonly revision: CrewRevisionSummary;
  readonly undoing: boolean;
}) {
  const { language, t } = useTranslation();
  const originalRecordId = useId();
  const [expandedRecordRevisionId, setExpandedRecordRevisionId] = useState<
    string | null
  >(null);
  const showOriginalRecord = expandedRecordRevisionId === revision.id;
  const review = liveReview ?? revision.review;
  const formattedAppliedTime = formatRevisionTimestamp(
    revision.applied_at,
    language,
  );
  const originalSummaryText = revision.summary.trim();
  const metricsReady = review.readiness === "ready";
  const alreadyHasFeedback = review.feedback.length > 0;
  const canUndoNow =
    revision.undoable &&
    !revision.undone_at &&
    actionError?.kind !== "already_undone";

  const undoErrorText = (() => {
    if (!actionError) return undefined;
    if (actionError.kind === "undo_conflict") return t(m.undoConflictNotice);
    if (actionError.kind === "already_undone") {
      return t(m.undoAlreadyUndoneNotice);
    }
    return (
      actionError.message?.trim() ||
      (isReviewStep ? t(m.reviewFeedbackFailed) : t(m.undoFailedNotice))
    );
  })();

  return (
    <div className="space-y-4" data-testid="crew-applied-review-view">
      {isReviewStep ? (
        <div
          className="space-y-3 rounded-xl border border-border bg-card p-4"
          data-testid="crew-review-metrics-card"
        >
          {metricsReady ? (
            <div className="space-y-2.5 text-xs">
              <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs text-muted-foreground">
                <span>
                  {t(m.reviewWindowBefore, {
                    days: t(m.reviewWindowDays, {
                      count: review.before.window_days,
                    }),
                    tasks: t(m.reviewWindowTasks, {
                      count: review.before.comparable_task_count,
                    }),
                  })}
                </span>
                <span className="font-medium" style={CREW_JADE_TEXT_STYLE}>
                  {t(m.reviewWindowAfter, {
                    days: t(m.reviewWindowDays, {
                      count: review.after.window_days,
                    }),
                    tasks: t(m.reviewWindowTasks, {
                      count: review.after.comparable_task_count,
                    }),
                  })}
                </span>
              </div>
              <ul className="space-y-2">
                {(
                  [
                    {
                      after: review.after.manual_handoff_count,
                      before: review.before.manual_handoff_count,
                      label: t(m.reviewMetricHandoffs),
                    },
                    {
                      after: review.after.reassignment_count,
                      before: review.before.reassignment_count,
                      label: t(m.reviewMetricReassignments),
                    },
                    {
                      after: review.after.repeat_reminder_count,
                      before: review.before.repeat_reminder_count,
                      label: t(m.reviewMetricRepeatReminders),
                    },
                  ] as const
                ).map((row) => (
                  <li
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/40 px-3 py-2 tabular-nums"
                    key={row.label}
                  >
                    <span className="font-medium text-foreground">
                      {row.label}
                    </span>
                    <div className="flex items-center gap-3">
                      <span className="text-muted-foreground">
                        {t(m.reviewRatio, {
                          denominator: review.before.comparable_task_count,
                          numerator: row.before,
                        })}
                      </span>
                      <span className="text-app-subtle">→</span>
                      <span
                        className="font-semibold"
                        style={CREW_JADE_TEXT_STYLE}
                      >
                        {t(m.reviewRatio, {
                          denominator: review.after.comparable_task_count,
                          numerator: row.after,
                        })}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p
              className="text-xs leading-relaxed text-muted-foreground"
              data-testid="crew-review-insufficient"
            >
              {t(m.reviewInsufficientMetric, {
                current: review.after.comparable_task_count,
                minimum: review.minimum_comparable_tasks,
              })}
            </p>
          )}
        </div>
      ) : null}

      <div className="rounded-2xl border border-border bg-card p-4">
        <h3 className="text-sm font-semibold text-foreground">
          {t(m.appliedListHeading)}
        </h3>
        {appliedSummaryItems.length > 0 ? (
          <ul className="mt-2.5 space-y-2 text-sm text-foreground">
            {appliedSummaryItems.map((item) => (
              <li
                className="space-y-1 rounded-xl border px-3 py-2.5 [overflow-wrap:anywhere]"
                key={item.id}
                style={CREW_AFTER_PANE_STYLE}
              >
                <p className="text-sm font-semibold text-foreground">
                  {item.targetLabel}
                </p>
                <p className="text-xs leading-relaxed text-foreground/90">
                  {item.afterSummary}
                </p>
                {item.impactScope ? (
                  <p
                    className="text-xs text-muted-foreground"
                    data-crew-applied-impact-scope={item.id}
                  >
                    {item.impactScope}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <div className="mt-1.5 space-y-1.5">
            <p
              className="text-sm text-foreground [overflow-wrap:anywhere]"
              data-testid="crew-revision-structured-summary"
            >
              {t(m.revisionAppliedSummary, {
                count: revision.applied_operation_ids.length,
                template: t(templateKindMessage(revision.template_kind)),
              })}
            </p>
            {formattedAppliedTime || revision.undone_at ? (
              <p className="text-xs text-muted-foreground">
                {formattedAppliedTime
                  ? t(m.revisionAppliedTimestamp, {
                      time: formattedAppliedTime,
                    })
                  : null}
                {formattedAppliedTime && revision.undone_at ? " · " : null}
                {revision.undone_at ? t(m.revisionUndoneBadge) : null}
              </p>
            ) : null}
            {originalSummaryText ? (
              <div className="pt-0.5">
                <button
                  aria-controls={originalRecordId}
                  aria-expanded={showOriginalRecord}
                  className={CREW_DISCLOSURE_TOGGLE_CLASS}
                  data-testid="crew-revision-original-record-toggle"
                  data-voice-close={showOriginalRecord ? "" : undefined}
                  onClick={() =>
                    setExpandedRecordRevisionId(
                      showOriginalRecord ? null : revision.id,
                    )
                  }
                  style={CREW_JADE_TEXT_STYLE}
                  type="button"
                >
                  <span>
                    {showOriginalRecord
                      ? t(m.revisionOriginalRecordHide)
                      : t(m.revisionOriginalRecordShow)}
                  </span>
                  <Icon
                    className={cn(
                      "transition-transform duration-150 motion-reduce:transition-none",
                      showOriginalRecord ? "rotate-180" : "",
                    )}
                    icon={ArrowDown01Icon}
                    size={13}
                  />
                </button>
                {showOriginalRecord ? (
                  <div
                    className="mt-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs leading-relaxed"
                    data-testid="crew-revision-original-record"
                    id={originalRecordId}
                  >
                    <p className="font-medium text-foreground">
                      {t(m.revisionOriginalRecordHeading)}
                    </p>
                    <p className="mt-0.5 text-muted-foreground [overflow-wrap:anywhere]">
                      {originalSummaryText}
                    </p>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
        <p className="mt-3 flex items-start gap-1.5 text-xs leading-relaxed text-muted-foreground">
          <span className="mt-0.5 shrink-0" style={CREW_JADE_TEXT_STYLE}>
            <Icon icon={SquareLock02Icon} size={13} />
          </span>
          <span>{t(m.confirmGuarantee)}</span>
        </p>
      </div>

      {isReviewStep ? (
        <div className="space-y-2">
          {feedbackSavedText ? (
            <p
              className="rounded-lg border-l-2 bg-muted/40 px-3 py-2 text-xs font-medium text-foreground"
              data-testid="crew-review-feedback-status"
              role="status"
              style={CREW_JADE_NOTICE_STYLE}
            >
              {feedbackSavedText}
            </p>
          ) : !alreadyHasFeedback ? (
            <div
              className="flex flex-wrap items-center gap-2"
              data-testid="crew-review-feedback-actions"
            >
              <Button
                data-testid="crew-review-keep"
                disabled={feedbackPending || undoing}
                loading={feedbackPending}
                onClick={() => onFeedback("keep_helpful")}
                tone="primary"
              >
                {t(m.reviewFeedbackKeep)}
              </Button>
              <Button
                data-testid="crew-review-adjust"
                disabled={feedbackPending || undoing}
                onClick={() => onFeedback("tweak_needed")}
                tone="secondary"
              >
                {t(m.reviewFeedbackAdjust)}
              </Button>
              <Button
                data-testid="crew-review-restore"
                disabled={feedbackPending || undoing}
                onClick={() => onFeedback("revert_preferred")}
                tone="secondary"
              >
                {t(m.reviewFeedbackRestore)}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {!canUndoNow && !revision.undone_at && revision.undo_blocked_reason ? (
        <p
          className="text-xs text-muted-foreground"
          data-testid="crew-undo-blocked-note"
          role="status"
        >
          {t(m.undoBlockedNotice)}
        </p>
      ) : null}

      {undoErrorText ? (
        <div
          className="flex items-start gap-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-3 text-xs text-(--app-status-danger-text)"
          data-testid="crew-applied-error"
          role="alert"
        >
          <Icon className="mt-0.5 shrink-0" icon={AlertCircleIcon} size={14} />
          <span className="[overflow-wrap:anywhere]">{undoErrorText}</span>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {canUndoNow ? (
            <Button
              data-testid="crew-undo-button"
              disabled={undoing || feedbackPending}
              loading={undoing}
              onClick={onUndo}
              tone="secondary"
            >
              <Icon icon={Undo02Icon} size={14} />
              <span>{undoing ? t(m.undoingAction) : t(m.undoAction)}</span>
            </Button>
          ) : null}
          {!isReviewStep ? (
            <span className="text-xs text-muted-foreground">
              {t(m.waitForActivityNote)}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          {onBackToOverview ? (
            <Button
              data-testid="crew-back-to-overview"
              disabled={undoing || feedbackPending}
              onClick={onBackToOverview}
              tone="ghost"
            >
              {t(m.backToOverview)}
            </Button>
          ) : null}
          <Button onClick={onClose} tone={isReviewStep ? "ghost" : "primary"}>
            {t(m.doneCloseAction)}
          </Button>
        </div>
      </div>
    </div>
  );
}
