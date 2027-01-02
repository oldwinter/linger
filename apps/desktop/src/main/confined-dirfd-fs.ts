import { randomBytes } from "node:crypto";
import type { BigIntStats } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import {
  codeOfErrno,
  EXCL_CREATE_FLAGS,
  isSafeSingleBasename,
  isSingleLinkRegularFile,
  linuxFdMatches,
  lstatBigInt,
  lstatBigIntOrNull,
  matchesEntryIdentity,
  openPinnedConfinedDirectory,
  PinnedConfinedDirectory,
  READ_NOFOLLOW_FLAGS,
  readEntryIdentity,
  safeRegularFileSize,
  type EntryIdentity,
  type OpenChildDirectoryResult,
} from "./confined-dirfd-core.js";
import {
  ensureAndPinConfinedDirectory,
  ensureChildDirectory,
  pinExistingConfinedDirectory,
  pinParentDirectoryForTarget,
  type EnsureConfinedDirOptions,
} from "./confined-dirfd-pin.js";
import { normalizePlatformPath } from "./local-models-storage.js";

export {
  codeOfErrno,
  ensureAndPinConfinedDirectory,
  ensureChildDirectory,
  EXCL_CREATE_FLAGS,
  isSafeSingleBasename,
  isSingleLinkRegularFile,
  linuxFdMatches,
  lstatBigInt,
  lstatBigIntOrNull,
  matchesEntryIdentity,
  openPinnedConfinedDirectory,
  pinExistingConfinedDirectory,
  PinnedConfinedDirectory,
  pinParentDirectoryForTarget,
  READ_NOFOLLOW_FLAGS,
  readEntryIdentity,
  safeRegularFileSize,
  type EnsureConfinedDirOptions,
  type EntryIdentity,
  type OpenChildDirectoryResult,
};

export interface RemoveConfinedEntryOptions {
  readonly maxDepth?: number;
  readonly shouldContinue?: () => boolean;
  readonly unlinkTopLevelSymlink?: boolean;
  readonly unlinkNestedSymlinks?: boolean;
  readonly expectedIdentity?: EntryIdentity;
}

export interface RemoveConfinedEntryResult {
  readonly removed: boolean;
  readonly freedBytes: number;
  readonly skippedSymlink: boolean;
  readonly aborted: boolean;
}

export interface WriteFileAtomicOptions {
  readonly mode?: number;
  readonly platform?: NodeJS.Platform;
  /** Test-only synchronization hook invoked right before pre-rename verification. */
  readonly beforeRename?: (tmpName: string) => Promise<void> | void;
}

export type OpenConfinedRegularFileResult =
  | {
      readonly ok: true;
      readonly handle: fsp.FileHandle;
      readonly stat: BigIntStats;
      readonly realPath: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "not_found"
        | "unconfined"
        | "not_regular_file"
        | "hardlinked"
        | "too_large";
    };

export type ReadConfinedRegularFileResult =
  | {
      readonly ok: true;
      readonly data: Buffer;
      readonly stat: BigIntStats;
      readonly realPath: string;
    }
  | Extract<OpenConfinedRegularFileResult, { readonly ok: false }>;

const rmRes = (
  removed: boolean,
  freedBytes = 0,
  skippedSymlink = false,
  aborted = false,
): RemoveConfinedEntryResult => ({
  removed,
  freedBytes,
  skippedSymlink,
  aborted,
});

/**
 * Recursively removes `entryName` inside `parentDir` without following symlinks,
 * verifying BigInt `(dev, ino)` identity across discovery, lstat, dirfd open,
 * unlink, and rmdir so intra-operation `RENAME_EXCHANGE` swaps abort fail-closed.
 */
