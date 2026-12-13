import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");
  let headlessSwitch = "";
  let trayShouldThrow = false;
  let toolTipShouldThrow = false;
  const trays: StrictMockTray[] = [];
  const renderTrayIconCalls: unknown[] = [];

  class StrictMockTray extends EventEmitter {
    #destroyed = false;

    #assertAlive(): void {
      if (this.#destroyed) {
        throw new Error("Object has been destroyed");
      }
    }

    readonly isDestroyed = vi.fn(() => this.#destroyed);
    readonly setToolTip = vi.fn((_value: string) => {
      this.#assertAlive();
      if (toolTipShouldThrow) throw new Error("setToolTip failed");
    });
    readonly setTitle = vi.fn((_value: string) => {
      this.#assertAlive();
    });
    readonly setImage = vi.fn((_image: unknown) => {
      this.#assertAlive();
    });
    readonly setContextMenu = vi.fn((_menu: unknown) => {
      this.#assertAlive();
    });
    readonly destroy = vi.fn(() => {
      this.#assertAlive();
      this.#destroyed = true;
    });

    constructor() {
      super();
      if (trayShouldThrow) throw new Error("Tray init failed");
      trays.push(this);
    }
  }

  const nativeTheme = Object.assign(new EventEmitter(), {
    shouldUseDarkColors: false,
  });

  return {
    EventEmitter,
    trays,
    renderTrayIconCalls,
    StrictMockTray,
    nativeTheme,
    setHeadless(value: boolean) {
      headlessSwitch = value ? "headless" : "";
    },
    setTrayShouldThrow(value: boolean) {
      trayShouldThrow = value;
    },
    setToolTipShouldThrow(value: boolean) {
      toolTipShouldThrow = value;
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
    writeText: vi.fn(),
  },
  Notification: class MockNotification {
    static isSupported = () => false;
    show = vi.fn();
  },
  Menu: {
    buildFromTemplate: vi.fn((template: unknown) =>
      Object.assign(new state.EventEmitter(), { template }),
    ),
  },
  Tray: state.StrictMockTray,
  dialog: { showMessageBox: vi.fn() },
  nativeImage: {
    createEmpty: () => ({
      addRepresentation: vi.fn(),
      setTemplateImage: vi.fn(),
    }),
    createMenuSymbol: vi.fn(() => ({ isEmpty: () => false })),
  },
  nativeTheme: state.nativeTheme,
}));

vi.mock("./tray-icon.js", () => ({
  renderTrayIcon: (spec: unknown) => {
    state.renderTrayIconCalls.push(spec);
    return Buffer.alloc(16);
  },
  renderComputerUseBadgeIcon: () => Buffer.alloc(16),
}));

import { DEFAULT_WORLD_RADIO_STATE } from "../shared/world-radio.js";
import { LanguageModule } from "./language.js";
import { EventBus } from "./modules.js";
import type { StatusTone } from "./status.js";
import { stubModule, testHost } from "./test-support.js";
import { TrayModule } from "./tray.js";

function createChaosHost(initialStatus?: {
  label: string;
  tone: StatusTone;
  running: number;
}) {
  const status = initialStatus ?? {
    label: "Online · Idle",
    tone: "online" as StatusTone,
    running: 0,
  };
  let computerUseApps: Array<{ appName: string; bundleId: string }> = [];
  const bus = new EventBus();
  const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
  const tray = new TrayModule({ quit: vi.fn() });
  const host = testHost(
    [
      stubModule("Config"),
      language,
      {
        ...stubModule("ComputerDaemon"),
        computerUseApps: () => computerUseApps,
        stopComputerUseApp: () => {},
        stopAllComputerUse: () => {},
      } as never,
      { ...stubModule("Status"), current: () => ({ ...status }) } as never,
      { ...stubModule("PowerGuard"), alwaysOn: () => false } as never,
      {
        ...stubModule("WindowManager"),
        show: vi.fn(),
        navigate: vi.fn(),
      } as never,
      stubModule("Enrollment"),
      { ...stubModule("SetupWindow"), showApp: vi.fn() } as never,
      stubModule("QuickNote"),
      { ...stubModule("MobileCompanion"), show: vi.fn() } as never,
      { ...stubModule("Updater"), state: () => ({ kind: "idle" }) } as never,
      { ...stubModule("Diagnostics"), uploadUrl: () => undefined } as never,
      tray,
    ],
    { computerId: "cmp-chaos" },
    bus,
  );
  return {
    bus,
    host,
    status,
    tray,
    setComputerUseApps(apps: Array<{ appName: string; bundleId: string }>) {
      computerUseApps = apps;
    },
  };
}

