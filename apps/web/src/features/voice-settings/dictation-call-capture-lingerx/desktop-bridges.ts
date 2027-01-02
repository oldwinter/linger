import { desktopPlatform, type DesktopPlatform } from "@/app/desktop-shell";
import type { Message } from "@/i18n/messages";

import {
  normalizeCallCountdownPayload,
  normalizeCallDetectorEvent,
  normalizeDetectedMeetingApp,
  safeBridgeInvoke,
  safeBridgeSubscribe,
} from "./bridge-resilience";
import { dictationCallCaptureMessages as m } from "./dictation-call-capture-copy";

export {
  normalizeCallCountdownPayload,
  normalizeCallDetectorEvent,
  normalizeDetectedMeetingApp,
  safeBridgeInvoke,
  safeBridgeSubscribe,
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
  const raw = (window as { lingerDesktop?: unknown }).lingerDesktop;
  return raw && typeof raw === "object" ? raw : undefined;
}

/**
 * Strict function-shape probe for `window.lingerDesktop.globalDictation`.
 * Returns `undefined` in pure browsers and older desktop shells.
 */
export function desktopGlobalDictation():
  | DesktopGlobalDictationBridge
  | undefined {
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
  return undefined;
}

/**
 * Strict function-shape probe for `window.lingerDesktop.meetingCallDetector`.
 * Returns `undefined` in pure browsers and older desktop shells.
 */
export function desktopMeetingCallDetector():
  | DesktopMeetingCallDetectorBridge
  | undefined {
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

function clampInteger(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function normalizeCallDetectorSettings(
  raw: unknown,
): MeetingCallDetectorSettings {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_MEETING_CALL_DETECTOR_SETTINGS };
  }
  const source = raw as Partial<MeetingCallDetectorSettings>;
  return {
    enabled: Boolean(source.enabled),
    detectDelaySeconds: clampInteger(
      source.detectDelaySeconds,
      MEETING_CALL_DETECTOR_MIN_DELAY_SECONDS,
      MEETING_CALL_DETECTOR_MAX_DELAY_SECONDS,
      MEETING_CALL_DETECTOR_DEFAULT_DELAY_SECONDS,
    ),
    excludedApps: normalizeExcludedApps(source.excludedApps),
    autoStopOnCallEnd: Boolean(source.autoStopOnCallEnd),
    autoStopGraceSeconds: clampInteger(
      source.autoStopGraceSeconds,
      MEETING_CALL_DETECTOR_MIN_AUTO_STOP_GRACE_SECONDS,
      MEETING_CALL_DETECTOR_MAX_AUTO_STOP_GRACE_SECONDS,
      MEETING_CALL_DETECTOR_DEFAULT_AUTO_STOP_GRACE_SECONDS,
    ),
    respectDoNotDisturb:
      typeof source.respectDoNotDisturb === "boolean"
        ? source.respectDoNotDisturb
        : DEFAULT_MEETING_CALL_DETECTOR_SETTINGS.respectDoNotDisturb,
  };
}

export function normalizeCallDetectorState(
  raw: unknown,
): MeetingCallDetectorStateSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const snapshot = raw as Partial<MeetingCallDetectorStateSnapshot>;
  const countdown = normalizeCallCountdownPayload(snapshot.countdown);
  const detectedApp = normalizeDetectedMeetingApp(snapshot.detected_app);
  const rawCap = snapshot.platformCapability;
  const platformCapability: MeetingCallDetectorPlatformCapability | undefined =
    rawCap &&
    typeof rawCap === "object" &&
    typeof rawCap.supported === "boolean"
      ? {
          supported: rawCap.supported,
          platform:
            typeof rawCap.platform === "string" && rawCap.platform.trim()
              ? rawCap.platform
              : detectUiPlatform(),
          mode: rawCap.mode ?? "unsupported",
          ...(typeof rawCap.reason === "string"
            ? { reason: rawCap.reason }
            : {}),
        }
      : undefined;
  return {
    ...(snapshot as MeetingCallDetectorStateSnapshot),
    settings: normalizeCallDetectorSettings(snapshot.settings),
    ...(platformCapability
      ? { platformCapability }
      : {
          platformCapability:
            undefined as unknown as MeetingCallDetectorPlatformCapability,
        }),
    detected_app: detectedApp,
    countdown,
    countdown_seconds: countdown ? countdown.countdown_seconds : null,
    providerLabel:
      typeof snapshot.providerLabel === "string"
        ? snapshot.providerLabel.trim()
        : "",
  };
}

