// Pure state-machine evaluation, settings normalization, and honest fail-closed
// transcription-destination attribution for Meeting Call Auto-Detector
// (Anarlog Wave 2 PR-W2-B3). Zero timers, zero OS calls, zero Electron imports.

import {
  DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
  MEETING_CALL_DETECTOR_COUNTDOWN_SECONDS,
  MEETING_CALL_DETECTOR_MAX_AUTO_STOP_GRACE_SECONDS,
  MEETING_CALL_DETECTOR_MAX_DELAY_SECONDS,
  MEETING_CALL_DETECTOR_MIN_AUTO_STOP_GRACE_SECONDS,
  MEETING_CALL_DETECTOR_MIN_DELAY_SECONDS,
  normalizeExcludedApps,
  type DetectedMeetingApp,
  type MeetingCallCountdownPayload,
  type MeetingCallDetectorReason,
  type MeetingCallDetectorSettings,
  type MeetingCallDetectorSettingsPatch,
  type MeetingCallDetectorTranscriptionDestination,
} from "../../shared/meeting-call-detector-api.js";
import { isMeetingAppExcluded } from "./catalog.js";

export interface ResolvedTranscriptionAttribution {
  readonly destination: MeetingCallDetectorTranscriptionDestination;
  readonly providerLabel: string;
}

export interface AttributionInput {
  readonly mainRoute: ResolvedTranscriptionAttribution | null;
  readonly hasMainResolver: boolean;
  readonly noteDestination?: MeetingCallDetectorTranscriptionDestination;
  readonly noteProviderLabel?: string;
}

/**
 * Resolves `transcription_destination: "local" | "cloud"` fail-closed:
 * - If EITHER the main-process ASR route OR the renderer note context reports
 *   `"cloud"`, returns `"cloud"` so Track A renders the high-contrast cloud
 *   upload disclosure.
 * - If the active route is unknown or the main-process resolver errored,
 *   fails closed to `"cloud"` rather than falsely claiming local processing.
 * - Only returns `"local"` when local transcription is positively confirmed
 *   and uncontradicted.
 */
export function resolveHonestTranscriptionDestination(
  input: AttributionInput,
): ResolvedTranscriptionAttribution {
  const noteLabel = input.noteProviderLabel?.trim();
  const mainLabel = input.mainRoute?.providerLabel?.trim();

  if (input.noteDestination === "cloud") {
    return {
      destination: "cloud",
      providerLabel: noteLabel || mainLabel || "Cloud Transcription",
    };
  }
  if (input.mainRoute?.destination === "cloud") {
    return {
      destination: "cloud",
      providerLabel: mainLabel || noteLabel || "Cloud Transcription",
    };
  }
  if (input.mainRoute?.destination === "local") {
    return {
      destination: "local",
      providerLabel: mainLabel || noteLabel || "Local ASR",
    };
  }
  if (input.hasMainResolver) {
    // Main resolver was configured but could not confirm local ASR -> fail closed.
    return {
      destination: "cloud",
      providerLabel: noteLabel || "Cloud Transcription",
    };
  }
  if (input.noteDestination === "local") {
    return {
      destination: "local",
      providerLabel: noteLabel || "Local ASR",
    };
  }
  return {
    destination: "cloud",
    providerLabel: noteLabel || "Cloud Transcription",
  };
}

export function clampDetectDelaySeconds(value: number): number {
  const rounded = Math.round(value);
  return Math.min(
    MEETING_CALL_DETECTOR_MAX_DELAY_SECONDS,
    Math.max(MEETING_CALL_DETECTOR_MIN_DELAY_SECONDS, rounded),
  );
}

export function clampAutoStopGraceSeconds(value: number): number {
  const rounded = Math.round(value);
  return Math.min(
    MEETING_CALL_DETECTOR_MAX_AUTO_STOP_GRACE_SECONDS,
    Math.max(MEETING_CALL_DETECTOR_MIN_AUTO_STOP_GRACE_SECONDS, rounded),
  );
}

export function mergeMeetingCallDetectorSettings(
  current: MeetingCallDetectorSettings,
  patch: MeetingCallDetectorSettingsPatch,
): MeetingCallDetectorSettings {
  return {
    enabled: patch.enabled ?? current.enabled,
    detectDelaySeconds:
      patch.detectDelaySeconds !== undefined
        ? clampDetectDelaySeconds(patch.detectDelaySeconds)
        : current.detectDelaySeconds,
    excludedApps:
      patch.excludedApps !== undefined
        ? normalizeExcludedApps(patch.excludedApps)
        : current.excludedApps,
    autoStopOnCallEnd: patch.autoStopOnCallEnd ?? current.autoStopOnCallEnd,
    autoStopGraceSeconds:
      patch.autoStopGraceSeconds !== undefined
        ? clampAutoStopGraceSeconds(patch.autoStopGraceSeconds)
        : current.autoStopGraceSeconds,
    respectDoNotDisturb:
      patch.respectDoNotDisturb ?? current.respectDoNotDisturb,
  };
}

