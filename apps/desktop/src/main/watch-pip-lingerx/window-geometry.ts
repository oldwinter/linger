// Pure window geometry, workArea clamping, corner avoidance, and one-time
// aspect-ratio fitting helpers for the Desktop Watch PiP stack.
// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import {
  WATCH_PIP_DEFAULT_HEIGHT,
  WATCH_PIP_DEFAULT_WIDTH,
  WATCH_PIP_MAX_HEIGHT,
  WATCH_PIP_MAX_WIDTH,
  WATCH_PIP_MIN_HEIGHT,
  WATCH_PIP_MIN_WIDTH,
  type WatchPipBounds,
} from "../../shared/watch-pip-api.js";

export interface WatchPipRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface WatchPipSize {
  readonly width: number;
  readonly height: number;
}

export const WATCH_PIP_EDGE_MARGIN = 20;
export const WATCH_PIP_COMPOSER_GAP = 88;
export const WATCH_PIP_AVOID_GAP = 14;
export const WATCH_PIP_CHROME_HEIGHT = 28;

export function clampWatchPipSize(
  size: WatchPipSize,
  workArea: WatchPipRect,
): WatchPipSize {
  const maxWidth = Math.max(
    1,
    Math.min(WATCH_PIP_MAX_WIDTH, Math.floor(workArea.width)),
  );
  const maxHeight = Math.max(
    1,
    Math.min(WATCH_PIP_MAX_HEIGHT, Math.floor(workArea.height)),
  );
  const minWidth = Math.min(WATCH_PIP_MIN_WIDTH, maxWidth);
  const minHeight = Math.min(WATCH_PIP_MIN_HEIGHT, maxHeight);
  const width = Math.min(
    maxWidth,
    Math.max(
      minWidth,
      Math.round(
        Number.isFinite(size.width) ? size.width : WATCH_PIP_DEFAULT_WIDTH,
      ),
    ),
  );
  const height = Math.min(
    maxHeight,
    Math.max(
      minHeight,
      Math.round(
        Number.isFinite(size.height) ? size.height : WATCH_PIP_DEFAULT_HEIGHT,
      ),
    ),
  );
  return { width, height };
}

export function clampWatchPipBounds(
  bounds: WatchPipRect,
  workArea: WatchPipRect,
): WatchPipBounds {
  const size = clampWatchPipSize(
    { width: bounds.width, height: bounds.height },
    workArea,
  );
  const maxX = workArea.x + Math.max(0, workArea.width - size.width);
  const maxY = workArea.y + Math.max(0, workArea.height - size.height);
  const rawX = Number.isFinite(bounds.x) ? Math.round(bounds.x) : maxX;
  const rawY = Number.isFinite(bounds.y) ? Math.round(bounds.y) : maxY;
  return {
    x: Math.min(maxX, Math.max(workArea.x, rawX)),
    y: Math.min(maxY, Math.max(workArea.y, rawY)),
    width: size.width,
    height: size.height,
  };
}

function rectsOverlap(a: WatchPipRect, b: WatchPipRect): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

function rectsOverlapWithGap(
  a: WatchPipRect,
  b: WatchPipRect,
  gap = WATCH_PIP_AVOID_GAP,
): boolean {
  return (
    a.x < b.x + b.width + gap &&
    a.x + a.width + gap > b.x &&
    a.y < b.y + b.height + gap &&
    a.y + a.height + gap > b.y
  );
}

export interface WatchPipAntiOverlapResult {
  readonly bounds: WatchPipBounds;
  readonly shifted: boolean;
}

/**
 * Deterministically resolves non-overlapping Watch PiP bounds against one or
 * more occupied rectangles (such as macOS native CUA FloatingPIP), clamped
 * strictly inside `workArea`. Never moves `desired` if it already clears all
 * occupied rects, guaranteeing zero ping-pong oscillation.
 */
