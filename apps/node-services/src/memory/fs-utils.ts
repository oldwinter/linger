import { constants, type BigIntStats, type Stats } from "node:fs";
import fs from "node:fs/promises";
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
const WINDOWS_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const WINDOWS_RENAME_MAX_ATTEMPTS = 5;
const WINDOWS_RENAME_INITIAL_DELAY_MS = 20;

const LOCK_TIMEOUT_MS = 10_000;
const LOCK_INITIAL_DELAY_MS = 5;
const LOCK_MAX_DELAY_MS = 50;
const LOCK_REMOTE_STALE_MS = 120_000;
const LOCK_CORRUPT_GRACE_MS = 5_000;
const LOCK_RELEASE_TIMEOUT_MS = 5_000;

const CHOOSING_PATTERN = /^([A-Za-z0-9_-]+)\.choosing$/u;
const TICKET_PATTERN = /^(\d{16})-([A-Za-z0-9_-]+)\.ticket$/u;
const TEMP_PATTERN = /^\.tmp\.(\d+)\.[A-Za-z0-9_-]+$/u;

export type LocalProcessState = "alive" | "dead" | "eperm";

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

export interface AtomicFileLockEntry {
  readonly version: 1;
  readonly token: string;
  readonly pid: number;
  readonly hostname: string;
  readonly createdAtMs: number;
  readonly seq?: number;
}

export interface AtomicFileLockHandle {
  readonly lockDir: string;
  readonly ticketPath: string;
  readonly token: string;
  readonly seq: number;
  assertOwned(): Promise<void>;
}

export interface AtomicFileLockOptions {
  readonly timeoutMs?: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly remoteStaleMs?: number;
  readonly corruptGraceMs?: number;
  readonly bypassProcessQueue?: boolean;
  readonly hostname?: string;
  readonly pid?: number;
  readonly now?: () => number;
  readonly monotonicNow?: () => number;
  readonly classifyPid?: (pid: number) => LocalProcessState;
}

type ResolvedLockOptions = Required<AtomicFileLockOptions>;
interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}
type EntryInspection =
  | { readonly kind: "missing" }
  | {
      readonly kind: "present";
      readonly stat: BigIntStats;
      readonly payload?: AtomicFileLockEntry;
    }
  | { readonly kind: "transient"; readonly error: NodeJS.ErrnoException };

const atomicFileQueues = new Map<string, Promise<unknown>>();

export function atomicFileLockPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  return path.join(
    path.dirname(resolved),
    `.${path.basename(resolved)}.linger-atomic.lock`,
  );
}

export function classifyLocalProcess(pid: number): LocalProcessState {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "dead";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    if (isNodeError(error, "ESRCH")) return "dead";
    return isNodeError(error, "EPERM") ? "eperm" : "alive";
  }
}

export function isLocalProcessAlive(pid: number): boolean {
  return classifyLocalProcess(pid) !== "dead";
}

function resolveLockOptions(opts?: AtomicFileLockOptions): ResolvedLockOptions {
  return {
    timeoutMs: opts?.timeoutMs ?? LOCK_TIMEOUT_MS,
    initialDelayMs: opts?.initialDelayMs ?? LOCK_INITIAL_DELAY_MS,
    maxDelayMs: opts?.maxDelayMs ?? LOCK_MAX_DELAY_MS,
    remoteStaleMs: opts?.remoteStaleMs ?? LOCK_REMOTE_STALE_MS,
    corruptGraceMs: opts?.corruptGraceMs ?? LOCK_CORRUPT_GRACE_MS,
    bypassProcessQueue: opts?.bypassProcessQueue ?? false,
    hostname: opts?.hostname ?? os.hostname(),
    pid: opts?.pid ?? process.pid,
    now: opts?.now ?? Date.now,
    monotonicNow: opts?.monotonicNow ?? (() => performance.now()),
    classifyPid: opts?.classifyPid ?? classifyLocalProcess,
  };
}

function isWindowsTransient(error: unknown): error is NodeJS.ErrnoException {
  return (
    process.platform === "win32" &&
    isNodeError(error) &&
    typeof error.code === "string" &&
    WINDOWS_RETRY_CODES.has(error.code)
  );
}

