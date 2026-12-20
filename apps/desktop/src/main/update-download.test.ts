import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { UpdateFetchError } from "./update-diagnostics.js";
import {
  DownloadHttpStatusError,
  DownloadTimeoutError,
  TruncatedDownloadError,
  UpdateVerificationError,
  classifyDownloadError,
  computeDownloadRetryDelayMs,
  downloadUpdatePackage,
  partFilePath,
  resolveDownloadRetryBudget,
  type DownloadRetryNotice,
} from "./update-download.js";
import { ManifestError } from "./update-manifest.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "linger-update-download-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("update-download error classification and retry math", () => {
  it("classifies transient network, verification, and HTTP errors accurately", () => {
    const coded = (message: string, code: string) => {
      const err = new Error(message) as NodeJS.ErrnoException;
      err.code = code;
      return err;
    };

    for (const err of [
      coded("read ECONNRESET", "ECONNRESET"),
      coded("connect ETIMEDOUT", "ETIMEDOUT"),
      coded("write EPIPE", "EPIPE"),
      coded("socket hang up", "ECONNABORTED"),
      coded("other side closed", "UND_ERR_SOCKET"),
      coded("body timeout", "UND_ERR_BODY_TIMEOUT"),
      new Error("aborted"),
      new Error("socket hang up"),
      new TruncatedDownloadError("ended early"),
      new DownloadTimeoutError("timed out"),
      new DownloadHttpStatusError("returned 408", 408),
      new DownloadHttpStatusError("returned 429", 429),
      new DownloadHttpStatusError("returned 502", 502),
      new DownloadHttpStatusError("returned 503", 503),
      new UpdateFetchError("HTTP 504", { httpStatus: 504 }),
    ]) {
      expect(classifyDownloadError(err)).toMatchObject({
        errorKind: "network",
        retryable: true,
        deletePart: false,
      });
    }

    for (const err of [
      new UpdateVerificationError("checksum mismatch"),
      new ManifestError("invalid signature"),
    ]) {
      expect(classifyDownloadError(err)).toEqual({
        errorKind: "verification",
        retryable: false,
        deletePart: true,
      });
    }

    expect(
      classifyDownloadError(new DownloadHttpStatusError("returned 403", 403)),
    ).toEqual({
      errorKind: "http",
      retryable: false,
      deletePart: false,
      httpStatus: 403,
    });

    expect(
      classifyDownloadError(new DownloadHttpStatusError("returned 416", 416)),
    ).toEqual({
      errorKind: "http",
      retryable: false,
      deletePart: true,
      httpStatus: 416,
    });

    expect(
      classifyDownloadError(coded("no space left on device", "ENOSPC")),
    ).toEqual({
      errorKind: "unknown",
      retryable: false,
      deletePart: false,
    });
  });

  it("applies short jittered reconnects after progress and bounded exponential backoff when stalled", () => {
    const madeProgressDelay = computeDownloadRetryDelayMs({
      baseDelayMs: 1_000,
      maxDelayMs: 15_000,
      consecutiveFailures: 0,
      madeProgress: true,
      random: () => 0.5,
    });
    expect(madeProgressDelay).toBe(1_000);

    const stalled1 = computeDownloadRetryDelayMs({
      baseDelayMs: 1_000,
      maxDelayMs: 15_000,
      consecutiveFailures: 1,
      madeProgress: false,
      random: () => 0.5,
    });
    const stalled3 = computeDownloadRetryDelayMs({
      baseDelayMs: 1_000,
      maxDelayMs: 15_000,
      consecutiveFailures: 3,
      madeProgress: false,
      random: () => 0.5,
    });
    const stalled8 = computeDownloadRetryDelayMs({
      baseDelayMs: 1_000,
      maxDelayMs: 15_000,
      consecutiveFailures: 8,
      madeProgress: false,
      random: () => 1,
    });
    expect(stalled1).toBe(1_000);
    expect(stalled3).toBe(4_000);
    expect(stalled8).toBe(15_000);

    const budget = resolveDownloadRetryBudget({
      totalBytes: 200 * 1024 * 1024,
    });
    expect(budget.maxConsecutiveFailures).toBe(8);
    expect(budget.maxTotalAttempts).toBe(64);
    expect(budget.progressResetBytes).toBe(64 * 1024);
  });
});

