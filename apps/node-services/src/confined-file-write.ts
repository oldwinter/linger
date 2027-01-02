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
import { lstat, open, readdir, rename, rmdir, unlink } from "node:fs/promises";
import path from "node:path";

import { isNodeError } from "@linger/service-kit";

import {
  assertRegularSingleLinkStat,
  assertValidMaxBytes,
  ConfinedFileConcurrentReplaceError,
  ConfinedFileTooLargeError,
  ensureConfinedParentDir,
  ensureConfinedParentDirSync,
  hardenConfinedDirMode,
  hardenConfinedDirModeSync,
  hasAsciiControlChars,
  isCanonicalPathStrictlyInsideRoot,
  parseConfinedFilePath,
  pinParentDir,
  verifyLinuxFdConfinement,
  verifyLinuxFdConfinementSync,
  verifyParentConfinement,
  verifyParentConfinementSync,
  type PinnedParentDir,
} from "./confined-path-pin.js";

const OPEN_EXCLUSIVE_WRITE_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

const OPEN_APPEND_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_APPEND |
  fsConstants.O_CREAT |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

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

function assertWritableTargetPathSync(
  resolvedTarget: string,
  label: string,
): void {
  try {
    const stat = lstatSync(resolvedTarget, { bigint: true });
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

      if (process.platform !== "win32") {
        await handle.chmod(fileMode);
      }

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

/**
 * Synchronous mirror of `writeConfinedFileAtomic`: never calls `O_TRUNC` on
 * `targetPath`, rejects pre-existing symlinks, hardlinks, and FIFOs fail-closed
 * before opening, writes exclusively into a verified sibling temp file with
 * `O_CREAT | O_EXCL | O_NOFOLLOW | O_NONBLOCK`, and atomically renames into
 * place.
 */
export function writeConfinedFileAtomicSync(
  targetPath: string,
  payload: string | Buffer,
  options: WriteConfinedFileAtomicSyncOptions = {},
): void {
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
    verifyParentConfinementSync(parentDir, options.pinnedParent, label);
    pinnedParent = options.pinnedParent;
  } else {
    pinnedParent = ensureConfinedParentDirSync(parentDir, label, dirMode);
  }
  if (options.enforceDirMode) {
    hardenConfinedDirModeSync(pinnedParent, dirMode, label);
  }
  assertWritableTargetPathSync(resolvedPath, label);
  verifyParentConfinementSync(parentDir, pinnedParent, label);

  const tmpBase = `.${baseName}.${randomUUID()}.tmp`;
  const tmpPath = path.join(parentDir, tmpBase);
  const expectedCanonicalTmpPath = path.join(
    pinnedParent.canonicalPath,
    tmpBase,
  );

  let fd: number;
  try {
    fd = openSync(tmpPath, OPEN_EXCLUSIVE_WRITE_FLAGS, fileMode);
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
      const fdStat = fstatSync(fd, { bigint: true });
      if (!fdStat.isFile()) {
        throw new Error(`${label} temporary file must be a regular file`);
      }
      if (fdStat.nlink !== 1n) {
        throw new Error(`${label} temporary file must not be hard-linked`);
      }

      verifyLinuxFdConfinementSync(fd, expectedCanonicalTmpPath, {
        mode: "exclusive_write",
        label,
        ...options.linuxFdCheck,
      });
      verifyParentConfinementSync(parentDir, pinnedParent, label);

      const tmpLstat = lstatSync(tmpPath, { bigint: true });
      assertRegularSingleLinkStat(tmpLstat, label);
      if (tmpLstat.dev !== fdStat.dev || tmpLstat.ino !== fdStat.ino) {
        throw new Error(`${label} temporary file identity mismatch`);
      }
      verifyParentConfinementSync(parentDir, pinnedParent, label);
      tmpIdentity = { dev: fdStat.dev, ino: fdStat.ino };

      if (process.platform !== "win32") {
        fchmodSync(fd, fileMode);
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
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure while unwinding.
      }
    }

    verifyParentConfinementSync(parentDir, pinnedParent, label);
    assertWritableTargetPathSync(resolvedPath, label);
    const preRenameTmpStat = lstatSync(tmpPath, { bigint: true });
    assertRegularSingleLinkStat(preRenameTmpStat, label);
    if (
      !tmpIdentity ||
      preRenameTmpStat.dev !== tmpIdentity.dev ||
      preRenameTmpStat.ino !== tmpIdentity.ino
    ) {
      throw new Error(`${label} temporary file changed before rename`);
    }
    verifyParentConfinementSync(parentDir, pinnedParent, label);
    renameSync(tmpPath, resolvedPath);
    tmpCreated = false;
  } catch (error) {
    if (tmpCreated) {
      safeUnlinkConfinedTmpSync(tmpPath, parentDir, pinnedParent, tmpIdentity);
    }
    throw error;
  }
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

function safeUnlinkConfinedTmpSync(
  tmpPath: string,
  parentDir: string,
  pinnedParent: PinnedParentDir,
  expectedIdentity?: { readonly dev: bigint; readonly ino: bigint },
): void {
  try {
    verifyParentConfinementSync(parentDir, pinnedParent);
    const stat = lstatSync(tmpPath, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) {
      return;
    }
    if (
      expectedIdentity &&
      (stat.dev !== expectedIdentity.dev || stat.ino !== expectedIdentity.ino)
    ) {
      return;
    }
    verifyParentConfinementSync(parentDir, pinnedParent);
    unlinkSync(tmpPath);
  } catch {
    // Preserve the original failure and never unlink outside the confined parent.
  }
}

/**
 * Safely renames an existing single-link regular file to a new sibling name
 * inside the same pinned parent directory (used for corrupt-file quarantine
 * and ledger rollover).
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

const MAX_CONFINED_DIR_REMOVAL_DEPTH = 64;

function assertSafeSingleDirSegment(segment: string, label: string): void {
  if (
    typeof segment !== "string" ||
    segment.length === 0 ||
    segment === "." ||
    segment === ".." ||
    segment.includes("/") ||
    segment.includes("\\") ||
    hasAsciiControlChars(segment)
  ) {
    throw new Error(`${label} directory segment is invalid`);
  }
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
  assertSafeSingleDirSegment(segment, label);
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

export interface RemoveConfinedDirTreeOptions {
  /**
   * When true, descendant symlink entries inside the confined target directory
   * are unlinked directly without ever traversing or modifying their targets.
   * The target directory itself and all traversed parent directories must
   * still be real symlink-free directories. Defaults to false (throw on any
   * descendant symlink).
   */
  readonly unlinkDescendantSymlinks?: boolean;
}

