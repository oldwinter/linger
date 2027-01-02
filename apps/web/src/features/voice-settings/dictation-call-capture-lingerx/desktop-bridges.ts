import { desktopPlatform, type DesktopPlatform } from "@/app/desktop-shell";
import type { Message } from "@/i18n/messages";

import {
  normalizeCallCountdownPayload,
  normalizeCallDetectorCapability,
  normalizeCallDetectorEvent,
  normalizeCallDetectorSettings,
  normalizeCallDetectorState,
  normalizeDetectedMeetingApp,
  readSafeBool,
  readSafeFinite,
  readSafeString,
  readSafeTrimmed,
  safeBridgeInvoke,
  safeBridgeListener,
  safeBridgeSubscribe,
  safeReadProp,
} from "./bridge-resilience";
import { dictationCallCaptureMessages as m } from "./dictation-call-capture-copy";

export {
  normalizeCallCountdownPayload,
  normalizeCallDetectorCapability,
  normalizeCallDetectorEvent,
  normalizeCallDetectorSettings,
  normalizeCallDetectorState,
  normalizeDetectedMeetingApp,
  safeBridgeInvoke,
  safeBridgeListener,
  safeBridgeSubscribe,
  safeReadProp,
};

export const GLOBAL_DICTATION_MAX_DURATION_MS = 300_000;
export const DEFAULT_GLOBAL_DICTATION_ACCELERATOR =
  "CommandOrControl+Alt+Shift+D";

export const GLOBAL_DICTATION_MODES = ["hold_to_talk", "hands_free"] as const;
export type GlobalDictationMode = (typeof GLOBAL_DICTATION_MODES)[number];

export const GLOBAL_DICTATION_STATES = [
  "disabled",
  "idle",
  "listening",
  "transcribing",
  "injecting",
  "fallback_memory_only",
  "blocked",
] as const;
export type GlobalDictationState = (typeof GLOBAL_DICTATION_STATES)[number];

export const GLOBAL_DICTATION_BLOCKED_REASONS = [
  "meeting_recording_active",
  "secure_text_field",
  "accessibility_permission_missing",
  "microphone_permission_missing",
  "focus_lost",
  "no_editable_target",
  "clipboard_preserve_failed",
  "injection_failed",
  "max_duration_reached",
  "shortcut_reserved",
  "shortcut_conflict",
  "asr_unavailable",
  "airgap_cloud_blocked",
] as const;
export type GlobalDictationBlockedReason =
  (typeof GLOBAL_DICTATION_BLOCKED_REASONS)[number];

export const GLOBAL_DICTATION_STOP_REASONS = [
  "user_release",
  "user_toggle",
  "user_escape",
  "max_duration_reached",
  "meeting_recording_active",
  "disabled",
  "error",
  "disposed",
] as const;
export type GlobalDictationStopReason =
  (typeof GLOBAL_DICTATION_STOP_REASONS)[number];

export type GlobalDictationTranscriptionDestination = "local" | "cloud";

export type GlobalDictationPermissionStatus =
  | "granted"
  | "denied"
  | "not_determined"
  | "unknown"
  | "not_required";

export interface GlobalDictationPermissionsState {
  readonly platform: string;
  readonly accessibility: GlobalDictationPermissionStatus;
  readonly microphone: Exclude<GlobalDictationPermissionStatus, "not_required">;
  readonly secureInputProbeSupported: boolean;
  readonly textInjectionSupported: boolean;
  readonly accessibilityGuidanceRequired: boolean;
}

export interface GlobalDictationSettings {
  readonly enabled: boolean;
  readonly mode: GlobalDictationMode;
  readonly shortcut: string;
  readonly livePreviewEnabled: boolean;
  readonly autoInject: boolean;
}

export interface GlobalDictationSettingsPatch {
  readonly enabled?: boolean;
  readonly mode?: GlobalDictationMode;
  readonly shortcut?: string | null;
  readonly livePreviewEnabled?: boolean;
  readonly autoInject?: boolean;
}

export const DEFAULT_GLOBAL_DICTATION_SETTINGS: GlobalDictationSettings = {
  enabled: false,
  mode: "hold_to_talk",
  shortcut: DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
  livePreviewEnabled: true,
  autoInject: true,
};

