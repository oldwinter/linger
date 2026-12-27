import { constants } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isNodeError, sleep } from "@linger/service-kit";
import {
  assertDirectoryLock,
  canonicalRealDirectory,
  canonicalRealFile,
  UnsafeDirectoryError,
} from "./filesystem-lock.js";
import { agentWorkspaceRoot } from "./paths.js";

/** Read by the Agent to version its Memory snapshot; sits outside memory/. */
export const MEMORY_REVISION_FILE = "memory.revision";

// Transient lock codes antivirus scanners and indexers raise on Windows during atomic replace.
const WINDOWS_RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const WINDOWS_RENAME_MAX_ATTEMPTS = 5;
const WINDOWS_RENAME_INITIAL_DELAY_MS = 20;
const HARDLINK_UNSUPPORTED_CODES = new Set(["EXDEV", "ENOTSUP", "ENOSYS"]);

async function writeTempFileSynced(
  temporary: string,
  payload: string | Buffer,
): Promise<void> {
  assertDirectoryLock();
  const handle = await fs.open(
    temporary,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  let completed = false;
  try {
    if (typeof payload === "string") {
      await handle.writeFile(payload, "utf8");
    } else {
      await handle.writeFile(payload);
    }
    await handle.sync();
    await handle.close();
    completed = true;
  } finally {
    if (!completed) {
      await handle.close().catch(() => undefined);
      await fs.unlink(temporary).catch(() => undefined);
    }
  }
}

async function renameAtomic(from: string, to: string): Promise<void> {
  let delayMs = WINDOWS_RENAME_INITIAL_DELAY_MS;
  for (let attempt = 1; ; attempt += 1) {
    assertDirectoryLock();
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      const code = isNodeError(error) ? error.code : undefined;
      if (
        process.platform !== "win32" ||
        !code ||
        !WINDOWS_RENAME_RETRY_CODES.has(code) ||
        attempt >= WINDOWS_RENAME_MAX_ATTEMPTS
      ) {
        throw error;
      }
      await sleep(delayMs);
      delayMs *= 2;
    }
  }
}

/**
 * Call after a batch of writes under an Agent's memory tree. The token is
 * random, so any bump invalidates a snapshot taken before it.
 */
export async function markMemoryChanged(
  dataRoot: string,
  agentId: string,
): Promise<void> {
  const workspace = agentWorkspaceRoot(dataRoot, agentId);
  // Concurrent writers atomically replace this marker. Only the parent must
  // be stable because rename never opens the previous marker.
  await ensureDir(workspace);
  await canonicalRealDirectory(workspace, "Unsafe Memory output path");
  const target = path.join(workspace, MEMORY_REVISION_FILE);
  const temporary = path.join(
    workspace,
    `.${MEMORY_REVISION_FILE}.${process.pid}.${randomUUID()}.tmp`,
  );
  await writeTempFileSynced(
    temporary,
    `${randomUUID()}\n${new Date().toISOString()}\n`,
  );
  let renamed = false;
  try {
    await renameAtomic(temporary, target);
    renamed = true;
  } finally {
    if (!renamed) {
      await fs.unlink(temporary).catch(() => undefined);
    }
  }
}

export async function writeAtomicJsonFile(
  filePath: string,
  value: unknown,
): Promise<void> {
  assertDirectoryLock();
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  const directory = path.dirname(filePath);
  await ensureDir(directory);
  const temporary = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  await writeTempFileSynced(temporary, payload);
  let renamed = false;
  try {
    await renameAtomic(temporary, filePath);
    renamed = true;
  } finally {
    if (!renamed) {
      await fs.unlink(temporary).catch(() => undefined);
    }
  }
}

