import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import {
  lstat,
  open,
  rename,
  rmdir,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";

import { isNodeError } from "@linger/service-kit";

import {
  assertSafeSingleSegment,
  isSafeSingleSegment,
  matchesIdentity,
  OPEN_EXCLUSIVE_WRITE_FLAGS,
  openPinnedDirFd,
  PinnedDirFd,
  withPinnedDirFd,
  type EntryIdentity,
} from "./confined-dirfd-core.js";
import {
  assertRegularSingleLinkStat,
  verifyLinuxFdConfinement,
  verifyParentConfinement,
  type PinnedParentDir,
} from "./confined-path-pin.js";

export {
  assertSafeSingleSegment,
  isSafeSingleSegment,
  matchesIdentity,
  openPinnedDirFd,
  PinnedDirFd,
  withPinnedDirFd,
  type EntryIdentity,
};

const MAX_CONFINED_DIR_REMOVAL_DEPTH = 64;

export interface RemoveConfinedDirTreeDirFdOptions {
  readonly unlinkDescendantSymlinks?: boolean;
  readonly expectedIdentity?: EntryIdentity;
}

export interface UnlinkConfinedEntryOptions {
  readonly label?: string;
  readonly expectedIdentity?: EntryIdentity;
  readonly allowSymlink?: boolean;
}

export interface RenameConfinedEntryOptions {
  readonly label?: string;
  readonly expectedKind?: "file" | "directory";
  readonly expectedIdentity?: EntryIdentity;
  readonly disallowOverwrite?: boolean;
}

export interface WriteConfinedFileInDirFdOptions {
  readonly label?: string;
  readonly fileMode?: number;
  readonly linuxFdCheck?: {
    readonly platform?: NodeJS.Platform;
    readonly readlink?: (targetPath: string) => Promise<string>;
  };
}

export async function unlinkConfinedEntryInDirFd(
  dirFd: PinnedDirFd,
  baseName: string,
  options: UnlinkConfinedEntryOptions = {},
): Promise<boolean> {
  const label = options.label ?? "Target";
  assertSafeSingleSegment(baseName, label);
  await dirFd.verifyStillConfined(label);
  const target = dirFd.entryPath(baseName, label);
  let preStat: BigIntStats;
  try {
    preStat = await lstat(target, { bigint: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return false;
    throw error;
  }
  if (!matchesIdentity(preStat, options.expectedIdentity)) {
    throw new Error(`${label} identity changed before unlink`);
  }
  if (preStat.isSymbolicLink()) {
    if (!options.allowSymlink) {
      throw new Error(`${label} must not be a symlink`);
    }
  } else {
    assertRegularSingleLinkStat(preStat, label);
  }
  await dirFd.verifyStillConfined(label);
  const recheck = await lstat(target, { bigint: true });
  if (recheck.dev !== preStat.dev || recheck.ino !== preStat.ino) {
    throw new Error(`${label} identity changed before unlink`);
  }
  await dirFd.verifyStillConfined(label);
  try {
    await unlink(target);
    return true;
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return false;
    if (
      process.platform === "win32" &&
      preStat.isSymbolicLink() &&
      (isNodeError(error, "EPERM") || isNodeError(error, "EISDIR"))
    ) {
      await rmdir(target);
      return true;
    }
    throw error;
  }
}

export async function renameConfinedEntryInDirFd(
  dirFd: PinnedDirFd,
  srcBaseName: string,
  dstBaseName: string,
  options: RenameConfinedEntryOptions = {},
): Promise<boolean> {
  const label = options.label ?? "Target";
  if (
    !isSafeSingleSegment(srcBaseName) ||
    !isSafeSingleSegment(dstBaseName) ||
    srcBaseName === dstBaseName
  ) {
    return false;
  }
  const expectedKind = options.expectedKind ?? "file";
  await dirFd.verifyStillConfined(label);
  const srcPath = dirFd.entryPath(srcBaseName, label);
  const dstPath = dirFd.entryPath(dstBaseName, label);
  const preStat = await lstat(srcPath, { bigint: true });
  if (expectedKind === "directory") {
    if (preStat.isSymbolicLink() || !preStat.isDirectory()) {
      throw new Error(`${label} must be a real directory`);
    }
  } else {
    assertRegularSingleLinkStat(preStat, label);
  }
  if (!matchesIdentity(preStat, options.expectedIdentity)) return false;

  try {
    const dstStat = await lstat(dstPath, { bigint: true });
    if (options.disallowOverwrite) return false;
    if (expectedKind === "directory") {
      if (dstStat.isSymbolicLink() || !dstStat.isDirectory()) {
        throw new Error(`${label} destination must be a real directory`);
      }
    } else {
      assertRegularSingleLinkStat(dstStat, label);
    }
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) {
      if (options.disallowOverwrite) return false;
      throw error;
    }
  }

  await dirFd.verifyStillConfined(label);
  const recheck = await lstat(srcPath, { bigint: true });
  if (expectedKind === "directory") {
    if (recheck.isSymbolicLink() || !recheck.isDirectory()) return false;
  } else {
    assertRegularSingleLinkStat(recheck, label);
  }
  if (recheck.dev !== preStat.dev || recheck.ino !== preStat.ino) return false;
  await dirFd.verifyStillConfined(label);
  await rename(srcPath, dstPath);
  return true;
}

async function assertWritableTargetInDirFd(
  targetPath: string,
  label: string,
): Promise<void> {
  try {
    const stat = await lstat(targetPath, { bigint: true });
    assertRegularSingleLinkStat(stat, label);
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) throw error;
  }
}

export async function writeConfinedFileInDirFd(
  dirFd: PinnedDirFd,
  baseName: string,
  payload: string | Buffer | Uint8Array,
  options: WriteConfinedFileInDirFdOptions = {},
): Promise<void> {
  const label = options.label ?? "Target";
  const fileMode = options.fileMode ?? 0o600;
  assertSafeSingleSegment(baseName, label);
  const payloadBuf = Buffer.isBuffer(payload)
    ? payload
    : typeof payload === "string"
      ? Buffer.from(payload, "utf8")
      : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);

  await dirFd.verifyStillConfined(label);
  const targetPath = dirFd.entryPath(baseName, label);
  await assertWritableTargetInDirFd(targetPath, label);

  const tmpBase = `.${baseName}.${randomUUID()}.tmp`;
  const tmpPath = dirFd.entryPath(tmpBase, label);
  const expectedCanonicalTmpPath = path.join(
    dirFd.pinned.canonicalPath,
    tmpBase,
  );

  let handle: FileHandle;
  try {
    handle = await open(tmpPath, OPEN_EXCLUSIVE_WRITE_FLAGS, fileMode);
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
      const fdStat = await handle.stat({ bigint: true });
      assertRegularSingleLinkStat(fdStat, `${label} temporary file`);
      await verifyLinuxFdConfinement(handle.fd, expectedCanonicalTmpPath, {
        mode: "exclusive_write",
        label,
        ...options.linuxFdCheck,
      });
      await dirFd.verifyStillConfined(label);
      const tmpLstat = await lstat(tmpPath, { bigint: true });
      assertRegularSingleLinkStat(tmpLstat, label);
      if (tmpLstat.dev !== fdStat.dev || tmpLstat.ino !== fdStat.ino) {
        throw new Error(`${label} temporary file identity mismatch`);
      }
      tmpIdentity = { dev: fdStat.dev, ino: fdStat.ino };
      if (process.platform !== "win32") await handle.chmod(fileMode);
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

    await dirFd.verifyStillConfined(label);
    await verifyParentConfinement(dirFd.pinned.parentDir, dirFd.pinned, label);
    await assertWritableTargetInDirFd(targetPath, label);
    const preRenameTmpStat = await lstat(tmpPath, { bigint: true });
    assertRegularSingleLinkStat(preRenameTmpStat, label);
    if (!tmpIdentity || !matchesIdentity(preRenameTmpStat, tmpIdentity)) {
      skipCleanupUnlink = true;
      throw new Error(`${label} temporary file changed before rename`);
    }
    await dirFd.verifyStillConfined(label);
    await rename(tmpPath, targetPath);
    tmpCreated = false;
  } catch (error) {
    if (tmpCreated && !skipCleanupUnlink && tmpIdentity) {
      await unlinkConfinedEntryInDirFd(dirFd, tmpBase, {
        label,
        expectedIdentity: tmpIdentity,
      }).catch(() => undefined);
    }
    throw error;
  }
}

