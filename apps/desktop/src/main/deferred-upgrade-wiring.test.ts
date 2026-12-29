import { setImmediate as flush } from "node:timers/promises";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { BundleStoreModule } from "./bundle-store.js";
import type { ComputerDaemonModule } from "./computer-daemon.js";
import {
  createCanSurviveShellRestart,
  createDesktopDeferredUpgradeCoordinator,
} from "./deferred-upgrade-wiring.js";
import { EventBus } from "./modules.js";
import { stubModule, tempDirectory, testHost } from "./test-support.js";
import { WindowManagerModule } from "./window-manager.js";

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    BaseWindow: class extends EventEmitter {
      contentView = { addChildView: vi.fn() };
      getContentBounds = () => ({ width: 800, height: 600 });
      isDestroyed = () => false;
      isMaximized = () => false;
      destroy = vi.fn();
    },
    WebContentsView: class {
      url = "";
      setBackgroundColor = vi.fn();
      setBounds = vi.fn();
      webContents = Object.assign(new EventEmitter(), {
        close: vi.fn(),
        setWindowOpenHandler: vi.fn(),
        isDestroyed: () => false,
        getURL: () => this.url,
        loadURL: vi.fn(async (url: string) => {
          this.url = url;
        }),
        reloadIgnoringCache: vi.fn(),
        invalidate: vi.fn(),
        session: { clearCache: vi.fn(async () => {}) },
      });
    },
    nativeImage: { createFromBuffer: vi.fn() },
    nativeTheme: undefined,
    screen: undefined,
    protocol: { handle: vi.fn(), unhandle: vi.fn() },
    ipcMain: {
      handle: vi.fn(),
      on: vi.fn(),
      removeHandler: vi.fn(),
      removeListener: vi.fn(),
    },
    session: {
      defaultSession: {
        setPermissionRequestHandler: vi.fn(),
        setPermissionCheckHandler: vi.fn(),
        webRequest: { onBeforeRequest: vi.fn(), onHeadersReceived: vi.fn() },
      },
    },
  };
});

vi.mock("../../resources/icon.png", () => ({ default: new Uint8Array() }));
vi.mock("./shell-font.js", () => ({ shellGeistFontResponse: vi.fn() }));
vi.mock("../shell/offline.html", () => ({ default: "" }));
vi.mock("../shell/titlebar.html", () => ({ default: "" }));
vi.mock("../shell/gateway.html", () => ({ default: "" }));
vi.mock("../shell/startup-recovery-lingerx.html", () => ({ default: "" }));
vi.mock("../shell/messages.html", () => ({ default: "" }));

const origin = "http://localhost:3000";

async function setup(target = origin) {
  const windows = new WindowManagerModule({
    preload: "/preload.cjs",
    shellPreload: "/shell.cjs",
    background: true,
  });
  const bus = new EventBus();
  const moved = vi.fn();
  bus.on("server.moved", moved);
  const apply = vi.fn(async () => {
    windows.showUpdating();
    windows.setServer(target, origin, { reason: "resume_revived" });
    // Let setServer's queued navigation fire before daemon and seed finish.
    await flush();
  });
  const rotate = vi.fn(async () => {});
  const commit = vi.fn(async () => undefined);
  const daemon = {
    ...stubModule("ComputerDaemon"),
    running: () => 0,
    modelInvokes: () => 0,
    pendingBinaryRotation: () => false,
    enterUpdateDrain: vi.fn(),
    exitUpdateDrain: vi.fn(),
    rotateToExpectedBinaryNow: rotate,
    activeRuntimePaths: () => ({}),
    currentExecutablePath: () => undefined,
  };
  const coordinator = createDesktopDeferredUpgradeCoordinator({
    windows,
    localServer: { home: tempDirectory(), applyDeferredSourceUpgrade: apply },
    daemon,
    bundleStore: { commitDeferredSeed: commit },
    updater: { requestDeferredCleanup: vi.fn() },
    stagedRuntime: {
      daemonPath: "",
      computerToolsDir: "",
      teamhubCliDir: "",
      installBundleRoots: [],
    },
  });
  const host = testHost(
    [
      stubModule("Config"),
      stubModule("Language"),
      windows,
      daemon,
      coordinator,
    ],
    { serverUrl: origin, computerId: "computer-1" },
    bus,
  );
  onTestFinished(() => host.stop("quit"));
  await host.start();
  windows.preloadAuthenticated(origin);
  const contents = windows.webContents()!;
  contents.emit("did-finish-load");
  vi.mocked(contents.loadURL).mockClear();
  return { windows, contents, coordinator, apply, rotate, commit, moved };
}

