import crypto from "node:crypto";

import { sha256Hex } from "@linger/service-kit/node";
import type postgres from "postgres";
import { memoryDatabase } from "./database.js";
import { localDate, localTimeZone } from "./date.js";
import {
  readSessionlyCheckpoint,
  sourceVersionCoversTranscript,
  writeSessionlyCheckpoint,
} from "./sessionly-checkpoint.js";
import {
  updateRecordingSourceTitle,
  type RawSource,
} from "./search/source-store.js";
import {
  isSessionTrackingCompleted,
  recordSessionTrackingCompleted,
} from "./tracking-checkpoint.js";
import {
  fetchTeamHubDocumentVersionContent,
  fetchTeamHubEffectiveMeetingTranscriptContent,
  teamHubContentAccess,
} from "./teamhub-content.js";
import {
  recordingTitle,
  SESSION_ID_PATTERN,
  sessionPath,
} from "./session-source.js";
import { memoryFilePath } from "./paths.js";
import { readSafeTextFile } from "./fs-utils.js";
import type {
  AnotherMeSubject,
  RecordingSessionSource,
  SessionlyCollection,
  SessionlyCheckpoint,
} from "./types.js";
import type { CliOptions } from "./options.js";

export const MAX_TRANSCRIPT_BYTES = 4_000_000;

/**
 * Holds owner-private meeting memos strictly in memory per SessionlyCollection
 * instance so raw memo_markdown is NEVER serialized into collection.json on disk.
 */
const transientOwnerMemos = new WeakMap<SessionlyCollection, string>();

/**
 * Holds personal vocabulary hints strictly in memory per SessionlyCollection
 * instance so raw custom_vocabulary terms are NEVER serialized into
 * collection.json on disk.
 */
const transientCustomVocabularies = new WeakMap<
  SessionlyCollection,
  readonly string[]
>();

/** Reads an in-memory owner memo attached to a SessionlyCollection, if present. */
export function getTransientOwnerMemo(
  collection: SessionlyCollection,
): string | undefined {
  return transientOwnerMemos.get(collection);
}

/** Reads in-memory personal vocabulary terms attached to a SessionlyCollection, if present. */
export function getTransientCustomVocabulary(
  collection: SessionlyCollection,
): readonly string[] | undefined {
  return transientCustomVocabularies.get(collection);
}

export interface RecordingCandidate extends RecordingSessionSource {
  tenantId: string;
  roomId: string;
  roomName: string;
  date: string;
  sizeBytes: number;
  creatorId: string;
  creatorName: string;
  agentIsMember: boolean;
  humanIsMember: boolean;
  /** Owner-private meeting memo kept strictly in memory (never written to collection.json). */
  ownerMemoMarkdown?: string;
  /** Personal vocabulary terms kept strictly in memory (never written to collection.json). */
  customVocabulary?: readonly string[];
  /**
   * Monotonic version token for the owner's effective transcript when
   * continuations, re-transcriptions, manual edits, or speaker bindings
   * supersede the original immutable transcript document.
   */
  effectiveTranscriptVersion?: string;
  /** The recorder's private questions and task requests; set only when the recorder is the represented Human. */
  privateContext?: string;
}

export interface RecordingPrivateRows {
  /** Voice session clock offset where the recording started. */
  recordingStartOffsetMs: number;
  /** `cutoff_offset_ms` is on the voice session clock. A `task` item is a
   * request the recorder asked Another Me to act on; `task_sent` says whether
   * it was handed to Another Me, whose Meta decides on the Task. */
  questions: {
    kind: string;
    task_sent: boolean;
    question: string;
    answer: string;
    answered: boolean;
    cutoff_offset_ms: number;
  }[];
}

