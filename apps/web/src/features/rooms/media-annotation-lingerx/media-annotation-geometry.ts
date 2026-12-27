import {
  MAX_EXPORT_EDGE_PX,
  computeScaledDimensions,
} from "./media-annotation-model";
import type {
  BoxAnnotation,
  MediaAnnotationItem,
  PinAnnotation,
  RedactAnnotation,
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
  readonly anchorDotRadius: number;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly badgeX: number;
  readonly badgeY: number;
  readonly calloutStartX: number;
  readonly calloutStartY: number;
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

export type TimestampOrientation = "horizontal" | "vertical";

export interface TimestampPillGeometry {
  readonly corner: TimestampCorner;
  readonly dotGap: number;
  readonly dotRadius: number;
  readonly fontSize: number;
  readonly height: number;
  readonly maxTextWidth: number;
  readonly orientation: TimestampOrientation;
  readonly padX: number;
  readonly padY: number;
  readonly width: number;
  readonly x: number;
  readonly y: number;
}

export interface CanonicalTimestampPlacement {
  readonly exportHeight: number;
  readonly exportWidth: number;
  readonly pill: TimestampPillGeometry;
}

export function formatTimestampFont(fontSize: number): string {
  return `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
}

let sharedMeasureCanvas: HTMLCanvasElement | null = null;
let lastMeasuredContext: CanvasRenderingContext2D | null = null;
const measuredWidthCache = new Map<string, number>();

function getSharedMeasureContext(): CanvasRenderingContext2D | null {
  if (typeof document === "undefined") return null;
  try {
    if (!sharedMeasureCanvas) {
      sharedMeasureCanvas = document.createElement("canvas");
    }
    return sharedMeasureCanvas.getContext("2d");
  } catch {
    return null;
  }
}

/**
 * Measures video timestamp text width with the exact Canvas 2D font used on
 * export, caching measurements per active context instance and falling back
 * to `undefined` only in environments without Canvas 2D support.
 */
export function measureTimestampTextWidth(
  label: string,
  fontSize: number,
  ctx?: CanvasRenderingContext2D | null,
): number | undefined {
  const activeCtx = ctx ?? getSharedMeasureContext();
  if (!activeCtx || typeof activeCtx.measureText !== "function") {
    return undefined;
  }
  const font = formatTimestampFont(fontSize);
  const cacheKey = `${font}\0${label}`;
  if (!ctx) {
    if (lastMeasuredContext !== activeCtx) {
      measuredWidthCache.clear();
      lastMeasuredContext = activeCtx;
    } else {
      const cached = measuredWidthCache.get(cacheKey);
      if (cached !== undefined) return cached;
    }
  }
  try {
    activeCtx.font = font;
    const width = activeCtx.measureText(label).width;
    if (!Number.isFinite(width) || width <= 0) return undefined;
    if (!ctx) {
      if (measuredWidthCache.size > 256) measuredWidthCache.clear();
      measuredWidthCache.set(cacheKey, width);
    }
    return width;
  } catch {
    return undefined;
  }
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

const EIGHT_DIRECTIONS: readonly (readonly [number, number])[] = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
  [-Math.SQRT1_2, -Math.SQRT1_2],
  [-Math.SQRT1_2, Math.SQRT1_2],
  [Math.SQRT1_2, -Math.SQRT1_2],
  [Math.SQRT1_2, Math.SQRT1_2],
];

const RING_MULTIPLIERS: readonly number[] = [
  1.0, 1.35, 1.8, 2.3, 2.9, 3.6, 4.5, 5.6,
];

function computeIdealBadgeCenter(input: {
  readonly anchorX: number;
  readonly anchorY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly minCalloutDist: number;
  readonly minX: number;
  readonly minY: number;
}): { readonly needsCallout: boolean; readonly x: number; readonly y: number } {
  const { anchorX, anchorY, maxX, maxY, minCalloutDist, minX, minY } = input;
  const clampedX = clamp(anchorX, minX, maxX);
  const clampedY = clamp(anchorY, minY, maxY);
  const rawShift = Math.hypot(clampedX - anchorX, clampedY - anchorY);

  // Interior anchor: badge sits right on the exact anchor with no callout needed.
  if (rawShift <= 0.5) {
    return { needsCallout: false, x: anchorX, y: anchorY };
  }

  // Edge/corner anchor already displaced far enough to expose leader stem + dot.
  if (rawShift >= minCalloutDist) {
    return { needsCallout: true, x: clampedX, y: clampedY };
  }

  // Push badge cleanly inward along the edge normal so its circle never covers
  // the exact anchor dot and leader stem.
  const inX = (clampedX - anchorX) / rawShift;
  const inY = (clampedY - anchorY) / rawShift;
  const pushedX = clamp(anchorX + inX * minCalloutDist, minX, maxX);
  const pushedY = clamp(anchorY + inY * minCalloutDist, minY, maxY);
  if (
    Math.hypot(pushedX - anchorX, pushedY - anchorY) >=
    minCalloutDist - 0.5
  ) {
    return { needsCallout: true, x: pushedX, y: pushedY };
  }

  // Thin strip fallback (e.g. 2048x32 or 32x2048): pick the closest in-bounds
  // direction along the available axis that still exposes the callout cleanly.
  let bestX = pushedX;
  let bestY = pushedY;
  let bestDist = Math.hypot(pushedX - anchorX, pushedY - anchorY);
  for (const [dx, dy] of EIGHT_DIRECTIONS) {
    const cx = clamp(anchorX + dx * minCalloutDist, minX, maxX);
    const cy = clamp(anchorY + dy * minCalloutDist, minY, maxY);
    const dist = Math.hypot(cx - anchorX, cy - anchorY);
    if (dist > bestDist + 0.25) {
      bestDist = dist;
      bestX = cx;
      bestY = cy;
    }
  }
  return { needsCallout: true, x: bestX, y: bestY };
}

/**
 * Computes exact pixel placements for all pins:
 * - clamps every badge strictly within `[0, width] x [0, height]`;
 * - offsets edge pins far enough inward so the exact anchor dot and leader stem
 *   remain visibly exposed outside the badge circle;
 * - resolves badge collisions in all 8 directions (left/right/up/down +
 *   diagonals across expanding rings) so any two pins along any of the 4 edges,
 *   in either placement order, stay non-overlapping.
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

  const anchorDotRadius = Math.min(
    Math.max(2, pinRadius * 0.28),
    Math.max(2.5, metrics.unit * 3.5),
  );
  const minCalloutDist =
    pinRadius + anchorDotRadius + Math.max(4, Math.round(pinRadius * 0.3));
  const minSeparation = pinRadius * 2.15;
  const anchorClearance = pinRadius + anchorDotRadius + 2;

  const anchors = pins.map((pin) => ({
    anchorX: clampNorm(pin.x) * safeWidth,
    anchorY: clampNorm(pin.y) * safeHeight,
    pin,
  }));

  const placed: {
    readonly anchorX: number;
    readonly anchorY: number;
    readonly badgeX: number;
    readonly badgeY: number;
    readonly id: string;
    readonly number: number;
  }[] = [];

  for (let index = 0; index < anchors.length; index += 1) {
    const { anchorX, anchorY, pin } = anchors[index]!;
    const ideal = computeIdealBadgeCenter({
      anchorX,
      anchorY,
      maxX,
      maxY,
      minCalloutDist,
      minX,
      minY,
    });

    const isBadgeClear = (cx: number, cy: number): boolean => {
      for (const other of placed) {
        if (Math.hypot(cx - other.badgeX, cy - other.badgeY) < minSeparation) {
          return false;
        }
      }
      return true;
    };

    const isOwnAnchorExposed = (cx: number, cy: number): boolean => {
      const dist = Math.hypot(cx - anchorX, cy - anchorY);
      if (!ideal.needsCallout && dist <= 0.5) return true;
      return dist >= minCalloutDist - 0.5;
    };

    const avoidsOtherAnchors = (cx: number, cy: number): boolean => {
      for (let otherIdx = 0; otherIdx < anchors.length; otherIdx += 1) {
        if (otherIdx === index) continue;
        const other = anchors[otherIdx]!;
        if (
          Math.hypot(cx - other.anchorX, cy - other.anchorY) < anchorClearance
        ) {
          return false;
        }
      }
      return true;
    };

    let chosenX = ideal.x;
    let chosenY = ideal.y;

    const idealValid =
      isBadgeClear(ideal.x, ideal.y) &&
      isOwnAnchorExposed(ideal.x, ideal.y) &&
      avoidsOtherAnchors(ideal.x, ideal.y);

    if (!idealValid) {
      const candidates: { readonly x: number; readonly y: number }[] = [
        { x: ideal.x, y: ideal.y },
      ];
      // Search outward from both the ideal point and raw anchor across all 8
      // directions so no edge wall (left, right, top, bottom) can trap placement.
      for (const [dx, dy] of EIGHT_DIRECTIONS) {
        candidates.push({
          x: clamp(anchorX + dx * minCalloutDist, minX, maxX),
          y: clamp(anchorY + dy * minCalloutDist, minY, maxY),
        });
      }
      for (const mult of RING_MULTIPLIERS) {
        const radius = minSeparation * mult;
        for (const [dx, dy] of EIGHT_DIRECTIONS) {
          candidates.push({
            x: clamp(ideal.x + dx * radius, minX, maxX),
            y: clamp(ideal.y + dy * radius, minY, maxY),
          });
          candidates.push({
            x: clamp(anchorX + dx * radius, minX, maxX),
            y: clamp(anchorY + dy * radius, minY, maxY),
          });
        }
      }

      let bestTier = 0;
      let bestAnchorDist = Number.POSITIVE_INFINITY;
      let bestMinPlacedDist = -1;

      for (const cand of candidates) {
        const badgeClear = isBadgeClear(cand.x, cand.y);
        const ownExposed = isOwnAnchorExposed(cand.x, cand.y);
        const otherClear = avoidsOtherAnchors(cand.x, cand.y);
        const anchorDist = Math.hypot(cand.x - anchorX, cand.y - anchorY);

        let tier: number;
        if (badgeClear && ownExposed && otherClear) {
          tier = 4;
        } else if (badgeClear && ownExposed) {
          tier = 3;
        } else if (badgeClear) {
          tier = 2;
        } else {
          tier = 1;
        }

        if (tier > bestTier) {
          bestTier = tier;
          bestAnchorDist = anchorDist;
          bestMinPlacedDist =
            placed.length === 0
              ? Number.POSITIVE_INFINITY
              : Math.min(
                  ...placed.map((other) =>
                    Math.hypot(cand.x - other.badgeX, cand.y - other.badgeY),
                  ),
                );
          chosenX = cand.x;
          chosenY = cand.y;
          continue;
        }

        if (tier === bestTier) {
          if (tier >= 2) {
            if (anchorDist < bestAnchorDist - 0.25) {
              bestAnchorDist = anchorDist;
              chosenX = cand.x;
              chosenY = cand.y;
            }
          } else {
            const minPlacedDist =
              placed.length === 0
                ? Number.POSITIVE_INFINITY
                : Math.min(
                    ...placed.map((other) =>
                      Math.hypot(cand.x - other.badgeX, cand.y - other.badgeY),
                    ),
                  );
            if (minPlacedDist > bestMinPlacedDist + 0.25) {
              bestMinPlacedDist = minPlacedDist;
              bestAnchorDist = anchorDist;
              chosenX = cand.x;
              chosenY = cand.y;
            }
          }
        }
      }
    }

    placed.push({
      anchorX,
      anchorY,
      badgeX: chosenX,
      badgeY: chosenY,
      id: pin.id,
      number: pin.number,
    });
  }

  return placed.map((item) => {
    const dist = Math.hypot(
      item.badgeX - item.anchorX,
      item.badgeY - item.anchorY,
    );
    const hasCallout = dist > 0.5;
    const calloutStartX =
      hasCallout && dist > pinRadius
        ? item.badgeX + ((item.anchorX - item.badgeX) / dist) * pinRadius
        : item.badgeX;
    const calloutStartY =
      hasCallout && dist > pinRadius
        ? item.badgeY + ((item.anchorY - item.badgeY) / dist) * pinRadius
        : item.badgeY;
    return {
      anchorDotRadius,
      anchorX: item.anchorX,
      anchorY: item.anchorY,
      badgeX: item.badgeX,
      badgeY: item.badgeY,
      calloutStartX,
      calloutStartY,
      hasCallout,
      id: item.id,
      number: item.number,
      radius: pinRadius,
    };
  });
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

function quadrantForRect(
  x: number,
  y: number,
  width: number,
  height: number,
  canvasWidth: number,
  canvasHeight: number,
): TimestampCorner {
  const cx = x + width / 2;
  const cy = y + height / 2;
  const isRight = cx > canvasWidth / 2;
  const isBottom = cy > canvasHeight / 2;
  if (isBottom) {
    return isRight ? "bottom-right" : "bottom-left";
  }
  return isRight ? "top-right" : "top-left";
}

/**
 * Chooses the cleanest collision-free position and orientation (`horizontal`
 * or `vertical` for ultra-narrow portrait frames such as `32x2048`) for the
 * video timestamp pill, ensuring the pill and its text stay strictly within
 * `[0, width] x [0, height]`.
 *
 * Placement order:
 * 1. Standard 4 corners (`top-left`, `top-right`, `bottom-left`, `bottom-right`).
 * 2. Edge midpoints (long edges first) when all 4 corners collide with markers.
 * 3. Obstacle-adjacent escape slots & uniform samples along all 4 safe edges.
 * 4. Interior grid sweep fallback, minimizing text/pill overlap if wall-to-wall.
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
  const minEdge = Math.min(safeWidth, safeHeight);
  const metrics = computeMarkerMetrics(safeWidth, safeHeight);

  const scaleCap = Math.min(1, safeHeight / 80, safeWidth / 220);
  const unit = metrics.unit * Math.max(0.45, scaleCap);
  const maxMargin = Math.max(1, Math.floor(minEdge * 0.12));
  const margin = Math.min(maxMargin, Math.max(1, Math.round(unit * 18)));
  const maxBoxW = Math.max(1, safeWidth - margin * 2);
  const maxBoxH = Math.max(1, safeHeight - margin * 2);

  // Switch to vertical 90-degree pill when canvas is an ultra-narrow portrait
  // strip (e.g. 32x2048) that cannot fit a legible horizontal timestamp.
  const minHorizontalComfortableW = Math.max(44, input.label.length * 6 + 18);
  const orientation: TimestampOrientation =
    safeHeight > safeWidth &&
    maxBoxW < minHorizontalComfortableW &&
    maxBoxH > maxBoxW * 1.5
      ? "vertical"
      : "horizontal";

  const availableLength = orientation === "vertical" ? maxBoxH : maxBoxW;
  const availableThickness = orientation === "vertical" ? maxBoxW : maxBoxH;

  let fontSize = Math.min(
    Math.max(8, Math.round(unit * 19)),
    Math.max(6, Math.floor(availableThickness * 0.56)),
  );
  let padY = Math.max(
    1,
    Math.min(
      Math.round(fontSize * 0.45),
      Math.floor(Math.max(0, availableThickness - fontSize) / 2),
    ),
  );
  let padX = Math.max(2, Math.round(fontSize * 0.72));
  let dotRadius = Math.max(
    1.5,
    Math.min(
      Math.round(fontSize * 0.25),
      Math.max(1.5, availableThickness / 5),
    ),
  );
  let dotGap = Math.max(2, Math.round(fontSize * 0.45));

  const approxTextWidth =
    input.measuredTextWidth ?? input.label.length * fontSize * 0.66;
  const neededLength = padX * 2 + dotRadius * 2 + dotGap + approxTextWidth;

  if (neededLength > availableLength && neededLength > 0) {
    const shrink = availableLength / neededLength;
    fontSize = Math.max(5, Math.floor(fontSize * shrink));
    padX = Math.max(1, Math.floor(padX * shrink));
    dotRadius = Math.max(1, Math.floor(dotRadius * shrink));
    dotGap = Math.max(1, Math.floor(dotGap * shrink));
    padY = Math.max(
      1,
      Math.min(
        Math.round(fontSize * 0.42),
        Math.floor(Math.max(0, availableThickness - fontSize) / 2),
      ),
    );
  }

  const chromeLength = padX * 2 + dotRadius * 2 + dotGap;
  const maxTextWidth = Math.max(1, availableLength - chromeLength);
  const fittedTextWidth = Math.min(
    maxTextWidth,
    Math.ceil(
      input.measuredTextWidth !== undefined && neededLength <= availableLength
        ? input.measuredTextWidth
        : input.label.length * fontSize * 0.66,
    ),
  );
  const pillLength = Math.min(
    availableLength,
    Math.max(1, chromeLength + fittedTextWidth),
  );
  const pillThickness = Math.min(
    availableThickness,
    Math.max(1, fontSize + padY * 2),
  );

  const pillWidth = orientation === "vertical" ? pillThickness : pillLength;
  const pillHeight = orientation === "vertical" ? pillLength : pillThickness;

  const pins = input.annotations.filter(
    (item): item is PinAnnotation => item.kind === "pin",
  );
  const boxes = input.annotations.filter(
    (item): item is BoxAnnotation => item.kind === "box",
  );
  const redactions = input.annotations.filter(
    (item): item is RedactAnnotation => item.kind === "redact",
  );
  const pinPlacements = resolvePinPlacements(pins, safeWidth, safeHeight);
  const clearance = Math.max(4, Math.round(metrics.unit * 8));

  const rawObstacles: ObstacleRect[] = [
    ...pinPlacements.map((pin) => ({
      bottom: Math.max(
        pin.badgeY + pin.radius,
        pin.anchorY + (pin.hasCallout ? pin.anchorDotRadius : 0),
      ),
      left: Math.min(
        pin.badgeX - pin.radius,
        pin.anchorX - (pin.hasCallout ? pin.anchorDotRadius : 0),
      ),
      right: Math.max(
        pin.badgeX + pin.radius,
        pin.anchorX + (pin.hasCallout ? pin.anchorDotRadius : 0),
      ),
      top: Math.min(
        pin.badgeY - pin.radius,
        pin.anchorY - (pin.hasCallout ? pin.anchorDotRadius : 0),
      ),
    })),
    ...boxes.map((box) => {
      const resolved = resolveBoxPlacement(box, safeWidth, safeHeight);
      return {
        bottom: Math.max(
          resolved.y + resolved.height,
          resolved.badgeY + resolved.radius,
        ),
        left: Math.min(resolved.x, resolved.badgeX - resolved.radius),
        right: Math.max(
          resolved.x + resolved.width,
          resolved.badgeX + resolved.radius,
        ),
        top: Math.min(resolved.y, resolved.badgeY - resolved.radius),
      };
    }),
    ...redactions.map((mask) => ({
      bottom: Math.min(safeHeight, (mask.y + mask.height) * safeHeight),
      left: Math.max(0, mask.x * safeWidth),
      right: Math.min(safeWidth, (mask.x + mask.width) * safeWidth),
      top: Math.max(0, mask.y * safeHeight),
    })),
  ];

  const paddedObstacles: ObstacleRect[] = rawObstacles.map((obs) => ({
    bottom: obs.bottom + clearance,
    left: obs.left - clearance,
    right: obs.right + clearance,
    top: obs.top - clearance,
  }));

  const maxAllowedX = Math.max(0, safeWidth - pillWidth);
  const maxAllowedY = Math.max(0, safeHeight - pillHeight);
  const leftX = clamp(margin, 0, maxAllowedX);
  const rightX = clamp(safeWidth - margin - pillWidth, 0, maxAllowedX);
  const topY = clamp(margin, 0, maxAllowedY);
  const bottomY = clamp(safeHeight - margin - pillHeight, 0, maxAllowedY);
  const midX = clamp((safeWidth - pillWidth) / 2, leftX, rightX);
  const midY = clamp((safeHeight - pillHeight) / 2, topY, bottomY);

  interface PlacementCandidate {
    readonly corner?: TimestampCorner;
    readonly x: number;
    readonly y: number;
  }

  const candidates: PlacementCandidate[] = [];
  const seenKeys = new Set<string>();
  const pushCandidate = (
    x: number,
    y: number,
    corner?: TimestampCorner,
  ): void => {
    const cx = clamp(x, leftX, rightX);
    const cy = clamp(y, topY, bottomY);
    const key = `${Math.round(cx * 2)},${Math.round(cy * 2)}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    candidates.push({ corner, x: cx, y: cy });
  };

  // 1. Standard 4 corners first so uncluttered frames keep familiar corner placement.
  pushCandidate(leftX, topY, "top-left");
  pushCandidate(rightX, topY, "top-right");
  pushCandidate(leftX, bottomY, "bottom-left");
  pushCandidate(rightX, bottomY, "bottom-right");

  // 2. Edge midpoints (long edges prioritized first for extreme strips like 32x2048 & 2048x32).
  const landscape = safeWidth >= safeHeight;
  if (landscape) {
    pushCandidate(midX, topY);
    pushCandidate(midX, bottomY);
    pushCandidate(leftX, midY);
    pushCandidate(rightX, midY);
  } else {
    pushCandidate(leftX, midY);
    pushCandidate(rightX, midY);
    pushCandidate(midX, topY);
    pushCandidate(midX, bottomY);
  }

  // 3. Obstacle-adjacent tight escape slots along all 4 safe edges.
  const escapeSets = [paddedObstacles, rawObstacles] as const;
  for (const obsList of escapeSets) {
    const extraGap = obsList === rawObstacles ? 2 : 0;
    for (const obs of obsList) {
      if (landscape) {
        pushCandidate(obs.right + extraGap, topY);
        pushCandidate(obs.left - pillWidth - extraGap, topY);
        pushCandidate(obs.right + extraGap, bottomY);
        pushCandidate(obs.left - pillWidth - extraGap, bottomY);
        pushCandidate(leftX, obs.bottom + extraGap);
        pushCandidate(leftX, obs.top - pillHeight - extraGap);
        pushCandidate(rightX, obs.bottom + extraGap);
        pushCandidate(rightX, obs.top - pillHeight - extraGap);
      } else {
        pushCandidate(leftX, obs.bottom + extraGap);
        pushCandidate(leftX, obs.top - pillHeight - extraGap);
        pushCandidate(rightX, obs.bottom + extraGap);
        pushCandidate(rightX, obs.top - pillHeight - extraGap);
        pushCandidate(obs.right + extraGap, topY);
        pushCandidate(obs.left - pillWidth - extraGap, topY);
        pushCandidate(obs.right + extraGap, bottomY);
        pushCandidate(obs.left - pillWidth - extraGap, bottomY);
      }
    }
  }

  // 4. Uniform sampling along all 4 safe edges so any open edge span is discovered.
  const sampleSteps = 16;
  const spanX = rightX - leftX;
  const spanY = bottomY - topY;
  for (let step = 1; step < sampleSteps; step += 1) {
    const ratio = step / sampleSteps;
    const sx = leftX + spanX * ratio;
    const sy = topY + spanY * ratio;
    if (landscape) {
      pushCandidate(sx, topY);
      pushCandidate(sx, bottomY);
      pushCandidate(leftX, sy);
      pushCandidate(rightX, sy);
    } else {
      pushCandidate(leftX, sy);
      pushCandidate(rightX, sy);
      pushCandidate(sx, topY);
      pushCandidate(sx, bottomY);
    }
  }

  // 5. Interior grid sweep if the entire perimeter is saturated with markers.
  const gridSteps = 5;
  for (let gy = 1; gy < gridSteps; gy += 1) {
    const iy = topY + (spanY * gy) / gridSteps;
    for (let gx = 1; gx < gridSteps; gx += 1) {
      const ix = leftX + (spanX * gx) / gridSteps;
      pushCandidate(ix, iy);
    }
  }

  let best = candidates[0]!;
  let bestTier = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;

  for (const candidate of candidates) {
    const pillRect: ObstacleRect = {
      bottom: candidate.y + pillHeight,
      left: candidate.x,
      right: candidate.x + pillWidth,
      top: candidate.y,
    };
    const paddedOverlap = paddedObstacles.reduce(
      (sum, obstacle) => sum + overlapArea(pillRect, obstacle),
      0,
    );
    if (paddedOverlap === 0) {
      best = candidate;
      break;
    }

    const rawOverlap = rawObstacles.reduce(
      (sum, obstacle) => sum + overlapArea(pillRect, obstacle),
      0,
    );
    if (rawOverlap === 0) {
      if (bestTier < 2 || (bestTier === 2 && paddedOverlap < bestPenalty)) {
        bestTier = 2;
        bestPenalty = paddedOverlap;
        best = candidate;
      }
      continue;
    }

    if (bestTier <= 1) {
      const textRect: ObstacleRect =
        orientation === "vertical"
          ? {
              bottom: candidate.y + pillHeight - padX,
              left: candidate.x + padY,
              right: candidate.x + pillWidth - padY,
              top: candidate.y + padX + dotRadius * 2 + dotGap,
            }
          : {
              bottom: candidate.y + pillHeight - padY,
              left: candidate.x + padX + dotRadius * 2 + dotGap,
              right: candidate.x + pillWidth - padX,
              top: candidate.y + padY,
            };
      const textOverlap = rawObstacles.reduce(
        (sum, obstacle) => sum + overlapArea(textRect, obstacle),
        0,
      );
      const weightedPenalty = textOverlap * 4 + rawOverlap;
      if (bestTier < 1 || weightedPenalty < bestPenalty) {
        bestTier = 1;
        bestPenalty = weightedPenalty;
        best = candidate;
      }
    }
  }

  const corner =
    best.corner ??
    quadrantForRect(
      best.x,
      best.y,
      pillWidth,
      pillHeight,
      safeWidth,
      safeHeight,
    );

  return {
    corner,
    dotGap,
    dotRadius,
    fontSize,
    height: pillHeight,
    maxTextWidth,
    orientation,
    padX,
    padY,
    width: pillWidth,
    x: best.x,
    y: best.y,
  };
}

