import { AsyncLocalStorage } from "node:async_hooks";
import nodeFs, { type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import lockfile from "proper-lockfile";

import { isNodeError, sleep } from "@linger/service-kit";

export class UnsafeDirectoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeDirectoryError";
  }
}

interface LockOwnership {
  error?: Error;
  readonly directory?: string;
  readonly canonicalDirectory?: string;
}

const ownership = new AsyncLocalStorage<LockOwnership>();

/** Fence publication if a heartbeat discovers that another process owns the lock. */
export function assertDirectoryLock(): void {
  const error = ownership.getStore()?.error;
  if (error) throw error;
}

/** Returns the active locked directory scope when running inside `withDirectoryLock`. */
export function activeDirectoryLockScope():
  | { readonly directory: string; readonly canonicalDirectory: string }
  | undefined {
  const store = ownership.getStore();
  if (!store?.directory || !store.canonicalDirectory) return undefined;
  return {
    directory: store.directory,
    canonicalDirectory: store.canonicalDirectory,
  };
}

const operations = new Map<string, Promise<unknown>>();

export function comparablePath(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

export function hasFileIdentity(stat: {
  readonly dev?: bigint;
  readonly ino?: bigint;
}): stat is { readonly dev: bigint; readonly ino: bigint } {
  return (
    typeof stat.dev === "bigint" &&
    typeof stat.ino === "bigint" &&
    stat.dev !== 0n &&
    stat.ino !== 0n
  );
}

// Optional Windows drive-letter prefix, including extended-length \\?\C:\ and \\.\C:\ forms.
const WINDOWS_DRIVE_PREFIX_RE =
  /^(?:(?:\\\\|\/\/)[?.](?:\\|\/))?[A-Za-z]:(?:[\\/]|$)/u;

/**
 * Returns true when `candidate` contains a colon outside an optional Windows
 * drive-letter prefix, which NTFS interprets as an Alternate Data Stream.
 */
export function hasUnsafeAlternateDataStream(candidate: string): boolean {
  const match = WINDOWS_DRIVE_PREFIX_RE.exec(candidate);
  const remainder = match ? candidate.slice(match[0].length) : candidate;
  return remainder.includes(":");
}

/** Rejects paths containing an NTFS Alternate Data Stream colon segment. */
export function assertNoAlternateDataStream(
  candidate: string,
  errorMessage: string,
): void {
  if (hasUnsafeAlternateDataStream(candidate)) {
    throw new UnsafeDirectoryError(`${errorMessage}: alternate data stream`);
  }
}

/**
 * Rejects regular files that have multiple hard links or invalid link counts.
 * Allows nlink === 0n on lockless lstat snapshots taken mid-atomic-rename.
 */
export function assertNotHardlinkedRegularFile(
  stat: BigIntStats,
  errorMessage: string,
): void {
  if (
    stat.isFile() &&
    (typeof stat.nlink !== "bigint" || stat.nlink < 0n || stat.nlink > 1n)
  ) {
    throw new UnsafeDirectoryError(`${errorMessage}: hardlinked file`);
  }
}

/**
 * Rejects anything other than a regular file with strictly one hard link.
 */
export function assertSingleLinkRegularFile(
  stat: BigIntStats,
  errorMessage: string,
): void {
  if (!stat.isFile()) {
    throw new UnsafeDirectoryError(`${errorMessage}: not a regular file`);
  }
  if (typeof stat.nlink !== "bigint" || stat.nlink !== 1n) {
    throw new UnsafeDirectoryError(`${errorMessage}: hardlinked file`);
  }
}

export function isNonLinkReadlinkError(error: unknown): boolean {
  return (
    isNodeError(error, "EINVAL") ||
    (process.platform === "win32" &&
      (isNodeError(error, "UNKNOWN") || isNodeError(error, "ENOTSUP")))
  );
}

const UNSAFE_LOCK_PATH_MESSAGE = "Unsafe Wiki lock path";
const LOCK_STALE_MS = 120_000;
const LOCK_UPDATE_MS = 10_000;
const LOCK_MAX_RETRIES = 3_600;
const LOCK_RETRY_DELAY_MS = 1_000;

function verifySafeLockDirCallback(
  target: nodeFs.PathLike,
  callback: (error: Error | null, stat?: nodeFs.Stats) => void,
): void {
  const targetStr = typeof target === "string" ? target : String(target);
  if (hasUnsafeAlternateDataStream(targetStr)) {
    callback(
      new UnsafeDirectoryError(
        `${UNSAFE_LOCK_PATH_MESSAGE}: alternate data stream`,
      ),
    );
    return;
  }
  nodeFs.lstat(target, (lstatErr, stat) => {
    if (lstatErr) {
      callback(lstatErr);
      return;
    }
    if (stat.isSymbolicLink()) {
      callback(
        new UnsafeDirectoryError(`${UNSAFE_LOCK_PATH_MESSAGE}: symbolic link`),
      );
      return;
    }
    if (!stat.isDirectory()) {
      callback(
        new UnsafeDirectoryError(
          `${UNSAFE_LOCK_PATH_MESSAGE}: not a directory`,
        ),
      );
      return;
    }
    nodeFs.readlink(target, (readlinkErr) => {
      if (!readlinkErr) {
        callback(
          new UnsafeDirectoryError(
            `${UNSAFE_LOCK_PATH_MESSAGE}: symbolic link`,
          ),
        );
        return;
      }
      if (!isNonLinkReadlinkError(readlinkErr)) {
        callback(readlinkErr);
        return;
      }
      callback(null, stat);
    });
  });
}

const safeLockFs = {
  ...nodeFs,
  stat(
    target: nodeFs.PathLike,
    optionsOrCallback:
      | nodeFs.StatOptions
      | undefined
      | ((error: Error | null, stat?: nodeFs.Stats) => void),
    maybeCallback?: (error: Error | null, stat?: nodeFs.Stats) => void,
  ): void {
    const callback =
      typeof optionsOrCallback === "function"
        ? optionsOrCallback
        : maybeCallback;
    if (!callback) return;
    verifySafeLockDirCallback(target, callback);
  },
  rmdir(
    target: nodeFs.PathLike,
    callback: (error: Error | null) => void,
  ): void {
    verifySafeLockDirCallback(target, (error) => {
      if (error) {
        callback(error);
        return;
      }
      nodeFs.rmdir(target, callback);
    });
  },
  rmdirSync(target: nodeFs.PathLike): void {
    const targetStr = typeof target === "string" ? target : String(target);
    assertNoAlternateDataStream(targetStr, UNSAFE_LOCK_PATH_MESSAGE);
    const stat = nodeFs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new UnsafeDirectoryError(
        `${UNSAFE_LOCK_PATH_MESSAGE}: not a directory`,
      );
    }
    try {
      nodeFs.readlinkSync(target);
      throw new UnsafeDirectoryError(
        `${UNSAFE_LOCK_PATH_MESSAGE}: symbolic link`,
      );
    } catch (error) {
      if (!isNonLinkReadlinkError(error)) throw error;
    }
    nodeFs.rmdirSync(target);
  },
  utimes(
    target: nodeFs.PathLike,
    atime: nodeFs.TimeLike,
    mtime: nodeFs.TimeLike,
    callback: (error: Error | null) => void,
  ): void {
    verifySafeLockDirCallback(target, (error) => {
      if (error) {
        callback(error);
        return;
      }
      nodeFs.utimes(target, atime, mtime, callback);
    });
  },
};

