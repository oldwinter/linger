import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { BundleStoreModule } from "./bundle-store.js";
import {
  openPinnedConfinedDirectory,
  readEntryIdentity,
  removeConfinedEntryRecursive,
  writeFileAtomicInPinnedDir,
} from "./confined-dirfd-fs.js";
import {
  DIAGNOSTICS_UPLOAD_SCHEMA,
  DiagnosticsUploadError,
  openRegularBundleFile,
  uploadDiagnostics,
} from "./diagnostics-upload.js";
import { StorageManagerBridge } from "./storage-manager.js";
import { UpdaterModule } from "./updater.js";
import {
  appendRollbackHistory,
  readRollbackHistory,
  rollbackHistoryPath,
  type RollbackHistoryEntry,
} from "./v2-rollback-history.js";

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function countOpenFdsUnder(root: string): number {
  if (process.platform !== "linux") return 0;
  let count = 0;
  for (const entry of readdirSync("/proc/self/fd")) {
    try {
      const target = readlinkSync(`/proc/self/fd/${entry}`);
      if (target === root || target.startsWith(`${root}/`)) {
        count += 1;
      }
    } catch {
      // Descriptor closed concurrently while iterating.
    }
  }
  return count;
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

function compileRenameExchangeBinary(workDir: string): string {
  const srcPath = path.join(workDir, "swapper.c");
  const binPath = path.join(workDir, "swapper");
  writeFileSync(srcPath, C_RENAMEAT2_SWAPPER, "utf8");
  let lastError: unknown;
  for (const compiler of ["cc", "gcc"]) {
    try {
      execFileSync(compiler, ["-O2", srcPath, "-o", binPath], {
        stdio: "ignore",
      });
      return binPath;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `Failed to compile renameat2 swapper helper: ${String(lastError)}`,
  );
}

async function startLinuxRenameExchangeSwapper(
  pathA: string,
  pathB: string,
  stopFile: string,
  workDir: string,
): Promise<RenameExchangeSwapper> {
  const binary = compileRenameExchangeBinary(workDir);
  const child: ChildProcess = spawn(binary, [pathA, pathB, stopFile], {
    stdio: ["ignore", "pipe", "pipe"],
  });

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
        if (child.exitCode === null) child.kill("SIGKILL");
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

function makeRollbackEntry(index: number): RollbackHistoryEntry {
  return {
    timestamp: `2027-01-02T00:00:${String(index % 60).padStart(2, "0")}Z`,
    failedVersion: `0.18.${String(index + 1)}`,
    restoredVersion: `0.18.${String(index)}`,
    stage: "healthcheck",
    changedModules: ["backend"],
    failedServices: ["teamhub"],
    reason: `probe failed iteration ${String(index)}`,
    rollbackSafe: true,
    dbRestored: false,
    manualRecoveryRequired: false,
    denylisted: true,
  };
}

afterEach(async () => {
  await Promise.all(
    activeServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("P1-1 (#3742): UpdaterModule.pruneStaleUpdateDownloads & StorageManagerBridge old_logs_and_updates renameat2 confinement", () => {
  it.skipIf(process.platform !== "linux")(
    "deletes 0 outside victim files under high-frequency renameat2(RENAME_EXCHANGE) while still pruning legitimate stale update downloads",
    async () => {
      const root = realpathSync(createTempDir("linger-3742-p1-1-"));
      const userDataDir = path.join(root, "userData");
      const homeDir = path.join(root, "home");
      const lingerHomeDir = path.join(homeDir, ".lingerx");
      const updatesDir = path.join(userDataDir, "updates");
      const logsDir = path.join(userDataDir, "logs");
      const victimOutside = path.join(root, "victim-outside");
      const victimSub = path.join(victimOutside, "nested-victim");
      const workDir = path.join(root, "work");
      mkdirSync(updatesDir, { recursive: true });
      mkdirSync(logsDir, { recursive: true });
      mkdirSync(lingerHomeDir, { recursive: true });
      mkdirSync(victimSub, { recursive: true });
      mkdirSync(workDir, { recursive: true });

      const victimFiles: string[] = [];
      for (let i = 0; i < 120; i += 1) {
        const vf = path.join(
          victimOutside,
          `victim-${String(i).padStart(3, "0")}.bin`,
        );
        writeFileSync(vf, `outside-precious-${String(i)}\n`);
        victimFiles.push(vf);
      }
      const nestedVictimFile = path.join(victimSub, "deep-precious.bin");
      writeFileSync(nestedVictimFile, "nested-precious-data\n");
      victimFiles.push(nestedVictimFile);

      // Seed real stale downloads inside userData/updates so pruning does real work while swapping.
      for (let i = 0; i < 20; i += 1) {
        writeFileSync(
          path.join(updatesDir, `stale-pkg-${String(i)}.zip`),
          `stale-bytes-${String(i)}\n`,
        );
      }
      const staleDir = path.join(updatesDir, "stale-stage-0.14.0");
      mkdirSync(path.join(staleDir, "sub"), { recursive: true });
      writeFileSync(path.join(staleDir, "sub", "old.bin"), "stale-nested");

      const swapLink = path.join(userDataDir, "updates_swap_link");
      symlinkSync(victimOutside, swapLink);

      const updater = new UpdaterModule({
        version: "0.18.0",
        platform: "linux",
        arch: "x64",
        install: { kind: "download" },
        downloadDirectory: updatesDir,
        logDirectory: logsDir,
        restart: async () => {},
        quit: async () => {},
        openExternal: async () => {},
      });

      const bridge = new StorageManagerBridge({
        userDataDir,
        homeDir,
        lingerHomeDir,
        openPath: async () => "",
        updateDownloads: {
          inspectStaleDownloads: (budget) =>
            updater.inspectStaleUpdateDownloads(budget),
          pruneStaleDownloads: () => updater.pruneStaleUpdateDownloads(),
        },
      });

      const stopFile = path.join(root, "stop-p1-1");
      const swapper = await startLinuxRenameExchangeSwapper(
        updatesDir,
        swapLink,
        stopFile,
        workDir,
      );

      let flips: number;
      try {
        for (let round = 0; round < 40; round += 1) {
          if (round % 2 === 0) {
            await updater.pruneStaleUpdateDownloads();
          } else {
            await bridge.cleanup({ categories: ["old_logs_and_updates"] });
          }
        }
      } finally {
        flips = await swapper.stop();
      }

      expect(flips).toBeGreaterThan(100);
      const deletedVictims = victimFiles.filter((vf) => !existsSync(vf));
      expect(deletedVictims).toEqual([]);
      expect(readFileSync(nestedVictimFile, "utf8")).toBe(
        "nested-precious-data\n",
      );

      // Restore directory if swapper halted on an odd flip.
      if (lstatSync(updatesDir).isSymbolicLink()) {
        exchangePathsOnce(updatesDir, swapLink);
      }

      // Static symlink inside updatesDir is skipped while real stale entries are pruned cleanly.
      const legitFile = path.join(updatesDir, "legit-expired.dmg");
      const legitDir = path.join(updatesDir, "legit-stage-dir");
      const escapeLink = path.join(updatesDir, "escape-to-victim");
      mkdirSync(path.join(legitDir, "inner"), { recursive: true });
      writeFileSync(legitFile, Buffer.alloc(1_024, 0x41));
      writeFileSync(
        path.join(legitDir, "inner", "bin"),
        Buffer.alloc(512, 0x42),
      );
      symlinkSync(victimOutside, escapeLink);

      const pruned = await updater.pruneStaleUpdateDownloads();
      expect(pruned.cleanedItems).toBeGreaterThanOrEqual(2);
      expect(pruned.freedBytes).toBeGreaterThanOrEqual(1_536);
      expect(pruned.errors).toEqual([]);
      expect(existsSync(legitFile)).toBe(false);
      expect(existsSync(legitDir)).toBe(false);
      expect(lstatSync(escapeLink).isSymbolicLink()).toBe(true);
      expect(victimFiles.every((vf) => existsSync(vf))).toBe(true);

      // Static symlinked downloadDirectory fails closed with 0 victim deletions.
      const staticLinkDir = path.join(userDataDir, "static-updates-link");
      symlinkSync(victimOutside, staticLinkDir);
      const symlinkUpdater = new UpdaterModule({
        version: "0.18.0",
        platform: "linux",
        arch: "x64",
        install: { kind: "download" },
        downloadDirectory: staticLinkDir,
        logDirectory: logsDir,
        restart: async () => {},
        quit: async () => {},
        openExternal: async () => {},
      });
      const staticRes = await symlinkUpdater.pruneStaleUpdateDownloads();
      expect(staticRes.cleanedItems).toBe(0);
      expect(victimFiles.every((vf) => existsSync(vf))).toBe(true);

      expect(countOpenFdsUnder(root)).toBe(0);
    },
    30_000,
  );
});

describe("P1-2 (#3742): v2-rollback-history appendRollbackHistory renameat2 dirfd & fchmod confinement", () => {
  it.skipIf(process.platform !== "linux")(
    "never writes rollback-history.jsonl into external victimDir or mutates its 0o755 mode under active renameat2(RENAME_EXCHANGE)",
    async () => {
      const root = realpathSync(createTempDir("linger-3742-p1-2-"));
      const home = path.join(root, "home");
      const stateDir = path.join(home, "state");
      const victimDir = path.join(root, "victim-dir");
      const workDir = path.join(root, "work");
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(victimDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      chmodSync(victimDir, 0o755);
      expect(statSync(victimDir).mode & 0o777).toBe(0o755);

      const swapLink = path.join(home, "state_swap_link");
      symlinkSync(victimDir, swapLink);

      const stopFile = path.join(root, "stop-p1-2");
      const swapper = await startLinuxRenameExchangeSwapper(
        stateDir,
        swapLink,
        stopFile,
        workDir,
      );

      let flips: number;
      let rejected = 0;
      try {
        for (let i = 0; i < 60; i += 1) {
          try {
            await appendRollbackHistory(home, makeRollbackEntry(i));
          } catch {
            rejected += 1;
          }
        }
      } finally {
        flips = await swapper.stop();
      }

      expect(flips).toBeGreaterThan(50);
      expect(rejected).toBeGreaterThan(0);
      expect(statSync(victimDir).mode & 0o777).toBe(0o755);
      expect(existsSync(path.join(victimDir, "rollback-history.jsonl"))).toBe(
        false,
      );
      expect(readdirSync(victimDir)).toEqual([]);

      // Restore directory if swapper halted on an odd flip.
      if (lstatSync(stateDir).isSymbolicLink()) {
        exchangePathsOnce(stateDir, swapLink);
      }

      // Legitimate append writes 0o600 file inside 0o700 <home>/state cleanly.
      const finalEntry = makeRollbackEntry(99);
      await appendRollbackHistory(home, finalEntry);
      expect(statSync(stateDir).mode & 0o777).toBe(0o700);
      expect(statSync(rollbackHistoryPath(home)).mode & 0o777).toBe(0o600);
      const history = await readRollbackHistory(home);
      expect(history.at(-1)?.failedVersion).toBe(finalEntry.failedVersion);

      // Hardlinked rollback-history.jsonl is rejected fail-closed on append.
      const hardlinkHome = path.join(root, "home-hardlink");
      const hardlinkState = path.join(hardlinkHome, "state");
      mkdirSync(hardlinkState, { recursive: true });
      const externalAnchor = path.join(victimDir, "anchor.jsonl");
      writeFileSync(externalAnchor, "external-anchor\n");
      linkSync(
        externalAnchor,
        path.join(hardlinkState, "rollback-history.jsonl"),
      );
      await expect(
        appendRollbackHistory(hardlinkHome, makeRollbackEntry(1)),
      ).rejects.toThrow(/hardlink/i);
      expect(readFileSync(externalAnchor, "utf8")).toBe("external-anchor\n");

      // Fresh non-existent <home> path creates 0o700 dir and 0o600 file cleanly.
      const freshHome = path.join(root, "fresh-home", "nested");
      await appendRollbackHistory(freshHome, makeRollbackEntry(7));
      expect(statSync(path.join(freshHome, "state")).mode & 0o777).toBe(0o700);
      expect(statSync(rollbackHistoryPath(freshHome)).mode & 0o777).toBe(0o600);
      expect((await readRollbackHistory(freshHome)).length).toBe(1);

      expect(countOpenFdsUnder(root)).toBe(0);
    },
    30_000,
  );
});

describe("P1-3 (#3742): diagnostics-upload parent symlink confinement & single-FD POST->PUT TOCTOU immunity", () => {
  it.skipIf(process.platform !== "linux")(
    "blocks static parent symlink with 0 HTTP calls and never exfiltrates swapped outside file when outbox swaps mid-POST",
    async () => {
      const root = realpathSync(createTempDir("linger-3742-p1-3-"));
      const outbox = path.join(root, "outbox");
      const outside = path.join(root, "outside");
      mkdirSync(outbox, { recursive: true });
      mkdirSync(outside, { recursive: true });

      // Same exact length so Content-Length cannot accidentally distinguish them.
      const benignContent = Buffer.from(
        "BENIGN_DIAGNOSTICS_ZIP_PAYLOAD_3742_OK!",
        "utf8",
      );
      const secretContent = Buffer.from(
        "SECRET_OUTSIDE_FILE_EXFIL_3742_CANARY!!",
        "utf8",
      );
      expect(benignContent.length).toBe(secretContent.length);

      const bundlePath = path.join(outbox, "bundle.zip");
      const outsideBundlePath = path.join(outside, "bundle.zip");
      writeFileSync(bundlePath, benignContent);
      writeFileSync(outsideBundlePath, secretContent);

      // 1. Static parent symlink (outbox -> outside) rejected fail-closed with 0 HTTP calls.
      const staticSymlinkOutbox = path.join(root, "symlink-outbox");
      symlinkSync(outside, staticSymlinkOutbox);
      let staticPostCalls = 0;
      let staticPutCalls = 0;
      const staticServer = http.createServer((req, res) => {
        if (req.method === "POST") staticPostCalls += 1;
        if (req.method === "PUT") staticPutCalls += 1;
        res.writeHead(500).end();
      });
      await new Promise<void>((resolve) =>
        staticServer.listen(0, "127.0.0.1", resolve),
      );
      activeServers.push(staticServer);
      const staticPort = (staticServer.address() as AddressInfo).port;
      const staticEndpoint = `http://127.0.0.1:${String(staticPort)}/v1/reports`;

      await expect(
        openRegularBundleFile(
          path.join(staticSymlinkOutbox, "bundle.zip"),
          staticSymlinkOutbox,
        ),
      ).rejects.toMatchObject({
        name: "DiagnosticsUploadError",
        retryable: false,
      });

      await expect(
        uploadDiagnostics({
          endpoint: staticEndpoint,
          file: path.join(staticSymlinkOutbox, "bundle.zip"),
          bytes: secretContent.length,
          allowedRootDir: staticSymlinkOutbox,
          client: { version: "0.18.0", platform: "linux-x64" },
        }),
      ).rejects.toBeInstanceOf(DiagnosticsUploadError);

      await expect(
        uploadDiagnostics({
          endpoint: staticEndpoint,
          file: path.join(staticSymlinkOutbox, "bundle.zip"),
          bytes: secretContent.length,
          client: { version: "0.18.0", platform: "linux-x64" },
        }),
      ).rejects.toBeInstanceOf(DiagnosticsUploadError);

      // Nested symlink subdirectory inside real outbox is also rejected with 0 HTTP calls.
      const nestedSubLink = path.join(outbox, "nested-escape");
      symlinkSync(outside, nestedSubLink);
      await expect(
        uploadDiagnostics({
          endpoint: staticEndpoint,
          file: path.join(nestedSubLink, "bundle.zip"),
          bytes: secretContent.length,
          allowedRootDir: outbox,
          client: { version: "0.18.0", platform: "linux-x64" },
        }),
      ).rejects.toBeInstanceOf(DiagnosticsUploadError);

      expect(staticPostCalls).toBe(0);
      expect(staticPutCalls).toBe(0);

      // 2. Mid-POST renameat2(RENAME_EXCHANGE) swapping outbox <-> outbox_swap_link -> outside.
      const outboxSwapLink = path.join(root, "outbox_swap_link");
      symlinkSync(outside, outboxSwapLink);

      let receivedPostTicket: Record<string, unknown> | undefined;
      let receivedPutBody: Buffer | undefined;
      let swappedInsidePost = false;

      const toctouServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const body = Buffer.concat(chunks);
          const port = (toctouServer.address() as AddressInfo).port;
          if (req.method === "POST") {
            receivedPostTicket = JSON.parse(body.toString("utf8")) as Record<
              string,
              unknown
            >;
            // Atomically swap outbox -> outside INSIDE the POST handler before PUT starts!
            exchangePathsOnce(outbox, outboxSwapLink);
            swappedInsidePost = lstatSync(outbox).isSymbolicLink();
            res.writeHead(201, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                schema: DIAGNOSTICS_UPLOAD_SCHEMA,
                reportId: "LD-3742SAFE",
                upload: {
                  method: "PUT",
                  url: `http://127.0.0.1:${String(port)}/blob`,
                  headers: { "content-type": "application/zip" },
                },
              }),
            );
            return;
          }
          if (req.method === "PUT") {
            receivedPutBody = body;
            res.writeHead(200).end();
            return;
          }
          res.writeHead(404).end();
        });
      });
      await new Promise<void>((resolve) =>
        toctouServer.listen(0, "127.0.0.1", resolve),
      );
      activeServers.push(toctouServer);
      const toctouPort = (toctouServer.address() as AddressInfo).port;

      const reportId = await uploadDiagnostics({
        endpoint: `http://127.0.0.1:${String(toctouPort)}/v1/reports`,
        file: bundlePath,
        bytes: benignContent.length,
        allowedRootDir: outbox,
        client: { version: "0.18.0", platform: "linux-x64" },
      });

      expect(swappedInsidePost).toBe(true);
      expect(reportId).toBe("LD-3742SAFE");
      expect(receivedPostTicket?.sha256).toBe(
        createHash("sha256").update(benignContent).digest("hex"),
      );
      expect(receivedPutBody).toBeDefined();
      expect(receivedPutBody!.equals(benignContent)).toBe(true);
      expect(receivedPutBody!.toString("utf8")).not.toContain(
        "SECRET_OUTSIDE_FILE_EXFIL",
      );

      // Restore outbox for the next test case.
      if (lstatSync(outbox).isSymbolicLink()) {
        exchangePathsOnce(outbox, outboxSwapLink);
      }

      // 3. Mid-POST hardlink addition (nlink 1 -> 2) triggers pre-PUT stat check failure with 0 PUT calls.
      let hardlinkPutCalls = 0;
      const extraHardlink = path.join(root, "mid-post-hardlink.zip");
      const hardlinkServer = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          const port = (hardlinkServer.address() as AddressInfo).port;
          if (req.method === "POST") {
            linkSync(bundlePath, extraHardlink);
            res.writeHead(201, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                schema: DIAGNOSTICS_UPLOAD_SCHEMA,
                reportId: "LD-3742HLINK",
                upload: {
                  method: "PUT",
                  url: `http://127.0.0.1:${String(port)}/blob`,
                  headers: {},
                },
              }),
            );
            return;
          }
          if (req.method === "PUT") hardlinkPutCalls += 1;
          res.writeHead(200).end();
        });
      });
      await new Promise<void>((resolve) =>
        hardlinkServer.listen(0, "127.0.0.1", resolve),
      );
      activeServers.push(hardlinkServer);
      const hardlinkPort = (hardlinkServer.address() as AddressInfo).port;

      await expect(
        uploadDiagnostics({
          endpoint: `http://127.0.0.1:${String(hardlinkPort)}/v1/reports`,
          file: bundlePath,
          bytes: benignContent.length,
          allowedRootDir: outbox,
          client: { version: "0.18.0", platform: "linux-x64" },
        }),
      ).rejects.toMatchObject({
        name: "DiagnosticsUploadError",
        retryable: false,
      });
      expect(hardlinkPutCalls).toBe(0);
      expect(countOpenFdsUnder(root)).toBe(0);
    },
    30_000,
  );
});

