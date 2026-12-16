import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import path from "node:path";

import { isRecord } from "@linger/service-kit";
import type { JsonLogger } from "@linger/service-kit/node";

import type { ChannelRuntimeStatus } from "./adapter.js";
import { channelCardDecisionTag } from "./card-ref.js";
import {
  parseOutboundEventProgress,
  stripTransientOutboundProgressFields,
  type OutboundEventProgress,
  type PendingOutboundFailureReport,
} from "./outbound-progress.js";

const LEDGER_FILE_VERSION = 1;
const MAX_LEDGER_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SAFE_ID_LEN = 256;
const LOCK_ACQUIRE_TIMEOUT_MS = 2_000;
const LOCK_STALE_MS = 15_000;
const LOCK_UNREADABLE_GRACE_MS = 2_000;
const LOCK_RETRY_INITIAL_MS = 2;
const LOCK_RETRY_MAX_MS = 25;
const LOCK_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const activeLocalLockTokens = new Set<string>();
const VALID_RUNTIME_STATUSES: ReadonlySet<string> = new Set([
  "starting",
  "connected",
  "cooldown",
  "disconnected",
  "error",
  "auth_expired",
  "conflict",
]);
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export interface PersistedOwnConflictFallback {
  readonly decisionId?: string | undefined;
  readonly supersededDecisionId?: string | undefined;
  readonly advanceWatermarkSeq?: number | undefined;
  readonly clearOutboundProgress?: boolean | undefined;
  readonly clearTransition?: boolean | undefined;
  readonly clearStaleQuestionDelivery?: boolean | undefined;
  readonly confirmedProgress?: OutboundEventProgress | undefined;
}

export interface PersistedPendingWriteIntentEntry {
  readonly kind: "zero_post_revoke" | "post_2xx_checkpoint";
  readonly bindingId: string;
  readonly roomId: string;
  readonly roomEpoch?: number | undefined;
  readonly intentId: string;
  readonly confirmedProgress: OutboundEventProgress;
  readonly advanceWatermarkSeq?: number | undefined;
  readonly clearOutboundProgress?: boolean | undefined;
  readonly closedDecisionId?: string | undefined;
  readonly clearTransition?: boolean | undefined;
  readonly clearStaleQuestionDelivery?: boolean | undefined;
  readonly clearActiveCardRef?: boolean | undefined;
  readonly failureReport?: PendingOutboundFailureReport | undefined;
  readonly updatedAt: number;
}

export interface PersistedForeignWatchIntentEntry {
  readonly kind: "foreign_watch";
  readonly bindingId: string;
  readonly roomId: string;
  readonly roomSeq: number;
  readonly roomEpoch?: number | undefined;
  readonly observedIntentId?: string | undefined;
  readonly conflictedIntentId?: string | undefined;
  readonly updatedAt: number;
}

export interface PersistedNeedsReadbackIntentEntry {
  readonly kind: "needs_readback";
  readonly bindingId: string;
  readonly roomId: string;
  readonly roomSeq: number;
  readonly roomEpoch?: number | undefined;
  readonly conflictedIntentId?: string | undefined;
  readonly ownFallback?: PersistedOwnConflictFallback | undefined;
  readonly updatedAt: number;
}

export type PersistedOutboundIntentEntry =
  | PersistedPendingWriteIntentEntry
  | PersistedForeignWatchIntentEntry
  | PersistedNeedsReadbackIntentEntry;

function sanitizeId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SAFE_ID_LEN) return undefined;
  return trimmed;
}

function sanitizeOptionalRoomEpoch(raw: unknown): number | undefined | null {
  if (raw === undefined) return undefined;
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0
    ? raw
    : null;
}

function sanitizeOptionalPositiveInt(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1
    ? raw
    : undefined;
}

