import { Scissor01Icon } from "@hugeicons/core-free-icons";
import { memo, useMemo } from "react";

import { Icon } from "@/components/ui/icon";
import { useDocumentVisibility } from "@/features/live-studio/queries";
import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import type { CalmStatusTone } from "@/features/rooms/calm-status-lingerx/calm-status-model";
import { usePrefersReducedMotion } from "@/features/rooms/use-prefers-reduced-motion";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  computeHandoffWireGeometry,
  deriveHandoffWireVisualState,
  findClearWirePillPosition,
  resolveWireEndpointNodeId,
  safeWirePendingRuns,
  type HandoffWireVisualState,
} from "./ops-canvas-handoff-model";
import { truncateCodePoints } from "./ops-canvas-model";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  OpsCanvasGroupGeometry,
  OpsCanvasHandoffRunReceipt,
  OpsCanvasHandoffWire,
  OpsCanvasNode,
  OpsCanvasNodeGeometry,
  OpsCanvasProjectedNode,
  OpsCanvasWorldRect,
} from "./ops-canvas-types";
import {
  OPS_CANVAS_FRAME_HEADER_HEIGHT,
  OPS_CANVAS_FRAME_HEADER_PAD_TOP,
  OPS_CANVAS_FRAME_HEADER_PAD_X,
  OPS_CANVAS_RESIZE_HANDLE_INSET,
  OPS_CANVAS_RESIZE_HANDLE_SIZE,
} from "./ops-canvas-viewport";
import { opsCanvasPhase3Messages as p3 } from "./workflow-phase3-lingerx/ops-canvas-phase3.messages";
import { isActionableReviewOrApprovalRun } from "./workflow-phase3-lingerx/ops-canvas-workflow-model";

const HANDOFF_WIRE_FLOW_STYLE = `@keyframes ops-canvas-wire-dash{from{stroke-dashoffset:22}to{stroke-dashoffset:0}}.ops-canvas-wire-flow{animation:ops-canvas-wire-dash 1.4s linear infinite}[data-paused="true"] .ops-canvas-wire-flow{animation-play-state:paused}@media (prefers-reduced-motion:reduce){.ops-canvas-wire-flow{animation:none!important}}`;

function isActionableVisualState(state: HandoffWireVisualState): boolean {
  return (
    state === "awaiting_approval" ||
    state === "awaiting_review" ||
    state === "escalated"
  );
}

function visualStateStrokeToken(state: HandoffWireVisualState): string {
  switch (state) {
    case "awaiting_review":
    case "awaiting_approval":
      return "var(--app-status-warning-text)";
    case "escalated":
    case "blocked":
    case "failed":
      return "var(--app-danger)";
    case "paused":
      return "var(--app-border-strong)";
    case "active":
    case "dispatched":
      return "var(--app-info)";
  }
}

function visualStateMarkerUrl(state: HandoffWireVisualState): string {
  switch (state) {
    case "awaiting_review":
    case "awaiting_approval":
      return "url(#ops-hw-arrow-warning)";
    case "escalated":
    case "blocked":
    case "failed":
      return "url(#ops-hw-arrow-danger)";
    case "paused":
      return "url(#ops-hw-arrow-muted)";
    case "active":
    case "dispatched":
      return "url(#ops-hw-arrow-info)";
  }
}

function visualStateCalmTone(state: HandoffWireVisualState): CalmStatusTone {
  switch (state) {
    case "awaiting_review":
    case "awaiting_approval":
      return "attention";
    case "escalated":
    case "blocked":
    case "failed":
      return "error";
    case "paused":
      return "queued";
    case "dispatched":
      return "success";
    case "active":
      return "running";
  }
}

