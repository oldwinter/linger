import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ArtifactFiles } from "./artifact-files.js";
import { ArtifactFolders } from "./artifact-folders.js";
import {
  pruneConfinedSiblingCopies,
  writeBoundedResponseToFile,
} from "./artifact-fs.js";
import {
  extractSafeZipArchive,
  extractSafeZipArchiveFromFile,
} from "./artifact-zip-extract.js";
import { openPinnedConfinedDirectory } from "./confined-dirfd-fs.js";
import { createRearviewLocalStore } from "./desktop-ipc-rearview-lingerx.js";
import { readLocalImageStoreFile } from "./herdr-core/conversation-v2.js";
import { LocalModelsUxBridge } from "./local-models-ux-bridge.js";
import {
  createFailedServiceLogReader,
  readSanitizedLogTail,
} from "./v2-service-logs.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  // Always anchor in /tmp on Linux so host-level TMPDIR values under ~/.orca
  // never pollute path-confinement assertions.
  const base = process.platform === "linux" ? "/tmp" : os.tmpdir();
  const dir = mkdtempSync(path.join(base, prefix));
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

function createFifo(fifoPath: string): void {
  execFileSync("mkfifo", [fifoPath], { stdio: "ignore" });
}

async function runWithoutFifoHang<T>(
  fn: () => Promise<T>,
  label: string,
): Promise<T> {
  const startMs = Date.now();
  const result = await fn();
  // ratchet-ok: proves real POSIX mkfifo open fails closed non-blocking without hanging
  expect(Date.now() - startMs, `${label} latency`).toBeLessThan(200);
  return result;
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
      // ratchet-ok: watchdog timer kills real compiled C swapper child process if stop file stalls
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

function buildStoredZip(
  entries: readonly { readonly name: string; readonly content: string }[],
): Uint8Array<ArrayBuffer> {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const dataBuf = Buffer.from(entry.content, "utf8");
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localParts.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);
    offset += local.length + dataBuf.length;
  }
  const cdSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  const combined = Buffer.concat([...localParts, ...centralParts, eocd]);
  return new Uint8Array(
    combined.buffer.slice(
      combined.byteOffset,
      combined.byteOffset + combined.byteLength,
    ),
  );
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("P1-4 (#3742): ArtifactFiles & ArtifactFolders symlink wipe, renameat2 prune, and .complete.json confinement", () => {
  it.skipIf(process.platform === "win32")(
    "rejects pre-planted static symlink entryDir without deleting or writing any victimDir files",
    async () => {
      const root = realpathSync(createTempDir("linger-3742-p1-4-sym-"));
      const cacheRoot = path.join(root, "cache");
      const downloadsDir = path.join(root, "downloads");
      const victimDir = path.join(root, "victim");
      mkdirSync(cacheRoot, { recursive: true });
      mkdirSync(downloadsDir, { recursive: true });
      mkdirSync(path.join(victimDir, "important-subdir"), { recursive: true });
      const taxFile = path.join(victimDir, "tax-2026.pdf");
      const keysFile = path.join(victimDir, "important-subdir", "keys.txt");
      writeFileSync(taxFile, "SENSITIVE-TAX-2026", "utf8");
      writeFileSync(keysFile, "SENSITIVE-KEYS-2026", "utf8");

      symlinkSync(victimDir, path.join(cacheRoot, "d-doc_mutable"));
      symlinkSync(victimDir, path.join(cacheRoot, "group_victim"));

      const openPath = vi.fn(async () => "");
      const fetchFile = vi.fn(
        async () => new Response("fresh-body", { status: 200 }),
      );
      const files = new ArtifactFiles({
        cacheRoot,
        downloadsDir,
        resolveServerUrl: () => "http://127.0.0.1:3000",
        fetchFile,
        openPath,
        showItemInFolder: vi.fn(),
      });

      const mutableRes = await files.openWithDefaultApp({
        documentId: "doc_mutable",
        filename: "notes.txt",
      });
      expect(mutableRes.ok).toBe(false);
      expect(fetchFile).not.toHaveBeenCalled();
      expect(openPath).not.toHaveBeenCalled();
      expect(readFileSync(taxFile, "utf8")).toBe("SENSITIVE-TAX-2026");
      expect(readFileSync(keysFile, "utf8")).toBe("SENSITIVE-KEYS-2026");
      expect(readdirSync(victimDir).sort()).toEqual([
        "important-subdir",
        "tax-2026.pdf",
      ]);

      const fetchArchive = vi.fn(
        async () =>
          new Response(
            buildStoredZip([{ name: "bundle/readme.txt", content: "ok" }]),
            { status: 200 },
          ),
      );
      const folders = new ArtifactFolders({
        cacheRoot,
        downloadsDir,
        resolveServerUrl: () => "http://127.0.0.1:3000",
        fetchArchive,
        openPath,
        showItemInFolder: vi.fn(),
      });
      const folderRes = await folders.openFolder({
        publicationGroupId: "group_victim",
        rootPath: "bundle",
      });
      expect(folderRes.ok).toBe(false);
      expect(fetchArchive).not.toHaveBeenCalled();
      expect(openPath).not.toHaveBeenCalled();
      expect(readFileSync(taxFile, "utf8")).toBe("SENSITIVE-TAX-2026");
      expect(readFileSync(keysFile, "utf8")).toBe("SENSITIVE-KEYS-2026");
      expect(countOpenFdsUnder(root)).toBe(0);
    },
  );

  it.skipIf(process.platform !== "linux")(
    "deletes 0 outside victim files under compiled C renameat2(RENAME_EXCHANGE) swapping entryDir and sibling subdirs during mutable prune",
    async () => {
      const root = realpathSync(createTempDir("linger-3742-p1-4-race-"));
      const cacheRoot = path.join(root, "cache");
      const downloadsDir = path.join(root, "downloads");
      const victimDir = path.join(root, "victim");
      const swapWorkDir = path.join(root, "swapper-bin");
      mkdirSync(cacheRoot, { recursive: true });
      mkdirSync(downloadsDir, { recursive: true });
      mkdirSync(path.join(victimDir, "important-subdir"), { recursive: true });
      mkdirSync(swapWorkDir, { recursive: true });

      const taxFile = path.join(victimDir, "tax-2026.pdf");
      const keysFile = path.join(victimDir, "important-subdir", "keys.txt");
      writeFileSync(taxFile, "TAX-KEEP-INTACT", "utf8");
      writeFileSync(keysFile, "KEYS-KEEP-INTACT", "utf8");

      const entryDir = path.join(cacheRoot, "d-doc_race");
      mkdirSync(path.join(entryDir, "old-copy-1"), { recursive: true });
      writeFileSync(path.join(entryDir, "old-copy-1", "notes.txt"), "old-1");
      const swapLink = path.join(root, "entry_swap_link");
      symlinkSync(victimDir, swapLink);
      const stopFile = path.join(root, "stop-swap");

      const files = new ArtifactFiles({
        cacheRoot,
        downloadsDir,
        resolveServerUrl: () => "http://127.0.0.1:3000",
        fetchFile: async () => new Response("live-revision", { status: 200 }),
        openPath: async () => "",
        showItemInFolder: vi.fn(),
      });

      const swapper = await startLinuxRenameExchangeSwapper(
        entryDir,
        swapLink,
        stopFile,
        swapWorkDir,
      );
      let flips: number;
      try {
        for (let i = 0; i < 40; i += 1) {
          await files.openWithDefaultApp({
            documentId: "doc_race",
            filename: "notes.txt",
          });
        }
      } finally {
        flips = await swapper.stop();
      }

      // Also stress sibling subdir RENAME_EXCHANGE directly inside pruneConfinedSiblingCopies.
      const sibEntryDir = path.join(cacheRoot, "d-doc_sib_race");
      const keepDir = path.join(sibEntryDir, "keep-run");
      const staleDir = path.join(sibEntryDir, "stale-run");
      mkdirSync(keepDir, { recursive: true });
      mkdirSync(staleDir, { recursive: true });
      writeFileSync(path.join(keepDir, "notes.txt"), "keep");
      writeFileSync(path.join(staleDir, "notes.txt"), "stale");
      const sibSwapLink = path.join(root, "sib_swap_link");
      symlinkSync(victimDir, sibSwapLink);
      const sibStopFile = path.join(root, "stop-sib-swap");
      const sibSwapper = await startLinuxRenameExchangeSwapper(
        staleDir,
        sibSwapLink,
        sibStopFile,
        swapWorkDir,
      );
      let sibFlips: number;
      try {
        for (let i = 0; i < 30; i += 1) {
          const pinned = await openPinnedConfinedDirectory(
            cacheRoot,
            sibEntryDir,
          );
          if (pinned) {
            try {
              await pruneConfinedSiblingCopies(pinned, "keep-run");
            } finally {
              await pinned.close();
            }
          }
          if (!existsSync(staleDir)) {
            mkdirSync(staleDir, { recursive: true });
            writeFileSync(path.join(staleDir, "notes.txt"), "stale");
          }
        }
      } finally {
        sibFlips = await sibSwapper.stop();
      }

      expect(flips).toBeGreaterThanOrEqual(100);
      expect(sibFlips).toBeGreaterThanOrEqual(100);
      expect(existsSync(taxFile)).toBe(true);
      expect(existsSync(keysFile)).toBe(true);
      expect(readFileSync(taxFile, "utf8")).toBe("TAX-KEEP-INTACT");
      expect(readFileSync(keysFile, "utf8")).toBe("KEYS-KEEP-INTACT");
      expect(readdirSync(victimDir).sort()).toEqual([
        "important-subdir",
        "tax-2026.pdf",
      ]);
      expect(countOpenFdsUnder(root)).toBe(0);
    },
  );

  it.skipIf(process.platform !== "linux")(
    "rejects FIFO, symlink, hardlink, and oversized >64 KiB .complete.json markers in <200ms for both ArtifactFiles and ArtifactFolders",
    async () => {
      const root = realpathSync(createTempDir("linger-3742-p1-4-marker-"));
      const cacheRoot = path.join(root, "cache");
      const downloadsDir = path.join(root, "downloads");
      const outsideDir = path.join(root, "outside");
      mkdirSync(cacheRoot, { recursive: true });
      mkdirSync(downloadsDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const outsideFileMarker = path.join(outsideDir, "file-marker.json");
      writeFileSync(
        outsideFileMarker,
        JSON.stringify({ filename: "cached.txt" }),
      );
      const outsideFolderMarker = path.join(outsideDir, "folder-marker.json");
      writeFileSync(
        outsideFolderMarker,
        JSON.stringify({ folderName: "pack", revealOnly: false }),
      );

      const openPath = vi.fn(async () => "");
      const filesOffline = new ArtifactFiles({
        cacheRoot,
        downloadsDir,
        resolveServerUrl: () => undefined,
        fetchFile: vi.fn(),
        openPath,
        showItemInFolder: vi.fn(),
      });
      const foldersOffline = new ArtifactFolders({
        cacheRoot,
        downloadsDir,
        resolveServerUrl: () => undefined,
        fetchArchive: vi.fn(),
        openPath,
        showItemInFolder: vi.fn(),
      });

      const modes = ["fifo", "symlink", "hardlink", "oversized"] as const;
      for (const mode of modes) {
        const verId = `ver_${mode}`;
        const fileEntryDir = path.join(cacheRoot, `v-${verId}`);
        mkdirSync(fileEntryDir, { recursive: true });
        writeFileSync(path.join(fileEntryDir, "cached.txt"), "benign-cached");
        const fileMarker = path.join(fileEntryDir, ".complete.json");

        const groupId = `grp_${mode}`;
        const folderEntryDir = path.join(cacheRoot, groupId);
        mkdirSync(path.join(folderEntryDir, "pack"), { recursive: true });
        writeFileSync(
          path.join(folderEntryDir, "pack", "a.txt"),
          "folder-data",
        );
        const folderMarker = path.join(folderEntryDir, ".complete.json");

        if (mode === "fifo") {
          createFifo(fileMarker);
          createFifo(folderMarker);
        } else if (mode === "symlink") {
          symlinkSync(outsideFileMarker, fileMarker);
          symlinkSync(outsideFolderMarker, folderMarker);
        } else if (mode === "hardlink") {
          linkSync(outsideFileMarker, fileMarker);
          linkSync(outsideFolderMarker, folderMarker);
        } else {
          const pad = " ".repeat(70 * 1024);
          writeFileSync(fileMarker, `{"filename":"cached.txt","pad":"${pad}"}`);
          writeFileSync(
            folderMarker,
            `{"folderName":"pack","revealOnly":false,"pad":"${pad}"}`,
          );
        }

        const fileRes = await runWithoutFifoHang(
          () =>
            filesOffline.openWithDefaultApp({
              documentId: "doc_marker",
              versionId: verId,
              filename: "cached.txt",
            }),
          `ArtifactFiles ${mode}`,
        );
        expect(fileRes, `ArtifactFiles ${mode}`).toEqual({
          ok: false,
          code: "NOT_AVAILABLE",
        });

        const folderRes = await runWithoutFifoHang(
          () =>
            foldersOffline.openFolder({
              publicationGroupId: groupId,
              rootPath: "pack",
            }),
          `ArtifactFolders ${mode}`,
        );
        expect(folderRes, `ArtifactFolders ${mode}`).toEqual({
          ok: false,
          code: "NOT_AVAILABLE",
        });
      }

      // Online recovery when .complete.json is a FIFO: completes cleanly in <200ms.
      const filesOnline = new ArtifactFiles({
        cacheRoot,
        downloadsDir,
        resolveServerUrl: () => "http://127.0.0.1:3000",
        fetchFile: async () => new Response("recovered-file", { status: 200 }),
        openPath,
        showItemInFolder: vi.fn(),
      });
      const recoveredFile = await runWithoutFifoHang(
        () =>
          filesOnline.openWithDefaultApp({
            documentId: "doc_marker",
            versionId: "ver_fifo",
            filename: "cached.txt",
          }),
        "ArtifactFiles FIFO recovery",
      );
      expect(recoveredFile.ok).toBe(true);

      const foldersOnline = new ArtifactFolders({
        cacheRoot,
        downloadsDir,
        resolveServerUrl: () => "http://127.0.0.1:3000",
        fetchArchive: async () =>
          new Response(
            buildStoredZip([
              { name: "pack/a.txt", content: "recovered-folder" },
            ]),
            { status: 200 },
          ),
        openPath,
        showItemInFolder: vi.fn(),
      });
      const recoveredFolder = await runWithoutFifoHang(
        () =>
          foldersOnline.openFolder({
            publicationGroupId: "grp_fifo",
            rootPath: "pack",
          }),
        "ArtifactFolders FIFO recovery",
      );
      expect(recoveredFolder.ok).toBe(true);
      expect(countOpenFdsUnder(root)).toBe(0);
    },
  );
});

describe("P1-5 (#3742): desktop-ipc-rearview-lingerx FIFO, symlink/renameat2 chmod/write/openPath, hardlink, and size confinement", () => {
  it.skipIf(process.platform !== "linux")(
    "fails closed in <200ms on FIFO meta.json/ack.json/ledger.jsonl and rejects hardlinked or >64 KiB metadata",
    async () => {
      const root = realpathSync(createTempDir("linger-3742-p1-5-fifo-"));
      const fifoDir = path.join(root, "rearview-fifo");
      mkdirSync(fifoDir, { recursive: true });
      createFifo(path.join(fifoDir, "meta.json"));
      createFifo(path.join(fifoDir, "ack.json"));
      createFifo(path.join(fifoDir, "ledger.jsonl"));

      const fifoStore = createRearviewLocalStore({
        getRearviewDir: () => fifoDir,
      });
      const fifoStatus = await runWithoutFifoHang(
        () => fifoStore.status(),
        "Rearview FIFO status",
      );
      expect(fifoStatus.count).toBe(0);
      expect(fifoStatus.ackedMilestone).toBe(0);
      expect(await fifoStore.entries()).toEqual([]);

      // Hardlinked meta.json/ack.json/ledger.jsonl and oversized >64 KiB meta/ack.
      const outsideDir = path.join(root, "outside");
      const hlDir = path.join(root, "rearview-hl");
      const bigDir = path.join(root, "rearview-big");
      mkdirSync(outsideDir, { recursive: true });
      mkdirSync(hlDir, { recursive: true });
      mkdirSync(bigDir, { recursive: true });

      const outMeta = path.join(outsideDir, "meta.json");
      const outAck = path.join(outsideDir, "ack.json");
      const outLedger = path.join(outsideDir, "ledger.jsonl");
      writeFileSync(
        outMeta,
        JSON.stringify({ count: 500, lastMilestone: 500, ackedMilestone: 100 }),
      );
      writeFileSync(outAck, JSON.stringify({ ackedMilestone: 500 }));
      writeFileSync(
        outLedger,
        `${JSON.stringify({ i: "rv_deadbeef", t: "2027-01-02T00:00Z", c: "turn>read", m: "\u2713" })}\n`,
      );
      linkSync(outMeta, path.join(hlDir, "meta.json"));
      linkSync(outAck, path.join(hlDir, "ack.json"));
      linkSync(outLedger, path.join(hlDir, "ledger.jsonl"));

      const hlStore = createRearviewLocalStore({ getRearviewDir: () => hlDir });
      const hlStatus = await hlStore.status();
      expect(hlStatus.count).toBe(0);
      expect(hlStatus.ackedMilestone).toBe(0);
      expect(await hlStore.entries()).toEqual([]);

      const bigPad = "x".repeat(70 * 1024);
      writeFileSync(
        path.join(bigDir, "meta.json"),
        JSON.stringify({ count: 1000, lastMilestone: 1000, pad: bigPad }),
      );
      writeFileSync(
        path.join(bigDir, "ack.json"),
        JSON.stringify({ ackedMilestone: 500, pad: bigPad }),
      );
      const bigStore = createRearviewLocalStore({
        getRearviewDir: () => bigDir,
      });
      const bigStatus = await bigStore.status();
      expect(bigStatus.count).toBe(0);
      expect(bigStatus.ackedMilestone).toBe(0);
      expect(countOpenFdsUnder(root)).toBe(0);
    },
  );

  it.skipIf(process.platform !== "linux")(
    "blocks static symlink rearviewDir/snapshotsDir and compiled C renameat2(RENAME_EXCHANGE) without chmod 0700, external write, or openPath",
    async () => {
      const root = realpathSync(createTempDir("linger-3742-p1-5-snap-"));
      const rearviewDir = path.join(root, "rearview");
      const victimDir = path.join(root, "victim");
      const symRearviewDir = path.join(root, "rearview-sym");
      const swapWorkDir = path.join(root, "swapper-bin");
      mkdirSync(rearviewDir, { recursive: true });
      mkdirSync(victimDir, { recursive: true });
      mkdirSync(swapWorkDir, { recursive: true });
      chmodSync(victimDir, 0o755);

      const openPath = vi.fn(async (_targetPath: string) => "");
      const showItemInFolder = vi.fn((_targetPath: string) => {});

      // Static symlink rearviewDir -> victimDir.
      symlinkSync(victimDir, symRearviewDir);
      const symRootStore = createRearviewLocalStore({
        getRearviewDir: () => symRearviewDir,
        openPath,
        showItemInFolder,
      });
      await expect(symRootStore.freeze()).rejects.toThrow();
      expect((await symRootStore.openSnapshotsFolder()).ok).toBe(false);
      expect(openPath).not.toHaveBeenCalled();
      expect(statSync(victimDir).mode & 0o777).toBe(0o755);
      expect(readdirSync(victimDir)).toEqual([]);

      // Static symlink <rearviewDir>/snapshots -> victimDir.
      symlinkSync(victimDir, path.join(rearviewDir, "snapshots"));

      const store = createRearviewLocalStore({
        getRearviewDir: () => rearviewDir,
        openPath,
        showItemInFolder,
      });

      await expect(store.freeze()).rejects.toThrow();
      expect(statSync(victimDir).mode & 0o777).toBe(0o755);
      expect(readdirSync(victimDir)).toEqual([]);

      const openRes = await store.openSnapshotsFolder();
      expect(openRes.ok).toBe(false);
      expect(openPath).not.toHaveBeenCalled();
      expect(showItemInFolder).not.toHaveBeenCalled();
      expect(statSync(victimDir).mode & 0o777).toBe(0o755);

      // Now test high-frequency renameat2(RENAME_EXCHANGE) on snapshots dir.
      rmSync(path.join(rearviewDir, "snapshots"), { force: true });
      const realSnapshots = path.join(rearviewDir, "snapshots");
      mkdirSync(realSnapshots, { recursive: true });
      const swapLink = path.join(root, "snap_swap_link");
      symlinkSync(victimDir, swapLink);
      const stopFile = path.join(root, "stop-snap-swap");

      const swapper = await startLinuxRenameExchangeSwapper(
        realSnapshots,
        swapLink,
        stopFile,
        swapWorkDir,
      );
      let flips: number;
      try {
        for (let i = 0; i < 60; i += 1) {
          await store.freeze().catch(() => undefined);
          await store.openSnapshotsFolder();
        }
      } finally {
        flips = await swapper.stop();
      }

      expect(flips).toBeGreaterThanOrEqual(100);
      expect(statSync(victimDir).mode & 0o777).toBe(0o755);
      expect(readdirSync(victimDir)).toEqual([]);
      for (const [calledPath] of openPath.mock.calls) {
        expect(calledPath).not.toBe(victimDir);
        expect(calledPath).not.toContain("/victim");
      }
      expect(countOpenFdsUnder(root)).toBe(0);
    },
  );
});

describe("P1-6 (#3742): v2-service-logs & LocalModelsUxBridge symlink, hardlink, FIFO, and renameat2 confinement", () => {
  it.skipIf(process.platform !== "linux")(
    "rejects symlink, hardlink, FIFO, and renameat2-swapped service logs in <200ms while preserving benign log tails",
    async () => {
      const root = realpathSync(createTempDir("linger-3742-p1-6-logs-"));
      const homeDir = path.join(root, "home");
      const logsDir = path.join(
        homeDir,
        "instances",
        "desktop",
        "native",
        "logs",
      );
      const outsideDir = path.join(root, "outside");
      const swapWorkDir = path.join(root, "swapper-bin");
      mkdirSync(logsDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      mkdirSync(swapWorkDir, { recursive: true });

      const secretMarker = "OUTSIDE_SECRET_LOG_DO_NOT_LEAK_3742";
      const outsideSecret = path.join(outsideDir, "secret.log");
      writeFileSync(outsideSecret, `${secretMarker}\n`, "utf8");
      writeFileSync(
        path.join(outsideDir, "teamhub.log"),
        `${secretMarker}\n`,
        "utf8",
      );

      symlinkSync(outsideSecret, path.join(logsDir, "teamhub.log"));
      linkSync(outsideSecret, path.join(logsDir, "web.log"));
      createFifo(path.join(logsDir, "postgres.log"));
      writeFileSync(
        path.join(logsDir, "livekit.log"),
        "line-1\nbenign livekit ready\n",
        "utf8",
      );

      const readLogs = createFailedServiceLogReader({ getHome: () => homeDir });
      const tails = await runWithoutFifoHang(
        () =>
          readLogs([
            "teamhub-healthz",
            "web-healthz",
            "postgres-healthz",
            "livekit-healthz",
          ]),
        "FailedServiceLogReader FIFO",
      );
      expect(tails.teamhub).toBeUndefined();
      expect(tails.web).toBeUndefined();
      expect(tails.postgres).toBeUndefined();
      expect(tails.livekit).toContain("benign livekit ready");
      expect(JSON.stringify(tails)).not.toContain(secretMarker);

      // Direct readSanitizedLogTail with explicit rootDir also fails closed.
      await runWithoutFifoHang(async () => {
        expect(
          await readSanitizedLogTail(path.join(logsDir, "teamhub.log"), {
            rootDir: homeDir,
          }),
        ).toBeUndefined();
        expect(
          await readSanitizedLogTail(path.join(logsDir, "web.log"), {
            rootDir: homeDir,
          }),
        ).toBeUndefined();
        expect(
          await readSanitizedLogTail(path.join(logsDir, "postgres.log"), {
            rootDir: homeDir,
          }),
        ).toBeUndefined();
      }, "readSanitizedLogTail FIFO");

      // LocalModelsUxBridge fallback daemon log: FIFO & symlink logsDir fail closed.
      const userDataDir = path.join(root, "user-data");
      const daemonLogsDir = path.join(userDataDir, "logs");
      mkdirSync(daemonLogsDir, { recursive: true });
      createFifo(path.join(daemonLogsDir, "computer-daemon.log"));
      const bridge = new LocalModelsUxBridge({
        userDataDir,
        requestDaemon: async () => {
          throw new Error("offline");
        },
      });
      const fifoDaemonRes = await runWithoutFifoHang(
        () => bridge.getEngineLogs({ source: "local-daemon" }),
        "LocalModelsUxBridge FIFO daemon log",
      );
      expect(fifoDaemonRes.available).toBe(false);
      expect(fifoDaemonRes.lines).toEqual([]);

      // Compiled C renameat2(RENAME_EXCHANGE) swapping logsDir <-> logs_link -> outsideDir.
      rmSync(path.join(logsDir, "teamhub.log"), { force: true });
      writeFileSync(
        path.join(logsDir, "teamhub.log"),
        "benign-teamhub-tail\n",
        "utf8",
      );
      const swapLink = path.join(root, "logs_swap_link");
      symlinkSync(outsideDir, swapLink);
      const stopFile = path.join(root, "stop-logs-swap");

      const swapper = await startLinuxRenameExchangeSwapper(
        logsDir,
        swapLink,
        stopFile,
        swapWorkDir,
      );
      let flips: number;
      let leaked = 0;
      try {
        for (let i = 0; i < 150; i += 1) {
          const res = await readLogs(["teamhub-healthz"]);
          if (res.teamhub?.includes(secretMarker)) leaked += 1;
        }
      } finally {
        flips = await swapper.stop();
      }
      expect(flips).toBeGreaterThanOrEqual(100);
      expect(leaked).toBe(0);
      expect(countOpenFdsUnder(root)).toBe(0);
    },
  );
});

describe("P1-7 (#3742): herdr-core/conversation-v2 readLocalImageStoreFile confinement and bounded chunked reads", () => {
  const VALID_PNG_NAME = "0123456789abcdef0123456789abcdef.png";
  const VALID_JPG_NAME = "fedcba9876543210fedcba9876543210.jpg";
  const FIFO_NAME = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png";
  const HARDLINK_NAME = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png";
  const OVERSIZED_NAME = "cccccccccccccccccccccccccccccccc.png";
  const GROWING_NAME = "dddddddddddddddddddddddddddddddd.png";

  it.skipIf(process.platform !== "linux")(
    "rejects static symlink imagesDir, ancestor symlink, hardlink, FIFO, and oversized/growing images while allowing benign images",
    async () => {
      const root = realpathSync(createTempDir("linger-3742-p1-7-static-"));
      const outsideDir = path.join(root, "outside");
      const imagesDir = path.join(root, "images");
      mkdirSync(outsideDir, { recursive: true });
      mkdirSync(imagesDir, { recursive: true });

      const secretBytes = Buffer.from("SECRET_IMAGE_BYTES_OUTSIDE_3742");
      const benignPng = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ]);
      const benignJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

      writeFileSync(path.join(outsideDir, VALID_PNG_NAME), secretBytes);
      mkdirSync(path.join(outsideDir, "nested-images"), { recursive: true });
      writeFileSync(
        path.join(outsideDir, "nested-images", VALID_PNG_NAME),
        secretBytes,
      );

      // 1. Static symlink imagesDir -> outsideDir.
      const symImagesDir = path.join(root, "sym-images");
      symlinkSync(outsideDir, symImagesDir);
      const symRes = await readLocalImageStoreFile(
        VALID_PNG_NAME,
        symImagesDir,
      );
      expect(symRes).toMatchObject({
        ok: false,
        status: 404,
        code: "NOT_FOUND",
      });

      // 2. Static symlink ancestor sym-parent -> outsideDir.
      const symParent = path.join(root, "sym-parent");
      symlinkSync(outsideDir, symParent);
      const ancRes = await readLocalImageStoreFile(
        VALID_PNG_NAME,
        path.join(symParent, "nested-images"),
      );
      expect(ancRes).toMatchObject({
        ok: false,
        status: 404,
        code: "NOT_FOUND",
      });

      // 3. Hardlink (nlink=2), FIFO (<200ms), and static oversized (>8 MiB).
      linkSync(
        path.join(outsideDir, VALID_PNG_NAME),
        path.join(imagesDir, HARDLINK_NAME),
      );
      createFifo(path.join(imagesDir, FIFO_NAME));
      const oversizedPath = path.join(imagesDir, OVERSIZED_NAME);
      writeFileSync(oversizedPath, Buffer.alloc(16));
      truncateSync(oversizedPath, 8 * 1024 * 1024 + 1);

      expect(
        await readLocalImageStoreFile(HARDLINK_NAME, imagesDir),
      ).toMatchObject({ ok: false, status: 404, code: "NOT_FOUND" });

      const fifoImgRes = await runWithoutFifoHang(
        () => readLocalImageStoreFile(FIFO_NAME, imagesDir),
        "readLocalImageStoreFile FIFO",
      );
      expect(fifoImgRes).toMatchObject({
        ok: false,
        status: 404,
        code: "NOT_FOUND",
      });

      expect(
        await readLocalImageStoreFile(OVERSIZED_NAME, imagesDir),
      ).toMatchObject({
        ok: false,
        status: 413,
        code: "PAYLOAD_TOO_LARGE",
      });

      // 4. File growing past MAX_IMAGE_BYTES mid-read is bounded and rejected
      //    via the chunked read loop without unbounded buffering.
      const growingPath = path.join(imagesDir, GROWING_NAME);
      let sawMidReadRejection = false;
      for (let attempt = 0; attempt < 8 && !sawMidReadRejection; attempt += 1) {
        writeFileSync(growingPath, Buffer.alloc(1));
        truncateSync(growingPath, 6 * 1024 * 1024);
        const readPromise = readLocalImageStoreFile(GROWING_NAME, imagesDir);
        // ratchet-ok: real concurrent POSIX ftruncate mid-read growth test requires wall timer
        const growTimer = setTimeout(() => {
          try {
            truncateSync(growingPath, 8 * 1024 * 1024 + 4096);
          } catch {
            // Ignore cleanup race.
          }
        }, attempt);
        const res = await readPromise;
        clearTimeout(growTimer);
        if (res.ok) {
          expect(res.data.byteLength).toBeLessThanOrEqual(8 * 1024 * 1024);
        } else {
          expect([404, 413]).toContain(res.status);
          sawMidReadRejection = true;
        }
      }
      truncateSync(growingPath, 8 * 1024 * 1024 + 4096);
      expect(
        await readLocalImageStoreFile(GROWING_NAME, imagesDir),
      ).toMatchObject({
        ok: false,
        status: 413,
        code: "PAYLOAD_TOO_LARGE",
      });
      expect(sawMidReadRejection).toBe(true);

      // 5. Benign PNG and JPEG continue to succeed cleanly.
      writeFileSync(path.join(imagesDir, VALID_PNG_NAME), benignPng);
      writeFileSync(path.join(imagesDir, VALID_JPG_NAME), benignJpg);
      const pngRes = await readLocalImageStoreFile(VALID_PNG_NAME, imagesDir);
      expect(pngRes.ok).toBe(true);
      if (pngRes.ok) {
        expect(pngRes.mime).toBe("image/png");
        expect(pngRes.data.equals(benignPng)).toBe(true);
      }
      const jpgRes = await readLocalImageStoreFile(VALID_JPG_NAME, imagesDir);
      expect(jpgRes.ok).toBe(true);
      if (jpgRes.ok) {
        expect(jpgRes.mime).toBe("image/jpeg");
        expect(jpgRes.data.equals(benignJpg)).toBe(true);
      }
      expect(countOpenFdsUnder(root)).toBe(0);
    },
  );

  it.skipIf(process.platform !== "linux")(
    "leaks 0/400 outside bytes under compiled C renameat2(RENAME_EXCHANGE) swapping imagesDir <-> images_swap_link -> outside",
    async () => {
      const root = realpathSync(createTempDir("linger-3742-p1-7-race-"));
      const outsideDir = path.join(root, "outside");
      const imagesDir = path.join(root, "images");
      const swapWorkDir = path.join(root, "swapper-bin");
      mkdirSync(outsideDir, { recursive: true });
      mkdirSync(imagesDir, { recursive: true });
      mkdirSync(swapWorkDir, { recursive: true });

      const secretBytes = Buffer.from("OUTSIDE_SECRET_PNG_3742_DO_NOT_LEAK");
      const benignBytes = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42, 0x45, 0x4e, 0x49,
      ]);
      writeFileSync(path.join(outsideDir, VALID_PNG_NAME), secretBytes);
      writeFileSync(path.join(imagesDir, VALID_PNG_NAME), benignBytes);

      const swapLink = path.join(root, "images_swap_link");
      symlinkSync(outsideDir, swapLink);
      const stopFile = path.join(root, "stop-img-swap");

      const swapper = await startLinuxRenameExchangeSwapper(
        imagesDir,
        swapLink,
        stopFile,
        swapWorkDir,
      );
      let flips: number;
      let leaked = 0;
      try {
        for (let i = 0; i < 400; i += 1) {
          const res = await readLocalImageStoreFile(VALID_PNG_NAME, imagesDir);
          if (res.ok) {
            if (
              res.data.includes(secretBytes) ||
              !res.data.equals(benignBytes)
            ) {
              leaked += 1;
            }
          }
        }
      } finally {
        flips = await swapper.stop();
      }

      expect(flips).toBeGreaterThanOrEqual(2_000);
      expect(leaked).toBe(0);
      expect(countOpenFdsUnder(root)).toBe(0);
    },
  );
});

