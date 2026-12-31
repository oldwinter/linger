import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  realpathSync,
  type BigIntStats,
} from "node:fs";
import { lstat, mkdir, open, readlink, realpath } from "node:fs/promises";
import path from "node:path";

import { isNodeError } from "@linger/service-kit";

const DARWIN_CANONICAL_SYMLINK_TARGETS = new Map<string, ReadonlySet<string>>([
  ["/tmp", new Set(["private/tmp", "/private/tmp"])],
  ["/var", new Set(["private/var", "/private/var"])],
  ["/etc", new Set(["private/etc", "/private/etc"])],
]);

export interface PinnedParentDir {
  readonly parentDir: string;
  readonly canonicalPath: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

export type LinuxFdConfinementMode = "read" | "exclusive_write";

export interface LinuxFdConfinementOptions {
  readonly mode: LinuxFdConfinementMode;
  readonly label?: string;
  readonly platform?: NodeJS.Platform;
  readonly readlink?: (targetPath: string) => Promise<string>;
}

export interface LinuxFdConfinementSyncOptions {
  readonly mode: LinuxFdConfinementMode;
  readonly label?: string;
  readonly platform?: NodeJS.Platform;
  readonly readlinkSync?: (targetPath: string) => string;
}

/** Thrown when a confined regular file exceeds its configured byte cap. */
export class ConfinedFileTooLargeError extends Error {
  readonly sizeBytes: number;
  readonly maxBytes: number;

  constructor(label: string, sizeBytes: number, maxBytes: number) {
    super(`${label} exceeds maximum allowed size of ${String(maxBytes)} bytes`);
    this.name = "ConfinedFileTooLargeError";
    this.sizeBytes = sizeBytes;
    this.maxBytes = maxBytes;
  }
}

/** Thrown when a confined file was replaced atomically between lstat and open. */
export class ConfinedFileConcurrentReplaceError extends Error {
  constructor(label: string) {
    super(`${label} changed concurrently during open`);
    this.name = "ConfinedFileConcurrentReplaceError";
  }
}

export function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function hasTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[/\\]+/u).includes("..");
}

export function isCanonicalPathStrictlyInsideRoot(
  rootCanonicalPath: string,
  candidatePath: string,
): boolean {
  const rel = path.relative(rootCanonicalPath, candidatePath);
  if (rel.length === 0 || rel === "." || rel === "..") {
    return false;
  }
  return (
    !rel.startsWith(`..${path.sep}`) &&
    !rel.startsWith("../") &&
    !rel.startsWith("..\\") &&
    !path.isAbsolute(rel)
  );
}

export function parseConfinedFilePath(
  filePath: string,
  label: string,
): {
  readonly resolvedPath: string;
  readonly parentDir: string;
  readonly baseName: string;
} {
  if (typeof filePath !== "string") {
    throw new Error(`${label} path must be a non-empty string`);
  }
  const trimmed = filePath.trim();
  if (trimmed.length === 0 || hasAsciiControlChars(trimmed)) {
    throw new Error(`${label} path must be a valid non-empty path`);
  }
  const resolvedPath = path.resolve(trimmed);
  const parsed = path.parse(resolvedPath);
  const relative = resolvedPath.slice(parsed.root.length);
  const segments = relative.split(path.sep).filter((seg) => seg.length > 0);
  if (segments.length === 0) {
    throw new Error(`${label} must be a regular file`);
  }
  const baseName = path.basename(resolvedPath);
  if (!baseName || baseName === "." || baseName === "..") {
    throw new Error(`${label} must be a regular file`);
  }
  return {
    resolvedPath,
    parentDir: path.dirname(resolvedPath),
    baseName,
  };
}

export function assertValidMaxBytes(maxBytes: number, label: string): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error(`${label} maxBytes must be a non-negative safe integer`);
  }
}

export function assertRegularSingleLinkStat(
  stat: BigIntStats,
  label: string,
  maxBytes?: number,
  allowEmpty = true,
): void {
  if (stat.isSymbolicLink()) {
    throw new Error(`${label} must not be a symlink`);
  }
  if (!stat.isFile()) {
    throw new Error(`${label} must be a regular file`);
  }
  if (stat.nlink !== 1n) {
    throw new Error(`${label} must not be hard-linked`);
  }
  if (maxBytes !== undefined && stat.size > BigInt(maxBytes)) {
    throw new ConfinedFileTooLargeError(label, Number(stat.size), maxBytes);
  }
  if (!allowEmpty && stat.size <= 0n) {
    throw new Error(`${label} must not be empty`);
  }
}

