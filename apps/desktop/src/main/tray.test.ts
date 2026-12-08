import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");
  let headlessSwitch = "";
  let trayShouldThrow = false;
  const trays: MockTray[] = [];
  const toolTips: string[] = [];

  class MockTray extends EventEmitter {
    readonly setToolTip = vi.fn((value: string) => {
      toolTips.push(value);
    });
    readonly setTitle = vi.fn();
    readonly setImage = vi.fn();
    readonly setContextMenu = vi.fn();
    readonly destroy = vi.fn();
    constructor() {
      super();
      if (trayShouldThrow) throw new Error("Tray init failed");
      trays.push(this);
    }
  }

  return {
    EventEmitter,
    trays,
    toolTips,
    MockTray,
    setHeadless(value: boolean) {
      headlessSwitch = value ? "headless" : "";
    },
    setTrayShouldThrow(value: boolean) {
      trayShouldThrow = value;
    },
    getOzonePlatform() {
      return headlessSwitch;
    },
  };
});

vi.mock("electron", () => ({
  app: {
    commandLine: {
      getSwitchValue: (name: string) =>
        name === "ozone-platform" ? state.getOzonePlatform() : "",
    },
  },
  Menu: {
    buildFromTemplate: vi.fn((template: unknown) => ({ template })),
  },
  Tray: state.MockTray,
  dialog: { showMessageBox: vi.fn() },
  nativeImage: {
    createEmpty: () => ({
      addRepresentation: vi.fn(),
      setTemplateImage: vi.fn(),
    }),
  },
  nativeTheme: Object.assign(new state.EventEmitter(), {
    shouldUseDarkColors: false,
  }),
}));

vi.mock("./tray-icon.js", () => ({
  renderTrayIcon: () => Buffer.alloc(16),
  renderComputerUseBadgeIcon: () => Buffer.alloc(16),
}));

import type { MenuItemConstructorOptions } from "electron";

import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import { LanguageModule } from "./language.js";
import type { LinuxTrayHostStatus } from "./linux-tray-probe.js";
import { EventBus } from "./modules.js";
import type { StatusTone } from "./status.js";
import { silentLog, stubModule, testHost } from "./test-support.js";
import { TrayModule } from "./tray.js";
import {
  ACTION_CENTER_NAVIGATE_PATH,
  ACTION_CENTER_RUNNING_NAVIGATE_PATH,
} from "./tray-menu.js";

const startTooltipTray = async (
  systemLanguages: string[] = ["en-US"],
  options?: {
    enrolled?: boolean;
    navigate?: ReturnType<typeof vi.fn>;
    showApp?: ReturnType<typeof vi.fn>;
  },
) => {
  const status: { label: string; tone: StatusTone; running: number } = {
    label: "Online · Idle",
    tone: "online",
    running: 0,
  };
  const bus = new EventBus();
  const language = new LanguageModule({
    systemLanguages: () => systemLanguages,
  });
  const navigate = options?.navigate ?? vi.fn();
  const showApp = options?.showApp ?? vi.fn();
  const showWindow = vi.fn();
  const tray = new TrayModule({ quit: () => {} });
  const host = testHost(
    [
      stubModule("Config"),
      language,
      {
        ...stubModule("ComputerDaemon"),
        computerUseApps: () => [],
        stopComputerUseApp: () => {},
        stopAllComputerUse: () => {},
      } as never,
      { ...stubModule("Status"), current: () => ({ ...status }) } as never,
      { ...stubModule("PowerGuard"), alwaysOn: () => false } as never,
      {
        ...stubModule("WindowManager"),
        show: showWindow,
        navigate,
      } as never,
      stubModule("Enrollment"),
      { ...stubModule("SetupWindow"), showApp } as never,
      stubModule("QuickNote"),
      { ...stubModule("MobileCompanion"), show: () => {} } as never,
      {
        ...stubModule("Updater"),
        state: () => ({ kind: "idle" as const }),
      } as never,
      { ...stubModule("Diagnostics"), uploadUrl: () => undefined } as never,
      tray,
    ],
    options?.enrolled ? { computerId: "cmp_1" } : {},
    bus,
  );
  await host.start();
  return {
    bus,
    host,
    language,
    navigate,
    showApp,
    showWindow,
    status,
    tray,
    toolTip: () => state.toolTips.at(-1),
  };
};

