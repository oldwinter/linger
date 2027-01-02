import {
  Alert02Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  OPS_CANVAS_HANDOFF_DEFAULT_MAX_HOPS,
  OPS_CANVAS_HANDOFF_PROMPT_MAX,
  clampMaxHops,
  countCodePoints,
  detectLocalHandoffCycle,
  formatOpsCanvasError,
  generateHandoffOperationId,
  validateHandoffPrompt,
} from "./ops-canvas-handoff-model";
import { truncateCodePoints } from "./ops-canvas-model";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  CreateOpsCanvasHandoffWireRequest,
  OpsCanvasActionError,
  OpsCanvasHandoffDraft,
  OpsCanvasHandoffTrigger,
  OpsCanvasHandoffWire,
  OpsCanvasNode,
} from "./ops-canvas-types";
import { opsCanvasPhase3Messages as p3 } from "./workflow-phase3-lingerx/ops-canvas-phase3.messages";
import {
  OPS_CANVAS_SEND_BACK_LIMIT_DEFAULT,
  clampSendBackLimit,
} from "./workflow-phase3-lingerx/ops-canvas-workflow-model";

const MAX_HOPS_OPTIONS = [1, 2, 3, 4, 5] as const;
const SEND_BACK_LIMIT_OPTIONS = [1, 2, 3, 4, 5] as const;

export interface OpsCanvasHandoffConfigPopoverProps {
  readonly draft: OpsCanvasHandoffDraft;
  readonly sourceTitle: string;
  readonly targetTitle: string;
  readonly wires: readonly OpsCanvasHandoffWire[];
  readonly nodes: readonly OpsCanvasNode[];
  readonly simple: boolean;
  readonly readOnly: boolean;
  readonly submitting: boolean;
  readonly serverError: OpsCanvasActionError | null;
  readonly onClearServerError: () => void;
  readonly onSubmit: (body: CreateOpsCanvasHandoffWireRequest) => void;
  readonly onSwitchToQueueAfter: (
    waitForNodeId: string,
    queuedNodeId: string,
  ) => void;
  readonly onCancel: () => void;
}

function HandoffTriggerField({
  onSelect,
  trigger,
}: {
  readonly trigger: OpsCanvasHandoffTrigger;
  readonly onSelect: (option: OpsCanvasHandoffTrigger) => void;
}) {
  const t = useT();
  return (
    <div>
      <span className="block text-xs font-medium text-app-ink">
        {t(m.handoffTriggerLabel)}
      </span>
      <div className="mt-1.5 grid grid-cols-2 gap-1 rounded-xl border border-border bg-app-surface-soft p-1">
        {(["on_complete", "on_approval"] as const).map((option) => {
          const active = trigger === option;
          return (
            <button
              aria-pressed={active}
              className={cn(
                "rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                active
                  ? "bg-app-surface text-app-ink shadow-xs"
                  : "text-app-muted hover:text-app-ink",
              )}
              data-testid={`ops-canvas-handoff-trigger-${option}`}
              data-voice-readonly={option === "on_complete" ? "" : undefined}
              data-voice-risk={option === "on_approval" ? "confirm" : undefined}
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
          );
        })}
      </div>
    </div>
  );
}

