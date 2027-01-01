import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createJsonLogger } from "@linger/service-kit/node";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type {
  MeetingRow,
  MeetingSummaryActivityRow,
} from "../../src/memory/ready-meetings.js";
import type { RecordingCandidate } from "../../src/memory/recording-collector.js";
import {
  readSessionlyCheckpoint,
  writeSessionlyCheckpoint,
} from "../../src/memory/sessionly-checkpoint.js";
import {
  SessionTriggerMonitor,
  parseIsoTimestampMicros,
  sessionTriggerTargetKey,
  type SessionTriggerTarget,
} from "../../src/memory/session-triggers.js";
import {
  MemoryScheduler,
  type MemoryScheduledTask,
} from "../../src/memory/scheduler.js";
import {
  memoryLogger,
  setMemoryLogger,
} from "../../src/memory/run-telemetry.js";
import type { AnotherMeSubject } from "../../src/memory/types.js";
import { memoryFilePath } from "../../src/memory/paths.js";
import { sessionPath } from "../../src/memory/session-source.js";
import { deferred } from "./deferred.js";
import { SessionTriggerFixture } from "./scheduler-state-fixture.js";

const mocks = {
  query: vi.fn(),
  wikiSubjects: vi.fn(),
  anotherMeSubjects: vi.fn(),
  wiki: vi.fn(),
  recordings: vi.fn(),
  tracking: vi.fn(),
  databaseConfigured: vi.fn(),
};

let regenerateMeetingSummary: typeof import("../../src/memory/meeting-browser.js").regenerateMeetingSummary;
let recordingSourceVersion: typeof import("../../src/memory/recording-collector.js").recordingSourceVersion;
let runWikiSessionSources: typeof import("../../src/memory/sync-runners.js").runWikiSessionSources;
let runMemoryTask: typeof import("../../src/memory/tasks.js").runMemoryTask;

const defaultLogger = memoryLogger();

beforeAll(async () => {
  vi.resetModules();
  const actualCollector = await vi.importActual<
    typeof import("../../src/memory/collector.js")
  >("../../src/memory/collector.js");
  vi.doMock("../../src/memory/collector.js", () => ({
    ...actualCollector,
    loadWikiGraphSubjectsForActor: mocks.wikiSubjects,
    loadAnotherMeSubjects: mocks.anotherMeSubjects,
  }));
  vi.doMock("../../src/memory/database.js", () => ({
    memoryDatabase: () => mocks.query,
    memoryDatabaseConfigured: () => mocks.databaseConfigured(),
  }));
  vi.doMock("../../src/memory/wiki-index.js", () => ({
    readIndexedWiki: mocks.wiki,
  }));
  const actualRecording = await vi.importActual<
    typeof import("../../src/memory/recording-collector.js")
  >("../../src/memory/recording-collector.js");
  vi.doMock("../../src/memory/recording-collector.js", () => ({
    ...actualRecording,
    loadRecordingCandidates: mocks.recordings,
  }));
  const actualTracking = await vi.importActual<
    typeof import("../../src/memory/tracking-items.js")
  >("../../src/memory/tracking-items.js");
  vi.doMock("../../src/memory/tracking-items.js", () => ({
    ...actualTracking,
    updateDailyTrackingItems: mocks.tracking,
  }));
  ({ regenerateMeetingSummary } =
    await import("../../src/memory/meeting-browser.js"));
  ({ recordingSourceVersion } =
    await import("../../src/memory/recording-collector.js"));
  ({ runWikiSessionSources } =
    await import("../../src/memory/sync-runners.js"));
  ({ runMemoryTask } = await import("../../src/memory/tasks.js"));
});

afterAll(() => {
  vi.doUnmock("../../src/memory/collector.js");
  vi.doUnmock("../../src/memory/database.js");
  vi.doUnmock("../../src/memory/wiki-index.js");
  vi.doUnmock("../../src/memory/recording-collector.js");
  vi.doUnmock("../../src/memory/tracking-items.js");
  vi.resetModules();
});

