import fs, { constants as fsConstants, type BigIntStats } from "node:fs";
import fsp, { type FileHandle } from "node:fs/promises";
import path from "node:path";

import {
  isPathWithinRoot,
  normalizePlatformPath,
} from "../local-models-storage.js";
import {
  isSensitiveWorkspaceDirPath,
  isSensitiveWorkspaceFilePath,
} from "./workspace-sensitive-paths.js";

export interface WorkspaceInspectError {
  readonly ok: false;
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

export interface RegularFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface ConfinedFileReadData {
  readonly ok: true;
  readonly sizeBytes: number;
  readonly bytes: Buffer;
}

export interface RegularFileLinkStat {
  isFile(): boolean;
  readonly nlink: number | bigint;
}

export interface RegularFileIdentityBigIntStat {
  isFile(): boolean;
  isSymbolicLink(): boolean;
  readonly nlink: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface OpenConfinedRegularFileSyncOptions {
  readonly relFromRoot?: string;
  readonly expectedIdentity?: RegularFileIdentity;
  readonly hardlinkMessage?: string;
  readonly enforceWorkspaceSensitivity?: boolean;
  readonly isDisallowedPath?: (candidatePath: string) => boolean;
  readonly platform?: NodeJS.Platform;
  readonly readlinkSync?: (filePath: string) => string;
  readonly openFlags?: number;
}

export interface OpenedConfinedRegularFileSync {
  readonly ok: true;
  readonly fd: number;
  readonly sizeBytes: number;
  readonly sizeBigInt: bigint;
}

export interface OpenConfinedRegularFileAsyncOptions {
  readonly relFromRoot?: string;
  readonly expectedIdentity?: RegularFileIdentity;
  readonly hardlinkMessage?: string;
  readonly enforceWorkspaceSensitivity?: boolean;
  readonly isDisallowedPath?: (candidatePath: string) => boolean;
  readonly platform?: NodeJS.Platform;
  readonly readlink?: (filePath: string) => Promise<string>;
  readonly openFlags?: number;
}

export interface OpenedConfinedRegularFileAsync {
  readonly ok: true;
  readonly handle: FileHandle;
  readonly sizeBytes: number;
  readonly sizeBigInt: bigint;
}

export interface ReadConfinedRegularFileOptions extends OpenConfinedRegularFileAsyncOptions {
  readonly rootReal?: string;
}

interface DirSegmentIdentity {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

/**
 * Reports whether `stat` describes a regular file with multiple hardlinks.
 * Directories naturally have `nlink >= 2` on POSIX and must never be rejected.
 */
export function isHardlinkedRegularFile(stat: RegularFileLinkStat): boolean {
  if (!stat.isFile()) return false;
  return typeof stat.nlink === "bigint" ? stat.nlink > 1n : stat.nlink > 1;
}

export function validateOpenedRegularFileStat(
  stat: RegularFileLinkStat,
  hardlinkMessage = "Hardlinked files cannot be inspected.",
): WorkspaceInspectError | null {
  if (!stat.isFile()) {
    return {
      ok: false,
      status: 400,
      code: "NOT_A_FILE",
      message: "Target path is not a regular file.",
    };
  }
  if (isHardlinkedRegularFile(stat)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      message: hardlinkMessage,
    };
  }
  return null;
}

/**
 * Verifies a pre-open BigInt `lstat` describes an ordinary non-symlink,
 * single-link regular file (`nlink === 1n`, rejecting virtual/network filesystems
 * reporting `0n`) with a non-zero 64-bit unsigned inode (accepting bit-63-set
 * NTFS FileIds decoded as signed BigInt64) and non-negative device.
 */
export function isValidPreOpenRegularFileIdentity(
  preOpenStat: RegularFileIdentityBigIntStat,
): boolean {
  return (
    !preOpenStat.isSymbolicLink() &&
    preOpenStat.isFile() &&
    preOpenStat.nlink === 1n &&
    preOpenStat.dev >= 0n &&
    BigInt.asUintN(64, preOpenStat.ino) !== 0n
  );
}

/**
 * Verifies that an opened file descriptor's 64-bit BigInt `fstat` matches the
 * pre-open BigInt `lstat` without precision loss and never fails open on zero
 * 64-bit inodes or negative device values.
 */
export function isValidOpenedRegularFileIdentity(
  preOpenStat: RegularFileIdentityBigIntStat,
  openedStat: Pick<
    RegularFileIdentityBigIntStat,
    "isFile" | "nlink" | "dev" | "ino"
  >,
): boolean {
  if (!isValidPreOpenRegularFileIdentity(preOpenStat)) {
    return false;
  }
  const preIno = BigInt.asUintN(64, preOpenStat.ino);
  const openedIno = BigInt.asUintN(64, openedStat.ino);
  if (
    !openedStat.isFile() ||
    openedStat.nlink < 0n ||
    openedStat.nlink > 1n ||
    openedStat.dev < 0n ||
    openedIno === 0n
  ) {
    return false;
  }
  return openedIno === preIno && openedStat.dev === preOpenStat.dev;
}

export function validatePreOpenRegularFileIdentity(
  preOpenStat: RegularFileIdentityBigIntStat,
  hardlinkMessage = "Hardlinked files cannot be inspected.",
): WorkspaceInspectError | null {
  if (preOpenStat.isSymbolicLink()) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      message: "Unexpected symlink swap while opening workspace file.",
    };
  }
  const baseErr = validateOpenedRegularFileStat(preOpenStat, hardlinkMessage);
  if (baseErr) return baseErr;
  if (!isValidPreOpenRegularFileIdentity(preOpenStat)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      message: "Unable to verify regular file identity.",
    };
  }
  return null;
}

