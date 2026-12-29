import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
  formatIsoTimestampMicros,
  parseIsoTimestampMicros,
  sessionTriggerTargetKey,
  type SessionTriggerTarget,
} from "../../src/memory/session-triggers.js";
import { isSessionTrackingCompleted } from "../../src/memory/tracking-checkpoint.js";
import { MemoryScheduler } from "../../src/memory/scheduler.js";
import { startMemoryServer } from "../../src/memory/server.js";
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
};

let regenerateMeetingSummary: typeof import("../../src/memory/meeting-browser.js").regenerateMeetingSummary;
let recordingSourceVersion: typeof import("../../src/memory/recording-collector.js").recordingSourceVersion;
let runWikiSessionSources: typeof import("../../src/memory/sync-runners.js").runWikiSessionSources;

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
  tenantId: "tenant_a",
  agentActorId: "actor_agent_a",
  agentManagementId: "agent_a",
  agentDisplayName: "Agent A",
  representedHumanActorId: "human_a",
  representedHumanDisplayName: "Alice",
  representedHumanAccountId: "account_a",
  memorySubjectKey: "agent_a",
};

const transcript =
  "# Recording Transcript\n\n[00:00:00 - 00:00:10] Ship zero-migration bound options.\n";
const transcriptSha = createHash("sha256").update(transcript).digest("hex");

const meetingRow: MeetingRow = {
  id: "capture_bind_1",
  room_id: "room_a",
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
    roomName: "Architecture Sync",
    documentId: meetingRow.transcript_document_id,
    documentVersionId: meetingRow.transcript_version_id,
    sha256: transcriptSha,
    sizeBytes: Buffer.byteLength(transcript),
    startedAt: "2026-09-23T15:59:58.000Z",
    endedAt: "2026-09-23T16:02:00.000Z",
    readyAt: "2026-09-23T16:02:00.000Z",
    date: "2026-09-24",
    creatorId: subject.representedHumanActorId,
    creatorName: "Alice",
    agentIsMember: true,
    humanIsMember: true,
    ...overrides,
  };
}

let root: string;
let store: SessionTriggerFixture;
let activityRows: MeetingSummaryActivityRow[];

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "memory-bind-options-"));
  store = new SessionTriggerFixture();
  activityRows = [];
  vi.stubEnv("TEAMHUB_BASE_URL", "http://teamhub.internal");
  vi.stubEnv("LINGER_SECRET_SEED", "test-memory-secret-seed-0123456789abcdef");
  mocks.query.mockImplementation((strings: TemplateStringsArray) => {
    const sql = strings.join("?");
    if (sql.includes("FROM memory_source.finalized_meetings")) {
      return Promise.resolve([meetingRow]);
    }
    if (sql.includes("FROM requested req")) {
      return Promise.resolve(activityRows);
    }
    return Promise.resolve([]);
  });
  mocks.wikiSubjects.mockResolvedValue([subject]);
  mocks.anotherMeSubjects.mockResolvedValue([subject]);
  mocks.wiki.mockResolvedValue({ revision: "wiki_v1", pages: [] });
  mocks.recordings.mockResolvedValue([makeCandidate()]);
  mocks.tracking.mockResolvedValue(undefined);
});

afterEach(async () => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await fs.rm(root, { recursive: true, force: true });
});

