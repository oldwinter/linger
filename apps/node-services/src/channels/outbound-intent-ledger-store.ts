import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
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
const MAX_LEDGER_ENTRY_BYTES = 256 * 1024;
const MAX_SAFE_ID_LEN = 256;
const FILENAME_HASH_HEX_LEN = 24;
const WATCH_FALLBACK_KEY = "__foreign_intent_watch__";
const READBACK_FALLBACK_KEY = "__conflict_readback__";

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

export interface PersistedOwnerArmedIntentEntry {
  readonly kind: "owner_armed";
  readonly bindingId: string;
  readonly roomId: string;
  readonly roomSeq: number;
  readonly roomEpoch?: number | undefined;
  readonly intentId: string;
  readonly ownerInstanceId?: string | undefined;
  readonly ownerPid?: number | undefined;
  readonly ownerHost?: string | undefined;
  readonly updatedAt: number;
}

export interface OwnerArmedClaimRecord {
  readonly claimedByInstanceId: string;
  readonly claimedByPid: number;
  readonly claimedByHost: string;
  readonly previousOwnerInstanceId: string;
  readonly bindingId: string;
  readonly roomId: string;
  readonly roomEpoch?: number | undefined;
  readonly intentId: string;
  readonly claimedAt: number;
}

export type OwnerArmedClaimResult =
  | {
      readonly status: "claimed";
      readonly entry: PersistedOwnerArmedIntentEntry;
    }
  | { readonly status: "not_claimed" };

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
  | PersistedOwnerArmedIntentEntry
  | PersistedPendingWriteIntentEntry
  | PersistedForeignWatchIntentEntry
  | PersistedNeedsReadbackIntentEntry;

export type LedgerEntryWriteResult =
  | { readonly status: "written"; readonly filePath: string }
  | { readonly status: "failed"; readonly error: unknown };

export type LedgerEntryDeleteResult =
  | { readonly status: "deleted"; readonly filePath: string }
  | { readonly status: "already_absent"; readonly filePath: string }
  | { readonly status: "failed"; readonly error: unknown };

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

function hashIdentityPart(value: string): string {
  return createHash("sha256")
    .update(value, "utf8")
    .digest("hex")
    .slice(0, FILENAME_HASH_HEX_LEN);
}

function formatEpochPart(roomEpoch: number | undefined): string {
  return roomEpoch !== undefined ? `e${String(roomEpoch)}` : "eu";
}

/**
 * Derives the isolated per-entry ledger directory (`<persistPath>.d`) from the
 * configured ledger path so every owner and watcher record lives in its own
 * independent atomic `0600` file with zero shared-file lock contention.
 */
export function resolveOutboundIntentLedgerDir(persistPath: string): string {
  return `${persistPath}.d`;
}

/** Builds the deterministic per-entry filename for an owner record. */
export function buildOwnerIntentEntryFilename(
  bindingId: string,
  roomId: string,
  roomEpoch: number | undefined,
  intentId: string,
): string {
  return `owner__${hashIdentityPart(bindingId)}__${hashIdentityPart(roomId)}__${formatEpochPart(roomEpoch)}__${hashIdentityPart(intentId)}.json`;
}

/** Builds the deterministic exclusive takeover claim filename for a dead owner. */
export function buildOwnerClaimFilename(
  bindingId: string,
  roomId: string,
  roomEpoch: number | undefined,
  intentId: string,
  previousOwnerInstanceId: string,
): string {
  return `claim__${hashIdentityPart(bindingId)}__${hashIdentityPart(roomId)}__${formatEpochPart(roomEpoch)}__${hashIdentityPart(intentId)}__${hashIdentityPart(previousOwnerInstanceId)}.claim`;
}

/**
 * Checks whether a local OS PID is still alive (or cannot be proven dead).
 * Fails closed (`true`) on `EPERM` or any non-`ESRCH` error; returns `false`
 * ONLY when `process.kill(pid, 0)` explicitly reports `ESRCH` (or invalid PID).
 */
export function isLocalProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code !== "ESRCH";
  }
}

