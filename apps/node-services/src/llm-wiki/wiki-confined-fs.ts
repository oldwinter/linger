import { lstat, open, type FileHandle } from "node:fs/promises";
import path from "node:path";

import { isNodeError } from "@linger/service-kit";

import {
  assertSafeSingleSegment,
  OPEN_READ_NOFOLLOW_FLAGS,
  PinnedDirFd,
  unlinkConfinedEntryInDirFd,
  withPinnedDirFd,
} from "../confined-dirfd-core.js";
import {
  removeConfinedEntryInDirFd,
  writeConfinedFileInDirFd,
} from "../confined-dirfd-ops.js";
import {
  assertNoSymlinkAncestors,
  ConfinedFileConcurrentReplaceError,
  ConfinedFileTooLargeError,
  ensureConfinedParentDir,
  pinParentDir,
  pinParentDirSync,
  readConfinedRegularFileSync,
  verifyLinuxFdConfinement,
  type PinnedParentDir,
} from "../confined-file-io.js";
import {
  assertRegularSingleLinkStat,
  assertValidMaxBytes,
} from "../confined-path-pin.js";

export const MAX_WIKI_CONFINED_READ_BYTES = 64 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

export function splitSafeRelativePath(
  relativePath: string,
  label: string,
): string[] {
  if (
    typeof relativePath !== "string" ||
    relativePath.length === 0 ||
    relativePath.startsWith("/") ||
    relativePath.startsWith("\\") ||
    relativePath.includes("\\")
  ) {
    throw new Error(`${label} relative path is invalid`);
  }
  const segments = relativePath.split("/");
  for (const segment of segments) {
    assertSafeSingleSegment(segment, label);
  }
  return segments;
}

export async function withRelativeDirFd<T>(
  rootFd: PinnedDirFd,
  dirSegments: readonly string[],
  options: {
    readonly create: boolean;
    readonly dirMode?: number;
    readonly label: string;
  },
  fn: (dirFd: PinnedDirFd) => Promise<T>,
): Promise<T | undefined> {
  if (dirSegments.length === 0) {
    return fn(rootFd);
  }
  const opened: PinnedDirFd[] = [];
  let current = rootFd;
  try {
    for (const segment of dirSegments) {
      const next = options.create
        ? await current.ensureChildDirFd(
            segment,
            options.label,
            options.dirMode ?? 0o700,
          )
        : await current.openChildDirFd(segment, options.label);
      if (!next) return undefined;
      opened.push(next);
      current = next;
    }
    return await fn(current);
  } finally {
    for (let index = opened.length - 1; index >= 0; index -= 1) {
      await opened[index]!.close();
    }
  }
}

