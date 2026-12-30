import { constants as fsConstants } from "node:fs";
import { type FileHandle, lstat, open, realpath } from "node:fs/promises";
import path from "node:path";

import {
  isHardlinkedRegularFile,
  isValidOpenedRegularFileIdentity,
  isValidPreOpenRegularFileIdentity,
  validateBigIntFileSize,
} from "../companion/workspace-path-guard.js";

function nonBlockingReadOnlyFlags(): number {
  return (
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0) |
    (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0)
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
