import { constants, type BigIntStats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isNodeError, sleep } from "@linger/service-kit";
import {
  assertDirectoryLock,
  assertNoAlternateDataStream,
  assertNotHardlinkedRegularFile,
  canonicalRealDirectory,
  canonicalRealFile,
  comparablePath,
  hasFileIdentity,
  hasUnsafeAlternateDataStream,
  UnsafeDirectoryError,
} from "./filesystem-lock.js";
import {
  createFileTooLargeError,
  ensureSubdirectories,
  MAX_COLLECTION_JSON_BYTES,
  MAX_RECOVERABLE_JSON_BYTES,
  normalizeMaxBytes,
  readHandleBounded,
  readSafeRegularFileBytes,
  resolveSafeParentForOperation,
  resolveSafeParentWithinRoot,
  UNSAFE_MEMORY_OUTPUT_MESSAGE,
  UNSAFE_MEMORY_READ_MESSAGE,
  verifyLeafTargetForWrite,
  type ReadJsonFileOptions,
  type SafeReadResult,
  type WriteAtomicJsonOptions,
} from "./fs-safe-paths.js";
import { agentWorkspaceRoot } from "./paths.js";

export {
  MAX_COLLECTION_JSON_BYTES,
  MAX_RECOVERABLE_JSON_BYTES,
  type ReadJsonFileOptions,
  type WriteAtomicJsonOptions,
};

export type ReadRecoverableJsonOptions = ReadJsonFileOptions;

