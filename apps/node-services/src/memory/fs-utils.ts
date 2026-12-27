import { constants, type BigIntStats, type Stats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import { isNodeError, isRecord, sleep } from "@linger/service-kit";
import {
  assertDirectoryLock,
  canonicalRealDirectory,
  canonicalRealFile,
  comparablePath,
  hasFileIdentity,
  UnsafeDirectoryError,
} from "./filesystem-lock.js";
import { agentWorkspaceRoot } from "./paths.js";
import { memoryLogger } from "./run-telemetry.js";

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
const ATOMIC_FILE_LOCK_CORRUPT_GRACE_MS = 1_000;
const ATOMIC_FILE_RECLAIM_GUARD_STALE_MS = 5_000;
const ATOMIC_FILE_LOCK_RELEASE_TIMEOUT_MS = 5_000;

export class AtomicFileLockLostError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AtomicFileLockLostError";
  }
}

export class AtomicFileLockTimeoutError extends Error {
  readonly code = "ETIMEDOUT";

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AtomicFileLockTimeoutError";
  }
}

export interface AtomicFileLockPayload {
  readonly token: string;
  readonly pid: number;
  readonly hostname: string;
  readonly acquiredAtMs: number;
  readonly updatedAtMs: number;
}

export interface AtomicFileLockHandle {
  readonly lockPath: string;
  readonly token: string;
  assertOwned(): Promise<void>;
}

export interface AtomicFileLockOptions {
  readonly staleMs?: number;
  readonly timeoutMs?: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly corruptGraceMs?: number;
  readonly bypassProcessQueue?: boolean;
  readonly hostname?: string;
  readonly pid?: number;
  readonly now?: () => number;
  readonly monotonicNow?: () => number;
  readonly isPidAlive?: (pid: number) => boolean;
}

interface ResolvedLockOptions {
  readonly staleMs: number;
  readonly timeoutMs: number;
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
  readonly corruptGraceMs: number;
  readonly bypassProcessQueue: boolean;
  readonly hostname: string;
  readonly pid: number;
  readonly now: () => number;
  readonly monotonicNow: () => number;
  readonly isPidAlive: (pid: number) => boolean;
}

interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

type LockFileInspection =
  | { readonly kind: "missing" }
  | {
      readonly kind: "present";
      readonly stat: BigIntStats;
      readonly payload?: AtomicFileLockPayload;
    }
  | { readonly kind: "transient"; readonly error: NodeJS.ErrnoException };

const atomicFileQueues = new Map<string, Promise<unknown>>();

export function atomicFileLockPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  return path.join(path.dirname(resolved), `.${path.basename(resolved)}.lock`);
}

export function isLocalProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists under another user; only ESRCH proves it is dead.
    return !isNodeError(error, "ESRCH");
  }
}

function resolveLockOptions(
  options?: AtomicFileLockOptions,
): ResolvedLockOptions {
  return {
    staleMs: options?.staleMs ?? ATOMIC_FILE_LOCK_STALE_MS,
    timeoutMs: options?.timeoutMs ?? ATOMIC_FILE_LOCK_TIMEOUT_MS,
    initialDelayMs:
      options?.initialDelayMs ?? ATOMIC_FILE_LOCK_INITIAL_DELAY_MS,
    maxDelayMs: options?.maxDelayMs ?? ATOMIC_FILE_LOCK_MAX_DELAY_MS,
    corruptGraceMs:
      options?.corruptGraceMs ?? ATOMIC_FILE_LOCK_CORRUPT_GRACE_MS,
    bypassProcessQueue: options?.bypassProcessQueue ?? false,
    hostname: options?.hostname ?? os.hostname(),
    pid: options?.pid ?? process.pid,
    now: options?.now ?? Date.now,
    monotonicNow: options?.monotonicNow ?? (() => performance.now()),
    isPidAlive: options?.isPidAlive ?? isLocalProcessAlive,
  };
}

function isWindowsTransientLockError(
  error: unknown,
): error is NodeJS.ErrnoException {
  if (process.platform !== "win32" || !isNodeError(error)) {
    return false;
  }
  return (
    typeof error.code === "string" && WINDOWS_RENAME_RETRY_CODES.has(error.code)
  );
}

