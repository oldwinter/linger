import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  OpsCanvasDotGrid,
  type OpsCanvasDotGridHandle,
} from "./ops-canvas-dot-grid";
import { OpsCanvasGroupLayer } from "./ops-canvas-group-layer";
import { resolveWireEndpointNodeId } from "./ops-canvas-handoff-model";
import { cullVisibleNodes } from "./ops-canvas-model";
import {
  OpsCanvasNodeCard,
  type OpsCanvasSpotlightState,
} from "./ops-canvas-node-card";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  OpsCanvasEdge,
  OpsCanvasEdgeKind,
  OpsCanvasGroupContextExtension,
  OpsCanvasGroupGeometry,
  OpsCanvasHandoffWire,
  OpsCanvasHandoffWireExtension,
  OpsCanvasNodeGeometry,
  OpsCanvasProjectZone,
  OpsCanvasProjectedNode,
  OpsCanvasStageSize,
  OpsCanvasViewport,
  OpsCanvasWirePreview,
  OpsCanvasWorldRect,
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
  OPS_CANVAS_GROUP_MAX_SIZE,
  OPS_CANVAS_ORDINARY_GROUP_MIN_HEIGHT,
  OPS_CANVAS_ORDINARY_GROUP_MIN_WIDTH,
  OPS_CANVAS_ZONE_MIN_RESIZE_HEIGHT,
  OPS_CANVAS_ZONE_MIN_RESIZE_WIDTH,
  clampCoordinate,
  clampFinite,
  computeVisibleWorldBounds,
  roundCoord,
  screenToWorld,
} from "./ops-canvas-viewport";
import { useOpsCanvasViewportController } from "./use-ops-canvas-viewport-controller";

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
      latestNodeX: number;
      latestNodeY: number;
      moved: boolean;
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
      latestGroupX: number;
      latestGroupY: number;
      moved: boolean;
    }
  | {
      readonly kind: "group_resize";
      readonly pointerId: number;
      readonly groupId: string;
      readonly isZone: boolean;
      readonly startClientX: number;
      readonly startClientY: number;
      readonly startWidth: number;
      readonly startHeight: number;
      latestWidth: number;
      latestHeight: number;
      moved: boolean;
    }
  | {
      readonly kind: "wire";
      readonly pointerId: number;
      readonly fromNodeId: string;
    };

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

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

export interface OpsCanvasHandoffOverlayRenderContext {
  readonly geometries: ReadonlyMap<string, OpsCanvasNodeGeometry>;
  readonly measuredHeights: ReadonlyMap<string, number>;
  readonly visibleBounds: OpsCanvasWorldRect;
  readonly spotlightNodeId: string | null;
  readonly viewport: OpsCanvasViewport;
  readonly simple: boolean;
  readonly compact: boolean;
  readonly cardWidth: number;
  readonly cardHeight: number;
}

export interface OpsCanvasStageProps {
  readonly projectedNodes: readonly OpsCanvasProjectedNode[];
  readonly edges: readonly OpsCanvasEdge[];
  readonly handoffWires?: readonly OpsCanvasHandoffWire[];
  readonly geometries: ReadonlyMap<string, OpsCanvasNodeGeometry>;
  readonly groups: readonly OpsCanvasGroupGeometry[];
  readonly activeZones?: readonly OpsCanvasProjectZone[];
  readonly viewport: OpsCanvasViewport;
  readonly viewportFlightToken?: number;
  readonly selectedNodeId: string | null;
  readonly expandedRoomNodeId: string | null;
  readonly readOnly: boolean;
  readonly reducedMotion?: boolean;
  readonly simple: boolean;
  readonly tenantId: string;
  readonly cancellingRuleId: string | null;
  readonly handoffWireExtension?: OpsCanvasHandoffWireExtension;
  readonly renderBuiltinHandoffOverlay?: (
    context: OpsCanvasHandoffOverlayRenderContext,
  ) => ReactNode;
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
  readonly onResizeGroup?: (
    groupId: string,
    width: number,
    height: number,
  ) => void;
  readonly onResizeGroupEnd?: (groupId: string) => void;
  readonly onRenameGroup: (groupId: string, nextLabel: string) => void;
  readonly onDeleteEmptyGroup: (groupId: string) => void;
  readonly onCompleteWire: (fromNodeId: string, toNodeId: string) => void;
  readonly onOpenApproval: (nodeId: string) => void;
  readonly onToggleRoomPreview: (nodeId: string) => void;
  readonly onCancelQueueRule: (ruleId: string) => void;
  readonly onInspectNodeContext?: (nodeId: string) => void;
}

/**
 * Zero-dependency 2D Ops Canvas stage powered by Pointer Events, rAF-coalesced
 * compositor `translate3d`/`scale`, SVG `<pattern>` dot grid, semantic-zoom
 * hysteresis, connected-edge spotlight, zone resize handles, and AABB culling.
 */
