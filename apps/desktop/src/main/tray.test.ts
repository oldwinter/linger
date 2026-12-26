import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_WORLD_RADIO_STATE,
  type WorldRadioDesktopState,
} from "../shared/world-radio.js";

const state = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");
  let headlessSwitch = "";
  let trayShouldThrow = false;
  const trays: MockTray[] = [];
  const toolTips: string[] = [];
  const builtMenus: Array<
    InstanceType<typeof EventEmitter> & { template: unknown }
  > = [];
  const renderTrayIconCalls: unknown[] = [];
  const createMenuSymbol = vi.fn((symbol: string) => ({
    symbol,
    isEmpty: (): boolean => false,
  }));
  const clipboardWriteText = vi.fn();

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
    builtMenus,
    renderTrayIconCalls,
    createMenuSymbol,
    clipboardWriteText,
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
    getVersion: () => "0.16.20",
    commandLine: {
      getSwitchValue: (name: string) =>
        name === "ozone-platform" ? state.getOzonePlatform() : "",
    },
  },
  clipboard: {
    writeText: state.clipboardWriteText,
  },
  Notification: class MockNotification {
    static isSupported = () => false;
    show = vi.fn();
  },
  Menu: {
    buildFromTemplate: vi.fn((template: unknown) => {
      const menu = Object.assign(new state.EventEmitter(), { template });
      state.builtMenus.push(menu);
      return menu;
    }),
  },
  Tray: state.MockTray,
  dialog: { showMessageBox: vi.fn() },
  nativeImage: {
    createEmpty: () => ({
      addRepresentation: vi.fn(),
      setTemplateImage: vi.fn(),
    }),
    createMenuSymbol: state.createMenuSymbol,
  },
  nativeTheme: Object.assign(new state.EventEmitter(), {
    shouldUseDarkColors: false,
  }),
}));

vi.mock("./tray-icon.js", () => ({
  renderTrayIcon: (spec: unknown) => {
    state.renderTrayIconCalls.push(spec);
    return Buffer.alloc(16);
  },
  renderComputerUseBadgeIcon: () => Buffer.alloc(16),
}));

import type { MenuItemConstructorOptions } from "electron";

import { translator } from "../i18n/language.js";
import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import { LanguageModule } from "./language.js";
import type { LinuxTrayHostStatus } from "./linux-tray-probe.js";
import { EventBus } from "./modules.js";
import type { StatusTone } from "./status.js";
import { silentLog, stubModule, testHost } from "./test-support.js";
import { TrayModule } from "./tray.js";
import {
  ABOUT_NAVIGATE_PATH,
  ACTION_CENTER_NAVIGATE_PATH,
  ACTION_CENTER_NEEDS_YOU_NAVIGATE_PATH,
  ACTION_CENTER_RUNNING_NAVIGATE_PATH,
  FALLBACK_TRAY_MENU_SF_SYMBOL,
  LOCAL_MODEL_CHECKUP_NAVIGATE_PATH,
  NETWORK_ACTIVITY_NAVIGATE_PATH,
  PINNED_CARDS_NAVIGATE_PATH,
  SETTINGS_NAVIGATE_PATH,
  TERMINAL_WORKSPACE_NAVIGATE_PATH,
} from "./tray-menu.js";
import { IPC } from "../shared/api.js";
import type { LiveTrayActivitySnapshot } from "./pocket-handoff.js";

