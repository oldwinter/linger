import {
  ArrowRight01Icon,
  Cancel01Icon,
  Download04Icon,
  Route01Icon,
} from "@hugeicons/core-free-icons";
import { Link, useLocation } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import { useT } from "@/i18n/use-translation";

import {
  formatConflictReason,
  formatOpsCanvasError,
} from "./ops-canvas-conflict-bar";
import { opsCanvasEntryMessages as cm } from "./ops-canvas-entry.messages";
import {
  isCompletableNodeKind,
  isNodeNeedingAttention,
  statusToCalmTone,
  truncateCodePoints,
} from "./ops-canvas-model";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  OpsCanvasActionError,
  OpsCanvasConflict,
  OpsCanvasProjectedNode,
  OpsCanvasQueueRule,
} from "./ops-canvas-types";

export interface OpsCanvasMobileOutlineProps {
  readonly projectedNodes: readonly OpsCanvasProjectedNode[];
  readonly projectedById: ReadonlyMap<string, OpsCanvasProjectedNode>;
  readonly conflicts: readonly OpsCanvasConflict[];
  readonly activeQueueRules: readonly OpsCanvasQueueRule[];
  readonly simple: boolean;
  readonly readOnly: boolean;
  readonly tenantId: string;
  readonly isExporting: boolean;
  readonly queuingPairKey: string | null;
  readonly cancellingRuleId: string | null;
  readonly actionError: OpsCanvasActionError | null;
  readonly onDismissError: () => void;
  readonly onOpenApproval: (nodeId: string) => void;
  readonly onQueueAfter: (waitForNodeId: string, queuedNodeId: string) => void;
  readonly onCancelQueueRule: (ruleId: string) => void;
  readonly onExportCanvas: () => void;
}

/**
 * Touch-friendly `< 768px` outline grouping the Ops Canvas into Needs You,
 * Conflicts & Queued, and Active & Automations with zero horizontal overflow.
 */