function isDarwinCanonicalSystemSymlinkSync(candidatePath: string): boolean {
  if (process.platform !== "darwin") {
    return false;
  }
  const allowedTargets = DARWIN_CANONICAL_SYMLINK_TARGETS.get(candidatePath);
  if (!allowedTargets) {
    return false;
  }
  try {
    return allowedTargets.has(readlinkSync(candidatePath));
  } catch {
    return false;
  }
}

async function isDarwinCanonicalSystemSymlink(
  candidatePath: string,
): Promise<boolean> {
  if (process.platform !== "darwin") {
    return false;
  }
  const allowedTargets = DARWIN_CANONICAL_SYMLINK_TARGETS.get(candidatePath);
  if (!allowedTargets) {
    return false;
  }
  try {
    return allowedTargets.has(await readlink(candidatePath));
  } catch {
    return false;
  }
}

function isAllowedLinuxFdTarget(
  fdLink: string,
  expectedCanonicalPath: string,
  mode: LinuxFdConfinementMode,
): boolean {
  if (fdLink === expectedCanonicalPath) {
    return true;
  }
  if (mode === "read") {
    return fdLink === `${expectedCanonicalPath} (deleted)`;
  }
  return false;
}

function splitPathFromRoot(directoryPath: string): {
  readonly normalized: string;
  readonly root: string;
  readonly segments: readonly string[];
} {
  const normalized = path.resolve(directoryPath);
  const parsed = path.parse(normalized);
  const relative = normalized.slice(parsed.root.length);
  return {
    normalized,
    root: parsed.root,
    segments: relative.split(path.sep).filter((seg) => seg.length > 0),
  };
}

/**
 * Synchronously walks every existing component from filesystem root down to
 * `directoryPath`, rejecting any symlink (except macOS canonical `/tmp`,
 * `/var`, `/etc` OS root symlinks) and any non-directory ancestor.
 */
export function assertNoSymlinkAncestorsSync(
  directoryPath: string,
  label = "Target",
): void {
  const { root, segments } = splitPathFromRoot(directoryPath);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        break;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      if (isDarwinCanonicalSystemSymlinkSync(current)) {
        continue;
      }
      throw new Error(`${label} directory must not be a symlink`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`${label} parent path must be a directory`);
    }
  }
}

/**
 * Walks every existing component from filesystem root down to `directoryPath`,
 * rejecting any symlink (except macOS canonical `/tmp`, `/var`, `/etc` OS root
 * symlinks) and any non-directory ancestor.
 */
export async function assertNoSymlinkAncestors(
  directoryPath: string,
  label = "Target",
): Promise<void> {
  const { root, segments } = splitPathFromRoot(directoryPath);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = await lstat(current);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        break;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      if (await isDarwinCanonicalSystemSymlink(current)) {
        continue;
      }
      throw new Error(`${label} directory must not be a symlink`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`${label} parent path must be a directory`);
    }
  }
}

/**
 * Ensures `directoryPath` exists by walking segments from root without
 * traversing symlinks, then returns its pinned identity.
 */
export function ensureConfinedParentDirSync(
  directoryPath: string,
  label = "Target",
  dirMode = 0o700,
): PinnedParentDir {
  const { normalized, root, segments } = splitPathFromRoot(directoryPath);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) {
        throw error;
      }
      try {
        mkdirSync(current, { mode: dirMode });
      } catch (mkdirError) {
        if (!isNodeError(mkdirError, "EEXIST")) {
          throw mkdirError;
        }
      }
      stat = lstatSync(current);
    }
    if (stat.isSymbolicLink()) {
      if (isDarwinCanonicalSystemSymlinkSync(current)) {
        continue;
      }
      throw new Error(`${label} directory must not be a symlink`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`${label} parent path must be a directory`);
    }
  }
  return pinParentDirSync(normalized, label);
}

/**
 * Async mirror of `ensureConfinedParentDirSync`: creates missing directory
 * segments one level at a time without traversing symlinks, then pins parent.
 */
