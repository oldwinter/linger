import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";

import { isNodeError } from "@linger/service-kit";

import {
  assertSafeSingleSegment,
  isSafeSingleSegment,
  matchesIdentity,
  removeConfinedDirTreeDirFd,
  renameConfinedEntryInDirFd,
  withPinnedDirFd,
  writeConfinedFileInDirFd,
  type EntryIdentity,
} from "./confined-dirfd-ops.js";
import {
  assertRegularSingleLinkStat,
  assertValidMaxBytes,
  ConfinedFileConcurrentReplaceError,
  ConfinedFileTooLargeError,
  ensureConfinedParentDir,
  ensureConfinedParentDirSync,
  hardenConfinedDirMode,
  hardenConfinedDirModeSync,
  isCanonicalPathStrictlyInsideRoot,
  parseConfinedFilePath,
  pinParentDir,
  verifyLinuxFdConfinement,
  verifyLinuxFdConfinementSync,
  verifyParentConfinement,
  verifyParentConfinementSync,
  type PinnedParentDir,
} from "./confined-path-pin.js";

const NOFOLLOW =
  process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0);

const DIR_OPEN_FLAGS_SYNC =
  fsConstants.O_RDONLY |
  (fsConstants.O_DIRECTORY ?? 0) |
  NOFOLLOW |
  (fsConstants.O_NONBLOCK ?? 0);

const OPEN_READ_NOFOLLOW_FLAGS_SYNC =
  fsConstants.O_RDONLY | NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0);

const OPEN_EXCLUSIVE_WRITE_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  NOFOLLOW |
  (fsConstants.O_NONBLOCK ?? 0);

const OPEN_APPEND_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_APPEND |
  fsConstants.O_CREAT |
  NOFOLLOW |
  (fsConstants.O_NONBLOCK ?? 0);

const lstatBigIntSync = (targetPath: string): BigIntStats =>
  lstatSync(targetPath, { bigint: true });

const openFdSync = (
  targetPath: string,
  flags: number,
  mode?: number,
): number =>
  mode === undefined
    ? openSync(targetPath, flags)
    : openSync(targetPath, flags, mode);

const fstatBigIntSync = (fd: number): BigIntStats =>
  fstatSync(fd, { bigint: true });

const fchmodFdSync = (fd: number, mode: number): void => {
  fchmodSync(fd, mode);
};

const closeFdBestEffortSync = (fd: number): void => {
  try {
    closeSync(fd);
  } catch {
    // Ignore close failure while unwinding.
  }
};

const renamePathSync = (srcPath: string, dstPath: string): void => {
  renameSync(srcPath, dstPath);
};

const unlinkPathSync = (targetPath: string): void => {
  unlinkSync(targetPath);
};

export interface WriteConfinedFileAtomicOptions {
  readonly maxBytes?: number;
  readonly label?: string;
  readonly dirMode?: number;
  readonly fileMode?: number;
  readonly enforceDirMode?: boolean;
  readonly pinnedParent?: PinnedParentDir;
  readonly linuxFdCheck?: {
    readonly platform?: NodeJS.Platform;
    readonly readlink?: (targetPath: string) => Promise<string>;
  };
}

export interface WriteConfinedFileAtomicSyncOptions {
  readonly maxBytes?: number;
  readonly label?: string;
  readonly dirMode?: number;
  readonly fileMode?: number;
  readonly enforceDirMode?: boolean;
  readonly pinnedParent?: PinnedParentDir;
  readonly linuxFdCheck?: {
    readonly platform?: NodeJS.Platform;
    readonly readlinkSync?: (targetPath: string) => string;
  };
}

export interface AppendConfinedFileOptions {
  readonly maxBytes?: number;
  readonly label?: string;
  readonly dirMode?: number;
  readonly fileMode?: number;
  readonly enforceDirMode?: boolean;
  readonly pinnedParent?: PinnedParentDir;
  readonly linuxFdCheck?: {
    readonly platform?: NodeJS.Platform;
    readonly readlink?: (targetPath: string) => Promise<string>;
  };
}

