import { describe, expect, it, vi } from "vitest";

import { IPC } from "../shared/api.js";

const handlers = vi.hoisted(
  () => new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
);

vi.mock("electron", () => ({
  app: { focus: vi.fn() },
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: unknown, ...args: unknown[]) => unknown,
    ) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
  nativeTheme: {
    themeSource: "system",
    shouldUseDarkColors: false,
  },
}));

const { DesktopIpcModule } = await import("./desktop-ipc.js");
const { LanguageModule } = await import("./language.js");
const { EventBus } = await import("./modules.js");
const { stubModule, testHost } = await import("./test-support.js");

const SERVER = "http://localhost:3000";

describe("DesktopIpcModule interface mode", () => {
  it("forwards valid interface mode reports to the tray, rejects invalid inputs and foreign origins, and resets on stop", async () => {
    const setInterfaceMode = vi.fn();
    const mainFrame = { origin: SERVER };
    const webContents = { send: vi.fn(), mainFrame };
    const host = testHost(
      [
        stubModule("Config"),
        new LanguageModule({ systemLanguages: () => ["en-US"] }),
        stubModule("Enrollment"),
        {
          ...stubModule("PowerGuard"),
          alwaysOn: () => false,
          active: () => false,
        } as never,
        {
          ...stubModule("ComputerDaemon"),
          connection: () => "online",
          state: () => "ready",
          running: () => 0,
        } as never,
        stubModule("Diagnostics"),
        {
          ...stubModule("WindowManager"),
          webContents: () => webContents,
          show: vi.fn(),
        } as never,
        stubModule("WorkspaceGrants"),
        stubModule("Tray"),
        {
          ...stubModule("Updater"),
          state: () => ({ kind: "idle" }),
        } as never,
        stubModule("LocalServer"),
        new DesktopIpcModule({
          defaultDisplayName: "Desk",
          tray: {
            setUnreadCount: vi.fn(),
            setInterfaceMode,
          },
        }),
      ],
      { serverUrl: SERVER },
      new EventBus(),
    );

    await host.start();
    const invoke = (origin: string, ...args: unknown[]) =>
      handlers.get(IPC.interfaceModeReport)!(
        {
          sender: webContents,
          senderFrame: origin === SERVER ? mainFrame : { origin },
        },
        ...args,
      );

    invoke(SERVER, "simple");
    expect(setInterfaceMode).toHaveBeenLastCalledWith("simple");

    invoke(SERVER, "expert");
    expect(setInterfaceMode).toHaveBeenLastCalledWith("expert");

    invoke(SERVER, null);
    expect(setInterfaceMode).toHaveBeenLastCalledWith(null);

    expect(() => invoke(SERVER, "pro")).toThrow();
    expect(() => invoke("https://evil.example.com", "simple")).toThrow(
      "Not allowed",
    );

    setInterfaceMode.mockClear();
    await host.stop("quit");
    expect(setInterfaceMode).toHaveBeenCalledWith(null);
  });
});