export async function ensureConfinedParentDir(
  directoryPath: string,
  label = "Target",
  dirMode = 0o700,
): Promise<PinnedParentDir> {
  const { normalized, root, segments } = splitPathFromRoot(directoryPath);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = await lstat(current);
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) {
        throw error;
      }
      try {
        await mkdir(current, { mode: dirMode });
      } catch (mkdirError) {
        if (!isNodeError(mkdirError, "EEXIST")) {
          throw mkdirError;
        }
      }
      stat = await lstat(current);
    }
    if (stat.isSymbolicLink()) {
      if (await isDarwinCanonicalSystemSymlink(current)) {
        continue;
      }
      throw new Error(`${label} directory must not be a symlink`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`${label} parent path must be a directory`);
    }
  }
  return pinParentDir(normalized, label);
}

/**
 * Verifies symlink-free ancestors and pins `parentDir`'s canonical path and
 * BigInt `(dev, ino)` identity.
 */
export async function pinParentDir(
  parentDir: string,
  label = "Target",
): Promise<PinnedParentDir> {
  const resolvedParent = path.resolve(parentDir);
  await assertNoSymlinkAncestors(resolvedParent, label);
  const canonicalPath = await realpath(resolvedParent);
  let dirStat = await lstat(resolvedParent, { bigint: true });
  if (dirStat.isSymbolicLink()) {
    if (!(await isDarwinCanonicalSystemSymlink(resolvedParent))) {
      throw new Error(`${label} directory must not be a symlink`);
    }
    dirStat = await lstat(canonicalPath, { bigint: true });
  }
  if (!dirStat.isDirectory()) {
    throw new Error(`${label} parent path must be a directory`);
  }
  const canonicalStat = await lstat(canonicalPath, { bigint: true });
  if (
    !canonicalStat.isDirectory() ||
    canonicalStat.dev !== dirStat.dev ||
    canonicalStat.ino !== dirStat.ino
  ) {
    throw new Error(`${label} parent directory identity mismatch`);
  }
  return {
    parentDir: resolvedParent,
    canonicalPath,
    dev: dirStat.dev,
    ino: dirStat.ino,
  };
}

/** Synchronous mirror of `pinParentDir`. */
export function pinParentDirSync(
  parentDir: string,
  label = "Target",
): PinnedParentDir {
  const resolvedParent = path.resolve(parentDir);
  assertNoSymlinkAncestorsSync(resolvedParent, label);
  const canonicalPath = realpathSync(resolvedParent);
  let dirStat = lstatSync(resolvedParent, { bigint: true });
  if (dirStat.isSymbolicLink()) {
    if (!isDarwinCanonicalSystemSymlinkSync(resolvedParent)) {
      throw new Error(`${label} directory must not be a symlink`);
    }
    dirStat = lstatSync(canonicalPath, { bigint: true });
  }
  if (!dirStat.isDirectory()) {
    throw new Error(`${label} parent path must be a directory`);
  }
  const canonicalStat = lstatSync(canonicalPath, { bigint: true });
  if (
    !canonicalStat.isDirectory() ||
    canonicalStat.dev !== dirStat.dev ||
    canonicalStat.ino !== dirStat.ino
  ) {
    throw new Error(`${label} parent directory identity mismatch`);
  }
  return {
    parentDir: resolvedParent,
    canonicalPath,
    dev: dirStat.dev,
    ino: dirStat.ino,
  };
}

/**
 * Re-verifies that `parentDir` remains symlink-free and still resolves to the
 * pinned `(canonicalPath, dev, ino)`.
 */
export async function verifyParentConfinement(
  parentDir: string,
  pinned: PinnedParentDir,
  label = "Target",
): Promise<void> {
  const resolvedParent = path.resolve(parentDir);
  await assertNoSymlinkAncestors(resolvedParent, label);
  const canonicalPath = await realpath(resolvedParent);
  if (canonicalPath !== pinned.canonicalPath) {
    throw new Error(`${label} parent directory escaped confined path`);
  }
  let dirStat = await lstat(resolvedParent, { bigint: true });
  if (dirStat.isSymbolicLink()) {
    if (!(await isDarwinCanonicalSystemSymlink(resolvedParent))) {
      throw new Error(`${label} directory must not be a symlink`);
    }
    dirStat = await lstat(canonicalPath, { bigint: true });
  }
  if (
    !dirStat.isDirectory() ||
    dirStat.dev !== pinned.dev ||
    dirStat.ino !== pinned.ino
  ) {
    throw new Error(`${label} parent directory identity changed`);
  }
}

