import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Region } from "@linger/service-kit";

import type {
  OptionalPackId,
  PackageProfile,
} from "../../shared/optional-packs-api.js";
import {
  allowLoopbackUpdateFeed,
  configuredUpdateChannel,
  configuredUpdateFeedUrl,
  configuredUpdateMirrorUrl,
} from "../config.js";
import { observeDesktop } from "../network-activity.js";
import {
  applyUpdateMirrorUrl,
  DEFAULT_FEED_URL,
  desktopFeedUrls,
  isAllowedUpdateFeedUrl,
  resolveDesktopReleaseChannel,
  type ConfiguredUpdateChannel,
  type DesktopReleaseChannel,
} from "../update-manifest.js";
import {
  verifySignedComponentsManifest,
  type VerifiedComponentsManifest,
} from "./manifest.js";
import {
  OptionalPackManager,
  type OptionalPackManagerOptions,
} from "./manager.js";
import {
  isPackSupportedOnTarget,
  OPTIONAL_PACK_IDS,
  parsePackageProfile,
} from "./profile.js";
import type { CodesignRunner } from "./verifier.js";

const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_SIGNATURE_BYTES = 64 * 1024;
const DEFAULT_MANIFEST_TIMEOUT_MS = 20_000;

export interface DesktopOptionalPackFeedConfig {
  readonly feedUrl: string;
  readonly channel: DesktopReleaseChannel;
  readonly mirrorUrl?: string;
  readonly allowLoopback?: boolean;
}

export interface DesktopOptionalPackHostOptions {
  readonly homeDir: string;
  readonly resourcesPath: string;
  readonly isPackaged: boolean;
  readonly fetch: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
  readonly profile?: PackageProfile;
  readonly target?: string;
  readonly platform?: NodeJS.Platform;
  readonly packsRoot?: string;
  readonly region?: Region | (() => Region);
  readonly resolveFeed?: () => DesktopOptionalPackFeedConfig;
  readonly feedUrl?: string;
  readonly channel?: ConfiguredUpdateChannel;
  readonly mirrorUrl?: string;
  readonly allowLoopback?: boolean;
  readonly publicKeyPem?: string;
  readonly manifestTimeoutMs?: number;
  readonly codesignExec?: CodesignRunner;
  readonly maxAttemptsPerUrl?: number;
  readonly retryDelayMs?: number;
  readonly onPackInstalled?: (
    packId: OptionalPackId,
    installDir: string,
  ) => void | Promise<void>;
  readonly onStatusChange?: OptionalPackManagerOptions["onStatusChange"];
}

export interface DesktopOptionalPacksHost {
  readonly manager: OptionalPackManager;
  readonly bundledDirs: Partial<Record<OptionalPackId, string>>;
  readonly bundledExtensionsDir?: string;
}

function isExistingDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function normalizeFeedBaseUrl(feedUrl: string): string {
  const trimmed = feedUrl.trim() || DEFAULT_FEED_URL;
  return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
}

function candidateExtensionRoots(resourcesPath: string): string[] {
  if (!resourcesPath) return [];
  const roots: string[] = [];
  const pushUnique = (dir: string): void => {
    const resolved = path.resolve(dir);
    if (!roots.includes(resolved)) roots.push(resolved);
  };
  pushUnique(path.join(resourcesPath, "extensions"));
  const parent = path.dirname(resourcesPath);
  if (parent && parent !== resourcesPath) {
    pushUnique(path.join(parent, "extensions"));
    // macOS .app bundle: <App>.app/Contents/Resources -> <App>.app/extensions
    if (path.basename(parent).toLowerCase() === "contents") {
      const appBundle = path.dirname(parent);
      if (appBundle && appBundle !== parent) {
        pushUnique(path.join(appBundle, "extensions"));
      }
    }
  }
  return roots;
}

function candidateInstallerDirs(resourcesPath: string): string[] {
  if (!resourcesPath) return [];
  return [
    path.join(resourcesPath, "app", "dist", "installer"),
    path.join(resourcesPath, "installer"),
  ];
}

