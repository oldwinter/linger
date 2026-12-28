import { constants, type BigIntStats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { isNodeError } from "@linger/service-kit";
import {
  activeDirectoryLockScope,
  canonicalRealDirectory,
  canonicalRealFile,
  comparablePath,
  hasFileIdentity,
  UnsafeDirectoryError,
} from "./filesystem-lock.js";

/** Maximum bytes safe JSON readers will load from a regular Memory file. */
export const MAX_RECOVERABLE_JSON_BYTES = 16 * 1024 * 1024;

export const UNSAFE_MEMORY_OUTPUT_MESSAGE = "Unsafe Memory output path";
export const UNSAFE_MEMORY_READ_MESSAGE = "Unsafe Memory file path";

const READ_CHUNK_SIZE = 64 * 1024;

export interface ReadJsonFileOptions {
  readonly rootDir?: string;
  readonly maxBytes?: number;
}

export interface SafeParentResult {
  readonly canonicalDir: string;
  readonly leafName: string;
}

export interface SafeReadResult {
  readonly canonicalDir: string;
  readonly leafName: string;
  readonly bytes: Buffer;
}

function createErrnoUnsafeError(
  message: string,
  code: string,
): NodeJS.ErrnoException {
  return Object.assign(new UnsafeDirectoryError(message), { code });
}

function createFileTooLargeError(maxBytes: number): NodeJS.ErrnoException {
  return createErrnoUnsafeError(
    `Memory file exceeds maximum allowed size (${maxBytes} bytes)`,
    "EFBIG",
  );
}

function normalizeMaxBytes(maxBytes: number | undefined): number {
  const limit = maxBytes ?? MAX_RECOVERABLE_JSON_BYTES;
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError(`Invalid maxBytes limit: ${String(maxBytes)}`);
  }
  return limit;
}

function splitRelativeParts(
  rootDir: string,
  filePath: string,
): string[] | undefined {
  if (rootDir.trim() === "" || filePath.trim() === "") return undefined;
  const resolvedRoot = path.resolve(rootDir);
  const resolvedFile = path.resolve(filePath);
  const relative = path.relative(resolvedRoot, resolvedFile);
  if (!relative || relative === "." || path.isAbsolute(relative)) {
    return undefined;
  }
  const parts = relative.split(path.sep);
  if (parts.some((part) => !part || part === "." || part === "..")) {
    return undefined;
  }
  return parts;
}

export async function ensureSubdirectories(
  rootParent: string,
  segments: readonly string[],
  createParents: boolean,
  message: string,
): Promise<string> {
  let parent = rootParent;
  for (const part of segments) {
    const next = path.join(parent, part);
    if (createParents) {
      try {
        await fs.mkdir(next);
      } catch (error) {
        if (!isNodeError(error, "EEXIST")) throw error;
      }
    }
    parent = await canonicalRealDirectory(next, message, parent);
  }
  return parent;
}

export async function resolveSafeParentWithinRoot(
  rootDir: string,
  filePath: string,
  createParents: boolean,
  message: string,
  knownCanonicalRoot?: string,
): Promise<SafeParentResult> {
  let parts = splitRelativeParts(rootDir, filePath);
  if (!parts && knownCanonicalRoot) {
    parts = splitRelativeParts(knownCanonicalRoot, filePath);
  }
  if (!parts) {
    throw new UnsafeDirectoryError(message);
  }
  if (createParents && !knownCanonicalRoot) {
    await fs.mkdir(rootDir, { recursive: true });
  }
  // The configured root may be an alias. No link is allowed below it.
  const rootParent = knownCanonicalRoot ?? (await fs.realpath(rootDir));
  if (!knownCanonicalRoot) {
    const rootStat = await fs.lstat(rootParent, { bigint: true });
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw new UnsafeDirectoryError(message);
    }
  }
  const canonicalDir = await ensureSubdirectories(
    rootParent,
    parts.slice(0, -1),
    createParents,
    message,
  );
  return { canonicalDir, leafName: parts.at(-1)! };
}

