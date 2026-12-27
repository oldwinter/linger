import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isNodeError, sleep } from "@linger/service-kit";
import {
  assertDirectoryLock,
  canonicalRealDirectory,
  canonicalRealFile,
  comparablePath,
  UnsafeDirectoryError,
} from "./filesystem-lock.js";
import { agentWorkspaceRoot } from "./paths.js";

/** Read by the Agent to version its Memory snapshot; sits outside memory/. */
export const MEMORY_REVISION_FILE = "memory.revision";

// Transient lock codes antivirus scanners and indexers raise on Windows during atomic replace.
const WINDOWS_RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const WINDOWS_RENAME_MAX_ATTEMPTS = 5;
const WINDOWS_RENAME_INITIAL_DELAY_MS = 20;

const ATOMIC_FILE_LOCK_STALE_MS = 30_000;
const ATOMIC_FILE_LOCK_TIMEOUT_MS = 10_000;
const ATOMIC_FILE_LOCK_INITIAL_DELAY_MS = 5;
const ATOMIC_FILE_LOCK_MAX_DELAY_MS = 50;

const atomicFileQueues = new Map<string, Promise<unknown>>();

async function withAtomicFileLock<T>(
  filePath: string,
  operation: () => Promise<T>,
): Promise<T> {
  const resolved = path.resolve(filePath);
  const queueKey = comparablePath(resolved);
  const lockDir = path.join(
    path.dirname(resolved),
    `.${path.basename(resolved)}.lock`,
  );
  const previous = atomicFileQueues.get(queueKey) ?? Promise.resolve();
  const current = previous
    .catch(() => undefined)
    .then(async () => {
      const deadline = Date.now() + ATOMIC_FILE_LOCK_TIMEOUT_MS;
      let delayMs = ATOMIC_FILE_LOCK_INITIAL_DELAY_MS;
      let acquired = false;
      while (!acquired) {
        assertDirectoryLock();
        try {
          await fs.mkdir(lockDir);
          acquired = true;
        } catch (error) {
          if (!isNodeError(error, "EEXIST")) throw error;
          const stat = await fs.stat(lockDir).catch(() => undefined);
          if (stat && Date.now() - stat.mtimeMs > ATOMIC_FILE_LOCK_STALE_MS) {
            await fs.rmdir(lockDir).catch(() => undefined);
            continue;
          }
          if (Date.now() >= deadline) {
            throw error;
          }
          await sleep(delayMs);
          delayMs = Math.min(delayMs * 2, ATOMIC_FILE_LOCK_MAX_DELAY_MS);
        }
      }
      try {
        assertDirectoryLock();
        return await operation();
      } finally {
        await fs.rmdir(lockDir).catch(() => undefined);
      }
    });
  atomicFileQueues.set(queueKey, current);
  try {
    return await current;
  } finally {
    if (atomicFileQueues.get(queueKey) === current) {
      atomicFileQueues.delete(queueKey);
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
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    assertDirectoryLock();
    await fs.writeFile(
      temporary,
      `${randomUUID()}\n${new Date().toISOString()}\n`,
      { flag: "wx", mode: 0o600 },
    );
    assertDirectoryLock();
    await fs.rename(temporary, target);
  } finally {
    await fs.unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

export async function writeAtomicJsonFile(
  filePath: string,
  value: unknown,
): Promise<void> {
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  const directory = path.dirname(filePath);
  await ensureDir(directory);
  const temporary = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let created = false;
  let renamed = false;
  try {
    assertDirectoryLock();
    const handle = await fs.open(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    created = true;
    try {
      await handle.writeFile(payload, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await withAtomicFileLock(filePath, async () => {
      await renameAtomic(temporary, filePath);
      renamed = true;
    });
  } finally {
    if (created && !renamed) {
      await fs.unlink(temporary).catch(() => undefined);
    }
  }
}

async function quarantineCorruptFileUnlocked(
  filePath: string,
): Promise<string | undefined> {
  assertDirectoryLock();
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    const quarantinePath = `${filePath}.corrupt.${Date.now()}.${randomUUID().slice(0, 8)}`;
    await renameAtomic(filePath, quarantinePath);
    return quarantinePath;
  } catch {
    return undefined;
  }
}

/**
 * Moves a corrupted regular file aside so recovery can rebuild clean state
 * without silently erasing the damaged payload. Best-effort on filesystem
 * failures so quarantine issues never block recovery.
 */
export async function quarantineCorruptFile(
  filePath: string,
): Promise<string | undefined> {
  assertDirectoryLock();
  try {
    return await withAtomicFileLock(filePath, () =>
      quarantineCorruptFileUnlocked(filePath),
    );
  } catch {
    return undefined;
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

async function readAndParseJson<T>(
  filePath: string,
  parse: (value: unknown) => T | undefined,
): Promise<
  | { readonly status: "missing" }
  | { readonly status: "valid"; readonly value: T }
  | {
      readonly status: "corrupt";
      readonly reason: "invalid_json" | "invalid_schema";
    }
> {
  let raw: unknown;
  try {
    raw = JSON.parse(await fs.readFile(filePath, "utf8")) as unknown;
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return { status: "missing" };
    if (error instanceof SyntaxError) {
      return { status: "corrupt", reason: "invalid_json" };
    }
    throw error;
  }
  const parsed = parse(raw);
  if (parsed === undefined) {
    return { status: "corrupt", reason: "invalid_schema" };
  }
  return { status: "valid", value: parsed };
}

/**
 * Reads and validates a JSON state file. On corruption or schema mismatch,
 * serializes against concurrent writers/readers on the same path, re-reads to
 * avoid quarantining a freshly published valid replacement, and quarantines
 * the damaged file only if it is still corrupt under the lock.
 */
export async function readRecoverableJsonFile<T>(
  filePath: string,
  parse: (value: unknown) => T | undefined,
): Promise<ReadRecoverableJsonResult<T>> {
  const initial = await readAndParseJson(filePath, parse);
  if (initial.status !== "corrupt") {
    return initial;
  }
  try {
    return await withAtomicFileLock(filePath, async () => {
      const rechecked = await readAndParseJson(filePath, parse);
      if (rechecked.status !== "corrupt") {
        return rechecked;
      }
      const quarantinedPath = await quarantineCorruptFileUnlocked(filePath);
      return {
        status: "corrupt",
        reason: rechecked.reason,
        ...(quarantinedPath ? { quarantinedPath } : {}),
      };
    });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return { status: "missing" };
    }
    if (
      isNodeError(error, "EACCES") ||
      isNodeError(error, "EPERM") ||
      isNodeError(error, "EROFS")
    ) {
      return { status: "corrupt", reason: initial.reason };
    }
    throw error;
  }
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
