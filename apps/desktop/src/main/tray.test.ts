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

import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import { LanguageModule } from "./language.js";
import type { LinuxTrayHostStatus } from "./linux-tray-probe.js";
import { EventBus } from "./modules.js";
import { silentLog, stubModule, testHost } from "./test-support.js";
import { TrayModule } from "./tray.js";

const startTooltipTray = async (systemLanguages: string[] = ["en-US"]) => {
  const status = { label: "Online · Idle", tone: "online" as const };
  const bus = new EventBus();
  const language = new LanguageModule({
    systemLanguages: () => systemLanguages,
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
      { ...stubModule("Status"), current: () => ({ ...status }) } as never,
      { ...stubModule("PowerGuard"), alwaysOn: () => false } as never,
      stubModule("WindowManager"),
      stubModule("Enrollment"),
      { ...stubModule("SetupWindow"), showApp: () => {} } as never,
      stubModule("QuickNote"),
      { ...stubModule("MobileCompanion"), show: () => {} } as never,
      {
        ...stubModule("Updater"),
        state: () => ({ kind: "idle" as const }),
      } as never,
      { ...stubModule("Diagnostics"), uploadUrl: () => undefined } as never,
      tray,
    ],
    {},
    bus,
  );
  await host.start();
  return {
    bus,
    host,
    language,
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
      f.status.tone = "busy" as unknown as typeof f.status.tone;
      f.status.label = "Running 1 Task";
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
});
