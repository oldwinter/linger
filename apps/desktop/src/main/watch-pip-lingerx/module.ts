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
  OpenKitchenActionResult,
  OpenKitchenBlockerKind,
  OpenKitchenSessionState,
  OpenKitchenSessionView,
  OpenKitchenSnapshot,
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
  sanitizeWatchPipFrameDataUrl,
  type WatchPipRect,
} from "./window-geometry.js";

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
  ): Promise<OpenKitchenActionResult>;
  startTakeover(sessionId: string): Promise<OpenKitchenActionResult>;
  stopSession(sessionId: string): Promise<OpenKitchenActionResult>;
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

  readonly #stack = new Map<string, StackEntry>();
  readonly #lastSafeFrames = new Map<string, string>();
  readonly #dismissedUntil = new Map<string, number>();
  readonly #knownSessions = new Map<string, OpenKitchenSessionView>();
  #selectedSessionId: string | undefined;
  #watchedSessionId: string | undefined;
  #watchKeepaliveTimer: ReturnType<typeof setInterval> | undefined;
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
    this.#lastSafeFrames.clear();
    this.#stack.clear();
    this.#knownSessions.clear();
    this.#destroyWindow();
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
    return {
      supported: !this.#isHeadless() && !this.#moduleSuspended,
      visible: this.#windowVisible && this.isWindowAlive(),
      activeCount: activeItems.length,
      ...(this.#selectedSessionId
        ? { selectedSessionId: this.#selectedSessionId }
        : {}),
      preferences: this.preferences(),
      hasCustomBounds: this.hasCustomBounds(),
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
    if (this.#window && !this.#window.isDestroyed()) {
      const workArea = this.#workArea();
      const target = defaultWatchPipBounds(workArea, {
        mainWindowBounds: this.#mainWindowBounds(),
      });
      this.#setBoundsProgrammatically(target);
    }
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
    }

    if (this.#stack.size === 0) {
      this.#selectedSessionId = undefined;
      this.#manualOpen = false;
      this.#airgapPaused = false;
      this.#clearAirgapCloseTimer();
      this.#releaseWatchingLease();
      this.#destroyWindow();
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
      this.#knownSessions.set(sessionView.sessionId, sessionView);
      if (isActiveOpenKitchenSession(sessionView)) {
        activeIncoming.set(sessionView.sessionId, sessionView);
      } else if (sessionView.state === "airgap_blocked") {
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

    if (activeIncoming.size > 0 && this.#airgapPaused) {
      this.#clearAirgapCloseTimer();
      this.#airgapPaused = false;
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
    let safeFrame: string | undefined;
    if (privacy.privacyVeil) {
      // Immediately erase cached sensitive image data so it never lingers in RAM
      // or paints behind the frosted privacy veil.
      this.#lastSafeFrames.delete(sessionView.sessionId);
      safeFrame = undefined;
    } else {
      const incomingFrame = sanitizeWatchPipFrameDataUrl(
        sessionView.frameDataUrl,
      );
      if (incomingFrame) {
        this.#lastSafeFrames.set(sessionView.sessionId, incomingFrame);
        safeFrame = incomingFrame;
      } else {
        safeFrame = this.#lastSafeFrames.get(sessionView.sessionId);
      }
    }

    const envColor = sanitizeEnvColor(sessionView.envColor);
    const item: WatchPipItem = {
      sessionId: sessionView.sessionId,
      ...(sessionView.roomId ? { roomId: sessionView.roomId } : {}),
      ...(sessionView.agentId ? { agentId: sessionView.agentId } : {}),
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

  #enterAirgapPausedState(): void {
    for (const entry of this.#stack.values()) {
      if (entry.completingTimer) {
        clearTimeout(entry.completingTimer);
      }
    }
    this.#stack.clear();
    this.#lastSafeFrames.clear();
    this.#selectedSessionId = undefined;
    this.#manualOpen = false;
    this.#airgapPaused = true;
    this.#releaseWatchingLease();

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
      this.#emitDesktopState(true);
    }, WATCH_PIP_AIRGAP_AUTO_CLOSE_MS);
    this.#airgapCloseTimer.unref?.();
    this.#emitDesktopState(true);
  }

  #onLockChanged(locked: boolean): void {
    if (this.#stopping) return;
    this.#locked = locked;
    if (locked) {
      this.#lastSafeFrames.clear();
      this.#releaseWatchingLease();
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
    // Re-evaluate privacy states on unlock from known session snapshots.
    for (const [id, entry] of this.#stack.entries()) {
      const latest = this.#knownSessions.get(id);
      if (latest && isActiveOpenKitchenSession(latest)) {
        this.#upsertStackEntry(latest, false);
      } else {
        entry.item = {
          ...entry.item,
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
      this.#emitDesktopState();
      return;
    }

    if (this.#airgapPaused) {
      this.#releaseWatchingLease();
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
      this.#emitDesktopState();
      return;
    }

    if (this.#isHeadless()) {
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
    this.#syncWatchLease();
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
    const initialBounds = savedBounds
      ? clampWatchPipBounds(savedBounds, workArea)
      : defaultWatchPipBounds(workArea, {
          mainWindowBounds: this.#mainWindowBounds(),
        });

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
        this.#syncWatchLease();
      }
      this.#pushWindowSnapshot(true);
      this.#emitDesktopState();
    });

    const recordUserBounds = (): void => {
      if (this.#programmaticBounds || this.#stopping || win.isDestroyed()) {
        return;
      }
      const raw = win.getBounds();
      const clamped = clampWatchPipBounds(raw, this.#workArea(raw));
      this.#scheduleBoundsSave(clamped);
    };
    win.on("moved", recordUserBounds);
    win.on("resized", recordUserBounds);
    win.on("minimize", () => {
      if (this.#window === win) {
        this.#windowMinimized = true;
        this.#windowVisible = false;
        this.#releaseWatchingLease();
        this.#emitDesktopState();
      }
    });
    win.on("restore", () => {
      if (this.#window === win) {
        this.#windowMinimized = false;
        this.#windowVisible = win.isVisible();
        this.#syncWatchLease();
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
      void this.#options.openKitchen
        ?.setWatching(previous, false)
        .catch(() => undefined);
    }

    this.#clearWatchKeepaliveTimer();

    if (targetSessionId) {
      void this.#options.openKitchen
        ?.setWatching(targetSessionId, true)
        .catch(() => undefined);
      this.#watchKeepaliveTimer = setInterval(() => {
        if (this.#stopping || !this.#watchedSessionId) return;
        void this.#options.openKitchen
          ?.setWatching(this.#watchedSessionId, true)
          .catch(() => undefined);
      }, WATCH_PIP_WATCH_KEEPALIVE_MS);
      this.#watchKeepaliveTimer.unref?.();
    }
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
    if (!previous || !this.#options.openKitchen) {
      return Promise.resolve();
    }
    let release: Promise<void>;
    try {
      release = Promise.resolve(
        this.#options.openKitchen.setWatching(previous, false),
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
    this.#stack.clear();
    this.#selectedSessionId = undefined;
    this.#manualOpen = false;
    this.#airgapPaused = false;
    this.#destroyWindow();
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
          isolated: true,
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
}
