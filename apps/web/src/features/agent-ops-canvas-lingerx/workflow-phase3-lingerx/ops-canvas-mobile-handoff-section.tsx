import {
  ArrowRight01Icon,
  PauseIcon,
  PlayIcon,
  Scissor01Icon,
} from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";

import {
  deriveHandoffWireVisualState,
  formatHandoffReasonCode,
  resolveWireEndpointNodeId,
  safeWirePendingRuns,
  type HandoffWireVisualState,
} from "../ops-canvas-handoff-model";
import { truncateCodePoints } from "../ops-canvas-model";
import { opsCanvasMessages as m } from "../ops-canvas.messages";
import type {
  OpsCanvasHandoffRunReceipt,
  OpsCanvasHandoffWire,
  OpsCanvasNode,
  OpsCanvasNodeGeometry,
  OpsCanvasProjectedNode,
} from "../ops-canvas-types";
import { opsCanvasPhase3Messages as p3 } from "./ops-canvas-phase3.messages";
import {
  isActionableReviewOrApprovalRun,
  isAwaitingReviewRun,
  isEscalatedHandoffRun,
} from "./ops-canvas-workflow-model";

function mobileWireTone(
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

function mobileWireLabelMessage(state: HandoffWireVisualState) {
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

export interface MobileAutoHandoffsSectionProps {
  readonly geometries: ReadonlyMap<string, OpsCanvasNodeGeometry>;
  readonly handoffWires: readonly OpsCanvasHandoffWire[];
  readonly nodes: readonly OpsCanvasNode[];
  readonly onOpenHandoffApproval: (
    wire: OpsCanvasHandoffWire,
    run: OpsCanvasHandoffRunReceipt,
    targetNodeId: string,
  ) => void;
  readonly onRequestCutHandoffWire: (wire: OpsCanvasHandoffWire) => void;
  readonly onToggleHandoffWireEnabled: (
    wire: OpsCanvasHandoffWire,
    nextEnabled: boolean,
  ) => void;
  readonly projectedById: ReadonlyMap<string, OpsCanvasProjectedNode>;
  readonly readOnly: boolean;
  readonly togglingWireId: string | null;
}

export function MobileAutoHandoffsSection({
  geometries,
  handoffWires,
  nodes,
  onOpenHandoffApproval,
  onRequestCutHandoffWire,
  onToggleHandoffWireEnabled,
  projectedById,
  readOnly,
  togglingWireId,
}: MobileAutoHandoffsSectionProps) {
  const t = useT();

  return (
    <section className="space-y-2" data-testid="ops-canvas-mobile-handoffs">
      <h2 className="text-xs font-semibold uppercase tracking-wide text-app-muted">
        {t(m.handoffMobileSectionTitle)} ({handoffWires.length})
      </h2>
      {handoffWires.length === 0 ? (
        <p className="rounded-xl border border-border bg-app-surface px-3 py-2.5 text-xs text-app-muted">
          {t(m.handoffMobileEmpty)}
        </p>
      ) : (
        <ul className="space-y-2">
          {handoffWires.map((wire) => {
            const fromNodeId = resolveWireEndpointNodeId(
              wire.source,
              geometries,
              nodes,
            );
            const toNodeId = resolveWireEndpointNodeId(
              wire.target,
              geometries,
              nodes,
            );
            const sourceTitle = truncateCodePoints(
              (fromNodeId ? projectedById.get(fromNodeId)?.title : null) ??
                (typeof wire.source?.id === "string" ? wire.source.id : ""),
              16,
            );
            const targetTitle = truncateCodePoints(
              (toNodeId ? projectedById.get(toNodeId)?.title : null) ??
                (typeof wire.target?.id === "string" ? wire.target.id : ""),
              16,
            );
            const visualState = deriveHandoffWireVisualState(wire);
            const pendingApproval = safeWirePendingRuns(wire).find(
              (run) =>
                isActionableReviewOrApprovalRun(run) &&
                Boolean(run.approvalRequestId),
            );
            const pendingIsEscalated = isEscalatedHandoffRun(pendingApproval);
            const pendingIsReview = isAwaitingReviewRun(pendingApproval);

            return (
              <li
                className={
                  pendingIsEscalated
                    ? "space-y-2 rounded-xl border border-(--app-status-danger-border) bg-app-surface p-3 text-xs"
                    : "space-y-2 rounded-xl border border-border bg-app-surface p-3 text-xs"
                }
                data-testid={`ops-canvas-mobile-handoff-${wire.wireId}`}
                key={wire.wireId}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-center gap-1 font-medium text-app-ink">
                    <span className="truncate">{sourceTitle}</span>
                    <Icon
                      className="shrink-0 text-app-muted"
                      icon={ArrowRight01Icon}
                      size={11}
                    />
                    <span className="truncate">{targetTitle}</span>
                  </div>
                  <StatusPill tone={mobileWireTone(visualState)}>
                    {t(mobileWireLabelMessage(visualState))}
                  </StatusPill>
                </div>

                {pendingApproval ? (
                  <p
                    className={
                      pendingIsEscalated
                        ? "line-clamp-2 text-(--app-status-danger-text)"
                        : "line-clamp-2 text-(--app-status-warning-text)"
                    }
                    data-testid={`ops-canvas-mobile-handoff-reason-${wire.wireId}`}
                  >
                    {formatHandoffReasonCode(
                      pendingApproval.reasonCode,
                      t,
                      pendingApproval.status,
                    )}
                  </p>
                ) : wire.lastRunReceipt ? (
                  <p
                    className="line-clamp-2 text-app-muted"
                    data-testid={`ops-canvas-mobile-handoff-reason-${wire.wireId}`}
                  >
                    {formatHandoffReasonCode(
                      wire.lastRunReceipt.reasonCode,
                      t,
                      wire.lastRunReceipt.status,
                    )}
                  </p>
                ) : null}

                <div className="flex flex-wrap items-center gap-1.5">
                  {pendingApproval ? (
                    <Button
                      data-testid={`ops-canvas-mobile-handoff-approve-${wire.wireId}`}
                      data-voice-readonly=""
                      onClick={() =>
                        onOpenHandoffApproval(
                          wire,
                          pendingApproval,
                          toNodeId ??
                            `approval:${pendingApproval.approvalRequestId}`,
                        )
                      }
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
                  ) : null}

                  {!readOnly ? (
                    <>
                      <Button
                        data-testid={`ops-canvas-mobile-handoff-toggle-${wire.wireId}`}
                        data-voice-risk={wire.enabled ? "never" : "confirm"}
                        loading={togglingWireId === wire.wireId}
                        onClick={() =>
                          onToggleHandoffWireEnabled(wire, !wire.enabled)
                        }
                        size="compact"
                        tone="secondary"
                      >
                        <Icon
                          icon={wire.enabled ? PauseIcon : PlayIcon}
                          size={12}
                        />
                        <span>
                          {t(
                            wire.enabled
                              ? m.handoffDisableLabel
                              : m.handoffEnableLabel,
                          )}
                        </span>
                      </Button>
                      <Button
                        data-testid={`ops-canvas-mobile-handoff-cut-${wire.wireId}`}
                        data-voice-risk="never"
                        onClick={() => onRequestCutHandoffWire(wire)}
                        size="compact"
                        tone="danger"
                      >
                        <Icon icon={Scissor01Icon} size={12} />
                        <span>{t(m.handoffMobileCutAction)}</span>
                      </Button>
                    </>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