export interface PinnedDirFdSync {
  readonly pinned: PinnedParentDir;
  readonly fd: number | undefined;
  readonly dirPath: string;
  entryPath(segment: string, label?: string): string;
  lstatEntry(segment: string, label?: string): BigIntStats | undefined;
  verifyStillConfined(label?: string): void;
  hardenOwnerOnlyMode(label?: string): void;
}

export interface UnlinkConfinedEntrySyncOptions {
  readonly label?: string;
  readonly expectedIdentity?: EntryIdentity;
  /**
   * When true alongside `expectedIdentity`, allows unlinking a regular file
   * whose `(dev, ino)` matches `expectedIdentity` even when `nlink > 1n`
   * (used for cleaning up a staging temp path immediately after `linkSync`).
   */
  readonly allowHardlinkedExpectedIdentity?: boolean;
}

export interface RenameConfinedEntrySyncOptions {
  readonly label?: string;
  readonly expectedIdentity?: EntryIdentity;
  readonly disallowOverwrite?: boolean;
  /** Test-only hook invoked after final pre-rename lstat, right before rename. */
  readonly beforeRename?: () => void;
}

export interface RemoveConfinedDirTreeOptions {
  /**
   * When true, descendant symlink entries inside the confined target directory
   * are unlinked directly without ever traversing or modifying their targets.
   * The target directory itself and all traversed parent directories must
   * still be real symlink-free directories. Defaults to false (throw on any
   * descendant symlink).
   */
  readonly unlinkDescendantSymlinks?: boolean;
  readonly expectedIdentity?: EntryIdentity;
}

function assertWritableTargetPathSync(
  resolvedTarget: string,
  label: string,
): void {
  try {
    const stat = lstatBigIntSync(resolvedTarget);
    assertRegularSingleLinkStat(stat, label);
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) {
      throw error;
    }
  }
}

function verifyDirFdStillConfinedSync(
  fd: number | undefined,
  pinned: PinnedParentDir,
  label: string,
): void {
  if (fd !== undefined) {
    const fdStat = fstatBigIntSync(fd);
    if (
      !fdStat.isDirectory() ||
      fdStat.dev !== pinned.dev ||
      fdStat.ino !== pinned.ino
    ) {
      throw new Error(`${label} parent directory identity changed`);
    }
    if (process.platform === "linux") {
      verifyLinuxFdConfinementSync(fd, pinned.canonicalPath, {
        mode: "exclusive_write",
        label,
      });
      return;
    }
  }
  verifyParentConfinementSync(pinned.parentDir, pinned, label);
}

/**
 * Synchronously pins `pinned` to an open `O_DIRECTORY | O_NOFOLLOW |
 * O_NONBLOCK` file descriptor on POSIX and invokes `fn` with Linux
 * `/proc/self/fd/<dirfd>/<basename>` entry addressing, always closing the
 * descriptor in `finally`.
 */
export function withPinnedDirFdSync<T>(
  pinned: PinnedParentDir,
  label: string,
  fn: (dirFd: PinnedDirFdSync) => T,
): T {
  verifyParentConfinementSync(pinned.parentDir, pinned, label);
  let fd: number | undefined;
  if (process.platform !== "win32") {
    try {
      fd = openFdSync(pinned.canonicalPath, DIR_OPEN_FLAGS_SYNC);
    } catch (error) {
      if (isNodeError(error, "ELOOP")) {
        throw new Error(`${label} directory must not be a symlink`, {
          cause: error,
        });
      }
      throw error;
    }
  }
  try {
    verifyDirFdStillConfinedSync(fd, pinned, label);
    const useProcFd = process.platform === "linux" && fd !== undefined;
    const dirPath = useProcFd
      ? `/proc/self/fd/${String(fd)}`
      : pinned.canonicalPath;
    const sep = useProcFd ? "/" : path.sep;
    const dirFd: PinnedDirFdSync = {
      pinned,
      fd,
      dirPath,
      entryPath(segment: string, segLabel = label): string {
        assertSafeSingleSegment(segment, segLabel);
        return `${dirPath}${sep}${segment}`;
      },
      lstatEntry(segment: string, segLabel = label): BigIntStats | undefined {
        verifyDirFdStillConfinedSync(fd, pinned, segLabel);
        try {
          return lstatBigIntSync(this.entryPath(segment, segLabel));
        } catch (error) {
          if (isNodeError(error, "ENOENT") || isNodeError(error, "ENOTDIR")) {
            return undefined;
          }
          throw error;
        }
      },
      verifyStillConfined(checkLabel = label): void {
        verifyDirFdStillConfinedSync(fd, pinned, checkLabel);
      },
      hardenOwnerOnlyMode(modeLabel = label): void {
        if (process.platform === "win32" || fd === undefined) return;
        verifyDirFdStillConfinedSync(fd, pinned, modeLabel);
        const mode = Number(fstatBigIntSync(fd).mode) & 0o777;
        if ((mode & 0o077) !== 0) {
          fchmodFdSync(fd, mode & 0o700);
        }
      },
    };
    return fn(dirFd);
  } finally {
    if (fd !== undefined) {
      closeFdBestEffortSync(fd);
    }
  }
}

