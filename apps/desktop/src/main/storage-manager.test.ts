import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { IPC } from "../shared/api.js";
import { registerStorageManagerIpcHandlers } from "./desktop-ipc-storage-manager.js";
import { DaemonControlRequestError } from "./local-vaults.js";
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
        truncated: false,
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
    expect(first.instanceId).toMatch(/^[a-f0-9]{12}$/);
    expect(first.scanGeneration).toBe(1);

    // Switch activeHome to custom installation directory -> cache must invalidate automatically
    // and instanceId + scanGeneration must reflect the new instance!
    activeHome = customHome;
    const second = await bridge.getSummary();
    expect(second.cached).toBe(false);
    expect(second.instanceId).not.toBe(first.instanceId);
    expect(second.scanGeneration).toBeGreaterThan(first.scanGeneration);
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

  it("distinguishes structured Daemon offline (skipped) from timeout/reset/unclassified (outcome_unknown) without prose matching (P1-4)", async () => {
    const root = await makeTempDir("linger-sm-daemon-err-");
    const userDataDir = path.join(root, "userData");
    const homeDir = path.join(root, "home");
    const lingerHomeDir = path.join(homeDir, ".lingerx");

    // Case 1: Structured DaemonControlRequestError("daemon_offline") -> skipped.
    const offlineBridge = new StorageManagerBridge({
      requestDaemon: vi.fn(async () => {
        throw new DaemonControlRequestError(
          "daemon_offline",
          "connect ENOENT daemon.sock",
          { errnoCode: "ENOENT" },
        );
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

    // Case 2: Structured DaemonControlRequestError("timeout") -> outcome_unknown.
    const timeoutBridge = new StorageManagerBridge({
      requestDaemon: vi.fn(async () => {
        throw new DaemonControlRequestError("timeout", "Request deadline");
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

    // Case 3: Unstructured prose Error("socket not found") without code/class -> fails safe to outcome_unknown!
    const proseOnlyBridge = new StorageManagerBridge({
      requestDaemon: vi.fn(async () => {
        throw new Error("socket not found");
      }),
      userDataDir,
      homeDir,
      lingerHomeDir,
      openPath: vi.fn(async () => ""),
    });
    const proseCleanup = await proseOnlyBridge.cleanup({
      categories: ["operation_tmp_stale"],
    });
    expect(proseCleanup.daemonOfflineSkippedCategories).toEqual([]);
    expect(proseCleanup.daemonOutcomeUnknownCategories).toEqual([
      "operation_tmp_stale",
    ]);
    expect(proseCleanup.items[0]?.status).toBe("outcome_unknown");
  });

  it("rejects legacy stale_worktrees_and_caches and gracefully skips outdated Daemon 400 on stale_tool_caches_v2 without fallback (P0-1)", async () => {
    const root = await makeTempDir("linger-sm-p01-v2-");
    const userDataDir = path.join(root, "userData");
    const homeDir = path.join(root, "home");
    const lingerHomeDir = path.join(homeDir, ".lingerx");
    const calls: Array<{ method: string; path: string; payload?: unknown }> =
      [];

    const requestDaemon = vi.fn(
      async (method: string, reqPath: string, payload?: unknown) => {
        calls.push({ method, path: reqPath, payload });
        if (method === "GET") {
          return {
            status: 200,
            body: {
              scanned_at_ms: Date.now(),
              cached: false,
              truncated: false,
              state_directory: root,
              total_bytes: 0,
              reclaimable_bytes: 0,
              active_operations_count: 0,
              categories: [],
              contexts: [],
            },
          };
        }
        const cats =
          (payload as { categories?: string[] } | undefined)?.categories ?? [];
        if (cats.includes("stale_tool_caches_v2")) {
          // Simulate older 3412482b2 Daemon rejecting the v2 enum with 400 invalid_category.
          return {
            status: 400,
            body: {
              ok: false,
              error: {
                code: "invalid_category",
                message:
                  'invalid storage cleanup category: "stale_tool_caches_v2"',
              },
            },
          };
        }
        return {
          status: 200,
          body: {
            before_bytes: 5_000,
            after_bytes: 0,
            freed_bytes: 5_000,
            incomplete: true,
            cleaned_items: 1,
            skipped_items: 0,
            skipped_active_items: 0,
            errors: [],
            results: [
              {
                category: "runtime_homes_idle",
                status: "succeeded",
                before_bytes: 5_000,
                after_bytes: 0,
                freed_bytes: 5_000,
                cleaned_items: 1,
                skipped_items: 0,
                skipped_active_items: 0,
              },
            ],
          },
        };
      },
    );

    const bridge = new StorageManagerBridge({
      requestDaemon,
      userDataDir,
      homeDir,
      lingerHomeDir,
      openPath: vi.fn(async () => ""),
    });

    // Legacy category MUST be rejected locally and never sent over the wire.
    await expect(
      bridge.cleanup({
        categories: ["stale_worktrees_and_caches" as never],
      }),
    ).rejects.toThrow(/Unsupported storage cleanup category/);
    expect(calls).toHaveLength(0);

    // Mixed batch against outdated daemon: skips stale_tool_caches_v2 cleanly,
    // NEVER falls back to stale_worktrees_and_caches, executes runtime_homes_idle,
    // and propagates Daemon `incomplete: true` (P2-1).
    const res = await bridge.cleanup({
      categories: ["runtime_homes_idle", "stale_tool_caches_v2"],
    });
    expect(res.daemonOutdatedCategories).toEqual(["stale_tool_caches_v2"]);
    expect(res.freedBytes).toBe(5_000);
    expect(res.incomplete).toBe(true);
    const postBodies = calls
      .filter((c) => c.method === "POST")
      .map((c) => JSON.stringify(c.payload));
    expect(postBodies.join("\n")).not.toContain("stale_worktrees_and_caches");
  });

  it("shares global scan budget with updateDownloads inspection and propagates truncation (P2-1)", async () => {
    const root = await makeTempDir("linger-sm-shared-budget-");
    const userDataDir = path.join(root, "userData");
    const homeDir = path.join(root, "home");
    const lingerHomeDir = path.join(homeDir, ".lingerx");

    const inspectStaleDownloads = vi.fn(
      async (budget?: { truncated: boolean }) => {
        if (budget) {
          budget.truncated = true;
        }
        return {
          reclaimableBytes: 0,
          cleanableItems: 0,
          protectedItems: 0,
          truncated: true,
        };
      },
    );

    const bridge = new StorageManagerBridge({
      userDataDir,
      homeDir,
      lingerHomeDir,
      updateDownloads: {
        inspectStaleDownloads,
        pruneStaleDownloads: vi.fn(async () => ({
          freedBytes: 0,
          cleanedItems: 0,
          skippedActiveItems: 0,
          errors: [],
        })),
      },
      openPath: vi.fn(async () => ""),
    });

    const summary = await bridge.getSummary();
    expect(inspectStaleDownloads).toHaveBeenCalledTimes(1);
    expect(summary.truncated).toBe(true);
    expect(
      summary.entries.find((e) => e.key === "logs_and_updates")?.truncated,
    ).toBe(true);
  });

  it("redacts raw Daemon 5xx response body text and returns only safe HTTP status + request_id (P2-2)", async () => {
    const root = await makeTempDir("linger-sm-5xx-redact-");
    const userDataDir = path.join(root, "userData");
    const homeDir = path.join(root, "home");
    const lingerHomeDir = path.join(homeDir, ".lingerx");

    const bridge = new StorageManagerBridge({
      requestDaemon: vi.fn(async (method: string) => {
        if (method === "GET") {
          return {
            status: 200,
            body: {
              scanned_at_ms: Date.now(),
              cached: false,
              truncated: false,
              state_directory: root,
              total_bytes: 0,
              reclaimable_bytes: 0,
              active_operations_count: 0,
              categories: [],
              contexts: [],
            },
          };
        }
        return {
          status: 500,
          body: {
            ok: false,
            error: {
              code: "storage_cleanup_failed",
              request_id: "req_daemon_987",
              message: "panic: internal path /Users/secret/private.sqlite",
            },
          },
        };
      }),
      userDataDir,
      homeDir,
      lingerHomeDir,
      openPath: vi.fn(async () => ""),
    });

    const res = await bridge.cleanup({ categories: ["runtime_homes_idle"] });
    expect(res.daemonOutcomeUnknownCategories).toEqual(["runtime_homes_idle"]);
    expect(res.items[0]?.status).toBe("outcome_unknown");
    expect(res.errors[0]).toContain("HTTP 500");
    expect(res.errors[0]).toContain("req_daemon_987");
    expect(res.errors.join(" ")).not.toContain("/Users/secret");
    expect(res.errors.join(" ")).not.toContain("panic:");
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