function sanitizeActiveCardRef(
  raw: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const decisionId = sanitizeId(raw.decisionId);
  const kind =
    raw.kind === "approval" || raw.kind === "question" ? raw.kind : undefined;
  const version =
    typeof raw.version === "number" &&
    Number.isSafeInteger(raw.version) &&
    raw.version >= 0
      ? raw.version
      : undefined;
  if (!decisionId || !kind || version === undefined) return undefined;
  const stepIndex =
    typeof raw.stepIndex === "number" &&
    Number.isSafeInteger(raw.stepIndex) &&
    raw.stepIndex >= 0
      ? raw.stepIndex
      : undefined;
  const messageId =
    typeof raw.messageId === "string" && raw.messageId.trim()
      ? raw.messageId.trim()
      : typeof raw.messageId === "number" && Number.isSafeInteger(raw.messageId)
        ? raw.messageId
        : undefined;
  const channelId = sanitizeId(raw.channelId);
  return {
    tag: channelCardDecisionTag(decisionId),
    decisionId,
    kind,
    version,
    ...(stepIndex !== undefined ? { stepIndex } : {}),
    ...(messageId !== undefined ? { messageId } : {}),
    ...(channelId !== undefined ? { channelId } : {}),
  };
}

/**
 * Produces a credential-free, strictly allowlisted snapshot of `confirmedProgress`
 * safe for local atomic handoff persistence across process restarts.
 */
export function sanitizeConfirmedProgressForDisk(
  progress: OutboundEventProgress,
): OutboundEventProgress {
  const clean = stripTransientOutboundProgressFields(progress);
  const safeActiveCardRef =
    clean.cardSent && !clean.cardPersisted && isRecord(clean.cardStatePatch)
      ? sanitizeActiveCardRef(clean.cardStatePatch.active_card_ref)
      : undefined;
  return {
    roomId: clean.roomId,
    roomSeq: clean.roomSeq,
    sentChunks: clean.sentChunks,
    cardSent: clean.cardSent,
    cardPersisted: clean.cardPersisted,
    ...(clean.cardPromptedAtMs !== undefined
      ? { cardPromptedAtMs: clean.cardPromptedAtMs }
      : {}),
    ...(safeActiveCardRef
      ? { cardStatePatch: { active_card_ref: safeActiveCardRef } }
      : {}),
    sentHtmlAttachments: clean.sentHtmlAttachments,
    sentDocuments: clean.sentDocuments,
  };
}

function sanitizeFailureReportForDisk(
  raw: unknown,
): PendingOutboundFailureReport | undefined {
  if (!isRecord(raw)) return undefined;
  const errorCode =
    typeof raw.errorCode === "string" ? raw.errorCode.trim() : "";
  if (!errorCode || !SAFE_ERROR_CODE_RE.test(errorCode)) return undefined;
  const runtimeStatus =
    typeof raw.runtimeStatus === "string" &&
    VALID_RUNTIME_STATUSES.has(raw.runtimeStatus)
      ? (raw.runtimeStatus as ChannelRuntimeStatus)
      : undefined;
  const cooldownUntil =
    typeof raw.cooldownUntil === "string" &&
    raw.cooldownUntil.trim() &&
    Number.isFinite(Date.parse(raw.cooldownUntil.trim()))
      ? new Date(Date.parse(raw.cooldownUntil.trim())).toISOString()
      : undefined;
  return {
    ...(runtimeStatus ? { runtimeStatus } : {}),
    errorCode,
    ...(cooldownUntil ? { cooldownUntil } : {}),
  };
}