function parseTicketName(
  name: string,
): { readonly seq: number; readonly token: string } | undefined {
  const match = TICKET_PATTERN.exec(name);
  const seq = match ? Number(match[1]) : 0;
  return match && Number.isSafeInteger(seq) && seq >= 1
    ? { seq, token: match[2]! }
    : undefined;
}

function parseEntryPayload(
  raw: string,
  expectedToken: string,
  expectedSeq?: number,
): AtomicFileLockEntry | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    parsed.token !== expectedToken ||
    typeof parsed.pid !== "number" ||
    !Number.isSafeInteger(parsed.pid) ||
    parsed.pid <= 0 ||
    typeof parsed.hostname !== "string" ||
    parsed.hostname.length === 0 ||
    typeof parsed.createdAtMs !== "number" ||
    !Number.isFinite(parsed.createdAtMs) ||
    parsed.seq !== expectedSeq
  ) {
    return undefined;
  }
  return {
    version: 1,
    token: parsed.token,
    pid: parsed.pid,
    hostname: parsed.hostname,
    createdAtMs: parsed.createdAtMs,
    ...(expectedSeq !== undefined ? { seq: expectedSeq } : {}),
  };
}

async function isWindowsPendingDeleteDir(
  lockDir: string,
  error: unknown,
): Promise<boolean> {
  if (!isWindowsTransient(error)) return false;
  const parent = await fs.lstat(path.dirname(lockDir)).catch(() => undefined);
  if (!parent?.isDirectory()) return false;
  try {
    await fs.lstat(lockDir);
    return true;
  } catch (statError) {
    return isNodeError(statError, "ENOENT") || isWindowsTransient(statError);
  }
}

async function writeUniqueEntry(
  lockDir: string,
  finalName: string,
  payload: AtomicFileLockEntry,
): Promise<FileIdentity | undefined> {
  const tmpPath = path.join(lockDir, `.tmp.${payload.pid}.${randomUUID()}`);
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0);
  const handle = await fs.open(tmpPath, flags, 0o600);
  let identity: FileIdentity | undefined;
  let closed = false;
  let renamed = false;
  try {
    const stat = await handle.stat({ bigint: true }).catch(() => undefined);
    if (stat && hasFileIdentity(stat)) {
      identity = { dev: stat.dev, ino: stat.ino };
    }
    await handle.writeFile(`${JSON.stringify(payload)}\n`, "utf8");
    await handle.close();
    closed = true;
    await fs.rename(tmpPath, path.join(lockDir, finalName));
    renamed = true;
    return identity;
  } finally {
    if (!closed) await handle.close().catch(() => undefined);
    if (!renamed) await fs.unlink(tmpPath).catch(() => undefined);
  }
}

async function readEntryFile(
  entryPath: string,
  expectedToken: string,
  expectedSeq?: number,
): Promise<EntryInspection> {
  try {
    const stat = await fs.lstat(entryPath, { bigint: true });
    if (stat.isSymbolicLink()) {
      throw new UnsafeDirectoryError(
        `Unsafe atomic file lock entry: ${entryPath}`,
      );
    }
    if (!stat.isFile()) {
      const code = stat.isDirectory() ? "EISDIR" : "EINVAL";
      throw Object.assign(
        new Error(`${code}: invalid atomic file lock entry '${entryPath}'`),
        { code, path: entryPath },
      );
    }
    const raw = await fs.readFile(entryPath, "utf8");
    return {
      kind: "present",
      stat,
      payload: parseEntryPayload(raw, expectedToken, expectedSeq),
    };
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return { kind: "missing" };
    if (isWindowsTransient(error)) return { kind: "transient", error };
    throw error;
  }
}

function isEntryReclaimable(
  info: Extract<EntryInspection, { readonly kind: "present" }>,
  options: ResolvedLockOptions,
): boolean {
  const ageMs = options.now() - Number(info.stat.mtimeMs);
  if (!info.payload) return ageMs >= options.corruptGraceMs;
  if (info.payload.hostname === options.hostname) {
    // Live or EPERM local owners are never stealable regardless of age.
    return options.classifyPid(info.payload.pid) === "dead";
  }
  return ageMs >= options.remoteStaleMs;
}

