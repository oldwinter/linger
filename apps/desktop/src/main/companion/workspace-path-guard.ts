import fs, { type BigIntStats } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import {
  isPathWithinRoot,
  normalizePlatformPath,
} from "../local-models-storage.js";
import {
  isHardlinkedRegularFile,
  isValidOpenedRegularFileIdentity,
  isValidPreOpenRegularFileIdentity,
  openConfinedRegularFileAsync,
  openConfinedRegularFileSync,
  readConfinedRegularFileAsync,
  validateBigIntFileSize,
  validateOpenedRegularFileIdentity,
  validateOpenedRegularFileStat,
  validatePreOpenRegularFileIdentity,
  type ConfinedFileReadData,
  type OpenConfinedRegularFileAsyncOptions,
  type OpenConfinedRegularFileSyncOptions,
  type OpenedConfinedRegularFileAsync,
  type OpenedConfinedRegularFileSync,
  type ReadConfinedRegularFileOptions,
  type RegularFileIdentity,
  type RegularFileIdentityBigIntStat,
  type RegularFileLinkStat,
  type WorkspaceInspectError,
} from "./confined-file-io.js";
import {
  canonicalizeSegmentForSecurityCheck,
  hasGitInternalSegment,
  hasProtectedHomeSubpathSegment,
  hasSensitiveDirectorySegment,
  hasWindowsAdsPath,
  hasWindowsReservedDeviceSegment,
  HOME_EXACT_PROTECTED_CONTAINERS,
  HOME_SENSITIVE_SUBPATHS,
  isDisallowedPosixSystemPath,
  isProtectedWindowsUserProfileSubpath,
  isSensitiveFilePath,
  isSensitiveWorkspaceDirPath,
  isSensitiveWorkspaceFilePath,
  isWindowsReservedDeviceSegment,
  matchesAnySubpathSegmentPattern,
  SENSITIVE_EXACT_NAMES,
  splitCanonicalSecuritySegmentsLower,
} from "./workspace-sensitive-paths.js";

export {
  canonicalizeSegmentForSecurityCheck,
  hasGitInternalSegment,
  hasProtectedHomeSubpathSegment,
  hasSensitiveDirectorySegment,
  hasWindowsAdsPath,
  hasWindowsReservedDeviceSegment,
  HOME_EXACT_PROTECTED_CONTAINERS,
  HOME_SENSITIVE_SUBPATHS,
  isDisallowedPosixSystemPath,
  isHardlinkedRegularFile,
  isProtectedWindowsUserProfileSubpath,
  isSensitiveFilePath,
  isSensitiveWorkspaceDirPath,
  isSensitiveWorkspaceFilePath,
  isValidOpenedRegularFileIdentity,
  isValidPreOpenRegularFileIdentity,
  isWindowsReservedDeviceSegment,
  matchesAnySubpathSegmentPattern,
  openConfinedRegularFileAsync,
  openConfinedRegularFileSync,
  readConfinedRegularFileAsync,
  SENSITIVE_EXACT_NAMES,
  splitCanonicalSecuritySegmentsLower,
  validateBigIntFileSize,
  validateOpenedRegularFileIdentity,
  validateOpenedRegularFileStat,
  validatePreOpenRegularFileIdentity,
  type ConfinedFileReadData,
  type OpenConfinedRegularFileAsyncOptions,
  type OpenConfinedRegularFileSyncOptions,
  type OpenedConfinedRegularFileAsync,
  type OpenedConfinedRegularFileSync,
  type ReadConfinedRegularFileOptions,
  type RegularFileIdentity,
  type RegularFileIdentityBigIntStat,
  type RegularFileLinkStat,
  type WorkspaceInspectError,
};

export interface ConfinedWorkspaceTarget {
  readonly ok: true;
  readonly rootReal: string;
  readonly relPath: string;
  readonly relFromRoot: string;
  readonly absPath: string;
  readonly realPath: string;
  readonly targetIdentity?: RegularFileIdentity;
}