function sanitizeOwnConflictFallbackForDisk(
  raw: unknown,
  roomId: string,
): PersistedOwnConflictFallback | undefined {
  if (!isRecord(raw)) return undefined;
  const decisionId = sanitizeId(raw.decisionId);
  const supersededDecisionId = sanitizeId(raw.supersededDecisionId);
  const advanceWatermarkSeq = sanitizeOptionalPositiveInt(
    raw.advanceWatermarkSeq,
  );
  const clearOutboundProgress = raw.clearOutboundProgress === true;
  const clearTransition = raw.clearTransition === true;
  const clearStaleQuestionDelivery = raw.clearStaleQuestionDelivery === true;
  const parsedProgress = parseOutboundEventProgress(raw.confirmedProgress);
  const confirmedProgress =
    parsedProgress && parsedProgress.roomId === roomId
      ? sanitizeConfirmedProgressForDisk(parsedProgress)
      : undefined;
  if (
    !decisionId &&
    !supersededDecisionId &&
    advanceWatermarkSeq === undefined &&
    !clearOutboundProgress &&
    !clearTransition &&
    !clearStaleQuestionDelivery &&
    !confirmedProgress
  ) {
    return undefined;
  }
  return {
    ...(decisionId ? { decisionId } : {}),
    ...(supersededDecisionId ? { supersededDecisionId } : {}),
    ...(advanceWatermarkSeq !== undefined ? { advanceWatermarkSeq } : {}),
    ...(clearOutboundProgress ? { clearOutboundProgress: true } : {}),
    ...(clearTransition ? { clearTransition: true } : {}),
    ...(clearStaleQuestionDelivery ? { clearStaleQuestionDelivery: true } : {}),
    ...(confirmedProgress ? { confirmedProgress } : {}),
  };
}

function parsePersistedEntry(
  raw: unknown,
): PersistedOutboundIntentEntry | undefined {
  if (!isRecord(raw)) return undefined;
  const bindingId = sanitizeId(raw.bindingId);
  const roomId = sanitizeId(raw.roomId);
  if (!bindingId || !roomId) return undefined;
  const roomEpoch = sanitizeOptionalRoomEpoch(raw.roomEpoch);
  if (roomEpoch === null) return undefined;
  const updatedAt =
    typeof raw.updatedAt === "number" &&
    Number.isSafeInteger(raw.updatedAt) &&
    raw.updatedAt > 0
      ? raw.updatedAt
      : Date.now();

  if (raw.kind === "foreign_watch") {
    const roomSeq = sanitizeOptionalPositiveInt(raw.roomSeq);
    if (roomSeq === undefined) return undefined;
    const observedIntentId = sanitizeId(raw.observedIntentId);
    const conflictedIntentId = sanitizeId(raw.conflictedIntentId);
    return {
      kind: "foreign_watch",
      bindingId,
      roomId,
      roomSeq,
      ...(roomEpoch !== undefined ? { roomEpoch } : {}),
      ...(observedIntentId ? { observedIntentId } : {}),
      ...(conflictedIntentId ? { conflictedIntentId } : {}),
      updatedAt,
    };
  }

  if (raw.kind === "needs_readback") {
    const roomSeq = sanitizeOptionalPositiveInt(raw.roomSeq);
    if (roomSeq === undefined) return undefined;
    const conflictedIntentId = sanitizeId(raw.conflictedIntentId);
    const ownFallback = sanitizeOwnConflictFallbackForDisk(
      raw.ownFallback,
      roomId,
    );
    return {
      kind: "needs_readback",
      bindingId,
      roomId,
      roomSeq,
      ...(roomEpoch !== undefined ? { roomEpoch } : {}),
      ...(conflictedIntentId ? { conflictedIntentId } : {}),
      ...(ownFallback ? { ownFallback } : {}),
      updatedAt,
    };
  }

  const intentId = sanitizeId(raw.intentId);
  const kind =
    raw.kind === "zero_post_revoke" || raw.kind === "post_2xx_checkpoint"
      ? raw.kind
      : undefined;
  if (!intentId || !kind) return undefined;
  const parsedProgress = parseOutboundEventProgress(raw.confirmedProgress);
  if (!parsedProgress || parsedProgress.roomId !== roomId) return undefined;
  const confirmedProgress = sanitizeConfirmedProgressForDisk(parsedProgress);
  const failureReport = sanitizeFailureReportForDisk(raw.failureReport);
  const advanceWatermarkSeq = sanitizeOptionalPositiveInt(
    raw.advanceWatermarkSeq,
  );
  const clearOutboundProgress = raw.clearOutboundProgress === true;
  const closedDecisionId = sanitizeId(raw.closedDecisionId);
  const clearTransition = raw.clearTransition === true;
  const clearStaleQuestionDelivery = raw.clearStaleQuestionDelivery === true;
  const clearActiveCardRef = raw.clearActiveCardRef === true;
  return {
    bindingId,
    roomId,
    ...(roomEpoch !== undefined ? { roomEpoch } : {}),
    intentId,
    kind,
    confirmedProgress,
    ...(advanceWatermarkSeq !== undefined ? { advanceWatermarkSeq } : {}),
    ...(clearOutboundProgress ? { clearOutboundProgress: true } : {}),
    ...(closedDecisionId ? { closedDecisionId } : {}),
    ...(clearTransition ? { clearTransition: true } : {}),
    ...(clearStaleQuestionDelivery ? { clearStaleQuestionDelivery: true } : {}),
    ...(clearActiveCardRef ? { clearActiveCardRef: true } : {}),
    ...(failureReport ? { failureReport } : {}),
    updatedAt,
  };
}

