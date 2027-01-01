import { constants as fsConstants, type BigIntStats } from "node:fs";
import {
  type FileHandle,
  lstat,
  open,
  readlink,
  realpath,
} from "node:fs/promises";
import path from "node:path";

import {
  isHardlinkedRegularFile,
  isValidOpenedRegularFileIdentity,
  isValidPreOpenRegularFileIdentity,
  validateBigIntFileSize,
} from "../companion/workspace-path-guard.js";
import {
  isPathWithinRoot,
  normalizePlatformPath,
} from "../local-models-storage.js";

export interface ContainedSubdirAnchor {
  readonly baseReal: string;
  readonly baseDev: bigint;
  readonly baseIno: bigint;
  readonly relSegments: readonly string[];
  readonly rootReal: string;
  readonly rootDev: bigint;
  readonly rootIno: bigint;
}

export interface WithContainedRegularFileOptions {
  readonly platform?: NodeJS.Platform;
  readonly readlink?: (filePath: string) => Promise<string>;
}

/**
 * Reports whether two `ContainedSubdirAnchor` values pin the exact same
 * canonical base directory, relative path segments, and target directory inode.
 */
export function sameContainedSubdirAnchor(
  a: ContainedSubdirAnchor | undefined,
  b: ContainedSubdirAnchor | undefined,
): boolean {
  return Boolean(
    a &&
    b &&
    a.baseReal === b.baseReal &&
    a.baseDev === b.baseDev &&
    a.baseIno === b.baseIno &&
    a.rootReal === b.rootReal &&
    a.rootDev === b.rootDev &&
    a.rootIno === b.rootIno &&
    a.relSegments.length === b.relSegments.length &&
    a.relSegments.every((seg, idx) => seg === b.relSegments[idx]),
  );
}

/**
 * Canonicalizes `baseDir` (preserving OS-level symlinks such as macOS
 * `/var -> /private/var` on `baseDir`) and walks `relSegments` downward via
 * `lstat`, rejecting any symlink or non-directory segment and pinning the
 * verified `(dev, ino)` of both `baseDir` and the resulting subdirectory.
 */
export async function resolveContainedSubdir(
  baseDir: string,
  relSegments: readonly string[],
): Promise<ContainedSubdirAnchor | null> {
  if (!baseDir || relSegments.length === 0) return null;
  try {
    const baseReal = normalizePlatformPath(
      await realpath(baseDir),
      process.platform,
    );
    const baseStat = await lstat(baseReal, { bigint: true });
    const baseIno = BigInt.asUintN(64, baseStat.ino);
    if (
      baseStat.isSymbolicLink() ||
      !baseStat.isDirectory() ||
      baseStat.dev < 0n ||
      baseIno === 0n
    ) {
      return null;
    }

    let cursor = baseReal;
    let lastStat: BigIntStats | null = null;
    for (const seg of relSegments) {
      if (!seg || seg === "." || seg === ".." || /[\\/\0]/u.test(seg)) {
        return null;
      }
      cursor = path.join(cursor, seg);
      const info = await lstat(cursor, { bigint: true });
      if (info.isSymbolicLink() || !info.isDirectory()) return null;
      lastStat = info;
    }
    if (!lastStat) return null;
    const expectedRoot = normalizePlatformPath(cursor, process.platform);
    const canonicalRoot = normalizePlatformPath(
      await realpath(cursor),
      process.platform,
    );
    const rootIno = BigInt.asUintN(64, lastStat.ino);
    if (
      canonicalRoot !== expectedRoot ||
      !isStrictWithinDir(baseReal, canonicalRoot) ||
      lastStat.dev < 0n ||
      rootIno === 0n
    ) {
      return null;
    }
    return {
      baseReal,
      baseDev: baseStat.dev,
      baseIno,
      relSegments: [...relSegments],
      rootReal: canonicalRoot,
      rootDev: lastStat.dev,
      rootIno,
    };
  } catch {
    return null;
  }
}

