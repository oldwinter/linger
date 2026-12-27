import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isNodeError } from "@linger/service-kit";
import {
  assertDirectoryLock,
  canonicalRealDirectory,
  canonicalRealFile,
  UnsafeDirectoryError,
} from "./filesystem-lock.js";
import { agentWorkspaceRoot } from "./paths.js";

/** Read by the Agent to version its Memory snapshot; sits outside memory/. */
export const MEMORY_REVISION_FILE = "memory.revision";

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
  await ensureDir(path.dirname(filePath));
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    assertDirectoryLock();
    await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    assertDirectoryLock();
    await fs.rename(temporary, filePath);
  } finally {
    await fs.unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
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

export async function writeJsonFile(
  filePath: string,
  value: unknown,
): Promise<void> {
  await ensureDir(path.dirname(filePath));
  assertDirectoryLock();
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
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
