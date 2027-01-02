import { constants as fsConstants } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";

import {
  isValidPreOpenRegularFileIdentity,
  openConfinedRegularFileAsync,
} from "./companion/workspace-path-guard.js";
import {
  ensureAndPinConfinedDirectory,
  isSafeSingleBasename,
  isSingleLinkRegularFile,
  lstatBigIntOrNull,
  pinExistingConfinedDirectory,
  readEntryIdentity,
  removeConfinedEntryRecursive,
  writeStreamedFileAtomicInPinnedDir,
  type PinnedConfinedDirectory,
} from "./confined-dirfd-fs.js";
import {
  isPathWithinRoot,
  normalizePlatformPath,
} from "./local-models-storage.js";

export const MAX_DIAGNOSTICS_FILE_BYTES = 8 * 1024 * 1024;

export function readOnlyNoFollowFlags(): number {
  return (
    fsConstants.O_RDONLY |
    (process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0)) |
    (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0)
  );
}

/**
 * Verifies that `root` is a non-symlink directory, every path segment from
 * `root` down to `targetPath` is a non-symlink, and `realpath(targetPath)`
 * remains contained within `realpath(root)`.
 */
export async function hasNoSymlinkBelow(
  root: string,
  targetPath: string,
): Promise<boolean> {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  const rootInfo = await lstat(resolvedRoot).catch(() => undefined);
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    return false;
  }
  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = resolvedRoot;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const info = await lstat(cursor).catch(() => undefined);
    if (!info || info.isSymbolicLink()) return false;
  }
  const [rootReal, targetReal] = await Promise.all([
    realpath(resolvedRoot).catch(() => undefined),
    realpath(resolvedTarget).catch(() => undefined),
  ]);
  if (!rootReal || !targetReal) return false;
  return isPathWithinRoot(rootReal, targetReal, process.platform);
}

async function resolveConfinedDiagnosticsPath(
  root: string,
  file: string,
): Promise<
  { readonly rootReal: string; readonly expectedFile: string } | undefined
> {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(file);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (
    !rel ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return undefined;
  }
  if (!(await hasNoSymlinkBelow(resolvedRoot, resolvedTarget))) {
    return undefined;
  }
  const rootReal = await realpath(resolvedRoot).catch(() => undefined);
  if (!rootReal) return undefined;
  const normalizedRoot = normalizePlatformPath(rootReal, process.platform);
  return {
    rootReal: normalizedRoot,
    expectedFile: path.join(normalizedRoot, rel),
  };
}

/**
 * Reads a bounded single-link regular file confined inside `root` using
 * `O_NOFOLLOW | O_NONBLOCK`, BigInt `(dev, ino)`, `nlink === 1n`, and Linux
 * `/proc/self/fd` dentry parity to prevent hardlink, FIFO, and TOCTOU leaks.
 */
