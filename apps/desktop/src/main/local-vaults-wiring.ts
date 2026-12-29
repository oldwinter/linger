import { mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Dialog } from "electron";

import { translator } from "../i18n/language.js";
import type { ConfigStore } from "./config.js";
import {
  CredentialVaultBridge,
  CredentialVaultKeyring,
} from "./credential-vault.js";
import {
  DEEP_LINK_SCHEMES,
  DeepLinkRouter,
  extractDeepLinkFromArgv,
} from "./deep-link.js";
import type { OptionalPackState } from "../shared/optional-packs-api.js";
import type { DesktopCoreServiceRestartId } from "../shared/resource-manager-api.js";
import type { DesktopAboutHost } from "./desktop-ipc.js";
import type { DesktopLocalVaultsIpcHost } from "./desktop-ipc-local-vaults.js";
import type { DesktopRuntimeHealthRecheckResult } from "../shared/api.js";
import { dialogMessages } from "./dialogs.messages.js";
import type { EnrollmentModule } from "./enrollment.js";
import { FileOrganizerBridge } from "./file-organizer.js";
import {
  executeRestartCoreService,
  type RestartCoreServiceHost,
} from "./local-server-restart.js";
import {
  LocalVaultsBridge,
  createDaemonControlRequester,
  openObsidianUriOnLinux,
} from "./local-vaults.js";
import type { Logger } from "./log.js";
import { OpenKitchenBridge } from "./open-kitchen.js";
import {
  ResourceManagerBridge,
  type ElectronProcessMetricLike,
} from "./resource-manager.js";
import {
  AssistantWorkspacesBridge,
  type AssistantWorkspacesGrantAuthorizer,
} from "./assistant-workspaces.js";
import { StorageManagerBridge } from "./storage-manager.js";
import type {
  UpdaterScanBudget,
  UpdaterStaleDownloadsInspection,
  UpdaterStaleDownloadsPruneResult,
} from "./updater.js";
import { UnifiedGatewayBridge } from "./unified-gateway.js";
import { LocalModelsUxBridge } from "./local-models-ux-bridge.js";

export interface DeepLinkAppLike {
  readonly isPackaged: boolean;
  on(
    event: "open-url",
    listener: (event: { preventDefault: () => void }, url: string) => void,
  ): unknown;
  on(
    event: "second-instance",
    listener: (event: unknown, argv: string[]) => void,
  ): unknown;
  setAsDefaultProtocolClient(
    protocol: string,
    path?: string,
    args?: string[],
  ): boolean;
  getPath(name: "home" | "downloads"): string;
  getAppMetrics?(): readonly ElectronProcessMetricLike[];
}

export interface DialogLike extends Pick<Dialog, "showMessageBox"> {
  showOpenDialog(options: {
    properties: Array<"openDirectory" | "createDirectory">;
  }): Promise<{ canceled: boolean; filePaths: string[] }>;
  showSaveDialog?(options: {
    defaultPath?: string;
    filters?: Array<{ name: string; extensions: string[] }>;
  }): Promise<{ canceled: boolean; filePath?: string }>;
}

export interface ShellLike {
  openExternal(url: string): Promise<void>;
  openPath(fullPath: string): Promise<string>;
  showItemInFolder(fullPath: string): void;
}

export function createDesktopAboutHost(options: {
  readonly userData: string;
  readonly isPackaged: boolean;
  readonly localHomeDir: () => string;
  readonly openWithXdg: (target: string) => Promise<void>;
  readonly shell: Pick<ShellLike, "openPath" | "openExternal">;
  readonly restartApp: () => Promise<boolean | void>;
}): DesktopAboutHost {
  return {
    userDataDir: options.userData,
    logsDir: path.join(options.userData, "logs"),
    updatesDir: path.join(options.userData, "updates"),
    localHomeDir: options.localHomeDir,
    isPackaged: options.isPackaged,
    revealPath: async (targetPath) => {
      mkdirSync(targetPath, { recursive: true });
      if (process.platform === "linux") {
        await options.openWithXdg(targetPath);
        return;
      }
      const err = await options.shell.openPath(targetPath);
      if (err) throw new Error(err);
    },
    openExternal: (url) =>
      process.platform === "linux"
        ? options.openWithXdg(url)
        : options.shell.openExternal(url),
    restartApp: options.restartApp,
  };
}

const earlyQueue: Array<{
  readonly url: string;
  readonly source: "open-url" | "argv" | "second-instance";
}> = [];
let activeRouter: DeepLinkRouter | undefined;

function dispatchDeepLink(
  url: string,
  source: "open-url" | "argv" | "second-instance",
): void {
  if (activeRouter) {
    activeRouter.enqueueRaw(url, source);
  } else {
    earlyQueue.push({ url, source });
  }
}

