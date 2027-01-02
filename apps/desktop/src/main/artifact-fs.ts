import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { renameRetrying } from "@linger/local-installation/fs-retry";

import {
  ensureChildDirectory,
  isSafeSingleBasename,
  matchesEntryIdentity,
  openRegularFileInPinnedDir,
  readEntryIdentity,
  readRegularFileInPinnedDir,
  removeConfinedEntryRecursive,
  type EntryIdentity,
  type PinnedConfinedDirectory,
} from "./confined-dirfd-fs.js";
import { isPathWithinRoot } from "./local-models-storage.js";

export const MAX_ARTIFACT_COMPLETE_MARKER_BYTES = 64 * 1024;
const COMPLETE_MARKER = ".complete.json";

const MAX_SEGMENT_LENGTH = 160;
const MAX_PRESERVED_EXT_LENGTH = 24;

const WINDOWS_RESERVED_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM0",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "COM\u00B9",
  "COM\u00B2",
  "COM\u00B3",
  "LPT0",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
  "LPT\u00B9",
  "LPT\u00B2",
  "LPT\u00B3",
]);

function isWindowsReservedName(segment: string): boolean {
  const baseStem = (segment.split(".")[0] ?? "")
    .trim()
    .replace(/[. ]+$/, "")
    .toUpperCase();
  return WINDOWS_RESERVED_NAMES.has(baseStem);
}

/** Splits a sanitized filename into stem + extension for truncation/numbering. */
export function splitFilenameStemAndExt(safeFilename: string): {
  readonly stem: string;
  readonly ext: string;
} {
  const dot = safeFilename.lastIndexOf(".");
  if (dot <= 0 || dot === safeFilename.length - 1) {
    return { stem: safeFilename, ext: "" };
  }
  return {
    stem: safeFilename.slice(0, dot),
    ext: safeFilename.slice(dot),
  };
}

/** Sanitizes a single folder or file name segment for cross-platform safety. */
export function sanitizeFolderSegment(raw: string): string {
  const cleaned = [...raw]
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return ch !== "/" && ch !== "\\" && code >= 0x20 && code !== 0x7f;
    })
    .join("")
    .replaceAll(/[<>:"|?*]/g, "_")
    .replace(/^[ .]+|[ .]+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return "";
  }
  const guarded = isWindowsReservedName(cleaned) ? `_${cleaned}` : cleaned;
  if (guarded.length <= MAX_SEGMENT_LENGTH) {
    return guarded;
  }
  // Preserve the trailing extension when truncating so long filenames never
  // chop off `.xlsx` or turn `...a.exe.txt` into `...a.exe`.
  const { ext, stem: fileStem } = splitFilenameStemAndExt(guarded);
  if (ext && ext.length <= MAX_PRESERVED_EXT_LENGTH && fileStem) {
    const maxStem = Math.max(1, MAX_SEGMENT_LENGTH - ext.length);
    const truncatedStem = fileStem.slice(0, maxStem).replace(/[ .]+$/, "");
    if (truncatedStem) {
      const candidate = `${truncatedStem}${ext}`;
      return isWindowsReservedName(candidate) ? `_${candidate}` : candidate;
    }
  }
  const truncated = guarded.slice(0, MAX_SEGMENT_LENGTH).replace(/[ .]+$/, "");
  return isWindowsReservedName(truncated) ? `_${truncated}` : truncated;
}

/**
 * Atomically places `stagingPath` inside `realDir` under `safeFilename` (or
 * `stem (N).ext`) without overwriting an existing file. Uses `fs.link` +
 * `fs.unlink` (falling back to `COPYFILE_EXCL` across filesystems) so
 * concurrent downloads never race on `lstat` + `rename`.
 */
export async function placeFileWithoutClobber(
  stagingPath: string,
  realDir: string,
  safeFilename: string,
  platform: NodeJS.Platform,
): Promise<string> {
  const { stem, ext } = splitFilenameStemAndExt(safeFilename);
  for (let index = 0; index < 10_000; index += 1) {
    const candidateName =
      index === 0 ? safeFilename : `${stem} (${index})${ext}`;
    const candidatePath = path.join(realDir, candidateName);
    if (!isPathWithinRoot(realDir, candidatePath, platform)) {
      throw new Error("INVALID_PATH");
    }
    try {
      await fs.link(stagingPath, candidatePath);
      await fs.rm(stagingPath, { force: true });
      return candidatePath;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        continue;
      }
      if (
        code === "EXDEV" ||
        code === "EPERM" ||
        code === "ENOTSUP" ||
        code === "EACCES"
      ) {
        try {
          await fs.copyFile(
            stagingPath,
            candidatePath,
            fsConstants.COPYFILE_EXCL,
          );
          await fs.rm(stagingPath, { force: true });
          return candidatePath;
        } catch (copyError) {
          if ((copyError as NodeJS.ErrnoException)?.code === "EEXIST") {
            continue;
          }
          throw copyError;
        }
      }
      throw error;
    }
  }
  throw new Error("TOO_MANY_COPIES");
}

