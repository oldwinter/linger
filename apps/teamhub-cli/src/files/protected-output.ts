import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { CliError } from "../errors.js";
import {
  createHostFileExclusive,
  syncHostDirectory,
} from "./host-file-system.js";
import { isExcludedPublicationEntry } from "./publication-filter.js";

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
