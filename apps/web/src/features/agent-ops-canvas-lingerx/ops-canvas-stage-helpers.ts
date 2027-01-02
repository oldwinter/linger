import type {
  Dispatch,
  MutableRefObject,
  PointerEvent as ReactPointerEvent,
  ReactNode,
  RefObject,
  SetStateAction,
} from "react";

import type { CanvasAgentFigureInfo } from "./canvas-figure-sync";
import { resolveWireEndpointNodeId } from "./ops-canvas-handoff-model";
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
  OPS_CANVAS_RESIZE_HANDLE_INSET,
  clampCoordinate,
  edgeCurveIntersectsWorldRect,
  screenToWorld,
} from "./ops-canvas-viewport";
import {
  computeNodeZoneMembershipDiff,
  getZonesForNode,
  nodeToZoneMember,
} from "./ops-canvas-zone-model";

export const CULL_OVERSCAN_PX = 160;
export const CULL_INNER_MARGIN_PX = 24;

export function escapeAttrSelector(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/["\\]/g, "\\$&");
}

export type StageDragSession =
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

export function edgeStrokeToken(kind: OpsCanvasEdgeKind): string {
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

export function edgeDashArray(kind: OpsCanvasEdgeKind): string | undefined {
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

export function buildCubicBezierPath(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): string {
  const direction = toX >= fromX ? 1 : -1;
  const dx = Math.max(48, Math.abs(toX - fromX) * 0.42) * direction;
  return `M ${fromX} ${fromY} C ${fromX + dx} ${fromY}, ${toX - dx} ${toY}, ${toX} ${toY}`;
}

export function buildVerticalCubicBezierPath(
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
  readonly agentFigures?: ReadonlyMap<string, CanvasAgentFigureInfo>;
  readonly onInspectFigure?: (nodeId: string) => void;
}

/**
 * Zero-dependency 2D Ops Canvas stage powered by Pointer Events, rAF-coalesced
 * compositor `translate3d`/`scale`, SVG `<pattern>` dot grid, semantic-zoom
 * hysteresis, connected-edge spotlight, zone resize handles, and AABB culling.
 */

export function applyStageGroupHandleTransform(
  stageEl: HTMLElement | null,
  groupId: string,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  const handleEl = stageEl?.querySelector<HTMLElement>(
    `[data-ops-group-resize="${escapeAttrSelector(groupId)}"]`,
  );
  if (handleEl) {
    handleEl.style.transform = `translate3d(${x + width - OPS_CANVAS_RESIZE_HANDLE_INSET}px, ${y + height - OPS_CANVAS_RESIZE_HANDLE_INSET}px, 0)`;
  }
}

export function restoreStageSessionDom(
  stageEl: HTMLElement | null,
  nodeElements: ReadonlyMap<string, HTMLElement>,
  session: StageDragSession,
): void {
  if (session.kind === "node") {
    const nodeEl = nodeElements.get(session.nodeId);
    if (nodeEl) {
      nodeEl.style.transform = `translate3d(${session.startNodeX}px, ${session.startNodeY}px, 0)`;
    }
    return;
  }
  if (session.kind === "group") {
    const groupEl = stageEl?.querySelector<HTMLElement>(
      `[data-ops-group-id="${escapeAttrSelector(session.groupId)}"]`,
    );
    if (groupEl) {
      groupEl.style.transform = `translate3d(${session.startGroupX}px, ${session.startGroupY}px, 0)`;
    }
    applyStageGroupHandleTransform(
      stageEl,
      session.groupId,
      session.startGroupX,
      session.startGroupY,
      session.startGroupWidth,
      session.startGroupHeight,
    );
    for (const [memberId, start] of session.memberStarts.entries()) {
      const memberEl = nodeElements.get(memberId);
      if (memberEl) {
        memberEl.style.transform = `translate3d(${start.x}px, ${start.y}px, 0)`;
      }
    }
    return;
  }
  if (session.kind === "group_resize") {
    const groupEl = stageEl?.querySelector<HTMLElement>(
      `[data-ops-group-id="${escapeAttrSelector(session.groupId)}"]`,
    );
    if (groupEl) {
      groupEl.style.width = `${session.startWidth}px`;
      groupEl.style.height = `${session.startHeight}px`;
    }
    applyStageGroupHandleTransform(
      stageEl,
      session.groupId,
      session.startGroupX,
      session.startGroupY,
      session.startWidth,
      session.startHeight,
    );
  }
}

export function releaseStageCaptureSafely(
  stageEl: HTMLElement | null,
  pointerId: number,
): void {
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
}

export function computeVisibleStageEdges(
  edges: readonly OpsCanvasEdge[],
  effectiveGeometries: ReadonlyMap<string, OpsCanvasNodeGeometry>,
  activeCardWidth: number,
  getNodeHeight: (nodeId: string) => number,
  visibleBounds: OpsCanvasWorldRect,
): OpsCanvasEdge[] {
  return edges.filter((edge) => {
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
  });
}

export function computeStageZonesByNodeId(
  activeZones: readonly OpsCanvasProjectZone[] | undefined,
  projectedNodes: readonly OpsCanvasProjectedNode[],
): Map<string, readonly OpsCanvasProjectZone[]> {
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
}

export function computeStageConnectedNodeIds(
  edges: readonly OpsCanvasEdge[],
  geometries: ReadonlyMap<string, OpsCanvasNodeGeometry>,
  handoffWires: readonly OpsCanvasHandoffWire[] | undefined,
  projectedNodes: readonly OpsCanvasProjectedNode[],
  spotlightNodeId: string | null,
): Set<string> | null {
  if (!spotlightNodeId) return null;
  const connected = new Set<string>([spotlightNodeId]);
  for (const edge of edges) {
    if (edge.fromNodeId === spotlightNodeId) connected.add(edge.toNodeId);
    else if (edge.toNodeId === spotlightNodeId) connected.add(edge.fromNodeId);
  }
  if (handoffWires && handoffWires.length > 0) {
    const rawNodes = projectedNodes.map((p) => p.node);
    for (const wire of handoffWires) {
      const fromId = resolveWireEndpointNodeId(
        wire.source,
        geometries,
        rawNodes,
      );
      const toId = resolveWireEndpointNodeId(wire.target, geometries, rawNodes);
      if (fromId === spotlightNodeId && toId) connected.add(toId);
      else if (toId === spotlightNodeId && fromId) connected.add(fromId);
    }
  }
  return connected;
}

export function resolveStageHoverNodeId(params: {
  readonly activeCardWidth: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly geometries: ReadonlyMap<string, OpsCanvasNodeGeometry>;
  readonly getNodeHeight: (nodeId: string) => number;
  readonly liveViewport: OpsCanvasViewport;
  readonly stageEl: HTMLElement | null;
  readonly visibleNodes: readonly OpsCanvasProjectedNode[];
}): string | null {
  const {
    activeCardWidth,
    clientX,
    clientY,
    geometries,
    getNodeHeight,
    liveViewport,
    stageEl,
    visibleNodes,
  } = params;
  const rect = stageEl?.getBoundingClientRect();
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
    liveViewport,
  );
  for (const entry of visibleNodes) {
    const nodeId = entry.node.id;
    const geom = geometries.get(nodeId);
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
}

export interface FinishStageDragSessionContext {
  readonly activeCardWidth: number;
  readonly applyGroupHandleTransform: (
    groupId: string,
    x: number,
    y: number,
    width: number,
    height: number,
  ) => void;
  readonly cancelPendingDragRaf: () => void;
  readonly cancelPendingWireRaf: () => void;
  readonly commitLiveViewport: () => void;
  readonly dragRef: RefObject<StageDragSession | null>;
  readonly flushPendingViewportCommit: () => void;
  readonly getNodeHeight: (nodeId: string) => number;
  readonly nodeElementsRef: RefObject<Map<string, HTMLElement>>;
  readonly onCompleteWire: (fromNodeId: string, toNodeId: string) => void;
  readonly onDragStateChange: (dragging: boolean, moved?: boolean) => void;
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
  readonly releaseCaptureSafely: (pointerId: number) => void;
  readonly resolveHoverNodeId: (
    clientX: number,
    clientY: number,
  ) => string | null;
  readonly restoreImperativeSessionDom: (session: StageDragSession) => void;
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
  readonly setWirePreview: Dispatch<
    SetStateAction<OpsCanvasWirePreview | null>
  >;
  readonly stageRef: RefObject<HTMLDivElement | null>;
}

export function finishStageDragSession(
  event: ReactPointerEvent<HTMLDivElement>,
  ctx: FinishStageDragSessionContext,
): void {
  const session = ctx.dragRef.current;
  if (!session || session.pointerId !== event.pointerId) return;
  ctx.dragRef.current = null;
  ctx.cancelPendingDragRaf();
  ctx.cancelPendingWireRaf();
  ctx.releaseCaptureSafely(event.pointerId);

  if (session.kind === "pan") {
    ctx.setIsPanDragging(false);
    ctx.setHoveredNodeId(null);
    ctx.commitLiveViewport();
    return;
  }

  if (session.kind === "node") {
    ctx.setLiveNodeDrag(null);
    ctx.setHoveredNodeId(null);
    ctx.flushPendingViewportCommit();
    const hasNetChange =
      session.latestNodeX !== session.startNodeX ||
      session.latestNodeY !== session.startNodeY;
    if (session.moved && hasNetChange) {
      const nodeEl = ctx.nodeElementsRef.current.get(session.nodeId);
      if (nodeEl) {
        nodeEl.style.transform = `translate3d(${session.latestNodeX}px, ${session.latestNodeY}px, 0)`;
      }
      ctx.onMoveNode(session.nodeId, session.latestNodeX, session.latestNodeY);
      ctx.onDragStateChange(false, true);
      const authoritativePos = ctx.onMoveNodeEnd(
        session.nodeId,
        { x: session.startNodeX, y: session.startNodeY },
        {
          height: ctx.getNodeHeight(session.nodeId),
          width: ctx.activeCardWidth,
        },
      );
      if (nodeEl) {
        if (authoritativePos === null) {
          nodeEl.style.transform = `translate3d(${session.startNodeX}px, ${session.startNodeY}px, 0)`;
        } else if (authoritativePos) {
          nodeEl.style.transform = `translate3d(${authoritativePos.x}px, ${authoritativePos.y}px, 0)`;
        }
      }
    } else {
      ctx.restoreImperativeSessionDom(session);
      ctx.onDragStateChange(false, false);
    }
    return;
  }

  if (session.kind === "group") {
    ctx.setLiveGroupDrag(null);
    ctx.setHoveredNodeId(null);
    ctx.flushPendingViewportCommit();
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
      const groupEl = ctx.stageRef.current?.querySelector<HTMLElement>(
        `[data-ops-group-id="${escapeAttrSelector(session.groupId)}"]`,
      );
      if (groupEl) {
        groupEl.style.transform = `translate3d(${session.latestGroupX}px, ${session.latestGroupY}px, 0)`;
      }
      ctx.applyGroupHandleTransform(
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
        const memberEl = ctx.nodeElementsRef.current.get(memberId);
        if (memberEl) {
          memberEl.style.transform = `translate3d(${mx}px, ${my}px, 0)`;
        }
      }
      ctx.onMoveGroup(
        session.groupId,
        session.latestGroupX,
        session.latestGroupY,
        nextMembers,
      );
      ctx.onDragStateChange(false, true);
      const acceptedMembers = ctx.onMoveGroupEnd(session.groupId, {
        memberPositions: nextMembers,
        x: session.latestGroupX,
        y: session.latestGroupY,
      });
      // P2-01: Synchronously restore imperative DOM transforms for any member
      // rejected by live SSE membership check (or all members if group was deleted)
      // because React props for unchanged coordinates will not rewrite inline styles.
      if (acceptedMembers === null) {
        ctx.restoreImperativeSessionDom(session);
      } else if (acceptedMembers) {
        for (const [memberId, start] of session.memberStarts.entries()) {
          const finalPos = acceptedMembers.get(memberId) ?? start;
          const memberEl = ctx.nodeElementsRef.current.get(memberId);
          if (memberEl) {
            memberEl.style.transform = `translate3d(${finalPos.x}px, ${finalPos.y}px, 0)`;
          }
        }
      }
    } else {
      ctx.restoreImperativeSessionDom(session);
      ctx.onDragStateChange(false, false);
    }
    return;
  }

  if (session.kind === "group_resize") {
    ctx.setLiveGroupResize(null);
    ctx.setHoveredNodeId(null);
    ctx.flushPendingViewportCommit();
    const hasNetChange =
      session.latestWidth !== session.startWidth ||
      session.latestHeight !== session.startHeight;
    if (session.moved && hasNetChange) {
      const groupEl = ctx.stageRef.current?.querySelector<HTMLElement>(
        `[data-ops-group-id="${escapeAttrSelector(session.groupId)}"]`,
      );
      if (groupEl) {
        groupEl.style.width = `${session.latestWidth}px`;
        groupEl.style.height = `${session.latestHeight}px`;
      }
      ctx.applyGroupHandleTransform(
        session.groupId,
        session.startGroupX,
        session.startGroupY,
        session.latestWidth,
        session.latestHeight,
      );
      ctx.onResizeGroup?.(
        session.groupId,
        session.latestWidth,
        session.latestHeight,
      );
      ctx.onDragStateChange(false, true);
      ctx.onResizeGroupEnd?.(session.groupId, {
        height: session.latestHeight,
        width: session.latestWidth,
      });
    } else {
      ctx.restoreImperativeSessionDom(session);
      ctx.onDragStateChange(false, false);
    }
    return;
  }

  if (session.kind === "wire") {
    // Authoritative synchronous hit-test at the exact release coordinates:
    // never fall back to a stale prior-frame hover target in blank space.
    const targetId = ctx.resolveHoverNodeId(event.clientX, event.clientY);
    ctx.setWirePreview(null);
    ctx.setHoveredNodeId(null);
    if (targetId) {
      ctx.onCompleteWire(session.fromNodeId, targetId);
    }
  }
}

export function computeEffectiveStageGeometries(
  geometries: ReadonlyMap<string, OpsCanvasNodeGeometry>,
  liveNodeDrag: {
    readonly nodeId: string;
    readonly x: number;
    readonly y: number;
  } | null,
  liveGroupDrag: {
    readonly groupId: string;
    readonly x: number;
    readonly y: number;
    readonly memberPositions: ReadonlyMap<
      string,
      { readonly x: number; readonly y: number }
    >;
  } | null,
): ReadonlyMap<string, OpsCanvasNodeGeometry> {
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
}

export function computeEffectiveStageGroups(
  baseGroups: readonly OpsCanvasGroupGeometry[],
  liveGroupDrag: {
    readonly groupId: string;
    readonly x: number;
    readonly y: number;
  } | null,
  liveGroupResize: {
    readonly groupId: string;
    readonly width: number;
    readonly height: number;
  } | null,
): readonly OpsCanvasGroupGeometry[] {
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
}

export function computeStageDragHoverFeedback(params: {
  readonly activeCardWidth: number;
  readonly activeZones: readonly OpsCanvasProjectZone[] | undefined;
  readonly getNodeHeight: (nodeId: string) => number;
  readonly liveNodeDrag: {
    readonly nodeId: string;
    readonly x: number;
    readonly y: number;
  } | null;
  readonly previewZoneFrames: readonly OpsCanvasGroupGeometry[];
  readonly projectedNodes: readonly OpsCanvasProjectedNode[];
}): OpsCanvasZoneDragFeedback | null {
  const {
    activeCardWidth,
    activeZones,
    getNodeHeight,
    liveNodeDrag,
    previewZoneFrames,
    projectedNodes,
  } = params;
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
}