function createTrayHost(probeLinuxTray?: () => Promise<LinuxTrayHostStatus>) {
  const tray = new TrayModule({
    quit: vi.fn(),
    ...(probeLinuxTray ? { probeLinuxTray } : {}),
  });
  const host = testHost(
    [
      stubModule("Config"),
      {
        ...stubModule("ComputerDaemon"),
        computerUseApps: () => [],
      } as never,
      {
        ...stubModule("Status"),
        current: () => ({ tone: "online", label: "Ready", running: 0 }),
      } as never,
      {
        ...stubModule("PowerGuard"),
        alwaysOn: () => false,
      } as never,
      {
        ...stubModule("WindowManager"),
        show: vi.fn(),
      } as never,
      {
        ...stubModule("Enrollment"),
      },
      {
        ...stubModule("SetupWindow"),
        showApp: vi.fn(),
      } as never,
      stubModule("QuickNote"),
      { ...stubModule("MobileCompanion"), show: vi.fn() } as never,
      {
        ...stubModule("Updater"),
        state: () => ({ kind: "idle" }),
      } as never,
      {
        ...stubModule("Diagnostics"),
        uploadUrl: () => undefined,
      } as never,
      {
        ...stubModule("Language"),
        t: (message: { en: string }) => message.en,
      } as never,
      tray,
    ],
    {},
    new EventBus(),
  );
  return { host, tray };
}

