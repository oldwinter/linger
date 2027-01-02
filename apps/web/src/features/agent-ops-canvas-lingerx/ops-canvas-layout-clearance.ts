import type {
  OpsCanvasEdge,
  OpsCanvasGroupGeometry,
  OpsCanvasNode,
  OpsCanvasNodeGeometry,
} from "./ops-canvas-types";
import { clampCoordinate, clampNodeGeometry } from "./ops-canvas-viewport";

export interface MergeNodeGeometriesOptions {
  /** Nodes explicitly dragged by the user in this session (never nudged). */
  readonly pinnedNodeIds?: ReadonlySet<string>;
  /** When true (e.g. layout PUT serialization), preserve persisted coordinates verbatim. */
  readonly preservePersisted?: boolean;
}

const ZONE_HEADER_CLEARANCE = 44;
const ZONE_HEADER_OVERLAP_MIN_PX = 24;
const SAFE_AUTO_ZONE_MIN_Y = 4;

/**
 * Resolves vertical header clearance for auto-computed Project Zone frames so
 * overlapping zone titles separate by at least `ZONE_HEADER_CLEARANCE` without
 * pushing headers upward behind the fixed top floating HUD (`y < 4`) or
 * inflating frame height across multiple collisions.
 */
export function resolveAutoZoneHeaderGeometry(
  x: number,
  y: number,
  width: number,
  height: number,
  minHeight: number,
  existingZoneFrames: readonly OpsCanvasGroupGeometry[],
): { readonly y: number; readonly height: number } {
  const baseBottom = y + height;
  const hasHeaderCollision = (candY: number) =>
    existingZoneFrames.some((prev) => {
      const horizOverlapPx =
        Math.min(x + width, prev.x + prev.width) - Math.max(x, prev.x);
      return (
        horizOverlapPx > ZONE_HEADER_OVERLAP_MIN_PX &&
        Math.abs(candY - prev.y) < ZONE_HEADER_CLEARANCE
      );
    });

  let adjustedY = y;
  if (hasHeaderCollision(adjustedY)) {
    let resolvedY: number | null = null;
    for (let step = 1; step <= existingZoneFrames.length + 1; step++) {
      const candUp = clampCoordinate(y - step * ZONE_HEADER_CLEARANCE);
      if (candUp < SAFE_AUTO_ZONE_MIN_Y) break;
      if (!hasHeaderCollision(candUp)) {
        resolvedY = candUp;
        break;
      }
    }
    if (resolvedY === null) {
      for (let step = 1; step <= existingZoneFrames.length + 1; step++) {
        const candDown = clampCoordinate(y + step * ZONE_HEADER_CLEARANCE);
        if (!hasHeaderCollision(candDown)) {
          resolvedY = candDown;
          break;
        }
      }
    }
    if (resolvedY !== null) {
      adjustedY = resolvedY;
    }
  }
  return {
    height: Math.max(minHeight, baseBottom - adjustedY),
    y: adjustedY,
  };
}

function rectOverlapArea(
  a: OpsCanvasNodeGeometry,
  b: OpsCanvasNodeGeometry,
  padX = 0,
  padY = 0,
): number {
  const ow = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) + padX;
  if (ow <= 0) return 0;
  const oh =
    Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) + padY;
  return oh > 0 ? ow * oh : 0;
}

