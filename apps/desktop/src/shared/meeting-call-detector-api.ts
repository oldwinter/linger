// Shared IPC contract, types, and constants for Anarlog Wave 2 PR-W2-B3:
// OS Meeting Call Auto-Detector, 5-Second Auto-Capture Countdown, Opt-In
// Call-End Auto-Stop, and Floating Voice Window Focus Protection.
// Clean-room MIT implementation on LingerX desktop architecture.

export const MEETING_CALL_DETECTOR_MIN_DELAY_SECONDS = 5;
export const MEETING_CALL_DETECTOR_MAX_DELAY_SECONDS = 120;
export const MEETING_CALL_DETECTOR_DEFAULT_DELAY_SECONDS = 15;

export const MEETING_CALL_DETECTOR_COUNTDOWN_SECONDS = 5;

export const MEETING_CALL_DETECTOR_MIN_AUTO_STOP_GRACE_SECONDS = 5;
export const MEETING_CALL_DETECTOR_MAX_AUTO_STOP_GRACE_SECONDS = 60;
export const MEETING_CALL_DETECTOR_DEFAULT_AUTO_STOP_GRACE_SECONDS = 10;

export const MEETING_CALL_DETECTOR_MAX_EXCLUDED_APPS = 100;
export const MEETING_CALL_DETECTOR_MAX_EXCLUDED_APP_CHARS = 128;

export const MEETING_CALL_DETECTOR_TRANSCRIPTION_DESTINATIONS = [
  "local",
  "cloud",
] as const;
export type MeetingCallDetectorTranscriptionDestination =
  (typeof MEETING_CALL_DETECTOR_TRANSCRIPTION_DESTINATIONS)[number];

export const MEETING_CALL_DETECTOR_PROBE_MODES = [
  "native_coreaudio_probe",
  "windows_audio_session_probe",
  "linux_pipewire_pulse_probe",
  "unsupported",
] as const;
export type MeetingCallDetectorProbeMode =
  (typeof MEETING_CALL_DETECTOR_PROBE_MODES)[number];

export interface MeetingCallDetectorPlatformCapability {
  readonly supported: boolean;
  readonly platform: NodeJS.Platform;
  readonly mode: MeetingCallDetectorProbeMode;
  readonly reason?: string;
}

export interface DetectedMeetingApp {
  readonly id: string;
  readonly name: string;
  readonly bundleId?: string;
  readonly executable?: string;
}

export const MEETING_CALL_DETECTOR_STATES = [
  "disabled",
  "unsupported",
  "idle",
  "debouncing",
  "countdown",
  "recording_monitored",
  "auto_stop_pending",
  "suppressed",
] as const;
export type MeetingCallDetectorState =
  (typeof MEETING_CALL_DETECTOR_STATES)[number];

export const MEETING_CALL_DETECTOR_REASONS = [
  "active_call_detected",
  "note_switched",
  "screen_locked",
  "call_ended",
  "user_skipped",
  "user_started_now",
  "dnd_active",
  "app_excluded",
  "already_recording",
  "countdown_completed",
  "dictation_active",
  "recording_stopped",
  "disabled",
  "platform_unsupported",
  "disposed",
] as const;
export type MeetingCallDetectorReason =
  (typeof MEETING_CALL_DETECTOR_REASONS)[number];

export interface MeetingCallDetectorSettings {
  readonly enabled: boolean;
  readonly detectDelaySeconds: number;
  readonly excludedApps: readonly string[];
  readonly autoStopOnCallEnd: boolean;
  readonly autoStopGraceSeconds: number;
  readonly respectDoNotDisturb: boolean;
}

export interface MeetingCallDetectorSettingsPatch {
  readonly enabled?: boolean;
  readonly detectDelaySeconds?: number;
  readonly excludedApps?: readonly string[];
  readonly autoStopOnCallEnd?: boolean;
  readonly autoStopGraceSeconds?: number;
  readonly respectDoNotDisturb?: boolean;
}

export const DEFAULT_MEETING_CALL_DETECTOR_SETTINGS: MeetingCallDetectorSettings =
  {
    enabled: false,
    detectDelaySeconds: MEETING_CALL_DETECTOR_DEFAULT_DELAY_SECONDS,
    excludedApps: [],
    autoStopOnCallEnd: false,
    autoStopGraceSeconds: MEETING_CALL_DETECTOR_DEFAULT_AUTO_STOP_GRACE_SECONDS,
    respectDoNotDisturb: true,
  };

export interface MeetingNoteContextInput {
  readonly meetingId: string | null;
  readonly isRecording: boolean;
  readonly isUnrecordedNote: boolean;
  readonly transcriptionDestination?: MeetingCallDetectorTranscriptionDestination;
  readonly providerLabel?: string;
}

export interface MeetingCallCountdownPayload {
  readonly countdownId: string;
  readonly sessionId: string;
  readonly meetingId: string;
  readonly countdown_seconds: number;
  readonly total_countdown_seconds: typeof MEETING_CALL_DETECTOR_COUNTDOWN_SECONDS;
  readonly detected_app: DetectedMeetingApp;
  readonly transcription_destination: MeetingCallDetectorTranscriptionDestination;
  readonly providerLabel: string;
  readonly reason: MeetingCallDetectorReason;
  readonly startedAtMs: number;
  readonly expiresAtMs: number;
}