function assertUnlinkableRegularStat(
  stat: BigIntStats,
  label: string,
  options: UnlinkConfinedEntrySyncOptions,
): void {
  if (
    options.allowHardlinkedExpectedIdentity &&
    options.expectedIdentity !== undefined
  ) {
    if (stat.isSymbolicLink()) {
      throw new Error(`${label} must not be a symlink`);
    }
    if (!stat.isFile()) {
      throw new Error(`${label} must be a regular file`);
    }
    if (!matchesIdentity(stat, options.expectedIdentity)) {
      throw new Error(`${label} identity changed before unlink`);
    }
    return;
  }
  assertRegularSingleLinkStat(stat, label);
  if (!matchesIdentity(stat, options.expectedIdentity)) {
    throw new Error(`${label} identity changed before unlink`);
  }
}

/**
 * Unlinks a single-link regular file inside an already-open `PinnedDirFdSync`
 * through `/proc/self/fd/<dirfd>/<baseName>` on Linux, verifying confinement
 * right before the final `lstat` so `lstat -> unlinkSync` executes back-to-back.
 */
export function unlinkConfinedEntryInDirFdSync(
  dirFd: PinnedDirFdSync,
  baseName: string,
  options: UnlinkConfinedEntrySyncOptions = {},
): "deleted" | "already_absent" {
  const label = options.label ?? "Target";
  assertSafeSingleSegment(baseName, label);
  const entryPath = dirFd.entryPath(baseName, label);
  dirFd.verifyStillConfined(label);
  let finalStat: BigIntStats;
  try {
    finalStat = lstatBigIntSync(entryPath);
  } catch (error) {
    if (isNodeError(error, "ENOENT") || isNodeError(error, "ENOTDIR")) {
      return "already_absent";
    }
    throw error;
  }
  assertUnlinkableRegularStat(finalStat, label, options);
  try {
    unlinkPathSync(entryPath);
    return "deleted";
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return "already_absent";
    throw error;
  }
}

export function unlinkConfinedEntryInPinnedDirSync(
  pinned: PinnedParentDir,
  baseName: string,
  options: UnlinkConfinedEntrySyncOptions = {},
): "deleted" | "already_absent" {
  const label = options.label ?? "Target";
  return withPinnedDirFdSync(pinned, label, (dirFd) =>
    unlinkConfinedEntryInDirFdSync(dirFd, baseName, options),
  );
}

/**
 * Renames a single-link regular file to a sibling name inside an already-open
 * `PinnedDirFdSync` through `/proc/self/fd/<dirfd>/<name>` on Linux, pinning
 * an open source fd across rename on POSIX and verifying post-rename destination
 * `(dev, ino)` parity.
 */
