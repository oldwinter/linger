import type { BigIntStats, Stats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canonicalRealDirectory,
  canonicalRealFile,
  UnsafeDirectoryError,
} from "../../src/memory/filesystem-lock.js";
import {
  readJsonFile,
  readRecoverableJsonFile,
  safeRegularFileExists,
  TempCleanupError,
  writeAtomicJsonFile,
  writeAtomicTextFile,
} from "../../src/memory/fs-utils.js";
import { symlinkDirectory } from "./symlink-directory.js";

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

function cloneStatWithIdentity<T extends Stats | BigIntStats>(
  stat: T,
  dev: bigint,
  ino: bigint,
): T {
  return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
    dev,
    ino,
  }) as T;
}

describe("Memory R4 regressions for Codex R3 P2 findings (#2982)", () => {
  let root: string;
  let outsideDir: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "memory-r4-root-"));
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "memory-r4-outside-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  });

  describe("[P2-1] Unusable (dev, ino) identities fail closed consistently in verifyCanonicalEntry", () => {
    it.each([
      { label: "(0n, 100n)", dev: 0n, ino: 100n },
      { label: "(0n, 0n)", dev: 0n, ino: 0n },
      { label: "(1n, 0n)", dev: 1n, ino: 0n },
    ])(
      "rejects $label consistently across canonicalRealFile, canonicalRealDirectory, and safeRegularFileExists",
      async ({ dev, ino }) => {
        const subDir = path.join(root, "sub");
        await fs.mkdir(subDir, { recursive: true });
        const target = path.join(subDir, "entry.json");
        await fs.writeFile(target, '{"ok":true}\n', "utf8");
        const canonicalSub = await fs.realpath(subDir);
        const realLstat = fs.lstat.bind(fs);

        const fileSpy = vi
          .spyOn(fs, "lstat")
          .mockImplementation(async (candidate, options) => {
            const stat = await realLstat(candidate, options as never);
            if (
              typeof candidate === "string" &&
              path.basename(candidate) === "entry.json" &&
              typeof stat.dev === "bigint"
            ) {
              return cloneStatWithIdentity(stat, dev, ino);
            }
            return stat;
          });
        try {
          await expect(
            canonicalRealFile(target, "Unsafe Memory file path", canonicalSub),
          ).rejects.toBeInstanceOf(UnsafeDirectoryError);
          await expect(
            safeRegularFileExists(target, { rootDir: root }),
          ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        } finally {
          fileSpy.mockRestore();
        }

        const dirSpy = vi
          .spyOn(fs, "lstat")
          .mockImplementation(async (candidate, options) => {
            const stat = await realLstat(candidate, options as never);
            if (
              typeof candidate === "string" &&
              path.basename(candidate) === "sub" &&
              typeof stat.dev === "bigint"
            ) {
              return cloneStatWithIdentity(stat, dev, ino);
            }
            return stat;
          });
        try {
          await expect(
            canonicalRealDirectory(subDir, "Unsafe Memory directory"),
          ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        } finally {
          dirSpy.mockRestore();
        }
      },
    );

    it("fails closed on attempt 1 when opened handle fstat reports unusable identity after valid lstat", async () => {
      const target = path.join(root, "open-dev0.json");
      await fs.writeFile(target, '{"ok":true}\n', "utf8");
      const realOpen = fs.open.bind(fs);
      let openCount = 0;
      const openSpy = vi
        .spyOn(fs, "open")
        .mockImplementation(async (candidate, flags, mode) => {
          const handle = await realOpen(candidate, flags, mode);
          if (
            typeof candidate === "string" &&
            path.basename(candidate) === "open-dev0.json"
          ) {
            openCount += 1;
            const realStat = handle.stat.bind(handle);
            handle.stat = (async (opts?: { bigint?: boolean }) => {
              const st = await realStat(opts as never);
              if (typeof st.dev === "bigint") {
                return cloneStatWithIdentity(st, 0n, 200n);
              }
              return st;
            }) as typeof handle.stat;
          }
          return handle;
        });
      try {
        await expect(
          readJsonFile(target, { rootDir: root }),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        expect(openCount).toBe(1);
      } finally {
        openSpy.mockRestore();
      }
    });
  });

  describe("[P2-3] Destination parent revalidation runs on every standalone atomic write retry", () => {
    it("revalidates destination parent on attempts 1, 2, and 3 across 2x EBUSY retries in standalone writeAtomicTextFile", async () => {
      const destDir = path.join(root, "standalone-parent");
      await fs.mkdir(destDir, { recursive: true });
      const target = path.join(destDir, "note.md");
      const canonicalDestDir = await fs.realpath(destDir);
      const realLstat = fs.lstat.bind(fs);
      const realRename = fs.rename.bind(fs);

      let parentChecksDuringRename = 0;
      let renamePhaseStarted = false;
      let renameAttempts = 0;
      const checksSeenBeforeAttempt: number[] = [];

      const lstatSpy = vi
        .spyOn(fs, "lstat")
        .mockImplementation(async (candidate, options) => {
          if (
            renamePhaseStarted &&
            typeof candidate === "string" &&
            (path.resolve(candidate) === path.resolve(destDir) ||
              path.resolve(candidate) === path.resolve(canonicalDestDir))
          ) {
            parentChecksDuringRename += 1;
          }
          return realLstat(candidate, options as never);
        });
      const realOpen = fs.open.bind(fs);
      const openSpy = vi
        .spyOn(fs, "open")
        .mockImplementation(async (candidate, flags, mode) => {
          const handle = await realOpen(candidate, flags, mode);
          if (typeof candidate === "string" && candidate.endsWith(".tmp")) {
            renamePhaseStarted = true;
          }
          return handle;
        });
      const renameSpy = vi
        .spyOn(fs, "rename")
        .mockImplementation(async (from, to) => {
          if (path.basename(String(to)) !== "note.md") {
            return realRename(from, to);
          }
          renameAttempts += 1;
          checksSeenBeforeAttempt.push(parentChecksDuringRename);
          if (renameAttempts <= 2) {
            throw Object.assign(new Error("transient busy"), { code: "EBUSY" });
          }
          return realRename(from, to);
        });

      try {
        await withPlatform("win32", async () => {
          await writeAtomicTextFile(target, "retried content\n");
        });
        expect(renameAttempts).toBe(3);
        expect(checksSeenBeforeAttempt).toHaveLength(3);
        expect(checksSeenBeforeAttempt[0]!).toBeGreaterThanOrEqual(1);
        expect(checksSeenBeforeAttempt[1]!).toBeGreaterThan(
          checksSeenBeforeAttempt[0]!,
        );
        expect(checksSeenBeforeAttempt[2]!).toBeGreaterThan(
          checksSeenBeforeAttempt[1]!,
        );
        expect(await fs.readFile(target, "utf8")).toBe("retried content\n");
      } finally {
        renameSpy.mockRestore();
        openSpy.mockRestore();
        lstatSpy.mockRestore();
      }
    });

    it("fails closed before attempt 2 when standalone writeAtomicTextFile destination parent is swapped to a symlink after EBUSY", async (ctx) => {
      const probe = path.join(root, "dir-link-probe");
      if (!(await symlinkDirectory(outsideDir, probe, ctx))) return;
      await fs.rm(probe, { recursive: true, force: true });

      const destDir = path.join(root, "swap-parent");
      await fs.mkdir(destDir, { recursive: true });
      const target = path.join(destDir, "note.md");
      const stagingDir = path.join(root, "staging");
      await fs.mkdir(stagingDir, { recursive: true });
      const realRename = fs.rename.bind(fs);
      let renameAttempts = 0;

      const renameSpy = vi
        .spyOn(fs, "rename")
        .mockImplementation(async (from, to) => {
          if (path.basename(String(to)) !== "note.md") {
            return realRename(from, to);
          }
          renameAttempts += 1;
          if (renameAttempts === 1) {
            await fs.rm(destDir, { recursive: true, force: true });
            await symlinkDirectory(outsideDir, destDir, ctx);
            throw Object.assign(new Error("transient busy"), { code: "EBUSY" });
          }
          return realRename(from, to);
        });

      try {
        await withPlatform("win32", async () => {
          await expect(
            writeAtomicTextFile(target, "must not escape\n", { stagingDir }),
          ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        });
        expect(renameAttempts).toBe(1);
        expect(await fs.readdir(outsideDir)).toEqual([]);
      } finally {
        renameSpy.mockRestore();
      }
    });

    it("fails closed before attempt 2 when writeAtomicJsonFile destination parent within rootDir is swapped to a symlink after EBUSY", async (ctx) => {
      const probe = path.join(root, "dir-link-probe");
      if (!(await symlinkDirectory(outsideDir, probe, ctx))) return;
      await fs.rm(probe, { recursive: true, force: true });

      const destDir = path.join(root, "json-parent");
      await fs.mkdir(destDir, { recursive: true });
      const target = path.join(destDir, "state.json");
      const realRename = fs.rename.bind(fs);
      let renameAttempts = 0;

      const renameSpy = vi
        .spyOn(fs, "rename")
        .mockImplementation(async (from, to) => {
          if (path.basename(String(to)) !== "state.json") {
            return realRename(from, to);
          }
          renameAttempts += 1;
          if (renameAttempts === 1) {
            await fs.rm(destDir, { recursive: true, force: true });
            await symlinkDirectory(outsideDir, destDir, ctx);
            throw Object.assign(new Error("transient busy"), { code: "EBUSY" });
          }
          return realRename(from, to);
        });

      try {
        await withPlatform("win32", async () => {
          await expect(
            writeAtomicJsonFile(target, { escaped: true }, root),
          ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        });
        expect(renameAttempts).toBe(1);
        expect(await fs.readdir(outsideDir)).toEqual([]);
      } finally {
        renameSpy.mockRestore();
      }
    });
  });

  describe("[P2-4] TempCleanupError is never swallowed when both write/sync and cleanup fail", () => {
    it("surfaces TempCleanupError with primary EIO cause when writeTempFileSynced sync fails and all 5 unlink retries return EBUSY", async () => {
      const target = path.join(root, "sync-fail.txt");
      const realOpen = fs.open.bind(fs);
      const realUnlink = fs.unlink.bind(fs);
      const syncEio = Object.assign(new Error("simulated sync EIO"), {
        code: "EIO",
      });
      let unlinkAttempts = 0;

      const openSpy = vi
        .spyOn(fs, "open")
        .mockImplementation(async (candidate, flags, mode) => {
          const handle = await realOpen(candidate, flags, mode);
          if (typeof candidate === "string" && candidate.endsWith(".tmp")) {
            vi.spyOn(handle, "sync").mockRejectedValue(syncEio);
          }
          return handle;
        });
      const unlinkSpy = vi
        .spyOn(fs, "unlink")
        .mockImplementation(async (candidate) => {
          if (typeof candidate === "string" && candidate.endsWith(".tmp")) {
            unlinkAttempts += 1;
            throw Object.assign(new Error("permanently busy"), {
              code: "EBUSY",
            });
          }
          return realUnlink(candidate);
        });

      try {
        let caught: unknown;
        try {
          await writeAtomicTextFile(target, "payload\n", { rootDir: root });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(TempCleanupError);
        const cleanupErr = caught as TempCleanupError;
        expect(cleanupErr.code).toBe("EBUSY");
        expect(cleanupErr.cause).toBe(syncEio);
        expect(cleanupErr.primaryError).toBe(syncEio);
        expect(cleanupErr.cleanupError).toBeInstanceOf(TempCleanupError);
        expect(unlinkAttempts).toBe(5);
      } finally {
        unlinkSpy.mockRestore();
        openSpy.mockRestore();
      }
    });

    it("surfaces TempCleanupError with primary EIO cause in preserveCorruptSnapshot instead of swallowing into corrupt status", async () => {
      const target = path.join(root, "corrupt-sync-fail.json");
      await fs.writeFile(target, "{not valid json", "utf8");
      const realOpen = fs.open.bind(fs);
      const realUnlink = fs.unlink.bind(fs);
      const syncEio = Object.assign(new Error("simulated snapshot sync EIO"), {
        code: "EIO",
      });
      let unlinkAttempts = 0;

      const openSpy = vi
        .spyOn(fs, "open")
        .mockImplementation(async (candidate, flags, mode) => {
          const handle = await realOpen(candidate, flags, mode);
          if (typeof candidate === "string" && candidate.endsWith(".tmp")) {
            vi.spyOn(handle, "sync").mockRejectedValue(syncEio);
          }
          return handle;
        });
      const unlinkSpy = vi
        .spyOn(fs, "unlink")
        .mockImplementation(async (candidate) => {
          if (typeof candidate === "string" && candidate.endsWith(".tmp")) {
            unlinkAttempts += 1;
            throw Object.assign(new Error("permanently busy"), {
              code: "EBUSY",
            });
          }
          return realUnlink(candidate);
        });

      try {
        let caught: unknown;
        try {
          await readRecoverableJsonFile(target, () => undefined, {
            rootDir: root,
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(TempCleanupError);
        const cleanupErr = caught as TempCleanupError;
        expect(cleanupErr.code).toBe("EBUSY");
        expect(cleanupErr.cause).toBe(syncEio);
        expect(cleanupErr.primaryError).toBe(syncEio);
        expect(cleanupErr.cleanupError).toBeInstanceOf(TempCleanupError);
        expect(unlinkAttempts).toBe(5);
      } finally {
        unlinkSpy.mockRestore();
        openSpy.mockRestore();
      }
    });

    it("surfaces TempCleanupError with primary EIO cause when atomic rename fails and all 5 unlink retries return EBUSY", async () => {
      const target = path.join(root, "rename-fail.txt");
      const realUnlink = fs.unlink.bind(fs);
      const renameEio = Object.assign(new Error("simulated rename EIO"), {
        code: "EIO",
      });
      let unlinkAttempts = 0;

      const realRename = fs.rename.bind(fs);
      const renameSpy = vi
        .spyOn(fs, "rename")
        .mockImplementation(async (from, to) => {
          if (path.basename(String(to)) !== "rename-fail.txt") {
            return realRename(from, to);
          }
          throw renameEio;
        });
      const unlinkSpy = vi
        .spyOn(fs, "unlink")
        .mockImplementation(async (candidate) => {
          if (typeof candidate === "string" && candidate.endsWith(".tmp")) {
            unlinkAttempts += 1;
            throw Object.assign(new Error("permanently busy"), {
              code: "EBUSY",
            });
          }
          return realUnlink(candidate);
        });

      try {
        let caught: unknown;
        try {
          await writeAtomicTextFile(target, "payload\n", { rootDir: root });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(TempCleanupError);
        const cleanupErr = caught as TempCleanupError;
        expect(cleanupErr.code).toBe("EBUSY");
        expect(cleanupErr.cause).toBe(renameEio);
        expect(cleanupErr.primaryError).toBe(renameEio);
        expect(unlinkAttempts).toBe(5);
      } finally {
        unlinkSpy.mockRestore();
        renameSpy.mockRestore();
      }
    });

    it("preserves original EIO error when sync fails and temp cleanup succeeds cleanly", async () => {
      const target = path.join(root, "sync-fail-clean-unlink.txt");
      const corruptTarget = path.join(root, "corrupt-sync-clean-unlink.json");
      await fs.writeFile(corruptTarget, "{bad json", "utf8");
      const realOpen = fs.open.bind(fs);
      const syncEio = Object.assign(new Error("transient sync EIO"), {
        code: "EIO",
      });

      const openSpy = vi
        .spyOn(fs, "open")
        .mockImplementation(async (candidate, flags, mode) => {
          const handle = await realOpen(candidate, flags, mode);
          if (typeof candidate === "string" && candidate.endsWith(".tmp")) {
            vi.spyOn(handle, "sync").mockRejectedValue(syncEio);
          }
          return handle;
        });

      try {
        await expect(
          writeAtomicTextFile(target, "payload\n", { rootDir: root }),
        ).rejects.toBe(syncEio);
        const recovered = await readRecoverableJsonFile(
          corruptTarget,
          () => undefined,
          { rootDir: root },
        );
        expect(recovered).toEqual({
          status: "corrupt",
          reason: "invalid_json",
        });
        const leftovers = (await fs.readdir(root)).filter((name) =>
          name.endsWith(".tmp"),
        );
        expect(leftovers).toEqual([]);
      } finally {
        openSpy.mockRestore();
      }
    });
  });
});
