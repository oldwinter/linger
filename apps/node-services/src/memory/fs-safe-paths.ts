import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { isNodeError, sleep } from "@linger/service-kit";
import {
  pinParentDirSync,
  verifyLinuxFdConfinementSync,
  verifyParentConfinementSync,
} from "../confined-path-pin.js";
import {
  activeDirectoryLockScope,
  assertNoAlternateDataStream,
  assertSingleLinkRegularFile,
  canonicalRealDirectory,
  canonicalRealFile,
  comparablePath,
  hasFileIdentity,
  hasUnsafeAlternateDataStream,
  isNonLinkReadlinkError,
  sameFileIdentity,
  UnsafeDirectoryError,
} from "./filesystem-lock.js";

export { sameFileIdentity };

/** Maximum bytes safe JSON readers/writers allow by default for state files. */
export const MAX_RECOVERABLE_JSON_BYTES = 16 * 1024 * 1024;

/** Maximum bytes allowed for multi-session daily/weekly/sessionly collection bundles. */
export const MAX_COLLECTION_JSON_BYTES = 128 * 1024 * 1024;

export const UNSAFE_MEMORY_OUTPUT_MESSAGE = "Unsafe Memory output path";
export const UNSAFE_MEMORY_READ_MESSAGE = "Unsafe Memory file path";

const READ_CHUNK_SIZE = 64 * 1024;
const MAX_CONCURRENT_REPLACE_ATTEMPTS = 32;

export interface ReadJsonFileOptions {
  readonly rootDir?: string;
  readonly maxBytes?: number;
  readonly errorMessage?: string;
}

export interface WriteAtomicJsonOptions {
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
  readonly stat: BigIntStats;
}

export function createErrnoUnsafeError(
  message: string,
  code: string,
): NodeJS.ErrnoException {
  return Object.assign(new UnsafeDirectoryError(message), { code });
}

export function createFileTooLargeError(
  maxBytes: number,
): NodeJS.ErrnoException {
  return createErrnoUnsafeError(
    `Memory file exceeds maximum allowed size (${maxBytes} bytes)`,
    "EFBIG",
  );
}