export async function removeConfinedEntryRecursive(
  parentDir: PinnedConfinedDirectory,
  entryName: string,
  options: RemoveConfinedEntryOptions = {},
  depth = 0,
): Promise<RemoveConfinedEntryResult> {
  const cont = options.shouldContinue;
  const ok = async (): Promise<boolean> =>
    (!cont || cont()) && (await parentDir.verifyStillConfined());
  if (depth > (options.maxDepth ?? 32) || !isSafeSingleBasename(entryName)) {
    return rmRes(false);
  }
  if (!(await ok())) return rmRes(false, 0, false, true);

  const target = parentDir.entryPath(entryName);
  const info = await lstatBigIntOrNull(target);
  if (!info) return rmRes(false);
  if (
    depth === 0 &&
    options.expectedIdentity &&
    !matchesEntryIdentity(info, options.expectedIdentity)
  ) {
    return rmRes(false, 0, false, true);
  }
  const entryId = readEntryIdentity(info);
  if (!entryId) return rmRes(false, 0, false, true);

  if (info.isSymbolicLink() || !info.isDirectory()) {
    const allow =
      depth === 0
        ? options.unlinkTopLevelSymlink
        : options.unlinkNestedSymlinks;
    if (info.isSymbolicLink() && !allow) return rmRes(false, 0, true);
    if (!(await ok())) return rmRes(false, 0, false, true);
    const preUnlink = await lstatBigIntOrNull(target);
    if (!preUnlink) return rmRes(false);
    if (!matchesEntryIdentity(preUnlink, entryId)) {
      return rmRes(false, 0, false, true);
    }
    try {
      await fsp.unlink(target);
      return rmRes(true, info.isSymbolicLink() ? 0 : safeRegularFileSize(info));
    } catch (e) {
      if (codeOfErrno(e) === "ENOENT") return rmRes(false);
      if (codeOfErrno(e) === "EISDIR") return rmRes(false, 0, false, true);
      throw e;
    }
  }

  const opened = await parentDir.openChildDirectory(entryName, entryId);
  if (opened.kind !== "ok") {
    if (opened.kind === "missing") return rmRes(false);
    return rmRes(false, 0, opened.kind === "rejected", true);
  }

  let freed = 0;
  let skipped = false;
  let aborted = false;
  const childOptions: RemoveConfinedEntryOptions = {
    ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
    ...(options.shouldContinue !== undefined
      ? { shouldContinue: options.shouldContinue }
      : {}),
    ...(options.unlinkTopLevelSymlink !== undefined
      ? { unlinkTopLevelSymlink: options.unlinkTopLevelSymlink }
      : {}),
    ...(options.unlinkNestedSymlinks !== undefined
      ? { unlinkNestedSymlinks: options.unlinkNestedSymlinks }
      : {}),
  };
  try {
    for (const child of await opened.dir.readdir()) {
      if (cont && !cont()) {
        aborted = true;
        break;
      }
      const r = await removeConfinedEntryRecursive(
        opened.dir,
        child,
        childOptions,
        depth + 1,
      );
      freed += r.freedBytes;
      skipped ||= r.skippedSymlink;
      aborted = r.aborted;
      if (aborted) break;
    }
  } finally {
    await opened.dir.close();
  }
  if (skipped || aborted) return rmRes(false, freed, skipped, aborted);
  if (!(await ok())) return rmRes(false, freed, false, true);
  const preRmdir = await lstatBigIntOrNull(target);
  if (!preRmdir) return rmRes(false, freed);
  if (!matchesEntryIdentity(preRmdir, entryId)) {
    return rmRes(false, freed, false, true);
  }
  try {
    await fsp.rmdir(target);
    return rmRes(true, freed);
  } catch (e) {
    if (codeOfErrno(e) === "ENOENT") return rmRes(false, freed);
    if (codeOfErrno(e) === "ENOTDIR" || codeOfErrno(e) === "ELOOP") {
      return rmRes(false, freed, true, true);
    }
    throw e;
  }
}

/**
 * Atomically writes a private regular file inside pinned `dir` by streaming
 * bytes through `writePayload` into an `O_CREAT | O_EXCL | O_NOFOLLOW` staging
 * handle, applying fd-based `fchmod` + `sync`, keeping the POSIX staging handle
 * open across rename, rejecting symlinks/directories/hardlinks (`nlink > 1`) at
 * target, and verifying BigInt `(dev, ino)` before and after rename.
 */
