import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  IPC,
  type DesktopChangelogFeed,
  type DesktopSettings,
} from "../shared/api.js";
import { GATEWAY_MODE_IPC } from "../shared/gateway-mode-api.js";
import { BundleStoreModule } from "./bundle-store.js";
import {
  BundleUpdaterModule,
  type BundleUpdaterState,
} from "./bundle-updater.js";
import type { ChangelogReader } from "./changelog.js";
import { ConfigStore, type DesktopConfig } from "./config.js";
import type { ReleaseOrchestratorModule } from "./release-orchestrator.js";
import type { SetupTelemetryHost } from "./setup-telemetry.js";
import { compareVersions, type AppManifestV3 } from "./update-manifest.js";
import { handleCompatibleManifestShellState } from "./update-state.js";
import { UpdaterModule, type UpdateState } from "./updater.js";
import { DESKTOP_ABOUT_EXTERNAL_URLS } from "./upstream-attribution.js";
import { WINDOWS_APPLY_RESULT_FILE } from "./windows-apply-recovery.js";

const handlers = vi.hoisted(
  () => new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
);
const focusApp = vi.hoisted(() => vi.fn());
const mockClipboardWriteText = vi.hoisted(() =>
  vi.fn<(text: string) => Promise<void>>(async () => {}),
);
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
  clipboard: { writeText: mockClipboardWriteText },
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
const { EventBus, ModuleHost } = await import("./modules.js");
const { buildTestZip, stubModule, testHost } =
  await import("./test-support.js");

const SERVER = "http://localhost:3000";
const PASSWORD = "a-private-password";

type OrchestratorState = ReturnType<ReleaseOrchestratorModule["state"]>;

const fixture = async (
  localServer: {
    ownsWindow?: () => Promise<boolean>;
    servesWindow?: () => Promise<boolean>;
    signInWithAccount?: () => Promise<void>;
    syncAccountEmail?: () => Promise<void>;
    syncAccountPassword?: (password: string) => Promise<void>;
  } = {},
  options: {
    config?: Partial<DesktopConfig>;
    withV2Updaters?: boolean;
    badge?: { setBadgeCount: (count: number) => boolean };
    tray?: { setUnreadCount: (count: number) => void };
    changelog?: ChangelogReader;
    setupTelemetry?: SetupTelemetryHost;
    shellVersion?: string;
    systemLanguages?: () => readonly string[];
    isLocalMode?: () => Promise<boolean> | boolean;
    bundleCurrentVersion?: string;
    mobileCompanion?: {
      state: () => unknown;
      runCommand: (command: unknown) => Promise<unknown>;
      show: () => void;
    };
    tailscaleMesh?: {
      state: () => unknown;
      runCommand: (command: unknown) => Promise<unknown>;
    };
    globalShortcut?: {
      state: () => unknown;
      update: (patch: unknown) => unknown;
    };
    aboutHost?: {
      userDataDir: string;
      logsDir: string;
      updatesDir: string;
      localHomeDir?: () => string | undefined;
      isPackaged?: boolean;
      revealPath?: (targetPath: string) => Promise<void>;
      openExternal?: (url: string) => Promise<void>;
      restartApp?: () => Promise<void>;
    };
    withIMessage?: boolean;
  } = {},
) => {
  const withIMessage = options.withIMessage ?? false;
  const permissionCalls: string[] = [];
  const permissions = {
    permissions: {
      status: vi.fn(() => [
        {
          id: "screen_recording" as const,
          state: "granted" as const,
          relaunch_required: false,
        },
        {
          id: "accessibility" as const,
          state: "denied" as const,
          relaunch_required: false,
        },
        {
          id: "microphone" as const,
          state: "not_determined" as const,
          relaunch_required: false,
        },
      ]),
      prompt: vi.fn(async (id: string) => {
        permissionCalls.push(`prompt:${id}`);
        return [];
      }),
      openSettings: vi.fn(async (id: string) => {
        permissionCalls.push(`open_settings:${id}`);
        return [];
      }),
    },
    signingInfo: vi.fn(async () => ({
      mode: "self-signed" as const,
      stableIdentity: true,
      authority: "LingerX Self-Signed",
    })),
    openExternal: vi.fn(async (url: string) => {
      permissionCalls.push(`external:${url}`);
    }),
    relaunch: vi.fn(() => {
      permissionCalls.push("relaunch");
    }),
  };
  const local = {
    ...stubModule("LocalServer"),
    ownsWindow: vi.fn(localServer.ownsWindow ?? (async () => true)),
    servesWindow: vi.fn(localServer.servesWindow ?? (async () => true)),
    signInWithAccount: vi.fn(localServer.signInWithAccount ?? (async () => {})),
    syncAccountEmail: vi.fn(localServer.syncAccountEmail ?? (async () => {})),
    syncAccountPassword: vi.fn(
      localServer.syncAccountPassword ?? (async () => {}),
    ),
  };
  let updateState: UpdateState = { kind: "idle" };
  let shellProgress:
    | { version: string; bytesDownloaded: number; bytesTotal: number }
    | undefined;
  const updater = {
    ...stubModule("Updater"),
    state: () => updateState,
    downloadProgress: () => shellProgress,
    install: vi.fn(async () => {}),
    cancelDownload: vi.fn(async () => {}),
    openDownloadPage: vi.fn(async () => {}),
    check: vi.fn(async () => {}),
    rollbackToPreviousVersion: vi.fn(async () => ({
      ok: true as const,
      fromVersion: "0.4.0",
      toVersion: "0.3.9",
      scope: "web" as const,
    })),
    onAutoInstallPreferenceChanged: vi.fn(),
    onUpdatePreferencesChanged: vi.fn(),
  };
  let bundleState: BundleUpdaterState = { kind: "idle" };
  let bundleLastCheckSucceeded = false;
  let bundleManagesUpdates = false;
  const bundleUpdater = {
    ...stubModule("BundleUpdater"),
    state: () => bundleState,
    lastCheckSucceeded: () => bundleLastCheckSucceeded,
    shouldManageUpdates: vi.fn<() => Promise<boolean> | boolean>(
      () => bundleManagesUpdates,
    ),
    check: vi.fn(async () => {}),
    onPreferencesChanged: vi.fn(),
  };
  const bundleStore = {
    ...stubModule("BundleStore"),
    readCurrent: vi.fn(async () =>
      options.bundleCurrentVersion
        ? {
            schema: 1 as const,
            appVersion: options.bundleCurrentVersion,
            releaseFile: `releases/${options.bundleCurrentVersion}/release.json`,
            committedAt: "2026-12-25T00:00:00Z",
          }
        : undefined,
    ),
  };
  let orchestratorState: OrchestratorState = { kind: "idle" };
  let completedUpdate:
    | { readonly version: string; readonly fromVersion?: string }
    | undefined;
  const orchestrator = {
    ...stubModule("ReleaseOrchestrator"),
    state: () => orchestratorState,
    applyStaged: vi.fn(async () => {}),
    rollbackNotice: () => undefined,
    dismissRollbackNotice: vi.fn(),
    onAutoInstallPreferenceChanged: vi.fn(),
    resetPendingUpdates: vi.fn(),
    completedUpdate: () => completedUpdate,
    dismissCompletedUpdate: vi.fn((version?: string) => {
      if (!completedUpdate) return;
      if (version && completedUpdate.version !== version) return;
      completedUpdate = undefined;
    }),
    waitForStaging: vi.fn(async () => {}),
    waitForPureLocalmodelsApply: vi.fn(async () => {}),
  };
  const diagnostics = {
    ...stubModule("Diagnostics"),
    save: vi.fn(async () => "/Users/me/Downloads/linger-diagnostics.zip"),
  };
  let alwaysOn = false;
  const power = {
    ...stubModule("PowerGuard"),
    closedLid: undefined as DesktopSettings["closedLid"],
    alwaysOn: () => alwaysOn,
    active: () => alwaysOn,
    setAlwaysOn: vi.fn((on: boolean) => {
      alwaysOn = on;
      bus.emit("power.changed");
    }),
  };
  const daemon = {
    ...stubModule("ComputerDaemon"),
    connection: () => "online",
    state: () => "ready",
    running: () => 0,
    getLastAttachTelemetry: () => ({
      attached: true,
      detachedDaemonsKept: 1,
      keptActiveOperations: 2,
      pendingBinaryRotation: false,
      recordedAt: "2026-12-09T01:00:00Z",
    }),
  };
  const driverUpdater = {
    capabilities: vi.fn(() => ({
      platform: "win32" as const,
      nvidiaApp: "nvidia_app" as const,
      directInstallSupported: false,
    })),
    openNvidiaApp: vi.fn(async () => ({ ok: true as const })),
    openOfficialDownload: vi.fn(async () => ({ ok: true as const })),
    openGuide: vi.fn(async () => ({ ok: true as const })),
    installState: vi.fn(() => ({ phase: "idle" as const })),
    startInstall: vi.fn(async () => ({
      ok: false as const,
      reason: "unsupported" as const,
    })),
    clearInstallState: vi.fn(),
  };
  const localModelsStorage = {
    openFolder: vi.fn(async () => ({ ok: true as const })),
    revealPath: vi.fn(async () => ({ ok: true as const })),
  };
  const herdrCoreBridge = {
    bridge: vi.fn(),
    getConnectionInfo: vi.fn(async () => ({
      running: true,
      baseUrl: "http://127.0.0.1:43210/herdr-core",
      wsBaseUrl: "ws://127.0.0.1:43210/herdr-core",
      token: "bridge-secret-token",
      detection: {
        installed: true,
        running: true,
        binaryPath: "/usr/local/bin/hc",
        socketPath: "/tmp/hc.sock",
        session: "default",
        platform: "darwin",
        sharedCore: true,
        version: "0.1.21",
        installHint: "",
      },
    })),
    detect: vi.fn(async () => ({
      installed: true,
      running: true,
      binaryPath: "/usr/local/bin/hc",
      socketPath: "/tmp/hc.sock",
      session: "default",
      platform: "darwin",
      sharedCore: true,
      version: "0.1.21",
      installHint: "",
    })),
    startServer: vi.fn(async () => ({
      ok: true,
      detection: {
        installed: true,
        running: true,
        binaryPath: "/usr/local/bin/hc",
        socketPath: "/tmp/hc.sock",
        session: "default",
        platform: "darwin",
        sharedCore: true,
        version: "0.1.21",
        installHint: "",
      },
    })),
    openWorktreeInApp: vi.fn(async () => ({ ok: true as const })),
  };
  const artifactFiles = {
    openWithDefaultApp: vi.fn(async () => ({
      ok: true as const,
      path: "/tmp/artifact-files/v-1/report.xlsx",
      cached: false,
    })),
    downloadFile: vi.fn(async () => ({
      ok: true as const,
      path: "/tmp/downloads/report.xlsx",
      sizeBytes: 128,
    })),
    revealInFolder: vi.fn(async () => ({
      ok: true as const,
      path: "/tmp/downloads/report.xlsx",
      redownloaded: false,
    })),
    saveExportedFile: vi.fn(async () => ({
      ok: true as const,
      path: "/tmp/downloads/report.docx",
      sizeBytes: 64,
    })),
    exportHtmlToPdf: vi.fn(async () => ({
      ok: true as const,
      path: "/tmp/downloads/report.pdf",
      sizeBytes: 128,
    })),
    revealExportedFile: vi.fn(async () => ({
      ok: true as const,
      path: "/tmp/downloads/report.docx",
      redownloaded: false,
    })),
    dispose: vi.fn(),
  };
  const artifactFolders = {
    openFolder: vi.fn(async () => ({
      ok: true as const,
      path: "/tmp/artifact-folders/group_1/docs",
    })),
    downloadZip: vi.fn(async () => ({
      ok: true as const,
      path: "/tmp/downloads/docs.zip",
    })),
    revealZip: vi.fn(async () => ({
      ok: true as const,
      path: "/tmp/downloads/docs.zip",
      redownloaded: false,
    })),
    dispose: vi.fn(),
  };
  const piPrewarmer = {
    prewarm: vi.fn(),
  };
  const send = vi.fn();
  const mainFrame = { origin: SERVER };
  const webContentsListeners = new Map<
    string,
    Set<(...args: unknown[]) => void>
  >();
  const webContents = {
    send,
    mainFrame,
    on: (event: string, listener: (...args: unknown[]) => void) => {
      let set = webContentsListeners.get(event);
      if (!set) {
        set = new Set();
        webContentsListeners.set(event, set);
      }
      set.add(listener);
    },
  };
  const emitWebContentsEvent = (event: string, ...args: unknown[]) => {
    for (const listener of webContentsListeners.get(event) ?? []) {
      listener(...args);
    }
  };
  const gatewayMainFrame = { origin: "app://shell" };
  const gatewayWebContents = {
    send: vi.fn(),
    mainFrame: gatewayMainFrame,
    getURL: () => "app://shell/gateway.html",
    isDestroyed: () => false,
  };
  const windows = {
    ...stubModule("WindowManager"),
    webContents: () => webContents,
    gatewayWebContents: () => gatewayWebContents,
    show: vi.fn(),
  };
  const imessage = {
    ...stubModule("IMessage"),
    refresh: vi.fn(async () => ({ enabled: false })),
    set: vi.fn(() => ({ ok: true })),
    act: vi.fn(async () => ({ enabled: false })),
  };
  const bus = new EventBus();
  const language = new LanguageModule({
    systemLanguages: options.systemLanguages ?? (() => ["en-US"]),
  });
  const host = testHost(
    [
      stubModule("Config"),
      language,
      stubModule("Enrollment"),
      power,
      daemon,
      diagnostics,
      windows,
      stubModule("WorkspaceGrants"),
      stubModule("Tray"),
      updater,
      ...(options.withV2Updaters || options.bundleCurrentVersion
        ? [bundleStore as never, bundleUpdater as never, orchestrator as never]
        : []),
      ...(options.globalShortcut
        ? [
            {
              ...stubModule("GlobalShortcut"),
              ...options.globalShortcut,
            } as never,
          ]
        : []),
      local,
      ...(withIMessage ? [imessage as never] : []),
      new DesktopIpcModule({
        defaultDisplayName: "Desk",
        ...(options.shellVersion ? { shellVersion: options.shellVersion } : {}),
        ...(options.isLocalMode ? { isLocalMode: options.isLocalMode } : {}),
        permissions,
        driverUpdater,
        herdrCoreBridge: herdrCoreBridge as never,
        localModelsStorage,
        ...(options.badge ? { badge: options.badge } : {}),
        ...(options.tray ? { tray: options.tray } : {}),
        ...(options.mobileCompanion
          ? { mobileCompanion: options.mobileCompanion as never }
          : {}),
        ...(options.tailscaleMesh
          ? { tailscaleMesh: options.tailscaleMesh as never }
          : {}),
        artifactFiles,
        artifactFolders,
        piPrewarmer,
        ...(options.changelog ? { changelog: options.changelog } : {}),
        ...(options.aboutHost ? { aboutHost: options.aboutHost } : {}),
        ...(options.setupTelemetry
          ? { setupTelemetry: options.setupTelemetry }
          : {}),
        imessage: withIMessage,
      }),
    ],
    { serverUrl: SERVER, ...options.config },
    bus,
  );
  await host.start();
  const invoke = (channel: string, origin = SERVER, ...args: unknown[]) =>
    handlers.get(channel)!(
      {
        sender: webContents,
        senderFrame: origin === SERVER ? mainFrame : { origin },
      },
      ...args,
    );
  const invokeSubframe = (
    channel: string,
    origin = SERVER,
    ...args: unknown[]
  ) =>
    handlers.get(channel)!(
      {
        sender: webContents,
        senderFrame: { origin },
      },
      ...args,
    );
  const invokeGateway = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!(
      {
        sender: gatewayWebContents,
        senderFrame: gatewayMainFrame,
      },
      ...args,
    );
  const setUpdate = (state: UpdateState) => {
    updateState = state;
    if (state.kind !== "downloading") shellProgress = undefined;
    bus.emit("update.changed", state.kind);
  };
  const setShellProgress = (progress: {
    version: string;
    bytesDownloaded: number;
    bytesTotal: number;
  }) => {
    shellProgress = progress;
    bus.emit("update.progress");
  };
  const setBundleUpdate = (state: BundleUpdaterState, succeeded?: boolean) => {
    bundleState = state;
    if (succeeded !== undefined) bundleLastCheckSucceeded = succeeded;
    bus.emit("bundle.update_changed", state.kind);
  };
  const setOrchestrator = (state: OrchestratorState) => {
    orchestratorState = state;
    bus.emit("bundle.update_changed", state.kind);
  };
  const setCompletedUpdate = (
    next:
      | { readonly version: string; readonly fromVersion?: string }
      | undefined,
  ) => {
    completedUpdate = next;
  };
  const setBundleManagesUpdates = (managed: boolean) => {
    bundleManagesUpdates = managed;
  };
  return {
    host,
    bus,
    diagnostics,
    driverUpdater,
    herdrCoreBridge,
    localModelsStorage,
    artifactFiles,
    artifactFolders,
    piPrewarmer,
    permissionCalls,
    permissions,
    imessage,
    language,
    local,
    power,
    updater,
    bundleUpdater,
    orchestrator,
    send,
    setUpdate,
    setShellProgress,
    setBundleUpdate,
    setOrchestrator,
    setCompletedUpdate,
    setBundleManagesUpdates,
    invoke,
    invokeSubframe,
    invokeGateway,
    emitWebContentsEvent,
    windows,
  };
};