function visualStateLabelMessage(state: HandoffWireVisualState) {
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

function visualStateCompactSurface(state: HandoffWireVisualState): string {
  switch (state) {
    case "awaiting_review":
    case "awaiting_approval":
      return "border-(--app-status-warning-border) bg-(--app-status-warning-surface)";
    case "escalated":
    case "blocked":
    case "failed":
      return "border-(--app-status-danger-border) bg-(--app-status-danger-surface)";
    case "paused":
      return "border-border bg-app-surface-soft";
    case "active":
    case "dispatched":
      return "border-app-info bg-app-surface";
  }
}

export interface OpsCanvasHandoffWireLayerProps {
  readonly wires: readonly OpsCanvasHandoffWire[];
  readonly nodes: readonly OpsCanvasNode[];
  readonly projectedById: ReadonlyMap<string, OpsCanvasProjectedNode>;
  readonly geometries: ReadonlyMap<string, OpsCanvasNodeGeometry>;
  readonly groups?: readonly OpsCanvasGroupGeometry[];
  readonly measuredHeights?: ReadonlyMap<string, number>;
  readonly stageBounds?: OpsCanvasWorldRect;
  readonly visibleBounds?: OpsCanvasWorldRect;
  readonly spotlightNodeId?: string | null;
  readonly cardWidth: number;
  readonly cardHeight: number;
  readonly compact: boolean;
  readonly readOnly: boolean;
  readonly selectedWireId: string | null;
  readonly onInspectWire: (wireId: string) => void;
  readonly onOpenHandoffApproval: (
    wire: OpsCanvasHandoffWire,
    run: OpsCanvasHandoffRunReceipt,
    targetNodeId: string,
  ) => void;
  readonly onRequestCutWire: (wire: OpsCanvasHandoffWire) => void;
}

interface ResolvedWireItem {
  readonly wire: OpsCanvasHandoffWire;
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly pairKey: string;
  readonly curve: ReturnType<typeof computeHandoffWireGeometry>;
  readonly pillPosition: { readonly x: number; readonly y: number };
  readonly pendingApprovalRun: OpsCanvasHandoffRunReceipt | null;
  readonly visualState: HandoffWireVisualState;
}

function curveIntersectsBounds(
  curve: ReturnType<typeof computeHandoffWireGeometry>,
  bounds: OpsCanvasWorldRect,
): boolean {
  // Convex hull of all four cubic Bezier control points plus pill clearance
  // guarantees strictly conservative culling even with high parallel lane counts.
  const pad = 120;
  return (
    curve.minX - pad <= bounds.maxX &&
    curve.maxX + pad >= bounds.minX &&
    curve.minY - pad <= bounds.maxY &&
    curve.maxY + pad >= bounds.minY
  );
}

const HandoffWirePillsOverlay = memo(function HandoffWirePillsOverlay({
  compact,
  onInspectWire,
  onOpenHandoffApproval,
  onRequestCutWire,
  projectedById,
  readOnly,
  resolvedItems,
  selectedWireId,
  spotlightNodeId,
}: {
  readonly resolvedItems: readonly ResolvedWireItem[];
  readonly projectedById: ReadonlyMap<string, OpsCanvasProjectedNode>;
  readonly compact: boolean;
  readonly readOnly: boolean;
  readonly selectedWireId: string | null;
  readonly spotlightNodeId: string | null;
  readonly onInspectWire: (wireId: string) => void;
  readonly onOpenHandoffApproval: (
    wire: OpsCanvasHandoffWire,
    run: OpsCanvasHandoffRunReceipt,
    targetNodeId: string,
  ) => void;
  readonly onRequestCutWire: (wire: OpsCanvasHandoffWire) => void;
}) {
  const t = useT();
  return (
    <div
      className="pointer-events-none absolute left-0 top-0"
      data-testid="ops-canvas-handoff-pills"
    >
      {resolvedItems.map(
        ({
          fromNodeId,
          pendingApprovalRun,
          pillPosition,
          toNodeId,
          visualState,
          wire,
        }) => {
          const isSelected = selectedWireId === wire.wireId;
          const isSpotlightConnected =
            !spotlightNodeId ||
            isSelected ||
            fromNodeId === spotlightNodeId ||
            toNodeId === spotlightNodeId;
          const isActionableApproval =
            isActionableVisualState(visualState) && Boolean(pendingApprovalRun);
          const isDimmed = Boolean(spotlightNodeId) && !isSpotlightConnected;
          const sourceTitle = truncateCodePoints(
            projectedById.get(fromNodeId)?.title ?? wire.source.id,
            20,
          );
          const targetTitle = truncateCodePoints(
            projectedById.get(toNodeId)?.title ?? wire.target.id,
            20,
          );

          const pillTransformStyle = {
            left: 0,
            top: 0,
            transform: `translate3d(${pillPosition.x}px, ${pillPosition.y}px, 0) translate(-50%, -50%)`,
          };

          const pillZIndex = isActionableApproval
            ? 26
            : isDimmed
              ? 5
              : isSelected || (Boolean(spotlightNodeId) && isSpotlightConnected)
                ? 19
                : 8;

          if (compact) {
            return (
              <button
                aria-label={t(m.handoffInspectWireAria, {
                  source: sourceTitle,
                  target: targetTitle,
                })}
                className={cn(
                  "absolute flex size-[18px] items-center justify-center rounded-full border shadow-sm transition-opacity duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none",
                  isActionableApproval
                    ? isDimmed
                      ? "pointer-events-auto opacity-90"
                      : "pointer-events-auto opacity-100"
                    : isDimmed
                      ? "pointer-events-none"
                      : "pointer-events-auto opacity-100",
                  visualStateCompactSurface(visualState),
                  isSelected ? "ring-2" : undefined,
                )}
                data-ops-wire-id={wire.wireId}
                data-ops-wire-spotlight={
                  spotlightNodeId
                    ? isSpotlightConnected
                      ? "connected"
                      : "dimmed"
                    : "normal"
                }
                data-ops-wire-state={visualState}
                data-testid={`ops-canvas-handoff-pill-${wire.wireId}`}
                data-voice-readonly=""
                key={wire.wireId}
                onClick={(event) => {
                  event.stopPropagation();
                  if (pendingApprovalRun) {
                    onOpenHandoffApproval(wire, pendingApprovalRun, toNodeId);
                  } else {
                    onInspectWire(wire.wireId);
                  }
                }}
                style={{
                  ...pillTransformStyle,
                  ...(isDimmed && !isActionableApproval
                    ? { opacity: 0.25 }
                    : {}),
                  ...(isSelected
                    ? {
                        "--tw-ring-color":
                          "color-mix(in oklab, var(--app-ink) 25%, transparent)",
                      }
                    : {}),
                  zIndex: pillZIndex,
                }}
                type="button"
              >
                <CalmStatusDot
                  size="xs"
                  tone={visualStateCalmTone(visualState)}
                />
              </button>
            );
          }

          const pillBorderClass =
            visualState === "awaiting_approval" ||
            visualState === "awaiting_review"
              ? "border-(--app-status-warning-border) bg-app-surface"
              : visualState === "escalated" ||
                  visualState === "blocked" ||
                  visualState === "failed"
                ? "border-(--app-status-danger-border) bg-app-surface"
                : isSelected
                  ? "border-app-ink/60 bg-app-surface ring-2"
                  : "border-border bg-app-surface";

          const isSelectedDefaultPill =
            isSelected &&
            !isActionableVisualState(visualState) &&
            visualState !== "blocked" &&
            visualState !== "failed";

          return (
            <div
              className={cn(
                "group absolute flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-2xs font-medium text-app-ink shadow-sm transition-opacity duration-150 hover:shadow-md motion-reduce:transition-none",
                isActionableApproval
                  ? isDimmed
                    ? "pointer-events-auto opacity-90"
                    : "pointer-events-auto opacity-100"
                  : isDimmed
                    ? "pointer-events-none"
                    : "pointer-events-auto opacity-100",
                pillBorderClass,
              )}
              data-ops-wire-id={wire.wireId}
              data-ops-wire-spotlight={
                spotlightNodeId
                  ? isSpotlightConnected
                    ? "connected"
                    : "dimmed"
                  : "normal"
              }
              data-ops-wire-state={visualState}
              data-testid={`ops-canvas-handoff-pill-${wire.wireId}`}
              key={wire.wireId}
              style={{
                ...pillTransformStyle,
                ...(isDimmed && !isActionableApproval ? { opacity: 0.2 } : {}),
                ...(isSelectedDefaultPill
                  ? {
                      "--tw-ring-color":
                        "color-mix(in oklab, var(--app-ink) 20%, transparent)",
                    }
                  : {}),
                zIndex: pillZIndex,
              }}
            >
              <button
                aria-label={t(m.handoffInspectWireAria, {
                  source: sourceTitle,
                  target: targetTitle,
                })}
                className="inline-flex items-center gap-1.5 rounded-full py-0.5 text-2xs font-medium text-app-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                data-testid={`ops-canvas-handoff-pill-body-${wire.wireId}`}
                data-voice-readonly=""
                onClick={(event) => {
                  event.stopPropagation();
                  onInspectWire(wire.wireId);
                }}
                type="button"
              >
                <CalmStatusDot
                  size="xs"
                  tone={visualStateCalmTone(visualState)}
                />
                <span className="whitespace-nowrap">
                  {t(visualStateLabelMessage(visualState))}
                </span>
              </button>

              {(visualState === "awaiting_approval" ||
                visualState === "awaiting_review" ||
                visualState === "escalated") &&
              pendingApprovalRun ? (
                <button
                  className={cn(
                    "inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-full px-2.5 text-2xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    visualState === "escalated"
                      ? "bg-destructive text-destructive-foreground hover:bg-destructive/90"
                      : "bg-primary text-primary-foreground hover:bg-primary/90",
                  )}
                  data-testid={`ops-canvas-handoff-review-${wire.wireId}`}
                  data-voice-readonly=""
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenHandoffApproval(wire, pendingApprovalRun, toNodeId);
                  }}
                  type="button"
                >
                  {t(
                    visualState === "escalated"
                      ? p3.pillEscalatedAction
                      : visualState === "awaiting_review"
                        ? p3.pillReviewAction
                        : m.handoffReviewApproval,
                  )}
                </button>
              ) : null}

              {!readOnly ? (
                <button
                  aria-label={t(m.handoffQuickCutAria, {
                    source: sourceTitle,
                    target: targetTitle,
                  })}
                  className={cn(
                    "inline-flex size-5 items-center justify-center rounded-full text-app-muted transition-opacity hover:bg-(--app-status-danger-surface) hover:text-(--app-status-danger-text) focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    isSelected
                      ? "opacity-100"
                      : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
                  )}
                  data-testid={`ops-canvas-handoff-quick-cut-${wire.wireId}`}
                  data-voice-risk="never"
                  onClick={(event) => {
                    event.stopPropagation();
                    onRequestCutWire(wire);
                  }}
                  type="button"
                >
                  <Icon icon={Scissor01Icon} size={11} />
                </button>
              ) : null}
            </div>
          );
        },
      )}
    </div>
  );
});