function HandoffMaxHopsField({
  maxHops,
  onSelect,
  simple,
}: {
  readonly maxHops: number;
  readonly simple: boolean;
  readonly onSelect: (hop: number) => void;
}) {
  const t = useT();
  if (simple) {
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
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-app-ink">
          {t(m.handoffMaxHopsLabel)}
        </span>
        <span className="text-2xs text-app-muted">
          {t(m.handoffMaxHopsHint)}
        </span>
      </div>
      <div className="mt-1.5 grid grid-cols-5 gap-1">
        {MAX_HOPS_OPTIONS.map((hop) => (
          <button
            aria-pressed={maxHops === hop}
            className={cn(
              "rounded-lg border py-1 text-xs font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              maxHops === hop
                ? "border-app-info bg-app-surface text-app-info"
                : "border-border bg-app-surface-soft text-app-muted hover:text-app-ink",
            )}
            data-testid={`ops-canvas-handoff-max-hops-${hop}`}
            data-voice-readonly=""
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

function HandoffYouReviewField({
  onSelectLimit,
  onToggleYouReview,
  sendBackLimit,
  simple,
  youReview,
  youReviewToggleId,
}: {
  readonly youReview: boolean;
  readonly sendBackLimit: number;
  readonly simple: boolean;
  readonly youReviewToggleId: string;
  readonly onToggleYouReview: (next: boolean) => void;
  readonly onSelectLimit: (limit: number) => void;
}) {
  const t = useT();
  return (
    <div className="rounded-xl border border-border bg-app-surface-soft px-3 py-2.5">
      <label
        className="flex cursor-pointer items-center justify-between gap-2 text-xs font-medium text-app-ink"
        htmlFor={youReviewToggleId}
      >
        <span>
          {t(
            simple ? p3.youReviewToggleEveryday : p3.youReviewToggleEngineering,
          )}
        </span>
        <input
          checked={youReview}
          className="size-4 accent-primary"
          data-testid="ops-canvas-handoff-you-review"
          data-voice-readonly=""
          id={youReviewToggleId}
          onChange={(event) => onToggleYouReview(event.target.checked)}
          type="checkbox"
        />
      </label>
      <p className="mt-1 text-2xs leading-4 text-app-muted">
        {t(p3.youReviewHint)}
      </p>

      {youReview ? (
        <div className="mt-2.5 border-t border-border pt-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-app-ink">
              {t(p3.sendBackLimitLabel)}
            </span>
            <span className="text-2xs tabular-nums text-app-muted">1–5</span>
          </div>
          <div
            aria-label={t(p3.sendBackLimitLabel)}
            className="mt-1.5 grid grid-cols-5 gap-1"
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
                data-testid={`ops-canvas-handoff-send-back-limit-${limit}`}
                data-voice-readonly=""
                key={limit}
                onClick={() => onSelectLimit(limit)}
                type="button"
              >
                {limit}
              </button>
            ))}
          </div>
          <p className="mt-1 text-2xs leading-4 text-app-muted">
            {t(p3.sendBackLimitHint)}
          </p>
        </div>
      ) : null}
    </div>
  );
}

function HandoffConfigHeaderAndMode({
  canAlsoQueueAfter,
  displaySource,
  displayTarget,
  fromNodeId,
  onCancel,
  onSwitchToQueueAfter,
  titleId,
  toNodeId,
}: {
  readonly canAlsoQueueAfter: boolean;
  readonly displaySource: string;
  readonly displayTarget: string;
  readonly fromNodeId: string;
  readonly onCancel: () => void;
  readonly onSwitchToQueueAfter: (
    waitForNodeId: string,
    queuedNodeId: string,
  ) => void;
  readonly titleId: string;
  readonly toNodeId: string;
}) {
  const t = useT();
  return (
    <>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-app-ink" id={titleId}>
            {t(m.handoffConfigTitle)}
          </h2>
          <p className="mt-0.5 flex items-center gap-1.5 text-xs text-app-muted">
            <span className="truncate font-medium text-app-ink">
              {displaySource}
            </span>
            <Icon className="shrink-0" icon={ArrowRight01Icon} size={12} />
            <span className="truncate font-medium text-app-ink">
              {displayTarget}
            </span>
          </p>
        </div>
        <button
          aria-label={t(m.handoffCancel)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-voice-close=""
          onClick={onCancel}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </button>
      </div>

      {canAlsoQueueAfter ? (
        <div
          aria-label={t(m.handoffConfigModeGroupAria)}
          className="mt-3 grid grid-cols-2 gap-1 rounded-xl border border-border bg-app-surface-soft p-1"
          role="group"
        >
          <button
            aria-pressed="true"
            className="rounded-lg bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground"
            data-testid="ops-canvas-handoff-mode-persistent"
            data-voice-readonly=""
            type="button"
          >
            {t(m.handoffConfigModePersistent)}
          </button>
          <button
            aria-pressed="false"
            className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="ops-canvas-handoff-mode-queue"
            data-voice-readonly=""
            onClick={() => onSwitchToQueueAfter(fromNodeId, toNodeId)}
            type="button"
          >
            {t(m.handoffConfigModeOneTimeQueue)}
          </button>
        </div>
      ) : null}
    </>
  );
}

/**
 * Floating creation dialog for persistent Track B2 live handoff wires.
 * Preserves draft text across validation/409 cycle rejections and rotates the
 * idempotency operationId whenever any form field changes.
 */
export function OpsCanvasHandoffConfigPopover({
  draft,
  nodes,
  onCancel,
  onClearServerError,
  onSubmit,
  onSwitchToQueueAfter,
  readOnly,
  serverError,
  simple,
  sourceTitle,
  submitting,
  targetTitle,
  wires,
}: OpsCanvasHandoffConfigPopoverProps) {
  const t = useT();
  const titleId = useId();
  const promptFieldId = useId();
  const approvalToggleId = useId();
  const youReviewToggleId = useId();

  const [trigger, setTrigger] =
    useState<OpsCanvasHandoffTrigger>("on_complete");
  const [prompt, setPrompt] = useState("");
  const [requireOwnerApproval, setRequireOwnerApproval] = useState(true);
  const [youReview, setYouReview] = useState(false);
  const [sendBackLimit, setSendBackLimit] = useState(
    OPS_CANVAS_SEND_BACK_LIMIT_DEFAULT,
  );
  const [maxHops, setMaxHops] = useState(OPS_CANVAS_HANDOFF_DEFAULT_MAX_HOPS);
  const [localError, setLocalError] = useState<string | null>(null);

  const operationIdRef = useRef<string | null>(null);

  const rotateOperationId = () => {
    operationIdRef.current = generateHandoffOperationId();
    setLocalError(null);
    if (serverError) {
      onClearServerError();
    }
  };

  const codePoints = countCodePoints(prompt);
  const overLimit = codePoints > OPS_CANVAS_HANDOFF_PROMPT_MAX;
  const displaySource = truncateCodePoints(sourceTitle, 24);
  const displayTarget = truncateCodePoints(targetTitle, 24);

  const displayedError =
    localError ??
    (serverError ? formatOpsCanvasError(serverError, t, simple) : null);

  const handleCreate = () => {
    if (readOnly || submitting) return;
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

    const cycle = detectLocalHandoffCycle(
      wires,
      nodes,
      draft.source,
      draft.target,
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

    setLocalError(null);
    const opId = operationIdRef.current ?? generateHandoffOperationId();
    operationIdRef.current = opId;
    onSubmit({
      enabled: true,
      handoffPromptTemplate: validation.trimmed,
      maxHops: clampMaxHops(maxHops),
      operationId: opId,
      requireOwnerApproval,
      sendBackLimit: clampSendBackLimit(sendBackLimit),
      source: draft.source,
      target: draft.target,
      trigger,
      youReview,
    });
  };

  return (
    <dialog
      aria-labelledby={titleId}
      aria-modal="false"
      className="pointer-events-auto absolute left-1/2 top-20 z-40 m-0 w-[26rem] max-w-[calc(100%-2rem)] -translate-x-1/2 rounded-2xl border border-app-border-strong bg-app-surface/95 p-4 text-app-ink shadow-xl backdrop-blur-md"
      data-testid="ops-canvas-handoff-config-popover"
      data-voice-closable="true"
      open
    >
      <HandoffConfigHeaderAndMode
        canAlsoQueueAfter={draft.canAlsoQueueAfter}
        displaySource={displaySource}
        displayTarget={displayTarget}
        fromNodeId={draft.fromNodeId}
        onCancel={onCancel}
        onSwitchToQueueAfter={onSwitchToQueueAfter}
        titleId={titleId}
        toNodeId={draft.toNodeId}
      />

      <div className="mt-3 space-y-3">
        <HandoffTriggerField
          onSelect={(option) => {
            if (trigger !== option) {
              setTrigger(option);
              rotateOperationId();
            }
          }}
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
              data-testid="ops-canvas-handoff-prompt-counter"
            >
              {t(m.handoffPromptCounter, {
                count: codePoints,
                max: OPS_CANVAS_HANDOFF_PROMPT_MAX,
              })}
            </span>
          </div>
          <textarea
            className="mt-1.5 min-h-24 w-full resize-y rounded-xl border border-border bg-app-surface px-3 py-2 text-xs leading-5 text-app-ink placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="ops-canvas-handoff-prompt-input"
            id={promptFieldId}
            onChange={(event) => {
              setPrompt(event.target.value);
              rotateOperationId();
            }}
            placeholder={t(m.handoffPromptPlaceholder)}
            rows={3}
            value={prompt}
          />
        </div>

        <div className="rounded-xl border border-border bg-app-surface-soft px-3 py-2.5">
          <label
            className="flex cursor-pointer items-center justify-between gap-2 text-xs font-medium text-app-ink"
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
              data-testid="ops-canvas-handoff-require-approval"
              data-voice-readonly=""
              id={approvalToggleId}
              onChange={(event) => {
                setRequireOwnerApproval(event.target.checked);
                rotateOperationId();
              }}
              type="checkbox"
            />
          </label>
          <p className="mt-1 text-2xs leading-4 text-app-muted">
            {t(m.handoffRequireApprovalHint)}
          </p>
        </div>

        <HandoffYouReviewField
          onSelectLimit={(limit) => {
            if (sendBackLimit !== limit) {
              setSendBackLimit(limit);
              rotateOperationId();
            }
          }}
          onToggleYouReview={(next) => {
            setYouReview(next);
            rotateOperationId();
          }}
          sendBackLimit={sendBackLimit}
          simple={simple}
          youReview={youReview}
          youReviewToggleId={youReviewToggleId}
        />

        <HandoffMaxHopsField
          maxHops={maxHops}
          onSelect={(hop) => {
            if (maxHops !== hop) {
              setMaxHops(hop);
              rotateOperationId();
            }
          }}
          simple={simple}
        />

        {displayedError ? (
          <div
            className="flex items-start gap-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
            data-testid="ops-canvas-handoff-config-error"
            role="alert"
          >
            <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
            <span className="min-w-0 flex-1 break-words">{displayedError}</span>
          </div>
        ) : null}
      </div>

      <div className="mt-4 flex items-center justify-end gap-2">
        <Button
          data-testid="ops-canvas-handoff-config-cancel"
          data-voice-close=""
          onClick={onCancel}
          size="compact"
          tone="secondary"
        >
          {t(m.handoffCancel)}
        </Button>
        <Button
          data-testid="ops-canvas-handoff-config-submit"
          data-voice-risk="confirm"
          disabled={readOnly || submitting}
          loading={submitting}
          onClick={handleCreate}
          size="compact"
          tone="primary"
        >
          {submitting ? t(m.handoffCreateSubmitting) : t(m.handoffCreateSubmit)}
        </Button>
      </div>
    </dialog>
  );
}
