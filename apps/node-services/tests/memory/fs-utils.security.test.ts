import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectAndPersistDaily,
  ensureDailyCollection,
  type DailyOptions,
} from "../../src/memory/daily-cli.js";
import {
  UnsafeDirectoryError,
  withDirectoryLock,
} from "../../src/memory/filesystem-lock.js";
import {
  MAX_COLLECTION_JSON_BYTES,
  MAX_RECOVERABLE_JSON_BYTES,
  MEMORY_REVISION_FILE,
  markMemoryChanged,
  readJsonFile,
  readRecoverableJsonFile,
  walkFiles,
  writeAtomicJsonFile,
  writeTextFile,
} from "../../src/memory/fs-utils.js";
import {
  readSessionlyCheckpoint,
  sessionlyCheckpointPath,
  writeSessionlyCheckpoint,
} from "../../src/memory/sessionly-checkpoint.js";
import { symlinkDirectory, trySymlinkFile } from "./symlink-directory.js";

const SECRET_TOKEN = "sk-live-secret-98765";
const SECRET_CONTENT = `PRIVATE_KEY_OUTSIDE_MEMORY_ROOT=${SECRET_TOKEN}\n`;

async function listCorruptAndTempFiles(directory: string): Promise<string[]> {
  const entries = await fs.readdir(directory).catch(() => []);
  return entries.filter(
    (name) => name.includes(".corrupt.") || name.endsWith(".tmp"),
  );
}

