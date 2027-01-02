import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";

import { isNodeError } from "@linger/service-kit";

import {
  assertRegularSingleLinkStat,
  assertValidMaxBytes,
  ConfinedFileConcurrentReplaceError,
  ConfinedFileTooLargeError,
  parseConfinedFilePath,
  pinParentDir,
  pinParentDirSync,
  resolveConfinedFileUnderRoot,
  resolveConfinedFileUnderRootSync,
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
  hardenConfinedDirMode,
  hardenConfinedDirModeSync,
  hasAsciiControlChars,
  hasTraversalSegment,
  isCanonicalPathStrictlyInsideRoot,
  pinParentDir,
  pinParentDirSync,
  resolveConfinedFileUnderRoot,
  resolveConfinedFileUnderRootSync,
  verifyLinuxFdConfinement,
  verifyLinuxFdConfinementSync,
  verifyParentConfinement,
  verifyParentConfinementSync,
  type LinuxFdConfinementMode,
  type LinuxFdConfinementOptions,
  type LinuxFdConfinementSyncOptions,
  type PinnedParentDir,
} from "./confined-path-pin.js";

export * from "./confined-dirfd-ops.js";
export * from "./confined-file-write.js";

const lstatBigIntSync = (targetPath: string): BigIntStats =>
  lstatSync(targetPath, { bigint: true });

const closeFdBestEffortSync = (fd: number): void => {
  try {
    closeSync(fd);
  } catch {
    // Ignore close failure while unwinding.
  }
};

function resolveConfinedTargetSync(
  filePath: string,
  label: string,
  confinedRoot?: PinnedParentDir,
  pinnedParentOpt?: PinnedParentDir,
): {
  readonly resolvedPath: string;
  readonly parentDir: string;
  readonly baseName: string;
  readonly pinnedParent: PinnedParentDir;
} {
  if (confinedRoot) {
    return resolveConfinedFileUnderRootSync(filePath, confinedRoot, label);
  }
  const parsed = parseConfinedFilePath(filePath, label);
  let pinnedParent: PinnedParentDir;
  if (pinnedParentOpt) {
    verifyParentConfinementSync(parsed.parentDir, pinnedParentOpt, label);
    pinnedParent = pinnedParentOpt;
  } else {
    pinnedParent = pinParentDirSync(parsed.parentDir, label);
  }
  return { ...parsed, pinnedParent };
}

function verifyParentAndRootSync(
  parentDir: string,
  pinnedParent: PinnedParentDir,
  confinedRoot: PinnedParentDir | undefined,
  label: string,
): void {
  verifyParentConfinementSync(parentDir, pinnedParent, label);
  if (confinedRoot && pinnedParent !== confinedRoot) {
    verifyParentConfinementSync(confinedRoot.parentDir, confinedRoot, label);
  }
}

const DEFAULT_READ_CHUNK_BYTES = 64 * 1024;
const OPEN_READ_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

export interface ReadConfinedFileOptions {
  readonly maxBytes: number;
  readonly label?: string;
  readonly allowEmpty?: boolean;
  readonly pinnedParent?: PinnedParentDir;
  readonly confinedRoot?: PinnedParentDir;
  readonly linuxFdCheck?: {
    readonly platform?: NodeJS.Platform;
    readonly readlink?: (targetPath: string) => Promise<string>;
  };
}

export interface VerifyConfinedRegularFileSyncOptions {
  readonly maxBytes?: number;
  readonly label?: string;
  readonly allowEmpty?: boolean;
  readonly pinnedParent?: PinnedParentDir;
  readonly confinedRoot?: PinnedParentDir;
  readonly linuxFdCheck?: {
    readonly platform?: NodeJS.Platform;
    readonly readlinkSync?: (targetPath: string) => string;
  };
}

export interface ReadConfinedFileSyncOptions extends VerifyConfinedRegularFileSyncOptions {
  readonly maxBytes: number;
}

export interface ConfinedReadResult {
  readonly content: string;
  readonly stat: BigIntStats;
  readonly pinnedParent: PinnedParentDir;
}

export interface ConfinedReadBufferResult {
  readonly content: Buffer;
  readonly stat: BigIntStats;
  readonly pinnedParent: PinnedParentDir;
}

export interface ConfinedStatResult {
  readonly stat: BigIntStats;
  readonly pinnedParent: PinnedParentDir;
}

