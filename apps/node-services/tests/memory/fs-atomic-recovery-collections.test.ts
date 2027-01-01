import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { stagePocketNoteMock } = vi.hoisted(() => ({
  stagePocketNoteMock: vi.fn(async () => false),
}));

vi.mock("../../src/memory/pocket-note-source.js", () => ({
  stagePocketNote: stagePocketNoteMock,
}));

import {
  collectAndPersistDaily,
  ensureDailyCollection,
  type DailyOptions,
} from "../../src/memory/daily-cli.js";
import { walkFiles } from "../../src/memory/fs-utils.js";
import { memoryFilePath } from "../../src/memory/paths.js";
import {
  memoryLogger,
  setMemoryLogger,
} from "../../src/memory/run-telemetry.js";
import { pocketNoteSessionPath } from "../../src/memory/session-source.js";
import {
  readSessionlyCheckpoint,
  sessionlyCheckpointPath,
  writeSessionlyCheckpoint,
} from "../../src/memory/sessionly-checkpoint.js";
import {
  collectWeeklyCommand,
  ensureWeeklyCollection,
} from "../../src/memory/sync-runners.js";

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

function expectedSnapshotPath(filePath: string, rawBytes: Buffer): string {
  const digest = createHash("sha256")
    .update(rawBytes)
    .digest("hex")
    .slice(0, 16);
  return `${filePath}.corrupt.${digest}`;
}