export async function readBoundedRegularFile(
  file: string,
  maxBytes: number,
  root: string,
): Promise<string | undefined> {
  const confined = await resolveConfinedDiagnosticsPath(root, file);
  if (!confined) return undefined;
  const opened = await openConfinedRegularFileAsync(
    confined.rootReal,
    confined.expectedFile,
    {
      enforceWorkspaceSensitivity: false,
      openFlags: readOnlyNoFollowFlags(),
    },
  );
  if (!opened.ok) return undefined;
  try {
    if (opened.sizeBytes === 0 || opened.sizeBytes > maxBytes) {
      return undefined;
    }
    const buffer = Buffer.alloc(opened.sizeBytes);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await opened.handle.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

/**
 * Reads the newest tail bytes of a single-link regular file confined inside
 * `root`, rejecting symlinks, hardlinks (`nlink !== 1n`), FIFOs, and ancestor
 * swaps before returning content.
 */
export async function readDiagnosticsTail(
  file: string,
  maxBytes: number = MAX_DIAGNOSTICS_FILE_BYTES,
  root: string = path.dirname(file),
): Promise<string | undefined> {
  const limit = Number.isFinite(maxBytes)
    ? Math.max(0, Math.floor(maxBytes))
    : MAX_DIAGNOSTICS_FILE_BYTES;
  const confined = await resolveConfinedDiagnosticsPath(root, file);
  if (!confined) return undefined;
  const opened = await openConfinedRegularFileAsync(
    confined.rootReal,
    confined.expectedFile,
    {
      enforceWorkspaceSensitivity: false,
      openFlags: readOnlyNoFollowFlags(),
    },
  );
  if (!opened.ok) return undefined;
  try {
    const size = opened.sizeBytes;
    const start = Math.max(0, size - limit);
    const buffer = Buffer.alloc(size - start);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await opened.handle.read(
        buffer,
        offset,
        buffer.length - offset,
        start + offset,
      );
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const text = buffer.subarray(0, offset).toString("utf8");
    return start > 0
      ? `[first ${start} bytes left out]\n${text.slice(text.indexOf("\n") + 1)}`
      : text;
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

export async function isFileBelow(
  root: string,
  file: string,
): Promise<boolean> {
  if (!(await hasNoSymlinkBelow(root, file))) return false;
  const info = await lstat(file, { bigint: true }).catch(() => undefined);
  return Boolean(info && isValidPreOpenRegularFileIdentity(info));
}

export async function newestRegularFiles(
  candidates: readonly string[],
  limit: number,
  root?: string,
): Promise<string[]> {
  const dated = await Promise.all(
    candidates.map(async (file) => {
      const info = await lstat(file, { bigint: true }).catch(() => undefined);
      if (!info || !isValidPreOpenRegularFileIdentity(info)) return undefined;
      if (root !== undefined && !(await hasNoSymlinkBelow(root, file))) {
        return undefined;
      }
      return { file, mtimeMs: Number(info.mtimeMs) };
    }),
  );
  return dated
    .filter((item): item is { file: string; mtimeMs: number } => Boolean(item))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.file.localeCompare(a.file))
    .slice(0, limit)
    .map((item) => item.file)
    .sort();
}

export async function listFiles(
  directory: string,
  depth: number,
  keep: (file: string) => boolean,
  skip: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const dirInfo = await lstat(directory).catch(() => undefined);
  if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    return [];
  }
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    () => [],
  );
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0 && !skip.has(entry.name)) {
        files.push(...(await listFiles(file, depth - 1, keep, skip)));
      }
    } else if (entry.isFile() && keep(file)) {
      const info = await lstat(file, { bigint: true }).catch(() => undefined);
      if (info && isValidPreOpenRegularFileIdentity(info)) {
        files.push(file);
      }
    }
  }
  return files.sort();
}

export async function listFilesBelow(
  root: string,
  directory: string,
  depth: number,
  keep: (file: string) => boolean,
  skip: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  if (!(await hasNoSymlinkBelow(root, directory))) return [];
  return listFiles(directory, depth, keep, skip);
}

async function pinExistingOutboxParent(
  userData: string,
  targetDir: string,
): Promise<PinnedConfinedDirectory | null> {
  const resolvedUserData = path.resolve(userData);
  const resolvedTarget = path.resolve(targetDir);
  const rel = path.relative(resolvedUserData, resolvedTarget);
  const inside =
    rel === "" ||
    rel === "." ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  if (!inside) {
    const parentStat = await lstatBigIntOrNull(resolvedTarget);
    if (!parentStat) return null;
    const dir =
      !parentStat.isSymbolicLink() && parentStat.isDirectory()
        ? await pinExistingConfinedDirectory(resolvedTarget)
        : null;
    if (!dir) {
      throw new Error("Diagnostics outbox parent failed confinement check");
    }
    return dir;
  }
  const udStat = await lstatBigIntOrNull(resolvedUserData);
  if (!udStat) return null;
  const root =
    !udStat.isSymbolicLink() && udStat.isDirectory()
      ? await pinExistingConfinedDirectory(resolvedUserData)
      : null;
  if (!root) {
    throw new Error("Diagnostics userData path failed confinement check");
  }
  let cur: PinnedConfinedDirectory = root;
  const segs =
    rel === "" || rel === "." ? [] : rel.split(/[\\/]/u).filter(Boolean);
  for (const seg of segs) {
    const next = await cur.openChildDirectory(seg);
    await cur.close();
    if (next.kind === "missing") return null;
    if (next.kind !== "ok") {
      throw new Error("Diagnostics outbox parent failed confinement check");
    }
    cur = next.dir;
  }
  return cur;
}

/**
 * Recursively removes the diagnostics outbox directory through a pinned dirfd
 * anchored at `userData`, failing closed on static ancestor symlinks, leaf
 * symlinks, and concurrent `renameat2(RENAME_EXCHANGE)` directory swaps.
 */
