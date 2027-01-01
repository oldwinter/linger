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
import {
  readSessionlyCheckpoint,
  sessionlyCheckpointPath,
  writeSessionlyCheckpoint,
} from "../../src/memory/sessionly-checkpoint.js";
import { sessionPath } from "../../src/memory/session-source.js";
import { memoryFilePath } from "../../src/memory/paths.js";
import { deferred } from "./deferred.js";
import { SessionTriggerFixture } from "./scheduler-state-fixture.js";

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
  root = await fs.mkdtemp(path.join(os.tmpdir(), "memory-triggers-recovery-"));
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

describe("source-triggered Sessionly recovery and explicit enqueue", () => {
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
      vi.spyOn(fs, "lstat").mockRejectedValueOnce(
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

    vi.spyOn(fs, "lstat").mockRejectedValueOnce(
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
    await fs.mkdir(unreadableFile, { recursive: true });

    const transientFile = sessionlyCheckpointPath(root, transient);
    const transientFileName = path.basename(transientFile);
    let failTransient = true;
    const realLstat = fs.lstat.bind(fs);
    vi.spyOn(fs, "lstat").mockImplementation(((filePath, ...rest) => {
      if (
        failTransient &&
        typeof filePath === "string" &&
        path.basename(filePath) === transientFileName
      ) {
        return Promise.reject(
          Object.assign(new Error("Transient EIO"), { code: "EIO" }),
        );
      }
      return (realLstat as (...args: unknown[]) => Promise<unknown>)(
        filePath,
        ...rest,
      );
    }) as typeof fs.lstat);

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

    for (let i = 0; i < 2; i++) {
      now = new Date(now.getTime() + 60_000);
      await monitor.poll(now);
      await monitor.idle();
    }
    expect(dispatched).toEqual(["room_c"]);
    expect(store.cursor?.scannedAt).toBe(
      new Date(persistent.messageCreatedAt).toISOString(),
    );

    targets = [persistent, transient, healthy];
    for (let i = 0; i < 2; i++) {
      now = new Date(now.getTime() + 60_000);
      await monitor.poll(now);
      await monitor.idle();
    }
    expect(store.cursor?.scannedAt).toBe(
      new Date(persistent.messageCreatedAt).toISOString(),
    );

    now = new Date(now.getTime() + 60_000);
    await monitor.poll(now);
    await monitor.idle();
    expect(store.cursor?.scannedAt).toBe(
      new Date(transient.messageCreatedAt).toISOString(),
    );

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
    const key = sessionTriggerTargetKey(capture);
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

    const pollPromise = monitor.poll(at("10:00:00"));
    await onRemoveStarted;

    const enqueuePromise = monitor.enqueueRecording(capture, at("10:00:05"));
    releaseRemove();
    await Promise.all([pollPromise, enqueuePromise]);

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

    const pollPromise = monitor.poll(at("10:00:00"));
    await Promise.resolve();
    releasePrepare();
    await Promise.all([enqueuePromise, pollPromise]);
    await monitor.idle();

    expect(executedVersions).toEqual([]);
    expect(saveOrder).toEqual([
      { version: "v2:hash", attempts: 0, started: undefined },
    ]);
    expect(store.pending.get(key)?.target.version).toBe("v2:hash");
    expect(store.pending.get(key)?.attempts).toBe(0);

    await monitor.poll(at("10:00:05"));
    await monitor.idle();
    expect(executedVersions).toEqual([`${key}:v2:hash`]);
    expect(store.pending.size).toBe(0);
  });
});
