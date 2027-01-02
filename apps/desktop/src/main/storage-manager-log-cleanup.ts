import { constants as fsConstants, type BigIntStats } from "node:fs";
import fsp, { type FileHandle } from "node:fs/promises";
import path from "node:path";

import {
  isPathWithinRoot,
  normalizePlatformPath,
} from "./local-models-storage.js";

export interface CleanupConfinedLogDirOptions {
  readonly baseDir: string;
  readonly targetDir: string;
  readonly platform: NodeJS.Platform;
  readonly matcher: (name: string) => boolean;
}

export interface CleanupConfinedLogDirResult {
  readonly cleanedItems: number;
  readonly freedBytes: number;
  readonly skippedItems: number;
  readonly skippedActiveItems: number;
  readonly errors: readonly string[];
}

interface DirIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

interface VerifiedDirSegment extends DirIdentity {
  readonly path: string;
}

interface VerifiedLogDirChain {
  readonly resolvedBase: string;
  readonly baseIdentity: DirIdentity;
  readonly baseReal: string;
  readonly ancestors: readonly VerifiedDirSegment[];
  readonly expectedDir: string;
  readonly dirIdentity: DirIdentity;
}

function emptyCleanupResult(): CleanupConfinedLogDirResult {
  return {
    cleanedItems: 0,
    freedBytes: 0,
    skippedItems: 0,
    skippedActiveItems: 0,
    errors: [],
  };
}

function sameCanonicalPath(
  actual: string,
  expected: string,
  hostPlatform: NodeJS.Platform,
): boolean {
  const normActual = normalizePlatformPath(actual, hostPlatform);
  const normExpected = normalizePlatformPath(expected, hostPlatform);
  return hostPlatform === "win32" || hostPlatform === "darwin"
    ? normActual.toLowerCase() === normExpected.toLowerCase()
    : normActual === normExpected;
}

function readDirIdentity(stat: BigIntStats): DirIdentity | null {
  const ino = BigInt.asUintN(64, stat.ino);
  if (
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    stat.dev < 0n ||
    ino === 0n
  ) {
    return null;
  }
  return { dev: stat.dev, ino };
}

function matchesDirIdentity(stat: BigIntStats, expected: DirIdentity): boolean {
  return (
    !stat.isSymbolicLink() &&
    stat.isDirectory() &&
    stat.dev === expected.dev &&
    BigInt.asUintN(64, stat.ino) === expected.ino
  );
}

function isSafeSingleBasename(name: string): boolean {
  return (
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("\0")
  );
}

function isSingleLinkRegularFile(stat: BigIntStats): boolean {
  return (
    !stat.isSymbolicLink() &&
    stat.isFile() &&
    stat.nlink === 1n &&
    stat.dev >= 0n &&
    BigInt.asUintN(64, stat.ino) !== 0n &&
    stat.size >= 0n &&
    stat.size <= BigInt(Number.MAX_SAFE_INTEGER)
  );
}

function directoryOpenFlags(): number {
  return (
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_DIRECTORY === "number"
      ? fsConstants.O_DIRECTORY
      : 0) |
    (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0) |
    (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0)
  );
}

async function resolveConfinedDirChain(
  baseDir: string,
  targetDir: string,
  hostPlatform: NodeJS.Platform,
): Promise<VerifiedLogDirChain | null> {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetDir);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (
    !rel ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return null;
  }
  const segments = rel.split(/[\\/]/u).filter((seg) => seg.length > 0);
  if (
    segments.length === 0 ||
    segments.some((seg) => seg === "." || seg === "..")
  ) {
    return null;
  }

  let baseStat: BigIntStats;
  try {
    baseStat = await fsp.lstat(resolvedBase, { bigint: true });
  } catch {
    return null;
  }
  const baseIdentity = readDirIdentity(baseStat);
  if (!baseIdentity) return null;

  let baseReal: string;
  try {
    baseReal = normalizePlatformPath(
      await fsp.realpath(resolvedBase),
      hostPlatform,
    );
  } catch {
    return null;
  }

  const ancestors: VerifiedDirSegment[] = [];
  let cursor = baseReal;
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = path.join(cursor, segments[i]!);
    let segStat: BigIntStats;
    try {
      segStat = await fsp.lstat(cursor, { bigint: true });
    } catch {
      return null;
    }
    const segIdentity = readDirIdentity(segStat);
    if (!segIdentity) return null;
    ancestors.push({ path: cursor, ...segIdentity });
  }

  const expectedDir = normalizePlatformPath(
    path.join(cursor, segments[segments.length - 1]!),
    hostPlatform,
  );
  let targetStat: BigIntStats;
  try {
    targetStat = await fsp.lstat(expectedDir, { bigint: true });
  } catch {
    return null;
  }
  const dirIdentity = readDirIdentity(targetStat);
  if (!dirIdentity) return null;

  let dirReal: string;
  try {
    dirReal = normalizePlatformPath(
      await fsp.realpath(expectedDir),
      hostPlatform,
    );
  } catch {
    return null;
  }
  if (
    !sameCanonicalPath(dirReal, expectedDir, hostPlatform) ||
    !isPathWithinRoot(baseReal, dirReal, hostPlatform) ||
    sameCanonicalPath(dirReal, baseReal, hostPlatform)
  ) {
    return null;
  }

  return {
    resolvedBase,
    baseIdentity,
    baseReal,
    ancestors,
    expectedDir,
    dirIdentity,
  };
}