export function initEarlyDeepLinks(
  electronApp: Pick<DeepLinkAppLike, "on">,
  lifecycle: { handleSecondInstance: (argv: readonly string[]) => void },
  argv: readonly string[],
): void {
  const coldStart = extractDeepLinkFromArgv(argv);
  if (coldStart) dispatchDeepLink(coldStart, "argv");
  electronApp.on("open-url", (event, url) => {
    event.preventDefault();
    dispatchDeepLink(url, "open-url");
  });
  electronApp.on("second-instance", (_event, incomingArgv) => {
    const incomingUrl = extractDeepLinkFromArgv(incomingArgv);
    if (incomingUrl) dispatchDeepLink(incomingUrl, "second-instance");
    lifecycle.handleSecondInstance(incomingArgv);
  });
}

export function registerPackagedDeepLinkSchemes(
  electronApp: Pick<
    DeepLinkAppLike,
    "isPackaged" | "setAsDefaultProtocolClient"
  >,
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
): void {
  if (!electronApp.isPackaged || process.env.LINGER_DESKTOP_USER_DATA) return;
  for (const scheme of DEEP_LINK_SCHEMES) {
    if (platform === "win32") {
      // Pass `--` before `%1` so Chromium/Electron cannot interpret a crafted
      // protocol argument as a command-line flag.
      electronApp.setAsDefaultProtocolClient(scheme, execPath, ["--"]);
    } else {
      electronApp.setAsDefaultProtocolClient(scheme);
    }
  }
}

export interface DesktopLocalVaultsDeps {
  readonly enrollment: Pick<EnrollmentModule, "signedInAs">;
  readonly daemon?: {
    rotateToExpectedBinaryNow: () => Promise<{
      readonly launchedPid?: number;
    } | void>;
  };
  readonly localServer?: RestartCoreServiceHost & {
    readonly isGatewayManagedRecordMissing?: () => boolean;
  };
  readonly bundleStore?: {
    readCurrent: () => Promise<{ readonly appVersion?: string } | undefined>;
  };
  readonly tray?: {
    setResourceManager?: (bridge: ResourceManagerBridge) => void;
    setUnifiedGateway?: (bridge: UnifiedGatewayBridge) => void;
    refreshResourceHealth?: () => void;
  };
  readonly optionalPacks?: {
    readonly manager: {
      snapshot: () => Promise<{
        packs: ReadonlyArray<{ id: string; state: OptionalPackState }>;
      }>;
    };
  };
  readonly updater?: {
    inspectStaleUpdateDownloads(
      budget?: UpdaterScanBudget,
    ): Promise<UpdaterStaleDownloadsInspection>;
    pruneStaleUpdateDownloads(): Promise<UpdaterStaleDownloadsPruneResult>;
  };
  readonly workspaceGrants?: AssistantWorkspacesGrantAuthorizer;
}