export async function writeStreamedFileAtomicInPinnedDir(
  dir: PinnedConfinedDirectory,
  filename: string,
  writePayload: (handle: fsp.FileHandle) => Promise<void>,
  options?: WriteFileAtomicOptions,
): Promise<void> {
  if (!isSafeSingleBasename(filename)) {
    throw new Error(`Unsafe filename: ${filename}`);
  }
  const host = process.platform;
  const plat = options?.platform ?? host;
  const mode = options?.mode ?? 0o600;
  if (!(await dir.verifyStillConfined())) {
    throw new Error("Directory failed confinement before write");
  }
  const targetPath = dir.entryPath(filename);
  const initialTarget = await lstatBigIntOrNull(targetPath);
  if (initialTarget && !isSingleLinkRegularFile(initialTarget)) {
    throw new Error("Target file is not a single-link regular file");
  }
  const tag = randomBytes(8).toString("hex");
  const tmpName = `.${filename}.${process.pid}.${tag}.tmp`;
  const tmpPath = dir.entryPath(tmpName);

  let h: fsp.FileHandle | undefined;
  let tmpIdentity: EntryIdentity | null = null;
  let created = false;
  let renamed = false;
  let skipCleanupUnlink = false;

  try {
    h = await fsp.open(tmpPath, EXCL_CREATE_FLAGS, mode);
    created = true;
    const openedStat = await h.stat({ bigint: true });
    if (!isSingleLinkRegularFile(openedStat)) {
      throw new Error("Temp file is not a regular file");
    }
    tmpIdentity = readEntryIdentity(openedStat);
    if (!tmpIdentity) {
      throw new Error("Temp file has invalid inode identity");
    }
    await writePayload(h);
    if (plat !== "win32" && host !== "win32") await h.chmod(mode);
    await h.sync();

    const tmpStat = await h.stat({ bigint: true });
    if (
      !isSingleLinkRegularFile(tmpStat) ||
      !matchesEntryIdentity(tmpStat, tmpIdentity)
    ) {
      throw new Error("Temp file identity changed before rename");
    }
    if (options?.beforeRename) {
      await options.beforeRename(tmpName);
    }
    if (host === "win32") {
      await h.close();
      h = undefined;
    }

    if (!(await dir.verifyStillConfined())) {
      throw new Error("Directory failed confinement before rename");
    }
    const preTmp = await lstatBigIntOrNull(tmpPath);
    if (
      !preTmp ||
      !isSingleLinkRegularFile(preTmp) ||
      !matchesEntryIdentity(preTmp, tmpIdentity)
    ) {
      skipCleanupUnlink = true;
      throw new Error("Staging file identity mismatch before rename");
    }
    const curTarget = await lstatBigIntOrNull(targetPath);
    if (curTarget && !isSingleLinkRegularFile(curTarget)) {
      throw new Error("Target file is not a single-link regular file");
    }

    await fsp.rename(tmpPath, targetPath);
    renamed = true;

    const postTarget = await lstatBigIntOrNull(targetPath);
    if (
      !postTarget ||
      !isSingleLinkRegularFile(postTarget) ||
      !matchesEntryIdentity(postTarget, tmpIdentity)
    ) {
      throw new Error("Target file identity mismatch after rename");
    }
  } finally {
    if (h) await h.close().catch(() => undefined);
    if (created && !renamed && !skipCleanupUnlink && tmpIdentity) {
      const cleanupStat = await lstatBigInt(tmpPath);
      if (cleanupStat && matchesEntryIdentity(cleanupStat, tmpIdentity)) {
        await fsp.unlink(tmpPath).catch(() => undefined);
      }
    }
  }
}

/**
 * Atomically writes a private regular file inside pinned `dir` via exclusive
 * temp creation, fd-based `fchmod` + `sync`, pre-rename staging identity
 * verification (keeping the handle open across rename on POSIX), and
 * post-rename target identity verification.
 */
export async function writeFileAtomicInPinnedDir(
  dir: PinnedConfinedDirectory,
  filename: string,
  content: string | Buffer,
  options?: WriteFileAtomicOptions,
): Promise<void> {
  return writeStreamedFileAtomicInPinnedDir(
    dir,
    filename,
    (h) =>
      h.writeFile(content, typeof content === "string" ? "utf8" : undefined),
    options,
  );
}