/**
 * Streams an HTTP `Response` body to `destPath` with `0o600` permissions while
 * enforcing a strict `maxBytes` ceiling. Throws `ARCHIVE_TOO_LARGE` if the
 * `Content-Length` header or streamed byte count exceeds `maxBytes`.
 */
export async function writeBoundedResponseToFile(
  response: Response,
  destPath: string,
  maxBytes: number,
): Promise<void> {
  const contentLength = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error("ARCHIVE_TOO_LARGE");
  }
  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_TRUNC |
    (process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0)) |
    (fsConstants.O_NONBLOCK ?? 0);
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error("ARCHIVE_TOO_LARGE");
    const h = await fs.open(destPath, openFlags, 0o600);
    try {
      await h.writeFile(buf);
    } finally {
      await h.close();
    }
    return;
  }
  const handle = await fs.open(destPath, openFlags, 0o600);
  const reader = response.body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("ARCHIVE_TOO_LARGE");
      }
      let written = 0;
      while (written < value.byteLength) {
        const result = await handle.write(
          value,
          written,
          value.byteLength - written,
        );
        written += result.bytesWritten;
      }
    }
  } finally {
    reader.releaseLock();
    await handle.close();
  }
}

/**
 * Checks whether `entryName` inside pinned `cacheRoot` is absent or a real
 * non-symlink directory (rejecting static symlinks and non-directory files).
 */
export async function isMissingOrRealDirInPinnedCache(
  cacheRoot: PinnedConfinedDirectory,
  entryName: string,
): Promise<boolean> {
  if (!isSafeSingleBasename(entryName)) return false;
  if (!(await cacheRoot.verifyStillConfined())) return false;
  const info = await cacheRoot.lstatEntry(entryName);
  return !info || (!info.isSymbolicLink() && info.isDirectory());
}

/**
 * Reads a completed immutable single-file artifact cache entry via pinned dirfd
 * and bounded regular-file I/O, rejecting symlinks, hardlinks, FIFOs, and
 * oversized `.complete.json` markers.
 */
export async function readConfinedArtifactFileCache(
  cacheRoot: PinnedConfinedDirectory,
  entryName: string,
): Promise<string | null> {
  const openedDir = await cacheRoot.openChildDirectory(entryName);
  if (openedDir.kind !== "ok") return null;
  try {
    const marker = await readRegularFileInPinnedDir(
      openedDir.dir,
      COMPLETE_MARKER,
      MAX_ARTIFACT_COMPLETE_MARKER_BYTES,
    );
    if (!marker.ok) return null;
    const parsed = JSON.parse(marker.data.toString("utf8")) as {
      filename?: unknown;
    };
    if (typeof parsed.filename !== "string") return null;
    const safe = sanitizeFolderSegment(parsed.filename);
    if (!safe || safe !== parsed.filename || !isSafeSingleBasename(safe)) {
      return null;
    }
    const openedFile = await openRegularFileInPinnedDir(openedDir.dir, safe);
    if (!openedFile.ok) return null;
    await openedFile.handle.close().catch(() => undefined);
    return openedFile.realPath;
  } catch {
    return null;
  } finally {
    await openedDir.dir.close();
  }
}