/** Builds the deterministic per-entry filename for an observer watch record. */
export function buildWatchIntentEntryFilename(
  bindingId: string,
  roomId: string,
  roomEpoch: number | undefined,
  targetIntentId: string,
): string {
  return `watch__${hashIdentityPart(bindingId)}__${hashIdentityPart(roomId)}__${formatEpochPart(roomEpoch)}__${hashIdentityPart(targetIntentId)}.json`;
}

/** Returns the exact isolated filename owning `entry` inside `<persistPath>.d/`. */
export function buildOutboundIntentEntryFilename(
  entry: PersistedOutboundIntentEntry,
): string {
  switch (entry.kind) {
    case "foreign_watch": {
      const target =
        entry.observedIntentId ||
        entry.conflictedIntentId ||
        WATCH_FALLBACK_KEY;
      return buildWatchIntentEntryFilename(
        entry.bindingId,
        entry.roomId,
        entry.roomEpoch,
        target,
      );
    }
    case "needs_readback": {
      if (entry.conflictedIntentId) {
        return buildOwnerIntentEntryFilename(
          entry.bindingId,
          entry.roomId,
          entry.roomEpoch,
          entry.conflictedIntentId,
        );
      }
      return buildWatchIntentEntryFilename(
        entry.bindingId,
        entry.roomId,
        entry.roomEpoch,
        READBACK_FALLBACK_KEY,
      );
    }
    case "owner_armed":
    case "zero_post_revoke":
    case "post_2xx_checkpoint":
      return buildOwnerIntentEntryFilename(
        entry.bindingId,
        entry.roomId,
        entry.roomEpoch,
        entry.intentId,
      );
    default: {
      const _exhaustive: never = entry;
      return _exhaustive;
    }
  }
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

  if (raw.kind === "owner_armed") {
    const roomSeq = sanitizeOptionalPositiveInt(raw.roomSeq);
    const intentId = sanitizeId(raw.intentId);
    if (roomSeq === undefined || !intentId) return undefined;
    const ownerInstanceId = sanitizeId(raw.ownerInstanceId);
    const ownerPid = sanitizeOptionalPositiveInt(raw.ownerPid);
    const ownerHost = sanitizeId(raw.ownerHost);
    return {
      kind: "owner_armed",
      bindingId,
      roomId,
      roomSeq,
      ...(roomEpoch !== undefined ? { roomEpoch } : {}),
      intentId,
      ...(ownerInstanceId ? { ownerInstanceId } : {}),
      ...(ownerPid !== undefined ? { ownerPid } : {}),
      ...(ownerHost ? { ownerHost } : {}),
      updatedAt,
    };
  }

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
    case "owner_armed": {
      const roomSeq = sanitizeOptionalPositiveInt(entry.roomSeq);
      const intentId = sanitizeId(entry.intentId);
      if (roomSeq === undefined || !intentId) return undefined;
      const ownerInstanceId = sanitizeId(entry.ownerInstanceId);
      const ownerPid = sanitizeOptionalPositiveInt(entry.ownerPid);
      const ownerHost = sanitizeId(entry.ownerHost);
      return {
        kind: "owner_armed",
        bindingId,
        roomId,
        roomSeq,
        ...(roomEpoch !== undefined ? { roomEpoch } : {}),
        intentId,
        ...(ownerInstanceId ? { ownerInstanceId } : {}),
        ...(ownerPid !== undefined ? { ownerPid } : {}),
        ...(ownerHost ? { ownerHost } : {}),
        updatedAt: entry.updatedAt,
      };
    }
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

function fsyncDirectoryBestEffort(dirPath: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dirPath, constants.O_RDONLY);
    fsyncSync(fd);
  } catch {
    // Directory fsync is unsupported on some platforms/filesystems (e.g. Windows).
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function ensureLedgerDirectory(
  persistPath: string,
  logger?: JsonLogger,
):
  | { readonly ok: true; readonly dirPath: string }
  | { readonly ok: false; readonly error: unknown } {
  const dirPath = resolveOutboundIntentLedgerDir(persistPath);
  try {
    try {
      const stat = lstatSync(dirPath);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        const err = new Error(
          `Refusing non-directory or symlink ledger directory: ${dirPath}`,
        );
        logger?.log("warn", "channels.outbound_intent_ledger_symlink_refused", {
          path: dirPath,
        });
        return { ok: false, error: err };
      }
    } catch (statErr) {
      if ((statErr as NodeJS.ErrnoException).code !== "ENOENT") {
        throw statErr;
      }
      mkdirSync(dirPath, { recursive: true, mode: 0o700 });
      try {
        chmodSync(dirPath, 0o700);
      } catch {
        // Best-effort on platforms where POSIX mode bits are unsupported.
      }
      const createdStat = lstatSync(dirPath);
      if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
        const err = new Error(
          `Refusing non-directory or symlink ledger directory: ${dirPath}`,
        );
        logger?.log("warn", "channels.outbound_intent_ledger_symlink_refused", {
          path: dirPath,
        });
        return { ok: false, error: err };
      }
    }
    return { ok: true, dirPath };
  } catch (err) {
    logger?.log("warn", "channels.outbound_intent_ledger_save_failed", {
      error: String(err),
    });
    return { ok: false, error: err };
  }
}

