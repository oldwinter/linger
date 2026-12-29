// Pure DIP anchoring, smart edge flipping, compact-to-expanded morph geometry,
// and platform BrowserWindow constructor options for Point & Chat. Imports
// Electron types only so every branch is unit-tested without spawning windows.
import type { BrowserWindowConstructorOptions } from "electron";

import {
  clampPointChatOpacity,
  type PointChatAutoCloseOnBlur,
  type PointChatBounds,
  type PointChatCardSize,
  type PointChatPlatform,
  type PointChatStage,
  type PointChatSurface,
} from "../../shared/point-chat.js";

export const POINT_CHAT_CARD_COMPACT_WIDTH = 424;
export const POINT_CHAT_CARD_COMPACT_MIN_HEIGHT = 112;
export const POINT_CHAT_CARD_COMPACT_BAR_MIN_HEIGHT = 82;
export const POINT_CHAT_CARD_COMPACT_BAR_DEFAULT_HEIGHT = 96;
export const POINT_CHAT_CARD_COMPACT_DEFAULT_HEIGHT = 148;
export const POINT_CHAT_CARD_COMPACT_MAX_HEIGHT = 440;

export const POINT_CHAT_CARD_EXPANDED_WIDTH = 448;
export const POINT_CHAT_CARD_EXPANDED_MIN_WIDTH = 360;
export const POINT_CHAT_CARD_EXPANDED_MAX_WIDTH = 960;
export const POINT_CHAT_CARD_EXPANDED_MIN_HEIGHT = 240;
export const POINT_CHAT_CARD_EXPANDED_DEFAULT_HEIGHT = 480;
export const POINT_CHAT_CARD_EXPANDED_MAX_HEIGHT = 560;
export const POINT_CHAT_CARD_EXPANDED_RESIZE_MAX_HEIGHT = 860;

export const POINT_CHAT_BLUR_DISMISS_GRACE_MS = 350;

export const POINT_CHAT_ANCHOR_GAP = 12;
export const POINT_CHAT_EDGE_MARGIN = 12;
export const POINT_CHAT_LARGE_TARGET_HEIGHT_RATIO = 0.75;
export const POINT_CHAT_SHADOW_INSET = 16;
export const POINT_CHAT_MAX_DISPLAYS = 4;

export const FALLBACK_POINT_CHAT_WORK_AREA: PointChatBounds = {
  x: 0,
  y: 0,
  width: 1440,
  height: 900,
};

export interface PointChatDisplaySummary {
  readonly id: number | string;
  readonly bounds: PointChatBounds;
  readonly workArea: PointChatBounds;
  readonly scaleFactor: number;
}

export function matchesRegionDisplay(
  saved: PointChatDisplaySummary,
  crop: PointChatBounds,
  displays: readonly PointChatDisplaySummary[],
): boolean {
  const live = displays.find((d) => d.id === saved.id);
  if (
    !live ||
    !Number.isFinite(live.scaleFactor) ||
    live.scaleFactor !== saved.scaleFactor ||
    !(live.scaleFactor > 0)
  )
    return false;
  const { x, y, width, height } = live.bounds;
  return (
    x === saved.bounds.x &&
    y === saved.bounds.y &&
    width === saved.bounds.width &&
    height === saved.bounds.height &&
    crop.width > 0 &&
    crop.height > 0 &&
    crop.x >= x &&
    crop.y >= y &&
    crop.x + crop.width <= x + width &&
    crop.y + crop.height <= y + height
  );
}

export function selectTargetDisplay<T extends PointChatDisplaySummary>(
  bounds: PointChatBounds,
  displays: readonly T[],
): T | undefined {
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  const containing = displays.find(
    (d) =>
      cx >= d.bounds.x &&
      cx <= d.bounds.x + d.bounds.width &&
      cy >= d.bounds.y &&
      cy <= d.bounds.y + d.bounds.height,
  );
  return containing ?? displays[0];
}

export type PointChatAnchorPlacement =
  | "below"
  | "above"
  | "right"
  | "left"
  | "inside-bottom-right";

export interface AnchoredCardResult {
  readonly bounds: PointChatBounds;
  readonly visibleBounds: PointChatBounds;
  readonly placement: PointChatAnchorPlacement;
}

export function normalizePointChatPlatform(
  platform: NodeJS.Platform = process.platform,
): PointChatPlatform {
  if (platform === "darwin") return "darwin";
  if (platform === "win32") return "win32";
  return "linux";
}

