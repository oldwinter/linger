import {
  Alert02Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";

import {
  formatHandoffReasonCode,
  formatOpsCanvasError,
} from "./ops-canvas-handoff-model";
import { truncateCodePoints } from "./ops-canvas-model";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  OpsCanvasActionError,
  OpsCanvasHandoffRunReceipt,
  OpsCanvasHandoffWire,
} from "./ops-canvas-types";

export interface OpsCanvasHandoffApprovalCardProps {
  readonly wire: OpsCanvasHandoffWire;
  readonly run: OpsCanvasHandoffRunReceipt;
  readonly sourceTitle: string;
  readonly targetTitle: string;
  readonly simple: boolean;
  readonly readOnly: boolean;
  readonly approving: boolean;
  readonly rejecting: boolean;
  readonly serverError: OpsCanvasActionError | null;
  readonly hasFallbackDecision?: boolean;
  readonly onSwitchToDecision?: () => void;
  readonly onApprove: (reason?: string) => void;
  readonly onReject: (reason?: string) => void;
  readonly onClose: () => void;
}

/**
 * In-place approval card specifically for Track B2 `approval:hwapr_...` pending
 * handoff runs, showing risk reason, prompt preview, optional note, and
 * human-owner-only Approve/Reject actions.
 */
export function OpsCanvasHandoffApprovalCard({
  approving,
  hasFallbackDecision = false,
  onApprove,
  onClose,
  onReject,
  onSwitchToDecision,
  readOnly,
  rejecting,
  run,
  serverError,
  simple,
  sourceTitle,
  targetTitle,
  wire,
}: OpsCanvasHandoffApprovalCardProps) {
  const t = useT();
  const reasonFieldId = useId();
  const [reason, setReason] = useState("");

  const busy = approving || rejecting;
  const trimmedReason = reason.trim() || undefined;

  return (
    <section
      aria-label={t(m.handoffApprovalTitle)}
      className="flex flex-col rounded-2xl border border-(--app-status-warning-border) bg-app-surface/95 p-4 text-app-ink shadow-xl backdrop-blur-md"
      data-testid="ops-canvas-handoff-approval-card"
      data-voice-closable="true"
    >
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
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-app-ink">
              {t(m.handoffApprovalTitle)}
            </h2>
            <StatusPill tone="warning">{t(m.statusNeedsYou)}</StatusPill>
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
      </div>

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

      {!readOnly ? (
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
            {formatOpsCanvasError(serverError, t, simple)}
          </span>
        </div>
      ) : null}

      {!readOnly ? (
        <div className="mt-4 flex flex-col gap-2">
          <Button
            className="w-full"
            data-testid="ops-canvas-handoff-approve-btn"
            data-voice-risk="never"
            disabled={busy}
            loading={approving}
            onClick={() => onApprove(trimmedReason)}
            size="compact"
            tone="primary"
          >
            <Icon icon={CheckmarkCircle02Icon} size={13} />
            <span>
              {approving
                ? t(m.handoffApprovingAction)
                : t(m.handoffApproveAction)}
            </span>
          </Button>
          <Button
            className="w-full"
            data-testid="ops-canvas-handoff-reject-btn"
            data-voice-risk="never"
            disabled={busy}
            loading={rejecting}
            onClick={() => onReject(trimmedReason)}
            size="compact"
            tone="secondary"
          >
            <span>
              {rejecting
                ? t(m.handoffRejectingAction)
                : t(m.handoffRejectAction)}
            </span>
          </Button>
        </div>
      ) : null}
    </section>
  );
}