/**
 * Atomically persists one isolated ledger entry to `<persistPath>.d/<filename>`
 * using a unique temp file (`0600` + `fsync` + `rename` + dir `fsync`). Never
 * acquires a shared cross-entry lock and never touches any other entry file.
 */
export function writeOutboundIntentLedgerEntry(
  persistPath: string,
  entry: PersistedOutboundIntentEntry,
  logger?: JsonLogger,
): LedgerEntryWriteResult {
  const sanitized = sanitizeEntryForDisk(entry);
  if (!sanitized) {
    return {
      status: "failed",
      error: new Error("Refusing to persist invalid outbound intent entry"),
    };
  }
  const ensured = ensureLedgerDirectory(persistPath, logger);
  if (!ensured.ok) {
    return { status: "failed", error: ensured.error };
  }
  const filename = buildOutboundIntentEntryFilename(sanitized);
  const targetPath = path.join(ensured.dirPath, filename);
  try {
    try {
      const existing = lstatSync(targetPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        const err = new Error(
          `Refusing symlink or non-file ledger entry: ${targetPath}`,
        );
        logger?.log("warn", "channels.outbound_intent_ledger_symlink_refused", {
          path: targetPath,
        });
        return { status: "failed", error: err };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    const payload = `${JSON.stringify(
      {
        version: LEDGER_FILE_VERSION,
        entry: sanitized,
      },
      null,
      2,
    )}\n`;

    const tmpPath = `${targetPath}.${String(process.pid)}.${randomUUID()}.tmp`;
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
      renameSync(tmpPath, targetPath);
      fsyncDirectoryBestEffort(ensured.dirPath);
      return { status: "written", filePath: targetPath };
    } catch (err) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close errors during cleanup.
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
    return { status: "failed", error: err };
  }
}

function parseOwnerArmedClaimRecord(
  raw: unknown,
): OwnerArmedClaimRecord | undefined {
  if (!isRecord(raw)) return undefined;
  const claimedByInstanceId = sanitizeId(raw.claimedByInstanceId);
  const claimedByPid = sanitizeOptionalPositiveInt(raw.claimedByPid);
  const claimedByHost = sanitizeId(raw.claimedByHost);
  const previousOwnerInstanceId = sanitizeId(raw.previousOwnerInstanceId);
  const bindingId = sanitizeId(raw.bindingId);
  const roomId = sanitizeId(raw.roomId);
  const roomEpoch = sanitizeOptionalRoomEpoch(raw.roomEpoch);
  const intentId = sanitizeId(raw.intentId);
  const claimedAt = sanitizeOptionalPositiveInt(raw.claimedAt);
  if (
    !claimedByInstanceId ||
    claimedByPid === undefined ||
    !claimedByHost ||
    !previousOwnerInstanceId ||
    !bindingId ||
    !roomId ||
    roomEpoch === null ||
    !intentId ||
    claimedAt === undefined
  ) {
    return undefined;
  }
  return {
    claimedByInstanceId,
    claimedByPid,
    claimedByHost,
    previousOwnerInstanceId,
    bindingId,
    roomId,
    ...(roomEpoch !== undefined ? { roomEpoch } : {}),
    intentId,
    claimedAt,
  };
}

function readOwnerArmedClaimFile(
  filePath: string,
): OwnerArmedClaimRecord | undefined {
  try {
    const stat = lstatSync(filePath);
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > MAX_LEDGER_ENTRY_BYTES
    ) {
      return undefined;
    }
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return parseOwnerArmedClaimRecord(parsed);
  } catch {
    return undefined;
  }
}

