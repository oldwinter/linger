import { describe, expect, it, vi } from "vitest";

import { IPC } from "../shared/api.js";

const handlers = vi.hoisted(
  () => new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
);
const focusApp = vi.hoisted(() => vi.fn());
const mockNativeTheme = vi.hoisted(
  (): {
    themeSource: "system" | "light" | "dark";
    shouldUseDarkColors: boolean;
  } => ({
    themeSource: "system",
    shouldUseDarkColors: false,
  }),
);
vi.mock("electron", () => ({
  app: { focus: focusApp },
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: unknown, ...args: unknown[]) => unknown,
    ) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
  nativeTheme: mockNativeTheme,
}));

const { DesktopIpcModule } = await import("./desktop-ipc.js");
const { LanguageModule } = await import("./language.js");
const { EventBus } = await import("./modules.js");
const { stubModule, testHost } = await import("./test-support.js");

const SERVER = "http://localhost:3000";

function makeBaseIpcOptions() {
  return {
    defaultDisplayName: "Desk",
    permissions: {
      permissions: {
        status: () => [],
        prompt: async () => [],
        openSettings: async () => [],
      },
      signingInfo: async () => ({
        mode: "self-signed" as const,
        stableIdentity: true,
        authority: "LingerX",
      }),
      openExternal: async () => {},
      relaunch: () => {},
    },
    driverUpdater: {
      capabilities: () => ({
        platform: "darwin" as const,
        nvidiaApp: "none" as const,
        directInstallSupported: false,
      }),
      openNvidiaApp: async () => ({
        ok: false as const,
        reason: "unsupported" as const,
      }),
      openOfficialDownload: async () => ({
        ok: false as const,
        reason: "unsupported" as const,
      }),
      openGuide: async () => ({
        ok: false as const,
        reason: "unsupported" as const,
      }),
      installState: () => ({ phase: "idle" as const }),
      startInstall: async () => ({
        ok: false as const,
        reason: "unsupported" as const,
      }),
      clearInstallState: () => {},
    },
    herdrCoreBridge: {
      bridge: vi.fn(),
      getConnectionInfo: vi.fn(),
      detect: vi.fn(),
      startServer: vi.fn(),
      openWorktreeInApp: vi.fn(),
    },
    localModelsStorage: {
      openFolder: async () => ({ ok: true as const }),
      revealPath: async () => ({ ok: true as const }),
    },
    artifactFiles: {
      openWithDefaultApp: vi.fn(),
      downloadFile: vi.fn(),
      revealInFolder: vi.fn(),
      dispose: vi.fn(),
    },
    artifactFolders: {
      openFolder: vi.fn(),
      downloadZip: vi.fn(),
      revealZip: vi.fn(),
      dispose: vi.fn(),
    },
    piPrewarmer: {
      ensureWarm: vi.fn(),
      status: vi.fn(),
    } as never,
  };
}