function sanitizeEntryForDisk(
  entry: PersistedOutboundIntentEntry,
): PersistedOutboundIntentEntry | undefined {
  const bindingId = sanitizeId(entry.bindingId);
  const roomId = sanitizeId(entry.roomId);
  if (!bindingId || !roomId) return undefined;
  const roomEpoch = sanitizeOptionalRoomEpoch(entry.roomEpoch);
  if (roomEpoch === null) return undefined;

  switch (entry.kind) {
    case "foreign_watch": {
      const roomSeq = sanitizeOptionalPositiveInt(entry.roomSeq);
      if (roomSeq === undefined) return undefined;
      const observedIntentId = sanitizeId(entry.observedIntentId);
      const conflictedIntentId = sanitizeId(entry.conflictedIntentId);
      return {
        kind: "foreign_watch",
        bindingId,
        roomId,
        roomSeq,
        ...(roomEpoch !== undefined ? { roomEpoch } : {}),
        ...(observedIntentId ? { observedIntentId } : {}),
        ...(conflictedIntentId ? { conflictedIntentId } : {}),
        updatedAt: entry.updatedAt,
      };
    }
    case "needs_readback": {
      const roomSeq = sanitizeOptionalPositiveInt(entry.roomSeq);
      if (roomSeq === undefined) return undefined;
      const conflictedIntentId = sanitizeId(entry.conflictedIntentId);
      const ownFallback = sanitizeOwnConflictFallbackForDisk(
        entry.ownFallback,
        roomId,
      );
      return {
        kind: "needs_readback",
        bindingId,
        roomId,
        roomSeq,
        ...(roomEpoch !== undefined ? { roomEpoch } : {}),
        ...(conflictedIntentId ? { conflictedIntentId } : {}),
        ...(ownFallback ? { ownFallback } : {}),
        updatedAt: entry.updatedAt,
      };
    }
    case "zero_post_revoke":
    case "post_2xx_checkpoint": {
      const intentId = sanitizeId(entry.intentId);
      if (!intentId) return undefined;
      const safeProgress = sanitizeConfirmedProgressForDisk(
        entry.confirmedProgress,
      );
      const safeFailure = sanitizeFailureReportForDisk(entry.failureReport);
      const advanceWatermarkSeq = sanitizeOptionalPositiveInt(
        entry.advanceWatermarkSeq,
      );
      const closedDecisionId = sanitizeId(entry.closedDecisionId);
      return {
        bindingId,
        roomId,
        ...(roomEpoch !== undefined ? { roomEpoch } : {}),
        intentId,
        kind: entry.kind,
        confirmedProgress: safeProgress,
        ...(advanceWatermarkSeq !== undefined ? { advanceWatermarkSeq } : {}),
        ...(entry.clearOutboundProgress ? { clearOutboundProgress: true } : {}),
        ...(closedDecisionId ? { closedDecisionId } : {}),
        ...(entry.clearTransition ? { clearTransition: true } : {}),
        ...(entry.clearStaleQuestionDelivery
          ? { clearStaleQuestionDelivery: true }
          : {}),
        ...(entry.clearActiveCardRef ? { clearActiveCardRef: true } : {}),
        ...(safeFailure ? { failureReport: safeFailure } : {}),
        updatedAt: entry.updatedAt,
      };
    }
    default: {
      const _exhaustive: never = entry;
      return _exhaustive;
    }
  }
}