const subject: AnotherMeSubject = {
  tenantId: "tenant_h",
  agentActorId: "actor_agent_h",
  agentManagementId: "agent_h",
  agentDisplayName: "Agent H",
  representedHumanActorId: "human_h",
  representedHumanDisplayName: "Helen",
  representedHumanAccountId: "account_h",
  memorySubjectKey: "agent_h",
};

const transcript =
  "# Recording Transcript\n\n[00:00:00 - 00:00:10] Hardening check for issue 3113.\n";
const transcriptSha = createHash("sha256").update(transcript).digest("hex");

const meetingRow: MeetingRow = {
  id: "capture_hard_1",
  room_id: "room_h",
  started_at: new Date("2026-09-23T15:59:58Z"),
  updated_at: new Date("2026-09-24T00:02:00Z"),
  transcript_created_at: new Date("2026-09-23T16:02:00Z"),
  recording_document_id: "doc_audio",
  recording_version_id: "ver_audio_1",
  recording_filename: "capture.m4a",
  transcript_document_id: "doc_text",
  transcript_version_id: "ver_text_1",
  transcript_sha256: transcriptSha,
};

function makeCandidate(
  overrides: Partial<RecordingCandidate> = {},
): RecordingCandidate {
  return {
    captureId: meetingRow.id,
    tenantId: subject.tenantId,
    roomId: meetingRow.room_id,
    roomName: "Hardening Review",
    documentId: meetingRow.transcript_document_id,
    documentVersionId: meetingRow.transcript_version_id,
    sha256: transcriptSha,
    sizeBytes: Buffer.byteLength(transcript),
    startedAt: "2026-09-23T15:59:58.000Z",
    endedAt: "2026-09-23T16:02:00.000Z",
    readyAt: "2026-09-23T16:02:00.000Z",
    date: "2026-09-24",
    creatorId: subject.representedHumanActorId,
    creatorName: "Helen",
    agentIsMember: true,
    humanIsMember: true,
    ...overrides,
  };
}

function makeTarget(
  candidate: RecordingCandidate,
  nowIso: string,
  overrides: Partial<SessionTriggerTarget> = {},
): SessionTriggerTarget {
  return {
    tenantId: subject.tenantId,
    memorySubjectKey: subject.memorySubjectKey,
    roomId: candidate.roomId,
    date: candidate.date,
    recordingId: candidate.captureId,
    version: recordingSourceVersion(candidate),
    messageId: candidate.documentVersionId,
    messageCreatedAt: candidate.readyAt,
    lastActivityAt: nowIso,
    ...overrides,
  };
}

