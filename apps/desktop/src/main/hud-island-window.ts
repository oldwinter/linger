// Pure geometry, centered resize bounds, and shortcut formatting helpers for
// the Desktop Dynamic Island HUD. Electron types only so unit tests cover every
// platform branch without spawning windows.
import {
  framelessVoiceIslandInset,
  supportsFramelessVoiceIsland,
} from "../shared/api.js";
import type { HudAnchorPreset } from "../shared/hud-island.js";
import {
  voiceWindowPosition,
  type VoiceWindowArea,
  type VoiceWindowPlatform,
  type VoiceWindowSize,
} from "./voice-window.js";

export const HUD_PILL_WIDTH = 328;
export const HUD_PILL_HEIGHT = 44;
export const HUD_CONFIRM_HEIGHT = 118;
export const HUD_EXPANDED_WIDTH = 404;
export const HUD_EXPANDED_HEIGHT = 224;
export const HUD_EXPANDED_MAX_HEIGHT = 396;
const HUD_TOP_MARGIN = 8;

export function hudIslandInset(platform: VoiceWindowPlatform): number {
  return framelessVoiceIslandInset(platform);
}

/**
 * Default anchor for the Dynamic Island HUD. On macOS (and top-center preset),
 * subtracts the transparent shadow inset from the top margin (mirroring
 * `voiceWindowPosition`) so the visible capsule sits right below the menu bar
 * and notch instead of floating too low.
 */
export function hudDefaultPosition(
  windowSize: VoiceWindowSize,
  workArea: VoiceWindowArea,
  anchor: HudAnchorPreset = "top-center",
  inset = 0,
): { readonly x: number; readonly y: number } {
  if (anchor === "bottom-right") {
    return voiceWindowPosition(windowSize, workArea, inset);
  }
  const topMargin = Math.max(0, HUD_TOP_MARGIN - Math.max(0, inset));
  const maxX = workArea.x + Math.max(0, workArea.width - windowSize.width);
  const maxY = workArea.y + Math.max(0, workArea.height - windowSize.height);
  return {
    x: Math.min(
      maxX,
      Math.max(
        workArea.x,
        workArea.x + Math.round((workArea.width - windowSize.width) / 2),
      ),
    ),
    y: Math.min(maxY, Math.max(workArea.y, workArea.y + topMargin)),
  };
}

/**
 * Clamps HUD window bounds cleanly inside the active display's workArea so
 * expanding near an edge or disconnecting a monitor never clips the capsule.
 */
export function hudClampBounds(
  current: { readonly x: number; readonly y: number },
  targetSize: VoiceWindowSize,
  workArea: VoiceWindowArea,
): VoiceWindowArea {
  const width = Math.min(
    workArea.width,
    Math.max(1, Math.round(targetSize.width)),
  );
  const height = Math.min(
    workArea.height,
    Math.max(1, Math.round(targetSize.height)),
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

/**
 * Resizes the HUD around its current horizontal center so expanding from the
 * compact capsule pill to the wider Raycast drawer feels symmetrical below the
 * notch, while clamping cleanly inside the active display workArea.
 */
export function hudResizeCenteredBounds(
  current: VoiceWindowArea,
  targetSize: VoiceWindowSize,
  workArea: VoiceWindowArea,
): VoiceWindowArea {
  const targetWidth = Math.min(
    workArea.width,
    Math.max(1, Math.round(targetSize.width)),
  );
  const centeredX = current.x + Math.round((current.width - targetWidth) / 2);
  return hudClampBounds({ x: centeredX, y: current.y }, targetSize, workArea);
}

/**
 * Formats an Electron accelerator string into compact keycap notation for the
 * HUD command list (e.g. `CommandOrControl+Alt+Space` -> `⌘⌥Space` on macOS).
 */
export function formatAcceleratorCompact(
  accelerator: string,
  platform: VoiceWindowPlatform,
): string {
  const isMac = platform === "darwin";
  const parts = accelerator
    .split("+")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) return "";
  if (isMac) {
    return parts
      .map((token) => {
        switch (token.toLowerCase()) {
          case "commandorcontrol":
          case "cmdorctrl":
          case "command":
          case "cmd":
          case "meta":
          case "super":
            return "⌘";
          case "control":
          case "ctrl":
            return "⌃";
          case "alt":
          case "option":
            return "⌥";
          case "shift":
            return "⇧";
          case "return":
          case "enter":
            return "↵";
          default:
            return token;
        }
      })
      .join("");
  }
  return parts
    .map((token) => {
      switch (token.toLowerCase()) {
        case "commandorcontrol":
        case "cmdorctrl":
        case "control":
        case "ctrl":
          return "Ctrl";
        case "alt":
        case "option":
          return "Alt";
        case "shift":
          return "Shift";
        default:
          return token;
      }
    })
    .join("+");
}

export function buildHudWindowOptions(
  platform: VoiceWindowPlatform,
  fallbackBackgroundColor: string,
  workArea?: VoiceWindowArea,
) {
  const framelessTransparent = supportsFramelessVoiceIsland(platform);
  const inset = hudIslandInset(platform);
  const pad = inset * 2;
  const rawWidth = HUD_PILL_WIDTH + pad;
  const rawHeight = HUD_PILL_HEIGHT + pad;
  const width = workArea ? Math.min(workArea.width, rawWidth) : rawWidth;
  const height = workArea ? Math.min(workArea.height, rawHeight) : rawHeight;
  return {
    width,
    height,
    useContentSize: true,
    frame: false,
    transparent: framelessTransparent,
    backgroundColor: framelessTransparent
      ? "#00000000"
      : fallbackBackgroundColor,
    hasShadow: false,
    roundedCorners: false,
    ...(framelessTransparent && platform === "win32"
      ? { thickFrame: false }
      : {}),
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    autoHideMenuBar: true,
    show: false,
  } as const;
}
