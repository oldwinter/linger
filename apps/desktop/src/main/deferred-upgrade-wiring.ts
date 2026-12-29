import { existsSync } from "node:fs";
import path from "node:path";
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
import { sameOrigin } from "./navigation.js";
import {
  hasBundledWindowsRuntimeTools,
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
  readonly windowsRuntimeDir?: string;
  readonly hasBundledWindowsRuntime?: boolean;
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
  const rawWindowsRuntimeDir = path.join(options.resourcesPath, "runtime");
  const hasBundledWindowsRuntime =
    platform === "win32" &&
    options.isPackaged &&
    hasBundledWindowsRuntimeTools(rawWindowsRuntimeDir);
  let windowsRuntimeDir: string | undefined = hasBundledWindowsRuntime
    ? rawWindowsRuntimeDir
    : undefined;
  if (options.isPackaged && existsSync(options.shellDaemonPath)) {
    const nodeExe = platform === "win32" ? "node.exe" : "node";
    const primaryBundledNode = path.join(
      options.resourcesPath,
      "runtime",
      "bin",
      nodeExe,
    );
    const altWinBundledNode =
      platform === "win32"
        ? path.join(options.resourcesPath, "runtime", nodeExe)
        : undefined;
    const rawBundledNodePath = existsSync(primaryBundledNode)
      ? primaryBundledNode
      : altWinBundledNode && existsSync(altWinBundledNode)
        ? altWinBundledNode
        : undefined;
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
        ...(rawBundledNodePath ? { bundledNodePath: rawBundledNodePath } : {}),
        ...(hasBundledWindowsRuntime
          ? { windowsRuntimeDir: rawWindowsRuntimeDir }
          : {}),
        platform,
      });
      daemonPath = staged.daemon.path;
      if (staged.computerTools) computerToolsDir = staged.computerTools.dir;
      if (staged.teamhubCli) teamhubCliDir = staged.teamhubCli.dir;
      if (staged.node) stagedNodePath = staged.node.path;
      if (staged.windowsRuntime) windowsRuntimeDir = staged.windowsRuntime.dir;
      options.log.info("desktop.runtime_staged", {
        daemon_reused: staged.daemon.reused,
        tools_reused: staged.computerTools?.reused,
        cli_reused: staged.teamhubCli?.reused,
        node_reused: staged.node?.reused,
        win_runtime_reused: staged.windowsRuntime?.reused,
        window_share_staged: Boolean(staged.daemon.windowSharePath),
      });
    } catch (error) {
      options.log.warn("desktop.runtime_stage_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    daemonPath,
    computerToolsDir,
    teamhubCliDir,
    ...(stagedNodePath ? { stagedNodePath } : {}),
    ...(windowsRuntimeDir ? { windowsRuntimeDir } : {}),
    ...(hasBundledWindowsRuntime ? { hasBundledWindowsRuntime } : {}),
    installBundleRoots,
  };
}