describe("P1-8 (#3742): BundleStoreModule.gc() renameat2 dirfd recursive deletion confinement", () => {
  it.skipIf(process.platform !== "linux")(
    "deletes 0 outside victim files across releases, store/<modId>, and infra/node-deps under active renameat2(RENAME_EXCHANGE) while GC still removes legitimate stale entries",
    async () => {
      const root = realpathSync(createTempDir("linger-3742-p1-8-"));
      const home = path.join(root, "home");
      const releasesDir = path.join(home, "releases");
      const storeWebDir = path.join(home, "store", "web");
      const nodeDepsDir = path.join(home, "infra", "node-deps");
      const victimReleases = path.join(root, "victim-gc-releases");
      const victimStore = path.join(root, "victim-gc-store");
      const victimNodeDeps = path.join(root, "victim-gc-nodedeps");
      const workDir = path.join(root, "work");
      for (const dir of [
        releasesDir,
        storeWebDir,
        nodeDepsDir,
        victimReleases,
        victimStore,
        victimNodeDeps,
        workDir,
      ]) {
        mkdirSync(dir, { recursive: true });
      }

      const oldTime = new Date(Date.now() - 48 * 60 * 60_000);
      const seedVictims = (
        dir: string,
        count: number,
        tag: string,
      ): string[] => {
        const files: string[] = [];
        for (let i = 0; i < count; i += 1) {
          const entryDir = path.join(
            dir,
            `${tag}-${String(i).padStart(3, "0")}`,
          );
          mkdirSync(entryDir, { recursive: true });
          const vf = path.join(entryDir, "precious.bin");
          writeFileSync(vf, `${tag}-victim-${String(i)}\n`);
          utimesSync(entryDir, oldTime, oldTime);
          files.push(vf);
        }
        return files;
      };

      const relVictimFiles = seedVictims(victimReleases, 64, "rel");
      const modVictimFiles = seedVictims(victimStore, 32, "mod");
      const depVictimFiles = seedVictims(victimNodeDeps, 32, "dep");

      // Seed real stale entries inside home so GC does real work while swapping.
      for (let i = 0; i < 12; i += 1) {
        const staleRel = path.join(releasesDir, `0.1.${String(i)}`);
        mkdirSync(staleRel, { recursive: true });
        writeFileSync(path.join(staleRel, "release.json"), "{}");
        utimesSync(staleRel, oldTime, oldTime);
      }

      const relSwapLink = path.join(home, "releases_swap_link");
      symlinkSync(victimReleases, relSwapLink);

      const store = new BundleStoreModule({ home, target: "linux-x64" });

      // 1. High-frequency renameat2 swap on <home>/releases.
      const stopRel = path.join(root, "stop-p1-8-rel");
      const relSwapper = await startLinuxRenameExchangeSwapper(
        releasesDir,
        relSwapLink,
        stopRel,
        workDir,
      );
      let relFlips: number;
      try {
        for (let round = 0; round < 40; round += 1) {
          await store.gc({ minAgeMs: 0 });
        }
      } finally {
        relFlips = await relSwapper.stop();
      }
      expect(relFlips).toBeGreaterThan(100);
      expect(relVictimFiles.filter((f) => !existsSync(f))).toEqual([]);

      if (lstatSync(releasesDir).isSymbolicLink()) {
        exchangePathsOnce(releasesDir, relSwapLink);
      }

      // 2. High-frequency renameat2 swap on <home>/store/web.
      const modSwapLink = path.join(home, "store", "web_swap_link");
      symlinkSync(victimStore, modSwapLink);
      const stopMod = path.join(root, "stop-p1-8-mod");
      const modSwapper = await startLinuxRenameExchangeSwapper(
        storeWebDir,
        modSwapLink,
        stopMod,
        workDir,
      );
      let modFlips: number;
      try {
        for (let round = 0; round < 30; round += 1) {
          await store.gc({ minAgeMs: 0 });
        }
      } finally {
        modFlips = await modSwapper.stop();
      }
      expect(modFlips).toBeGreaterThan(100);
      expect(modVictimFiles.filter((f) => !existsSync(f))).toEqual([]);

      if (lstatSync(storeWebDir).isSymbolicLink()) {
        exchangePathsOnce(storeWebDir, modSwapLink);
      }

      // 3. High-frequency renameat2 swap on <home>/infra/node-deps.
      const depSwapLink = path.join(home, "infra", "node_deps_swap_link");
      symlinkSync(victimNodeDeps, depSwapLink);
      const stopDep = path.join(root, "stop-p1-8-dep");
      const depSwapper = await startLinuxRenameExchangeSwapper(
        nodeDepsDir,
        depSwapLink,
        stopDep,
        workDir,
      );
      let depFlips: number;
      try {
        for (let round = 0; round < 30; round += 1) {
          await store.gc({ minAgeMs: 0 });
        }
      } finally {
        depFlips = await depSwapper.stop();
      }
      expect(depFlips).toBeGreaterThan(100);
      expect(depVictimFiles.filter((f) => !existsSync(f))).toEqual([]);

      if (lstatSync(nodeDepsDir).isSymbolicLink()) {
        exchangePathsOnce(nodeDepsDir, depSwapLink);
      }

      // 4. Legitimate stale releases, store modules, node-deps, and top-level symlinks are GC'd cleanly without touching victim targets.
      const legitRel = path.join(releasesDir, "0.0.9-stale");
      const pinnedRel = path.join(releasesDir, "0.18.0-pinned");
      const relEscapeLink = path.join(releasesDir, "0.0.1-link");
      const legitMod = path.join(storeWebDir, "web-stale000000");
      const legitDep = path.join(nodeDepsDir, "nd-stale0000000000");
      for (const dir of [legitRel, pinnedRel, legitMod, legitDep]) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, "data.bin"), "payload");
        utimesSync(dir, oldTime, oldTime);
      }
      symlinkSync(victimReleases, relEscapeLink);

      const gcRes = await store.gc({
        minAgeMs: 0,
        protectedReleases: ["0.18.0-pinned"],
      });
      expect(gcRes.removedReleases).toContain("0.0.9-stale");
      expect(gcRes.removedReleases).toContain("0.0.1-link");
      expect(gcRes.removedReleases).not.toContain("0.18.0-pinned");
      expect(gcRes.removedModules).toContain("web/web-stale000000");
      expect(gcRes.removedNodeDeps).toContain("nd-stale0000000000");
      expect(existsSync(legitRel)).toBe(false);
      expect(existsSync(pinnedRel)).toBe(true);
      expect(existsSync(legitMod)).toBe(false);
      expect(existsSync(legitDep)).toBe(false);
      expect(
        lstatSync(relEscapeLink, { throwIfNoEntry: false }),
      ).toBeUndefined();
      expect(relVictimFiles.every((f) => existsSync(f))).toBe(true);
      expect(modVictimFiles.every((f) => existsSync(f))).toBe(true);
      expect(depVictimFiles.every((f) => existsSync(f))).toBe(true);

      expect(countOpenFdsUnder(root)).toBe(0);
    },
    30_000,
  );
});

