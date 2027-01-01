import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { comparablePath } from "../../src/memory/filesystem-lock.js";

const { stagePocketNoteMock } = vi.hoisted(() => ({
  stagePocketNoteMock: vi.fn(async () => false),
}));

vi.mock("../../src/memory/pocket-note-source.js", () => ({
  stagePocketNote: stagePocketNoteMock,
}));

import {
  readRecoverableJsonFile,
  WINDOWS_RENAME_MAX_ATTEMPTS,
  writeAtomicJsonFile,
} from "../../src/memory/fs-utils.js";
import {
  memoryLogger,
  setMemoryLogger,
} from "../../src/memory/run-telemetry.js";
import {
  readSessionlyCheckpoint,
  sessionlyCheckpointPath,
} from "../../src/memory/sessionly-checkpoint.js";

const DATE = "2026-10-18";
const SUBJECT_KEY = "agent_alice";
const ROOM_FILE = `---\ntype: Session Evidence\ntitle: "Launch room"\ndate: ${DATE}\nsource_kind: room\nsources:\n  - resource: teamhub://rooms/room_a/messages\n---\n\n# Launch room\n\nShip the release.\n`;

function expectedSnapshotPath(filePath: string, rawBytes: Buffer): string {
  const digest = createHash("sha256")
    .update(rawBytes)
    .digest("hex")
    .slice(0, 16);
  return `${filePath}.corrupt.${digest}`;
}