export function createCanSurviveShellRestart(options: {
  readonly platform: NodeJS.Platform;
  readonly shellVersion: string;
  readonly stagedRuntime?: StagedShellRuntimePaths;
  readonly installBundleRoots?: readonly string[];
  readonly effectiveComputerToolsDir?: string;
  readonly effectiveTeamhubCliDir?: string;
  readonly effectiveWindowsRuntimeDir?: string;
  readonly hasBundledWindowsRuntime?: boolean;
  readonly getDaemon: () => ComputerDaemonModule | undefined;
  readonly getBundleStore: () => BundleStoreModule | undefined;
}): (
  request: ShellRestartSurvivalRequest,
) => Promise<ShellRestartSurvivalAssessment> {
  const installBundleRoots =
    options.installBundleRoots ??
    options.stagedRuntime?.installBundleRoots ??
    [];
  const effectiveComputerToolsDir =
    options.effectiveComputerToolsDir ??
    options.stagedRuntime?.computerToolsDir ??
    "";
  const effectiveTeamhubCliDir =
    options.effectiveTeamhubCliDir ?? options.stagedRuntime?.teamhubCliDir;
  const effectiveWindowsRuntimeDir =
    options.effectiveWindowsRuntimeDir ??
    options.stagedRuntime?.windowsRuntimeDir;
  const hasBundledWindowsRuntime =
    options.hasBundledWindowsRuntime ??
    options.stagedRuntime?.hasBundledWindowsRuntime;
  return async (request) => {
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
    const currentDaemon = options.getDaemon();
    if (!currentDaemon || !currentDaemon.canDetachForUpdate()) {
      return { eligible: false, reason: "daemon_not_detachable" };
    }
    if (
      (currentDaemon.observedBridgeProtocolVersion() ?? 0) < requiredProtocol
    ) {
      return { eligible: false, reason: "incompatible_protocol" };
    }
    if (
      request.minCompatibleBackendVersion !== undefined &&
      compareVersions(
        runningBackendVersion,
        request.minCompatibleBackendVersion,
      ) < 0
    ) {
      return { eligible: false, reason: "incompatible_backend" };
    }
    if (installBundleRoots.length > 0) {
      const runtimePaths = currentDaemon.activeRuntimePaths();
      const currentDaemonExe = runtimePaths.executablePath;
      const missingWindowsRuntimeIsolation =
        options.platform === "win32" &&
        hasBundledWindowsRuntime === true &&
        (!runtimePaths.windowsRuntimeDir ||
          isPathInsideRoots(
            runtimePaths.windowsRuntimeDir,
            installBundleRoots,
            options.platform,
          ));
      const missingWindowsNodeIsolation =
        options.platform === "win32" &&
        existsSync(effectiveComputerToolsDir) &&
        (!runtimePaths.toolsNodePath ||
          isPathInsideRoots(
            runtimePaths.toolsNodePath,
            installBundleRoots,
            options.platform,
          ));
      const unsafePath =
        !currentDaemonExe ||
        isPathInsideRoots(
          currentDaemonExe,
          installBundleRoots,
          options.platform,
        ) ||
        (existsSync(effectiveComputerToolsDir) &&
          isPathInsideRoots(
            effectiveComputerToolsDir,
            installBundleRoots,
            options.platform,
          )) ||
        (effectiveTeamhubCliDir !== undefined &&
          existsSync(effectiveTeamhubCliDir) &&
          isPathInsideRoots(
            effectiveTeamhubCliDir,
            installBundleRoots,
            options.platform,
          )) ||
        (effectiveWindowsRuntimeDir !== undefined &&
          existsSync(effectiveWindowsRuntimeDir) &&
          isPathInsideRoots(
            effectiveWindowsRuntimeDir,
            installBundleRoots,
            options.platform,
          )) ||
        (runtimePaths.computerToolsDir !== undefined &&
          isPathInsideRoots(
            runtimePaths.computerToolsDir,
            installBundleRoots,
            options.platform,
          )) ||
        (runtimePaths.teamhubCliDirectory !== undefined &&
          isPathInsideRoots(
            runtimePaths.teamhubCliDirectory,
            installBundleRoots,
            options.platform,
          )) ||
        (runtimePaths.cliNodePath !== undefined &&
          isPathInsideRoots(
            runtimePaths.cliNodePath,
            installBundleRoots,
            options.platform,
          )) ||
        (runtimePaths.toolsNodePath !== undefined &&
          isPathInsideRoots(
            runtimePaths.toolsNodePath,
            installBundleRoots,
            options.platform,
          )) ||
        (runtimePaths.windowsRuntimeDir !== undefined &&
          isPathInsideRoots(
            runtimePaths.windowsRuntimeDir,
            installBundleRoots,
            options.platform,
          )) ||
        missingWindowsRuntimeIsolation ||
        missingWindowsNodeIsolation;
      if (unsafePath) {
        return { eligible: false, reason: "unsafe_runtime_path" };
      }
    }
    if (currentDaemon.hasDesktopOwnedRuntimeProxy()) {
      return { eligible: false, reason: "desktop_owned_runtime_proxy" };
    }
    if (typeof currentDaemon.refreshRuntimeProxyIfActivated === "function") {
      const proxyNowOwned =
        await currentDaemon.refreshRuntimeProxyIfActivated();
      const latestDaemon = options.getDaemon();
      if (!latestDaemon || !latestDaemon.canDetachForUpdate()) {
        return { eligible: false, reason: "daemon_not_detachable" };
      }
      if (
        (latestDaemon.observedBridgeProtocolVersion() ?? 0) < requiredProtocol
      ) {
        return { eligible: false, reason: "incompatible_protocol" };
      }
      if (proxyNowOwned || latestDaemon.hasDesktopOwnedRuntimeProxy()) {
        return { eligible: false, reason: "desktop_owned_runtime_proxy" };
      }
    }
    return { eligible: true };
  };
}

