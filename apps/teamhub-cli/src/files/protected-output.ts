import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CliError } from "../errors.js";
import {
  createHostFileExclusive,
  syncHostDirectory,
} from "./host-file-system.js";
import { isExcludedPublicationEntry } from "./publication-filter.js";

const DARWIN_SYSTEM_SYMLINKS = new Set(["/var", "/tmp", "/etc"]);

export function assertOutputSegments(filename: string): void {
  if (filename.split(/[\\/]/u).some(isExcludedPublicationEntry)) {
    throw new CliError(
      "invalid_input",
      `Refusing to write protected path ${filename}.`,
    );
  }
}

async function inspect(filename: string) {
  try {
    return await lstat(filename);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function inspectOutput(filename: string) {
  const entry = await inspect(filename);
  if (entry && !entry.isFile()) {
    throw new CliError(
      "invalid_input",
      `Refusing to write a symbolic link or special file at ${filename}.`,
    );
  }
  return entry;
}

function isWithinBase(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

async function assertNoSymlinkPathSegments(
  resolvedPath: string,
  anchor: string,
): Promise<void> {
  const resolvedAnchor = path.resolve(anchor);
  const resolvedTmp = path.resolve(os.tmpdir());
  let startBase: string;
  if (isWithinBase(resolvedAnchor, resolvedPath)) {
    startBase = resolvedAnchor;
  } else if (isWithinBase(resolvedTmp, resolvedPath)) {
    startBase = resolvedTmp;
  } else {
    startBase = path.parse(resolvedPath).root;
  }
  const rel = path.relative(startBase, resolvedPath);
  if (!rel || rel === ".") return;
  let cursor = startBase;
  for (const segment of rel.split(path.sep)) {
    if (!segment || segment === ".") continue;
    cursor = path.join(cursor, segment);
    if (
      process.platform === "darwin" &&
      startBase === "/" &&
      DARWIN_SYSTEM_SYMLINKS.has(cursor)
    ) {
      continue;
    }
    const entry = await inspect(cursor);
    if (!entry) break;
    if (entry.isSymbolicLink()) {
      throw new CliError(
        "invalid_input",
        `Refusing to traverse symbolic link directory: ${cursor}.`,
      );
    }
    if (!entry.isDirectory() && cursor !== resolvedPath) {
      throw new CliError(
        "invalid_input",
        `Expected directory along destination path: ${cursor}.`,
      );
    }
  }
}

export interface AssertPublicDirectoryOptions {
  readonly rejectSymlinkAncestors?: boolean;
  readonly create?: boolean;
  readonly mode?: number;
}

/**
 * Validates that a destination directory (and its canonical realpath) does not
 * enter protected segments such as `.git`, optionally rejecting symlinked
 * ancestors and creating missing subdirectories step-by-step without following
 * symlinks.
 */
export async function assertPublicDirectory(
  dirPath: string,
  cwd: string,
  options: AssertPublicDirectoryOptions = {},
): Promise<{ readonly path: string; readonly canonicalPath: string }> {
  assertOutputSegments(dirPath);
  const resolved = path.resolve(cwd, dirPath);
  assertOutputSegments(resolved);

  const missingSegments: string[] = [];
  let probe = resolved;
  let probeInfo = await inspect(probe);
  while (!probeInfo) {
    const parent = path.dirname(probe);
    if (parent === probe) {
      throw new CliError("invalid_input", "Missing output volume.");
    }
    missingSegments.unshift(path.basename(probe));
    probe = parent;
    probeInfo = await inspect(probe);
  }

  if (probe === resolved) {
    if (probeInfo.isSymbolicLink()) {
      throw new CliError(
        "invalid_input",
        `Refusing to write through symbolic link directory: ${resolved}.`,
      );
    }
    if (!probeInfo.isDirectory()) {
      throw new CliError(
        "invalid_input",
        `Expected directory along destination path: ${resolved}.`,
      );
    }
  } else {
    if (probeInfo.isSymbolicLink() && options.rejectSymlinkAncestors) {
      throw new CliError(
        "invalid_input",
        `Refusing to write through symbolic link directory: ${probe}.`,
      );
    }
    if (!probeInfo.isDirectory() && !probeInfo.isSymbolicLink()) {
      throw new CliError(
        "invalid_input",
        `Expected directory along destination path: ${probe}.`,
      );
    }
  }

  let canonicalExisting: string;
  try {
    canonicalExisting = await realpath(probe);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new CliError(
        "invalid_input",
        `Refusing to write through symbolic link directory: ${probe}.`,
      );
    }
    throw error;
  }
  const canonical = path.join(canonicalExisting, ...missingSegments);
  assertOutputSegments(canonical);

  if (options.rejectSymlinkAncestors) {
    await assertNoSymlinkPathSegments(probe, cwd);
  }

  if (!options.create) {
    return { path: resolved, canonicalPath: canonical };
  }

  let cursor = probe;
  for (const seg of missingSegments) {
    cursor = path.join(cursor, seg);
    try {
      await mkdir(cursor, {
        recursive: false,
        ...(options.mode !== undefined ? { mode: options.mode } : {}),
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
    const created = await lstat(cursor);
    if (created.isSymbolicLink()) {
      throw new CliError(
        "invalid_input",
        `Refusing to write through symbolic link directory: ${cursor}.`,
      );
    }
    if (!created.isDirectory()) {
      throw new CliError(
        "invalid_input",
        `Expected directory along destination path: ${cursor}.`,
      );
    }
  }
  const realCreated = await realpath(resolved);
  assertOutputSegments(realCreated);
  return { path: resolved, canonicalPath: realCreated };
}

export interface WriteProtectedFileOptions {
  readonly rootDir: string;
  readonly targetPath: string;
  readonly cwd?: string;
  readonly content: string | Uint8Array;
  readonly force: boolean;
  readonly mode?: number;
  readonly rejectSymlinkAncestors?: boolean;
  readonly existingErrorMessage?: (targetPath: string) => string;
  readonly writeErrorMessage?: (targetPath: string) => string;
}

/**
 * Validates root and parent directories against protected segments and symlink
 * traversal, verifies the canonical target remains within the canonical root,
 * and writes the file with O_NOFOLLOW.
 */
export async function writeProtectedFileNoFollow(
  options: WriteProtectedFileOptions,
): Promise<void> {
  const anchor = options.cwd ?? options.rootDir;
  const rejectSymlinks = options.rejectSymlinkAncestors ?? true;
  assertOutputSegments(options.rootDir);
  assertOutputSegments(options.targetPath);

  const resolvedRoot = path.resolve(anchor, options.rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, options.targetPath);
  const relTarget = path.relative(resolvedRoot, resolvedTarget);
  if (
    !relTarget ||
    relTarget === "." ||
    relTarget === ".." ||
    relTarget.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relTarget)
  ) {
    throw new CliError(
      "invalid_input",
      `Refusing to write output outside destination directory: ${resolvedTarget}.`,
    );
  }

  const rootDir = await assertPublicDirectory(resolvedRoot, anchor, {
    rejectSymlinkAncestors: rejectSymlinks,
    create: true,
  });
  const targetDir = path.dirname(resolvedTarget);
  const parentDir =
    targetDir === resolvedRoot
      ? rootDir
      : await assertPublicDirectory(targetDir, resolvedRoot, {
          rejectSymlinkAncestors: rejectSymlinks,
          create: true,
        });

  if (!isWithinBase(rootDir.canonicalPath, parentDir.canonicalPath)) {
    throw new CliError(
      "invalid_input",
      `Refusing to write output outside destination directory: ${resolvedTarget}.`,
    );
  }

  const canonicalTarget = path.join(
    parentDir.canonicalPath,
    path.basename(resolvedTarget),
  );
  assertOutputSegments(canonicalTarget);
  await inspectOutput(canonicalTarget);

  const openFlags =
    constants.O_WRONLY |
    constants.O_CREAT |
    (options.force ? constants.O_TRUNC : constants.O_EXCL) |
    (constants.O_NOFOLLOW ?? 0);

  let handle;
  try {
    handle = await open(canonicalTarget, openFlags, options.mode ?? 0o644);
    await handle.writeFile(options.content);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "EEXIST") {
      throw new CliError(
        "invalid_input",
        options.existingErrorMessage?.(resolvedTarget) ??
          `Destination file already exists: ${resolvedTarget}. Pass --force to overwrite.`,
      );
    }
    if (code === "ELOOP") {
      throw new CliError(
        "invalid_input",
        `Refusing to write through symbolic link: ${resolvedTarget}.`,
      );
    }
    throw new CliError(
      "invalid_input",
      options.writeErrorMessage?.(resolvedTarget) ??
        `Could not write protected file to ${resolvedTarget}.`,
    );
  } finally {
    await handle?.close();
  }
}

/** Pin the deepest existing parent before creating any missing directories. */
export async function assertPublicPath(filename: string, cwd: string) {
  assertOutputSegments(filename);
  const output = path.resolve(cwd, filename);
  assertOutputSegments(output);
  let ancestor = path.dirname(output);
  while (!(await inspect(ancestor))) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor)
      throw new CliError("invalid_input", "Missing output volume.");
    ancestor = parent;
  }
  const canonical = path.join(
    await realpath(ancestor),
    path.relative(ancestor, output),
  );
  assertOutputSegments(canonical);
  const existing = await inspectOutput(canonical);

  return {
    path: output,
    exists: Boolean(existing),
    async writeFile(
      bytes: Uint8Array,
      { force = false, createParents = false } = {},
    ) {
      const parent = path.dirname(canonical);
      if (createParents) await mkdir(parent, { recursive: true, mode: 0o700 });
      const directory = await realpath(parent);
      assertOutputSegments(directory);
      const target = path.join(directory, path.basename(canonical));
      // The archive request can outlive preflight. Check the leaf again on
      // platforms where O_NOFOLLOW is unavailable as well.
      if (force) await inspectOutput(target);
      // Publish completed downloads exclusively. Only an explicit package
      // overwrite may truncate an existing regular file.
      const destination = force
        ? target
        : path.join(directory, `.teamhub-download-${randomUUID()}`);
      const handle = await open(
        destination,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_NOFOLLOW |
          (force ? constants.O_TRUNC : constants.O_EXCL),
        0o600,
      );
      try {
        try {
          await handle.writeFile(bytes);
          await handle.sync();
        } finally {
          await handle.close();
        }
        if (!force) await createHostFileExclusive(destination, target);
        await syncHostDirectory(directory);
      } finally {
        if (!force) await rm(destination, { force: true });
      }
    },
  };
}