async function sweepStaleTemp(
  tmpPath: string,
  tmpPid: number,
  deadlineMs: number,
  options: ResolvedLockOptions,
): Promise<void> {
  if (options.monotonicNow() >= deadlineMs) return;
  const stat = await fs.lstat(tmpPath, { bigint: true }).catch(() => undefined);
  if (!stat?.isFile() || stat.isSymbolicLink()) return;
  const stale =
    options.classifyPid(tmpPid) === "dead" ||
    options.now() - Number(stat.mtimeMs) >= options.corruptGraceMs;
  if (stale && options.monotonicNow() < deadlineMs) {
    await fs.unlink(tmpPath).catch(() => undefined);
  }
}

async function assertOwnTicketPresent(
  ticketPath: string,
  token: string,
  seq: number,
  identity: FileIdentity | undefined,
  options: ResolvedLockOptions,
  verifyDeadlineMs?: number,
  timeoutAs: "timeout" | "lost" = "lost",
): Promise<void> {
  const deadlineMs =
    verifyDeadlineMs ??
    options.monotonicNow() + Math.min(Math.max(options.timeoutMs, 200), 2_000);
  const timeoutMsg = `Timed out verifying atomic file lock ownership: ${ticketPath}`;
  const failTimeout = (cause?: unknown): never => {
    const errOpts = cause !== undefined ? { cause } : undefined;
    throw timeoutAs === "timeout"
      ? new AtomicFileLockTimeoutError(timeoutMsg, errOpts)
      : new AtomicFileLockLostError(timeoutMsg, errOpts);
  };
  let delayMs = options.initialDelayMs;
  for (;;) {
    assertDirectoryLock();
    if (options.monotonicNow() >= deadlineMs) failTimeout();
    let info: EntryInspection;
    try {
      info = await readEntryFile(ticketPath, token, seq);
    } catch (error) {
      if (error instanceof UnsafeDirectoryError) throw error;
      throw new AtomicFileLockLostError(
        `Unable to verify atomic file lock ownership: ${ticketPath}`,
        { cause: error },
      );
    }
    if (info.kind === "transient") {
      const remaining = deadlineMs - options.monotonicNow();
      if (remaining <= 0) failTimeout(info.error);
      await sleep(Math.min(delayMs, remaining));
      delayMs = Math.min(delayMs * 2, options.maxDelayMs);
      continue;
    }
    if (
      info.kind === "missing" ||
      !info.payload ||
      (identity &&
        hasFileIdentity(info.stat) &&
        (info.stat.dev !== identity.dev || info.stat.ino !== identity.ino))
    ) {
      throw new AtomicFileLockLostError(
        `Atomic file lock ticket lost before mutation: ${ticketPath}`,
      );
    }
    assertDirectoryLock();
    return;
  }
}