export interface StagedRuntimeEnvRefs {
  computerToolsDir: string;
  toolsNodePath?: string;
  windowsRuntimeDir?: string;
  optionalPacksDir?: string;
  bundledExtensionsDir?: string;
}

export function buildStagedRuntimeEnv(
  refs: Readonly<Partial<StagedRuntimeEnvRefs>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  if (refs.computerToolsDir && existsSync(refs.computerToolsDir)) {
    env.LINGER_COMPUTER_TOOLS_DIR = refs.computerToolsDir;
  }
  if (refs.toolsNodePath && existsSync(refs.toolsNodePath)) {
    env.LINGER_TOOLS_NODE_PATH = refs.toolsNodePath;
  }
  if (refs.windowsRuntimeDir && existsSync(refs.windowsRuntimeDir)) {
    env.LINGER_WINDOWS_RUNTIME_DIR = refs.windowsRuntimeDir;
  }
  if (refs.optionalPacksDir) {
    env.LINGER_OPTIONAL_PACKS_DIR = refs.optionalPacksDir;
  }
  if (refs.bundledExtensionsDir && existsSync(refs.bundledExtensionsDir)) {
    env.LINGER_INSTALL_EXTENSIONS_DIR = refs.bundledExtensionsDir;
  }
  return env;
}

