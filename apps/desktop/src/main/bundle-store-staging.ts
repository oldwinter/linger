import { createHash, randomBytes } from "node:crypto";
import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

import { extractArchiveFallback } from "@linger/local-installation/archive";
import { renameRetrying } from "@linger/local-installation/fs-retry";

import {
  ensureConfinedHomeDir,
  MAX_VERIFIED_MARKER_BYTES,
  pinExistingConfinedHomeDir,
  readConfinedTextFromPinnedDir,
  removeConfinedRegularFileInPinnedDir,
  writeJsonInPinnedDir,
} from "./bundle-store-confined.js";
import {
  ensureChildDirectory,
  isSafeSingleBasename,
  matchesEntryIdentity,
  openRegularFileInPinnedDir,
  pinExistingConfinedDirectory,
  readEntryIdentity,
  removeConfinedEntryRecursive,
  writeStreamedFileAtomicInPinnedDir,
  type EntryIdentity,
  type PinnedConfinedDirectory,
} from "./confined-dirfd-fs.js";

const VERIFIED_MARKER = "verified.json";

interface SourceFileSnapshot {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

export interface ConfinedSourceFile {
  readonly parent: PinnedConfinedDirectory;
  readonly handle: FileHandle;
  readonly snapshot: SourceFileSnapshot;
}

function matchesSourceSnapshot(
  stat: BigIntStats,
  snap: SourceFileSnapshot,
): boolean {
  return (
    stat.isFile() &&
    stat.nlink === 1n &&
    stat.dev === snap.dev &&
    BigInt.asUintN(64, stat.ino) === snap.ino &&
    stat.size === snap.size &&
    stat.mtimeNs === snap.mtimeNs &&
    stat.ctimeNs === snap.ctimeNs
  );
}

/** Opens a single-link regular source file via pinned parent dir + `O_NOFOLLOW | O_NONBLOCK`. */
export async function openConfinedRegularSourceFile(
  filePath: string,
  label: string,
): Promise<ConfinedSourceFile> {
  const resolved = path.resolve(filePath);
  const leaf = path.basename(resolved);
  const parent = await pinExistingConfinedDirectory(path.dirname(resolved));
  if (!parent) {
    throw new Error(`${label} parent directory failed confinement check`);
  }
  let keep = false;
  try {
    const opened = await openRegularFileInPinnedDir(parent, leaf);
    if (!opened.ok) {
      throw new Error(`${label} is not a single-link regular file: ${leaf}`);
    }
    const id = readEntryIdentity(opened.stat);
    if (!id) {
      await opened.handle.close().catch(() => undefined);
      throw new Error(`${label} has invalid inode identity: ${leaf}`);
    }
    keep = true;
    return {
      parent,
      handle: opened.handle,
      snapshot: {
        dev: id.dev,
        ino: id.ino,
        size: opened.stat.size,
        mtimeNs: opened.stat.mtimeNs,
        ctimeNs: opened.stat.ctimeNs,
      },
    };
  } finally {
    if (!keep) await parent.close();
  }
}

/**
 * Streams a pinned source handle into an atomic `0o600` file inside `destDir`
 * while computing SHA-256 and verifying snapshot invariance, failing on digest
 * mismatch before rename.
 */
export async function streamCopyAndHashToPinnedDir(
  source: ConfinedSourceFile,
  destDir: PinnedConfinedDirectory,
  destFilename: string,
  expectedSha256: string,
  mismatchPrefix: string,
): Promise<void> {
  const expectedBytes = Number(source.snapshot.size);
  await writeStreamedFileAtomicInPinnedDir(
    destDir,
    destFilename,
    async (destHandle) => {
      const hash = createHash("sha256");
      const buf = Buffer.allocUnsafe(
        Math.min(64 * 1024, Math.max(1, expectedBytes)),
      );
      let offset = 0;
      while (offset < expectedBytes) {
        const toRead = Math.min(buf.length, expectedBytes - offset);
        const { bytesRead } = await source.handle.read(buf, 0, toRead, offset);
        if (bytesRead <= 0) {
          throw new Error("Source archive truncated while reading");
        }
        const slice = buf.subarray(0, bytesRead);
        hash.update(slice);
        let written = 0;
        while (written < bytesRead) {
          const res = await destHandle.write(
            slice,
            written,
            bytesRead - written,
            offset + written,
          );
          if (res.bytesWritten <= 0) throw new Error("Short copy write");
          written += res.bytesWritten;
        }
        offset += bytesRead;
      }
      const extra = await source.handle.read(
        Buffer.allocUnsafe(1),
        0,
        1,
        expectedBytes,
      );
      const postStat = await source.handle.stat({ bigint: true });
      if (
        extra.bytesRead > 0 ||
        !matchesSourceSnapshot(postStat, source.snapshot) ||
        !(await source.parent.verifyStillConfined())
      ) {
        throw new Error("Source archive mutated while reading");
      }
      const actualSha = hash.digest("hex");
      if (actualSha !== expectedSha256) {
        throw new Error(
          `${mismatchPrefix}: expected ${expectedSha256}, got ${actualSha}`,
        );
      }
    },
    { mode: 0o600 },
  );
}

/**
 * Replaces `targetName` inside pinned `parentDir` with `stagingName` (verified
 * by `stagingId`) without following symlinks or crossing `renameat2` swaps.
 */
export async function replaceConfinedDirInPinnedParent(
  parentDir: PinnedConfinedDirectory,
  stagingName: string,
  stagingId: EntryIdentity,
  targetName: string,
): Promise<void> {
  if (
    !isSafeSingleBasename(stagingName) ||
    !isSafeSingleBasename(targetName) ||
    !(await parentDir.verifyStillConfined())
  ) {
    throw new Error(`Bundle store parent failed confinement: ${targetName}`);
  }
  const existing = await parentDir.lstatEntry(targetName);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(
        `Refusing to overwrite non-directory entry: ${targetName}`,
      );
    }
    const existingId = readEntryIdentity(existing);
    if (!existingId) throw new Error(`Invalid entry identity: ${targetName}`);
    const removed = await removeConfinedEntryRecursive(parentDir, targetName, {
      expectedIdentity: existingId,
      unlinkTopLevelSymlink: false,
      unlinkNestedSymlinks: false,
    });
    if (removed.aborted || removed.skippedSymlink) {
      throw new Error(`Confined replacement aborted for ${targetName}`);
    }
  }
  if (!(await parentDir.verifyStillConfined())) {
    throw new Error(`Bundle store parent lost confinement: ${targetName}`);
  }
  const preStaging = await parentDir.lstatEntry(stagingName);
  if (!preStaging || !matchesEntryIdentity(preStaging, stagingId)) {
    throw new Error(`Staging directory identity mismatch: ${stagingName}`);
  }
  if (await parentDir.lstatEntry(targetName)) {
    throw new Error(`Target entry reappeared before rename: ${targetName}`);
  }
  await renameRetrying(
    parentDir.entryPath(stagingName),
    parentDir.entryPath(targetName),
  );
  const postFinal = await parentDir.lstatEntry(targetName);
  if (
    !(await parentDir.verifyStillConfined()) ||
    !postFinal ||
    !matchesEntryIdentity(postFinal, stagingId)
  ) {
    throw new Error(`Post-rename verification failed: ${targetName}`);
  }
}