function cleanupOwnerClaimFilesByPrefixBestEffort(
  dirPath: string,
  prefix: string,
  expectedBindingId?: string,
): void {
  try {
    const dirStat = lstatSync(dirPath);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
    let unlinkedAny = false;
    for (const name of readdirSync(dirPath)) {
      if (!name.startsWith(prefix) || !name.endsWith(".claim")) {
        continue;
      }
      const fullPath = path.join(dirPath, name);
      try {
        const stat = lstatSync(fullPath);
        if (stat.isSymbolicLink() || !stat.isFile()) continue;
        if (expectedBindingId !== undefined) {
          const parsed = readOwnerArmedClaimFile(fullPath);
          if (!parsed || parsed.bindingId !== expectedBindingId) continue;
        }
        unlinkSync(fullPath);
        unlinkedAny = true;
      } catch {
        // Best-effort cleanup of completed takeover claim markers.
      }
    }
    if (unlinkedAny) {
      fsyncDirectoryBestEffort(dirPath);
    }
  } catch {
    // Ignore directory read errors during best-effort claim cleanup.
  }
}

const MAX_OWNER_CLAIM_CHAIN_HOPS = 8;

export interface OwnerClaimAtomicPublishIo {
  readonly writeFileSync?: typeof writeFileSync;
  readonly fsyncSync?: typeof fsyncSync;
  readonly linkSync?: typeof linkSync;
}

/**
 * Atomically publishes an exclusive takeover claim file via temp-file + `0600`
 * + full JSON write + `fsync` + POSIX `link(2)` + dir `fsync`, unlinking the
 * temp path in `finally` regardless of outcome so a crash or `ENOSPC` mid-write
 * can NEVER leave a 0-byte or truncated poison `.claim` file at `claimPath`.
 */
function publishExclusiveClaimFileAtomic(
  dirPath: string,
  claimPath: string,
  payload: string,
  io?: OwnerClaimAtomicPublishIo,
): void {
  const tmpPath = `${claimPath}.${String(process.pid)}.${randomUUID()}.tmp`;
  const openFlags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
  const doWrite = io?.writeFileSync ?? writeFileSync;
  const doFsync = io?.fsyncSync ?? fsyncSync;
  const doLink = io?.linkSync ?? linkSync;
  let fd: number | undefined;
  let tmpCreated = false;
  try {
    fd = openSync(tmpPath, openFlags, 0o600);
    tmpCreated = true;
    try {
      fchmodSync(fd, 0o600);
    } catch {
      // Best-effort on platforms without fchmod.
    }
    doWrite(fd, payload, "utf8");
    doFsync(fd);
    closeSync(fd);
    fd = undefined;
    doLink(tmpPath, claimPath);
    fsyncDirectoryBestEffort(dirPath);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    if (tmpCreated) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore temp file cleanup errors.
      }
    }
  }
}

/**
 * Attempts an atomic, exclusive (temp-file + `fsync` + POSIX `link(2)`)
 * takeover of an `owner_armed` orphan ONLY after `isOwnerProvablyDead` verifies
 * the prior owner ran on this host and is provably dead (e.g. `ESRCH` and not
 * in the process-local active instance registry). At most one contender wins
 * per dead owner generation; all losers or unproven owners fail closed.
 */
