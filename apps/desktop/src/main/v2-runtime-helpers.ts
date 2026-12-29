import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import {
  parseLocalReleaseDescriptor,
  parseReleasePointer,
  readJsonIfExists,
  resolveSafeHomePath,
  type BundleModuleId,
  type LocalReleaseDescriptor,
} from "@linger/local-installation/release-descriptor";

import type { HealthProbe } from "./health-watchdog.js";
import type {
  LocalmodelsApplyOptions,
  LocalmodelsApplyOutcome,
} from "./release-orchestrator.js";
import { compareVersions } from "./update-manifest.js";

export interface LocalInstancePorts {
  readonly web: number;
  readonly teamhub: number;
  readonly nodeServices: number;
  readonly document?: number;
  readonly postgres?: number;
}

export interface ResolveToolsNodePathOptions {
  readonly home: string;
  readonly releaseInfraNode?: string;
  readonly stagedNodePath?: string;
  readonly resourcesPath?: string;
  readonly isPackaged?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly exists?: (filePath: string) => boolean;
  readonly readdir?: (dirPath: string) => string[];
}

/**
 * Resolves an existing bundled Node.js executable for `LINGER_TOOLS_NODE_PATH`
 * when `computer-daemon` is hot-reloaded from a V2 `backend` bundle.
 *
 * Returns `undefined` if no candidate exists on disk so we never inject a
 * nonexistent path that causes `localtools.Installed()` to fail in a crash loop.
 */