export function normalizeStoredSettings(
  stored: Partial<MeetingCallDetectorSettings> | undefined,
): MeetingCallDetectorSettings {
  if (!stored) return { ...DEFAULT_MEETING_CALL_DETECTOR_SETTINGS };
  return mergeMeetingCallDetectorSettings(
    DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
    stored,
  );
}

export interface AppSelectionResult {
  readonly eligibleApp: DetectedMeetingApp | null;
  readonly excludedApp: DetectedMeetingApp | null;
}

/**
 * Selects the first active meeting app that is NOT in the user's `excludedApps`
 * list. When every detected meeting app is excluded, reports the first excluded
 * app so the state snapshot can honestly expose `reason: "app_excluded"`.
 */
export function selectActiveMeetingApp(
  activeApps: readonly DetectedMeetingApp[],
  excludedApps: readonly string[],
): AppSelectionResult {
  let firstExcluded: DetectedMeetingApp | null = null;
  for (const app of activeApps) {
    if (isMeetingAppExcluded(app, excludedApps)) {
      firstExcluded ??= app;
      continue;
    }
    return { eligibleApp: app, excludedApp: null };
  }
  return { eligibleApp: null, excludedApp: firstExcluded };
}

export type CountdownEligibilityDecision =
  | { readonly kind: "eligible" }
  | {
      readonly kind: "debouncing";
      readonly remainingDelayMs: number;
    }
  | {
      readonly kind: "suppressed";
      readonly reason: MeetingCallDetectorReason;
    };

export interface CountdownEligibilityInput {
  readonly enabled: boolean;
  readonly platformSupported: boolean;
  readonly screenLocked: boolean;
  readonly dndActive: boolean;
  readonly respectDoNotDisturb: boolean;
  readonly isRecording: boolean;
  readonly isDictationActive: boolean;
  readonly isUnrecordedNote: boolean;
  readonly meetingId: string | null;
  readonly sessionId: string;
  readonly skippedSessionId: string | null;
  readonly triggeredSessionId: string | null;
  readonly callFirstDetectedAtMs: number;
  readonly detectDelaySeconds: number;
  readonly nowMs: number;
}

/**
 * Pure guardrail and delay-debounce evaluation deciding whether an active
 * non-excluded meeting call should stay debouncing, stay suppressed, or start
 * the 5-second anti-missed-recording countdown.
 */
export function evaluateCountdownEligibility(
  input: CountdownEligibilityInput,
): CountdownEligibilityDecision {
  if (!input.enabled) {
    return { kind: "suppressed", reason: "disabled" };
  }
  if (!input.platformSupported) {
    return { kind: "suppressed", reason: "platform_unsupported" };
  }
  if (input.screenLocked) {
    return { kind: "suppressed", reason: "screen_locked" };
  }
  if (input.respectDoNotDisturb && input.dndActive) {
    return { kind: "suppressed", reason: "dnd_active" };
  }
  if (input.isRecording) {
    return { kind: "suppressed", reason: "already_recording" };
  }
  if (input.isDictationActive) {
    return { kind: "suppressed", reason: "dictation_active" };
  }
  if (input.skippedSessionId === input.sessionId) {
    return { kind: "suppressed", reason: "user_skipped" };
  }
  if (input.triggeredSessionId === input.sessionId) {
    return { kind: "suppressed", reason: "countdown_completed" };
  }

  const requiredMs = input.detectDelaySeconds * 1_000;
  const elapsedMs = Math.max(0, input.nowMs - input.callFirstDetectedAtMs);
  if (elapsedMs < requiredMs) {
    return { kind: "debouncing", remainingDelayMs: requiredMs - elapsedMs };
  }

  if (!input.isUnrecordedNote || !input.meetingId) {
    return { kind: "suppressed", reason: "active_call_detected" };
  }

  return { kind: "eligible" };
}

export function createInitialCountdownPayload(params: {
  readonly countdownId: string;
  readonly sessionId: string;
  readonly meetingId: string;
  readonly detectedApp: DetectedMeetingApp;
  readonly attribution: ResolvedTranscriptionAttribution;
  readonly nowMs: number;
}): MeetingCallCountdownPayload {
  return {
    countdownId: params.countdownId,
    sessionId: params.sessionId,
    meetingId: params.meetingId,
    countdown_seconds: MEETING_CALL_DETECTOR_COUNTDOWN_SECONDS,
    total_countdown_seconds: MEETING_CALL_DETECTOR_COUNTDOWN_SECONDS,
    detected_app: params.detectedApp,
    transcription_destination: params.attribution.destination,
    providerLabel: params.attribution.providerLabel,
    reason: "active_call_detected",
    startedAtMs: params.nowMs,
    expiresAtMs: params.nowMs + MEETING_CALL_DETECTOR_COUNTDOWN_SECONDS * 1_000,
  };
}
