import {
  Alert02Icon,
  Cancel01Icon,
  Route01Icon,
} from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import { useT } from "@/i18n/use-translation";

type Translator = ReturnType<typeof useT>;

import { isCompletableNodeKind, truncateCodePoints } from "./ops-canvas-model";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  OpsCanvasActionError,
  OpsCanvasConflict,
  OpsCanvasConflictReasonKind,
  OpsCanvasPendingWire,
  OpsCanvasProjectedNode,
} from "./ops-canvas-types";

/** Maps all 14 Track B1 error codes strictly by `error.code`. */
export function formatOpsCanvasError(
  error: OpsCanvasActionError,
  t: Translator,
  simple = true,
): string {
  switch (error.code) {
    case "OPS_CANVAS_NON_COMPLETABLE_SOURCE":
      return t(
        simple
          ? m.noticeNonCompletableSourceEveryday
          : m.noticeNonCompletableSourceEngineering,
      );
    case "OPS_CANVAS_SELF_DEPENDENCY":
      return t(m.errSelfDependency);
    case "OPS_CANVAS_DEPENDENCY_CYCLE":
      return error.detailReason
        ? t(m.errDependencyCycleWithDetail, { detail: error.detailReason })
        : t(m.errDependencyCycle);
    case "IDEMPOTENCY_KEY_REUSED":
      return t(m.errIdempotencyKeyReused);
    case "OPS_CANVAS_DUPLICATE_QUEUE_RULE":
      return t(m.errDuplicateQueueRule);
    case "OPS_CANVAS_RULE_ALREADY_DISPATCHED":
      return t(m.errRuleAlreadyDispatched);
    case "OPS_CANVAS_QUEUE_LIMIT_EXCEEDED":
      return t(m.errQueueLimitExceeded);
    case "OPS_CANVAS_NODE_NOT_FOUND":
      return t(m.errNodeNotFound);
    case "OPS_CANVAS_RULE_NOT_FOUND":
      return t(m.errRuleNotFound);
    case "OPS_CANVAS_PAYLOAD_TOO_LARGE":
      return t(m.errPayloadTooLarge);
    case "OPS_CANVAS_LAYOUT_LIMIT_EXCEEDED":
      return t(m.errLayoutLimitExceeded);
    case "INVALID_REQUEST":
      return t(m.errInvalidRequest);
    case "UNAUTHENTICATED":
      return t(m.errUnauthenticated);
    case "NOT_FOUND":
      return t(m.errNotFound);
    case "OPS_CANVAS_UNAVAILABLE":
      return t(m.errUnavailable);
    default:
      return t(m.errGeneric);
  }
}

export function formatConflictReason(
  reasonKind: OpsCanvasConflictReasonKind,
  simple: boolean,
  t: Translator,
): string {
  if (simple) {
    switch (reasonKind) {
      case "workspace_overlap":
        return t(m.conflictReasonWorkspaceEveryday);
      case "worktree_overlap":
        return t(m.conflictReasonWorktreeEveryday);
      case "branch_overlap":
        return t(m.conflictReasonBranchEveryday);
      case "resource_lock":
        return t(m.conflictReasonResourceEveryday);
    }
  }
  switch (reasonKind) {
    case "workspace_overlap":
      return t(m.conflictReasonWorkspaceEngineering);
    case "worktree_overlap":
      return t(m.conflictReasonWorktreeEngineering);
    case "branch_overlap":
      return t(m.conflictReasonBranchEngineering);
    case "resource_lock":
      return t(m.conflictReasonResourceEngineering);
  }
}

export interface OpsCanvasConflictBarProps {
  readonly conflicts: readonly OpsCanvasConflict[];
  readonly projectedById: ReadonlyMap<string, OpsCanvasProjectedNode>;
  readonly simple: boolean;
  readonly readOnly: boolean;
  readonly approvalDrawerOpen: boolean;
  readonly queuingPairKey: string | null;
  readonly onQueueAfter: (waitForNodeId: string, queuedNodeId: string) => void;
  readonly onFocusNode: (nodeId: string) => void;
  readonly actionError: OpsCanvasActionError | null;
  readonly onDismissError: () => void;
  readonly pendingWire: OpsCanvasPendingWire | null;
  readonly pendingWireSubmitting: boolean;
  readonly onConfirmPendingWire: () => void;
  readonly onCancelPendingWire: () => void;
}

/**
 * Honest conflict radar consuming strictly `snapshot.conflicts[]`, plus
 * localized Track B1 error banners and the drag-wire queue confirmation pill.
 */