export function tryNativeRealpathSync(targetPath: string): string {
  try {
    return fs.realpathSync.native(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function normalizeWorkspaceRelPath(
  rawPath: string | null | undefined,
): { readonly ok: true; readonly relPath: string } | WorkspaceInspectError {
  const input = rawPath ?? "";
  if (input === "" || input === ".") {
    return { ok: true, relPath: "" };
  }
  // Reject control characters, backslashes, and colons (NTFS ADS streams,
  // drive letters, and Git pathspec magic) across all segments.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f\\:]/u.test(input)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_PATH",
      message: "Workspace path contains disallowed characters.",
    };
  }
  if (/^\s|\s$/u.test(input)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_PATH",
      message: "Workspace path cannot have leading or trailing whitespace.",
    };
  }
  if (input.startsWith("/")) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_PATH",
      message: "Workspace path must be relative.",
    };
  }
  const parts = input.split("/").filter((seg) => seg.length > 0);
  for (const seg of parts) {
    if (seg === "." || seg === "..") {
      return {
        ok: false,
        status: 400,
        code: "INVALID_PATH",
        message: "Path traversal segments are not permitted.",
      };
    }
    if (/^\s|[\s.]$/u.test(seg)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_PATH",
        message:
          "Workspace path segments cannot have leading whitespace or end with a dot or whitespace.",
      };
    }
    const canonicalSeg = canonicalizeSegmentForSecurityCheck(seg);
    if (canonicalSeg === "" || canonicalSeg === "." || canonicalSeg === "..") {
      return {
        ok: false,
        status: 400,
        code: "INVALID_PATH",
        message: "Path traversal segments are not permitted.",
      };
    }
    if (canonicalSeg.toLowerCase() === ".git") {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_PATH",
        message: "Git internal metadata cannot be accessed directly.",
      };
    }
    if (isWindowsReservedDeviceSegment(canonicalSeg)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_PATH",
        message: "Workspace path contains a reserved Windows device name.",
      };
    }
  }
  return { ok: true, relPath: parts.join("/") };
}

function mapRealpathError(error: unknown): WorkspaceInspectError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") {
    return {
      ok: false,
      status: 404,
      code: "NOT_FOUND",
      message: "Target path was not found in workspace.",
    };
  }
  return {
    ok: false,
    status: 403,
    code: "PATH_OUTSIDE_WORKSPACE",
    message: "Unable to verify target path confinement.",
  };
}

function finalizeConfinedTarget(
  canonicalRoot: string,
  normRelPath: string,
  absPath: string,
  rawRealPath: string,
  targetStat: BigIntStats,
): ConfinedWorkspaceTarget | WorkspaceInspectError {
  const realPath = normalizePlatformPath(rawRealPath, process.platform);
  if (!isPathWithinRoot(canonicalRoot, realPath, process.platform)) {
    return {
      ok: false,
      status: 403,
      code: "PATH_OUTSIDE_WORKSPACE",
      message: "Symlink resolves outside the workspace root.",
    };
  }
  const relFromRoot = path
    .relative(canonicalRoot, realPath)
    .split(path.sep)
    .join("/");
  if (hasGitInternalSegment(relFromRoot)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      message: "Git internal metadata cannot be accessed directly.",
    };
  }
  if (targetStat.isSymbolicLink()) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      message: "Unexpected symlink swap while resolving workspace target.",
    };
  }
  if (isHardlinkedRegularFile(targetStat)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      message: "Hardlinked files cannot be inspected.",
    };
  }
  const targetIdentity =
    targetStat.isFile() && isValidPreOpenRegularFileIdentity(targetStat)
      ? { dev: targetStat.dev, ino: BigInt.asUintN(64, targetStat.ino) }
      : undefined;
  return {
    ok: true,
    rootReal: canonicalRoot,
    relPath: normRelPath,
    relFromRoot,
    absPath,
    realPath,
    ...(targetIdentity ? { targetIdentity } : {}),
  };
}

