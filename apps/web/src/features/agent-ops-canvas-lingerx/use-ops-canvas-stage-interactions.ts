import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SetStateAction,
} from "react";

import {
  applyStageGroupHandleTransform,
  escapeAttrSelector,
  finishStageDragSession,
  releaseStageCaptureSafely,
  restoreStageSessionDom,
  type OpsCanvasStageProps,
  type StageDragSession,
} from "./ops-canvas-stage-helpers";
import type {
  OpsCanvasGroupGeometry,
  OpsCanvasNodeGeometry,
  OpsCanvasViewport,
  OpsCanvasWirePreview,
} from "./ops-canvas-types";
import {
  OPS_CANVAS_GROUP_MAX_SIZE,
  OPS_CANVAS_ORDINARY_GROUP_MIN_HEIGHT,
  OPS_CANVAS_ORDINARY_GROUP_MIN_WIDTH,
  OPS_CANVAS_ZONE_MIN_RESIZE_HEIGHT,
  OPS_CANVAS_ZONE_MIN_RESIZE_WIDTH,
  clampCoordinate,
  clampFinite,
  roundCoord,
  screenToWorld,
} from "./ops-canvas-viewport";

export interface UseOpsCanvasStageInteractionsParams {
  readonly activeCardWidth: number;
  readonly commitLiveViewport: () => void;
  readonly dragRafRef: RefObject<number | null>;
  readonly dragRef: RefObject<StageDragSession | null>;
  readonly flushPendingViewportCommit: () => void;
  readonly geometriesRef: RefObject<ReadonlyMap<string, OpsCanvasNodeGeometry>>;
  readonly getNodeHeight: (nodeId: string) => number;
  readonly groupsRef: RefObject<readonly OpsCanvasGroupGeometry[]>;
  readonly isSpacePanning: boolean;
  readonly liveViewportRef: RefObject<OpsCanvasViewport>;
  readonly nodeElementsRef: RefObject<Map<string, HTMLElement>>;
  readonly onCompleteWire: (fromNodeId: string, toNodeId: string) => void;
  readonly onDragStateChange: (dragging: boolean, moved?: boolean) => void;
  readonly onKeyboardResizeGroup?: (
    groupId: string,
    width: number,
    height: number,
  ) => void;
  readonly onMoveGroup: (
    groupId: string,
    x: number,
    y: number,
    memberPositions: ReadonlyMap<
      string,
      { readonly x: number; readonly y: number }
    >,
  ) => void;
  readonly onMoveGroupEnd: OpsCanvasStageProps["onMoveGroupEnd"];
  readonly onMoveNode: OpsCanvasStageProps["onMoveNode"];
  readonly onMoveNodeEnd: OpsCanvasStageProps["onMoveNodeEnd"];
  readonly onResizeGroup?: (
    groupId: string,
    width: number,
    height: number,
  ) => void;
  readonly onResizeGroupEnd?: (
    groupId: string,
    finalSize: { readonly width: number; readonly height: number },
  ) => void;
  readonly onSelectNode: (nodeId: string | null) => void;
  readonly pendingWirePointerRef: RefObject<{
    readonly clientX: number;
    readonly clientY: number;
    readonly fromNodeId: string;
  } | null>;
  readonly readOnly: boolean;
  readonly rejectedSecondaryPointerIdsRef: RefObject<Set<number>>;
  readonly resolveHoverNodeId: (
    clientX: number,
    clientY: number,
  ) => string | null;
  readonly setHoveredNodeId: Dispatch<SetStateAction<string | null>>;
  readonly setIsPanDragging: Dispatch<SetStateAction<boolean>>;
  readonly setLiveGroupDrag: Dispatch<
    SetStateAction<{
      readonly groupId: string;
      readonly x: number;
      readonly y: number;
      readonly memberPositions: ReadonlyMap<
        string,
        { readonly x: number; readonly y: number }
      >;
    } | null>
  >;
  readonly setLiveGroupResize: Dispatch<
    SetStateAction<{
      readonly groupId: string;
      readonly width: number;
      readonly height: number;
    } | null>
  >;
  readonly setLiveNodeDrag: Dispatch<
    SetStateAction<{
      readonly nodeId: string;
      readonly x: number;
      readonly y: number;
    } | null>
  >;
  readonly setLiveViewport: (
    next: OpsCanvasViewport,
    commitMode?: "none" | "debounced" | "immediate",
  ) => void;
  readonly setWirePreview: Dispatch<
    SetStateAction<OpsCanvasWirePreview | null>
  >;
  readonly stageRef: RefObject<HTMLDivElement | null>;
  readonly wireRafRef: RefObject<number | null>;
}

