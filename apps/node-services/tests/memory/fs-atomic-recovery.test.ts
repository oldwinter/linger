import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureDailyCollection,
  type DailyOptions,
} from "../../src/memory/daily-cli.js";
import {
  AtomicFileLockLostError,
  AtomicFileLockTimeoutError,
  atomicFileLockPath,
  isLocalProcessAlive,
  quarantineCorruptFile,
  readRecoverableJsonFile,
  walkFiles,
  withAtomicFileLock,
  writeAtomicJsonFile,
} from "../../src/memory/fs-utils.js";
import {
  memoryLogger,
  setMemoryLogger,
} from "../../src/memory/run-telemetry.js";
import {
  readSessionlyCheckpoint,
  sessionlyCheckpointPath,
  writeSessionlyCheckpoint,
} from "../../src/memory/sessionly-checkpoint.js";

const DATE = "2026-10-18";
const SUBJECT_KEY = "agent_alice";
const ROOM_FILE = `---\ntype: Session Evidence\ntitle: "Launch room"\ndate: ${DATE}\nsource_kind: room\nsources:\n  - resource: teamhub://rooms/room_a/messages\n---\n\n# Launch room\n\nShip the release.\n`;

function createDailyOptions(memoryRoot: string): DailyOptions {
  return {
    date: DATE,
    memoryRoot,
    memorySubjectKey: SUBJECT_KEY,
    concurrency: 1,
    subject: {
      tenantId: "tenant_1",
      agentActorId: "actor_agent_alice",
      agentManagementId: "mgmt_alice",
      agentDisplayName: "Alice Another Me",
      representedHumanActorId: "actor_alice",
      representedHumanDisplayName: "Alice",
      representedHumanAccountId: "acct_alice",
      memorySubjectKey: SUBJECT_KEY,
    },
  };
}

function dailyCollectionFile(memoryRoot: string): string {
  return path.join(
    memoryRoot,
    "updates",
    "daily",
    DATE,
    SUBJECT_KEY,
    "collection.json",
  );
}

