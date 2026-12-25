import { z } from "zod";

import {
  DEFAULT_HIDE_DOCK_ON_CLOSE,
  DOCK_VISIBILITY_IPC,
  type DockVisibilityPreferencesPatch,
  type DockVisibilityStateSnapshot,
} from "../shared/dock-visibility-api.js";
import type { Module, ModuleContext } from "./modules.js";

interface TrayAvailabilityModule extends Module {
  checkAvailable?(): Promise<boolean> | boolean;
  isAvailableSync?(): boolean;
}

/**
 * macOS / Electron `Browser::DockHide` silently ignores `app.dock.hide()` for
 * 1 second after `app.dock.show()`. Wait slightly past 1 s before retrying
 * when a hide attempt leaves `app.dock.isVisible() === true`.
 */
export const DEFAULT_DOCK_HIDE_COOLDOWN_MS = 1_100;
export const DEFAULT_DOCK_HIDE_RETRY_DELAY_MS = 200;
export const DEFAULT_MAX_HIDE_RETRIES = 6;
export const DEFAULT_TRAY_HEALTH_INTERVAL_MS = 250;
export const DEFAULT_TRAY_LOSS_RESTORE_RETRY_DELAY_MS = 250;
export const DEFAULT_TRAY_LOSS_RESTORE_MAX_DELAY_MS = 2_000;
export const DEFAULT_MAX_TRAY_LOSS_RESTORE_RETRIES = 8;
export const DEFAULT_LOW_FREQ_RECOVERY_INTERVAL_MS = 5_000;
export const DEFAULT_DOCK_SHOW_TIMEOUT_MS = 3_000;

export interface DockHostApi {
  hide(): void;
  show(): Promise<void> | void;
  isVisible?(): boolean;
}

export interface TrackableWindowLike {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized?(): boolean;
  isAlwaysOnTop?(): boolean;
  isMinimizable?(): boolean;
  readonly webContents?: {
    isDestroyed?(): boolean;
    isOffscreen?(): boolean;
  };
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(
    event: string,
    listener: (...args: unknown[]) => void,
  ): unknown;
}

export interface DockVisibilityLingerxOptions {
  readonly dock?: DockHostApi;
  readonly checkTrayAvailable?: () => boolean | Promise<boolean>;
  readonly isTrayAvailableSync?: () => boolean;
  readonly isMainWindowVisible?: () => boolean;
  readonly isAppHidden?: () => boolean;
  readonly getAllWindows?: () => readonly TrackableWindowLike[];
  readonly observeBrowserWindowCreated?: (
    listener: (window: TrackableWindowLike) => void,
  ) => () => void;
  readonly observeAppActivated?: (listener: () => void) => () => void;
  /**
   * Last-resort recovery callback invoked only if the tray is lost while the
   * Dock is hidden and bounded `app.dock.show()` retries fail or time out,
   * ensuring the user is never left without a visible entry point.
   */
  readonly onEmergencyRecoverWindow?: () => void;
  readonly platform?: NodeJS.Platform;
  readonly isNoFocus?: () => boolean;
  readonly hideCooldownMs?: number;
  readonly hideRetryDelayMs?: number;
  readonly maxHideRetries?: number;
  readonly trayHealthIntervalMs?: number;
  readonly trayLossRestoreRetryDelayMs?: number;
  readonly maxTrayLossRestoreRetries?: number;
  readonly lowFreqRecoveryIntervalMs?: number;
  readonly dockShowTimeoutMs?: number;
  readonly now?: () => number;
}

interface TrackedWindowEntry {
  readonly cleanup: () => void;
  wasEverShown: boolean;
}

type RestoreCancelReason = "external_visible" | "no_focus" | "quit" | "stop";

interface ActiveRestoreRequest {
  readonly gen: number;
  readonly opSeq: number;
  readonly reason: string;
  readonly promise: Promise<boolean>;
  readonly cancel: (cancelReason: RestoreCancelReason) => void;
  timeoutTimer: NodeJS.Timeout | undefined;
  settled: boolean;
  timedOut: boolean;
  cancelReason: RestoreCancelReason | undefined;
}

const dockVisibilityPatchInput = z
  .object({
    hideDockOnClose: z.boolean(),
  })
  .strict();

// Windows explicitly marked as transient/skip-taskbar overlays (Quick Panel,
// HUD Island, Point & Chat, Pinned Cards, Voice floating window, offscreen PDF
// renderer) must neither block hiding the Dock nor force the Dock to reappear.
const transientOverlayWindows = new WeakSet<object>();

export function markTransientOverlayWindow(window: object): void {
  transientOverlayWindows.add(window);
}

/**
 * Distinguishes regular interactive windows (main window, Setup, Mobile
 * Companion, preview-view OAuth/login popups) from transient/skip-taskbar
 * overlays and offscreen renderers so auxiliary regular windows keep the Dock
 * visible while open.
 */
export function isRegularInteractiveWindow(
  window: TrackableWindowLike,
): boolean {
  if (window.isDestroyed()) return false;
  if (transientOverlayWindows.has(window)) return false;
  if (
    window.webContents &&
    window.webContents.isDestroyed?.() !== true &&
    window.webContents.isOffscreen?.() === true
  ) {
    return false;
  }
  if (window.isAlwaysOnTop?.() === true && window.isMinimizable?.() === false) {
    return false;
  }
  return true;
}

function sameSnapshot(
  a: DockVisibilityStateSnapshot | undefined,
  b: DockVisibilityStateSnapshot,
): boolean {
  if (!a) return false;
  return (
    a.supported === b.supported &&
    a.hideDockOnClose === b.hideDockOnClose &&
    a.dockHidden === b.dockHidden
  );
}

/**
 * Coordinates macOS Dock icon visibility when the user enables hiding the Dock
 * icon after closing all regular windows so LingerX stays in the menu bar only.
 *
 * Fail-closed guardrails:
 * - Strictly macOS (`darwin`) only; no-op on Windows and Linux.
 * - Never hides the Dock unless `tray.checkAvailable()` resolves `true` AND a
 *   synchronous pre-hide liveness check confirms the tray is still alive right
 *   before calling `app.dock.hide()`.
 * - Monitors tray loss (`tray.unavailable` bus event plus an active-only
 *   liveness watch while Dock is hidden) and immediately restores the Dock
 *   with bounded backoff retries, a bounded `dock.show()` timeout, emergency
 *   window fallback, low-frequency post-exhaustion entry-point verification,
 *   and a close-to-hide guard that refuses to hide the last window if both
 *   tray and Dock remain unavailable.
 * - Verifies `app.dock.isVisible()` after `app.dock.hide()` and retries once
 *   past macOS/Electron's 1 s native `DockHide` cooldown instead of reporting
 *   a false `dockHidden: true`.
 * - Only genuine window close events trigger Dock hiding; minimizing a regular
 *   window or app-level `app.hide()` (`Cmd+H`, checked via `app.isHidden()`)
 *   never hides the Dock.
 * - Reconciles regular windows that become visible without emitting `show` or
 *   `focus` while `dockHidden` is true, using single-flight backoff.
 * - Syncs external native Dock visibility (`app.dock.isVisible() === true`)
 *   before issuing any `app.dock.show()` so no redundant show calls occur.
 * - Guards async `app.dock.show()` settlement with a lifecycle generation
 *   fence so completions after `prepareQuit()` or `stop()` emit no logs,
 *   snapshots, or retries.
 */
export class DockVisibilityLingerxModule implements Module {
  readonly name = "DockVisibility";
  readonly dependsOn = ["Config"];