async function verifyMatchingRegularSnapshot(
  snapshotPath: string,
  rawBytes: Buffer,
): Promise<boolean> {
  // Check lstat first so Windows (where O_NOFOLLOW is unavailable) never opens a symlink.
  try {
    const linkStat = await fs.lstat(snapshotPath);
    if (
      !linkStat.isFile() ||
      linkStat.isSymbolicLink() ||
      linkStat.size !== rawBytes.byteLength
    ) {
      return false;
    }
  } catch {
    return false;
  }
  let handle: FileHandle;
  try {
    handle = await fs.open(
      snapshotPath,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return false;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== rawBytes.byteLength) {
      return false;
    }
    const existing = await handle.readFile();
    return existing.equals(rawBytes);
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function linkNonReplacing(
  from: string,
  to: string,
): Promise<"linked" | "exists" | "unsupported"> {
  let delayMs = WINDOWS_RENAME_INITIAL_DELAY_MS;
  for (let attempt = 1; ; attempt += 1) {
    assertDirectoryLock();
    try {
      await fs.link(from, to);
      return "linked";
    } catch (error) {
      if (isNodeError(error, "EEXIST")) {
        return "exists";
      }
      const code = isNodeError(error) ? error.code : undefined;
      if (code && HARDLINK_UNSUPPORTED_CODES.has(code)) {
        return "unsupported";
      }
      if (
        process.platform !== "win32" ||
        !code ||
        !WINDOWS_RENAME_RETRY_CODES.has(code) ||
        attempt >= WINDOWS_RENAME_MAX_ATTEMPTS
      ) {
        throw error;
      }
      await sleep(delayMs);
      delayMs *= 2;
    }
  }
}

/**
 * Preserves the exact damaged bytes read from `filePath` as a content-addressed
 * sidecar snapshot without ever modifying, renaming, or unlinking `filePath`,
 * and without replacing any pre-existing entry at `snapshotPath`.
 */
async function preserveCorruptSnapshot(
  filePath: string,
  rawBytes: Buffer,
): Promise<string | undefined> {
  assertDirectoryLock();
  const digest = createHash("sha256")
    .update(rawBytes)
    .digest("hex")
    .slice(0, 16);
  const snapshotPath = `${filePath}.corrupt.${digest}`;
  const temporary = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.corrupt.${digest}.${process.pid}.${randomUUID()}.tmp`,
  );
  let tempWritten = false;
  try {
    if (await verifyMatchingRegularSnapshot(snapshotPath, rawBytes)) {
      return snapshotPath;
    }
    try {
      await fs.lstat(snapshotPath);
      // Occupied by a symlink, directory, FIFO, or non-matching file: leave untouched.
      return undefined;
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) throw error;
    }
    await writeTempFileSynced(temporary, rawBytes);
    tempWritten = true;
    const linked = await linkNonReplacing(temporary, snapshotPath);
    if (linked === "linked") {
      return snapshotPath;
    }
    if (linked === "exists") {
      return (await verifyMatchingRegularSnapshot(snapshotPath, rawBytes))
        ? snapshotPath
        : undefined;
    }
    // Fallback for filesystems without hard links: exclusive non-replacing open.
    try {
      await writeTempFileSynced(snapshotPath, rawBytes);
      return snapshotPath;
    } catch (fallbackError) {
      if (isNodeError(fallbackError, "EEXIST")) {
        return (await verifyMatchingRegularSnapshot(snapshotPath, rawBytes))
          ? snapshotPath
          : undefined;
      }
      throw fallbackError;
    }
  } catch (error) {
    assertDirectoryLock();
    if (error instanceof UnsafeDirectoryError) throw error;
    return undefined;
  } finally {
    if (tempWritten) {
      await fs.unlink(temporary).catch(() => undefined);
    }
  }
}

export type ReadRecoverableJsonResult<T> =
  | { readonly status: "missing" }
  | { readonly status: "valid"; readonly value: T }
  | {
      readonly status: "corrupt";
      readonly reason: "invalid_json" | "invalid_schema";
      readonly quarantinedPath?: string;
    };

/**
 * Reads and validates a JSON state file. On invalid UTF-8, invalid JSON, or
 * schema mismatch, writes a non-destructive content-addressed forensic snapshot
 * of the in-memory damaged bytes without modifying `filePath`.
 */
export async function readRecoverableJsonFile<T>(
  filePath: string,
  parse: (value: unknown) => T | undefined,
): Promise<ReadRecoverableJsonResult<T>> {
  let rawBytes: Buffer;
  try {
    rawBytes = await fs.readFile(filePath);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return { status: "missing" };
    throw error;
  }

  let raw: unknown;
  try {
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(rawBytes);
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof TypeError || error instanceof SyntaxError) {
      const quarantinedPath = await preserveCorruptSnapshot(filePath, rawBytes);
      return {
        status: "corrupt",
        reason: "invalid_json",
        ...(quarantinedPath ? { quarantinedPath } : {}),
      };
    }
    throw error;
  }

  const parsed = parse(raw);
  if (parsed === undefined) {
    const quarantinedPath = await preserveCorruptSnapshot(filePath, rawBytes);
    return {
      status: "corrupt",
      reason: "invalid_schema",
      ...(quarantinedPath ? { quarantinedPath } : {}),
    };
  }
  return { status: "valid", value: parsed };
}

export async function ensureDir(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true });
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

export async function readJsonFile<T>(filePath: string): Promise<T> {
  return JSON.parse(await fs.readFile(filePath, "utf8")) as T;
}

// Resolve each entry against its verified parent. Never create through an
// unchecked ancestor, even when the final file does not exist yet.
export async function checkedMemoryFilePath(
  memoryRoot: string,
  filePath: string,
  createParents = false,
): Promise<string> {
  const message = "Unsafe Memory output path";
  const relative = path.relative(memoryRoot, filePath);
  const parts = relative.split(path.sep);
  if (!relative || path.isAbsolute(relative) || parts.includes("..")) {
    throw new UnsafeDirectoryError(message);
  }
  if (createParents) await ensureDir(memoryRoot);
  // The configured root may be an alias. No link is allowed below it.
  let parent = await fs.realpath(memoryRoot);
  for (const part of parts.slice(0, -1)) {
    const next = path.join(parent, part);
    if (createParents) {
      try {
        await fs.mkdir(next);
      } catch (error) {
        if (!isNodeError(error, "EEXIST")) throw error;
      }
    }
    parent = await canonicalRealDirectory(next, message, parent);
  }
  const leaf = path.join(parent, parts.at(-1)!);
  try {
    return (await canonicalRealFile(leaf, message, parent)).path;
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return leaf;
    throw error;
  }
}

export async function writeTextFile(
  filePath: string,
  content: string,
  memoryRoot?: string,
): Promise<void> {
  if (memoryRoot !== undefined) {
    filePath = await checkedMemoryFilePath(memoryRoot, filePath, true);
  } else {
    await ensureDir(path.dirname(filePath));
  }
  assertDirectoryLock();
  const file = await fs.open(
    filePath,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_TRUNC |
      constants.O_NOFOLLOW,
  );
  try {
    await file.writeFile(content.endsWith("\n") ? content : `${content}\n`);
  } finally {
    await file.close();
  }
}

export async function* walkFiles(root: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return;
    }
    throw error;
  }
  for (const entry of entries) {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      yield* walkFiles(fullPath);
    } else if (entry.isFile()) {
      yield fullPath;
    }
  }
}