export function pointChatCardSurface(
  platform: PointChatPlatform,
): PointChatSurface {
  if (platform === "darwin") return "vibrant";
  if (platform === "win32") return "translucent";
  return "solid";
}

export function pointChatCardShadowInset(platform: PointChatPlatform): number {
  return platform === "win32" ? POINT_CHAT_SHADOW_INSET : 0;
}

export function pointChatCardUsesTransparency(
  platform: PointChatPlatform,
): boolean {
  return platform === "darwin" || platform === "win32";
}

/**
 * Whether window-level opacity (`BrowserWindow.setOpacity`) can be applied
 * cleanly without opaque/black compositor artifacts. On Linux, only composited
 * Wayland sessions advertise reliable window opacity; non-composited X11
 * degrades gracefully to 100% solid.
 */
export function isPointChatOpacitySupported(
  platform: PointChatPlatform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform === "darwin" || platform === "win32") return true;
  const sessionType = env.XDG_SESSION_TYPE?.trim().toLowerCase();
  return Boolean(env.WAYLAND_DISPLAY?.trim() || sessionType === "wayland");
}

export function resolveEffectivePointChatOpacity(input: {
  readonly configuredOpacity: number;
  readonly opaqueOnHover: boolean;
  readonly hovered: boolean;
  readonly focused: boolean;
  readonly opacitySupported: boolean;
}): number {
  if (!input.opacitySupported) return 1.0;
  if (input.opaqueOnHover && (input.hovered || input.focused)) return 1.0;
  return clampPointChatOpacity(input.configuredOpacity);
}

/**
 * Pure blur-dismiss policy enforcing all five anti-loss guardrails:
 * 1. Streaming reply or voice recording/transcribing in progress
 * 2. Unsent draft text in composer input
 * 3. Context inspector / Agent picker / overflow popover open
 * 4. Manually pinned card in current session
 * 5. Within the post-show/focus grace window (`BLUR_DISMISS_GRACE_MS`)
 * Plus temporary hide during on-demand screenshot capture.
 */
export function shouldAutoClosePointChatOnBlur(input: {
  readonly mode: PointChatAutoCloseOnBlur;
  readonly stage: PointChatStage;
  readonly hasActiveRun: boolean;
  readonly isRecording: boolean;
  readonly hasDraft: boolean;
  readonly popoverOpen: boolean;
  readonly manuallyPinned: boolean;
  readonly screenshotHideInFlight: boolean;
  readonly nowMs: number;
  readonly shownAtMs: number;
  readonly graceMs?: number;
}): boolean {
  if (input.mode === "off") return false;
  if (input.stage !== "composer" && input.stage !== "chat") return false;
  if (input.mode === "idle-stage1" && input.stage !== "composer") return false;
  if (input.hasActiveRun || input.isRecording) return false;
  if (input.hasDraft) return false;
  if (input.popoverOpen) return false;
  if (input.manuallyPinned) return false;
  if (input.screenshotHideInFlight) return false;
  const graceMs = input.graceMs ?? POINT_CHAT_BLUR_DISMISS_GRACE_MS;
  if (input.nowMs - input.shownAtMs < graceMs) return false;
  return true;
}

/**
 * Clamps a user-dragged or persisted Stage 2 chat card visible content size
 * inside safe minimum/maximum bounds and the active display's `workArea`,
 * accounting for any transparent outer window `shadowInset` so the outer
 * window never exceeds `workArea` (even on small viewports like 320×220).
 */
