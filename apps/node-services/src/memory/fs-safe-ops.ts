import type { BigIntStats, Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isNodeError, sleep } from "@linger/service-kit";
import {
  assertDirectoryLock,
  assertNoAlternateDataStream,
  canonicalRealDirectory,
  canonicalRealFile,
  comparablePath,
  isNonLinkReadlinkError,
  UnsafeDirectoryError,
} from "./filesystem-lock.js";
import {
  createErrnoUnsafeError,
  resolveSafeDirectoryWithinRoot,
  resolveSafeParentForOperation,
  resolveSafeParentWithinRoot,
  sameFileIdentity,
  UNSAFE_MEMORY_OUTPUT_MESSAGE,
  UNSAFE_MEMORY_READ_MESSAGE,
  verifyLeafTargetForWrite,
} from "./fs-safe-paths.js";

const UNLINK_RETRY_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const UNLINK_MAX_ATTEMPTS = 5;
const UNLINK_INITIAL_DELAY_MS = 10;
const WINDOWS_DIR_RENAME_RETRY_CODES = new Set(["EPERM", "EEXIST", "EACCES"]);

export interface SafeFilePathOptions {
  readonly rootDir?: string;
  readonly ignoreMissing?: boolean;
  readonly errorMessage?: string;
}

export class TempCleanupError extends Error {
  readonly code?: string;
  readonly primaryError?: unknown;
  readonly cleanupError?: unknown;

