import { constants as fsConstants } from "node:fs";
import { copyFile, lstat, mkdir, rm } from "node:fs/promises";
import path from "node:path";

import {
  STAGED_PREFIX,
  normalizeCleanupPath,
  stagedWindowsArchivePath,
  verifySignedManifestForStagedUpdate,
  verifyStagedWindowsArchiveTree,
  type StagedUpdate,
  type VerifiedStagedWindowsApp,
} from "./staged-update-store.js";
import { UpdateError, UpdateVerificationError } from "./update-download.js";
import { isValidVersion, type UpdatePackage } from "./update-manifest.js";
import {
  SHA256_HEX_RE,
  fsRetryPlatform,
  renameSwapEntry,
  sha256DigestsEqual,
} from "./updater-staged-bundle.js";
import {
  computeWindowsStagedCriticalSha256,
  computeWindowsStagedDigests,
} from "./windows-staged-digest.js";

function isExdev(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "EXDEV";
}

/**
 * Re-verifies a staged Windows archive update immediately before spawning the
 * apply helper: version, stored checksums, Ed25519 signed manifest, FD-pinned
 * ZIP-to-tree 1:1 bijection + staging confinement, digest parity, and
 * Authenticode signature parity.
 */
export async function verifyStagedWindowsArchiveBeforeApply(options: {
  readonly staged: Extract<StagedUpdate, { readonly mode: "windows-archive" }>;
  readonly platform: string;
  readonly arch: string;
  readonly publicKey: string;
  readonly verifyWindowsAppSignature: (stagedTarget: string) => Promise<void>;
}): Promise<VerifiedStagedWindowsApp> {
  const { staged } = options;
  if (!isValidVersion(staged.version)) {
    throw new UpdateVerificationError(
      "Staged Windows update version is invalid",
    );
  }
  if (
    !SHA256_HEX_RE.test(staged.helperSha256) ||
    !SHA256_HEX_RE.test(staged.exeSha256) ||
    !SHA256_HEX_RE.test(staged.appAsarSha256) ||
    (staged.appUnpackedSha256 !== undefined &&
      !SHA256_HEX_RE.test(staged.appUnpackedSha256))
  ) {
    throw new UpdateVerificationError(
      "Staged Windows update metadata is missing verified checksums",
    );
  }
  if (
    !verifySignedManifestForStagedUpdate({
      signedManifest: staged.signedManifest,
      mode: "windows-archive",
      version: staged.version,
      pkg: staged.pkg,
      platform: options.platform,
      arch: options.arch,
      publicKey: options.publicKey,
      compat: {
        ...(staged.requiresCleanRestart !== undefined
          ? { requiresCleanRestart: staged.requiresCleanRestart }
          : {}),
        ...(staged.minCompatibleBridgeProtocol !== undefined
          ? {
              minCompatibleBridgeProtocol: staged.minCompatibleBridgeProtocol,
            }
          : {}),
        ...(staged.minCompatibleBackendVersion !== undefined
          ? {
              minCompatibleBackendVersion: staged.minCompatibleBackendVersion,
            }
          : {}),
      },
    })
  ) {
    throw new UpdateVerificationError(
      "Staged Windows update failed signed manifest verification",
    );
  }
  const verified = await verifyStagedWindowsArchiveTree({
    stagedAppDir: staged.path,
    archivePath: staged.archivePath,
    installDir: staged.installDir,
    version: staged.version,
    pkg: staged.pkg,
    platform: options.platform,
  });
  if (!sha256DigestsEqual(verified.helperSha256, staged.helperSha256)) {
    throw new UpdateVerificationError(
      "Staged Windows update helper does not match its verified checksum",
    );
  }
  if (!sha256DigestsEqual(verified.exeSha256, staged.exeSha256)) {
    throw new UpdateVerificationError(
      "Staged Windows app executable does not match its verified checksum",
    );
  }
  if (
    staged.launcherSha256 !== undefined &&
    !sha256DigestsEqual(verified.launcherSha256, staged.launcherSha256)
  ) {
    throw new UpdateVerificationError(
      "Staged Windows thin launcher does not match its verified checksum",
    );
  }
  if (!sha256DigestsEqual(verified.appAsarSha256, staged.appAsarSha256)) {
    throw new UpdateVerificationError(
      "Staged Windows app archive does not match its verified checksum",
    );
  }
  if (staged.appUnpackedSha256 !== undefined) {
    if (
      !verified.appUnpackedSha256 ||
      !sha256DigestsEqual(verified.appUnpackedSha256, staged.appUnpackedSha256)
    ) {
      throw new UpdateVerificationError(
        "Staged Windows unpacked resources do not match their verified checksum",
      );
    }
  } else if (verified.appUnpackedSha256 !== undefined) {
    throw new UpdateVerificationError(
      "Staged Windows unpacked resources do not match their verified checksum",
    );
  }
  if (staged.criticalSha256 !== undefined) {
    const currentCritical = await computeWindowsStagedCriticalSha256(
      staged.path,
    );
    if (!sha256DigestsEqual(currentCritical, staged.criticalSha256)) {
      throw new UpdateVerificationError(
        "Staged Windows critical boot files do not match their verified checksum",
      );
    }
  }
  await options.verifyWindowsAppSignature(staged.path);
  return verified;
}