describe("DesktopIpcModule deferred background upgrade", () => {
  it("exposes deferred upgrade state, actions, live pushes, and enforces main-frame origin", async () => {
    const send = vi.fn();
    const mainFrame = { origin: SERVER };
    const webContents = { send, mainFrame };

    // Without the coordinator registered, returns a safe idle snapshot and enforces origin.
    {
      const bus = new EventBus();
      const host = testHost(
        [
          stubModule("Config"),
          new LanguageModule({ systemLanguages: () => ["en-US"] }),
          stubModule("Enrollment"),
          {
            ...stubModule("PowerGuard"),
            alwaysOn: () => false,
            active: () => false,
            setAlwaysOn: vi.fn(),
          } as never,
          {
            ...stubModule("ComputerDaemon"),
            connection: () => "online",
            state: () => "ready",
            running: () => 0,
            modelInvokes: () => 0,
          } as never,
          { ...stubModule("Diagnostics"), save: vi.fn() } as never,
          {
            ...stubModule("WindowManager"),
            webContents: () => webContents,
            show: vi.fn(),
          } as never,
          stubModule("WorkspaceGrants"),
          stubModule("Tray"),
          {
            ...stubModule("Updater"),
            state: () => ({ kind: "idle" as const }),
            downloadProgress: () => undefined,
            install: vi.fn(),
            cancelDownload: vi.fn(),
            openDownloadPage: vi.fn(),
            check: vi.fn(),
            onAutoInstallPreferenceChanged: vi.fn(),
          } as never,
          {
            ...stubModule("LocalServer"),
            ownsWindow: async () => true,
            servesWindow: async () => true,
          } as never,
          new DesktopIpcModule(makeBaseIpcOptions()),
        ],
        { serverUrl: SERVER },
        bus,
      );
      await host.start();
      try {
        const invoke = (channel: string, origin = SERVER) =>
          handlers.get(channel)!({
            sender: webContents,
            senderFrame: origin === SERVER ? mainFrame : { origin },
          });
        expect(await invoke(IPC.updateDeferredState)).toEqual({
          phase: "idle",
          mode: "natural_idle",
          activeOperations: 0,
          activeModelInvokes: 0,
          pendingComponents: [],
        });
        expect(() =>
          invoke(IPC.updateDeferredState, "https://evil.example.com"),
        ).toThrow("Not allowed");
        expect(() =>
          invoke(IPC.updateDeferredDrain, "https://evil.example.com"),
        ).toThrow("Not allowed");
        expect(() =>
          invoke(IPC.updateDeferredCancelDrain, "https://evil.example.com"),
        ).toThrow("Not allowed");
        expect(() =>
          invoke(IPC.updateDeferredForceSwitch, "https://evil.example.com"),
        ).toThrow("Not allowed");
      } finally {
        await host.stop("quit");
      }
    }

    // With DeferredBackgroundUpgrade mounted, delegates actions and pushes updates.
    const requestDrainAndSwitch = vi.fn();
    const cancelDrain = vi.fn();
    const forceSwitchNow = vi.fn(async () => {});
    const pendingState = {
      phase: "pending" as const,
      mode: "natural_idle" as const,
      runningVersion: "0.16.19",
      targetVersion: "0.16.20",
      activeOperations: 2,
      activeModelInvokes: 1,
      pendingComponents: ["backend", "daemon"] as const,
    };
    const bus = new EventBus();
    const host = testHost(
      [
        stubModule("Config"),
        new LanguageModule({ systemLanguages: () => ["en-US"] }),
        stubModule("Enrollment"),
        {
          ...stubModule("PowerGuard"),
          alwaysOn: () => false,
          active: () => false,
          setAlwaysOn: vi.fn(),
        } as never,
        {
          ...stubModule("ComputerDaemon"),
          connection: () => "online",
          state: () => "ready",
          running: () => 2,
          modelInvokes: () => 1,
          getLastAttachTelemetry: () => ({
            attached: true,
            detachedDaemonsKept: 1,
            keptActiveOperations: 2,
            pendingBinaryRotation: true,
          }),
        } as never,
        { ...stubModule("Diagnostics"), save: vi.fn() } as never,
        {
          ...stubModule("WindowManager"),
          webContents: () => webContents,
          show: vi.fn(),
        } as never,
        stubModule("WorkspaceGrants"),
        stubModule("Tray"),
        {
          ...stubModule("Updater"),
          state: () => ({ kind: "idle" as const }),
          downloadProgress: () => undefined,
          install: vi.fn(),
          cancelDownload: vi.fn(),
          openDownloadPage: vi.fn(),
          check: vi.fn(),
          onAutoInstallPreferenceChanged: vi.fn(),
        } as never,
        {
          ...stubModule("LocalServer"),
          ownsWindow: async () => true,
          servesWindow: async () => true,
        } as never,
        {
          ...stubModule("DeferredBackgroundUpgrade"),
          state: () => pendingState,
          requestDrainAndSwitch,
          cancelDrain,
          forceSwitchNow,
        } as never,
        new DesktopIpcModule(makeBaseIpcOptions()),
      ],
      { serverUrl: SERVER },
      bus,
    );
    await host.start();
    try {
      const call = (channel: string) =>
        handlers.get(channel)!({ sender: webContents, senderFrame: mainFrame });
      expect(await call(IPC.updateDeferredState)).toEqual(pendingState);
      await call(IPC.updateDeferredDrain);
      expect(requestDrainAndSwitch).toHaveBeenCalledOnce();
      await call(IPC.updateDeferredCancelDrain);
      expect(cancelDrain).toHaveBeenCalledOnce();
      await call(IPC.updateDeferredForceSwitch);
      expect(forceSwitchNow).toHaveBeenCalledOnce();

      bus.emit("deferred-upgrade.changed");
      expect(send).toHaveBeenLastCalledWith(
        IPC.updateDeferredStateEvent,
        pendingState,
      );
    } finally {
      await host.stop("quit");
    }
  });
});