/** Opens a single-link regular file inside an already-pinned `dir`. */
export async function openRegularFileInPinnedDir(
  dir: PinnedConfinedDirectory,
  filename: string,
  maxBytes?: number,
): Promise<OpenConfinedRegularFileResult> {
  if (!isSafeSingleBasename(filename) || !(await dir.verifyStillConfined())) {
    return { ok: false, reason: "unconfined" };
  }
  const host = process.platform;
  const expected = normalizePlatformPath(
    path.join(dir.expectedDir, filename),
    host,
  );
  const entryPath = dir.entryPath(filename);
  let h: fsp.FileHandle | undefined;
  let keep = false;
  try {
    const linfo = await lstatBigIntOrNull(entryPath);
    if (!linfo) return { ok: false, reason: "not_found" };
    if (linfo.isSymbolicLink() || !linfo.isFile()) {
      return { ok: false, reason: "not_regular_file" };
    }
    if (linfo.nlink !== 1n) return { ok: false, reason: "hardlinked" };
    const preId = readEntryIdentity(linfo);
    if (!preId || !isSingleLinkRegularFile(linfo)) {
      return { ok: false, reason: "unconfined" };
    }
    if (maxBytes !== undefined && linfo.size > BigInt(maxBytes)) {
      return { ok: false, reason: "too_large" };
    }
    h = await fsp.open(entryPath, READ_NOFOLLOW_FLAGS);
    const stat = await h.stat({ bigint: true });
    if (!stat.isFile()) return { ok: false, reason: "not_regular_file" };
    if (stat.nlink !== 1n) return { ok: false, reason: "hardlinked" };
    if (!isSingleLinkRegularFile(stat) || !matchesEntryIdentity(stat, preId)) {
      return { ok: false, reason: "unconfined" };
    }
    if (maxBytes !== undefined && stat.size > BigInt(maxBytes)) {
      return { ok: false, reason: "too_large" };
    }
    const ok =
      host === "linux"
        ? await linuxFdMatches(h.fd, expected, dir.baseReal)
        : await dir.verifyStillConfined();
    if (!ok) return { ok: false, reason: "unconfined" };
    keep = true;
    return { ok: true, handle: h, stat, realPath: expected };
  } catch (e) {
    const c = codeOfErrno(e);
    const r =
      c === "ENOENT"
        ? "not_found"
        : c === "EISDIR"
          ? "not_regular_file"
          : "unconfined";
    return { ok: false, reason: r };
  } finally {
    if (!keep && h) await h.close().catch(() => undefined);
  }
}

/**
 * Reads a bounded single-link regular file strictly through a verified handle
 * inside `dir`, reading at most `maxBytes + 1` bytes in chunks and re-verifying
 * inode identity, size, and confinement after the final chunk.
 */
export async function readRegularFileInPinnedDir(
  dir: PinnedConfinedDirectory,
  filename: string,
  maxBytes: number,
  options?: { readonly allowGrowWithinLimit?: boolean },
): Promise<ReadConfinedRegularFileResult> {
  const limit = Math.max(0, Math.floor(maxBytes));
  const opened = await openRegularFileInPinnedDir(dir, filename, limit);
  if (!opened.ok) return opened;
  const { handle, stat: openStat, realPath } = opened;
  const openId = readEntryIdentity(openStat);
  if (!openId) {
    await handle.close().catch(() => undefined);
    return { ok: false, reason: "unconfined" };
  }
  const limitBig = BigInt(limit);
  const chunkCap = Math.min(
    64 * 1024,
    Math.max(1024, safeRegularFileSize(openStat) + 1),
  );
  try {
    const chunks: Buffer[] = [];
    let totalRead = 0;
    for (;;) {
      const remaining = limit + 1 - totalRead;
      if (remaining <= 0) return { ok: false, reason: "too_large" };
      const toRead = Math.min(chunkCap, remaining);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
      if (totalRead > limit) return { ok: false, reason: "too_large" };
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
    const postStat = await handle.stat({ bigint: true });
    if (
      !isSingleLinkRegularFile(postStat) ||
      !matchesEntryIdentity(postStat, openId)
    ) {
      return { ok: false, reason: "unconfined" };
    }
    if (postStat.size > limitBig) return { ok: false, reason: "too_large" };
    if (
      !options?.allowGrowWithinLimit &&
      (postStat.size !== openStat.size || postStat.size !== BigInt(totalRead))
    ) {
      return { ok: false, reason: "unconfined" };
    }
    const stillConfined =
      process.platform === "linux"
        ? await linuxFdMatches(handle.fd, realPath, dir.baseReal)
        : await dir.verifyStillConfined();
    if (!stillConfined || !(await dir.verifyStillConfined())) {
      return { ok: false, reason: "unconfined" };
    }
    const data =
      chunks.length === 0
        ? Buffer.alloc(0)
        : chunks.length === 1
          ? chunks[0]!
          : Buffer.concat(chunks, totalRead);
    return { ok: true, data, stat: postStat, realPath };
  } catch {
    return { ok: false, reason: "unconfined" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
