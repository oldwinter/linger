import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import path from "node:path";

import { isAirgapPermittedUrl } from "@linger/service-kit/airgap";

import {
  isDesktopAirgapEnabled,
  recordDesktopAirgapBlocked,
} from "./airgap-guard.js";
import {
  isSafeSingleBasename,
  openPinnedConfinedDirectory,
  openRegularFileInPinnedDir,
} from "./confined-dirfd-fs.js";
import { createSafeDirectLookup } from "./update-fetch.js";

// Receivers may accept less; this keeps a runaway log from leaving at all.
export const MAX_DIAGNOSTICS_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_BUFFERED_DIAGNOSTICS_UPLOAD_BYTES = 16 * 1024 * 1024;
export const MAX_TICKET_RESPONSE_BYTES = 64 * 1024;
const TOTAL_UPLOAD_TIMEOUT_MS = 5 * 60_000;

export class DiagnosticsUploadError extends Error {
  constructor(
    message: string,
    // Whether trying again can help: not for a refused or invalid bundle.
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "DiagnosticsUploadError";
  }
}

export interface VerifiedBundleSnapshot {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

export interface VerifiedPutSource {
  readonly handle: FileHandle;
  readonly snapshot: VerifiedBundleSnapshot;
  readonly expectedSha256: string;
  readonly buffered?: Buffer;
}

export interface PutDiagnosticsBundleOptions {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly bytes: number;
  readonly enforcePublicDialGuard: boolean;
  readonly source: VerifiedPutSource;
  readonly onProgress?: (sent: number) => void;
}

export function matchesBundleSnapshot(
  stat: BigIntStats,
  snap: VerifiedBundleSnapshot,
): boolean {
  return (
    stat.isFile() &&
    stat.nlink === 1n &&
    stat.dev === snap.dev &&
    BigInt.asUintN(64, stat.ino) === snap.ino &&
    stat.size === snap.size &&
    stat.size <= BigInt(MAX_DIAGNOSTICS_UPLOAD_BYTES) &&
    stat.mtimeNs === snap.mtimeNs &&
    stat.ctimeNs === snap.ctimeNs
  );
}

export async function openRegularBundleFile(
  file: string,
  allowedRootDir?: string,
): Promise<FileHandle> {
  const resolvedFile = path.resolve(file);
  const parentDir = path.dirname(resolvedFile);
  const leafName = path.basename(resolvedFile);
  if (!isSafeSingleBasename(leafName)) {
    throw new DiagnosticsUploadError(
      "The diagnostics bundle path is not confined to a regular directory",
      false,
    );
  }
  const pinnedParent =
    allowedRootDir !== undefined
      ? await openPinnedConfinedDirectory(allowedRootDir, parentDir, {
          allowSameDir: true,
        })
      : path.dirname(parentDir) === parentDir
        ? await openPinnedConfinedDirectory(parentDir, parentDir, {
            allowSameDir: true,
          })
        : await openPinnedConfinedDirectory(path.dirname(parentDir), parentDir);
  if (!pinnedParent) {
    throw new DiagnosticsUploadError(
      "The diagnostics bundle path is not confined to a regular directory",
      false,
    );
  }
  try {
    const opened = await openRegularFileInPinnedDir(
      pinnedParent,
      leafName,
      MAX_DIAGNOSTICS_UPLOAD_BYTES,
    );
    if (!opened.ok) {
      if (opened.reason === "hardlinked") {
        throw new DiagnosticsUploadError(
          "The diagnostics bundle must not be hardlinked",
          false,
        );
      }
      if (opened.reason === "not_regular_file") {
        throw new DiagnosticsUploadError(
          "The diagnostics bundle is not a regular file",
          false,
        );
      }
      if (opened.reason === "too_large") {
        throw new DiagnosticsUploadError(
          `The diagnostics are larger than ${MAX_DIAGNOSTICS_UPLOAD_BYTES / 1024 / 1024} MB`,
          false,
        );
      }
      if (opened.reason === "not_found") {
        throw new DiagnosticsUploadError(
          "The diagnostics bundle could not be found",
          false,
        );
      }
      throw new DiagnosticsUploadError(
        "The diagnostics bundle path is not confined to a regular directory",
        false,
      );
    }
    return opened.handle;
  } finally {
    await pinnedParent.close();
  }
}

export async function readAndHashHandle(
  handle: FileHandle,
  expectedBytes: number,
  snapshot: VerifiedBundleSnapshot,
): Promise<{ readonly sha256: string; readonly buffered?: Buffer }> {
  const hash = createHash("sha256");
  const shouldBuffer = expectedBytes <= MAX_BUFFERED_DIAGNOSTICS_UPLOAD_BYTES;
  const buffered = shouldBuffer ? Buffer.allocUnsafe(expectedBytes) : undefined;
  const scratch = shouldBuffer
    ? undefined
    : Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, expectedBytes)));
  let offset = 0;
  while (offset < expectedBytes) {
    const toRead = Math.min(64 * 1024, expectedBytes - offset);
    const { bytesRead } = buffered
      ? await handle.read(buffered, offset, toRead, offset)
      : await handle.read(scratch!, 0, toRead, offset);
    if (bytesRead <= 0) {
      throw new DiagnosticsUploadError(
        "The diagnostics bundle changed while reading",
        false,
      );
    }
    const slice = buffered
      ? buffered.subarray(offset, offset + bytesRead)
      : scratch!.subarray(0, bytesRead);
    hash.update(slice);
    offset += bytesRead;
  }
  const extraProbe = Buffer.allocUnsafe(1);
  const { bytesRead: extraBytes } = await handle.read(
    extraProbe,
    0,
    1,
    expectedBytes,
  );
  if (extraBytes > 0) {
    throw new DiagnosticsUploadError(
      "The diagnostics bundle changed while reading",
      false,
    );
  }
  const postHashStat = await handle.stat({ bigint: true });
  if (!matchesBundleSnapshot(postHashStat, snapshot)) {
    throw new DiagnosticsUploadError(
      "The diagnostics bundle changed while reading",
      false,
    );
  }
  return buffered
    ? { sha256: hash.digest("hex"), buffered }
    : { sha256: hash.digest("hex") };
}

