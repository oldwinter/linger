import {
  Alert02Icon,
  ArrowRight01Icon,
  ArrowTurnBackwardIcon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import {
  formatHandoffReasonCode,
  formatOpsCanvasError,
} from "./ops-canvas-handoff-model";
import { truncateCodePoints } from "./ops-canvas-model";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  OpsCanvasActionError,
  OpsCanvasHandoffRunReceipt,
  OpsCanvasHandoffSendBackRecord,
  OpsCanvasHandoffWire,
} from "./ops-canvas-types";
import { opsCanvasPhase3Messages as p3 } from "./workflow-phase3-lingerx/ops-canvas-phase3.messages";
import {
  OPS_CANVAS_SEND_BACK_FEEDBACK_MAX,
  OPS_CANVAS_SEND_BACK_REASON_MAX,
  clampSendBackLimit,
  countUnicodeCodePoints,
  generateSendBackOperationId,
  isAwaitingReviewRun,
  isEscalatedHandoffRun,
  safeSendBackHistory,
  validateSendBackFeedback,
} from "./workflow-phase3-lingerx/ops-canvas-workflow-model";

export interface OpsCanvasSendBackSubmission {
  readonly feedback: string;
  readonly reason?: string;
  readonly sendBackOperationId: string;
}

export interface OpsCanvasHandoffApprovalCardProps {
  readonly wire: OpsCanvasHandoffWire;
  readonly run: OpsCanvasHandoffRunReceipt;
  readonly sourceTitle: string;
  readonly targetTitle: string;
  readonly simple: boolean;
  readonly readOnly: boolean;
  readonly approving: boolean;
  readonly rejecting: boolean;
  readonly sendingBack?: boolean;
  readonly serverError: OpsCanvasActionError | null;
  readonly hasFallbackDecision?: boolean;
  readonly onSwitchToDecision?: () => void;
  readonly onApprove: (reason?: string) => void;
  readonly onReject: (reason?: string) => void;
  readonly onSendBack?: (
    input: OpsCanvasSendBackSubmission,
    onSent?: () => void,
  ) => void;
  readonly onClose: () => void;
}