/** Recording time as mm:ss, or h:mm:ss past an hour, like the recording window. */
export function formatRecordingTime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = String(Math.floor((total % 3600) / 60)).padStart(2, "0");
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${minutes}:${seconds}` : `${minutes}:${seconds}`;
}

const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim();

/**
 * Renders in-meeting Q&A and requests the recorder asked Another Me to act on
 * as labeled Markdown sections that follow the transcript. Empty sections are
 * omitted; returns undefined when nothing remains.
 */
export function renderRecordingPrivateContext(
  rows: RecordingPrivateRows,
): string | undefined {
  const at = (sessionOffsetMs: number) =>
    formatRecordingTime(Number(sessionOffsetMs) - rows.recordingStartOffsetMs);
  const asked = rows.questions.filter((item) => oneLine(item.question));
  const requests = asked
    .filter((item) => item.kind === "task")
    .map(
      (item) =>
        `- [${at(item.cutoff_offset_ms)}] ${oneLine(item.question)}${item.task_sent ? " (sent to Another Me)" : " (not sent)"}`,
    );
  const questions = asked
    .filter((item) => item.kind !== "task")
    .map(
      (item) =>
        `- Q: ${oneLine(item.question)}\n  A${item.answered ? "" : " (not answered)"}: ${oneLine(item.answer) || "None."} (based on the recording up to ${at(item.cutoff_offset_ms)})`,
    );
  const sections = [
    ["## Questions asked during the meeting", questions] as const,
    [
      "## Requests the recorder gave Another Me during the meeting",
      requests,
    ] as const,
  ]
    .filter(([, lines]) => lines.length > 0)
    .map(([heading, lines]) => `${heading}\n\n${lines.join("\n")}\n`);
  return sections.length ? sections.join("\n") : undefined;
}

/** A Quick Notes title is display metadata, independent of the evidence. */
export function recordingSourceVersion(
  source: Pick<
    RecordingCandidate,
    | "documentVersionId"
    | "sha256"
    | "effectiveTranscriptVersion"
    | "privateContext"
  >,
): string {
  const base = source.effectiveTranscriptVersion
    ? `${source.documentVersionId}:${source.sha256}:eff:${source.effectiveTranscriptVersion}`
    : `${source.documentVersionId}:${source.sha256}`;
  return source.privateContext
    ? `${base}:${sha256Hex(source.privateContext).slice(0, 16)}`
    : base;
}

/** Read metadata only. Transcript bytes remain behind the TeamHub workload API. */
export async function loadRecordingCandidates(
  subject: Pick<AnotherMeSubject, "agentManagementId">,
  since: string,
  captureId?: string,
): Promise<RecordingCandidate[]> {
  if (captureId && !SESSION_ID_PATTERN.test(captureId))
    throw new Error("Invalid Capture ID");
  return queryRecordingCandidates(memoryDatabase(), subject, since, captureId);
}

export async function queryRecordingCandidates(
  sql: postgres.Sql,
  subject: Pick<AnotherMeSubject, "agentManagementId">,
  since: string,
  captureId?: string,
): Promise<RecordingCandidate[]> {
  const rows = await sql<
    {
      id: string;
      tenant_id: string;
      room_id: string;
      room_name: string;
      document_id: string;
      version_id: string;
      sha256: string;
      size_bytes: number;
      started_at: Date;
      ready_at: Date;
      source_date_at: Date;
      duration_ms: number;
      creator_id: string;
      creator_name: string;
      agent_is_member: boolean;
      human_is_member: boolean;
      recording_start_offset_ms: number | string;
      private_questions: RecordingPrivateRows["questions"] | null;
      title?: string | null;
      output_language: RecordingSessionSource["outputLanguage"] | null;
      owner_memo_markdown?: string | null;
      summary_template_id?: string | null;
      summary_template_name_en?: string | null;
      summary_template_sections?:
        | RecordingSessionSource["summaryTemplateSections"]
        | null;
      summary_template_prompt_instructions?: string | null;
      summary_template_allowed_variables?: string[] | null;
      summary_length_mode?: RecordingSessionSource["summaryLengthMode"] | null;
      auto_format_instructions?: string | null;
      auto_format_variables?: string[] | null;
      summary_attendees?: string[] | null;
      custom_vocabulary?: string[] | null;
      summary_output_language?: string | null;
      transcript_revision_version?: number | string | null;
      capture_retranscribe_count?: number | string | null;
      continuation_segment_count?: number | string | null;
      effective_transcript_updated_at?: Date | string | null;
    }[]
  >`
    SELECT capture_id AS id, tenant_id, room_id, room_name, document_id,
      version_id, sha256, size_bytes, started_at, ready_at, source_date_at,
      duration_ms, creator_id, creator_name, agent_is_member, human_is_member,
      recording_start_offset_ms, private_questions, title, output_language,
      owner_memo_markdown, summary_template_id, summary_template_name_en,
      summary_template_sections, summary_template_prompt_instructions,
      summary_template_allowed_variables, summary_length_mode,
      auto_format_instructions, auto_format_variables, summary_attendees,
      custom_vocabulary, summary_output_language,
      transcript_revision_version, capture_retranscribe_count,
      continuation_segment_count, effective_transcript_updated_at
    FROM memory_source.meeting_summary_inputs
    WHERE agent_management_id = ${subject.agentManagementId}
      AND (${captureId ?? null}::text IS NULL OR capture_id = ${captureId ?? null})
      AND (${captureId ?? null}::text IS NOT NULL
        OR (auto_summarize_meetings = true OR manual_summary_requested_at IS NOT NULL))
      AND (${captureId ?? null}::text IS NOT NULL
        OR ready_at >= ${since}::timestamptz
        OR private_changed_at >= ${since}::timestamptz
        OR effective_transcript_updated_at >= ${since}::timestamptz)
    ORDER BY ready_at, capture_id
  `;
  return rows.map((row) => {
    const title = row.title?.trim();
    const durationMs = Number(row.duration_ms);
    const durationLabel =
      Number.isFinite(durationMs) && durationMs > 0
        ? formatRecordingDurationLabel(durationMs)
        : undefined;
    const effectiveTranscriptVersion = buildEffectiveTranscriptVersion(row);
    return {
      captureId: row.id,
      tenantId: row.tenant_id,
      roomId: row.room_id,
      roomName: row.room_name,
      documentId: row.document_id,
      documentVersionId: row.version_id,
      sha256: row.sha256,
      sizeBytes: Number(row.size_bytes),
      startedAt: row.started_at.toISOString(),
      endedAt: new Date(row.started_at.getTime() + durationMs).toISOString(),
      readyAt: row.ready_at.toISOString(),
      date: localDate(row.source_date_at),
      creatorId: row.creator_id,
      creatorName: row.creator_name,
      agentIsMember: row.agent_is_member,
      humanIsMember: row.human_is_member,
      ...(effectiveTranscriptVersion ? { effectiveTranscriptVersion } : {}),
      ...(title ? { title } : {}),
      ...(durationLabel ? { durationLabel } : {}),
      ...(Array.isArray(row.summary_attendees)
        ? (() => {
            const attendees = row.summary_attendees
              .map((name) => (typeof name === "string" ? name.trim() : ""))
              .filter(Boolean);
            return attendees.length > 0 ? { attendees } : {};
          })()
        : {}),
      ...(row.output_language ? { outputLanguage: row.output_language } : {}),
      ...(row.summary_output_language?.trim()
        ? { summaryOutputLanguage: row.summary_output_language.trim() }
        : {}),
      ...(Array.isArray(row.custom_vocabulary)
        ? (() => {
            const vocab = row.custom_vocabulary
              .map((term) => (typeof term === "string" ? term.trim() : ""))
              .filter(Boolean);
            return vocab.length > 0 ? { customVocabulary: vocab } : {};
          })()
        : {}),
      ...(row.owner_memo_markdown?.trim()
        ? { ownerMemoMarkdown: row.owner_memo_markdown.trim() }
        : {}),
      ...(row.summary_template_id?.trim()
        ? { summaryTemplateId: row.summary_template_id.trim() }
        : {}),
      ...(row.summary_template_name_en?.trim()
        ? { summaryTemplateName: row.summary_template_name_en.trim() }
        : {}),
      ...(Array.isArray(row.summary_template_sections) &&
      row.summary_template_sections.length > 0
        ? { summaryTemplateSections: row.summary_template_sections }
        : {}),
      ...(row.summary_template_prompt_instructions?.trim()
        ? {
            summaryTemplatePromptInstructions:
              row.summary_template_prompt_instructions.trim(),
          }
        : {}),
      ...(Array.isArray(row.summary_template_allowed_variables) &&
      row.summary_template_allowed_variables.length > 0
        ? {
            summaryTemplateAllowedVariables:
              row.summary_template_allowed_variables,
          }
        : {}),
      ...(row.summary_length_mode
        ? { summaryLengthMode: row.summary_length_mode }
        : {}),
      ...(row.auto_format_instructions?.trim()
        ? { autoFormatInstructions: row.auto_format_instructions.trim() }
        : {}),
      ...(Array.isArray(row.auto_format_variables) &&
      row.auto_format_variables.length > 0
        ? { autoFormatVariables: row.auto_format_variables }
        : {}),
      ...privateContextField(row),
    };
  });
}

function formatRecordingDurationLabel(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, "0")}m ${String(seconds).padStart(2, "0")}s`;
  }
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

