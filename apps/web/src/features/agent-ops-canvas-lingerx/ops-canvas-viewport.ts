import type {
  OpsCanvasGroupGeometry,
  OpsCanvasNodeGeometry,
  OpsCanvasStageSize,
  OpsCanvasViewport,
  OpsCanvasWorldRect,
} from "./ops-canvas-types";

export const OPS_CANVAS_COORD_MIN = -1_000_000;
export const OPS_CANVAS_COORD_MAX = 1_000_000;
export const OPS_CANVAS_NODE_MIN_SIZE = 40;
export const OPS_CANVAS_NODE_MAX_SIZE = 10_000;
export const OPS_CANVAS_GROUP_MIN_SIZE = 80;
export const OPS_CANVAS_GROUP_MAX_SIZE = 20_000;
export const OPS_CANVAS_API_ZOOM_MIN = 0.05;
export const OPS_CANVAS_API_ZOOM_MAX = 8;
export const OPS_CANVAS_UI_ZOOM_MIN = 0.25;
export const OPS_CANVAS_UI_ZOOM_MAX = 2.0;
export const OPS_CANVAS_SEMANTIC_ZOOM_THRESHOLD = 0.65;
export const OPS_CANVAS_COMPACT_ENTER_ZOOM = 0.6;
export const OPS_CANVAS_COMPACT_EXIT_ZOOM = 0.68;

export const OPS_CANVAS_ORDINARY_GROUP_MIN_WIDTH = 240;
export const OPS_CANVAS_ORDINARY_GROUP_MIN_HEIGHT = 160;
export const OPS_CANVAS_ZONE_MIN_RESIZE_WIDTH = 320;
export const OPS_CANVAS_ZONE_MIN_RESIZE_HEIGHT = 220;
export const OPS_CANVAS_RESIZE_HANDLE_INSET = 24;
export const OPS_CANVAS_RESIZE_HANDLE_SIZE = 20;

export const OPS_CANVAS_COMPACT_WIDTH = 220;
export const OPS_CANVAS_COMPACT_HEIGHT = 56;
export const OPS_CANVAS_DETAIL_WIDTH = 300;
export const OPS_CANVAS_DETAIL_HEIGHT = 144;

export const OPS_CANVAS_DEFAULT_VIEWPORT: OpsCanvasViewport = {
  x: 72,
  y: 96,
  zoom: 1,
};

export const OPS_CANVAS_DEFAULT_STAGE_SIZE: OpsCanvasStageSize = {
  width: 1200,
  height: 760,
};

