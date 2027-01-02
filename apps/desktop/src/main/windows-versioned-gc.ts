import { lstat, readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";

import { renameRetrying } from "@linger/local-installation/fs-retry";

import {
  WINDOWS_CURRENT_POINTER_FILE,
  WINDOWS_LEGACY_FLAT_RESOURCE_SUBDIRS,
  compareWindowsAppVersionDirs,
  isWindowsLegacyFlatRootCleanupCandidate,
  parseCurrentPointer,
} from "./windows-install-layout.js";
import {
  sweepLegacyResourcesApp,
  syncOuterWindowsLauncher,
  syncVersionedCliCmdWrappers,
  type OuterLauncherSyncResult,
  type WindowsVersionedGcLogger,
} from "./windows-versioned-gc-legacy.js";
import {
  inspectSafeDirSegment,
  isManagedWindowsVersionDir,
  normalizeWindowsGcPath as normalizePath,
  readHealthyVersionDirs,
  rmOptions,
  verifyInstallDirRoot,
  writeHealthyVersionDirs,
} from "./windows-versioned-gc-state.js";

export {
  syncOuterWindowsLauncher,
  type OuterLauncherSyncResult,
  type WindowsVersionedGcLogger,
};

export interface WindowsVersionedGcOptions {
  readonly installDir: string;
  readonly runningVersionDir?: string;
  /**
   * Must be explicitly `true` (after the promoted `app-<version>` process has
   * launched and confirmed healthy startup) before any legacy flat files or
   * superseded version directories may be deleted.
   */
  readonly startupVerified?: boolean;
  /**
   * Number of most-recent prior healthy `app-*` directories to preserve for
   * rollback safety alongside the active version directory. Defaults to `1`.
   */
  readonly retainPreviousCount?: number;
  readonly protectedDirs?: ReadonlySet<string>;
  readonly platform?: NodeJS.Platform;
  readonly renameFn?: (from: string, to: string) => Promise<void>;
  readonly log?: WindowsVersionedGcLogger;
}

interface VerifiedActiveVersion {
  readonly realInstallDir: string;
  readonly pointerDir: string;
  readonly pointerVersion: string;
  readonly activeDirPath: string;
}

interface ManagedVersionDir {
  readonly name: string;
  readonly full: string;
  readonly hasExe: boolean;
}

async function resolveVerifiedActiveVersion(
  options: WindowsVersionedGcOptions,
  platform: NodeJS.Platform,
): Promise<VerifiedActiveVersion | undefined> {
  const realInstallDir = await verifyInstallDirRoot(
    options.installDir,
    platform,
  );
  if (!realInstallDir) {
    options.log?.warn("update.cleanup_skipped_unsafe_path", { path: "." });
    return undefined;
  }

  const pointerPath = path.join(
    options.installDir,
    WINDOWS_CURRENT_POINTER_FILE,
  );
  const pointerStat = await lstat(pointerPath).catch(() => undefined);
  if (!pointerStat?.isFile() || pointerStat.isSymbolicLink()) return undefined;
  const pointerRaw = await readFile(pointerPath, "utf8").catch(() => undefined);
  if (!pointerRaw) return undefined;
  const pointer = parseCurrentPointer(pointerRaw);
  if (!pointer) return undefined;

  const activeDirPath = path.join(options.installDir, pointer.dir);
  const activeDirStatus = await inspectSafeDirSegment(
    activeDirPath,
    path.join(realInstallDir, pointer.dir),
    platform,
  );
  if (activeDirStatus !== "ok") return undefined;
  const activeExe = await lstat(path.join(activeDirPath, "LingerX.exe")).catch(
    () => undefined,
  );
  if (!activeExe?.isFile() || activeExe.isSymbolicLink()) return undefined;

  if (
    !options.runningVersionDir ||
    normalizePath(options.runningVersionDir, platform) !==
      normalizePath(activeDirPath, platform)
  ) {
    return undefined;
  }

  return {
    realInstallDir,
    pointerDir: pointer.dir,
    pointerVersion: pointer.version,
    activeDirPath,
  };
}

function buildProtectedVersionDirs(params: {
  readonly activeDirPath: string;
  readonly pointerDir: string;
  readonly managedDirs: ReadonlyMap<string, ManagedVersionDir>;
  readonly priorHealthyOrder: readonly string[];
  readonly retainPreviousCount: number;
  readonly callerProtectedDirs?: ReadonlySet<string>;
  readonly platform: NodeJS.Platform;
}): Set<string> {
  const callerProtected = new Set<string>();
  if (params.callerProtectedDirs) {
    for (const dir of params.callerProtectedDirs) {
      callerProtected.add(normalizePath(dir, params.platform));
    }
  }
  const activeNorm = normalizePath(params.activeDirPath, params.platform);
  const protectedDirs = new Set<string>([activeNorm, ...callerProtected]);

  const healthyRank = new Map<string, number>();
  params.priorHealthyOrder.forEach((dirName, idx) => {
    healthyRank.set(dirName.toLowerCase(), idx);
  });

  if (params.retainPreviousCount > 0) {
    const priorHealthyDirs: Array<{
      readonly name: string;
      readonly full: string;
      readonly verifiedRank: number;
    }> = [];
    for (const candidate of params.managedDirs.values()) {
      if (!candidate.hasExe) continue;
      const normalized = normalizePath(candidate.full, params.platform);
      if (normalized === activeNorm || callerProtected.has(normalized)) {
        continue;
      }
      const rank = healthyRank.get(candidate.name.toLowerCase());
      const isNewerThanActive =
        compareWindowsAppVersionDirs(candidate.name, params.pointerDir) > 0;
      if (rank === undefined && isNewerThanActive) continue;
      priorHealthyDirs.push({
        name: candidate.name,
        full: candidate.full,
        verifiedRank: rank ?? Number.POSITIVE_INFINITY,
      });
    }
    priorHealthyDirs.sort((a, b) => {
      if (a.verifiedRank !== b.verifiedRank) {
        return a.verifiedRank - b.verifiedRank;
      }
      return compareWindowsAppVersionDirs(b.name, a.name);
    });
    for (const kept of priorHealthyDirs.slice(0, params.retainPreviousCount)) {
      protectedDirs.add(normalizePath(kept.full, params.platform));
    }
  }
  return protectedDirs;
}

async function sweepLegacyFlatResources(params: {
  readonly installDir: string;
  readonly realInstallDir: string;
  readonly cliWrappersReady: boolean;
  readonly platform: NodeJS.Platform;
  readonly log?: WindowsVersionedGcLogger;
}): Promise<boolean> {
  const legacyResources = path.join(params.installDir, "resources");
  const resourcesStatus = await inspectSafeDirSegment(
    legacyResources,
    path.join(params.realInstallDir, "resources"),
    params.platform,
  );
  if (resourcesStatus !== "ok") {
    if (resourcesStatus === "unsafe") {
      params.log?.warn("update.cleanup_skipped_unsafe_path", {
        path: "resources",
      });
    }
    return false;
  }

  for (const sub of WINDOWS_LEGACY_FLAT_RESOURCE_SUBDIRS) {
    if (sub === "computer" && !params.cliWrappersReady) continue;
    const target = path.join(legacyResources, sub);
    await rm(target, rmOptions(true)).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        params.log?.warn("update.cleanup_failed", {
          path: `resources/${sub}`,
          error: String(error),
        });
      }
    });
  }
  return sweepLegacyResourcesApp(
    params.installDir,
    params.platform,
    params.log,
  );
}

