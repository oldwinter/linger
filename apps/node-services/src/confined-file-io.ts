import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { lstat, open, rename, unlink } from "node:fs/promises";
import path from "node:path";

import { isNodeError } from "@linger/service-kit";

import {
  assertRegularSingleLinkStat,
  assertValidMaxBytes,
  ConfinedFileConcurrentReplaceError,
  ConfinedFileTooLargeError,
  ensureConfinedParentDir,
  hasAsciiControlChars,
  parseConfinedFilePath,
  pinParentDir,
  pinParentDirSync,
  verifyLinuxFdConfinement,
  verifyLinuxFdConfinementSync,
  verifyParentConfinement,
  verifyParentConfinementSync,
  type PinnedParentDir,
} from "./confined-path-pin.js";

export {
  assertNoSymlinkAncestors,
  assertNoSymlinkAncestorsSync,
  ConfinedFileConcurrentReplaceError,
  ConfinedFileTooLargeError,
  ensureConfinedParentDir,
  ensureConfinedParentDirSync,
  pinParentDir,
  pinParentDirSync,
  verifyLinuxFdConfinement,
  verifyLinuxFdConfinementSync,
  verifyParentConfinement,
  verifyParentConfinementSync,
  type LinuxFdConfinementMode,
  type LinuxFdConfinementOptions,
  type LinuxFdConfinementSyncOptions,
  type PinnedParentDir,
} from "./confined-path-pin.js";

const DEFAULT_READ_CHUNK_BYTES = 64 * 1024;
const OPEN_READ_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);
const OPEN_EXCLUSIVE_WRITE_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

export interface ReadConfinedFileOptions {
  readonly maxBytes: number;
  readonly label?: string;
  readonly allowEmpty?: boolean;
  readonly pinnedParent?: PinnedParentDir;
  readonly linuxFdCheck?: {
    readonly platform?: NodeJS.Platform;
    readonly readlink?: (targetPath: string) => Promise<string>;
  };
}

export interface ReadConfinedFileSyncOptions {
  readonly maxBytes: number;
  readonly label?: string;
  readonly allowEmpty?: boolean;
  readonly pinnedParent?: PinnedParentDir;
  readonly linuxFdCheck?: {
    readonly platform?: NodeJS.Platform;
    readonly readlinkSync?: (targetPath: string) => string;
  };
}

export interface ConfinedReadResult {
  readonly content: string;
  readonly stat: BigIntStats;
  readonly pinnedParent: PinnedParentDir;
}

export interface ConfinedStatResult {
  readonly stat: BigIntStats;
  readonly pinnedParent: PinnedParentDir;
}

export interface WriteConfinedFileAtomicOptions {
  readonly maxBytes?: number;
  readonly label?: string;
  readonly dirMode?: number;
  readonly fileMode?: number;
  readonly linuxFdCheck?: {
    readonly platform?: NodeJS.Platform;
    readonly readlink?: (targetPath: string) => Promise<string>;
  };
}

/**
 * Synchronously validates ancestor confinement and stats a single-link regular
 * file without opening it.
 */
export function statConfinedRegularFileSync(
  filePath: string,
  options: {
    readonly maxBytes: number;
    readonly label?: string;
    readonly allowEmpty?: boolean;
  },
): ConfinedStatResult {
  const label = options.label ?? "Target";
  assertValidMaxBytes(options.maxBytes, label);
  const { resolvedPath, parentDir } = parseConfinedFilePath(filePath, label);
  const pinnedParent = pinParentDirSync(parentDir, label);
  const stat = lstatSync(resolvedPath, { bigint: true });
  assertRegularSingleLinkStat(
    stat,
    label,
    options.maxBytes,
    options.allowEmpty ?? true,
  );
  verifyParentConfinementSync(parentDir, pinnedParent, label);
  return { stat, pinnedParent };
}

/**
 * Opens and reads a confined single-link regular file asynchronously using
 * `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, verifying parent pinning, BigInt
 * `(dev, ino, nlink)` parity before and after open, Linux `/proc/self/fd`
 * dentry confinement, and a bounded byte cap (`maxBytes + 1`).
 */