/**
 * Reads a completed artifact folder cache entry via pinned dirfd and bounded
 * `.complete.json` verification, rejecting symlinks, hardlinks, and FIFOs.
 */
export async function readConfinedArtifactFolderCache(
  cacheRoot: PinnedConfinedDirectory,
  groupId: string,
  platform: NodeJS.Platform,
  isPackageDir: (name: string) => boolean,
): Promise<{
  readonly folderPath: string;
  readonly revealOnly: boolean;
} | null> {
  const openedGroup = await cacheRoot.openChildDirectory(groupId);
  if (openedGroup.kind !== "ok") return null;
  try {
    const marker = await readRegularFileInPinnedDir(
      openedGroup.dir,
      COMPLETE_MARKER,
      MAX_ARTIFACT_COMPLETE_MARKER_BYTES,
    );
    if (!marker.ok) return null;
    const parsed = JSON.parse(marker.data.toString("utf8")) as {
      folderName?: unknown;
      revealOnly?: unknown;
    };
    if (typeof parsed.folderName !== "string") return null;
    const safe = sanitizeFolderSegment(parsed.folderName);
    if (!safe || safe !== parsed.folderName || !isSafeSingleBasename(safe)) {
      return null;
    }
    const openedFolder = await openedGroup.dir.openChildDirectory(safe);
    if (openedFolder.kind !== "ok") return null;
    const folderPath = openedFolder.dir.expectedDir;
    await openedFolder.dir.close();
    const revealOnly =
      Boolean(parsed.revealOnly) ||
      (platform === "darwin" && isPackageDir(safe));
    return { folderPath, revealOnly };
  } catch {
    return null;
  } finally {
    await openedGroup.dir.close();
  }
}

/**
 * Replaces `targetName` inside pinned `cacheRoot` with verified `stagingName`
 * without following symlinks, verifying BigInt `(dev, ino)` across cleanup,
 * rename, and post-rename re-open.
 */
export async function replaceConfinedArtifactDir(
  cacheRoot: PinnedConfinedDirectory,
  stagingName: string,
  stagingId: EntryIdentity,
  targetName: string,
): Promise<PinnedConfinedDirectory | null> {
  if (
    !isSafeSingleBasename(stagingName) ||
    !isSafeSingleBasename(targetName) ||
    !(await cacheRoot.verifyStillConfined())
  ) {
    return null;
  }
  const existing = await cacheRoot.lstatEntry(targetName);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) return null;
    const existingId = readEntryIdentity(existing);
    if (!existingId) return null;
    const removed = await removeConfinedEntryRecursive(cacheRoot, targetName, {
      expectedIdentity: existingId,
      unlinkTopLevelSymlink: false,
      unlinkNestedSymlinks: true,
    });
    if (removed.aborted || removed.skippedSymlink) return null;
  }
  if (!(await cacheRoot.verifyStillConfined())) return null;
  const preStaging = await cacheRoot.lstatEntry(stagingName);
  if (!preStaging || !matchesEntryIdentity(preStaging, stagingId)) return null;
  await renameRetrying(
    cacheRoot.entryPath(stagingName),
    cacheRoot.entryPath(targetName),
  );
  const opened = await cacheRoot.openChildDirectory(targetName, stagingId);
  return opened.kind === "ok" ? opened.dir : null;
}

/**
 * Best-effort dirfd-anchored cleanup of older mutable sibling directories
 * inside pinned `entryDir`, verifying BigInt `(dev, ino)` and confinement so
 * static symlinks and `renameat2(RENAME_EXCHANGE)` swaps delete 0 outside files.
 */