export function useOpsCanvasStageInteractions({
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
}: UseOpsCanvasStageInteractionsParams) {
  const cancelPendingDragRaf = useCallback(() => {
    if (
      dragRafRef.current !== null &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
  }, [dragRafRef]);

  const cancelPendingWireRaf = useCallback(() => {
    pendingWirePointerRef.current = null;
    if (
      wireRafRef.current !== null &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(wireRafRef.current);
      wireRafRef.current = null;
    }
  }, [pendingWirePointerRef, wireRafRef]);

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
    [liveViewportRef, stageRef],
  );

  const applyGroupHandleTransform = useCallback(
    (groupId: string, x: number, y: number, width: number, height: number) => {
      applyStageGroupHandleTransform(
        stageRef.current,
        groupId,
        x,
        y,
        width,
        height,
      );
    },
    [stageRef],
  );

  const restoreImperativeSessionDom = useCallback(
    (session: StageDragSession) => {
      restoreStageSessionDom(
        stageRef.current,
        nodeElementsRef.current,
        session,
      );
    },
    [nodeElementsRef, stageRef],
  );

  const releaseCaptureSafely = useCallback(
    (pointerId: number) => {
      releaseStageCaptureSafely(stageRef.current, pointerId);
    },
    [stageRef],
  );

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
      dragRef,
      onDragStateChange,
      rejectedSecondaryPointerIdsRef,
      releaseCaptureSafely,
      restoreImperativeSessionDom,
      setHoveredNodeId,
      setIsPanDragging,
      setLiveGroupDrag,
      setLiveGroupResize,
      setLiveNodeDrag,
      setWirePreview,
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
  }, [dragRef, setHoveredNodeId]);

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
    [
      dragRef,
      flushPendingViewportCommit,
      liveViewportRef,
      setIsPanDragging,
      stageRef,
    ],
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
      dragRef,
      flushPendingViewportCommit,
      geometriesRef,
      getPointerWorldPoint,
      isSpacePanning,
      onDragStateChange,
      readOnly,
      stageRef,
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
      dragRef,
      flushPendingViewportCommit,
      geometriesRef,
      getPointerWorldPoint,
      groupsRef,
      isSpacePanning,
      onDragStateChange,
      readOnly,
      stageRef,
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
      dragRef,
      flushPendingViewportCommit,
      getPointerWorldPoint,
      groupsRef,
      isSpacePanning,
      onDragStateChange,
      readOnly,
      stageRef,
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
    [
      dragRef,
      flushPendingViewportCommit,
      isSpacePanning,
      liveViewportRef,
      readOnly,
      setWirePreview,
      stageRef,
    ],
  );

  const handleGuardedKeyboardResizeGroup = useCallback(
    (groupId: string, width: number, height: number) => {
      if (dragRef.current) return;
      flushPendingViewportCommit();
      onKeyboardResizeGroup?.(groupId, width, height);
    },
    [dragRef, flushPendingViewportCommit, onKeyboardResizeGroup],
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
    [nodeElementsRef, setLiveNodeDrag],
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
    finishStageDragSession(event, {
      activeCardWidth,
      applyGroupHandleTransform,
      cancelPendingDragRaf,
      cancelPendingWireRaf,
      commitLiveViewport,
      dragRef,
      flushPendingViewportCommit,
      getNodeHeight,
      nodeElementsRef,
      onCompleteWire,
      onDragStateChange,
      onMoveGroup,
      onMoveGroupEnd,
      onMoveNode,
      onMoveNodeEnd,
      onResizeGroup,
      onResizeGroupEnd,
      releaseCaptureSafely,
      resolveHoverNodeId,
      restoreImperativeSessionDom,
      setHoveredNodeId,
      setIsPanDragging,
      setLiveGroupDrag,
      setLiveGroupResize,
      setLiveNodeDrag,
      setWirePreview,
      stageRef,
    });
  };

  return {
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
  };
}
