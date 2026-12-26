import { createHash, type Hash } from "node:crypto";
import { type RmOptions } from "node:fs";
import { mkdir, type FileHandle } from "node:fs/promises";
import path from "node:path";

import type { DesktopUpdateErrorKind } from "../shared/api.js";
import { UpdateFetchError } from "./update-diagnostics.js";
import { updateFetch } from "./update-fetch.js";
import { ManifestError, type UpdatePackage } from "./update-manifest.js";
import {
  DownloadLimitError,
  UpdateError,
  UpdateVerificationError,
  createDownloadDeadline,
  openFreshPartSafe,
  openResumablePartAndSeedHashSafe,
  peekSafePartSize,
  removeRegularFileIfSafe,
  sanitizeUpdateErrorText,
  tryPromoteCompletePartSafe,
  verifyPartAndPromoteSafe,
} from "./update-part-file.js";

import { wrapFetchError, type UpdateFailureCode } from "./update-error.js";

export { DownloadLimitError, UpdateError, UpdateVerificationError };

export class RequiredKitUpdateError extends UpdateError {}

class FatalDownloadError extends UpdateVerificationError {}

export class TruncatedDownloadError extends UpdateError {
  override readonly failureCode: UpdateFailureCode = "network";
}

export class DownloadTimeoutError extends UpdateError {
  override readonly failureCode: UpdateFailureCode = "network";
}

export class DownloadHttpStatusError extends UpdateError {
  override readonly status: number;
  override readonly failureCode: UpdateFailureCode = "server";
  readonly retryable: boolean;

  constructor(message: string, status: number, retryable?: boolean) {
    super(message, { status, failureCode: "server" });
    this.status = status;
    this.retryable = retryable ?? isRetryableHttpStatus(status);
  }
}

export interface ShellDownloadProgress {
  readonly version: string;
  readonly bytesDownloaded: number;
  readonly bytesTotal: number;
  readonly resumedBytes?: number;
  readonly retrying?: boolean;
  readonly attempt?: number;
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
  readonly errorKind?: DesktopUpdateErrorKind;
  readonly errorMessage?: string;
}

export interface DownloadRetryNotice {
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly consecutiveFailures: number;
  readonly maxConsecutiveFailures: number;
  readonly delayMs: number;
  readonly resumedBytes: number;
  readonly bytesTotal: number;
  readonly advancedBytes: number;
  readonly errorKind: DesktopUpdateErrorKind;
  readonly errorMessage: string;
}

export interface DownloadRetryBudget {
  readonly maxConsecutiveFailures: number;
  readonly maxTotalAttempts: number;
  readonly maxDurationMs: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly progressResetBytes: number;
}

export interface ClassifiedDownloadError {
  readonly errorKind: DesktopUpdateErrorKind;
  readonly retryable: boolean;
  readonly deletePart: boolean;
  readonly httpStatus?: number;
}

export interface DownloadUpdatePackageOptions {
  readonly url: URL;
  readonly file: string;
  readonly partFile: string;
  readonly pkg: UpdatePackage;
  readonly platform: string;
  readonly signal: AbortSignal;
  readonly fetch?: (url: URL, init?: RequestInit) => Promise<Response>;
  readonly maxAttempts?: number;
  readonly maxConsecutiveFailures?: number;
  readonly maxDurationMs?: number;
  readonly progressResetBytes?: number;
  readonly retryDelayMs?: number;
  readonly maxRetryDelayMs?: number;
  readonly retryJitter?: () => number;
  readonly now?: () => number;
  readonly rmOptions?: RmOptions;
  readonly onProgress?: (
    bytesDownloaded: number,
    bytesTotal: number,
    force: boolean,
  ) => void;
  readonly onRetry?: (notice: DownloadRetryNotice) => void;
}

export const DEFAULT_DOWNLOAD_CONSECUTIVE_RETRY_LIMIT = 8;
export const DEFAULT_DOWNLOAD_MAX_TOTAL_ATTEMPTS = 64;
export const DEFAULT_DOWNLOAD_MAX_DURATION_MS = 15 * 60_000;
export const DEFAULT_DOWNLOAD_RETRY_DELAY_MS = 1_000;
export const DEFAULT_DOWNLOAD_RETRY_MAX_DELAY_MS = 15_000;
export const DEFAULT_DOWNLOAD_PROGRESS_RESET_BYTES = 64 * 1024;

const MAX_SUB_RANGE_CONTINUES = 1_024;
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const CONTENT_RANGE_RE = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i;

