import { sha256Hex } from "@linger/service-kit/node";
import type { GenerateMeetingSummary } from "../meeting-summary.js";
import { readIndexedWiki } from "./wiki-index.js";
import path from "node:path";
import { applyMemoryUpdate, validateMemoryUpdate } from "./apply.js";
import { collectDaily, loadAnotherMeSubjects } from "./collector.js";
import { concurrencyLimit, createSubjectLane } from "./concurrency.js";
import { assertDateString, localTimeZone } from "./date.js";
import { memoryDatabaseConfigured } from "./database.js";
import { withDirectoryLock } from "./filesystem-lock.js";
import {
  collectionJsonOptions,
  ensureSafeMemoryDirectory,
  markMemoryChanged,
  readRecoverableJsonFile,
  readSafeTextFile,
  writeAtomicJsonFile,
  writeAtomicTextFile,
} from "./fs-utils.js";
import { runValidatedMemoryModelUpdate } from "./llm.js";
import {
  parseOptions,
  sessionlyUpdateDir,
  weeklyUpdateDir,
  type CliOptions,
} from "./options.js";
import { logicalMemoryPath, memoryFilePath } from "./paths.js";
import { weeklyLlmOutputPath, writeWeeklyPrompt } from "./prompt.js";
import { queryMeetingSummaryActivity } from "./ready-meetings.js";
import {
  collectRecordingSession,
  getTransientCustomVocabulary,
  getTransientOwnerMemo,
  loadRecordingCandidates,
  recordingSourceVersion,
  type RecordingCandidate,
} from "./recording-collector.js";
import { ensureMemoryScaffold } from "./scaffold.js";
import {
  sessionSourceText,
  storeSessionSource,
} from "./search/source-store.js";
import {
  collectionSessionPath,
  recordingTitle,
  sessionSourceUri,
  readSessionWikiPathsForDate,
} from "./session-source.js";
import {
  messageCursor,
  messagesAfterCursor,
  readSessionlyCheckpoint,
  writeSessionlyCheckpoint,
} from "./sessionly-checkpoint.js";
import { memoryOutputPrefixes } from "./sync-policy.js";
import { filesystemMemoryTaskState } from "./task-state.js";
import type {
  AnotherMeSubject,
  BoundRecordingSummaryOptions,
  DailyCollection,
  ExistingMemoryFile,
  MemoryUpdateOutput,
  SessionlyCollection,
  SessionlyCheckpoint,
  WeeklyCollection,
} from "./types.js";
import { weeklySourceCatalog } from "./report-source-references.js";
import { dailyReportHasEvidence } from "./daily-report.js";
import { parseReportOutput } from "./report-render.js";
import {
  renderWeeklyReport,
  weeklyReportSchema,
  type WeeklyReportOutput,
} from "./weekly-report.js";
import { isNodeError, isRecord } from "@linger/service-kit";
import { syncWeeklyMemory } from "./user-memory-sync.js";
import { memoryLogger, writeMemoryLog } from "./run-telemetry.js";
import {
  isSessionTrackingCompleted,
  recordSessionTrackingCompleted,
} from "./tracking-checkpoint.js";
import {
  TrackingRevisionConflict,
  updateDailyTrackingItems,
} from "./tracking-items.js";

type SyncAction = "collect" | "prompt" | "run" | "apply";

export interface SessionlyRunResult {
  updatedSessionCount: number;
  deferredForQuickNotes?: boolean;
}

export interface StagedMeeting {
  memorySubjectKey: string;
  path: string;
  content: string;
  evidenceVersion?: string;
}

export interface RecordingRegenerateOverrides {
  summaryOptions?: BoundRecordingSummaryOptions;
  forceRegenerate?: boolean;
  deferredForQuickNotes?: boolean;
}

