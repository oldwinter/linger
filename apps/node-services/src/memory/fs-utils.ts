import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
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
    await renameAtomic(temporary, filePath);
    renamed = true;
  } finally {
    if (created && !renamed) {
      await fs.unlink(temporary).catch(() => undefined);
    }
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
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    const quarantinePath = `${filePath}.corrupt.${Date.now()}.${randomUUID().slice(0, 8)}`;
    await renameAtomic(filePath, quarantinePath);
    return quarantinePath;
  } catch {
    return undefined;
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
  if (!(await pathExists(root))) {
    return;
  }
  const entries = await fs.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      yield* walkFiles(fullPath);
    } else if (entry.isFile()) {
      yield fullPath;
    }
  }
}