export const OpsCanvasStage = memo(function OpsCanvasStage({
  activeZones,
  cancellingRuleId,
  edges,
  expandedRoomNodeId,
  geometries,
  groupContextExtension,
  groups,
  handoffWireExtension,
  handoffWires,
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
  onResizeGroup,
  onResizeGroupEnd,
  onSelectNode,
  onStageSizeChange,
  onToggleRoomPreview,
  onViewportChange,
  projectedNodes,
  readOnly,
  reducedMotion = false,
  renderBuiltinHandoffOverlay,
  selectedNodeId,
  simple,
  tenantId,
  viewport,
  viewportFlightToken = 0,
}: OpsCanvasStageProps) {
  const t = useT();
  const stageRef = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<OpsCanvasDotGridHandle>(null);
  const dragRef = useRef<StageDragSession | null>(null);
  const dragRafRef = useRef<number | null>(null);
  const wireRafRef = useRef<number | null>(null);
  const pendingWirePointerRef = useRef<{
    readonly clientX: number;
    readonly clientY: number;
    readonly fromNodeId: string;
  } | null>(null);
  const nodeElementsRef = useRef(new Map<string, HTMLElement>());
  const nodeResizeObserverRef = useRef<ResizeObserver | null>(null);
  const hoverFeedbackRef = useRef<OpsCanvasZoneDragFeedback | null>(null);

  const [stageSize, setStageSize] = useState<OpsCanvasStageSize>(
    OPS_CANVAS_DEFAULT_STAGE_SIZE,
  );
  const [wirePreview, setWirePreview] = useState<OpsCanvasWirePreview | null>(
    null,
  );
  const [dragHoverZoneFeedback, setDragHoverZoneFeedback] =
    useState<OpsCanvasZoneDragFeedback | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [isPanDragging, setIsPanDragging] = useState(false);
  const [liveNodeDrag, setLiveNodeDrag] = useState<{
    readonly nodeId: string;
    readonly x: number;
    readonly y: number;
  } | null>(null);
  const [liveGroupDrag, setLiveGroupDrag] = useState<{
    readonly groupId: string;
    readonly x: number;
    readonly y: number;
    readonly memberPositions: ReadonlyMap<
      string,
      { readonly x: number; readonly y: number }
    >;
  } | null>(null);
  const [liveGroupResize, setLiveGroupResize] = useState<{
    readonly groupId: string;
    readonly width: number;
    readonly height: number;
  } | null>(null);
  const [measuredHeights, setMeasuredHeights] = useState<Map<string, number>>(
    () => new Map(),
  );

  const viewportController = useOpsCanvasViewportController({
    flightToken: viewportFlightToken,
    gridRef,
    onCommitViewport: onViewportChange,
    reducedMotion,
    stageRef,
    viewport,
    worldRef,
  });

  const {
    cancelCameraFlight,
    commitLiveViewport,
    compact,
    isSpacePanning,
    liveViewportRef,
    setLiveViewport,
  } = viewportController;

  // Keep refs to frequently-read props so drag/pointer callbacks stay stable.
  const geometriesRef = useRef(geometries);
  const groupsRef = useRef(groups);
  const activeZonesRef = useRef(activeZones);
  const projectedByIdRef = useRef(new Map<string, OpsCanvasProjectedNode>());
  geometriesRef.current = geometries;
  groupsRef.current = groups;
  activeZonesRef.current = activeZones;

  useEffect(() => {
    const map = new Map<string, OpsCanvasProjectedNode>();
    for (const entry of projectedNodes) {
      map.set(entry.node.id, entry);
    }
    projectedByIdRef.current = map;
  }, [projectedNodes]);

  // Measure rendered card heights cleanly via one shared ResizeObserver so SVG
  // edges and handoff wires anchor to exact vertical midpoints on tall cards.
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver((entries) => {
      setMeasuredHeights((current) => {
        let next: Map<string, number> | null = null;
        for (const entry of entries) {
          const el = entry.target as HTMLElement;
          const nodeId = el.dataset.opsNodeId;
          if (!nodeId || el.dataset.opsNodeTier === "compact") continue;
          const h = Math.round(entry.contentRect.height || el.offsetHeight);
          if (h < OPS_CANVAS_COMPACT_HEIGHT) continue;
          const prev = current.get(nodeId);
          if (prev === undefined || Math.abs(prev - h) > 2) {
            if (!next) next = new Map(current);
            next.set(nodeId, h);
          }
        }
        return next ?? current;
      });
    });
    nodeResizeObserverRef.current = observer;
    for (const el of nodeElementsRef.current.values()) {
      observer.observe(el);
    }
    return () => {
      observer.disconnect();
      nodeResizeObserverRef.current = null;
    };
  }, []);

  const handleRegisterNodeElement = useCallback(
    (nodeId: string, el: HTMLElement | null) => {
      const prev = nodeElementsRef.current.get(nodeId);
      if (prev && prev !== el) {
        nodeResizeObserverRef.current?.unobserve(prev);
        nodeElementsRef.current.delete(nodeId);
      }
      if (el) {
        nodeElementsRef.current.set(nodeId, el);
        nodeResizeObserverRef.current?.observe(el);
        if (
          el.dataset.opsNodeTier !== "compact" &&
          el.offsetHeight >= OPS_CANVAS_COMPACT_HEIGHT
        ) {
          const measured = Math.round(el.offsetHeight);
          setMeasuredHeights((current) => {
            const existing = current.get(nodeId);
            if (existing !== undefined && Math.abs(existing - measured) <= 2) {
              return current;
            }
            const next = new Map(current);
            next.set(nodeId, measured);
            return next;
          });
        }
      }
    },
    [],
  );

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return undefined;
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

  useEffect(() => {
    return () => {
      if (
        dragRafRef.current !== null &&
        typeof cancelAnimationFrame === "function"
      ) {
        cancelAnimationFrame(dragRafRef.current);
      }
      if (
        wireRafRef.current !== null &&
        typeof cancelAnimationFrame === "function"
      ) {
        cancelAnimationFrame(wireRafRef.current);
      }
    };
  }, []);

  const activeCardWidth = compact
    ? OPS_CANVAS_COMPACT_WIDTH
    : OPS_CANVAS_DETAIL_WIDTH;
  const activeCardHeight = compact
    ? OPS_CANVAS_COMPACT_HEIGHT
    : OPS_CANVAS_DETAIL_HEIGHT;

  const getNodeHeight = useCallback(
    (nodeId: string): number => {
      if (compact) return OPS_CANVAS_COMPACT_HEIGHT;
      return measuredHeights.get(nodeId) ?? OPS_CANVAS_DETAIL_HEIGHT;
    },
    [compact, measuredHeights],
  );

  const pinnedIds = useMemo(() => {
    const pinned = new Set<string>();
    if (selectedNodeId) pinned.add(selectedNodeId);
    if (expandedRoomNodeId) pinned.add(expandedRoomNodeId);
    if (hoveredNodeId) pinned.add(hoveredNodeId);
    if (wirePreview?.fromNodeId) pinned.add(wirePreview.fromNodeId);
    if (wirePreview?.hoverTargetNodeId) {
      pinned.add(wirePreview.hoverTargetNodeId);
    }
    return pinned;
  }, [
    expandedRoomNodeId,
    hoveredNodeId,
    selectedNodeId,
    wirePreview?.fromNodeId,
    wirePreview?.hoverTargetNodeId,
  ]);

  const visibleBounds = useMemo(
    () => computeVisibleWorldBounds(viewport, stageSize, 160),
    [stageSize, viewport],
  );

  const effectiveGeometries = useMemo(() => {
    if (!liveNodeDrag && !liveGroupDrag) return geometries;
    const next = new Map(geometries);
    if (liveNodeDrag) {
      const prev = next.get(liveNodeDrag.nodeId);
      if (prev) {
        next.set(liveNodeDrag.nodeId, {
          ...prev,
          x: liveNodeDrag.x,
          y: liveNodeDrag.y,
        });
      }
    }
    if (liveGroupDrag) {
      for (const [memberId, pos] of liveGroupDrag.memberPositions.entries()) {
        const prev = next.get(memberId);
        if (prev) {
          next.set(memberId, { ...prev, x: pos.x, y: pos.y });
        }
      }
    }
    return next;
  }, [geometries, liveGroupDrag, liveNodeDrag]);

  const effectiveGroups = useMemo(() => {
    if (!liveGroupDrag && !liveGroupResize) return groups;
    return groups.map((group) => {
      if (liveGroupDrag && group.id === liveGroupDrag.groupId) {
        return { ...group, x: liveGroupDrag.x, y: liveGroupDrag.y };
      }
      if (liveGroupResize && group.id === liveGroupResize.groupId) {
        return {
          ...group,
          height: liveGroupResize.height,
          width: liveGroupResize.width,
        };
      }
      return group;
    });
  }, [groups, liveGroupDrag, liveGroupResize]);

  const visibleNodes = useMemo(
    () =>
      cullVisibleNodes(
        projectedNodes,
        effectiveGeometries,
        viewport,
        stageSize,
        pinnedIds,
      ),
    [effectiveGeometries, pinnedIds, projectedNodes, stageSize, viewport],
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
          effectiveGeometries.has(edge.fromNodeId) &&
          effectiveGeometries.has(edge.toNodeId),
      ),
    [edges, effectiveGeometries, visibleNodeIds],
  );

  // Precompute per-node zone arrays once so stationary cards keep referentially
  // stable `memberZones` props across drags and zooms.
  const zonesByNodeId = useMemo(() => {
    const map = new Map<string, readonly OpsCanvasProjectZone[]>();
    if (!activeZones || activeZones.length === 0) return map;
    for (const entry of projectedNodes) {
      const matched = getZonesForNode(activeZones, entry.node);
      if (matched.length > 0) {
        map.set(entry.node.id, matched);
      }
    }
    return map;
  }, [activeZones, projectedNodes]);

  // Connected-edge & node spotlight driven by hovered or selected node.
  const spotlightNodeId = hoveredNodeId ?? selectedNodeId;
  const connectedNodeIds = useMemo(() => {
    if (!spotlightNodeId) return null;
    const connected = new Set<string>([spotlightNodeId]);
    for (const edge of edges) {
      if (edge.fromNodeId === spotlightNodeId) connected.add(edge.toNodeId);
      else if (edge.toNodeId === spotlightNodeId)
        connected.add(edge.fromNodeId);
    }
    if (handoffWires && handoffWires.length > 0) {
      const rawNodes = projectedNodes.map((p) => p.node);
      for (const wire of handoffWires) {
        const fromId = resolveWireEndpointNodeId(
          wire.source,
          geometries,
          rawNodes,
        );
        const toId = resolveWireEndpointNodeId(
          wire.target,
          geometries,
          rawNodes,
        );
        if (fromId === spotlightNodeId && toId) connected.add(toId);
        else if (toId === spotlightNodeId && fromId) connected.add(fromId);
      }
    }
    return connected;
  }, [edges, geometries, handoffWires, projectedNodes, spotlightNodeId]);

  const handleNodeHoverChange = useCallback(
    (nodeId: string, hovering: boolean) => {
      if (dragRef.current) return;
      setHoveredNodeId((current) => {
        if (hovering) return nodeId;
        return current === nodeId ? null : current;
      });
    },
    [],
  );

  const resolveHoverNodeId = useCallback(
    (clientX: number, clientY: number): string | null => {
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
        liveViewportRef.current,
      );
      for (const entry of visibleNodes) {
        const geom = geometriesRef.current.get(entry.node.id);
        if (!geom) continue;
        const h = getNodeHeight(entry.node.id);
        if (
          world.x >= geom.x &&
          world.x <= geom.x + activeCardWidth &&
          world.y >= geom.y &&
          world.y <= geom.y + h
        ) {
          return entry.node.id;
        }
      }
      return null;
    },
    [activeCardWidth, getNodeHeight, liveViewportRef, visibleNodes],
  );

  const updateZoneHoverFeedback = useCallback(
    (nodeId: string, nextX: number, nextY: number) => {
      const zones = activeZonesRef.current;
      if (!zones || zones.length === 0) return;
      const draggedEntry = projectedByIdRef.current.get(nodeId);
      if (!draggedEntry || !nodeToZoneMember(draggedEntry.node)) return;
      const diff = computeNodeZoneMembershipDiff(
        draggedEntry.node,
        {
          x: nextX + activeCardWidth / 2,
          y: nextY + getNodeHeight(nodeId) / 2,
        },
        zones,
        groupsRef.current,
      );
      const prev = hoverFeedbackRef.current;
      if (diff.enteredZoneIds.length === 0 && diff.leftZoneIds.length === 0) {
        if (prev !== null) {
          hoverFeedbackRef.current = null;
          setDragHoverZoneFeedback(null);
        }
        return;
      }
      if (
        prev &&
        prev.nodeId === nodeId &&
        sameStringArray(prev.enteredZoneIds, diff.enteredZoneIds) &&
        sameStringArray(prev.leftZoneIds, diff.leftZoneIds)
      ) {
        return;
      }
      const nextFeedback: OpsCanvasZoneDragFeedback = {
        enteredZoneIds: diff.enteredZoneIds,
        leftZoneIds: diff.leftZoneIds,
        nodeId,
      };
      hoverFeedbackRef.current = nextFeedback;
      setDragHoverZoneFeedback(nextFeedback);
    },
    [activeCardWidth, getNodeHeight],
  );

  const cancelPendingDragRaf = useCallback(() => {
    if (
      dragRafRef.current !== null &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
  }, []);

  const cancelPendingWireRaf = useCallback(() => {
    pendingWirePointerRef.current = null;
    if (
      wireRafRef.current !== null &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(wireRafRef.current);
      wireRafRef.current = null;
    }
  }, []);

  const startPanSession = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      cancelCameraFlight();
      const vp = liveViewportRef.current;
      dragRef.current = {
        kind: "pan",
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startViewportX: vp.x,
        startViewportY: vp.y,
      };
      setIsPanDragging(true);
      stageRef.current?.setPointerCapture?.(event.pointerId);
    },
    [cancelCameraFlight, liveViewportRef],
  );

  const handleStagePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    // Middle-mouse button OR Space+left-click pans from anywhere on the stage.
    if (event.button === 1 || (isSpacePanning && event.button === 0)) {
      event.preventDefault();
      startPanSession(event);
      return;
    }
    if (event.button !== 0) return;
    if (
      (event.target as HTMLElement | null)?.closest(
        "[data-ops-node-id], [data-ops-group-id], [data-ops-wire-id], button, a, input",
      )
    ) {
      return;
    }
    onSelectNode(null);
    startPanSession(event);
  };

  const handleNodePointerDown = useCallback(
    (nodeId: string, event: ReactPointerEvent<HTMLElement>) => {
      if (isSpacePanning || readOnly || event.button !== 0) return;
      const geom = geometriesRef.current.get(nodeId);
      if (!geom) return;
      cancelCameraFlight();
      event.stopPropagation();
      dragRef.current = {
        kind: "node",
        latestNodeX: geom.x,
        latestNodeY: geom.y,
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
    },
    [cancelCameraFlight, isSpacePanning, onDragStateChange, readOnly],
  );

  const handleGroupPointerDown = useCallback(
    (groupId: string, event: ReactPointerEvent<HTMLElement>) => {
      if (isSpacePanning || readOnly || event.button !== 0) return;
      const group = groupsRef.current.find((entry) => entry.id === groupId);
      if (!group) return;
      cancelCameraFlight();
      event.stopPropagation();
      const memberStarts = new Map<
        string,
        { readonly x: number; readonly y: number }
      >();
      for (const memberId of group.nodeIds ?? []) {
        const geom = geometriesRef.current.get(memberId);
        if (geom) {
          memberStarts.set(memberId, { x: geom.x, y: geom.y });
        }
      }
      dragRef.current = {
        kind: "group",
        groupId,
        latestGroupX: group.x,
        latestGroupY: group.y,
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
    },
    [cancelCameraFlight, isSpacePanning, onDragStateChange, readOnly],
  );

  const handleGroupResizePointerDown = useCallback(
    (
      groupId: string,
      isZone: boolean,
      event: ReactPointerEvent<HTMLButtonElement>,
    ) => {
      if (isSpacePanning || readOnly || event.button !== 0) return;
      const group = groupsRef.current.find((entry) => entry.id === groupId);
      if (!group) return;
      cancelCameraFlight();
      event.stopPropagation();
      dragRef.current = {
        groupId,
        isZone,
        kind: "group_resize",
        latestHeight: group.height,
        latestWidth: group.width,
        moved: false,
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startHeight: group.height,
        startWidth: group.width,
      };
      onDragStateChange(true);
      stageRef.current?.setPointerCapture?.(event.pointerId);
    },
    [cancelCameraFlight, isSpacePanning, onDragStateChange, readOnly],
  );

  const handlePortPointerDown = useCallback(
    (fromNodeId: string, event: ReactPointerEvent<HTMLButtonElement>) => {
      if (isSpacePanning || readOnly || event.button !== 0) return;
      const rect = stageRef.current?.getBoundingClientRect();
      if (!rect) return;
      cancelCameraFlight();
      event.stopPropagation();
      const world = screenToWorld(
        event.clientX - rect.left,
        event.clientY - rect.top,
        liveViewportRef.current,
      );
      dragRef.current = {
        fromNodeId,
        kind: "wire",
        pointerId: event.pointerId,
      };
      setWirePreview({
        fromNodeId,
        hoverTargetNodeId: null,
        toX: world.x,
        toY: world.y,
      });
      stageRef.current?.setPointerCapture?.(event.pointerId);
    },
    [cancelCameraFlight, isSpacePanning, liveViewportRef, readOnly],
  );

  const flushNodeDragLocal = useCallback(
    (session: Extract<StageDragSession, { readonly kind: "node" }>) => {
      setLiveNodeDrag({
        nodeId: session.nodeId,
        x: session.latestNodeX,
        y: session.latestNodeY,
      });
      updateZoneHoverFeedback(
        session.nodeId,
        session.latestNodeX,
        session.latestNodeY,
      );
    },
    [updateZoneHoverFeedback],
  );

  const handleStagePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== event.pointerId) return;

    if (session.kind === "pan") {
      const dx = event.clientX - session.startClientX;
      const dy = event.clientY - session.startClientY;
      setLiveViewport(
        {
          x: session.startViewportX + dx,
          y: session.startViewportY + dy,
          zoom: liveViewportRef.current.zoom,
        },
        "none",
      );
      return;
    }

    const activeZoom = liveViewportRef.current.zoom;

    if (session.kind === "node") {
      const dx = (event.clientX - session.startClientX) / activeZoom;
      const dy = (event.clientY - session.startClientY) / activeZoom;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
        session.moved = true;
      }
      const nextX = clampCoordinate(session.startNodeX + dx);
      const nextY = clampCoordinate(session.startNodeY + dy);
      session.latestNodeX = nextX;
      session.latestNodeY = nextY;

      // Immediate GPU transform on dragged card for zero-latency tracking.
      const nodeEl = nodeElementsRef.current.get(session.nodeId);
      if (nodeEl) {
        nodeEl.style.transform = `translate3d(${nextX}px, ${nextY}px, 0)`;
      }

      if (typeof requestAnimationFrame !== "function") {
        flushNodeDragLocal(session);
        return;
      }
      if (dragRafRef.current === null) {
        dragRafRef.current = requestAnimationFrame(() => {
          dragRafRef.current = null;
          const active = dragRef.current;
          if (active && active.kind === "node") {
            flushNodeDragLocal(active);
          }
        });
      }
      return;
    }

    if (session.kind === "group") {
      const dx = (event.clientX - session.startClientX) / activeZoom;
      const dy = (event.clientY - session.startClientY) / activeZoom;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
        session.moved = true;
      }
      const nextGroupX = clampCoordinate(session.startGroupX + dx);
      const nextGroupY = clampCoordinate(session.startGroupY + dy);
      session.latestGroupX = nextGroupX;
      session.latestGroupY = nextGroupY;

      const groupEl = stageRef.current?.querySelector<HTMLElement>(
        `[data-ops-group-id="${typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(session.groupId) : session.groupId}"]`,
      );
      if (groupEl) {
        groupEl.style.transform = `translate3d(${nextGroupX}px, ${nextGroupY}px, 0)`;
      }
      for (const [memberId, start] of session.memberStarts.entries()) {
        const memberEl = nodeElementsRef.current.get(memberId);
        if (memberEl) {
          memberEl.style.transform = `translate3d(${clampCoordinate(start.x + dx)}px, ${clampCoordinate(start.y + dy)}px, 0)`;
        }
      }

      const flushGroupLocal = () => {
        const active = dragRef.current;
        if (!active || active.kind !== "group") return;
        const deltaX = active.latestGroupX - active.startGroupX;
        const deltaY = active.latestGroupY - active.startGroupY;
        const nextMembers = new Map<
          string,
          { readonly x: number; readonly y: number }
        >();
        for (const [memberId, start] of active.memberStarts.entries()) {
          nextMembers.set(memberId, {
            x: clampCoordinate(start.x + deltaX),
            y: clampCoordinate(start.y + deltaY),
          });
        }
        setLiveGroupDrag({
          groupId: active.groupId,
          memberPositions: nextMembers,
          x: active.latestGroupX,
          y: active.latestGroupY,
        });
      };

      if (typeof requestAnimationFrame !== "function") {
        flushGroupLocal();
        return;
      }
      if (dragRafRef.current === null) {
        dragRafRef.current = requestAnimationFrame(() => {
          dragRafRef.current = null;
          flushGroupLocal();
        });
      }
      return;
    }

    if (session.kind === "group_resize") {
      const dx = (event.clientX - session.startClientX) / activeZoom;
      const dy = (event.clientY - session.startClientY) / activeZoom;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
        session.moved = true;
      }
      const minW = session.isZone
        ? OPS_CANVAS_ZONE_MIN_RESIZE_WIDTH
        : OPS_CANVAS_ORDINARY_GROUP_MIN_WIDTH;
      const minH = session.isZone
        ? OPS_CANVAS_ZONE_MIN_RESIZE_HEIGHT
        : OPS_CANVAS_ORDINARY_GROUP_MIN_HEIGHT;
      const nextWidth = roundCoord(
        clampFinite(
          session.startWidth + dx,
          minW,
          OPS_CANVAS_GROUP_MAX_SIZE,
          session.startWidth,
        ),
      );
      const nextHeight = roundCoord(
        clampFinite(
          session.startHeight + dy,
          minH,
          OPS_CANVAS_GROUP_MAX_SIZE,
          session.startHeight,
        ),
      );
      session.latestWidth = nextWidth;
      session.latestHeight = nextHeight;

      const groupEl = stageRef.current?.querySelector<HTMLElement>(
        `[data-ops-group-id="${typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(session.groupId) : session.groupId}"]`,
      );
      if (groupEl) {
        groupEl.style.width = `${nextWidth}px`;
        groupEl.style.height = `${nextHeight}px`;
      }

      if (typeof requestAnimationFrame !== "function") {
        setLiveGroupResize({
          groupId: session.groupId,
          height: nextHeight,
          width: nextWidth,
        });
        return;
      }
      if (dragRafRef.current === null) {
        dragRafRef.current = requestAnimationFrame(() => {
          dragRafRef.current = null;
          const active = dragRef.current;
          if (active && active.kind === "group_resize") {
            setLiveGroupResize({
              groupId: active.groupId,
              height: active.latestHeight,
              width: active.latestWidth,
            });
          }
        });
      }
      return;
    }

    if (session.kind === "wire") {
      pendingWirePointerRef.current = {
        clientX: event.clientX,
        clientY: event.clientY,
        fromNodeId: session.fromNodeId,
      };
      const flushWirePreview = () => {
        const pending = pendingWirePointerRef.current;
        if (!pending) return;
        const rect = stageRef.current?.getBoundingClientRect();
        if (!rect) return;
        const world = screenToWorld(
          pending.clientX - rect.left,
          pending.clientY - rect.top,
          liveViewportRef.current,
        );
        const hoverId = resolveHoverNodeId(pending.clientX, pending.clientY);
        setWirePreview({
          fromNodeId: pending.fromNodeId,
          hoverTargetNodeId: hoverId,
          toX: world.x,
          toY: world.y,
        });
      };

      if (typeof requestAnimationFrame !== "function") {
        flushWirePreview();
        return;
      }
      if (wireRafRef.current === null) {
        wireRafRef.current = requestAnimationFrame(() => {
          wireRafRef.current = null;
          flushWirePreview();
        });
      }
    }
  };

  const finishDragSession = (event: ReactPointerEvent<HTMLDivElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    dragRef.current = null;
    cancelPendingDragRaf();
    cancelPendingWireRaf();
    stageRef.current?.releasePointerCapture?.(event.pointerId);

    if (session.kind === "pan") {
      setIsPanDragging(false);
      commitLiveViewport();
      return;
    }

    if (session.kind === "node") {
      hoverFeedbackRef.current = null;
      setDragHoverZoneFeedback(null);
      setLiveNodeDrag(null);
      if (session.moved) {
        onMoveNode(session.nodeId, session.latestNodeX, session.latestNodeY);
      }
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
      setLiveGroupDrag(null);
      if (session.moved) {
        const deltaX = session.latestGroupX - session.startGroupX;
        const deltaY = session.latestGroupY - session.startGroupY;
        const nextMembers = new Map<
          string,
          { readonly x: number; readonly y: number }
        >();
        for (const [memberId, start] of session.memberStarts.entries()) {
          nextMembers.set(memberId, {
            x: clampCoordinate(start.x + deltaX),
            y: clampCoordinate(start.y + deltaY),
          });
        }
        onMoveGroup(
          session.groupId,
          session.latestGroupX,
          session.latestGroupY,
          nextMembers,
        );
      }
      onDragStateChange(false, session.moved);
      if (session.moved) {
        onMoveGroupEnd(session.groupId);
      }
      return;
    }

    if (session.kind === "group_resize") {
      setLiveGroupResize(null);
      if (session.moved) {
        onResizeGroup?.(
          session.groupId,
          session.latestWidth,
          session.latestHeight,
        );
      }
      onDragStateChange(false, session.moved);
      if (session.moved) {
        onResizeGroupEnd?.(session.groupId);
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
    cancelPendingDragRaf();
    cancelPendingWireRaf();
    stageRef.current?.releasePointerCapture?.(event.pointerId);

    if (session.kind === "pan") {
      setIsPanDragging(false);
      commitLiveViewport();
      return;
    }

    if (session.kind === "node") {
      hoverFeedbackRef.current = null;
      setDragHoverZoneFeedback(null);
      setLiveNodeDrag(null);
      const nodeEl = nodeElementsRef.current.get(session.nodeId);
      if (nodeEl) {
        nodeEl.style.transform = `translate3d(${session.startNodeX}px, ${session.startNodeY}px, 0)`;
      }
      if (session.moved) {
        onMoveNode(session.nodeId, session.startNodeX, session.startNodeY);
      }
      onDragStateChange(false, false);
      return;
    }

    if (session.kind === "group") {
      setLiveGroupDrag(null);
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

    if (session.kind === "group_resize") {
      setLiveGroupResize(null);
      const groupEl = stageRef.current?.querySelector<HTMLElement>(
        `[data-ops-group-id="${typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(session.groupId) : session.groupId}"]`,
      );
      if (groupEl) {
        groupEl.style.width = `${session.startWidth}px`;
        groupEl.style.height = `${session.startHeight}px`;
      }
      if (session.moved) {
        onResizeGroup?.(
          session.groupId,
          session.startWidth,
          session.startHeight,
        );
      }
      onDragStateChange(false, false);
      return;
    }

    if (session.kind === "wire") {
      setWirePreview(null);
    }
  };

  const wireStartGeom = wirePreview
    ? geometries.get(wirePreview.fromNodeId)
    : undefined;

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
      className={cn(
        "relative h-full min-h-0 w-full flex-1 touch-none select-none overflow-hidden bg-app-canvas",
        isPanDragging
          ? "cursor-grabbing"
          : isSpacePanning
            ? "cursor-grab"
            : undefined,
      )}
      data-ops-space-pan={isSpacePanning ? "true" : "false"}
      data-ops-zoom={viewport.zoom.toFixed(2)}
      data-testid="ops-canvas-stage"
      onPointerCancel={cancelDragSession}
      onPointerDown={handleStagePointerDown}
      onPointerMove={handleStagePointerMove}
      onPointerUp={finishDragSession}
      ref={stageRef}
    >
      <OpsCanvasDotGrid ref={gridRef} viewport={viewport} />

      <div
        className="absolute left-0 top-0 origin-top-left will-change-transform"
        data-testid="ops-canvas-world"
        ref={worldRef}
        style={{
          transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.zoom})`,
        }}
      >
        <OpsCanvasGroupLayer
          groupContextExtension={mergedGroupContextExtension}
          groups={effectiveGroups}
          onDeleteEmptyGroup={onDeleteEmptyGroup}
          onGroupPointerDown={handleGroupPointerDown}
          onGroupResizePointerDown={
            onResizeGroup ? handleGroupResizePointerDown : undefined
          }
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
            const from = effectiveGeometries.get(edge.fromNodeId)!;
            const to = effectiveGeometries.get(edge.toNodeId)!;
            const fromH = getNodeHeight(edge.fromNodeId);
            const toH = getNodeHeight(edge.toNodeId);
            const sameColumn = Math.abs(from.x - to.x) < activeCardWidth * 0.6;
            let d: string;
            if (sameColumn) {
              const topToBottom = from.y <= to.y;
              const fromX = from.x + activeCardWidth / 2;
              const fromY = topToBottom ? from.y + fromH : from.y;
              const toX = to.x + activeCardWidth / 2;
              const toY = topToBottom ? to.y : to.y + toH;
              d = buildVerticalCubicBezierPath(fromX, fromY, toX, toY);
            } else {
              const leftToRight = from.x <= to.x;
              const fromX = leftToRight ? from.x + activeCardWidth : from.x;
              const fromY = from.y + fromH / 2;
              const toX = leftToRight ? to.x : to.x + activeCardWidth;
              const toY = to.y + toH / 2;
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

            const isEdgeConnected =
              !spotlightNodeId ||
              edge.fromNodeId === spotlightNodeId ||
              edge.toNodeId === spotlightNodeId;
            const isEdgeDimmed = Boolean(spotlightNodeId) && !isEdgeConnected;

            return (
              <g
                className="transition-opacity duration-150 motion-reduce:transition-none"
                data-ops-edge-kind={edge.kind}
                data-ops-edge-spotlight={
                  spotlightNodeId
                    ? isEdgeConnected
                      ? "connected"
                      : "dimmed"
                    : "normal"
                }
                key={edge.id}
                opacity={isEdgeDimmed ? 0.16 : 1}
              >
                <path
                  d={d}
                  fill="none"
                  markerEnd={markerEnd}
                  stroke={edgeStrokeToken(edge.kind)}
                  strokeDasharray={edgeDashArray(edge.kind)}
                  strokeWidth={
                    edge.kind === "conflict" ||
                    edge.kind === "queued_after" ||
                    (Boolean(spotlightNodeId) && isEdgeConnected)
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
                wireStartGeom.y + getNodeHeight(wirePreview.fromNodeId) / 2,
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

        {renderBuiltinHandoffOverlay?.({
          cardHeight: activeCardHeight,
          cardWidth: activeCardWidth,
          compact,
          geometries: effectiveGeometries,
          measuredHeights,
          simple,
          spotlightNodeId,
          viewport,
          visibleBounds,
        })}

        {handoffWireExtension?.renderOverlay?.({
          cardHeight: activeCardHeight,
          cardWidth: activeCardWidth,
          compact,
          geometries: effectiveGeometries,
          simple,
          viewport,
        })}

        {visibleNodes.map((projected) => {
          const nodeId = projected.node.id;
          const geometry = effectiveGeometries.get(nodeId);
          if (!geometry) return null;
          const spotlightState: OpsCanvasSpotlightState = !spotlightNodeId
            ? "normal"
            : nodeId === spotlightNodeId
              ? "active"
              : connectedNodeIds?.has(nodeId)
                ? "connected"
                : "dimmed";
          return (
            <OpsCanvasNodeCard
              cancellingRuleId={cancellingRuleId}
              compact={compact}
              geometry={geometry}
              isExpandedRoom={expandedRoomNodeId === nodeId}
              isWireHoverTarget={wirePreview?.hoverTargetNodeId === nodeId}
              key={nodeId}
              memberZones={zonesByNodeId.get(nodeId)}
              onCancelQueueRule={onCancelQueueRule}
              onDragPointerDown={handleNodePointerDown}
              onHoverChange={handleNodeHoverChange}
              onInspectZoneContext={onInspectNodeContext}
              onOpenApproval={onOpenApproval}
              onPortPointerDown={handlePortPointerDown}
              onRegisterElement={handleRegisterNodeElement}
              onSelect={onSelectNode}
              onToggleRoomPreview={onToggleRoomPreview}
              projected={projected}
              readOnly={readOnly}
              selected={selectedNodeId === nodeId}
              simple={simple}
              spotlightState={spotlightState}
              tenantId={tenantId}
            />
          );
        })}
      </div>
    </div>
  );
});