describe("Bind accepted options on Memory enqueue", () => {
  it("overlays bound summaryOptions and bypasses rawSha256 cache reuse without changing recordingSourceVersion or replaying Tracking Items", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(transcript, { status: 200 })),
    );
    const argv = [
      "run",
      "--date",
      "2026-09-24",
      "--memory-root",
      root,
      "--memory-subject-key",
      subject.memorySubjectKey,
      "--recording-id",
      meetingRow.id,
    ];
    const seenInputs: Array<Record<string, unknown>> = [];
    let callNum = 0;
    const generateSummary = vi.fn(async (input) => {
      callNum += 1;
      seenInputs.push({
        summaryTemplateId: input.summaryTemplateId,
        summaryLengthMode: input.summaryLengthMode,
        summaryTemplateName: input.summaryTemplateName,
        summaryTemplateSections: input.summaryTemplateSections,
        summaryTemplatePromptInstructions:
          input.summaryTemplatePromptInstructions,
        summaryTemplateAllowedVariables: input.summaryTemplateAllowedVariables,
      });
      return `---\ntype: Session\nsources:\n  - resource: teamhub://documents/doc_text/versions/ver_text_1\n---\n\n# Summary v${callNum}\n`;
    });

    // Initial run persists baseline checkpoint & Tracking Items receipt.
    mocks.recordings.mockResolvedValue([
      makeCandidate({
        summaryTemplateId: "one_on_one",
        summaryLengthMode: "concise",
        summaryTemplateName: "Stale Custom Name",
        summaryTemplateSections: [{ key: "stale", heading_en: "Stale" }],
        summaryTemplatePromptInstructions: "Stale instructions",
        summaryTemplateAllowedVariables: ["attendees"],
      }),
    ]);
    await runWikiSessionSources(argv, generateSummary);
    expect(generateSummary).toHaveBeenCalledTimes(1);
    expect(mocks.tracking).toHaveBeenCalledTimes(1);

    const expectedVersion = recordingSourceVersion(makeCandidate());
    const cp1 = await readSessionlyCheckpoint(root, {
      date: "2026-09-24",
      memorySubjectKey: subject.memorySubjectKey,
      roomId: meetingRow.room_id,
      recordingId: meetingRow.id,
    });
    expect(cp1?.sourceVersion).toBe(expectedVersion);
    expect(cp1?.summary?.markdown).toContain("# Summary v1");

    // Forced regeneration with bound custom template overrides stale DB fields,
    // bypasses rawSha256 summary reuse, keeps recordingSourceVersion identical,
    // and avoids replaying Tracking Items.
    await runWikiSessionSources(argv, generateSummary, undefined, {
      summaryOptions: {
        templateId: "tpl_exec",
        lengthMode: "detailed",
        templateNameEn: "Exec Brief",
        templateSections: [{ key: "risks", heading_en: "Key Risks" }],
        templatePromptInstructions: "Lead with risks for {{meeting_title}}.",
        templateAllowedVariables: ["meeting_title"],
      },
      forceRegenerate: true,
    });
    expect(generateSummary).toHaveBeenCalledTimes(2);
    expect(mocks.tracking).toHaveBeenCalledTimes(1);
    expect(seenInputs[1]).toEqual({
      summaryTemplateId: "tpl_exec",
      summaryLengthMode: "detailed",
      summaryTemplateName: "Exec Brief",
      summaryTemplateSections: [{ key: "risks", heading_en: "Key Risks" }],
      summaryTemplatePromptInstructions:
        "Lead with risks for {{meeting_title}}.",
      summaryTemplateAllowedVariables: ["meeting_title"],
    });

    const cp2 = await readSessionlyCheckpoint(root, {
      date: "2026-09-24",
      memorySubjectKey: subject.memorySubjectKey,
      roomId: meetingRow.room_id,
      recordingId: meetingRow.id,
    });
    expect(cp2?.sourceVersion).toBe(expectedVersion);
    expect(cp2?.summary?.markdown).toContain("# Summary v2");

    // Switching back to a built-in template atomically clears stale custom
    // template fields from the DB candidate so they never bleed into prompts.
    await runWikiSessionSources(argv, generateSummary, undefined, {
      summaryOptions: {
        templateId: "auto",
        lengthMode: "standard",
      },
      forceRegenerate: true,
    });
    expect(generateSummary).toHaveBeenCalledTimes(3);
    expect(mocks.tracking).toHaveBeenCalledTimes(1);
    expect(seenInputs[2]).toEqual({
      summaryTemplateId: "auto",
      summaryLengthMode: "standard",
      summaryTemplateName: undefined,
      summaryTemplateSections: undefined,
      summaryTemplatePromptInstructions: undefined,
      summaryTemplateAllowedVariables: undefined,
    });
    expect(
      await isSessionTrackingCompleted(
        root,
        subject.memorySubjectKey,
        "2026-09-24",
        {
          path: `${subject.memorySubjectKey}/${sessionPath("2026-09-24", meetingRow.room_id, meetingRow.id)}`,
          content: "",
          evidenceVersion: expectedVersion,
        },
      ),
    ).toBe(true);
  });

  it("handles Trap 1 (already pending), Trap 2 (active #running same version), periodic poll preservation, and monotonic microsecond accepted_at", async () => {
    const fixedClock = "2026-09-26T10:00:00.123456Z";
    const now = new Date("2026-09-26T10:00:00.123Z");
    const started = deferred();
    const release = deferred();
    const ranInputs: Array<{
      summaryOptions?: SessionTriggerTarget["summaryOptions"];
      forceRegenerate?: boolean;
    }> = [];

    const completeRun = async (target: SessionTriggerTarget) => {
      const file = memoryFilePath(
        root,
        target.memorySubjectKey,
        sessionPath(target.date, target.roomId, target.recordingId),
      );
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, "# Session\n");
      await writeSessionlyCheckpoint(root, {
        date: target.date,
        memorySubjectKey: target.memorySubjectKey,
        roomId: target.roomId,
        recordingId: target.recordingId,
        sourceVersion: target.version,
        lastMessage: {
          messageId: target.messageId,
          createdAt: target.messageCreatedAt,
        },
        summary: {
          markdown:
            "---\ntype: Session\nsources:\n  - resource: teamhub://documents/doc_text/versions/ver_text_1\n---\n\n# Done\n",
          rawSha256: transcriptSha,
        },
      });
    };

    const baseCandidate = makeCandidate();
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      async (input) => {
        ranInputs.push({
          summaryOptions: input.summaryOptions,
          forceRegenerate: input.forceRegenerate,
        });
        if (ranInputs.length === 1) {
          started.resolve();
          await release.promise;
        }
        await completeRun({
          tenantId: subject.tenantId,
          memorySubjectKey: subject.memorySubjectKey,
          roomId: meetingRow.room_id,
          date: "2026-09-24",
          recordingId: meetingRow.id,
          version: recordingSourceVersion(baseCandidate),
          messageId: baseCandidate.documentVersionId,
          messageCreatedAt: baseCandidate.readyAt,
          lastActivityAt: now.toISOString(),
        });
      },
      async () => [
        {
          tenantId: subject.tenantId,
          memorySubjectKey: subject.memorySubjectKey,
          roomId: meetingRow.room_id,
          date: "2026-09-24",
          recordingId: meetingRow.id,
          version: recordingSourceVersion(baseCandidate),
          messageId: baseCandidate.documentVersionId,
          messageCreatedAt: baseCandidate.readyAt,
          lastActivityAt: baseCandidate.readyAt,
          recording: { subject, candidate: baseCandidate },
        },
      ],
      () => now,
      async () => fixedClock,
    );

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
    const wakeTriggers = vi.fn();
    const callRegen = (opts: {
      optionsExplicit?: boolean;
      templateId?: string;
      lengthMode?: "concise" | "standard" | "detailed";
      force?: boolean;
    }) =>
      regenerateMeetingSummary({
        dataRoot: root,
        tenantId: subject.tenantId,
        ownerActorId: subject.representedHumanActorId,
        captureId: meetingRow.id,
        ...opts,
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

    // Request A enqueues with one_on_one/concise and begins running.
    const resA = await callRegen({
      optionsExplicit: true,
      templateId: "one_on_one",
      lengthMode: "concise",
      force: true,
    });
    expect(resA).toEqual({
      capture_id: meetingRow.id,
      summary_status: "pending",
      template_id: "one_on_one",
      length_mode: "concise",
      accepted_at: "2026-09-26T10:00:00.123456Z",
    });

    await monitor.poll(now);
    await started.promise;

    // Trap 1 + Trap 2: activity shows trigger_attempts=0 (already pending &
    // currently #running with identical recordingSourceVersion).
    activityRows = [
      {
        ...activityRows[0]!,
        trigger_attempts: 0,
      },
    ];

    // Agent call without optionsExplicit/force stays pending with monotonic
    // accepted_at and does NOT replace Request A's options.
    const resAgent = await callRegen({});
    expect(resAgent).toEqual({
      capture_id: meetingRow.id,
      summary_status: "pending",
      accepted_at: "2026-09-26T10:00:00.123457Z",
    });

    // Web Request B with new options MUST NOT early-return before enqueue nor
    // be dropped as "running": it queues a replacement target with strictly
    // monotonic accepted_at (+1us) and wakes triggers.
    const resB = await callRegen({
      optionsExplicit: true,
      templateId: "product_review",
      lengthMode: "detailed",
      force: true,
    });
    expect(resB).toEqual({
      capture_id: meetingRow.id,
      summary_status: "pending",
      template_id: "product_review",
      length_mode: "detailed",
      accepted_at: "2026-09-26T10:00:00.123458Z",
    });
    expect(wakeTriggers).toHaveBeenCalledTimes(2);

    // Let Request A finish: generation fencing preserves Request B's pending target.
    release.resolve();
    await monitor.idle();

    const targetKey = sessionTriggerTargetKey({
      tenantId: subject.tenantId,
      memorySubjectKey: subject.memorySubjectKey,
      date: "2026-09-24",
      roomId: meetingRow.room_id,
      recordingId: meetingRow.id,
    });
    expect(store.pending.get(targetKey)?.target.summaryOptions).toEqual({
      templateId: "product_review",
      lengthMode: "detailed",
    });

    // Next poll runs periodic discovery (which sees A's completed checkpoint
    // sharing the exact same recordingSourceVersion) and MUST execute B instead
    // of deleting B!
    await monitor.poll(now);
    await monitor.idle();

    expect(ranInputs).toEqual([
      {
        summaryOptions: { templateId: "one_on_one", lengthMode: "concise" },
        forceRegenerate: true,
      },
      {
        summaryOptions: {
          templateId: "product_review",
          lengthMode: "detailed",
        },
        forceRegenerate: true,
      },
    ]);
    expect(store.pending.size).toBe(0);

    // Non-forced request against now-ready summary returns ready with NO
    // accepted_at and zero trigger mutations.
    const resReady = await callRegen({
      optionsExplicit: true,
      templateId: "decisions_actions",
      lengthMode: "concise",
      force: false,
    });
    expect(resReady).toEqual({
      capture_id: meetingRow.id,
      summary_status: "ready",
    });
    expect(resReady.accepted_at).toBeUndefined();
    expect(store.pending.size).toBe(0);
  });

  it("updates bound options in place on Quick Notes holdback and seeds monotonic clock across restarts", async () => {
    const fixedClock = "2026-09-26T12:00:00.999999Z";
    const now = new Date("2026-09-26T12:00:00.999Z");
    const baseCandidate = makeCandidate();
    const targetKey = sessionTriggerTargetKey({
      tenantId: subject.tenantId,
      memorySubjectKey: subject.memorySubjectKey,
      date: "2026-09-24",
      roomId: meetingRow.room_id,
      recordingId: meetingRow.id,
    });
    store.pending.set(targetKey, {
      target: {
        tenantId: subject.tenantId,
        memorySubjectKey: subject.memorySubjectKey,
        roomId: meetingRow.room_id,
        date: "2026-09-24",
        recordingId: meetingRow.id,
        version: recordingSourceVersion(baseCandidate),
        messageId: baseCandidate.documentVersionId,
        messageCreatedAt: baseCandidate.readyAt,
        lastActivityAt: now.toISOString(),
        summaryOptions: { templateId: "one_on_one", lengthMode: "concise" },
        forceRegenerate: true,
        acceptedAt: fixedClock,
      },
      attempts: 0,
      nextAttemptAt: now.toISOString(),
    });
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      vi.fn(),
      async () => [],
      () => now,
      async () => fixedClock,
    );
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
      now,
    });
    // Rollover across millisecond boundary (.999999Z -> next second .000000Z).
    expect(res.accepted_at).toBe("2026-09-26T12:00:01.000000Z");
    const patchedPending = store.pending.get(targetKey);
    expect(patchedPending?.target.summaryOptions).toEqual({
      templateId: "product_review",
      lengthMode: "detailed",
    });
    expect(patchedPending?.target.deferredForQuickNotes).toBe(true);
    expect(Date.parse(patchedPending!.nextAttemptAt)).toBeGreaterThan(
      now.getTime(),
    );
    expect(
      formatIsoTimestampMicros(
        parseIsoTimestampMicros("2026-09-26T12:00:00.999999Z")! + 1n,
      ),
    ).toBe("2026-09-26T12:00:01.000000Z");
  });

  it("validates and forwards internal custom template options and accepted_at over HTTP", async () => {
    const regenerateHandler = vi.fn().mockResolvedValue({
      capture_id: "capture_http_1",
      summary_status: "pending",
      template_id: "tpl_custom_1",
      length_mode: "detailed",
      accepted_at: "2026-09-26T14:00:00.000123Z",
    });
    const server = await startMemoryServer({
      dataRoot: root,
      host: "127.0.0.1",
      port: 0,
      scheduler: new MemoryScheduler(
        { weeklyDay: 1, timeZone: "Asia/Shanghai", concurrency: 1 },
        async () => undefined,
      ),
      serviceToken: "memory-token",
      regenerateMeetingSummary: regenerateHandler,
    });
    const headers = {
      authorization: "Bearer memory-token",
      "content-type": "application/json",
    };
    try {
      // Large valid custom template (>20 KiB, <64 KiB) is accepted cleanly.
      const sections = Array.from({ length: 12 }, (_, idx) => ({
        key: `sec_${idx}`,
        heading_en: `Section ${idx} ${'"x'.repeat(50)}`,
        heading_zh_cn: '"z'.repeat(60),
        guidance: `${"\n".repeat(498)}g`,
      }));
      const largeValidBody = JSON.stringify({
        tenant_id: "tenant_a",
        owner_actor_id: "human_a",
        options_explicit: true,
        template_id: "tpl_custom_1",
        length_mode: "detailed",
        template_name_en: "Board Review",
        template_sections: sections,
        template_prompt_instructions: "p\n".repeat(2000),
        template_allowed_variables: ["meeting_title", "attendees"],
        force: true,
      });
      const largeValidBytes = Buffer.byteLength(largeValidBody, "utf8");
      expect(largeValidBytes).toBeGreaterThan(20_480);
      expect(largeValidBytes).toBeLessThan(65_536);
      const resp = await fetch(
        `${server.url}/internal/v1/memory/meetings/capture_http_1/regenerate`,
        {
          method: "POST",
          headers,
          body: largeValidBody,
        },
      );
      expect(resp.status).toBe(200);
      await expect(resp.json()).resolves.toEqual({
        capture_id: "capture_http_1",
        summary_status: "pending",
        template_id: "tpl_custom_1",
        length_mode: "detailed",
        accepted_at: "2026-09-26T14:00:00.000123Z",
      });
      expect(regenerateHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: "tenant_a",
          ownerActorId: "human_a",
          captureId: "capture_http_1",
          optionsExplicit: true,
          templateId: "tpl_custom_1",
          lengthMode: "detailed",
          templateNameEn: "Board Review",
          templateSections: sections,
          templateAllowedVariables: ["meeting_title", "attendees"],
          force: true,
        }),
      );

      // Oversized payload (>64 KiB) is rejected cleanly before invoking handler.
      const oversizedBody = JSON.stringify({
        tenant_id: "tenant_a",
        owner_actor_id: "human_a",
        options_explicit: true,
        template_id: "tpl_custom_1",
        template_prompt_instructions: "x".repeat(70_000),
      });
      expect(Buffer.byteLength(oversizedBody, "utf8")).toBeGreaterThan(65_536);
      const oversized = await fetch(
        `${server.url}/internal/v1/memory/meetings/capture_http_1/regenerate`,
        {
          method: "POST",
          headers,
          body: oversizedBody,
        },
      );
      expect(oversized.status).toBe(400);
      await expect(oversized.json()).resolves.toEqual({
        error: {
          code: "invalid_request",
          message: "Request body is too large",
        },
      });
      expect(regenerateHandler).toHaveBeenCalledTimes(1);

      // Unknown extra fields remain rejected with 400.
      const bad = await fetch(
        `${server.url}/internal/v1/memory/meetings/capture_http_1/regenerate`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            tenant_id: "tenant_a",
            owner_actor_id: "human_a",
            unexpected_field: true,
          }),
        },
      );
      expect(bad.status).toBe(400);
    } finally {
      await server.close();
    }
  });
});
