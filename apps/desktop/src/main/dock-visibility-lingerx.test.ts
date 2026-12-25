import { EventEmitter } from "node:events";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DOCK_VISIBILITY_IPC } from "../shared/dock-visibility-api.js";
import {
  ConfigStore,
  strictDesktopConfig,
  type DesktopConfig,
} from "./config.js";
import {
  DockVisibilityLingerxModule,
  isRegularInteractiveWindow,
  markTransientOverlayWindow,
  registerDockVisibilityIpc,
  type DockHostApi,
  type TrackableWindowLike,
} from "./dock-visibility-lingerx.js";
import { EventBus, ModuleHost, type Module } from "./modules.js";
import { tempDirectory } from "./test-support.js";

class MockWindow extends EventEmitter implements TrackableWindowLike {
  visible: boolean;
  destroyed = false;
  minimized = false;
  alwaysOnTop: boolean;
  minimizable: boolean;
  readonly webContents?: {
    isDestroyed(): boolean;
    isOffscreen(): boolean;
  };

  constructor(
    options: {
      visible?: boolean;
      alwaysOnTop?: boolean;
      minimizable?: boolean;
      offscreen?: boolean;
    } = {},
  ) {
    super();
    this.visible = options.visible ?? false;
    this.alwaysOnTop = options.alwaysOnTop ?? false;
    this.minimizable = options.minimizable ?? true;
    if (options.offscreen !== undefined) {
      const offscreen = options.offscreen;
      this.webContents = {
        isDestroyed: () => this.destroyed,
        isOffscreen: () => offscreen,
      };
    }
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isVisible(): boolean {
    return this.visible && !this.destroyed;
  }

  isMinimized(): boolean {
    return this.minimized && !this.destroyed;
  }

  isAlwaysOnTop(): boolean {
    return this.alwaysOnTop;
  }

  isMinimizable(): boolean {
    return this.minimizable;
  }

  show(): void {
    if (this.destroyed) return;
    this.visible = true;
    this.emit("show");
  }

  minimize(): void {
    if (this.destroyed) return;
    this.minimized = true;
    this.visible = false;
    this.emit("minimize");
    // macOS emits `hide` alongside `minimize` on BrowserWindow.
    this.emit("hide");
  }

  restore(): void {
    if (this.destroyed) return;
    this.minimized = false;
    this.visible = true;
    this.emit("restore");
    this.emit("show");
  }

  hide(): void {
    if (this.destroyed) return;
    this.visible = false;
    this.emit("hide");
  }

  close(): void {
    if (this.destroyed) return;
    this.visible = false;
    this.destroyed = true;
    this.emit("closed");
  }
}

function createTestHost(options: {
  readonly configPatch?: Partial<DesktopConfig>;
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
  readonly extraModules?: readonly Module[];
}) {
  const logs: Array<{
    level: string;
    event: string;
    fields?: Record<string, unknown>;
  }> = [];
  const log = {
    info: (event: string, fields?: Record<string, unknown>) =>
      logs.push({ level: "info", event, fields }),
    warn: (event: string, fields?: Record<string, unknown>) =>
      logs.push({ level: "warn", event, fields }),
    error: (event: string, fields?: Record<string, unknown>) =>
      logs.push({ level: "error", event, fields }),
  };
  const config = new ConfigStore(
    path.join(tempDirectory(), "config.json"),
    options.configPatch ?? {},
  );
  const bus = new EventBus();
  const dockVisibility = new DockVisibilityLingerxModule({
    ...(options.dock ? { dock: options.dock } : {}),
    ...(options.checkTrayAvailable
      ? { checkTrayAvailable: options.checkTrayAvailable }
      : {}),
    ...(options.isTrayAvailableSync
      ? { isTrayAvailableSync: options.isTrayAvailableSync }
      : {}),
    ...(options.isMainWindowVisible
      ? { isMainWindowVisible: options.isMainWindowVisible }
      : {}),
    ...(options.isAppHidden ? { isAppHidden: options.isAppHidden } : {}),
    ...(options.getAllWindows ? { getAllWindows: options.getAllWindows } : {}),
    ...(options.observeBrowserWindowCreated
      ? { observeBrowserWindowCreated: options.observeBrowserWindowCreated }
      : {}),
    ...(options.observeAppActivated
      ? { observeAppActivated: options.observeAppActivated }
      : {}),
    ...(options.onEmergencyRecoverWindow
      ? { onEmergencyRecoverWindow: options.onEmergencyRecoverWindow }
      : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.isNoFocus ? { isNoFocus: options.isNoFocus } : {}),
    ...(options.hideCooldownMs !== undefined
      ? { hideCooldownMs: options.hideCooldownMs }
      : {}),
    ...(options.hideRetryDelayMs !== undefined
      ? { hideRetryDelayMs: options.hideRetryDelayMs }
      : {}),
    ...(options.maxHideRetries !== undefined
      ? { maxHideRetries: options.maxHideRetries }
      : {}),
    ...(options.trayHealthIntervalMs !== undefined
      ? { trayHealthIntervalMs: options.trayHealthIntervalMs }
      : {}),
    ...(options.trayLossRestoreRetryDelayMs !== undefined
      ? { trayLossRestoreRetryDelayMs: options.trayLossRestoreRetryDelayMs }
      : {}),
    ...(options.maxTrayLossRestoreRetries !== undefined
      ? { maxTrayLossRestoreRetries: options.maxTrayLossRestoreRetries }
      : {}),
    ...(options.lowFreqRecoveryIntervalMs !== undefined
      ? { lowFreqRecoveryIntervalMs: options.lowFreqRecoveryIntervalMs }
      : {}),
    ...(options.dockShowTimeoutMs !== undefined
      ? { dockShowTimeoutMs: options.dockShowTimeoutMs }
      : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  const modules: Module[] = [
    {
      name: "Config",
      dependsOn: [],
      start: async () => {},
      stop: async () => {},
    },
    ...(options.extraModules ?? []),
    dockVisibility,
  ];
  const host = new ModuleHost(modules, { config, log, bus });
  return { host, config, bus, logs, dockVisibility };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("DockVisibilityLingerxModule", () => {
  it("reports unsupported and stays a strict no-op on Windows and Linux", async () => {
    for (const platform of ["win32", "linux"] as const) {
      const dock = {
        hide: vi.fn(),
        show: vi.fn(async () => {}),
        isVisible: vi.fn(() => true),
      };
      const checkTrayAvailable = vi.fn(async () => true);
      const { host, config, dockVisibility } = createTestHost({
        platform,
        dock,
        checkTrayAvailable,
        configPatch: { hideDockOnClose: true },
        isNoFocus: () => false,
      });
      await host.start();

      expect(dockVisibility.snapshot()).toEqual({
        supported: false,
        hideDockOnClose: false,
        dockHidden: false,
      });
      expect(await dockVisibility.handleMainWindowClosedToHide()).toBe(false);
      expect(await dockVisibility.restoreDock("activate")).toBe(false);
      expect(
        await dockVisibility.updatePreferences({ hideDockOnClose: true }),
      ).toEqual({
        supported: false,
        hideDockOnClose: false,
        dockHidden: false,
      });
      expect(checkTrayAvailable).not.toHaveBeenCalled();
      expect(dock.hide).not.toHaveBeenCalled();
      expect(dock.show).not.toHaveBeenCalled();
      expect(config.get().hideDockOnClose).toBe(true);

      await host.stop("quit");
    }
  });

  it("does not hide the macOS Dock when hideDockOnClose is false (default)", async () => {
    const dock = {
      hide: vi.fn(),
      show: vi.fn(async () => {}),
    };
    const checkTrayAvailable = vi.fn(async () => true);
    const { host, dockVisibility } = createTestHost({
      platform: "darwin",
      dock,
      checkTrayAvailable,
      isNoFocus: () => false,
    });
    await host.start();

    expect(dockVisibility.snapshot()).toEqual({
      supported: true,
      hideDockOnClose: false,
      dockHidden: false,
    });
    expect(await dockVisibility.handleMainWindowClosedToHide()).toBe(false);
    expect(checkTrayAvailable).not.toHaveBeenCalled();
    expect(dock.hide).not.toHaveBeenCalled();

    await host.stop("quit");
  });

  it("hides the macOS Dock on close when enabled and tray.checkAvailable() is true, and restores on menu bar/activate/deep-link/setting-off", async () => {
    let visible = true;
    const dock: DockHostApi = {
      hide: vi.fn(() => {
        visible = false;
      }),
      show: vi.fn(async () => {
        visible = true;
      }),
      isVisible: () => visible,
    };
    const events: unknown[] = [];
    const { host, bus, dockVisibility } = createTestHost({
      platform: "darwin",
      dock,
      checkTrayAvailable: async () => true,
      isTrayAvailableSync: () => true,
      isMainWindowVisible: () => false,
      isNoFocus: () => false,
    });
    bus.on("dock-visibility.changed", (state) => events.push(state));
    await host.start();

    expect(
      await dockVisibility.updatePreferences({ hideDockOnClose: true }),
    ).toEqual({
      supported: true,
      hideDockOnClose: true,
      dockHidden: false,
    });
    expect(dock.hide).not.toHaveBeenCalled();

    // Closing the main window hides the Dock when tray is available.
    expect(await dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    expect(dock.hide).toHaveBeenCalledTimes(1);
    expect(dockVisibility.snapshot()).toEqual({
      supported: true,
      hideDockOnClose: true,
      dockHidden: true,
    });

    // Reopening from menu bar / window show restores the Dock first.
    expect(await dockVisibility.restoreDock("window_show")).toBe(true);
    expect(dock.show).toHaveBeenCalledTimes(1);
    expect(dockVisibility.snapshot().dockHidden).toBe(false);

    // Calling restoreDock again when already visible is a no-op.
    expect(await dockVisibility.restoreDock("activate")).toBe(false);
    expect(dock.show).toHaveBeenCalledTimes(1);

    // Closing again hides again; activate / deep link restores.
    expect(await dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    expect(dock.hide).toHaveBeenCalledTimes(2);
    expect(await dockVisibility.restoreDock("activate")).toBe(true);
    expect(dock.show).toHaveBeenCalledTimes(2);

    // Closing again hides again; turning off the setting immediately restores Dock.
    expect(await dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    expect(dock.hide).toHaveBeenCalledTimes(3);
    expect(
      await dockVisibility.updatePreferences({ hideDockOnClose: false }),
    ).toEqual({
      supported: true,
      hideDockOnClose: false,
      dockHidden: false,
    });
    expect(dock.show).toHaveBeenCalledTimes(3);

    // setup.open bus event also restores the Dock if hidden.
    await dockVisibility.updatePreferences({ hideDockOnClose: true });
    expect(await dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    bus.emit("setup.open");
    await vi.waitFor(() => expect(dock.show).toHaveBeenCalledTimes(4));
    expect(events.length).toBeGreaterThanOrEqual(4);

    await host.stop("quit");
  });

  it("fails closed and never hides the Dock when tray.checkAvailable() returns false, rejects, or tray is missing", async () => {
    const dock1 = { hide: vi.fn(), show: vi.fn() };
    const h1 = createTestHost({
      platform: "darwin",
      dock: dock1,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => false,
      isNoFocus: () => false,
    });
    await h1.host.start();
    expect(await h1.dockVisibility.handleMainWindowClosedToHide()).toBe(false);
    expect(dock1.hide).not.toHaveBeenCalled();
    expect(h1.dockVisibility.snapshot().dockHidden).toBe(false);
    expect(
      h1.logs.some(
        (entry) =>
          entry.event === "dock_visibility.hide_skipped_tray_unavailable",
      ),
    ).toBe(true);
    await h1.host.stop("quit");

    const dock2 = { hide: vi.fn(), show: vi.fn() };
    const h2 = createTestHost({
      platform: "darwin",
      dock: dock2,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => {
        throw new Error("tray probe failed");
      },
      isNoFocus: () => false,
    });
    await h2.host.start();
    expect(await h2.dockVisibility.handleMainWindowClosedToHide()).toBe(false);
    expect(dock2.hide).not.toHaveBeenCalled();
    expect(
      h2.logs.some(
        (entry) => entry.event === "dock_visibility.tray_check_failed",
      ),
    ).toBe(true);
    await h2.host.stop("quit");

    const dock3 = { hide: vi.fn(), show: vi.fn() };
    const h3 = createTestHost({
      platform: "darwin",
      dock: dock3,
      configPatch: { hideDockOnClose: true },
      isNoFocus: () => false,
    });
    await h3.host.start();
    expect(await h3.dockVisibility.handleMainWindowClosedToHide()).toBe(false);
    expect(dock3.hide).not.toHaveBeenCalled();
    await h3.host.stop("quit");
  });

  it("[P1] aborts hiding when tray dies synchronously after async checkAvailable(), and immediately restores Dock if tray is destroyed while Dock is hidden", async () => {
    vi.useFakeTimers();

    // Scenario A: tray is destroyed on the same call stack right after close()
    // starts handleMainWindowClosedToHide(), before dock.hide() executes.
    let trayAlive = true;
    let dockVisible = true;
    const dockA: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible = false;
      }),
      show: vi.fn(async () => {
        dockVisible = true;
      }),
      isVisible: () => dockVisible,
    };
    const hA = createTestHost({
      platform: "darwin",
      dock: dockA,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => true,
      isTrayAvailableSync: () => trayAlive,
      isMainWindowVisible: () => false,
      isNoFocus: () => false,
    });
    await hA.host.start();

    const hidePromise = hA.dockVisibility.handleMainWindowClosedToHide();
    // Simulate tray.destroy() on the very next line in the same call stack.
    trayAlive = false;
    expect(await hidePromise).toBe(false);
    expect(dockA.hide).not.toHaveBeenCalled();
    expect(dockVisible).toBe(true);
    expect(hA.dockVisibility.snapshot().dockHidden).toBe(false);
    await hA.host.stop("quit");

    // Scenario B1: Dock is hidden, then tray emits `tray.unavailable` while not quitting.
    let trayAliveB = true;
    let dockVisibleB = true;
    const dockB: DockHostApi = {
      hide: vi.fn(() => {
        dockVisibleB = false;
      }),
      show: vi.fn(async () => {
        dockVisibleB = true;
      }),
      isVisible: () => dockVisibleB,
    };
    const hB = createTestHost({
      platform: "darwin",
      dock: dockB,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => trayAliveB,
      isTrayAvailableSync: () => trayAliveB,
      isMainWindowVisible: () => false,
      isNoFocus: () => false,
      trayHealthIntervalMs: 250,
    });
    await hB.host.start();

    expect(await hB.dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    expect(dockVisibleB).toBe(false);
    expect(hB.dockVisibility.snapshot().dockHidden).toBe(true);

    trayAliveB = false;
    hB.bus.emit("tray.unavailable");
    await Promise.resolve();
    await Promise.resolve();
    expect(dockB.show).toHaveBeenCalledTimes(1);
    expect(dockVisibleB).toBe(true);
    expect(hB.dockVisibility.snapshot().dockHidden).toBe(false);

    // Scenario B2: Native tray destruction without bus event is caught by the
    // lightweight health watch while Dock is hidden.
    trayAliveB = true;
    expect(await hB.dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    expect(dockVisibleB).toBe(false);
    trayAliveB = false;
    await vi.advanceTimersByTimeAsync(260);
    expect(dockB.show).toHaveBeenCalledTimes(2);
    expect(dockVisibleB).toBe(true);
    expect(hB.dockVisibility.snapshot().dockHidden).toBe(false);

    // Scenario B3: Tray destruction after prepareQuit() does NOT restore Dock.
    trayAliveB = true;
    expect(await hB.dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    hB.dockVisibility.prepareQuit();
    trayAliveB = false;
    hB.bus.emit("tray.unavailable");
    await vi.advanceTimersByTimeAsync(500);
    expect(dockB.show).toHaveBeenCalledTimes(2);

    await hB.host.stop("quit");
  });

  it("[P2] handles macOS 1s native DockHide cooldown by not reporting dockHidden: true early and retrying cleanly once cooldown elapses", async () => {
    vi.useFakeTimers();
    let nowMs = 10_000;
    let dockVisible = true;
    let lastShowAtMs = -Infinity;
    let trayAlive = true;

    // Simulates Electron 44.7.2 macOS Browser::DockHide silently ignoring
    // dock.hide() within 1,000 ms of dock.show().
    const dock: DockHostApi = {
      hide: vi.fn(() => {
        if (nowMs - lastShowAtMs < 1_000) {
          return;
        }
        dockVisible = false;
      }),
      show: vi.fn(async () => {
        dockVisible = true;
        lastShowAtMs = nowMs;
      }),
      isVisible: () => dockVisible,
    };

    const events: Array<{ dockHidden: boolean }> = [];
    const { host, bus, dockVisibility } = createTestHost({
      platform: "darwin",
      dock,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => trayAlive,
      isTrayAvailableSync: () => trayAlive,
      isMainWindowVisible: () => false,
      isNoFocus: () => false,
      hideCooldownMs: 1_100,
      hideRetryDelayMs: 200,
      now: () => nowMs,
    });
    bus.on("dock-visibility.changed", (state) =>
      events.push({ dockHidden: state.dockHidden }),
    );
    await host.start();

    // First close succeeds immediately (>1s since any show).
    expect(await dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    expect(dockVisible).toBe(false);
    expect(dockVisibility.snapshot().dockHidden).toBe(true);

    // Reopen main window -> dock.show() runs at t = 10,000.
    expect(await dockVisibility.restoreDock("window_show")).toBe(true);
    expect(dockVisible).toBe(true);
    expect(dockVisibility.snapshot().dockHidden).toBe(false);
    events.length = 0;

    // Close again 350 ms later (within macOS 1s native cooldown).
    nowMs += 350;
    expect(await dockVisibility.handleMainWindowClosedToHide()).toBe(false);
    // Must NOT falsely report dockHidden: true while native Dock is still visible!
    expect(dockVisible).toBe(true);
    expect(dockVisibility.snapshot().dockHidden).toBe(false);
    expect(events).toEqual([]);

    // Advance past remaining cooldown (750 ms -> elapsed = 1,100 ms >= 1,000 ms).
    nowMs += 750;
    await vi.advanceTimersByTimeAsync(750);
    expect(dockVisible).toBe(false);
    expect(dockVisibility.snapshot().dockHidden).toBe(true);
    expect(events).toEqual([{ dockHidden: true }]);

    // Reopen again and close 100 ms later, then cancel by reopening before retry fires.
    expect(await dockVisibility.restoreDock("window_show")).toBe(true);
    nowMs += 100;
    expect(await dockVisibility.handleMainWindowClosedToHide()).toBe(false);
    expect(dockVisible).toBe(true);

    // User reopens at +400 ms before the scheduled retry fires -> retry cancelled.
    nowMs += 400;
    await vi.advanceTimersByTimeAsync(400);
    await dockVisibility.restoreDock("window_show");
    nowMs += 1_500;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(dockVisible).toBe(true);
    expect(dockVisibility.snapshot().dockHidden).toBe(false);

    // Also verify retry aborts if tray becomes unavailable before cooldown ends.
    nowMs += 100;
    expect(await dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    expect(await dockVisibility.restoreDock("window_show")).toBe(true);
    nowMs += 200;
    expect(await dockVisibility.handleMainWindowClosedToHide()).toBe(false);
    trayAlive = false;
    nowMs += 1_200;
    await vi.advanceTimersByTimeAsync(1_200);
    expect(dockVisible).toBe(true);
    expect(dockVisibility.snapshot().dockHidden).toBe(false);

    await host.stop("quit");
  });

  it("[P2] keeps Dock visible while regular auxiliary windows (Mobile Companion, preview popup) remain open, ignores skipTaskbar overlays, and restores Dock on standalone auxiliary open", async () => {
    let dockVisible = true;
    const dock: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible = false;
      }),
      show: vi.fn(async () => {
        dockVisible = true;
      }),
      isVisible: () => dockVisible,
    };

    const allWindows: MockWindow[] = [];
    const windowCreatedListeners = new Set<
      (win: TrackableWindowLike) => void
    >();
    const createWindow = (
      opts: {
        visible?: boolean;
        alwaysOnTop?: boolean;
        minimizable?: boolean;
        transientOverlay?: boolean;
      } = {},
    ): MockWindow => {
      const win = new MockWindow(opts);
      allWindows.push(win);
      for (const listener of windowCreatedListeners) listener(win);
      if (opts.transientOverlay) {
        markTransientOverlayWindow(win);
      }
      return win;
    };

    const mainWindow = new MockWindow({ visible: true });
    allWindows.push(mainWindow);

    const { host, dockVisibility } = createTestHost({
      platform: "darwin",
      dock,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => true,
      isTrayAvailableSync: () => true,
      getAllWindows: () => allWindows,
      observeBrowserWindowCreated: (listener) => {
        windowCreatedListeners.add(listener);
        return () => windowCreatedListeners.delete(listener);
      },
      isNoFocus: () => false,
    });
    await host.start();

    // 1. Mobile Companion + Preview OAuth popup stay open -> closing main window MUST NOT hide Dock.
    const companionWin = createWindow({ visible: false });
    companionWin.show();
    const previewPopup = createWindow({ visible: false });
    previewPopup.show();
    expect(isRegularInteractiveWindow(companionWin)).toBe(true);
    expect(isRegularInteractiveWindow(previewPopup)).toBe(true);

    mainWindow.hide();
    expect(await dockVisibility.handleMainWindowClosedToHide()).toBe(false);
    expect(dock.hide).not.toHaveBeenCalled();
    expect(dockVisible).toBe(true);

    // Closing Mobile Companion while preview popup is still open still keeps Dock visible.
    companionWin.close();
    await Promise.resolve();
    await Promise.resolve();
    expect(dock.hide).not.toHaveBeenCalled();
    expect(dockVisible).toBe(true);

    // A transient skipTaskbar overlay (Quick Panel / HUD Island / Pinned Card) is open too.
    const quickPanel = createWindow({
      visible: false,
      alwaysOnTop: true,
      minimizable: false,
      transientOverlay: true,
    });
    quickPanel.show();
    expect(isRegularInteractiveWindow(quickPanel)).toBe(false);

    // Closing the last regular window (preview popup) NOW hides Dock even though Quick Panel stays visible!
    previewPopup.close();
    await vi.waitFor(() => expect(dock.hide).toHaveBeenCalledTimes(1));
    expect(dockVisible).toBe(false);
    expect(dockVisibility.snapshot().dockHidden).toBe(true);

    // 2. Showing a transient skipTaskbar overlay while Dock is hidden MUST NOT restore Dock.
    const hudIsland = createWindow({
      visible: false,
      alwaysOnTop: false,
      minimizable: true,
      transientOverlay: true,
    });
    hudIsland.show();
    await Promise.resolve();
    expect(dock.show).not.toHaveBeenCalled();
    expect(dockVisible).toBe(false);

    // 3. Reopening Mobile Companion alone (while main window remains hidden) restores Dock!
    const companionReopened = createWindow({ visible: false });
    companionReopened.show();
    await vi.waitFor(() => expect(dock.show).toHaveBeenCalledTimes(1));
    expect(dockVisible).toBe(true);
    expect(dockVisibility.snapshot().dockHidden).toBe(false);

    // 4. Closing an offscreen never-shown window (e.g. printToPDF) must not hide Dock.
    const offscreenPdf = createWindow({ visible: false });
    companionReopened.close();
    await vi.waitFor(() => expect(dock.hide).toHaveBeenCalledTimes(2));
    expect(await dockVisibility.restoreDock("activate")).toBe(true);
    offscreenPdf.close();
    await Promise.resolve();
    expect(dock.hide).toHaveBeenCalledTimes(2);

    await host.stop("quit");
  });

  it("cancels an in-flight hide check when the window reopens, setting disables, or app prepares to quit", async () => {
    let resolveTray!: (available: boolean) => void;
    let mainVisible = false;
    const dock = { hide: vi.fn(), show: vi.fn() };
    const { host, dockVisibility } = createTestHost({
      platform: "darwin",
      dock,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: () =>
        new Promise<boolean>((resolve) => {
          resolveTray = resolve;
        }),
      isMainWindowVisible: () => mainVisible,
      isNoFocus: () => false,
    });
    await host.start();

    const firstHide = dockVisibility.handleMainWindowClosedToHide();
    await dockVisibility.restoreDock("window_show");
    resolveTray(true);
    expect(await firstHide).toBe(false);
    expect(dock.hide).not.toHaveBeenCalled();

    const secondHide = dockVisibility.handleMainWindowClosedToHide();
    mainVisible = true;
    resolveTray(true);
    expect(await secondHide).toBe(false);
    expect(dock.hide).not.toHaveBeenCalled();

    mainVisible = false;
    const thirdHide = dockVisibility.handleMainWindowClosedToHide();
    dockVisibility.prepareQuit();
    resolveTray(true);
    expect(await thirdHide).toBe(false);
    expect(dock.hide).not.toHaveBeenCalled();

    await host.stop("quit");
  });

  it("respects LINGER_NO_FOCUS=1 automated test mode and never calls dock.show() or mutates Dock", async () => {
    const dock = {
      hide: vi.fn(),
      show: vi.fn(async () => {}),
      isVisible: vi.fn(() => false),
    };
    const { host, dockVisibility } = createTestHost({
      platform: "darwin",
      dock,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => true,
      isNoFocus: () => true,
    });
    await host.start();

    expect(await dockVisibility.handleMainWindowClosedToHide()).toBe(false);
    expect(await dockVisibility.restoreDock("activate")).toBe(false);
    expect(await dockVisibility.restoreDock("window_show")).toBe(false);
    expect(
      await dockVisibility.updatePreferences({ hideDockOnClose: false }),
    ).toEqual({
      supported: true,
      hideDockOnClose: false,
      dockHidden: false,
    });
    expect(dock.hide).not.toHaveBeenCalled();
    expect(dock.show).not.toHaveBeenCalled();

    await host.stop("quit");
  });

  it("[P3] waits for dock.show() completion before reporting dockHidden: false, keeps dockHidden: true on failure, and allows retrying restore", async () => {
    let dockVisible = true;
    let rejectFirstShow!: (error: Error) => void;
    let showAttempt = 0;

    const dock: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible = false;
      }),
      show: vi.fn(() => {
        showAttempt += 1;
        if (showAttempt === 1) {
          return new Promise<void>((_resolve, reject) => {
            rejectFirstShow = reject;
          });
        }
        return Promise.resolve().then(() => {
          dockVisible = true;
        });
      }),
      isVisible: () => dockVisible,
    };

    const emitted: Array<{ dockHidden: boolean }> = [];
    const { host, bus, logs, dockVisibility } = createTestHost({
      platform: "darwin",
      dock,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => true,
      isTrayAvailableSync: () => true,
      isNoFocus: () => false,
    });
    bus.on("dock-visibility.changed", (state) =>
      emitted.push({ dockHidden: state.dockHidden }),
    );
    await host.start();

    expect(await dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    expect(dockVisibility.snapshot().dockHidden).toBe(true);
    emitted.length = 0;

    // Start first restore: while dock.show() is in flight, dockHidden MUST stay true
    // and no restored log or dockHidden: false event may fire prematurely.
    const firstRestore = dockVisibility.restoreDock("window_show");
    expect(dockVisibility.snapshot().dockHidden).toBe(true);
    expect(emitted).toEqual([]);
    expect(
      logs.some((entry) => entry.event === "dock_visibility.restored"),
    ).toBe(false);

    // Reject first restore: dockHidden stays true, logs show_failed (NOT restored).
    rejectFirstShow(new Error("dock show failed"));
    expect(await firstRestore).toBe(false);
    expect(dockVisibility.snapshot().dockHidden).toBe(true);
    expect(emitted).toEqual([]);
    expect(
      logs.some((entry) => entry.event === "dock_visibility.show_failed"),
    ).toBe(true);
    expect(
      logs.some((entry) => entry.event === "dock_visibility.restored"),
    ).toBe(false);

    // Subsequent retry succeeds and NOW updates dockHidden to false + logs restored!
    expect(await dockVisibility.restoreDock("window_show")).toBe(true);
    expect(dock.show).toHaveBeenCalledTimes(2);
    expect(dockVisibility.snapshot().dockHidden).toBe(false);
    expect(emitted).toEqual([{ dockHidden: false }]);
    expect(
      logs.some((entry) => entry.event === "dock_visibility.restored"),
    ).toBe(true);

    await host.stop("quit");
  });

  it("wires strict IPC get-state, update, and state push events", async () => {
    const dock = { hide: vi.fn(), show: vi.fn() };
    const { host, dockVisibility } = createTestHost({
      platform: "darwin",
      dock,
      checkTrayAvailable: async () => true,
      isNoFocus: () => false,
    });
    await host.start();

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const dispose = registerDockVisibilityIpc({
      ctx: host.ctx,
      dockVisibility,
      handleMainFrame: (channel, handler) => handlers.set(channel, handler),
      sendToWindow: (channel, payload) => sent.push({ channel, payload }),
      rejectForbiddenKeys: (value) => value,
      platform: "darwin",
    });

    const getState = handlers.get(DOCK_VISIBILITY_IPC.dockVisibilityGetState)!;
    const update = handlers.get(DOCK_VISIBILITY_IPC.dockVisibilityUpdate)!;

    expect(getState()).toEqual({
      supported: true,
      hideDockOnClose: false,
      dockHidden: false,
    });

    expect(await update({ hideDockOnClose: true })).toEqual({
      supported: true,
      hideDockOnClose: true,
      dockHidden: false,
    });
    expect(sent).toContainEqual({
      channel: DOCK_VISIBILITY_IPC.dockVisibilityStateEvent,
      payload: {
        supported: true,
        hideDockOnClose: true,
        dockHidden: false,
      },
    });

    expect(() => update({ hideDockOnClose: "yes" })).toThrow();
    expect(() => update({ hideDockOnClose: true, extra: 1 })).toThrow();
    expect(
      strictDesktopConfig.safeParse({ hideDockOnClose: "yes" }).success,
    ).toBe(false);

    dispose();
    await host.stop("quit");
  });

  it("[Round 2 P1] retries Dock recovery automatically when tray is lost and initial dock.show() rejects (delayed or immediate), with emergency window fallback", async () => {
    vi.useFakeTimers();

    // Case 1: Proxy fires tray.unavailable -> first dock.show() stays pending
    // past the 250 ms health-watch tick and rejects at 380 ms -> automatic
    // backoff retry succeeds instead of leaving zero active recovery timers.
    let trayAlive = true;
    let dockVisible = true;
    let showAttempts = 0;
    const dock: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible = false;
      }),
      show: vi.fn(() => {
        showAttempts += 1;
        if (showAttempts === 1) {
          return new Promise<void>((_resolve, reject) => {
            setTimeout(() => reject(new Error("delayed show failure")), 380);
          });
        }
        dockVisible = true;
        return Promise.resolve();
      }),
      isVisible: () => dockVisible,
    };

    const h1 = createTestHost({
      platform: "darwin",
      dock,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => trayAlive,
      isTrayAvailableSync: () => trayAlive,
      isMainWindowVisible: () => false,
      isNoFocus: () => false,
      trayHealthIntervalMs: 250,
      trayLossRestoreRetryDelayMs: 200,
    });
    await h1.host.start();

    expect(await h1.dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    expect(dockVisible).toBe(false);

    // Tray destroyed -> Proxy emits tray.unavailable -> first show() pending.
    trayAlive = false;
    h1.bus.emit("tray.unavailable");
    expect(dock.show).toHaveBeenCalledTimes(1);

    // 250 ms health watch ticks while show() is still pending (must NOT kill recovery).
    await vi.advanceTimersByTimeAsync(250);
    expect(dock.show).toHaveBeenCalledTimes(1);

    // 380 ms: first show() rejects -> backoff retry scheduled for +200 ms.
    await vi.advanceTimersByTimeAsync(150);
    expect(dockVisible).toBe(false);
    expect(h1.dockVisibility.snapshot().dockHidden).toBe(true);

    // Retry fires and restores the Dock!
    await vi.advanceTimersByTimeAsync(250);
    expect(dock.show).toHaveBeenCalledTimes(2);
    expect(dockVisible).toBe(true);
    expect(h1.dockVisibility.snapshot().dockHidden).toBe(false);
    await h1.host.stop("quit");

    // Case 2: Pure health-watch detection (no bus event) + immediate rejection -> auto-retries.
    let trayAlive2 = true;
    let dockVisible2 = true;
    let showAttempts2 = 0;
    const dock2: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible2 = false;
      }),
      show: vi.fn(() => {
        showAttempts2 += 1;
        if (showAttempts2 === 1) {
          return Promise.reject(new Error("immediate show failure"));
        }
        dockVisible2 = true;
        return Promise.resolve();
      }),
      isVisible: () => dockVisible2,
    };
    const h2 = createTestHost({
      platform: "darwin",
      dock: dock2,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => trayAlive2,
      isTrayAvailableSync: () => trayAlive2,
      isMainWindowVisible: () => false,
      isNoFocus: () => false,
      trayHealthIntervalMs: 250,
      trayLossRestoreRetryDelayMs: 150,
    });
    await h2.host.start();
    expect(await h2.dockVisibility.handleMainWindowClosedToHide()).toBe(true);

    trayAlive2 = false;
    await vi.advanceTimersByTimeAsync(260);
    expect(dock2.show).toHaveBeenCalledTimes(1);
    expect(dockVisible2).toBe(false);

    await vi.advanceTimersByTimeAsync(200);
    expect(dock2.show).toHaveBeenCalledTimes(2);
    expect(dockVisible2).toBe(true);
    expect(h2.dockVisibility.snapshot().dockHidden).toBe(false);
    await h2.host.stop("quit");

    // Case 3: Persistent dock.show() failures exhaust retries and invoke emergency window recovery once.
    let trayAlive3 = true;
    let dockVisible3 = true;
    const emergencyRecover = vi.fn();
    const dock3: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible3 = false;
      }),
      show: vi.fn(() => Promise.reject(new Error("permanent failure"))),
      isVisible: () => dockVisible3,
    };
    const h3 = createTestHost({
      platform: "darwin",
      dock: dock3,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => trayAlive3,
      isTrayAvailableSync: () => trayAlive3,
      isMainWindowVisible: () => false,
      isNoFocus: () => false,
      trayHealthIntervalMs: 250,
      trayLossRestoreRetryDelayMs: 100,
      maxTrayLossRestoreRetries: 2,
      onEmergencyRecoverWindow: emergencyRecover,
    });
    await h3.host.start();
    expect(await h3.dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    trayAlive3 = false;
    h3.bus.emit("tray.unavailable");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(dock3.show).toHaveBeenCalledTimes(3); // 1 initial + 2 retries
    expect(emergencyRecover).toHaveBeenCalledTimes(1);
    await h3.host.stop("quit");
  });

