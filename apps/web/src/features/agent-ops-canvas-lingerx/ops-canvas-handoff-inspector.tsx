import {
  Alert02Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  PauseIcon,
  PlayIcon,
  Scissor01Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  OPS_CANVAS_HANDOFF_PROMPT_MAX,
  clampMaxHops,
  countCodePoints,
  deriveHandoffWireVisualState,
  detectLocalHandoffCycle,
  formatHandoffReasonCode,
  formatOpsCanvasError,
  safeWirePendingRuns,
  validateHandoffPrompt,
  type HandoffWireVisualState,
} from "./ops-canvas-handoff-model";
import { truncateCodePoints } from "./ops-canvas-model";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  OpsCanvasActionError,
  OpsCanvasHandoffRunReceipt,
  OpsCanvasHandoffTrigger,
  OpsCanvasHandoffWire,
  OpsCanvasNode,
  UpdateOpsCanvasHandoffWireRequest,
} from "./ops-canvas-types";
import { opsCanvasPhase3Messages as p3 } from "./workflow-phase3-lingerx/ops-canvas-phase3.messages";
import {
  clampSendBackLimit,
  isActionableReviewOrApprovalRun,
  isAwaitingReviewRun,
  isEscalatedHandoffRun,
  safeSendBackHistory,
} from "./workflow-phase3-lingerx/ops-canvas-workflow-model";

const MAX_HOPS_OPTIONS = [1, 2, 3, 4, 5] as const;
const SEND_BACK_LIMIT_OPTIONS = [1, 2, 3, 4, 5] as const;

function wireStatusPillTone(
  state: HandoffWireVisualState,
): "danger" | "info" | "neutral" | "success" | "warning" {
  switch (state) {
    case "awaiting_review":
    case "awaiting_approval":
      return "warning";
    case "escalated":
    case "blocked":
    case "failed":
      return "danger";
    case "paused":
      return "neutral";
    case "dispatched":
      return "success";
    case "active":
      return "info";
  }
}

function wireStatusLabelMessage(state: HandoffWireVisualState) {
  switch (state) {
    case "escalated":
      return p3.stateEscalated;
    case "awaiting_review":
      return p3.stateAwaitingReview;
    case "awaiting_approval":
      return m.handoffStateAwaitingApproval;
    case "blocked":
      return m.handoffStateBlocked;
    case "failed":
      return m.handoffStateFailed;
    case "paused":
      return m.handoffStatePaused;
    case "dispatched":
      return m.handoffStateDispatched;
    case "active":
      return m.handoffStateActive;
  }
}

