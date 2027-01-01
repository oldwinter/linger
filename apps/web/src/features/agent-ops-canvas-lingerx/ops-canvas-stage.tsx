import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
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
import { cullVisibleNodes } from "./ops-canvas-model";
import {
  OpsCanvasNodeCard,
  type OpsCanvasSpotlightState,
} from "./ops-canvas-node-card";
import {
  CULL_INNER_MARGIN_PX,
  CULL_OVERSCAN_PX,
  buildCubicBezierPath,
  buildVerticalCubicBezierPath,
  computeEffectiveStageGeometries,
  computeEffectiveStageGroups,
  computeStageConnectedNodeIds,
  computeStageDragHoverFeedback,
  computeStageZonesByNodeId,
  computeVisibleStageEdges,
  edgeDashArray,
  edgeStrokeToken,
  resolveStageHoverNodeId,
  type OpsCanvasStageProps,
  type StageDragSession,
} from "./ops-canvas-stage-helpers";
import type {
  OpsCanvasGroupContextExtension,
  OpsCanvasProjectedNode,
  OpsCanvasStageSize,
  OpsCanvasViewport,
  OpsCanvasWirePreview,
  OpsCanvasWorldRect,
  OpsCanvasZoneDragFeedback,
} from "./ops-canvas-types";
import {
  OPS_CANVAS_COMPACT_HEIGHT,
  OPS_CANVAS_COMPACT_WIDTH,
  OPS_CANVAS_DEFAULT_STAGE_SIZE,
  OPS_CANVAS_DETAIL_HEIGHT,
  OPS_CANVAS_DETAIL_WIDTH,
  clampCoordinate,
  computeVisibleWorldBounds,
} from "./ops-canvas-viewport";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import { useOpsCanvasStageInteractions } from "./use-ops-canvas-stage-interactions";
import { useOpsCanvasViewportController } from "./use-ops-canvas-viewport-controller";

export type {
  OpsCanvasHandoffOverlayRenderContext,
  OpsCanvasStageProps,
} from "./ops-canvas-stage-helpers";

export const OpsCanvasStage = memo(function OpsCanvasStage({
  activeZones,
  agentFigures,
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
  onInspectFigure,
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

  const effectiveGeometries = useMemo(
    () =>
      computeEffectiveStageGeometries(geometries, liveNodeDrag, liveGroupDrag),
    [geometries, liveGroupDrag, liveNodeDrag],
  );

  // R4-15: Render live rebased zone frames (even during active node drag) so
  // mid-drag SSE zone expansions visually align with the join highlight indicator.
  const baseGroups = liveZoneFrames ?? groups;
  const effectiveGroups = useMemo(
    () =>
      computeEffectiveStageGroups(baseGroups, liveGroupDrag, liveGroupResize),
    [baseGroups, liveGroupDrag, liveGroupResize],
  );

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
  const dragHoverZoneFeedback = useMemo<OpsCanvasZoneDragFeedback | null>(
    () =>
      computeStageDragHoverFeedback({
        activeCardWidth,
        activeZones,
        getNodeHeight,
        liveNodeDrag,
        previewZoneFrames,
        projectedNodes,
      }),
    [
      activeCardWidth,
      activeZones,
      getNodeHeight,
      liveNodeDrag,
      previewZoneFrames,
      projectedNodes,
    ],
  );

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
      computeVisibleStageEdges(
        edges,
        effectiveGeometries,
        activeCardWidth,
        getNodeHeight,
        visibleBounds,
      ),
    [activeCardWidth, edges, effectiveGeometries, getNodeHeight, visibleBounds],
  );

  // Precompute per-node zone arrays once so stationary cards keep referentially
  // stable `memberZones` props across drags and zooms.
  const zonesByNodeId = useMemo(
    () => computeStageZonesByNodeId(activeZones, projectedNodes),
    [activeZones, projectedNodes],
  );

  // Connected-edge & node spotlight driven by hovered or selected node.
  const spotlightNodeId = effectiveHoveredNodeId ?? effectiveSelectedNodeId;
  const connectedNodeIds = useMemo(
    () =>
      computeStageConnectedNodeIds(
        edges,
        geometries,
        handoffWires,
        projectedNodes,
        spotlightNodeId,
      ),
    [edges, geometries, handoffWires, projectedNodes, spotlightNodeId],
  );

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
    (clientX: number, clientY: number): string | null =>
      resolveStageHoverNodeId({
        activeCardWidth,
        clientX,
        clientY,
        geometries: geometriesRef.current,
        getNodeHeight,
        liveViewport: liveViewportRef.current,
        stageEl: stageRef.current,
        visibleNodes,
      }),
    [activeCardWidth, getNodeHeight, liveViewportRef, visibleNodes],
  );

  const {
    abortActiveSession,
    finishDragSession,
    handleGroupPointerDown,
    handleGroupResizePointerDown,
    handleGuardedKeyboardResizeGroup,
    handleNodePointerDown,
    handlePortPointerDown,
    handleStageClickCapture,
    handleStagePointerCancelCapture,
    handleStagePointerDown,
    handleStagePointerDownCapture,
    handleStagePointerMove,
  } = useOpsCanvasStageInteractions({
    activeCardWidth,
    commitLiveViewport,
    dragRafRef,
    dragRef,
    flushPendingViewportCommit,
    geometriesRef,
    getNodeHeight,
    groupsRef,
    isSpacePanning,
    liveViewportRef,
    nodeElementsRef,
    onCompleteWire,
    onDragStateChange,
    onKeyboardResizeGroup,
    onMoveGroup,
    onMoveGroupEnd,
    onMoveNode,
    onMoveNodeEnd,
    onResizeGroup,
    onResizeGroupEnd,
    onSelectNode,
    pendingWirePointerRef,
    readOnly,
    rejectedSecondaryPointerIdsRef,
    resolveHoverNodeId,
    setHoveredNodeId,
    setIsPanDragging,
    setLiveGroupDrag,
    setLiveGroupResize,
    setLiveNodeDrag,
    setLiveViewport,
    setWirePreview,
    stageRef,
    wireRafRef,
  });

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
              agentFigure={agentFigures?.get(nodeId)}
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
              onInspectFigure={onInspectFigure}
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