describe("Memory fs-utils symlink, FIFO, boundary, and size security hardening", () => {
  let memoryRoot: string;
  let outsideDir: string;

  beforeEach(async () => {
    memoryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "memory-sec-root-"));
    outsideDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "memory-sec-outside-"),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(memoryRoot, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  });

  it("blocks symlinked checkpoint secret exfiltration into .corrupt.* snapshots in readRecoverableJsonFile", async (ctx) => {
    const secretFile = path.join(outsideDir, "secret.env");
    await fs.writeFile(secretFile, SECRET_CONTENT, "utf8");
    const linkPath = path.join(memoryRoot, "sessionly-checkpoint.json");
    if (!(await trySymlinkFile(secretFile, linkPath))) {
      ctx.skip();
      return;
    }

    const parseAny = (value: unknown) => value;
    for (const options of [undefined, { rootDir: memoryRoot }] as const) {
      let thrown: unknown;
      try {
        await readRecoverableJsonFile(linkPath, parseAny, options);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(UnsafeDirectoryError);
      expect(String(thrown)).not.toContain(SECRET_TOKEN);
      expect(String(thrown)).not.toContain("PRIVATE_KEY_OUTSIDE_MEMORY_ROOT");
    }

    expect(await listCorruptAndTempFiles(memoryRoot)).toEqual([]);
    expect(await listCorruptAndTempFiles(outsideDir)).toEqual([]);
    expect(await fs.readFile(secretFile, "utf8")).toBe(SECRET_CONTENT);

    // Dangling symlink must also fail closed rather than returning missing.
    const danglingLink = path.join(memoryRoot, "dangling-checkpoint.json");
    if (
      await trySymlinkFile(path.join(outsideDir, "absent.env"), danglingLink)
    ) {
      await expect(
        readRecoverableJsonFile(danglingLink, parseAny, {
          rootDir: memoryRoot,
        }),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      expect(await listCorruptAndTempFiles(memoryRoot)).toEqual([]);
    }
  });

  it("blocks symlinked parent directory escapes in readRecoverableJsonFile with zero .corrupt.* written", async (ctx) => {
    const outsideCheckpoint = path.join(outsideDir, "checkpoint.json");
    await fs.writeFile(outsideCheckpoint, SECRET_CONTENT, "utf8");
    const outsideNestedDir = path.join(outsideDir, "nested");
    await fs.mkdir(outsideNestedDir, { recursive: true });
    await fs.writeFile(
      path.join(outsideNestedDir, "checkpoint.json"),
      SECRET_CONTENT,
      "utf8",
    );

    const linkedSubdir = path.join(memoryRoot, "escaped");
    if (!(await symlinkDirectory(outsideDir, linkedSubdir, ctx))) return;

    const parseAny = (value: unknown) => value;

    // 1. Direct parent is a symlink (even without rootDir or directory lock).
    await expect(
      readRecoverableJsonFile(
        path.join(linkedSubdir, "checkpoint.json"),
        parseAny,
      ),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);

    // 2. Deeper ancestor symlink caught via explicit rootDir.
    await expect(
      readRecoverableJsonFile(
        path.join(linkedSubdir, "nested", "checkpoint.json"),
        parseAny,
        { rootDir: memoryRoot },
      ),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);

    // 3. Deeper ancestor symlink caught via active withDirectoryLock scope.
    await expect(
      withDirectoryLock(memoryRoot, () =>
        readRecoverableJsonFile(
          path.join(linkedSubdir, "nested", "checkpoint.json"),
          parseAny,
        ),
      ),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);

    // 4. Nonexistent subdirectory under a symlinked parent fails closed rather than missing.
    await expect(
      readRecoverableJsonFile(
        path.join(linkedSubdir, "missing", "checkpoint.json"),
        parseAny,
      ),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);

    // 5. High-level readSessionlyCheckpoint enforces rootDir across nested segments.
    const cpInput = {
      date: "2026-10-18",
      memorySubjectKey: "agent_sec",
      roomId: "room_1",
    };
    const cpPath = sessionlyCheckpointPath(memoryRoot, cpInput);
    const checkpointsDir = path.dirname(cpPath);
    await fs.mkdir(path.dirname(checkpointsDir), { recursive: true });
    if (await symlinkDirectory(outsideDir, checkpointsDir, ctx)) {
      await fs.writeFile(
        path.join(outsideDir, path.basename(cpPath)),
        SECRET_CONTENT,
        "utf8",
      );
      await expect(
        readSessionlyCheckpoint(memoryRoot, cpInput),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    }

    expect(await listCorruptAndTempFiles(memoryRoot)).toEqual([]);
    expect(await listCorruptAndTempFiles(outsideDir)).toEqual([]);
    expect(await listCorruptAndTempFiles(outsideNestedDir)).toEqual([]);
  });

  it("blocks parent directory symlink escape in writeAtomicJsonFile inside withDirectoryLock and with explicit rootDir", async (ctx) => {
    const linkedSubdir = path.join(memoryRoot, "escaped");
    if (!(await symlinkDirectory(outsideDir, linkedSubdir, ctx))) return;

    // 1. Inside withDirectoryLock(memoryRoot, ...): direct symlinked parent dir.
    await expect(
      withDirectoryLock(memoryRoot, () =>
        writeAtomicJsonFile(path.join(linkedSubdir, "state.json"), {
          escaped: true,
        }),
      ),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    await expect(
      fs.access(path.join(outsideDir, "state.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });

    // 2. Inside withDirectoryLock(memoryRoot, ...): nested nonexistent dir under symlink.
    await expect(
      withDirectoryLock(memoryRoot, () =>
        writeAtomicJsonFile(path.join(linkedSubdir, "deep", "state.json"), {
          escaped: true,
        }),
      ),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    await expect(
      fs.access(path.join(outsideDir, "deep")),
    ).rejects.toMatchObject({ code: "ENOENT" });

    // 3. Inside withDirectoryLock(memoryRoot, ...): path escaping locked directory via outside path.
    await expect(
      withDirectoryLock(memoryRoot, () =>
        writeAtomicJsonFile(path.join(outsideDir, "direct-escape.json"), {
          escaped: true,
        }),
      ),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    await expect(
      fs.access(path.join(outsideDir, "direct-escape.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });

    // 4. Outside lock, without rootDir: symlinked parent and nonexistent child under symlink.
    await expect(
      writeAtomicJsonFile(path.join(linkedSubdir, "state.json"), {
        escaped: true,
      }),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    await expect(
      writeAtomicJsonFile(path.join(linkedSubdir, "uncreated", "state.json"), {
        escaped: true,
      }),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    await expect(
      fs.access(path.join(outsideDir, "uncreated")),
    ).rejects.toMatchObject({ code: "ENOENT" });

    // 5. Explicit memoryRoot catches nested ancestor symlinks even when subdir already exists outside.
    const existingOutsideNested = path.join(outsideDir, "preexisting");
    await fs.mkdir(existingOutsideNested, { recursive: true });
    await expect(
      writeAtomicJsonFile(
        path.join(linkedSubdir, "preexisting", "state.json"),
        { escaped: true },
        memoryRoot,
      ),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    await expect(
      fs.access(path.join(existingOutsideNested, "state.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });

    // 6. writeSessionlyCheckpoint blocks symlinked ancestor under memoryRoot.
    const cpInput = {
      date: "2026-10-18",
      memorySubjectKey: "agent_write_sec",
      roomId: "room_1",
      lastMessage: {
        messageId: "msg_1",
        createdAt: "2026-10-18T02:00:00Z",
      },
    };
    const cpPath = sessionlyCheckpointPath(memoryRoot, cpInput);
    const checkpointsDir = path.dirname(cpPath);
    await fs.mkdir(path.dirname(checkpointsDir), { recursive: true });
    if (await symlinkDirectory(outsideDir, checkpointsDir, ctx)) {
      await expect(
        writeSessionlyCheckpoint(memoryRoot, cpInput),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      await expect(
        fs.access(path.join(outsideDir, path.basename(cpPath))),
      ).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("blocks symlinked target file in writeAtomicJsonFile and markMemoryChanged, leaving outside victim untouched", async (ctx) => {
    const victimFile = path.join(outsideDir, "victim.json");
    const victimPayload = '{"victim":true}\n';
    await fs.writeFile(victimFile, victimPayload, "utf8");

    const linkTarget = path.join(memoryRoot, "state.json");
    if (!(await trySymlinkFile(victimFile, linkTarget))) {
      ctx.skip();
      return;
    }

    await expect(
      writeAtomicJsonFile(linkTarget, { overwritten: true }),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    await expect(
      withDirectoryLock(memoryRoot, () =>
        writeAtomicJsonFile(linkTarget, { overwritten: true }),
      ),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);

    expect(await fs.readFile(victimFile, "utf8")).toBe(victimPayload);
    expect((await fs.lstat(linkTarget)).isSymbolicLink()).toBe(true);
    expect(await listCorruptAndTempFiles(memoryRoot)).toEqual([]);

    // TOCTOU: target swapped to a symlink during temp sync is rejected before rename.
    const racedTarget = path.join(memoryRoot, "raced-state.json");
    const realOpen = fs.open.bind(fs);
    const renameSpy = vi.spyOn(fs, "rename");
    const openSpy = vi
      .spyOn(fs, "open")
      .mockImplementation(async (filePath, flags, mode) => {
        const handle = await realOpen(filePath, flags, mode);
        if (typeof filePath === "string" && filePath.endsWith(".tmp")) {
          const realSync = handle.sync.bind(handle);
          handle.sync = async () => {
            await realSync();
            await fs.symlink(victimFile, racedTarget, "file");
          };
        }
        return handle;
      });
    try {
      await expect(
        writeAtomicJsonFile(racedTarget, { raced: true }, memoryRoot),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    } finally {
      openSpy.mockRestore();
    }
    expect(renameSpy).not.toHaveBeenCalled();
    expect(await fs.readFile(victimFile, "utf8")).toBe(victimPayload);
    expect((await fs.lstat(racedTarget)).isSymbolicLink()).toBe(true);
    expect(await listCorruptAndTempFiles(memoryRoot)).toEqual([]);

    // markMemoryChanged also rejects a symlinked memory.revision leaf.
    const agentWorkspace = path.join(memoryRoot, "agent_rev");
    await fs.mkdir(agentWorkspace, { recursive: true });
    const revLink = path.join(agentWorkspace, MEMORY_REVISION_FILE);
    if (await trySymlinkFile(victimFile, revLink)) {
      await expect(
        markMemoryChanged(memoryRoot, "agent_rev"),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      expect(await fs.readFile(victimFile, "utf8")).toBe(victimPayload);
      expect((await fs.lstat(revLink)).isSymbolicLink()).toBe(true);
    }
  });

  it("preserves legitimate corrupt JSON snapshots and round-trips valid regular files cleanly", async () => {
    const parseState = (
      value: unknown,
    ): { ok: true; step: number } | undefined =>
      typeof value === "object" &&
      value !== null &&
      "ok" in value &&
      (value as { ok?: unknown }).ok === true &&
      "step" in value &&
      typeof (value as { step?: unknown }).step === "number"
        ? { ok: true, step: (value as { step: number }).step }
        : undefined;

    // 1. Legitimate corrupt regular file preserves .corrupt.<hash> and returns status: "corrupt".
    const corruptPath = path.join(memoryRoot, "nested", "corrupt.json");
    await fs.mkdir(path.dirname(corruptPath), { recursive: true });
    const corruptBytes = Buffer.from('{"ok":true,"step":', "utf8");
    await fs.writeFile(corruptPath, corruptBytes);
    const expectedDigest = createHash("sha256")
      .update(corruptBytes)
      .digest("hex")
      .slice(0, 16);
    const expectedSnap = `${corruptPath}.corrupt.${expectedDigest}`;

    const corruptResult = await readRecoverableJsonFile(
      corruptPath,
      parseState,
      { rootDir: memoryRoot },
    );
    expect(corruptResult).toEqual({
      status: "corrupt",
      reason: "invalid_json",
      quarantinedPath: expectedSnap,
    });
    expect(Buffer.compare(await fs.readFile(expectedSnap), corruptBytes)).toBe(
      0,
    );

    // 2. Legitimate writeAtomicJsonFile + readRecoverableJsonFile round-trip (direct and locked).
    const validPath = path.join(memoryRoot, "deep", "state.json");
    await writeAtomicJsonFile(validPath, { ok: true, step: 1 }, memoryRoot);
    expect(
      await readRecoverableJsonFile(validPath, parseState, {
        rootDir: memoryRoot,
      }),
    ).toEqual({
      status: "valid",
      value: { ok: true, step: 1 },
    });

    await withDirectoryLock(memoryRoot, async () => {
      await writeAtomicJsonFile(validPath, { ok: true, step: 2 });
      expect(await readRecoverableJsonFile(validPath, parseState)).toEqual({
        status: "valid",
        value: { ok: true, step: 2 },
      });
    });
  });

  it("fails closed on oversized files, streaming overgrowth, directories, FIFOs, and TOCTOU swaps without creating .corrupt.* snapshots", async () => {
    const parseAny = (value: unknown) => value;

    // 1. Directory target fails closed with EISDIR and zero .corrupt.* files.
    const dirTarget = path.join(memoryRoot, "dir-target.json");
    await fs.mkdir(dirTarget, { recursive: true });
    await expect(
      readRecoverableJsonFile(dirTarget, parseAny, { rootDir: memoryRoot }),
    ).rejects.toMatchObject({ code: "EISDIR" });

    // 2. Oversized regular file exceeding default MAX_RECOVERABLE_JSON_BYTES (sparse file).
    const hugeTarget = path.join(memoryRoot, "huge.json");
    await fs.writeFile(hugeTarget, "{", "utf8");
    await fs.truncate(hugeTarget, MAX_RECOVERABLE_JSON_BYTES + 1);
    await expect(
      readRecoverableJsonFile(hugeTarget, parseAny, { rootDir: memoryRoot }),
    ).rejects.toMatchObject({ code: "EFBIG" });

    // 3. Regular file exceeding custom maxBytes fails closed without snapshot.
    const cappedTarget = path.join(memoryRoot, "capped.json");
    await fs.writeFile(cappedTarget, "{".repeat(65), "utf8");
    await expect(
      readRecoverableJsonFile(cappedTarget, parseAny, {
        rootDir: memoryRoot,
        maxBytes: 64,
      }),
    ).rejects.toMatchObject({ code: "EFBIG" });

    // 4. Streaming read cap rejects when fstat.size under-reports (e.g., growing file).
    const growingTarget = path.join(memoryRoot, "growing.json");
    await fs.writeFile(growingTarget, "{".repeat(128), "utf8");
    const realLstat = fs.lstat.bind(fs);
    const realOpen = fs.open.bind(fs);
    const lstatSpy = vi
      .spyOn(fs, "lstat")
      .mockImplementation(async (candidate, options) => {
        const stat = await realLstat(candidate, options as never);
        if (
          typeof candidate === "string" &&
          path.basename(candidate) === "growing.json" &&
          typeof stat.size === "bigint"
        ) {
          return Object.assign(
            Object.create(Object.getPrototypeOf(stat)),
            stat,
            {
              size: 0n,
            },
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
          path.basename(candidate) === "growing.json"
        ) {
          const realHandleStat = handle.stat.bind(handle);
          handle.stat = (async (opts?: { bigint?: boolean }) => {
            const stat = await realHandleStat(opts as never);
            if (typeof stat.size === "bigint") {
              return Object.assign(
                Object.create(Object.getPrototypeOf(stat)),
                stat,
                { size: 0n },
              );
            }
            return stat;
          }) as typeof handle.stat;
        }
        return handle;
      });
    try {
      await expect(
        readRecoverableJsonFile(growingTarget, parseAny, {
          rootDir: memoryRoot,
          maxBytes: 32,
        }),
      ).rejects.toMatchObject({ code: "EFBIG" });
    } finally {
      lstatSpy.mockRestore();
      openSpy.mockRestore();
    }

    // 5. TOCTOU inode swap between lstat/canonicalRealFile and fstat fails closed.
    const toctouTarget = path.join(memoryRoot, "toctou.json");
    await fs.writeFile(toctouTarget, "{corrupt", "utf8");
    const toctouSpy = vi
      .spyOn(fs, "open")
      .mockImplementationOnce(async (candidate, flags, mode) => {
        const handle = await realOpen(candidate, flags, mode);
        const realHandleStat = handle.stat.bind(handle);
        handle.stat = (async (opts?: { bigint?: boolean }) => {
          const stat = await realHandleStat(opts as never);
          if (typeof stat.ino === "bigint") {
            return Object.assign(
              Object.create(Object.getPrototypeOf(stat)),
              stat,
              { ino: stat.ino + 1n },
            );
          }
          return stat;
        }) as typeof handle.stat;
        return handle;
      });
    try {
      await expect(
        readRecoverableJsonFile(toctouTarget, parseAny, {
          rootDir: memoryRoot,
        }),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    } finally {
      toctouSpy.mockRestore();
    }

    // 6. Real POSIX FIFO fails closed immediately without hanging or creating snapshots.
    if (process.platform !== "win32") {
      const fifoPath = path.join(memoryRoot, "named.fifo");
      await promisify(execFile)("mkfifo", [fifoPath]);
      await expect(
        readRecoverableJsonFile(fifoPath, parseAny, { rootDir: memoryRoot }),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      await expect(
        readJsonFile(fifoPath, { rootDir: memoryRoot }),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    }

    expect(await listCorruptAndTempFiles(memoryRoot)).toEqual([]);
  });

  it("hardens sibling helpers (readJsonFile, writeTextFile, walkFiles) and preserveCorruptSnapshot parent swaps", async (ctx) => {
    const secretFile = path.join(outsideDir, "secret.json");
    await fs.writeFile(secretFile, '{"secret":"sk-live-secret-98765"}\n');
    const linkJson = path.join(memoryRoot, "linked.json");
    if (!(await trySymlinkFile(secretFile, linkJson))) {
      ctx.skip();
      return;
    }

    // 1. readJsonFile rejects symlinked target and oversized files.
    await expect(readJsonFile(linkJson)).rejects.toBeInstanceOf(
      UnsafeDirectoryError,
    );
    await expect(
      readJsonFile(linkJson, { rootDir: memoryRoot }),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);

    const bigJson = path.join(memoryRoot, "big.json");
    await fs.writeFile(bigJson, JSON.stringify({ data: "x".repeat(100) }));
    await expect(
      readJsonFile(bigJson, { rootDir: memoryRoot, maxBytes: 32 }),
    ).rejects.toMatchObject({ code: "EFBIG" });

    // 2. writeTextFile rejects symlinked parent dir and symlinked target even without memoryRoot.
    const victimText = path.join(outsideDir, "victim.txt");
    await fs.writeFile(victimText, "original\n", "utf8");
    const linkText = path.join(memoryRoot, "note.md");
    if (await trySymlinkFile(victimText, linkText)) {
      await expect(
        writeTextFile(linkText, "overwritten"),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      expect(await fs.readFile(victimText, "utf8")).toBe("original\n");
    }

    const linkedDir = path.join(memoryRoot, "linked-dir");
    if (await symlinkDirectory(outsideDir, linkedDir, ctx)) {
      await expect(
        writeTextFile(path.join(linkedDir, "escaped.md"), "escaped"),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      await expect(
        fs.access(path.join(outsideDir, "escaped.md")),
      ).rejects.toMatchObject({ code: "ENOENT" });

      // 3. walkFiles rejects a symlinked root directory instead of walking outside files.
      const walked: string[] = [];
      await expect(
        (async () => {
          for await (const file of walkFiles(linkedDir)) {
            walked.push(file);
          }
        })(),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      expect(walked).toEqual([]);
    }

    // 4. preserveCorruptSnapshot fails closed if parent directory is swapped to a symlink after read.
    const swappableDir = path.join(memoryRoot, "swappable");
    await fs.mkdir(swappableDir, { recursive: true });
    const corruptFile = path.join(swappableDir, "state.json");
    await fs.writeFile(corruptFile, "{corrupt", "utf8");
    const parseUndefined = vi.fn(() => undefined);
    const realOpen = fs.open.bind(fs);
    const swapSpy = vi
      .spyOn(fs, "open")
      .mockImplementationOnce(async (candidate, flags, mode) => {
        const handle = await realOpen(candidate, flags, mode);
        const realClose = handle.close.bind(handle);
        handle.close = async () => {
          await realClose();
          await fs.rm(swappableDir, { recursive: true, force: true });
          await fs.symlink(
            outsideDir,
            swappableDir,
            process.platform === "win32" ? "junction" : "dir",
          );
        };
        return handle;
      });
    try {
      await expect(
        readRecoverableJsonFile(corruptFile, parseUndefined, {
          rootDir: memoryRoot,
        }),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    } finally {
      swapSpy.mockRestore();
    }
    expect(parseUndefined).not.toHaveBeenCalled();
    expect(await listCorruptAndTempFiles(outsideDir)).toEqual([]);
  });

  it("handles concurrent atomic JSON publishes alongside readJsonFile and readRecoverableJsonFile without false UnsafeDirectoryError", async () => {
    const targetName = "concurrent-collection.json";
    const target = path.join(memoryRoot, targetName);
    await writeAtomicJsonFile(target, { seq: 0, ok: true }, memoryRoot);

    const parseSeq = (value: unknown): { seq: number; ok: true } | undefined =>
      typeof value === "object" &&
      value !== null &&
      "ok" in value &&
      (value as { ok?: unknown }).ok === true &&
      "seq" in value &&
      typeof (value as { seq?: unknown }).seq === "number"
        ? { seq: (value as { seq: number }).seq, ok: true }
        : undefined;

    // 1. Deterministic lstat -> atomic replace -> open window for readJsonFile.
    const realOpen = fs.open.bind(fs);
    let replacedBeforeJsonOpen = false;
    const jsonOpenSpy = vi
      .spyOn(fs, "open")
      .mockImplementation(async (candidate, flags, mode) => {
        if (
          !replacedBeforeJsonOpen &&
          typeof candidate === "string" &&
          path.basename(candidate) === targetName
        ) {
          replacedBeforeJsonOpen = true;
          await writeAtomicJsonFile(target, { seq: 1, ok: true }, memoryRoot);
        }
        return realOpen(candidate, flags, mode);
      });
    try {
      expect(
        await readJsonFile<{ seq: number; ok: true }>(target, {
          rootDir: memoryRoot,
        }),
      ).toEqual({ seq: 1, ok: true });
    } finally {
      jsonOpenSpy.mockRestore();
    }
    expect(replacedBeforeJsonOpen).toBe(true);

    // 2. Deterministic lstat -> atomic replace -> open window for readRecoverableJsonFile.
    let replacedBeforeRecoverableOpen = false;
    const recoverableOpenSpy = vi
      .spyOn(fs, "open")
      .mockImplementation(async (candidate, flags, mode) => {
        if (
          !replacedBeforeRecoverableOpen &&
          typeof candidate === "string" &&
          path.basename(candidate) === targetName
        ) {
          replacedBeforeRecoverableOpen = true;
          await writeAtomicJsonFile(target, { seq: 2, ok: true }, memoryRoot);
        }
        return realOpen(candidate, flags, mode);
      });
    try {
      expect(
        await readRecoverableJsonFile(target, parseSeq, {
          rootDir: memoryRoot,
        }),
      ).toEqual({ status: "valid", value: { seq: 2, ok: true } });
    } finally {
      recoverableOpenSpy.mockRestore();
    }
    expect(replacedBeforeRecoverableOpen).toBe(true);

    // 3. Deterministic lstat -> atomic replace -> realpath window inside canonicalRealFile.
    const realRealpath = fs.realpath.bind(fs);
    let replacedDuringCanonical = false;
    const realpathSpy = vi
      .spyOn(fs, "realpath")
      .mockImplementation(async (candidate, options) => {
        if (
          !replacedDuringCanonical &&
          typeof candidate === "string" &&
          path.basename(candidate) === targetName
        ) {
          replacedDuringCanonical = true;
          await writeAtomicJsonFile(target, { seq: 3, ok: true }, memoryRoot);
        }
        return realRealpath(candidate, options as never);
      });
    try {
      expect(
        await readJsonFile<{ seq: number; ok: true }>(target, {
          rootDir: memoryRoot,
        }),
      ).toEqual({ seq: 3, ok: true });
    } finally {
      realpathSpy.mockRestore();
    }
    expect(replacedDuringCanonical).toBe(true);

    // 4. Interleaved concurrent publish + read loop observing multiple live seq values.
    let publishing = true;
    let publishCount = 3;
    let publisherDone = false;
    let publisherError: Error | undefined;
    let publishWaiter:
      | {
          readonly resolve: () => void;
          readonly reject: (error: Error) => void;
        }
      | undefined;
    const waitForPublishTick = async (): Promise<void> => {
      if (publisherError !== undefined) {
        throw publisherError;
      }
      if (publisherDone) {
        throw new Error("Publisher exited before wave completed");
      }
      await new Promise<void>((resolve, reject) => {
        publishWaiter = { resolve, reject };
      });
    };
    const publisher = (async () => {
      try {
        while (publishing || publishCount < 83) {
          publishCount += 1;
          await writeAtomicJsonFile(
            target,
            { seq: publishCount, ok: true },
            memoryRoot,
          );
          const pending = publishWaiter;
          publishWaiter = undefined;
          pending?.resolve();
        }
      } catch (error) {
        const failure =
          error instanceof Error ? error : new Error(String(error));
        publisherError = failure;
        const pending = publishWaiter;
        publishWaiter = undefined;
        pending?.reject(failure);
      } finally {
        publisherDone = true;
        const pending = publishWaiter;
        publishWaiter = undefined;
        pending?.reject(new Error("Publisher exited before wave completed"));
      }
    })();

    const readValues: Array<{ seq: number; ok: true }> = [];
    const recoverableValues: Array<{
      readonly status: "valid";
      readonly value: { seq: number; ok: true };
    }> = [];
    try {
      for (let wave = 0; wave < 10; wave += 1) {
        await waitForPublishTick();
        const waveJson: Promise<{ seq: number; ok: true }>[] = [];
        const waveRecoverable: Promise<{
          readonly status: "valid";
          readonly value: { seq: number; ok: true };
        }>[] = [];
        for (let i = 0; i < 30; i += 1) {
          if (i % 3 === 0) {
            waveRecoverable.push(
              readRecoverableJsonFile(target, parseSeq, {
                rootDir: memoryRoot,
              }) as Promise<{
                readonly status: "valid";
                readonly value: { seq: number; ok: true };
              }>,
            );
          } else {
            waveJson.push(
              readJsonFile<{ seq: number; ok: true }>(target, {
                rootDir: memoryRoot,
              }),
            );
          }
        }
        const [waveJsonResults, waveRecoverableResults] = await Promise.all([
          Promise.all(waveJson),
          Promise.all(waveRecoverable),
        ]);
        readValues.push(...waveJsonResults);
        recoverableValues.push(...waveRecoverableResults);
      }
    } finally {
      publishing = false;
      await publisher;
    }
    if (publisherError !== undefined) {
      throw publisherError;
    }

    expect(publishCount).toBeGreaterThanOrEqual(83);
    expect(readValues).toHaveLength(200);
    expect(recoverableValues).toHaveLength(100);
    const seenSeqs = new Set<number>();
    for (const value of readValues) {
      expect(value.ok).toBe(true);
      expect(value.seq).toBeGreaterThanOrEqual(3);
      expect(value.seq).toBeLessThanOrEqual(publishCount);
      seenSeqs.add(value.seq);
    }
    for (const result of recoverableValues) {
      expect(result.status).toBe("valid");
      expect(result.value.ok).toBe(true);
      seenSeqs.add(result.value.seq);
    }
    expect(seenSeqs.size).toBeGreaterThan(1);
    expect(Math.max(...seenSeqs)).toBeGreaterThan(3);
    expect(await listCorruptAndTempFiles(memoryRoot)).toEqual([]);
  });

  it("enforces unified read/write JSON byte caps while supporting >16 MiB daily collection bundles", async () => {
    // 1. Default 16 MiB boundary enforced identically on write and read.
    const defaultCapPath = path.join(memoryRoot, "default-cap.json");
    const overDefaultPayload = {
      blob: "a".repeat(MAX_RECOVERABLE_JSON_BYTES),
    };
    await expect(
      writeAtomicJsonFile(defaultCapPath, overDefaultPayload, memoryRoot),
    ).rejects.toMatchObject({ code: "EFBIG" });
    await expect(fs.access(defaultCapPath)).rejects.toMatchObject({
      code: "ENOENT",
    });

    // 2. Custom maxBytes boundary enforced identically on write and read.
    const customCapPath = path.join(memoryRoot, "custom-cap.json");
    await expect(
      writeAtomicJsonFile(
        customCapPath,
        { text: "x".repeat(128) },
        { rootDir: memoryRoot, maxBytes: 64 },
      ),
    ).rejects.toMatchObject({ code: "EFBIG" });
    await expect(fs.access(customCapPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await writeAtomicJsonFile(
      customCapPath,
      { text: "ok" },
      { rootDir: memoryRoot, maxBytes: 64 },
    );
    expect(
      await readJsonFile<{ text: string }>(customCapPath, {
        rootDir: memoryRoot,
        maxBytes: 64,
      }),
    ).toEqual({ text: "ok" });
    await expect(
      readJsonFile(customCapPath, { rootDir: memoryRoot, maxBytes: 8 }),
    ).rejects.toMatchObject({ code: "EFBIG" });
    await expect(
      readRecoverableJsonFile(customCapPath, (value) => value, {
        rootDir: memoryRoot,
        maxBytes: 8,
      }),
    ).rejects.toMatchObject({ code: "EFBIG" });

    // 3. Multi-session >18 MiB daily collection.json round-trips cleanly via collectAndPersistDaily -> ensureDailyCollection.
    expect(MAX_COLLECTION_JSON_BYTES).toBeGreaterThan(18 * 1024 * 1024);
    const date = "2026-10-18";
    const subjectKey = "agent_large_daily";
    const sessionsDir = path.join(
      memoryRoot,
      subjectKey,
      "memory-state",
      "evidence",
      date,
      "sessions",
    );
    await fs.mkdir(sessionsDir, { recursive: true });
    const bodyChunk = "A".repeat(600_000);
    for (let i = 0; i < 32; i += 1) {
      const roomId = `room_${String(i).padStart(2, "0")}`;
      const content = `---\ntype: Session Evidence\ntitle: "Room ${i}"\ndate: ${date}\nsource_kind: room\nsources:\n  - resource: teamhub://rooms/${roomId}/messages\n---\n\n${bodyChunk}\n`;
      await fs.writeFile(path.join(sessionsDir, `${roomId}.md`), content);
    }
    const dailyOptions: DailyOptions = {
      date,
      memoryRoot,
      memorySubjectKey: subjectKey,
      concurrency: 1,
      subject: {
        tenantId: "tenant_1",
        agentActorId: "actor_agent_large",
        agentManagementId: subjectKey,
        agentDisplayName: "Large Daily Agent",
        representedHumanActorId: "actor_human",
        representedHumanDisplayName: "Human",
        representedHumanAccountId: "acct_human",
        memorySubjectKey: subjectKey,
      },
    };
    const published = await collectAndPersistDaily(dailyOptions, false);
    const collectionPath = path.join(
      memoryRoot,
      "updates",
      "daily",
      date,
      subjectKey,
      "collection.json",
    );
    const stat = await fs.stat(collectionPath);
    expect(stat.size).toBeGreaterThan(18 * 1024 * 1024);
    const reloaded = await ensureDailyCollection(dailyOptions);
    expect(reloaded.sessionFiles).toHaveLength(32);
    expect(reloaded.generatedAt).toBe(published.generatedAt);
    expect(await listCorruptAndTempFiles(memoryRoot)).toEqual([]);
  });

  it("ignores subdirectories removed mid-walk in walkFiles while still propagating EACCES", async () => {
    const dirA = path.join(memoryRoot, "a");
    const dirB = path.join(memoryRoot, "b");
    const dirC = path.join(memoryRoot, "c");
    await fs.mkdir(dirA, { recursive: true });
    await fs.mkdir(dirB, { recursive: true });
    await fs.mkdir(dirC, { recursive: true });
    await fs.writeFile(path.join(dirA, "first.md"), "first\n", "utf8");
    await fs.writeFile(path.join(dirB, "vanish.md"), "vanish\n", "utf8");
    await fs.writeFile(path.join(dirC, "last.md"), "last\n", "utf8");

    const visited: string[] = [];
    let removed = false;
    for await (const file of walkFiles(memoryRoot)) {
      visited.push(path.relative(memoryRoot, file).split(path.sep).join("/"));
      if (!removed) {
        removed = true;
        // Remove an unvisited sibling directory mid-walk.
        const toRemove = file.includes(`${path.sep}b${path.sep}`) ? dirC : dirB;
        await fs.rm(toRemove, { recursive: true, force: true });
      }
    }
    expect(visited.length).toBeGreaterThanOrEqual(2);
    expect(visited.some((rel) => rel === "a/first.md")).toBe(true);

    // EACCES on a subdirectory still propagates.
    const deniedDir = path.join(memoryRoot, "denied");
    await fs.mkdir(deniedDir, { recursive: true });
    const realReaddir = fs.readdir.bind(fs);
    vi.spyOn(fs, "readdir").mockImplementation(((target, ...rest) => {
      if (typeof target === "string" && target === deniedDir) {
        return Promise.reject(
          Object.assign(new Error("permission denied"), { code: "EACCES" }),
        );
      }
      return (realReaddir as (...args: unknown[]) => Promise<unknown>)(
        target,
        ...rest,
      );
    }) as typeof fs.readdir);
    await expect(
      (async () => {
        for await (const file of walkFiles(memoryRoot)) {
          void file;
        }
      })(),
    ).rejects.toMatchObject({ code: "EACCES" });
  });
});
