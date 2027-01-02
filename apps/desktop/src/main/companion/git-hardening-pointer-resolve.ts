import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs, { lstatSync, statSync, type BigIntStats } from "node:fs";
import * as fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  isAbsolutePlatformPath,
  isCaseInsensitivePlatform,
  isPathWithinRoot,
  isWindowsDeviceNamespacePath,
  normalizePlatformPath,
  stripWindowsExtendedPrefix,
} from "../local-models-storage.js";
import {
  isDisallowedWindowsWorkspaceRoot,
  normalizeWorkspacePath,
} from "../workspace-grants.js";
import { CONTROL_CHAR_RE } from "./git-hardening-config-parse.js";
import {
  isNotFoundCode,
  isUnsafeRegularFileStat,
  readStrictGitDirPointerAsync,
  type MetadataCheckResult,
} from "./git-hardening-metadata.js";
import {
  hasSensitiveDirectorySegment,
  hasWindowsAdsPath,
  isDisallowedPosixSystemPath,
  tryNativeRealpathSync,
} from "./workspace-path-guard.js";

const MAX_POINTER_PATH_CHARS = 4096;
const MAX_POINTER_PATH_SEGMENTS = 128;
const WINDOWS_DRIVE_ABS_RE = /^([A-Za-z]:)[\\/]+(.*)$/u;
const WINDOWS_UNC_ABS_RE = /^([\\/]{2}[^\\/]+[\\/][^\\/]+)(?:[\\/]+(.*))?$/u;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/u;
const WINDOWS_LEADING_SEP_RE = /^[\\/]/u;

export const SYMLINK_DOTDOT_POINTER_REJECT_REASON =
  "Refusing to run Git: pointer path traverses '..' across a symlink.";
export const MISSING_DOTDOT_POINTER_REJECT_REASON =
  "Refusing to run Git: pointer path traverses '..' across a missing segment.";

export type PointerPathResolveFailureKind =
  | "invalid"
  | "symlink_dotdot"
  | "missing_dotdot"
  | "not_found"
  | "not_directory"
  | "error";

export type PointerPathResolveResult =
  | {
      readonly ok: true;
      readonly resolvedReal: string;
      readonly exists: boolean;
      readonly traversedNonRootSymlink: boolean;
      readonly leafWasSymlink: boolean;
      readonly hasDotDot: boolean;
      readonly missingSegmentCount: number;
    }
  | {
      readonly ok: false;
      readonly kind: PointerPathResolveFailureKind;
      readonly traversedNonRootSymlink: boolean;
      readonly reason: string;
    };

export interface PointerPathResolveOptions {
  /**
   * When true, permits trailing segments strictly after the last `..` segment
   * to be missing on disk (for example, a pruned worktree's reverse `gitdir`
   * pointer). Missing, non-directory, or symlinked segments before or at any
   * `..` segment still fail closed immediately.
   */
  readonly allowMissingTail?: boolean;
}

interface ParsedPointerPath {
  readonly isAbsolute: boolean;
  readonly startDir: string;
  readonly rawSegs: readonly string[];
  readonly lastDotDotIndex: number;
  readonly requiresDir: boolean;
}

export function isDotDotCollapseRejection(
  result: Extract<PointerPathResolveResult, { readonly ok: false }>,
): boolean {
  return result.kind === "symlink_dotdot" || result.kind === "missing_dotdot";
}

function platformPath(platform: NodeJS.Platform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

function sameCanonPointerPath(
  left: string,
  right: string,
  platform: NodeJS.Platform,
): boolean {
  const normLeft = normalizeWorkspacePath(left, platform);
  const normRight = normalizeWorkspacePath(right, platform);
  return isCaseInsensitivePlatform(platform)
    ? normLeft.toLowerCase() === normRight.toLowerCase()
    : normLeft === normRight;
}

function isNotDirectoryError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOTDIR";
}