export type MeetingCallDetectorEvent =
  | {
      readonly kind: "countdown_started";
      readonly countdown: MeetingCallCountdownPayload;
      readonly timestampMs: number;
    }
  | {
      readonly kind: "countdown_tick";
      readonly countdown: MeetingCallCountdownPayload;
      readonly timestampMs: number;
    }
  | {
      readonly kind: "countdown_cancelled";
      readonly countdownId: string;
      readonly sessionId: string;
      readonly meetingId: string | null;
      readonly detected_app: DetectedMeetingApp | null;
      readonly transcription_destination: MeetingCallDetectorTranscriptionDestination;
      readonly reason: MeetingCallDetectorReason;
      readonly timestampMs: number;
    }
  | {
      readonly kind: "auto_capture_triggered";
      readonly countdownId: string;
      readonly sessionId: string;
      readonly meetingId: string;
      readonly detected_app: DetectedMeetingApp;
      readonly transcription_destination: MeetingCallDetectorTranscriptionDestination;
      readonly providerLabel: string;
      readonly reason: "countdown_completed" | "user_started_now";
      readonly timestampMs: number;
    }
  | {
      readonly kind: "auto_stop_pending";
      readonly sessionId: string;
      readonly meetingId: string | null;
      readonly detected_app: DetectedMeetingApp;
      readonly graceSecondsRemaining: number;
      readonly totalGraceSeconds: number;
      readonly reason: "call_ended";
      readonly timestampMs: number;
    }
  | {
      readonly kind: "auto_stop_cancelled";
      readonly sessionId: string;
      readonly meetingId: string | null;
      readonly detected_app: DetectedMeetingApp | null;
      readonly reason:
        | "active_call_detected"
        | "disabled"
        | "recording_stopped"
        | "disposed";
      readonly timestampMs: number;
    }
  | {
      readonly kind: "auto_stop_triggered";
      readonly autoStopTriggered: true;
      readonly sessionId: string;
      readonly meetingId: string | null;
      readonly detected_app: DetectedMeetingApp;
      readonly reason: "call_ended";
      readonly timestampMs: number;
    };

export interface MeetingCallDetectorStateSnapshot {
  readonly state: MeetingCallDetectorState;
  readonly enabled: boolean;
  readonly settings: MeetingCallDetectorSettings;
  readonly platformCapability: MeetingCallDetectorPlatformCapability;
  readonly sessionId: string | null;
  readonly meetingId: string | null;
  readonly detected_app: DetectedMeetingApp | null;
  readonly transcription_destination: MeetingCallDetectorTranscriptionDestination;
  readonly providerLabel: string;
  readonly countdown: MeetingCallCountdownPayload | null;
  readonly countdown_seconds: number | null;
  readonly autoStopGraceRemainingSeconds: number | null;
  readonly autoStopTriggered: boolean;
  readonly dndActive: boolean;
  readonly screenLocked: boolean;
  readonly isRecording: boolean;
  readonly isUnrecordedNote: boolean;
  readonly reason: MeetingCallDetectorReason | null;
  readonly updatedAtMs: number;
}

export interface MeetingCallDetectorActionResult {
  readonly ok: boolean;
  readonly state: MeetingCallDetectorStateSnapshot;
  readonly error?: string;
}

export const MEETING_CALL_DETECTOR_IPC = {
  meetingCallDetectorGetSettings: "meeting-call-detector.get-settings",
  meetingCallDetectorUpdateSettings: "meeting-call-detector.update-settings",
  meetingCallDetectorGetState: "meeting-call-detector.get-state",
  meetingCallDetectorGetCapability: "meeting-call-detector.get-capability",
  meetingCallDetectorReportContext: "meeting-call-detector.report-context",
  meetingCallDetectorStartNow: "meeting-call-detector.start-now",
  meetingCallDetectorSkipCurrentCall: "meeting-call-detector.skip-current-call",
  meetingCallDetectorStateEvent: "meeting-call-detector.state.event",
  meetingCallDetectorEvent: "meeting-call-detector.event",
} as const;

export interface DesktopMeetingCallDetectorApi {
  getSettings(): Promise<MeetingCallDetectorSettings>;
  updateSettings(
    patch: MeetingCallDetectorSettingsPatch,
  ): Promise<MeetingCallDetectorSettings>;
  getState(): Promise<MeetingCallDetectorStateSnapshot>;
  getCapability(): Promise<MeetingCallDetectorPlatformCapability>;
  reportMeetingNoteContext(
    context: MeetingNoteContextInput,
  ): Promise<MeetingCallDetectorStateSnapshot>;
  startNow(countdownId: string): Promise<MeetingCallDetectorActionResult>;
  skipCurrentCall(
    countdownId: string,
  ): Promise<MeetingCallDetectorActionResult>;
  subscribeState(
    listener: (state: MeetingCallDetectorStateSnapshot) => void,
  ): () => void;
  subscribeEvents(
    listener: (event: MeetingCallDetectorEvent) => void,
  ): () => void;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/**
 * Normalizes a single excluded-app entry (trimmed, collapsed internal spaces,
 * lowercased). Returns null for empty, control-character, or oversized inputs.
 */
export function normalizeExcludedAppEntry(raw: string): string | null {
  const collapsed = raw.trim().replace(/\s+/gu, " ");
  if (
    !collapsed ||
    collapsed.length > MEETING_CALL_DETECTOR_MAX_EXCLUDED_APP_CHARS ||
    hasControlChars(collapsed)
  ) {
    return null;
  }
  return collapsed.toLowerCase();
}

/**
 * Normalizes and deduplicates an excluded-app list case-insensitively while
 * preserving first-seen order and enforcing the list bound.
 */
export function normalizeExcludedApps(values: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const normalized = normalizeExcludedAppEntry(raw);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
    if (result.length >= MEETING_CALL_DETECTOR_MAX_EXCLUDED_APPS) break;
  }
  return result;
}
