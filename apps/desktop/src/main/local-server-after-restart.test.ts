import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { zstdCompressSync } from "node:zlib";

import { requestBodyText, requestUrlText } from "@linger/service-kit";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NODE_RUNTIME_VERSION } from "../../../../scripts/local-computer-node-distributions.mjs";
import { rename } from "node:fs/promises";
import {
  atomicPrivate,
  composeProject,
  privateDirectory,
} from "@linger/local-installation/instance";
import { writeStopCompletion } from "@linger/local-installation/stop-completion";
import { REGION_SCHEMA, regionFile } from "@linger/local-installation/region";

import { CredentialStore } from "./computer-credential.js";
import {
  ComputerDaemonModule,
  DAEMON_STOP_TASKS_SHUTDOWN_REASON,
  type DaemonChild,
} from "./computer-daemon.js";
import { EnrollmentModule } from "./enrollment.js";
import {
  DEFAULT_QUIT_SHUTDOWN_BUDGETS,
  createQuitGuard,
} from "./quit-guard.js";
import {
  LOCAL_INSTANCE,
  LocalServerModule,
  resolveQuitStopRuntime,
  windowsQuitStopAppDir,
  type LocalServerOptions,
} from "./local-server.js";
import { tarCommand } from "@linger/local-installation/archive";
import * as fsRetry from "@linger/local-installation/fs-retry";
import {
  ensureLocalmodelsTool,
  localmodelsStateDirectory,
} from "@linger/local-installation/localmodels-tool";
import * as nativeProcess from "@linger/local-installation/native-process";
import * as teamhubBinaries from "@linger/local-installation/teamhub-binaries";
import * as verifiedStamps from "@linger/local-installation/verified-stamps";
import { EventBus, type ModuleContext } from "./modules.js";
import {
  fixtureNode,
  silentLog,
  stubModule,
  tempDirectory,
  testHost,
  waitForInstaller,
} from "./test-support.js";

// These tests unpack source archives with real tar and run the installer stub
// in real subprocesses, which can exceed 1s under CI load on any host (and
// take longer on Windows).
import {
  isWindowsHost,
  fakeClock,
  restoreActiveFakeClock,
  restoreSpyIfCurrent,
  FAKE_INSTALLER,
  sourceArchive,
  unpackedSource,
  legacyInstance,
  instanceProject,
  installerApi,
  TEAMHUB,
  APP_VERSION,
  KEY,
  fixture,
  installerArgs,
  withCheckout,
  checkout,
} from "./local-server.test.helpers.js";

vi.setConfig({ testTimeout: isWindowsHost ? 20_000 : 15_000 });

afterEach(() => {
  // A timeout can leave a test waiting on a deferred promise. Restore spies
  // and fake timers before retries capture them as originals. Late finally
  // blocks must only restore their own spies and clocks, never those of a
  // new attempt.
  vi.restoreAllMocks();
  restoreActiveFakeClock();
});