describe("Memory atomic JSON durability and non-destructive corrupt snapshots", () => {
  let root: string;
  let logLines: string[];
  let previousLogger: ReturnType<typeof memoryLogger>;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "memory-atomic-recovery-"));
    const sessionsDir = path.join(
      root,
      SUBJECT_KEY,
      "memory-state",
      "evidence",
      DATE,
      "sessions",
    );
    await fs.mkdir(sessionsDir, { recursive: true });
    await fs.writeFile(path.join(sessionsDir, "room_a.md"), ROOM_FILE, "utf8");

    stagePocketNoteMock.mockReset();
    stagePocketNoteMock.mockResolvedValue(false);

    logLines = [];
    previousLogger = memoryLogger();
    setMemoryLogger(
      createJsonLogger({
        service: "test",
        write: (line) => logLines.push(line),
      }),
    );
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setMemoryLogger(previousLogger);
    await fs.rm(root, { recursive: true, force: true });
  });

  it("fsyncs the temp file before closing and atomically renaming, leaving no temp files", async () => {
    const target = path.join(root, "nested", "state.json");
    const callOrder: string[] = [];
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (filePath, flags, mode) => {
      const handle = await realOpen(filePath, flags, mode);
      if (typeof filePath === "string" && filePath.endsWith(".tmp")) {
        const realWriteFile = handle.writeFile.bind(handle);
        const realSync = handle.sync.bind(handle);
        const realClose = handle.close.bind(handle);
        handle.writeFile = async (...args) => {
          callOrder.push("writeFile");
          return realWriteFile(...args);
        };
        handle.sync = async () => {
          callOrder.push("sync");
          return realSync();
        };
        handle.close = async () => {
          callOrder.push("close");
          return realClose();
        };
      }
      return handle;
    });

    await writeAtomicJsonFile(target, { ok: true, count: 1 });

    expect(callOrder).toEqual(["writeFile", "sync", "close"]);
    expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({
      ok: true,
      count: 1,
    });
    expect(await fs.readdir(path.dirname(target))).toEqual(["state.json"]);
  });

  it("cleans up the temp file and preserves the prior target on write, sync, or rename failures", async () => {
    const target = path.join(root, "durable.json");
    await writeAtomicJsonFile(target, { version: 1 });
    const originalBytes = await fs.readFile(target, "utf8");

    // 1. writeFile failure (ENOSPC)
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementationOnce(
      async (filePath, flags, mode) => {
        const handle = await realOpen(filePath, flags, mode);
        handle.writeFile = async () => {
          throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
        };
        return handle;
      },
    );
    await expect(
      writeAtomicJsonFile(target, { version: 2 }),
    ).rejects.toMatchObject({ code: "ENOSPC" });
    expect(await fs.readFile(target, "utf8")).toBe(originalBytes);
    expect(
      (await fs.readdir(root)).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);

    // 2. sync failure (EIO) closes handle once and cleans temp
    const closeSpy = vi.fn();
    vi.spyOn(fs, "open").mockImplementationOnce(
      async (filePath, flags, mode) => {
        const handle = await realOpen(filePath, flags, mode);
        const realClose = handle.close.bind(handle);
        handle.sync = async () => {
          throw Object.assign(new Error("disk I/O failure"), { code: "EIO" });
        };
        handle.close = async () => {
          closeSpy();
          return realClose();
        };
        return handle;
      },
    );
    await expect(
      writeAtomicJsonFile(target, { version: 3 }),
    ).rejects.toMatchObject({ code: "EIO" });
    expect(closeSpy).toHaveBeenCalledOnce();
    expect(await fs.readFile(target, "utf8")).toBe(originalBytes);
    expect(
      (await fs.readdir(root)).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);

    // 3. Non-Windows rename EACCES fails immediately on attempt 1 without retrying
    const originalPlatform = Object.getOwnPropertyDescriptor(
      process,
      "platform",
    )!;
    Object.defineProperty(process, "platform", {
      value: "linux",
      configurable: true,
    });
    let linuxRenameAttempts = 0;
    const linuxRenameSpy = vi
      .spyOn(fs, "rename")
      .mockImplementation(async () => {
        linuxRenameAttempts += 1;
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      });
    try {
      await expect(
        writeAtomicJsonFile(target, { version: 4 }),
      ).rejects.toMatchObject({ code: "EACCES" });
      expect(linuxRenameAttempts).toBe(1);
    } finally {
      linuxRenameSpy.mockRestore();
      Object.defineProperty(process, "platform", originalPlatform);
    }
    expect(await fs.readFile(target, "utf8")).toBe(originalBytes);
    expect(
      (await fs.readdir(root)).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);
  });

  it("retries transient Windows rename locks up to WINDOWS_RENAME_MAX_ATTEMPTS and cleans temp on exhaustion", async () => {
    const target = path.join(root, "retry-target.json");
    await writeAtomicJsonFile(target, { version: 1 });
    const targetCanonicalDir = await fs.realpath(path.dirname(target));
    const targetCandidates = [
      path.resolve(target),
      path.join(targetCanonicalDir, path.basename(target)),
    ];
    const isTargetPath = (candidate: unknown): boolean => {
      if (typeof candidate !== "string") return false;
      const resolved = comparablePath(path.resolve(candidate));
      return targetCandidates.some(
        (entry) => comparablePath(entry) === resolved,
      );
    };

    const originalPlatform = Object.getOwnPropertyDescriptor(
      process,
      "platform",
    )!;
    Object.defineProperty(process, "platform", {
      value: "win32",
      configurable: true,
    });
    try {
      // 1. Transient EBUSY/EPERM recovers on attempt 3.
      const realRename = fs.rename.bind(fs);
      let transientAttempts = 0;
      const transientSpy = vi
        .spyOn(fs, "rename")
        .mockImplementation(async (from, to) => {
          if (!isTargetPath(to)) {
            return realRename(from, to);
          }
          transientAttempts += 1;
          if (transientAttempts <= 2) {
            throw Object.assign(new Error("transient lock"), {
              code: transientAttempts === 1 ? "EBUSY" : "EPERM",
            });
          }
          return realRename(from, to);
        });
      try {
        await writeAtomicJsonFile(target, { version: 2 });
        expect(transientAttempts).toBe(3);
        expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({
          version: 2,
        });
        expect(
          (await fs.readdir(root)).filter((name) => name.endsWith(".tmp")),
        ).toEqual([]);
      } finally {
        transientSpy.mockRestore();
      }

      // 2. Persistent EBUSY exhausts all WINDOWS_RENAME_MAX_ATTEMPTS, preserves original bytes, cleans temp.
      const beforeExhaust = await fs.readFile(target, "utf8");
      let exhaustAttempts = 0;
      const exhaustSpy = vi
        .spyOn(fs, "rename")
        .mockImplementation(async (from, to) => {
          if (!isTargetPath(to)) {
            return realRename(from, to);
          }
          exhaustAttempts += 1;
          throw Object.assign(new Error("permanently locked"), {
            code: "EBUSY",
          });
        });
      try {
        await expect(
          writeAtomicJsonFile(target, { version: 3 }),
        ).rejects.toMatchObject({ code: "EBUSY" });
        expect(exhaustAttempts).toBe(WINDOWS_RENAME_MAX_ATTEMPTS);
        expect(await fs.readFile(target, "utf8")).toBe(beforeExhaust);
        expect(
          (await fs.readdir(root)).filter((name) => name.endsWith(".tmp")),
        ).toEqual([]);
      } finally {
        exhaustSpy.mockRestore();
      }

      // 3. Corrupt snapshot hard-link exhaustion degrades gracefully and cleans temp.
      const cpInput = {
        date: DATE,
        memorySubjectKey: SUBJECT_KEY,
        roomId: "room_win_snapshot",
      };
      const cpPath = sessionlyCheckpointPath(root, cpInput);
      await fs.mkdir(path.dirname(cpPath), { recursive: true });
      await fs.writeFile(cpPath, "{corrupt", "utf8");
      const cpCanonicalDir = await fs.realpath(path.dirname(cpPath));
      const cpDirs = new Set([
        comparablePath(path.resolve(path.dirname(cpPath))),
        comparablePath(cpCanonicalDir),
      ]);
      const cpCorruptPrefix = `${path.basename(cpPath)}.corrupt.`;
      const realLink = fs.link.bind(fs);
      let snapshotAttempts = 0;
      const snapshotSpy = vi
        .spyOn(fs, "link")
        .mockImplementation(async (from, to) => {
          const toStr = typeof to === "string" ? to : undefined;
          if (
            !toStr ||
            !cpDirs.has(comparablePath(path.resolve(path.dirname(toStr)))) ||
            !path.basename(toStr).startsWith(cpCorruptPrefix)
          ) {
            return realLink(from, to);
          }
          snapshotAttempts += 1;
          throw Object.assign(new Error("snapshot link denied"), {
            code: "EPERM",
          });
        });
      try {
        await expect(
          readSessionlyCheckpoint(root, cpInput),
        ).resolves.toBeUndefined();
        expect(snapshotAttempts).toBe(WINDOWS_RENAME_MAX_ATTEMPTS);
        expect(await fs.readFile(cpPath, "utf8")).toBe("{corrupt");
        expect(
          (await fs.readdir(path.dirname(cpPath))).filter(
            (name) => name.includes(".corrupt.") || name.endsWith(".tmp"),
          ),
        ).toEqual([]);
        expect(logLines.map((line) => JSON.parse(line))).toContainEqual(
          expect.objectContaining({
            level: "warn",
            event: "memory.sessionly_checkpoint_corrupt",
            room_id: "room_win_snapshot",
            quarantined: false,
          }),
        );
      } finally {
        snapshotSpy.mockRestore();
      }
    } finally {
      Object.defineProperty(process, "platform", originalPlatform);
    }
  });

  it("preserves exact raw bytes non-destructively on truncated JSON, invalid UTF-8, and schema errors, and is idempotent", async () => {
    const parseValid = (value: unknown): { ok: true } | undefined =>
      typeof value === "object" &&
      value !== null &&
      "ok" in value &&
      (value as { ok?: unknown }).ok === true
        ? { ok: true }
        : undefined;

    // 1. Missing file returns missing without creating files.
    await expect(
      readRecoverableJsonFile(path.join(root, "absent.json"), parseValid),
    ).resolves.toEqual({ status: "missing" });

    // 2. Complete otherwise-valid JSON containing an invalid UTF-8 byte inside a quoted string.
    const parseAnyString = (value: unknown): { ok: string } | undefined =>
      typeof value === "object" &&
      value !== null &&
      "ok" in value &&
      typeof (value as { ok?: unknown }).ok === "string"
        ? { ok: (value as { ok: string }).ok }
        : undefined;
    const invalidUtf8JsonTarget = path.join(root, "invalid-utf8-string.json");
    const invalidUtf8JsonBytes = Buffer.concat([
      Buffer.from('{"ok":"', "utf8"),
      Buffer.from([0xff]),
      Buffer.from('"}', "utf8"),
    ]);
    await fs.writeFile(invalidUtf8JsonTarget, invalidUtf8JsonBytes);
    const invalidUtf8JsonResult = await readRecoverableJsonFile(
      invalidUtf8JsonTarget,
      parseAnyString,
    );
    const expectedInvalidUtf8Snap = expectedSnapshotPath(
      invalidUtf8JsonTarget,
      invalidUtf8JsonBytes,
    );
    expect(invalidUtf8JsonResult).toEqual({
      status: "corrupt",
      reason: "invalid_json",
      quarantinedPath: expectedInvalidUtf8Snap,
    });
    expect(
      Buffer.compare(
        await fs.readFile(expectedInvalidUtf8Snap),
        invalidUtf8JsonBytes,
      ),
    ).toBe(0);
    expect(
      Buffer.compare(
        await fs.readFile(invalidUtf8JsonTarget),
        invalidUtf8JsonBytes,
      ),
    ).toBe(0);

    // 3. Truncated multi-byte UTF-8 sequence -> invalid_json with exact raw bytes.
    const utf8Target = path.join(root, "truncated-utf8.json");
    const badUtf8 = Buffer.from([
      0x7b, 0x22, 0x6b, 0x22, 0x3a, 0x22, 0xe4, 0xb8,
    ]);
    await fs.writeFile(utf8Target, badUtf8);

    const utf8Result = await readRecoverableJsonFile(utf8Target, parseValid);
    const expectedUtf8Snap = expectedSnapshotPath(utf8Target, badUtf8);
    expect(utf8Result).toEqual({
      status: "corrupt",
      reason: "invalid_json",
      quarantinedPath: expectedUtf8Snap,
    });
    expect(Buffer.compare(await fs.readFile(expectedUtf8Snap), badUtf8)).toBe(
      0,
    );
    expect(Buffer.compare(await fs.readFile(utf8Target), badUtf8)).toBe(0);

    // 4. Repeated reads of the same corrupt file are idempotent (single snapshot, zero temp writes or links).
    const linkSpy = vi.spyOn(fs, "link");
    const openSpy = vi.spyOn(fs, "open");
    const repeat1 = await readRecoverableJsonFile(utf8Target, parseValid);
    const repeat2 = await readRecoverableJsonFile(utf8Target, parseValid);
    expect(repeat1).toEqual(utf8Result);
    expect(repeat2).toEqual(utf8Result);
    expect(linkSpy).not.toHaveBeenCalled();
    expect(
      openSpy.mock.calls.filter(
        ([target]) => typeof target === "string" && target.endsWith(".tmp"),
      ),
    ).toEqual([]);
    linkSpy.mockRestore();
    openSpy.mockRestore();
    expect(
      (await fs.readdir(root)).filter((name) =>
        name.startsWith("truncated-utf8.json.corrupt."),
      ),
    ).toEqual([path.basename(expectedUtf8Snap)]);

    // 5. Schema mismatch preserves exact original bytes and returns invalid_schema.
    const schemaTarget = path.join(root, "bad-schema.json");
    const schemaBytes = Buffer.from('{"ok":false}\n', "utf8");
    await fs.writeFile(schemaTarget, schemaBytes);
    const schemaResult = await readRecoverableJsonFile(
      schemaTarget,
      parseValid,
    );
    const expectedSchemaSnap = expectedSnapshotPath(schemaTarget, schemaBytes);
    expect(schemaResult).toEqual({
      status: "corrupt",
      reason: "invalid_schema",
      quarantinedPath: expectedSchemaSnap,
    });
    expect(
      Buffer.compare(await fs.readFile(expectedSchemaSnap), schemaBytes),
    ).toBe(0);
    expect(Buffer.compare(await fs.readFile(schemaTarget), schemaBytes)).toBe(
      0,
    );
  });

  it("never clobbers a concurrent valid replacement when a corrupt reader pauses before writing its snapshot", async () => {
    const target = path.join(root, "concurrent-valid-replacement.json");
    const corruptBytes = Buffer.from('{"ok":', "utf8");
    await fs.writeFile(target, corruptBytes);

    const parseObj = (
      value: unknown,
    ): { ok: true; owner: string } | undefined =>
      typeof value === "object" &&
      value !== null &&
      "ok" in value &&
      (value as { ok?: unknown }).ok === true &&
      "owner" in value &&
      typeof (value as { owner?: unknown }).owner === "string"
        ? { ok: true, owner: (value as { owner: string }).owner }
        : undefined;

    const expectedSnap = expectedSnapshotPath(target, corruptBytes);
    const realLstat = fs.lstat.bind(fs);
    let readerPaused!: () => void;
    const readerPausedPromise = new Promise<void>((resolve) => {
      readerPaused = resolve;
    });
    let resumeReader!: () => void;
    const resumeReaderGate = new Promise<void>((resolve) => {
      resumeReader = resolve;
    });

    const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation(((p, ...rest) => {
      if (typeof p === "string" && p === expectedSnap) {
        return (async () => {
          readerPaused();
          await resumeReaderGate;
          return (realLstat as (...args: unknown[]) => Promise<unknown>)(
            p,
            ...rest,
          );
        })();
      }
      return (realLstat as (...args: unknown[]) => Promise<unknown>)(
        p,
        ...rest,
      );
    }) as typeof fs.lstat);

    const readerPromise = readRecoverableJsonFile(target, parseObj);
    await readerPausedPromise;

    // Concurrent writer atomically replaces target with valid JSON while reader is paused.
    const validPayload = { ok: true as const, owner: "concurrent-writer" };
    await writeAtomicJsonFile(target, validPayload);

    // Resume reader: it writes ONLY its in-memory corrupt bytes to the sidecar snapshot.
    resumeReader();
    const readerResult = await readerPromise;
    lstatSpy.mockRestore();

    expect(readerResult).toEqual({
      status: "corrupt",
      reason: "invalid_json",
      quarantinedPath: expectedSnap,
    });
    expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual(validPayload);
    expect(Buffer.compare(await fs.readFile(expectedSnap), corruptBytes)).toBe(
      0,
    );
    expect(await readRecoverableJsonFile(target, parseObj)).toEqual({
      status: "valid",
      value: validPayload,
    });
  });

  it("propagates EACCES, EPERM, EIO, and EISDIR on read without creating snapshots", async () => {
    const parseAny = (value: unknown) => value;

    // 1. EISDIR
    const dirTarget = path.join(root, "dir-state.json");
    await fs.mkdir(dirTarget, { recursive: true });
    await expect(
      readRecoverableJsonFile(dirTarget, parseAny),
    ).rejects.toMatchObject({ code: "EISDIR" });

    // 2. Real chmod 0o000 EACCES (fallback to injected EACCES on Windows/root)
    const permTarget = path.join(root, "perm-state.json");
    await fs.writeFile(permTarget, "{corrupt", "utf8");
    const canTestRealChmod =
      process.platform !== "win32" &&
      typeof process.getuid === "function" &&
      process.getuid() !== 0;
    if (canTestRealChmod) {
      await fs.chmod(permTarget, 0o000);
      try {
        await expect(
          readRecoverableJsonFile(permTarget, parseAny),
        ).rejects.toMatchObject({ code: "EACCES" });
      } finally {
        await fs.chmod(permTarget, 0o600);
      }
    } else {
      vi.spyOn(fs, "open").mockRejectedValueOnce(
        Object.assign(new Error("permission denied"), { code: "EACCES" }),
      );
      await expect(
        readRecoverableJsonFile(permTarget, parseAny),
      ).rejects.toMatchObject({ code: "EACCES" });
    }

    // 3. EPERM and EIO propagate without creating snapshots
    for (const code of ["EPERM", "EIO"] as const) {
      vi.spyOn(fs, "open").mockRejectedValueOnce(
        Object.assign(new Error(`read failed: ${code}`), { code }),
      );
      await expect(
        readRecoverableJsonFile(permTarget, parseAny),
      ).rejects.toMatchObject({ code });
    }
    expect(
      (await fs.readdir(root)).filter((name) => name.includes(".corrupt.")),
    ).toEqual([]);
  });

  it("refuses to follow or overwrite pre-existing symlink, directory, or mismatched snapshot paths and degrades on snapshot write errors", async () => {
    const parseValid = () => undefined;

    // 1. Pre-existing symlink at snapshotPath is never followed or overwritten.
    const symTarget = path.join(root, "sym-snap.json");
    const symBytes = Buffer.from("{bad-sym", "utf8");
    await fs.writeFile(symTarget, symBytes);
    const victimFile = path.join(root, "victim.txt");
    await fs.writeFile(victimFile, "do-not-touch", "utf8");
    const symSnap = expectedSnapshotPath(symTarget, symBytes);
    let symlinkCreated = false;
    try {
      await fs.symlink(victimFile, symSnap);
      symlinkCreated = true;
    } catch {
      // Skip symlink sub-check on environments disallowing symlink creation.
    }
    if (symlinkCreated) {
      await expect(
        readRecoverableJsonFile(symTarget, parseValid),
      ).resolves.toEqual({ status: "corrupt", reason: "invalid_json" });
      expect((await fs.lstat(symSnap)).isSymbolicLink()).toBe(true);
      expect(await fs.readFile(victimFile, "utf8")).toBe("do-not-touch");
    }

    // 2. Pre-existing directory at snapshotPath is untouched.
    const dirSnapTarget = path.join(root, "dir-snap.json");
    const dirBytes = Buffer.from("{bad-dir", "utf8");
    await fs.writeFile(dirSnapTarget, dirBytes);
    const dirSnap = expectedSnapshotPath(dirSnapTarget, dirBytes);
    await fs.mkdir(path.join(dirSnap, "nested"), { recursive: true });
    await expect(
      readRecoverableJsonFile(dirSnapTarget, parseValid),
    ).resolves.toEqual({ status: "corrupt", reason: "invalid_json" });
    expect((await fs.lstat(path.join(dirSnap, "nested"))).isDirectory()).toBe(
      true,
    );

    // 3. Size-mismatched regular file at snapshotPath is untouched.
    const mismatchTarget = path.join(root, "mismatch-snap.json");
    const mismatchBytes = Buffer.from("{bad-mismatch", "utf8");
    await fs.writeFile(mismatchTarget, mismatchBytes);
    const mismatchSnap = expectedSnapshotPath(mismatchTarget, mismatchBytes);
    await fs.writeFile(mismatchSnap, "different-size", "utf8");
    await expect(
      readRecoverableJsonFile(mismatchTarget, parseValid),
    ).resolves.toEqual({ status: "corrupt", reason: "invalid_json" });
    expect(await fs.readFile(mismatchSnap, "utf8")).toBe("different-size");

    // 4. Same-length mismatched regular file is rejected and untouched.
    const sameLenTarget = path.join(root, "same-len-mismatch.json");
    const sameLenBytes = Buffer.from("{bad", "utf8");
    await fs.writeFile(sameLenTarget, sameLenBytes);
    const sameLenSnap = expectedSnapshotPath(sameLenTarget, sameLenBytes);
    await fs.writeFile(sameLenSnap, "xxxx", "utf8");
    await expect(
      readRecoverableJsonFile(sameLenTarget, parseValid),
    ).resolves.toEqual({ status: "corrupt", reason: "invalid_json" });
    expect(await fs.readFile(sameLenSnap, "utf8")).toBe("xxxx");

    // 5. Competing occupant injected after lstat and before fs.link:
    // 5a. Competing symlink is never replaced; temp is cleaned; quarantinedPath is undefined.
    const raceSymTarget = path.join(root, "race-sym.json");
    const raceSymBytes = Buffer.from("{race-sym", "utf8");
    await fs.writeFile(raceSymTarget, raceSymBytes);
    const raceSymSnap = expectedSnapshotPath(raceSymTarget, raceSymBytes);
    const realLink = fs.link.bind(fs);
    if (symlinkCreated) {
      const symLinkSpy = vi
        .spyOn(fs, "link")
        .mockImplementationOnce(async (from, to) => {
          await fs.symlink(victimFile, raceSymSnap);
          return realLink(from, to);
        });
      await expect(
        readRecoverableJsonFile(raceSymTarget, parseValid),
      ).resolves.toEqual({ status: "corrupt", reason: "invalid_json" });
      symLinkSpy.mockRestore();
      expect((await fs.lstat(raceSymSnap)).isSymbolicLink()).toBe(true);
      expect(await fs.readFile(victimFile, "utf8")).toBe("do-not-touch");
    }

    // 5b. Competing unrelated regular file injected right before fs.link is never overwritten.
    const raceFileTarget = path.join(root, "race-file.json");
    const raceFileBytes = Buffer.from("{race-file", "utf8");
    await fs.writeFile(raceFileTarget, raceFileBytes);
    const raceFileSnap = expectedSnapshotPath(raceFileTarget, raceFileBytes);
    const fileLinkSpy = vi
      .spyOn(fs, "link")
      .mockImplementationOnce(async (from, to) => {
        await fs.writeFile(raceFileSnap, "unrelated!", "utf8");
        return realLink(from, to);
      });
    await expect(
      readRecoverableJsonFile(raceFileTarget, parseValid),
    ).resolves.toEqual({ status: "corrupt", reason: "invalid_json" });
    fileLinkSpy.mockRestore();
    expect(await fs.readFile(raceFileSnap, "utf8")).toBe("unrelated!");

    // 5c. Competing peer writing byte-identical snapshot before fs.link returns snapshotPath cleanly.
    const racePeerTarget = path.join(root, "race-peer.json");
    const racePeerBytes = Buffer.from("{race-peer", "utf8");
    await fs.writeFile(racePeerTarget, racePeerBytes);
    const racePeerSnap = expectedSnapshotPath(racePeerTarget, racePeerBytes);
    const peerLinkSpy = vi
      .spyOn(fs, "link")
      .mockImplementationOnce(async (from, to) => {
        await fs.writeFile(racePeerSnap, racePeerBytes);
        return realLink(from, to);
      });
    await expect(
      readRecoverableJsonFile(racePeerTarget, parseValid),
    ).resolves.toEqual({
      status: "corrupt",
      reason: "invalid_json",
      quarantinedPath: racePeerSnap,
    });
    peerLinkSpy.mockRestore();
    expect(Buffer.compare(await fs.readFile(racePeerSnap), racePeerBytes)).toBe(
      0,
    );

    // 5d. ENOTSUP on fs.link falls back to non-replacing O_EXCL open without overwriting an occupant.
    const fallbackTarget = path.join(root, "fallback-link.json");
    const fallbackBytes = Buffer.from("{fallback-ok", "utf8");
    await fs.writeFile(fallbackTarget, fallbackBytes);
    const fallbackSnap = expectedSnapshotPath(fallbackTarget, fallbackBytes);
    vi.spyOn(fs, "link").mockRejectedValueOnce(
      Object.assign(new Error("hard links not supported"), { code: "ENOTSUP" }),
    );
    await expect(
      readRecoverableJsonFile(fallbackTarget, parseValid),
    ).resolves.toEqual({
      status: "corrupt",
      reason: "invalid_json",
      quarantinedPath: fallbackSnap,
    });
    expect(Buffer.compare(await fs.readFile(fallbackSnap), fallbackBytes)).toBe(
      0,
    );

    // 6. Snapshot write errors (EACCES / ENOSPC / EROFS) degrade gracefully without blocking recovery.
    const errTarget = path.join(root, "err-snap.json");
    await fs.writeFile(errTarget, "{bad-write", "utf8");
    const realOpen = fs.open.bind(fs);
    for (const code of ["EACCES", "ENOSPC", "EROFS"] as const) {
      const openSpy = vi
        .spyOn(fs, "open")
        .mockImplementation(async (filePath, flags, mode) => {
          if (typeof filePath === "string" && filePath.endsWith(".tmp")) {
            throw Object.assign(new Error(`snapshot write failed: ${code}`), {
              code,
            });
          }
          return realOpen(filePath, flags, mode);
        });
      try {
        await expect(
          readRecoverableJsonFile(errTarget, parseValid),
        ).resolves.toEqual({ status: "corrupt", reason: "invalid_json" });
      } finally {
        openSpy.mockRestore();
      }
    }
    expect(
      (await fs.readdir(root)).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);
  });
});