describe("meeting summary bind hardening (Round 1 review closures)", () => {
  let root: string;
  let activityRows: MeetingSummaryActivityRow[];
  let candidateList: RecordingCandidate[];

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "linger-bind-hard-"));
    activityRows = [
      {
        capture_id: meetingRow.id,
        trigger_attempts: null,
        eligible_recording: true,
        ready_for_trigger: true,
        ready_at: new Date("2026-09-23T16:02:00Z"),
        private_changed_at: null,
        triggers_activated_at: new Date("2026-09-20T00:00:00Z"),
        triggers_scanned_at: new Date("2026-09-25T23:59:00Z"),
      },
    ];
    candidateList = [makeCandidate()];
    vi.stubEnv("TEAMHUB_BASE_URL", "http://teamhub.internal");
    vi.stubEnv(
      "LINGER_SECRET_SEED",
      "test-memory-secret-seed-0123456789abcdef",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(transcript, { status: 200 })),
    );
    mocks.databaseConfigured.mockReturnValue(true);
    mocks.wikiSubjects.mockReset().mockResolvedValue([subject]);
    mocks.anotherMeSubjects.mockReset().mockResolvedValue([subject]);
    mocks.wiki
      .mockReset()
      .mockResolvedValue({ revision: "wiki_v1", pages: [] });
    mocks.recordings
      .mockReset()
      .mockImplementation(async () => [...candidateList]);
    mocks.tracking.mockReset().mockResolvedValue(undefined);
    mocks.query
      .mockReset()
      .mockImplementation((strings: TemplateStringsArray) => {
        const sqlText = strings.join("?");
        if (sqlText.includes("FROM memory_source.finalized_meetings")) {
          return Promise.resolve([meetingRow]);
        }
        if (sqlText.includes("FROM requested req")) {
          return Promise.resolve(activityRows);
        }
        return Promise.resolve([]);
      });
  });

  afterEach(async () => {
    setMemoryLogger(defaultLogger);
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("P1-1a: Quick Notes holdback with existing pending row stays deferred, keeps bound options on 0-candidate poll, and runs once Quick Notes settles", async () => {
    const store = new SessionTriggerFixture();
    const baseCandidate = makeCandidate();
    const now = new Date("2026-09-26T12:00:00.000Z");
    const fixedClock = "2026-09-26T12:00:00.500000Z";
    const targetKey = sessionTriggerTargetKey({
      tenantId: subject.tenantId,
      memorySubjectKey: subject.memorySubjectKey,
      date: "2026-09-24",
      roomId: meetingRow.room_id,
      recordingId: meetingRow.id,
    });
    store.pending.set(targetKey, {
      target: makeTarget(baseCandidate, now.toISOString(), {
        summaryOptions: { templateId: "one_on_one", lengthMode: "concise" },
      }),
      attempts: 0,
      nextAttemptAt: now.toISOString(),
    });
    activityRows = [
      {
        capture_id: meetingRow.id,
        trigger_attempts: 0,
        eligible_recording: true,
        ready_for_trigger: false,
        ready_at: new Date("2026-09-23T16:02:00Z"),
        private_changed_at: null,
        triggers_activated_at: new Date("2026-09-20T00:00:00Z"),
        triggers_scanned_at: new Date("2026-09-25T23:59:00Z"),
      },
    ];
    candidateList = [];

    const generateMeetingSummary = vi
      .fn()
      .mockResolvedValue(
        "---\ntype: Session\nsources:\n  - resource: teamhub://documents/doc_text/versions/ver_text_1\n---\n\n## Product Summary\n\nDetailed recap.\n",
      );
    const onMeetingReady = vi.fn();
    let currentTime = now;
    let discovered: ReturnType<typeof makeTarget>[] = [];
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      async (task, _period, _reason, _isReady, hooks) => {
        await runMemoryTask(
          root,
          task,
          {
            daily: vi.fn().mockResolvedValue({ processedSubjectCount: 0 }),
            wiki: runWikiSessionSources,
            weekly: vi.fn(),
            wikiSync: vi.fn().mockResolvedValue([]),
          },
          undefined,
          {
            generateMeetingSummary,
            onMeetingReady,
            onRecordingSummaryStaged: hooks?.onRecordingSummaryStaged,
            onRecordingDeferredForQuickNotes:
              hooks?.onRecordingDeferredForQuickNotes,
          },
        );
      },
      async () => discovered,
      () => currentTime,
      async () => fixedClock,
    );

    const wakeTriggers = vi.fn();
    const res = await regenerateMeetingSummary({
      dataRoot: root,
      tenantId: subject.tenantId,
      ownerActorId: subject.representedHumanActorId,
      captureId: meetingRow.id,
      optionsExplicit: true,
      templateId: "product_review",
      lengthMode: "detailed",
      force: true,
      enqueueRecording: (target, ts, prepare) =>
        monitor.enqueueRecording(target, ts, prepare),
      acceptRecordingRegeneration: (
        target,
        ts,
        checkReady,
        afterPersisted,
        opts,
      ) =>
        monitor.acceptRecordingRegeneration(
          target,
          ts,
          checkReady,
          afterPersisted,
          opts,
        ),
      touchPendingRecordingRegeneration: (
        key,
        ts,
        patch,
        recordingId,
        fallbackTarget,
      ) =>
        monitor.touchPendingRecordingRegeneration(
          key,
          ts,
          patch,
          recordingId,
          fallbackTarget,
        ),
      wakeTriggers,
      now,
    });

    expect(res.summary_status).toBe("pending");
    expect(wakeTriggers).not.toHaveBeenCalled();
    const deferredPending = store.pending.get(targetKey);
    expect(deferredPending).toBeDefined();
    expect(deferredPending?.target.deferredForQuickNotes).toBe(true);
    expect(deferredPending?.target.forceRegenerate).toBe(true);
    expect(deferredPending?.target.summaryOptions).toEqual({
      templateId: "product_review",
      lengthMode: "detailed",
    });
    expect(Date.parse(deferredPending!.nextAttemptAt)).toBeGreaterThan(
      now.getTime(),
    );

    // Polling immediately at `now` does not fire the deferred trigger.
    await monitor.poll(now);
    await monitor.idle();
    expect(generateMeetingSummary).not.toHaveBeenCalled();

    // Even after the defer timer elapses while Quick Notes STILL holds back
    // (0 candidates), execution keeps the pending row intact instead of deleting it.
    currentTime = new Date(Date.parse(deferredPending!.nextAttemptAt) + 1000);
    await monitor.poll(currentTime);
    await monitor.idle();
    expect(generateMeetingSummary).not.toHaveBeenCalled();
    expect(onMeetingReady).not.toHaveBeenCalled();
    const stillHeld = store.pending.get(targetKey);
    expect(stillHeld).toBeDefined();
    expect(stillHeld?.target.forceRegenerate).toBe(true);
    expect(stillHeld?.target.deferredForQuickNotes).toBe(true);
    expect(stillHeld?.target.summaryOptions).toEqual({
      templateId: "product_review",
      lengthMode: "detailed",
    });
    expect(Date.parse(stillHeld!.nextAttemptAt)).toBeGreaterThan(
      currentTime.getTime(),
    );

    // Once Quick Notes settles and discovery returns the capture, poll promotes
    // it due immediately and runs with the preserved bound options.
    activityRows[0]!.ready_for_trigger = true;
    candidateList = [baseCandidate];
    discovered = [makeTarget(baseCandidate, currentTime.toISOString())];
    const settledTime = new Date(currentTime.getTime() + 5000);
    currentTime = settledTime;
    await monitor.poll(settledTime);
    await monitor.idle();

    expect(generateMeetingSummary).toHaveBeenCalledTimes(1);
    expect(generateMeetingSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        summaryTemplateId: "product_review",
        summaryLengthMode: "detailed",
      }),
    );
    expect(store.pending.has(targetKey)).toBe(false);
  });

  it("P1-1b: Quick Notes holdback with no prior pending row persists bound options deferred and runs once Quick Notes settles", async () => {
    const store = new SessionTriggerFixture();
    const baseCandidate = makeCandidate();
    const now = new Date("2026-09-26T12:10:00.000Z");
    const fixedClock = "2026-09-26T12:10:00.000000Z";
    const targetKey = sessionTriggerTargetKey({
      tenantId: subject.tenantId,
      memorySubjectKey: subject.memorySubjectKey,
      date: "2026-09-24",
      roomId: meetingRow.room_id,
      recordingId: meetingRow.id,
    });
    activityRows = [
      {
        capture_id: meetingRow.id,
        trigger_attempts: null,
        eligible_recording: true,
        ready_for_trigger: false,
        ready_at: new Date("2026-09-23T16:02:00Z"),
        private_changed_at: null,
        triggers_activated_at: new Date("2026-09-20T00:00:00Z"),
        triggers_scanned_at: new Date("2026-09-25T23:59:00Z"),
      },
    ];
    candidateList = [];

    const observedTasks: Extract<MemoryScheduledTask, { task: "wiki" }>[] = [];
    let discovered: ReturnType<typeof makeTarget>[] = [];
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      async (task) => {
        observedTasks.push(task);
      },
      async () => discovered,
      () => now,
      async () => fixedClock,
    );
    const wakeTriggers = vi.fn();

    const res = await regenerateMeetingSummary({
      dataRoot: root,
      tenantId: subject.tenantId,
      ownerActorId: subject.representedHumanActorId,
      captureId: meetingRow.id,
      optionsExplicit: true,
      templateId: "decisions_actions",
      lengthMode: "concise",
      force: true,
      enqueueRecording: (target, ts, prepare) =>
        monitor.enqueueRecording(target, ts, prepare),
      acceptRecordingRegeneration: (
        target,
        ts,
        checkReady,
        afterPersisted,
        opts,
      ) =>
        monitor.acceptRecordingRegeneration(
          target,
          ts,
          checkReady,
          afterPersisted,
          opts,
        ),
      touchPendingRecordingRegeneration: (
        key,
        ts,
        patch,
        recordingId,
        fallbackTarget,
      ) =>
        monitor.touchPendingRecordingRegeneration(
          key,
          ts,
          patch,
          recordingId,
          fallbackTarget,
        ),
      wakeTriggers,
      now,
    });

    expect(res.summary_status).toBe("pending");
    expect(res.accepted_at).toBe(fixedClock);
    expect(wakeTriggers).not.toHaveBeenCalled();

    const deferredPending = store.pending.get(targetKey);
    expect(deferredPending).toBeDefined();
    expect(deferredPending?.target.deferredForQuickNotes).toBe(true);
    expect(deferredPending?.target.forceRegenerate).toBe(true);
    expect(deferredPending?.target.summaryOptions).toEqual({
      templateId: "decisions_actions",
      lengthMode: "concise",
    });
    expect(Date.parse(deferredPending!.nextAttemptAt)).toBeGreaterThan(
      now.getTime(),
    );

    // Still held back -> 0 runs.
    await monitor.poll(now);
    await monitor.idle();
    expect(observedTasks).toHaveLength(0);

    // Quick Notes settles -> discovery promotes and executes with bound options.
    discovered = [makeTarget(baseCandidate, now.toISOString())];
    await monitor.poll(new Date(now.getTime() + 5000));
    await monitor.idle();
    expect(observedTasks).toHaveLength(1);
    expect(observedTasks[0]?.summaryOptions).toEqual({
      templateId: "decisions_actions",
      lengthMode: "concise",
    });
    expect(observedTasks[0]?.forceRegenerate).toBe(true);
  });

  it("P1-2: two independent replicas share strictly monotonic acceptedAt across restarts and CAS-protect newer pending targets from stale completions/retries", async () => {
    const store = new SessionTriggerFixture();
    const baseCandidate = makeCandidate();
    const now = new Date("2026-09-26T15:00:00.000Z");
    const frozenClock = "2026-09-26T15:00:00.000000Z";
    const key = sessionTriggerTargetKey({
      tenantId: subject.tenantId,
      memorySubjectKey: subject.memorySubjectKey,
      date: baseCandidate.date,
      roomId: baseCandidate.roomId,
      recordingId: baseCandidate.captureId,
    });

    const releaseReplicaA = deferred();
    const replicaAEntered = deferred();
    let replicaADiscoveryTargets: SessionTriggerTarget[] = [];
    const replicaA = new SessionTriggerMonitor(
      root,
      store,
      async () => {
        replicaAEntered.resolve();
        await releaseReplicaA.promise;
      },
      async () => replicaADiscoveryTargets,
      () => now,
      async () => frozenClock,
    );
    const replicaB = new SessionTriggerMonitor(
      root,
      store,
      async () => undefined,
      async () => [],
      () => now,
      async () => frozenClock,
    );

    const accA = await replicaA.acceptRecordingRegeneration(
      makeTarget(baseCandidate, now.toISOString(), {
        summaryOptions: { templateId: "one_on_one", lengthMode: "concise" },
        forceRegenerate: true,
      }),
      now,
    );
    const tokenA = store.pending.get(key)?.target.runToken;
    expect(tokenA).toBeTruthy();

    // Start Replica A executing the first request.
    await replicaA.poll(now);
    await replicaAEntered.promise;

    // While Replica A is still in flight, Replica B accepts a newer Web request
    // under the exact same frozen PG wall clock.
    const accB = await replicaB.acceptRecordingRegeneration(
      makeTarget(baseCandidate, now.toISOString(), {
        summaryOptions: {
          templateId: "product_review",
          lengthMode: "detailed",
        },
        forceRegenerate: true,
      }),
      now,
    );
    const tokenB = store.pending.get(key)?.target.runToken;
    expect(tokenB).toBeTruthy();
    expect(tokenB).not.toBe(tokenA);
    expect(parseIsoTimestampMicros(accB.acceptedAt!)!).toBeGreaterThan(
      parseIsoTimestampMicros(accA.acceptedAt!)!,
    );

    // Replica A completes its older run -> CAS must NOT delete or clobber Replica B's row!
    releaseReplicaA.resolve();
    await replicaA.idle();
    const afterAComplete = store.pending.get(key);
    expect(afterAComplete?.target.runToken).toBe(tokenB);
    expect(afterAComplete?.target.summaryOptions).toEqual({
      templateId: "product_review",
      lengthMode: "detailed",
    });

    // Even if already-booted Replica A (which evicted its stale entry on CAS miss)
    // runs a discovery poll while Replica B owns the tokened row, Replica A's
    // un-tokened discovery must NOT overwrite Replica B's pending target.
    replicaADiscoveryTargets = [makeTarget(baseCandidate, now.toISOString())];
    await replicaA.poll(now);
    await replicaA.idle();
    expect(store.pending.get(key)?.target.runToken).toBe(tokenB);
    expect(store.pending.get(key)?.target.summaryOptions).toEqual({
      templateId: "product_review",
      lengthMode: "detailed",
    });

    // Simulate Replica A failing while Replica C supersedes it: stale retry must not clobber C.
    const releaseFail = deferred();
    const failEntered = deferred();
    const replicaAFail = new SessionTriggerMonitor(
      root,
      store,
      async () => {
        failEntered.resolve();
        await releaseFail.promise;
        throw new Error("stale run failed");
      },
      async () => [],
      () => now,
      async () => frozenClock,
    );
    await replicaAFail.poll(now);
    await failEntered.promise;
    const accC = await replicaB.acceptRecordingRegeneration(
      makeTarget(baseCandidate, now.toISOString(), {
        summaryOptions: {
          templateId: "decisions_actions",
          lengthMode: "standard",
        },
        forceRegenerate: true,
      }),
      now,
    );
    const tokenC = store.pending.get(key)?.target.runToken;
    expect(parseIsoTimestampMicros(accC.acceptedAt!)!).toBeGreaterThan(
      parseIsoTimestampMicros(accB.acceptedAt!)!,
    );
    releaseFail.resolve();
    await replicaAFail.idle();
    expect(store.pending.get(key)?.target.runToken).toBe(tokenC);
    expect(store.pending.get(key)?.attempts).toBe(0);

    // Simulate completion + restart: pending table is empty, only confirmed
    // manual_summary_requested_at remains in DB under the same frozen wall clock.
    const restartedStore = new SessionTriggerFixture();
    restartedStore.manualRequestedAtByRecording.set(
      meetingRow.id,
      accC.acceptedAt!,
    );
    const restartedReplica = new SessionTriggerMonitor(
      root,
      restartedStore,
      async () => undefined,
      async () => [],
      () => now,
      async () => frozenClock,
    );
    const accD = await restartedReplica.acceptRecordingRegeneration(
      makeTarget(baseCandidate, now.toISOString(), { forceRegenerate: true }),
      now,
    );
    expect(parseIsoTimestampMicros(accD.acceptedAt!)!).toBeGreaterThan(
      parseIsoTimestampMicros(accC.acceptedAt!)!,
    );
  });

  it("P2-1: simulated PG clock failure during acceptRecordingRegeneration leaves existing ready and summaryless checkpoints untouched", async () => {
    const store = new SessionTriggerFixture();
    const baseCandidate = makeCandidate();
    const now = new Date("2026-09-26T13:00:00.000Z");
    const targetRef = {
      date: baseCandidate.date,
      memorySubjectKey: subject.memorySubjectKey,
      roomId: baseCandidate.roomId,
      recordingId: baseCandidate.captureId,
    };
    const file = memoryFilePath(
      root,
      subject.memorySubjectKey,
      sessionPath(targetRef.date, targetRef.roomId, targetRef.recordingId),
    );
    await fs.mkdir(path.dirname(file), { recursive: true });
    const originalMarkdown =
      "---\ntype: Session\nsources:\n  - resource: teamhub://documents/doc_text/versions/ver_text_1\n---\n\n# Hardening Review\n\n## Summary\n\nExisting ready summary content.\n";
    await fs.writeFile(file, originalMarkdown, "utf8");
    await writeSessionlyCheckpoint(root, {
      ...targetRef,
      sourceVersion: recordingSourceVersion(baseCandidate),
      lastMessage: {
        messageId: baseCandidate.documentVersionId,
        createdAt: baseCandidate.readyAt,
      },
      summary: {
        markdown: originalMarkdown,
        rawSha256: transcriptSha,
      },
    });

    const monitor = new SessionTriggerMonitor(
      root,
      store,
      vi.fn(),
      async () => [],
      () => now,
      async () => {
        throw new Error("pg clock query unavailable");
      },
    );

    const invokeRegen = () =>
      regenerateMeetingSummary({
        dataRoot: root,
        tenantId: subject.tenantId,
        ownerActorId: subject.representedHumanActorId,
        captureId: meetingRow.id,
        optionsExplicit: true,
        templateId: "product_review",
        lengthMode: "detailed",
        force: true,
        enqueueRecording: (target, ts, prepare) =>
          monitor.enqueueRecording(target, ts, prepare),
        acceptRecordingRegeneration: (
          target,
          ts,
          checkReady,
          afterPersisted,
          opts,
        ) =>
          monitor.acceptRecordingRegeneration(
            target,
            ts,
            checkReady,
            afterPersisted,
            opts,
          ),
        touchPendingRecordingRegeneration: (
          key,
          ts,
          patch,
          recordingId,
          fallbackTarget,
        ) =>
          monitor.touchPendingRecordingRegeneration(
            key,
            ts,
            patch,
            recordingId,
            fallbackTarget,
          ),
        now,
      });

    await expect(invokeRegen()).rejects.toThrow("pg clock query unavailable");
    expect(store.pending.size).toBe(0);
    const checkpointAfterReady = await readSessionlyCheckpoint(root, targetRef);
    expect(checkpointAfterReady?.summary?.markdown).toBe(originalMarkdown);
    await expect(fs.readFile(file, "utf8")).resolves.toBe(originalMarkdown);

    // Also verify a summary-less checkpoint is NOT removed when PG clock fails.
    await writeSessionlyCheckpoint(root, {
      ...targetRef,
      sourceVersion: recordingSourceVersion(baseCandidate),
      lastMessage: {
        messageId: baseCandidate.documentVersionId,
        createdAt: baseCandidate.readyAt,
      },
    });
    await expect(invokeRegen()).rejects.toThrow("pg clock query unavailable");
    expect(store.pending.size).toBe(0);
    const checkpointAfterSummaryless = await readSessionlyCheckpoint(
      root,
      targetRef,
    );
    expect(checkpointAfterSummaryless?.sourceVersion).toBe(
      recordingSourceVersion(baseCandidate),
    );
  });

  it("P2-2: clearing forceRegenerate after summary staging prevents re-running LLM summary when downstream Wiki sync fails and retries", async () => {
    const store = new SessionTriggerFixture();
    const baseCandidate = makeCandidate();
    const now = new Date("2026-09-26T14:00:00.000Z");
    const targetKey = sessionTriggerTargetKey({
      tenantId: subject.tenantId,
      memorySubjectKey: subject.memorySubjectKey,
      date: baseCandidate.date,
      roomId: baseCandidate.roomId,
      recordingId: baseCandidate.captureId,
    });

    const generateMeetingSummary = vi
      .fn()
      .mockResolvedValue(
        "---\ntype: Session\nsources:\n  - resource: teamhub://documents/doc_text/versions/ver_text_1\n---\n\n## Fresh Staged Summary\n\nGenerated once.\n",
      );
    let wikiSyncCalls = 0;
    const wikiSync = vi.fn().mockImplementation(async () => {
      wikiSyncCalls += 1;
      if (wikiSyncCalls === 1) {
        throw new Error("downstream wiki sync failed");
      }
      return [];
    });

    let currentTime = now;
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      async (task, _period, _reason, _isReady, hooks) => {
        await runMemoryTask(
          root,
          task,
          {
            daily: vi.fn().mockResolvedValue({ processedSubjectCount: 0 }),
            wiki: runWikiSessionSources,
            weekly: vi.fn(),
            wikiSync,
          },
          undefined,
          {
            generateMeetingSummary,
            onRecordingSummaryStaged: hooks?.onRecordingSummaryStaged,
            onRecordingDeferredForQuickNotes:
              hooks?.onRecordingDeferredForQuickNotes,
          },
        );
      },
      async () => [],
      () => currentTime,
      async () => currentTime.toISOString(),
    );

    await monitor.acceptRecordingRegeneration(
      makeTarget(baseCandidate, now.toISOString(), {
        summaryOptions: {
          templateId: "product_review",
          lengthMode: "detailed",
        },
        forceRegenerate: true,
      }),
      now,
    );

    // Attempt 1: stages summary, CAS-clears forceRegenerate, then fails in wikiSync.
    await monitor.poll(now);
    await monitor.idle();

    expect(generateMeetingSummary).toHaveBeenCalledTimes(1);
    expect(wikiSync).toHaveBeenCalledTimes(1);
    const pendingRetry = store.pending.get(targetKey);
    expect(pendingRetry).toBeDefined();
    expect(pendingRetry?.attempts).toBe(1);
    expect(pendingRetry?.target.forceRegenerate).toBeUndefined();

    // Attempt 2 after backoff: runs ONLY downstream wikiSync without calling LLM summary again.
    currentTime = new Date(Date.parse(pendingRetry!.nextAttemptAt) + 1000);
    await monitor.poll(currentTime);
    await monitor.idle();

    expect(generateMeetingSummary).toHaveBeenCalledTimes(1);
    expect(wikiSync).toHaveBeenCalledTimes(2);
    expect(store.pending.has(targetKey)).toBe(false);
  });

  it("P2-3: MemoryScheduler sanitizes summaryOptions and never logs private custom template prompt instructions, names, or sections", async () => {
    const rawLines: string[] = [];
    setMemoryLogger(
      createJsonLogger({
        service: "test",
        write: (line) => {
          rawLines.push(line);
        },
      }),
    );

    const secretPrompt = "SECRET_PROMPT_SENTINEL_3113_DO_NOT_LOG";
    const secretName = "SECRET_TEMPLATE_NAME_3113";
    const secretSection = "SECRET_SECTION_GUIDANCE_3113";
    let shouldFail = false;

    const scheduler = new MemoryScheduler(
      { concurrency: 1, timeZone: "Asia/Shanghai", weeklyDay: 1 },
      async () => {
        if (shouldFail) throw new Error("downstream boom");
      },
    );
    const task: Extract<MemoryScheduledTask, { task: "wiki" }> = {
      task: "wiki",
      date: "2026-09-24",
      concurrency: 1,
      memorySubjectKey: subject.memorySubjectKey,
      roomId: meetingRow.room_id,
      recordingId: meetingRow.id,
      forceRegenerate: true,
      summaryOptions: {
        templateId: "tpl_custom_secret",
        lengthMode: "detailed",
        templateNameEn: secretName,
        templateSections: [
          {
            key: "confidential",
            heading_en: "Confidential Notes",
            guidance: secretSection,
          },
        ],
        templatePromptInstructions: secretPrompt,
        templateAllowedVariables: ["meeting_title", "attendees"],
      },
    };

    await scheduler.runTarget(task, "rec:ok", "recording");
    shouldFail = true;
    await expect(
      scheduler.runTarget(task, "rec:fail", "recording"),
    ).rejects.toThrow("Targeted Wiki Session update failed");

    const scheduleRuns = rawLines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === "memory_schedule_run");
    expect(scheduleRuns).toHaveLength(2);
    for (const line of rawLines) {
      expect(line).not.toContain(secretPrompt);
      expect(line).not.toContain(secretName);
      expect(line).not.toContain(secretSection);
    }
    for (const entry of scheduleRuns) {
      expect(entry.input).toEqual(
        expect.objectContaining({
          task: "wiki",
          recordingId: meetingRow.id,
          summaryOptions: {
            templateId: "tpl_custom_secret",
            lengthMode: "detailed",
            hasCustomPrompt: true,
            sectionCount: 1,
            allowedVariableCount: 2,
          },
        }),
      );
    }
  });
});