async function sweepInstallRootEntries(params: {
  readonly installDir: string;
  readonly entries: readonly string[];
  readonly managedDirs: ReadonlyMap<string, ManagedVersionDir>;
  readonly protectedDirs: ReadonlySet<string>;
  readonly outerConfirmed: boolean;
  readonly platform: NodeJS.Platform;
  readonly log?: WindowsVersionedGcLogger;
}): Promise<Set<string>> {
  const survivingManagedNames = new Set<string>();
  for (const name of params.entries) {
    const full = path.join(params.installDir, name);
    const normalized = normalizePath(full, params.platform);
    if (params.managedDirs.has(name.toLowerCase())) {
      if (params.protectedDirs.has(normalized)) {
        survivingManagedNames.add(name.toLowerCase());
        continue;
      }
      await rm(full, rmOptions(true)).catch((error) => {
        params.log?.warn("update.cleanup_failed", {
          path: name,
          error: String(error),
        });
      });
      continue;
    }
    if (
      params.outerConfirmed &&
      isWindowsLegacyFlatRootCleanupCandidate(name)
    ) {
      await rm(full, rmOptions(true)).catch((error) => {
        params.log?.warn("update.cleanup_failed", {
          path: name,
          error: String(error),
        });
      });
    }
  }
  return survivingManagedNames;
}

