import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, type FileHandle } from "node:fs/promises";
import path from "node:path";

import { isNodeError } from "@linger/service-kit";

import {
  assertSafeSingleSegment,
  DIR_OPEN_FLAGS,
  matchesIdentity,
  OPEN_READ_NOFOLLOW_FLAGS,
  PinnedDirFd,
  withPinnedDirFd,
  type EntryIdentity,
} from "../confined-dirfd-core.js";
import {
  removeConfinedDirTreeInDirFd,
  writeConfinedFileInDirFd,
} from "../confined-dirfd-ops.js";
import {
  assertNoSymlinkAncestors,
  ensureConfinedParentDir,
  isCanonicalPathStrictlyInsideRoot,
  pinParentDir,
  removeConfinedDirTree,
  verifyLinuxFdConfinement,
  type PinnedParentDir,
} from "../confined-file-io.js";
import {
  assertRegularSingleLinkStat,
  parseConfinedFilePath,
} from "../confined-path-pin.js";
import { readConfinedFileBufferInDirFd } from "./wiki-confined-fs.js";

const MAX_WIKI_TREE_DEPTH = 64;

export interface ConfinedTempDir {
  readonly path: string;
  readonly pinnedParent: PinnedParentDir;
  readonly segment: string;
}

export async function createConfinedTempDir(
  parentDir: string,
  prefix: string,
  label = "Wiki temp",
): Promise<ConfinedTempDir> {
  const pinnedParent = await ensureConfinedParentDir(parentDir, label, 0o700);
  const segment = `${prefix}${randomUUID()}`;
  assertSafeSingleSegment(segment, label);
  await withPinnedDirFd(pinnedParent, label, async (parentFd) => {
    await mkdir(parentFd.entryPath(segment, label), { mode: 0o700 });
    const childFd = await parentFd.openChildDirFd(segment, label);
    if (!childFd) throw new Error(`${label} directory could not be opened`);
    await childFd.close();
  });
  return {
    path: path.join(pinnedParent.canonicalPath, segment),
    pinnedParent,
    segment,
  };
}

interface ChmodTreeOptions {
  readonly label: string;
  readonly dirMode: number;
  readonly fileMode: number;
  readonly strict: boolean;
  readonly depth: number;
}

async function makeChildTreeWritableBestEffort(
  parentFd: PinnedDirFd,
  segment: string,
  label: string,
  expectedId?: EntryIdentity,
): Promise<void> {
  const childFd = await parentFd.openChildDirFd(segment, label, expectedId);
  if (!childFd) return;
  try {
    await chmodTreeInDirFd(childFd, childFd.pinned.canonicalPath, {
      label,
      dirMode: 0o700,
      fileMode: 0o600,
      strict: false,
      depth: 0,
    });
  } finally {
    await childFd.close();
  }
}

export async function removeConfinedTempDir(
  tempDir: ConfinedTempDir,
  label = "Wiki temp",
): Promise<void> {
  await withPinnedDirFd(tempDir.pinnedParent, label, (parentFd) =>
    makeChildTreeWritableBestEffort(parentFd, tempDir.segment, label),
  ).catch(() => undefined);
  await removeConfinedDirTree(tempDir.pinnedParent, tempDir.segment, label, {
    unlinkDescendantSymlinks: true,
  });
}

export async function removeConfinedDirectory(
  targetDir: string,
  options: {
    readonly label: string;
    readonly unlinkDescendantSymlinks?: boolean;
  },
): Promise<boolean> {
  const { label } = options;
  const { parentDir, baseName } = parseConfinedFilePath(targetDir, label);
  await assertNoSymlinkAncestors(parentDir, label);
  let pinnedParent: PinnedParentDir;
  try {
    pinnedParent = await pinParentDir(parentDir, label);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return false;
    throw error;
  }
  return withPinnedDirFd(pinnedParent, label, async (parentFd) => {
    const stat = await parentFd.lstatEntry(baseName, label);
    if (!stat) return false;
    if (stat.isSymbolicLink()) {
      throw new Error(`${label} directory must not be a symlink`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`${label} path must be a directory`);
    }
    const targetId: EntryIdentity = { dev: stat.dev, ino: stat.ino };
    if (options.unlinkDescendantSymlinks) {
      await makeChildTreeWritableBestEffort(
        parentFd,
        baseName,
        label,
        targetId,
      );
    }
    return removeConfinedDirTreeInDirFd(parentFd, baseName, label, {
      expectedIdentity: targetId,
      unlinkDescendantSymlinks: Boolean(options.unlinkDescendantSymlinks),
    });
  });
}