function failPointer(
  kind: PointerPathResolveFailureKind,
  reason: string,
  traversedNonRootSymlink: boolean,
): PointerPathResolveResult {
  return { ok: false, kind, traversedNonRootSymlink, reason };
}

function mapPointerFsError(
  error: unknown,
  notDirMsg: string,
  defaultMsg: string,
  traversedNonRootSymlink: boolean,
): PointerPathResolveResult {
  if (isNotDirectoryError(error)) {
    return failPointer("not_directory", notDirMsg, traversedNonRootSymlink);
  }
  return failPointer(
    isNotFoundCode(error) ? "not_found" : "error",
    defaultMsg,
    traversedNonRootSymlink,
  );
}

function buildMissingTailPointerResult(
  cur: string,
  rawSegs: readonly string[],
  missingTailStart: number,
  platform: NodeJS.Platform,
  traversedNonRootSymlink: boolean,
  hasDotDot: boolean,
): PointerPathResolveResult {
  const api = platformPath(platform);
  let nextCur = cur;
  let missingSegmentCount = 0;
  for (let j = missingTailStart; j < rawSegs.length; j += 1) {
    const seg = rawSegs[j]!;
    if (seg === ".") continue;
    missingSegmentCount += 1;
    nextCur = api.join(nextCur, seg);
  }
  return {
    ok: true,
    resolvedReal: normalizePlatformPath(nextCur, platform),
    exists: false,
    traversedNonRootSymlink,
    leafWasSymlink: false,
    hasDotDot,
    missingSegmentCount,
  };
}

function isFilesystemRoot(dirPath: string, platform: NodeJS.Platform): boolean {
  const api = platformPath(platform);
  const parsedRoot = api.parse(dirPath).root;
  return parsedRoot.length > 0 && dirPath === parsedRoot;
}

function isDarwinOsRootAliasCandidate(
  curDir: string,
  seg: string,
  rawSegs: readonly string[],
  segIndex: number,
  platform: NodeJS.Platform,
): boolean {
  if (platform === "win32") return false;
  if (platform !== "darwin" && process.platform !== "darwin") return false;
  if (!isFilesystemRoot(curDir, platform)) return false;
  let nextNonDot: string | undefined;
  for (let j = segIndex + 1; j < rawSegs.length; j += 1) {
    if (rawSegs[j] !== ".") {
      nextNonDot = rawSegs[j];
      break;
    }
  }
  if (nextNonDot === "..") return false;
  const lower = seg.toLowerCase();
  return lower === "var" || lower === "tmp";
}

function isVerifiedDarwinOsRootTarget(resolvedSeg: string): boolean {
  const lower = resolvedSeg.toLowerCase();
  return lower === "/private/var" || lower === "/private/tmp";
}

