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
  it("forwards valid interface mode reports to the tray, consumes pending preferred mode reliably, rejects invalid inputs and foreign origins, and resets on stop", async () => {
    const setInterfaceMode = vi.fn();
    let pendingMode: "simple" | "expert" | null = "simple";
    const peekPendingPreferredInterfaceMode = vi.fn(() => pendingMode);
    const ackPendingPreferredInterfaceMode = vi.fn(
      (mode: "simple" | "expert") => {
        if (pendingMode === mode) pendingMode = null;
      },
    );
    const consumePendingPreferredInterfaceMode = vi.fn(() => {
      const value = pendingMode;
      pendingMode = null;
      return value;
    });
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
          peekPendingPreferredInterfaceMode,
          ackPendingPreferredInterfaceMode,
          consumePendingPreferredInterfaceMode,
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

    const peek = (origin: string) =>
      handlers.get(IPC.interfaceModePeekPending)!({
        sender: webContents,
        senderFrame: origin === SERVER ? mainFrame : { origin },
      });
    const ack = (origin: string, mode: unknown) =>
      handlers.get(IPC.interfaceModeAckPending)!(
        {
          sender: webContents,
          senderFrame: origin === SERVER ? mainFrame : { origin },
        },
        mode,
      );
    // Peek is non-destructive; mismatched ack does not clear; matching ack clears.
    expect(peek(SERVER)).toBe("simple");
    expect(peek(SERVER)).toBe("simple");
    ack(SERVER, "expert");
    expect(peek(SERVER)).toBe("simple");
    ack(SERVER, "simple");
    expect(peek(SERVER)).toBeNull();
    expect(() => peek("https://evil.example.com")).toThrow("Not allowed");
    expect(() => ack("https://evil.example.com", "simple")).toThrow(
      "Not allowed",
    );
    expect(() => ack(SERVER, "invalid")).toThrow();

    // Legacy consumePending still works for backward compatibility.
    pendingMode = "expert";
    const consume = (origin: string) =>
      handlers.get(IPC.interfaceModeConsumePending)!({
        sender: webContents,
        senderFrame: origin === SERVER ? mainFrame : { origin },
      });
    expect(consume(SERVER)).toBe("expert");
    expect(consume(SERVER)).toBeNull();
    expect(() => consume("https://evil.example.com")).toThrow("Not allowed");

    setInterfaceMode.mockClear();
    await host.stop("quit");
    expect(setInterfaceMode).toHaveBeenCalledWith(null);
  });
});