function buildEffectiveTranscriptVersion(row: {
  transcript_revision_version?: number | string | null;
  capture_retranscribe_count?: number | string | null;
  continuation_segment_count?: number | string | null;
  effective_transcript_updated_at?: Date | string | null;
}): string | undefined {
  const rev = Number(row.transcript_revision_version ?? 0);
  const retranscribeCount = Number(row.capture_retranscribe_count ?? 0);
  const continuationCount = Number(row.continuation_segment_count ?? 0);
  const updatedRaw = row.effective_transcript_updated_at;
  const updatedMs =
    updatedRaw instanceof Date
      ? updatedRaw.getTime()
      : typeof updatedRaw === "string" && updatedRaw.trim()
        ? Date.parse(updatedRaw)
        : Number.NaN;
  const hasEffectiveChange =
    (Number.isFinite(rev) && rev > 0) ||
    (Number.isFinite(retranscribeCount) && retranscribeCount > 0) ||
    (Number.isFinite(continuationCount) && continuationCount > 0) ||
    Number.isFinite(updatedMs);
  if (!hasEffectiveChange) return undefined;
  const parts = [
    `r${Number.isFinite(rev) ? Math.max(0, Math.floor(rev)) : 0}`,
    `rt${Number.isFinite(retranscribeCount) ? Math.max(0, Math.floor(retranscribeCount)) : 0}`,
    `seg${Number.isFinite(continuationCount) ? Math.max(0, Math.floor(continuationCount)) : 0}`,
  ];
  if (Number.isFinite(updatedMs)) {
    parts.push(`t${Math.floor(updatedMs)}`);
  }
  return parts.join("-");
}