export async function readConfinedFileBufferInDirFd(
  dirFd: PinnedDirFd,
  baseName: string,
  options: { readonly label: string; readonly maxBytes?: number },
): Promise<Buffer> {
  const { label } = options;
  const maxBytes = options.maxBytes ?? MAX_WIKI_CONFINED_READ_BYTES;
  assertValidMaxBytes(maxBytes, label);
  assertSafeSingleSegment(baseName, label);
  await dirFd.verifyStillConfined(label);
  const entryPath = dirFd.entryPath(baseName, label);
  const preStat = await lstat(entryPath, { bigint: true });
  assertRegularSingleLinkStat(preStat, label, maxBytes, true);

  let handle: FileHandle;
  try {
    handle = await open(entryPath, OPEN_READ_NOFOLLOW_FLAGS);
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
    if (fdStat.nlink === 0n) {
      throw new ConfinedFileConcurrentReplaceError(label);
    }
    assertRegularSingleLinkStat(fdStat, label, maxBytes, true);
    if (fdStat.dev !== preStat.dev || fdStat.ino !== preStat.ino) {
      throw new ConfinedFileConcurrentReplaceError(label);
    }
    await verifyLinuxFdConfinement(
      handle.fd,
      path.join(dirFd.pinned.canonicalPath, baseName),
      { mode: "read", label },
    );
    await dirFd.verifyStillConfined(label);
    const postStat = await lstat(entryPath, { bigint: true });
    assertRegularSingleLinkStat(postStat, label, maxBytes, true);
    if (postStat.dev !== fdStat.dev || postStat.ino !== fdStat.ino) {
      throw new Error(`${label} identity changed after open`);
    }

    const readLimit = maxBytes + 1;
    const chunkSize = Math.min(readLimit, READ_CHUNK_BYTES);
    const chunks: Buffer[] = [];
    let totalRead = 0;
    while (totalRead < readLimit) {
      const toRead = Math.min(chunkSize, readLimit - totalRead);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, totalRead);
      if (bytesRead === 0) break;
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
      totalRead += bytesRead;
      if (totalRead > maxBytes) {
        throw new ConfinedFileTooLargeError(label, totalRead, maxBytes);
      }
    }
    return Buffer.concat(chunks, totalRead);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function readConfinedTextInDirFd(
  dirFd: PinnedDirFd,
  baseName: string,
  options: { readonly label: string; readonly maxBytes?: number },
): Promise<string> {
  return (
    await readConfinedFileBufferInDirFd(dirFd, baseName, options)
  ).toString("utf8");
}

export async function readConfinedWikiFileBufferOptional(
  rootDir: string,
  relativePath: string,
  label: string,
  maxBytes = MAX_WIKI_CONFINED_READ_BYTES,
): Promise<Buffer | undefined> {
  const segments = splitSafeRelativePath(relativePath, label);
  const baseName = segments.pop()!;
  await assertNoSymlinkAncestors(rootDir, label);
  let pinnedRoot: PinnedParentDir;
  try {
    pinnedRoot = await pinParentDir(rootDir, label);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return undefined;
    throw error;
  }
  return withPinnedDirFd(pinnedRoot, label, (rootFd) =>
    withRelativeDirFd(
      rootFd,
      segments,
      { create: false, label },
      async (parentFd) => {
        try {
          return await readConfinedFileBufferInDirFd(parentFd, baseName, {
            label,
            maxBytes,
          });
        } catch (error) {
          if (isNodeError(error, "ENOENT")) return undefined;
          throw error;
        }
      },
    ),
  );
}

export async function readConfinedWikiFileBuffer(
  rootDir: string,
  relativePath: string,
  label: string,
  maxBytes = MAX_WIKI_CONFINED_READ_BYTES,
): Promise<Buffer> {
  const result = await readConfinedWikiFileBufferOptional(
    rootDir,
    relativePath,
    label,
    maxBytes,
  );
  if (result === undefined) {
    throw Object.assign(new Error(`${label} does not exist: ${relativePath}`), {
      code: "ENOENT" as const,
    });
  }
  return result;
}

export async function readConfinedWikiFile(
  rootDir: string,
  relativePath: string,
  label = "Wiki file",
  maxBytes = MAX_WIKI_CONFINED_READ_BYTES,
): Promise<string> {
  return (
    await readConfinedWikiFileBuffer(rootDir, relativePath, label, maxBytes)
  ).toString("utf8");
}

export function readConfinedWikiFileSync(
  rootDir: string,
  relativePath: string,
  label = "Wiki file",
  maxBytes = MAX_WIKI_CONFINED_READ_BYTES,
): string {
  const segments = splitSafeRelativePath(relativePath, label);
  const pinnedRoot = pinParentDirSync(rootDir, label);
  const targetPath = path.join(pinnedRoot.canonicalPath, ...segments);
  return readConfinedRegularFileSync(targetPath, {
    confinedRoot: pinnedRoot,
    maxBytes,
    label,
  }).content;
}

export async function writeConfinedWikiFile(
  rootDir: string,
  relativePath: string,
  payload: string | Buffer | Uint8Array,
  options: {
    readonly label?: string;
    readonly dirMode?: number;
    readonly fileMode?: number;
    readonly createRoot?: boolean;
  } = {},
): Promise<void> {
  const label = options.label ?? "Wiki file";
  const dirMode = options.dirMode ?? 0o700;
  const fileMode = options.fileMode ?? 0o600;
  const segments = splitSafeRelativePath(relativePath, label);
  const baseName = segments.pop()!;
  const pinnedRoot = options.createRoot
    ? await ensureConfinedParentDir(rootDir, label, dirMode)
    : await pinParentDir(rootDir, label);
  await withPinnedDirFd(pinnedRoot, label, async (rootFd) => {
    await withRelativeDirFd(
      rootFd,
      segments,
      { create: true, dirMode, label },
      (parentFd) =>
        writeConfinedFileInDirFd(parentFd, baseName, payload, {
          label,
          fileMode,
        }),
    );
  });
}

export async function writeConfinedWikiFileTree(
  rootDir: string,
  files: readonly (readonly [string, string | Buffer | Uint8Array])[],
  label = "Wiki file",
  options: {
    readonly dirMode?: number;
    readonly fileMode?: number;
    readonly ensureRoot?: boolean;
  } = {},
): Promise<void> {
  if (files.length === 0 && !options.ensureRoot) return;
  const dirMode = options.dirMode ?? 0o700;
  const fileMode = options.fileMode ?? 0o600;
  const pinnedRoot = await ensureConfinedParentDir(rootDir, label, dirMode);
  if (files.length === 0) return;
  await withPinnedDirFd(pinnedRoot, label, async (rootFd) => {
    for (const [relativePath, payload] of files) {
      const segments = splitSafeRelativePath(relativePath, label);
      const baseName = segments.pop()!;
      await withRelativeDirFd(
        rootFd,
        segments,
        { create: true, dirMode, label },
        (parentFd) =>
          writeConfinedFileInDirFd(parentFd, baseName, payload, {
            label,
            fileMode,
          }),
      );
    }
  });
}

export async function copyConfinedFile(
  srcRootDir: string,
  srcRelativePath: string,
  dstRootDir: string,
  dstRelativePath: string,
  label = "Wiki file",
): Promise<void> {
  const data = await readConfinedWikiFileBuffer(
    srcRootDir,
    srcRelativePath,
    label,
  );
  await writeConfinedWikiFile(dstRootDir, dstRelativePath, data, {
    label,
    createRoot: true,
  });
}

export async function removeConfinedWikiPath(
  rootDir: string,
  relativePath: string,
  options: { readonly label?: string; readonly recursive?: boolean } = {},
): Promise<boolean> {
  const label = options.label ?? "Wiki file";
  const { recursive } = options;
  const segments = splitSafeRelativePath(relativePath, label);
  const baseName = segments.pop()!;
  await assertNoSymlinkAncestors(rootDir, label);
  let pinnedRoot: PinnedParentDir;
  try {
    pinnedRoot = await pinParentDir(rootDir, label);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return false;
    throw error;
  }
  const removed = await withPinnedDirFd(pinnedRoot, label, (rootFd) =>
    withRelativeDirFd(rootFd, segments, { create: false, label }, (parentFd) =>
      recursive
        ? removeConfinedEntryInDirFd(parentFd, baseName, label)
        : unlinkConfinedEntryInDirFd(parentFd, baseName, { label }),
    ),
  );
  return removed ?? false;
}

export async function pathExistsConfined(
  targetPath: string,
  label = "Wiki path",
): Promise<boolean> {
  const resolved = path.resolve(targetPath);
  await assertNoSymlinkAncestors(path.dirname(resolved), label);
  try {
    const stat = await lstat(resolved, { bigint: true });
    if (stat.isSymbolicLink()) {
      throw new Error(`${label} must not be a symlink`);
    }
    return true;
  } catch (error) {
    if (isNodeError(error, "ENOENT") || isNodeError(error, "ENOTDIR")) {
      return false;
    }
    throw error;
  }
}
