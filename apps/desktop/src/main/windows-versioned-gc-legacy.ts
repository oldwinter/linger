import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { renameRetrying } from "@linger/local-installation/fs-retry";
import { sha256Hex } from "@linger/service-kit/node";

import {
  WINDOWS_CLI_CMD_WRAPPER_CONTENT,
  WINDOWS_CLI_SHIM_REL_PARTS,
  WINDOWS_LAUNCHER_REL_PARTS,
  WINDOWS_LEGACY_INSTALLER_SCRIPT_REL_PARTS,
  WINDOWS_LEGACY_INSTALLER_STUB_CONTENT,
  isWindowsLegacyResourcesAppCleanupCandidate,
} from "./windows-install-layout.js";
import {
  inspectSafeDirSegment,
  isSafeRegularOrMissingFile,
  rmOptions,
  verifyInstallDirRoot,
} from "./windows-versioned-gc-state.js";

export interface WindowsVersionedGcLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
}

export interface OuterLauncherSyncResult {
  readonly confirmed: boolean;
  readonly swapped: boolean;
}

async function readRegularFileWithSha256(
  filePath: string,
  expectedSize?: number,
): Promise<{ readonly bytes: Buffer; readonly sha256: string } | undefined> {
  try {
    const info = await lstat(filePath);
    if (!info.isFile() || info.isSymbolicLink()) return undefined;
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

async function preflightLegacyResourcesChain(
  installDir: string,
  realInstallDir: string,
  platform: NodeJS.Platform,
  log?: WindowsVersionedGcLogger,
): Promise<"sweep" | "skip_clean" | "unsafe"> {
  const dirSegments = WINDOWS_LEGACY_INSTALLER_SCRIPT_REL_PARTS.slice(0, -1);
  const stubName =
    WINDOWS_LEGACY_INSTALLER_SCRIPT_REL_PARTS[
      WINDOWS_LEGACY_INSTALLER_SCRIPT_REL_PARTS.length - 1
    ]!;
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
      return "unsafe";
    }
    if (status === "missing") {
      if (i < 2) return "skip_clean";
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
  if (parentStatusBefore === "unsafe") return "unsafe";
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
    return "unsafe";
  }
  return "sweep";
}

async function ensureLegacyInstallerCompatStub(
  installDir: string,
  realInstallDir: string,
  platform: NodeJS.Platform,
  log?: WindowsVersionedGcLogger,
): Promise<boolean> {
  const dirSegments = WINDOWS_LEGACY_INSTALLER_SCRIPT_REL_PARTS.slice(0, -1);
  const stubName =
    WINDOWS_LEGACY_INSTALLER_SCRIPT_REL_PARTS[
      WINDOWS_LEGACY_INSTALLER_SCRIPT_REL_PARTS.length - 1
    ]!;
  let cur = installDir;
  let expectedReal = realInstallDir;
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
  const stubParent = path.join(installDir, ...dirSegments);
  const expectedStubParentReal = path.join(realInstallDir, ...dirSegments);
  const stubPath = path.join(stubParent, stubName);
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

export async function sweepLegacyResourcesApp(
  installDir: string,
  platform: NodeJS.Platform,
  log?: WindowsVersionedGcLogger,
): Promise<boolean> {
  const realInstallDir = await verifyInstallDirRoot(installDir, platform);
  if (!realInstallDir) {
    log?.warn("update.cleanup_skipped_unsafe_path", { path: "." });
    return false;
  }
  const preflight = await preflightLegacyResourcesChain(
    installDir,
    realInstallDir,
    platform,
    log,
  );
  if (preflight === "unsafe") return false;
  if (preflight === "skip_clean") return true;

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
  return ensureLegacyInstallerCompatStub(
    installDir,
    realInstallDir,
    platform,
    log,
  );
}

/**
 * Ensures `<installDir>\LingerX.exe` matches the active version directory's
 * bundled thin launcher (`<activeVersionDir>\resources\launcher\LingerX.exe`)
 * by direct SHA-256 comparison — never relying on sidecar marker files.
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

export async function syncVersionedCliCmdWrappers(options: {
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