export function normalizeMaxBytes(maxBytes: number | undefined): number {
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
  if (
    hasUnsafeAlternateDataStream(rootDir) ||
    hasUnsafeAlternateDataStream(filePath)
  ) {
    return undefined;
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedFile = path.resolve(filePath);
  if (
    hasUnsafeAlternateDataStream(resolvedRoot) ||
    hasUnsafeAlternateDataStream(resolvedFile)
  ) {
    return undefined;
  }
  const relative = path.relative(resolvedRoot, resolvedFile);
  if (!relative || relative === "." || path.isAbsolute(relative)) {
    return undefined;
  }
  const parts = relative.split(path.sep);
  if (
    parts.some(
      (part) => !part || part === "." || part === ".." || part.includes(":"),
    )
  ) {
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
  assertNoAlternateDataStream(rootParent, message);
  for (const part of segments) {
    if (!part || part === "." || part === ".." || part.includes(":")) {
      throw new UnsafeDirectoryError(message);
    }
  }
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
  assertNoAlternateDataStream(rootDir, message);
  assertNoAlternateDataStream(filePath, message);
  if (knownCanonicalRoot !== undefined) {
    assertNoAlternateDataStream(knownCanonicalRoot, message);
  }
  let parts = splitRelativeParts(rootDir, filePath);
  let resolvedRootParent = knownCanonicalRoot;
  if (!parts && resolvedRootParent) {
    parts = splitRelativeParts(resolvedRootParent, filePath);
  }
  if (!parts && !resolvedRootParent) {
    try {
      resolvedRootParent = await fs.realpath(rootDir);
    } catch (error) {
      if (isNodeError(error, "ENOENT") || isNodeError(error, "ENOTDIR")) {
        throw new UnsafeDirectoryError(message);
      }
      throw error;
    }
    assertNoAlternateDataStream(resolvedRootParent, message);
    parts = splitRelativeParts(resolvedRootParent, filePath);
  }
  if (!parts) {
    throw new UnsafeDirectoryError(message);
  }
  if (createParents && !resolvedRootParent) {
    await fs.mkdir(rootDir, { recursive: true });
  }
  // The configured root may be an alias. No link is allowed below it.
  const rootParent = resolvedRootParent ?? (await fs.realpath(rootDir));
  assertNoAlternateDataStream(rootParent, message);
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

export async function resolveSafeDirectoryWithinRoot(
  rootDir: string,
  dirPath: string,
  createParents: boolean,
  message: string,
  knownCanonicalRoot?: string,
): Promise<string> {
  if (rootDir.trim() === "" || dirPath.trim() === "") {
    throw new UnsafeDirectoryError(message);
  }
  assertNoAlternateDataStream(rootDir, message);
  assertNoAlternateDataStream(dirPath, message);
  if (knownCanonicalRoot !== undefined) {
    assertNoAlternateDataStream(knownCanonicalRoot, message);
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedDir = path.resolve(dirPath);
  assertNoAlternateDataStream(resolvedRoot, message);
  assertNoAlternateDataStream(resolvedDir, message);
  let relative = path.relative(resolvedRoot, resolvedDir);
  let rootParent = knownCanonicalRoot;
  if (
    path.isAbsolute(relative) ||
    relative.split(path.sep).some((part) => part === "..")
  ) {
    if (!rootParent) {
      try {
        rootParent = await fs.realpath(rootDir);
      } catch (error) {
        if (isNodeError(error, "ENOENT") || isNodeError(error, "ENOTDIR")) {
          throw new UnsafeDirectoryError(message);
        }
        throw error;
      }
      assertNoAlternateDataStream(rootParent, message);
    }
    relative = path.relative(path.resolve(rootParent), resolvedDir);
    if (
      path.isAbsolute(relative) ||
      relative.split(path.sep).some((part) => part === "..")
    ) {
      throw new UnsafeDirectoryError(message);
    }
  }
  const parts =
    relative === "" || relative === "." ? [] : relative.split(path.sep);
  if (
    parts.some(
      (part) => !part || part === "." || part === ".." || part.includes(":"),
    )
  ) {
    throw new UnsafeDirectoryError(message);
  }
  if (createParents && !rootParent) {
    await fs.mkdir(rootDir, { recursive: true });
  }
  const canonicalRoot = rootParent ?? (await fs.realpath(rootDir));
  assertNoAlternateDataStream(canonicalRoot, message);
  const rootStat = await fs.lstat(canonicalRoot, { bigint: true });
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new UnsafeDirectoryError(message);
  }
  return ensureSubdirectories(canonicalRoot, parts, createParents, message);
}

async function resolveSafeParentWithoutRoot(
  filePath: string,
  createParents: boolean,
  message: string,
): Promise<SafeParentResult> {
  if (filePath.trim() === "") {
    throw new UnsafeDirectoryError(message);
  }
  assertNoAlternateDataStream(filePath, message);
  const resolvedFile = path.resolve(filePath);
  assertNoAlternateDataStream(resolvedFile, message);
  const leafName = path.basename(resolvedFile);
  if (
    !leafName ||
    leafName === "." ||
    leafName === ".." ||
    leafName.includes(":")
  ) {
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
  assertNoAlternateDataStream(canonicalDir, message);
  if (
    !leafName ||
    leafName === "." ||
    leafName === ".." ||
    leafName.includes(":")
  ) {
    throw new UnsafeDirectoryError(message);
  }
  const leaf = path.join(canonicalDir, leafName);
  for (let attempt = 1; ; attempt += 1) {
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
    if (
      typeof linkStat.nlink === "bigint" &&
      linkStat.nlink === 0n &&
      attempt < MAX_CONCURRENT_REPLACE_ATTEMPTS
    ) {
      if (attempt >= 4) await sleep(1);
      continue;
    }
    assertSingleLinkRegularFile(linkStat, message);
    try {
      // Some Windows reparse points report isSymbolicLink=false.
      await fs.readlink(leaf);
      throw new UnsafeDirectoryError(message);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        return leaf;
      }
      if (!isNonLinkReadlinkError(error)) throw error;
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
    assertNoAlternateDataStream(canonicalLeaf, message);
    let canonicalStat: BigIntStats;
    try {
      canonicalStat = await fs.lstat(canonicalLeaf, { bigint: true });
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        return leaf;
      }
      throw error;
    }
    if (canonicalStat.isSymbolicLink() || !canonicalStat.isFile()) {
      throw new UnsafeDirectoryError(message);
    }
    if (
      typeof canonicalStat.nlink === "bigint" &&
      canonicalStat.nlink === 0n &&
      attempt < MAX_CONCURRENT_REPLACE_ATTEMPTS
    ) {
      if (attempt >= 4) await sleep(1);
      continue;
    }
    assertSingleLinkRegularFile(canonicalStat, message);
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

async function isConcurrentRegularReplace(
  leaf: string,
  previousStat: BigIntStats,
): Promise<boolean> {
  let currentStat: BigIntStats;
  try {
    currentStat = await fs.lstat(leaf, { bigint: true });
  } catch {
    return false;
  }
  if (
    currentStat.isSymbolicLink() ||
    !currentStat.isFile() ||
    typeof currentStat.nlink !== "bigint" ||
    currentStat.nlink < 0n ||
    currentStat.nlink > 1n
  ) {
    return false;
  }
  if (currentStat.nlink === 0n) {
    return true;
  }
  return (
    hasFileIdentity(previousStat) &&
    hasFileIdentity(currentStat) &&
    (currentStat.dev !== previousStat.dev ||
      currentStat.ino !== previousStat.ino)
  );
}

/**
 * Opens an already-canonicalized regular file path, verifies on the exact
 * opened FileHandle via bigint fstat that it is a single-link regular file
 * matching `expectedStat`, and reads bounded bytes while always closing the
 * handle in `finally`.
 */
export async function readOpenedRegularFileBytes(
  canonicalPath: string,
  expectedStat: BigIntStats,
  maxBytes: number,
  message = UNSAFE_MEMORY_READ_MESSAGE,
): Promise<{ readonly bytes: Buffer; readonly stat: BigIntStats }> {
  const normalizedMax = normalizeMaxBytes(maxBytes);
  assertNoAlternateDataStream(canonicalPath, message);
  let handle: FileHandle;
  try {
    handle = await fs.open(
      canonicalPath,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if (isNodeError(error, "ELOOP") || isNodeError(error, "ENXIO")) {
      throw new UnsafeDirectoryError(message);
    }
    throw error;
  }
  try {
    const openStat = await handle.stat({ bigint: true });
    if (typeof openStat.isDirectory === "function" && openStat.isDirectory()) {
      throw createErrnoUnsafeError(`${message}: path is a directory`, "EISDIR");
    }
    assertSingleLinkRegularFile(openStat, message);
    if (!sameFileIdentity(expectedStat, openStat)) {
      throw new UnsafeDirectoryError(message);
    }
    if (openStat.size > BigInt(normalizedMax)) {
      throw createFileTooLargeError(normalizedMax);
    }
    const bytes = await readHandleBounded(handle, normalizedMax, openStat.size);
    return { bytes, stat: openStat };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function readSafeRegularFileBytes(
  filePath: string,
  options?: ReadJsonFileOptions,
): Promise<SafeReadResult> {
  const maxBytes = normalizeMaxBytes(options?.maxBytes);
  const message = options?.errorMessage ?? UNSAFE_MEMORY_READ_MESSAGE;
  for (let attempt = 1; ; attempt += 1) {
    const { canonicalDir, leafName } = await resolveSafeParentForOperation(
      filePath,
      {
        rootDir: options?.rootDir,
        createParents: false,
        message,
      },
    );
    if (
      !leafName ||
      leafName === "." ||
      leafName === ".." ||
      leafName.includes(":")
    ) {
      throw new UnsafeDirectoryError(message);
    }
    const leaf = path.join(canonicalDir, leafName);
    const linkStat = await fs.lstat(leaf, { bigint: true });
    if (linkStat.isSymbolicLink()) {
      throw new UnsafeDirectoryError(message);
    }
    if (linkStat.isDirectory()) {
      throw createErrnoUnsafeError(`${message}: path is a directory`, "EISDIR");
    }
    if (!linkStat.isFile()) {
      throw new UnsafeDirectoryError(`${message}: not a regular file`);
    }
    if (
      typeof linkStat.nlink === "bigint" &&
      linkStat.nlink === 0n &&
      attempt < MAX_CONCURRENT_REPLACE_ATTEMPTS
    ) {
      if (attempt >= 4) await sleep(1);
      continue;
    }
    assertSingleLinkRegularFile(linkStat, message);

    let canonical: { readonly path: string; readonly stat: BigIntStats };
    try {
      canonical = await canonicalRealFile(leaf, message, canonicalDir);
    } catch (error) {
      if (
        error instanceof UnsafeDirectoryError &&
        attempt < MAX_CONCURRENT_REPLACE_ATTEMPTS &&
        (await isConcurrentRegularReplace(leaf, linkStat))
      ) {
        if (attempt >= 4) await sleep(1);
        continue;
      }
      throw error;
    }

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
        throw new UnsafeDirectoryError(message);
      }
      throw error;
    }

    let retryAfterClose = false;
    try {
      const openStat = await handle.stat({ bigint: true });
      if (
        typeof openStat.isDirectory === "function" &&
        openStat.isDirectory()
      ) {
        throw createErrnoUnsafeError(
          `${message}: path is a directory`,
          "EISDIR",
        );
      }
      if (!openStat.isFile()) {
        throw new UnsafeDirectoryError(message);
      }
      if (typeof openStat.nlink !== "bigint" || openStat.nlink < 0n) {
        throw new UnsafeDirectoryError(message);
      }
      if (openStat.nlink > 1n) {
        throw new UnsafeDirectoryError(`${message}: hardlinked file`);
      }
      if (openStat.nlink === 0n) {
        // Opened regular file was unlinked (e.g. concurrent atomic rename);
        // retry only when the path now holds a fresh single-link regular file.
        if (
          attempt < MAX_CONCURRENT_REPLACE_ATTEMPTS &&
          (await isConcurrentRegularReplace(leaf, openStat))
        ) {
          retryAfterClose = true;
        } else {
          // Probe leaf so concurrent deletion surfaces ENOENT while
          // symlink or hardlink swaps fail closed with UnsafeDirectoryError.
          await fs.lstat(leaf, { bigint: true });
          throw new UnsafeDirectoryError(message);
        }
      }
      if (!retryAfterClose && !sameFileIdentity(canonical.stat, openStat)) {
        // Distinguish a benign concurrent atomic rename from a symlink or
        // reparse hijack: accept or retry only when the path on disk moved to
        // a different non-symlink regular file.
        let postCanonical:
          | { readonly path: string; readonly stat: BigIntStats }
          | undefined;
        try {
          postCanonical = await canonicalRealFile(leaf, message, canonicalDir);
        } catch (error) {
          if (
            error instanceof UnsafeDirectoryError &&
            attempt < MAX_CONCURRENT_REPLACE_ATTEMPTS &&
            (await isConcurrentRegularReplace(leaf, canonical.stat))
          ) {
            retryAfterClose = true;
          } else {
            throw error;
          }
        }
        if (!retryAfterClose) {
          if (!postCanonical) {
            throw new UnsafeDirectoryError(message);
          }
          if (!sameFileIdentity(postCanonical.stat, openStat)) {
            if (
              attempt < MAX_CONCURRENT_REPLACE_ATTEMPTS &&
              hasFileIdentity(canonical.stat) &&
              hasFileIdentity(postCanonical.stat) &&
              !sameFileIdentity(postCanonical.stat, canonical.stat)
            ) {
              retryAfterClose = true;
            } else {
              throw new UnsafeDirectoryError(message);
            }
          }
        }
      }
      if (!retryAfterClose) {
        if (openStat.size > BigInt(maxBytes)) {
          throw createFileTooLargeError(maxBytes);
        }
        const bytes = await readHandleBounded(handle, maxBytes, openStat.size);
        return { canonicalDir, leafName, bytes, stat: openStat };
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
    if (attempt >= 4) await sleep(1);
  }
}

/**
 * Synchronously validates a path (no ADS, symlink-free ancestors, non-symlink,
 * single-link regular file) without following links. Returns undefined when
 * missing or unsafe.
 */
export function lstatSafeSingleLinkFileSync(
  filePath: string,
): BigIntStats | undefined {
  if (filePath.trim() === "" || hasUnsafeAlternateDataStream(filePath)) {
    return undefined;
  }
  const resolved = path.resolve(filePath);
  if (hasUnsafeAlternateDataStream(resolved)) {
    return undefined;
  }
  try {
    const parentDir = path.dirname(resolved);
    const pinnedParent = pinParentDirSync(parentDir, "Memory file");
    const stat = lstatSync(resolved, { bigint: true });
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      typeof stat.nlink !== "bigint" ||
      stat.nlink !== 1n
    ) {
      return undefined;
    }
    try {
      readlinkSync(resolved);
      return undefined;
    } catch (error) {
      if (!isNonLinkReadlinkError(error)) return undefined;
    }
    verifyParentConfinementSync(parentDir, pinnedParent, "Memory file");
    return stat;
  } catch {
    return undefined;
  }
}

/**
 * Synchronously opens and reads a bounded single-link regular file with
 * ancestor symlink checks, `O_NOFOLLOW | O_NONBLOCK`, bigint `fstatSync`
 * (`isFile() && nlink === 1n`), Linux `/proc/self/fd` dentry identity
 * verification, and post-open `lstatSync` identity parity before reading bytes.
 */
export function readSafeRegularFileSync(
  filePath: string,
  options: { readonly maxBytes: number; readonly allowEmpty?: boolean },
): { readonly bytes: Buffer; readonly stat: BigIntStats } | undefined {
  const maxBytes = normalizeMaxBytes(options.maxBytes);
  if (filePath.trim() === "" || hasUnsafeAlternateDataStream(filePath)) {
    return undefined;
  }
  const resolved = path.resolve(filePath);
  if (hasUnsafeAlternateDataStream(resolved)) {
    return undefined;
  }
  const parentDir = path.dirname(resolved);
  let pinnedParent;
  let linkStat: BigIntStats;
  try {
    pinnedParent = pinParentDirSync(parentDir, "Memory file");
    linkStat = lstatSync(resolved, { bigint: true });
    if (
      linkStat.isSymbolicLink() ||
      !linkStat.isFile() ||
      typeof linkStat.nlink !== "bigint" ||
      linkStat.nlink !== 1n
    ) {
      return undefined;
    }
    try {
      readlinkSync(resolved);
      return undefined;
    } catch (error) {
      if (!isNonLinkReadlinkError(error)) return undefined;
    }
    verifyParentConfinementSync(parentDir, pinnedParent, "Memory file");
  } catch {
    return undefined;
  }
  const expectedCanonicalPath = path.join(
    pinnedParent.canonicalPath,
    path.basename(resolved),
  );
  let fd: number;
  try {
    fd = openSync(
      resolved,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return undefined;
  }
  try {
    const openStat = fstatSync(fd, { bigint: true });
    if (
      !openStat.isFile() ||
      typeof openStat.nlink !== "bigint" ||
      openStat.nlink !== 1n ||
      !sameFileIdentity(linkStat, openStat)
    ) {
      return undefined;
    }
    if (
      (!options.allowEmpty && openStat.size <= 0n) ||
      openStat.size > BigInt(maxBytes)
    ) {
      return undefined;
    }
    verifyLinuxFdConfinementSync(fd, expectedCanonicalPath, {
      mode: "read",
      label: "Memory file",
    });
    verifyParentConfinementSync(parentDir, pinnedParent, "Memory file");
    const postStat = lstatSync(resolved, { bigint: true });
    if (
      postStat.isSymbolicLink() ||
      !postStat.isFile() ||
      typeof postStat.nlink !== "bigint" ||
      postStat.nlink !== 1n ||
      !sameFileIdentity(postStat, openStat)
    ) {
      return undefined;
    }
    verifyParentConfinementSync(parentDir, pinnedParent, "Memory file");
    const cap = maxBytes + 1;
    const chunkSize = Math.max(1, Math.min(cap, READ_CHUNK_SIZE));
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (totalBytes < cap) {
      const toRead = Math.min(chunkSize, cap - totalBytes);
      const buffer = Buffer.allocUnsafe(toRead);
      const bytesRead = readSync(fd, buffer, 0, toRead, totalBytes);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) return undefined;
      chunks.push(
        bytesRead === toRead ? buffer : buffer.subarray(0, bytesRead),
      );
    }
    if (!options.allowEmpty && totalBytes === 0) return undefined;
    return {
      bytes:
        totalBytes === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, totalBytes),
      stat: openStat,
    };
  } catch {
    return undefined;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close failure on cleanup path.
    }
  }
}