export function clampResizableChatCardSize(
  requested: Partial<PointChatCardSize>,
  workArea: PointChatBounds,
  shadowInset = 0,
): PointChatCardSize {
  const inset = Math.max(0, Math.round(shadowInset));
  const workWidth = Math.max(1, Math.floor(workArea.width));
  const workHeight = Math.max(1, Math.floor(workArea.height));
  const maxVisibleW = Math.max(1, workWidth - inset * 2);
  const maxVisibleH = Math.max(1, workHeight - inset * 2);
  const edgePad = inset > 0 ? inset * 2 : POINT_CHAT_EDGE_MARGIN * 2;
  const availWidth = Math.max(
    1,
    Math.min(maxVisibleW, Math.max(1, workWidth - edgePad)),
  );
  const availHeight = Math.max(
    1,
    Math.min(maxVisibleH, Math.max(1, workHeight - edgePad)),
  );
  const minWidth = Math.min(POINT_CHAT_CARD_EXPANDED_MIN_WIDTH, availWidth);
  const minHeight = Math.min(POINT_CHAT_CARD_EXPANDED_MIN_HEIGHT, availHeight);
  const maxWidth = Math.max(
    minWidth,
    Math.min(POINT_CHAT_CARD_EXPANDED_MAX_WIDTH, availWidth),
  );
  const maxHeight = Math.max(
    minHeight,
    Math.min(POINT_CHAT_CARD_EXPANDED_RESIZE_MAX_HEIGHT, availHeight),
  );
  const rawWidth =
    requested.width !== undefined && Number.isFinite(requested.width)
      ? Math.round(requested.width)
      : POINT_CHAT_CARD_EXPANDED_WIDTH;
  const rawHeight =
    requested.height !== undefined && Number.isFinite(requested.height)
      ? Math.round(requested.height)
      : POINT_CHAT_CARD_EXPANDED_DEFAULT_HEIGHT;
  return {
    width: Math.min(maxWidth, Math.max(minWidth, rawWidth)),
    height: Math.min(maxHeight, Math.max(minHeight, rawHeight)),
  };
}

export function computeStage2WindowSizeBounds(
  workArea: PointChatBounds,
  shadowInset: number,
): {
  readonly minWidth: number;
  readonly minHeight: number;
  readonly maxWidth: number;
  readonly maxHeight: number;
} {
  const inset = Math.max(0, Math.round(shadowInset));
  const workWidth = Math.max(1, Math.floor(workArea.width));
  const workHeight = Math.max(1, Math.floor(workArea.height));
  const minVisible = clampResizableChatCardSize(
    {
      width: POINT_CHAT_CARD_EXPANDED_MIN_WIDTH,
      height: POINT_CHAT_CARD_EXPANDED_MIN_HEIGHT,
    },
    workArea,
    inset,
  );
  const maxVisible = clampResizableChatCardSize(
    {
      width: POINT_CHAT_CARD_EXPANDED_MAX_WIDTH,
      height: POINT_CHAT_CARD_EXPANDED_RESIZE_MAX_HEIGHT,
    },
    workArea,
    inset,
  );
  const maxWidth = Math.min(workWidth, maxVisible.width + inset * 2);
  const maxHeight = Math.min(workHeight, maxVisible.height + inset * 2);
  return {
    minWidth: Math.min(maxWidth, minVisible.width + inset * 2),
    minHeight: Math.min(maxHeight, minVisible.height + inset * 2),
    maxWidth,
    maxHeight,
  };
}

export function clampCardContentSize(
  requested: { readonly width?: number; readonly height: number },
  stage: "composer" | "chat",
  workArea: PointChatBounds,
  options?: {
    readonly allowUserResize?: boolean;
    readonly compactMode?: boolean;
    readonly shadowInset?: number;
  },
): { readonly width: number; readonly height: number } {
  const inset = Math.max(0, Math.round(options?.shadowInset ?? 0));
  if (stage === "chat" && options?.allowUserResize) {
    return clampResizableChatCardSize(requested, workArea, inset);
  }
  const defaultWidth =
    stage === "chat"
      ? POINT_CHAT_CARD_EXPANDED_WIDTH
      : POINT_CHAT_CARD_COMPACT_WIDTH;
  const rawMinHeight =
    stage === "chat"
      ? POINT_CHAT_CARD_EXPANDED_MIN_HEIGHT
      : options?.compactMode
        ? POINT_CHAT_CARD_COMPACT_BAR_MIN_HEIGHT
        : POINT_CHAT_CARD_COMPACT_MIN_HEIGHT;
  const maxHeight =
    stage === "chat"
      ? POINT_CHAT_CARD_EXPANDED_MAX_HEIGHT
      : POINT_CHAT_CARD_COMPACT_MAX_HEIGHT;
  const pad = Math.max(24, inset * 2);
  const maxAllowedWidth = Math.max(
    1,
    Math.min(
      Math.floor(workArea.width) - inset * 2,
      Math.floor(workArea.width) - pad,
    ),
  );
  const maxAllowedHeight = Math.max(
    1,
    Math.min(
      Math.floor(workArea.height) - inset * 2,
      Math.floor(workArea.height) - pad,
    ),
  );
  const minWidth = Math.min(320, maxAllowedWidth);
  const minHeight = Math.min(rawMinHeight, maxAllowedHeight);
  const rawWidth =
    requested.width !== undefined && Number.isFinite(requested.width)
      ? Math.round(requested.width)
      : defaultWidth;
  const rawHeight = Number.isFinite(requested.height)
    ? Math.round(requested.height)
    : stage === "chat"
      ? POINT_CHAT_CARD_EXPANDED_DEFAULT_HEIGHT
      : options?.compactMode
        ? POINT_CHAT_CARD_COMPACT_BAR_DEFAULT_HEIGHT
        : POINT_CHAT_CARD_COMPACT_DEFAULT_HEIGHT;
  return {
    width: Math.min(maxAllowedWidth, Math.max(minWidth, rawWidth)),
    height: Math.min(
      maxAllowedHeight,
      Math.min(maxHeight, Math.max(minHeight, rawHeight)),
    ),
  };
}