/**
 * Unpacks a Windows portable ZIP beside `installDir`, retaining the verified
 * `archive.zip` inside `.LingerX-update-<version>` and validating full
 * ZIP-to-tree bijection, parallel tree/critical digests, and Authenticode
 * signature parity (covering `LingerX.exe`, `resources/launcher/LingerX.exe`,
 * and `resources/computer/linger-computer-daemon.exe`) before returning.
 */
export async function stageWindowsArchiveUpdate(options: {
  readonly archive: string;
  readonly version: string;
  readonly pkg: UpdatePackage;
  readonly installDir: string;
  readonly platform: string;
  readonly keepSourceArchive?: boolean;
  readonly trackPath: (target: string) => void;
  readonly discardStage: (stagedDir: string) => Promise<void>;
  readonly extractArchive: (archive: string, appDir: string) => Promise<void>;
  readonly verifyWindowsAppSignature: (stagedTarget: string) => Promise<void>;
}): Promise<
  {
    readonly path: string;
    readonly archivePath: string;
    readonly treeSha256: string;
    readonly criticalSha256: string;
  } & VerifiedStagedWindowsApp
> {
  const { archive, version, pkg, installDir, platform } = options;
  const parent = path.dirname(installDir);
  const parentStat = await lstat(parent).catch(() => undefined);
  if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new UpdateVerificationError(
      "Windows update staging parent directory is missing or invalid",
    );
  }
  const stagedParent = path.join(parent, `${STAGED_PREFIX}${version}`);
  options.trackPath(stagedParent);
  const app = path.join(stagedParent, "Linger");
  const retainedArchive = stagedWindowsArchivePath(app);
  const sameAsRetained =
    normalizeCleanupPath(platform, archive) ===
    normalizeCleanupPath(platform, retainedArchive);
  if (sameAsRetained) {
    // Re-extracting from a retained archive already inside stagedParent:
    // remove only the prior extracted app folder while preserving archive.zip.
    await options.discardStage(app);
  } else {
    await options.discardStage(stagedParent);
    await mkdir(stagedParent, { recursive: true, mode: 0o700 });
  }
  try {
    const stagedInfo = await lstat(stagedParent);
    if (stagedInfo.isSymbolicLink() || !stagedInfo.isDirectory()) {
      throw new UpdateVerificationError(
        "Staged Windows update wrapper directory is missing or a symbolic link",
      );
    }
    if (!sameAsRetained) {
      if (options.keepSourceArchive) {
        await copyFile(archive, retainedArchive, fsConstants.COPYFILE_EXCL);
      } else {
        try {
          await renameSwapEntry(archive, retainedArchive, {
            platform: fsRetryPlatform(platform),
          });
        } catch (error) {
          if (!isExdev(error)) throw error;
          await copyFile(archive, retainedArchive, fsConstants.COPYFILE_EXCL);
        }
      }
    }
    await options.extractArchive(retainedArchive, app);
    const verified = await verifyStagedWindowsArchiveTree({
      stagedAppDir: app,
      archivePath: retainedArchive,
      installDir,
      version,
      pkg,
      platform,
    });
    const digests = await computeWindowsStagedDigests(app);
    await options.verifyWindowsAppSignature(app);
    return {
      path: app,
      archivePath: retainedArchive,
      treeSha256: digests.treeSha256,
      criticalSha256: digests.criticalSha256,
      ...verified,
    };
  } catch (error) {
    if (sameAsRetained) {
      await rm(app, { recursive: true, force: true }).catch(() => undefined);
    } else {
      await options.discardStage(stagedParent);
    }
    throw error instanceof UpdateError
      ? error
      : new UpdateError(`Couldn't unpack the update: ${String(error)}`, {
          cause: error,
        });
  }
}