async function resolveSafeParentWithoutRoot(
  filePath: string,
  createParents: boolean,
  message: string,
): Promise<SafeParentResult> {
  if (filePath.trim() === "") {
    throw new UnsafeDirectoryError(message);
  }
  const resolvedFile = path.resolve(filePath);
  const leafName = path.basename(resolvedFile);
  if (!leafName || leafName === "." || leafName === "..") {
    throw new UnsafeDirectoryError(message);
  }
  const targetDir = path.dirname(resolvedFile);
  const missingSegments: string[] = [];
  let current = targetDir;
  let missingError: unknown;
  for (;;) {
    try {
      await fs.lstat(current, { bigint: true });
      break;
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) {
        throw error;
      }
      missingError ??= error;
      const parentDir = path.dirname(current);
      if (parentDir === current) {
        throw error;
      }
      missingSegments.push(path.basename(current));
      current = parentDir;
    }
  }
  let parent = await canonicalRealDirectory(current, message);
  if (missingSegments.length > 0) {
    if (!createParents) {
      throw missingError;
    }
    parent = await ensureSubdirectories(
      parent,
      missingSegments.reverse(),
      true,
      message,
    );
  }
  return { canonicalDir: parent, leafName };
}

export async function resolveSafeParentForOperation(
  filePath: string,
  options: {
    readonly rootDir?: string;
    readonly createParents: boolean;
    readonly message: string;
  },
): Promise<SafeParentResult> {
  if (options.rootDir !== undefined) {
    return resolveSafeParentWithinRoot(
      options.rootDir,
      filePath,
      options.createParents,
      options.message,
    );
  }
  const lockScope = activeDirectoryLockScope();
  if (lockScope) {
    return resolveSafeParentWithinRoot(
      lockScope.directory,
      filePath,
      options.createParents,
      options.message,
      lockScope.canonicalDirectory,
    );
  }
  return resolveSafeParentWithoutRoot(
    filePath,
    options.createParents,
    options.message,
  );
}

/**
 * Verifies an optional target leaf inside an already-verified canonical
 * directory is either absent or a non-symlink regular file staying in that
 * directory. Tolerates concurrent atomic replacement of regular files.
 */
export async function verifyLeafTargetForWrite(
  canonicalDir: string,
  leafName: string,
  message: string,
): Promise<string> {
  if (!leafName || leafName === "." || leafName === "..") {
    throw new UnsafeDirectoryError(message);
  }
  const leaf = path.join(canonicalDir, leafName);
  let linkStat: BigIntStats;
  try {
    linkStat = await fs.lstat(leaf, { bigint: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return leaf;
    }
    throw error;
  }
  if (linkStat.isSymbolicLink()) {
    throw new UnsafeDirectoryError(message);
  }
  if (linkStat.isDirectory()) {
    throw createErrnoUnsafeError(`${message}: path is a directory`, "EISDIR");
  }
  if (!linkStat.isFile()) {
    throw new UnsafeDirectoryError(`${message}: not a regular file`);
  }
  try {
    // Some Windows reparse points report isSymbolicLink=false.
    await fs.readlink(leaf);
    throw new UnsafeDirectoryError(message);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return leaf;
    }
    const nonLinkError =
      isNodeError(error, "EINVAL") ||
      (process.platform === "win32" &&
        (isNodeError(error, "UNKNOWN") || isNodeError(error, "ENOTSUP")));
    if (!nonLinkError) throw error;
  }
  let canonicalLeaf: string;
  try {
    canonicalLeaf = await fs.realpath(leaf);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return leaf;
    }
    throw error;
  }
  if (
    comparablePath(path.resolve(path.dirname(canonicalLeaf))) !==
    comparablePath(path.resolve(canonicalDir))
  ) {
    throw new UnsafeDirectoryError(message);
  }
  const canonicalName = path.basename(canonicalLeaf);
  const allowDarwinCaseFold =
    process.platform === "darwin" &&
    canonicalName.toLowerCase() === leafName.toLowerCase();
  if (
    !allowDarwinCaseFold &&
    comparablePath(canonicalName) !== comparablePath(leafName)
  ) {
    throw new UnsafeDirectoryError(message);
  }
  return leaf;
}