export async function runWikiSessionSources(
  argv: string[],
  generateMeetingSummary?: GenerateMeetingSummary,
  onMeeting?: (meeting: StagedMeeting) => void,
  recordingOverrides?: RecordingRegenerateOverrides,
): Promise<SessionlyRunResult> {
  const { action, options: parsedOptions } = parseSyncInvocation(argv, "run");
  if (action !== "run") {
    throw new Error("Wiki Session source collection supports only run");
  }
  const options: CliOptions = recordingOverrides
    ? {
        ...parsedOptions,
        ...(recordingOverrides.summaryOptions
          ? { summaryOptions: recordingOverrides.summaryOptions }
          : {}),
        ...(recordingOverrides.forceRegenerate
          ? { forceRegenerate: true }
          : {}),
        ...(recordingOverrides.deferredForQuickNotes
          ? { deferredForQuickNotes: true }
          : {}),
      }
    : parsedOptions;
  const subjects = await prepareAnotherMeSubjects(options);
  const meetings: StagedMeeting[] = [];
  const collected = await collectSessionlyCommand(
    options,
    subjects,
    (unchanged) => meetings.push(unchanged),
  );
  if (collected.deferredForQuickNotes) {
    return { updatedSessionCount: 0, deferredForQuickNotes: true };
  }
  const collections = collected.collections;
  for (const collection of collections) {
    const staged = await stageSessionRawForWiki(
      options,
      collection,
      generateMeetingSummary,
    );
    if (collection.recording)
      meetings.push({
        ...staged,
        evidenceVersion: collection.recording.sourceVersion,
      });
  }
  for (const meeting of meetings) {
    if (onMeeting) onMeeting(meeting);
    else
      await followMeetingInTrackingItems(
        options.memoryRoot,
        options.date,
        meeting,
      );
  }
  return { updatedSessionCount: collections.length };
}

// Overlapping recordings must reconcile against the previous write for this
// Human. Another Human's work, Wiki refreshes and summaries never wait here.
const trackingLane = createSubjectLane();

export async function followMeetingInTrackingItems(
  memoryRoot: string,
  date: string,
  staged: StagedMeeting,
): Promise<void> {
  const key = path.join(memoryRoot, staged.memorySubjectKey);
  await trackingLane(key, async () => {
    if (
      !(await isSessionTrackingCompleted(
        memoryRoot,
        staged.memorySubjectKey,
        date,
        staged,
      ))
    ) {
      const reconcile = () =>
        updateDailyTrackingItems(
          staged.memorySubjectKey,
          date,
          [{ path: staged.path, content: staged.content }],
          "meeting",
        );
      try {
        await reconcile();
      } catch (error) {
        // Re-list the Human's items and obtain new revisions. Replaying the
        // stale command would conflict again. The durable trigger owns backoff.
        if (!(error instanceof TrackingRevisionConflict)) throw error;
        writeMemoryLog("memory.meeting_tracking_conflict", {
          memory_subject_key: staged.memorySubjectKey,
          date,
          path: staged.path,
        });
        await reconcile();
      }
    }
    // A title-only change still needs the exact file hash for nightly dedup.
    await recordSessionTrackingCompleted(memoryRoot, date, staged);
  }).catch((error: unknown) => {
    writeMemoryLog(
      "memory_meeting_tracking_failed",
      {
        memory_subject_key: staged.memorySubjectKey,
        date,
        path: staged.path,
        error,
      },
      "ERROR",
    );
    throw error;
  });
}