const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ERR_STREAM_PREMATURE_CLOSE",
  "ERR_SOCKET_CLOSED",
  "TimeoutError",
  "AbortError",
]);

const NON_RETRYABLE_LOCAL_FS_CODES = new Set([
  "ENOSPC",
  "EROFS",
  "EACCES",
  "EPERM",
]);

const RESTRICTED_NETWORK_CODES = new Set([
  "ERR_UPDATE_RESTRICTED_IP",
  "ERR_UPDATE_RESTRICTED_HOST",
  "ERR_UPDATE_REDIRECT_BLOCKED",
]);

const TRANSIENT_NETWORK_MESSAGE_RE =
  /\b(?:ECONNRESET|ETIMEDOUT|EPIPE|ECONNABORTED|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|UND_ERR_[A-Z0-9_]+|ERR_CONNECTION_[A-Z_]+|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_[A-Z_]+|ERR_PROXY_[A-Z_]+|ERR_TIMED_OUT|ERR_SOCKET_CLOSED|ERR_TUNNEL_CONNECTION_FAILED|ERR_STREAM_PREMATURE_CLOSE)\b|socket hang up|premature close|terminated|fetch failed|timed?\s*out|connection\s+(?:reset|closed|dropped|refused|terminated)|network(?:\s+error)?|\baborted\b/i;

export function isRetryableHttpStatus(status: number): boolean {
  return RETRYABLE_HTTP_STATUSES.has(status) || (status >= 500 && status < 600);
}

