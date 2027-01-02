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
import {
  queryPersonalKnowledge,
  readPersonalKnowledgeEvidence,
} from "../../src/memory/knowledge-query.js";
import { agentWorkspaceRoot, memoryFilePath } from "../../src/memory/paths.js";
import type { RecordingCandidate } from "../../src/memory/recording-collector.js";
import {
  listRawSourcesForAgent,
  readRawSource,
} from "../../src/memory/search/source-store.js";
import {
  readSessionlyCheckpoint,
  sourceVersionCoversTranscript,
} from "../../src/memory/sessionly-checkpoint.js";
import { isSessionTrackingCompleted } from "../../src/memory/tracking-checkpoint.js";
import type { AnotherMeSubject } from "../../src/memory/types.js";
import { SessionTriggerMonitor } from "../../src/memory/session-triggers.js";
import { SessionTriggerFixture } from "./scheduler-state-fixture.js";
import { RawDatabaseFixture } from "./raw-database-fixture.js";

const mocks = {
  subjects: vi.fn(),
  recordings: vi.fn(),
  daily: vi.fn(),
  model: vi.fn(),
  tracking: vi.fn(),
};

let collectRecordingSession: typeof import("../../src/memory/recording-collector.js").collectRecordingSession;
let recordingCollection: typeof import("../../src/memory/recording-collector.js").recordingCollection;
let recordingSourceVersion: typeof import("../../src/memory/recording-collector.js").recordingSourceVersion;
let TrackingRevisionConflict: typeof import("../../src/memory/tracking-items.js").TrackingRevisionConflict;
let runMemoryTask: typeof import("../../src/memory/tasks.js").runMemoryTask;
let followMeetingInTrackingItems: typeof import("../../src/memory/sync-runners.js").followMeetingInTrackingItems;
let runWikiSessionSources: typeof import("../../src/memory/sync-runners.js").runWikiSessionSources;

beforeAll(async () => {
  vi.resetModules();
  const actualTracking = await vi.importActual<
    typeof import("../../src/memory/tracking-items.js")
  >("../../src/memory/tracking-items.js");
  vi.doMock("../../src/memory/tracking-items.js", () => ({
    ...actualTracking,
    updateDailyTrackingItems: mocks.tracking,
  }));
  const actualCollector = await vi.importActual<
    typeof import("../../src/memory/collector.js")
  >("../../src/memory/collector.js");
  vi.doMock("../../src/memory/collector.js", () => ({
    ...actualCollector,
    loadAnotherMeSubjects: mocks.subjects,
    collectDaily: mocks.daily,
  }));
  const actualRecording = await vi.importActual<
    typeof import("../../src/memory/recording-collector.js")
  >("../../src/memory/recording-collector.js");
  vi.doMock("../../src/memory/recording-collector.js", () => ({
    ...actualRecording,
    loadRecordingCandidates: mocks.recordings,
  }));
  const actualLlm = await vi.importActual<
    typeof import("../../src/memory/llm.js")
  >("../../src/memory/llm.js");
  vi.doMock("../../src/memory/llm.js", () => ({
    ...actualLlm,
    runValidatedMemoryModelUpdate: mocks.model,
  }));
  ({ collectRecordingSession, recordingCollection, recordingSourceVersion } =
    await import("../../src/memory/recording-collector.js"));
  ({ TrackingRevisionConflict } =
    await import("../../src/memory/tracking-items.js"));
  ({ runMemoryTask } = await import("../../src/memory/tasks.js"));
  ({ followMeetingInTrackingItems, runWikiSessionSources } =
    await import("../../src/memory/sync-runners.js"));
});

afterAll(() => {
  vi.doUnmock("../../src/memory/tracking-items.js");
  vi.doUnmock("../../src/memory/collector.js");
  vi.doUnmock("../../src/memory/recording-collector.js");
  vi.doUnmock("../../src/memory/llm.js");
  vi.resetModules();
});

