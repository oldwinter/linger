import { constants, type BigIntStats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isNodeError, sleep } from "@linger/service-kit";
import {
  assertDirectoryLock,
  assertNoAlternateDataStream,
  assertSingleLinkRegularFile,
  canonicalRealDirectory,
  canonicalRealFile,
  comparablePath,
  hasUnsafeAlternateDataStream,
  UnsafeDirectoryError,
} from "./filesystem-lock.js";
import {
  combineTempCleanupError,
  resolveOperationErrorWithCleanup,
  TempCleanupError,
  unlinkTempFileVerified,
} from "./fs-safe-ops.js";
import {
  createFileTooLargeError,
  MAX_COLLECTION_JSON_BYTES,
  MAX_RECOVERABLE_JSON_BYTES,
  normalizeMaxBytes,
  readHandleBounded,
  readSafeRegularFileBytes,
  resolveSafeDirectoryWithinRoot,
  resolveSafeParentForOperation,
  resolveSafeParentWithinRoot,
  sameFileIdentity,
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

export {
  ensureDir,
  moveSafeWithinRoot,
  pathExists,
  readSafeDirectoryEntries,
  removeSafeEntryTree,
  removeSafeRegularFile,
  safeDirectoryExists,
  safeRegularFileExists,
  TempCleanupError,
  walkFiles,
  type SafeFilePathOptions,
} from "./fs-safe-ops.js";

export type ReadRecoverableJsonOptions = ReadJsonFileOptions;

export interface WriteAtomicTextOptions {
  readonly rootDir?: string;
  readonly maxBytes?: number;
  readonly stagingDir?: string;
  readonly preserveDestinationPath?: boolean;
  readonly useFsWriteFile?: boolean;
  readonly errorMessage?: string;
}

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
export const WINDOWS_RENAME_MAX_ATTEMPTS = 20;
const WINDOWS_RENAME_INITIAL_DELAY_MS = 10;
const WINDOWS_RENAME_MAX_DELAY_MS = 100;
const HARDLINK_UNSUPPORTED_CODES = new Set(["EXDEV", "ENOTSUP", "ENOSYS"]);

const revisionWriteQueues = new Map<string, Promise<void>>();

/** @internal Exposed for deterministic queue cleanup assertions in tests. */
export function pendingMemoryRevisionQueueCount(): number {
  return revisionWriteQueues.size;
}

function computeWindowsRenameRetryDelayMs(attempt: number): number {
  const exponent = Math.min(Math.max(0, attempt - 1), 10);
  const cappedBase = Math.min(
    WINDOWS_RENAME_MAX_DELAY_MS,
    WINDOWS_RENAME_INITIAL_DELAY_MS * 2 ** exponent,
  );
  const half = cappedBase / 2;
  const jitter = Math.random();
  const unit = Number.isFinite(jitter) ? Math.min(1, Math.max(0, jitter)) : 0.5;
  return Math.max(1, Math.round(half + unit * half));
}

async function serializeRevisionWrite<T>(
  queueKey: string,
  operation: (waited: boolean) => Promise<T>,
): Promise<T> {
  const previous = revisionWriteQueues.get(queueKey);
  let release: () => void = () => undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  revisionWriteQueues.set(queueKey, current);
  try {
    if (previous !== undefined) {
      await previous;
    }
    return await operation(previous !== undefined);
  } finally {
    if (revisionWriteQueues.get(queueKey) === current) {
      revisionWriteQueues.delete(queueKey);
    }
    release();
  }
}

async function writeTempFileSynced(
  temporary: string,
  payload: string | Buffer,
  options?: {
    readonly expectedCanonicalDir?: string;
    readonly useFsWriteFile?: boolean;
    readonly message?: string;
  },
): Promise<BigIntStats> {
  const message = options?.message ?? UNSAFE_MEMORY_OUTPUT_MESSAGE;
  assertDirectoryLock();
  assertNoAlternateDataStream(temporary, message);
  const handle = await fs.open(
    temporary,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  let tempStat: BigIntStats | undefined;
  let closed = false;
  let completed = false;
  let primaryError: unknown;
  let cleanupError: unknown;
  try {
    tempStat = await handle.stat({ bigint: true });
    assertSingleLinkRegularFile(tempStat, message);
    if (options?.useFsWriteFile) {
      await (typeof payload === "string"
        ? fs.writeFile(handle, payload, "utf8")
        : fs.writeFile(handle, payload));
    } else if (typeof payload === "string") {
      await handle.writeFile(payload, "utf8");
    } else {
      await handle.writeFile(payload);
    }
    await handle.sync();
    await handle.close();
    closed = true;
    completed = true;
    return tempStat;
  } catch (error) {
    primaryError = error;
  } finally {
    if (!closed) {
      await handle.close().catch(() => undefined);
    }
    if (!completed) {
      try {
        await unlinkTempFileVerified({
          temporary,
          expectedCanonicalDir:
            options?.expectedCanonicalDir ?? path.dirname(temporary),
          ...(tempStat ? { expectedStat: tempStat } : {}),
          message,
        });
      } catch (error) {
        cleanupError = error;
      }
    }
  }
  throw resolveOperationErrorWithCleanup(primaryError, cleanupError);
}

async function verifyTempFileBeforePublish(
  temporary: string,
  expectedCanonicalDir: string,
  expectedStat: BigIntStats,
  message: string,
): Promise<void> {
  assertNoAlternateDataStream(temporary, message);
  const canonical = await canonicalRealFile(
    temporary,
    message,
    expectedCanonicalDir,
  );
  assertSingleLinkRegularFile(canonical.stat, message);
  if (!sameFileIdentity(expectedStat, canonical.stat)) {
    throw new UnsafeDirectoryError(`${message}: temporary file changed`);
  }
}

async function renameAtomicVerified(params: {
  readonly temporary: string;
  readonly tempCanonicalDir: string;
  readonly tempStat: BigIntStats;
  readonly destCanonicalDir: string;
  readonly destLeafName: string;
  readonly destPath?: string;
  readonly destReverify: () => Promise<void>;
  readonly message: string;
}): Promise<void> {
  let renamed = false;
  let primaryError: unknown;
  let cleanupError: unknown;
  try {
    for (let attempt = 1; ; attempt += 1) {
      assertDirectoryLock();
      await params.destReverify();
      await verifyTempFileBeforePublish(
        params.temporary,
        params.tempCanonicalDir,
        params.tempStat,
        params.message,
      );
      const verifiedDest = await verifyLeafTargetForWrite(
        params.destCanonicalDir,
        params.destLeafName,
        params.message,
      );
      assertDirectoryLock();
      try {
        await fs.rename(params.temporary, params.destPath ?? verifiedDest);
        renamed = true;
        return;
      } catch (error) {
        const code = isNodeError(error) ? error.code : undefined;
        if (
          error instanceof UnsafeDirectoryError ||
          process.platform !== "win32" ||
          !code ||
          !WINDOWS_RENAME_RETRY_CODES.has(code) ||
          attempt >= WINDOWS_RENAME_MAX_ATTEMPTS
        ) {
          throw error;
        }
        await sleep(computeWindowsRenameRetryDelayMs(attempt));
      }
    }
  } catch (error) {
    primaryError = error;
  } finally {
    if (!renamed) {
      try {
        await unlinkTempFileVerified({
          temporary: params.temporary,
          expectedCanonicalDir: params.tempCanonicalDir,
          expectedStat: params.tempStat,
          message: params.message,
        });
      } catch (error) {
        cleanupError = error;
      }
    }
  }
  if (!renamed) {
    throw resolveOperationErrorWithCleanup(primaryError, cleanupError);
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
  assertDirectoryLock();
  const workspace = agentWorkspaceRoot(dataRoot, agentId);
  const target = path.join(workspace, MEMORY_REVISION_FILE);
  const { canonicalDir } = await resolveSafeParentWithinRoot(
    dataRoot,
    target,
    true,
    UNSAFE_MEMORY_OUTPUT_MESSAGE,
  );
  const queueKey = comparablePath(
    path.join(canonicalDir, MEMORY_REVISION_FILE),
  );
  await serializeRevisionWrite(queueKey, async (waited) => {
    assertDirectoryLock();
    if (waited) {
      const rechecked = await resolveSafeParentWithinRoot(
        dataRoot,
        target,
        false,
        UNSAFE_MEMORY_OUTPUT_MESSAGE,
      );
      if (
        comparablePath(rechecked.canonicalDir) !== comparablePath(canonicalDir)
      ) {
        throw new UnsafeDirectoryError(UNSAFE_MEMORY_OUTPUT_MESSAGE);
      }
    }
    await verifyLeafTargetForWrite(
      canonicalDir,
      MEMORY_REVISION_FILE,
      UNSAFE_MEMORY_OUTPUT_MESSAGE,
    );
    const temporary = path.join(
      canonicalDir,
      `.${MEMORY_REVISION_FILE}.${process.pid}.${randomUUID()}.tmp`,
    );
    const tempStat = await writeTempFileSynced(
      temporary,
      `${randomUUID()}\n${new Date().toISOString()}\n`,
      { expectedCanonicalDir: canonicalDir },
    );
    await renameAtomicVerified({
      temporary,
      tempCanonicalDir: canonicalDir,
      tempStat,
      destCanonicalDir: canonicalDir,
      destLeafName: MEMORY_REVISION_FILE,
      destPath: target,
      destReverify: async () => {
        const rechecked = await resolveSafeParentWithinRoot(
          dataRoot,
          target,
          false,
          UNSAFE_MEMORY_OUTPUT_MESSAGE,
        );
        if (
          comparablePath(rechecked.canonicalDir) !==
          comparablePath(canonicalDir)
        ) {
          throw new UnsafeDirectoryError(UNSAFE_MEMORY_OUTPUT_MESSAGE);
        }
      },
      message: UNSAFE_MEMORY_OUTPUT_MESSAGE,
    });
  });
}

async function writeAtomicPayload(
  filePath: string,
  payload: string,
  options: WriteAtomicTextOptions,
): Promise<void> {
  const message = options.errorMessage ?? UNSAFE_MEMORY_OUTPUT_MESSAGE;
  assertDirectoryLock();
  if (options.maxBytes !== undefined) {
    const maxBytes = normalizeMaxBytes(options.maxBytes);
    if (Buffer.byteLength(payload, "utf8") > maxBytes) {
      throw createFileTooLargeError(maxBytes);
    }
  }
  const { canonicalDir, leafName } = await resolveSafeParentForOperation(
    filePath,
    {
      rootDir: options.rootDir,
      createParents: true,
      message,
    },
  );
  const stagingCanonicalDir = options.stagingDir
    ? options.rootDir
      ? await resolveSafeDirectoryWithinRoot(
          options.rootDir,
          options.stagingDir,
          true,
          message,
        )
      : await canonicalRealDirectory(options.stagingDir, message)
    : canonicalDir;
  const target = await verifyLeafTargetForWrite(
    canonicalDir,
    leafName,
    message,
  );
  const temporary = path.join(
    stagingCanonicalDir,
    `.${leafName}.${process.pid}.${randomUUID()}.tmp`,
  );
  const tempStat = await writeTempFileSynced(temporary, payload, {
    expectedCanonicalDir: stagingCanonicalDir,
    useFsWriteFile: options.useFsWriteFile,
    message,
  });
  await renameAtomicVerified({
    temporary,
    tempCanonicalDir: stagingCanonicalDir,
    tempStat,
    destCanonicalDir: canonicalDir,
    destLeafName: leafName,
    destPath: options.preserveDestinationPath ? filePath : target,
    destReverify: async () => {
      const rechecked = await resolveSafeParentForOperation(filePath, {
        rootDir: options.rootDir,
        createParents: false,
        message,
      });
      if (
        comparablePath(rechecked.canonicalDir) !== comparablePath(canonicalDir)
      ) {
        throw new UnsafeDirectoryError(message);
      }
    },
    message,
  });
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
  await writeAtomicPayload(filePath, payload, {
    ...(memoryRoot !== undefined ? { rootDir: memoryRoot } : {}),
    maxBytes,
  });
}

export async function writeAtomicTextFile(
  filePath: string,
  content: string,
  options?: WriteAtomicTextOptions,
): Promise<void> {
  await writeAtomicPayload(filePath, content, options ?? {});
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
    if (
      !stat.isFile() ||
      typeof stat.nlink !== "bigint" ||
      stat.nlink !== 1n ||
      stat.size !== BigInt(rawBytes.byteLength) ||
      !sameFileIdentity(canonical.stat, stat)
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

async function linkNonReplacing(params: {
  readonly from: string;
  readonly to: string;
  readonly filePath: string;
  readonly expectedCanonicalDir: string;
  readonly tempStat: BigIntStats;
  readonly rootDir?: string;
}): Promise<"linked" | "exists" | "unsupported"> {
  for (let attempt = 1; ; attempt += 1) {
    assertDirectoryLock();
    await assertSnapshotParentUnchanged(
      params.filePath,
      params.expectedCanonicalDir,
      params.rootDir,
    );
    await verifyTempFileBeforePublish(
      params.from,
      params.expectedCanonicalDir,
      params.tempStat,
      UNSAFE_MEMORY_OUTPUT_MESSAGE,
    );
    assertNoAlternateDataStream(params.to, UNSAFE_MEMORY_OUTPUT_MESSAGE);
    try {
      await fs.lstat(params.to, { bigint: true });
      return "exists";
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) {
        throw error;
      }
    }
    assertDirectoryLock();
    try {
      await fs.link(params.from, params.to);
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
        error instanceof UnsafeDirectoryError ||
        process.platform !== "win32" ||
        !code ||
        !WINDOWS_RENAME_RETRY_CODES.has(code) ||
        attempt >= WINDOWS_RENAME_MAX_ATTEMPTS
      ) {
        throw error;
      }
      await sleep(computeWindowsRenameRetryDelayMs(attempt));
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
  let tempStat: BigIntStats | undefined;
  let tempWritten = false;
  let result: string | undefined;
  let primaryError: UnsafeDirectoryError | TempCleanupError | undefined;
  let caughtError: unknown;
  let deferredCleanupError: Error | undefined;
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
      await fs.lstat(snapshotPath, { bigint: true });
      // Occupied by a symlink, directory, FIFO, or non-matching file: leave untouched.
      return undefined;
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) throw error;
    }
    tempStat = await writeTempFileSynced(temporary, rawBytes, {
      expectedCanonicalDir,
    });
    tempWritten = true;
    const linked = await linkNonReplacing({
      from: temporary,
      to: snapshotPath,
      filePath,
      expectedCanonicalDir,
      tempStat,
      rootDir,
    });
    if (linked === "linked") {
      tempWritten = false;
      await unlinkTempFileVerified({
        temporary,
        expectedCanonicalDir,
        expectedStat: tempStat,
        message: UNSAFE_MEMORY_OUTPUT_MESSAGE,
      });
      result = snapshotPath;
    } else if (linked === "exists") {
      tempWritten = false;
      await unlinkTempFileVerified({
        temporary,
        expectedCanonicalDir,
        expectedStat: tempStat,
        message: UNSAFE_MEMORY_OUTPUT_MESSAGE,
      });
      result = (await verifyMatchingRegularSnapshot(
        snapshotPath,
        rawBytes,
        expectedCanonicalDir,
      ))
        ? snapshotPath
        : undefined;
    } else {
      // Fallback for filesystems without hard links: clean up unused temp file first.
      tempWritten = false;
      await unlinkTempFileVerified({
        temporary,
        expectedCanonicalDir,
        expectedStat: tempStat,
        message: UNSAFE_MEMORY_OUTPUT_MESSAGE,
      });
      await assertSnapshotParentUnchanged(
        filePath,
        expectedCanonicalDir,
        rootDir,
      );
      try {
        await writeTempFileSynced(snapshotPath, rawBytes, {
          expectedCanonicalDir,
        });
        result = snapshotPath;
      } catch (fallbackError) {
        if (isNodeError(fallbackError, "EEXIST")) {
          result = (await verifyMatchingRegularSnapshot(
            snapshotPath,
            rawBytes,
            expectedCanonicalDir,
          ))
            ? snapshotPath
            : undefined;
        } else {
          throw fallbackError;
        }
      }
    }
  } catch (error) {
    assertDirectoryLock();
    caughtError = error;
    if (
      error instanceof UnsafeDirectoryError ||
      error instanceof TempCleanupError
    ) {
      primaryError = error;
    } else {
      result = undefined;
    }
  } finally {
    if (tempWritten) {
      try {
        await unlinkTempFileVerified({
          temporary,
          expectedCanonicalDir,
          ...(tempStat ? { expectedStat: tempStat } : {}),
          message: UNSAFE_MEMORY_OUTPUT_MESSAGE,
        });
      } catch (error) {
        deferredCleanupError =
          caughtError !== undefined && error instanceof TempCleanupError
            ? combineTempCleanupError(caughtError, error)
            : error instanceof Error
              ? error
              : new Error(String(error));
      }
    }
  }
  if (primaryError !== undefined) throw primaryError;
  if (deferredCleanupError !== undefined) throw deferredCleanupError;
  return result;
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

export async function readSafeTextFile(
  filePath: string,
  options?: ReadJsonFileOptions,
): Promise<string> {
  const { bytes } = await readSafeRegularFileBytes(filePath, options);
  return bytes.toString("utf8");
}

export async function readSafeTextFileWithStat(
  filePath: string,
  options?: ReadJsonFileOptions,
): Promise<{
  readonly text: string;
  readonly stat: BigIntStats;
  readonly canonicalDir: string;
  readonly leafName: string;
}> {
  const { bytes, stat, canonicalDir, leafName } =
    await readSafeRegularFileBytes(filePath, options);
  return { text: bytes.toString("utf8"), stat, canonicalDir, leafName };
}

export async function writeExclusiveTextFile(
  filePath: string,
  content: string,
  options?: {
    readonly rootDir?: string;
    readonly createParents?: boolean;
    readonly errorMessage?: string;
  },
): Promise<boolean> {
  const message = options?.errorMessage ?? UNSAFE_MEMORY_OUTPUT_MESSAGE;
  const { canonicalDir, leafName } = await resolveSafeParentForOperation(
    filePath,
    {
      rootDir: options?.rootDir,
      createParents: options?.createParents ?? true,
      message,
    },
  );
  if (
    !leafName ||
    leafName === "." ||
    leafName === ".." ||
    leafName.includes(":")
  ) {
    throw new UnsafeDirectoryError(message);
  }
  const leaf = path.join(canonicalDir, leafName);
  try {
    await writeTempFileSynced(leaf, content, {
      expectedCanonicalDir: canonicalDir,
      message,
    });
    return true;
  } catch (error) {
    if (isNodeError(error, "EEXIST")) return false;
    throw error;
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
  return resolveSafeDirectoryWithinRoot(
    memoryRoot,
    directory,
    true,
    UNSAFE_MEMORY_OUTPUT_MESSAGE,
  );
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
    assertSingleLinkRegularFile(stat, UNSAFE_MEMORY_OUTPUT_MESSAGE);
    await file.truncate(0);
    await file.writeFile(content.endsWith("\n") ? content : `${content}\n`);
  } finally {
    await file.close();
  }
}