export function resolveAntiOverlapWatchPipBounds(
  desired: WatchPipRect,
  workArea: WatchPipRect,
  avoidRects: readonly WatchPipRect[],
  gap = WATCH_PIP_AVOID_GAP,
): WatchPipAntiOverlapResult {
  const base = clampWatchPipBounds(desired, workArea);
  const validAvoid = avoidRects.filter(
    (rect) =>
      Number.isFinite(rect.x) &&
      Number.isFinite(rect.y) &&
      Number.isFinite(rect.width) &&
      Number.isFinite(rect.height) &&
      rect.width > 0 &&
      rect.height > 0,
  );
  if (validAvoid.length === 0) {
    return { bounds: base, shifted: false };
  }
  const overlapsAny = (rect: WatchPipRect): boolean =>
    validAvoid.some((avoid) => rectsOverlapWithGap(rect, avoid, gap));
  if (!overlapsAny(base)) {
    return { bounds: base, shifted: false };
  }

  const candidates: WatchPipBounds[] = [];
  for (const avoid of validAvoid) {
    // 1. Stack vertically above the occupied corner card.
    candidates.push(
      clampWatchPipBounds(
        {
          x: base.x,
          y: avoid.y - base.height - gap,
          width: base.width,
          height: base.height,
        },
        workArea,
      ),
    );
    // 2. Stack vertically below the occupied corner card.
    candidates.push(
      clampWatchPipBounds(
        {
          x: base.x,
          y: avoid.y + avoid.height + gap,
          width: base.width,
          height: base.height,
        },
        workArea,
      ),
    );
    // 3. Shift horizontally left.
    candidates.push(
      clampWatchPipBounds(
        {
          x: avoid.x - base.width - gap,
          y: base.y,
          width: base.width,
          height: base.height,
        },
        workArea,
      ),
    );
    // 4. Shift horizontally right.
    candidates.push(
      clampWatchPipBounds(
        {
          x: avoid.x + avoid.width + gap,
          y: base.y,
          width: base.width,
          height: base.height,
        },
        workArea,
      ),
    );
  }

  // 5. Fallback corners on the active display's workArea.
  candidates.push(
    clampWatchPipBounds(
      {
        x: workArea.x + WATCH_PIP_EDGE_MARGIN,
        y: workArea.y + workArea.height - base.height - WATCH_PIP_EDGE_MARGIN,
        width: base.width,
        height: base.height,
      },
      workArea,
    ),
    clampWatchPipBounds(
      {
        x: workArea.x + workArea.width - base.width - WATCH_PIP_EDGE_MARGIN,
        y: workArea.y + WATCH_PIP_EDGE_MARGIN,
        width: base.width,
        height: base.height,
      },
      workArea,
    ),
    clampWatchPipBounds(
      {
        x: workArea.x + WATCH_PIP_EDGE_MARGIN,
        y: workArea.y + WATCH_PIP_EDGE_MARGIN,
        width: base.width,
        height: base.height,
      },
      workArea,
    ),
  );

  for (const candidate of candidates) {
    if (!overlapsAny(candidate)) {
      return { bounds: candidate, shifted: true };
    }
  }
  return { bounds: base, shifted: false };
}

/**
 * Computes the default bottom-right placement for Watch PiP. When the main
 * window bounds are visible on the same workArea, anchors above its bottom
 * composer safe zone; otherwise anchors to the workArea bottom-right margin.
 * Automatically shifts clear of any occupied corner rectangles (such as an
 * active CUA FloatingPIP overlay).
 */
export function defaultWatchPipBounds(
  workArea: WatchPipRect,
  options?: {
    readonly size?: WatchPipSize;
    readonly mainWindowBounds?: WatchPipRect;
    readonly avoidRects?: readonly WatchPipRect[];
  },
): WatchPipBounds {
  const size = clampWatchPipSize(
    options?.size ?? {
      width: WATCH_PIP_DEFAULT_WIDTH,
      height: WATCH_PIP_DEFAULT_HEIGHT,
    },
    workArea,
  );

  let x = workArea.x + workArea.width - size.width - WATCH_PIP_EDGE_MARGIN;
  let y = workArea.y + workArea.height - size.height - WATCH_PIP_EDGE_MARGIN;

  const main = options?.mainWindowBounds;
  if (
    main &&
    main.width > 0 &&
    main.height > 0 &&
    rectsOverlap(main, workArea)
  ) {
    x = main.x + main.width - size.width - WATCH_PIP_EDGE_MARGIN;
    y = main.y + main.height - size.height - WATCH_PIP_COMPOSER_GAP;
  }

  const baseCandidate = clampWatchPipBounds(
    { x, y, width: size.width, height: size.height },
    workArea,
  );
  const avoid = options?.avoidRects ?? [];
  if (avoid.length === 0) {
    return baseCandidate;
  }
  return resolveAntiOverlapWatchPipBounds(baseCandidate, workArea, avoid)
    .bounds;
}