function parseAtomicFileLockPayload(
  raw: string,
): AtomicFileLockPayload | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.token !== "string" ||
    parsed.token.length === 0 ||
    typeof parsed.pid !== "number" ||
    !Number.isSafeInteger(parsed.pid) ||
    parsed.pid <= 0 ||
    typeof parsed.hostname !== "string" ||
    parsed.hostname.length === 0 ||
    typeof parsed.acquiredAtMs !== "number" ||
    !Number.isFinite(parsed.acquiredAtMs) ||
    typeof parsed.updatedAtMs !== "number" ||
    !Number.isFinite(parsed.updatedAtMs)
  ) {
    return undefined;
  }
  return {
    token: parsed.token,
    pid: parsed.pid,
    hostname: parsed.hostname,
    acquiredAtMs: parsed.acquiredAtMs,
    updatedAtMs: parsed.updatedAtMs,
  };
}

async function readLockFile(lockPath: string): Promise<LockFileInspection> {
  let stat: BigIntStats;
  try {
    stat = await fs.lstat(lockPath, { bigint: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return { kind: "missing" };
    }
    if (isWindowsTransientLockError(error)) {
      return { kind: "transient", error };
    }
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new UnsafeDirectoryError(`Unsafe atomic file lock path: ${lockPath}`);
  }
  if (stat.isDirectory()) {
    throw Object.assign(
      new Error(`EISDIR: illegal operation on a directory, open '${lockPath}'`),
      { code: "EISDIR", path: lockPath },
    );
  }
  if (!stat.isFile()) {
    throw Object.assign(
      new Error(`EINVAL: unsupported atomic file lock entry '${lockPath}'`),
      { code: "EINVAL", path: lockPath },
    );
  }
  let raw: string;
  try {
    raw = await fs.readFile(lockPath, "utf8");
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return { kind: "missing" };
    }
    if (isWindowsTransientLockError(error)) {
      return { kind: "transient", error };
    }
    throw error;
  }
  return {
    kind: "present",
    stat,
    payload: parseAtomicFileLockPayload(raw),
  };
}

function isLockReclaimable(
  info: Extract<LockFileInspection, { readonly kind: "present" }>,
  nowMs: number,
  options: ResolvedLockOptions,
  staleThresholdMs = options.staleMs,
): boolean {
  if (!info.payload) {
    return nowMs - Number(info.stat.mtimeMs) >= options.corruptGraceMs;
  }
  if (nowMs - info.payload.updatedAtMs >= staleThresholdMs) {
    return true;
  }
  return (
    info.payload.hostname === options.hostname &&
    !options.isPidAlive(info.payload.pid)
  );
}

function isSameOwnedLock(
  info: Extract<LockFileInspection, { readonly kind: "present" }>,
  token: string,
  identity: FileIdentity | undefined,
): boolean {
  if (!info.payload || info.payload.token !== token) {
    return false;
  }
  if (
    identity &&
    hasFileIdentity(info.stat) &&
    (info.stat.dev !== identity.dev || info.stat.ino !== identity.ino)
  ) {
    return false;
  }
  return true;
}

async function cleanupAbortedLockFile(
  lockPath: string,
  token: string,
  identity: FileIdentity | undefined,
): Promise<void> {
  try {
    const info = await readLockFile(lockPath);
    if (info.kind !== "present") {
      return;
    }
    if (info.payload && info.payload.token !== token) {
      return;
    }
    if (
      identity &&
      hasFileIdentity(info.stat) &&
      (info.stat.dev !== identity.dev || info.stat.ino !== identity.ino)
    ) {
      return;
    }
    await fs.unlink(lockPath);
  } catch {
    // Best-effort cleanup of an uncommitted lockfile.
  }
}