export interface GlobalDictationStateSnapshot {
  readonly state: GlobalDictationState;
  readonly enabled: boolean;
  readonly mode: GlobalDictationMode;
  readonly shortcut: string;
  readonly defaultShortcut: string;
  readonly shortcutRegistered: boolean;
  readonly shortcutConflict: boolean;
  readonly livePreviewEnabled: boolean;
  readonly autoInject: boolean;
  readonly testSession: boolean;
  readonly activeSessionId: string | null;
  readonly previewText: string;
  readonly previewExpanded: boolean;
  readonly transcriptionDestination: GlobalDictationTranscriptionDestination;
  readonly providerLabel: string;
  readonly elapsedMs: number;
  readonly maxDurationMs: number;
  readonly hasLastDictation: boolean;
  readonly lastDictationCharCount: number;
  readonly blockedReason: GlobalDictationBlockedReason | null;
  readonly stopReason: GlobalDictationStopReason | null;
  readonly noticeMessage: string | null;
  readonly permissions: GlobalDictationPermissionsState;
  readonly capsuleVisible: boolean;
  readonly updatedAtMs: number;
}

export interface GlobalDictationActionResult {
  readonly ok: boolean;
  readonly state: GlobalDictationStateSnapshot;
  readonly blockedReason?: GlobalDictationBlockedReason;
  readonly testTranscript?: string;
  readonly error?: string;
}

export interface GlobalDictationCopyResult {
  readonly ok: boolean;
  readonly copiedChars: number;
  readonly hasLastDictation: boolean;
  readonly error?: string;
}

export interface GlobalDictationPermissionActionResult {
  readonly ok: boolean;
  readonly opened: boolean;
  readonly permissions: GlobalDictationPermissionsState;
  readonly error?: string;
}

export interface DesktopGlobalDictationBridge {
  getSettings(): Promise<GlobalDictationSettings>;
  updateSettings(
    patch: GlobalDictationSettingsPatch,
  ): Promise<GlobalDictationSettings>;
  getState(): Promise<GlobalDictationStateSnapshot>;
  subscribeState(
    listener: (state: GlobalDictationStateSnapshot) => void,
  ): () => void;
  startTestSession(): Promise<GlobalDictationActionResult>;
  stopTestSession(): Promise<GlobalDictationActionResult>;
  cancelSession(): Promise<GlobalDictationActionResult>;
  copyLastDictation(): Promise<GlobalDictationCopyResult>;
  clearLastDictation(): Promise<GlobalDictationStateSnapshot>;
  openAccessibilitySettings(): Promise<GlobalDictationPermissionActionResult>;
  setPreviewExpanded?(expanded: boolean): Promise<GlobalDictationStateSnapshot>;
}

export const MEETING_CALL_DETECTOR_MIN_DELAY_SECONDS = 5;
export const MEETING_CALL_DETECTOR_MAX_DELAY_SECONDS = 120;
export const MEETING_CALL_DETECTOR_DEFAULT_DELAY_SECONDS = 15;
export const MEETING_CALL_DETECTOR_COUNTDOWN_SECONDS = 5;
export const MEETING_CALL_DETECTOR_MIN_AUTO_STOP_GRACE_SECONDS = 5;
export const MEETING_CALL_DETECTOR_MAX_AUTO_STOP_GRACE_SECONDS = 60;
export const MEETING_CALL_DETECTOR_DEFAULT_AUTO_STOP_GRACE_SECONDS = 10;
export const MEETING_CALL_DETECTOR_MAX_EXCLUDED_APPS = 100;
export const MEETING_CALL_DETECTOR_MAX_EXCLUDED_APP_CHARS = 128;

export type MeetingCallDetectorTranscriptionDestination = "local" | "cloud";

export type MeetingCallDetectorProbeMode =
  | "native_coreaudio_probe"
  | "windows_audio_session_probe"
  | "linux_pipewire_pulse_probe"
  | "unsupported";

export interface MeetingCallDetectorPlatformCapability {
  readonly supported: boolean;
  readonly platform: string;
  readonly mode: MeetingCallDetectorProbeMode;
  readonly reason?: string;
}

export interface DetectedMeetingApp {
  readonly id: string;
  readonly name: string;
  readonly bundleId?: string;
  readonly executable?: string;
}

export type MeetingCallDetectorState =
  | "disabled"
  | "unsupported"
  | "idle"
  | "debouncing"
  | "countdown"
  | "recording_monitored"
  | "auto_stop_pending"
  | "suppressed";

export type MeetingCallDetectorReason =
  | "active_call_detected"
  | "note_switched"
  | "screen_locked"
  | "call_ended"
  | "user_skipped"
  | "user_started_now"
  | "dnd_active"
  | "app_excluded"
  | "already_recording"
  | "countdown_completed"
  | "dictation_active"
  | "recording_stopped"
  | "disabled"
  | "platform_unsupported"
  | "disposed";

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