export function clampFinite(
  value: number,
  min: number,
  max: number,
  fallback: number,
): number {
  if (!Number.isFinite(value)) return fallback;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function roundCoord(value: number): number {
  return Math.round(value * 100) / 100;
}

export function clampCoordinate(value: number, fallback = 0): number {
  return roundCoord(
    clampFinite(value, OPS_CANVAS_COORD_MIN, OPS_CANVAS_COORD_MAX, fallback),
  );
}

export function clampNodeGeometry(
  geom: Partial<OpsCanvasNodeGeometry> | null | undefined,
  fallback: OpsCanvasNodeGeometry = {
    x: 0,
    y: 0,
    width: OPS_CANVAS_DETAIL_WIDTH,
    height: OPS_CANVAS_DETAIL_HEIGHT,
  },
): OpsCanvasNodeGeometry {
  return {
    x: clampCoordinate(geom?.x ?? fallback.x, fallback.x),
    y: clampCoordinate(geom?.y ?? fallback.y, fallback.y),
    width: roundCoord(
      clampFinite(
        geom?.width ?? fallback.width,
        OPS_CANVAS_NODE_MIN_SIZE,
        OPS_CANVAS_NODE_MAX_SIZE,
        fallback.width,
      ),
    ),
    height: roundCoord(
      clampFinite(
        geom?.height ?? fallback.height,
        OPS_CANVAS_NODE_MIN_SIZE,
        OPS_CANVAS_NODE_MAX_SIZE,
        fallback.height,
      ),
    ),
  };
}

export function clampGroupGeometry(
  group: OpsCanvasGroupGeometry,
): OpsCanvasGroupGeometry {
  return {
    ...group,
    x: clampCoordinate(group.x, 0),
    y: clampCoordinate(group.y, 0),
    width: roundCoord(
      clampFinite(
        group.width,
        OPS_CANVAS_GROUP_MIN_SIZE,
        OPS_CANVAS_GROUP_MAX_SIZE,
        420,
      ),
    ),
    height: roundCoord(
      clampFinite(
        group.height,
        OPS_CANVAS_GROUP_MIN_SIZE,
        OPS_CANVAS_GROUP_MAX_SIZE,
        280,
      ),
    ),
  };
}

export function clampViewportForUi(
  viewport: Partial<OpsCanvasViewport> | null | undefined,
): OpsCanvasViewport {
  // P2-08: Preserve full floating-point zoom & translation precision through
  // hydration, state updates, and keyboard panning (round only for HUD % text).
  return clampViewportLive(viewport);
}

/**
 * Clamps a live gesture viewport without rounding fractional zoom steps away,
 * so consecutive tiny pinch-to-zoom increments (e.g. `deltaY = -2` at 25%)
 * accumulate smoothly instead of snapping back to the minimum floor.
 */
export function clampViewportLive(
  viewport: Partial<OpsCanvasViewport> | null | undefined,
): OpsCanvasViewport {
  return {
    x: clampFinite(
      viewport?.x ?? OPS_CANVAS_DEFAULT_VIEWPORT.x,
      OPS_CANVAS_COORD_MIN,
      OPS_CANVAS_COORD_MAX,
      0,
    ),
    y: clampFinite(
      viewport?.y ?? OPS_CANVAS_DEFAULT_VIEWPORT.y,
      OPS_CANVAS_COORD_MIN,
      OPS_CANVAS_COORD_MAX,
      0,
    ),
    zoom: clampFinite(
      viewport?.zoom ?? OPS_CANVAS_DEFAULT_VIEWPORT.zoom,
      OPS_CANVAS_UI_ZOOM_MIN,
      OPS_CANVAS_UI_ZOOM_MAX,
      1,
    ),
  };
}

export function clampViewportForApi(
  viewport: OpsCanvasViewport,
): OpsCanvasViewport {
  return {
    x: clampCoordinate(viewport.x, 0),
    y: clampCoordinate(viewport.y, 0),
    zoom:
      Math.round(
        clampFinite(
          viewport.zoom,
          OPS_CANVAS_API_ZOOM_MIN,
          OPS_CANVAS_API_ZOOM_MAX,
          1,
        ) * 10_000,
      ) / 10_000,
  };
}

/**
 * R4-19 & F14: True ONLY when `incoming` matches the exact 4-decimal serialized
 * form of a local viewport that we actually sent in a PUT, so distinct remote
 * higher-precision viewports (e.g. `0.253955` vs serialized `0.254`) are NEVER
 * suppressed.
 */
export function isExactSerializedViewportEcho(
  localSent: OpsCanvasViewport | null | undefined,
  incoming: OpsCanvasViewport | null | undefined,
): boolean {
  if (!localSent || !incoming) return false;
  const serialized = clampViewportForApi(localSent);
  return (
    Math.abs(serialized.x - incoming.x) < 1e-6 &&
    Math.abs(serialized.y - incoming.y) < 1e-6 &&
    Math.abs(serialized.zoom - incoming.zoom) < 1e-9
  );
}

export function isSerializedViewportEquivalent(
  local: OpsCanvasViewport | null | undefined,
  remote: OpsCanvasViewport | null | undefined,
): boolean {
  if (!local || !remote) return false;
  const serializedLocal = clampViewportForApi(local);
  const serializedRemote = clampViewportForApi(remote);
  return (
    Math.abs(serializedLocal.x - serializedRemote.x) < 1e-6 &&
    Math.abs(serializedLocal.y - serializedRemote.y) < 1e-6 &&
    Math.abs(serializedLocal.zoom - serializedRemote.zoom) < 1e-9
  );
}

export function isCompactZoom(zoom: number): boolean {
  return zoom < OPS_CANVAS_SEMANTIC_ZOOM_THRESHOLD;
}

/**
 * Hysteresis-guarded semantic zoom tier resolver:
 * - Enters compact mode below `0.60`
 * - Returns to detail mode above `0.68`
 * Prevents visual flicker and focus thrash while hovering near `0.65`.
 */
export function resolveSemanticZoomCompact(
  zoom: number,
  currentlyCompact: boolean,
): boolean {
  if (currentlyCompact) {
    return zoom <= OPS_CANVAS_COMPACT_EXIT_ZOOM;
  }
  return zoom < OPS_CANVAS_COMPACT_ENTER_ZOOM;
}

export type OpsCanvasWheelGesture =
  | { readonly kind: "zoom"; readonly factor: number }
  | { readonly kind: "pan"; readonly dx: number; readonly dy: number };

export interface WheelGestureInput {
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly deltaMode: number;
  readonly deltaX: number;
  readonly deltaY: number;
}

/**
 * Classifies pointer/trackpad wheel events into proportional zoom vs 2D pan:
 * - `ctrlKey` / `metaKey` (macOS/browser pinch-to-zoom) -> smooth proportional zoom
 * - `deltaMode !== 0` (line/page discrete mouse wheel) -> proportional zoom
 * - Pixel deltas with `deltaX !== 0`, small/fractional magnitudes, or within an
 *   active trackpad pan streak -> smooth 2D pan
 * - Coarse vertical mouse wheel ticks (e.g. ±100/±120 px with `deltaX === 0`) -> proportional zoom
 */
export function classifyWheelGesture(
  input: WheelGestureInput,
  inTrackpadPanStreak = false,
): OpsCanvasWheelGesture {
  const dx = Number.isFinite(input.deltaX) ? input.deltaX : 0;
  const dy = Number.isFinite(input.deltaY) ? input.deltaY : 0;

  if (input.ctrlKey || input.metaKey) {
    const clampedDy = clampFinite(dy, -120, 120, 0);
    return { factor: Math.exp(-clampedDy * 0.008), kind: "zoom" };
  }

  if (input.deltaMode !== 0) {
    const scale = input.deltaMode === 1 ? 0.045 : 0.14;
    const clampedDy = clampFinite(dy, -20, 20, 0);
    return { factor: Math.exp(-clampedDy * scale), kind: "zoom" };
  }

  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  const isDiscreteMouseTick =
    !inTrackpadPanStreak &&
    absX === 0 &&
    absY >= 100 &&
    Number.isInteger(absY) &&
    (absY % 100 === 0 || absY % 120 === 0);

  if (isDiscreteMouseTick) {
    const clampedDy = clampFinite(dy, -360, 360, 0);
    return { factor: Math.exp(-clampedDy * 0.0012), kind: "zoom" };
  }

  return { dx: -dx, dy: -dy, kind: "pan" };
}

export function screenToWorld(
  screenX: number,
  screenY: number,
  viewport: OpsCanvasViewport,
): { readonly x: number; readonly y: number } {
  const safeZoom = clampFinite(
    viewport.zoom,
    OPS_CANVAS_API_ZOOM_MIN,
    OPS_CANVAS_API_ZOOM_MAX,
    1,
  );
  return {
    x: (screenX - viewport.x) / safeZoom,
    y: (screenY - viewport.y) / safeZoom,
  };
}

/**
 * Zooms around a stage-local pointer anchor so the point under cursor stays pinned.
 * Preserves full floating-point precision during consecutive micro-pinch events
 * so fractional increments never round away at the 25% minimum zoom boundary.
 */
export function zoomViewportAroundPoint(
  viewport: OpsCanvasViewport,
  nextZoomRaw: number,
  anchorX: number,
  anchorY: number,
): OpsCanvasViewport {
  const currentZoom = clampFinite(
    viewport.zoom,
    OPS_CANVAS_UI_ZOOM_MIN,
    OPS_CANVAS_UI_ZOOM_MAX,
    1,
  );
  const nextZoom = clampFinite(
    nextZoomRaw,
    OPS_CANVAS_UI_ZOOM_MIN,
    OPS_CANVAS_UI_ZOOM_MAX,
    currentZoom,
  );
  if (Math.abs(nextZoom - currentZoom) < 1e-9) {
    return viewport;
  }
  const worldX = (anchorX - viewport.x) / currentZoom;
  const worldY = (anchorY - viewport.y) / currentZoom;
  return clampViewportLive({
    x: anchorX - worldX * nextZoom,
    y: anchorY - worldY * nextZoom,
    zoom: nextZoom,
  });
}

export function computeFlightViewport(
  target: OpsCanvasNodeGeometry,
  stageSize: OpsCanvasStageSize,
  targetZoom = 1,
): OpsCanvasViewport {
  const zoom = clampFinite(
    targetZoom,
    OPS_CANVAS_SEMANTIC_ZOOM_THRESHOLD,
    OPS_CANVAS_UI_ZOOM_MAX,
    1,
  );
  const centerX = target.x + target.width / 2;
  const centerY = target.y + target.height / 2;
  return clampViewportForUi({
    x: stageSize.width / 2 - centerX * zoom,
    y: stageSize.height / 2 - centerY * zoom,
    zoom,
  });
}

export function computeFitViewport(
  geometries: readonly OpsCanvasNodeGeometry[],
  stageSize: OpsCanvasStageSize,
  padding = 96,
): OpsCanvasViewport {
  if (geometries.length === 0) {
    return OPS_CANVAS_DEFAULT_VIEWPORT;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const geom of geometries) {
    if (geom.x < minX) minX = geom.x;
    if (geom.y < minY) minY = geom.y;
    if (geom.x + geom.width > maxX) maxX = geom.x + geom.width;
    if (geom.y + geom.height > maxY) maxY = geom.y + geom.height;
  }
  const worldW = Math.max(1, maxX - minX);
  const worldH = Math.max(1, maxY - minY);
  const availW = Math.max(160, stageSize.width - padding * 2);
  const availH = Math.max(160, stageSize.height - padding * 2);
  const zoom = clampFinite(
    Math.min(availW / worldW, availH / worldH, 1.1),
    OPS_CANVAS_UI_ZOOM_MIN,
    OPS_CANVAS_UI_ZOOM_MAX,
    1,
  );
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  return clampViewportForUi({
    x: stageSize.width / 2 - centerX * zoom,
    y: stageSize.height / 2 - centerY * zoom,
    zoom,
  });
}

export function computeVisibleWorldBounds(
  viewport: OpsCanvasViewport,
  stageSize: OpsCanvasStageSize,
  overscanScreenPx = 120,
): OpsCanvasWorldRect {
  const safeZoom = clampFinite(
    viewport.zoom,
    OPS_CANVAS_UI_ZOOM_MIN,
    OPS_CANVAS_UI_ZOOM_MAX,
    1,
  );
  const topLeft = screenToWorld(-overscanScreenPx, -overscanScreenPx, {
    ...viewport,
    zoom: safeZoom,
  });
  const bottomRight = screenToWorld(
    stageSize.width + overscanScreenPx,
    stageSize.height + overscanScreenPx,
    { ...viewport, zoom: safeZoom },
  );
  return {
    minX: topLeft.x,
    minY: topLeft.y,
    maxX: bottomRight.x,
    maxY: bottomRight.y,
  };
}

export function geometryIntersectsWorldRect(
  geom: OpsCanvasNodeGeometry,
  rect: OpsCanvasWorldRect,
): boolean {
  return (
    geom.x <= rect.maxX &&
    geom.x + geom.width >= rect.minX &&
    geom.y <= rect.maxY &&
    geom.y + geom.height >= rect.minY
  );
}

/**
 * Conservative bounding-box intersection for a cubic Bezier curve between
 * `(fromX, fromY)` and `(toX, toY)` with control handles extended along the
 * dominant axis. Never culls a curve whose body crosses the visible viewport
 * even when both endpoint cards lie off-screen.
 */
export function edgeCurveIntersectsWorldRect(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  sameColumn: boolean,
  rect: OpsCanvasWorldRect,
): boolean {
  const padX = sameColumn
    ? 24
    : Math.max(48, Math.abs(toX - fromX) * 0.45) + 16;
  const padY = sameColumn
    ? Math.max(40, Math.abs(toY - fromY) * 0.45) + 16
    : 24;
  const minX = Math.min(fromX, toX) - padX;
  const maxX = Math.max(fromX, toX) + padX;
  const minY = Math.min(fromY, toY) - padY;
  const maxY = Math.max(fromY, toY) + padY;
  return (
    maxX >= rect.minX &&
    minX <= rect.maxX &&
    maxY >= rect.minY &&
    minY <= rect.maxY
  );
}

export function isPointInsideGroup(
  x: number,
  y: number,
  group: OpsCanvasGroupGeometry,
): boolean {
  return (
    x >= group.x &&
    x <= group.x + group.width &&
    y >= group.y &&
    y <= group.y + group.height
  );
}
