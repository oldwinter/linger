import {
  access,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resolveOapiCodegenToolsDir } from "../contracts/codegen/contracts.ts";
import {
  pruneOrphanedGoBuildTmpDirs,
  pruneShardedGoCache,
  runPruneGoCache,
} from "./prune-go-cache.mjs";

const temporaryRoots: string[] = [];

async function makeTempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryRoots.push(root);
  return root;
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function writeCacheEntry(
  cacheDir: string,
  shard: string,
  suffix: "a" | "d",
  idDigit: string,
  sizeBytes: number,
  mtimeMs: number,
): Promise<string> {
  const dir = path.join(cacheDir, shard);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${idDigit.repeat(64)}-${suffix}`);
  await writeFile(file, Buffer.alloc(sizeBytes, 0x41));
  const when = new Date(mtimeMs);
  await utimes(file, when, when);
  return file;
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("prune-go-cache", () => {
  it("evicts oldest Go cache entries down to targetRatio while protecting recent entries and metadata", async () => {
    const root = await makeTempRoot("prune-go-cache-");
    const cacheDir = path.join(root, "go-build");
    const nowMs = 1_800_000_000_000;
    const min = 60 * 1000;

    await mkdir(cacheDir, { recursive: true });
    const readme = path.join(cacheDir, "README");
    const trimFile = path.join(cacheDir, "trim.txt");
    await writeFile(readme, "go cache");
    await writeFile(trimFile, "1800000000");

    // 4 files of 1000 bytes each = 4000 bytes total.
    // maxBytes = 2500, targetRatio = 0.75 => targetBytes = 1875.
    // Oldest (60m, 40m, 30m) are eligible; newest (5m) is protected by 15m minAge.
    const oldestD = await writeCacheEntry(
      cacheDir,
      "0a",
      "d",
      "1",
      1000,
      nowMs - 60 * min,
    );
    const secondD = await writeCacheEntry(
      cacheDir,
      "0b",
      "d",
      "2",
      1000,
      nowMs - 40 * min,
    );
    const thirdD = await writeCacheEntry(
      cacheDir,
      "0c",
      "d",
      "3",
      1000,
      nowMs - 30 * min,
    );
    const hotD = await writeCacheEntry(
      cacheDir,
      "0d",
      "d",
      "4",
      1000,
      nowMs - 5 * min,
    );

    const dry = await pruneShardedGoCache(cacheDir, {
      maxBytes: 2500,
      targetRatio: 0.75,
      minAgeMs: 15 * min,
      dryRun: true,
      nowMs,
    });
    expect(dry.deletedFiles).toBe(3);
    expect(dry.freedBytes).toBe(3000);
    expect(await exists(oldestD)).toBe(true);

    const result = await pruneShardedGoCache(cacheDir, {
      maxBytes: 2500,
      targetRatio: 0.75,
      minAgeMs: 15 * min,
      dryRun: false,
      nowMs,
    });
    expect(result.beforeBytes).toBe(4000);
    expect(result.deletedFiles).toBe(3);
    expect(result.freedBytes).toBe(3000);
    expect(result.afterBytes).toBe(1000);
    expect(result.protectedRecentBytes).toBe(1000);
    expect(await exists(oldestD)).toBe(false);
    expect(await exists(secondD)).toBe(false);
    expect(await exists(thirdD)).toBe(false);
    expect(await exists(hotD)).toBe(true);
    expect(await exists(readme)).toBe(true);
    expect(await exists(trimFile)).toBe(true);
  });

  it("does not evict recently touched entries even when cache exceeds maxBytes", async () => {
    const root = await makeTempRoot("prune-go-cache-hot-");
    const cacheDir = path.join(root, "go-build");
    const nowMs = 1_800_000_000_000;
    const hot = await writeCacheEntry(
      cacheDir,
      "aa",
      "d",
      "a",
      5000,
      nowMs - 2 * 60 * 1000,
    );

    const result = await pruneShardedGoCache(cacheDir, {
      maxBytes: 1000,
      targetRatio: 0.5,
      minAgeMs: 15 * 60 * 1000,
      nowMs,
    });
    expect(result.deletedFiles).toBe(0);
    expect(result.freedBytes).toBe(0);
    expect(result.protectedRecentBytes).toBe(5000);
    expect(await exists(hot)).toBe(true);
  });

  it("removes stale go-build* temp dirs while preserving active ones, unrelated dirs, and symlinks", async () => {
    const root = await makeTempRoot("prune-go-tmp-");
    const nowMs = 1_800_000_000_000;
    const oldDate = new Date(nowMs - 120 * 60 * 1000);
    const freshDate = new Date(nowMs - 5 * 60 * 1000);

    const staleDir = path.join(root, "go-build12345");
    const staleInner = path.join(staleDir, "b001");
    const staleFile = path.join(staleInner, "pkg.a");
    await mkdir(staleInner, { recursive: true });
    await writeFile(staleFile, Buffer.alloc(4096, 0x42));
    await utimes(staleFile, oldDate, oldDate);
    await utimes(staleInner, oldDate, oldDate);
    await utimes(staleDir, oldDate, oldDate);

    // Parent dir is old, but an inner test binary was touched 5 minutes ago -> keep!
    const activeDir = path.join(root, "go-build67890");
    const activeInner = path.join(activeDir, "b001");
    const activeFile = path.join(activeInner, "unit.test");
    await mkdir(activeInner, { recursive: true });
    await writeFile(activeFile, Buffer.alloc(2048, 0x43));
    await utimes(activeFile, freshDate, freshDate);
    await utimes(activeDir, oldDate, oldDate);

    const unrelatedDir = path.join(root, "go-build-named");
    await mkdir(unrelatedDir, { recursive: true });
    await utimes(unrelatedDir, oldDate, oldDate);

    const linkTarget = path.join(root, "outside");
    await mkdir(linkTarget, { recursive: true });
    const linkDir = path.join(root, "go-build99999");
    await symlink(linkTarget, linkDir);

    const result = await pruneOrphanedGoBuildTmpDirs([root], {
      maxAgeMs: 60 * 60 * 1000,
      nowMs,
    });
    expect(result.removedDirs).toEqual([staleDir]);
    expect(result.freedBytes).toBe(4096);
    expect(await exists(staleDir)).toBe(false);
    expect(await exists(activeDir)).toBe(true);
    expect(await exists(unrelatedDir)).toBe(true);
    expect(await exists(linkDir)).toBe(true);
    expect(await exists(linkTarget)).toBe(true);
  });

  it("throttles --auto runs via stamp, skips on CI, and respects active locks", async () => {
    const root = await makeTempRoot("prune-go-auto-");
    const stateDir = path.join(root, "state");
    const cacheDir = path.join(root, "go-build");
    const nowMs = 1_800_000_000_000;
    await writeCacheEntry(
      cacheDir,
      "ff",
      "d",
      "f",
      2 * 1024 * 1024,
      nowMs - 60 * 60 * 1000,
    );

    const ciSkipped = await runPruneGoCache({
      auto: true,
      env: { CI: "true" },
      stateDir,
      goCacheDir: cacheDir,
      lintCacheDir: "",
      pruneTmp: false,
      nowMs,
    });
    expect(ciSkipped.skipped).toBe("ci");

    const first = await runPruneGoCache({
      auto: true,
      env: { CI: "false" },
      stateDir,
      goCacheDir: cacheDir,
      lintCacheDir: "",
      pruneTmp: false,
      maxMb: 1,
      minAgeMinutes: 15,
      intervalMinutes: 15,
      nowMs,
    });
    expect(first.skipped).toBeNull();
    expect(first.totalFreedBytes).toBe(2 * 1024 * 1024);

    const throttled = await runPruneGoCache({
      auto: true,
      env: { CI: "false" },
      stateDir,
      goCacheDir: cacheDir,
      lintCacheDir: "",
      pruneTmp: false,
      maxMb: 1,
      intervalMinutes: 15,
      nowMs: nowMs + 5 * 60 * 1000,
    });
    expect(throttled.skipped).toBe("interval");

    // Simulate a concurrent worktree holding a fresh lock after interval elapsed.
    const lockPath = path.join(stateDir, "go-cache-prune.lock");
    await writeFile(lockPath, "99999\n");
    const lockDate = new Date(nowMs + 20 * 60 * 1000);
    await utimes(lockPath, lockDate, lockDate);
    const locked = await runPruneGoCache({
      auto: true,
      env: { CI: "false" },
      stateDir,
      goCacheDir: cacheDir,
      lintCacheDir: "",
      pruneTmp: false,
      intervalMinutes: 15,
      nowMs: nowMs + 21 * 60 * 1000,
    });
    expect(locked.skipped).toBe("locked");
  });

  it("shares the oapi-codegen tools directory across local worktrees and isolates it in CI", () => {
    const repoRoot = "/tmp/fake-linger-worktree";
    expect(resolveOapiCodegenToolsDir({ CI: "true" }, repoRoot)).toBe(
      path.join(repoRoot, ".cache", "contracts-tools"),
    );
    expect(
      resolveOapiCodegenToolsDir(
        { CI: "false", XDG_CACHE_HOME: "/tmp/xdg-cache" },
        repoRoot,
      ),
    ).toBe(path.join("/tmp/xdg-cache", "linger", "teamhub-tools"));
    expect(
      resolveOapiCodegenToolsDir(
        { CI: "false", HOME: "/tmp/user-home" },
        repoRoot,
      ),
    ).toBe(path.join("/tmp/user-home", ".cache", "linger", "teamhub-tools"));
  });
});
