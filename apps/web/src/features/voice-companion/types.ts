export type VoiceProfileRole = "another_me" | "podcast_host" | "co_host";

export type VoiceQualityWarning =
  | "low_sample_rate"
  | "short_clip"
  | "long_clip"
  | "mild_clipping"
  | "moderate_background_noise"
  | "no_pause_detected";

export interface VoiceClipQualityMetrics {
  readonly sampleRateHz: number;
  readonly channels: number;
  readonly bitsPerSample: number;
  readonly durationSec: number;
  readonly rmsDbfs: number;
  readonly peakDbfs: number;
  readonly snrDb: number;
  readonly clippingRatio: number;
  readonly qualityScore: number;
  readonly warnings: readonly VoiceQualityWarning[];
}

export interface VoiceProfile {
  readonly id: string;
  readonly name: string;
  readonly role: VoiceProfileRole;
  readonly referenceAudioPath: string;
  readonly sampleRateHz: number;
  readonly durationSec: number;
  readonly qualityScore: number;
  readonly createdAt: string;
  readonly qualityMetrics?: VoiceClipQualityMetrics;
  readonly providerVoiceId?: string;
}

export interface VoiceRoleAssignments {
  readonly another_me: string | null;
  readonly podcast_host: string | null;
  readonly co_host: string | null;
}

export interface VoiceRegistrySnapshot {
  readonly profiles: readonly VoiceProfile[];
  readonly assignments: VoiceRoleAssignments;
}

export type BriefingPodcastStyle = "solo" | "duo";

export interface BriefingAwayRecapItem {
  readonly roomName: string;
  readonly summary: string;
  readonly unreadCount?: number;
  readonly highlightedBy?: string;
}

export interface BriefingCalendarEvent {
  readonly title: string;
  readonly startTime: string;
  readonly endTime?: string;
  readonly location?: string;
  readonly attendees?: readonly string[];
  readonly notes?: string;
}

export interface BriefingMeetingFollowUp {
  readonly meetingTitle: string;
  readonly action: string;
  readonly owner?: string;
  readonly dueAt?: string;
  readonly status?: "open" | "blocked" | "pending_decision";
}

export interface BriefingPocketNote {
  readonly id?: string;
  readonly title?: string;
  readonly content: string;
  readonly createdAt?: string;
}

export interface BriefingHighlight {
  readonly source: string;
  readonly summary: string;
  readonly importance?: "high" | "normal";
}

export interface BriefingInput {
  readonly dateLabel?: string;
  readonly listenerName?: string;
  readonly locale?: string;
  readonly awayRecap: readonly BriefingAwayRecapItem[];
  readonly calendarEvents: readonly BriefingCalendarEvent[];
  readonly meetingFollowUps: readonly BriefingMeetingFollowUp[];
  readonly pocketNotes: readonly BriefingPocketNote[];
  readonly highlights: readonly BriefingHighlight[];
}

export interface BriefingChapterManifest {
  readonly chapterId: string;
  readonly index: number;
  readonly title: string;
  readonly speaker: string;
  readonly speakerRole: VoiceProfileRole;
  readonly voiceProfileId: string | null;
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly durationMs: number;
  readonly audioBase64?: string;
  readonly contentType?: "audio/wav";
  readonly sampleRateHz?: number;
}

export interface BriefingPodcastManifest {
  readonly id: string;
  readonly title: string;
  readonly style: BriefingPodcastStyle;
  readonly generatedBy: "local_llm" | "deterministic_fallback";
  readonly createdAt: string;
  readonly totalDurationMs: number;
  readonly targetDurationSec: number;
  readonly audioFormat: "audio/wav" | "script_only";
  readonly voiceProfiles: {
    readonly hostProfileId: string | null;
    readonly coHostProfileId: string | null;
    readonly anotherMeProfileId: string | null;
  };
  readonly chapters: readonly BriefingChapterManifest[];
}

export interface BargeInHandoffPayload {
  readonly handoffId: string;
  readonly briefingId: string;
  readonly targetVoiceProfileId: string | null;
  readonly interruptedAtMs: number;
  readonly resumePositionMs: number;
  readonly chapterId: string;
  readonly chapterIndex: number;
  readonly chapterTitle: string;
  readonly chapterSpeaker: string;
  readonly chapterExcerpt: string;
  readonly userUtterance: string;
  readonly createdAtMs: number;
}

