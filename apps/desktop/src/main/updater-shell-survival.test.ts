import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { AppLifecycle } from "./app-window.js";
import { CredentialStore } from "./computer-credential.js";
import {
  ComputerDaemonModule,
  DESKTOP_BRIDGE_PROTOCOL_VERSION,
  type DaemonChild,
} from "./computer-daemon.js";
import type { DesktopConfig } from "./config.js";
import { createCanSurviveShellRestart } from "./deferred-upgrade-wiring.js";
import { EventBus } from "./modules.js";
import { stubModule, tempDirectory, testHost } from "./test-support.js";
import {
  UpdaterModule,
  type UpdateState,
  type UpdaterOptions,
} from "./updater.js";

const RELEASES = "https://github.com/oldwinter/linger/releases";
const PACKAGE = Buffer.from("new app archive");

function writeValidMacApp(
  appDir: string,
  versionContent: string | Buffer,
): void {
  mkdirSync(path.join(appDir, "Contents", "MacOS"), { recursive: true });
  writeFileSync(
    path.join(appDir, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>LingerX</string>
</dict>
</plist>
`,
  );
  const bin = path.join(appDir, "Contents", "MacOS", "LingerX");
  writeFileSync(bin, "#!/bin/sh\necho lingerx\n", { mode: 0o755 });
  if (process.platform !== "win32") chmodSync(bin, 0o755);
  writeFileSync(path.join(appDir, "version"), versionContent);
}

const signedRelease = (
  version: string,
  extra: {
    requiresCleanRestart?: boolean;
    minCompatibleBridgeProtocol?: number;
    minCompatibleBackendVersion?: string;
  } = {},
) => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const file = `LingerX-${version}-macos-arm64.app.tar.gz`;
  const manifest = Buffer.from(
    JSON.stringify({
      schema: 2,
      version,
      ...(extra.requiresCleanRestart !== undefined
        ? { requiresCleanRestart: extra.requiresCleanRestart }
        : {}),
      ...(extra.minCompatibleBridgeProtocol !== undefined
        ? { minCompatibleBridgeProtocol: extra.minCompatibleBridgeProtocol }
        : {}),
      ...(extra.minCompatibleBackendVersion !== undefined
        ? { minCompatibleBackendVersion: extra.minCompatibleBackendVersion }
        : {}),
      packages: {
        "darwin-arm64": {
          file,
          sha256: createHash("sha256").update(PACKAGE).digest("hex"),
          size: PACKAGE.length,
        },
      },
    }),
  );
  const files: Record<string, Buffer> = {
    [`${RELEASES}/download/desktop-channel-stable/manifest.json`]: manifest,
    [`${RELEASES}/download/desktop-channel-stable/manifest.json.sig`]:
      Buffer.from(sign(null, manifest, privateKey).toString("base64")),
    [`${RELEASES}/download/v${version}/${file}`]: PACKAGE,
  };
  const requested: string[] = [];
  const fetch = (async (url: URL) => {
    requested.push(url.toString());
    const content = files[url.toString()];
    return content
      ? new Response(new Uint8Array(content))
      : new Response("missing", { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  return {
    fetch,
    files,
    requested,
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
};

const setup = async (
  feed: ReturnType<typeof signedRelease>,
  options: Partial<UpdaterOptions> = {},
  config: Partial<DesktopConfig> = {},
) => {
  const root = tempDirectory();
  const applications = path.join(root, "Applications");
  const bundle = path.join(applications, "LingerX.app");
  mkdirSync(bundle, { recursive: true });
  writeFileSync(path.join(bundle, "version"), "0.16.7");
  const downloads = path.join(root, "updates");
  const logs = path.join(root, "logs");
  let running = 0;
  let modelInvokes = 0;
  const restartCalls: Array<{ readonly cleanRestart?: boolean } | undefined> =
    [];
  const announced: UpdateState[] = [];
  const runtime = {
    ...stubModule("ComputerDaemon"),
    running: () => running,
    modelInvokes: () => modelInvokes,
  } as unknown as ComputerDaemonModule;
  const updater = new UpdaterModule({
    version: "0.16.7",
    platform: "darwin",
    arch: "arm64",
    install: { kind: "app-bundle", appBundle: bundle },
    downloadDirectory: downloads,
    logDirectory: logs,
    restart: async (opts) => {
      restartCalls.push(opts);
    },
    quit: async () => {},
    openExternal: async () => {},
    announce: (state) => announced.push(state),
    fetch: feed.fetch,
    publicKey: feed.publicKey,
    checkDelayMs: 60 * 60_000,
    idleDebounceMs: 0,
    downloadRetryDelayMs: 0,
    extract: async (archive, directory) => {
      const app = path.join(directory, "LingerX.app");
      writeValidMacApp(app, readFileSync(archive));
    },
    verifyMacAppSignature: async () => {},
    verifyWindowsAppSignature: async () => {},
    ...options,
  });
  const host = testHost([stubModule("Config"), runtime, updater], {
    autoInstallUpdatesWhenIdle: false,
    ...config,
  });
  await host.start();
  const setRunning = (n: number) => {
    running = n;
    host.ctx.bus.emit("runtime.activity", n);
  };
  const setModelInvokes = (n: number) => {
    modelInvokes = n;
    host.ctx.bus.emit("runtime.model_activity", n);
  };
  return {
    host,
    updater,
    bundle,
    setRunning,
    setModelInvokes,
    restarts: () => restartCalls.length,
    restartCalls,
  };
};

describe("UpdaterModule zero-interrupt Shell update survival & cleanup hold", () => {
  it("installs immediately without waiting, draining, or stopping tasks when canSurviveShellRestart is eligible", async () => {
    const feed = signedRelease("0.20.0");
    const enterDrain = vi.fn();
    const exitDrain = vi.fn();
    const stopTasks = vi.fn(async () => {});
    const canSurvive = vi.fn(() => ({ eligible: true as const }));
    const { updater, host, setRunning, setModelInvokes, restarts, bundle } =
      await setup(feed, {
        enterUpdateDrain: enterDrain,
        exitUpdateDrain: exitDrain,
        stopTasksBeforeUpdate: stopTasks,
        canSurviveShellRestart: canSurvive,
      });
    try {
      await updater.check();
      expect(updater.state()).toEqual({ kind: "ready", version: "0.20.0" });

      setRunning(2);
      setModelInvokes(1);

      await updater.install({ userInitiated: true });

      expect(canSurvive).toHaveBeenCalledOnce();
      expect(enterDrain).not.toHaveBeenCalled();
      expect(exitDrain).not.toHaveBeenCalled();
      expect(stopTasks).not.toHaveBeenCalled();
      expect(restarts()).toBe(1);
      expect(readFileSync(path.join(bundle, "version"), "utf8")).toBe(
        PACKAGE.toString("utf8"),
      );
    } finally {
      await host.stop("quit");
    }
  });

  it("fails closed to waiting with waitingReason when manifest requiresCleanRestart or survival check declines", async () => {
    // Case 1: manifest explicitly marks requiresCleanRestart: true.
    {
      const feed = signedRelease("0.21.0", { requiresCleanRestart: true });
      const stopTasks = vi.fn(async () => {});
      const canSurvive = vi.fn(() => ({ eligible: true as const }));
      const { updater, host, setRunning, restarts } = await setup(feed, {
        stopTasksBeforeUpdate: stopTasks,
        canSurviveShellRestart: canSurvive,
      });
      try {
        await updater.check();
        setRunning(1);

        await updater.install({ userInitiated: true });
        expect(updater.state()).toEqual({
          kind: "waiting",
          version: "0.21.0",
          waitingReason: "breaking_update",
        });
        expect(stopTasks).not.toHaveBeenCalled();
        expect(restarts()).toBe(0);
      } finally {
        await host.stop("quit");
      }
    }

    // Case 2: runtime not yet staged in safe directory -> unsafe_runtime_path.
    {
      const feed = signedRelease("0.22.0");
      const stopTasks = vi.fn(async () => {});
      const { updater, host, setRunning, restarts } = await setup(feed, {
        stopTasksBeforeUpdate: stopTasks,
        canSurviveShellRestart: () => ({
          eligible: false,
          reason: "unsafe_runtime_path",
        }),
      });
      try {
        await updater.check();
        setRunning(1);

        await updater.install({ userInitiated: true });
        expect(updater.state()).toEqual({
          kind: "waiting",
          version: "0.22.0",
          waitingReason: "unsafe_runtime_path",
        });
        expect(stopTasks).not.toHaveBeenCalled();
        expect(restarts()).toBe(0);
      } finally {
        await host.stop("quit");
      }
    }
  });

  it("defers removing .LingerX-old-* bundles while canCleanupReplacedBundles returns false and cleans on requestDeferredCleanup", async () => {
    const feed = signedRelease("0.23.0");
    let allowCleanup = false;
    const root = tempDirectory();
    const applications = path.join(root, "Applications");
    const bundle = path.join(applications, "LingerX.app");
    const downloads = path.join(root, "updates");
    const staleOld = path.join(applications, ".LingerX-old-12345");
    const staleOldInDownloads = path.join(downloads, ".LingerX-old-67890");
    mkdirSync(bundle, { recursive: true });
    mkdirSync(staleOld, { recursive: true });
    mkdirSync(staleOldInDownloads, { recursive: true });
    writeFileSync(path.join(bundle, "version"), "0.22.0");
    writeFileSync(path.join(staleOld, "marker"), "old-bundle");
    writeFileSync(
      path.join(staleOldInDownloads, "marker"),
      "old-bundle-in-downloads",
    );

    const runtime = {
      ...stubModule("ComputerDaemon"),
      running: () => 0,
      modelInvokes: () => 0,
    } as unknown as ComputerDaemonModule;
    const updater = new UpdaterModule({
      version: "0.22.0",
      platform: "darwin",
      arch: "arm64",
      install: { kind: "app-bundle", appBundle: bundle },
      downloadDirectory: downloads,
      logDirectory: path.join(root, "logs"),
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      announce: () => {},
      fetch: feed.fetch,
      publicKey: feed.publicKey,
      checkDelayMs: 60 * 60_000,
      cleanupDelayMs: 0,
      canCleanupReplacedBundles: () => allowCleanup,
    });
    const host = testHost([stubModule("Config"), runtime, updater], {
      autoInstallUpdatesWhenIdle: false,
    });
    await host.start();
    try {
      // Held during startup while old background services may still be active.
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(existsSync(staleOld)).toBe(true);
      expect(existsSync(staleOldInDownloads)).toBe(true);

      // Releasing the lease and requesting deferred cleanup removes both stale bundles.
      allowCleanup = true;
      updater.requestDeferredCleanup();
      await vi.waitFor(() => {
        expect(existsSync(staleOld)).toBe(false);
        expect(existsSync(staleOldInDownloads)).toBe(false);
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("defers Windows versioned legacy flat cleanup until canCleanupReplacedBundles allows post-boot GC and preserves unknown user files and rollback dir", async () => {
    const feed = signedRelease("0.23.0");
    let allowCleanup = false;
    const root = tempDirectory();
    const installDir = path.join(root, "LingerX");
    const activeDir = path.join(installDir, "app-0.22.0");
    const prevDir = path.join(installDir, "app-0.21.0");
    const oldestDir = path.join(installDir, "app-0.20.0");
    const downloads = path.join(root, "updates");
    const thinBytes = Buffer.from("thin-launcher-0.22.0");
    mkdirSync(path.join(activeDir, "resources", "launcher"), {
      recursive: true,
    });
    mkdirSync(prevDir, { recursive: true });
    mkdirSync(oldestDir, { recursive: true });
    writeFileSync(path.join(activeDir, "LingerX.exe"), "electron-0.22.0");
    writeFileSync(
      path.join(activeDir, "resources", "launcher", "LingerX.exe"),
      thinBytes,
    );
    writeFileSync(path.join(prevDir, "LingerX.exe"), "electron-0.21.0");
    writeFileSync(path.join(oldestDir, "LingerX.exe"), "electron-0.20.0");
    writeFileSync(path.join(installDir, "LingerX.exe"), thinBytes);
    writeFileSync(
      path.join(installDir, "current.json"),
      JSON.stringify({ schema: 1, version: "0.22.0", dir: "app-0.22.0" }),
    );
    writeFileSync(path.join(installDir, "ffmpeg.dll"), "legacy-dll");
    writeFileSync(path.join(installDir, "custom.dll"), "user-dll");
    writeFileSync(
      path.join(installDir, ".LingerX-legacy-exe-nsis.exe"),
      "legacy-flat-exe",
    );

    const runtime = {
      ...stubModule("ComputerDaemon"),
      running: () => 0,
      modelInvokes: () => 0,
    } as unknown as ComputerDaemonModule;
    const updater = new UpdaterModule({
      version: "0.22.0",
      platform: "win32",
      arch: "x64",
      install: {
        kind: "windows-setup",
        layout: "versioned",
        installDir,
        versionDir: activeDir,
      },
      downloadDirectory: downloads,
      logDirectory: path.join(root, "logs"),
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      announce: () => {},
      fetch: feed.fetch,
      publicKey: feed.publicKey,
      checkDelayMs: 60 * 60_000,
      cleanupDelayMs: 0,
      canCleanupReplacedBundles: () => allowCleanup,
      isCurrentVersionStartupVerified: () => allowCleanup,
    });
    const host = testHost([stubModule("Config"), runtime, updater], {
      autoInstallUpdatesWhenIdle: false,
    });
    await host.start();
    try {
      // ratchet-ok: negative-assertion settle window proving zero-delay cleanup timer stays gated
      await new Promise((resolve) => setTimeout(resolve, 40));
      // Before startup readiness clears canCleanupReplacedBundles, nothing is swept.
      expect(existsSync(path.join(installDir, "ffmpeg.dll"))).toBe(true);
      expect(
        existsSync(path.join(installDir, ".LingerX-legacy-exe-nsis.exe")),
      ).toBe(true);
      expect(existsSync(oldestDir)).toBe(true);

      // Once startup verifies healthy, only confirmed legacy files & 2+ older dirs are swept.
      allowCleanup = true;
      updater.requestDeferredCleanup();
      await vi.waitFor(() => {
        expect(existsSync(path.join(installDir, "ffmpeg.dll"))).toBe(false);
        expect(
          existsSync(path.join(installDir, ".LingerX-legacy-exe-nsis.exe")),
        ).toBe(false);
        expect(existsSync(oldestDir)).toBe(false);
      });
      expect(existsSync(path.join(installDir, "custom.dll"))).toBe(true);
      expect(existsSync(prevDir)).toBe(true);
      expect(existsSync(activeDir)).toBe(true);
    } finally {
      await host.stop("quit");
    }
  });

  it("refuses Windows post-boot GC beyond both idle and post-busy timers when initial-attach fell back or local-server startup failed (Finding 6)", async () => {
    const { createDesktopStartupHealthTracker } =
      await import("./windows-startup-verdict.js");
    const feed = signedRelease("0.23.0");
    const root = tempDirectory();
    const installDir = path.join(root, "LingerX");
    const activeDir = path.join(installDir, "app-0.22.0");
    const prevDir = path.join(installDir, "app-0.21.0");
    const downloads = path.join(root, "updates");
    const thinBytes = Buffer.from("thin-launcher-0.22.0");
    mkdirSync(path.join(activeDir, "resources", "launcher"), {
      recursive: true,
    });
    mkdirSync(prevDir, { recursive: true });
    writeFileSync(path.join(activeDir, "LingerX.exe"), "electron-0.22.0");
    writeFileSync(
      path.join(activeDir, "resources", "launcher", "LingerX.exe"),
      thinBytes,
    );
    writeFileSync(path.join(prevDir, "LingerX.exe"), "electron-0.21.0");
    writeFileSync(path.join(installDir, "LingerX.exe"), thinBytes);
    writeFileSync(
      path.join(installDir, "current.json"),
      JSON.stringify({ schema: 1, version: "0.22.0", dir: "app-0.22.0" }),
    );
    writeFileSync(path.join(installDir, "ffmpeg.dll"), "legacy-dll");
    writeFileSync(
      path.join(installDir, ".LingerX-legacy-exe-nsis.exe"),
      "genuine-flat-exe",
    );

    // Simulate managed local-server startup that failed (phase="failed") AND
    // initialAttachSettled=true from fallback without bridge_connected.
    let localPhase: "idle" | "preparing" | "ready" | "failed" = "failed";
    let daemonConnected = false;
    const tracker = createDesktopStartupHealthTracker({
      readConfig: () => ({
        appMode: "full",
        computerId: "comp-1",
        serverUrl: "http://127.0.0.1:3100",
        localServer: true,
        standaloneGatewaySetup: false,
      }),
      getLocalServerPhase: () => localPhase,
      isDaemonConnected: () => daemonConnected,
      isDaemonPendingBinaryRotation: () => false,
      isInitialAttachSettled: () => true,
      hasPendingDeferredUpgrade: () => false,
      isManagedLocalServer: () => true,
      isStandaloneGateway: () => false,
    });

    const runtime = {
      ...stubModule("ComputerDaemon"),
      running: () => 0,
      modelInvokes: () => 0,
    } as unknown as ComputerDaemonModule;
    const updater = new UpdaterModule({
      version: "0.22.0",
      platform: "win32",
      arch: "x64",
      install: {
        kind: "windows-setup",
        layout: "versioned",
        installDir,
        versionDir: activeDir,
      },
      downloadDirectory: downloads,
      logDirectory: path.join(root, "logs"),
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      announce: () => {},
      fetch: feed.fetch,
      publicKey: feed.publicKey,
      checkDelayMs: 60 * 60_000,
      cleanupDelayMs: 0,
      // Even though replaced-bundle lease gate is TRUE (initialAttachSettled=true,
      // no pending upgrade, no binary rotation), startupHealth is FALSE!
      canCleanupReplacedBundles: () => true,
      isCurrentVersionStartupVerified: () =>
        tracker.isCurrentVersionStartupVerified(),
    });
    const bus = new EventBus();
    const host = testHost(
      [stubModule("Config"), runtime, updater],
      { autoInstallUpdatesWhenIdle: false },
      bus,
    );
    tracker.attachBus(bus, () => updater.requestDeferredCleanup());
    await host.start();
    try {
      // Trigger BOTH the initial cleanup timer AND the post-busy local-server
      // timer (local-server.busy -> false) while startup is failed.
      bus.emit("local-server.busy", true);
      bus.emit("local-server.busy", false);
      // ratchet-ok: negative-assertion settle window proving unverified startup blocks post-busy GC
      await new Promise((resolve) => setTimeout(resolve, 60));

      // Original flat exe and legacy files MUST survive untouched!
      expect(tracker.isCurrentVersionStartupVerified()).toBe(false);
      expect(
        existsSync(path.join(installDir, ".LingerX-legacy-exe-nsis.exe")),
      ).toBe(true);
      expect(existsSync(path.join(installDir, "ffmpeg.dll"))).toBe(true);
      expect(existsSync(prevDir)).toBe(true);

      // Even if local server becomes ready, without positive daemon bridge
      // connection startup still remains unverified.
      localPhase = "ready";
      bus.emit("local-server.changed");
      // ratchet-ok: negative-assertion settle window proving ready local-server without daemon bridge stays gated
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(tracker.isCurrentVersionStartupVerified()).toBe(false);
      expect(
        existsSync(path.join(installDir, ".LingerX-legacy-exe-nsis.exe")),
      ).toBe(true);

      // Once the daemon bridge genuinely connects AND local server is ready,
      // startup verifies positive and deferred post-boot GC proceeds cleanly.
      daemonConnected = true;
      bus.emit("computer.bridge_connected");
      await vi.waitFor(() => {
        expect(tracker.isCurrentVersionStartupVerified()).toBe(true);
        expect(
          existsSync(path.join(installDir, ".LingerX-legacy-exe-nsis.exe")),
        ).toBe(false);
        expect(existsSync(path.join(installDir, "ffmpeg.dll"))).toBe(false);
      });
      expect(existsSync(prevDir)).toBe(true);
      expect(existsSync(activeDir)).toBe(true);
    } finally {
      await host.stop("quit");
    }
  });

  it("passes cleanRestart: true to restart() when requiresCleanRestart or survival check declines even after tasks become idle (P1-3)", async () => {
    const feed = signedRelease("0.24.0", { requiresCleanRestart: true });
    const { updater, host, setRunning, restartCalls } = await setup(feed, {
      canSurviveShellRestart: () => ({ eligible: true }),
    });
    try {
      await updater.check();
      setRunning(1);
      await updater.install({ userInitiated: true });
      expect(updater.state()).toMatchObject({
        kind: "waiting",
        waitingReason: "breaking_update",
      });
      expect(restartCalls).toEqual([]);

      // Tasks become idle -> installs and requests cleanRestart (no daemon detach).
      setRunning(0);
      await vi.waitFor(() => expect(restartCalls).toHaveLength(1));
      expect(restartCalls[0]).toEqual({ cleanRestart: true });
    } finally {
      await host.stop("quit");
    }

    // Ineligible survival (e.g. unsafe_runtime_path) also forces cleanRestart when idle.
    const feed2 = signedRelease("0.24.1");
    const setup2 = await setup(feed2, {
      canSurviveShellRestart: () => ({
        eligible: false,
        reason: "unsafe_runtime_path",
      }),
    });
    try {
      await setup2.updater.check();
      await setup2.updater.install({ userInitiated: true });
      expect(setup2.restartCalls).toEqual([{ cleanRestart: true }]);
    } finally {
      await setup2.host.stop("quit");
    }
  });

  it("invokes onCleanupReplacedBundlesAllowed only when replaced-bundle cleanup is permitted (P2-3)", async () => {
    const feed = signedRelease("0.25.0");
    let allowCleanup = false;
    const onCleanupAllowed = vi.fn();
    const { updater, host } = await setup(feed, {
      cleanupDelayMs: 0,
      canCleanupReplacedBundles: () => allowCleanup,
      onCleanupReplacedBundlesAllowed: onCleanupAllowed,
    });
    try {
      await new Promise((r) => setTimeout(r, 30));
      expect(onCleanupAllowed).not.toHaveBeenCalled();

      allowCleanup = true;
      updater.requestDeferredCleanup();
      await vi.waitFor(() => expect(onCleanupAllowed).toHaveBeenCalledTimes(1));
    } finally {
      await host.stop("quit");
    }
  });

  it("checks canSurviveShellRestart when autoInstallUpdatesWhenIdle is enabled on an already-ready update (P2-4)", async () => {
    const feed = signedRelease("0.26.0");
    const canSurvive = vi.fn(() => ({
      eligible: false as const,
      reason: "unsafe_runtime_path" as const,
    }));
    const { updater, host, setRunning } = await setup(feed, {
      canSurviveShellRestart: canSurvive,
    });
    try {
      await updater.check();
      expect(updater.state()).toEqual({ kind: "ready", version: "0.26.0" });
      setRunning(1);

      updater.onAutoInstallPreferenceChanged(true);
      await vi.waitFor(() =>
        expect(updater.state()).toEqual({
          kind: "waiting",
          version: "0.26.0",
          waitingReason: "unsafe_runtime_path",
        }),
      );
      expect(canSurvive).toHaveBeenCalledOnce();
    } finally {
      await host.stop("quit");
    }
  });

  it("passes cleanRestart: true to quit() for Windows updates only when survival is ineligible or clean restart is required (Phase 1B)", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const setupFile = "LingerX-0.27.0-x64-setup.exe";
    const makeWinFeed = (extra: { requiresCleanRestart?: boolean } = {}) => {
      const manifest = Buffer.from(
        JSON.stringify({
          schema: 2,
          version: "0.27.0",
          ...(extra.requiresCleanRestart ? { requiresCleanRestart: true } : {}),
          packages: {
            "win32-x64": {
              file: setupFile,
              sha256: createHash("sha256").update(PACKAGE).digest("hex"),
              size: PACKAGE.length,
            },
          },
        }),
      );
      const files: Record<string, Buffer> = {
        [`${RELEASES}/download/desktop-channel-stable/manifest.json`]: manifest,
        [`${RELEASES}/download/desktop-channel-stable/manifest.json.sig`]:
          Buffer.from(sign(null, manifest, privateKey).toString("base64")),
        [`${RELEASES}/download/v0.27.0/${setupFile}`]: PACKAGE,
      };
      return {
        fetch: (async (url: URL) => {
          const content = files[url.toString()];
          return content
            ? new Response(new Uint8Array(content))
            : new Response("missing", { status: 404 });
        }) as unknown as typeof globalThis.fetch,
        publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      };
    };
    const fakeSpawn = (() => {
      const child = Object.assign(new EventTarget(), {
        once: (event: string, fn: () => void) => {
          if (event === "spawn") queueMicrotask(fn);
        },
        unref: () => {},
      });
      return child;
    }) as never;

    // 1) Eligible hot survival on Windows calls quit() without cleanRestart -> daemon detaches.
    {
      const quitCalls: Array<{ readonly cleanRestart?: boolean } | undefined> =
        [];
      const winFeed = makeWinFeed();
      const { updater, host, setRunning } = await setup(
        { ...winFeed, files: {}, requested: [] },
        {
          platform: "win32",
          arch: "x64",
          install: { kind: "windows-setup" },
          spawn: fakeSpawn,
          canSurviveShellRestart: () => ({ eligible: true }),
          quit: async (opts) => {
            quitCalls.push(opts);
          },
        },
      );
      try {
        await updater.check();
        setRunning(2);
        await updater.install({ userInitiated: true });
        expect(quitCalls).toEqual([undefined]);
      } finally {
        await host.stop("quit");
      }
    }

    // 2) requiresCleanRestart on Windows waits for idle, then calls quit({ cleanRestart: true }).
    {
      const quitCalls: Array<{ readonly cleanRestart?: boolean } | undefined> =
        [];
      const winFeed = makeWinFeed({ requiresCleanRestart: true });
      const { updater, host, setRunning } = await setup(
        { ...winFeed, files: {}, requested: [] },
        {
          platform: "win32",
          arch: "x64",
          install: { kind: "windows-setup" },
          spawn: fakeSpawn,
          canSurviveShellRestart: () => ({ eligible: true }),
          quit: async (opts) => {
            quitCalls.push(opts);
          },
        },
      );
      try {
        await updater.check();
        setRunning(1);
        await updater.install({ userInitiated: true });
        expect(updater.state()).toMatchObject({
          kind: "waiting",
          waitingReason: "breaking_update",
        });
        setRunning(0);
        await vi.waitFor(() => expect(quitCalls).toHaveLength(1));
        expect(quitCalls[0]).toEqual({ cleanRestart: true });
      } finally {
        await host.stop("quit");
      }
    }

    // 3) AppLifecycle.requestUpdateQuit honors detachDaemon option.
    const quitFn = vi.fn();
    const lcDetach = new AppLifecycle({ quit: quitFn });
    lcDetach.requestUpdateQuit();
    expect(lcDetach.shouldDetachDaemonOnUpdate()).toBe(true);
    expect(lcDetach.beginQuit()).toBe("update");

    const lcClean = new AppLifecycle({ quit: quitFn });
    lcClean.requestUpdateQuit({ detachDaemon: false });
    expect(lcClean.shouldDetachDaemonOnUpdate()).toBe(false);
    expect(lcClean.beginQuit()).toBe("update");

    // 4) P1-1: windows-setup calls prepareQuit BEFORE spawning setup.exe so a
    // racing setup.exe --quit --keep-services cannot bypass cleanRestart or
    // accidentally tear down a hot-survival daemon; spawn failure resets it.
    for (const cleanRestart of [true, false]) {
      const lc = new AppLifecycle({ quit: vi.fn() });
      const events: string[] = [];
      const winFeed = makeWinFeed(
        cleanRestart ? { requiresCleanRestart: true } : {},
      );
      const racingSpawn = (() => {
        events.push(`spawn:detach=${String(lc.shouldDetachDaemonOnUpdate())}`);
        // Simulate setup.exe immediately signaling the running instance.
        lc.handleSecondInstance(["LingerX.exe", "--quit", "--keep-services"]);
        events.push(
          `after-race:detach=${String(lc.shouldDetachDaemonOnUpdate())}`,
        );
        const child = Object.assign(new EventTarget(), {
          once: (event: string, fn: () => void) => {
            if (event === "spawn") queueMicrotask(fn);
          },
          unref: () => {},
        });
        return child;
      }) as never;
      const { updater, host } = await setup(
        { ...winFeed, files: {}, requested: [] },
        {
          platform: "win32",
          arch: "x64",
          install: { kind: "windows-setup" },
          spawn: racingSpawn,
          canSurviveShellRestart: () => ({ eligible: true }),
          prepareQuit: (opts) => {
            events.push(`prepareQuit:${JSON.stringify(opts ?? {})}`);
            if (opts?.reset) lc.cancelPreparedUpdateQuit();
            else lc.prepareUpdateQuit({ detachDaemon: !opts?.cleanRestart });
          },
          quit: async (opts) => {
            events.push(`quit:${JSON.stringify(opts ?? {})}`);
            lc.requestUpdateQuit(
              opts?.cleanRestart ? { detachDaemon: false } : undefined,
            );
          },
        },
      );
      try {
        await updater.check();
        await updater.install({ userInitiated: true });
        expect(events[0]).toBe(
          cleanRestart ? 'prepareQuit:{"cleanRestart":true}' : "prepareQuit:{}",
        );
        expect(events[1]).toBe(`spawn:detach=${String(!cleanRestart)}`);
        expect(events[2]).toBe(`after-race:detach=${String(!cleanRestart)}`);
        expect(lc.shouldDetachDaemonOnUpdate()).toBe(!cleanRestart);
      } finally {
        await host.stop("quit");
      }
    }

    // 5) P1-1: setup.exe spawn failure triggers prepareQuit({ reset: true }).
    {
      const lc = new AppLifecycle({ quit: vi.fn() });
      const prepareCalls: Array<
        | { readonly cleanRestart?: boolean; readonly reset?: boolean }
        | undefined
      > = [];
      const winFeed = makeWinFeed({ requiresCleanRestart: true });
      const failingSpawn = (() => {
        const child = Object.assign(new EventTarget(), {
          once: (event: string, fn: (err?: Error) => void) => {
            if (event === "error")
              queueMicrotask(() => fn(new Error("EACCES")));
          },
          unref: () => {},
        });
        return child;
      }) as never;
      const { updater, host } = await setup(
        { ...winFeed, files: {}, requested: [] },
        {
          platform: "win32",
          arch: "x64",
          install: { kind: "windows-setup" },
          spawn: failingSpawn,
          canSurviveShellRestart: () => ({ eligible: true }),
          prepareQuit: (opts) => {
            prepareCalls.push(opts);
            if (opts?.reset) lc.cancelPreparedUpdateQuit();
            else lc.prepareUpdateQuit({ detachDaemon: !opts?.cleanRestart });
          },
        },
      );
      try {
        await updater.check();
        await updater.install({ userInitiated: true });
        expect(prepareCalls).toEqual([{ cleanRestart: true }, { reset: true }]);
        expect(lc.shouldDetachDaemonOnUpdate()).toBe(true);
      } finally {
        await host.stop("quit");
      }
    }
  });

  it("defers a non-forced clean_restart_update back to waiting when enterUpdateDrainConfirmed reports racing active work", async () => {
    const feed = signedRelease("0.26.0", { requiresCleanRestart: true });
    let drainAttempts = 0;
    let racingOps = 1;
    const exitDrain = vi.fn();
    const enterDrainConfirmed = vi.fn(async () => {
      drainAttempts += 1;
      return {
        activeOperations: racingOps,
        activeModelInvokes: 0,
      };
    });
    const { updater, host, setRunning, restartCalls, bundle } = await setup(
      feed,
      {
        canSurviveShellRestart: () => ({ eligible: true }),
        enterUpdateDrainConfirmed: enterDrainConfirmed,
        exitUpdateDrain: exitDrain,
        idleDebounceMs: 10,
      },
    );
    try {
      await updater.check();
      expect(updater.state()).toEqual({ kind: "ready", version: "0.26.0" });

      // Simulate cached daemon counter lagging at 0 while a background_routine
      // already started on the Go Daemon before drain_enter arrived.
      await updater.install({ userInitiated: true });

      expect(enterDrainConfirmed).toHaveBeenCalledWith("update_install");
      expect(exitDrain).toHaveBeenCalled();
      expect(restartCalls).toEqual([]);
      expect(updater.state()).toMatchObject({
        kind: "waiting",
        version: "0.26.0",
        waitingReason: "breaking_update",
      });
      // App bundle must NOT be swapped while active work is still running.
      expect(readFileSync(path.join(bundle, "version"), "utf8")).toBe("0.16.7");

      // Once the racing operation clears, the retry confirms drain idle and
      // proceeds with cleanRestart: true.
      racingOps = 0;
      setRunning(0);
      await vi.waitFor(() => expect(restartCalls).toHaveLength(1));
      expect(drainAttempts).toBeGreaterThanOrEqual(2);
      expect(restartCalls[0]).toEqual({ cleanRestart: true });
      expect(readFileSync(path.join(bundle, "version"), "utf8")).toBe(
        PACKAGE.toString("utf8"),
      );
    } finally {
      await host.stop("quit");
    }
  });

  it("defers active-work updates with desktop_owned_runtime_proxy and restarts cleanly once idle", async () => {
    // 1. Busy manual install defers with desktop_owned_runtime_proxy, then restarts cleanly on drain.
    {
      const feed = signedRelease("0.28.0");
      const stopTasks = vi.fn(async () => {});
      const { updater, host, setRunning, restartCalls, bundle } = await setup(
        feed,
        {
          stopTasksBeforeUpdate: stopTasks,
          canSurviveShellRestart: () => ({
            eligible: false,
            reason: "desktop_owned_runtime_proxy",
          }),
        },
      );
      try {
        await updater.check();
        setRunning(1);

        await updater.install({ userInitiated: true });
        expect(updater.state()).toEqual({
          kind: "waiting",
          version: "0.28.0",
          waitingReason: "desktop_owned_runtime_proxy",
        });
        expect(stopTasks).not.toHaveBeenCalled();
        expect(restartCalls).toEqual([]);
        expect(readFileSync(path.join(bundle, "version"), "utf8")).toBe(
          "0.16.7",
        );

        // Once active work drains, installs with cleanRestart: true.
        setRunning(0);
        await vi.waitFor(() => expect(restartCalls).toHaveLength(1));
        expect(restartCalls[0]).toEqual({ cleanRestart: true });
        expect(readFileSync(path.join(bundle, "version"), "utf8")).toBe(
          PACKAGE.toString("utf8"),
        );
      } finally {
        await host.stop("quit");
      }
    }

    // 2. Idle manual and auto-install still proceed immediately when desktop-owned proxy is active.
    for (const autoInstall of [false, true]) {
      const feed = signedRelease(autoInstall ? "0.28.2" : "0.28.1");
      const { updater, host, restartCalls, bundle } = await setup(
        feed,
        {
          canSurviveShellRestart: () => ({
            eligible: false,
            reason: "desktop_owned_runtime_proxy",
          }),
        },
        { autoInstallUpdatesWhenIdle: autoInstall },
      );
      try {
        await updater.check();
        if (!autoInstall) {
          await updater.install({ userInitiated: true });
        }
        await vi.waitFor(() => expect(restartCalls).toHaveLength(1));
        expect(restartCalls[0]).toEqual({ cleanRestart: true });
        expect(readFileSync(path.join(bundle, "version"), "utf8")).toBe(
          PACKAGE.toString("utf8"),
        );
      } finally {
        await host.stop("quit");
      }
    }
  });

  it("re-checks canSurviveShellRestart after isVoiceIdle during wait and vetoes install when a desktop-owned proxy opens mid-wait", async () => {
    const feed = signedRelease("0.29.0");
    let proxyActive = false;
    let resolveVoiceIdle!: (idle: boolean) => void;
    let voiceChecks = 0;
    const { updater, host, setRunning, restartCalls, bundle } = await setup(
      feed,
      {
        idleDebounceMs: 10,
        isVoiceIdle: () => {
          voiceChecks += 1;
          if (voiceChecks === 1) {
            return new Promise<boolean>((resolve) => {
              resolveVoiceIdle = resolve;
            });
          }
          return true;
        },
        canSurviveShellRestart: () =>
          proxyActive
            ? {
                eligible: false,
                reason: "desktop_owned_runtime_proxy",
              }
            : { eligible: true },
      },
      { autoInstallUpdatesWhenIdle: true },
    );
    try {
      setRunning(1);
      await updater.check();

      // Auto-install initially assessed eligible (survive_active_work=true) and
      // entered the debounce wait; wait until isVoiceIdle() is in flight.
      await vi.waitFor(() => expect(voiceChecks).toBe(1));

      // Desktop opens a loopback proxy while isVoiceIdle() is pending.
      proxyActive = true;
      resolveVoiceIdle(true);

      // Final pre-install survival re-check vetoes shell-restart survival.
      await vi.waitFor(() =>
        expect(updater.state()).toEqual({
          kind: "waiting",
          version: "0.29.0",
          waitingReason: "desktop_owned_runtime_proxy",
        }),
      );
      expect(restartCalls).toEqual([]);
      expect(readFileSync(path.join(bundle, "version"), "utf8")).toBe("0.16.7");

      // Once active work drains, cleanRestart proceeds safely.
      setRunning(0);
      await vi.waitFor(() => expect(restartCalls).toHaveLength(1));
      expect(restartCalls[0]).toEqual({ cleanRestart: true });
      expect(readFileSync(path.join(bundle, "version"), "utf8")).toBe(
        PACKAGE.toString("utf8"),
      );
    } finally {
      await host.stop("quit");
    }
  });

  it("preserves shell-restart survival on global-DIRECT daemon and fails closed once live proxy activates until idle", async () => {
    const runWithRealDaemon = async (initialProxy: string) => {
      const root = tempDirectory();
      const applications = path.join(root, "Applications");
      const bundle = path.join(applications, "LingerX.app");
      mkdirSync(bundle, { recursive: true });
      writeFileSync(path.join(bundle, "version"), "0.16.7");
      const computerDir = path.join(root, "computer");
      const credentials = new CredentialStore(
        path.join(root, "credential.json"),
      );
      credentials.write({
        computerId: "computer-survival-1",
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
        token: "sr1.test-survival-token-0123456789abcdef",
      });
      let proxyResult = initialProxy;
      const lines: Array<(line: string) => void> = [];
      const processExits: Array<(code: number | null) => void> = [];
      let childReady = false;
      const fakeChild: DaemonChild = {
        pid: 88001,
        mode: "socket",
        onExit: () => {},
        onProcessExit: (fn) => processExits.push(fn),
        onLine: (fn) => lines.push(fn),
        write: () => {},
        stop: () => {
          for (const fn of processExits.splice(0)) fn(0);
        },
        kill: () => {
          for (const fn of processExits.splice(0)) fn(null);
        },
        detach: async () => {},
      };
      const daemon = new ComputerDaemonModule({
        spawn: () => {
          childReady = true;
          return fakeChild;
        },
        attachSocket: async () => undefined,
        detachedSocket: true,
        credentials,
        directory: computerDir,
        platform: "darwin",
        env: { HOME: root },
        resolveProxy: async () => proxyResult,
        runtimeProxyWatchIntervalMs: 0,
      });
      const restartCalls: Array<
        { readonly cleanRestart?: boolean } | undefined
      > = [];
      const feed = signedRelease("0.30.0");
      const updater = new UpdaterModule({
        version: "0.16.7",
        platform: "darwin",
        arch: "arm64",
        install: { kind: "app-bundle", appBundle: bundle },
        downloadDirectory: path.join(root, "updates"),
        logDirectory: path.join(root, "logs"),
        restart: async (opts) => {
          restartCalls.push(opts);
        },
        quit: async () => {},
        openExternal: async () => {},
        announce: () => {},
        fetch: feed.fetch,
        publicKey: feed.publicKey,
        checkDelayMs: 60 * 60_000,
        idleDebounceMs: 0,
        downloadRetryDelayMs: 0,
        extract: async (archive, directory) => {
          writeValidMacApp(
            path.join(directory, "LingerX.app"),
            readFileSync(archive),
          );
        },
        verifyMacAppSignature: async () => {},
        canSurviveShellRestart: createCanSurviveShellRestart({
          platform: "darwin",
          shellVersion: "0.16.7",
          installBundleRoots: [],
          getDaemon: () => daemon,
          getBundleStore: () => undefined,
        }),
      });
      const host = testHost(
        [stubModule("Config"), stubModule("WorkspaceGrants"), daemon, updater],
        {
          computerId: "computer-survival-1",
          tenantId: "tenant-1",
          autoInstallUpdatesWhenIdle: false,
        },
      );
      await host.start();
      await vi.waitFor(() => expect(childReady).toBe(true));
      const emitStatus = (activeOperations: number) => {
        const frame = JSON.stringify({
          type: "status",
          computer_id: "computer-survival-1",
          gateway_state: "connected",
          active_operations: activeOperations,
          pid: 88001,
          bridge_protocol_version: DESKTOP_BRIDGE_PROTOCOL_VERSION,
        });
        for (const fn of lines) fn(frame);
      };
      return {
        host,
        daemon,
        updater,
        restartCalls,
        emitStatus,
        setProxy: (next: string) => {
          proxyResult = next;
        },
      };
    };

    // Case 1: Global-DIRECT with active work -> shell-restart survival proceeds immediately without cleanRestart.
    {
      const env = await runWithRealDaemon("DIRECT");
      try {
        env.emitStatus(1);
        await env.updater.check();
        await env.updater.install({ userInitiated: true });
        expect(env.daemon.hasDesktopOwnedRuntimeProxy()).toBe(false);
        expect(env.restartCalls).toEqual([undefined]);
      } finally {
        await env.host.stop("quit");
      }
    }

    // Case 2: Starts DIRECT, live proxy turns on -> defers with desktop_owned_runtime_proxy, installs cleanly at idle.
    {
      const env = await runWithRealDaemon("DIRECT");
      try {
        env.emitStatus(1);
        await env.updater.check();
        env.setProxy("PROXY 127.0.0.1:7890");
        await env.updater.install({ userInitiated: true });
        expect(env.daemon.hasDesktopOwnedRuntimeProxy()).toBe(true);
        expect(env.updater.state()).toEqual({
          kind: "waiting",
          version: "0.30.0",
          waitingReason: "desktop_owned_runtime_proxy",
        });
        expect(env.restartCalls).toEqual([]);

        env.emitStatus(0);
        await vi.waitFor(() => expect(env.restartCalls).toHaveLength(1));
        expect(env.restartCalls[0]).toEqual({ cleanRestart: true });
      } finally {
        await env.host.stop("quit");
      }
    }
  });
});