export function validateOpenedRegularFileIdentity(
  preOpenStat: RegularFileIdentityBigIntStat,
  openedStat: Pick<
    RegularFileIdentityBigIntStat,
    "isFile" | "nlink" | "dev" | "ino"
  >,
  hardlinkMessage = "Hardlinked files cannot be inspected.",
): WorkspaceInspectError | null {
  if (isHardlinkedRegularFile(openedStat)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      message: hardlinkMessage,
    };
  }
  if (!isValidOpenedRegularFileIdentity(preOpenStat, openedStat)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      message: "Hardlinked or modified files cannot be inspected.",
    };
  }
  return null;
}

export function validateBigIntFileSize(
  size: bigint,
): { readonly ok: true; readonly sizeBytes: number } | WorkspaceInspectError {
  if (size < 0n || size > BigInt(Number.MAX_SAFE_INTEGER)) {
    return {
      ok: false,
      status: 403,
      code: "READ_FAILED",
      message: "Unable to read workspace file.",
    };
  }
  return { ok: true, sizeBytes: Number(size) };
}

function defaultConfinedOpenFlags(): number {
  return (
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0) |
    (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0)
  );
}

function sameCanonicalPath(
  actual: string,
  expected: string,
  hostPlatform: NodeJS.Platform,
): boolean {
  const normActual = normalizePlatformPath(actual, hostPlatform);
  const normExpected = normalizePlatformPath(expected, hostPlatform);
  return hostPlatform === "win32"
    ? normActual.toLowerCase() === normExpected.toLowerCase()
    : normActual === normExpected;
}

function matchesRegularFileIdentity(
  stat: Pick<BigIntStats, "dev" | "ino">,
  expected: RegularFileIdentity,
): boolean {
  const expectedIno = BigInt.asUintN(64, expected.ino);
  if (expected.dev < 0n || expectedIno === 0n) {
    return false;
  }
  return (
    stat.dev === expected.dev && BigInt.asUintN(64, stat.ino) === expectedIno
  );
}

function matchesDirIdentity(
  stat: BigIntStats,
  expected: Pick<DirSegmentIdentity, "dev" | "ino">,
): boolean {
  return (
    !stat.isSymbolicLink() &&
    stat.isDirectory() &&
    stat.dev === expected.dev &&
    BigInt.asUintN(64, stat.ino) === expected.ino
  );
}

function relativeSegmentsStrictlyWithin(
  canonicalRoot: string,
  candidatePath: string,
  hostPlatform: NodeJS.Platform,
): readonly string[] | null {
  if (!isPathWithinRoot(canonicalRoot, candidatePath, hostPlatform)) {
    return null;
  }
  const rel = path.relative(canonicalRoot, candidatePath);
  if (
    !rel ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return null;
  }
  const segments = rel.split(/[\\/]/u).filter((seg) => seg.length > 0);
  if (
    segments.length === 0 ||
    segments.some((seg) => seg === "." || seg === "..")
  ) {
    return null;
  }
  return segments;
}