export async function stageSessionRawForWiki(
  options: CliOptions,
  collection: SessionlyCollection,
  generateMeetingSummary?: GenerateMeetingSummary,
): Promise<{ memorySubjectKey: string; path: string; content: string }> {
  const subject = collection.subjects[0];
  const snapshot = collection.rooms[0];
  if (
    collection.subjects.length !== 1 ||
    collection.rooms.length !== 1 ||
    !subject?.representedHumanActorId ||
    !snapshot ||
    snapshot.tenantId !== subject.tenantId ||
    snapshot.memorySubjectKey !== subject.memorySubjectKey ||
    snapshot.representedHumanActorId !== subject.representedHumanActorId ||
    snapshot.messages.some((message) => message.roomId !== snapshot.roomId)
  ) {
    throw new Error("Session evidence identity does not match its subject");
  }
  const subjectKey = sessionlySubjectKey(collection);
  const room = sessionlyRoomRef(collection);
  const relativePath = collectionSessionPath(collection);
  const targetPath = memoryFilePath(
    options.memoryRoot,
    subjectKey,
    ...relativePath.split("/"),
  );
  const title = collection.recording
    ? recordingTitle(collection.recording)
    : collection.rooms[0]!.roomName;
  const transcript = sessionSourceText(collection);
  const recording = collection.recording;
  let summary: SessionlyCheckpoint["summary"];
  if (recording && generateMeetingSummary) {
    const {
      tenantId,
      agentActorId,
      representedHumanActorId,
      representedHumanDisplayName,
    } = subject;
    const checkpoint = collection.previousSession
      ? await readSessionlyCheckpoint(options.memoryRoot, {
          date: collection.date,
          memorySubjectKey: subjectKey,
          roomId: room.roomId,
          recordingId: recording.captureId,
        })
      : undefined;
    const rawSha256 = sha256Hex(transcript);
    if (
      !options.forceRegenerate &&
      checkpoint?.summary?.rawSha256 === rawSha256 &&
      checkpoint.lastMessage.messageId === recording.documentVersionId
    ) {
      summary = checkpoint.summary;
    } else {
      const previous =
        checkpoint?.summary?.markdown ??
        (collection.previousSession
          ? (
              await readIndexedWiki(tenantId, representedHumanActorId, [
                `sessions/${collection.date}/${recording.captureId}.md`,
              ])
            ).pages[0]?.content
          : undefined);
      const transientOwnerMemo = getTransientOwnerMemo(collection);
      const transientCustomVocabulary =
        getTransientCustomVocabulary(collection);
      const markdown = await generateMeetingSummary({
        generator: { tenantId, agentActorId },
        representedHumanActorId,
        representedHumanDisplayName,
        title,
        transcript,
        previous,
        date: collection.date,
        roomId: room.roomId,
        sessionId: recording.captureId,
        transcriptDocumentId: recording.documentId,
        transcriptDocumentVersionId: recording.documentVersionId,
        outputLanguage: recording.outputLanguage,
        ...(recording.summaryOutputLanguage
          ? { summaryOutputLanguage: recording.summaryOutputLanguage }
          : {}),
        ...(transientCustomVocabulary && transientCustomVocabulary.length > 0
          ? { customVocabulary: transientCustomVocabulary }
          : {}),
        ...(recording.durationLabel
          ? { durationLabel: recording.durationLabel }
          : {}),
        ...(recording.attendees && recording.attendees.length > 0
          ? { attendees: recording.attendees }
          : {}),
        ...(transientOwnerMemo
          ? { ownerMemoMarkdown: transientOwnerMemo }
          : {}),
        ...(recording.summaryTemplateId
          ? { summaryTemplateId: recording.summaryTemplateId }
          : {}),
        ...(recording.summaryTemplateName
          ? { summaryTemplateName: recording.summaryTemplateName }
          : {}),
        ...(recording.summaryTemplateSections
          ? { summaryTemplateSections: recording.summaryTemplateSections }
          : {}),
        ...(recording.summaryTemplatePromptInstructions
          ? {
              summaryTemplatePromptInstructions:
                recording.summaryTemplatePromptInstructions,
            }
          : {}),
        ...(recording.summaryTemplateAllowedVariables
          ? {
              summaryTemplateAllowedVariables:
                recording.summaryTemplateAllowedVariables,
            }
          : {}),
        ...(recording.summaryLengthMode
          ? { summaryLengthMode: recording.summaryLengthMode }
          : {}),
        ...(recording.autoFormatInstructions
          ? { autoFormatInstructions: recording.autoFormatInstructions }
          : {}),
        ...(recording.autoFormatVariables
          ? { autoFormatVariables: recording.autoFormatVariables }
          : {}),
      });
      summary = { markdown, rawSha256 };
    }
  }
  const content = `---\ntype: Session Evidence\ntitle: ${JSON.stringify(title)}\ndate: ${collection.date}\nsource_kind: ${collection.recording ? "meeting" : "room"}\nsession_identity:\n  represented_human_actor_id: ${JSON.stringify(subject.representedHumanActorId)}\n  represented_human_display_name: ${JSON.stringify(subject.representedHumanDisplayName)}\n  attribution_basis: ${collection.recording ? "unknown_transcript_speakers" : "message_author_actor_id"}\n  attachment_attribution_basis: unknown_transcript_speakers\nsources:\n  - resource: ${sessionSourceUri(collection)}\n---\n\n# ${title.replace(/[\r\n]/gu, " ")}\n\n## Authoritative Raw Evidence\n\n${transcript.trimEnd()}\n`;
  await writeAtomicTextFile(targetPath, content, {
    rootDir: options.memoryRoot,
  });
  await markMemoryChanged(options.memoryRoot, subjectKey);
  await storeSessionSource(options.memoryRoot, collection);
  await filesystemMemoryTaskState.markWikiPending(
    options.memoryRoot,
    options.date,
    subjectKey,
  );
  await writeSessionlyCheckpoint(options.memoryRoot, {
    date: options.date,
    memorySubjectKey: subjectKey,
    roomId: room.roomId,
    lastMessage: collection.sourceCursor.after,
    summary,
    ...(collection.recording
      ? {
          recordingId: collection.recording.captureId,
          recordingTitle: title,
          sourceVersion:
            collection.recording.sourceVersion ??
            recordingSourceVersion(collection.recording),
        }
      : {}),
  });
  if (recording && summary) {
    writeMemoryLog("memory.meeting_summary_ready", {
      capture_id: recording.captureId,
      memory_subject_key: subjectKey,
      transcript_version: recording.documentVersionId,
    });
  }
  return {
    memorySubjectKey: subjectKey,
    path: `${subjectKey}/${relativePath}`,
    content,
  };
}

