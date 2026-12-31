import { constants as fsConstants, type BigIntStats } from "node:fs";
import { type FileHandle, lstat, open, realpath } from "node:fs/promises";
import path from "node:path";

import {
  isHardlinkedRegularFile,
  isValidOpenedRegularFileIdentity,
  isValidPreOpenRegularFileIdentity,
  validateBigIntFileSize,
} from "../companion/workspace-path-guard.js";
import { isPathWithinRoot } from "../local-models-storage.js";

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
  rootReal: string,
  relPath: string,
): Promise<{
  readonly fullPath: string;
  readonly mtimeMs: number;
  readonly size: number;
} | null> {
  try {
    const rootLstat = await lstat(rootReal, { bigint: true });
    if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) return null;
    const canonicalRoot = await realpath(rootReal);
    const fullCandidate = path.resolve(canonicalRoot, relPath);
    const segments = relativeSegmentsWithin(canonicalRoot, fullCandidate);
    if (!segments) return null;
    const verified = await verifyContainedSegments(canonicalRoot, segments);
    if (!verified) return null;
    const realTarget = await realpath(verified.canonicalFile);
    if (!isStrictWithinDir(canonicalRoot, realTarget)) return null;
    const sizeCheck = validateBigIntFileSize(verified.leafStat.size);
    if (!sizeCheck.ok) return null;
    return {
      fullPath: verified.canonicalFile,
      mtimeMs: Number(verified.leafStat.mtimeMs),
      size: sizeCheck.sizeBytes,
    };
  } catch {
    return null;
  }
}

/**
 * Opens a single-link regular file confined strictly inside `rootReal` without
 * following symlinks, verifying intermediate segments, `realpath` parent
 * containment, and 64-bit BigInt `dev`/`ino` identity both pre- and post-open.
 */
export async function withContainedRegularFile<T>(
  rootReal: string,
  filePath: string,
  read: (fh: FileHandle, size: number) => Promise<T>,
): Promise<T | null> {
  try {
    const rootLstat = await lstat(rootReal, { bigint: true });
    if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) return null;
    const canonicalRoot = await realpath(rootReal);
    const segments =
      relativeSegmentsWithin(canonicalRoot, filePath) ??
      relativeSegmentsWithin(rootReal, filePath);
    if (!segments) return null;
    const verified = await verifyContainedSegments(canonicalRoot, segments);
    if (!verified) return null;

    const parentDir = path.dirname(verified.canonicalFile);
    const parentRealBefore = await realpath(parentDir);
    if (!isPathWithinRoot(canonicalRoot, parentRealBefore, process.platform)) {
      return null;
    }
    const targetRealBefore = await realpath(verified.canonicalFile);
    if (!isStrictWithinDir(canonicalRoot, targetRealBefore)) {
      return null;
    }

    const preLinfo = await lstat(verified.canonicalFile, { bigint: true });
    if (
      isHardlinkedRegularFile(preLinfo) ||
      !isValidPreOpenRegularFileIdentity(preLinfo)
    ) {
      return null;
    }

    const fh = await open(verified.canonicalFile, nonBlockingReadOnlyFlags());
    try {
      const finfo = await fh.stat({ bigint: true });
      if (
        isHardlinkedRegularFile(finfo) ||
        !isValidOpenedRegularFileIdentity(preLinfo, finfo)
      ) {
        return null;
      }

      const verifiedAfter = await verifyContainedSegments(
        canonicalRoot,
        segments,
      );
      if (!verifiedAfter) return null;
      const parentRealAfter = await realpath(parentDir);
      if (!isPathWithinRoot(canonicalRoot, parentRealAfter, process.platform)) {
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
 * inside `rootReal`, failing closed on symlinks, hardlinks, or parent swaps.
 */
export async function readContainedFilePrefix(
  rootReal: string,
  filePath: string,
  maxBytes: number,
): Promise<Buffer | null> {
  return withContainedRegularFile(rootReal, filePath, async (fh, fileSize) => {
    const buf = Buffer.alloc(Math.min(maxBytes, fileSize));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  });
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
