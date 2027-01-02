import path from "node:path";

import { UpdateError, UpdateVerificationError } from "./update-download.js";
import { isValidVersion, type UpdatePackage } from "./update-manifest.js";
import {
  STAGED_PREFIX,
  assertCanonicalChildPath,
  computeBundleTreeManifest,
  getUnpatchedFsPromises,
  normalizeCanonicalPath,
  realpathNative,
  sha256DigestsEqual,
  sha256RegularFileNoFollow,
  type UnpatchedFsPromises,
} from "./updater-staged-bundle.js";
import {
  readVerifiedZipExpectedTree,
  type ExpectedZipFileDigest,
} from "./windows-staged-zip-reader.js";

export const STAGED_WINDOWS_ARCHIVE_FILE = "archive.zip";

const HASH_CONCURRENCY = 8;

export interface VerifiedStagedWindowsApp {
  readonly helperSha256: string;
  readonly exeSha256: string;
  readonly launcherSha256: string;
  readonly appAsarSha256: string;
  readonly appUnpackedSha256?: string;
}

export interface VerifyStagedWindowsArchiveTreeOptions {
  readonly stagedAppDir: string;
  readonly archivePath: string;
  readonly installDir: string;
  readonly version: string;
  readonly pkg: UpdatePackage;
  readonly platform?: string;
  readonly fs?: UnpatchedFsPromises;
}

export function stagedWindowsArchivePath(stagedAppPath: string): string {
  return path.join(path.dirname(stagedAppPath), STAGED_WINDOWS_ARCHIVE_FILE);
}

export async function verifyWindowsStagingConfinement(options: {
  readonly stagedAppDir: string;
  readonly archivePath: string;
  readonly installDir: string;
  readonly version: string;
  readonly platform?: string;
  readonly fs?: UnpatchedFsPromises;
}): Promise<{ readonly realStagedApp: string }> {
  const fsOps = options.fs ?? getUnpatchedFsPromises();
  const platform = options.platform ?? "win32";
  if (!isValidVersion(options.version)) {
    throw new UpdateVerificationError(
      "Staged Windows update version is invalid",
    );
  }
  const resolvedInstall = path.resolve(options.installDir);
  const expectedStagingRoot = path.dirname(resolvedInstall);
  const resolvedStagedApp = path.resolve(options.stagedAppDir);
  const wrapperDir = path.dirname(resolvedStagedApp);
  const wrapperParent = path.dirname(wrapperDir);
  const resolvedArchive = path.resolve(options.archivePath);

  const expectedWrapperName = `${STAGED_PREFIX}${options.version}`;
  const isWindows = platform === "win32";
  const sameName = (a: string, b: string): boolean =>
    isWindows ? a.toLowerCase() === b.toLowerCase() : a === b;
  const appBaseLower = path.basename(resolvedStagedApp).toLowerCase();

  if (
    (appBaseLower !== "linger" && appBaseLower !== "lingerx") ||
    !sameName(path.basename(wrapperDir), expectedWrapperName) ||
    normalizeCanonicalPath(wrapperParent, platform) !==
      normalizeCanonicalPath(expectedStagingRoot, platform) ||
    normalizeCanonicalPath(resolvedArchive, platform) !==
      normalizeCanonicalPath(
        stagedWindowsArchivePath(resolvedStagedApp),
        platform,
      )
  ) {
    throw new UpdateVerificationError(
      "Staged Windows update paths escape the expected staging directory",
    );
  }

  const [rootStat, wrapperStat, appStat, archiveStat] = await Promise.all([
    fsOps.lstat(expectedStagingRoot).catch(() => undefined),
    fsOps.lstat(wrapperDir).catch(() => undefined),
    fsOps.lstat(resolvedStagedApp).catch(() => undefined),
    fsOps.lstat(resolvedArchive).catch(() => undefined),
  ]);
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) {
    throw new UpdateVerificationError(
      "Windows update staging parent directory is missing or invalid",
    );
  }
  if (!wrapperStat?.isDirectory() || wrapperStat.isSymbolicLink()) {
    throw new UpdateVerificationError(
      "Staged Windows update wrapper directory is missing or a symbolic link",
    );
  }
  if (!appStat?.isDirectory() || appStat.isSymbolicLink()) {
    throw new UpdateVerificationError("Update package has no LingerX folder");
  }
  if (
    !archiveStat?.isFile() ||
    archiveStat.isSymbolicLink() ||
    archiveStat.nlink !== 1
  ) {
    throw new UpdateVerificationError(
      "Staged Windows update archive is missing or invalid",
    );
  }

  const realStagingRoot = await realpathNative(
    expectedStagingRoot,
    fsOps,
  ).catch(() => {
    throw new UpdateVerificationError(
      "Windows update staging parent directory is missing or invalid",
    );
  });
  if (process.platform === "win32") {
    const grandParent = path.dirname(expectedStagingRoot);
    if (grandParent !== expectedStagingRoot) {
      try {
        const realGrandParent = await realpathNative(grandParent, fsOps);
        await assertCanonicalChildPath(
          expectedStagingRoot,
          realGrandParent,
          fsOps,
          "Windows update staging parent directory is missing or invalid",
          "win32",
        );
      } catch {
        throw new UpdateVerificationError(
          "Windows update staging parent directory is missing or invalid",
        );
      }
    }
  }
  let realWrapper: string;
  let realStagedApp: string;
  try {
    realWrapper = await assertCanonicalChildPath(
      wrapperDir,
      realStagingRoot,
      fsOps,
      "Staged Windows update wrapper directory is missing or a symbolic link",
      platform,
    );
    realStagedApp = await assertCanonicalChildPath(
      resolvedStagedApp,
      realWrapper,
      fsOps,
      "Update package has no LingerX folder",
      platform,
    );
    await assertCanonicalChildPath(
      resolvedArchive,
      realWrapper,
      fsOps,
      "Staged Windows update archive is missing or invalid",
      platform,
    );
  } catch (error) {
    throw error instanceof UpdateVerificationError
      ? error
      : new UpdateVerificationError(
          error instanceof Error ? error.message : String(error),
        );
  }
  return { realStagedApp };
}