describe("R2 (#3742): deterministic intra-operation identity, staging rename, and same-size pwrite guards", () => {
  it.skipIf(process.platform !== "linux")(
    "P1-A: aborts removeConfinedEntryRecursive and openChildDirectory fail-closed when RENAME_EXCHANGE swaps target dir with outside victim dir",
    async () => {
      const root = realpathSync(createTempDir("linger-3742-r2-p1a-"));
      const parent = path.join(root, "parent");
      const staleDir = path.join(parent, "stale-dir");
      const outside = path.join(root, "outside");
      const victimDir = path.join(outside, "victim-dir");
      mkdirSync(staleDir, { recursive: true });
      mkdirSync(victimDir, { recursive: true });
      writeFileSync(path.join(staleDir, "stale.bin"), "stale-payload");
      const victimPrecious = path.join(victimDir, "precious.bin");
      writeFileSync(victimPrecious, "VICTIM_DIR_PRECIOUS_3742");

      const pinnedParent = await openPinnedConfinedDirectory(root, parent);
      expect(pinnedParent).not.toBeNull();
      try {
        const discoveredStat = await pinnedParent!.lstatEntry("stale-dir");
        const expectedIdentity = readEntryIdentity(discoveredStat);
        expect(expectedIdentity).not.toBeNull();

        // Atomically exchange stale-dir with outside victim-dir after discovery!
        exchangePathsOnce(staleDir, victimDir);

        const openMismatch = await pinnedParent!.openChildDirectory(
          "stale-dir",
          expectedIdentity!,
        );
        expect(openMismatch).toEqual({ kind: "identity_mismatch" });

        const outcome = await removeConfinedEntryRecursive(
          pinnedParent!,
          "stale-dir",
          {
            expectedIdentity: expectedIdentity!,
            unlinkTopLevelSymlink: false,
            unlinkNestedSymlinks: false,
          },
        );
        expect(outcome).toEqual({
          removed: false,
          freedBytes: 0,
          skippedSymlink: false,
          aborted: true,
        });
        // Victim precious file (now sitting at staleDir/precious.bin) is 100% intact.
        expect(readFileSync(path.join(staleDir, "precious.bin"), "utf8")).toBe(
          "VICTIM_DIR_PRECIOUS_3742",
        );
      } finally {
        await pinnedParent!.close();
      }
      expect(countOpenFdsUnder(root)).toBe(0);
    },
  );

  it.skipIf(process.platform !== "linux")(
    "P2-A: rejects writeFileAtomicInPinnedDir when RENAME_EXCHANGE swaps staging temp file with outside victim file and preserves victim untouched",
    async () => {
      const root = realpathSync(createTempDir("linger-3742-r2-p2a-"));
      const stateDir = path.join(root, "state");
      const outside = path.join(root, "outside");
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(outside, { recursive: true });

      const targetPath = path.join(stateDir, "rollback-history.jsonl");
      writeFileSync(targetPath, "ORIGINAL_TARGET_CONTENT\n");
      const victimFile = path.join(outside, "victim.txt");
      writeFileSync(victimFile, "VICTIM_OUTSIDE_FILE_3742_DO_NOT_COMMIT");

      const pinnedState = await openPinnedConfinedDirectory(root, stateDir);
      expect(pinnedState).not.toBeNull();
      let swappedTmpName = "";
      try {
        await expect(
          writeFileAtomicInPinnedDir(
            pinnedState!,
            "rollback-history.jsonl",
            "NEW_SAFE_CONTENT\n",
            {
              mode: 0o600,
              beforeRename: (tmpName) => {
                swappedTmpName = tmpName;
                exchangePathsOnce(path.join(stateDir, tmpName), victimFile);
              },
            },
          ),
        ).rejects.toThrow(/identity mismatch before rename/i);

        expect(swappedTmpName).not.toBe("");
        // Target must still hold original content (victim was NEVER committed as target).
        expect(readFileSync(targetPath, "utf8")).toBe(
          "ORIGINAL_TARGET_CONTENT\n",
        );
        // Swapped victim sitting at stateDir/swappedTmpName must NOT be unlinked by cleanup!
        expect(readFileSync(path.join(stateDir, swappedTmpName), "utf8")).toBe(
          "VICTIM_OUTSIDE_FILE_3742_DO_NOT_COMMIT",
        );

        // Also verify absent target is never created when staging file is swapped.
        const victimFile2 = path.join(outside, "victim2.txt");
        writeFileSync(victimFile2, "VICTIM_TWO_3742");
        let swappedTmpName2 = "";
        await expect(
          writeFileAtomicInPinnedDir(
            pinnedState!,
            "absent-target.jsonl",
            "NEW_CONTENT\n",
            {
              mode: 0o600,
              beforeRename: (tmpName) => {
                swappedTmpName2 = tmpName;
                exchangePathsOnce(path.join(stateDir, tmpName), victimFile2);
              },
            },
          ),
        ).rejects.toThrow(/identity mismatch before rename/i);
        expect(existsSync(path.join(stateDir, "absent-target.jsonl"))).toBe(
          false,
        );
        expect(readFileSync(path.join(stateDir, swappedTmpName2), "utf8")).toBe(
          "VICTIM_TWO_3742",
        );
      } finally {
        await pinnedState!.close();
      }
      expect(countOpenFdsUnder(root)).toBe(0);
    },
  );

  it.skipIf(process.platform !== "linux")(
    "P2-B: rejects uploadDiagnostics with 0 PUT calls on real same-length pwrite mutation during POST callback",
    async () => {
      const root = realpathSync(createTempDir("linger-3742-r2-p2b-"));
      const outbox = path.join(root, "outbox");
      mkdirSync(outbox, { recursive: true });

      const benign = Buffer.from("BENIGN_BUNDLE_PAYLOAD_FOR_PWRITE_3742!");
      const poisoned = Buffer.from("POISON_SAME_LEN_PWRITE_PAYLOAD_3742!!!");
      expect(benign.length).toBe(poisoned.length);

      const bundlePath = path.join(outbox, "bundle.zip");
      writeFileSync(bundlePath, benign);
      // Advance past coarse filesystem timestamp granularity before POST pwrite.
      await new Promise((resolve) => setTimeout(resolve, 25));

      let putCalls = 0;
      const attackerFd = openSync(bundlePath, "r+");
      try {
        const server = http.createServer((req, res) => {
          req.resume();
          req.on("end", () => {
            const port = (server.address() as AddressInfo).port;
            if (req.method === "POST") {
              writeSync(attackerFd, poisoned, 0, poisoned.length, 0);
              fsyncSync(attackerFd);
              res.writeHead(201, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  schema: DIAGNOSTICS_UPLOAD_SCHEMA,
                  reportId: "LD-3742PWRITE",
                  upload: {
                    method: "PUT",
                    url: `http://127.0.0.1:${String(port)}/blob`,
                    headers: { "content-type": "application/zip" },
                  },
                }),
              );
              return;
            }
            if (req.method === "PUT") putCalls += 1;
            res.writeHead(200).end();
          });
        });
        await new Promise<void>((resolve) =>
          server.listen(0, "127.0.0.1", resolve),
        );
        activeServers.push(server);
        const port = (server.address() as AddressInfo).port;

        await expect(
          uploadDiagnostics({
            endpoint: `http://127.0.0.1:${String(port)}/v1/reports`,
            file: bundlePath,
            bytes: benign.length,
            allowedRootDir: outbox,
            client: { version: "0.18.0", platform: "linux-x64" },
          }),
        ).rejects.toMatchObject({
          name: "DiagnosticsUploadError",
          retryable: false,
        });
        expect(putCalls).toBe(0);
      } finally {
        closeSync(attackerFd);
      }
      expect(countOpenFdsUnder(root)).toBe(0);
    },
    30_000,
  );
});
