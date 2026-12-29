import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canonicalRealFile,
  UnsafeDirectoryError,
} from "../../src/memory/filesystem-lock.js";
import {
  sameFileIdentity,
  verifyLeafTargetForWrite,
} from "../../src/memory/fs-safe-paths.js";
import {
  markMemoryChanged,
  MEMORY_REVISION_FILE,
  moveSafeWithinRoot,
  pathExists,
  readJsonFile,
  readRecoverableJsonFile,
  readSafeTextFile,
  safeRegularFileExists,
  TempCleanupError,
  writeAtomicJsonFile,
} from "../../src/memory/fs-utils.js";
import { OMLXDescriptorWatcher } from "../../src/memory/local-retrieval-client.js";
import { migrateMemoryLayout } from "../../src/memory/migrate-memory-layout.js";
import { WikiIndex } from "../../src/memory/wiki-index.js";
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

function fakeIdentityStat(dev: bigint, ino: bigint): BigIntStats {
  return {
    dev,
    ino,
    nlink: 1n,
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  } as BigIntStats;
}

describe("Memory R3 regressions for Codex R2 findings (#2982)", () => {
  let root: string;
  let outsideDir: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "memory-r3-root-"));
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "memory-r3-outside-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  });

  describe("[P1-1] Transient nlink === 0n during concurrent legitimate atomic replacement", () => {
    it("retries transient lstat nlink === 0n cleanly while failing closed on nlink > 1n or persistent 0n", async () => {
      const target = path.join(root, "transient.json");
      await fs.writeFile(target, '{"ok":true}\n', "utf8");
      const canonicalRoot = await fs.realpath(root);
      const realLstat = fs.lstat.bind(fs);

      // 1. Transient nlink === 0n on first lstat recovers on next check in verifyLeafTargetForWrite & readJsonFile.
      let injectedZero = 0;
      const transientSpy = vi
        .spyOn(fs, "lstat")
        .mockImplementation(async (candidate, options) => {
          const stat = await realLstat(candidate, options as never);
          if (
            typeof candidate === "string" &&
            path.basename(candidate) === "transient.json" &&
            typeof stat.nlink === "bigint" &&
            injectedZero < 2
          ) {
            injectedZero += 1;
            return Object.assign(
              Object.create(Object.getPrototypeOf(stat)),
              stat,
              { nlink: 0n },
            );
          }
          return stat;
        });
      try {
        await expect(
          verifyLeafTargetForWrite(
            canonicalRoot,
            "transient.json",
            "Unsafe Memory output path",
          ),
        ).resolves.toBe(path.join(canonicalRoot, "transient.json"));
        expect(injectedZero).toBe(2);

        injectedZero = 0;
        await expect(
          readJsonFile<{ ok: boolean }>(target, { rootDir: root }),
        ).resolves.toEqual({ ok: true });
        expect(injectedZero).toBe(2);
      } finally {
        transientSpy.mockRestore();
      }

      // 2. Hardlinked nlink === 2n fails closed immediately on attempt 1 with ZERO retries.
      let hardlinkChecks = 0;
      const hardlinkSpy = vi
        .spyOn(fs, "lstat")
        .mockImplementation(async (candidate, options) => {
          const stat = await realLstat(candidate, options as never);
          if (
            typeof candidate === "string" &&
            path.basename(candidate) === "transient.json" &&
            typeof stat.nlink === "bigint"
          ) {
            hardlinkChecks += 1;
            return Object.assign(
              Object.create(Object.getPrototypeOf(stat)),
              stat,
              { nlink: 2n },
            );
          }
          return stat;
        });
      try {
        await expect(
          verifyLeafTargetForWrite(
            canonicalRoot,
            "transient.json",
            "Unsafe Memory output path",
          ),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        expect(hardlinkChecks).toBe(1);
      } finally {
        hardlinkSpy.mockRestore();
      }

      // 3. Persistent nlink === 0n exhausts bounded retries and fails closed.
      const persistentSpy = vi
        .spyOn(fs, "lstat")
        .mockImplementation(async (candidate, options) => {
          const stat = await realLstat(candidate, options as never);
          if (
            typeof candidate === "string" &&
            path.basename(candidate) === "transient.json" &&
            typeof stat.nlink === "bigint"
          ) {
            return Object.assign(
              Object.create(Object.getPrototypeOf(stat)),
              stat,
              { nlink: 0n },
            );
          }
          return stat;
        });
      try {
        await expect(
          canonicalRealFile(target, "Unsafe Memory file path", canonicalRoot),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      } finally {
        persistentSpy.mockRestore();
      }
    });

    it("completes 512 concurrent revision writes and 1200 concurrent reads during atomic replaces with zero spurious rejections", async () => {
      // 1. 512 concurrent markMemoryChanged revision writes across parallel waves.
      await markMemoryChanged(root, "agent_stress");
      for (let wave = 0; wave < 32; wave += 1) {
        await Promise.all(
          Array.from({ length: 16 }, () =>
            markMemoryChanged(root, "agent_stress"),
          ),
        );
      }
      const revText = await readSafeTextFile(
        path.join(root, "agent_stress", MEMORY_REVISION_FILE),
        { rootDir: root },
      );
      expect(revText.trim().length).toBeGreaterThan(0);

      // 2. 1,200 concurrent reads alongside continuous atomic replacements.
      const statePath = path.join(root, "agent_stress", "state.json");
      await writeAtomicJsonFile(statePath, { seq: 0 }, root);
      let writing = true;
      let seq = 0;
      const writer = (async () => {
        while (writing) {
          seq += 1;
          await writeAtomicJsonFile(statePath, { seq }, root);
        }
      })();
      try {
        for (let wave = 0; wave < 40; wave += 1) {
          const results = await Promise.all(
            Array.from({ length: 30 }, () =>
              readJsonFile<{ seq: number }>(statePath, { rootDir: root }),
            ),
          );
          for (const item of results) {
            expect(typeof item.seq).toBe("number");
          }
        }
      } finally {
        writing = false;
        await writer;
      }
      expect(seq).toBeGreaterThan(0);
    }, 30_000);
  });

  describe("[P1-2] Directory move into existing empty directory", () => {
    it("migrates legacy daily and weekly directories into existing empty timeline directories cleanly", async () => {
      const workspace = path.join(root, "alice");
      const legacyDaily = path.join(workspace, "memory/mid/daily_memory");
      const legacyWeekly = path.join(workspace, "memory/long/user_dynamic");
      const existingDaily = path.join(workspace, "memory/timeline/daily");
      const existingWeekly = path.join(workspace, "memory/timeline/weekly");

      await fs.mkdir(legacyDaily, { recursive: true });
      await fs.mkdir(legacyWeekly, { recursive: true });
      await fs.mkdir(existingDaily, { recursive: true });
      await fs.mkdir(existingWeekly, { recursive: true });
      await fs.writeFile(
        path.join(legacyDaily, "2026-12-28.md"),
        "# Daily 2026-12-28\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(legacyWeekly, "2026-12-28.md"),
        "[daily](memory://mid/daily_memory/2026-12-28.md)\n",
        "utf8",
      );

      await migrateMemoryLayout(root);

      expect(
        await readSafeTextFile(path.join(existingDaily, "2026-12-28.md"), {
          rootDir: workspace,
        }),
      ).toContain("# Daily 2026-12-28");
      expect(
        await readSafeTextFile(path.join(existingWeekly, "2026-12-28.md"), {
          rootDir: workspace,
        }),
      ).toContain("../daily/2026-12-28.md");
      expect(
        await safeRegularFileExists(
          path.join(workspace, "memory-state/layout-migration.pending"),
          { rootDir: workspace },
        ),
      ).toBe(false);
    });

    it("still rejects non-empty directory, file-over-dir, dir-over-file, symlinked dir, and hardlinked file moves", async (ctx) => {
      const srcDir = path.join(root, "src-dir");
      await fs.mkdir(srcDir, { recursive: true });
      await fs.writeFile(path.join(srcDir, "a.md"), "a\n", "utf8");

      // 1. Non-empty destination directory fails with ENOTEMPTY.
      const nonEmptyDest = path.join(root, "non-empty");
      await fs.mkdir(nonEmptyDest, { recursive: true });
      await fs.writeFile(path.join(nonEmptyDest, "keep.md"), "keep\n", "utf8");
      await expect(
        moveSafeWithinRoot(srcDir, nonEmptyDest, root),
      ).rejects.toMatchObject({ code: "ENOTEMPTY" });

      // 2. Directory onto existing regular file fails with ENOTDIR.
      const existingFile = path.join(root, "existing.md");
      await fs.writeFile(existingFile, "file\n", "utf8");
      await expect(
        moveSafeWithinRoot(srcDir, existingFile, root),
      ).rejects.toMatchObject({ code: "ENOTDIR" });

      // 3. Regular file onto existing directory fails with EISDIR.
      const emptyDir = path.join(root, "empty-dest");
      await fs.mkdir(emptyDir, { recursive: true });
      await expect(
        moveSafeWithinRoot(existingFile, emptyDir, root),
      ).rejects.toMatchObject({ code: "EISDIR" });

      // 4. Hardlinked regular file fails closed.
      const outsideSecret = path.join(outsideDir, "secret.md");
      await fs.writeFile(outsideSecret, "secret\n", "utf8");
      const hardlinkSrc = path.join(root, "hard.md");
      await fs.link(outsideSecret, hardlinkSrc);
      await expect(
        moveSafeWithinRoot(hardlinkSrc, path.join(root, "moved.md"), root),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);

      // 5. Symlinked destination directory fails closed.
      const outsideEmpty = path.join(outsideDir, "outside-empty");
      await fs.mkdir(outsideEmpty, { recursive: true });
      const linkedDest = path.join(root, "linked-empty");
      if (await symlinkDirectory(outsideEmpty, linkedDest, ctx)) {
        await expect(
          moveSafeWithinRoot(srcDir, linkedDest, root),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        expect(await fs.readdir(outsideEmpty)).toEqual([]);
      }
    });
  });

  describe("[P2-1] dev === 0n identity comparison fail-closed behavior", () => {
    it("never treats dev === 0n with mismatched or zero ino as equal in sameFileIdentity, reads, or publication", async () => {
      expect(
        sameFileIdentity(
          fakeIdentityStat(0n, 100n),
          fakeIdentityStat(0n, 200n),
        ),
      ).toBe(false);
      expect(
        sameFileIdentity(
          fakeIdentityStat(0n, 100n),
          fakeIdentityStat(0n, 100n),
        ),
      ).toBe(false);
      expect(
        sameFileIdentity(fakeIdentityStat(0n, 0n), fakeIdentityStat(0n, 0n)),
      ).toBe(false);
      expect(
        sameFileIdentity(fakeIdentityStat(1n, 0n), fakeIdentityStat(1n, 0n)),
      ).toBe(false);
      expect(
        sameFileIdentity(
          fakeIdentityStat(1n, 100n),
          fakeIdentityStat(1n, 200n),
        ),
      ).toBe(false);
      expect(
        sameFileIdentity(
          fakeIdentityStat(1n, 100n),
          fakeIdentityStat(1n, 100n),
        ),
      ).toBe(true);

      // End-to-end read with dev === 0n and mismatched ino (100n vs 200n) fails closed on attempt 1.
      const readTarget = path.join(root, "dev0-read.json");
      await fs.writeFile(readTarget, '{"ok":true}\n', "utf8");
      const realLstat = fs.lstat.bind(fs);
      const realOpen = fs.open.bind(fs);
      let openCount = 0;
      const lstatSpy = vi
        .spyOn(fs, "lstat")
        .mockImplementation(async (candidate, options) => {
          const stat = await realLstat(candidate, options as never);
          if (
            typeof candidate === "string" &&
            path.basename(candidate) === "dev0-read.json" &&
            typeof stat.dev === "bigint"
          ) {
            return Object.assign(
              Object.create(Object.getPrototypeOf(stat)),
              stat,
              { dev: 0n, ino: 100n },
            );
          }
          return stat;
        });
      const openSpy = vi
        .spyOn(fs, "open")
        .mockImplementation(async (candidate, flags, mode) => {
          const handle = await realOpen(candidate, flags, mode);
          if (
            typeof candidate === "string" &&
            path.basename(candidate) === "dev0-read.json"
          ) {
            openCount += 1;
            const realStat = handle.stat.bind(handle);
            handle.stat = (async (opts?: { bigint?: boolean }) => {
              const st = await realStat(opts as never);
              if (typeof st.dev === "bigint") {
                return Object.assign(
                  Object.create(Object.getPrototypeOf(st)),
                  st,
                  { dev: 0n, ino: 200n },
                );
              }
              return st;
            }) as typeof handle.stat;
          }
          return handle;
        });
      try {
        await expect(
          readJsonFile(readTarget, { rootDir: root }),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        expect(openCount).toBe(0);
      } finally {
        lstatSpy.mockRestore();
        openSpy.mockRestore();
      }

      // End-to-end publication with dev === 0n and mismatched temp ino (100n vs 200n) fails closed before rename.
      const pubTarget = path.join(root, "dev0-pub.json");
      const renameSpy = vi.spyOn(fs, "rename");
      const pubLstatSpy = vi
        .spyOn(fs, "lstat")
        .mockImplementation(async (candidate, options) => {
          const stat = await realLstat(candidate, options as never);
          if (
            typeof candidate === "string" &&
            candidate.endsWith(".tmp") &&
            typeof stat.dev === "bigint"
          ) {
            return Object.assign(
              Object.create(Object.getPrototypeOf(stat)),
              stat,
              { dev: 0n, ino: 200n },
            );
          }
          return stat;
        });
      const pubOpenSpy = vi
        .spyOn(fs, "open")
        .mockImplementation(async (candidate, flags, mode) => {
          const handle = await realOpen(candidate, flags, mode);
          if (typeof candidate === "string" && candidate.endsWith(".tmp")) {
            const realStat = handle.stat.bind(handle);
            handle.stat = (async (opts?: { bigint?: boolean }) => {
              const st = await realStat(opts as never);
              if (typeof st.dev === "bigint") {
                return Object.assign(
                  Object.create(Object.getPrototypeOf(st)),
                  st,
                  { dev: 0n, ino: 100n },
                );
              }
              return st;
            }) as typeof handle.stat;
          }
          return handle;
        });
      try {
        await expect(
          writeAtomicJsonFile(pubTarget, { ok: false }, root),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        expect(renameSpy).not.toHaveBeenCalled();
      } finally {
        pubLstatSpy.mockRestore();
        pubOpenSpy.mockRestore();
        renameSpy.mockRestore();
      }
    });
  });

  describe("[P2-2] pathExists and marker checks reject 2-link files and propagate EIO", () => {
    it("rejects 2-link regular files and propagates EIO in pathExists and safeRegularFileExists", async () => {
      const outsideSecret = path.join(outsideDir, "marker-secret.json");
      await fs.writeFile(outsideSecret, "{}\n", "utf8");
      const hardMarker = path.join(root, "hard-marker.json");
      await fs.link(outsideSecret, hardMarker);

      await expect(pathExists(hardMarker)).rejects.toBeInstanceOf(
        UnsafeDirectoryError,
      );
      await expect(
        safeRegularFileExists(hardMarker, { rootDir: root }),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);

      // EIO must propagate instead of returning false.
      const normalPath = path.join(root, "io-fail.json");
      const realLstat = fs.lstat.bind(fs);
      const eioSpy = vi
        .spyOn(fs, "lstat")
        .mockImplementation(async (candidate, options) => {
          if (
            typeof candidate === "string" &&
            path.basename(candidate) === "io-fail.json"
          ) {
            throw Object.assign(new Error("disk read error"), { code: "EIO" });
          }
          return realLstat(candidate, options as never);
        });
      try {
        await expect(pathExists(normalPath)).rejects.toMatchObject({
          code: "EIO",
        });
        await expect(
          safeRegularFileExists(normalPath, { rootDir: root }),
        ).rejects.toMatchObject({ code: "EIO" });
      } finally {
        eioSpy.mockRestore();
      }

      // WikiIndex reconcile fails closed on a 2-link wiki-file-paths.json marker.
      const markerPath = path.join(
        root,
        "agent_1",
        "memory-state",
        "wiki-file-paths.json",
      );
      await fs.mkdir(path.dirname(markerPath), { recursive: true });
      await fs.link(outsideSecret, markerPath);
      const sql = vi.fn(async () => []) as unknown as postgres.Sql;
      const wikiIndex = new WikiIndex(
        {
          indexDatabaseSource: vi.fn(async () => false),
          retireDatabaseSources: vi.fn(async () => 0),
        },
        root,
        {
          baseUrl: "http://127.0.0.1:1",
          token: "tok",
          fetch: vi.fn<typeof fetch>(),
        },
        sql,
        async () => [
          {
            tenantId: "t1",
            agentActorId: "actor_1",
            agentManagementId: "agent_1",
            agentDisplayName: "Agent 1",
            representedHumanActorId: "h1",
            representedHumanDisplayName: "Human 1",
            representedHumanAccountId: null,
            memorySubjectKey: "agent_1",
          },
        ],
      );
      try {
        await expect(
          safeRegularFileExists(markerPath, { rootDir: root }),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        // Reconcile catches and logs instead of silently treating the 2-link marker as valid.
        const errSpy = vi
          .spyOn(process.stderr, "write")
          .mockImplementation(() => true);
        await wikiIndex.reconcile();
        expect(errSpy).toHaveBeenCalledWith(
          expect.stringContaining("memory.report_reconciliation_failed"),
        );
      } finally {
        await wikiIndex.close();
      }
    });
  });

  describe("[P2-3] Snapshot linkNonReplacing retries revalidate parent directory and destination", () => {
    it("revalidates destination parent on every Windows retry attempt and aborts if parent is swapped mid-retry", async (ctx) => {
      await withPlatform("win32", async () => {
        // 1. Transient EBUSY on attempts 1-3 revalidates parent on all 4 attempts and succeeds on attempt 4.
        const subDir = path.join(root, "snap-retry");
        await fs.mkdir(subDir, { recursive: true });
        const corruptFile = path.join(subDir, "state.json");
        const corruptBytes = Buffer.from("{bad-retry", "utf8");
        await fs.writeFile(corruptFile, corruptBytes);

        const realLink = fs.link.bind(fs);
        const realRealpath = fs.realpath.bind(fs);
        let linkAttempts = 0;
        let parentRechecksDuringLink = 0;
        let inLinkPhase = false;
        const realpathSpy = vi
          .spyOn(fs, "realpath")
          .mockImplementation(async (candidate, options) => {
            if (
              inLinkPhase &&
              typeof candidate === "string" &&
              path.basename(candidate) === "snap-retry"
            ) {
              parentRechecksDuringLink += 1;
            }
            return realRealpath(candidate, options as never);
          });
        const linkSpy = vi
          .spyOn(fs, "link")
          .mockImplementation(async (from, to) => {
            if (!String(to).includes("state.json.corrupt.")) {
              return realLink(from, to);
            }
            inLinkPhase = true;
            linkAttempts += 1;
            if (linkAttempts < 4) {
              throw Object.assign(new Error("busy"), { code: "EBUSY" });
            }
            return realLink(from, to);
          });
        try {
          const res = await readRecoverableJsonFile(
            corruptFile,
            () => undefined,
            { rootDir: root },
          );
          expect(res.status).toBe("corrupt");
          expect(linkAttempts).toBe(4);
          // Attempts 2, 3, and 4 all ran parent revalidation after attempt 1 failed.
          expect(parentRechecksDuringLink).toBeGreaterThanOrEqual(3);
        } finally {
          linkSpy.mockRestore();
          realpathSpy.mockRestore();
        }

        // 2. Parent swapped to a symlink between retry 1 and retry 2 fails closed BEFORE retry 2's fs.link.
        const swapDir = path.join(root, "snap-swap");
        await fs.mkdir(swapDir, { recursive: true });
        const swapFile = path.join(swapDir, "state.json");
        await fs.writeFile(swapFile, "{bad-swap", "utf8");
        const probeDir = path.join(root, "junction-probe");
        if (!(await symlinkDirectory(outsideDir, probeDir, ctx))) return;
        await fs.rm(probeDir, { recursive: true, force: true });

        let swapLinkAttempts = 0;
        const swapLinkSpy = vi
          .spyOn(fs, "link")
          .mockImplementation(async (from, to) => {
            if (!String(to).includes("state.json.corrupt.")) {
              return realLink(from, to);
            }
            swapLinkAttempts += 1;
            if (swapLinkAttempts === 1) {
              await fs.rm(swapDir, { recursive: true, force: true });
              await fs.symlink(
                outsideDir,
                swapDir,
                process.platform === "win32" ? "junction" : "dir",
              );
            }
            throw Object.assign(new Error("perm"), { code: "EPERM" });
          });
        try {
          await expect(
            readRecoverableJsonFile(swapFile, () => undefined, {
              rootDir: root,
            }),
          ).rejects.toBeInstanceOf(UnsafeDirectoryError);
          expect(swapLinkAttempts).toBe(1);
          expect(await fs.readdir(outsideDir)).toEqual([]);
        } finally {
          swapLinkSpy.mockRestore();
        }

        // 3. Occupant planted at snapshot destination between retry 1 and retry 2 aborts before retry 2's fs.link.
        const occDir = path.join(root, "snap-occupant");
        await fs.mkdir(occDir, { recursive: true });
        const occFile = path.join(occDir, "state.json");
        const occBytes = Buffer.from("{bad-occ", "utf8");
        await fs.writeFile(occFile, occBytes);
        const occDigest = createHash("sha256")
          .update(occBytes)
          .digest("hex")
          .slice(0, 16);
        const occSnap = `${occFile}.corrupt.${occDigest}`;
        let occLinkAttempts = 0;
        const occLinkSpy = vi
          .spyOn(fs, "link")
          .mockImplementation(async (from, to) => {
            if (!String(to).includes("state.json.corrupt.")) {
              return realLink(from, to);
            }
            occLinkAttempts += 1;
            if (occLinkAttempts === 1) {
              await fs.writeFile(occSnap, "preexisting-occupant", "utf8");
            }
            throw Object.assign(new Error("busy"), { code: "EBUSY" });
          });
        try {
          const res = await readRecoverableJsonFile(occFile, () => undefined, {
            rootDir: root,
          });
          expect(res).toEqual({ status: "corrupt", reason: "invalid_json" });
          expect(occLinkAttempts).toBe(1);
          expect(await fs.readFile(occSnap, "utf8")).toBe(
            "preexisting-occupant",
          );
        } finally {
          occLinkSpy.mockRestore();
        }
      });
    });
  });

  describe("[P2-4] Identity-checked temp unlink retries on EBUSY and surfaces persistent failures", () => {
    it("recovers from transient unlink EBUSY so snapshot drops to nlink === 1n and stays readable", async () => {
      const target = path.join(root, "corrupt-transient-unlink.json");
      const rawBytes = Buffer.from("{transient-unlink", "utf8");
      await fs.writeFile(target, rawBytes);
      const digest = createHash("sha256")
        .update(rawBytes)
        .digest("hex")
        .slice(0, 16);
      const expectedSnap = `${target}.corrupt.${digest}`;

      const realUnlink = fs.unlink.bind(fs);
      let unlinkAttempts = 0;
      const unlinkSpy = vi
        .spyOn(fs, "unlink")
        .mockImplementation(async (candidate) => {
          if (typeof candidate === "string" && candidate.endsWith(".tmp")) {
            unlinkAttempts += 1;
            if (unlinkAttempts <= 2) {
              throw Object.assign(new Error("busy"), { code: "EBUSY" });
            }
          }
          return realUnlink(candidate);
        });
      try {
        const res = await readRecoverableJsonFile(target, () => undefined, {
          rootDir: root,
        });
        expect(res).toEqual({
          status: "corrupt",
          reason: "invalid_json",
          quarantinedPath: expectedSnap,
        });
        expect(unlinkAttempts).toBe(3);
      } finally {
        unlinkSpy.mockRestore();
      }

      const snapStat = await fs.lstat(expectedSnap, { bigint: true });
      expect(snapStat.nlink).toBe(1n);
      expect(await readSafeTextFile(expectedSnap, { rootDir: root })).toBe(
        "{transient-unlink",
      );
      expect(
        (await fs.readdir(root)).filter((name) => name.endsWith(".tmp")),
      ).toEqual([]);
    });

    it("surfaces explicit TempCleanupError on persistent unlink EBUSY instead of returning an nlink === 2n snapshot", async () => {
      const target = path.join(root, "corrupt-persistent-unlink.json");
      await fs.writeFile(target, "{persistent-unlink", "utf8");

      const realUnlink = fs.unlink.bind(fs);
      let unlinkAttempts = 0;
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
        await expect(
          readRecoverableJsonFile(target, () => undefined, { rootDir: root }),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof TempCleanupError && err.code === "EBUSY",
        );
        expect(unlinkAttempts).toBe(5);
      } finally {
        unlinkSpy.mockRestore();
      }
    });
  });

  describe("[P2-5] Equal-size same-millisecond descriptor and key updates in OMLXDescriptorWatcher", () => {
    it("detects equal-size same-millisecond port updates (7101 -> 7102) on forced and atomic refreshes", async () => {
      const descPath = path.join(root, "omlx-runtime.json");
      const keyPath = path.join(root, "omlx.key");
      const fixedMs = new Date(1700000000123);
      await fs.writeFile(keyPath, "key-1111\n", "utf8");
      await fs.utimes(keyPath, fixedMs, fixedMs);

      const v1 = JSON.stringify({
        version: 1,
        base_url: "http://127.0.0.1:7101",
        api_key_file: keyPath,
      });
      const v2 = JSON.stringify({
        version: 1,
        base_url: "http://127.0.0.1:7102",
        api_key_file: keyPath,
      });
      const v3 = JSON.stringify({
        version: 1,
        base_url: "http://127.0.0.1:7103",
        api_key_file: keyPath,
      });
      expect(Buffer.byteLength(v1)).toBe(Buffer.byteLength(v2));
      expect(Buffer.byteLength(v2)).toBe(Buffer.byteLength(v3));

      await fs.writeFile(descPath, v1, "utf8");
      await fs.utimes(descPath, fixedMs, fixedMs);

      let clock = 10_000;
      const watcher = new OMLXDescriptorWatcher({
        descriptorPath: descPath,
        refreshIntervalMs: 5_000,
        now: () => clock,
      });
      const first = watcher.refresh();
      expect(first.changed).toBe(true);
      expect(first.descriptor?.baseUrl).toBe("http://127.0.0.1:7101");
      expect(first.descriptor?.apiKey).toBe("key-1111");

      // 1. In-place equal-size update clamped to the exact same millisecond -> forced refresh picks up 7102.
      await fs.writeFile(descPath, v2, "utf8");
      await fs.utimes(descPath, fixedMs, fixedMs);
      const forced = watcher.refresh(true);
      expect(forced.changed).toBe(true);
      expect(forced.descriptor?.baseUrl).toBe("http://127.0.0.1:7102");

      // 1b. In-place equal-size update within the same integer millisecond (sub-ms mtimeNs change) -> unforced refresh detects 7101.
      await fs.utimes(descPath, 1700000000.0001, 1700000000.0001);
      watcher.refresh(true);
      await fs.writeFile(descPath, v1, "utf8");
      await fs.utimes(descPath, 1700000000.0008, 1700000000.0008);
      clock += 6_000;
      const subMs = watcher.refresh(false);
      expect(subMs.changed).toBe(true);
      expect(subMs.descriptor?.baseUrl).toBe("http://127.0.0.1:7101");

      // 2. Atomic rename equal-size update clamped to the exact same millisecond -> unforced refresh detects new ino.
      const tmpDesc = path.join(root, "omlx-runtime.tmp");
      await fs.writeFile(tmpDesc, v3, "utf8");
      await fs.utimes(tmpDesc, fixedMs, fixedMs);
      await fs.rename(tmpDesc, descPath);
      clock += 6_000;
      const atomic = watcher.refresh(false);
      expect(atomic.changed).toBe(true);
      expect(atomic.descriptor?.baseUrl).toBe("http://127.0.0.1:7103");

      // 3. Equal-size same-millisecond atomic key rotation -> unforced refresh detects new key ino.
      const tmpKey = path.join(root, "omlx.key.tmp");
      await fs.writeFile(tmpKey, "key-2222\n", "utf8");
      await fs.utimes(tmpKey, fixedMs, fixedMs);
      await fs.rename(tmpKey, keyPath);
      clock += 6_000;
      const rotated = watcher.refresh(false);
      expect(rotated.changed).toBe(true);
      expect(rotated.descriptor?.apiKey).toBe("key-2222");
    });
  });
});