  readonly #dock: DockHostApi | undefined;
  readonly #checkTrayAvailableOverride:
    | (() => boolean | Promise<boolean>)
    | undefined;
  readonly #isTrayAvailableSyncOverride: (() => boolean) | undefined;
  readonly #isMainWindowVisible: (() => boolean) | undefined;
  readonly #isAppHiddenOverride: (() => boolean) | undefined;
  readonly #getAllWindows: (() => readonly TrackableWindowLike[]) | undefined;
  readonly #observeBrowserWindowCreated:
    | ((listener: (window: TrackableWindowLike) => void) => () => void)
    | undefined;
  readonly #observeAppActivated:
    | ((listener: () => void) => () => void)
    | undefined;
  readonly #onEmergencyRecoverWindow: (() => void) | undefined;
  readonly #platform: NodeJS.Platform;
  readonly #isNoFocus: () => boolean;
  readonly #hideCooldownMs: number;
  readonly #hideRetryDelayMs: number;
  readonly #maxHideRetries: number;
  readonly #trayHealthIntervalMs: number;
  readonly #trayLossRestoreRetryDelayMs: number;
  readonly #maxTrayLossRestoreRetries: number;
  readonly #lowFreqRecoveryIntervalMs: number;
  readonly #dockShowTimeoutMs: number;
  readonly #now: () => number;