afterEach(() => {
  handlers.clear();
  mockClipboardWriteText.mockReset();
  mockClipboardWriteText.mockResolvedValue(undefined);
  mockNativeTheme.themeSource = "system";
});

describe("DesktopIpcModule local account", () => {
  it("offers the account only for the installed server", async () => {
    const f = await fixture({ servesWindow: async () => false });
    expect(await f.invoke(IPC.localAccountAvailable)).toBe(false);
    f.local.servesWindow.mockResolvedValue(true);
    expect(await f.invoke(IPC.localAccountAvailable)).toBe(true);
    await f.host.stop("quit");
  });

  it("reports whether the window points at the installed local server", async () => {
    const f = await fixture({ ownsWindow: async () => false });
    expect(await f.invoke(IPC.localServerOwned)).toBe(false);
    f.local.ownsWindow.mockResolvedValue(true);
    expect(await f.invoke(IPC.localServerOwned)).toBe(true);
    expect(() =>
      f.invoke(IPC.localServerOwned, "https://evil.example.com"),
    ).toThrow("Not allowed");
    await f.host.stop("quit");
  });

  it("rejects pages from any other origin", async () => {
    const f = await fixture();
    expect(() =>
      f.invoke(IPC.localAccountSignIn, "https://evil.example.com"),
    ).toThrow("Not allowed");
    expect(() =>
      f.invoke(IPC.localAccountAvailable, "https://evil.example.com"),
    ).toThrow("Not allowed");
    expect(() =>
      f.invoke(IPC.localAccountSyncEmail, "https://evil.example.com"),
    ).toThrow("Not allowed");
    expect(() =>
      f.invoke(
        IPC.localAccountSyncPassword,
        "https://evil.example.com",
        "next-password-123",
      ),
    ).toThrow("Not allowed");
    expect(f.local.signInWithAccount).not.toHaveBeenCalled();
    expect(f.local.syncAccountEmail).not.toHaveBeenCalled();
    expect(f.local.syncAccountPassword).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("syncs local account email without exposing credentials and swallows sync errors", async () => {
    const f = await fixture();
    expect(await f.invoke(IPC.localAccountSyncEmail)).toBeUndefined();
    expect(f.local.syncAccountEmail).toHaveBeenCalledOnce();
    f.local.syncAccountEmail.mockRejectedValueOnce(new Error("offline"));
    expect(await f.invoke(IPC.localAccountSyncEmail)).toBeUndefined();
    await f.host.stop("quit");
  });

  it("syncs local account password for valid strings and swallows sync errors", async () => {
    const f = await fixture();
    expect(
      await f.invoke(
        IPC.localAccountSyncPassword,
        undefined,
        "new-password-123",
      ),
    ).toBeUndefined();
    expect(f.local.syncAccountPassword).toHaveBeenCalledWith(
      "new-password-123",
    );
    expect(
      await f.invoke(IPC.localAccountSyncPassword, undefined, ""),
    ).toBeUndefined();
    expect(f.local.syncAccountPassword).toHaveBeenCalledTimes(1);
    f.local.syncAccountPassword.mockRejectedValueOnce(new Error("rejected"));
    expect(
      await f.invoke(
        IPC.localAccountSyncPassword,
        undefined,
        "another-password-123",
      ),
    ).toBeUndefined();
    await f.host.stop("quit");
  });

  it("signs in and returns no account data to the page", async () => {
    const f = await fixture();
    expect(await f.invoke(IPC.localAccountSignIn)).toEqual({ ok: true });
    expect(f.local.signInWithAccount).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });

  it("returns why signing in failed", async () => {
    const f = await fixture({
      signInWithAccount: async () => {
        throw new Error(
          "The local account file must be private and owned by the current user (chmod 600).",
        );
      },
    });
    const result = await f.invoke(IPC.localAccountSignIn);
    expect(result).toEqual({
      ok: false,
      message:
        "The local account file must be private and owned by the current user (chmod 600).",
    });
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule unread badge", () => {
  it("sets and clears the app badge through the fake app", async () => {
    const app = { setBadgeCount: vi.fn(() => true) };
    const f = await fixture({}, { badge: app });

    await f.invoke(IPC.notificationsBadge, SERVER, 7);
    expect(app.setBadgeCount).toHaveBeenLastCalledWith(7);

    await f.invoke(IPC.notificationsBadge, SERVER, 0);
    expect(app.setBadgeCount).toHaveBeenLastCalledWith(0);
    expect(app.setBadgeCount).toHaveBeenCalledTimes(2);
    await f.host.stop("quit");
  });

  it("names the same count in the app badge and the tray tooltip", async () => {
    const app = { setBadgeCount: vi.fn(() => true) };
    const tray = { setUnreadCount: vi.fn() };
    const f = await fixture({}, { badge: app, tray });

    await f.invoke(IPC.notificationsBadge, SERVER, 5);

    expect(app.setBadgeCount).toHaveBeenLastCalledWith(5);
    expect(tray.setUnreadCount).toHaveBeenLastCalledWith(5);
    await f.host.stop("quit");
  });

  it("names the count in the tray where the platform has no count badge", async () => {
    const tray = { setUnreadCount: vi.fn() };
    const f = await fixture({}, { tray });

    await f.invoke(IPC.notificationsBadge, SERVER, 4);

    expect(tray.setUnreadCount).toHaveBeenLastCalledWith(4);
    await f.host.stop("quit");
  });

  it("rejects another origin and counts that are not badge counts", async () => {
    const app = { setBadgeCount: vi.fn(() => true) };
    const tray = { setUnreadCount: vi.fn() };
    const f = await fixture({}, { badge: app, tray });

    expect(() =>
      f.invoke(IPC.notificationsBadge, "https://evil.example.com", 3),
    ).toThrow("Not allowed");
    for (const count of [-1, 1.5, "3", null]) {
      expect(() => f.invoke(IPC.notificationsBadge, SERVER, count)).toThrow();
    }
    expect(app.setBadgeCount).not.toHaveBeenCalled();
    expect(tray.setUnreadCount).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("does nothing where the platform has no count badge", async () => {
    const f = await fixture();
    expect(await f.invoke(IPC.notificationsBadge, SERVER, 3)).toBeUndefined();
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule diagnostics", () => {
  it("saves through the tray's save and returns no path to the page", async () => {
    const f = await fixture();
    expect(await f.invoke(IPC.diagnosticsSave)).toBeUndefined();
    expect(f.diagnostics.save).toHaveBeenCalledOnce();
    expect(() =>
      f.invoke(IPC.diagnosticsSave, "https://evil.example.com"),
    ).toThrow("Not allowed");
    expect(f.diagnostics.save).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });

  it("rejects when saving fails", async () => {
    const f = await fixture();
    f.diagnostics.save.mockRejectedValueOnce(new Error("disk full"));
    await expect(f.invoke(IPC.diagnosticsSave)).rejects.toThrow("disk full");
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule updates", () => {
  it("gives the page the update state without its release page URL", async () => {
    const f = await fixture();
    expect(await f.invoke(IPC.updateState)).toEqual({ kind: "idle" });
    f.setUpdate({
      kind: "available",
      version: "0.2.0",
      url: "https://github.com/example/linger/releases/tag/v0.2.0",
    });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "available",
      version: "0.2.0",
    });
    expect(f.send).toHaveBeenLastCalledWith(IPC.updateStateEvent, {
      kind: "available",
      version: "0.2.0",
    });
    await f.host.stop("quit");
  });

  it("pushes each change the tray shows", async () => {
    const f = await fixture();
    f.setUpdate({ kind: "downloading", version: "0.2.0" });
    f.setUpdate({ kind: "ready", version: "0.2.0" });
    f.setUpdate({ kind: "failed", error: "Update package does not match" });
    expect(f.send.mock.calls).toEqual([
      [IPC.updateStateEvent, { kind: "downloading", version: "0.2.0" }],
      [IPC.updateStateEvent, { kind: "ready", version: "0.2.0" }],
      [
        IPC.updateStateEvent,
        { kind: "failed", error: "Update package does not match" },
      ],
    ]);
    await f.host.stop("quit");
    f.setUpdate({ kind: "idle" });
    expect(f.send).toHaveBeenCalledTimes(3);
  });

  it("pushes live Shell download byte progress over update.progress", async () => {
    const f = await fixture();
    f.setUpdate({ kind: "downloading", version: "0.2.4-canary.2" });
    f.setShellProgress({
      version: "0.2.4-canary.2",
      bytesDownloaded: 180_000_000,
      bytesTotal: 360_000_000,
    });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "downloading",
      version: "0.2.4-canary.2",
      scope: "shell",
      progress: {
        bytesDownloaded: 180_000_000,
        bytesTotal: 360_000_000,
        changedModules: ["shell"],
      },
    });
    expect(f.send).toHaveBeenLastCalledWith(IPC.updateStateEvent, {
      kind: "downloading",
      version: "0.2.4-canary.2",
      scope: "shell",
      progress: {
        bytesDownloaded: 180_000_000,
        bytesTotal: 360_000_000,
        changedModules: ["shell"],
      },
    });
    await f.host.stop("quit");
  });

  it("installs and checks through the updater the tray uses", async () => {
    const f = await fixture();
    await f.invoke(IPC.updateInstall);
    await f.invoke(IPC.updateCheck);
    expect(f.updater.install).toHaveBeenCalledOnce();
    expect(f.updater.check).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });

  it("rejects update calls from any other origin", async () => {
    const f = await fixture();
    for (const channel of [IPC.updateState, IPC.updateInstall, IPC.updateCheck])
      expect(() => f.invoke(channel, "https://evil.example.com")).toThrow(
        "Not allowed",
      );
    expect(f.updater.install).not.toHaveBeenCalled();
    expect(f.updater.check).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("never lets Shell failed or checking mask active V2 updates and routes install to orchestrator", async () => {
    const f = await fixture({}, { withV2Updaters: true });
    const diff = {
      changedModules: ["web"] as const,
      nodeDepsChanged: false,
      scope: "web" as const,
      action: "reload-page" as const,
      requiresDrain: false,
    };

    f.setUpdate({ kind: "failed", error: "TypeError: fetch failed" });

    // V2 downloading is visible even when Shell updater failed.
    f.setBundleUpdate({
      kind: "downloading",
      version: "0.2.15",
      changedModules: ["web"],
      bytesDownloaded: 500,
      bytesTotal: 1000,
    });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "downloading",
      version: "0.2.15",
      scope: "web",
      progress: {
        bytesDownloaded: 500,
        bytesTotal: 1000,
        changedModules: ["web"],
      },
    });

    // V2 ready wins over Shell failed and updateInstall calls applyStaged().
    f.setBundleUpdate(
      { kind: "staged", version: "0.2.15", changedModules: ["web"] },
      true,
    );
    f.setOrchestrator({ kind: "ready", version: "0.2.15", diff });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "ready",
      version: "0.2.15",
      scope: "web",
      action: "reload-page",
    });
    await f.invoke(IPC.updateInstall);
    expect(f.orchestrator.applyStaged).toHaveBeenCalledTimes(1);
    expect(f.updater.install).not.toHaveBeenCalled();

    // V2 waiting wins over Shell failed and updateInstall still calls applyStaged().
    f.setOrchestrator({ kind: "waiting", version: "0.2.15", diff });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "waiting",
      version: "0.2.15",
      scope: "web",
      action: "reload-page",
    });
    await f.invoke(IPC.updateInstall);
    expect(f.orchestrator.applyStaged).toHaveBeenCalledTimes(2);
    expect(f.updater.install).not.toHaveBeenCalled();

    // V2 applying maps to installing even while Shell failed.
    f.setOrchestrator({ kind: "applying", version: "0.2.15", diff });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "installing",
      version: "0.2.15",
      scope: "web",
      action: "reload-page",
    });

    // Shell checking also never masks V2 ready and routes install to orchestrator.
    f.setUpdate({ kind: "checking" });
    f.setOrchestrator({ kind: "ready", version: "0.2.15", diff });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "ready",
      version: "0.2.15",
      scope: "web",
      action: "reload-page",
    });
    await f.invoke(IPC.updateInstall);
    expect(f.orchestrator.applyStaged).toHaveBeenCalledTimes(3);
    expect(f.updater.install).not.toHaveBeenCalled();

    await f.host.stop("quit");
  });

  it("keeps actionable Shell updates prioritized over V2 updates", async () => {
    const f = await fixture({}, { withV2Updaters: true });
    const diff = {
      changedModules: ["web"] as const,
      nodeDepsChanged: false,
      scope: "web" as const,
      action: "reload-page" as const,
      requiresDrain: false,
    };
    f.setOrchestrator({ kind: "ready", version: "0.2.15", diff });

    f.setUpdate({ kind: "downloading", version: "0.3.0" });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "downloading",
      version: "0.3.0",
    });

    f.setUpdate({
      kind: "available",
      version: "0.3.0",
      url: "https://github.com/example/linger/releases/tag/v0.3.0",
    });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "available",
      version: "0.3.0",
    });
    await f.invoke(IPC.updateInstall);
    expect(f.updater.install).toHaveBeenCalledTimes(1);
    expect(f.orchestrator.applyStaged).not.toHaveBeenCalled();

    f.setUpdate({ kind: "ready", version: "0.3.0" });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "ready",
      version: "0.3.0",
    });
    await f.invoke(IPC.updateInstall);
    expect(f.updater.install).toHaveBeenCalledTimes(2);
    expect(f.orchestrator.applyStaged).not.toHaveBeenCalled();

    await f.host.stop("quit");
  });

  it("suppresses unrelated Shell failed only when custom V2 feed checked cleanly, while preserving production Shell failures", async () => {
    const prevFeed = process.env.LINGER_UPDATE_FEED_URL;
    delete process.env.LINGER_UPDATE_FEED_URL;
    try {
      // Production (no custom V2 feed): Shell failure stays visible when V2 is idle.
      const prod = await fixture({}, { withV2Updaters: true });
      prod.setBundleUpdate({ kind: "idle" }, true);
      prod.setUpdate({ kind: "failed", error: "GitHub unreachable" });
      expect(await prod.invoke(IPC.updateState)).toEqual({
        kind: "failed",
        error: "GitHub unreachable",
      });
      await prod.host.stop("quit");

      // Custom V2 feed: clean V2 check hides unrelated GitHub Shell failure.
      const custom = await fixture(
        {},
        {
          withV2Updaters: true,
          config: { updateFeedUrl: "http://127.0.0.1:18787" },
        },
      );
      custom.setUpdate({ kind: "failed", error: "TypeError: fetch failed" });
      custom.setBundleUpdate({ kind: "idle" }, true);
      expect(await custom.invoke(IPC.updateState)).toEqual({ kind: "idle" });

      // Custom V2 feed failure still surfaces the V2 error.
      custom.setBundleUpdate(
        { kind: "failed", error: "Local feed down" },
        false,
      );
      expect(await custom.invoke(IPC.updateState)).toEqual({
        kind: "failed",
        error: "Local feed down",
      });
      await custom.host.stop("quit");
    } finally {
      if (prevFeed === undefined) delete process.env.LINGER_UPDATE_FEED_URL;
      else process.env.LINGER_UPDATE_FEED_URL = prevFeed;
    }
  });
});