function readJsonRecord(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function detectBundledVoiceDir(
  resourcesPath: string,
  extensionRoots: readonly string[],
): string | undefined {
  for (const installerDir of candidateInstallerDirs(resourcesPath)) {
    const flattenedVoiceTools = path.join(
      installerDir,
      "native",
      "voice-tools",
    );
    if (existsSync(flattenedVoiceTools)) {
      return flattenedVoiceTools;
    }
    const dist = readJsonRecord(path.join(installerDir, "distribution.json"));
    const voiceTools = Array.isArray(dist?.voiceTools) ? dist.voiceTools : [];
    for (const entry of voiceTools) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as { file?: unknown; directory?: unknown };
      if (
        typeof record.directory === "string" &&
        existsSync(path.resolve(installerDir, record.directory))
      ) {
        return path.resolve(installerDir, record.directory);
      }
      if (
        typeof record.file === "string" &&
        existsSync(path.resolve(installerDir, record.file))
      ) {
        return path.dirname(path.resolve(installerDir, record.file));
      }
    }
    const nativeDir = path.join(installerDir, "native");
    if (isExistingDirectory(nativeDir)) {
      let runtimeEntries: string[];
      try {
        runtimeEntries = readdirSync(nativeDir).filter((name) =>
          name.startsWith("runtime"),
        );
      } catch {
        runtimeEntries = [];
      }
      for (const name of runtimeEntries) {
        const bundledVoiceRuntime = path.join(
          nativeDir,
          name,
          "runtime",
          "node-services",
          "node_modules",
          "@linger",
          "voice-runtime",
        );
        if (existsSync(bundledVoiceRuntime)) {
          return bundledVoiceRuntime;
        }
      }
    }
  }
  for (const extRoot of extensionRoots) {
    const extVoice = path.join(extRoot, "voice");
    if (
      existsSync(path.join(extVoice, "voice-tools")) ||
      existsSync(
        path.join(extVoice, "node_modules", "@linger", "voice-runtime"),
      ) ||
      existsSync(path.join(extVoice, "voice-runtime", "dist", "main.js"))
    ) {
      return extVoice;
    }
  }
  return undefined;
}

export function detectBundledExtensionsDir(
  resourcesPath: string,
  isPackaged: boolean,
): string | undefined {
  if (!isPackaged || !resourcesPath) return undefined;
  return candidateExtensionRoots(resourcesPath).find((dir) =>
    isExistingDirectory(dir),
  );
}

export function detectBundledPackDirs(
  resourcesPath: string,
  isPackaged: boolean,
): Partial<Record<OptionalPackId, string>> {
  if (!isPackaged || !resourcesPath) return {};
  const bundled: Partial<Record<OptionalPackId, string>> = {};
  const extensionRoots = candidateExtensionRoots(resourcesPath);

  const bundledVoice = detectBundledVoiceDir(resourcesPath, extensionRoots);
  if (bundledVoice) {
    bundled.voice = bundledVoice;
  }

  const toolsDir = path.join(resourcesPath, "cli", "computer-tools");
  const cuaPath = path.join(toolsDir, "cua");
  const playwrightCliPath = path.join(
    toolsDir,
    "node_modules",
    "@playwright",
    "mcp",
    "cli.js",
  );
  if (existsSync(cuaPath) || existsSync(playwrightCliPath)) {
    bundled["computer-use"] = toolsDir;
  } else {
    for (const extRoot of extensionRoots) {
      const extCua = path.join(extRoot, "computer-use");
      if (
        existsSync(path.join(extCua, "cua")) ||
        existsSync(
          path.join(extCua, "node_modules", "@playwright", "mcp", "cli.js"),
        )
      ) {
        bundled["computer-use"] = extCua;
        break;
      }
    }
  }

  const pwshPath = path.join(resourcesPath, "runtime", "pwsh", "pwsh.exe");
  const gitBashPath = path.join(
    resourcesPath,
    "runtime",
    "git-bash",
    "bin",
    "bash.exe",
  );
  if (existsSync(pwshPath) || existsSync(gitBashPath)) {
    bundled["windows-shell"] = path.join(resourcesPath, "runtime");
  } else {
    for (const extRoot of extensionRoots) {
      const extWinShell = path.join(extRoot, "windows-shell");
      if (
        existsSync(path.join(extWinShell, "pwsh", "pwsh.exe")) ||
        existsSync(path.join(extWinShell, "git-bash", "bin", "bash.exe"))
      ) {
        bundled["windows-shell"] = extWinShell;
        break;
      }
    }
  }
  return bundled;
}

