import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  UnsafeDirectoryError,
  withDirectoryLock,
} from "../../src/memory/filesystem-lock.js";
import {
  markMemoryChanged,
  MEMORY_REVISION_FILE,
  safeRegularFileExists,
  writeAtomicJsonFile,
} from "../../src/memory/fs-utils.js";
import { symlinkDirectory, trySymlinkFile } from "./symlink-directory.js";

async function listTmpEntries(dir: string): Promise<string[]> {
  return (await fs.readdir(dir).catch(() => [])).filter((name) =>
    name.endsWith(".tmp"),
  );
}

async function withPlatform<T>(
  platform: NodeJS.Platform,
  run: () => Promise<T>,
): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", {
    value: platform,
    configurable: true,
  });
  try {
    return await run();
  } finally {
    if (descriptor) {
      Object.defineProperty(process, "platform", descriptor);
    }
  }
}

describe("Memory R2 atomic temp-file and lock hardening (#2982)", () => {
  let memoryRoot: string;
  let outsideDir: string;

  beforeEach(async () => {
    memoryRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "memory-r2-lock-root-"),
    );
    outsideDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "memory-r2-lock-outside-"),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(memoryRoot, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  });

  describe("[P2-1] Temp-file immediate fstat and per-retry identity/nlink re-verification", () => {
    it("fails closed on immediate post-open temp fstat (nlink !== 1n or non-file) before writing/syncing, with zero FD or .tmp leaks", async () => {
      const target = path.join(memoryRoot, "temp-fstat.json");
      const realOpen = fs.open.bind(fs);

      for (const anomaly of ["hardlink", "nonfile"] as const) {
        const writeSpy = vi.fn();
        const syncSpy = vi.fn();
        const closeSpy = vi.fn();
        const openSpy = vi
          .spyOn(fs, "open")
          .mockImplementation(async (candidate, flags, mode) => {
            const handle = await realOpen(candidate, flags, mode);
            if (typeof candidate === "string" && candidate.endsWith(".tmp")) {
              const realStat = handle.stat.bind(handle);
              const realWriteFile = handle.writeFile.bind(handle);
              const realSync = handle.sync.bind(handle);
              const realClose = handle.close.bind(handle);
              handle.stat = (async (opts?: { bigint?: boolean }) => {
                const st = await realStat(opts as never);
                if (typeof st.nlink === "bigint") {
                  return Object.assign(
                    Object.create(Object.getPrototypeOf(st)),
                    st,
                    anomaly === "hardlink"
                      ? { nlink: 2n }
                      : { isFile: () => false },
                  );
                }
                return st;
              }) as typeof handle.stat;
              handle.writeFile = async (...args) => {
                writeSpy();
                return realWriteFile(...args);
              };
              handle.sync = async () => {
                syncSpy();
                return realSync();
              };
              handle.close = async () => {
                closeSpy();
                return realClose();
              };
            }
            return handle;
          });
        try {
          await expect(
            writeAtomicJsonFile(target, { ok: true }, memoryRoot),
          ).rejects.toBeInstanceOf(UnsafeDirectoryError);
          expect(writeSpy).not.toHaveBeenCalled();
          expect(syncSpy).not.toHaveBeenCalled();
          expect(closeSpy).toHaveBeenCalledOnce();
          expect(await listTmpEntries(memoryRoot)).toEqual([]);
        } finally {
          openSpy.mockRestore();
        }
      }
    });

    it("re-verifies both temp file (identity + nlink === 1n) and destination on every Windows retry iteration", async () => {
      const outsideSecret = path.join(outsideDir, "retry-victim.json");
      await fs.writeFile(outsideSecret, '{"victim":true}\n', "utf8");
      const realRename = fs.rename.bind(fs);

      await withPlatform("win32", async () => {
        // 1. Destination swapped to hardlink during transient EBUSY retry -> fails closed before 2nd rename.
        const destRaceTarget = path.join(memoryRoot, "dest-retry-race.json");
        let renameCalls1 = 0;
        const renameSpy1 = vi
          .spyOn(fs, "rename")
          .mockImplementation(async (from, to) => {
            if (path.basename(String(to)) !== "dest-retry-race.json") {
              return realRename(from, to);
            }
            renameCalls1 += 1;
            if (renameCalls1 === 1) {
              await fs.link(outsideSecret, destRaceTarget);
            }
            throw Object.assign(new Error("busy"), { code: "EBUSY" });
          });
        try {
          await expect(
            writeAtomicJsonFile(destRaceTarget, { bad: 1 }, memoryRoot),
          ).rejects.toBeInstanceOf(UnsafeDirectoryError);
          expect(renameCalls1).toBe(1);
        } finally {
          renameSpy1.mockRestore();
        }
        expect(await fs.readFile(outsideSecret, "utf8")).toBe(
          '{"victim":true}\n',
        );
        expect(await listTmpEntries(memoryRoot)).toEqual([]);

        // 2. Temp file hardlinked during transient EPERM retry -> fails closed before 2nd rename.
        const tempLinkTarget = path.join(memoryRoot, "temp-link-race.json");
        const tempExtraLink = path.join(outsideDir, "stolen-temp-link.tmp");
        let renameCalls2 = 0;
        const renameSpy2 = vi
          .spyOn(fs, "rename")
          .mockImplementation(async (from, to) => {
            if (path.basename(String(to)) !== "temp-link-race.json") {
              return realRename(from, to);
            }
            renameCalls2 += 1;
            if (renameCalls2 === 1) {
              await fs.link(String(from), tempExtraLink);
            }
            throw Object.assign(new Error("perm"), { code: "EPERM" });
          });
        try {
          await expect(
            writeAtomicJsonFile(tempLinkTarget, { bad: 2 }, memoryRoot),
          ).rejects.toBeInstanceOf(UnsafeDirectoryError);
          expect(renameCalls2).toBe(1);
        } finally {
          renameSpy2.mockRestore();
        }
        expect(await listTmpEntries(memoryRoot)).toEqual([]);

        // 3. Temp file inode swapped during transient EACCES retry -> fails closed before 2nd rename
        // and identity-checked cleanup refuses to unlink the foreign swapped inode.
        // Pre-create the replacement file before the temp file exists so atomic rename
        // guarantees a strictly distinct inode (avoiding Linux ext4/tmpfs unlink-then-create reuse).
        const tempSwapTarget = path.join(memoryRoot, "temp-swap-race.json");
        const swapReplacement = path.join(memoryRoot, "swap-replacement.json");
        await fs.writeFile(swapReplacement, '{"swapped":true}\n', "utf8");
        let renameCalls3 = 0;
        let swappedTmpPath: string | undefined;
        let originalTmpIno: bigint | undefined;
        let swappedTmpIno: bigint | undefined;
        const renameSpy3 = vi
          .spyOn(fs, "rename")
          .mockImplementation(async (from, to) => {
            if (path.basename(String(to)) !== "temp-swap-race.json") {
              return realRename(from, to);
            }
            renameCalls3 += 1;
            if (renameCalls3 === 1) {
              const tmpPath = String(from);
              swappedTmpPath = tmpPath;
              originalTmpIno = (await fs.lstat(tmpPath, { bigint: true })).ino;
              await realRename(swapReplacement, tmpPath);
              swappedTmpIno = (await fs.lstat(tmpPath, { bigint: true })).ino;
            }
            throw Object.assign(new Error("access"), { code: "EACCES" });
          });
        try {
          await expect(
            writeAtomicJsonFile(tempSwapTarget, { bad: 3 }, memoryRoot),
          ).rejects.toBeInstanceOf(UnsafeDirectoryError);
          expect(renameCalls3).toBe(1);
        } finally {
          renameSpy3.mockRestore();
        }
        expect(swappedTmpPath).toBeDefined();
        expect(originalTmpIno).toBeDefined();
        expect(swappedTmpIno).toBeDefined();
        expect(swappedTmpIno).not.toBe(originalTmpIno);
        expect(await fs.readFile(swappedTmpPath!, "utf8")).toBe(
          '{"swapped":true}\n',
        );
        await fs.unlink(swappedTmpPath!);
        expect(await listTmpEntries(memoryRoot)).toEqual([]);

        // 4. markMemoryChanged also re-verifies on retry and recovers on clean transient EBUSY.
        let revCalls = 0;
        const revSpy = vi
          .spyOn(fs, "rename")
          .mockImplementation(async (from, to) => {
            if (path.basename(String(to)) !== MEMORY_REVISION_FILE) {
              return realRename(from, to);
            }
            revCalls += 1;
            if (revCalls === 1) {
              throw Object.assign(new Error("transient"), { code: "EBUSY" });
            }
            return realRename(from, to);
          });
        try {
          await markMemoryChanged(memoryRoot, "agentA");
          expect(revCalls).toBe(2);
          expect(
            await safeRegularFileExists(
              path.join(memoryRoot, "agentA", MEMORY_REVISION_FILE),
              { rootDir: memoryRoot },
            ),
          ).toBe(true);
          expect(await listTmpEntries(path.join(memoryRoot, "agentA"))).toEqual(
            [],
          );
        } finally {
          revSpy.mockRestore();
        }
      });
    });
  });

  describe("[P2-2] Immediate fail-closed on non-directory/symlink .lock entries vs genuine contention", () => {
    it("fails closed immediately with zero retries on pre-planted regular, hardlinked, and symlinked .lock entries", async (ctx) => {
      const targetDir = path.join(memoryRoot, "locked-workspace");
      await fs.mkdir(targetDir, { recursive: true });
      const lockPath = `${targetDir}.lock`;
      const outsideSecret = path.join(outsideDir, "lock-secret.txt");
      await fs.writeFile(outsideSecret, "LOCK_SECRET\n", "utf8");

      const lockSpy = vi.spyOn(lockfile, "lock");

      // 1. Pre-planted regular file at .lock.
      await fs.writeFile(lockPath, "planted-file\n", "utf8");
      const t0 = performance.now();
      await expect(
        withDirectoryLock(targetDir, async () => "never"),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      expect(performance.now() - t0).toBeLessThan(500);
      expect(lockSpy).not.toHaveBeenCalled();
      expect(await fs.readFile(lockPath, "utf8")).toBe("planted-file\n");
      await fs.unlink(lockPath);

      // 2. Pre-planted hardlinked regular file at .lock.
      await fs.link(outsideSecret, lockPath);
      const t1 = performance.now();
      await expect(
        withDirectoryLock(targetDir, async () => "never"),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      expect(performance.now() - t1).toBeLessThan(500);
      expect(lockSpy).not.toHaveBeenCalled();
      expect(await fs.readFile(outsideSecret, "utf8")).toBe("LOCK_SECRET\n");
      await fs.unlink(lockPath);

      // 3. Pre-planted symlink to directory at .lock.
      const outsideLockDir = path.join(outsideDir, "outside-lock-dir");
      await fs.mkdir(outsideLockDir, { recursive: true });
      if (await symlinkDirectory(outsideLockDir, lockPath, ctx)) {
        const t2 = performance.now();
        await expect(
          withDirectoryLock(targetDir, async () => "never"),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        expect(performance.now() - t2).toBeLessThan(500);
        expect(lockSpy).not.toHaveBeenCalled();
        expect((await fs.lstat(lockPath)).isSymbolicLink()).toBe(true);
        await fs.unlink(lockPath);
      }

      // 4. Pre-planted dangling symlink at .lock.
      if (
        await trySymlinkFile(path.join(outsideDir, "nonexistent"), lockPath)
      ) {
        const t3 = performance.now();
        await expect(
          withDirectoryLock(targetDir, async () => "never"),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        expect(performance.now() - t3).toBeLessThan(500);
        expect(lockSpy).not.toHaveBeenCalled();
        expect((await fs.lstat(lockPath)).isSymbolicLink()).toBe(true);
        await fs.unlink(lockPath);
      }
    });

    it("fails closed immediately with zero retries if a non-directory .lock is planted mid-race", async () => {
      const targetDir = path.join(memoryRoot, "mid-race-lock");
      await fs.mkdir(targetDir, { recursive: true });
      const canonicalTarget = await fs.realpath(targetDir);
      const lockPath = `${canonicalTarget}.lock`;

      // 1. Regular file planted right before lockfile.lock executes mkdir.
      const realLock = lockfile.lock.bind(lockfile);
      let lockCalls = 0;
      const lockSpy = vi
        .spyOn(lockfile, "lock")
        .mockImplementation(async (file, opts) => {
          lockCalls += 1;
          await fs.writeFile(lockPath, "mid-race-file\n", "utf8");
          return realLock(file, opts);
        });
      const t0 = performance.now();
      try {
        await expect(
          withDirectoryLock(targetDir, async () => "never"),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      } finally {
        lockSpy.mockRestore();
      }
      expect(performance.now() - t0).toBeLessThan(500);
      expect(lockCalls).toBe(1);
      expect(await fs.readFile(lockPath, "utf8")).toBe("mid-race-file\n");
      await fs.unlink(lockPath);

      // 2. Genuine directory lock replaced by a regular file after ELOCKED fails closed immediately without sleeping.
      await fs.mkdir(lockPath);
      let replacedCalls = 0;
      const replaceSpy = vi
        .spyOn(lockfile, "lock")
        .mockImplementation(async (file, opts) => {
          replacedCalls += 1;
          try {
            return await realLock(file, opts);
          } catch (error) {
            await fs.rmdir(lockPath);
            await fs.writeFile(lockPath, "swapped-after-elocked\n", "utf8");
            throw error;
          }
        });
      const t2 = performance.now();
      try {
        await expect(
          withDirectoryLock(targetDir, async () => "never"),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      } finally {
        replaceSpy.mockRestore();
      }
      expect(performance.now() - t2).toBeLessThan(500);
      expect(replacedCalls).toBe(1);
      await fs.unlink(lockPath);
    });

    it("fails closed immediately with zero retries if a dangling symlink .lock is planted mid-race", async (ctx) => {
      const targetDir = path.join(memoryRoot, "mid-race-symlink-lock");
      await fs.mkdir(targetDir, { recursive: true });
      const canonicalTarget = await fs.realpath(targetDir);
      const lockPath = `${canonicalTarget}.lock`;

      // Probe file-symlink privileges so unprivileged Windows skips gracefully.
      const probePath = path.join(memoryRoot, "symlink-probe");
      if (
        !(await trySymlinkFile(
          path.join(outsideDir, "probe-target"),
          probePath,
        ))
      ) {
        ctx.skip();
        return;
      }
      await fs.unlink(probePath);

      const realLock = lockfile.lock.bind(lockfile);
      let symLockCalls = 0;
      const symLockSpy = vi
        .spyOn(lockfile, "lock")
        .mockImplementation(async (file, opts) => {
          symLockCalls += 1;
          const created = await trySymlinkFile(
            path.join(outsideDir, "dangling-target"),
            lockPath,
          );
          if (!created) {
            throw Object.assign(new Error("symlink privilege unavailable"), {
              code: "EPERM",
            });
          }
          return realLock(file, opts);
        });
      const t1 = performance.now();
      try {
        await expect(
          withDirectoryLock(targetDir, async () => "never"),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      } finally {
        symLockSpy.mockRestore();
      }
      expect(performance.now() - t1).toBeLessThan(500);
      expect(symLockCalls).toBe(1);
      await fs.unlink(lockPath);
    });

    it("retries genuine directory lock contention and succeeds once released", async () => {
      const targetDir = path.join(memoryRoot, "contended-lock");
      await fs.mkdir(targetDir, { recursive: true });
      const canonicalTarget = await fs.realpath(targetDir);
      const lockPath = `${canonicalTarget}.lock`;
      await fs.mkdir(lockPath);

      const lockSpy = vi.spyOn(lockfile, "lock");
      const releaseTimer = setTimeout(() => {
        void fs.rmdir(lockPath).catch(() => undefined);
      }, 150);
      try {
        await expect(
          withDirectoryLock(targetDir, async () => "acquired-after-contention"),
        ).resolves.toBe("acquired-after-contention");
        expect(lockSpy).toHaveBeenCalledTimes(2);
      } finally {
        clearTimeout(releaseTimer);
      }
      await expect(fs.lstat(lockPath)).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  });
});
