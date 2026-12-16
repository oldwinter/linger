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
} from "node:fs";
import path from "node:path";

import { isRecord } from "@linger/service-kit";
import type { JsonLogger } from "@linger/service-kit/node";

import type { ChannelRuntimeStatus } from "./adapter.js";
import {
  parseOutboundEventProgress,
  stripTransientOutboundProgressFields,
  type OutboundEventProgress,
  type PendingOutboundFailureReport,
} from "./outbound-progress.js";

const LEDGER_FILE_VERSION = 1;
const MAX_LEDGER_FILE_BYTES = 2 * 1024 * 1024;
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

export interface PersistedOutboundIntentEntry {
  readonly bindingId: string;
  readonly roomId: string;
  readonly roomEpoch?: number | undefined;
  readonly intentId: string;
  readonly kind: "zero_post_revoke" | "post_2xx_checkpoint";
  readonly confirmedProgress: OutboundEventProgress;
  readonly failureReport?: PendingOutboundFailureReport | undefined;
  readonly updatedAt: number;
}

function sanitizeActiveCardRef(
  raw: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const decisionId =
    typeof raw.decisionId === "string" ? raw.decisionId.trim() : "";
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
  const channelId =
    typeof raw.channelId === "string" && raw.channelId.trim()
      ? raw.channelId.trim()
      : undefined;
  return {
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

function parsePersistedEntry(
  raw: unknown,
): PersistedOutboundIntentEntry | undefined {
  if (!isRecord(raw)) return undefined;
  const bindingId =
    typeof raw.bindingId === "string" ? raw.bindingId.trim() : "";
  const roomId = typeof raw.roomId === "string" ? raw.roomId.trim() : "";
  const intentId = typeof raw.intentId === "string" ? raw.intentId.trim() : "";
  const kind =
    raw.kind === "zero_post_revoke" || raw.kind === "post_2xx_checkpoint"
      ? raw.kind
      : undefined;
  if (!bindingId || !roomId || !intentId || !kind) return undefined;
  const roomEpoch =
    raw.roomEpoch === undefined
      ? undefined
      : typeof raw.roomEpoch === "number" &&
          Number.isSafeInteger(raw.roomEpoch) &&
          raw.roomEpoch >= 0
        ? raw.roomEpoch
        : null;
  if (roomEpoch === null) return undefined;
  const parsedProgress = parseOutboundEventProgress(raw.confirmedProgress);
  if (!parsedProgress || parsedProgress.roomId !== roomId) return undefined;
  const confirmedProgress = sanitizeConfirmedProgressForDisk(parsedProgress);
  const failureReport = sanitizeFailureReportForDisk(raw.failureReport);
  const updatedAt =
    typeof raw.updatedAt === "number" &&
    Number.isSafeInteger(raw.updatedAt) &&
    raw.updatedAt > 0
      ? raw.updatedAt
      : Date.now();
  return {
    bindingId,
    roomId,
    ...(roomEpoch !== undefined ? { roomEpoch } : {}),
    intentId,
    kind,
    confirmedProgress,
    ...(failureReport ? { failureReport } : {}),
    updatedAt,
  };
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

/**
 * Atomically persists pending outbound intent settlement entries with strict
 * `0600` permissions, `fsync`, and atomic rename. Deletes the handoff file
 * immediately when `entries` is empty so settled state leaves zero residue.
 */
export function saveOutboundIntentLedgerFile(
  filePath: string,
  entries: readonly PersistedOutboundIntentEntry[],
  logger?: JsonLogger,
): void {
  try {
    if (entries.length === 0) {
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
      return;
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
        return;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    const sanitizedEntries = entries.map((entry) => {
      const safeProgress = sanitizeConfirmedProgressForDisk(
        entry.confirmedProgress,
      );
      const safeFailure = sanitizeFailureReportForDisk(entry.failureReport);
      return {
        bindingId: entry.bindingId,
        roomId: entry.roomId,
        ...(entry.roomEpoch !== undefined
          ? { roomEpoch: entry.roomEpoch }
          : {}),
        intentId: entry.intentId,
        kind: entry.kind,
        confirmedProgress: safeProgress,
        ...(safeFailure ? { failureReport: safeFailure } : {}),
        updatedAt: entry.updatedAt,
      };
    });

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
  }
}