export function OpsCanvasConflictBar({
  actionError,
  approvalDrawerOpen,
  conflicts,
  onCancelPendingWire,
  onConfirmPendingWire,
  onDismissError,
  onFocusNode,
  onQueueAfter,
  pendingWire,
  pendingWireSubmitting,
  projectedById,
  queuingPairKey,
  readOnly,
  simple,
}: OpsCanvasConflictBarProps) {
  const t = useT();

  const waitForTitle = pendingWire
    ? (projectedById.get(pendingWire.waitForNodeId)?.title ??
      truncateCodePoints(pendingWire.waitForNodeId, 28))
    : "";
  const queuedTitle = pendingWire
    ? (projectedById.get(pendingWire.queuedNodeId)?.title ??
      truncateCodePoints(pendingWire.queuedNodeId, 28))
    : "";

  if (conflicts.length === 0 && !actionError && !pendingWire) {
    return null;
  }

  return (
    <div
      className="pointer-events-none absolute inset-x-3 bottom-14 z-30 flex flex-col items-center gap-2"
      data-approval-clearance={approvalDrawerOpen ? "true" : "false"}
      data-testid="ops-canvas-conflict-bar"
      style={approvalDrawerOpen ? { paddingRight: "22rem" } : undefined}
    >
      {actionError ? (
        <div
          className="pointer-events-auto flex w-full max-w-xl items-center justify-between gap-2.5 rounded-xl border border-(--app-status-danger-border) bg-app-surface/95 px-3.5 py-2 text-xs font-medium text-(--app-status-danger-text) shadow-lg backdrop-blur-md"
          data-testid="ops-canvas-error-banner"
          role="alert"
        >
          <span className="flex min-w-0 items-center gap-2">
            <Icon className="shrink-0" icon={Alert02Icon} size={14} />
            <span className="truncate">
              {formatOpsCanvasError(actionError, t, simple)}
            </span>
          </span>
          <button
            aria-label={t(m.dismissNotice)}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-(--app-status-danger-text) hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-voice-close=""
            onClick={onDismissError}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={12} />
          </button>
        </div>
      ) : null}

      {pendingWire ? (
        <div
          aria-label={t(m.wireConfirmTitle)}
          className="pointer-events-auto flex w-full max-w-xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-app-border-strong bg-app-surface/95 px-4 py-3 text-xs text-app-ink shadow-xl backdrop-blur-md"
          data-testid="ops-canvas-wire-confirm"
          data-voice-closable="true"
          role="region"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Icon
              className="shrink-0 text-app-info"
              icon={Route01Icon}
              size={15}
            />
            <span className="font-medium text-app-ink">
              {t(m.wireConfirmBody, {
                queued: queuedTitle,
                waitFor: waitForTitle,
              })}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Button
              data-testid="ops-canvas-wire-confirm-submit"
              data-voice-risk="confirm"
              disabled={readOnly}
              loading={pendingWireSubmitting}
              onClick={onConfirmPendingWire}
              size="compact"
              tone="primary"
            >
              {pendingWireSubmitting
                ? t(m.wireConfirmSubmitting)
                : t(m.wireConfirmSubmit)}
            </Button>
            <Button
              data-testid="ops-canvas-wire-confirm-cancel"
              data-voice-close=""
              onClick={onCancelPendingWire}
              size="compact"
              tone="secondary"
            >
              {t(m.wireConfirmCancel)}
            </Button>
          </div>
        </div>
      ) : null}

      {conflicts.length > 0 ? (
        <section
          aria-label={t(m.conflictRadarTitle, { count: conflicts.length })}
          className="pointer-events-auto w-full max-w-2xl rounded-2xl border border-(--app-status-danger-border) bg-app-surface/95 p-3 shadow-lg backdrop-blur-md"
          data-testid="ops-canvas-conflict-radar"
        >
          <div className="flex items-center justify-between gap-2 pb-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-(--app-status-danger-text)">
              <CalmStatusDot size="sm" tone="error" />
              <span className="tabular-nums">
                {t(m.conflictRadarTitle, { count: conflicts.length })}
              </span>
            </div>
          </div>
          <ul className="flex max-h-36 flex-col gap-1.5 overflow-y-auto">
            {conflicts.map((conflict) => {
              const entryA = projectedById.get(conflict.nodeA);
              const entryB = projectedById.get(conflict.nodeB);
              const titleA =
                entryA?.title ?? truncateCodePoints(conflict.nodeA, 24);
              const titleB =
                entryB?.title ?? truncateCodePoints(conflict.nodeB, 24);
              const canQueueBAfterA =
                !readOnly &&
                Boolean(entryA && isCompletableNodeKind(entryA.node.kind));
              const canQueueAAfterB =
                !readOnly &&
                !canQueueBAfterA &&
                Boolean(entryB && isCompletableNodeKind(entryB.node.kind));
              const waitId = canQueueAAfterB ? conflict.nodeB : conflict.nodeA;
              const queuedId = canQueueAAfterB
                ? conflict.nodeA
                : conflict.nodeB;
              const waitLabel = canQueueAAfterB ? titleB : titleA;
              const queuedLabel = canQueueAAfterB ? titleA : titleB;
              const pairKey = `${waitId}->${queuedId}`;

              return (
                <li
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-app-surface-soft px-3 py-2 text-xs"
                  data-testid={`ops-canvas-conflict-${conflict.conflictId}`}
                  key={conflict.conflictId}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5 font-medium text-app-ink">
                      <button
                        className="truncate underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        data-voice-readonly=""
                        onClick={() => onFocusNode(conflict.nodeA)}
                        type="button"
                      >
                        {titleA}
                      </button>
                      <span className="text-app-muted">·</span>
                      <button
                        className="truncate underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        data-voice-readonly=""
                        onClick={() => onFocusNode(conflict.nodeB)}
                        type="button"
                      >
                        {titleB}
                      </button>
                    </div>
                    <p className="mt-0.5 truncate text-app-muted">
                      {formatConflictReason(conflict.reasonKind, simple, t)}
                      {!simple && conflict.resourceKey
                        ? ` · ${truncateCodePoints(conflict.resourceKey, 48)}`
                        : ""}
                    </p>
                  </div>
                  {canQueueBAfterA || canQueueAAfterB ? (
                    <Button
                      data-testid={`ops-canvas-conflict-queue-${conflict.conflictId}`}
                      data-voice-risk="confirm"
                      loading={queuingPairKey === pairKey}
                      onClick={() => onQueueAfter(waitId, queuedId)}
                      size="compact"
                      tone="secondary"
                    >
                      <Icon icon={Route01Icon} size={13} />
                      <span>
                        {t(m.conflictQueueAction, {
                          queued: truncateCodePoints(queuedLabel, 14),
                          waitFor: truncateCodePoints(waitLabel, 14),
                        })}
                      </span>
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