async function createLockFileExclusive(
  lockPath: string,
  payload: AtomicFileLockPayload,
  syncFile: boolean,
): Promise<FileIdentity | undefined> {
  const serialized = `${JSON.stringify(payload)}\n`;
  const handle: FileHandle = await fs.open(
    lockPath,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  let identity: FileIdentity | undefined;
  try {
    try {
      const stat = await handle.stat({ bigint: true });
      if (hasFileIdentity(stat)) {
        identity = { dev: stat.dev, ino: stat.ino };
      }
    } catch {
      // Optional identity optimization; ownership is always verified by token.
    }
    await handle.writeFile(serialized, "utf8");
    if (syncFile) {
      await handle.sync();
    }
  } catch (writeError) {
    await handle.close().catch(() => undefined);
    await cleanupAbortedLockFile(lockPath, payload.token, identity);
    throw writeError;
  }
  try {
    await handle.close();
  } catch (closeError) {
    await cleanupAbortedLockFile(lockPath, payload.token, identity);
    throw closeError;
  }
  return identity;
}

async function unlinkWithWindowsRetry(
  targetPath: string,
  deadlineMs: number,
  options: ResolvedLockOptions,
): Promise<void> {
  let delayMs = options.initialDelayMs;
  for (;;) {
    try {
      await fs.unlink(targetPath);
      return;
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        return;
      }
      if (!isWindowsTransientLockError(error)) {
        throw error;
      }
      const remainingMs = deadlineMs - options.monotonicNow();
      if (remainingMs <= 0) {
        throw new AtomicFileLockTimeoutError(
          `Timed out removing atomic file lock ${targetPath}`,
          { cause: error },
        );
      }
      await sleep(Math.min(delayMs, remainingMs));
      delayMs = Math.min(delayMs * 2, options.maxDelayMs);
    }
  }
}

async function releaseGuardFile(
  guardPath: string,
  token: string,
  identity: FileIdentity | undefined,
  deadlineMs: number,
  options: ResolvedLockOptions,
): Promise<void> {
  let delayMs = options.initialDelayMs;
  for (;;) {
    const info = await readLockFile(guardPath);
    if (info.kind === "missing") {
      return;
    }
    if (info.kind === "transient") {
      const remainingMs = deadlineMs - options.monotonicNow();
      if (remainingMs <= 0) {
        throw new AtomicFileLockTimeoutError(
          `Timed out verifying atomic file lock guard ${guardPath}`,
          { cause: info.error },
        );
      }
      await sleep(Math.min(delayMs, remainingMs));
      delayMs = Math.min(delayMs * 2, options.maxDelayMs);
      continue;
    }
    if (!isSameOwnedLock(info, token, identity)) {
      return;
    }
    await unlinkWithWindowsRetry(guardPath, deadlineMs, options);
    return;
  }
}

