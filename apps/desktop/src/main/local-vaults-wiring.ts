import { mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";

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

export interface DialogLike {
  showOpenDialog(options: {
    properties: Array<"openDirectory">;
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
  readonly restartApp: () => Promise<void>;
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
  readonly daemon?: {
    rotateToExpectedBinaryNow: () => Promise<{
      readonly launchedPid?: number;
    } | void>;
  };
  readonly localServer?: RestartCoreServiceHost;
  readonly bundleStore?: {
    readCurrent: () => Promise<{ readonly appVersion?: string } | undefined>;
  };
  readonly tray?: {
    setResourceManager?: (bridge: ResourceManagerBridge) => void;
    refreshResourceHealth?: () => void;
  };
  readonly optionalPacks?: {
    readonly manager: {
      snapshot: () => Promise<{
        packs: ReadonlyArray<{ id: string; state: OptionalPackState }>;
      }>;
    };
  };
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
  readonly config: {
    get: () => { tenantId?: string; ownerActorId?: string };
  };
  readonly userData: string;
  readonly home: string;
  readonly lifecycle: { handleActivate: () => void };
  readonly deps?: DesktopLocalVaultsDeps;
  readonly log: Logger;
}): DesktopLocalVaultsIpcHost {
  const resourceDeps = options.deps;
  const optionalPacks = resourceDeps?.optionalPacks?.manager;
  const { app: electronApp, dialog, shell } = options.electron;
  registerPackagedDeepLinkSchemes(electronApp);
  const resolveDaemonStateDir = () =>
    path.join(options.daemonDirectory, "state");
  const requestDaemon = createDaemonControlRequester(
    resolveDaemonStateDir,
    process.platform,
  );
  const localVaults = new LocalVaultsBridge({
    requestDaemon,
    pickDirectory: async () => {
      const result = await dialog.showOpenDialog({
        properties: ["openDirectory"],
      });
      return result.canceled ? undefined : result.filePaths[0];
    },
    openObsidianUri: (uri) =>
      process.platform === "linux"
        ? openObsidianUriOnLinux(uri)
        : shell.openExternal(uri),
    showItemInFolder: (filePath) => shell.showItemInFolder(filePath),
    resolveDaemonExecutable: options.daemonExecutable,
    ...(options.resolveEnv ? { resolveEnv: options.resolveEnv } : {}),
    resolveTenantId: () => options.config.get().tenantId,
    resolveOwnerActorId: () => options.config.get().ownerActorId,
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
    resolveLocalServerHome: () => resourceDeps?.localServer?.home,
    resolveDiagnosticHomes: () =>
      [options.home, resourceDeps?.localServer?.home].filter(
        (entry): entry is string => Boolean(entry),
      ),
    restartCoreService: async (serviceId: DesktopCoreServiceRestartId) => {
      if (serviceId === "computer-daemon") {
        const daemon = resourceDeps?.daemon;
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
      const localServer = resourceDeps?.localServer;
      if (!localServer) {
        throw new Error("Local server manager is unavailable");
      }
      const activeRelease = (
        await resourceDeps?.bundleStore?.readCurrent().catch(() => undefined)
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
      resourceDeps?.tray?.refreshResourceHealth?.();
    },
  });
  resourceDeps?.tray?.setResourceManager?.(resourceManager);

  return {
    localVaults,
    deepLinkRouter,
    openKitchen,
    resourceManager,
    setDeepLinkDeliverer: (fn) => {
      deliverDeepLink = fn;
    },
    markDaemonReady: () => {
      deepLinkRouter.markDaemonReady();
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
