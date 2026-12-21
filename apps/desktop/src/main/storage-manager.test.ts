import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { IPC } from "../shared/api.js";
import { registerStorageManagerIpcHandlers } from "./desktop-ipc-storage-manager.js";
import { StorageManagerBridge } from "./storage-manager.js";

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
  it("blocks symlink escapes during preview_caches scan and cleanup", async () => {
    const root = await makeTempDir("linger-sm-symlink-");
    const userDataDir = path.join(root, "userData");
    const homeDir = path.join(root, "home");
    const lingerHomeDir = path.join(homeDir, ".lingerx");
    const outsideDir = await makeTempDir("linger-sm-outside-");
    const outsideFile = path.join(outsideDir, "precious.bin");
    await writeFileBytes(outsideFile, 50_000);

    const previewDir = path.join(userDataDir, "artifact-files");
    await writeFileBytes(path.join(previewDir, "thumb.png"), 2_000);
    await fs.symlink(outsideDir, path.join(previewDir, "escape-dir"));
    await fs.symlink(outsideFile, path.join(previewDir, "escape-file"));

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
    expect(previewEntry?.bytes).toBe(2_000);
    expect(previewEntry?.reclaimableBytes).toBe(2_000);

    const cleanup = await bridge.cleanup({ categories: ["preview_caches"] });
    expect(cleanup.beforeBytes).toBe(2_000);
    expect(cleanup.afterBytes).toBe(0);
    expect(cleanup.freedBytes).toBe(2_000);
    expect(cleanup.cleanedItems).toBe(1);
    expect(cleanup.skippedItems).toBe(2);

    // Outside symlink target MUST survive untouched.
    const stat = await fs.stat(outsideFile);
    expect(stat.size).toBe(50_000);
  });

  it("preserves active logs, in-progress update parts, V2 current.json, and protected dirs", async () => {
    const root = await makeTempDir("linger-sm-logs-");
    const userDataDir = path.join(root, "userData");
    const homeDir = path.join(root, "home");
    const lingerHomeDir = path.join(homeDir, ".lingerx");
    const fixedNow = Date.UTC(2026, 11, 21, 14, 0, 0); // 20261221

    // Desktop logs: today active (keep) vs rotated & yesterday (clean)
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

    // Native logs: active teamhub.log (keep) vs rotated teamhub.log.1 (clean)
    const activeNativeLog = path.join(
      lingerHomeDir,
      "instances",
      "desktop",
      "native",
      "logs",
      "teamhub.log",
    );
    const rotatedNativeLog = path.join(
      lingerHomeDir,
      "instances",
      "desktop",
      "native",
      "logs",
      "teamhub.log.1",
    );
    await writeFileBytes(activeNativeLog, 2_000);
    await writeFileBytes(rotatedNativeLog, 5_000);

    // Updates & downloads: active .part and current.json (keep) vs completed .dmg (clean)
    const activePart = path.join(
      userDataDir,
      "updates",
      "LingerX-0.12.0.dmg.part",
    );
    const updateStateJson = path.join(userDataDir, "updates", "current.json");
    const completedInstaller = path.join(
      lingerHomeDir,
      "downloads",
      "LingerX-0.11.0.dmg",
    );
    const v2CurrentJson = path.join(
      lingerHomeDir,
      "store",
      "infra",
      "state",
      "current.json",
    );
    await writeFileBytes(activePart, 9_000);
    await writeFileBytes(updateStateJson, 300);
    await writeFileBytes(completedInstaller, 8_000);
    await writeFileBytes(v2CurrentJson, 400);

    // Protected dirs that must NEVER be touched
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
    await writeFileBytes(pgFile, 12_000);
    await writeFileBytes(artifactObj, 14_000);
    await writeFileBytes(localModel, 20_000);

    const bridge = new StorageManagerBridge({
      userDataDir,
      homeDir,
      lingerHomeDir,
      openPath: vi.fn(async () => ""),
      now: () => fixedNow,
    });

    const summary = await bridge.getSummary({ forceRefresh: true });
    const logsEntry = summary.entries.find(
      (entry) => entry.key === "logs_and_updates",
    );
    expect(logsEntry?.reclaimableBytes).toBe(3_000 + 4_000 + 5_000 + 8_000);

    const res = await bridge.cleanup({ categories: ["old_logs_and_updates"] });
    expect(res.freedBytes).toBe(20_000);
    expect(res.beforeBytes - res.afterBytes).toBe(20_000);
    expect(res.cleanedItems).toBe(4);
    expect(res.skippedActiveItems).toBeGreaterThanOrEqual(4);

    // Verify preserved files still exist
    for (const keepPath of [
      activeDesktopLog,
      activeNativeLog,
      activePart,
      updateStateJson,
      v2CurrentJson,
      pgFile,
      artifactObj,
      localModel,
    ]) {
      await expect(fs.stat(keepPath)).resolves.toBeDefined();
    }
    // Verify rotated/old files were removed
    for (const gonePath of [
      rotatedDesktopLog,
      oldDesktopLog,
      rotatedNativeLog,
      completedInstaller,
    ]) {
      await expect(fs.stat(gonePath)).rejects.toThrow();
    }
  });

  it("degrades gracefully when Local Daemon is offline and caches summary for 30s with singleflight", async () => {
    const root = await makeTempDir("linger-sm-cache-");
    const userDataDir = path.join(root, "userData");
    const homeDir = path.join(root, "home");
    const lingerHomeDir = path.join(homeDir, ".lingerx");
    await writeFileBytes(
      path.join(userDataDir, "artifact-files", "a.bin"),
      4_096,
    );

    let nowMs = 1_700_000_000_000;
    let scanCount = 0;
    const requestDaemon = vi.fn(async () => {
      throw new Error("ENOENT daemon.sock");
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

    // Within 30s TTL: cached
    nowMs += 15_000;
    const cached = await bridge.getSummary();
    expect(cached.cached).toBe(true);
    expect(scanCount).toBe(1);

    // Force refresh bypasses TTL
    const refreshed = await bridge.getSummary({ forceRefresh: true });
    expect(refreshed.cached).toBe(false);
    expect(scanCount).toBe(2);

    // Cleanup with both desktop + daemon category cleans desktop and reports daemon skipped
    const cleanup = await bridge.cleanup({
      categories: ["preview_caches", "runtime_homes_idle"],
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
      cleanupHandler({ categories: ["preview_caches"], path: "/tmp" }),
    ).toThrow();
    expect(() => openFolderHandler({ target: "/etc/passwd" })).toThrow();

    const opened = await openFolderHandler({ target: "userWorkspace" });
    expect(opened).toEqual({ ok: true, path: workspaceDir });
    expect(openPath).toHaveBeenCalledWith(workspaceDir);
  });
});
