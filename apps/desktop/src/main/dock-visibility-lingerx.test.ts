import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { DOCK_VISIBILITY_IPC } from "../shared/dock-visibility-api.js";
import {
  ConfigStore,
  strictDesktopConfig,
  type DesktopConfig,
} from "./config.js";
import {
  DockVisibilityLingerxModule,
  registerDockVisibilityIpc,
  type DockHostApi,
} from "./dock-visibility-lingerx.js";
import { EventBus, ModuleHost, type Module } from "./modules.js";
import { tempDirectory } from "./test-support.js";

function createTestHost(options: {
  readonly configPatch?: Partial<DesktopConfig>;
  readonly dock?: DockHostApi;
  readonly checkTrayAvailable?: () => boolean | Promise<boolean>;
  readonly isMainWindowVisible?: () => boolean;
  readonly platform?: NodeJS.Platform;
  readonly isNoFocus?: () => boolean;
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
    ...(options.isMainWindowVisible
      ? { isMainWindowVisible: options.isMainWindowVisible }
      : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.isNoFocus ? { isNoFocus: options.isNoFocus } : {}),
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
      expect(dockVisibility.restoreDock("activate")).toBe(false);
      expect(
        dockVisibility.updatePreferences({ hideDockOnClose: true }),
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
    const dock = {
      hide: vi.fn(),
      show: vi.fn(async () => {}),
    };
    const events: unknown[] = [];
    const { host, bus, dockVisibility } = createTestHost({
      platform: "darwin",
      dock,
      checkTrayAvailable: async () => true,
      isMainWindowVisible: () => false,
      isNoFocus: () => false,
    });
    bus.on("dock-visibility.changed", (state) => events.push(state));
    await host.start();

    expect(dockVisibility.updatePreferences({ hideDockOnClose: true })).toEqual(
      {
        supported: true,
        hideDockOnClose: true,
        dockHidden: false,
      },
    );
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
    expect(dockVisibility.restoreDock("window_show")).toBe(true);
    expect(dock.show).toHaveBeenCalledTimes(1);
    expect(dockVisibility.snapshot().dockHidden).toBe(false);

    // Calling restoreDock again when already visible is a no-op.
    expect(dockVisibility.restoreDock("activate")).toBe(false);
    expect(dock.show).toHaveBeenCalledTimes(1);

    // Closing again hides again; activate / deep link restores.
    expect(await dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    expect(dock.hide).toHaveBeenCalledTimes(2);
    expect(dockVisibility.restoreDock("activate")).toBe(true);
    expect(dock.show).toHaveBeenCalledTimes(2);

    // Closing again hides again; turning off the setting immediately restores Dock.
    expect(await dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    expect(dock.hide).toHaveBeenCalledTimes(3);
    expect(
      dockVisibility.updatePreferences({ hideDockOnClose: false }),
    ).toEqual({
      supported: true,
      hideDockOnClose: false,
      dockHidden: false,
    });
    expect(dock.show).toHaveBeenCalledTimes(3);

    // setup.open bus event also restores the Dock if hidden.
    dockVisibility.updatePreferences({ hideDockOnClose: true });
    expect(await dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    bus.emit("setup.open");
    expect(dock.show).toHaveBeenCalledTimes(4);
    expect(events.length).toBeGreaterThanOrEqual(4);

    await host.stop("quit");
  });

  it("fails closed and never hides the Dock when tray.checkAvailable() returns false, rejects, or tray is missing", async () => {
    // Case 1: tray.checkAvailable() === false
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

    // Case 2: tray.checkAvailable() throws/rejects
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

    // Case 3: neither checkTrayAvailable override nor Tray module exists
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

    // Reopen / restoreDock while tray check is pending cancels hiding.
    const firstHide = dockVisibility.handleMainWindowClosedToHide();
    dockVisibility.restoreDock("window_show");
    resolveTray(true);
    expect(await firstHide).toBe(false);
    expect(dock.hide).not.toHaveBeenCalled();

    // Window becoming visible while tray check is pending cancels hiding.
    const secondHide = dockVisibility.handleMainWindowClosedToHide();
    mainVisible = true;
    resolveTray(true);
    expect(await secondHide).toBe(false);
    expect(dock.hide).not.toHaveBeenCalled();

    // prepareQuit while tray check is pending cancels hiding.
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
    expect(dockVisibility.restoreDock("activate")).toBe(false);
    expect(dockVisibility.restoreDock("window_show")).toBe(false);
    expect(
      dockVisibility.updatePreferences({ hideDockOnClose: false }),
    ).toEqual({
      supported: true,
      hideDockOnClose: false,
      dockHidden: false,
    });
    expect(dock.hide).not.toHaveBeenCalled();
    expect(dock.show).not.toHaveBeenCalled();

    await host.stop("quit");
  });

  it("recovers cleanly when dock.show() rejects without unhandled promise rejections", async () => {
    const dock = {
      hide: vi.fn(),
      show: vi.fn(async () => {
        throw new Error("dock show failed");
      }),
    };
    const { host, logs, dockVisibility } = createTestHost({
      platform: "darwin",
      dock,
      configPatch: { hideDockOnClose: true },
      checkTrayAvailable: async () => true,
      isNoFocus: () => false,
    });
    await host.start();

    expect(await dockVisibility.handleMainWindowClosedToHide()).toBe(true);
    expect(dockVisibility.restoreDock("window_show")).toBe(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(
      logs.some((entry) => entry.event === "dock_visibility.show_failed"),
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

    expect(update({ hideDockOnClose: true })).toEqual({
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
});