export async function verifyStagedWindowsApp(
  appDir: string,
  options?: { readonly fs?: UnpatchedFsPromises },
): Promise<VerifiedStagedWindowsApp> {
  const fsOps = options?.fs ?? getUnpatchedFsPromises();
  const resourcesDir = path.join(appDir, "resources");
  const computerDir = path.join(resourcesDir, "computer");
  const launcherDir = path.join(resourcesDir, "launcher");
  const exePath = path.join(appDir, "LingerX.exe");
  const helperPath = path.join(computerDir, "linger-computer-daemon.exe");
  const launcherPath = path.join(launcherDir, "LingerX.exe");
  const appAsarPath = path.join(resourcesDir, "app.asar");
  const appUnpackedDir = path.join(resourcesDir, "app.asar.unpacked");
  const appSubDir = path.join(resourcesDir, "app");
  const [
    appStat,
    resStat,
    compStat,
    launcherDirStat,
    exeStat,
    helperStat,
    launcherStat,
    asarStat,
    unpackedStat,
    appSubDirStat,
  ] = await Promise.all([
    fsOps.lstat(appDir).catch(() => undefined),
    fsOps.lstat(resourcesDir).catch(() => undefined),
    fsOps.lstat(computerDir).catch(() => undefined),
    fsOps.lstat(launcherDir).catch(() => undefined),
    fsOps.lstat(exePath).catch(() => undefined),
    fsOps.lstat(helperPath).catch(() => undefined),
    fsOps.lstat(launcherPath).catch(() => undefined),
    fsOps.lstat(appAsarPath).catch(() => undefined),
    fsOps.lstat(appUnpackedDir).catch(() => undefined),
    fsOps.lstat(appSubDir).catch(() => undefined),
  ]);
  if (!appStat?.isDirectory() || appStat.isSymbolicLink())
    throw new UpdateError("Update package has no LingerX folder");
  if (
    !resStat?.isDirectory() ||
    resStat.isSymbolicLink() ||
    !compStat?.isDirectory() ||
    compStat.isSymbolicLink()
  )
    throw new UpdateError("Update package has an invalid helper directory");
  if (
    !exeStat?.isFile() ||
    exeStat.isSymbolicLink() ||
    exeStat.nlink !== 1 ||
    exeStat.size <= 0
  )
    throw new UpdateError("Update package has no LingerX.exe");
  if (
    !helperStat?.isFile() ||
    helperStat.isSymbolicLink() ||
    helperStat.nlink !== 1 ||
    helperStat.size <= 0
  )
    throw new UpdateError("Update package has no update helper");
  if (
    !launcherDirStat?.isDirectory() ||
    launcherDirStat.isSymbolicLink() ||
    !launcherStat?.isFile() ||
    launcherStat.isSymbolicLink() ||
    launcherStat.nlink !== 1 ||
    launcherStat.size <= 0
  )
    throw new UpdateError("Update package has no LingerX launcher");

  let appAsarSha256: string;
  let appUnpackedSha256: string | undefined;
  if (asarStat !== undefined) {
    if (
      !asarStat.isFile() ||
      asarStat.isSymbolicLink() ||
      asarStat.nlink !== 1 ||
      asarStat.size <= 0
    ) {
      throw new UpdateError("Update package has an invalid resources/app.asar");
    }
    const hashedAsar = await sha256RegularFileNoFollow(
      appAsarPath,
      undefined,
      fsOps,
    );
    appAsarSha256 = hashedAsar.sha256;
    if (unpackedStat !== undefined) {
      if (!unpackedStat.isDirectory() || unpackedStat.isSymbolicLink()) {
        throw new UpdateError(
          "Update package has an invalid resources/app.asar.unpacked directory",
        );
      }
      const unpackedTree = await computeBundleTreeManifest(
        appUnpackedDir,
        undefined,
        { allowInternalSymlinks: false, fs: fsOps },
      );
      appUnpackedSha256 = unpackedTree.treeDigest;
    }
  } else if (appSubDirStat !== undefined) {
    if (!appSubDirStat.isDirectory() || appSubDirStat.isSymbolicLink()) {
      throw new UpdateError(
        "Update package has an invalid resources/app directory",
      );
    }
    if (unpackedStat !== undefined) {
      throw new UpdateError(
        "Update package has unexpected resources/app.asar.unpacked without resources/app.asar",
      );
    }
    const appEntries = await fsOps.readdir(appSubDir).catch(() => undefined);
    if (!Array.isArray(appEntries) || appEntries.length === 0) {
      throw new UpdateError(
        "Update package has an empty resources/app directory",
      );
    }
    const appTree = await computeBundleTreeManifest(appSubDir, undefined, {
      allowInternalSymlinks: false,
      fs: fsOps,
    });
    appAsarSha256 = appTree.treeDigest;
  } else {
    throw new UpdateError("Update package has no resources/app.asar");
  }

  const [hashedHelper, hashedExe, hashedLauncher] = await Promise.all([
    sha256RegularFileNoFollow(helperPath, undefined, fsOps),
    sha256RegularFileNoFollow(exePath, undefined, fsOps),
    sha256RegularFileNoFollow(launcherPath, undefined, fsOps),
  ]);
  return {
    helperSha256: hashedHelper.sha256,
    exeSha256: hashedExe.sha256,
    launcherSha256: hashedLauncher.sha256,
    appAsarSha256,
    ...(appUnpackedSha256 !== undefined ? { appUnpackedSha256 } : {}),
  };
}

