import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rm, type FileHandle } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import path from "node:path";
import { renameRetrying } from "./fs-retry.js";
import { windowsPrivatePath } from "./windows-private.js";

// Owner-only files and directories, kept apart from instance.ts so callers
// such as the desktop app need not load its SQLite lock.
const missing = (error: unknown) =>
  (error as NodeJS.ErrnoException)?.code === "ENOENT";

export interface ReadPrivateFileOptions {
  maxBytes?: number;
  invalidMessage: string;
}

export interface ReadBoundedOwnedFileOptions {
  maxBytes: number;
  invalidMessage: string;
  ownerOnlyMode?: boolean;
  forbidGroupWorldWrite?: boolean;
}

const READ_CHUNK_BYTES = 64 * 1024;

function isNonRegularOpenError(error: unknown): boolean {
  const err = error as NodeJS.ErrnoException;
  const code = err?.code;
  return (
    code === "ELOOP" ||
    code === "EISDIR" ||
    code === "ENXIO" ||
    code === "EOPNOTSUPP" ||
    code === "ENOTSUP" ||
    (osConstants.errno.EOPNOTSUPP !== undefined &&
      err?.errno === -osConstants.errno.EOPNOTSUPP)
  );
}

async function readHandleBounded(
  handle: FileHandle,
  maxBytes: number | undefined,
  invalidMessage: string,
): Promise<Buffer> {
  if (maxBytes === undefined) {
    return await handle.readFile();
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const limit = maxBytes + 1;
  while (total < limit) {
    const toRead = Math.min(READ_CHUNK_BYTES, limit - total);
    const buffer = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await handle.read(buffer, 0, toRead, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      throw new Error(invalidMessage);
    }
    chunks.push(bytesRead === toRead ? buffer : buffer.subarray(0, bytesRead));
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

export async function privateDirectory(directory: string): Promise<void> {
  if (!directory)
    throw new Error("Instance directory must be an owned directory");
  // Resolve removes trailing separators while preserving root ("/"), so POSIX
  // open(..., O_NOFOLLOW) checks the symlink itself instead of traversing it.
  const target = path.resolve(directory);
  await mkdir(target, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    await windowsPrivatePath(target, "directory", true);
    return;
  }
  let handle;
  try {
    handle = await open(
      target,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP" || code === "ENOTDIR")
      throw new Error("Instance directory must be an owned directory", {
        cause: error,
      });
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isDirectory() || info.uid !== process.getuid?.())
      throw new Error("Instance directory must be an owned directory");
    await handle.chmod(0o700);
  } finally {
    await handle.close();
  }
}
export async function atomicPrivate(
  file: string,
  contents: string | Uint8Array,
): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      if (process.platform === "win32")
        await windowsPrivatePath(temporary, "file", true);
      await handle.writeFile(contents);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameRetrying(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}
export async function readBoundedOwnedRegularFile(
  file: string,
  options: ReadBoundedOwnedFileOptions,
): Promise<Buffer> {
  try {
    if (process.platform === "win32") {
      const info = await lstat(file);
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        info.size > options.maxBytes
      )
        throw new Error(options.invalidMessage);
      const handle = await open(file, "r");
      try {
        return await readHandleBounded(
          handle,
          options.maxBytes,
          options.invalidMessage,
        );
      } finally {
        await handle.close();
      }
    }
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat();
      if (
        !info.isFile() ||
        info.uid !== process.getuid?.() ||
        info.nlink !== 1 ||
        (options.ownerOnlyMode && (info.mode & 0o077) !== 0) ||
        (options.forbidGroupWorldWrite && (info.mode & 0o022) !== 0) ||
        info.size > options.maxBytes
      )
        throw new Error(options.invalidMessage);
      return await readHandleBounded(
        handle,
        options.maxBytes,
        options.invalidMessage,
      );
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isNonRegularOpenError(error))
      throw new Error(options.invalidMessage, { cause: error });
    throw error;
  }
}

export async function readPrivateFile(
  file: string,
  options: ReadPrivateFileOptions,
): Promise<string> {
  try {
    if (process.platform === "win32") {
      const info = await lstat(file);
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        (options.maxBytes !== undefined && info.size > options.maxBytes)
      )
        throw new Error(options.invalidMessage);
      await windowsPrivatePath(file, "file");
      const handle = await open(file, "r");
      try {
        const data = await readHandleBounded(
          handle,
          options.maxBytes,
          options.invalidMessage,
        );
        return data.toString("utf8");
      } finally {
        await handle.close();
      }
    }
    // Open with O_NOFOLLOW | O_NONBLOCK so symlink swaps fail atomically and
    // unexpected FIFOs cannot block the caller before fstat rejects them.
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat();
      if (
        !info.isFile() ||
        info.uid !== process.getuid?.() ||
        info.nlink !== 1 ||
        (info.mode & 0o077) !== 0 ||
        (options.maxBytes !== undefined && info.size > options.maxBytes)
      )
        throw new Error(options.invalidMessage);
      const data = await readHandleBounded(
        handle,
        options.maxBytes,
        options.invalidMessage,
      );
      return data.toString("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isNonRegularOpenError(error))
      throw new Error(options.invalidMessage, { cause: error });
    throw error;
  }
}
export async function readPrivate(file: string): Promise<string | undefined> {
  try {
    return await readPrivateFile(file, {
      invalidMessage: "Instance settings must be private owned files",
    });
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}