function privateContextField(row: {
  recording_start_offset_ms: number | string;
  private_questions: RecordingPrivateRows["questions"] | null;
}): Pick<RecordingCandidate, "privateContext"> {
  const privateContext = renderRecordingPrivateContext({
    recordingStartOffsetMs: Number(row.recording_start_offset_ms),
    questions: row.private_questions ?? [],
  });
  return privateContext ? { privateContext } : {};
}

async function readRecordingEvidence(
  memoryRoot: string,
  subject: AnotherMeSubject,
  candidate: RecordingCandidate,
): Promise<SessionlyCollection["previousSession"]> {
  const relativePath = sessionPath(
    candidate.date,
    candidate.roomId,
    candidate.captureId,
  );
  try {
    return {
      path: `${subject.memorySubjectKey}/${relativePath}`,
      content: await readSafeTextFile(
        memoryFilePath(memoryRoot, subject.memorySubjectKey, relativePath),
        { rootDir: memoryRoot },
      ),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

/** Return the existing evidence only if the transcript and private context
 * still match. Title changes never claim the summary or extraction queue. */
export async function syncRecordingTitle(
  memoryRoot: string,
  subject: AnotherMeSubject,
  candidate: RecordingCandidate,
  checkpoint: SessionlyCheckpoint,
  options: {
    previous?: SessionlyCollection["previousSession"];
    onTitleChanged?: (source: RawSource) => void;
  } = {},
): Promise<SessionlyCollection["previousSession"]> {
  assertRecordingScope(subject, candidate);
  const sourceVersion = recordingSourceVersion(candidate);
  const title = recordingTitle(candidate);
  const legacy = checkpoint.recordingTitle === undefined;
  if (
    checkpoint.sourceVersion !== sourceVersion &&
    (candidate.effectiveTranscriptVersion ||
      !legacy ||
      !sourceVersionCoversTranscript(
        checkpoint.sourceVersion,
        candidate.documentVersionId,
        candidate.sha256,
      ))
  )
    return undefined;
  const file =
    options.previous ??
    (await readRecordingEvidence(memoryRoot, subject, candidate));
  if (
    !file ||
    (checkpoint.sourceVersion === sourceVersion &&
      checkpoint.recordingTitle === title)
  )
    return file;

  const header = /^---\ntype: Session Evidence\ntitle: ([^\n]+)\n/u.exec(
    file.content,
  );
  if (!header) throw new Error("Missing recording evidence title");
  const storedTitle: unknown = JSON.parse(header[1]!);
  if (typeof storedTitle !== "string")
    throw new Error("Invalid recording evidence title");
  if (checkpoint.sourceVersion !== sourceVersion) {
    // Older checkpoints combined the private context and the title. Verify
    // the saved title, not the incoming one, to detect concurrent Q&A edits.
    const suffix = sha256Hex(
      `${candidate.privateContext ?? ""}\0title:${storedTitle}`,
    ).slice(0, 16);
    if (
      checkpoint.sourceVersion !==
      `${candidate.documentVersionId}:${candidate.sha256}:${suffix}`
    )
      return undefined;
  }
  // An untitled legacy checkpoint already has the canonical source version.
  // Save its old header before a rename so a restart can recover the receipt.
  if (legacy && storedTitle !== title)
    await writeSessionlyCheckpoint(memoryRoot, {
      ...checkpoint,
      sourceVersion,
      recordingTitle: storedTitle,
    });

  let content = file.content;
  const previousTitle = checkpoint.recordingTitle ?? storedTitle;
  if (storedTitle !== title || previousTitle !== title) {
    const heading = (text: string) =>
      `\n---\n\n# ${text.replace(/[\r\n]/gu, " ")}\n\n## Authoritative Raw Evidence\n`;
    const boundary = file.content.indexOf("\n---\n");
    if (
      boundary < 0 ||
      !file.content.startsWith(heading(storedTitle), boundary)
    )
      throw new Error("Invalid recording evidence heading");
    const withTitle = (text: string) =>
      `---\ntype: Session Evidence\ntitle: ${JSON.stringify(text)}\n` +
      file.content.slice(header[0].length, boundary) +
      heading(text) +
      file.content.slice(boundary + heading(storedTitle).length);
    content = withTitle(title);
    const { memorySubjectKey } = subject;
    const { date, roomId, captureId } = candidate;
    const renamed = await updateRecordingSourceTitle(
      memoryRoot,
      subject,
      date,
      sessionPath(date, roomId, captureId),
      title,
      file.content,
      content,
    );
    // Advance the receipt only after publishing the evidence. Until the
    // checkpoint advances, its title also recovers a pre-rename hash on retry.
    if (
      await isSessionTrackingCompleted(memoryRoot, memorySubjectKey, date, {
        path: file.path,
        content:
          previousTitle === storedTitle
            ? file.content
            : withTitle(previousTitle),
        evidenceVersion: sourceVersion,
      })
    )
      await recordSessionTrackingCompleted(memoryRoot, date, {
        memorySubjectKey,
        path: file.path,
        content,
        evidenceVersion: sourceVersion,
      });
    options.onTitleChanged?.(renamed);
  }
  await writeSessionlyCheckpoint(memoryRoot, {
    ...checkpoint,
    sourceVersion,
    recordingTitle: title,
  });
  return { ...file, content };
}

export async function collectRecordingSession(
  options: CliOptions,
  subject: AnotherMeSubject,
  candidate: RecordingCandidate,
  onUnchanged?: (file: { path: string; content: string }) => void,
): Promise<SessionlyCollection | undefined> {
  assertRecordingScope(subject, candidate);
  const input = {
    date: candidate.date,
    memorySubjectKey: subject.memorySubjectKey,
    roomId: candidate.roomId,
    recordingId: candidate.captureId,
  };
  const checkpoint = await readSessionlyCheckpoint(options.memoryRoot, input);
  const previousSession = await readRecordingEvidence(
    options.memoryRoot,
    subject,
    candidate,
  );
  if (!options.forceRegenerate && checkpoint && previousSession) {
    const unchanged = await syncRecordingTitle(
      options.memoryRoot,
      subject,
      candidate,
      checkpoint,
      { previous: previousSession },
    );
    if (unchanged) {
      onUnchanged?.(unchanged);
      return undefined;
    }
  }
  let transcriptBytes: Uint8Array;
  if (candidate.effectiveTranscriptVersion) {
    const effective = await fetchTeamHubEffectiveMeetingTranscriptContent(
      teamHubContentAccess(),
      subject.tenantId,
      candidate.captureId,
      subject.representedHumanActorId,
      MAX_TRANSCRIPT_BYTES,
    );
    transcriptBytes = effective.bytes;
  } else {
    if (
      !Number.isSafeInteger(candidate.sizeBytes) ||
      candidate.sizeBytes < 0 ||
      candidate.sizeBytes > MAX_TRANSCRIPT_BYTES
    )
      throw new Error("Recording transcript exceeds the supported byte limit");
    const bytes = await fetchTeamHubDocumentVersionContent(
      teamHubContentAccess(),
      subject.tenantId,
      candidate.documentVersionId,
      MAX_TRANSCRIPT_BYTES,
      undefined,
      subject.representedHumanActorId,
    );
    if (
      bytes.byteLength !== candidate.sizeBytes ||
      crypto.createHash("sha256").update(bytes).digest("hex") !==
        candidate.sha256
    )
      throw new Error("Recording transcript integrity check failed");
    transcriptBytes = bytes;
  }
  const transcript = new TextDecoder("utf-8", { fatal: true }).decode(
    transcriptBytes,
  );
  if (!transcript.trim()) throw new Error("Recording transcript is empty");
  return recordingCollection(
    options,
    subject,
    candidate,
    transcript,
    previousSession,
  );
}

export function recordingCollection(
  options: Pick<CliOptions, "memoryRoot">,
  subject: AnotherMeSubject,
  candidate: RecordingCandidate,
  transcript: string,
  previousSession?: SessionlyCollection["previousSession"],
): SessionlyCollection {
  assertRecordingScope(subject, candidate);
  const {
    captureId,
    documentId,
    documentVersionId,
    sha256,
    startedAt,
    endedAt,
    readyAt,
    title,
    privateContext,
  } = candidate;
  const normalizedTitle = title?.trim();
  const collection: SessionlyCollection = {
    schemaVersion: 1,
    date: candidate.date,
    timeZone: localTimeZone(),
    generatedAt: new Date().toISOString(),
    source: {
      memoryRoot: options.memoryRoot,
      teamhubDatabaseUrlSet: true,
    },
    subjects: [subject],
    ...(previousSession ? { previousSession } : {}),
    recording: {
      captureId,
      documentId,
      documentVersionId,
      sha256,
      startedAt,
      endedAt,
      readyAt,
      ...(normalizedTitle ? { title: normalizedTitle } : {}),
      ...(candidate.durationLabel
        ? { durationLabel: candidate.durationLabel }
        : {}),
      ...(candidate.attendees && candidate.attendees.length > 0
        ? { attendees: candidate.attendees }
        : {}),
      outputLanguage: candidate.outputLanguage,
      ...(candidate.summaryOutputLanguage
        ? { summaryOutputLanguage: candidate.summaryOutputLanguage }
        : {}),
      ...(candidate.summaryTemplateId
        ? { summaryTemplateId: candidate.summaryTemplateId }
        : {}),
      ...(candidate.summaryTemplateName
        ? { summaryTemplateName: candidate.summaryTemplateName }
        : {}),
      ...(candidate.summaryTemplateSections
        ? { summaryTemplateSections: candidate.summaryTemplateSections }
        : {}),
      ...(candidate.summaryTemplatePromptInstructions
        ? {
            summaryTemplatePromptInstructions:
              candidate.summaryTemplatePromptInstructions,
          }
        : {}),
      ...(candidate.summaryTemplateAllowedVariables
        ? {
            summaryTemplateAllowedVariables:
              candidate.summaryTemplateAllowedVariables,
          }
        : {}),
      ...(candidate.summaryLengthMode
        ? { summaryLengthMode: candidate.summaryLengthMode }
        : {}),
      ...(candidate.autoFormatInstructions
        ? { autoFormatInstructions: candidate.autoFormatInstructions }
        : {}),
      ...(candidate.autoFormatVariables
        ? { autoFormatVariables: candidate.autoFormatVariables }
        : {}),
      sourceVersion: recordingSourceVersion(candidate),
    },
    rooms: [
      {
        tenantId: subject.tenantId,
        roomId: candidate.roomId,
        roomName: candidate.roomName,
        agentActorId: subject.agentActorId,
        agentManagementId: subject.agentManagementId,
        representedHumanActorId: subject.representedHumanActorId,
        memorySubjectKey: subject.memorySubjectKey,
        relation: {
          agentIsMember: candidate.agentIsMember,
          representedHumanIsMember: candidate.humanIsMember,
          agentIsCreator: false,
          representedHumanIsCreator:
            subject.representedHumanActorId === candidate.creatorId,
          includedBecause: [
            ...(candidate.agentIsMember ? ["agent_member" as const] : []),
            ...(candidate.humanIsMember
              ? ["represented_human_member" as const]
              : []),
          ],
        },
        messages: [
          {
            id: documentVersionId,
            roomId: candidate.roomId,
            authorActorId: candidate.creatorId,
            authorDisplayName: candidate.creatorName,
            authorKind: "human",
            messageKind: "recording_transcript",
            // The recorder's private context follows the unchanged transcript.
            body: privateContext
              ? `${transcript.trimEnd()}\n\n${privateContext}`
              : transcript,
            createdAt: readyAt,
            attachments: [],
          },
        ],
      },
    ],
    sourceCursor: {
      after: { messageId: documentVersionId, createdAt: readyAt },
    },
  };
  // Attach ownerMemoMarkdown and customVocabulary strictly in memory so
  // writeAtomicJsonFile never persists raw owner memos or personal vocabulary
  // terms to collection.json on disk.
  if (candidate.ownerMemoMarkdown?.trim()) {
    transientOwnerMemos.set(collection, candidate.ownerMemoMarkdown.trim());
  }
  if (candidate.customVocabulary && candidate.customVocabulary.length > 0) {
    transientCustomVocabularies.set(collection, [
      ...candidate.customVocabulary,
    ]);
  }
  return collection;
}

function assertRecordingScope(
  subject: AnotherMeSubject,
  candidate: RecordingCandidate,
): void {
  if (
    candidate.tenantId !== subject.tenantId ||
    (!candidate.agentIsMember && !candidate.humanIsMember)
  )
    throw new Error("Recording source is outside the Memory subject scope");
}
