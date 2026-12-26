// Floating cross-app Watch PiP stack for Open Kitchen browser sessions (Alma A9 Phase 1).
// Manages an isolated `app://watch-pip/` window with multi-session switching,
// 10-minute manual dismiss cooldown, zero-idle `setWatching` leases, 4-layer
// privacy protection (login/2FA/captcha/vault veil, content protection,
// lock-screen frame purge within 180ms, and isolated session), macOS Dock
// ghost-icon defense, and Flight Mode graceful pause.
// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import {
  BrowserWindow,
  Menu,
  ipcMain,
  nativeTheme,
  screen,
  session,
  type BrowserWindowConstructorOptions,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
  type Session,
} from "electron";
import { z } from "zod";

import { localizePage, resolvePageMessages } from "../../i18n/page.js";
import type {
  NativeCuaPipState,
  OpenKitchenActionResult,
  OpenKitchenBlockerKind,
  OpenKitchenSessionState,
  OpenKitchenSessionView,
  OpenKitchenSnapshot,
  WatchPipDaemonPolicyPatch,
} from "../../shared/open-kitchen-api.js";
import {
  DEFAULT_WATCH_PIP_PREFERENCES,
  WATCH_PIP_MAX_HEIGHT,
  WATCH_PIP_MAX_WIDTH,
  WATCH_PIP_MIN_HEIGHT,
  WATCH_PIP_MIN_WIDTH,
  WATCH_PIP_WINDOW_IPC,
  type WatchPipActionResult,
  type WatchPipBounds,
  type WatchPipDesktopState,
  type WatchPipItem,
  type WatchPipPreferences,
  type WatchPipPreferencesPatch,
  type WatchPipPrivacyReason,
  type WatchPipWindowSnapshot,
} from "../../shared/watch-pip-api.js";
import messagesHtml from "../../shell/messages.html";
import watchPipHtml from "../../shell/watch-pip-lingerx.html";
import { watchPipMessages } from "../../shell/watch-pip-lingerx.messages.js";
import { attachAirgapSessionGuard } from "../airgap-guard.js";
import { markTransientOverlayWindow } from "../dock-visibility-lingerx.js";
import { headlessDisplay } from "../headless.js";
import type { LanguageModule } from "../language.js";
import type { Module, ModuleContext } from "../modules.js";
import type { PocketHandoffModule } from "../pocket-handoff.js";
import { shellGeistFontResponse } from "../shell-font.js";
import { currentShellColors, onShellThemeChange } from "../shell-theme.js";
import { voiceWindowLevel, type VoiceWindowPlatform } from "../voice-window.js";
import type { WindowManagerModule } from "../window-manager.js";
import {
  clampWatchPipBounds,
  defaultWatchPipBounds,
  fitWatchPipHeightToFrame,
  resolveAntiOverlapWatchPipBounds,
  sanitizeWatchPipFrameDataUrl,
  type WatchPipRect,
} from "./window-geometry.js";
import { CuaPipFeedGovernor, isMacOSNativePipCapable } from "./cua-feed.js";
import { WatchPipPolicySyncer } from "./policy-sync.js";

export const WATCH_PIP_URL = "app://watch-pip/";
export const WATCH_PIP_PARTITION = "linger-watch-pip";
export const WATCH_PIP_DISMISS_COOLDOWN_MS = 10 * 60_000;
export const WATCH_PIP_EXIT_ANIMATION_MS = 420;
export const WATCH_PIP_LOCK_HIDE_MS = 150;
export const WATCH_PIP_AIRGAP_AUTO_CLOSE_MS = 3_000;
export const WATCH_PIP_WATCH_KEEPALIVE_MS = 30_000;
export const WATCH_PIP_BOUNDS_DEBOUNCE_MS = 250;
export const WATCH_PIP_STOP_RELEASE_TIMEOUT_MS = 1_200;

const ACTIVE_SESSION_STATES = new Set<OpenKitchenSessionState>([
  "browsing",
  "needs_takeover",
  "user_taking_over",
  "resuming",
]);

const SENSITIVE_BLOCKER_KINDS = new Set<OpenKitchenBlockerKind>([
  "login_form",
  "two_factor",
  "passkey_sso",
  "qr_code",
  "captcha",
]);

const VAULT_STEP_KINDS = new Set<string>([
  "vault_fill",
  "credential_vault_fill",
  "vault_inject",
]);

const SAFE_HEX_COLOR_RE = /^#[0-9a-f]{3,8}$/iu;

const sessionActionPayloadSchema = z
  .object({
    sessionId: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u)
      .refine((v) => !v.includes("..")),
  })
  .strict();

const dismissPayloadSchema = z
  .object({
    sessionId: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u)
      .refine((v) => !v.includes(".."))
      .optional(),
  })
  .strict()
  .optional();

export interface WatchPipOpenKitchenLike {
  getState(options?: {
    readonly includeFrame?: boolean;
    readonly minSeq?: number;
  }): Promise<OpenKitchenSnapshot>;
  addSnapshotListener(
    listener: (snapshot: OpenKitchenSnapshot) => void,
  ): () => void;
  setWatching(
    sessionId: string,
    watching: boolean,
    viewer: "pip",
  ): Promise<OpenKitchenActionResult>;
  startTakeover(sessionId: string): Promise<OpenKitchenActionResult>;
  stopSession(sessionId: string): Promise<OpenKitchenActionResult>;
  syncWatchPipPolicy?(patch: WatchPipDaemonPolicyPatch): Promise<boolean>;
}

export interface WatchPipWindowHandle {
  loadURL(url: string): Promise<void>;
  showInactive(): void;
  hide(): void;
  destroy(): void;
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  getBounds(): WatchPipRect;
  setBounds(bounds: WatchPipRect): void;
  setTitle(title: string): void;
  setBackgroundColor(color: string): void;
  setAlwaysOnTop(flag: boolean, level?: string): void;
  setContentProtection(enable: boolean): void;
  setVisibleOnAllWorkspaces?(
    visible: boolean,
    options?: {
      readonly visibleOnFullScreen?: boolean;
      readonly skipTransformProcessType?: boolean;
    },
  ): void;
  setMenuBarVisibility?(visible: boolean): void;
  once(event: "ready-to-show", listener: () => void): unknown;
  on(
    event: "moved" | "resized" | "closed" | "minimize" | "restore",
    listener: () => void,
  ): unknown;
  readonly webContents: {
    send(channel: string, payload: unknown): void;
    on(
      event: "will-navigate" | "will-redirect" | "will-attach-webview",
      listener: (event: { preventDefault(): void }) => void,
    ): unknown;
    setWindowOpenHandler(handler: () => { readonly action: "deny" }): void;
  };
}

export interface WatchPipMainWindowLike {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isFocused(): boolean;
  isMinimized(): boolean;
  getBounds(): WatchPipRect;
  on?(
    event: "focus" | "blur" | "hide" | "show" | "minimize" | "restore",
    listener: () => void,
  ): unknown;
  off?(
    event: "focus" | "blur" | "hide" | "show" | "minimize" | "restore",
    listener: () => void,
  ): unknown;
  removeListener?(
    event: "focus" | "blur" | "hide" | "show" | "minimize" | "restore",
    listener: () => void,
  ): unknown;
}

export interface WatchPipWindowManagerLike {
  show(): void;
  navigate(targetPath: string): void;
  window(): WatchPipMainWindowLike | undefined;
}

export interface WatchPipSessionLike {
  readonly protocol: {
    handle(
      scheme: string,
      handler: (request: Request) => Response | Promise<Response>,
    ): void;
    unhandle(scheme: string): void;
  };
  setPermissionRequestHandler?(
    handler:
      | ((
          webContents: unknown,
          permission: string,
          callback: (permissionGranted: boolean) => void,
        ) => void)
      | null,
  ): void;
  setPermissionCheckHandler?(
    handler: ((webContents: unknown, permission: string) => boolean) | null,
  ): void;
}

export interface WatchPipModuleOptions {
  readonly preload: string;
  readonly openKitchen?: WatchPipOpenKitchenLike;
  readonly windows?: WatchPipWindowManagerLike;
  readonly platform?: VoiceWindowPlatform;
  readonly systemVersion?: () => string | undefined;
  readonly headless?: () => boolean;
  readonly now?: () => number;
  readonly isDarkTheme?: () => boolean;
  readonly getWorkArea?: (near?: WatchPipRect) => WatchPipRect;
  readonly getSession?: () => WatchPipSessionLike;
  readonly createWindow?: (
    options: BrowserWindowConstructorOptions,
  ) => WatchPipWindowHandle;
  readonly showContextMenu?: (
    template: readonly MenuItemConstructorOptions[],
    window: WatchPipWindowHandle,
  ) => void;
  readonly registerWindowIpc?: boolean;
  readonly stopReleaseTimeoutMs?: number;
}

interface StackEntry {
  item: WatchPipItem;
  completingTimer?: ReturnType<typeof setTimeout>;
}

function dismissKey(sessionId: string, roomId?: string): string {
  return `${sessionId}\u0000${roomId ?? ""}`;
}

export function resolveWatchPipPrivacyState(
  session: OpenKitchenSessionView,
  locked: boolean,
): {
  readonly privacyVeil: boolean;
  readonly privacyReason?: WatchPipPrivacyReason;
} {
  if (locked) {
    return { privacyVeil: true, privacyReason: "locked" };
  }
  if (
    session.vaultFillActive === true ||
    (session.stepKind !== undefined && VAULT_STEP_KINDS.has(session.stepKind))
  ) {
    return { privacyVeil: true, privacyReason: "vault_fill" };
  }
  if (session.blocker && SENSITIVE_BLOCKER_KINDS.has(session.blocker.kind)) {
    return { privacyVeil: true, privacyReason: session.blocker.kind };
  }
  if (session.state === "needs_takeover") {
    return { privacyVeil: true, privacyReason: "login_form" };
  }
  return { privacyVeil: false };
}

