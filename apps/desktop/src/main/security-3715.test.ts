import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs, {
  constants as fsConstants,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { inflateRawSync } from "node:zlib";

import type { NativeImage } from "electron";
import { afterEach, describe, expect, it } from "vitest";

import {
  collectDiagnostics,
  excludedFromDiagnostics,
  readRecentRedactedLogs,
  redactDiagnosticPayloadText,
} from "./diagnostics.js";
import {
  DiagnosticsUploadError,
  openRegularBundleFile,
  uploadDiagnostics,
} from "./diagnostics-upload.js";
import { createSafeAttachmentReader } from "./imessage-attachments.js";
import { previewLocalImage } from "./local-image-preview-lingerx.js";
import {
  savedProviderKeys,
  savedSecretValues,
  savedSecretValuesAsync,
} from "./provider-keys.js";
import { StorageManagerBridge } from "./storage-manager.js";
import { readRollbackHistory } from "./v2-rollback-history.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function unzipEntries(file: string): Map<string, string> {
  const zip = readFileSync(file);
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const entries = new Map<string, string>();
  for (let index = 0; index < count; index += 1) {
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    const start =
      local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + size);
    entries.set(
      name,
      (method === 8 ? inflateRawSync(data) : data).toString("utf8"),
    );
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function tryCreateFifo(fifoPath: string): boolean {
  if (process.platform === "win32") return false;
  try {
    execFileSync("mkfifo", [fifoPath], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function unblockFifoIfTimedOut(fifoPath: string): void {
  try {
    const fd = fs.openSync(
      fifoPath,
      fsConstants.O_WRONLY | (fsConstants.O_NONBLOCK ?? 0),
    );
    fs.closeSync(fd);
  } catch {
    // Best-effort cleanup only.
  }
}

async function runWithWatchdog<T>(
  fifoPaths: readonly string[],
  timeoutMs: number,
  op: () => Promise<T>,
): Promise<{
  readonly timedOut: boolean;
  readonly elapsedMs: number;
  readonly outcome: T | "TIMEOUT";
}> {
  const startedAt = Date.now();
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<"TIMEOUT">((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve("TIMEOUT");
    }, timeoutMs);
  });
  try {
    const outcome = await Promise.race([op(), timeoutPromise]);
    if (timedOut) {
      for (const fifoPath of fifoPaths) {
        unblockFifoIfTimedOut(fifoPath);
      }
    }
    return { timedOut, elapsedMs: Date.now() - startedAt, outcome };
  } finally {
    clearTimeout(timer);
  }
}

interface RenameExchangeSwapper {
  stop(): Promise<number>;
}

const C_RENAMEAT2_SWAPPER = `
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef RENAME_EXCHANGE
#define RENAME_EXCHANGE 2
#endif

static int exchange_paths(const char *a, const char *b) {
#ifdef SYS_renameat2
  return (int)syscall(SYS_renameat2, AT_FDCWD, a, AT_FDCWD, b, RENAME_EXCHANGE);
#else
  return renameat2(AT_FDCWD, a, AT_FDCWD, b, RENAME_EXCHANGE);
#endif
}

int main(int argc, char **argv) {
  if (argc != 4) return 2;
  const char *a = argv[1];
  const char *b = argv[2];
  const char *stop_file = argv[3];
  unsigned long long flips = 0;
  for (int i = 0; i < 64; i++) {
    if (exchange_paths(a, b) == 0) flips++;
  }
  puts("READY");
  fflush(stdout);
  while (access(stop_file, F_OK) != 0) {
    if (exchange_paths(a, b) == 0) flips++;
  }
  printf("FLIPS=%llu\\n", flips);
  fflush(stdout);
  return 0;
}
`;

function compileRenameExchangeBinary(workDir: string): string | null {
  const srcPath = path.join(workDir, "swapper.c");
  const binPath = path.join(workDir, "swapper");
  writeFileSync(srcPath, C_RENAMEAT2_SWAPPER, "utf8");
  for (const compiler of ["cc", "gcc"]) {
    try {
      execFileSync(compiler, ["-O2", srcPath, "-o", binPath], {
        stdio: "ignore",
      });
      return binPath;
    } catch {
      // Try next compiler or fall back to python3 ctypes.
    }
  }
  return null;
}

async function startLinuxRenameExchangeSwapper(
  pathA: string,
  pathB: string,
  stopFile: string,
  workDir: string,
): Promise<RenameExchangeSwapper> {
  const binary = compileRenameExchangeBinary(workDir);
  let child: ChildProcess;
  if (binary) {
    child = spawn(binary, [pathA, pathB, stopFile], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } else {
    const script = [
      "import ctypes, os, sys",
      "libc = ctypes.CDLL('libc.so.6', use_errno=True)",
      "AT_FDCWD = -100",
      "RENAME_EXCHANGE = 2",
      "a = sys.argv[1].encode()",
      "b = sys.argv[2].encode()",
      "stop_file = sys.argv[3]",
      "flips = 0",
      "for _ in range(32):",
      "    if libc.renameat2(AT_FDCWD, a, AT_FDCWD, b, RENAME_EXCHANGE) == 0:",
      "        flips += 1",
      "sys.stdout.write('READY\\n')",
      "sys.stdout.flush()",
      "while not os.path.exists(stop_file):",
      "    if libc.renameat2(AT_FDCWD, a, AT_FDCWD, b, RENAME_EXCHANGE) == 0:",
      "        flips += 1",
      "sys.stdout.write(f'FLIPS={flips}\\n')",
      "sys.stdout.flush()",
    ].join("\n");
    child = spawn("python3", ["-c", script, pathA, pathB, stopFile], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  let stdoutBuf = "";
  let stderrBuf = "";
  let readyResolved = false;
  let resolveReady: (() => void) | undefined;
  let rejectReady: ((err: Error) => void) | undefined;
  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const exitPromise = new Promise<number>((resolve, reject) => {
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      if (!readyResolved && stdoutBuf.includes("READY\n")) {
        readyResolved = true;
        resolveReady?.();
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });
    child.once("error", (err) => {
      if (!readyResolved) {
        readyResolved = true;
        rejectReady?.(err);
      }
      reject(err);
    });
    child.once("exit", (code) => {
      if (!readyResolved) {
        readyResolved = true;
        rejectReady?.(
          new Error(
            `Swapper exited early (code=${String(code)}): ${stderrBuf}`,
          ),
        );
      }
      const match = /FLIPS=(\d+)/u.exec(stdoutBuf);
      resolve(match ? Number.parseInt(match[1]!, 10) : 0);
    });
  });

  await readyPromise;

  return {
    async stop(): Promise<number> {
      try {
        writeFileSync(stopFile, "stop\n");
      } catch {
        child.kill("SIGKILL");
      }
      const timeout = setTimeout(() => {
        if (child.exitCode === null) {
          child.kill("SIGKILL");
        }
      }, 3_000);
      try {
        return await exitPromise;
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}

function exchangePathsOnce(pathA: string, pathB: string): void {
  execFileSync("python3", [
    "-c",
    "import ctypes, sys; assert ctypes.CDLL('libc.so.6').renameat2(-100, sys.argv[1].encode(), -100, sys.argv[2].encode(), 2) == 0",
    pathA,
    pathB,
  ]);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("P1-1: provider-keys and diagnostics user.env FIFO, /dev/zero, hardlink, and symlink confinement", () => {
  it.skipIf(process.platform === "win32")(
    "fails closed fast without hanging or OOM on FIFO, /dev/zero symlink, hardlink, oversized, and symlinked home user.env while redacting benign secrets",
    async () => {
      const root = realpathSync(createTempDir("linger-sec-p1-1-"));
      const userData = path.join(root, "userData");
      const output = path.join(root, "out");
      const outside = path.join(root, "outside");
      mkdirSync(path.join(userData, "logs"), { recursive: true });
      mkdirSync(output, { recursive: true });
      mkdirSync(outside, { recursive: true });

      const benignSecret = "composio_benign_secret_value_9911";
      const customToken = "custom_env_token_secret_8822";
      const hardlinkSecret = "hardlinked_outside_secret_7733";
      const symlinkHomeSecret = "symlink_home_outside_secret_6644";

      writeFileSync(
        path.join(userData, "logs", "main.log"),
        `log line with ${benignSecret} and ${customToken}\n`,
      );

      // 1. Real POSIX FIFO at user.env
      const fifoHome = path.join(root, "home-fifo");
      const fifoEnv = path.join(fifoHome, "instances", "desktop", "user.env");
      mkdirSync(path.dirname(fifoEnv), { recursive: true });
      expect(tryCreateFifo(fifoEnv)).toBe(true);

      // 2. Symlink to /dev/zero at user.env
      const devZeroHome = path.join(root, "home-devzero");
      const devZeroEnv = path.join(
        devZeroHome,
        "instances",
        "desktop",
        "user.env",
      );
      mkdirSync(path.dirname(devZeroEnv), { recursive: true });
      symlinkSync("/dev/zero", devZeroEnv);

      // 3. Hardlinked user.env (nlink = 2)
      const hardlinkHome = path.join(root, "home-hardlink");
      const hardlinkEnv = path.join(
        hardlinkHome,
        "instances",
        "desktop",
        "user.env",
      );
      mkdirSync(path.dirname(hardlinkEnv), { recursive: true });
      const outsideEnv = path.join(outside, "external.env");
      writeFileSync(outsideEnv, `COMPOSIO_API_KEY=${hardlinkSecret}\n`);
      linkSync(outsideEnv, hardlinkEnv);
      expect(lstatSync(hardlinkEnv, { bigint: true }).nlink).toBe(2n);

      // 4. Symlinked home directory
      const symlinkHomeTarget = path.join(outside, "real-home");
      const symlinkHomeEnv = path.join(
        symlinkHomeTarget,
        "instances",
        "desktop",
        "user.env",
      );
      mkdirSync(path.dirname(symlinkHomeEnv), { recursive: true });
      writeFileSync(symlinkHomeEnv, `COMPOSIO_API_KEY=${symlinkHomeSecret}\n`);
      const symlinkHome = path.join(root, "home-symlink");
      symlinkSync(symlinkHomeTarget, symlinkHome);

      // 5. Oversized regular user.env (> 64 KiB)
      const oversizedHome = path.join(root, "home-oversized");
      const oversizedEnv = path.join(
        oversizedHome,
        "instances",
        "desktop",
        "user.env",
      );
      mkdirSync(path.dirname(oversizedEnv), { recursive: true });
      writeFileSync(
        oversizedEnv,
        `COMPOSIO_API_KEY=oversized_secret_5555\nPAD=${"x".repeat(70 * 1024)}\n`,
      );

      // 6. Benign single-link user.env
      const benignHome = path.join(root, "home-benign");
      const benignEnv = path.join(
        benignHome,
        "instances",
        "desktop",
        "user.env",
      );
      mkdirSync(path.dirname(benignEnv), { recursive: true });
      writeFileSync(
        benignEnv,
        `COMPOSIO_API_KEY=${benignSecret}\nCUSTOM_AUTH_TOKEN=${customToken}\n`,
      );

      // Sync APIs reject hostile user.env fast without hanging or OOM.
      const hostileHomes = [
        fifoHome,
        devZeroHome,
        hardlinkHome,
        symlinkHome,
        oversizedHome,
      ];
      for (const h of hostileHomes) {
        const t0 = Date.now();
        expect(savedSecretValues(h, "desktop"), `sync secrets ${h}`).toEqual(
          [],
        );
        expect(savedProviderKeys(h, "desktop"), `sync keys ${h}`).toEqual({});
        expect(Date.now() - t0).toBeLessThan(1_000);

        const asyncWatch = await runWithWatchdog([fifoEnv], 1_000, () =>
          savedSecretValuesAsync(h, "desktop"),
        );
        expect(asyncWatch.timedOut, `async secrets timeout ${h}`).toBe(false);
        expect(asyncWatch.elapsedMs).toBeLessThan(1_000);
        expect(asyncWatch.outcome).toEqual([]);
      }

      // Benign sync + async extract secrets cleanly.
      expect(savedProviderKeys(benignHome, "desktop")).toEqual({
        composio: benignSecret,
      });
      expect(savedSecretValues(benignHome, "desktop")).toEqual(
        expect.arrayContaining([benignSecret, customToken]),
      );
      expect(await savedSecretValuesAsync(benignHome, "desktop")).toEqual(
        expect.arrayContaining([benignSecret, customToken]),
      );

      // collectDiagnostics, readRecentRedactedLogs, and redactDiagnosticPayloadText
      // all return fast (< 1000ms) with hostile homes present AND still redact benign secrets.
      const allHomes = [...hostileHomes, benignHome];

      const collectWatch = await runWithWatchdog([fifoEnv], 2_000, () =>
        collectDiagnostics({
          userData,
          homes: allHomes,
          output,
          summary: { version: "0.18.0-test" },
          userHome: path.join(root, "someone"),
        }),
      );
      expect(collectWatch.timedOut).toBe(false);
      expect(collectWatch.elapsedMs).toBeLessThan(1_000);
      expect(collectWatch.outcome).not.toBe("TIMEOUT");
      if (collectWatch.outcome !== "TIMEOUT") {
        const entries = unzipEntries(collectWatch.outcome.file);
        const mainLog = entries.get("desktop/logs/main.log") ?? "";
        expect(mainLog).not.toContain(benignSecret);
        expect(mainLog).not.toContain(customToken);
        expect(mainLog).toContain("[REDACTED]");
      }

      const recentWatch = await runWithWatchdog([fifoEnv], 2_000, () =>
        readRecentRedactedLogs({
          logsDir: path.join(userData, "logs"),
          homes: allHomes,
        }),
      );
      expect(recentWatch.timedOut).toBe(false);
      expect(recentWatch.elapsedMs).toBeLessThan(1_000);
      expect(typeof recentWatch.outcome).toBe("string");
      if (typeof recentWatch.outcome === "string") {
        expect(recentWatch.outcome).not.toContain(benignSecret);
        expect(recentWatch.outcome).not.toContain(customToken);
        expect(recentWatch.outcome).toContain("[REDACTED]");
      }

      const payloadWatch = await runWithWatchdog([fifoEnv], 2_000, () =>
        redactDiagnosticPayloadText(
          `leaked ${benignSecret} and ${customToken}`,
          { homes: allHomes },
        ),
      );
      expect(payloadWatch.timedOut).toBe(false);
      expect(payloadWatch.elapsedMs).toBeLessThan(1_000);
      expect(payloadWatch.outcome).toBe("leaked [REDACTED] and [REDACTED]");
    },
  );
});

describe("P1-2: v2-rollback-history hardlink, symlink home, and FIFO confinement", () => {
  it.skipIf(process.platform === "win32")(
    "blocks external hardlink, symlinked home, and FIFO rollback-history.jsonl from leaking into summary.json while preserving benign rollback history",
    async () => {
      const root = realpathSync(createTempDir("linger-sec-p1-2-"));
      const userData = path.join(root, "userData");
      const outside = path.join(root, "outside");
      mkdirSync(userData, { recursive: true });
      mkdirSync(outside, { recursive: true });

      const makeRecord = (reason: string) =>
        JSON.stringify({
          timestamp: "2027-01-02T00:00:00Z",
          failedVersion: "0.18.1",
          restoredVersion: "0.18.0",
          stage: "healthcheck",
          changedModules: ["backend"],
          failedServices: ["teamhub"],
          reason,
          rollbackSafe: true,
          dbRestored: false,
          manualRecoveryRequired: false,
          denylisted: true,
        });

      // 1. Hardlinked rollback-history.jsonl (nlink = 2)
      const hardlinkCanary = "CANARY_HARDLINK_ROLLBACK_LEAK_3715";
      const outsideRollback = path.join(outside, "external-rollback.jsonl");
      writeFileSync(outsideRollback, `${makeRecord(hardlinkCanary)}\n`);
      const hardlinkHome = path.join(root, "home-hardlink");
      const hardlinkFile = path.join(
        hardlinkHome,
        "state",
        "rollback-history.jsonl",
      );
      mkdirSync(path.dirname(hardlinkFile), { recursive: true });
      linkSync(outsideRollback, hardlinkFile);
      expect(lstatSync(hardlinkFile, { bigint: true }).nlink).toBe(2n);

      await expect(readRollbackHistory(hardlinkHome, 5)).rejects.toThrow(
        /hardlink/i,
      );

      const outHardlink = path.join(root, "out-hardlink");
      mkdirSync(outHardlink, { recursive: true });
      const diagHardlink = await collectDiagnostics({
        userData,
        homes: [hardlinkHome],
        output: outHardlink,
        summary: { version: "0.18.0" },
      });
      const hardlinkEntries = unzipEntries(diagHardlink.file);
      expect([...hardlinkEntries.values()].join("\n")).not.toContain(
        hardlinkCanary,
      );
      const hardlinkSummary = JSON.parse(
        hardlinkEntries.get("summary.json")!,
      ) as { v2Update?: { recentRollbacks?: unknown[] } };
      expect(hardlinkSummary.v2Update?.recentRollbacks ?? []).toEqual([]);

      // 2. Symlinked home directory -> outside
      const symlinkCanary = "CANARY_SYMLINK_HOME_ROLLBACK_LEAK_3715";
      const outsideHome = path.join(outside, "linked-home");
      mkdirSync(path.join(outsideHome, "state"), { recursive: true });
      writeFileSync(
        path.join(outsideHome, "state", "rollback-history.jsonl"),
        `${makeRecord(symlinkCanary)}\n`,
      );
      const symlinkHome = path.join(root, "home-symlink");
      symlinkSync(outsideHome, symlinkHome);

      await expect(readRollbackHistory(symlinkHome, 5)).rejects.toThrow(
        /symlink|not a regular folder/i,
      );

      const outSymlink = path.join(root, "out-symlink");
      mkdirSync(outSymlink, { recursive: true });
      const diagSymlink = await collectDiagnostics({
        userData,
        homes: [symlinkHome],
        output: outSymlink,
        summary: { version: "0.18.0" },
      });
      const symlinkEntries = unzipEntries(diagSymlink.file);
      expect([...symlinkEntries.values()].join("\n")).not.toContain(
        symlinkCanary,
      );

      // 3. Real POSIX FIFO rollback-history.jsonl
      const fifoHome = path.join(root, "home-fifo");
      const fifoFile = path.join(fifoHome, "state", "rollback-history.jsonl");
      mkdirSync(path.dirname(fifoFile), { recursive: true });
      expect(tryCreateFifo(fifoFile)).toBe(true);

      const fifoReadWatch = await runWithWatchdog([fifoFile], 1_000, () =>
        readRollbackHistory(fifoHome, 5).then(
          () => "OK" as const,
          () => "REJECTED" as const,
        ),
      );
      expect(fifoReadWatch.timedOut).toBe(false);
      expect(fifoReadWatch.outcome).toBe("REJECTED");

      const outFifo = path.join(root, "out-fifo");
      mkdirSync(outFifo, { recursive: true });
      const fifoDiagWatch = await runWithWatchdog([fifoFile], 1_000, () =>
        collectDiagnostics({
          userData,
          homes: [fifoHome],
          output: outFifo,
          summary: { version: "0.18.0" },
        }),
      );
      expect(fifoDiagWatch.timedOut).toBe(false);
      expect(fifoDiagWatch.outcome).not.toBe("TIMEOUT");

      // 4. Benign single-link rollback-history.jsonl is included cleanly.
      const benignReason = "healthcheck timeout on benign node";
      const benignHome = path.join(root, "home-benign");
      mkdirSync(path.join(benignHome, "state"), { recursive: true });
      writeFileSync(
        path.join(benignHome, "state", "rollback-history.jsonl"),
        `${makeRecord(benignReason)}\n`,
      );

      const parsed = await readRollbackHistory(benignHome, 5);
      expect(parsed).toHaveLength(1);
      expect(parsed[0]?.reason).toBe(benignReason);

      const outBenign = path.join(root, "out-benign");
      mkdirSync(outBenign, { recursive: true });
      const diagBenign = await collectDiagnostics({
        userData,
        homes: [benignHome],
        output: outBenign,
        summary: { version: "0.18.0" },
      });
      const benignSummary = JSON.parse(
        unzipEntries(diagBenign.file).get("summary.json")!,
      ) as { v2Update?: { recentRollbacks?: Array<{ reason: string }> } };
      expect(benignSummary.v2Update?.recentRollbacks).toHaveLength(1);
      expect(benignSummary.v2Update?.recentRollbacks?.[0]?.reason).toBe(
        benignReason,
      );
    },
  );
});

describe("P1-3: previewLocalImage real Linux renameat2(RENAME_EXCHANGE) TOCTOU confinement", () => {
  it.skipIf(process.platform !== "linux")(
    "leaks 0 outside image bytes across >= 600 concurrent previewLocalImage calls under active renameat2(RENAME_EXCHANGE)",
    async () => {
      const root = realpathSync(createTempDir("linger-sec-p1-3-"));
      const grant = path.join(root, "allowed");
      const subDir = path.join(grant, "sub");
      const outside = path.join(root, "outside");
      const workDir = path.join(root, "work");
      mkdirSync(subDir, { recursive: true });
      mkdirSync(outside, { recursive: true });
      mkdirSync(workDir, { recursive: true });

      const pngHeader = Buffer.from("89504e470d0a1a0a", "hex");
      const benignPng = Buffer.concat([
        pngHeader,
        Buffer.from("BENIGN_ALLOWED_IMAGE_PAYLOAD", "utf8"),
      ]);
      const secretMarker = "OUTSIDE_SECRET_PNG_CANARY_3715";
      const secretPng = Buffer.concat([
        pngHeader,
        Buffer.from(secretMarker, "utf8"),
      ]);

      writeFileSync(path.join(subDir, "pic.png"), benignPng);
      writeFileSync(path.join(outside, "pic.png"), secretPng);

      const swapLink = path.join(grant, "swap_link");
      symlinkSync(outside, swapLink);

      const targetPath = path.join(subDir, "pic.png");
      let leaked = 0;
      let blocked = 0;

      const decode = async (data: Buffer): Promise<NativeImage> => {
        if (data.includes(secretMarker)) {
          leaked += 1;
        }
        return {
          isEmpty: () => false,
          getSize: () => ({ width: 32, height: 32 }),
          toDataURL: () => `data:image/png;base64,${data.toString("base64")}`,
          resize: () => {
            throw new Error("unexpected resize");
          },
        } as unknown as NativeImage;
      };

      const stopFile = path.join(root, "stop-p1-3");
      const swapper = await startLinuxRenameExchangeSwapper(
        subDir,
        swapLink,
        stopFile,
        workDir,
      );

      let flips: number;
      try {
        const iterations = 640;
        const batchSize = 16;
        for (let offset = 0; offset < iterations; offset += batchSize) {
          const results = await Promise.all(
            Array.from({ length: batchSize }, () =>
              previewLocalImage(targetPath, [grant], decode),
            ),
          );
          for (const res of results) {
            if (!res.ok) {
              blocked += 1;
            } else {
              const decoded = Buffer.from(
                res.dataUrl.replace("data:image/png;base64,", ""),
                "base64",
              );
              if (decoded.includes(secretMarker)) {
                leaked += 1;
              }
              expect(decoded.equals(benignPng)).toBe(true);
            }
          }
        }
      } finally {
        flips = await swapper.stop();
      }

      expect(flips).toBeGreaterThan(0);
      expect(blocked).toBeGreaterThan(0);
      expect(leaked).toBe(0);

      // Restore directory if swapper halted on an odd flip and verify benign preview works.
      if (lstatSync(subDir).isSymbolicLink()) {
        exchangePathsOnce(subDir, swapLink);
      }
      const benignRes = await previewLocalImage(targetPath, [grant], decode);
      expect(benignRes.ok).toBe(true);
      if (benignRes.ok) {
        const decoded = Buffer.from(
          benignRes.dataUrl.replace("data:image/png;base64,", ""),
          "base64",
        );
        expect(decoded.equals(benignPng)).toBe(true);
      }
    },
    30_000,
  );
});

describe("P1-4: storage-manager dirfd-anchored log cleanup under real Linux renameat2(RENAME_EXCHANGE)", () => {
  it.skipIf(process.platform !== "linux")(
    "deletes 0 external victim files across >= 120 ROTATED_ARCHIVE_LOG_RE targets under active renameat2(RENAME_EXCHANGE) while still cleaning legitimate rotated logs",
    async () => {
      const root = realpathSync(createTempDir("linger-sec-p1-4-"));
      const userDataDir = path.join(root, "userData");
      const homeDir = path.join(root, "home");
      const lingerHomeDir = path.join(homeDir, ".lingerx");
      const logsDir = path.join(userDataDir, "logs");
      const victimDir = path.join(root, "victim");
      const workDir = path.join(root, "work");
      mkdirSync(logsDir, { recursive: true });
      mkdirSync(lingerHomeDir, { recursive: true });
      mkdirSync(victimDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });

      const victimCount = 140;
      const victimPaths: string[] = [];
      for (let i = 0; i < victimCount; i += 1) {
        const victimFile = path.join(
          victimDir,
          `precious-${String(i).padStart(3, "0")}.log.1`,
        );
        writeFileSync(victimFile, `victim-payload-${String(i)}\n`);
        victimPaths.push(victimFile);
      }

      // Seed rotated logs inside real userData/logs so cleanup has real work while swapping.
      for (let i = 0; i < 40; i += 1) {
        writeFileSync(
          path.join(logsDir, `desktop-20260101.${String(i + 1)}.log`),
          `rotated-${String(i)}\n`,
        );
      }

      const swapLink = path.join(userDataDir, "swap_link");
      symlinkSync(victimDir, swapLink);

      const fixedNow = Date.UTC(2026, 11, 21, 14, 0, 0);
      const bridge = new StorageManagerBridge({
        userDataDir,
        homeDir,
        lingerHomeDir,
        openPath: async () => "",
        now: () => fixedNow,
      });

      const stopFile = path.join(root, "stop-p1-4");
      const swapper = await startLinuxRenameExchangeSwapper(
        logsDir,
        swapLink,
        stopFile,
        workDir,
      );

      let flips: number;
      try {
        for (let round = 0; round < 40; round += 1) {
          await bridge.cleanup({ categories: ["old_logs_and_updates"] });
        }
      } finally {
        flips = await swapper.stop();
      }

      expect(flips).toBeGreaterThan(0);

      let victimDeleted = 0;
      for (const vf of victimPaths) {
        if (!existsSync(vf)) {
          victimDeleted += 1;
        }
      }
      expect(victimDeleted).toBe(0);

      // Also stress intermediate ancestor swap on <lingerHome>/instances/desktop/native/logs.
      const nativeDir = path.join(
        lingerHomeDir,
        "instances",
        "desktop",
        "native",
      );
      const nativeLogsDir = path.join(nativeDir, "logs");
      const nativeVictimParent = path.join(root, "victim-native-parent");
      const nativeVictimLogs = path.join(nativeVictimParent, "logs");
      mkdirSync(nativeLogsDir, { recursive: true });
      mkdirSync(nativeVictimLogs, { recursive: true });
      const nativeVictimPaths: string[] = [];
      for (let i = 0; i < 40; i += 1) {
        const vf = path.join(nativeVictimLogs, `teamhub.${String(i + 1)}.log`);
        writeFileSync(vf, `native-victim-${String(i)}\n`);
        nativeVictimPaths.push(vf);
      }
      writeFileSync(
        path.join(nativeLogsDir, "teamhub.1.log"),
        "real-rotated-native\n",
      );
      const nativeSwapLink = path.join(
        lingerHomeDir,
        "instances",
        "desktop",
        "native_swap_link",
      );
      symlinkSync(nativeVictimParent, nativeSwapLink);

      const stopNative = path.join(root, "stop-p1-4-native");
      const nativeSwapper = await startLinuxRenameExchangeSwapper(
        nativeDir,
        nativeSwapLink,
        stopNative,
        workDir,
      );
      let nativeFlips: number;
      try {
        for (let round = 0; round < 30; round += 1) {
          await bridge.cleanup({ categories: ["old_logs_and_updates"] });
        }
      } finally {
        nativeFlips = await nativeSwapper.stop();
      }
      expect(nativeFlips).toBeGreaterThan(0);
      expect(nativeVictimPaths.filter((p) => !existsSync(p)).length).toBe(0);

      // Restore directories if swapper halted on an odd flip.
      if (lstatSync(logsDir).isSymbolicLink()) {
        exchangePathsOnce(logsDir, swapLink);
      }
      if (lstatSync(nativeDir).isSymbolicLink()) {
        exchangePathsOnce(nativeDir, nativeSwapLink);
      }

      // Verify legitimate rotated logs are cleaned while active logs and hardlinks survive.
      const legitOld = path.join(logsDir, "desktop-20260105.log");
      const legitRotated = path.join(logsDir, "app.log.2");
      const activeToday = path.join(logsDir, "desktop-20261221.log");
      const hardlinkedRotated = path.join(logsDir, "hardlinked.log.1");
      const outsideAnchor = path.join(victimDir, "anchor.log.1");
      writeFileSync(legitOld, "old-log-bytes");
      writeFileSync(legitRotated, "rotated-log-bytes");
      writeFileSync(activeToday, "active-today-bytes");
      writeFileSync(outsideAnchor, "external-anchor-bytes");
      linkSync(outsideAnchor, hardlinkedRotated);

      const benignCleanup = await bridge.cleanup({
        categories: ["old_logs_and_updates"],
      });
      expect(benignCleanup.cleanedItems).toBeGreaterThanOrEqual(2);
      expect(benignCleanup.freedBytes).toBeGreaterThanOrEqual(
        Buffer.byteLength("old-log-bytes") +
          Buffer.byteLength("rotated-log-bytes"),
      );
      expect(existsSync(legitOld)).toBe(false);
      expect(existsSync(legitRotated)).toBe(false);
      expect(existsSync(activeToday)).toBe(true);
      expect(existsSync(hardlinkedRotated)).toBe(true);
      expect(existsSync(outsideAnchor)).toBe(true);
    },
    30_000,
  );
});

describe("P1-5: createSafeAttachmentReader real Linux renameat2(RENAME_EXCHANGE) TOCTOU confinement", () => {
  it.skipIf(process.platform !== "linux")(
    "leaks 0 outside bytes across >= 600 concurrent createSafeAttachmentReader calls under active renameat2(RENAME_EXCHANGE)",
    async () => {
      const root = realpathSync(createTempDir("linger-sec-p1-5-"));
      const attRoot = path.join(root, "Attachments");
      const subDir = path.join(attRoot, "sub");
      const outside = path.join(root, "outside");
      const workDir = path.join(root, "work");
      mkdirSync(subDir, { recursive: true });
      mkdirSync(outside, { recursive: true });
      mkdirSync(workDir, { recursive: true });

      const benignBody = "BENIGN_IMSG_ATTACHMENT_3715";
      const secretBody = "OUTSIDE_IMSG_FDA_SECRET_CANARY_3715";
      writeFileSync(path.join(subDir, "note.txt"), benignBody, "utf8");
      writeFileSync(path.join(outside, "note.txt"), secretBody, "utf8");

      const swapLink = path.join(attRoot, "swap_link");
      symlinkSync(outside, swapLink);

      const reader = createSafeAttachmentReader(attRoot);
      const targetPath = path.join(subDir, "note.txt");

      const stopFile = path.join(root, "stop-p1-5");
      const swapper = await startLinuxRenameExchangeSwapper(
        subDir,
        swapLink,
        stopFile,
        workDir,
      );

      let leaked = 0;
      let blocked = 0;
      let flips: number;
      try {
        const iterations = 640;
        const batchSize = 16;
        for (let offset = 0; offset < iterations; offset += batchSize) {
          const results = await Promise.all(
            Array.from({ length: batchSize }, () => reader(targetPath, 4096)),
          );
          for (const bytes of results) {
            if (!bytes) {
              blocked += 1;
            } else {
              const text = new TextDecoder().decode(bytes);
              if (text.includes(secretBody)) {
                leaked += 1;
              }
              expect(text).toBe(benignBody);
            }
          }
        }
      } finally {
        flips = await swapper.stop();
      }

      expect(flips).toBeGreaterThan(0);
      expect(blocked).toBeGreaterThan(0);
      expect(leaked).toBe(0);

      // Restore directory if swapper halted on an odd flip and verify benign read works.
      if (lstatSync(subDir).isSymbolicLink()) {
        exchangePathsOnce(subDir, swapLink);
      }
      const benignBytes = await reader(targetPath, 4096);
      expect(benignBytes).toBeDefined();
      expect(new TextDecoder().decode(benignBytes)).toBe(benignBody);

      // Symlinked attachmentsRoot is rejected fail-closed.
      const symlinkRoot = path.join(root, "symlink-attachments");
      symlinkSync(outside, symlinkRoot);
      const symlinkRootReader = createSafeAttachmentReader(symlinkRoot);
      expect(
        await symlinkRootReader(path.join(symlinkRoot, "note.txt"), 4096),
      ).toBeUndefined();
    },
    30_000,
  );
});

describe("P3-4 and P3-5: diagnostics credential exclusions and openRegularBundleFile hardening", () => {
  it("excludes .p8, .keychain, .keychain-db, and .gitconfig from diagnostics bundles", () => {
    for (const candidate of [
      "/Users/alice/AuthKey_ABC123.p8",
      "C:\\Users\\alice\\Keys\\apns.P8",
      "/Users/alice/Library/Keychains/login.keychain",
      "/Users/alice/Library/Keychains/login.keychain-db",
      "C:\\Users\\alice\\login.keychain-db.",
      "/Users/alice/.gitconfig",
      "C:\\Users\\alice\\.GITCONFIG ",
    ]) {
      expect(excludedFromDiagnostics(candidate), candidate).toBe(true);
    }
  });

  it.skipIf(process.platform === "win32")(
    "rejects hardlinked bundles (nlink=2) and POSIX FIFOs fast in openRegularBundleFile and uploadDiagnostics",
    async () => {
      const root = realpathSync(createTempDir("linger-sec-p3-5-"));
      const outside = path.join(root, "outside");
      mkdirSync(outside, { recursive: true });

      const regularBundle = path.join(root, "bundle.zip");
      writeFileSync(regularBundle, "PK\x03\x04benign-zip-bytes");

      const outsideTarget = path.join(outside, "target.zip");
      writeFileSync(outsideTarget, "external-secret-zip");
      const hardlinkedBundle = path.join(root, "hardlinked.zip");
      linkSync(outsideTarget, hardlinkedBundle);
      expect(lstatSync(hardlinkedBundle, { bigint: true }).nlink).toBe(2n);

      const fifoBundle = path.join(root, "fifo.zip");
      expect(tryCreateFifo(fifoBundle)).toBe(true);

      // Benign single-link regular file opens cleanly.
      const handle = await openRegularBundleFile(regularBundle);
      await handle.close();

      // Hardlinked bundle is rejected with retryable=false DiagnosticsUploadError.
      await expect(
        openRegularBundleFile(hardlinkedBundle),
      ).rejects.toMatchObject({
        name: "DiagnosticsUploadError",
        retryable: false,
      });

      await expect(
        uploadDiagnostics({
          endpoint: "https://diagnostics.example.com/v1/reports",
          file: hardlinkedBundle,
          bytes: 19,
          client: { version: "0.18.0", platform: "linux-x64" },
        }),
      ).rejects.toBeInstanceOf(DiagnosticsUploadError);

      // Real POSIX FIFO is rejected fast without hanging.
      const fifoOpenWatch = await runWithWatchdog([fifoBundle], 1_000, () =>
        openRegularBundleFile(fifoBundle).then(
          async (h) => {
            await h.close();
            return "OPENED" as const;
          },
          (err: unknown) => err,
        ),
      );
      expect(fifoOpenWatch.timedOut).toBe(false);
      expect(fifoOpenWatch.elapsedMs).toBeLessThan(1_000);
      expect(fifoOpenWatch.outcome).toBeInstanceOf(DiagnosticsUploadError);
      expect(fifoOpenWatch.outcome).toMatchObject({ retryable: false });

      const fifoUploadWatch = await runWithWatchdog([fifoBundle], 1_000, () =>
        uploadDiagnostics({
          endpoint: "https://diagnostics.example.com/v1/reports",
          file: fifoBundle,
          bytes: 16,
          client: { version: "0.18.0", platform: "linux-x64" },
        }).then(
          () => "UPLOADED" as const,
          (err: unknown) => err,
        ),
      );
      expect(fifoUploadWatch.timedOut).toBe(false);
      expect(fifoUploadWatch.elapsedMs).toBeLessThan(1_000);
      expect(fifoUploadWatch.outcome).toBeInstanceOf(DiagnosticsUploadError);
      expect(fifoUploadWatch.outcome).toMatchObject({ retryable: false });
    },
  );
});