describe("R2 (#3742): writeBoundedResponseToFile hardlink guard & extractSafeZipFromSource pinned-dirfd confinement", () => {
  it.skipIf(process.platform !== "linux")(
    "rejects pre-planted hardlink (nlink=2) at destination in writeBoundedResponseToFile via both pinnedDir and procfd paths without mutating victim",
    async () => {
      const root = realpathSync(createTempDir("linger-3742-r2-p1-1-"));
      const stageDir = path.join(root, "stage");
      const victimDir = path.join(root, "victim");
      mkdirSync(stageDir, { recursive: true });
      mkdirSync(victimDir, { recursive: true });

      const victimFile = path.join(victimDir, "outside-secret.txt");
      writeFileSync(victimFile, "ORIGINAL-VICTIM-CONTENT-3742", "utf8");
      const targetFile = path.join(stageDir, "notes.txt");
      linkSync(victimFile, targetFile);
      expect(statSync(victimFile).nlink).toBe(2);

      const pinned = await openPinnedConfinedDirectory(root, stageDir);
      expect(pinned).not.toBeNull();
      try {
        // 1. Direct procfd path without explicit pinnedDir option.
        await expect(
          writeBoundedResponseToFile(
            new Response("CLOBBERED-VIA-PROCFD", { status: 200 }),
            pinned!.entryPath("notes.txt"),
            1024,
          ),
        ).rejects.toThrow(/single-link regular file/i);
        expect(readFileSync(victimFile, "utf8")).toBe(
          "ORIGINAL-VICTIM-CONTENT-3742",
        );

        // 2. Explicit pinnedDir option (production caller path).
        await expect(
          writeBoundedResponseToFile(
            new Response("CLOBBERED-VIA-PINNED", { status: 200 }),
            "notes.txt",
            1024,
            { pinnedDir: pinned! },
          ),
        ).rejects.toThrow(/single-link regular file/i);
        expect(readFileSync(victimFile, "utf8")).toBe(
          "ORIGINAL-VICTIM-CONTENT-3742",
        );

        // 3. Plain filesystem path.
        await expect(
          writeBoundedResponseToFile(
            new Response("CLOBBERED-VIA-PATH", { status: 200 }),
            targetFile,
            1024,
          ),
        ).rejects.toThrow(/single-link regular file/i);
        expect(readFileSync(victimFile, "utf8")).toBe(
          "ORIGINAL-VICTIM-CONTENT-3742",
        );

        // 4. Benign fresh write into pinned dir succeeds with 0o600 and nlink=1.
        await writeBoundedResponseToFile(
          new Response("BENIGN-STREAMED-BODY", { status: 200 }),
          "benign.txt",
          1024,
          { pinnedDir: pinned! },
        );
        const benignPath = path.join(stageDir, "benign.txt");
        expect(readFileSync(benignPath, "utf8")).toBe("BENIGN-STREAMED-BODY");
        expect(statSync(benignPath).mode & 0o777).toBe(0o600);
        expect(statSync(benignPath).nlink).toBe(1);
        // No orphaned staging temp files left behind.
        expect(readdirSync(stageDir).sort()).toEqual([
          "benign.txt",
          "notes.txt",
        ]);
      } finally {
        await pinned!.close();
      }
      expect(countOpenFdsUnder(root)).toBe(0);
    },
  );

  it.skipIf(process.platform !== "linux")(
    "rejects static symlink destDir and symlink subdirs in extractSafeZipArchive / extractSafeZipArchiveFromFile with 0 writes to victimDir",
    async () => {
      const root = realpathSync(createTempDir("linger-3742-r2-p1-2-sym-"));
      const victimDir = path.join(root, "victim");
      const zipDir = path.join(root, "zips");
      mkdirSync(victimDir, { recursive: true });
      mkdirSync(zipDir, { recursive: true });

      const zipBytes = buildStoredZip([
        { name: "pack/pwned.txt", content: "PWNED-ZIP" },
        { name: "pack/sub/deep.txt", content: "PWNED-DEEP" },
      ]);
      const zipPath = path.join(zipDir, "payload.zip");
      writeFileSync(zipPath, zipBytes);

      // 1. Static symlink destDir -> victimDir.
      const symDest = path.join(root, "sym-dest");
      symlinkSync(victimDir, symDest);
      await expect(extractSafeZipArchive(zipBytes, symDest)).rejects.toThrow(
        "UNSAFE_ARCHIVE_PATH",
      );
      await expect(
        extractSafeZipArchiveFromFile(zipPath, symDest),
      ).rejects.toThrow("UNSAFE_ARCHIVE_PATH");
      expect(readdirSync(victimDir)).toEqual([]);

      // 2. Pre-planted symlink subdirectory inside real destDir.
      const nestedDest = path.join(root, "real-dest");
      mkdirSync(nestedDest, { recursive: true });
      symlinkSync(victimDir, path.join(nestedDest, "sub"));
      await expect(
        extractSafeZipArchive(
          buildStoredZip([
            { name: "pack/sub/pwned.txt", content: "PWNED-SUB" },
          ]),
          nestedDest,
        ),
      ).rejects.toThrow("UNSAFE_ARCHIVE_PATH");
      expect(readdirSync(victimDir)).toEqual([]);

      // 3. Benign extraction into a real non-symlink dir succeeds.
      const cleanDest = path.join(root, "clean-dest");
      const ok = await extractSafeZipArchiveFromFile(zipPath, cleanDest);
      expect(ok.fileCount).toBe(2);
      expect(readFileSync(path.join(cleanDest, "pwned.txt"), "utf8")).toBe(
        "PWNED-ZIP",
      );
      expect(
        readFileSync(path.join(cleanDest, "sub", "deep.txt"), "utf8"),
      ).toBe("PWNED-DEEP");
      expect(countOpenFdsUnder(root)).toBe(0);
    },
  );

  it.skipIf(process.platform !== "linux")(
    "writes 0 files into victim inode under live compiled C renameat2(RENAME_EXCHANGE) swapping staging directory with victim directory and symlink",
    async () => {
      const root = realpathSync(createTempDir("linger-3742-r2-p1-2-race-"));
      const stageParent = path.join(root, "cache");
      const stagingDir = path.join(stageParent, "staging");
      const victimDir = path.join(root, "victim");
      const zipDir = path.join(root, "zips");
      const swapWorkDir = path.join(root, "swapper-bin");
      mkdirSync(stagingDir, { recursive: true });
      mkdirSync(victimDir, { recursive: true });
      mkdirSync(zipDir, { recursive: true });
      mkdirSync(swapWorkDir, { recursive: true });

      const zipBytes = buildStoredZip([
        { name: "pack/pwned.txt", content: "PWNED-RACE" },
        { name: "pack/nested/a.txt", content: "PWNED-RACE-NESTED" },
      ]);
      const zipPath = path.join(zipDir, "race.zip");
      writeFileSync(zipPath, zipBytes);

      // Part A: real directory <-> real victim directory RENAME_EXCHANGE while
      // extracting through pinned staging parent dirfd (ArtifactFolders path).
      const pinnedZipDir = await openPinnedConfinedDirectory(root, zipDir);
      const pinnedStaging = await openPinnedConfinedDirectory(
        stageParent,
        stagingDir,
      );
      expect(pinnedZipDir).not.toBeNull();
      expect(pinnedStaging).not.toBeNull();
      const victimInode = statSync(victimDir).ino;
      const stopDirSwap = path.join(root, "stop-dir-swap");
      const dirSwapper = await startLinuxRenameExchangeSwapper(
        stagingDir,
        victimDir,
        stopDirSwap,
        swapWorkDir,
      );
      let dirFlips: number;
      try {
        for (let i = 0; i < 60; i += 1) {
          await extractSafeZipArchiveFromFile("race.zip", `run-${i}`, {
            pinnedZipDir: pinnedZipDir!,
            pinnedParentDir: pinnedStaging!,
          }).catch(() => undefined);
        }
      } finally {
        dirFlips = await dirSwapper.stop();
        await pinnedStaging!.close();
        await pinnedZipDir!.close();
      }
      expect(dirFlips).toBeGreaterThanOrEqual(100);
      // Locate whichever path currently holds victimInode after swapper stops.
      const finalVictimPath =
        statSync(victimDir).ino === victimInode ? victimDir : stagingDir;
      expect(readdirSync(finalVictimPath)).toEqual([]);

      // Part B: direct extractSafeZipArchive(zipBytes, path) under real dir <->
      // symlink-to-victim RENAME_EXCHANGE.
      const symVictim = path.join(root, "victim-sym-target");
      const symStage = path.join(stageParent, "direct-stage");
      const symSwapLink = path.join(root, "stage-swap-link");
      mkdirSync(symVictim, { recursive: true });
      mkdirSync(symStage, { recursive: true });
      symlinkSync(symVictim, symSwapLink);
      const stopSymSwap = path.join(root, "stop-sym-swap");
      const symSwapper = await startLinuxRenameExchangeSwapper(
        symStage,
        symSwapLink,
        stopSymSwap,
        swapWorkDir,
      );
      let symFlips: number;
      try {
        for (let i = 0; i < 60; i += 1) {
          await extractSafeZipArchive(
            zipBytes,
            path.join(symStage, `sub-${i}`),
          ).catch(() => undefined);
        }
      } finally {
        symFlips = await symSwapper.stop();
      }
      expect(symFlips).toBeGreaterThanOrEqual(100);
      expect(readdirSync(symVictim)).toEqual([]);
      expect(countOpenFdsUnder(root)).toBe(0);
    },
  );
});