export async function readConfinedRegularFile(
  filePath: string,
  options: ReadConfinedFileOptions,
): Promise<ConfinedReadResult> {
  const label = options.label ?? "Target";
  const allowEmpty = options.allowEmpty ?? true;
  assertValidMaxBytes(options.maxBytes, label);
  const { resolvedPath, parentDir, baseName } = parseConfinedFilePath(
    filePath,
    label,
  );

  let pinnedParent: PinnedParentDir;
  if (options.pinnedParent) {
    await verifyParentConfinement(parentDir, options.pinnedParent, label);
    pinnedParent = options.pinnedParent;
  } else {
    pinnedParent = await pinParentDir(parentDir, label);
  }
  const expectedCanonicalFilePath = path.join(
    pinnedParent.canonicalPath,
    baseName,
  );

  const preStat = await lstat(resolvedPath, { bigint: true });
  assertRegularSingleLinkStat(preStat, label, options.maxBytes, allowEmpty);

  let handle;
  try {
    handle = await open(resolvedPath, OPEN_READ_FLAGS);
  } catch (error) {
    if (isNodeError(error, "ELOOP")) {
      throw new Error(`${label} must not be a symlink`, { cause: error });
    }
    throw error;
  }

  try {
    const fdStat = await handle.stat({ bigint: true });
    if (!fdStat.isFile()) {
      throw new Error(`${label} must be a regular file`);
    }
    if (fdStat.nlink === 0n) {
      throw new ConfinedFileConcurrentReplaceError(label);
    }
    if (fdStat.nlink !== 1n) {
      throw new Error(`${label} must not be hard-linked`);
    }
    if (fdStat.size > BigInt(options.maxBytes)) {
      throw new ConfinedFileTooLargeError(
        label,
        Number(fdStat.size),
        options.maxBytes,
      );
    }
    if (!allowEmpty && fdStat.size <= 0n) {
      throw new Error(`${label} must not be empty`);
    }
    if (fdStat.dev !== preStat.dev || fdStat.ino !== preStat.ino) {
      throw new ConfinedFileConcurrentReplaceError(label);
    }

    await verifyLinuxFdConfinement(handle.fd, expectedCanonicalFilePath, {
      mode: "read",
      label,
      ...options.linuxFdCheck,
    });
    await verifyParentConfinement(parentDir, pinnedParent, label);

    const postStat = await lstat(resolvedPath, { bigint: true });
    assertRegularSingleLinkStat(postStat, label, options.maxBytes, allowEmpty);
    if (postStat.dev !== fdStat.dev || postStat.ino !== fdStat.ino) {
      throw new Error(`${label} identity changed after open`);
    }
    await verifyParentConfinement(parentDir, pinnedParent, label);

    const readLimit = options.maxBytes + 1;
    const chunkSize = Math.min(readLimit, DEFAULT_READ_CHUNK_BYTES);
    const chunks: Buffer[] = [];
    let totalRead = 0;
    while (totalRead < readLimit) {
      const toRead = Math.min(chunkSize, readLimit - totalRead);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, totalRead);
      if (bytesRead === 0) {
        break;
      }
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
      totalRead += bytesRead;
      if (totalRead > options.maxBytes) {
        throw new ConfinedFileTooLargeError(label, totalRead, options.maxBytes);
      }
    }
    if (!allowEmpty && totalRead === 0) {
      throw new Error(`${label} must not be empty`);
    }
    return {
      content: Buffer.concat(chunks, totalRead).toString("utf8"),
      stat: fdStat,
      pinnedParent,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Synchronous mirror of `readConfinedRegularFile` using `openSync` with
 * `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, guaranteed `closeSync(fd)` in
 * `finally`, Linux `/proc/self/fd` verification, post-open `lstatSync`
 * `(dev, ino)` parity, and a bounded `readSync` loop capped at `maxBytes + 1`.
 */
export function readConfinedRegularFileSync(
  filePath: string,
  options: ReadConfinedFileSyncOptions,
): ConfinedReadResult {
  const label = options.label ?? "Target";
  const allowEmpty = options.allowEmpty ?? true;
  assertValidMaxBytes(options.maxBytes, label);
  const { resolvedPath, parentDir, baseName } = parseConfinedFilePath(
    filePath,
    label,
  );

  let pinnedParent: PinnedParentDir;
  if (options.pinnedParent) {
    verifyParentConfinementSync(parentDir, options.pinnedParent, label);
    pinnedParent = options.pinnedParent;
  } else {
    pinnedParent = pinParentDirSync(parentDir, label);
  }
  const expectedCanonicalFilePath = path.join(
    pinnedParent.canonicalPath,
    baseName,
  );

  const preStat = lstatSync(resolvedPath, { bigint: true });
  assertRegularSingleLinkStat(preStat, label, options.maxBytes, allowEmpty);

  let fd: number;
  try {
    fd = openSync(resolvedPath, OPEN_READ_FLAGS);
  } catch (error) {
    if (isNodeError(error, "ELOOP")) {
      throw new Error(`${label} must not be a symlink`, { cause: error });
    }
    throw error;
  }

  try {
    const fdStat = fstatSync(fd, { bigint: true });
    if (!fdStat.isFile()) {
      throw new Error(`${label} must be a regular file`);
    }
    if (fdStat.nlink !== 1n) {
      throw new Error(`${label} must not be hard-linked`);
    }
    if (fdStat.size > BigInt(options.maxBytes)) {
      throw new ConfinedFileTooLargeError(
        label,
        Number(fdStat.size),
        options.maxBytes,
      );
    }
    if (!allowEmpty && fdStat.size <= 0n) {
      throw new Error(`${label} must not be empty`);
    }
    if (fdStat.dev !== preStat.dev || fdStat.ino !== preStat.ino) {
      throw new ConfinedFileConcurrentReplaceError(label);
    }

    verifyLinuxFdConfinementSync(fd, expectedCanonicalFilePath, {
      mode: "read",
      label,
      ...options.linuxFdCheck,
    });
    verifyParentConfinementSync(parentDir, pinnedParent, label);

    const postStat = lstatSync(resolvedPath, { bigint: true });
    assertRegularSingleLinkStat(postStat, label, options.maxBytes, allowEmpty);
    if (postStat.dev !== fdStat.dev || postStat.ino !== fdStat.ino) {
      throw new Error(`${label} identity changed after open`);
    }
    verifyParentConfinementSync(parentDir, pinnedParent, label);

    const readLimit = options.maxBytes + 1;
    const chunkSize = Math.min(readLimit, DEFAULT_READ_CHUNK_BYTES);
    const chunks: Buffer[] = [];
    let totalRead = 0;
    while (totalRead < readLimit) {
      const toRead = Math.min(chunkSize, readLimit - totalRead);
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = readSync(fd, buf, 0, toRead, totalRead);
      if (bytesRead === 0) {
        break;
      }
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
      totalRead += bytesRead;
      if (totalRead > options.maxBytes) {
        throw new ConfinedFileTooLargeError(label, totalRead, options.maxBytes);
      }
    }
    if (!allowEmpty && totalRead === 0) {
      throw new Error(`${label} must not be empty`);
    }
    return {
      content: Buffer.concat(chunks, totalRead).toString("utf8"),
      stat: fdStat,
      pinnedParent,
    };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close failure while unwinding.
    }
  }
}

async function assertWritableTargetPath(
  resolvedTarget: string,
  label: string,
): Promise<void> {
  try {
    const stat = await lstat(resolvedTarget, { bigint: true });
    assertRegularSingleLinkStat(stat, label);
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) {
      throw error;
    }
  }
}

/**
 * Atomically writes `payload` to `targetPath` while pinning the parent
 * directory `(canonicalPath, dev, ino)`, creating missing parent segments
 * without traversing symlinks, verifying exclusive temp-file confinement
 * before writing any bytes, re-verifying confinement right before `rename`,
 * and gating error cleanup `unlink` on parent confinement parity.
 */
export async function writeConfinedFileAtomic(
  targetPath: string,
  payload: string | Buffer,
  options: WriteConfinedFileAtomicOptions = {},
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

  const pinnedParent = await ensureConfinedParentDir(parentDir, label, dirMode);
  await assertWritableTargetPath(resolvedPath, label);
  await verifyParentConfinement(parentDir, pinnedParent, label);

  const tmpBase = `.${baseName}.${randomUUID()}.tmp`;
  const tmpPath = path.join(parentDir, tmpBase);
  const expectedCanonicalTmpPath = path.join(
    pinnedParent.canonicalPath,
    tmpBase,
  );

  let handle;
  try {
    handle = await open(tmpPath, OPEN_EXCLUSIVE_WRITE_FLAGS, fileMode);
  } catch (error) {
    if (isNodeError(error, "ELOOP")) {
      throw new Error(`${label} must not be a symlink`, { cause: error });
    }
    throw error;
  }

  let tmpCreated = true;
  let tmpIdentity: { readonly dev: bigint; readonly ino: bigint } | undefined;
  try {
    try {
      const fdStat = await handle.stat({ bigint: true });
      if (!fdStat.isFile()) {
        throw new Error(`${label} temporary file must be a regular file`);
      }
      if (fdStat.nlink !== 1n) {
        throw new Error(`${label} temporary file must not be hard-linked`);
      }

      await verifyLinuxFdConfinement(handle.fd, expectedCanonicalTmpPath, {
        mode: "exclusive_write",
        label,
        ...options.linuxFdCheck,
      });
      await verifyParentConfinement(parentDir, pinnedParent, label);

      const tmpLstat = await lstat(tmpPath, { bigint: true });
      assertRegularSingleLinkStat(tmpLstat, label);
      if (tmpLstat.dev !== fdStat.dev || tmpLstat.ino !== fdStat.ino) {
        throw new Error(`${label} temporary file identity mismatch`);
      }
      await verifyParentConfinement(parentDir, pinnedParent, label);
      tmpIdentity = { dev: fdStat.dev, ino: fdStat.ino };

      let offset = 0;
      while (offset < payloadBuf.byteLength) {
        const { bytesWritten } = await handle.write(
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
      await handle.datasync().catch(async () => {
        await handle.sync();
      });
    } finally {
      await handle.close().catch(() => undefined);
    }

    await verifyParentConfinement(parentDir, pinnedParent, label);
    await assertWritableTargetPath(resolvedPath, label);
    const preRenameTmpStat = await lstat(tmpPath, { bigint: true });
    assertRegularSingleLinkStat(preRenameTmpStat, label);
    if (
      !tmpIdentity ||
      preRenameTmpStat.dev !== tmpIdentity.dev ||
      preRenameTmpStat.ino !== tmpIdentity.ino
    ) {
      throw new Error(`${label} temporary file changed before rename`);
    }
    await verifyParentConfinement(parentDir, pinnedParent, label);
    await rename(tmpPath, resolvedPath);
    tmpCreated = false;
  } catch (error) {
    if (tmpCreated) {
      await safeUnlinkConfinedTmp(
        tmpPath,
        parentDir,
        pinnedParent,
        tmpIdentity,
      );
    }
    throw error;
  }
}

async function safeUnlinkConfinedTmp(
  tmpPath: string,
  parentDir: string,
  pinnedParent: PinnedParentDir,
  expectedIdentity?: { readonly dev: bigint; readonly ino: bigint },
): Promise<void> {
  try {
    await verifyParentConfinement(parentDir, pinnedParent);
    const stat = await lstat(tmpPath, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) {
      return;
    }
    if (
      expectedIdentity &&
      (stat.dev !== expectedIdentity.dev || stat.ino !== expectedIdentity.ino)
    ) {
      return;
    }
    await verifyParentConfinement(parentDir, pinnedParent);
    await unlink(tmpPath);
  } catch {
    // Preserve the original failure and never unlink outside the confined parent.
  }
}

/**
 * Safely renames an existing single-link regular file to a new sibling name
 * inside the same pinned parent directory (used for corrupt-file quarantine).
 */
export async function renameConfinedSiblingFile(
  targetPath: string,
  destinationBaseName: string,
  label = "Target",
): Promise<boolean> {
  if (
    !destinationBaseName ||
    destinationBaseName === "." ||
    destinationBaseName === ".." ||
    destinationBaseName.includes("/") ||
    destinationBaseName.includes("\\") ||
    hasAsciiControlChars(destinationBaseName)
  ) {
    return false;
  }
  const { resolvedPath, parentDir } = parseConfinedFilePath(targetPath, label);
  const pinnedParent = await pinParentDir(parentDir, label);
  const preStat = await lstat(resolvedPath, { bigint: true });
  assertRegularSingleLinkStat(preStat, label);

  const destinationPath = path.join(parentDir, destinationBaseName);
  try {
    await lstat(destinationPath);
    return false;
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) {
      return false;
    }
  }

  await verifyParentConfinement(parentDir, pinnedParent, label);
  const recheckStat = await lstat(resolvedPath, { bigint: true });
  assertRegularSingleLinkStat(recheckStat, label);
  if (recheckStat.dev !== preStat.dev || recheckStat.ino !== preStat.ino) {
    return false;
  }
  await verifyParentConfinement(parentDir, pinnedParent, label);
  await rename(resolvedPath, destinationPath);
  return true;
}