export async function readBoundedJson(
  response: Response,
  maxBytes: number,
): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!response.body) {
    const text = await response.text().catch(() => undefined);
    if (text === undefined || Buffer.byteLength(text, "utf8") > maxBytes)
      return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return undefined;
    }
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return undefined;
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks, total).toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}

async function writeChunkWithBackpressure(
  request: http.ClientRequest,
  chunk: Buffer,
  isAborted: () => boolean,
  setWakeDrain: (wake: (() => void) | undefined) => void,
): Promise<void> {
  if (!request.write(chunk) && !isAborted()) {
    await new Promise<void>((res) => {
      const done = () => {
        setWakeDrain(undefined);
        request.off("drain", done);
        request.off("close", done);
        request.off("error", done);
        res();
      };
      setWakeDrain(done);
      request.once("drain", done);
      request.once("close", done);
      request.once("error", done);
    });
  }
}

async function streamVerifiedSourceToRequest(
  request: http.ClientRequest,
  options: PutDiagnosticsBundleOptions,
  isAborted: () => boolean,
  setWakeDrain: (wake: (() => void) | undefined) => void,
  fail: (message: string, retryable?: boolean) => void,
): Promise<void> {
  const { source, bytes, onProgress } = options;
  if (source.buffered !== undefined) {
    let offset = 0;
    while (!isAborted() && offset < source.buffered.length) {
      const end = Math.min(offset + 64 * 1024, source.buffered.length);
      const chunk = source.buffered.subarray(offset, end);
      offset = end;
      onProgress?.(offset);
      await writeChunkWithBackpressure(request, chunk, isAborted, setWakeDrain);
    }
    if (!isAborted()) request.end();
    return;
  }

  const chunkSize = Math.min(64 * 1024, Math.max(1, bytes));
  const buf = Buffer.allocUnsafe(chunkSize);
  const putHash = createHash("sha256");
  let offset = 0;
  while (!isAborted() && offset < bytes) {
    const toRead = Math.min(buf.length, bytes - offset);
    const { bytesRead } = await source.handle.read(buf, 0, toRead, offset);
    if (isAborted()) return;
    if (bytesRead <= 0) {
      const err = new Error("Unexpected EOF while reading diagnostics bundle");
      fail("The diagnostics bundle changed during upload", false);
      request.destroy(err);
      return;
    }
    const chunk = Buffer.from(buf.subarray(0, bytesRead));
    putHash.update(chunk);
    offset += bytesRead;
    onProgress?.(offset);
    await writeChunkWithBackpressure(request, chunk, isAborted, setWakeDrain);
  }
  if (isAborted()) return;
  const postStreamStat = await source.handle.stat({ bigint: true });
  if (
    putHash.digest("hex") !== source.expectedSha256 ||
    !matchesBundleSnapshot(postStreamStat, source.snapshot)
  ) {
    const err = new Error(
      "Diagnostics bundle digest or metadata mutated during upload",
    );
    fail("The diagnostics bundle changed during upload", false);
    request.destroy(err);
    return;
  }
  if (!isAborted()) request.end();
}