export interface DesktopMeetingCallDetectorBridge {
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

interface LingerDesktopBridgeHost {
  readonly globalDictation?: Partial<DesktopGlobalDictationBridge>;
  readonly meetingCallDetector?: Partial<DesktopMeetingCallDetectorBridge>;
}

function readDesktopHost(): LingerDesktopBridgeHost | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = (window as { lingerDesktop?: unknown }).lingerDesktop;
    return raw && typeof raw === "object" ? raw : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Strict function-shape probe for `window.lingerDesktop.globalDictation`.
 * Returns `undefined` in pure browsers and older desktop shells.
 */
export function desktopGlobalDictation():
  | DesktopGlobalDictationBridge
  | undefined {
  try {
    const candidate = readDesktopHost()?.globalDictation;
    if (
      typeof candidate?.getSettings === "function" &&
      typeof candidate?.updateSettings === "function" &&
      typeof candidate?.getState === "function" &&
      typeof candidate?.subscribeState === "function" &&
      typeof candidate?.startTestSession === "function" &&
      typeof candidate?.stopTestSession === "function" &&
      typeof candidate?.cancelSession === "function" &&
      typeof candidate?.copyLastDictation === "function" &&
      typeof candidate?.clearLastDictation === "function" &&
      typeof candidate?.openAccessibilitySettings === "function"
    ) {
      return candidate as DesktopGlobalDictationBridge;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Strict function-shape probe for `window.lingerDesktop.meetingCallDetector`.
 * Returns `undefined` in pure browsers and older desktop shells.
 */
export function desktopMeetingCallDetector():
  | DesktopMeetingCallDetectorBridge
  | undefined {
  try {
    const candidate = readDesktopHost()?.meetingCallDetector;
    if (
      typeof candidate?.getSettings === "function" &&
      typeof candidate?.updateSettings === "function" &&
      typeof candidate?.getState === "function" &&
      typeof candidate?.getCapability === "function" &&
      typeof candidate?.reportMeetingNoteContext === "function" &&
      typeof candidate?.startNow === "function" &&
      typeof candidate?.skipCurrentCall === "function" &&
      typeof candidate?.subscribeState === "function" &&
      typeof candidate?.subscribeEvents === "function"
    ) {
      return candidate as DesktopMeetingCallDetectorBridge;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function detectUiPlatform(): DesktopPlatform {
  const platform = desktopPlatform();
  if (platform) return platform;
  if (typeof navigator !== "undefined") {
    const hint = `${navigator.platform || ""} ${navigator.userAgent || ""}`;
    if (/(?:mac|iphone|ipad|ipod|darwin)/iu.test(hint)) return "darwin";
    if (/win/iu.test(hint)) return "win32";
  }
  return "linux";
}

export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/**
 * Normalizes a single excluded-app entry matching Section B3 IPC rules:
 * trimmed, internal whitespace collapsed, lowercased, `<= 128` chars, and
 * free of control characters.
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
 * Normalizes Go-nil / malformed excluded-app arrays into a deduplicated,
 * bounded list preserving first-seen order.
 */
export function normalizeExcludedApps(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  try {
    for (const raw of values) {
      if (typeof raw !== "string") continue;
      const normalized = normalizeExcludedAppEntry(raw);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      result.push(normalized);
      if (result.length >= MEETING_CALL_DETECTOR_MAX_EXCLUDED_APPS) break;
    }
  } catch {
    return result;
  }
  return result;
}

export function normalizeGlobalDictationSettings(
  raw: unknown,
): GlobalDictationSettings {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_GLOBAL_DICTATION_SETTINGS };
  }
  try {
    return {
      enabled: Boolean(safeReadProp(raw, "enabled")),
      mode:
        safeReadProp(raw, "mode") === "hands_free"
          ? "hands_free"
          : "hold_to_talk",
      shortcut:
        readSafeTrimmed(raw, "shortcut") ||
        DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
      livePreviewEnabled: readSafeBool(raw, "livePreviewEnabled", true),
      autoInject: readSafeBool(raw, "autoInject", true),
    };
  } catch {
    return { ...DEFAULT_GLOBAL_DICTATION_SETTINGS };
  }
}

const VALID_BLOCKED_REASONS = new Set<string>(GLOBAL_DICTATION_BLOCKED_REASONS);

export function normalizeGlobalDictationState(
  raw: unknown,
): GlobalDictationStateSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  try {
    const rawPerms = safeReadProp(raw, "permissions");
    const permissions: GlobalDictationPermissionsState = {
      platform: readSafeString(rawPerms, "platform") ?? detectUiPlatform(),
      accessibility: (readSafeString(rawPerms, "accessibility") ??
        "unknown") as GlobalDictationPermissionStatus,
      microphone: (readSafeString(rawPerms, "microphone") ??
        "unknown") as Exclude<GlobalDictationPermissionStatus, "not_required">,
      secureInputProbeSupported: Boolean(
        safeReadProp(rawPerms, "secureInputProbeSupported"),
      ),
      textInjectionSupported: readSafeBool(
        rawPerms,
        "textInjectionSupported",
        true,
      ),
      accessibilityGuidanceRequired: Boolean(
        safeReadProp(rawPerms, "accessibilityGuidanceRequired"),
      ),
    };
    const rawBlocked = readSafeString(raw, "blockedReason");
    const blockedReason =
      rawBlocked !== null && VALID_BLOCKED_REASONS.has(rawBlocked)
        ? (rawBlocked as GlobalDictationBlockedReason)
        : null;
    const enabled = Boolean(safeReadProp(raw, "enabled"));
    const state = readSafeString(raw, "state");
    const elapsedMs = readSafeFinite(raw, "elapsedMs");
    const maxDurationMs = readSafeFinite(raw, "maxDurationMs");
    const lastChars = readSafeFinite(raw, "lastDictationCharCount");
    const stopReason = readSafeString(raw, "stopReason");
    return {
      state:
        state !== null
          ? (state as GlobalDictationState)
          : enabled
            ? "idle"
            : "disabled",
      enabled,
      mode:
        safeReadProp(raw, "mode") === "hands_free"
          ? "hands_free"
          : "hold_to_talk",
      shortcut:
        readSafeTrimmed(raw, "shortcut") ||
        DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
      defaultShortcut:
        readSafeTrimmed(raw, "defaultShortcut") ||
        DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
      shortcutRegistered: Boolean(safeReadProp(raw, "shortcutRegistered")),
      shortcutConflict: Boolean(safeReadProp(raw, "shortcutConflict")),
      livePreviewEnabled: readSafeBool(raw, "livePreviewEnabled", true),
      autoInject: readSafeBool(raw, "autoInject", true),
      testSession: Boolean(safeReadProp(raw, "testSession")),
      activeSessionId: readSafeString(raw, "activeSessionId"),
      previewText: readSafeString(raw, "previewText") ?? "",
      previewExpanded: Boolean(safeReadProp(raw, "previewExpanded")),
      transcriptionDestination:
        safeReadProp(raw, "transcriptionDestination") === "cloud"
          ? "cloud"
          : "local",
      providerLabel: readSafeTrimmed(raw, "providerLabel"),
      elapsedMs: elapsedMs !== null ? Math.max(0, elapsedMs) : 0,
      maxDurationMs:
        maxDurationMs !== null && maxDurationMs > 0
          ? maxDurationMs
          : GLOBAL_DICTATION_MAX_DURATION_MS,
      hasLastDictation: Boolean(safeReadProp(raw, "hasLastDictation")),
      lastDictationCharCount:
        lastChars !== null ? Math.max(0, Math.round(lastChars)) : 0,
      blockedReason,
      stopReason:
        stopReason !== null ? (stopReason as GlobalDictationStopReason) : null,
      noticeMessage: readSafeString(raw, "noticeMessage"),
      permissions,
      capsuleVisible: Boolean(safeReadProp(raw, "capsuleVisible")),
      updatedAtMs: readSafeFinite(raw, "updatedAtMs") ?? Date.now(),
    };
  } catch {
    return null;
  }
}

// Exhaustive map for all 13 Section B2 blockedReason enum values so raw enum
// identifiers never leak into user-facing copy.
export const BLOCKED_REASON_MESSAGES: Readonly<
  Record<GlobalDictationBlockedReason, Message<string>>
> = {
  meeting_recording_active: m.dictationBlockedMeetingRecording,
  secure_text_field: m.dictationBlockedSecureField,
  accessibility_permission_missing: m.dictationBlockedAccessibility,
  microphone_permission_missing: m.dictationBlockedMicrophone,
  focus_lost: m.dictationBlockedFocusLost,
  no_editable_target: m.dictationBlockedNoEditableTarget,
  clipboard_preserve_failed: m.dictationBlockedClipboardPreserve,
  injection_failed: m.dictationBlockedInjectionFailed,
  max_duration_reached: m.dictationBlockedMaxDuration,
  shortcut_reserved: m.dictationBlockedShortcutReserved,
  shortcut_conflict: m.dictationBlockedShortcutConflict,
  asr_unavailable: m.dictationBlockedAsrUnavailable,
  airgap_cloud_blocked: m.dictationBlockedAirgapCloud,
};