export async function runWeeklyCli(
  argv: string[],
): Promise<{ processedSubjectCount: number }> {
  const { action, options } = parseSyncInvocation(argv, "run");
  const subjects = await prepareAnotherMeSubjects(options);
  const weekStart = resolveWeekStart(options);
  const weekOptions = { ...options, weekStart };
  let processedSubjectCount = 0;
  await mapWithConcurrency(subjects, options.concurrency, async (subject) => {
    const memorySubjectKey = subject.memorySubjectKey;
    const subjectOptions = { ...weekOptions, memorySubjectKey };
    const collection =
      action === "run" || action === "collect"
        ? await collectWeeklyCommand(subjectOptions, memorySubjectKey)
        : await ensureWeeklyCollection(subjectOptions, memorySubjectKey);
    // Missing upstream reports are pending work, not evidence of an empty week.
    const dailyPaths = new Set(
      collection.existingMemoryFiles.map((file) => file.path),
    );
    for (let offset = 0; offset < 7; offset++) {
      const date = addDays(weekStart, offset);
      if (
        !dailyPaths.has(`${memorySubjectKey}/timeline/daily/${date}.md`) &&
        (
          await readSessionWikiPathsForDate(
            options.memoryRoot,
            memorySubjectKey,
            date,
          )
        ).length > 0
      )
        throw new Error(
          `Daily report is not ready for ${date}; retry Weekly after Daily`,
        );
    }
    const hasEvidence = hasCurrentWeekEvidence(collection);
    if (!hasEvidence) {
      console.log(
        `No current-week evidence for ${memorySubjectKey} on ${weekStart}; Weekly unchanged.`,
      );
      return;
    }
    if (action === "collect") return;
    const outputPath = await writeWeeklyReport(
      action,
      subjectOptions,
      subject,
      collection,
    );
    if (!outputPath) return;
    processedSubjectCount += 1;
    console.log(`Applied weekly memory update: ${outputPath}`);
    await syncWeeklyMemory(options.memoryRoot, subject, {
      start: weekStart,
      end: addDays(weekStart, 6),
    });
  });
  return { processedSubjectCount };
}

/**
 * Writes one subject's Weekly for `options.weekStart` from its collected
 * Dailies and returns the model output's path; `prompt` stops after writing
 * the prompt. Benchmarks call it directly.
 */
export async function writeWeeklyReport(
  action: string,
  subjectOptions: CliOptions & { weekStart: string; memorySubjectKey: string },
  subject: AnotherMeSubject,
  collection: WeeklyCollection,
): Promise<string | undefined> {
  const { weekStart, memorySubjectKey } = subjectOptions;
  const options = subjectOptions;
  const applyOptions = {
    allowedSubjectKeys: [memorySubjectKey],
    allowedPathPrefixes: memoryOutputPrefixes("weekly", "write"),
    allowedDeletePathPrefixes: memoryOutputPrefixes("weekly", "delete"),
  };
  const prepareOutput = async (
    outputPath: string,
  ): Promise<MemoryUpdateOutput> => {
    const catalog = weeklySourceCatalog(collection);
    const report = parseReportOutput<WeeklyReportOutput>(
      await readSafeTextFile(outputPath, { rootDir: options.memoryRoot }),
      weeklyReportSchema(catalog.map(({ sourceRef }) => sourceRef)),
      "Weekly",
    );
    if (!report.source_refs.some((ref) => ref.startsWith("daily_")))
      throw new Error("Weekly requires current-week Daily evidence");
    const output: MemoryUpdateOutput = {
      schema_version: 1,
      date: weekStart,
      files: [
        {
          path: `${memorySubjectKey}/timeline/weekly/${weekStart}.md`,
          content: renderWeeklyReport(report, {
            reportLanguage: subject.reportLanguage,
            weekStart,
            memorySubjectKey,
            hasPreviousWeekly: collection.existingMemoryFiles.some(({ path }) =>
              path.includes("/timeline/weekly/"),
            ),
            catalog,
            now: new Date(),
          }),
          source_refs: report.source_refs,
        },
      ],
      deleted_paths: [],
      memory_log_entries: [],
    };
    await validateMemoryUpdate(options.memoryRoot, output, applyOptions);
    return output;
  };
  let outputPath = weeklyLlmOutputPath(subjectOptions, memorySubjectKey);
  if (action !== "apply") {
    const artifacts = await writeWeeklyPrompt(
      subjectOptions,
      collection,
      subject,
    );
    if (action === "prompt") return undefined;
    outputPath = await runValidatedMemoryModelUpdate(
      {
        tenantId: subject.tenantId,
        ownerActorId: subject.representedHumanActorId,
      },
      artifacts,
      async (candidatePath) => {
        await prepareOutput(candidatePath);
      },
      { prompt: artifacts.split },
    );
  }
  await applyMemoryUpdate(
    options.memoryRoot,
    await prepareOutput(outputPath),
    applyOptions,
  );
  return outputPath;
}

