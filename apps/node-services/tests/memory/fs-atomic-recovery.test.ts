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
  quarantineCorruptFile,
  walkFiles,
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

  it("fsyncs the temp file before closing and atomically renaming, leaving no temp files", async () => {
    const target = path.join(root, "nested", "state.json");
    const callOrder: string[] = [];
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (filePath, flags, mode) => {
      const handle = await realOpen(filePath, flags, mode);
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
      return handle;
    });

    await writeAtomicJsonFile(target, { ok: true, count: 1 });

    expect(callOrder).toEqual(["writeFile", "sync", "close"]);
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

    // Reverse interleaving: Reader A holds lock while quarantining corrupt file as Process B writes.
    vi.restoreAllMocks();
    const reverseInput = {
      date: DATE,
      memorySubjectKey: SUBJECT_KEY,
      roomId: "room_race_reverse",
    };
    const reversePath = sessionlyCheckpointPath(root, reverseInput);
    await fs.mkdir(path.dirname(reversePath), { recursive: true });
    await fs.writeFile(reversePath, "{corrupt-first", "utf8");

    const realRename = fs.rename.bind(fs);
    let releaseQuarantine!: () => void;
    const quarantineGate = new Promise<void>((resolve) => {
      releaseQuarantine = resolve;
    });
    let quarantineEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      quarantineEntered = resolve;
    });
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (typeof to === "string" && to.includes(".corrupt.")) {
        quarantineEntered();
        await quarantineGate;
      }
      return realRename(from, to);
    });

    const readerPromise = readSessionlyCheckpoint(root, reverseInput);
    await enteredPromise;

    let writerDone = false;
    const writerPromise = writeSessionlyCheckpoint(root, {
      ...reverseInput,
      lastMessage: {
        messageId: "msg_after_quarantine",
        createdAt: "2026-10-18T05:00:00Z",
      },
    }).then(() => {
      writerDone = true;
    });
    await Promise.resolve();
    expect(writerDone).toBe(false);

    releaseQuarantine();
    await expect(readerPromise).resolves.toBeUndefined();
    await writerPromise;
    expect(writerDone).toBe(true);

    // Corrupt file was quarantined AND Process B's valid file landed intact.
    const reverseEntries = await fs.readdir(path.dirname(reversePath));
    expect(
      reverseEntries.filter((name) => name.includes(".corrupt.")),
    ).toHaveLength(1);
    expect(await readSessionlyCheckpoint(root, reverseInput)).toMatchObject({
      lastMessage: { messageId: "msg_after_quarantine" },
    });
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
});