function HandoffSendBackHistoryBox({
  history,
  historyOpen,
  isEscalated,
  onToggleHistory,
}: {
  readonly history: readonly OpsCanvasHandoffSendBackRecord[];
  readonly historyOpen: boolean;
  readonly isEscalated: boolean;
  readonly onToggleHistory: () => void;
}) {
  const t = useT();
  const historyListId = useId();
  if (history.length === 0) return null;
  return (
    <div
      className="mt-3 rounded-xl border border-border bg-app-surface-soft p-2.5 text-xs"
      data-testid="ops-canvas-handoff-sendback-history"
    >
      {isEscalated ? (
        <p className="text-2xs font-semibold uppercase tracking-wide text-app-muted">
          {t(p3.escalatedHistoryTitle, { count: history.length })}
        </p>
      ) : (
        <button
          aria-controls={historyListId}
          aria-expanded={historyOpen}
          className="flex w-full items-center justify-between text-left text-2xs font-semibold uppercase tracking-wide text-app-muted hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="ops-canvas-handoff-sendback-history-toggle"
          data-voice-readonly=""
          onClick={onToggleHistory}
          type="button"
        >
          <span>{t(p3.sendBackHistoryToggle, { count: history.length })}</span>
        </button>
      )}
      {isEscalated || historyOpen ? (
        <ul
          className="mt-2 max-h-36 space-y-1.5 overflow-y-auto"
          id={historyListId}
        >
          {history.map((item) => (
            <li
              className="rounded-lg border border-border bg-app-surface px-2.5 py-1.5 text-2xs"
              key={`${item.attempt}:${item.sendBackOperationId ?? item.sentAt}`}
            >
              <div className="flex items-center justify-between gap-2 font-medium text-app-ink">
                <span>
                  {t(p3.sendBackHistoryAttempt, { attempt: item.attempt })}
                </span>
                {item.reason ? (
                  <span className="truncate text-app-muted">{item.reason}</span>
                ) : null}
              </div>
              <p className="mt-0.5 whitespace-pre-wrap break-words leading-4 text-app-muted">
                {item.feedback}
              </p>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function HandoffSendBackInlineForm({
  busy,
  feedback,
  feedbackCodePoints,
  feedbackFieldId,
  feedbackOverLimit,
  formId,
  isLastSendBackChance,
  localError,
  onCompositionEnd,
  onCompositionStart,
  onFeedbackChange,
  onReasonChange,
  onSubmit,
  reason,
  reasonFieldId,
  sendingBack,
}: {
  readonly busy: boolean;
  readonly feedback: string;
  readonly feedbackCodePoints: number;
  readonly feedbackFieldId: string;
  readonly feedbackOverLimit: boolean;
  readonly formId: string;
  readonly isLastSendBackChance: boolean;
  readonly localError: string | null;
  readonly onCompositionEnd: () => void;
  readonly onCompositionStart: () => void;
  readonly onFeedbackChange: (next: string) => void;
  readonly onReasonChange: (next: string) => void;
  readonly onSubmit: () => void;
  readonly reason: string;
  readonly reasonFieldId: string;
  readonly sendingBack: boolean;
}) {
  const t = useT();
  return (
    <div
      aria-label={t(p3.sendBackFeedbackLabel)}
      className="mt-3 space-y-2.5 rounded-xl border border-border bg-app-surface-soft p-3"
      data-testid="ops-canvas-handoff-sendback-form"
      id={formId}
      role="region"
    >
      <div>
        <div className="flex items-center justify-between gap-2">
          <label
            className="text-xs font-medium text-app-ink"
            htmlFor={feedbackFieldId}
          >
            {t(p3.sendBackFeedbackLabel)}
          </label>
          <span
            className={cn(
              "text-2xs tabular-nums",
              feedbackOverLimit
                ? "font-semibold text-(--app-status-danger-text)"
                : "text-app-muted",
            )}
            data-testid="ops-canvas-handoff-sendback-feedback-counter"
          >
            {feedbackCodePoints} / {OPS_CANVAS_SEND_BACK_FEEDBACK_MAX}
          </span>
        </div>
        <textarea
          className="mt-1 min-h-20 w-full resize-y rounded-xl border border-border bg-app-surface px-2.5 py-2 text-xs leading-4 text-app-ink placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="ops-canvas-handoff-sendback-feedback-input"
          disabled={busy}
          id={feedbackFieldId}
          onChange={(event) => onFeedbackChange(event.target.value)}
          onCompositionEnd={onCompositionEnd}
          onCompositionStart={onCompositionStart}
          onKeyDown={(event) => {
            if (isImeComposition(event)) return;
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
              event.preventDefault();
              onSubmit();
            }
          }}
          placeholder={t(p3.sendBackFeedbackPlaceholder)}
          rows={3}
          value={feedback}
        />
      </div>

      <div>
        <label
          className="block text-2xs font-medium text-app-muted"
          htmlFor={reasonFieldId}
        >
          {t(p3.sendBackReasonLabel)}
        </label>
        <input
          className="mt-1 h-8 w-full rounded-xl border border-border bg-app-surface px-2.5 text-xs text-app-ink placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="ops-canvas-handoff-sendback-reason-input"
          disabled={busy}
          id={reasonFieldId}
          maxLength={OPS_CANVAS_SEND_BACK_REASON_MAX}
          onChange={(event) => onReasonChange(event.target.value)}
          placeholder={t(p3.sendBackReasonPlaceholder)}
          type="text"
          value={reason}
        />
      </div>

      {isLastSendBackChance ? (
        <p
          className="rounded-lg border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-2.5 py-1.5 text-2xs leading-4 text-(--app-status-warning-text)"
          data-testid="ops-canvas-handoff-sendback-last-chance"
        >
          {t(p3.sendBackLastChanceHint)}
        </p>
      ) : null}

      {localError ? (
        <p
          className="text-2xs font-medium text-(--app-status-danger-text)"
          data-testid="ops-canvas-handoff-sendback-local-error"
          role="alert"
        >
          {localError}
        </p>
      ) : null}

      <Button
        className="w-full"
        data-testid="ops-canvas-handoff-sendback-submit-btn"
        data-voice-risk="never"
        disabled={busy || feedbackOverLimit}
        loading={sendingBack}
        onClick={onSubmit}
        size="compact"
        tone="primary"
      >
        <Icon icon={ArrowTurnBackwardIcon} size={13} />
        <span>
          {sendingBack
            ? t(p3.sendBackSubmittingAction)
            : t(p3.sendBackSubmitAction)}
        </span>
      </Button>
    </div>
  );
}

function HandoffApprovalActions({
  approving,
  busy,
  canSendBack,
  isEscalated,
  isReview,
  onApprove,
  onReject,
  onToggleSendBack,
  readOnly,
  rejecting,
  sendBackFormId,
  sendBackOpen,
}: {
  readonly approving: boolean;
  readonly busy: boolean;
  readonly canSendBack: boolean;
  readonly isEscalated: boolean;
  readonly isReview: boolean;
  readonly onApprove: () => void;
  readonly onReject: () => void;
  readonly onToggleSendBack: () => void;
  readonly readOnly: boolean;
  readonly rejecting: boolean;
  readonly sendBackFormId: string;
  readonly sendBackOpen: boolean;
}) {
  const t = useT();
  if (readOnly) return null;
  if (isEscalated) {
    return (
      <div className="mt-4 space-y-2">
        <Button
          className="w-full"
          data-testid="ops-canvas-handoff-reject-btn"
          data-voice-risk="never"
          disabled={busy}
          loading={rejecting}
          onClick={onReject}
          size="compact"
          tone="danger"
        >
          <span>
            {rejecting
              ? t(p3.escalatedDismissingAction)
              : t(p3.escalatedDismissAction)}
          </span>
        </Button>
        <p className="text-center text-2xs leading-4 text-app-muted">
          {t(p3.escalatedGuidance)}
        </p>
      </div>
    );
  }
  return (
    <div className="mt-4 flex flex-col gap-2">
      <Button
        className="w-full"
        data-testid="ops-canvas-handoff-approve-btn"
        data-voice-risk="never"
        disabled={busy}
        loading={approving}
        onClick={onApprove}
        size="compact"
        tone="primary"
      >
        <Icon icon={CheckmarkCircle02Icon} size={13} />
        <span>
          {approving ? t(m.handoffApprovingAction) : t(m.handoffApproveAction)}
        </span>
      </Button>
      {isReview && canSendBack ? (
        <Button
          aria-controls={sendBackFormId}
          aria-expanded={sendBackOpen}
          className="w-full"
          data-testid="ops-canvas-handoff-sendback-toggle-btn"
          data-voice-readonly=""
          disabled={busy}
          onClick={onToggleSendBack}
          size="compact"
          tone="secondary"
        >
          <Icon icon={ArrowTurnBackwardIcon} size={13} />
          <span>
            {t(sendBackOpen ? p3.sendBackHideAction : p3.sendBackToggleAction)}
          </span>
        </Button>
      ) : null}
      <Button
        className="w-full"
        data-testid="ops-canvas-handoff-reject-btn"
        data-voice-risk="never"
        disabled={busy}
        loading={rejecting}
        onClick={onReject}
        size="compact"
        tone="secondary"
      >
        <span>
          {rejecting ? t(m.handoffRejectingAction) : t(m.handoffRejectAction)}
        </span>
      </Button>
    </div>
  );
}

function HandoffApprovalHeader({
  cardTitle,
  hasFallbackDecision,
  isEscalated,
  isReview,
  onClose,
  onSwitchToDecision,
  run,
  sendBackCount,
  sendBackLimit,
  sourceTitle,
  statusBadgeText,
  targetTitle,
  wire,
}: {
  readonly cardTitle: string;
  readonly hasFallbackDecision: boolean;
  readonly isEscalated: boolean;
  readonly isReview: boolean;
  readonly onClose: () => void;
  readonly onSwitchToDecision?: () => void;
  readonly run: OpsCanvasHandoffRunReceipt;
  readonly sendBackCount: number;
  readonly sendBackLimit: number;
  readonly sourceTitle: string;
  readonly statusBadgeText: string;
  readonly targetTitle: string;
  readonly wire: OpsCanvasHandoffWire;
}) {
  const t = useT();
  return (
    <>
      {hasFallbackDecision && onSwitchToDecision ? (
        <div className="mb-3 grid grid-cols-2 gap-1 rounded-xl border border-border bg-app-surface-soft p-1">
          <button
            aria-pressed="true"
            className="rounded-lg bg-primary px-2 py-1 text-2xs font-medium text-primary-foreground"
            data-testid="ops-canvas-approval-tab-handoff"
            data-voice-readonly=""
            type="button"
          >
            {t(m.handoffApprovalTabHandoff)}
          </button>
          <button
            aria-pressed="false"
            className="rounded-lg px-2 py-1 text-2xs font-medium text-app-muted hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="ops-canvas-approval-tab-decision"
            data-voice-readonly=""
            onClick={onSwitchToDecision}
            type="button"
          >
            {t(m.handoffApprovalTabDecision)}
          </button>
        </div>
      ) : null}

      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <h2 className="text-sm font-semibold text-app-ink">{cardTitle}</h2>
            <StatusPill tone={isEscalated ? "danger" : "warning"}>
              {statusBadgeText}
            </StatusPill>
          </div>
          <p className="mt-1 flex items-center gap-1 text-xs text-app-muted">
            <span className="truncate font-medium text-app-ink">
              {truncateCodePoints(sourceTitle, 20)}
            </span>
            <Icon className="shrink-0" icon={ArrowRight01Icon} size={11} />
            <span className="truncate font-medium text-app-ink">
              {truncateCodePoints(targetTitle, 20)}
            </span>
          </p>
        </div>
        <button
          aria-label={t(m.handoffApprovalCloseAria)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="ops-canvas-handoff-approval-close"
          data-voice-close=""
          onClick={onClose}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </button>
      </div>

      <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-2xs text-app-muted">
        <span className="rounded-md border border-border bg-app-surface-soft px-2 py-0.5">
          {t(
            wire.trigger === "on_complete"
              ? m.handoffTriggerOnComplete
              : m.handoffTriggerOnApproval,
          )}
        </span>
        <span className="rounded-md border border-border bg-app-surface-soft px-2 py-0.5 tabular-nums">
          {t(m.handoffHopBadge, { hop: run.hopCount, max: wire.maxHops })}
        </span>
        {isReview || isEscalated ? (
          <span
            className={cn(
              "rounded-md border px-2 py-0.5 font-medium tabular-nums",
              isEscalated
                ? "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
                : "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
            )}
            data-testid="ops-canvas-handoff-sendback-counter"
          >
            {t(p3.sendBackCountBadge, {
              count: sendBackCount,
              limit: sendBackLimit,
            })}
          </span>
        ) : null}
      </div>
    </>
  );
}

/**
 * Unified 3-state approval / review / circuit-breaker takeover card:
 * - `awaiting_approval` (Wave A2a): Approve or Reject.
 * - `awaiting_review` (Phase 3 `you_review`): Approve, Reject, or inline Send-Back
 *   revision feedback with durable `sendBackCount / sendBackLimit` counter, history,
 *   IME guard, and idempotency key rotation.
 * - `needs_you_escalated` / `circuitBreakerTripped` (Phase 3 circuit breaker):
 *   Red danger card that hides/disables Approve & Send-Back, surfaces full
 *   `sendBackHistory`, and offers only "End this handoff" (`reject`).
 */
export function OpsCanvasHandoffApprovalCard({
  approving,
  hasFallbackDecision = false,
  onApprove,
  onClose,
  onReject,
  onSendBack,
  onSwitchToDecision,
  readOnly,
  rejecting,
  run,
  sendingBack = false,
  serverError,
  simple,
  sourceTitle,
  targetTitle,
  wire,
}: OpsCanvasHandoffApprovalCardProps) {
  const t = useT();
  const reasonFieldId = useId();
  const sendBackFormId = useId();
  const sendBackFeedbackId = useId();
  const sendBackReasonId = useId();

  const [reason, setReason] = useState("");
  const [sendBackOpen, setSendBackOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [sendBackFeedback, setSendBackFeedback] = useState("");
  const [sendBackReason, setSendBackReason] = useState("");
  const [localSendBackError, setLocalSendBackError] = useState<string | null>(
    null,
  );

  const sendBackOpIdRef = useRef<string | null>(null);
  const isComposingRef = useRef(false);

  const rotateSendBackKey = () => {
    sendBackOpIdRef.current = generateSendBackOperationId();
    setLocalSendBackError(null);
  };

  const isEscalated = isEscalatedHandoffRun(run);
  const isReview = isAwaitingReviewRun(run);
  const sendBackCount =
    typeof run.sendBackCount === "number" && Number.isFinite(run.sendBackCount)
      ? Math.max(0, Math.round(run.sendBackCount))
      : 0;
  const sendBackLimit = clampSendBackLimit(
    run.sendBackLimit ?? wire.sendBackLimit,
  );
  const sendBackHistory = safeSendBackHistory(run.sendBackHistory);
  const isLastSendBackChance =
    isReview && sendBackCount === Math.max(0, sendBackLimit - 1);

  const busy = approving || rejecting || sendingBack;
  const trimmedReason = reason.trim() || undefined;
  const feedbackCodePoints = countUnicodeCodePoints(sendBackFeedback);
  const feedbackOverLimit =
    feedbackCodePoints > OPS_CANVAS_SEND_BACK_FEEDBACK_MAX;

  const cardTitle = isEscalated
    ? t(p3.escalatedCardTitle)
    : isReview
      ? t(p3.reviewCardTitle)
      : t(m.handoffApprovalTitle);

  const statusBadgeText = isEscalated
    ? t(p3.escalatedStatusBadge)
    : isReview
      ? t(p3.reviewStatusBadge)
      : t(m.statusNeedsYou);

  const handleSubmitSendBack = () => {
    if (readOnly || busy || isEscalated || !isReview || !onSendBack) return;
    if (isComposingRef.current) return;
    const validation = validateSendBackFeedback(sendBackFeedback);
    if (!validation.ok) {
      setLocalSendBackError(
        validation.error === "too_long"
          ? t(p3.sendBackFeedbackTooLongError, {
              max: OPS_CANVAS_SEND_BACK_FEEDBACK_MAX,
            })
          : t(p3.sendBackFeedbackEmptyError),
      );
      return;
    }
    setLocalSendBackError(null);
    const trimmedSbReason = sendBackReason.trim() || undefined;
    const sendBackOperationId =
      sendBackOpIdRef.current ?? generateSendBackOperationId();
    sendBackOpIdRef.current = sendBackOperationId;
    onSendBack(
      {
        feedback: validation.trimmed,
        ...(trimmedSbReason ? { reason: trimmedSbReason } : {}),
        sendBackOperationId,
      },
      () => {
        setSendBackFeedback("");
        setSendBackReason("");
        setSendBackOpen(false);
        sendBackOpIdRef.current = null;
      },
    );
  };

  return (
    <section
      aria-label={cardTitle}
      className={cn(
        "flex flex-col rounded-2xl border bg-app-surface/95 p-4 text-app-ink shadow-xl backdrop-blur-md",
        isEscalated
          ? "border-(--app-status-danger-border)"
          : "border-(--app-status-warning-border)",
      )}
      data-handoff-run-status={run.status}
      data-testid="ops-canvas-handoff-approval-card"
      data-voice-closable="true"
    >
      <HandoffApprovalHeader
        cardTitle={cardTitle}
        hasFallbackDecision={hasFallbackDecision}
        isEscalated={isEscalated}
        isReview={isReview}
        onClose={onClose}
        onSwitchToDecision={onSwitchToDecision}
        run={run}
        sendBackCount={sendBackCount}
        sendBackLimit={sendBackLimit}
        sourceTitle={sourceTitle}
        statusBadgeText={statusBadgeText}
        targetTitle={targetTitle}
        wire={wire}
      />

      {isEscalated ? (
        <div
          className="mt-3 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-3 text-xs"
          data-testid="ops-canvas-handoff-circuit-breaker-banner"
          role="alert"
        >
          <div className="flex items-center gap-1.5 font-semibold text-(--app-status-danger-text)">
            <Icon className="shrink-0" icon={Alert02Icon} size={14} />
            <span>{t(p3.escalatedBannerTitle)}</span>
          </div>
          <p className="mt-1 leading-4 text-(--app-status-danger-text)">
            {t(p3.escalatedBannerBody, {
              count: sendBackCount,
              limit: sendBackLimit,
            })}
          </p>
        </div>
      ) : (
        <div
          className="mt-3 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) p-3 text-xs"
          data-testid="ops-canvas-handoff-approval-risk"
        >
          <div className="flex items-center gap-1.5 font-semibold text-(--app-status-warning-text)">
            <Icon className="shrink-0" icon={Shield01Icon} size={13} />
            <span>{t(m.handoffApprovalRiskLabel)}</span>
          </div>
          <p className="mt-1 leading-4 text-(--app-status-warning-text)">
            {formatHandoffReasonCode(run.reasonCode, t, run.status)}
          </p>
        </div>
      )}

      <div className="mt-3">
        <span className="block text-2xs font-semibold uppercase tracking-wide text-app-muted">
          {t(m.handoffApprovalPromptLabel)}
        </span>
        <div
          className="mt-1 max-h-36 overflow-y-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-app-surface-soft px-3 py-2 text-xs leading-5 text-app-ink"
          data-testid="ops-canvas-handoff-approval-prompt"
        >
          {typeof wire.handoffPromptTemplate === "string"
            ? wire.handoffPromptTemplate
            : ""}
        </div>
      </div>

      <HandoffSendBackHistoryBox
        history={sendBackHistory}
        historyOpen={historyOpen}
        isEscalated={isEscalated}
        onToggleHistory={() => setHistoryOpen((open) => !open)}
      />

      {!readOnly && isReview && sendBackOpen ? (
        <HandoffSendBackInlineForm
          busy={busy}
          feedback={sendBackFeedback}
          feedbackCodePoints={feedbackCodePoints}
          feedbackFieldId={sendBackFeedbackId}
          feedbackOverLimit={feedbackOverLimit}
          formId={sendBackFormId}
          isLastSendBackChance={isLastSendBackChance}
          localError={localSendBackError}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onFeedbackChange={(next) => {
            setSendBackFeedback(next);
            rotateSendBackKey();
          }}
          onReasonChange={(next) => {
            setSendBackReason(next);
            rotateSendBackKey();
          }}
          onSubmit={handleSubmitSendBack}
          reason={sendBackReason}
          reasonFieldId={sendBackReasonId}
          sendingBack={sendingBack}
        />
      ) : null}

      {!readOnly && !isEscalated ? (
        <div className="mt-3">
          <label
            className="block text-xs font-medium text-app-ink"
            htmlFor={reasonFieldId}
          >
            {t(m.handoffApprovalReasonLabel)}
          </label>
          <input
            className="mt-1 h-8 w-full rounded-xl border border-border bg-app-surface px-3 text-xs text-app-ink placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="ops-canvas-handoff-approval-reason"
            disabled={busy}
            id={reasonFieldId}
            maxLength={240}
            onChange={(event) => setReason(event.target.value)}
            placeholder={t(m.handoffApprovalReasonPlaceholder)}
            type="text"
            value={reason}
          />
        </div>
      ) : null}

      {serverError ? (
        <div
          className="mt-3 flex items-start gap-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
          data-testid="ops-canvas-handoff-approval-error"
          role="alert"
        >
          <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
          <span className="min-w-0 flex-1 break-words">
            {serverError.code === "OPS_CANVAS_ZONE_PAUSED" && isReview
              ? t(p3.sendBackZonePausedHint)
              : formatOpsCanvasError(serverError, t, simple)}
          </span>
        </div>
      ) : null}

      <HandoffApprovalActions
        approving={approving}
        busy={busy}
        canSendBack={Boolean(onSendBack)}
        isEscalated={isEscalated}
        isReview={isReview}
        onApprove={() => onApprove(trimmedReason)}
        onReject={() => onReject(trimmedReason)}
        onToggleSendBack={() => setSendBackOpen((open) => !open)}
        readOnly={readOnly}
        rejecting={rejecting}
        sendBackFormId={sendBackFormId}
        sendBackOpen={sendBackOpen}
      />
    </section>
  );
}