function parseRawPointerPath(
  baseDir: string,
  rawTarget: string,
  platform: NodeJS.Platform,
): ParsedPointerPath | PointerPathResolveResult {
  if (
    !rawTarget ||
    rawTarget.length > MAX_POINTER_PATH_CHARS ||
    CONTROL_CHAR_RE.test(rawTarget) ||
    rawTarget.includes("\uFFFD") ||
    hasWindowsAdsPath(rawTarget, platform) ||
    (platform === "win32" && isWindowsDeviceNamespacePath(rawTarget))
  ) {
    return failPointer(
      "invalid",
      "Refusing to run Git: pointer path is malformed.",
      false,
    );
  }

  let isAbsolute = false;
  let startDir: string;
  let rawSegs: string[];
  let hasTrailingSep: boolean;

  if (platform === "win32") {
    hasTrailingSep = /[\\/]$/u.test(rawTarget);
    if (isAbsolutePlatformPath(rawTarget, "win32")) {
      isAbsolute = true;
      const stripped = stripWindowsExtendedPrefix(rawTarget);
      const driveMatch = WINDOWS_DRIVE_ABS_RE.exec(stripped);
      if (driveMatch) {
        startDir = `${driveMatch[1]!}\\`;
        rawSegs = driveMatch[2]!.split(/[\\/]+/u).filter((s) => s.length > 0);
      } else {
        const uncMatch = WINDOWS_UNC_ABS_RE.exec(stripped);
        if (!uncMatch) {
          return failPointer(
            "invalid",
            "Refusing to run Git: pointer path has invalid Windows root.",
            false,
          );
        }
        startDir = `${uncMatch[1]!.replace(/\//gu, "\\")}\\`;
        rawSegs = (uncMatch[2] ?? "")
          .split(/[\\/]+/u)
          .filter((s) => s.length > 0);
      }
    } else {
      if (
        WINDOWS_DRIVE_PREFIX_RE.test(rawTarget) ||
        WINDOWS_LEADING_SEP_RE.test(rawTarget)
      ) {
        return failPointer(
          "invalid",
          "Refusing to run Git: drive-relative or root-relative Windows pointer path is not permitted.",
          false,
        );
      }
      startDir = normalizePlatformPath(baseDir, "win32");
      rawSegs = rawTarget.split(/[\\/]+/u).filter((s) => s.length > 0);
    }
  } else {
    hasTrailingSep = rawTarget.endsWith("/");
    if (rawTarget.startsWith("/")) {
      isAbsolute = true;
      startDir = "/";
      rawSegs = rawTarget
        .replace(/^\/+/u, "")
        .split("/")
        .filter((s) => s.length > 0);
    } else {
      startDir = normalizePlatformPath(baseDir, platform);
      rawSegs = rawTarget.split("/").filter((s) => s.length > 0);
    }
  }

  if (rawSegs.length > MAX_POINTER_PATH_SEGMENTS) {
    return failPointer(
      "invalid",
      "Refusing to run Git: pointer path exceeded safe segment depth limit.",
      false,
    );
  }

  let lastDotDotIndex = -1;
  for (let i = 0; i < rawSegs.length; i += 1) {
    if (rawSegs[i] === "..") lastDotDotIndex = i;
  }

  const lastSeg = rawSegs[rawSegs.length - 1];
  const requiresDir =
    hasTrailingSep ||
    rawSegs.length === 0 ||
    lastSeg === "." ||
    lastSeg === "..";

  return { isAbsolute, startDir, rawSegs, lastDotDotIndex, requiresDir };
}

/**
 * Resolves a Git pointer path (`gitdir:`, `commondir`, `alternates`,
 * `core.worktree`, worktree reverse `gitdir`) segment-by-segment without
 * lexical `path.resolve`/`path.normalize` collapsing.
 *
 * Mirrors OS kernel path resolution left-to-right and fails closed immediately
 * whenever a non-OS-root symlink (`symlink_dotdot`), missing segment
 * (`missing_dotdot`), or non-directory (`not_directory`) appears before a `..`
 * segment in either relative or absolute targets.
 */
