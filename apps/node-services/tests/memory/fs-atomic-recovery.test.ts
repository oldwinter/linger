import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureDailyCollection,
  type DailyOptions,
} from "../../src/memory/daily-cli.js";
import { UnsafeDirectoryError } from "../../src/memory/filesystem-lock.js";
import {
  AtomicFileLockLostError,
  AtomicFileLockTimeoutError,
  atomicFileLockPath,
  classifyLocalProcess,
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

  it("fsyncs the temp file before closing and atomically renaming, leaving no temp or lock artifacts", async () => {
    const target = path.join(root, "nested", "state.json");
    const tmpCallOrder: string[] = [];
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (filePath, flags, mode) => {
      const handle = await realOpen(filePath, flags, mode);
      if (typeof filePath === "string" && filePath.endsWith(".tmp")) {
        const realWriteFile = handle.writeFile.bind(handle);
        const realSync = handle.sync.bind(handle);
        const realClose = handle.close.bind(handle);
        handle.writeFile = async (...args) => {
          tmpCallOrder.push("writeFile");
          return realWriteFile(...args);
        };
        handle.sync = async () => {
          tmpCallOrder.push("sync");
          return realSync();
        };
        handle.close = async () => {
          tmpCallOrder.push("close");
          return realClose();
        };
      }
      return handle;
    });

    await writeAtomicJsonFile(target, { ok: true, count: 1 });

    expect(tmpCallOrder).toEqual(["writeFile", "sync", "close"]);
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
    const realRename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (typeof to === "string" && to.includes(".corrupt.")) {
        throw Object.assign(new Error("rename denied"), { code: "EPERM" });
      }
      return realRename(from, to);
    });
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
          if (typeof to === "string" && to === target) {
            transientAttempts += 1;
            if (transientAttempts <= 2) {
              throw Object.assign(new Error("transient lock"), {
                code: transientAttempts === 1 ? "EBUSY" : "EPERM",
              });
            }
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
      const exhaustSpy = vi
        .spyOn(fs, "rename")
        .mockImplementation(async (from, to) => {
          if (typeof to === "string" && to === target) {
            exhaustAttempts += 1;
            throw Object.assign(new Error("permanently locked"), {
              code: "EBUSY",
            });
          }
          return realRename(from, to);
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
        .mockImplementation(async (from, to) => {
          if (typeof to === "string" && to.includes(".corrupt.")) {
            quarantineAttempts += 1;
            throw Object.assign(new Error("quarantine denied"), {
              code: "EPERM",
            });
          }
          return realRename(from, to);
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

    // Reverse interleaving (true cross-process Bakery lock contention via bypassProcessQueue):
    // Reader A holds ticket 1 inside quarantine rename while Writer B publishes ticket 2 and waits in Step 4.
    vi.restoreAllMocks();
    const reversePath = path.join(root, "cross-process-reverse.json");
    const reverseLockDir = atomicFileLockPath(reversePath);
    const corruptPayload = "{corrupt-first";
    await fs.writeFile(reversePath, corruptPayload, "utf8");

    const realRename = fs.rename.bind(fs);
    const realReaddir = fs.readdir.bind(fs);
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
    let contentionScans = 0;

    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (typeof to === "string" && to.includes(".corrupt.")) {
        quarantineEntered();
        await quarantineGate;
      }
      return realRename(from, to);
    });
    vi.spyOn(fs, "readdir").mockImplementation(((dirPath, ...rest) => {
      return (realReaddir as (...args: unknown[]) => Promise<unknown>)(
        dirPath,
        ...rest,
      ).then((entries) => {
        if (
          typeof dirPath === "string" &&
          path.basename(dirPath) === path.basename(reverseLockDir) &&
          Array.isArray(entries) &&
          entries.filter(
            (name) => typeof name === "string" && name.endsWith(".ticket"),
          ).length >= 2
        ) {
          contentionScans += 1;
          if (contentionScans >= 2) {
            writerContended();
          }
        }
        return entries;
      });
    }) as typeof fs.readdir);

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

    // Wait until Writer B has actually scanned the Bakery directory and contended behind Reader A's ticket.
    await writerContendedPromise;
    expect(contentionScans).toBeGreaterThanOrEqual(2);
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

  it("R4 P1-1: never steals aged live or EPERM local owners, even when paused inside rename after final assertOwned", async () => {
    const target = path.join(root, "non-stealable-local.json");
    const lockDir = atomicFileLockPath(target);
    await writeAtomicJsonFile(target, { version: 1 });

    // 1. Direct unit check of classifyLocalProcess / isLocalProcessAlive.
    expect(classifyLocalProcess(process.pid)).toBe("alive");
    const killSpy = vi.spyOn(process, "kill");
    killSpy.mockImplementationOnce(() => {
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    });
    expect(classifyLocalProcess(999_991)).toBe("dead");
    expect(isLocalProcessAlive(0)).toBe(false);

    killSpy.mockImplementationOnce(() => {
      throw Object.assign(new Error("operation not permitted"), {
        code: "EPERM",
      });
    });
    expect(classifyLocalProcess(999_992)).toBe("eperm");
    killSpy.mockRestore();

    // 2. 1-hour-old live local ticket and 1-hour-old EPERM local ticket are NEVER stolen.
    await fs.mkdir(lockDir, { recursive: true });
    const oneHourAgoMs = Date.now() - 3_600_000;
    const oneHourAgoDate = new Date(oneHourAgoMs);

    const liveTicketPath = path.join(
      lockDir,
      "0000000000000001-live_own.ticket",
    );
    await fs.writeFile(
      liveTicketPath,
      JSON.stringify({
        version: 1,
        token: "live_own",
        pid: process.pid,
        hostname: os.hostname(),
        createdAtMs: oneHourAgoMs,
        seq: 1,
      }),
      "utf8",
    );
    await fs.utimes(liveTicketPath, oneHourAgoDate, oneHourAgoDate);

    await expect(
      writeAtomicJsonFile(
        target,
        { version: 2 },
        {
          bypassProcessQueue: true,
          timeoutMs: 60,
          initialDelayMs: 5,
          maxDelayMs: 15,
          remoteStaleMs: 10,
        },
      ),
    ).rejects.toBeInstanceOf(AtomicFileLockTimeoutError);
    expect((await fs.lstat(liveTicketPath)).isFile()).toBe(true);
    await fs.unlink(liveTicketPath);

    const epermTicketPath = path.join(
      lockDir,
      "0000000000000001-eperm_own.ticket",
    );
    await fs.writeFile(
      epermTicketPath,
      JSON.stringify({
        version: 1,
        token: "eperm_own",
        pid: 999_992,
        hostname: os.hostname(),
        createdAtMs: oneHourAgoMs,
        seq: 1,
      }),
      "utf8",
    );
    await fs.utimes(epermTicketPath, oneHourAgoDate, oneHourAgoDate);

    await expect(
      writeAtomicJsonFile(
        target,
        { version: 3 },
        {
          bypassProcessQueue: true,
          timeoutMs: 60,
          initialDelayMs: 5,
          maxDelayMs: 15,
          remoteStaleMs: 10,
          classifyPid: (pid) => (pid === 999_992 ? "eperm" : "alive"),
        },
      ),
    ).rejects.toBeInstanceOf(AtomicFileLockTimeoutError);
    expect((await fs.lstat(epermTicketPath)).isFile()).toBe(true);
    expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({
      version: 1,
    });
    await fs.rm(lockDir, { recursive: true, force: true });

    // 3. Deterministic pause inside fs.rename AFTER last assertOwned() check:
    // even with a backdated ticket and future wall clock, a second writer CANNOT steal or publish.
    const corruptTarget = path.join(root, "paused-quarantine-rename.json");
    const corruptLockDir = atomicFileLockPath(corruptTarget);
    const brokenBytes = "{truncated-payload";
    await fs.writeFile(corruptTarget, brokenBytes, "utf8");

    const realRename = fs.rename.bind(fs);
    let renameEntered!: () => void;
    const renameEnteredPromise = new Promise<void>((resolve) => {
      renameEntered = resolve;
    });
    let releaseRename!: () => void;
    const releaseRenameGate = new Promise<void>((resolve) => {
      releaseRename = resolve;
    });

    const renameSpy = vi
      .spyOn(fs, "rename")
      .mockImplementation(async (from, to) => {
        if (typeof to === "string" && to.includes(".corrupt.")) {
          renameEntered();
          await releaseRenameGate;
        }
        return realRename(from, to);
      });

    const parseObj = (value: unknown): { ok: true } | undefined =>
      typeof value === "object" &&
      value !== null &&
      "ok" in value &&
      (value as { ok?: unknown }).ok === true
        ? { ok: true }
        : undefined;

    const readerPromise = readRecoverableJsonFile(corruptTarget, parseObj, {
      bypassProcessQueue: true,
    });
    await renameEnteredPromise;

    // Backdate Reader A's ticket by 1 hour to simulate a long pause after its last ownership check.
    const ticketFiles = (await fs.readdir(corruptLockDir)).filter((name) =>
      name.endsWith(".ticket"),
    );
    expect(ticketFiles).toHaveLength(1);
    await fs.utimes(
      path.join(corruptLockDir, ticketFiles[0]!),
      oneHourAgoDate,
      oneHourAgoDate,
    );

    // Writer B with future clock CANNOT steal Reader A's live local ticket or publish a replacement.
    await expect(
      writeAtomicJsonFile(
        corruptTarget,
        { ok: true },
        {
          bypassProcessQueue: true,
          timeoutMs: 70,
          initialDelayMs: 5,
          maxDelayMs: 15,
          remoteStaleMs: 10,
          now: () => Date.now() + 3_600_000,
        },
      ),
    ).rejects.toBeInstanceOf(AtomicFileLockTimeoutError);

    // Resume Reader A: it quarantines ONLY the original corrupt bytes, never a valid replacement.
    releaseRename();
    const readerResult = await readerPromise;
    renameSpy.mockRestore();

    expect(readerResult.status).toBe("corrupt");
    const quarantinedPath =
      readerResult.status === "corrupt" ? readerResult.quarantinedPath! : "";
    expect(await fs.readFile(quarantinedPath, "utf8")).toBe(brokenBytes);

    // Subsequent publication succeeds cleanly.
    await writeAtomicJsonFile(
      corruptTarget,
      { ok: true },
      { bypassProcessQueue: true },
    );
    expect(JSON.parse(await fs.readFile(corruptTarget, "utf8"))).toEqual({
      ok: true,
    });
    await expect(fs.lstat(corruptLockDir)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("R4 P1-2: ABA-free dead-ticket reclaim prevents a stalled reclaimer from touching a successor's ticket, and serializes concurrent choosers", async () => {
    const target = path.join(root, "aba-free-reclaim.json");
    const lockDir = atomicFileLockPath(target);
    await fs.mkdir(lockDir, { recursive: true });

    // Pre-create a dead-PID ticket (seq 1) and a dead-PID temp artifact.
    const deadTicketName = "0000000000000001-dead_owner.ticket";
    const deadTicketPath = path.join(lockDir, deadTicketName);
    const deadTmpPath = path.join(lockDir, ".tmp.999991.dead-temp");
    await fs.writeFile(
      deadTicketPath,
      JSON.stringify({
        version: 1,
        token: "dead_owner",
        pid: 999_991,
        hostname: os.hostname(),
        createdAtMs: Date.now(),
        seq: 1,
      }),
      "utf8",
    );
    await fs.writeFile(deadTmpPath, "partial", "utf8");

    // Pre-create live contender B's ticket at seq 2? Better: let B and A both run full Bakery
    // acquisition with B getting seq 2 and A getting seq 3, while A pauses right before unlink(deadTicketPath)!
    const realUnlink = fs.unlink.bind(fs);
    const realRename = fs.rename.bind(fs);

    let bTicketPublished!: () => void;
    const bTicketPublishedPromise = new Promise<void>((resolve) => {
      bTicketPublished = resolve;
    });
    let aUnlinkPaused!: () => void;
    const aUnlinkPausedPromise = new Promise<void>((resolve) => {
      aUnlinkPaused = resolve;
    });
    let resumeAUnlink!: () => void;
    const resumeAUnlinkGate = new Promise<void>((resolve) => {
      resumeAUnlink = resolve;
    });
    let holdB!: () => void;
    const holdBGate = new Promise<void>((resolve) => {
      holdB = resolve;
    });
    let bAcquired!: () => void;
    const bAcquiredPromise = new Promise<void>((resolve) => {
      bAcquired = resolve;
    });
    let allowBStep4!: () => void;
    const allowBStep4Gate = new Promise<void>((resolve) => {
      allowBStep4 = resolve;
    });

    // Ensure B publishes seq=2 ticket first, pauses at Step 3 choosing unlink until A publishes seq=3
    // and pauses right before unlinking deadTicketPath; then B unlinks deadTicketPath and acquires!
    let bTicketPath = "";
    let aPausedOnce = false;
    const renameSpy = vi
      .spyOn(fs, "rename")
      .mockImplementation(async (from, to) => {
        const result = await realRename(from, to);
        if (
          typeof to === "string" &&
          path.basename(to).startsWith("0000000000000002-") &&
          to.endsWith(".ticket")
        ) {
          bTicketPath = to;
          bTicketPublished();
        }
        return result;
      });
    const unlinkSpy = vi.spyOn(fs, "unlink").mockImplementation(async (p) => {
      const targetStr = String(p);
      if (targetStr.endsWith(".choosing") && bTicketPath !== "") {
        // Hold B at Step 3 until A has published seq=3 and paused right before unlinking T_dead.
        if (targetStr.includes(path.basename(bTicketPath).slice(17, -7))) {
          await allowBStep4Gate;
        }
      }
      if (path.basename(targetStr) === deadTicketName && !aPausedOnce) {
        aPausedOnce = true;
        aUnlinkPaused();
        await resumeAUnlinkGate;
      }
      return realUnlink(p);
    });

    const classifyPid = (pid: number) =>
      pid === 999_991 ? ("dead" as const) : ("alive" as const);
    const events: string[] = [];

    const bPromise = withAtomicFileLock(
      target,
      async (lock) => {
        events.push("B:acquired");
        bAcquired();
        await holdBGate;
        await lock.assertOwned();
        expect((await fs.lstat(lock.ticketPath)).isFile()).toBe(true);
        events.push("B:releasing");
      },
      {
        bypassProcessQueue: true,
        timeoutMs: 3_000,
        initialDelayMs: 5,
        maxDelayMs: 15,
        classifyPid,
      },
    );

    await bTicketPublishedPromise;

    const aPromise = withAtomicFileLock(
      target,
      async (lock) => {
        events.push("A:acquired");
        await lock.assertOwned();
        events.push("A:releasing");
      },
      {
        bypassProcessQueue: true,
        timeoutMs: 3_000,
        initialDelayMs: 5,
        maxDelayMs: 15,
        classifyPid,
      },
    );

    // Wait until A has inspected T_dead and paused right before fs.unlink(T_dead).
    await aUnlinkPausedPromise;
    // Now let B finish Step 3, unlink T_dead itself, and acquire live ticket seq=2!
    allowBStep4();
    await bAcquiredPromise;

    // Resume stalled Reclaimer A's unlink(T_dead): it gets ENOENT on T_dead and MUST NOT touch B's ticket!
    resumeAUnlink();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect((await fs.lstat(bTicketPath)).isFile()).toBe(true);
    expect(events).toEqual(["B:acquired"]);

    // Release B -> A acquires cleanly after B finishes!
    holdB();
    await Promise.all([bPromise, aPromise]);
    renameSpy.mockRestore();
    unlinkSpy.mockRestore();

    expect(events).toEqual([
      "B:acquired",
      "B:releasing",
      "A:acquired",
      "A:releasing",
    ]);
    await expect(fs.lstat(deadTmpPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(fs.lstat(lockDir)).rejects.toMatchObject({ code: "ENOENT" });

    // Concurrent choosing total-order mutual exclusion: synchronize 2 contenders inside Step 1 so
    // both read maxSeq=0 in Step 2 and get seq=1 with distinct UUID tokens.
    const target2 = path.join(root, "concurrent-choosing.json");
    const lockDir2 = atomicFileLockPath(target2);
    let choosersReady = 0;
    let releaseChoosers!: () => void;
    const choosersBarrier = new Promise<void>((resolve) => {
      releaseChoosers = resolve;
    });
    const realReaddir = fs.readdir.bind(fs);
    const barrierSpy = vi.spyOn(fs, "readdir").mockImplementation(((
      dirPath,
      ...rest
    ) => {
      if (
        typeof dirPath === "string" &&
        path.basename(dirPath) === path.basename(lockDir2) &&
        choosersReady < 2
      ) {
        choosersReady += 1;
        if (choosersReady === 2) releaseChoosers();
        return choosersBarrier.then(() =>
          (realReaddir as (...args: unknown[]) => Promise<unknown>)(
            dirPath,
            ...rest,
          ),
        );
      }
      return (realReaddir as (...args: unknown[]) => Promise<unknown>)(
        dirPath,
        ...rest,
      );
    }) as typeof fs.readdir);

    let inFlight = 0;
    let maxInFlight = 0;
    const seqs: number[] = [];
    const tokens: string[] = [];
    const runConcurrent = () =>
      withAtomicFileLock(
        target2,
        async (lock) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          seqs.push(lock.seq);
          tokens.push(lock.token);
          await new Promise((resolve) => setTimeout(resolve, 35));
          await lock.assertOwned();
          inFlight -= 1;
        },
        {
          bypassProcessQueue: true,
          timeoutMs: 3_000,
          initialDelayMs: 5,
          maxDelayMs: 15,
        },
      );

    await Promise.all([runConcurrent(), runConcurrent()]);
    barrierSpy.mockRestore();

    expect(maxInFlight).toBe(1);
    expect(seqs).toEqual([1, 1]);
    expect(tokens[0]! < tokens[1]!).toBe(true);
    await expect(fs.lstat(lockDir2)).rejects.toMatchObject({ code: "ENOENT" });

    // Vanished chooser rescan invariant: if B observes A.choosing in readdir and A then publishes
    // a lower ticket (0000000000000001-aaa < 0000000000000001-zzz) and unlinks A.choosing before B
    // inspects A.choosing (ENOENT), B MUST rescan readdir and block behind A's newly published ticket!
    const target3 = path.join(root, "vanished-chooser-rescan.json");
    const lockDir3 = atomicFileLockPath(target3);
    await fs.mkdir(lockDir3, { recursive: true });
    const aChoosingPath = path.join(
      lockDir3,
      "00000000-0000-0000-0000-000000000001.choosing",
    );
    const aTicketPath = path.join(
      lockDir3,
      "0000000000000001-00000000-0000-0000-0000-000000000001.ticket",
    );
    await fs.writeFile(
      aChoosingPath,
      JSON.stringify({
        version: 1,
        token: "00000000-0000-0000-0000-000000000001",
        pid: process.pid,
        hostname: os.hostname(),
        createdAtMs: Date.now(),
      }),
      "utf8",
    );

    const realLstat = fs.lstat.bind(fs);
    let swappedChooser = false;
    const swapSpy = vi.spyOn(fs, "lstat").mockImplementation(((p, ...rest) => {
      if (
        !swappedChooser &&
        typeof p === "string" &&
        path.basename(p) === path.basename(aChoosingPath)
      ) {
        swappedChooser = true;
        return (async () => {
          // Simulate A finishing Step 2 + Step 3 right after B's readdir saw A.choosing!
          await fs.writeFile(
            aTicketPath,
            JSON.stringify({
              version: 1,
              token: "00000000-0000-0000-0000-000000000001",
              pid: process.pid,
              hostname: os.hostname(),
              createdAtMs: Date.now(),
              seq: 1,
            }),
            "utf8",
          );
          await fs.unlink(aChoosingPath);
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

    await expect(
      withAtomicFileLock(target3, async () => "must-not-enter-while-a-holds", {
        bypassProcessQueue: true,
        timeoutMs: 80,
        initialDelayMs: 5,
        maxDelayMs: 15,
      }),
    ).rejects.toBeInstanceOf(AtomicFileLockTimeoutError);
    swapSpy.mockRestore();
    expect(swappedChooser).toBe(true);
    await fs.unlink(aTicketPath);
    await fs.rmdir(lockDir3).catch(() => undefined);
  });

  it("R4 P2-1: rolls back published ticket and lockDir when Step 3 unlink(.choosing) fails", async () => {
    const target = path.join(root, "step3-rollback.json");
    const lockDir = atomicFileLockPath(target);
    const realUnlink = fs.unlink.bind(fs);
    let injected = false;
    const unlinkSpy = vi.spyOn(fs, "unlink").mockImplementation(async (p) => {
      if (!injected && String(p).endsWith(".choosing")) {
        injected = true;
        throw Object.assign(new Error("choosing unlink I/O failure"), {
          code: "EIO",
        });
      }
      return realUnlink(p);
    });

    await expect(
      writeAtomicJsonFile(target, { attempt: 1 }, { bypassProcessQueue: true }),
    ).rejects.toMatchObject({ code: "EIO" });
    unlinkSpy.mockRestore();

    // Rollback removed BOTH .choosing and .ticket and rmdir'd lockDir; zero orphan tickets!
    await expect(fs.lstat(lockDir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      (await fs.readdir(root)).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);

    // Next caller immediately acquires and publishes without deadlocking.
    await writeAtomicJsonFile(
      target,
      { attempt: 2 },
      { bypassProcessQueue: true, timeoutMs: 500 },
    );
    expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({
      attempt: 2,
    });
  });

  it("R4 P3-1: checks monotonic deadline BEFORE every readdir, dead-ticket unlink, and acquisition", async () => {
    // Sub-case A: clock expires across the backoff sleep -> zero extra readdir calls after wake!
    const targetA = path.join(root, "deadline-before-readdir.json");
    const lockDirA = atomicFileLockPath(targetA);
    await fs.mkdir(lockDirA, { recursive: true });
    await fs.writeFile(
      path.join(lockDirA, "0000000000000001-live_blocker.ticket"),
      JSON.stringify({
        version: 1,
        token: "live_blocker",
        pid: process.pid,
        hostname: os.hostname(),
        createdAtMs: Date.now(),
        seq: 1,
      }),
      "utf8",
    );

    let clockMs = 0;
    let readdirCallsAfterExpiry = 0;
    let step4Scans = 0;
    const realReaddir = fs.readdir.bind(fs);
    const readdirSpy = vi.spyOn(fs, "readdir").mockImplementation(((
      dirPath,
      ...rest
    ) => {
      if (
        typeof dirPath === "string" &&
        path.basename(dirPath) === path.basename(lockDirA)
      ) {
        if (clockMs >= 25) {
          readdirCallsAfterExpiry += 1;
        }
        return (realReaddir as (...args: unknown[]) => Promise<unknown>)(
          dirPath,
          ...rest,
        ).then((entries) => {
          // Step 2 is the 1st readdir; Step 4 scan 1 is the 2nd readdir.
          step4Scans += 1;
          if (step4Scans === 2) {
            // Advance clock past deadlineMs=25 right after scan 1 discovers the blocker,
            // so waking from backoff (or before sleeping) hits monotonicNow >= deadlineMs immediately!
            setTimeout(() => {
              clockMs = 30;
            }, 2);
          }
          return entries;
        });
      }
      return (realReaddir as (...args: unknown[]) => Promise<unknown>)(
        dirPath,
        ...rest,
      );
    }) as typeof fs.readdir);

    await expect(
      withAtomicFileLock(targetA, async () => "should-not-acquire", {
        bypassProcessQueue: true,
        timeoutMs: 25,
        initialDelayMs: 15,
        maxDelayMs: 20,
        monotonicNow: () => clockMs,
      }),
    ).rejects.toBeInstanceOf(AtomicFileLockTimeoutError);
    readdirSpy.mockRestore();

    expect(readdirCallsAfterExpiry).toBe(0);
    // Caller A rolled back its own ticket while leaving live_blocker intact.
    expect(await fs.readdir(lockDirA)).toEqual([
      "0000000000000001-live_blocker.ticket",
    ]);

    // Sub-case B: clock expires right BEFORE dead-ticket unlink -> dead ticket is NOT unlinked!
    const targetB = path.join(root, "deadline-before-unlink.json");
    const lockDirB = atomicFileLockPath(targetB);
    await fs.mkdir(lockDirB, { recursive: true });
    const deadPath = path.join(lockDirB, "0000000000000001-dead_peer.ticket");
    await fs.writeFile(
      deadPath,
      JSON.stringify({
        version: 1,
        token: "dead_peer",
        pid: 999_993,
        hostname: os.hostname(),
        createdAtMs: Date.now(),
        seq: 1,
      }),
      "utf8",
    );

    let clockB = 0;
    const realReadFile = fs.readFile.bind(fs);
    const readSpy = vi.spyOn(fs, "readFile").mockImplementation(((
      filePath,
      ...rest
    ) => {
      const res = (realReadFile as (...args: unknown[]) => Promise<unknown>)(
        filePath,
        ...rest,
      );
      if (
        typeof filePath === "string" &&
        path.basename(filePath) === path.basename(deadPath)
      ) {
        // Advance clock past deadlineMs=20 during inspection of the dead peer, before unlink!
        clockB = 25;
      }
      return res;
    }) as typeof fs.readFile);

    await expect(
      withAtomicFileLock(targetB, async () => "should-not-acquire", {
        bypassProcessQueue: true,
        timeoutMs: 20,
        monotonicNow: () => clockB,
        classifyPid: (pid) => (pid === 999_993 ? "dead" : "alive"),
      }),
    ).rejects.toBeInstanceOf(AtomicFileLockTimeoutError);
    readSpy.mockRestore();

    // Dead peer ticket was NOT unlinked past deadline, and caller B rolled back its own ticket.
    expect(await fs.readdir(lockDirB)).toEqual([
      "0000000000000001-dead_peer.ticket",
    ]);
  });

  it("enforces fail-closed lockDir safety, remote-host staleness with heartbeat, corrupt grace, external ticket loss fencing, and release error rules", async () => {
    // 1. Regular file at lockDir fails closed with UnsafeDirectoryError without deleting it.
    const fileBlockerTarget = path.join(root, "file-blocker.json");
    const fileBlockerLockDir = atomicFileLockPath(fileBlockerTarget);
    await fs.writeFile(fileBlockerLockDir, "not-a-directory", "utf8");
    await expect(
      writeAtomicJsonFile(fileBlockerTarget, { ok: true }),
    ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    expect(await fs.readFile(fileBlockerLockDir, "utf8")).toBe(
      "not-a-directory",
    );

    // 2. Directory masquerading as a peer .ticket inside lockDir fails closed with EISDIR without unlinking.
    const dirEntryTarget = path.join(root, "dir-entry.json");
    const dirEntryLockDir = atomicFileLockPath(dirEntryTarget);
    const bogusTicketDir = path.join(
      dirEntryLockDir,
      "0000000000000001-dir_ticket.ticket",
    );
    await fs.mkdir(path.join(bogusTicketDir, "child"), { recursive: true });
    await expect(
      withAtomicFileLock(dirEntryTarget, async () => "nope", {
        timeoutMs: 200,
      }),
    ).rejects.toMatchObject({ code: "EISDIR" });
    expect(
      (await fs.lstat(path.join(bogusTicketDir, "child"))).isDirectory(),
    ).toBe(true);

    // 3. Parent EROFS on mkdir surfaces immediately without retrying.
    const rofsTarget = path.join(root, "rofs-target.json");
    const rofsLockDir = atomicFileLockPath(rofsTarget);
    const realMkdir = fs.mkdir.bind(fs);
    let mkdirAttempts = 0;
    const rofsSpy = vi.spyOn(fs, "mkdir").mockImplementation(((p, ...rest) => {
      if (typeof p === "string" && p === rofsLockDir) {
        mkdirAttempts += 1;
        return Promise.reject(
          Object.assign(new Error("read-only filesystem"), { code: "EROFS" }),
        );
      }
      return (realMkdir as (...args: unknown[]) => Promise<unknown>)(
        p,
        ...rest,
      );
    }) as typeof fs.mkdir);
    await expect(
      withAtomicFileLock(rofsTarget, async () => "nope", { timeoutMs: 500 }),
    ).rejects.toMatchObject({ code: "EROFS" });
    rofsSpy.mockRestore();
    expect(mkdirAttempts).toBe(1);

    // 4. Remote-host ticket: fresh blocks; stale past remoteStaleMs is reclaimed; heartbeat keeps live remote holder fresh.
    const remoteTarget = path.join(root, "remote-stale.json");
    const remoteLockDir = atomicFileLockPath(remoteTarget);
    await fs.mkdir(remoteLockDir, { recursive: true });
    const remoteTicket = path.join(
      remoteLockDir,
      "0000000000000001-remote_peer.ticket",
    );
    await fs.writeFile(
      remoteTicket,
      JSON.stringify({
        version: 1,
        token: "remote_peer",
        pid: 12345,
        hostname: "other-host.internal",
        createdAtMs: Date.now(),
        seq: 1,
      }),
      "utf8",
    );
    await expect(
      writeAtomicJsonFile(
        remoteTarget,
        { v: 1 },
        { remoteStaleMs: 60_000, timeoutMs: 50, initialDelayMs: 5 },
      ),
    ).rejects.toBeInstanceOf(AtomicFileLockTimeoutError);
    expect((await fs.lstat(remoteTicket)).isFile()).toBe(true);

    const oldDate = new Date(Date.now() - 120_000);
    await fs.utimes(remoteTicket, oldDate, oldDate);
    await writeAtomicJsonFile(
      remoteTarget,
      { v: 2 },
      { remoteStaleMs: 60_000, timeoutMs: 500 },
    );
    expect(JSON.parse(await fs.readFile(remoteTarget, "utf8"))).toEqual({
      v: 2,
    });

    // Heartbeat refreshes ticket mtime while lock is held.
    let heartbeatTouched = false;
    await withAtomicFileLock(
      remoteTarget,
      async (lock) => {
        await fs.utimes(lock.ticketPath, oldDate, oldDate);
        await new Promise((resolve) => setTimeout(resolve, 60));
        const refreshed = await fs.lstat(lock.ticketPath);
        heartbeatTouched = refreshed.mtimeMs > oldDate.getTime();
      },
      { remoteStaleMs: 45, timeoutMs: 1_000 },
    );
    expect(heartbeatTouched).toBe(true);

    // 5. Corrupt ticket entry respects corruptGraceMs (blocks while young, reclaimed once past grace).
    const corruptEntryTarget = path.join(root, "corrupt-entry.json");
    const corruptEntryLockDir = atomicFileLockPath(corruptEntryTarget);
    await fs.mkdir(corruptEntryLockDir, { recursive: true });
    const corruptTicket = path.join(
      corruptEntryLockDir,
      "0000000000000001-corrupt_peer.ticket",
    );
    await fs.writeFile(corruptTicket, "{not-valid-json", "utf8");
    await expect(
      writeAtomicJsonFile(
        corruptEntryTarget,
        { v: 1 },
        { corruptGraceMs: 60_000, timeoutMs: 50, initialDelayMs: 5 },
      ),
    ).rejects.toBeInstanceOf(AtomicFileLockTimeoutError);
    await fs.utimes(corruptTicket, oldDate, oldDate);
    await writeAtomicJsonFile(
      corruptEntryTarget,
      { v: 1 },
      { corruptGraceMs: 1_000, timeoutMs: 500 },
    );
    expect(JSON.parse(await fs.readFile(corruptEntryTarget, "utf8"))).toEqual({
      v: 1,
    });

    // 6. External ticket deletion triggers AtomicFileLockLostError before rename (fencing).
    const lostTarget = path.join(root, "external-loss.json");
    const lostLockDir = atomicFileLockPath(lostTarget);
    await writeAtomicJsonFile(lostTarget, { owner: "original" });
    const realRead = fs.readFile.bind(fs);
    let lostTicketReads = 0;
    const lostSpy = vi.spyOn(fs, "readFile").mockImplementation(((
      p,
      ...rest
    ) => {
      if (
        typeof p === "string" &&
        path.basename(path.dirname(p)) === path.basename(lostLockDir) &&
        p.endsWith(".ticket")
      ) {
        lostTicketReads += 1;
        // 1st read is Step 4; unlink ticket right after Step 4 so renameAtomic's assertOwned() catches loss!
        if (lostTicketReads === 1) {
          return (realRead as (...args: unknown[]) => Promise<unknown>)(
            p,
            ...rest,
          ).then(async (content) => {
            await fs.unlink(p);
            return content;
          });
        }
      }
      return (realRead as (...args: unknown[]) => Promise<unknown>)(p, ...rest);
    }) as typeof fs.readFile);
    await expect(
      writeAtomicJsonFile(lostTarget, { owner: "should-not-land" }),
    ).rejects.toBeInstanceOf(AtomicFileLockLostError);
    lostSpy.mockRestore();
    expect(JSON.parse(await fs.readFile(lostTarget, "utf8"))).toEqual({
      owner: "original",
    });
    expect(
      (await fs.readdir(root)).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);

    // 7. Release error propagates when operation succeeds, and logs without masking primary errors.
    const releaseTarget = path.join(root, "release-error.json");
    const releaseLockDir = atomicFileLockPath(releaseTarget);
    const realUnlink = fs.unlink.bind(fs);
    const eioSpy = vi.spyOn(fs, "unlink").mockImplementation(async (p) => {
      const s = String(p);
      if (
        path.basename(path.dirname(s)) === path.basename(releaseLockDir) &&
        s.endsWith(".ticket")
      ) {
        throw Object.assign(new Error("unlink I/O failure"), { code: "EIO" });
      }
      return realUnlink(p);
    });
    await expect(
      withAtomicFileLock(releaseTarget, async () => "ok"),
    ).rejects.toMatchObject({ code: "EIO" });
    eioSpy.mockRestore();
    await fs.rm(releaseLockDir, { recursive: true, force: true });

    const maskSpy = vi.spyOn(fs, "unlink").mockImplementation(async (p) => {
      const s = String(p);
      if (
        path.basename(path.dirname(s)) === path.basename(releaseLockDir) &&
        s.endsWith(".ticket")
      ) {
        throw Object.assign(new Error("secondary release failure"), {
          code: "EIO",
        });
      }
      return realUnlink(p);
    });
    await expect(
      withAtomicFileLock(releaseTarget, async () => {
        throw new Error("primary operation failure");
      }),
    ).rejects.toThrow("primary operation failure");
    maskSpy.mockRestore();
    await fs.rm(releaseLockDir, { recursive: true, force: true });

    expect(logLines.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        level: "warn",
        event: "memory.atomic_file_lock_release_failed",
        primary_error: "primary operation failure",
      }),
    );
  });

  it("serializes independent child processes and immediately reclaims a SIGKILLed child's Bakery ticket", async () => {
    const target = path.join(root, "multiprocess-counter.json");
    await writeAtomicJsonFile(target, { count: 0 });
    const moduleUrl = new URL("../../src/memory/fs-utils.ts", import.meta.url)
      .href;

    // 1. Two independent OS processes increment the same JSON file under withAtomicFileLock.
    const workerCode = `import { withAtomicFileLock } from ${JSON.stringify(moduleUrl)};
      import fs from "node:fs/promises";
      const file = ${JSON.stringify(target)};
      for (let i = 0; i < 3; i += 1) {
        await withAtomicFileLock(file, async () => {
          const cur = JSON.parse(await fs.readFile(file, "utf8"));
          await new Promise((r) => setTimeout(r, 25));
          await fs.writeFile(file, JSON.stringify({ count: cur.count + 1 }));
        });
      }`;
    await Promise.all(
      [0, 1].map(() =>
        promisify(execFile)(process.execPath, [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          workerCode,
        ]),
      ),
    );
    expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({ count: 6 });
    await expect(fs.lstat(atomicFileLockPath(target))).rejects.toMatchObject({
      code: "ENOENT",
    });

    // 2. SIGKILL a child holding the Bakery lock -> dead-PID ESRCH reclaim succeeds immediately.
    const holdCode = `import { withAtomicFileLock } from ${JSON.stringify(moduleUrl)};
      await withAtomicFileLock(${JSON.stringify(target)}, async () => {
        process.stdout.write("locked");
        await new Promise(() => setInterval(() => {}, 1000));
      });`;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", holdCode],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      await once(child.stdout, "data");
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;

      const started = Date.now();
      await writeAtomicJsonFile(target, { count: 7 }, { timeoutMs: 2_000 });
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({
        count: 7,
      });
      await expect(fs.lstat(atomicFileLockPath(target))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
  }, 15_000);

  it("R4 P2-2: fences fs.rename synchronously when outer withDirectoryLock compromises during async assertOwned", async () => {
    const locks = {
      compromised: (_error: Error) => {
        void _error;
      },
      release: vi.fn(async () => {}),
    };

    vi.resetModules();
    vi.doMock("proper-lockfile", () => ({
      default: {
        lock: vi.fn(async (_path, options) => {
          locks.compromised = options.onCompromised;
          return locks.release;
        }),
      },
    }));
    try {
      const { withDirectoryLock } =
        await import("../../src/memory/filesystem-lock.js");
      const freshFsUtils = await import("../../src/memory/fs-utils.js");

      // Case 1: writeAtomicJsonFile — outer lock compromises DURING async readFile inside lock.assertOwned().
      const writeTarget = path.join(root, "p2-2-write.json");
      const writeLockDir = freshFsUtils.atomicFileLockPath(writeTarget);
      await fs.writeFile(writeTarget, '{"safe":true}\n', "utf8");

      const realReadFile = fs.readFile.bind(fs);
      const realRename = fs.rename.bind(fs);
      let targetRenameCalls = 0;
      let ticketReads = 0;

      const renameSpy = vi
        .spyOn(fs, "rename")
        .mockImplementation(async (from, to) => {
          if (typeof to === "string" && to === writeTarget) {
            targetRenameCalls += 1;
          }
          return realRename(from, to);
        });
      const readSpy = vi.spyOn(fs, "readFile").mockImplementation(((
        p,
        ...rest
      ) => {
        if (
          typeof p === "string" &&
          path.basename(path.dirname(p)) === path.basename(writeLockDir) &&
          p.endsWith(".ticket")
        ) {
          ticketReads += 1;
          // 1st read is Step 4 assertOwnTicketPresent; 2nd read is renameAtomic's lock.assertOwned()!
          if (ticketReads === 2) {
            return (realReadFile as (...args: unknown[]) => Promise<unknown>)(
              p,
              ...rest,
            ).then((data) => {
              locks.compromised(new Error("outer directory lock compromised"));
              return data;
            });
          }
        }
        return (realReadFile as (...args: unknown[]) => Promise<unknown>)(
          p,
          ...rest,
        );
      }) as typeof fs.readFile);

      await expect(
        withDirectoryLock(root, () =>
          freshFsUtils.writeAtomicJsonFile(writeTarget, { safe: false }),
        ),
      ).rejects.toThrow("outer directory lock compromised");
      renameSpy.mockRestore();
      readSpy.mockRestore();

      expect(targetRenameCalls).toBe(0);
      expect(await fs.readFile(writeTarget, "utf8")).toBe('{"safe":true}\n');
      expect(locks.release).not.toHaveBeenCalled();
      await expect(fs.lstat(writeLockDir)).rejects.toMatchObject({
        code: "ENOENT",
      });

      // Case 2: readRecoverableJsonFile quarantine — outer lock compromises DURING async readFile inside assertOwned().
      const corruptTarget = path.join(root, "p2-2-quarantine.json");
      const corruptLockDir = freshFsUtils.atomicFileLockPath(corruptTarget);
      await fs.writeFile(corruptTarget, "{corrupt-p2-2", "utf8");

      let quarantineRenameCalls = 0;
      let corruptTicketReads = 0;
      const renameSpy2 = vi
        .spyOn(fs, "rename")
        .mockImplementation(async (from, to) => {
          if (typeof to === "string" && to.includes(".corrupt.")) {
            quarantineRenameCalls += 1;
          }
          return realRename(from, to);
        });
      const readSpy2 = vi.spyOn(fs, "readFile").mockImplementation(((
        p,
        ...rest
      ) => {
        if (
          typeof p === "string" &&
          path.basename(path.dirname(p)) === path.basename(corruptLockDir) &&
          p.endsWith(".ticket")
        ) {
          corruptTicketReads += 1;
          // 1st read: Step 4; 2nd read: quarantineCorruptFileUnlocked entry; 3rd read: renameAtomic!
          if (corruptTicketReads === 3) {
            return (realReadFile as (...args: unknown[]) => Promise<unknown>)(
              p,
              ...rest,
            ).then((data) => {
              locks.compromised(
                new Error("outer directory lock compromised before quarantine"),
              );
              return data;
            });
          }
        }
        return (realReadFile as (...args: unknown[]) => Promise<unknown>)(
          p,
          ...rest,
        );
      }) as typeof fs.readFile);

      await expect(
        withDirectoryLock(root, () =>
          freshFsUtils.readRecoverableJsonFile(corruptTarget, () => undefined),
        ),
      ).rejects.toThrow("outer directory lock compromised before quarantine");
      renameSpy2.mockRestore();
      readSpy2.mockRestore();

      expect(quarantineRenameCalls).toBe(0);
      expect(await fs.readFile(corruptTarget, "utf8")).toBe("{corrupt-p2-2");
      expect(
        (await fs.readdir(root)).filter((name) =>
          name.startsWith("p2-2-quarantine.json.corrupt."),
        ),
      ).toEqual([]);
      await expect(fs.lstat(corruptLockDir)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      vi.doUnmock("proper-lockfile");
      vi.resetModules();
    }
  });
});
