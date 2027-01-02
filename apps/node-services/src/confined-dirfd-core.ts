import { constants as fsConstants, type BigIntStats } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  rmdir,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";

import { isNodeError } from "@linger/service-kit";

import {
  assertRegularSingleLinkStat,
  hasAsciiControlChars,
  isCanonicalPathStrictlyInsideRoot,
  pinParentDir,
  verifyLinuxFdConfinement,
  verifyParentConfinement,
  type PinnedParentDir,
} from "./confined-path-pin.js";

const NOFOLLOW =
  process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0);

export const DIR_OPEN_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_DIRECTORY ?? 0) |
  NOFOLLOW |
  (fsConstants.O_NONBLOCK ?? 0);

export const OPEN_READ_NOFOLLOW_FLAGS =
  fsConstants.O_RDONLY | NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0);

export const OPEN_EXCLUSIVE_WRITE_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  NOFOLLOW |
  (fsConstants.O_NONBLOCK ?? 0);

export interface EntryIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

export function isSafeSingleSegment(segment: string): boolean {
  return (
    typeof segment === "string" &&
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !hasAsciiControlChars(segment)
  );
}

export function assertSafeSingleSegment(segment: string, label: string): void {
  if (!isSafeSingleSegment(segment)) {
    throw new Error(`${label} directory segment is invalid`);
  }
}

export function matchesIdentity(
  stat: BigIntStats,
  expected: EntryIdentity | undefined,
): boolean {
  return !expected || (stat.dev === expected.dev && stat.ino === expected.ino);
}

/**
 * Kernel-anchored directory handle pinned to a verified `PinnedParentDir`.
 * On Linux, every child operation resolves through `/proc/self/fd/<fd>/<name>`
 * so concurrent `renameat2(RENAME_EXCHANGE)` swaps on ancestor or directory
 * paths cannot redirect child syscalls outside the pinned directory inode.
 */
export class PinnedDirFd {
  readonly pinned: PinnedParentDir;
  readonly #handle: FileHandle | undefined;
  readonly #label: string;
  #closed = false;

  constructor(
    pinned: PinnedParentDir,
    handle: FileHandle | undefined,
    label: string,
  ) {
    this.pinned = pinned;
    this.#handle = handle;
    this.#label = label;
  }

  get fd(): number | undefined {
    return this.#closed ? undefined : this.#handle?.fd;
  }

  get dirPath(): string {
    if (this.#closed) {
      throw new Error(`${this.#label} directory handle is closed`);
    }
    return process.platform === "linux" && this.#handle
      ? `/proc/self/fd/${String(this.#handle.fd)}`
      : this.pinned.canonicalPath;
  }

  entryPath(segment: string, label = this.#label): string {
    assertSafeSingleSegment(segment, label);
    const sep = process.platform === "linux" && this.#handle ? "/" : path.sep;
    return `${this.dirPath}${sep}${segment}`;
  }

  async verifyStillConfined(label = this.#label): Promise<void> {
    if (this.#closed) {
      throw new Error(`${label} directory handle is closed`);
    }
    if (this.#handle) {
      const fdStat = await this.#handle.stat({ bigint: true });
      if (
        !fdStat.isDirectory() ||
        fdStat.dev !== this.pinned.dev ||
        fdStat.ino !== this.pinned.ino
      ) {
        throw new Error(`${label} parent directory identity changed`);
      }
      if (process.platform === "linux") {
        await verifyLinuxFdConfinement(
          this.#handle.fd,
          this.pinned.canonicalPath,
          { mode: "exclusive_write", label },
        );
        return;
      }
    }
    await verifyParentConfinement(this.pinned.parentDir, this.pinned, label);
  }

  async readdirNames(label = this.#label): Promise<string[]> {
    await this.verifyStillConfined(label);
    try {
      return await readdir(this.dirPath);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return [];
      throw error;
    }
  }

  async lstatEntry(
    segment: string,
    label = this.#label,
  ): Promise<BigIntStats | undefined> {
    await this.verifyStillConfined(label);
    try {
      return await lstat(this.entryPath(segment, label), { bigint: true });
    } catch (error) {
      if (isNodeError(error, "ENOENT") || isNodeError(error, "ENOTDIR")) {
        return undefined;
      }
      throw error;
    }
  }