/**
 * Single canonical video timestamp placement shared identically by live stage
 * preview and offscreen PNG export. Always computes geometry in the `<= 2048px`
 * export coordinate space using the exact same Canvas 2D `measureText` path so
 * preview and export can never diverge onto different edges at boundary points.
 */
export function resolveCanonicalTimestampPlacement(input: {
  readonly annotations: readonly MediaAnnotationItem[];
  readonly label: string;
  readonly maxEdge?: number;
  readonly measureContext?: CanvasRenderingContext2D | null;
  readonly naturalHeight: number;
  readonly naturalWidth: number;
}): CanonicalTimestampPlacement {
  const { height: exportHeight, width: exportWidth } = computeScaledDimensions(
    input.naturalWidth,
    input.naturalHeight,
    input.maxEdge ?? MAX_EXPORT_EDGE_PX,
  );
  const prelim = resolveTimestampBadgePlacement({
    annotations: input.annotations,
    height: exportHeight,
    label: input.label,
    width: exportWidth,
  });
  const measuredTextWidth = measureTimestampTextWidth(
    input.label,
    prelim.fontSize,
    input.measureContext,
  );
  const pill =
    measuredTextWidth !== undefined
      ? resolveTimestampBadgePlacement({
          annotations: input.annotations,
          height: exportHeight,
          label: input.label,
          measuredTextWidth,
          width: exportWidth,
        })
      : prelim;
  return {
    exportHeight,
    exportWidth,
    pill,
  };
}