  #ctx: ModuleContext | undefined;
  #started = false;
  #stopped = false;
  #quitting = false;
  #runGeneration = 0;
  #dockHidden = false;
  #transitionSeq = 0;
  #opSeq = 0;
  #lastHideIntentSeq = 0;
  #externalVisibleGraceObserved = false;
  #lastDockShowCompletedAtMs: number | undefined;
  #hideRetryTimer: NodeJS.Timeout | undefined;
  #trayHealthTimer: NodeJS.Timeout | undefined;
  #trayLossRestoreTimer: NodeJS.Timeout | undefined;
  #lowFreqRecoveryTimer: NodeJS.Timeout | undefined;
  #trayUnavailableRestorePending = false;
  #trayLossRestoreAttempts = 0;
  #emergencyWindowRecovered = false;
  #visibleWindowRestoreAttempts = 0;
  #visibleWindowRestoreNextAllowedAtMs = 0;
  #activeRestore: ActiveRestoreRequest | undefined;
  readonly #unsettledTimedOutRestores = new Set<ActiveRestoreRequest>();
  #lastEmitted: DockVisibilityStateSnapshot | undefined;
  readonly #closedToHideWindows = new WeakSet<object>();
  readonly #trackedWindows = new Map<TrackableWindowLike, TrackedWindowEntry>();
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: DockVisibilityLingerxOptions = {}) {
    this.#dock = options.dock;
    this.#checkTrayAvailableOverride = options.checkTrayAvailable;
    this.#isTrayAvailableSyncOverride = options.isTrayAvailableSync;
    this.#isMainWindowVisible = options.isMainWindowVisible;
    this.#isAppHiddenOverride = options.isAppHidden;
    this.#getAllWindows = options.getAllWindows;
    this.#observeBrowserWindowCreated = options.observeBrowserWindowCreated;
    this.#observeAppActivated = options.observeAppActivated;
    this.#onEmergencyRecoverWindow = options.onEmergencyRecoverWindow;
    this.#platform = options.platform ?? process.platform;
    this.#isNoFocus =
      options.isNoFocus ?? (() => process.env.LINGER_NO_FOCUS === "1");
    this.#hideCooldownMs = Math.max(
      0,
      options.hideCooldownMs ?? DEFAULT_DOCK_HIDE_COOLDOWN_MS,
    );
    this.#hideRetryDelayMs = Math.max(
      1,
      options.hideRetryDelayMs ?? DEFAULT_DOCK_HIDE_RETRY_DELAY_MS,
    );
    this.#maxHideRetries = Math.max(
      0,
      options.maxHideRetries ?? DEFAULT_MAX_HIDE_RETRIES,
    );
    this.#trayHealthIntervalMs = Math.max(
      0,
      options.trayHealthIntervalMs ?? DEFAULT_TRAY_HEALTH_INTERVAL_MS,
    );
    this.#trayLossRestoreRetryDelayMs = Math.max(
      1,
      options.trayLossRestoreRetryDelayMs ??
        DEFAULT_TRAY_LOSS_RESTORE_RETRY_DELAY_MS,
    );
    this.#maxTrayLossRestoreRetries = Math.max(
      0,
      options.maxTrayLossRestoreRetries ??
        DEFAULT_MAX_TRAY_LOSS_RESTORE_RETRIES,
    );
    this.#lowFreqRecoveryIntervalMs = Math.max(
      0,
      options.lowFreqRecoveryIntervalMs ??
        DEFAULT_LOW_FREQ_RECOVERY_INTERVAL_MS,
    );
    this.#dockShowTimeoutMs = Math.max(
      0,
      options.dockShowTimeoutMs ?? DEFAULT_DOCK_SHOW_TIMEOUT_MS,
    );
    this.#now = options.now ?? (() => Date.now());
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#cancelActiveRestore("stop");
    this.#ctx = ctx;
    this.#started = true;
    this.#stopped = false;
    this.#quitting = false;
    this.#runGeneration += 1;
    this.#dockHidden = false;
    this.#opSeq = 0;
    this.#lastHideIntentSeq = 0;
    this.#externalVisibleGraceObserved = false;
    this.#lastDockShowCompletedAtMs = undefined;
    this.#trayUnavailableRestorePending = false;
    this.#trayLossRestoreAttempts = 0;
    this.#emergencyWindowRecovered = false;
    this.#visibleWindowRestoreAttempts = 0;
    this.#visibleWindowRestoreNextAllowedAtMs = 0;
    this.#activeRestore = undefined;
    this.#unsettledTimedOutRestores.clear();
    this.#lastEmitted = undefined;
    this.#clearAllTimers();

    this.#unsubscribe.push(
      ctx.bus.on("setup.open", () => {
        void this.restoreDock("setup_open");
      }),
      ctx.bus.on("tray.unavailable", () => {
        this.#handleTrayLost();
      }),
    );

    if (this.#platform === "darwin") {
      if (this.#getAllWindows) {
        for (const win of this.#getAllWindows()) {
          this.trackWindow(win);
        }
      }
      if (this.#observeBrowserWindowCreated) {
        this.#unsubscribe.push(
          this.#observeBrowserWindowCreated((win) => {
            this.trackWindow(win);
          }),
        );
      }
      if (this.#observeAppActivated) {
        this.#unsubscribe.push(
          this.#observeAppActivated(() => {
            this.reconcileVisibleWindows("app_active");
          }),
        );
      }
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#started = false;
    this.#quitting = true;
    this.#runGeneration += 1;
    this.#transitionSeq += 1;
    this.#lastHideIntentSeq = 0;
    this.#externalVisibleGraceObserved = false;
    this.#unsettledTimedOutRestores.clear();
    this.#cancelActiveRestore("stop");
    this.#clearTrayRecoveryState();
    this.#clearVisibleWindowRecoveryState();
    this.#clearAllTimers();
    for (const entry of [...this.#trackedWindows.values()]) entry.cleanup();
    this.#trackedWindows.clear();
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#ctx = undefined;
  }

  prepareQuit(): void {
    this.#quitting = true;
    this.#runGeneration += 1;
    this.#transitionSeq += 1;
    this.#lastHideIntentSeq = 0;
    this.#externalVisibleGraceObserved = false;
    this.#unsettledTimedOutRestores.clear();
    this.#cancelActiveRestore("quit");
    this.#clearTrayRecoveryState();
    this.#clearVisibleWindowRecoveryState();
    this.#clearAllTimers();
  }

  snapshot(): DockVisibilityStateSnapshot {
    const supported = this.#platform === "darwin";
    if (!supported) {
      return {
        supported: false,
        hideDockOnClose: false,
        dockHidden: false,
      };
    }
    return {
      supported: true,
      hideDockOnClose: Boolean(this.#ctx?.config.get().hideDockOnClose),
      dockHidden: this.#dockHidden,
    };
  }

  async updatePreferences(
    patch: DockVisibilityPreferencesPatch,
  ): Promise<DockVisibilityStateSnapshot> {
    if (this.#platform !== "darwin") {
      return this.snapshot();
    }
    const hideDockOnClose = Boolean(patch.hideDockOnClose);
    this.#ctx?.config.update({ hideDockOnClose });
    this.#emitIfChanged();
    if (!hideDockOnClose) {
      await this.restoreDock("setting_disabled");
    }
    return this.snapshot();
  }

  /**
   * Decides whether closing the macOS main window may safely hide it into the
   * background or must keep it open because neither the menu bar tray nor the
   * Dock is confirmed available. Fast-paths synchronously to `true` whenever
   * the Dock is visible or the tray is alive outside recovery.
   */
  resolveMainWindowCloseDecision(
    closingWindow?: TrackableWindowLike,
  ): boolean | Promise<"hide" | "keep-open"> {
    if (this.#platform !== "darwin") return true;
    if (!this.#started || this.#stopped || this.#quitting) return true;
    if (this.#isNoFocus()) {
      this.#abortForNoFocus();
      return true;
    }

    if (
      closingWindow &&
      !closingWindow.isDestroyed() &&
      !this.#isAppHidden() &&
      closingWindow.isVisible()
    ) {
      this.#closedToHideWindows.delete(closingWindow);
      const tracked = this.#trackedWindows.get(closingWindow);
      if (tracked) tracked.wasEverShown = true;
    }

    if (this.#syncExternalDockVisible()) return true;

    const dockStillHidden =
      this.#dockHidden || this.#readDockVisible() === false;
    if (!dockStillHidden) return true;

    if (this.#isTrayAvailableSync() && !this.#trayUnavailableRestorePending) {
      return true;
    }

    return this.#resolveUnsafeCloseDecision(closingWindow);
  }

  /**
   * Re-synchronizes Dock visibility when the application becomes active or
   * unhides (`app.show()` / `did-become-active` / window focus). Restores the
   * Dock whenever any regular window is visible while the Dock is hidden.
   */
  reconcileVisibleWindows(reason = "app_active"): void {
    if (this.#platform !== "darwin") return;
    if (!this.#started || this.#stopped || this.#quitting) return;
    if (this.#isNoFocus()) {
      this.#abortForNoFocus();
      return;
    }

    if (this.#syncExternalDockVisible()) return;
    if (
      this.#hasAccessibleRegularWindow() &&
      (this.#dockHidden || this.#readDockVisible() === false)
    ) {
      void this.restoreDock(reason);
    }
  }

  /**
   * Attaches show/restore/ready-to-show/closed lifecycle listeners to a window
   * so regular auxiliary windows (Mobile Companion, preview-view login popups,
   * Setup) restore the Dock when shown/restored and re-evaluate hiding only
   * when the last regular window actually closes (never on minimize or
   * app-level hide).
   */
  trackWindow(window: TrackableWindowLike): void {
    if (this.#platform !== "darwin") return;
    if (this.#stopped || window.isDestroyed()) return;
    if (this.#trackedWindows.has(window)) return;
    if (typeof window.on !== "function") return;

    const wasOffscreen =
      window.webContents?.isDestroyed?.() !== true &&
      window.webContents?.isOffscreen?.() === true;
    const entry: TrackedWindowEntry = {
      wasEverShown: window.isVisible(),
      cleanup: () => {
        this.#trackedWindows.delete(window);
        const remove =
          typeof window.off === "function"
            ? window.off.bind(window)
            : typeof window.removeListener === "function"
              ? window.removeListener.bind(window)
              : undefined;
        remove?.("show", onShow);
        remove?.("restore", onRestore);
        remove?.("ready-to-show", onReadyToShow);
        remove?.("closed", onClosed);
      },
    };

    const onShow = (): void => {
      entry.wasEverShown = true;
      this.#closedToHideWindows.delete(window);
      if (!isRegularInteractiveWindow(window)) return;
      void this.restoreDock("window_show");
    };

    const onRestore = (): void => {
      entry.wasEverShown = true;
      this.#closedToHideWindows.delete(window);
      if (!isRegularInteractiveWindow(window)) return;
      void this.restoreDock("window_restore");
    };

    const onReadyToShow = (): void => {
      if (!isRegularInteractiveWindow(window)) return;
      if (!window.isVisible()) return;
      entry.wasEverShown = true;
      this.#closedToHideWindows.delete(window);
      if (this.#dockHidden || this.#readDockVisible() === false) {
        void this.restoreDock("window_ready_to_show");
      }
    };

    const onClosed = (): void => {
      const regular =
        entry.wasEverShown &&
        !wasOffscreen &&
        !transientOverlayWindows.has(window);
      entry.cleanup();
      if (!regular) return;
      if (this.#stopped || this.#quitting) return;
      const dockStillHidden =
        this.#dockHidden || this.#readDockVisible() === false;
      if (
        dockStillHidden &&
        !this.#isNoFocus() &&
        !this.#isTrayAvailableSync() &&
        !this.#hasAccessibleRegularWindow(window) &&
        !this.#hasPreservedRegularWindowWhileAppHidden(window)
      ) {
        void this.#recoverAfterLastWindowClosedWithoutTray();
        return;
      }
      if (!this.#isEnabled()) return;
      if (this.#isAppHidden()) return;
      if (!this.#hasDockPreservingRegularWindow(window)) {
        void this.handleMainWindowClosedToHide(window);
      }
    };

    window.on("show", onShow);
    window.on("restore", onRestore);
    window.on("ready-to-show", onReadyToShow);
    window.on("closed", onClosed);
    this.#trackedWindows.set(window, entry);

    if (
      entry.wasEverShown &&
      isRegularInteractiveWindow(window) &&
      (this.#dockHidden || this.#readDockVisible() === false)
    ) {
      void this.restoreDock("window_created_visible");
    }
  }

  /**
   * Called after the main window (or the last regular auxiliary window) is
   * genuinely closed. Hides the macOS Dock icon only when enabled, the app is
   * not hidden (`app.isHidden()`), no regular window remains visible or
   * minimized, and the menu bar tray is confirmed live both asynchronously and
   * synchronously right before `app.dock.hide()`.
   */
  async handleMainWindowClosedToHide(
    closingWindow?: TrackableWindowLike,
  ): Promise<boolean> {
    if (closingWindow) {
      this.#closedToHideWindows.add(closingWindow);
    }
    if (this.#platform !== "darwin") return false;
    if (this.#isNoFocus()) {
      this.#abortForNoFocus();
      return false;
    }
    if (!this.#started || this.#stopped || this.#quitting) return false;
    if (!this.#isEnabled()) return false;
    if (this.#isAppHidden()) return false;
    if (this.#hasDockPreservingRegularWindow(closingWindow)) return false;

    this.#clearHideRetryTimer();
    const seq = ++this.#transitionSeq;
    const hideOpSeq = ++this.#opSeq;
    this.#lastHideIntentSeq = hideOpSeq;
    const gen = this.#runGeneration;

    if (this.#activeRestore) {
      await this.#activeRestore.promise.catch(() => undefined);
      if (seq !== this.#transitionSeq || !this.#isActiveGeneration(gen)) {
        return false;
      }
    }

    return await this.#attemptHide(seq, gen, 0, closingWindow, hideOpSeq);
  }

  /**
   * Restores the macOS Dock icon before bringing a regular window back (menu
   * bar Open, Mobile Companion, preview popup, deep link, `activate`, setup
   * open, tray loss, or disabling the setting), while refusing to restore once
   * shutdown/quit begins and preserving `LINGER_NO_FOCUS=1` test mode.
   *
   * Awaits `app.dock.show()` completion (bounded by `dockShowTimeoutMs`) before
   * updating `dockHidden` to `false` and logging `dock_visibility.restored`; on
   * failure keeps `dockHidden: true` so subsequent calls (and tray-loss backoff
   * retries) can retry cleanly. If native `app.dock.isVisible()` is already
   * `true`, syncs state cleanly without issuing a redundant `app.dock.show()`.
   */
  restoreDock(reason: string): Promise<boolean> {
    this.#clearHideRetryTimer();
    this.#transitionSeq += 1;
    this.#lastHideIntentSeq = 0;
    this.#externalVisibleGraceObserved = false;

    if (this.#platform !== "darwin") return Promise.resolve(false);
    if (this.#isNoFocus()) {
      this.#abortForNoFocus();
      return Promise.resolve(false);
    }
    if (!this.#started || this.#quitting || this.#stopped) {
      return Promise.resolve(false);
    }

    if (this.#syncExternalDockVisible()) {
      return Promise.resolve(false);
    }

    if (this.#activeRestore) {
      return this.#activeRestore.promise;
    }

    const visibleNow = this.#readDockVisible();
    const needsShow = this.#dockHidden || visibleNow === false;
    if (!needsShow) {
      this.#clearTrayRecoveryState();
      this.#clearVisibleWindowRecoveryState();
      this.#clearWatchTimers();
      return Promise.resolve(false);
    }

    if (typeof this.#dock?.show !== "function") {
      return Promise.resolve(false);
    }

    const gen = this.#runGeneration;
    const opSeq = ++this.#opSeq;
    let pending: Promise<void> | void;
    try {
      // Invoke synchronously before returning so native `app.dock.show()`
      // starts ahead of `window.show()` on the same tick.
      pending = this.#dock.show();
    } catch (error) {
      if (!this.#isActiveGeneration(gen)) {
        return Promise.resolve(false);
      }
      this.#recordRestoreFailure(reason, error);
      return Promise.resolve(false);
    }

    if (!pending || typeof pending.then !== "function") {
      if (!this.#isActiveGeneration(gen)) {
        return Promise.resolve(false);
      }
      return Promise.resolve(this.#finalizeRestoreSuccess(reason));
    }

    let resolveOuter!: (value: boolean) => void;
    const promise = new Promise<boolean>((resolve) => {
      resolveOuter = resolve;
    });

    const clearOwnTimeout = (): void => {
      if (!req.timeoutTimer) return;
      clearTimeout(req.timeoutTimer);
      req.timeoutTimer = undefined;
    };

    const releaseIfCurrent = (): void => {
      clearOwnTimeout();
      if (this.#activeRestore === req) {
        this.#activeRestore = undefined;
      }
    };

    const finishOnce = (
      result: boolean,
      outcome?: {
        readonly timedOut?: boolean;
        readonly cancelReason?: RestoreCancelReason;
      },
    ): boolean => {
      if (req.settled) return false;
      req.settled = true;
      if (outcome?.timedOut) {
        req.timedOut = true;
      }
      if (outcome?.cancelReason) {
        req.cancelReason = outcome.cancelReason;
      }
      releaseIfCurrent();
      resolveOuter(result);
      return true;
    };

    const req: ActiveRestoreRequest = {
      gen,
      opSeq,
      reason,
      promise,
      cancel: (cancelReason) => {
        finishOnce(false, { cancelReason });
      },
      timeoutTimer: undefined,
      settled: false,
      timedOut: false,
      cancelReason: undefined,
    };

    this.#activeRestore = req;

    if (this.#dockShowTimeoutMs > 0) {
      req.timeoutTimer = setTimeout(() => {
        req.timeoutTimer = undefined;
        if (req.settled) return;
        if (this.#isNoFocus()) {
          finishOnce(false, { cancelReason: "no_focus" });
          this.#abortForNoFocus();
          return;
        }
        if (!this.#isActiveGeneration(gen)) {
          finishOnce(false, {
            cancelReason: this.#stopped ? "stop" : "quit",
          });
          return;
        }
        if (this.#syncExternalDockVisible()) {
          return;
        }
        req.settled = true;
        req.timedOut = true;
        this.#unsettledTimedOutRestores.add(req);
        releaseIfCurrent();
        this.#recordRestoreFailure(
          reason,
          new Error(`dock.show timed out after ${this.#dockShowTimeoutMs}ms`),
          { timedOut: true },
        );
        resolveOuter(false);
      }, this.#dockShowTimeoutMs);
      req.timeoutTimer.unref?.();
    }

    pending.then(
      () => {
        this.#unsettledTimedOutRestores.delete(req);
        if (req.settled) {
          this.#handleLateRestoreResolution(req);
          return;
        }
        if (this.#isNoFocus()) {
          finishOnce(false, { cancelReason: "no_focus" });
          this.#abortForNoFocus();
          return;
        }
        if (!this.#isActiveGeneration(gen)) {
          finishOnce(false, {
            cancelReason: this.#stopped ? "stop" : "quit",
          });
          return;
        }
        req.settled = true;
        releaseIfCurrent();
        resolveOuter(this.#finalizeRestoreSuccess(reason));
      },
      (error: unknown) => {
        this.#unsettledTimedOutRestores.delete(req);
        if (req.settled) return;
        if (this.#isNoFocus()) {
          finishOnce(false, { cancelReason: "no_focus" });
          this.#abortForNoFocus();
          return;
        }
        if (!this.#isActiveGeneration(gen)) {
          finishOnce(false, {
            cancelReason: this.#stopped ? "stop" : "quit",
          });
          return;
        }
        req.settled = true;
        releaseIfCurrent();
        this.#recordRestoreFailure(reason, error);
        resolveOuter(false);
      },
    );

    return promise;
  }

  #handleLateRestoreResolution(req: ActiveRestoreRequest): void {
    if (!req.timedOut) return;
    if (!this.#isActiveGeneration(req.gen)) return;
    if (this.#isNoFocus()) {
      this.#abortForNoFocus();
      return;
    }

    const visibleNow = this.#readDockVisible();
    if (visibleNow === false) {
      return;
    }

    const hadActiveRestore = this.#activeRestore !== undefined;
    const wasHidden = this.#dockHidden;
    const supersededHideIntentSeq = this.#lastHideIntentSeq;

    // If an earlier confirmed external restore already synced the Dock to
    // visible (with no newer active restore), never let an older timed-out
    // request's settlement re-hide the Dock or overwrite state.
    if (!wasHidden && !hadActiveRestore) {
      return;
    }

    const shouldRehide =
      wasHidden &&
      !hadActiveRestore &&
      supersededHideIntentSeq > req.opSeq &&
      this.#isEnabled() &&
      !this.#isAppHidden() &&
      !this.#hasDockPreservingRegularWindow() &&
      this.#isTrayAvailableSync();

    // Native `app.dock.show()` completed late: record the completion timestamp
    // so any subsequent hide respects macOS's 1 s native `DockHide` cooldown,
    // and truthfully reflect the now-visible Dock before evaluating re-hide.
    this.#lastDockShowCompletedAtMs = this.#now();
    this.#dockHidden = false;
    this.#externalVisibleGraceObserved = false;
    this.#cancelActiveRestore("external_visible");
    this.#clearTrayRecoveryState();
    this.#clearVisibleWindowRecoveryState();
    this.#clearWatchTimers();
    if (wasHidden) {
      this.#emitIfChanged();
    }

    // Only re-hide when THIS timed-out module `dock.show()` transitioned the
    // Dock from hidden to visible while superseded by a newer valid
    // window-close hide intent (with no newer restore or confirmed external
    // restore) and every hide guardrail still holds.
    if (shouldRehide) {
      this.#clearHideRetryTimer();
      const seq = ++this.#transitionSeq;
      void this.#attemptHide(
        seq,
        req.gen,
        0,
        undefined,
        supersededHideIntentSeq,
      );
    }
  }

  async #resolveUnsafeCloseDecision(
    closingWindow?: TrackableWindowLike,
  ): Promise<"hide" | "keep-open"> {
    const gen = this.#runGeneration;
    if (!this.#isActiveGeneration(gen)) {
      return "hide";
    }
    if (this.#isNoFocus()) {
      this.#abortForNoFocus();
      return "hide";
    }

    const trayAvailable =
      (await this.#checkTrayAvailable()) && this.#isTrayAvailableSync();
    if (!this.#isActiveGeneration(gen)) return "hide";
    if (this.#isNoFocus()) {
      this.#abortForNoFocus();
      return "hide";
    }
    if (trayAvailable) return "hide";

    if (this.#syncExternalDockVisible()) return "hide";

    const restored = await this.restoreDock("close_guard");
    if (!this.#isActiveGeneration(gen)) return "hide";
    if (this.#isNoFocus()) {
      this.#abortForNoFocus();
      return "hide";
    }

    if (
      restored ||
      this.#syncExternalDockVisible() ||
      (!this.#dockHidden && this.#readDockVisible() !== false)
    ) {
      return "hide";
    }

    const trayRechecked =
      (await this.#checkTrayAvailable()) && this.#isTrayAvailableSync();
    if (!this.#isActiveGeneration(gen)) return "hide";
    if (this.#isNoFocus()) {
      this.#abortForNoFocus();
      return "hide";
    }
    if (trayRechecked) return "hide";

    if (this.#hasAccessibleRegularWindow(closingWindow)) {
      this.#ensureRecoveryWatch();
      return "hide";
    }

    if (closingWindow) {
      this.#closedToHideWindows.delete(closingWindow);
      const tracked = this.#trackedWindows.get(closingWindow);
      if (tracked) tracked.wasEverShown = true;
    }
    this.#ctx?.log.warn("dock_visibility.close_blocked_no_entry_point", {});
    this.#ensureRecoveryWatch();
    return "keep-open";
  }

  async #recoverAfterLastWindowClosedWithoutTray(): Promise<void> {
    const gen = this.#runGeneration;
    if (!this.#isActiveGeneration(gen)) return;
    if (this.#isNoFocus()) {
      this.#abortForNoFocus();
      return;
    }
    if (this.#syncExternalDockVisible()) return;
    const restored = await this.restoreDock(
      "last_window_closed_tray_unavailable",
    );
    if (!this.#isActiveGeneration(gen) || restored) return;
    if (this.#isNoFocus()) {
      this.#abortForNoFocus();
      return;
    }
    if (this.#syncExternalDockVisible()) return;
    if (
      (this.#dockHidden || this.#readDockVisible() === false) &&
      !this.#isTrayAvailableSync() &&
      !this.#hasAccessibleRegularWindow() &&
      !this.#hasPreservedRegularWindowWhileAppHidden()
    ) {
      this.#triggerEmergencyWindowRecovery();
      this.#ensureRecoveryWatch();
    }
  }

  async #attemptHide(
    seq: number,
    gen: number,
    attempt: number,
    closingWindow?: TrackableWindowLike,
    hideOpSeq?: number,
  ): Promise<boolean> {
    const clearHideIntentIfOwned = (): void => {
      if (hideOpSeq !== undefined && this.#lastHideIntentSeq === hideOpSeq) {
        this.#lastHideIntentSeq = 0;
      }
    };

    if (this.#isNoFocus()) {
      clearHideIntentIfOwned();
      this.#abortForNoFocus();
      return false;
    }
    if (
      seq !== this.#transitionSeq ||
      !this.#isActiveGeneration(gen) ||
      !this.#isEnabled() ||
      this.#isAppHidden()
    ) {
      clearHideIntentIfOwned();
      return false;
    }

    if (this.#hasDockPreservingRegularWindow(closingWindow)) {
      clearHideIntentIfOwned();
      return false;
    }

    const trayAvailable = await this.#checkTrayAvailable();

    if (this.#isNoFocus()) {
      clearHideIntentIfOwned();
      this.#abortForNoFocus();
      return false;
    }
    if (
      seq !== this.#transitionSeq ||
      !this.#isActiveGeneration(gen) ||
      !this.#isEnabled() ||
      this.#isAppHidden()
    ) {
      clearHideIntentIfOwned();
      return false;
    }

    if (this.#hasDockPreservingRegularWindow(closingWindow)) {
      clearHideIntentIfOwned();
      return false;
    }

    if (!trayAvailable || !this.#isTrayAvailableSync()) {
      clearHideIntentIfOwned();
      this.#ctx?.log.warn("dock_visibility.hide_skipped_tray_unavailable", {});
      return false;
    }

    if (typeof this.#dock?.hide !== "function") {
      clearHideIntentIfOwned();
      return false;
    }

    try {
      this.#dock.hide();
    } catch (error) {
      clearHideIntentIfOwned();
      this.#ctx?.log.warn("dock_visibility.hide_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }

    const visibleAfterHide = this.#readDockVisible();
    if (visibleAfterHide === true) {
      // macOS / Electron ignored `dock.hide()` during the 1 s post-show
      // cooldown window. Keep `dockHidden: false` and retry once cooldown
      // expires, re-validating every guardrail before retrying.
      if (attempt < this.#maxHideRetries) {
        const delayMs = this.#computeHideRetryDelayMs();
        this.#scheduleHideRetry(seq, gen, attempt + 1, delayMs, hideOpSeq);
      } else {
        clearHideIntentIfOwned();
        this.#ctx?.log.warn("dock_visibility.hide_not_applied", {
          attempts: attempt + 1,
        });
      }
      return false;
    }

    // Re-check synchronous tray liveness right after hiding in case the tray
    // vanished on the same call stack.
    if (!this.#isTrayAvailableSync()) {
      clearHideIntentIfOwned();
      this.#dockHidden = true;
      this.#handleTrayLost();
      return false;
    }

    this.#dockHidden = true;
    this.#externalVisibleGraceObserved = false;
    if (hideOpSeq !== undefined) {
      this.#lastHideIntentSeq = hideOpSeq;
    }
    this.#clearTrayRecoveryState();
    this.#clearVisibleWindowRecoveryState();
    this.#clearLowFreqRecoveryTimer();
    this.#ensureTrayHealthWatch();
    this.#ctx?.log.info("dock_visibility.hidden", {});
    this.#emitIfChanged();
    return true;
  }

  #computeHideRetryDelayMs(): number {
    if (this.#lastDockShowCompletedAtMs === undefined) {
      return this.#hideRetryDelayMs;
    }
    const elapsed = Math.max(0, this.#now() - this.#lastDockShowCompletedAtMs);
    const remaining = Math.max(0, this.#hideCooldownMs - elapsed);
    return remaining > 0
      ? Math.max(this.#hideRetryDelayMs, remaining)
      : this.#hideRetryDelayMs;
  }

  #scheduleHideRetry(
    seq: number,
    gen: number,
    nextAttempt: number,
    delayMs: number,
    hideOpSeq?: number,
  ): void {
    this.#clearHideRetryTimer();
    this.#hideRetryTimer = setTimeout(() => {
      this.#hideRetryTimer = undefined;
      if (seq !== this.#transitionSeq || !this.#isActiveGeneration(gen)) {
        return;
      }
      void this.#attemptHide(seq, gen, nextAttempt, undefined, hideOpSeq);
    }, delayMs);
    this.#hideRetryTimer.unref?.();
  }

  #finalizeRestoreSuccess(reason: string): boolean {
    this.#lastDockShowCompletedAtMs = this.#now();
    if (this.#readDockVisible() === false) {
      this.#ctx?.log.warn("dock_visibility.show_not_applied", { reason });
      this.#maybeScheduleRecoveryAfterFailure(reason);
      return false;
    }
    this.#dockHidden = false;
    this.#clearTrayRecoveryState();
    this.#clearVisibleWindowRecoveryState();
    this.#clearWatchTimers();
    this.#ctx?.log.info("dock_visibility.restored", { reason });
    this.#emitIfChanged();
    return true;
  }

  #recordRestoreFailure(
    reason: string,
    error: unknown,
    options: { readonly timedOut?: boolean } = {},
  ): void {
    this.#ctx?.log.warn("dock_visibility.show_failed", {
      reason,
      error: error instanceof Error ? error.message : String(error),
    });
    if (this.#syncExternalDockVisible()) {
      return;
    }
    if (this.#readDockVisible() === false) {
      this.#dockHidden = true;
      this.#emitIfChanged();
    }
    this.#maybeScheduleRecoveryAfterFailure(reason, options);
  }

  #maybeScheduleRecoveryAfterFailure(
    reason: string,
    options: { readonly timedOut?: boolean } = {},
  ): void {
    if (this.#isNoFocus()) {
      this.#abortForNoFocus();
      return;
    }
    if (!this.#started || this.#stopped || this.#quitting) {
      this.#clearTrayRecoveryState();
      this.#clearVisibleWindowRecoveryState();
      this.#clearWatchTimers();
      return;
    }
    if (this.#syncExternalDockVisible()) {
      return;
    }
    const stillHidden = this.#dockHidden || this.#readDockVisible() === false;
    if (!stillHidden) {
      this.#clearTrayRecoveryState();
      this.#clearVisibleWindowRecoveryState();
      this.#clearWatchTimers();
      return;
    }

    const trayLost =
      reason === "tray_unavailable" ||
      reason === "tray_unavailable_low_freq" ||
      reason === "close_guard" ||
      reason === "last_window_closed_tray_unavailable" ||
      this.#trayUnavailableRestorePending ||
      !this.#isTrayAvailableSync();

    if (!trayLost) {
      this.#ensureTrayHealthWatch();
      if (
        reason === "visible_window_reconcile" ||
        this.#hasAccessibleRegularWindow()
      ) {
        const attemptIndex = this.#visibleWindowRestoreAttempts;
        this.#visibleWindowRestoreAttempts += 1;
        const delayMs =
          attemptIndex < this.#maxTrayLossRestoreRetries
            ? Math.min(
                DEFAULT_TRAY_LOSS_RESTORE_MAX_DELAY_MS,
                this.#trayLossRestoreRetryDelayMs *
                  2 ** Math.min(attemptIndex, 4),
              )
            : Math.max(
                DEFAULT_TRAY_LOSS_RESTORE_MAX_DELAY_MS,
                this.#lowFreqRecoveryIntervalMs,
              );
        this.#visibleWindowRestoreNextAllowedAtMs = this.#now() + delayMs;
      }
      return;
    }

    this.#trayUnavailableRestorePending = true;

    // A hung `dock.show()` must not block emergency window recovery for >13 s:
    // reveal the emergency window right away on timeout while keeping recovery
    // watches active so the Dock can still recover later.
    if (
      options.timedOut &&
      !this.#emergencyWindowRecovered &&
      !this.#hasAccessibleRegularWindow() &&
      !this.#hasPreservedRegularWindowWhileAppHidden()
    ) {
      this.#triggerEmergencyWindowRecovery();
    }

    if (
      reason !== "tray_unavailable_low_freq" &&
      this.#trayLossRestoreAttempts < this.#maxTrayLossRestoreRetries
    ) {
      this.#ensureTrayHealthWatch();
      const attemptIndex = this.#trayLossRestoreAttempts;
      this.#trayLossRestoreAttempts += 1;
      const delayMs = Math.min(
        DEFAULT_TRAY_LOSS_RESTORE_MAX_DELAY_MS,
        this.#trayLossRestoreRetryDelayMs * 2 ** Math.min(attemptIndex, 4),
      );
      this.#scheduleTrayLossRestoreRetry(delayMs);
      return;
    }

    // High-frequency backoff is exhausted: ensure a visible emergency window
    // exists once (without focus-stealing loops) and switch to controlled
    // low-frequency verification until Dock recovers, tray recovers, or quit.
    if (
      !this.#emergencyWindowRecovered &&
      !this.#hasAccessibleRegularWindow() &&
      !this.#hasPreservedRegularWindowWhileAppHidden()
    ) {
      this.#triggerEmergencyWindowRecovery();
    }
    this.#ensureLowFreqRecoveryWatch();
  }

  #triggerEmergencyWindowRecovery(): void {
    if (!this.#onEmergencyRecoverWindow) return;
    if (
      !this.#started ||
      this.#stopped ||
      this.#quitting ||
      this.#isNoFocus()
    ) {
      return;
    }
    this.#emergencyWindowRecovered = true;
    this.#ctx?.log.warn("dock_visibility.emergency_window_recovery", {
      attempts: this.#trayLossRestoreAttempts,
    });
    try {
      this.#onEmergencyRecoverWindow();
    } catch {
      // Best-effort last-resort window recovery.
    }
    this.#syncVisibleWindowTracking();
  }

  #scheduleTrayLossRestoreRetry(delayMs: number): void {
    this.#clearTrayLossRestoreTimer();
    this.#trayLossRestoreTimer = setTimeout(() => {
      this.#trayLossRestoreTimer = undefined;
      if (this.#isNoFocus()) {
        this.#abortForNoFocus();
        return;
      }
      if (!this.#started || this.#stopped || this.#quitting) {
        this.#cancelActiveRestore(this.#stopped ? "stop" : "quit");
        this.#clearTrayRecoveryState();
        this.#clearWatchTimers();
        return;
      }
      if (this.#syncExternalDockVisible()) {
        return;
      }
      if (!this.#dockHidden && this.#readDockVisible() !== false) {
        this.#clearTrayRecoveryState();
        this.#clearWatchTimers();
        return;
      }
      if (this.#isTrayAvailableSync()) {
        this.#clearTrayRecoveryState();
        return;
      }
      void this.restoreDock("tray_unavailable");
    }, delayMs);
    this.#trayLossRestoreTimer.unref?.();
  }

  #handleTrayLost(): void {
    this.#clearHideRetryTimer();
    this.#transitionSeq += 1;
    if (this.#isNoFocus()) {
      this.#abortForNoFocus();
      return;
    }
    if (!this.#started || this.#stopped || this.#quitting) {
      this.#clearTrayRecoveryState();
      this.#clearWatchTimers();
      return;
    }
    if (this.#syncExternalDockVisible()) {
      return;
    }
    if (this.#dockHidden || this.#readDockVisible() === false) {
      this.#trayUnavailableRestorePending = true;
      this.#ensureTrayHealthWatch();
      this.#ctx?.log.warn("dock_visibility.tray_lost_restoring_dock", {});
      void this.restoreDock("tray_unavailable");
    }
  }

  #syncExternalDockVisible(): boolean {
    if (this.#readDockVisible() !== true) return false;
    const wasHidden = this.#dockHidden;
    this.#dockHidden = false;
    this.#externalVisibleGraceObserved = false;
    this.#lastHideIntentSeq = 0;
    this.#cancelActiveRestore("external_visible");
    this.#clearTrayRecoveryState();
    this.#clearVisibleWindowRecoveryState();
    this.#clearWatchTimers();
    if (wasHidden) {
      this.#emitIfChanged();
    }
    return true;
  }

  #shouldDeferExternalVisibleSyncForTimedOutRestore(): boolean {
    if (this.#activeRestore) return false;
    if (this.#unsettledTimedOutRestores.size === 0) return false;
    let hasSuperseded = false;
    for (const req of this.#unsettledTimedOutRestores) {
      if (
        this.#isActiveGeneration(req.gen) &&
        this.#lastHideIntentSeq > req.opSeq
      ) {
        hasSuperseded = true;
        break;
      }
    }
    if (!hasSuperseded) return false;
    return (
      this.#isEnabled() &&
      !this.#isAppHidden() &&
      !this.#hasDockPreservingRegularWindow() &&
      this.#isTrayAvailableSync()
    );
  }

  #ensureTrayHealthWatch(): void {
    if (this.#trayHealthTimer || this.#trayHealthIntervalMs <= 0) return;
    if (
      !this.#started ||
      this.#stopped ||
      this.#quitting ||
      this.#isNoFocus()
    ) {
      return;
    }
    this.#trayHealthTimer = setInterval(() => {
      if (this.#isNoFocus()) {
        this.#abortForNoFocus();
        return;
      }
      if (!this.#started || this.#stopped || this.#quitting) {
        this.#cancelActiveRestore(this.#stopped ? "stop" : "quit");
        this.#clearTrayRecoveryState();
        this.#clearVisibleWindowRecoveryState();
        this.#clearWatchTimers();
        return;
      }
      if (this.#readDockVisible() === true) {
        // When an unsettled timed-out module `dock.show()` is superseded by a
        // newer close intent, defer external-sync confirmation by one poll tick
        // so a JS Promise callback lagging behind its own native effect is not
        // mistaken for an independent external restore; if it still has not
        // settled on the next tick, confirm external restore and invalidate the
        // old hide intent.
        if (
          this.#dockHidden &&
          !this.#externalVisibleGraceObserved &&
          this.#shouldDeferExternalVisibleSyncForTimedOutRestore()
        ) {
          this.#externalVisibleGraceObserved = true;
          return;
        }
        if (this.#syncExternalDockVisible()) {
          return;
        }
      } else {
        this.#externalVisibleGraceObserved = false;
      }
      if (!this.#dockHidden && this.#readDockVisible() !== false) {
        this.#clearTrayRecoveryState();
        this.#clearVisibleWindowRecoveryState();
        this.#clearWatchTimers();
        return;
      }
      if (!this.#isTrayAvailableSync()) {
        // Keep recovery alive until Dock is actually confirmed visible so a
        // delayed rejection or timeout of `dock.show()` never orphans recovery.
        if (this.#activeRestore || this.#trayLossRestoreTimer) {
          return;
        }
        if (this.#trayLossRestoreAttempts < this.#maxTrayLossRestoreRetries) {
          this.#handleTrayLost();
        } else {
          if (
            !this.#emergencyWindowRecovered &&
            !this.#hasAccessibleRegularWindow() &&
            !this.#hasPreservedRegularWindowWhileAppHidden()
          ) {
            this.#triggerEmergencyWindowRecovery();
          }
          this.#ensureLowFreqRecoveryWatch();
        }
        return;
      }
      // Tray is alive, but check whether a regular interactive window became
      // visible without firing `show`/`focus` (e.g. `app.show()` or fast popup)
      // and reconcile Dock visibility with single-flight backoff.
      if (
        !this.#activeRestore &&
        this.#hasAccessibleRegularWindow() &&
        this.#now() >= this.#visibleWindowRestoreNextAllowedAtMs
      ) {
        void this.restoreDock("visible_window_reconcile");
      }
    }, this.#trayHealthIntervalMs);
    this.#trayHealthTimer.unref?.();
  }

  #ensureRecoveryWatch(): void {
    if (
      this.#trayLossRestoreAttempts >= this.#maxTrayLossRestoreRetries &&
      !this.#trayLossRestoreTimer
    ) {
      this.#ensureLowFreqRecoveryWatch();
      return;
    }
    this.#ensureTrayHealthWatch();
  }

  #ensureLowFreqRecoveryWatch(): void {
    this.#clearTrayHealthTimer();
    if (
      this.#lowFreqRecoveryTimer ||
      this.#lowFreqRecoveryIntervalMs <= 0 ||
      !this.#started ||
      this.#stopped ||
      this.#quitting ||
      this.#isNoFocus()
    ) {
      return;
    }
    this.#lowFreqRecoveryTimer = setInterval(() => {
      if (this.#isNoFocus()) {
        this.#abortForNoFocus();
        return;
      }
      if (!this.#started || this.#stopped || this.#quitting) {
        this.#cancelActiveRestore(this.#stopped ? "stop" : "quit");
        this.#clearTrayRecoveryState();
        this.#clearVisibleWindowRecoveryState();
        this.#clearWatchTimers();
        return;
      }
      if (this.#syncExternalDockVisible()) {
        return;
      }
      if (!this.#dockHidden && this.#readDockVisible() !== false) {
        this.#clearTrayRecoveryState();
        this.#clearVisibleWindowRecoveryState();
        this.#clearWatchTimers();
        return;
      }
      if (this.#isTrayAvailableSync()) {
        this.#clearTrayRecoveryState();
        this.#clearLowFreqRecoveryTimer();
        this.#ensureTrayHealthWatch();
        return;
      }
      if (this.#activeRestore) {
        return;
      }
      void this.restoreDock("tray_unavailable_low_freq").then((restored) => {
        if (this.#isNoFocus()) {
          this.#abortForNoFocus();
          return;
        }
        if (restored || !this.#started || this.#stopped || this.#quitting) {
          return;
        }
        if (this.#syncExternalDockVisible()) return;
        if (
          (this.#dockHidden || this.#readDockVisible() === false) &&
          !this.#isTrayAvailableSync() &&
          !this.#hasAccessibleRegularWindow() &&
          !this.#hasPreservedRegularWindowWhileAppHidden()
        ) {
          this.#triggerEmergencyWindowRecovery();
        }
      });
    }, this.#lowFreqRecoveryIntervalMs);
    this.#lowFreqRecoveryTimer.unref?.();
  }

  #isActiveGeneration(gen: number): boolean {
    return (
      this.#started &&
      !this.#stopped &&
      !this.#quitting &&
      gen === this.#runGeneration
    );
  }

  #cancelActiveRestore(reason: RestoreCancelReason): void {
    const active = this.#activeRestore;
    if (!active) return;
    active.cancel(reason);
  }

  #abortForNoFocus(): void {
    this.#externalVisibleGraceObserved = false;
    this.#cancelActiveRestore("no_focus");
    this.#clearHideRetryTimer();
    this.#clearTrayRecoveryState();
    this.#clearVisibleWindowRecoveryState();
    this.#clearWatchTimers();
  }

  #clearTrayRecoveryState(): void {
    this.#trayUnavailableRestorePending = false;
    this.#trayLossRestoreAttempts = 0;
    this.#emergencyWindowRecovered = false;
    this.#clearTrayLossRestoreTimer();
  }

  #clearVisibleWindowRecoveryState(): void {
    this.#visibleWindowRestoreAttempts = 0;
    this.#visibleWindowRestoreNextAllowedAtMs = 0;
  }

  #clearWatchTimers(): void {
    this.#clearTrayHealthTimer();
    this.#clearLowFreqRecoveryTimer();
  }

  #clearAllTimers(): void {
    this.#clearHideRetryTimer();
    this.#clearTrayHealthTimer();
    this.#clearTrayLossRestoreTimer();
    this.#clearLowFreqRecoveryTimer();
  }

  #clearHideRetryTimer(): void {
    if (!this.#hideRetryTimer) return;
    clearTimeout(this.#hideRetryTimer);
    this.#hideRetryTimer = undefined;
  }

  #clearTrayHealthTimer(): void {
    if (!this.#trayHealthTimer) return;
    clearInterval(this.#trayHealthTimer);
    this.#trayHealthTimer = undefined;
  }

  #clearTrayLossRestoreTimer(): void {
    if (!this.#trayLossRestoreTimer) return;
    clearTimeout(this.#trayLossRestoreTimer);
    this.#trayLossRestoreTimer = undefined;
  }

  #clearLowFreqRecoveryTimer(): void {
    if (!this.#lowFreqRecoveryTimer) return;
    clearInterval(this.#lowFreqRecoveryTimer);
    this.#lowFreqRecoveryTimer = undefined;
  }

  #readDockVisible(): boolean | undefined {
    if (typeof this.#dock?.isVisible !== "function") return undefined;
    try {
      const value = this.#dock.isVisible();
      return typeof value === "boolean" ? value : undefined;
    } catch {
      return undefined;
    }
  }

  #isAppHidden(): boolean {
    if (this.#platform !== "darwin") return false;
    try {
      return this.#isAppHiddenOverride?.() === true;
    } catch {
      return false;
    }
  }

  /**
   * Decides whether normal window close must preserve the Dock (skip hiding).
   * Counts minimized regular windows and `app.isHidden()` (`Cmd+H`) as keeping
   * the Dock visible so minimizing or app-level hiding never hides the Dock.
   */
  #hasDockPreservingRegularWindow(
    excludeWindow?: TrackableWindowLike,
  ): boolean {
    if (this.#isAppHidden()) {
      return true;
    }
    if (this.#getAllWindows) {
      try {
        for (const win of this.#getAllWindows()) {
          if (win === excludeWindow) continue;
          if (!isRegularInteractiveWindow(win)) continue;
          if (win.isVisible()) {
            this.#closedToHideWindows.delete(win);
            const tracked = this.#trackedWindows.get(win);
            if (tracked) tracked.wasEverShown = true;
            return true;
          }
          if (win.isMinimized?.() === true) {
            return true;
          }
        }
        return false;
      } catch {
        // Fall through to main-window visibility check on error.
      }
    }
    return this.#isMainWindowVisible?.() === true;
  }

  /**
   * Strict entry-point check for last-window close protection and visible
   * window reconciliation: requires an actually visible, non-minimized regular
   * interactive window (excluding `excludeWindow`) while the app is not hidden.
   */
  #hasAccessibleRegularWindow(excludeWindow?: TrackableWindowLike): boolean {
    if (this.#isAppHidden()) return false;
    if (this.#getAllWindows) {
      try {
        for (const win of this.#getAllWindows()) {
          if (win === excludeWindow) continue;
          if (!isRegularInteractiveWindow(win)) continue;
          if (win.isMinimized?.() === true) continue;
          if (win.isVisible()) {
            this.#closedToHideWindows.delete(win);
            const tracked = this.#trackedWindows.get(win);
            if (tracked) tracked.wasEverShown = true;
            return true;
          }
        }
        return false;
      } catch {
        if (excludeWindow !== undefined) return false;
      }
    }
    if (excludeWindow !== undefined) return false;
    return this.#isMainWindowVisible?.() === true;
  }

  /**
   * While the user intentionally hid the app via `app.hide()` (`Cmd+H`),
   * checks whether an unclosed, non-minimized regular window remains preserved
   * inside the hidden app so background recovery watches do not steal focus.
   */
  #hasPreservedRegularWindowWhileAppHidden(
    excludeWindow?: TrackableWindowLike,
  ): boolean {
    if (!this.#isAppHidden()) return false;
    if (this.#getAllWindows) {
      try {
        for (const win of this.#getAllWindows()) {
          if (win === excludeWindow) continue;
          if (!isRegularInteractiveWindow(win)) continue;
          if (win.isMinimized?.() === true) continue;
          if (!this.#closedToHideWindows.has(win)) {
            const tracked = this.#trackedWindows.get(win);
            if (!tracked || tracked.wasEverShown) {
              return true;
            }
          }
        }
        return false;
      } catch {
        return false;
      }
    }
    return excludeWindow === undefined && this.#emergencyWindowRecovered;
  }

  #syncVisibleWindowTracking(): void {
    if (this.#isAppHidden() || !this.#getAllWindows) return;
    try {
      for (const win of this.#getAllWindows()) {
        if (!isRegularInteractiveWindow(win)) continue;
        if (win.isMinimized?.() === true) continue;
        if (win.isVisible()) {
          this.#closedToHideWindows.delete(win);
          const tracked = this.#trackedWindows.get(win);
          if (tracked) tracked.wasEverShown = true;
        }
      }
    } catch {
      // Best-effort tracking sync.
    }
  }

  #isEnabled(): boolean {
    return Boolean(this.#ctx?.config.get().hideDockOnClose);
  }

  async #checkTrayAvailable(): Promise<boolean> {
    try {
      if (this.#checkTrayAvailableOverride) {
        return (await this.#checkTrayAvailableOverride()) === true;
      }
      const tray = this.#optional<TrayAvailabilityModule>("Tray");
      if (!tray || typeof tray.checkAvailable !== "function") {
        return false;
      }
      return (await tray.checkAvailable()) === true;
    } catch (error) {
      this.#ctx?.log.warn("dock_visibility.tray_check_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  #isTrayAvailableSync(): boolean {
    try {
      if (this.#isTrayAvailableSyncOverride) {
        return this.#isTrayAvailableSyncOverride() === true;
      }
      const tray = this.#optional<TrayAvailabilityModule>("Tray");
      if (tray && typeof tray.isAvailableSync === "function") {
        return tray.isAvailableSync() === true;
      }
      // If only an async `checkTrayAvailable` override was injected (e.g.
      // isolated unit tests without a Tray module), rely on that result.
      return this.#checkTrayAvailableOverride !== undefined;
    } catch {
      return false;
    }
  }

  #optional<T extends Module>(name: string): T | undefined {
    try {
      return this.#ctx?.get<T>(name);
    } catch {
      return undefined;
    }
  }

  #emitIfChanged(): void {
    const next = this.snapshot();
    if (sameSnapshot(this.#lastEmitted, next)) return;
    this.#lastEmitted = next;
    this.#ctx?.bus.emit("dock-visibility.changed", next);
  }
}

function fallbackDockVisibilitySnapshot(
  ctx: ModuleContext,
  platform: NodeJS.Platform = process.platform,
): DockVisibilityStateSnapshot {
  const supported = platform === "darwin";
  return {
    supported,
    hideDockOnClose: supported
      ? Boolean(ctx.config.get().hideDockOnClose ?? DEFAULT_HIDE_DOCK_ON_CLOSE)
      : false,
    dockHidden: false,
  };
}

export interface DockVisibilityIpcOptions {
  readonly ctx: ModuleContext;
  readonly dockVisibility: DockVisibilityLingerxModule | undefined;
  readonly handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void;
  readonly sendToWindow: (channel: string, payload: unknown) => void;
  readonly rejectForbiddenKeys: (value: unknown) => unknown;
  readonly platform?: NodeJS.Platform;
}

export function registerDockVisibilityIpc(
  options: DockVisibilityIpcOptions,
): () => void {
  const {
    ctx,
    dockVisibility,
    handleMainFrame,
    sendToWindow,
    rejectForbiddenKeys,
    platform = process.platform,
  } = options;

  const readSnapshot = (): DockVisibilityStateSnapshot =>
    dockVisibility
      ? dockVisibility.snapshot()
      : fallbackDockVisibilitySnapshot(ctx, platform);

  handleMainFrame(DOCK_VISIBILITY_IPC.dockVisibilityGetState, () =>
    readSnapshot(),
  );

  handleMainFrame(DOCK_VISIBILITY_IPC.dockVisibilityUpdate, (rawPatch) => {
    const parsed = dockVisibilityPatchInput.parse(
      rejectForbiddenKeys(rawPatch),
    );
    if (dockVisibility) {
      return dockVisibility.updatePreferences(parsed);
    }
    if (platform !== "darwin") {
      return fallbackDockVisibilitySnapshot(ctx, platform);
    }
    ctx.config.update({ hideDockOnClose: parsed.hideDockOnClose });
    const next = fallbackDockVisibilitySnapshot(ctx, platform);
    sendToWindow(DOCK_VISIBILITY_IPC.dockVisibilityStateEvent, next);
    return next;
  });

  const offBus = ctx.bus.on("dock-visibility.changed", (state) => {
    sendToWindow(DOCK_VISIBILITY_IPC.dockVisibilityStateEvent, state);
  });

  return () => {
    offBus();
  };
}
