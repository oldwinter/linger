import type {
  BoxAnnotation,
  MediaAnnotationItem,
  PinAnnotation,
} from "./media-annotation-types";

/**
 * WCAG AA high-contrast crimson marker accent (`#c81e2c` with `#ffffff` text
 * yields ~5.62:1 contrast ratio, shared across live preview and PNG export).
 */
export const ANNOTATION_MARKER_FILL = "#c81e2c";
export const ANNOTATION_MARKER_FILL_SOFT = "rgba(200, 30, 44, 0.14)";
export const ANNOTATION_MARKER_RING = "#ffffff";
export const ANNOTATION_MARKER_SHADOW = "rgba(15, 17, 23, 0.44)";

export interface MarkerMetrics {
  readonly boxBadgeRadius: number;
  readonly edgePad: number;
  readonly pinRadius: number;
  readonly strokeWidth: number;
  readonly unit: number;
}

export interface ResolvedPinPlacement {
  readonly anchorX: number;
  readonly anchorY: number;
  readonly badgeX: number;
  readonly badgeY: number;
  readonly hasCallout: boolean;
  readonly id: string;
  readonly number: number;
  readonly radius: number;
}

export interface ResolvedBoxPlacement {
  readonly badgeX: number;
  readonly badgeY: number;
  readonly height: number;
  readonly id: string;
  readonly number: number;
  readonly radius: number;
  readonly width: number;
  readonly x: number;
  readonly y: number;
}

export type TimestampCorner =
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right";

export interface TimestampPillGeometry {
  readonly corner: TimestampCorner;
  readonly dotGap: number;
  readonly dotRadius: number;
  readonly fontSize: number;
  readonly height: number;
  readonly padX: number;
  readonly padY: number;
  readonly width: number;
  readonly x: number;
  readonly y: number;
}

function clamp(value: number, min: number, max: number): number {
  if (min > max) return (min + max) / 2;
  return Math.min(max, Math.max(min, value));
}