function mismatchMessageForRelPath(relPosix: string): string {
  if (relPosix === "LingerX.exe") {
    return "Staged Windows app executable does not match its verified checksum";
  }
  if (relPosix === "resources/launcher/LingerX.exe") {
    return "Staged Windows thin launcher does not match its verified checksum";
  }
  if (relPosix === "resources/launcher/linger-cli.exe") {
    return "Staged Windows CLI shim does not match its verified checksum";
  }
  if (relPosix === "resources/computer/linger-computer-daemon.exe") {
    return "Staged Windows update helper does not match its verified checksum";
  }
  if (relPosix === "resources/app.asar") {
    return "Staged Windows app archive does not match its verified checksum";
  }
  if (relPosix.startsWith("resources/app.asar.unpacked/")) {
    return "Staged Windows unpacked resources do not match their verified checksum";
  }
  return `Staged Windows update file does not match its verified archive checksum (${relPosix})`;
}

/**
 * Cryptographically binds the entire extracted Windows staged app tree to the
 * Ed25519-verified retained `.zip` archive via a single pinned file descriptor:
 * 1. Verifies staging root, wrapper dir, staged app dir, and archive path have
 *    no symlinks/junctions or path escapes.
 * 2. Pins `archivePath` on one open `fd`, verifies its size and SHA-256 against
 *    the Ed25519-verified `pkg`, and computes exact expected per-file SHA-256
 *    digests and directories directly from that same open `fd`.
 * 3. Validates structural Windows app requirements (`LingerX.exe`, daemon
 *    helper, `resources/app.asar` or `resources/app`).
 * 4. Walks the entire on-disk `stagedAppDir` via `original-fs` (rejecting any
 *    symlink/junction, hard link `nlink !== 1`, extra file/dir, missing file,
 *    or 1-byte mismatch) to prove a 1:1 bijection with the signed archive.
 */