export async function resolvePointerPathNoLexicalCollapseAsync(
  baseReal: string,
  rawTarget: string,
  platform: NodeJS.Platform = process.platform,
  options?: PointerPathResolveOptions,
): Promise<PointerPathResolveResult> {
  const parsed = parseRawPointerPath(baseReal, rawTarget, platform);
  if ("ok" in parsed) return parsed;

  const api = platformPath(platform);
  const hasDotDot = parsed.lastDotDotIndex !== -1;
  let cur = parsed.startDir;
  if (!parsed.isAbsolute) {
    try {
      const baseStat = await fsp.stat(cur, { bigint: true });
      if (!baseStat.isDirectory()) {
        return failPointer(
          "not_directory",
          "Refusing to run Git: pointer base path is not a directory.",
          false,
        );
      }
      cur = normalizePlatformPath(await fsp.realpath(cur), platform);
    } catch (error) {
      return mapPointerFsError(
        error,
        "Refusing to run Git: pointer base path traverses a non-directory.",
        "Refusing to run Git: pointer base directory cannot be resolved.",
        false,
      );
    }
  }

  let curIsDir = true;
  let traversedNonRootSymlink = false;
  let leafWasSymlink = false;
  let missingTailStart = -1;

  for (let i = 0; i < parsed.rawSegs.length; i += 1) {
    const seg = parsed.rawSegs[i]!;
    if (!curIsDir) {
      return failPointer(
        "not_directory",
        "Refusing to run Git: pointer path traverses through a non-directory.",
        traversedNonRootSymlink,
      );
    }
    if (seg === ".") continue;
    if (seg === "..") {
      cur = api.dirname(cur);
      curIsDir = true;
      leafWasSymlink = false;
      continue;
    }

    const next = api.join(cur, seg);
    let lst: BigIntStats;
    try {
      lst = await fsp.lstat(next, { bigint: true });
    } catch (error) {
      if (isNotFoundCode(error)) {
        if (i < parsed.lastDotDotIndex) {
          return failPointer(
            "missing_dotdot",
            MISSING_DOTDOT_POINTER_REJECT_REASON,
            traversedNonRootSymlink,
          );
        }
        if (options?.allowMissingTail && i > parsed.lastDotDotIndex) {
          missingTailStart = i;
          break;
        }
      }
      return mapPointerFsError(
        error,
        "Refusing to run Git: pointer path traverses through a non-directory.",
        isNotFoundCode(error)
          ? "Refusing to run Git: pointer path segment does not exist."
          : "Refusing to run Git: unable to inspect pointer path segment.",
        traversedNonRootSymlink,
      );
    }

    if (lst.isSymbolicLink()) {
      const isDotDotAfter = i < parsed.lastDotDotIndex;
      const isOsRootAlias = isDarwinOsRootAliasCandidate(
        cur,
        seg,
        parsed.rawSegs,
        i,
        platform,
      );
      if (isDotDotAfter && !isOsRootAlias) {
        return failPointer(
          "symlink_dotdot",
          SYMLINK_DOTDOT_POINTER_REJECT_REASON,
          true,
        );
      }
      if (!isOsRootAlias) {
        traversedNonRootSymlink = true;
      }

      let resolvedSeg: string;
      try {
        resolvedSeg = normalizePlatformPath(await fsp.realpath(next), platform);
      } catch (error) {
        return mapPointerFsError(
          error,
          "Refusing to run Git: pointer path symlink traverses a non-directory.",
          "Refusing to run Git: pointer path symlink target cannot be resolved.",
          traversedNonRootSymlink,
        );
      }

      if (isOsRootAlias && !isVerifiedDarwinOsRootTarget(resolvedSeg)) {
        traversedNonRootSymlink = true;
        if (isDotDotAfter) {
          return failPointer(
            "symlink_dotdot",
            SYMLINK_DOTDOT_POINTER_REJECT_REASON,
            true,
          );
        }
      }

      let targetStat: BigIntStats;
      try {
        targetStat = await fsp.stat(resolvedSeg, { bigint: true });
      } catch (error) {
        return mapPointerFsError(
          error,
          "Refusing to run Git: pointer path symlink target traverses a non-directory.",
          "Refusing to run Git: pointer path symlink target is inaccessible.",
          traversedNonRootSymlink,
        );
      }

      cur = resolvedSeg;
      curIsDir = targetStat.isDirectory();
      leafWasSymlink = i === parsed.rawSegs.length - 1;
      continue;
    }

    cur = next;
    curIsDir = lst.isDirectory();
    leafWasSymlink = false;
  }

  if (missingTailStart !== -1) {
    return buildMissingTailPointerResult(
      cur,
      parsed.rawSegs,
      missingTailStart,
      platform,
      traversedNonRootSymlink,
      hasDotDot,
    );
  }

  if (parsed.requiresDir && !curIsDir) {
    return failPointer(
      "not_directory",
      "Refusing to run Git: pointer path target is not a directory.",
      traversedNonRootSymlink,
    );
  }

  return {
    ok: true,
    resolvedReal: normalizePlatformPath(cur, platform),
    exists: true,
    traversedNonRootSymlink,
    leafWasSymlink,
    hasDotDot,
    missingSegmentCount: 0,
  };
}