async function assertSubtreeSafeDirFd(
  dirFd: PinnedDirFd,
  label: string,
  unlinkDescendantSymlinks: boolean,
  depth = 0,
): Promise<void> {
  if (depth > MAX_CONFINED_DIR_REMOVAL_DEPTH) {
    throw new Error(`${label} directory nesting exceeds maximum depth`);
  }
  for (const name of await dirFd.readdirNames(label)) {
    assertSafeSingleSegment(name, label);
    const childStat = await dirFd.lstatEntry(name, label);
    if (!childStat) continue;
    if (childStat.isSymbolicLink()) {
      if (unlinkDescendantSymlinks) continue;
      throw new Error(`${label} contains a symlink entry`);
    }
    if (childStat.isDirectory()) {
      const childFd = await dirFd.openChildDirFd(name, label, {
        dev: childStat.dev,
        ino: childStat.ino,
      });
      if (!childFd) continue;
      try {
        await assertSubtreeSafeDirFd(
          childFd,
          label,
          unlinkDescendantSymlinks,
          depth + 1,
        );
      } finally {
        await childFd.close();
      }
    }
  }
}

async function removeSubtreeBottomUpDirFd(
  dirFd: PinnedDirFd,
  label: string,
  unlinkDescendantSymlinks: boolean,
  depth = 0,
): Promise<void> {
  if (depth > MAX_CONFINED_DIR_REMOVAL_DEPTH) {
    throw new Error(`${label} directory nesting exceeds maximum depth`);
  }
  for (const name of await dirFd.readdirNames(label)) {
    assertSafeSingleSegment(name, label);
    const childStat = await dirFd.lstatEntry(name, label);
    if (!childStat) continue;
    const childId: EntryIdentity = { dev: childStat.dev, ino: childStat.ino };
    if (childStat.isSymbolicLink()) {
      if (!unlinkDescendantSymlinks) {
        throw new Error(`${label} contains a symlink entry`);
      }
      await unlinkConfinedEntryInDirFd(dirFd, name, {
        label,
        expectedIdentity: childId,
        allowSymlink: true,
      });
      continue;
    }
    if (childStat.isDirectory()) {
      const childFd = await dirFd.openChildDirFd(name, label, childId);
      if (!childFd) continue;
      try {
        await removeSubtreeBottomUpDirFd(
          childFd,
          label,
          unlinkDescendantSymlinks,
          depth + 1,
        );
      } finally {
        await childFd.close();
      }
      await dirFd.verifyStillConfined(label);
      const preRmdir = await dirFd.lstatEntry(name, label);
      if (!preRmdir) continue;
      if (
        preRmdir.isSymbolicLink() ||
        !preRmdir.isDirectory() ||
        !matchesIdentity(preRmdir, childId)
      ) {
        throw new Error(`${label} subdirectory identity changed before rmdir`);
      }
      try {
        await rmdir(dirFd.entryPath(name, label));
      } catch (error) {
        if (!isNodeError(error, "ENOENT")) throw error;
      }
    } else {
      await dirFd.verifyStillConfined(label);
      const preUnlink = await dirFd.lstatEntry(name, label);
      if (!preUnlink) continue;
      if (
        preUnlink.isSymbolicLink() ||
        preUnlink.isDirectory() ||
        !matchesIdentity(preUnlink, childId)
      ) {
        throw new Error(`${label} entry identity changed before unlink`);
      }
      try {
        await unlink(dirFd.entryPath(name, label));
      } catch (error) {
        if (!isNodeError(error, "ENOENT")) throw error;
      }
    }
  }
}