export function normalizeGlobalDictationSettings(
  raw: unknown,
): GlobalDictationSettings {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_GLOBAL_DICTATION_SETTINGS };
  }
  const source = raw as Partial<GlobalDictationSettings>;
  return {
    enabled: Boolean(source.enabled),
    mode: source.mode === "hands_free" ? "hands_free" : "hold_to_talk",
    shortcut:
      typeof source.shortcut === "string" && source.shortcut.trim()
        ? source.shortcut.trim()
        : DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
    livePreviewEnabled:
      typeof source.livePreviewEnabled === "boolean"
        ? source.livePreviewEnabled
        : true,
    autoInject:
      typeof source.autoInject === "boolean" ? source.autoInject : true,
  };
}

const VALID_BLOCKED_REASONS = new Set<string>(GLOBAL_DICTATION_BLOCKED_REASONS);

export function normalizeGlobalDictationState(
  raw: unknown,
): GlobalDictationStateSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const snapshot = raw as Partial<GlobalDictationStateSnapshot>;
  const permissions: GlobalDictationPermissionsState = {
    platform: snapshot.permissions?.platform ?? detectUiPlatform(),
    accessibility: snapshot.permissions?.accessibility ?? "unknown",
    microphone: snapshot.permissions?.microphone ?? "unknown",
    secureInputProbeSupported: Boolean(
      snapshot.permissions?.secureInputProbeSupported,
    ),
    textInjectionSupported:
      typeof snapshot.permissions?.textInjectionSupported === "boolean"
        ? snapshot.permissions.textInjectionSupported
        : true,
    accessibilityGuidanceRequired: Boolean(
      snapshot.permissions?.accessibilityGuidanceRequired,
    ),
  };
  const blockedReason =
    typeof snapshot.blockedReason === "string" &&
    VALID_BLOCKED_REASONS.has(snapshot.blockedReason)
      ? snapshot.blockedReason
      : null;
  return {
    state: snapshot.state ?? (snapshot.enabled ? "idle" : "disabled"),
    enabled: Boolean(snapshot.enabled),
    mode: snapshot.mode === "hands_free" ? "hands_free" : "hold_to_talk",
    shortcut:
      typeof snapshot.shortcut === "string" && snapshot.shortcut.trim()
        ? snapshot.shortcut.trim()
        : DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
    defaultShortcut:
      typeof snapshot.defaultShortcut === "string" &&
      snapshot.defaultShortcut.trim()
        ? snapshot.defaultShortcut.trim()
        : DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
    shortcutRegistered: Boolean(snapshot.shortcutRegistered),
    shortcutConflict: Boolean(snapshot.shortcutConflict),
    livePreviewEnabled:
      typeof snapshot.livePreviewEnabled === "boolean"
        ? snapshot.livePreviewEnabled
        : true,
    autoInject:
      typeof snapshot.autoInject === "boolean" ? snapshot.autoInject : true,
    testSession: Boolean(snapshot.testSession),
    activeSessionId:
      typeof snapshot.activeSessionId === "string"
        ? snapshot.activeSessionId
        : null,
    previewText:
      typeof snapshot.previewText === "string" ? snapshot.previewText : "",
    previewExpanded: Boolean(snapshot.previewExpanded),
    transcriptionDestination:
      snapshot.transcriptionDestination === "cloud" ? "cloud" : "local",
    providerLabel:
      typeof snapshot.providerLabel === "string" &&
      snapshot.providerLabel.trim()
        ? snapshot.providerLabel.trim()
        : "",
    elapsedMs:
      typeof snapshot.elapsedMs === "number" &&
      Number.isFinite(snapshot.elapsedMs)
        ? Math.max(0, snapshot.elapsedMs)
        : 0,
    maxDurationMs:
      typeof snapshot.maxDurationMs === "number" &&
      Number.isFinite(snapshot.maxDurationMs) &&
      snapshot.maxDurationMs > 0
        ? snapshot.maxDurationMs
        : GLOBAL_DICTATION_MAX_DURATION_MS,
    hasLastDictation: Boolean(snapshot.hasLastDictation),
    lastDictationCharCount:
      typeof snapshot.lastDictationCharCount === "number" &&
      Number.isFinite(snapshot.lastDictationCharCount)
        ? Math.max(0, Math.round(snapshot.lastDictationCharCount))
        : 0,
    blockedReason,
    stopReason: snapshot.stopReason ?? null,
    noticeMessage:
      typeof snapshot.noticeMessage === "string"
        ? snapshot.noticeMessage
        : null,
    permissions,
    capsuleVisible: Boolean(snapshot.capsuleVisible),
    updatedAtMs:
      typeof snapshot.updatedAtMs === "number" &&
      Number.isFinite(snapshot.updatedAtMs)
        ? snapshot.updatedAtMs
        : Date.now(),
  };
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