/**
 * Synchronous companion to `resolvePointerPathNoLexicalCollapseAsync` for
 * pure-FS synchronous boundary lookups (`isRegisteredLinkedWorktreeSync`).
 */
export function resolvePointerPathNoLexicalCollapseSync(
  baseReal: string,
  rawTarget: string,
  platform: NodeJS.Platform = process.platform,
  options?: PointerPathResolveOptions,
): PointerPathResolveResult {
  const parsed = parseRawPointerPath(baseReal, rawTarget, platform);
  if ("ok" in parsed) return parsed;

  const api = platformPath(platform);
  const hasDotDot = parsed.lastDotDotIndex !== -1;
  let cur = parsed.startDir;
  if (!parsed.isAbsolute) {
    try {
      const baseStat = statSync(cur, { bigint: true });
      if (!baseStat.isDirectory()) {
        return failPointer(
          "not_directory",
          "Refusing to run Git: pointer base path is not a directory.",
          false,
        );
      }
      cur = normalizePlatformPath(fs.realpathSync.native(cur), platform);
    } catch (error) {
      return mapPointerFsError(
        error,
        "Refusing to run Git: pointer base path traverses a non-directory.",
        "Refusing to run Git: pointer base directory cannot be resolved.",
        false,
      );
    }
  }

  let curIsDir = true;
  let traversedNonRootSymlink = false;
  let leafWasSymlink = false;
  let missingTailStart = -1;

  for (let i = 0; i < parsed.rawSegs.length; i += 1) {
    const seg = parsed.rawSegs[i]!;
    if (!curIsDir) {
      return failPointer(
        "not_directory",
        "Refusing to run Git: pointer path traverses through a non-directory.",
        traversedNonRootSymlink,
      );
    }
    if (seg === ".") continue;
    if (seg === "..") {
      cur = api.dirname(cur);
      curIsDir = true;
      leafWasSymlink = false;
      continue;
    }

    const next = api.join(cur, seg);
    let lst: BigIntStats;
    try {
      lst = lstatSync(next, { bigint: true });
    } catch (error) {
      if (isNotFoundCode(error)) {
        if (i < parsed.lastDotDotIndex) {
          return failPointer(
            "missing_dotdot",
            MISSING_DOTDOT_POINTER_REJECT_REASON,
            traversedNonRootSymlink,
          );
        }
        if (options?.allowMissingTail && i > parsed.lastDotDotIndex) {
          missingTailStart = i;
          break;
        }
      }
      return mapPointerFsError(
        error,
        "Refusing to run Git: pointer path traverses through a non-directory.",
        isNotFoundCode(error)
          ? "Refusing to run Git: pointer path segment does not exist."
          : "Refusing to run Git: unable to inspect pointer path segment.",
        traversedNonRootSymlink,
      );
    }

    if (lst.isSymbolicLink()) {
      const isDotDotAfter = i < parsed.lastDotDotIndex;
      const isOsRootAlias = isDarwinOsRootAliasCandidate(
        cur,
        seg,
        parsed.rawSegs,
        i,
        platform,
      );
      if (isDotDotAfter && !isOsRootAlias) {
        return failPointer(
          "symlink_dotdot",
          SYMLINK_DOTDOT_POINTER_REJECT_REASON,
          true,
        );
      }
      if (!isOsRootAlias) {
        traversedNonRootSymlink = true;
      }

      let resolvedSeg: string;
      try {
        resolvedSeg = normalizePlatformPath(
          fs.realpathSync.native(next),
          platform,
        );
      } catch (error) {
        return mapPointerFsError(
          error,
          "Refusing to run Git: pointer path symlink traverses a non-directory.",
          "Refusing to run Git: pointer path symlink target cannot be resolved.",
          traversedNonRootSymlink,
        );
      }

      if (isOsRootAlias && !isVerifiedDarwinOsRootTarget(resolvedSeg)) {
        traversedNonRootSymlink = true;
        if (isDotDotAfter) {
          return failPointer(
            "symlink_dotdot",
            SYMLINK_DOTDOT_POINTER_REJECT_REASON,
            true,
          );
        }
      }

      let targetStat: BigIntStats;
      try {
        targetStat = statSync(resolvedSeg, { bigint: true });
      } catch (error) {
        return mapPointerFsError(
          error,
          "Refusing to run Git: pointer path symlink target traverses a non-directory.",
          "Refusing to run Git: pointer path symlink target is inaccessible.",
          traversedNonRootSymlink,
        );
      }

      cur = resolvedSeg;
      curIsDir = targetStat.isDirectory();
      leafWasSymlink = i === parsed.rawSegs.length - 1;
      continue;
    }

    cur = next;
    curIsDir = lst.isDirectory();
    leafWasSymlink = false;
  }

  if (missingTailStart !== -1) {
    return buildMissingTailPointerResult(
      cur,
      parsed.rawSegs,
      missingTailStart,
      platform,
      traversedNonRootSymlink,
      hasDotDot,
    );
  }

  if (parsed.requiresDir && !curIsDir) {
    return failPointer(
      "not_directory",
      "Refusing to run Git: pointer path target is not a directory.",
      traversedNonRootSymlink,
    );
  }

  return {
    ok: true,
    resolvedReal: normalizePlatformPath(cur, platform),
    exists: true,
    traversedNonRootSymlink,
    leafWasSymlink,
    hasDotDot,
    missingSegmentCount: 0,
  };
}