/**
 * Loads validated pending outbound intent settlement entries from a local
 * atomic handoff file. Rejects symlinks, oversized files, and corrupt entries
 * without throwing so cold startup remains fail-safe.
 */
export function loadOutboundIntentLedgerFile(
  filePath: string,
  logger?: JsonLogger,
): PersistedOutboundIntentEntry[] {
  try {
    let stat;
    try {
      stat = lstatSync(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw err;
    }
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > MAX_LEDGER_FILE_BYTES
    ) {
      return [];
    }
    const raw = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      parsed.version !== LEDGER_FILE_VERSION ||
      !Array.isArray(parsed.entries)
    ) {
      return [];
    }
    const entries: PersistedOutboundIntentEntry[] = [];
    for (const item of parsed.entries) {
      const entry = parsePersistedEntry(item);
      if (entry) {
        entries.push(entry);
      }
    }
    return entries;
  } catch (err) {
    logger?.log("warn", "channels.outbound_intent_ledger_load_failed", {
      error: String(err),
    });
    return [];
  }
}

interface LedgerFileLockHandle {
  readonly lockPath: string;
  readonly token: string;
}

interface ParsedLockMetadata {
  readonly pid?: number | undefined;
  readonly token?: string | undefined;
  readonly createdAt?: number | undefined;
}

export type LedgerFileMutationPlan<T> =
  | {
      readonly write: false;
      readonly result: T;
    }
  | {
      readonly write: true;
      readonly nextEntries: readonly PersistedOutboundIntentEntry[];
      readonly result: T;
    };

export type LedgerFileMutationOutcome<T> =
  | {
      readonly locked: true;
      readonly wrote: boolean;
      readonly result: T;
      readonly diskEntries: readonly PersistedOutboundIntentEntry[];
    }
  | {
      readonly locked: false;
      readonly wrote: false;
    };

