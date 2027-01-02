import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Route01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import { useT } from "@/i18n/use-translation";

import {
  formatConflictReason,
  formatOpsCanvasError,
} from "./ops-canvas-handoff-model";
import { isCompletableNodeKind, truncateCodePoints } from "./ops-canvas-model";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  OpsCanvasActionError,
  OpsCanvasConflict,
  OpsCanvasPendingWire,
  OpsCanvasProjectedNode,
} from "./ops-canvas-types";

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

function ConflictRadarRow({
  conflict,
  onFocusNode,
  onQueueAfter,
  projectedById,
  queuingPairKey,
  readOnly,
  simple,
}: {
  readonly conflict: OpsCanvasConflict;
  readonly projectedById: ReadonlyMap<string, OpsCanvasProjectedNode>;
  readonly simple: boolean;
  readonly readOnly: boolean;
  readonly queuingPairKey: string | null;
  readonly onFocusNode: (nodeId: string) => void;
  readonly onQueueAfter: (waitForNodeId: string, queuedNodeId: string) => void;
}) {
  const t = useT();
  const entryA = projectedById.get(conflict.nodeA);
  const entryB = projectedById.get(conflict.nodeB);
  const titleA = entryA?.title ?? truncateCodePoints(conflict.nodeA, 24);
  const titleB = entryB?.title ?? truncateCodePoints(conflict.nodeB, 24);
  const canQueueBAfterA =
    !readOnly && Boolean(entryA && isCompletableNodeKind(entryA.node.kind));
  const canQueueAAfterB =
    !readOnly &&
    !canQueueBAfterA &&
    Boolean(entryB && isCompletableNodeKind(entryB.node.kind));
  const waitId = canQueueAAfterB ? conflict.nodeB : conflict.nodeA;
  const queuedId = canQueueAAfterB ? conflict.nodeA : conflict.nodeB;
  const waitLabel = canQueueAAfterB ? titleB : titleA;
  const queuedLabel = canQueueAAfterB ? titleA : titleB;
  const pairKey = `${waitId}->${queuedId}`;

  return (
    <li
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-app-surface-soft px-3 py-2 text-xs"
      data-testid={`ops-canvas-conflict-${conflict.conflictId}`}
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
}

function ConflictRadarSection({
  conflicts,
  expanded,
  onFocusNode,
  onQueueAfter,
  onToggleExpanded,
  projectedById,
  queuingPairKey,
  readOnly,
  simple,
}: {
  readonly conflicts: readonly OpsCanvasConflict[];
  readonly expanded: boolean;
  readonly projectedById: ReadonlyMap<string, OpsCanvasProjectedNode>;
  readonly simple: boolean;
  readonly readOnly: boolean;
  readonly queuingPairKey: string | null;
  readonly onFocusNode: (nodeId: string) => void;
  readonly onQueueAfter: (waitForNodeId: string, queuedNodeId: string) => void;
  readonly onToggleExpanded: (next: boolean) => void;
}) {
  const t = useT();
  const panelId = useId();
  const sectionRef = useRef<HTMLElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const title = t(m.conflictRadarTitle, { count: conflicts.length });

  useEffect(() => {
    if (!expanded) return;
    const node = sectionRef.current;
    if (!node) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onToggleExpanded(false);
      toggleRef.current?.focus();
    };
    node.addEventListener("keydown", onKeyDown);
    return () => node.removeEventListener("keydown", onKeyDown);
  }, [expanded, onToggleExpanded]);

  return (
    <section
      aria-label={title}
      className={
        expanded
          ? "pointer-events-auto w-full max-w-lg self-start rounded-2xl border border-(--app-status-danger-border) bg-app-surface/95 p-3 shadow-lg backdrop-blur-md"
          : "pointer-events-auto w-fit self-start rounded-full border border-(--app-status-danger-border) bg-app-surface/95 shadow-md backdrop-blur-md"
      }
      data-testid="ops-canvas-conflict-radar"
      ref={sectionRef}
    >
      <button
        aria-controls={panelId}
        aria-expanded={expanded}
        className={
          expanded
            ? "flex w-full items-center justify-between gap-2 rounded-lg text-left text-xs font-semibold text-(--app-status-danger-text) transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            : "inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-xs font-semibold text-(--app-status-danger-text) transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        }
        data-testid="ops-canvas-conflict-toggle"
        data-voice-readonly=""
        onClick={() => onToggleExpanded(!expanded)}
        ref={toggleRef}
        type="button"
      >
        <span className="flex items-center gap-2">
          <CalmStatusDot size="sm" tone="error" />
          <span className="tabular-nums">{title}</span>
        </span>
        <Icon icon={expanded ? ArrowDown01Icon : ArrowUp01Icon} size={13} />
      </button>
      {expanded ? (
        <ul
          className="mt-2 flex max-h-36 flex-col gap-1.5 overflow-y-auto"
          id={panelId}
        >
          {conflicts.map((conflict) => (
            <ConflictRadarRow
              conflict={conflict}
              key={conflict.conflictId}
              onFocusNode={onFocusNode}
              onQueueAfter={onQueueAfter}
              projectedById={projectedById}
              queuingPairKey={queuingPairKey}
              readOnly={readOnly}
              simple={simple}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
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
  const [expanded, setExpanded] = useState(false);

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
      className="pointer-events-none absolute inset-x-4 bottom-14 z-30 flex flex-col gap-2"
      data-approval-clearance={approvalDrawerOpen ? "true" : "false"}
      data-testid="ops-canvas-conflict-bar"
      style={approvalDrawerOpen ? { paddingRight: "22rem" } : undefined}
    >
      {actionError ? (
        <div
          className="pointer-events-auto mx-auto flex w-full max-w-xl items-center justify-between gap-2.5 rounded-xl border border-(--app-status-danger-border) bg-app-surface/95 px-3.5 py-2 text-xs font-medium text-(--app-status-danger-text) shadow-lg backdrop-blur-md"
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
          className="pointer-events-auto mx-auto flex w-full max-w-xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-app-border-strong bg-app-surface/95 px-4 py-3 text-xs text-app-ink shadow-xl backdrop-blur-md"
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
        <ConflictRadarSection
          conflicts={conflicts}
          expanded={expanded}
          onFocusNode={onFocusNode}
          onQueueAfter={onQueueAfter}
          onToggleExpanded={setExpanded}
          projectedById={projectedById}
          queuingPairKey={queuingPairKey}
          readOnly={readOnly}
          simple={simple}
        />
      ) : null}
    </div>
  );
}