export function OpsCanvasMobileOutline({
  actionError,
  activeQueueRules,
  cancellingRuleId,
  conflicts,
  isExporting,
  onCancelQueueRule,
  onDismissError,
  onExportCanvas,
  onOpenApproval,
  onQueueAfter,
  projectedById,
  projectedNodes,
  queuingPairKey,
  readOnly,
  simple,
  tenantId,
}: OpsCanvasMobileOutlineProps) {
  const t = useT();
  const location = useLocation();

  const needsYouItems = projectedNodes.filter((item) =>
    isNodeNeedingAttention(item.node),
  );
  const activeItems = projectedNodes.filter(
    (item) => !isNodeNeedingAttention(item.node),
  );

  return (
    <div
      className="flex min-h-0 w-full flex-1 flex-col gap-4 overflow-y-auto overflow-x-hidden bg-app-canvas px-4 py-4 md:hidden"
      data-testid="ops-canvas-mobile-outline"
    >
      <header className="flex flex-col gap-3 border-b border-border pb-3">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h1 className="truncate text-lg font-semibold text-app-ink">
              {t(simple ? m.everydayTitle : m.engineeringTitle)}
            </h1>
            <p className="text-xs text-app-muted">
              {t(m.mobileWideScreenHint)}
            </p>
          </div>
          {!readOnly ? (
            <button
              aria-label={t(m.exportCanvas)}
              className="inline-flex size-9 shrink-0 items-center justify-center rounded-xl border border-border bg-app-surface text-app-ink hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-voice-readonly=""
              disabled={isExporting}
              onClick={onExportCanvas}
              type="button"
            >
              <Icon icon={Download04Icon} size={15} />
            </button>
          ) : null}
        </div>

        <nav
          aria-label={t(m.switchViewAria)}
          className="inline-flex w-fit items-center gap-1 rounded-full border border-border bg-app-surface p-1"
        >
          <Link
            className="rounded-full px-3 py-1 text-xs font-medium text-app-ink hover:bg-app-hover"
            to={location.pathname}
          >
            {t(m.view2d)}
          </Link>
          <span
            aria-current="page"
            className="rounded-full bg-primary px-3 py-1 text-xs font-medium text-primary-foreground"
          >
            {t(cm.canvasViewTab)}
          </span>
          <Link
            className="rounded-full px-3 py-1 text-xs font-medium text-app-ink hover:bg-app-hover"
            to="#tower"
          >
            {t(m.view3d)}
          </Link>
        </nav>
      </header>

      {actionError ? (
        <div
          className="flex items-center justify-between gap-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
          role="alert"
        >
          <span className="min-w-0 flex-1 break-words">
            {formatOpsCanvasError(actionError, t, simple)}
          </span>
          <button
            aria-label={t(m.dismissNotice)}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-app-hover"
            data-voice-close=""
            onClick={onDismissError}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={12} />
          </button>
        </div>
      ) : null}

      <section className="space-y-2">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-app-muted">
          {t(m.mobileSectionNeedsYou)} ({needsYouItems.length})
        </h2>
        {needsYouItems.length === 0 ? (
          <p className="rounded-xl border border-border bg-app-surface px-3 py-2.5 text-xs text-app-muted">
            {t(m.redLightClear)}
          </p>
        ) : (
          <ul className="space-y-2">
            {needsYouItems.map((item) => (
              <li
                className="flex items-center justify-between gap-3 rounded-xl border border-(--app-status-warning-border) bg-app-surface p-3"
                key={item.node.id}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <CalmStatusDot size="xs" tone="attention" />
                    <span className="truncate text-sm font-medium text-app-ink">
                      {item.title}
                    </span>
                  </div>
                  <p className="mt-1 line-clamp-2 text-xs text-app-muted">
                    {item.summary}
                  </p>
                </div>
                <Button
                  data-voice-risk="confirm"
                  onClick={() => onOpenApproval(item.node.id)}
                  size="compact"
                  tone="primary"
                >
                  {t(m.handleNow)}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-app-muted">
          {t(m.mobileSectionConflictsQueued)} (
          {conflicts.length + activeQueueRules.length})
        </h2>
        {conflicts.length === 0 && activeQueueRules.length === 0 ? (
          <p className="rounded-xl border border-border bg-app-surface px-3 py-2.5 text-xs text-app-muted">
            {t(m.mobileEmptySection)}
          </p>
        ) : (
          <div className="space-y-2">
            {conflicts.map((conflict) => {
              const entryA = projectedById.get(conflict.nodeA);
              const entryB = projectedById.get(conflict.nodeB);
              const titleA =
                entryA?.title ?? truncateCodePoints(conflict.nodeA, 22);
              const titleB =
                entryB?.title ?? truncateCodePoints(conflict.nodeB, 22);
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
                <div
                  className="space-y-2 rounded-xl border border-(--app-status-danger-border) bg-app-surface p-3 text-xs"
                  key={conflict.conflictId}
                >
                  <div className="flex items-center gap-2 font-medium text-app-ink">
                    <CalmStatusDot size="xs" tone="error" />
                    <span className="min-w-0 truncate">
                      {titleA} · {titleB}
                    </span>
                  </div>
                  <p className="text-app-muted">
                    {formatConflictReason(conflict.reasonKind, simple, t)}
                  </p>
                  {canQueueBAfterA || canQueueAAfterB ? (
                    <Button
                      data-testid={`ops-canvas-mobile-conflict-queue-${conflict.conflictId}`}
                      data-voice-risk="confirm"
                      loading={queuingPairKey === pairKey}
                      onClick={() => onQueueAfter(waitId, queuedId)}
                      size="compact"
                      tone="secondary"
                    >
                      <Icon icon={Route01Icon} size={13} />
                      <span>
                        {t(m.conflictQueueAction, {
                          queued: truncateCodePoints(queuedLabel, 12),
                          waitFor: truncateCodePoints(waitLabel, 12),
                        })}
                      </span>
                    </Button>
                  ) : null}
                </div>
              );
            })}

            {activeQueueRules.map((rule) => {
              const waitTitle =
                projectedById.get(rule.waitForNodeId)?.title ??
                truncateCodePoints(rule.waitForNodeId, 20);
              const queuedTitle =
                projectedById.get(rule.queuedNodeId)?.title ??
                truncateCodePoints(rule.queuedNodeId, 20);
              return (
                <div
                  className="flex items-center justify-between gap-2 rounded-xl border border-border bg-app-surface p-3 text-xs"
                  key={rule.ruleId}
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-app-ink">
                      {queuedTitle}
                    </p>
                    <p className="truncate text-app-muted">
                      {t(m.queuedBehind, { target: waitTitle })}
                    </p>
                  </div>
                  {!readOnly ? (
                    <Button
                      data-voice-risk="confirm"
                      loading={cancellingRuleId === rule.ruleId}
                      onClick={() => onCancelQueueRule(rule.ruleId)}
                      size="compact"
                      tone="secondary"
                    >
                      {t(m.cancelQueue)}
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="space-y-2 pb-4">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-app-muted">
          {t(m.mobileSectionActive)} ({activeItems.length})
        </h2>
        {activeItems.length === 0 ? (
          <p className="rounded-xl border border-border bg-app-surface px-3 py-2.5 text-xs text-app-muted">
            {t(m.mobileEmptySection)}
          </p>
        ) : (
          <ul className="space-y-2">
            {activeItems.map((item) => {
              const roomHref = item.node.roomId
                ? `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(item.node.roomId)}/chat`
                : null;
              return (
                <li
                  className="flex items-center justify-between gap-2 rounded-xl border border-border bg-app-surface p-3"
                  key={item.node.id}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <CalmStatusDot
                        size="xs"
                        tone={statusToCalmTone(item.node.status)}
                      />
                      <span className="truncate text-sm font-medium text-app-ink">
                        {item.title}
                      </span>
                    </div>
                    <p className="mt-1 line-clamp-2 text-xs text-app-muted">
                      {item.summary}
                    </p>
                  </div>
                  {roomHref ? (
                    <Link
                      className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-app-ink hover:bg-app-hover"
                      to={roomHref}
                    >
                      <span>{t(m.openRoom)}</span>
                      <Icon icon={ArrowRight01Icon} size={12} />
                    </Link>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