function sleepSyncMs(ms: number): void {
  Atomics.wait(LOCK_SLEEP_BUFFER, 0, 0, Math.max(1, ms));
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLockMetadata(lockPath: string): ParsedLockMetadata | undefined {
  try {
    const stat = lstatSync(lockPath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 4096) {
      return undefined;
    }
    const raw = readFileSync(lockPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return undefined;
    const pid =
      typeof parsed.pid === "number" &&
      Number.isSafeInteger(parsed.pid) &&
      parsed.pid > 0
        ? parsed.pid
        : undefined;
    const token =
      typeof parsed.token === "string" && parsed.token.trim()
        ? parsed.token.trim()
        : undefined;
    const createdAt =
      typeof parsed.createdAt === "number" &&
      Number.isSafeInteger(parsed.createdAt) &&
      parsed.createdAt > 0
        ? parsed.createdAt
        : undefined;
    return { pid, token, createdAt };
  } catch {
    return undefined;
  }
}

function isStaleLockFile(lockPath: string, stat: Stats): boolean {
  const ageMs = Date.now() - stat.mtimeMs;
  if (ageMs > LOCK_STALE_MS) {
    return true;
  }
  const meta = readLockMetadata(lockPath);
  if (!meta) {
    return ageMs > LOCK_UNREADABLE_GRACE_MS;
  }
  if (meta.token && activeLocalLockTokens.has(meta.token)) {
    return false;
  }
  if (
    meta.createdAt !== undefined &&
    Date.now() - meta.createdAt > LOCK_STALE_MS
  ) {
    return true;
  }
  if (
    meta.pid !== undefined &&
    meta.pid !== process.pid &&
    !isProcessAlive(meta.pid)
  ) {
    return true;
  }
  return false;
}

function tryEvictStaleLockFile(lockPath: string): void {
  const stalePath = `${lockPath}.stale.${String(process.pid)}.${randomUUID()}`;
  try {
    renameSync(lockPath, stalePath);
  } catch {
    return;
  }
  try {
    rmSync(stalePath, { force: true });
  } catch {
    // Best-effort cleanup of evicted stale lock.
  }
}

function acquireLedgerFileLock(
  filePath: string,
  logger?: JsonLogger,
): LedgerFileLockHandle | undefined {
  try {
    const existingTarget = lstatSync(filePath);
    if (existingTarget.isSymbolicLink()) {
      logger?.log("warn", "channels.outbound_intent_ledger_symlink_refused", {
        path: filePath,
      });
      return undefined;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      logger?.log("warn", "channels.outbound_intent_ledger_lock_failed", {
        error: String(err),
      });
      return undefined;
    }
  }

  const dir = path.dirname(filePath);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Best-effort on platforms where POSIX mode bits are unsupported.
    }
  } catch (err) {
    logger?.log("warn", "channels.outbound_intent_ledger_lock_failed", {
      error: String(err),
    });
    return undefined;
  }

  const lockPath = `${filePath}.lock`;
  const token = randomUUID();
  const openFlags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
  const deadlineMs = Date.now() + LOCK_ACQUIRE_TIMEOUT_MS;
  let waitMs = LOCK_RETRY_INITIAL_MS;

  while (true) {
    let fd: number | undefined;
    try {
      fd = openSync(lockPath, openFlags, 0o600);
      try {
        fchmodSync(fd, 0o600);
      } catch {
        // Best-effort on platforms without fchmod.
      }
      const payload = JSON.stringify({
        pid: process.pid,
        token,
        createdAt: Date.now(),
      });
      writeFileSync(fd, payload, "utf8");
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      activeLocalLockTokens.add(token);
      return { lockPath, token };
    } catch (err) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close failure on lock creation error.
        }
        try {
          rmSync(lockPath, { force: true });
        } catch {
          // Ignore cleanup failure on lock creation error.
        }
      }
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        logger?.log("warn", "channels.outbound_intent_ledger_lock_failed", {
          error: String(err),
        });
        return undefined;
      }
      let stat: Stats;
      try {
        stat = lstatSync(lockPath);
      } catch (statErr) {
        if ((statErr as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
        logger?.log("warn", "channels.outbound_intent_ledger_lock_failed", {
          error: String(statErr),
        });
        return undefined;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        logger?.log("warn", "channels.outbound_intent_ledger_symlink_refused", {
          path: lockPath,
        });
        return undefined;
      }
      if (isStaleLockFile(lockPath, stat)) {
        tryEvictStaleLockFile(lockPath);
        continue;
      }
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        logger?.log("warn", "channels.outbound_intent_ledger_lock_timeout", {
          path: filePath,
        });
        return undefined;
      }
      sleepSyncMs(Math.min(waitMs, remainingMs));
      waitMs = Math.min(waitMs * 2, LOCK_RETRY_MAX_MS);
    }
  }
}

function releaseLedgerFileLock(handle: LedgerFileLockHandle): void {
  activeLocalLockTokens.delete(handle.token);
  try {
    const meta = readLockMetadata(handle.lockPath);
    if (meta?.token === handle.token) {
      rmSync(handle.lockPath, { force: true });
    }
  } catch {
    // Ignore cleanup errors on lock release.
  }
}