function sanitizeRepoWorktreeSlug(raw: string): string {
  const lowered = raw.trim().toLowerCase();
  let out = "";
  let lastDash = false;
  for (const ch of lowered) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) {
      out += ch;
      lastDash = false;
    } else if (!lastDash && out.length > 0) {
      out += "-";
      lastDash = true;
    }
    if (out.length >= 48) break;
  }
  return out.replace(/^-+|-+$/gu, "") || "repo";
}

const trustedWorktreesBaseStorage = new AsyncLocalStorage<string | undefined>();

/**
 * Binds an explicit, trusted in-memory worktrees state directory for the
 * duration of a repository boundary validation call (never derived from
 * untrusted repository files). Passing `undefined` explicitly clears any
 * enclosing context so unrelated nested checks cannot inherit a base dir.
 */
export function runWithTrustedWorktreesBase<T>(
  trustedWorktreesBase: string | undefined,
  fn: () => T,
): T {
  return trustedWorktreesBaseStorage.run(trustedWorktreesBase, fn);
}

export function isDisallowedAdminWorktreeTarget(
  targetRoot: string,
  platform: NodeJS.Platform,
): boolean {
  const trimmed = targetRoot.trim();
  if (
    !trimmed ||
    CONTROL_CHAR_RE.test(targetRoot) ||
    isDisallowedWindowsWorkspaceRoot(trimmed) ||
    hasWindowsAdsPath(trimmed, platform) ||
    hasSensitiveDirectorySegment(trimmed)
  ) {
    return true;
  }
  const rawTmpDir = os.tmpdir();
  const tmpReal = normalizeWorkspacePath(
    tryNativeRealpathSync(rawTmpDir),
    platform,
  );
  const allowedTempBasesLower = [
    tmpReal.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase(),
    rawTmpDir.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase(),
  ];
  const normalized = normalizeWorkspacePath(trimmed, platform);
  if (isDisallowedWindowsWorkspaceRoot(normalized)) return true;

  const api = platformPath(platform);
  const parsedRoot = api.parse(normalized).root;
  const canonicalRoot =
    parsedRoot.length > 1 ? parsedRoot.replace(/[\\/]+$/u, "") : parsedRoot;
  if (
    normalized === parsedRoot ||
    (canonicalRoot.length > 0 &&
      sameCanonPointerPath(normalized, canonicalRoot, platform))
  ) {
    return true;
  }

  const homeReal = normalizeWorkspacePath(
    tryNativeRealpathSync(os.homedir()),
    platform,
  );
  if (
    sameCanonPointerPath(normalized, homeReal, platform) ||
    sameCanonPointerPath(normalized, tmpReal, platform) ||
    hasSensitiveDirectorySegment(normalized)
  ) {
    return true;
  }
  return isDisallowedPosixSystemPath(normalized, allowedTempBasesLower);
}