describe("DesktopIpcModule language", () => {
  it("keeps the page's choice and tells the shell once it changes", async () => {
    const f = await fixture();
    const changed = vi.fn();
    f.bus.on("language.changed", changed);
    expect(f.language.current()).toBe("en");
    await f.invoke(IPC.languageSet, SERVER, "zh-CN");
    expect(f.language.current()).toBe("zh-CN");
    expect(changed).toHaveBeenCalledExactlyOnceWith("zh-CN");
    // The page reports its language on every load; the same one is no news.
    await f.invoke(IPC.languageSet, SERVER, "zh-CN");
    expect(changed).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });

  it("accepts only the languages the shell speaks, from the server's page", async () => {
    const f = await fixture();
    expect(() => f.invoke(IPC.languageSet, SERVER, "fr")).toThrow();
    expect(() =>
      f.invoke(IPC.languageSet, "https://evil.example.com", "zh-CN"),
    ).toThrow("Not allowed");
    expect(f.language.current()).toBe("en");
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule settings", () => {
  it("publishes the native lid result without accepting it as a preference", async () => {
    const f = await fixture();
    f.power.closedLid = "starting";
    expect(
      await f.invoke(IPC.settingsSet, SERVER, { preventSleep: true }),
    ).toMatchObject({
      preventSleep: true,
      closedLid: "starting",
    });
    f.power.closedLid = "failed";
    f.bus.emit("power.changed");
    const state = await f.invoke(IPC.settingsGet);
    expect(state).toMatchObject({ preventSleep: true, closedLid: "failed" });
    expect(f.send).toHaveBeenCalledWith(IPC.settingsEvent, state);
    expect(() =>
      f.invoke(IPC.settingsSet, SERVER, { closedLid: "active" }),
    ).toThrow();
    await f.host.stop("quit");
  });

  it("reads, updates, and pushes preventSleep in sync with PowerGuard", async () => {
    const f = await fixture();
    expect(await f.invoke(IPC.settingsGet)).toEqual({
      serverUrl: SERVER,
      displayName: "Desk",
      preventSleep: false,
      autoInstallUpdatesWhenIdle: true,
    });

    expect(
      await f.invoke(IPC.settingsSet, SERVER, { preventSleep: true }),
    ).toEqual({
      serverUrl: SERVER,
      displayName: "Desk",
      preventSleep: true,
      autoInstallUpdatesWhenIdle: true,
    });
    expect(f.power.setAlwaysOn).toHaveBeenCalledWith(true);
    expect(f.send).toHaveBeenCalledWith(IPC.settingsEvent, {
      serverUrl: SERVER,
      displayName: "Desk",
      preventSleep: true,
      autoInstallUpdatesWhenIdle: true,
    });

    // Changes triggered from the tray push updated settings back to the page.
    f.power.setAlwaysOn(false);
    expect(f.send).toHaveBeenLastCalledWith(IPC.settingsEvent, {
      serverUrl: SERVER,
      displayName: "Desk",
      preventSleep: false,
      autoInstallUpdatesWhenIdle: true,
    });
    await f.host.stop("quit");
  });

  it("persists autoInstallUpdatesWhenIdle and notifies updater and orchestrator", async () => {
    const f = await fixture({}, { withV2Updaters: true });
    expect(
      await f.invoke(IPC.settingsSet, SERVER, {
        autoInstallUpdatesWhenIdle: false,
      }),
    ).toEqual({
      serverUrl: SERVER,
      displayName: "Desk",
      preventSleep: false,
      autoInstallUpdatesWhenIdle: false,
    });
    expect(f.host.ctx.config.get().autoInstallUpdatesWhenIdle).toBe(false);
    expect(f.updater.onAutoInstallPreferenceChanged).toHaveBeenCalledWith(
      false,
    );
    expect(f.orchestrator.onAutoInstallPreferenceChanged).toHaveBeenCalledWith(
      false,
    );
    expect(f.send).toHaveBeenLastCalledWith(IPC.settingsEvent, {
      serverUrl: SERVER,
      displayName: "Desk",
      preventSleep: false,
      autoInstallUpdatesWhenIdle: false,
    });

    expect(() =>
      f.invoke(IPC.settingsSet, SERVER, {
        autoInstallUpdatesWhenIdle: "yes",
      }),
    ).toThrow();
    await f.host.stop("quit");
  });

  it("rejects cross-origin or invalid settings updates", async () => {
    const f = await fixture();
    expect(() =>
      f.invoke(IPC.settingsSet, "https://evil.example.com", {
        preventSleep: true,
      }),
    ).toThrow("Not allowed");
    expect(() =>
      f.invoke(IPC.settingsSet, SERVER, { serverUrl: "https://evil.example" }),
    ).toThrow();
    expect(f.power.setAlwaysOn).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule driverUpdate", () => {
  it("forwards driver update queries and actions from the server origin", async () => {
    const f = await fixture();
    expect(await f.invoke(IPC.driverUpdateCapabilities)).toEqual({
      platform: "win32",
      nvidiaApp: "nvidia_app",
      directInstallSupported: false,
    });
    expect(await f.invoke(IPC.driverUpdateOpenNvidiaApp)).toEqual({ ok: true });
    expect(await f.invoke(IPC.driverUpdateOpenDownload)).toEqual({ ok: true });
    expect(await f.invoke(IPC.driverUpdateOpenGuide)).toEqual({ ok: true });
    expect(await f.invoke(IPC.driverUpdateInstallState)).toEqual({
      phase: "idle",
    });
    expect(
      await f.invoke(IPC.driverUpdateStartInstall, SERVER, {
        gpuName: "NVIDIA GeForce RTX 5060",
        requiredCuda: "13.0",
        resumeModelId: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
      }),
    ).toEqual({ ok: false, reason: "unsupported" });
    expect(f.driverUpdater.openNvidiaApp).toHaveBeenCalledOnce();
    expect(f.driverUpdater.openOfficialDownload).toHaveBeenCalledOnce();
    expect(f.driverUpdater.openGuide).toHaveBeenCalledOnce();
    expect(f.driverUpdater.startInstall).toHaveBeenCalledWith({
      gpuName: "NVIDIA GeForce RTX 5060",
      requiredCuda: "13.0",
      resumeModelId: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
    });

    await f.invoke(IPC.driverUpdateClearState);
    expect(f.driverUpdater.clearInstallState).toHaveBeenCalledOnce();

    f.driverUpdater.installState.mockReturnValue({
      phase: "verifying",
      version: "621.24",
    } as never);
    f.bus.emit("driver-update.changed");
    expect(f.send).toHaveBeenCalledWith(IPC.driverUpdateInstallStateEvent, {
      phase: "verifying",
      version: "621.24",
    });
    await f.host.stop("quit");
  });

  it("rejects untrusted origins and invalid startInstall payloads", async () => {
    const f = await fixture();
    for (const channel of [
      IPC.driverUpdateCapabilities,
      IPC.driverUpdateOpenNvidiaApp,
      IPC.driverUpdateOpenDownload,
      IPC.driverUpdateOpenGuide,
      IPC.driverUpdateInstallState,
      IPC.driverUpdateStartInstall,
      IPC.driverUpdateClearState,
    ]) {
      expect(() => f.invoke(channel, "https://evil.example.com")).toThrow(
        "Not allowed",
      );
    }
    expect(() =>
      f.invoke(IPC.driverUpdateStartInstall, SERVER, {
        requiredCuda: "bad;rm -rf /",
      }),
    ).toThrow();
    expect(f.driverUpdater.startInstall).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule localModelsStorage", () => {
  it("opens and reveals paths only from the trusted main frame", async () => {
    const f = await fixture();
    expect(await f.invoke(IPC.localModelsStorageOpenFolder)).toEqual({
      ok: true,
    });
    expect(
      await f.invoke(
        IPC.localModelsStorageRevealPath,
        SERVER,
        "/Users/alice/.simplexai/runtime/localmodels/models/models/qwen.gguf",
      ),
    ).toEqual({ ok: true });
    expect(f.localModelsStorage.openFolder).toHaveBeenCalledOnce();
    expect(f.localModelsStorage.revealPath).toHaveBeenCalledExactlyOnceWith(
      "/Users/alice/.simplexai/runtime/localmodels/models/models/qwen.gguf",
    );

    expect(
      await f.invoke(IPC.localModelsStorageRevealPath, SERVER, ""),
    ).toEqual({ ok: false, code: "INVALID_PATH" });
    expect(
      await f.invoke(IPC.localModelsStorageRevealPath, SERVER, "/tmp/\0bad"),
    ).toEqual({ ok: false, code: "INVALID_PATH" });
    expect(f.localModelsStorage.revealPath).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });

  it("rejects cross-origin and subframe calls", async () => {
    const f = await fixture();
    for (const channel of [
      IPC.localModelsStorageOpenFolder,
      IPC.localModelsStorageRevealPath,
    ]) {
      expect(() => f.invoke(channel, "https://evil.example.com")).toThrow(
        "Not allowed",
      );
      expect(() => f.invokeSubframe(channel, SERVER)).toThrow("Not allowed");
    }
    expect(f.localModelsStorage.openFolder).not.toHaveBeenCalled();
    expect(f.localModelsStorage.revealPath).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule herdrCore", () => {
  it("exposes bridge info, detection, and server start only to the trusted main frame", async () => {
    const f = await fixture();
    expect(await f.invoke(IPC.herdrCoreGetBridge)).toMatchObject({
      running: true,
      token: "bridge-secret-token",
    });
    expect(await f.invoke(IPC.herdrCoreDetect)).toMatchObject({
      installed: true,
      running: true,
    });
    expect(await f.invoke(IPC.herdrCoreStartServer)).toMatchObject({
      ok: true,
    });
    expect(f.herdrCoreBridge.getConnectionInfo).toHaveBeenCalledOnce();
    expect(f.herdrCoreBridge.detect).toHaveBeenCalledOnce();
    expect(f.herdrCoreBridge.startServer).toHaveBeenCalledOnce();

    for (const channel of [
      IPC.herdrCoreGetBridge,
      IPC.herdrCoreDetect,
      IPC.herdrCoreStartServer,
    ]) {
      expect(() => f.invoke(channel, "https://evil.example.com")).toThrow(
        "Not allowed",
      );
      expect(() => f.invokeSubframe(channel, SERVER)).toThrow("Not allowed");
    }
    expect(f.herdrCoreBridge.getConnectionInfo).toHaveBeenCalledOnce();
    expect(f.herdrCoreBridge.detect).toHaveBeenCalledOnce();
    expect(f.herdrCoreBridge.startServer).toHaveBeenCalledOnce();

    expect(
      await f.invoke(IPC.herdrCoreOpenWorktreeInApp, SERVER, {
        path: "/tmp/wt-1",
        app: "vscode",
      }),
    ).toEqual({ ok: true });
    expect(f.herdrCoreBridge.openWorktreeInApp).toHaveBeenCalledWith({
      path: "/tmp/wt-1",
      app: "vscode",
    });

    expect(
      await f.invoke(IPC.herdrCoreOpenWorktreeInApp, SERVER, {
        path: "/tmp/wt-1",
        app: "bash",
      }),
    ).toMatchObject({ ok: false, code: "INVALID_PATH" });

    expect(() =>
      f.invoke(IPC.herdrCoreOpenWorktreeInApp, "https://evil.example.com", {
        path: "/tmp/wt-1",
        app: "cursor",
      }),
    ).toThrow("Not allowed");
    expect(() =>
      f.invokeSubframe(IPC.herdrCoreOpenWorktreeInApp, SERVER, {
        path: "/tmp/wt-1",
        app: "finder",
      }),
    ).toThrow("Not allowed");
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule artifactFolders", () => {
  it("validates requests, forwards trusted main-frame opens, and disposes on stop", async () => {
    const f = await fixture();
    expect(
      await f.invoke(IPC.artifactFoldersOpen, SERVER, {
        publicationGroupId: "document_publication_group_1",
        roomId: "room_1",
        rootPath: "linger-test-map-v3.8",
      }),
    ).toEqual({ ok: true, path: "/tmp/artifact-folders/group_1/docs" });
    expect(f.artifactFolders.openFolder).toHaveBeenCalledExactlyOnceWith({
      publicationGroupId: "document_publication_group_1",
      roomId: "room_1",
      rootPath: "linger-test-map-v3.8",
    });

    expect(
      await f.invoke(IPC.artifactFoldersOpen, SERVER, {
        publicationGroupId: "../evil",
        rootPath: "docs",
      }),
    ).toEqual({ code: "INVALID_REQUEST", ok: false });
    expect(
      await f.invoke(IPC.artifactFoldersOpen, SERVER, {
        publicationGroupId: "group_1",
        rootPath: "docs",
        extra: true,
      }),
    ).toEqual({ code: "INVALID_REQUEST", ok: false });
    expect(f.artifactFolders.openFolder).toHaveBeenCalledOnce();

    expect(() =>
      f.invoke(IPC.artifactFoldersOpen, "https://evil.example.com", {
        publicationGroupId: "group_1",
        rootPath: "docs",
      }),
    ).toThrow("Not allowed");
    expect(() =>
      f.invokeSubframe(IPC.artifactFoldersOpen, SERVER, {
        publicationGroupId: "group_1",
        rootPath: "docs",
      }),
    ).toThrow("Not allowed");

    await f.host.stop("quit");
    expect(f.artifactFolders.dispose).toHaveBeenCalledOnce();
  });

  it("validates artifactFiles IPC requests, enforces main-frame origin, and disposes on stop", async () => {
    const f = await fixture();
    expect(
      await f.invoke(IPC.artifactFilesOpenDefault, SERVER, {
        documentId: "doc_1",
        versionId: "ver_1",
        filename: "report.xlsx",
      }),
    ).toEqual({
      ok: true,
      path: "/tmp/artifact-files/v-1/report.xlsx",
      cached: false,
    });
    expect(
      await f.invoke(IPC.artifactFilesDownload, SERVER, {
        documentId: "doc_1",
        filename: "report.xlsx",
        saveCopy: true,
      }),
    ).toEqual({
      ok: true,
      path: "/tmp/downloads/report.xlsx",
      sizeBytes: 128,
    });
    expect(
      await f.invoke(IPC.artifactFilesReveal, SERVER, {
        documentId: "doc_1",
        filename: "report.xlsx",
      }),
    ).toEqual({
      ok: true,
      path: "/tmp/downloads/report.xlsx",
      redownloaded: false,
    });
    expect(
      await f.invoke(IPC.artifactFilesSaveExport, SERVER, {
        bytes: new Uint8Array([1, 2, 3]),
        filename: "report.docx",
        format: "docx",
      }),
    ).toEqual({
      ok: true,
      path: "/tmp/downloads/report.docx",
      sizeBytes: 64,
    });
    expect(
      await f.invoke(IPC.artifactFilesExportPdf, SERVER, {
        filename: "report.pdf",
        html: "<h1>Report</h1>",
      }),
    ).toEqual({
      ok: true,
      path: "/tmp/downloads/report.pdf",
      sizeBytes: 128,
    });
    expect(
      await f.invoke(
        IPC.artifactFilesRevealExport,
        SERVER,
        "/tmp/downloads/report.docx",
      ),
    ).toEqual({
      ok: true,
      path: "/tmp/downloads/report.docx",
      redownloaded: false,
    });

    // Reject traversal IDs and unknown properties.
    expect(
      await f.invoke(IPC.artifactFilesOpenDefault, SERVER, {
        documentId: "../evil",
        filename: "report.xlsx",
      }),
    ).toEqual({ code: "INVALID_REQUEST", ok: false });
    expect(
      await f.invoke(IPC.artifactFilesReveal, SERVER, {
        documentId: "doc_1",
        filename: "report.xlsx",
        extra: 1,
      }),
    ).toEqual({ code: "INVALID_REQUEST", ok: false });

    // Reject untrusted origins and subframes on every artifact file channel.
    for (const channel of [
      IPC.artifactFilesOpenDefault,
      IPC.artifactFilesDownload,
      IPC.artifactFilesReveal,
      IPC.artifactFilesSaveExport,
      IPC.artifactFilesExportPdf,
      IPC.artifactFilesRevealExport,
      IPC.artifactFoldersDownloadZip,
      IPC.artifactFoldersRevealZip,
    ]) {
      expect(() => f.invoke(channel, "https://evil.example.com", {})).toThrow(
        "Not allowed",
      );
      expect(() => f.invokeSubframe(channel, SERVER, {})).toThrow(
        "Not allowed",
      );
    }

    await f.host.stop("quit");
    expect(f.artifactFiles.dispose).toHaveBeenCalledOnce();
  });
});

describe("DesktopIpcModule permissions", () => {
  it("accepts microphone permission steps and rejects unknown permissions", async () => {
    const f = await fixture();
    await f.invoke(IPC.permissionAct, SERVER, {
      action: "prompt",
      subject: "linger",
      permission: "microphone",
    });
    await f.invoke(IPC.permissionAct, SERVER, {
      action: "open_settings",
      subject: "linger",
      permission: "microphone",
    });
    expect(f.permissionCalls).toEqual([
      "prompt:microphone",
      "open_settings:microphone",
    ]);
    expect(() =>
      f.invoke(IPC.permissionAct, SERVER, {
        action: "open_settings",
        subject: "linger",
        permission: "camera",
      }),
    ).toThrow();
    await f.host.stop("quit");
  });

  it("returns signing and permission overview and accepts extended open_settings steps", async () => {
    const f = await fixture();
    const overview = await f.invoke(IPC.permissionOverview, SERVER);
    expect(overview).toEqual({
      signing: {
        mode: "self-signed",
        stableIdentity: true,
        authority: "LingerX Self-Signed",
      },
      permissions: [
        {
          id: "screen_recording",
          state: "granted",
          prompt: "available",
          relaunch_required: false,
        },
        {
          id: "accessibility",
          state: "denied",
          prompt: "available",
          relaunch_required: false,
        },
        {
          id: "microphone",
          state: "not_determined",
          prompt: "available",
          relaunch_required: false,
        },
        {
          id: "app_management",
          state: "unknown",
          prompt: "settings_only",
          relaunch_required: false,
        },
      ],
    });
    await f.invoke(IPC.permissionAct, SERVER, {
      action: "open_settings",
      subject: "linger",
      permission: "app_management",
    });
    expect(f.permissionCalls).toEqual([
      "external:x-apple.systempreferences:com.apple.preference.security?Privacy_AppBundles",
    ]);
    expect(() =>
      f.invoke(IPC.permissionAct, SERVER, {
        action: "prompt",
        subject: "linger",
        permission: "app_management",
      }),
    ).toThrow();
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule piRuntime", () => {
  it("accepts byok, local, and pi reasons from the trusted main frame", async () => {
    const f = await fixture();
    expect(
      await f.invoke(IPC.piRuntimePrewarm, SERVER, "byok"),
    ).toBeUndefined();
    expect(
      await f.invoke(IPC.piRuntimePrewarm, SERVER, "local"),
    ).toBeUndefined();
    expect(await f.invoke(IPC.piRuntimePrewarm, SERVER, "pi")).toBeUndefined();
    expect(f.piPrewarmer.prewarm.mock.calls).toEqual([
      ["settings:byok"],
      ["settings:local"],
      ["settings:pi"],
    ]);
    await f.host.stop("quit");
  });

  it("rejects invalid reasons, cross-origin callers, and subframes", async () => {
    const f = await fixture();
    for (const bad of ["codex", "claude", "subscription", "", 123, null]) {
      expect(() => f.invoke(IPC.piRuntimePrewarm, SERVER, bad)).toThrow();
    }
    expect(() =>
      f.invoke(IPC.piRuntimePrewarm, "https://evil.example.com", "byok"),
    ).toThrow("Not allowed");
    expect(() =>
      f.invokeSubframe(IPC.piRuntimePrewarm, SERVER, "byok"),
    ).toThrow("Not allowed");
    expect(f.piPrewarmer.prewarm).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule changelog", () => {
  const sampleFeed: DesktopChangelogFeed = {
    schema: 1,
    generatedAt: "2026-12-02T00:00:00Z",
    releases: [
      {
        version: "0.1.17",
        publishedAt: "2026-12-02",
        zh: {
          headline: "Release 0.1.17",
          highlights: [
            {
              icon: "sparkles",
              title: "Faster reload",
              summary: "Incremental bundle refresh.",
            },
          ],
          fixes: [],
        },
        en: {
          headline: "Release 0.1.17",
          highlights: [
            {
              icon: "sparkles",
              title: "Faster reload",
              summary: "Incremental bundle refresh.",
            },
          ],
          fixes: [],
        },
      },
    ],
  };

  it("fetches channel changelog, persists lastSeenChangelogVersion, and surfaces it on update.info", async () => {
    const getChangelog = vi.fn(async () => sampleFeed);
    const f = await fixture(
      {},
      {
        shellVersion: "0.1.16",
        config: {
          updateFeedUrl: "https://cdn.example.com/linger",
          updateChannel: "beta",
        },
        changelog: { getChangelog },
      },
    );

    expect(await f.invoke(IPC.updateChangelog)).toEqual(sampleFeed);
    expect(getChangelog).toHaveBeenCalledExactlyOnceWith({
      feedUrl: "https://cdn.example.com/linger",
      channel: "beta",
    });

    const before = await f.invoke(IPC.updateInfo);
    expect(before).toEqual({
      shellVersion: "0.1.16",
      appVersion: "0.1.16",
      channel: "beta",
    });

    const marked = await f.invoke(
      IPC.updateMarkChangelogSeen,
      SERVER,
      "0.1.17",
    );
    expect(marked).toEqual({
      shellVersion: "0.1.16",
      appVersion: "0.1.16",
      channel: "beta",
      lastSeenChangelogVersion: "0.1.17",
    });
    expect(await f.invoke(IPC.updateInfo)).toEqual(marked);

    await expect(
      f.invoke(IPC.updateMarkChangelogSeen, SERVER, "not-a-semver"),
    ).rejects.toThrow();
    expect(await f.invoke(IPC.updateInfo)).toEqual(marked);

    await f.host.stop("quit");
  });

  it("rejects cross-origin changelog IPC calls", async () => {
    const getChangelog = vi.fn(async () => sampleFeed);
    const f = await fixture(
      {},
      { shellVersion: "0.1.16", changelog: { getChangelog } },
    );

    for (const channel of [IPC.updateChangelog, IPC.updateMarkChangelogSeen]) {
      expect(() =>
        f.invoke(channel, "https://evil.example.com", "0.1.17"),
      ).toThrow("Not allowed");
    }
    expect(getChangelog).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("serves redacted update:get-guard-report and enforces Lock 1 & Lock 4 boundaries on update:rollback-to-version", async () => {
    const f = await fixture(
      {},
      {
        shellVersion: "0.4.0",
        config: {
          updateChannel: "stable",
          lastSeenChangelogVersion: "0.3.9",
          lastUpdateInstall: {
            version: "0.4.0",
            previousVersion: "0.3.9",
            installedAt: "2026-12-09T00:00:00Z",
            recoveredAt: "2026-12-09T00:00:10Z",
            forced: false,
            interruptedRuns: 1,
            mode: "backend",
          },
        },
      },
    );

    const report = (await f.invoke(IPC.updateGetGuardReport)) as {
      currentVersion: string;
      upgradedFrom?: string;
      daemonTelemetry: {
        attached: boolean;
        keptActiveOperations: number;
        autoResumedTasks: number;
      };
      rollback: { available: boolean; rollbackSafe: boolean };
    };
    expect(report.currentVersion).toBe("0.4.0");
    expect(report.upgradedFrom).toBe("0.3.9");
    expect(report.daemonTelemetry).toMatchObject({
      attached: true,
      keptActiveOperations: 2,
      autoResumedTasks: 1,
    });

    // Lock 1: Rejects any renderer-supplied version or filesystem path argument.
    await expect(
      f.invoke(IPC.updateRollbackToVersion, SERVER, "0.3.8"),
    ).rejects.toThrow("Rollback arguments are not allowed");
    await expect(
      f.invoke(IPC.updateRollbackToVersion, SERVER, {
        version: "0.3.8",
        path: "/tmp/evil",
      }),
    ).rejects.toThrow("Rollback arguments are not allowed");
    expect(f.updater.rollbackToPreviousVersion).not.toHaveBeenCalled();

    // Lock 4: Rejects cross-origin and subframe callers.
    expect(() =>
      f.invoke(IPC.updateGetGuardReport, "https://evil.example.com"),
    ).toThrow("Not allowed");
    expect(() =>
      f.invoke(IPC.updateRollbackToVersion, "https://evil.example.com"),
    ).toThrow("Not allowed");
    expect(() => f.invokeSubframe(IPC.updateRollbackToVersion, SERVER)).toThrow(
      "Not allowed",
    );
    expect(f.updater.rollbackToPreviousVersion).not.toHaveBeenCalled();

    // Zero-arg trusted main-frame invocation succeeds.
    const rollbackRes = await f.invoke(IPC.updateRollbackToVersion);
    expect(rollbackRes).toEqual({
      ok: true,
      fromVersion: "0.4.0",
      toVersion: "0.3.9",
      scope: "web",
    });
    expect(
      f.updater.rollbackToPreviousVersion,
    ).toHaveBeenCalledExactlyOnceWith();

    await f.host.stop("quit");
  });

  it("exposes one-time completedUpdate in updateInfo and clears it via markChangelogSeen", async () => {
    const f = await fixture(
      {},
      { withV2Updaters: true, shellVersion: "0.2.5" },
    );
    f.setCompletedUpdate({ version: "0.2.6", fromVersion: "0.2.5" });
    expect(await f.invoke(IPC.updateInfo)).toMatchObject({
      shellVersion: "0.2.5",
      completedUpdate: { version: "0.2.6", fromVersion: "0.2.5" },
    });

    const afterSeen = await f.invoke(
      IPC.updateMarkChangelogSeen,
      SERVER,
      "0.2.6",
    );
    expect(f.orchestrator.dismissCompletedUpdate).toHaveBeenCalledWith("0.2.6");
    expect(afterSeen).toMatchObject({ lastSeenChangelogVersion: "0.2.6" });
    expect(afterSeen).not.toHaveProperty("completedUpdate");
    await f.host.stop("quit");
  });

  it("ignores stale or remote local bundle current.json in updateInfo and falls back to shellVersion", async () => {
    // 1. Remote server mode: ignore local state/current.json even if newer or older.
    const remoteOlder = await fixture(
      {},
      {
        shellVersion: "0.2.8",
        isLocalMode: () => false,
        bundleCurrentVersion: "0.2.6",
      },
    );
    expect(await remoteOlder.invoke(IPC.updateInfo)).toMatchObject({
      shellVersion: "0.2.8",
      appVersion: "0.2.8",
    });
    await remoteOlder.host.stop("quit");

    const remoteNewer = await fixture(
      {},
      {
        shellVersion: "0.2.8",
        isLocalMode: () => false,
        bundleCurrentVersion: "0.2.9",
      },
    );
    remoteNewer.setCompletedUpdate({ version: "0.2.9", fromVersion: "0.2.8" });
    const remoteInfo = await remoteNewer.invoke(IPC.updateInfo);
    expect(remoteInfo).toMatchObject({
      shellVersion: "0.2.8",
      appVersion: "0.2.8",
    });
    expect(remoteInfo).not.toHaveProperty("completedUpdate");
    await remoteNewer.host.stop("quit");

    // 2. Local mode with stale current.json (< shellVersion): fall back to shellVersion.
    const localStale = await fixture(
      {},
      {
        shellVersion: "0.2.8",
        isLocalMode: () => true,
        bundleCurrentVersion: "0.2.6",
      },
    );
    expect(await localStale.invoke(IPC.updateInfo)).toMatchObject({
      shellVersion: "0.2.8",
      appVersion: "0.2.8",
    });
    await localStale.host.stop("quit");

    // 3. Local mode with active V2 bundle (>= shellVersion): surface bundle appVersion.
    const localActive = await fixture(
      {},
      {
        shellVersion: "0.2.8",
        isLocalMode: () => true,
        bundleCurrentVersion: "0.2.9",
      },
    );
    expect(await localActive.invoke(IPC.updateInfo)).toMatchObject({
      shellVersion: "0.2.8",
      appVersion: "0.2.9",
    });
    await localActive.host.stop("quit");
  });

  it("gates updateState, updateInstall, updateCheck, and push events on isLocalMode across local -> remote switches", async () => {
    let localMode = true;
    const f = await fixture(
      {},
      {
        withV2Updaters: true,
        shellVersion: "0.2.8",
        isLocalMode: async () => localMode,
      },
    );
    const diff = {
      changedModules: ["backend"] as const,
      nodeDepsChanged: false,
      scope: "backend" as const,
      action: "restart-services" as const,
      requiresDrain: true,
    };

    // In local mode: staged/waiting local V2 updates are visible and installed via orchestrator.
    f.setBundleManagesUpdates(true);
    f.setBundleUpdate(
      { kind: "staged", version: "0.2.9", changedModules: ["backend"] },
      true,
    );
    f.setOrchestrator({ kind: "waiting", version: "0.2.9", diff });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "waiting",
      version: "0.2.9",
      scope: "backend",
      action: "restart-services",
    });

    // Switch local -> remote in the same process while orchestrator/bundle still hold old local states.
    localMode = false;
    f.send.mockClear();
    f.bus.emit("server.changed", "https://team.example.com");

    await vi.waitFor(() =>
      expect(f.send).toHaveBeenLastCalledWith(IPC.updateStateEvent, {
        kind: "idle",
      }),
    );
    expect(await f.invoke(IPC.updateState)).toEqual({ kind: "idle" });

    // updateInstall must NOT call orchestrator.applyStaged() in remote mode.
    await f.invoke(IPC.updateInstall);
    expect(f.orchestrator.applyStaged).not.toHaveBeenCalled();
    expect(f.updater.install).toHaveBeenCalledOnce();

    // updateCheck must route to Shell updater and skip bundleUpdater + orchestrator.waitForStaging.
    await f.invoke(IPC.updateCheck);
    expect(f.updater.check).toHaveBeenCalledOnce();
    expect(f.bundleUpdater.check).not.toHaveBeenCalled();
    expect(f.orchestrator.waitForStaging).not.toHaveBeenCalled();

    // updateSetChannel must not trigger local bundleUpdater.check() in remote mode.
    await f.invoke(IPC.updateSetChannel, SERVER, "beta");
    expect(f.bundleUpdater.check).not.toHaveBeenCalled();

    // Stale bundle shell-required state also must not bleed into remote mode.
    f.setOrchestrator({ kind: "idle" });
    f.setBundleUpdate(
      { kind: "shell-required", version: "0.2.9", minShellVersion: "0.2.9" },
      true,
    );
    expect(await f.invoke(IPC.updateState)).toEqual({ kind: "idle" });

    // Real Shell updates still surface and install normally in remote mode.
    f.setUpdate({ kind: "ready", version: "0.2.9" });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "ready",
      version: "0.2.9",
    });
    await f.invoke(IPC.updateInstall);
    expect(f.updater.install).toHaveBeenCalledTimes(2);
    expect(f.orchestrator.applyStaged).not.toHaveBeenCalled();

    await f.host.stop("quit");
  });

  it("waits for ReleaseOrchestrator staging before resolving updateCheck", async () => {
    const f = await fixture(
      {},
      { withV2Updaters: true, shellVersion: "0.2.5" },
    );
    let resolveStaging!: () => void;
    f.orchestrator.waitForStaging.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveStaging = resolve;
        }),
    );

    let settled = false;
    const checkPromise = Promise.resolve(f.invoke(IPC.updateCheck)).then(() => {
      settled = true;
    });
    await vi.waitFor(() =>
      expect(f.orchestrator.waitForStaging).toHaveBeenCalledOnce(),
    );
    expect(settled).toBe(false);

    resolveStaging();
    await checkPromise;
    expect(settled).toBe(true);
    await f.host.stop("quit");
  });

  it("routes updateCheck through BundleUpdater when active", async () => {
    const f = await fixture(
      {},
      { withV2Updaters: true, shellVersion: "0.2.5" },
    );
    f.setBundleManagesUpdates(true);
    await f.invoke(IPC.updateCheck);
    expect(f.bundleUpdater.check).toHaveBeenCalledOnce();
    expect(f.updater.check).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("emits update.channel_changed on IPC.updateSetChannel only when the channel changes", async () => {
    const f = await fixture({}, { shellVersion: "0.2.5" });
    const events: string[] = [];
    f.bus.on("update.channel_changed", (ch) => events.push(ch));

    // Setting the already-active default channel ("stable") does not emit.
    await f.invoke(IPC.updateSetChannel, SERVER, "stable");
    expect(events).toEqual([]);

    // Switching stable -> beta persists config and emits once.
    const betaInfo = await f.invoke(IPC.updateSetChannel, SERVER, "beta");
    expect(betaInfo).toMatchObject({ channel: "beta" });
    expect(f.host.ctx.config.get().updateChannel).toBe("beta");
    expect(events).toEqual(["beta"]);

    // Switching beta -> canary emits; repeating canary does not.
    await f.invoke(IPC.updateSetChannel, SERVER, "canary");
    await f.invoke(IPC.updateSetChannel, SERVER, "canary");
    expect(events).toEqual(["beta", "canary"]);

    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule voiceWindow", () => {
  it("shows and focuses the main window for same-origin main-frame requests only", async () => {
    const f = await fixture();
    await f.invoke(IPC.voiceWindowShowMain, SERVER);
    expect(f.windows.show).toHaveBeenCalledOnce();
    expect(() =>
      f.invoke(IPC.voiceWindowShowMain, "https://evil.example.com"),
    ).toThrow("Not allowed");
    expect(() => f.invokeSubframe(IPC.voiceWindowShowMain, SERVER)).toThrow(
      "Not allowed",
    );
    expect(f.windows.show).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule language.get, theme, and mobileCompanion", () => {
  it("exposes the detected OS language via language.get and rejects untrusted origins", async () => {
    const f = await fixture({}, { systemLanguages: () => ["zh-Hans-CN"] });
    expect(await f.invoke(IPC.languageGet)).toBe("zh-CN");
    expect(() => f.invoke(IPC.languageGet, "https://evil.example.com")).toThrow(
      "Not allowed",
    );
    await f.host.stop("quit");
  });

  it("persists theme preference and syncs nativeTheme.themeSource across desktop windows", async () => {
    const f = await fixture();
    expect(await f.invoke(IPC.themeGet)).toBe("system");

    await f.invoke(IPC.themeSet, SERVER, "dark");
    expect(mockNativeTheme.themeSource).toBe("dark");
    expect(await f.invoke(IPC.themeGet)).toBe("dark");

    await f.invoke(IPC.themeSet, SERVER, "light");
    expect(mockNativeTheme.themeSource).toBe("light");
    expect(await f.invoke(IPC.themeGet)).toBe("light");

    await f.invoke(IPC.themeSet, SERVER, "system");
    expect(mockNativeTheme.themeSource).toBe("system");
    expect(await f.invoke(IPC.themeGet)).toBe("system");

    expect(() => f.invoke(IPC.themeSet, SERVER, "sepia")).toThrow();
    expect(() =>
      f.invoke(IPC.themeSet, "https://evil.example.com", "dark"),
    ).toThrow("Not allowed");
    await f.host.stop("quit");
  });

  it("bridges mobileCompanion state, commands, openWindow, and live pushes for main-frame same-origin pages only", async () => {
    let companionState = {
      running: false,
      hostId: "host_1",
      hostName: "Desk",
      desktopVersion: "0.16.20",
      addresses: { lan: ["192.168.1.50"], tailscale: [] },
      reachableUrls: [],
      mdnsActive: false,
      config: { enabled: false, port: 48210, advertiseMdns: true, tls: true },
      devices: [],
    };
    const mobileCompanion = {
      state: vi.fn(() => companionState),
      runCommand: vi.fn(async (command: unknown) => {
        if (
          typeof command === "object" &&
          command !== null &&
          (command as { op?: string }).op === "pairing.open"
        ) {
          companionState = { ...companionState, running: true };
        }
        return companionState;
      }),
      show: vi.fn(),
    };
    const f = await fixture({}, { mobileCompanion });

    expect(await f.invoke(IPC.mobileCompanionState)).toEqual(companionState);
    const updated = await f.invoke(IPC.mobileCompanionRun, SERVER, {
      op: "pairing.open",
    });
    expect(mobileCompanion.runCommand).toHaveBeenCalledWith({
      op: "pairing.open",
    });
    expect(updated).toMatchObject({ running: true });

    await f.invoke(IPC.mobileCompanionOpenWindow);
    expect(mobileCompanion.show).toHaveBeenCalledOnce();

    f.bus.emit("mobile-companion.changed");
    expect(f.send).toHaveBeenLastCalledWith(
      IPC.mobileCompanionStateEvent,
      companionState,
    );

    // Untrusted origins and subframes are refused on every channel.
    for (const channel of [
      IPC.mobileCompanionState,
      IPC.mobileCompanionRun,
      IPC.mobileCompanionOpenWindow,
    ]) {
      expect(() =>
        f.invoke(channel, "https://evil.example.com", { op: "refresh" }),
      ).toThrow("Not allowed");
      expect(() =>
        f.invokeSubframe(channel, SERVER, { op: "refresh" }),
      ).toThrow("Not allowed");
    }
    await f.host.stop("quit");
  });

  it("bridges tailscaleMesh state, commands, and live pushes for main-frame same-origin pages only", async () => {
    let meshState = {
      mode: "local_hub",
      hubRunning: false,
      hubUrls: ["http://100.64.10.1:48220"],
      hostName: "Mac Mini",
      hasLocalInstance: true,
      tailscale: {
        cliAvailable: true,
        running: true,
        selfIp: "100.64.10.1",
        addresses: ["100.64.10.1"],
        peers: [],
      },
      config: { enabled: false, port: 48220 },
      activeConnections: 0,
    };
    const tailscaleMesh = {
      state: vi.fn(() => meshState),
      runCommand: vi.fn(async (command: unknown) => {
        if (
          typeof command === "object" &&
          command !== null &&
          (command as { op?: string }).op === "config.update"
        ) {
          meshState = { ...meshState, hubRunning: true };
        }
        return meshState;
      }),
    };
    const f = await fixture({}, { tailscaleMesh });

    expect(await f.invoke(IPC.tailscaleMeshState)).toEqual(meshState);
    const updated = await f.invoke(IPC.tailscaleMeshRun, SERVER, {
      op: "config.update",
      patch: { enabled: true },
    });
    expect(tailscaleMesh.runCommand).toHaveBeenCalledWith({
      op: "config.update",
      patch: { enabled: true },
    });
    expect(updated).toMatchObject({ hubRunning: true });

    f.bus.emit("tailscale-mesh.changed");
    expect(f.send).toHaveBeenLastCalledWith(
      IPC.tailscaleMeshStateEvent,
      meshState,
    );

    for (const channel of [IPC.tailscaleMeshState, IPC.tailscaleMeshRun]) {
      expect(() =>
        f.invoke(channel, "https://evil.example.com", { op: "refresh" }),
      ).toThrow("Not allowed");
      expect(() =>
        f.invokeSubframe(channel, SERVER, { op: "refresh" }),
      ).toThrow("Not allowed");
    }
    await f.host.stop("quit");
  });

  it("refuses subframes, foreign senders, destroyed windows, and oversized password payloads on privileged IPC channels", async () => {
    const f = await fixture();

    // Even same-origin subframes are refused across all desktop IPC channels.
    for (const channel of [
      IPC.settingsGet,
      IPC.settingsSet,
      IPC.diagnosticsSave,
      IPC.updateInstall,
      IPC.updateInstallNow,
      IPC.updateCancelWait,
      IPC.updateCancelDownload,
      IPC.updateOpenDownloadPage,
      IPC.localAccountSignIn,
      IPC.driverUpdateStartInstall,
      IPC.languageSet,
    ]) {
      expect(() => f.invokeSubframe(channel, SERVER, {})).toThrow(
        "Not allowed",
      );
    }

    // Foreign WebContents (e.g., preview view or popup) is refused even with same origin.
    const foreignSender = {
      sender: { send: vi.fn(), mainFrame: { origin: SERVER } },
      senderFrame: { origin: SERVER },
    };
    expect(() => handlers.get(IPC.diagnosticsSave)!(foreignSender)).toThrow(
      "Not allowed",
    );

    // Destroyed main window WebContents is refused.
    const mainContents = f.windows.webContents() as {
      isDestroyed?: () => boolean;
    };
    mainContents.isDestroyed = () => true;
    expect(() => f.invoke(IPC.settingsGet)).toThrow("Not allowed");
    mainContents.isDestroyed = () => false;

    // Oversized password sync payloads are silently ignored rather than forwarded.
    await f.invoke(IPC.localAccountSyncPassword, SERVER, "x".repeat(4097));
    expect(f.local.syncAccountPassword).not.toHaveBeenCalled();

    // Main-frame calls to cancel download & open release page route cleanly.
    f.setUpdate({ kind: "downloading", version: "0.3.6" });
    await f.invoke(IPC.updateCancelDownload);
    expect(f.updater.cancelDownload).toHaveBeenCalledOnce();
    await f.invoke(IPC.updateOpenDownloadPage);
    expect(f.updater.openDownloadPage).toHaveBeenCalledWith("0.3.6");

    await f.host.stop("quit");
  });

  it("raises and focuses the main window on IPC.windowShowAndFocus and refuses subframes", async () => {
    focusApp.mockClear();
    const f = await fixture();

    await f.invoke(IPC.windowShowAndFocus);
    expect(f.windows.show).toHaveBeenCalledOnce();
    if (process.platform === "darwin") {
      expect(focusApp).toHaveBeenCalledWith({ steal: true });
    } else {
      expect(focusApp).not.toHaveBeenCalled();
    }

    expect(() =>
      f.invoke(IPC.windowShowAndFocus, "https://evil.example.com"),
    ).toThrow("Not allowed");
    expect(() => f.invokeSubframe(IPC.windowShowAndFocus, SERVER)).toThrow(
      "Not allowed",
    );

    await f.host.stop("quit");
  });

  it("reads, updates, and pushes global shortcut state and forwards pocket-note.updated events", async () => {
    let shortcutState = {
      enabled: true,
      accelerator: "CommandOrControl+Alt+Shift+N",
      defaultAccelerator: "CommandOrControl+Alt+Shift+N",
      registered: true,
      conflict: false,
    };
    const globalShortcut = {
      state: vi.fn(() => shortcutState),
      update: vi.fn((raw: unknown) => {
        const patch = raw as { enabled?: boolean; accelerator?: string | null };
        shortcutState = {
          ...shortcutState,
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.accelerator !== undefined
            ? {
                accelerator:
                  patch.accelerator ?? shortcutState.defaultAccelerator,
              }
            : {}),
        };
        return shortcutState;
      }),
    };
    const f = await fixture({}, { globalShortcut });

    expect(await f.invoke(IPC.shortcutsGet)).toEqual(shortcutState);
    const updated = await f.invoke(IPC.shortcutsSet, SERVER, {
      enabled: false,
    });
    expect(updated).toMatchObject({ enabled: false });
    expect(globalShortcut.update).toHaveBeenCalledWith({ enabled: false });

    f.bus.emit("shortcuts.changed");
    expect(f.send).toHaveBeenLastCalledWith(IPC.shortcutsEvent, shortcutState);

    f.bus.emit("pocket-note.updated", {
      tenantId: "tenant-1",
      date: "2026-12-05",
      updatedAt: "2026-12-05T09:00:00Z",
    });
    expect(f.send).toHaveBeenLastCalledWith(IPC.pocketNoteUpdated, {
      tenantId: "tenant-1",
      date: "2026-12-05",
      updatedAt: "2026-12-05T09:00:00Z",
    });

    // Cold-start update.open_panel before handshake is buffered, rejected off-origin,
    // replayed once on same-origin consumePendingOpenPanel, then pushed live afterward.
    f.send.mockClear();
    f.bus.emit("update.open_panel", { source: "app-menu", checkStarted: true });
    expect(f.send).not.toHaveBeenCalledWith(
      IPC.updateOpenPanelEvent,
      expect.anything(),
    );
    expect(() =>
      f.invoke(IPC.updateConsumePendingOpenPanel, "https://evil.example.com"),
    ).toThrow("Not allowed");
    expect(() =>
      f.invokeSubframe(IPC.updateConsumePendingOpenPanel, SERVER),
    ).toThrow("Not allowed");
    expect(f.invoke(IPC.updateConsumePendingOpenPanel)).toEqual({
      source: "app-menu",
      checkStarted: true,
    });
    expect(f.invoke(IPC.updateConsumePendingOpenPanel)).toBeNull();

    // After handshake, live pushes forward immediately without buffering.
    f.bus.emit("update.open_panel", { source: "tray", checkStarted: true });
    expect(f.send).toHaveBeenLastCalledWith(IPC.updateOpenPanelEvent, {
      source: "tray",
      checkStarted: true,
    });
    expect(f.invoke(IPC.updateConsumePendingOpenPanel)).toBeNull();

    // In-place SPA navigation preserves readiness.
    f.emitWebContentsEvent(
      "did-start-navigation",
      {},
      `${SERVER}/settings`,
      true,
      true,
    );
    f.send.mockClear();
    f.bus.emit("update.open_panel", { source: "app-menu", checkStarted: true });
    expect(f.send).toHaveBeenLastCalledWith(IPC.updateOpenPanelEvent, {
      source: "app-menu",
      checkStarted: true,
    });

    // Full main-frame reload resets readiness so events during reload buffer and replay once.
    f.emitWebContentsEvent("did-start-navigation", {}, SERVER, false, true);
    f.send.mockClear();
    f.bus.emit("update.open_panel", { source: "tray", checkStarted: true });
    expect(f.send).not.toHaveBeenCalledWith(
      IPC.updateOpenPanelEvent,
      expect.anything(),
    );
    expect(f.invoke(IPC.updateConsumePendingOpenPanel)).toEqual({
      source: "tray",
      checkStarted: true,
    });
    expect(f.invoke(IPC.updateConsumePendingOpenPanel)).toBeNull();

    // If live contents.send() throws (e.g. renderer exits right after
    // isDestroyed() check), clear readiness and buffer in the single pending
    // slot so the reconnected renderer replays the intent once (P1-E).
    f.send.mockImplementationOnce(() => {
      throw new Error("Render frame was disposed");
    });
    expect(() =>
      f.bus.emit("update.open_panel", { source: "tray", checkStarted: true }),
    ).not.toThrow();
    expect(f.invoke(IPC.updateConsumePendingOpenPanel)).toEqual({
      source: "tray",
      checkStarted: true,
    });
    expect(f.invoke(IPC.updateConsumePendingOpenPanel)).toBeNull();

    expect(() =>
      f.invoke(IPC.shortcutsSet, "https://evil.example.com", { enabled: true }),
    ).toThrow("Not allowed");
    expect(() =>
      f.invokeSubframe(IPC.shortcutsSet, SERVER, { enabled: true }),
    ).toThrow("Not allowed");

    await f.host.stop("quit");
  });

  it("blocks main-URL/frame origin mismatches, suppresses push events off-origin, enforces strict schemas, and redacts sensitive IPC errors", async () => {
    const mobileCompanion = {
      state: vi.fn(() => ({ running: false })),
      runCommand: vi.fn(async () => ({ running: false })),
      show: vi.fn(),
    };

    const bus = new EventBus();
    const send = vi.fn();
    let currentUrl = `${SERVER}/rooms/main`;
    const mainFrame = { origin: SERVER };
    const webContents = {
      send,
      mainFrame,
      getURL: () => currentUrl,
      isDestroyed: () => false,
    };
    const diagnostics = {
      ...stubModule("Diagnostics"),
      save: vi.fn(async () => "/tmp/diag.zip"),
    };
    const local = {
      ...stubModule("LocalServer"),
      ownsWindow: vi.fn(async () => true),
      servesWindow: vi.fn(async () => true),
      signInWithAccount: vi.fn(async () => {
        throw new Error(
          "Auth failed with Authorization: Bearer top_secret_tok",
        );
      }),
      syncAccountEmail: vi.fn(async () => {}),
      syncAccountPassword: vi.fn(async () => {}),
    };
    const host = testHost(
      [
        stubModule("Config"),
        new LanguageModule({ systemLanguages: () => ["en-US"] }),
        stubModule("Enrollment"),
        Object.assign(stubModule("PowerGuard"), {
          alwaysOn: () => false,
          active: () => false,
          setAlwaysOn: vi.fn(),
        }),
        Object.assign(stubModule("ComputerDaemon"), {
          connection: () => "online",
          state: () => "ready",
          running: () => 0,
        }),
        diagnostics,
        Object.assign(stubModule("WindowManager"), {
          webContents: () => webContents,
          show: vi.fn(),
        }),
        stubModule("WorkspaceGrants"),
        stubModule("Tray"),
        Object.assign(stubModule("Updater"), {
          state: () => ({ kind: "idle" }),
          install: vi.fn(),
          check: vi.fn(),
        }),
        local,
        new DesktopIpcModule({
          defaultDisplayName: "Desk",
          mobileCompanion: mobileCompanion as never,
        }),
      ],
      { serverUrl: SERVER },
      bus,
    );
    await host.start();
    const invoke = (channel: string, ...args: unknown[]) =>
      handlers.get(channel)!(
        { sender: webContents, senderFrame: mainFrame },
        ...args,
      );

    // 1. Strict schema validation rejects control characters and prototype-polluting keys.
    expect(() =>
      invoke(
        IPC.mobileCompanionRun,
        JSON.parse('{"op":"pairing.open","__proto__":{"polluted":true}}'),
      ),
    ).toThrow();
    expect(() =>
      invoke(IPC.settingsSet, { displayName: "bad\nname" }),
    ).toThrow();
    expect(mobileCompanion.runCommand).not.toHaveBeenCalled();

    // 2. Errors returned to renderer redact secrets.
    diagnostics.save.mockRejectedValueOnce(
      new Error("Failed writing token=secret_diag_leak_999"),
    );
    await expect(invoke(IPC.diagnosticsSave)).rejects.toThrow(
      /token=\[REDACTED\]/,
    );
    const signInRes = (await invoke(IPC.localAccountSignIn)) as {
      ok: boolean;
      message?: string;
    };
    expect(signInRes.ok).toBe(false);
    expect(signInRes.message).not.toContain("top_secret_tok");

    // 3. When webContents.getURL() navigates off-origin, both invoke() and push events are blocked.
    currentUrl = "https://evil.example.com/phish";
    expect(() => invoke(IPC.settingsGet)).toThrow("Not allowed");
    send.mockClear();
    bus.emit("computer.renamed");
    bus.emit("mobile-companion.changed");
    bus.emit("pocket-note.updated", { tenantId: "t1", date: "2026-12-06" });
    expect(send).not.toHaveBeenCalled();

    await host.stop("quit");
  });

  it("redacts sensitive tokens in ipc.rollback_failed logs", async () => {
    const warnLogs: Array<{ event: string; fields?: Record<string, unknown> }> =
      [];
    const bus = new EventBus();
    const webContents = {
      send: vi.fn(),
      mainFrame: { origin: SERVER },
      getURL: () => `${SERVER}/rooms/main`,
      isDestroyed: () => false,
    };
    const host = new ModuleHost(
      [
        stubModule("Config"),
        new LanguageModule({ systemLanguages: () => ["en-US"] }),
        stubModule("Enrollment"),
        Object.assign(stubModule("PowerGuard"), {
          alwaysOn: () => false,
          active: () => false,
          setAlwaysOn: vi.fn(),
        }),
        Object.assign(stubModule("ComputerDaemon"), {
          connection: () => "online",
          state: () => "ready",
          running: () => 0,
        }),
        Object.assign(stubModule("Diagnostics"), {
          save: vi.fn(async () => "/tmp/diag.zip"),
        }),
        Object.assign(stubModule("WindowManager"), {
          webContents: () => webContents,
          show: vi.fn(),
        }),
        stubModule("WorkspaceGrants"),
        stubModule("Tray"),
        Object.assign(stubModule("Updater"), {
          state: () => ({ kind: "idle" }),
          install: vi.fn(),
          check: vi.fn(),
          rollbackToPreviousVersion: vi.fn(async () => {
            throw new Error(
              "rollback boom Authorization: Bearer super_secret_rollback_token",
            );
          }),
        }),
        Object.assign(stubModule("LocalServer"), {
          ownsWindow: vi.fn(async () => true),
          servesWindow: vi.fn(async () => true),
        }),
        new DesktopIpcModule({ defaultDisplayName: "Desk" }),
      ],
      {
        config: new ConfigStore(
          path.join(tmpdir(), `linger-ipc-redaction-${Date.now()}.json`),
          { serverUrl: SERVER },
        ),
        log: {
          info: () => {},
          warn: (event: string, fields?: Record<string, unknown>) => {
            warnLogs.push({ event, fields });
          },
          error: () => {},
        },
        bus,
      },
    );
    await host.start();
    const invoke = (channel: string, ...args: unknown[]) =>
      handlers.get(channel)!(
        { sender: webContents, senderFrame: webContents.mainFrame },
        ...args,
      );
    try {
      const result = (await invoke(IPC.updateRollbackToVersion)) as {
        ok: boolean;
        code?: string;
        message?: string;
      };
      expect(result.ok).toBe(false);
      expect(result.code).toBe("rollback_failed");
      expect(result.message).not.toContain("super_secret_rollback_token");
      const warn = warnLogs.find(
        (entry) => entry.event === "ipc.rollback_failed",
      );
      expect(warn).toBeDefined();
      expect(String(warn?.fields?.error)).not.toContain(
        "super_secret_rollback_token",
      );
      expect(String(warn?.fields?.error)).toContain("[REDACTED]");
    } finally {
      await host.stop("quit");
    }
  });

  it("exposes About info, persists update preferences, and gates reveal/open/restart IPC", async () => {
    const revealPath = vi.fn(async () => undefined);
    const openExternal = vi.fn(async () => undefined);
    const restartApp = vi.fn(async () => undefined);
    const f = await fixture(
      { ownsWindow: async () => true },
      {
        shellVersion: "0.3.12",
        config: {
          computerId: "comp_123",
          installId: "inst_456",
          updateChannel: "stable",
        },
        aboutHost: {
          userDataDir: "/tmp/linger-user-data",
          logsDir: "/tmp/linger-user-data/logs",
          updatesDir: "/tmp/linger-user-data/updates",
          localHomeDir: () => "/tmp/linger-home",
          isPackaged: true,
          revealPath,
          openExternal,
          restartApp,
        },
      },
    );

    const initial = await f.invoke(IPC.aboutInfo);
    expect(initial).toMatchObject({
      shellVersion: "0.3.12",
      appVersion: "0.3.12",
      channel: "stable",
      autoCheckUpdates: true,
      updateCheckIntervalMinutes: 60,
      autoDownloadUpdates: true,
      autoInstallUpdatesWhenIdle: true,
      serverMode: "local",
      computerId: "comp_123",
      installId: "inst_456",
      canRestartApp: true,
      paths: {
        userData: "/tmp/linger-user-data",
        configFile: "/tmp/linger-user-data/config.json",
        logsDir: "/tmp/linger-user-data/logs",
        updatesDir: "/tmp/linger-user-data/updates",
        localHome: "/tmp/linger-home",
      },
    });

    const updated = await f.invoke(IPC.updateSetPreferences, SERVER, {
      channel: "daily",
      autoCheckUpdates: false,
      updateCheckIntervalMinutes: 360,
      autoDownloadUpdates: false,
      autoInstallUpdatesWhenIdle: false,
      updateMirrorUrl: "https://mirror.example.com",
    });
    expect(updated).toMatchObject({
      channel: "daily",
      autoCheckUpdates: false,
      updateCheckIntervalMinutes: 360,
      autoDownloadUpdates: false,
      autoInstallUpdatesWhenIdle: false,
      updateMirrorUrl: "https://mirror.example.com",
    });

    // Rejects non-HTTPS mirrors and loopback mirrors.
    await expect(
      f.invoke(IPC.updateSetPreferences, SERVER, {
        updateMirrorUrl: "http://mirror.example.com",
      }),
    ).rejects.toThrow();
    await expect(
      f.invoke(IPC.updateSetPreferences, SERVER, {
        updateMirrorUrl: "https://127.0.0.1",
      }),
    ).rejects.toThrow();

    // Clears mirror cleanly with null.
    const cleared = await f.invoke(IPC.updateSetPreferences, SERVER, {
      updateMirrorUrl: null,
    });
    expect(cleared).not.toHaveProperty("updateMirrorUrl");

    // Path reveal and external link opening only accept fixed allowlisted enums.
    await f.invoke(IPC.aboutRevealPath, SERVER, "logs");
    expect(revealPath).toHaveBeenCalledWith("/tmp/linger-user-data/logs");
    await expect(
      f.invoke(IPC.aboutRevealPath, SERVER, "/etc/passwd"),
    ).rejects.toThrow();

    for (const [target, url] of Object.entries(DESKTOP_ABOUT_EXTERNAL_URLS)) {
      await f.invoke(IPC.aboutOpenExternal, SERVER, target);
      expect(openExternal).toHaveBeenCalledWith(url);
    }
    await expect(
      f.invoke(IPC.aboutOpenExternal, SERVER, "https://evil.example.com"),
    ).rejects.toThrow();
    await f.invoke(IPC.aboutRestartApp, SERVER);
    expect(restartApp).toHaveBeenCalledOnce();

    // Cross-origin calls are rejected.
    expect(() => f.invoke(IPC.aboutInfo, "https://evil.example.com")).toThrow(
      "Not allowed",
    );
    expect(() =>
      f.invoke(IPC.aboutRestartApp, "https://evil.example.com"),
    ).toThrow("Not allowed");

    await f.host.stop("quit");
  });

  it("resets shell updater, bundle updater, and release orchestrator on channel or mirror change so old-channel updates cannot apply", async () => {
    const f = await fixture(
      {},
      { withV2Updaters: true, shellVersion: "0.4.0" },
    );
    f.setBundleManagesUpdates(true);
    const diff = {
      changedModules: ["backend"] as const,
      nodeDepsChanged: false,
      requiresDrain: true,
      scope: "backend" as const,
      action: "restart-services" as const,
    };
    f.setBundleUpdate({
      kind: "staged",
      version: "0.4.1-stable",
      changedModules: ["backend"],
    });
    f.setOrchestrator({ kind: "waiting", version: "0.4.1-stable", diff });
    f.orchestrator.resetPendingUpdates.mockImplementation(() => {
      f.setOrchestrator({ kind: "idle" });
    });
    f.bundleUpdater.onPreferencesChanged.mockImplementation(
      (opts?: { resetPending?: boolean }) => {
        if (opts?.resetPending) {
          f.setBundleUpdate({ kind: "idle" });
        }
      },
    );

    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "waiting",
      version: "0.4.1-stable",
      scope: "backend",
      action: "restart-services",
    });

    await f.invoke(IPC.updateSetPreferences, SERVER, { channel: "daily" });

    expect(f.orchestrator.resetPendingUpdates).toHaveBeenCalledOnce();
    expect(f.updater.onUpdatePreferencesChanged).toHaveBeenCalledWith({
      recheck: false,
      resetPending: true,
    });
    expect(f.bundleUpdater.onPreferencesChanged).toHaveBeenCalledWith({
      recheck: false,
      resetPending: true,
    });
    // Main process authoritatively drives the single serialized post-switch check
    // (bundleUpdater only when V2 manages updates, never competing shell + bundle).
    await vi.waitFor(() =>
      expect(f.bundleUpdater.check).toHaveBeenCalledOnce(),
    );
    expect(f.updater.check).not.toHaveBeenCalled();
    expect(await f.invoke(IPC.updateState)).toEqual({ kind: "idle" });

    // Installing after channel switch must NOT invoke orchestrator.applyStaged().
    await f.invoke(IPC.updateInstall);
    expect(f.orchestrator.applyStaged).not.toHaveBeenCalled();

    await f.host.stop("quit");
  });

  it("synchronously invalidates pending updates before async resolveLocalMode settles during updateSetChannel and updateSetPreferences", async () => {
    let pauseLocalMode = false;
    const localModeGate: { resolve?: (value: boolean) => void } = {};
    const releaseLocalMode = (value: boolean) => {
      const fn = localModeGate.resolve;
      localModeGate.resolve = undefined;
      fn?.(value);
    };
    const isLocalMode = vi.fn(async () => {
      if (!pauseLocalMode) return true;
      return await new Promise<boolean>((resolve) => {
        localModeGate.resolve = resolve;
      });
    });

    const f = await fixture(
      {},
      { withV2Updaters: true, shellVersion: "0.4.0", isLocalMode },
    );
    f.setBundleManagesUpdates(true);
    const diff = {
      changedModules: ["backend"] as const,
      nodeDepsChanged: false,
      requiresDrain: true,
      scope: "backend" as const,
      action: "restart-services" as const,
    };
    const armOldChannelPending = (version: string) => {
      f.setUpdate({ kind: "ready", version });
      f.setBundleUpdate({
        kind: "staged",
        version,
        changedModules: ["backend"],
      });
      f.setOrchestrator({ kind: "ready", version, diff });
    };
    f.orchestrator.resetPendingUpdates.mockImplementation(() => {
      f.setOrchestrator({ kind: "idle" });
    });
    f.updater.onUpdatePreferencesChanged.mockImplementation(
      (opts?: { resetPending?: boolean }) => {
        if (opts?.resetPending) {
          f.setUpdate({ kind: "idle" });
        }
      },
    );
    f.bundleUpdater.onPreferencesChanged.mockImplementation(
      (opts?: { resetPending?: boolean }) => {
        if (opts?.resetPending) {
          f.setBundleUpdate({ kind: "idle" });
        }
      },
    );

    // 1. Pause resolveLocalMode() directly during updateSetChannel: pending updates MUST already be invalidated BEFORE resolveLocalMode resolves.
    armOldChannelPending("0.4.1-stable");
    pauseLocalMode = true;
    const setChannelPromise = Promise.resolve(
      f.invoke(IPC.updateSetChannel, SERVER, "daily"),
    );
    await vi.waitFor(() => expect(localModeGate.resolve).toBeDefined());

    // Before resolveLocalMode resolves, every pending update is already cleared and no check has started yet.
    expect(f.orchestrator.resetPendingUpdates).toHaveBeenCalledTimes(1);
    expect(f.updater.onUpdatePreferencesChanged).toHaveBeenCalledWith({
      recheck: false,
      resetPending: true,
    });
    expect(f.bundleUpdater.onPreferencesChanged).toHaveBeenCalledWith({
      recheck: false,
      resetPending: true,
    });
    expect(f.updater.state()).toEqual({ kind: "idle" });
    expect(f.bundleUpdater.state()).toEqual({ kind: "idle" });
    expect(f.orchestrator.state()).toEqual({ kind: "idle" });
    expect(f.bundleUpdater.check).not.toHaveBeenCalled();

    // Resolving resolveLocalMode lets updateSetChannel finish and trigger strictly 1 serialized check (bundleUpdater only, not shell + bundle).
    pauseLocalMode = false;
    releaseLocalMode(true);
    await setChannelPromise;
    await vi.waitFor(() =>
      expect(f.bundleUpdater.check).toHaveBeenCalledTimes(1),
    );
    expect(f.updater.check).not.toHaveBeenCalled();

    // 2. Pause resolveLocalMode() directly during updateSetPreferences (mirror change): pending updates MUST already be invalidated BEFORE resolveLocalMode resolves.
    armOldChannelPending("0.4.2-daily");
    pauseLocalMode = true;
    const setMirrorPromise = Promise.resolve(
      f.invoke(IPC.updateSetPreferences, SERVER, {
        updateMirrorUrl: "https://mirror.example.com",
      }),
    );

    // Wait until post-commit resolveLocalMode() pauses on isLocalMode directly.
    await vi.waitFor(() => expect(localModeGate.resolve).toBeDefined());

    // BEFORE resolveLocalMode resolves, old-channel updates MUST already be synchronously invalidated.
    expect(f.orchestrator.resetPendingUpdates).toHaveBeenCalledTimes(2);
    expect(f.updater.state()).toEqual({ kind: "idle" });
    expect(f.bundleUpdater.state()).toEqual({ kind: "idle" });
    expect(f.orchestrator.state()).toEqual({ kind: "idle" });
    expect(f.bundleUpdater.check).toHaveBeenCalledTimes(1);

    pauseLocalMode = false;
    releaseLocalMode(true);
    await setMirrorPromise;
    await vi.waitFor(() =>
      expect(f.bundleUpdater.check).toHaveBeenCalledTimes(2),
    );
    expect(f.updater.check).not.toHaveBeenCalled();

    // 3. Channel change via updateSetPreferences also invalidates synchronously BEFORE resolveLocalMode settles AND authoritatively triggers the main-process recheck even without renderer check().
    armOldChannelPending("0.4.3-daily");
    pauseLocalMode = true;
    const setPrefsChannelPromise = Promise.resolve(
      f.invoke(IPC.updateSetPreferences, SERVER, { channel: "latest" }),
    );
    await vi.waitFor(() => expect(localModeGate.resolve).toBeDefined());

    expect(f.orchestrator.resetPendingUpdates).toHaveBeenCalledTimes(3);
    expect(f.updater.state()).toEqual({ kind: "idle" });
    expect(f.bundleUpdater.state()).toEqual({ kind: "idle" });
    expect(f.orchestrator.state()).toEqual({ kind: "idle" });
    expect(f.bundleUpdater.check).toHaveBeenCalledTimes(2);

    pauseLocalMode = false;
    releaseLocalMode(true);
    await setPrefsChannelPromise;
    await vi.waitFor(() =>
      expect(f.bundleUpdater.check).toHaveBeenCalledTimes(3),
    );
    expect(f.updater.check).not.toHaveBeenCalled();

    await f.host.stop("quit");
  });

  it("aborts superseded rapid source switches paused on shouldManageUpdates so strictly 1 check runs for the final channel", async () => {
    const f = await fixture(
      {},
      { withV2Updaters: true, shellVersion: "0.4.0" },
    );
    const manageGates: Array<(managed: boolean) => void> = [];
    const checkedChannels: string[] = [];

    f.bundleUpdater.shouldManageUpdates.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          manageGates.push(resolve);
        }),
    );
    f.bundleUpdater.check.mockImplementation(async () => {
      checkedChannels.push(f.host.ctx.config.get().updateChannel ?? "stable");
    });

    // Two rapid back-to-back source switches that both pause on shouldManageUpdates().
    await f.invoke(IPC.updateSetPreferences, SERVER, { channel: "daily" });
    await vi.waitFor(() => expect(manageGates.length).toBe(1));

    await f.invoke(IPC.updateSetPreferences, SERVER, { channel: "latest" });
    await vi.waitFor(() => expect(manageGates.length).toBe(2));

    // Resolve the superseded first switch BEFORE the second switch, then resolve the second.
    manageGates[0]!(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.bundleUpdater.check).not.toHaveBeenCalled();

    manageGates[1]!(true);
    await vi.waitFor(() =>
      expect(f.bundleUpdater.check).toHaveBeenCalledTimes(1),
    );
    expect(checkedChannels).toEqual(["latest"]);
    expect(f.updater.check).not.toHaveBeenCalled();

    await f.host.stop("quit");
  });

  it("emits a structured failure state when post-switch background recheck rejects raw, while ignoring stale superseded rejections", async () => {
    const f = await fixture(
      {},
      { withV2Updaters: true, shellVersion: "0.4.0" },
    );
    f.setBundleManagesUpdates(true);

    let rejectStaleCheck!: (error: Error) => void;
    let checkCall = 0;
    f.bundleUpdater.check.mockImplementation(async () => {
      checkCall += 1;
      if (checkCall === 1) {
        await new Promise<void>((_resolve, reject) => {
          rejectStaleCheck = reject;
        });
        return;
      }
      if (checkCall === 2) {
        return;
      }
      throw new Error("Raw network stack failure");
    });

    // 1. Switch 1 starts a check that will later reject raw, superseded immediately by Switch 2.
    await f.invoke(IPC.updateSetPreferences, SERVER, { channel: "daily" });
    await vi.waitFor(() => expect(checkCall).toBe(1));
    await f.invoke(IPC.updateSetPreferences, SERVER, { channel: "latest" });
    await vi.waitFor(() => expect(checkCall).toBe(2));

    f.send.mockClear();
    rejectStaleCheck(new Error("Stale switch 1 raw rejection"));
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Superseded rejection MUST be ignored (no failure emitted or stored).
    expect(f.send).not.toHaveBeenCalledWith(
      IPC.updateStateEvent,
      expect.objectContaining({ kind: "failed" }),
    );
    expect(await f.invoke(IPC.updateState, SERVER)).toEqual({ kind: "idle" });

    // 2. Current Switch 3 rejects raw without updater setting a failed state -> structured failure MUST be emitted.
    f.send.mockClear();
    await f.invoke(IPC.updateSetPreferences, SERVER, { channel: "stable" });
    await vi.waitFor(() =>
      expect(f.send).toHaveBeenCalledWith(
        IPC.updateStateEvent,
        expect.objectContaining({
          kind: "failed",
          phase: "check",
          error: "Raw network stack failure",
        }),
      ),
    );
    expect(await f.invoke(IPC.updateState, SERVER)).toMatchObject({
      kind: "failed",
      phase: "check",
      error: "Raw network stack failure",
    });

    // A subsequent manual check clears the synthesized source-recheck failure.
    f.bundleUpdater.check.mockResolvedValueOnce(undefined);
    await f.invoke(IPC.updateCheck, SERVER);
    expect(await f.invoke(IPC.updateState, SERVER)).toEqual({ kind: "idle" });

    await f.host.stop("quit");
  });

  it("ignores a late-failing background source recheck after a newer manual check on the same source reaches ready", async () => {
    const f = await fixture(
      {},
      { withV2Updaters: true, shellVersion: "0.4.0" },
    );
    f.setBundleManagesUpdates(true);

    let rejectBackgroundRecheck!: (error: Error) => void;
    let checkCalls = 0;
    f.bundleUpdater.check.mockImplementation(async () => {
      checkCalls += 1;
      if (checkCalls === 1) {
        await new Promise<void>((_resolve, reject) => {
          rejectBackgroundRecheck = reject;
        });
        return;
      }
      f.setOrchestrator({
        kind: "ready",
        version: "0.5.0",
        diff: {
          changedModules: ["web"],
          nodeDepsChanged: false,
          scope: "web",
          action: "reload-page",
          requiresDrain: false,
        },
      });
    });

    // 1. Source change kicks off a background recheck on daily that hangs.
    await f.invoke(IPC.updateSetPreferences, SERVER, { channel: "daily" });
    await vi.waitFor(() => expect(checkCalls).toBe(1));

    // 2. Manual check on the SAME source succeeds and transitions update state to ready.
    await f.invoke(IPC.updateCheck, SERVER);
    expect(checkCalls).toBe(2);
    expect(await f.invoke(IPC.updateState, SERVER)).toEqual({
      kind: "ready",
      version: "0.5.0",
      scope: "web",
      action: "reload-page",
    });

    // 3. Earlier background recheck now rejects raw -> MUST NOT emit a contradicting `failed` push or overwrite `ready`.
    f.send.mockClear();
    rejectBackgroundRecheck(new Error("Late background recheck failure"));
    await Promise.resolve();
    await Promise.resolve();

    expect(f.send).not.toHaveBeenCalledWith(
      IPC.updateStateEvent,
      expect.objectContaining({ kind: "failed" }),
    );
    expect(await f.invoke(IPC.updateState, SERVER)).toEqual({
      kind: "ready",
      version: "0.5.0",
      scope: "web",
      action: "reload-page",
    });

    await f.host.stop("quit");
  });

  it("does not invalidate an active background source recheck on idle no-op install or cancel-download clicks, but does on effective actions", async () => {
    const f = await fixture(
      {},
      { withV2Updaters: true, shellVersion: "0.4.0" },
    );
    f.setBundleManagesUpdates(true);

    let rejectRecheck!: (error: Error) => void;
    f.bundleUpdater.check.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectRecheck = reject;
        }),
    );

    // 1. Background source recheck is in flight while all updaters are idle.
    await f.invoke(IPC.updateSetPreferences, SERVER, { channel: "daily" });
    await vi.waitFor(() => expect(rejectRecheck).toBeDefined());

    // Idle no-op clicks must NOT bump updateCheckSeq or suppress the pending recheck failure.
    await f.invoke(IPC.updateInstall, SERVER);
    await f.invoke(IPC.updateInstallNow, SERVER);
    await f.invoke(IPC.updateCancelDownload, SERVER);

    f.send.mockClear();
    rejectRecheck(new Error("Background recheck failed after idle clicks"));
    await vi.waitFor(() =>
      expect(f.send).toHaveBeenCalledWith(
        IPC.updateStateEvent,
        expect.objectContaining({
          kind: "failed",
          phase: "check",
          error: "Background recheck failed after idle clicks",
        }),
      ),
    );
    expect(await f.invoke(IPC.updateState, SERVER)).toMatchObject({
      kind: "failed",
      phase: "check",
      error: "Background recheck failed after idle clicks",
    });

    // 2. An effective cancel-download while downloading DOES bump updateCheckSeq and suppresses stale recheck failure.
    let rejectSecondRecheck!: (error: Error) => void;
    f.bundleUpdater.check.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSecondRecheck = reject;
        }),
    );
    await f.invoke(IPC.updateSetPreferences, SERVER, { channel: "stable" });
    await vi.waitFor(() => expect(rejectSecondRecheck).toBeDefined());

    f.setUpdate({ kind: "downloading", version: "0.5.0" });
    await f.invoke(IPC.updateCancelDownload, SERVER);
    expect(f.updater.cancelDownload).toHaveBeenCalledOnce();
    f.setUpdate({ kind: "idle" });

    f.send.mockClear();
    rejectSecondRecheck(new Error("Stale recheck after effective cancel"));
    await Promise.resolve();
    await Promise.resolve();
    expect(f.send).not.toHaveBeenCalledWith(
      IPC.updateStateEvent,
      expect.objectContaining({ kind: "failed" }),
    );
    expect(await f.invoke(IPC.updateState, SERVER)).toEqual({ kind: "idle" });

    await f.host.stop("quit");
  });

  it("serializes post-source-switch recheck behind an in-flight pure-localmodels apply so bundleUpdater observes post-commit current.json", async () => {
    const f = await fixture(
      {},
      { withV2Updaters: true, shellVersion: "0.4.0" },
    );
    f.setBundleManagesUpdates(true);

    let currentAppVersion = "1.0.0";
    let releasePureLocalmodelsApply!: () => void;
    const pureLocalmodelsGate = new Promise<void>((resolve) => {
      releasePureLocalmodelsApply = resolve;
    });
    f.orchestrator.waitForPureLocalmodelsApply.mockImplementation(
      () => pureLocalmodelsGate,
    );

    const observedAtCheck: Array<{ channel: string; appVersion: string }> = [];
    f.bundleUpdater.check.mockImplementation(async () => {
      observedAtCheck.push({
        channel: f.host.ctx.config.get().updateChannel ?? "stable",
        appVersion: currentAppVersion,
      });
    });

    // Switch source while pure-localmodels apply is finishing its commit.
    await f.invoke(IPC.updateSetPreferences, SERVER, { channel: "daily" });
    expect(f.orchestrator.resetPendingUpdates).toHaveBeenCalledTimes(1);
    expect(f.orchestrator.waitForPureLocalmodelsApply).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(f.bundleUpdater.check).not.toHaveBeenCalled();

    // A second source switch supersedes the first while still waiting.
    await f.invoke(IPC.updateSetChannel, SERVER, "latest");
    expect(f.orchestrator.resetPendingUpdates).toHaveBeenCalledTimes(2);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(f.bundleUpdater.check).not.toHaveBeenCalled();

    // Pure-localmodels commits 2.0.0 and settles -> only the final channel checks, observing 2.0.0.
    currentAppVersion = "2.0.0";
    releasePureLocalmodelsApply();

    await vi.waitFor(() => expect(observedAtCheck.length).toBe(1));
    expect(observedAtCheck).toEqual([
      { channel: "latest", appVersion: "2.0.0" },
    ]);
    expect(f.updater.check).not.toHaveBeenCalled();

    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule iMessage", () => {
  it("registers no iMessage channels without the module", async () => {
    const f = await fixture();
    expect(handlers.has(IPC.imessageStatus)).toBe(false);
    expect(handlers.has(IPC.imessageSet)).toBe(false);
    await f.host.stop("quit");
  });

  it("rejects other origins and bad input", async () => {
    const f = await fixture({}, { withIMessage: true });
    const evil = "https://evil.example.com";
    expect(() => f.invoke(IPC.imessageStatus, evil)).toThrow("Not allowed");
    expect(() => f.invoke(IPC.imessageSet, evil, { enabled: true })).toThrow(
      "Not allowed",
    );
    expect(() => f.invoke(IPC.imessageAct, evil, "retry_install")).toThrow(
      "Not allowed",
    );
    expect(() =>
      f.invoke(IPC.imessageSet, SERVER, { enabled: "yes" }),
    ).toThrow();
    expect(() => f.invoke(IPC.imessageSet, SERVER, { extra: 1 })).toThrow();
    expect(() => f.invoke(IPC.imessageSet, SERVER, { handles: [1] })).toThrow();
    expect(() => f.invoke(IPC.imessageAct, SERVER, "run_shell")).toThrow();
    expect(f.imessage.set).not.toHaveBeenCalled();
    expect(f.imessage.act).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("passes valid calls to the module and pushes its changes", async () => {
    const f = await fixture({}, { withIMessage: true });
    await f.invoke(IPC.imessageStatus);
    expect(f.imessage.refresh).toHaveBeenCalledOnce();
    f.invoke(IPC.imessageSet, SERVER, { enabled: true, handles: ["a@b.co"] });
    expect(f.imessage.set).toHaveBeenCalledWith({
      enabled: true,
      handles: ["a@b.co"],
    });
    await f.invoke(IPC.imessageAct, SERVER, "request_automation");
    expect(f.imessage.act).toHaveBeenCalledWith("request_automation");
    f.bus.emit("imessage.changed", { enabled: true } as never);
    expect(f.send).toHaveBeenLastCalledWith(IPC.imessageStatusEvent, {
      enabled: true,
    });
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule setupTelemetry", () => {
  it("records baseline on start and enforces same-origin main-frame and decision validation", async () => {
    const setupTelemetry = {
      recordBaselineIfMissing: vi.fn(async () => {}),
      getState: vi.fn(async () => ({ eligible: true })),
      respond: vi.fn(async () => {}),
    };
    const f = await fixture({}, { setupTelemetry });

    expect(setupTelemetry.recordBaselineIfMissing).toHaveBeenCalledOnce();
    expect(await f.invoke(IPC.setupTelemetryState, SERVER)).toEqual({
      eligible: true,
    });
    await f.invoke(IPC.setupTelemetryRespond, SERVER, "share");
    expect(setupTelemetry.respond).toHaveBeenCalledWith("share");
    await f.invoke(IPC.setupTelemetryRespond, SERVER, "dismiss");
    expect(setupTelemetry.respond).toHaveBeenCalledWith("dismiss");

    expect(() =>
      f.invoke(IPC.setupTelemetryState, "https://evil.example.com"),
    ).toThrow("Not allowed");
    expect(() => f.invokeSubframe(IPC.setupTelemetryState, SERVER)).toThrow(
      "Not allowed",
    );
    expect(() =>
      f.invoke(IPC.setupTelemetryRespond, "https://evil.example.com", "share"),
    ).toThrow("Not allowed");
    expect(() =>
      f.invokeSubframe(IPC.setupTelemetryRespond, SERVER, "share"),
    ).toThrow("Not allowed");
    expect(() =>
      f.invoke(IPC.setupTelemetryRespond, SERVER, "invalid"),
    ).toThrow();
    expect(setupTelemetry.respond).toHaveBeenCalledTimes(2);

    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule gateway console clipboard (F1)", () => {
  it("awaits native clipboard.writeText before settling and catches deferred rejections without unhandled rejections", async () => {
    const createDeferred = () => {
      let resolve!: () => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };
    const f = await fixture();
    expect(() =>
      f.invoke(GATEWAY_MODE_IPC.consoleCopyClipboard, SERVER, "sk-lx-test"),
    ).toThrow("Not allowed");

    let deferred = createDeferred();
    mockClipboardWriteText.mockImplementationOnce(() => deferred.promise);

    let settled: boolean | undefined;
    const pendingCopy = Promise.resolve(
      f.invokeGateway(GATEWAY_MODE_IPC.consoleCopyClipboard, "sk-lx-deferred"),
    ).then((res) => {
      settled = Boolean(res);
      return settled;
    });

    await new Promise((resolve) => setImmediate(resolve));
    expect(mockClipboardWriteText).toHaveBeenCalledWith("sk-lx-deferred");
    expect(settled).toBeUndefined();

    deferred.resolve();
    expect(await pendingCopy).toBe(true);
    expect(settled).toBe(true);

    // Deferred rejection resolves false with zero unhandled rejections.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      deferred = createDeferred();
      mockClipboardWriteText.mockImplementationOnce(() => deferred.promise);

      let rejectSettled: boolean | undefined;
      const rejectingCopy = Promise.resolve(
        f.invokeGateway(
          GATEWAY_MODE_IPC.consoleCopyClipboard,
          "sk-lx-rejecting",
        ),
      ).then((res) => {
        rejectSettled = Boolean(res);
        return rejectSettled;
      });

      await new Promise((resolve) => setImmediate(resolve));
      expect(rejectSettled).toBeUndefined();

      deferred.reject(new Error("native clipboard write failed"));
      expect(await rejectingCopy).toBe(false);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);

      // Synchronous throw also resolves false cleanly.
      mockClipboardWriteText.mockImplementationOnce(() => {
        throw new Error("sync clipboard error");
      });
      expect(
        await f.invokeGateway(
          GATEWAY_MODE_IPC.consoleCopyClipboard,
          "sk-lx-sync-throw",
        ),
      ).toBe(false);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await f.host.stop("quit");
    }
  });
});

describe("DesktopIpcModule V2 Windows 0-byte Try Again retry", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  const createRealTryAgainFixture = async (options: {
    readonly initialManifestMode:
      | "compatible-with-shell-upgrade"
      | "compatible-rolled-back"
      | "compatible-without-shell-legacy-v2";
  }) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "linger-ipc-retry-"));
    tempDirs.push(root);
    const home = path.join(root, "home");
    const programs = path.join(root, "Programs");
    const installDir = path.join(programs, "LingerX");
    const versionDir = path.join(installDir, "app-0.2.10-canary.1");
    const downloads = path.join(root, "updates");
    mkdirSync(versionDir, { recursive: true });
    mkdirSync(downloads, { recursive: true });
    mkdirSync(path.join(home, "state"), { recursive: true });
    writeFileSync(path.join(installDir, "LingerX.exe"), "thin-launcher");
    writeFileSync(path.join(versionDir, "LingerX.exe"), "electron");
    writeFileSync(
      path.join(home, "state", "current.json"),
      JSON.stringify({
        appVersion: "0.2.10-canary.1",
        releaseFile: "releases/0.2.10-canary.1/release.json",
        updatedAt: "2026-12-26T00:00:00Z",
      }),
    );

    const archiveFile = "LingerX-0.2.10-canary.2-windows-x64-portable.zip";
    const archivePath = path.join(downloads, archiveFile);
    const archiveBytes = buildTestZip([
      { name: "Linger/LingerX.exe", data: "electron-v2" },
      {
        name: "Linger/resources/launcher/LingerX.exe",
        data: "thin-launcher-v2",
      },
      {
        name: "Linger/resources/computer/linger-computer-daemon.exe",
        data: "daemon-v2",
      },
      { name: "Linger/resources/app.asar", data: "asar-v2" },
    ]);
    writeFileSync(archivePath, archiveBytes);
    const archiveSha = createHash("sha256").update(archiveBytes).digest("hex");

    writeFileSync(
      path.join(downloads, WINDOWS_APPLY_RESULT_FILE),
      JSON.stringify({
        schema: 1,
        version: "0.2.10-canary.2",
        stage: "promote_staged",
        errorCode: "locked",
        error: "Access is denied.",
        lockingProcesses: [{ pid: 46112, appName: "Windows PowerShell 5.1" }],
        archivePath,
        stagedSha256: archiveSha,
      }),
    );

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const signBuf = (bytes: Buffer): Buffer =>
      Buffer.from(sign(null, bytes, privateKey).toString("base64"));

    const feedUrl = "https://canary.heylinger.com";
    const archiveUrl = `${feedUrl}/download/desktop-v0.2.10-canary.2/${archiveFile}`;
    const nodeDepsHash = `sha256:${"a".repeat(64)}`;
    const makeManifestV3 = (
      mode:
        | "compatible-with-shell-upgrade"
        | "compatible-rolled-back"
        | "compatible-without-shell-legacy-v2",
      rolloutPercent = 100,
    ): AppManifestV3 => {
      const base: AppManifestV3 = {
        schema: 3,
        channel: "stable",
        releaseId: "0.2.10-canary.1-20261226",
        appVersion: "0.2.10-canary.1",
        publishedAt: "2026-12-26T00:00:00Z",
        rollout: { percent: rolloutPercent },
        compat: {
          minShellVersion: "0.2.10-canary.1",
          minNativeDepsHash: nodeDepsHash,
          runnerGatewayProtocol: 1,
          dbSchemaEpoch: 936,
          rollbackSafe: true,
        },
        bundles: {
          web: {
            arch: "noarch",
            originAppVersion: "0.2.10-canary.1",
            inputHash: "1".repeat(64),
            artifact: {
              artifactId: "web-111111111111",
              format: "tar.zst",
              url: `${feedUrl}/web.tar.zst`,
              sha256: "1".repeat(64),
              size: 64,
            },
          },
          backend: {
            arch: "per-target",
            originAppVersion: "0.2.10-canary.1",
            inputHash: "2".repeat(64),
            nativeDepsHash: nodeDepsHash,
            targets: {
              "win32-x64": {
                artifactId: "backend-222222222222",
                format: "tar.zst",
                url: `${feedUrl}/backend.tar.zst`,
                sha256: "2".repeat(64),
                size: 64,
              },
            },
          },
          "node-native-deps": {
            arch: "per-target",
            originAppVersion: "0.2.10-canary.1",
            inputHash: "3".repeat(64),
            targets: {
              "win32-x64": {
                artifactId: "deps-333333333333",
                format: "tar.zst",
                url: `${feedUrl}/deps.tar.zst`,
                sha256: "3".repeat(64),
                size: 64,
              },
            },
          },
        },
      };
      if (mode === "compatible-with-shell-upgrade") {
        return {
          ...base,
          shell: {
            version: "0.2.10-canary.2",
            packages: {
              "win32-x64-archive": {
                file: archiveFile,
                url: archiveUrl,
                sha256: archiveSha,
                size: archiveBytes.length,
              },
            },
          },
        };
      }
      if (mode === "compatible-rolled-back") {
        return {
          ...base,
          shell: {
            version: "0.2.10-canary.1",
            packages: {
              "win32-x64-archive": {
                file: "Linger-0.2.10-canary.1-windows-x64-portable.zip",
                url: `${feedUrl}/download/desktop-v0.2.10-canary.1/Linger-0.2.10-canary.1-windows-x64-portable.zip`,
                sha256: "b".repeat(64),
                size: 128,
              },
            },
          },
        };
      }
      return base;
    };

    let currentMode = options.initialManifestMode;
    let currentRolloutPercent = 100;
    let failLegacyV2Manifest = false;
    let archiveDownloadRequests = 0;
    const legacyV2ManifestBytes = Buffer.from(
      JSON.stringify({
        schema: 2,
        version: "0.2.10-canary.2",
        packages: {
          "win32-x64-archive": {
            file: archiveFile,
            sha256: archiveSha,
            size: archiveBytes.length,
          },
        },
      }),
    );
    const legacyV2SigBytes = signBuf(legacyV2ManifestBytes);

    const mockFetch = async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.endsWith(".zip")) {
        archiveDownloadRequests += 1;
        return new Response("unexpected archive download", { status: 500 });
      }
      if (url === `${feedUrl}/channels/stable/app-manifest.json`) {
        const bytes = Buffer.from(
          JSON.stringify(makeManifestV3(currentMode, currentRolloutPercent)),
        );
        return new Response(new Uint8Array(bytes), { status: 200 });
      }
      if (url === `${feedUrl}/channels/stable/app-manifest.json.sig`) {
        const bytes = Buffer.from(
          JSON.stringify(makeManifestV3(currentMode, currentRolloutPercent)),
        );
        return new Response(new Uint8Array(signBuf(bytes)), { status: 200 });
      }
      if (
        currentMode === "compatible-without-shell-legacy-v2" &&
        (url === `${feedUrl}/latest/download/manifest.json` ||
          url === `${feedUrl}/channels/stable/manifest.json`)
      ) {
        if (failLegacyV2Manifest) {
          throw new Error("net::ERR_INTERNET_DISCONNECTED");
        }
        return new Response(new Uint8Array(legacyV2ManifestBytes), {
          status: 200,
        });
      }
      if (
        currentMode === "compatible-without-shell-legacy-v2" &&
        (url === `${feedUrl}/latest/download/manifest.json.sig` ||
          url === `${feedUrl}/channels/stable/manifest.json.sig`)
      ) {
        return new Response(new Uint8Array(legacyV2SigBytes), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const bus = new EventBus();
    const store = new BundleStoreModule({ home, target: "win32-x64" });
    const daemon = {
      ...stubModule("ComputerDaemon"),
      connection: () => "online",
      state: () => "ready",
      running: () => 0,
    };
    const bundleUpdaterRef: { current?: BundleUpdaterModule } = {};
    const updater = new UpdaterModule({
      version: "0.2.10-canary.1",
      platform: "win32",
      arch: "x64",
      install: {
        kind: "windows-setup",
        installDir,
        versionDir,
        layout: "versioned",
      },
      downloadDirectory: downloads,
      logDirectory: path.join(root, "logs"),
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      fetch: mockFetch,
      publicKey: publicPem,
      checkDelayMs: 60 * 60_000,
      cleanupDelayMs: 60 * 60_000,
      extract: async (_archive, dest) => {
        mkdirSync(path.join(dest, "resources", "computer"), {
          recursive: true,
        });
        mkdirSync(path.join(dest, "resources", "launcher"), {
          recursive: true,
        });
        writeFileSync(path.join(dest, "LingerX.exe"), "electron-v2");
        writeFileSync(
          path.join(dest, "resources", "launcher", "LingerX.exe"),
          "thin-launcher-v2",
        );
        writeFileSync(
          path.join(
            dest,
            "resources",
            "computer",
            "linger-computer-daemon.exe",
          ),
          "daemon-v2",
        );
        writeFileSync(path.join(dest, "resources", "app.asar"), "asar-v2");
      },
      isManagedByBundleUpdater: () =>
        bundleUpdaterRef.current?.shouldManageUpdates() ?? false,
    });
    const bundleUpdater = new BundleUpdaterModule({
      shellVersion: "0.2.10-canary.1",
      target: "win32-x64",
      enabled: true,
      isLocalMode: () => true,
      checkDelayMs: 60 * 60_000,
      fetch: mockFetch,
      publicKey: publicPem,
      onShellUpgradeRequired: async ({
        manifest,
        background,
        rawManifestBytes,
        signature,
      }) => {
        if (
          manifest.shell &&
          compareVersions(manifest.shell.version, "0.2.10-canary.1") > 0
        ) {
          await updater.applyVerifiedShell(manifest.shell, {
            background,
            ...(rawManifestBytes && signature
              ? {
                  signedManifest: {
                    manifestBase64: rawManifestBytes.toString("base64"),
                    signature,
                  },
                }
              : {}),
          });
          return { failed: updater.lastCheckFailed() };
        }
        await updater.check({ background });
        return { failed: updater.lastCheckFailed() };
      },
      onCompatibleManifest: ({
        channel,
        background,
        manifest,
        shellRetryAllowed,
        rawManifestBytes,
        signature,
      }) =>
        handleCompatibleManifestShellState({
          updater,
          shellVersion: "0.2.10-canary.1",
          channel,
          background,
          manifest,
          hasCustomV2Feed: true,
          shellRetryAllowed,
          ...(rawManifestBytes ? { rawManifestBytes } : {}),
          ...(signature ? { signature } : {}),
        }),
    });
    bundleUpdaterRef.current = bundleUpdater;

    const orchestrator = {
      ...stubModule("ReleaseOrchestrator"),
      state: () => ({ kind: "idle" as const }),
      applyStaged: vi.fn(async () => true),
      rollbackNotice: () => undefined,
      dismissRollbackNotice: vi.fn(),
      completedUpdate: () => undefined,
      dismissCompletedUpdate: vi.fn(),
      waitForStaging: vi.fn(async () => {}),
    };
    const send = vi.fn();
    const mainFrame = { origin: SERVER };
    const webContents = { send, mainFrame };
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
        daemon,
        { ...stubModule("Diagnostics"), save: vi.fn() } as never,
        {
          ...stubModule("WindowManager"),
          webContents: () => webContents,
          show: vi.fn(),
        } as never,
        stubModule("WorkspaceGrants"),
        store,
        bundleUpdater,
        updater,
        orchestrator,
        {
          ...stubModule("LocalServer"),
          ownsWindow: vi.fn(async () => true),
          servesWindow: vi.fn(async () => true),
          signInWithAccount: vi.fn(async () => {}),
          syncAccountEmail: vi.fn(async () => {}),
          syncAccountPassword: vi.fn(async () => {}),
        } as never,
        new DesktopIpcModule({
          defaultDisplayName: "Desk",
          shellVersion: "0.2.10-canary.1",
          isLocalMode: () => true,
          permissions: {
            permissions: {
              status: vi.fn(() => []),
              prompt: vi.fn(async () => []),
              openSettings: vi.fn(async () => []),
            },
            openExternal: vi.fn(async () => {}),
            relaunch: vi.fn(),
          },
          driverUpdater: {
            capabilities: vi.fn(() => ({
              platform: "win32" as const,
              nvidiaApp: "nvidia_app" as const,
              directInstallSupported: false,
            })),
            openNvidiaApp: vi.fn(async () => ({ ok: true as const })),
            openOfficialDownload: vi.fn(async () => ({ ok: true as const })),
            openGuide: vi.fn(async () => ({ ok: true as const })),
            installState: vi.fn(() => ({ phase: "idle" as const })),
            startInstall: vi.fn(async () => ({
              ok: false as const,
              reason: "unsupported" as const,
            })),
            clearInstallState: vi.fn(),
          },
          localModelsStorage: {
            openFolder: vi.fn(async () => ({ ok: true as const })),
            revealPath: vi.fn(async () => ({ ok: true as const })),
          },
          artifactFiles: {
            openWithDefaultApp: vi.fn(async () => ({
              ok: true as const,
              path: "",
              cached: false,
            })),
            downloadFile: vi.fn(async () => ({
              ok: true as const,
              path: "",
              sizeBytes: 0,
            })),
            revealInFolder: vi.fn(async () => ({
              ok: true as const,
              path: "",
              redownloaded: false,
            })),
            dispose: vi.fn(),
          },
          artifactFolders: {
            openFolder: vi.fn(async () => ({ ok: true as const, path: "" })),
            downloadZip: vi.fn(async () => ({ ok: true as const, path: "" })),
            revealZip: vi.fn(async () => ({
              ok: true as const,
              path: "",
              redownloaded: false,
            })),
            dispose: vi.fn(),
          },
          piPrewarmer: { prewarm: vi.fn() },
        }),
      ],
      {
        serverUrl: SERVER,
        updateChannel: "stable",
        updateFeedUrl: feedUrl,
        installId: "ipc-try-again-install",
        autoInstallUpdatesWhenIdle: false,
      },
      bus,
    );
    await host.start();
    const invoke = (channel: string) =>
      handlers.get(channel)!({
        sender: webContents,
        senderFrame: mainFrame,
      });
    return {
      host,
      store,
      updater,
      bundleUpdater,
      invoke,
      archivePath,
      getArchiveDownloadRequests: () => archiveDownloadRequests,
      setMode: (
        next:
          | "compatible-with-shell-upgrade"
          | "compatible-rolled-back"
          | "compatible-without-shell-legacy-v2",
      ) => {
        currentMode = next;
      },
      setRolloutPercent: (percent: number) => {
        currentRolloutPercent = percent;
      },
      setFailLegacyV2Manifest: (fail: boolean) => {
        failLegacyV2Manifest = fail;
      },
    };
  };

  it("routes UI IPC.updateCheck Try Again through BundleUpdater to 0-byte retained archive reuse on compatible feeds with newer manifest.shell", async () => {
    const f = await createRealTryAgainFixture({
      initialManifestMode: "compatible-with-shell-upgrade",
    });
    try {
      expect(await f.invoke(IPC.updateState)).toEqual({
        kind: "failed",
        error: "Windows update 0.2.10-canary.2 failed (locked)",
        phase: "install",
        errorCode: "locked",
        lockingApps: ["Windows PowerShell 5.1"],
        failedVersion: "0.2.10-canary.2",
      });
      expect(f.updater.retainedFailedWindowsVersion()).toBe("0.2.10-canary.2");

      // UI clicks Try Again -> IPC.updateCheck -> BundleUpdater -> handleCompatibleManifestShellState -> 0-byte reuse -> ready.
      await f.invoke(IPC.updateCheck);
      expect(f.getArchiveDownloadRequests()).toBe(0);
      expect(existsSync(f.archivePath)).toBe(true);
      expect(f.updater.retainedFailedWindowsVersion()).toBeUndefined();
      expect(await f.invoke(IPC.updateState)).toEqual({
        kind: "ready",
        version: "0.2.10-canary.2",
      });
    } finally {
      await f.host.stop("quit");
    }
  });

  it("clears stale banner on rolled-back compatible feed without discarding retained archive so a subsequent IPC.updateCheck still reuses 0 bytes", async () => {
    const f = await createRealTryAgainFixture({
      initialManifestMode: "compatible-rolled-back",
    });
    try {
      // 1. Feed is temporarily rolled back -> manual Try Again clears the
      //    stale locked banner to idle without discarding retained archive.
      await f.invoke(IPC.updateCheck);
      expect(await f.invoke(IPC.updateState)).toEqual({ kind: "idle" });
      expect(f.updater.retainedFailedWindowsVersion()).toBe("0.2.10-canary.2");
      expect(existsSync(f.archivePath)).toBe(true);

      // 2. Feed re-publishes 0.2.10-canary.2 -> next IPC.updateCheck still
      //    matches retained archive and stages ready with 0 bytes downloaded.
      f.setMode("compatible-with-shell-upgrade");
      await f.invoke(IPC.updateCheck);
      expect(f.getArchiveDownloadRequests()).toBe(0);
      expect(await f.invoke(IPC.updateState)).toEqual({
        kind: "ready",
        version: "0.2.10-canary.2",
      });
    } finally {
      await f.host.stop("quit");
    }
  });

  it("routes UI IPC.updateCheck Try Again to legacy manifest.json for 0-byte reuse when compatible app-manifest.json omits shell", async () => {
    const f = await createRealTryAgainFixture({
      initialManifestMode: "compatible-without-shell-legacy-v2",
    });
    try {
      await f.invoke(IPC.updateCheck);
      expect(f.getArchiveDownloadRequests()).toBe(0);
      expect(await f.invoke(IPC.updateState)).toEqual({
        kind: "ready",
        version: "0.2.10-canary.2",
      });
    } finally {
      await f.host.stop("quit");
    }
  });

  it("propagates delegated Shell retry network failures instead of masking them as idle on custom V2 feeds", async () => {
    const f = await createRealTryAgainFixture({
      initialManifestMode: "compatible-without-shell-legacy-v2",
    });
    try {
      f.setFailLegacyV2Manifest(true);
      await f.invoke(IPC.updateCheck);
      expect(f.bundleUpdater.lastCheckSucceeded()).toBe(false);
      expect(await f.invoke(IPC.updateState)).toMatchObject({
        kind: "failed",
        phase: "check",
        errorCode: "network",
      });
    } finally {
      await f.host.stop("quit");
    }
  });

  it("respects rollout kill-switch and BundleStore denylist on compatible-manifest Shell retries while preserving retained archive", async () => {
    const f = await createRealTryAgainFixture({
      initialManifestMode: "compatible-with-shell-upgrade",
    });
    try {
      // 1. Rollout paused at 0% -> Try Again must NOT stage the halted Shell;
      //    clears stale failure banner to idle while keeping retained archive.
      f.setRolloutPercent(0);
      await f.invoke(IPC.updateCheck);
      expect(await f.invoke(IPC.updateState)).toEqual({ kind: "idle" });
      expect(f.updater.retainedFailedWindowsVersion()).toBe("0.2.10-canary.2");
      expect(f.getArchiveDownloadRequests()).toBe(0);

      // 2. Denylisting the Shell version also blocks retry even at 100% rollout.
      f.setRolloutPercent(100);
      await f.store.addDenylist({
        appVersion: "0.2.10-canary.2",
        failedAt: "2026-12-26T00:00:00Z",
        stage: "healthcheck",
        reason: "boot failed",
      });
      await f.invoke(IPC.updateCheck);
      expect(await f.invoke(IPC.updateState)).toEqual({ kind: "idle" });
      expect(f.updater.retainedFailedWindowsVersion()).toBe("0.2.10-canary.2");
    } finally {
      await f.host.stop("quit");
    }
  });
});