export async function pruneConfinedSiblingCopies(
  entryDir: PinnedConfinedDirectory,
  keepRunId: string,
): Promise<void> {
  try {
    if (!(await entryDir.verifyStillConfined())) return;
    for (const sibling of await entryDir.readdir()) {
      if (sibling === keepRunId || !isSafeSingleBasename(sibling)) continue;
      if (!(await entryDir.verifyStillConfined())) return;
      const info = await entryDir.lstatEntry(sibling);
      if (!info || info.isSymbolicLink()) continue;
      const siblingId = readEntryIdentity(info);
      if (!siblingId) continue;
      await removeConfinedEntryRecursive(entryDir, sibling, {
        expectedIdentity: siblingId,
        unlinkTopLevelSymlink: false,
        unlinkNestedSymlinks: false,
      }).catch(() => undefined);
    }
  } catch {
    // Best-effort cleanup; ignore directory read or lock errors (EBUSY/EPERM).
  }
}

/** Creates and pins a private staging directory inside pinned `cacheRoot`. */
export async function openPinnedArtifactStaging(
  cacheRoot: PinnedConfinedDirectory,
  stagingName: string,
  platform: NodeJS.Platform,
): Promise<{
  readonly dir: PinnedConfinedDirectory;
  readonly id: EntryIdentity;
} | null> {
  const dir = await ensureChildDirectory(cacheRoot, stagingName, {
    mode: 0o700,
    platform,
  });
  if (!dir) return null;
  const id = readEntryIdentity(await dir.stat());
  if (!id) {
    await dir.close();
    return null;
  }
  return { dir, id };
}

/** Removes a confined cache entry by expected (or freshly inspected) identity. */
export async function removePinnedCacheEntry(
  parentDir: PinnedConfinedDirectory,
  entryName: string,
  expectedIdentity?: EntryIdentity | null,
): Promise<void> {
  const id =
    expectedIdentity ??
    readEntryIdentity(await parentDir.lstatEntry(entryName));
  if (!id) return;
  await removeConfinedEntryRecursive(parentDir, entryName, {
    expectedIdentity: id,
    unlinkTopLevelSymlink: false,
    unlinkNestedSymlinks: true,
  }).catch(() => undefined);
}

/** Closes any non-null pinned directory handles. */
export async function closePinnedDirs(
  dirs: readonly (PinnedConfinedDirectory | null | undefined)[],
): Promise<void> {
  for (const dir of dirs) {
    if (dir) await dir.close();
  }
}

/** Verifies `filename` is a confined single-link regular file in `dir` and returns its path. */
export async function verifyRegularFilePathInPinnedDir(
  dir: PinnedConfinedDirectory,
  filename: string,
): Promise<string | null> {
  const opened = await openRegularFileInPinnedDir(dir, filename);
  if (!opened.ok) return null;
  await opened.handle.close().catch(() => undefined);
  return opened.realPath;
}

/**
 * Moves a staged mutable copy into `<cacheRoot>/<entryKey>/<runId>` via pinned
 * dirfds and prunes older siblings without following symlinks.
 */
export async function commitMutableArtifactDir(
  cacheRoot: PinnedConfinedDirectory,
  stagingName: string,
  stagingId: EntryIdentity,
  entryKey: string,
  runId: string,
  platform: NodeJS.Platform,
): Promise<{
  readonly entryDir: PinnedConfinedDirectory;
  readonly finalDir: PinnedConfinedDirectory;
} | null> {
  const entryDir = await ensureChildDirectory(cacheRoot, entryKey, {
    mode: 0o700,
    platform,
  });
  if (!entryDir) return null;
  let keep = false;
  try {
    if (!(await cacheRoot.verifyStillConfined())) return null;
    const preStaging = await cacheRoot.lstatEntry(stagingName);
    if (!preStaging || !matchesEntryIdentity(preStaging, stagingId)) {
      return null;
    }
    await renameRetrying(
      cacheRoot.entryPath(stagingName),
      entryDir.entryPath(runId),
    );
    const openedRun = await entryDir.openChildDirectory(runId, stagingId);
    if (openedRun.kind !== "ok") return null;
    await pruneConfinedSiblingCopies(entryDir, runId);
    keep = true;
    return { entryDir, finalDir: openedRun.dir };
  } catch {
    return null;
  } finally {
    if (!keep) await entryDir.close();
  }
}