describe("TrayModule tooltip", () => {
  beforeEach(() => {
    state.trays.length = 0;
    state.toolTips.length = 0;
    state.setHeadless(false);
    state.setTrayShouldThrow(false);
  });

  it("keeps the status alone while nothing is unread", async () => {
    const f = await startTooltipTray();

    expect(f.toolTip()).toBe("LingerX · Online · Idle");
    f.tray.setUnreadCount(0);
    expect(f.toolTip()).toBe("LingerX · Online · Idle");
    await f.host.stop("quit");
  });

  it("names one unread and a large count", async () => {
    const f = await startTooltipTray();

    f.tray.setUnreadCount(1);
    expect(f.toolTip()).toBe("LingerX · Online · Idle · 1 unread mention");
    f.tray.setUnreadCount(1_234);
    expect(f.toolTip()).toBe("LingerX · Online · Idle · 1,234 unread mentions");
    f.tray.setUnreadCount(0);
    expect(f.toolTip()).toBe("LingerX · Online · Idle");
    await f.host.stop("quit");
  });

  it("localizes the unread mention count in zh-CN", async () => {
    const f = await startTooltipTray(["zh-CN"]);
    f.tray.setUnreadCount(3);
    expect(f.toolTip()).toBe(
      `LingerX · Online · Idle · ${zhCN.tray.unreadMentions.other.replace("{count}", "3")}`,
    );
    await f.host.stop("quit");
  });

  it("follows status updates while nothing is unread", async () => {
    const f = await startTooltipTray();

    f.status.label = "Running 2 Tasks";
    f.bus.emit("status.changed", { tone: "busy", label: f.status.label });

    expect(f.toolTip()).toBe("LingerX · Running 2 Tasks");
    await f.host.stop("quit");
  });

  it("keeps both parts when the status changes after a count", async () => {
    const f = await startTooltipTray();
    f.tray.setUnreadCount(3);

    f.status.label = "Running 2 Tasks";
    f.bus.emit("status.changed", { tone: "busy", label: f.status.label });

    expect(f.toolTip()).toBe("LingerX · Running 2 Tasks · 3 unread mentions");
    await f.host.stop("quit");
  });

  it("clears busy animation timers on stop and restarts cleanly", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux" });
    vi.useFakeTimers();
    try {
      const f = await startTooltipTray();
      f.status.tone = "busy";
      f.status.label = "Running 1 Task";
      f.status.running = 1;
      f.bus.emit("status.changed", { tone: "busy", label: f.status.label });
      expect(vi.getTimerCount()).toBe(1);

      await f.host.stop("quit");
      expect(vi.getTimerCount()).toBe(0);

      // Re-starting while still busy re-arms the animation timer cleanly.
      await f.tray.start(f.host.ctx);
      expect(vi.getTimerCount()).toBe(1);
      await f.tray.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("shows the running task count in the macOS menu bar title and clears it when idle", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      const f = await startTooltipTray(["en-US"], { enrolled: true });
      const mockTray = state.trays.at(-1)!;
      expect(mockTray.setTitle).toHaveBeenCalledTimes(1);
      expect(mockTray.setTitle).toHaveBeenLastCalledWith("");

      f.status.tone = "busy";
      f.status.label = "Running 2 Tasks";
      f.status.running = 2;
      f.bus.emit("status.changed", { tone: "busy", label: f.status.label });
      expect(mockTray.setTitle).toHaveBeenLastCalledWith("2", {
        fontType: "monospacedDigit",
      });

      // Redundant refreshes with the same count avoid extra AppKit updates.
      const callsAtTwo = mockTray.setTitle.mock.calls.length;
      f.bus.emit("power.changed");
      expect(mockTray.setTitle).toHaveBeenCalledTimes(callsAtTwo);

      // Count change updates the menu bar digit immediately.
      f.status.label = "Running 3 Tasks";
      f.status.running = 3;
      f.bus.emit("status.changed", { tone: "busy", label: f.status.label });
      expect(mockTray.setTitle).toHaveBeenLastCalledWith("3", {
        fontType: "monospacedDigit",
      });

      // Returning to idle clears the title.
      f.status.tone = "online";
      f.status.label = "Online · Idle";
      f.status.running = 0;
      f.bus.emit("status.changed", { tone: "online", label: f.status.label });
      expect(mockTray.setTitle).toHaveBeenLastCalledWith("");

      await f.host.stop("quit");
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("does not call setTitle on Windows or Linux", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      for (const target of ["win32", "linux"] as const) {
        Object.defineProperty(process, "platform", { value: target });
        const f = await startTooltipTray(["en-US"], { enrolled: true });
        const mockTray = state.trays.at(-1)!;
        f.status.tone = "busy";
        f.status.label = "Running 2 Tasks";
        f.status.running = 2;
        f.bus.emit("status.changed", { tone: "busy", label: f.status.label });
        expect(mockTray.setTitle).not.toHaveBeenCalled();
        await f.host.stop("quit");
      }
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("opens Action Center on the running tab from busy tray and default route when idle", async () => {
    const f = await startTooltipTray(["en-US"], { enrolled: true });
    const mockTray = state.trays.at(-1)!;
    const idleMenu = mockTray.setContextMenu.mock.calls.at(-1)?.[0] as {
      template: MenuItemConstructorOptions[];
    };
    const idleActionCenterItem = idleMenu.template.find(
      (item) => item.label === "Action Center…",
    );
    expect(idleActionCenterItem).toBeDefined();
    idleActionCenterItem?.click?.(
      undefined as never,
      undefined,
      undefined as never,
    );
    expect(f.showApp).toHaveBeenCalledTimes(1);
    expect(f.navigate).toHaveBeenLastCalledWith(ACTION_CENTER_NAVIGATE_PATH);

    f.status.tone = "busy";
    f.status.label = "Running 2 Tasks";
    f.status.running = 2;
    f.bus.emit("status.changed", { tone: "busy", label: f.status.label });

    const builtMenu = mockTray.setContextMenu.mock.calls.at(-1)?.[0] as {
      template: MenuItemConstructorOptions[];
    };
    const runningItem = builtMenu.template.find(
      (item) => item.label === "View Running Tasks (2)…",
    );
    expect(runningItem).toBeDefined();
    runningItem?.click?.(undefined as never, undefined, undefined as never);
    expect(f.showApp).toHaveBeenCalledTimes(2);
    expect(f.navigate).toHaveBeenLastCalledWith(
      ACTION_CENTER_RUNNING_NAVIGATE_PATH,
    );

    await f.host.stop("quit");
  });
});

describe("TrayModule availability", () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(
    process,
    "platform",
  )!;

  beforeEach(() => {
    state.trays.length = 0;
    state.toolTips.length = 0;
    state.setHeadless(false);
    state.setTrayShouldThrow(false);
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", originalPlatform);
  });

  it("reports unavailable when Tray construction fails or ozone is headless", async () => {
    state.setHeadless(true);
    const headlessHost = createTrayHost();
    await headlessHost.host.start();
    expect(await headlessHost.tray.checkAvailable()).toBe(false);
    await headlessHost.host.stop("quit");

    state.setHeadless(false);
    state.setTrayShouldThrow(true);
    const failedHost = createTrayHost();
    await failedHost.host.start();
    expect(await failedHost.tray.checkAvailable()).toBe(false);
    await failedHost.host.stop("quit");
  });

  it("probes live on demand on Linux instead of caching startup state", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    let status: LinuxTrayHostStatus = "watcher_absent";
    const probe = vi.fn(async () => status);
    const warn = vi.spyOn(silentLog, "warn");
    const { host, tray } = createTrayHost(probe);
    await host.start();
    // Startup must not run a one-shot probe.
    expect(probe).not.toHaveBeenCalled();

    expect(await tray.checkAvailable()).toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("tray.linux_host_unavailable", {
      reason: "watcher_absent",
    });

    // Panel / AppIndicator extension registers later -> live probe reflects it.
    status = "registered";
    expect(await tray.checkAvailable()).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);

    // Panel stops later -> live probe reflects it.
    status = "host_not_registered";
    expect(await tray.checkAvailable()).toBe(false);
    expect(probe).toHaveBeenCalledTimes(3);

    status = "session_bus_address_missing";
    expect(await tray.checkAvailable()).toBe(false);
    expect(warn).toHaveBeenCalledWith("tray.linux_host_unavailable", {
      reason: status,
    });

    probe.mockRejectedValueOnce(new Error("Probe failed"));
    expect(await tray.checkAvailable()).toBe(false);
    expect(warn).toHaveBeenCalledWith("tray.linux_host_unavailable", {
      reason: "probe_failed",
    });
    warn.mockRestore();
    await host.stop("quit");
  });

  it("probes live even if called before Tray.start() finishes", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    const probe = vi.fn(async () => "registered" as const);
    const { tray } = createTrayHost(probe);
    expect(await tray.checkAvailable()).toBe(true);
    expect(probe).toHaveBeenCalledOnce();
  });

  it("does not run the Linux D-Bus probe on macOS or Windows", async () => {
    for (const platform of ["darwin", "win32"] as const) {
      Object.defineProperty(process, "platform", { value: platform });
      const probe = vi.fn(async () => "watcher_absent" as const);
      const { host, tray } = createTrayHost(probe);
      await host.start();
      expect(await tray.checkAvailable()).toBe(true);
      expect(probe).not.toHaveBeenCalled();
      await host.stop("quit");
    }
  });

  it("toggles and resets the Dynamic Island HUD from the tray menu and refreshes on hud-island.changed", async () => {
    let hudEnabled = false;
    let hudCustomPos = false;
    const bus = new EventBus();
    const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
    const toggle = vi.fn(() => {
      hudEnabled = !hudEnabled;
      bus.emit("hud-island.changed");
    });
    const resetPosition = vi.fn(() => {
      hudCustomPos = false;
      bus.emit("hud-island.changed");
    });
    const tray = new TrayModule({ quit: () => {} });
    const host = testHost(
      [
        stubModule("Config"),
        language,
        {
          ...stubModule("ComputerDaemon"),
          computerUseApps: () => [],
          stopComputerUseApp: () => {},
          stopAllComputerUse: () => {},
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({
            tone: "online",
            label: "Online · Idle",
            running: 0,
          }),
        } as never,
        { ...stubModule("PowerGuard"), alwaysOn: () => false } as never,
        stubModule("Enrollment"),
        stubModule("QuickNote"),
        { ...stubModule("Updater"), state: () => ({ kind: "idle" }) } as never,
        { ...stubModule("Diagnostics"), uploadUrl: () => undefined } as never,
        {
          ...stubModule("HudIsland"),
          isEnabled: () => hudEnabled,
          hasCustomPosition: () => hudCustomPos,
          toggle,
          resetPosition,
        } as never,
        tray,
      ],
      { computerId: "computer-1" },
      bus,
    );

    await host.start();
    const lastTemplate = () => {
      const mockTray = state.trays[state.trays.length - 1]!;
      const calls = mockTray.setContextMenu.mock.calls;
      return (
        calls[calls.length - 1]![0] as {
          template: MenuItemConstructorOptions[];
        }
      ).template;
    };

    const toggleItem = lastTemplate().find(
      (item) => item.label === "Dynamic Island HUD",
    );
    expect(toggleItem?.checked).toBe(false);
    expect(
      lastTemplate().some((item) => item.label === "Reset HUD to Top Center"),
    ).toBe(false);

    toggleItem?.click?.(undefined as never, undefined, undefined as never);
    expect(toggle).toHaveBeenCalledOnce();
    expect(
      lastTemplate().find((item) => item.label === "Dynamic Island HUD")
        ?.checked,
    ).toBe(true);

    hudCustomPos = true;
    bus.emit("hud-island.changed");
    const resetItem = lastTemplate().find(
      (item) => item.label === "Reset HUD to Top Center",
    );
    expect(resetItem).toBeDefined();
    resetItem?.click?.(undefined as never, undefined, undefined as never);
    expect(resetPosition).toHaveBeenCalledOnce();

    await host.stop("quit");
  });

  it("rebuilds the tray context menu only once across 500 downloading bundle progress updates", async () => {
    const bus = new EventBus();
    const tray = new TrayModule({ quit: vi.fn() });
    let bundleState:
      | { readonly kind: "idle" }
      | {
          readonly kind: "downloading";
          readonly version: string;
          readonly changedModules: readonly ("web" | "backend")[];
          readonly bytesDownloaded: number;
          readonly bytesTotal: number;
        }
      | {
          readonly kind: "staged";
          readonly version: string;
          readonly changedModules: readonly ("web" | "backend")[];
        } = { kind: "idle" };
    let orchestratorState:
      | { readonly kind: "idle" }
      | {
          readonly kind: "ready";
          readonly version: string;
          readonly diff: {
            readonly scope: "web" | "backend";
            readonly action: "reload-web" | "restart-services";
          };
        } = { kind: "idle" };

    const host = testHost(
      [
        stubModule("Config"),
        new LanguageModule({ systemLanguages: () => ["en-US"] }),
        {
          ...stubModule("ComputerDaemon"),
          computerUseApps: () => [],
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({
            tone: "online",
            label: "Online · Idle",
            running: 0,
          }),
        } as never,
        { ...stubModule("PowerGuard"), alwaysOn: () => false } as never,
        stubModule("Enrollment"),
        stubModule("QuickNote"),
        { ...stubModule("Updater"), state: () => ({ kind: "idle" }) } as never,
        {
          ...stubModule("BundleUpdater"),
          state: () => bundleState,
          lastCheckSucceeded: () => true,
        } as never,
        {
          ...stubModule("ReleaseOrchestrator"),
          state: () => orchestratorState,
        } as never,
        { ...stubModule("Diagnostics"), uploadUrl: () => undefined } as never,
        tray,
      ],
      { computerId: "computer-1" },
      bus,
    );

    await host.start();
    const mockTray = state.trays.at(-1)!;
    // Clear initial startup refresh counts.
    mockTray.setContextMenu.mockClear();
    mockTray.setImage.mockClear();
    mockTray.setToolTip.mockClear();

    const totalBytes = 500 * 32_768;
    for (let i = 0; i < 500; i += 1) {
      bundleState = {
        kind: "downloading",
        version: "0.2.40",
        changedModules: ["web"],
        bytesDownloaded: (i + 1) * 32_768,
        bytesTotal: totalBytes,
      };
      bus.emit("bundle.update_changed", "downloading");
    }

    // Native menu, icon, and tooltip must only refresh once on entering downloading.
    expect(mockTray.setContextMenu).toHaveBeenCalledTimes(1);
    expect(mockTray.setImage).toHaveBeenCalledTimes(1);
    expect(mockTray.setToolTip).toHaveBeenCalledTimes(1);

    // Transitioning out of downloading (e.g. staged -> ready) refreshes the menu again.
    bundleState = {
      kind: "staged",
      version: "0.2.40",
      changedModules: ["web"],
    };
    orchestratorState = {
      kind: "ready",
      version: "0.2.40",
      diff: { scope: "web", action: "reload-web" },
    };
    bus.emit("bundle.update_changed", "staged");
    expect(mockTray.setContextMenu).toHaveBeenCalledTimes(2);

    await host.stop("quit");
  });

  it("rebuilds the tray context menu only once across 500 downloading shell progress updates", async () => {
    const bus = new EventBus();
    const tray = new TrayModule({ quit: vi.fn() });
    let shellState:
      | { readonly kind: "idle" }
      | {
          readonly kind: "downloading";
          readonly version: string;
          readonly progress: {
            readonly bytesDownloaded: number;
            readonly bytesTotal: number;
            readonly bytesPerSecond: number;
          };
        }
      | { readonly kind: "ready"; readonly version: string } = { kind: "idle" };

    const host = testHost(
      [
        stubModule("Config"),
        new LanguageModule({ systemLanguages: () => ["en-US"] }),
        {
          ...stubModule("ComputerDaemon"),
          computerUseApps: () => [],
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({
            tone: "online",
            label: "Online · Idle",
            running: 0,
          }),
        } as never,
        { ...stubModule("PowerGuard"), alwaysOn: () => false } as never,
        stubModule("Enrollment"),
        stubModule("QuickNote"),
        { ...stubModule("Updater"), state: () => shellState } as never,
        { ...stubModule("Diagnostics"), uploadUrl: () => undefined } as never,
        tray,
      ],
      { computerId: "computer-1" },
      bus,
    );

    await host.start();
    const mockTray = state.trays.at(-1)!;
    mockTray.setContextMenu.mockClear();

    const totalBytes = 500 * 65_536;
    for (let i = 0; i < 500; i += 1) {
      shellState = {
        kind: "downloading",
        version: "0.3.6",
        progress: {
          bytesDownloaded: (i + 1) * 65_536,
          bytesTotal: totalBytes,
          bytesPerSecond: 131_072,
        },
      };
      bus.emit("update.changed", "downloading");
    }
    expect(mockTray.setContextMenu).toHaveBeenCalledTimes(1);

    shellState = { kind: "ready", version: "0.3.6" };
    bus.emit("update.changed", "ready");
    expect(mockTray.setContextMenu).toHaveBeenCalledTimes(2);

    await host.stop("quit");
  });
});
