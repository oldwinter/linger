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
import { agentWorkspaceRoot, memoryFilePath } from "../../src/memory/paths.js";
import type { RecordingCandidate } from "../../src/memory/recording-collector.js";
import {
  listRawSourcesForAgent,
  readRawSource,
} from "../../src/memory/search/source-store.js";
import {
  readSessionlyCheckpoint,
  sourceVersionCoversTranscript,
  writeSessionlyCheckpoint,
} from "../../src/memory/sessionly-checkpoint.js";
import { isSessionTrackingCompleted } from "../../src/memory/tracking-checkpoint.js";
import type { AnotherMeSubject } from "../../src/memory/types.js";
import { SessionTriggerMonitor } from "../../src/memory/session-triggers.js";
import { SessionTriggerFixture } from "./scheduler-state-fixture.js";

const mocks = {
  subjects: vi.fn(),
  recordings: vi.fn(),
  daily: vi.fn(),
  model: vi.fn(),
  tracking: vi.fn(),
};

let recordingSourceVersion: typeof import("../../src/memory/recording-collector.js").recordingSourceVersion;
let renderRecordingPrivateContext: typeof import("../../src/memory/recording-collector.js").renderRecordingPrivateContext;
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
  ({ recordingSourceVersion, renderRecordingPrivateContext } =
    await import("../../src/memory/recording-collector.js"));
  ({ runWikiSessionSources } =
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
  root = await fs.mkdtemp(path.join(os.tmpdir(), "memory-recording-private-"));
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

describe("recorder's private questions and requests", () => {
  const rows = {
    recordingStartOffsetMs: 60_000,
    questions: [
      {
        kind: "answer",
        task_sent: false,
        question: "What was the budget?",
        answer: "37.5k USD",
        answered: true,
        cutoff_offset_ms: 180_000,
      },
      {
        kind: "answer",
        task_sent: false,
        question: "Who owns QA?",
        answer: "",
        answered: false,
        cutoff_offset_ms: 240_000,
      },
      {
        kind: "task",
        task_sent: true,
        question: "Draft the launch\nemail to Lena",
        answer: "",
        answered: true,
        cutoff_offset_ms: 300_000,
      },
      {
        kind: "task",
        task_sent: false,
        question: "Remind me about QA",
        answer: "",
        answered: true,
        cutoff_offset_ms: 310_000,
      },
    ],
  };

  it("renders labeled sections on recording time", () => {
    expect(renderRecordingPrivateContext(rows)).toBe(
      [
        "## Questions asked during the meeting",
        "",
        "- Q: What was the budget?",
        "  A: 37.5k USD (based on the recording up to 02:00)",
        "- Q: Who owns QA?",
        "  A (not answered): None. (based on the recording up to 03:00)",
        "",
        "## Requests the recorder gave Another Me during the meeting",
        "",
        "- [04:00] Draft the launch email to Lena (sent to Another Me)",
        "- [04:10] Remind me about QA (not sent)",
        "",
      ].join("\n"),
    );
  });

  it("omits empty sections and returns nothing without private data", () => {
    const onlyRequests = renderRecordingPrivateContext({
      ...rows,
      questions: rows.questions.filter((item) => item.kind === "task"),
    });
    expect(onlyRequests).toContain("## Requests the recorder gave Another Me");
    expect(onlyRequests).not.toContain("## Questions");
    expect(
      renderRecordingPrivateContext({
        recordingStartOffsetMs: 0,
        questions: [],
      }),
    ).toBeUndefined();
  });

  it("changes the source version only when the rendered private context changes", () => {
    const base = candidate();
    const plain = recordingSourceVersion(base);
    expect(plain).toBe(`${base.documentVersionId}:${base.sha256}`);
    const withPrivate = recordingSourceVersion({
      ...base,
      privateContext: renderRecordingPrivateContext(rows),
    });
    expect(withPrivate).toBe(
      recordingSourceVersion({
        ...base,
        privateContext: renderRecordingPrivateContext(structuredClone(rows)),
      }),
    );
    expect(withPrivate).not.toBe(plain);
    for (const changed of [
      {
        ...rows,
        questions: rows.questions.map((item, index) =>
          index === 3 ? { ...item, task_sent: true } : item,
        ),
      },
      { ...rows, questions: rows.questions.slice(1) },
    ])
      expect(
        recordingSourceVersion({
          ...base,
          privateContext: renderRecordingPrivateContext(changed),
        }),
      ).not.toBe(withPrivate);
    expect(
      sourceVersionCoversTranscript(
        withPrivate,
        base.documentVersionId,
        base.sha256,
      ),
    ).toBe(true);
    expect(
      sourceVersionCoversTranscript(plain, base.documentVersionId, base.sha256),
    ).toBe(true);
    expect(
      sourceVersionCoversTranscript(withPrivate, "version_other", base.sha256),
    ).toBe(false);
  });

  it("stages the private sections after the transcript in Session Evidence and Raw, and re-stages on change", async () => {
    const privateContext = renderRecordingPrivateContext(rows)!;
    mocks.recordings.mockResolvedValue([{ ...candidate(), privateContext }]);
    const wikiArgv = argv();
    await runWikiSessionSources(wikiArgv);
    const evidence = await fs.readFile(
      memoryFilePath(
        root,
        "agent_1",
        "evidence/2026-09-15/sessions/recordings/capture_1.md",
      ),
      "utf8",
    );
    expect(evidence).toContain(
      "resource: teamhub://documents/document_capture_1/versions/version_capture_1",
    );
    expect(evidence.indexOf("The Cobalt limit")).toBeLessThan(
      evidence.indexOf("## Questions asked during the meeting"),
    );
    const [source] = await listRawSourcesForAgent(
      agentWorkspaceRoot(root, "agent_1"),
      "agent_1",
    );
    expect(
      await readRawSource(agentWorkspaceRoot(root, "agent_1"), source!),
    ).toBe(`${transcript.trimEnd()}\n\n${privateContext}`);
    const checkpoint = await readSessionlyCheckpoint(root, {
      date: "2026-09-15",
      memorySubjectKey: "agent_1",
      roomId: "room_1",
      recordingId: "capture_1",
    });
    expect(checkpoint?.sourceVersion).toBe(
      recordingSourceVersion({ ...candidate(), privateContext }),
    );
    const fetchCalls = vi.mocked(fetch).mock.calls.length;
    await runWikiSessionSources(wikiArgv);
    expect(vi.mocked(fetch).mock.calls.length).toBe(fetchCalls);
    const updated = renderRecordingPrivateContext({ ...rows, questions: [] })!;
    mocks.recordings.mockResolvedValue([
      { ...candidate(), privateContext: updated },
    ]);
    await runWikiSessionSources(wikiArgv);
    expect(vi.mocked(fetch).mock.calls.length).toBe(fetchCalls + 1);
    const [restaged] = await listRawSourcesForAgent(
      agentWorkspaceRoot(root, "agent_1"),
      "agent_1",
    );
    expect(
      await readRawSource(agentWorkspaceRoot(root, "agent_1"), restaged!),
    ).not.toContain("## Questions asked during the meeting");
  });

  it("keeps the nightly tracking receipt on the committed evidence when a rename fails", async () => {
    const original = { ...candidate(), title: "Original" };
    mocks.recordings.mockResolvedValue([original]);
    await runWikiSessionSources(argv());
    const relative = "evidence/2026-09-15/sessions/recordings/capture_1.md";
    const evidence = memoryFilePath(root, "agent_1", relative);
    const before = await fs.readFile(evidence, "utf8");
    const tracked = async () =>
      isSessionTrackingCompleted(root, "agent_1", original.date, {
        path: `agent_1/${relative}`,
        content: await fs.readFile(evidence, "utf8"),
      });
    expect(await tracked()).toBe(true);
    const manifest = path.join(
      agentWorkspaceRoot(root, "agent_1"),
      "memory-state/raw/2026/09/15/recordings/capture_1/manifest.json",
    );
    const saved = await fs.readFile(manifest, "utf8");
    await fs.writeFile(
      manifest,
      JSON.stringify({ ...JSON.parse(saved), anchorHash: "0".repeat(64) }),
    );
    mocks.recordings.mockResolvedValue([{ ...original, title: "Final" }]);
    await expect(runWikiSessionSources(argv())).rejects.toThrow(
      "Recording source changed during title sync",
    );
    expect(await fs.readFile(evidence, "utf8")).toBe(before);
    expect(await tracked()).toBe(true);

    await fs.writeFile(manifest, saved);
    const receipt = memoryFilePath(
      root,
      "agent_1",
      "evidence/2026-09-15/sessions/.tracking/recordings/capture_1.json",
    );
    const checkpoint = (await readSessionlyCheckpoint(
      root,
      recordingTarget(original),
    ))!;
    const oldReceipt = JSON.parse(await fs.readFile(receipt, "utf8"));
    await runWikiSessionSources(argv());
    expect(await tracked()).toBe(true);
    // Restart between the evidence write and the receipt/checkpoint writes.
    delete oldReceipt.evidenceVersion;
    await fs.writeFile(receipt, JSON.stringify(oldReceipt));
    await writeSessionlyCheckpoint(root, checkpoint);
    expect(await tracked()).toBe(false);
    await runWikiSessionSources(argv());
    expect(await tracked()).toBe(true);
    expect(mocks.tracking).toHaveBeenCalledOnce();
  });

  it("recovers the first rename of an untitled legacy recording after the evidence write", async () => {
    const original = { ...candidate(), title: undefined };
    mocks.recordings.mockResolvedValue([original]);
    await runWikiSessionSources(argv());
    const relative = "evidence/2026-09-15/sessions/recordings/capture_1.md";
    const receipt = memoryFilePath(
      root,
      "agent_1",
      "evidence/2026-09-15/sessions/.tracking/recordings/capture_1.json",
    );
    const legacyReceipt = JSON.parse(await fs.readFile(receipt, "utf8"));
    delete legacyReceipt.evidenceVersion;
    await fs.writeFile(receipt, JSON.stringify(legacyReceipt));
    const saved = (await readSessionlyCheckpoint(
      root,
      recordingTarget(original),
    ))!;
    await writeSessionlyCheckpoint(root, {
      ...saved,
      recordingTitle: undefined,
    });
    const current = { ...original, title: "First real title" };
    const monitor = () =>
      new SessionTriggerMonitor(
        root,
        new SessionTriggerFixture(),
        vi.fn(),
        async () => [recordingTarget(current)],
      );
    const now = new Date(original.readyAt);
    const canonicalReceipt = path.join(
      await fs.realpath(path.dirname(receipt)),
      path.basename(receipt),
    );
    let interrupted = false;
    const rename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === receipt || to === canonicalReceipt) {
        interrupted = true;
        throw new Error("Interrupted receipt write");
      }
      return rename(from, to);
    });
    try {
      await monitor().poll(now);
    } finally {
      spy.mockRestore();
    }
    expect(interrupted).toBe(true);
    const content = await fs.readFile(
      memoryFilePath(root, "agent_1", relative),
      "utf8",
    );
    expect(content).toContain("# First real title");
    expect(
      (await readSessionlyCheckpoint(root, recordingTarget(current)))
        ?.recordingTitle,
    ).toBe("Recording capture_1");
    const restarted = monitor();
    const index = vi.fn();
    restarted.onRecordingTitleChanged = index;
    await restarted.poll(now);
    await restarted.poll(now);
    await restarted.idle();
    expect(
      await isSessionTrackingCompleted(root, "agent_1", original.date, {
        path: `agent_1/${relative}`,
        content,
      }),
    ).toBe(true);
    expect(index).toHaveBeenCalledOnce();
    expect(restarted.run).not.toHaveBeenCalled();
    expect(mocks.tracking).toHaveBeenCalledOnce();
  });

  it("retains backoff across a restart between checkpoint and pending version migration", async () => {
    const original = {
      ...candidate(),
      title: "Original",
      privateContext: "Question A",
    };
    const current = { ...original, title: "Final" };
    const target = recordingTarget(original);
    const store = new SessionTriggerFixture();
    const now = new Date(original.readyAt);
    const legacy = createHash("sha256")
      .update("Question A\0title:Original")
      .digest("hex")
      .slice(0, 16);
    const version = `${original.documentVersionId}:${original.sha256}:${legacy}`;
    const oldMonitor = new SessionTriggerMonitor(
      root,
      store,
      async () => {
        throw new Error("Offline");
      },
      async () => [{ ...target, version }],
      () => now,
    );
    await oldMonitor.poll(now);
    await oldMonitor.idle();
    const [pending] = [...store.pending.values()];
    expect(pending?.attempts).toBe(1);
    mocks.recordings.mockResolvedValue([original]);
    await runWikiSessionSources(argv(), undefined, () => {});
    const saved = (await readSessionlyCheckpoint(root, target))!;
    await writeSessionlyCheckpoint(root, {
      ...saved,
      recordingTitle: undefined,
      sourceVersion: version,
    });

    const run = vi.fn(async () => {});
    const restart = () =>
      new SessionTriggerMonitor(
        root,
        store,
        run,
        async () => [recordingTarget(current)],
        () => now,
      );
    vi.spyOn(store, "savePending").mockRejectedValueOnce(
      new Error("Interrupted"),
    );
    await expect(restart().poll(now)).rejects.toThrow("Interrupted");
    expect((await readSessionlyCheckpoint(root, target))?.sourceVersion).toBe(
      target.version,
    );
    const monitor = restart();
    await monitor.poll(now);
    await monitor.idle();
    expect(run).not.toHaveBeenCalled();
    expect([...store.pending.values()]).toEqual([
      { ...pending, target: { ...pending!.target, version: target.version } },
    ]);
    await monitor.poll(new Date(pending!.nextAttemptAt));
    await monitor.idle();
    expect(run).toHaveBeenCalledOnce();
    expect(store.pending.size).toBe(0);
  });

  it("syncs a late title to Evidence and Raw Search without staging the recording again", async () => {
    mocks.recordings.mockResolvedValue([candidate()]);
    const wikiArgv = argv();
    await runWikiSessionSources(wikiArgv);
    const [initialSource] = await listRawSourcesForAgent(
      agentWorkspaceRoot(root, "agent_1"),
      "agent_1",
    );
    expect(initialSource?.title).toBe("2026-09-15 Recording capture_1");

    const titled = { ...candidate(), title: "Cobalt launch review" };
    expect(recordingSourceVersion(titled)).toBe(
      recordingSourceVersion(candidate()),
    );
    expect(
      sourceVersionCoversTranscript(
        recordingSourceVersion(titled),
        titled.documentVersionId,
        titled.sha256,
      ),
    ).toBe(true);

    mocks.recordings.mockResolvedValue([titled]);
    expect(await runWikiSessionSources(wikiArgv)).toEqual({
      updatedSessionCount: 0,
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(mocks.tracking).toHaveBeenCalledOnce();
    const evidence = await fs.readFile(
      memoryFilePath(
        root,
        "agent_1",
        "evidence/2026-09-15/sessions/recordings/capture_1.md",
      ),
      "utf8",
    );
    expect(evidence).toContain('title: "Cobalt launch review"');
    expect(evidence).toContain("# Cobalt launch review\n");
    const [updatedSource] = await listRawSourcesForAgent(
      agentWorkspaceRoot(root, "agent_1"),
      "agent_1",
    );
    expect(updatedSource?.title).toBe("2026-09-15 Cobalt launch review");
    expect(updatedSource?.contentHash).toBe(initialSource!.contentHash);
    expect(
      await readRawSource(agentWorkspaceRoot(root, "agent_1"), updatedSource!),
    ).toBe(transcript);
    expect(
      await isSessionTrackingCompleted(root, "agent_1", titled.date, {
        path: "agent_1/evidence/2026-09-15/sessions/recordings/capture_1.md",
        content: evidence,
      }),
    ).toBe(true);
  });

  it("migrates a title-bearing checkpoint and syncs renames without scheduling Wiki or Tracking Items", async () => {
    const original = {
      ...candidate(),
      title: "Original",
      privateContext: "Question A",
    };
    const input = {
      date: original.date,
      memorySubjectKey: subject.memorySubjectKey,
      roomId: original.roomId,
      recordingId: original.captureId,
    };
    mocks.recordings.mockResolvedValue([original]);
    const generate = vi.fn(async () => "Saved meeting summary");
    await runWikiSessionSources(argv(), generate);
    const saved = (await readSessionlyCheckpoint(root, input))!;
    const legacy = createHash("sha256")
      .update("Question A\0title:Original")
      .digest("hex")
      .slice(0, 16);
    await writeSessionlyCheckpoint(root, {
      ...saved,
      recordingTitle: undefined,
      sourceVersion: `${original.documentVersionId}:${original.sha256}:${legacy}`,
    });
    let current: RecordingCandidate = {
      ...original,
      title: "Budget $&\nReview",
    };
    const run = vi.fn(async () => {});
    const store = new SessionTriggerFixture();
    const monitor = new SessionTriggerMonitor(root, store, run, async () => [
      recordingTarget(current),
    ]);
    const index = vi.fn();
    monitor.onRecordingTitleChanged = index;
    const now = new Date(original.readyAt);
    await monitor.poll(now);
    await monitor.poll(now);
    await monitor.idle();
    expect(index).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: "2026-09-15 Budget $&\nReview",
        sourceKind: "recording_transcript",
      }),
    );
    expect(await readSessionlyCheckpoint(root, input)).toMatchObject({
      sourceVersion: recordingSourceVersion(original),
      recordingTitle: current.title,
      summary: saved.summary,
    });
    current = { ...original, title: undefined };
    await monitor.poll(now);
    await monitor.idle();
    expect((await readSessionlyCheckpoint(root, input))?.recordingTitle).toBe(
      "Recording capture_1",
    );
    expect(index).toHaveBeenCalledTimes(2);
    expect(run).not.toHaveBeenCalled();
    expect(store.pending.size).toBe(0);
    expect(fetch).toHaveBeenCalledOnce();
    expect(generate).toHaveBeenCalledOnce();
    expect(mocks.tracking).toHaveBeenCalledOnce();

    // Recreate the legacy snapshot to check an edit to both inputs at upgrade.
    mocks.recordings.mockResolvedValue([original]);
    await runWikiSessionSources(argv(), generate);
    await writeSessionlyCheckpoint(root, {
      ...saved,
      recordingTitle: undefined,
      sourceVersion: `${original.documentVersionId}:${original.sha256}:${legacy}`,
    });
    current = { ...original, title: "New", privateContext: "Question B" };
    await monitor.poll(now);
    await monitor.idle();
    expect(run).toHaveBeenCalledOnce();
  });
});
