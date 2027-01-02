import type { HandoffLaneGeometry, HandoffPoint } from "./handoff-lanes";

export interface HandoffObstacleRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

interface CurveCandidate {
  readonly start: HandoffPoint;
  readonly control: HandoffPoint;
  readonly end: HandoffPoint;
}

function evalCurve(
  p0: HandoffPoint,
  p1: HandoffPoint,
  p2: HandoffPoint,
  t: number,
): HandoffPoint {
  const u = 1 - t;
  return {
    x: u * u * p0.x + 2 * u * t * p1.x + t * t * p2.x,
    y: u * u * p0.y + 2 * u * t * p1.y + t * t * p2.y,
  };
}

function countCurveObstacleHits(
  start: HandoffPoint,
  control: HandoffPoint,
  end: HandoffPoint,
  obstacles: readonly HandoffObstacleRect[],
): number {
  if (obstacles.length === 0) return 0;
  let hits = 0;
  const steps = 14;
  for (let i = 1; i < steps; i++) {
    const pt = evalCurve(start, control, end, i / steps);
    for (let j = 0; j < obstacles.length; j++) {
      const r = obstacles[j]!;
      const insetX = Math.min(8, r.width * 0.08);
      const insetY = Math.min(6, r.height * 0.08);
      if (
        pt.x >= r.left + insetX &&
        pt.x <= r.left + r.width - insetX &&
        pt.y >= r.top + insetY &&
        pt.y <= r.top + r.height - insetY
      ) {
        hits += 1;
        break;
      }
    }
  }
  return hits;
}

function buildGeometryFromPoints(
  start: HandoffPoint,
  control: HandoffPoint,
  end: HandoffPoint,
  floorDropY = 66,
): HandoffLaneGeometry {
  const fmt = (n: number) => Math.round(n * 10) / 10;
  const midpoint = evalCurve(start, control, end, 0.5);
  const floorStart: HandoffPoint = {
    x: start.x,
    y: start.y + floorDropY * 0.55,
  };
  const floorEnd: HandoffPoint = { x: end.x, y: end.y + floorDropY * 0.55 };
  const floorControl: HandoffPoint = {
    x: control.x,
    y: (floorStart.y + floorEnd.y) * 0.5,
  };
  return {
    control,
    end,
    floorControl,
    floorEnd,
    floorPathD: `M ${fmt(floorStart.x)} ${fmt(floorStart.y)} Q ${fmt(floorControl.x)} ${fmt(floorControl.y)} ${fmt(floorEnd.x)} ${fmt(floorEnd.y)}`,
    floorStart,
    midpoint,
    pathD: `M ${fmt(start.x)} ${fmt(start.y)} Q ${fmt(control.x)} ${fmt(control.y)} ${fmt(end.x)} ${fmt(end.y)}`,
    start,
  };
}

function discoverGutterChannels(
  rects: readonly HandoffObstacleRect[],
  stageWidth: number,
) {
  let minLeft = Infinity;
  let maxRight = -Infinity;
  const gutterXs: number[] = [];
  for (let i = 0; i < rects.length; i++) {
    const a = rects[i]!;
    if (a.left < minLeft) minLeft = a.left;
    if (a.left + a.width > maxRight) maxRight = a.left + a.width;
    for (let j = 0; j < rects.length; j++) {
      if (i === j) continue;
      const b = rects[j]!;
      const gap = b.left - (a.left + a.width);
      if (gap >= 6 && gap <= 80) {
        const gx = a.left + a.width + gap * 0.5;
        if (!gutterXs.some((prev) => Math.abs(prev - gx) < 12)) {
          gutterXs.push(gx);
        }
      }
    }
  }
  const outerLeftX = Math.max(4, minLeft - 10);
  const outerRightX = Math.min(
    Math.max(stageWidth - 4, maxRight + 10),
    maxRight + 10,
  );
  return { gutterXs, outerLeftX, outerRightX };
}