export function resolveConfinedTarget(
  rootReal: string,
  rawRelPath: string | null | undefined,
): ConfinedWorkspaceTarget | WorkspaceInspectError {
  const norm = normalizeWorkspaceRelPath(rawRelPath);
  if (!norm.ok) return norm;
  let canonicalRoot: string;
  try {
    canonicalRoot = normalizePlatformPath(
      fs.realpathSync.native(rootReal),
      process.platform,
    );
  } catch (error) {
    return mapRealpathError(error);
  }
  const absPath =
    norm.relPath === ""
      ? canonicalRoot
      : path.join(canonicalRoot, norm.relPath);
  if (
    !isPathWithinRoot(canonicalRoot, path.resolve(absPath), process.platform)
  ) {
    return {
      ok: false,
      status: 403,
      code: "PATH_OUTSIDE_WORKSPACE",
      message: "Target path resolves outside the workspace root.",
    };
  }
  let rawRealPath: string;
  let targetStat: BigIntStats;
  try {
    rawRealPath = fs.realpathSync.native(absPath);
    targetStat = fs.lstatSync(rawRealPath, { bigint: true });
  } catch (error) {
    return mapRealpathError(error);
  }
  return finalizeConfinedTarget(
    canonicalRoot,
    norm.relPath,
    absPath,
    rawRealPath,
    targetStat,
  );
}

export async function resolveConfinedTargetAsync(
  rootReal: string,
  rawRelPath: string | null | undefined,
): Promise<ConfinedWorkspaceTarget | WorkspaceInspectError> {
  const norm = normalizeWorkspaceRelPath(rawRelPath);
  if (!norm.ok) return norm;
  let canonicalRoot: string;
  try {
    canonicalRoot = normalizePlatformPath(
      await fsp.realpath(rootReal),
      process.platform,
    );
  } catch (error) {
    return mapRealpathError(error);
  }
  const absPath =
    norm.relPath === ""
      ? canonicalRoot
      : path.join(canonicalRoot, norm.relPath);
  if (
    !isPathWithinRoot(canonicalRoot, path.resolve(absPath), process.platform)
  ) {
    return {
      ok: false,
      status: 403,
      code: "PATH_OUTSIDE_WORKSPACE",
      message: "Target path resolves outside the workspace root.",
    };
  }
  let rawRealPath: string;
  let targetStat: BigIntStats;
  try {
    rawRealPath = await fsp.realpath(absPath);
    targetStat = await fsp.lstat(rawRealPath, { bigint: true });
  } catch (error) {
    return mapRealpathError(error);
  }
  return finalizeConfinedTarget(
    canonicalRoot,
    norm.relPath,
    absPath,
    rawRealPath,
    targetStat,
  );
}

/**
 * Reports whether a working-tree path appearing in a git diff is unsafe to
 * expose (invalid relative path, hardlinked regular file, escaping or sensitive
 * symlink target, or unreadable metadata). Missing paths (deleted files) return
 * false so ordinary deletion diffs remain visible.
 */
export async function isUnsafeWorkingTreeDiffTargetAsync(
  rootReal: string,
  relPath: string,
): Promise<boolean> {
  const norm = normalizeWorkspaceRelPath(relPath);
  if (!norm.ok) return true;
  if (!norm.relPath) return true;
  const candidateAbs = path.join(rootReal, norm.relPath);
  let lst: BigIntStats;
  try {
    lst = await fsp.lstat(candidateAbs, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    return true;
  }
  if (isHardlinkedRegularFile(lst)) return true;
  const confined = await resolveConfinedTargetAsync(rootReal, norm.relPath);
  if (
    !confined.ok ||
    isSensitiveWorkspaceFilePath(
      rootReal,
      confined.relFromRoot,
      confined.realPath,
    )
  ) {
    return true;
  }
  return false;
}