describe("Chaos QA #995 PoC 2 & PoC 3: tray destruction race and headless timer leak", () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(
    process,
    "platform",
  )!;

  beforeEach(() => {
    vi.useFakeTimers();
    state.trays.length = 0;
    state.renderTrayIconCalls.length = 0;
    state.setHeadless(false);
    state.setTrayShouldThrow(false);
    state.setToolTipShouldThrow(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(process, "platform", originalPlatform);
  });

  it("PoC 2a: survives external nativeTray.destroy() on subsequent bus events, stops animation, and stops cleanly", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    const { bus, host, status, tray, setComputerUseApps } = createChaosHost();
    await host.start();
    expect(state.trays).toHaveLength(1);
    const nativeTray = state.trays[0]!;

    // Enter busy state so the 400ms animation timer starts on non-macOS.
    status.tone = "busy";
    status.running = 2;
    bus.emit("status.changed", { tone: "busy", label: status.label });
    expect(vi.getTimerCount()).toBe(1);

    // Simulate OS/panel destroying the native Tray handle out-of-band.
    nativeTray.destroy();
    expect(nativeTray.isDestroyed()).toBe(true);
    const renderCountBeforeEvents = state.renderTrayIconCalls.length;
    const setImageCallsBefore = nativeTray.setImage.mock.calls.length;

    // None of these event paths may throw "Object has been destroyed".
    expect(() => {
      status.running = 3;
      bus.emit("status.changed", { tone: "busy", label: status.label });
      bus.emit("airgap.changed");
      bus.emit("world-radio.state-changed", DEFAULT_WORLD_RADIO_STATE);
      bus.emit("point-chat.state-changed");
      bus.emit("update.changed", "checking");
      setComputerUseApps([
        { appName: "Chrome", bundleId: "com.google.Chrome" },
      ]);
      state.nativeTheme.emit("updated");
      tray.setUnreadCount(4);
      tray.setInterfaceMode("expert");
    }).not.toThrow();

    expect(vi.getTimerCount()).toBe(0);
    expect(await tray.checkAvailable()).toBe(false);

    vi.advanceTimersByTime(2_400);
    expect(state.renderTrayIconCalls.length).toBe(renderCountBeforeEvents);
    expect(nativeTray.setImage.mock.calls.length).toBe(setImageCallsBefore);

    // Shutting down after external tray destruction must not call destroy() twice.
    await expect(host.stop("quit")).resolves.toBeUndefined();
    expect(nativeTray.destroy).toHaveBeenCalledTimes(1);
  });

  it("PoC 2b: self-heals inside the 400ms animation timer if nativeTray is destroyed before any bus event fires", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    const { bus, host, status } = createChaosHost();
    await host.start();
    const nativeTray = state.trays[0]!;

    status.tone = "busy";
    status.running = 2;
    bus.emit("status.changed", { tone: "busy", label: status.label });
    expect(vi.getTimerCount()).toBe(1);

    // Verify animation runs while the tray is alive.
    const setImageBeforeTick = nativeTray.setImage.mock.calls.length;
    vi.advanceTimersByTime(400);
    expect(nativeTray.setImage.mock.calls.length).toBeGreaterThan(
      setImageBeforeTick,
    );

    // Destroy the native tray with no subsequent bus event.
    nativeTray.destroy();
    const renderCountAfterDestroy = state.renderTrayIconCalls.length;
    const setImageAfterDestroy = nativeTray.setImage.mock.calls.length;

    expect(() => {
      vi.advanceTimersByTime(2_400);
    }).not.toThrow();

    expect(vi.getTimerCount()).toBe(0);
    expect(state.renderTrayIconCalls.length).toBe(renderCountAfterDestroy);
    expect(nativeTray.setImage.mock.calls.length).toBe(setImageAfterDestroy);

    await expect(host.stop("quit")).resolves.toBeUndefined();
  });

  it("PoC 2c: guards darwin setTitle/setToolTip/setContextMenu when nativeTray is destroyed", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    const { bus, host, status, tray } = createChaosHost();
    await host.start();
    const nativeTray = state.trays[0]!;

    nativeTray.destroy();
    expect(() => {
      status.tone = "busy";
      status.running = 2;
      bus.emit("status.changed", { tone: "busy", label: status.label });
      tray.setUnreadCount(Number.POSITIVE_INFINITY);
    }).not.toThrow();

    expect(await tray.checkAvailable()).toBe(false);
    await expect(host.stop("quit")).resolves.toBeUndefined();
  });

  it("PoC 3a: never starts or leaks the 400ms animation timer in headless Linux environments", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    state.setHeadless(true);
    const { bus, host, status } = createChaosHost();
    await host.start();
    expect(state.trays).toHaveLength(0);
    expect(state.renderTrayIconCalls).toHaveLength(0);

    status.tone = "busy";
    status.running = 2;
    bus.emit("status.changed", { tone: "busy", label: status.label });

    vi.advanceTimersByTime(3_000);
    expect(state.renderTrayIconCalls).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    await host.stop("quit");
  });

  it("PoC 3b: never leaks the 400ms animation timer when Tray construction fails", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    state.setTrayShouldThrow(true);
    const { bus, host, status } = createChaosHost();
    await host.start();
    expect(state.trays).toHaveLength(0);

    state.renderTrayIconCalls.length = 0;
    status.tone = "busy";
    status.running = 2;
    bus.emit("status.changed", { tone: "busy", label: status.label });

    vi.advanceTimersByTime(3_000);
    expect(state.renderTrayIconCalls).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    await host.stop("quit");
  });

  it("cleans up a partially initialized Tray when setToolTip fails during start()", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    state.setToolTipShouldThrow(true);
    const { bus, host, status, tray } = createChaosHost();
    await host.start();

    expect(state.trays).toHaveLength(1);
    expect(state.trays[0]!.isDestroyed()).toBe(true);
    expect(await tray.checkAvailable()).toBe(false);

    state.renderTrayIconCalls.length = 0;
    status.tone = "busy";
    status.running = 2;
    bus.emit("status.changed", { tone: "busy", label: status.label });
    vi.advanceTimersByTime(3_000);
    expect(state.renderTrayIconCalls).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    await host.stop("quit");
  });

  it("sanitizes non-finite unread counts passed to TrayModule.setUnreadCount", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    const { host, tray } = createChaosHost();
    await host.start();
    const nativeTray = state.trays[0]!;

    tray.setUnreadCount(Number.POSITIVE_INFINITY);
    tray.setUnreadCount(Number.NaN);
    tray.setUnreadCount(-5);
    const allTips = nativeTray.setToolTip.mock.calls.map(([tip]) => tip);
    for (const tip of allTips) {
      expect(tip).not.toContain("Infinity");
      expect(tip).not.toContain("NaN");
    }

    await host.stop("quit");
  });
});
