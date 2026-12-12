// Pure window geometry, platform framing, cursor-display positioning, and
// smooth resize bounds for the unified Desktop Quick Panel. Electron types
// only so unit tests exercise every platform branch without spawning windows.
import type { BrowserWindowConstructorOptions } from "electron";

export const QUICK_PANEL_WIDTH = 640;
export const QUICK_PANEL_MIN_HEIGHT = 128;
export const QUICK_PANEL_DEFAULT_HEIGHT = 368;
export const QUICK_PANEL_MAX_HEIGHT = 560;
export const QUICK_PANEL_SHADOW_INSET = 16;
export const BLUR_DISMISS_GRACE_MS = 160;

export interface QuickPanelSize {
  readonly width: number;
  readonly height: number;
}

export interface QuickPanelWorkArea extends QuickPanelSize {
  readonly x: number;
  readonly y: number;
}

export const FALLBACK_QUICK_PANEL_WORK_AREA: QuickPanelWorkArea = {
  x: 0,
  y: 0,
  width: 1440,
  height: 900,
};

export function quickPanelShadowInset(platform: NodeJS.Platform): number {
  return platform === "win32" ? QUICK_PANEL_SHADOW_INSET : 0;
}

export function quickPanelUsesTransparency(platform: NodeJS.Platform): boolean {
  return platform === "darwin" || platform === "win32";
}

export function clampQuickPanelContentHeight(height: number): number {
  return Math.min(
    QUICK_PANEL_MAX_HEIGHT,
    Math.max(QUICK_PANEL_MIN_HEIGHT, Math.round(height)),
  );
}

/** Builds platform-appropriate frameless Quick Panel BrowserWindow options:
 * native macOS vibrancy + rounded corners, Windows transparent CSS-shadow
 * frame (avoiding DWM rectangular artifacts), and opaque solid fallback on
 * Linux where compositor transparency is not guaranteed. */
export function quickPanelWindowOptions(
  platform: NodeJS.Platform,
  height: number,
  title: string,
  backgroundColor: string,
): BrowserWindowConstructorOptions {
  const inset = quickPanelShadowInset(platform);
  const pad = inset * 2;
  const width = QUICK_PANEL_WIDTH + pad;
  const outerHeight = clampQuickPanelContentHeight(height) + pad;
  const common: BrowserWindowConstructorOptions = {
    width,
    height: outerHeight,
    useContentSize: true,
    frame: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    autoHideMenuBar: true,
    show: false,
    title,
  };
  if (platform === "darwin") {
    return {
      ...common,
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

/** Places the Quick Panel horizontally centered in the optical upper-center
 * band of the active display (like Spotlight and Raycast), clamped cleanly
 * inside the display workArea. */
export function quickPanelPosition(
  windowSize: QuickPanelSize,
  workArea: QuickPanelWorkArea,
  inset = 0,
): { readonly x: number; readonly y: number } {
  const safeInset = Math.max(0, Math.round(inset));
  const width = Math.min(
    workArea.width,
    Math.max(1, Math.round(windowSize.width)),
  );
  const height = Math.min(
    workArea.height,
    Math.max(1, Math.round(windowSize.height)),
  );
  const idealTopOffset = Math.round(
    Math.min(176, Math.max(56, workArea.height * 0.19)),
  );
  const maxX = workArea.x + Math.max(0, workArea.width - width);
  const maxY = workArea.y + Math.max(0, workArea.height - height);
  return {
    x: Math.min(
      maxX,
      Math.max(
        workArea.x,
        workArea.x + Math.round((workArea.width - width) / 2),
      ),
    ),
    y: Math.min(
      maxY,
      Math.max(
        workArea.y,
        workArea.y + Math.max(0, idealTopOffset - safeInset),
      ),
    ),
  };
}

/** Adapts window height cleanly while keeping x and top y steady, only
 * shifting upward if the expanded height would extend past the display bottom. */
export function quickPanelResizedBounds(
  current: QuickPanelWorkArea,
  contentHeight: number,
  workArea: QuickPanelWorkArea,
  inset = 0,
): QuickPanelWorkArea {
  const pad = Math.max(0, Math.round(inset)) * 2;
  const width = Math.min(workArea.width, QUICK_PANEL_WIDTH + pad);
  const height = Math.min(
    workArea.height,
    clampQuickPanelContentHeight(contentHeight) + pad,
  );
  const maxX = workArea.x + Math.max(0, workArea.width - width);
  const maxY = workArea.y + Math.max(0, workArea.height - height);
  return {
    x: Math.min(maxX, Math.max(workArea.x, Math.round(current.x))),
    y: Math.min(maxY, Math.max(workArea.y, Math.round(current.y))),
    width,
    height,
  };
}