function clampRectToWorkArea(
  rect: PointChatBounds,
  workArea: PointChatBounds,
  margin: number,
): PointChatBounds {
  const width = Math.min(Math.max(1, Math.round(rect.width)), workArea.width);
  const height = Math.min(
    Math.max(1, Math.round(rect.height)),
    workArea.height,
  );
  const minX =
    workArea.x + Math.min(margin, Math.max(0, workArea.width - width));
  const maxX = workArea.x + Math.max(0, workArea.width - width - margin);
  const minY =
    workArea.y + Math.min(margin, Math.max(0, workArea.height - height));
  const maxY = workArea.y + Math.max(0, workArea.height - height - margin);
  const safeMaxX = Math.max(minX, maxX);
  const safeMaxY = Math.max(minY, maxY);
  return {
    x: Math.min(safeMaxX, Math.max(minX, Math.round(rect.x))),
    y: Math.min(safeMaxY, Math.max(minY, Math.round(rect.y))),
    width,
    height,
  };
}

function expandForShadow(
  visible: PointChatBounds,
  shadowInset: number,
): PointChatBounds {
  const inset = Math.max(0, Math.round(shadowInset));
  return {
    x: Math.round(visible.x - inset),
    y: Math.round(visible.y - inset),
    width: Math.round(visible.width + inset * 2),
    height: Math.round(visible.height + inset * 2),
  };
}

function shrinkFromShadow(
  outer: PointChatBounds,
  shadowInset: number,
): PointChatBounds {
  const inset = Math.max(0, Math.round(shadowInset));
  return {
    x: Math.round(outer.x + inset),
    y: Math.round(outer.y + inset),
    width: Math.max(1, Math.round(outer.width - inset * 2)),
    height: Math.max(1, Math.round(outer.height - inset * 2)),
  };
}

function centeredX(
  target: PointChatBounds,
  cardWidth: number,
  workArea: PointChatBounds,
): number {
  const ideal = Math.round(target.x + (target.width - cardWidth) / 2);
  const minX = workArea.x + POINT_CHAT_EDGE_MARGIN;
  const maxX = Math.max(
    minX,
    workArea.x + workArea.width - cardWidth - POINT_CHAT_EDGE_MARGIN,
  );
  return Math.min(maxX, Math.max(minX, ideal));
}

function centeredY(
  target: PointChatBounds,
  cardHeight: number,
  workArea: PointChatBounds,
): number {
  const ideal = Math.round(target.y + (target.height - cardHeight) / 2);
  const minY = workArea.y + POINT_CHAT_EDGE_MARGIN;
  const maxY = Math.max(
    minY,
    workArea.y + workArea.height - cardHeight - POINT_CHAT_EDGE_MARGIN,
  );
  return Math.min(maxY, Math.max(minY, ideal));
}

/**
 * Anchors the Point & Chat card relative to the selected target bounds inside
 * the display's `workArea`:
 * - Default: 12 DIP below target, centered horizontally and clamped to edges.
 * - Bottom overflow: flips 12 DIP above target.
 * - Large targets (>75% of screen height) or tight vertical space: places
 *   right-adjacent, left-adjacent, or bottom-right inside the work area.
 */
