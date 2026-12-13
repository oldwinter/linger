import { existsSync } from "node:fs";
import path from "node:path";
import {
  ensureStableBundledPi,
  resolveBundledPi,
} from "@linger/local-installation/bundled-pi";
import type { LocalReleaseDescriptor } from "@linger/local-installation/release-descriptor";
import type { BundleStoreModule } from "./bundle-store.js";
import {
  DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON,
  DESKTOP_BRIDGE_PROTOCOL_VERSION,
  spawnDaemon,
  type ComputerDaemonModule,
} from "./computer-daemon.js";
import { DeferredBackgroundUpgradeCoordinator } from "./deferred-background-upgrade.js";
import type { LocalServerModule } from "./local-server.js";
import type { Logger } from "./log.js";
import {
  isPathInsideRoots,
  pruneStagedRuntimes,
  stageShellRuntimeAssets,
} from "./runtime-staging.js";
import { compareVersions } from "./update-manifest.js";
import type {
  ShellRestartSurvivalAssessment,
  ShellRestartSurvivalRequest,
  UpdateInstall,
  UpdaterModule,
} from "./updater.js";
import {
  resolveColdStartDaemonLaunch,
  resolveIsolatedCliNodePath,
  resolveToolsNodePath,
  type ColdStartDaemonLaunch,
} from "./v2-runtime-helpers.js";
import type { WindowManagerModule } from "./window-manager.js";

export interface StagedShellRuntimePaths {
  readonly daemonPath: string;
  readonly computerToolsDir: string;
  readonly teamhubCliDir: string;
  readonly stagedNodePath?: string;
  readonly installBundleRoots: readonly string[];
}