export function tryClaimDeadOwnerArmedEntry(
  persistPath: string,
  onDisk: PersistedOwnerArmedIntentEntry,
  claimant: {
    readonly instanceId: string;
    readonly pid: number;
    readonly host: string;
  },
  isOwnerProvablyDead: (owner: {
    readonly instanceId: string;
    readonly pid: number;
    readonly host: string;
  }) => boolean,
  logger?: JsonLogger,
  claimIo?: OwnerClaimAtomicPublishIo,
): OwnerArmedClaimResult {
  if (
    !onDisk.ownerInstanceId ||
    onDisk.ownerPid === undefined ||
    !onDisk.ownerHost
  ) {
    return { status: "not_claimed" };
  }
  if (
    !isOwnerProvablyDead({
      instanceId: onDisk.ownerInstanceId,
      pid: onDisk.ownerPid,
      host: onDisk.ownerHost,
    })
  ) {
    return { status: "not_claimed" };
  }
  const ensured = ensureLedgerDirectory(persistPath, logger);
  if (!ensured.ok) {
    return { status: "not_claimed" };
  }
  const ownerFilename = buildOwnerIntentEntryFilename(
    onDisk.bindingId,
    onDisk.roomId,
    onDisk.roomEpoch,
    onDisk.intentId,
  );

  let targetDeadOwnerId = onDisk.ownerInstanceId;
  for (let hop = 0; hop < MAX_OWNER_CLAIM_CHAIN_HOPS; hop += 1) {
    const claimFilename = buildOwnerClaimFilename(
      onDisk.bindingId,
      onDisk.roomId,
      onDisk.roomEpoch,
      onDisk.intentId,
      targetDeadOwnerId,
    );
    const claimPath = path.join(ensured.dirPath, claimFilename);
    try {
      const record: OwnerArmedClaimRecord = {
        claimedByInstanceId: claimant.instanceId,
        claimedByPid: claimant.pid,
        claimedByHost: claimant.host,
        previousOwnerInstanceId: targetDeadOwnerId,
        bindingId: onDisk.bindingId,
        roomId: onDisk.roomId,
        ...(onDisk.roomEpoch !== undefined
          ? { roomEpoch: onDisk.roomEpoch }
          : {}),
        intentId: onDisk.intentId,
        claimedAt: Date.now(),
      };
      publishExclusiveClaimFileAtomic(
        ensured.dirPath,
        claimPath,
        `${JSON.stringify(record, null, 2)}\n`,
        claimIo,
      );

      const latest = readOutboundIntentLedgerEntryByFilename(
        persistPath,
        ownerFilename,
        logger,
      );
      if (
        !latest ||
        latest.kind !== "owner_armed" ||
        (latest.ownerInstanceId !== onDisk.ownerInstanceId &&
          latest.ownerInstanceId !== targetDeadOwnerId)
      ) {
        return { status: "not_claimed" };
      }
      const claimedEntry: PersistedOwnerArmedIntentEntry = {
        ...latest,
        ownerInstanceId: claimant.instanceId,
        ownerPid: claimant.pid,
        ownerHost: claimant.host,
        updatedAt: Date.now(),
      };
      const writeRes = writeOutboundIntentLedgerEntry(
        persistPath,
        claimedEntry,
        logger,
      );
      if (writeRes.status !== "written") {
        return { status: "not_claimed" };
      }
      return { status: "claimed", entry: claimedEntry };
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") {
        return { status: "not_claimed" };
      }
      const existingClaim = readOwnerArmedClaimFile(claimPath);
      if (!existingClaim) {
        return { status: "not_claimed" };
      }
      if (existingClaim.claimedByInstanceId === claimant.instanceId) {
        const latest = readOutboundIntentLedgerEntryByFilename(
          persistPath,
          ownerFilename,
          logger,
        );
        if (
          latest?.kind === "owner_armed" &&
          (latest.ownerInstanceId === onDisk.ownerInstanceId ||
            latest.ownerInstanceId === targetDeadOwnerId ||
            latest.ownerInstanceId === claimant.instanceId)
        ) {
          const claimedEntry: PersistedOwnerArmedIntentEntry = {
            ...latest,
            ownerInstanceId: claimant.instanceId,
            ownerPid: claimant.pid,
            ownerHost: claimant.host,
            updatedAt: Date.now(),
          };
          const writeRes = writeOutboundIntentLedgerEntry(
            persistPath,
            claimedEntry,
            logger,
          );
          if (writeRes.status === "written") {
            return { status: "claimed", entry: claimedEntry };
          }
        }
        return { status: "not_claimed" };
      }
      if (
        !isOwnerProvablyDead({
          instanceId: existingClaim.claimedByInstanceId,
          pid: existingClaim.claimedByPid,
          host: existingClaim.claimedByHost,
        })
      ) {
        return { status: "not_claimed" };
      }
      targetDeadOwnerId = existingClaim.claimedByInstanceId;
    }
  }
  return { status: "not_claimed" };
}