export function computeAnchoredCardBounds(input: {
  readonly target: PointChatBounds;
  readonly workArea: PointChatBounds;
  readonly cardWidth?: number;
  readonly cardHeight?: number;
  readonly stage?: "composer" | "chat";
  readonly shadowInset?: number;
  readonly allowUserResize?: boolean;
  readonly compactMode?: boolean;
}): AnchoredCardResult {
  const stage = input.stage ?? "composer";
  const workArea = input.workArea;
  const target = input.target;
  const inset = Math.max(0, Math.round(input.shadowInset ?? 0));
  const sized = clampCardContentSize(
    {
      ...(input.cardWidth !== undefined ? { width: input.cardWidth } : {}),
      height:
        input.cardHeight ??
        (stage === "chat"
          ? POINT_CHAT_CARD_EXPANDED_DEFAULT_HEIGHT
          : input.compactMode
            ? POINT_CHAT_CARD_COMPACT_BAR_DEFAULT_HEIGHT
            : POINT_CHAT_CARD_COMPACT_DEFAULT_HEIGHT),
    },
    stage,
    workArea,
    {
      allowUserResize: input.allowUserResize,
      compactMode: input.compactMode,
      shadowInset: inset,
    },
  );
  const cardWidth = sized.width;
  const cardHeight = sized.height;
  const workBottom = workArea.y + workArea.height;
  const workRight = workArea.x + workArea.width;
  const edgeMargin = Math.max(POINT_CHAT_EDGE_MARGIN, inset);

  const trySideOrInside = (): AnchoredCardResult => {
    const rightX = Math.round(target.x + target.width + POINT_CHAT_ANCHOR_GAP);
    if (rightX + cardWidth <= workRight - edgeMargin) {
      const visible = clampRectToWorkArea(
        {
          x: rightX,
          y: centeredY(target, cardHeight, workArea),
          width: cardWidth,
          height: cardHeight,
        },
        workArea,
        edgeMargin,
      );
      return {
        placement: "right",
        visibleBounds: visible,
        bounds: expandForShadow(visible, inset),
      };
    }
    const leftX = Math.round(target.x - POINT_CHAT_ANCHOR_GAP - cardWidth);
    if (leftX >= workArea.x + edgeMargin) {
      const visible = clampRectToWorkArea(
        {
          x: leftX,
          y: centeredY(target, cardHeight, workArea),
          width: cardWidth,
          height: cardHeight,
        },
        workArea,
        edgeMargin,
      );
      return {
        placement: "left",
        visibleBounds: visible,
        bounds: expandForShadow(visible, inset),
      };
    }
    const visible = clampRectToWorkArea(
      {
        x: workRight - cardWidth - edgeMargin,
        y: workBottom - cardHeight - edgeMargin,
        width: cardWidth,
        height: cardHeight,
      },
      workArea,
      edgeMargin,
    );
    return {
      placement: "inside-bottom-right",
      visibleBounds: visible,
      bounds: expandForShadow(visible, inset),
    };
  };

  if (target.height > workArea.height * POINT_CHAT_LARGE_TARGET_HEIGHT_RATIO) {
    return trySideOrInside();
  }

  const belowY = Math.round(target.y + target.height + POINT_CHAT_ANCHOR_GAP);
  if (belowY + cardHeight <= workBottom - edgeMargin) {
    const visible = clampRectToWorkArea(
      {
        x: centeredX(target, cardWidth, workArea),
        y: belowY,
        width: cardWidth,
        height: cardHeight,
      },
      workArea,
      edgeMargin,
    );
    return {
      placement: "below",
      visibleBounds: visible,
      bounds: expandForShadow(visible, inset),
    };
  }

  const aboveY = Math.round(target.y - POINT_CHAT_ANCHOR_GAP - cardHeight);
  if (aboveY >= workArea.y + edgeMargin) {
    const visible = clampRectToWorkArea(
      {
        x: centeredX(target, cardWidth, workArea),
        y: aboveY,
        width: cardWidth,
        height: cardHeight,
      },
      workArea,
      edgeMargin,
    );
    return {
      placement: "above",
      visibleBounds: visible,
      bounds: expandForShadow(visible, inset),
    };
  }

  return trySideOrInside();
}

/**
 * Morphs card bounds (compact composer -> expanded chat card or height resize)
 * while keeping the edge closest to the target anchored:
 * - `"below"`: keeps top edge fixed and expands downward.
 * - `"above"`: keeps bottom edge fixed and expands upward.
 * - `"right"`: keeps left edge fixed.
 * - `"left"`: keeps right edge fixed.
 * - `"inside-bottom-right"`: keeps bottom-right corner fixed.
 */