function buildRouteCandidates(
  baseGeo: HandoffLaneGeometry,
  fromBounds: HandoffObstacleRect | undefined,
  toBounds: HandoffObstacleRect | undefined,
  gutterXs: readonly number[],
  outerLeftX: number,
  outerRightX: number,
  stageHeight: number,
): CurveCandidate[] {
  const candidates: CurveCandidate[] = [];
  const midY = (baseGeo.start.y + baseGeo.end.y) * 0.5;
  const clampY = (y: number) =>
    Math.max(-10, Math.min(Math.max(24, stageHeight - 6), y));

  if (fromBounds && toBounds) {
    const fromMidY = fromBounds.top + fromBounds.height * 0.5;
    const toMidY = toBounds.top + toBounds.height * 0.5;
    for (const gx of gutterXs) {
      const fromRight = gx >= fromBounds.left + fromBounds.width * 0.5;
      const toRight = gx >= toBounds.left + toBounds.width * 0.5;
      const s: HandoffPoint = {
        x: fromRight
          ? fromBounds.left + fromBounds.width + 2
          : fromBounds.left - 2,
        y: fromMidY,
      };
      const e: HandoffPoint = {
        x: toRight ? toBounds.left + toBounds.width + 2 : toBounds.left - 2,
        y: toMidY,
      };
      candidates.push({
        start: s,
        control: { x: gx, y: clampY((s.y + e.y) * 0.5) },
        end: e,
      });
    }
    candidates.push(
      {
        start: { x: fromBounds.left - 2, y: fromMidY },
        control: { x: outerLeftX, y: clampY(midY) },
        end: { x: toBounds.left - 2, y: toMidY },
      },
      {
        start: { x: fromBounds.left + fromBounds.width + 2, y: fromMidY },
        control: { x: outerRightX, y: clampY(midY) },
        end: { x: toBounds.left + toBounds.width + 2, y: toMidY },
      },
    );
  }

  for (const cx of [...gutterXs, outerLeftX, outerRightX]) {
    candidates.push({
      start: baseGeo.start,
      control: { x: cx, y: clampY(midY) },
      end: baseGeo.end,
    });
  }
  return candidates;
}

/**
 * Checks whether a quadratic handoff arc cuts through any intermediate card's
 * body rectangle. If so, reroutes smoothly through an inter-column gutter or
 * outer channel anchor so arcs never slice across avatars, titles, or badges.
 */
export function routeHandoffLaneAroundCards(
  baseGeo: HandoffLaneGeometry,
  fromBounds: HandoffObstacleRect | undefined,
  toBounds: HandoffObstacleRect | undefined,
  obstacles: readonly HandoffObstacleRect[],
  stageWidth: number,
  stageHeight: number,
): HandoffLaneGeometry {
  if (obstacles.length === 0) return baseGeo;
  const baseHits = countCurveObstacleHits(
    baseGeo.start,
    baseGeo.control,
    baseGeo.end,
    obstacles,
  );
  if (baseHits === 0) return baseGeo;

  const allRects: HandoffObstacleRect[] = [
    ...obstacles,
    ...(fromBounds ? [fromBounds] : []),
    ...(toBounds ? [toBounds] : []),
  ];
  const { gutterXs, outerLeftX, outerRightX } = discoverGutterChannels(
    allRects,
    stageWidth,
  );
  const candidates = buildRouteCandidates(
    baseGeo,
    fromBounds,
    toBounds,
    gutterXs,
    outerLeftX,
    outerRightX,
    stageHeight,
  );

  let bestGeo = baseGeo;
  let bestHits = baseHits;
  let bestScore = Infinity;
  for (const c of candidates) {
    const hits = countCurveObstacleHits(c.start, c.control, c.end, obstacles);
    const len =
      Math.hypot(c.control.x - c.start.x, c.control.y - c.start.y) +
      Math.hypot(c.end.x - c.control.x, c.end.y - c.control.y);
    if (hits < bestHits || (hits === bestHits && len < bestScore)) {
      bestHits = hits;
      bestScore = len;
      bestGeo = buildGeometryFromPoints(c.start, c.control, c.end);
    }
  }
  return bestGeo;
}
