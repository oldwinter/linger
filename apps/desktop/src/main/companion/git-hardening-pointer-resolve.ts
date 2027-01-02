import fs, { lstatSync, statSync, type BigIntStats } from "node:fs";
import * as fsp from "node:fs/promises";
import path from "node:path";

import {
  isAbsolutePlatformPath,
  isWindowsDeviceNamespacePath,
  normalizePlatformPath,
  stripWindowsExtendedPrefix,
} from "../local-models-storage.js";
import { CONTROL_CHAR_RE } from "./git-hardening-config-parse.js";
import { isNotFoundCode } from "./git-hardening-metadata.js";
import { hasWindowsAdsPath } from "./workspace-path-guard.js";

const MAX_POINTER_PATH_CHARS = 4096;
const WINDOWS_DRIVE_ABS_RE = /^([A-Za-z]:)[\\/]+(.*)$/u;
const WINDOWS_UNC_ABS_RE = /^([\\/]{2}[^\\/]+[\\/][^\\/]+)(?:[\\/]+(.*))?$/u;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/u;
const WINDOWS_LEADING_SEP_RE = /^[\\/]/u;

export const SYMLINK_DOTDOT_POINTER_REJECT_REASON =
  "Refusing to run Git: pointer path traverses '..' across a symlink.";

export type PointerPathResolveFailureKind =
  | "invalid"
  | "symlink_dotdot"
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
   * pointer). Missing or symlinked segments before or at any `..` segment
   * still fail closed immediately.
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

function platformPath(platform: NodeJS.Platform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

function failPointer(
  kind: PointerPathResolveFailureKind,
  reason: string,
  traversedNonRootSymlink: boolean,
): PointerPathResolveResult {
  return { ok: false, kind, traversedNonRootSymlink, reason };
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
 * (before dereferencing or touching external target metadata) whenever any
 * non-OS-root symlink appears before a `..` segment in either relative or
 * absolute targets.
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
      return failPointer(
        isNotFoundCode(error) ? "not_found" : "error",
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
    if (seg === ".") {
      if (!curIsDir) {
        return failPointer(
          "not_directory",
          "Refusing to run Git: pointer path traverses through a non-directory.",
          traversedNonRootSymlink,
        );
      }
      continue;
    }
    if (seg === "..") {
      if (!curIsDir) {
        return failPointer(
          "not_directory",
          "Refusing to run Git: pointer path traverses through a non-directory.",
          traversedNonRootSymlink,
        );
      }
      cur = api.dirname(cur);
      curIsDir = true;
      leafWasSymlink = false;
      continue;
    }
    if (!curIsDir) {
      return failPointer(
        "not_directory",
        "Refusing to run Git: pointer path traverses through a non-directory.",
        traversedNonRootSymlink,
      );
    }

    const next = api.join(cur, seg);
    let lst: BigIntStats;
    try {
      lst = await fsp.lstat(next, { bigint: true });
    } catch (error) {
      if (isNotFoundCode(error)) {
        if (options?.allowMissingTail && i > parsed.lastDotDotIndex) {
          missingTailStart = i;
          break;
        }
        return failPointer(
          "not_found",
          "Refusing to run Git: pointer path segment does not exist.",
          traversedNonRootSymlink,
        );
      }
      return failPointer(
        "error",
        "Refusing to run Git: unable to inspect pointer path segment.",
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
        return failPointer(
          isNotFoundCode(error) ? "not_found" : "error",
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
        return failPointer(
          isNotFoundCode(error) ? "not_found" : "error",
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
    for (let j = missingTailStart; j < parsed.rawSegs.length; j += 1) {
      const seg = parsed.rawSegs[j]!;
      if (seg === ".") continue;
      cur = api.join(cur, seg);
    }
    return {
      ok: true,
      resolvedReal: normalizePlatformPath(cur, platform),
      exists: false,
      traversedNonRootSymlink,
      leafWasSymlink: false,
    };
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
      return failPointer(
        isNotFoundCode(error) ? "not_found" : "error",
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
    if (seg === ".") {
      if (!curIsDir) {
        return failPointer(
          "not_directory",
          "Refusing to run Git: pointer path traverses through a non-directory.",
          traversedNonRootSymlink,
        );
      }
      continue;
    }
    if (seg === "..") {
      if (!curIsDir) {
        return failPointer(
          "not_directory",
          "Refusing to run Git: pointer path traverses through a non-directory.",
          traversedNonRootSymlink,
        );
      }
      cur = api.dirname(cur);
      curIsDir = true;
      leafWasSymlink = false;
      continue;
    }
    if (!curIsDir) {
      return failPointer(
        "not_directory",
        "Refusing to run Git: pointer path traverses through a non-directory.",
        traversedNonRootSymlink,
      );
    }

    const next = api.join(cur, seg);
    let lst: BigIntStats;
    try {
      lst = lstatSync(next, { bigint: true });
    } catch (error) {
      if (isNotFoundCode(error)) {
        if (options?.allowMissingTail && i > parsed.lastDotDotIndex) {
          missingTailStart = i;
          break;
        }
        return failPointer(
          "not_found",
          "Refusing to run Git: pointer path segment does not exist.",
          traversedNonRootSymlink,
        );
      }
      return failPointer(
        "error",
        "Refusing to run Git: unable to inspect pointer path segment.",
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
        return failPointer(
          isNotFoundCode(error) ? "not_found" : "error",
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
        return failPointer(
          isNotFoundCode(error) ? "not_found" : "error",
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
    for (let j = missingTailStart; j < parsed.rawSegs.length; j += 1) {
      const seg = parsed.rawSegs[j]!;
      if (seg === ".") continue;
      cur = api.join(cur, seg);
    }
    return {
      ok: true,
      resolvedReal: normalizePlatformPath(cur, platform),
      exists: false,
      traversedNonRootSymlink,
      leafWasSymlink: false,
    };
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
  };
}
