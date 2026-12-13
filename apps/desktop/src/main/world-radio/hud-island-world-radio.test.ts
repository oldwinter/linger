import { afterEach, describe, expect, it, vi } from "vitest";

import {
  HUD_ISLAND_IPC,
  type HudNeedsYouItem,
} from "../../shared/hud-island.js";
import {
  DEFAULT_WORLD_RADIO_STATE,
  type WorldRadioDesktopState,
} from "../../shared/world-radio.js";

const fake = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { EventEmitter } =
    require("node:events") as typeof import("node:events");
  /* eslint-enable @typescript-eslint/no-require-imports */

  interface MockEvent {
    readonly sender?: unknown;
    readonly senderFrame?: { readonly url: string } | null;
  }
  type Handler = (event: MockEvent, ...args: unknown[]) => unknown;
  const handlers = new Map<string, Handler>();
  const listeners = new Map<string, Handler>();
  const windows: FakeWindow[] = [];

  class FakeWindow extends EventEmitter {
    bounds: { x: number; y: number; width: number; height: number };
    destroyed = false;
    visible = false;
    readonly webContents = {
      on: () => {},
      setWindowOpenHandler: () => {},
      send: vi.fn(),
    };
    loadURL = vi.fn(async () => {});
    show = vi.fn(() => {
      this.visible = true;
    });
    showInactive = vi.fn(() => {
      this.visible = true;
    });
    hide = vi.fn(() => {
      this.visible = false;
    });
    focus = vi.fn();
    destroy = vi.fn(() => {
      this.destroyed = true;
      this.emit("closed");
    });
    isDestroyed = vi.fn(() => this.destroyed);
    setBackgroundColor = vi.fn();
    setTitle = vi.fn();
    setAlwaysOnTop = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    setMenuBarVisibility = vi.fn();
    getBounds = vi.fn(() => ({ ...this.bounds }));
    setBounds = vi.fn(
      (next: { x: number; y: number; width: number; height: number }) => {
        this.bounds = { ...next };
        this.emit("moved");
      },
    );
    constructor(options: Record<string, unknown>) {
      super();
      this.bounds = {
        x: Number(options.x ?? 0),
        y: Number(options.y ?? 0),
        width: Number(options.width ?? 392),
        height: Number(options.height ?? 80),
      };
      windows.push(this);
    }
  }

  return {
    handlers,
    listeners,
    windows,
    FakeWindow,
    theme: Object.assign(new EventEmitter(), { shouldUseDarkColors: false }),
    screen: Object.assign(new EventEmitter(), {
      workArea: { x: 0, y: 25, width: 1440, height: 875 },
      getPrimaryDisplay() {
        return { workArea: this.workArea };
      },
      getDisplayMatching() {
        return { workArea: this.workArea };
      },
    }),
    pages: {
      protocol: { handle: () => {}, unhandle: () => {} },
    },
  };
});

vi.mock("electron", () => ({
  app: { commandLine: { getSwitchValue: () => "" } },
  BrowserWindow: fake.FakeWindow,
  ipcMain: {
    handle: (ch: string, fn: (e: unknown, ...args: unknown[]) => unknown) =>
      fake.handlers.set(ch, fn),
    removeHandler: (ch: string) => fake.handlers.delete(ch),
    on: (ch: string, fn: (e: unknown, ...args: unknown[]) => void) =>
      fake.listeners.set(ch, fn),
    removeListener: (
      ch: string,
      fn: (e: unknown, ...args: unknown[]) => unknown,
    ) => {
      if (fake.listeners.get(ch) === fn) fake.listeners.delete(ch);
    },
  },
  nativeTheme: fake.theme,
  screen: fake.screen,
  session: { fromPartition: () => fake.pages },
}));
vi.mock("../../shell/hud-island.html", () => ({
  default: '<html lang="en"><script>/* hud-island */</script></html>',
}));
vi.mock("../../shell/messages.html", () => ({
  default: "<script>/* messages */</script>",
}));

const { HUD_EXPANDED_WIDTH, HUD_ISLAND_URL, HudIslandModule, hudIslandInset } =
  await import("../hud-island.js");
const { LanguageModule } = await import("../language.js");
const { EventBus } = await import("../modules.js");
const { stubModule, testHost } = await import("../test-support.js");

afterEach(() => {
  fake.windows.length = 0;
  fake.handlers.clear();
  fake.listeners.clear();
});