export async function removeConfinedDirTreeInDirFd(
  parentFd: PinnedDirFd,
  segment: string,
  label = "Target",
  options: RemoveConfinedDirTreeDirFdOptions = {},
): Promise<boolean> {
  assertSafeSingleSegment(segment, label);
  const targetStat = await parentFd.lstatEntry(segment, label);
  if (!targetStat) return false;
  if (targetStat.isSymbolicLink()) {
    throw new Error(`${label} directory must not be a symlink`);
  }
  if (!targetStat.isDirectory()) {
    throw new Error(`${label} path must be a directory`);
  }
  if (!matchesIdentity(targetStat, options.expectedIdentity)) {
    throw new Error(`${label} directory identity changed`);
  }
  const targetId: EntryIdentity = { dev: targetStat.dev, ino: targetStat.ino };
  const targetFd = await parentFd.openChildDirFd(segment, label, targetId);
  if (!targetFd) return false;
  const unlinkDescendantSymlinks = Boolean(options.unlinkDescendantSymlinks);
  try {
    await assertSubtreeSafeDirFd(targetFd, label, unlinkDescendantSymlinks);
    await removeSubtreeBottomUpDirFd(targetFd, label, unlinkDescendantSymlinks);
  } finally {
    await targetFd.close();
  }
  await parentFd.verifyStillConfined(label);
  const preRmdir = await parentFd.lstatEntry(segment, label);
  if (!preRmdir) return true;
  if (
    preRmdir.isSymbolicLink() ||
    !preRmdir.isDirectory() ||
    !matchesIdentity(preRmdir, targetId)
  ) {
    throw new Error(`${label} directory identity changed before rmdir`);
  }
  try {
    await rmdir(parentFd.entryPath(segment, label));
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) throw error;
  }
  return true;
}

export async function removeConfinedDirTreeDirFd(
  pinnedParent: PinnedParentDir,
  segment: string,
  label = "Target",
  options: RemoveConfinedDirTreeDirFdOptions = {},
): Promise<boolean> {
  return withPinnedDirFd(pinnedParent, label, (parentFd) =>
    removeConfinedDirTreeInDirFd(parentFd, segment, label, options),
  );
}

/**
 * Removes a single direct child entry (file or directory) inside an open
 * `PinnedDirFd`, rejecting symlinks fail-closed and verifying BigInt
 * `(dev, ino)` identity before unlink or recursive dirfd removal.
 */
export async function removeConfinedEntryInDirFd(
  dirFd: PinnedDirFd,
  name: string,
  label = "Target",
): Promise<boolean> {
  const st = await dirFd.lstatEntry(name, label);
  if (!st) return false;
  if (st.isSymbolicLink()) {
    throw new Error(`${label} must not contain symlink entries`);
  }
  const expectedIdentity: EntryIdentity = { dev: st.dev, ino: st.ino };
  if (st.isDirectory()) {
    return removeConfinedDirTreeInDirFd(dirFd, name, label, {
      expectedIdentity,
    });
  }
  return unlinkConfinedEntryInDirFd(dirFd, name, { label, expectedIdentity });
}
