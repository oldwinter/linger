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
});
