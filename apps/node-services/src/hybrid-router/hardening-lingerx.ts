import { randomUUID } from "node:crypto";
import { lstat, rename } from "node:fs/promises";
import path from "node:path";

import { errorMessage, isNodeError } from "@linger/service-kit";
import { managedPiModelSource } from "@linger/service-kit/local-pi-model";

import { redactSensitiveText } from "../sensitive-text.js";
import type { UsageLocalRuntimeType } from "../usage-totals.js";

const DIRECT_LOCAL_MODEL_PREFIXES = [
  "omlx/",
  "omlx:",
  "local/",
  "local:",
] as const;

const CLOUD_ONLY_RUNTIMES = new Set<UsageLocalRuntimeType>([
  "codex",
  "claude",
  "antigravity",
  "gemini",
]);

const UNAVAILABLE_MODEL_STATUSES = new Set([
  "idle",
  "unloaded",
  "loading",
  "unloading",
  "stopped",
  "error",
  "failed",
  "evicted",
  "offline",
  "unavailable",
]);

const POSIX_HOST_PATH_RE =
  /(?<![A-Za-z0-9:.-])\/(?:Users|home|private|var|tmp|etc|opt|root|Volumes|mnt|srv|Library|Applications|System|proc|sys)(?:\/[^\s'",;)}\]]+)+/gu;
const WINDOWS_DRIVE_PATH_RE =
  /\b[A-Za-z]:\\(?:[^\s'",;)}\]]+\\)*[^\s'",;)}\]]+/gu;
const WINDOWS_UNC_PATH_RE = /\\\\[A-Za-z0-9._-]+\\[^\s'",;)}\]]+/gu;
const INLINE_STACK_FRAME_RE =
  /\s*\bat\s+(?:[^\r\n()]+?\s*\([^)\r\n]*:[0-9]+:[0-9]+\)|[^\s\r\n()]+:[0-9]+:[0-9]+)/gu;

const MAX_PERSISTED_ISO_LENGTH = 64;

/** Upper USD bound that keeps micro-dollar integer rounding within Number.MAX_SAFE_INTEGER. */
export const MAX_SAFE_LEDGER_USD = 1_000_000_000;

export interface BoundedStreamReadOptions {
  readonly signal?: AbortSignal;
  readonly onLimitExceeded?: (maxBytes: number) => Error;
}

/**
 * Strips stack-trace frames and POSIX/Windows host filesystem paths so
 * external HTTP error payloads and structured logs never disclose local paths.
 */
export function redactHostPathsAndStacks(value: string): string {
  const withoutStackLines = value
    .split(/\r?\n/u)
    .filter((line) => !/^\s*at\s+/u.test(line))
    .join(" ");
  return withoutStackLines
    .replace(INLINE_STACK_FRAME_RE, "")
    .replace(POSIX_HOST_PATH_RE, "[Redacted path]")
    .replace(WINDOWS_DRIVE_PATH_RE, "[Redacted path]")
    .replace(WINDOWS_UNC_PATH_RE, "[Redacted path]");
}

/**
 * Redacts explicit runtime secrets, sensitive token patterns, host paths,
 * stack frames, and control characters from an error value.
 */
export function sanitizeHardenedErrorMessage(
  error: unknown,
  maxLength = 300,
  fallback = "Hybrid router request failed",
  extraSecrets?: readonly (string | undefined)[],
): string {
  let raw = errorMessage(error);
  if (extraSecrets) {
    for (const secret of extraSecrets) {
      if (secret && secret.length >= 6) {
        raw = raw.replaceAll(secret, "[Redacted]");
      }
    }
  }
  const redacted = redactHostPathsAndStacks(redactSensitiveText(raw));
  let out = "";
  for (let i = 0; i < redacted.length && out.length < maxLength; i += 1) {
    const code = redacted.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? " " : redacted[i]!;
  }
  const cleaned = out.replace(/\s+/gu, " ").trim();
  return cleaned || fallback;
}

/**
 * Classifies execution target fail-closed: cloud-only runtimes, bare prefixes,
 * and BYOK selectors wrapped under local prefixes always resolve to `"cloud"`.
 */
export function classifyExecutionTargetHardened(
  runtimeType: UsageLocalRuntimeType,
  model?: string,
): "local" | "cloud" {
  if (CLOUD_ONLY_RUNTIMES.has(runtimeType)) {
    return "cloud";
  }
  const normalized = (model ?? "").trim().toLowerCase();
  if (normalized.length === 0) {
    return "cloud";
  }
  const piSource = managedPiModelSource(normalized);
  if (piSource === "byok") {
    return "cloud";
  }
  if (piSource === "local") {
    return "local";
  }
  for (const prefix of DIRECT_LOCAL_MODEL_PREFIXES) {
    if (!normalized.startsWith(prefix)) continue;
    const remainder = normalized.slice(prefix.length).trim();
    if (remainder.length === 0) {
      return "cloud";
    }
    if (
      managedPiModelSource(remainder) === "byok" ||
      remainder.startsWith("localmodels-byok")
    ) {
      return "cloud";
    }
    return "local";
  }
  return "cloud";
}

/** Validates an optional boolean field strictly so non-booleans cannot flip privacy flags. */
export function assertOptionalBooleanField(
  value: unknown,
  fieldName: string,
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`${fieldName} must be a boolean`);
  }
  return value;
}

/** Adds two non-negative integer counts while saturating at Number.MAX_SAFE_INTEGER. */
export function saturatingAddSafeInt(a: number, b: number): number {
  const safeA =
    Number.isFinite(a) && a > 0
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(a))
      : 0;
  const safeB =
    Number.isFinite(b) && b > 0
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(b))
      : 0;
  if (safeA >= Number.MAX_SAFE_INTEGER - safeB) {
    return Number.MAX_SAFE_INTEGER;
  }
  return safeA + safeB;
}