export function computeMorphedCardBounds(input: {
  readonly currentBounds: PointChatBounds;
  readonly placement: PointChatAnchorPlacement;
  readonly targetWidth?: number;
  readonly targetHeight: number;
  readonly stage: "composer" | "chat";
  readonly workArea: PointChatBounds;
  readonly shadowInset?: number;
  readonly allowUserResize?: boolean;
  readonly compactMode?: boolean;
}): {
  readonly bounds: PointChatBounds;
  readonly visibleBounds: PointChatBounds;
} {
  const inset = Math.max(0, Math.round(input.shadowInset ?? 0));
  const currentVisible = shrinkFromShadow(input.currentBounds, inset);
  const sized = clampCardContentSize(
    {
      width: input.targetWidth ?? currentVisible.width,
      height: input.targetHeight,
    },
    input.stage,
    input.workArea,
    {
      allowUserResize: input.allowUserResize,
      compactMode: input.compactMode,
      shadowInset: inset,
    },
  );
  const nextWidth = sized.width;
  const nextHeight = sized.height;
  const centerX = currentVisible.x + currentVisible.width / 2;
  let nextX = Math.round(centerX - nextWidth / 2);
  let nextY = currentVisible.y;

  switch (input.placement) {
    case "below":
      nextY = currentVisible.y;
      break;
    case "above":
      nextY = Math.round(currentVisible.y + currentVisible.height - nextHeight);
      break;
    case "right":
      nextX = currentVisible.x;
      nextY = Math.round(
        currentVisible.y + (currentVisible.height - nextHeight) / 2,
      );
      break;
    case "left":
      nextX = Math.round(currentVisible.x + currentVisible.width - nextWidth);
      nextY = Math.round(
        currentVisible.y + (currentVisible.height - nextHeight) / 2,
      );
      break;
    case "inside-bottom-right":
      nextX = Math.round(currentVisible.x + currentVisible.width - nextWidth);
      nextY = Math.round(currentVisible.y + currentVisible.height - nextHeight);
      break;
  }

  const visibleBounds = clampRectToWorkArea(
    { x: nextX, y: nextY, width: nextWidth, height: nextHeight },
    input.workArea,
    Math.max(POINT_CHAT_EDGE_MARGIN, inset),
  );
  return {
    visibleBounds,
    bounds: expandForShadow(visibleBounds, inset),
  };
}

/**
 * Builds transparent per-display overlay window options. Uses macOS
 * non-activating `type: "panel"` and NEVER sets `fullscreen: true` so full-screen
 * Space transitions and target app focus are never disturbed.
 */
export function buildPointOverlayWindowOptions(
  platform: PointChatPlatform,
  displayBounds: PointChatBounds,
): BrowserWindowConstructorOptions {
  const common: BrowserWindowConstructorOptions = {
    x: Math.round(displayBounds.x),
    y: Math.round(displayBounds.y),
    width: Math.max(1, Math.round(displayBounds.width)),
    height: Math.max(1, Math.round(displayBounds.height)),
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    enableLargerThanScreen: true,
    autoHideMenuBar: true,
    show: false,
    title: "LingerX Point & Chat Overlay",
  };
  if (platform === "darwin") {
    return {
      ...common,
      type: "panel",
      roundedCorners: false,
    };
  }
  if (platform === "win32") {
    return {
      ...common,
      roundedCorners: false,
      thickFrame: false,
    };
  }
  return {
    ...common,
    roundedCorners: false,
  };
}

/**
 * Builds floating Point & Chat composer/chat card window options. Uses macOS
 * non-activating `type: "panel"` with native vibrancy, Windows transparent
 * CSS-shadow frame, and solid opaque fallback on Linux.
 */
export function buildPointCardWindowOptions(
  platform: PointChatPlatform,
  bounds: PointChatBounds,
  backgroundColor: string,
  options?: {
    readonly resizable?: boolean;
    readonly alwaysOnTop?: boolean;
  },
): BrowserWindowConstructorOptions {
  const common: BrowserWindowConstructorOptions = {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.max(1, Math.round(bounds.width)),
    height: Math.max(1, Math.round(bounds.height)),
    useContentSize: true,
    frame: false,
    resizable: options?.resizable ?? false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: options?.alwaysOnTop ?? true,
    skipTaskbar: true,
    autoHideMenuBar: true,
    show: false,
    title: "LingerX Point & Chat",
  };
  if (platform === "darwin") {
    return {
      ...common,
      type: "panel",
      transparent: true,
      backgroundColor: "#00000000",
      vibrancy: "under-window",
      visualEffectState: "active",
      roundedCorners: true,
      hasShadow: true,
    };
  }
  if (platform === "win32") {
    return {
      ...common,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      roundedCorners: false,
      thickFrame: false,
    };
  }
  return {
    ...common,
    transparent: false,
    backgroundColor,
    hasShadow: true,
    roundedCorners: true,
  };
}
