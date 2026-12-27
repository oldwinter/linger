import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_SESSION_TRIGGER_ATTEMPTS,
  SessionTriggerMonitor,
  sessionTriggerTargetKey,
  type SessionTriggerTarget,
} from "../../src/memory/session-triggers.js";
import { MemoryScheduler } from "../../src/memory/scheduler.js";
import {
  readSessionlyCheckpoint,
  sessionlyCheckpointPath,
  writeSessionlyCheckpoint,
} from "../../src/memory/sessionly-checkpoint.js";
import { sessionPath } from "../../src/memory/session-source.js";
import { memoryFilePath } from "../../src/memory/paths.js";
import { filesystemMemoryTaskState } from "../../src/memory/task-state.js";
import type { MemoryScheduleConfig } from "../../src/memory/config.js";
import { deferred } from "./deferred.js";
import { SessionTriggerFixture } from "./scheduler-state-fixture.js";

const config: MemoryScheduleConfig = {
  weeklyDay: 1,
  timeZone: "Asia/Shanghai",
  concurrency: 4,
};
const target = (time = "10:00", id = "message_1"): SessionTriggerTarget => ({
  tenantId: "tenant_1",
  memorySubjectKey: "agent_1",
  roomId: "room_1",
  date: "2026-09-15",
  version: id,
  messageId: id,
  messageCreatedAt: `2026-09-15T${time}:00+08:00`,
  lastActivityAt: `2026-09-15T${time}:00+08:00`,
});
const at = (time: string) => new Date(`2026-09-15T${time}+08:00`);
let root: string;
let store: SessionTriggerFixture;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "memory-triggers-"));
  store = new SessionTriggerFixture();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function complete(value: SessionTriggerTarget) {
  const file = memoryFilePath(
    root,
    value.memorySubjectKey,
    sessionPath(value.date, value.roomId, value.recordingId),
  );
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "# Published Session\n");
  await writeSessionlyCheckpoint(root, {
    ...value,
    lastMessage: {
      messageId: value.messageId,
      createdAt: value.messageCreatedAt,
    },
    ...(value.recordingId ? { sourceVersion: value.version } : {}),
  });
}