const flattenElectronMenu = (
  items: readonly MenuItemConstructorOptions[],
): MenuItemConstructorOptions[] =>
  items.flatMap((item) => [
    item,
    ...(Array.isArray(item.submenu) ? flattenElectronMenu(item.submenu) : []),
  ]);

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

  it("names one pending item and a large count", async () => {
    const f = await startTooltipTray();

    f.tray.setUnreadCount(1);
    expect(f.toolTip()).toBe("LingerX · Online · Idle · 1 pending item");
    f.tray.setUnreadCount(1_234);
    expect(f.toolTip()).toBe("LingerX · Online · Idle · 1,234 pending items");
    f.tray.setUnreadCount(0);
    expect(f.toolTip()).toBe("LingerX · Online · Idle");
    await f.host.stop("quit");
  });

  it("localizes the pending count in zh-CN", async () => {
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

    expect(f.toolTip()).toBe("LingerX · Running 2 Tasks · 3 pending items");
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

  it("opens Live Center on the running tab from busy tray and default route when idle", async () => {
    const f = await startTooltipTray(["en-US"], { enrolled: true });
    const mockTray = state.trays.at(-1)!;
    const idleMenu = mockTray.setContextMenu.mock.calls.at(-1)?.[0] as {
      template: MenuItemConstructorOptions[];
    };
    const idleActionCenterItem = flattenElectronMenu(idleMenu.template).find(
      (item) => item.label === "Live Center…",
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
    const runningItem = flattenElectronMenu(builtMenu.template).find(
      (item) => item.label === "View All Running in Live Center…",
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

  it.each(["headless", "destroyed", "late registration"])(
    "polls only while a native tray exists (%s)",
    async (scenario) => {
      vi.useFakeTimers();
      const { host, tray } = createTrayHost();
      try {
        const headless = scenario === "headless";
        state.setHeadless(headless);
        const getHealth = vi.fn(async () => undefined);
        const bridge = { getCachedHealth: () => undefined, getHealth };
        if (scenario !== "late registration")
          tray.setResourceManager(bridge as never);
        await host.start();
        if (scenario === "late registration")
          tray.setResourceManager(bridge as never);
        expect(getHealth).toHaveBeenCalledTimes(headless ? 0 : 1);
        if (!headless) state.trays.at(-1)!.destroy();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(getHealth).toHaveBeenCalledTimes(headless ? 0 : 1);
      } finally {
        await host.stop("quit");
        vi.useRealTimers();
      }
    },
  );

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
      if (platform === "darwin") {
        // Fail closed on macOS before Tray.start() creates the menu bar icon.
        expect(tray.isAvailableSync()).toBe(false);
        expect(await tray.checkAvailable()).toBe(false);
      }
      await host.start();
      expect(tray.isAvailableSync()).toBe(true);
      expect(await tray.checkAvailable()).toBe(true);
      expect(probe).not.toHaveBeenCalled();
      if (platform === "darwin") {
        const unavailableEvents = vi.fn();
        host.ctx.bus.on("tray.unavailable", unavailableEvents);
        const liveTray = state.trays.at(-1)!;
        liveTray.destroy();
        expect(tray.isAvailableSync()).toBe(false);
        expect(await tray.checkAvailable()).toBe(false);
        expect(unavailableEvents).toHaveBeenCalledTimes(1);
      }
      await host.stop("quit");
      if (platform === "darwin") {
        expect(tray.isAvailableSync()).toBe(false);
        expect(await tray.checkAvailable()).toBe(false);
      }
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

    const toggleItem = flattenElectronMenu(lastTemplate()).find(
      (item) => item.label === "Dynamic Island HUD",
    );
    expect(toggleItem?.checked).toBe(false);
    expect(
      lastTemplate().some((item) => item.label === "Reset HUD to Top Center"),
    ).toBe(false);

    toggleItem?.click?.(undefined as never, undefined, undefined as never);
    expect(toggle).toHaveBeenCalledOnce();
    expect(
      flattenElectronMenu(lastTemplate()).find(
        (item) => item.label === "Dynamic Island HUD",
      )?.checked,
    ).toBe(true);

    hudCustomPos = true;
    bus.emit("hud-island.changed");
    const resetItem = flattenElectronMenu(lastTemplate()).find(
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

    // Native menu refreshes once on entering downloading; unchanged icon and
    // tooltip are skipped entirely by signature deduplication.
    expect(mockTray.setContextMenu).toHaveBeenCalledTimes(1);
    expect(mockTray.setImage).toHaveBeenCalledTimes(0);
    expect(mockTray.setToolTip).toHaveBeenCalledTimes(0);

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

  it("renders dual-count macOS titles, SF Symbols, badges, sublabels, and non-hijacking shortcuts", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    const bus = new EventBus();
    const navigate = vi.fn();
    const showQuickNote = vi.fn();
    const closeAllPinned = vi.fn();
    const refreshIfStale = vi.fn(async () => {});
    const send = vi.fn();
    let trayActivity: LiveTrayActivitySnapshot = {
      needsYouCount: 3,
      runningCount: 14,
      waitingWorkItemsCount: 0,
      needsYouItems: [
        {
          id: "dec-1",
          kind: "decision",
          decisionId: "dec-1",
          title: "Approve production deploy",
          requesterName: "Codex",
          roomId: "room-deploy",
          riskTier: "high",
        },
        {
          id: "term-1",
          kind: "terminal",
          title: "pnpm deploy",
          detail: "Needs input",
          isRemote: false,
          terminal: { computerId: "cmp-1", address: "main:0.1" },
        },
      ],
      runningItems: [
        {
          id: "task-1",
          kind: "task",
          title: "Sync repository",
          assigneeName: "Linger",
          status: "running",
          roomId: "room-sync",
        },
      ],
      terminals: [
        {
          id: "term-1",
          label: "pnpm deploy",
          detail: "Needs input",
          status: "blocked",
          isRemote: false,
          computerId: "cmp-1",
          address: "main:0.1",
        },
      ],
      herdrAvailable: true,
      networkPrivacy: {
        available: true,
        localOnly: false,
        pendingApprovals: 2,
        offDeviceBytes: 1024,
      },
      anotherMeName: "Linger",
    };
    let statusRunning = 1;
    const tray = new TrayModule({ quit: vi.fn() });
    const host = testHost(
      [
        stubModule("Config"),
        new LanguageModule({ systemLanguages: () => ["en-US"] }),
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
            running: statusRunning,
          }),
        } as never,
        { ...stubModule("PowerGuard"), alwaysOn: () => false } as never,
        {
          ...stubModule("WindowManager"),
          show: vi.fn(),
          navigate,
          webContents: () => ({ send, isDestroyed: () => false }),
        } as never,
        stubModule("Enrollment"),
        { ...stubModule("QuickNote"), show: showQuickNote } as never,
        {
          ...stubModule("Updater"),
          state: () => ({ kind: "waiting", version: "0.20.0" }),
        } as never,
        {
          ...stubModule("Diagnostics"),
          uploadUrl: () => undefined,
          readRecentLogs: vi.fn(async () => "recent log line"),
        } as never,
        {
          ...stubModule("PocketHandoff"),
          snapshot: () => ({
            trayActivity,
            lastInboxSyncAt: Date.now(),
          }),
          refreshIfStale,
        } as never,
        {
          ...stubModule("GlobalShortcut"),
          state: () => ({
            quickPanel: {
              enabled: true,
              accelerator: "CommandOrControl+Shift+L",
            },
            quickNote: {
              enabled: true,
              accelerator: "CommandOrControl+Shift+N",
            },
          }),
        } as never,
        {
          ...stubModule("PinnedCards"),
          list: () => ({ items: [{ widgetId: "w-1" }, { widgetId: "w-2" }] }),
          closeAll: closeAllPinned,
        } as never,
        tray,
      ],
      {
        computerId: "cmp-1",
        tenantId: "tenant-1",
        autoInstallUpdatesWhenIdle: false,
      },
      bus,
    );

    await host.start();
    const mockTray = state.trays.at(-1)!;
    expect(mockTray.setTitle).toHaveBeenLastCalledWith("3 · 14", {
      fontType: "monospacedDigit",
    });
    expect(state.renderTrayIconCalls.at(-1)).toMatchObject({
      tone: "busy",
      needsYouActive: true,
    });
    expect(state.toolTips.at(-1)).toBe("LingerX · 3 need you · 14 running");

    const lastMenu = () => state.builtMenus.at(-1)!;
    const lastTemplate = () =>
      lastMenu().template as MenuItemConstructorOptions[];
    const flat = flattenElectronMenu(lastTemplate());

    // macOS SF Symbols + native badge & sublabel + acceleratorWorksWhenHidden: false
    const statusMenu = lastTemplate()[0];
    expect(statusMenu?.label).toBe("Online · 3 Need You · 14 Running");
    expect(statusMenu?.badge).toEqual({ count: 3, type: "alerts" });
    expect(statusMenu?.icon).toBeDefined();

    const needsYouMenu = flat.find((item) => item.label === "Needs You");
    expect(needsYouMenu?.badge).toEqual({ count: 3, type: "alerts" });
    expect(needsYouMenu?.icon).toBeDefined();
    expect(state.createMenuSymbol).toHaveBeenCalledWith("bell.badge");

    const quickAsk = lastTemplate().find(
      (item) => item.label === "Quick Ask Linger",
    );
    expect(quickAsk?.accelerator).toBe("CommandOrControl+Shift+L");
    expect(quickAsk?.acceleratorWorksWhenHidden).toBe(false);
    expect(quickAsk?.registerAccelerator).toBeUndefined();

    // Checkbox items keep their SF Symbol alongside macOS AppKit's state column.
    const keepAwake = flat.find((item) => item.label === "Keep Online");
    expect(keepAwake?.type).toBe("checkbox");
    expect(keepAwake?.icon).toMatchObject({ symbol: "cup.and.saucer" });

    // autoInstallUpdatesWhenIdle: false forwarded from config changes waiting label.
    expect(
      flat.some(
        (item) => item.label === "Updating to 0.20.0 When Tasks Finish",
      ),
    ).toBe(true);

    // menu-will-show triggers PocketHandoff.refreshIfStale(3_000).
    lastMenu().emit("menu-will-show");
    expect(refreshIfStale).toHaveBeenCalledWith(3_000);

    // Emitting identical pocket-handoff state skips redundant setContextMenu.
    mockTray.setContextMenu.mockClear();
    bus.emit("pocket-handoff.updated");
    expect(mockTray.setContextMenu).not.toHaveBeenCalled();

    // Submenu item clicks navigate accurately.
    flat
      .find((item) => item.label === "Approve production deploy")
      ?.click?.(undefined as never, undefined, undefined as never);
    expect(navigate).toHaveBeenLastCalledWith("/t/tenant-1/rooms/room-deploy");

    flat
      .find((item) => item.label === "pnpm deploy")
      ?.click?.(undefined as never, undefined, undefined as never);
    expect(navigate).toHaveBeenLastCalledWith(
      "/t/tenant-1/terminal?computerId=cmp-1&address=main%3A0.1",
    );

    flat
      .find((item) => item.label === "Open Terminal Workspace…")
      ?.click?.(undefined as never, undefined, undefined as never);
    expect(navigate).toHaveBeenLastCalledWith(TERMINAL_WORKSPACE_NAVIGATE_PATH);

    flat
      .find((item) => item.label === "Privacy & Network")
      ?.click?.(undefined as never, undefined, undefined as never);
    expect(navigate).toHaveBeenLastCalledWith(NETWORK_ACTIVITY_NAVIGATE_PATH);

    flat
      .find((item) => item.label === "Pinned Cards Wall…")
      ?.click?.(undefined as never, undefined, undefined as never);
    expect(navigate).toHaveBeenLastCalledWith(PINNED_CARDS_NAVIGATE_PATH);

    flat
      .find((item) => item.label === "Close All Pinned Cards (2)")
      ?.click?.(undefined as never, undefined, undefined as never);
    expect(closeAllPinned).toHaveBeenCalledOnce();

    flat
      .find((item) => item.label === "Quick Dispatch to Linger")
      ?.click?.(undefined as never, undefined, undefined as never);
    expect(showQuickNote).toHaveBeenCalledWith("dispatch");

    flat
      .find((item) => item.label === "View All Needs You in Live Center…")
      ?.click?.(undefined as never, undefined, undefined as never);
    expect(navigate).toHaveBeenLastCalledWith(
      ACTION_CENTER_NEEDS_YOU_NAVIGATE_PATH,
    );

    flat
      .find((item) => item.label === "View All Running in Live Center…")
      ?.click?.(undefined as never, undefined, undefined as never);
    expect(navigate).toHaveBeenLastCalledWith(
      ACTION_CENTER_RUNNING_NAVIGATE_PATH,
    );

    flat
      .find((item) => item.label?.startsWith("About LingerX"))
      ?.click?.(undefined as never, undefined, undefined as never);
    expect(navigate).toHaveBeenLastCalledWith(ABOUT_NAVIGATE_PATH);

    flat
      .find((item) => item.label === "Settings…")
      ?.click?.(undefined as never, undefined, undefined as never);
    expect(navigate).toHaveBeenLastCalledWith(SETTINGS_NAVIGATE_PATH);

    // Dual-count transitions: Needs You only -> "• 2", Running only -> "5", Idle -> "".
    statusRunning = 0;
    trayActivity = {
      ...trayActivity,
      needsYouCount: 2,
      runningCount: 0,
      runningItems: [],
    };
    bus.emit("pocket-handoff.updated");
    expect(mockTray.setTitle).toHaveBeenLastCalledWith("• 2", {
      fontType: "monospacedDigit",
    });

    trayActivity = {
      ...trayActivity,
      needsYouCount: 0,
      runningCount: 5,
      needsYouItems: [],
    };
    bus.emit("pocket-handoff.updated");
    expect(mockTray.setTitle).toHaveBeenLastCalledWith("5", {
      fontType: "monospacedDigit",
    });
    expect(state.renderTrayIconCalls.at(-1)).toMatchObject({
      tone: "busy",
      needsYouActive: false,
    });

    trayActivity = {
      ...trayActivity,
      needsYouCount: 0,
      runningCount: 0,
      needsYouItems: [],
      runningItems: [],
    };
    bus.emit("pocket-handoff.updated");
    expect(mockTray.setTitle).toHaveBeenLastCalledWith("");

    await host.stop("quit");
  });

  it("uses registerAccelerator: false and skips SF Symbols on Windows", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    state.createMenuSymbol.mockClear();
    const tray = new TrayModule({ quit: vi.fn() });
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
        { ...stubModule("Diagnostics"), uploadUrl: () => undefined } as never,
        {
          ...stubModule("GlobalShortcut"),
          state: () => ({
            quickPanel: {
              enabled: true,
              accelerator: "CommandOrControl+Shift+L",
            },
            quickNote: {
              enabled: true,
              accelerator: "CommandOrControl+Shift+N",
            },
          }),
        } as never,
        tray,
      ],
      { computerId: "cmp-1" },
    );

    await host.start();
    const template = state.builtMenus.at(-1)!
      .template as MenuItemConstructorOptions[];
    const quickAsk = template.find((item) => item.label === "Quick Ask");
    expect(quickAsk?.accelerator).toBe("CommandOrControl+Shift+L");
    expect(quickAsk?.registerAccelerator).toBe(false);
    expect(quickAsk?.acceleratorWorksWhenHidden).toBeUndefined();
    expect(quickAsk?.icon).toBeUndefined();
    expect(state.createMenuSymbol).not.toHaveBeenCalled();

    await host.stop("quit");
  });

  it("copies recent redacted logs to clipboard and handles empty and failing reads", async () => {
    const writeClipboard = vi.fn();
    const showNotification = vi.fn();
    const readRecentLogs = vi
      .fn<() => Promise<string | null>>()
      .mockResolvedValueOnce("line 1\nline 2")
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("EACCES"));

    const tray = new TrayModule({
      quit: vi.fn(),
      writeClipboard,
      showNotification,
    });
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
          ...stubModule("Diagnostics"),
          uploadUrl: () => undefined,
          readRecentLogs,
        } as never,
        tray,
      ],
      { computerId: "cmp-1" },
    );

    await host.start();
    const clickCopy = async () => {
      const template = state.builtMenus.at(-1)!
        .template as MenuItemConstructorOptions[];
      const item = flattenElectronMenu(template).find(
        (i) => i.label === "Copy Recent Logs",
      );
      expect(item).toBeDefined();
      item?.click?.(undefined as never, undefined, undefined as never);
      await Promise.resolve();
      await Promise.resolve();
    };

    await clickCopy();
    expect(writeClipboard).toHaveBeenCalledWith("line 1\nline 2");
    expect(showNotification).toHaveBeenLastCalledWith(
      "Recent logs copied",
      "Redacted recent log entries were copied to your clipboard.",
    );

    await clickCopy();
    expect(writeClipboard).toHaveBeenCalledTimes(1);
    expect(showNotification).toHaveBeenLastCalledWith(
      "Copy Recent Logs",
      "No log entries are available to copy yet.",
    );

    await clickCopy();
    expect(writeClipboard).toHaveBeenCalledTimes(1);
    expect(showNotification).toHaveBeenLastCalledWith(
      "Copy Recent Logs",
      "Couldn't read recent logs. Try Show Logs instead.",
    );

    await host.stop("quit");
  });

  it("syncs interface mode between tray radio items and renderer and resets on server change", async () => {
    const bus = new EventBus();
    const send = vi.fn();
    const tray = new TrayModule({ quit: vi.fn() });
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
        {
          ...stubModule("WindowManager"),
          show: vi.fn(),
          webContents: () => ({ send, isDestroyed: () => false }),
        } as never,
        stubModule("Enrollment"),
        stubModule("QuickNote"),
        { ...stubModule("Updater"), state: () => ({ kind: "idle" }) } as never,
        { ...stubModule("Diagnostics"), uploadUrl: () => undefined } as never,
        tray,
      ],
      { computerId: "cmp-1" },
      bus,
    );

    await host.start();
    const flatMenu = () =>
      flattenElectronMenu(
        state.builtMenus.at(-1)!.template as MenuItemConstructorOptions[],
      );

    // Before renderer reports a mode, the toggle stays unavailable (disabled label).
    expect(
      flatMenu().find((item) => item.label === "Open window to switch mode")
        ?.enabled,
    ).toBe(false);

    // Renderer reports "simple" -> radio items appear and clicking "Engineering Mode" sends IPC.
    tray.setInterfaceMode("simple");
    const simpleRadio = flatMenu().find(
      (item) => item.label === "Everyday Mode",
    );
    const expertRadio = flatMenu().find(
      (item) => item.label === "Engineering Mode",
    );
    expect(simpleRadio?.type).toBe("radio");
    expect(simpleRadio?.checked).toBe(true);
    expect(expertRadio?.checked).toBe(false);

    expertRadio?.click?.(undefined as never, undefined, undefined as never);
    expect(send).toHaveBeenCalledWith(IPC.interfaceModeSetEvent, "expert");
    expect(
      flatMenu().find((item) => item.label === "Engineering Mode")?.checked,
    ).toBe(true);

    // Switching servers clears stale mode so another account is never mutated blindly.
    bus.emit("server.changed", "https://other.example");
    expect(
      flatMenu().find((item) => item.label === "Open window to switch mode")
        ?.enabled,
    ).toBe(false);

    await host.stop("quit");
  });

  it("renders conditional World Radio submenu with dot.radiowaves.left.and.right SF Symbol and dispatches commands", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    state.createMenuSymbol.mockClear();
    const bus = new EventBus();
    let radioState: WorldRadioDesktopState = { ...DEFAULT_WORLD_RADIO_STATE };
    const dispatchCommand = vi.fn();

    const tray = new TrayModule({ quit: vi.fn() });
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
        { ...stubModule("Diagnostics"), uploadUrl: () => undefined } as never,
        {
          ...stubModule("WorldRadio"),
          state: () => radioState,
          dispatchCommand,
        } as never,
        tray,
      ],
      { computerId: "cmp-1" },
      bus,
    );

    await host.start();
    const flatMenu = () =>
      flattenElectronMenu(
        state.builtMenus.at(-1)!.template as MenuItemConstructorOptions[],
      );

    expect(
      flatMenu().find((item) => item.label === "World Radio"),
    ).toBeUndefined();
    expect(state.createMenuSymbol).not.toHaveBeenCalledWith(
      "dot.radiowaves.left.and.right",
    );

    radioState = {
      ...DEFAULT_WORLD_RADIO_STATE,
      labEnabled: true,
      playing: true,
      stationId: "is-ruv",
      stationName: "RUV Ras 2",
      city: "Reykjavik",
      countryCode: "IS",
      localTime: "18:40",
    };
    bus.emit("world-radio.state-changed", radioState);

    expect(state.createMenuSymbol).toHaveBeenCalledWith(
      "dot.radiowaves.left.and.right",
    );
    const items = flatMenu();
    expect(items.find((item) => item.label === "World Radio")).toBeDefined();
    expect(
      items.find((item) => item.label === "Now Playing · Reykjavik · RUV Ras 2")
        ?.enabled,
    ).toBe(false);

    items
      .find((item) => item.label === "Pause")
      ?.click?.(undefined as never, undefined, undefined as never);
    items
      .find((item) => item.label === "Roam Next Station")
      ?.click?.(undefined as never, undefined, undefined as never);
    items
      .find((item) => item.label === "Open Break Stage")
      ?.click?.(undefined as never, undefined, undefined as never);

    expect(dispatchCommand).toHaveBeenNthCalledWith(1, { action: "toggle" });
    expect(dispatchCommand).toHaveBeenNthCalledWith(2, { action: "next" });
    expect(dispatchCommand).toHaveBeenNthCalledWith(3, {
      action: "open_stage",
    });

    await host.stop("quit");
  });

  it("navigates to /settings/models/checkup from Group 3 checkup item without altering tray title counts", async () => {
    const bus = new EventBus();
    const navigate = vi.fn();
    const tray = new TrayModule({ quit: vi.fn() });
    let activity: LiveTrayActivitySnapshot = {
      needsYouCount: 0,
      runningCount: 0,
      waitingWorkItemsCount: 0,
      needsYouItems: [],
      runningItems: [],
      terminals: [],
      herdrAvailable: false,
      networkPrivacy: {
        available: true,
        localOnly: true,
        pendingApprovals: 0,
        offDeviceBytes: 0,
      },
      localModelCheckup: {
        severity: "critical",
        actionableCount: 2,
        regressedCount: 0,
      },
    };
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
        {
          ...stubModule("WindowManager"),
          show: vi.fn(),
          navigate,
        } as never,
        {
          ...stubModule("PocketHandoff"),
          snapshot: () => ({ trayActivity: activity }),
        } as never,
        stubModule("Enrollment"),
        stubModule("QuickNote"),
        { ...stubModule("Updater"), state: () => ({ kind: "idle" }) } as never,
        { ...stubModule("Diagnostics"), uploadUrl: () => undefined } as never,
        tray,
      ],
      { computerId: "cmp-1" },
      bus,
    );

    await host.start();
    const latestTray = state.trays.at(-1)!;
    // Tray bar dual counts remain empty even when checkup is critical.
    if (process.platform === "darwin") {
      expect(latestTray.setTitle).toHaveBeenLastCalledWith("");
    } else {
      expect(latestTray.setTitle).not.toHaveBeenCalled();
    }

    const flat = () =>
      flattenElectronMenu(
        state.builtMenus.at(-1)!.template as MenuItemConstructorOptions[],
      );
    const checkupEntry = flat().find((item) =>
      String(item.label ?? "").startsWith("Local Model Checkup"),
    );
    expect(checkupEntry).toBeDefined();
    checkupEntry?.click?.(undefined as never, undefined, undefined as never);
    expect(navigate).toHaveBeenCalledWith(LOCAL_MODEL_CHECKUP_NAVIGATE_PATH);

    // When computerId is present, navigate preserves ?computer=... query.
    activity = {
      ...activity,
      localModelCheckup: {
        severity: "regressed",
        actionableCount: 1,
        regressedCount: 1,
        computerId: "cmp-studio",
      },
    };
    bus.emit("pocket-handoff.updated");
    const regressedEntry = flat().find((item) =>
      String(item.label ?? "").startsWith("Local Model Checkup"),
    );
    regressedEntry?.click?.(undefined as never, undefined, undefined as never);
    expect(navigate).toHaveBeenLastCalledWith(
      `${LOCAL_MODEL_CHECKUP_NAVIGATE_PATH}?computer=cmp-studio`,
    );

    await host.stop("quit");
  });

  it("attaches resolved SF Symbol icons to every interactive macOS tray item including Air-Gapped Mode, toggles, Open, and Quit", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    state.createMenuSymbol.mockClear();
    const bus = new EventBus();
    let airgapEnabled = false;
    let airgapBlockedCount = 0;

    const tray = new TrayModule({ quit: vi.fn(), appVersion: "0.16.20" });
    const host = testHost(
      [
        stubModule("Config"),
        new LanguageModule({ systemLanguages: () => ["en-US"] }),
        {
          ...stubModule("ComputerDaemon"),
          computerUseApps: () => [
            {
              bundleId: "com.apple.Safari",
              appName: "Safari",
              pid: 1,
              windowIds: [],
            },
            {
              bundleId: "com.apple.Notes",
              appName: "Notes",
              pid: 2,
              windowIds: [],
            },
          ],
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({
            tone: "busy",
            label: "Running 2 Tasks",
            running: 2,
          }),
        } as never,
        { ...stubModule("PowerGuard"), alwaysOn: () => true } as never,
        stubModule("Enrollment"),
        stubModule("QuickNote"),
        {
          ...stubModule("Updater"),
          state: () => ({ kind: "waiting", version: "0.20.0" }),
        } as never,
        {
          ...stubModule("Diagnostics"),
          uploadUrl: () => "https://diag.example",
        } as never,
        {
          ...stubModule("AirgapController"),
          getState: () => ({
            enabled: airgapEnabled,
            blockedCount: airgapBlockedCount,
          }),
          isEnabled: () => airgapEnabled,
        } as never,
        {
          ...stubModule("HudIsland"),
          isEnabled: () => true,
          hasCustomPosition: () => true,
        } as never,
        {
          ...stubModule("PinnedCards"),
          list: () => ({ items: [{ widgetId: "w-1" }] }),
        } as never,
        {
          ...stubModule("PointChat"),
          startSession: vi.fn(),
        } as never,
        {
          ...stubModule("WorldRadio"),
          state: () => ({
            ...DEFAULT_WORLD_RADIO_STATE,
            labEnabled: true,
            playing: true,
            city: "Tokyo",
            stationName: "J-Wave",
          }),
        } as never,
        {
          ...stubModule("DeferredBackgroundUpgrade"),
          state: () => ({
            phase: "pending",
            mode: "natural_idle",
            runningVersion: "0.16.19",
            targetVersion: "0.16.20",
            activeOperations: 1,
            activeModelInvokes: 0,
            pendingComponents: ["daemon"],
          }),
        } as never,
        tray,
      ],
      {
        computerId: "cmp-1",
      },
      bus,
    );

    await host.start();
    tray.setInterfaceMode("expert");

    const assertEveryInteractiveItemHasIcon = () => {
      const flat = flattenElectronMenu(
        state.builtMenus.at(-1)!.template as MenuItemConstructorOptions[],
      );
      const missingIcons = flat.filter(
        (entry) =>
          entry.type !== "separator" &&
          entry.enabled !== false &&
          entry.icon === undefined,
      );
      expect(missingIcons.map((entry) => entry.label)).toEqual([]);
      return flat;
    };

    const flatOff = assertEveryInteractiveItemHasIcon();
    const airgapOff = flatOff.find((item) => item.label === "Air-Gapped Mode");
    expect(airgapOff?.type).toBe("checkbox");
    expect(airgapOff?.checked).toBe(false);
    expect(airgapOff?.icon).toMatchObject({ symbol: "airplane" });

    expect(
      flatOff.find((item) => item.label === "Open LingerX")?.icon,
    ).toMatchObject({ symbol: "macwindow" });
    expect(
      flatOff.find((item) => item.label === "Quit LingerX")?.icon,
    ).toMatchObject({ symbol: "power" });
    expect(
      flatOff.find((item) => item.label === "Dynamic Island HUD")?.icon,
    ).toMatchObject({ symbol: "capsule.inset.filled" });
    expect(
      flatOff.find((item) => item.label === "Everyday Mode")?.icon,
    ).toMatchObject({ symbol: "leaf" });
    expect(
      flatOff.find((item) => item.label === "Engineering Mode")?.icon,
    ).toMatchObject({ symbol: "slider.horizontal.3" });

    // Enabling Air-Gapped Mode preserves the airplane icon alongside checked: true.
    airgapEnabled = true;
    airgapBlockedCount = 3;
    bus.emit("airgap.changed");
    const flatOn = assertEveryInteractiveItemHasIcon();
    const airgapOn = flatOn.find((item) => item.label === "Air-Gapped Mode");
    expect(airgapOn?.type).toBe("checkbox");
    expect(airgapOn?.checked).toBe(true);
    expect(airgapOn?.icon).toMatchObject({ symbol: "airplane" });
    expect(airgapOn?.sublabel).toBe(
      "Hard-locked · 3 outbound attempts blocked",
    );

    await host.stop("quit");
  });

  it("logs a structured warning and falls back to the universal SF Symbol when a primary symbol fails to resolve", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    const warnSpy = vi.spyOn(silentLog, "warn").mockImplementation(() => {});
    const originalImpl = state.createMenuSymbol.getMockImplementation();
    state.createMenuSymbol.mockImplementation((symbol: string) => {
      if (symbol === "airplane") {
        return { symbol, isEmpty: () => true };
      }
      if (symbol === "power") {
        throw new Error("AppKit symbol lookup failure");
      }
      return { symbol, isEmpty: () => false };
    });

    const bus = new EventBus();
    const tray = new TrayModule({ quit: vi.fn() });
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
        { ...stubModule("Diagnostics"), uploadUrl: () => undefined } as never,
        tray,
      ],
      { computerId: "cmp-1" },
      bus,
    );

    try {
      await host.start();
      const flat = flattenElectronMenu(
        state.builtMenus.at(-1)!.template as MenuItemConstructorOptions[],
      );
      expect(
        flat.find((item) => item.label === "Air-Gapped Mode")?.icon,
      ).toMatchObject({ symbol: FALLBACK_TRAY_MENU_SF_SYMBOL });
      expect(
        flat.find((item) => item.label === "Quit LingerX")?.icon,
      ).toMatchObject({ symbol: FALLBACK_TRAY_MENU_SF_SYMBOL });

      expect(warnSpy).toHaveBeenCalledWith("tray.menu_symbol_unavailable", {
        icon: "airgap",
        symbol: "airplane",
      });
      expect(warnSpy).toHaveBeenCalledWith(
        "tray.menu_symbol_unavailable",
        expect.objectContaining({
          icon: "quit",
          symbol: "power",
          error: expect.stringContaining("AppKit symbol lookup failure"),
        }),
      );

      // Re-rendering cached unavailable symbols must not spam duplicate warnings.
      const warnCountAfterStart = warnSpy.mock.calls.filter(
        ([event]) => event === "tray.menu_symbol_unavailable",
      ).length;
      tray.setInterfaceMode("simple");
      const warnCountAfterRefresh = warnSpy.mock.calls.filter(
        ([event]) => event === "tray.menu_symbol_unavailable",
      ).length;
      expect(warnCountAfterRefresh).toBe(warnCountAfterStart);

      await host.stop("quit");
    } finally {
      warnSpy.mockRestore();
      if (originalImpl) {
        state.createMenuSymbol.mockImplementation(originalImpl);
      } else {
        state.createMenuSymbol.mockImplementation((symbol: string) => ({
          symbol,
          isEmpty: () => false,
        }));
      }
    }
  });

  it("routes unified Mobile Companion submenu actions to pair_phone onboarding and MobileCompanion.show without duplicate siblings", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    state.createMenuSymbol.mockClear();
    const bus = new EventBus();
    const onboardingOpened = vi.fn();
    bus.on("onboarding-lx.open", onboardingOpened);
    const showCompanion = vi.fn();
    const tray = new TrayModule({ quit: vi.fn() });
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
        { ...stubModule("MobileCompanion"), show: showCompanion } as never,
        { ...stubModule("Updater"), state: () => ({ kind: "idle" }) } as never,
        { ...stubModule("Diagnostics"), uploadUrl: () => undefined } as never,
        tray,
      ],
      { computerId: "cmp-1" },
      bus,
    );

    await host.start();
    const topTemplate = state.builtMenus.at(-1)!
      .template as MenuItemConstructorOptions[];
    expect(
      topTemplate.filter((item) => item.type !== "separator").length,
    ).toBeLessThanOrEqual(8);

    const safetySub = topTemplate.find(
      (item) => item.label === "Safety & Modes",
    );
    const safetyChildren = Array.isArray(safetySub?.submenu)
      ? safetySub.submenu
      : [];
    expect(
      safetyChildren.filter(
        (item) =>
          item.label === "Mobile Companion" ||
          item.label === "Mobile Companion…" ||
          item.label === "Pair Phone…",
      ),
    ).toHaveLength(1);

    const flat = flattenElectronMenu(topTemplate);
    expect(flat.some((item) => item.label?.includes("Pair Phone"))).toBe(false);

    const quickPairItem = flat.find(
      (item) => item.label === "Quick QR Pairing…",
    );
    expect(quickPairItem?.icon).toMatchObject({ symbol: "qrcode" });
    quickPairItem?.click?.(undefined as never, undefined, undefined as never);
    expect(onboardingOpened).toHaveBeenCalledWith({
      mode: "revisit",
      surface: "pair_phone",
    });

    const openCompanionItem = flat.find(
      (item) => item.label === "Open Mobile Companion…",
    );
    expect(openCompanionItem?.icon).toMatchObject({ symbol: "iphone" });
    openCompanionItem?.click?.(
      undefined as never,
      undefined,
      undefined as never,
    );
    expect(showCompanion).toHaveBeenCalledOnce();

    await host.stop("quit");
  });

  it("raises the window, emits update.open_panel, and triggers an update check from the tray Check for Updates item", async () => {
    const bus = new EventBus();
    const show = vi.fn();
    const check = vi.fn().mockResolvedValue(undefined);
    const openPanelEvents: Array<{ source: string; checkStarted?: boolean }> =
      [];
    bus.on("update.open_panel", (payload) => openPanelEvents.push(payload));

    const tray = new TrayModule({ quit: vi.fn() });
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
        {
          ...stubModule("WindowManager"),
          show,
          navigate: vi.fn(),
        } as never,
        {
          ...stubModule("PocketHandoff"),
          snapshot: () => ({ trayActivity: null }),
        } as never,
        stubModule("Enrollment"),
        stubModule("QuickNote"),
        {
          ...stubModule("Updater"),
          state: () => ({ kind: "idle" }),
          check,
        } as never,
        { ...stubModule("Diagnostics"), uploadUrl: () => undefined } as never,
        tray,
      ],
      { computerId: "cmp-1" },
      bus,
    );

    await host.start();
    try {
      const items = flattenElectronMenu(
        state.builtMenus.at(-1)!.template as MenuItemConstructorOptions[],
      );
      const checkItem = items.find(
        (item) => item.label === "Check for Updates…",
      );
      expect(checkItem).toBeDefined();
      checkItem?.click?.(undefined as never, undefined, undefined as never);

      expect(show).toHaveBeenCalledTimes(1);
      expect(openPanelEvents).toEqual([{ source: "tray", checkStarted: true }]);
      expect(check).toHaveBeenCalledTimes(1);
    } finally {
      await host.stop("quit");
    }
  });

  it("toggles single-run temporary pause and opens sleep settings from tray powerAwake items", async () => {
    const bus = new EventBus();
    const navigate = vi.fn();
    let awakeSnapshot = {
      mode: "prevent-app-suspension" as const,
      pauseOnLowBattery: true,
      lowBatteryThresholdPercent: 20,
      effectiveState: "blocking" as
        | "blocking"
        | "paused_manual"
        | "paused_low_battery",
      blocking: true,
      blockingMode: "prevent-app-suspension" as "prevent-app-suspension" | null,
      activeRunCount: 1,
      temporarilyPaused: false,
      battery: {
        supported: true,
        onBattery: false,
        percent: 80,
        isLow: false,
      },
      debouncingRelease: false,
    };
    const setTemporaryPause = vi.fn((paused: boolean) => {
      awakeSnapshot = {
        ...awakeSnapshot,
        temporarilyPaused: paused,
        effectiveState: paused ? "paused_manual" : "blocking",
        blocking: !paused,
        blockingMode: paused ? null : "prevent-app-suspension",
      };
      bus.emit("power-awake.changed", awakeSnapshot);
      return awakeSnapshot;
    });

    const tray = new TrayModule({ quit: () => {} });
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
            tone: "busy",
            label: "Running 1 Task",
            running: 1,
          }),
        } as never,
        { ...stubModule("PowerGuard"), alwaysOn: () => false } as never,
        {
          ...stubModule("PowerAwakeGuard"),
          snapshot: () => awakeSnapshot,
          setTemporaryPause,
        } as never,
        {
          ...stubModule("WindowManager"),
          show: vi.fn(),
          navigate,
        } as never,
        {
          ...stubModule("PocketHandoff"),
          snapshot: () => ({ trayActivity: null }),
        } as never,
        stubModule("Enrollment"),
        stubModule("QuickNote"),
        {
          ...stubModule("Updater"),
          state: () => ({ kind: "idle" }),
        } as never,
        { ...stubModule("Diagnostics"), uploadUrl: () => undefined } as never,
        tray,
      ],
      { computerId: "cmp-1" },
      bus,
    );

    await host.start();
    try {
      const items1 = flattenElectronMenu(
        state.builtMenus.at(-1)!.template as MenuItemConstructorOptions[],
      );
      const awakeItem = items1.find((item) => item.label === "Running · Awake");
      expect(awakeItem).toBeDefined();
      awakeItem?.click?.(undefined as never, undefined, undefined as never);
      expect(setTemporaryPause).toHaveBeenCalledWith(true);

      const items2 = flattenElectronMenu(
        state.builtMenus.at(-1)!.template as MenuItemConstructorOptions[],
      );
      expect(
        items2.find((item) => item.label === "Awake Paused for Run"),
      ).toBeDefined();

      // Low-battery state item opens Settings > General #power-awake directly.
      awakeSnapshot = {
        ...awakeSnapshot,
        effectiveState: "paused_low_battery",
        blocking: false,
        blockingMode: null,
        temporarilyPaused: false,
        battery: {
          supported: true,
          onBattery: true,
          percent: 15,
          isLow: true,
        },
      };
      bus.emit("power-awake.changed", awakeSnapshot);
      const items3 = flattenElectronMenu(
        state.builtMenus.at(-1)!.template as MenuItemConstructorOptions[],
      );
      const lowBattItem = items3.find(
        (item) => item.label === "Low Battery · Awake Paused",
      );
      expect(lowBattItem).toBeDefined();
      lowBattItem?.click?.(undefined as never, undefined, undefined as never);
      expect(navigate).toHaveBeenCalledWith("/settings/general#power-awake");

      // P2-2: Keep Online active while paused renders honestly on both macOS
      // (native sublabel) and Linux/Windows (inline label suffix because
      // Electron only supports sublabel on darwin).
      const originalPlatform = process.platform;
      try {
        awakeSnapshot = {
          ...awakeSnapshot,
          effectiveState: "paused_manual",
          temporarilyPaused: true,
          keepOnlineActive: true,
        } as typeof awakeSnapshot & { keepOnlineActive: boolean };

        Object.defineProperty(process, "platform", {
          value: "darwin",
          configurable: true,
        });
        bus.emit("power-awake.changed", awakeSnapshot);
        const macItems = flattenElectronMenu(
          state.builtMenus.at(-1)!.template as MenuItemConstructorOptions[],
        );
        const macPausedKeepOnline = macItems.find(
          (item) => item.label === "Awake Paused for Run",
        );
        expect(macPausedKeepOnline?.sublabel).toBe(
          "Keep Online is still active",
        );

        Object.defineProperty(process, "platform", {
          value: "linux",
          configurable: true,
        });
        bus.emit("power-awake.changed", awakeSnapshot);
        const linuxItems = flattenElectronMenu(
          state.builtMenus.at(-1)!.template as MenuItemConstructorOptions[],
        );
        const linuxPausedKeepOnline = linuxItems.find(
          (item) =>
            item.label === "Awake Paused for Run · Keep Online is still active",
        );
        expect(linuxPausedKeepOnline).toBeDefined();
        expect(linuxPausedKeepOnline?.sublabel).toBeUndefined();
      } finally {
        Object.defineProperty(process, "platform", {
          value: originalPlatform,
          configurable: true,
        });
      }
    } finally {
      await host.stop("quit");
    }
  });

  it("P2-6: opens Gateway Console directly on Quick Settings power-awake section when clicking low-battery tray item in Gateway Mode", async () => {
    const bus = new EventBus();
    const showGatewayConsole = vi.fn();
    const tray = new TrayModule({ quit: () => {} });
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
            label: "Online",
            running: 0,
          }),
        } as never,
        { ...stubModule("PowerGuard"), alwaysOn: () => false } as never,
        {
          ...stubModule("PowerAwakeGuard"),
          snapshot: () => ({
            mode: "prevent-app-suspension",
            pauseOnLowBattery: true,
            lowBatteryThresholdPercent: 20,
            effectiveState: "paused_low_battery",
            blocking: false,
            blockingMode: null,
            activeRunCount: 1,
            temporarilyPaused: false,
            battery: {
              supported: true,
              onBattery: true,
              percent: 12,
              isLow: true,
            },
            debouncingRelease: false,
          }),
        } as never,
        {
          ...stubModule("GatewayModeController"),
          isGatewayMode: () => true,
          getState: () => ({ appMode: "gateway", phase: "gateway" }),
        } as never,
        {
          ...stubModule("WindowManager"),
          show: vi.fn(),
          showGatewayConsole,
        } as never,
        {
          ...stubModule("PocketHandoff"),
          snapshot: () => ({ trayActivity: null }),
        } as never,
        stubModule("Enrollment"),
        stubModule("QuickNote"),
        {
          ...stubModule("Updater"),
          state: () => ({ kind: "idle" }),
        } as never,
        { ...stubModule("Diagnostics"), uploadUrl: () => undefined } as never,
        tray,
      ],
      { computerId: "cmp-1" },
      bus,
    );

    await host.start();
    try {
      const items = flattenElectronMenu(
        state.builtMenus.at(-1)!.template as MenuItemConstructorOptions[],
      );
      const lowBattItem = items.find(
        (item) => item.label === "Low Battery · Awake Paused",
      );
      expect(lowBattItem).toBeDefined();
      lowBattItem?.click?.(undefined as never, undefined, undefined as never);
      expect(showGatewayConsole).toHaveBeenCalledWith({
        navigate: { tab: "settings", focusSection: "power-awake" },
      });

      // Clicking Open Resource Manager in Gateway mode navigates to Gateway Console resources tab.
      const openResourcesItem = items.find(
        (item) => item.label === "Open Resource Manager…",
      );
      expect(openResourcesItem).toBeDefined();
      openResourcesItem?.click?.(
        undefined as never,
        undefined,
        undefined as never,
      );
      expect(showGatewayConsole).toHaveBeenCalledWith({
        navigate: { tab: "resources" },
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("gates tray.setContextMenu while menu is open (menu-will-show / menu-will-close) and defers refresh cleanly until close", async () => {
    const bus = new EventBus();
    let runningCount = 0;
    const getHealth = vi.fn(async () => ({
      sampledAtMs: 1_765_000_000_000,
      daemonReachable: true,
      hostMemoryPressure: "normal" as const,
      hostRamTotalBytes: 24 * 1024 ** 3,
      hostRamAvailableBytes: 6.5 * 1024 ** 3,
      hostRamUsedBytes: 17.5 * 1024 ** 3,
      hostSwapUsedBytes: 0.4 * 1024 ** 3,
      hostSwapTotalBytes: 8 * 1024 ** 3,
      hostCompressedBytes: 1 * 1024 ** 3,
      loadAvg: [1, 1, 1] as const,
      activeOperationsCount: 0,
      parkedResidentsCount: 0,
      loadedModelsCount: 0,
      knownOrphanCount: 0,
      knownOrphanBytes: 0,
      reclaimableEstimateBytes: 0,
      backpressureActive: false,
      electronMemoryBytes: 300 * 1024 ** 2,
      nativeServicesMemoryBytes: 200 * 1024 ** 2,
      totalLingerXMemoryBytes: 500 * 1024 ** 2,
    }));
    const tray = new TrayModule({ quit: () => {} });
    tray.setResourceManager({
      getCachedHealth: () => undefined,
      getHealth,
      runAction: vi.fn(),
    } as never);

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
            tone: runningCount > 0 ? "busy" : "online",
            label: runningCount > 0 ? "Running 1 Task" : "Online · Idle",
            running: runningCount,
          }),
        } as never,
        { ...stubModule("PowerGuard"), alwaysOn: () => false } as never,
        {
          ...stubModule("PocketHandoff"),
          snapshot: () => ({ trayActivity: null }),
          refreshIfStale: vi.fn(async () => undefined),
        } as never,
        stubModule("Enrollment"),
        stubModule("QuickNote"),
        {
          ...stubModule("Updater"),
          state: () => ({ kind: "idle" }),
        } as never,
        { ...stubModule("Diagnostics"), uploadUrl: () => undefined } as never,
        tray,
      ],
      { computerId: "cmp-1" },
      bus,
    );

    await host.start();
    try {
      const mockTray = state.trays.at(-1)!;
      const openMenu = state.builtMenus.at(-1)!;
      mockTray.setContextMenu.mockClear();

      // Opening menu sets #menuOpen = true and refreshes health with 5s maxAgeMs.
      openMenu.emit("menu-will-show");
      expect(getHealth).toHaveBeenCalledWith({ maxAgeMs: 5_000 });

      // State updates while menu is open MUST NOT call tray.setContextMenu!
      runningCount = 1;
      bus.emit("status.changed", {
        tone: "busy",
        label: "Running 1 Task",
      });
      expect(mockTray.setContextMenu).not.toHaveBeenCalled();

      // Closing menu flushes the deferred refresh exactly once.
      openMenu.emit("menu-will-close");
      expect(mockTray.setContextMenu).toHaveBeenCalledTimes(1);
    } finally {
      await host.stop("quit");
    }
  });

  it("polls resource health every 15s in the background, handles Keep Awake mode & low-battery toggles, and emits native relief notifications", async () => {
    vi.useFakeTimers();
    try {
      const bus = new EventBus();
      const notifications: Array<{ title: string; body: string }> = [];
      let awakeSnapshot = {
        mode: "prevent-app-suspension" as
          | "prevent-app-suspension"
          | "prevent-display-sleep"
          | "off",
        pauseOnLowBattery: true,
        lowBatteryThresholdPercent: 20,
        effectiveState: "idle" as "idle" | "off",
        blocking: false,
        blockingMode: null,
        activeRunCount: 0,
        temporarilyPaused: false,
        battery: {
          supported: true,
          onBattery: false,
          percent: 90,
          isLow: false,
        },
        debouncingRelease: false,
      };
      const updatePreferences = vi.fn((patch: Record<string, unknown>) => {
        awakeSnapshot = {
          ...awakeSnapshot,
          ...(patch.mode
            ? {
                mode: patch.mode as typeof awakeSnapshot.mode,
                effectiveState: patch.mode === "off" ? "off" : "idle",
              }
            : {}),
          ...(typeof patch.pauseOnLowBattery === "boolean"
            ? { pauseOnLowBattery: patch.pauseOnLowBattery }
            : {}),
        };
        bus.emit("power-awake.changed", awakeSnapshot);
        return awakeSnapshot;
      });

      const getHealth = vi.fn(async () => ({
        sampledAtMs: 1_765_000_000_000,
        daemonReachable: true,
        hostMemoryPressure: "normal" as const,
        hostRamTotalBytes: 24 * 1024 ** 3,
        hostRamAvailableBytes: 6.5 * 1024 ** 3,
        hostRamUsedBytes: 17.5 * 1024 ** 3,
        hostSwapUsedBytes: 0.4 * 1024 ** 3,
        hostSwapTotalBytes: 8 * 1024 ** 3,
        hostCompressedBytes: 1 * 1024 ** 3,
        loadAvg: [1, 1, 1] as const,
        activeOperationsCount: 0,
        parkedResidentsCount: 0,
        loadedModelsCount: 0,
        knownOrphanCount: 0,
        knownOrphanBytes: 0,
        reclaimableEstimateBytes: 480 * 1024 ** 2,
        backpressureActive: false,
        electronMemoryBytes: 300 * 1024 ** 2,
        nativeServicesMemoryBytes: 200 * 1024 ** 2,
        totalLingerXMemoryBytes: 500 * 1024 ** 2,
      }));
      const runAction = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          action: "one_click_relief",
          affectedCount: 2,
          reclaimedBytesEstimate: 480 * 1024 ** 2,
        })
        .mockResolvedValueOnce({
          ok: true,
          action: "one_click_relief",
          affectedCount: 0,
          reclaimedBytesEstimate: 0,
        })
        .mockRejectedValueOnce(new Error("daemon disconnected"));

      const tray = new TrayModule({
        quit: () => {},
        showNotification: (title, body) => notifications.push({ title, body }),
      });
      tray.setResourceManager({
        getCachedHealth: () => undefined,
        getHealth,
        runAction,
      } as never);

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
          {
            ...stubModule("PowerAwakeGuard"),
            snapshot: () => awakeSnapshot,
            updatePreferences,
          } as never,
          {
            ...stubModule("PocketHandoff"),
            snapshot: () => ({ trayActivity: null }),
          } as never,
          stubModule("Enrollment"),
          stubModule("QuickNote"),
          {
            ...stubModule("Updater"),
            state: () => ({ kind: "idle" }),
          } as never,
          { ...stubModule("Diagnostics"), uploadUrl: () => undefined } as never,
          tray,
        ],
        { computerId: "cmp-1" },
        bus,
      );

      await host.start();
      try {
        // Initial health poll on start + 15s background polling.
        expect(getHealth).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(getHealth).toHaveBeenCalledTimes(2);
        expect(getHealth).toHaveBeenLastCalledWith({ maxAgeMs: 5_000 });

        // Click Keep Awake display-sleep radio option & low-battery checkbox.
        const flat1 = flattenElectronMenu(
          state.builtMenus.at(-1)!.template as MenuItemConstructorOptions[],
        );
        const displayRadio = flat1.find(
          (i) => i.label === "Also Keep Display Awake",
        );
        expect(displayRadio?.type).toBe("radio");
        displayRadio?.click?.(
          undefined as never,
          undefined,
          undefined as never,
        );
        expect(updatePreferences).toHaveBeenCalledWith({
          mode: "prevent-display-sleep",
        });

        const lowBattCheckbox = flat1.find(
          (i) => i.label === "Pause Automatically on Low Battery (< 20%)",
        );
        expect(lowBattCheckbox?.type).toBe("checkbox");
        lowBattCheckbox?.click?.(
          undefined as never,
          undefined,
          undefined as never,
        );
        expect(updatePreferences).toHaveBeenCalledWith({
          pauseOnLowBattery: false,
        });

        // Click Free Background Memory: 1) reclaimed 480 MB, 2) already clean, 3) error caught cleanly.
        const reliefItem = flat1.find(
          (i) => i.label === "Free Background Memory",
        );
        expect(reliefItem).toBeDefined();

        reliefItem?.click?.(undefined as never, undefined, undefined as never);
        await vi.advanceTimersByTimeAsync(0);
        expect(notifications.at(-1)).toEqual({
          title: "Background Memory Freed",
          body: "Freed about 480 MB without interrupting active chats.",
        });

        reliefItem?.click?.(undefined as never, undefined, undefined as never);
        await vi.advanceTimersByTimeAsync(0);
        expect(notifications.at(-1)).toEqual({
          title: "Background Memory Freed",
          body: "Memory is already clean.",
        });

        reliefItem?.click?.(undefined as never, undefined, undefined as never);
        await vi.advanceTimersByTimeAsync(0);
        expect(notifications.at(-1)).toEqual({
          title: "Memory Relief Failed",
          body: "Could not free background memory right now. Try again in Resource Manager.",
        });
      } finally {
        await host.stop("quit");
      }

      // Timer MUST be cleared after stop().
      const countAfterStop = getHealth.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(getHealth).toHaveBeenCalledTimes(countAfterStop);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hides stale local V2 updates and blocks orchestrator applyStaged after local -> remote server.changed", async () => {
    let localMode = true;
    const shellInstall = vi.fn(async () => {});
    const shellCheck = vi.fn(async () => {});
    const applyStaged = vi.fn(async () => true);
    const bundleCheck = vi.fn(async () => {});
    const bus = new EventBus();
    const tray = new TrayModule({
      quit: vi.fn(),
      isLocalMode: async () => localMode,
    });
    const host = testHost(
      [
        {
          ...stubModule("ComputerDaemon"),
          computerUseApps: () => [],
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({ tone: "ready", label: "Ready" }),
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
        stubModule("QuickNote"),
        {
          ...stubModule("SetupWindow"),
          showApp: vi.fn(),
        } as never,
        {
          ...stubModule("Updater"),
          state: () => ({ kind: "idle" }),
          install: shellInstall,
          check: shellCheck,
          openDownloadPage: vi.fn(async () => {}),
        } as never,
        {
          ...stubModule("BundleUpdater"),
          state: () => ({
            kind: "staged",
            version: "0.2.9",
            changedModules: ["web"],
          }),
          lastCheckSucceeded: () => true,
          shouldManageUpdates: () => localMode,
          check: bundleCheck,
        } as never,
        {
          ...stubModule("ReleaseOrchestrator"),
          state: () => ({
            kind: "ready",
            version: "0.2.9",
            diff: {
              changedModules: ["web"],
              nodeDepsChanged: false,
              scope: "web",
              action: "reload-page",
              requiresDrain: false,
            },
          }),
          applyStaged,
        } as never,
        {
          ...stubModule("Diagnostics"),
          uploadUrl: () => undefined,
        } as never,
        {
          ...stubModule("Language"),
          t: translator("en"),
        } as never,
        tray,
      ],
      {},
      bus,
    );
    await host.start();
    try {
      const mockTray = state.trays.at(-1)!;
      const latestTemplate = () =>
        flattenElectronMenu(
          (
            mockTray.setContextMenu.mock.calls.at(-1)?.[0] as {
              template: MenuItemConstructorOptions[];
            }
          )?.template ?? [],
        );

      await vi.waitFor(() => {
        expect(
          latestTemplate().some((item) => item.label === "Update Services"),
        ).toBe(true);
      });
      const localInstallItem = latestTemplate().find(
        (item) => item.label === "Update Services",
      )!;

      // Switch local -> remote in the same process.
      localMode = false;
      bus.emit("server.changed", "https://team.example.com");
      await vi.waitFor(() => {
        expect(
          latestTemplate().some((item) => item.label === "Update Services"),
        ).toBe(false);
      });

      // Even if a stale menu click fires after switching to remote, orchestrator.applyStaged must not run.
      localInstallItem.click?.(
        undefined as never,
        undefined,
        undefined as never,
      );
      await vi.waitFor(() => {
        expect(shellInstall).toHaveBeenCalledOnce();
      });
      expect(applyStaged).not.toHaveBeenCalled();
    } finally {
      await host.stop("quit");
    }
  });
});