function isActiveOpenKitchenSession(session: OpenKitchenSessionView): boolean {
  return ACTIVE_SESSION_STATES.has(session.state);
}

function sanitizeEnvColor(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return SAFE_HEX_COLOR_RE.test(trimmed) ? trimmed : undefined;
}

export class WatchPipModule implements Module {
  readonly name = "WatchPip";
  readonly dependsOn = ["Config", "Language", "PocketHandoff"];
  readonly startAfter = ["WindowManager"];

  readonly #options: WatchPipModuleOptions;
  readonly #platform: VoiceWindowPlatform;
  readonly #now: () => number;
  readonly #cuaFeed = new CuaPipFeedGovernor();
  readonly #policySyncer: WatchPipPolicySyncer;

  #ctx: ModuleContext | undefined;
  #window: WatchPipWindowHandle | undefined;
  #stopping = false;
  #moduleSuspended = false;
  #ready = false;
  #windowVisible = false;
  #windowMinimized = false;
  #programmaticBounds = false;
  #fittedInitialAspect = false;
  #manualOpen = false;
  #locked = false;
  #airgapPaused = false;
  #expandedModalSessionId: string | null = null;
  #nativeCuaPip: NativeCuaPipState | undefined;
  #shiftedForNativePip = false;
  #preAvoidBounds: WatchPipBounds | undefined;