export function hasCurrentWeekEvidence(collection: WeeklyCollection): boolean {
  return collection.existingMemoryFiles.some(
    (file) =>
      file.path.includes("/timeline/daily/") &&
      dailyReportHasEvidence(file.content),
  );
}

async function collectSessionlyCommand(
  options: CliOptions,
  subjects: readonly AnotherMeSubject[],
  onMeeting: (meeting: StagedMeeting) => void,
): Promise<{
  collections: SessionlyCollection[];
  deferredForQuickNotes?: boolean;
}> {
  if (options.recordingId) {
    const collections: SessionlyCollection[] = [];
    let matchedCandidates = 0;
    for (const subject of subjects) {
      const candidates = await loadRecordingCandidates(
        subject,
        new Date(0).toISOString(),
        options.recordingId,
      );
      matchedCandidates += candidates.length;
      for (const candidate of candidates) {
        if (options.roomId && candidate.roomId !== options.roomId)
          throw new Error("Recording does not belong to the requested Room");
        if (candidate.date !== options.date)
          throw new Error(
            "Recording business date does not match the requested Session",
          );
        const effectiveCandidate = options.summaryOptions
          ? applyBoundSummaryOptions(candidate, options.summaryOptions)
          : candidate;
        const collection = await collectRecordingSession(
          options,
          subject,
          effectiveCandidate,
          (file) =>
            onMeeting({
              ...file,
              memorySubjectKey: subject.memorySubjectKey,
              evidenceVersion: recordingSourceVersion(effectiveCandidate),
            }),
        );
        if (collection) {
          await writeAtomicJsonFile(
            sessionlyCollectionPath(options, collection),
            collection,
            collectionJsonOptions(options.memoryRoot),
          );
          collections.push(collection);
        }
      }
    }
    if (matchedCandidates === 0) {
      if (options.deferredForQuickNotes) {
        return { collections: [], deferredForQuickNotes: true };
      }
      if (memoryDatabaseConfigured()) {
        for (const subject of subjects) {
          const [activity] = await queryMeetingSummaryActivity(
            subject.agentManagementId,
            [{ captureId: options.recordingId, targetKey: "" }],
          );
          if (activity?.eligible_recording && !activity.ready_for_trigger) {
            return { collections: [], deferredForQuickNotes: true };
          }
        }
      }
    }
    return { collections };
  }
  const dayCollection = await collectDaily(
    { ...options, includeExistingMemoryFiles: false },
    subjects,
  );
  const collections = await toSessionlyCollections(dayCollection, options);
  for (const collection of collections) {
    await writeAtomicJsonFile(
      sessionlyCollectionPath(options, collection),
      collection,
      collectionJsonOptions(options.memoryRoot),
    );
  }
  return { collections };
}

function applyBoundSummaryOptions(
  candidate: RecordingCandidate,
  bound: BoundRecordingSummaryOptions,
): RecordingCandidate {
  // Replace all template/length fields atomically so stale DB values from a
  // prior custom template never bleed into a built-in or reset regeneration.
  const next: RecordingCandidate = { ...candidate };
  delete next.summaryTemplateId;
  delete next.summaryLengthMode;
  delete next.summaryTemplateName;
  delete next.summaryTemplateSections;
  delete next.summaryTemplatePromptInstructions;
  delete next.summaryTemplateAllowedVariables;
  if (bound.templateId) next.summaryTemplateId = bound.templateId;
  if (bound.lengthMode) next.summaryLengthMode = bound.lengthMode;
  if (bound.templateNameEn) next.summaryTemplateName = bound.templateNameEn;
  if (bound.templateSections && bound.templateSections.length > 0) {
    next.summaryTemplateSections = bound.templateSections;
  }
  if (bound.templatePromptInstructions) {
    next.summaryTemplatePromptInstructions = bound.templatePromptInstructions;
  }
  if (
    bound.templateAllowedVariables &&
    bound.templateAllowedVariables.length > 0
  ) {
    next.summaryTemplateAllowedVariables = bound.templateAllowedVariables;
  }
  return next;
}