/**
 * Deletes ONLY the exact entry file `<persistPath>.d/<filename>`, returning an
 * explicit discriminated status distinguishing `deleted` / `already_absent`
 * from real filesystem failures (`failed`).
 */
export function deleteOutboundIntentLedgerEntryByFilename(
  persistPath: string,
  filename: string,
  logger?: JsonLogger,
): LedgerEntryDeleteResult {
  const dirPath = resolveOutboundIntentLedgerDir(persistPath);
  const targetPath = path.join(dirPath, filename);
  const ownerClaimPrefix =
    filename.startsWith("owner__") && filename.endsWith(".json")
      ? `claim__${filename.slice("owner__".length, -".json".length)}__`
      : undefined;
  try {
    let dirStat;
    try {
      dirStat = lstatSync(dirPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { status: "already_absent", filePath: targetPath };
      }
      throw err;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      const err = new Error(
        `Refusing non-directory or symlink ledger directory: ${dirPath}`,
      );
      logger?.log("warn", "channels.outbound_intent_ledger_symlink_refused", {
        path: dirPath,
      });
      return { status: "failed", error: err };
    }
    let stat;
    try {
      stat = lstatSync(targetPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        if (ownerClaimPrefix) {
          cleanupOwnerClaimFilesByPrefixBestEffort(dirPath, ownerClaimPrefix);
        }
        return { status: "already_absent", filePath: targetPath };
      }
      throw err;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      const err = new Error(
        `Refusing to unlink symlink or non-file ledger entry: ${targetPath}`,
      );
      logger?.log("warn", "channels.outbound_intent_ledger_symlink_refused", {
        path: targetPath,
      });
      return { status: "failed", error: err };
    }
    try {
      unlinkSync(targetPath);
    } catch (unlinkErr) {
      if ((unlinkErr as NodeJS.ErrnoException).code === "ENOENT") {
        if (ownerClaimPrefix) {
          cleanupOwnerClaimFilesByPrefixBestEffort(dirPath, ownerClaimPrefix);
        }
        return { status: "already_absent", filePath: targetPath };
      }
      throw unlinkErr;
    }
    if (ownerClaimPrefix) {
      cleanupOwnerClaimFilesByPrefixBestEffort(dirPath, ownerClaimPrefix);
    }
    fsyncDirectoryBestEffort(dirPath);
    return { status: "deleted", filePath: targetPath };
  } catch (err) {
    logger?.log("warn", "channels.outbound_intent_ledger_delete_failed", {
      path: targetPath,
      error: String(err),
    });
    return { status: "failed", error: err };
  }
}

/** Deletes the exact per-entry file corresponding to `entry`. */
export function deleteOutboundIntentLedgerEntry(
  persistPath: string,
  entry: PersistedOutboundIntentEntry,
  logger?: JsonLogger,
): LedgerEntryDeleteResult {
  return deleteOutboundIntentLedgerEntryByFilename(
    persistPath,
    buildOutboundIntentEntryFilename(entry),
    logger,
  );
}

/** Reads and validates a single per-entry ledger file without throwing. */
export function readOutboundIntentLedgerEntryByFilename(
  persistPath: string,
  filename: string,
  logger?: JsonLogger,
): PersistedOutboundIntentEntry | undefined {
  const dirPath = resolveOutboundIntentLedgerDir(persistPath);
  const filePath = path.join(dirPath, filename);
  try {
    let stat;
    try {
      stat = lstatSync(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw err;
    }
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > MAX_LEDGER_ENTRY_BYTES
    ) {
      return undefined;
    }
    const raw = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== LEDGER_FILE_VERSION) {
      return undefined;
    }
    return parsePersistedEntry(parsed.entry);
  } catch (err) {
    logger?.log("warn", "channels.outbound_intent_ledger_load_failed", {
      path: filePath,
      error: String(err),
    });
    return undefined;
  }
}

/** Lists all `.json` entry filenames currently stored in `<persistPath>.d/`. */
export function listOutboundIntentLedgerEntryFiles(
  persistPath: string,
): string[] {
  const dirPath = resolveOutboundIntentLedgerDir(persistPath);
  try {
    const stat = lstatSync(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return [];
    }
    return readdirSync(dirPath)
      .filter((name) => name.endsWith(".json"))
      .sort();
  } catch {
    return [];
  }
}