const subject: AnotherMeSubject = {
  tenantId: "tenant_1",
  agentActorId: "actor_agent",
  agentManagementId: "agent_1",
  agentDisplayName: "Agent",
  representedHumanActorId: "human_1",
  representedHumanDisplayName: "Alice",
  representedHumanAccountId: "account_1",
  memorySubjectKey: "agent_1",
};
const transcript =
  "# Recording Transcript\n\n[00:00:00 - 00:00:12] The Cobalt limit is 37.5k USD.\n";
const candidate = (
  captureId = "capture_1",
  content = transcript,
): RecordingCandidate => ({
  captureId,
  tenantId: "tenant_1",
  roomId: "room_1",
  roomName: "Unrelated private chat",
  documentId: `document_${captureId}`,
  documentVersionId: `version_${captureId}`,
  sha256: createHash("sha256").update(content).digest("hex"),
  sizeBytes: Buffer.byteLength(content),
  startedAt: "2026-09-14T23:55:00+08:00",
  endedAt: "2026-09-15T00:20:00+08:00",
  readyAt: "2026-09-15T00:25:00+08:00",
  date: "2026-09-15",
  creatorId: "human_1",
  creatorName: "Alice",
  agentIsMember: false,
  humanIsMember: true,
});
let root: string;
const options = () => ({
  date: "2026-09-15",
  memoryRoot: root,
  concurrency: 1,
});
const argv = (captureId = "capture_1") => [
  "run",
  "--date",
  "2026-09-15",
  "--memory-root",
  root,
  "--memory-subject-key",
  "agent_1",
  "--recording-id",
  captureId,
];

function recordingTarget(current: RecordingCandidate) {
  return {
    tenantId: subject.tenantId,
    memorySubjectKey: subject.memorySubjectKey,
    date: current.date,
    roomId: current.roomId,
    recordingId: current.captureId,
    version: recordingSourceVersion(current),
    messageId: current.documentVersionId,
    messageCreatedAt: current.readyAt,
    lastActivityAt: current.readyAt,
    recording: { subject, candidate: current },
  };
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "memory-recording-"));
  mocks.subjects.mockResolvedValue([subject]);
  mocks.recordings.mockResolvedValue([candidate()]);
  mocks.daily.mockReset();
  mocks.tracking.mockReset().mockResolvedValue(undefined);
  vi.stubEnv("TEAMHUB_BASE_URL", "http://teamhub.test");
  vi.stubEnv("LINGER_SECRET_SEED", "test-seed-0123456789abcdef0123456789");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(transcript)),
  );
  mocks.model.mockReset();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