async function collectWeeklyUnlocked(
  options: CliOptions & { weekStart: string },
  memorySubjectKey: string,
): Promise<WeeklyCollection> {
  const collection = await collectWeekly(options, memorySubjectKey);
  const collectionPath = weeklyCollectionPath(options, memorySubjectKey);
  await writeAtomicJsonFile(
    collectionPath,
    collection,
    collectionJsonOptions(options.memoryRoot),
  );
  return collection;
}

export async function collectWeeklyCommand(
  options: CliOptions & { weekStart: string },
  memorySubjectKey: string,
): Promise<WeeklyCollection> {
  const collectionPath = weeklyCollectionPath(options, memorySubjectKey);
  const collectionDir = await ensureSafeMemoryDirectory(
    options.memoryRoot,
    path.dirname(collectionPath),
  );
  return withDirectoryLock(collectionDir, () =>
    collectWeeklyUnlocked(options, memorySubjectKey),
  );
}

function allowedWeeklyEvidencePaths(
  memorySubjectKey: string,
  weekStart: string,
): Set<string> {
  const allowed = new Set<string>();
  for (let offset = 0; offset < 7; offset += 1) {
    allowed.add(
      `${memorySubjectKey}/timeline/daily/${addDays(weekStart, offset)}.md`,
    );
  }
  allowed.add(
    `${memorySubjectKey}/timeline/weekly/${addDays(weekStart, -7)}.md`,
  );
  return allowed;
}

function isValidWeeklyCollection(
  value: unknown,
  memorySubjectKey: string,
  weekStart: string,
): value is WeeklyCollection {
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    value.weekStart !== weekStart ||
    value.weekEnd !== addDays(weekStart, 6) ||
    typeof value.timeZone !== "string" ||
    typeof value.generatedAt !== "string" ||
    !isRecord(value.source) ||
    typeof value.source.memoryRoot !== "string" ||
    value.memorySubjectKey !== memorySubjectKey ||
    !Array.isArray(value.existingMemoryFiles)
  ) {
    return false;
  }
  const allowedPaths = allowedWeeklyEvidencePaths(memorySubjectKey, weekStart);
  const seenPaths = new Set<string>();
  for (const entry of value.existingMemoryFiles) {
    if (
      !isRecord(entry) ||
      typeof entry.path !== "string" ||
      typeof entry.content !== "string" ||
      !allowedPaths.has(entry.path) ||
      seenPaths.has(entry.path)
    ) {
      return false;
    }
    seenPaths.add(entry.path);
  }
  return true;
}

export async function ensureWeeklyCollection(
  options: CliOptions & { weekStart: string },
  memorySubjectKey: string,
): Promise<WeeklyCollection> {
  const collectionPath = weeklyCollectionPath(options, memorySubjectKey);
  const validate = (raw: unknown): WeeklyCollection | undefined =>
    isValidWeeklyCollection(raw, memorySubjectKey, options.weekStart)
      ? raw
      : undefined;
  const opts = collectionJsonOptions(options.memoryRoot);
  const initial = await readRecoverableJsonFile(collectionPath, validate, opts);
  if (initial.status === "valid") {
    return initial.value;
  }
  const collectionDir = await ensureSafeMemoryDirectory(
    options.memoryRoot,
    path.dirname(collectionPath),
  );
  return withDirectoryLock(collectionDir, async () => {
    const rechecked = await readRecoverableJsonFile(
      collectionPath,
      validate,
      opts,
    );
    if (rechecked.status === "valid") {
      return rechecked.value;
    }
    if (rechecked.status === "corrupt") {
      memoryLogger().log("warn", "memory.weekly_collection_corrupt", {
        memory_subject_key: memorySubjectKey,
        week_start: options.weekStart,
        reason: rechecked.reason,
        quarantined: rechecked.quarantinedPath !== undefined,
        ...(rechecked.quarantinedPath
          ? { quarantine_file: path.basename(rechecked.quarantinedPath) }
          : {}),
      });
    }
    return collectWeeklyUnlocked(options, memorySubjectKey);
  });
}