/**
 * Interactive SVG + midpoint pill overlay for persistent Track B2 live handoff wires.
 * Viewport-culled, positioned via `translate3d` without per-pill blur filter,
 * and uses lightweight CSS dash motion gated on tab visibility and `prefers-reduced-motion`.
 */
export const OpsCanvasHandoffWireLayer = memo(
  function OpsCanvasHandoffWireLayer({
    cardHeight,
    cardWidth,
    compact,
    geometries,
    groups,
    measuredHeights,
    nodes,
    onInspectWire,
    onOpenHandoffApproval,
    onRequestCutWire,
    projectedById,
    readOnly,
    selectedWireId,
    spotlightNodeId = null,
    stageBounds,
    visibleBounds,
    wires,
  }: OpsCanvasHandoffWireLayerProps) {
    const visible = useDocumentVisibility();
    const reducedMotion = usePrefersReducedMotion();

    const resolvedItems = useMemo(() => {
      const resolved: {
        readonly wire: OpsCanvasHandoffWire;
        readonly fromNodeId: string;
        readonly toNodeId: string;
        readonly pairKey: string;
      }[] = [];

      for (const wire of wires) {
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
        if (!fromNodeId || !toNodeId || fromNodeId === toNodeId) continue;
        const pairKey =
          fromNodeId < toNodeId
            ? `${fromNodeId}\0${toNodeId}`
            : `${toNodeId}\0${fromNodeId}`;
        resolved.push({ fromNodeId, pairKey, toNodeId, wire });
      }

      const pairTotals = new Map<string, number>();
      for (const item of resolved) {
        pairTotals.set(item.pairKey, (pairTotals.get(item.pairKey) ?? 0) + 1);
      }

      const obstacleRects: {
        readonly left: number;
        readonly right: number;
        readonly top: number;
        readonly bottom: number;
      }[] = [];
      for (const [nodeId, geom] of geometries.entries()) {
        const h = compact
          ? cardHeight
          : (measuredHeights?.get(nodeId) ?? cardHeight);
        obstacleRects.push({
          bottom: geom.y + h,
          left: geom.x,
          right: geom.x + cardWidth,
          top: geom.y,
        });
      }
      // P2-11 / R4-20: Avoid live 20x20 group/zone corner resize handles AND
      // zone/group top header bands so handoff pills never collide with frames.
      if (Array.isArray(groups)) {
        for (const group of groups) {
          if (!group || typeof group !== "object") continue;
          obstacleRects.push({
            bottom: group.y + OPS_CANVAS_FRAME_HEADER_HEIGHT,
            left: group.x - OPS_CANVAS_FRAME_HEADER_PAD_X,
            right: group.x + group.width + OPS_CANVAS_FRAME_HEADER_PAD_X,
            top: group.y - OPS_CANVAS_FRAME_HEADER_PAD_TOP,
          });
          if (!readOnly) {
            const handleLeft =
              group.x + group.width - OPS_CANVAS_RESIZE_HANDLE_INSET;
            const handleTop =
              group.y + group.height - OPS_CANVAS_RESIZE_HANDLE_INSET;
            obstacleRects.push({
              bottom: handleTop + OPS_CANVAS_RESIZE_HANDLE_SIZE,
              left: handleLeft,
              right: handleLeft + OPS_CANVAS_RESIZE_HANDLE_SIZE,
              top: handleTop,
            });
          }
        }
      }

      const pairCursor = new Map<string, number>();
      const out: ResolvedWireItem[] = [];
      for (const item of resolved) {
        const laneIndex = pairCursor.get(item.pairKey) ?? 0;
        pairCursor.set(item.pairKey, laneIndex + 1);
        const laneCount = pairTotals.get(item.pairKey) ?? 1;
        const fromGeom = geometries.get(item.fromNodeId)!;
        const toGeom = geometries.get(item.toNodeId)!;
        const fromH = compact
          ? cardHeight
          : (measuredHeights?.get(item.fromNodeId) ?? cardHeight);
        const toH = compact
          ? cardHeight
          : (measuredHeights?.get(item.toNodeId) ?? cardHeight);
        const curve = computeHandoffWireGeometry(
          item.wire,
          fromGeom,
          toGeom,
          cardWidth,
          fromH,
          laneIndex,
          laneCount,
          toH,
        );
        if (
          visibleBounds &&
          selectedWireId !== item.wire.wireId &&
          !curveIntersectsBounds(curve, visibleBounds)
        ) {
          continue;
        }
        const visualState = deriveHandoffWireVisualState(item.wire);
        const pendingApprovalRun =
          safeWirePendingRuns(item.wire).find(
            (run) =>
              isActionableReviewOrApprovalRun(run) &&
              Boolean(run.approvalRequestId),
          ) ?? null;
        const pillHalfW = compact
          ? 12
          : isActionableVisualState(visualState)
            ? 78
            : 54;
        const pillHalfH = compact ? 12 : 16;
        const pillPosition = findClearWirePillPosition(
          curve,
          obstacleRects,
          pillHalfW,
          pillHalfH,
          stageBounds,
        );
        // Reserve placed pill rect so subsequent wire pills never stack atop it
        obstacleRects.push({
          bottom: pillPosition.y + pillHalfH,
          left: pillPosition.x - pillHalfW,
          right: pillPosition.x + pillHalfW,
          top: pillPosition.y - pillHalfH,
        });
        out.push({
          ...item,
          curve,
          pendingApprovalRun,
          pillPosition,
          visualState,
        });
      }
      return out;
    }, [
      cardHeight,
      cardWidth,
      compact,
      geometries,
      groups,
      measuredHeights,
      nodes,
      readOnly,
      selectedWireId,
      stageBounds,
      visibleBounds,
      wires,
    ]);

    if (resolvedItems.length === 0) {
      return null;
    }

    return (
      <>
        <svg
          aria-hidden="true"
          className="pointer-events-none absolute left-0 top-0 overflow-visible"
          data-testid="ops-canvas-handoff-wires-svg"
          height="1"
          width="1"
        >
          <defs>
            <style>{HANDOFF_WIRE_FLOW_STYLE}</style>
            <marker
              id="ops-hw-arrow-info"
              markerHeight="8"
              markerWidth="8"
              orient="auto"
              refX="7"
              refY="4"
            >
              <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--app-info)" />
            </marker>
            <marker
              id="ops-hw-arrow-warning"
              markerHeight="8"
              markerWidth="8"
              orient="auto"
              refX="7"
              refY="4"
            >
              <path
                d="M 0 1 L 7 4 L 0 7 z"
                fill="var(--app-status-warning-text)"
              />
            </marker>
            <marker
              id="ops-hw-arrow-danger"
              markerHeight="8"
              markerWidth="8"
              orient="auto"
              refX="7"
              refY="4"
            >
              <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--app-danger)" />
            </marker>
            <marker
              id="ops-hw-arrow-muted"
              markerHeight="8"
              markerWidth="8"
              orient="auto"
              refX="7"
              refY="4"
            >
              <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--app-border-strong)" />
            </marker>
          </defs>

          {resolvedItems.map(
            ({ curve, fromNodeId, toNodeId, visualState, wire }) => {
              const isSelected = selectedWireId === wire.wireId;
              const isConnected =
                !spotlightNodeId ||
                isSelected ||
                fromNodeId === spotlightNodeId ||
                toNodeId === spotlightNodeId;
              const isDimmed = Boolean(spotlightNodeId) && !isConnected;
              const stroke = visualStateStrokeToken(visualState);
              const markerEnd = visualStateMarkerUrl(visualState);
              const shouldAnimate =
                (visualState === "active" || visualState === "dispatched") &&
                visible &&
                !reducedMotion &&
                !isDimmed;

              const dashArray =
                visualState === "escalated" ||
                visualState === "blocked" ||
                visualState === "failed"
                  ? "5 4"
                  : visualState === "paused"
                    ? "4 6"
                    : visualState === "active" || visualState === "dispatched"
                      ? "6 5"
                      : undefined;

              const strokeWidth = isActionableVisualState(visualState)
                ? 2.4
                : visualState === "paused"
                  ? 1.8
                  : isSelected || (Boolean(spotlightNodeId) && isConnected)
                    ? 2.6
                    : 2.2;

              return (
                <g
                  className="transition-opacity duration-150 motion-reduce:transition-none"
                  data-ops-handoff-wire-id={wire.wireId}
                  data-ops-handoff-wire-spotlight={
                    spotlightNodeId
                      ? isConnected
                        ? "connected"
                        : "dimmed"
                      : "normal"
                  }
                  data-ops-handoff-wire-state={visualState}
                  key={wire.wireId}
                  opacity={
                    isDimmed
                      ? isActionableVisualState(visualState)
                        ? 0.55
                        : 0.16
                      : 1
                  }
                >
                  {isSelected || isActionableVisualState(visualState) ? (
                    <path
                      d={curve.d}
                      fill="none"
                      opacity={isSelected ? 0.36 : 0.2}
                      stroke={stroke}
                      strokeWidth={strokeWidth + 2}
                    />
                  ) : null}
                  <path
                    className={
                      shouldAnimate ? "ops-canvas-wire-flow" : undefined
                    }
                    d={curve.d}
                    data-ops-wire-animated={shouldAnimate ? "true" : "false"}
                    fill="none"
                    markerEnd={markerEnd}
                    stroke={stroke}
                    strokeDasharray={dashArray}
                    strokeWidth={strokeWidth}
                  />
                </g>
              );
            },
          )}
        </svg>

        <HandoffWirePillsOverlay
          compact={compact}
          onInspectWire={onInspectWire}
          onOpenHandoffApproval={onOpenHandoffApproval}
          onRequestCutWire={onRequestCutWire}
          projectedById={projectedById}
          readOnly={readOnly}
          resolvedItems={resolvedItems}
          selectedWireId={selectedWireId}
          spotlightNodeId={spotlightNodeId}
        />
      </>
    );
  },
);