export function detectDesktopPackageProfile(options: {
  readonly resourcesPath: string;
  readonly isPackaged: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly target: string;
  readonly bundledDirs: Partial<Record<OptionalPackId, string>>;
}): PackageProfile {
  if (options.env.LINGER_PACKAGE_PROFILE?.trim()) {
    return parsePackageProfile(options.env.LINGER_PACKAGE_PROFILE, "slim");
  }
  if (!options.isPackaged || !options.resourcesPath) {
    return "slim";
  }

  for (const installerDir of candidateInstallerDirs(options.resourcesPath)) {
    const dist = readJsonRecord(path.join(installerDir, "distribution.json"));
    const rawProfile =
      typeof dist?.packageProfile === "string"
        ? dist.packageProfile
        : undefined;
    if (rawProfile?.trim()) {
      try {
        return parsePackageProfile(rawProfile, "slim");
      } catch {
        // Ignore unrecognized metadata and continue probing.
      }
    }
  }

  const toolsManifest = readJsonRecord(
    path.join(options.resourcesPath, "cli", "computer-tools", "manifest.json"),
  );
  if (
    typeof toolsManifest?.profile === "string" &&
    toolsManifest.profile.trim()
  ) {
    try {
      return parsePackageProfile(toolsManifest.profile, "slim");
    } catch {
      // Ignore unrecognized metadata and continue probing.
    }
  }

  const resolvedResources = path.resolve(options.resourcesPath);
  const supportedPacks = OPTIONAL_PACK_IDS.filter((id) =>
    isPackSupportedOnTarget(id, options.target),
  );
  if (
    supportedPacks.length > 0 &&
    supportedPacks.every((id) => {
      const dir = options.bundledDirs[id];
      if (!dir) return false;
      const resolved = path.resolve(dir);
      return (
        resolved === resolvedResources ||
        resolved.startsWith(`${resolvedResources}${path.sep}`)
      );
    })
  ) {
    return "offline-full";
  }
  return "slim";
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(
      `${label} exceeds maximum allowed size (${maxBytes} bytes)`,
    );
  }
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(
        `${label} exceeds maximum allowed size (${maxBytes} bytes)`,
      );
    }
    return buf;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(
          `${label} exceeds maximum allowed size (${maxBytes} bytes)`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function fetchBoundedAsset(
  fetcher: typeof fetch,
  url: URL,
  maxBytes: number,
  label: string,
  signal: AbortSignal,
): Promise<Buffer | null> {
  const response = await fetcher(url, { signal });
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(
      `Optional pack ${label} fetch failed (HTTP ${response.status})`,
    );
  }
  return readBoundedBytes(response, maxBytes, label);
}

function createDesktopManifestLoader(options: {
  readonly fetch: typeof fetch;
  readonly resolveFeed: () => DesktopOptionalPackFeedConfig;
  readonly publicKeyPem?: string;
  readonly timeoutMs?: number;
}): () => Promise<VerifiedComponentsManifest | null> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_MANIFEST_TIMEOUT_MS;
  return async () => {
    const feedConfig = options.resolveFeed();
    const baseFeedUrl = normalizeFeedBaseUrl(feedConfig.feedUrl);
    const allowLoopback = feedConfig.allowLoopback === true;
    const parsedFeed = new URL(baseFeedUrl);
    if (!isAllowedUpdateFeedUrl(parsedFeed, { allowLoopback })) {
      throw new Error("Optional pack manifest feed must use https");
    }
    const rawUrls = desktopFeedUrls(baseFeedUrl, feedConfig.channel);
    const manifestUrl = applyUpdateMirrorUrl(
      rawUrls.manifest,
      feedConfig.mirrorUrl,
    );
    const signatureUrl = applyUpdateMirrorUrl(
      rawUrls.signature,
      feedConfig.mirrorUrl,
    );
    const signal = AbortSignal.timeout(timeoutMs);
    const [manifestBytes, signatureBytes] = await Promise.all([
      fetchBoundedAsset(
        options.fetch,
        manifestUrl,
        MAX_MANIFEST_BYTES,
        "manifest",
        signal,
      ),
      fetchBoundedAsset(
        options.fetch,
        signatureUrl,
        MAX_SIGNATURE_BYTES,
        "manifest signature",
        signal,
      ),
    ]);
    if (!manifestBytes || !signatureBytes) {
      return null;
    }
    return verifySignedComponentsManifest(
      manifestBytes,
      signatureBytes.toString("utf8"),
      {
        ...(options.publicKeyPem ? { publicKeyPem: options.publicKeyPem } : {}),
        allowLoopback,
      },
    );
  };
}

