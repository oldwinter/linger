import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { IPC } from "../shared/api.js";
import { registerStorageManagerIpcHandlers } from "./desktop-ipc-storage-manager.js";
import {
  isHistoricalNativeLog,
  StorageManagerBridge,
} from "./storage-manager.js";

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function writeFileBytes(filePath: string, size: number): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, Buffer.alloc(size, 0x61));
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("StorageManagerBridge", () => {
  it("never deletes locally opened or edited copies in artifact-files/ and artifact-folders/ (P0-1) and ignores symlink escapes", async () => {
    const root = await makeTempDir("linger-sm-p01-");
    const userDataDir = path.join(root, "userData");
    const homeDir = path.join(root, "home");
    const lingerHomeDir = path.join(homeDir, ".lingerx");
    const outsideDir = await makeTempDir("linger-sm-outside-");
    const outsideFile = path.join(outsideDir, "precious.bin");
    await writeFileBytes(outsideFile, 50_000);

    const editedFile = path.join(
      userDataDir,
      "artifact-files",
      "doc-1",
      "quarterly-report-edited.docx",
    );
    const addedFolderFile = path.join(
      userDataDir,
      "artifact-folders",
      "folder-1",
      "user-added-notes.md",
    );
    await writeFileBytes(editedFile, 2_500);
    await writeFileBytes(addedFolderFile, 1_500);
    await fs.symlink(
      outsideDir,
      path.join(userDataDir, "artifact-files", "escape-dir"),
    );
    await fs.symlink(
      outsideFile,
      path.join(userDataDir, "artifact-files", "escape-file"),
    );

    const bridge = new StorageManagerBridge({
      userDataDir,
      homeDir,
      lingerHomeDir,
      openPath: vi.fn(async () => ""),
    });

    const summary = await bridge.getSummary({ forceRefresh: true });
    const previewEntry = summary.entries.find(
      (entry) => entry.key === "preview_caches",
    );
    // Counts only real local files (not symlinked outside targets), and marks 0 reclaimable + protected.
    expect(previewEntry?.bytes).toBe(4_000);
    expect(previewEntry?.reclaimableBytes).toBe(0);
    expect(previewEntry?.cleanupCategory).toBeUndefined();
    expect(previewEntry?.protectedReason).toBe("editable_local_copies");

    // Even if an older caller invokes cleanup({ categories: ["preview_caches"] }), nothing is deleted!
    const cleanup = await bridge.cleanup({ categories: ["preview_caches"] });
    expect(cleanup.freedBytes).toBe(0);
    expect(cleanup.cleanedItems).toBe(0);
    expect(cleanup.items).toHaveLength(1);
    expect(cleanup.items[0]?.status).toBe("skipped");

    await expect(fs.stat(editedFile)).resolves.toMatchObject({ size: 2_500 });
    await expect(fs.stat(addedFolderFile)).resolves.toMatchObject({
      size: 1_500,
    });
    await expect(fs.stat(outsideFile)).resolves.toMatchObject({ size: 50_000 });
  });

  it("matches native-log-rotation.ts archive names (teamhub.1.log) while preserving active logs and *.rotating.tmp (P2-5)", async () => {
    expect(isHistoricalNativeLog("teamhub.log")).toBe(false);
    expect(isHistoricalNativeLog("node-services.log")).toBe(false);
    expect(isHistoricalNativeLog("teamhub.rotating.tmp")).toBe(false);
    expect(isHistoricalNativeLog("teamhub.0.log")).toBe(false);
    expect(isHistoricalNativeLog("teamhub.1.log")).toBe(true);
    expect(isHistoricalNativeLog("node-services.2.log")).toBe(true);
    expect(isHistoricalNativeLog("teamhub.log.1")).toBe(true);
    expect(isHistoricalNativeLog("postgres.log.gz")).toBe(true);

    const root = await makeTempDir("linger-sm-logs-");
    const userDataDir = path.join(root, "userData");
    const homeDir = path.join(root, "home");
    const lingerHomeDir = path.join(homeDir, ".lingerx");
    const fixedNow = Date.UTC(2026, 11, 21, 14, 0, 0); // 20261221

    const activeDesktopLog = path.join(
      userDataDir,
      "logs",
      "desktop-20261221.log",
    );
    const rotatedDesktopLog = path.join(
      userDataDir,
      "logs",
      "desktop-20261221.1.log",
    );
    const oldDesktopLog = path.join(
      userDataDir,
      "logs",
      "desktop-20261215.log",
    );
    await writeFileBytes(activeDesktopLog, 1_500);
    await writeFileBytes(rotatedDesktopLog, 3_000);
    await writeFileBytes(oldDesktopLog, 4_000);

    const nativeLogsDir = path.join(
      lingerHomeDir,
      "instances",
      "desktop",
      "native",
      "logs",
    );
    const activeNativeLog = path.join(nativeLogsDir, "teamhub.log");
    const stagingNativeLog = path.join(nativeLogsDir, "teamhub.rotating.tmp");
    const rotatedIndexedLog = path.join(nativeLogsDir, "teamhub.1.log");
    const rotatedSuffixLog = path.join(nativeLogsDir, "postgres.log.1");
    await writeFileBytes(activeNativeLog, 2_000);
    await writeFileBytes(stagingNativeLog, 600);
    await writeFileBytes(rotatedIndexedLog, 5_000);
    await writeFileBytes(rotatedSuffixLog, 2_500);

    // Unowned downloads & protected dirs must NEVER be touched by old_logs_and_updates.
    const bundleDownload = path.join(
      lingerHomeDir,
      "downloads",
      "LingerX-bundle.tar.gz",
    );
    const pendingWindowsSetup = path.join(
      userDataDir,
      "updates",
      "LingerX-0.17.0-windows-x64-setup.exe",
    );
    const expiredInstaller = path.join(
      userDataDir,
      "updates",
      "LingerX-0.15.0-windows-x64-setup.exe",
    );
    const pgFile = path.join(
      lingerHomeDir,
      "instances",
      "desktop",
      "native",
      "postgres-data",
      "PG_VERSION",
    );
    const artifactObj = path.join(
      lingerHomeDir,
      "instances",
      "desktop",
      "data",
      "artifacts",
      "obj_1",
    );
    const localModel = path.join(
      lingerHomeDir,
      "runtime",
      "localmodels",
      "qwen.gguf",
    );
    await writeFileBytes(bundleDownload, 8_000);
    await writeFileBytes(pendingWindowsSetup, 18_000);
    await writeFileBytes(expiredInstaller, 7_000);
    await writeFileBytes(pgFile, 12_000);
    await writeFileBytes(artifactObj, 14_000);
    await writeFileBytes(localModel, 20_000);

    // P1-1: Delegate update cleanup to UpdaterModule adapter; pending Windows EXE stays protected!
    const updateDownloads = {
      inspectStaleDownloads: vi.fn(async () => ({
        reclaimableBytes: 7_000,
        cleanableItems: 1,
        protectedItems: 1,
      })),
      pruneStaleDownloads: vi.fn(async () => {
        await fs.unlink(expiredInstaller);
        return {
          freedBytes: 7_000,
          cleanedItems: 1,
          skippedActiveItems: 1,
          errors: [],
        };
      }),
    };

    const bridge = new StorageManagerBridge({
      userDataDir,
      homeDir,
      lingerHomeDir,
      updateDownloads,
      openPath: vi.fn(async () => ""),
      now: () => fixedNow,
    });

    const summary = await bridge.getSummary({ forceRefresh: true });
    const logsEntry = summary.entries.find(
      (entry) => entry.key === "logs_and_updates",
    );
    expect(logsEntry?.reclaimableBytes).toBe(
      3_000 + 4_000 + 5_000 + 2_500 + 7_000,
    );

    const res = await bridge.cleanup({ categories: ["old_logs_and_updates"] });
    expect(res.freedBytes).toBe(21_500);
    expect(res.cleanedItems).toBe(5);
    expect(res.skippedActiveItems).toBeGreaterThanOrEqual(4);
    expect(res.items[0]?.status).toBe("partial");

    // Verify active logs, staging log, pending Windows EXE, downloads, and protected dirs survived.
    for (const keepPath of [
      activeDesktopLog,
      activeNativeLog,
      stagingNativeLog,
      pendingWindowsSetup,
      bundleDownload,
      pgFile,
      artifactObj,
      localModel,
    ]) {
      await expect(fs.stat(keepPath)).resolves.toBeDefined();
    }
    // Verify rotated logs & expired installer were removed.
    for (const gonePath of [
      rotatedDesktopLog,
      oldDesktopLog,
      rotatedIndexedLog,
      rotatedSuffixLog,
      expiredInstaller,
    ]) {
      await expect(fs.stat(gonePath)).rejects.toThrow();
    }
  });

  it("fails closed on <userData>/updates when no updater adapter is wired (P1-1)", async () => {
    const root = await makeTempDir("linger-sm-no-updater-");
    const userDataDir = path.join(root, "userData");
    const homeDir = path.join(root, "home");
    const lingerHomeDir = path.join(homeDir, ".lingerx");
    const pendingExe = path.join(
      userDataDir,
      "updates",
      "LingerX-0.17.0-setup.exe",
    );
    await writeFileBytes(pendingExe, 9_000);

    const bridge = new StorageManagerBridge({
      userDataDir,
      homeDir,
      lingerHomeDir,
      openPath: vi.fn(async () => ""),
    });

    const summary = await bridge.getSummary({ forceRefresh: true });
    const logsEntry = summary.entries.find((e) => e.key === "logs_and_updates");
    expect(logsEntry?.reclaimableBytes).toBe(0);

    const res = await bridge.cleanup({ categories: ["old_logs_and_updates"] });
    expect(res.freedBytes).toBe(0);
    await expect(fs.stat(pendingExe)).resolves.toMatchObject({ size: 9_000 });
  });

  it("uses dynamic resolveLingerHome (activeHome) for summary, cleanup, and openFolder (P1-7)", async () => {
    const root = await makeTempDir("linger-sm-activehome-");
    const userDataDir = path.join(root, "userData");
    const homeDir = path.join(root, "home");
    const defaultHome = path.join(homeDir, ".lingerx");
    const customHome = path.join(root, "custom-linger-home");

    await writeFileBytes(
      path.join(defaultHome, "instances", "desktop", "data", "artifacts", "a"),
      1_111,
    );
    const customMirrorDir = path.join(
      customHome,
      "instances",
      "desktop",
      "data",
      "vault-mirror",
    );
    await writeFileBytes(path.join(customMirrorDir, "note.md"), 7_777);
    const customOldLog = path.join(
      customHome,
      "instances",
      "desktop",
      "native",
      "logs",
      "teamhub.1.log",
    );
    await writeFileBytes(customOldLog, 3_333);

    let activeHome = defaultHome;
    const openPath = vi.fn(async () => "");
    const bridge = new StorageManagerBridge({
      userDataDir,
      homeDir,
      lingerHomeDir: defaultHome,
      resolveLingerHome: async () => activeHome,
      openPath,
    });

    const first = await bridge.getSummary();
    expect(first.buckets.libraryBytes).toBe(1_111);

    // Switch activeHome to custom installation directory -> cache must invalidate automatically!
    activeHome = customHome;
    const second = await bridge.getSummary();
    expect(second.cached).toBe(false);
    expect(second.buckets.libraryBytes).toBe(7_777);
    expect(second.entries.find((e) => e.key === "vault_mirror")?.path).toBe(
      customMirrorDir,
    );

    // Cleanup targets customHome native logs, not defaultHome.
    const cleaned = await bridge.cleanup({
      categories: ["old_logs_and_updates"],
    });
    expect(cleaned.freedBytes).toBe(3_333);
    await expect(fs.stat(customOldLog)).rejects.toThrow();

    // openFolder opens customHome vault-mirror.
    const opened = await bridge.openFolder({ target: "vaultMirror" });
    expect(opened).toEqual({ ok: true, path: customMirrorDir });
    expect(openPath).toHaveBeenCalledWith(customMirrorDir);
  });

  it("sums only confirmed freedBytes and never inflates on concurrent external deletions (P1-3)", async () => {
    const root = await makeTempDir("linger-sm-confirmed-freed-");
    const userDataDir = path.join(root, "userData");
    const homeDir = path.join(root, "home");
    const lingerHomeDir = path.join(homeDir, ".lingerx");

    const unrelatedArtifact = path.join(
      lingerHomeDir,
      "instances",
      "desktop",
      "data",
      "artifacts",
      "external.bin",
    );
    await writeFileBytes(unrelatedArtifact, 50_000);
    const oldLog = path.join(userDataDir, "logs", "desktop-20260101.log");
    await writeFileBytes(oldLog, 1_200);

    let scanCalls = 0;
    const bridge = new StorageManagerBridge({
      userDataDir,
      homeDir,
      lingerHomeDir,
      openPath: vi.fn(async () => ""),
      now: () => Date.UTC(2026, 11, 21, 14, 0, 0),
      onScanExecuted: () => {
        scanCalls += 1;
        if (scanCalls === 2) {
          // Simulate external process removing an unrelated 50 KB file before post-scan.
          void fs.unlink(unrelatedArtifact).catch(() => {});
        }
      },
    });

    const res = await bridge.cleanup({ categories: ["old_logs_and_updates"] });
    expect(res.freedBytes).toBe(1_200);
  });

  it("distinguishes Daemon offline (skipped) from Daemon timeout/reset (outcome_unknown) (P1-4)", async () => {
    const root = await makeTempDir("linger-sm-daemon-err-");
    const userDataDir = path.join(root, "userData");
    const homeDir = path.join(root, "home");
    const lingerHomeDir = path.join(homeDir, ".lingerx");

    // Case 1: ENOENT -> Daemon offline (cleanly skipped).
    const offlineErr = Object.assign(new Error("connect ENOENT daemon.sock"), {
      code: "ENOENT",
    });
    const offlineBridge = new StorageManagerBridge({
      requestDaemon: vi.fn(async () => {
        throw offlineErr;
      }),
      userDataDir,
      homeDir,
      lingerHomeDir,
      openPath: vi.fn(async () => ""),
    });
    const offlineCleanup = await offlineBridge.cleanup({
      categories: ["runtime_homes_idle"],
    });
    expect(offlineCleanup.daemonOfflineSkippedCategories).toEqual([
      "runtime_homes_idle",
    ]);
    expect(offlineCleanup.daemonOutcomeUnknownCategories).toEqual([]);
    expect(offlineCleanup.items[0]?.status).toBe("skipped");

    // Case 2: Timeout -> outcome_unknown (NEVER disguised as offline skipped!).
    const timeoutBridge = new StorageManagerBridge({
      requestDaemon: vi.fn(async () => {
        throw new Error("Timed out talking to Local Computer Daemon");
      }),
      userDataDir,
      homeDir,
      lingerHomeDir,
      openPath: vi.fn(async () => ""),
    });
    const timeoutCleanup = await timeoutBridge.cleanup({
      categories: ["runtime_homes_idle"],
    });
    expect(timeoutCleanup.daemonOfflineSkippedCategories).toEqual([]);
    expect(timeoutCleanup.daemonOutcomeUnknownCategories).toEqual([
      "runtime_homes_idle",
    ]);
    expect(timeoutCleanup.items[0]?.status).toBe("outcome_unknown");
    expect(timeoutCleanup.freedBytes).toBe(0);

    // Case 3: ECONNRESET mid-flight -> outcome_unknown.
    const resetErr = Object.assign(new Error("socket hang up"), {
      code: "ECONNRESET",
    });
    const resetBridge = new StorageManagerBridge({
      requestDaemon: vi.fn(async () => {
        throw resetErr;
      }),
      userDataDir,
      homeDir,
      lingerHomeDir,
      openPath: vi.fn(async () => ""),
    });
    const resetCleanup = await resetBridge.cleanup({
      categories: ["operation_tmp_stale"],
    });
    expect(resetCleanup.daemonOfflineSkippedCategories).toEqual([]);
    expect(resetCleanup.daemonOutcomeUnknownCategories).toEqual([
      "operation_tmp_stale",
    ]);
    expect(resetCleanup.items[0]?.status).toBe("outcome_unknown");
  });

  it("enforces shared global entry budget across branches and never caches truncated scans (P2-2)", async () => {
    const root = await makeTempDir("linger-sm-budget-");
    const userDataDir = path.join(root, "userData");
    const homeDir = path.join(root, "home");
    const lingerHomeDir = path.join(homeDir, ".lingerx");

    for (let i = 0; i < 4; i += 1) {
      await writeFileBytes(
        path.join(userDataDir, "logs", `desktop-2026010${i + 1}.log`),
        500,
      );
      await writeFileBytes(
        path.join(lingerHomeDir, "runtime", "localmodels", `m${i}.gguf`),
        500,
      );
    }

    let scanCount = 0;
    const bridge = new StorageManagerBridge({
      userDataDir,
      homeDir,
      lingerHomeDir,
      maxScanEntries: 5,
      openPath: vi.fn(async () => ""),
      onScanExecuted: () => {
        scanCount += 1;
      },
    });

    const first = await bridge.getSummary();
    expect(first.truncated).toBe(true);
    expect(first.cached).toBe(false);

    // Truncated scan MUST NOT be cached for 30s; second call must rescan!
    const second = await bridge.getSummary();
    expect(second.cached).toBe(false);
    expect(scanCount).toBe(2);
  });

  it("degrades gracefully when Local Daemon is offline and caches non-truncated summary for 30s with singleflight", async () => {
    const root = await makeTempDir("linger-sm-cache-");
    const userDataDir = path.join(root, "userData");
    const homeDir = path.join(root, "home");
    const lingerHomeDir = path.join(homeDir, ".lingerx");
    await writeFileBytes(
      path.join(userDataDir, "logs", "desktop-20260101.log"),
      4_096,
    );

    let nowMs = Date.UTC(2026, 11, 21, 14, 0, 0);
    let scanCount = 0;
    const requestDaemon = vi.fn(async () => {
      throw Object.assign(new Error("ENOENT daemon.sock"), { code: "ENOENT" });
    });

    const bridge = new StorageManagerBridge({
      requestDaemon,
      userDataDir,
      homeDir,
      lingerHomeDir,
      openPath: vi.fn(async () => ""),
      now: () => nowMs,
      onScanExecuted: () => {
        scanCount += 1;
      },
    });

    const [a, b, c] = await Promise.all([
      bridge.getSummary(),
      bridge.getSummary(),
      bridge.getSummary(),
    ]);
    expect(scanCount).toBe(1);
    expect(a.daemonStatus).toBe("offline");
    expect(a.daemonError).toContain("daemon.sock");
    expect(a.disk.available).toBe(true);
    expect(b.cached).toBe(true);
    expect(c.cached).toBe(true);

    nowMs += 15_000;
    const cached = await bridge.getSummary();
    expect(cached.cached).toBe(true);
    expect(scanCount).toBe(1);

    const refreshed = await bridge.getSummary({ forceRefresh: true });
    expect(refreshed.cached).toBe(false);
    expect(scanCount).toBe(2);

    const cleanup = await bridge.cleanup({
      categories: ["old_logs_and_updates", "runtime_homes_idle"],
    });
    expect(cleanup.freedBytes).toBe(4_096);
    expect(cleanup.daemonOfflineSkippedCategories).toEqual([
      "runtime_homes_idle",
    ]);
  });

  it("enforces strict IPC allowlists for cleanup categories and openFolder targets", async () => {
    const root = await makeTempDir("linger-sm-ipc-");
    const userDataDir = path.join(root, "userData");
    const homeDir = path.join(root, "home");
    const lingerHomeDir = path.join(homeDir, ".lingerx");
    const workspaceDir = path.join(homeDir, "LingerX");
    await fs.mkdir(workspaceDir, { recursive: true });

    const openPath = vi.fn(async () => "");
    const bridge = new StorageManagerBridge({
      userDataDir,
      homeDir,
      lingerHomeDir,
      openPath,
    });

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerStorageManagerIpcHandlers(
      (channel, handler) => handlers.set(channel, handler),
      (v) => v,
      bridge,
    );

    const cleanupHandler = handlers.get(IPC.storageManagerCleanup)!;
    const openFolderHandler = handlers.get(IPC.storageManagerOpenFolder)!;

    expect(() => cleanupHandler({ categories: ["../etc/passwd"] })).toThrow();
    expect(() =>
      cleanupHandler({ categories: ["old_logs_and_updates"], path: "/tmp" }),
    ).toThrow();
    expect(() => openFolderHandler({ target: "/etc/passwd" })).toThrow();

    const opened = await openFolderHandler({ target: "userWorkspace" });
    expect(opened).toEqual({ ok: true, path: workspaceDir });
    expect(openPath).toHaveBeenCalledWith(workspaceDir);
  });
});