async function verifyContainedRoot(
  rootOrAnchor: string | ContainedSubdirAnchor,
): Promise<string | null> {
  if (typeof rootOrAnchor === "string") {
    const expectedRoot = normalizePlatformPath(rootOrAnchor, process.platform);
    const rootLstat = await lstat(expectedRoot, { bigint: true });
    if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) return null;
    const canonicalRoot = normalizePlatformPath(
      await realpath(expectedRoot),
      process.platform,
    );
    if (canonicalRoot !== expectedRoot) return null;
    return canonicalRoot;
  }

  const expectedBase = normalizePlatformPath(
    rootOrAnchor.baseReal,
    process.platform,
  );
  const baseStat = await lstat(expectedBase, { bigint: true });
  if (
    baseStat.isSymbolicLink() ||
    !baseStat.isDirectory() ||
    baseStat.dev !== rootOrAnchor.baseDev ||
    BigInt.asUintN(64, baseStat.ino) !== rootOrAnchor.baseIno
  ) {
    return null;
  }
  const currentBaseReal = normalizePlatformPath(
    await realpath(expectedBase),
    process.platform,
  );
  if (currentBaseReal !== expectedBase) return null;

  let cursor = expectedBase;
  let lastStat: BigIntStats | null = null;
  for (const seg of rootOrAnchor.relSegments) {
    if (!seg || seg === "." || seg === ".." || /[\\/\0]/u.test(seg)) {
      return null;
    }
    cursor = path.join(cursor, seg);
    const info = await lstat(cursor, { bigint: true });
    if (info.isSymbolicLink() || !info.isDirectory()) return null;
    lastStat = info;
  }
  const expectedRoot = normalizePlatformPath(
    rootOrAnchor.rootReal,
    process.platform,
  );
  if (
    !lastStat ||
    normalizePlatformPath(cursor, process.platform) !== expectedRoot ||
    lastStat.dev !== rootOrAnchor.rootDev ||
    BigInt.asUintN(64, lastStat.ino) !== rootOrAnchor.rootIno
  ) {
    return null;
  }
  const currentRootReal = normalizePlatformPath(
    await realpath(cursor),
    process.platform,
  );
  if (currentRootReal !== expectedRoot) return null;
  return expectedRoot;
}

function nonBlockingReadOnlyFlags(): number {
  return (
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0) |
    (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0)
  );
}

function isStrictWithinDir(
  realBaseDir: string,
  candidatePath: string,
): boolean {
  if (!isPathWithinRoot(realBaseDir, candidatePath, process.platform)) {
    return false;
  }
  const rel = path.relative(realBaseDir, candidatePath);
  return (
    rel.length > 0 &&
    rel !== "." &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

function relativeSegmentsWithin(
  baseDir: string,
  targetPath: string,
): readonly string[] | null {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!isPathWithinRoot(resolvedBase, resolvedTarget, process.platform)) {
    return null;
  }
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (
    !rel ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return null;
  }
  const segments = rel.split(/[\\/]/u).filter((seg) => seg.length > 0);
  if (
    segments.length === 0 ||
    segments.some((seg) => seg === "." || seg === "..")
  ) {
    return null;
  }
  return segments;
}

async function verifyContainedSegments(
  canonicalRoot: string,
  segments: readonly string[],
): Promise<{
  readonly canonicalFile: string;
  readonly leafStat: BigIntStats;
} | null> {
  let cursor = canonicalRoot;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg === "." || seg === "..") return null;
    cursor = path.join(cursor, seg);
    const info = await lstat(cursor, { bigint: true }).catch(() => null);
    if (!info || info.isSymbolicLink()) return null;
    if (i < segments.length - 1) {
      if (!info.isDirectory()) return null;
    } else {
      if (
        isHardlinkedRegularFile(info) ||
        !isValidPreOpenRegularFileIdentity(info)
      ) {
        return null;
      }
      return { canonicalFile: cursor, leafStat: info };
    }
  }
  return null;
}

/**
 * Validates every path segment from `rootReal` to `relPath` with `lstat`
 * (rejecting symlinks and hardlinks) and confirms `realpath` stays strictly
 * inside canonical `rootReal`.
 */
export async function inspectContainedRegularFileStat(
  rootOrAnchor: string | ContainedSubdirAnchor,
  relPath: string,
): Promise<{
  readonly fullPath: string;
  readonly mtimeMs: number;
  readonly size: number;
} | null> {
  try {
    const canonicalRoot = await verifyContainedRoot(rootOrAnchor);
    if (!canonicalRoot) return null;
    const fullCandidate = path.resolve(canonicalRoot, relPath);
    const segments = relativeSegmentsWithin(canonicalRoot, fullCandidate);
    if (!segments) return null;
    const verified = await verifyContainedSegments(canonicalRoot, segments);
    if (!verified) return null;
    const expectedFile = normalizePlatformPath(
      verified.canonicalFile,
      process.platform,
    );
    const realTarget = normalizePlatformPath(
      await realpath(expectedFile),
      process.platform,
    );
    if (
      realTarget !== expectedFile ||
      !isStrictWithinDir(canonicalRoot, realTarget)
    ) {
      return null;
    }
    const sizeCheck = validateBigIntFileSize(verified.leafStat.size);
    if (!sizeCheck.ok) return null;
    return {
      fullPath: expectedFile,
      mtimeMs: Number(verified.leafStat.mtimeMs),
      size: sizeCheck.sizeBytes,
    };
  } catch {
    return null;
  }
}