describe("downloadUpdatePackage resilience", () => {
  it("resets consecutive failure streaks on meaningful byte progress, pushes cached .part bytes before fetch, and completes across many proxy drops", async () => {
    const dir = makeTempDir();
    const payload = Buffer.alloc(10_000, 0x61);
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] = (i * 31) & 0xff;
    }
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const pkg = {
      file: "LingerX-0.10.4.tar.zst",
      sha256,
      size: payload.length,
    };
    const destFile = path.join(dir, pkg.file);
    const part = partFilePath(destFile, pkg);

    // Seed an existing 2,000-byte `.part` file to verify pre-fetch progress emission.
    mkdirSync(dir, { recursive: true });
    writeFileSync(part, payload.subarray(0, 2_000));

    const progressLog: Array<{ bytes: number; total: number; force: boolean }> =
      [];
    const retries: DownloadRetryNotice[] = [];
    let fetchCalls = 0;
    let firstProgressBeforeFetch:
      | { bytes: number; total: number; force: boolean }
      | undefined;

    await downloadUpdatePackage({
      url: new URL("https://releases.example.com/LingerX-0.10.4.tar.zst"),
      file: destFile,
      partFile: part,
      pkg,
      platform: process.platform,
      signal: new AbortController().signal,
      maxConsecutiveFailures: 2,
      progressResetBytes: 500,
      retryDelayMs: 0,
      onProgress: (bytes, total, force) => {
        progressLog.push({ bytes, total, force });
      },
      onRetry: (notice) => retries.push(notice),
      fetch: async (_url, init) => {
        fetchCalls += 1;
        if (fetchCalls === 1) {
          firstProgressBeforeFetch = progressLog[0];
        }
        const range = new Headers(init?.headers).get("range");
        const match = /^bytes=(\d+)-$/.exec(range ?? "");
        const offset = match ? Number(match[1]) : 0;
        const remaining = payload.subarray(offset);
        // Drop every 1,000 bytes across 8 consecutive segments (> maxConsecutiveFailures=2).
        const chunkLen = Math.min(1_000, remaining.length);
        const isLast = offset + chunkLen >= payload.length;
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(remaining.subarray(0, chunkLen));
              if (isLast) {
                controller.close();
              }
              return;
            }
            const err = new Error("read ECONNRESET") as NodeJS.ErrnoException;
            err.code = "ECONNRESET";
            controller.error(err);
          },
        });
        return new Response(stream, {
          status: offset > 0 ? 206 : 200,
          headers:
            offset > 0
              ? {
                  "content-range": `bytes ${offset}-${payload.length - 1}/${payload.length}`,
                  "content-length": String(remaining.length),
                  etag: '"etag-v1"',
                }
              : {
                  "content-length": String(payload.length),
                  etag: '"etag-v1"',
                },
        });
      },
    });

    expect(firstProgressBeforeFetch).toEqual({
      bytes: 2_000,
      total: payload.length,
      force: true,
    });
    expect(fetchCalls).toBe(8);
    expect(retries).toHaveLength(7);
    expect(retries.every((r) => r.consecutiveFailures === 0)).toBe(true);
    expect(retries.every((r) => r.errorKind === "network")).toBe(true);
    expect(existsSync(destFile)).toBe(true);
    expect(existsSync(part)).toBe(false);
  });

  it("enforces maxDurationMs circuit breaker and retains .part for later resume", async () => {
    const dir = makeTempDir();
    const payload = Buffer.alloc(4_096, 0x42);
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const pkg = {
      file: "LingerX-0.10.4.tar.zst",
      sha256,
      size: payload.length,
    };
    const destFile = path.join(dir, pkg.file);
    const part = partFilePath(destFile, pkg);
    let clock = 1_000;

    await expect(
      downloadUpdatePackage({
        url: new URL("https://releases.example.com/LingerX-0.10.4.tar.zst"),
        file: destFile,
        partFile: part,
        pkg,
        platform: process.platform,
        signal: new AbortController().signal,
        maxConsecutiveFailures: 5,
        maxDurationMs: 5_000,
        progressResetBytes: 100,
        retryDelayMs: 0,
        now: () => clock,
        fetch: async (_url, init) => {
          clock += 3_000;
          const range = new Headers(init?.headers).get("range");
          const match = /^bytes=(\d+)-$/.exec(range ?? "");
          const offset = match ? Number(match[1]) : 0;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(payload.subarray(offset, offset + 512));
              const err = new Error("socket hang up") as NodeJS.ErrnoException;
              err.code = "ECONNRESET";
              controller.error(err);
            },
          });
          return new Response(stream, {
            status: offset > 0 ? 206 : 200,
            headers:
              offset > 0
                ? {
                    "content-range": `bytes ${offset}-${payload.length - 1}/${payload.length}`,
                    "content-length": String(payload.length - offset),
                  }
                : { "content-length": String(payload.length) },
          });
        },
      }),
    ).rejects.toThrow("socket hang up");

    // Partial file is preserved so a subsequent retry resumes instead of restarting.
    expect(existsSync(part)).toBe(true);
    expect(existsSync(destFile)).toBe(false);
  });
});