describe("deferred upgrade main window navigation", () => {
  it("reloads the background view once, only after backend, daemon and seed switch", async () => {
    const { coordinator, contents, apply, rotate, commit } = await setup();
    for (const component of ["backend", "daemon", "seed"] as const) {
      coordinator.registerPending({ component });
    }
    expect(await coordinator.forceSwitchNow()).toBe(true);
    await flush();
    expect(apply).toHaveBeenCalledBefore(rotate);
    expect(rotate).toHaveBeenCalledBefore(commit);
    expect(commit).toHaveBeenCalledBefore(
      vi.mocked(contents.reloadIgnoringCache),
    );
    expect(contents.loadURL).not.toHaveBeenCalled();
    expect(contents.reloadIgnoringCache).toHaveBeenCalledOnce();
    expect(contents.invalidate).not.toHaveBeenCalled();
    contents.emit("did-finish-load");
    expect(contents.invalidate).toHaveBeenCalledOnce();
  });

  it("follows a moved backend once without reloading the old port", async () => {
    const target = "http://localhost:3001";
    const { coordinator, contents, moved, rotate } = await setup(target);
    coordinator.registerPending({ component: "backend" });
    coordinator.registerPending({ component: "daemon" });
    expect(await coordinator.forceSwitchNow()).toBe(true);
    await flush();
    expect(moved).toHaveBeenCalledWith(origin, target);
    expect(rotate).toHaveBeenCalledBefore(
      vi.mocked(contents.session.clearCache),
    );
    expect(contents.session.clearCache).toHaveBeenCalledBefore(
      vi.mocked(contents.loadURL),
    );
    expect(contents.loadURL).toHaveBeenCalledExactlyOnceWith(target);
    expect(contents.reloadIgnoringCache).not.toHaveBeenCalled();
  });

  it("leaves the page alone for daemon-only upgrades", async () => {
    const { coordinator, contents, rotate, apply } = await setup();
    coordinator.registerPending({ component: "daemon" });
    expect(await coordinator.forceSwitchNow()).toBe(true);
    expect(rotate).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
    expect(contents.loadURL).not.toHaveBeenCalled();
    expect(contents.reloadIgnoringCache).not.toHaveBeenCalled();
  });

  it("leaves ordinary revive navigation intact after a failed switch", async () => {
    const { coordinator, contents, windows, apply } = await setup();
    apply.mockRejectedValueOnce(new Error("upgrade failed"));
    coordinator.registerPending({ component: "backend" });
    expect(await coordinator.forceSwitchNow()).toBe(false);
    expect(contents.reloadIgnoringCache).not.toHaveBeenCalled();
    windows.setServer(origin, origin, { reason: "resume_revived" });
    await flush();
    expect(contents.loadURL).toHaveBeenCalledExactlyOnceWith(origin);
  });

  it("waits for a successful seed retry even if the backend is already ready", async () => {
    const { coordinator, contents, windows, apply, commit } = await setup();
    coordinator.registerPending({ component: "backend" });
    coordinator.registerPending({ component: "seed" });
    commit.mockRejectedValueOnce(new Error("seed failed"));
    expect(await coordinator.forceSwitchNow()).toBe(false);
    expect(contents.loadURL).not.toHaveBeenCalled();
    expect(contents.reloadIgnoringCache).not.toHaveBeenCalled();

    apply.mockImplementationOnce(async () => {
      windows.setServer(origin, origin, { reason: "resume_ready" });
    });
    expect(await coordinator.forceSwitchNow()).toBe(true);
    await flush();
    expect(contents.loadURL).not.toHaveBeenCalled();
    expect(contents.reloadIgnoringCache).toHaveBeenCalledOnce();
  });

  it("does not reload a different server selected during the switch", async () => {
    const { coordinator, contents, windows, rotate } = await setup();
    coordinator.registerPending({ component: "backend" });
    coordinator.registerPending({ component: "daemon" });
    const other = "https://other.example.com";
    rotate.mockImplementationOnce(async () => {
      windows.setServer(other);
      await flush();
    });
    expect(await coordinator.forceSwitchNow()).toBe(true);
    expect(contents.loadURL).toHaveBeenCalledExactlyOnceWith(other);
    expect(contents.reloadIgnoringCache).not.toHaveBeenCalled();
  });

  it("navigates off the dead port when a later step fails after a port move, and reloads on no-op retry", async () => {
    const target = "http://localhost:3001";
    const { coordinator, contents, apply, rotate, commit } =
      await setup(target);
    coordinator.registerPending({ component: "backend" });
    coordinator.registerPending({ component: "daemon" });
    coordinator.registerPending({ component: "seed" });
    rotate.mockRejectedValueOnce(new Error("daemon rotation failed"));

    expect(await coordinator.forceSwitchNow()).toBe(false);
    await flush();
    expect(coordinator.state().phase).toBe("failed");
    expect(contents.loadURL).toHaveBeenCalledExactlyOnceWith(target);
    expect(contents.getURL()).toBe(target);
    expect(contents.reloadIgnoringCache).not.toHaveBeenCalled();

    // Retry when backend is already running on the moved port (apply is a no-op).
    apply.mockImplementationOnce(async () => {});
    expect(await coordinator.forceSwitchNow()).toBe(true);
    await flush();
    expect(coordinator.state().phase).toBe("idle");
    expect(commit).toHaveBeenCalledOnce();
    expect(contents.reloadIgnoringCache).toHaveBeenCalledOnce();
  });

  it("navigates off the dead port when apply throws after moving ports and keeps origin for retry", async () => {
    const target = "http://localhost:3001";
    const { coordinator, contents, windows, apply } = await setup(target);
    coordinator.registerPending({ component: "backend" });
    apply.mockImplementationOnce(async () => {
      windows.setServer(target, origin, { reason: "port_moved" });
      await flush();
      throw new Error("post-move backend step failed");
    });

    expect(await coordinator.forceSwitchNow()).toBe(false);
    await flush();
    expect(contents.loadURL).toHaveBeenCalledExactlyOnceWith(target);
    expect(contents.getURL()).toBe(target);

    // Retry succeeds with no-op apply: still reloads the moved backend origin.
    apply.mockImplementationOnce(async () => {});
    expect(await coordinator.forceSwitchNow()).toBe(true);
    await flush();
    expect(contents.reloadIgnoringCache).toHaveBeenCalledOnce();
  });

  it("suppresses showUpdatingProgress while backend navigation is deferred", async () => {
    const { coordinator, contents, windows, apply } = await setup();
    coordinator.registerPending({ component: "backend" });
    apply.mockImplementationOnce(async () => {
      windows.showUpdatingProgress({
        title: "Updating",
        detail: "Restarting services",
        percent: 50,
      });
      windows.setServer(origin, origin, { reason: "resume_revived" });
      await flush();
    });

    expect(await coordinator.forceSwitchNow()).toBe(true);
    await flush();
    expect(contents.loadURL).not.toHaveBeenCalled();
    expect(contents.reloadIgnoringCache).toHaveBeenCalledOnce();
  });
});

