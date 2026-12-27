import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";

import { useT } from "@/i18n/use-translation";

import { OpsCanvasGroupLayer } from "./ops-canvas-group-layer";
import { cullVisibleNodes } from "./ops-canvas-model";
import { OpsCanvasNodeCard } from "./ops-canvas-node-card";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  OpsCanvasEdge,
  OpsCanvasEdgeKind,
  OpsCanvasGroupContextExtension,
  OpsCanvasGroupGeometry,
  OpsCanvasHandoffWireExtension,
  OpsCanvasNodeGeometry,
  OpsCanvasProjectZone,
  OpsCanvasProjectedNode,
  OpsCanvasStageSize,
  OpsCanvasViewport,
  OpsCanvasWirePreview,
  OpsCanvasZoneDragFeedback,
} from "./ops-canvas-types";
import {
  computeNodeZoneMembershipDiff,
  getZonesForNode,
  nodeToZoneMember,
} from "./ops-canvas-zone-model";
import {
  OPS_CANVAS_COMPACT_HEIGHT,
  OPS_CANVAS_COMPACT_WIDTH,
  OPS_CANVAS_DEFAULT_STAGE_SIZE,
  OPS_CANVAS_DETAIL_HEIGHT,
  OPS_CANVAS_DETAIL_WIDTH,
  clampCoordinate,
  clampViewportForUi,
  isCompactZoom,
  screenToWorld,
  zoomViewportAroundPoint,
} from "./ops-canvas-viewport";

type StageDragSession =
  | {
      readonly kind: "pan";
      readonly pointerId: number;
      readonly startClientX: number;
      readonly startClientY: number;
      readonly startViewportX: number;
      readonly startViewportY: number;
    }
  | {
      readonly kind: "node";
      readonly pointerId: number;
      readonly nodeId: string;
      readonly startClientX: number;
      readonly startClientY: number;
      readonly startNodeX: number;
      readonly startNodeY: number;
      readonly moved: boolean;
    }
  | {
      readonly kind: "group";
      readonly pointerId: number;
      readonly groupId: string;
      readonly startClientX: number;
      readonly startClientY: number;
      readonly startGroupX: number;
      readonly startGroupY: number;
      readonly memberStarts: ReadonlyMap<
        string,
        { readonly x: number; readonly y: number }
      >;
      readonly moved: boolean;
    }
  | {
      readonly kind: "wire";
      readonly pointerId: number;
      readonly fromNodeId: string;
    };

function edgeStrokeToken(kind: OpsCanvasEdgeKind): string {
  switch (kind) {
    case "conflict":
      return "var(--app-danger)";
    case "queued_after":
      return "var(--app-info)";
    case "approval_for":
    case "blocks":
      return "var(--app-status-warning-text)";
    default:
      return "var(--app-border-strong)";
  }
}

function edgeDashArray(kind: OpsCanvasEdgeKind): string | undefined {
  switch (kind) {
    case "queued_after":
      return "6 4";
    case "conflict":
      return "4 3";
    case "side_chat_of":
      return "3 4";
    default:
      return undefined;
  }
}

function buildCubicBezierPath(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): string {
  const direction = toX >= fromX ? 1 : -1;
  const dx = Math.max(48, Math.abs(toX - fromX) * 0.42) * direction;
  return `M ${fromX} ${fromY} C ${fromX + dx} ${fromY}, ${toX - dx} ${toY}, ${toX} ${toY}`;
}

function buildVerticalCubicBezierPath(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): string {
  const direction = toY >= fromY ? 1 : -1;
  const dy = Math.max(32, Math.abs(toY - fromY) * 0.45) * direction;
  return `M ${fromX} ${fromY} C ${fromX} ${fromY + dy}, ${toX} ${toY - dy}, ${toX} ${toY}`;
}