export async function prepareStagedShellRuntime(options: {
  readonly isPackaged: boolean;
  readonly activeLocalHome: string;
  readonly shellDaemonPath: string;
  readonly rawComputerToolsDir: string;
  readonly rawTeamhubCliDir: string;
  readonly updateInstall: UpdateInstall | undefined;
  readonly resourcesPath: string;
  readonly execPath: string;
  readonly platform?: NodeJS.Platform;
  readonly log: Logger;
}): Promise<StagedShellRuntimePaths> {
  const platform = options.platform ?? process.platform;
  const macAppBundle =
    options.updateInstall?.kind === "app-bundle"
      ? options.updateInstall.appBundle
      : undefined;
  const installBundleRoots = options.isPackaged
    ? [
        ...(macAppBundle ? [macAppBundle] : []),
        ...(options.updateInstall?.kind === "windows-setup" &&
        options.updateInstall.installDir
          ? [options.updateInstall.installDir]
          : []),
        options.resourcesPath,
        path.dirname(options.execPath),
      ]
    : [];
  let daemonPath = options.shellDaemonPath;
  let computerToolsDir = options.rawComputerToolsDir;
  let teamhubCliDir = options.rawTeamhubCliDir;
  let stagedNodePath: string | undefined;
  // Phase 1A keeps Windows runtime assets in-place so relative `pwsh.exe` /
  // `git-bash` discovery stays intact until Phase 1B implements Windows pipe
  // detach and portable tool isolation.
  if (
    platform !== "win32" &&
    options.isPackaged &&
    existsSync(options.shellDaemonPath)
  ) {
    const rawBundledNodePath = path.join(
      options.resourcesPath,
      "runtime",
      "bin",
      "node",
    );
    try {
      const staged = await stageShellRuntimeAssets({
        home: options.activeLocalHome,
        daemonPath: options.shellDaemonPath,
        ...(existsSync(options.rawComputerToolsDir)
          ? { computerToolsDir: options.rawComputerToolsDir }
          : {}),
        ...(existsSync(options.rawTeamhubCliDir)
          ? { teamhubCliDir: options.rawTeamhubCliDir }
          : {}),
        ...(existsSync(rawBundledNodePath)
          ? { bundledNodePath: rawBundledNodePath }
          : {}),
        platform,
      });
      daemonPath = staged.daemon.path;
      if (staged.computerTools) computerToolsDir = staged.computerTools.dir;
      if (staged.teamhubCli) teamhubCliDir = staged.teamhubCli.dir;
      if (staged.node) stagedNodePath = staged.node.path;
      options.log.info("desktop.runtime_staged", {
        daemon_reused: staged.daemon.reused,
        tools_reused: staged.computerTools?.reused,
        cli_reused: staged.teamhubCli?.reused,
        node_reused: staged.node?.reused,
        window_share_staged: Boolean(staged.daemon.windowSharePath),
      });
    } catch (error) {
      options.log.warn("desktop.runtime_stage_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // Keep `<home>/runtime/bundled-pi/bin/pi` pointing at the staged
    // `computer-tools/bin/pi` instead of inside `.app`.
    if (existsSync(computerToolsDir)) {
      const toolsNode = resolveToolsNodePath({
        home: options.activeLocalHome,
        stagedNodePath,
        resourcesPath: options.resourcesPath,
        isPackaged: options.isPackaged,
        platform,
      });
      const resolvedPi = await resolveBundledPi({
        computerToolsDir,
        ...(toolsNode ? { toolsNodePath: toolsNode } : {}),
        platform,
      }).catch(() => undefined);
      if (resolvedPi) {
        await ensureStableBundledPi(options.activeLocalHome, resolvedPi, {
          platform,
        }).catch(() => undefined);
      }
    }
  }
  return {
    daemonPath,
    computerToolsDir,
    teamhubCliDir,
    ...(stagedNodePath ? { stagedNodePath } : {}),
    installBundleRoots,
  };
}

export function createCanSurviveShellRestart(options: {
  readonly platform: NodeJS.Platform;
  readonly shellVersion: string;
  readonly installBundleRoots: readonly string[];
  readonly effectiveComputerToolsDir: string;
  readonly effectiveTeamhubCliDir?: string;
  readonly getDaemon: () => ComputerDaemonModule | undefined;
  readonly getBundleStore: () => BundleStoreModule | undefined;
}): (
  request: ShellRestartSurvivalRequest,
) => Promise<ShellRestartSurvivalAssessment> {
  return async (request) => {
    if (options.platform === "win32") {
      return { eligible: false, reason: "platform_unsupported" };
    }
    if (request.requiresCleanRestart) {
      return { eligible: false, reason: "breaking_update" };
    }
    const liveDaemon = options.getDaemon();
    if (!liveDaemon || !liveDaemon.canDetachForUpdate()) {
      return { eligible: false, reason: "daemon_not_detachable" };
    }
    // Fail-closed: if the live Daemon has not yet reported a bridge protocol
    // version (or is a pre-protocol-versioned binary), treat it as 0.
    const requiredProtocol =
      request.minCompatibleBridgeProtocol ?? DESKTOP_BRIDGE_PROTOCOL_VERSION;
    const currentProtocol = liveDaemon.observedBridgeProtocolVersion() ?? 0;
    if (currentProtocol < requiredProtocol) {
      return { eligible: false, reason: "incompatible_protocol" };
    }
    const runningBackendVersion =
      (
        await options
          .getBundleStore()
          ?.readCurrent()
          .catch(() => undefined)
      )?.appVersion ??
      liveDaemon.attachedAppVersion() ??
      options.shellVersion;
    if (
      request.minCompatibleBackendVersion !== undefined &&
      compareVersions(
        runningBackendVersion,
        request.minCompatibleBackendVersion,
      ) < 0
    ) {
      return { eligible: false, reason: "incompatible_backend" };
    }
    if (options.installBundleRoots.length > 0) {
      const runtimePaths = liveDaemon.activeRuntimePaths();
      const currentDaemonExe = runtimePaths.executablePath;
      const unsafePath =
        !currentDaemonExe ||
        isPathInsideRoots(
          currentDaemonExe,
          options.installBundleRoots,
          options.platform,
        ) ||
        (existsSync(options.effectiveComputerToolsDir) &&
          isPathInsideRoots(
            options.effectiveComputerToolsDir,
            options.installBundleRoots,
            options.platform,
          )) ||
        (options.effectiveTeamhubCliDir !== undefined &&
          existsSync(options.effectiveTeamhubCliDir) &&
          isPathInsideRoots(
            options.effectiveTeamhubCliDir,
            options.installBundleRoots,
            options.platform,
          )) ||
        (runtimePaths.computerToolsDir !== undefined &&
          isPathInsideRoots(
            runtimePaths.computerToolsDir,
            options.installBundleRoots,
            options.platform,
          )) ||
        (runtimePaths.teamhubCliDirectory !== undefined &&
          isPathInsideRoots(
            runtimePaths.teamhubCliDirectory,
            options.installBundleRoots,
            options.platform,
          )) ||
        (runtimePaths.cliNodePath !== undefined &&
          isPathInsideRoots(
            runtimePaths.cliNodePath,
            options.installBundleRoots,
            options.platform,
          )) ||
        (runtimePaths.toolsNodePath !== undefined &&
          isPathInsideRoots(
            runtimePaths.toolsNodePath,
            options.installBundleRoots,
            options.platform,
          ));
      if (unsafePath) {
        return { eligible: false, reason: "unsafe_runtime_path" };
      }
    }
    return { eligible: true };
  };
}

export function createDetachedWorkCallbacks(options: {
  readonly getDaemon: () => ComputerDaemonModule | undefined;
  readonly getDeferredUpgrade: () =>
    | DeferredBackgroundUpgradeCoordinator
    | undefined;
}) {
  return {
    waitForActiveDetachedWork: async () => {
      const liveDaemon = options.getDaemon();
      if (!liveDaemon) return { activeWork: 0 };
      const telemetry = await liveDaemon.waitForInitialAttach();
      const activeWork = liveDaemon.running() + liveDaemon.modelInvokes();
      const attachedVersion = liveDaemon.attachedAppVersion();
      return {
        activeWork: Math.max(activeWork, telemetry.keptActiveOperations),
        ...(attachedVersion ? { attachedVersion } : {}),
        pendingBinaryRotation: liveDaemon.pendingBinaryRotation(),
      };
    },
    onDeferredSourceUpgrade: ({
      runningVersion,
      targetVersion,
    }: {
      readonly runningVersion?: string;
      readonly targetVersion: string;
    }) => {
      options.getDeferredUpgrade()?.registerPending({
        component: "backend",
        ...(runningVersion ? { runningVersion } : {}),
        targetVersion,
      });
    },
  };
}

export function createDeferredSeedGuard(options: {
  readonly daemon: ComputerDaemonModule;
  readonly getDeferredUpgrade: () =>
    | DeferredBackgroundUpgradeCoordinator
    | undefined;
}) {
  return async ({
    currentVersion,
    seedVersion,
  }: {
    readonly currentVersion: string;
    readonly seedVersion: string;
  }): Promise<boolean> => {
    const telemetry = await options.daemon.waitForInitialAttach();
    const activeWork = Math.max(
      options.daemon.running() + options.daemon.modelInvokes(),
      telemetry.keptActiveOperations,
    );
    if (activeWork > 0) {
      options.getDeferredUpgrade()?.registerPending({
        component: "seed",
        runningVersion: currentVersion,
        targetVersion: seedVersion,
      });
      return true;
    }
    return false;
  };
}

export function createDesktopDeferredUpgradeCoordinator(options: {
  readonly windows: WindowManagerModule;
  readonly localServer: LocalServerModule;
  readonly daemon: ComputerDaemonModule;
  readonly bundleStore: BundleStoreModule;
  readonly updater: UpdaterModule;
  readonly stagedRuntime: StagedShellRuntimePaths;
}): DeferredBackgroundUpgradeCoordinator {
  return new DeferredBackgroundUpgradeCoordinator({
    isVoiceIdle: () => !options.windows.hasVoiceWindow(),
    applyDeferredBackendUpgrade: () =>
      options.localServer.applyDeferredSourceUpgrade(),
    rotateDaemonBinary: () => options.daemon.rotateToExpectedBinaryNow(),
    commitDeferredSeed: async (targetVersion) => {
      await options.bundleStore.commitDeferredSeed(targetVersion);
    },
    onSwitchCompleted: async ({ components }) => {
      options.updater.requestDeferredCleanup();
      const keepPaths = collectStagedRuntimeKeepPaths(
        options.stagedRuntime,
        options.daemon,
      );
      await pruneStagedRuntimes(options.localServer.home, { keepPaths }).catch(
        () => undefined,
      );
      if (components.includes("backend")) {
        options.windows.webContents()?.reloadIgnoringCache();
      }
    },
  });
}

export function createPruneStagedRuntimesCallback(options: {
  readonly getHome: () => string;
  readonly stagedRuntime: StagedShellRuntimePaths;
  readonly getDaemon: () => ComputerDaemonModule | undefined;
}): () => Promise<void> {
  return async () => {
    const keepPaths = collectStagedRuntimeKeepPaths(
      options.stagedRuntime,
      options.getDaemon(),
    );
    await pruneStagedRuntimes(options.getHome(), { keepPaths }).catch(
      () => undefined,
    );
  };
}

export function collectStagedRuntimeKeepPaths(
  stagedRuntime: StagedShellRuntimePaths,
  daemon?: ComputerDaemonModule,
): string[] {
  const active = daemon?.activeRuntimePaths();
  return [
    stagedRuntime.daemonPath,
    stagedRuntime.computerToolsDir,
    stagedRuntime.teamhubCliDir,
    stagedRuntime.stagedNodePath,
    daemon?.currentExecutablePath(),
    active?.computerToolsDir,
    active?.teamhubCliDirectory,
    active?.cliNodePath,
    active?.toolsNodePath,
  ].filter((item): item is string => Boolean(item));
}

export async function resolveStartupDaemonContext(options: {
  readonly home: string;
  readonly stagedRuntime: StagedShellRuntimePaths;
  readonly shellVersion: string;
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly execPath: string;
  readonly log: Logger;
}): Promise<{
  readonly initialDaemon: ColdStartDaemonLaunch;
  readonly initialCliNodePath: string | undefined;
}> {
  const resourcesPath = options.isPackaged ? options.resourcesPath : undefined;
  const initialDaemon = await resolveColdStartDaemonLaunch({
    home: options.home,
    shellDaemonPath: options.stagedRuntime.daemonPath,
    shellTeamhubCliDirectory: options.stagedRuntime.teamhubCliDir,
    shellVersion: options.shellVersion,
    ...(options.stagedRuntime.stagedNodePath
      ? { stagedNodePath: options.stagedRuntime.stagedNodePath }
      : {}),
    resourcesPath,
    isPackaged: options.isPackaged,
  });
  const initialCliNodePath = resolveIsolatedCliNodePath({
    home: options.home,
    ...(options.stagedRuntime.stagedNodePath
      ? { stagedNodePath: options.stagedRuntime.stagedNodePath }
      : {}),
    resourcesPath,
    isPackaged: options.isPackaged,
    fallbackExecPath: options.execPath,
  });
  if (initialDaemon.source === "store") {
    options.log.info("computer_daemon.cold_start_store", {
      appVersion: initialDaemon.appVersion,
      daemonPath: initialDaemon.daemonPath,
      teamhubCliDirectory: initialDaemon.teamhubCliDirectory,
      hasToolsNodePath: Boolean(initialDaemon.toolsNodePath),
    });
  }
  return { initialDaemon, initialCliNodePath };
}

export function reloadDaemonBinaryForRelease(options: {
  readonly release: LocalReleaseDescriptor;
  readonly daemon: ComputerDaemonModule;
  readonly stagedRuntime: StagedShellRuntimePaths;
  readonly storeHome: string;
  readonly userData: string;
  readonly shellVersion: string;
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly execPath: string;
  readonly isValidSemver: (value: string) => boolean;
}): void {
  const isShell = options.release.modules.backend.source === "shell";
  const daemonDir = path.join(
    options.storeHome,
    options.release.modules.backend.path,
    "computer-daemon",
  );
  const daemonPath = isShell
    ? options.stagedRuntime.daemonPath
    : path.join(
        daemonDir,
        process.platform === "win32"
          ? "linger-computer-daemon.exe"
          : "linger-computer-daemon",
      );
  if (!isShell && !existsSync(daemonPath)) return;
  reloadDaemonBinaryWithRuntime({
    daemon: options.daemon,
    daemonPath,
    teamhubCliDirectory: isShell
      ? options.stagedRuntime.teamhubCliDir
      : path.join(daemonDir, "teamhub-cli"),
    toolsDir: options.stagedRuntime.computerToolsDir,
    ...(options.stagedRuntime.stagedNodePath
      ? { stagedNodePath: options.stagedRuntime.stagedNodePath }
      : {}),
    storeHome: options.storeHome,
    userData: options.userData,
    appVersion: options.release.appVersion,
    shellVersion: options.shellVersion,
    isPackaged: options.isPackaged,
    resourcesPath: options.resourcesPath,
    execPath: options.execPath,
    ...(isShell ? {} : { releaseInfraNode: options.release.infra.node }),
    isValidSemver: options.isValidSemver,
  });
}

export function reloadDaemonBinaryWithRuntime(options: {
  readonly daemon: ComputerDaemonModule;
  readonly daemonPath: string;
  readonly teamhubCliDirectory: string;
  readonly toolsDir: string;
  readonly stagedNodePath?: string;
  readonly storeHome: string;
  readonly userData: string;
  readonly appVersion: string;
  readonly shellVersion: string;
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly execPath: string;
  readonly releaseInfraNode?: string;
  readonly isValidSemver: (value: string) => boolean;
}): void {
  const toolsNode = resolveToolsNodePath({
    home: options.storeHome,
    ...(options.releaseInfraNode
      ? { releaseInfraNode: options.releaseInfraNode }
      : {}),
    ...(options.stagedNodePath
      ? { stagedNodePath: options.stagedNodePath }
      : {}),
    resourcesPath: options.isPackaged ? options.resourcesPath : undefined,
    isPackaged: options.isPackaged,
  });
  const cliNode = resolveIsolatedCliNodePath({
    home: options.storeHome,
    ...(options.releaseInfraNode
      ? { releaseInfraNode: options.releaseInfraNode }
      : {}),
    ...(options.stagedNodePath
      ? { stagedNodePath: options.stagedNodePath }
      : {}),
    resourcesPath: options.isPackaged ? options.resourcesPath : undefined,
    isPackaged: options.isPackaged,
    fallbackExecPath: options.execPath,
  });
  const validVersion = options.isValidSemver(options.appVersion);
  options.daemon.reloadBinary({
    spawn: spawnDaemon(
      options.daemonPath,
      path.join(options.userData, "logs", "computer-daemon.log"),
    ),
    executablePath: options.daemonPath,
    appVersion: validVersion ? options.appVersion : options.shellVersion,
    teamhubCliDirectory: options.teamhubCliDirectory,
    extraEnv: {
      ...(toolsNode ? { LINGER_TOOLS_NODE_PATH: toolsNode } : {}),
      ...(cliNode ? { LINGER_CLI_NODE_PATH: cliNode } : {}),
      ...(validVersion ? { LINGER_APP_VERSION: options.appVersion } : {}),
      ...(existsSync(options.toolsDir)
        ? { LINGER_COMPUTER_TOOLS_DIR: options.toolsDir }
        : {}),
    },
    whenIdle: false,
    shutdownReason: DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON,
  });
}