async function acquireBakeryLock(lockDir: string, opts: ResolvedLockOptions) {
  const deadlineMs = opts.monotonicNow() + opts.timeoutMs;
  const timeoutMsg = `Timed out acquiring atomic file lock ${lockDir} after ${opts.timeoutMs}ms`;
  const token = randomUUID();
  const choosingName = `${token}.choosing`;
  const check = (cause?: unknown): void => {
    assertDirectoryLock();
    if (opts.monotonicNow() >= deadlineMs) {
      throw new AtomicFileLockTimeoutError(
        timeoutMsg,
        cause !== undefined ? { cause } : undefined,
      );
    }
  };
  const backoff = async (delay: number, cause?: unknown): Promise<number> => {
    const remaining = deadlineMs - opts.monotonicNow();
    if (remaining <= 0) {
      throw new AtomicFileLockTimeoutError(
        timeoutMsg,
        cause !== undefined ? { cause } : undefined,
      );
    }
    await sleep(Math.min(delay, remaining));
    return Math.min(delay * 2, opts.maxDelayMs);
  };
  const entry = (seq?: number): AtomicFileLockEntry => ({
    version: 1,
    token,
    pid: opts.pid,
    hostname: opts.hostname,
    createdAtMs: opts.now(),
    ...(seq !== undefined ? { seq } : {}),
  });

  let canonicalLockDir = "";
  let choosingPath = "";
  let ticketPath = "";
  let choosingPublished = false;
  let ticketPublished = false;

  try {
    // Step 1: Ensure real lockDir and publish choosing marker (retry if peer rmdir'd empty lockDir).
    let delayMs = opts.initialDelayMs;
    for (;;) {
      check();
      try {
        await fs.mkdir(lockDir, { recursive: true }).catch((error: unknown) => {
          if (!isNodeError(error, "EEXIST")) throw error;
        });
        canonicalLockDir = await canonicalRealDirectory(
          lockDir,
          `Unsafe atomic file lock directory: ${lockDir}`,
        );
        choosingPath = path.join(canonicalLockDir, choosingName);
        check();
        await writeUniqueEntry(canonicalLockDir, choosingName, entry());
        choosingPublished = true;
        break;
      } catch (error) {
        if (
          !isNodeError(error, "ENOENT") &&
          !(await isWindowsPendingDeleteDir(lockDir, error))
        ) {
          throw error;
        }
        delayMs = await backoff(delayMs, error);
      }
    }

    // Step 2: Pick strictly higher ticket number (wait-free).
    check();
    let maxSeq = 0;
    for (const name of await fs.readdir(canonicalLockDir)) {
      const parsed = parseTicketName(name);
      if (parsed && parsed.seq > maxSeq) maxSeq = parsed.seq;
    }
    const seq = maxSeq + 1;
    const ticketName = `${String(seq).padStart(16, "0")}-${token}.ticket`;
    ticketPath = path.join(canonicalLockDir, ticketName);
    check();
    const identity = await writeUniqueEntry(
      canonicalLockDir,
      ticketName,
      entry(seq),
    );
    ticketPublished = true;

    // Step 3: Exit Choosing (any failure rolls back both choosing and ticket).
    delayMs = opts.initialDelayMs;
    for (;;) {
      check();
      try {
        await fs.unlink(choosingPath);
        break;
      } catch (error) {
        if (isNodeError(error, "ENOENT")) break;
        if (!isWindowsTransient(error)) throw error;
        delayMs = await backoff(delayMs, error);
      }
    }
    choosingPublished = false;

    // Step 4: Wait until sole lowest live ticket and zero live choosers.
    delayMs = opts.initialDelayMs;
    let rescanStreak = 0;
    let lastCause: unknown;
    for (;;) {
      check(lastCause);
      await assertOwnTicketPresent(
        ticketPath,
        token,
        seq,
        identity,
        opts,
        deadlineMs,
        "timeout",
      );
      check(lastCause);

      let blocked = false;
      let needRescan = false;
      for (const name of await fs.readdir(canonicalLockDir)) {
        if (name === ticketName) continue;
        const tmpMatch = TEMP_PATTERN.exec(name);
        if (tmpMatch) {
          const tmpPid = Number(tmpMatch[1]);
          if (Number.isSafeInteger(tmpPid) && tmpPid > 0) {
            await sweepStaleTemp(
              path.join(canonicalLockDir, name),
              tmpPid,
              deadlineMs,
              opts,
            );
          }
          continue;
        }
        const choosingToken = CHOOSING_PATTERN.exec(name)?.[1];
        const peer = choosingToken ? undefined : parseTicketName(name);
        if (
          !choosingToken &&
          (!peer ||
            !(peer.seq < seq || (peer.seq === seq && peer.token < token)))
        ) {
          continue;
        }
        check(lastCause);
        const entryPath = path.join(canonicalLockDir, name);
        const info = await readEntryFile(
          entryPath,
          choosingToken ?? peer!.token,
          choosingToken ? undefined : peer!.seq,
        );
        if (info.kind === "missing") {
          // A vanished chooser may have just published a lower ticket after our readdir snapshot.
          if (choosingToken) needRescan = true;
          continue;
        }
        if (info.kind === "transient") {
          lastCause = info.error;
          blocked = true;
          break;
        }
        if (!isEntryReclaimable(info, opts)) {
          blocked = true;
          break;
        }
        check(lastCause);
        try {
          await fs.unlink(entryPath);
          if (choosingToken) needRescan = true;
        } catch (error) {
          if (isNodeError(error, "ENOENT")) {
            if (choosingToken) needRescan = true;
            continue;
          }
          if (isWindowsTransient(error)) {
            lastCause = error;
            blocked = true;
            break;
          }
          throw error;
        }
      }
      if (!blocked && !needRescan) {
        check(lastCause);
        return { lockDir: canonicalLockDir, ticketPath, token, seq, identity };
      }
      if (!blocked && needRescan && rescanStreak === 0) {
        rescanStreak += 1;
        continue;
      }
      rescanStreak = 0;
      delayMs = await backoff(delayMs, lastCause);
    }
  } catch (acquireError) {
    if (choosingPublished) await fs.unlink(choosingPath).catch(() => undefined);
    if (ticketPublished) await fs.unlink(ticketPath).catch(() => undefined);
    if (canonicalLockDir)
      await fs.rmdir(canonicalLockDir).catch(() => undefined);
    throw acquireError;
  }
}