export function renameConfinedEntryInDirFdSync(
  dirFd: PinnedDirFdSync,
  srcBaseName: string,
  dstBaseName: string,
  options: RenameConfinedEntrySyncOptions = {},
): boolean {
  const label = options.label ?? "Target";
  if (
    !isSafeSingleSegment(srcBaseName) ||
    !isSafeSingleSegment(dstBaseName) ||
    srcBaseName === dstBaseName
  ) {
    return false;
  }
  const srcPath = dirFd.entryPath(srcBaseName, label);
  const dstPath = dirFd.entryPath(dstBaseName, label);
  dirFd.verifyStillConfined(label);
  let preStat: BigIntStats;
  try {
    preStat = lstatBigIntSync(srcPath);
  } catch (error) {
    if (isNodeError(error, "ENOENT") || isNodeError(error, "ENOTDIR")) {
      return false;
    }
    throw error;
  }
  assertRegularSingleLinkStat(preStat, label);
  if (!matchesIdentity(preStat, options.expectedIdentity)) return false;

  try {
    const dstStat = lstatBigIntSync(dstPath);
    if (options.disallowOverwrite) return false;
    assertRegularSingleLinkStat(dstStat, label);
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) {
      if (options.disallowOverwrite) return false;
      throw error;
    }
  }

  let srcFd: number | undefined;
  try {
    let expectedId: EntryIdentity = { dev: preStat.dev, ino: preStat.ino };
    if (process.platform !== "win32") {
      try {
        srcFd = openFdSync(srcPath, OPEN_READ_NOFOLLOW_FLAGS_SYNC);
      } catch (error) {
        if (isNodeError(error, "ENOENT")) return false;
        if (isNodeError(error, "ELOOP")) {
          throw new Error(`${label} must not be a symlink`, { cause: error });
        }
        throw error;
      }
      const fdStat = fstatBigIntSync(srcFd);
      assertRegularSingleLinkStat(fdStat, label);
      if (!matchesIdentity(fdStat, expectedId)) {
        throw new Error(`${label} source identity changed before rename`);
      }
      verifyLinuxFdConfinementSync(
        srcFd,
        path.join(dirFd.pinned.canonicalPath, srcBaseName),
        { mode: "exclusive_write", label },
      );
      expectedId = { dev: fdStat.dev, ino: fdStat.ino };
    }

    dirFd.verifyStillConfined(label);
    let finalSrc: BigIntStats;
    try {
      finalSrc = lstatBigIntSync(srcPath);
    } catch (error) {
      if (isNodeError(error, "ENOENT") || isNodeError(error, "ENOTDIR")) {
        return false;
      }
      throw error;
    }
    assertRegularSingleLinkStat(finalSrc, label);
    if (!matchesIdentity(finalSrc, expectedId)) {
      throw new Error(`${label} source identity changed before rename`);
    }
    options.beforeRename?.();
    renamePathSync(srcPath, dstPath);

    let postDst: BigIntStats;
    try {
      postDst = lstatBigIntSync(dstPath);
    } catch (error) {
      throw new Error(`${label} destination missing after rename`, {
        cause: error,
      });
    }
    assertRegularSingleLinkStat(postDst, `${label} destination`);
    if (!matchesIdentity(postDst, expectedId)) {
      throw new Error(`${label} destination identity mismatch after rename`);
    }
    return true;
  } finally {
    if (srcFd !== undefined) closeFdBestEffortSync(srcFd);
  }
}

export function renameConfinedSiblingFileSync(
  pinned: PinnedParentDir,
  srcBaseName: string,
  dstBaseName: string,
  options: RenameConfinedEntrySyncOptions = {},
): boolean {
  const label = options.label ?? "Target";
  return withPinnedDirFdSync(pinned, label, (dirFd) =>
    renameConfinedEntryInDirFdSync(dirFd, srcBaseName, dstBaseName, options),
  );
}

/**
 * Atomically writes `payload` to `targetPath` while pinning the parent
 * directory `(canonicalPath, dev, ino)` and executing temp creation, rename,
 * and error cleanup through an open dirfd (`/proc/self/fd/<dirfd>` on Linux).
 */