export async function readHandleBounded(
  handle: FileHandle,
  maxBytes: number,
  sizeHint: bigint,
): Promise<Buffer> {
  const cap = maxBytes + 1;
  const hinted =
    sizeHint > 0n && sizeHint < BigInt(READ_CHUNK_SIZE)
      ? Math.min(cap, Number(sizeHint) + 1)
      : Math.min(cap, READ_CHUNK_SIZE);
  const chunkSize = Math.max(1, hinted);
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  while (totalBytes < cap) {
    const toRead = Math.min(chunkSize, cap - totalBytes);
    const buffer = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await handle.read(buffer, 0, toRead, totalBytes);
    if (bytesRead === 0) break;
    totalBytes += bytesRead;
    if (totalBytes > maxBytes) {
      throw createFileTooLargeError(maxBytes);
    }
    chunks.push(bytesRead === toRead ? buffer : buffer.subarray(0, bytesRead));
  }
  if (totalBytes === 0) return Buffer.alloc(0);
  return Buffer.concat(chunks, totalBytes);
}

export async function readSafeRegularFileBytes(
  filePath: string,
  options?: ReadJsonFileOptions,
): Promise<SafeReadResult> {
  const maxBytes = normalizeMaxBytes(options?.maxBytes);
  const { canonicalDir, leafName } = await resolveSafeParentForOperation(
    filePath,
    {
      rootDir: options?.rootDir,
      createParents: false,
      message: UNSAFE_MEMORY_READ_MESSAGE,
    },
  );
  if (!leafName || leafName === "." || leafName === "..") {
    throw new UnsafeDirectoryError(UNSAFE_MEMORY_READ_MESSAGE);
  }
  const leaf = path.join(canonicalDir, leafName);
  const linkStat = await fs.lstat(leaf, { bigint: true });
  if (linkStat.isSymbolicLink()) {
    throw new UnsafeDirectoryError(UNSAFE_MEMORY_READ_MESSAGE);
  }
  if (linkStat.isDirectory()) {
    throw createErrnoUnsafeError(
      `${UNSAFE_MEMORY_READ_MESSAGE}: path is a directory`,
      "EISDIR",
    );
  }
  if (!linkStat.isFile()) {
    throw new UnsafeDirectoryError(
      `${UNSAFE_MEMORY_READ_MESSAGE}: not a regular file`,
    );
  }
  const canonical = await canonicalRealFile(
    leaf,
    UNSAFE_MEMORY_READ_MESSAGE,
    canonicalDir,
  );
  if (canonical.stat.size > BigInt(maxBytes)) {
    throw createFileTooLargeError(maxBytes);
  }

  let handle: FileHandle;
  try {
    handle = await fs.open(
      canonical.path,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if (isNodeError(error, "ELOOP") || isNodeError(error, "ENXIO")) {
      throw new UnsafeDirectoryError(UNSAFE_MEMORY_READ_MESSAGE);
    }
    throw error;
  }

  try {
    const openStat = await handle.stat({ bigint: true });
    if (openStat.isDirectory()) {
      throw createErrnoUnsafeError(
        `${UNSAFE_MEMORY_READ_MESSAGE}: path is a directory`,
        "EISDIR",
      );
    }
    const preHasId = hasFileIdentity(canonical.stat);
    const openHasId = hasFileIdentity(openStat);
    if (
      !openStat.isFile() ||
      preHasId !== openHasId ||
      (preHasId &&
        openHasId &&
        (openStat.dev !== canonical.stat.dev ||
          openStat.ino !== canonical.stat.ino))
    ) {
      throw new UnsafeDirectoryError(UNSAFE_MEMORY_READ_MESSAGE);
    }
    if (openStat.size > BigInt(maxBytes)) {
      throw createFileTooLargeError(maxBytes);
    }
    const bytes = await readHandleBounded(handle, maxBytes, openStat.size);
    return { canonicalDir, leafName, bytes };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
