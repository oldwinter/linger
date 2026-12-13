import { createHash, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rm, stat, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import { renameRetrying } from "@linger/local-installation/fs-retry";
import { orderByRegion, type Region } from "@linger/service-kit";

import type {
  InstallAuditMirrorAttempt,
  OptionalPackDownloadPlan,
} from "../../shared/optional-packs-api.js";
import { hostOfUrl } from "./manifest.js";

export class OptionalPackDownloadError extends Error {
  readonly code:
    | "CHECKSUM_MISMATCH"
    | "SIZE_MISMATCH"
    | "HTTP_ERROR"
    | "NETWORK_ERROR"
    | "CANCELLED";

  constructor(
    code:
      | "CHECKSUM_MISMATCH"
      | "SIZE_MISMATCH"
      | "HTTP_ERROR"
      | "NETWORK_ERROR"
      | "CANCELLED",
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "OptionalPackDownloadError";
    this.code = code;
  }
}

export interface PackDownloadProgress {
  readonly url: string;
  readonly domain: string;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly resumedBytes: number;
}

export interface DownloadOptionalPackOptions {
  readonly plan: OptionalPackDownloadPlan;
  readonly destinationFile: string;
  readonly partFile?: string;
  readonly region?: Region;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof fetch;
  readonly maxAttemptsPerUrl?: number;
  readonly retryDelayMs?: number;
  readonly onProgress?: (progress: PackDownloadProgress) => void;
}

export interface DownloadOptionalPackResult {
  readonly filePath: string;
  readonly url: string;
  readonly domain: string;
  readonly sizeBytes: number;
  readonly receivedBytes: number;
  readonly resumedBytes: number;
  readonly sha256: string;
  readonly sha256Verified: true;
  readonly durationMs: number;
  readonly attempts: readonly InstallAuditMirrorAttempt[];
}

const RETRYABLE_HTTP = new Set([408, 429, 500, 502, 503, 504]);
const CONTENT_RANGE_RE = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i;

async function hashExistingPrefix(
  filePath: string,
  expectedLength: number,
  signal?: AbortSignal,
): Promise<Hash | undefined> {
  if (signal?.aborted) return undefined;
  const hash = createHash("sha256");
  let read = 0;
  try {
    for await (const chunk of createReadStream(filePath, { signal })) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      read += buf.length;
      if (read > expectedLength) return undefined;
      hash.update(buf);
    }
  } catch {
    return undefined;
  }
  return read === expectedLength ? hash : undefined;
}

async function waitRetryDelay(
  delayMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  if (delayMs <= 0) return true;
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  return !signal?.aborted;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new OptionalPackDownloadError(
      "CANCELLED",
      "Optional pack download was cancelled",
    );
  }
}

interface SingleUrlTransferOutcome {
  readonly completed: boolean;
  readonly sha256?: string;
  readonly receivedBytes: number;
  readonly resumedBytes: number;
  readonly fatalError?: OptionalPackDownloadError;
  readonly retryableError?: Error;
}