describe("LocalServerModule after a restart", () => {
  // This computer connected to the installed server, so setup finished.
  const enrolled = {
    serverUrl: "http://localhost:3000",
    computerId: "cmp_1",
  };
  const record = (home: string) => {
    mkdirSync(path.join(home, "desktop"), { recursive: true });
    writeFileSync(
      path.join(home, "desktop", "local-server.json"),
      JSON.stringify({ repo: "/source", origin: "http://localhost:3000" }),
    );
  };

  it("starts the installed services again for the local server", async () => {
    const f = fixture({}, enrolled, record);
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(f.setServer).toHaveBeenCalledWith(
      "http://localhost:3000",
      "http://localhost:3000",
      { reason: "resume_ready" },
    );
    // The services were down, so the window waited on the starting page.
    expect(f.showStarting).toHaveBeenCalledOnce();
    expect(f.showStartFailed).not.toHaveBeenCalled();
    const args = JSON.parse(
      readFileSync(path.join(f.home, "installer", "args.json"), "utf8"),
    ) as string[];
    expect(args).toEqual(
      expect.arrayContaining(["--resume", "--source-repo", "/source"]),
    );
    expect(args[args.indexOf("--instance") + 1]).toBe(LOCAL_INSTANCE);
    expect(f.signIn).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("logs the runtime lookup timings a resume outcome carries", async () => {
    const f = fixture({}, enrolled, (home) => {
      record(home);
      writeFileSync(
        path.join(home, "resume-timings.json"),
        JSON.stringify({
          config: 1,
          runtime: 2,
          localModels: 3,
          tool: 4,
          total: 10,
        }),
      );
    });
    const info = vi.spyOn(silentLog, "info");
    try {
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      expect(info).toHaveBeenCalledWith(
        "local_server.installer_runtime_timings",
        {
          instance: LOCAL_INSTANCE,
          config_ms: 1,
          runtime_ms: 2,
          local_models_ms: 3,
          tool_ms: 4,
          total_ms: 10,
        },
      );
      await f.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
    }
  });

  it("ignores malformed runtime lookup timings in a resume outcome", async () => {
    const f = fixture({}, enrolled, (home) => {
      record(home);
      writeFileSync(
        path.join(home, "resume-timings.json"),
        JSON.stringify({
          config: "1",
          runtime: 2,
          localModels: 3,
          tool: 4,
          total: 10,
        }),
      );
    });
    const info = vi.spyOn(silentLog, "info");
    try {
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      expect(info).not.toHaveBeenCalledWith(
        "local_server.installer_runtime_timings",
        expect.anything(),
      );
      await f.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
    }
  });

  it("follows the origin the installer moved the services to", async () => {
    const f = fixture({}, enrolled, (home) => {
      record(home);
      writeFileSync(path.join(home, "resume-origin"), "http://localhost:3001");
    });
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    // The same server at a new origin: the window follows it as a move,
    // which keeps this computer's enrollment.
    expect(f.setServer).toHaveBeenCalledWith(
      "http://localhost:3001",
      "http://localhost:3000",
      { reason: "resume_ready" },
    );
    expect(f.unenroll).not.toHaveBeenCalled();
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toMatchObject({ repo: "/source", origin: "http://localhost:3001" });
    expect(f.module.status()).toMatchObject({
      origin: "http://localhost:3001",
    });
    await f.host.stop("quit");
  });

  it("syncs the local Runner Gateway URL when node-services moved to a new port on resume", async () => {
    // Owner-only, as loadInstance requires; plain writes on Windows inherit
    // the folder's shared DACL.
    const writeDesktopInstance = async (
      home: string,
      webPort: number,
      nodeServicesPort: number,
    ) => {
      const instanceRoot = path.join(home, "instances", LOCAL_INSTANCE);
      await privateDirectory(instanceRoot);
      await atomicPrivate(
        path.join(instanceRoot, "instance.json"),
        JSON.stringify({
          schemaVersion: 1,
          name: LOCAL_INSTANCE,
          mode: "source-native",
          root: instanceRoot,
          project: composeProject(instanceRoot, LOCAL_INSTANCE),
          origin: `http://localhost:${webPort}`,
          port: webPort,
          releaseDir: "/source",
          computerConfig: path.join(instanceRoot, "computer", "config.json"),
          computerExecutable: "/source/computer/linger-computer",
          source: {
            repo: "/source",
            ports: {
              web: webPort,
              teamhub: 59891,
              nodeServices: nodeServicesPort,
              document: 59903,
              postgres: 62622,
            },
          },
        }),
      );
    };
    const f = fixture({}, enrolled, record);
    await writeDesktopInstance(f.home, 3000, 59894);
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(f.syncLocalGatewayUrl).toHaveBeenCalledWith(
      "ws://127.0.0.1:59894/v1/runner-gateway",
    );
    await f.host.stop("quit");
  });

  it("reports ownsWindow true before resume finishes and false for a remote server", async () => {
    const f = fixture({}, enrolled, (home) => {
      record(home);
      writeFileSync(path.join(home, "resume-fails"), "");
    });
    await f.host.start();
    // Even while resume fails/prepares and servesWindow() is false, ownsWindow()
    // identifies this window as pointing at the installed local server.
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    expect(await f.module.servesWindow()).toBe(false);
    expect(await f.module.ownsWindow()).toBe(true);
    f.host.ctx.config.update({ serverUrl: "https://remote.example.com" });
    expect(await f.module.ownsWindow()).toBe(false);
    await f.host.stop("quit");
  });

  it("stops all local background services when the person explicitly quits and waits for completion", async () => {
    const stopped = (home: string) => path.join(home, "stop-services.json");
    const f = fixture({}, enrolled, record);
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    await f.host.stop("quit");
    // ModuleHost.stop() finishes fast without spawning --stop inside the 5 s module timeout.
    expect(existsSync(stopped(f.home))).toBe(false);
    await f.module.stopLocalServicesOnQuit();
    // Explicit quit waits for the stop helper to exit so services and ports are
    // already released before app.exit(0).
    expect(
      readFileSync(path.join(f.home, "installer", "quit-stop.log"), "utf8"),
    ).toBe('{"failed":[]}\n');
    expect(JSON.parse(readFileSync(stopped(f.home), "utf8"))).toEqual({
      args: [
        "--home",
        f.home,
        "--stop",
        "--skip-localmodels",
        "--instance",
        LOCAL_INSTANCE,
      ],
      runAsNode: "1",
    });
  });

  it("prefers the Linger Home shared node.exe over Linger.exe for Windows quit --stop", () => {
    const homeA = path.join("C:\\Users\\alice\\.simplexai");
    const preferred = path.join(
      homeA,
      "desktop",
      "node",
      `v${NODE_RUNTIME_VERSION}`,
      "node.exe",
    );
    const newerFallback = path.join(
      homeA,
      "desktop",
      "node",
      "v26.9.0",
      "node.exe",
    );

    expect(
      resolveQuitStopRuntime({
        platform: "win32",
        homes: [homeA],
        preferredNodeVersion: NODE_RUNTIME_VERSION,
        fallbackExecPath:
          "C:\\Users\\alice\\AppData\\Local\\Programs\\Linger\\Linger.exe",
        exists: (p) => p === preferred,
        readdir: () => [`v${NODE_RUNTIME_VERSION}`],
      }),
    ).toEqual({ executable: preferred, useElectronRunAsNode: false });

    expect(
      resolveQuitStopRuntime({
        platform: "win32",
        homes: [homeA],
        preferredNodeVersion: NODE_RUNTIME_VERSION,
        fallbackExecPath:
          "C:\\Users\\alice\\AppData\\Local\\Programs\\Linger\\Linger.exe",
        exists: (p) => p === newerFallback,
        readdir: () => ["v22.0.0", "v26.9.0"],
      }),
    ).toEqual({ executable: newerFallback, useElectronRunAsNode: false });

    expect(
      resolveQuitStopRuntime({
        platform: "win32",
        homes: [homeA],
        preferredNodeVersion: NODE_RUNTIME_VERSION,
        fallbackExecPath:
          "C:\\Users\\alice\\AppData\\Local\\Programs\\Linger\\Linger.exe",
        exists: () => false,
        readdir: () => [],
      }),
    ).toEqual({
      executable:
        "C:\\Users\\alice\\AppData\\Local\\Programs\\Linger\\Linger.exe",
      useElectronRunAsNode: true,
    });

    expect(
      resolveQuitStopRuntime({
        platform: "darwin",
        homes: [homeA],
        preferredNodeVersion: NODE_RUNTIME_VERSION,
        fallbackExecPath: "/Applications/Linger.app/Contents/MacOS/Linger",
        exists: () => true,
        readdir: () => [`v${NODE_RUNTIME_VERSION}`],
      }),
    ).toEqual({
      executable: "/Applications/Linger.app/Contents/MacOS/Linger",
      useElectronRunAsNode: true,
    });

    expect(
      windowsQuitStopAppDir(
        "win32",
        "C:\\Users\\alice\\AppData\\Local\\Programs\\Linger\\Linger.exe",
      ),
    ).toBe("C:\\Users\\alice\\AppData\\Local\\Programs\\Linger");
    expect(
      windowsQuitStopAppDir(
        "win32",
        "C:\\Users\\alice\\AppData\\Local\\Programs\\Linger\\app-0.2.9\\Linger.exe",
      ),
    ).toBe("C:\\Users\\alice\\AppData\\Local\\Programs\\Linger\\app-0.2.9");
    expect(
      windowsQuitStopAppDir("win32", "C:\\Program Files\\nodejs\\node.exe"),
    ).toBeUndefined();
    expect(
      windowsQuitStopAppDir(
        "darwin",
        "/Applications/Linger.app/Contents/MacOS/Linger",
      ),
    ).toBeUndefined();
  });

  it("stops local models through the Go daemon before host.stop(quit) without blocking quit on failure", async () => {
    const calls: Array<{ home: string; options: Record<string, unknown> }> = [];
    const stopLocalModels = vi.fn(
      async (home: string, opts: Record<string, unknown>) => {
        calls.push({ home, options: opts });
        return undefined;
      },
    );
    const f = fixture(
      {
        daemonDirectory: "/tmp/linger-daemon",
        daemonExecutable: "/bin/linger-computer-daemon",
        quitLocalModelsTimeoutMs: 12_000,
        stopLocalModels: stopLocalModels as never,
      },
      enrolled,
      record,
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    await f.module.stopLocalModelsOnQuit("/tmp/linger-daemon/state");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      home: path.resolve(f.home),
      options: {
        daemonExecutable: "/bin/linger-computer-daemon",
        daemonStateDirectory: "/tmp/linger-daemon/state",
        timeoutMs: 12_000,
      },
    });
    // Failure in daemon localmodels stop logs a warning and resolves cleanly so quit proceeds.
    stopLocalModels.mockRejectedValueOnce(new Error("daemon stop timed out"));
    await expect(
      f.module.stopLocalModelsOnQuit("/tmp/linger-daemon/state"),
    ).resolves.toBeUndefined();
    await f.host.stop("quit");
  });

  it("skips stopLocalModelsOnQuit when no local installation state exists even if a daemon state dir is passed", async () => {
    const stopLocalModels = vi.fn(async () => undefined);
    const f = fixture(
      {
        daemonDirectory: "/tmp/linger-daemon",
        daemonExecutable: "/bin/linger-computer-daemon",
        stopLocalModels,
      },
      { serverUrl: "https://remote.example.com", computerId: "cmp_remote" },
    );
    await f.host.start();
    await f.module.stopLocalModelsOnQuit("/tmp/linger-daemon/state");
    expect(stopLocalModels).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("forwards effectiveAppVersion as LINGER_APP_VERSION in stopLocalModelsOnQuit and inspect without mutating active.json", async () => {
    const calls: Array<{ home: string; options: Record<string, unknown> }> = [];
    const stopLocalModels = vi.fn(
      async (home: string, opts: Record<string, unknown>) => {
        calls.push({ home, options: opts });
        return { ok: true, errors: [] };
      },
    );
    const bundledTool = {
      url: "https://cdn.example/kits/0.1.0.dev112/kit.tgz",
      sha256: "b".repeat(64),
      bytes: 1024,
      version: "0.1.0.dev112",
      sourceCommit: "a".repeat(40),
      manifestSha256: "c".repeat(64),
    };
    let currentV2Version = "0.17.0";
    const f = fixture(
      {
        version: "0.16.20",
        effectiveAppVersion: async () => currentV2Version,
        platform: process.platform,
        arch: process.arch,
        daemonDirectory: "/tmp/linger-daemon",
        daemonExecutable: "/bin/linger-computer-daemon",
        stopLocalModels: stopLocalModels as never,
      },
      enrolled,
      (home) => {
        record(home);
        const activeFile = path.join(
          home,
          "tools",
          "localmodels",
          "active.json",
        );
        mkdirSync(path.dirname(activeFile), { recursive: true });
        writeFileSync(
          activeFile,
          JSON.stringify({
            schema: "linger.localmodels-active/v1",
            manifestRaw: '{"tampered":true}',
            signature: "invalid",
            target: `${process.platform}-${process.arch}`,
            kitDir: path.join(home, "tools", "localmodels", "d".repeat(64)),
            updatedAt: "2026-12-06T00:00:00Z",
          }),
          { mode: 0o600 },
        );
      },
    );
    writeFileSync(
      path.join(f.root, "installer", "distribution.json"),
      JSON.stringify({
        platform: process.platform,
        arch: process.arch,
        localmodelsTool: bundledTool,
      }),
    );
    withPreviousKit(f);
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    await f.module.stopLocalModelsOnQuit("/tmp/linger-daemon/state");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      home: path.resolve(f.home),
      options: {
        toolSource: bundledTool,
        platform: process.platform,
        arch: process.arch,
        env: expect.objectContaining({ LINGER_APP_VERSION: "0.17.0" }),
      },
    });
    // Quit runs read-only and never deletes active.json.
    expect(
      existsSync(path.join(f.home, "tools", "localmodels", "active.json")),
    ).toBe(true);
    await f.host.stop("quit");

    // Setup inspect also forwards effectiveAppVersion in #inspectEnv().
    currentV2Version = "0.18.1";
    const inspectFixture = fixture({
      checkout: "/src",
      version: "0.16.20",
      effectiveAppVersion: async () => currentV2Version,
      platform: process.platform,
      arch: process.arch,
      daemonExecutable: "/bin/linger-computer-daemon",
    });
    await inspectFixture.host.start();
    inspectFixture.module.inspect();
    await waitForInstaller(() =>
      expect(inspectFixture.module.status().localModels).toMatchObject({
        state: "checked",
        eligible: true,
      }),
    );
    const seenInspect = JSON.parse(
      readFileSync(
        path.join(inspectFixture.home, "runtime", "inspect-env.json"),
        "utf8",
      ),
    ) as { LINGER_APP_VERSION?: string };
    expect(seenInspect.LINGER_APP_VERSION).toBe("0.18.1");
    await inspectFixture.host.stop("quit");
  });

  it("omits --skip-localmodels in stopLocalServicesOnQuit when stopLocalModelsOnQuit fails for any home", async () => {
    const stopped = (home: string) => path.join(home, "stop-services.json");

    // 1. Rejection on default home falls back to letting `--stop` stop local models.
    const failedStop = vi.fn(async () => {
      throw new Error("context deadline exceeded");
    });
    const failed = fixture(
      {
        daemonDirectory: "/tmp/linger-daemon",
        daemonExecutable: "/bin/linger-computer-daemon",
        stopLocalModels: failedStop,
      },
      enrolled,
      record,
    );
    await failed.host.start();
    await waitForInstaller(() =>
      expect(failed.module.status().phase).toBe("ready"),
    );
    await failed.module.stopLocalModelsOnQuit("/tmp/linger-daemon/state");
    await failed.host.stop("quit");
    await failed.module.stopLocalServicesOnQuit();
    expect(JSON.parse(readFileSync(stopped(failed.home), "utf8"))).toEqual({
      args: ["--home", failed.home, "--stop", "--instance", LOCAL_INSTANCE],
      runAsNode: "1",
    });

    // 2. Custom home returning ok=false also omits `--skip-localmodels`.
    const customStop = vi.fn(async (targetHome: string) =>
      path.resolve(targetHome) === path.resolve(custom.home)
        ? undefined
        : {
            ok: false,
            delegated: false,
            usedFullShutdown: false,
            resumableModels: [],
            unloadedModels: [],
            stoppedSidecars: [],
            errors: ["lock busy"],
          },
    );
    const custom = fixture(
      (home) => ({
        ...withCheckout(home),
        daemonDirectory: "/tmp/linger-daemon",
        daemonExecutable: "/bin/linger-computer-daemon",
        stopLocalModels: customStop,
        signIn: async () => {
          throw new Error("sign-in failed after services started");
        },
      }),
      {},
      checkout,
    );
    const otherHome = path.join(custom.root, "custom-failed-models-home");
    await custom.host.start();
    await custom.module.chooseLocation(otherHome);
    const chosenHome = path.resolve(custom.module.status().location.path);
    await custom.module.begin().catch(() => undefined);
    await custom.module.stopLocalModelsOnQuit("/tmp/linger-daemon/state");
    await custom.host.stop("quit");
    await custom.module.stopLocalServicesOnQuit();
    expect(JSON.parse(readFileSync(stopped(custom.home), "utf8"))).toEqual({
      args: [
        "--home",
        custom.home,
        "--extra-home",
        chosenHome,
        "--stop",
        "--instance",
        LOCAL_INSTANCE,
      ],
      runAsNode: "1",
    });

    // 3. When stopLocalModelsOnQuit succeeds for all homes, `--skip-localmodels` is preserved.
    const okStop = vi.fn(async () => undefined);
    const ok = fixture(
      {
        daemonDirectory: "/tmp/linger-daemon",
        daemonExecutable: "/bin/linger-computer-daemon",
        stopLocalModels: okStop,
      },
      enrolled,
      record,
    );
    await ok.host.start();
    await waitForInstaller(() =>
      expect(ok.module.status().phase).toBe("ready"),
    );
    await ok.module.stopLocalModelsOnQuit("/tmp/linger-daemon/state");
    await ok.host.stop("quit");
    await ok.module.stopLocalServicesOnQuit();
    expect(JSON.parse(readFileSync(stopped(ok.home), "utf8"))).toEqual({
      args: [
        "--home",
        ok.home,
        "--stop",
        "--skip-localmodels",
        "--instance",
        LOCAL_INSTANCE,
      ],
      runAsNode: "1",
    });
  });

  it("allows stopLocalServicesOnQuit waits longer than ModuleHost's 5 s stop timeout", async () => {
    const restoreClock = fakeClock();
    try {
      const f = fixture({ quitStopWaitMs: 12_000 }, enrolled, (home) => {
        record(home);
        writeFileSync(path.join(home, "stop-slow"), "120");
      });
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      await f.host.stop("quit");
      // Advance virtual time well past ModuleHost's 5 s timeout while the
      // helper finishes under the real 12 s quitStopWaitMs budget.
      const stopPromise = f.module.stopLocalServicesOnQuit();
      await vi.advanceTimersByTimeAsync(7_000);
      await stopPromise;
      expect(existsSync(path.join(f.home, "stop-services.json"))).toBe(true);
      expect(
        readFileSync(path.join(f.home, "installer", "quit-stop.log"), "utf8"),
      ).toBe('{"failed":[]}\n');
    } finally {
      restoreClock();
    }
  });

  it("stops local models across multiple homes in parallel under one shared timeout budget and falls back to omitting --skip-localmodels when the budget expires", async () => {
    const restoreClock = fakeClock();
    try {
      const stopped = (home: string) => path.join(home, "stop-services.json");
      const startedHomes: string[] = [];
      const signals: AbortSignal[] = [];
      const slowStopModels = vi.fn(
        async (targetHome: string, opts: { readonly signal: AbortSignal }) => {
          startedHomes.push(path.resolve(targetHome));
          signals.push(opts.signal);
          // Simulate a slow 15 s local-model unload that exceeds the 8 s cap.
          await new Promise<void>((resolve) => setTimeout(resolve, 15_000));
          return undefined;
        },
      );
      const f = fixture(
        (home) => ({
          ...withCheckout(home),
          daemonDirectory: "/tmp/linger-daemon",
          daemonExecutable: "/bin/linger-computer-daemon",
          stopLocalModels: slowStopModels,
          signIn: async () => {
            throw new Error("sign-in interrupted");
          },
        }),
        {},
        checkout,
      );
      const customHome = path.join(f.root, "custom-parallel-models-home");
      await f.host.start();
      await f.module.chooseLocation(customHome);
      const chosenHome = path.resolve(f.module.status().location.path);
      await f.module.begin().catch(() => undefined);

      const startedAt = Date.now();
      let resolvedElapsedMs: number | undefined;
      const stopModelsPromise = f.module
        .stopLocalModelsOnQuit("/tmp/linger-daemon/state", { timeoutMs: 8_000 })
        .then(() => {
          resolvedElapsedMs = Date.now() - startedAt;
        });

      // Wait for async home discovery + env resolution before advancing timers.
      await vi.waitFor(() => expect(startedHomes).toHaveLength(2));
      // Both homes started in parallel at t = 0 rather than serially.
      expect(startedHomes.sort()).toEqual(
        [path.resolve(f.home), chosenHome].sort(),
      );

      // Advance exactly 8 s (not 2 * 20 s = 40 s): shared budget cuts off both.
      await vi.advanceTimersByTimeAsync(8_000);
      await stopModelsPromise;
      expect(resolvedElapsedMs).toBe(8_000);
      expect(signals.every((signal) => signal.aborted)).toBe(true);

      await f.host.stop("quit");
      // Because local-model unload timed out, `--skip-localmodels` is omitted
      // so the `--stop` helper still cleans up local models and services.
      await f.module.stopLocalServicesOnQuit({ timeoutMs: 20_000 });
      expect(JSON.parse(readFileSync(stopped(f.home), "utf8"))).toEqual({
        args: [
          "--home",
          f.home,
          "--extra-home",
          chosenHome,
          "--stop",
          "--instance",
          LOCAL_INSTANCE,
        ],
        runAsNode: "1",
      });
    } finally {
      restoreClock();
    }
  });

  it("coordinates busy quit with slow prepareShutdown (12s) + slow stopLocalModels (15s) so stopLocalModels runs before Daemon termination and stopLocalServices always completes", async () => {
    const restoreClock = fakeClock();
    try {
      const stopped = (home: string) => path.join(home, "stop-services.json");
      const order: string[] = [];
      let daemonChildStopped = false;
      const writtenToDaemon: unknown[] = [];
      const daemonExits: Array<(code: number | null, reason?: string) => void> =
        [];
      const fakeDaemonChild: DaemonChild = {
        onExit: (listener) => {
          daemonExits.push(listener);
        },
        onLine: () => {},
        write: (line) => {
          writtenToDaemon.push(JSON.parse(line));
        },
        stop: () => {
          daemonChildStopped = true;
          order.push("daemon:terminated");
          for (const listener of daemonExits.splice(0)) listener(0);
        },
        kill: () => {
          daemonChildStopped = true;
          for (const listener of daemonExits.splice(0)) listener(null);
        },
      };

      const daemonDir = path.join(tempDirectory(), "computer");
      const credentials = new CredentialStore(
        path.join(daemonDir, "credential.json"),
      );
      credentials.write({
        computerId: enrolled.computerId,
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
        token: "sr1.test-credential-0123456789abcdefghij",
      });
      const daemon = new ComputerDaemonModule({
        spawn: () => fakeDaemonChild,
        credentials,
        directory: daemonDir,
        env: {},
      });

      let stopModelsSawLiveDaemon = false;
      const slowStopModels = vi.fn(async () => {
        stopModelsSawLiveDaemon = !daemonChildStopped;
        order.push("stopLocalModelsOnQuit:start");
        await new Promise<void>((resolve) => setTimeout(resolve, 15_000));
        return undefined;
      });

      const f = fixture(
        {
          daemonDirectory: daemonDir,
          daemonExecutable: "/bin/linger-computer-daemon",
          stopLocalModels: slowStopModels,
        },
        { ...enrolled, tenantId: "tenant-1" },
        record,
      );
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      await daemon.start(f.host.ctx);

      const exitApp = vi.fn(() => order.push("exitApp"));
      const guard = createQuitGuard({
        isBusy: () => true,
        isAutomaticQuit: () => false,
        confirmBusyQuit: async () => true,
        prepareQuit: () => "quit",
        stopTasksBeforeQuit: async () => {
          order.push("stopTasksBeforeQuit");
          daemon.prepareStopTasksOnQuit();
        },
        prepareShutdown: async (budgetMs) => {
          order.push("prepareShutdown:start");
          await new Promise<void>((resolve) =>
            setTimeout(resolve, Math.min(12_000, budgetMs + 4_000)),
          );
        },
        stopLocalModels: async (budgetMs) => {
          await f.module.stopLocalModelsOnQuit(daemon.stateDirectory(), {
            timeoutMs: budgetMs,
          });
        },
        stopHost: async (reason, budgetMs) => {
          order.push(`stopHost:start:${reason}`);
          await daemon.stop();
          await f.host.stop(
            reason,
            budgetMs !== undefined ? { timeoutMs: budgetMs } : undefined,
          );
        },
        stopLocalServices: async (budgetMs) => {
          order.push(`stopLocalServices:start:${String(budgetMs)}`);
          await f.module.stopLocalServicesOnQuit({ timeoutMs: budgetMs });
          order.push("stopLocalServices:end");
        },
        requestAppQuit: () => {
          guard.handleBeforeQuit({ preventDefault: vi.fn() });
        },
        relaunchIfNeeded: vi.fn(),
        exitApp,
      });

      await guard.requestQuit();

      // Wait until stopLocalModelsOnQuit reaches slowStopModels while Daemon is
      // still alive and armed with desktop_quit_stop_tasks.
      await vi.waitFor(() => expect(slowStopModels).toHaveBeenCalledOnce());
      expect(stopModelsSawLiveDaemon).toBe(true);
      expect(daemonChildStopped).toBe(false);
      expect(writtenToDaemon).toContainEqual({
        type: "shutdown",
        reason: DAEMON_STOP_TASKS_SHUTDOWN_REASON,
      });

      // Advance past the 8 s pre-host cap so stopHost terminates the Daemon
      // and stopLocalServicesOnQuit spawns and completes `--stop`.
      await vi.advanceTimersByTimeAsync(
        DEFAULT_QUIT_SHUTDOWN_BUDGETS.preHostMs,
      );
      await vi.waitFor(() => expect(exitApp).toHaveBeenCalledOnce());

      expect(daemonChildStopped).toBe(true);
      expect(order.indexOf("stopLocalModelsOnQuit:start")).toBeLessThan(
        order.indexOf("daemon:terminated"),
      );
      expect(order.indexOf("daemon:terminated")).toBeLessThan(
        order.indexOf("stopLocalServices:end"),
      );
      expect(JSON.parse(readFileSync(stopped(f.home), "utf8"))).toEqual({
        args: ["--home", f.home, "--stop", "--instance", LOCAL_INSTANCE],
        runAsNode: "1",
      });
    } finally {
      restoreClock();
    }
  });

  it.skipIf(isWindowsHost)(
    "waits for an aborted --resume child trapping SIGTERM to exit before spawning --stop",
    async () => {
      const f = fixture(
        {
          fetch: async () => {
            throw new Error("cold");
          },
        },
        enrolled,
        (home) => {
          record(home);
          writeFileSync(path.join(home, "resume-trap-sigterm"), "200");
        },
      );
      await f.host.start();
      await waitForInstaller(() =>
        expect(existsSync(path.join(f.home, "resume-started"))).toBe(true),
      );
      await f.host.stop("quit");
      await f.module.stopLocalServicesOnQuit();
      expect(
        readFileSync(path.join(f.home, "quit-order.log"), "utf8")
          .trim()
          .split("\n"),
      ).toEqual(["resume-exited", "stop-started"]);
    },
  );

  it("detaches and resolves quit when stopping local services exceeds quitStopWaitMs", async () => {
    const f = fixture({ quitStopWaitMs: 60 }, enrolled, (home) => {
      record(home);
      writeFileSync(path.join(home, "stop-slow"), "400");
    });
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    const startedAt = Date.now();
    await f.host.stop("quit");
    await f.module.stopLocalServicesOnQuit();
    expect(Date.now() - startedAt).toBeLessThan(350);
    // The detached stop helper still completes in the background.
    await waitForInstaller(() =>
      expect(existsSync(path.join(f.home, "stop-services.json"))).toBe(true),
    );
  });

  it("leaves local services running for an update, and stops none without an installation", async () => {
    const update = fixture({}, enrolled, record);
    await update.host.start();
    await waitForInstaller(() =>
      expect(update.module.status().phase).toBe("ready"),
    );
    await update.host.stop("update");
    const none = fixture();
    await none.host.start();
    await none.host.stop("quit");
    await none.module.stopLocalServicesOnQuit();
    await delay(100);
    for (const home of [update.home, none.home])
      expect(existsSync(path.join(home, "stop-services.json"))).toBe(false);
  });

  it("passes --extra-home when quitting mid-install into a custom folder before local-server.json exists", async () => {
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason ?? new Error("aborted")),
              { once: true },
            );
          }),
      }),
      {},
      checkout,
    );
    const otherHome = path.join(f.root, "other-home");
    await f.host.start();
    await f.module.chooseLocation(otherHome);
    const chosenHome = f.module.status().location.path;
    expect(f.module.status().location.error).toBeUndefined();
    expect(path.resolve(chosenHome)).not.toBe(path.resolve(f.home));
    // Simulate an in-flight install before desktop/local-server.json is written.
    const installPromise = f.module.begin().catch(() => undefined);
    await waitForInstaller(() =>
      expect(["preparing", "installing"]).toContain(f.module.status().phase),
    );
    await f.host.stop("quit");
    await f.module.stopLocalServicesOnQuit();
    await installPromise;
    expect(existsSync(path.join(f.home, "installer", "quit-stop.log"))).toBe(
      false,
    );
    expect(
      existsSync(
        path.join(path.resolve(chosenHome), "installer", "quit-stop.log"),
      ),
    ).toBe(true);
    expect(
      JSON.parse(readFileSync(path.join(f.home, "stop-services.json"), "utf8")),
    ).toEqual({
      args: [
        "--home",
        f.home,
        "--extra-home",
        path.resolve(chosenHome),
        "--stop",
        "--skip-localmodels",
        "--instance",
        LOCAL_INSTANCE,
      ],
      runAsNode: "1",
    });
  });

  it("still runs --stop with --extra-home on quit after a failed first install before local-server.json is written", async () => {
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        signIn: async () => {
          throw new Error("sign-in failed after services started");
        },
      }),
      {},
      checkout,
    );
    const otherHome = path.join(f.root, "failed-install-home");
    await f.host.start();
    await f.module.chooseLocation(otherHome);
    const chosenHome = f.module.status().location.path;
    await f.module.begin().catch(() => undefined);
    expect(f.module.status().phase).toBe("failed");
    expect(existsSync(path.join(f.home, "desktop", "local-server.json"))).toBe(
      false,
    );

    // Even after #running has settled and no local-server.json exists, quitting
    // must still invoke --stop for the home where the installer manager ran.
    await f.host.stop("quit");
    await f.module.stopLocalServicesOnQuit();
    expect(
      JSON.parse(readFileSync(path.join(f.home, "stop-services.json"), "utf8")),
    ).toEqual({
      args: [
        "--home",
        f.home,
        "--extra-home",
        path.resolve(chosenHome),
        "--stop",
        "--skip-localmodels",
        "--instance",
        LOCAL_INSTANCE,
      ],
      runAsNode: "1",
    });
  });

  it("forwards --requested-at and skips spawning --stop when a concurrent stop already completed cleanly", async () => {
    const requestedAt = Date.now() - 500;
    const stale = fixture({}, enrolled, record);
    await stale.host.start();
    await waitForInstaller(() =>
      expect(stale.module.status().phase).toBe("ready"),
    );
    await writeStopCompletion(path.join(stale.home, "installer"), {
      instanceName: LOCAL_INSTANCE,
      homes: [stale.home],
      completedAt: requestedAt - 10,
    });
    await stale.host.stop("quit");
    await stale.module.stopLocalServicesOnQuit({ requestedAt });
    expect(
      JSON.parse(
        readFileSync(path.join(stale.home, "stop-services.json"), "utf8"),
      ),
    ).toEqual({
      args: [
        "--home",
        stale.home,
        "--requested-at",
        String(requestedAt),
        "--stop",
        "--skip-localmodels",
        "--instance",
        LOCAL_INSTANCE,
      ],
      runAsNode: "1",
    });

    const alreadyStopped = fixture({}, enrolled, record);
    await alreadyStopped.host.start();
    await waitForInstaller(() =>
      expect(alreadyStopped.module.status().phase).toBe("ready"),
    );
    await writeStopCompletion(path.join(alreadyStopped.home, "installer"), {
      instanceName: LOCAL_INSTANCE,
      homes: [alreadyStopped.home],
      completedAt: Date.now(),
      includesLocalModels: true,
    });
    const stopModels = vi.fn(async () => undefined);
    const coveredModels = fixture(
      { stopLocalModels: stopModels },
      enrolled,
      record,
    );
    await coveredModels.host.start();
    await waitForInstaller(() =>
      expect(coveredModels.module.status().phase).toBe("ready"),
    );
    await writeStopCompletion(path.join(coveredModels.home, "installer"), {
      instanceName: LOCAL_INSTANCE,
      homes: [coveredModels.home],
      completedAt: Date.now(),
      includesLocalModels: true,
    });
    await coveredModels.module.stopLocalModelsOnQuit(
      "/tmp/linger-daemon/state",
      { requestedAt },
    );
    expect(stopModels).not.toHaveBeenCalled();

    // Services-only completion must NOT skip stopLocalModelsOnQuit.
    await writeStopCompletion(path.join(coveredModels.home, "installer"), {
      instanceName: LOCAL_INSTANCE,
      homes: [coveredModels.home],
      completedAt: Date.now(),
      includesLocalModels: false,
    });
    await coveredModels.module.stopLocalModelsOnQuit(
      "/tmp/linger-daemon/state",
      { requestedAt },
    );
    expect(stopModels).toHaveBeenCalledTimes(1);
    await coveredModels.host.stop("quit");

    await alreadyStopped.host.stop("quit");
    await alreadyStopped.module.stopLocalServicesOnQuit({ requestedAt });
    expect(
      existsSync(path.join(alreadyStopped.home, "stop-services.json")),
    ).toBe(false);
    expect(
      existsSync(path.join(alreadyStopped.home, "installer", "quit-stop.log")),
    ).toBe(false);

    // When stopLocalModelsOnQuit fails, a services-only completion record must
    // NOT skip stopLocalServicesOnQuit because `--stop` still needs to stop
    // local models.
    const failedModelsStop = vi.fn(async () => {
      throw new Error("daemon busy");
    });
    const servicesOnlyCompleted = fixture(
      { stopLocalModels: failedModelsStop },
      enrolled,
      record,
    );
    await servicesOnlyCompleted.host.start();
    await waitForInstaller(() =>
      expect(servicesOnlyCompleted.module.status().phase).toBe("ready"),
    );
    await writeStopCompletion(
      path.join(servicesOnlyCompleted.home, "installer"),
      {
        instanceName: LOCAL_INSTANCE,
        homes: [servicesOnlyCompleted.home],
        completedAt: Date.now(),
        includesLocalModels: false,
      },
    );
    await servicesOnlyCompleted.module.stopLocalModelsOnQuit(
      "/tmp/linger-daemon/state",
      { requestedAt },
    );
    await servicesOnlyCompleted.host.stop("quit");
    await servicesOnlyCompleted.module.stopLocalServicesOnQuit({ requestedAt });
    expect(
      JSON.parse(
        readFileSync(
          path.join(servicesOnlyCompleted.home, "stop-services.json"),
          "utf8",
        ),
      ),
    ).toEqual({
      args: [
        "--home",
        servicesOnlyCompleted.home,
        "--requested-at",
        String(requestedAt),
        "--stop",
        "--instance",
        LOCAL_INSTANCE,
      ],
      runAsNode: "1",
    });
  });

  it("moves the keys of the unpacked source's .env into the instance's user.env once", async () => {
    // Windows refuses to store credentials under shared ancestors such as Temp.
    const parent = realpathSync(homedir());
    const root = isWindowsHost
      ? mkdtempSync(path.join(parent, "desktop-acl-test-"))
      : tempDirectory();
    const f = fixture(
      {},
      enrolled,
      (home) => {
        const source = path.join(home, "desktop", "source", "previous");
        mkdirSync(source, { recursive: true });
        writeFileSync(
          path.join(source, ".env"),
          "SONIOX_API_KEY=soniox\nTEAMHUB_SECRET_ENCRYPTION_KEY=other\n",
        );
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: source,
            origin: "http://localhost:3000",
          }),
        );
      },
      undefined,
      root,
    );
    try {
      await f.host.start();
      await waitForInstaller(() => {
        const status = f.module.status();
        expect(status.phase, status.message).toBe("ready");
      });
      const source = path.join(f.home, "desktop", "source", "previous");
      expect(existsSync(path.join(source, ".env"))).toBe(false);
      const user = readFileSync(
        path.join(f.home, "instances", LOCAL_INSTANCE, "user.env"),
        "utf8",
      );
      expect(user).toContain("SONIOX_API_KEY='soniox'");
      expect(user).not.toContain("TEAMHUB_SECRET_ENCRYPTION_KEY");
    } finally {
      await f.host.stop("quit");
      if (isWindowsHost && path.dirname(realpathSync(root)) === parent)
        rmSync(root, { recursive: true, force: true, maxRetries: 10 });
    }
  });

  it("leaves a developer checkout's .env alone", async () => {
    const f = fixture(withCheckout, enrolled, (home) => {
      checkout(home);
      writeFileSync(path.join(home, "src", ".env"), "XAI_API_KEY=xai\n");
      mkdirSync(path.join(home, "desktop", "source", "src"), {
        recursive: true,
      });
      writeFileSync(
        path.join(home, "desktop", "source", "src", ".env"),
        "XAI_API_KEY=xai\n",
      );
      writeFileSync(
        path.join(home, "desktop", "local-server.json"),
        JSON.stringify({
          home,
          repo: path.join(home, "src"),
          origin: "http://localhost:3000",
        }),
      );
    });
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(existsSync(path.join(f.home, "src", ".env"))).toBe(true);
    expect(
      existsSync(path.join(f.home, "instances", LOCAL_INSTANCE, "user.env")),
    ).toBe(false);
    await f.host.stop("quit");
  });

  it("takes the runtime and localmodels paths a resume reports, restarting the Computer once", async () => {
    const tool = {
      LINGER_LOCALMODELS_PYTHON:
        "/home/u/.linger/tools/localmodels/kit/python3",
      LINGER_LOCALMODELS_MODULE_DIR: "/home/u/.linger/tools/localmodels/kit",
      LINGER_LOCALMODELS_STATE: "/home/u/.linger/runtime/localmodels/state",
      LINGER_LOCALMODELS_BASE_DIR: "/home/u/.linger/runtime/localmodels/models",
    };
    const environment = { LINGER_PI_PATH: "/home/u/.linger/pi", ...tool };
    const f = fixture(
      {},
      {
        ...enrolled,
        runtimeEnvironment: { LINGER_PI_PATH: "/home/u/.linger/pi" },
      },
      (home) => {
        mkdirSync(path.join(home, "desktop"), { recursive: true });
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: "/source",
            origin: "http://localhost:3000",
          }),
        );
        writeFileSync(
          path.join(home, "resume-runtime.json"),
          JSON.stringify({ setupChoice: "local-models", environment }),
        );
      },
    );
    const restarts = vi.fn();
    f.bus.on("computer.runtime", restarts);
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(f.host.ctx.config.get().runtimeEnvironment).toEqual(environment);
    expect(restarts).toHaveBeenCalledTimes(1);
    await f.host.stop("quit");
  });

  it("starts the services again in the folder they were installed in", async () => {
    const elsewhere = path.join(tempDirectory(), "Linger");
    const f = fixture({}, enrolled, (home) => {
      mkdirSync(path.join(home, "desktop"), { recursive: true });
      writeFileSync(
        path.join(home, "desktop", "local-server.json"),
        JSON.stringify({
          home: elsewhere,
          repo: "/source",
          origin: "http://localhost:3000",
        }),
      );
    });
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    const args = installerArgs(elsewhere);
    expect(args[args.indexOf("--home") + 1]).toBe(elsewhere);
    expect(args).toContain("--resume");
    expect(f.module.status().location).toEqual({
      path: elsewhere,
      custom: false,
    });
    await f.host.stop("quit");
  });

  // The services an app installed over this one unpacked: the record names
  // their source folder and the app that unpacked it.
  const installedBy = (archive: ReturnType<typeof sourceArchive>) =>
    fixture(
      {
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        // The services still answer, as when only the app was replaced.
        fetch: async () => new Response(archive.bytes),
      },
      enrolled,
      (home) => {
        const sources = path.join(home, "desktop", "source");
        unpackedSource(path.join(sources, "previous"));
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: path.join(sources, "previous"),
            origin: "http://localhost:3000",
          }),
        );
      },
    );

  it.each(["local", "byok", "subscription"] as const)(
    "gates the first daemon launch only for a managed upgrade (%s)",
    async (mode) => {
      const f = installedBy(sourceArchive(tempDirectory()));
      savedModelSource(f.home, mode);
      if (mode === "local") withPreviousKit(f);
      const phaseAtLaunch = f.module.initialRuntimeReady.then(
        () => f.module.status().phase,
      );
      await f.host.start();
      if (mode === "local") {
        expect(await phaseAtLaunch).toBe("ready");
      } else {
        expect(await phaseAtLaunch).not.toBe("ready");
      }
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      await f.host.stop("quit");
    },
  );

  it("moves the services to the source package of an app installed over an older one", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const f = installedBy(archive);
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    const sources = path.join(f.home, "desktop", "source");
    const current = path.join(sources, archive.sha256.slice(0, 16));
    const args = installerArgs(f.home);
    expect(args).toContain("--resume");
    expect(args[args.indexOf("--source-repo") + 1]).toBe(current);
    // The window leaves the older interface while they restart.
    expect(f.showUpdating).toHaveBeenCalledOnce();
    expect(f.setServer).toHaveBeenCalledWith(
      "http://localhost:3000",
      "http://localhost:3000",
      { reason: "resume_ready" },
    );
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toEqual({
      home: f.home,
      repo: current,
      origin: "http://localhost:3000",
      version: APP_VERSION,
    });
    await waitForInstaller(() =>
      expect(readdirSync(sources)).toEqual([path.basename(current)]),
    );
    await f.host.stop("quit");
  });

  it("keeps an older source folder a running process still starts from", async () => {
    const info = vi.spyOn(silentLog, "info");
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const f = installedBy(archive);
    const sources = path.join(f.home, "desktop", "source");
    const previous = path.join(sources, "previous");
    // A service the move did not reach still runs from the older folder.
    const service = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)", path.join(previous, "server.mjs")],
      { stdio: "ignore" },
    );
    try {
      await new Promise((resolve) => service.once("spawn", resolve));
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      await vi.waitFor(
        () =>
          expect(info).toHaveBeenCalledWith("local_server.source_in_use", {
            source: "previous",
          }),
        { timeout: 5_000 },
      );
      expect(readdirSync(sources).sort()).toEqual(
        [archive.sha256.slice(0, 16), "previous"].sort(),
      );
      await f.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
      service.kill("SIGKILL");
    }
  });

  it("shows the start failure when moving to the newer source package fails", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const f = installedBy(archive);
    savedModelSource(f.home, "local");
    withPreviousKit(f);
    const phaseAtLaunch = f.module.initialRuntimeReady.then(
      () => f.module.status().phase,
    );
    writeFileSync(path.join(f.home, "resume-fails"), "");
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    expect(await phaseAtLaunch).toBe("failed");
    expect(f.showStartFailed).toHaveBeenCalledWith("Native teamhub stopped");
    // Try Again moves them once more.
    rmSync(path.join(f.home, "resume-fails"));
    f.bus.emit("local-server.retry");
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    const args = installerArgs(f.home);
    expect(args[args.indexOf("--source-repo") + 1]).toBe(
      path.join(f.home, "desktop", "source", archive.sha256.slice(0, 16)),
    );
    await f.host.stop("quit");
  });

  it("keeps the older source until the services serve from the newer one", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const f = installedBy(archive);
    const sources = path.join(f.home, "desktop", "source");
    const previous = path.join(sources, "previous");
    const current = path.join(sources, archive.sha256.slice(0, 16));
    // The move stopped before the restart (the local model was not ready).
    writeFileSync(path.join(f.home, "resume-fails"), "");
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    // Try Again: the installer answers but the services still run from the
    // older folder.
    rmSync(path.join(f.home, "resume-fails"));
    writeFileSync(path.join(f.home, "resume-serving"), previous);
    f.bus.emit("local-server.retry");
    await waitForInstaller(() =>
      expect(f.showStartFailed).toHaveBeenCalledTimes(2),
    );
    expect(f.module.status().phase).toBe("failed");
    expect(f.setServer).not.toHaveBeenCalled();
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toMatchObject({ repo: previous });
    expect(readdirSync(sources).sort()).toEqual(
      [path.basename(current), "previous"].sort(),
    );
    // Once they restart on the newer folder, it is recorded and the older
    // one goes.
    rmSync(path.join(f.home, "resume-serving"));
    f.bus.emit("local-server.retry");
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toMatchObject({ repo: current });
    await waitForInstaller(() =>
      expect(readdirSync(sources)).toEqual([path.basename(current)]),
    );
    await f.host.stop("quit");
  });

  it("uses Starting instead of Updating for a same-version source bundle refresh and updates local-server.json", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const f = fixture(
      {
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        fetch: async () => new Response(archive.bytes),
      },
      enrolled,
      (home) => {
        const sources = path.join(home, "desktop", "source");
        unpackedSource(path.join(sources, "previous"));
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: path.join(sources, "previous"),
            origin: "http://localhost:3000",
            version: APP_VERSION,
          }),
        );
      },
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    const sources = path.join(f.home, "desktop", "source");
    const current = path.join(sources, archive.sha256.slice(0, 16));
    expect(f.showStarting).toHaveBeenCalledOnce();
    expect(f.showUpdating).not.toHaveBeenCalled();
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toEqual({
      home: f.home,
      repo: current,
      origin: "http://localhost:3000",
      version: APP_VERSION,
    });
    await waitForInstaller(() =>
      expect(readdirSync(sources)).toEqual([path.basename(current)]),
    );
    await f.host.stop("quit");

    // A second launch with the updated local-server.json does not re-trigger
    // a source update or download.
    const download = vi.fn(
      async (_url: string | URL | Request) =>
        new Response(null, { status: 200 }),
    );
    const second = fixture(
      {
        home: f.home,
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        fetch: download,
      },
      enrolled,
    );
    await second.host.start();
    await waitForInstaller(() =>
      expect(second.module.status().phase).toBe("ready"),
    );
    expect(second.showUpdating).not.toHaveBeenCalled();
    expect(second.showStarting).not.toHaveBeenCalled();
    expect(
      download.mock.calls.some(([url]) =>
        requestUrlText(url).startsWith("https://cdn.example/"),
      ),
    ).toBe(false);
    await second.host.stop("quit");
  });

  it("shows Updating when moving services to a newer version's source package", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const f = fixture(
      {
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        fetch: async () => new Response(archive.bytes),
      },
      enrolled,
      (home) => {
        const sources = path.join(home, "desktop", "source");
        unpackedSource(path.join(sources, "previous"));
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: path.join(sources, "previous"),
            origin: "http://localhost:3000",
            version: "0.16.0",
          }),
        );
      },
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(f.showUpdating).toHaveBeenCalledOnce();
    expect(f.showStarting).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("normalizes trailing slashes and symlinks in serving.source so moved records do not stay stale", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const f = installedBy(archive);
    const current = path.join(
      f.home,
      "desktop",
      "source",
      archive.sha256.slice(0, 16),
    );
    let reported = `${current}${path.sep}`;
    if (!isWindowsHost) {
      const link = path.join(f.root, "home-link");
      symlinkSync(f.home, link);
      reported = `${path.join(link, "desktop", "source", archive.sha256.slice(0, 16))}${path.sep}`;
    }
    writeFileSync(path.join(f.home, "resume-serving"), reported);
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(f.showStartFailed).not.toHaveBeenCalled();
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toMatchObject({ repo: current, version: APP_VERSION });
    await f.host.stop("quit");
  });

  it("starts the services on their own source package when it is this app's", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const repo = (home: string) =>
      path.join(home, "desktop", "source", archive.sha256.slice(0, 16));
    const download = vi.fn(
      async (_url: string | URL | Request) =>
        new Response(null, { status: 503 }),
    );
    const f = fixture(
      {
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        fetch: download,
      },
      enrolled,
      (home) => {
        unpackedSource(repo(home));
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: repo(home),
            origin: "http://localhost:3000",
            version: APP_VERSION,
          }),
        );
      },
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    const args = installerArgs(f.home);
    expect(args[args.indexOf("--source-repo") + 1]).toBe(repo(f.home));
    expect(f.showUpdating).not.toHaveBeenCalled();
    expect(
      download.mock.calls.some(([url]) =>
        requestUrlText(url).startsWith("https://cdn.example/"),
      ),
    ).toBe(false);
    await f.host.stop("quit");
  });

  it("leaves services a newer app unpacked on their source package", async () => {
    const warn = vi.spyOn(silentLog, "warn");
    try {
      const root = tempDirectory();
      const archive = sourceArchive(root);
      const f = fixture(
        {
          sourceArchive: {
            url: "https://cdn.example/linger.tar.gz",
            sha256: archive.sha256,
          },
          fetch: async () => new Response(archive.bytes),
        },
        enrolled,
        (home) => {
          const sources = path.join(home, "desktop", "source");
          unpackedSource(path.join(sources, "newer"));
          writeFileSync(
            path.join(home, "desktop", "local-server.json"),
            JSON.stringify({
              home,
              repo: path.join(sources, "newer"),
              origin: "http://localhost:3000",
              version: "0.18.0",
            }),
          );
        },
      );
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      const newer = path.join(f.home, "desktop", "source", "newer");
      const args = installerArgs(f.home);
      expect(args[args.indexOf("--source-repo") + 1]).toBe(newer);
      expect(f.showUpdating).not.toHaveBeenCalled();
      expect(readdirSync(path.join(f.home, "desktop", "source"))).toEqual([
        "newer",
      ]);
      expect(
        JSON.parse(
          readFileSync(
            path.join(f.home, "desktop", "local-server.json"),
            "utf8",
          ),
        ),
      ).toMatchObject({ repo: newer, version: "0.18.0" });
      expect(warn).toHaveBeenCalledWith("local_server.source_newer_than_app", {
        installed: "0.18.0",
        app: APP_VERSION,
      });
      await f.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(silentLog, "warn", warn);
    }
  });

  it("reports a failed restart", async () => {
    const f = fixture({}, enrolled, (home) => {
      record(home);
      writeFileSync(path.join(home, "resume-fails"), "");
    });
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    expect(f.module.status().message).toBe("Native teamhub stopped");
    expect(f.setServer).not.toHaveBeenCalled();
    expect(f.showStartFailed).toHaveBeenCalledWith("Native teamhub stopped");
    await f.host.stop("quit");
  });

  it.each([
    [
      "LOCAL_MODELS_RECOVERY_REQUIRED",
      "Try Again to apply the approved local model plan again, or Set Up Again to review a new plan or choose another AI runtime.",
    ],
    [
      "LOCAL_MODELS_APPROVAL_REQUIRED",
      "Set Up Again to review the local model plan or choose another AI runtime.",
    ],
  ])(
    "names the action that works when the local model stops a restart (%s)",
    async (code, action) => {
      const f = fixture({}, enrolled, (home) => {
        record(home);
        writeFileSync(
          path.join(home, "resume-fails"),
          JSON.stringify({
            message: "The local model stack is not ready.",
            details: { code },
          }),
        );
      });
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("failed"),
      );
      expect(f.showStartFailed).toHaveBeenCalledWith(
        `The local model stack is not ready. ${action}`,
      );
      await f.host.stop("quit");
    },
  );

  it("says why the local model stack is not ready, from its reason code", async () => {
    const f = fixture({}, enrolled, (home) => {
      record(home);
      writeFileSync(
        path.join(home, "resume-fails"),
        JSON.stringify({
          message:
            "The upstream tool could not verify the local stack binding.",
          details: {
            code: "LOCAL_MODELS_RECOVERY_REQUIRED",
            reasons: ["pi-extensions-unavailable", "gateway-unavailable"],
          },
        }),
      );
    });
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    expect(f.showStartFailed).toHaveBeenCalledWith(
      "The local model's Pi can't load extensions, which every LingerX run needs. The upstream tool could not verify the local stack binding. Try Again to apply the approved local model plan again, or Set Up Again to review a new plan or choose another AI runtime.",
    );
    await f.host.stop("quit");
  });

  it.each([
    "STACK_REPLAN_FAILED",
    "STACK_PLAN_CHANGED",
    "STACK_APPROVAL_MISMATCH",
    "STACK_PLAN_INVALID",
  ])(
    "guides to Set Up Again when an upgraded client cannot re-apply the saved plan (%s)",
    async (causeCode) => {
      const root = tempDirectory();
      const archive = sourceArchive(root);
      const f = installedBy(archive);
      const previous = path.join(f.home, "desktop", "source", "previous");
      writeFileSync(
        path.join(f.home, "resume-fails"),
        JSON.stringify({
          message:
            "Local model installation or verification did not finish: The saved local model plan no longer fits this computer's current memory or model catalog. Existing resources were preserved.",
          details: {
            code: "LOCAL_MODELS_RECOVERY_REQUIRED",
            causeCode,
            reasons: ["deployment-unavailable"],
          },
        }),
      );
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("failed"),
      );
      expect(f.showStartFailed).toHaveBeenCalledWith(
        "The local model service isn't running. Local model installation or verification did not finish: The saved local model plan no longer fits this computer's current memory or model catalog. Existing resources were preserved. Set Up Again to review a new plan or choose another AI runtime.",
      );
      // The older source record stays in place until the upgrade succeeds.
      expect(
        JSON.parse(
          readFileSync(
            path.join(f.home, "desktop", "local-server.json"),
            "utf8",
          ),
        ),
      ).toMatchObject({ repo: previous });
      await f.host.stop("quit");
    },
  );

  it("still offers Try Again when a local model resume failure is transient (STACK_APPLY_LOCKED)", async () => {
    const f = fixture({}, enrolled, (home) => {
      record(home);
      writeFileSync(
        path.join(home, "resume-fails"),
        JSON.stringify({
          message:
            "Local model installation or verification did not finish: Another local model operation is already running. Existing resources were preserved.",
          details: {
            code: "LOCAL_MODELS_RECOVERY_REQUIRED",
            causeCode: "STACK_APPLY_LOCKED",
            reasons: ["deployment-unavailable"],
          },
        }),
      );
    });
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    expect(f.showStartFailed).toHaveBeenCalledWith(
      "The local model service isn't running. Local model installation or verification did not finish: Another local model operation is already running. Existing resources were preserved. Try Again to apply the approved local model plan again, or Set Up Again to review a new plan or choose another AI runtime.",
    );
    await f.host.stop("quit");
  });

  it("recovers from an upgrade replan failure through Set Up Again by replanning automatically", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const api = installerApi([], {
      state: "waiting_user",
      errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
      message: "The saved local model plan no longer fits.",
    });
    api.runtime.setupChoice = "local-models";
    const f = fixture(
      {
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        fetch: async (url: string | URL | Request) => {
          if (requestUrlText(url).startsWith("https://cdn.example/"))
            return new Response(archive.bytes);
          return new Response(null, { status: 200 });
        },
      },
      enrolled,
      (home) => {
        const sources = path.join(home, "desktop", "source");
        unpackedSource(path.join(sources, "previous"));
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: path.join(sources, "previous"),
            origin: "http://localhost:3000",
            version: "0.1.4",
          }),
        );
        writeFileSync(
          path.join(home, "resume-fails"),
          JSON.stringify({
            message:
              "Local model installation or verification did not finish: The saved local model plan no longer fits this computer's current memory or model catalog. Existing resources were preserved.",
            details: {
              code: "LOCAL_MODELS_RECOVERY_REQUIRED",
              causeCode: "STACK_REPLAN_FAILED",
              reasons: ["deployment-unavailable"],
            },
          }),
        );
      },
      api,
    );
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    expect(f.showStartFailed).toHaveBeenCalledWith(
      expect.stringContaining(
        "Set Up Again to review a new plan or choose another AI runtime.",
      ),
    );
    // Set Up Again forgets the stale local-server record and opens setup.
    const opened = vi.fn();
    f.bus.on("setup.open", opened);
    f.bus.emit("local-server.reset");
    await waitForInstaller(() => expect(opened).toHaveBeenCalledOnce());
    expect(existsSync(path.join(f.home, "desktop", "local-server.json"))).toBe(
      false,
    );
    // Re-installing with local models replans automatically and finishes on
    // the upgraded client's source package.
    await f.module.begin({ runtime: "local" });
    expect(f.api.retried).toEqual([{ localModelsReplan: true }]);
    expect(f.module.status().phase).toBe("ready");
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toMatchObject({
      repo: path.join(f.home, "desktop", "source", archive.sha256.slice(0, 16)),
      version: APP_VERSION,
    });
    await f.host.stop("quit");
  });

  it("starts the services again when the person tries again", async () => {
    const f = fixture({}, enrolled, (home) => {
      record(home);
      writeFileSync(path.join(home, "resume-fails"), "");
    });
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    rmSync(path.join(f.home, "resume-fails"));
    f.bus.emit("local-server.retry");
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(f.setServer).toHaveBeenCalledWith(
      "http://localhost:3000",
      "http://localhost:3000",
      { reason: "resume_ready" },
    );
    await f.host.stop("quit");
  });

  it("keeps the window on the server when the services still run", async () => {
    const f = fixture(
      {
        fetch: async () => new Response(null, { status: 200 }),
      },
      enrolled,
      record,
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(f.showStarting).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("shows Starting when retrying from failed even if the saved origin still answers", async () => {
    const f = fixture(
      {
        fetch: async () => new Response(null, { status: 200 }),
      },
      enrolled,
      (home) => {
        record(home);
        writeFileSync(path.join(home, "resume-fails"), "");
      },
    );
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    expect(f.showStarting).not.toHaveBeenCalled();

    rmSync(path.join(f.home, "resume-fails"));
    f.bus.emit("local-server.retry");
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(f.showStarting).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });

  it("shows setup instead of resuming a Quick Install that stopped before this computer connected", async () => {
    // The record is written once the server runs, before this computer
    // connects; the app quit or the computer went off in between.
    const f = fixture(
      withCheckout,
      { serverUrl: "http://localhost:3000" },
      (home) => {
        checkout(home);
        mkdirSync(path.join(home, "desktop"), { recursive: true });
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: path.join(home, "src"),
            origin: "http://localhost:3000",
          }),
        );
      },
    );
    await f.host.start();
    expect(f.module.status().phase).toBe("idle");
    expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(false);
    expect(f.showStarting).not.toHaveBeenCalled();
    // Install on the setup page finishes it in the same place.
    await f.module.begin();
    expect(f.module.status().phase).toBe("ready");
    expect(installerArgs(f.home)).not.toContain("--resume");
    expect(f.signIn).toHaveBeenCalledOnce();
    expect(f.enroll).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });

  it("unpacks the source package again when its folder is gone", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const repo = (home: string) =>
      path.join(home, "desktop", "source", archive.sha256.slice(0, 16));
    const f = fixture(
      {
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        fetch: async () => new Response(archive.bytes),
      },
      enrolled,
      (home) => {
        mkdirSync(path.join(home, "desktop"), { recursive: true });
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: repo(home),
            origin: "http://localhost:3000",
          }),
        );
      },
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    const args = installerArgs(f.home);
    expect(args[args.indexOf("--source-repo") + 1]).toBe(repo(f.home));
    expect(
      existsSync(path.join(repo(f.home), "scripts/source-native.mjs")),
    ).toBe(true);
    await f.host.stop("quit");
  });

  it("unpacks the source package again when its folder is damaged", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const repo = (home: string) =>
      path.join(home, "desktop", "source", archive.sha256.slice(0, 16));
    const f = fixture(
      {
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        fetch: async () => new Response(archive.bytes),
      },
      enrolled,
      (home) => {
        // This app's own folder: the marker is there, package.json is gone.
        mkdirSync(path.join(repo(home), "scripts"), { recursive: true });
        writeFileSync(path.join(repo(home), "scripts/source-native.mjs"), "");
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: repo(home),
            origin: "http://localhost:3000",
            version: APP_VERSION,
          }),
        );
      },
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    const args = installerArgs(f.home);
    expect(args[args.indexOf("--source-repo") + 1]).toBe(repo(f.home));
    expect(
      JSON.parse(readFileSync(path.join(repo(f.home), "package.json"), "utf8")),
    ).toEqual({ name: "linger" });
    await f.host.stop("quit");
  });

  it("moves to the source package when the earlier Simplex app unpacked the one in use", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const legacy = (home: string) =>
      path.join(home, "desktop", "source", "simplex");
    const f = fixture(
      {
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        fetch: async () => new Response(archive.bytes),
      },
      enrolled,
      (home) => {
        unpackedSource(legacy(home), "simplexai-coworkspace");
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: legacy(home),
            origin: "http://localhost:3000",
          }),
        );
      },
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    const sources = path.join(f.home, "desktop", "source");
    const current = path.join(sources, archive.sha256.slice(0, 16));
    const args = installerArgs(f.home);
    expect(args[args.indexOf("--source-repo") + 1]).toBe(current);
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toMatchObject({ repo: current });
    await waitForInstaller(() =>
      expect(readdirSync(sources)).toEqual([path.basename(current)]),
    );
    await f.host.stop("quit");
  });

  it("converts and resumes an earlier Simplex installation in a location the person chose", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const chosen = path.join(root, "chosen");
    const legacy = path.join(chosen, "desktop", "source", "simplex");
    const f = fixture(
      {
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        fetch: async () => new Response(archive.bytes),
      },
      enrolled,
      (home) => {
        // The default home holds only the record and a setup that never
        // finished.
        legacyInstance(home);
        legacyInstance(chosen);
        unpackedSource(legacy, "simplexai-coworkspace");
        mkdirSync(path.join(home, "desktop"), { recursive: true });
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home: chosen,
            repo: legacy,
            origin: "http://localhost:3000",
          }),
        );
      },
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(instanceProject(f.home)).toBe("linger-desktop-1");
    expect(instanceProject(chosen)).toBe("linger-desktop-1");
    const current = path.join(
      chosen,
      "desktop",
      "source",
      archive.sha256.slice(0, 16),
    );
    const args = installerArgs(chosen);
    expect(args).toContain("--resume");
    expect(args[args.indexOf("--home") + 1]).toBe(chosen);
    expect(args[args.indexOf("--source-repo") + 1]).toBe(current);
    expect(existsSync(path.join(f.home, "desktop", "source"))).toBe(false);
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toEqual({
      home: chosen,
      repo: current,
      origin: "http://localhost:3000",
      version: APP_VERSION,
    });
    await vi.waitFor(() =>
      expect(readdirSync(path.dirname(current))).toEqual([
        path.basename(current),
      ]),
    );
    await f.host.stop("quit");
  });

  it("holds the app back only for the instance in use when a conversion is skipped", async () => {
    const chosen = path.join(tempDirectory(), "chosen");
    const setup = (skips: string) => (home: string) => {
      legacyInstance(home);
      legacyInstance(chosen);
      writeFileSync(
        path.join(skips === "default" ? home : chosen, "migrate-skips"),
        "",
      );
      mkdirSync(path.join(home, "desktop"), { recursive: true });
      writeFileSync(
        path.join(home, "desktop", "local-server.json"),
        JSON.stringify({
          home: chosen,
          repo: "/source",
          origin: "http://localhost:3000",
        }),
      );
    };
    const unused = fixture({}, enrolled, setup("default"));
    await unused.host.start();
    await waitForInstaller(() =>
      expect(unused.module.status().phase).toBe("ready"),
    );
    expect(instanceProject(unused.home)).toBe("simplex-desktop-1");
    await unused.host.stop("quit");

    rmSync(chosen, { recursive: true });
    const used = fixture({}, enrolled, setup("chosen"));
    await used.host.start();
    await waitForInstaller(() =>
      expect(used.module.status().phase).toBe("failed"),
    );
    expect(used.module.status().message).toMatch(
      /could not convert this computer's installation.*running 1 task/,
    );
    expect(used.showStartFailed).toHaveBeenCalledOnce();
    expect(existsSync(path.join(chosen, "installer", "args.json"))).toBe(false);
    await used.host.stop("quit");
  });

  it("prunes older sources in the background without blocking resume ready", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const f = installedBy(archive);
    const sources = path.join(f.home, "desktop", "source");
    const current = path.join(sources, archive.sha256.slice(0, 16));
    let releasePrune!: (folders: Set<string>) => void;
    const foldersSpy = vi
      .spyOn(nativeProcess, "foldersInUse")
      .mockImplementation(
        () =>
          new Promise<Set<string>>((resolve) => {
            releasePrune = resolve;
          }),
      );
    try {
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      expect(f.setServer).toHaveBeenCalledWith(
        "http://localhost:3000",
        "http://localhost:3000",
        { reason: "resume_ready" },
      );
      // Old source stays until the background prune settles.
      expect(readdirSync(sources).sort()).toEqual(
        [path.basename(current), "previous"].sort(),
      );
      await vi.waitFor(() => expect(foldersSpy).toHaveBeenCalledOnce());
      releasePrune(new Set());
      await vi.waitFor(() =>
        expect(readdirSync(sources)).toEqual([path.basename(current)]),
      );
      await f.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(nativeProcess, "foldersInUse", foldersSpy);
    }
  });

  const sha256Hex = (data: string | Buffer) =>
    createHash("sha256").update(data).digest("hex");

  const buildStagedUpdateBundle = (
    root: string,
    options: {
      target?: string;
      installerDir?: string;
      platform?: NodeJS.Platform;
      arch?: string;
      nativeSources?: readonly { readonly target: string }[];
      includeNode?: boolean;
      source?: ReturnType<typeof sourceArchive>;
      teamhubDigest?: string;
      windowsBinaries?: boolean;
      runtimeDigest?: string;
      runtimeLayout?: "directory" | "zst";
      includeTool?: boolean;
      toolUrl?: string;
      toolBytes?: Buffer;
      toolSha256?: string;
      toolManifestSha256?: string;
      sourceFiles?: readonly string[];
    },
  ) => {
    const target = options.target ?? `${process.platform}-${process.arch}`;
    const bundlePlatform =
      options.platform ??
      (target.startsWith("win32-") ? "win32" : process.platform);
    const isWinBundle = bundlePlatform === "win32";
    const staged = path.join(root, isWinBundle ? "Linger" : "Staged.app");
    const resourcesDir = isWinBundle
      ? path.join(staged, "resources")
      : path.join(staged, "Contents", "Resources");
    const installerDir =
      options.installerDir ??
      path.join(resourcesDir, "app", "dist", "installer");
    mkdirSync(installerDir, { recursive: true });
    if (options.includeTool !== false || options.nativeSources !== undefined) {
      const distribution: Record<string, unknown> = {
        platform: bundlePlatform,
        arch: options.arch ?? process.arch,
      };
      if (options.nativeSources !== undefined) {
        distribution.nativeSources = options.nativeSources;
      }
      if (options.includeTool !== false) {
        distribution.localmodelsTool = {
          url: options.toolUrl ?? "https://cdn.example/localmodels.tgz",
          sha256: options.toolSha256 ?? sha256Hex(options.toolBytes ?? "tool"),
          bytes: options.toolBytes?.length ?? 4,
          sourceCommit: "a".repeat(40),
          manifestSha256: options.toolManifestSha256 ?? sha256Hex("manifest"),
        };
      }
      writeFileSync(
        path.join(installerDir, "distribution.json"),
        JSON.stringify(distribution),
      );
    }
    if (options.source) {
      const sourceDir = path.join(installerDir, "source");
      mkdirSync(sourceDir, { recursive: true });
      for (const name of options.sourceFiles ?? ["linger.tar.gz"])
        writeFileSync(path.join(sourceDir, name), options.source.bytes);
    }
    if (options.teamhubDigest) {
      const teamhubDir = path.join(installerDir, "native", `teamhub-${target}`);
      mkdirSync(teamhubDir, { recursive: true });
      const ext = options.windowsBinaries ? ".exe" : "";
      const binaries = Object.fromEntries(
        ["teamhub", "migrate", "account"].map((command) => {
          const fileName = `${command}${ext}`;
          writeFileSync(path.join(teamhubDir, fileName), command, {
            mode: 0o755,
          });
          return [
            command,
            {
              file: fileName,
              sha256: sha256Hex(command),
              bytes: command.length,
            },
          ];
        }),
      );
      writeFileSync(
        path.join(teamhubDir, "manifest.json"),
        JSON.stringify({
          target,
          sourceCommit: "a".repeat(40),
          sourceArchiveSha256: options.teamhubDigest,
          goVersion: "1.26.5",
          binaries,
        }),
      );
    }
    const runtimeDir = path.join(installerDir, "native", `runtime-${target}`);
    if (options.runtimeDigest) {
      const files: Record<string, string> = {
        "web/static-host.mjs": "console.log('ok');",
        "web/dist/index.html": "<html></html>",
        "node-services/dist/main.js": "console.log('main');",
        "node-services/dist/supervisor.js": "console.log('sup');",
      };
      const manifestFiles: Record<string, { bytes: number; sha256: string }> =
        {};
      if (options.runtimeLayout === "zst") {
        const treeRoot = path.join(root, "zst-runtime-tree");
        const runtimeTree = path.join(treeRoot, "runtime");
        mkdirSync(path.join(runtimeTree, "web", "dist"), { recursive: true });
        mkdirSync(path.join(runtimeTree, "node-services", "dist"), {
          recursive: true,
        });
        for (const [rel, body] of Object.entries(files)) {
          writeFileSync(path.join(runtimeTree, rel), body);
          manifestFiles[rel] = {
            bytes: Buffer.byteLength(body),
            sha256: sha256Hex(body),
          };
        }
        const filesJson = JSON.stringify({
          schema: 1,
          target,
          sourceCommit: "a".repeat(40),
          sourceArchiveSha256: options.runtimeDigest,
          files: manifestFiles,
        });
        writeFileSync(path.join(runtimeTree, "files.json"), filesJson);
        mkdirSync(runtimeDir, { recursive: true });
        const archiveBytes = zstdCompressSync(
          execFileSync(tarCommand(), ["-cf", "-", "-C", treeRoot, "runtime"], {
            env: { ...process.env, COPYFILE_DISABLE: "1" },
          }),
        );
        writeFileSync(path.join(runtimeDir, "runtime.tar.zst"), archiveBytes);
        writeFileSync(
          path.join(runtimeDir, "manifest.json"),
          JSON.stringify({
            target,
            sourceCommit: "a".repeat(40),
            sourceArchiveSha256: options.runtimeDigest,
            layout: "archive",
            archive: {
              file: "runtime.tar.zst",
              sha256: sha256Hex(archiveBytes),
              bytes: archiveBytes.length,
            },
          }),
        );
      } else {
        mkdirSync(path.join(runtimeDir, "runtime", "web", "dist"), {
          recursive: true,
        });
        mkdirSync(path.join(runtimeDir, "runtime", "node-services", "dist"), {
          recursive: true,
        });
        for (const [rel, body] of Object.entries(files)) {
          writeFileSync(path.join(runtimeDir, "runtime", rel), body);
          manifestFiles[rel] = {
            bytes: Buffer.byteLength(body),
            sha256: sha256Hex(body),
          };
        }
        const filesJson = JSON.stringify({
          schema: 1,
          target,
          sourceCommit: "a".repeat(40),
          sourceArchiveSha256: options.runtimeDigest,
          files: manifestFiles,
        });
        writeFileSync(
          path.join(runtimeDir, "runtime", "files.json"),
          filesJson,
        );
        let nodeManifest:
          | {
              readonly version: string;
              readonly file: string;
              readonly sha256: string;
            }
          | undefined;
        if (options.includeNode) {
          mkdirSync(path.join(runtimeDir, "node", "bin"), { recursive: true });
          fixtureNode(path.join(runtimeDir, "node", "bin", "node"));
          nodeManifest = {
            version: NODE_RUNTIME_VERSION,
            file: "node/bin/node",
            sha256: sha256Hex(readFileSync(process.execPath)),
          };
        }
        writeFileSync(
          path.join(runtimeDir, "manifest.json"),
          JSON.stringify({
            target,
            sourceCommit: "a".repeat(40),
            sourceArchiveSha256: options.runtimeDigest,
            layout: "directory",
            directory: {
              file: "runtime/files.json",
              sha256: sha256Hex(filesJson),
            },
            ...(nodeManifest ? { node: nodeManifest } : {}),
          }),
        );
      }
    }
    return { staged, resourcesDir, installerDir, runtimeDir };
  };

  const buildLocalmodelsArchive = (root: string) => {
    const pkg = path.join(root, "kit", "package");
    mkdirSync(path.join(pkg, "python"), { recursive: true });
    mkdirSync(path.join(pkg, "modules", "localmodels"), { recursive: true });
    writeFileSync(path.join(pkg, "python", "python"), "py", { mode: 0o755 });
    writeFileSync(
      path.join(pkg, "modules", "localmodels", "__init__.py"),
      '__version__ = "0.2.10"',
    );
    writeFileSync(
      path.join(pkg, "modules", "localmodels", "inference.py"),
      "# adapter",
    );
    writeFileSync(
      path.join(pkg, "modules", "localmodels", "engine-update-policy.json"),
      "{}",
    );
    const manifestBody = JSON.stringify({
      schemaVersion: 1,
      platform: process.platform,
      arch: process.arch,
      sourceCommit: "a".repeat(40),
      python: "python/python",
      moduleDir: "modules",
      assets: {
        "python/python": sha256Hex("py"),
        "modules/localmodels/__init__.py": sha256Hex('__version__ = "0.2.10"'),
        "modules/localmodels/inference.py": sha256Hex("# adapter"),
        "modules/localmodels/engine-update-policy.json": sha256Hex("{}"),
      },
    });
    writeFileSync(path.join(pkg, "tool.json"), manifestBody);
    const tgz = path.join(root, "localmodels.tgz");
    execFileSync(
      tarCommand(),
      ["-czf", tgz, "-C", path.join(root, "kit"), "package"],
      { env: { ...process.env, COPYFILE_DISABLE: "1" } },
    );
    const bytes = readFileSync(tgz);
    return {
      bytes,
      sha256: sha256Hex(bytes),
      manifestSha256: sha256Hex(manifestBody),
    };
  };

  it.skipIf(process.platform !== "darwin")(
    "clears macOS quarantine from copied runtime files when present and handles clean bundles",
    async () => {
      for (const quarantined of [true, false]) {
        const f = fixture();
        const archive = sourceArchive(f.root);
        const installer = path.join(f.root, "installer");
        const { runtimeDir } = buildStagedUpdateBundle(f.root, {
          target: "darwin-arm64",
          installerDir: installer,
          platform: "darwin",
          arch: "arm64",
          nativeSources: [{ target: "darwin-arm64" }],
          source: archive,
          runtimeDigest: archive.sha256,
          includeTool: false,
          includeNode: true,
        });
        if (quarantined) {
          execFileSync("/usr/bin/xattr", [
            "-w",
            "com.apple.quarantine",
            "0081;66000000;Chrome;",
            path.join(runtimeDir, "runtime"),
          ]);
          execFileSync("/usr/bin/xattr", [
            "-w",
            "com.apple.quarantine",
            "0081;66000000;Chrome;",
            path.join(runtimeDir, "runtime", "web", "static-host.mjs"),
          ]);
        }
        await new LocalServerModule({
          home: f.home,
          version: APP_VERSION,
          installerDirectory: installer,
          platform: "darwin",
          arch: "arm64",
          freeBytes: 1,
          sourceArchive: {
            file: "source/linger.tar.gz",
            sha256: archive.sha256,
          },
          signIn: f.signIn,
        })
          .begin()
          .catch(() => undefined);
        const offline = path.join(
          f.home,
          "desktop",
          "source",
          archive.sha256.slice(0, 16),
          ".simplexai-runtime",
          "offline",
        );
        const copiedScript = path.join(offline, "web", "static-host.mjs");
        expect(existsSync(copiedScript)).toBe(true);
        expect(existsSync(path.join(offline, "verified.json"))).toBe(true);
        expect(() =>
          execFileSync(
            "/usr/bin/xattr",
            ["-p", "com.apple.quarantine", copiedScript],
            { stdio: "pipe" },
          ),
        ).toThrow();
      }
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "clears macOS quarantine from a copied shared Node.js binary when present",
    async () => {
      const nodeDir = (home: string) =>
        path.join(home, "desktop", "node", `v${NODE_RUNTIME_VERSION}`);
      const f = fixture({}, {}, (home) =>
        rmSync(nodeDir(home), { recursive: true, force: true }),
      );
      const resources = path.join(
        f.root,
        "Linger.app",
        "Contents",
        "Resources",
      );
      const installer = path.join(resources, "app", "dist", "installer");
      mkdirSync(installer, { recursive: true });
      writeFileSync(
        path.join(installer, "installer.js"),
        readFileSync(path.join(f.root, "installer", "installer.js")),
      );
      writeFileSync(
        path.join(installer, "distribution.json"),
        JSON.stringify({
          platform: "darwin",
          arch: "arm64",
          nativeSources: [{ target: "darwin-arm64" }],
        }),
      );
      const sharedNode = path.join(resources, "runtime", "bin", "node");
      mkdirSync(path.dirname(sharedNode), { recursive: true });
      const nodeBytes = Buffer.from("#!/bin/sh\nexit 1\n");
      writeFileSync(sharedNode, nodeBytes, { mode: 0o755 });
      execFileSync("/usr/bin/xattr", [
        "-w",
        "com.apple.quarantine",
        "0081;66000000;Chrome;",
        sharedNode,
      ]);
      const bundle = path.join(installer, "native", "runtime-darwin-arm64");
      mkdirSync(bundle, { recursive: true });
      writeFileSync(
        path.join(bundle, "manifest.json"),
        JSON.stringify({
          target: "darwin-arm64",
          sourceArchiveSha256: "a".repeat(64),
          layout: "directory",
          node: {
            version: NODE_RUNTIME_VERSION,
            shared: true,
            binary: "runtime/bin/node",
            sha256: sha256Hex(nodeBytes),
            bytes: nodeBytes.length,
          },
        }),
      );
      const archive = sourceArchive(f.root);
      mkdirSync(path.join(installer, "source"), { recursive: true });
      writeFileSync(
        path.join(installer, "source", "linger.tar.gz"),
        archive.bytes,
      );
      await new LocalServerModule({
        home: f.home,
        version: APP_VERSION,
        installerDirectory: installer,
        platform: "darwin",
        arch: "arm64",
        freeBytes: 1,
        sourceArchive: { file: "source/linger.tar.gz", sha256: archive.sha256 },
        signIn: f.signIn,
      })
        .begin()
        .catch(() => undefined);
      const copied = path.join(nodeDir(f.home), "bin", "node");
      expect(existsSync(copied)).toBe(true);
      expect(() =>
        execFileSync("/usr/bin/xattr", ["-p", "com.apple.quarantine", copied], {
          stdio: "pipe",
        }),
      ).toThrow();
    },
  );

  function saveModelSource(
    home: string,
    mode: "byok" | "subscription" | "local",
  ) {
    const state = path.join(home, "runtime/localmodels/state");
    mkdirSync(state, { recursive: true });
    writeFileSync(
      path.join(state, "model-source.json"),
      JSON.stringify({
        schema: "localmodels.model-source/v1",
        mode,
        runtime: mode === "subscription" ? "codex" : "pi",
        environment: {},
      }),
      { mode: 0o600 },
    );
  }

  it("pre-fetches localmodelsTool from a staged app bundle for locally enrolled installations", async () => {
    const info = vi.spyOn(silentLog, "info");
    try {
      const root = tempDirectory();
      const tool = buildLocalmodelsArchive(root);
      const { staged } = buildStagedUpdateBundle(root, {
        toolBytes: tool.bytes,
        toolSha256: tool.sha256,
        toolManifestSha256: tool.manifestSha256,
      });
      const toolSource = {
        url: "https://cdn.example/localmodels.tgz",
        sha256: tool.sha256,
        bytes: tool.bytes.length,
        sourceCommit: "a".repeat(40),
        manifestSha256: tool.manifestSha256,
      };

      let fetchCalls = 0;
      const fetcher = (async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === toolSource.url) {
          fetchCalls += 1;
          return new Response(tool.bytes, {
            headers: { "content-length": String(tool.bytes.length) },
          });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch;

      // Without a local installation record, nothing is downloaded.
      const unconfigured = fixture(
        { platform: process.platform, arch: process.arch, fetch: fetcher },
        {},
      );
      await unconfigured.host.start();
      await unconfigured.module.prepareUpdateTool(
        staged,
        new AbortController().signal,
      );
      expect(fetchCalls).toBe(0);
      await unconfigured.host.stop("quit");

      // Enrolled local installation pre-fetches into its configured home.
      const customHome = path.join(tempDirectory(), "custom-home");
      mkdirSync(path.join(customHome, "tools", "localmodels"), {
        recursive: true,
      });
      mkdirSync(path.dirname(regionFile(customHome)), { recursive: true });
      writeFileSync(
        regionFile(customHome),
        JSON.stringify({
          schema: REGION_SCHEMA,
          region: "global",
          resolved_at: new Date().toISOString(),
          method: "probe",
        }),
      );
      const f = fixture(
        { platform: process.platform, arch: process.arch, fetch: fetcher },
        enrolled,
        (home) => {
          mkdirSync(path.join(home, "desktop"), { recursive: true });
          writeFileSync(
            path.join(home, "desktop", "local-server.json"),
            JSON.stringify({
              home: customHome,
              repo: "/source",
              origin: "http://localhost:3000",
            }),
          );
        },
      );
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      for (const mode of ["subscription", "byok"] as const) {
        saveModelSource(customHome, mode);
        await f.module.prepareUpdateTool(staged, new AbortController().signal);
        expect(fetchCalls).toBe(0);
      }
      saveModelSource(customHome, "local");
      await f.module.prepareUpdateTool(staged, new AbortController().signal);
      expect(fetchCalls).toBe(1);
      expect(info).toHaveBeenCalledWith(
        "local_server.update_tool_prepared",
        expect.objectContaining({
          sha256: toolSource.sha256.slice(0, 12),
        }),
      );

      // Re-using the cached kit later (repeat prepare or ensureLocalmodelsTool) makes zero network requests.
      await f.module.prepareUpdateTool(staged, new AbortController().signal);
      const resolved = await ensureLocalmodelsTool(
        customHome,
        {},
        { source: toolSource },
      );
      expect(resolved.moduleDir).toBe(
        path.join(
          customHome,
          "tools",
          "localmodels",
          toolSource.sha256,
          "modules",
        ),
      );
      expect(fetchCalls).toBe(1);
      await f.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
    }
  });

  function savedModelSource(
    home: string,
    mode: "subscription" | "byok" | "local",
  ) {
    const state = localmodelsStateDirectory(home);
    mkdirSync(state, { recursive: true });
    writeFileSync(
      path.join(state, "model-source.json"),
      JSON.stringify({
        schema: "localmodels.model-source/v1",
        mode,
        runtime: mode === "subscription" ? "claude" : "pi",
        environment: {},
      }),
      { mode: 0o600 },
    );
  }

  it.each(["byok", "subscription"] as const)(
    "maintains an installed Kit independently of %s chat",
    async (mode) => {
      const f = fixture({}, enrolled);
      savedModelSource(f.home, mode);
      expect(await f.module.maintainsLocalModels()).toBe(false);
      const tools = path.join(f.home, "tools", "localmodels");
      mkdirSync(tools, { recursive: true });
      writeFileSync(path.join(tools, "bundled.json"), "{}");
      expect(await f.module.maintainsLocalModels()).toBe(true);
      expect(await f.module.usesLocalModels()).toBe(false);
    },
  );

  function withPreviousKit(f: ReturnType<typeof fixture>) {
    const previous = path.join(f.home, "tools", "localmodels", "1".repeat(64));
    const python = path.join(previous, "python3");
    const modules = path.join(previous, "modules");
    mkdirSync(path.join(modules, "localmodels"), { recursive: true });
    writeFileSync(
      path.join(modules, "localmodels", "__init__.py"),
      '__version__ = "0.2.10rc1"',
    );
    writeFileSync(
      path.join(modules, "localmodels", "inference.py"),
      "# adapter",
    );
    writeFileSync(
      path.join(modules, "localmodels", "engine-update-policy.json"),
      "{}",
    );
    writeFileSync(python, "#!/bin/sh\n", { mode: 0o700 });
    writeFileSync(path.join(previous, "tool.json"), '{"schemaVersion":1}');
    f.host.ctx.config.update({
      runtimeEnvironment: {
        ...f.host.ctx.config.get().runtimeEnvironment,
        LINGER_LOCALMODELS_PYTHON: python,
        LINGER_LOCALMODELS_MODULE_DIR: modules,
        LINGER_LOCALMODELS_STATE: path.join(
          f.home,
          "runtime",
          "localmodels",
          "state",
        ),
        LINGER_LOCALMODELS_BASE_DIR: path.join(
          f.home,
          "runtime",
          "localmodels",
          "models",
        ),
      },
    });
    return { python, modules };
  }

  it.each(["missing", "below minimum"])(
    "waits for a verified Kit before Ready when the installed Kit is %s",
    async (state) => {
      const info = vi.spyOn(silentLog, "info");
      try {
        const root = tempDirectory();
        const tool = buildLocalmodelsArchive(root);
        const toolSource = {
          url: "https://cdn.example/localmodels-bg.tgz",
          version: "0.2.10",
          sha256: tool.sha256,
          bytes: tool.bytes.length,
          sourceCommit: "a".repeat(40),
          manifestSha256: tool.manifestSha256,
        };
        let releaseDownload!: () => void;
        const downloadStarted = new Promise<void>((resolve) => {
          const ready = resolve;
          releaseDownload = ready;
        });
        let downloadGateResolve!: () => void;
        const downloadGate = new Promise<void>((resolve) => {
          downloadGateResolve = resolve;
        });
        let fetchCalls = 0;
        const fetcher = (async (input: string | URL | Request) => {
          const url = String(input instanceof Request ? input.url : input);
          if (url === toolSource.url) {
            fetchCalls += 1;
            releaseDownload();
            await downloadGate;
            return new Response(tool.bytes, {
              headers: { "content-length": String(tool.bytes.length) },
            });
          }
          return new Response(null, { status: 404 });
        }) as typeof fetch;

        const f = fixture(
          { platform: process.platform, arch: process.arch, fetch: fetcher },
          {
            ...enrolled,
            runtimeEnvironment: {
              LINGER_PI_PATH: "/home/runtime/bundled-pi/bin/pi",
            },
          },
          (home) => {
            savedModelSource(home, "local");
            writeFileSync(
              path.join(path.dirname(home), "installer", "distribution.json"),
              JSON.stringify({
                platform: process.platform,
                arch: process.arch,
                nativeSources: [
                  { target: `${process.platform}-${process.arch}` },
                ],
                localmodelsTool: toolSource,
              }),
            );
            mkdirSync(path.join(home, "desktop"), { recursive: true });
            mkdirSync(path.dirname(regionFile(home)), { recursive: true });
            writeFileSync(
              regionFile(home),
              JSON.stringify({
                schema: REGION_SCHEMA,
                region: "global",
                resolved_at: new Date().toISOString(),
                method: "probe",
              }),
            );
            writeFileSync(
              path.join(home, "desktop", "local-server.json"),
              JSON.stringify({
                home,
                repo: "/source",
                origin: "http://localhost:3000",
              }),
            );
          },
        );
        const previous =
          state === "below minimum" ? withPreviousKit(f) : undefined;
        if (previous) {
          writeFileSync(
            path.join(previous.modules, "localmodels", "__init__.py"),
            '__version__ = "0.2.5rc1"',
          );
        }
        const runtimeEvents: number[] = [];
        const offRuntime = f.bus.on("computer.runtime", () => {
          runtimeEvents.push(Date.now());
        });
        try {
          await f.host.start();
          await downloadStarted;
          expect(f.module.status().phase).not.toBe("ready");
          expect(fetchCalls).toBe(1);
          expect(f.config().runtimeEnvironment?.LINGER_LOCALMODELS_PYTHON).toBe(
            previous?.python,
          );

          downloadGateResolve();
          await waitForInstaller(() =>
            expect(
              f.config().runtimeEnvironment?.LINGER_LOCALMODELS_MODULE_DIR,
            ).toBe(
              path.join(
                f.home,
                "tools",
                "localmodels",
                toolSource.sha256,
                "modules",
              ),
            ),
          );
          expect(
            f.config().runtimeEnvironment?.LINGER_LOCALMODELS_PYTHON,
          ).toBeTruthy();
          expect(f.config().runtimeEnvironment?.LINGER_LOCALMODELS_STATE).toBe(
            path.join(f.home, "runtime", "localmodels", "state"),
          );
          expect(
            f.config().runtimeEnvironment?.LINGER_LOCALMODELS_BASE_DIR,
          ).toBe(path.join(f.home, "runtime", "localmodels", "models"));
          expect(f.config().runtimeEnvironment?.LINGER_PI_PATH).toBe(
            "/home/runtime/bundled-pi/bin/pi",
          );
          expect(runtimeEvents.length).toBeGreaterThanOrEqual(1);
          await waitForInstaller(() =>
            expect(f.module.status().phase).toBe("ready"),
          );
          expect(fetchCalls).toBe(1);
        } finally {
          offRuntime();
          downloadGateResolve();
          await f.host.stop("quit");
        }
      } finally {
        restoreSpyIfCurrent(silentLog, "info", info);
      }
    },
  );

  it.each([
    ["byok", "0.2.5"],
    ["subscription", "0.2.6"],
    ["byok", "0.2.10rc1"],
  ] as const)(
    "preserves installed Kit paths across offline %s resume with %s without extra daemon restarts",
    async (source, version) => {
      const info = vi.spyOn(silentLog, "info");
      const warn = vi.spyOn(silentLog, "warn");
      try {
        const oldSha = "1".repeat(64);
        const newSha = "2".repeat(64);
        const toolSource = {
          url: "https://cdn.example/localmodels-new-offline.tgz",
          sha256: newSha,
          bytes: 128,
          version: "0.2.10",
          sourceCommit: "a".repeat(40),
          manifestSha256: "c".repeat(64),
        };
        const isOnline = vi.fn(() => false);
        let downloads = 0;
        const fetcher = (async (input: string | URL | Request) => {
          if (
            String(input instanceof Request ? input.url : input) ===
            toolSource.url
          )
            downloads++;
          return new Response("not found", { status: 404 });
        }) as typeof fetch;

        let preservedPaths!: {
          LINGER_LOCALMODELS_PYTHON: string;
          LINGER_LOCALMODELS_MODULE_DIR: string;
          LINGER_LOCALMODELS_STATE: string;
          LINGER_LOCALMODELS_BASE_DIR: string;
        };

        const f = fixture(
          {
            platform: process.platform,
            arch: process.arch,
            isOnline,
            fetch: fetcher,
          },
          enrolled,
          (home) => {
            const oldKitDir = path.join(home, "tools", "localmodels", oldSha);
            const oldPy = path.join(oldKitDir, "python", "bin", "python3");
            const oldMod = path.join(oldKitDir, "modules");
            mkdirSync(path.dirname(oldPy), { recursive: true });
            mkdirSync(path.join(oldMod, "localmodels"), { recursive: true });
            writeFileSync(
              path.join(oldMod, "localmodels", "__init__.py"),
              `__version__ = "${version}"`,
            );
            if (version === "0.2.10rc1") {
              writeFileSync(
                path.join(oldMod, "localmodels", "inference.py"),
                "# adapter",
              );
              writeFileSync(
                path.join(oldMod, "localmodels", "engine-update-policy.json"),
                "{}",
              );
            }
            writeFileSync(oldPy, "#!/bin/sh\n", { mode: 0o700 });
            writeFileSync(
              path.join(oldKitDir, "tool.json"),
              '{"schemaVersion":1}',
            );
            preservedPaths = {
              LINGER_LOCALMODELS_PYTHON: oldPy,
              LINGER_LOCALMODELS_MODULE_DIR: oldMod,
              LINGER_LOCALMODELS_STATE: path.join(
                home,
                "runtime",
                "localmodels",
                "state",
              ),
              LINGER_LOCALMODELS_BASE_DIR: path.join(
                home,
                "runtime",
                "localmodels",
                "models",
              ),
            };
            writeFileSync(
              path.join(path.dirname(home), "installer", "distribution.json"),
              JSON.stringify({
                platform: process.platform,
                arch: process.arch,
                nativeSources: [
                  { target: `${process.platform}-${process.arch}` },
                ],
                localmodelsTool: toolSource,
              }),
            );
            mkdirSync(path.join(home, "desktop"), { recursive: true });
            mkdirSync(path.dirname(regionFile(home)), { recursive: true });
            writeFileSync(
              regionFile(home),
              JSON.stringify({
                schema: REGION_SCHEMA,
                region: "global",
                resolved_at: new Date().toISOString(),
                method: "probe",
              }),
            );
            writeFileSync(
              path.join(home, "desktop", "local-server.json"),
              JSON.stringify({
                home,
                repo: "/source",
                origin: "http://localhost:3000",
              }),
            );
            // Simulate BYOK --resume omitting LINGER_LOCALMODELS_* when new pin is not staged.
            writeFileSync(
              path.join(home, "resume-runtime.json"),
              JSON.stringify({
                setupChoice: "byok",
                environment: {
                  LINGER_PI_PATH: "/home/runtime/bundled-pi/bin/pi",
                },
              }),
            );
          },
        );
        f.host.ctx.config.update({
          runtimeEnvironment: {
            LINGER_PI_PATH: "/home/runtime/bundled-pi/bin/pi",
            ...preservedPaths,
          },
        });
        const runtimeEvents = vi.fn();
        const offRuntime = f.bus.on("computer.runtime", runtimeEvents);
        try {
          savedModelSource(f.home, source);
          await f.host.start();
          await waitForInstaller(() =>
            expect(f.module.status().phase).toBe("ready"),
          );
          await vi.waitFor(() => expect(isOnline).toHaveBeenCalled());
          expect(downloads).toBe(0);
          expect(warn).not.toHaveBeenCalledWith(
            "local_server.background_tool_failed",
            expect.anything(),
          );
          // Preserved kit paths stay intact and zero intermediate daemon restarts occurred.
          expect(f.config().runtimeEnvironment).toEqual({
            LINGER_PI_PATH: "/home/runtime/bundled-pi/bin/pi",
            ...preservedPaths,
          });
          expect(runtimeEvents).not.toHaveBeenCalled();
          expect(info).toHaveBeenCalledWith(
            "local_server.runtime_tool_preserved",
            expect.objectContaining({
              module_dir: preservedPaths.LINGER_LOCALMODELS_MODULE_DIR,
            }),
          );
        } finally {
          offRuntime();
          await f.host.stop("quit");
        }
      } finally {
        restoreSpyIfCurrent(silentLog, "info", info);
        restoreSpyIfCurrent(silentLog, "warn", warn);
      }
    },
  );

  it.each(["local", "byok", "subscription"] as const)(
    "preserves the installed Kit during %s resume and switches atomically to the new pin online",
    (mode) => checkOnlineKitUpgrade(mode),
  );

  it("continues an interrupted Kit repair on BYOK resume when back online", () =>
    checkOnlineKitUpgrade("byok", true));

  async function checkOnlineKitUpgrade(
    mode: "local" | "byok" | "subscription",
    pendingRepair = false,
  ) {
    const info = vi.spyOn(silentLog, "info");
    try {
      const root = tempDirectory();
      const newTool = buildLocalmodelsArchive(root);
      const oldSha = "3".repeat(64);
      const toolSource = {
        url: "https://cdn.example/localmodels-upgrade.tgz",
        sha256: newTool.sha256,
        bytes: newTool.bytes.length,
        version: "0.2.10",
        sourceCommit: "a".repeat(40),
        manifestSha256: newTool.manifestSha256,
      };
      let releaseDownload!: () => void;
      const downloadStarted = new Promise<void>((resolve) => {
        releaseDownload = resolve;
      });
      let downloadGateResolve!: () => void;
      const downloadGate = new Promise<void>((resolve) => {
        downloadGateResolve = resolve;
      });
      const fetcher = (async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === toolSource.url) {
          releaseDownload();
          await downloadGate;
          return new Response(newTool.bytes, {
            headers: { "content-length": String(newTool.bytes.length) },
          });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch;

      let oldPaths!: {
        LINGER_LOCALMODELS_PYTHON: string;
        LINGER_LOCALMODELS_MODULE_DIR: string;
        LINGER_LOCALMODELS_STATE: string;
        LINGER_LOCALMODELS_BASE_DIR: string;
      };

      const f = fixture(
        { platform: process.platform, arch: process.arch, fetch: fetcher },
        enrolled,
        (home) => {
          const oldKitDir = path.join(home, "tools", "localmodels", oldSha);
          const oldPy = path.join(oldKitDir, "python", "bin", "python3");
          const oldMod = path.join(oldKitDir, "modules");
          mkdirSync(path.dirname(oldPy), { recursive: true });
          mkdirSync(path.join(oldMod, "localmodels"), { recursive: true });
          writeFileSync(
            path.join(oldMod, "localmodels", "__init__.py"),
            '__version__ = "0.2.10rc1"',
          );
          writeFileSync(
            path.join(oldMod, "localmodels", "inference.py"),
            "# adapter",
          );
          writeFileSync(
            path.join(oldMod, "localmodels", "engine-update-policy.json"),
            "{}",
          );
          writeFileSync(oldPy, "#!/bin/sh\n", { mode: 0o700 });
          writeFileSync(
            path.join(oldKitDir, "tool.json"),
            '{"schemaVersion":1}',
          );
          oldPaths = {
            LINGER_LOCALMODELS_PYTHON: oldPy,
            LINGER_LOCALMODELS_MODULE_DIR: oldMod,
            LINGER_LOCALMODELS_STATE: path.join(
              home,
              "runtime",
              "localmodels",
              "state",
            ),
            LINGER_LOCALMODELS_BASE_DIR: path.join(
              home,
              "runtime",
              "localmodels",
              "models",
            ),
          };
          writeFileSync(
            path.join(path.dirname(home), "installer", "distribution.json"),
            JSON.stringify({
              platform: process.platform,
              arch: process.arch,
              nativeSources: [
                { target: `${process.platform}-${process.arch}` },
              ],
              localmodelsTool: toolSource,
            }),
          );
          mkdirSync(path.join(home, "desktop"), { recursive: true });
          mkdirSync(path.dirname(regionFile(home)), { recursive: true });
          writeFileSync(
            regionFile(home),
            JSON.stringify({
              schema: REGION_SCHEMA,
              region: "global",
              resolved_at: new Date().toISOString(),
              method: "probe",
            }),
          );
          writeFileSync(
            path.join(home, "desktop", "local-server.json"),
            JSON.stringify({
              home,
              repo: "/source",
              origin: "http://localhost:3000",
            }),
          );
          writeFileSync(
            path.join(home, "resume-runtime.json"),
            JSON.stringify({
              setupChoice: "byok",
              environment: {
                LINGER_PI_PATH: "/home/runtime/bundled-pi/bin/pi",
              },
            }),
          );
        },
      );
      f.host.ctx.config.update({
        pendingKitRepairHome: pendingRepair ? f.home : undefined,
        runtimeEnvironment: {
          LINGER_PI_PATH: "/home/runtime/bundled-pi/bin/pi",
          ...(pendingRepair ? {} : oldPaths),
        },
      });
      const runtimeEvents = vi.fn();
      const offRuntime = f.bus.on("computer.runtime", runtimeEvents);
      try {
        savedModelSource(f.home, mode);
        await f.host.start();
        await waitForInstaller(() =>
          expect(f.module.status().phase).toBe("ready"),
        );
        await downloadStarted;
        // While downloading the new kit, old paths remain intact and zero daemon restarts happened.
        expect(
          f.config().runtimeEnvironment?.LINGER_LOCALMODELS_MODULE_DIR,
        ).toBe(
          pendingRepair ? undefined : oldPaths.LINGER_LOCALMODELS_MODULE_DIR,
        );
        expect(runtimeEvents).not.toHaveBeenCalled();

        downloadGateResolve();
        await waitForInstaller(() =>
          expect(
            f.config().runtimeEnvironment?.LINGER_LOCALMODELS_MODULE_DIR,
          ).toBe(
            path.join(
              f.home,
              "tools",
              "localmodels",
              toolSource.sha256,
              "modules",
            ),
          ),
        );
        expect(f.config().pendingKitRepairHome).toBeUndefined();
        // Exactly one atomic switch to the newly staged kit.
        expect(runtimeEvents).toHaveBeenCalledTimes(1);
        expect(info).toHaveBeenCalledWith(
          "local_server.background_tool_ready",
          expect.objectContaining({
            sha256: toolSource.sha256.slice(0, 12),
            origin: "bundled",
            version: "0.2.10",
            reason: "no_active_record",
            retiredStale: false,
          }),
        );
      } finally {
        offRuntime();
        downloadGateResolve();
        await f.host.stop("quit");
      }
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
    }
  }

  it("repairs an incomplete Kit before Ready when resume omits tool paths", async () => {
    const info = vi.spyOn(silentLog, "info");
    const warn = vi.spyOn(silentLog, "warn");
    try {
      const root = tempDirectory();
      const archive = buildLocalmodelsArchive(root);
      const toolSource = {
        url: "https://cdn.example/localmodels-repair.tgz",
        sha256: archive.sha256,
        bytes: archive.bytes.length,
        version: "0.2.10",
        sourceCommit: "a".repeat(40),
        manifestSha256: archive.manifestSha256,
      };
      let fetchCalls = 0;
      const fetcher = ((input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === toolSource.url) {
          fetchCalls += 1;
          return Promise.resolve(
            new Response(archive.bytes, {
              headers: { "content-length": String(archive.bytes.length) },
            }),
          );
        }
        return Promise.resolve(new Response(null, { status: 404 }));
      }) as typeof fetch;

      let targetPaths!: {
        LINGER_LOCALMODELS_PYTHON: string;
        LINGER_LOCALMODELS_MODULE_DIR: string;
        LINGER_LOCALMODELS_STATE: string;
        LINGER_LOCALMODELS_BASE_DIR: string;
      };
      const f = fixture(
        { platform: process.platform, arch: process.arch, fetch: fetcher },
        enrolled,
        (home) => {
          savedModelSource(home, "local");
          // Pre-populate a damaged kit at the exact target sha256 where python,
          // modules, and tool.json exist on disk, but stamps/manifest are
          // corrupted so --resume's installedPinnedTool omitted the tool.
          const toolsDir = path.join(home, "tools");
          const localmodelsDir = path.join(toolsDir, "localmodels");
          const targetKitDir = path.join(localmodelsDir, toolSource.sha256);
          const targetPy = path.join(targetKitDir, "python", "python");
          const targetMod = path.join(targetKitDir, "modules");
          mkdirSync(path.dirname(targetPy), { recursive: true, mode: 0o700 });
          mkdirSync(targetMod, { recursive: true, mode: 0o700 });
          if (process.platform !== "win32") {
            chmodSync(toolsDir, 0o700);
            chmodSync(localmodelsDir, 0o700);
            chmodSync(targetKitDir, 0o700);
          }
          writeFileSync(targetPy, "corrupted-python", { mode: 0o700 });
          writeFileSync(
            path.join(targetKitDir, "tool.json"),
            '{"schemaVersion":1,"corrupt":true}',
          );
          targetPaths = {
            LINGER_LOCALMODELS_PYTHON: targetPy,
            LINGER_LOCALMODELS_MODULE_DIR: targetMod,
            LINGER_LOCALMODELS_STATE: path.join(
              home,
              "runtime",
              "localmodels",
              "state",
            ),
            LINGER_LOCALMODELS_BASE_DIR: path.join(
              home,
              "runtime",
              "localmodels",
              "models",
            ),
          };
          writeFileSync(
            path.join(path.dirname(home), "installer", "distribution.json"),
            JSON.stringify({
              platform: process.platform,
              arch: process.arch,
              nativeSources: [
                { target: `${process.platform}-${process.arch}` },
              ],
              localmodelsTool: toolSource,
            }),
          );
          mkdirSync(path.join(home, "desktop"), { recursive: true });
          mkdirSync(path.dirname(regionFile(home)), { recursive: true });
          writeFileSync(
            regionFile(home),
            JSON.stringify({
              schema: REGION_SCHEMA,
              region: "global",
              resolved_at: new Date().toISOString(),
              method: "probe",
            }),
          );
          writeFileSync(
            path.join(home, "desktop", "local-server.json"),
            JSON.stringify({
              home,
              repo: "/source",
              origin: "http://localhost:3000",
            }),
          );
          writeFileSync(
            path.join(home, "resume-runtime.json"),
            JSON.stringify({
              setupChoice: "byok",
              environment: {
                LINGER_PI_PATH: "/home/runtime/bundled-pi/bin/pi",
              },
            }),
          );
        },
      );
      f.host.ctx.config.update({
        runtimeEnvironment: {
          LINGER_PI_PATH: "/home/runtime/bundled-pi/bin/pi",
          ...targetPaths,
        },
      });
      const runtimeEvents = vi.fn();
      const offRuntime = f.bus.on("computer.runtime", runtimeEvents);
      try {
        await f.host.start();
        await waitForInstaller(() => {
          expect(warn.mock.calls).toEqual([]);
          expect(f.module.status().phase).toBe("ready");
        });
        expect(info).not.toHaveBeenCalledWith(
          "local_server.background_tool_ready",
          expect.anything(),
        );
        expect(fetchCalls).toBe(1);
        expect(runtimeEvents).toHaveBeenCalledTimes(1);
        expect(
          readFileSync(targetPaths.LINGER_LOCALMODELS_PYTHON, "utf8"),
        ).toBe("py");
      } finally {
        offRuntime();
        await f.host.stop("quit");
      }
    } finally {
      restoreSpyIfCurrent(silentLog, "warn", warn);
      restoreSpyIfCurrent(silentLog, "info", info);
    }
  });

  it("does not log repaired=true or restart daemon when repeat resume omits tool paths for an already-valid kit", async () => {
    const info = vi.spyOn(silentLog, "info");
    const warn = vi.spyOn(silentLog, "warn");
    try {
      const root = tempDirectory();
      const archive = buildLocalmodelsArchive(root);
      const toolSource = {
        url: "https://cdn.example/localmodels-valid-reuse.tgz",
        sha256: archive.sha256,
        bytes: archive.bytes.length,
        version: "0.2.10",
        sourceCommit: "a".repeat(40),
        manifestSha256: archive.manifestSha256,
      };
      let fetchCalls = 0;
      const stageFetcher = ((input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === toolSource.url) {
          fetchCalls += 1;
          return Promise.resolve(
            new Response(archive.bytes, {
              headers: { "content-length": String(archive.bytes.length) },
            }),
          );
        }
        return Promise.resolve(new Response(null, { status: 404 }));
      }) as typeof fetch;

      const f = fixture(
        { platform: process.platform, arch: process.arch, fetch: stageFetcher },
        enrolled,
        (home) => {
          writeFileSync(
            path.join(path.dirname(home), "installer", "distribution.json"),
            JSON.stringify({
              platform: process.platform,
              arch: process.arch,
              nativeSources: [
                { target: `${process.platform}-${process.arch}` },
              ],
              localmodelsTool: toolSource,
            }),
          );
          mkdirSync(path.join(home, "desktop"), { recursive: true });
          mkdirSync(path.dirname(regionFile(home)), { recursive: true });
          writeFileSync(
            regionFile(home),
            JSON.stringify({
              schema: REGION_SCHEMA,
              region: "global",
              resolved_at: new Date().toISOString(),
              method: "probe",
            }),
          );
          writeFileSync(
            path.join(home, "desktop", "local-server.json"),
            JSON.stringify({
              home,
              repo: "/source",
              origin: "http://localhost:3000",
            }),
          );
          writeFileSync(
            path.join(home, "resume-runtime.json"),
            JSON.stringify({
              setupChoice: "byok",
              environment: {
                LINGER_PI_PATH: "/home/runtime/bundled-pi/bin/pi",
              },
            }),
          );
        },
      );

      // Pre-stage a completely valid kit on disk so background verification
      // reuses it in place with zero downloads or repairs.
      const staged = await ensureLocalmodelsTool(
        f.home,
        {},
        { source: toolSource, origin: "bundled", fetcher: stageFetcher },
      );
      expect(staged.changed).toBe(true);
      fetchCalls = 0;

      f.host.ctx.config.update({
        runtimeEnvironment: {
          LINGER_PI_PATH: "/home/runtime/bundled-pi/bin/pi",
          LINGER_LOCALMODELS_PYTHON: staged.python,
          LINGER_LOCALMODELS_MODULE_DIR: staged.moduleDir,
          LINGER_LOCALMODELS_STATE: path.join(
            f.home,
            "runtime",
            "localmodels",
            "state",
          ),
          LINGER_LOCALMODELS_BASE_DIR: path.join(
            f.home,
            "runtime",
            "localmodels",
            "models",
          ),
        },
      });
      const runtimeEvents = vi.fn();
      const offRuntime = f.bus.on("computer.runtime", runtimeEvents);
      try {
        await f.host.start();
        await waitForInstaller(() =>
          expect(f.module.status().phase).toBe("ready"),
        );
        // Allow the background task to complete its on-disk verification pass.
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(fetchCalls).toBe(0);
        expect(warn.mock.calls).toEqual([]);
        expect(
          info.mock.calls.filter(
            ([event]) => event === "local_server.background_tool_ready",
          ),
        ).toEqual([]);
        expect(runtimeEvents).not.toHaveBeenCalled();
      } finally {
        offRuntime();
        await f.host.stop("quit");
      }
    } finally {
      restoreSpyIfCurrent(silentLog, "warn", warn);
      restoreSpyIfCurrent(silentLog, "info", info);
    }
  });

  it("cancels in-flight background localmodels staging during suspendRecovery and blockForManualRecovery", async () => {
    for (const mode of ["suspend", "block"] as const) {
      const info = vi.spyOn(silentLog, "info");
      try {
        const root = tempDirectory();
        const archive = buildLocalmodelsArchive(root);
        const toolSource = {
          url: `https://cdn.example/localmodels-${mode}.tgz`,
          sha256: archive.sha256,
          bytes: archive.bytes.length,
          version: "0.2.10",
          sourceCommit: "a".repeat(40),
          manifestSha256: archive.manifestSha256,
        };
        let resolveDownloadStarted!: () => void;
        const downloadStarted = new Promise<void>((resolve) => {
          resolveDownloadStarted = resolve;
        });
        let releaseDownload!: () => void;
        const downloadGate = new Promise<void>((resolve) => {
          releaseDownload = resolve;
        });
        let fetchSignalAborted = false;
        let abortCleanupFinished = false;
        let releaseAbortCleanup!: () => void;
        const abortCleanupGate = new Promise<void>((resolve) => {
          releaseAbortCleanup = resolve;
        });
        const fetcher = ((
          input: string | URL | Request,
          init?: RequestInit,
        ) => {
          const url = String(input instanceof Request ? input.url : input);
          if (url === toolSource.url) {
            resolveDownloadStarted();
            return new Promise<Response>((resolve, reject) => {
              const onAbort = () => {
                fetchSignalAborted = true;
                void abortCleanupGate.then(() => {
                  abortCleanupFinished = true;
                  reject(new DOMException("Aborted", "AbortError"));
                });
              };
              if (init?.signal?.aborted) {
                onAbort();
                return;
              }
              init?.signal?.addEventListener("abort", onAbort, { once: true });
              void downloadGate.then(() => {
                if (init?.signal?.aborted) return;
                resolve(
                  new Response(archive.bytes, {
                    headers: { "content-length": String(archive.bytes.length) },
                  }),
                );
              });
            });
          }
          return Promise.resolve(new Response(null, { status: 404 }));
        }) as typeof fetch;

        const f = fixture(
          { platform: process.platform, arch: process.arch, fetch: fetcher },
          enrolled,
          (home) => {
            writeFileSync(
              path.join(path.dirname(home), "installer", "distribution.json"),
              JSON.stringify({
                platform: process.platform,
                arch: process.arch,
                nativeSources: [
                  { target: `${process.platform}-${process.arch}` },
                ],
                localmodelsTool: toolSource,
              }),
            );
            mkdirSync(path.join(home, "desktop"), { recursive: true });
            mkdirSync(path.dirname(regionFile(home)), { recursive: true });
            writeFileSync(
              regionFile(home),
              JSON.stringify({
                schema: REGION_SCHEMA,
                region: "global",
                resolved_at: new Date().toISOString(),
                method: "probe",
              }),
            );
            writeFileSync(
              path.join(home, "desktop", "local-server.json"),
              JSON.stringify({
                home,
                repo: "/source",
                origin: "http://localhost:3000",
              }),
            );
            writeFileSync(
              path.join(home, "resume-runtime.json"),
              JSON.stringify({
                setupChoice: "byok",
                environment: {
                  LINGER_PI_PATH: "/home/runtime/bundled-pi/bin/pi",
                },
              }),
            );
          },
        );
        savedModelSource(f.home, "local");
        const previous = withPreviousKit(f);
        const runtimeEvents = vi.fn();
        const offRuntime = f.bus.on("computer.runtime", runtimeEvents);
        let releaseSuspend: (() => void) | undefined;
        try {
          await f.host.start();
          await waitForInstaller(() =>
            expect(f.module.status().phase).toBe("ready"),
          );
          await downloadStarted;
          // Ignore the initial startup computer.runtime emitted when --resume
          // adopted LINGER_PI_PATH; assert zero mutations/events after cancel.
          runtimeEvents.mockClear();

          if (mode === "suspend") {
            let suspendResolved = false;
            const suspendPromise = f.module
              .suspendRecovery("apply:0.2.8")
              .then((release) => {
                suspendResolved = true;
                return release;
              });
            await waitForInstaller(() => expect(fetchSignalAborted).toBe(true));
            // suspendRecovery must wait for the aborted background staging task
            // to unwind before yielding to a V2 release transition.
            await new Promise((resolve) => setTimeout(resolve, 40));
            expect(suspendResolved).toBe(false);
            releaseAbortCleanup();
            releaseSuspend = await suspendPromise;
            expect(abortCleanupFinished).toBe(true);
          } else {
            f.module.blockForManualRecovery("restore failed");
            expect(f.module.status().phase).toBe("failed");
            releaseAbortCleanup();
          }

          expect(fetchSignalAborted).toBe(true);
          releaseDownload();
          await new Promise((resolve) => setTimeout(resolve, 100));
          releaseSuspend?.();
          await new Promise((resolve) => setTimeout(resolve, 50));

          expect(
            f.config().runtimeEnvironment?.LINGER_LOCALMODELS_MODULE_DIR,
          ).toBe(previous.modules);
          expect(runtimeEvents).not.toHaveBeenCalled();
          expect(
            info.mock.calls.filter(
              ([event]) => event === "local_server.background_tool_ready",
            ),
          ).toEqual([]);
        } finally {
          offRuntime();
          releaseAbortCleanup();
          releaseDownload();
          releaseSuspend?.();
          await f.host.stop("quit");
        }
      } finally {
        restoreSpyIfCurrent(silentLog, "info", info);
      }
    }
  });

  it("resumes BYOK without staging a Kit when LINGER_LOCALMODELS_DEV_PYTHON is half-configured", async () => {
    const warn = vi.spyOn(silentLog, "warn");
    const prevDevPython = process.env.LINGER_LOCALMODELS_DEV_PYTHON;
    const prevDevModuleDir = process.env.LINGER_LOCALMODELS_DEV_MODULE_DIR;
    process.env.LINGER_LOCALMODELS_DEV_PYTHON = path.join(
      tempDirectory(),
      "python",
    );
    delete process.env.LINGER_LOCALMODELS_DEV_MODULE_DIR;
    try {
      const f = fixture(
        { platform: process.platform, arch: process.arch },
        enrolled,
        (home) => {
          mkdirSync(path.join(home, "desktop"), { recursive: true });
          writeFileSync(
            path.join(home, "desktop", "local-server.json"),
            JSON.stringify({
              home,
              repo: "/source",
              origin: "http://localhost:3000",
            }),
          );
          writeFileSync(
            path.join(home, "resume-runtime.json"),
            JSON.stringify({
              setupChoice: "byok",
              environment: {
                LINGER_PI_PATH: "/home/runtime/bundled-pi/bin/pi",
              },
            }),
          );
        },
      );
      try {
        savedModelSource(f.home, "byok");
        withPreviousKit(f);
        await f.host.start();
        await waitForInstaller(() => {
          expect(f.module.status().phase).toBe("ready");
          expect(warn).not.toHaveBeenCalledWith(
            "local_server.background_tool_failed",
            expect.objectContaining({
              error: expect.stringMatching(/LINGER_LOCALMODELS_DEV_PYTHON/),
            }),
          );
        });
        expect(f.module.status().phase).toBe("ready");
        expect(f.showStartFailed).not.toHaveBeenCalled();
      } finally {
        await f.host.stop("quit");
      }
    } finally {
      if (prevDevPython === undefined) {
        delete process.env.LINGER_LOCALMODELS_DEV_PYTHON;
      } else {
        process.env.LINGER_LOCALMODELS_DEV_PYTHON = prevDevPython;
      }
      if (prevDevModuleDir === undefined) {
        delete process.env.LINGER_LOCALMODELS_DEV_MODULE_DIR;
      } else {
        process.env.LINGER_LOCALMODELS_DEV_MODULE_DIR = prevDevModuleDir;
      }
      restoreSpyIfCurrent(silentLog, "warn", warn);
    }
  });

  it.each(["subscription", "byok", "local"] as const)(
    "offline startup without a Kit for %s",
    async (mode) => {
      const warn = vi.spyOn(silentLog, "warn");
      try {
        const toolSource = {
          url: "https://cdn.example/localmodels-offline.tgz",
          version: "0.2.10",
          sha256: "b".repeat(64),
          bytes: 128,
          sourceCommit: "a".repeat(40),
          manifestSha256: "c".repeat(64),
        };
        let downloads = 0;
        const fetcher = (async (input: string | URL | Request) => {
          const url = String(input instanceof Request ? input.url : input);
          if (url === toolSource.url) {
            downloads++;
            return new Response("not found", { status: 404 });
          }
          return new Response(null, { status: 404 });
        }) as typeof fetch;

        const f = fixture(
          { platform: process.platform, arch: process.arch, fetch: fetcher },
          enrolled,
          (home) => {
            savedModelSource(home, mode);
            writeFileSync(
              path.join(path.dirname(home), "installer", "distribution.json"),
              JSON.stringify({
                platform: process.platform,
                arch: process.arch,
                nativeSources: [
                  { target: `${process.platform}-${process.arch}` },
                ],
                localmodelsTool: toolSource,
              }),
            );
            mkdirSync(path.join(home, "desktop"), { recursive: true });
            mkdirSync(path.dirname(regionFile(home)), { recursive: true });
            writeFileSync(
              regionFile(home),
              JSON.stringify({
                schema: REGION_SCHEMA,
                region: "global",
                resolved_at: new Date().toISOString(),
                method: "probe",
              }),
            );
            writeFileSync(
              path.join(home, "desktop", "local-server.json"),
              JSON.stringify({
                home,
                repo: "/source",
                origin: "http://localhost:3000",
              }),
            );
          },
        );
        await f.host.start();
        await waitForInstaller(() =>
          expect(f.module.status().phase).toBe(
            mode === "local" ? "failed" : "ready",
          ),
        );
        expect(
          f.config().runtimeEnvironment?.LINGER_LOCALMODELS_PYTHON,
        ).toBeUndefined();
        await f.host.stop("quit");
        if (mode !== "local") expect(downloads).toBe(0);
      } finally {
        restoreSpyIfCurrent(silentLog, "warn", warn);
      }
    },
  );

  it("cancels in-flight background localmodelsTool staging on stopLocalModelsOnQuit and server.changed", async () => {
    const toolSource = {
      url: "https://cdn.example/localmodels-cancel.tgz",
      version: "0.2.10",
      sha256: "d".repeat(64),
      bytes: 128,
      sourceCommit: "a".repeat(40),
      manifestSha256: "e".repeat(64),
    };
    const observedSignals: AbortSignal[] = [];
    const makeFixture = () => {
      let notifyStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        notifyStarted = resolve;
      });
      const fetcher = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === toolSource.url) {
          const signal = init?.signal;
          if (signal) observedSignals.push(signal);
          notifyStarted();
          await new Promise<never>((_resolve, reject) => {
            if (signal?.aborted) {
              reject(signal.reason ?? new Error("aborted"));
              return;
            }
            signal?.addEventListener(
              "abort",
              () => reject(signal.reason ?? new Error("aborted")),
              { once: true },
            );
          });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch;
      const f = fixture(
        {
          platform: process.platform,
          arch: process.arch,
          fetch: fetcher,
          stopLocalModels: vi.fn(async () => ({
            stopped: [],
            failed: [],
            skipped: true,
          })) as never,
        },
        enrolled,
        (home) => {
          writeFileSync(
            path.join(path.dirname(home), "installer", "distribution.json"),
            JSON.stringify({
              platform: process.platform,
              arch: process.arch,
              nativeSources: [
                { target: `${process.platform}-${process.arch}` },
              ],
              localmodelsTool: toolSource,
            }),
          );
          mkdirSync(path.join(home, "desktop"), { recursive: true });
          mkdirSync(path.dirname(regionFile(home)), { recursive: true });
          writeFileSync(
            regionFile(home),
            JSON.stringify({
              schema: REGION_SCHEMA,
              region: "global",
              resolved_at: new Date().toISOString(),
              method: "probe",
            }),
          );
          writeFileSync(
            path.join(home, "desktop", "local-server.json"),
            JSON.stringify({
              home,
              repo: "/source",
              origin: "http://localhost:3000",
            }),
          );
        },
      );
      savedModelSource(f.home, "local");
      const previous = withPreviousKit(f);
      return { f, started, previous };
    };

    // 1) stopLocalModelsOnQuit aborts staging before host.stop("quit") runs.
    const quitCase = makeFixture();
    const quitRuntimeEvents: number[] = [];
    const offQuit = quitCase.f.bus.on("computer.runtime", () => {
      quitRuntimeEvents.push(Date.now());
    });
    try {
      await quitCase.f.host.start();
      await waitForInstaller(() =>
        expect(quitCase.f.module.status().phase).toBe("ready"),
      );
      await quitCase.started;
      expect(observedSignals[0]?.aborted).toBe(false);
      await quitCase.f.module.stopLocalModelsOnQuit();
      expect(observedSignals[0]?.aborted).toBe(true);
      expect(
        quitCase.f.config().runtimeEnvironment?.LINGER_LOCALMODELS_PYTHON,
      ).toBe(quitCase.previous.python);
      expect(quitRuntimeEvents).toHaveLength(0);
    } finally {
      offQuit();
      await quitCase.f.host.stop("quit");
    }

    // 2) Switching to a remote server (server.changed) aborts staging.
    const switchCase = makeFixture();
    try {
      await switchCase.f.host.start();
      await waitForInstaller(() =>
        expect(switchCase.f.module.status().phase).toBe("ready"),
      );
      await switchCase.started;
      expect(observedSignals[1]?.aborted).toBe(false);
      switchCase.f.bus.emit("server.changed", "https://remote.example");
      await waitForInstaller(() =>
        expect(observedSignals[1]?.aborted).toBe(true),
      );
    } finally {
      await switchCase.f.host.stop("quit");
    }
  });

  it("stages incoming Shell bundled kit during prepareUpdateTool without mutating running active.json", async () => {
    const root = tempDirectory();
    const tool = buildLocalmodelsArchive(root);
    const { staged, installerDir } = buildStagedUpdateBundle(root, {
      toolBytes: tool.bytes,
      toolSha256: tool.sha256,
      toolManifestSha256: tool.manifestSha256,
    });
    writeFileSync(
      path.join(installerDir, "bundled-localmodels-kit.tgz"),
      tool.bytes,
    );

    let kitFetchCalls = 0;
    const fetcher = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://cdn.example/")) {
        kitFetchCalls += 1;
      }
      return new Response(null, { status: 500 });
    }) as typeof fetch;

    const customHome = path.join(tempDirectory(), "custom-home");
    const toolsRoot = path.join(customHome, "tools", "localmodels");
    mkdirSync(toolsRoot, { recursive: true });
    const activeFile = path.join(toolsRoot, "active.json");
    const activeContent = JSON.stringify({
      schema: "linger.localmodels-active/v1",
      manifestRaw: "{}",
      signature: "placeholder",
      target: `${process.platform}-${process.arch}`,
      kitDir: path.join(toolsRoot, "e".repeat(64)),
      updatedAt: "2026-12-06T00:00:00Z",
    });
    writeFileSync(activeFile, activeContent, { mode: 0o600 });
    mkdirSync(path.dirname(regionFile(customHome)), { recursive: true });
    writeFileSync(
      regionFile(customHome),
      JSON.stringify({
        schema: REGION_SCHEMA,
        region: "global",
        resolved_at: new Date().toISOString(),
        method: "probe",
      }),
    );

    const f = fixture(
      { platform: process.platform, arch: process.arch, fetch: fetcher },
      enrolled,
      (home) => {
        mkdirSync(path.join(home, "desktop"), { recursive: true });
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home: customHome,
            repo: "/source",
            origin: "http://localhost:3000",
          }),
        );
      },
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    saveModelSource(customHome, "byok");
    expect(await f.module.maintainsLocalModels(customHome)).toBe(true);
    await f.module.prepareUpdateTool(staged, new AbortController().signal);
    expect(kitFetchCalls).toBe(0);
    expect(existsSync(path.join(toolsRoot, tool.sha256, "tool.json"))).toBe(
      true,
    );
    // Running Shell's active.json stays intact until the incoming Shell actually launches.
    expect(readFileSync(activeFile, "utf8")).toBe(activeContent);
    await f.host.stop("quit");
  });

  const deferred = <T = void>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  };

  const okFetch = (async () => new Response("ok")) as typeof fetch;

  const startEnrolledLocalServer = async (options: {
    readonly root?: string;
    readonly currentArchive?: ReturnType<typeof sourceArchive>;
    readonly repoName?: string;
    readonly version?: string;
    readonly resumeFails?: boolean;
    readonly region?: boolean;
    readonly fetch?: typeof fetch;
    readonly rename?: LocalServerOptions["rename"];
    readonly bundledNodePath?: string;
    readonly setup?: (home: string, repo: string) => void;
  }) => {
    const repoName = options.repoName ?? "active";
    const f = fixture(
      {
        platform: process.platform,
        arch: process.arch,
        glibcVersion: "2.35",
        ...(options.currentArchive
          ? {
              sourceArchive: {
                file: "source/linger.tar.gz",
                sha256: options.currentArchive.sha256,
              },
            }
          : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.rename ? { rename: options.rename } : {}),
        ...(options.bundledNodePath
          ? { bundledNodePath: options.bundledNodePath }
          : {}),
      },
      enrolled,
      (home) => {
        if (process.platform === "win32") {
          fixtureNode(
            path.join(
              home,
              "desktop",
              "node",
              `v${NODE_RUNTIME_VERSION}`,
              "node.exe",
            ),
          );
        }
        const repo = path.join(home, "desktop", "source", repoName);
        unpackedSource(repo);
        mkdirSync(path.join(home, "desktop"), { recursive: true });
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo,
            origin: "http://localhost:3000",
            ...(options.version ? { version: options.version } : {}),
          }),
        );
        if (options.resumeFails) {
          writeFileSync(path.join(home, "resume-fails"), "");
        }
        if (options.region) {
          mkdirSync(path.dirname(regionFile(home)), { recursive: true });
          writeFileSync(
            regionFile(home),
            JSON.stringify({
              schema: REGION_SCHEMA,
              region: "global",
              resolved_at: new Date().toISOString(),
              method: "probe",
            }),
          );
        }
        options.setup?.(home, repo);
      },
      installerApi(),
      options.root,
    );
    if (
      options.currentArchive &&
      repoName !== options.currentArchive.sha256.slice(0, 16)
    ) {
      mkdirSync(path.join(f.root, "installer", "source"), { recursive: true });
      writeFileSync(
        path.join(f.root, "installer", "source", "linger.tar.gz"),
        options.currentArchive.bytes,
      );
    }
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe(
        options.resumeFails ? "failed" : "ready",
      ),
    );
    return f;
  };

  it("pre-stages bundled source, teamhub, and runtime without changing status or getting pruned", async () => {
    const info = vi.spyOn(silentLog, "info");
    const foldersSpy = vi
      .spyOn(nativeProcess, "foldersInUse")
      .mockResolvedValue(new Set());
    try {
      const root = tempDirectory();
      const tool = buildLocalmodelsArchive(root);
      const nextArchive = sourceArchive(path.join(root, "next-src"), "next");
      const currentArchive = sourceArchive(path.join(root, "curr-src"), "curr");
      const { staged } = buildStagedUpdateBundle(root, {
        source: nextArchive,
        teamhubDigest: nextArchive.sha256,
        runtimeDigest: nextArchive.sha256,
        toolBytes: tool.bytes,
        toolSha256: tool.sha256,
        toolManifestSha256: tool.manifestSha256,
      });

      let fetchCalls = 0;
      let failToolDownload = false;
      const fetcher = (async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === "https://cdn.example/localmodels.tgz") {
          fetchCalls += 1;
          if (failToolDownload) return new Response(null, { status: 404 });
          return new Response(tool.bytes, {
            headers: { "content-length": String(tool.bytes.length) },
          });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch;

      // Start with a failed resume so `record` still points to `previous`,
      // letting us verify both status-preservation after ready and prune protection.
      const f = await startEnrolledLocalServer({
        currentArchive,
        repoName: "previous",
        resumeFails: true,
        region: true,
        fetch: fetcher,
      });

      // Even if the online tool download fails offline, the bundled source +
      // teamhub + runtime still finish pre-staging before prepareUpdateTool throws.
      saveModelSource(f.home, "local");
      failToolDownload = true;
      await expect(
        f.module.prepareUpdateTool(staged, new AbortController().signal),
      ).rejects.toThrow("A verified Linger Model Runtime is required");
      const tools = path.join(f.home, "tools", "localmodels");
      mkdirSync(tools, { recursive: true });
      writeFileSync(path.join(tools, "bundled.json"), "{}");
      saveModelSource(f.home, "subscription");
      await expect(
        f.module.prepareUpdateTool(staged, new AbortController().signal),
      ).rejects.not.toThrow("A verified Linger Model Runtime is required");
      saveModelSource(f.home, "local");

      const preStaged = path.join(
        f.home,
        "desktop",
        "source",
        nextArchive.sha256.slice(0, 16),
      );
      expect(
        existsSync(path.join(preStaged, "scripts/source-native.mjs")),
      ).toBe(true);
      expect(
        readFileSync(
          path.join(preStaged, ".simplexai-runtime/prebuilt/teamhub"),
          "utf8",
        ),
      ).toBe("teamhub");
      expect(
        existsSync(
          path.join(preStaged, ".simplexai-runtime/offline/verified.json"),
        ),
      ).toBe(true);
      expect(info).toHaveBeenCalledWith(
        "local_server.update_source_prepared",
        expect.objectContaining({
          source: path.basename(preStaged),
        }),
      );

      // Retry to reach ready, triggering #schedulePruneSources on `previous`.
      rmSync(path.join(f.home, "resume-fails"));
      f.bus.emit("local-server.retry");
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      await vi.waitFor(() =>
        expect(
          existsSync(path.join(f.home, "desktop", "source", "previous")),
        ).toBe(false),
      );
      expect(existsSync(preStaged)).toBe(true);

      // While ready, preparing concurrently must not mutate status or emit changed.
      failToolDownload = false;
      const beforeStatus = f.module.status();
      const changed = vi.fn();
      const offChanged = f.bus.on("local-server.changed", changed);
      await Promise.all([
        f.module.prepareUpdateTool(staged, new AbortController().signal),
        f.module.prepareUpdateTool(staged, new AbortController().signal),
      ]);
      offChanged();
      expect(changed).not.toHaveBeenCalled();
      expect(f.module.status()).toEqual(beforeStatus);
      const callsAfterPrepare = fetchCalls;
      expect(callsAfterPrepare).toBeGreaterThanOrEqual(2);
      await f.module.prepareUpdateTool(staged, new AbortController().signal);
      expect(fetchCalls).toBe(callsAfterPrepare);
      const resolved = await ensureLocalmodelsTool(
        f.home,
        {},
        {
          source: {
            url: "https://cdn.example/localmodels.tgz",
            sha256: tool.sha256,
            bytes: tool.bytes.length,
            sourceCommit: "a".repeat(40),
            manifestSha256: tool.manifestSha256,
          },
        },
      );
      expect(resolved.moduleDir).toBe(
        path.join(f.home, "tools", "localmodels", tool.sha256, "modules"),
      );
      await f.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(nativeProcess, "foldersInUse", foldersSpy);
      restoreSpyIfCurrent(silentLog, "info", info);
    }
  });

  it("reuses a pre-staged source checkout on update resume without re-extracting", async () => {
    const root = tempDirectory();
    const target = `${process.platform}-${process.arch}`;
    const prevArchive = sourceArchive(path.join(root, "prev"), "prev");
    const nextArchive = sourceArchive(path.join(root, "next"), "next");
    const { staged, installerDir: stagedInstallerDir } =
      buildStagedUpdateBundle(root, {
        target,
        source: nextArchive,
        teamhubDigest: nextArchive.sha256,
        runtimeDigest: nextArchive.sha256,
        includeTool: false,
      });

    const oldApp = await startEnrolledLocalServer({
      currentArchive: prevArchive,
      repoName: prevArchive.sha256.slice(0, 16),
      version: "0.16.0",
    });
    await oldApp.module.prepareUpdateTool(staged, new AbortController().signal);
    await oldApp.host.stop("quit");

    const preStaged = path.join(
      oldApp.home,
      "desktop",
      "source",
      nextArchive.sha256.slice(0, 16),
    );
    writeFileSync(path.join(preStaged, "pre-staged-marker"), "kept");
    const offlineVerifiedFile = path.join(
      preStaged,
      ".simplexai-runtime/offline/verified.json",
    );
    const offlineVerifiedBody = readFileSync(offlineVerifiedFile, "utf8");

    // Launch the updated version using the same home; omit the bundled tarball in
    // its installerDirectory so resume succeeds only if it reuses the pre-staged tree.
    const nextInstallerDir = path.join(root, "next-installer");
    mkdirSync(nextInstallerDir, { recursive: true });
    cpSync(
      path.join(stagedInstallerDir, "native"),
      path.join(nextInstallerDir, "native"),
      { recursive: true },
    );
    writeFileSync(path.join(nextInstallerDir, "installer.js"), FAKE_INSTALLER);
    writeFileSync(
      path.join(nextInstallerDir, "package.json"),
      '{"type":"commonjs"}',
    );
    writeFileSync(
      path.join(nextInstallerDir, "distribution.json"),
      JSON.stringify({
        platform: process.platform,
        arch: process.arch,
        nativeSources: [{ target }],
      }),
    );
    const nextApp = fixture(
      {
        home: oldApp.home,
        platform: process.platform,
        arch: process.arch,
        glibcVersion: "2.35",
        installerDirectory: nextInstallerDir,
        sourceArchive: {
          file: "source/linger.tar.gz",
          sha256: nextArchive.sha256,
        },
        fetch: okFetch,
      },
      enrolled,
    );
    await nextApp.host.start();
    await waitForInstaller(() =>
      expect(nextApp.module.status().phase).toBe("ready"),
    );
    const args = installerArgs(oldApp.home);
    expect(args[args.indexOf("--source-repo") + 1]).toBe(preStaged);
    expect(
      readFileSync(path.join(preStaged, "pre-staged-marker"), "utf8"),
    ).toBe("kept");
    expect(readFileSync(offlineVerifiedFile, "utf8")).toBe(offlineVerifiedBody);
    await nextApp.host.stop("quit");
  });

  it("cleans up partial staging and keeps records untouched on abort or invalid manifests", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(path.join(root, "src"));
    const targetDirName = archive.sha256.slice(0, 16);

    // Missing manifests and disagreeing manifests skip pre-staging without error.
    const noManifestBundle = buildStagedUpdateBundle(
      path.join(root, "no-manifest"),
      { source: archive, includeTool: false },
    );
    const mismatchBundle = buildStagedUpdateBundle(
      path.join(root, "mismatch"),
      {
        source: archive,
        teamhubDigest: archive.sha256,
        runtimeDigest: "f".repeat(64),
        includeTool: false,
      },
    );
    const multiArchiveBundle = buildStagedUpdateBundle(
      path.join(root, "multi"),
      {
        source: archive,
        teamhubDigest: archive.sha256,
        runtimeDigest: archive.sha256,
        includeTool: false,
        sourceFiles: ["a.tar.gz", "b.tar.gz"],
      },
    );

    const controller = new AbortController();
    const runtimeController = new AbortController();
    let seenPartial: string | undefined;
    let seenRuntimePartial: string | undefined;
    let activeAbort = controller;
    const f = await startEnrolledLocalServer({
      repoName: "active",
      version: "0.16.0",
      rename: async (from, to) => {
        if (from.endsWith(".partial")) {
          if (activeAbort === controller) {
            seenPartial = from;
            expect(existsSync(from)).toBe(true);
            controller.abort();
            throw controller.signal.reason;
          }
          if (from.endsWith(path.join("offline.partial"))) {
            seenRuntimePartial = from;
            expect(existsSync(from)).toBe(true);
            runtimeController.abort();
            throw runtimeController.signal.reason;
          }
        }
        await rename(from, to);
      },
    });

    for (const bundle of [
      noManifestBundle.staged,
      mismatchBundle.staged,
      multiArchiveBundle.staged,
    ]) {
      await f.module.prepareUpdateTool(bundle, new AbortController().signal);
    }
    const preStaged = path.join(f.home, "desktop", "source", targetDirName);
    expect(existsSync(preStaged)).toBe(false);

    // Abort mid-extraction during publish: cleans up `.partial` and leaves record intact.
    const validBundle = buildStagedUpdateBundle(path.join(root, "valid"), {
      source: archive,
      teamhubDigest: archive.sha256,
      runtimeDigest: archive.sha256,
      includeTool: false,
    });
    await expect(
      f.module.prepareUpdateTool(validBundle.staged, controller.signal),
    ).rejects.toThrow();
    expect(seenPartial).toBe(`${preStaged}.partial`);
    expect(existsSync(`${preStaged}.partial`)).toBe(false);
    expect(existsSync(preStaged)).toBe(false);

    // Abort mid-runtime copy after source extraction succeeds: cleans up
    // offline.partial and leaves existing records untouched.
    activeAbort = runtimeController;
    await expect(
      f.module.prepareUpdateTool(validBundle.staged, runtimeController.signal),
    ).rejects.toThrow();
    const offline = path.join(preStaged, ".simplexai-runtime", "offline");
    expect(seenRuntimePartial).toBe(`${offline}.partial`);
    expect(existsSync(`${offline}.partial`)).toBe(false);
    expect(existsSync(offline)).toBe(false);
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toEqual({
      home: f.home,
      repo: path.join(f.home, "desktop", "source", "active"),
      origin: "http://localhost:3000",
      version: "0.16.0",
    });
    await f.host.stop("quit");
  });

  it("keeps pre-staged source protection refcounted when one concurrent caller aborts before SOURCE_MARKER exists", async () => {
    const foldersSpy = vi
      .spyOn(nativeProcess, "foldersInUse")
      .mockResolvedValue(new Set());
    try {
      const root = tempDirectory();
      const currArchive = sourceArchive(path.join(root, "curr"), "curr");
      const v2Archive = sourceArchive(path.join(root, "v2"), "v2");
      const v3Archive = sourceArchive(path.join(root, "v3"), "v3");
      const v2Bundle = buildStagedUpdateBundle(path.join(root, "s2"), {
        source: v2Archive,
        teamhubDigest: v2Archive.sha256,
        runtimeDigest: v2Archive.sha256,
        includeTool: false,
      });
      const v3Bundle = buildStagedUpdateBundle(path.join(root, "s3"), {
        source: v3Archive,
        teamhubDigest: v3Archive.sha256,
        runtimeDigest: v3Archive.sha256,
        includeTool: false,
      });

      const v2Dir = path.join(
        root,
        "home",
        "desktop",
        "source",
        v2Archive.sha256.slice(0, 16),
      );
      const v3Dir = path.join(
        root,
        "home",
        "desktop",
        "source",
        v3Archive.sha256.slice(0, 16),
      );

      let v2PublishCount = 0;
      const v2Reached = deferred();
      const allowV2Publish = deferred();
      const v3Reached = deferred();
      const allowV3Publish = deferred();

      const c1 = new AbortController();
      const c2 = new AbortController();
      const c3 = new AbortController();
      const c4 = new AbortController();

      const f = await startEnrolledLocalServer({
        root,
        currentArchive: currArchive,
        repoName: "previous",
        resumeFails: true,
        fetch: okFetch,
        rename: async (from, to) => {
          if (from === `${v2Dir}.partial`) {
            v2PublishCount += 1;
            if (v2PublishCount === 1) {
              v2Reached.resolve();
              await allowV2Publish.promise;
              if (c1.signal.aborted) throw c1.signal.reason;
            }
          } else if (from === `${v3Dir}.partial`) {
            v3Reached.resolve();
            await allowV3Publish.promise;
          }
          await rename(from, to);
        },
      });

      // Case 1: Active caller c1 aborts before SOURCE_MARKER exists while sibling c2 waits and succeeds.
      const p1 = f.module.prepareUpdateTool(v2Bundle.staged, c1.signal);
      await v2Reached.promise;
      const p2 = f.module.prepareUpdateTool(v2Bundle.staged, c2.signal);
      await delay(15);
      c1.abort();
      allowV2Publish.resolve();
      await expect(p1).rejects.toThrow();
      await p2;
      expect(existsSync(path.join(v2Dir, "scripts/source-native.mjs"))).toBe(
        true,
      );

      // Case 2: Second caller c4 aborts before SOURCE_MARKER exists while active caller c3 is still staging.
      const p3 = f.module.prepareUpdateTool(v3Bundle.staged, c3.signal);
      await v3Reached.promise;
      const p4 = f.module.prepareUpdateTool(v3Bundle.staged, c4.signal);
      await delay(15);
      c4.abort();
      await expect(p4).rejects.toThrow();
      allowV3Publish.resolve();
      await p3;
      expect(existsSync(path.join(v3Dir, "scripts/source-native.mjs"))).toBe(
        true,
      );

      // Trigger #schedulePruneSources via resume retry; previous is deleted while v2 & v3 remain.
      rmSync(path.join(f.home, "resume-fails"));
      f.bus.emit("local-server.retry");
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      await vi.waitFor(() =>
        expect(
          existsSync(path.join(f.home, "desktop", "source", "previous")),
        ).toBe(false),
      );
      expect(existsSync(v2Dir)).toBe(true);
      expect(existsSync(v3Dir)).toBe(true);
      await f.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(nativeProcess, "foldersInUse", foldersSpy);
    }
  });

  it("blocks #stageDirectory until an active prune completes so concurrent staging finishes intact", async () => {
    const root = tempDirectory();
    const currArchive = sourceArchive(path.join(root, "curr"), "curr");
    const nextArchive = sourceArchive(path.join(root, "next"), "next");
    const { staged } = buildStagedUpdateBundle(path.join(root, "s2"), {
      source: nextArchive,
      teamhubDigest: nextArchive.sha256,
      runtimeDigest: nextArchive.sha256,
      includeTool: false,
    });

    const pruneStarted = deferred();
    const releasePrune = deferred<Set<string>>();
    const foldersSpy = vi
      .spyOn(nativeProcess, "foldersInUse")
      .mockImplementationOnce(() => {
        pruneStarted.resolve();
        return releasePrune.promise;
      })
      .mockResolvedValue(new Set());

    try {
      const f = await startEnrolledLocalServer({
        currentArchive: currArchive,
        repoName: "previous",
        fetch: okFetch,
        setup: (home) => {
          // Leftover damaged directory matching nextArchive hash that prune will inspect.
          const damaged = path.join(
            home,
            "desktop",
            "source",
            nextArchive.sha256.slice(0, 16),
          );
          mkdirSync(damaged, { recursive: true });
          writeFileSync(path.join(damaged, "junk.txt"), "damaged");
        },
      });
      await pruneStarted.promise;

      const preStaged = path.join(
        f.home,
        "desktop",
        "source",
        nextArchive.sha256.slice(0, 16),
      );
      const prep = f.module.prepareUpdateTool(
        staged,
        new AbortController().signal,
      );
      await delay(20);
      // Staging must wait until the in-flight prune settles before touching preStaged.
      expect(
        existsSync(path.join(preStaged, "scripts/source-native.mjs")),
      ).toBe(false);

      releasePrune.resolve(new Set());
      await prep;
      expect(
        existsSync(path.join(f.home, "desktop", "source", "previous")),
      ).toBe(false);
      expect(
        existsSync(path.join(preStaged, "scripts/source-native.mjs")),
      ).toBe(true);
      expect(
        readFileSync(
          path.join(preStaged, ".simplexai-runtime/prebuilt/teamhub"),
          "utf8",
        ),
      ).toBe("teamhub");
      expect(
        existsSync(
          path.join(preStaged, ".simplexai-runtime/offline/verified.json"),
        ),
      ).toBe(true);
      await f.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(nativeProcess, "foldersInUse", foldersSpy);
    }
  });

  it("drains all asset cleanups in #ensureSourceAssets before allowing a waiting caller to retry", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(path.join(root, "src"));
    const { staged } = buildStagedUpdateBundle(path.join(root, "s"), {
      source: archive,
      teamhubDigest: archive.sha256,
      runtimeDigest: archive.sha256,
      includeTool: false,
    });

    const c1 = new AbortController();
    const c2 = new AbortController();
    let offlineRenameCalls = 0;
    const cleanupStarted = deferred();
    const allowCleanupFinish = deferred();

    const realRemoveRetrying = fsRetry.removeRetrying;
    let holdFirstOfflinePartialCleanup = false;
    const removeSpy = vi
      .spyOn(fsRetry, "removeRetrying")
      .mockImplementation(async (targetPath) => {
        if (
          holdFirstOfflinePartialCleanup &&
          targetPath.endsWith(path.join("offline.partial"))
        ) {
          holdFirstOfflinePartialCleanup = false;
          cleanupStarted.resolve();
          await allowCleanupFinish.promise;
        }
        return realRemoveRetrying(targetPath);
      });

    try {
      const f = await startEnrolledLocalServer({
        repoName: "active",
        rename: async (from, to) => {
          if (from.endsWith(path.join("offline.partial"))) {
            offlineRenameCalls += 1;
            if (offlineRenameCalls === 1) {
              holdFirstOfflinePartialCleanup = true;
              c1.abort();
              throw c1.signal.reason;
            }
          }
          await rename(from, to);
        },
      });

      const p1 = f.module.prepareUpdateTool(staged, c1.signal);
      await cleanupStarted.promise;

      // Second caller enters while c1's offline.partial cleanup is still in flight.
      const p2 = f.module.prepareUpdateTool(staged, c2.signal);
      await delay(20);
      expect(offlineRenameCalls).toBe(1);

      allowCleanupFinish.resolve();
      await expect(p1).rejects.toThrow();
      await p2;
      expect(offlineRenameCalls).toBe(2);
      const preStaged = path.join(
        f.home,
        "desktop",
        "source",
        archive.sha256.slice(0, 16),
      );
      expect(
        existsSync(
          path.join(preStaged, ".simplexai-runtime/offline/verified.json"),
        ),
      ).toBe(true);
      expect(
        existsSync(path.join(preStaged, ".simplexai-runtime/offline.partial")),
      ).toBe(false);
      await f.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(fsRetry, "removeRetrying", removeSpy);
    }
  });

  it("skips pre-staging when the staged source hash matches the active record.repo", async () => {
    const info = vi.spyOn(silentLog, "info");
    try {
      const root = tempDirectory();
      const archive = sourceArchive(path.join(root, "src"));
      const { staged } = buildStagedUpdateBundle(path.join(root, "s"), {
        source: archive,
        teamhubDigest: archive.sha256,
        runtimeDigest: archive.sha256,
        includeTool: false,
      });

      const renameSpy = vi.fn(async (from: string, to: string) => {
        await rename(from, to);
      });
      const f = await startEnrolledLocalServer({
        currentArchive: archive,
        repoName: archive.sha256.slice(0, 16),
        rename: renameSpy,
        setup: (_home, active) => {
          writeFileSync(path.join(active, "live-sentinel.txt"), "live");
          mkdirSync(path.join(active, ".simplexai-runtime/prebuilt"), {
            recursive: true,
          });
          writeFileSync(
            path.join(active, ".simplexai-runtime/prebuilt/sentinel.txt"),
            "prebuilt",
          );
          mkdirSync(path.join(active, ".simplexai-runtime/offline"), {
            recursive: true,
          });
          // Intentionally omit verified.json so running #ensureNativeRuntime would have removed offline.
          writeFileSync(
            path.join(active, ".simplexai-runtime/offline/sentinel.txt"),
            "offline",
          );
        },
      });

      await f.module.prepareUpdateTool(staged, new AbortController().signal);
      expect(renameSpy).not.toHaveBeenCalled();
      expect(info).not.toHaveBeenCalledWith(
        "local_server.update_source_prepared",
        expect.anything(),
      );
      const active = path.join(
        f.home,
        "desktop",
        "source",
        archive.sha256.slice(0, 16),
      );
      expect(readFileSync(path.join(active, "live-sentinel.txt"), "utf8")).toBe(
        "live",
      );
      expect(
        readFileSync(
          path.join(active, ".simplexai-runtime/prebuilt/sentinel.txt"),
          "utf8",
        ),
      ).toBe("prebuilt");
      expect(
        readFileSync(
          path.join(active, ".simplexai-runtime/offline/sentinel.txt"),
          "utf8",
        ),
      ).toBe("offline");
      await f.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
    }
  });

  it("removes both prebuilt and prebuilt.verified.json when aborting during or right after TeamHub binary install", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(path.join(root, "src"));
    const { staged } = buildStagedUpdateBundle(path.join(root, "s"), {
      source: archive,
      teamhubDigest: archive.sha256,
      includeTool: false,
    });

    const f = await startEnrolledLocalServer({ repoName: "active" });

    const preStaged = path.join(
      f.home,
      "desktop",
      "source",
      archive.sha256.slice(0, 16),
    );
    const binaryDir = path.join(preStaged, ".simplexai-runtime/prebuilt");
    const stampFile = teamhubBinaries.teamhubBinaryStampsFile(binaryDir);

    // Case 1: Abort during installTeamhubBinaries right as stamps are written.
    const realWriteStamps = verifiedStamps.writeSettledStamps;
    const c1 = new AbortController();
    const stampSpy = vi
      .spyOn(verifiedStamps, "writeSettledStamps")
      .mockImplementationOnce(async (file, digest, stamps) => {
        await realWriteStamps(file, digest, stamps);
        expect(existsSync(binaryDir)).toBe(true);
        expect(existsSync(stampFile)).toBe(true);
        c1.abort();
        throw c1.signal.reason;
      });
    try {
      await expect(
        f.module.prepareUpdateTool(staged, c1.signal),
      ).rejects.toThrow();
    } finally {
      restoreSpyIfCurrent(verifiedStamps, "writeSettledStamps", stampSpy);
    }
    expect(existsSync(binaryDir)).toBe(false);
    expect(existsSync(stampFile)).toBe(false);

    // Case 2: Post-install abort right after installTeamhubBinaries returns "installed".
    const realInstallBinaries = teamhubBinaries.installTeamhubBinaries;
    const c2 = new AbortController();
    const installSpy = vi
      .spyOn(teamhubBinaries, "installTeamhubBinaries")
      .mockImplementationOnce(async (from, repo, expected) => {
        expect(expected.signal).toBeDefined();
        const state = await realInstallBinaries(from, repo, expected);
        expect(state).toBe("installed");
        expect(existsSync(binaryDir)).toBe(true);
        expect(existsSync(stampFile)).toBe(true);
        c2.abort();
        return state;
      });
    try {
      await expect(
        f.module.prepareUpdateTool(staged, c2.signal),
      ).rejects.toThrow();
    } finally {
      restoreSpyIfCurrent(
        teamhubBinaries,
        "installTeamhubBinaries",
        installSpy,
      );
    }
    expect(existsSync(binaryDir)).toBe(false);
    expect(existsSync(stampFile)).toBe(false);
    await f.host.stop("quit");
  });

  it("pre-stages a newer shared bundled Node.js binary during prepareUpdateTool without touching status", async () => {
    const info = vi.spyOn(silentLog, "info");
    try {
      const root = tempDirectory();
      const target = `${process.platform}-${process.arch}`;
      const nextNodeVersion = "99.1.0";
      const nextArchive = sourceArchive(path.join(root, "node-src"), "next");
      const { staged, resourcesDir, runtimeDir } = buildStagedUpdateBundle(
        root,
        {
          target,
          source: nextArchive,
          teamhubDigest: nextArchive.sha256,
          runtimeDigest: nextArchive.sha256,
          includeTool: false,
        },
      );

      const nodeBinaryName = isWindowsHost ? "node.exe" : "node";
      const expectedSharedBinary = isWindowsHost
        ? "runtime/bin/node.exe"
        : "runtime/bin/node";
      const wrongSharedBinary = isWindowsHost
        ? "runtime/bin/node"
        : "runtime/bin/node.exe";
      const stagedNodePath = path.join(
        resourcesDir,
        "runtime",
        "bin",
        nodeBinaryName,
      );
      mkdirSync(path.dirname(stagedNodePath), { recursive: true });
      const nodePayload = "#!/bin/sh\necho node-99\n";
      writeFileSync(stagedNodePath, nodePayload, { mode: 0o755 });
      const nodeSha = sha256Hex(nodePayload);

      const manifestPath = path.join(runtimeDir, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<
        string,
        unknown
      >;
      manifest.node = {
        version: nextNodeVersion,
        shared: true,
        binary: expectedSharedBinary,
        sha256: nodeSha,
      };
      writeFileSync(manifestPath, JSON.stringify(manifest));

      const currentNodePath = path.join(
        root,
        "current-app",
        "runtime",
        "bin",
        nodeBinaryName,
      );
      mkdirSync(path.dirname(currentNodePath), { recursive: true });
      writeFileSync(currentNodePath, "#!/bin/sh\necho node-old\n", {
        mode: 0o755,
      });

      const f = await startEnrolledLocalServer({
        repoName: "active",
        bundledNodePath: currentNodePath,
      });
      const beforeStatus = f.module.status();
      const changed = vi.fn();
      const offChanged = f.bus.on("local-server.changed", changed);

      await f.module.prepareUpdateTool(staged, new AbortController().signal);
      offChanged();

      const expectedNode = isWindowsHost
        ? path.join(
            f.home,
            "desktop",
            "node",
            `v${nextNodeVersion}`,
            "node.exe",
          )
        : path.join(
            f.home,
            "desktop",
            "node",
            `v${nextNodeVersion}`,
            "bin",
            "node",
          );
      expect(existsSync(expectedNode)).toBe(true);
      expect(readFileSync(expectedNode, "utf8")).toBe(nodePayload);
      expect(changed).not.toHaveBeenCalled();
      expect(f.module.status()).toEqual(beforeStatus);
      expect(info).toHaveBeenCalledWith(
        "local_server.update_node_prepared",
        expect.objectContaining({
          version: nextNodeVersion,
          ms: expect.any(Number),
        }),
      );

      // Repeat call skips silently without copying or logging again.
      info.mockClear();
      await f.module.prepareUpdateTool(staged, new AbortController().signal);
      expect(info).not.toHaveBeenCalledWith(
        "local_server.update_node_prepared",
        expect.anything(),
      );

      // Invalid shared node specs (bad version, unexpected binary, empty
      // sha256, non-shared flag, mismatched target) are ignored without
      // copying or failing.
      const invalidSpecs: Array<{
        readonly label: string;
        readonly target?: string;
        readonly node: Record<string, unknown>;
      }> = [
        {
          label: "../escape",
          node: {
            version: "../escape",
            shared: true,
            binary: expectedSharedBinary,
            sha256: nodeSha,
          },
        },
        {
          label: "99.4.0",
          node: {
            version: "99.4.0",
            shared: true,
            binary: wrongSharedBinary,
            sha256: nodeSha,
          },
        },
        {
          label: "99.5.0",
          node: {
            version: "99.5.0",
            shared: true,
            binary: expectedSharedBinary,
            sha256: "",
          },
        },
        {
          label: "99.6.0",
          node: {
            version: "99.6.0",
            shared: false,
            binary: expectedSharedBinary,
            sha256: nodeSha,
          },
        },
        {
          label: "99.7.0",
          target: "other-arch",
          node: {
            version: "99.7.0",
            shared: true,
            binary: expectedSharedBinary,
            sha256: nodeSha,
          },
        },
      ];
      for (const spec of invalidSpecs) {
        const nextManifest = {
          ...manifest,
          target: spec.target ?? target,
          node: spec.node,
        };
        writeFileSync(manifestPath, JSON.stringify(nextManifest));
        await expect(
          f.module.prepareUpdateTool(staged, new AbortController().signal),
        ).resolves.toBeUndefined();
        expect(
          existsSync(path.join(f.home, "desktop", "node", `v${spec.label}`)),
        ).toBe(false);
      }
      expect(info).not.toHaveBeenCalledWith(
        "local_server.update_node_prepared",
        expect.anything(),
      );

      // A staged bundle without a shared Node binary skips without failing and
      // does not fall back to the current app's bundledNodePath.
      rmSync(stagedNodePath);
      const manifestMissing = {
        ...manifest,
        target,
        node: {
          version: "99.2.0",
          shared: true,
          binary: expectedSharedBinary,
          sha256: nodeSha,
        },
      };
      writeFileSync(manifestPath, JSON.stringify(manifestMissing));
      await expect(
        f.module.prepareUpdateTool(staged, new AbortController().signal),
      ).resolves.toBeUndefined();
      expect(existsSync(path.join(f.home, "desktop", "node", "v99.2.0"))).toBe(
        false,
      );

      await f.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
    }
  });

  it("rejects on staged shared Node.js SHA-256 mismatch, cleans up partial, and lets sibling source staging settle", async () => {
    const info = vi.spyOn(silentLog, "info");
    const realRemoveRetrying = fsRetry.removeRetrying;
    const nodeCleanupDone = deferred();
    const sourceReached = deferred();
    const allowSourcePublish = deferred();
    let expectedNodeDir = "";
    let nodePartialRemovals = 0;
    const removeSpy = vi
      .spyOn(fsRetry, "removeRetrying")
      .mockImplementation(async (targetPath) => {
        await realRemoveRetrying(targetPath);
        if (expectedNodeDir && targetPath === `${expectedNodeDir}.partial`) {
          nodePartialRemovals += 1;
          if (nodePartialRemovals === 2) nodeCleanupDone.resolve();
        }
      });
    try {
      const root = tempDirectory();
      const target = `${process.platform}-${process.arch}`;
      const nextNodeVersion = "99.3.0";
      const nextArchive = sourceArchive(
        path.join(root, "node-mismatch-src"),
        "next-mismatch",
      );
      const { staged, resourcesDir, runtimeDir } = buildStagedUpdateBundle(
        root,
        {
          target,
          source: nextArchive,
          teamhubDigest: nextArchive.sha256,
          runtimeDigest: nextArchive.sha256,
          includeTool: false,
        },
      );

      const stagedNodePath = path.join(
        resourcesDir,
        "runtime",
        "bin",
        isWindowsHost ? "node.exe" : "node",
      );
      mkdirSync(path.dirname(stagedNodePath), { recursive: true });
      writeFileSync(stagedNodePath, "#!/bin/sh\necho tampered-node\n", {
        mode: 0o755,
      });

      const manifestPath = path.join(runtimeDir, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<
        string,
        unknown
      >;
      manifest.node = {
        version: nextNodeVersion,
        shared: true,
        binary: isWindowsHost ? "runtime/bin/node.exe" : "runtime/bin/node",
        sha256: "0".repeat(64),
      };
      writeFileSync(manifestPath, JSON.stringify(manifest));

      let preStaged = "";
      const f = await startEnrolledLocalServer({
        repoName: "active",
        rename: async (from, to) => {
          if (preStaged && to === preStaged) {
            sourceReached.resolve();
            await allowSourcePublish.promise;
          }
          await rename(from, to);
        },
      });
      expectedNodeDir = path.join(
        f.home,
        "desktop",
        "node",
        `v${nextNodeVersion}`,
      );
      preStaged = path.join(
        f.home,
        "desktop",
        "source",
        nextArchive.sha256.slice(0, 16),
      );

      let settled = false;
      const outcome = f.module
        .prepareUpdateTool(staged, new AbortController().signal)
        .then(
          () => {
            settled = true;
            return { ok: true as const };
          },
          (error: unknown) => {
            settled = true;
            return { ok: false as const, error };
          },
        );

      // Wait until both #prepareUpdateNode has failed and cleaned up its
      // .partial directory and #prepareUpdateSource is paused at publish.
      await Promise.all([sourceReached.promise, nodeCleanupDone.promise]);
      await delay(10);
      expect(settled).toBe(false);

      allowSourcePublish.resolve();
      const result = await outcome;
      expect(result.ok).toBe(false);
      expect(result.ok ? undefined : result.error).toBeInstanceOf(Error);
      expect(result.ok ? "" : (result.error as Error).message).toMatch(
        /damaged/,
      );
      expect(existsSync(`${expectedNodeDir}.partial`)).toBe(false);
      expect(existsSync(expectedNodeDir)).toBe(false);
      expect(
        existsSync(path.join(preStaged, "scripts/source-native.mjs")),
      ).toBe(true);
      expect(info).toHaveBeenCalledWith(
        "local_server.update_source_prepared",
        expect.objectContaining({ source: nextArchive.sha256.slice(0, 16) }),
      );
      expect(info).not.toHaveBeenCalledWith(
        "local_server.update_node_prepared",
        expect.anything(),
      );

      await f.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(fsRetry, "removeRetrying", removeSpy);
      restoreSpyIfCurrent(silentLog, "info", info);
    }
  });

  it("pre-stages Windows source checkout, TeamHub binaries, runtime.tar.zst, shared node.exe, and localmodels kit from resources/app/dist/installer", async () => {
    const info = vi.spyOn(silentLog, "info");
    try {
      const root = tempDirectory();
      const target = "win32-x64";
      const nextNodeVersion = "99.8.0";
      const checkLocalmodelsTool =
        process.platform === "win32" && process.arch === "x64";
      const tool = checkLocalmodelsTool
        ? buildLocalmodelsArchive(root)
        : undefined;
      const nextArchive = sourceArchive(path.join(root, "win-next"), "win");
      const { staged, resourcesDir, runtimeDir } = buildStagedUpdateBundle(
        root,
        {
          target,
          platform: "win32",
          arch: "x64",
          nativeSources: [{ target }],
          source: nextArchive,
          teamhubDigest: nextArchive.sha256,
          windowsBinaries: true,
          runtimeDigest: nextArchive.sha256,
          runtimeLayout: "zst",
          includeTool: checkLocalmodelsTool,
          ...(tool
            ? {
                toolBytes: tool.bytes,
                toolSha256: tool.sha256,
                toolManifestSha256: tool.manifestSha256,
              }
            : {}),
        },
      );

      // Confirm Windows layout places installer assets under resources/app/dist/installer.
      expect(
        existsSync(
          path.join(
            staged,
            "resources",
            "app",
            "dist",
            "installer",
            "distribution.json",
          ),
        ),
      ).toBe(true);
      expect(existsSync(path.join(staged, "Contents"))).toBe(false);

      const stagedNodePath = path.join(
        resourcesDir,
        "runtime",
        "bin",
        "node.exe",
      );
      mkdirSync(path.dirname(stagedNodePath), { recursive: true });
      const nodePayload = Buffer.from("MZ-windows-node-99");
      writeFileSync(stagedNodePath, nodePayload);
      const nodeSha = sha256Hex(nodePayload);

      const manifestPath = path.join(runtimeDir, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<
        string,
        unknown
      >;
      manifest.node = {
        version: nextNodeVersion,
        shared: true,
        binary: "runtime/bin/node.exe",
        sha256: nodeSha,
      };
      writeFileSync(manifestPath, JSON.stringify(manifest));

      let toolFetches = 0;
      const fetcher = (async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (tool && url === "https://cdn.example/localmodels.tgz") {
          toolFetches += 1;
          return new Response(tool.bytes, {
            headers: { "content-length": String(tool.bytes.length) },
          });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch;

      const f = fixture(
        {
          platform: "win32",
          arch: "x64",
          fetch: fetcher,
        },
        enrolled,
        (home) => {
          const activeRepo = path.join(home, "desktop", "source", "active");
          unpackedSource(activeRepo);
          mkdirSync(path.join(home, "desktop"), { recursive: true });
          writeFileSync(
            path.join(home, "desktop", "local-server.json"),
            JSON.stringify({
              home,
              repo: activeRepo,
              origin: "http://localhost:3000",
            }),
          );
          mkdirSync(path.dirname(regionFile(home)), { recursive: true });
          writeFileSync(
            regionFile(home),
            JSON.stringify({
              schema: REGION_SCHEMA,
              region: "global",
              resolved_at: new Date().toISOString(),
              method: "probe",
            }),
          );
        },
        installerApi(),
      );
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );

      const beforeStatus = f.module.status();
      const changed = vi.fn();
      const offChanged = f.bus.on("local-server.changed", changed);
      await f.module.prepareUpdateTool(staged, new AbortController().signal);
      offChanged();

      const preStagedSource = path.join(
        f.home,
        "desktop",
        "source",
        nextArchive.sha256.slice(0, 16),
      );
      expect(
        existsSync(path.join(preStagedSource, "scripts/source-native.mjs")),
      ).toBe(true);
      expect(
        readFileSync(
          path.join(preStagedSource, ".simplexai-runtime/prebuilt/teamhub.exe"),
          "utf8",
        ),
      ).toBe("teamhub");
      expect(
        readFileSync(
          path.join(preStagedSource, ".simplexai-runtime/prebuilt/migrate.exe"),
          "utf8",
        ),
      ).toBe("migrate");
      expect(
        readFileSync(
          path.join(preStagedSource, ".simplexai-runtime/prebuilt/account.exe"),
          "utf8",
        ),
      ).toBe("account");
      expect(
        existsSync(
          path.join(
            preStagedSource,
            ".simplexai-runtime/offline/verified.json",
          ),
        ),
      ).toBe(true);
      expect(
        readFileSync(
          path.join(
            preStagedSource,
            ".simplexai-runtime/offline/web/static-host.mjs",
          ),
          "utf8",
        ),
      ).toBe("console.log('ok');");

      const expectedNode = path.join(
        f.home,
        "desktop",
        "node",
        `v${nextNodeVersion}`,
        "node.exe",
      );
      expect(existsSync(expectedNode)).toBe(true);
      expect(readFileSync(expectedNode)).toEqual(nodePayload);

      if (tool) {
        expect(toolFetches).toBe(1);
        const resolvedTool = await ensureLocalmodelsTool(
          f.home,
          {},
          {
            source: {
              url: "https://cdn.example/localmodels.tgz",
              sha256: tool.sha256,
              bytes: tool.bytes.length,
              sourceCommit: "a".repeat(40),
              manifestSha256: tool.manifestSha256,
            },
          },
        );
        expect(resolvedTool.moduleDir).toBe(
          path.join(f.home, "tools", "localmodels", tool.sha256, "modules"),
        );
        expect(info).toHaveBeenCalledWith(
          "local_server.update_tool_prepared",
          expect.objectContaining({ sha256: tool.sha256.slice(0, 12) }),
        );
      }

      expect(changed).not.toHaveBeenCalled();
      expect(f.module.status()).toEqual(beforeStatus);
      expect(info).toHaveBeenCalledWith(
        "local_server.update_source_prepared",
        expect.objectContaining({ source: path.basename(preStagedSource) }),
      );
      expect(info).toHaveBeenCalledWith(
        "local_server.update_node_prepared",
        expect.objectContaining({ version: nextNodeVersion }),
      );

      await f.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
    }
  });

  it("forgets the installation and its enrollment when the person sets up again", async () => {
    const f = fixture({}, enrolled, (home) => {
      record(home);
      writeFileSync(path.join(home, "resume-fails"), "");
    });
    const opened = vi.fn();
    f.bus.on("setup.open", opened);
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    f.bus.emit("local-server.reset");
    await waitForInstaller(() => expect(opened).toHaveBeenCalledOnce());
    expect(f.module.status().phase).toBe("idle");
    expect(existsSync(path.join(f.home, "desktop", "local-server.json"))).toBe(
      false,
    );
    expect(f.unenroll).toHaveBeenCalledOnce();
    expect(f.config().serverUrl).toBeUndefined();
    expect(f.loadServer).toHaveBeenCalledOnce();
    // Try Again has nothing left to start.
    rmSync(path.join(f.home, "installer", "args.json"));
    f.bus.emit("local-server.retry");
    await delay(50);
    expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(false);
    await f.host.stop("quit");
  });

  it("renews the same Computer ID across local-server reset and re-enrollment with retained daemon identity", async () => {
    const root = tempDirectory();
    const home = path.join(root, "home");
    const installerDirectory = path.join(root, "installer");
    mkdirSync(installerDirectory, { recursive: true });
    writeFileSync(
      path.join(installerDirectory, "installer.js"),
      FAKE_INSTALLER,
    );
    writeFileSync(
      path.join(installerDirectory, "package.json"),
      '{"type":"commonjs"}',
    );
    writeFileSync(
      path.join(installerDirectory, "distribution.json"),
      JSON.stringify({
        platform: "linux",
        arch: "x64",
        nativeSources: [{ target: "linux-x64" }],
      }),
    );
    const node = path.join(home, "desktop", "node", `v${NODE_RUNTIME_VERSION}`);
    mkdirSync(path.join(node, "bin"), { recursive: true });
    fixtureNode(path.join(node, "bin", "node"));
    checkout(home);

    const daemonIdentityFile = path.join(root, "state", "daemon-identity.json");
    mkdirSync(path.dirname(daemonIdentityFile), { recursive: true });
    const pubkey = Buffer.alloc(32, 5);
    writeFileSync(
      daemonIdentityFile,
      JSON.stringify({
        public_key: pubkey.toString("base64").replace(/=+$/, ""),
      }),
    );
    const expectedDaemonId = createHash("sha256")
      .update(pubkey)
      .digest("base64url");

    const computers: {
      readonly computer_id: string;
      readonly daemon_id: string | undefined;
      readonly owner_actor_id: string;
    }[] = [];
    const enrollmentBodies: Record<string, unknown>[] = [];
    let resetOccurred = false;
    let postResetPolls = 0;
    const api = installerApi();
    const teamhubToken = (computerId: string) =>
      `sr1.${Buffer.from(
        JSON.stringify({
          runner_id: computerId,
          tenant_owners: [{ tenant_id: "t1", owner_actor_id: "actor_ann" }],
        }),
      ).toString("base64url")}.${"s".repeat(43)}`;

    const fetcher = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === "http://127.0.0.1:4321") return api.handle(url, init);
      if (url.pathname === "/v0/me")
        return Response.json({
          actors: [{ id: "actor_ann", kind: "human", tenant_id: "t1" }],
          server_capabilities: ["local_computer_enrollment_daemon_id"],
        });
      if (url.pathname === "/v0/tenants/t1/local-computer-enrollments") {
        const body = JSON.parse(requestBodyText(init?.body)) as Record<
          string,
          unknown
        >;
        enrollmentBodies.push(body);
        const requestedId =
          typeof body.computer_id === "string" ? body.computer_id : undefined;
        const daemonId =
          typeof body.daemon_id === "string" ? body.daemon_id : undefined;
        const existing =
          computers.find((c) => c.computer_id === requestedId) ??
          (daemonId
            ? computers.find(
                (c) =>
                  c.daemon_id === daemonId && c.owner_actor_id === "actor_ann",
              )
            : undefined);
        const resolvedId =
          existing?.computer_id ?? `cmp_${String(computers.length + 1)}`;
        if (!existing) {
          computers.push({
            computer_id: resolvedId,
            daemon_id: daemonId,
            owner_actor_id: "actor_ann",
          });
        }
        return Response.json({
          enrollment_id: `enr_${resolvedId}`,
          computer_id: resolvedId,
          authorization_code: `code_${resolvedId}`,
          expires_at: "2026-11-18T00:00:00Z",
        });
      }
      if (url.pathname.startsWith("/v0/local-computer-enrollments/")) {
        const id = url.pathname.split("/")[3]!.replace(/^enr_/, "");
        return Response.json({
          computer_id: id,
          tenant_id: "t1",
          gateway_url: "wss://localhost:4319/v1/runner",
          gateway_token: teamhubToken(id),
          credential_expires_at: "2026-12-18T00:00:00Z",
        });
      }
      if (url.pathname === "/v0/tenants/t1/another-me")
        return Response.json({ agent_actor_id: "actor_anotherme_1" });
      if (url.pathname === "/v0/tenants/t1/rooms")
        return Response.json({ items: [{ name: "Getting Started" }] });
      if (url.pathname === "/v0/tenants/t1/local-computers") {
        const online = !resetOccurred || ++postResetPolls >= 2;
        return Response.json({
          items: computers.map((c) => ({
            computer_id: c.computer_id,
            status: online ? "online" : "offline",
          })),
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const bus = new EventBus();
    const initialGrant = {
      grantId: "grant_1",
      path: path.join(root, "workspace"),
      label: "Workspace",
      access: "read_write" as const,
      createdAt: "2026-11-01T00:00:00Z",
    };
    const enrollment = new EnrollmentModule({
      sessionCookie: async () => "session=s",
      defaultDisplayName: "Studio Mac",
      credentials: new CredentialStore(path.join(root, "credential.json")),
      daemonIdentityFile,
      fetch: fetcher,
    });
    const module = new LocalServerModule({
      home,
      version: APP_VERSION,
      installerDirectory,
      checkout: path.join(home, "src"),
      platform: "linux",
      arch: "x64",
      pollMs: 1,
      freeBytes: 1,
      signIn: async () => {},
      serverIdentity: async (_h, origin) => ({
        origin,
        teamhub: TEAMHUB,
        key: KEY,
      }),
      proveServer: async () => {},
      sessionCookie: async () => "session=s",
      fetch: fetcher,
    });
    let hostContext: ModuleContext | undefined;
    const host = testHost(
      [
        {
          ...stubModule("Config"),
          start: async (ctx: ModuleContext) => {
            hostContext = ctx;
          },
        },
        {
          ...stubModule("WindowManager"),
          setServer: (origin: string) => {
            if (origin !== hostContext!.config.get().serverUrl) {
              hostContext!.config.update({ serverUrl: origin });
              bus.emit("server.changed", origin);
            }
            return true;
          },
          showUpdating: vi.fn(),
          showStarting: vi.fn(),
          showStartFailed: vi.fn(),
          loadServer: vi.fn(),
          prewarmAssets: vi.fn(async () => {}),
          preloadAuthenticated: vi.fn(),
        } as never,
        {
          ...stubModule("WorkspaceGrants", ["Config"]),
          ensureDefault: vi.fn(async () => {}),
          defaultFailure: vi.fn(() => undefined),
        } as never,
        enrollment,
        module,
      ],
      { workspaceGrants: [initialGrant] },
      bus,
    );

    const opened = vi.fn();
    bus.on("setup.open", opened);
    await host.start();

    await module.begin();
    expect(module.status().phase).toBe("ready");
    expect(host.ctx.config.get().computerId).toBe("cmp_1");
    expect(enrollmentBodies[0]?.daemon_id).toBe(expectedDaemonId);

    resetOccurred = true;
    bus.emit("local-server.reset");
    await waitForInstaller(() => expect(opened).toHaveBeenCalledOnce());
    expect(host.ctx.config.get().computerId).toBeUndefined();
    expect(host.ctx.config.get().serverUrl).toBeUndefined();
    expect(host.ctx.config.get().savedEnrollments).toEqual({
      "http://localhost:3000": {
        computerId: "cmp_1",
        tenantId: "t1",
        ownerActorId: "actor_ann",
      },
    });
    expect(host.ctx.config.get().workspaceGrants).toEqual([initialGrant]);

    await module.begin();
    expect(module.status().phase).toBe("ready");
    expect(host.ctx.config.get().computerId).toBe("cmp_1");
    expect(host.ctx.config.get().workspaceGrants).toEqual([initialGrant]);
    expect(computers).toHaveLength(1);
    expect(enrollmentBodies).toHaveLength(2);
    expect(enrollmentBodies[1]?.computer_id).toBe("cmp_1");
    expect(enrollmentBodies[1]?.daemon_id).toBe(expectedDaemonId);
    expect(postResetPolls).toBe(2);
    await host.stop("quit");
  });

  it("writes its record in one piece", async () => {
    const f = fixture(withCheckout, {}, checkout);
    await f.host.start();
    await f.module.begin();
    expect(readdirSync(path.join(f.home, "desktop")).sort()).toEqual(
      expect.not.arrayContaining([expect.stringMatching(/\.tmp$/)]),
    );
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toMatchObject({ origin: "http://localhost:3000" });
    await f.host.stop("quit");
  });

  it(
    "leaves no staged record behind when the record cannot be moved into place",
    // A target directory returns EPERM on Windows, consuming the 30 s retry budget.
    { timeout: isWindowsHost ? 45_000 : 5_000 },
    async () => {
      const f = fixture(withCheckout, {}, checkout);
      mkdirSync(path.join(f.home, "desktop", "local-server.json", "x"), {
        recursive: true,
      });
      await f.host.start();
      try {
        await expect(f.module.begin()).rejects.toMatchObject({
          syscall: "rename",
        });
        expect(readdirSync(path.join(f.home, "desktop"))).toEqual(
          expect.not.arrayContaining([expect.stringMatching(/\.tmp$/)]),
        );
      } finally {
        await f.host.stop("quit");
      }
    },
  );

  it("leaves the services alone when the window uses another server", async () => {
    const f = fixture({}, { serverUrl: "https://linger.example" }, record);
    await f.host.start();
    expect(f.module.status().phase).toBe("idle");
    expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(false);
    await f.host.stop("quit");
  });
});