function formatShortTimestamp(iso: string | undefined): string {
  if (!iso) return "";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "";
  const diffSec = Math.max(0, Math.round((Date.now() - parsed) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  return new Date(parsed).toLocaleDateString();
}

export interface OpsCanvasHandoffInspectorProps {
  readonly wire: OpsCanvasHandoffWire;
  readonly wires: readonly OpsCanvasHandoffWire[];
  readonly nodes: readonly OpsCanvasNode[];
  readonly sourceTitle: string;
  readonly targetTitle: string;
  readonly targetNodeId: string;
  readonly simple: boolean;
  readonly readOnly: boolean;
  readonly saving: boolean;
  readonly toggling: boolean;
  readonly serverError: OpsCanvasActionError | null;
  readonly onClearServerError: () => void;
  readonly onToggleEnabled: (
    wire: OpsCanvasHandoffWire,
    nextEnabled: boolean,
  ) => void;
  readonly onSaveChanges: (
    wireId: string,
    patch: UpdateOpsCanvasHandoffWireRequest,
    onSaved?: () => void,
  ) => void;
  readonly onOpenApproval: (
    wire: OpsCanvasHandoffWire,
    run: OpsCanvasHandoffRunReceipt,
    targetNodeId: string,
  ) => void;
  readonly onRequestCutWire: (wire: OpsCanvasHandoffWire) => void;
  readonly onClose: () => void;
}

function HandoffInspectorReceiptAndPending({
  isBlockedMaxHops,
  onOpenApproval,
  simple,
  targetNodeId,
  wire,
}: {
  readonly wire: OpsCanvasHandoffWire;
  readonly simple: boolean;
  readonly isBlockedMaxHops: boolean;
  readonly targetNodeId: string;
  readonly onOpenApproval: (
    wire: OpsCanvasHandoffWire,
    run: OpsCanvasHandoffRunReceipt,
    targetNodeId: string,
  ) => void;
}) {
  const t = useT();
  const pendingRuns = safeWirePendingRuns(wire);
  let pendingApproval: OpsCanvasHandoffRunReceipt | null = null;
  const otherPendingRuns: OpsCanvasHandoffRunReceipt[] = [];
  for (const run of pendingRuns) {
    if (
      !pendingApproval &&
      isActionableReviewOrApprovalRun(run) &&
      Boolean(run.approvalRequestId)
    ) {
      pendingApproval = run;
    } else {
      otherPendingRuns.push(run);
    }
  }

  const pendingIsEscalated = isEscalatedHandoffRun(pendingApproval);
  const pendingIsReview = isAwaitingReviewRun(pendingApproval);
  const pendingSendBackCount = pendingApproval?.sendBackCount ?? 0;
  const pendingSendBackLimit = clampSendBackLimit(
    pendingApproval?.sendBackLimit ?? wire.sendBackLimit,
  );
  const pendingHistory = safeSendBackHistory(pendingApproval?.sendBackHistory);
  const latestSendBack =
    pendingHistory.length > 0
      ? pendingHistory[pendingHistory.length - 1]
      : null;

  return (
    <>
      {pendingApproval ? (
        <section
          className={cn(
            "mt-3 rounded-xl border p-3 text-xs",
            pendingIsEscalated
              ? "border-(--app-status-danger-border) bg-(--app-status-danger-surface)"
              : "border-(--app-status-warning-border) bg-(--app-status-warning-surface)",
          )}
          data-testid="ops-canvas-handoff-inspector-pending-approval"
        >
          <div className="flex items-center justify-between gap-2">
            <h3
              className={cn(
                "text-2xs font-semibold uppercase tracking-wide",
                pendingIsEscalated
                  ? "text-(--app-status-danger-text)"
                  : "text-(--app-status-warning-text)",
              )}
            >
              {t(
                pendingIsEscalated
                  ? p3.escalatedStatusBadge
                  : pendingIsReview
                    ? p3.reviewStatusBadge
                    : m.handoffPendingAwaitingApproval,
              )}
            </h3>
            <span
              className={cn(
                "text-2xs tabular-nums",
                pendingIsEscalated
                  ? "text-(--app-status-danger-text)"
                  : "text-(--app-status-warning-text)",
              )}
            >
              {pendingIsEscalated || pendingIsReview
                ? t(p3.sendBackCountBadge, {
                    count: pendingSendBackCount,
                    limit: pendingSendBackLimit,
                  })
                : t(m.handoffHopBadge, {
                    hop: pendingApproval.hopCount,
                    max: wire.maxHops,
                  })}
            </span>
          </div>
          <p
            className={cn(
              "mt-1.5 leading-4",
              pendingIsEscalated
                ? "text-(--app-status-danger-text)"
                : "text-(--app-status-warning-text)",
            )}
          >
            {formatHandoffReasonCode(
              pendingApproval.reasonCode,
              t,
              pendingApproval.status,
            )}
          </p>
          {latestSendBack ? (
            <p
              className="mt-1.5 line-clamp-2 rounded-lg border border-border bg-app-surface px-2 py-1 text-2xs text-app-muted"
              data-testid="ops-canvas-handoff-inspector-latest-sendback"
            >
              {t(p3.sendBackHistoryAttempt, {
                attempt: latestSendBack.attempt,
              })}
              : {latestSendBack.feedback}
            </p>
          ) : null}
          <Button
            className="mt-2 w-full"
            data-testid={`ops-canvas-handoff-inspector-review-${pendingApproval.operationId}`}
            data-voice-readonly=""
            onClick={() => onOpenApproval(wire, pendingApproval, targetNodeId)}
            size="compact"
            tone={pendingIsEscalated ? "danger" : "primary"}
          >
            {t(
              pendingIsEscalated
                ? p3.pillEscalatedAction
                : pendingIsReview
                  ? p3.pillReviewAction
                  : m.handoffOpenApprovalCard,
            )}
          </Button>
        </section>
      ) : null}

      <section className="mt-3 rounded-xl border border-border bg-app-surface-soft p-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-2xs font-semibold uppercase tracking-wide text-app-muted">
            {t(m.handoffLatestReceiptTitle)}
          </h3>
          {wire.lastRunReceipt ? (
            <span className="text-2xs tabular-nums text-app-muted">
              {t(m.handoffHopBadge, {
                hop: wire.lastRunReceipt.hopCount,
                max: wire.maxHops,
              })}
              {formatShortTimestamp(wire.lastRunReceipt.updatedAt)
                ? ` · ${formatShortTimestamp(wire.lastRunReceipt.updatedAt)}`
                : ""}
            </span>
          ) : null}
        </div>

        {wire.lastRunReceipt ? (
          <div className="mt-2 space-y-1.5 text-xs">
            <p className="leading-4 text-app-ink">
              {formatHandoffReasonCode(
                wire.lastRunReceipt.reasonCode,
                t,
                wire.lastRunReceipt.status,
              )}
            </p>
            {isBlockedMaxHops ? (
              <p
                className="rounded-lg border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-2.5 py-1.5 text-2xs leading-4 text-(--app-status-warning-text)"
                data-testid="ops-canvas-handoff-max-hops-hint"
              >
                {t(m.handoffMaxHopsRecoveryHint)}
              </p>
            ) : null}
            {!simple ? (
              <div className="flex flex-wrap gap-1 pt-0.5 font-mono text-2xs text-app-muted">
                {wire.lastRunReceipt.reasonCode ? (
                  <span className="rounded border border-border bg-app-surface px-1.5 py-0.5">
                    {wire.lastRunReceipt.reasonCode}
                  </span>
                ) : null}
                {wire.lastRunReceipt.chainId ? (
                  <span className="rounded border border-border bg-app-surface px-1.5 py-0.5">
                    {truncateCodePoints(wire.lastRunReceipt.chainId, 16)}
                  </span>
                ) : null}
                <span className="rounded border border-border bg-app-surface px-1.5 py-0.5">
                  {truncateCodePoints(wire.lastRunReceipt.operationId, 18)}
                </span>
              </div>
            ) : null}
          </div>
        ) : (
          <p className="mt-1.5 text-xs text-app-muted">
            {t(m.handoffNoReceiptYet)}
          </p>
        )}
      </section>

      {otherPendingRuns.length > 0 ? (
        <section className="mt-3 space-y-1.5">
          <h3 className="text-2xs font-semibold uppercase tracking-wide text-app-muted">
            {t(m.handoffPendingRunsTitle, { count: pendingRuns.length })}
          </h3>
          <ul className="space-y-1.5">
            {otherPendingRuns.map((run) => (
              <li
                className="flex items-center justify-between gap-2 rounded-xl border border-border bg-app-surface-soft px-3 py-2 text-xs"
                key={run.operationId}
              >
                <div className="min-w-0">
                  <p className="truncate font-medium text-app-ink">
                    {t(
                      isEscalatedHandoffRun(run)
                        ? p3.escalatedStatusBadge
                        : isAwaitingReviewRun(run)
                          ? p3.reviewStatusBadge
                          : run.status === "awaiting_approval"
                            ? m.handoffPendingAwaitingApproval
                            : m.handoffPendingQueued,
                    )}
                  </p>
                  <p className="text-2xs tabular-nums text-app-muted">
                    {t(m.handoffHopBadge, {
                      hop: run.hopCount,
                      max: wire.maxHops,
                    })}
                  </p>
                </div>
                {isActionableReviewOrApprovalRun(run) &&
                run.approvalRequestId ? (
                  <Button
                    data-testid={`ops-canvas-handoff-inspector-review-${run.operationId}`}
                    data-voice-readonly=""
                    onClick={() => onOpenApproval(wire, run, targetNodeId)}
                    size="compact"
                    tone={isEscalatedHandoffRun(run) ? "danger" : "primary"}
                  >
                    {t(
                      isEscalatedHandoffRun(run)
                        ? p3.pillEscalatedAction
                        : isAwaitingReviewRun(run)
                          ? p3.pillReviewAction
                          : m.handoffOpenApprovalCard,
                    )}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

function HandoffInspectorTriggerField({
  onSelect,
  readOnly,
  trigger,
}: {
  readonly trigger: OpsCanvasHandoffTrigger;
  readonly readOnly: boolean;
  readonly onSelect: (option: OpsCanvasHandoffTrigger) => void;
}) {
  const t = useT();
  return (
    <div>
      <span className="block text-xs font-medium text-app-ink">
        {t(m.handoffTriggerLabel)}
      </span>
      <div className="mt-1 grid grid-cols-2 gap-1 rounded-xl border border-border bg-app-surface-soft p-1">
        {(["on_complete", "on_approval"] as const).map((option) => (
          <button
            aria-pressed={trigger === option}
            className={cn(
              "rounded-lg px-2 py-1 text-2xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              trigger === option
                ? "bg-app-surface text-app-ink shadow-xs"
                : "text-app-muted hover:text-app-ink",
            )}
            data-voice-readonly={option === "on_complete" ? "" : undefined}
            data-voice-risk={option === "on_approval" ? "confirm" : undefined}
            disabled={readOnly}
            key={option}
            onClick={() => onSelect(option)}
            type="button"
          >
            {t(
              option === "on_complete"
                ? m.handoffTriggerOnComplete
                : m.handoffTriggerOnApproval,
            )}
          </button>
        ))}
      </div>
    </div>
  );
}

function HandoffInspectorMaxHopsField({
  maxHops,
  onSelect,
  readOnly,
  showSelector,
}: {
  readonly maxHops: number;
  readonly readOnly: boolean;
  readonly showSelector: boolean;
  readonly onSelect: (hop: number) => void;
}) {
  const t = useT();
  if (!showSelector) {
    return (
      <div className="flex items-center gap-1.5 rounded-xl border border-border bg-app-surface-soft px-3 py-2 text-2xs text-app-muted">
        <Icon
          className="shrink-0 text-app-info"
          icon={Shield01Icon}
          size={13}
        />
        <span>{t(m.handoffMaxHopsEverydayBadge, { max: maxHops })}</span>
      </div>
    );
  }
  return (
    <div>
      <span className="block text-xs font-medium text-app-ink">
        {t(m.handoffMaxHopsLabel)}
      </span>
      <div className="mt-1 grid grid-cols-5 gap-1">
        {MAX_HOPS_OPTIONS.map((hop) => (
          <button
            aria-pressed={maxHops === hop}
            className={cn(
              "rounded-lg border py-1 text-xs font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              maxHops === hop
                ? "border-app-info bg-app-surface text-app-info"
                : "border-border bg-app-surface-soft text-app-muted hover:text-app-ink",
            )}
            data-testid={`ops-canvas-handoff-inspector-max-hops-${hop}`}
            data-voice-readonly=""
            disabled={readOnly}
            key={hop}
            onClick={() => onSelect(hop)}
            type="button"
          >
            {hop}
          </button>
        ))}
      </div>
    </div>
  );
}

function HandoffInspectorEditForm({
  approvalToggleId,
  codePoints,
  hasActiveReviewRun,
  isDirty,
  maxHops,
  onSave,
  onUpdateDraft,
  overLimit,
  prompt,
  promptFieldId,
  readOnly,
  requireOwnerApproval,
  saving,
  sendBackLimit,
  showMaxHopsSelector,
  simple,
  trigger,
  youReview,
  youReviewToggleId,
}: {
  readonly approvalToggleId: string;
  readonly codePoints: number;
  readonly hasActiveReviewRun: boolean;
  readonly isDirty: boolean;
  readonly maxHops: number;
  readonly onSave: () => void;
  readonly onUpdateDraft: (
    patch: Partial<{
      readonly trigger: OpsCanvasHandoffTrigger;
      readonly prompt: string;
      readonly requireOwnerApproval: boolean;
      readonly youReview: boolean;
      readonly sendBackLimit: number;
      readonly maxHops: number;
    }>,
  ) => void;
  readonly overLimit: boolean;
  readonly prompt: string;
  readonly promptFieldId: string;
  readonly readOnly: boolean;
  readonly requireOwnerApproval: boolean;
  readonly saving: boolean;
  readonly sendBackLimit: number;
  readonly showMaxHopsSelector: boolean;
  readonly simple: boolean;
  readonly trigger: OpsCanvasHandoffTrigger;
  readonly youReview: boolean;
  readonly youReviewToggleId: string;
}) {
  const t = useT();
  return (
    <div className="mt-3 space-y-3 border-t border-border pt-3">
      <HandoffInspectorTriggerField
        onSelect={(next) => onUpdateDraft({ trigger: next })}
        readOnly={readOnly}
        trigger={trigger}
      />

      <div>
        <div className="flex items-center justify-between gap-2">
          <label
            className="text-xs font-medium text-app-ink"
            htmlFor={promptFieldId}
          >
            {t(m.handoffPromptLabel)}
          </label>
          <span
            className={cn(
              "text-2xs tabular-nums",
              overLimit
                ? "font-semibold text-(--app-status-danger-text)"
                : "text-app-muted",
            )}
          >
            {t(m.handoffPromptCounter, {
              count: codePoints,
              max: OPS_CANVAS_HANDOFF_PROMPT_MAX,
            })}
          </span>
        </div>
        <textarea
          className="mt-1 min-h-20 w-full resize-y rounded-xl border border-border bg-app-surface px-2.5 py-2 text-xs leading-4 text-app-ink placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="ops-canvas-handoff-inspector-prompt"
          disabled={readOnly}
          id={promptFieldId}
          onChange={(event) => onUpdateDraft({ prompt: event.target.value })}
          placeholder={t(m.handoffPromptPlaceholder)}
          rows={3}
          value={prompt}
        />
      </div>

      <label
        className="flex cursor-pointer items-center justify-between gap-2 rounded-xl border border-border bg-app-surface-soft px-3 py-2 text-xs font-medium text-app-ink"
        htmlFor={approvalToggleId}
      >
        <span>
          {t(
            simple
              ? m.handoffRequireApprovalEveryday
              : m.handoffRequireApprovalEngineering,
          )}
        </span>
        <input
          checked={requireOwnerApproval}
          className="size-4 accent-primary"
          data-voice-readonly=""
          disabled={readOnly}
          id={approvalToggleId}
          onChange={(event) =>
            onUpdateDraft({ requireOwnerApproval: event.target.checked })
          }
          type="checkbox"
        />
      </label>

      <div className="rounded-xl border border-border bg-app-surface-soft px-3 py-2">
        <label
          className="flex cursor-pointer items-center justify-between gap-2 text-xs font-medium text-app-ink"
          htmlFor={youReviewToggleId}
        >
          <span>
            {t(
              simple
                ? p3.youReviewToggleEveryday
                : p3.youReviewToggleEngineering,
            )}
          </span>
          <input
            checked={youReview}
            className="size-4 accent-primary"
            data-testid="ops-canvas-handoff-inspector-you-review"
            data-voice-readonly=""
            disabled={readOnly}
            id={youReviewToggleId}
            onChange={(event) =>
              onUpdateDraft({ youReview: event.target.checked })
            }
            type="checkbox"
          />
        </label>
        {youReview ? (
          <div className="mt-2 border-t border-border pt-2">
            <span className="block text-xs font-medium text-app-ink">
              {t(p3.sendBackLimitLabel)}
            </span>
            <div
              aria-label={t(p3.sendBackLimitLabel)}
              className="mt-1 grid grid-cols-5 gap-1"
              role="group"
            >
              {SEND_BACK_LIMIT_OPTIONS.map((limit) => (
                <button
                  aria-pressed={sendBackLimit === limit}
                  className={cn(
                    "rounded-lg border py-1 text-xs font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    sendBackLimit === limit
                      ? "border-app-info bg-app-surface text-app-info"
                      : "border-border bg-app-surface-soft text-app-muted hover:text-app-ink",
                  )}
                  data-testid={`ops-canvas-handoff-inspector-send-back-limit-${limit}`}
                  data-voice-readonly=""
                  disabled={readOnly}
                  key={limit}
                  onClick={() => onUpdateDraft({ sendBackLimit: limit })}
                  type="button"
                >
                  {limit}
                </button>
              ))}
            </div>
            {hasActiveReviewRun ? (
              <p
                className="mt-1.5 text-2xs leading-4 text-app-muted"
                data-testid="ops-canvas-handoff-inspector-limit-locked-note"
              >
                {t(p3.sendBackLimitLockedNote)}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      <HandoffInspectorMaxHopsField
        maxHops={maxHops}
        onSelect={(next) => onUpdateDraft({ maxHops: next })}
        readOnly={readOnly}
        showSelector={showMaxHopsSelector}
      />

      {!readOnly ? (
        <Button
          className="w-full"
          data-testid="ops-canvas-handoff-inspector-save"
          data-voice-risk="confirm"
          disabled={!isDirty || saving}
          loading={saving}
          onClick={onSave}
          size="compact"
          tone="primary"
        >
          {saving ? t(m.handoffSavingChanges) : t(m.handoffSaveChanges)}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Right-side drawer for inspecting and editing a live handoff wire:
 * pause/resume toggle, latest receipt & circuit-breaker recovery guidance,
 * pending runs, inline editor, and Cut-to-Cancel danger zone.
 */
export function OpsCanvasHandoffInspector({
  nodes,
  onClearServerError,
  onClose,
  onOpenApproval,
  onRequestCutWire,
  onSaveChanges,
  onToggleEnabled,
  readOnly,
  saving,
  serverError,
  simple,
  sourceTitle,
  targetNodeId,
  targetTitle,
  toggling,
  wire,
  wires,
}: OpsCanvasHandoffInspectorProps) {
  const t = useT();
  const promptFieldId = useId();
  const approvalToggleId = useId();
  const youReviewToggleId = useId();

  const savedYouReview = Boolean(wire.youReview);
  const savedSendBackLimit = clampSendBackLimit(wire.sendBackLimit);

  const [draft, setDraft] = useState<{
    readonly trigger: OpsCanvasHandoffTrigger;
    readonly prompt: string;
    readonly requireOwnerApproval: boolean;
    readonly youReview: boolean;
    readonly sendBackLimit: number;
    readonly maxHops: number;
  } | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const savedPrompt =
    typeof wire.handoffPromptTemplate === "string"
      ? wire.handoffPromptTemplate
      : "";
  const trigger = draft ? draft.trigger : wire.trigger;
  const prompt = draft ? draft.prompt : savedPrompt;
  const requireOwnerApproval = draft
    ? draft.requireOwnerApproval
    : wire.requireOwnerApproval;
  const youReview = draft ? draft.youReview : savedYouReview;
  const sendBackLimit = draft ? draft.sendBackLimit : savedSendBackLimit;
  const maxHops = draft ? draft.maxHops : wire.maxHops;

  const updateDraft = (
    patch: Partial<{
      readonly trigger: OpsCanvasHandoffTrigger;
      readonly prompt: string;
      readonly requireOwnerApproval: boolean;
      readonly youReview: boolean;
      readonly sendBackLimit: number;
      readonly maxHops: number;
    }>,
  ) => {
    setDraft((prev) => ({
      maxHops: prev ? prev.maxHops : wire.maxHops,
      prompt: prev ? prev.prompt : savedPrompt,
      requireOwnerApproval: prev
        ? prev.requireOwnerApproval
        : wire.requireOwnerApproval,
      sendBackLimit: prev ? prev.sendBackLimit : savedSendBackLimit,
      trigger: prev ? prev.trigger : wire.trigger,
      youReview: prev ? prev.youReview : savedYouReview,
      ...patch,
    }));
  };

  const visualState = deriveHandoffWireVisualState(wire);
  const codePoints = countCodePoints(prompt);
  const overLimit = codePoints > OPS_CANVAS_HANDOFF_PROMPT_MAX;
  const isDirty =
    draft !== null &&
    (trigger !== wire.trigger ||
      prompt.trim() !== savedPrompt.trim() ||
      requireOwnerApproval !== wire.requireOwnerApproval ||
      youReview !== savedYouReview ||
      sendBackLimit !== savedSendBackLimit ||
      maxHops !== wire.maxHops);

  const hasActiveReviewRun = safeWirePendingRuns(wire).some(
    (run) => isAwaitingReviewRun(run) || isEscalatedHandoffRun(run),
  );

  const isBlockedMaxHops = wire.lastRunReceipt?.status === "blocked_max_hops";
  const showMaxHopsSelector = !simple || isBlockedMaxHops;
  const displayedError =
    localError ??
    (serverError ? formatOpsCanvasError(serverError, t, simple) : null);

  const handleToggle = () => {
    if (readOnly || toggling) return;
    setLocalError(null);
    onClearServerError();
    const nextEnabled = !wire.enabled;
    if (nextEnabled) {
      const cycle = detectLocalHandoffCycle(
        wires,
        nodes,
        wire.source,
        wire.target,
        wire.wireId,
      );
      if (cycle) {
        setLocalError(
          formatOpsCanvasError(
            {
              code: "OPS_CANVAS_WIRE_CYCLE_DETECTED",
              detailReason: cycle.path.join(" -> "),
            },
            t,
            simple,
          ),
        );
        return;
      }
    }
    onToggleEnabled(wire, nextEnabled);
  };

  const handleSave = () => {
    if (readOnly || saving || !isDirty) return;
    const validation = validateHandoffPrompt(prompt);
    if (!validation.ok) {
      setLocalError(
        validation.error === "too_long"
          ? t(m.handoffPromptTooLongError, {
              max: OPS_CANVAS_HANDOFF_PROMPT_MAX,
            })
          : t(m.handoffPromptEmptyError),
      );
      return;
    }
    setLocalError(null);
    onClearServerError();
    onSaveChanges(
      wire.wireId,
      {
        handoffPromptTemplate: validation.trimmed,
        maxHops: clampMaxHops(maxHops),
        requireOwnerApproval,
        sendBackLimit: clampSendBackLimit(sendBackLimit),
        trigger,
        youReview,
      },
      () => setDraft(null),
    );
  };

  return (
    <aside
      aria-label={t(m.handoffInspectorTitle)}
      className="pointer-events-auto absolute right-4 top-16 z-40 flex w-80 max-w-[calc(100%-2rem)] flex-col overflow-y-auto rounded-2xl border border-app-border-strong bg-app-surface/95 p-4 text-app-ink shadow-xl backdrop-blur-md"
      data-testid="ops-canvas-handoff-inspector"
      data-voice-closable="true"
      style={{ maxHeight: "calc(100% - 8.5rem)" }}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-sm font-semibold text-app-ink">
              {t(m.handoffInspectorTitle)}
            </h2>
            <StatusPill tone={wireStatusPillTone(visualState)}>
              {t(wireStatusLabelMessage(visualState))}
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
          {wire.workflowTemplateId ? (
            <p
              className="mt-1 truncate text-2xs text-app-muted"
              data-testid="ops-canvas-handoff-inspector-template-provenance"
            >
              {t(p3.templateProvenanceBadge, {
                templateId: wire.workflowTemplateId,
              })}
            </p>
          ) : null}
        </div>
        <button
          aria-label={t(m.handoffInspectorCloseAria)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="ops-canvas-handoff-inspector-close"
          data-voice-close=""
          onClick={onClose}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </button>
      </div>

      {!readOnly ? (
        <div className="mt-3 flex items-center justify-between gap-2 rounded-xl border border-border bg-app-surface-soft px-3 py-2">
          <span className="text-xs font-medium text-app-ink">
            {t(wire.enabled ? m.handoffStatusEnabled : m.handoffStatusPaused)}
          </span>
          <Button
            data-testid="ops-canvas-handoff-toggle-enabled"
            data-voice-risk={wire.enabled ? "never" : "confirm"}
            loading={toggling}
            onClick={handleToggle}
            size="compact"
            tone="secondary"
          >
            <Icon icon={wire.enabled ? PauseIcon : PlayIcon} size={12} />
            <span>
              {t(wire.enabled ? m.handoffDisableLabel : m.handoffEnableLabel)}
            </span>
          </Button>
        </div>
      ) : null}

      {displayedError ? (
        <div
          className="mt-3 flex items-start gap-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
          data-testid="ops-canvas-handoff-inspector-error"
          role="alert"
        >
          <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
          <span className="min-w-0 flex-1 break-words">{displayedError}</span>
        </div>
      ) : null}

      <HandoffInspectorReceiptAndPending
        isBlockedMaxHops={isBlockedMaxHops}
        onOpenApproval={onOpenApproval}
        simple={simple}
        targetNodeId={targetNodeId}
        wire={wire}
      />

      <HandoffInspectorEditForm
        approvalToggleId={approvalToggleId}
        codePoints={codePoints}
        hasActiveReviewRun={hasActiveReviewRun}
        isDirty={isDirty}
        maxHops={maxHops}
        onSave={handleSave}
        onUpdateDraft={updateDraft}
        overLimit={overLimit}
        prompt={prompt}
        promptFieldId={promptFieldId}
        readOnly={readOnly}
        requireOwnerApproval={requireOwnerApproval}
        saving={saving}
        sendBackLimit={sendBackLimit}
        showMaxHopsSelector={showMaxHopsSelector}
        simple={simple}
        trigger={trigger}
        youReview={youReview}
        youReviewToggleId={youReviewToggleId}
      />

      {!readOnly ? (
        <div className="mt-4 border-t border-border pt-3">
          <p className="text-2xs font-semibold uppercase tracking-wide text-(--app-status-danger-text)">
            {t(m.handoffDangerZoneTitle)}
          </p>
          <Button
            className="mt-2 w-full"
            data-testid="ops-canvas-handoff-inspector-cut"
            data-voice-risk="never"
            onClick={() => onRequestCutWire(wire)}
            size="compact"
            tone="danger"
          >
            <Icon icon={Scissor01Icon} size={13} />
            <span>{t(m.handoffCutAndDelete)}</span>
          </Button>
        </div>
      ) : null}
    </aside>
  );
}