/**
 * Synchronously validates ancestor confinement and stats a single-link regular
 * file without opening it. When `confinedRoot` is provided, rejects any path
 * outside `confinedRoot` before issuing `lstatSync`.
 */
export function statConfinedRegularFileSync(
  filePath: string,
  options: {
    readonly maxBytes: number;
    readonly label?: string;
    readonly allowEmpty?: boolean;
    readonly confinedRoot?: PinnedParentDir;
  },
): ConfinedStatResult {
  const label = options.label ?? "Target";
  assertValidMaxBytes(options.maxBytes, label);
  const { resolvedPath, parentDir, pinnedParent } = resolveConfinedTargetSync(
    filePath,
    label,
    options.confinedRoot,
  );
  const stat = lstatBigIntSync(resolvedPath);
  assertRegularSingleLinkStat(
    stat,
    label,
    options.maxBytes,
    options.allowEmpty ?? true,
  );
  verifyParentAndRootSync(parentDir, pinnedParent, options.confinedRoot, label);
  return { stat, pinnedParent };
}

function openVerifiedRegularFileSync(
  filePath: string,
  options: VerifyConfinedRegularFileSyncOptions & {
    readonly linuxFdMode: "read" | "exclusive_write";
  },
): {
  readonly fd: number;
  readonly stat: BigIntStats;
  readonly pinnedParent: PinnedParentDir;
} {
  const label = options.label ?? "Target";
  const allowEmpty = options.allowEmpty ?? true;
  if (options.maxBytes !== undefined) {
    assertValidMaxBytes(options.maxBytes, label);
  }
  const { resolvedPath, parentDir, baseName, pinnedParent } =
    resolveConfinedTargetSync(
      filePath,
      label,
      options.confinedRoot,
      options.pinnedParent,
    );
  const expectedCanonicalFilePath = path.join(
    pinnedParent.canonicalPath,
    baseName,
  );
  const preStat = lstatBigIntSync(resolvedPath);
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

  let keep = false;
  try {
    const fdStat = fstatSync(fd, { bigint: true });
    assertRegularSingleLinkStat(fdStat, label, options.maxBytes, allowEmpty);
    if (fdStat.dev !== preStat.dev || fdStat.ino !== preStat.ino) {
      throw new ConfinedFileConcurrentReplaceError(label);
    }
    verifyLinuxFdConfinementSync(fd, expectedCanonicalFilePath, {
      mode: options.linuxFdMode,
      label,
      ...options.linuxFdCheck,
    });
    verifyParentAndRootSync(
      parentDir,
      pinnedParent,
      options.confinedRoot,
      label,
    );
    const postStat = lstatBigIntSync(resolvedPath);
    assertRegularSingleLinkStat(postStat, label, options.maxBytes, allowEmpty);
    if (postStat.dev !== fdStat.dev || postStat.ino !== fdStat.ino) {
      throw new Error(`${label} identity changed after open`);
    }
    verifyParentAndRootSync(
      parentDir,
      pinnedParent,
      options.confinedRoot,
      label,
    );
    keep = true;
    return { fd, stat: fdStat, pinnedParent };
  } finally {
    if (!keep) closeFdBestEffortSync(fd);
  }
}

/**
 * Synchronously verifies that `filePath` is a confined, symlink-free,
 * single-link regular file by opening with `O_RDONLY | O_NOFOLLOW |
 * O_NONBLOCK`, checking `fstat` and Linux `/proc/self/fd` canonical path
 * confinement, and always closing the descriptor in `finally`.
 */
export function verifyConfinedRegularFileSync(
  filePath: string,
  options: VerifyConfinedRegularFileSyncOptions = {},
): ConfinedStatResult {
  const { fd, stat, pinnedParent } = openVerifiedRegularFileSync(filePath, {
    ...options,
    linuxFdMode: "exclusive_write",
  });
  try {
    return { stat, pinnedParent };
  } finally {
    closeFdBestEffortSync(fd);
  }
}

/**
 * Opens and reads a confined single-link regular file asynchronously as a raw
 * `Buffer` using `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, verifying parent
 * pinning, optional `confinedRoot` containment, BigInt `(dev, ino, nlink)`
 * parity before and after open, Linux `/proc/self/fd` dentry confinement, and
 * a bounded byte cap (`maxBytes + 1`).
 */
