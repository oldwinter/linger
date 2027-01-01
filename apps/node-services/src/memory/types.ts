export interface AnotherMeSubject {
  tenantId: string;
  agentActorId: string;
  agentManagementId: string;
  agentDisplayName: string;
  representedHumanActorId: string;
  representedHumanDisplayName: string;
  representedHumanAccountId: string | null;
  reportLanguage?: "en" | "zh-CN";
  userProfileRevisionId?: string;
  userProfileMarkdown?: string;
  memorySubjectKey: string;
}

export interface RoomMessage {
  id: string;
  roomId: string;
  authorActorId: string;
  authorDisplayName: string;
  authorKind: "human" | "agent";
  messageKind: string;
  body: string;
  createdAt: string;
  attachments: Array<{
    documentId?: string;
    documentVersionId?: string;
    sha256?: string;
    filename: string;
    mediaType: string;
    content: string;
  }>;
}

export interface MemoryRoomSnapshot {
  tenantId: string;
  roomId: string;
  roomName: string;
  agentActorId: string;
  agentManagementId: string;
  representedHumanActorId: string;
  memorySubjectKey: string;
  relation: {
    agentIsMember: boolean;
    representedHumanIsMember: boolean;
    agentIsCreator: boolean;
    representedHumanIsCreator: boolean;
    includedBecause: Array<"agent_member" | "represented_human_member">;
  };
  messages: RoomMessage[];
}

export interface ExistingMemoryFile {
  path: string;
  content: string;
}

export interface DailyCollection {
  schemaVersion: 1;
  date: string;
  timeZone: string;
  generatedAt: string;
  source: {
    teamhubDatabaseUrlSet: boolean;
    memoryRoot: string;
  };
  subjects: AnotherMeSubject[];
  rooms: MemoryRoomSnapshot[];
  existingMemoryFiles: ExistingMemoryFile[];
}

export interface SessionlyCollection {
  schemaVersion: 1;
  date: string;
  timeZone: string;
  generatedAt: string;
  source: {
    teamhubDatabaseUrlSet: boolean;
    memoryRoot: string;
  };
  subjects: AnotherMeSubject[];
  rooms: MemoryRoomSnapshot[];
  previousSession?: ExistingMemoryFile;
  /** A Capture is a standalone source. Room data supplies authorization only. */
  recording?: RecordingSessionSource;
  sourceCursor: {
    before?: SessionlyMessageCursor;
    after: SessionlyMessageCursor;
  };
}

export interface RecordingSessionSource {
  captureId: string;
  documentId: string;
  documentVersionId: string;
  sha256: string;
  startedAt: string;
  endedAt: string;
  readyAt: string;
  outputLanguage?: "en" | "zh-CN";
  /** Decoupled summary output language from voice_settings ("auto_dominant" or BCP-47 code). */
  summaryOutputLanguage?: string;
  /** Generated quick-notes title when available. */
  title?: string;
  /** Transcript version and the recorder's private context only. */
  sourceVersion?: string;
  /** Formatted meeting duration label (e.g. "12m 30s"). */
  durationLabel?: string;
  /** Resolved meeting speaker/attendee display names for {{attendees}}. */
  attendees?: string[];
  /** Selected built-in or custom summary template ID. */
  summaryTemplateId?: string;
  /** Resolved custom template display name when using a custom template. */
  summaryTemplateName?: string;
  /** Resolved custom template section definitions when using a custom template. */
  summaryTemplateSections?: Array<{
    key: string;
    heading_en: string;
    heading_zh_cn?: string;
    guidance?: string;
  }>;
  /** Resolved custom template prompt instructions when using a custom template. */
  summaryTemplatePromptInstructions?: string;
  /** Allowlisted variables declared on a custom template. */
  summaryTemplateAllowedVariables?: string[];
  /** Selected summary length density mode. */
  summaryLengthMode?: "concise" | "standard" | "detailed";
  /** Custom Auto natural-language format preference. */
  autoFormatInstructions?: string;
  /** Allowlisted template placeholders declared on Auto format preference. */
  autoFormatVariables?: string[];
}

/** Explicit Web summary options bound onto an accepted regeneration trigger. */
export interface BoundRecordingSummaryOptions {
  templateId?: string;
  lengthMode?: "concise" | "standard" | "detailed";
  templateNameEn?: string;
  templateSections?: RecordingSessionSource["summaryTemplateSections"];
  templatePromptInstructions?: string;
  templateAllowedVariables?: string[];
}

export interface SessionlyMessageCursor {
  messageId: string;
  createdAt: string;
}

export interface SessionlyCheckpoint {
  schemaVersion: 1;
  date: string;
  memorySubjectKey: string;
  roomId: string;
  lastMessage: SessionlyMessageCursor;
  updatedAt: string;
  /** Validated Session Markdown and the exact evidence used to generate it. */
  summary?: { markdown: string; rawSha256: string };
  recordingId?: string;
  /** Display title applied to Session Evidence and Raw, independent of sourceVersion. */
  recordingTitle?: string;
  sourceVersion?: string;
}

export interface WeeklyCollection {
  schemaVersion: 1;
  weekStart: string;
  weekEnd: string;
  timeZone: string;
  generatedAt: string;
  source: {
    memoryRoot: string;
  };
  memorySubjectKey: string;
  existingMemoryFiles: ExistingMemoryFile[];
}

export interface MemoryUpdateOutput {
  schema_version: 1;
  date: string;
  files: Array<{
    path: string;
    content: string;
    source_refs?: string[];
  }>;
  deleted_paths?: string[];
  memory_log_entries: Array<Record<string, unknown>>;
}