export function createDesktopLocalVaultsHost(options: {
  readonly electron: {
    readonly app: DeepLinkAppLike;
    readonly dialog: DialogLike;
    readonly shell: ShellLike;
  };
  readonly daemonDirectory: string;
  readonly daemonExecutable: () => string | Promise<string>;
  readonly resolveEnv?: () => NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv>;
  readonly config: Pick<ConfigStore, "get" | "update"> &
    Partial<Pick<ConfigStore, "pointChatPrivacyExclusionsCorrupted">>;
  readonly userData: string;
  readonly home: string;
  readonly lifecycle: { handleActivate: () => void };
  readonly deps: DesktopLocalVaultsDeps;
  readonly log: Logger;
}): DesktopLocalVaultsIpcHost {
  const { config, deps: resourceDeps } = options;
  const optionalPacks = resourceDeps.optionalPacks?.manager;
  const { app: electronApp, dialog, shell } = options.electron;
  registerPackagedDeepLinkSchemes(electronApp);
  const resolveDaemonStateDir = () =>
    path.join(options.daemonDirectory, "state");
  const requestDaemon = createDaemonControlRequester(
    resolveDaemonStateDir,
    process.platform,
  );
  const pickDirectory = async () => {
    const result = await dialog.showOpenDialog({
      properties: ["openDirectory"],
    });
    return result.canceled ? undefined : result.filePaths[0];
  };
  const fileOrganizer = new FileOrganizerBridge({
    config: () => config.get(),
    signedInAs: (tenantId, actor) =>
      resourceDeps.enrollment.signedInAs(tenantId, actor),
    executable: options.daemonExecutable,
    home: options.home,
    userData: options.userData,
    pick: pickDirectory,
    confirm: async (folder, items, undo) => {
      const t = translator(config.get().language ?? "en");
      const m = dialogMessages;
      const changes = items.slice(0, 5).map(({ source, name, folder }) => {
        const target = path.join(folder, name);
        return undo ? `${target} → ${source}` : `${source} → ${target}`;
      });
      if (items.length > changes.length)
        changes.push(
          t(m.sendConsentMore, { count: items.length - changes.length }),
        );
      const answer = await dialog.showMessageBox({
        type: "question",
        defaultId: 0,
        cancelId: 0,
        message: t(undo ? m.restoreFiles : m.organizeFiles, {
          count: items.length,
        }),
        detail: t(m.organizeDetail, {
          folder,
          changes: changes.join("\n"),
        }),
        buttons: [t(m.cancel), t(undo ? m.undoFiles : m.moveFiles)],
      });
      return answer.response === 1;
    },
  });
  const localVaults = new LocalVaultsBridge({
    requestDaemon,
    pickDirectory,
    openObsidianUri: (uri) =>
      process.platform === "linux"
        ? openObsidianUriOnLinux(uri)
        : shell.openExternal(uri),
    showItemInFolder: (filePath) => shell.showItemInFolder(filePath),
    resolveDaemonExecutable: options.daemonExecutable,
    ...(options.resolveEnv ? { resolveEnv: options.resolveEnv } : {}),
    resolveTenantId: () => config.get().tenantId,
    resolveOwnerActorId: () => config.get().ownerActorId,
    homeDir: electronApp.getPath("home"),
    protectedPaths: [options.userData, options.home],
  });

  let deliverDeepLink: ((event: unknown) => boolean) | undefined;
  const deepLinkRouter = new DeepLinkRouter({
    resolveVaultFile: (vaultRef, relativePath) =>
      localVaults.resolveFile(vaultRef, relativePath),
    onFocusWindow: () => options.lifecycle.handleActivate(),
    onDeliver: (event) => deliverDeepLink?.(event) ?? false,
    onRejected: ({ reason, source }) => {
      options.log.warn("deep_link.rejected", { reason, source });
    },
    // Cold-start URIs with `file=` must wait until ComputerDaemonModule has
    // started its control socket so valid vault files are not stripped early.
    deferDrainUntilReady: true,
  });
  activeRouter = deepLinkRouter;
  for (const item of earlyQueue.splice(0)) {
    deepLinkRouter.enqueueRaw(item.url, item.source);
  }

  const openKitchen = new OpenKitchenBridge({
    requestDaemon,
    resolveStateDirectory: resolveDaemonStateDir,
    platform: process.platform,
    getPrivacyExclusions: () => config.get().pointChat?.privacyExclusions ?? [],
    isPrivacyExclusionsCorrupted: () =>
      Boolean(config.pointChatPrivacyExclusionsCorrupted?.()),
    ...(optionalPacks
      ? {
          resolveComputerUsePackState: async () => {
            const snap = await optionalPacks.snapshot();
            return snap.packs.find((pack) => pack.id === "computer-use")?.state;
          },
        }
      : {}),
  });

  const resourceManager = new ResourceManagerBridge({
    requestDaemon,
    getAppMetrics: () => electronApp.getAppMetrics?.() ?? [],
    resolveLocalServerHome: () => resourceDeps.localServer?.home,
    resolveLocalServerInspectionError: () =>
      resourceDeps.localServer?.isGatewayManagedRecordMissing?.()
        ? "Managed local server installation record is missing."
        : undefined,
    resolveDiagnosticHomes: () =>
      [options.home, resourceDeps.localServer?.home].filter(
        (entry): entry is string => Boolean(entry),
      ),
    restartCoreService: async (serviceId: DesktopCoreServiceRestartId) => {
      if (serviceId === "computer-daemon") {
        const daemon = resourceDeps.daemon;
        if (!daemon) {
          throw new Error("Local Computer Daemon controller is unavailable");
        }
        const proof = await daemon.rotateToExpectedBinaryNow();
        if (
          proof &&
          typeof proof.launchedPid === "number" &&
          Number.isSafeInteger(proof.launchedPid) &&
          proof.launchedPid > 0
        ) {
          return { launchedPid: proof.launchedPid };
        }
        return undefined;
      }
      const localServer = resourceDeps.localServer;
      if (!localServer) {
        throw new Error("Local server manager is unavailable");
      }
      const activeRelease = (
        await resourceDeps.bundleStore?.readCurrent().catch(() => undefined)
      )?.appVersion;
      await executeRestartCoreService(serviceId, localServer, {
        ...(activeRelease ? { targetRelease: activeRelease } : {}),
        log: options.log,
      });
    },
    saveExportFile: async (defaultFilename, content) => {
      const defaultDir = electronApp.getPath("downloads");
      const defaultPath = path.join(defaultDir, defaultFilename);
      if (dialog.showSaveDialog) {
        const picked = await dialog.showSaveDialog({
          defaultPath,
          filters: [{ name: "JSON", extensions: ["json"] }],
        });
        if (picked.canceled || !picked.filePath) {
          return { ok: false, code: "CANCELLED" };
        }
        await writeFile(picked.filePath, content, {
          encoding: "utf8",
          mode: 0o600,
        });
        return {
          ok: true,
          path: picked.filePath,
          filename: path.basename(picked.filePath),
          sizeBytes: Buffer.byteLength(content, "utf8"),
        };
      }
      await writeFile(defaultPath, content, { encoding: "utf8", mode: 0o600 });
      return {
        ok: true,
        path: defaultPath,
        filename: defaultFilename,
        sizeBytes: Buffer.byteLength(content, "utf8"),
      };
    },
    homeDir: electronApp.getPath("home"),
    onHealthUpdated: () => {
      resourceDeps.tray?.refreshResourceHealth?.();
    },
  });
  resourceDeps.tray?.setResourceManager?.(resourceManager);

  const storageManager = new StorageManagerBridge({
    requestDaemon,
    userDataDir: options.userData,
    homeDir: electronApp.getPath("home"),
    lingerHomeDir: options.home,
    resolveLingerHome: async () => {
      if (resourceDeps.localServer?.activeHome) {
        return await resourceDeps.localServer.activeHome();
      }
      return resourceDeps.localServer?.home ?? options.home;
    },
    ...(resourceDeps.updater
      ? {
          updateDownloads: {
            inspectStaleDownloads: (budget) =>
              resourceDeps.updater!.inspectStaleUpdateDownloads(budget),
            pruneStaleDownloads: () =>
              resourceDeps.updater!.pruneStaleUpdateDownloads(),
          },
        }
      : {}),
    resolveDaemonStateDir,
    openPath: (dir) => shell.openPath(dir),
  });

  const pickDirectoryCreatable = async () => {
    const result = await dialog.showOpenDialog({
      properties: ["openDirectory", "createDirectory"],
    });
    return result.canceled ? undefined : result.filePaths[0];
  };

  const assistantWorkspaces = new AssistantWorkspacesBridge({
    requestDaemon,
    config,
    ...(resourceDeps.workspaceGrants
      ? { workspaceGrants: resourceDeps.workspaceGrants }
      : {}),
    pickDirectory: pickDirectoryCreatable,
    openPath: (dir) => shell.openPath(dir),
    userDataDir: options.userData,
    homeDir: electronApp.getPath("home"),
    lingerHomeDir: options.home,
    resolveLingerHome: async () => {
      if (resourceDeps.localServer?.activeHome) {
        return await resourceDeps.localServer.activeHome();
      }
      return resourceDeps.localServer?.home ?? options.home;
    },
    resolveDaemonStateDir,
  });

  const unifiedGateway = new UnifiedGatewayBridge({
    requestDaemon,
  });
  resourceDeps.tray?.setUnifiedGateway?.(unifiedGateway);

  const localModelsUx = new LocalModelsUxBridge({
    requestDaemon,
    userDataDir: options.userData,
    pickDirectory: pickDirectoryCreatable,
    resolveStateDirectory: resolveDaemonStateDir,
  });

  return {
    fileOrganizer,
    localVaults,
    deepLinkRouter,
    openKitchen,
    resourceManager,
    storageManager,
    assistantWorkspaces,
    unifiedGateway,
    localModelsUx,
    recheckRuntimeHealth:
      async (): Promise<DesktopRuntimeHealthRecheckResult> => {
        const response = await requestDaemon("POST", "/runtime-health");
        const envelope = response.body as {
          ok?: unknown;
          data?: { queued?: unknown; outbound_messages?: unknown };
        } | null;
        if (
          response.status < 200 ||
          response.status >= 300 ||
          envelope?.ok !== true ||
          envelope.data?.queued !== true
        ) {
          throw new Error(
            "Local Computer Daemon rejected the runtime health re-check",
          );
        }
        return {
          queued: true,
          outboundMessages: envelope.data.outbound_messages === true,
        };
      },
    setDeepLinkDeliverer: (fn) => {
      deliverDeepLink = fn;
    },
    markDaemonReady: () => {
      deepLinkRouter.markDaemonReady();
      void openKitchen.syncPrivacyExclusions().catch(() => undefined);
      void resourceManager.getHealth().catch(() => undefined);
    },
    createCredentialVault: (safeStorage) =>
      new CredentialVaultBridge({
        keyring: new CredentialVaultKeyring({
          storageDir: options.userData,
          safeStorage,
          log: options.log,
        }),
        requestDaemon,
        log: options.log,
      }),
  };
}