/**
 * Instantiates the Desktop main-process `OptionalPackManager` wired to the
 * observed download transport, Ed25519-verified release manifest loader,
 * detected bundled/Web-Installer pack directories, and local audit files.
 */
export function createDesktopOptionalPackManager(
  options: DesktopOptionalPackHostOptions,
): OptionalPackManager {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const target = options.target ?? `${platform}-${process.arch}`;
  const bundledDirs = detectBundledPackDirs(
    options.resourcesPath,
    options.isPackaged,
  );
  const profile =
    options.profile ??
    detectDesktopPackageProfile({
      resourcesPath: options.resourcesPath,
      isPackaged: options.isPackaged,
      env,
      target,
      bundledDirs,
    });
  const resolveFeed: () => DesktopOptionalPackFeedConfig =
    options.resolveFeed ??
    (() => ({
      feedUrl:
        options.feedUrl ?? configuredUpdateFeedUrl({}, env) ?? DEFAULT_FEED_URL,
      channel: resolveDesktopReleaseChannel(
        options.channel ?? configuredUpdateChannel({}, env),
      ),
      mirrorUrl: options.mirrorUrl ?? configuredUpdateMirrorUrl({}),
      allowLoopback: options.allowLoopback ?? allowLoopbackUpdateFeed(env),
    }));
  const observedDownloadFetch = observeDesktop(options.fetch, "download");
  const observedManifestFetch = observeDesktop(options.fetch, "update");
  const loadManifest = createDesktopManifestLoader({
    fetch: observedManifestFetch,
    resolveFeed,
    publicKeyPem: options.publicKeyPem,
    timeoutMs: options.manifestTimeoutMs,
  });
  const managerOptions: OptionalPackManagerOptions = {
    profile,
    target,
    platform,
    homeDir: options.homeDir,
    ...(options.packsRoot ? { packsRoot: options.packsRoot } : {}),
    bundledDirs,
    ...(options.region !== undefined ? { region: options.region } : {}),
    fetch: observedDownloadFetch,
    env,
    loadManifest,
    feedBase: () => normalizeFeedBaseUrl(resolveFeed().feedUrl),
    mirrorUrl: () => resolveFeed().mirrorUrl,
    allowLoopback: () => resolveFeed().allowLoopback === true,
    ...(options.codesignExec ? { codesignExec: options.codesignExec } : {}),
    ...(options.maxAttemptsPerUrl !== undefined
      ? { maxAttemptsPerUrl: options.maxAttemptsPerUrl }
      : {}),
    ...(options.retryDelayMs !== undefined
      ? { retryDelayMs: options.retryDelayMs }
      : {}),
    ...(options.onPackInstalled
      ? { onPackInstalled: options.onPackInstalled }
      : {}),
    ...(options.onStatusChange
      ? { onStatusChange: options.onStatusChange }
      : {}),
  };
  return new OptionalPackManager(managerOptions);
}

export function createDesktopOptionalPacks(
  isPackaged: boolean,
  outboundFetch: typeof fetch,
  options: Omit<
    Partial<DesktopOptionalPackHostOptions>,
    "isPackaged" | "fetch"
  > = {},
): DesktopOptionalPacksHost {
  const homeDir = options.homeDir ?? os.homedir();
  const resourcesPath = options.resourcesPath ?? process.resourcesPath ?? "";
  const bundledDirs = detectBundledPackDirs(resourcesPath, isPackaged);
  const bundledExtensionsDir = detectBundledExtensionsDir(
    resourcesPath,
    isPackaged,
  );
  const manager = createDesktopOptionalPackManager({
    ...options,
    homeDir,
    resourcesPath,
    isPackaged,
    fetch: outboundFetch,
  });
  return {
    manager,
    bundledDirs,
    ...(bundledExtensionsDir ? { bundledExtensionsDir } : {}),
  };
}