export async function verifyStagedWindowsArchiveTree(
  options: VerifyStagedWindowsArchiveTreeOptions,
): Promise<VerifiedStagedWindowsApp> {
  const fsOps = options.fs ?? getUnpatchedFsPromises();
  const platform = options.platform ?? "win32";
  const { realStagedApp } = await verifyWindowsStagingConfinement({
    stagedAppDir: options.stagedAppDir,
    archivePath: options.archivePath,
    installDir: options.installDir,
    version: options.version,
    platform,
    fs: fsOps,
  });

  const expectedTree = await readVerifiedZipExpectedTree(
    options.archivePath,
    options.pkg,
    fsOps,
  );
  const verified = await verifyStagedWindowsApp(options.stagedAppDir, {
    fs: fsOps,
  });

  const filesToVerify: {
    readonly relPosix: string;
    readonly fullPath: string;
    readonly expected: ExpectedZipFileDigest;
  }[] = [];

  const walk = async (
    dir: string,
    realDir: string,
    relPrefix: string,
  ): Promise<void> => {
    const names = (await fsOps.readdir(dir)).sort();
    for (const name of names) {
      const fullPath = path.join(dir, name);
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
      const info = await fsOps.lstat(fullPath);
      if (info.isSymbolicLink()) {
        throw new UpdateVerificationError(
          `Staged Windows update contains a disallowed symbolic link (${relPosix})`,
        );
      }
      if (info.isDirectory()) {
        let childReal = path.resolve(fullPath);
        if (process.platform === "win32") {
          try {
            childReal = await assertCanonicalChildPath(
              fullPath,
              realDir,
              fsOps,
              `Staged Windows update contains a disallowed reparse point (${relPosix})`,
              "win32",
            );
          } catch (error) {
            throw error instanceof UpdateVerificationError
              ? error
              : new UpdateVerificationError(
                  `Staged Windows update contains a disallowed reparse point (${relPosix})`,
                );
          }
        }
        if (!expectedTree.dirs.has(relPosix)) {
          throw new UpdateVerificationError(
            `Staged Windows update contains an unexpected directory (${relPosix})`,
          );
        }
        await walk(fullPath, childReal, relPosix);
      } else if (info.isFile()) {
        if (info.nlink !== 1) {
          throw new UpdateVerificationError(
            `Staged Windows update contains a hard-linked file (${relPosix})`,
          );
        }
        const expected = expectedTree.files.get(relPosix);
        if (!expected) {
          throw new UpdateVerificationError(
            `Staged Windows update contains an unexpected file (${relPosix})`,
          );
        }
        filesToVerify.push({ relPosix, fullPath, expected });
      } else {
        throw new UpdateVerificationError(
          `Staged Windows update contains an unsupported file type (${relPosix})`,
        );
      }
    }
  };

  await walk(path.resolve(options.stagedAppDir), realStagedApp, "");

  if (filesToVerify.length !== expectedTree.files.size) {
    throw new UpdateVerificationError(
      "Staged Windows update is missing files from its signed archive",
    );
  }

  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= filesToVerify.length) return;
      const item = filesToVerify[idx]!;
      const hashed = await sha256RegularFileNoFollow(
        item.fullPath,
        undefined,
        fsOps,
      );
      if (
        hashed.size !== item.expected.size ||
        !sha256DigestsEqual(hashed.sha256, item.expected.sha256)
      ) {
        throw new UpdateVerificationError(
          mismatchMessageForRelPath(item.relPosix),
        );
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(HASH_CONCURRENCY, Math.max(1, filesToVerify.length)) },
      () => worker(),
    ),
  );

  // Cross-check core verified digests against the ZIP-derived file digests so
  // no race between verifyStagedWindowsApp and the full-tree walk can slip by.
  const expectedExe = expectedTree.files.get("LingerX.exe");
  const expectedHelper = expectedTree.files.get(
    "resources/computer/linger-computer-daemon.exe",
  );
  if (
    !expectedExe ||
    !sha256DigestsEqual(verified.exeSha256, expectedExe.sha256)
  ) {
    throw new UpdateVerificationError(
      "Staged Windows app executable does not match its verified checksum",
    );
  }
  if (
    !expectedHelper ||
    !sha256DigestsEqual(verified.helperSha256, expectedHelper.sha256)
  ) {
    throw new UpdateVerificationError(
      "Staged Windows update helper does not match its verified checksum",
    );
  }
  const expectedAsar = expectedTree.files.get("resources/app.asar");
  if (
    expectedAsar &&
    !sha256DigestsEqual(verified.appAsarSha256, expectedAsar.sha256)
  ) {
    throw new UpdateVerificationError(
      "Staged Windows app archive does not match its verified checksum",
    );
  }

  return verified;
}