function writeOutboundIntentLedgerFileUnlocked(
  filePath: string,
  entries: readonly PersistedOutboundIntentEntry[],
  logger?: JsonLogger,
): boolean {
  try {
    if (entries.length === 0) {
      try {
        const stat = lstatSync(filePath);
        if (stat.isSymbolicLink()) {
          logger?.log(
            "warn",
            "channels.outbound_intent_ledger_symlink_refused",
            {
              path: filePath,
            },
          );
          return false;
        }
        rmSync(filePath, { force: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
      }
      return true;
    }

    const dir = path.dirname(filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Best-effort on platforms where POSIX mode bits are unsupported.
    }

    try {
      const existing = lstatSync(filePath);
      if (existing.isSymbolicLink()) {
        logger?.log("warn", "channels.outbound_intent_ledger_symlink_refused", {
          path: filePath,
        });
        return false;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    const sanitizedEntries: PersistedOutboundIntentEntry[] = [];
    for (const entry of entries) {
      const sanitized = sanitizeEntryForDisk(entry);
      if (sanitized) {
        sanitizedEntries.push(sanitized);
      }
    }
    if (sanitizedEntries.length === 0) {
      try {
        const stat = lstatSync(filePath);
        if (!stat.isSymbolicLink()) {
          rmSync(filePath, { force: true });
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
      }
      return true;
    }

    const payload = `${JSON.stringify(
      {
        version: LEDGER_FILE_VERSION,
        entries: sanitizedEntries,
      },
      null,
      2,
    )}\n`;

    const tmpPath = `${filePath}.${String(process.pid)}.${randomUUID()}.tmp`;
    const openFlags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
    let fd: number | undefined;
    try {
      fd = openSync(tmpPath, openFlags, 0o600);
      try {
        fchmodSync(fd, 0o600);
      } catch {
        // Best-effort on platforms without fchmod.
      }
      writeFileSync(fd, payload, "utf8");
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(tmpPath, filePath);
      return true;
    } catch (err) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close errors on failure cleanup.
        }
      }
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Ignore temp file cleanup errors.
      }
      throw err;
    }
  } catch (err) {
    logger?.log("warn", "channels.outbound_intent_ledger_save_failed", {
      error: String(err),
    });
    return false;
  }
}

/**
 * Executes a cross-process serialized read-modify-write (RMW) transaction on
 * the local handoff file guarded by an `O_CREAT|O_EXCL` same-directory lock
 * with stale-lock eviction. Re-reads the latest on-disk entries under lock,
 * invokes `updater`, and atomically writes (`0600` + `fsync` + rename) only
 * when `updater` returns `write: true`. Fails closed without touching the file
 * if the lock cannot be acquired or a symlink is encountered.
 */
export function mutateOutboundIntentLedgerFile<T>(
  filePath: string,
  updater: (
    diskEntries: readonly PersistedOutboundIntentEntry[],
  ) => LedgerFileMutationPlan<T>,
  logger?: JsonLogger,
): LedgerFileMutationOutcome<T> {
  const lock = acquireLedgerFileLock(filePath, logger);
  if (!lock) {
    return { locked: false, wrote: false };
  }
  try {
    const diskEntries = loadOutboundIntentLedgerFile(filePath, logger);
    const plan = updater(diskEntries);
    if (!plan.write) {
      return {
        locked: true,
        wrote: false,
        result: plan.result,
        diskEntries,
      };
    }
    const wrote = writeOutboundIntentLedgerFileUnlocked(
      filePath,
      plan.nextEntries,
      logger,
    );
    return {
      locked: true,
      wrote,
      result: plan.result,
      diskEntries: wrote ? plan.nextEntries : diskEntries,
    };
  } finally {
    releaseLedgerFileLock(lock);
  }
}

/**
 * Atomically persists pending outbound intent settlement entries with strict
 * `0600` permissions, `fsync`, and atomic rename under the shared handoff file
 * lock. Deletes the handoff file immediately when `entries` is empty so settled
 * state leaves zero residue.
 */
export function saveOutboundIntentLedgerFile(
  filePath: string,
  entries: readonly PersistedOutboundIntentEntry[],
  logger?: JsonLogger,
): void {
  if (entries.length === 0) {
    try {
      lstatSync(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
    }
  }
  mutateOutboundIntentLedgerFile(
    filePath,
    () => ({
      write: true,
      nextEntries: entries,
      result: undefined,
    }),
    logger,
  );
}
