import { EventEmitter } from "node:events";
import path from "node:path";
import { queryObjects } from "node:v8";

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

  it("[Round 4 P1] returns keep-open when only a minimized auxiliary window exists without tray/Dock, preserves main window during app.hide() close waits without focus-stealing loops, and hides cleanly after native Dock recovers", async () => {
    vi.useFakeTimers();

    // Case 1: Tray and Dock both unavailable -> emergency main window is open,
    // Mobile Companion is opened and minimized -> closing the emergency main
    // window MUST return "keep-open" instead of treating the minimized window
    // as an accessible entry point; once native Dock recovers, closing hides.
    let trayAlive1 = true;
    let dockVisible1 = true;
    let showShouldFail1 = true;
    const mainWin1 = new MockWindow({ visible: false });
    const companionWin1 = new MockWindow({ visible: false });
    const allWindows1: MockWindow[] = [mainWin1];
    const createdListeners1 = new Set<(win: TrackableWindowLike) => void>();
    const emergencyRecover1 = vi.fn(() => {
      mainWin1.show();
    });
    const dock1: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible1 = false;
      }),
      show: vi.fn(() => {
        if (showShouldFail1) {
          return Promise.reject(new Error("dock show unavailable"));
        }
        dockVisible1 = true;
        return Promise.resolve();
      }),
      isVisible: () => dockVisible1,
    };

    const h1 = createTestHost({
      platform: "darwin",
      dock: dock1,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => trayAlive1,
      isTrayAvailableSync: () => trayAlive1,
      getAllWindows: () => allWindows1,
      observeBrowserWindowCreated: (listener) => {
        createdListeners1.add(listener);
        return () => createdListeners1.delete(listener);
      },
      isNoFocus: () => false,
      trayHealthIntervalMs: 250,
      trayLossRestoreRetryDelayMs: 100,
      maxTrayLossRestoreRetries: 2,
      lowFreqRecoveryIntervalMs: 5_000,
      onEmergencyRecoverWindow: emergencyRecover1,
    });
    await h1.host.start();

    expect(await h1.dockVisibility.handleMainWindowClosedToHide(mainWin1)).toBe(
      true,
    );
    expect(dockVisible1).toBe(false);

    trayAlive1 = false;
    h1.bus.emit("tray.unavailable");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(emergencyRecover1).toHaveBeenCalledTimes(1);
    expect(mainWin1.isVisible()).toBe(true);

    // Open and minimize auxiliary Mobile Companion window.
    allWindows1.push(companionWin1);
    for (const listener of createdListeners1) listener(companionWin1);
    companionWin1.show();
    companionWin1.minimize();
    expect(companionWin1.isMinimized()).toBe(true);
    expect(companionWin1.isVisible()).toBe(false);

    // Closing the emergency main window must return "keep-open".
    expect(
      await h1.dockVisibility.resolveMainWindowCloseDecision(mainWin1),
    ).toBe("keep-open");
    expect(mainWin1.isVisible()).toBe(true);
    expect(dockVisible1).toBe(false);

    // Two low-frequency watch ticks do not loop emergency recovery while mainWin1 stays open.
    await vi.advanceTimersByTimeAsync(10_500);
    expect(emergencyRecover1).toHaveBeenCalledTimes(1);

    // Native Dock recovers -> closing mainWin1 now restores Dock and returns "hide".
    showShouldFail1 = false;
    expect(
      await h1.dockVisibility.resolveMainWindowCloseDecision(mainWin1),
    ).toBe("hide");
    expect(dockVisible1).toBe(true);
    expect(h1.dockVisibility.snapshot().dockHidden).toBe(false);
    mainWin1.hide();
    expect(await h1.dockVisibility.handleMainWindowClosedToHide(mainWin1)).toBe(
      false,
    );
    expect(dockVisible1).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await h1.host.stop("quit");

    // Case 2: Only emergency main window exists without tray/Dock -> user starts
    // closing it and app.hide() happens while close_guard awaits dock.show() ->
    // close_guard MUST return "keep-open" (preserving the window for app.show()),
    // low-frequency ticks MUST NOT steal focus while app.isHidden() is true, and
    // once native Dock recovers after app.show(), closing hides cleanly.
    let trayAlive2 = true;
    let dockVisible2 = true;
    let appHidden2 = false;
    let showMode2: "reject" | "delay_reject" | "succeed" = "reject";
    const mainWin2 = new MockWindow({ visible: false });
    const emergencyRecover2 = vi.fn(() => {
      mainWin2.show();
    });
    const dock2: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible2 = false;
      }),
      show: vi.fn(() => {
        if (showMode2 === "succeed") {
          dockVisible2 = true;
          return Promise.resolve();
        }
        if (showMode2 === "delay_reject") {
          return new Promise<void>((_resolve, reject) => {
            setTimeout(
              () => reject(new Error("delayed close_guard failure")),
              1_100,
            );
          });
        }
        return Promise.reject(new Error("dock show unavailable"));
      }),
      isVisible: () => dockVisible2,
    };

    const h2 = createTestHost({
      platform: "darwin",
      dock: dock2,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => trayAlive2,
      isTrayAvailableSync: () => trayAlive2,
      isAppHidden: () => appHidden2,
      getAllWindows: () => [mainWin2],
      isNoFocus: () => false,
      trayHealthIntervalMs: 250,
      trayLossRestoreRetryDelayMs: 100,
      maxTrayLossRestoreRetries: 2,
      lowFreqRecoveryIntervalMs: 5_000,
      onEmergencyRecoverWindow: emergencyRecover2,
    });
    await h2.host.start();

    expect(await h2.dockVisibility.handleMainWindowClosedToHide(mainWin2)).toBe(
      true,
    );
    trayAlive2 = false;
    h2.bus.emit("tray.unavailable");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(emergencyRecover2).toHaveBeenCalledTimes(1);
    expect(mainWin2.isVisible()).toBe(true);

    // Start close_guard with a delayed rejection; call app.hide() during wait.
    showMode2 = "delay_reject";
    const closeDecisionPromise =
      h2.dockVisibility.resolveMainWindowCloseDecision(mainWin2);
    await vi.advanceTimersByTimeAsync(300);
    appHidden2 = true;
    mainWin2.visible = false;

    await vi.advanceTimersByTimeAsync(1_000);
    expect(await closeDecisionPromise).toBe("keep-open");

    // Two low-frequency watch cycles while app.hide() stays active must NOT
    // re-invoke emergencyRecover2 (no focus-stealing loop).
    showMode2 = "reject";
    await vi.advanceTimersByTimeAsync(10_500);
    expect(emergencyRecover2).toHaveBeenCalledTimes(1);

    // User triggers app.show(): preserved main window is back immediately.
    appHidden2 = false;
    mainWin2.visible = true;
    expect(mainWin2.isVisible()).toBe(true);

    // Once native Dock recovers, closing mainWin2 hides cleanly and clears timers.
    showMode2 = "succeed";
    expect(
      await h2.dockVisibility.resolveMainWindowCloseDecision(mainWin2),
    ).toBe("hide");
    expect(dockVisible2).toBe(true);
    expect(h2.dockVisibility.snapshot().dockHidden).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await h2.host.stop("quit");

    // Case 3: If mainWin was legitimately hidden while companionWin was visible
    // and accessible, and then companionWin is minimized (leaving no accessible
    // regular window without tray/Dock), low-frequency recovery brings mainWin back.
    let trayAlive3 = true;
    let dockVisible3 = true;
    const mainWin3 = new MockWindow({ visible: false });
    const companionWin3 = new MockWindow({ visible: false });
    const allWindows3: MockWindow[] = [mainWin3];
    const createdListeners3 = new Set<(win: TrackableWindowLike) => void>();
    const emergencyRecover3 = vi.fn(() => {
      mainWin3.show();
    });
    const dock3: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible3 = false;
      }),
      show: vi.fn(() => Promise.reject(new Error("dock show unavailable"))),
      isVisible: () => dockVisible3,
    };
    const h3 = createTestHost({
      platform: "darwin",
      dock: dock3,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => trayAlive3,
      isTrayAvailableSync: () => trayAlive3,
      getAllWindows: () => allWindows3,
      observeBrowserWindowCreated: (listener) => {
        createdListeners3.add(listener);
        return () => createdListeners3.delete(listener);
      },
      isNoFocus: () => false,
      trayHealthIntervalMs: 250,
      trayLossRestoreRetryDelayMs: 100,
      maxTrayLossRestoreRetries: 2,
      lowFreqRecoveryIntervalMs: 5_000,
      onEmergencyRecoverWindow: emergencyRecover3,
    });
    await h3.host.start();
    expect(await h3.dockVisibility.handleMainWindowClosedToHide(mainWin3)).toBe(
      true,
    );
    trayAlive3 = false;
    h3.bus.emit("tray.unavailable");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(emergencyRecover3).toHaveBeenCalledTimes(1);

    allWindows3.push(companionWin3);
    for (const listener of createdListeners3) listener(companionWin3);
    companionWin3.show();

    // Closing mainWin3 is allowed because companionWin3 is visibly accessible.
    expect(
      await h3.dockVisibility.resolveMainWindowCloseDecision(mainWin3),
    ).toBe("hide");
    mainWin3.hide();
    expect(await h3.dockVisibility.handleMainWindowClosedToHide(mainWin3)).toBe(
      false,
    );

    // Minimizing companionWin3 removes the last accessible regular window ->
    // low-frequency recovery brings mainWin3 back on the next tick.
    companionWin3.minimize();
    await vi.advanceTimersByTimeAsync(5_100);
    expect(emergencyRecover3).toHaveBeenCalledTimes(2);
    expect(mainWin3.isVisible()).toBe(true);
    await h3.host.stop("quit");
  });

  it("[Round 4 P2] re-hides Dock with cooldown retry when a timed-out module dock.show() settles late after a newer valid close, without overriding independent external dock.show()", async () => {
    vi.useFakeTimers();

    // Case 1: Reopen dock.show() hangs past 3s timeout -> user closes main
    // window while pending -> timeout allows hide -> delayed module dock.show()
    // finally runs natively and resolves late -> module re-evaluates hide
    // intent and re-hides Dock past the 1s native cooldown.
    let nowMs = 10_000;
    let dockVisible = true;
    let lastNativeShowAtMs = -Infinity;
    let releaseHungShow!: () => void;
    const mainWin = new MockWindow({ visible: false });

    const dock1: DockHostApi = {
      hide: vi.fn(() => {
        if (nowMs - lastNativeShowAtMs < 1_000) {
          return;
        }
        dockVisible = false;
      }),
      show: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            releaseHungShow = () => {
              dockVisible = true;
              lastNativeShowAtMs = nowMs;
              resolve();
            };
          }),
      ),
      isVisible: () => dockVisible,
    };

    const h1 = createTestHost({
      platform: "darwin",
      dock: dock1,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => true,
      isTrayAvailableSync: () => true,
      getAllWindows: () => [mainWin],
      isNoFocus: () => false,
      hideCooldownMs: 1_100,
      hideRetryDelayMs: 200,
      trayHealthIntervalMs: 250,
      dockShowTimeoutMs: 3_000,
      now: () => nowMs,
    });
    await h1.host.start();

    expect(await h1.dockVisibility.handleMainWindowClosedToHide(mainWin)).toBe(
      true,
    );
    expect(dockVisible).toBe(false);
    expect(h1.dockVisibility.snapshot().dockHidden).toBe(true);

    // Menu reopen triggers dock.show() that hangs >3s.
    nowMs += 666;
    mainWin.visible = true;
    const hungRestore = h1.dockVisibility.restoreDock("window_show");
    expect(dock1.show).toHaveBeenCalledTimes(1);

    // User closes main window again while dock.show() is still hanging.
    nowMs += 468;
    mainWin.visible = false;
    const closeHide = h1.dockVisibility.handleMainWindowClosedToHide(mainWin);

    // 3s timeout fires -> hungRestore resolves false -> closeHide hides Dock.
    nowMs += 3_000;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await hungRestore).toBe(false);
    expect(await closeHide).toBe(true);
    expect(dockVisible).toBe(false);
    expect(h1.dockVisibility.snapshot().dockHidden).toBe(true);

    // Later, the timed-out module dock.show() finally takes effect natively.
    nowMs += 500;
    releaseHungShow();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Immediately after late native show (inside 1s cooldown): truthfully
    // reflects dockHidden=false while cooldown retry is scheduled.
    expect(dockVisible).toBe(true);
    expect(h1.dockVisibility.snapshot().dockHidden).toBe(false);

    // Advance past 1.1s cooldown -> module re-hides Dock cleanly!
    nowMs += 1_150;
    await vi.advanceTimersByTimeAsync(1_150);
    expect(dockVisible).toBe(false);
    expect(h1.dockVisibility.snapshot().dockHidden).toBe(true);
    await h1.host.stop("quit");

    // Case 2 (Control): Independent external native dock.show() is synced and
    // NEVER overridden by re-hiding.
    let dockVisible2 = true;
    const mainWin2 = new MockWindow({ visible: false });
    const dock2: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible2 = false;
      }),
      show: vi.fn(async () => {
        dockVisible2 = true;
      }),
      isVisible: () => dockVisible2,
    };
    const h2 = createTestHost({
      platform: "darwin",
      dock: dock2,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => true,
      isTrayAvailableSync: () => true,
      getAllWindows: () => [mainWin2],
      isNoFocus: () => false,
      trayHealthIntervalMs: 250,
    });
    await h2.host.start();
    expect(await h2.dockVisibility.handleMainWindowClosedToHide(mainWin2)).toBe(
      true,
    );
    expect(dock2.hide).toHaveBeenCalledTimes(1);
    expect(dockVisible2).toBe(false);

    // External native show makes Dock visible with no timed-out module show.
    dockVisible2 = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(dockVisible2).toBe(true);
    expect(h2.dockVisibility.snapshot().dockHidden).toBe(false);
    expect(dock2.hide).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await h2.host.stop("quit");

    // Case 3 (Control): If a newer normal restore request occurs after close,
    // a late-settling timed-out module dock.show() must NOT re-hide the Dock.
    let dockVisible3 = true;
    let releaseHung3!: () => void;
    let showCount3 = 0;
    const mainWin3 = new MockWindow({ visible: false });
    const dock3: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible3 = false;
      }),
      show: vi.fn(() => {
        showCount3 += 1;
        if (showCount3 === 1) {
          return new Promise<void>((resolve) => {
            releaseHung3 = () => {
              dockVisible3 = true;
              resolve();
            };
          });
        }
        dockVisible3 = true;
        return Promise.resolve();
      }),
      isVisible: () => dockVisible3,
    };
    const h3 = createTestHost({
      platform: "darwin",
      dock: dock3,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => true,
      isTrayAvailableSync: () => true,
      getAllWindows: () => [mainWin3],
      isNoFocus: () => false,
      dockShowTimeoutMs: 3_000,
    });
    await h3.host.start();
    expect(await h3.dockVisibility.handleMainWindowClosedToHide(mainWin3)).toBe(
      true,
    );
    const hung3 = h3.dockVisibility.restoreDock("window_show");
    const close3 = h3.dockVisibility.handleMainWindowClosedToHide(mainWin3);
    await vi.advanceTimersByTimeAsync(3_050);
    expect(await hung3).toBe(false);
    expect(await close3).toBe(true);
    expect(dockVisible3).toBe(false);

    // Newer normal restore request supersedes the close intent.
    expect(await h3.dockVisibility.restoreDock("activate")).toBe(true);
    expect(dockVisible3).toBe(true);
    const hidesBeforeLate = vi.mocked(dock3.hide).mock.calls.length;
    releaseHung3();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(dockVisible3).toBe(true);
    expect(vi.mocked(dock3.hide).mock.calls.length).toBe(hidesBeforeLate);
    await h3.host.stop("quit");
  });

  it("[Round 4 P3-1] isolates per-request timeout handles across stop/start generations so old resolve or reject never cancels the new generation timeout", async () => {
    vi.useFakeTimers();

    for (const settlement of ["resolve", "reject"] as const) {
      let trayAlive = true;
      let dockVisible = true;
      let showCall = 0;
      let settleFirst!: () => void;
      const mainWin = new MockWindow({ visible: false });
      const emergencyRecover = vi.fn(() => {
        mainWin.show();
      });
      const dock: DockHostApi = {
        hide: vi.fn(() => {
          dockVisible = false;
        }),
        show: vi.fn(() => {
          showCall += 1;
          if (showCall === 1) {
            return new Promise<void>((resolve, reject) => {
              settleFirst =
                settlement === "resolve"
                  ? resolve
                  : () => reject(new Error("old generation rejected"));
            });
          }
          return new Promise<void>(() => {});
        }),
        isVisible: () => dockVisible,
      };

      const { host, logs, dockVisibility } = createTestHost({
        platform: "darwin",
        dock,
        configPatch: { hideDockOnClose: true },
        checkTrayAvailable: async () => trayAlive,
        isTrayAvailableSync: () => trayAlive,
        getAllWindows: () => [mainWin],
        isNoFocus: () => false,
        trayHealthIntervalMs: 250,
        dockShowTimeoutMs: 3_000,
        onEmergencyRecoverWindow: emergencyRecover,
      });

      // Generation 1: hide Dock, destroy tray, leave first show() pending.
      await dockVisibility.start(host.ctx);
      expect(await dockVisibility.handleMainWindowClosedToHide(mainWin)).toBe(
        true,
      );
      trayAlive = false;
      const gen1Restore = dockVisibility.restoreDock("tray_unavailable");
      expect(dock.show).toHaveBeenCalledTimes(1);

      // Stop and reuse the same module instance for Generation 2.
      await dockVisibility.stop();
      expect(await gen1Restore).toBe(false);

      trayAlive = true;
      dockVisible = true;
      mainWin.visible = false;
      await dockVisibility.start(host.ctx);
      expect(await dockVisibility.handleMainWindowClosedToHide(mainWin)).toBe(
        true,
      );
      trayAlive = false;
      void dockVisibility.restoreDock("tray_unavailable");
      expect(dock.show).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(2); // health watch + gen2 timeout

      // Old generation promise settles right away -> MUST NOT cancel gen2's timeout.
      settleFirst();
      await Promise.resolve();
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(2);
      expect(
        logs.some((entry) => entry.event === "dock_visibility.show_failed"),
      ).toBe(false);

      // Gen 2's 3s timeout fires cleanly and invokes emergency window recovery!
      await vi.advanceTimersByTimeAsync(3_100);
      expect(emergencyRecover).toHaveBeenCalledTimes(1);
      expect(mainWin.isVisible()).toBe(true);

      await dockVisibility.stop();
    }
  });

  it("[Round 4 P3-2] actively cancels pending dock.show() timeout and resolves waiters immediately on external restore, dynamic no-focus, prepareQuit, and stop", async () => {
    vi.useFakeTimers();

    // Case 1: External native Dock restore cancels pending show timeout on the
    // very next watch tick (far earlier than 3,000 ms) with zero show_failed logs.
    let trayAlive1 = true;
    let dockVisible1 = true;
    let rejectHung1!: (err: Error) => void;
    const dock1: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible1 = false;
      }),
      show: vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectHung1 = reject;
          }),
      ),
      isVisible: () => dockVisible1,
    };
    const h1 = createTestHost({
      platform: "darwin",
      dock: dock1,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => trayAlive1,
      isTrayAvailableSync: () => trayAlive1,
      isNoFocus: () => false,
      trayHealthIntervalMs: 250,
      dockShowTimeoutMs: 3_000,
    });
    await h1.host.start();
    expect(await h1.dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    trayAlive1 = false;
    let waiter1Settled = false;
    const waiter1 = h1.dockVisibility
      .restoreDock("tray_unavailable")
      .then((res) => {
        waiter1Settled = true;
        return res;
      });
    expect(vi.getTimerCount()).toBe(2);

    // External native Dock becomes visible -> next 250ms tick clears all timers
    // and settles waiter1 well before the 3,000 ms timeout.
    dockVisible1 = true;
    await vi.advanceTimersByTimeAsync(260);
    expect(vi.getTimerCount()).toBe(0);
    expect(waiter1Settled).toBe(true);
    expect(await waiter1).toBe(false);
    expect(h1.dockVisibility.snapshot().dockHidden).toBe(false);

    // Advancing past 3,000 ms and late host rejection produce zero show_failed logs.
    await vi.advanceTimersByTimeAsync(3_500);
    rejectHung1(new Error("late failure after external restore"));
    await Promise.resolve();
    expect(
      h1.logs.some((entry) => entry.event === "dock_visibility.show_failed"),
    ).toBe(false);
    await h1.host.stop("quit");

    // Case 2: Dynamic no-focus cancels both initial hung tray_unavailable and
    // post-emergency hung window_show on the very next watch tick (< 3,000 ms).
    let trayAlive2 = true;
    let dockVisible2 = true;
    let noFocus2 = false;
    const mainWin2 = new MockWindow({ visible: false });
    const dock2: DockHostApi = {
      hide: vi.fn(() => {
        dockVisible2 = false;
      }),
      show: vi.fn(() => new Promise<void>(() => {})),
      isVisible: () => dockVisible2,
    };
    let postEmergencyWindowShowWaiter: Promise<boolean> | undefined;
    let postEmergencyWindowShowSettled = false;
    const h2 = createTestHost({
      platform: "darwin",
      dock: dock2,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => trayAlive2,
      isTrayAvailableSync: () => trayAlive2,
      getAllWindows: () => [mainWin2],
      isNoFocus: () => noFocus2,
      trayHealthIntervalMs: 250,
      dockShowTimeoutMs: 3_000,
      onEmergencyRecoverWindow: () => {
        // Mirrors WindowManagerModule.show() invoking onBeforeShow -> restoreDock("window_show").
        postEmergencyWindowShowWaiter = h2.dockVisibility
          .restoreDock("window_show")
          .then((res) => {
            postEmergencyWindowShowSettled = true;
            return res;
          });
        mainWin2.show();
      },
    });
    await h2.host.start();
    expect(await h2.dockVisibility.handleMainWindowClosedToHide(mainWin2)).toBe(
      true,
    );
    trayAlive2 = false;
    h2.bus.emit("tray.unavailable");

    // Let first hung tray_unavailable time out -> emergency window opens and
    // starts a second hung restoreDock("window_show") with a fresh 3,000 ms timer.
    await vi.advanceTimersByTimeAsync(3_050);
    expect(postEmergencyWindowShowWaiter).toBeDefined();
    expect(postEmergencyWindowShowSettled).toBe(false);
    const failedLogsBeforeNoFocus = h2.logs.filter(
      (entry) => entry.event === "dock_visibility.show_failed",
    ).length;
    expect(failedLogsBeforeNoFocus).toBe(1);

    // Flip no-focus dynamically -> next 250 ms tick drops active timers to 0
    // immediately and settles the post-emergency window_show waiter.
    noFocus2 = true;
    await vi.advanceTimersByTimeAsync(260);
    expect(vi.getTimerCount()).toBe(0);
    expect(postEmergencyWindowShowSettled).toBe(true);
    expect(await postEmergencyWindowShowWaiter).toBe(false);

    // Advancing well past 3,000 ms emits zero extra show_failed / window_show logs.
    await vi.advanceTimersByTimeAsync(3_500);
    expect(
      h2.logs.filter((entry) => entry.event === "dock_visibility.show_failed")
        .length,
    ).toBe(failedLogsBeforeNoFocus);
    await h2.host.stop("quit");

    // Case 3: prepareQuit() and stop() immediately clear timers AND settle
    // awaiting callers even when the host dock.show() Promise never settles.
    for (const lifecycleEnd of ["prepareQuit", "stop"] as const) {
      let dockVisible3 = true;
      const dock3: DockHostApi = {
        hide: vi.fn(() => {
          dockVisible3 = false;
        }),
        show: vi.fn(() => new Promise<void>(() => {})),
        isVisible: () => dockVisible3,
      };
      const h3 = createTestHost({
        platform: "darwin",
        dock: dock3,
        configPatch: { hideDockOnClose: true },
        checkTrayAvailable: async () => true,
        isTrayAvailableSync: () => true,
        isNoFocus: () => false,
        trayHealthIntervalMs: 250,
        dockShowTimeoutMs: 3_000,
      });
      await h3.host.start();
      expect(await h3.dockVisibility.handleMainWindowClosedToHide()).toBe(true);
      let waiter3Settled = false;
      const waiter3 = h3.dockVisibility.restoreDock("activate").then((res) => {
        waiter3Settled = true;
        return res;
      });
      expect(vi.getTimerCount()).toBe(2);

      if (lifecycleEnd === "prepareQuit") {
        h3.dockVisibility.prepareQuit();
      } else {
        await h3.host.stop("quit");
      }
      expect(vi.getTimerCount()).toBe(0);
      await Promise.resolve();
      expect(waiter3Settled).toBe(true);
      expect(await waiter3).toBe(false);

      await vi.advanceTimersByTimeAsync(3_500);
      expect(
        h3.logs.some(
          (entry) =>
            entry.event === "dock_visibility.show_failed" ||
            entry.event === "dock_visibility.restored",
        ),
      ).toBe(false);
      if (lifecycleEnd === "prepareQuit") {
        await h3.host.stop("quit");
      }
    }
  });

  it("releases timed-out restore requests while native Dock shows remain unsettled", async () => {
    vi.useFakeTimers();
    const h = createTestHost({
      platform: "darwin",
      dock: {
        hide: () => {},
        isVisible: () => false,
        show: () => new Promise<void>(() => {}),
      },
      checkTrayAvailable: () => true,
      isTrayAvailableSync: () => true,
      isNoFocus: () => false,
      trayHealthIntervalMs: 0,
      dockShowTimeoutMs: 10,
    });
    await h.host.start();
    // queryObjects collects before counting. Only the returned promise owns
    // its marker, and the fake Dock retains neither the show nor its resolver.
    class RestoreMarker {}
    function startRestore() {
      const pending = h.dockVisibility.restoreDock("window_show");
      void Object.defineProperty(pending, "marker", {
        value: new RestoreMarker(),
      });
    }
    try {
      startRestore();
      expect(queryObjects(RestoreMarker, { format: "count" })).toBe(1);
      vi.advanceTimersByTime(10);
      for (let i = 1; i < 20; i++) {
        startRestore();
        vi.advanceTimersByTime(10);
      }
      expect(
        h.logs.filter((entry) => entry.event === "dock_visibility.show_failed"),
      ).toHaveLength(20);
      expect(queryObjects(RestoreMarker, { format: "count" })).toBe(0);
    } finally {
      await h.host.stop("quit");
    }
  });

  it("keeps one poll of grace until the final timed-out restore settles", async () => {
    vi.useFakeTimers();
    let visible = false;
    const restores: Array<() => void> = [];
    const h = createTestHost({
      platform: "darwin",
      dock: {
        hide: () => {
          visible = false;
        },
        isVisible: () => visible,
        show: () =>
          new Promise<void>((resolve) => {
            restores.push(resolve);
          }),
      },
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: () => true,
      isTrayAvailableSync: () => true,
      isNoFocus: () => false,
      trayHealthIntervalMs: 250,
      dockShowTimeoutMs: 10,
    });
    await h.host.start();
    for (let i = 0; i < 20; i++) {
      const pending = h.dockVisibility.restoreDock("window_show");
      await vi.advanceTimersByTimeAsync(10);
      expect(await pending).toBe(false);
    }
    expect(restores).toHaveLength(20);
    expect(await h.dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    const oldest = restores.shift()!;
    for (const resolve of restores) resolve();
    await Promise.resolve();
    visible = true;
    await vi.advanceTimersByTimeAsync(250);
    expect(h.dockVisibility.snapshot().dockHidden).toBe(true);
    oldest();
    await vi.advanceTimersByTimeAsync(0);
    expect(visible).toBe(false);
    visible = true;
    await vi.advanceTimersByTimeAsync(250);
    expect(h.dockVisibility.snapshot().dockHidden).toBe(false);
    await h.host.stop("quit");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("[Round 5 P2] never re-hides an externally restored Dock when an earlier timed-out dock.show() settles (pure resolve, idempotent native show, or after-timeout close), while preserving late re-hide across a single poll tick", async () => {
    vi.useFakeTimers();

    // Cases 1 & 2: externalPureSettle & externalLate
    // Close -> reopen hangs dock.show() -> close -> 3s timeout & hide ->
    // independent external native show + sync -> old timed-out Promise settles
    // (either pure resolve without native show, or calling native show again)
    // -> past cooldown: zero new hide(), Dock stays visible, dockHidden=false, 0 timers.
    for (const mode of ["pure_settle", "idempotent_native_show"] as const) {
      let nowMs = 10_000;
      let dockVisible = true;
      let lastNativeShowAtMs = -Infinity;
      let releaseHung!: () => void;
      const mainWin = new MockWindow({ visible: false });

      const dock: DockHostApi = {
        hide: vi.fn(() => {
          if (nowMs - lastNativeShowAtMs < 1_000) {
            return;
          }
          dockVisible = false;
        }),
        show: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              releaseHung = () => {
                if (mode === "idempotent_native_show") {
                  dockVisible = true;
                  lastNativeShowAtMs = nowMs;
                }
                resolve();
              };
            }),
        ),
        isVisible: () => dockVisible,
      };

      const h = createTestHost({
        platform: "darwin",
        dock,
        configPatch: { hideDockOnClose: true },
        checkTrayAvailable: async () => true,
        isTrayAvailableSync: () => true,
        getAllWindows: () => [mainWin],
        isNoFocus: () => false,
        hideCooldownMs: 1_100,
        hideRetryDelayMs: 200,
        trayHealthIntervalMs: 250,
        dockShowTimeoutMs: 3_000,
        now: () => nowMs,
      });
      await h.host.start();

      expect(await h.dockVisibility.handleMainWindowClosedToHide(mainWin)).toBe(
        true,
      );
      expect(dockVisible).toBe(false);

      // Reopen triggers hung dock.show(), then user closes again before timeout.
      nowMs += 500;
      mainWin.visible = true;
      const hungRestore = h.dockVisibility.restoreDock("window_show");
      nowMs += 358;
      mainWin.visible = false;
      const closeHide = h.dockVisibility.handleMainWindowClosedToHide(mainWin);

      // 3s timeout fires -> closeHide hides Dock.
      nowMs += 3_000;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await hungRestore).toBe(false);
      expect(await closeHide).toBe(true);
      expect(dockVisible).toBe(false);
      expect(h.dockVisibility.snapshot().dockHidden).toBe(true);

      // Independent external native app.dock.show() restores Dock.
      nowMs += 10;
      dockVisible = true;
      lastNativeShowAtMs = nowMs;

      // Advance across external sync confirmation (2 poll ticks -> dockHidden=false, 0 timers).
      nowMs += 550;
      await vi.advanceTimersByTimeAsync(550);
      expect(dockVisible).toBe(true);
      expect(h.dockVisibility.snapshot().dockHidden).toBe(false);
      expect(vi.getTimerCount()).toBe(0);

      // Later, old timed-out Promise settles -> MUST NOT hide Dock again.
      const hidesBeforeSettle = vi.mocked(dock.hide).mock.calls.length;
      nowMs += 1_280;
      releaseHung();
      await Promise.resolve();
      await Promise.resolve();
      nowMs += 1_600;
      await vi.advanceTimersByTimeAsync(1_600);

      expect(vi.mocked(dock.hide).mock.calls.length).toBe(hidesBeforeSettle);
      expect(dockVisible).toBe(true);
      expect(h.dockVisibility.snapshot().dockHidden).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      await h.host.stop("quit");
    }

    // Case 3: r5ExternalAfterTimeout (timeout FIRST -> close & hide ->
    // external native show + sync -> old timed-out Promise settles).
    {
      let nowMs = 20_000;
      let dockVisible = true;
      let releaseHung!: () => void;
      const mainWin = new MockWindow({ visible: false });
      const dock: DockHostApi = {
        hide: vi.fn(() => {
          dockVisible = false;
        }),
        show: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              releaseHung = () => {
                resolve();
              };
            }),
        ),
        isVisible: () => dockVisible,
      };
      const h = createTestHost({
        platform: "darwin",
        dock,
        configPatch: { hideDockOnClose: true },
        checkTrayAvailable: async () => true,
        isTrayAvailableSync: () => true,
        getAllWindows: () => [mainWin],
        isNoFocus: () => false,
        trayHealthIntervalMs: 250,
        dockShowTimeoutMs: 3_000,
        now: () => nowMs,
      });
      await h.host.start();
      expect(await h.dockVisibility.handleMainWindowClosedToHide(mainWin)).toBe(
        true,
      );

      // Reopen hangs and times out FIRST while mainWin is still open.
      nowMs += 500;
      mainWin.visible = true;
      const hungRestore = h.dockVisibility.restoreDock("window_show");
      nowMs += 3_050;
      await vi.advanceTimersByTimeAsync(3_050);
      expect(await hungRestore).toBe(false);

      // Now user closes mainWin and hides Dock.
      mainWin.visible = false;
      expect(await h.dockVisibility.handleMainWindowClosedToHide(mainWin)).toBe(
        true,
      );
      expect(dockVisible).toBe(false);

      // External native show restores Dock and completes sync.
      dockVisible = true;
      nowMs += 550;
      await vi.advanceTimersByTimeAsync(550);
      expect(h.dockVisibility.snapshot().dockHidden).toBe(false);
      expect(vi.getTimerCount()).toBe(0);

      // Old timed-out Promise settles -> MUST NOT hide Dock.
      const hidesBeforeSettle = vi.mocked(dock.hide).mock.calls.length;
      nowMs += 1_280;
      releaseHung();
      await Promise.resolve();
      await Promise.resolve();
      nowMs += 1_600;
      await vi.advanceTimersByTimeAsync(1_600);
      expect(vi.mocked(dock.hide).mock.calls.length).toBe(hidesBeforeSettle);
      expect(dockVisible).toBe(true);
      expect(h.dockVisibility.snapshot().dockHidden).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      await h.host.stop("quit");
    }

    // Case 4: r5AfterTimeout control (timeout FIRST -> close & hide ->
    // old timed-out Promise executes native show and resolves late -> re-hides past cooldown).
    {
      let nowMs = 30_000;
      let dockVisible = true;
      let lastNativeShowAtMs = -Infinity;
      let releaseHung!: () => void;
      const mainWin = new MockWindow({ visible: false });
      const dock: DockHostApi = {
        hide: vi.fn(() => {
          if (nowMs - lastNativeShowAtMs < 1_000) return;
          dockVisible = false;
        }),
        show: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              releaseHung = () => {
                dockVisible = true;
                lastNativeShowAtMs = nowMs;
                resolve();
              };
            }),
        ),
        isVisible: () => dockVisible,
      };
      const h = createTestHost({
        platform: "darwin",
        dock,
        configPatch: { hideDockOnClose: true },
        checkTrayAvailable: async () => true,
        isTrayAvailableSync: () => true,
        getAllWindows: () => [mainWin],
        isNoFocus: () => false,
        hideCooldownMs: 1_100,
        hideRetryDelayMs: 200,
        trayHealthIntervalMs: 250,
        dockShowTimeoutMs: 3_000,
        now: () => nowMs,
      });
      await h.host.start();
      expect(await h.dockVisibility.handleMainWindowClosedToHide(mainWin)).toBe(
        true,
      );

      mainWin.visible = true;
      const hungRestore = h.dockVisibility.restoreDock("window_show");
      nowMs += 3_050;
      await vi.advanceTimersByTimeAsync(3_050);
      expect(await hungRestore).toBe(false);

      mainWin.visible = false;
      expect(await h.dockVisibility.handleMainWindowClosedToHide(mainWin)).toBe(
        true,
      );
      expect(dockVisible).toBe(false);

      nowMs += 500;
      releaseHung();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(dockVisible).toBe(true);
      expect(h.dockVisibility.snapshot().dockHidden).toBe(false);

      nowMs += 1_150;
      await vi.advanceTimersByTimeAsync(1_150);
      expect(dockVisible).toBe(false);
      expect(h.dockVisibility.snapshot().dockHidden).toBe(true);
      await h.host.stop("quit");
    }

    // Case 5: lateReopen control (reopening during the cooldown retry after a
    // late module show cancels the retry and keeps Dock visible).
    {
      let nowMs = 40_000;
      let dockVisible = true;
      let lastNativeShowAtMs = -Infinity;
      let showCalls = 0;
      let releaseHung!: () => void;
      const mainWin = new MockWindow({ visible: false });
      const dock: DockHostApi = {
        hide: vi.fn(() => {
          if (nowMs - lastNativeShowAtMs < 1_000) return;
          dockVisible = false;
        }),
        show: vi.fn(() => {
          showCalls += 1;
          if (showCalls === 1) {
            return new Promise<void>((resolve) => {
              releaseHung = () => {
                dockVisible = true;
                lastNativeShowAtMs = nowMs;
                resolve();
              };
            });
          }
          dockVisible = true;
          lastNativeShowAtMs = nowMs;
          return Promise.resolve();
        }),
        isVisible: () => dockVisible,
      };
      const h = createTestHost({
        platform: "darwin",
        dock,
        configPatch: { hideDockOnClose: true },
        checkTrayAvailable: async () => true,
        isTrayAvailableSync: () => true,
        getAllWindows: () => [mainWin],
        isNoFocus: () => false,
        hideCooldownMs: 1_100,
        hideRetryDelayMs: 200,
        trayHealthIntervalMs: 250,
        dockShowTimeoutMs: 3_000,
        now: () => nowMs,
      });
      await h.host.start();
      expect(await h.dockVisibility.handleMainWindowClosedToHide(mainWin)).toBe(
        true,
      );

      mainWin.visible = true;
      const hungRestore = h.dockVisibility.restoreDock("window_show");
      mainWin.visible = false;
      const closeHide = h.dockVisibility.handleMainWindowClosedToHide(mainWin);
      nowMs += 3_050;
      await vi.advanceTimersByTimeAsync(3_050);
      expect(await hungRestore).toBe(false);
      expect(await closeHide).toBe(true);

      // Late show triggers cooldown retry; user reopens during cooldown -> cancelled.
      nowMs += 500;
      releaseHung();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(dockVisible).toBe(true);

      nowMs += 300;
      await vi.advanceTimersByTimeAsync(300);
      mainWin.visible = true;
      await h.dockVisibility.restoreDock("window_show");
      nowMs += 1_500;
      await vi.advanceTimersByTimeAsync(1_500);
      expect(dockVisible).toBe(true);
      expect(h.dockVisibility.snapshot().dockHidden).toBe(false);
      await h.host.stop("quit");
    }

    // Case 6: Native effect and JS Promise callback separated by ONE 250 ms
    // health-watch tick -> must NOT mistake the lagging callback for an
    // independent external restore; re-hides Dock cleanly past 1.1 s cooldown.
    {
      let nowMs = 50_000;
      let dockVisible = true;
      let lastNativeShowAtMs = -Infinity;
      let resolveLaggingPromise!: () => void;
      const mainWin = new MockWindow({ visible: false });
      const dock: DockHostApi = {
        hide: vi.fn(() => {
          if (nowMs - lastNativeShowAtMs < 1_000) return;
          dockVisible = false;
        }),
        show: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              resolveLaggingPromise = resolve;
            }),
        ),
        isVisible: () => dockVisible,
      };
      const h = createTestHost({
        platform: "darwin",
        dock,
        configPatch: { hideDockOnClose: true },
        checkTrayAvailable: async () => true,
        isTrayAvailableSync: () => true,
        getAllWindows: () => [mainWin],
        isNoFocus: () => false,
        hideCooldownMs: 1_100,
        hideRetryDelayMs: 200,
        trayHealthIntervalMs: 250,
        dockShowTimeoutMs: 3_000,
        now: () => nowMs,
      });
      await h.host.start();
      expect(await h.dockVisibility.handleMainWindowClosedToHide(mainWin)).toBe(
        true,
      );

      mainWin.visible = true;
      const hungRestore = h.dockVisibility.restoreDock("window_show");
      mainWin.visible = false;
      const closeHide = h.dockVisibility.handleMainWindowClosedToHide(mainWin);

      nowMs += 3_000;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await hungRestore).toBe(false);
      expect(await closeHide).toBe(true);
      expect(dockVisible).toBe(false);
      expect(h.dockVisibility.snapshot().dockHidden).toBe(true);

      // Module's own native dock.show() flips dockVisible=true BEFORE its JS
      // Promise callback fires, and ONE 250 ms health-watch tick lands in between.
      nowMs += 100;
      dockVisible = true;
      lastNativeShowAtMs = nowMs;
      nowMs += 250;
      await vi.advanceTimersByTimeAsync(250);

      // Single poll tick defers confirmation (does NOT prematurely clear hide intent).
      expect(h.dockVisibility.snapshot().dockHidden).toBe(true);

      // JS Promise callback fires right after that tick -> triggers cooldown re-hide!
      resolveLaggingPromise();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(dockVisible).toBe(true);
      expect(h.dockVisibility.snapshot().dockHidden).toBe(false);

      nowMs += 1_150;
      await vi.advanceTimersByTimeAsync(1_150);
      expect(dockVisible).toBe(false);
      expect(h.dockVisibility.snapshot().dockHidden).toBe(true);
      await h.host.stop("quit");
    }
  });
});