/** Synchronous mirror of `verifyParentConfinement`. */
export function verifyParentConfinementSync(
  parentDir: string,
  pinned: PinnedParentDir,
  label = "Target",
): void {
  const resolvedParent = path.resolve(parentDir);
  assertNoSymlinkAncestorsSync(resolvedParent, label);
  const canonicalPath = realpathSync(resolvedParent);
  if (canonicalPath !== pinned.canonicalPath) {
    throw new Error(`${label} parent directory escaped confined path`);
  }
  let dirStat = lstatSync(resolvedParent, { bigint: true });
  if (dirStat.isSymbolicLink()) {
    if (!isDarwinCanonicalSystemSymlinkSync(resolvedParent)) {
      throw new Error(`${label} directory must not be a symlink`);
    }
    dirStat = lstatSync(canonicalPath, { bigint: true });
  }
  if (
    !dirStat.isDirectory() ||
    dirStat.dev !== pinned.dev ||
    dirStat.ino !== pinned.ino
  ) {
    throw new Error(`${label} parent directory identity changed`);
  }
}

/**
 * On Linux, verifies the kernel dentry path of an open file descriptor via
 * `/proc/self/fd/<fd>` against `expectedCanonicalPath`.
 */
export async function verifyLinuxFdConfinement(
  fd: number,
  expectedCanonicalPath: string,
  options: LinuxFdConfinementOptions,
): Promise<void> {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") {
    return;
  }
  const label = options.label ?? "Target";
  const readlinkFn = options.readlink ?? readlink;
  let fdLink: string;
  try {
    fdLink = await readlinkFn(`/proc/self/fd/${String(fd)}`);
  } catch {
    throw new Error(`${label} Linux fd confinement check failed`);
  }
  if (!isAllowedLinuxFdTarget(fdLink, expectedCanonicalPath, options.mode)) {
    throw new Error(`${label} open file descriptor escaped confined path`);
  }
}

/** Synchronous mirror of `verifyLinuxFdConfinement`. */
export function verifyLinuxFdConfinementSync(
  fd: number,
  expectedCanonicalPath: string,
  options: LinuxFdConfinementSyncOptions,
): void {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") {
    return;
  }
  const label = options.label ?? "Target";
  const readlinkFn = options.readlinkSync ?? readlinkSync;
  let fdLink: string;
  try {
    fdLink = readlinkFn(`/proc/self/fd/${String(fd)}`);
  } catch {
    throw new Error(`${label} Linux fd confinement check failed`);
  }
  if (!isAllowedLinuxFdTarget(fdLink, expectedCanonicalPath, options.mode)) {
    throw new Error(`${label} open file descriptor escaped confined path`);
  }
}

/**
 * Resolves and validates that `filePath` is an absolute, traversal-free path
 * strictly confined inside `confinedRoot`, without issuing any filesystem
 * syscalls against paths outside `confinedRoot`.
 */
export async function resolveConfinedFileUnderRoot(
  filePath: string,
  confinedRoot: PinnedParentDir,
  label: string,
): Promise<{
  readonly resolvedPath: string;
  readonly parentDir: string;
  readonly baseName: string;
  readonly pinnedParent: PinnedParentDir;
}> {
  if (typeof filePath !== "string") {
    throw new Error(`${label} path must be a non-empty string`);
  }
  const trimmed = filePath.trim();
  if (
    trimmed.length === 0 ||
    hasAsciiControlChars(trimmed) ||
    !path.isAbsolute(trimmed) ||
    hasTraversalSegment(trimmed)
  ) {
    throw new Error(`${label} path must be a valid confined absolute path`);
  }
  await verifyParentConfinement(confinedRoot.parentDir, confinedRoot, label);
  const parsed = parseConfinedFilePath(trimmed, label);
  const lexicallyInside =
    isCanonicalPathStrictlyInsideRoot(
      confinedRoot.parentDir,
      parsed.resolvedPath,
    ) ||
    isCanonicalPathStrictlyInsideRoot(
      confinedRoot.canonicalPath,
      parsed.resolvedPath,
    );
  if (!lexicallyInside) {
    throw new Error(`${label} path escapes confined directory`);
  }
  let pinnedParent: PinnedParentDir;
  if (
    parsed.parentDir === confinedRoot.parentDir ||
    parsed.parentDir === confinedRoot.canonicalPath
  ) {
    await verifyParentConfinement(parsed.parentDir, confinedRoot, label);
    pinnedParent = confinedRoot;
  } else {
    pinnedParent = await pinParentDir(parsed.parentDir, label);
    if (
      !isCanonicalPathStrictlyInsideRoot(
        confinedRoot.canonicalPath,
        pinnedParent.canonicalPath,
      )
    ) {
      throw new Error(`${label} path escapes confined directory`);
    }
    await verifyParentConfinement(confinedRoot.parentDir, confinedRoot, label);
  }
  if (
    !isCanonicalPathStrictlyInsideRoot(
      confinedRoot.canonicalPath,
      path.join(pinnedParent.canonicalPath, parsed.baseName),
    )
  ) {
    throw new Error(`${label} path escapes confined directory`);
  }
  return { ...parsed, pinnedParent };
}

