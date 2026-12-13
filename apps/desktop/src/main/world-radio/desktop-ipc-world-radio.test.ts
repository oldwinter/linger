import { afterEach, describe, expect, it, vi } from "vitest";

import { IPC } from "../../shared/api.js";

const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
);
const focusAppMock = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({
  app: { focus: focusAppMock },
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: unknown, ...args: unknown[]) => unknown,
    ) => ipcHandlers.set(channel, handler),
    removeHandler: (channel: string) => ipcHandlers.delete(channel),
  },
  nativeTheme: { themeSource: "system", shouldUseDarkColors: false },
}));

const { DesktopIpcModule } = await import("../desktop-ipc.js");
const { LanguageModule } = await import("../language.js");
const { EventBus } = await import("../modules.js");
const { stubModule, testHost } = await import("../test-support.js");

const RADIO_SERVER = "http://localhost:3000";

afterEach(() => {
  ipcHandlers.clear();
});

describe("DesktopIpcModule World Radio", () => {
  it("enforces origin checks, validates payloads, and forwards bridge and events", async () => {
    const sendToRenderer = vi.fn();
    const mainFrame = { origin: RADIO_SERVER };
    const mainWebContents = {
      id: 1,
      mainFrame,
      getURL: () => `${RADIO_SERVER}/t/default/radio`,
      isDestroyed: () => false,
      send: sendToRenderer,
    };
    const worldRadio = {
      ...stubModule("WorldRadio"),
      getBridge: vi.fn(() => ({
        baseUrl: "http://127.0.0.1:41234",
        token: "tok-1",
        airGapped: false,
      })),
      syncState: vi.fn(),
      notifyBreakRecall: vi.fn(),
    };
    const bus = new EventBus();
    const host = testHost(
      [
        stubModule("Config"),
        new LanguageModule({ systemLanguages: () => ["en-US"] }),
        stubModule("Enrollment"),
        stubModule("PowerGuard"),
        stubModule("ComputerDaemon"),
        stubModule("Diagnostics"),
        stubModule("WorkspaceGrants"),
        stubModule("Updater"),
        {
          ...stubModule("WindowManager"),
          webContents: () => mainWebContents,
          show: vi.fn(),
        } as never,
        worldRadio,
        new DesktopIpcModule({ defaultDisplayName: "Studio Mac" }),
      ],
      { serverUrl: RADIO_SERVER },
      bus,
    );
    await host.start();

    const invoke = (channel: string, origin: string, ...args: unknown[]) => {
      const handler = ipcHandlers.get(channel);
      if (!handler) throw new Error(`Missing handler for ${channel}`);
      return handler(
        {
          sender: mainWebContents,
          senderFrame: origin === RADIO_SERVER ? mainFrame : { origin },
        },
        ...args,
      );
    };
    const evilOrigin = "https://evil.example.com";

    expect(() => invoke(IPC.worldRadioGetBridge, evilOrigin)).toThrow(
      "Not allowed",
    );
    expect(() =>
      invoke(IPC.worldRadioSyncState, evilOrigin, { labEnabled: true }),
    ).toThrow("Not allowed");
    expect(() =>
      invoke(IPC.worldRadioNotifyRecall, evilOrigin, {
        title: "Ready",
        body: "Done",
        reason: "agent_completed",
      }),
    ).toThrow("Not allowed");

    expect(() =>
      invoke(IPC.worldRadioSyncState, RADIO_SERVER, { labEnabled: "yes" }),
    ).toThrow();
    expect(() =>
      invoke(IPC.worldRadioNotifyRecall, RADIO_SERVER, {
        title: "Ready",
        body: "Done",
        reason: "unknown_reason",
      }),
    ).toThrow();

    expect(invoke(IPC.worldRadioGetBridge, RADIO_SERVER)).toEqual({
      baseUrl: "http://127.0.0.1:41234",
      token: "tok-1",
      airGapped: false,
    });

    invoke(IPC.worldRadioSyncState, RADIO_SERVER, {
      labEnabled: true,
      playing: true,
      buffering: false,
      muted: false,
      sourceMode: "world-radio",
      airGapped: false,
      stationId: "tokyo-jwave",
      stationName: "J-Wave 81.3",
      city: "Tokyo",
      countryCode: "JP",
      localTime: "22:45",
      icyTitle: "Midnight City",
      breakMode: {
        active: true,
        watchingCount: 1,
        recalled: false,
      },
    });
    expect(worldRadio.syncState).toHaveBeenCalledTimes(1);

    invoke(IPC.worldRadioNotifyRecall, RADIO_SERVER, {
      title: "Agent ready",
      body: "PR checks finished",
      reason: "agent_completed",
    });
    expect(worldRadio.notifyBreakRecall).toHaveBeenCalledTimes(1);

    bus.emit("world-radio.command", { action: "toggle" });
    expect(sendToRenderer).toHaveBeenLastCalledWith(
      IPC.worldRadioCommandEvent,
      { action: "toggle" },
    );
    bus.emit("world-radio.power", "suspend");
    expect(sendToRenderer).toHaveBeenLastCalledWith(
      IPC.worldRadioPowerEvent,
      "suspend",
    );

    await host.stop("quit");
  });
});