function loadLegacySingleLedgerFileReadOnly(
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

/**
 * Loads all validated per-entry files from `<persistPath>.d/` (with optional
 * binding-hash filtering) and performs a read-only backward-compatible load of
 * a legacy single file at `persistPath` when present.
 */
export function loadOutboundIntentLedgerEntries(
  persistPath: string,
  options?: {
    readonly bindingIdFilter?: string | undefined;
    readonly includeLegacy?: boolean | undefined;
    readonly logger?: JsonLogger | undefined;
  },
): PersistedOutboundIntentEntry[] {
  const bindingIdFilter = options?.bindingIdFilter?.trim() || undefined;
  const bindingHashToken = bindingIdFilter
    ? `__${hashIdentityPart(bindingIdFilter)}__`
    : undefined;
  const byFilename = new Map<string, PersistedOutboundIntentEntry>();

  const files = listOutboundIntentLedgerEntryFiles(persistPath);
  for (const filename of files) {
    if (bindingHashToken && !filename.includes(bindingHashToken)) {
      continue;
    }
    const entry = readOutboundIntentLedgerEntryByFilename(
      persistPath,
      filename,
      options?.logger,
    );
    if (!entry) continue;
    if (bindingIdFilter && entry.bindingId !== bindingIdFilter) {
      continue;
    }
    byFilename.set(filename, entry);
  }

  if (options?.includeLegacy !== false) {
    const legacy = loadLegacySingleLedgerFileReadOnly(
      persistPath,
      options?.logger,
    );
    for (const entry of legacy) {
      if (bindingIdFilter && entry.bindingId !== bindingIdFilter) {
        continue;
      }
      const filename = buildOutboundIntentEntryFilename(entry);
      if (!byFilename.has(filename)) {
        byFilename.set(filename, entry);
      }
    }
  }

  return [...byFilename.values()];
}

/**
 * Loads all persisted outbound intent entries from the isolated per-entry
 * directory `<filePath>.d/` (plus read-only fallback on legacy `<filePath>`).
 */
export function loadOutboundIntentLedgerFile(
  filePath: string,
  logger?: JsonLogger,
): PersistedOutboundIntentEntry[] {
  return loadOutboundIntentLedgerEntries(filePath, {
    includeLegacy: true,
    logger,
  });
}

/**
 * Unlinks every per-entry file in `<persistPath>.d/` belonging to `bindingId`
 * without touching any unrelated binding's files, returning whether all
 * deletions succeeded.
 */
export function deleteOutboundIntentLedgerEntriesForBinding(
  persistPath: string,
  bindingId: string,
  logger?: JsonLogger,
): {
  readonly ok: boolean;
  readonly deletedCount: number;
  readonly failedCount: number;
} {
  const cleanBindingId = bindingId.trim();
  if (!cleanBindingId) {
    return { ok: true, deletedCount: 0, failedCount: 0 };
  }
  const bindingHashToken = `__${hashIdentityPart(cleanBindingId)}__`;
  const files = listOutboundIntentLedgerEntryFiles(persistPath);
  let deletedCount = 0;
  let failedCount = 0;
  for (const filename of files) {
    if (!filename.includes(bindingHashToken)) {
      continue;
    }
    const parsed = readOutboundIntentLedgerEntryByFilename(
      persistPath,
      filename,
      logger,
    );
    if (!parsed || parsed.bindingId !== cleanBindingId) {
      continue;
    }
    const res = deleteOutboundIntentLedgerEntryByFilename(
      persistPath,
      filename,
      logger,
    );
    if (res.status === "deleted") {
      deletedCount += 1;
    } else if (res.status === "failed") {
      failedCount += 1;
    }
  }
  cleanupOwnerClaimFilesByPrefixBestEffort(
    resolveOutboundIntentLedgerDir(persistPath),
    `claim__${hashIdentityPart(cleanBindingId)}__`,
    cleanBindingId,
  );
  return {
    ok: failedCount === 0,
    deletedCount,
    failedCount,
  };
}