describe("source-triggered Sessionly", () => {
  it("runs once at ten idle minutes and rearms only for new messages", async () => {
    let current = target();
    const run = vi.fn(async () => complete(current));
    const monitor = new SessionTriggerMonitor(root, store, run, async () => [
      current,
    ]);
    await monitor.poll(at("10:09:59"));
    await monitor.idle();
    expect(run).not.toHaveBeenCalled();
    await monitor.poll(at("10:10:00"));
    await monitor.idle();
    await monitor.poll(at("10:10:15"));
    await monitor.idle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]).toBeDefined();
    current = target("10:20", "message_2");
    await monitor.poll(at("10:29:59"));
    await monitor.idle();
    expect(run).toHaveBeenCalledTimes(1);
    await monitor.poll(at("10:30:00"));
    await monitor.idle();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("does not regenerate an hourly-completed cursor and recovers after restart", async () => {
    const current = target();
    await complete(current);
    const run = vi.fn();
    const monitor = new SessionTriggerMonitor(root, store, run, async () => [
      current,
    ]);
    await monitor.poll(at("10:10:00"));
    await monitor.idle();
    const restarted = new SessionTriggerMonitor(root, store, run, async () => [
      current,
    ]);
    await restarted.poll(at("11:10:00"));
    await restarted.idle();
    expect(run).not.toHaveBeenCalled();
  });

  it("restores pending work across midnight even when no new source is discovered", async () => {
    const current = target("23:55");
    const run = vi.fn(async () => complete(current));
    await new SessionTriggerMonitor(root, store, run, async () => [
      current,
    ]).poll(at("23:59:00"));
    const restarted = new SessionTriggerMonitor(
      root,
      store,
      run,
      async () => [],
    );
    await restarted.poll(new Date("2026-09-16T00:05:00+08:00"));
    await restarted.idle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(await readSessionlyCheckpoint(root, current)).toMatchObject({
      date: "2026-09-15",
    });
  });

  it("persists backoff and retries without requiring another message", async () => {
    const current = target();
    let now = at("10:10:00");
    const failing = vi.fn(async () => {
      throw new Error("temporary failure");
    });
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      failing,
      async () => [current],
      () => now,
    );
    await monitor.poll(now);
    await monitor.idle();
    now = at("10:10:15");
    await monitor.poll(now);
    await monitor.idle();
    expect(failing).toHaveBeenCalledTimes(1);
    const run = vi.fn(async () => complete(current));
    const restarted = new SessionTriggerMonitor(
      root,
      store,
      run,
      async () => [],
      () => now,
    );
    now = at("10:11:00");
    await restarted.poll(now);
    await restarted.idle();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("skips a version after the attempt limit until new activity arrives", async () => {
    let current = target();
    let now = at("09:59:00");
    const failing = vi.fn(async () => {
      throw new Error("still failing");
    });
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      failing,
      async (_now, since) =>
        Date.parse(current.messageCreatedAt) >= Date.parse(since)
          ? [current]
          : [],
      () => now,
    );
    for (const time of [
      "09:59:00",
      "10:10:00",
      "10:11:00",
      "10:13:00",
      "10:17:00",
      "10:25:00",
      "12:00:00",
    ]) {
      now = at(time);
      await monitor.poll(now);
      await monitor.idle();
    }
    expect(failing).toHaveBeenCalledTimes(MAX_SESSION_TRIGGER_ATTEMPTS);

    current = target("12:00", "message_2");
    now = at("12:10:00");
    await monitor.poll(now);
    await monitor.idle();
    expect(failing).toHaveBeenCalledTimes(MAX_SESSION_TRIGGER_ATTEMPTS + 1);
  });

  it("retries pending downstream publication after the Session checkpoint committed", async () => {
    const current = target();
    await complete(current);
    await filesystemMemoryTaskState.markWikiPending(
      root,
      current.date,
      current.memorySubjectKey,
    );
    const run = vi.fn(async () =>
      filesystemMemoryTaskState.clearWikiPending(
        root,
        current.date,
        current.memorySubjectKey,
      ),
    );
    const monitor = new SessionTriggerMonitor(root, store, run, async () => [
      current,
    ]);
    await monitor.poll(at("10:10:00"));
    await monitor.idle();
    await monitor.poll(at("10:10:15"));
    await monitor.idle();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("does not acknowledge messages arriving while the previous version is running", async () => {
    let current = target();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const run = vi.fn(async () => {
      const snapshot = { ...current };
      markStarted();
      await gate;
      await complete(snapshot);
    });
    const monitor = new SessionTriggerMonitor(root, store, run, async () => [
      current,
    ]);
    await monitor.poll(at("10:10:00"));
    await started;
    current = target("10:11", "message_2");
    await monitor.poll(at("10:11:00"));
    release();
    await monitor.idle();
    expect(
      (await readSessionlyCheckpoint(root, current))?.lastMessage.messageId,
    ).toBe("message_1");
    await monitor.poll(at("10:20:59"));
    await monitor.idle();
    expect(run).toHaveBeenCalledTimes(1);
    await monitor.poll(at("10:21:00"));
    await monitor.idle();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("restores dispatched downstream work even after hourly CRM clears its shared marker", async () => {
    const current = target();
    let now = at("10:10:00");
    const failAfterCheckpoint = vi.fn(async () => {
      await complete(current);
      await filesystemMemoryTaskState.markWikiPending(
        root,
        current.date,
        current.memorySubjectKey,
      );
      throw new Error("Wiki unavailable");
    });
    const first = new SessionTriggerMonitor(
      root,
      store,
      failAfterCheckpoint,
      async () => [current],
      () => now,
    );
    await first.poll(now);
    await first.idle();
    await filesystemMemoryTaskState.clearWikiPending(root, current.date);
    const run = vi.fn<SessionTriggerMonitor["run"]>(
      async (input, _period, _reason, isReady) => {
        expect(input.resumeDownstream).toBe(true);
        expect(await isReady!()).toBe(true);
      },
    );
    now = at("10:11:00");
    const restarted = new SessionTriggerMonitor(
      root,
      store,
      run,
      async () => [current],
      () => now,
    );
    await restarted.poll(now);
    await restarted.idle();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("publishes independent recordings immediately when ready, without Room idle", async () => {
    const captures = ["capture_1", "capture_2"].map((recordingId) => ({
      ...target("10:00"),
      recordingId,
      version: `${recordingId}:hash`,
    }));
    const run = vi.fn(async (input) =>
      complete(
        captures.find((value) => value.recordingId === input.recordingId)!,
      ),
    );
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      run,
      async () => captures,
    );
    await monitor.poll(at("10:00:00"));
    await monitor.idle();
    await monitor.poll(at("10:00:15"));
    await monitor.idle();
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls.map((call) => call[0].recordingId).sort()).toEqual([
      "capture_1",
      "capture_2",
    ]);
  });

  it("keeps pending claims but frees slots once recordings have been staged", async () => {
    const captures = Array.from({ length: 5 }, (_, i) => ({
      ...target("10:00"),
      recordingId: `capture_${i}`,
      version: `version_${i}:hash`,
    }));
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const staged: string[] = [];
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      async (input) => {
        const capture = captures.find(
          (entry) => entry.recordingId === input.recordingId,
        )!;
        await complete(capture);
        staged.push(capture.recordingId);
        await blocked;
      },
      async () => captures,
    );
    try {
      await monitor.poll(at("10:00:00"));
      await vi.waitFor(() => expect(staged).toHaveLength(4));
      await filesystemMemoryTaskState.markWikiPending(
        root,
        "2026-09-15",
        "agent_1",
      );
      await monitor.poll(at("10:00:01"));
      await vi.waitFor(() => expect(staged).toHaveLength(5));
      expect(new Set(staged).size).toBe(5);
      expect(store.pending.size).toBe(5);
    } finally {
      release();
      await monitor.idle();
    }
    expect(store.pending.size).toBe(0);
    await monitor.poll(at("10:00:02"));
    await monitor.idle();
    expect(staged).toHaveLength(5);
  });

  it("bounds blocked Wiki work while continuing to stage summaries and recovers the deferred claims", async () => {
    const captures = Array.from({ length: 24 }, (_, i) => ({
      ...target("10:00"),
      recordingId: `capture_${i}`,
      version: `version_${i}:hash`,
    }));
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const summaries: string[] = [];
    const followUps: string[] = [];
    let peak = 0;
    let active = 0;
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      async (input) => {
        peak = Math.max(peak, ++active);
        const capture = captures.find(
          (item) => item.recordingId === input.recordingId,
        )!;
        await complete(capture);
        summaries.push(capture.recordingId);
        if (!input.stageOnly) {
          followUps.push(capture.recordingId);
          await blocked;
        }
        active--;
      },
      async () => captures,
    );
    try {
      for (let i = 1; i <= 6; i++) {
        await monitor.poll(at("10:00:00"));
        await vi.waitFor(() => expect(summaries).toHaveLength(4 * i));
      }
      await monitor.poll(at("10:00:01"));
      expect(new Set(summaries).size).toBe(captures.length);
      expect(peak).toBeLessThanOrEqual(16);
      expect(followUps).toHaveLength(12);
      expect(store.pending.size).toBe(captures.length);
    } finally {
      release();
      await monitor.idle();
    }
    expect(store.pending.size).toBe(12);
    const restarted = new SessionTriggerMonitor(
      root,
      store,
      async (input) => {
        followUps.push(input.recordingId!);
      },
      async () => [],
    );
    for (let i = 0; i < 3; i++) {
      await restarted.poll(at("10:01:00"));
      await restarted.idle();
    }
    expect(store.pending.size).toBe(0);
    expect(followUps.sort()).toEqual(
      captures.map((item) => item.recordingId).sort(),
    );
  });

  it("shares the subject lane with hourly tasks and uses the resulting checkpoint", async () => {
    const current = target("09:40");
    let generations = 0;
    // Like runMemoryTask, hourly work runs each subject's share on its lane.
    const scheduler = new MemoryScheduler(config, async (task, _, lane) =>
      lane(current.memorySubjectKey, async () => {
        if (await readSessionlyCheckpoint(root, current)) return;
        generations += 1;
        await complete(current);
      }),
    );
    scheduler.runDueTasks(at("10:00:00"));
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      (input, period, reason, isReady) =>
        scheduler.runTarget(input, period, reason, isReady),
      async () => [current],
    );
    await monitor.poll(at("10:00:00"));
    await monitor.idle();
    await scheduler.idle();
    expect(generations).toBe(1);
  });

  it("rechecks Room quietness after waiting for the subject's writer, including new-day messages", async () => {
    let current = target("23:40");
    let now = at("23:50:00");
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = vi.fn(async () => complete(current));
    const scheduler = new MemoryScheduler(config, run);
    void scheduler.enqueue(() => gate, current.memorySubjectKey);
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      (input, period, reason, isReady) =>
        scheduler.runTarget(input, period, reason, isReady),
      async () => [current],
      () => now,
    );
    await monitor.poll(now);
    current = {
      ...current,
      date: "2026-09-16",
      messageId: "new_day",
      version: "new_day",
      messageCreatedAt: "2026-09-16T00:01:00+08:00",
      lastActivityAt: "2026-09-16T00:01:00+08:00",
    };
    now = new Date("2026-09-16T00:02:00+08:00");
    release();
    await monitor.idle();
    expect(run).not.toHaveBeenCalled();
    now = new Date("2026-09-16T00:11:00+08:00");
    await monitor.poll(now);
    await monitor.idle();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("retains the discovery watermark through a downtime longer than two days", async () => {
    const first = new SessionTriggerMonitor(
      root,
      store,
      vi.fn(),
      async () => [],
    );
    await first.poll(at("10:00:00"));
    const load = vi
      .fn<(now: Date, since: string) => Promise<SessionTriggerTarget[]>>()
      .mockResolvedValue([]);
    const restarted = new SessionTriggerMonitor(root, store, vi.fn(), load);
    await restarted.poll(new Date("2026-09-20T10:00:00+08:00"));
    expect(load.mock.calls[0]?.[1]).toBe(at("10:00:00").toISOString());
  });

  it.each([
    { scan: "2026-09-20", previous: "2026-09-15", restart: true },
    { scan: "2026-09-17", previous: "2026-09-17", restart: false },
  ])(
    "rechecks an old recording without replaying its sibling (restart=$restart)",
    async ({ scan, previous, restart }) => {
      store.cursor = {
        activatedAt: at("08:00:00").toISOString(),
        scannedAt: new Date(`${previous}T09:00:00+08:00`).toISOString(),
      };
      const captures = ["capture_1", "capture_2"].map((recordingId) => ({
        ...target(),
        recordingId,
        version: `${recordingId}:hash`,
      }));
      let now = new Date(`${scan}T10:00:00+08:00`);
      const dispatched: string[] = [];
      const monitor = () =>
        new SessionTriggerMonitor(
          root,
          store,
          async ({ recordingId }) => {
            const capture = captures.find(
              (c) => c.recordingId === recordingId,
            )!;
            dispatched.push(capture.recordingId);
            await complete(capture);
          },
          async (_now, since) =>
            captures.filter(
              (c) => Date.parse(c.messageCreatedAt) >= Date.parse(since),
            ),
          () => now,
        );

      const first = monitor();
      vi.spyOn(fs, "readFile").mockRejectedValueOnce(
        Object.assign(new Error("Checkpoint unavailable"), { code: "EIO" }),
      );
      await first.poll(now);
      await first.idle();
      expect(dispatched).toEqual(["capture_2"]);

      const next = restart ? monitor() : first;
      now = new Date(now.getTime() + 60_000);
      await next.poll(now);
      await next.idle();
      expect(dispatched).toEqual(["capture_2", "capture_1"]);
      expect(store.cursor?.scannedAt).toBe(now.toISOString());
      now = new Date(now.getTime() + 60_000);
      await next.poll(now);
      await next.idle();
      expect(dispatched).toEqual(["capture_2", "capture_1"]);
    },
  );

  it("releases the watermark on persistent check failures so the scan window stays bounded to 48 hours and skipped entries prune", async () => {
    const corrupt = {
      ...target("08:30", "corrupt_msg"),
      roomId: "room_corrupt",
    };
    const skipped: SessionTriggerTarget = {
      ...target("09:00", "skipped_msg"),
      roomId: "room_skipped",
    };
    const checkpointFile = sessionlyCheckpointPath(root, corrupt);
    // Replace the checkpoint with a directory so reads fail persistently with EISDIR
    // (corrupt JSON files self-heal via quarantine instead of staying persistently broken).
    await fs.mkdir(checkpointFile, { recursive: true });

    const skippedKey = sessionTriggerTargetKey(skipped);
    store.cursor = {
      activatedAt: at("08:00:00").toISOString(),
      scannedAt: at("08:30:00").toISOString(),
    };
    store.pending.set(skippedKey, {
      target: skipped,
      attempts: MAX_SESSION_TRIGGER_ATTEMPTS,
      nextAttemptAt: at("09:30:00").toISOString(),
      started: true,
    });

    let now = at("10:00:00");
    const observedSince: number[] = [];
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      vi.fn(),
      async (_now, since) => {
        const sinceMs = Date.parse(since);
        observedSince.push(sinceMs);
        return Date.parse(corrupt.messageCreatedAt) >= sinceMs ? [corrupt] : [];
      },
      () => now,
    );

    // Simulate 4 days of 60-second polls (5,760 polls) against a corrupt checkpoint.
    const startMs = now.getTime();
    for (let minute = 0; minute < 4 * 24 * 60; minute++) {
      now = new Date(startMs + minute * 60_000);
      await monitor.poll(now);
      const windowMs = now.getTime() - observedSince.at(-1)!;
      expect(windowMs).toBeLessThanOrEqual(48 * 3_600_000);
    }

    expect(store.cursor?.scannedAt).toBe(now.toISOString());
    expect(observedSince.at(-1)).toBe(now.getTime() - 48 * 3_600_000);
    expect(store.pending.has(skippedKey)).toBe(false);
  });

  it("releases the watermark once a persistent check failure outlives the 48-hour window even under slow polls", async () => {
    const corrupt = {
      ...target("10:00", "corrupt_slow"),
      roomId: "room_corrupt_slow",
    };
    const checkpointFile = sessionlyCheckpointPath(root, corrupt);
    // Replace the checkpoint with a directory so reads fail persistently with EISDIR
    // (corrupt JSON files self-heal via quarantine instead of staying persistently broken).
    await fs.mkdir(checkpointFile, { recursive: true });

    store.cursor = {
      activatedAt: at("08:00:00").toISOString(),
      scannedAt: at("09:00:00").toISOString(),
    };

    let now = at("10:00:00");
    const observedSince: string[] = [];
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      vi.fn(),
      async (_now, since) => {
        observedSince.push(since);
        return Date.parse(corrupt.messageCreatedAt) >= Date.parse(since)
          ? [corrupt]
          : [];
      },
      () => now,
    );

    // Three polls spaced 24 hours apart (fewer than MAX_SESSION_TRIGGER_ATTEMPTS).
    for (const iso of [
      "2026-09-15T10:00:00+08:00",
      "2026-09-16T10:00:00+08:00",
      "2026-09-17T10:00:00+08:00",
    ]) {
      now = new Date(iso);
      await monitor.poll(now);
    }
    expect(store.cursor?.scannedAt).toBe(
      new Date("2026-09-17T10:00:00+08:00").toISOString(),
    );

    now = new Date("2026-09-18T10:00:00+08:00");
    await monitor.poll(now);
    expect(observedSince.at(-1)).toBe(
      new Date("2026-09-16T10:00:00+08:00").toISOString(),
    );
    expect(store.cursor?.scannedAt).toBe(now.toISOString());
  });

  it("rechecks a non-recording Room target after a transient check error without replaying its sibling", async () => {
    store.cursor = {
      activatedAt: at("08:00:00").toISOString(),
      scannedAt: new Date("2026-09-15T09:00:00+08:00").toISOString(),
    };
    const rooms = ["room_1", "room_2"].map((roomId) => ({
      ...target("10:00", `msg_${roomId}`),
      roomId,
    }));
    let now = new Date("2026-09-20T10:00:00+08:00");
    const dispatched: string[] = [];
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      async ({ roomId }) => {
        const entry = rooms.find((item) => item.roomId === roomId)!;
        dispatched.push(entry.roomId);
        await complete(entry);
      },
      async (_now, since) =>
        rooms.filter(
          (item) => Date.parse(item.messageCreatedAt) >= Date.parse(since),
        ),
      () => now,
    );

    vi.spyOn(fs, "readFile").mockRejectedValueOnce(
      Object.assign(new Error("Checkpoint unavailable"), { code: "EIO" }),
    );
    await monitor.poll(now);
    await monitor.idle();
    expect(dispatched).toEqual(["room_2"]);
    expect(store.cursor?.scannedAt).toBe(
      new Date(rooms[0]!.messageCreatedAt).toISOString(),
    );

    now = new Date(now.getTime() + 60_000);
    await monitor.poll(now);
    await monitor.idle();
    expect(dispatched).toEqual(["room_2", "room_1"]);
    expect(store.cursor?.scannedAt).toBe(now.toISOString());

    now = new Date(now.getTime() + 60_000);
    await monitor.poll(now);
    await monitor.idle();
    expect(dispatched).toEqual(["room_2", "room_1"]);
  });

  it("handles multiple simultaneous failing targets, advancing past an exhausted one while keeping a later transient one", async () => {
    store.cursor = {
      activatedAt: at("08:00:00").toISOString(),
      scannedAt: at("09:00:00").toISOString(),
    };
    const persistent = {
      ...target("10:00", "msg_persistent"),
      roomId: "room_a",
    };
    const transient = {
      ...target("10:05", "msg_transient"),
      roomId: "room_b",
    };
    const healthy = {
      ...target("10:06", "msg_healthy"),
      roomId: "room_c",
    };

    const unreadableFile = sessionlyCheckpointPath(root, persistent);
    // Replace the checkpoint with a directory so reads fail persistently with EISDIR
    // (truncated JSON self-heals via quarantine rather than blocking indefinitely).
    await fs.mkdir(unreadableFile, { recursive: true });

    const transientFile = sessionlyCheckpointPath(root, transient);
    let failTransient = true;
    const realReadFile = fs.readFile.bind(fs);
    vi.spyOn(fs, "readFile").mockImplementation(((filePath, ...rest) => {
      if (
        failTransient &&
        typeof filePath === "string" &&
        filePath === transientFile
      ) {
        return Promise.reject(
          Object.assign(new Error("Transient EIO"), { code: "EIO" }),
        );
      }
      return (realReadFile as (...args: unknown[]) => Promise<unknown>)(
        filePath,
        ...rest,
      );
    }) as typeof fs.readFile);

    let targets: SessionTriggerTarget[] = [persistent, healthy];
    let now = new Date("2026-09-17T10:00:00+08:00");
    const dispatched: string[] = [];
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      async ({ roomId }) => {
        const entry = targets.find((item) => item.roomId === roomId)!;
        dispatched.push(entry.roomId);
        await complete(entry);
      },
      async (_now, since) =>
        targets.filter(
          (item) => Date.parse(item.messageCreatedAt) >= Date.parse(since),
        ),
      () => now,
    );

    // Polls 1-2: persistent fails twice; healthy runs once; watermark holds at 10:00.
    for (let i = 0; i < 2; i++) {
      now = new Date(now.getTime() + 60_000);
      await monitor.poll(now);
      await monitor.idle();
    }
    expect(dispatched).toEqual(["room_c"]);
    expect(store.cursor?.scannedAt).toBe(
      new Date(persistent.messageCreatedAt).toISOString(),
    );

    // Polls 3-4: transient joins and fails alongside persistent -> watermark stays at earliest (10:00).
    targets = [persistent, transient, healthy];
    for (let i = 0; i < 2; i++) {
      now = new Date(now.getTime() + 60_000);
      await monitor.poll(now);
      await monitor.idle();
    }
    expect(store.cursor?.scannedAt).toBe(
      new Date(persistent.messageCreatedAt).toISOString(),
    );

    // Poll 5: persistent hits MAX_SESSION_TRIGGER_ATTEMPTS and releases its watermark,
    // advancing scannedAt past 10:00 to the still-retrying transient target at 10:05.
    now = new Date(now.getTime() + 60_000);
    await monitor.poll(now);
    await monitor.idle();
    expect(store.cursor?.scannedAt).toBe(
      new Date(transient.messageCreatedAt).toISOString(),
    );

    // Poll 6: transient recovers and dispatches without replaying healthy; watermark catches up to now.
    failTransient = false;
    now = new Date(now.getTime() + 60_000);
    await monitor.poll(now);
    await monitor.idle();
    expect(dispatched).toEqual(["room_c", "room_b"]);
    expect(store.cursor?.scannedAt).toBe(now.toISOString());
  });

  it("enqueues a recording explicitly, resetting exhausted attempts and bypassing discovery age", async () => {
    const capture: SessionTriggerTarget = {
      ...target("10:00"),
      date: "2026-09-01",
      recordingId: "capture_old",
      version: "ver_1:hash_1",
      messageCreatedAt: "2026-09-01T10:00:00+08:00",
      lastActivityAt: "2026-09-01T10:00:00+08:00",
    };
    let now = at("10:00:00");
    let shouldFail = true;
    const run = vi.fn(async () => {
      if (shouldFail) throw new Error("temporary failure");
      await complete(capture);
    });
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      run,
      async () => [],
      () => now,
    );
    await monitor.enqueueRecording(capture, now);
    // Exhaust all attempts on the first run.
    for (const time of [
      "10:00:00",
      "10:01:00",
      "10:03:00",
      "10:07:00",
      "10:15:00",
      "11:00:00",
    ]) {
      now = at(time);
      await monitor.poll(now);
      await monitor.idle();
    }
    expect(run).toHaveBeenCalledTimes(MAX_SESSION_TRIGGER_ATTEMPTS);

    // Explicit re-enqueue resets attempts to 0 and runs immediately on next poll.
    shouldFail = false;
    now = at("12:00:00");
    await monitor.enqueueRecording(capture, now);
    await monitor.poll(now);
    await monitor.idle();
    expect(run).toHaveBeenCalledTimes(MAX_SESSION_TRIGGER_ATTEMPTS + 1);
    expect(store.pending.size).toBe(0);
    expect(await readSessionlyCheckpoint(root, capture)).toMatchObject({
      recordingId: "capture_old",
      sourceVersion: "ver_1:hash_1",
    });
  });

  it("ignores explicit enqueue while the same recording is already running and skips prepare", async () => {
    const capture: SessionTriggerTarget = {
      ...target("10:00"),
      recordingId: "capture_busy",
      version: "ver_1:hash_1",
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const onStart = new Promise<void>((resolve) => {
      started = resolve;
    });
    const run = vi.fn(async () => {
      started();
      await gate;
      await complete(capture);
    });
    const monitor = new SessionTriggerMonitor(root, store, run, async () => []);
    await expect(
      monitor.enqueueRecording(capture, at("10:00:00")),
    ).resolves.toBe("enqueued");
    await monitor.poll(at("10:00:00"));
    await onStart;
    const prepare = vi.fn(async () => "enqueue" as const);
    await expect(
      monitor.enqueueRecording(capture, at("10:00:05"), prepare),
    ).resolves.toBe("running");
    expect(prepare).not.toHaveBeenCalled();
    release();
    await monitor.idle();
    await monitor.poll(at("10:00:10"));
    await monitor.idle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(store.pending.size).toBe(0);
  });

  it.each(["success", "failure"])(
    "keeps a new recording version through an older run's %s at the same source time",
    async (outcome) => {
      const v1 = {
        ...target(),
        recordingId: "capture_busy",
        version: "v1:hash",
      };
      const v2 = { ...v1, version: "v2:hash" };
      const key = sessionTriggerTargetKey(v1);
      const started = deferred();
      const release = deferred();
      const periods: string[] = [];
      const monitor = new SessionTriggerMonitor(
        root,
        store,
        async (_, period) => {
          periods.push(period);
          if (period === key + ":" + v1.version) {
            started.resolve();
            await release.promise;
            if (outcome === "failure") throw new Error("old recording failed");
            await complete(v1);
          }
        },
        async () => [v1],
      );
      await monitor.enqueueRecording(v1, at("10:00:00"));
      await monitor.poll(at("10:00:00"));
      await started.promise;
      const prepare = vi.fn(async () => "enqueue" as const);
      try {
        expect(
          await monitor.enqueueRecording(v2, at("10:00:05"), prepare),
        ).toBe("enqueued");
        expect(
          await monitor.enqueueRecording(v1, at("10:00:06"), prepare),
        ).toBe("running");
        expect(
          await monitor.enqueueRecording(v2, at("10:00:07"), prepare),
        ).toBe("running");
        expect(prepare).not.toHaveBeenCalled();
        expect(store.pending.get(key)?.target.version).toBe(v2.version);
      } finally {
        release.resolve();
        await monitor.idle();
      }
      expect(store.pending.get(key)).toEqual({
        target: v2,
        attempts: 0,
        nextAttemptAt: at("10:00:05").toISOString(),
      });
      await monitor.poll(at("10:00:10"));
      await monitor.idle();
      expect(periods).toEqual([key + ":v1:hash", key + ":v2:hash"]);
      expect(store.pending.size).toBe(0);
    },
  );

  it("aborts enqueue without persisting when prepare reports summary already ready", async () => {
    const capture: SessionTriggerTarget = {
      ...target("10:00"),
      recordingId: "capture_done",
      version: "ver_1:hash_1",
    };
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      vi.fn(),
      async () => [],
    );
    await expect(
      monitor.enqueueRecording(capture, at("10:00:00"), async () => "ready"),
    ).resolves.toBe("ready");
    expect(store.pending.size).toBe(0);
  });

  it("deduplicates concurrent initial load and prevents stale exhausted cleanup from deleting a fresh enqueue", async () => {
    const capture: SessionTriggerTarget = {
      ...target("10:00"),
      date: "2026-09-01",
      recordingId: "capture_raced",
      version: "ver_1:hash_1",
      messageCreatedAt: "2026-09-01T10:00:00+08:00",
      lastActivityAt: "2026-09-01T10:00:00+08:00",
    };
    const key = (
      await import("../../src/memory/session-triggers.js")
    ).sessionTriggerTargetKey(capture);
    store.cursor = {
      activatedAt: "2026-09-01T00:00:00.000Z",
      scannedAt: "2026-09-14T00:00:00.000Z",
    };
    store.pending.set(key, {
      target: capture,
      attempts: MAX_SESSION_TRIGGER_ATTEMPTS,
      nextAttemptAt: "2026-09-01T12:00:00.000Z",
      started: true,
    });

    const loadCursorSpy = vi.spyOn(store, "loadCursor");
    const loadPendingSpy = vi.spyOn(store, "loadPending");
    let releaseRemove!: () => void;
    const removeGate = new Promise<void>((resolve) => {
      releaseRemove = resolve;
    });
    let removeStarted!: () => void;
    const onRemoveStarted = new Promise<void>((resolve) => {
      removeStarted = resolve;
    });
    const originalRemove = store.removePending.bind(store);
    let delayFirstRemove = true;
    vi.spyOn(store, "removePending").mockImplementation(async (k) => {
      if (delayFirstRemove) {
        delayFirstRemove = false;
        removeStarted();
        await removeGate;
      }
      await originalRemove(k);
    });

    const run = vi.fn(async () => complete(capture));
    const monitor = new SessionTriggerMonitor(root, store, run, async () => []);

    // Start poll() which loads the exhausted >48h entry and begins removing it.
    const pollPromise = monitor.poll(at("10:00:00"));
    await onRemoveStarted;

    // While poll() is mid-removePending on the same key, enqueueRecording() arrives.
    const enqueuePromise = monitor.enqueueRecording(capture, at("10:00:05"));
    releaseRemove();
    await Promise.all([pollPromise, enqueuePromise]);

    // Initial load ran only once, and the fresh enqueue survived the stale cleanup.
    expect(loadCursorSpy).toHaveBeenCalledTimes(1);
    expect(loadPendingSpy).toHaveBeenCalledTimes(1);
    expect(store.pending.get(key)?.attempts).toBe(0);

    await monitor.poll(at("10:00:10"));
    await monitor.idle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(store.pending.size).toBe(0);
  });

  it("serializes poll dispatch through keyLane so concurrent enqueueRecording is never overwritten or dropped by stale pending v1", async () => {
    const v1: SessionTriggerTarget = {
      ...target("09:50", "msg_v1"),
      recordingId: "capture_race_v1_v2",
      version: "v1:hash",
    };
    const v2: SessionTriggerTarget = {
      ...target("10:00", "msg_v2"),
      recordingId: "capture_race_v1_v2",
      version: "v2:hash",
    };
    const key = sessionTriggerTargetKey(v1);
    store.cursor = {
      activatedAt: at("09:00:00").toISOString(),
      scannedAt: at("09:55:00").toISOString(),
    };
    store.pending.set(key, {
      target: v1,
      attempts: 1,
      nextAttemptAt: at("09:55:00").toISOString(),
      started: false,
    });

    const saveOrder: Array<{
      version: string;
      attempts: number;
      started?: boolean;
    }> = [];
    const originalSave = store.savePending.bind(store);
    vi.spyOn(store, "savePending").mockImplementation(async (k, pending) => {
      saveOrder.push({
        version: pending.target.version,
        attempts: pending.attempts,
        started: pending.started,
      });
      await originalSave(k, pending);
    });

    let prepareEntered!: () => void;
    const onPrepareEntered = new Promise<void>((resolve) => {
      prepareEntered = resolve;
    });
    let releasePrepare!: () => void;
    const prepareGate = new Promise<void>((resolve) => {
      releasePrepare = resolve;
    });

    const executedVersions: string[] = [];
    const run = vi.fn(async (_input, period) => {
      executedVersions.push(period);
    });
    const monitor = new SessionTriggerMonitor(root, store, run, async () => []);

    // Start enqueueRecording(v2) which enters #keyLane(key) and suspends inside prepare().
    const enqueuePromise = monitor.enqueueRecording(
      v2,
      at("10:00:05"),
      async () => {
        prepareEntered();
        await prepareGate;
        return "enqueue";
      },
    );
    await onPrepareEntered;

    // While enqueueRecording(v2) holds #keyLane(key), poll() fires at 10:00:00 (when v1 was due, v2 is at 10:00:05).
    const pollPromise = monitor.poll(at("10:00:00"));
    await Promise.resolve();
    releasePrepare();
    await Promise.all([enqueuePromise, pollPromise]);
    await monitor.idle();

    // v1 must never have executed, overwritten v2, or deleted the key.
    expect(executedVersions).toEqual([]);
    expect(saveOrder).toEqual([
      { version: "v2:hash", attempts: 0, started: undefined },
    ]);
    expect(store.pending.get(key)?.target.version).toBe("v2:hash");
    expect(store.pending.get(key)?.attempts).toBe(0);

    // At 10:00:05, poll() runs v2 cleanly.
    await monitor.poll(at("10:00:05"));
    await monitor.idle();
    expect(executedVersions).toEqual([`${key}:v2:hash`]);
    expect(store.pending.size).toBe(0);
  });
});