async function withReclaimGuard<T>(
  lockPath: string,
  deadlineMs: number,
  options: ResolvedLockOptions,
  operation: () => Promise<T>,
): Promise<T> {
  const guardPath = `${lockPath}.reclaim.lock`;
  const guardStaleMs = Math.min(
    options.staleMs,
    ATOMIC_FILE_RECLAIM_GUARD_STALE_MS,
  );
  let delayMs = options.initialDelayMs;
  let lastError: unknown;

  for (;;) {
    const nowMs = options.now();
    const guardPayload: AtomicFileLockPayload = {
      token: randomUUID(),
      pid: options.pid,
      hostname: options.hostname,
      acquiredAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    let guardIdentity: FileIdentity | undefined;
    let acquired = false;
    try {
      guardIdentity = await createLockFileExclusive(
        guardPath,
        guardPayload,
        false,
      );
      acquired = true;
    } catch (error) {
      if (!isNodeError(error, "EEXIST")) {
        throw error;
      }
      lastError = error;
    }

    if (acquired) {
      const releaseGuard = () =>
        releaseGuardFile(
          guardPath,
          guardPayload.token,
          guardIdentity,
          options.monotonicNow() +
            Math.min(
              Math.max(options.timeoutMs, 500),
              ATOMIC_FILE_LOCK_RELEASE_TIMEOUT_MS,
            ),
          options,
        );
      let result: T;
      try {
        result = await operation();
      } catch (primaryError) {
        try {
          await releaseGuard();
        } catch (releaseError) {
          memoryLogger().log("warn", "memory.atomic_file_lock_release_failed", {
            lock_file: path.basename(guardPath),
            error:
              releaseError instanceof Error
                ? releaseError.message
                : String(releaseError),
            primary_error:
              primaryError instanceof Error
                ? primaryError.message
                : String(primaryError),
          });
        }
        throw primaryError;
      }
      await releaseGuard();
      return result;
    }

    const info = await readLockFile(guardPath);
    if (info.kind === "transient") {
      lastError = info.error;
    } else if (
      info.kind === "present" &&
      isLockReclaimable(info, options.now(), options, guardStaleMs)
    ) {
      const stalePath = `${guardPath}.stale.${options.pid}.${randomUUID().slice(0, 8)}`;
      try {
        await fs.rename(guardPath, stalePath);
        try {
          const reclaimed = await readLockFile(stalePath);
          if (
            reclaimed.kind === "present" &&
            !isLockReclaimable(reclaimed, options.now(), options, guardStaleMs)
          ) {
            // Restore only if the slot is still empty (never overwrite a newer guard).
            await fs.link(stalePath, guardPath).catch(() => undefined);
          }
        } finally {
          await fs.unlink(stalePath).catch(() => undefined);
        }
      } catch (error) {
        if (
          !isNodeError(error, "ENOENT") &&
          !isWindowsTransientLockError(error)
        ) {
          throw error;
        }
        lastError = error;
      }
    }

    const remainingMs = deadlineMs - options.monotonicNow();
    if (remainingMs <= 0) {
      throw new AtomicFileLockTimeoutError(
        `Timed out acquiring atomic file lock guard ${guardPath}`,
        { cause: lastError },
      );
    }
    await sleep(Math.min(delayMs, remainingMs));
    delayMs = Math.min(delayMs * 2, options.maxDelayMs);
  }
}

async function tryReclaimAndAcquireLock(
  lockPath: string,
  deadlineMs: number,
  options: ResolvedLockOptions,
): Promise<
  | {
      readonly acquired: true;
      readonly payload: AtomicFileLockPayload;
      readonly identity: FileIdentity | undefined;
    }
  | { readonly acquired: false; readonly lastError?: unknown }
> {
  return withReclaimGuard(lockPath, deadlineMs, options, async () => {
    const rechecked = await readLockFile(lockPath);
    if (rechecked.kind === "transient") {
      return { acquired: false, lastError: rechecked.error };
    }
    if (rechecked.kind === "present") {
      if (!isLockReclaimable(rechecked, options.now(), options)) {
        return { acquired: false };
      }
      await unlinkWithWindowsRetry(lockPath, deadlineMs, options);
    }
    const nowMs = options.now();
    const payload: AtomicFileLockPayload = {
      token: randomUUID(),
      pid: options.pid,
      hostname: options.hostname,
      acquiredAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    try {
      const identity = await createLockFileExclusive(lockPath, payload, true);
      return { acquired: true, payload, identity };
    } catch (error) {
      if (isNodeError(error, "EEXIST")) {
        return { acquired: false, lastError: error };
      }
      throw error;
    }
  });
}

async function acquireAtomicFileLock(
  lockPath: string,
  options: ResolvedLockOptions,
): Promise<{
  readonly payload: AtomicFileLockPayload;
  readonly identity: FileIdentity | undefined;
}> {
  const deadlineMs = options.monotonicNow() + options.timeoutMs;
  let delayMs = options.initialDelayMs;
  let lastError: unknown;

  for (;;) {
    assertDirectoryLock();
    const nowMs = options.now();
    const payload: AtomicFileLockPayload = {
      token: randomUUID(),
      pid: options.pid,
      hostname: options.hostname,
      acquiredAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    try {
      const identity = await createLockFileExclusive(lockPath, payload, true);
      return { payload, identity };
    } catch (error) {
      // Only EEXIST indicates lock contention; surface permission, directory, and I/O failures immediately.
      if (!isNodeError(error, "EEXIST")) {
        throw error;
      }
      lastError = error;
    }

    const info = await readLockFile(lockPath);
    if (info.kind === "transient") {
      lastError = info.error;
    } else if (
      info.kind === "present" &&
      isLockReclaimable(info, options.now(), options)
    ) {
      const reclaimed = await tryReclaimAndAcquireLock(
        lockPath,
        deadlineMs,
        options,
      );
      if (reclaimed.acquired) {
        return { payload: reclaimed.payload, identity: reclaimed.identity };
      }
      if (reclaimed.lastError !== undefined) {
        lastError = reclaimed.lastError;
      }
    }

    const remainingMs = deadlineMs - options.monotonicNow();
    if (remainingMs <= 0) {
      throw new AtomicFileLockTimeoutError(
        `Timed out acquiring atomic file lock ${lockPath} after ${options.timeoutMs}ms`,
        { cause: lastError },
      );
    }
    await sleep(Math.min(delayMs, remainingMs));
    delayMs = Math.min(delayMs * 2, options.maxDelayMs);
  }
}

async function verifyLockOwned(
  lockPath: string,
  token: string,
  identity: FileIdentity | undefined,
  options: ResolvedLockOptions,
): Promise<void> {
  const verifyTimeoutMs = Math.min(Math.max(options.timeoutMs, 200), 2_000);
  const deadlineMs = options.monotonicNow() + verifyTimeoutMs;
  let delayMs = options.initialDelayMs;
  for (;;) {
    assertDirectoryLock();
    let info: LockFileInspection;
    try {
      info = await readLockFile(lockPath);
    } catch (error) {
      if (error instanceof UnsafeDirectoryError) {
        throw error;
      }
      throw new AtomicFileLockLostError(
        `Unable to inspect atomic file lock before mutation: ${lockPath}`,
        { cause: error },
      );
    }
    if (info.kind === "missing") {
      throw new AtomicFileLockLostError(
        `Atomic file lock disappeared before mutation: ${lockPath}`,
      );
    }
    if (info.kind === "transient") {
      const remainingMs = deadlineMs - options.monotonicNow();
      if (remainingMs <= 0) {
        throw new AtomicFileLockLostError(
          `Unable to verify atomic file lock ownership: ${lockPath}`,
          { cause: info.error },
        );
      }
      await sleep(Math.min(delayMs, remainingMs));
      delayMs = Math.min(delayMs * 2, options.maxDelayMs);
      continue;
    }
    if (!isSameOwnedLock(info, token, identity)) {
      throw new AtomicFileLockLostError(
        `Atomic file lock ownership lost before mutation: ${lockPath}`,
      );
    }
    return;
  }
}

async function releaseAtomicFileLock(
  lockPath: string,
  token: string,
  identity: FileIdentity | undefined,
  options: ResolvedLockOptions,
): Promise<void> {
  const releaseTimeoutMs = Math.min(
    Math.max(options.timeoutMs, 500),
    ATOMIC_FILE_LOCK_RELEASE_TIMEOUT_MS,
  );
  const deadlineMs = options.monotonicNow() + releaseTimeoutMs;
  await withReclaimGuard(lockPath, deadlineMs, options, async () => {
    let delayMs = options.initialDelayMs;
    for (;;) {
      const info = await readLockFile(lockPath);
      if (info.kind === "missing") {
        return;
      }
      if (info.kind === "transient") {
        const remainingMs = deadlineMs - options.monotonicNow();
        if (remainingMs <= 0) {
          throw new AtomicFileLockTimeoutError(
            `Timed out verifying atomic file lock ownership before release: ${lockPath}`,
            { cause: info.error },
          );
        }
        await sleep(Math.min(delayMs, remainingMs));
        delayMs = Math.min(delayMs * 2, options.maxDelayMs);
        continue;
      }
      if (!isSameOwnedLock(info, token, identity)) {
        return;
      }
      await unlinkWithWindowsRetry(lockPath, deadlineMs, options);
      return;
    }
  });
}

export async function withAtomicFileLock<T>(
  filePath: string,
  operation: (lock: AtomicFileLockHandle) => Promise<T>,
  options?: AtomicFileLockOptions,
): Promise<T> {
  const resolved = path.resolve(filePath);
  const lockPath = atomicFileLockPath(resolved);
  const resolvedOptions = resolveLockOptions(options);

  const runLocked = async (): Promise<T> => {
    const { payload, identity } = await acquireAtomicFileLock(
      lockPath,
      resolvedOptions,
    );
    const handle: AtomicFileLockHandle = {
      lockPath,
      token: payload.token,
      assertOwned: () =>
        verifyLockOwned(lockPath, payload.token, identity, resolvedOptions),
    };
    let result: T;
    try {
      assertDirectoryLock();
      result = await operation(handle);
      assertDirectoryLock();
    } catch (primaryError) {
      try {
        await releaseAtomicFileLock(
          lockPath,
          payload.token,
          identity,
          resolvedOptions,
        );
      } catch (releaseError) {
        memoryLogger().log("warn", "memory.atomic_file_lock_release_failed", {
          lock_file: path.basename(lockPath),
          error:
            releaseError instanceof Error
              ? releaseError.message
              : String(releaseError),
          primary_error:
            primaryError instanceof Error
              ? primaryError.message
              : String(primaryError),
        });
      }
      throw primaryError;
    }
    await releaseAtomicFileLock(
      lockPath,
      payload.token,
      identity,
      resolvedOptions,
    );
    return result;
  };

  if (resolvedOptions.bypassProcessQueue) {
    return runLocked();
  }

  const queueKey = comparablePath(resolved);
  const previous = atomicFileQueues.get(queueKey) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(runLocked);
  atomicFileQueues.set(queueKey, current);
  try {
    return await current;
  } finally {
    if (atomicFileQueues.get(queueKey) === current) {
      atomicFileQueues.delete(queueKey);
    }
  }
}

async function renameAtomic(
  from: string,
  to: string,
  lock: AtomicFileLockHandle,
): Promise<void> {
  let delayMs = WINDOWS_RENAME_INITIAL_DELAY_MS;
  for (let attempt = 1; ; attempt += 1) {
    assertDirectoryLock();
    await lock.assertOwned();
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
  lockOptions?: AtomicFileLockOptions,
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
    await withAtomicFileLock(
      filePath,
      async (lock) => {
        await renameAtomic(temporary, filePath, lock);
        renamed = true;
      },
      lockOptions,
    );
  } finally {
    if (created && !renamed) {
      await fs.unlink(temporary).catch(() => undefined);
    }
  }
}

async function quarantineCorruptFileUnlocked(
  filePath: string,
  lock: AtomicFileLockHandle,
): Promise<string | undefined> {
  assertDirectoryLock();
  await lock.assertOwned();
  let stat: Stats;
  try {
    stat = await fs.lstat(filePath);
  } catch {
    return undefined;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
  const quarantinePath = `${filePath}.corrupt.${Date.now()}.${randomUUID().slice(0, 8)}`;
  try {
    await renameAtomic(filePath, quarantinePath, lock);
    return quarantinePath;
  } catch (error) {
    assertDirectoryLock();
    if (
      error instanceof AtomicFileLockLostError ||
      error instanceof UnsafeDirectoryError
    ) {
      throw error;
    }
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
  lockOptions?: AtomicFileLockOptions,
): Promise<string | undefined> {
  assertDirectoryLock();
  try {
    return await withAtomicFileLock(
      filePath,
      (lock) => quarantineCorruptFileUnlocked(filePath, lock),
      lockOptions,
    );
  } catch (error) {
    assertDirectoryLock();
    if (
      error instanceof AtomicFileLockLostError ||
      error instanceof UnsafeDirectoryError
    ) {
      throw error;
    }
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
  lockOptions?: AtomicFileLockOptions,
): Promise<ReadRecoverableJsonResult<T>> {
  const initial = await readAndParseJson(filePath, parse);
  if (initial.status !== "corrupt") {
    return initial;
  }
  try {
    return await withAtomicFileLock(
      filePath,
      async (lock) => {
        const rechecked = await readAndParseJson(filePath, parse);
        if (rechecked.status !== "corrupt") {
          return rechecked;
        }
        const quarantinedPath = await quarantineCorruptFileUnlocked(
          filePath,
          lock,
        );
        return {
          status: "corrupt",
          reason: rechecked.reason,
          ...(quarantinedPath ? { quarantinedPath } : {}),
        };
      },
      lockOptions,
    );
  } catch (error) {
    // Only map a missing parent directory before lock creation to missing.
    if (isNodeError(error, "ENOENT")) {
      return { status: "missing" };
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
