// Shared IPC contract, types, and geometry constants for the Desktop Watch PiP
// floating stack (Alma A9 Phase 1).
// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import type {
  OpenKitchenBlocker,
  OpenKitchenCursor,
  OpenKitchenFeedStatus,
  OpenKitchenSessionSourceKind,
  OpenKitchenSessionState,
} from "./open-kitchen-api.js";

export const WATCH_PIP_DEFAULT_WIDTH = 380;
export const WATCH_PIP_DEFAULT_HEIGHT = 250;
export const WATCH_PIP_MIN_WIDTH = 240;
export const WATCH_PIP_MIN_HEIGHT = 160;
export const WATCH_PIP_MAX_WIDTH = 640;
export const WATCH_PIP_MAX_HEIGHT = 480;

export const DEFAULT_WATCH_PIP_PREFERENCES = {
  autoShow: true,
  alwaysOnTop: true,
  hideInFullscreen: false,
  contentProtection: true,
} as const;

export interface WatchPipPreferences {
  readonly autoShow: boolean;
  readonly alwaysOnTop: boolean;
  readonly hideInFullscreen: boolean;
  readonly contentProtection: boolean;
}

export interface WatchPipPreferencesPatch {
  readonly autoShow?: boolean;
  readonly alwaysOnTop?: boolean;
  readonly hideInFullscreen?: boolean;
  readonly contentProtection?: boolean;
}

export interface WatchPipBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type WatchPipPrivacyReason =
  | "login_form"
  | "two_factor"
  | "passkey_sso"
  | "qr_code"
  | "captcha"
  | "vault_fill"
  | "locked";

export interface WatchPipItem {
  readonly sessionId: string;
  readonly roomId?: string;
  readonly agentId?: string;
  readonly sourceKind?: OpenKitchenSessionSourceKind;
  readonly appName?: string;
  readonly bundleId?: string;
  readonly state: OpenKitchenSessionState;
  readonly domain?: string;
  readonly displayUrl?: string;
  readonly pageTitle?: string;
  readonly stepKind?: string;
  readonly stepSummary?: string;
  readonly cursor?: OpenKitchenCursor;
  readonly blocker?: OpenKitchenBlocker;
  readonly frameSeq: number;
  readonly frameDataUrl?: string;
  readonly frameWidth?: number;
  readonly frameHeight?: number;
  readonly canTakeOver: boolean;
  readonly interactive: boolean;
  readonly privacyVeil: boolean;
  readonly privacyReason?: WatchPipPrivacyReason;
  readonly feedStatus?: OpenKitchenFeedStatus;
  readonly feedDegraded?: boolean;
  readonly inputYieldActive?: boolean;
  readonly completing: boolean;
  readonly envColor?: string;
  readonly envLabel?: string;
  readonly updatedAt: string;
}

export type WatchPipThemeMode = "light" | "dark";

export interface WatchPipWindowSnapshot {
  readonly theme: WatchPipThemeMode;
  readonly items: readonly WatchPipItem[];
  readonly selectedSessionId?: string;
  readonly airgapPaused: boolean;
  readonly locked: boolean;
  readonly preferences: WatchPipPreferences;
}

export interface WatchPipLocalePayload {
  readonly language: string;
  readonly messages: Readonly<Record<string, readonly [string, unknown]>>;
}

export interface WatchPipDesktopState {
  readonly supported: boolean;
  readonly visible: boolean;
  readonly activeCount: number;
  readonly selectedSessionId?: string;
  readonly preferences: WatchPipPreferences;
  readonly hasCustomBounds: boolean;
  readonly nativeCuaPipActive?: boolean;
  readonly avoidanceActive?: boolean;
  readonly cuaFeedCount?: number;
}

export interface WatchPipActionResult {
  readonly ok: boolean;
  readonly state?: WatchPipDesktopState;
  readonly error?: string;
}

export interface DesktopWatchPipApi {
  getState(): Promise<WatchPipDesktopState>;
  updatePreferences(
    patch: WatchPipPreferencesPatch,
  ): Promise<WatchPipDesktopState>;
  open(sessionId?: string): Promise<WatchPipActionResult>;
  close(sessionId?: string): Promise<WatchPipActionResult>;
  resetPosition(): Promise<WatchPipDesktopState>;
  setExpandedModalSession(sessionId: string | null): Promise<void>;
  onState(callback: (state: WatchPipDesktopState) => void): () => void;
}

/**
 * Strictly minimal preload API exposed only to the isolated `app://watch-pip/`
 * floating window. Exposes snapshot reads plus the 6 scoped actions only.
 */
export interface LingerWatchPipWindowApi {
  readonly platform: "darwin" | "win32" | "linux";
  getSnapshot(): Promise<WatchPipWindowSnapshot>;
  onStateChanged(
    callback: (snapshot: WatchPipWindowSnapshot) => void,
  ): () => void;
  onLanguageChanged(
    callback: (payload: WatchPipLocalePayload) => void,
  ): () => void;
  focusRoom(sessionId: string): void;
  takeover(sessionId: string): void;
  stop(sessionId: string): void;
  select(sessionId: string): void;
  dismiss(sessionId?: string): void;
  openMenu(): void;
}

export const WATCH_PIP_IPC = {
  watchPipGetState: "watch-pip.get-state",
  watchPipUpdatePreferences: "watch-pip.update-preferences",
  watchPipOpen: "watch-pip.open",
  watchPipClose: "watch-pip.close",
  watchPipResetPosition: "watch-pip.reset-position",
  watchPipSetExpandedModalSession: "watch-pip.set-expanded-modal-session",
  watchPipStateEvent: "watch-pip.state.event",
} as const;

export const WATCH_PIP_WINDOW_IPC = {
  getSnapshot: "watch-pip.window.get-snapshot",
  stateChanged: "watch-pip.window.state-changed",
  languageChanged: "watch-pip.window.language-changed",
  focusRoom: "watch-pip.window.focus-room",
  takeover: "watch-pip.window.takeover",
  stop: "watch-pip.window.stop",
  select: "watch-pip.window.select",
  dismiss: "watch-pip.window.dismiss",
  openMenu: "watch-pip.window.open-menu",
} as const;