function symlinkSwapError(): WorkspaceInspectError {
  return {
    ok: false,
    status: 403,
    code: "PATH_OUTSIDE_WORKSPACE",
    message: "Unexpected symlink swap while opening workspace file.",
  };
}

function sensitiveBlockedInspectError(): WorkspaceInspectError {
  return {
    ok: false,
    status: 403,
    code: "SENSITIVE_FILE_BLOCKED",
    message: "Sensitive credential files cannot be read.",
  };
}

function identityMismatchError(): WorkspaceInspectError {
  return {
    ok: false,
    status: 403,
    code: "FORBIDDEN_PATH",
    message: "Hardlinked or modified files cannot be inspected.",
  };
}

function mapFileOpenError(
  error: unknown,
  candidatePath: string,
  platform: NodeJS.Platform,
): WorkspaceInspectError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") {
    return {
      ok: false,
      status: 404,
      code: "NOT_FOUND",
      message: "File not found.",
    };
  }
  if (code === "EISDIR") {
    return {
      ok: false,
      status: 400,
      code: "NOT_A_FILE",
      message: "Target path is not a regular file.",
    };
  }
  if (code === "EPERM" && platform === "win32") {
    try {
      if (fs.statSync(candidatePath).isDirectory()) {
        return {
          ok: false,
          status: 400,
          code: "NOT_A_FILE",
          message: "Target path is not a regular file.",
        };
      }
    } catch {
      // Fall through to READ_FAILED.
    }
  }
  if (code === "ELOOP") {
    return symlinkSwapError();
  }
  return {
    ok: false,
    status: 403,
    code: "READ_FAILED",
    message: "Unable to read workspace file.",
  };
}

function verifyLinuxFdDentry(
  fdLink: string | null,
  expectedRoot: string,
  expectedFile: string,
  relFromRoot: string,
  enforceSensitivity: boolean,
  isDisallowedPath?: (candidatePath: string) => boolean,
): WorkspaceInspectError | null {
  if (!fdLink || fdLink.endsWith(" (deleted)")) {
    return symlinkSwapError();
  }
  const normFdLink = normalizePlatformPath(fdLink, "linux");
  if (
    normFdLink !== expectedFile ||
    !isPathWithinRoot(expectedRoot, normFdLink, "linux")
  ) {
    return symlinkSwapError();
  }
  if (
    enforceSensitivity &&
    (isSensitiveWorkspaceFilePath(expectedRoot, relFromRoot, normFdLink) ||
      isDisallowedPath?.(normFdLink))
  ) {
    return sensitiveBlockedInspectError();
  }
  return null;
}

/**
 * Synchronously opens a single-link regular file strictly confined inside
 * `rootReal`, verifying pre-open and post-open ancestor directory `(dev, ino)`
 * chains, `O_NOFOLLOW | O_NONBLOCK`, 64-bit BigInt `(dev, ino)` identity,
 * `nlink === 1n`, post-open `realpath`, and Linux `/proc/self/fd/<fd>` dentry
 * confinement before returning the owned descriptor.
 */
