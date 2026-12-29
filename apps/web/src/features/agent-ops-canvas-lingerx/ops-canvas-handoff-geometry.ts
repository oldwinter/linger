import type {
  OpsCanvasHandoffWire,
  OpsCanvasNodeGeometry,
} from "./ops-canvas-types";

export interface HandoffWireCurveGeometry {
  readonly wireId: string;
  readonly d: string;
  readonly midX: number;
  readonly midY: number;
  readonly fromX: number;
  readonly fromY: number;
  readonly toX: number;
  readonly toY: number;
  readonly p1x: number;
  readonly p1y: number;
  readonly p2x: number;
  readonly p2y: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

/**
 * Computes a cubic Bezier path and exact `t = 0.5` midpoint for a handoff wire,
 * offsetting parallel wires between the same unordered node pair by
 * `(laneIndex - (laneCount - 1) / 2) * 28`.
 */
export function computeHandoffWireGeometry(
  wire: Pick<OpsCanvasHandoffWire, "wireId">,
  fromGeom: OpsCanvasNodeGeometry,
  toGeom: OpsCanvasNodeGeometry,
  cardWidth: number,
  cardHeight: number,
  laneIndex: number,
  laneCount: number,
  toCardHeight = cardHeight,
): HandoffWireCurveGeometry {
  const safeCount = Math.max(1, laneCount);
  const laneOffset = (laneIndex - (safeCount - 1) / 2) * 28;
  const sameColumn = Math.abs(fromGeom.x - toGeom.x) < cardWidth * 0.6;

  let p0x: number;
  let p0y: number;
  let p1x: number;
  let p1y: number;
  let p2x: number;
  let p2y: number;
  let p3x: number;
  let p3y: number;

  if (sameColumn) {
    const topToBottom = fromGeom.y <= toGeom.y;
    p0x = fromGeom.x + cardWidth / 2;
    p0y = topToBottom ? fromGeom.y + cardHeight : fromGeom.y;
    p3x = toGeom.x + cardWidth / 2;
    p3y = topToBottom ? toGeom.y : toGeom.y + toCardHeight;
    const dirY = topToBottom ? 1 : -1;
    const dy = Math.max(40, Math.abs(p3y - p0y) * 0.45) * dirY;
    p1x = p0x + laneOffset;
    p1y = p0y + dy;
    p2x = p3x + laneOffset;
    p2y = p3y - dy;
  } else {
    const leftToRight = fromGeom.x <= toGeom.x;
    p0x = leftToRight ? fromGeom.x + cardWidth : fromGeom.x;
    p0y = fromGeom.y + cardHeight / 2;
    p3x = leftToRight ? toGeom.x : toGeom.x + cardWidth;
    p3y = toGeom.y + toCardHeight / 2;
    const dirX = leftToRight ? 1 : -1;
    const dx = Math.max(56, Math.abs(p3x - p0x) * 0.42) * dirX;
    p1x = p0x + dx;
    p1y = p0y + laneOffset;
    p2x = p3x - dx;
    p2y = p3y + laneOffset;
  }

  const midX = 0.125 * p0x + 0.375 * p1x + 0.375 * p2x + 0.125 * p3x;
  const midY = 0.125 * p0y + 0.375 * p1y + 0.375 * p2y + 0.125 * p3y;

  return {
    d: `M ${p0x} ${p0y} C ${p1x} ${p1y}, ${p2x} ${p2y}, ${p3x} ${p3y}`,
    fromX: p0x,
    fromY: p0y,
    maxX: Math.max(p0x, p1x, p2x, p3x),
    maxY: Math.max(p0y, p1y, p2y, p3y),
    midX,
    midY,
    minX: Math.min(p0x, p1x, p2x, p3x),
    minY: Math.min(p0y, p1y, p2y, p3y),
    p1x,
    p1y,
    p2x,
    p2y,
    toX: p3x,
    toY: p3y,
    wireId: wire.wireId,
  };
}

const WIRE_PILL_CANDIDATE_T = [0.5, 0.34, 0.66, 0.24, 0.76, 0.18, 0.82];
const WIRE_PILL_OFFCURVE_T = [0.5, 0.34, 0.66];
const WIRE_PILL_NORMAL_OFFSETS = [28, -28, 48, -48, 72, -72, 96, -96];

function evaluateCubicBezierPoint(
  curve: HandoffWireCurveGeometry,
  t: number,
): { readonly x: number; readonly y: number } {
  const u = 1 - t;
  const u2 = u * u;
  const u3 = u2 * u;
  const t2 = t * t;
  const t3 = t2 * t;
  return {
    x:
      u3 * curve.fromX +
      3 * u2 * t * curve.p1x +
      3 * u * t2 * curve.p2x +
      t3 * curve.toX,
    y:
      u3 * curve.fromY +
      3 * u2 * t * curve.p1y +
      3 * u * t2 * curve.p2y +
      t3 * curve.toY,
  };
}

function evaluateCubicBezierNormal(
  curve: HandoffWireCurveGeometry,
  t: number,
): { readonly nx: number; readonly ny: number } {
  const u = 1 - t;
  const dx =
    3 * u * u * (curve.p1x - curve.fromX) +
    6 * u * t * (curve.p2x - curve.p1x) +
    3 * t * t * (curve.toX - curve.p2x);
  const dy =
    3 * u * u * (curve.p1y - curve.fromY) +
    6 * u * t * (curve.p2y - curve.p1y) +
    3 * t * t * (curve.toY - curve.p2y);
  const len = Math.hypot(dx, dy);
  if (len < 1e-4) {
    return { nx: 0, ny: -1 };
  }
  return { nx: -dy / len, ny: dx / len };
}

function computePillOverlapArea(
  pt: { readonly x: number; readonly y: number },
  obstacleRects: readonly {
    readonly left: number;
    readonly right: number;
    readonly top: number;
    readonly bottom: number;
  }[],
  pillHalfW: number,
  pillHalfH: number,
  margin: number,
): number {
  const pillLeft = pt.x - pillHalfW - margin;
  const pillRight = pt.x + pillHalfW + margin;
  const pillTop = pt.y - pillHalfH - margin;
  const pillBottom = pt.y + pillHalfH + margin;
  let totalArea = 0;
  for (const rect of obstacleRects) {
    const overlapW =
      Math.min(pillRight, rect.right) - Math.max(pillLeft, rect.left);
    if (overlapW <= 0) continue;
    const overlapH =
      Math.min(pillBottom, rect.bottom) - Math.max(pillTop, rect.top);
    if (overlapH <= 0) continue;
    totalArea += overlapW * overlapH;
  }
  return totalArea;
}

/**
 * Picks a collision-free point along a cubic handoff curve so wire pills
 * (especially actionable approval pills) avoid overlapping cards, live resize
 * handles, and previously placed pills while staying inside visible stage bounds
 * whenever possible (P2-11, R4-20, F15, F16).
 *
 * Ranking priority:
 * 1. Zero overlap AND full pill rect strictly inside `stageBounds` (closest to midpoint)
 * 2. Zero overlap anywhere (closest to midpoint)
 * 3. Minimum overlap area inside `stageBounds`
 * 4. Minimum overlap area anywhere
 */
export function findClearWirePillPosition(
  curve: HandoffWireCurveGeometry,
  obstacleRects: readonly {
    readonly left: number;
    readonly right: number;
    readonly top: number;
    readonly bottom: number;
  }[],
  pillHalfW: number,
  pillHalfH: number,
  stageBounds?: {
    readonly minX: number;
    readonly maxX: number;
    readonly minY: number;
    readonly maxY: number;
  } | null,
): { readonly x: number; readonly y: number } {
  const margin = 8;
  const padX = pillHalfW + margin + 1;
  const padY = pillHalfH + margin + 1;

  const isInsideStage = (pt: {
    readonly x: number;
    readonly y: number;
  }): boolean => {
    if (!stageBounds) return true;
    return (
      pt.x - pillHalfW >= stageBounds.minX &&
      pt.x + pillHalfW <= stageBounds.maxX &&
      pt.y - pillHalfH >= stageBounds.minY &&
      pt.y + pillHalfH <= stageBounds.maxY
    );
  };

  if (obstacleRects.length === 0) {
    const mid = { x: curve.midX, y: curve.midY };
    if (isInsideStage(mid) || !stageBounds) {
      return mid;
    }
    return {
      x: Math.max(
        stageBounds.minX + pillHalfW,
        Math.min(stageBounds.maxX - pillHalfW, mid.x),
      ),
      y: Math.max(
        stageBounds.minY + pillHalfH,
        Math.min(stageBounds.maxY - pillHalfH, mid.y),
      ),
    };
  }

  const best: {
    visibleClear: {
      readonly x: number;
      readonly y: number;
      readonly dist2: number;
    } | null;
    anyClear: {
      readonly x: number;
      readonly y: number;
      readonly dist2: number;
    } | null;
    visibleOverlap: {
      readonly x: number;
      readonly y: number;
      readonly overlap: number;
      readonly dist2: number;
    } | null;
    anyOverlap: {
      readonly x: number;
      readonly y: number;
      readonly overlap: number;
      readonly dist2: number;
    };
  } = {
    anyClear: null,
    anyOverlap: {
      dist2: 0,
      overlap: Infinity,
      x: curve.midX,
      y: curve.midY,
    },
    visibleClear: null,
    visibleOverlap: null,
  };

  const evaluateCandidate = (pt: {
    readonly x: number;
    readonly y: number;
  }): boolean => {
    const dx = pt.x - curve.midX;
    const dy = pt.y - curve.midY;
    const dist2 = dx * dx + dy * dy;
    const inside = isInsideStage(pt);
    const overlap = computePillOverlapArea(
      pt,
      obstacleRects,
      pillHalfW,
      pillHalfH,
      margin,
    );
    if (overlap === 0) {
      if (inside) {
        if (!best.visibleClear || dist2 < best.visibleClear.dist2) {
          best.visibleClear = { dist2, x: pt.x, y: pt.y };
        }
        return true;
      }
      if (!best.anyClear || dist2 < best.anyClear.dist2) {
        best.anyClear = { dist2, x: pt.x, y: pt.y };
      }
      return false;
    }
    if (inside) {
      if (
        !best.visibleOverlap ||
        overlap < best.visibleOverlap.overlap ||
        (overlap === best.visibleOverlap.overlap &&
          dist2 < best.visibleOverlap.dist2)
      ) {
        best.visibleOverlap = { dist2, overlap, x: pt.x, y: pt.y };
      }
    }
    if (
      overlap < best.anyOverlap.overlap ||
      (overlap === best.anyOverlap.overlap && dist2 < best.anyOverlap.dist2)
    ) {
      best.anyOverlap = { dist2, overlap, x: pt.x, y: pt.y };
    }
    return false;
  };

  // Phase 1: On-curve candidates
  for (const t of WIRE_PILL_CANDIDATE_T) {
    const pt =
      t === 0.5
        ? { x: curve.midX, y: curve.midY }
        : evaluateCubicBezierPoint(curve, t);
    if (evaluateCandidate(pt)) return pt;
  }

  // Phase 2: Small off-curve normal offsets
  for (const offset of WIRE_PILL_NORMAL_OFFSETS) {
    for (const t of WIRE_PILL_OFFCURVE_T) {
      const base =
        t === 0.5
          ? { x: curve.midX, y: curve.midY }
          : evaluateCubicBezierPoint(curve, t);
      const normal = evaluateCubicBezierNormal(curve, t);
      const pt = {
        x: Math.round((base.x + normal.nx * offset) * 100) / 100,
        y: Math.round((base.y + normal.ny * offset) * 100) / 100,
      };
      evaluateCandidate(pt);
    }
    if (best.visibleClear) {
      return { x: best.visibleClear.x, y: best.visibleClear.y };
    }
  }

  // Phase 3 (F15 & F16): Bounded obstacle-derived clearance + reachable gap +
  // full cluster-perimeter search so dense multi-row/column grids always find
  // either an interior vacant slot or a clean perimeter placement inside stageBounds.
  const derivedCandidates: Array<{
    readonly x: number;
    readonly y: number;
    readonly inside: boolean;
    readonly dist2: number;
  }> = [];
  const seenKeys = new Set<string>();

  const pushCandidate = (x: number, y: number) => {
    const rx = Math.round(x * 100) / 100;
    const ry = Math.round(y * 100) / 100;
    const key = `${rx}:${ry}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    const dx = rx - curve.midX;
    const dy = ry - curve.midY;
    derivedCandidates.push({
      dist2: dx * dx + dy * dy,
      inside: isInsideStage({ x: rx, y: ry }),
      x: rx,
      y: ry,
    });
  };

  const addEscapePointsForRect = (
    base: { readonly x: number; readonly y: number },
    normal: { readonly nx: number; readonly ny: number },
    rect: {
      readonly left: number;
      readonly right: number;
      readonly top: number;
      readonly bottom: number;
    },
  ) => {
    const cx = (rect.left + rect.right) / 2;
    const cy = (rect.top + rect.bottom) / 2;

    // Cardinal escapes aligned to base AND to obstacle center (reaches interior vacant cells!)
    pushCandidate(base.x, rect.top - padY);
    pushCandidate(base.x, rect.bottom + padY);
    pushCandidate(rect.left - padX, base.y);
    pushCandidate(rect.right + padX, base.y);
    pushCandidate(cx, rect.top - padY);
    pushCandidate(cx, rect.bottom + padY);
    pushCandidate(rect.left - padX, cy);
    pushCandidate(rect.right + padX, cy);

    // Corner-diagonal escapes
    pushCandidate(rect.left - padX, rect.top - padY);
    pushCandidate(rect.right + padX, rect.top - padY);
    pushCandidate(rect.left - padX, rect.bottom + padY);
    pushCandidate(rect.right + padX, rect.bottom + padY);

    // Exact normal-ray projection clearance beyond all 4 obstacle corners
    const corners = [
      [rect.left, rect.top],
      [rect.right, rect.top],
      [rect.left, rect.bottom],
      [rect.right, rect.bottom],
    ] as const;
    let minProj = Infinity;
    let maxProj = -Infinity;
    for (const [qx, qy] of corners) {
      const proj = (qx - base.x) * normal.nx + (qy - base.y) * normal.ny;
      if (proj < minProj) minProj = proj;
      if (proj > maxProj) maxProj = proj;
    }
    const pillNormalHalf =
      Math.abs(normal.nx) * padX + Math.abs(normal.ny) * padY;
    pushCandidate(
      base.x + normal.nx * (maxProj + pillNormalHalf),
      base.y + normal.ny * (maxProj + pillNormalHalf),
    );
    pushCandidate(
      base.x + normal.nx * (minProj - pillNormalHalf),
      base.y + normal.ny * (minProj - pillNormalHalf),
    );
  };

  // Probe the nearest obstacles around the midpoint to catch reachable interior
  // vacant cells (e.g. a single open slot inside a dense 7x8 grid — F15).
  const nearestObstacles = obstacleRects
    .map((rect) => {
      const cx = (rect.left + rect.right) / 2;
      const cy = (rect.top + rect.bottom) / 2;
      const dx = cx - curve.midX;
      const dy = cy - curve.midY;
      return { dist2: dx * dx + dy * dy, rect };
    })
    .sort((a, b) => a.dist2 - b.dist2)
    .slice(0, 36);

  const midPt = { x: curve.midX, y: curve.midY };
  const midNormal = evaluateCubicBezierNormal(curve, 0.5);
  for (const item of nearestObstacles) {
    const r = item.rect;
    const cx = (r.left + r.right) / 2;
    const cy = (r.top + r.bottom) / 2;
    pushCandidate(cx, r.top - padY);
    pushCandidate(cx, r.bottom + padY);
    pushCandidate(r.left - padX, cy);
    pushCandidate(r.right + padX, cy);
  }

  // Expand touching obstacle cluster to fixed point (bounded at 16 passes) to
  // guarantee clean cluster-perimeter escapes even when no interior gap exists.
  for (const t of WIRE_PILL_OFFCURVE_T) {
    const base = t === 0.5 ? midPt : evaluateCubicBezierPoint(curve, t);
    const normal = t === 0.5 ? midNormal : evaluateCubicBezierNormal(curve, t);

    let clusterLeft = base.x - padX;
    let clusterRight = base.x + padX;
    let clusterTop = base.y - padY;
    let clusterBottom = base.y + padY;
    let foundBlocking = false;

    for (const rect of obstacleRects) {
      const overlapsBase =
        Math.min(base.x + padX, rect.right) >
          Math.max(base.x - padX, rect.left) &&
        Math.min(base.y + padY, rect.bottom) >
          Math.max(base.y - padY, rect.top);
      if (!overlapsBase) continue;
      foundBlocking = true;
      addEscapePointsForRect(base, normal, rect);
      if (rect.left < clusterLeft) clusterLeft = rect.left;
      if (rect.right > clusterRight) clusterRight = rect.right;
      if (rect.top < clusterTop) clusterTop = rect.top;
      if (rect.bottom > clusterBottom) clusterBottom = rect.bottom;
    }

    if (foundBlocking) {
      for (let pass = 0; pass < 16; pass += 1) {
        let expanded = false;
        const probeLeft = clusterLeft - padX * 2;
        const probeRight = clusterRight + padX * 2;
        const probeTop = clusterTop - padY * 2;
        const probeBottom = clusterBottom + padY * 2;
        for (const rect of obstacleRects) {
          const touches =
            Math.min(probeRight, rect.right) > Math.max(probeLeft, rect.left) &&
            Math.min(probeBottom, rect.bottom) > Math.max(probeTop, rect.top);
          if (!touches) continue;
          if (rect.left < clusterLeft) {
            clusterLeft = rect.left;
            expanded = true;
          }
          if (rect.right > clusterRight) {
            clusterRight = rect.right;
            expanded = true;
          }
          if (rect.top < clusterTop) {
            clusterTop = rect.top;
            expanded = true;
          }
          if (rect.bottom > clusterBottom) {
            clusterBottom = rect.bottom;
            expanded = true;
          }
        }
        if (pass < 3 || !expanded) {
          addEscapePointsForRect(base, normal, {
            bottom: clusterBottom,
            left: clusterLeft,
            right: clusterRight,
            top: clusterTop,
          });
        }
        if (!expanded) break;
      }
    }
  }

  // Evaluate visible candidates first (sorted by distance to midpoint), then
  // off-stage candidates, capped at a bounded budget of 200 evaluations.
  derivedCandidates.sort((a, b) => {
    if (a.inside !== b.inside) return a.inside ? -1 : 1;
    return a.dist2 - b.dist2;
  });

  const maxEvaluations = Math.min(derivedCandidates.length, 200);
  for (let i = 0; i < maxEvaluations; i += 1) {
    const cand = derivedCandidates[i]!;
    if (evaluateCandidate(cand)) {
      return { x: cand.x, y: cand.y };
    }
    // If we already finished all inside-stage candidates and found a clear one, stop early.
    if (!cand.inside && best.anyClear) {
      break;
    }
  }

  const chosenClear = best.visibleClear ?? best.anyClear;
  if (chosenClear) {
    return { x: chosenClear.x, y: chosenClear.y };
  }
  const chosenFallback = best.visibleOverlap ?? best.anyOverlap;
  return { x: chosenFallback.x, y: chosenFallback.y };
}
