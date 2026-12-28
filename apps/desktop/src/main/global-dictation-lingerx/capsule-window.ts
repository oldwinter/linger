// Pure geometry, non-focus-stealing window options, and view interface for the
// Global Dictation bottom-center floating preview capsule. Reuses voice-window
// level/inset/platform primitives without modifying voice-window.ts.
// Electron types only so every branch is deterministically unit-testable.

import type { BrowserWindowConstructorOptions } from "electron";

import type { Language } from "../../i18n/language.js";
import type {
  GlobalDictationBlockedReason,
  GlobalDictationMode,
  GlobalDictationNoticeCode,
  GlobalDictationState,
  GlobalDictationTranscriptionDestination,
} from "../../shared/global-dictation-api.js";
import {
  voiceIslandInset,
  voiceIslandSupported,
  voiceWindowLevel,
  type VoiceWindowArea,
  type VoiceWindowLevel,
  type VoiceWindowPlatform,
  type VoiceWindowSize,
} from "../voice-window.js";

export const DICTATION_CAPSULE_COMPACT_SIZE: VoiceWindowSize = {
  width: 348,
  height: 52,
};

export const DICTATION_CAPSULE_EXPANDED_SIZE: VoiceWindowSize = {
  width: 440,
  height: 164,
};

export const DICTATION_CAPSULE_BOTTOM_MARGIN = 28;

export interface GlobalDictationCapsulePayload {
  readonly state: GlobalDictationState;
  readonly mode: GlobalDictationMode;
  readonly previewText: string;
  readonly expanded: boolean;
  readonly transcriptionDestination: GlobalDictationTranscriptionDestination;
  readonly providerLabel: string;
  readonly providerEngine?: string | null;
  readonly elapsedMs: number;
  readonly maxDurationMs: number;
  readonly blockedReason: GlobalDictationBlockedReason | null;
  readonly noticeCode?: GlobalDictationNoticeCode | null;
  readonly noticeMessage: string | null;
  readonly hasLastDictation: boolean;
  readonly testSession: boolean;
}

export interface GlobalDictationCapsuleView {
  showInactive(payload: GlobalDictationCapsulePayload): void;
  update(payload: GlobalDictationCapsulePayload): void;
  setExpanded(expanded: boolean): void;
  setLanguage?(language: Language): void;
  hide(): void;
  isVisible(): boolean;
  destroy(): void;
}

export function dictationCapsuleInset(platform: VoiceWindowPlatform): number {
  return voiceIslandInset(platform);
}

export function dictationCapsuleLevel(
  platform: VoiceWindowPlatform,
): VoiceWindowLevel {
  return voiceWindowLevel(platform);
}

export function dictationCapsuleTargetSize(
  expanded: boolean,
  platform: VoiceWindowPlatform,
  workArea?: VoiceWindowArea,
): VoiceWindowSize {
  const base = expanded
    ? DICTATION_CAPSULE_EXPANDED_SIZE
    : DICTATION_CAPSULE_COMPACT_SIZE;
  const pad = Math.max(0, Math.round(dictationCapsuleInset(platform))) * 2;
  const rawWidth = base.width + pad;
  const rawHeight = base.height + pad;
  if (!workArea) {
    return { width: rawWidth, height: rawHeight };
  }
  return {
    width: Math.min(Math.max(1, workArea.width), rawWidth),
    height: Math.min(Math.max(1, workArea.height), rawHeight),
  };
}

/**
 * Anchors the Global Dictation capsule at bottom-center of the active display
 * work area, subtracting the transparent shadow inset so the visible pill sits
 * cleanly above the Dock / taskbar without clipping off screen.
 */
export function dictationCapsulePosition(
  windowSize: VoiceWindowSize,
  workArea: VoiceWindowArea,
  inset = 0,
): { readonly x: number; readonly y: number } {
  const bottomMargin = Math.max(
    0,
    DICTATION_CAPSULE_BOTTOM_MARGIN - Math.max(0, Math.round(inset)),
  );
  const maxX = workArea.x + Math.max(0, workArea.width - windowSize.width);
  const maxY = workArea.y + Math.max(0, workArea.height - windowSize.height);
  const centeredX =
    workArea.x + Math.round((workArea.width - windowSize.width) / 2);
  const anchoredY =
    workArea.y + workArea.height - windowSize.height - bottomMargin;
  return {
    x: Math.min(maxX, Math.max(workArea.x, centeredX)),
    y: Math.min(maxY, Math.max(workArea.y, anchoredY)),
  };
}

/**
 * Computes bottom-center anchored bounds when expanding or collapsing the
 * capsule preview drawer, clamping strictly inside `workArea`.
 */
export function dictationCapsuleBounds(
  expanded: boolean,
  platform: VoiceWindowPlatform,
  workArea: VoiceWindowArea,
): VoiceWindowArea {
  const inset = dictationCapsuleInset(platform);
  const size = dictationCapsuleTargetSize(expanded, platform, workArea);
  const pos = dictationCapsulePosition(size, workArea, inset);
  return {
    x: pos.x,
    y: pos.y,
    width: size.width,
    height: size.height,
  };
}

/**
 * Builds non-focus-stealing `BrowserWindow` options matching `voice-window.ts`
 * frameless island patterns. `focusable: false` and `show: false` guarantee
 * the capsule never steals keyboard focus from the user's active application
 * when shown via `showInactive()`.
 */
export function dictationCapsuleWindowOptions(
  platform: VoiceWindowPlatform,
  preloadPath: string,
  partition: string,
  workArea?: VoiceWindowArea,
  fallbackBackgroundColor = "#14161a",
  title = "LingerX Dictation",
): BrowserWindowConstructorOptions {
  const transparent = voiceIslandSupported(platform);
  const bounds = workArea
    ? dictationCapsuleBounds(false, platform, workArea)
    : undefined;
  const size = bounds ?? dictationCapsuleTargetSize(false, platform, undefined);
  return {
    title,
    ...(bounds ? { x: bounds.x, y: bounds.y } : {}),
    width: size.width,
    height: size.height,
    useContentSize: true,
    focusable: false,
    show: false,
    frame: false,
    transparent,
    backgroundColor: transparent ? "#00000000" : fallbackBackgroundColor,
    hasShadow: false,
    roundedCorners: false,
    ...(transparent && platform === "win32" ? { thickFrame: false } : {}),
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  };
}