function startTicketHeartbeat(
  ticketPath: string,
  opts: ResolvedLockOptions,
): () => void {
  if (!Number.isFinite(opts.remoteStaleMs) || opts.remoteStaleMs <= 0) {
    return () => undefined;
  }
  const intervalMs = Math.max(
    10,
    Math.min(10_000, Math.floor(opts.remoteStaleMs / 3)),
  );
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    const now = new Date(opts.now());
    void fs.utimes(ticketPath, now, now).catch(() => undefined);
  }, intervalMs);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

async function releaseBakeryLock(
  lockDir: string,
  ticketPath: string,
  stopHeartbeat: () => void,
  opts: ResolvedLockOptions,
): Promise<void> {
  stopHeartbeat();
  const timeoutMsg = `Timed out releasing atomic file lock ticket ${ticketPath}`;
  const deadlineMs =
    opts.monotonicNow() +
    Math.min(Math.max(opts.timeoutMs, 500), LOCK_RELEASE_TIMEOUT_MS);
  let delayMs = opts.initialDelayMs;
  try {
    for (;;) {
      if (opts.monotonicNow() >= deadlineMs) {
        throw new AtomicFileLockTimeoutError(timeoutMsg);
      }
      try {
        await fs.unlink(ticketPath);
        break;
      } catch (error) {
        if (isNodeError(error, "ENOENT")) break;
        if (!isWindowsTransient(error)) throw error;
        const remaining = deadlineMs - opts.monotonicNow();
        if (remaining <= 0) {
          throw new AtomicFileLockTimeoutError(timeoutMsg, { cause: error });
        }
        await sleep(Math.min(delayMs, remaining));
        delayMs = Math.min(delayMs * 2, opts.maxDelayMs);
      }
    }
  } finally {
    // Non-recursive rmdir removes lockDir only when empty; never rm -rf.
    await fs.rmdir(lockDir).catch(() => undefined);
  }
}

export async function withAtomicFileLock<T>(
  filePath: string,
  operation: (lock: AtomicFileLockHandle) => Promise<T>,
  options?: AtomicFileLockOptions,
): Promise<T> {
  const resolved = path.resolve(filePath);
  const lockDir = atomicFileLockPath(resolved);
  const opts = resolveLockOptions(options);

  const runLocked = async (): Promise<T> => {
    const acquired = await acquireBakeryLock(lockDir, opts);
    const stopHeartbeat = startTicketHeartbeat(acquired.ticketPath, opts);
    const handle: AtomicFileLockHandle = {
      lockDir: acquired.lockDir,
      ticketPath: acquired.ticketPath,
      token: acquired.token,
      seq: acquired.seq,
      assertOwned: () =>
        assertOwnTicketPresent(
          acquired.ticketPath,
          acquired.token,
          acquired.seq,
          acquired.identity,
          opts,
        ),
    };
    const release = () =>
      releaseBakeryLock(
        acquired.lockDir,
        acquired.ticketPath,
        stopHeartbeat,
        opts,
      );
    let result: T;
    try {
      assertDirectoryLock();
      result = await operation(handle);
      assertDirectoryLock();
    } catch (primaryError) {
      try {
        await release();
      } catch (releaseError) {
        memoryLogger().log("warn", "memory.atomic_file_lock_release_failed", {
          lock_file: path.basename(acquired.ticketPath),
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
    await release();
    return result;
  };

  if (opts.bypassProcessQueue) return runLocked();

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
    assertDirectoryLock();
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      const code = isNodeError(error) ? error.code : undefined;
      if (
        process.platform !== "win32" ||
        !code ||
        !WINDOWS_RETRY_CODES.has(code) ||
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
  assertDirectoryLock();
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