function findInBoundsApprovalSlot(
  node: OpsCanvasNode,
  current: OpsCanvasNodeGeometry,
  blocker: OpsCanvasNodeGeometry,
  nodes: readonly OpsCanvasNode[],
  edges: readonly OpsCanvasEdge[],
  merged: ReadonlyMap<string, OpsCanvasNodeGeometry>,
): OpsCanvasNodeGeometry | null {
  const GAP_X = 40;
  const GAP_Y = 48;
  const CLEAR_PAD_X = 16;
  const CLEAR_PAD_Y = 36;

  let envMinX = Infinity;
  let envMaxX = -Infinity;
  let envMinY = Infinity;
  let envMaxY = -Infinity;
  const colXs: number[] = [];
  for (const other of nodes) {
    if (other.kind === "approval") continue;
    const og = merged.get(other.id);
    if (!og) continue;
    if (og.x < envMinX) envMinX = og.x;
    if (og.x + og.width > envMaxX) envMaxX = og.x + og.width;
    if (og.y < envMinY) envMinY = og.y;
    if (og.y + og.height > envMaxY) envMaxY = og.y + og.height;
    if (!colXs.some((cx) => Math.abs(cx - og.x) < 24)) colXs.push(og.x);
  }
  if (!Number.isFinite(envMinX)) {
    envMinX = blocker.x;
    envMaxX = blocker.x + blocker.width;
    envMinY = blocker.y;
    envMaxY = blocker.y + blocker.height;
  }

  const linkedEdge = edges.find(
    (e) => e.kind === "approval_for" && e.fromNodeId === node.id,
  );
  const linkedTarget = linkedEdge ? merged.get(linkedEdge.toNodeId) : undefined;

  const isFree = (cand: OpsCanvasNodeGeometry) => {
    for (const other of nodes) {
      if (other.id === node.id) continue;
      const og = merged.get(other.id);
      if (og && rectOverlapArea(cand, og, CLEAR_PAD_X, CLEAR_PAD_Y) > 0) {
        return false;
      }
    }
    return true;
  };
  const fitsInEnvelope = (cand: OpsCanvasNodeGeometry) =>
    cand.x >= envMinX - 20 &&
    cand.x + cand.width <= envMaxX + 20 &&
    cand.y >= envMinY - 20 &&
    cand.y + cand.height <= envMaxY + 40;

  const inBoundsCandidates: OpsCanvasNodeGeometry[] = [];
  const overflowCandidates: OpsCanvasNodeGeometry[] = [];
  const pushCandidate = (x: number, y: number) => {
    const cand = clampNodeGeometry({ ...current, x, y });
    if (fitsInEnvelope(cand)) inBoundsCandidates.push(cand);
    else overflowCandidates.push(cand);
  };

  if (linkedTarget) {
    pushCandidate(linkedTarget.x - current.width - GAP_X, linkedTarget.y);
    pushCandidate(linkedTarget.x + linkedTarget.width + GAP_X, linkedTarget.y);
    pushCandidate(linkedTarget.x, linkedTarget.y + linkedTarget.height + GAP_Y);
  }

  pushCandidate(blocker.x + blocker.width + GAP_X, blocker.y);
  pushCandidate(blocker.x, blocker.y + blocker.height + GAP_Y);
  pushCandidate(blocker.x - current.width - GAP_X, blocker.y);

  const anchorX = linkedTarget ? linkedTarget.x : blocker.x;
  const anchorY = linkedTarget ? linkedTarget.y : blocker.y;
  const sortedCols = [...colXs].sort(
    (a, b) => Math.abs(a - anchorX) - Math.abs(b - anchorX),
  );
  const stepY = current.height + GAP_Y;
  for (const cx of sortedCols) {
    for (let row = 0; row < 5; row++) {
      pushCandidate(cx, envMinY + row * stepY);
    }
    pushCandidate(cx, anchorY);
  }

  for (const cand of inBoundsCandidates) {
    if (isFree(cand)) return cand;
  }
  for (const cand of overflowCandidates) {
    if (isFree(cand)) return cand;
  }
  return null;
}

/**
 * Nudges approval cards that heavily collide (`> 30%` area) with an existing
 * non-approval card into a guaranteed collision-free, in-bounds slot. Skips
 * manually dragged cards (no snap-back after PUT ack) and persisted cards
 * during PUT serialization. Never commits a colliding candidate.
 */
export function deoverlapApprovalGeometries(
  nodes: readonly OpsCanvasNode[],
  edges: readonly OpsCanvasEdge[],
  merged: Map<string, OpsCanvasNodeGeometry>,
  persistedMap: ReadonlyMap<string, OpsCanvasNodeGeometry>,
  options?: MergeNodeGeometriesOptions,
): void {
  for (const node of nodes) {
    if (node.kind !== "approval") continue;
    if (options?.pinnedNodeIds?.has(node.id)) continue;
    if (options?.preservePersisted && persistedMap.has(node.id)) continue;
    const g = merged.get(node.id);
    if (!g) continue;
    const gArea = Math.max(1, g.width * g.height);
    let blocker: OpsCanvasNodeGeometry | null = null;
    for (const other of nodes) {
      if (other.id === node.id || other.kind === "approval") continue;
      const og = merged.get(other.id);
      if (!og) continue;
      if (rectOverlapArea(g, og) / gArea > 0.3) {
        blocker = og;
        break;
      }
    }
    if (!blocker) continue;
    const clearSlot = findInBoundsApprovalSlot(
      node,
      g,
      blocker,
      nodes,
      edges,
      merged,
    );
    if (clearSlot) {
      merged.set(node.id, clearSlot);
    }
  }
}