export function resolveToolsNodePath(
  options: ResolveToolsNodePathOptions,
): string | undefined {
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const listDir =
    options.readdir ??
    ((dirPath: string) => {
      try {
        return readdirSync(dirPath);
      } catch {
        return [];
      }
    });
  const env = options.env ?? process.env;
  const nodeExe = platform === "win32" ? "node.exe" : "node";

  const candidates: string[] = [];

  const envOverride = env.LINGER_TOOLS_NODE_PATH?.trim();
  if (envOverride) {
    candidates.push(path.resolve(envOverride));
  }

  if (options.releaseInfraNode) {
    const infraBase = path.join(options.home, options.releaseInfraNode);
    candidates.push(path.join(infraBase, "bin", nodeExe));
    if (platform === "win32") {
      candidates.push(path.join(infraBase, nodeExe));
    }
  }

  // Prefer the isolated `<home>/desktop/node/v<ver>/` copy before the
  // in-bundle `resources/runtime/bin/node` so detached background daemons,
  // bundled Pi, and teamhub-cli never hold handles inside `.app` or `<installDir>`.
  const desktopNodeRoot = path.join(options.home, "desktop", "node");
  const installedVersions = [...listDir(desktopNodeRoot)].sort((a, b) =>
    b.localeCompare(a, undefined, { numeric: true }),
  );
  for (const versionDir of installedVersions) {
    candidates.push(path.join(desktopNodeRoot, versionDir, "bin", nodeExe));
    if (platform === "win32") {
      candidates.push(path.join(desktopNodeRoot, versionDir, nodeExe));
    }
  }

  // Next prefer a content-addressed staged Node binary under
  // `<home>/store/runtime/node/<hash>/` so Thin Clients and fresh installs
  // never hold handles inside `.app` or `<installDir>`.
  if (options.stagedNodePath?.trim()) {
    candidates.push(path.resolve(options.stagedNodePath.trim()));
  }
  const stagedNodeRoot = path.join(options.home, "store", "runtime", "node");
  for (const entry of listDir(stagedNodeRoot)) {
    if (entry.endsWith(".verified.json") || entry.includes(".staging-")) {
      continue;
    }
    candidates.push(path.join(stagedNodeRoot, entry, nodeExe));
    candidates.push(path.join(stagedNodeRoot, entry, "bin", nodeExe));
  }

  if (options.resourcesPath) {
    candidates.push(
      path.join(options.resourcesPath, "runtime", "bin", nodeExe),
    );
    if (platform === "win32") {
      candidates.push(path.join(options.resourcesPath, "runtime", nodeExe));
    }
  }

  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Resolves the isolated Node.js executable for `LINGER_CLI_NODE_PATH` (used by
 * `linger-teamhub-launcher`). Prefers staged `<home>/infra/node` and
 * `<home>/desktop/node` copies so background Agent tool invocations never depend
 * on `LingerX` / `LingerX.exe` (`process.execPath`) during shell replacement.
 * Falls back to `fallbackExecPath` only when no isolated Node exists on disk.
 */
export function resolveIsolatedCliNodePath(
  options: ResolveToolsNodePathOptions & {
    readonly fallbackExecPath?: string;
  },
): string | undefined {
  const isolated = resolveToolsNodePath({
    ...options,
    resourcesPath: undefined,
  });
  if (isolated) return isolated;
  if (options.resourcesPath) {
    const bundled = resolveToolsNodePath(options);
    if (bundled) return bundled;
  }
  return options.fallbackExecPath;
}

export interface ResolveColdStartDaemonLaunchOptions {
  readonly home: string;
  readonly shellDaemonPath: string;
  readonly shellTeamhubCliDirectory: string;
  /**
   * Running Shell version; when a committed store release is older than this
   * Shell (for example on first launch after a Shell upgrade before
   * `BundleStore.ensureSeeded()` updates `state/current.json`), cold start
   * falls back to the newer Shell-bundled daemon.
   */
  readonly shellVersion?: string;
  readonly stagedNodePath?: string;
  /**
   * Whether the desktop app is operating in local server mode. When explicitly
   * `false` (remote server / Thin Client mode), cold start ignores any stale
   * local `<home>/state/current.json` and always boots the Shell binaries.
   */
  readonly isLocalMode?: boolean;
  readonly resourcesPath?: string;
  readonly isPackaged?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly exists?: (filePath: string) => boolean;
  readonly readdir?: (dirPath: string) => string[];
}

export interface ColdStartDaemonLaunch {
  readonly daemonPath: string;
  readonly teamhubCliDirectory: string;
  readonly toolsNodePath?: string;
  readonly source: "env" | "store" | "shell";
  readonly appVersion?: string;
}

/**
 * Resolves the initial `computer-daemon` binary, `teamhub-cli` directory, and
 * `LINGER_TOOLS_NODE_PATH` on Desktop cold start.
 *
 * When a V2 release is already committed in `<home>/state/current.json` and
 * its extracted `computer-daemon` binary exists under `<home>/store/backend/`,
 * cold start boots directly into the active V2 store copy instead of reverting
 * to the Shell-bundled daemon. Falls back cleanly to the Shell baseline if
 * state is absent, invalid, or incomplete.
 */
export async function resolveColdStartDaemonLaunch(
  options: ResolveColdStartDaemonLaunchOptions,
): Promise<ColdStartDaemonLaunch> {
  const env = options.env ?? process.env;
  const envOverride = env.LINGER_COMPUTER_DAEMON?.trim();
  if (envOverride) {
    return {
      daemonPath: path.resolve(envOverride),
      teamhubCliDirectory: options.shellTeamhubCliDirectory,
      source: "env",
    };
  }

  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const daemonName =
    platform === "win32"
      ? "linger-computer-daemon.exe"
      : "linger-computer-daemon";

  // Always resolve `toolsNodePath` even on `shellFallback` so a staged daemon
  // under `<home>/store/runtime/daemon/<sha16>/` never crashes in
  // `localtools.Installed()` trying to probe a nonexistent relative `runtime/bin/node`.
  const shellToolsNodePath = resolveToolsNodePath({
    home: options.home,
    stagedNodePath: options.stagedNodePath,
    resourcesPath: options.resourcesPath,
    isPackaged: options.isPackaged,
    platform,
    env,
    exists,
    readdir: options.readdir,
  });

  const shellFallback: ColdStartDaemonLaunch = {
    daemonPath: options.shellDaemonPath,
    teamhubCliDirectory: options.shellTeamhubCliDirectory,
    ...(shellToolsNodePath ? { toolsNodePath: shellToolsNodePath } : {}),
    source: "shell",
  };

  // Setup can start the standalone gateway before a local instance exists.
  // It needs the Shell runtime, but must ignore any local release pointer.
  if (options.isLocalMode === false) return shellFallback;

  try {
    const pointer = await readJsonIfExists(
      path.join(options.home, "state", "current.json"),
      parseReleasePointer,
    );
    if (!pointer) return shellFallback;

    const releasePath = resolveSafeHomePath(options.home, pointer.releaseFile);
    const release = await readJsonIfExists(
      releasePath,
      parseLocalReleaseDescriptor,
    );
    if (!release) return shellFallback;
    if (release.modules.backend.source === "shell") return shellFallback;
    if (
      options.shellVersion &&
      !(compareVersions(release.appVersion, options.shellVersion) >= 0)
    ) {
      return shellFallback;
    }

    const backendDir = resolveSafeHomePath(
      options.home,
      release.modules.backend.path,
    );
    const daemonDir = path.join(backendDir, "computer-daemon");
    const daemonExe = path.join(daemonDir, daemonName);
    if (!exists(daemonExe)) return shellFallback;

    const storeCliDir = path.join(daemonDir, "teamhub-cli");
    const toolsNodePath = resolveToolsNodePath({
      home: options.home,
      releaseInfraNode: release.infra.node,
      stagedNodePath: options.stagedNodePath,
      resourcesPath: options.resourcesPath,
      isPackaged: options.isPackaged,
      platform,
      env,
      exists,
      readdir: options.readdir,
    });

    return {
      daemonPath: daemonExe,
      teamhubCliDirectory: exists(storeCliDir)
        ? storeCliDir
        : options.shellTeamhubCliDirectory,
      ...(toolsNodePath ? { toolsNodePath } : {}),
      source: "store",
      appVersion: release.appVersion,
    };
  } catch {
    return shellFallback;
  }
}

/**
 * Returns the committed local V2 bundle release only when running in local
 * server mode and the release is at least as new as `shellVersion`.
 * In remote server mode or when a stale `state/current.json` lags behind an
 * upgraded Shell, returns `undefined` so callers fall back cleanly to the
 * Shell's own version, channel, and binaries.
 */
export async function resolveEffectiveBundleRelease(options: {
  readonly isLocalMode: () => Promise<boolean> | boolean;
  readonly shellVersion: string;
  readonly readRelease: () => Promise<LocalReleaseDescriptor | undefined>;
}): Promise<LocalReleaseDescriptor | undefined> {
  if (!(await options.isLocalMode())) return undefined;
  const release = await options.readRelease().catch(() => undefined);
  if (!release) return undefined;
  try {
    const cmp = compareVersions(release.appVersion, options.shellVersion);
    if (!Number.isFinite(cmp) || cmp < 0) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return release;
}

/**
 * Resolves the effective user-visible app version. In remote server mode, or
 * when `state/current.json` is missing or older than `shellVersion`, returns
 * `shellVersion`.
 */
export async function resolveEffectiveAppVersion(options: {
  readonly isLocalMode: () => Promise<boolean> | boolean;
  readonly shellVersion: string;
  readonly readCurrentVersion: () => Promise<string | undefined>;
}): Promise<string> {
  if (!(await options.isLocalMode())) return options.shellVersion;
  const candidate = await options.readCurrentVersion().catch(() => undefined);
  if (!candidate) return options.shellVersion;
  try {
    const cmp = compareVersions(candidate, options.shellVersion);
    if (!Number.isFinite(cmp) || cmp < 0) {
      return options.shellVersion;
    }
  } catch {
    return options.shellVersion;
  }
  return candidate;
}

/**
 * Resolves the active `linger-computer-daemon` binary path. Honors the
 * `LINGER_COMPUTER_DAEMON` override first; otherwise only selects a local V2
 * store daemon when running in local server mode with a release `>= shellVersion`.
 */
export async function resolveActiveDaemonExecutable(options: {
  readonly env?: NodeJS.ProcessEnv;
  readonly isLocalMode: () => Promise<boolean> | boolean;
  readonly shellVersion: string;
  readonly shellDaemonPath: string;
  readonly readRelease: () => Promise<LocalReleaseDescriptor | undefined>;
  readonly readBundledDaemonExecutable: () => Promise<string | undefined>;
}): Promise<string> {
  const envOverride = (
    options.env ?? process.env
  ).LINGER_COMPUTER_DAEMON?.trim();
  if (envOverride) {
    return path.resolve(envOverride);
  }
  const release = await resolveEffectiveBundleRelease({
    isLocalMode: options.isLocalMode,
    shellVersion: options.shellVersion,
    readRelease: options.readRelease,
  });
  if (!release) return options.shellDaemonPath;
  const bundled = await options
    .readBundledDaemonExecutable()
    .catch(() => undefined);
  return bundled ?? options.shellDaemonPath;
}

export interface BuildV2HealthProbesOptions {
  readonly release?: LocalReleaseDescriptor;
  readonly changed: readonly BundleModuleId[];
  readonly localOrigin?: string;
  readonly isPackaged: boolean;
  readonly loadLocalPorts: () => Promise<LocalInstancePorts | undefined>;
  readonly verifyServiceProcess?: (
    service: "teamhub" | "node-services",
    expectedReleaseVersion: string,
  ) => Promise<boolean>;
  readonly verifyLocalIdentity?: () => Promise<boolean>;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetcher?: typeof fetch;
  readonly probeTimeoutMs?: number;
}

/**
 * Builds pre-commit health probes for V2 incremental releases.
 *
 * Backend probes target TeamHub (`127.0.0.1:<ports.teamhub>/healthz`) and
 * Node Services (`127.0.0.1:<ports.nodeServices>/healthz`) directly rather than
 * Web's `static-host.mjs` `/healthz`, preventing false-positive commits when a
 * faulty backend exits immediately while Web remains up. When
 * `verifyServiceProcess` is supplied, each backend probe also verifies that
 * the supervised native process is running the expected target release so a
 * revived previous-version binary on the same port can never satisfy a faulty
 * release's health gate. When `verifyLocalIdentity` is supplied, the TeamHub
 * probe also runs the HMAC-SHA256 `/v0/local/identity` challenge via
 * `LocalServer.verifyLocalIdentity()`.
 */
export function buildV2HealthProbes(
  options: BuildV2HealthProbesOptions,
): HealthProbe[] {
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.probeTimeoutMs ?? 2_500;
  const expectedBackendRelease = options.release
    ? options.release.appVersion
    : "baseline";
  const probes: HealthProbe[] = [];

  if (options.changed.includes("web") && options.localOrigin) {
    const webOrigin = options.localOrigin;
    probes.push({
      name: "web-healthz",
      check: async () => {
        const res = await fetcher(new URL("/healthz", webOrigin), {
          signal: AbortSignal.timeout(timeoutMs),
        }).catch(() => undefined);
        return res?.ok ?? false;
      },
    });
  }

  if (options.changed.includes("backend")) {
    const devTeamhubUrl = !options.isPackaged
      ? (options.env
          ? options.env.LINGER_TEAMHUB_HEALTH_URL
          : process.env.LINGER_TEAMHUB_HEALTH_URL
        )?.trim()
      : undefined;

    probes.push({
      name: "teamhub-healthz",
      check: async () => {
        let teamhubHealthUrl = devTeamhubUrl;
        if (!teamhubHealthUrl) {
          if (options.verifyServiceProcess) {
            const owned = await options
              .verifyServiceProcess("teamhub", expectedBackendRelease)
              .catch(() => false);
            if (!owned) return false;
          }
          const ports = await options.loadLocalPorts().catch(() => undefined);
          if (!ports?.teamhub) return false;
          teamhubHealthUrl = `http://127.0.0.1:${ports.teamhub}/healthz`;
        }
        const res = await fetcher(teamhubHealthUrl, {
          signal: AbortSignal.timeout(timeoutMs),
        }).catch(() => undefined);
        if (!res?.ok) return false;
        if (!devTeamhubUrl && options.verifyLocalIdentity) {
          const verified = await options
            .verifyLocalIdentity()
            .catch(() => false);
          if (!verified) return false;
        }
        return true;
      },
    });

    if (!devTeamhubUrl) {
      probes.push({
        name: "node-services-healthz",
        check: async () => {
          if (options.verifyServiceProcess) {
            const owned = await options
              .verifyServiceProcess("node-services", expectedBackendRelease)
              .catch(() => false);
            if (!owned) return false;
          }
          const ports = await options.loadLocalPorts().catch(() => undefined);
          if (!ports?.nodeServices) return false;
          const res = await fetcher(
            `http://127.0.0.1:${ports.nodeServices}/healthz`,
            { signal: AbortSignal.timeout(timeoutMs) },
          ).catch(() => undefined);
          return res?.ok ?? false;
        },
      });
    }
  }

  return probes;
}

export interface CreateApplyLocalmodelsHookOptions {
  readonly bundleStore: {
    readSignedManifestSnapshot(appVersion: string): Promise<
      | {
          readonly rawBytes: Buffer;
          readonly signature: string;
        }
      | undefined
    >;
    localmodelsArchivePath(
      moduleId: "localmodels" | "localmodels-python",
      artifactId: string,
    ): string;
  };
  readonly daemon: {
    waitUntilReady(timeoutMs?: number, signal?: AbortSignal): Promise<boolean>;
    applyUnifiedLocalmodels(request: {
      readonly appManifestRaw: string;
      readonly appManifestSignature: string;
      readonly target: string;
      readonly kitArchivePath: string;
      readonly pythonArchivePath?: string;
    }): Promise<LocalmodelsApplyOutcome>;
  };
  readonly target: string;
  readonly readyTimeoutMs?: number;
}

/**
 * Builds the `applyLocalmodels` hook for `ReleaseOrchestratorModule`.
 * Re-checks cancellation before and after awaiting daemon readiness so a
 * superseded update source switch never dispatches a stale hot-swap RPC.
 */
export function createApplyLocalmodelsHook(
  options: CreateApplyLocalmodelsHookOptions,
): (
  release: LocalReleaseDescriptor,
  applyOptions?: LocalmodelsApplyOptions,
) => Promise<LocalmodelsApplyOutcome> {
  const readyTimeoutMs = options.readyTimeoutMs ?? 15_000;
  return async (release, applyOptions) => {
    const isCanceled = (): boolean =>
      Boolean(applyOptions?.shouldCancel?.() || applyOptions?.signal?.aborted);
    if (isCanceled()) {
      return { ok: false, canceled: true, errorCode: "canceled" };
    }
    const lmEntry = release.modules.localmodels;
    if (!lmEntry || lmEntry.source === "shell") {
      return { ok: true, noOp: true };
    }
    const signed = await options.bundleStore.readSignedManifestSnapshot(
      release.appVersion,
    );
    if (isCanceled()) {
      return { ok: false, canceled: true, errorCode: "canceled" };
    }
    if (!signed) {
      return {
        ok: false,
        errorCode: "missing_manifest_snapshot",
        error: `Signed app-manifest.json snapshot missing for ${release.appVersion}`,
      };
    }
    const kitArchivePath = options.bundleStore.localmodelsArchivePath(
      "localmodels",
      lmEntry.artifactId,
    );
    const pyEntry = release.modules["localmodels-python"];
    const pythonArchivePath =
      pyEntry && pyEntry.source !== "shell"
        ? options.bundleStore.localmodelsArchivePath(
            "localmodels-python",
            pyEntry.artifactId,
          )
        : undefined;
    const ready = await options.daemon.waitUntilReady(
      readyTimeoutMs,
      applyOptions?.signal,
    );
    if (isCanceled()) {
      return { ok: false, canceled: true, errorCode: "canceled" };
    }
    if (!ready) {
      return {
        ok: false,
        errorCode: "daemon_unavailable",
        error: "Local computer daemon did not become ready in time",
      };
    }
    return await options.daemon.applyUnifiedLocalmodels({
      appManifestRaw: signed.rawBytes.toString("utf8"),
      appManifestSignature: signed.signature,
      target: options.target,
      kitArchivePath,
      ...(pythonArchivePath ? { pythonArchivePath } : {}),
    });
  };
}
