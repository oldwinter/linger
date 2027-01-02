import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  BaseWindow,
  BrowserWindow,
  Menu,
  Notification,
  app,
  desktopCapturer,
  dialog,
  net,
  powerMonitor,
  powerSaveBlocker,
  session,
  shell,
  systemPreferences,
} from "electron";

import { lingerHome } from "@linger/local-installation/home";
import {
  ENV_DESKTOP_UPDATE_CHANNEL,
  ENV_LOCALMODELS_UPDATE_CHANNEL,
  isValidSemver,
} from "@linger/local-installation/localmodels-active";

import { matchLanguage, translator } from "../i18n/language.js";
import { syncAboutPanelVersion } from "./about-panel.js";
import { createWindowAgentPackages } from "./agent-packages.js";
import {
  bootstrapDesktopAirgapColdBoot,
  createAirgapGuardedFetches,
  createDesktopAirgapControllers,
  createWebSessionCookieReader,
  resolveTeamHubLocalControlToken,
} from "./airgap-bootstrap.js";
import { syncManualVirtualNetHostsToTeamHub } from "./companion-vault-keys.js";
import { AppMenuModule } from "./app-menu.js";
import { AppLifecycle, quitRequested } from "./app-window.js";
import { ArtifactFiles } from "./artifact-files.js";
import { ArtifactFolders } from "./artifact-folders.js";
import { BundleStoreModule } from "./bundle-store.js";
import { BundleUpdaterModule } from "./bundle-updater.js";
import { BundledPiPrewarmer } from "./bundled-pi-prewarm.js";
import { ChangelogClient } from "./changelog.js";
import { CredentialStore } from "./computer-credential.js";
import {
  ComputerDaemonModule,
  DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON,
  RUNTIME_PATHS,
  protectWithDaemon,
  spawnDaemon,
} from "./computer-daemon.js";
import {
  configuredUpdateFeedUrl,
  isStandaloneGatewayInstall,
  openConfig,
  type UnreadableConfig,
} from "./config.js";
import type * as DeferredUpgradeModule from "./deferred-background-upgrade.js";
import {
  buildStagedRuntimeEnv,
  createCanSurviveShellRestart,
  createDeferredSeedGuard,
  createDesktopDeferredUpgradeCoordinator,
  createDetachedWorkCallbacks,
  createPruneStagedRuntimesCallback,
  prepareStagedShellRuntime,
  reloadDaemonBinaryForRelease,
  reloadDaemonBinaryWithRuntime,
  resolveStartupDaemonContext,
  type StagedRuntimeEnvRefs,
} from "./deferred-upgrade-wiring.js";
import { DesktopIpcModule } from "./desktop-ipc.js";
import {
  applyStartupCdpSwitches,
  initialCdpRuntimeStatus,
  resolveStartupCdpDecision,
} from "./developer-mode.js";
import { readDevLocalmodelsOverride } from "./dev-localmodels.js";
import { dialogMessages } from "./dialogs.messages.js";
import { DiagnosticsModule } from "./diagnostics.js";
import { diagnosticsDialogs } from "./diagnostics-dialogs.js";
import { sendWithPrompts } from "./diagnostics-upload.js";
import {
  DockVisibilityLingerxModule,
  markTransientOverlayWindow,
} from "./dock-visibility-lingerx.js";
import { HapticsLingerxModule } from "./haptics-lingerx.js";
import { detectSystemProxyConfig } from "./system-proxy.js";
import { DriverUpdater } from "./driver-updater.js";
import {
  detectWindowsNvidiaGpuName,
  runWindowsDriverInstaller,
  verifyWindowsAuthenticode,
} from "./windows-driver-platform.js";
import { EnrollmentModule } from "./enrollment.js";
import { GatewayModeController } from "./gateway-mode-controller.js";
import { GlobalShortcutModule } from "./global-shortcut.js";
import { HealthWatchdogModule } from "./health-watchdog.js";
import { headlessDisplay } from "./headless.js";
import { HerdrCoreBridgeModule } from "./herdr-core/module.js";
import { HudIslandModule } from "./hud-island.js";
import { IMessageModule } from "./imessage.js";
import { IMessageChannel } from "./imessage-channel.js";
import { IMessagePermissions } from "./imessage-permissions.js";
import { IMessageStateStore } from "./imessage-state.js";
import { IMessageTeamHubClient } from "./imessage-teamhub.js";
import { IMsgRpc } from "./imsg-rpc.js";
import { IMsgRuntime } from "./imsg-runtime.js";
import { LanguageModule } from "./language.js";
import { offlineMessages } from "../shell/offline.messages.js";
import {
  buildV2HealthProbes,
  createApplyLocalmodelsHook,
  resolveActiveDaemonExecutable,
  resolveEffectiveAppVersion,
  resolveEffectiveBundleRelease,
} from "./v2-runtime-helpers.js";
import { createV2DatabaseBackupHooks } from "./v2-db-backup.js";
import { createFailedServiceLogReader } from "./v2-service-logs.js";
import { storageHosts } from "./vault-mirror-storage.js";
import * as localVaultsWiring from "./local-vaults-wiring.js";
import { LocalPluginImporter } from "./local-plugins.js";
import { PluginMarketplace } from "./plugin-marketplace.js";
import {
  LocalServerModule,
  signInWithLocalIdentity,
  signInWithPassword,
  type SourceArchive,
  type SourceDependencies,
} from "./local-server.js";
import { isManagedLocalServerConfig } from "./local-server-installer-api.js";
import { createDesktopStartupHealthTracker } from "./windows-startup-verdict.js";
import {
  ensureLinuxDesktopEntry,
  LINUX_DESKTOP_ENTRY_NAME,
} from "./linux-desktop-entry.js";
import {
  openObsidianPathWithXdg,
  openSafeArtifactFileWithXdg,
} from "./linux-desktop-open.js";
import { fileLogger, type Logger } from "./log.js";
import { macRelaunchEnv, scheduleMacAppRelaunch } from "./macos-relaunch.js";
import { MacPermissions } from "./mac-permissions.js";
import { TailscaleMeshModule } from "./mesh/module.js";
import { MobileCompanionModule } from "./mobile-companion.js";
import { EventBus, ModuleHost, type Module } from "./modules.js";
import { parseServerUrl } from "./navigation.js";
import { retainNotification } from "./notification-lifecycle.js";
import { openWithXdg } from "./open-url.js";
import { createDesktopOptionalPacksRuntime } from "./optional-packs/index.js";
import { wirePointChat } from "./point-chat/wire.js";
import { wireTeachTask } from "./teach-task/wire.js";
import { wireGlobalDictation } from "./global-dictation-lingerx/wire.js";
import { wireMeetingCallDetector } from "./meeting-call-detector-lingerx/wire.js";
import { PinnedCardsModule } from "./pinned-cards.js";
import { PocketHandoffModule, type ScreenLockApi } from "./pocket-handoff.js";
import {
  closedLidHelper,
  PowerGuardModule,
  type PowerApi,
} from "./power-guard.js";
import {
  createPlatformBatteryReader,
  PowerAwakeLingerxModule,
  type PowerAwakeHostApi,
} from "./power-awake-lingerx.js";
import { QuickNoteModule } from "./quick-note.js";
import { createQuitGuard } from "./quit-guard.js";
import { ReleaseOrchestratorModule } from "./release-orchestrator.js";
import {
  SetupTelemetryController,
  type SetupTelemetryChannel,
} from "./setup-telemetry.js";
import {
  createDesktopBusyQuitConfirm,
  createDesktopBusyRestartFromLanguage,
} from "./restart-app-guard.js";
import { forQuit, reportForceSwitch } from "./restart-cause-reporter.js";
import { SetupWindowModule } from "./setup-window.js";
import * as lx from "./onboarding-lx/wire.js";
import { loginShellEnvironment, withLoginShell } from "./shell-env.js";
import { applyShellTheme } from "./shell-theme.js";
import { markStartMenuShortcut } from "./start-menu-shortcut.js";
import { StatusModule } from "./status.js";
import { stopActiveRoomRunsBeforeQuit } from "./stop-tasks.js";
import {
  screenCaptureRegistrationOptions,
  SystemPermissions,
} from "./system-permissions.js";
import { TrayModule } from "./tray.js";
import { updateNotice } from "./tray-menu.js";
import { observeDesktop } from "./network-activity.js";
import type {
  BundleModuleId,
  LocalReleaseDescriptor,
} from "@linger/local-installation/release-descriptor";
import { compareVersions } from "./update-manifest.js";
import { handleCompatibleManifestShellState } from "./update-state.js";
import {
  inspectMacAppSigning,
  UpdaterModule,
  updateInstallFor,
  verifyWindowsAppBundleSignature,
} from "./updater.js";
import { applyDesktopAboutPanelOptions } from "./upstream-attribution.js";
import { WindowManagerModule, registerAppScheme } from "./window-manager.js";
import { WatchPipModule } from "./watch-pip-lingerx/module.js";
import {
  createDesktopLoginItemAdapter,
  parseWindowsInstallLayout,
} from "./windows-install-layout.js";
import { WorkspaceGrantsModule } from "./workspace-grants.js";
import { WorldRadioModule } from "./world-radio/index.js";
import { leaveInstallDir } from "./working-directory.js";

declare const __DESKTOP_VERSION__: string;
declare const __SOURCE_ARCHIVE__: SourceArchive | null;
declare const __SOURCE_DEPENDENCIES__: SourceDependencies | null;
declare const __BUNDLED_CHANGELOG__: unknown;
const VERSION = __DESKTOP_VERSION__;
const here = path.dirname(fileURLToPath(import.meta.url));

// Development overrides; installed builds keep LingerX isolated from upstream Linger.
if (process.env.LINGER_DESKTOP_USER_DATA)
  app.setPath("userData", path.resolve(process.env.LINGER_DESKTOP_USER_DATA));
else if (app.isPackaged) {
  app.setPath("userData", path.join(app.getPath("appData"), "LingerX"));
}

// Opt-in Local Automation (CDP) switches must be registered before Chromium
// initializes on app ready. Always loopback-only (127.0.0.1); never appends
// --remote-allow-origins.
const startupCdpDecision = resolveStartupCdpDecision({
  argv: process.argv.slice(1),
  userDataDir: app.getPath("userData"),
});
applyStartupCdpSwitches(app.commandLine, startupCdpDecision);

// Windows shows notifications only for an app id that a Start menu shortcut
// carries. The installer makes the shortcut; the app writes the id into it.
const APP_USER_MODEL_ID = "dev.oldwinter.lingerx.desktop";
if (process.platform === "win32") app.setAppUserModelId(APP_USER_MODEL_ID);
if (process.platform === "linux") app.setDesktopName(LINUX_DESKTOP_ENTRY_NAME);

