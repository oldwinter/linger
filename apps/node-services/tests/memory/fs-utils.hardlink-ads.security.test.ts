import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertNoAlternateDataStream,
  canonicalRealDirectory,
  canonicalRealFile,
  comparablePath,
  hasUnsafeAlternateDataStream,
  UnsafeDirectoryError,
  withDirectoryLock,
} from "../../src/memory/filesystem-lock.js";
import {
  checkedMemoryFilePath,
  ensureSafeMemoryDirectory,
  markMemoryChanged,
  MEMORY_REVISION_FILE,
  readJsonFile,
  readRecoverableJsonFile,
  walkFiles,
  writeAtomicJsonFile,
  writeTextFile,
} from "../../src/memory/fs-utils.js";

const SECRET_JSON = '{"secret":"outside-root-hardlink-secret-9001"}\n';
const SECRET_CORRUPT = "NOT_JSON_OUTSIDE_SECRET=token-xyz-9001\n";

async function listDirectoryEntries(directory: string): Promise<string[]> {
  return (await fs.readdir(directory).catch(() => [])).sort();
}

async function expectUnsafe(promise: Promise<unknown>): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(UnsafeDirectoryError);
}

describe("Memory fs-utils hardlink and NTFS ADS fail-closed confinement", () => {
  let memoryRoot: string;
  let outsideDir: string;

  beforeEach(async () => {
    memoryRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "memory-hardlink-ads-root-"),
    );
    outsideDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "memory-hardlink-ads-outside-"),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(memoryRoot, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  });

  it("rejects hardlinked regular files across read, write, recovery, and revision helpers without modifying outside targets", async () => {
    const outsideSecret = path.join(outsideDir, "secret.json");
    await fs.writeFile(outsideSecret, SECRET_JSON, "utf8");
    const hardlinkPath = path.join(memoryRoot, "hard.json");
    await fs.link(outsideSecret, hardlinkPath);

    const outsideCorrupt = path.join(outsideDir, "secret.env");
    await fs.writeFile(outsideCorrupt, SECRET_CORRUPT, "utf8");
    const corruptHardlink = path.join(memoryRoot, "corrupt-hard.json");
    await fs.link(outsideCorrupt, corruptHardlink);

    const parseAny = (value: unknown) => value;

    for (const options of [undefined, { rootDir: memoryRoot }] as const) {
      await expect(readJsonFile(hardlinkPath, options)).rejects.toBeInstanceOf(
        UnsafeDirectoryError,
      );
      await expect(
        readRecoverableJsonFile(hardlinkPath, parseAny, options),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      await expect(
        readRecoverableJsonFile(corruptHardlink, parseAny, options),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    }

    await expect(
      canonicalRealFile(hardlinkPath, "Unsafe Memory file path"),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    await expect(
      checkedMemoryFilePath(memoryRoot, hardlinkPath),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);

    await expect(
      writeAtomicJsonFile(hardlinkPath, { overwritten: true }, memoryRoot),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    await expect(
      writeAtomicJsonFile(hardlinkPath, { overwritten: true }),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    await expect(
      withDirectoryLock(memoryRoot, () =>
        writeAtomicJsonFile(hardlinkPath, { overwritten: true }),
      ),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);

    await expect(
      writeTextFile(hardlinkPath, "overwritten text", memoryRoot),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    await expect(
      writeTextFile(hardlinkPath, "overwritten text"),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);

    const agentWorkspace = path.join(memoryRoot, "agent_hard");
    await fs.mkdir(agentWorkspace, { recursive: true });
    const revHardlink = path.join(agentWorkspace, MEMORY_REVISION_FILE);
    await fs.link(outsideSecret, revHardlink);
    await expect(
      markMemoryChanged(memoryRoot, "agent_hard"),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);

    expect(await fs.readFile(outsideSecret, "utf8")).toBe(SECRET_JSON);
    expect(await fs.readFile(outsideCorrupt, "utf8")).toBe(SECRET_CORRUPT);
    expect(await listDirectoryEntries(memoryRoot)).toEqual([
      "agent_hard",
      "corrupt-hard.json",
      "hard.json",
    ]);
    expect(await listDirectoryEntries(agentWorkspace)).toEqual([
      MEMORY_REVISION_FILE,
    ]);
    expect(await listDirectoryEntries(outsideDir)).toEqual([
      "secret.env",
      "secret.json",
    ]);
  });

  it("rejects hardlinked files during walkFiles while continuing to walk normal single-link files and nested directories", async () => {
    const outsideSecret = path.join(outsideDir, "secret.md");
    await fs.writeFile(outsideSecret, "# Outside secret\n", "utf8");

    const nestedA = path.join(memoryRoot, "nested", "a");
    const nestedB = path.join(memoryRoot, "nested", "b");
    await fs.mkdir(nestedA, { recursive: true });
    await fs.mkdir(nestedB, { recursive: true });
    const normalFile = path.join(nestedA, "normal.md");
    await fs.writeFile(normalFile, "# Normal note\n", "utf8");

    // Parent directory has nlink >= 4 on POSIX due to subdirectories; walk must succeed.
    const walkedNormal: string[] = [];
    for await (const file of walkFiles(memoryRoot)) {
      walkedNormal.push(file);
    }
    expect(walkedNormal).toEqual([normalFile]);

    // Introducing a hardlink to an outside secret must fail closed and never yield it.
    const hardFile = path.join(nestedB, "hard-secret.md");
    await fs.link(outsideSecret, hardFile);

    const walkedWithHardlink: string[] = [];
    await expect(
      (async () => {
        for await (const file of walkFiles(memoryRoot)) {
          walkedWithHardlink.push(file);
        }
      })(),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    expect(walkedWithHardlink).not.toContain(hardFile);
    expect(await fs.readFile(outsideSecret, "utf8")).toBe("# Outside secret\n");
  });

  it("blocks TOCTOU hardlink swaps on open handles and before writeTextFile truncation or atomic rename", async () => {
    const outsideSecret = path.join(outsideDir, "toctou-secret.json");
    await fs.writeFile(outsideSecret, SECRET_JSON, "utf8");

    // 1. Post-open fstat reporting nlink > 1n in readJsonFile / readRecoverableJsonFile fails closed immediately without retrying.
    const readTarget = path.join(memoryRoot, "read-toctou.json");
    await fs.writeFile(readTarget, '{"ok":true}\n', "utf8");
    const realOpen = fs.open.bind(fs);
    let openCalls = 0;
    const readSpy = vi
      .spyOn(fs, "open")
      .mockImplementation(async (candidate, flags, mode) => {
        const handle = await realOpen(candidate, flags, mode);
        if (
          typeof candidate === "string" &&
          path.basename(candidate) === "read-toctou.json"
        ) {
          openCalls += 1;
          const realStat = handle.stat.bind(handle);
          handle.stat = (async (opts?: { bigint?: boolean }) => {
            const stat = await realStat(opts as never);
            if (typeof stat.nlink === "bigint") {
              return Object.assign(
                Object.create(Object.getPrototypeOf(stat)),
                stat,
                { nlink: 2n },
              );
            }
            return stat;
          }) as typeof handle.stat;
        }
        return handle;
      });
    try {
      await expect(
        readJsonFile(readTarget, { rootDir: memoryRoot }),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      expect(openCalls).toBe(1);
    } finally {
      readSpy.mockRestore();
    }

    // 2. Concurrent atomic replace leaving opened fd unlinked (nlink === 0n) retries cleanly and reads the new file.
    const canonicalMemoryRoot = await fs.realpath(memoryRoot);
    const makeFixtureFileMatcher = (filePath: string) => {
      const candidates = [
        path.resolve(filePath),
        path.join(canonicalMemoryRoot, path.basename(filePath)),
      ];
      return (candidate: unknown): boolean => {
        if (typeof candidate !== "string") return false;
        const resolved = comparablePath(path.resolve(candidate));
        return candidates.some((entry) => comparablePath(entry) === resolved);
      };
    };

    const replaceTarget = path.join(memoryRoot, "replace-nlink0.json");
    const isReplaceTarget = makeFixtureFileMatcher(replaceTarget);
    await writeAtomicJsonFile(replaceTarget, { seq: 1 }, memoryRoot);
    let triggeredReplace = false;
    let replaceOpenCalls = 0;
    if (process.platform !== "win32") {
      // On POSIX, rename(2) over an open fd succeeds and drops the opened fd's nlink to 0n.
      const replaceSpy = vi
        .spyOn(fs, "open")
        .mockImplementation(async (candidate, flags, mode) => {
          const handle = await realOpen(candidate, flags, mode);
          if (isReplaceTarget(candidate)) {
            replaceOpenCalls += 1;
            if (!triggeredReplace) {
              triggeredReplace = true;
              await writeAtomicJsonFile(replaceTarget, { seq: 2 }, memoryRoot);
            }
          }
          return handle;
        });
      try {
        expect(
          await readJsonFile<{ seq: number }>(replaceTarget, {
            rootDir: memoryRoot,
          }),
        ).toEqual({ seq: 2 });
        expect(triggeredReplace).toBe(true);
        expect(replaceOpenCalls).toBe(2);
      } finally {
        replaceSpy.mockRestore();
      }
    } else {
      // On Windows NTFS, MoveFileExW onto a file with an open handle fails with EPERM.
      // Replace before opening the handle, then report the superseded (nlink === 0n, prior ino)
      // metadata on attempt 1 so readJsonFile exercises the exact nlink === 0n retry path.
      const priorStat = await fs.lstat(replaceTarget, { bigint: true });
      const replaceSpy = vi
        .spyOn(fs, "open")
        .mockImplementation(async (candidate, flags, mode) => {
          if (isReplaceTarget(candidate)) {
            replaceOpenCalls += 1;
            if (!triggeredReplace) {
              triggeredReplace = true;
              await writeAtomicJsonFile(replaceTarget, { seq: 2 }, memoryRoot);
              const handle = await realOpen(candidate, flags, mode);
              const realStat = handle.stat.bind(handle);
              handle.stat = (async (opts?: { bigint?: boolean }) => {
                const stat = await realStat(opts as never);
                if (typeof stat.nlink === "bigint") {
                  return Object.assign(
                    Object.create(Object.getPrototypeOf(stat)),
                    stat,
                    { nlink: 0n, dev: priorStat.dev, ino: priorStat.ino },
                  );
                }
                return stat;
              }) as typeof handle.stat;
              return handle;
            }
          }
          return realOpen(candidate, flags, mode);
        });
      try {
        expect(
          await readJsonFile<{ seq: number }>(replaceTarget, {
            rootDir: memoryRoot,
          }),
        ).toEqual({ seq: 2 });
        expect(triggeredReplace).toBe(true);
        expect(replaceOpenCalls).toBe(2);
      } finally {
        replaceSpy.mockRestore();
      }
    }

    // 2b. Post-open fstat reporting nlink === 0n without a concurrent inode replacement
    // fails closed with UnsafeDirectoryError on every platform (POSIX and Windows).
    const staleZeroTarget = path.join(memoryRoot, "stale-nlink0.json");
    const isStaleZeroTarget = makeFixtureFileMatcher(staleZeroTarget);
    await writeAtomicJsonFile(staleZeroTarget, { seq: 1 }, memoryRoot);
    let staleZeroOpenCalls = 0;
    const staleZeroSpy = vi
      .spyOn(fs, "open")
      .mockImplementation(async (candidate, flags, mode) => {
        const handle = await realOpen(candidate, flags, mode);
        if (isStaleZeroTarget(candidate)) {
          staleZeroOpenCalls += 1;
          const realStat = handle.stat.bind(handle);
          handle.stat = (async (opts?: { bigint?: boolean }) => {
            const stat = await realStat(opts as never);
            if (typeof stat.nlink === "bigint") {
              return Object.assign(
                Object.create(Object.getPrototypeOf(stat)),
                stat,
                { nlink: 0n },
              );
            }
            return stat;
          }) as typeof handle.stat;
        }
        return handle;
      });
    try {
      await expect(
        readJsonFile(staleZeroTarget, { rootDir: memoryRoot }),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      expect(staleZeroOpenCalls).toBe(1);
    } finally {
      staleZeroSpy.mockRestore();
    }

    // 3. TOCTOU hardlink created between writeAtomicJsonFile temp sync and rename is rejected before rename.
    const atomicTarget = path.join(memoryRoot, "raced-atomic.json");
    const renameSpy = vi.spyOn(fs, "rename");
    const atomicOpenSpy = vi
      .spyOn(fs, "open")
      .mockImplementation(async (candidate, flags, mode) => {
        const handle = await realOpen(candidate, flags, mode);
        if (typeof candidate === "string" && candidate.endsWith(".tmp")) {
          const realSync = handle.sync.bind(handle);
          handle.sync = async () => {
            await realSync();
            await fs.link(outsideSecret, atomicTarget);
          };
        }
        return handle;
      });
    try {
      await expect(
        writeAtomicJsonFile(atomicTarget, { raced: true }, memoryRoot),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    } finally {
      atomicOpenSpy.mockRestore();
    }
    expect(renameSpy).not.toHaveBeenCalled();
    expect(await fs.readFile(outsideSecret, "utf8")).toBe(SECRET_JSON);

    // 4. TOCTOU hardlink created right before writeTextFile open does not truncate or modify the outside target.
    const textTarget = path.join(memoryRoot, "raced-text.md");
    let linkedBeforeOpen = false;
    const textOpenSpy = vi
      .spyOn(fs, "open")
      .mockImplementation(async (candidate, flags, mode) => {
        if (
          !linkedBeforeOpen &&
          typeof candidate === "string" &&
          path.basename(candidate) === "raced-text.md"
        ) {
          linkedBeforeOpen = true;
          await fs.link(outsideSecret, textTarget);
        }
        return realOpen(candidate, flags, mode);
      });
    try {
      await expect(
        writeTextFile(textTarget, "truncated-attempt", memoryRoot),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      expect(linkedBeforeOpen).toBe(true);
    } finally {
      textOpenSpy.mockRestore();
    }
    expect(await fs.readFile(outsideSecret, "utf8")).toBe(SECRET_JSON);
  });

  it("allows normal single-link files and multi-subdirectory trees across all helpers", async () => {
    const deepDir = path.join(memoryRoot, "sub1", "sub2");
    await fs.mkdir(path.join(memoryRoot, "sub1", "sibling"), {
      recursive: true,
    });
    const ensured = await ensureSafeMemoryDirectory(memoryRoot, deepDir);
    expect(await canonicalRealDirectory(ensured, "Unsafe Memory dir")).toBe(
      ensured,
    );

    const statePath = path.join(deepDir, "state.json");
    await withDirectoryLock(memoryRoot, async () => {
      await writeAtomicJsonFile(statePath, { ok: true, count: 1 });
      await writeTextFile(path.join(deepDir, "note.md"), "# Hello", memoryRoot);
    });

    expect(
      await readJsonFile<{ ok: boolean; count: number }>(statePath, {
        rootDir: memoryRoot,
      }),
    ).toEqual({ ok: true, count: 1 });
    expect(
      await readRecoverableJsonFile(statePath, (value) => value, {
        rootDir: memoryRoot,
      }),
    ).toEqual({ status: "valid", value: { ok: true, count: 1 } });

    await markMemoryChanged(memoryRoot, "agent_ok");
    await Promise.all(
      Array.from({ length: 16 }, () =>
        markMemoryChanged(memoryRoot, "agent_ok"),
      ),
    );
    const revContent = await fs.readFile(
      path.join(memoryRoot, "agent_ok", MEMORY_REVISION_FILE),
      "utf8",
    );
    expect(revContent.trim().length).toBeGreaterThan(0);
  });

  it("rejects NTFS Alternate Data Stream colon paths fail-closed before touching the filesystem", async () => {
    const parseAny = (value: unknown) => value;
    const normalJson = path.join(memoryRoot, "normal.json");
    await writeAtomicJsonFile(normalJson, { safe: true }, memoryRoot);

    const openSpy = vi.spyOn(fs, "open");
    const mkdirSpy = vi.spyOn(fs, "mkdir");

    const localAdsCases = [
      path.join(memoryRoot, "normal.json:hidden"),
      path.join(memoryRoot, "normal.json:evil"),
      path.join(memoryRoot, "normal.json:hidden:$DATA"),
      path.join(memoryRoot, "sub:ads", "file.json"),
    ];
    const windowsAdsCases = [
      "C:\\root\\normal.json:hidden",
      "C:\\root\\normal.json:evil",
      "C:\\root\\normal.json:hidden:$DATA",
      "C:\\root\\sub:ads\\file.json",
      "\\\\?\\C:\\root\\normal.json:hidden",
      "normal.json:hidden:$DATA",
      "sub:ads/file.json",
      "a:hidden",
      "C:evil",
    ];

    for (const adsPath of localAdsCases) {
      for (const rootDir of [memoryRoot, undefined] as const) {
        const opts = rootDir ? { rootDir } : undefined;
        await expectUnsafe(readJsonFile(adsPath, opts));
        await expectUnsafe(readRecoverableJsonFile(adsPath, parseAny, opts));
        await expectUnsafe(writeAtomicJsonFile(adsPath, { evil: true }, opts));
        await expectUnsafe(writeTextFile(adsPath, "evil", rootDir));
      }
    }

    for (const adsPath of windowsAdsCases) {
      await expectUnsafe(readJsonFile(adsPath));
      await expectUnsafe(readRecoverableJsonFile(adsPath, parseAny));
      await expectUnsafe(writeAtomicJsonFile(adsPath, { evil: true }));
      await expectUnsafe(writeTextFile(adsPath, "evil"));
    }

    await expectUnsafe(
      ensureSafeMemoryDirectory(memoryRoot, path.join(memoryRoot, "sub:ads")),
    );
    await expectUnsafe(
      ensureSafeMemoryDirectory("C:\\root", "C:\\root\\sub:ads"),
    );
    await expectUnsafe(
      checkedMemoryFilePath(
        memoryRoot,
        path.join(memoryRoot, "normal.json:evil"),
        true,
      ),
    );
    await expectUnsafe(
      markMemoryChanged(path.join(memoryRoot, "root:ads"), "agent_ads"),
    );
    await expectUnsafe(
      withDirectoryLock(path.join(memoryRoot, "lock:ads"), async () => "bad"),
    );
    await expectUnsafe(
      withDirectoryLock("C:\\root\\lock:ads", async () => "bad"),
    );
    await expectUnsafe(
      (async () => {
        for await (const file of walkFiles(path.join(memoryRoot, "dir:ads"))) {
          void file;
        }
      })(),
    );

    expect(openSpy).not.toHaveBeenCalled();
    expect(mkdirSpy).not.toHaveBeenCalled();
    // Verify zero 0-byte .normal.json orphan files, .tmp files, or sub:ads directories were created.
    expect(await listDirectoryEntries(memoryRoot)).toEqual(["normal.json"]);

    // On POSIX, a colon-named file planted on disk must also be rejected during walkFiles.
    if (process.platform !== "win32") {
      const colonOnDisk = path.join(memoryRoot, "planted:stream.json");
      await fs.writeFile(colonOnDisk, '{"x":1}\n', "utf8");
      const walked: string[] = [];
      await expect(
        (async () => {
          for await (const file of walkFiles(memoryRoot)) {
            walked.push(file);
          }
        })(),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      expect(walked).not.toContain(colonOnDisk);
    }
  });

  it("allows valid Windows drive-letter root paths while rejecting colons after the drive prefix", () => {
    const validPaths = [
      "C:\\Users\\alice\\memory\\state.json",
      "C:/Users/alice/memory/state.json",
      "d:\\memory\\nested\\checkpoint.json",
      "\\\\?\\C:\\Users\\alice\\memory\\state.json",
      "\\\\.\\C:\\Users\\alice\\memory\\state.json",
      "\\\\?\\UNC\\server\\share\\memory\\state.json",
      "C:\\",
      "C:",
      "/var/tmp/memory/state.json",
    ];
    for (const validPath of validPaths) {
      expect(hasUnsafeAlternateDataStream(validPath)).toBe(false);
      expect(() =>
        assertNoAlternateDataStream(validPath, "Unsafe Memory file path"),
      ).not.toThrow();
    }

    const unsafePaths = [
      "C:\\Users\\alice\\memory\\normal.json:hidden",
      "C:\\Users\\alice\\memory\\normal.json:evil",
      "C:\\Users\\alice\\memory\\normal.json:hidden:$DATA",
      "C:\\Users\\alice\\memory\\sub:ads\\state.json",
      "\\\\?\\C:\\Users\\alice\\memory\\state.json:hidden",
      "\\\\?\\UNC\\server\\share\\memory\\state.json:ads",
      "normal.json:hidden:$DATA",
      "sub:ads/file.json",
      "C:relative-or-ads.json",
      "a:hidden",
      "C::",
      "C:\\:",
    ];
    for (const unsafePath of unsafePaths) {
      expect(hasUnsafeAlternateDataStream(unsafePath)).toBe(true);
      expect(() =>
        assertNoAlternateDataStream(unsafePath, "Unsafe Memory file path"),
      ).toThrow(UnsafeDirectoryError);
    }
  });

  it("refuses to accept or overwrite a hardlinked pre-existing corrupt snapshot occupant", async () => {
    const corruptTarget = path.join(memoryRoot, "damaged.json");
    const corruptBytes = Buffer.from("{damaged-json", "utf8");
    await fs.writeFile(corruptTarget, corruptBytes);

    const outsideMatching = path.join(outsideDir, "outside-copy.json");
    await fs.writeFile(outsideMatching, corruptBytes);
    const digest = createHash("sha256")
      .update(corruptBytes)
      .digest("hex")
      .slice(0, 16);
    const snapshotPath = `${corruptTarget}.corrupt.${digest}`;
    await fs.link(outsideMatching, snapshotPath);

    const result = await readRecoverableJsonFile(
      corruptTarget,
      () => undefined,
      { rootDir: memoryRoot },
    );
    expect(result).toEqual({ status: "corrupt", reason: "invalid_json" });
    expect(
      Buffer.compare(await fs.readFile(outsideMatching), corruptBytes),
    ).toBe(0);
  });
});