function archiveExtension(archivePath: string): string {
  const lower = path.basename(archivePath).toLowerCase();
  for (const ext of [".tar.zst", ".tzst", ".tar.gz", ".tgz", ".tar", ".zip"]) {
    if (lower.endsWith(ext)) return ext;
  }
  throw new Error(`Unsupported archive format: ${path.basename(archivePath)}`);
}

export interface StageConfinedArchiveOptions {
  readonly parentDir: PinnedConfinedDirectory;
  readonly targetName: string;
  readonly archivePath: string;
  readonly expectedSha256: string;
  readonly mismatchPrefix: string;
  readonly markerPayload: Readonly<Record<string, unknown>>;
  readonly isAlreadyVerified: (
    childDir: PinnedConfinedDirectory,
  ) => Promise<boolean>;
  readonly extractArchive: boolean;
  readonly copiedArchiveName?: string;
}

/**
 * Stages a verified archive into `parentDir/<targetName>` via an exclusive
 * dirfd-pinned staging directory, single-pass SHA-256 copy, dirfd-anchored
 * extraction (on Linux `/proc/self/fd/<fd>`), atomic `verified.json`, and
 * confined replacement with zero FD leaks.
 */
export async function stageConfinedArchiveInPinnedParent(
  options: StageConfinedArchiveOptions,
): Promise<void> {
  const { parentDir, targetName } = options;
  if (
    !isSafeSingleBasename(targetName) ||
    !(await parentDir.verifyStillConfined())
  ) {
    throw new Error(`Staging parent failed confinement: ${targetName}`);
  }
  const existing = await parentDir.lstatEntry(targetName);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(`Refusing to overwrite non-directory: ${targetName}`);
    }
    const opened = await parentDir.openChildDirectory(targetName);
    if (opened.kind === "ok") {
      try {
        if (await options.isAlreadyVerified(opened.dir)) return;
      } finally {
        await opened.dir.close();
      }
    }
  }

  const source = await openConfinedRegularSourceFile(
    options.archivePath,
    "Archive",
  );
  const stagingName = `.${targetName}.staging-${process.pid}-${randomBytes(8).toString("hex")}`;
  let stagingDir: PinnedConfinedDirectory | null = null;
  let stagingId: EntryIdentity | null = null;
  let committed = false;
  try {
    stagingDir = await ensureChildDirectory(parentDir, stagingName, {
      mode: 0o700,
      exclusive: true,
    });
    if (!stagingDir) {
      throw new Error(
        `Failed to create confined staging directory: ${targetName}`,
      );
    }
    stagingId = readEntryIdentity(await stagingDir.stat());
    if (!stagingId) {
      throw new Error(`Staging directory has invalid identity: ${stagingName}`);
    }
    const copyName = options.extractArchive
      ? `.stage-src-${randomBytes(8).toString("hex")}${archiveExtension(options.archivePath)}`
      : (options.copiedArchiveName ?? "archive.tgz");
    await streamCopyAndHashToPinnedDir(
      source,
      stagingDir,
      copyName,
      options.expectedSha256,
      options.mismatchPrefix,
    );
    if (options.extractArchive) {
      const destPath =
        process.platform === "linux" && stagingDir.fd !== undefined
          ? `/proc/self/fd/${stagingDir.fd}`
          : stagingDir.expectedDir;
      await extractArchiveFallback(stagingDir.entryPath(copyName), destPath, {
        strip: 0,
      });
      if (!(await stagingDir.verifyStillConfined())) {
        throw new Error(`Staging directory lost confinement after extraction`);
      }
      await removeConfinedRegularFileInPinnedDir(stagingDir, copyName);
    }
    await writeJsonInPinnedDir(
      stagingDir,
      VERIFIED_MARKER,
      options.markerPayload,
    );
    if (!(await stagingDir.verifyStillConfined())) {
      throw new Error(`Staging directory lost confinement before commit`);
    }
    if (process.platform === "win32") {
      await stagingDir.close();
      stagingDir = null;
    }
    await replaceConfinedDirInPinnedParent(
      parentDir,
      stagingName,
      stagingId,
      targetName,
    );
    committed = true;
  } finally {
    await source.handle.close().catch(() => undefined);
    await source.parent.close().catch(() => undefined);
    if (stagingDir) await stagingDir.close().catch(() => undefined);
    if (!committed && stagingId) {
      await removeConfinedEntryRecursive(parentDir, stagingName, {
        expectedIdentity: stagingId,
        unlinkTopLevelSymlink: false,
        unlinkNestedSymlinks: true,
      }).catch(() => undefined);
    }
  }
}