async function assertConfinedSubtreeSymlinkFree(
  pinnedDir: PinnedParentDir,
  rootCanonicalPath: string,
  label: string,
  unlinkDescendantSymlinks: boolean,
  depth = 0,
): Promise<void> {
  if (depth > MAX_CONFINED_DIR_REMOVAL_DEPTH) {
    throw new Error(`${label} directory nesting exceeds maximum depth`);
  }
  await verifyParentConfinement(pinnedDir.parentDir, pinnedDir, label);
  let entries;
  try {
    entries = await readdir(pinnedDir.canonicalPath, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return;
    }
    throw error;
  }
  for (const entry of entries) {
    assertSafeSingleDirSegment(entry.name, label);
    if (entry.isSymbolicLink()) {
      if (unlinkDescendantSymlinks) {
        continue;
      }
      throw new Error(`${label} contains a symlink entry`);
    }
    const childPath = path.join(pinnedDir.canonicalPath, entry.name);
    let childStat: BigIntStats;
    try {
      childStat = await lstat(childPath, { bigint: true });
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        continue;
      }
      throw error;
    }
    if (childStat.isSymbolicLink()) {
      if (unlinkDescendantSymlinks) {
        continue;
      }
      throw new Error(`${label} contains a symlink entry`);
    }
    if (childStat.isDirectory()) {
      const pinnedChild = await pinParentDir(childPath, label);
      if (
        pinnedChild.dev !== childStat.dev ||
        pinnedChild.ino !== childStat.ino ||
        !isCanonicalPathStrictlyInsideRoot(
          rootCanonicalPath,
          pinnedChild.canonicalPath,
        )
      ) {
        throw new Error(`${label} subdirectory escaped confined path`);
      }
      await assertConfinedSubtreeSymlinkFree(
        pinnedChild,
        rootCanonicalPath,
        label,
        unlinkDescendantSymlinks,
        depth + 1,
      );
    }
  }
}