export async function writeConfinedFileAtomic(
  targetPath: string,
  payload: string | Buffer,
  options: WriteConfinedFileAtomicOptions = {},
): Promise<void> {
  const label = options.label ?? "Target";
  const dirMode = options.dirMode ?? 0o700;
  const fileMode = options.fileMode ?? 0o600;
  const { parentDir, baseName } = parseConfinedFilePath(targetPath, label);
  const payloadBuf = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(payload, "utf8");
  if (options.maxBytes !== undefined) {
    assertValidMaxBytes(options.maxBytes, label);
    if (payloadBuf.byteLength > options.maxBytes) {
      throw new ConfinedFileTooLargeError(
        label,
        payloadBuf.byteLength,
        options.maxBytes,
      );
    }
  }

  let pinnedParent: PinnedParentDir;
  if (options.pinnedParent) {
    await verifyParentConfinement(parentDir, options.pinnedParent, label);
    pinnedParent = options.pinnedParent;
  } else {
    pinnedParent = await ensureConfinedParentDir(parentDir, label, dirMode);
  }
  if (options.enforceDirMode) {
    await hardenConfinedDirMode(pinnedParent, dirMode, label);
  }

  await withPinnedDirFd(pinnedParent, label, (dirFd) =>
    writeConfinedFileInDirFd(dirFd, baseName, payloadBuf, {
      label,
      fileMode,
      openViaParentPath: true,
      ...(options.linuxFdCheck ? { linuxFdCheck: options.linuxFdCheck } : {}),
    }),
  );
}

/**
 * Synchronous mirror of `writeConfinedFileAtomic`: anchors temp creation,
 * rename, and cleanup to an open dirfd (`/proc/self/fd/<dirfd>` on Linux),
 * never calls `O_TRUNC` on `targetPath`, and rejects symlinks, hardlinks, and
 * FIFOs fail-closed.
 */
export function writeConfinedFileAtomicSync(
  targetPath: string,
  payload: string | Buffer,
  options: WriteConfinedFileAtomicSyncOptions = {},
): void {
  const label = options.label ?? "Target";
  const dirMode = options.dirMode ?? 0o700;
  const fileMode = options.fileMode ?? 0o600;
  const { parentDir, baseName } = parseConfinedFilePath(targetPath, label);
  const payloadBuf = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(payload, "utf8");
  if (options.maxBytes !== undefined) {
    assertValidMaxBytes(options.maxBytes, label);
    if (payloadBuf.byteLength > options.maxBytes) {
      throw new ConfinedFileTooLargeError(
        label,
        payloadBuf.byteLength,
        options.maxBytes,
      );
    }
  }

  let pinnedParent: PinnedParentDir;
  if (options.pinnedParent) {
    verifyParentConfinementSync(parentDir, options.pinnedParent, label);
    pinnedParent = options.pinnedParent;
  } else {
    pinnedParent = ensureConfinedParentDirSync(parentDir, label, dirMode);
  }
  if (options.enforceDirMode) {
    hardenConfinedDirModeSync(pinnedParent, dirMode, label);
  }

  withPinnedDirFdSync(pinnedParent, label, (dirFd) => {
    const targetEntry = dirFd.entryPath(baseName, label);
    assertWritableTargetPathSync(targetEntry, label);

    const tmpBase = `.${baseName}.${randomUUID()}.tmp`;
    const tmpEntry = dirFd.entryPath(tmpBase, label);
    const expectedCanonicalTmpPath = path.join(
      pinnedParent.canonicalPath,
      tmpBase,
    );

    let fd: number;
    try {
      fd = openFdSync(tmpEntry, OPEN_EXCLUSIVE_WRITE_FLAGS, fileMode);
    } catch (error) {
      if (isNodeError(error, "ELOOP")) {
        throw new Error(`${label} must not be a symlink`, { cause: error });
      }
      throw error;
    }

    let tmpCreated = true;
    let skipCleanupUnlink = false;
    let tmpIdentity: EntryIdentity | undefined;
    try {
      try {
        const fdStat = fstatBigIntSync(fd);
        assertRegularSingleLinkStat(fdStat, `${label} temporary file`);
        verifyLinuxFdConfinementSync(fd, expectedCanonicalTmpPath, {
          mode: "exclusive_write",
          label,
          ...options.linuxFdCheck,
        });
        dirFd.verifyStillConfined(label);
        const tmpLstat = lstatBigIntSync(tmpEntry);
        assertRegularSingleLinkStat(tmpLstat, label);
        if (tmpLstat.dev !== fdStat.dev || tmpLstat.ino !== fdStat.ino) {
          throw new Error(`${label} temporary file identity mismatch`);
        }
        tmpIdentity = { dev: fdStat.dev, ino: fdStat.ino };
        if (process.platform !== "win32") {
          fchmodFdSync(fd, fileMode);
        }
        let offset = 0;
        while (offset < payloadBuf.byteLength) {
          const bytesWritten = writeSync(
            fd,
            payloadBuf,
            offset,
            payloadBuf.byteLength - offset,
            offset,
          );
          if (bytesWritten <= 0) {
            throw new Error(`${label} short write while persisting file`);
          }
          offset += bytesWritten;
        }
        fsyncSync(fd);
      } finally {
        closeFdBestEffortSync(fd);
      }

      dirFd.verifyStillConfined(label);
      assertWritableTargetPathSync(targetEntry, label);
      const preRenameTmpStat = lstatBigIntSync(tmpEntry);
      assertRegularSingleLinkStat(preRenameTmpStat, label);
      if (!tmpIdentity || !matchesIdentity(preRenameTmpStat, tmpIdentity)) {
        skipCleanupUnlink = true;
        throw new Error(`${label} temporary file changed before rename`);
      }
      dirFd.verifyStillConfined(label);
      renamePathSync(tmpEntry, targetEntry);
      tmpCreated = false;
    } catch (error) {
      if (tmpCreated && !skipCleanupUnlink && tmpIdentity) {
        try {
          unlinkConfinedEntryInDirFdSync(dirFd, tmpBase, {
            label,
            expectedIdentity: tmpIdentity,
          });
        } catch {
          // Preserve the original failure and never unlink outside the confined dir.
        }
      }
      throw error;
    }
  });
}