export function openConfinedRegularFileSync(
  rootReal: string,
  realPath: string,
  options: OpenConfinedRegularFileSyncOptions = {},
): OpenedConfinedRegularFileSync | WorkspaceInspectError {
  const hostPlatform = process.platform;
  const targetPlatform = options.platform ?? hostPlatform;
  const enforceSensitivity = options.enforceWorkspaceSensitivity ?? true;
  const hardlinkMessage =
    options.hardlinkMessage ?? "Hardlinked files cannot be inspected.";
  const expectedRoot = normalizePlatformPath(rootReal, hostPlatform);
  const candidateFile = normalizePlatformPath(realPath, hostPlatform);

  if (enforceSensitivity && isSensitiveWorkspaceDirPath(expectedRoot)) {
    return sensitiveBlockedInspectError();
  }

  let fd: number | undefined;
  let keepOpen = false;
  try {
    const rootStat = fs.lstatSync(expectedRoot, { bigint: true });
    const rootIno = BigInt.asUintN(64, rootStat.ino);
    if (
      rootStat.isSymbolicLink() ||
      !rootStat.isDirectory() ||
      rootStat.dev < 0n ||
      rootIno === 0n
    ) {
      return symlinkSwapError();
    }
    const rootRealBefore = fs.realpathSync.native(expectedRoot);
    if (!sameCanonicalPath(rootRealBefore, expectedRoot, hostPlatform)) {
      return symlinkSwapError();
    }

    const segments = relativeSegmentsStrictlyWithin(
      expectedRoot,
      candidateFile,
      hostPlatform,
    );
    if (!segments) return symlinkSwapError();
    const relFromRoot = options.relFromRoot ?? segments.join("/");

    const ancestors: DirSegmentIdentity[] = [];
    let cursor = expectedRoot;
    for (let i = 0; i < segments.length - 1; i += 1) {
      cursor = path.join(cursor, segments[i]!);
      const st = fs.lstatSync(cursor, { bigint: true });
      const segIno = BigInt.asUintN(64, st.ino);
      if (
        st.isSymbolicLink() ||
        !st.isDirectory() ||
        st.dev < 0n ||
        segIno === 0n
      ) {
        return symlinkSwapError();
      }
      ancestors.push({ path: cursor, dev: st.dev, ino: segIno });
    }

    const expectedFile = normalizePlatformPath(
      path.join(cursor, segments[segments.length - 1]!),
      hostPlatform,
    );
    const preLeafStat = fs.lstatSync(expectedFile, { bigint: true });
    const preErr = validatePreOpenRegularFileIdentity(
      preLeafStat,
      hardlinkMessage,
    );
    if (preErr) return preErr;
    if (
      options.expectedIdentity &&
      !matchesRegularFileIdentity(preLeafStat, options.expectedIdentity)
    ) {
      return identityMismatchError();
    }

    const realBefore = fs.realpathSync.native(expectedFile);
    if (
      !sameCanonicalPath(realBefore, expectedFile, hostPlatform) ||
      !isPathWithinRoot(
        expectedRoot,
        normalizePlatformPath(realBefore, hostPlatform),
        hostPlatform,
      )
    ) {
      return symlinkSwapError();
    }
    if (
      enforceSensitivity &&
      isSensitiveWorkspaceFilePath(expectedRoot, relFromRoot, expectedFile)
    ) {
      return sensitiveBlockedInspectError();
    }

    const openFlags = options.openFlags ?? defaultConfinedOpenFlags();
    fd = fs.openSync(expectedFile, openFlags);
    const st = fs.fstatSync(fd, { bigint: true });
    const postErr = validateOpenedRegularFileIdentity(
      preLeafStat,
      st,
      hardlinkMessage,
    );
    if (postErr) return postErr;
    if (
      st.nlink !== 1n ||
      (options.expectedIdentity &&
        !matchesRegularFileIdentity(st, options.expectedIdentity))
    ) {
      return identityMismatchError();
    }

    if (targetPlatform === "linux") {
      const readlinkSyncFn =
        options.readlinkSync ?? ((p: string) => fs.readlinkSync(p));
      let fdLink: string | null = null;
      try {
        fdLink = readlinkSyncFn(`/proc/self/fd/${String(fd)}`);
      } catch {
        fdLink = null;
      }
      const fdErr = verifyLinuxFdDentry(
        fdLink,
        expectedRoot,
        expectedFile,
        relFromRoot,
        enforceSensitivity,
        options.isDisallowedPath,
      );
      if (fdErr) return fdErr;
    }

    const rootStatAfter = fs.lstatSync(expectedRoot, { bigint: true });
    if (
      !matchesDirIdentity(rootStatAfter, { dev: rootStat.dev, ino: rootIno })
    ) {
      return symlinkSwapError();
    }
    const rootRealAfter = fs.realpathSync.native(expectedRoot);
    if (!sameCanonicalPath(rootRealAfter, expectedRoot, hostPlatform)) {
      return symlinkSwapError();
    }
    for (const anc of ancestors) {
      const ancStatAfter = fs.lstatSync(anc.path, { bigint: true });
      if (!matchesDirIdentity(ancStatAfter, anc)) {
        return symlinkSwapError();
      }
    }
    const realAfter = fs.realpathSync.native(expectedFile);
    if (
      !sameCanonicalPath(realAfter, expectedFile, hostPlatform) ||
      !isPathWithinRoot(
        expectedRoot,
        normalizePlatformPath(realAfter, hostPlatform),
        hostPlatform,
      )
    ) {
      return symlinkSwapError();
    }
    const postLeafStat = fs.lstatSync(expectedFile, { bigint: true });
    const postLeafErr = validateOpenedRegularFileIdentity(
      postLeafStat,
      st,
      hardlinkMessage,
    );
    if (postLeafErr) return postLeafErr;
    if (
      postLeafStat.nlink !== 1n ||
      (options.expectedIdentity &&
        !matchesRegularFileIdentity(postLeafStat, options.expectedIdentity))
    ) {
      return identityMismatchError();
    }

    const sizeCheck = validateBigIntFileSize(st.size);
    if (!sizeCheck.ok) return sizeCheck;

    keepOpen = true;
    return {
      ok: true,
      fd,
      sizeBytes: sizeCheck.sizeBytes,
      sizeBigInt: st.size,
    };
  } catch (error) {
    return mapFileOpenError(error, candidateFile, targetPlatform);
  } finally {
    if (!keepOpen && fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/**
 * Asynchronously opens a single-link regular file strictly confined inside
 * `rootReal`, verifying pre-open and post-open ancestor directory `(dev, ino)`
 * chains, `O_NOFOLLOW | O_NONBLOCK`, 64-bit BigInt `(dev, ino)` identity,
 * `nlink === 1n`, post-open `realpath`, and Linux `/proc/self/fd/<fd>` dentry
 * confinement before returning the owned `FileHandle`.
 */
export async function openConfinedRegularFileAsync(
  rootReal: string,
  realPath: string,
  options: OpenConfinedRegularFileAsyncOptions = {},
): Promise<OpenedConfinedRegularFileAsync | WorkspaceInspectError> {
  const hostPlatform = process.platform;
  const targetPlatform = options.platform ?? hostPlatform;
  const enforceSensitivity = options.enforceWorkspaceSensitivity ?? true;
  const hardlinkMessage =
    options.hardlinkMessage ?? "Hardlinked files cannot be read.";
  const expectedRoot = normalizePlatformPath(rootReal, hostPlatform);
  const candidateFile = normalizePlatformPath(realPath, hostPlatform);

  if (enforceSensitivity && isSensitiveWorkspaceDirPath(expectedRoot)) {
    return sensitiveBlockedInspectError();
  }

  let handle: FileHandle | undefined;
  let keepOpen = false;
  try {
    const rootStat = await fsp.lstat(expectedRoot, { bigint: true });
    const rootIno = BigInt.asUintN(64, rootStat.ino);
    if (
      rootStat.isSymbolicLink() ||
      !rootStat.isDirectory() ||
      rootStat.dev < 0n ||
      rootIno === 0n
    ) {
      return symlinkSwapError();
    }
    const rootRealBefore = await fsp.realpath(expectedRoot);
    if (!sameCanonicalPath(rootRealBefore, expectedRoot, hostPlatform)) {
      return symlinkSwapError();
    }

    const segments = relativeSegmentsStrictlyWithin(
      expectedRoot,
      candidateFile,
      hostPlatform,
    );
    if (!segments) return symlinkSwapError();
    const relFromRoot = options.relFromRoot ?? segments.join("/");

    const ancestors: DirSegmentIdentity[] = [];
    let cursor = expectedRoot;
    for (let i = 0; i < segments.length - 1; i += 1) {
      cursor = path.join(cursor, segments[i]!);
      const st = await fsp.lstat(cursor, { bigint: true });
      const segIno = BigInt.asUintN(64, st.ino);
      if (
        st.isSymbolicLink() ||
        !st.isDirectory() ||
        st.dev < 0n ||
        segIno === 0n
      ) {
        return symlinkSwapError();
      }
      ancestors.push({ path: cursor, dev: st.dev, ino: segIno });
    }

    const expectedFile = normalizePlatformPath(
      path.join(cursor, segments[segments.length - 1]!),
      hostPlatform,
    );
    const preLeafStat = await fsp.lstat(expectedFile, { bigint: true });
    const preErr = validatePreOpenRegularFileIdentity(
      preLeafStat,
      hardlinkMessage,
    );
    if (preErr) return preErr;
    if (
      options.expectedIdentity &&
      !matchesRegularFileIdentity(preLeafStat, options.expectedIdentity)
    ) {
      return identityMismatchError();
    }

    const realBefore = await fsp.realpath(expectedFile);
    if (
      !sameCanonicalPath(realBefore, expectedFile, hostPlatform) ||
      !isPathWithinRoot(
        expectedRoot,
        normalizePlatformPath(realBefore, hostPlatform),
        hostPlatform,
      )
    ) {
      return symlinkSwapError();
    }
    if (
      enforceSensitivity &&
      isSensitiveWorkspaceFilePath(expectedRoot, relFromRoot, expectedFile)
    ) {
      return sensitiveBlockedInspectError();
    }

    const openFlags = options.openFlags ?? defaultConfinedOpenFlags();
    handle = await fsp.open(expectedFile, openFlags);
    const st = await handle.stat({ bigint: true });
    const postErr = validateOpenedRegularFileIdentity(
      preLeafStat,
      st,
      hardlinkMessage,
    );
    if (postErr) return postErr;
    if (
      st.nlink !== 1n ||
      (options.expectedIdentity &&
        !matchesRegularFileIdentity(st, options.expectedIdentity))
    ) {
      return identityMismatchError();
    }

    if (targetPlatform === "linux") {
      const readlinkFn = options.readlink ?? ((p: string) => fsp.readlink(p));
      const fdLink = await readlinkFn(
        `/proc/self/fd/${String(handle.fd)}`,
      ).catch(() => null);
      const fdErr = verifyLinuxFdDentry(
        fdLink,
        expectedRoot,
        expectedFile,
        relFromRoot,
        enforceSensitivity,
        options.isDisallowedPath,
      );
      if (fdErr) return fdErr;
    }

    const rootStatAfter = await fsp.lstat(expectedRoot, { bigint: true });
    if (
      !matchesDirIdentity(rootStatAfter, { dev: rootStat.dev, ino: rootIno })
    ) {
      return symlinkSwapError();
    }
    const rootRealAfter = await fsp.realpath(expectedRoot);
    if (!sameCanonicalPath(rootRealAfter, expectedRoot, hostPlatform)) {
      return symlinkSwapError();
    }
    for (const anc of ancestors) {
      const ancStatAfter = await fsp.lstat(anc.path, { bigint: true });
      if (!matchesDirIdentity(ancStatAfter, anc)) {
        return symlinkSwapError();
      }
    }
    const realAfter = await fsp.realpath(expectedFile);
    if (
      !sameCanonicalPath(realAfter, expectedFile, hostPlatform) ||
      !isPathWithinRoot(
        expectedRoot,
        normalizePlatformPath(realAfter, hostPlatform),
        hostPlatform,
      )
    ) {
      return symlinkSwapError();
    }
    const postLeafStat = await fsp.lstat(expectedFile, { bigint: true });
    const postLeafErr = validateOpenedRegularFileIdentity(
      postLeafStat,
      st,
      hardlinkMessage,
    );
    if (postLeafErr) return postLeafErr;
    if (
      postLeafStat.nlink !== 1n ||
      (options.expectedIdentity &&
        !matchesRegularFileIdentity(postLeafStat, options.expectedIdentity))
    ) {
      return identityMismatchError();
    }

    const sizeCheck = validateBigIntFileSize(st.size);
    if (!sizeCheck.ok) return sizeCheck;

    keepOpen = true;
    return {
      ok: true,
      handle,
      sizeBytes: sizeCheck.sizeBytes,
      sizeBigInt: st.size,
    };
  } catch (error) {
    return mapFileOpenError(error, candidateFile, targetPlatform);
  } finally {
    if (!keepOpen && handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
  }
}

async function readHandleBoundedPrefix(
  handle: FileHandle,
  sizeBigInt: bigint,
  sizeBytes: number,
  maxBytes: number,
): Promise<ConfinedFileReadData> {
  const maxBytesBig = BigInt(Math.max(0, Math.floor(maxBytes)));
  const toRead = Number(sizeBigInt < maxBytesBig ? sizeBigInt : maxBytesBig);
  const buf = Buffer.alloc(toRead);
  let bytesRead = 0;
  while (bytesRead < toRead) {
    const { bytesRead: n } = await handle.read(
      buf,
      bytesRead,
      toRead - bytesRead,
      bytesRead,
    );
    if (n <= 0) break;
    bytesRead += n;
  }
  return {
    ok: true,
    sizeBytes,
    bytes: buf.subarray(0, bytesRead),
  };
}

/**
 * Atomically opens and reads a bounded prefix of a confined regular file while
 * refusing symlinks, FIFOs, ancestor-swap races, TOCTOU inode swaps, and
 * hardlinked regular files. When `options.rootReal` is supplied, enforces full
 * pre/post-open ancestor segment confinement and Linux `/proc/self/fd` parity.
 */
export async function readConfinedRegularFileAsync(
  realPath: string,
  maxBytes: number,
  options?: ReadConfinedRegularFileOptions,
): Promise<ConfinedFileReadData | WorkspaceInspectError> {
  if (options?.rootReal !== undefined) {
    const opened = await openConfinedRegularFileAsync(
      options.rootReal,
      realPath,
      options,
    );
    if (!opened.ok) return opened;
    try {
      return await readHandleBoundedPrefix(
        opened.handle,
        opened.sizeBigInt,
        opened.sizeBytes,
        maxBytes,
      );
    } catch (error) {
      return mapFileOpenError(
        error,
        realPath,
        options.platform ?? process.platform,
      );
    } finally {
      await opened.handle.close().catch(() => undefined);
    }
  }

  let linfo: BigIntStats;
  try {
    linfo = await fsp.lstat(realPath, { bigint: true });
  } catch (error) {
    return mapFileOpenError(
      error,
      realPath,
      options?.platform ?? process.platform,
    );
  }
  const preStatErr = validatePreOpenRegularFileIdentity(
    linfo,
    options?.hardlinkMessage ?? "Hardlinked files cannot be read.",
  );
  if (preStatErr) return preStatErr;

  const openFlags = options?.openFlags ?? defaultConfinedOpenFlags();
  const targetPlatform = options?.platform ?? process.platform;
  let handle: FileHandle | undefined;
  try {
    handle = await fsp.open(realPath, openFlags);
    const st = await handle.stat({ bigint: true });
    const postErr = validateOpenedRegularFileIdentity(
      linfo,
      st,
      options?.hardlinkMessage ?? "Hardlinked files cannot be read.",
    );
    if (postErr) return postErr;
    if (st.nlink !== 1n) {
      return identityMismatchError();
    }
    if (targetPlatform === "linux") {
      const readlinkFn = options?.readlink ?? ((p: string) => fsp.readlink(p));
      const fdLink = await readlinkFn(
        `/proc/self/fd/${String(handle.fd)}`,
      ).catch(() => null);
      const expectedReal = await fsp.realpath(realPath).catch(() => null);
      if (
        !fdLink ||
        fdLink.endsWith(" (deleted)") ||
        !expectedReal ||
        normalizePlatformPath(fdLink, "linux") !==
          normalizePlatformPath(expectedReal, "linux")
      ) {
        return symlinkSwapError();
      }
    }
    const postLinfo = await fsp.lstat(realPath, { bigint: true });
    const postLstatErr = validateOpenedRegularFileIdentity(
      postLinfo,
      st,
      options?.hardlinkMessage ?? "Hardlinked files cannot be read.",
    );
    if (postLstatErr) return postLstatErr;
    if (postLinfo.nlink !== 1n) {
      return identityMismatchError();
    }
    const sizeCheck = validateBigIntFileSize(st.size);
    if (!sizeCheck.ok) return sizeCheck;
    return await readHandleBoundedPrefix(
      handle,
      st.size,
      sizeCheck.sizeBytes,
      maxBytes,
    );
  } catch (error) {
    return mapFileOpenError(error, realPath, targetPlatform);
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
  }
}
