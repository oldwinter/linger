import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { renameRetrying } from "@linger/local-installation/fs-retry";
import { sha256Hex } from "@linger/service-kit/node";

import {
  WINDOWS_CLI_CMD_WRAPPER_CONTENT,
  WINDOWS_CLI_SHIM_REL_PARTS,
  WINDOWS_CURRENT_POINTER_FILE,
  WINDOWS_LAUNCHER_REL_PARTS,
  WINDOWS_LEGACY_FLAT_RESOURCE_SUBDIRS,
  WINDOWS_LEGACY_INSTALLER_SCRIPT_REL_PARTS,
  WINDOWS_LEGACY_INSTALLER_STUB_CONTENT,
  compareWindowsAppVersionDirs,
  isWindowsLegacyFlatRootCleanupCandidate,
  isWindowsLegacyResourcesAppCleanupCandidate,
  parseCurrentPointer,
} from "./windows-install-layout.js";
import {
  inspectSafeDirSegment,
  isManagedWindowsVersionDir,
  isSafeRegularOrMissingFile,
  normalizeWindowsGcPath as normalizePath,
  readHealthyVersionDirs,
  writeHealthyVersionDirs,
} from "./windows-versioned-gc-state.js";

export interface WindowsVersionedGcLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
}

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

export interface OuterLauncherSyncResult {
  readonly confirmed: boolean;
  readonly swapped: boolean;
}

function rmOptions(recursive = false): {
  recursive?: boolean;
  force: true;
  maxRetries: number;
  retryDelay: number;
} {
  return {
    ...(recursive ? { recursive: true } : {}),
    force: true,
    maxRetries: 4,
    retryDelay: 50,
  };
}

async function readRegularFileWithSha256(
  filePath: string,
  expectedSize?: number,
): Promise<{ readonly bytes: Buffer; readonly sha256: string } | undefined> {
  try {
    const info = await lstat(filePath);
    if (!info.isFile() || info.isSymbolicLink()) return undefined;
    // Avoid reading an ~180 MB legacy flat Electron binary into memory when
    // checking whether outer LingerX.exe already matches the ~2-3 MB thin
    // launcher.
    if (expectedSize !== undefined && info.size !== expectedSize) {
      return undefined;
    }
    const bytes = await readFile(filePath);
    if (expectedSize !== undefined && bytes.length !== expectedSize) {
      return undefined;
    }
    return { bytes, sha256: sha256Hex(bytes) };
  } catch {
    return undefined;
  }
}