/**
 * Performs post-boot startup garbage collection for Windows versioned
 * (`app-<version>`) installations:
 * 1. Requires explicit `startupVerified: true` and verifies that the currently
 *    running process lives inside the exact `app-<version>` directory referenced
 *    by `current.json` so no legacy flat files or prior rollback versions are
 *    ever deleted before the new version boots healthy.
 * 2. Directly verifies outer `LingerX.exe` against the active version's bundled
 *    thin launcher by SHA-256 and swaps it if outdated or still legacy flat.
 * 3. Sweeps superseded `app-*` folders while preserving the active directory,
 *    caller-protected directories, and the `retainPreviousCount` (default `1`)
 *    most-recent prior healthy `app-*` directories for rollback safety.
 * 4. Refreshes existing `bin/{linger,lingerx}.cmd` wrappers for the versioned
 *    layout, then sweeps ONLY explicitly allowlisted legacy flat root files,
 *    `resources/{cli,computer,runtime,launcher,linger.ico}`, and confirmed
 *    pre-versioned `resources/app` entries (keeping unknown user files intact
 *    and preserving the 1-line `resources/app/dist/installer/installer.js`
 *    compat stub) ONLY after outer `LingerX.exe` is positively confirmed.
 */
export async function cleanupVersionedWindowsInstall(
  options: WindowsVersionedGcOptions,
): Promise<{
  readonly ran: boolean;
  readonly outerConfirmed: boolean;
  readonly sweptLegacyFlat: boolean;
}> {
  if (options.startupVerified !== true) {
    return { ran: false, outerConfirmed: false, sweptLegacyFlat: false };
  }

  const platform = options.platform ?? process.platform;
  const active = await resolveVerifiedActiveVersion(options, platform);
  if (!active) {
    return { ran: false, outerConfirmed: false, sweptLegacyFlat: false };
  }

  const entries = await readdir(options.installDir).catch(() => [] as string[]);
  const managedDirs = new Map<string, ManagedVersionDir>();
  for (const name of entries) {
    const verdict = await isManagedWindowsVersionDir(
      options.installDir,
      active.realInstallDir,
      name,
      platform,
    );
    if (!verdict.managed) continue;
    managedDirs.set(name.toLowerCase(), {
      name,
      full: path.join(options.installDir, name),
      hasExe: verdict.hasExe,
    });
  }

  const priorHealthyOrder = await readHealthyVersionDirs(
    options.installDir,
    active.realInstallDir,
    platform,
  );
  const protectedDirs = buildProtectedVersionDirs({
    activeDirPath: active.activeDirPath,
    pointerDir: active.pointerDir,
    managedDirs,
    priorHealthyOrder,
    retainPreviousCount: Math.max(
      0,
      Math.floor(options.retainPreviousCount ?? 1),
    ),
    ...(options.protectedDirs
      ? { callerProtectedDirs: options.protectedDirs }
      : {}),
    platform,
  });

  const doRename =
    options.renameFn ??
    ((from: string, to: string) => renameRetrying(from, to, { platform }));
  const launcherSync = await syncOuterWindowsLauncher({
    installDir: options.installDir,
    activeVersionDir: active.activeDirPath,
    version: active.pointerVersion,
    platform,
    renameFn: doRename,
    ...(options.log ? { log: options.log } : {}),
  });

  const survivingManagedNames = await sweepInstallRootEntries({
    installDir: options.installDir,
    entries,
    managedDirs,
    protectedDirs,
    outerConfirmed: launcherSync.confirmed,
    platform,
    ...(options.log ? { log: options.log } : {}),
  });

  await writeHealthyVersionDirs({
    installDir: options.installDir,
    realInstallDir: active.realInstallDir,
    activeDirName: active.pointerDir,
    priorVerified: priorHealthyOrder,
    existingManagedNames: survivingManagedNames,
    platform,
    doRename,
  });

  if (!launcherSync.confirmed) {
    return { ran: true, outerConfirmed: false, sweptLegacyFlat: false };
  }

  const cliWrappersReady = await syncVersionedCliCmdWrappers({
    installDir: options.installDir,
    realInstallDir: active.realInstallDir,
    activeVersionDir: active.activeDirPath,
    platform,
    doRename,
    ...(options.log ? { log: options.log } : {}),
  });
  const sweptLegacyFlat = await sweepLegacyFlatResources({
    installDir: options.installDir,
    realInstallDir: active.realInstallDir,
    cliWrappersReady,
    platform,
    ...(options.log ? { log: options.log } : {}),
  });
  return { ran: true, outerConfirmed: true, sweptLegacyFlat };
}
