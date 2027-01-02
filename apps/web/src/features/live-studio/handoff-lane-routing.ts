import type { HandoffLaneGeometry, HandoffPoint } from "./handoff-lanes";

export interface HandoffObstacleRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface HandoffLaneRoutingOptions {
  /** Signed direction (`1` or `-1`) ensuring reciprocal `A -> B` and `B -> A` split. */
  readonly directionSign?: 1 | -1;
  /** Zero-based index for duplicate directed edges between the same actor pair. */
  readonly parallelIndex?: number;
}

interface ChannelCorridor {
  readonly x: number;
  readonly halfWidth: number;
  readonly kind: "gutter" | "outer_left" | "outer_right";
}

interface CurveCandidate {
  readonly start: HandoffPoint;
  readonly control: HandoffPoint;
  readonly end: HandoffPoint;
}

const MIN_OUTER_CHANNEL_CLEARANCE = 16;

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
): ChannelCorridor[] {
  let minLeft = Infinity;
  let maxRight = -Infinity;
  const channels: ChannelCorridor[] = [];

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
        if (!channels.some((prev) => Math.abs(prev.x - gx) < 12)) {
          channels.push({ halfWidth: gap * 0.5, kind: "gutter", x: gx });
        }
      }
    }
  }

  // Only emit outer corridors when there is enough clear margin (protects
  // single-column 375px viewports from hugging x=-2..4 off-stage).
  if (Number.isFinite(minLeft) && minLeft >= MIN_OUTER_CHANNEL_CLEARANCE) {
    const outerLeftX = Math.max(4, minLeft - Math.min(10, minLeft * 0.5));
    channels.push({
      halfWidth: Math.max(4, minLeft * 0.4),
      kind: "outer_left",
      x: outerLeftX,
    });
  }
  const rightClear = Number.isFinite(maxRight) ? stageWidth - maxRight : 0;
  if (rightClear >= MIN_OUTER_CHANNEL_CLEARANCE) {
    const outerRightX = Math.min(
      stageWidth - 4,
      maxRight + Math.min(10, rightClear * 0.5),
    );
    channels.push({
      halfWidth: Math.max(4, rightClear * 0.4),
      kind: "outer_right",
      x: outerRightX,
    });
  }

  return channels;
}

function clampStageX(x: number, stageWidth: number): number {
  const maxX = Math.max(2, stageWidth - 2);
  return Math.max(2, Math.min(maxX, x));
}

function clampAnchorY(bounds: HandoffObstacleRect, y: number): number {
  const pad = Math.min(12, bounds.height * 0.25);
  return Math.max(
    bounds.top + pad,
    Math.min(bounds.top + bounds.height - pad, y),
  );
}

function buildRouteCandidates(
  baseGeo: HandoffLaneGeometry,
  fromBounds: HandoffObstacleRect | undefined,
  toBounds: HandoffObstacleRect | undefined,
  channels: readonly ChannelCorridor[],
  stageWidth: number,
  stageHeight: number,
  sign: 1 | -1,
  parallelIndex: number,
): CurveCandidate[] {
  const candidates: CurveCandidate[] = [];
  const midY = (baseGeo.start.y + baseGeo.end.y) * 0.5;
  const clampY = (y: number) =>
    Math.max(-10, Math.min(Math.max(24, stageHeight - 6), y));
  const rawLaneShift = sign * (8 + parallelIndex * 10);
  const anchorDy = sign * Math.min(26, 8 + parallelIndex * 8);

  const channelControlX = (ch: ChannelCorridor) => {
    const maxShift = Math.max(6, Math.min(28, ch.halfWidth + 4));
    const clampedShift = Math.max(-maxShift, Math.min(maxShift, rawLaneShift));
    return clampStageX(ch.x + clampedShift, stageWidth);
  };

  if (fromBounds && toBounds) {
    const fromY = clampAnchorY(
      fromBounds,
      fromBounds.top + fromBounds.height * 0.5 + anchorDy,
    );
    const toY = clampAnchorY(
      toBounds,
      toBounds.top + toBounds.height * 0.5 + anchorDy,
    );
    for (const ch of channels) {
      const fromRight =
        ch.kind === "outer_right"
          ? true
          : ch.kind === "outer_left"
            ? false
            : ch.x >= fromBounds.left + fromBounds.width * 0.5;
      const toRight =
        ch.kind === "outer_right"
          ? true
          : ch.kind === "outer_left"
            ? false
            : ch.x >= toBounds.left + toBounds.width * 0.5;
      const s: HandoffPoint = {
        x: clampStageX(
          fromRight
            ? fromBounds.left + fromBounds.width + 2
            : fromBounds.left - 2,
          stageWidth,
        ),
        y: fromY,
      };
      const e: HandoffPoint = {
        x: clampStageX(
          toRight ? toBounds.left + toBounds.width + 2 : toBounds.left - 2,
          stageWidth,
        ),
        y: toY,
      };
      candidates.push({
        control: { x: channelControlX(ch), y: clampY((s.y + e.y) * 0.5) },
        end: e,
        start: s,
      });
    }
  }

  for (const ch of channels) {
    candidates.push({
      control: { x: channelControlX(ch), y: clampY(midY + anchorDy * 0.5) },
      end: baseGeo.end,
      start: baseGeo.start,
    });
  }
  return candidates;
}

/**
 * Checks whether a quadratic handoff arc cuts through any intermediate card's
 * body rectangle. If so, reroutes smoothly through an inter-column gutter or
 * sufficiently wide outer channel while keeping reciprocal (`A -> B` vs `B -> A`)
 * and parallel lanes cleanly separated.
 */
export function routeHandoffLaneAroundCards(
  baseGeo: HandoffLaneGeometry,
  fromBounds: HandoffObstacleRect | undefined,
  toBounds: HandoffObstacleRect | undefined,
  obstacles: readonly HandoffObstacleRect[],
  stageWidth: number,
  stageHeight: number,
  options?: HandoffLaneRoutingOptions,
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
  const channels = discoverGutterChannels(allRects, stageWidth);
  if (channels.length === 0) return baseGeo;

  const dy = baseGeo.end.y - baseGeo.start.y;
  const dx = baseGeo.end.x - baseGeo.start.x;
  const sign: 1 | -1 =
    options?.directionSign ??
    (Math.abs(dy) >= 1 ? (dy > 0 ? 1 : -1) : dx >= 0 ? 1 : -1);
  const parallelIndex = Math.max(0, options?.parallelIndex ?? 0);

  const candidates = buildRouteCandidates(
    baseGeo,
    fromBounds,
    toBounds,
    channels,
    stageWidth,
    stageHeight,
    sign,
    parallelIndex,
  );

  let bestGeo = baseGeo;
  let bestHits = baseHits;
  let bestScore = Infinity;
  for (const c of candidates) {
    const hits = countCurveObstacleHits(c.start, c.control, c.end, obstacles);
    // Only reroute when a candidate strictly reduces card-body intersections.
    if (hits >= baseHits) continue;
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