/** Synchronous mirror of `resolveConfinedFileUnderRoot`. */
export function resolveConfinedFileUnderRootSync(
  filePath: string,
  confinedRoot: PinnedParentDir,
  label: string,
): {
  readonly resolvedPath: string;
  readonly parentDir: string;
  readonly baseName: string;
  readonly pinnedParent: PinnedParentDir;
} {
  if (typeof filePath !== "string") {
    throw new Error(`${label} path must be a non-empty string`);
  }
  const trimmed = filePath.trim();
  if (
    trimmed.length === 0 ||
    hasAsciiControlChars(trimmed) ||
    !path.isAbsolute(trimmed) ||
    hasTraversalSegment(trimmed)
  ) {
    throw new Error(`${label} path must be a valid confined absolute path`);
  }
  verifyParentConfinementSync(confinedRoot.parentDir, confinedRoot, label);
  const parsed = parseConfinedFilePath(trimmed, label);
  const lexicallyInside =
    isCanonicalPathStrictlyInsideRoot(
      confinedRoot.parentDir,
      parsed.resolvedPath,
    ) ||
    isCanonicalPathStrictlyInsideRoot(
      confinedRoot.canonicalPath,
      parsed.resolvedPath,
    );
  if (!lexicallyInside) {
    throw new Error(`${label} path escapes confined directory`);
  }
  let pinnedParent: PinnedParentDir;
  if (
    parsed.parentDir === confinedRoot.parentDir ||
    parsed.parentDir === confinedRoot.canonicalPath
  ) {
    verifyParentConfinementSync(parsed.parentDir, confinedRoot, label);
    pinnedParent = confinedRoot;
  } else {
    pinnedParent = pinParentDirSync(parsed.parentDir, label);
    if (
      !isCanonicalPathStrictlyInsideRoot(
        confinedRoot.canonicalPath,
        pinnedParent.canonicalPath,
      )
    ) {
      throw new Error(`${label} path escapes confined directory`);
    }
    verifyParentConfinementSync(confinedRoot.parentDir, confinedRoot, label);
  }
  if (
    !isCanonicalPathStrictlyInsideRoot(
      confinedRoot.canonicalPath,
      path.join(pinnedParent.canonicalPath, parsed.baseName),
    )
  ) {
    throw new Error(`${label} path escapes confined directory`);
  }
  return { ...parsed, pinnedParent };
}

/**
 * Enforces POSIX mode on an already-pinned directory via an `O_DIRECTORY |
 * O_NOFOLLOW` descriptor verified against `(dev, ino)` so symlinks are never
 * followed by `chmod`.
 */
export async function hardenConfinedDirMode(
  pinned: PinnedParentDir,
  dirMode: number,
  label = "Target",
): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  await verifyParentConfinement(pinned.parentDir, pinned, label);
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_DIRECTORY ?? 0) |
    (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await open(pinned.canonicalPath, flags);
  try {
    const fdStat = await handle.stat({ bigint: true });
    if (
      !fdStat.isDirectory() ||
      fdStat.dev !== pinned.dev ||
      fdStat.ino !== pinned.ino
    ) {
      throw new Error(`${label} parent directory identity changed`);
    }
    await handle.chmod(dirMode);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Synchronous mirror of `hardenConfinedDirMode`. */
export function hardenConfinedDirModeSync(
  pinned: PinnedParentDir,
  dirMode: number,
  label = "Target",
): void {
  if (process.platform === "win32") {
    return;
  }
  verifyParentConfinementSync(pinned.parentDir, pinned, label);
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_DIRECTORY ?? 0) |
    (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(pinned.canonicalPath, flags);
  try {
    const fdStat = fstatSync(fd, { bigint: true });
    if (
      !fdStat.isDirectory() ||
      fdStat.dev !== pinned.dev ||
      fdStat.ino !== pinned.ino
    ) {
      throw new Error(`${label} parent directory identity changed`);
    }
    fchmodSync(fd, dirMode);
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close failure while unwinding.
    }
  }
}