async function verifyInstallDirRoot(
  installDir: string,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  const resolvedInstall = path.resolve(installDir);
  const parentDir = path.dirname(resolvedInstall);
  if (parentDir === resolvedInstall) return undefined;
  let info;
  try {
    info = await lstat(resolvedInstall);
  } catch {
    return undefined;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return undefined;
  try {
    const [parentReal, realInstallDir] = await Promise.all([
      realpath(parentDir),
      realpath(resolvedInstall),
    ]);
    const expectedReal = path.join(parentReal, path.basename(resolvedInstall));
    if (
      normalizePath(realInstallDir, platform) !==
      normalizePath(expectedReal, platform)
    ) {
      return undefined;
    }
    return realInstallDir;
  } catch {
    return undefined;
  }
}

async function sweepLegacyResourcesApp(
  installDir: string,
  platform: NodeJS.Platform,
  log?: WindowsVersionedGcLogger,
): Promise<boolean> {
  const realInstallDir = await verifyInstallDirRoot(installDir, platform);
  if (!realInstallDir) {
    log?.warn("update.cleanup_skipped_unsafe_path", { path: "." });
    return false;
  }

  // Dir chain from installDir -> resources -> app -> dist -> installer.
  const dirSegments = WINDOWS_LEGACY_INSTALLER_SCRIPT_REL_PARTS.slice(0, -1);
  const stubName =
    WINDOWS_LEGACY_INSTALLER_SCRIPT_REL_PARTS[
      WINDOWS_LEGACY_INSTALLER_SCRIPT_REL_PARTS.length - 1
    ]!;

  // Phase 1: verify every existing segment from installDir -> dirname(stubPath)
  // (and stubPath itself if present) is a real non-symlink/non-junction entry
  // resolving inside realInstallDir. Abort the entire cleanup on any symlink,
  // junction, or reparse redirect so GC can never delete or write outside
  // installDir.
  let cur = installDir;
  let expectedReal = realInstallDir;
  for (let i = 0; i < dirSegments.length; i++) {
    const segment = dirSegments[i]!;
    cur = path.join(cur, segment);
    expectedReal = path.join(expectedReal, segment);
    const status = await inspectSafeDirSegment(cur, expectedReal, platform);
    if (status === "unsafe") {
      log?.warn("update.cleanup_skipped_unsafe_path", {
        path: path.relative(installDir, cur),
      });
      return false;
    }
    if (status === "missing") {
      // If `resources` or `resources/app` does not exist, there is no legacy
      // flat `resources/app` tree to sweep.
      if (i < 2) return true;
      break;
    }
  }

  const stubParent = path.join(installDir, ...dirSegments);
  const expectedStubParentReal = path.join(realInstallDir, ...dirSegments);
  const stubPath = path.join(stubParent, stubName);
  const parentStatusBefore = await inspectSafeDirSegment(
    stubParent,
    expectedStubParentReal,
    platform,
  );
  if (parentStatusBefore === "unsafe") return false;
  if (
    parentStatusBefore === "ok" &&
    !(await isSafeRegularOrMissingFile(
      stubPath,
      expectedStubParentReal,
      platform,
    ))
  ) {
    log?.warn("update.cleanup_skipped_unsafe_path", {
      path: path.relative(installDir, stubPath),
    });
    return false;
  }

  // Phase 2: sweep only confirmed LingerX-owned entries along
  // resources/app -> dist -> installer while preserving unknown user files and
  // the 1-line uninstaller compatibility stub path.
  const keepChain = WINDOWS_LEGACY_INSTALLER_SCRIPT_REL_PARTS.slice(2);
  let cursor = path.join(installDir, "resources", "app");
  let expectedCursorReal = path.join(realInstallDir, "resources", "app");
  for (let depth = 0; depth < keepChain.length; depth++) {
    const keepSegment = keepChain[depth]!;
    const status = await inspectSafeDirSegment(
      cursor,
      expectedCursorReal,
      platform,
    );
    if (status === "unsafe") return false;
    if (status === "missing") break;
    const children = await readdir(cursor).catch(() => [] as string[]);
    for (const child of children) {
      if (child.toLowerCase() === keepSegment.toLowerCase()) continue;
      if (
        !isWindowsLegacyResourcesAppCleanupCandidate(depth as 0 | 1 | 2, child)
      ) {
        continue;
      }
      const target = path.join(cursor, child);
      await rm(target, rmOptions(true)).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          log?.warn("update.cleanup_failed", {
            path: path.relative(installDir, target),
            error: String(error),
          });
        }
      });
    }
    cursor = path.join(cursor, keepSegment);
    expectedCursorReal = path.join(expectedCursorReal, keepSegment);
  }

  // Phase 3: ensure each directory segment from installDir -> dirname(stubPath)
  // exists without following symlinks/junctions (creating one level at a time
  // and immediately re-verifying), then replace any oversized legacy flat
  // installer.js with the 1-line compat stub.
  cur = installDir;
  expectedReal = realInstallDir;
  for (const segment of dirSegments) {
    cur = path.join(cur, segment);
    expectedReal = path.join(expectedReal, segment);
    let status = await inspectSafeDirSegment(cur, expectedReal, platform);
    if (status === "unsafe") return false;
    if (status === "missing") {
      try {
        await mkdir(cur);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          log?.warn("update.cleanup_failed", {
            path: path.relative(installDir, cur),
            error: String(error),
          });
          return false;
        }
      }
      status = await inspectSafeDirSegment(cur, expectedReal, platform);
      if (status !== "ok") return false;
    }
  }

  if (
    !(await isSafeRegularOrMissingFile(
      stubPath,
      expectedStubParentReal,
      platform,
    ))
  ) {
    return false;
  }
  const currentStub = await readFile(stubPath, "utf8").catch(() => undefined);
  if (currentStub === WINDOWS_LEGACY_INSTALLER_STUB_CONTENT) return true;
  try {
    if (
      (await inspectSafeDirSegment(
        stubParent,
        expectedStubParentReal,
        platform,
      )) !== "ok" ||
      !(await isSafeRegularOrMissingFile(
        stubPath,
        expectedStubParentReal,
        platform,
      ))
    ) {
      return false;
    }
    await writeFile(stubPath, WINDOWS_LEGACY_INSTALLER_STUB_CONTENT, {
      mode: 0o600,
    });
  } catch (error) {
    log?.warn("update.cleanup_failed", {
      path: path.relative(installDir, stubPath),
      error: String(error),
    });
    return false;
  }
  return true;
}