describe("HudIslandModule World Radio", () => {
  it("maps World Radio state into HudSnapshot, expands passively on recall, forwards actions, and preserves priority", async () => {
    let radioState: WorldRadioDesktopState = { ...DEFAULT_WORLD_RADIO_STATE };
    const dispatchCommand = vi.fn();
    const bus = new EventBus();
    const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
    let activeCount = 0;
    let needsYouItems: HudNeedsYouItem[] = [];
    let locked = false;

    const pocketHandoff = {
      ...stubModule("PocketHandoff"),
      isScreenLocked: () => locked,
      buildSummary: () => ({
        active_count: activeCount,
        needs_you_count: needsYouItems.length,
        primary_agent_label: "Another Me",
        risk_tier: needsYouItems[0]?.riskTier ?? "none",
      }),
      snapshot: () => ({
        locked,
        lockedHandoffActive: false,
        online: true,
        authenticated: true,
        summary: {
          active_count: activeCount,
          needs_you_count: needsYouItems.length,
          primary_agent_label: "Another Me",
          risk_tier: needsYouItems[0]?.riskTier ?? "none",
        },
        needsYouItems,
        dropTargets: [
          { roomId: "room-am", label: "Another Me", isDefault: true },
        ],
        herdrWorkingCount: 0,
        herdrBlockedCount: 0,
      }),
      ensureDropTargets: vi.fn(async () => [
        { roomId: "room-am", label: "Another Me", isDefault: true },
      ]),
      refreshNow: vi.fn(async () => {}),
      removeDecisionOptimistically: vi.fn(),
    };

    const hud = new HudIslandModule({
      preload: "/preload/hud-island.cjs",
      sessionCookie: vi.fn(async () => "session=hud-cookie"),
      platform: "darwin",
      fetcher: vi.fn(async () => new Response(null, { status: 200 })),
    });
    const worldRadio = {
      ...stubModule("WorldRadio"),
      state: () => radioState,
      dispatchCommand,
    };

    const host = testHost(
      [
        stubModule("Config"),
        language,
        {
          ...stubModule("Status"),
          current: () => ({
            tone: "online",
            label: "Online · Idle",
            running: 0,
          }),
        } as never,
        pocketHandoff,
        worldRadio,
        hud,
      ],
      {
        serverUrl: "http://127.0.0.1:4310",
        tenantId: "tenant-1",
        computerId: "comp-1",
        hudIsland: { enabled: true, anchor: "top-center" },
      },
      bus,
    );
    await host.start();
    const win = fake.windows.at(-1)!;
    win.emit("ready-to-show");

    expect(hud.snapshot().worldRadio).toBeUndefined();

    radioState = {
      ...DEFAULT_WORLD_RADIO_STATE,
      labEnabled: true,
      playing: true,
      stationId: "pt-lisbon",
      stationName: "Antena 3",
      city: "Lisbon",
      countryCode: "PT",
      localTime: "19:05",
      icyTitle: "Fado Electrico",
      weatherLabel: "Breezy 19°C",
    };
    bus.emit("world-radio.state-changed", radioState);
    expect(hud.snapshot().state).toBe("ambient");
    expect(hud.snapshot().worldRadio).toMatchObject({
      enabled: true,
      playing: true,
      city: "Lisbon",
      countryCode: "PT",
      icyTitle: "Fado Electrico",
    });

    win.focus.mockClear();
    radioState = {
      ...radioState,
      breakMode: {
        active: true,
        watchingCount: 1,
        recalled: true,
        recallReason: "PR checks passed",
      },
    };
    bus.emit("world-radio.state-changed", radioState);
    expect(win.focus).not.toHaveBeenCalled();
    expect(win.getBounds().width).toBe(
      HUD_EXPANDED_WIDTH + hudIslandInset("darwin") * 2,
    );

    activeCount = 1;
    bus.emit("pocket-handoff.updated");
    expect(hud.snapshot().state).toBe("live_pulse");

    needsYouItems = [
      {
        decisionId: "dec-1",
        expectedVersion: 1,
        roomId: "room-1",
        roomName: "Code",
        requesterName: "Reviewer",
        kind: "runtime_permission",
        title: "Approve migration",
        riskTier: "medium",
        canInlineApprove: true,
        requiresSecondStepConfirm: false,
      },
    ];
    bus.emit("pocket-handoff.updated");
    expect(hud.snapshot().state).toBe("needs_you");

    locked = true;
    bus.emit("pocket-handoff.lock-changed", { locked: true });
    expect(hud.snapshot().state).toBe("handoff_ghost");

    const listener = fake.listeners.get(HUD_ISLAND_IPC.worldRadioAction)!;
    listener(
      {
        sender: win.webContents,
        senderFrame: { url: "https://evil.example/" },
      },
      "next",
    );
    listener(
      { sender: win.webContents, senderFrame: { url: HUD_ISLAND_URL } },
      "invalid_action",
    );
    expect(dispatchCommand).not.toHaveBeenCalled();

    listener(
      { sender: win.webContents, senderFrame: { url: HUD_ISLAND_URL } },
      "next",
    );
    listener(
      { sender: win.webContents, senderFrame: { url: HUD_ISLAND_URL } },
      "break_recall",
    );
    expect(dispatchCommand).toHaveBeenNthCalledWith(1, { action: "next" });
    expect(dispatchCommand).toHaveBeenNthCalledWith(2, {
      action: "break_recall",
    });

    await host.stop("quit");
  });
});