async function resolveCanonicalTrustedWorktreesBase(
  rawBase: string | undefined,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  const trimmed = rawBase?.trim();
  if (!trimmed || !isAbsolutePlatformPath(trimmed, platform)) {
    return undefined;
  }
  try {
    const lst = await fsp.lstat(trimmed, { bigint: true });
    if (lst.isSymbolicLink() || !lst.isDirectory()) return undefined;
    const real = normalizePlatformPath(await fsp.realpath(trimmed), platform);
    return isDisallowedAdminWorktreeTarget(real, platform) ? undefined : real;
  } catch {
    return undefined;
  }
}

function isAllowedPrunableWorktreeRoot(
  commonDirReal: string,
  targetRoot: string,
  platform: NodeJS.Platform,
  trustedBaseReal: string | undefined,
): boolean {
  const api = platformPath(platform);
  const normCommon = normalizePlatformPath(commonDirReal, platform);
  const commonBase = api.basename(normCommon);
  const isDotGitCommon =
    (isCaseInsensitivePlatform(platform)
      ? commonBase.toLowerCase()
      : commonBase) === ".git";
  if (!isDotGitCommon) return false;

  const repoRootReal = normalizePlatformPath(api.dirname(normCommon), platform);
  if (
    isPathWithinRoot(repoRootReal, targetRoot, platform) &&
    !sameCanonPointerPath(repoRootReal, targetRoot, platform) &&
    !isPathWithinRoot(normCommon, targetRoot, platform)
  ) {
    return true;
  }

  // Only allow pruning a deleted managed worktree when anchored strictly under
  // the caller-supplied trusted in-memory worktrees base directory:
  // `<trustedBaseReal>/<repoSlug>-<sha256(repoRootReal)[0..8]>/<slug>`.
  if (!trustedBaseReal) return false;
  const containerDir = normalizePlatformPath(api.dirname(targetRoot), platform);
  if (
    !containerDir ||
    sameCanonPointerPath(containerDir, targetRoot, platform) ||
    isDisallowedAdminWorktreeTarget(containerDir, platform)
  ) {
    return false;
  }
  const containerParent = normalizePlatformPath(
    api.dirname(containerDir),
    platform,
  );
  if (
    !containerParent ||
    sameCanonPointerPath(containerParent, containerDir, platform) ||
    !sameCanonPointerPath(containerParent, trustedBaseReal, platform)
  ) {
    return false;
  }
  const repoSlug = sanitizeRepoWorktreeSlug(api.basename(repoRootReal));
  const repoHash = crypto
    .createHash("sha256")
    .update(repoRootReal, "utf8")
    .digest("hex")
    .slice(0, 8);
  const expectedContainerName = `${repoSlug}-${repoHash}`;
  const actualContainerName = api.basename(containerDir);
  return isCaseInsensitivePlatform(platform)
    ? actualContainerName.toLowerCase() === expectedContainerName.toLowerCase()
    : actualContainerName === expectedContainerName;
}

/**
 * Fail-closed validator for `.git/worktrees/<id>/gitdir` reverse pointers:
 * rejects all resolver failures (`missing_dotdot`, `symlink_dotdot`,
 * `not_directory`, `error`, `invalid`, `not_found`), symlink traversal,
 * non-`.git` targets, disallowed directories, outside missing paths, and
 * existing targets whose `gitdir:` does not resolve strictly to `adminReal`.
 */
