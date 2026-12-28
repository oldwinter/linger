import type { BigIntStats, Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isNodeError } from "@linger/service-kit";
import {
  assertDirectoryLock,
  assertNoAlternateDataStream,
  canonicalRealDirectory,
  canonicalRealFile,
  UnsafeDirectoryError,
} from "./filesystem-lock.js";
import {
  resolveSafeDirectoryWithinRoot,
  resolveSafeParentForOperation,
  resolveSafeParentWithinRoot,
  UNSAFE_MEMORY_OUTPUT_MESSAGE,
  UNSAFE_MEMORY_READ_MESSAGE,
  verifyLeafTargetForWrite,
} from "./fs-safe-paths.js";

export interface SafeFilePathOptions {
  readonly rootDir?: string;
  readonly ignoreMissing?: boolean;
  readonly errorMessage?: string;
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
    if (isNodeError(error, "ENOENT")) return false;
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
    if (isNodeError(error, "ENOENT")) return false;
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
    if (isNodeError(error, "ENOENT") || isNodeError(error, "ENOTDIR")) {
      return undefined;
    }
    throw error;
  }
  try {
    const entries = await fs.readdir(canonicalDir, { withFileTypes: true });
    return { canonicalDir, entries };
  } catch (error) {
    if (isNodeError(error, "ENOENT") || isNodeError(error, "ENOTDIR")) {
      return undefined;
    }
    throw error;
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
    await canonicalRealDirectory(srcLeaf, message, srcParent.canonicalDir);
  } else {
    await verifyLeafTargetForWrite(
      srcParent.canonicalDir,
      srcParent.leafName,
      message,
    );
  }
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