export function createDetachedWorkCallbacks(options: {
  readonly getDaemon: () => ComputerDaemonModule | undefined;
  readonly getDeferredUpgrade: () =>
    | DeferredBackgroundUpgradeCoordinator
    | undefined;
  readonly getStagedRuntimeEnv?: () => Readonly<Record<string, string>>;
}) {
  return {
    ...(options.getStagedRuntimeEnv
      ? { stagedRuntimeEnv: options.getStagedRuntimeEnv }
      : {}),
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

async function reloadForBackendUpgrade(
  windows: WindowManagerModule,
  origin: string,
): Promise<void> {
  const { repaint, currentOrigin } = windows.backendUpgrade;
  const contents = windows.webContents();
  if (!contents || contents.isDestroyed() || currentOrigin() !== origin) return;
  if (sameOrigin(contents.getURL(), origin)) {
    repaint.add(contents);
    contents.reloadIgnoringCache();
    return;
  }
  // A port move or a shell page needs a new URL. Still follow the configured
  // server if Chromium cannot clear the HTTP cache.
  await contents.session.clearCache().catch(() => undefined);
  if (
    contents.isDestroyed() ||
    contents !== windows.webContents() ||
    currentOrigin() !== origin
  )
    return;
  repaint.add(contents);
  windows.loadServer("resume_revived");
}

export function createDesktopDeferredUpgradeCoordinator(options: {
  readonly windows: WindowManagerModule;
  readonly localServer: Pick<
    LocalServerModule,
    "home" | "applyDeferredSourceUpgrade"
  >;
  readonly daemon: Pick<
    ComputerDaemonModule,
    "rotateToExpectedBinaryNow" | "activeRuntimePaths" | "currentExecutablePath"
  >;
  readonly bundleStore: Pick<BundleStoreModule, "commitDeferredSeed">;
  readonly updater: Pick<UpdaterModule, "requestDeferredCleanup">;
  readonly stagedRuntime: StagedShellRuntimePaths;
}): DeferredBackgroundUpgradeCoordinator {
  const { windows } = options;
  let backendOrigin: string | undefined;
  const reconcileMovedBackendOrigin = async (): Promise<void> => {
    const origin = backendOrigin;
    if (!origin) return;
    const contents = windows.webContents();
    if (
      !contents ||
      contents.isDestroyed() ||
      windows.backendUpgrade.currentOrigin() !== origin ||
      sameOrigin(contents.getURL(), origin)
    ) {
      return;
    }
    await reloadForBackendUpgrade(windows, origin).catch(() => undefined);
  };
  return new DeferredBackgroundUpgradeCoordinator({
    isVoiceIdle: () => !windows.hasVoiceWindow(),
    applyDeferredBackendUpgrade: async () => {
      // Keep the current view attached while LocalServer publishes readiness
      // and port moves. Only the completed switch should navigate the window,
      // unless a later step fails after the backend has already moved ports.
      if (
        backendOrigin &&
        backendOrigin !== windows.backendUpgrade.currentOrigin()
      ) {
        backendOrigin = undefined;
      }
      windows.deferBackendNavigation = (origin, reason) => {
        if (
          reason !== "resume_ready" &&
          reason !== "resume_revived" &&
          reason !== "port_moved"
        )
          return false;
        backendOrigin = origin;
        return true;
      };
      try {
        await options.localServer.applyDeferredSourceUpgrade();
      } catch (error) {
        windows.deferBackendNavigation = undefined;
        await reconcileMovedBackendOrigin();
        throw error;
      } finally {
        windows.deferBackendNavigation = undefined;
      }
    },
    rotateDaemonBinary: async () => {
      try {
        await options.daemon.rotateToExpectedBinaryNow();
      } catch (error) {
        await reconcileMovedBackendOrigin();
        throw error;
      }
    },
    commitDeferredSeed: async (targetVersion) => {
      try {
        await options.bundleStore.commitDeferredSeed(targetVersion);
      } catch (error) {
        await reconcileMovedBackendOrigin();
        throw error;
      }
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
      const pendingOrigin = backendOrigin;
      backendOrigin = undefined;
      if (components.includes("backend") && pendingOrigin) {
        await reloadForBackendUpgrade(windows, pendingOrigin);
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
  daemon?: Pick<
    ComputerDaemonModule,
    "activeRuntimePaths" | "currentExecutablePath"
  >,
): string[] {
  const active = daemon?.activeRuntimePaths();
  return [
    stagedRuntime.daemonPath,
    stagedRuntime.computerToolsDir,
    stagedRuntime.teamhubCliDir,
    stagedRuntime.stagedNodePath,
    stagedRuntime.windowsRuntimeDir,
    daemon?.currentExecutablePath(),
    active?.computerToolsDir,
    active?.teamhubCliDirectory,
    active?.cliNodePath,
    active?.toolsNodePath,
    active?.windowsRuntimeDir,
  ].filter((item): item is string => Boolean(item));
}

export async function resolveStartupDaemonContext(options: {
  readonly home: string;
  readonly stagedRuntime: StagedShellRuntimePaths;
  readonly shellVersion: string;
  readonly isLocalMode?: boolean;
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
    ...(options.isLocalMode !== undefined
      ? { isLocalMode: options.isLocalMode }
      : {}),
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
  readonly runtimeRefs?: Readonly<Partial<StagedRuntimeEnvRefs>>;
  readonly optionalPacksDir?: string;
  readonly bundledExtensionsDir?: string;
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
  const optionalPacksDir =
    options.optionalPacksDir ?? options.runtimeRefs?.optionalPacksDir;
  const bundledExtensionsDir =
    options.bundledExtensionsDir ?? options.runtimeRefs?.bundledExtensionsDir;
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
    ...(options.stagedRuntime.windowsRuntimeDir
      ? { windowsRuntimeDir: options.stagedRuntime.windowsRuntimeDir }
      : {}),
    ...(optionalPacksDir ? { optionalPacksDir } : {}),
    ...(bundledExtensionsDir ? { bundledExtensionsDir } : {}),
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
  readonly stagedRuntime?: StagedShellRuntimePaths;
  readonly daemonPath?: string;
  readonly teamhubCliDirectory?: string;
  readonly toolsDir?: string;
  readonly stagedNodePath?: string;
  readonly windowsRuntimeDir?: string;
  readonly runtimeRefs?: Readonly<Partial<StagedRuntimeEnvRefs>>;
  readonly optionalPacksDir?: string;
  readonly bundledExtensionsDir?: string;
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
  const daemonPath = options.daemonPath ?? options.stagedRuntime?.daemonPath;
  const teamhubCliDirectory =
    options.teamhubCliDirectory ?? options.stagedRuntime?.teamhubCliDir;
  const toolsDir = options.toolsDir ?? options.stagedRuntime?.computerToolsDir;
  const stagedNodePath =
    options.stagedNodePath ?? options.stagedRuntime?.stagedNodePath;
  const windowsRuntimeDir =
    options.windowsRuntimeDir ?? options.stagedRuntime?.windowsRuntimeDir;
  const optionalPacksDir =
    options.optionalPacksDir ?? options.runtimeRefs?.optionalPacksDir;
  const bundledExtensionsDir =
    options.bundledExtensionsDir ?? options.runtimeRefs?.bundledExtensionsDir;
  if (!daemonPath || !teamhubCliDirectory || !toolsDir) return;
  const toolsNode = resolveToolsNodePath({
    home: options.storeHome,
    ...(options.releaseInfraNode
      ? { releaseInfraNode: options.releaseInfraNode }
      : {}),
    ...(stagedNodePath ? { stagedNodePath } : {}),
    resourcesPath: options.isPackaged ? options.resourcesPath : undefined,
    isPackaged: options.isPackaged,
  });
  const cliNode = resolveIsolatedCliNodePath({
    home: options.storeHome,
    ...(options.releaseInfraNode
      ? { releaseInfraNode: options.releaseInfraNode }
      : {}),
    ...(stagedNodePath ? { stagedNodePath } : {}),
    resourcesPath: options.isPackaged ? options.resourcesPath : undefined,
    isPackaged: options.isPackaged,
    fallbackExecPath: options.execPath,
  });
  const validVersion = options.isValidSemver(options.appVersion);
  options.daemon.reloadBinary({
    spawn: spawnDaemon(
      daemonPath,
      path.join(options.userData, "logs", "computer-daemon.log"),
    ),
    executablePath: daemonPath,
    appVersion: validVersion ? options.appVersion : options.shellVersion,
    teamhubCliDirectory,
    extraEnv: {
      ...(toolsNode ? { LINGER_TOOLS_NODE_PATH: toolsNode } : {}),
      ...(cliNode ? { LINGER_CLI_NODE_PATH: cliNode } : {}),
      ...(validVersion ? { LINGER_APP_VERSION: options.appVersion } : {}),
      ...(existsSync(toolsDir) ? { LINGER_COMPUTER_TOOLS_DIR: toolsDir } : {}),
      ...(windowsRuntimeDir && existsSync(windowsRuntimeDir)
        ? { LINGER_WINDOWS_RUNTIME_DIR: windowsRuntimeDir }
        : {}),
      ...(optionalPacksDir
        ? { LINGER_OPTIONAL_PACKS_DIR: optionalPacksDir }
        : {}),
      ...(bundledExtensionsDir && existsSync(bundledExtensionsDir)
        ? { LINGER_INSTALL_EXTENSIONS_DIR: bundledExtensionsDir }
        : {}),
    },
    whenIdle: false,
    shutdownReason: DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON,
  });
}