/**
 * Confined async append using `O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW |
 * O_NONBLOCK`, verifying parent pinning, single-link regular file stat, Linux
 * `/proc/self/fd` exact dentry equality, and post-open `lstat` `(dev, ino)`
 * parity before writing a single byte.
 */
export async function appendConfinedFile(
  targetPath: string,
  payload: string | Buffer,
  options: AppendConfinedFileOptions = {},
): Promise<void> {
  const label = options.label ?? "Target";
  const dirMode = options.dirMode ?? 0o700;
  const fileMode = options.fileMode ?? 0o600;
  const { resolvedPath, parentDir, baseName } = parseConfinedFilePath(
    targetPath,
    label,
  );
  const payloadBuf = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(payload, "utf8");
  if (options.maxBytes !== undefined) {
    assertValidMaxBytes(options.maxBytes, label);
    if (payloadBuf.byteLength > options.maxBytes) {
      throw new ConfinedFileTooLargeError(
        label,
        payloadBuf.byteLength,
        options.maxBytes,
      );
    }
  }

  let pinnedParent: PinnedParentDir;
  if (options.pinnedParent) {
    await verifyParentConfinement(parentDir, options.pinnedParent, label);
    pinnedParent = options.pinnedParent;
  } else {
    pinnedParent = await ensureConfinedParentDir(parentDir, label, dirMode);
  }
  if (options.enforceDirMode) {
    await hardenConfinedDirMode(pinnedParent, dirMode, label);
  }
  const expectedCanonicalFilePath = path.join(
    pinnedParent.canonicalPath,
    baseName,
  );

  let preStat: BigIntStats | undefined;
  try {
    preStat = await lstat(resolvedPath, { bigint: true });
    assertRegularSingleLinkStat(preStat, label);
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) {
      throw error;
    }
  }
  await verifyParentConfinement(parentDir, pinnedParent, label);

  let handle;
  try {
    handle = await open(resolvedPath, OPEN_APPEND_FLAGS, fileMode);
  } catch (error) {
    if (isNodeError(error, "ELOOP")) {
      throw new Error(`${label} must not be a symlink`, { cause: error });
    }
    if (isNodeError(error, "ENXIO")) {
      throw new Error(`${label} must be a regular file`, { cause: error });
    }
    throw error;
  }

  try {
    const fdStat = await handle.stat({ bigint: true });
    if (!fdStat.isFile()) {
      throw new Error(`${label} must be a regular file`);
    }
    if (fdStat.nlink !== 1n) {
      throw new Error(`${label} must not be hard-linked`);
    }
    if (preStat && (fdStat.dev !== preStat.dev || fdStat.ino !== preStat.ino)) {
      throw new ConfinedFileConcurrentReplaceError(label);
    }

    await verifyLinuxFdConfinement(handle.fd, expectedCanonicalFilePath, {
      mode: "exclusive_write",
      label,
      ...options.linuxFdCheck,
    });
    await verifyParentConfinement(parentDir, pinnedParent, label);

    const postStat = await lstat(resolvedPath, { bigint: true });
    assertRegularSingleLinkStat(postStat, label);
    if (postStat.dev !== fdStat.dev || postStat.ino !== fdStat.ino) {
      throw new Error(`${label} identity changed after open`);
    }
    await verifyParentConfinement(parentDir, pinnedParent, label);

    if (process.platform !== "win32") {
      await handle.chmod(fileMode);
    }

    let offset = 0;
    while (offset < payloadBuf.byteLength) {
      const { bytesWritten } = await handle.write(
        payloadBuf,
        offset,
        payloadBuf.byteLength - offset,
        null,
      );
      if (bytesWritten <= 0) {
        throw new Error(`${label} short write while appending file`);
      }
      offset += bytesWritten;
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Safely renames an existing single-link regular file to a new sibling name
 * inside the same pinned parent dirfd (used for corrupt-file quarantine and
 * ledger rollover).
 */
export async function renameConfinedSiblingFile(
  targetPath: string,
  destinationBaseName: string,
  label = "Target",
): Promise<boolean> {
  if (!isSafeSingleSegment(destinationBaseName)) {
    return false;
  }
  const { parentDir, baseName } = parseConfinedFilePath(targetPath, label);
  if (baseName === destinationBaseName) {
    return false;
  }
  const pinnedParent = await pinParentDir(parentDir, label);
  return withPinnedDirFd(pinnedParent, label, (dirFd) =>
    renameConfinedEntryInDirFd(dirFd, baseName, destinationBaseName, {
      label,
      expectedKind: "file",
      disallowOverwrite: true,
    }),
  );
}

/**
 * Pins a direct child directory `segment` under an already-pinned parent,
 * returning `undefined` when absent and throwing if the parent drifted, the
 * child is a symlink or non-directory, or canonical resolution escapes parent.
 */
export async function pinConfinedChildDir(
  pinnedParent: PinnedParentDir,
  segment: string,
  label = "Target",
): Promise<PinnedParentDir | undefined> {
  assertSafeSingleSegment(segment, label);
  await verifyParentConfinement(pinnedParent.parentDir, pinnedParent, label);
  const childPath = path.join(pinnedParent.parentDir, segment);
  let childStat: BigIntStats;
  try {
    childStat = await lstat(childPath, { bigint: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT") || isNodeError(error, "ENOTDIR")) {
      return undefined;
    }
    throw error;
  }
  if (childStat.isSymbolicLink()) {
    throw new Error(`${label} directory must not be a symlink`);
  }
  if (!childStat.isDirectory()) {
    throw new Error(`${label} path must be a directory`);
  }
  const pinnedChild = await pinParentDir(childPath, label);
  if (
    pinnedChild.dev !== childStat.dev ||
    pinnedChild.ino !== childStat.ino ||
    !isCanonicalPathStrictlyInsideRoot(
      pinnedParent.canonicalPath,
      pinnedChild.canonicalPath,
    )
  ) {
    throw new Error(`${label} directory escaped confined path`);
  }
  await verifyParentConfinement(pinnedParent.parentDir, pinnedParent, label);
  return pinnedChild;
}

/**
 * Safely removes a direct child directory `segment` under `pinnedParent`
 * anchored to an open parent dirfd (`/proc/self/fd/<dirfd>` on Linux) without
 * ever traversing symlinks or running blind recursive `rm`.
 */
export async function removeConfinedDirTree(
  pinnedParent: PinnedParentDir,
  segment: string,
  label = "Target",
  options: RemoveConfinedDirTreeOptions = {},
): Promise<boolean> {
  return removeConfinedDirTreeDirFd(pinnedParent, segment, label, options);
}