function clampNorm(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * Computes responsive marker radii clamped against `Math.min(width, height)`
 * so even ultra-narrow or ultra-flat images (e.g. `2048x32` or `32x2048`)
 * keep every badge strictly inside canvas bounds.
 */
export function computeMarkerMetrics(
  width: number,
  height: number,
): MarkerMetrics {
  const safeWidth = Math.max(1, width);
  const safeHeight = Math.max(1, height);
  const unit = Math.min(
    2.1,
    Math.max(0.75, Math.max(safeWidth, safeHeight) / 1000),
  );
  const minEdge = Math.min(safeWidth, safeHeight);
  const maxSafeRadius = Math.max(3, Math.floor((minEdge - 2) / 2));
  const pinRadius = Math.min(
    maxSafeRadius,
    Math.max(12, Math.round(unit * 16.5)),
  );
  const boxBadgeRadius = Math.min(
    maxSafeRadius,
    Math.max(11, Math.round(unit * 15)),
  );
  const edgePad = Math.min(
    4,
    Math.max(0, Math.floor((minEdge - pinRadius * 2) / 2)),
  );
  const strokeWidth = Math.min(
    Math.max(1.5, minEdge * 0.12),
    Math.max(2.5, Math.round(unit * 3.4)),
  );
  return {
    boxBadgeRadius,
    edgePad,
    pinRadius,
    strokeWidth,
    unit,
  };
}

/**
 * Computes exact pixel placements for all pins, clamping badges inside the
 * canvas bounds, separating overlapping edge-clamped badges deterministically,
 * and flagging `hasCallout` whenever a badge shifts away from its raw anchor
 * so a leader line & dot point precisely to the original normalized coordinate.
 */
export function resolvePinPlacements(
  pins: readonly PinAnnotation[],
  width: number,
  height: number,
): ResolvedPinPlacement[] {
  const safeWidth = Math.max(1, width);
  const safeHeight = Math.max(1, height);
  const metrics = computeMarkerMetrics(safeWidth, safeHeight);
  const { edgePad, pinRadius } = metrics;
  const minX = Math.min(safeWidth / 2, pinRadius + edgePad);
  const maxX = Math.max(safeWidth / 2, safeWidth - pinRadius - edgePad);
  const minY = Math.min(safeHeight / 2, pinRadius + edgePad);
  const maxY = Math.max(safeHeight / 2, safeHeight - pinRadius - edgePad);

  const placements = pins.map((pin) => {
    const anchorX = clampNorm(pin.x) * safeWidth;
    const anchorY = clampNorm(pin.y) * safeHeight;
    const badgeX = clamp(anchorX, minX, maxX);
    const badgeY = clamp(anchorY, minY, maxY);
    return {
      anchorX,
      anchorY,
      badgeX,
      badgeY,
      hasCallout: Math.hypot(badgeX - anchorX, badgeY - anchorY) > 1.5,
      id: pin.id,
      number: pin.number,
      radius: pinRadius,
    };
  });

  // Separate pins whose clamped badge centers collide (e.g. (0, 0) vs (1%, 1%)).
  const minSeparation = pinRadius * 2.15;
  for (let pass = 0; pass < 4; pass += 1) {
    let adjusted = false;
    for (let i = 0; i < placements.length; i += 1) {
      for (let j = i + 1; j < placements.length; j += 1) {
        const first = placements[i]!;
        const second = placements[j]!;
        const dx = second.badgeX - first.badgeX;
        const dy = second.badgeY - first.badgeY;
        const dist = Math.hypot(dx, dy);
        if (dist >= minSeparation) continue;

        // Pick a deterministic direction away from the anchor delta (or diagonal fallback).
        const anchorDx = second.anchorX - first.anchorX;
        const anchorDy = second.anchorY - first.anchorY;
        const anchorDist = Math.hypot(anchorDx, anchorDy);
        let ux: number;
        let uy: number;
        if (dist > 0.5) {
          ux = dx / dist;
          uy = dy / dist;
        } else if (anchorDist > 0.25) {
          ux = anchorDx / anchorDist;
          uy = anchorDy / anchorDist;
        } else {
          ux = 0.78;
          uy = 0.62;
        }

        const push = minSeparation - dist;
        // Prefer nudging the second pin outward from the first; if constrained
        // by a wall, try sliding along the longer axis inside bounds.
        const nextSecondX = clamp(second.badgeX + ux * push, minX, maxX);
        const nextSecondY = clamp(second.badgeY + uy * push, minY, maxY);
        if (
          Math.hypot(nextSecondX - first.badgeX, nextSecondY - first.badgeY) >
          dist + 0.5
        ) {
          second.badgeX = nextSecondX;
          second.badgeY = nextSecondY;
          adjusted = true;
        } else {
          const altX = clamp(
            second.badgeX + (safeWidth >= safeHeight ? push : 0),
            minX,
            maxX,
          );
          const altY = clamp(
            second.badgeY + (safeHeight > safeWidth ? push : 0),
            minY,
            maxY,
          );
          if (
            Math.hypot(altX - first.badgeX, altY - first.badgeY) >
            dist + 0.5
          ) {
            second.badgeX = altX;
            second.badgeY = altY;
            adjusted = true;
          }
        }
      }
    }
    if (!adjusted) break;
  }

  for (const item of placements) {
    item.hasCallout =
      Math.hypot(item.badgeX - item.anchorX, item.badgeY - item.anchorY) > 1.5;
  }

  return placements;
}

/**
 * Computes exact pixel geometry for a highlight box and its clamped corner
 * badge, keeping both strictly within `[0, width] x [0, height]`.
 */
export function resolveBoxPlacement(
  box: BoxAnnotation,
  width: number,
  height: number,
): ResolvedBoxPlacement {
  const safeWidth = Math.max(1, width);
  const safeHeight = Math.max(1, height);
  const metrics = computeMarkerMetrics(safeWidth, safeHeight);
  const { boxBadgeRadius, edgePad } = metrics;
  const x = clampNorm(box.x) * safeWidth;
  const y = clampNorm(box.y) * safeHeight;
  const boxW = clampNorm(box.width) * safeWidth;
  const boxH = clampNorm(box.height) * safeHeight;
  const minX = Math.min(safeWidth / 2, boxBadgeRadius + edgePad);
  const maxX = Math.max(safeWidth / 2, safeWidth - boxBadgeRadius - edgePad);
  const minY = Math.min(safeHeight / 2, boxBadgeRadius + edgePad);
  const maxY = Math.max(safeHeight / 2, safeHeight - boxBadgeRadius - edgePad);
  return {
    badgeX: clamp(x, minX, maxX),
    badgeY: clamp(y, minY, maxY),
    height: boxH,
    id: box.id,
    number: box.number,
    radius: boxBadgeRadius,
    width: boxW,
    x,
    y,
  };
}

interface ObstacleRect {
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
}

function overlapArea(a: ObstacleRect, b: ObstacleRect): number {
  const w = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const h = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return w * h;
}

/**
 * Chooses the cleanest corner (`top-left`, `top-right`, `bottom-left`,
 * `bottom-right`) for the video timestamp pill so it avoids overlapping
 * annotation pins and boxes in both live preview and exported PNGs.
 */
export function resolveTimestampBadgePlacement(input: {
  readonly annotations: readonly MediaAnnotationItem[];
  readonly height: number;
  readonly label: string;
  readonly measuredTextWidth?: number;
  readonly width: number;
}): TimestampPillGeometry {
  const safeWidth = Math.max(1, input.width);
  const safeHeight = Math.max(1, input.height);
  const metrics = computeMarkerMetrics(safeWidth, safeHeight);
  const scaleCap = Math.min(1, safeHeight / 80, safeWidth / 220);
  const unit = metrics.unit * Math.max(0.45, scaleCap);
  const fontSize = Math.max(10, Math.round(unit * 19));
  const padX = Math.max(7, Math.round(unit * 15));
  const padY = Math.max(4, Math.round(unit * 9));
  const dotRadius = Math.max(2.5, Math.round(unit * 5));
  const dotGap = Math.max(5, Math.round(unit * 10));
  const margin = Math.max(
    4,
    Math.min(Math.round(unit * 18), Math.floor(safeHeight * 0.12)),
  );
  const approxTextWidth =
    input.measuredTextWidth ?? input.label.length * fontSize * 0.62;
  const pillWidth = Math.min(
    safeWidth - margin * 2,
    padX * 2 + dotRadius * 2 + dotGap + approxTextWidth,
  );
  const pillHeight = Math.min(safeHeight - margin * 2, fontSize + padY * 2);

  const pins = input.annotations.filter(
    (item): item is PinAnnotation => item.kind === "pin",
  );
  const boxes = input.annotations.filter(
    (item): item is BoxAnnotation => item.kind === "box",
  );
  const pinPlacements = resolvePinPlacements(pins, safeWidth, safeHeight);
  const clearance = Math.max(4, Math.round(metrics.unit * 8));
  const obstacles: ObstacleRect[] = [
    ...pinPlacements.map((pin) => ({
      bottom: Math.max(pin.badgeY + pin.radius, pin.anchorY) + clearance,
      left: Math.min(pin.badgeX - pin.radius, pin.anchorX) - clearance,
      right: Math.max(pin.badgeX + pin.radius, pin.anchorX) + clearance,
      top: Math.min(pin.badgeY - pin.radius, pin.anchorY) - clearance,
    })),
    ...boxes.map((box) => {
      const resolved = resolveBoxPlacement(box, safeWidth, safeHeight);
      return {
        bottom:
          Math.max(
            resolved.y + resolved.height,
            resolved.badgeY + resolved.radius,
          ) + clearance,
        left:
          Math.min(resolved.x, resolved.badgeX - resolved.radius) - clearance,
        right:
          Math.max(
            resolved.x + resolved.width,
            resolved.badgeX + resolved.radius,
          ) + clearance,
        top:
          Math.min(resolved.y, resolved.badgeY - resolved.radius) - clearance,
      };
    }),
  ];

  const corners: readonly {
    readonly corner: TimestampCorner;
    readonly x: number;
    readonly y: number;
  }[] = [
    { corner: "top-left", x: margin, y: margin },
    {
      corner: "top-right",
      x: Math.max(margin, safeWidth - margin - pillWidth),
      y: margin,
    },
    {
      corner: "bottom-left",
      x: margin,
      y: Math.max(margin, safeHeight - margin - pillHeight),
    },
    {
      corner: "bottom-right",
      x: Math.max(margin, safeWidth - margin - pillWidth),
      y: Math.max(margin, safeHeight - margin - pillHeight),
    },
  ];

  let best = corners[0]!;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const candidate of corners) {
    const rect: ObstacleRect = {
      bottom: candidate.y + pillHeight,
      left: candidate.x,
      right: candidate.x + pillWidth,
      top: candidate.y,
    };
    const score = obstacles.reduce(
      (sum, obstacle) => sum + overlapArea(rect, obstacle),
      0,
    );
    if (score === 0) {
      best = candidate;
      break;
    }
    if (score < bestScore) {
      bestScore = score;
      best = candidate;
    }
  }

  return {
    corner: best.corner,
    dotGap,
    dotRadius,
    fontSize,
    height: pillHeight,
    padX,
    padY,
    width: pillWidth,
    x: best.x,
    y: best.y,
  };
}