async function assertSafeLockEntryOrAbsent(
  lockPath: string,
  canonicalParent: string,
): Promise<"absent" | "directory"> {
  assertNoAlternateDataStream(lockPath, UNSAFE_LOCK_PATH_MESSAGE);
  assertNoAlternateDataStream(canonicalParent, UNSAFE_LOCK_PATH_MESSAGE);
  let linkStat: BigIntStats;
  try {
    linkStat = await fs.lstat(lockPath, { bigint: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return "absent";
    throw error;
  }
  if (linkStat.isSymbolicLink()) {
    throw new UnsafeDirectoryError(
      `${UNSAFE_LOCK_PATH_MESSAGE}: symbolic link`,
    );
  }
  if (!linkStat.isDirectory()) {
    throw new UnsafeDirectoryError(
      `${UNSAFE_LOCK_PATH_MESSAGE}: not a directory`,
    );
  }
  try {
    await canonicalRealDirectory(
      lockPath,
      UNSAFE_LOCK_PATH_MESSAGE,
      canonicalParent,
    );
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return "absent";
    throw error;
  }
  return "directory";
}

async function acquireDirectoryLock(
  canonical: string,
  state: LockOwnership,
): Promise<() => Promise<void>> {
  const lockPath = `${canonical}.lock`;
  const canonicalParent = path.dirname(canonical);
  assertNoAlternateDataStream(lockPath, UNSAFE_LOCK_PATH_MESSAGE);
  for (let attempt = 0; ; attempt += 1) {
    await assertSafeLockEntryOrAbsent(lockPath, canonicalParent);
    try {
      return await lockfile.lock(canonical, {
        stale: LOCK_STALE_MS,
        update: LOCK_UPDATE_MS,
        retries: 0,
        fs: safeLockFs,
        onCompromised: (error) => {
          state.error = error;
        },
      });
    } catch (error) {
      if (error instanceof UnsafeDirectoryError) {
        throw error;
      }
      await assertSafeLockEntryOrAbsent(lockPath, canonicalParent);
      if (!isNodeError(error, "ELOCKED") || attempt >= LOCK_MAX_RETRIES) {
        throw error;
      }
      await sleep(LOCK_RETRY_DELAY_MS);
    }
  }
}

function isWindowsShortName(name: string): boolean {
  const dot = name.indexOf(".");
  const stem = dot === -1 ? name : name.slice(0, dot);
  const ext = dot === -1 ? "" : name.slice(dot + 1);
  if (ext.includes(".") || ext.length > 3 || stem.length > 8) return false;
  return /^[^\\/:*?"<>|]+~\d+$/u.test(stem);
}

const MAX_TRANSIENT_UNLINK_ATTEMPTS = 16;

async function verifyCanonicalEntry(
  candidate: string,
  expectedKind: "directory" | "file",
  errorMessage: string,
  knownCanonicalParent?: string,
): Promise<{ readonly path: string; readonly stat: BigIntStats }> {
  if (candidate.trim() === "") {
    throw new UnsafeDirectoryError(errorMessage);
  }
  assertNoAlternateDataStream(candidate, errorMessage);
  if (knownCanonicalParent !== undefined) {
    assertNoAlternateDataStream(knownCanonicalParent, errorMessage);
  }
  // Resolve first so trailing slashes cannot follow a symlink during lstat on POSIX.
  const resolved = path.resolve(candidate);
  assertNoAlternateDataStream(resolved, errorMessage);
  const matchesKind = (stat: BigIntStats) =>
    expectedKind === "directory" ? stat.isDirectory() : stat.isFile();
  for (let attempt = 1; ; attempt += 1) {
    const metadata = await fs.lstat(resolved, { bigint: true });
    if (!matchesKind(metadata) || metadata.isSymbolicLink()) {
      throw new UnsafeDirectoryError(errorMessage);
    }
    if (expectedKind === "file") {
      if (
        typeof metadata.nlink === "bigint" &&
        metadata.nlink === 0n &&
        attempt < MAX_TRANSIENT_UNLINK_ATTEMPTS
      ) {
        if (attempt >= 4) await sleep(1);
        continue;
      }
      assertSingleLinkRegularFile(metadata, errorMessage);
    }
    try {
      // Some Windows reparse points report isSymbolicLink=false.
      await fs.readlink(resolved);
      throw new UnsafeDirectoryError(errorMessage);
    } catch (error) {
      if (!isNonLinkReadlinkError(error)) throw error;
    }
    const canonicalParent =
      knownCanonicalParent ?? (await fs.realpath(path.dirname(resolved)));
    assertNoAlternateDataStream(canonicalParent, errorMessage);
    const canonical = await fs.realpath(resolved);
    assertNoAlternateDataStream(canonical, errorMessage);
    // Compare the target entry's canonical parent, file identity, and entry name.
    // Ancestor symlinks, platform aliases such as macOS /var, and Windows 8.3
    // short names for the same inode are allowed; sibling reparse points are not.
    if (
      comparablePath(path.resolve(path.dirname(canonical))) !==
      comparablePath(path.resolve(canonicalParent))
    ) {
      throw new UnsafeDirectoryError(errorMessage);
    }
    const canonicalMetadata = await fs.lstat(canonical, { bigint: true });
    if (!matchesKind(canonicalMetadata) || canonicalMetadata.isSymbolicLink()) {
      throw new UnsafeDirectoryError(errorMessage);
    }
    if (expectedKind === "file") {
      if (
        typeof canonicalMetadata.nlink === "bigint" &&
        canonicalMetadata.nlink === 0n &&
        attempt < MAX_TRANSIENT_UNLINK_ATTEMPTS
      ) {
        if (attempt >= 4) await sleep(1);
        continue;
      }
      assertSingleLinkRegularFile(canonicalMetadata, errorMessage);
    }
    if (
      typeof metadata.dev !== "bigint" ||
      typeof metadata.ino !== "bigint" ||
      typeof canonicalMetadata.dev !== "bigint" ||
      typeof canonicalMetadata.ino !== "bigint" ||
      metadata.dev !== canonicalMetadata.dev ||
      metadata.ino !== canonicalMetadata.ino
    ) {
      throw new UnsafeDirectoryError(errorMessage);
    }
    const metaHasId = hasFileIdentity(metadata);
    const canonicalHasId = hasFileIdentity(canonicalMetadata);
    if (metaHasId !== canonicalHasId) {
      throw new UnsafeDirectoryError(errorMessage);
    }
    const sameFileIdentity =
      metaHasId &&
      canonicalHasId &&
      metadata.dev === canonicalMetadata.dev &&
      metadata.ino === canonicalMetadata.ino;
    const resolvedName = path.basename(resolved);
    const canonicalName = path.basename(canonical);
    const allowShortName =
      process.platform === "win32" &&
      sameFileIdentity &&
      isWindowsShortName(resolvedName);
    const allowDarwinCaseFold =
      process.platform === "darwin" &&
      sameFileIdentity &&
      canonicalName.toLowerCase() === resolvedName.toLowerCase();
    if (
      !allowShortName &&
      !allowDarwinCaseFold &&
      comparablePath(canonicalName) !== comparablePath(resolvedName)
    ) {
      throw new UnsafeDirectoryError(errorMessage);
    }
    return { path: canonical, stat: metadata };
  }
}

/** Resolve a directory only when the entry itself is real and stays in its canonical parent. */
export async function canonicalRealDirectory(
  candidate: string,
  errorMessage: string,
  knownCanonicalParent?: string,
): Promise<string> {
  return (
    await verifyCanonicalEntry(
      candidate,
      "directory",
      errorMessage,
      knownCanonicalParent,
    )
  ).path;
}

/** Resolve a regular file only when the entry itself is real and stays in its canonical parent. */
export async function canonicalRealFile(
  candidate: string,
  errorMessage: string,
  knownCanonicalParent?: string,
): Promise<{ readonly path: string; readonly stat: BigIntStats }> {
  return verifyCanonicalEntry(
    candidate,
    "file",
    errorMessage,
    knownCanonicalParent,
  );
}

/** One lock protocol for HTTP workers and standalone Wiki/Raw CLIs. */
export async function withDirectoryLock<T>(
  directory: string,
  operation: () => Promise<T>,
): Promise<T> {
  if (directory.trim() === "") {
    throw new UnsafeDirectoryError("A Wiki write directory cannot be empty");
  }
  assertNoAlternateDataStream(directory, "Unsafe Wiki write directory");
  const resolved = path.resolve(directory);
  assertNoAlternateDataStream(resolved, "Unsafe Wiki write directory");
  const queueKey = comparablePath(resolved);
  const previous = operations.get(queueKey) ?? Promise.resolve();
  const current = previous
    .catch(() => undefined)
    .then(async () => {
      await fs.mkdir(resolved, { recursive: true });
      const canonical = await canonicalRealDirectory(
        resolved,
        "A Wiki write directory cannot be a symbolic link",
      );
      const state: LockOwnership = {
        directory: resolved,
        canonicalDirectory: canonical,
      };
      const release = await acquireDirectoryLock(canonical, state);
      try {
        return await ownership.run(state, async () => {
          const result = await operation();
          assertDirectoryLock();
          return result;
        });
      } finally {
        if (!state.error) await release();
      }
    });
  operations.set(queueKey, current);
  try {
    return await current;
  } finally {
    if (operations.get(queueKey) === current) operations.delete(queueKey);
  }
}