async function transferFromUrl(
  url: string,
  partFile: string,
  plan: OptionalPackDownloadPlan,
  fetcher: typeof fetch,
  signal?: AbortSignal,
  onProgress?: (progress: PackDownloadProgress) => void,
): Promise<SingleUrlTransferOutcome> {
  let offset = 0;
  const partStat = await stat(partFile).catch(() => undefined);
  if (partStat?.isFile()) {
    if (partStat.size > plan.sizeBytes) {
      await rm(partFile, { force: true }).catch(() => undefined);
    } else if (partStat.size === plan.sizeBytes) {
      const full = await hashExistingPrefix(partFile, plan.sizeBytes, signal);
      const digest = full?.digest("hex");
      if (digest === plan.sha256) {
        return {
          completed: true,
          sha256: digest,
          receivedBytes: plan.sizeBytes,
          resumedBytes: plan.sizeBytes,
        };
      }
      await rm(partFile, { force: true }).catch(() => undefined);
    } else if (partStat.size > 0) {
      offset = partStat.size;
    }
  }

  let handle: FileHandle | undefined;
  let received = offset;
  let resumedFrom = 0;
  try {
    const response = await fetcher(
      url,
      offset > 0
        ? { headers: { range: `bytes=${offset}-` }, signal }
        : { signal },
    );
    throwIfAborted(signal);

    if (offset > 0 && response.status === 416) {
      await response.body?.cancel().catch(() => undefined);
      await rm(partFile, { force: true }).catch(() => undefined);
      return {
        completed: false,
        receivedBytes: 0,
        resumedBytes: 0,
        retryableError: new OptionalPackDownloadError(
          "HTTP_ERROR",
          `Range not satisfiable (HTTP 416) for ${url}`,
        ),
      };
    }

    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      const err = new OptionalPackDownloadError(
        "HTTP_ERROR",
        `Optional pack download returned HTTP ${response.status} from ${hostOfUrl(url)}`,
      );
      if (RETRYABLE_HTTP.has(response.status)) {
        return {
          completed: false,
          receivedBytes: 0,
          resumedBytes: 0,
          retryableError: err,
        };
      }
      return {
        completed: false,
        receivedBytes: 0,
        resumedBytes: 0,
        fatalError: err,
      };
    }

    let hash: Hash;
    let append = false;
    if (offset > 0 && response.status === 206) {
      const contentRange = response.headers.get("content-range") ?? "";
      const match = CONTENT_RANGE_RE.exec(contentRange.trim());
      const start = match ? Number(match[1]) : -1;
      const end = match ? Number(match[2]) : -1;
      const total =
        match && match[3] !== "*" ? Number(match[3]) : plan.sizeBytes;
      const validRange =
        Boolean(match) &&
        start === offset &&
        end >= offset &&
        end < plan.sizeBytes &&
        total === plan.sizeBytes;
      const prefixHash = validRange
        ? await hashExistingPrefix(partFile, offset, signal)
        : undefined;
      if (!prefixHash) {
        await response.body.cancel().catch(() => undefined);
        await rm(partFile, { force: true }).catch(() => undefined);
        return {
          completed: false,
          receivedBytes: 0,
          resumedBytes: 0,
          retryableError: new OptionalPackDownloadError(
            "SIZE_MISMATCH",
            "Invalid HTTP 206 resume range; restarting download",
          ),
        };
      }
      hash = prefixHash;
      append = true;
      resumedFrom = offset;
    } else {
      const declaredLenRaw = response.headers.get("content-length")?.trim();
      const declaredLen =
        declaredLenRaw && /^\d+$/.test(declaredLenRaw)
          ? Number(declaredLenRaw)
          : undefined;
      if (declaredLen !== undefined && declaredLen !== plan.sizeBytes) {
        await response.body.cancel().catch(() => undefined);
        await rm(partFile, { force: true }).catch(() => undefined);
        return {
          completed: false,
          receivedBytes: 0,
          resumedBytes: 0,
          fatalError: new OptionalPackDownloadError(
            "SIZE_MISMATCH",
            `Optional pack size mismatch: expected ${plan.sizeBytes} bytes, server sent ${declaredLen}`,
          ),
        };
      }
      offset = 0;
      received = 0;
      hash = createHash("sha256");
    }

    handle = await open(partFile, append ? "a" : "w", 0o600);
    const bodyStream = Readable.fromWeb(response.body as never);
    const domain = hostOfUrl(url);
    for await (const rawChunk of bodyStream) {
      throwIfAborted(signal);
      const chunk = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : Buffer.from(rawChunk);
      if (chunk.length === 0) continue;
      received += chunk.length;
      if (received > plan.sizeBytes) {
        await handle.close().catch(() => undefined);
        handle = undefined;
        await rm(partFile, { force: true }).catch(() => undefined);
        return {
          completed: false,
          receivedBytes: received - resumedFrom,
          resumedBytes: resumedFrom,
          fatalError: new OptionalPackDownloadError(
            "SIZE_MISMATCH",
            `Optional pack stream exceeded declared ${plan.sizeBytes} bytes`,
          ),
        };
      }
      let written = 0;
      while (written < chunk.length) {
        const result = await handle.write(
          chunk,
          written,
          chunk.length - written,
        );
        written += result.bytesWritten;
      }
      hash.update(chunk);
      onProgress?.({
        url,
        domain,
        downloadedBytes: received,
        totalBytes: plan.sizeBytes,
        resumedBytes: resumedFrom,
      });
    }
    await handle.close();
    handle = undefined;

    if (received < plan.sizeBytes) {
      return {
        completed: false,
        receivedBytes: received - resumedFrom,
        resumedBytes: resumedFrom,
        retryableError: new OptionalPackDownloadError(
          "NETWORK_ERROR",
          `Optional pack transfer ended early (${received}/${plan.sizeBytes} bytes)`,
        ),
      };
    }

    const actualSha256 = hash.digest("hex");
    if (actualSha256 !== plan.sha256) {
      await rm(partFile, { force: true }).catch(() => undefined);
      return {
        completed: false,
        receivedBytes: received - resumedFrom,
        resumedBytes: resumedFrom,
        fatalError: new OptionalPackDownloadError(
          "CHECKSUM_MISMATCH",
          `Optional pack SHA-256 mismatch for ${plan.packId}: expected ${plan.sha256}, got ${actualSha256}`,
        ),
      };
    }

    return {
      completed: true,
      sha256: actualSha256,
      receivedBytes: received - resumedFrom,
      resumedBytes: resumedFrom,
    };
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    if (signal?.aborted) {
      throw new OptionalPackDownloadError(
        "CANCELLED",
        "Optional pack download was cancelled",
        { cause: error },
      );
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      completed: false,
      receivedBytes: Math.max(0, received - resumedFrom),
      resumedBytes: resumedFrom,
      retryableError: new OptionalPackDownloadError(
        "NETWORK_ERROR",
        `Network error downloading ${plan.packId} from ${hostOfUrl(url)}: ${detail}`,
        { cause: error },
      ),
    };
  }
}