// `--quit` asks a running Linger to perform an explicit quit (or skip local
// service teardown when paired with `--keep-services` by setup/uninstaller),
// and starts nothing when none runs.
if (!app.requestSingleInstanceLock() || quitRequested(process.argv)) {
  app.quit();
} else {
  const lifecycle = new AppLifecycle({ quit: () => app.quit() });
  localVaultsWiring.initEarlyDeepLinks(app, lifecycle, process.argv);
  app.on("activate", () => {
    lifecycle.handleActivate();
  });
  registerAppScheme();
  void app.whenReady().then(() => main(lifecycle));
}

async function main(lifecycle: AppLifecycle): Promise<void> {
  if (lifecycle.shouldAbortStart()) return;
  applyDesktopAboutPanelOptions(app, VERSION);
  if (process.platform === "darwin" && process.env.LINGER_NO_FOCUS === "1") {
    app.dock?.hide();
  }
  const readyAt = Math.round(process.uptime() * 1000);
  const userData = app.getPath("userData");
  const log = fileLogger(path.join(userData, "logs"), {
    stderr: !app.isPackaged,
  });
  process.once("exit", () => {
    log.flushSync();
  });
  // Before any module spawns a child that would inherit installDir as cwd;
  // Chromium's helpers already started there but exit with this process.
  const chdirError = leaveInstallDir({
    platform: process.platform,
    directory: userData,
  });
  if (chdirError !== undefined)
    log.warn("app.chdir_failed", {
      directory: userData,
      error:
        chdirError instanceof Error
          ? chdirError.message
          : typeof chdirError === "string"
            ? chdirError
            : (JSON.stringify(chdirError) ?? "unknown error"),
    });
  const windowsInstall =
    process.platform === "win32" && app.isPackaged
      ? parseWindowsInstallLayout(process.execPath, existsSync)
      : undefined;
  const stableWindowsLauncher =
    windowsInstall?.layout === "versioned"
      ? windowsInstall.launcherPath
      : undefined;
  const loginItemAdapter = createDesktopLoginItemAdapter({
    platform: process.platform,
    execPath: process.execPath,
    ...(stableWindowsLauncher
      ? { stableLauncherPath: stableWindowsLauncher }
      : {}),
    app,
  });
  if (process.platform === "win32" && app.isPackaged) {
    markStartMenuShortcut({
      appData: app.getPath("appData"),
      execPath: process.execPath,
      ...(stableWindowsLauncher ? { launcherPath: stableWindowsLauncher } : {}),
      appUserModelId: APP_USER_MODEL_ID,
      env: process.env,
      readShortcutLink: (shortcut) => shell.readShortcutLink(shortcut),
      writeShortcutLink: (shortcut, operation, options) =>
        shell.writeShortcutLink(shortcut, operation, options),
      onWriteError: (error) =>
        log.warn("desktop.start_menu_shortcut_failed", {
          error: error instanceof Error ? error.message : String(error),
        }),
    });
    if (loginItemAdapter.reconcile()) {
      log.info("desktop.login_item_reconciled", {
        launcher: stableWindowsLauncher,
      });
    }
  }
  if (
    process.platform === "linux" &&
    app.isPackaged &&
    ensureLinuxDesktopEntry({
      home: app.getPath("home"),
      execPath: process.execPath,
      resourcesPath: process.resourcesPath,
      env: process.env,
      onWriteError: (error) =>
        log.warn("desktop.linux_desktop_entry_failed", {
          error: error instanceof Error ? error.message : String(error),
        }),
    })
  ) {
    log.info("desktop.linux_desktop_entry_updated", {
      exec_path: process.execPath,
    });
  }
  const background = process.argv.includes("--background");
  const envServer = parseServerUrl(process.env.LINGER_SERVER_URL ?? "");
  // A config.json that exists but cannot be read stops the start here,
  // before any module could take this computer for a new one.
  const config = await openConfig(
    path.join(userData, "config.json"),
    envServer ? { serverUrl: envServer } : {},
    log,
    askAboutUnreadableConfig,
  );
  if (!config) {
    log.flushSync();
    app.exit(0);
    return;
  }
  config.ensureInstallId();
  applyShellTheme(config.get().theme ?? "system");
  const defaultDisplayName = os.hostname();
  const daemonDirectory = path.join(userData, "computer");
  const credentials = new CredentialStore(
    path.join(daemonDirectory, "credential.json"),
  );

  // The default LINGER_HOME of the installer.
  const home = lingerHome();
  bootstrapDesktopAirgapColdBoot(home, process.env, config.get().airgap, app);
  let devLocalmodels: ReturnType<typeof readDevLocalmodelsOverride>;
  try {
    devLocalmodels = readDevLocalmodelsOverride(process.env, home);
  } catch (error) {
    log.error("desktop.start_failed", { error: String(error) });
    dialog.showErrorBox(
      "LingerX could not start",
      error instanceof Error ? error.message : String(error),
    );
    log.flushSync();
    app.exit(1);
    return;
  }
  if (devLocalmodels)
    log.info("desktop.dev_localmodels_enabled", {
      python: devLocalmodels.python,
      module_dir: devLocalmodels.moduleDirectory,
      home,
    });
  const webSessionCookie = createWebSessionCookieReader(session.defaultSession);
  const loginShell = resolveLoginShell(log);
  const { outboundFetch, updateFetch, bundleUpdateFetch } =
    createAirgapGuardedFetches(loginShell, log, {
      netFetch: (input, init) => net.fetch(input, init),
      fromPartition: (part, opts) => session.fromPartition(part, opts),
      resolveProxy: (url) => session.defaultSession.resolveProxy(url),
    });
  const shellDaemonPath = daemonExecutable();
  const nodeBinaryName = process.platform === "win32" ? "node.exe" : "node";
  const bundleStoreRef: { current?: BundleStoreModule } = {};
  const bundleUpdaterRef: { current?: BundleUpdaterModule } = {};
  const releaseOrchestratorRef: { current?: ReleaseOrchestratorModule } = {};
  const healthWatchdogRef: { current?: HealthWatchdogModule } = {};
  const switchReleaseServicesRef: {
    current?: (
      release: LocalReleaseDescriptor,
      changed: readonly BundleModuleId[],
    ) => Promise<void>;
  } = {};
  const shellVersion =
    (!app.isPackaged && process.env.LINGER_SHELL_VERSION) || VERSION;
  const daemonRef: { current?: ComputerDaemonModule } = {};
  const deferredUpgradeRef: {
    current?: DeferredUpgradeModule.DeferredBackgroundUpgradeCoordinator;
  } = {};
  const effectiveShellDaemonPathRef: { current: string } = {
    current: shellDaemonPath,
  };
  const isLocalServerMode = async (): Promise<boolean> =>
    (await localServer.hasLocalInstance(config.get())) ||
    (!app.isPackaged && process.env.LINGER_ENABLE_BUNDLE_UPDATER === "1");
  const activeDaemonExecutable = async (): Promise<string> =>
    resolveActiveDaemonExecutable({
      isLocalMode: isLocalServerMode,
      shellVersion,
      shellDaemonPath: effectiveShellDaemonPathRef.current,
      readRelease: () =>
        bundleStoreRef.current?.currentRelease() ?? Promise.resolve(undefined),
      readBundledDaemonExecutable: () =>
        bundleStoreRef.current?.currentDaemonExecutable() ??
        Promise.resolve(undefined),
    });
  const activeAppVersion = async (): Promise<string> =>
    resolveEffectiveAppVersion({
      isLocalMode: isLocalServerMode,
      shellVersion,
      readCurrentVersion: async () =>
        (await bundleStoreRef.current?.currentRelease())?.appVersion,
    });
  const activeReleaseChannel = async (): Promise<
    SetupTelemetryChannel | undefined
  > => {
    const release = await resolveEffectiveBundleRelease({
      isLocalMode: isLocalServerMode,
      shellVersion,
      readRelease: () =>
        bundleStoreRef.current?.currentRelease() ?? Promise.resolve(undefined),
    });
    return release?.channel;
  };
  const effectiveRuntimeRefs: StagedRuntimeEnvRefs = {
    computerToolsDir: computerToolsDirectory(),
  };
  const localServer = new LocalServerModule({
    home,
    fetch: outboundFetch,
    isOnline: () => net.isOnline(),
    daemonDirectory,
    rearviewDirectory:
      process.env.LINGER_REARVIEW_DIR?.trim() ||
      path.join(userData, "rearview"),
    daemonExecutable: activeDaemonExecutable,
    effectiveAppVersion: activeAppVersion,
    skipAutoResume: () => config.get().appMode === "gateway",
    beforeResume: async () => {
      await releaseOrchestratorRef.current?.recoverInterruptedPending();
    },
    version: VERSION,
    inspectEnv: inspectEnv(loginShell),
    macosVersion: () => process.getSystemVersion(),
    installerDirectory: path.join(here, "../installer"),
    bundledNodePath: app.isPackaged
      ? path.join(process.resourcesPath, "runtime", "bin", nodeBinaryName)
      : path.join(here, "../computer/runtime/bin", nodeBinaryName),
    ...(__SOURCE_ARCHIVE__ ? { sourceArchive: __SOURCE_ARCHIVE__ } : {}),
    ...(__SOURCE_DEPENDENCIES__
      ? { sourceDependencies: __SOURCE_DEPENDENCIES__ }
      : {}),
    // Developers install their own linger checkout instead.
    ...(process.env.LINGER_CHECKOUT
      ? { checkout: process.env.LINGER_CHECKOUT }
      : {}),
    // The window's session is the default one, which enrollment reads too.
    signIn: (server, email, password) =>
      signInWithPassword(server, email, password, (cookie) =>
        session.defaultSession.cookies.set({ url: server.origin, ...cookie }),
      ),
    signInLocal: (server) =>
      signInWithLocalIdentity(server, (cookie) =>
        session.defaultSession.cookies.set({ url: server.origin, ...cookie }),
      ),
    sessionCookie: webSessionCookie,
    // On Linux the sign-in needs to know when no browser opened.
    openExternal: (url) =>
      process.platform === "linux" ? openWithXdg(url) : shell.openExternal(url),
    // The system proxy (fixed or PAC) the voice services reach Soniox with.
    resolveProxy: (url) => session.defaultSession.resolveProxy(url),
    loginShellEnv: loginShell,
    ...createDetachedWorkCallbacks({
      getDaemon: () => daemonRef.current,
      getDeferredUpgrade: () => deferredUpgradeRef.current,
      getStagedRuntimeEnv: () => buildStagedRuntimeEnv(effectiveRuntimeRefs),
    }),
  });
  // Start resolving the active local home in parallel with module construction
  // so cold-start daemon lookup avoids an extra serial disk wait.
  const activeLocalHomePromise = localServer.activeHome();
  const needsSetup =
    !config.get().computerId && !isStandaloneGatewayInstall(config.get());
  // The tray tooltip names the badge count the SPA sends over IPC.
  let requestQuit = (): Promise<void> => Promise.resolve();
  const tray = new TrayModule({
    quit: () => void requestQuit(),
    isLocalMode: isLocalServerMode,
  });
  const mobileCompanionRef: { current?: MobileCompanionModule } = {};
  const dockVisibilityRef: { current?: DockVisibilityLingerxModule } = {};
  const openExternal = (url: string): Promise<void> =>
    process.platform === "linux" ? openWithXdg(url) : shell.openExternal(url);
  const windows: WindowManagerModule = new WindowManagerModule({
    preload: path.join(here, "../preload/index.cjs"),
    shellPreload: path.join(here, "../preload/shell.cjs"),
    gatewayPreload: path.join(here, "../preload/gateway.cjs"),
    initialGatewayMode: () => config.get().appMode === "gateway",
    background: background || needsSetup,
    localServerManaged: (url) => localServer.ownsWindow(url),
    localServerResumable: async (url) =>
      Boolean(config.get().computerId) && (await localServer.isStarting(url)),
    approvedPreviewOrigins: async () =>
      (await localServer.ownsWindow())
        ? localServer.approvedDocumentPreviewOrigins()
        : new Set<string>(),
    downloadsDir: () => app.getPath("downloads"),
    openExternal,
    resolveProxy: (url) => session.defaultSession.resolveProxy(url),
    loginShellEnv: loginShell,
    hideOnClose: () => {
      if (process.platform === "darwin") {
        return (
          dockVisibilityRef.current?.resolveMainWindowCloseDecision(
            windows.window(),
          ) ?? true
        );
      }
      return process.platform !== "linux" || setup.visible()
        ? true
        : tray.checkAvailable();
    },
    onBeforeShow: () => {
      void dockVisibilityRef.current?.restoreDock("window_show");
    },
    onHiddenOnClose: () => {
      void dockVisibilityRef.current?.handleMainWindowClosedToHide(
        windows.window(),
      );
    },
    requestQuit: () => requestQuit(),
    openMobileCompanion: () => mobileCompanionRef.current?.show(),
    ...(process.platform === "darwin"
      ? {
          microphoneAccess: {
            getStatus: () =>
              systemPreferences.getMediaAccessStatus("microphone"),
            ask: () => systemPreferences.askForMediaAccess("microphone"),
          },
        }
      : {}),
  });
  const bus = new EventBus();
  const driverUpdater = new DriverUpdater({
    platform: process.platform as "darwin" | "win32" | "linux",
    arch: process.arch,
    existsSync,
    env: process.env,
    launchExecutable: async (executablePath) => {
      const error = await shell.openPath(executablePath);
      if (error) throw new Error(error);
    },
    openExternal,
    onStateChange: () => bus.emit("driver-update.changed"),
    onBusyChange: (busy) => bus.emit("driver-update.busy", busy),
    ...(process.platform === "win32" && process.arch === "x64"
      ? {
          directInstall: {
            fetch: outboundFetch,
            downloadDirectory: path.join(userData, "driver-updates"),
            detectGpuName: detectWindowsNvidiaGpuName,
            verifyAuthenticode: verifyWindowsAuthenticode,
            runInstaller: runWindowsDriverInstaller,
            readPendingUpdate: () => config.get().pendingDriverUpdate,
            writePendingUpdate: (record) => {
              config.update({ pendingDriverUpdate: record });
            },
            systemUptimeSeconds: () => os.uptime(),
          },
        }
      : {}),
  });
  const piPrewarmer = new BundledPiPrewarmer({
    computerToolsDir: () => effectiveRuntimeRefs.computerToolsDir,
    toolsNodePath: () => effectiveRuntimeRefs.toolsNodePath,
    log,
  });
  const macPermissions =
    process.platform === "darwin"
      ? new MacPermissions({
          home: app.getPath("home"),
          asked: () => config.get().permissionsAsked,
          markAsked: (id) => {
            const asked = config.get().permissionsAsked;
            if (!asked.includes(id))
              config.update({ permissionsAsked: [...asked, id] });
          },
        })
      : undefined;
  const setup = new SetupWindowModule({
    preload: path.join(here, "../preload/setup.cjs"),
    version: VERSION,
    defaultDisplayName,
    show: () =>
      !background &&
      !config.get().computerId &&
      !isStandaloneGatewayInstall(config.get()),
    loginItem: {
      get: () => loginItemAdapter.get(),
      set: (on) => loginItemAdapter.set(on),
    },
    driverUpdater,
    piPrewarmer,
    onClosedWithoutApp: () => app.quit(),
    ...(macPermissions ? { permissions: macPermissions } : {}),
  });
  const onboardingLx = lx.create(here, VERSION, activeDaemonExecutable);
  const language = new LanguageModule({
    systemLanguages: () => app.getPreferredSystemLanguages(),
  });
  const status = new StatusModule();
  const updateInstall = app.isPackaged
    ? updateInstallFor(process.platform, process.execPath, existsSync)
    : undefined;
  const macAppBundle =
    updateInstall?.kind === "app-bundle" ? updateInstall.appBundle : undefined;
  const activeLocalHome = await activeLocalHomePromise;
  const stagedRuntime = await prepareStagedShellRuntime({
    isPackaged: app.isPackaged,
    activeLocalHome,
    shellDaemonPath,
    rawComputerToolsDir: computerToolsDirectory(),
    rawTeamhubCliDir: path.join(here, "../teamhub-cli"),
    updateInstall,
    resourcesPath: process.resourcesPath,
    execPath: process.execPath,
    log,
  });
  const effectiveShellDaemonPath = stagedRuntime.daemonPath;
  const effectiveComputerToolsDir = stagedRuntime.computerToolsDir;
  effectiveShellDaemonPathRef.current = effectiveShellDaemonPath;
  effectiveRuntimeRefs.computerToolsDir = effectiveComputerToolsDir;
  effectiveRuntimeRefs.windowsRuntimeDir = stagedRuntime.windowsRuntimeDir;

  const startupHealth = createDesktopStartupHealthTracker({
    readConfig: () => config.get(),
    getLocalServerPhase: () => localServer.status().phase,
    isDaemonConnected: () =>
      daemonRef.current?.daemonInstanceSnapshot().connected ?? false,
    isDaemonPendingBinaryRotation: () =>
      daemonRef.current?.pendingBinaryRotation() ?? false,
    isInitialAttachSettled: () =>
      daemonRef.current?.initialAttachSettled() ?? false,
    hasPendingDeferredUpgrade: () =>
      deferredUpgradeRef.current?.hasPendingUpgrade() ?? false,
    isManagedLocalServer: isManagedLocalServerConfig,
    isStandaloneGateway: isStandaloneGatewayInstall,
  });

  const updater = new UpdaterModule({
    version: VERSION,
    platform: process.platform,
    arch: process.arch,
    daemonExecutable: effectiveShellDaemonPath,
    install: updateInstall,
    downloadDirectory: path.join(userData, "updates"),
    logDirectory: path.join(userData, "logs"),
    fetch: observeDesktop(updateFetch),
    prepareUpdate: (stagedPath, signal) =>
      localServer.prepareUpdateTool(stagedPath, signal),
    ...(process.platform === "win32" && app.isPackaged
      ? {
          verifyWindowsAppSignature: (stagedTarget) =>
            verifyWindowsAppBundleSignature(
              stagedTarget,
              process.execPath,
              undefined,
              { log },
            ),
        }
      : {}),
    canSurviveShellRestart: createCanSurviveShellRestart({
      platform: process.platform,
      shellVersion,
      stagedRuntime,
      getDaemon: () => daemonRef.current,
      getBundleStore: () => bundleStoreRef.current,
    }),
    canCleanupReplacedBundles: () =>
      (daemonRef.current?.initialAttachSettled() ?? true) &&
      !(deferredUpgradeRef.current?.hasPendingUpgrade() ?? false) &&
      !(daemonRef.current?.pendingBinaryRotation() ?? false),
    isCurrentVersionStartupVerified: () =>
      startupHealth.isCurrentVersionStartupVerified(),
    onCleanupReplacedBundlesAllowed: createPruneStagedRuntimesCallback({
      getHome: () => localServer.home,
      stagedRuntime,
      getDaemon: () => daemonRef.current,
    }),
    announce: (state) => {
      if (!Notification.isSupported()) return;
      const notice = new Notification(updateNotice(state, language.t));
      // Retain the wrapper and defer the update action past the native
      // click/activate_action stack; see notification-lifecycle.ts.
      retainNotification(notice, () => {
        void updater.install({ userInitiated: true }).catch((error) => {
          log.warn("desktop.update_install_failed", { error: String(error) });
        });
      });
      notice.show();
    },
    restart: async (opts) =>
      lifecycle.requestRestart({ detachDaemon: !opts?.cleanRestart }),
    prepareQuit: (opts) =>
      opts.reset
        ? lifecycle.cancelPreparedUpdateQuit()
        : lifecycle.prepareUpdateQuit({ detachDaemon: !opts.cleanRestart }),
    quit: async (opts) =>
      lifecycle.requestUpdateQuit({ detachDaemon: !opts?.cleanRestart }),
    enterUpdateDrain: (reason) => daemon.enterUpdateDrain(reason),
    enterUpdateDrainConfirmed: (reason) =>
      daemon.enterUpdateDrainConfirmed(reason),
    exitUpdateDrain: () => daemon.exitUpdateDrain(),
    stopTasksBeforeUpdate: async () => {
      // Persist the structured force-switch update hint before terminating
      // active Daemon operations so TeamHub attributes interrupted runs to
      // update_install rather than an unconsumed manual_quit or generic crash,
      // and avoid HTTP Room Run cancel (which sets `runs.canceled` and blocks
      // TeamHub's InterruptedTaskWatchdog from auto-resuming delegated Tasks).
      await reportForceSwitch(config, webSessionCookie, log);
      await daemon.stopTasksAndTerminate(DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON);
      return undefined;
    },
    isVoiceIdle: () => !windows.hasVoiceWindow(),
    openExternal: (url) => shell.openExternal(url),
    rollback: {
      activatePreviousRelease: async (release, changed) => {
        if (!switchReleaseServicesRef.current) {
          throw new Error("Local release switching is not initialized");
        }
        await switchReleaseServicesRef.current(release, changed);
      },
      isTransitioning: () =>
        releaseOrchestratorRef.current?.isTransitioning() ?? false,
      getBundleUpdaterState: () => bundleUpdaterRef.current?.state(),
      getOrchestratorState: () => releaseOrchestratorRef.current?.state(),
      stopWatchdogObservation: () => {
        healthWatchdogRef.current?.stopObservation();
      },
      onRollbackComplete: ({ scope }) => {
        if (scope === "web") {
          windows.webContents()?.reloadIgnoringCache();
        } else {
          windows.loadServer("retry");
        }
      },
    },
    isManagedByBundleUpdater: () =>
      bundleUpdaterRef.current?.shouldManageUpdates() ?? false,
  });
  let cachedSigningInfoPromise:
    | Promise<Awaited<ReturnType<typeof inspectMacAppSigning>>>
    | undefined;
  // The app's own macOS permissions, which the daemon asks about over stdio
  // and the page acts on over IPC.
  const desktopPermissions =
    process.platform === "darwin"
      ? {
          permissions: new SystemPermissions({
            screenAccessStatus: () =>
              systemPreferences.getMediaAccessStatus("screen"),
            microphoneAccessStatus: () =>
              systemPreferences.getMediaAccessStatus("microphone"),
            askForMicrophoneAccess: () =>
              systemPreferences.askForMediaAccess("microphone"),
            isTrustedAccessibilityClient: (prompt) =>
              systemPreferences.isTrustedAccessibilityClient(prompt),
            captureScreens: () =>
              desktopCapturer.getSources(screenCaptureRegistrationOptions()),
            openExternal: (url) => shell.openExternal(url),
          }),
          macPermissions,
          signingInfo: () => {
            cachedSigningInfoPromise ??= inspectMacAppSigning(macAppBundle);
            return cachedSigningInfoPromise;
          },
          openExternal: (url: string) => shell.openExternal(url),
          relaunch: () => lifecycle.requestRestart({ detachDaemon: false }),
        }
      : undefined;
  const coldStartLocalMode = await isLocalServerMode();
  const { initialDaemon, initialCliNodePath } =
    await resolveStartupDaemonContext({
      home: activeLocalHome,
      stagedRuntime,
      shellVersion,
      isLocalMode: coldStartLocalMode,
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      execPath: process.execPath,
      log,
    });
  syncAboutPanelVersion(
    app,
    initialDaemon.appVersion || shellVersion,
    shellVersion,
  );
  effectiveRuntimeRefs.toolsNodePath = initialDaemon.toolsNodePath;
  const bundlePublicKey =
    !app.isPackaged && process.env.LINGER_UPDATE_PUBLIC_KEY_FILE
      ? readFileSync(process.env.LINGER_UPDATE_PUBLIC_KEY_FILE, "utf8")
      : undefined;
  const optionalPacks = createDesktopOptionalPacksRuntime({
    isPackaged: app.isPackaged,
    fetch: updateFetch,
    home,
    resourcesPath: process.resourcesPath ?? "",
    ...(bundlePublicKey ? { publicKeyPem: bundlePublicKey } : {}),
    getConfig: () => config.get(),
    effectiveRuntimeRefs,
    getDaemon: () => daemonRef.current,
    localServer,
    bundleStoreRef,
    log,
  });
  const unifiedGatewayDrainRef: {
    current?: {
      getStatus(): Promise<{
        readonly running: boolean;
        readonly activeRequests: number;
      }>;
    };
  } = {};
  const daemon = new ComputerDaemonModule({
    initialGatewayOnly: () => config.get().appMode === "gateway",
    waitForGatewayDrain: async (timeoutMs) => {
      const gw = unifiedGatewayDrainRef.current;
      if (!gw) return;
      const deadline = Date.now() + Math.max(0, timeoutMs);
      while (Date.now() < deadline) {
        const st = await gw.getStatus().catch(() => undefined);
        if (!st || !st.running || st.activeRequests <= 0) return;
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 150);
          timer.unref?.();
        });
      }
    },
    // On macOS packaged builds, the detached Go daemon hosts the signed
    // embedded `cua-driver` process directly from staged `computer-tools`
    // so Computer Use stays attributed to Linger AND survives Shell restarts.
    cuaDaemonHosted: process.platform === "darwin" && app.isPackaged,
    deferBinaryRotationToCoordinator: true,
    spawn: spawnDaemon(
      initialDaemon.daemonPath,
      path.join(userData, "logs", "computer-daemon.log"),
    ),
    detachedSocket: true,
    expectedDaemonExecutable: initialDaemon.daemonPath,
    expectedAppVersion: initialDaemon.appVersion || shellVersion,
    credentials,
    directory: daemonDirectory,
    resolveLingerHome: () => localServer.activeHome(),
    // The staged/store teamhub CLI, run by isolated Node so runtimes reply with
    // a matching version without depending on LingerX.app / LingerX.exe.
    teamhubCliDirectory: initialDaemon.teamhubCliDirectory,
    defaultDisplayName,
    env: Promise.all([
      daemonEnv(
        loginShell,
        effectiveRuntimeRefs,
        initialDaemon.appVersion || shellVersion,
        initialCliNodePath,
      ),
      localServer.initialRuntimeReady,
    ]).then(([env]) => env),
    resolveProxy: (url) => session.defaultSession.resolveProxy(url),
    detectOsProxyConfig: () => detectSystemProxyConfig(),
    observePowerResume: (listener) => {
      powerMonitor.on("resume", listener);
      return () => {
        powerMonitor.off("resume", listener);
      };
    },
    localmodelsKit: localServer,
    reconcileLocalmodelsRuntime: async (ctx, env) => {
      await localServer.reconcileLocalmodelsRuntimeEnvironment({ ctx, env });
    },
    ...(devLocalmodels ? { devLocalmodels } : {}),
    ...(process.platform === "win32"
      ? { protect: protectWithDaemon(initialDaemon.daemonPath) }
      : {}),
    ...desktopPermissions,
  });
  daemonRef.current = daemon;
  const power = new PowerGuardModule(electronPower(), {
    delegateActivityBlocking: true,
  });
  const herdrCoreBridge = new HerdrCoreBridgeModule({
    daemonStateDirectory: path.join(daemonDirectory, "state"),
    stateDir: path.join(userData, "worktrees"),
    detectorDeps: { loginShellEnv: loginShell },
    powerMonitor,
    openPath: (directoryPath) => shell.openPath(directoryPath),
    ...(process.platform === "linux" ? { openWithXdg } : {}),
  });
  const bundleTarget =
    (!app.isPackaged && process.env.LINGER_BUNDLE_TARGET) ||
    `${process.platform}-${process.arch}`;
  const seedDirectory =
    !app.isPackaged && process.env.LINGER_SEED_DIR
      ? path.resolve(process.env.LINGER_SEED_DIR)
      : path.join(here, "../seed");
  const hasCustomUpdateFeed = Boolean(configuredUpdateFeedUrl(config.get()));
  const rawCheckDelay = process.env.LINGER_BUNDLE_CHECK_DELAY_MS
    ? Number(process.env.LINGER_BUNDLE_CHECK_DELAY_MS)
    : undefined;
  const bundleCheckDelayMs =
    rawCheckDelay !== undefined &&
    Number.isFinite(rawCheckDelay) &&
    (!app.isPackaged || (hasCustomUpdateFeed && rawCheckDelay >= 1_000))
      ? rawCheckDelay
      : undefined;
  const rawCheckInterval = process.env.LINGER_BUNDLE_CHECK_INTERVAL_MS
    ? Number(process.env.LINGER_BUNDLE_CHECK_INTERVAL_MS)
    : undefined;
  const bundleCheckIntervalMs =
    rawCheckInterval !== undefined &&
    Number.isFinite(rawCheckInterval) &&
    (!app.isPackaged || (hasCustomUpdateFeed && rawCheckInterval >= 5_000))
      ? rawCheckInterval
      : undefined;

  const bundleStore = new BundleStoreModule({
    home: () => localServer.home,
    seedDirectory,
    target: bundleTarget,
    shouldImportSeed: isLocalServerMode,
    shouldDeferSeedCommit: createDeferredSeedGuard({
      daemon,
      getDeferredUpgrade: () => deferredUpgradeRef.current,
    }),
    getApplyingVersion: () => releaseOrchestratorRef.current?.applyingVersion(),
  });
  bundleStoreRef.current = bundleStore;
  const deferredUpgrade = createDesktopDeferredUpgradeCoordinator({
    windows,
    localServer,
    daemon,
    bundleStore,
    updater,
    stagedRuntime,
  });
  deferredUpgradeRef.current = deferredUpgrade;
  const bundleUpdater = new BundleUpdaterModule({
    shellVersion,
    target: bundleTarget,
    enabled: app.isPackaged || process.env.LINGER_ENABLE_BUNDLE_UPDATER === "1",
    isLocalMode: isLocalServerMode,
    maintainsLocalModels: () => localServer.maintainsLocalModels(),
    fetch: observeDesktop(bundleUpdateFetch),
    getSourceGeneration: () => updater.sourceGeneration(),
    onShellUpgradeRequired: async ({
      manifest,
      background,
      signal,
      sourceGeneration,
      rawManifestBytes,
      signature,
    }) => {
      if (signal?.aborted) return { failed: false };
      if (
        manifest.shell &&
        compareVersions(manifest.shell.version, shellVersion) > 0
      ) {
        await updater.applyVerifiedShell(manifest.shell, {
          releaseNotesUrl:
            compareVersions(manifest.shell.version, manifest.appVersion) === 0
              ? manifest.releaseNotesUrl
              : undefined,
          background,
          ...(signal ? { signal } : {}),
          ...(sourceGeneration !== undefined ? { sourceGeneration } : {}),
          ...(rawManifestBytes && signature
            ? {
                signedManifest: {
                  manifestBase64: rawManifestBytes.toString("base64"),
                  signature,
                },
              }
            : {}),
        });
        return { failed: signal?.aborted ? false : updater.lastCheckFailed() };
      }
      await updater.check({ background });
      return { failed: signal?.aborted ? false : updater.lastCheckFailed() };
    },
    onManifestMissing: async ({ background, signal }) => {
      if (signal?.aborted) return { failed: false };
      // Schema 2 release channels remain the fallback when a Schema 3 app-
      // manifest is missing, including `latest`'s Shell manifest at
      // `latest/download/manifest.json`.
      await updater.check({ background });
      return { failed: signal?.aborted ? false : updater.lastCheckFailed() };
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
        shellVersion,
        channel,
        background,
        manifest,
        hasCustomV2Feed: Boolean(configuredUpdateFeedUrl(config.get())),
        shellRetryAllowed,
        ...(rawManifestBytes ? { rawManifestBytes } : {}),
        ...(signature ? { signature } : {}),
      }),
    onPromoteManualCheck: () => {
      updater.promoteActiveCheck();
    },
    getApplyingVersion: () => releaseOrchestratorRef.current?.applyingVersion(),
    ...(bundlePublicKey ? { publicKey: bundlePublicKey } : {}),
    ...(bundleCheckDelayMs !== undefined
      ? { checkDelayMs: bundleCheckDelayMs }
      : {}),
    ...(bundleCheckIntervalMs !== undefined
      ? { checkIntervalMs: bundleCheckIntervalMs }
      : {}),
  });
  bundleUpdaterRef.current = bundleUpdater;
  const dbBackupHooks = createV2DatabaseBackupHooks({
    getHome: () => bundleStore.home,
    installerDirectory: path.join(here, "../installer"),
    resourcesPath: app.isPackaged ? process.resourcesPath : undefined,
    log,
  });

  const healthWatchdog = new HealthWatchdogModule();
  healthWatchdogRef.current = healthWatchdog;
  const healthGateTimeoutMs =
    !app.isPackaged && process.env.LINGER_HEALTH_GATE_TIMEOUT_MS
      ? Number(process.env.LINGER_HEALTH_GATE_TIMEOUT_MS)
      : undefined;
  const healthGateIntervalMs =
    !app.isPackaged && process.env.LINGER_HEALTH_GATE_INTERVAL_MS
      ? Number(process.env.LINGER_HEALTH_GATE_INTERVAL_MS)
      : undefined;
  const switchReleaseServices = async (
    release: LocalReleaseDescriptor,
    changed: readonly BundleModuleId[],
  ): Promise<void> => {
    const services: ("teamhub" | "node-services" | "web")[] = [];
    if (changed.includes("backend")) {
      services.push("teamhub", "node-services");
    }
    if (changed.includes("web")) {
      services.push("web");
    }
    if (services.length > 0 && (await localServer.hasLocalInstance())) {
      // Delegate service release switching (`teamhub`, `node-services`,
      // and/or `web`) directly through installer.js with `release.appVersion`
      // (including `source: "shell"` baseline modules) so process leases
      // record `release.appVersion` while PostgreSQL and LiveKit stay up.
      await localServer.switchRelease(release.appVersion, { services });
    }
    if (changed.includes("backend")) {
      reloadDaemonBinaryForRelease({
        release,
        daemon,
        stagedRuntime,
        storeHome: bundleStore.home,
        userData,
        shellVersion,
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        execPath: process.execPath,
        runtimeRefs: effectiveRuntimeRefs,
        isValidSemver,
      });
    }
    log.info("release_orchestrator.services_restarted", {
      appVersion: release.appVersion,
      changed,
    });
  };
  switchReleaseServicesRef.current = switchReleaseServices;

  const releaseOrchestrator = new ReleaseOrchestratorModule({
    deferStartupRecovery: true,
    isLocalMode: isLocalServerMode,
    naturalIdleMode: true,
    isRollbackInProgress: () => updater.isRollingBack(),
    activeOperations: () =>
      daemon.running() +
      daemon.modelInvokes() +
      (!app.isPackaged &&
      process.env.LINGER_TEST_BUSY_FILE &&
      existsSync(process.env.LINGER_TEST_BUSY_FILE)
        ? 1
        : 0),
    isVoiceIdle: () => !windows.hasVoiceWindow(),
    enterUpdateDrain: (reason) => daemon.enterUpdateDrain(reason),
    enterUpdateDrainConfirmed: (reason) =>
      daemon.enterUpdateDrainConfirmed(reason),
    exitUpdateDrain: () => daemon.exitUpdateDrain(),
    stopActiveOperations: async () => {
      // Interrupt active Daemon work with `update_install` while keeping it fenced.
      await reportForceSwitch(config, webSessionCookie, log);
      await daemon.interruptActiveForUpdate(
        DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON,
      );
    },
    ...(healthGateTimeoutMs !== undefined &&
    Number.isFinite(healthGateTimeoutMs)
      ? { healthGateTimeoutMs }
      : {}),
    ...(healthGateIntervalMs !== undefined &&
    Number.isFinite(healthGateIntervalMs)
      ? { healthGateIntervalMs }
      : {}),
    stopServicesBeforeBackup: async (services) => {
      if (await localServer.hasLocalInstance()) {
        await localServer.stopServices(services);
      }
    },
    ensureDatabaseRunning: async () => {
      if (await localServer.hasLocalInstance()) {
        await localServer.startDatabase();
      }
    },
    backupDatabase: dbBackupHooks.backupDatabase,
    restoreDatabase: dbBackupHooks.restoreDatabase,
    readFailedServiceLogs: createFailedServiceLogReader({
      getHome: () => bundleStore.home,
    }),
    onProgress: (progress) => {
      const detailByStage = {
        preparing: offlineMessages.updatingPrepare,
        stopping: offlineMessages.updatingStopping,
        switching: offlineMessages.updatingSwitching,
        verifying: offlineMessages.updatingVerifying,
        complete: offlineMessages.updatingComplete,
        rolling_back: offlineMessages.updatingRollback,
        rolled_back: offlineMessages.updatingRolledBack,
      } as const;
      windows.showUpdatingProgress({
        title: language.t(offlineMessages.updatingServicesTitle),
        detail: language.t(detailByStage[progress.stage]),
        percent: progress.percent,
        tone: progress.tone,
      });
    },
    onComplete: () => {
      windows.loadServer("retry");
    },
    onRollbackComplete: () => {
      windows.loadServer("retry");
    },
    onManualRecoveryBlocked: (reason) => {
      localServer.blockForManualRecovery(reason);
    },
    onAbort: () => {
      windows.loadServer("retry");
    },
    onStagedCandidateDiscarded: (appVersion) => {
      bundleUpdater.clearStagedState(appVersion);
    },
    restartServices: switchReleaseServices,
    restoreBaselineServices: async (changed) => {
      const servicesToRestore: ("teamhub" | "node-services" | "web")[] = [];
      if (changed.includes("backend")) {
        servicesToRestore.push("teamhub", "node-services");
      }
      if (changed.includes("web")) {
        servicesToRestore.push("web");
      }
      if (
        servicesToRestore.length > 0 &&
        (await localServer.hasLocalInstance())
      ) {
        await localServer.restoreBaselineRelease({
          services: servicesToRestore,
        });
      }
      if (changed.includes("backend")) {
        reloadDaemonBinaryWithRuntime({
          daemon,
          stagedRuntime,
          storeHome: bundleStore.home,
          userData,
          appVersion: shellVersion,
          shellVersion,
          isPackaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
          execPath: process.execPath,
          runtimeRefs: effectiveRuntimeRefs,
          isValidSemver,
        });
      }
      log.info("release_orchestrator.baseline_services_restored", {
        changed,
      });
    },
    buildHealthProbes: (release, changed) => {
      const origin = config.get().serverUrl;
      const localOrigin =
        origin && isLoopbackOrigin(origin) ? origin : undefined;
      return buildV2HealthProbes({
        release,
        changed,
        localOrigin,
        isPackaged: app.isPackaged,
        loadLocalPorts: () => localServer.localPorts(),
        verifyServiceProcess: (service, expectedReleaseVersion) =>
          localServer.verifyServiceProcess(service, expectedReleaseVersion),
        verifyLocalIdentity: () => localServer.verifyLocalIdentity(),
      });
    },
    applyLocalmodels: createApplyLocalmodelsHook({
      bundleStore,
      daemon,
      target: bundleTarget,
    }),
    suspendAutoRecovery: (reason) => localServer.suspendRecovery(reason),
  });
  releaseOrchestratorRef.current = releaseOrchestrator;
  bus.on("release.committed", (appVersion) => {
    syncAboutPanelVersion(app, appVersion, shellVersion);
  });
  startupHealth.attachBus(bus, () => {
    updater.requestDeferredCleanup();
  });
  bus.on("release.rolled_back", () => {
    void activeAppVersion().then((effectiveVersion) => {
      syncAboutPanelVersion(app, effectiveVersion, shellVersion);
    });
  });
  bus.on("server.changed", () => {
    // Defer one microtask so LocalServerModule's synchronous server.changed
    // listener updates config.localServer before activeAppVersion() checks it.
    queueMicrotask(() => {
      void activeAppVersion().then((effectiveVersion) => {
        syncAboutPanelVersion(app, effectiveVersion, shellVersion);
      });
    });
  });
  bus.on("computer.failed", (reason) => {
    if (reason && healthWatchdog.isObserving()) {
      void healthWatchdog.recordCrash("computer-daemon", reason);
    }
  });
  bus.on("local-server.unreachable", () => {
    if (healthWatchdog.isObserving()) {
      void healthWatchdog.recordCrash(
        "local-server",
        "Local server became unreachable during post-commit observation",
      );
    }
  });
  const diagnostics = new DiagnosticsModule({
    userData,
    logs: path.join(userData, "logs"),
    home,
    version: VERSION,
    output: () => app.getPath("downloads"),
    openFolder: (folder) => shell.openPath(folder),
    showFile: (file) => shell.showItemInFolder(file),
    outbox: path.join(userData, "diagnostics-outbox"),
  });
  const enrollment = new EnrollmentModule({
    defaultDisplayName,
    credentials,
    daemonIdentityFile: path.join(
      daemonDirectory,
      "state",
      "daemon-identity.json",
    ),
    sessionCookie: webSessionCookie,
  });
  const mobileCompanion = new MobileCompanionModule({
    preload: path.join(here, "../preload/mobile-companion.cjs"),
    userData,
    version: VERSION,
    defaultHostName: defaultDisplayName,
    localServer,
    status,
    daemon,
    power,
    herdrCoreBridge,
    sessionCookie: webSessionCookie,
    onBeforeShow: () => {
      void dockVisibilityRef.current?.restoreDock("auxiliary_window_show");
    },
  });
  mobileCompanionRef.current = mobileCompanion;
  const tailscaleMesh = new TailscaleMeshModule({
    defaultHostName: defaultDisplayName,
    localServer,
    confirmJoin: async (hubUrl, hostName) => {
      const parent = windows.window();
      const targetLabel = hostName ? `${hostName} (${hubUrl})` : hubUrl;
      const options = {
        type: "question" as const,
        buttons: ["Join Hub", "Cancel"],
        defaultId: 0,
        cancelId: 1,
        title: "Join LingerX Hub",
        message: `Connect this LingerX device to ${targetLabel}?`,
        detail:
          "Your Rooms, Documents, and Wiki will sync with that Hub over your local network or Tailscale, and this computer's local Agents will connect to it. Your local LingerX data will be preserved.",
      };
      const result = parent
        ? await dialog.showMessageBox(parent, options)
        : await dialog.showMessageBox(options);
      return result.response === 0;
    },
    setSessionCookie: async (hubUrl, sessionCookie) => {
      const secure = new URL(hubUrl).protocol === "https:";
      await session.defaultSession.cookies.set({
        url: hubUrl,
        name: "teamhub_session",
        value: sessionCookie,
        path: "/",
        httpOnly: true,
        secure,
        sameSite: "lax",
      });
    },
    triggerEnroll: () => {
      void enrollment.enroll().catch((error: unknown) => {
        log.warn("tailscale_mesh.auto_enroll_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    },
  });
  const pinnedCards = new PinnedCardsModule();
  const worldRadio = new WorldRadioModule();
  const imessageStateFile = path.join(userData, "imessage", "state.json");
  const imessage =
    process.platform === "darwin"
      ? new IMessageModule({
          runtime: new IMsgRuntime({
            root: path.join(userData, "imessage", "imsg"),
            fetch: observeDesktop(outboundFetch, "download"),
          }),
          permissions: new IMessagePermissions({
            home: app.getPath("home"),
            asked: () => config.get().imessage.automationAsked,
            enabled: () => config.get().imessage.enabled,
            markAsked: () => {
              const imessage = config.get().imessage;
              if (!imessage.automationAsked)
                config.update({
                  imessage: { ...imessage, automationAsked: true },
                });
            },
          }),
          openExternal: (url) => shell.openExternal(url),
          // Fresh stores: each reads the file the stopped bridge left.
          channelState: {
            clear: () => new IMessageStateStore(imessageStateFile).clear(),
            resetTarget: () =>
              new IMessageStateStore(imessageStateFile).resetTarget(),
          },
          createBridge: ({
            handles,
            selfHandles,
            executable,
            onState,
            pairing,
          }) =>
            new IMessageChannel({
              transport: new IMsgRpc({ executable, log }),
              teamhub: new IMessageTeamHubClient({
                serverUrl: () => config.get().serverUrl,
                tenantId: () => config.get().tenantId,
                cookie: webSessionCookie,
                fetch: observeDesktop(outboundFetch, "sync"),
              }),
              store: new IMessageStateStore(imessageStateFile),
              handles,
              selfHandles,
              pairing,
              chatUrl: (roomId, tenantId) => {
                const { serverUrl, tenantId: configuredTenantId } =
                  config.get();
                const effectiveTenantId = tenantId ?? configuredTenantId;
                return serverUrl && effectiveTenantId
                  ? new URL(
                      `/t/${encodeURIComponent(effectiveTenantId)}/rooms/${encodeURIComponent(roomId)}/chat`,
                      serverUrl,
                    ).toString()
                  : undefined;
              },
              documentUrl: (documentId, tenantId) => {
                const { serverUrl, tenantId: configuredTenantId } =
                  config.get();
                const effectiveTenantId = tenantId ?? configuredTenantId;
                return serverUrl && effectiveTenantId
                  ? new URL(
                      `/t/${encodeURIComponent(effectiveTenantId)}/documents/${encodeURIComponent(documentId)}`,
                      serverUrl,
                    ).toString()
                  : undefined;
              },
              renderHtmlToPdf,
              log,
              // Follow Web Settings (English until explicitly changed) instead
              // of the macOS shell's OS-locale fallback so iMessage replies
              // match the language shown in Settings.
              t: (message, ...values) =>
                translator(config.get().language ?? "en")(message, ...values),
              onState,
              serverUrl: () => config.get().serverUrl,
            }),
        })
      : undefined;
  const fetchWithSession = (
    url: string,
    signal?: AbortSignal,
    init?: { readonly method?: string },
  ) =>
    (windows.webContents()?.session ?? session.defaultSession).fetch(url, {
      credentials: "include",
      ...(init?.method ? { method: init.method } : {}),
      signal,
    });
  const workspaceGrants = new WorkspaceGrantsModule({
    pickDirectory: async () => {
      const result = await dialog.showOpenDialog({
        properties: ["openDirectory", "createDirectory"],
      });
      return result.canceled ? undefined : result.filePaths[0];
    },
    defaultDirectory: path.join(app.getPath("home"), "LingerX"),
  });
  const localVaultsHost = localVaultsWiring.createDesktopLocalVaultsHost({
    electron: { app, dialog, shell },
    daemonDirectory,
    daemonExecutable: activeDaemonExecutable,
    resolveEnv: () => inspectEnv(loginShell),
    config,
    userData,
    home,
    lifecycle,
    deps: {
      daemon,
      localServer,
      tray,
      bundleStore,
      optionalPacks,
      enrollment,
      updater,
      workspaceGrants,
    },
    log,
  });
  unifiedGatewayDrainRef.current = localVaultsHost.unifiedGateway;
  const { airgapController, coreModulesController } =
    createDesktopAirgapControllers({
      homeDir: home,
      env: process.env,
      resolveSessionCookie: webSessionCookie,
      dialogApi: dialog,
      getTranslator: () => translator(config.get().language ?? "en"),
      onStopHostDriver: () => void daemon.stopHostDriver(),
      resolveUnifiedGateway: () => localVaultsHost.unifiedGateway,
      resolveArtifactPreviews: () => ({
        setAirgapSuspended: (suspended) =>
          windows.setArtifactPreviewsAirgapSuspended(suspended),
      }),
    });
  const gatewayModeController = new GatewayModeController({
    ...(localVaultsHost.unifiedGateway
      ? { unifiedGateway: localVaultsHost.unifiedGateway }
      : {}),
    ...(localVaultsHost.resourceManager
      ? { resourceManager: localVaultsHost.resourceManager }
      : {}),
    isUpdaterBusy: () => {
      const kind = updater.state().kind;
      return kind === "downloading" || kind === "installing";
    },
  });
  const dockVisibility = new DockVisibilityLingerxModule({
    ...(app.dock ? { dock: app.dock } : {}),
    checkTrayAvailable: () => tray.checkAvailable(),
    isTrayAvailableSync: () => tray.isAvailableSync(),
    isMainWindowVisible: () => Boolean(windows.window()?.isVisible()),
    isAppHidden: () =>
      process.platform === "darwin" &&
      typeof app.isHidden === "function" &&
      app.isHidden(),
    getAllWindows: () => BaseWindow.getAllWindows(),
    observeBrowserWindowCreated: (listener) => {
      const onCreated = (_event: unknown, win: BrowserWindow): void => {
        listener(win);
      };
      app.on("browser-window-created", onCreated);
      return () => {
        app.off("browser-window-created", onCreated);
      };
    },
    observeAppActivated: (listener) => {
      app.on("did-become-active", listener);
      app.on("browser-window-focus", listener);
      return () => {
        app.off("did-become-active", listener);
        app.off("browser-window-focus", listener);
      };
    },
    onEmergencyRecoverWindow: () => {
      windows.show();
    },
  });
  dockVisibilityRef.current = dockVisibility;
  const powerAwake = new PowerAwakeLingerxModule({
    host: electronPowerAwake(),
    ...(localVaultsHost.unifiedGateway
      ? { unifiedGateway: localVaultsHost.unifiedGateway }
      : {}),
    optionalPacks: optionalPacks.manager,
    driverUpdater,
  });
  const haptics = new HapticsLingerxModule({
    helperPath: path.join(shellComputerDirectory(), "linger-haptics"),
    observeSuspend: (listener) => {
      powerMonitor.on("suspend", listener);
      return () => {
        powerMonitor.off("suspend", listener);
      };
    },
  });
  const globalDictation = wireGlobalDictation({
    here,
    config,
    daemonDirectory,
    sessionCookie: webSessionCookie,
    isMeetingRecordingActive: () => windows.hasActiveMeetingRecording(),
    ...(desktopPermissions ? { permissions: desktopPermissions } : {}),
    fetchImpl: outboundFetch,
    log,
  });
  const meetingCallDetector = wireMeetingCallDetector({
    config,
    daemonDirectory,
    sessionCookie: webSessionCookie,
    isMeetingRecordingActive: () => windows.hasActiveMeetingRecording(),
    isGlobalDictationActive: () => {
      const state = globalDictation.getState().state;
      return state === "listening" || state === "transcribing";
    },
    fetchImpl: outboundFetch,
    log,
  });
  process.once("exit", () => {
    powerAwake.forceRelease("process_exit");
    haptics.disposeSync();
    globalDictation.zeroizeAndDispose();
    void meetingCallDetector.dispose();
  });

  const pluginsDir = path.join(app.getPath("home"), ".lingerx", "plugins");
  const localPluginImporter = new LocalPluginImporter({
    daemonExecutable: activeDaemonExecutable,
    pickZipFile: async () => {
      const result = await dialog.showOpenDialog({
        properties: ["openFile"],
        filters: [{ name: "LingerX Plugin", extensions: ["zip"] }],
      });
      return result.canceled ? undefined : result.filePaths[0];
    },
    pluginsDir,
    ...(process.platform === "win32"
      ? { protect: protectWithDaemon(shellDaemonPath) }
      : {}),
    log,
  });
  const marketplace = new PluginMarketplace({
    pluginsDir,
    importer: localPluginImporter,
    cacheFile: path.join(userData, "plugin-marketplaces.json"),
    fetch: outboundFetch,
  });
  await localPluginImporter
    .recover()
    .catch(() => log.warn("local_plugin.recovery_failed", {}));

  const modules: Module[] = [
    {
      name: "Config",
      dependsOn: [],
      start: async () => {},
      stop: async () => {},
    },
    {
      name: "BundledPiPrewarm",
      dependsOn: [],
      start: async () => {},
      stop: () => piPrewarmer.stop(),
    },
    bundleStore,
    healthWatchdog,
    language,
    herdrCoreBridge,
    enrollment,
    workspaceGrants,
    daemon,
    deferredUpgrade,
    status,
    power,
    powerAwake,
    dockVisibility,
    haptics,
    windows,
    localServer,
    mobileCompanion,
    tailscaleMesh,
    airgapController,
    coreModulesController,
    gatewayModeController,
    bundleUpdater,
    releaseOrchestrator,
    diagnostics,
    setup,
    onboardingLx,
    new QuickNoteModule({
      preload: path.join(here, "../preload/quick-note.cjs"),
      sessionCookie: webSessionCookie,
    }),
    wirePointChat({
      here,
      sessionCookie: webSessionCookie,
      permissions: desktopPermissions,
    }),
    wireTeachTask({ here }),
    globalDictation,
    meetingCallDetector,
    pinnedCards,
    new PocketHandoffModule({
      screenLock: electronScreenLock(),
      sessionCookie: webSessionCookie,
    }),
    worldRadio,
    new HudIslandModule({
      preload: path.join(here, "../preload/hud-island.cjs"),
      sessionCookie: webSessionCookie,
      userDataDir: userData,
      homeDir: app.getPath("home"),
      localServerRootDir: () => localServer.home?.trim() || home,
      extraBlockedRoots: [home],
    }),
    new WatchPipModule({
      preload: path.join(here, "../preload/watch-pip-lingerx.cjs"),
      ...(localVaultsHost.openKitchen
        ? { openKitchen: localVaultsHost.openKitchen }
        : {}),
      windows,
    }),
    new GlobalShortcutModule(),
    updater,
    tray,
    new AppMenuModule({
      headless: headlessDisplay,
      setMenu: (template) =>
        Menu.setApplicationMenu(Menu.buildFromTemplate(template)),
      quit: () => void requestQuit(),
      focusApp: () => {
        if (process.platform === "darwin") app.focus({ steal: true });
      },
      sendDiagnostics: () =>
        void sendWithPrompts(
          diagnostics.sender,
          diagnosticsDialogs(() => windows.window(), language.t),
        ),
    }),
    ...(imessage ? [imessage] : []),
    new DesktopIpcModule({
      defaultDisplayName,
      // Electron's count badge exists on macOS and Linux only.
      ...(process.platform === "win32" ? {} : { badge: app }),
      shellVersion,
      isLocalMode: isLocalServerMode,
      ...(desktopPermissions ? { permissions: desktopPermissions } : {}),
      tray,
      driverUpdater,
      herdrCoreBridge,
      piPrewarmer,
      mobileCompanion,
      tailscaleMesh,
      tunnelControlToken: () =>
        resolveTeamHubLocalControlToken(
          localServer.home?.trim() || home,
          process.env,
        ),
      syncManualVirtualNetHosts: (hosts, syncRequest) =>
        syncManualVirtualNetHostsToTeamHub({
          serverUrl: config.get().serverUrl,
          readConfig: () => config.get(),
          hosts,
          ...(syncRequest?.mode ? { mode: syncRequest.mode } : {}),
          ...(syncRequest?.hasPendingSync !== undefined
            ? { hasPendingSync: syncRequest.hasPendingSync }
            : {}),
          resolveAuthToken: () =>
            resolveTeamHubLocalControlToken(home, process.env),
          resolveSessionCookie: webSessionCookie,
          log,
        }),
      pinnedCards,
      optionalPacks: optionalPacks.manager,
      ...storageHosts(daemon, localServer, shell, openWithXdg, openExternal, {
        openObsidianWithXdg: openObsidianPathWithXdg,
      }),
      artifactFiles: new ArtifactFiles({
        cacheRoot: path.join(userData, "artifact-files"),
        downloadsDir: app.getPath("downloads"),
        resolveServerUrl: () => config.get().serverUrl,
        fetchFile: fetchWithSession,
        openPath: (filePath) => shell.openPath(filePath),
        openExternal,
        openFileWithXdg: openSafeArtifactFileWithXdg,
        renderHtmlToPdf,
        showItemInFolder: (targetPath) => shell.showItemInFolder(targetPath),
      }),
      agentPackages: createWindowAgentPackages(
        app.getPath("downloads"),
        dialog,
        (targetPath) => shell.showItemInFolder(targetPath),
        () => windows.window(),
      ),
      artifactFolders: new ArtifactFolders({
        cacheRoot: path.join(userData, "artifact-folders"),
        downloadsDir: app.getPath("downloads"),
        resolveServerUrl: () => config.get().serverUrl,
        fetchArchive: fetchWithSession,
        openPath: (directoryPath) => shell.openPath(directoryPath),
        openWithXdg,
        showItemInFolder: (targetPath) => shell.showItemInFolder(targetPath),
      }),
      localPluginImporter,
      marketplace,
      changelog: new ChangelogClient({
        cacheFile: path.join(userData, "changelog-cache.json"),
        bundled:
          typeof __BUNDLED_CHANGELOG__ !== "undefined"
            ? __BUNDLED_CHANGELOG__
            : null,
        fetch: observeDesktop(bundleUpdateFetch, "update"),
        log,
      }),
      aboutHost: localVaultsWiring.createDesktopAboutHost({
        userData,
        isPackaged: app.isPackaged,
        localHomeDir: () => localServer.home,
        openWithXdg,
        shell,
        restartApp: createDesktopBusyRestartFromLanguage({
          dialog,
          getWindow: () => windows.window(),
          isBusy: () =>
            status.current().tone === "busy" ||
            daemon.running() + daemon.modelInvokes() > 0 ||
            releaseOrchestrator.isTransitioning(),
          language,
          requestRestart: () =>
            lifecycle.requestRestart({ detachDaemon: false }),
        }),
      }),
      localVaultsHost,
      developerModeHost: {
        initialCdpRuntime: initialCdpRuntimeStatus(startupCdpDecision, {
          platform: process.platform,
          isPackaged: app.isPackaged,
        }),
        openDevTools: () => windows.openDevTools(),
      },
      setupTelemetry: new SetupTelemetryController({
        config,
        currentVersion: activeAppVersion,
        currentChannel: activeReleaseChannel,
        fetch: outboundFetch,
        log,
      }),
      imessage: imessage !== undefined,
    }),
  ];
  const host = new ModuleHost(modules, { config, log, bus });

  // Closing the main window hides to tray; explicit quit tears down services.
  app.on("window-all-closed", () => {});
  const relaunchArgs = (): string[] =>
    process.argv.slice(1).filter((arg) => arg !== "--background");
  const relaunchApp = async (): Promise<void> => {
    if (!macAppBundle) {
      app.relaunch({
        ...(stableWindowsLauncher ? { execPath: stableWindowsLauncher } : {}),
        args: relaunchArgs(),
      });
      return;
    }
    try {
      await scheduleMacAppRelaunch({
        appBundle: macAppBundle,
        env: macRelaunchEnv(process.env),
      });
      log.info("desktop.relaunch_scheduled", {
        method: "launch_services",
        app_bundle: macAppBundle,
      });
    } catch (error) {
      log.warn("desktop.relaunch_fallback", {
        app_bundle: macAppBundle,
        error: String(error),
      });
      app.relaunch({ args: relaunchArgs() });
    }
  };
  if (lifecycle.shouldAbortStart()) return;
  // Tasks run in the app, so quitting takes this computer offline; every
  // user-initiated quit path (Tray, Cmd+Q, Dock, App menu) confirms when
  // tasks are actively running, a V2 update is transitioning, or a staged
  // shell update is waiting to apply on quit, while automatic
  // updater/uninstaller/CLI `--quit` exits proceed without blocking.
  const quitGuard = createQuitGuard({
    isBusy: () =>
      status.current().tone === "busy" || releaseOrchestrator.isTransitioning(),
    getWaitingShellVersion: () => updater.waitingApplyVersionOnQuit(),
    isAutomaticQuit: () => lifecycle.shouldAbortStart(),
    confirmBusyQuit: createDesktopBusyQuitConfirm({
      dialog,
      getWindow: () => windows.window(),
      language,
    }),
    prepareQuit: () => {
      // Only release PowerAwakeGuard once quit is confirmed (never before
      // busy-quit confirmation, so cancelling quit preserves sleep blocking).
      dockVisibility.prepareQuit();
      haptics.prepareQuit();
      globalDictation.zeroizeAndDispose();
      void meetingCallDetector.dispose();
      powerAwake.forceRelease("prepare_quit");
      const stopReason = lifecycle.beginQuit();
      host.abortStart();
      windows.prepareQuit();
      if (stopReason === "quit") updater.prepareQuit();
      return stopReason;
    },
    reportShutdownCause: forQuit(config, webSessionCookie, lifecycle, log),
    stopTasksBeforeQuit: async (budgetMs) => {
      // Arm stop-tasks shutdown reason and cancel overlays before host.stop().
      daemon.prepareStopTasksOnQuit();
      const current = config.get();
      await stopActiveRoomRunsBeforeQuit({
        serverUrl: current.serverUrl,
        tenantId: current.tenantId,
        sessionCookie: webSessionCookie,
        log,
        ...(budgetMs !== undefined
          ? { timeoutMs: Math.min(2_500, budgetMs) }
          : {}),
      });
    },
    prepareShutdown: async (budgetMs) => {
      await releaseOrchestrator.prepareShutdown(budgetMs).catch((error) => {
        log.warn("release_orchestrator.prepare_shutdown_failed", {
          error: String(error),
        });
      });
    },
    detachDaemonForUpdate: async () =>
      lifecycle.shouldDetachDaemonOnUpdate()
        ? daemon.detachForUpdate()
        : daemon.prepareHostRestartTermination(),
    // Stop local models via live Daemon before ModuleHost.stop() terminates it.
    stopLocalModels: async (budgetMs) => {
      const requestedAt = lifecycle.quitStartedAt();
      await localServer.stopLocalModelsOnQuit(daemon.stateDirectory(), {
        ...(requestedAt !== undefined ? { requestedAt } : {}),
        timeoutMs: budgetMs,
      });
    },
    // Setup and the uninstaller pass `--quit --keep-services` so their own
    // `--stop` or warm `/update` does not race local service teardown; explicit
    // `--quit` returns stopReason `"quit"` and tears down local models/services.
    stopHost: async (reason, budgetMs) => {
      localVaultsHost.unifiedGateway?.dispose();
      await host.stop(
        reason,
        budgetMs !== undefined ? { timeoutMs: budgetMs } : undefined,
      );
    },
    // Run the bounded local-service teardown (`--stop [--skip-localmodels]`)
    // after ModuleHost.stop() with its dedicated reserved QuitGuard budget so
    // ComputerDaemon and WindowManager are already stopped and local services
    // are never left orphaned.
    stopLocalServices: async (budgetMs) => {
      const requestedAt = lifecycle.quitStartedAt();
      await localServer.stopLocalServicesOnQuit({
        ...(requestedAt !== undefined ? { requestedAt } : {}),
        timeoutMs: budgetMs,
      });
    },
    applyWaitingUpdateOnQuit: () =>
      updater.applyWaitingOnQuit({ relaunch: lifecycle.shouldRelaunch() }),
    requestAppQuit: () => app.quit(),
    relaunchIfNeeded: async () => {
      if (lifecycle.shouldRelaunch()) await relaunchApp();
    },
    exitApp: () => {
      log.flushSync();
      app.exit(0);
    },
    onShutdownError: (stage, error) => {
      log.warn("desktop.quit_shutdown_error", {
        stage,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  });
  requestQuit = () => quitGuard.requestQuit();
  app.on("before-quit", (event) => {
    // Immediately wipe any RAM-only dictation buffer on before-quit without
    // permanently disposing the controller if busy-quit confirmation is cancelled.
    globalDictation.clearLastDictation();
    quitGuard.handleBeforeQuit(event);
  });
  app.on("will-quit", () => {
    globalDictation.zeroizeAndDispose();
    void meetingCallDetector.dispose();
  });
  try {
    await host.start();
    if (lifecycle.shouldAbortStart()) return;
    localVaultsHost.markDaemonReady?.();
    const effectiveAppVersion = await activeAppVersion();
    syncAboutPanelVersion(app, effectiveAppVersion, shellVersion);
    // Uptime since process start, to see where launch time goes.
    log.info("desktop.started", {
      version: VERSION,
      appVersion: effectiveAppVersion,
      background,
      readyMs: readyAt,
      startedMs: Math.round(process.uptime() * 1000),
    });
    lifecycle.markStarted(() => {
      void dockVisibility.restoreDock("activate");
      setup.showApp();
    });
  } catch (error) {
    lifecycle.markStartFailed();
    if (lifecycle.shouldAbortStart()) {
      log.info("desktop.start_aborted_on_quit", { error: String(error) });
      return;
    }
    log.error("desktop.start_failed", { error: String(error) });
    dialog.showErrorBox(
      "LingerX",
      language.t(dialogMessages.startFailed, { error: String(error) }),
    );
    log.flushSync();
    app.exit(1);
  }
}

// Asks what to do about a config.json that exists but cannot be read: true
// to read it again (Try Again), false to quit. Show File points at it. The
// settings are what is unreadable, so the dialog speaks the system's
// language.
async function askAboutUnreadableConfig({
  file,
  reason,
}: UnreadableConfig): Promise<boolean> {
  const t = translator(matchLanguage(app.getPreferredSystemLanguages()));
  for (;;) {
    const { response } = await dialog.showMessageBox({
      type: "error",
      title: "LingerX",
      message: t(dialogMessages.configUnreadable),
      detail: t(dialogMessages.configUnreadableDetail, { file, reason }),
      buttons: [
        t(dialogMessages.tryAgain),
        t(dialogMessages.showFile),
        t(dialogMessages.quit),
      ],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
    if (response !== 1) return response === 0;
    shell.showItemInFolder(file);
  }
}

// LINGER_COMPUTER_DAEMON overrides the daemon for development. Packaged
// builds ship it under resources/computer; development builds it into
// dist/computer/<platform>-<arch>.
function daemonExecutable(): string {
  const name =
    process.platform === "win32"
      ? "linger-computer-daemon.exe"
      : "linger-computer-daemon";
  if (process.env.LINGER_COMPUTER_DAEMON)
    return path.resolve(process.env.LINGER_COMPUTER_DAEMON);
  return path.join(shellComputerDirectory(), name);
}

function shellComputerDirectory(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, "computer")
    : path.join(here, "../computer", `${process.platform}-${process.arch}`);
}

// Shell-bundled computer tools (CuaDriver.app, Playwright, QuickJS). Kept in
// the signed Shell bundle and passed explicitly via LINGER_COMPUTER_TOOLS_DIR
// when the daemon binary is hot-reloaded from `<LINGER_HOME>/store/backend/`.
function computerToolsDirectory(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, "cli", "computer-tools")
    : path.join(
        here,
        "../computer-tools",
        `${process.platform}-${process.arch}`,
        "cli",
        "computer-tools",
      );
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const { hostname } = new URL(origin);
    return (
      hostname === "127.0.0.1" ||
      hostname === "localhost" ||
      hostname === "::1" ||
      hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

function electronPower(): PowerApi {
  return {
    closedLidHelper: closedLidHelper(
      process.platform,
      shellComputerDirectory(),
    ),
    block: () => powerSaveBlocker.start("prevent-app-suspension"),
    unblock: (id) => powerSaveBlocker.stop(id),
    onPowerEvent: (listener) => {
      const suspend = (): void => listener("suspend");
      const resume = (): void => listener("resume");
      const ac = (): void => listener("on-ac");
      const battery = (): void => listener("on-battery");
      const lock = (): void => listener("lock-screen");
      const unlock = (): void => listener("unlock-screen");
      powerMonitor.on("suspend", suspend);
      powerMonitor.on("on-ac", ac);
      powerMonitor.on("on-battery", battery);
      powerMonitor.on("lock-screen", lock);
      powerMonitor.on("unlock-screen", unlock);
      powerMonitor.on("resume", resume);
      return () => {
        powerMonitor.off("suspend", suspend);
        powerMonitor.off("on-ac", ac);
        powerMonitor.off("on-battery", battery);
        powerMonitor.off("lock-screen", lock);
        powerMonitor.off("unlock-screen", unlock);
        powerMonitor.off("resume", resume);
      };
    },
  };
}

function electronPowerAwake(): PowerAwakeHostApi {
  const readBatteryStatus = createPlatformBatteryReader({
    platform: process.platform,
    isOnBatteryPower: () => powerMonitor.isOnBatteryPower(),
  });
  return {
    blocker: {
      start: (mode) => powerSaveBlocker.start(mode),
      stop: (id) => powerSaveBlocker.stop(id),
      isStarted: (id) => powerSaveBlocker.isStarted(id),
    },
    battery: {
      isOnBatteryPower: () => powerMonitor.isOnBatteryPower(),
      readBatteryStatus,
      onBatterySourceChange: (listener) => {
        const onAc = (): void => listener(false);
        const onBattery = (): void => listener(true);
        powerMonitor.on("on-ac", onAc);
        powerMonitor.on("on-battery", onBattery);
        return () => {
          powerMonitor.off("on-ac", onAc);
          powerMonitor.off("on-battery", onBattery);
        };
      },
    },
  };
}

function electronScreenLock(): ScreenLockApi {
  return {
    onLockChange: (listener) => {
      const locked = (): void => listener("lock-screen");
      const unlocked = (): void => listener("unlock-screen");
      powerMonitor.on("lock-screen", locked);
      powerMonitor.on("unlock-screen", unlocked);
      return () => {
        powerMonitor.off("lock-screen", locked);
        powerMonitor.off("unlock-screen", unlocked);
      };
    },
  };
}

async function resolveLoginShell(
  log: Logger,
): Promise<Record<string, string> | undefined> {
  const started = Date.now();
  const login = await loginShellEnvironment();
  log.info("computer_daemon.login_shell", {
    resolved: login !== undefined,
    duration_ms: Date.now() - started,
  });
  return login;
}

// The user's terminal environment for read-only setup inspection (--inspect),
// keeping LINGER_* controls while adding the login shell's PATH and profile.
// Never forwarded to --resume, BYOK checks, or the serving installer that
// starts local services.
async function inspectEnv(
  loginShell: Promise<Record<string, string> | undefined>,
): Promise<Record<string, string>> {
  const login = await loginShell;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(
    withLoginShell(process.env as Record<string, string>, login),
  )) {
    if (value === undefined) continue;
    env[name] = value;
  }
  return env;
}

// The user's terminal environment, which runtimes inherit, without the app's
// own control variables. The runtime paths stay for the daemon config; the
// daemon keeps LINGER_* from runtimes.
async function daemonEnv(
  loginShell: Promise<Record<string, string> | undefined>,
  runtimeRefs: Readonly<StagedRuntimeEnvRefs>,
  appVersion?: string,
  cliNodePath?: string,
): Promise<Record<string, string>> {
  const login = await loginShell;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(
    withLoginShell(process.env as Record<string, string>, login),
  )) {
    if (value === undefined || /^(ELECTRON_|LINGER_)/i.test(name)) continue;
    env[name] = value;
  }
  env.LINGER_HOME = lingerHome(process.env);
  for (const name of Object.values(RUNTIME_PATHS)) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  env.LINGER_CLI_NODE_PATH = cliNodePath || process.execPath;
  if (appVersion && isValidSemver(appVersion))
    env.LINGER_APP_VERSION = appVersion;
  const kitFeedUrl = process.env.LINGER_LOCALMODELS_KIT_FEED_URL?.trim();
  if (kitFeedUrl) env.LINGER_LOCALMODELS_KIT_FEED_URL = kitFeedUrl;
  const kitAutoUpdate = process.env.LINGER_LOCALMODELS_KIT_AUTO_UPDATE?.trim();
  if (kitAutoUpdate) {
    env.LINGER_LOCALMODELS_KIT_AUTO_UPDATE = kitAutoUpdate;
  }
  const kitUpdateChannel = process.env[ENV_LOCALMODELS_UPDATE_CHANNEL]?.trim();
  if (kitUpdateChannel) {
    env[ENV_LOCALMODELS_UPDATE_CHANNEL] = kitUpdateChannel;
  }
  const desktopUpdateChannel = process.env[ENV_DESKTOP_UPDATE_CHANNEL]?.trim();
  if (desktopUpdateChannel) {
    env[ENV_DESKTOP_UPDATE_CHANNEL] = desktopUpdateChannel;
  }
  Object.assign(env, buildStagedRuntimeEnv(runtimeRefs));
  if (runtimeRefs.optionalPacksDir)
    env.LINGER_OPTIONAL_PACKS_DIR = runtimeRefs.optionalPacksDir;
  return env;
}

const PDF_RENDER_TIMEOUT_MS = 15_000;
const IMESSAGE_PDF_PARTITION = "imessage-pdf";
let imessagePdfQueue: Promise<void> = Promise.resolve();

// Renders self-contained printable HTML to A4 PDF using a single reused
// non-persistent, network-blocked sandboxed Chromium partition with serialized
// execution and a bounded timeout so iMessage attachments open natively on iOS
// without leaking partitions, cookies, or unhandled rejections.
async function renderHtmlToPdf(html: string): Promise<Uint8Array> {
  const prev = imessagePdfQueue;
  let release!: () => void;
  imessagePdfQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await renderHtmlToPdfExclusive(html);
  } finally {
    release();
  }
}

async function renderHtmlToPdfExclusive(html: string): Promise<Uint8Array> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "linger-imsg-pdf-"));
  const htmlPath = path.join(dir, "document.html");
  const expectedUrl = pathToFileURL(htmlPath).href;
  const pdfSession = session.fromPartition(IMESSAGE_PDF_PARTITION, {
    cache: false,
  });
  pdfSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: details.url !== expectedUrl });
  });
  let win: BrowserWindow | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await writeFile(htmlPath, html, { encoding: "utf8", mode: 0o600 });
    win = new BrowserWindow({
      show: false,
      width: 794,
      height: 1123,
      webPreferences: {
        partition: IMESSAGE_PDF_PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: false,
      },
    });
    markTransientOverlayWindow(win);
    const renderPromise = (async (): Promise<Uint8Array> => {
      await win.loadFile(htmlPath);
      const pdf = await win.webContents.printToPDF({
        pageSize: "A4",
        printBackground: true,
      });
      return new Uint8Array(pdf);
    })();
    // Suppress late rejections if the timeout wins and finally destroys win.
    renderPromise.catch(() => undefined);
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error("PDF render timed out")),
        PDF_RENDER_TIMEOUT_MS,
      );
    });
    return await Promise.race([renderPromise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    pdfSession.webRequest.onBeforeRequest(null);
    if (win && !win.isDestroyed()) win.destroy();
    await pdfSession.clearStorageData().catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