/** Unified confinement and size-cap options for multi-session collection.json files. */
export function collectionJsonOptions(memoryRoot: string): {
  readonly rootDir: string;
  readonly maxBytes: number;
} {
  return { rootDir: memoryRoot, maxBytes: MAX_COLLECTION_JSON_BYTES };
}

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
  assertNoAlternateDataStream(temporary, UNSAFE_MEMORY_OUTPUT_MESSAGE);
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
  assertNoAlternateDataStream(dataRoot, UNSAFE_MEMORY_OUTPUT_MESSAGE);
  const workspace = agentWorkspaceRoot(dataRoot, agentId);
  const target = path.join(workspace, MEMORY_REVISION_FILE);
  const { canonicalDir } = await resolveSafeParentWithinRoot(
    dataRoot,
    target,
    true,
    UNSAFE_MEMORY_OUTPUT_MESSAGE,
  );
  await verifyLeafTargetForWrite(
    canonicalDir,
    MEMORY_REVISION_FILE,
    UNSAFE_MEMORY_OUTPUT_MESSAGE,
  );
  const temporary = path.join(
    canonicalDir,
    `.${MEMORY_REVISION_FILE}.${process.pid}.${randomUUID()}.tmp`,
  );
  await writeTempFileSynced(
    temporary,
    `${randomUUID()}\n${new Date().toISOString()}\n`,
  );
  let renamed = false;
  try {
    await verifyLeafTargetForWrite(
      canonicalDir,
      MEMORY_REVISION_FILE,
      UNSAFE_MEMORY_OUTPUT_MESSAGE,
    );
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
  rootOrOptions?: string | WriteAtomicJsonOptions,
): Promise<void> {
  const memoryRoot =
    typeof rootOrOptions === "string" ? rootOrOptions : rootOrOptions?.rootDir;
  const maxBytes = normalizeMaxBytes(
    typeof rootOrOptions === "string" ? undefined : rootOrOptions?.maxBytes,
  );
  assertDirectoryLock();
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(payload, "utf8") > maxBytes) {
    throw createFileTooLargeError(maxBytes);
  }
  const { canonicalDir, leafName } = await resolveSafeParentForOperation(
    filePath,
    {
      rootDir: memoryRoot,
      createParents: true,
      message: UNSAFE_MEMORY_OUTPUT_MESSAGE,
    },
  );
  const target = await verifyLeafTargetForWrite(
    canonicalDir,
    leafName,
    UNSAFE_MEMORY_OUTPUT_MESSAGE,
  );
  const temporary = path.join(
    canonicalDir,
    `.${leafName}.${process.pid}.${randomUUID()}.tmp`,
  );
  await writeTempFileSynced(temporary, payload);
  let renamed = false;
  try {
    await verifyLeafTargetForWrite(
      canonicalDir,
      leafName,
      UNSAFE_MEMORY_OUTPUT_MESSAGE,
    );
    await renameAtomic(temporary, target);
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
  canonicalDir: string,
): Promise<boolean> {
  if (hasUnsafeAlternateDataStream(snapshotPath)) {
    return false;
  }
  // Check lstat first so Windows (where O_NOFOLLOW is unavailable) never opens a symlink.
  let linkStat: BigIntStats;
  try {
    linkStat = await fs.lstat(snapshotPath, { bigint: true });
    if (
      !linkStat.isFile() ||
      linkStat.isSymbolicLink() ||
      typeof linkStat.nlink !== "bigint" ||
      linkStat.nlink !== 1n ||
      linkStat.size !== BigInt(rawBytes.byteLength)
    ) {
      return false;
    }
  } catch {
    return false;
  }
  let canonical: { readonly path: string; readonly stat: BigIntStats };
  try {
    canonical = await canonicalRealFile(
      snapshotPath,
      UNSAFE_MEMORY_READ_MESSAGE,
      canonicalDir,
    );
  } catch {
    return false;
  }
  let handle: FileHandle;
  try {
    handle = await fs.open(
      canonical.path,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return false;
  }
  try {
    const stat = await handle.stat({ bigint: true });
    const preHasId = hasFileIdentity(canonical.stat);
    const openHasId = hasFileIdentity(stat);
    if (
      !stat.isFile() ||
      typeof stat.nlink !== "bigint" ||
      stat.nlink !== 1n ||
      stat.size !== BigInt(rawBytes.byteLength) ||
      preHasId !== openHasId ||
      (preHasId &&
        openHasId &&
        (stat.dev !== canonical.stat.dev || stat.ino !== canonical.stat.ino))
    ) {
      return false;
    }
    const existing = await readHandleBounded(
      handle,
      rawBytes.byteLength,
      stat.size,
    );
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

async function assertSnapshotParentUnchanged(
  filePath: string,
  expectedCanonicalDir: string,
  rootDir?: string,
): Promise<void> {
  const { canonicalDir } = await resolveSafeParentForOperation(filePath, {
    rootDir,
    createParents: false,
    message: UNSAFE_MEMORY_OUTPUT_MESSAGE,
  });
  if (comparablePath(canonicalDir) !== comparablePath(expectedCanonicalDir)) {
    throw new UnsafeDirectoryError(UNSAFE_MEMORY_OUTPUT_MESSAGE);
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
  expectedCanonicalDir: string,
  rootDir?: string,
): Promise<string | undefined> {
  assertDirectoryLock();
  assertNoAlternateDataStream(filePath, UNSAFE_MEMORY_OUTPUT_MESSAGE);
  assertNoAlternateDataStream(
    expectedCanonicalDir,
    UNSAFE_MEMORY_OUTPUT_MESSAGE,
  );
  await assertSnapshotParentUnchanged(filePath, expectedCanonicalDir, rootDir);
  const digest = createHash("sha256")
    .update(rawBytes)
    .digest("hex")
    .slice(0, 16);
  const resolvedFile = path.resolve(filePath);
  assertNoAlternateDataStream(resolvedFile, UNSAFE_MEMORY_OUTPUT_MESSAGE);
  const leafName = path.basename(resolvedFile);
  if (
    !leafName ||
    leafName === "." ||
    leafName === ".." ||
    leafName.includes(":")
  ) {
    throw new UnsafeDirectoryError(UNSAFE_MEMORY_OUTPUT_MESSAGE);
  }
  const snapshotPath = path.join(
    path.dirname(resolvedFile),
    `${leafName}.corrupt.${digest}`,
  );
  const temporary = path.join(
    expectedCanonicalDir,
    `.${leafName}.corrupt.${digest}.${process.pid}.${randomUUID()}.tmp`,
  );
  let tempWritten = false;
  try {
    if (
      await verifyMatchingRegularSnapshot(
        snapshotPath,
        rawBytes,
        expectedCanonicalDir,
      )
    ) {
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
    await assertSnapshotParentUnchanged(
      filePath,
      expectedCanonicalDir,
      rootDir,
    );
    const linked = await linkNonReplacing(temporary, snapshotPath);
    if (linked === "linked") {
      return snapshotPath;
    }
    if (linked === "exists") {
      return (await verifyMatchingRegularSnapshot(
        snapshotPath,
        rawBytes,
        expectedCanonicalDir,
      ))
        ? snapshotPath
        : undefined;
    }
    // Fallback for filesystems without hard links: exclusive non-replacing open.
    await assertSnapshotParentUnchanged(
      filePath,
      expectedCanonicalDir,
      rootDir,
    );
    try {
      await writeTempFileSynced(snapshotPath, rawBytes);
      return snapshotPath;
    } catch (fallbackError) {
      if (isNodeError(fallbackError, "EEXIST")) {
        return (await verifyMatchingRegularSnapshot(
          snapshotPath,
          rawBytes,
          expectedCanonicalDir,
        ))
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
  options?: ReadRecoverableJsonOptions,
): Promise<ReadRecoverableJsonResult<T>> {
  let readResult: SafeReadResult;
  try {
    readResult = await readSafeRegularFileBytes(filePath, options);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return { status: "missing" };
    throw error;
  }

  let raw: unknown;
  try {
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(readResult.bytes);
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof TypeError || error instanceof SyntaxError) {
      const quarantinedPath = await preserveCorruptSnapshot(
        filePath,
        readResult.bytes,
        readResult.canonicalDir,
        options?.rootDir,
      );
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
    const quarantinedPath = await preserveCorruptSnapshot(
      filePath,
      readResult.bytes,
      readResult.canonicalDir,
      options?.rootDir,
    );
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

export async function readJsonFile<T>(
  filePath: string,
  options?: ReadJsonFileOptions,
): Promise<T> {
  const { bytes } = await readSafeRegularFileBytes(filePath, options);
  return JSON.parse(bytes.toString("utf8")) as T;
}

/**
 * Ensures `directory` exists inside `memoryRoot` without traversing or creating
 * through any symbolic link below `memoryRoot`, returning its canonical path.
 */
export async function ensureSafeMemoryDirectory(
  memoryRoot: string,
  directory: string,
): Promise<string> {
  const message = UNSAFE_MEMORY_OUTPUT_MESSAGE;
  if (memoryRoot.trim() === "" || directory.trim() === "") {
    throw new UnsafeDirectoryError(message);
  }
  assertNoAlternateDataStream(memoryRoot, message);
  assertNoAlternateDataStream(directory, message);
  const resolvedRoot = path.resolve(memoryRoot);
  const resolvedDir = path.resolve(directory);
  assertNoAlternateDataStream(resolvedRoot, message);
  assertNoAlternateDataStream(resolvedDir, message);
  const relative = path.relative(resolvedRoot, resolvedDir);
  if (path.isAbsolute(relative)) {
    throw new UnsafeDirectoryError(message);
  }
  const parts =
    relative === "" || relative === "." ? [] : relative.split(path.sep);
  if (
    parts.some(
      (part) => !part || part === "." || part === ".." || part.includes(":"),
    )
  ) {
    throw new UnsafeDirectoryError(message);
  }
  await ensureDir(memoryRoot);
  const rootParent = await fs.realpath(memoryRoot);
  assertNoAlternateDataStream(rootParent, message);
  const rootStat = await fs.lstat(rootParent, { bigint: true });
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new UnsafeDirectoryError(message);
  }
  return ensureSubdirectories(rootParent, parts, true, message);
}

// Resolve each entry against its verified parent. Never create through an
// unchecked ancestor, even when the final file does not exist yet.
export async function checkedMemoryFilePath(
  memoryRoot: string,
  filePath: string,
  createParents = false,
): Promise<string> {
  const message = UNSAFE_MEMORY_OUTPUT_MESSAGE;
  const { canonicalDir, leafName } = await resolveSafeParentWithinRoot(
    memoryRoot,
    filePath,
    createParents,
    message,
  );
  const leaf = path.join(canonicalDir, leafName);
  try {
    return (await canonicalRealFile(leaf, message, canonicalDir)).path;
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
  const { canonicalDir, leafName } = await resolveSafeParentForOperation(
    filePath,
    {
      rootDir: memoryRoot,
      createParents: true,
      message: UNSAFE_MEMORY_OUTPUT_MESSAGE,
    },
  );
  const target = await verifyLeafTargetForWrite(
    canonicalDir,
    leafName,
    UNSAFE_MEMORY_OUTPUT_MESSAGE,
  );
  assertDirectoryLock();
  let file: FileHandle;
  try {
    // Omit O_TRUNC until fstat proves the handle is a non-hardlinked regular
    // file so a TOCTOU hardlink swap cannot truncate an outside target.
    file = await fs.open(
      target,
      constants.O_WRONLY |
        constants.O_CREAT |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if (isNodeError(error, "ELOOP") || isNodeError(error, "ENXIO")) {
      throw new UnsafeDirectoryError(UNSAFE_MEMORY_OUTPUT_MESSAGE);
    }
    throw error;
  }
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile()) {
      throw new UnsafeDirectoryError(UNSAFE_MEMORY_OUTPUT_MESSAGE);
    }
    assertNotHardlinkedRegularFile(stat, UNSAFE_MEMORY_OUTPUT_MESSAGE);
    await file.truncate(0);
    await file.writeFile(content.endsWith("\n") ? content : `${content}\n`);
  } finally {
    await file.close();
  }
}

async function* walkVerifiedDirectory(
  canonicalDir: string,
  displayDir: string,
): AsyncGenerator<string> {
  let entries;
  try {
    entries = await fs.readdir(displayDir, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return;
    }
    throw error;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(displayDir, entry.name);
    if (entry.isDirectory()) {
      let nextCanonical: string;
      try {
        nextCanonical = await canonicalRealDirectory(
          path.join(canonicalDir, entry.name),
          UNSAFE_MEMORY_READ_MESSAGE,
          canonicalDir,
        );
      } catch (error) {
        if (isNodeError(error, "ENOENT")) {
          continue;
        }
        throw error;
      }
      yield* walkVerifiedDirectory(nextCanonical, fullPath);
    } else if (entry.isFile()) {
      try {
        await canonicalRealFile(
          path.join(canonicalDir, entry.name),
          UNSAFE_MEMORY_READ_MESSAGE,
          canonicalDir,
        );
      } catch (error) {
        if (isNodeError(error, "ENOENT")) {
          continue;
        }
        throw error;
      }
      yield fullPath;
    }
  }
}

export async function* walkFiles(root: string): AsyncGenerator<string> {
  let verifiedRoot: string;
  try {
    verifiedRoot = await canonicalRealDirectory(
      root,
      UNSAFE_MEMORY_READ_MESSAGE,
    );
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return;
    }
    throw error;
  }
  yield* walkVerifiedDirectory(verifiedRoot, root);
}
