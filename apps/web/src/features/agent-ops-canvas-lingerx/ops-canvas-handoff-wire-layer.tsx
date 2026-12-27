import { Scissor01Icon } from "@hugeicons/core-free-icons";
import { useMemo } from "react";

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
  resolveWireEndpointNodeId,
  safeWirePendingRuns,
  type HandoffWireVisualState,
} from "./ops-canvas-handoff-model";
import { truncateCodePoints } from "./ops-canvas-model";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  OpsCanvasHandoffRunReceipt,
  OpsCanvasHandoffWire,
  OpsCanvasNode,
  OpsCanvasNodeGeometry,
  OpsCanvasProjectedNode,
} from "./ops-canvas-types";

function visualStateStrokeToken(state: HandoffWireVisualState): string {
  switch (state) {
    case "awaiting_approval":
      return "var(--app-status-warning-text)";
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
    case "awaiting_approval":
      return "url(#ops-hw-arrow-warning)";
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
    case "awaiting_approval":
      return "attention";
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
    case "awaiting_approval":
      return "border-(--app-status-warning-border) bg-(--app-status-warning-surface)";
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
  readonly pendingApprovalRun: OpsCanvasHandoffRunReceipt | null;
  readonly visualState: HandoffWireVisualState;
}

function HandoffWirePillsOverlay({
  compact,
  onInspectWire,
  onOpenHandoffApproval,
  onRequestCutWire,
  projectedById,
  readOnly,
  resolvedItems,
  selectedWireId,
}: {
  readonly resolvedItems: readonly ResolvedWireItem[];
  readonly projectedById: ReadonlyMap<string, OpsCanvasProjectedNode>;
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
}) {
  const t = useT();
  return (
    <div
      className="pointer-events-none absolute left-0 top-0 z-[15]"
      data-testid="ops-canvas-handoff-pills"
    >
      {resolvedItems.map(
        ({
          curve,
          fromNodeId,
          pendingApprovalRun,
          toNodeId,
          visualState,
          wire,
        }) => {
          const isSelected = selectedWireId === wire.wireId;
          const sourceTitle = truncateCodePoints(
            projectedById.get(fromNodeId)?.title ?? wire.source.id,
            20,
          );
          const targetTitle = truncateCodePoints(
            projectedById.get(toNodeId)?.title ?? wire.target.id,
            20,
          );

          if (compact) {
            return (
              <button
                aria-label={t(m.handoffInspectWireAria, {
                  source: sourceTitle,
                  target: targetTitle,
                })}
                className={cn(
                  "pointer-events-auto absolute flex size-[18px] items-center justify-center rounded-full border shadow-sm transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  visualStateCompactSurface(visualState),
                  isSelected ? "ring-2 ring-ring" : undefined,
                )}
                data-ops-wire-id={wire.wireId}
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
                  left: `${curve.midX}px`,
                  top: `${curve.midY}px`,
                  transform: "translate(-50%, -50%)",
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
            visualState === "awaiting_approval"
              ? "border-(--app-status-warning-border) bg-app-surface"
              : visualState === "blocked" || visualState === "failed"
                ? "border-(--app-status-danger-border) bg-app-surface"
                : isSelected
                  ? "border-app-border-interactive bg-app-surface ring-2 ring-ring"
                  : "border-border bg-app-surface/95";

          return (
            <div
              className={cn(
                "group pointer-events-auto absolute flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-2xs font-medium text-app-ink shadow-sm backdrop-blur-sm transition-shadow hover:shadow-md",
                pillBorderClass,
              )}
              data-ops-wire-id={wire.wireId}
              data-ops-wire-state={visualState}
              data-testid={`ops-canvas-handoff-pill-${wire.wireId}`}
              key={wire.wireId}
              style={{
                left: `${curve.midX}px`,
                top: `${curve.midY}px`,
                transform: "translate(-50%, -50%)",
              }}
            >
              <button
                aria-label={t(m.handoffInspectWireAria, {
                  source: sourceTitle,
                  target: targetTitle,
                })}
                className="inline-flex items-center gap-1.5 rounded-full py-0.5 text-2xs font-medium text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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

              {visualState === "awaiting_approval" && pendingApprovalRun ? (
                <button
                  className="inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-full bg-primary px-2.5 text-2xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid={`ops-canvas-handoff-review-${wire.wireId}`}
                  data-voice-readonly=""
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenHandoffApproval(wire, pendingApprovalRun, toNodeId);
                  }}
                  type="button"
                >
                  {t(m.handoffReviewApproval)}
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
}

/**
 * Interactive SVG + midpoint pill overlay for persistent Track B2 live handoff wires.
 * Uses pure Town CSS variables and strictly gates SVG `<animate>` on tab visibility
 * and `prefers-reduced-motion: reduce`.
 */
export function OpsCanvasHandoffWireLayer({
  cardHeight,
  cardWidth,
  compact,
  geometries,
  nodes,
  onInspectWire,
  onOpenHandoffApproval,
  onRequestCutWire,
  projectedById,
  readOnly,
  selectedWireId,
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

    const pairCursor = new Map<string, number>();
    return resolved.map((item) => {
      const laneIndex = pairCursor.get(item.pairKey) ?? 0;
      pairCursor.set(item.pairKey, laneIndex + 1);
      const laneCount = pairTotals.get(item.pairKey) ?? 1;
      const fromGeom = geometries.get(item.fromNodeId)!;
      const toGeom = geometries.get(item.toNodeId)!;
      const curve = computeHandoffWireGeometry(
        item.wire,
        fromGeom,
        toGeom,
        cardWidth,
        cardHeight,
        laneIndex,
        laneCount,
      );
      const visualState = deriveHandoffWireVisualState(item.wire);
      const pendingApprovalRun =
        safeWirePendingRuns(item.wire).find(
          (run) =>
            run.status === "awaiting_approval" &&
            Boolean(run.approvalRequestId),
        ) ?? null;
      return {
        ...item,
        curve,
        pendingApprovalRun,
        visualState,
      };
    });
  }, [cardHeight, cardWidth, geometries, nodes, wires]);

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

        {resolvedItems.map(({ curve, visualState, wire }) => {
          const isSelected = selectedWireId === wire.wireId;
          const stroke = visualStateStrokeToken(visualState);
          const markerEnd = visualStateMarkerUrl(visualState);
          const shouldAnimate =
            (visualState === "active" || visualState === "dispatched") &&
            visible &&
            !reducedMotion;

          const dashArray =
            visualState === "blocked" || visualState === "failed"
              ? "5 4"
              : visualState === "paused"
                ? "4 6"
                : visualState === "active" || visualState === "dispatched"
                  ? "6 5"
                  : undefined;

          const strokeWidth =
            visualState === "awaiting_approval"
              ? 2.4
              : visualState === "paused"
                ? 1.8
                : isSelected
                  ? 2.6
                  : 2.2;

          return (
            <g
              data-ops-handoff-wire-id={wire.wireId}
              data-ops-handoff-wire-state={visualState}
              key={wire.wireId}
            >
              <path
                d={curve.d}
                fill="none"
                opacity={isSelected ? 0.36 : 0.2}
                stroke={stroke}
                strokeWidth={strokeWidth + 2}
              />
              <path
                d={curve.d}
                fill="none"
                markerEnd={markerEnd}
                stroke={stroke}
                strokeDasharray={dashArray}
                strokeWidth={strokeWidth}
              >
                {shouldAnimate ? (
                  <animate
                    attributeName="stroke-dashoffset"
                    dur="1.4s"
                    from="22"
                    repeatCount="indefinite"
                    to="0"
                  />
                ) : null}
              </path>
            </g>
          );
        })}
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
      />
    </>
  );
}