/**
 * Ensures `<installDir>\LingerX.exe` matches the active version directory's
 * bundled thin launcher (`<activeVersionDir>\resources\launcher\LingerX.exe`)
 * by direct SHA-256 comparison — never relying on sidecar marker files.
 *
 * Returns `confirmed: true` ONLY when `<installDir>\LingerX.exe` is positively
 * verified to have the exact same SHA-256 as the active thin launcher. Callers
 * must gate legacy flat DLL/resource cleanup strictly on `confirmed === true`
 * so a flat Electron binary is never stranded without its runtime files.
 */
export async function syncOuterWindowsLauncher(options: {
  readonly installDir: string;
  readonly activeVersionDir: string;
  readonly version: string;
  readonly platform?: NodeJS.Platform;
  readonly renameFn?: (from: string, to: string) => Promise<void>;
  readonly log?: WindowsVersionedGcLogger;
}): Promise<OuterLauncherSyncResult> {
  const platform = options.platform ?? process.platform;
  if (
    !(await verifyInstallDirRoot(options.installDir, platform)) ||
    !(await verifyInstallDirRoot(options.activeVersionDir, platform))
  ) {
    options.log?.warn("update.cleanup_skipped_unsafe_path", { path: "." });
    return { confirmed: false, swapped: false };
  }
  const doRename =
    options.renameFn ??
    ((from: string, to: string) => renameRetrying(from, to, { platform }));

  const sourcePath = path.join(
    options.activeVersionDir,
    ...WINDOWS_LAUNCHER_REL_PARTS,
  );
  const source = await readRegularFileWithSha256(sourcePath);
  if (!source) {
    options.log?.warn("update.outer_launcher_source_unavailable", {
      version: options.version,
      source: path.basename(options.activeVersionDir),
    });
    return { confirmed: false, swapped: false };
  }

  const destPath = path.join(options.installDir, "LingerX.exe");
  const currentOuter = await readRegularFileWithSha256(
    destPath,
    source.bytes.length,
  );
  if (currentOuter && currentOuter.sha256 === source.sha256) {
    return { confirmed: true, swapped: false };
  }

  const tempPath = path.join(
    options.installDir,
    `.LingerX-launcher-gc-${randomUUID().slice(0, 8)}.exe`,
  );
  const displacedPath = path.join(
    options.installDir,
    `.LingerX-old-launcher-gc-${Date.now()}`,
  );
  let displaced = false;

  try {
    await writeFile(tempPath, source.bytes, { mode: 0o755 });
    try {
      await doRename(destPath, displacedPath);
      displaced = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await doRename(tempPath, destPath);
  } catch (error) {
    await rm(tempPath, rmOptions()).catch(() => undefined);
    if (displaced) {
      try {
        await doRename(displacedPath, destPath);
      } catch (restoreError) {
        options.log?.warn("update.outer_launcher_restore_failed", {
          version: options.version,
          error: String(restoreError),
        });
      }
    }
    options.log?.warn("update.outer_launcher_swap_failed", {
      version: options.version,
      error: String(error),
    });
    return { confirmed: false, swapped: false };
  }

  if (displaced) {
    await rm(displacedPath, rmOptions()).catch(() => undefined);
  }

  const verifiedOuter = await readRegularFileWithSha256(
    destPath,
    source.bytes.length,
  );
  if (!verifiedOuter || verifiedOuter.sha256 !== source.sha256) {
    options.log?.warn("update.outer_launcher_verify_failed", {
      version: options.version,
    });
    return { confirmed: false, swapped: false };
  }

  options.log?.info("update.outer_launcher_swapped", {
    version: options.version,
  });
  return { confirmed: true, swapped: true };
}

async function syncVersionedCliCmdWrappers(options: {
  readonly installDir: string;
  readonly realInstallDir: string;
  readonly activeVersionDir: string;
  readonly platform: NodeJS.Platform;
  readonly doRename: (from: string, to: string) => Promise<void>;
  readonly log?: WindowsVersionedGcLogger;
}): Promise<boolean> {
  const binDir = path.join(options.installDir, "bin");
  const expectedBinReal = path.join(options.realInstallDir, "bin");
  const binStatus = await inspectSafeDirSegment(
    binDir,
    expectedBinReal,
    options.platform,
  );
  if (binStatus === "missing") return true;
  if (binStatus === "unsafe") {
    options.log?.warn("update.cleanup_skipped_unsafe_path", { path: "bin" });
    return false;
  }

  const shimSourcePath = path.join(
    options.activeVersionDir,
    ...WINDOWS_CLI_SHIM_REL_PARTS,
  );
  const shimSource = await readRegularFileWithSha256(shimSourcePath);
  if (!shimSource) {
    options.log?.warn("update.cli_shim_source_unavailable", {
      source: path.basename(options.activeVersionDir),
    });
    return false;
  }
  const shimDestPath = path.join(binDir, "linger-cli.exe");
  if (
    !(await isSafeRegularOrMissingFile(
      shimDestPath,
      expectedBinReal,
      options.platform,
    ))
  ) {
    options.log?.warn("update.cleanup_skipped_unsafe_path", {
      path: "bin/linger-cli.exe",
    });
    return false;
  }
  const currentShim = await readRegularFileWithSha256(
    shimDestPath,
    shimSource.bytes.length,
  );
  if (!currentShim || currentShim.sha256 !== shimSource.sha256) {
    const tempShimPath = path.join(
      binDir,
      `.linger-cli-gc-${randomUUID().slice(0, 8)}.exe`,
    );
    try {
      await writeFile(tempShimPath, shimSource.bytes, { mode: 0o755 });
      await options.doRename(tempShimPath, shimDestPath);
    } catch (error) {
      await rm(tempShimPath, rmOptions()).catch(() => undefined);
      options.log?.warn("update.cli_shim_sync_failed", {
        path: "bin/linger-cli.exe",
        error: String(error),
      });
      return false;
    }
    const verifiedShim = await readRegularFileWithSha256(
      shimDestPath,
      shimSource.bytes.length,
    );
    if (!verifiedShim || verifiedShim.sha256 !== shimSource.sha256) {
      return false;
    }
  }

  for (const wrapperName of ["linger.cmd", "lingerx.cmd"] as const) {
    const wrapperPath = path.join(binDir, wrapperName);
    const stat = await lstat(wrapperPath).catch(() => undefined);
    if (!stat) continue;
    if (
      !(await isSafeRegularOrMissingFile(
        wrapperPath,
        expectedBinReal,
        options.platform,
      ))
    ) {
      options.log?.warn("update.cleanup_skipped_unsafe_path", {
        path: `bin/${wrapperName}`,
      });
      return false;
    }
    const current = await readFile(wrapperPath, "utf8").catch(() => undefined);
    if (current === WINDOWS_CLI_CMD_WRAPPER_CONTENT) continue;
    try {
      await writeFile(wrapperPath, WINDOWS_CLI_CMD_WRAPPER_CONTENT, {
        encoding: "ascii",
        mode: 0o600,
      });
    } catch (error) {
      options.log?.warn("update.cli_wrapper_sync_failed", {
        path: `bin/${wrapperName}`,
        error: String(error),
      });
      return false;
    }
  }
  return true;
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
  // Guard installDir itself BEFORE reading current.json, syncing outer
  // LingerX.exe, or running any readdir/rm so a symlinked/junctioned installDir
  // can never redirect writes or deletions outside the real install root.
  const realInstallDir = await verifyInstallDirRoot(
    options.installDir,
    platform,
  );
  if (!realInstallDir) {
    options.log?.warn("update.cleanup_skipped_unsafe_path", { path: "." });
    return { ran: false, outerConfirmed: false, sweptLegacyFlat: false };
  }

  const pointerPath = path.join(
    options.installDir,
    WINDOWS_CURRENT_POINTER_FILE,
  );
  const pointerStat = await lstat(pointerPath).catch(() => undefined);
  if (!pointerStat?.isFile() || pointerStat.isSymbolicLink()) {
    return { ran: false, outerConfirmed: false, sweptLegacyFlat: false };
  }
  const pointerRaw = await readFile(pointerPath, "utf8").catch(() => undefined);
  if (!pointerRaw) {
    return { ran: false, outerConfirmed: false, sweptLegacyFlat: false };
  }
  const pointer = parseCurrentPointer(pointerRaw);
  if (!pointer) {
    return { ran: false, outerConfirmed: false, sweptLegacyFlat: false };
  }

  const activeDirPath = path.join(options.installDir, pointer.dir);
  const activeDirStatus = await inspectSafeDirSegment(
    activeDirPath,
    path.join(realInstallDir, pointer.dir),
    platform,
  );
  if (activeDirStatus !== "ok") {
    return { ran: false, outerConfirmed: false, sweptLegacyFlat: false };
  }
  const activeExe = await lstat(path.join(activeDirPath, "LingerX.exe")).catch(
    () => undefined,
  );
  if (!activeExe?.isFile() || activeExe.isSymbolicLink()) {
    return { ran: false, outerConfirmed: false, sweptLegacyFlat: false };
  }

  // Require proof that the currently running version IS the active version
  // pointed to by current.json. If an older version is running (for example
  // after a failed upgrade rollback or before the new version has booted),
  // refuse to sweep legacy flat files or rollback versions.
  if (
    !options.runningVersionDir ||
    normalizePath(options.runningVersionDir, platform) !==
      normalizePath(activeDirPath, platform)
  ) {
    return { ran: false, outerConfirmed: false, sweptLegacyFlat: false };
  }

  const callerProtectedDirs = new Set<string>();
  if (options.protectedDirs) {
    for (const dir of options.protectedDirs) {
      callerProtectedDirs.add(normalizePath(dir, platform));
    }
  }
  const protectedDirs = new Set<string>([
    normalizePath(activeDirPath, platform),
    ...callerProtectedDirs,
  ]);

  const entries = await readdir(options.installDir).catch(() => [] as string[]);
  const managedDirs = new Map<
    string,
    { readonly name: string; readonly full: string; readonly hasExe: boolean }
  >();
  for (const name of entries) {
    const verdict = await isManagedWindowsVersionDir(
      options.installDir,
      realInstallDir,
      name,
      platform,
    );
    if (!verdict.managed) continue;
    const full = path.join(options.installDir, name);
    managedDirs.set(name.toLowerCase(), { name, full, hasExe: verdict.hasExe });
  }

  const priorHealthyOrder = await readHealthyVersionDirs(
    options.installDir,
    realInstallDir,
    platform,
  );
  const healthyRank = new Map<string, number>();
  priorHealthyOrder.forEach((dirName, idx) => {
    healthyRank.set(dirName.toLowerCase(), idx);
  });

  // Compute the healthy rollback allowance EXCLUDING caller-protected failed
  // directories (e.g. failed newer app-0.2.10 from windows-apply-recovery.ts)
  // AND excluding unverified newer directories so a failed newer payload can
  // NEVER displace the last verified-healthy predecessor (e.g. app-0.2.8).
  const retainPreviousCount = Math.max(
    0,
    Math.floor(options.retainPreviousCount ?? 1),
  );
  if (retainPreviousCount > 0) {
    const priorHealthyDirs: Array<{
      readonly name: string;
      readonly full: string;
      readonly verifiedRank: number;
    }> = [];
    for (const candidate of managedDirs.values()) {
      if (!candidate.hasExe) continue;
      const normalized = normalizePath(candidate.full, platform);
      if (
        normalized === normalizePath(activeDirPath, platform) ||
        callerProtectedDirs.has(normalized)
      ) {
        continue;
      }
      const rank = healthyRank.get(candidate.name.toLowerCase());
      const isNewerThanActive =
        compareWindowsAppVersionDirs(candidate.name, pointer.dir) > 0;
      if (rank === undefined && isNewerThanActive) {
        // Never let an unverified newer directory (such as a failed upgrade
        // left behind by setup or apply) consume a healthy rollback slot.
        continue;
      }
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
    for (const kept of priorHealthyDirs.slice(0, retainPreviousCount)) {
      protectedDirs.add(normalizePath(kept.full, platform));
    }
  }

  const doRename =
    options.renameFn ??
    ((from: string, to: string) => renameRetrying(from, to, { platform }));
  const launcherSync = await syncOuterWindowsLauncher({
    installDir: options.installDir,
    activeVersionDir: activeDirPath,
    version: pointer.version,
    platform,
    renameFn: doRename,
    ...(options.log ? { log: options.log } : {}),
  });

  const survivingManagedNames = new Set<string>();
  for (const name of entries) {
    const full = path.join(options.installDir, name);
    const normalized = normalizePath(full, platform);
    const managed = managedDirs.get(name.toLowerCase());
    if (managed) {
      if (protectedDirs.has(normalized)) {
        survivingManagedNames.add(name.toLowerCase());
        continue;
      }
      await rm(full, rmOptions(true)).catch((error) => {
        options.log?.warn("update.cleanup_failed", {
          path: name,
          error: String(error),
        });
      });
      continue;
    }
    if (
      launcherSync.confirmed &&
      isWindowsLegacyFlatRootCleanupCandidate(name)
    ) {
      await rm(full, rmOptions(true)).catch((error) => {
        options.log?.warn("update.cleanup_failed", {
          path: name,
          error: String(error),
        });
      });
    }
  }

  await writeHealthyVersionDirs({
    installDir: options.installDir,
    realInstallDir,
    activeDirName: pointer.dir,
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
    realInstallDir,
    activeVersionDir: activeDirPath,
    platform,
    doRename,
    ...(options.log ? { log: options.log } : {}),
  });

  const legacyResources = path.join(options.installDir, "resources");
  const resourcesStatus = await inspectSafeDirSegment(
    legacyResources,
    path.join(realInstallDir, "resources"),
    platform,
  );
  if (resourcesStatus !== "ok") {
    if (resourcesStatus === "unsafe") {
      options.log?.warn("update.cleanup_skipped_unsafe_path", {
        path: "resources",
      });
    }
    return { ran: true, outerConfirmed: true, sweptLegacyFlat: false };
  }

  for (const sub of WINDOWS_LEGACY_FLAT_RESOURCE_SUBDIRS) {
    if (sub === "computer" && !cliWrappersReady) {
      // Keep legacy resources/computer intact if bin/{linger,lingerx}.cmd
      // could not be safely migrated to resolve app-<version>.
      continue;
    }
    const target = path.join(legacyResources, sub);
    await rm(target, rmOptions(true)).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        options.log?.warn("update.cleanup_failed", {
          path: `resources/${sub}`,
          error: String(error),
        });
      }
    });
  }
  const sweptResourcesApp = await sweepLegacyResourcesApp(
    options.installDir,
    platform,
    options.log,
  );

  return {
    ran: true,
    outerConfirmed: true,
    sweptLegacyFlat: sweptResourcesApp,
  };
}