  it("[Round 2 P2] does not hide Dock when minimizing the last regular window or on app.hide() -> app.show()", async () => {
    let dockVisible = true;
    const dock: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible = false;
      }),
      show: vi.fn(async () => {
        dockVisible = true;
      }),
      isVisible: () => dockVisible,
    };

    const allWindows: MockWindow[] = [];
    const createdListeners = new Set<(win: TrackableWindowLike) => void>();
    const appActiveListeners = new Set<() => void>();
    const mainWindow = new MockWindow({ visible: true });
    allWindows.push(mainWindow);

    const { host, dockVisibility } = createTestHost({
      platform: "darwin",
      dock,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => true,
      isTrayAvailableSync: () => true,
      getAllWindows: () => allWindows,
      observeBrowserWindowCreated: (listener) => {
        createdListeners.add(listener);
        return () => createdListeners.delete(listener);
      },
      observeAppActivated: (listener) => {
        appActiveListeners.add(listener);
        return () => appActiveListeners.delete(listener);
      },
      isNoFocus: () => false,
    });
    await host.start();

    // Case A: Close main window while Mobile Companion is open, then minimize Mobile Companion.
    const companionWin = new MockWindow({ visible: false });
    allWindows.push(companionWin);
    for (const l of createdListeners) l(companionWin);
    companionWin.show();

    mainWindow.hide();
    expect(await dockVisibility.handleMainWindowClosedToHide(mainWindow)).toBe(
      false,
    );
    expect(dockVisible).toBe(true);

    // Minimizing emits `minimize` + `hide` on macOS: must NOT hide the Dock!
    companionWin.minimize();
    await Promise.resolve();
    await Promise.resolve();
    expect(dock.hide).not.toHaveBeenCalled();
    expect(dockVisible).toBe(true);
    expect(dockVisibility.snapshot().dockHidden).toBe(false);

    // Restoring then genuinely closing Mobile Companion hides the Dock.
    companionWin.restore();
    companionWin.close();
    await vi.waitFor(() => expect(dock.hide).toHaveBeenCalledTimes(1));
    expect(dockVisible).toBe(false);

    // Case B: Main window open, user triggers app.hide() (Cmd+H -> window emits `hide` without close),
    // then app.show() / did-become-active: Dock must NEVER hide and stays visible throughout.
    mainWindow.show();
    await vi.waitFor(() => expect(dockVisible).toBe(true));
    vi.mocked(dock.hide).mockClear();

    mainWindow.hide(); // simulates macOS app.hide() hiding open windows without closing
    await Promise.resolve();
    await Promise.resolve();
    expect(dock.hide).not.toHaveBeenCalled();
    expect(dockVisible).toBe(true);

    // Simulate app.show() making the window visible + did-become-active.
    mainWindow.visible = true;
    for (const l of appActiveListeners) l();
    await Promise.resolve();
    expect(dockVisible).toBe(true);
    expect(dockVisibility.snapshot().dockHidden).toBe(false);

    await host.stop("quit");
  });

  it("[Round 2 P3] refuses to restore Dock on late SetupWindow show, setup.open, or activate during quit", async () => {
    let dockVisible = true;
    const dock: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible = false;
      }),
      show: vi.fn(async () => {
        dockVisible = true;
      }),
      isVisible: () => dockVisible,
    };
    const allWindows: MockWindow[] = [];
    const createdListeners = new Set<(win: TrackableWindowLike) => void>();

    const { host, bus, dockVisibility } = createTestHost({
      platform: "darwin",
      dock,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => true,
      isTrayAvailableSync: () => true,
      getAllWindows: () => allWindows,
      observeBrowserWindowCreated: (listener) => {
        createdListeners.add(listener);
        return () => createdListeners.delete(listener);
      },
      isNoFocus: () => false,
    });

    // Before start(), restoreDock is a strict no-op.
    expect(await dockVisibility.restoreDock("activate")).toBe(false);
    expect(dock.show).not.toHaveBeenCalled();

    await host.start();
    const setupWin = new MockWindow({ visible: false });
    allWindows.push(setupWin);
    for (const l of createdListeners) l(setupWin);

    expect(await dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    expect(dockVisible).toBe(false);

    // Enter quit phase -> late setup window show, setup.open, and activate MUST NOT call dock.show().
    dockVisibility.prepareQuit();
    setupWin.show();
    bus.emit("setup.open");
    expect(await dockVisibility.restoreDock("activate")).toBe(false);
    expect(await dockVisibility.restoreDock("window_show")).toBe(false);
    await Promise.resolve();
    expect(dock.show).not.toHaveBeenCalled();

    await host.stop("quit");
    expect(await dockVisibility.restoreDock("activate")).toBe(false);
    expect(dock.show).not.toHaveBeenCalled();
  });

  it("[Round 3 P1] guards closing the emergency window after backoff exhaustion, handles hung dock.show() via timeout, and clears all timers on quit or no-focus", async () => {
    vi.useFakeTimers();

    // Case 1: Exhaust backoff -> emergency window opens -> native dock.show()
    // recovers -> closing emergency window restores Dock and allows hide cleanly.
    let trayAlive = true;
    let dockVisible = true;
    let showShouldFail = true;
    const mainWin = new MockWindow({ visible: false });
    const emergencyRecover = vi.fn(() => {
      mainWin.show();
    });
    const dock1: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible = false;
      }),
      show: vi.fn(() => {
        if (showShouldFail) {
          return Promise.reject(new Error("transient dock show failure"));
        }
        dockVisible = true;
        return Promise.resolve();
      }),
      isVisible: () => dockVisible,
    };

    const h1 = createTestHost({
      platform: "darwin",
      dock: dock1,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => trayAlive,
      isTrayAvailableSync: () => trayAlive,
      getAllWindows: () => [mainWin],
      isNoFocus: () => false,
      trayHealthIntervalMs: 250,
      trayLossRestoreRetryDelayMs: 100,
      maxTrayLossRestoreRetries: 2,
      lowFreqRecoveryIntervalMs: 5_000,
      onEmergencyRecoverWindow: emergencyRecover,
    });
    await h1.host.start();

    expect(await h1.dockVisibility.handleMainWindowClosedToHide(mainWin)).toBe(
      true,
    );
    expect(dockVisible).toBe(false);

    // Destroy tray -> exhaust initial + 2 retries -> emergency window pops open.
    trayAlive = false;
    h1.bus.emit("tray.unavailable");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(emergencyRecover).toHaveBeenCalledTimes(1);
    expect(mainWin.isVisible()).toBe(true);
    expect(dockVisible).toBe(false);
    expect(h1.dockVisibility.snapshot().dockHidden).toBe(true);

    // Case 1a: While dock.show() is STILL failing, closing the emergency window
    // MUST return "keep-open" so the last entry point is never hidden.
    const blockedDecision =
      await h1.dockVisibility.resolveMainWindowCloseDecision(mainWin);
    expect(blockedDecision).toBe("keep-open");
    expect(mainWin.isVisible()).toBe(true);
    expect(dockVisible).toBe(false);
    expect(
      h1.logs.some(
        (entry) =>
          entry.event === "dock_visibility.close_blocked_no_entry_point",
      ),
    ).toBe(true);

    // Low-frequency watch checks quietly without re-invoking emergencyRecover
    // (no focus-stealing loop while emergency window is already open).
    await vi.advanceTimersByTimeAsync(5_100);
    expect(emergencyRecover).toHaveBeenCalledTimes(1);

    // Case 1b: Native dock.show() recovers -> closing the emergency window now
    // restores Dock, returns "hide", clears all timers, and skips dock.hide().
    showShouldFail = false;
    const allowDecision =
      await h1.dockVisibility.resolveMainWindowCloseDecision(mainWin);
    expect(allowDecision).toBe("hide");
    expect(dockVisible).toBe(true);
    expect(h1.dockVisibility.snapshot().dockHidden).toBe(false);
    mainWin.hide();
    expect(await h1.dockVisibility.handleMainWindowClosedToHide(mainWin)).toBe(
      false,
    );
    expect(dockVisible).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await h1.host.stop("quit");

    // Case 2: Permanently pending dock.show() times out within dockShowTimeoutMs
    // and triggers emergency window recovery without waiting >13 s.
    let trayAlive2 = true;
    let dockVisible2 = true;
    const mainWin2 = new MockWindow({ visible: false });
    const emergencyRecover2 = vi.fn(() => {
      mainWin2.show();
    });
    const dock2: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible2 = false;
      }),
      show: vi.fn(() => new Promise<void>(() => {})),
      isVisible: () => dockVisible2,
    };
    let noFocus2 = false;
    const h2 = createTestHost({
      platform: "darwin",
      dock: dock2,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => trayAlive2,
      isTrayAvailableSync: () => trayAlive2,
      getAllWindows: () => [mainWin2],
      isNoFocus: () => noFocus2,
      trayHealthIntervalMs: 250,
      trayLossRestoreRetryDelayMs: 200,
      maxTrayLossRestoreRetries: 2,
      lowFreqRecoveryIntervalMs: 5_000,
      dockShowTimeoutMs: 1_500,
      onEmergencyRecoverWindow: emergencyRecover2,
    });
    await h2.host.start();
    expect(await h2.dockVisibility.handleMainWindowClosedToHide(mainWin2)).toBe(
      true,
    );
    trayAlive2 = false;
    h2.bus.emit("tray.unavailable");

    // Hung show() times out at 1,500 ms and immediately opens emergency window.
    await vi.advanceTimersByTimeAsync(1_600);
    expect(emergencyRecover2).toHaveBeenCalledTimes(1);
    expect(mainWin2.isVisible()).toBe(true);

    // Entering LINGER_NO_FOCUS=1 immediately clears all timers on next tick.
    noFocus2 = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(vi.getTimerCount()).toBe(0);

    // Also verify prepareQuit() clears all active recovery timers synchronously.
    noFocus2 = false;
    trayAlive2 = true;
    dockVisible2 = true;
    mainWin2.hide();
    expect(await h2.dockVisibility.handleMainWindowClosedToHide(mainWin2)).toBe(
      true,
    );
    trayAlive2 = false;
    h2.bus.emit("tray.unavailable");
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    h2.dockVisibility.prepareQuit();
    expect(vi.getTimerCount()).toBe(0);
    await h2.host.stop("quit");
  });

  it("[Round 3 P2] never hides Dock when a window closes during app.hide() and reconciles visible regular windows that missed show/focus with single-flight backoff", async () => {
    vi.useFakeTimers();
    let nowMs = 10_000;
    let appHidden = false;
    let dockVisible = true;
    let rejectShowCount = 0;
    const dock: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible = false;
      }),
      show: vi.fn(() => {
        if (rejectShowCount > 0) {
          rejectShowCount -= 1;
          return Promise.reject(new Error("temporary show failure"));
        }
        dockVisible = true;
        return Promise.resolve();
      }),
      isVisible: () => dockVisible,
    };

    const allWindows: MockWindow[] = [];
    const createdListeners = new Set<(win: TrackableWindowLike) => void>();
    const mainWin = new MockWindow({ visible: true });
    allWindows.push(mainWin);

    const { host, dockVisibility } = createTestHost({
      platform: "darwin",
      dock,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => true,
      isTrayAvailableSync: () => true,
      isAppHidden: () => appHidden,
      getAllWindows: () => allWindows,
      observeBrowserWindowCreated: (listener) => {
        createdListeners.add(listener);
        return () => createdListeners.delete(listener);
      },
      isNoFocus: () => false,
      trayHealthIntervalMs: 250,
      trayLossRestoreRetryDelayMs: 400,
      now: () => nowMs,
    });
    await host.start();

    // Case A: Main + Mobile Companion open -> app.hide() (Cmd+H) makes both
    // windows transiently report isVisible=false & isMinimized=false -> closing
    // Mobile Companion during app.hide() MUST NOT hide Dock -> app.show() (with
    // NO show/did-become-active/focus events) keeps Dock visible!
    const companionWin = new MockWindow({ visible: false });
    allWindows.push(companionWin);
    for (const l of createdListeners) l(companionWin);
    companionWin.show();

    appHidden = true;
    mainWin.visible = false;
    companionWin.visible = false;

    companionWin.close();
    await Promise.resolve();
    await Promise.resolve();
    expect(dock.hide).not.toHaveBeenCalled();
    expect(dockVisible).toBe(true);
    expect(dockVisibility.snapshot().dockHidden).toBe(false);

    // Closing main window while app.hide() is still active also must not hide Dock.
    expect(await dockVisibility.handleMainWindowClosedToHide(mainWin)).toBe(
      false,
    );
    expect(dock.hide).not.toHaveBeenCalled();

    // app.show() restores visibility with no show/focus events emitted.
    appHidden = false;
    mainWin.visible = true;
    expect(dockVisible).toBe(true);
    expect(dockVisibility.snapshot().dockHidden).toBe(false);

    // Case B: Dock is hidden -> an offscreen window and transient overlay stay
    // visible (must NOT restore Dock), then a regular popup becomes visible
    // WITHOUT emitting show/focus -> health watch restores with backoff!
    mainWin.visible = false;
    expect(await dockVisibility.handleMainWindowClosedToHide(mainWin)).toBe(
      true,
    );
    expect(dockVisible).toBe(false);

    const offscreenWin = new MockWindow({ visible: true, offscreen: true });
    allWindows.push(offscreenWin);
    for (const l of createdListeners) l(offscreenWin);
    expect(isRegularInteractiveWindow(offscreenWin)).toBe(false);

    nowMs += 300;
    await vi.advanceTimersByTimeAsync(300);
    expect(dock.show).not.toHaveBeenCalled();
    expect(dockVisible).toBe(false);

    // Regular popup becomes visible silently (no show/focus events), and first
    // dock.show() fails -> backoff prevents hammering every 250 ms.
    rejectShowCount = 1;
    const silentPopup = new MockWindow({ visible: false });
    allWindows.push(silentPopup);
    for (const l of createdListeners) l(silentPopup);
    silentPopup.visible = true;

    nowMs += 250;
    await vi.advanceTimersByTimeAsync(250);
    expect(dock.show).toHaveBeenCalledTimes(1);
    expect(dockVisible).toBe(false);

    // 250 ms later (< 400 ms backoff): MUST NOT hammer dock.show() again yet!
    nowMs += 250;
    await vi.advanceTimersByTimeAsync(250);
    expect(dock.show).toHaveBeenCalledTimes(1);

    // Past 400 ms backoff: next tick retries and restores Dock cleanly!
    nowMs += 250;
    await vi.advanceTimersByTimeAsync(250);
    expect(dock.show).toHaveBeenCalledTimes(2);
    expect(dockVisible).toBe(true);
    expect(dockVisibility.snapshot().dockHidden).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    await host.stop("quit");
  });

  it("[Round 3 P3-1] syncs external native Dock visibility without issuing redundant app.dock.show() calls on tray loss or retry timers", async () => {
    vi.useFakeTimers();

    // Case 1: Native Dock is already externally restored when tray.unavailable arrives.
    let trayAlive = true;
    let dockVisible = true;
    const dock1: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible = false;
      }),
      show: vi.fn(async () => {
        dockVisible = true;
      }),
      isVisible: () => dockVisible,
    };
    const h1 = createTestHost({
      platform: "darwin",
      dock: dock1,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => trayAlive,
      isTrayAvailableSync: () => trayAlive,
      isMainWindowVisible: () => false,
      isNoFocus: () => false,
      trayHealthIntervalMs: 250,
    });
    await h1.host.start();
    expect(await h1.dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    expect(h1.dockVisibility.snapshot().dockHidden).toBe(true);

    // External macOS event already made Dock visible before tray dies.
    dockVisible = true;
    trayAlive = false;
    h1.bus.emit("tray.unavailable");
    await Promise.resolve();
    expect(dock1.show).not.toHaveBeenCalled();
    expect(h1.dockVisibility.snapshot().dockHidden).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await h1.host.stop("quit");

    // Case 2: First tray-loss show() rejects and schedules backoff retry; before
    // retry fires, native Dock becomes visible externally -> retry syncs and
    // clears all timers with 0 redundant dock.show() calls.
    let trayAlive2 = true;
    let dockVisible2 = true;
    const dock2: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible2 = false;
      }),
      show: vi.fn(() => Promise.reject(new Error("initial show failed"))),
      isVisible: () => dockVisible2,
    };
    const h2 = createTestHost({
      platform: "darwin",
      dock: dock2,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => trayAlive2,
      isTrayAvailableSync: () => trayAlive2,
      isMainWindowVisible: () => false,
      isNoFocus: () => false,
      trayHealthIntervalMs: 1_000,
      trayLossRestoreRetryDelayMs: 200,
    });
    await h2.host.start();
    expect(await h2.dockVisibility.handleMainWindowClosedToHide()).toBe(true);

    trayAlive2 = false;
    h2.bus.emit("tray.unavailable");
    await Promise.resolve();
    await Promise.resolve();
    expect(dock2.show).toHaveBeenCalledTimes(1);

    // Native Dock becomes visible externally before the 200 ms retry fires.
    dockVisible2 = true;
    await vi.advanceTimersByTimeAsync(250);
    expect(dock2.show).toHaveBeenCalledTimes(1);
    expect(h2.dockVisibility.snapshot().dockHidden).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await h2.host.stop("quit");
  });

  it("[Round 3 P3-2] fences pre-quit in-flight async dock.show() so resolution or rejection after prepareQuit() emits no logs, snapshots, or retries", async () => {
    vi.useFakeTimers();

    // Case 1: Resolve after prepareQuit().
    let resolveShow!: () => void;
    let dockVisible = true;
    const dock1: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible = false;
      }),
      show: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveShow = () => {
              dockVisible = true;
              resolve();
            };
          }),
      ),
      isVisible: () => dockVisible,
    };
    const emitted1: Array<{ dockHidden: boolean }> = [];
    const h1 = createTestHost({
      platform: "darwin",
      dock: dock1,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => true,
      isTrayAvailableSync: () => true,
      isNoFocus: () => false,
    });
    h1.bus.on("dock-visibility.changed", (s) =>
      emitted1.push({ dockHidden: s.dockHidden }),
    );
    await h1.host.start();
    expect(await h1.dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    emitted1.length = 0;

    const inFlightResolve = h1.dockVisibility.restoreDock("activate");
    h1.dockVisibility.prepareQuit();
    resolveShow();
    expect(await inFlightResolve).toBe(false);
    expect(emitted1).toEqual([]);
    expect(
      h1.logs.some((entry) => entry.event === "dock_visibility.restored"),
    ).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await h1.host.stop("quit");

    // Case 2: Reject after prepareQuit() while tray is unavailable -> no logs,
    // no snapshot push, no retry timer, no emergency window callback.
    let rejectShow!: (err: Error) => void;
    let dockVisible2 = true;
    const emergencyRecover = vi.fn();
    const dock2: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible2 = false;
      }),
      show: vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectShow = reject;
          }),
      ),
      isVisible: () => dockVisible2,
    };
    const emitted2: Array<{ dockHidden: boolean }> = [];
    let trayAlive2 = true;
    const h2 = createTestHost({
      platform: "darwin",
      dock: dock2,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => trayAlive2,
      isTrayAvailableSync: () => trayAlive2,
      isNoFocus: () => false,
      onEmergencyRecoverWindow: emergencyRecover,
    });
    h2.bus.on("dock-visibility.changed", (s) =>
      emitted2.push({ dockHidden: s.dockHidden }),
    );
    await h2.host.start();
    expect(await h2.dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    emitted2.length = 0;
    trayAlive2 = false;
    const inFlightReject = h2.dockVisibility.restoreDock("tray_unavailable");
    expect(dock2.show).toHaveBeenCalledTimes(1);
    h2.dockVisibility.prepareQuit();
    rejectShow(new Error("late failure after quit"));
    expect(await inFlightReject).toBe(false);
    expect(emitted2).toEqual([]);
    expect(
      h2.logs.some((entry) => entry.event === "dock_visibility.show_failed"),
    ).toBe(false);
    expect(emergencyRecover).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await h2.host.stop("quit");
  });
});