/** Bounds a finite non-negative integer counter to [0, Number.MAX_SAFE_INTEGER]. */
export function clampSafeIntCounter(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}

/** Bounds a USD amount and rounds to micro-dollars without Infinity/NaN overflow. */
export function safeRoundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const clamped = Math.min(MAX_SAFE_LEDGER_USD, value);
  return Math.round(clamped * 1_000_000) / 1_000_000;
}

/** Bounds a USD amount and rounds to cents without Infinity/NaN overflow. */
export function safeRoundSnapshotUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const clamped = Math.min(MAX_SAFE_LEDGER_USD, value);
  return Math.round(clamped * 100) / 100;
}

/** Validates a persisted ISO-8601 timestamp string or returns fallbackIso. */
export function sanitizePersistedIsoTimestamp(
  raw: unknown,
  fallbackIso: string,
): string {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > MAX_PERSISTED_ISO_LENGTH
  ) {
    return fallbackIso;
  }
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return fallbackIso;
  }
  const parsedMs = Date.parse(raw);
  if (!Number.isFinite(parsedMs)) {
    return fallbackIso;
  }
  const date = new Date(parsedMs);
  if (Number.isNaN(date.getTime())) {
    return fallbackIso;
  }
  return date.toISOString();
}

/** Ensures a UTC year fits the 4-digit YYYY-MM ledger bucket format. */
export function assertValidMonthYear(year: number): void {
  if (!Number.isInteger(year) || year < 0 || year > 9999) {
    throw new Error("Timestamp year must be within 0000-9999");
  }
}

/** Reports whether an oMLX model status string represents an unavailable/unloaded state. */
export function isUnavailableModelStatus(statusLower: string): boolean {
  return UNAVAILABLE_MODEL_STATUSES.has(statusLower);
}

/**
 * Races an async operation against an AbortSignal while cleaning up its
 * listener and suppressing unhandled rejections on the abandoned promise.
 */
export async function raceWithAbortSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    promise.catch(() => undefined);
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error("Operation aborted");
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      promise.catch(() => undefined);
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error("Operation aborted"),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * Reads a ReadableStream into a bounded Buffer, copying every chunk so
 * producers that reuse backing buffers cannot corrupt earlier bytes, and
 * honoring AbortSignal cancellation even when the body stream stalls.
 */
export async function readBoundedStreamBytes(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  options: BoundedStreamReadOptions = {},
): Promise<Buffer> {
  const { signal, onLimitExceeded } = options;
  if (signal?.aborted) {
    await stream.cancel().catch(() => undefined);
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error("Stream read aborted");
  }

  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  const onAbortCancel = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbortCancel, { once: true });

  try {
    for (;;) {
      const { done, value } = await raceWithAbortSignal(reader.read(), signal);
      if (done) break;
      if (value && value.byteLength > 0) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw (
            onLimitExceeded?.(maxBytes) ??
            new Error(
              `Payload exceeds maximum allowed size of ${String(maxBytes)} bytes`,
            )
          );
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbortCancel);
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes);
}

/**
 * Verifies that neither the immediate parent directory nor the target ledger
 * file is a symlink, and that any existing target is a regular file.
 */
export async function assertSafeLedgerPaths(targetPath: string): Promise<void> {
  const parentDir = path.dirname(targetPath);
  try {
    const parentStat = await lstat(parentDir);
    if (parentStat.isSymbolicLink()) {
      throw new Error("Savings ledger directory must not be a symlink");
    }
    if (!parentStat.isDirectory()) {
      throw new Error("Savings ledger parent path must be a directory");
    }
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) {
      throw error;
    }
  }

  try {
    const targetStat = await lstat(targetPath);
    if (targetStat.isSymbolicLink()) {
      throw new Error("Savings ledger stateFilePath must not be a symlink");
    }
    if (!targetStat.isFile()) {
      throw new Error("Savings ledger stateFilePath must be a regular file");
    }
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) {
      throw error;
    }
  }
}

/**
 * Moves a corrupt or invalid regular ledger file aside so subsequent valid
 * writes never silently destroy forensic evidence of disk corruption.
 */
export async function quarantineCorruptLedgerFile(
  targetPath: string,
  nowMs: number,
): Promise<string | undefined> {
  try {
    const stat = await lstat(targetPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return undefined;
    }
    const safeStamp = Math.max(0, Math.trunc(nowMs));
    const quarantineName = `.${path.basename(targetPath)}.corrupt.${String(safeStamp)}.${randomUUID().slice(0, 8)}.bak`;
    const quarantinePath = path.join(path.dirname(targetPath), quarantineName);
    await rename(targetPath, quarantinePath);
    return quarantineName;
  } catch {
    return undefined;
  }
}

/** Reports whether an error from setDefaultReferenceModel is a client validation error. */
export function isUnknownReferenceModelError(error: unknown): boolean {
  const msg = errorMessage(error);
  return (
    msg.includes("Unknown reference cloud pricing model") ||
    msg.includes("Invalid reference cloud model")
  );
}