async function verifyParentAndRootAsync(
  parentDir: string,
  pinnedParent: PinnedParentDir,
  confinedRoot: PinnedParentDir | undefined,
  label: string,
): Promise<void> {
  await verifyParentConfinement(parentDir, pinnedParent, label);
  if (confinedRoot && pinnedParent !== confinedRoot) {
    await verifyParentConfinement(confinedRoot.parentDir, confinedRoot, label);
  }
}

export async function readConfinedRegularFileBuffer(
  filePath: string,
  options: ReadConfinedFileOptions,
): Promise<ConfinedReadBufferResult> {
  const label = options.label ?? "Target";
  const allowEmpty = options.allowEmpty ?? true;
  assertValidMaxBytes(options.maxBytes, label);

  let resolvedPath: string;
  let parentDir: string;
  let baseName: string;
  let pinnedParent: PinnedParentDir;
  if (options.confinedRoot) {
    ({ resolvedPath, parentDir, baseName, pinnedParent } =
      await resolveConfinedFileUnderRoot(
        filePath,
        options.confinedRoot,
        label,
      ));
  } else {
    ({ resolvedPath, parentDir, baseName } = parseConfinedFilePath(
      filePath,
      label,
    ));
    if (options.pinnedParent) {
      await verifyParentConfinement(parentDir, options.pinnedParent, label);
      pinnedParent = options.pinnedParent;
    } else {
      pinnedParent = await pinParentDir(parentDir, label);
    }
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
    if (fdStat.nlink === 0n) {
      throw new ConfinedFileConcurrentReplaceError(label);
    }
    assertRegularSingleLinkStat(fdStat, label, options.maxBytes, allowEmpty);
    if (fdStat.dev !== preStat.dev || fdStat.ino !== preStat.ino) {
      throw new ConfinedFileConcurrentReplaceError(label);
    }
    await verifyLinuxFdConfinement(handle.fd, expectedCanonicalFilePath, {
      mode: "read",
      label,
      ...options.linuxFdCheck,
    });
    await verifyParentAndRootAsync(
      parentDir,
      pinnedParent,
      options.confinedRoot,
      label,
    );
    const postStat = await lstat(resolvedPath, { bigint: true });
    assertRegularSingleLinkStat(postStat, label, options.maxBytes, allowEmpty);
    if (postStat.dev !== fdStat.dev || postStat.ino !== fdStat.ino) {
      throw new Error(`${label} identity changed after open`);
    }
    await verifyParentAndRootAsync(
      parentDir,
      pinnedParent,
      options.confinedRoot,
      label,
    );

    const readLimit = options.maxBytes + 1;
    const chunkSize = Math.min(readLimit, DEFAULT_READ_CHUNK_BYTES);
    const chunks: Buffer[] = [];
    let totalRead = 0;
    while (totalRead < readLimit) {
      const toRead = Math.min(chunkSize, readLimit - totalRead);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, totalRead);
      if (bytesRead === 0) break;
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
      content: Buffer.concat(chunks, totalRead),
      stat: fdStat,
      pinnedParent,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Opens and reads a confined single-link regular file asynchronously as UTF-8
 * using `readConfinedRegularFileBuffer`.
 */
export async function readConfinedRegularFile(
  filePath: string,
  options: ReadConfinedFileOptions,
): Promise<ConfinedReadResult> {
  const result = await readConfinedRegularFileBuffer(filePath, options);
  return {
    content: result.content.toString("utf8"),
    stat: result.stat,
    pinnedParent: result.pinnedParent,
  };
}

/**
 * Synchronous mirror of `readConfinedRegularFile` using `openSync` with
 * `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, guaranteed `closeSync(fd)` in
 * `finally`, optional `confinedRoot` containment, Linux `/proc/self/fd`
 * verification, post-open `lstatSync` `(dev, ino)` parity, and a bounded
 * `readSync` loop capped at `maxBytes + 1`.
 */
export function readConfinedRegularFileSync(
  filePath: string,
  options: ReadConfinedFileSyncOptions,
): ConfinedReadResult {
  const label = options.label ?? "Target";
  const allowEmpty = options.allowEmpty ?? true;
  assertValidMaxBytes(options.maxBytes, label);

  const {
    fd,
    stat: fdStat,
    pinnedParent,
  } = openVerifiedRegularFileSync(filePath, {
    ...options,
    linuxFdMode: "read",
  });

  try {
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
    closeFdBestEffortSync(fd);
  }
}
