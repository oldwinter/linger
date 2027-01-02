import { constants as fsConstants } from "node:fs";
import { lstat, mkdtemp, open, readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

import { isNodeError } from "@linger/service-kit";

import {
  ensureConfinedParentDir,
  hardenConfinedDirMode,
  hasAsciiControlChars,
  isCanonicalPathStrictlyInsideRoot,
  pinConfinedChildDir,
  pinParentDir,
  removeConfinedDirTree,
  verifyLinuxFdConfinement,
  verifyParentConfinement,
  type PinnedParentDir,
} from "../../confined-file-io.js";

const OPERATIONS_DIRNAME = "operations";
const MAX_TREE_DEPTH = 64;
const OPEN_FILE_CHMOD_FLAGS =
  (fsConstants.O_RDONLY ?? 0) |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

interface WikiOperationStateOptions {
  dataDirectory: string;
}

export interface WikiOperation {
  readonly directory: string;
  release(): Promise<void>;
}

/**
 * One disposable directory per candidate operation under `operations/`. One
 * process uses a data directory, so starting clears whatever a stopped
 * process left there without following symlinks or mutating hard-linked files.
 */
export class WikiOperationState {
  readonly #dataDirectory: string;
  #startPromise: Promise<void> | undefined;

  constructor(options: WikiOperationStateOptions) {
    this.#dataDirectory = resolve(options.dataDirectory);
  }

  async start(): Promise<void> {
    const startPromise = (this.#startPromise ??= this.#start());
    try {
      await startPromise;
    } catch (error) {
      if (this.#startPromise === startPromise) this.#startPromise = undefined;
      throw error;
    }
  }

  async createOperation(): Promise<WikiOperation> {
    await this.start();
    const pinnedDataDir = await pinParentDir(this.#dataDirectory, "Wiki data");
    const pinnedOperations = await pinConfinedChildDir(
      pinnedDataDir,
      OPERATIONS_DIRNAME,
      "Wiki operations",
    );
    if (!pinnedOperations) {
      throw new Error("Wiki operations directory is missing");
    }
    const directory = await mkdtemp(
      join(pinnedOperations.parentDir, "candidate-"),
    );
    const segment = basename(directory);
    const pinnedCandidate = await pinConfinedChildDir(
      pinnedOperations,
      segment,
      "Wiki operation candidate",
    );
    if (!pinnedCandidate) {
      throw new Error("Wiki operation candidate directory is missing");
    }
    await hardenConfinedDirMode(
      pinnedCandidate,
      0o700,
      "Wiki operation candidate",
    );

    let released = false;
    return {
      directory,
      release: async () => {
        if (released) return;
        released = true;
        await removeConfinedOperationChild(
          this.#dataDirectory,
          segment,
          "Wiki operation candidate",
        );
      },
    };
  }

  async #start(): Promise<void> {
    const pinnedDataDir = await ensureConfinedParentDir(
      this.#dataDirectory,
      "Wiki data",
      0o700,
    );
    await hardenConfinedDirMode(pinnedDataDir, 0o700, "Wiki data");

    const existingOps = await pinConfinedChildDir(
      pinnedDataDir,
      OPERATIONS_DIRNAME,
      "Wiki operations",
    );
    if (existingOps) {
      await makeTreeWritableConfined(
        existingOps,
        existingOps.canonicalPath,
        "Wiki operations",
      );
      await removeConfinedDirTree(
        pinnedDataDir,
        OPERATIONS_DIRNAME,
        "Wiki operations",
        { unlinkDescendantSymlinks: true },
      );
    }

    const operationsPath = join(pinnedDataDir.parentDir, OPERATIONS_DIRNAME);
    const pinnedOperations = await ensureConfinedParentDir(
      operationsPath,
      "Wiki operations",
      0o700,
    );
    if (
      !isCanonicalPathStrictlyInsideRoot(
        pinnedDataDir.canonicalPath,
        pinnedOperations.canonicalPath,
      )
    ) {
      throw new Error("Wiki operations directory escaped data directory");
    }
    await hardenConfinedDirMode(pinnedOperations, 0o700, "Wiki operations");
  }
}

async function removeConfinedOperationChild(
  dataDirectory: string,
  segment: string,
  label: string,
): Promise<void> {
  const pinnedDataDir = await pinParentDir(dataDirectory, "Wiki data");
  const pinnedOperations = await pinConfinedChildDir(
    pinnedDataDir,
    OPERATIONS_DIRNAME,
    "Wiki operations",
  );
  if (!pinnedOperations) return;
  const pinnedCandidate = await pinConfinedChildDir(
    pinnedOperations,
    segment,
    label,
  );
  if (!pinnedCandidate) return;
  await makeTreeWritableConfined(
    pinnedCandidate,
    pinnedCandidate.canonicalPath,
    label,
  );
  await removeConfinedDirTree(pinnedOperations, segment, label, {
    unlinkDescendantSymlinks: true,
  });
}

function isSafeEntrySegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !hasAsciiControlChars(segment)
  );
}

// The staging code can leave read-only files and directories, whose
// entries a plain recursive removal cannot unlink. Only single-link regular
// files and confined subdirectories inside the pinned root are made writable,
// always via verified descriptor fchmod so symlinks, hardlinks, and FIFOs
// never have external permissions altered.
async function makeTreeWritableConfined(
  pinnedDir: PinnedParentDir,
  rootCanonicalPath: string,
  label: string,
  depth = 0,
): Promise<void> {
  if (depth > MAX_TREE_DEPTH) {
    throw new Error(`${label} directory nesting exceeds maximum depth`);
  }
  await verifyParentConfinement(pinnedDir.parentDir, pinnedDir, label);
  if (
    pinnedDir.canonicalPath !== rootCanonicalPath &&
    !isCanonicalPathStrictlyInsideRoot(
      rootCanonicalPath,
      pinnedDir.canonicalPath,
    )
  ) {
    throw new Error(`${label} directory escaped confined root`);
  }

  await hardenConfinedDirMode(pinnedDir, 0o700, label);

  let entries;
  try {
    entries = await readdir(pinnedDir.canonicalPath, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return;
    throw error;
  }

  for (const entry of entries) {
    if (!isSafeEntrySegment(entry.name) || entry.isSymbolicLink()) {
      continue;
    }
    const childPath = join(pinnedDir.canonicalPath, entry.name);
    let childStat;
    try {
      childStat = await lstat(childPath, { bigint: true });
    } catch (error) {
      if (isNodeError(error, "ENOENT")) continue;
      throw error;
    }
    if (childStat.isSymbolicLink()) {
      continue;
    }
    if (childStat.isDirectory()) {
      const pinnedChild = await pinConfinedChildDir(
        pinnedDir,
        entry.name,
        label,
      );
      if (!pinnedChild) continue;
      if (
        pinnedChild.dev !== childStat.dev ||
        pinnedChild.ino !== childStat.ino ||
        !isCanonicalPathStrictlyInsideRoot(
          rootCanonicalPath,
          pinnedChild.canonicalPath,
        )
      ) {
        throw new Error(`${label} subdirectory escaped confined root`);
      }
      await makeTreeWritableConfined(
        pinnedChild,
        rootCanonicalPath,
        label,
        depth + 1,
      );
    } else if (childStat.isFile()) {
      if (childStat.nlink !== 1n) {
        continue;
      }
      await makeSingleLinkFileWritable(
        pinnedDir,
        entry.name,
        childPath,
        childStat,
        rootCanonicalPath,
        label,
      );
    }
  }
}

async function makeSingleLinkFileWritable(
  pinnedDir: PinnedParentDir,
  entryName: string,
  childPath: string,
  preStat: { readonly dev: bigint; readonly ino: bigint },
  rootCanonicalPath: string,
  label: string,
): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  const expectedCanonicalFilePath = join(pinnedDir.canonicalPath, entryName);
  if (
    !isCanonicalPathStrictlyInsideRoot(
      rootCanonicalPath,
      expectedCanonicalFilePath,
    )
  ) {
    return;
  }

  let handle;
  try {
    handle = await open(childPath, OPEN_FILE_CHMOD_FLAGS);
  } catch (error) {
    if (
      isNodeError(error, "ENOENT") ||
      isNodeError(error, "ELOOP") ||
      isNodeError(error, "ENXIO") ||
      isNodeError(error, "EACCES") ||
      isNodeError(error, "EPERM")
    ) {
      return;
    }
    throw error;
  }

  try {
    const fdStat = await handle.stat({ bigint: true });
    if (
      !fdStat.isFile() ||
      fdStat.nlink !== 1n ||
      fdStat.dev !== preStat.dev ||
      fdStat.ino !== preStat.ino
    ) {
      return;
    }
    try {
      await verifyLinuxFdConfinement(handle.fd, expectedCanonicalFilePath, {
        mode: "exclusive_write",
        label,
      });
      await verifyParentConfinement(pinnedDir.parentDir, pinnedDir, label);
    } catch {
      return;
    }
    let postStat;
    try {
      postStat = await lstat(childPath, { bigint: true });
    } catch {
      return;
    }
    if (
      postStat.isSymbolicLink() ||
      !postStat.isFile() ||
      postStat.nlink !== 1n ||
      postStat.dev !== fdStat.dev ||
      postStat.ino !== fdStat.ino
    ) {
      return;
    }
    await handle.chmod(0o600);
  } finally {
    await handle.close().catch(() => undefined);
  }
}