async function toSessionlyCollections(
  collection: DailyCollection,
  options: Pick<CliOptions, "memoryRoot" | "memorySubjectKey" | "roomId">,
): Promise<SessionlyCollection[]> {
  const subjectsByKey = new Map(
    collection.subjects.map((subject) => [subject.memorySubjectKey, subject]),
  );
  const rooms = collection.rooms.filter((room) => {
    if (
      options.memorySubjectKey &&
      room.memorySubjectKey !== options.memorySubjectKey
    ) {
      return false;
    }
    if (options.roomId && room.roomId !== options.roomId) {
      return false;
    }
    return true;
  });
  if (rooms.length === 0 && options.roomId) {
    throw new Error("No session rooms matched the supplied options");
  }
  const result = await Promise.all(
    rooms.map(async (room) => {
      const subject = subjectsByKey.get(room.memorySubjectKey);
      if (!subject) {
        throw new Error(
          `Session room has unknown subject: ${room.memorySubjectKey}`,
        );
      }
      const input = {
        date: collection.date,
        memorySubjectKey: room.memorySubjectKey,
        roomId: room.roomId,
      };
      const checkpoint = await readSessionlyCheckpoint(
        options.memoryRoot,
        input,
      );
      const previousSession = await readExistingSessionFile(
        options.memoryRoot,
        input,
      );
      const newMessages =
        checkpoint && previousSession
          ? messagesAfterCursor(room.messages, checkpoint.lastMessage)
          : room.messages;
      if (newMessages.length === 0) return undefined;
      const latestMessage = newMessages.at(-1);
      if (!latestMessage) return undefined;
      return {
        schemaVersion: 1 as const,
        date: collection.date,
        timeZone: collection.timeZone,
        generatedAt: new Date().toISOString(),
        source: collection.source,
        subjects: [subject],
        // The checkpoint controls whether generation is needed. A generation
        // always receives the complete Room history so its replacement file
        // remains a cumulative session snapshot instead of a delta summary.
        rooms: [{ ...room, messages: room.messages }],
        ...(previousSession ? { previousSession } : {}),
        sourceCursor: {
          ...(checkpoint ? { before: checkpoint.lastMessage } : {}),
          after: messageCursor(latestMessage),
        },
      } satisfies SessionlyCollection;
    }),
  );
  return result
    .filter((value): value is SessionlyCollection => value !== undefined)
    .sort((left, right) =>
      sessionlySortKey(left).localeCompare(sessionlySortKey(right)),
    );
}

async function readExistingSessionFile(
  memoryRoot: string,
  input: { date: string; memorySubjectKey: string; roomId: string },
): Promise<ExistingMemoryFile | undefined> {
  const filePath = memoryFilePath(
    memoryRoot,
    input.memorySubjectKey,
    "evidence",
    input.date,
    "sessions",
    `${input.roomId}.md`,
  );
  try {
    return {
      path: logicalMemoryPath(memoryRoot, input.memorySubjectKey, filePath),
      content: await readSafeTextFile(filePath, { rootDir: memoryRoot }),
    };
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return undefined;
    throw error;
  }
}

export async function collectWeekly(
  options: CliOptions & { weekStart: string },
  memorySubjectKey: string,
): Promise<WeeklyCollection> {
  return {
    schemaVersion: 1,
    weekStart: options.weekStart,
    weekEnd: addDays(options.weekStart, 6),
    timeZone: localTimeZone(),
    generatedAt: new Date().toISOString(),
    source: {
      memoryRoot: options.memoryRoot,
    },
    memorySubjectKey,
    existingMemoryFiles: await loadWeeklyMemoryFiles(
      options.memoryRoot,
      memorySubjectKey,
      options.weekStart,
    ),
  };
}

async function prepareAnotherMeSubjects(
  options: Pick<CliOptions, "memoryRoot" | "memorySubjectKey">,
): Promise<AnotherMeSubject[]> {
  const subjects = (await loadAnotherMeSubjects()).filter(
    (subject) =>
      !options.memorySubjectKey ||
      subject.memorySubjectKey === options.memorySubjectKey,
  );
  if (subjects.length === 0) {
    throw new Error(
      "No AnotherMe memory subjects matched the supplied options",
    );
  }
  await ensureMemoryScaffold(options.memoryRoot, subjects);
  return subjects;
}