async function copyDirFdRecursive(
  srcFd: PinnedDirFd,
  dstFd: PinnedDirFd,
  label: string,
  depth: number,
): Promise<void> {
  if (depth > MAX_WIKI_TREE_DEPTH) {
    throw new Error(`${label} directory nesting exceeds maximum depth`);
  }
  for (const name of await srcFd.readdirNames(label)) {
    assertSafeSingleSegment(name, label);
    const stat = await srcFd.lstatEntry(name, label);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      throw new Error(`${label} must not contain a symlink`);
    }
    if (stat.isDirectory()) {
      const childSrc = await srcFd.openChildDirFd(name, label, {
        dev: stat.dev,
        ino: stat.ino,
      });
      if (!childSrc) continue;
      let childDst: PinnedDirFd | undefined;
      try {
        childDst = await dstFd.ensureChildDirFd(name, label, 0o700);
        await copyDirFdRecursive(childSrc, childDst, label, depth + 1);
      } finally {
        await childDst?.close();
        await childSrc.close();
      }
    } else if (stat.isFile()) {
      const buf = await readConfinedFileBufferInDirFd(srcFd, name, { label });
      await writeConfinedFileInDirFd(dstFd, name, buf, {
        label,
        fileMode: 0o600,
      });
    } else {
      throw new Error(`${label} must not contain a special file`);
    }
  }
}

export async function copyConfinedDirTree(
  srcDir: string,
  dstDir: string,
  label = "Wiki tree",
): Promise<void> {
  const pinnedSrc = await pinParentDir(srcDir, label);
  const pinnedDst = await ensureConfinedParentDir(dstDir, label, 0o700);
  await withPinnedDirFd(pinnedSrc, label, (srcFd) =>
    withPinnedDirFd(pinnedDst, label, (dstFd) =>
      copyDirFdRecursive(srcFd, dstFd, label, 0),
    ),
  );
}