async function removeConfinedSubtreeBottomUp(
  pinnedDir: PinnedParentDir,
  rootCanonicalPath: string,
  label: string,
  unlinkDescendantSymlinks: boolean,
  depth = 0,
): Promise<void> {
  if (depth > MAX_CONFINED_DIR_REMOVAL_DEPTH) {
    throw new Error(`${label} directory nesting exceeds maximum depth`);
  }
  await verifyParentConfinement(pinnedDir.parentDir, pinnedDir, label);
  let entries;
  try {
    entries = await readdir(pinnedDir.canonicalPath, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return;
    }
    throw error;
  }
  for (const entry of entries) {
    assertSafeSingleDirSegment(entry.name, label);
    const childPath = path.join(pinnedDir.canonicalPath, entry.name);
    let childStat: BigIntStats;
    try {
      childStat = await lstat(childPath, { bigint: true });
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        continue;
      }
      throw error;
    }
    if (entry.isSymbolicLink() || childStat.isSymbolicLink()) {
      if (!unlinkDescendantSymlinks) {
        throw new Error(`${label} contains a symlink entry`);
      }
      await verifyParentConfinement(pinnedDir.parentDir, pinnedDir, label);
      try {
        await unlink(childPath);
      } catch (error) {
        if (
          process.platform === "win32" &&
          (isNodeError(error, "EPERM") || isNodeError(error, "EISDIR"))
        ) {
          await rmdir(childPath);
        } else if (!isNodeError(error, "ENOENT")) {
          throw error;
        }
      }
      continue;
    }
    if (childStat.isDirectory()) {
      const pinnedChild = await pinParentDir(childPath, label);
      if (
        pinnedChild.dev !== childStat.dev ||
        pinnedChild.ino !== childStat.ino ||
        !isCanonicalPathStrictlyInsideRoot(
          rootCanonicalPath,
          pinnedChild.canonicalPath,
        )
      ) {
        throw new Error(`${label} subdirectory escaped confined path`);
      }
      await removeConfinedSubtreeBottomUp(
        pinnedChild,
        rootCanonicalPath,
        label,
        unlinkDescendantSymlinks,
        depth + 1,
      );
      await verifyParentConfinement(pinnedDir.parentDir, pinnedDir, label);
      await verifyParentConfinement(pinnedChild.parentDir, pinnedChild, label);
      try {
        await rmdir(pinnedChild.canonicalPath);
      } catch (error) {
        if (!isNodeError(error, "ENOENT")) {
          throw error;
        }
      }
    } else {
      await verifyParentConfinement(pinnedDir.parentDir, pinnedDir, label);
      try {
        await unlink(childPath);
      } catch (error) {
        if (!isNodeError(error, "ENOENT")) {
          throw error;
        }
      }
    }
  }
}

/**
 * Safely removes a direct child directory `segment` under `pinnedParent`
 * without ever traversing symlinks or running blind recursive `rm`. Returns
 * `false` if absent, `true` if removed, and throws if `pinnedParent` or the
 * target directory is a symlink or escapes confinement (and by default also
 * throws if any descendant entry is a symlink unless
 * `options.unlinkDescendantSymlinks` is enabled).
 */
export async function removeConfinedDirTree(
  pinnedParent: PinnedParentDir,
  segment: string,
  label = "Target",
  options: RemoveConfinedDirTreeOptions = {},
): Promise<boolean> {
  const unlinkDescendantSymlinks = Boolean(options.unlinkDescendantSymlinks);
  const pinnedTarget = await pinConfinedChildDir(pinnedParent, segment, label);
  if (!pinnedTarget) {
    return false;
  }
  await assertConfinedSubtreeSymlinkFree(
    pinnedTarget,
    pinnedTarget.canonicalPath,
    label,
    unlinkDescendantSymlinks,
  );
  await removeConfinedSubtreeBottomUp(
    pinnedTarget,
    pinnedTarget.canonicalPath,
    label,
    unlinkDescendantSymlinks,
  );
  await verifyParentConfinement(pinnedParent.parentDir, pinnedParent, label);
  await verifyParentConfinement(pinnedTarget.parentDir, pinnedTarget, label);
  try {
    await rmdir(pinnedTarget.canonicalPath);
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) {
      throw error;
    }
  }
  return true;
}