export async function loadWeeklyMemoryFiles(
  memoryRoot: string,
  memorySubjectKey: string,
  weekStart: string,
): Promise<ExistingMemoryFile[]> {
  const result: ExistingMemoryFile[] = [];
  const weekDates = new Set(
    Array.from({ length: 7 }, (_, index) => addDays(weekStart, index)),
  );
  const previousWeekStart = addDays(weekStart, -7);
  const append = async (filePath: string, content: string) => {
    result.push({
      path: logicalMemoryPath(memoryRoot, memorySubjectKey, filePath),
      content,
    });
  };

  const read = (filePath: string) =>
    readSafeTextFile(filePath, { rootDir: memoryRoot });
  const dailyRoot = memoryFilePath(
    memoryRoot,
    memorySubjectKey,
    "timeline",
    "daily",
  );
  for (const date of weekDates) {
    const filePath = path.join(dailyRoot, `${date}.md`);
    try {
      await append(filePath, await read(filePath));
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) throw error;
    }
  }
  const previousDynamicPath = memoryFilePath(
    memoryRoot,
    memorySubjectKey,
    "timeline",
    "weekly",
    `${previousWeekStart}.md`,
  );
  try {
    await append(previousDynamicPath, await read(previousDynamicPath));
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) throw error;
  }

  const totalBytes = result.reduce(
    (sum, file) => sum + Buffer.byteLength(file.content),
    0,
  );
  if (totalBytes > 700_000) {
    throw new Error(
      `Weekly input exceeds the 700000-byte bounded collection: ${totalBytes}`,
    );
  }
  return result.sort((left, right) => left.path.localeCompare(right.path));
}

function parseSyncInvocation(
  argv: string[],
  defaultAction: SyncAction,
): { action: SyncAction; options: CliOptions } {
  const [first = defaultAction, separatorOrFirstOption, ...rest] = argv;
  const action = isSyncAction(first) ? first : defaultAction;
  const rawArgs = isSyncAction(first)
    ? [separatorOrFirstOption, ...rest]
    : argv;
  const args = rawArgs.filter((arg): arg is string => typeof arg === "string");
  return {
    action,
    options: parseOptions(args[0] === "--" ? args.slice(1) : args),
  };
}

function isSyncAction(value: string): value is SyncAction {
  return (
    value === "collect" ||
    value === "prompt" ||
    value === "run" ||
    value === "apply"
  );
}

function sessionlyCollectionPath(
  options: Pick<CliOptions, "date" | "memoryRoot">,
  collection: Pick<SessionlyCollection, "rooms" | "subjects" | "recording">,
): string {
  const room = sessionlyRoomRef(collection);
  return path.join(
    sessionlyUpdateDir(options, {
      memorySubjectKey: sessionlySubjectKey(collection),
      tenantId: room.tenantId,
      roomId: room.roomId,
      recordingId: collection.recording?.captureId,
    }),
    "collection.json",
  );
}

function weeklyCollectionPath(
  options: Pick<CliOptions, "memoryRoot"> & { weekStart: string },
  memorySubjectKey: string,
): string {
  return path.join(
    weeklyUpdateDir(options, memorySubjectKey),
    "collection.json",
  );
}

function resolveWeekStart(options: CliOptions): string {
  return assertDateString(options.weekStart ?? options.date);
}

function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function roomKey(tenantId: string, roomId: string): string {
  return `${tenantId}\u0000${roomId}`;
}

function sessionlyRoomRef(collection: Pick<SessionlyCollection, "rooms">): {
  tenantId: string;
  roomId: string;
} {
  const room = collection.rooms[0];
  if (room) {
    return { tenantId: room.tenantId, roomId: room.roomId };
  }
  throw new Error("Sessionly collection is missing room data");
}

function sessionlySortKey(collection: SessionlyCollection): string {
  const room = sessionlyRoomRef(collection);
  return `${sessionlySubjectKey(collection)}\u0000${roomKey(room.tenantId, room.roomId)}`;
}

function sessionlySubjectKey(
  collection: Pick<SessionlyCollection, "rooms" | "subjects">,
): string {
  const subjectKey =
    collection.rooms[0]?.memorySubjectKey ??
    collection.subjects[0]?.memorySubjectKey;
  if (!subjectKey)
    throw new Error("Sessionly collection is missing subject data");
  return subjectKey;
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const limit = concurrencyLimit(concurrency);
  const settled = await Promise.allSettled(
    values.map((value, index) => limit(() => mapper(value, index))),
  );
  const failed = settled.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failed) throw failed.reason;
  return settled.map((result) => (result as PromiseFulfilledResult<R>).value);
}