/**
 * Opens a single-link regular file confined strictly inside `rootOrAnchor`
 * without following symlinks, verifying anchor/ancestor segments, strict
 * canonical root parity, `realpath` parent containment, 64-bit BigInt
 * `dev`/`ino` identity both pre- and post-open, and Linux `/proc/self/fd`
 * dentry parity.
 */
export async function withContainedRegularFile<T>(
  rootOrAnchor: string | ContainedSubdirAnchor,
  filePath: string,
  read: (fh: FileHandle, size: number) => Promise<T>,
  options?: WithContainedRegularFileOptions,
): Promise<T | null> {
  try {
    const canonicalRoot = await verifyContainedRoot(rootOrAnchor);
    if (!canonicalRoot) return null;
    const segments = relativeSegmentsWithin(canonicalRoot, filePath);
    if (!segments) return null;
    const verified = await verifyContainedSegments(canonicalRoot, segments);
    if (!verified) return null;

    const expectedFile = normalizePlatformPath(
      verified.canonicalFile,
      process.platform,
    );
    const parentDir = normalizePlatformPath(
      path.dirname(expectedFile),
      process.platform,
    );
    const parentRealBefore = normalizePlatformPath(
      await realpath(parentDir),
      process.platform,
    );
    if (
      parentRealBefore !== parentDir ||
      !isPathWithinRoot(canonicalRoot, parentRealBefore, process.platform)
    ) {
      return null;
    }
    const targetRealBefore = normalizePlatformPath(
      await realpath(expectedFile),
      process.platform,
    );
    if (
      targetRealBefore !== expectedFile ||
      !isStrictWithinDir(canonicalRoot, targetRealBefore)
    ) {
      return null;
    }

    const preLinfo = await lstat(expectedFile, { bigint: true });
    if (
      isHardlinkedRegularFile(preLinfo) ||
      !isValidPreOpenRegularFileIdentity(preLinfo) ||
      !isValidOpenedRegularFileIdentity(verified.leafStat, preLinfo)
    ) {
      return null;
    }

    const fh = await open(expectedFile, nonBlockingReadOnlyFlags());
    try {
      const finfo = await fh.stat({ bigint: true });
      if (
        isHardlinkedRegularFile(finfo) ||
        !isValidOpenedRegularFileIdentity(preLinfo, finfo)
      ) {
        return null;
      }

      const targetPlatform = options?.platform ?? process.platform;
      if (targetPlatform === "linux") {
        const readlinkFn = options?.readlink ?? readlink;
        const fdLink = await readlinkFn(`/proc/self/fd/${String(fh.fd)}`).catch(
          () => null,
        );
        if (!fdLink || fdLink.endsWith(" (deleted)")) return null;
        const normFdLink = normalizePlatformPath(fdLink, "linux");
        if (
          normFdLink !== expectedFile ||
          !isStrictWithinDir(canonicalRoot, normFdLink)
        ) {
          return null;
        }
      }

      const canonicalRootAfter = await verifyContainedRoot(rootOrAnchor);
      if (!canonicalRootAfter || canonicalRootAfter !== canonicalRoot) {
        return null;
      }
      const verifiedAfter = await verifyContainedSegments(
        canonicalRoot,
        segments,
      );
      if (!verifiedAfter) return null;
      const parentRealAfter = normalizePlatformPath(
        await realpath(parentDir),
        process.platform,
      );
      if (
        parentRealAfter !== parentDir ||
        !isPathWithinRoot(canonicalRoot, parentRealAfter, process.platform)
      ) {
        return null;
      }
      const targetRealAfter = normalizePlatformPath(
        await realpath(expectedFile),
        process.platform,
      );
      if (
        targetRealAfter !== expectedFile ||
        !isStrictWithinDir(canonicalRoot, targetRealAfter)
      ) {
        return null;
      }
      if (
        isHardlinkedRegularFile(verifiedAfter.leafStat) ||
        !isValidOpenedRegularFileIdentity(verifiedAfter.leafStat, finfo)
      ) {
        return null;
      }

      const sizeCheck = validateBigIntFileSize(finfo.size);
      if (!sizeCheck.ok) return null;
      return await read(fh, sizeCheck.sizeBytes);
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/**
 * Reads up to `maxBytes` from the start of a regular file strictly confined
 * inside `rootOrAnchor`, failing closed on symlinks, hardlinks, or ancestor swaps.
 */
export async function readContainedFilePrefix(
  rootOrAnchor: string | ContainedSubdirAnchor,
  filePath: string,
  maxBytes: number,
): Promise<Buffer | null> {
  return withContainedRegularFile(
    rootOrAnchor,
    filePath,
    async (fh, fileSize) => {
      const buf = Buffer.alloc(Math.min(maxBytes, fileSize));
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return buf.subarray(0, bytesRead);
    },
  );
}

/**
 * Opens a single-link regular file non-blockingly without following symlinks,
 * verifying 64-bit BigInt `dev`/`ino` and `nlink` identity pre- and post-open.
 */
export async function withRegularFile<T>(
  fullPath: string,
  read: (fh: FileHandle, size: number) => Promise<T>,
): Promise<T | null> {
  try {
    const linfo = await lstat(fullPath, { bigint: true });
    if (
      isHardlinkedRegularFile(linfo) ||
      !isValidPreOpenRegularFileIdentity(linfo)
    ) {
      return null;
    }
    const fh = await open(fullPath, nonBlockingReadOnlyFlags());
    try {
      const finfo = await fh.stat({ bigint: true });
      if (!isValidOpenedRegularFileIdentity(linfo, finfo)) {
        return null;
      }
      const sizeCheck = validateBigIntFileSize(finfo.size);
      if (!sizeCheck.ok) return null;
      return await read(fh, sizeCheck.sizeBytes);
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/**
 * Reads a bounded UTF-8 regular git metadata/ref file while rejecting symlinks,
 * hardlinks, FIFOs, TOCTOU swaps, and oversized payloads.
 */
export async function readBoundedRegularFileUtf8(
  fullPath: string,
  maxBytes: number,
): Promise<string | null> {
  const linfo = await lstat(fullPath, { bigint: true }).catch(() => null);
  if (!linfo) return null;
  if (linfo.isSymbolicLink()) {
    throw new Error("Unexpected symlink while reading git ref file");
  }
  if (!linfo.isFile()) return null;
  if (
    isHardlinkedRegularFile(linfo) ||
    !isValidPreOpenRegularFileIdentity(linfo)
  ) {
    throw new Error("Hardlinked or invalid git ref file is not allowed");
  }
  const maxBytesBig = BigInt(maxBytes);
  if (linfo.size > maxBytesBig) {
    throw new Error("Git ref file exceeds maximum allowed size");
  }
  const fh = await open(fullPath, nonBlockingReadOnlyFlags());
  try {
    const finfo = await fh.stat({ bigint: true });
    if (!isValidOpenedRegularFileIdentity(linfo, finfo)) {
      throw new Error("Git ref file changed during read");
    }
    if (finfo.size > maxBytesBig) {
      throw new Error("Git ref file exceeds maximum allowed size");
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(maxBytes + 1, 64 * 1024);
    for (;;) {
      const remaining = maxBytes + 1 - total;
      const buf = Buffer.alloc(Math.min(chunkSize, remaining));
      const { bytesRead } = await fh.read(buf, 0, buf.length, total);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error("Git ref file exceeds maximum allowed size");
      }
      chunks.push(buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    await fh.close();
  }
}

/**
 * Checks whether a relative path inside `realBaseDir` resolves inside that base
 * to a bounded, single-link, non-symlink regular file.
 */
export async function hasContainedRegularFile(
  realBaseDir: string,
  relName: string,
  maxBytes: number,
  isPathWithinDir: (base: string, target: string) => boolean,
): Promise<boolean> {
  const fullPath = path.resolve(realBaseDir, relName);
  if (!isPathWithinDir(realBaseDir, fullPath)) return false;
  const realTarget = await realpath(fullPath).catch(() => null);
  if (!realTarget || !isPathWithinDir(realBaseDir, realTarget)) return false;
  const linfo = await lstat(realTarget, { bigint: true }).catch(() => null);
  return Boolean(
    linfo &&
    !isHardlinkedRegularFile(linfo) &&
    isValidPreOpenRegularFileIdentity(linfo) &&
    linfo.size <= BigInt(maxBytes),
  );
}