/** Verifies `verified.json` inside `dir` against `idField`, `expectedId`, and optional `expectedSha256`. */
export async function isVerifiedMarkerInPinnedDir(
  dir: PinnedConfinedDirectory,
  idField: "artifactId" | "shortId",
  expectedId: string,
  expectedSha256?: string,
): Promise<boolean> {
  try {
    const marker = await readConfinedTextFromPinnedDir(
      dir,
      VERIFIED_MARKER,
      MAX_VERIFIED_MARKER_BYTES,
    );
    if (!marker) return false;
    const raw = JSON.parse(marker) as Record<string, unknown>;
    if (raw[idField] !== expectedId) return false;
    return expectedSha256 ? raw.sha256 === expectedSha256 : true;
  } catch {
    return false;
  }
}

/** Checks whether `home/<relParent...>/<id>` exists and carries a valid `verified.json`. */
export async function hasVerifiedConfinedHomeEntry(
  home: string,
  relParent: readonly string[],
  idField: "artifactId" | "shortId",
  expectedId: string,
  expectedSha256?: string,
): Promise<boolean> {
  try {
    const dir = await pinExistingConfinedHomeDir(home, [
      ...relParent,
      expectedId,
    ]);
    if (!dir) return false;
    try {
      return await isVerifiedMarkerInPinnedDir(
        dir,
        idField,
        expectedId,
        expectedSha256,
      );
    } finally {
      await dir.close();
    }
  } catch {
    return false;
  }
}

/** Pins `home/<relParent...>` and stages an extracted archive into `targetName`. */
export async function stageConfinedHomeExtractedArchive(options: {
  readonly home: string;
  readonly relParent: readonly string[];
  readonly targetName: string;
  readonly idField: "artifactId" | "shortId";
  readonly archivePath: string;
  readonly expectedSha256: string;
  readonly mismatchPrefix: string;
}): Promise<void> {
  const parentDir = await ensureConfinedHomeDir(
    options.home,
    options.relParent,
  );
  try {
    await stageConfinedArchiveInPinnedParent({
      parentDir,
      targetName: options.targetName,
      archivePath: options.archivePath,
      expectedSha256: options.expectedSha256,
      mismatchPrefix: options.mismatchPrefix,
      markerPayload: {
        [options.idField]: options.targetName,
        sha256: options.expectedSha256,
        verifiedAt: new Date().toISOString(),
      },
      isAlreadyVerified: (child) =>
        isVerifiedMarkerInPinnedDir(
          child,
          options.idField,
          options.targetName,
          options.expectedSha256,
        ),
      extractArchive: true,
    });
  } finally {
    await parentDir.close();
  }
}