/**
 * Downloads an optional capability pack with cn/global mirror ordering, HTTP
 * Range resume, bounded retries, failover across mirrors, mandatory SHA-256
 * verification, and automatic rollback/cleanup on integrity failures.
 */
export async function downloadOptionalPackArchive(
  options: DownloadOptionalPackOptions,
): Promise<DownloadOptionalPackResult> {
  const { plan, destinationFile, signal, onProgress } = options;
  throwIfAborted(signal);

  const partFile =
    options.partFile ?? `${destinationFile}.${plan.sha256.slice(0, 16)}.part`;
  await mkdir(path.dirname(destinationFile), { recursive: true, mode: 0o700 });
  await rm(destinationFile, { force: true }).catch(() => undefined);

  const candidates = orderByRegion(options.region ?? "global", [
    plan.primaryUrl,
    ...plan.mirrorUrls,
  ]);
  const fetcher = options.fetch ?? fetch;
  const maxAttemptsPerUrl = Math.max(1, options.maxAttemptsPerUrl ?? 3);
  const baseDelayMs = Math.max(0, options.retryDelayMs ?? 400);
  const startedAt = Date.now();
  const attempts: InstallAuditMirrorAttempt[] = [];
  let lastError: Error | undefined;

  for (const url of candidates) {
    const domain = hostOfUrl(url);
    for (let attempt = 1; attempt <= maxAttemptsPerUrl; attempt += 1) {
      throwIfAborted(signal);
      const attemptStart = Date.now();
      const outcome = await transferFromUrl(
        url,
        partFile,
        plan,
        fetcher,
        signal,
        onProgress,
      );
      const durationMs = Math.max(0, Date.now() - attemptStart);
      if (outcome.completed && outcome.sha256) {
        attempts.push({
          url,
          domain,
          status: "completed",
          bytesReceived: outcome.receivedBytes,
          resumedFrom: outcome.resumedBytes,
          durationMs,
        });
        await renameRetrying(partFile, destinationFile, {
          platform: options.platform ?? process.platform,
          signal,
        });
        return {
          filePath: destinationFile,
          url,
          domain,
          sizeBytes: plan.sizeBytes,
          receivedBytes: outcome.receivedBytes,
          resumedBytes: outcome.resumedBytes,
          sha256: outcome.sha256,
          sha256Verified: true,
          durationMs: Math.max(0, Date.now() - startedAt),
          attempts,
        };
      }

      const err =
        outcome.fatalError ??
        outcome.retryableError ??
        new OptionalPackDownloadError("NETWORK_ERROR", "Download failed");
      lastError = err;
      attempts.push({
        url,
        domain,
        status: "failed",
        bytesReceived: outcome.receivedBytes,
        resumedFrom: outcome.resumedBytes,
        error: err.message,
        durationMs,
      });

      if (outcome.fatalError) {
        // Fatal checksum/size mismatch or non-retryable HTTP error: try next
        // mirror after cleaning up `.part` (already cleaned by transferFromUrl).
        break;
      }

      if (attempt < maxAttemptsPerUrl) {
        const shouldContinue = await waitRetryDelay(
          baseDelayMs * 2 ** (attempt - 1),
          signal,
        );
        if (!shouldContinue) {
          throw new OptionalPackDownloadError(
            "CANCELLED",
            "Optional pack download was cancelled",
          );
        }
      }
    }
  }

  throw (
    lastError ??
    new OptionalPackDownloadError(
      "NETWORK_ERROR",
      `Unable to download optional pack "${plan.packId}" from any configured mirror`,
    )
  );
}