export interface OpsCanvasStageProps {
  readonly projectedNodes: readonly OpsCanvasProjectedNode[];
  readonly edges: readonly OpsCanvasEdge[];
  readonly geometries: ReadonlyMap<string, OpsCanvasNodeGeometry>;
  readonly groups: readonly OpsCanvasGroupGeometry[];
  readonly activeZones?: readonly OpsCanvasProjectZone[];
  readonly viewport: OpsCanvasViewport;
  readonly selectedNodeId: string | null;
  readonly expandedRoomNodeId: string | null;
  readonly readOnly: boolean;
  readonly simple: boolean;
  readonly tenantId: string;
  readonly cancellingRuleId: string | null;
  readonly handoffWireExtension?: OpsCanvasHandoffWireExtension;
  readonly groupContextExtension?: OpsCanvasGroupContextExtension;
  readonly onStageSizeChange: (size: OpsCanvasStageSize) => void;
  readonly onViewportChange: (viewport: OpsCanvasViewport) => void;
  readonly onSelectNode: (nodeId: string | null) => void;
  readonly onDragStateChange: (dragging: boolean, committed?: boolean) => void;
  readonly onMoveNode: (nodeId: string, x: number, y: number) => void;
  readonly onMoveNodeEnd: (
    nodeId: string,
    previousGeometry?: { readonly x: number; readonly y: number },
  ) => void;
  readonly onMoveGroup: (
    groupId: string,
    groupX: number,
    groupY: number,
    memberPositions: ReadonlyMap<
      string,
      { readonly x: number; readonly y: number }
    >,
  ) => void;
  readonly onMoveGroupEnd: (groupId: string) => void;
  readonly onRenameGroup: (groupId: string, nextLabel: string) => void;
  readonly onDeleteEmptyGroup: (groupId: string) => void;
  readonly onCompleteWire: (fromNodeId: string, toNodeId: string) => void;
  readonly onOpenApproval: (nodeId: string) => void;
  readonly onToggleRoomPreview: (nodeId: string) => void;
  readonly onCancelQueueRule: (ruleId: string) => void;
  readonly onInspectNodeContext?: (nodeId: string) => void;
}

/**
 * Zero-dependency 2D Ops Canvas stage powered by Pointer Events, single-layer
 * CSS `translate3d`/`scale`, SVG cubic Bezier edges, and viewport AABB culling.
 */