async function reverifyDirChain(
  chain: VerifiedLogDirChain,
  hostPlatform: NodeJS.Platform,
): Promise<boolean> {
  try {
    const baseStat = await fsp.lstat(chain.resolvedBase, { bigint: true });
    if (!matchesDirIdentity(baseStat, chain.baseIdentity)) return false;
    const baseReal = normalizePlatformPath(
      await fsp.realpath(chain.resolvedBase),
      hostPlatform,
    );
    if (!sameCanonicalPath(baseReal, chain.baseReal, hostPlatform)) {
      return false;
    }
    for (const anc of chain.ancestors) {
      const ancStat = await fsp.lstat(anc.path, { bigint: true });
      if (!matchesDirIdentity(ancStat, anc)) return false;
    }
    const dirStat = await fsp.lstat(chain.expectedDir, { bigint: true });
    if (!matchesDirIdentity(dirStat, chain.dirIdentity)) return false;
    const dirReal = normalizePlatformPath(
      await fsp.realpath(chain.expectedDir),
      hostPlatform,
    );
    return (
      sameCanonicalPath(dirReal, chain.expectedDir, hostPlatform) &&
      isPathWithinRoot(chain.baseReal, dirReal, hostPlatform)
    );
  } catch {
    return false;
  }
}

/**
 * Verifies that `baseDir`, every intermediate segment down to `targetDir`, and
 * `targetDir` itself are non-symlink directories strictly contained under
 * `baseDir`, returning the canonical target directory path when valid.
 */