export interface DesktopOptionalPacksRuntimeDeps {
  readonly isPackaged: boolean;
  readonly fetch: typeof fetch;
  readonly home: string;
  readonly resourcesPath: string;
  readonly publicKeyPem?: string;
  readonly getConfig: () => Parameters<typeof configuredUpdateFeedUrl>[0] &
    Parameters<typeof configuredUpdateChannel>[0] &
    Parameters<typeof configuredUpdateMirrorUrl>[0];
  readonly effectiveRuntimeRefs: {
    computerToolsDir: string;
    optionalPacksDir?: string;
    bundledExtensionsDir?: string;
  };
  readonly getDaemon: () =>
    | {
        refreshRuntimeEnvironment(
          extraEnv: Readonly<Record<string, string>>,
        ): void;
      }
    | undefined;
  readonly localServer: {
    hasLocalInstance(): Promise<boolean>;
    switchRelease(
      appVersion: string,
      options?: {
        readonly services?: readonly ("teamhub" | "node-services" | "web")[];
      },
    ): Promise<void>;
  };
  readonly bundleStoreRef: {
    current?: {
      readCurrent(): Promise<{ readonly appVersion: string } | undefined>;
    };
  };
  readonly log: {
    info(event: string, fields?: Record<string, unknown>): void;
    warn(event: string, fields?: Record<string, unknown>): void;
  };
}

export function createDesktopOptionalPacksRuntime(
  deps: DesktopOptionalPacksRuntimeDeps,
): DesktopOptionalPacksHost & { readonly resolvedComputerToolsDir: string } {
  const host = createDesktopOptionalPacks(deps.isPackaged, deps.fetch, {
    homeDir: os.homedir(),
    resourcesPath: deps.resourcesPath,
    packsRoot: path.join(deps.home, "optional-packs"),
    ...(deps.publicKeyPem ? { publicKeyPem: deps.publicKeyPem } : {}),
    resolveFeed: () => {
      const cfg = deps.getConfig();
      return {
        feedUrl: configuredUpdateFeedUrl(cfg) ?? DEFAULT_FEED_URL,
        channel: resolveDesktopReleaseChannel(configuredUpdateChannel(cfg)),
        mirrorUrl: configuredUpdateMirrorUrl(cfg),
        allowLoopback: allowLoopbackUpdateFeed(),
      };
    },
    onPackInstalled: async (packId, installDir) => {
      const packsRoot = host.manager.packsRoot;
      deps.effectiveRuntimeRefs.optionalPacksDir = packsRoot;
      if (host.bundledExtensionsDir) {
        deps.effectiveRuntimeRefs.bundledExtensionsDir =
          host.bundledExtensionsDir;
      }
      deps.log.info("optional_packs.installed_runtime_refresh", {
        pack_id: packId,
        install_dir: installDir,
        packs_root: packsRoot,
      });
      if (packId === "computer-use" || packId === "windows-shell") {
        if (
          packId === "computer-use" &&
          !existsSync(deps.effectiveRuntimeRefs.computerToolsDir) &&
          existsSync(path.join(installDir, "manifest.json"))
        ) {
          deps.effectiveRuntimeRefs.computerToolsDir = installDir;
        }
        deps.getDaemon()?.refreshRuntimeEnvironment({
          LINGER_OPTIONAL_PACKS_DIR: packsRoot,
          ...(host.bundledExtensionsDir && existsSync(host.bundledExtensionsDir)
            ? { LINGER_INSTALL_EXTENSIONS_DIR: host.bundledExtensionsDir }
            : {}),
          ...(existsSync(deps.effectiveRuntimeRefs.computerToolsDir)
            ? {
                LINGER_COMPUTER_TOOLS_DIR:
                  deps.effectiveRuntimeRefs.computerToolsDir,
              }
            : {}),
        });
        return;
      }
      if (
        packId === "voice" &&
        (await deps.localServer.hasLocalInstance().catch(() => false))
      ) {
        const version = (
          await deps.bundleStoreRef.current
            ?.readCurrent()
            .catch(() => undefined)
        )?.appVersion;
        await deps.localServer
          .switchRelease(version ?? "baseline", { services: ["node-services"] })
          .catch((error: unknown) => {
            deps.log.warn("optional_packs.voice_service_refresh_failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }
    },
  });
  deps.effectiveRuntimeRefs.optionalPacksDir = host.manager.packsRoot;
  if (host.bundledExtensionsDir) {
    deps.effectiveRuntimeRefs.bundledExtensionsDir = host.bundledExtensionsDir;
  }
  const installedCua = host.manager.packInstallDir("computer-use");
  const resolvedComputerToolsDir =
    existsSync(deps.effectiveRuntimeRefs.computerToolsDir) ||
    !existsSync(path.join(installedCua, "manifest.json"))
      ? deps.effectiveRuntimeRefs.computerToolsDir
      : installedCua;
  deps.effectiveRuntimeRefs.computerToolsDir = resolvedComputerToolsDir;
  return { ...host, resolvedComputerToolsDir };
}
