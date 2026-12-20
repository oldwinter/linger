import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

const partHandleTracker = vi.hoisted(() => ({
  active: false,
  opened: [] as Array<{
    readonly handle: FileHandle;
    readonly closeSpy: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: (async (filePath: Parameters<typeof actual.open>[0], ...rest) => {
      const handle = await actual.open(filePath, ...rest);
      if (partHandleTracker.active && String(filePath).endsWith(".part")) {
        const origClose = handle.close.bind(handle);
        const closeSpy = vi.fn(async () => origClose());
        handle.close = closeSpy;
        partHandleTracker.opened.push({ handle, closeSpy });
      }
      return handle;
    }) as typeof actual.open,
  };
});

import { UpdateFetchError } from "./update-diagnostics.js";
import {
  DownloadHttpStatusError,
  DownloadLimitError,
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
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(part, payload.subarray(0, 2_000), { mode: 0o600 });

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
    ).rejects.toThrow(DownloadLimitError);

    // Partial file is preserved so a subsequent retry resumes instead of restarting.
    expect(existsSync(part)).toBe(true);
    expect(existsSync(destFile)).toBe(false);
  });

  it("aborts slow-drip 1-byte continuous streams once maxDurationMs elapses and retains .part (P1-A)", async () => {
    const dir = makeTempDir();
    const payload = Buffer.alloc(1_024, 0x55);
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const pkg = {
      file: "LingerX-0.10.4.tar.zst",
      sha256,
      size: payload.length,
    };
    const destFile = path.join(dir, pkg.file);
    const part = partFilePath(destFile, pkg);
    const timers: NodeJS.Timeout[] = [];
    let canceled = false;

    const startedAt = Date.now();
    try {
      await expect(
        downloadUpdatePackage({
          url: new URL("https://releases.example.com/LingerX-0.10.4.tar.zst"),
          file: destFile,
          partFile: part,
          pkg,
          platform: process.platform,
          signal: new AbortController().signal,
          maxConsecutiveFailures: 3,
          maxDurationMs: 120,
          retryDelayMs: 0,
          fetch: async () => {
            let offset = 0;
            const stream = new ReadableStream<Uint8Array>({
              pull(controller) {
                return new Promise<void>((resolve) => {
                  const timer = setTimeout(() => {
                    if (canceled || offset >= payload.length) {
                      resolve();
                      return;
                    }
                    controller.enqueue(payload.subarray(offset, offset + 1));
                    offset += 1;
                    resolve();
                  }, 20);
                  timers.push(timer);
                });
              },
              cancel() {
                canceled = true;
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { "content-length": String(payload.length) },
            });
          },
        }),
      ).rejects.toThrow(DownloadLimitError);
    } finally {
      canceled = true;
      for (const timer of timers) clearTimeout(timer);
    }

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(existsSync(destFile)).toBe(false);
    expect(existsSync(part)).toBe(true);
    expect(statSync(part).size).toBeGreaterThan(0);
    expect(statSync(part).size).toBeLessThan(payload.length);
  });

  it("refuses symlink .part targets on fresh and resumed downloads without modifying the victim file (P1-F)", async () => {
    if (process.platform === "win32") return;
    const dir = makeTempDir();
    const victimDir = makeTempDir();
    const victimPath = path.join(victimDir, "victim.txt");
    const victimSentinel = "keep-this-untouched";
    writeFileSync(victimPath, victimSentinel, { mode: 0o600 });

    const payload = Buffer.alloc(1_024, 0x33);
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const pkg = {
      file: "LingerX-0.10.4.tar.zst",
      sha256,
      size: payload.length,
    };
    const destFile = path.join(dir, pkg.file);
    const part = partFilePath(destFile, pkg);

    // 1. Pre-planted symlink at .part path is rejected immediately.
    symlinkSync(victimPath, part);
    await expect(
      downloadUpdatePackage({
        url: new URL("https://releases.example.com/LingerX-0.10.4.tar.zst"),
        file: destFile,
        partFile: part,
        pkg,
        platform: process.platform,
        signal: new AbortController().signal,
        retryDelayMs: 0,
        fetch: async () =>
          new Response(payload, {
            status: 200,
            headers: { "content-length": String(payload.length) },
          }),
      }),
    ).rejects.toThrow(UpdateVerificationError);
    expect(readFileSync(victimPath, "utf8")).toBe(victimSentinel);
    expect(existsSync(destFile)).toBe(false);

    // 2. TOCTOU symlink swapped in before 206 resume append is rejected by O_NOFOLLOW.
    rmSync(part, { force: true });
    let attempt = 0;
    await expect(
      downloadUpdatePackage({
        url: new URL("https://releases.example.com/LingerX-0.10.4.tar.zst"),
        file: destFile,
        partFile: part,
        pkg,
        platform: process.platform,
        signal: new AbortController().signal,
        retryDelayMs: 0,
        fetch: async (_url, init) => {
          attempt += 1;
          const range = new Headers(init?.headers).get("range");
          if (attempt === 1) {
            let sent = false;
            const stream = new ReadableStream<Uint8Array>({
              pull(controller) {
                if (!sent) {
                  sent = true;
                  controller.enqueue(
                    payload.subarray(0, victimSentinel.length),
                  );
                  return;
                }
                const err = new Error(
                  "socket hang up",
                ) as NodeJS.ErrnoException;
                err.code = "ECONNRESET";
                controller.error(err);
              },
            });
            return new Response(stream, {
              status: 200,
              headers: {
                "content-length": String(payload.length),
                etag: '"p1-f-etag"',
              },
            });
          }
          expect(range).toBe(`bytes=${victimSentinel.length}-`);
          rmSync(part, { force: true });
          symlinkSync(victimPath, part);
          return new Response(payload.subarray(victimSentinel.length), {
            status: 206,
            headers: {
              "content-range": `bytes ${victimSentinel.length}-${payload.length - 1}/${payload.length}`,
              "content-length": String(payload.length - victimSentinel.length),
              etag: '"p1-f-etag"',
            },
          });
        },
      }),
    ).rejects.toThrow(UpdateVerificationError);
    expect(readFileSync(victimPath, "utf8")).toBe(victimSentinel);
    expect(existsSync(destFile)).toBe(false);
  });

  it("closes the .part FileHandle on external abort both before and right after reader.read() returns (P1-A)", async () => {
    const payload = Buffer.alloc(4_096, 0x5a);
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const pkg = {
      file: "LingerX-0.10.4.tar.zst",
      sha256,
      size: payload.length,
    };

    partHandleTracker.opened.length = 0;
    partHandleTracker.active = true;

    try {
      // Case 1: External abort fires after first chunk is written, right before the next reader.read().
      {
        const dir = makeTempDir();
        const destFile = path.join(dir, pkg.file);
        const part = partFilePath(destFile, pkg);
        const controller = new AbortController();
        const beforeCount = partHandleTracker.opened.length;
        let pulls = 0;

        await downloadUpdatePackage({
          url: new URL("https://releases.example.com/LingerX-0.10.4.tar.zst"),
          file: destFile,
          partFile: part,
          pkg,
          platform: process.platform,
          signal: controller.signal,
          retryDelayMs: 0,
          onProgress: (bytes) => {
            if (bytes > 0 && !controller.signal.aborted) {
              controller.abort();
            }
          },
          fetch: async () => {
            const stream = new ReadableStream<Uint8Array>({
              pull(streamController) {
                pulls += 1;
                if (pulls === 1) {
                  streamController.enqueue(payload.subarray(0, 512));
                  return;
                }
                streamController.enqueue(payload.subarray(512, 1024));
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { "content-length": String(payload.length) },
            });
          },
        });

        const opened = partHandleTracker.opened.slice(beforeCount);
        expect(opened.length).toBeGreaterThanOrEqual(1);
        for (const entry of opened) {
          expect(entry.closeSpy).toHaveBeenCalledTimes(1);
          expect(entry.handle.fd).toBe(-1);
        }
        expect(existsSync(part)).toBe(true);
        expect(statSync(part).size).toBe(512);
        // Confirm no lingering lock prevents renaming the .part file.
        const moved = `${part}.moved`;
        renameSync(part, moved);
        expect(existsSync(moved)).toBe(true);
      }

      // Case 2: External abort fires while the second reader.read() is in flight and resolves with a chunk.
      {
        const dir = makeTempDir();
        const destFile = path.join(dir, pkg.file);
        const part = partFilePath(destFile, pkg);
        const controller = new AbortController();
        const beforeCount = partHandleTracker.opened.length;
        let pulls = 0;
        let resolveFirstWritten!: () => void;
        const firstWritten = new Promise<void>((resolve) => {
          resolveFirstWritten = resolve;
        });

        await downloadUpdatePackage({
          url: new URL("https://releases.example.com/LingerX-0.10.4.tar.zst"),
          file: destFile,
          partFile: part,
          pkg,
          platform: process.platform,
          signal: controller.signal,
          retryDelayMs: 0,
          onProgress: (bytes) => {
            if (bytes === 256) {
              resolveFirstWritten();
            }
          },
          fetch: async () => {
            const stream = new ReadableStream<Uint8Array>({
              async pull(streamController) {
                pulls += 1;
                if (pulls === 1) {
                  streamController.enqueue(payload.subarray(0, 256));
                  return;
                }
                await firstWritten;
                // Enqueue the next chunk and abort simultaneously so reader.read()
                // returns `{ done: false, value }` with `signal.aborted === true`.
                streamController.enqueue(payload.subarray(256, 512));
                controller.abort();
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { "content-length": String(payload.length) },
            });
          },
        });

        const opened = partHandleTracker.opened.slice(beforeCount);
        expect(opened.length).toBeGreaterThanOrEqual(1);
        for (const entry of opened) {
          expect(entry.closeSpy).toHaveBeenCalledTimes(1);
          expect(entry.handle.fd).toBe(-1);
        }
        expect(existsSync(part)).toBe(true);
        expect(statSync(part).size).toBe(256);
        const moved = `${part}.moved`;
        renameSync(part, moved);
        expect(existsSync(moved)).toBe(true);
      }
    } finally {
      partHandleTracker.active = false;
      partHandleTracker.opened.length = 0;
    }
  });
});