export type PlaybackState =
  | {
      readonly kind: "idle";
      readonly positionMs: number;
      readonly chapterIndex: number;
      readonly playbackRate: number;
    }
  | {
      readonly kind: "playing";
      readonly positionMs: number;
      readonly chapterIndex: number;
      readonly playbackRate: number;
      readonly startedAtMs: number;
    }
  | {
      readonly kind: "paused";
      readonly positionMs: number;
      readonly chapterIndex: number;
      readonly playbackRate: number;
      readonly reason: "user_pause" | "barge_in";
    }
  | {
      readonly kind: "handed_off";
      readonly positionMs: number;
      readonly chapterIndex: number;
      readonly playbackRate: number;
      readonly handoff: BargeInHandoffPayload;
    }
  | {
      readonly kind: "completed";
      readonly positionMs: number;
      readonly chapterIndex: number;
      readonly playbackRate: number;
    };

export interface BriefingSessionView {
  readonly manifest: BriefingPodcastManifest;
  readonly playback: PlaybackState;
}

export type CoachCardCategory =
  | "jargon_gloss"
  | "key_figure"
  | "commitment_or_risk";

export interface MeetingPrivacyStatus {
  readonly localOnly: true;
  readonly cloudUploadBlocked: true;
  readonly asrEndpointHost: string;
  readonly llmEndpointHost: string | null;
}

export interface CoachCard {
  readonly id: string;
  readonly category: CoachCardCategory;
  readonly title: string;
  readonly summary: string;
  readonly followUpQuestion?: string;
  readonly speaker: string;
  readonly sourceExcerpt: string;
  readonly dedupeKey: string;
  readonly confidence: number;
  readonly createdAtMs: number;
  readonly pinned: boolean;
  readonly origin: "local_llm" | "deterministic";
}

export interface MeetingCoachStateSnapshot {
  readonly privacy: MeetingPrivacyStatus;
  readonly quietMode: boolean;
  readonly cards: readonly CoachCard[];
  readonly pinnedCardIds: readonly string[];
  readonly windowChunkCount: number;
}

export interface RegisterVoiceProfileRequest {
  readonly name: string;
  readonly role: VoiceProfileRole;
  readonly audioWavBase64: string;
  readonly activateForRole?: boolean;
  readonly referenceTranscript?: string;
}

export interface GenerateBriefingRequest {
  readonly style: BriefingPodcastStyle;
  readonly targetDurationSec?: number;
  readonly synthesizeAudio?: boolean;
  readonly input: BriefingInput;
}

export type PlaybackCommandRequest =
  | { readonly action: "play" }
  | { readonly action: "pause" }
  | { readonly action: "resume" }
  | { readonly action: "next_chapter" }
  | { readonly action: "previous_chapter" }
  | { readonly action: "seek"; readonly positionMs: number }
  | { readonly action: "chapter"; readonly chapterIndex: number }
  | { readonly action: "rate"; readonly playbackRate: number }
  | { readonly action: "barge_in"; readonly utterance: string }
  | {
      readonly action: "complete_handoff";
      readonly resume?: boolean;
      readonly rewindMs?: number;
    };

export interface PlaybackCommandResponse {
  readonly playback: PlaybackState;
  readonly handoff?: BargeInHandoffPayload;
}

export interface BriefingContextCounts {
  readonly awayRecap: number;
  readonly calendarEvents: number;
  readonly meetingFollowUps: number;
  readonly pocketNotes: number;
  readonly highlights: number;
}

export interface BargeInReceipt {
  readonly roomId: string;
  readonly messageId: string;
  readonly runId?: string;
  readonly utterance: string;
  readonly acknowledgementText: string;
  readonly acknowledgementAudioBase64?: string;
  readonly contentType?: string;
}

export interface AudioTranscribeRequest {
  readonly audio_wav_base64: string;
  readonly language?: string;
  readonly mime_type?: string;
}

export interface AudioTranscribeResponse {
  readonly transcript: string;
  readonly duration_ms?: number;
  readonly language?: string;
}

export interface DjSpeakRequest {
  readonly event_kind:
    | "idle"
    | "working"
    | "look_around"
    | "needs_you"
    | "error"
    | "waiting_quota"
    | "done"
    | "milestone"
    | "briefing_ack";
  readonly actor_name?: string;
  readonly summary: string;
  readonly locale?: string;
  readonly room_name?: string;
}

export interface DjSpeakResponse {
  readonly text: string;
  readonly audio_base64?: string;
  readonly content_type?: string;
  readonly duration_ms?: number;
  readonly skipped_reason?: string;
}

export interface BriefingRoutineState {
  readonly supported: boolean;
  readonly scheduled: boolean;
  readonly isPending?: boolean;
  readonly errorMessage?: string | null;
}