export async function verifyConfinedLogDirectoryPath(
  baseDir: string,
  targetDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<
  { readonly ok: true; readonly realTarget: string } | { readonly ok: false }
> {
  const hostPlatform = process.platform;
  const chain = await resolveConfinedDirChain(baseDir, targetDir, hostPlatform);
  if (!chain) return { ok: false };
  if (
    !isPathWithinRoot(chain.baseReal, chain.expectedDir, platform) ||
    sameCanonicalPath(chain.expectedDir, chain.baseReal, platform)
  ) {
    return { ok: false };
  }
  return { ok: true, realTarget: chain.expectedDir };
}

/**
 * Deletes single-link regular rotated log files inside `targetDir` confined
 * under `baseDir`. On Linux, pins `targetDir` with an `O_DIRECTORY | O_NOFOLLOW`
 * file descriptor verified via `/proc/self/fd/<dirfd>` and unlinks strictly
 * through `/proc/self/fd/<dirfd>/<basename>` so concurrent `renameat2` swaps of
 * `targetDir` or its ancestors can never redirect deletion outside `baseDir`.
 */
export async function cleanupConfinedLogDirectory(
  options: CleanupConfinedLogDirOptions,
): Promise<CleanupConfinedLogDirResult> {
  const hostPlatform = process.platform;
  const chain = await resolveConfinedDirChain(
    options.baseDir,
    options.targetDir,
    hostPlatform,
  );
  if (!chain) {
    return emptyCleanupResult();
  }
  if (
    !isPathWithinRoot(chain.baseReal, chain.expectedDir, options.platform) ||
    sameCanonicalPath(chain.expectedDir, chain.baseReal, options.platform)
  ) {
    return emptyCleanupResult();
  }

  let cleanedItems = 0;
  let freedBytes = 0;
  let skippedItems = 0;
  let skippedActiveItems = 0;
  const errors: string[] = [];

  if (hostPlatform === "linux") {
    let dirHandle: FileHandle | undefined;
    try {
      dirHandle = await fsp.open(chain.expectedDir, directoryOpenFlags());
      const fdStat = await dirHandle.stat({ bigint: true });
      if (
        !fdStat.isDirectory() ||
        fdStat.dev !== chain.dirIdentity.dev ||
        BigInt.asUintN(64, fdStat.ino) !== chain.dirIdentity.ino
      ) {
        return emptyCleanupResult();
      }
      const fdLink = await fsp
        .readlink(`/proc/self/fd/${String(dirHandle.fd)}`)
        .catch(() => null);
      if (!fdLink || fdLink.endsWith(" (deleted)")) {
        return emptyCleanupResult();
      }
      const normFdLink = normalizePlatformPath(fdLink, "linux");
      if (
        normFdLink !== chain.expectedDir ||
        !isPathWithinRoot(chain.baseReal, normFdLink, "linux")
      ) {
        return emptyCleanupResult();
      }
      if (!(await reverifyDirChain(chain, hostPlatform))) {
        return emptyCleanupResult();
      }

      const procDir = `/proc/self/fd/${String(dirHandle.fd)}`;
      const entries = await fsp.readdir(procDir, { withFileTypes: true });
      for (const dirent of entries) {
        if (!isSafeSingleBasename(dirent.name) || dirent.isSymbolicLink()) {
          continue;
        }
        const entryPath = `${procDir}/${dirent.name}`;
        let info: BigIntStats;
        try {
          info = await fsp.lstat(entryPath, { bigint: true });
        } catch {
          continue;
        }
        if (info.isSymbolicLink() || !info.isFile()) {
          continue;
        }
        if (!options.matcher(dirent.name)) {
          skippedActiveItems += 1;
          skippedItems += 1;
          continue;
        }
        if (!isSingleLinkRegularFile(info)) {
          skippedItems += 1;
          continue;
        }
        try {
          await fsp.unlink(entryPath);
          cleanedItems += 1;
          freedBytes += Number(info.size);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            skippedItems += 1;
            errors.push(err instanceof Error ? err.message : String(err));
          }
        }
      }
    } catch {
      return {
        cleanedItems,
        freedBytes,
        skippedItems,
        skippedActiveItems,
        errors,
      };
    } finally {
      if (dirHandle !== undefined) {
        await dirHandle.close().catch(() => undefined);
      }
    }

    return {
      cleanedItems,
      freedBytes,
      skippedItems,
      skippedActiveItems,
      errors,
    };
  }

  let pinnedHandle: FileHandle | undefined;
  try {
    if (hostPlatform !== "win32") {
      pinnedHandle = await fsp.open(chain.expectedDir, directoryOpenFlags());
      const fdStat = await pinnedHandle.stat({ bigint: true });
      if (
        !fdStat.isDirectory() ||
        fdStat.dev !== chain.dirIdentity.dev ||
        BigInt.asUintN(64, fdStat.ino) !== chain.dirIdentity.ino
      ) {
        return emptyCleanupResult();
      }
    }
    if (!(await reverifyDirChain(chain, hostPlatform))) {
      return emptyCleanupResult();
    }

    const entries = await fsp.readdir(chain.expectedDir, {
      withFileTypes: true,
    });
    for (const dirent of entries) {
      if (!isSafeSingleBasename(dirent.name) || dirent.isSymbolicLink()) {
        continue;
      }
      const childPath = path.join(chain.expectedDir, dirent.name);
      let info: BigIntStats;
      try {
        info = await fsp.lstat(childPath, { bigint: true });
      } catch {
        continue;
      }
      if (info.isSymbolicLink() || !info.isFile()) {
        continue;
      }
      if (!options.matcher(dirent.name)) {
        skippedActiveItems += 1;
        skippedItems += 1;
        continue;
      }
      if (!isSingleLinkRegularFile(info)) {
        skippedItems += 1;
        continue;
      }
      if (!(await reverifyDirChain(chain, hostPlatform))) {
        skippedItems += 1;
        break;
      }
      try {
        const preUnlink = await fsp.lstat(childPath, { bigint: true });
        if (
          !isSingleLinkRegularFile(preUnlink) ||
          preUnlink.dev !== info.dev ||
          BigInt.asUintN(64, preUnlink.ino) !== BigInt.asUintN(64, info.ino)
        ) {
          skippedItems += 1;
          continue;
        }
        await fsp.unlink(childPath);
        cleanedItems += 1;
        freedBytes += Number(preUnlink.size);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          skippedItems += 1;
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }
    }
  } catch {
    return {
      cleanedItems,
      freedBytes,
      skippedItems,
      skippedActiveItems,
      errors,
    };
  } finally {
    if (pinnedHandle !== undefined) {
      await pinnedHandle.close().catch(() => undefined);
    }
  }

  return {
    cleanedItems,
    freedBytes,
    skippedItems,
    skippedActiveItems,
    errors,
  };
}