describe("independent Recording Wiki sources", () => {
  it("updates the same Capture file when its formal transcript version changes", async () => {
    await runWikiSessionSources(argv());
    const text = `${transcript}\n[00:01:00] Updated evidence.`;
    mocks.recordings.mockResolvedValue([
      { ...candidate("capture_1", text), documentVersionId: "version_revised" },
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(text)),
    );
    await runWikiSessionSources(argv());
    const staged = await fs.readFile(
      path.join(
        root,
        "agent_1/memory-state/evidence/2026-09-15/sessions/recordings/capture_1.md",
      ),
      "utf8",
    );
    expect(staged).toContain("Updated evidence.");
    expect(staged).toContain('represented_human_actor_id: "human_1"');
    expect(staged).toContain("attribution_basis: unknown_transcript_speakers");
    // The collector's synthetic transcript message belongs to the uploader;
    // it must never become speaker-author metadata in the raw transcript.
    expect(staged).not.toContain("Message metadata:");
    expect(staged).not.toContain("author_actor_id");
    expect(mocks.model).not.toHaveBeenCalled();
    const sources = await listRawSourcesForAgent(
      agentWorkspaceRoot(root, "agent_1"),
      "agent_1",
    );
    expect(sources).toHaveLength(1);
    expect(sources[0]!.sourceUri).toBe(
      "teamhub://documents/document_capture_1/versions/version_revised",
    );
    expect(
      await readRawSource(agentWorkspaceRoot(root, "agent_1"), sources[0]!),
    ).toBe(text);
  });
  it("keeps the previous collection readable until its replacement is complete", async () => {
    await runWikiSessionSources(argv());
    mocks.recordings.mockResolvedValue([
      { ...candidate(), privateContext: "Question B" },
    ]);
    const rename = fs.rename.bind(fs);
    let observed = false;
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (path.basename(String(to)) === "collection.json") {
        const before = await fs.readFile(to, "utf8");
        const after = await fs.readFile(from, "utf8");
        expect(JSON.parse(before).rooms).toHaveLength(1);
        expect(before).not.toContain("Question B");
        expect(JSON.parse(after).rooms).toHaveLength(1);
        expect(after).toContain("Question B");
        observed = true;
      }
      return rename(from, to);
    });
    await runWikiSessionSources(argv());
    expect(observed).toBe(true);
  });

  it("commits a complete personal summary before extracting Tracking Items and skips unchanged evidence", async () => {
    const recording = { ...candidate(), title: "Budget", outputLanguage: "en" };
    mocks.recordings.mockResolvedValue([recording]);
    const input = {
      date: recording.date,
      memorySubjectKey: "agent_1",
      roomId: recording.roomId,
      recordingId: recording.captureId,
    };
    const generate = vi.fn(async () => {
      expect(mocks.tracking).not.toHaveBeenCalled();
      expect(await readSessionlyCheckpoint(root, input)).toBeUndefined();
      return "Complete summary";
    });
    mocks.tracking.mockImplementationOnce(() =>
      readSessionlyCheckpoint(root, input),
    );
    await runWikiSessionSources(argv(), generate);
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Budget",
        outputLanguage: "en",
        transcript,
        transcriptDocumentVersionId: recording.documentVersionId,
      }),
    );
    await expect(mocks.tracking.mock.results[0]?.value).resolves.toMatchObject({
      summary: { markdown: "Complete summary", rawSha256: recording.sha256 },
    });
    await runWikiSessionSources(argv(), generate);
    expect(generate).toHaveBeenCalledOnce();
    expect(mocks.tracking).toHaveBeenCalledOnce();
    mocks.recordings.mockResolvedValue([
      { ...recording, title: "Updated title" },
    ]);
    await runWikiSessionSources(argv(), generate);
    expect(generate).toHaveBeenCalledOnce();
    expect(mocks.tracking).toHaveBeenCalledOnce();
    expect(
      (await readSessionlyCheckpoint(root, input))?.summary?.markdown,
    ).toBe("Complete summary");
  });

  it("leaves an interrupted summary retryable without starting extraction", async () => {
    await expect(
      runWikiSessionSources(argv(), async () => {
        throw new Error("offline");
      }),
    ).rejects.toThrow("offline");
    expect(mocks.tracking).not.toHaveBeenCalled();
    const retry = vi.fn(async () => "Complete summary");
    await runWikiSessionSources(argv(), retry);
    expect(retry).toHaveBeenCalledOnce();
  });

  it("hands each staged meeting to Tracking Items at once, from its transcript alone", async () => {
    await runWikiSessionSources(argv());
    expect(mocks.tracking).toHaveBeenCalledExactlyOnceWith(
      "agent_1",
      "2026-09-15",
      [
        {
          path: "agent_1/evidence/2026-09-15/sessions/recordings/capture_1.md",
          content: expect.stringContaining("## Authoritative Raw Evidence"),
        },
      ],
      "meeting",
    );
    // An unchanged version is not staged, so it is not handed over again.
    await runWikiSessionSources(argv());
    expect(mocks.tracking).toHaveBeenCalledOnce();

    // The receipt is committed only after the item writes succeed.
    const stagedPath =
      "agent_1/evidence/2026-09-15/sessions/recordings/capture_1.md";
    const stagedContent = await fs.readFile(
      memoryFilePath(
        root,
        "agent_1",
        "evidence/2026-09-15/sessions/recordings/capture_1.md",
      ),
      "utf8",
    );
    await vi.waitFor(async () => {
      await expect(
        isSessionTrackingCompleted(root, "agent_1", "2026-09-15", {
          path: stagedPath,
          content: stagedContent,
        }),
      ).resolves.toBe(true);
    });
  });

  it("leaves no tracking receipt when daytime meeting tracking fails", async () => {
    mocks.tracking.mockRejectedValueOnce(new Error("model busy"));
    await expect(runWikiSessionSources(argv())).rejects.toThrow("model busy");
    const stagedContent = await fs.readFile(
      memoryFilePath(
        root,
        "agent_1",
        "evidence/2026-09-15/sessions/recordings/capture_1.md",
      ),
      "utf8",
    );
    await expect(
      isSessionTrackingCompleted(root, "agent_1", "2026-09-15", {
        path: "agent_1/evidence/2026-09-15/sessions/recordings/capture_1.md",
        content: stagedContent,
      }),
    ).resolves.toBe(false);
    await expect(runWikiSessionSources(argv())).resolves.toEqual({
      updatedSessionCount: 0,
    });
    expect(mocks.tracking).toHaveBeenCalledTimes(2);
  });

  it("refreshes a conflicting snapshot and serializes duplicate deliveries by evidence", async () => {
    const staged = {
      memorySubjectKey: "agent_1",
      path: "agent_1/evidence/2026-09-15/sessions/recordings/capture_1.md",
      content: "One meeting",
      evidenceVersion: "version_1:hash",
    };
    mocks.tracking.mockRejectedValueOnce(new TrackingRevisionConflict());
    await Promise.all([
      followMeetingInTrackingItems(root, "2026-09-15", staged),
      followMeetingInTrackingItems(root, "2026-09-15", {
        ...staged,
        content: "Late title",
      }),
    ]);
    expect(mocks.tracking).toHaveBeenCalledTimes(2);
    await followMeetingInTrackingItems(root, "2026-09-15", {
      ...staged,
      evidenceVersion: "version_1:hash:private",
    });
    expect(mocks.tracking).toHaveBeenCalledTimes(3);
  });

  it("retries failed tracking on a durable replay without regenerating the summary or replaying a success", async () => {
    const generateMeetingSummary = vi.fn(async () => "Complete summary");
    const onMeetingReady = vi.fn();
    const wikiSync = vi.fn(async () => {
      expect(onMeetingReady).toHaveBeenCalledExactlyOnceWith(
        "agent_1",
        "capture_1",
      );
      return [];
    });
    const replay = (stageOnly = false) =>
      runMemoryTask(
        root,
        {
          task: "wiki",
          memorySubjectKey: "agent_1",
          recordingId: "capture_1",
          roomId: candidate().roomId,
          date: candidate().date,
          concurrency: 1,
          resumeDownstream: true,
          stageOnly,
        },
        {
          wiki: runWikiSessionSources,
          wikiSync,
          daily: async () => ({ processedSubjectCount: 0 }),
          weekly: async () => ({ processedSubjectCount: 0 }),
        },
        undefined,
        { generateMeetingSummary, onMeetingReady },
      );
    mocks.tracking.mockRejectedValueOnce(new Error("Computer offline"));
    await replay(true);
    expect(onMeetingReady).toHaveBeenCalledOnce();
    expect(wikiSync).not.toHaveBeenCalled();
    expect(mocks.tracking).not.toHaveBeenCalled();
    await expect(replay()).rejects.toThrow("Computer offline");
    expect(wikiSync).toHaveBeenCalledOnce();
    await replay();
    await replay();
    expect(generateMeetingSummary).toHaveBeenCalledOnce();
    expect(mocks.tracking).toHaveBeenCalledTimes(2);
    mocks.recordings.mockResolvedValue([]);
    await replay();
    expect(mocks.tracking).toHaveBeenCalledTimes(2);
  });

  it("syncs a rename during Tracking Items backoff without losing or advancing the retry", async () => {
    let current = {
      ...candidate(),
      title: "Draft",
      privateContext: "Private question",
    };
    const store = new SessionTriggerFixture();
    const generate = vi.fn(async () => "Complete summary");
    const run = vi.fn(async () => {
      mocks.recordings.mockResolvedValue([current]);
      await runWikiSessionSources(argv(), generate);
    });
    const now = new Date(current.readyAt);
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      run,
      async () => [recordingTarget(current)],
      () => now,
    );
    mocks.tracking.mockRejectedValueOnce(new Error("Computer offline"));
    await monitor.poll(now);
    await monitor.idle();
    const [pending] = [...store.pending.values()];
    expect(pending?.attempts).toBe(1);
    expect(pending?.target).not.toHaveProperty("recording");
    current = { ...current, title: "Final" };
    await monitor.poll(new Date(now.getTime() + 1000));
    await monitor.idle();
    expect(run).toHaveBeenCalledOnce();
    expect([...store.pending.values()]).toEqual([pending]);
    expect(
      (await readSessionlyCheckpoint(root, recordingTarget(current)))
        ?.recordingTitle,
    ).toBe("Final");
    await monitor.poll(new Date(now.getTime() + 60000));
    await monitor.idle();
    expect(store.pending.size).toBe(0);
    expect(generate).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
    expect(mocks.tracking).toHaveBeenCalledTimes(2);
    expect(mocks.tracking.mock.calls[1]?.[2][0].content).toContain("# Final\n");
  });

  it("creates distinct files for two Captures in one Room, and skips unchanged versions", async () => {
    for (const id of ["capture_1", "capture_2"]) {
      mocks.recordings.mockResolvedValue([candidate(id)]);
      expect(await runWikiSessionSources(argv(id))).toEqual({
        updatedSessionCount: 1,
      });
    }
    expect(mocks.daily).not.toHaveBeenCalled();
    expect(mocks.model).not.toHaveBeenCalled();
    const sources = await listRawSourcesForAgent(
      agentWorkspaceRoot(root, "agent_1"),
      "agent_1",
    );
    expect(sources).toHaveLength(2);
    expect(sources.map((source) => source.anchorPath)).toEqual(
      expect.arrayContaining([
        "memory-state/evidence/2026-09-15/sessions/recordings/capture_1.md",
        "memory-state/evidence/2026-09-15/sessions/recordings/capture_2.md",
      ]),
    );
    expect(
      await readRawSource(agentWorkspaceRoot(root, "agent_1"), sources[0]!),
    ).toBe(transcript);
    expect(await runWikiSessionSources(argv("capture_2"))).toEqual({
      updatedSessionCount: 0,
    });
    expect(mocks.model).not.toHaveBeenCalled();
  });

  it("reads exact transcript evidence without requiring a graph", async () => {
    await runWikiSessionSources(argv());
    const identity = {
      tenant_id: "tenant_1",
      agent_id: "agent_1",
      agent_actor_id: "actor_agent",
      user_artifact_owner_actor_id: "human_1",
    };
    const database = new RawDatabaseFixture();
    for (const source of await listRawSourcesForAgent(
      agentWorkspaceRoot(root, "agent_1"),
      "agent_1",
    )) {
      const content = await readRawSource(
        agentWorkspaceRoot(root, "agent_1"),
        source,
      );
      if (content !== undefined) database.put(source, content);
    }
    const result = await queryPersonalKnowledge(
      root,
      {
        ...identity,
        query: "Cobalt limit source text",
      },
      { chunkSearch: database },
    );
    const match = result.items[0];
    expect(match).toBeDefined();
    const evidence = await readPersonalKnowledgeEvidence(
      root,
      {
        ...identity,
        evidence_id: match!.evidenceId,
        section_requests: [{ section_id: match!.sections[0]!.sectionId }],
      },
      { rawSourceProvider: database },
    );
    expect(
      evidence.sections.map((value) => value.content).join("\n"),
    ).toContain("37.5");
  });

  it("retains exact version-linked Raw after the recording leaves the Session graph window", async () => {
    await runWikiSessionSources(argv());
    const project = memoryFilePath(
      root,
      "agent_1",
      "knowledge/projects/cobalt.md",
    );
    await fs.mkdir(path.dirname(project), { recursive: true });
    await fs.writeFile(
      project,
      "---\ntype: Project Memory\ntitle: Cobalt\nproject_name: Cobalt\nproject_slug: cobalt\nmemory_subject_key: agent_1\nsources:\n  - resource: teamhub://documents/document_capture_1/versions/version_capture_1\n---\n# Cobalt\n\n## Project Summary\n\nActive project.\n",
    );
    await expect(
      fs.access(path.join(root, "agent_1/memory/subject-graph.json")),
    ).rejects.toThrow();
  });

  it("rejects unreadable or corrupt transcript versions without advancing checkpoint", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("bad")),
    );
    await expect(
      collectRecordingSession(options(), subject, candidate()),
    ).rejects.toThrow("integrity");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 403 })),
    );
    await expect(
      collectRecordingSession(options(), subject, candidate()),
    ).rejects.toThrow("403");
    expect(mocks.model).not.toHaveBeenCalled();
  });

  it("never treats authorization Room members as recording evidence", () => {
    expect(() =>
      recordingCollection(
        options(),
        subject,
        { ...candidate(), tenantId: "other" },
        transcript,
      ),
    ).toThrow("scope");
    expect(() =>
      recordingCollection(
        options(),
        subject,
        { ...candidate(), agentIsMember: false, humanIsMember: false },
        transcript,
      ),
    ).toThrow("scope");
    const value = recordingCollection(
      options(),
      subject,
      candidate(),
      transcript,
    );
    expect(value.recording?.captureId).toBe("capture_1");
    expect(value.rooms[0]!.messages).toHaveLength(1);
  });

  it("consumes and versions the effective owner transcript after continuations or retranscriptions", async () => {
    const baseCandidate = candidate();
    const updatedCandidate = {
      ...baseCandidate,
      effectiveTranscriptVersion: "r2-rt1-seg1-t1700000000000",
    };

    const baseVer = recordingSourceVersion(baseCandidate);
    const updatedVer = recordingSourceVersion(updatedCandidate);
    expect(updatedVer).not.toBe(baseVer);
    expect(
      sourceVersionCoversTranscript(
        updatedVer,
        baseCandidate.documentVersionId,
        baseCandidate.sha256,
      ),
    ).toBe(true);

    const effectiveMarkdown =
      "# Meeting Transcript\n\n[00:00:01 - 00:00:10] Alice: Retranscribed opening.\n\n--- Resumed Capture Segment 1 ---\n[00:01:05 - 00:01:15] Bob: Continuation decision.\n";
    const effectiveBytes = new TextEncoder().encode(effectiveMarkdown);
    const effectiveSha = createHash("sha256")
      .update(effectiveBytes)
      .digest("hex");

    const requestedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        requestedUrls.push(url);
        return new Response(effectiveBytes, {
          status: 200,
          headers: { "X-Content-SHA256": effectiveSha },
        });
      }),
    );

    const collected = await collectRecordingSession(
      options(),
      subject,
      updatedCandidate,
    );
    expect(collected).toBeDefined();
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain(
      `/v0/memory/fetch_session/tenants/${subject.tenantId}/captures/${updatedCandidate.captureId}/transcript?owner_actor_id=${subject.representedHumanActorId}`,
    );
    expect(collected?.recording?.sourceVersion).toBe(updatedVer);
    expect(collected?.rooms[0]?.messages[0]?.body).toContain(
      "Retranscribed opening.",
    );
    expect(collected?.rooms[0]?.messages[0]?.body).toContain(
      "Continuation decision.",
    );
  });
});