export async function validateWorktreeAdminGitDirPointer(
  adminReal: string,
  commonDirReal: string,
  rawGitdir: string,
  platform: NodeJS.Platform,
  trustedWorktreesBase?: string,
): Promise<MetadataCheckResult> {
  const api = platformPath(platform);
  const resolved = await resolvePointerPathNoLexicalCollapseAsync(
    adminReal,
    rawGitdir,
    platform,
    { allowMissingTail: true },
  );
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason };
  }
  if (resolved.leafWasSymlink || resolved.traversedNonRootSymlink) {
    return {
      ok: false,
      reason:
        "Refusing to run Git: git worktree gitdir pointer must not traverse symlinks.",
    };
  }

  const targetDotGit = resolved.resolvedReal;
  const baseName = api.basename(targetDotGit);
  if (
    (isCaseInsensitivePlatform(platform)
      ? baseName.toLowerCase()
      : baseName) !== ".git"
  ) {
    return {
      ok: false,
      reason:
        "Refusing to run Git: git worktree gitdir pointer must target a .git file.",
    };
  }

  const targetRoot = normalizePlatformPath(api.dirname(targetDotGit), platform);
  if (isDisallowedAdminWorktreeTarget(targetRoot, platform)) {
    return {
      ok: false,
      reason:
        "Refusing to run Git: git worktree gitdir targets a disallowed directory.",
    };
  }

  if (!resolved.exists) {
    const effectiveTrustedBase =
      trustedWorktreesBase !== undefined
        ? trustedWorktreesBase
        : trustedWorktreesBaseStorage.getStore();
    const trustedBaseReal = await resolveCanonicalTrustedWorktreesBase(
      effectiveTrustedBase,
      platform,
    );
    if (
      resolved.hasDotDot ||
      resolved.missingSegmentCount > 2 ||
      !isAllowedPrunableWorktreeRoot(
        commonDirReal,
        targetRoot,
        platform,
        trustedBaseReal,
      )
    ) {
      return {
        ok: false,
        reason:
          "Refusing to run Git: git worktree gitdir points to a missing path outside verified repository boundaries.",
      };
    }
    return { ok: true };
  }

  let targetStat: BigIntStats;
  try {
    targetStat = await fsp.lstat(targetDotGit, { bigint: true });
  } catch {
    return {
      ok: false,
      reason:
        "Refusing to run Git: unable to inspect git worktree gitdir target.",
    };
  }
  if (targetStat.isSymbolicLink() || isUnsafeRegularFileStat(targetStat)) {
    return {
      ok: false,
      reason:
        "Refusing to run Git: git worktree gitdir target must be a regular single-link non-symlink file.",
    };
  }

  const backTarget = await readStrictGitDirPointerAsync(
    targetDotGit,
    MAX_POINTER_PATH_CHARS,
  );
  if (backTarget === undefined) {
    return {
      ok: false,
      reason:
        "Refusing to run Git: git worktree gitdir target is not a valid gitdir pointer file.",
    };
  }

  const backResolved = await resolvePointerPathNoLexicalCollapseAsync(
    targetRoot,
    backTarget,
    platform,
  );
  if (!backResolved.ok) {
    return { ok: false, reason: backResolved.reason };
  }
  if (backResolved.leafWasSymlink || backResolved.traversedNonRootSymlink) {
    return {
      ok: false,
      reason:
        "Refusing to run Git: git worktree gitdir back-pointer must not traverse symlinks.",
    };
  }
  if (!sameCanonPointerPath(backResolved.resolvedReal, adminReal, platform)) {
    return {
      ok: false,
      reason:
        "Refusing to run Git: git worktree gitdir target does not point back to this repository.",
    };
  }

  return { ok: true };
}