  readonly #stack = new Map<string, StackEntry>();
  readonly #lastSafeFrames = new Map<string, string>();
  readonly #minAcceptedFrameSeq = new Map<string, number>();
  readonly #dismissedUntil = new Map<string, number>();
  readonly #knownSessions = new Map<string, OpenKitchenSessionView>();
  #lastDaemonInstanceId: string | undefined;
  #lastDaemonAvailable: boolean | undefined;
  #selectedSessionId: string | undefined;
  #watchedSessionId: string | undefined;
  #watchKeepaliveTimer: ReturnType<typeof setInterval> | undefined;
  #cuaWatchdogTimer: ReturnType<typeof setTimeout> | undefined;
  #lockHideTimer: ReturnType<typeof setTimeout> | undefined;
  #airgapCloseTimer: ReturnType<typeof setTimeout> | undefined;
  #boundsSaveTimer: ReturnType<typeof setTimeout> | undefined;
  #pendingBoundsToSave: WatchPipBounds | undefined;
  #lastPushedSignature: string | undefined;
  #lastDesktopStateSignature: string | undefined;
  #observedMainWindow: WatchPipMainWindowLike | undefined;
  #detachMainWindow: (() => void) | undefined;

  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: WatchPipModuleOptions) {
    this.#options = options;
    this.#platform = options.platform ?? process.platform;
    this.#now = options.now ?? (() => Date.now());
    this.#policySyncer = new WatchPipPolicySyncer((patch) => {
      return (
        this.#options.openKitchen?.syncWatchPipPolicy?.(patch) ??
        Promise.resolve(false)
      );
    });
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#stopping = false;
    this.#moduleSuspended = ctx.config.get().appMode === "gateway";
    this.#locked = this.#isScreenLockedFromHandoff();

    const pages = this.#session();
    pages.protocol.handle("app", (request) => this.#serve(request));
    pages.setPermissionRequestHandler?.((_wc, _perm, callback) =>
      callback(false),
    );
    pages.setPermissionCheckHandler?.(() => false);

    if (this.#options.registerWindowIpc !== false) {
      this.#registerWindowIpc();
    }

    const onDisplayChanged = (): void => {
      if (this.#stopping || !this.#window || this.#window.isDestroyed()) return;
      const current = this.#window.getBounds();
      const clamped = clampWatchPipBounds(current, this.#workArea(current));
      this.#setBoundsProgrammatically(clamped);
    };
    screen?.on?.("display-metrics-changed", onDisplayChanged);
    screen?.on?.("display-added", onDisplayChanged);
    screen?.on?.("display-removed", onDisplayChanged);

    this.#unsubscribe.push(
      () => pages.protocol.unhandle("app"),
      () => {
        screen?.off?.("display-metrics-changed", onDisplayChanged);
        screen?.off?.("display-added", onDisplayChanged);
        screen?.off?.("display-removed", onDisplayChanged);
      },
      onShellThemeChange((colors) => {
        if (this.#window && !this.#window.isDestroyed()) {
          this.#window.setBackgroundColor(colors.content);
        }
        this.#pushWindowSnapshot(true);
      }),
      ctx.bus.on("language.changed", () => {
        if (this.#window && !this.#window.isDestroyed()) {
          const currentLanguage = ctx.get<LanguageModule>("Language").current();
          this.#window.setTitle(this.#t(watchPipMessages.pageTitle));
          this.#window.webContents.send(
            WATCH_PIP_WINDOW_IPC.languageChanged,
            resolvePageMessages(watchPipMessages, currentLanguage),
          );
        }
        this.#pushWindowSnapshot(true);
      }),
      ctx.bus.on("pocket-handoff.lock-changed", ({ locked }) => {
        this.#onLockChanged(locked);
      }),
      ctx.bus.on("gateway-mode.changed", () => {
        const suspended = ctx.config.get().appMode === "gateway";
        if (suspended === this.#moduleSuspended) return;
        this.#moduleSuspended = suspended;
        if (suspended) {
          this.#teardownLiveState("gateway_mode");
        } else {
          this.#reconcile();
        }
      }),
    );

    this.#observeMainWindow();

    if (this.#options.openKitchen) {
      const offSnapshot = this.#options.openKitchen.addSnapshotListener(
        (snapshot) => {
          this.handleOpenKitchenSnapshot(snapshot);
        },
      );
      this.#unsubscribe.push(offSnapshot);
    }

    this.#syncDaemonPolicy(true);
    this.#emitDesktopState(true);
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.#flushPendingBoundsSave();
    this.#clearAllTimers();
    this.#detachMainWindow?.();
    this.#detachMainWindow = undefined;
    this.#observedMainWindow = undefined;
    const releasePromise = this.#releaseWatchingLeaseAsync({
      timeoutMs:
        this.#options.stopReleaseTimeoutMs ?? WATCH_PIP_STOP_RELEASE_TIMEOUT_MS,
    });
    this.#cuaFeed.clear();
    this.#lastSafeFrames.clear();
    this.#minAcceptedFrameSeq.clear();
    this.#stack.clear();
    this.#knownSessions.clear();
    this.#lastDaemonInstanceId = undefined;
    this.#lastDaemonAvailable = undefined;
    this.#shiftedForNativePip = false;
    this.#preAvoidBounds = undefined;
    this.#destroyWindow();
    this.#syncDaemonPolicy(true);
    this.#policySyncer.reset();
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#ctx = undefined;
    await releasePromise;
  }

  preferences(): WatchPipPreferences {
    const saved = this.#ctx?.config.get().watchPip;
    return {
      autoShow: saved?.autoShow ?? DEFAULT_WATCH_PIP_PREFERENCES.autoShow,
      alwaysOnTop:
        saved?.alwaysOnTop ?? DEFAULT_WATCH_PIP_PREFERENCES.alwaysOnTop,
      hideInFullscreen:
        saved?.hideInFullscreen ??
        DEFAULT_WATCH_PIP_PREFERENCES.hideInFullscreen,
      contentProtection:
        saved?.contentProtection ??
        DEFAULT_WATCH_PIP_PREFERENCES.contentProtection,
    };
  }

  hasCustomBounds(): boolean {
    return Boolean(this.#ctx?.config.get().watchPip?.bounds);
  }

  isWindowAlive(): boolean {
    return Boolean(this.#window && !this.#window.isDestroyed());
  }

  watchedSessionId(): string | undefined {
    return this.#watchedSessionId;
  }

  desktopState(): WatchPipDesktopState {
    const activeItems = this.#activeStackItems();
    const cuaFeedCount = activeItems.filter(
      (item) => item.sourceKind === "cua",
    ).length;
    return {
      supported: !this.#isHeadless() && !this.#moduleSuspended,
      visible: this.#windowVisible && this.isWindowAlive(),
      activeCount: activeItems.length,
      ...(this.#selectedSessionId
        ? { selectedSessionId: this.#selectedSessionId }
        : {}),
      preferences: this.preferences(),
      hasCustomBounds: this.hasCustomBounds(),
      nativeCuaPipActive: Boolean(this.#nativeCuaPip?.visible),
      avoidanceActive: this.#shiftedForNativePip,
      cuaFeedCount,
    };
  }

  windowSnapshot(): WatchPipWindowSnapshot {
    const theme = (
      this.#options.isDarkTheme
        ? this.#options.isDarkTheme()
        : Boolean(nativeTheme?.shouldUseDarkColors)
    )
      ? "dark"
      : "light";
    const items: WatchPipItem[] = [];
    for (const entry of this.#stack.values()) {
      items.push(
        this.#locked
          ? {
              ...entry.item,
              frameDataUrl: undefined,
              privacyVeil: true,
              privacyReason: "locked",
            }
          : entry.item,
      );
    }
    const selectedSessionId =
      this.#selectedSessionId && this.#stack.has(this.#selectedSessionId)
        ? this.#selectedSessionId
        : items[0]?.sessionId;
    return {
      theme,
      items,
      ...(selectedSessionId ? { selectedSessionId } : {}),
      airgapPaused: this.#airgapPaused,
      locked: this.#locked,
      preferences: this.preferences(),
    };
  }

  updatePreferences(patch: WatchPipPreferencesPatch): WatchPipDesktopState {
    if (!this.#ctx || this.#stopping) return this.desktopState();
    const current = this.preferences();
    const nextPrefs: WatchPipPreferences = {
      autoShow: patch.autoShow ?? current.autoShow,
      alwaysOnTop: patch.alwaysOnTop ?? current.alwaysOnTop,
      hideInFullscreen: patch.hideInFullscreen ?? current.hideInFullscreen,
      contentProtection: patch.contentProtection ?? current.contentProtection,
    };
    const prevBounds = this.#ctx.config.get().watchPip?.bounds;
    this.#ctx.config.update({
      watchPip: {
        ...nextPrefs,
        ...(prevBounds ? { bounds: prevBounds } : {}),
      },
    });
    this.#applyWindowPolicy();
    this.#reconcile();
    this.#syncDaemonPolicy(true);
    this.#pushWindowSnapshot(true);
    this.#emitDesktopState(true);
    return this.desktopState();
  }

  resetPosition(): WatchPipDesktopState {
    if (!this.#ctx || this.#stopping) return this.desktopState();
    const prefs = this.preferences();
    this.#ctx.config.update({
      watchPip: {
        ...prefs,
      },
    });
    this.#fittedInitialAspect = false;
    this.#shiftedForNativePip = false;
    this.#preAvoidBounds = undefined;
    if (this.#window && !this.#window.isDestroyed()) {
      const workArea = this.#workArea();
      const avoidRects = this.#activeNativePipAvoidRects();
      const target = defaultWatchPipBounds(workArea, {
        mainWindowBounds: this.#mainWindowBounds(),
        avoidRects,
      });
      if (avoidRects.length > 0) {
        this.#preAvoidBounds = defaultWatchPipBounds(workArea, {
          mainWindowBounds: this.#mainWindowBounds(),
        });
        this.#shiftedForNativePip =
          target.x !== this.#preAvoidBounds.x ||
          target.y !== this.#preAvoidBounds.y;
      }
      this.#setBoundsProgrammatically(target);
    }
    this.#syncDaemonPolicy();
    this.#emitDesktopState(true);
    return this.desktopState();
  }

  setExpandedModalSession(sessionId: string | null): void {
    const next = sessionId?.trim() || null;
    if (this.#expandedModalSessionId === next) return;
    this.#expandedModalSessionId = next;
    this.#reconcile();
  }

  /**
   * Explicitly opens Watch PiP from a user button ("Watch in PiP" / "Minimize
   * to PiP"), clearing any 10-minute dismiss cooldown for the target session.
   */
  openManual(sessionId?: string): WatchPipActionResult {
    if (!this.#ctx || this.#stopping || this.#moduleSuspended) {
      return {
        ok: false,
        state: this.desktopState(),
        error: "Watch PiP is unavailable",
      };
    }
    this.#observeMainWindow();
    const target = this.#resolveOpenTarget(sessionId);
    if (!target) {
      return {
        ok: false,
        state: this.desktopState(),
        error: "No active browser session",
      };
    }

    this.#clearDismissCooldown(target.sessionId, target.roomId);
    this.#clearAirgapCloseTimer();
    this.#airgapPaused = false;
    this.#manualOpen = true;
    this.#upsertStackEntry(target, true);
    this.#selectedSessionId = target.sessionId;
    this.#reconcile();
    return { ok: true, state: this.desktopState() };
  }

  dismissSession(
    sessionId?: string,
    options?: { readonly manual?: boolean },
  ): WatchPipActionResult {
    const manual = options?.manual ?? true;
    const now = this.#now();

    if (this.#airgapPaused && !sessionId) {
      this.#clearAirgapCloseTimer();
      this.#airgapPaused = false;
      this.#manualOpen = false;
      this.#releaseWatchingLease();
      this.#destroyWindow();
      this.#syncDaemonPolicy();
      this.#emitDesktopState(true);
      return { ok: true, state: this.desktopState() };
    }

    const targets = sessionId ? [sessionId] : [...this.#stack.keys()];

    for (const id of targets) {
      const existing = this.#stack.get(id);
      const roomId =
        existing?.item.roomId ?? this.#knownSessions.get(id)?.roomId;
      if (manual) {
        this.#recordDismissCooldown(id, roomId, now);
      }
      if (existing?.completingTimer) {
        clearTimeout(existing.completingTimer);
      }
      this.#stack.delete(id);
      this.#lastSafeFrames.delete(id);
      this.#minAcceptedFrameSeq.delete(id);
      this.#cuaFeed.removeSession(id);
    }

    if (this.#stack.size === 0) {
      this.#selectedSessionId = undefined;
      this.#manualOpen = false;
      this.#airgapPaused = false;
      this.#clearAirgapCloseTimer();
      this.#releaseWatchingLease();
      this.#destroyWindow();
      this.#syncDaemonPolicy();
      this.#emitDesktopState(true);
      return { ok: true, state: this.desktopState() };
    }

    if (!this.#selectedSessionId || !this.#stack.has(this.#selectedSessionId)) {
      this.#selectedSessionId = this.#stack.keys().next().value;
    }
    this.#reconcile();
    return { ok: true, state: this.desktopState() };
  }

  selectSession(sessionId: string): void {
    if (!this.#stack.has(sessionId)) return;
    if (this.#selectedSessionId === sessionId) return;
    this.#selectedSessionId = sessionId;
    this.#syncWatchLease();
    this.#pushWindowSnapshot(true);
    this.#emitDesktopState();
  }

  focusSessionRoom(sessionId: string): void {
    if (!this.#ctx || this.#stopping) return;
    const item =
      this.#stack.get(sessionId)?.item ?? this.#knownSessions.get(sessionId);
    const windows = this.#windowManager();
    if (!windows) return;
    const tenantId = this.#ctx.config.get().tenantId;
    const roomId = item?.roomId;
    if (tenantId && roomId) {
      windows.navigate(
        `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}`,
      );
    }
    windows.show();
  }

  async takeoverSession(sessionId: string): Promise<void> {
    if (!this.#ctx || this.#stopping) return;
    try {
      await this.#options.openKitchen?.startTakeover(sessionId);
    } catch (error) {
      this.#ctx.log.warn("watch_pip.takeover_failed", {
        session_id: sessionId,
        error: String(error),
      });
    }
    this.focusSessionRoom(sessionId);
  }

  async stopSession(sessionId: string): Promise<void> {
    if (!this.#ctx || this.#stopping) return;
    try {
      await this.#options.openKitchen?.stopSession(sessionId);
    } catch (error) {
      this.#ctx.log.warn("watch_pip.stop_failed", {
        session_id: sessionId,
        error: String(error),
      });
    }
  }

  handleOpenKitchenSnapshot(snapshot: OpenKitchenSnapshot): void {
    if (!this.#ctx || this.#stopping || this.#moduleSuspended) return;
    this.#observeMainWindow();
    this.#pruneExpiredCooldowns();

    const daemonRecovered =
      snapshot.available && this.#lastDaemonAvailable === false;
    const daemonRestarted =
      snapshot.available &&
      Boolean(snapshot.daemonInstanceId) &&
      this.#lastDaemonInstanceId !== undefined &&
      snapshot.daemonInstanceId !== this.#lastDaemonInstanceId;
    if (daemonRecovered || daemonRestarted) {
      this.#policySyncer.reset();
    }
    this.#lastDaemonAvailable = snapshot.available;
    if (snapshot.daemonInstanceId) {
      this.#lastDaemonInstanceId = snapshot.daemonInstanceId;
    }

    this.#nativeCuaPip = snapshot.nativeCuaPip;

    const hasActiveIncoming = snapshot.sessions.some(
      isActiveOpenKitchenSession,
    );
    if (hasActiveIncoming && this.#airgapPaused) {
      this.#clearAirgapCloseTimer();
      this.#airgapPaused = false;
    }

    // A browser operation can switch environments without changing its session ID or frame sequence.
    for (const session of snapshot.sessions) {
      const prior = this.#knownSessions.get(session.sessionId);
      if (
        prior &&
        (prior.browserEnvId !== session.browserEnvId ||
          prior.isolated !== session.isolated)
      ) {
        this.#lastSafeFrames.delete(session.sessionId);
      }
    }
    this.#knownSessions.clear();
    const activeIncoming = new Map<string, OpenKitchenSessionView>();
    let hasAirgapBlocked = false;

    for (const sessionView of snapshot.sessions) {
      const privacy = resolveWatchPipPrivacyState(sessionView, this.#locked);
      const suppressed =
        this.#locked ||
        this.#airgapPaused ||
        privacy.privacyVeil ||
        sessionView.state === "airgap_blocked";
      if (suppressed) {
        this.#recordFramePurgeBarrier(
          sessionView.sessionId,
          sessionView.frameSeq,
        );
      }
      const minSeq = this.#minAcceptedFrameSeq.get(sessionView.sessionId);
      const blockedByBarrier =
        minSeq !== undefined && sessionView.frameSeq <= minSeq;
      const storedView =
        suppressed || blockedByBarrier
          ? this.#stripSessionFrame(sessionView)
          : sessionView;
      this.#knownSessions.set(storedView.sessionId, storedView);
      if (isActiveOpenKitchenSession(storedView)) {
        activeIncoming.set(storedView.sessionId, storedView);
      } else if (storedView.state === "airgap_blocked") {
        hasAirgapBlocked = true;
      }
    }

    const hadTrackedActive = this.#activeStackItems().length > 0;
    const hadVisibleWindow = this.isWindowAlive() && this.#windowVisible;

    // Flight Mode transition: external browsing was paused while Watch PiP was
    // active (or a session just became airgap_blocked with no active loopback
    // sessions left). Wipe frames, release watch lease, show amber pause card,
    // and auto-close after 3 seconds.
    if (
      activeIncoming.size === 0 &&
      hasAirgapBlocked &&
      (snapshot.airgapEnabled || hadTrackedActive || hadVisibleWindow)
    ) {
      this.#enterAirgapPausedState();
      return;
    }

    // Reconcile existing stack entries that are no longer active.
    for (const [id, entry] of this.#stack.entries()) {
      if (activeIncoming.has(id)) continue;
      this.#lastSafeFrames.delete(id);
      if (!entry.item.completing) {
        this.#markEntryCompleting(id, entry);
      }
    }

    // Upsert active sessions (respecting dismiss cooldown for auto-added items).
    let newestAutoAdded: string | undefined;
    for (const sessionView of activeIncoming.values()) {
      const alreadyInStack = this.#stack.has(sessionView.sessionId);
      const suppressedByCooldown = this.#isDismissed(
        sessionView.sessionId,
        sessionView.roomId,
      );
      if (!alreadyInStack && suppressedByCooldown) {
        continue;
      }
      this.#upsertStackEntry(sessionView, false);
      if (!alreadyInStack) {
        newestAutoAdded = sessionView.sessionId;
      }
    }

    if (!this.#selectedSessionId || !this.#stack.has(this.#selectedSessionId)) {
      if (
        snapshot.activeSessionId &&
        this.#stack.has(snapshot.activeSessionId)
      ) {
        this.#selectedSessionId = snapshot.activeSessionId;
      } else if (newestAutoAdded) {
        this.#selectedSessionId = newestAutoAdded;
      } else {
        this.#selectedSessionId = this.#stack.keys().next().value;
      }
    }

    this.#reconcile();
  }

  openContextMenu(): void {
    if (
      !this.#ctx ||
      this.#stopping ||
      !this.#window ||
      this.#window.isDestroyed()
    ) {
      return;
    }
    const prefs = this.preferences();
    const template: MenuItemConstructorOptions[] = [
      {
        label: this.#t(watchPipMessages.menuAutoShow),
        type: "checkbox",
        checked: prefs.autoShow,
        click: () => {
          this.updatePreferences({ autoShow: !prefs.autoShow });
        },
      },
      {
        label: this.#t(watchPipMessages.menuAlwaysOnTop),
        type: "checkbox",
        checked: prefs.alwaysOnTop,
        click: () => {
          this.updatePreferences({ alwaysOnTop: !prefs.alwaysOnTop });
        },
      },
      {
        label: this.#t(watchPipMessages.menuHideInFullscreen),
        type: "checkbox",
        checked: prefs.hideInFullscreen,
        click: () => {
          this.updatePreferences({ hideInFullscreen: !prefs.hideInFullscreen });
        },
      },
      {
        label: this.#t(watchPipMessages.menuContentProtection),
        type: "checkbox",
        checked: prefs.contentProtection,
        click: () => {
          this.updatePreferences({
            contentProtection: !prefs.contentProtection,
          });
        },
      },
      { type: "separator" },
      {
        label: this.#t(watchPipMessages.menuResetPosition),
        click: () => {
          this.resetPosition();
        },
      },
    ];

    if (this.#options.showContextMenu) {
      this.#options.showContextMenu(template, this.#window);
      return;
    }
    const menu = Menu.buildFromTemplate(template);
    menu.popup({ window: this.#window as unknown as BrowserWindow });
  }

  #registerWindowIpc(): void {
    const fromPip = (event: IpcMainEvent | IpcMainInvokeEvent): boolean =>
      Boolean(
        this.#window &&
        !this.#window.isDestroyed() &&
        event.sender ===
          (this.#window as unknown as BrowserWindow).webContents &&
        event.senderFrame?.url.startsWith(WATCH_PIP_URL),
      );

    ipcMain.handle(WATCH_PIP_WINDOW_IPC.getSnapshot, (event) => {
      if (!fromPip(event)) throw new Error("Not allowed");
      return this.windowSnapshot();
    });

    const onFocusRoom = (event: IpcMainEvent, raw: unknown): void => {
      if (!fromPip(event)) return;
      const parsed = sessionActionPayloadSchema.safeParse(raw);
      if (!parsed.success) return;
      this.focusSessionRoom(parsed.data.sessionId);
    };
    const onTakeover = (event: IpcMainEvent, raw: unknown): void => {
      if (!fromPip(event)) return;
      const parsed = sessionActionPayloadSchema.safeParse(raw);
      if (!parsed.success) return;
      void this.takeoverSession(parsed.data.sessionId);
    };
    const onStop = (event: IpcMainEvent, raw: unknown): void => {
      if (!fromPip(event)) return;
      const parsed = sessionActionPayloadSchema.safeParse(raw);
      if (!parsed.success) return;
      void this.stopSession(parsed.data.sessionId);
    };
    const onSelect = (event: IpcMainEvent, raw: unknown): void => {
      if (!fromPip(event)) return;
      const parsed = sessionActionPayloadSchema.safeParse(raw);
      if (!parsed.success) return;
      this.selectSession(parsed.data.sessionId);
    };
    const onDismiss = (event: IpcMainEvent, raw: unknown): void => {
      if (!fromPip(event)) return;
      const parsed = dismissPayloadSchema.safeParse(raw);
      if (!parsed.success) return;
      this.dismissSession(parsed.data?.sessionId, { manual: true });
    };
    const onOpenMenu = (event: IpcMainEvent): void => {
      if (!fromPip(event)) return;
      this.openContextMenu();
    };

    ipcMain.on(WATCH_PIP_WINDOW_IPC.focusRoom, onFocusRoom);
    ipcMain.on(WATCH_PIP_WINDOW_IPC.takeover, onTakeover);
    ipcMain.on(WATCH_PIP_WINDOW_IPC.stop, onStop);
    ipcMain.on(WATCH_PIP_WINDOW_IPC.select, onSelect);
    ipcMain.on(WATCH_PIP_WINDOW_IPC.dismiss, onDismiss);
    ipcMain.on(WATCH_PIP_WINDOW_IPC.openMenu, onOpenMenu);

    this.#unsubscribe.push(
      () => ipcMain.removeHandler(WATCH_PIP_WINDOW_IPC.getSnapshot),
      () => ipcMain.removeListener(WATCH_PIP_WINDOW_IPC.focusRoom, onFocusRoom),
      () => ipcMain.removeListener(WATCH_PIP_WINDOW_IPC.takeover, onTakeover),
      () => ipcMain.removeListener(WATCH_PIP_WINDOW_IPC.stop, onStop),
      () => ipcMain.removeListener(WATCH_PIP_WINDOW_IPC.select, onSelect),
      () => ipcMain.removeListener(WATCH_PIP_WINDOW_IPC.dismiss, onDismiss),
      () => ipcMain.removeListener(WATCH_PIP_WINDOW_IPC.openMenu, onOpenMenu),
    );
  }

  #upsertStackEntry(
    sessionView: OpenKitchenSessionView,
    promoteSelected: boolean,
  ): void {
    const existing = this.#stack.get(sessionView.sessionId);
    if (existing?.completingTimer) {
      clearTimeout(existing.completingTimer);
      existing.completingTimer = undefined;
    }

    const privacy = resolveWatchPipPrivacyState(sessionView, this.#locked);
    const privacySuppressed =
      privacy.privacyVeil || this.#locked || this.#airgapPaused;
    if (privacySuppressed) {
      this.#recordFramePurgeBarrier(
        sessionView.sessionId,
        sessionView.frameSeq,
      );
    }
    const minAcceptedSeq = this.#minAcceptedFrameSeq.get(sessionView.sessionId);
    const blockedByPurgeBarrier =
      minAcceptedSeq !== undefined && sessionView.frameSeq <= minAcceptedSeq;
    const isCuaFeed = sessionView.sourceKind === "cua";
    const incomingFrame =
      privacySuppressed || blockedByPurgeBarrier
        ? undefined
        : sanitizeWatchPipFrameDataUrl(sessionView.frameDataUrl);
    let safeFrame: string | undefined;
    let feedStatus = sessionView.feedStatus;
    let feedDegraded = sessionView.feedDegraded;
    let inputYieldActive = false;

    if (isCuaFeed) {
      // An advancing sequence without an image invalidates the old target.
      if (
        !incomingFrame &&
        existing &&
        sessionView.frameSeq > existing.item.frameSeq
      ) {
        this.#recordFramePurgeBarrier(
          sessionView.sessionId,
          sessionView.frameSeq,
        );
      }
      const evaluated = this.#cuaFeed.evaluate(
        {
          sessionId: sessionView.sessionId,
          incomingFrameSeq: sessionView.frameSeq,
          ...(incomingFrame ? { incomingFrameDataUrl: incomingFrame } : {}),
          ...(sessionView.feedStatus
            ? { daemonFeedStatus: sessionView.feedStatus }
            : {}),
          ...(sessionView.feedDegraded !== undefined
            ? { daemonFeedDegraded: sessionView.feedDegraded }
            : {}),
          ...(sessionView.inputYieldUntil
            ? { daemonInputYieldUntil: sessionView.inputYieldUntil }
            : {}),
          watching: this.#watchedSessionId === sessionView.sessionId,
          privacySuppressed,
        },
        this.#now(),
      );
      safeFrame = evaluated.frameDataUrl;
      feedStatus = evaluated.feedStatus;
      feedDegraded = evaluated.feedDegraded;
      inputYieldActive = evaluated.inputYieldActive;
      if (!safeFrame) {
        this.#lastSafeFrames.delete(sessionView.sessionId);
      } else {
        this.#lastSafeFrames.set(sessionView.sessionId, safeFrame);
      }
    } else if (privacySuppressed) {
      // Immediately erase cached sensitive image data so it never lingers in RAM
      // or paints behind the frosted privacy veil.
      this.#lastSafeFrames.delete(sessionView.sessionId);
      safeFrame = undefined;
    } else if (incomingFrame) {
      this.#lastSafeFrames.set(sessionView.sessionId, incomingFrame);
      safeFrame = incomingFrame;
    } else {
      safeFrame = this.#lastSafeFrames.get(sessionView.sessionId);
    }

    const envColor = sanitizeEnvColor(sessionView.envColor);
    const item: WatchPipItem = {
      sessionId: sessionView.sessionId,
      ...(sessionView.roomId ? { roomId: sessionView.roomId } : {}),
      ...(sessionView.agentId ? { agentId: sessionView.agentId } : {}),
      ...(sessionView.sourceKind ? { sourceKind: sessionView.sourceKind } : {}),
      ...(sessionView.appName ? { appName: sessionView.appName } : {}),
      ...(sessionView.bundleId ? { bundleId: sessionView.bundleId } : {}),
      state: sessionView.state,
      ...(sessionView.domain ? { domain: sessionView.domain } : {}),
      ...(sessionView.displayUrl ? { displayUrl: sessionView.displayUrl } : {}),
      ...(sessionView.pageTitle ? { pageTitle: sessionView.pageTitle } : {}),
      ...(sessionView.stepKind ? { stepKind: sessionView.stepKind } : {}),
      ...(sessionView.stepSummary
        ? { stepSummary: sessionView.stepSummary }
        : {}),
      ...(sessionView.cursor && !privacy.privacyVeil
        ? { cursor: sessionView.cursor }
        : {}),
      ...(sessionView.blocker ? { blocker: sessionView.blocker } : {}),
      frameSeq: sessionView.frameSeq,
      ...(safeFrame ? { frameDataUrl: safeFrame } : {}),
      ...(sessionView.frameWidth !== undefined
        ? { frameWidth: sessionView.frameWidth }
        : {}),
      ...(sessionView.frameHeight !== undefined
        ? { frameHeight: sessionView.frameHeight }
        : {}),
      canTakeOver: sessionView.canTakeOver,
      interactive: sessionView.interactive,
      privacyVeil: privacy.privacyVeil,
      ...(privacy.privacyReason
        ? { privacyReason: privacy.privacyReason }
        : {}),
      ...(feedStatus ? { feedStatus } : {}),
      ...(feedDegraded !== undefined ? { feedDegraded } : {}),
      ...(inputYieldActive ? { inputYieldActive: true } : {}),
      completing: false,
      ...(envColor ? { envColor } : {}),
      ...(sessionView.envLabel ? { envLabel: sessionView.envLabel } : {}),
      updatedAt: sessionView.updatedAt,
    };

    this.#stack.set(sessionView.sessionId, { item });
    if (promoteSelected) {
      this.#selectedSessionId = sessionView.sessionId;
    }

    if (
      !this.#fittedInitialAspect &&
      !this.hasCustomBounds() &&
      safeFrame &&
      sessionView.frameWidth &&
      sessionView.frameHeight &&
      this.#window &&
      !this.#window.isDestroyed()
    ) {
      this.#fittedInitialAspect = true;
      const current = this.#window.getBounds();
      const fitted = fitWatchPipHeightToFrame(
        clampWatchPipBounds(current, this.#workArea(current)),
        sessionView.frameWidth,
        sessionView.frameHeight,
        this.#workArea(current),
      );
      this.#setBoundsProgrammatically(fitted);
    }
  }

  #markEntryCompleting(sessionId: string, entry: StackEntry): void {
    entry.item = {
      ...entry.item,
      completing: true,
    };
    if (entry.completingTimer) {
      clearTimeout(entry.completingTimer);
    }
    entry.completingTimer = setTimeout(() => {
      entry.completingTimer = undefined;
      const current = this.#stack.get(sessionId);
      if (!current || !current.item.completing) return;
      this.#stack.delete(sessionId);
      this.#lastSafeFrames.delete(sessionId);
      this.#cuaFeed.removeSession(sessionId);
      if (!this.#knownSessions.has(sessionId)) {
        this.#minAcceptedFrameSeq.delete(sessionId);
      }
      if (this.#selectedSessionId === sessionId) {
        this.#selectedSessionId = this.#stack.keys().next().value;
      }
      if (this.#stack.size === 0) {
        this.#manualOpen = false;
      }
      this.#reconcile();
    }, WATCH_PIP_EXIT_ANIMATION_MS);
    entry.completingTimer.unref?.();
  }

  #stripSessionFrame(
    sessionView: OpenKitchenSessionView,
  ): OpenKitchenSessionView {
    if (sessionView.frameDataUrl === undefined) return sessionView;
    const { frameDataUrl: _omitted, ...stripped } = sessionView;
    return stripped;
  }

  #recordFramePurgeBarrier(sessionId: string, observedSeq?: number): void {
    const prev = this.#minAcceptedFrameSeq.get(sessionId) ?? 0;
    const stackSeq = this.#stack.get(sessionId)?.item.frameSeq ?? 0;
    const knownSeq = this.#knownSessions.get(sessionId)?.frameSeq ?? 0;
    const nextFloor = Math.max(prev, stackSeq, knownSeq, observedSeq ?? 0);
    this.#minAcceptedFrameSeq.set(sessionId, nextFloor);
    this.#lastSafeFrames.delete(sessionId);
    const known = this.#knownSessions.get(sessionId);
    if (known?.frameDataUrl !== undefined) {
      this.#knownSessions.set(sessionId, this.#stripSessionFrame(known));
    }
    this.#cuaFeed.purgeFrames(sessionId, nextFloor);
  }

  #purgeAllSessionFrames(): void {
    const ids = new Set<string>([
      ...this.#stack.keys(),
      ...this.#knownSessions.keys(),
      ...this.#lastSafeFrames.keys(),
      ...this.#minAcceptedFrameSeq.keys(),
    ]);
    for (const id of ids) {
      this.#recordFramePurgeBarrier(id);
    }
    this.#lastSafeFrames.clear();
    this.#cuaFeed.purgeFrames();
  }

  #enterAirgapPausedState(): void {
    this.#purgeAllSessionFrames();
    for (const entry of this.#stack.values()) {
      if (entry.completingTimer) {
        clearTimeout(entry.completingTimer);
      }
    }
    this.#stack.clear();
    this.#selectedSessionId = undefined;
    this.#manualOpen = false;
    this.#airgapPaused = true;
    this.#releaseWatchingLease();
    this.#syncDaemonPolicy(true);

    if (!this.#locked && !this.#isHeadless()) {
      this.#ensureWindow();
      if (this.#window && !this.#window.isDestroyed() && this.#ready) {
        if (!this.#windowMinimized) {
          this.#window.showInactive();
          this.#windowVisible = true;
        }
      }
      this.#pushWindowSnapshot(true);
    }

    this.#clearAirgapCloseTimer();
    this.#airgapCloseTimer = setTimeout(() => {
      this.#airgapCloseTimer = undefined;
      if (this.#stopping || !this.#airgapPaused) return;
      this.#airgapPaused = false;
      this.#destroyWindow();
      this.#syncDaemonPolicy();
      this.#emitDesktopState(true);
    }, WATCH_PIP_AIRGAP_AUTO_CLOSE_MS);
    this.#airgapCloseTimer.unref?.();
    this.#emitDesktopState(true);
  }

  #onLockChanged(locked: boolean): void {
    if (this.#stopping) return;
    this.#locked = locked;
    if (locked) {
      this.#purgeAllSessionFrames();
      this.#releaseWatchingLease();
      this.#syncDaemonPolicy(true);
      for (const [id, entry] of this.#stack.entries()) {
        this.#stack.set(id, {
          ...entry,
          item: {
            ...entry.item,
            frameDataUrl: undefined,
            privacyVeil: true,
            privacyReason: "locked",
          },
        });
      }
      this.#pushWindowSnapshot(true);
      this.#clearLockHideTimer();
      if (this.#window && !this.#window.isDestroyed()) {
        this.#lockHideTimer = setTimeout(() => {
          this.#lockHideTimer = undefined;
          if (!this.#stopping && this.#locked) {
            this.#destroyWindow();
            this.#emitDesktopState(true);
          }
        }, WATCH_PIP_LOCK_HIDE_MS);
        this.#lockHideTimer.unref?.();
      }
      this.#emitDesktopState(true);
      return;
    }

    this.#clearLockHideTimer();
    // Re-evaluate privacy states on unlock from stripped session metadata.
    // Pre-lock frames remain blocked until a strictly newer frameSeq arrives.
    for (const [id, entry] of this.#stack.entries()) {
      const latest = this.#knownSessions.get(id);
      if (latest && isActiveOpenKitchenSession(latest)) {
        this.#upsertStackEntry(latest, false);
      } else {
        entry.item = {
          ...entry.item,
          frameDataUrl: undefined,
          privacyVeil:
            entry.item.privacyReason !== "locked" && entry.item.privacyVeil,
        };
      }
    }
    this.#reconcile();
  }

  #reconcile(): void {
    if (!this.#ctx || this.#stopping || this.#moduleSuspended) return;

    if (this.#locked) {
      this.#releaseWatchingLease();
      this.#syncDaemonPolicy();
      this.#emitDesktopState();
      return;
    }

    if (this.#airgapPaused) {
      this.#releaseWatchingLease();
      this.#syncDaemonPolicy();
      this.#pushWindowSnapshot();
      this.#emitDesktopState();
      return;
    }

    const shouldShow = this.#shouldShowWindow();
    if (!shouldShow) {
      this.#releaseWatchingLease();
      if (this.#stack.size === 0) {
        this.#manualOpen = false;
        this.#destroyWindow();
      } else if (this.#window && !this.#window.isDestroyed()) {
        // Destroy when hidden with no manual pin so zero hidden renderer
        // processes linger in memory.
        this.#destroyWindow();
      }
      this.#syncDaemonPolicy();
      this.#emitDesktopState();
      return;
    }

    if (this.#isHeadless()) {
      this.#syncDaemonPolicy();
      this.#emitDesktopState();
      return;
    }

    this.#ensureWindow();
    if (
      this.#window &&
      !this.#window.isDestroyed() &&
      this.#ready &&
      !this.#windowMinimized
    ) {
      if (!this.#windowVisible) {
        // Passive display strictly uses `showInactive()` so focus and IME
        // composition in the user's current app are never interrupted.
        this.#window.showInactive();
        this.#windowVisible = true;
      }
      this.#applyWindowPolicy();
    }
    this.#reconcileAntiOverlap();
    this.#syncWatchLease();
    this.#scheduleCuaWatchdogCheck();
    this.#syncDaemonPolicy();
    this.#pushWindowSnapshot();
    this.#emitDesktopState();
  }

  #shouldShowWindow(): boolean {
    if (this.#stack.size === 0) return false;
    const hasOnlyCompleting = [...this.#stack.values()].every(
      (entry) => entry.item.completing,
    );
    if (hasOnlyCompleting) {
      return this.isWindowAlive() && this.#windowVisible;
    }

    if (this.#manualOpen) return true;
    if (!this.preferences().autoShow) return false;

    const eligibleItems = [...this.#stack.values()].filter(
      (entry) =>
        !entry.item.completing &&
        !this.#isDismissed(entry.item.sessionId, entry.item.roomId) &&
        entry.item.sessionId !== this.#expandedModalSessionId,
    );
    if (eligibleItems.length === 0) return false;

    const mainFocused = this.#isMainWindowFocused();
    // Auto-show whenever LingerX main window is unfocused, hidden, or
    // minimized (user is working in another app).
    if (!mainFocused) return true;

    return false;
  }

  #ensureWindow(): void {
    if (!this.#ctx || this.#stopping || this.#isHeadless()) return;
    if (this.#window && !this.#window.isDestroyed()) return;

    const savedBounds = this.#ctx.config.get().watchPip?.bounds;
    const workArea = this.#workArea(savedBounds);
    const avoidRects = this.#activeNativePipAvoidRects();
    const baseBounds = savedBounds
      ? clampWatchPipBounds(savedBounds, workArea)
      : defaultWatchPipBounds(workArea, {
          mainWindowBounds: this.#mainWindowBounds(),
        });
    const antiOverlap = resolveAntiOverlapWatchPipBounds(
      baseBounds,
      workArea,
      avoidRects,
    );
    const initialBounds = antiOverlap.bounds;
    if (antiOverlap.shifted) {
      this.#shiftedForNativePip = true;
      this.#preAvoidBounds = baseBounds;
    } else {
      this.#shiftedForNativePip = false;
      this.#preAvoidBounds = undefined;
    }

    const prefs = this.preferences();
    const isMac = this.#platform === "darwin";
    const options: BrowserWindowConstructorOptions = {
      x: initialBounds.x,
      y: initialBounds.y,
      width: initialBounds.width,
      height: initialBounds.height,
      minWidth: WATCH_PIP_MIN_WIDTH,
      minHeight: WATCH_PIP_MIN_HEIGHT,
      maxWidth: WATCH_PIP_MAX_WIDTH,
      maxHeight: WATCH_PIP_MAX_HEIGHT,
      frame: false,
      transparent: false,
      backgroundColor: currentShellColors().content,
      ...(isMac
        ? {
            vibrancy: "hud" as const,
            visualEffectState: "active" as const,
            roundedCorners: true,
          }
        : {}),
      resizable: true,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: prefs.alwaysOnTop,
      skipTaskbar: true,
      autoHideMenuBar: true,
      show: false,
      title: this.#t(watchPipMessages.pageTitle),
      webPreferences: {
        preload: this.#options.preload,
        session: this.#session() as unknown as Session,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webviewTag: false,
      },
    };

    const win: WatchPipWindowHandle = this.#options.createWindow
      ? this.#options.createWindow(options)
      : new BrowserWindow(options);

    // Register as transient overlay before showing so macOS Dock visibility
    // never spawns ghost icons or blocks menu-bar-only hiding.
    markTransientOverlayWindow(win);

    const contents = win.webContents;
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.on("will-redirect", (event) => event.preventDefault());
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: "deny" }));

    win.setMenuBarVisibility?.(false);
    win.setContentProtection(prefs.contentProtection);
    this.#applyWindowPolicyOn(win, prefs);

    win.once("ready-to-show", () => {
      if (this.#stopping || win.isDestroyed() || this.#window !== win) return;
      this.#ready = true;
      if (
        !this.#locked &&
        !this.#windowMinimized &&
        (this.#airgapPaused || this.#shouldShowWindow())
      ) {
        win.showInactive();
        this.#windowVisible = true;
        this.#applyWindowPolicyOn(win, this.preferences());
        this.#reconcileAntiOverlap();
        this.#syncWatchLease();
        this.#scheduleCuaWatchdogCheck();
        this.#syncDaemonPolicy();
      }
      this.#pushWindowSnapshot(true);
      this.#emitDesktopState();
    });

    const recordUserBounds = (): void => {
      if (this.#programmaticBounds || this.#stopping || win.isDestroyed()) {
        return;
      }
      this.#shiftedForNativePip = false;
      this.#preAvoidBounds = undefined;
      const raw = win.getBounds();
      const clamped = clampWatchPipBounds(raw, this.#workArea(raw));
      this.#scheduleBoundsSave(clamped);
      this.#syncDaemonPolicy();
    };
    win.on("moved", recordUserBounds);
    win.on("resized", recordUserBounds);
    win.on("minimize", () => {
      if (this.#window === win) {
        this.#windowMinimized = true;
        this.#windowVisible = false;
        this.#releaseWatchingLease();
        this.#syncDaemonPolicy();
        this.#emitDesktopState();
      }
    });
    win.on("restore", () => {
      if (this.#window === win) {
        this.#windowMinimized = false;
        this.#windowVisible = win.isVisible();
        this.#syncWatchLease();
        this.#syncDaemonPolicy();
        this.#emitDesktopState();
      }
    });
    win.on("closed", () => {
      if (this.#window === win) {
        this.#window = undefined;
        this.#ready = false;
        this.#windowVisible = false;
        this.#windowMinimized = false;
        this.#lastPushedSignature = undefined;
        this.#releaseWatchingLease();
        this.#syncDaemonPolicy();
        this.#emitDesktopState();
      }
    });

    this.#window = win;
    this.#ready = false;
    this.#windowVisible = false;
    this.#windowMinimized = false;
    this.#lastPushedSignature = undefined;
    void win.loadURL(WATCH_PIP_URL).catch(() => undefined);
  }

  #applyWindowPolicy(): void {
    if (!this.#window || this.#window.isDestroyed()) return;
    this.#applyWindowPolicyOn(this.#window, this.preferences());
  }

  #applyWindowPolicyOn(
    win: WatchPipWindowHandle,
    prefs: WatchPipPreferences,
  ): void {
    win.setContentProtection(prefs.contentProtection);
    if (prefs.alwaysOnTop) {
      win.setAlwaysOnTop(true, voiceWindowLevel(this.#platform));
    } else {
      win.setAlwaysOnTop(false);
    }
    if (this.#platform === "darwin") {
      // `skipTransformProcessType: true` prevents Electron #24407 repeated
      // TransformProcessType(UIElement) Dock ghost icons across show/hide cycles.
      win.setVisibleOnAllWorkspaces?.(prefs.alwaysOnTop, {
        visibleOnFullScreen: prefs.alwaysOnTop && !prefs.hideInFullscreen,
        skipTransformProcessType: true,
      });
    }
  }

  #destroyWindow(): void {
    this.#flushPendingBoundsSave();
    this.#lastPushedSignature = undefined;
    this.#ready = false;
    this.#windowVisible = false;
    this.#windowMinimized = false;
    this.#fittedInitialAspect = false;
    this.#shiftedForNativePip = false;
    this.#preAvoidBounds = undefined;
    const win = this.#window;
    this.#window = undefined;
    if (win && !win.isDestroyed()) {
      win.destroy();
    }
  }

  #syncWatchLease(): void {
    const canWatch =
      !this.#stopping &&
      !this.#locked &&
      !this.#airgapPaused &&
      this.#windowVisible &&
      !this.#windowMinimized &&
      this.isWindowAlive();

    const selectedEntry = this.#selectedSessionId
      ? this.#stack.get(this.#selectedSessionId)
      : undefined;
    const targetSessionId =
      canWatch && selectedEntry && !selectedEntry.item.completing
        ? selectedEntry.item.sessionId
        : undefined;

    if (targetSessionId === this.#watchedSessionId) {
      return;
    }

    const previous = this.#watchedSessionId;
    this.#watchedSessionId = targetSessionId;

    if (previous) {
      this.#cuaFeed.onWatchStopped(previous);
      void this.#options.openKitchen
        ?.setWatching(previous, false, "pip")
        .catch(() => undefined);
    }

    this.#clearWatchKeepaliveTimer();

    if (targetSessionId) {
      if (selectedEntry?.item.sourceKind === "cua") {
        this.#cuaFeed.onWatchStarted(targetSessionId, this.#now());
      }
      void this.#options.openKitchen
        ?.setWatching(targetSessionId, true, "pip")
        .catch(() => undefined);
      this.#watchKeepaliveTimer = setInterval(() => {
        if (this.#stopping || !this.#watchedSessionId) return;
        void this.#options.openKitchen
          ?.setWatching(this.#watchedSessionId, true, "pip")
          .catch(() => undefined);
      }, WATCH_PIP_WATCH_KEEPALIVE_MS);
      this.#watchKeepaliveTimer.unref?.();
    }
    this.#scheduleCuaWatchdogCheck();
  }

  #releaseWatchingLease(): void {
    void this.#releaseWatchingLeaseAsync();
  }

  #releaseWatchingLeaseAsync(options?: {
    readonly timeoutMs?: number;
  }): Promise<void> {
    this.#clearWatchKeepaliveTimer();
    const previous = this.#watchedSessionId;
    this.#watchedSessionId = undefined;
    if (previous) {
      this.#cuaFeed.onWatchStopped(previous);
    }
    if (!previous || !this.#options.openKitchen) {
      return Promise.resolve();
    }
    let release: Promise<void>;
    try {
      release = Promise.resolve(
        this.#options.openKitchen.setWatching(previous, false, "pip"),
      ).then(
        () => undefined,
        () => undefined,
      );
    } catch {
      release = Promise.resolve();
    }
    const timeoutMs = options?.timeoutMs;
    if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
      return release;
    }
    const boundedMs = Math.max(0, Math.floor(timeoutMs));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, boundedMs);
      timer.unref?.();
    });
    return Promise.race([release, timeout]).finally(() => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    });
  }

  #pushWindowSnapshot(force = false): void {
    if (!this.#window || this.#window.isDestroyed() || !this.#ctx) return;
    const snap = this.windowSnapshot();
    const signature = JSON.stringify(snap);
    if (!force && signature === this.#lastPushedSignature) return;
    this.#lastPushedSignature = signature;
    this.#window.webContents.send(WATCH_PIP_WINDOW_IPC.stateChanged, snap);
  }

  #emitDesktopState(force = false): void {
    if (!this.#ctx) return;
    const next = this.desktopState();
    const signature = JSON.stringify(next);
    if (!force && signature === this.#lastDesktopStateSignature) return;
    this.#lastDesktopStateSignature = signature;
    this.#ctx.bus.emit("watch-pip.changed", next);
  }

  #teardownLiveState(_reason: string): void {
    this.#clearAllTimers();
    this.#releaseWatchingLease();
    this.#lastSafeFrames.clear();
    this.#cuaFeed.clear();
    this.#knownSessions.clear();
    this.#stack.clear();
    this.#selectedSessionId = undefined;
    this.#manualOpen = false;
    this.#airgapPaused = false;
    this.#destroyWindow();
    this.#syncDaemonPolicy();
    this.#emitDesktopState(true);
  }

  #observeMainWindow(): void {
    const mainWin = this.#windowManager()?.window();
    if (!mainWin || mainWin.isDestroyed()) {
      this.#detachMainWindow?.();
      this.#detachMainWindow = undefined;
      this.#observedMainWindow = undefined;
      return;
    }
    if (this.#observedMainWindow === mainWin) return;
    this.#detachMainWindow?.();
    this.#observedMainWindow = mainWin;

    const onVisibilityOrFocus = (): void => {
      if (this.#stopping) return;
      this.#reconcile();
    };
    const events = [
      "focus",
      "blur",
      "hide",
      "show",
      "minimize",
      "restore",
    ] as const;
    for (const evt of events) {
      mainWin.on?.(evt, onVisibilityOrFocus);
    }
    this.#detachMainWindow = () => {
      for (const evt of events) {
        if (typeof mainWin.off === "function") {
          mainWin.off(evt, onVisibilityOrFocus);
        } else {
          mainWin.removeListener?.(evt, onVisibilityOrFocus);
        }
      }
    };
  }

  #isMainWindowFocused(): boolean {
    const mainWin = this.#windowManager()?.window();
    if (!mainWin || mainWin.isDestroyed()) return false;
    if (!mainWin.isVisible() || mainWin.isMinimized()) return false;
    return mainWin.isFocused();
  }

  #mainWindowBounds(): WatchPipRect | undefined {
    const mainWin = this.#windowManager()?.window();
    if (!mainWin || mainWin.isDestroyed() || !mainWin.isVisible()) {
      return undefined;
    }
    return mainWin.getBounds();
  }

  #windowManager(): WatchPipWindowManagerLike | undefined {
    if (this.#options.windows) return this.#options.windows;
    if (!this.#ctx) return undefined;
    try {
      return this.#ctx.get<WindowManagerModule>("WindowManager");
    } catch {
      return undefined;
    }
  }

  #isScreenLockedFromHandoff(): boolean {
    if (!this.#ctx) return false;
    try {
      return this.#ctx
        .get<PocketHandoffModule>("PocketHandoff")
        .isScreenLocked();
    } catch {
      return false;
    }
  }

  #resolveOpenTarget(sessionId?: string): OpenKitchenSessionView | undefined {
    if (sessionId) {
      const known = this.#knownSessions.get(sessionId);
      if (known && isActiveOpenKitchenSession(known)) return known;
      const stacked = this.#stack.get(sessionId)?.item;
      if (stacked && !stacked.completing) {
        return {
          sessionId: stacked.sessionId,
          ...(stacked.roomId ? { roomId: stacked.roomId } : {}),
          ...(stacked.agentId ? { agentId: stacked.agentId } : {}),
          ...(stacked.sourceKind ? { sourceKind: stacked.sourceKind } : {}),
          ...(stacked.appName ? { appName: stacked.appName } : {}),
          ...(stacked.bundleId ? { bundleId: stacked.bundleId } : {}),
          state: stacked.state,
          ...(stacked.domain ? { domain: stacked.domain } : {}),
          ...(stacked.displayUrl ? { displayUrl: stacked.displayUrl } : {}),
          ...(stacked.pageTitle ? { pageTitle: stacked.pageTitle } : {}),
          ...(stacked.stepKind ? { stepKind: stacked.stepKind } : {}),
          ...(stacked.stepSummary ? { stepSummary: stacked.stepSummary } : {}),
          ...(stacked.cursor ? { cursor: stacked.cursor } : {}),
          ...(stacked.blocker ? { blocker: stacked.blocker } : {}),
          frameSeq: stacked.frameSeq,
          ...(stacked.frameDataUrl
            ? { frameDataUrl: stacked.frameDataUrl }
            : {}),
          ...(stacked.frameWidth !== undefined
            ? { frameWidth: stacked.frameWidth }
            : {}),
          ...(stacked.frameHeight !== undefined
            ? { frameHeight: stacked.frameHeight }
            : {}),
          canTakeOver: stacked.canTakeOver,
          interactive: stacked.interactive,
          isolated: stacked.sourceKind !== "cua",
          ...(stacked.feedStatus ? { feedStatus: stacked.feedStatus } : {}),
          ...(stacked.feedDegraded !== undefined
            ? { feedDegraded: stacked.feedDegraded }
            : {}),
          updatedAt: stacked.updatedAt,
          ...(stacked.envColor ? { envColor: stacked.envColor } : {}),
          ...(stacked.envLabel ? { envLabel: stacked.envLabel } : {}),
        };
      }
      return undefined;
    }
    for (const s of this.#knownSessions.values()) {
      if (isActiveOpenKitchenSession(s)) return s;
    }
    return undefined;
  }

  #activeStackItems(): WatchPipItem[] {
    const out: WatchPipItem[] = [];
    for (const entry of this.#stack.values()) {
      if (!entry.item.completing) out.push(entry.item);
    }
    return out;
  }

  #recordDismissCooldown(
    sessionId: string,
    roomId: string | undefined,
    now: number,
  ): void {
    const until = now + WATCH_PIP_DISMISS_COOLDOWN_MS;
    this.#dismissedUntil.set(dismissKey(sessionId, roomId), until);
    this.#dismissedUntil.set(dismissKey(sessionId, undefined), until);
  }

  #clearDismissCooldown(sessionId: string, roomId: string | undefined): void {
    this.#dismissedUntil.delete(dismissKey(sessionId, roomId));
    this.#dismissedUntil.delete(dismissKey(sessionId, undefined));
  }

  #isDismissed(sessionId: string, roomId: string | undefined): boolean {
    const now = this.#now();
    const scoped = this.#dismissedUntil.get(dismissKey(sessionId, roomId));
    if (scoped !== undefined && now < scoped) return true;
    const bare = this.#dismissedUntil.get(dismissKey(sessionId, undefined));
    return bare !== undefined && now < bare;
  }

  #pruneExpiredCooldowns(): void {
    const now = this.#now();
    for (const [key, until] of this.#dismissedUntil.entries()) {
      if (now >= until) {
        this.#dismissedUntil.delete(key);
      }
    }
  }

  #scheduleBoundsSave(bounds: WatchPipBounds): void {
    this.#pendingBoundsToSave = bounds;
    if (this.#boundsSaveTimer) {
      clearTimeout(this.#boundsSaveTimer);
    }
    this.#boundsSaveTimer = setTimeout(() => {
      this.#boundsSaveTimer = undefined;
      this.#flushPendingBoundsSave();
    }, WATCH_PIP_BOUNDS_DEBOUNCE_MS);
    this.#boundsSaveTimer.unref?.();
  }

  #flushPendingBoundsSave(): void {
    if (this.#boundsSaveTimer) {
      clearTimeout(this.#boundsSaveTimer);
      this.#boundsSaveTimer = undefined;
    }
    const pending = this.#pendingBoundsToSave;
    this.#pendingBoundsToSave = undefined;
    if (!pending || !this.#ctx) return;
    const prefs = this.preferences();
    this.#ctx.config.update({
      watchPip: {
        ...prefs,
        bounds: pending,
      },
    });
    this.#emitDesktopState();
  }

  #setBoundsProgrammatically(bounds: WatchPipBounds): void {
    if (!this.#window || this.#window.isDestroyed()) return;
    this.#programmaticBounds = true;
    try {
      this.#window.setBounds(bounds);
    } finally {
      this.#programmaticBounds = false;
    }
  }

  #workArea(near?: WatchPipRect): WatchPipRect {
    if (this.#options.getWorkArea) {
      return this.#options.getWorkArea(near);
    }
    const display =
      (near ? screen?.getDisplayMatching?.(near) : undefined) ??
      screen?.getPrimaryDisplay?.();
    return (
      display?.workArea ?? {
        x: 0,
        y: 0,
        width: 1440,
        height: 900,
      }
    );
  }

  #isHeadless(): boolean {
    return this.#options.headless
      ? this.#options.headless()
      : headlessDisplay();
  }

  #session(): WatchPipSessionLike {
    if (this.#options.getSession) {
      return this.#options.getSession();
    }
    return attachAirgapSessionGuard(session.fromPartition(WATCH_PIP_PARTITION));
  }

  get #t() {
    return this.#ctx!.get<LanguageModule>("Language").t;
  }

  #serve(request: Request): Response {
    const url = new URL(request.url);
    if (url.host !== "watch-pip") {
      return new Response(null, { status: 404 });
    }
    if (url.pathname === "/geist.woff2") {
      return shellGeistFontResponse();
    }
    if (url.pathname !== "/" && url.pathname !== "") {
      return new Response(null, { status: 404 });
    }
    const page = localizePage(
      watchPipHtml,
      messagesHtml,
      watchPipMessages,
      this.#ctx!.get<LanguageModule>("Language").current(),
    );
    return new Response(page, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy":
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src app:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
      },
    });
  }

  #clearWatchKeepaliveTimer(): void {
    if (!this.#watchKeepaliveTimer) return;
    clearInterval(this.#watchKeepaliveTimer);
    this.#watchKeepaliveTimer = undefined;
  }

  #clearLockHideTimer(): void {
    if (!this.#lockHideTimer) return;
    clearTimeout(this.#lockHideTimer);
    this.#lockHideTimer = undefined;
  }

  #clearAirgapCloseTimer(): void {
    if (!this.#airgapCloseTimer) return;
    clearTimeout(this.#airgapCloseTimer);
    this.#airgapCloseTimer = undefined;
  }

  #clearAllTimers(): void {
    this.#clearWatchKeepaliveTimer();
    this.#clearCuaWatchdogTimer();
    this.#clearLockHideTimer();
    this.#clearAirgapCloseTimer();
    if (this.#boundsSaveTimer) {
      clearTimeout(this.#boundsSaveTimer);
      this.#boundsSaveTimer = undefined;
    }
    for (const entry of this.#stack.values()) {
      if (entry.completingTimer) {
        clearTimeout(entry.completingTimer);
        entry.completingTimer = undefined;
      }
    }
  }

  #clearCuaWatchdogTimer(): void {
    if (!this.#cuaWatchdogTimer) return;
    clearTimeout(this.#cuaWatchdogTimer);
    this.#cuaWatchdogTimer = undefined;
  }

  #activeNativePipAvoidRects(): WatchPipRect[] {
    const bounds = this.#nativeCuaPip?.visible
      ? this.#nativeCuaPip.bounds
      : undefined;
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
      return [];
    }
    return [bounds];
  }

  #reconcileAntiOverlap(): void {
    if (!this.#window || this.#window.isDestroyed()) return;
    const avoidRects = this.#activeNativePipAvoidRects();
    const current = this.#window.getBounds();
    const workArea = this.#workArea(current);

    if (avoidRects.length === 0) {
      if (this.#shiftedForNativePip) {
        this.#shiftedForNativePip = false;
        const restoreTarget = this.#preAvoidBounds
          ? clampWatchPipBounds(
              this.#preAvoidBounds,
              this.#workArea(this.#preAvoidBounds),
            )
          : defaultWatchPipBounds(workArea, {
              mainWindowBounds: this.#mainWindowBounds(),
            });
        this.#preAvoidBounds = undefined;
        this.#setBoundsProgrammatically(restoreTarget);
      }
      return;
    }

    const baseRect = this.#shiftedForNativePip
      ? (this.#preAvoidBounds ?? current)
      : current;
    const resolved = resolveAntiOverlapWatchPipBounds(
      baseRect,
      workArea,
      avoidRects,
    );
    if (resolved.shifted) {
      if (!this.#shiftedForNativePip) {
        this.#preAvoidBounds = clampWatchPipBounds(current, workArea);
        this.#shiftedForNativePip = true;
      }
      if (
        resolved.bounds.x !== current.x ||
        resolved.bounds.y !== current.y ||
        resolved.bounds.width !== current.width ||
        resolved.bounds.height !== current.height
      ) {
        this.#setBoundsProgrammatically(resolved.bounds);
      }
    } else if (this.#shiftedForNativePip) {
      this.#shiftedForNativePip = false;
      this.#preAvoidBounds = undefined;
      if (
        resolved.bounds.x !== current.x ||
        resolved.bounds.y !== current.y ||
        resolved.bounds.width !== current.width ||
        resolved.bounds.height !== current.height
      ) {
        this.#setBoundsProgrammatically(resolved.bounds);
      }
    }
  }

  #scheduleCuaWatchdogCheck(): void {
    this.#clearCuaWatchdogTimer();
    if (this.#stopping || this.#locked || this.#airgapPaused) return;
    const nowMs = this.#now();
    let earliestAt: number | undefined;
    for (const entry of this.#stack.values()) {
      if (
        entry.item.sourceKind !== "cua" ||
        entry.item.completing ||
        entry.item.privacyVeil
      ) {
        continue;
      }
      const watching = this.#watchedSessionId === entry.item.sessionId;
      if (!watching) continue;
      const evaluated = this.#cuaFeed.evaluate(
        {
          sessionId: entry.item.sessionId,
          incomingFrameSeq: entry.item.frameSeq,
          ...(entry.item.feedStatus
            ? { daemonFeedStatus: entry.item.feedStatus }
            : {}),
          ...(entry.item.feedDegraded !== undefined
            ? { daemonFeedDegraded: entry.item.feedDegraded }
            : {}),
          watching: true,
          privacySuppressed: false,
        },
        nowMs,
      );
      if (
        evaluated.feedStatus !== entry.item.feedStatus ||
        evaluated.feedDegraded !== Boolean(entry.item.feedDegraded) ||
        evaluated.inputYieldActive !== Boolean(entry.item.inputYieldActive)
      ) {
        entry.item = {
          ...entry.item,
          feedStatus: evaluated.feedStatus,
          feedDegraded: evaluated.feedDegraded,
          ...(evaluated.inputYieldActive
            ? { inputYieldActive: true }
            : { inputYieldActive: false }),
        };
      }
      if (
        evaluated.nextWatchdogAt !== undefined &&
        (earliestAt === undefined || evaluated.nextWatchdogAt < earliestAt)
      ) {
        earliestAt = evaluated.nextWatchdogAt;
      }
    }
    if (earliestAt !== undefined) {
      const delayMs = Math.max(50, earliestAt - nowMs + 20);
      this.#cuaWatchdogTimer = setTimeout(() => {
        this.#cuaWatchdogTimer = undefined;
        if (this.#stopping) return;
        this.#scheduleCuaWatchdogCheck();
        this.#pushWindowSnapshot();
      }, delayMs);
      this.#cuaWatchdogTimer.unref?.();
    }
  }

  #nativePipCapable(): boolean {
    const version = this.#options.systemVersion
      ? this.#options.systemVersion()
      : typeof process.getSystemVersion === "function"
        ? process.getSystemVersion()
        : undefined;
    return isMacOSNativePipCapable(this.#platform, version);
  }

  #aggregatePrivacyState(): {
    readonly privacyVeil: boolean;
    readonly privacyReason?: WatchPipPrivacyReason;
  } {
    if (this.#locked) {
      return { privacyVeil: true, privacyReason: "locked" };
    }
    // CUA snapshots already include the daemon's effective veil, including
    // our last lock policy. Echoing it would keep the feed paused on unlock.
    // Keep displaying that veil locally until the daemon sends a clear frame.
    for (const known of this.#knownSessions.values()) {
      if (known.sourceKind === "cua" || !isActiveOpenKitchenSession(known))
        continue;
      const privacy = resolveWatchPipPrivacyState(known, false);
      if (privacy.privacyVeil) {
        return privacy;
      }
    }
    return { privacyVeil: false };
  }

  #syncDaemonPolicy(force = false): void {
    const privacy = this.#aggregatePrivacyState();
    const visible = Boolean(
      !this.#stopping &&
      this.#windowVisible &&
      this.#window &&
      !this.#window.isDestroyed(),
    );
    const bounds = visible ? this.#window?.getBounds() : undefined;
    this.#policySyncer.sync(
      {
        preferences: this.preferences(),
        locked: this.#locked,
        privacyVeil: privacy.privacyVeil,
        ...(privacy.privacyReason
          ? { privacyReason: privacy.privacyReason }
          : {}),
        airgapPaused: this.#airgapPaused,
        watchPipVisible: visible,
        ...(bounds ? { watchPipBounds: bounds } : {}),
        nativePipCapable: this.#nativePipCapable(),
      },
      force,
    );
  }
}