function collectErrorCodes(error: unknown): string[] {
  const codes: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== undefined; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    if (typeof current === "object" && current !== null) {
      const code = (current as { code?: unknown }).code;
      if (typeof code === "string" && code) codes.push(code);
      const name = (current as { name?: unknown }).name;
      if (typeof name === "string" && name) codes.push(name);
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return codes;
}

function collectErrorMessages(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== undefined; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    if (current instanceof Error) {
      if (current.message) parts.push(current.message);
      current = current.cause;
    } else if (typeof current === "string") {
      parts.push(current);
      break;
    } else if (typeof current === "object" && current !== null) {
      const msg = (current as { message?: unknown }).message;
      if (typeof msg === "string" && msg) parts.push(msg);
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return parts.join(" | ");
}

/**
 * Classifies a download error into structured error kind, retry eligibility,
 * and whether the `.part` file must be discarded. Transient network/proxy drops
 * keep `.part` for HTTP Range resume; integrity/signature errors remove `.part`.
 */
export function classifyDownloadError(error: unknown): ClassifiedDownloadError {
  if (
    error instanceof UpdateVerificationError ||
    error instanceof ManifestError
  ) {
    return {
      errorKind: "verification",
      retryable: false,
      deletePart: true,
    };
  }
  if (error instanceof DownloadHttpStatusError) {
    return {
      errorKind: error.retryable ? "network" : "http",
      retryable: error.retryable,
      deletePart: error.status === 416,
      httpStatus: error.status,
    };
  }
  if (error instanceof UpdateFetchError) {
    if (error.httpStatus !== undefined) {
      const retryable = isRetryableHttpStatus(error.httpStatus);
      return {
        errorKind: retryable ? "network" : "http",
        retryable,
        deletePart: error.httpStatus === 416,
        httpStatus: error.httpStatus,
      };
    }
    if (
      error.errorCategory === "redirect_blocked" ||
      error.errorCategory === "restricted_ip"
    ) {
      return {
        errorKind: "network",
        retryable: false,
        deletePart: false,
      };
    }
  }
  if (error instanceof DownloadLimitError) {
    return {
      errorKind: "network",
      retryable: false,
      deletePart: false,
    };
  }
  if (
    error instanceof DownloadTimeoutError ||
    error instanceof TruncatedDownloadError
  ) {
    return {
      errorKind: "network",
      retryable: true,
      deletePart: false,
    };
  }

  const codes = collectErrorCodes(error);
  if (codes.some((code) => RESTRICTED_NETWORK_CODES.has(code))) {
    return {
      errorKind: "network",
      retryable: false,
      deletePart: false,
    };
  }
  if (codes.some((code) => NON_RETRYABLE_LOCAL_FS_CODES.has(code))) {
    return {
      errorKind: "unknown",
      retryable: false,
      deletePart: false,
    };
  }
  if (
    codes.some(
      (code) =>
        TRANSIENT_NETWORK_CODES.has(code) || code.startsWith("UND_ERR_"),
    )
  ) {
    return {
      errorKind: "network",
      retryable: true,
      deletePart: false,
    };
  }

  if (error instanceof UpdateError) {
    return {
      errorKind: "unknown",
      retryable: false,
      deletePart: false,
    };
  }

  const messages = collectErrorMessages(error);
  if (TRANSIENT_NETWORK_MESSAGE_RE.test(messages)) {
    return {
      errorKind: "network",
      retryable: true,
      deletePart: false,
    };
  }

  return {
    errorKind: "network",
    retryable: true,
    deletePart: false,
  };
}

export function resolveProgressResetBytes(
  totalBytes: number,
  override?: number,
): number {
  if (override !== undefined && Number.isFinite(override) && override >= 1) {
    return Math.floor(override);
  }
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
    return DEFAULT_DOWNLOAD_PROGRESS_RESET_BYTES;
  }
  return Math.min(
    DEFAULT_DOWNLOAD_PROGRESS_RESET_BYTES,
    Math.max(1, Math.ceil(totalBytes / 100)),
  );
}

export function resolveDownloadRetryBudget(options: {
  readonly totalBytes: number;
  readonly downloadMaxAttempts?: number;
  readonly downloadRetryCount?: number;
  readonly downloadMaxTotalAttempts?: number;
  readonly downloadMaxDurationMs?: number;
  readonly downloadProgressResetBytes?: number;
  readonly downloadRetryDelayMs?: number;
  readonly downloadRetryMaxDelayMs?: number;
  readonly fallbackRetryDelayMs?: number;
}): DownloadRetryBudget {
  let maxConsecutiveFailures: number;
  let maxTotalAttempts: number;
  if (options.downloadMaxAttempts !== undefined) {
    maxTotalAttempts = Math.max(1, Math.floor(options.downloadMaxAttempts));
    maxConsecutiveFailures = Math.max(0, maxTotalAttempts - 1);
  } else if (options.downloadRetryCount !== undefined) {
    maxConsecutiveFailures = Math.max(
      0,
      Math.floor(options.downloadRetryCount),
    );
    if (options.downloadMaxTotalAttempts !== undefined) {
      maxTotalAttempts = Math.max(
        1,
        Math.floor(options.downloadMaxTotalAttempts),
      );
    } else if (maxConsecutiveFailures === 0) {
      maxTotalAttempts = 1;
    } else {
      maxTotalAttempts = Math.max(
        maxConsecutiveFailures + 1,
        DEFAULT_DOWNLOAD_MAX_TOTAL_ATTEMPTS,
      );
    }
  } else {
    maxConsecutiveFailures = DEFAULT_DOWNLOAD_CONSECUTIVE_RETRY_LIMIT;
    maxTotalAttempts =
      options.downloadMaxTotalAttempts !== undefined
        ? Math.max(1, Math.floor(options.downloadMaxTotalAttempts))
        : DEFAULT_DOWNLOAD_MAX_TOTAL_ATTEMPTS;
  }

  const defaultBase =
    options.fallbackRetryDelayMs !== undefined
      ? Math.min(
          DEFAULT_DOWNLOAD_RETRY_DELAY_MS,
          Math.max(0, options.fallbackRetryDelayMs),
        )
      : DEFAULT_DOWNLOAD_RETRY_DELAY_MS;
  const baseDelayMs = Math.max(0, options.downloadRetryDelayMs ?? defaultBase);
  const maxDelayMs = Math.max(
    baseDelayMs,
    options.downloadRetryMaxDelayMs ?? DEFAULT_DOWNLOAD_RETRY_MAX_DELAY_MS,
  );
  const maxDurationMs =
    options.downloadMaxDurationMs !== undefined &&
    Number.isFinite(options.downloadMaxDurationMs) &&
    options.downloadMaxDurationMs > 0
      ? Math.floor(options.downloadMaxDurationMs)
      : DEFAULT_DOWNLOAD_MAX_DURATION_MS;

  return {
    maxConsecutiveFailures,
    maxTotalAttempts,
    maxDurationMs,
    baseDelayMs,
    maxDelayMs,
    progressResetBytes: resolveProgressResetBytes(
      options.totalBytes,
      options.downloadProgressResetBytes,
    ),
  };
}

export function computeDownloadRetryDelayMs({
  baseDelayMs,
  maxDelayMs,
  consecutiveFailures,
  madeProgress,
  random = Math.random,
}: {
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly consecutiveFailures: number;
  readonly madeProgress: boolean;
  readonly random?: () => number;
}): number {
  if (baseDelayMs <= 0) return 0;
  const sample = Math.min(1, Math.max(0, random()));
  if (madeProgress) {
    // When the previous attempt advanced bytes before a proxy/QUIC reset,
    // reconnect quickly with slight jitter to keep large resumes fast.
    const jitterFactor = 0.8 + sample * 0.4;
    return Math.min(maxDelayMs, Math.round(baseDelayMs * jitterFactor));
  }
  const exp = Math.min(Math.max(0, consecutiveFailures - 1), 10);
  const raw = Math.min(maxDelayMs, baseDelayMs * 2 ** exp);
  const jitterFactor = 0.85 + sample * 0.3;
  return Math.min(maxDelayMs, Math.round(raw * jitterFactor));
}

export function partFilePath(file: string, pkg: UpdatePackage): string {
  return `${file}.${pkg.sha256.slice(0, 16)}.part`;
}

async function sleepForRetry(
  delayMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  if (delayMs <= 0) {
    await Promise.resolve();
    return !signal.aborted;
  }
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return !signal.aborted;
}

/**
 * Streams an update package into a sha256-keyed `.part` file with HTTP `Range`
 * + strong-`ETag` `If-Range` resume, progress-aware retry budget, and bounded
 * jittered exponential backoff, verifying the complete SHA-256 before promoting
 * `partFile` to `file` with Windows lock retries. Abort and non-corrupt network
 * failures keep `.part` so a subsequent check resumes from the bytes already
 * flushed to disk.
 */
export async function downloadUpdatePackage(
  options: DownloadUpdatePackageOptions,
): Promise<void> {
  const {
    url,
    file,
    partFile,
    pkg,
    platform,
    signal,
    rmOptions,
    onProgress,
    onRetry,
  } = options;
  if (signal.aborted) return;

  const safePartBase = {
    platform: platform as NodeJS.Platform,
    rmOptions,
  };
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await removeRegularFileIfSafe(file, safePartBase).catch(() => undefined);

  const fetcher = options.fetch ?? updateFetch;
  const now = options.now ?? Date.now;
  const startedAt = now();
  const budget = resolveDownloadRetryBudget({
    totalBytes: pkg.size,
    downloadMaxAttempts: options.maxAttempts,
    downloadRetryCount: options.maxConsecutiveFailures,
    downloadMaxDurationMs: options.maxDurationMs,
    downloadProgressResetBytes: options.progressResetBytes,
    downloadRetryDelayMs: options.retryDelayMs,
    downloadRetryMaxDelayMs: options.maxRetryDelayMs,
  });
  const deadlineAt = startedAt + budget.maxDurationMs;

  let etag: string | undefined;
  let rangeResetsRemaining = 2;
  let subRangeContinues = 0;
  let totalAttempts = 0;
  let consecutiveFailures = 0;
  let retryCount = 0;

  for (;;) {
    if (signal.aborted) return;
    totalAttempts += 1;

    let handle: FileHandle | undefined;
    let activeBody: ReadableStream<Uint8Array> | null = null;
    let attemptStartOffset = 0;
    let deadline: ReturnType<typeof createDownloadDeadline> | undefined;
    const closeAttemptResources = async (): Promise<void> => {
      if (activeBody) {
        const bodyToCancel = activeBody;
        activeBody = null;
        await bodyToCancel.cancel().catch(() => undefined);
      }
      if (handle) {
        const handleToClose = handle;
        handle = undefined;
        await handleToClose.close().catch(() => undefined);
      }
    };
    try {
      deadline = createDownloadDeadline({
        deadlineAt,
        maxDurationMs: budget.maxDurationMs,
        now,
        label: `Update package download (${pkg.file})`,
      });
      const attemptSignal = AbortSignal.any([signal, deadline.signal]);
      const attemptPartOptions = {
        ...safePartBase,
        signal: attemptSignal,
      };

      if (
        await tryPromoteCompletePartSafe(
          partFile,
          file,
          pkg,
          attemptPartOptions,
        )
      ) {
        onProgress?.(pkg.size, pkg.size, true);
        return;
      }

      const existingBytes = await peekSafePartSize(
        partFile,
        pkg.size,
        attemptPartOptions,
      );
      let offset =
        existingBytes > 0 && existingBytes < pkg.size ? existingBytes : 0;

      attemptStartOffset = offset;
      onProgress?.(offset, pkg.size, true);
      deadline.check();

      let response: Response;
      try {
        response = await fetcher(
          url,
          offset > 0
            ? {
                headers: {
                  range: `bytes=${offset}-`,
                  ...(etag ? { "if-range": etag } : {}),
                },
                signal: attemptSignal,
              }
            : { signal: attemptSignal },
        );
      } catch (error) {
        throw wrapFetchError(error);
      }

      if (signal.aborted) {
        await response.body?.cancel().catch(() => undefined);
        return;
      }
      deadline.check();

      if (offset > 0 && response.status === 416) {
        await response.body?.cancel().catch(() => undefined);
        await removeRegularFileIfSafe(partFile, safePartBase).catch(
          () => undefined,
        );
        etag = undefined;
        if (rangeResetsRemaining > 0) {
          rangeResetsRemaining -= 1;
          totalAttempts -= 1;
          continue;
        }
        throw new DownloadHttpStatusError(`${url.pathname} returned 416`, 416);
      }

      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw new DownloadHttpStatusError(
          `${url.pathname} returned ${response.status}`,
          response.status,
        );
      }
      activeBody = response.body;

      const rawEtag = response.headers.get("etag")?.trim();
      const strongEtag =
        rawEtag && !rawEtag.startsWith("W/") ? rawEtag : undefined;

      const priorOffset = offset;
      let hash: Hash;
      let append = false;
      let expectedEnd = pkg.size - 1;
      let declaredLength: number | undefined;
      if (offset > 0 && response.status === 206) {
        const contentRange = response.headers.get("content-range") ?? "";
        const match = CONTENT_RANGE_RE.exec(contentRange.trim());
        const start = match ? Number(match[1]) : -1;
        const end = match ? Number(match[2]) : -1;
        const total = match && match[3] !== "*" ? Number(match[3]) : pkg.size;
        const validRange =
          Boolean(match) &&
          start === offset &&
          end >= offset &&
          end < pkg.size &&
          total === pkg.size;
        const seeded = validRange
          ? await openResumablePartAndSeedHashSafe(
              partFile,
              offset,
              attemptPartOptions,
            )
          : undefined;
        if (!seeded) {
          activeBody = null;
          await response.body.cancel().catch(() => undefined);
          await removeRegularFileIfSafe(partFile, safePartBase).catch(
            () => undefined,
          );
          etag = undefined;
          if (rangeResetsRemaining > 0) {
            rangeResetsRemaining -= 1;
            totalAttempts -= 1;
            continue;
          }
          throw new FatalDownloadError(
            "Update package does not match its checksum",
          );
        }
        handle = seeded.handle;
        hash = seeded.hash;
        append = true;
        expectedEnd = end;
        etag = strongEtag ?? etag;
      } else {
        const rawLength = response.headers.get("content-length")?.trim();
        declaredLength =
          rawLength && /^\d+$/.test(rawLength) ? Number(rawLength) : undefined;
        if (declaredLength !== undefined && declaredLength > pkg.size) {
          activeBody = null;
          await response.body.cancel().catch(() => undefined);
          throw new FatalDownloadError(
            "Update package is larger than announced",
          );
        }
        if (declaredLength !== undefined && declaredLength !== pkg.size) {
          activeBody = null;
          await response.body.cancel().catch(() => undefined);
          throw new FatalDownloadError(
            "Update package does not match its checksum",
          );
        }
        offset = 0;
        handle = await openFreshPartSafe(partFile, attemptPartOptions);
        hash = createHash("sha256");
        etag = strongEtag;
        onProgress?.(0, pkg.size, true);
      }

      const reader = response.body.getReader();
      activeBody = null;
      const onAbort = () => {
        void reader.cancel(attemptSignal.reason).catch(() => undefined);
      };
      attemptSignal.addEventListener("abort", onAbort, { once: true });
      let received = offset;
      let streamCompleted = false;
      try {
        for (;;) {
          if (signal.aborted) {
            return;
          }
          deadline.check();
          const { done, value } = await reader.read();
          if (done) {
            streamCompleted = true;
            break;
          }
          if (signal.aborted) {
            return;
          }
          deadline.check();
          if (!value || value.byteLength === 0) continue;
          const chunk = Buffer.isBuffer(value)
            ? value
            : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          received += chunk.length;
          if (received > pkg.size) {
            throw new FatalDownloadError(
              "Update package is larger than announced",
            );
          }
          let written = 0;
          while (written < chunk.length) {
            if (signal.aborted) {
              return;
            }
            deadline.check();
            const { bytesWritten } = await handle.write(
              chunk,
              written,
              chunk.length - written,
            );
            written += bytesWritten;
          }
          hash.update(chunk);
          onProgress?.(received, pkg.size, false);
        }
      } finally {
        attemptSignal.removeEventListener("abort", onAbort);
        if (!streamCompleted) {
          await reader.cancel().catch(() => undefined);
        }
        reader.releaseLock();
      }
      const handleToClose = handle;
      handle = undefined;
      await handleToClose.close();

      if (signal.aborted) return;
      deadline.check();

      // Some CDNs cap individual 206 responses to fixed byte windows; advance
      // straight to the next sub-range without discarding `.part`.
      if (
        append &&
        expectedEnd < pkg.size - 1 &&
        received === expectedEnd + 1
      ) {
        deadline.check();
        if (subRangeContinues < MAX_SUB_RANGE_CONTINUES) {
          subRangeContinues += 1;
          totalAttempts -= 1;
          continue;
        }
        throw new DownloadLimitError(
          `Update package download exceeded maximum sub-range requests (${MAX_SUB_RANGE_CONTINUES})`,
        );
      }

      if (received < pkg.size) {
        if (!append && priorOffset > 0 && declaredLength === undefined) {
          throw new FatalDownloadError(
            "Update package does not match its checksum",
          );
        }
        throw new TruncatedDownloadError(
          `Update package download ended early (${received}/${pkg.size} bytes)`,
        );
      }

      if (hash.digest("hex") !== pkg.sha256) {
        await removeRegularFileIfSafe(partFile, safePartBase).catch(
          () => undefined,
        );
        etag = undefined;
        if (append && rangeResetsRemaining > 0) {
          rangeResetsRemaining -= 1;
          totalAttempts -= 1;
          continue;
        }
        throw new FatalDownloadError(
          "Update package does not match its checksum",
        );
      }

      await verifyPartAndPromoteSafe(partFile, file, pkg, attemptPartOptions);
      onProgress?.(pkg.size, pkg.size, true);
      return;
    } catch (error) {
      await closeAttemptResources();
      if (signal.aborted) return;

      const mappedError =
        deadline?.signal.aborted &&
        deadline.signal.reason instanceof DownloadLimitError
          ? deadline.signal.reason
          : error;

      const classified = classifyDownloadError(mappedError);
      if (classified.deletePart) {
        await removeRegularFileIfSafe(partFile, safePartBase).catch(
          () => undefined,
        );
      }
      if (!classified.retryable) {
        throw mappedError;
      }

      const afterOffset = await peekSafePartSize(
        partFile,
        pkg.size,
        safePartBase,
      ).catch(() => 0);
      const advancedBytes = Math.max(0, afterOffset - attemptStartOffset);
      const madeProgress = advancedBytes >= budget.progressResetBytes;
      if (madeProgress) {
        consecutiveFailures = 0;
      } else {
        consecutiveFailures += 1;
      }

      const elapsedMs = Math.max(0, now() - startedAt);
      if (elapsedMs >= budget.maxDurationMs) {
        throw new DownloadLimitError(
          `Update package download (${pkg.file}) exceeded max duration (${budget.maxDurationMs}ms)`,
        );
      }
      if (
        totalAttempts >= budget.maxTotalAttempts ||
        consecutiveFailures > budget.maxConsecutiveFailures
      ) {
        throw mappedError;
      }

      const delayMs = computeDownloadRetryDelayMs({
        baseDelayMs: budget.baseDelayMs,
        maxDelayMs: budget.maxDelayMs,
        consecutiveFailures,
        madeProgress,
        random: options.retryJitter,
      });
      retryCount += 1;
      onProgress?.(afterOffset, pkg.size, true);
      onRetry?.({
        attempt: retryCount,
        maxAttempts: budget.maxTotalAttempts,
        consecutiveFailures,
        maxConsecutiveFailures: budget.maxConsecutiveFailures,
        delayMs,
        resumedBytes: afterOffset,
        bytesTotal: pkg.size,
        advancedBytes,
        errorKind: classified.errorKind,
        errorMessage: sanitizeUpdateErrorText(
          mappedError instanceof Error
            ? mappedError.message
            : String(mappedError),
        ),
      });

      const boundedDelayMs = Math.min(delayMs, Math.max(0, deadlineAt - now()));
      const keepGoing = await sleepForRetry(boundedDelayMs, signal);
      if (!keepGoing) return;
    } finally {
      await closeAttemptResources();
      deadline?.dispose();
    }
  }
}