  async openChildDirFd(
    segment: string,
    label = this.#label,
    expectedIdentity?: EntryIdentity,
  ): Promise<PinnedDirFd | undefined> {
    assertSafeSingleSegment(segment, label);
    await this.verifyStillConfined(label);
    const childEntry = this.entryPath(segment, label);
    const childStat = await this.lstatEntry(segment, label);
    if (!childStat) return undefined;
    if (childStat.isSymbolicLink()) {
      throw new Error(`${label} directory must not be a symlink`);
    }
    if (!childStat.isDirectory()) {
      throw new Error(`${label} path must be a directory`);
    }
    if (!matchesIdentity(childStat, expectedIdentity)) {
      throw new Error(`${label} directory identity changed`);
    }
    const expectedCanonical = path.join(this.pinned.canonicalPath, segment);
    if (
      !isCanonicalPathStrictlyInsideRoot(
        this.pinned.canonicalPath,
        expectedCanonical,
      )
    ) {
      throw new Error(`${label} directory escaped confined path`);
    }
    const childParentDir = path.join(this.pinned.parentDir, segment);
    if (process.platform === "win32") {
      const pinnedChild = await pinParentDir(childParentDir, label);
      if (
        pinnedChild.dev !== childStat.dev ||
        pinnedChild.ino !== childStat.ino ||
        !isCanonicalPathStrictlyInsideRoot(
          this.pinned.canonicalPath,
          pinnedChild.canonicalPath,
        )
      ) {
        throw new Error(`${label} directory escaped confined path`);
      }
      return new PinnedDirFd(pinnedChild, undefined, label);
    }
    return this.#openPosixChildDirFd(
      childEntry,
      childParentDir,
      expectedCanonical,
      { dev: childStat.dev, ino: childStat.ino },
      label,
    );
  }

  async #openPosixChildDirFd(
    childEntry: string,
    childParentDir: string,
    expectedCanonical: string,
    expectedId: EntryIdentity,
    label: string,
  ): Promise<PinnedDirFd | undefined> {
    let handle: FileHandle;
    try {
      handle = await open(childEntry, DIR_OPEN_FLAGS);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return undefined;
      if (isNodeError(error, "ELOOP")) {
        throw new Error(`${label} directory must not be a symlink`, {
          cause: error,
        });
      }
      throw error;
    }
    let keep = false;
    try {
      const fdStat = await handle.stat({ bigint: true });
      if (!fdStat.isDirectory() || !matchesIdentity(fdStat, expectedId)) {
        throw new Error(`${label} directory identity changed`);
      }
      if (process.platform === "linux") {
        await verifyLinuxFdConfinement(handle.fd, expectedCanonical, {
          mode: "exclusive_write",
          label,
        });
      } else {
        const pinnedCheck = await pinParentDir(childParentDir, label);
        if (
          pinnedCheck.canonicalPath !== expectedCanonical ||
          !matchesIdentity(fdStat, pinnedCheck)
        ) {
          throw new Error(`${label} directory escaped confined path`);
        }
      }
      await this.verifyStillConfined(label);
      keep = true;
      return new PinnedDirFd(
        {
          parentDir: childParentDir,
          canonicalPath: expectedCanonical,
          dev: fdStat.dev,
          ino: fdStat.ino,
        },
        handle,
        label,
      );
    } finally {
      if (!keep) await handle.close().catch(() => undefined);
    }
  }

  async ensureChildDirFd(
    segment: string,
    label = this.#label,
    dirMode = 0o700,
  ): Promise<PinnedDirFd> {
    assertSafeSingleSegment(segment, label);
    await this.verifyStillConfined(label);
    const existing = await this.lstatEntry(segment, label);
    if (!existing) {
      try {
        await mkdir(this.entryPath(segment, label), { mode: dirMode });
      } catch (error) {
        if (!isNodeError(error, "EEXIST")) throw error;
      }
    } else if (existing.isSymbolicLink()) {
      throw new Error(`${label} directory must not be a symlink`);
    } else if (!existing.isDirectory()) {
      throw new Error(`${label} path must be a directory`);
    }
    const opened = await this.openChildDirFd(segment, label);
    if (!opened) throw new Error(`${label} directory could not be opened`);
    return opened;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#handle?.close().catch(() => undefined);
  }
}

export async function openPinnedDirFd(
  pinned: PinnedParentDir,
  label = "Target",
): Promise<PinnedDirFd> {
  await verifyParentConfinement(pinned.parentDir, pinned, label);
  if (process.platform === "win32") {
    return new PinnedDirFd(pinned, undefined, label);
  }
  let handle: FileHandle;
  try {
    handle = await open(pinned.canonicalPath, DIR_OPEN_FLAGS);
  } catch (error) {
    if (isNodeError(error, "ELOOP")) {
      throw new Error(`${label} directory must not be a symlink`, {
        cause: error,
      });
    }
    throw error;
  }
  let keep = false;
  try {
    const fdStat = await handle.stat({ bigint: true });
    if (!fdStat.isDirectory() || !matchesIdentity(fdStat, pinned)) {
      throw new Error(`${label} parent directory identity changed`);
    }
    if (process.platform === "linux") {
      await verifyLinuxFdConfinement(handle.fd, pinned.canonicalPath, {
        mode: "exclusive_write",
        label,
      });
    } else {
      await verifyParentConfinement(pinned.parentDir, pinned, label);
    }
    keep = true;
    return new PinnedDirFd(pinned, handle, label);
  } finally {
    if (!keep) await handle.close().catch(() => undefined);
  }
}

export interface UnlinkConfinedEntryOptions {
  readonly label?: string;
  readonly expectedIdentity?: EntryIdentity;
  readonly allowSymlink?: boolean;
}

export async function unlinkConfinedEntryInDirFd(
  dirFd: PinnedDirFd,
  baseName: string,
  options: UnlinkConfinedEntryOptions = {},
): Promise<boolean> {
  const label = options.label ?? "Target";
  assertSafeSingleSegment(baseName, label);
  const target = dirFd.entryPath(baseName, label);
  await dirFd.verifyStillConfined(label);
  let finalStat: BigIntStats;
  try {
    finalStat = await lstat(target, { bigint: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return false;
    throw error;
  }
  if (!matchesIdentity(finalStat, options.expectedIdentity)) {
    throw new Error(`${label} identity changed before unlink`);
  }
  if (finalStat.isSymbolicLink()) {
    if (!options.allowSymlink) {
      throw new Error(`${label} must not be a symlink`);
    }
  } else {
    assertRegularSingleLinkStat(finalStat, label);
  }
  try {
    await unlink(target);
    return true;
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return false;
    if (
      process.platform === "win32" &&
      finalStat.isSymbolicLink() &&
      (isNodeError(error, "EPERM") || isNodeError(error, "EISDIR"))
    ) {
      await rmdir(target);
      return true;
    }
    throw error;
  }
}

export async function withPinnedDirFd<T>(
  pinned: PinnedParentDir,
  label: string,
  fn: (dirFd: PinnedDirFd) => Promise<T>,
): Promise<T> {
  const dirFd = await openPinnedDirFd(pinned, label);
  try {
    return await fn(dirFd);
  } finally {
    await dirFd.close();
  }
}
