import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  OpsCanvasDotGrid,
  type OpsCanvasDotGridHandle,
} from "./ops-canvas-dot-grid";
import {
  OpsCanvasGroupLayer,
  OpsCanvasGroupResizeOverlay,
} from "./ops-canvas-group-layer";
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
  OPS_CANVAS_RESIZE_HANDLE_INSET,
  OPS_CANVAS_ZONE_MIN_RESIZE_HEIGHT,
  OPS_CANVAS_ZONE_MIN_RESIZE_WIDTH,
  clampCoordinate,
  clampFinite,
  computeVisibleWorldBounds,
  edgeCurveIntersectsWorldRect,
  roundCoord,
  screenToWorld,
} from "./ops-canvas-viewport";
import { useOpsCanvasViewportController } from "./use-ops-canvas-viewport-controller";

const CULL_OVERSCAN_PX = 160;
const CULL_INNER_MARGIN_PX = 24;

function escapeAttrSelector(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/["\\]/g, "\\$&");
}

type StageDragSession =
  | {
      readonly kind: "pan";
      readonly pointerId: number;
      readonly startClientX: number;
      readonly startClientY: number;
      lastClientX: number;
      lastClientY: number;
      readonly startViewportX: number;
      readonly startViewportY: number;
    }
  | {
      readonly kind: "node";
      readonly pointerId: number;
      readonly nodeId: string;
      readonly startWorldX: number;
      readonly startWorldY: number;
      readonly startNodeX: number;
      readonly startNodeY: number;
      latestNodeX: number;
      latestNodeY: number;
      hasPaintedFirstMove: boolean;
      lastAppliedTransform: string;
      moved: boolean;
    }
  | {
      readonly kind: "group";
      readonly pointerId: number;
      readonly groupId: string;
      readonly startWorldX: number;
      readonly startWorldY: number;
      readonly startGroupX: number;
      readonly startGroupY: number;
      readonly startGroupWidth: number;
      readonly startGroupHeight: number;
      readonly memberStarts: ReadonlyMap<
        string,
        { readonly x: number; readonly y: number }
      >;
      latestGroupX: number;
      latestGroupY: number;
      hasPaintedFirstMove: boolean;
      moved: boolean;
    }
  | {
      readonly kind: "group_resize";
      readonly pointerId: number;
      readonly groupId: string;
      readonly isZone: boolean;
      readonly startWorldX: number;
      readonly startWorldY: number;
      readonly startGroupX: number;
      readonly startGroupY: number;
      readonly startWidth: number;
      readonly startHeight: number;
      latestWidth: number;
      latestHeight: number;
      hasPaintedFirstMove: boolean;
      moved: boolean;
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

export interface OpsCanvasHandoffOverlayRenderContext {
  readonly geometries: ReadonlyMap<string, OpsCanvasNodeGeometry>;
  readonly groups: readonly OpsCanvasGroupGeometry[];
  readonly measuredHeights: ReadonlyMap<string, number>;
  readonly stageBounds: OpsCanvasWorldRect;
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
  readonly liveZoneFrames?: readonly OpsCanvasGroupGeometry[];
  readonly activeZones?: readonly OpsCanvasProjectZone[];
  readonly viewport: OpsCanvasViewport;
  readonly viewportFlightToken?: number;
  readonly viewportFlushRef?: MutableRefObject<
    | ((options?: {
        readonly wheelOnly?: boolean;
        readonly cancelFlightSilently?: boolean;
      }) => OpsCanvasViewport | null)
    | null
  >;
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
    renderedCardMetrics?: {
      readonly width: number;
      readonly height: number;
    },
  ) => { readonly x: number; readonly y: number } | null | void;
  readonly onMoveGroup: (
    groupId: string,
    groupX: number,
    groupY: number,
    memberPositions: ReadonlyMap<
      string,
      { readonly x: number; readonly y: number }
    >,
  ) => void;
  readonly onMoveGroupEnd: (
    groupId: string,
    committedMove?: {
      readonly x: number;
      readonly y: number;
      readonly memberPositions: ReadonlyMap<
        string,
        { readonly x: number; readonly y: number }
      >;
    },
  ) => ReadonlyMap<
    string,
    { readonly x: number; readonly y: number }
  > | null | void;
  readonly onResizeGroup?: (
    groupId: string,
    width: number,
    height: number,
  ) => void;
  readonly onResizeGroupEnd?: (
    groupId: string,
    committedSize?: { readonly width: number; readonly height: number },
  ) => void;
  readonly onKeyboardResizeGroup?: (
    groupId: string,
    width: number,
    height: number,
  ) => void;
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
  liveZoneFrames,
  onCancelQueueRule,
  onCompleteWire,
  onDeleteEmptyGroup,
  onDragStateChange,
  onInspectNodeContext,
  onKeyboardResizeGroup,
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
  viewportFlushRef,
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

  const [stageSize, setStageSize] = useState<OpsCanvasStageSize>(
    OPS_CANVAS_DEFAULT_STAGE_SIZE,
  );
  const stageSizeRef = useRef<OpsCanvasStageSize>(
    OPS_CANVAS_DEFAULT_STAGE_SIZE,
  );
  const [wirePreview, setWirePreview] = useState<OpsCanvasWirePreview | null>(
    null,
  );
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
  const [liveCullViewport, setLiveCullViewport] =
    useState<OpsCanvasViewport | null>(null);
  const lastCulledWorldRectRef = useRef<OpsCanvasWorldRect | null>(null);

  const handleCommitViewport = useCallback(
    (nextViewport: OpsCanvasViewport) => {
      lastCulledWorldRectRef.current = computeVisibleWorldBounds(
        nextViewport,
        stageSizeRef.current,
        CULL_OVERSCAN_PX,
      );
      setLiveCullViewport((current) => (current === null ? current : null));
      onViewportChange(nextViewport);
    },
    [onViewportChange],
  );

  // Trigger immediate stage-local reculling whenever the live world-space
  // viewport exits the previously culled safe overscan rect (covers any pan
  // distance or zoom-out delta without blind spots).
  const handleLiveViewportSample = useCallback((liveVp: OpsCanvasViewport) => {
    const safeRect = lastCulledWorldRectRef.current;
    const innerRect = computeVisibleWorldBounds(
      liveVp,
      stageSizeRef.current,
      CULL_INNER_MARGIN_PX,
    );
    if (
      !safeRect ||
      innerRect.minX < safeRect.minX ||
      innerRect.maxX > safeRect.maxX ||
      innerRect.minY < safeRect.minY ||
      innerRect.maxY > safeRect.maxY
    ) {
      lastCulledWorldRectRef.current = computeVisibleWorldBounds(
        liveVp,
        stageSizeRef.current,
        CULL_OVERSCAN_PX,
      );
      setLiveCullViewport(liveVp);
    }
  }, []);

  const viewportController = useOpsCanvasViewportController({
    flightToken: viewportFlightToken,
    gridRef,
    onCommitViewport: handleCommitViewport,
    onLiveViewportSample: handleLiveViewportSample,
    reducedMotion,
    stageRef,
    viewport,
    worldRef,
  });

  const {
    commitLiveViewport,
    compact,
    flushPendingViewportCommit,
    isSpacePanning,
    liveViewportRef,
    setLiveViewport,
  } = viewportController;

  // Keep refs to frequently-read props so drag/pointer callbacks stay stable.
  const geometriesRef = useRef(geometries);
  const groupsRef = useRef(groups);
  const activeZonesRef = useRef(activeZones);
  const projectedByIdRef = useRef(new Map<string, OpsCanvasProjectedNode>());
  const rejectedSecondaryPointerIdsRef = useRef(new Set<number>());

  useLayoutEffect(() => {
    geometriesRef.current = geometries;
    groupsRef.current = groups;
    activeZonesRef.current = activeZones;
    stageSizeRef.current = stageSize;
    lastCulledWorldRectRef.current = computeVisibleWorldBounds(
      liveCullViewport ?? viewport,
      stageSize,
      CULL_OVERSCAN_PX,
    );
  }, [activeZones, geometries, groups, liveCullViewport, stageSize, viewport]);

  // P2-04: Expose synchronous live viewport flush to parent HUD actions
  // (e.g. New Group clicked during wheel debounce) without mutating refs during render.
  // Returns `null` when no uncommitted local gesture is pending so remote SSE
  // viewport updates are never overwritten by a stale ref read.
  useLayoutEffect(() => {
    if (!viewportFlushRef) return undefined;
    viewportFlushRef.current = (options) => flushPendingViewportCommit(options);
    return () => {
      viewportFlushRef.current = null;
    };
  }, [flushPendingViewportCommit, viewportFlushRef]);

  const projectedNodeIdSet = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of projectedNodes) {
      if (entry?.node && typeof entry.node.id === "string") {
        ids.add(entry.node.id);
      }
    }
    return ids;
  }, [projectedNodes]);

  useEffect(() => {
    const map = new Map<string, OpsCanvasProjectedNode>();
    for (const entry of projectedNodes) {
      if (entry?.node && typeof entry.node.id === "string") {
        map.set(entry.node.id, entry);
      }
    }
    projectedByIdRef.current = map;
  }, [projectedNodes]);

  // Evict stale measured heights when nodes leave the snapshot so long-lived
  // sessions with rotating tasks keep cache size bounded.
  useEffect(() => {
    setMeasuredHeights((current) => {
      if (current.size === 0) return current;
      let changed = false;
      for (const id of current.keys()) {
        if (!projectedNodeIdSet.has(id)) {
          changed = true;
          break;
        }
      }
      if (!changed) return current;
      const next = new Map<string, number>();
      for (const [id, height] of current.entries()) {
        if (projectedNodeIdSet.has(id)) {
          next.set(id, height);
        }
      }
      return next;
    });
  }, [projectedNodeIdSet]);

  const handleRegisterNodeElement = useCallback(
    (nodeId: string, el: HTMLElement | null) => {
      const prev = nodeElementsRef.current.get(nodeId);
      if (prev && prev !== el) {
        nodeElementsRef.current.delete(nodeId);
      }
      if (!el) {
        // Clear raw hover state when a hovered card unmounts (e.g. removed by SSE)
        // so re-adding that same ID later never revives a stale spotlight.
        setHoveredNodeId((current) => (current === nodeId ? null : current));
      }
      if (el) {
        nodeElementsRef.current.set(nodeId, el);
        // If a previously culled card mounts mid-drag (e.g. a group member
        // pulled into view), immediately apply the active imperative offset so
        // the newly mounted card stays in lockstep with its edges.
        const activeSession = dragRef.current;
        if (activeSession?.kind === "group") {
          const start = activeSession.memberStarts.get(nodeId);
          if (start) {
            const dx = activeSession.latestGroupX - activeSession.startGroupX;
            const dy = activeSession.latestGroupY - activeSession.startGroupY;
            el.style.transform = `translate3d(${clampCoordinate(start.x + dx)}px, ${clampCoordinate(start.y + dy)}px, 0)`;
          }
        } else if (
          activeSession?.kind === "node" &&
          activeSession.nodeId === nodeId
        ) {
          el.style.transform = `translate3d(${activeSession.latestNodeX}px, ${activeSession.latestNodeY}px, 0)`;
        }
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

  const effectiveHoveredNodeId =
    hoveredNodeId && projectedNodeIdSet.has(hoveredNodeId)
      ? hoveredNodeId
      : null;

  const effectiveSelectedNodeId =
    selectedNodeId && projectedNodeIdSet.has(selectedNodeId)
      ? selectedNodeId
      : null;

  const pinnedIds = useMemo(() => {
    const pinned = new Set<string>();
    if (effectiveSelectedNodeId) pinned.add(effectiveSelectedNodeId);
    if (expandedRoomNodeId) pinned.add(expandedRoomNodeId);
    if (effectiveHoveredNodeId) pinned.add(effectiveHoveredNodeId);
    if (wirePreview?.fromNodeId) pinned.add(wirePreview.fromNodeId);
    if (wirePreview?.hoverTargetNodeId) {
      pinned.add(wirePreview.hoverTargetNodeId);
    }
    return pinned;
  }, [
    effectiveHoveredNodeId,
    effectiveSelectedNodeId,
    expandedRoomNodeId,
    wirePreview?.fromNodeId,
    wirePreview?.hoverTargetNodeId,
  ]);

  const activeCullViewport = liveCullViewport ?? viewport;

  const stageBounds = useMemo(
    () => computeVisibleWorldBounds(activeCullViewport, stageSize, 0),
    [activeCullViewport, stageSize],
  );

  const visibleBounds = useMemo(
    () =>
      computeVisibleWorldBounds(
        activeCullViewport,
        stageSize,
        CULL_OVERSCAN_PX,
      ),
    [activeCullViewport, stageSize],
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

  // R4-15: Render live rebased zone frames (even during active node drag) so
  // mid-drag SSE zone expansions visually align with the join highlight indicator.
  const baseGroups = liveZoneFrames ?? groups;
  const effectiveGroups = useMemo(() => {
    if (!liveGroupDrag && !liveGroupResize) return baseGroups;
    return baseGroups.map((group) => {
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
  }, [baseGroups, liveGroupDrag, liveGroupResize]);

  // R4-16: Keep non-dragged card DOM transforms aligned with authoritative React
  // geometries (e.g. when an async leave-only drop rejection restores coordinates).
  useLayoutEffect(() => {
    if (liveNodeDrag || liveGroupDrag) return;
    for (const [nodeId, el] of nodeElementsRef.current.entries()) {
      const geom = geometries.get(nodeId);
      if (!geom) continue;
      const expected = `translate3d(${geom.x}px, ${geom.y}px, 0)`;
      if (el.style.transform !== expected) {
        el.style.transform = expected;
      }
    }
  }, [geometries, liveGroupDrag, liveNodeDrag]);

  // P2-06: Use a conservative initial height for unmeasured detail cards so newly
  // arrived tall SSE cards (e.g. 240px at 2x zoom) stay mounted until ResizeObserver runs.
  const resolveNodeCardCullBoundsSize = useCallback(
    (nodeId: string) => {
      if (compact) {
        return { height: OPS_CANVAS_COMPACT_HEIGHT, width: activeCardWidth };
      }
      const measured = measuredHeights.get(nodeId);
      if (measured !== undefined) {
        return { height: measured, width: activeCardWidth };
      }
      const modelHeight = effectiveGeometries.get(nodeId)?.height ?? 0;
      return {
        height: Math.max(OPS_CANVAS_DETAIL_HEIGHT, modelHeight, 280),
        width: activeCardWidth,
      };
    },
    [activeCardWidth, compact, effectiveGeometries, measuredHeights],
  );

  const visibleNodes = useMemo(
    () =>
      cullVisibleNodes(
        projectedNodes,
        effectiveGeometries,
        activeCullViewport,
        stageSize,
        pinnedIds,
        resolveNodeCardCullBoundsSize,
        CULL_OVERSCAN_PX,
      ),
    [
      activeCullViewport,
      effectiveGeometries,
      pinnedIds,
      projectedNodes,
      resolveNodeCardCullBoundsSize,
      stageSize,
    ],
  );

  // Reactive zone membership hover preview derived directly from live drag
  // coordinates, rendered density, measured outer box height, and live rebased
  // zone frames (P1-01) so mid-drag zoom/height/SSE zone expansions update
  // preview identically to drop commit.
  const previewZoneFrames = liveZoneFrames ?? effectiveGroups;
  const dragHoverZoneFeedback =
    useMemo<OpsCanvasZoneDragFeedback | null>(() => {
      if (!liveNodeDrag || !activeZones || activeZones.length === 0) {
        return null;
      }
      const draggedEntry = projectedNodes.find(
        (entry) => entry?.node?.id === liveNodeDrag.nodeId,
      );
      if (!draggedEntry || !nodeToZoneMember(draggedEntry.node)) {
        return null;
      }
      const diff = computeNodeZoneMembershipDiff(
        draggedEntry.node,
        {
          x: liveNodeDrag.x + activeCardWidth / 2,
          y: liveNodeDrag.y + getNodeHeight(liveNodeDrag.nodeId) / 2,
        },
        activeZones,
        previewZoneFrames,
      );
      if (diff.enteredZoneIds.length === 0 && diff.leftZoneIds.length === 0) {
        return null;
      }
      return {
        enteredZoneIds: diff.enteredZoneIds,
        leftZoneIds: diff.leftZoneIds,
        nodeId: liveNodeDrag.nodeId,
      };
    }, [
      activeCardWidth,
      activeZones,
      getNodeHeight,
      liveNodeDrag,
      previewZoneFrames,
      projectedNodes,
    ]);

  const visibleNodeIdKey = useMemo(
    () => visibleNodes.map((entry) => entry.node.id).join("\0"),
    [visibleNodes],
  );

  // Measure rendered card outer border-box heights via one shared ResizeObserver
  // so SVG edges and handoff wires anchor to exact vertical midpoints on tall cards.
  useEffect(() => {
    if (compact || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver((entries) => {
      setMeasuredHeights((current) => {
        let next: Map<string, number> | null = null;
        for (const entry of entries) {
          const el = entry.target as HTMLElement;
          const nodeId = el.dataset.opsNodeId;
          if (!nodeId || el.dataset.opsNodeTier === "compact") continue;
          const borderBoxBlock = Array.isArray(entry.borderBoxSize)
            ? entry.borderBoxSize[0]?.blockSize
            : (entry.borderBoxSize as unknown as ResizeObserverSize | undefined)
                ?.blockSize;
          const rawHeight =
            typeof borderBoxBlock === "number" && borderBoxBlock > 0
              ? borderBoxBlock
              : el.offsetHeight;
          const h = Math.round(rawHeight);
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
    for (const el of nodeElementsRef.current.values()) {
      observer.observe(el);
    }
    return () => {
      observer.disconnect();
    };
  }, [compact, visibleNodeIdKey]);

  const visibleEdges = useMemo(
    () =>
      edges.filter((edge) => {
        if (edge.kind === "handoff_wire") return false;
        const from = effectiveGeometries.get(edge.fromNodeId);
        const to = effectiveGeometries.get(edge.toNodeId);
        if (!from || !to) return false;
        const fromH = getNodeHeight(edge.fromNodeId);
        const toH = getNodeHeight(edge.toNodeId);
        const sameColumn = Math.abs(from.x - to.x) < activeCardWidth * 0.6;
        let fromX: number;
        let fromY: number;
        let toX: number;
        let toY: number;
        if (sameColumn) {
          const topToBottom = from.y <= to.y;
          fromX = from.x + activeCardWidth / 2;
          fromY = topToBottom ? from.y + fromH : from.y;
          toX = to.x + activeCardWidth / 2;
          toY = topToBottom ? to.y : to.y + toH;
        } else {
          const leftToRight = from.x <= to.x;
          fromX = leftToRight ? from.x + activeCardWidth : from.x;
          fromY = from.y + fromH / 2;
          toX = leftToRight ? to.x : to.x + activeCardWidth;
          toY = to.y + toH / 2;
        }
        return edgeCurveIntersectsWorldRect(
          fromX,
          fromY,
          toX,
          toY,
          sameColumn,
          visibleBounds,
        );
      }),
    [activeCardWidth, edges, effectiveGeometries, getNodeHeight, visibleBounds],
  );

  // Precompute per-node zone arrays once so stationary cards keep referentially
  // stable `memberZones` props across drags and zooms.
  const zonesByNodeId = useMemo(() => {
    const map = new Map<string, readonly OpsCanvasProjectZone[]>();
    if (!activeZones || activeZones.length === 0) return map;
    for (const entry of projectedNodes) {
      if (!entry?.node || typeof entry.node.id !== "string") continue;
      const matched = getZonesForNode(activeZones, entry.node);
      if (matched.length > 0) {
        map.set(entry.node.id, matched);
      }
    }
    return map;
  }, [activeZones, projectedNodes]);

  // Connected-edge & node spotlight driven by hovered or selected node.
  const spotlightNodeId = effectiveHoveredNodeId ?? effectiveSelectedNodeId;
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
      const rect = stageRef.current?.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        if (
          clientX < rect.left ||
          clientX > rect.right ||
          clientY < rect.top ||
          clientY > rect.bottom
        ) {
          return null;
        }
      }
      if (typeof document.elementsFromPoint === "function") {
        const elements = document.elementsFromPoint(clientX, clientY);
        for (const el of elements) {
          const nodeEl = el.closest<HTMLElement>("[data-ops-node-id]");
          if (nodeEl?.dataset.opsNodeId) {
            return nodeEl.dataset.opsNodeId;
          }
        }
        return null;
      }
      if (!rect) return null;
      const world = screenToWorld(
        clientX - rect.left,
        clientY - rect.top,
        liveViewportRef.current,
      );
      for (const entry of visibleNodes) {
        const nodeId = entry.node.id;
        const geom = geometriesRef.current.get(nodeId);
        if (!geom) continue;
        const h = getNodeHeight(nodeId);
        if (
          world.x >= geom.x &&
          world.x <= geom.x + activeCardWidth &&
          world.y >= geom.y &&
          world.y <= geom.y + h
        ) {
          return nodeId;
        }
      }
      return null;
    },
    [activeCardWidth, getNodeHeight, liveViewportRef, visibleNodes],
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

  const getPointerWorldPoint = useCallback(
    (clientX: number, clientY: number) => {
      const rect = stageRef.current?.getBoundingClientRect();
      const left = rect?.left ?? 0;
      const top = rect?.top ?? 0;
      return screenToWorld(
        clientX - left,
        clientY - top,
        liveViewportRef.current,
      );
    },
    [liveViewportRef],
  );

  const applyGroupHandleTransform = useCallback(
    (groupId: string, x: number, y: number, width: number, height: number) => {
      const handleEl = stageRef.current?.querySelector<HTMLElement>(
        `[data-ops-group-resize="${escapeAttrSelector(groupId)}"]`,
      );
      if (handleEl) {
        handleEl.style.transform = `translate3d(${x + width - OPS_CANVAS_RESIZE_HANDLE_INSET}px, ${y + height - OPS_CANVAS_RESIZE_HANDLE_INSET}px, 0)`;
      }
    },
    [],
  );

  const restoreImperativeSessionDom = useCallback(
    (session: StageDragSession) => {
      if (session.kind === "node") {
        const nodeEl = nodeElementsRef.current.get(session.nodeId);
        if (nodeEl) {
          nodeEl.style.transform = `translate3d(${session.startNodeX}px, ${session.startNodeY}px, 0)`;
        }
        return;
      }
      if (session.kind === "group") {
        const groupEl = stageRef.current?.querySelector<HTMLElement>(
          `[data-ops-group-id="${escapeAttrSelector(session.groupId)}"]`,
        );
        if (groupEl) {
          groupEl.style.transform = `translate3d(${session.startGroupX}px, ${session.startGroupY}px, 0)`;
        }
        applyGroupHandleTransform(
          session.groupId,
          session.startGroupX,
          session.startGroupY,
          session.startGroupWidth,
          session.startGroupHeight,
        );
        for (const [memberId, start] of session.memberStarts.entries()) {
          const memberEl = nodeElementsRef.current.get(memberId);
          if (memberEl) {
            memberEl.style.transform = `translate3d(${start.x}px, ${start.y}px, 0)`;
          }
        }
        return;
      }
      if (session.kind === "group_resize") {
        const groupEl = stageRef.current?.querySelector<HTMLElement>(
          `[data-ops-group-id="${escapeAttrSelector(session.groupId)}"]`,
        );
        if (groupEl) {
          groupEl.style.width = `${session.startWidth}px`;
          groupEl.style.height = `${session.startHeight}px`;
        }
        applyGroupHandleTransform(
          session.groupId,
          session.startGroupX,
          session.startGroupY,
          session.startWidth,
          session.startHeight,
        );
      }
    },
    [applyGroupHandleTransform],
  );

  const releaseCaptureSafely = useCallback((pointerId: number) => {
    const stageEl = stageRef.current;
    if (!stageEl || typeof stageEl.releasePointerCapture !== "function") {
      return;
    }
    try {
      if (
        typeof stageEl.hasPointerCapture !== "function" ||
        stageEl.hasPointerCapture(pointerId)
      ) {
        stageEl.releasePointerCapture(pointerId);
      }
    } catch {
      // Ignore synthetic PointerEvents without active capture.
    }
  }, []);

  /**
   * Idempotent pure-cancel path wired to `pointercancel`, `lostpointercapture`,
   * `window.blur`, and component unmount. Always restores imperative DOM writes,
   * clears stale hover spotlight, and releases drag locks without saving.
   */
  const abortActiveSession = useCallback(
    (expectedPointerId?: number) => {
      const session = dragRef.current;
      if (!session) return;
      if (
        expectedPointerId !== undefined &&
        session.pointerId !== expectedPointerId
      ) {
        return;
      }
      dragRef.current = null;
      rejectedSecondaryPointerIdsRef.current.clear();
      cancelPendingDragRaf();
      cancelPendingWireRaf();
      releaseCaptureSafely(session.pointerId);
      setHoveredNodeId(null);

      if (session.kind === "pan") {
        setIsPanDragging(false);
        commitLiveViewport();
        return;
      }

      restoreImperativeSessionDom(session);

      if (session.kind === "node") {
        setLiveNodeDrag(null);
        onDragStateChange(false, false);
        return;
      }

      if (session.kind === "group") {
        setLiveGroupDrag(null);
        onDragStateChange(false, false);
        return;
      }

      if (session.kind === "group_resize") {
        setLiveGroupResize(null);
        onDragStateChange(false, false);
        return;
      }

      if (session.kind === "wire") {
        setWirePreview(null);
      }
    },
    [
      cancelPendingDragRaf,
      cancelPendingWireRaf,
      commitLiveViewport,
      onDragStateChange,
      releaseCaptureSafely,
      restoreImperativeSessionDom,
    ],
  );

  const abortActiveSessionRef = useRef(abortActiveSession);
  useLayoutEffect(() => {
    abortActiveSessionRef.current = abortActiveSession;
  }, [abortActiveSession]);

  useEffect(() => {
    const handleWindowBlur = () => {
      abortActiveSessionRef.current();
    };
    const handleVisibilityChange = () => {
      if (document.hidden || document.visibilityState === "hidden") {
        abortActiveSessionRef.current();
      }
    };
    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (dragRef.current) {
          abortActiveSessionRef.current();
        }
        setHoveredNodeId(null);
      }
    };
    window.addEventListener("blur", handleWindowBlur);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("keydown", handleWindowKeyDown);
    return () => {
      window.removeEventListener("blur", handleWindowBlur);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("keydown", handleWindowKeyDown);
      abortActiveSessionRef.current();
    };
  }, []);

  const startPanSession = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (dragRef.current) return;
      flushPendingViewportCommit();
      const vp = liveViewportRef.current;
      dragRef.current = {
        kind: "pan",
        lastClientX: event.clientX,
        lastClientY: event.clientY,
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startViewportX: vp.x,
        startViewportY: vp.y,
      };
      setIsPanDragging(true);
      stageRef.current?.setPointerCapture?.(event.pointerId);
    },
    [flushPendingViewportCommit, liveViewportRef],
  );

  // Capture-phase ownership & hand-pan interception:
  // 1) Rejects secondary pointers while another pointer owns an active session
  //    so child card handlers can never fire `onSelect()` mid-drag.
  // 2) Routes Space+drag and middle-mouse drag to hand-pan before child controls.
  const handleStagePointerDownCapture = (
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (dragRef.current && dragRef.current.pointerId !== event.pointerId) {
      rejectedSecondaryPointerIdsRef.current.add(event.pointerId);
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    rejectedSecondaryPointerIdsRef.current.clear();
    if (event.button === 1 || (isSpacePanning && event.button === 0)) {
      if (dragRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      startPanSession(event);
    }
  };

  // R4-18: Clear rejected secondary pointer IDs on cancel so cancelled pointer
  // sequences never leak suppression to subsequent clicks.
  const handleStagePointerCancelCapture = (
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (rejectedSecondaryPointerIdsRef.current.has(event.pointerId)) {
      rejectedSecondaryPointerIdsRef.current.delete(event.pointerId);
    }
  };

  // P2-07 & R4-18: Suppress pointer click activation from rejected secondary
  // pointers without ever swallowing keyboard/assistive activations (`detail === 0`).
  const handleStageClickCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.detail === 0) {
      return;
    }
    if (
      dragRef.current !== null ||
      rejectedSecondaryPointerIdsRef.current.size > 0
    ) {
      rejectedSecondaryPointerIdsRef.current.clear();
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const handleStagePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current) return;
    if (event.button === 1 || (isSpacePanning && event.button === 0)) {
      event.preventDefault();
      startPanSession(event);
      return;
    }
    if (event.button !== 0) return;
    if (
      (event.target as HTMLElement | null)?.closest(
        "[data-ops-node-id], [data-ops-group-id], [data-ops-group-resize], [data-ops-wire-id], button, a, input",
      )
    ) {
      return;
    }
    setHoveredNodeId(null);
    onSelectNode(null);
    startPanSession(event);
  };

  const handleNodePointerDown = useCallback(
    (nodeId: string, event: ReactPointerEvent<HTMLElement>) => {
      if (dragRef.current || isSpacePanning || readOnly || event.button !== 0) {
        return;
      }
      const geom = geometriesRef.current.get(nodeId);
      if (!geom) return;
      flushPendingViewportCommit();
      event.stopPropagation();
      const startWorld = getPointerWorldPoint(event.clientX, event.clientY);
      dragRef.current = {
        hasPaintedFirstMove: false,
        kind: "node",
        lastAppliedTransform: `translate3d(${geom.x}px, ${geom.y}px, 0)`,
        latestNodeX: geom.x,
        latestNodeY: geom.y,
        moved: false,
        nodeId,
        pointerId: event.pointerId,
        startNodeX: geom.x,
        startNodeY: geom.y,
        startWorldX: startWorld.x,
        startWorldY: startWorld.y,
      };
      onDragStateChange(true);
      stageRef.current?.setPointerCapture?.(event.pointerId);
    },
    [
      flushPendingViewportCommit,
      getPointerWorldPoint,
      isSpacePanning,
      onDragStateChange,
      readOnly,
    ],
  );

  const handleGroupPointerDown = useCallback(
    (groupId: string, event: ReactPointerEvent<HTMLElement>) => {
      if (dragRef.current || isSpacePanning || readOnly || event.button !== 0) {
        return;
      }
      const group = groupsRef.current.find((entry) => entry.id === groupId);
      if (!group) return;
      flushPendingViewportCommit();
      event.stopPropagation();
      const startWorld = getPointerWorldPoint(event.clientX, event.clientY);
      const memberStarts = new Map<
        string,
        { readonly x: number; readonly y: number }
      >();
      const rawMembers = Array.isArray(group.nodeIds) ? group.nodeIds : [];
      for (const memberId of rawMembers) {
        if (typeof memberId !== "string") continue;
        const geom = geometriesRef.current.get(memberId);
        if (geom) {
          memberStarts.set(memberId, { x: geom.x, y: geom.y });
        }
      }
      dragRef.current = {
        groupId,
        hasPaintedFirstMove: false,
        kind: "group",
        latestGroupX: group.x,
        latestGroupY: group.y,
        memberStarts,
        moved: false,
        pointerId: event.pointerId,
        startGroupHeight: group.height,
        startGroupWidth: group.width,
        startGroupX: group.x,
        startGroupY: group.y,
        startWorldX: startWorld.x,
        startWorldY: startWorld.y,
      };
      onDragStateChange(true);
      stageRef.current?.setPointerCapture?.(event.pointerId);
    },
    [
      flushPendingViewportCommit,
      getPointerWorldPoint,
      isSpacePanning,
      onDragStateChange,
      readOnly,
    ],
  );

  const handleGroupResizePointerDown = useCallback(
    (
      groupId: string,
      isZone: boolean,
      event: ReactPointerEvent<HTMLButtonElement>,
    ) => {
      if (dragRef.current || isSpacePanning || readOnly || event.button !== 0) {
        return;
      }
      const group = groupsRef.current.find((entry) => entry.id === groupId);
      if (!group) return;
      flushPendingViewportCommit();
      event.stopPropagation();
      const startWorld = getPointerWorldPoint(event.clientX, event.clientY);
      dragRef.current = {
        groupId,
        hasPaintedFirstMove: false,
        isZone,
        kind: "group_resize",
        latestHeight: group.height,
        latestWidth: group.width,
        moved: false,
        pointerId: event.pointerId,
        startGroupX: group.x,
        startGroupY: group.y,
        startHeight: group.height,
        startWidth: group.width,
        startWorldX: startWorld.x,
        startWorldY: startWorld.y,
      };
      onDragStateChange(true);
      stageRef.current?.setPointerCapture?.(event.pointerId);
    },
    [
      flushPendingViewportCommit,
      getPointerWorldPoint,
      isSpacePanning,
      onDragStateChange,
      readOnly,
    ],
  );

  const handlePortPointerDown = useCallback(
    (fromNodeId: string, event: ReactPointerEvent<HTMLButtonElement>) => {
      if (dragRef.current || isSpacePanning || readOnly || event.button !== 0) {
        return;
      }
      const rect = stageRef.current?.getBoundingClientRect();
      if (!rect) return;
      flushPendingViewportCommit();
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
    [flushPendingViewportCommit, isSpacePanning, liveViewportRef, readOnly],
  );

  const handleGuardedKeyboardResizeGroup = useCallback(
    (groupId: string, width: number, height: number) => {
      if (dragRef.current) return;
      flushPendingViewportCommit();
      onKeyboardResizeGroup?.(groupId, width, height);
    },
    [flushPendingViewportCommit, onKeyboardResizeGroup],
  );

  const flushNodeDragLocal = useCallback(
    (session: Extract<StageDragSession, { readonly kind: "node" }>) => {
      const nodeEl = nodeElementsRef.current.get(session.nodeId);
      const nextTransform = `translate3d(${session.latestNodeX}px, ${session.latestNodeY}px, 0)`;
      if (nodeEl && session.lastAppliedTransform !== nextTransform) {
        session.lastAppliedTransform = nextTransform;
        nodeEl.style.transform = nextTransform;
      }
      setLiveNodeDrag({
        nodeId: session.nodeId,
        x: session.latestNodeX,
        y: session.latestNodeY,
      });
    },
    [],
  );

  const handleStagePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== event.pointerId) return;

    if (session.kind === "pan") {
      // P2-05: Apply incremental pointer deltas onto liveViewportRef so pinching
      // mid-pan preserves the anchor-adjusted camera translation without jumping back.
      const dx = event.clientX - session.lastClientX;
      const dy = event.clientY - session.lastClientY;
      session.lastClientX = event.clientX;
      session.lastClientY = event.clientY;
      const currentVp = liveViewportRef.current;
      setLiveViewport(
        {
          x: currentVp.x + dx,
          y: currentVp.y + dy,
          zoom: currentVp.zoom,
        },
        "none",
      );
      return;
    }

    if (session.kind === "node") {
      const world = getPointerWorldPoint(event.clientX, event.clientY);
      const dx = world.x - session.startWorldX;
      const dy = world.y - session.startWorldY;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
        session.moved = true;
      }
      const nextX = clampCoordinate(session.startNodeX + dx);
      const nextY = clampCoordinate(session.startNodeY + dy);
      session.latestNodeX = nextX;
      session.latestNodeY = nextY;

      // Paint first move synchronously for immediate tactile response; coalesce
      // subsequent high-frequency pointermove events to one write per rAF frame.
      if (!session.hasPaintedFirstMove) {
        session.hasPaintedFirstMove = true;
        const nodeEl = nodeElementsRef.current.get(session.nodeId);
        const nextTransform = `translate3d(${nextX}px, ${nextY}px, 0)`;
        if (nodeEl && session.lastAppliedTransform !== nextTransform) {
          session.lastAppliedTransform = nextTransform;
          nodeEl.style.transform = nextTransform;
        }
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
      const world = getPointerWorldPoint(event.clientX, event.clientY);
      const dx = world.x - session.startWorldX;
      const dy = world.y - session.startWorldY;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
        session.moved = true;
      }
      const nextGroupX = clampCoordinate(session.startGroupX + dx);
      const nextGroupY = clampCoordinate(session.startGroupY + dy);
      session.latestGroupX = nextGroupX;
      session.latestGroupY = nextGroupY;

      const paintGroupDom = (
        active: Extract<StageDragSession, { readonly kind: "group" }>,
      ) => {
        const deltaX = active.latestGroupX - active.startGroupX;
        const deltaY = active.latestGroupY - active.startGroupY;
        const groupEl = stageRef.current?.querySelector<HTMLElement>(
          `[data-ops-group-id="${escapeAttrSelector(active.groupId)}"]`,
        );
        if (groupEl) {
          groupEl.style.transform = `translate3d(${active.latestGroupX}px, ${active.latestGroupY}px, 0)`;
        }
        applyGroupHandleTransform(
          active.groupId,
          active.latestGroupX,
          active.latestGroupY,
          active.startGroupWidth,
          active.startGroupHeight,
        );
        for (const [memberId, start] of active.memberStarts.entries()) {
          const memberEl = nodeElementsRef.current.get(memberId);
          if (memberEl) {
            memberEl.style.transform = `translate3d(${clampCoordinate(start.x + deltaX)}px, ${clampCoordinate(start.y + deltaY)}px, 0)`;
          }
        }
      };

      if (!session.hasPaintedFirstMove) {
        session.hasPaintedFirstMove = true;
        paintGroupDom(session);
      }

      const flushGroupLocal = () => {
        const active = dragRef.current;
        if (!active || active.kind !== "group") return;
        paintGroupDom(active);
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
      const world = getPointerWorldPoint(event.clientX, event.clientY);
      const dx = world.x - session.startWorldX;
      const dy = world.y - session.startWorldY;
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

      const paintResizeDom = (
        active: Extract<StageDragSession, { readonly kind: "group_resize" }>,
      ) => {
        const groupEl = stageRef.current?.querySelector<HTMLElement>(
          `[data-ops-group-id="${escapeAttrSelector(active.groupId)}"]`,
        );
        if (groupEl) {
          groupEl.style.width = `${active.latestWidth}px`;
          groupEl.style.height = `${active.latestHeight}px`;
        }
        applyGroupHandleTransform(
          active.groupId,
          active.startGroupX,
          active.startGroupY,
          active.latestWidth,
          active.latestHeight,
        );
      };

      if (!session.hasPaintedFirstMove) {
        session.hasPaintedFirstMove = true;
        paintResizeDom(session);
      }

      if (typeof requestAnimationFrame !== "function") {
        paintResizeDom(session);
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
            paintResizeDom(active);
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
    releaseCaptureSafely(event.pointerId);

    if (session.kind === "pan") {
      setIsPanDragging(false);
      setHoveredNodeId(null);
      commitLiveViewport();
      return;
    }

    if (session.kind === "node") {
      setLiveNodeDrag(null);
      setHoveredNodeId(null);
      flushPendingViewportCommit();
      const hasNetChange =
        session.latestNodeX !== session.startNodeX ||
        session.latestNodeY !== session.startNodeY;
      if (session.moved && hasNetChange) {
        const nodeEl = nodeElementsRef.current.get(session.nodeId);
        if (nodeEl) {
          nodeEl.style.transform = `translate3d(${session.latestNodeX}px, ${session.latestNodeY}px, 0)`;
        }
        onMoveNode(session.nodeId, session.latestNodeX, session.latestNodeY);
        onDragStateChange(false, true);
        const authoritativePos = onMoveNodeEnd(
          session.nodeId,
          { x: session.startNodeX, y: session.startNodeY },
          { height: getNodeHeight(session.nodeId), width: activeCardWidth },
        );
        if (nodeEl) {
          if (authoritativePos === null) {
            nodeEl.style.transform = `translate3d(${session.startNodeX}px, ${session.startNodeY}px, 0)`;
          } else if (authoritativePos) {
            nodeEl.style.transform = `translate3d(${authoritativePos.x}px, ${authoritativePos.y}px, 0)`;
          }
        }
      } else {
        restoreImperativeSessionDom(session);
        onDragStateChange(false, false);
      }
      return;
    }

    if (session.kind === "group") {
      setLiveGroupDrag(null);
      setHoveredNodeId(null);
      flushPendingViewportCommit();
      const hasNetChange =
        session.latestGroupX !== session.startGroupX ||
        session.latestGroupY !== session.startGroupY;
      if (session.moved && hasNetChange) {
        const deltaX = session.latestGroupX - session.startGroupX;
        const deltaY = session.latestGroupY - session.startGroupY;
        const nextMembers = new Map<
          string,
          { readonly x: number; readonly y: number }
        >();
        const groupEl = stageRef.current?.querySelector<HTMLElement>(
          `[data-ops-group-id="${escapeAttrSelector(session.groupId)}"]`,
        );
        if (groupEl) {
          groupEl.style.transform = `translate3d(${session.latestGroupX}px, ${session.latestGroupY}px, 0)`;
        }
        applyGroupHandleTransform(
          session.groupId,
          session.latestGroupX,
          session.latestGroupY,
          session.startGroupWidth,
          session.startGroupHeight,
        );
        for (const [memberId, start] of session.memberStarts.entries()) {
          const mx = clampCoordinate(start.x + deltaX);
          const my = clampCoordinate(start.y + deltaY);
          nextMembers.set(memberId, { x: mx, y: my });
          const memberEl = nodeElementsRef.current.get(memberId);
          if (memberEl) {
            memberEl.style.transform = `translate3d(${mx}px, ${my}px, 0)`;
          }
        }
        onMoveGroup(
          session.groupId,
          session.latestGroupX,
          session.latestGroupY,
          nextMembers,
        );
        onDragStateChange(false, true);
        const acceptedMembers = onMoveGroupEnd(session.groupId, {
          memberPositions: nextMembers,
          x: session.latestGroupX,
          y: session.latestGroupY,
        });
        // P2-01: Synchronously restore imperative DOM transforms for any member
        // rejected by live SSE membership check (or all members if group was deleted)
        // because React props for unchanged coordinates will not rewrite inline styles.
        if (acceptedMembers === null) {
          restoreImperativeSessionDom(session);
        } else if (acceptedMembers) {
          for (const [memberId, start] of session.memberStarts.entries()) {
            const finalPos = acceptedMembers.get(memberId) ?? start;
            const memberEl = nodeElementsRef.current.get(memberId);
            if (memberEl) {
              memberEl.style.transform = `translate3d(${finalPos.x}px, ${finalPos.y}px, 0)`;
            }
          }
        }
      } else {
        restoreImperativeSessionDom(session);
        onDragStateChange(false, false);
      }
      return;
    }

    if (session.kind === "group_resize") {
      setLiveGroupResize(null);
      setHoveredNodeId(null);
      flushPendingViewportCommit();
      const hasNetChange =
        session.latestWidth !== session.startWidth ||
        session.latestHeight !== session.startHeight;
      if (session.moved && hasNetChange) {
        const groupEl = stageRef.current?.querySelector<HTMLElement>(
          `[data-ops-group-id="${escapeAttrSelector(session.groupId)}"]`,
        );
        if (groupEl) {
          groupEl.style.width = `${session.latestWidth}px`;
          groupEl.style.height = `${session.latestHeight}px`;
        }
        applyGroupHandleTransform(
          session.groupId,
          session.startGroupX,
          session.startGroupY,
          session.latestWidth,
          session.latestHeight,
        );
        onResizeGroup?.(
          session.groupId,
          session.latestWidth,
          session.latestHeight,
        );
        onDragStateChange(false, true);
        onResizeGroupEnd?.(session.groupId, {
          height: session.latestHeight,
          width: session.latestWidth,
        });
      } else {
        restoreImperativeSessionDom(session);
        onDragStateChange(false, false);
      }
      return;
    }

    if (session.kind === "wire") {
      // Authoritative synchronous hit-test at the exact release coordinates:
      // never fall back to a stale prior-frame hover target in blank space.
      const targetId = resolveHoverNodeId(event.clientX, event.clientY);
      setWirePreview(null);
      setHoveredNodeId(null);
      if (targetId) {
        onCompleteWire(session.fromNodeId, targetId);
      }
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
      onClickCapture={handleStageClickCapture}
      onLostPointerCapture={(event) => {
        rejectedSecondaryPointerIdsRef.current.delete(event.pointerId);
        abortActiveSession(event.pointerId);
      }}
      onPointerCancel={(event) => abortActiveSession(event.pointerId)}
      onPointerCancelCapture={handleStagePointerCancelCapture}
      onPointerDown={handleStagePointerDown}
      onPointerDownCapture={handleStagePointerDownCapture}
      onPointerLeave={() => {
        if (!dragRef.current) {
          setHoveredNodeId(null);
        }
      }}
      onPointerMove={handleStagePointerMove}
      onPointerUp={finishDragSession}
      ref={stageRef}
    >
      <OpsCanvasDotGrid ref={gridRef} viewport={viewport} />

      <div
        className="absolute left-0 top-0 origin-top-left"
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
          groups: effectiveGroups,
          measuredHeights,
          simple,
          spotlightNodeId,
          stageBounds,
          viewport: activeCullViewport,
          visibleBounds,
        })}

        {handoffWireExtension?.renderOverlay?.({
          cardHeight: activeCardHeight,
          cardWidth: activeCardWidth,
          compact,
          geometries: effectiveGeometries,
          simple,
          viewport: activeCullViewport,
        })}

        {visibleNodes.map((projected) => {
          const nodeId = projected.node.id;
          // While a card is actively dragged via imperative rAF transform, pass
          // its base geometry so React.memo skips re-rendering the card and never
          // duplicates DOM transform writes on top of the compositor loop.
          const isImperativelyDragged =
            liveNodeDrag?.nodeId === nodeId ||
            Boolean(liveGroupDrag?.memberPositions.has(nodeId));
          const geometry = isImperativelyDragged
            ? geometries.get(nodeId)
            : effectiveGeometries.get(nodeId);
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
              selected={effectiveSelectedNodeId === nodeId}
              simple={simple}
              spotlightState={spotlightState}
              tenantId={tenantId}
            />
          );
        })}

        {onResizeGroup ? (
          <OpsCanvasGroupResizeOverlay
            activeZonesById={groupContextExtension?.activeZonesById}
            groups={effectiveGroups}
            onGroupResizePointerDown={handleGroupResizePointerDown}
            onKeyboardResizeGroup={handleGuardedKeyboardResizeGroup}
            readOnly={readOnly}
          />
        ) : null}
      </div>
    </div>
  );
});