// Streams from the immutable verified Buffer (<= 16 MiB) or from the
// already-opened verified handle (> 16 MiB, verifying streaming SHA-256 and
// post-stream BigInt fstat) with a Content-Length for presigned PUT.
export async function putVerifiedDiagnosticsBundle(
  options: PutDiagnosticsBundleOptions,
): Promise<void> {
  if (isDesktopAirgapEnabled() && !isAirgapPermittedUrl(options.url)) {
    recordDesktopAirgapBlocked("sync", "diagnostics", options.url);
    throw new DiagnosticsUploadError(
      "Diagnostics upload is blocked while Air-Gapped Mode is active.",
      false,
    );
  }
  let aborted = false;
  let wakeDrain: (() => void) | undefined;
  let pumpPromise: Promise<void> = Promise.resolve();
  try {
    await new Promise<void>((resolve, reject) => {
      const target = new URL(options.url);
      let settled = false;
      const totalTimer = setTimeout(() => {
        request.destroy(new Error("The upload timed out"));
      }, TOTAL_UPLOAD_TIMEOUT_MS);
      totalTimer.unref?.();

      const cleanup = () => {
        aborted = true;
        clearTimeout(totalTimer);
        wakeDrain?.();
      };
      const succeed = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const fail = (message: string, retryable = true) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new DiagnosticsUploadError(message, retryable));
      };

      const requestOptions: https.RequestOptions = {
        method: "PUT",
        headers: {
          ...options.headers,
          "content-length": String(options.bytes),
        },
        ...(options.enforcePublicDialGuard
          ? { lookup: createSafeDirectLookup() }
          : {}),
      };
      const request = (target.protocol === "https:" ? https : http).request(
        target,
        requestOptions,
        (response) => {
          response.resume();
          const status = response.statusCode ?? 0;
          if (status >= 200 && status < 300) {
            succeed();
          } else {
            if (!request.destroyed) request.destroy();
            fail(
              `The upload was refused (HTTP ${status})`,
              status >= 500 || status === 403,
            );
          }
        },
      );
      request.setTimeout(60_000, () =>
        request.destroy(new Error("The upload stalled")),
      );
      request.on("error", (error: NodeJS.ErrnoException) =>
        fail(
          `The upload failed: ${error.message}`,
          error.code !== "ERR_UPDATE_RESTRICTED_IP",
        ),
      );

      pumpPromise = streamVerifiedSourceToRequest(
        request,
        options,
        () => aborted,
        (wake) => {
          wakeDrain = wake;
        },
        fail,
      ).catch((error: unknown) => {
        if (aborted) return;
        const err = error instanceof Error ? error : new Error(String(error));
        request.destroy(err);
        fail(`The upload failed: ${err.message}`);
      });
    });
  } finally {
    aborted = true;
    wakeDrain?.();
    await pumpPromise.catch(() => undefined);
  }
}