export async function removeConfinedOutbox(
  userData: string,
  outbox: string,
): Promise<void> {
  const resolvedUserData = path.resolve(userData);
  const resolvedOutbox = path.resolve(outbox);
  const leafName = path.basename(resolvedOutbox);
  if (resolvedOutbox === resolvedUserData || !isSafeSingleBasename(leafName)) {
    throw new Error("Diagnostics outbox path is unsafe");
  }
  const parent = await pinExistingOutboxParent(
    resolvedUserData,
    path.dirname(resolvedOutbox),
  );
  if (!parent) return;
  try {
    const outboxStat = await parent.lstatEntry(leafName);
    if (!outboxStat) return;
    if (outboxStat.isSymbolicLink()) {
      throw new Error("Diagnostics outbox path must be a regular directory");
    }
    const expectedIdentity = readEntryIdentity(outboxStat);
    if (!expectedIdentity) {
      throw new Error("Diagnostics outbox failed identity check");
    }
    const res = await removeConfinedEntryRecursive(parent, leafName, {
      expectedIdentity,
      unlinkTopLevelSymlink: false,
      unlinkNestedSymlinks: false,
    });
    if (res.aborted || res.skippedSymlink) {
      throw new Error(
        "Diagnostics outbox cleanup aborted due to symlink or concurrent swap",
      );
    }
  } finally {
    await parent.close();
  }
}

/**
 * Removes a single prepared diagnostics bundle file inside the confined outbox
 * directory without following symlinks or crossing directory swaps.
 */
export async function removeConfinedOutboxFile(
  userData: string,
  outbox: string,
  file: string,
): Promise<void> {
  const resolvedOutbox = path.resolve(outbox);
  const resolvedFile = path.resolve(file);
  const leafName = path.basename(resolvedFile);
  if (
    path.dirname(resolvedFile) !== resolvedOutbox ||
    !isSafeSingleBasename(leafName)
  ) {
    throw new Error("Diagnostics bundle path escapes outbox");
  }
  const pinned = await pinExistingOutboxParent(userData, resolvedOutbox);
  if (!pinned) return;
  try {
    const entryStat = await pinned.lstatEntry(leafName);
    if (!entryStat) return;
    const expectedIdentity = isSingleLinkRegularFile(entryStat)
      ? readEntryIdentity(entryStat)
      : null;
    if (!expectedIdentity) {
      throw new Error("Diagnostics bundle target is not a single-link file");
    }
    const res = await removeConfinedEntryRecursive(pinned, leafName, {
      expectedIdentity,
      unlinkTopLevelSymlink: false,
    });
    if (res.aborted || res.skippedSymlink) {
      throw new Error("Diagnostics bundle removal failed confinement check");
    }
  } finally {
    await pinned.close();
  }
}

/**
 * Ensures `outputDir` exists without following symlinks in any ancestor or leaf
 * segment and returns a pinned directory handle.
 */
export async function pinDiagnosticsOutputDirectory(
  outputDir: string,
  options?: { readonly mode?: number; readonly enforceMode?: boolean },
): Promise<PinnedConfinedDirectory> {
  const pinned = await ensureAndPinConfinedDirectory(outputDir, {
    mode: options?.mode ?? 0o700,
    enforceMode: options?.enforceMode ?? false,
  });
  if (!pinned) {
    throw new Error("Diagnostics output path must be a regular directory");
  }
  return pinned;
}

/**
 * Atomically streams a diagnostics archive stream into a confined `0o600`
 * regular file inside `pinnedOutput` via exclusive `O_CREAT | O_EXCL | O_NOFOLLOW`
 * staging and BigInt `(dev, ino)` pre/post rename verification.
 */
export async function writeConfinedDiagnosticsArchive(
  pinnedOutput: PinnedConfinedDirectory,
  filename: string,
  stream: NodeJS.ReadableStream,
): Promise<number> {
  let totalBytes = 0;
  try {
    await writeStreamedFileAtomicInPinnedDir(
      pinnedOutput,
      filename,
      async (handle) => {
        for await (const raw of stream) {
          const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
          let off = 0;
          while (off < chunk.length) {
            const { bytesWritten } = await handle.write(
              chunk,
              off,
              chunk.length - off,
              totalBytes + off,
            );
            if (bytesWritten <= 0) throw new Error("Short archive write");
            off += bytesWritten;
          }
          totalBytes += chunk.length;
        }
      },
      { mode: 0o600 },
    );
    return totalBytes;
  } catch (error) {
    if ("destroy" in stream && typeof stream.destroy === "function") {
      stream.destroy();
    }
    throw error;
  }
}