async function fchmodOpenDir(
  openPath: string,
  expectedCanonical: string,
  expectedId: EntryIdentity,
  mode: number,
  label: string,
): Promise<void> {
  if (process.platform === "win32") return;
  let handle: FileHandle;
  try {
    handle = await open(openPath, DIR_OPEN_FLAGS);
  } catch (error) {
    if (isNodeError(error, "ELOOP"))
      throw new Error(`${label} directory must not be a symlink`, {
        cause: error,
      });
    throw error;
  }
  try {
    const fdStat = await handle.stat({ bigint: true });
    if (!fdStat.isDirectory() || !matchesIdentity(fdStat, expectedId))
      throw new Error(`${label} directory identity changed`);
    await verifyLinuxFdConfinement(handle.fd, expectedCanonical, {
      mode: "exclusive_write",
      label,
    });
    await handle.chmod(mode);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function fchmodSingleLinkFileInDirFd(
  dirFd: PinnedDirFd,
  name: string,
  expectedId: EntryIdentity,
  rootCanonical: string,
  mode: number,
  strict: boolean,
  label: string,
): Promise<void> {
  if (process.platform === "win32") return;
  const expectedCanonical = path.join(dirFd.pinned.canonicalPath, name);
  if (!isCanonicalPathStrictlyInsideRoot(rootCanonical, expectedCanonical))
    throw new Error(`${label} file escaped confined root`);
  const entryPath = dirFd.entryPath(name, label);
  let handle: FileHandle;
  try {
    handle = await open(entryPath, OPEN_READ_NOFOLLOW_FLAGS);
  } catch (error) {
    if (!strict && isNodeError(error, "ENOENT")) return;
    if (isNodeError(error, "ELOOP"))
      throw new Error(`${label} must not be a symlink`, { cause: error });
    if (isNodeError(error, "ENXIO"))
      throw new Error(`${label} must be a regular file`, { cause: error });
    throw error;
  }
  try {
    const fdStat = await handle.stat({ bigint: true });
    if (!fdStat.isFile() || fdStat.nlink !== 1n) {
      if (!strict) return;
      assertRegularSingleLinkStat(fdStat, label);
    }
    if (!matchesIdentity(fdStat, expectedId))
      throw new Error(`${label} file identity changed`);
    await verifyLinuxFdConfinement(handle.fd, expectedCanonical, {
      mode: "exclusive_write",
      label,
    });
    await dirFd.verifyStillConfined(label);
    const postStat = await lstat(entryPath, { bigint: true });
    if (
      postStat.isSymbolicLink() ||
      !postStat.isFile() ||
      postStat.nlink !== 1n ||
      !matchesIdentity(postStat, expectedId)
    ) {
      if (!strict) return;
      throw new Error(`${label} file identity changed`);
    }
    await handle.chmod(mode);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function chmodTreeInDirFd(
  dirFd: PinnedDirFd,
  rootCanonical: string,
  options: ChmodTreeOptions,
): Promise<void> {
  const { label, dirMode, fileMode, strict, depth } = options;
  if (depth > MAX_WIKI_TREE_DEPTH) {
    throw new Error(`${label} directory nesting exceeds maximum depth`);
  }
  await dirFd.verifyStillConfined(label);
  if (
    dirFd.pinned.canonicalPath !== rootCanonical &&
    !isCanonicalPathStrictlyInsideRoot(
      rootCanonical,
      dirFd.pinned.canonicalPath,
    )
  ) {
    throw new Error(`${label} directory escaped confined root`);
  }
  if (depth === 0) {
    await fchmodOpenDir(
      dirFd.pinned.canonicalPath,
      dirFd.pinned.canonicalPath,
      dirFd.pinned,
      dirMode,
      label,
    );
  }
  for (const name of await dirFd.readdirNames(label)) {
    assertSafeSingleSegment(name, label);
    const stat = await dirFd.lstatEntry(name, label);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      if (!strict) continue;
      throw new Error(`${label} must not contain a symlink`);
    }
    if (stat.isDirectory()) {
      const childId: EntryIdentity = { dev: stat.dev, ino: stat.ino };
      const childFd = await dirFd.openChildDirFd(name, label, childId);
      if (!childFd) continue;
      try {
        await fchmodOpenDir(
          dirFd.entryPath(name, label),
          childFd.pinned.canonicalPath,
          childId,
          dirMode,
          label,
        );
        await chmodTreeInDirFd(childFd, rootCanonical, {
          ...options,
          depth: depth + 1,
        });
      } finally {
        await childFd.close();
      }
    } else if (stat.isFile()) {
      if (stat.nlink !== 1n) {
        if (!strict) continue;
        throw new Error(`${label} must not contain a hard-linked file`);
      }
      await fchmodSingleLinkFileInDirFd(
        dirFd,
        name,
        { dev: stat.dev, ino: stat.ino },
        rootCanonical,
        fileMode,
        strict,
        label,
      );
    } else if (strict) {
      throw new Error(`${label} contains a special file`);
    }
  }
}

export async function makeConfinedTreeWritableStrict(
  directory: string,
  label = "Wiki candidate baseline",
  dirMode = 0o750,
  fileMode = 0o640,
): Promise<void> {
  const pinnedRoot = await pinParentDir(directory, label);
  await withPinnedDirFd(pinnedRoot, label, (rootFd) =>
    chmodTreeInDirFd(rootFd, pinnedRoot.canonicalPath, {
      label,
      dirMode,
      fileMode,
      strict: true,
      depth: 0,
    }),
  );
}

export async function listConfinedMarkdownFiles(
  directory: string,
  options: {
    readonly label: string;
    readonly filter: (relativePath: string) => boolean;
    readonly allowMissingRoot?: boolean;
  },
): Promise<string[]> {
  const { label, filter, allowMissingRoot } = options;
  await assertNoSymlinkAncestors(directory, label);
  let pinnedRoot: PinnedParentDir;
  try {
    pinnedRoot = await pinParentDir(directory, label);
  } catch (error) {
    if (allowMissingRoot && isNodeError(error, "ENOENT")) return [];
    throw error;
  }
  const paths: string[] = [];
  const walk = async (
    dirFd: PinnedDirFd,
    relDir: string,
    depth: number,
  ): Promise<void> => {
    if (depth > MAX_WIKI_TREE_DEPTH) {
      throw new Error(`${label} directory nesting exceeds maximum depth`);
    }
    for (const name of await dirFd.readdirNames(label)) {
      assertSafeSingleSegment(name, label);
      const stat = await dirFd.lstatEntry(name, label);
      if (!stat) continue;
      if (stat.isSymbolicLink()) {
        throw new Error(`${label} must not contain a symlink`);
      }
      const relativePath = relDir ? `${relDir}/${name}` : name;
      if (stat.isDirectory()) {
        const childFd = await dirFd.openChildDirFd(name, label, {
          dev: stat.dev,
          ino: stat.ino,
        });
        if (!childFd) continue;
        try {
          await walk(childFd, relativePath, depth + 1);
        } finally {
          await childFd.close();
        }
      } else if (stat.isFile()) {
        if (stat.nlink !== 1n) {
          throw new Error(`${label} must not contain a hard-linked file`);
        }
        if (filter(relativePath)) {
          paths.push(relativePath);
        }
      } else {
        throw new Error(`${label} must not contain a special file`);
      }
    }
  };
  await withPinnedDirFd(pinnedRoot, label, (rootFd) => walk(rootFd, "", 0));
  return paths.sort((left, right) => left.localeCompare(right));
}