describe("createCanSurviveShellRestart desktop-owned runtime proxy gate", () => {
  const makeDaemonStub = (state: {
    detachable: boolean;
    hasProxy: boolean;
    protocol?: number;
  }): ComputerDaemonModule =>
    ({
      canDetachForUpdate: () => state.detachable,
      hasDesktopOwnedRuntimeProxy: () => state.hasProxy,
      observedBridgeProtocolVersion: () => state.protocol ?? 1,
      attachedAppVersion: () => "0.16.20",
      activeRuntimePaths: () => ({
        executablePath: "/safe/store/runtime/daemon/linger-computer-daemon",
      }),
    }) as unknown as ComputerDaemonModule;

  it("fails closed with desktop_owned_runtime_proxy when active and succeeds when no desktop proxy is owned", async () => {
    const state = { detachable: true, hasProxy: true };
    const assess = createCanSurviveShellRestart({
      platform: "darwin",
      shellVersion: "0.16.20",
      installBundleRoots: ["/Applications/LingerX.app"],
      getDaemon: () => makeDaemonStub(state),
      getBundleStore: () => undefined,
    });

    expect(
      await assess({
        targetVersion: "0.16.21",
        minCompatibleBridgeProtocol: 1,
      }),
    ).toEqual({
      eligible: false,
      reason: "desktop_owned_runtime_proxy",
    });

    state.hasProxy = false;
    expect(
      await assess({
        targetVersion: "0.16.21",
        minCompatibleBridgeProtocol: 1,
      }),
    ).toEqual({ eligible: true });
  });

  it("re-checks proxy and detachability synchronously after bundleStore.readCurrent resolves", async () => {
    const state = { detachable: true, hasProxy: false };
    let resolveCurrent!: (
      value: { readonly appVersion: string } | undefined,
    ) => void;
    const bundleStore = {
      readCurrent: () =>
        new Promise<{ readonly appVersion: string } | undefined>((resolve) => {
          resolveCurrent = resolve;
        }),
    } as unknown as BundleStoreModule;

    const assess = createCanSurviveShellRestart({
      platform: "darwin",
      shellVersion: "0.16.20",
      installBundleRoots: ["/Applications/LingerX.app"],
      getDaemon: () => makeDaemonStub(state),
      getBundleStore: () => bundleStore,
    });

    const pending = assess({
      targetVersion: "0.16.21",
      minCompatibleBridgeProtocol: 1,
    });
    // Proxy opens while readCurrent() is still in flight.
    state.hasProxy = true;
    resolveCurrent({ appVersion: "0.16.20" });

    expect(await pending).toEqual({
      eligible: false,
      reason: "desktop_owned_runtime_proxy",
    });

    // Daemon loses detachability while readCurrent() is in flight.
    state.hasProxy = false;
    const pendingDetachRace = assess({
      targetVersion: "0.16.21",
      minCompatibleBridgeProtocol: 1,
    });
    state.detachable = false;
    resolveCurrent({ appVersion: "0.16.20" });

    expect(await pendingDetachRace).toEqual({
      eligible: false,
      reason: "daemon_not_detachable",
    });
  });
});