/**
 * Fits the PiP height once to the first captured frame's aspect ratio while
 * keeping the bottom edge anchored (growing/shrinking upward) and clamping
 * within `[WATCH_PIP_MIN_HEIGHT, min(WATCH_PIP_MAX_HEIGHT, workArea.height * 0.5)]`.
 */
export function fitWatchPipHeightToFrame(
  current: WatchPipBounds,
  frameWidth: number,
  frameHeight: number,
  workArea: WatchPipRect,
  chromeHeight = WATCH_PIP_CHROME_HEIGHT,
): WatchPipBounds {
  if (
    !Number.isFinite(frameWidth) ||
    !Number.isFinite(frameHeight) ||
    frameWidth <= 0 ||
    frameHeight <= 0
  ) {
    return clampWatchPipBounds(current, workArea);
  }
  const aspect = frameHeight / frameWidth;
  if (!Number.isFinite(aspect) || aspect <= 0.2 || aspect >= 3) {
    return clampWatchPipBounds(current, workArea);
  }
  const halfWorkAreaHeight = Math.max(
    WATCH_PIP_MIN_HEIGHT,
    Math.floor(workArea.height * 0.5),
  );
  const maxHeight = Math.min(WATCH_PIP_MAX_HEIGHT, halfWorkAreaHeight);
  const desiredHeight = Math.round(current.width * aspect + chromeHeight);
  const nextHeight = Math.min(
    maxHeight,
    Math.max(WATCH_PIP_MIN_HEIGHT, desiredHeight),
  );
  const bottom = current.y + current.height;
  return clampWatchPipBounds(
    {
      x: current.x,
      y: bottom - nextHeight,
      width: current.width,
      height: nextHeight,
    },
    workArea,
  );
}

export const WATCH_PIP_MAX_FRAME_BYTES = 192 * 1024;
export const WATCH_PIP_MAX_FRAME_BASE64_LENGTH =
  Math.ceil(WATCH_PIP_MAX_FRAME_BYTES / 3) * 4;
export const WATCH_PIP_MAX_FRAME_DATA_URL_LENGTH =
  "data:image/jpeg;base64,".length + WATCH_PIP_MAX_FRAME_BASE64_LENGTH;

const SAFE_FRAME_DATA_URL_RE =
  /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/i;

function decodedBase64ByteLength(payload: string): number {
  let padding = 0;
  if (payload.endsWith("==")) {
    padding = 2;
  } else if (payload.endsWith("=")) {
    padding = 1;
  }
  return Math.floor((payload.length * 3) / 4) - padding;
}

/**
 * Validates that a captured frame is a bounded inline PNG/JPEG/WebP base64
 * data URL and rejects malformed, trivially empty, or oversized payloads so
 * the PiP window never initiates network requests, flashes broken frames, or
 * incurs unbounded IPC memory pressure.
 */
export function sanitizeWatchPipFrameDataUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length > WATCH_PIP_MAX_FRAME_DATA_URL_LENGTH) return undefined;
  const match = SAFE_FRAME_DATA_URL_RE.exec(trimmed);
  if (!match) return undefined;
  const payload = match[1] ?? "";
  // Tiny payloads (< 16 base64 chars) cannot hold a valid encoded image frame.
  if (
    payload.length < 16 ||
    payload.length > WATCH_PIP_MAX_FRAME_BASE64_LENGTH
  ) {
    return undefined;
  }
  if (decodedBase64ByteLength(payload) > WATCH_PIP_MAX_FRAME_BYTES) {
    return undefined;
  }
  return trimmed;
}