  constructor(
    message: string,
    options?: {
      cause?: unknown;
      code?: string;
      primaryError?: unknown;
      cleanupError?: unknown;
    },
  ) {
    super(
      message,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "TempCleanupError";
    if (options?.code !== undefined) {
      this.code = options.code;
    }
    if (options?.primaryError !== undefined) {
      this.primaryError = options.primaryError;
    }
    if (options?.cleanupError !== undefined) {
      this.cleanupError = options.cleanupError;
    }
  }
}

function toError(value: unknown): Error {
  if (value instanceof Error) return value;
  if (typeof value === "string") return new Error(value);
  return new Error("Unknown error", { cause: value });
}

export function combineTempCleanupError(
  primaryError: unknown,
  cleanupError: TempCleanupError,
): TempCleanupError {
  const primarySummary = toError(primaryError).message;
  return new TempCleanupError(
    `${cleanupError.message} after operation failed: ${primarySummary}`,
    {
      cause: primaryError,
      ...(cleanupError.code !== undefined ? { code: cleanupError.code } : {}),
      primaryError,
      cleanupError,
    },
  );
}

export function resolveOperationErrorWithCleanup(
  primaryError: unknown,
  cleanupError: unknown,
): Error {
  if (cleanupError instanceof TempCleanupError) {
    if (primaryError === undefined) return cleanupError;
    if (primaryError instanceof UnsafeDirectoryError) return primaryError;
    return combineTempCleanupError(primaryError, cleanupError);
  }
  if (primaryError !== undefined) {
    return toError(primaryError);
  }
  return toError(cleanupError);
}

function isMissingPathError(error: unknown): boolean {
  return isNodeError(error, "ENOENT") || isNodeError(error, "ENOTDIR");
}

export async function ensureDir(directory: string): Promise<void> {
  if (directory.trim() === "") {
    throw new UnsafeDirectoryError(UNSAFE_MEMORY_OUTPUT_MESSAGE);
  }
  assertNoAlternateDataStream(directory, UNSAFE_MEMORY_OUTPUT_MESSAGE);
  const resolved = path.resolve(directory);
  assertNoAlternateDataStream(resolved, UNSAFE_MEMORY_OUTPUT_MESSAGE);
  await fs.mkdir(directory, { recursive: true });
}

/**
 * Checks whether a safe, non-symlink, single-link regular file or real
 * directory exists at `target`. Returns `false` only for `ENOENT`/`ENOTDIR`,
 * propagates non-missing I/O errors (such as `EIO`/`EACCES`), and throws
 * `UnsafeDirectoryError` on ADS, symlinks, non-regular entries, or hardlinks.
 */
export async function pathExists(target: string): Promise<boolean> {
  if (target.trim() === "") {
    throw new UnsafeDirectoryError(UNSAFE_MEMORY_READ_MESSAGE);
  }
  assertNoAlternateDataStream(target, UNSAFE_MEMORY_READ_MESSAGE);
  const resolved = path.resolve(target);
  assertNoAlternateDataStream(resolved, UNSAFE_MEMORY_READ_MESSAGE);
  let linkStat: BigIntStats;
  try {
    linkStat = await fs.lstat(resolved, { bigint: true });
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
  if (linkStat.isSymbolicLink()) {
    throw new UnsafeDirectoryError(
      `${UNSAFE_MEMORY_READ_MESSAGE}: symbolic link`,
    );
  }
  try {
    if (linkStat.isDirectory()) {
      await canonicalRealDirectory(resolved, UNSAFE_MEMORY_READ_MESSAGE);
      return true;
    }
    if (linkStat.isFile()) {
      await canonicalRealFile(resolved, UNSAFE_MEMORY_READ_MESSAGE);
      return true;
    }
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
  throw new UnsafeDirectoryError(
    `${UNSAFE_MEMORY_READ_MESSAGE}: not a regular file`,
  );
}

export async function safeDirectoryExists(
  dirPath: string,
  options?: Omit<SafeFilePathOptions, "ignoreMissing">,
): Promise<boolean> {
  const message = options?.errorMessage ?? UNSAFE_MEMORY_READ_MESSAGE;
  if (dirPath.trim() === "") {
    throw new UnsafeDirectoryError(message);
  }
  assertNoAlternateDataStream(dirPath, message);
  try {
    if (options?.rootDir !== undefined) {
      await resolveSafeDirectoryWithinRoot(
        options.rootDir,
        dirPath,
        false,
        message,
      );
    } else {
      await canonicalRealDirectory(dirPath, message);
    }
    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

export async function safeRegularFileExists(
  filePath: string,
  options?: Omit<SafeFilePathOptions, "ignoreMissing">,
): Promise<boolean> {
  const message = options?.errorMessage ?? UNSAFE_MEMORY_READ_MESSAGE;
  let canonicalDir: string;
  let leafName: string;
  try {
    ({ canonicalDir, leafName } = await resolveSafeParentForOperation(
      filePath,
      {
        rootDir: options?.rootDir,
        createParents: false,
        message,
      },
    ));
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
  if (
    !leafName ||
    leafName === "." ||
    leafName === ".." ||
    leafName.includes(":")
  ) {
    throw new UnsafeDirectoryError(message);
  }
  try {
    await canonicalRealFile(
      path.join(canonicalDir, leafName),
      message,
      canonicalDir,
    );
    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

export async function readSafeDirectoryEntries(
  rootDir: string,
  dirPath: string,
  errorMessage = UNSAFE_MEMORY_READ_MESSAGE,
): Promise<
  { readonly canonicalDir: string; readonly entries: Dirent[] } | undefined
> {
  let canonicalDir: string;
  try {
    canonicalDir = await resolveSafeDirectoryWithinRoot(
      rootDir,
      dirPath,
      false,
      errorMessage,
    );
  } catch (error) {
    if (isMissingPathError(error)) {
      return undefined;
    }
    throw error;
  }
  try {
    const entries = await fs.readdir(canonicalDir, { withFileTypes: true });
    return { canonicalDir, entries };
  } catch (error) {
    if (isMissingPathError(error)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Unlinks a temporary file only after verifying it is still a non-symlink
 * regular file in `expectedCanonicalDir` matching `expectedStat` `(dev, ino)`.
 * Retries transient `EBUSY`/`EPERM`/`EACCES` unlink failures with bounded
 * exponential backoff and throws `TempCleanupError` on persistent failure.
 */
export async function unlinkTempFileVerified(params: {
  readonly temporary: string;
  readonly expectedCanonicalDir: string;
  readonly expectedStat?: BigIntStats;
  readonly message?: string;
}): Promise<void> {
  const message = params.message ?? UNSAFE_MEMORY_OUTPUT_MESSAGE;
  assertNoAlternateDataStream(params.temporary, message);
  assertNoAlternateDataStream(params.expectedCanonicalDir, message);
  let delayMs = UNLINK_INITIAL_DELAY_MS;
  for (let attempt = 1; ; attempt += 1) {
    let linkStat: BigIntStats;
    try {
      linkStat = await fs.lstat(params.temporary, { bigint: true });
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return;
      throw error;
    }
    if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
      throw new UnsafeDirectoryError(`${message}: temporary file changed`);
    }
    try {
      await fs.readlink(params.temporary);
      throw new UnsafeDirectoryError(`${message}: temporary file changed`);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return;
      if (!isNonLinkReadlinkError(error)) throw error;
    }
    if (
      params.expectedStat !== undefined &&
      !sameFileIdentity(params.expectedStat, linkStat)
    ) {
      throw new UnsafeDirectoryError(`${message}: temporary file changed`);
    }
    let canonicalParent: string;
    try {
      canonicalParent = await fs.realpath(path.dirname(params.temporary));
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return;
      throw error;
    }
    if (
      comparablePath(path.resolve(canonicalParent)) !==
      comparablePath(path.resolve(params.expectedCanonicalDir))
    ) {
      throw new UnsafeDirectoryError(`${message}: temporary parent changed`);
    }
    try {
      await fs.unlink(params.temporary);
      return;
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return;
      const code = isNodeError(error) ? error.code : undefined;
      if (
        code &&
        UNLINK_RETRY_CODES.has(code) &&
        attempt < UNLINK_MAX_ATTEMPTS
      ) {
        await sleep(delayMs);
        delayMs *= 2;
        continue;
      }
      throw new TempCleanupError(
        `Failed to clean up temporary file${code ? ` (${code})` : ""}`,
        { cause: error, ...(code ? { code } : {}) },
      );
    }
  }
}

export async function removeSafeRegularFile(
  filePath: string,
  options?: SafeFilePathOptions,
): Promise<boolean> {
  const message = options?.errorMessage ?? UNSAFE_MEMORY_OUTPUT_MESSAGE;
  const ignoreMissing = options?.ignoreMissing === true;
  let canonicalDir: string;
  let leafName: string;
  try {
    ({ canonicalDir, leafName } = await resolveSafeParentForOperation(
      filePath,
      {
        rootDir: options?.rootDir,
        createParents: false,
        message,
      },
    ));
  } catch (error) {
    if (ignoreMissing && isNodeError(error, "ENOENT")) return false;
    throw error;
  }
  const leaf = await verifyLeafTargetForWrite(canonicalDir, leafName, message);
  assertDirectoryLock();
  try {
    await fs.unlink(leaf);
    return true;
  } catch (error) {
    if (ignoreMissing && isNodeError(error, "ENOENT")) return false;
    throw error;
  }
}

async function verifyTreeForRemoval(
  canonicalDir: string,
  message: string,
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(canonicalDir, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return;
    throw error;
  }
  for (const entry of entries) {
    assertNoAlternateDataStream(entry.name, message);
    const child = path.join(canonicalDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new UnsafeDirectoryError(`${message}: symbolic link`);
    }
    if (entry.isDirectory()) {
      const nextCanonical = await canonicalRealDirectory(
        child,
        message,
        canonicalDir,
      );
      await verifyTreeForRemoval(nextCanonical, message);
    } else if (entry.isFile()) {
      try {
        await canonicalRealFile(child, message, canonicalDir);
      } catch (error) {
        if (isNodeError(error, "ENOENT")) continue;
        throw error;
      }
    } else {
      throw new UnsafeDirectoryError(`${message}: not a regular file`);
    }
  }
}

export async function removeSafeEntryTree(
  targetPath: string,
  options: {
    readonly rootDir: string;
    readonly ignoreMissing?: boolean;
    readonly errorMessage?: string;
  },
): Promise<void> {
  const message = options.errorMessage ?? UNSAFE_MEMORY_OUTPUT_MESSAGE;
  const ignoreMissing = options.ignoreMissing === true;
  let canonicalDir: string;
  let leafName: string;
  try {
    ({ canonicalDir, leafName } = await resolveSafeParentWithinRoot(
      options.rootDir,
      targetPath,
      false,
      message,
    ));
  } catch (error) {
    if (ignoreMissing && isNodeError(error, "ENOENT")) return;
    throw error;
  }
  if (
    !leafName ||
    leafName === "." ||
    leafName === ".." ||
    leafName.includes(":")
  ) {
    throw new UnsafeDirectoryError(message);
  }
  const leaf = path.join(canonicalDir, leafName);
  let linkStat: BigIntStats;
  try {
    linkStat = await fs.lstat(leaf, { bigint: true });
  } catch (error) {
    if (ignoreMissing && isNodeError(error, "ENOENT")) return;
    throw error;
  }
  if (linkStat.isSymbolicLink()) {
    throw new UnsafeDirectoryError(`${message}: symbolic link`);
  }
  assertDirectoryLock();
  if (linkStat.isDirectory()) {
    const canonicalTarget = await canonicalRealDirectory(
      leaf,
      message,
      canonicalDir,
    );
    await verifyTreeForRemoval(canonicalTarget, message);
    assertDirectoryLock();
    await fs.rm(canonicalTarget, { recursive: true, force: ignoreMissing });
    return;
  }
  await verifyLeafTargetForWrite(canonicalDir, leafName, message);
  assertDirectoryLock();
  try {
    await fs.unlink(leaf);
  } catch (error) {
    if (ignoreMissing && isNodeError(error, "ENOENT")) return;
    throw error;
  }
}

async function verifyDirectoryMoveDestination(
  canonicalDir: string,
  leafName: string,
  canonicalSource: string,
  message: string,
): Promise<{
  readonly path: string;
  readonly existingEmpty: boolean;
  readonly samePath: boolean;
}> {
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
  let linkStat: BigIntStats;
  try {
    linkStat = await fs.lstat(leaf, { bigint: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return { path: leaf, existingEmpty: false, samePath: false };
    }
    throw error;
  }
  if (linkStat.isSymbolicLink()) {
    throw new UnsafeDirectoryError(`${message}: symbolic link`);
  }
  if (!linkStat.isDirectory()) {
    throw createErrnoUnsafeError(
      `${message}: destination is not a directory`,
      "ENOTDIR",
    );
  }
  const canonicalDest = await canonicalRealDirectory(
    leaf,
    message,
    canonicalDir,
  );
  if (comparablePath(canonicalDest) === comparablePath(canonicalSource)) {
    return { path: canonicalDest, existingEmpty: false, samePath: true };
  }
  const existingEntries = await fs.readdir(canonicalDest);
  if (existingEntries.length > 0) {
    throw createErrnoUnsafeError(
      `${message}: destination directory is not empty`,
      "ENOTEMPTY",
    );
  }
  return { path: canonicalDest, existingEmpty: true, samePath: false };
}

export async function moveSafeWithinRoot(
  sourcePath: string,
  targetPath: string,
  rootDir: string,
  options?: {
    readonly ignoreMissingSource?: boolean;
    readonly errorMessage?: string;
  },
): Promise<boolean> {
  const message = options?.errorMessage ?? UNSAFE_MEMORY_OUTPUT_MESSAGE;
  const ignoreMissing = options?.ignoreMissingSource === true;
  let srcParent: { readonly canonicalDir: string; readonly leafName: string };
  try {
    srcParent = await resolveSafeParentWithinRoot(
      rootDir,
      sourcePath,
      false,
      message,
    );
  } catch (error) {
    if (ignoreMissing && isNodeError(error, "ENOENT")) return false;
    throw error;
  }
  const srcLeaf = path.join(srcParent.canonicalDir, srcParent.leafName);
  let srcStat: BigIntStats;
  try {
    srcStat = await fs.lstat(srcLeaf, { bigint: true });
  } catch (error) {
    if (ignoreMissing && isNodeError(error, "ENOENT")) return false;
    throw error;
  }
  if (srcStat.isSymbolicLink()) {
    throw new UnsafeDirectoryError(`${message}: symbolic link`);
  }
  if (srcStat.isDirectory()) {
    const canonicalSrc = await canonicalRealDirectory(
      srcLeaf,
      message,
      srcParent.canonicalDir,
    );
    const destParent = await resolveSafeParentWithinRoot(
      rootDir,
      targetPath,
      true,
      message,
    );
    const dest = await verifyDirectoryMoveDestination(
      destParent.canonicalDir,
      destParent.leafName,
      canonicalSrc,
      message,
    );
    if (dest.samePath) return true;
    assertDirectoryLock();
    try {
      await fs.rename(canonicalSrc, dest.path);
      return true;
    } catch (error) {
      if (ignoreMissing && isNodeError(error, "ENOENT")) return false;
      const code = isNodeError(error) ? error.code : undefined;
      if (
        process.platform === "win32" &&
        dest.existingEmpty &&
        code &&
        WINDOWS_DIR_RENAME_RETRY_CODES.has(code)
      ) {
        const rechecked = await verifyDirectoryMoveDestination(
          destParent.canonicalDir,
          destParent.leafName,
          canonicalSrc,
          message,
        );
        if (rechecked.samePath) return true;
        if (rechecked.existingEmpty) {
          assertDirectoryLock();
          await fs.rmdir(rechecked.path);
        }
        assertDirectoryLock();
        await fs.rename(canonicalSrc, rechecked.path);
        return true;
      }
      throw error;
    }
  }
  await verifyLeafTargetForWrite(
    srcParent.canonicalDir,
    srcParent.leafName,
    message,
  );
  const destParent = await resolveSafeParentWithinRoot(
    rootDir,
    targetPath,
    true,
    message,
  );
  const destLeaf = await verifyLeafTargetForWrite(
    destParent.canonicalDir,
    destParent.leafName,
    message,
  );
  assertDirectoryLock();
  try {
    await fs.rename(srcLeaf, destLeaf);
    return true;
  } catch (error) {
    if (ignoreMissing && isNodeError(error, "ENOENT")) return false;
    throw error;
  }
}

async function* walkVerifiedDirectory(
  canonicalDir: string,
  displayDir: string,
): AsyncGenerator<string> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(displayDir, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return;
    }
    throw error;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(displayDir, entry.name);
    if (entry.isDirectory()) {
      let nextCanonical: string;
      try {
        nextCanonical = await canonicalRealDirectory(
          path.join(canonicalDir, entry.name),
          UNSAFE_MEMORY_READ_MESSAGE,
          canonicalDir,
        );
      } catch (error) {
        if (isNodeError(error, "ENOENT")) {
          continue;
        }
        throw error;
      }
      yield* walkVerifiedDirectory(nextCanonical, fullPath);
    } else if (entry.isFile()) {
      try {
        await canonicalRealFile(
          path.join(canonicalDir, entry.name),
          UNSAFE_MEMORY_READ_MESSAGE,
          canonicalDir,
        );
      } catch (error) {
        if (isNodeError(error, "ENOENT")) {
          continue;
        }
        throw error;
      }
      yield fullPath;
    }
  }
}

export async function* walkFiles(root: string): AsyncGenerator<string> {
  let verifiedRoot: string;
  try {
    verifiedRoot = await canonicalRealDirectory(
      root,
      UNSAFE_MEMORY_READ_MESSAGE,
    );
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return;
    }
    throw error;
  }
  yield* walkVerifiedDirectory(verifiedRoot, root);
}