describe("Memory atomic JSON durability and corrupt file recovery", () => {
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

  it("fsyncs the temp and lock files before closing and atomically renaming, leaving no temp or lock files", async () => {
    const target = path.join(root, "nested", "state.json");
    const tmpCallOrder: string[] = [];
    const lockCallOrder: string[] = [];
    const lockPath = atomicFileLockPath(target);
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (filePath, flags, mode) => {
      const handle = await realOpen(filePath, flags, mode);
      const targetPath = String(filePath);
      const bucket = targetPath.endsWith(".tmp")
        ? tmpCallOrder
        : targetPath === lockPath
          ? lockCallOrder
          : undefined;
      if (bucket) {
        const realWriteFile = handle.writeFile.bind(handle);
        const realSync = handle.sync.bind(handle);
        const realClose = handle.close.bind(handle);
        handle.writeFile = async (...args) => {
          bucket.push("writeFile");
          return realWriteFile(...args);
        };
        handle.sync = async () => {
          bucket.push("sync");
          return realSync();
        };
        handle.close = async () => {
          bucket.push("close");
          return realClose();
        };
      }
      return handle;
    });

    await writeAtomicJsonFile(target, { ok: true, count: 1 });

    expect(tmpCallOrder).toEqual(["writeFile", "sync", "close"]);
    expect(lockCallOrder).toEqual(["writeFile", "sync", "close"]);
    expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({
      ok: true,
      count: 1,
    });
    const entries = await fs.readdir(path.dirname(target));
    expect(entries).toEqual(["state.json"]);
  });

  it("cleans up the temp file and preserves the prior target when sync fails", async () => {
    const target = path.join(root, "durable.json");
    await writeAtomicJsonFile(target, { version: 1 });

    const realOpen = fs.open.bind(fs);
    const closeSpy = vi.fn();
    vi.spyOn(fs, "open").mockImplementation(async (filePath, flags, mode) => {
      const handle = await realOpen(filePath, flags, mode);
      const realClose = handle.close.bind(handle);
      handle.sync = async () => {
        const err = new Error("disk I/O failure") as NodeJS.ErrnoException;
        err.code = "EIO";
        throw err;
      };
      handle.close = async () => {
        closeSpy();
        return realClose();
      };
      return handle;
    });

    await expect(writeAtomicJsonFile(target, { version: 2 })).rejects.toThrow(
      "disk I/O failure",
    );

    expect(closeSpy).toHaveBeenCalledOnce();
    expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({
      version: 1,
    });
    const entries = await fs.readdir(root);
    expect(entries.filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("recovers from a truncated daily collection.json, preserves the corrupt quarantine file, and persists atomically", async () => {
    const collectionPath = dailyCollectionFile(root);
    const truncated = '{"schemaVersion":4,"items":[';
    await fs.mkdir(path.dirname(collectionPath), { recursive: true });
    await fs.writeFile(collectionPath, truncated, "utf8");

    const options = createDailyOptions(root);
    const rebuilt = await ensureDailyCollection(options);

    expect(rebuilt.schemaVersion).toBe(4);
    expect(rebuilt.date).toBe(DATE);
    expect(rebuilt.memorySubjectKey).toBe(SUBJECT_KEY);
    expect(rebuilt.sessionFiles).toHaveLength(1);
    expect(rebuilt.sessionFiles[0]?.content).toContain("Ship the release.");

    // Rebuilt collection is valid JSON on disk with no temp leftovers.
    const persisted = JSON.parse(await fs.readFile(collectionPath, "utf8"));
    expect(persisted).toEqual(rebuilt);

    const dirEntries = await fs.readdir(path.dirname(collectionPath));
    expect(dirEntries.filter((name) => name.endsWith(".tmp"))).toEqual([]);
    const quarantined = dirEntries.filter((name) =>
      name.startsWith("collection.json.corrupt."),
    );
    expect(quarantined).toHaveLength(1);
    expect(
      await fs.readFile(
        path.join(path.dirname(collectionPath), quarantined[0]!),
        "utf8",
      ),
    ).toBe(truncated);

    // Structured warning logged with quarantine file name.
    const parsedLogs = logLines.map((line) => JSON.parse(line));
    expect(parsedLogs).toContainEqual(
      expect.objectContaining({
        level: "warn",
        event: "memory.daily_collection_corrupt",
        memory_subject_key: SUBJECT_KEY,
        date: DATE,
        reason: "invalid_json",
        quarantined: true,
        quarantine_file: quarantined[0],
      }),
    );

    // A subsequent read reuses the repaired file without creating another quarantine file.
    const secondRead = await ensureDailyCollection(options);
    expect(secondRead).toEqual(rebuilt);
    const entriesAfterSecond = await fs.readdir(path.dirname(collectionPath));
    expect(
      entriesAfterSecond.filter((name) =>
        name.startsWith("collection.json.corrupt."),
      ),
    ).toHaveLength(1);
  });

  it("recovers from a non-object or invalid-schema daily collection.json", async () => {
    const collectionPath = dailyCollectionFile(root);
    await fs.mkdir(path.dirname(collectionPath), { recursive: true });
    await fs.writeFile(collectionPath, "null\n", "utf8");

    const rebuilt = await ensureDailyCollection(createDailyOptions(root));
    expect(rebuilt.schemaVersion).toBe(4);
    expect(rebuilt.sessionFiles).toHaveLength(1);

    const dirEntries = await fs.readdir(path.dirname(collectionPath));
    const quarantined = dirEntries.filter((name) =>
      name.startsWith("collection.json.corrupt."),
    );
    expect(quarantined).toHaveLength(1);
    expect(
      await fs.readFile(
        path.join(path.dirname(collectionPath), quarantined[0]!),
        "utf8",
      ),
    ).toBe("null\n");

    const parsedLogs = logLines.map((line) => JSON.parse(line));
    expect(parsedLogs).toContainEqual(
      expect.objectContaining({
        level: "warn",
        event: "memory.daily_collection_corrupt",
        reason: "invalid_schema",
        quarantined: true,
      }),
    );
  });

  it("propagates EISDIR and EACCES in ensureDailyCollection instead of silently overwriting", async () => {
    const collectionPath = dailyCollectionFile(root);
    await fs.mkdir(collectionPath, { recursive: true });

    await expect(
      ensureDailyCollection(createDailyOptions(root)),
    ).rejects.toMatchObject({ code: "EISDIR" });

    // Remove directory and verify EACCES propagates without quarantining.
    await fs.rm(collectionPath, { recursive: true, force: true });
    await fs.writeFile(collectionPath, '{"schemaVersion":4}', "utf8");
    const eacces = Object.assign(new Error("permission denied"), {
      code: "EACCES",
    });
    vi.spyOn(fs, "readFile").mockRejectedValueOnce(eacces);

    await expect(
      ensureDailyCollection(createDailyOptions(root)),
    ).rejects.toMatchObject({ code: "EACCES" });

    const dirEntries = await fs.readdir(path.dirname(collectionPath));
    expect(
      dirEntries.filter((name) => name.includes(".corrupt.")),
    ).toHaveLength(0);
    expect(await fs.readFile(collectionPath, "utf8")).toBe(
      '{"schemaVersion":4}',
    );
  });

  it("recovers from corrupted and non-object sessionly checkpoints, quarantines evidence, and allows atomic rewrite", async () => {
    const input = {
      date: DATE,
      memorySubjectKey: SUBJECT_KEY,
      roomId: "room_a",
    };
    const cpPath = sessionlyCheckpointPath(root, input);
    const truncated = '{"schemaVersion":1,"date":"2026-10-18","roomId":';
    await fs.mkdir(path.dirname(cpPath), { recursive: true });
    await fs.writeFile(cpPath, truncated, "utf8");

    const recovered = await readSessionlyCheckpoint(root, input);
    expect(recovered).toBeUndefined();

    const entries = await fs.readdir(path.dirname(cpPath));
    const quarantined = entries.filter((name) =>
      name.startsWith("room_a.json.corrupt."),
    );
    expect(quarantined).toHaveLength(1);
    expect(
      await fs.readFile(
        path.join(path.dirname(cpPath), quarantined[0]!),
        "utf8",
      ),
    ).toBe(truncated);

    // Subsequent atomic write and read succeed cleanly.
    await writeSessionlyCheckpoint(root, {
      ...input,
      lastMessage: {
        messageId: "msg_1",
        createdAt: "2026-10-18T02:00:00Z",
      },
    });
    const reread = await readSessionlyCheckpoint(root, input);
    expect(reread).toMatchObject({
      schemaVersion: 1,
      date: DATE,
      memorySubjectKey: SUBJECT_KEY,
      roomId: "room_a",
      lastMessage: {
        messageId: "msg_1",
        createdAt: "2026-10-18T02:00:00Z",
      },
    });

    // Invalid schema payload also quarantines and recovers to undefined.
    await fs.writeFile(cpPath, JSON.stringify({ schemaVersion: 99 }), "utf8");
    expect(await readSessionlyCheckpoint(root, input)).toBeUndefined();
    const parsedLogs = logLines.map((line) => JSON.parse(line));
    expect(parsedLogs).toContainEqual(
      expect.objectContaining({
        level: "warn",
        event: "memory.sessionly_checkpoint_corrupt",
        room_id: "room_a",
        reason: "invalid_json",
        quarantined: true,
      }),
    );
    expect(parsedLogs).toContainEqual(
      expect.objectContaining({
        level: "warn",
        event: "memory.sessionly_checkpoint_corrupt",
        room_id: "room_a",
        reason: "invalid_schema",
        quarantined: true,
      }),
    );
  });

  it("propagates EISDIR and EIO in readSessionlyCheckpoint and degrades gracefully if quarantine rename fails", async () => {
    const input = {
      date: DATE,
      memorySubjectKey: SUBJECT_KEY,
      roomId: "room_b",
    };
    const cpPath = sessionlyCheckpointPath(root, input);
    await fs.mkdir(cpPath, { recursive: true });

    await expect(readSessionlyCheckpoint(root, input)).rejects.toMatchObject({
      code: "EISDIR",
    });
    // quarantineCorruptFile ignores directories without throwing.
    expect(await quarantineCorruptFile(cpPath)).toBeUndefined();

    await fs.rm(cpPath, { recursive: true, force: true });
    await fs.writeFile(cpPath, "{bad", "utf8");

    const eio = Object.assign(new Error("read I/O error"), { code: "EIO" });
    vi.spyOn(fs, "readFile").mockRejectedValueOnce(eio);
    await expect(readSessionlyCheckpoint(root, input)).rejects.toMatchObject({
      code: "EIO",
    });

    // If quarantine rename fails on a corrupt file, recovery still returns undefined.
    vi.spyOn(fs, "rename").mockRejectedValueOnce(
      Object.assign(new Error("rename denied"), { code: "EPERM" }),
    );
    await expect(readSessionlyCheckpoint(root, input)).resolves.toBeUndefined();
  });

  it("handles terminal write failure and Windows rename retry exhaustion vs transient recovery", async () => {
    const target = path.join(root, "retry-target.json");
    const originalPayload = { version: 1 };
    await writeAtomicJsonFile(target, originalPayload);
    const originalBytes = await fs.readFile(target, "utf8");

    // 1. Terminal writeFile error cleans up temp file and preserves original bytes.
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

    // 2. Simulated win32 transient EBUSY/EPERM recovers on attempt 3.
    const originalPlatform = Object.getOwnPropertyDescriptor(
      process,
      "platform",
    )!;
    Object.defineProperty(process, "platform", {
      value: "win32",
      configurable: true,
    });
    try {
      const realRename = fs.rename.bind(fs);
      let transientAttempts = 0;
      const transientSpy = vi
        .spyOn(fs, "rename")
        .mockImplementation(async (from, to) => {
          transientAttempts += 1;
          if (transientAttempts <= 2) {
            throw Object.assign(new Error("transient lock"), {
              code: transientAttempts === 1 ? "EBUSY" : "EPERM",
            });
          }
          return realRename(from, to);
        });
      await writeAtomicJsonFile(target, { version: 2 });
      expect(transientAttempts).toBe(3);
      expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({
        version: 2,
      });
      expect(
        (await fs.readdir(root)).filter((name) => name.endsWith(".tmp")),
      ).toEqual([]);
      transientSpy.mockRestore();

      // 3. Simulated win32 persistent EBUSY exhausts all 5 attempts, preserving prior bytes and cleaning temp.
      const beforeExhaust = await fs.readFile(target, "utf8");
      let exhaustAttempts = 0;
      const exhaustSpy = vi.spyOn(fs, "rename").mockImplementation(async () => {
        exhaustAttempts += 1;
        throw Object.assign(new Error("permanently locked"), { code: "EBUSY" });
      });
      await expect(
        writeAtomicJsonFile(target, { version: 3 }),
      ).rejects.toMatchObject({
        code: "EBUSY",
      });
      expect(exhaustAttempts).toBe(5);
      expect(await fs.readFile(target, "utf8")).toBe(beforeExhaust);
      expect(
        (await fs.readdir(root)).filter((name) => name.endsWith(".tmp")),
      ).toEqual([]);
      exhaustSpy.mockRestore();

      // 4. Simulated win32 quarantine rename exhaustion leaves corrupt file untouched and logs quarantined=false.
      const cpInput = {
        date: DATE,
        memorySubjectKey: SUBJECT_KEY,
        roomId: "room_win_quarantine",
      };
      const cpPath = sessionlyCheckpointPath(root, cpInput);
      await fs.mkdir(path.dirname(cpPath), { recursive: true });
      await fs.writeFile(cpPath, "{corrupt", "utf8");
      let quarantineAttempts = 0;
      const quarantineSpy = vi
        .spyOn(fs, "rename")
        .mockImplementation(async () => {
          quarantineAttempts += 1;
          throw Object.assign(new Error("quarantine denied"), {
            code: "EPERM",
          });
        });
      await expect(
        readSessionlyCheckpoint(root, cpInput),
      ).resolves.toBeUndefined();
      expect(quarantineAttempts).toBe(5);
      expect(await fs.readFile(cpPath, "utf8")).toBe("{corrupt");
      expect(
        (await fs.readdir(path.dirname(cpPath))).filter((name) =>
          name.includes(".corrupt."),
        ),
      ).toHaveLength(0);
      expect(logLines.map((line) => JSON.parse(line))).toContainEqual(
        expect.objectContaining({
          level: "warn",
          event: "memory.sessionly_checkpoint_corrupt",
          room_id: "room_win_quarantine",
          quarantined: false,
        }),
      );
      quarantineSpy.mockRestore();
    } finally {
      Object.defineProperty(process, "platform", originalPlatform);
    }
  });

  it("P2-1: stale reader does not quarantine a valid replacement published concurrently before lock acquisition", async () => {
    const input = {
      date: DATE,
      memorySubjectKey: SUBJECT_KEY,
      roomId: "room_race",
    };
    const cpPath = sessionlyCheckpointPath(root, input);
    await fs.mkdir(path.dirname(cpPath), { recursive: true });
    await fs.writeFile(cpPath, "{truncated-by-crash", "utf8");

    const realReadFile = fs.readFile.bind(fs);
    let interceptedInitialRead = false;
    vi.spyOn(fs, "readFile").mockImplementation(((filePath, ...rest) => {
      if (
        !interceptedInitialRead &&
        typeof filePath === "string" &&
        filePath === cpPath
      ) {
        interceptedInitialRead = true;
        return (async () => {
          const broken = await (
            realReadFile as (...args: unknown[]) => Promise<unknown>
          )(filePath, ...rest);
          // Process B replaces the corrupt file with a valid checkpoint while
          // Reader A still holds the stale broken bytes in memory.
          await writeSessionlyCheckpoint(root, {
            ...input,
            lastMessage: {
              messageId: "msg_from_b",
              createdAt: "2026-10-18T03:00:00Z",
            },
          });
          return broken;
        })();
      }
      return (realReadFile as (...args: unknown[]) => Promise<unknown>)(
        filePath,
        ...rest,
      );
    }) as typeof fs.readFile);

    const resolved = await readSessionlyCheckpoint(root, input);
    expect(resolved).toMatchObject({
      schemaVersion: 1,
      roomId: "room_race",
      lastMessage: {
        messageId: "msg_from_b",
        createdAt: "2026-10-18T03:00:00Z",
      },
    });
    // Process B's valid file remains in place and zero corrupt quarantine files were created.
    const entries = await fs.readdir(path.dirname(cpPath));
    expect(entries.filter((name) => name.includes(".corrupt."))).toEqual([]);
    expect(JSON.parse(await fs.readFile(cpPath, "utf8"))).toMatchObject({
      lastMessage: { messageId: "msg_from_b" },
    });
    expect(logLines).toHaveLength(0);

    // Same forced interleaving for ensureDailyCollection.
    vi.restoreAllMocks();
    const collectionPath = dailyCollectionFile(root);
    await fs.mkdir(path.dirname(collectionPath), { recursive: true });
    await fs.writeFile(collectionPath, '{"schemaVersion":4,"broken":', "utf8");
    const validReplacement = {
      schemaVersion: 4 as const,
      date: DATE,
      timeZone: "UTC",
      generatedAt: "2026-10-18T04:00:00.000Z",
      source: { memoryRoot: root },
      memorySubjectKey: SUBJECT_KEY,
      sessionFiles: [{ path: "teamhub://rooms/room_b/messages", content: "B" }],
      previousDailyFiles: [],
      requiredOutputs: {
        dailyMemoryPath: `${SUBJECT_KEY}/timeline/daily/${DATE}.md`,
      },
    };
    let interceptedDailyRead = false;
    vi.spyOn(fs, "readFile").mockImplementation(((filePath, ...rest) => {
      if (
        !interceptedDailyRead &&
        typeof filePath === "string" &&
        filePath === collectionPath
      ) {
        interceptedDailyRead = true;
        return (async () => {
          const broken = await (
            realReadFile as (...args: unknown[]) => Promise<unknown>
          )(filePath, ...rest);
          await writeAtomicJsonFile(collectionPath, validReplacement);
          return broken;
        })();
      }
      return (realReadFile as (...args: unknown[]) => Promise<unknown>)(
        filePath,
        ...rest,
      );
    }) as typeof fs.readFile);

    const dailyResult = await ensureDailyCollection(createDailyOptions(root));
    expect(dailyResult).toEqual(validReplacement);
    expect(
      (await fs.readdir(path.dirname(collectionPath))).filter((name) =>
        name.includes(".corrupt."),
      ),
    ).toEqual([]);

    // Reverse interleaving (true cross-process OS lock contention via bypassProcessQueue):
    // Reader A holds the lock inside quarantine rename while Writer B hits EEXIST on the OS lockfile.
    vi.restoreAllMocks();
    const reversePath = path.join(root, "cross-process-reverse.json");
    const reverseLockPath = atomicFileLockPath(reversePath);
    const corruptPayload = "{corrupt-first";
    await fs.writeFile(reversePath, corruptPayload, "utf8");

    const realRename = fs.rename.bind(fs);
    const realOpen = fs.open.bind(fs);
    let releaseQuarantine!: () => void;
    const quarantineGate = new Promise<void>((resolve) => {
      releaseQuarantine = resolve;
    });
    let quarantineEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      quarantineEntered = resolve;
    });
    let writerContended!: () => void;
    const writerContendedPromise = new Promise<void>((resolve) => {
      writerContended = resolve;
    });
    let lockEexistCount = 0;

    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (typeof to === "string" && to.includes(".corrupt.")) {
        quarantineEntered();
        await quarantineGate;
      }
      return realRename(from, to);
    });
    vi.spyOn(fs, "open").mockImplementation(async (filePath, flags, mode) => {
      try {
        return await realOpen(filePath, flags, mode);
      } catch (error) {
        if (
          String(filePath) === reverseLockPath &&
          (error as NodeJS.ErrnoException).code === "EEXIST"
        ) {
          lockEexistCount += 1;
          if (lockEexistCount >= 2) {
            writerContended();
          }
        }
        throw error;
      }
    });

    const parseReverse = (
      value: unknown,
    ): { ok: true; step: string } | undefined =>
      typeof value === "object" &&
      value !== null &&
      "ok" in value &&
      (value as { ok?: unknown }).ok === true &&
      "step" in value &&
      typeof (value as { step?: unknown }).step === "string"
        ? { ok: true, step: (value as { step: string }).step }
        : undefined;

    const readerPromise = readRecoverableJsonFile(reversePath, parseReverse, {
      bypassProcessQueue: true,
    });
    await enteredPromise;

    let writerDone = false;
    const replacement = { ok: true as const, step: "after_quarantine" };
    const writerPromise = writeAtomicJsonFile(reversePath, replacement, {
      bypassProcessQueue: true,
      initialDelayMs: 5,
      maxDelayMs: 10,
    }).then(() => {
      writerDone = true;
    });

    // Wait until Writer B has actually hit OS-level EEXIST contention on the lockfile.
    await writerContendedPromise;
    expect(lockEexistCount).toBeGreaterThanOrEqual(2);
    expect(writerDone).toBe(false);
    expect(await fs.readFile(reversePath, "utf8")).toBe(corruptPayload);

    releaseQuarantine();
    const readerResult = await readerPromise;
    expect(readerResult.status).toBe("corrupt");
    expect(
      readerResult.status === "corrupt"
        ? readerResult.quarantinedPath
        : undefined,
    ).toBeDefined();
    await writerPromise;
    expect(writerDone).toBe(true);

    // Verify exact final bytes of both the published target and quarantined corrupt file, with no leftovers.
    const quarantinedPath =
      readerResult.status === "corrupt" ? readerResult.quarantinedPath! : "";
    expect(await fs.readFile(quarantinedPath, "utf8")).toBe(corruptPayload);
    expect(await fs.readFile(reversePath, "utf8")).toBe(
      `${JSON.stringify(replacement, null, 2)}\n`,
    );
    const reverseEntries = (await fs.readdir(path.dirname(reversePath))).filter(
      (name) => name.includes("cross-process-reverse.json"),
    );
    expect(reverseEntries.sort()).toEqual(
      [path.basename(reversePath), path.basename(quarantinedPath)].sort(),
    );
  });

  it("P2-2: walkFiles propagates EACCES/EIO instead of treating unreadable evidence directories as empty", async () => {
    const missingFiles: string[] = [];
    for await (const file of walkFiles(path.join(root, "does-not-exist"))) {
      missingFiles.push(file);
    }
    expect(missingFiles).toEqual([]);

    const collectionPath = dailyCollectionFile(root);
    await fs.mkdir(path.dirname(collectionPath), { recursive: true });
    await fs.writeFile(collectionPath, "{corrupt", "utf8");

    const sessionsDir = path.join(
      root,
      SUBJECT_KEY,
      "memory-state",
      "evidence",
      DATE,
      "sessions",
    );
    const realReaddir = fs.readdir.bind(fs);
    vi.spyOn(fs, "readdir").mockImplementation(((target, ...rest) => {
      if (typeof target === "string" && target === sessionsDir) {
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
      ensureDailyCollection(createDailyOptions(root)),
    ).rejects.toMatchObject({ code: "EACCES" });
    // Corrupt file was quarantined, and no empty replacement cache was written.
    await expect(fs.stat(collectionPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("P2-3: ensureDailyCollection rejects and rebuilds collections with mismatched dailyMemoryPath or previousDailyFiles", async () => {
    const collectionPath = dailyCollectionFile(root);
    await fs.mkdir(path.dirname(collectionPath), { recursive: true });
    const crossDayPayload = {
      schemaVersion: 4,
      date: DATE,
      timeZone: "UTC",
      generatedAt: "2026-10-18T00:00:00.000Z",
      source: { memoryRoot: root },
      memorySubjectKey: SUBJECT_KEY,
      sessionFiles: [],
      previousDailyFiles: [],
      requiredOutputs: {
        dailyMemoryPath: `${SUBJECT_KEY}/timeline/daily/2026-10-17.md`,
      },
    };
    await fs.writeFile(
      collectionPath,
      JSON.stringify(crossDayPayload, null, 2),
      "utf8",
    );

    const rebuilt = await ensureDailyCollection(createDailyOptions(root));
    expect(rebuilt.requiredOutputs.dailyMemoryPath).toBe(
      `${SUBJECT_KEY}/timeline/daily/${DATE}.md`,
    );
    expect(rebuilt.sessionFiles).toHaveLength(1);
    const quarantined = (await fs.readdir(path.dirname(collectionPath))).filter(
      (name) => name.startsWith("collection.json.corrupt."),
    );
    expect(quarantined).toHaveLength(1);

    // Out-of-window previousDailyFiles entry is also rejected and rebuilt.
    const badPrevious = {
      ...rebuilt,
      previousDailyFiles: [
        {
          path: `${SUBJECT_KEY}/timeline/daily/2026-10-01.md`,
          content: "stale day",
        },
      ],
    };
    await fs.writeFile(collectionPath, JSON.stringify(badPrevious), "utf8");
    const rebuiltAgain = await ensureDailyCollection(createDailyOptions(root));
    expect(rebuiltAgain.previousDailyFiles).toEqual([]);
  });

  it("P2-4: readSessionlyCheckpoint rejects unparseable cursor timestamps and malformed optional fields while keeping legacy absent fields", async () => {
    const roomInput = {
      date: DATE,
      memorySubjectKey: SUBJECT_KEY,
      roomId: "room_validate",
    };
    const roomPath = sessionlyCheckpointPath(root, roomInput);
    await fs.mkdir(path.dirname(roomPath), { recursive: true });

    // Unparseable cursor createdAt ("zzzz") must be quarantined, not accepted.
    await fs.writeFile(
      roomPath,
      JSON.stringify({
        schemaVersion: 1,
        date: DATE,
        memorySubjectKey: SUBJECT_KEY,
        roomId: "room_validate",
        lastMessage: { messageId: "m1", createdAt: "zzzz" },
        updatedAt: "2026-10-18T02:00:00Z",
      }),
      "utf8",
    );
    await expect(readSessionlyCheckpoint(root, roomInput)).resolves.toBe(
      undefined,
    );

    // Rolled-over invalid calendar date in createdAt is also rejected.
    await fs.writeFile(
      roomPath,
      JSON.stringify({
        schemaVersion: 1,
        date: DATE,
        memorySubjectKey: SUBJECT_KEY,
        roomId: "room_validate",
        lastMessage: { messageId: "m1", createdAt: "2026-02-31T00:00:00Z" },
        updatedAt: "2026-10-18T02:00:00Z",
      }),
      "utf8",
    );
    await expect(readSessionlyCheckpoint(root, roomInput)).resolves.toBe(
      undefined,
    );

    // Malformed summary on a recording checkpoint is quarantined (not silently dropped).
    const recInput = {
      date: DATE,
      memorySubjectKey: SUBJECT_KEY,
      roomId: "room_validate",
      recordingId: "cap_1",
    };
    const recPath = sessionlyCheckpointPath(root, recInput);
    await fs.mkdir(path.dirname(recPath), { recursive: true });
    await fs.writeFile(
      recPath,
      JSON.stringify({
        schemaVersion: 1,
        date: DATE,
        memorySubjectKey: SUBJECT_KEY,
        roomId: "room_validate",
        recordingId: "cap_1",
        sourceVersion: "ver_1:sha_1",
        summary: { markdown: 123, rawSha256: "" },
        lastMessage: {
          messageId: "ver_1",
          createdAt: "2026-10-18T02:00:00Z",
        },
        updatedAt: "2026-10-18T02:00:00Z",
      }),
      "utf8",
    );
    await expect(readSessionlyCheckpoint(root, recInput)).resolves.toBe(
      undefined,
    );

    // Malformed recordingTitle is rejected.
    await fs.writeFile(
      recPath,
      JSON.stringify({
        schemaVersion: 1,
        date: DATE,
        memorySubjectKey: SUBJECT_KEY,
        roomId: "room_validate",
        recordingId: "cap_1",
        sourceVersion: "ver_1:sha_1",
        recordingTitle: 42,
        lastMessage: {
          messageId: "ver_1",
          createdAt: "2026-10-18T02:00:00Z",
        },
        updatedAt: "2026-10-18T02:00:00Z",
      }),
      "utf8",
    );
    await expect(readSessionlyCheckpoint(root, recInput)).resolves.toBe(
      undefined,
    );

    // Valid legacy recording checkpoint with absent summary and recordingTitle is preserved.
    await fs.writeFile(
      recPath,
      JSON.stringify({
        schemaVersion: 1,
        date: DATE,
        memorySubjectKey: SUBJECT_KEY,
        roomId: "room_validate",
        recordingId: "cap_1",
        sourceVersion: "ver_1:sha_1",
        lastMessage: {
          messageId: "ver_1",
          createdAt: "2026-10-18T02:00:00+08:00",
        },
        updatedAt: "2026-10-18T02:00:00.000Z",
      }),
      "utf8",
    );
    await expect(readSessionlyCheckpoint(root, recInput)).resolves.toEqual({
      schemaVersion: 1,
      date: DATE,
      memorySubjectKey: SUBJECT_KEY,
      roomId: "room_validate",
      recordingId: "cap_1",
      sourceVersion: "ver_1:sha_1",
      lastMessage: {
        messageId: "ver_1",
        createdAt: "2026-10-18T02:00:00+08:00",
      },
      updatedAt: "2026-10-18T02:00:00.000Z",
    });
  });

  it("R2 P2-2: rejects and quarantines recording checkpoints with blank or whitespace-only present summary.markdown", async () => {
    const recInput = {
      date: DATE,
      memorySubjectKey: SUBJECT_KEY,
      roomId: "room_blank_summary",
      recordingId: "cap_blank",
    };
    const recPath = sessionlyCheckpointPath(root, recInput);
    await fs.mkdir(path.dirname(recPath), { recursive: true });

    for (const blankMarkdown of ["", "   \n\t  "]) {
      await fs.writeFile(
        recPath,
        JSON.stringify({
          schemaVersion: 1,
          date: DATE,
          memorySubjectKey: SUBJECT_KEY,
          roomId: recInput.roomId,
          recordingId: recInput.recordingId,
          sourceVersion: "ver_1:sha_valid",
          summary: { markdown: blankMarkdown, rawSha256: "sha_valid" },
          lastMessage: {
            messageId: "ver_1",
            createdAt: "2026-10-18T02:00:00Z",
          },
          updatedAt: "2026-10-18T02:00:00Z",
        }),
        "utf8",
      );
      await expect(readSessionlyCheckpoint(root, recInput)).resolves.toBe(
        undefined,
      );
    }

    const quarantined = (await fs.readdir(path.dirname(recPath))).filter(
      (name) => name.includes(".corrupt."),
    );
    expect(quarantined).toHaveLength(2);

    // Non-blank present summary remains valid.
    await fs.writeFile(
      recPath,
      JSON.stringify({
        schemaVersion: 1,
        date: DATE,
        memorySubjectKey: SUBJECT_KEY,
        roomId: recInput.roomId,
        recordingId: recInput.recordingId,
        sourceVersion: "ver_1:sha_valid",
        summary: { markdown: "# Summary\nShipped.", rawSha256: "sha_valid" },
        lastMessage: {
          messageId: "ver_1",
          createdAt: "2026-10-18T02:00:00Z",
        },
        updatedAt: "2026-10-18T02:00:00Z",
      }),
      "utf8",
    );
    await expect(
      readSessionlyCheckpoint(root, recInput),
    ).resolves.toMatchObject({
      summary: { markdown: "# Summary\nShipped.", rawSha256: "sha_valid" },
    });
  });

  it("R2 P2-1: propagates locked second-read EACCES and EPERM without quarantining or mutating a valid replacement", async () => {
    const input = {
      date: DATE,
      memorySubjectKey: SUBJECT_KEY,
      roomId: "room_locked_eacces",
    };
    const cpPath = sessionlyCheckpointPath(root, input);
    await fs.mkdir(path.dirname(cpPath), { recursive: true });
    await fs.writeFile(cpPath, "{corrupt-initial", "utf8");

    const validReplacement = {
      schemaVersion: 1 as const,
      date: DATE,
      memorySubjectKey: SUBJECT_KEY,
      roomId: input.roomId,
      lastMessage: {
        messageId: "msg_valid_locked",
        createdAt: "2026-10-18T06:00:00Z",
      },
      updatedAt: "2026-10-18T06:00:00Z",
    };
    const validBytes = `${JSON.stringify(validReplacement, null, 2)}\n`;

    // Case 1: locked second read hits real OS chmod 0o000 (EACCES) on non-root POSIX
    // (or injected EACCES on Windows/root) after a valid replacement lands.
    const canTestRealChmod =
      process.platform !== "win32" &&
      typeof process.getuid === "function" &&
      process.getuid() !== 0;
    const realReadFile = fs.readFile.bind(fs);
    let readCount = 0;
    const spy = vi.spyOn(fs, "readFile").mockImplementation(((
      filePath,
      ...rest
    ) => {
      if (typeof filePath === "string" && filePath === cpPath) {
        readCount += 1;
        if (readCount === 1) {
          return (async () => {
            const broken = await (
              realReadFile as (...args: unknown[]) => Promise<unknown>
            )(filePath, ...rest);
            await fs.writeFile(cpPath, validBytes, "utf8");
            if (canTestRealChmod) {
              await fs.chmod(cpPath, 0o000);
            }
            return broken;
          })();
        }
        if (readCount === 2 && !canTestRealChmod) {
          return Promise.reject(
            Object.assign(new Error("permission denied on re-read"), {
              code: "EACCES",
            }),
          );
        }
      }
      return (realReadFile as (...args: unknown[]) => Promise<unknown>)(
        filePath,
        ...rest,
      );
    }) as typeof fs.readFile);

    try {
      await expect(readSessionlyCheckpoint(root, input)).rejects.toMatchObject({
        code: "EACCES",
      });
    } finally {
      spy.mockRestore();
      if (canTestRealChmod) {
        await fs.chmod(cpPath, 0o600).catch(() => undefined);
      }
    }

    expect(await fs.readFile(cpPath, "utf8")).toBe(validBytes);
    expect(
      (await fs.readdir(path.dirname(cpPath))).filter(
        (name) => name.includes(".corrupt.") || name.endsWith(".lock"),
      ),
    ).toEqual([]);

    // Case 2: locked second read hits EPERM after replacement.
    await fs.writeFile(cpPath, "{corrupt-initial-2", "utf8");
    readCount = 0;
    const epermSpy = vi.spyOn(fs, "readFile").mockImplementation(((
      filePath,
      ...rest
    ) => {
      if (typeof filePath === "string" && filePath === cpPath) {
        readCount += 1;
        if (readCount === 1) {
          return (async () => {
            const broken = await (
              realReadFile as (...args: unknown[]) => Promise<unknown>
            )(filePath, ...rest);
            await fs.writeFile(cpPath, validBytes, "utf8");
            return broken;
          })();
        }
        if (readCount === 2) {
          return Promise.reject(
            Object.assign(new Error("operation not permitted on re-read"), {
              code: "EPERM",
            }),
          );
        }
      }
      return (realReadFile as (...args: unknown[]) => Promise<unknown>)(
        filePath,
        ...rest,
      );
    }) as typeof fs.readFile);

    await expect(readSessionlyCheckpoint(root, input)).rejects.toMatchObject({
      code: "EPERM",
    });
    epermSpy.mockRestore();

    expect(await fs.readFile(cpPath, "utf8")).toBe(validBytes);
    expect(
      (await fs.readdir(path.dirname(cpPath))).filter(
        (name) => name.includes(".corrupt.") || name.endsWith(".lock"),
      ),
    ).toEqual([]);
  });

  it("R2 P1-1: reclaims dead-PID crash orphans promptly while failing closed on EPERM", async () => {
    const target = path.join(root, "dead-pid-target.json");
    const lockPath = atomicFileLockPath(target);
    await writeAtomicJsonFile(target, { version: 1 });

    // Unit-check isLocalProcessAlive error classification directly: ESRCH -> dead, EPERM -> alive.
    const killSpy = vi.spyOn(process, "kill");
    killSpy.mockImplementationOnce(() => {
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    });
    expect(isLocalProcessAlive(999_991)).toBe(false);

    killSpy.mockImplementationOnce(() => {
      throw Object.assign(new Error("operation not permitted"), {
        code: "EPERM",
      });
    });
    expect(isLocalProcessAlive(999_992)).toBe(true);
    killSpy.mockRestore();

    // Fresh lockfile owned by a dead local PID is reclaimed immediately (far below staleMs).
    const nowMs = Date.now();
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        token: "dead-owner-token",
        pid: 999_991,
        hostname: os.hostname(),
        acquiredAtMs: nowMs,
        updatedAtMs: nowMs,
      }),
      "utf8",
    );

    const startedAt = Date.now();
    await writeAtomicJsonFile(
      target,
      { version: 2 },
      {
        staleMs: 30_000,
        timeoutMs: 2_000,
        isPidAlive: () => false,
      },
    );
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({
      version: 2,
    });
    await expect(fs.lstat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });

    // Fresh lockfile whose PID probe returns EPERM must be treated as alive (fail closed).
    const otherUserLock = {
      token: "other-user-live-token",
      pid: 999_992,
      hostname: os.hostname(),
      acquiredAtMs: Date.now(),
      updatedAtMs: Date.now(),
    };
    await fs.writeFile(lockPath, JSON.stringify(otherUserLock), "utf8");
    const epermKillSpy = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("operation not permitted"), {
        code: "EPERM",
      });
    });

    await expect(
      writeAtomicJsonFile(
        target,
        { version: 3 },
        {
          staleMs: 30_000,
          timeoutMs: 70,
          initialDelayMs: 5,
          maxDelayMs: 15,
        },
      ),
    ).rejects.toBeInstanceOf(AtomicFileLockTimeoutError);
    epermKillSpy.mockRestore();

    // Other user's live lock and prior target bytes remain intact, with no .tmp leftovers.
    expect(JSON.parse(await fs.readFile(lockPath, "utf8"))).toEqual(
      otherUserLock,
    );
    expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({
      version: 2,
    });
    expect(
      (await fs.readdir(root)).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);
  });

  it("R2 P1-1: fails boundedly on non-empty directory blockers, persistent Windows EPERM, and respects corrupt lock grace", async () => {
    const target = path.join(root, "blocked-lock-target.json");
    const lockPath = atomicFileLockPath(target);
    await writeAtomicJsonFile(target, { version: 1 });

    // 1. Non-empty backdated directory at lockPath fails immediately with EISDIR without deleting it.
    await fs.mkdir(path.join(lockPath, "nested"), { recursive: true });
    const oldTime = new Date(Date.now() - 120_000);
    await fs.utimes(lockPath, oldTime, oldTime);

    await expect(
      writeAtomicJsonFile(
        target,
        { version: 2 },
        { staleMs: 10, timeoutMs: 200 },
      ),
    ).rejects.toMatchObject({ code: "EISDIR" });
    expect((await fs.lstat(path.join(lockPath, "nested"))).isDirectory()).toBe(
      true,
    );
    expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({
      version: 1,
    });
    expect(
      (await fs.readdir(root)).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);
    await fs.rm(lockPath, { recursive: true, force: true });

    // 2. Persistent Windows EPERM on lockfile inspection terminates at the monotonic deadline.
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        token: "win-stale",
        pid: 999_993,
        hostname: os.hostname(),
        acquiredAtMs: Date.now() - 60_000,
        updatedAtMs: Date.now() - 60_000,
      }),
      "utf8",
    );
    const originalPlatform = Object.getOwnPropertyDescriptor(
      process,
      "platform",
    )!;
    Object.defineProperty(process, "platform", {
      value: "win32",
      configurable: true,
    });
    const realReadFile = fs.readFile.bind(fs);
    const winReadSpy = vi.spyOn(fs, "readFile").mockImplementation(((
      filePath,
      ...rest
    ) => {
      if (typeof filePath === "string" && filePath === lockPath) {
        return Promise.reject(
          Object.assign(new Error("windows sharing violation"), {
            code: "EPERM",
          }),
        );
      }
      return (realReadFile as (...args: unknown[]) => Promise<unknown>)(
        filePath,
        ...rest,
      );
    }) as typeof fs.readFile);
    try {
      const startedAt = Date.now();
      await expect(
        writeAtomicJsonFile(
          target,
          { version: 3 },
          {
            staleMs: 10,
            timeoutMs: 80,
            initialDelayMs: 5,
            maxDelayMs: 15,
          },
        ),
      ).rejects.toBeInstanceOf(AtomicFileLockTimeoutError);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    } finally {
      winReadSpy.mockRestore();
      Object.defineProperty(process, "platform", originalPlatform);
    }
    expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({
      version: 1,
    });
    expect(
      (await fs.readdir(root)).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);

    // 3. Corrupt/empty lockfile younger than corruptGraceMs is not clobbered; once past grace it is reclaimed.
    await fs.writeFile(lockPath, "", "utf8");
    await expect(
      writeAtomicJsonFile(
        target,
        { version: 4 },
        {
          corruptGraceMs: 60_000,
          timeoutMs: 50,
          initialDelayMs: 5,
          maxDelayMs: 10,
        },
      ),
    ).rejects.toBeInstanceOf(AtomicFileLockTimeoutError);
    expect(await fs.readFile(lockPath, "utf8")).toBe("");

    await fs.utimes(lockPath, oldTime, oldTime);
    await writeAtomicJsonFile(
      target,
      { version: 4 },
      { corruptGraceMs: 1_000, timeoutMs: 500 },
    );
    expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({
      version: 4,
    });
    await expect(fs.lstat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });

    // 4. Non-EEXIST error on lock open (e.g. EROFS/EACCES) surfaces immediately without retrying.
    const realOpen = fs.open.bind(fs);
    let openLockAttempts = 0;
    const rofsSpy = vi
      .spyOn(fs, "open")
      .mockImplementation(async (filePath, flags, mode) => {
        if (String(filePath) === lockPath) {
          openLockAttempts += 1;
          throw Object.assign(new Error("read-only filesystem"), {
            code: "EROFS",
          });
        }
        return realOpen(filePath, flags, mode);
      });
    await expect(
      writeAtomicJsonFile(target, { version: 5 }, { timeoutMs: 500 }),
    ).rejects.toMatchObject({ code: "EROFS" });
    rofsSpy.mockRestore();
    expect(openLockAttempts).toBe(1);
    expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({
      version: 4,
    });
    expect(
      (await fs.readdir(root)).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);
  });

  it("R2 P1-2: competing stale-lock reclaimers never delete the winner's live lock", async () => {
    const target = path.join(root, "competing-reclaim.json");
    const lockPath = atomicFileLockPath(target);
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        token: "stale-initial",
        pid: 999_994,
        hostname: os.hostname(),
        acquiredAtMs: Date.now() - 60_000,
        updatedAtMs: Date.now() - 60_000,
      }),
      "utf8",
    );

    let activeCount = 0;
    let maxActiveCount = 0;
    const order: string[] = [];

    const runContender = (label: string) =>
      withAtomicFileLock(
        target,
        async (lock) => {
          activeCount += 1;
          maxActiveCount = Math.max(maxActiveCount, activeCount);
          order.push(`${label}:start`);
          await lock.assertOwned();
          // Hold long enough for the rival contender to execute multiple backoff/reclaim checks.
          await new Promise((resolve) => setTimeout(resolve, 60));
          await lock.assertOwned();
          const onDisk = JSON.parse(await fs.readFile(lockPath, "utf8")) as {
            token: string;
          };
          expect(onDisk.token).toBe(lock.token);
          order.push(`${label}:end`);
          activeCount -= 1;
          return lock.token;
        },
        {
          bypassProcessQueue: true,
          staleMs: 5_000,
          timeoutMs: 2_000,
          initialDelayMs: 5,
          maxDelayMs: 15,
        },
      );

    const [tokenA, tokenB] = await Promise.all([
      runContender("A"),
      runContender("B"),
    ]);
    expect(tokenA).not.toBe(tokenB);
    expect(maxActiveCount).toBe(1);
    expect(order).toHaveLength(4);
    expect(order[0]!.split(":")[0]).toBe(order[1]!.split(":")[0]);
    expect(order[2]!.split(":")[0]).toBe(order[3]!.split(":")[0]);
    await expect(fs.lstat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("R2 P1-2: lock-lost fencing stops a paused stale reader or writer from mutating a successor's file or deleting its lock", async () => {
    // Sub-case A: paused Reader A whose stale lock is reclaimed by live Process B (still holding lock T_B).
    const targetA = path.join(root, "fenced-reader-live-successor.json");
    const lockPathA = atomicFileLockPath(targetA);
    await fs.writeFile(targetA, "{broken-a", "utf8");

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

    const realReadFile = fs.readFile.bind(fs);
    let targetAReads = 0;
    let readerPaused!: () => void;
    const readerPausedPromise = new Promise<void>((resolve) => {
      readerPaused = resolve;
    });
    let resumeReader!: () => void;
    const resumeReaderGate = new Promise<void>((resolve) => {
      resumeReader = resolve;
    });

    const spyA = vi.spyOn(fs, "readFile").mockImplementation(((
      filePath,
      ...rest
    ) => {
      if (typeof filePath === "string" && filePath === targetA) {
        targetAReads += 1;
        if (targetAReads === 2) {
          return (async () => {
            const raw = await (
              realReadFile as (...args: unknown[]) => Promise<unknown>
            )(filePath, ...rest);
            readerPaused();
            await resumeReaderGate;
            return raw;
          })();
        }
      }
      return (realReadFile as (...args: unknown[]) => Promise<unknown>)(
        filePath,
        ...rest,
      );
    }) as typeof fs.readFile);

    const readerAPromise = readRecoverableJsonFile(targetA, parseObj, {
      bypassProcessQueue: true,
      staleMs: 40,
      timeoutMs: 1_000,
      initialDelayMs: 5,
      maxDelayMs: 10,
    });
    await readerPausedPromise;
    await new Promise((resolve) => setTimeout(resolve, 60));

    let successorAcquired!: () => void;
    const successorAcquiredPromise = new Promise<void>((resolve) => {
      successorAcquired = resolve;
    });
    let releaseSuccessor!: () => void;
    const releaseSuccessorGate = new Promise<void>((resolve) => {
      releaseSuccessor = resolve;
    });
    let successorToken = "";

    const successorPromise = withAtomicFileLock(
      targetA,
      async (lock) => {
        successorToken = lock.token;
        await fs.writeFile(
          targetA,
          JSON.stringify({ ok: true, owner: "B" }),
          "utf8",
        );
        successorAcquired();
        await releaseSuccessorGate;
      },
      {
        bypassProcessQueue: true,
        staleMs: 40,
        timeoutMs: 1_000,
        initialDelayMs: 5,
        maxDelayMs: 10,
      },
    );

    await successorAcquiredPromise;
    resumeReader();

    await expect(readerAPromise).rejects.toBeInstanceOf(
      AtomicFileLockLostError,
    );
    spyA.mockRestore();

    // Process B's valid file was NOT quarantined AND Process B's live lock token is still intact!
    expect(JSON.parse(await fs.readFile(targetA, "utf8"))).toEqual({
      ok: true,
      owner: "B",
    });
    expect(
      (await fs.readdir(root)).filter((name) =>
        name.startsWith("fenced-reader-live-successor.json.corrupt."),
      ),
    ).toEqual([]);
    const liveLockOnDisk = JSON.parse(await fs.readFile(lockPathA, "utf8")) as {
      token: string;
    };
    expect(liveLockOnDisk.token).toBe(successorToken);

    releaseSuccessor();
    await successorPromise;
    await expect(fs.lstat(lockPathA)).rejects.toMatchObject({ code: "ENOENT" });

    // Sub-case B: paused Reader A wakes up AFTER Process B already published valid JSON and released.
    const targetB = path.join(root, "fenced-reader-released-successor.json");
    await fs.writeFile(targetB, "{broken-b", "utf8");
    let targetBReads = 0;
    let readerBPaused!: () => void;
    const readerBPausedPromise = new Promise<void>((resolve) => {
      readerBPaused = resolve;
    });
    let resumeReaderB!: () => void;
    const resumeReaderBGate = new Promise<void>((resolve) => {
      resumeReaderB = resolve;
    });
    const spyB = vi.spyOn(fs, "readFile").mockImplementation(((
      filePath,
      ...rest
    ) => {
      if (typeof filePath === "string" && filePath === targetB) {
        targetBReads += 1;
        if (targetBReads === 2) {
          return (async () => {
            const raw = await (
              realReadFile as (...args: unknown[]) => Promise<unknown>
            )(filePath, ...rest);
            readerBPaused();
            await resumeReaderBGate;
            return raw;
          })();
        }
      }
      return (realReadFile as (...args: unknown[]) => Promise<unknown>)(
        filePath,
        ...rest,
      );
    }) as typeof fs.readFile);

    const readerBPromise = readRecoverableJsonFile(targetB, parseObj, {
      bypassProcessQueue: true,
      staleMs: 40,
      timeoutMs: 1_000,
    });
    await readerBPausedPromise;
    await new Promise((resolve) => setTimeout(resolve, 60));
    await writeAtomicJsonFile(
      targetB,
      { ok: true, owner: "B2" },
      { bypassProcessQueue: true, staleMs: 40, timeoutMs: 1_000 },
    );
    resumeReaderB();
    await expect(readerBPromise).rejects.toBeInstanceOf(
      AtomicFileLockLostError,
    );
    spyB.mockRestore();
    expect(JSON.parse(await fs.readFile(targetB, "utf8"))).toEqual({
      ok: true,
      owner: "B2",
    });
    expect(
      (await fs.readdir(root)).filter((name) =>
        name.startsWith("fenced-reader-released-successor.json.corrupt."),
      ),
    ).toEqual([]);

    // Sub-case C: paused Writer A aborts before atomic rename when its stale lock was reclaimed.
    const targetC = path.join(root, "fenced-writer.json");
    const lockPathC = atomicFileLockPath(targetC);
    await writeAtomicJsonFile(targetC, { ok: true, owner: "initial" });

    const realLstat = fs.lstat.bind(fs);
    let writerLockChecks = 0;
    let writerPaused!: () => void;
    const writerPausedPromise = new Promise<void>((resolve) => {
      writerPaused = resolve;
    });
    let resumeWriter!: () => void;
    const resumeWriterGate = new Promise<void>((resolve) => {
      resumeWriter = resolve;
    });
    const spyC = vi.spyOn(fs, "lstat").mockImplementation(((
      filePath,
      ...rest
    ) => {
      if (String(filePath) === lockPathC) {
        writerLockChecks += 1;
        if (writerLockChecks === 1) {
          return (async () => {
            writerPaused();
            await resumeWriterGate;
            return (realLstat as (...args: unknown[]) => Promise<unknown>)(
              filePath,
              ...rest,
            );
          })();
        }
      }
      return (realLstat as (...args: unknown[]) => Promise<unknown>)(
        filePath,
        ...rest,
      );
    }) as typeof fs.lstat);

    const writerAPromise = writeAtomicJsonFile(
      targetC,
      { ok: true, owner: "stale_A" },
      { bypassProcessQueue: true, staleMs: 40, timeoutMs: 1_000 },
    );
    await writerPausedPromise;
    await new Promise((resolve) => setTimeout(resolve, 60));

    // Process B reclaims Writer A's stale lock, writes B3, and keeps lock T_B alive while A resumes.
    let writerBReady!: () => void;
    const writerBReadyPromise = new Promise<void>((resolve) => {
      writerBReady = resolve;
    });
    let releaseWriterB!: () => void;
    const releaseWriterBGate = new Promise<void>((resolve) => {
      releaseWriterB = resolve;
    });
    let writerBToken = "";
    const writerBPromise = withAtomicFileLock(
      targetC,
      async (lock) => {
        writerBToken = lock.token;
        await fs.writeFile(
          targetC,
          JSON.stringify({ ok: true, owner: "B3" }),
          "utf8",
        );
        writerBReady();
        await releaseWriterBGate;
      },
      { bypassProcessQueue: true, staleMs: 40, timeoutMs: 1_000 },
    );

    await writerBReadyPromise;
    resumeWriter();

    await expect(writerAPromise).rejects.toBeInstanceOf(
      AtomicFileLockLostError,
    );
    spyC.mockRestore();

    // Writer A cleaned up its .tmp, left B3 untouched, and did not delete B's live lock!
    expect(JSON.parse(await fs.readFile(targetC, "utf8"))).toEqual({
      ok: true,
      owner: "B3",
    });
    expect(
      (await fs.readdir(root)).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);
    const liveWriterBLock = JSON.parse(
      await fs.readFile(lockPathC, "utf8"),
    ) as { token: string };
    expect(liveWriterBLock.token).toBe(writerBToken);

    releaseWriterB();
    await writerBPromise;
    await expect(fs.lstat(lockPathC)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("R2 P1-1: propagates unexpected release failures when operation succeeded and preserves primary errors without masking", async () => {
    const target = path.join(root, "release-error.json");
    const lockPath = atomicFileLockPath(target);
    const realUnlink = fs.unlink.bind(fs);

    // 1. Unexpected EIO on lock release propagates when operation succeeded.
    const eioSpy = vi.spyOn(fs, "unlink").mockImplementation(async (p) => {
      if (String(p) === lockPath) {
        throw Object.assign(new Error("unlink I/O failure"), { code: "EIO" });
      }
      return realUnlink(p);
    });
    await expect(
      withAtomicFileLock(target, async () => "ok"),
    ).rejects.toMatchObject({ code: "EIO" });
    eioSpy.mockRestore();
    await fs.unlink(lockPath).catch(() => undefined);

    // 2. When operation throws, a secondary release failure is logged and never masks the primary error.
    const maskSpy = vi.spyOn(fs, "unlink").mockImplementation(async (p) => {
      if (String(p) === lockPath) {
        throw Object.assign(new Error("secondary release failure"), {
          code: "EIO",
        });
      }
      return realUnlink(p);
    });
    await expect(
      withAtomicFileLock(target, async () => {
        throw new Error("primary operation failure");
      }),
    ).rejects.toThrow("primary operation failure");
    maskSpy.mockRestore();
    await fs.unlink(lockPath).catch(() => undefined);

    const parsedLogs = logLines.map((line) => JSON.parse(line));
    expect(parsedLogs).toContainEqual(
      expect.objectContaining({
        level: "warn",
        event: "memory.atomic_file_lock_release_failed",
        lock_file: path.basename(lockPath),
        primary_error: "primary operation failure",
      }),
    );
  });
});
