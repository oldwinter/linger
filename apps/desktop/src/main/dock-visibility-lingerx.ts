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
  readonly getAllWindows?: () => readonly TrackableWindowLike[];
  readonly observeBrowserWindowCreated?: (
    listener: (window: TrackableWindowLike) => void,
  ) => () => void;
  readonly platform?: NodeJS.Platform;
  readonly isNoFocus?: () => boolean;
  readonly hideCooldownMs?: number;
  readonly hideRetryDelayMs?: number;
  readonly maxHideRetries?: number;
  readonly trayHealthIntervalMs?: number;
  readonly now?: () => number;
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
 * overlays so auxiliary regular windows keep the Dock visible while open.
 */
export function isRegularInteractiveWindow(
  window: TrackableWindowLike,
): boolean {
  if (window.isDestroyed()) return false;
  if (transientOverlayWindows.has(window)) return false;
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
 * - Monitors tray loss (`tray.unavailable` bus event plus a lightweight
 *   liveness watch while Dock is hidden) and immediately restores the Dock on
 *   any unexpected tray destruction while not quitting.
 * - Verifies `app.dock.isVisible()` after `app.dock.hide()` and retries once
 *   past macOS/Electron's 1 s native `DockHide` cooldown instead of reporting
 *   a false `dockHidden: true`.
 * - Keeps the Dock visible while any regular auxiliary window (such as Mobile
 *   Companion or preview-view login popups) remains open, and hides the Dock
 *   only when the last regular window closes/hides.
 * - Awaits `app.dock.show()` completion before reporting `dockHidden: false`
 *   or logging `dock_visibility.restored`, keeping `dockHidden: true` on
 *   failure so subsequent restore attempts can retry cleanly.
 * - Respects `LINGER_NO_FOCUS=1` automated test mode by never calling
 *   `app.dock.show()` or mutating the Dock when no-focus mode is active.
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
  readonly #getAllWindows: (() => readonly TrackableWindowLike[]) | undefined;
  readonly #observeBrowserWindowCreated:
    | ((listener: (window: TrackableWindowLike) => void) => () => void)
    | undefined;
  readonly #platform: NodeJS.Platform;
  readonly #isNoFocus: () => boolean;
  readonly #hideCooldownMs: number;
  readonly #hideRetryDelayMs: number;
  readonly #maxHideRetries: number;
  readonly #trayHealthIntervalMs: number;
  readonly #now: () => number;

  #ctx: ModuleContext | undefined;
  #started = false;
  #stopped = false;
  #quitting = false;
  #dockHidden = false;
  #transitionSeq = 0;
  #lastDockShowCompletedAtMs: number | undefined;
  #hideRetryTimer: NodeJS.Timeout | undefined;
  #trayHealthTimer: NodeJS.Timeout | undefined;
  #restoreInFlight: Promise<boolean> | undefined;
  #lastEmitted: DockVisibilityStateSnapshot | undefined;
  readonly #trackedWindows = new Map<TrackableWindowLike, () => void>();
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: DockVisibilityLingerxOptions = {}) {
    this.#dock = options.dock;
    this.#checkTrayAvailableOverride = options.checkTrayAvailable;
    this.#isTrayAvailableSyncOverride = options.isTrayAvailableSync;
    this.#isMainWindowVisible = options.isMainWindowVisible;
    this.#getAllWindows = options.getAllWindows;
    this.#observeBrowserWindowCreated = options.observeBrowserWindowCreated;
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
    this.#now = options.now ?? (() => Date.now());
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#started = true;
    this.#stopped = false;
    this.#quitting = false;
    this.#dockHidden = false;
    this.#lastDockShowCompletedAtMs = undefined;
    this.#restoreInFlight = undefined;
    this.#lastEmitted = undefined;
    this.#clearHideRetryTimer();
    this.#clearTrayHealthTimer();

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
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#started = false;
    this.#quitting = true;
    this.#transitionSeq += 1;
    this.#clearHideRetryTimer();
    this.#clearTrayHealthTimer();
    for (const detach of [...this.#trackedWindows.values()]) detach();
    this.#trackedWindows.clear();
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#ctx = undefined;
  }

  prepareQuit(): void {
    this.#quitting = true;
    this.#transitionSeq += 1;
    this.#clearHideRetryTimer();
    this.#clearTrayHealthTimer();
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
   * Attaches show/hide/closed lifecycle listeners to a window so regular
   * auxiliary windows (Mobile Companion, preview-view login popups, Setup)
   * restore the Dock when opened and re-evaluate hiding when the last regular
   * window closes.
   */
  trackWindow(window: TrackableWindowLike): void {
    if (this.#platform !== "darwin") return;
    if (this.#stopped || window.isDestroyed()) return;
    if (this.#trackedWindows.has(window)) return;
    if (typeof window.on !== "function") return;

    let wasEverShown = window.isVisible();

    const cleanup = (): void => {
      this.#trackedWindows.delete(window);
      const remove =
        typeof window.off === "function"
          ? window.off.bind(window)
          : typeof window.removeListener === "function"
            ? window.removeListener.bind(window)
            : undefined;
      remove?.("show", onShow);
      remove?.("hide", onHide);
      remove?.("closed", onClosed);
    };

    const onShow = (): void => {
      wasEverShown = true;
      if (!isRegularInteractiveWindow(window)) return;
      void this.restoreDock("window_show");
    };

    const onHide = (): void => {
      if (!wasEverShown || !isRegularInteractiveWindow(window)) return;
      if (this.#stopped || this.#quitting || !this.#isEnabled()) return;
      if (!this.#hasVisibleRegularWindow(window)) {
        void this.handleMainWindowClosedToHide(window);
      }
    };

    const onClosed = (): void => {
      const regular = wasEverShown && !transientOverlayWindows.has(window);
      cleanup();
      if (!regular) return;
      if (this.#stopped || this.#quitting || !this.#isEnabled()) return;
      if (!this.#hasVisibleRegularWindow(window)) {
        void this.handleMainWindowClosedToHide(window);
      }
    };

    window.on("show", onShow);
    window.on("hide", onHide);
    window.on("closed", onClosed);
    this.#trackedWindows.set(window, cleanup);
  }

  /**
   * Called after the main window (or the last regular auxiliary window) is
   * closed/hidden. Hides the macOS Dock icon only when enabled, no regular
   * window remains visible, and the menu bar tray is confirmed live both
   * asynchronously and synchronously right before `app.dock.hide()`.
   */
  async handleMainWindowClosedToHide(
    closingWindow?: TrackableWindowLike,
  ): Promise<boolean> {
    if (this.#platform !== "darwin") return false;
    if (this.#isNoFocus()) return false;
    if (!this.#started || this.#stopped || this.#quitting) return false;
    if (!this.#isEnabled()) return false;
    if (this.#hasVisibleRegularWindow(closingWindow)) return false;

    this.#clearHideRetryTimer();
    const seq = ++this.#transitionSeq;

    if (this.#restoreInFlight) {
      await this.#restoreInFlight.catch(() => undefined);
      if (seq !== this.#transitionSeq) return false;
    }

    return await this.#attemptHide(seq, 0, closingWindow);
  }

  /**
   * Restores the macOS Dock icon before bringing a regular window back (menu
   * bar Open, Mobile Companion, preview popup, deep link, `activate`, setup
   * open, tray loss, or disabling the setting), while preserving
   * `LINGER_NO_FOCUS=1` automated test mode.
   *
   * Awaits `app.dock.show()` completion before updating `dockHidden` to
   * `false` and logging `dock_visibility.restored`; on failure keeps
   * `dockHidden: true` so subsequent calls can retry.
   */
  restoreDock(reason: string): Promise<boolean> {
    this.#clearHideRetryTimer();
    this.#transitionSeq += 1;

    if (this.#platform !== "darwin") return Promise.resolve(false);
    if (this.#isNoFocus()) return Promise.resolve(false);

    if (this.#restoreInFlight) {
      return this.#restoreInFlight;
    }

    const visibleNow = this.#readDockVisible();
    const needsShow = this.#dockHidden || visibleNow === false;
    if (!needsShow) {
      return Promise.resolve(false);
    }

    if (typeof this.#dock?.show !== "function") {
      return Promise.resolve(false);
    }

    let pending: Promise<void> | void;
    try {
      // Invoke synchronously before returning so native `app.dock.show()`
      // starts ahead of `window.show()` on the same tick.
      pending = this.#dock.show();
    } catch (error) {
      this.#recordRestoreFailure(reason, error);
      return Promise.resolve(false);
    }

    if (!pending || typeof pending.then !== "function") {
      return Promise.resolve(this.#finalizeRestoreSuccess(reason));
    }

    const run = pending
      .then(() => this.#finalizeRestoreSuccess(reason))
      .catch((error: unknown) => {
        this.#recordRestoreFailure(reason, error);
        return false;
      })
      .finally(() => {
        if (this.#restoreInFlight === run) {
          this.#restoreInFlight = undefined;
        }
      });

    this.#restoreInFlight = run;
    return run;
  }

  async #attemptHide(
    seq: number,
    attempt: number,
    closingWindow?: TrackableWindowLike,
  ): Promise<boolean> {
    if (
      seq !== this.#transitionSeq ||
      !this.#started ||
      this.#stopped ||
      this.#quitting ||
      !this.#isEnabled() ||
      this.#isNoFocus()
    ) {
      return false;
    }

    if (this.#hasVisibleRegularWindow(closingWindow)) {
      return false;
    }

    const trayAvailable = await this.#checkTrayAvailable();

    if (
      seq !== this.#transitionSeq ||
      !this.#started ||
      this.#stopped ||
      this.#quitting ||
      !this.#isEnabled() ||
      this.#isNoFocus()
    ) {
      return false;
    }

    if (this.#hasVisibleRegularWindow(closingWindow)) {
      return false;
    }

    if (!trayAvailable || !this.#isTrayAvailableSync()) {
      this.#ctx?.log.warn("dock_visibility.hide_skipped_tray_unavailable", {});
      return false;
    }

    if (typeof this.#dock?.hide !== "function") {
      return false;
    }

    try {
      this.#dock.hide();
    } catch (error) {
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
        this.#scheduleHideRetry(seq, attempt + 1, delayMs);
      } else {
        this.#ctx?.log.warn("dock_visibility.hide_not_applied", {
          attempts: attempt + 1,
        });
      }
      return false;
    }

    // Re-check synchronous tray liveness right after hiding in case the tray
    // vanished on the same call stack.
    if (!this.#isTrayAvailableSync()) {
      this.#dockHidden = true;
      void this.restoreDock("tray_unavailable");
      return false;
    }

    this.#dockHidden = true;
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

  #scheduleHideRetry(seq: number, nextAttempt: number, delayMs: number): void {
    this.#clearHideRetryTimer();
    this.#hideRetryTimer = setTimeout(() => {
      this.#hideRetryTimer = undefined;
      if (
        seq !== this.#transitionSeq ||
        !this.#started ||
        this.#stopped ||
        this.#quitting
      ) {
        return;
      }
      void this.#attemptHide(seq, nextAttempt);
    }, delayMs);
    this.#hideRetryTimer.unref?.();
  }

  #finalizeRestoreSuccess(reason: string): boolean {
    this.#lastDockShowCompletedAtMs = this.#now();
    if (this.#readDockVisible() === false) {
      this.#ctx?.log.warn("dock_visibility.show_not_applied", { reason });
      return false;
    }
    this.#dockHidden = false;
    this.#clearTrayHealthTimer();
    this.#ctx?.log.info("dock_visibility.restored", { reason });
    this.#emitIfChanged();
    return true;
  }

  #recordRestoreFailure(reason: string, error: unknown): void {
    this.#ctx?.log.warn("dock_visibility.show_failed", {
      reason,
      error: error instanceof Error ? error.message : String(error),
    });
    const visibleNow = this.#readDockVisible();
    if (visibleNow === true) {
      this.#dockHidden = false;
      this.#clearTrayHealthTimer();
      this.#emitIfChanged();
    } else if (visibleNow === false) {
      this.#dockHidden = true;
      this.#emitIfChanged();
    }
  }

  #handleTrayLost(): void {
    this.#clearHideRetryTimer();
    this.#transitionSeq += 1;
    if (this.#stopped || this.#quitting) {
      this.#clearTrayHealthTimer();
      return;
    }
    if (this.#dockHidden || this.#readDockVisible() === false) {
      this.#ctx?.log.warn("dock_visibility.tray_lost_restoring_dock", {});
      void this.restoreDock("tray_unavailable");
    }
  }

  #ensureTrayHealthWatch(): void {
    if (this.#trayHealthTimer || this.#trayHealthIntervalMs <= 0) return;
    this.#trayHealthTimer = setInterval(() => {
      if (this.#stopped || this.#quitting || !this.#dockHidden) {
        this.#clearTrayHealthTimer();
        return;
      }
      if (!this.#isTrayAvailableSync()) {
        this.#clearTrayHealthTimer();
        this.#handleTrayLost();
      }
    }, this.#trayHealthIntervalMs);
    this.#trayHealthTimer.unref?.();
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

  #readDockVisible(): boolean | undefined {
    if (typeof this.#dock?.isVisible !== "function") return undefined;
    try {
      const value = this.#dock.isVisible();
      return typeof value === "boolean" ? value : undefined;
    } catch {
      return undefined;
    }
  }

  #hasVisibleRegularWindow(excludeWindow?: TrackableWindowLike): boolean {
    if (this.#getAllWindows) {
      try {
        for (const win of this.#getAllWindows()) {
          if (win === excludeWindow) continue;
          if (!isRegularInteractiveWindow(win)) continue;
          if (win.isVisible() || win.isMinimized?.() === true) {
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