describe("Memory collection, checkpoint, and lock-fenced atomic recovery", () => {
  let root: string;
  let logLines: string[];
  let previousLogger: ReturnType<typeof memoryLogger>;

  beforeEach(async () => {
    root = await fs.mkdtemp(
      path.join(os.tmpdir(), "memory-atomic-collections-"),
    );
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

  it("recovers daily collection.json from truncation, invalid schema, and mismatched paths while propagating EISDIR/EACCES", async () => {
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
    expect(JSON.parse(await fs.readFile(collectionPath, "utf8"))).toEqual(
      rebuilt,
    );

    const expectedTruncSnap = expectedSnapshotPath(
      collectionPath,
      Buffer.from(truncated, "utf8"),
    );
    expect(await fs.readFile(expectedTruncSnap, "utf8")).toBe(truncated);
    expect(logLines.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        level: "warn",
        event: "memory.daily_collection_corrupt",
        memory_subject_key: SUBJECT_KEY,
        date: DATE,
        reason: "invalid_json",
        quarantined: true,
        quarantine_file: path.basename(expectedTruncSnap),
      }),
    );

    // Second read reuses repaired file without adding snapshots.
    expect(await ensureDailyCollection(options)).toEqual(rebuilt);
    expect(
      (await fs.readdir(path.dirname(collectionPath))).filter((name) =>
        name.startsWith("collection.json.corrupt."),
      ),
    ).toHaveLength(1);

    // Non-object JSON, mismatched dailyMemoryPath, and out-of-window previousDailyFiles all rebuild.
    await fs.writeFile(collectionPath, "null\n", "utf8");
    expect((await ensureDailyCollection(options)).sessionFiles).toHaveLength(1);

    await fs.writeFile(
      collectionPath,
      JSON.stringify({
        ...rebuilt,
        requiredOutputs: {
          dailyMemoryPath: `${SUBJECT_KEY}/timeline/daily/2026-10-17.md`,
        },
      }),
      "utf8",
    );
    const fixedOutput = await ensureDailyCollection(options);
    expect(fixedOutput.requiredOutputs.dailyMemoryPath).toBe(
      `${SUBJECT_KEY}/timeline/daily/${DATE}.md`,
    );

    await fs.writeFile(
      collectionPath,
      JSON.stringify({
        ...rebuilt,
        previousDailyFiles: [
          {
            path: `${SUBJECT_KEY}/timeline/daily/2026-10-01.md`,
            content: "stale day",
          },
        ],
      }),
      "utf8",
    );
    expect((await ensureDailyCollection(options)).previousDailyFiles).toEqual(
      [],
    );

    // EISDIR and EACCES propagate instead of silently overwriting.
    await fs.rm(collectionPath, { force: true });
    await fs.mkdir(collectionPath, { recursive: true });
    await expect(ensureDailyCollection(options)).rejects.toMatchObject({
      code: "EISDIR",
    });

    await fs.rm(collectionPath, { recursive: true, force: true });
    await fs.writeFile(collectionPath, '{"schemaVersion":4}', "utf8");
    vi.spyOn(fs, "open").mockRejectedValueOnce(
      Object.assign(new Error("permission denied"), { code: "EACCES" }),
    );
    await expect(ensureDailyCollection(options)).rejects.toMatchObject({
      code: "EACCES",
    });
    expect(await fs.readFile(collectionPath, "utf8")).toBe(
      '{"schemaVersion":4}',
    );
  });

  it("recovers sessionly checkpoints from corruption, invalid timestamps, and blank summaries while preserving absent legacy fields", async () => {
    const roomInput = {
      date: DATE,
      memorySubjectKey: SUBJECT_KEY,
      roomId: "room_a",
    };
    const cpPath = sessionlyCheckpointPath(root, roomInput);
    const truncated = '{"schemaVersion":1,"date":"2026-10-18","roomId":';
    await fs.mkdir(path.dirname(cpPath), { recursive: true });
    await fs.writeFile(cpPath, truncated, "utf8");

    expect(await readSessionlyCheckpoint(root, roomInput)).toBeUndefined();
    const expectedSnap = expectedSnapshotPath(
      cpPath,
      Buffer.from(truncated, "utf8"),
    );
    expect(await fs.readFile(expectedSnap, "utf8")).toBe(truncated);

    // Subsequent atomic write succeeds and replaces corrupt checkpoint.
    await writeSessionlyCheckpoint(root, {
      ...roomInput,
      lastMessage: { messageId: "msg_1", createdAt: "2026-10-18T02:00:00Z" },
    });
    expect(await readSessionlyCheckpoint(root, roomInput)).toMatchObject({
      schemaVersion: 1,
      roomId: "room_a",
      lastMessage: { messageId: "msg_1", createdAt: "2026-10-18T02:00:00Z" },
    });

    // Unparseable cursor createdAt ("zzzz") and rolled-over date ("2026-02-31") are rejected.
    for (const badCreatedAt of ["zzzz", "2026-02-31T00:00:00Z"]) {
      await fs.writeFile(
        cpPath,
        JSON.stringify({
          schemaVersion: 1,
          date: DATE,
          memorySubjectKey: SUBJECT_KEY,
          roomId: "room_a",
          lastMessage: { messageId: "m1", createdAt: badCreatedAt },
          updatedAt: "2026-10-18T02:00:00Z",
        }),
        "utf8",
      );
      expect(await readSessionlyCheckpoint(root, roomInput)).toBeUndefined();
    }

    // Recording checkpoints reject malformed/blank summary and whitespace hashes while keeping absent legacy fields.
    const recInput = {
      date: DATE,
      memorySubjectKey: SUBJECT_KEY,
      roomId: "room_a",
      recordingId: "cap_1",
    };
    const recPath = sessionlyCheckpointPath(root, recInput);
    await fs.mkdir(path.dirname(recPath), { recursive: true });
    for (const badFields of [
      { summary: { markdown: "", rawSha256: "sha_1" } },
      { summary: { markdown: "   \n\t  ", rawSha256: "sha_1" } },
      { summary: { markdown: "# Valid", rawSha256: "   " } },
      { summary: { markdown: 123, rawSha256: "" } },
      { recordingTitle: 42 },
    ]) {
      await fs.writeFile(
        recPath,
        JSON.stringify({
          schemaVersion: 1,
          date: DATE,
          memorySubjectKey: SUBJECT_KEY,
          roomId: "room_a",
          recordingId: "cap_1",
          sourceVersion: "ver_1:sha_1",
          lastMessage: {
            messageId: "ver_1",
            createdAt: "2026-10-18T02:00:00Z",
          },
          updatedAt: "2026-10-18T02:00:00Z",
          ...badFields,
        }),
        "utf8",
      );
      expect(await readSessionlyCheckpoint(root, recInput)).toBeUndefined();
    }

    // Absent legacy optional fields remain valid.
    const legacy = {
      schemaVersion: 1 as const,
      date: DATE,
      memorySubjectKey: SUBJECT_KEY,
      roomId: "room_a",
      recordingId: "cap_1",
      sourceVersion: "ver_1:sha_1",
      lastMessage: {
        messageId: "ver_1",
        createdAt: "2026-10-18T02:00:00+08:00",
      },
      updatedAt: "2026-10-18T02:00:00.000Z",
    };
    await fs.writeFile(recPath, JSON.stringify(legacy), "utf8");
    expect(await readSessionlyCheckpoint(root, recInput)).toEqual(legacy);

    // Non-blank present summary remains valid.
    await fs.writeFile(
      recPath,
      JSON.stringify({
        ...legacy,
        summary: { markdown: "# Summary\nShipped.", rawSha256: "sha_1" },
      }),
      "utf8",
    );
    expect(await readSessionlyCheckpoint(root, recInput)).toMatchObject({
      summary: { markdown: "# Summary\nShipped.", rawSha256: "sha_1" },
    });

    // EISDIR and EIO propagate directly.
    const badRoom = { ...roomInput, roomId: "room_b" };
    const badPath = sessionlyCheckpointPath(root, badRoom);
    await fs.mkdir(badPath, { recursive: true });
    await expect(readSessionlyCheckpoint(root, badRoom)).rejects.toMatchObject({
      code: "EISDIR",
    });
    await fs.rm(badPath, { recursive: true, force: true });
    await fs.writeFile(badPath, "{bad", "utf8");
    vi.spyOn(fs, "open").mockRejectedValueOnce(
      Object.assign(new Error("read I/O error"), { code: "EIO" }),
    );
    await expect(readSessionlyCheckpoint(root, badRoom)).rejects.toMatchObject({
      code: "EIO",
    });
  });

  it("walkFiles ignores ENOENT and propagates EACCES without overwriting corrupt daily cache with empty evidence", async () => {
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
    expect(await fs.readFile(collectionPath, "utf8")).toBe("{corrupt");
    expect(
      await fs.readFile(
        expectedSnapshotPath(collectionPath, Buffer.from("{corrupt", "utf8")),
        "utf8",
      ),
    ).toBe("{corrupt");
  });

  it("fences fs.rename synchronously and propagates lock loss when outer withDirectoryLock compromises during write or snapshot creation", async () => {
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

      // 1. writeAtomicJsonFile: outer lock compromises during temp sync -> rename never runs, temp removed, error propagates.
      const writeTarget = path.join(root, "fenced-write.json");
      await fs.writeFile(writeTarget, '{"safe":true}\n', "utf8");
      const realOpen = fs.open.bind(fs);
      const renameSpy1 = vi.spyOn(fs, "rename");
      const openSpy1 = vi
        .spyOn(fs, "open")
        .mockImplementation(async (filePath, flags, mode) => {
          const handle = await realOpen(filePath, flags, mode);
          if (typeof filePath === "string" && filePath.endsWith(".tmp")) {
            const realSync = handle.sync.bind(handle);
            handle.sync = async () => {
              await realSync();
              locks.compromised(
                new Error("outer directory lock compromised during write"),
              );
            };
          }
          return handle;
        });

      await expect(
        withDirectoryLock(root, () =>
          freshFsUtils.writeAtomicJsonFile(writeTarget, { safe: false }),
        ),
      ).rejects.toThrow("outer directory lock compromised during write");
      openSpy1.mockRestore();
      expect(renameSpy1).not.toHaveBeenCalled();
      renameSpy1.mockRestore();

      expect(await fs.readFile(writeTarget, "utf8")).toBe('{"safe":true}\n');
      expect(
        (await fs.readdir(root)).filter((name) => name.endsWith(".tmp")),
      ).toEqual([]);
      expect(locks.release).not.toHaveBeenCalled();

      // 2. readRecoverableJsonFile snapshot: outer lock compromises during snapshot temp sync ->
      // snapshot link/rename never runs, temp removed, and lock-lost error propagates.
      const snapTarget = path.join(root, "fenced-snapshot.json");
      await fs.writeFile(snapTarget, "{corrupt-fenced", "utf8");
      const linkSpy2 = vi.spyOn(fs, "link");
      const renameSpy2 = vi.spyOn(fs, "rename");
      const openSpy2 = vi
        .spyOn(fs, "open")
        .mockImplementation(async (filePath, flags, mode) => {
          const handle = await realOpen(filePath, flags, mode);
          if (typeof filePath === "string" && filePath.endsWith(".tmp")) {
            const realSync = handle.sync.bind(handle);
            handle.sync = async () => {
              await realSync();
              locks.compromised(
                new Error("outer directory lock compromised during snapshot"),
              );
            };
          }
          return handle;
        });

      await expect(
        withDirectoryLock(root, () =>
          freshFsUtils.readRecoverableJsonFile(snapTarget, () => undefined),
        ),
      ).rejects.toThrow("outer directory lock compromised during snapshot");
      openSpy2.mockRestore();
      expect(linkSpy2).not.toHaveBeenCalled();
      expect(renameSpy2).not.toHaveBeenCalled();
      linkSpy2.mockRestore();
      renameSpy2.mockRestore();

      expect(await fs.readFile(snapTarget, "utf8")).toBe("{corrupt-fenced");
      expect(
        (await fs.readdir(root)).filter(
          (name) =>
            name.startsWith("fenced-snapshot.json.corrupt.") ||
            name.endsWith(".tmp"),
        ),
      ).toEqual([]);
      expect(locks.release).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("proper-lockfile");
      vi.resetModules();
    }
  });

  it("ensureDailyCollection and ensureWeeklyCollection reuse a concurrently published valid collection without overwriting it", async () => {
    const dailyPath = dailyCollectionFile(root);
    const brokenDaily = Buffer.from('{"schemaVersion":4,"broken":', "utf8");
    await fs.mkdir(path.dirname(dailyPath), { recursive: true });
    await fs.writeFile(dailyPath, brokenDaily);

    const pocketFile = memoryFilePath(
      root,
      SUBJECT_KEY,
      ...pocketNoteSessionPath(DATE).split("/"),
    );
    await fs.mkdir(path.dirname(pocketFile), { recursive: true });
    await fs.writeFile(
      pocketFile,
      "# Pocket Note\nCrucial decision.\n",
      "utf8",
    );

    const options = createDailyOptions(root);
    const expectedDailySnap = expectedSnapshotPath(dailyPath, brokenDaily);
    const realLink = fs.link.bind(fs);
    let dailyReaderPaused!: () => void;
    const dailyReaderPausedPromise = new Promise<void>((resolve) => {
      dailyReaderPaused = resolve;
    });
    let resumeDailyReader!: () => void;
    const resumeDailyReaderGate = new Promise<void>((resolve) => {
      resumeDailyReader = resolve;
    });
    let interceptedDailySnap = false;
    const dailyLinkSpy = vi
      .spyOn(fs, "link")
      .mockImplementation(async (from, to) => {
        const result = await realLink(from, to);
        if (!interceptedDailySnap && String(to) === expectedDailySnap) {
          interceptedDailySnap = true;
          dailyReaderPaused();
          await resumeDailyReaderGate;
        }
        return result;
      });

    const readerPromise = ensureDailyCollection(options);
    await dailyReaderPausedPromise;

    stagePocketNoteMock.mockResolvedValueOnce(true);
    const published = await collectAndPersistDaily(options, true);
    expect(
      published.sessionFiles.some(
        (entry) =>
          entry.path === `teamhub://pocket-notes/${DATE}` &&
          entry.content.includes("Crucial decision."),
      ),
    ).toBe(true);

    stagePocketNoteMock.mockResolvedValue(false);
    stagePocketNoteMock.mockClear();
    resumeDailyReader();
    const ensured = await readerPromise;
    dailyLinkSpy.mockRestore();

    expect(ensured).toEqual(published);
    expect(stagePocketNoteMock).not.toHaveBeenCalled();
    expect(JSON.parse(await fs.readFile(dailyPath, "utf8"))).toEqual(published);
    expect(
      logLines.filter((line) =>
        line.includes("memory.daily_collection_corrupt"),
      ),
    ).toEqual([]);

    const weekStart = "2026-10-12";
    const dailyDir = memoryFilePath(root, SUBJECT_KEY, "timeline", "daily");
    await fs.mkdir(dailyDir, { recursive: true });
    const day1File = path.join(dailyDir, "2026-10-13.md");
    const day2File = path.join(dailyDir, "2026-10-14.md");
    await fs.writeFile(day1File, "# Day 1\nStarted.\n", "utf8");
    await fs.writeFile(day2File, "# Day 2\nKey milestone.\n", "utf8");

    const weeklyPath = path.join(
      root,
      "updates",
      "weekly",
      weekStart,
      SUBJECT_KEY,
      "collection.json",
    );
    const brokenWeekly = Buffer.from('{"schemaVersion":1,"broken":', "utf8");
    await fs.mkdir(path.dirname(weeklyPath), { recursive: true });
    await fs.writeFile(weeklyPath, brokenWeekly);

    const expectedWeeklySnap = expectedSnapshotPath(weeklyPath, brokenWeekly);
    let weeklyReaderPaused!: () => void;
    const weeklyReaderPausedPromise = new Promise<void>((resolve) => {
      weeklyReaderPaused = resolve;
    });
    let resumeWeeklyReader!: () => void;
    const resumeWeeklyReaderGate = new Promise<void>((resolve) => {
      resumeWeeklyReader = resolve;
    });
    let interceptedWeeklySnap = false;
    const weeklyLinkSpy = vi
      .spyOn(fs, "link")
      .mockImplementation(async (from, to) => {
        const result = await realLink(from, to);
        if (!interceptedWeeklySnap && String(to) === expectedWeeklySnap) {
          interceptedWeeklySnap = true;
          weeklyReaderPaused();
          await resumeWeeklyReaderGate;
        }
        return result;
      });

    const weeklyOptions = {
      date: DATE,
      weekStart,
      memoryRoot: root,
      memorySubjectKey: SUBJECT_KEY,
      concurrency: 1,
    };
    const weeklyReaderPromise = ensureWeeklyCollection(
      weeklyOptions,
      SUBJECT_KEY,
    );
    await weeklyReaderPausedPromise;

    const publishedWeekly = await collectWeeklyCommand(
      weeklyOptions,
      SUBJECT_KEY,
    );
    expect(
      publishedWeekly.existingMemoryFiles.some((entry) =>
        entry.content.includes("Key milestone."),
      ),
    ).toBe(true);

    await fs.unlink(day2File);
    resumeWeeklyReader();
    const ensuredWeekly = await weeklyReaderPromise;
    weeklyLinkSpy.mockRestore();

    expect(ensuredWeekly).toEqual(publishedWeekly);
    expect(JSON.parse(await fs.readFile(weeklyPath, "utf8"))).toEqual(
      publishedWeekly,
    );
    expect(
      logLines.filter((line) =>
        line.includes("memory.weekly_collection_corrupt"),
      ),
    ).toEqual([]);
  });
});