export function OpsCanvasStage({
  activeZones,
  cancellingRuleId,
  edges,
  expandedRoomNodeId,
  geometries,
  groupContextExtension,
  groups,
  handoffWireExtension,
  onCancelQueueRule,
  onCompleteWire,
  onDeleteEmptyGroup,
  onDragStateChange,
  onInspectNodeContext,
  onMoveGroup,
  onMoveGroupEnd,
  onMoveNode,
  onMoveNodeEnd,
  onOpenApproval,
  onRenameGroup,
  onSelectNode,
  onStageSizeChange,
  onToggleRoomPreview,
  onViewportChange,
  projectedNodes,
  readOnly,
  selectedNodeId,
  simple,
  tenantId,
  viewport,
}: OpsCanvasStageProps) {
  const t = useT();
  const stageRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<StageDragSession | null>(null);
  const [stageSize, setStageSize] = useState<OpsCanvasStageSize>(
    OPS_CANVAS_DEFAULT_STAGE_SIZE,
  );
  const [wirePreview, setWirePreview] = useState<OpsCanvasWirePreview | null>(
    null,
  );
  const [dragHoverZoneFeedback, setDragHoverZoneFeedback] =
    useState<OpsCanvasZoneDragFeedback | null>(null);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const syncSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const next = { width: rect.width, height: rect.height };
        setStageSize(next);
        onStageSizeChange(next);
      }
    };
    syncSize();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => syncSize());
    observer.observe(el);
    return () => observer.disconnect();
  }, [onStageSizeChange]);

  const compact = isCompactZoom(viewport.zoom);
  const activeCardWidth = compact
    ? OPS_CANVAS_COMPACT_WIDTH
    : OPS_CANVAS_DETAIL_WIDTH;
  const activeCardHeight = compact
    ? OPS_CANVAS_COMPACT_HEIGHT
    : OPS_CANVAS_DETAIL_HEIGHT;

  const pinnedIds = useMemo(() => {
    const pinned = new Set<string>();
    if (selectedNodeId) pinned.add(selectedNodeId);
    if (expandedRoomNodeId) pinned.add(expandedRoomNodeId);
    if (wirePreview?.fromNodeId) pinned.add(wirePreview.fromNodeId);
    if (wirePreview?.hoverTargetNodeId) {
      pinned.add(wirePreview.hoverTargetNodeId);
    }
    return pinned;
  }, [
    expandedRoomNodeId,
    selectedNodeId,
    wirePreview?.fromNodeId,
    wirePreview?.hoverTargetNodeId,
  ]);

  const visibleNodes = useMemo(
    () =>
      cullVisibleNodes(
        projectedNodes,
        geometries,
        viewport,
        stageSize,
        pinnedIds,
      ),
    [geometries, pinnedIds, projectedNodes, stageSize, viewport],
  );

  const visibleNodeIds = useMemo(
    () => new Set(visibleNodes.map((entry) => entry.node.id)),
    [visibleNodes],
  );

  const visibleEdges = useMemo(
    () =>
      edges.filter(
        (edge) =>
          edge.kind !== "handoff_wire" &&
          (visibleNodeIds.has(edge.fromNodeId) ||
            visibleNodeIds.has(edge.toNodeId)) &&
          geometries.has(edge.fromNodeId) &&
          geometries.has(edge.toNodeId),
      ),
    [edges, geometries, visibleNodeIds],
  );

  const resolveHoverNodeId = (
    clientX: number,
    clientY: number,
  ): string | null => {
    if (typeof document.elementsFromPoint === "function") {
      const elements = document.elementsFromPoint(clientX, clientY);
      for (const el of elements) {
        const nodeEl = el.closest<HTMLElement>("[data-ops-node-id]");
        if (nodeEl?.dataset.opsNodeId) {
          return nodeEl.dataset.opsNodeId;
        }
      }
    }
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return null;
    const world = screenToWorld(
      clientX - rect.left,
      clientY - rect.top,
      viewport,
    );
    for (const entry of visibleNodes) {
      const geom = geometries.get(entry.node.id);
      if (!geom) continue;
      if (
        world.x >= geom.x &&
        world.x <= geom.x + activeCardWidth &&
        world.y >= geom.y &&
        world.y <= geom.y + activeCardHeight
      ) {
        return entry.node.id;
      }
    }
    return null;
  };

  const handleStagePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if (
      (event.target as HTMLElement | null)?.closest(
        "[data-ops-node-id], [data-ops-group-id], [data-ops-wire-id], button, a, input",
      )
    ) {
      return;
    }
    onSelectNode(null);
    dragRef.current = {
      kind: "pan",
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startViewportX: viewport.x,
      startViewportY: viewport.y,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handleNodePointerDown = (
    nodeId: string,
    event: ReactPointerEvent<HTMLElement>,
  ) => {
    if (readOnly || event.button !== 0) return;
    const geom = geometries.get(nodeId);
    if (!geom) return;
    event.stopPropagation();
    dragRef.current = {
      kind: "node",
      moved: false,
      nodeId,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startNodeX: geom.x,
      startNodeY: geom.y,
    };
    onDragStateChange(true);
    stageRef.current?.setPointerCapture?.(event.pointerId);
  };

  const handleGroupPointerDown = (
    groupId: string,
    event: ReactPointerEvent<HTMLElement>,
  ) => {
    if (readOnly || event.button !== 0) return;
    const group = groups.find((entry) => entry.id === groupId);
    if (!group) return;
    event.stopPropagation();
    const memberStarts = new Map<
      string,
      { readonly x: number; readonly y: number }
    >();
    for (const memberId of group.nodeIds ?? []) {
      const geom = geometries.get(memberId);
      if (geom) {
        memberStarts.set(memberId, { x: geom.x, y: geom.y });
      }
    }
    dragRef.current = {
      kind: "group",
      groupId,
      memberStarts,
      moved: false,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startGroupX: group.x,
      startGroupY: group.y,
    };
    onDragStateChange(true);
    stageRef.current?.setPointerCapture?.(event.pointerId);
  };

  const handlePortPointerDown = (
    fromNodeId: string,
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    if (readOnly || event.button !== 0) return;
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return;
    event.stopPropagation();
    const world = screenToWorld(
      event.clientX - rect.left,
      event.clientY - rect.top,
      viewport,
    );
    dragRef.current = {
      kind: "wire",
      fromNodeId,
      pointerId: event.pointerId,
    };
    setWirePreview({
      fromNodeId,
      hoverTargetNodeId: null,
      toX: world.x,
      toY: world.y,
    });
    stageRef.current?.setPointerCapture?.(event.pointerId);
  };

  const handleStagePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== event.pointerId) return;

    if (session.kind === "pan") {
      const dx = event.clientX - session.startClientX;
      const dy = event.clientY - session.startClientY;
      onViewportChange(
        clampViewportForUi({
          x: session.startViewportX + dx,
          y: session.startViewportY + dy,
          zoom: viewport.zoom,
        }),
      );
      return;
    }

    if (session.kind === "node") {
      const dx = (event.clientX - session.startClientX) / viewport.zoom;
      const dy = (event.clientY - session.startClientY) / viewport.zoom;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
        dragRef.current = { ...session, moved: true };
      }
      const nextX = clampCoordinate(session.startNodeX + dx);
      const nextY = clampCoordinate(session.startNodeY + dy);
      onMoveNode(session.nodeId, nextX, nextY);

      if (activeZones && activeZones.length > 0) {
        const draggedEntry = projectedNodes.find(
          (entry) => entry.node.id === session.nodeId,
        );
        if (draggedEntry && nodeToZoneMember(draggedEntry.node)) {
          const diff = computeNodeZoneMembershipDiff(
            draggedEntry.node,
            {
              x: nextX + activeCardWidth / 2,
              y: nextY + activeCardHeight / 2,
            },
            activeZones,
            groups,
          );
          if (diff.enteredZoneIds.length > 0 || diff.leftZoneIds.length > 0) {
            setDragHoverZoneFeedback({
              enteredZoneIds: diff.enteredZoneIds,
              leftZoneIds: diff.leftZoneIds,
              nodeId: session.nodeId,
            });
          } else {
            setDragHoverZoneFeedback(null);
          }
        }
      }
      return;
    }

    if (session.kind === "group") {
      const dx = (event.clientX - session.startClientX) / viewport.zoom;
      const dy = (event.clientY - session.startClientY) / viewport.zoom;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
        dragRef.current = { ...session, moved: true };
      }
      const nextMembers = new Map<
        string,
        { readonly x: number; readonly y: number }
      >();
      for (const [memberId, start] of session.memberStarts.entries()) {
        nextMembers.set(memberId, {
          x: clampCoordinate(start.x + dx),
          y: clampCoordinate(start.y + dy),
        });
      }
      onMoveGroup(
        session.groupId,
        clampCoordinate(session.startGroupX + dx),
        clampCoordinate(session.startGroupY + dy),
        nextMembers,
      );
      return;
    }

    if (session.kind === "wire") {
      const rect = stageRef.current?.getBoundingClientRect();
      if (!rect) return;
      const world = screenToWorld(
        event.clientX - rect.left,
        event.clientY - rect.top,
        viewport,
      );
      const hoverId = resolveHoverNodeId(event.clientX, event.clientY);
      setWirePreview({
        fromNodeId: session.fromNodeId,
        hoverTargetNodeId: hoverId,
        toX: world.x,
        toY: world.y,
      });
    }
  };

  const finishDragSession = (event: ReactPointerEvent<HTMLDivElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    dragRef.current = null;
    stageRef.current?.releasePointerCapture?.(event.pointerId);

    if (session.kind === "node") {
      setDragHoverZoneFeedback(null);
      onDragStateChange(false, session.moved);
      if (session.moved) {
        onMoveNodeEnd(session.nodeId, {
          x: session.startNodeX,
          y: session.startNodeY,
        });
      }
      return;
    }

    if (session.kind === "group") {
      onDragStateChange(false, session.moved);
      if (session.moved) {
        onMoveGroupEnd(session.groupId);
      }
      return;
    }

    if (session.kind === "wire") {
      const targetId =
        resolveHoverNodeId(event.clientX, event.clientY) ??
        wirePreview?.hoverTargetNodeId ??
        null;
      setWirePreview(null);
      if (targetId) {
        onCompleteWire(session.fromNodeId, targetId);
      }
    }
  };

  /** Pure cancel path: restores pre-drag geometry and NEVER commits mutations. */
  const cancelDragSession = (event: ReactPointerEvent<HTMLDivElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    dragRef.current = null;
    stageRef.current?.releasePointerCapture?.(event.pointerId);

    if (session.kind === "node") {
      setDragHoverZoneFeedback(null);
      if (session.moved) {
        onMoveNode(session.nodeId, session.startNodeX, session.startNodeY);
      }
      onDragStateChange(false, false);
      return;
    }

    if (session.kind === "group") {
      if (session.moved) {
        onMoveGroup(
          session.groupId,
          session.startGroupX,
          session.startGroupY,
          session.memberStarts,
        );
      }
      onDragStateChange(false, false);
      return;
    }

    if (session.kind === "wire") {
      setWirePreview(null);
    }
  };

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return;
    const anchorX = event.clientX - rect.left;
    const anchorY = event.clientY - rect.top;
    const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
    onViewportChange(
      zoomViewportAroundPoint(
        viewport,
        viewport.zoom * factor,
        anchorX,
        anchorY,
      ),
    );
  };

  const wireStartGeom = wirePreview
    ? geometries.get(wirePreview.fromNodeId)
    : undefined;

  const gridSpacing = Math.max(12, Math.round(28 * viewport.zoom));

  const mergedGroupContextExtension = useMemo<
    OpsCanvasGroupContextExtension | undefined
  >(() => {
    if (!groupContextExtension && !dragHoverZoneFeedback) return undefined;
    return {
      ...groupContextExtension,
      dragHoverFeedback:
        dragHoverZoneFeedback ?? groupContextExtension?.dragHoverFeedback,
    };
  }, [dragHoverZoneFeedback, groupContextExtension]);

  return (
    <div
      aria-label={t(m.stageAriaLabel)}
      className="relative h-full min-h-0 w-full flex-1 touch-none select-none overflow-hidden bg-app-canvas"
      data-ops-zoom={viewport.zoom.toFixed(2)}
      data-testid="ops-canvas-stage"
      onPointerCancel={cancelDragSession}
      onPointerDown={handleStagePointerDown}
      onPointerMove={handleStagePointerMove}
      onPointerUp={finishDragSession}
      onWheel={handleWheel}
      ref={stageRef}
      style={{
        backgroundImage:
          "radial-gradient(circle, var(--app-border) 1px, transparent 1px)",
        backgroundPosition: `${viewport.x}px ${viewport.y}px`,
        backgroundSize: `${gridSpacing}px ${gridSpacing}px`,
      }}
    >
      <div
        className="absolute left-0 top-0 origin-top-left"
        data-testid="ops-canvas-world"
        style={{
          transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.zoom})`,
        }}
      >
        <OpsCanvasGroupLayer
          groupContextExtension={mergedGroupContextExtension}
          groups={groups}
          onDeleteEmptyGroup={onDeleteEmptyGroup}
          onGroupPointerDown={handleGroupPointerDown}
          onRenameGroup={onRenameGroup}
          readOnly={readOnly}
          simple={simple}
        />

        <svg
          aria-hidden="true"
          className="pointer-events-none absolute left-0 top-0 overflow-visible"
          data-testid="ops-canvas-edges"
          height="1"
          width="1"
        >
          <defs>
            <marker
              id="ops-arrow-default"
              markerHeight="8"
              markerWidth="8"
              orient="auto"
              refX="7"
              refY="4"
            >
              <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--app-border-strong)" />
            </marker>
            <marker
              id="ops-arrow-queued"
              markerHeight="8"
              markerWidth="8"
              orient="auto"
              refX="7"
              refY="4"
            >
              <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--app-info)" />
            </marker>
            <marker
              id="ops-arrow-conflict"
              markerHeight="8"
              markerWidth="8"
              orient="auto"
              refX="7"
              refY="4"
            >
              <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--app-danger)" />
            </marker>
            <marker
              id="ops-arrow-warning"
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
          </defs>

          {visibleEdges.map((edge) => {
            const from = geometries.get(edge.fromNodeId)!;
            const to = geometries.get(edge.toNodeId)!;
            const sameColumn = Math.abs(from.x - to.x) < activeCardWidth * 0.6;
            let d: string;
            if (sameColumn) {
              const topToBottom = from.y <= to.y;
              const fromX = from.x + activeCardWidth / 2;
              const fromY = topToBottom ? from.y + activeCardHeight : from.y;
              const toX = to.x + activeCardWidth / 2;
              const toY = topToBottom ? to.y : to.y + activeCardHeight;
              d = buildVerticalCubicBezierPath(fromX, fromY, toX, toY);
            } else {
              const leftToRight = from.x <= to.x;
              const fromX = leftToRight ? from.x + activeCardWidth : from.x;
              const fromY = from.y + activeCardHeight / 2;
              const toX = leftToRight ? to.x : to.x + activeCardWidth;
              const toY = to.y + activeCardHeight / 2;
              d = buildCubicBezierPath(fromX, fromY, toX, toY);
            }
            const markerEnd =
              edge.kind === "queued_after"
                ? "url(#ops-arrow-queued)"
                : edge.kind === "conflict"
                  ? "url(#ops-arrow-conflict)"
                  : edge.kind === "approval_for" || edge.kind === "blocks"
                    ? "url(#ops-arrow-warning)"
                    : "url(#ops-arrow-default)";

            return (
              <g data-ops-edge-kind={edge.kind} key={edge.id}>
                <path
                  d={d}
                  fill="none"
                  markerEnd={markerEnd}
                  stroke={edgeStrokeToken(edge.kind)}
                  strokeDasharray={edgeDashArray(edge.kind)}
                  strokeWidth={
                    edge.kind === "conflict" || edge.kind === "queued_after"
                      ? 2.2
                      : 1.5
                  }
                />
              </g>
            );
          })}

          {wirePreview && wireStartGeom ? (
            <path
              d={buildCubicBezierPath(
                wireStartGeom.x + activeCardWidth,
                wireStartGeom.y + activeCardHeight / 2,
                wirePreview.toX,
                wirePreview.toY,
              )}
              data-testid="ops-canvas-wire-preview"
              fill="none"
              markerEnd="url(#ops-arrow-queued)"
              stroke="var(--app-info)"
              strokeDasharray="6 4"
              strokeWidth={2.4}
            />
          ) : null}
        </svg>

        {handoffWireExtension?.renderOverlay?.({
          cardHeight: activeCardHeight,
          cardWidth: activeCardWidth,
          compact,
          geometries,
          simple,
          viewport,
        })}

        {visibleNodes.map((projected) => {
          const geometry = geometries.get(projected.node.id);
          if (!geometry) return null;
          const memberZones =
            activeZones && activeZones.length > 0
              ? getZonesForNode(activeZones, projected.node)
              : undefined;
          return (
            <OpsCanvasNodeCard
              cancellingRuleId={cancellingRuleId}
              compact={compact}
              geometry={geometry}
              isExpandedRoom={expandedRoomNodeId === projected.node.id}
              isWireHoverTarget={
                wirePreview?.hoverTargetNodeId === projected.node.id
              }
              key={projected.node.id}
              memberZones={memberZones}
              onCancelQueueRule={onCancelQueueRule}
              onDragPointerDown={handleNodePointerDown}
              onInspectZoneContext={onInspectNodeContext}
              onOpenApproval={onOpenApproval}
              onPortPointerDown={handlePortPointerDown}
              onSelect={(id) => onSelectNode(id)}
              onToggleRoomPreview={onToggleRoomPreview}
              projected={projected}
              readOnly={readOnly}
              selected={selectedNodeId === projected.node.id}
              simple={simple}
              tenantId={tenantId}
            />
          );
        })}
      </div>
    </div>
  );
}
