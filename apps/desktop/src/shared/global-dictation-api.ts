// Shared IPC contract, types, and constants for Anarlog Wave 2 PR-W2-B2:
// Electron System-Wide Cross-App Offline Global Dictation Capsule.
// Clean-room MIT implementation on LingerX desktop architecture.

export const GLOBAL_DICTATION_MAX_DURATION_MS = 300_000;

export const DEFAULT_GLOBAL_DICTATION_ACCELERATOR =
  "CommandOrControl+Alt+Shift+D";

export const GLOBAL_DICTATION_MODES = ["hold_to_talk", "hands_free"] as const;
export type GlobalDictationMode = (typeof GLOBAL_DICTATION_MODES)[number];

export const DEFAULT_GLOBAL_DICTATION_MODE: GlobalDictationMode =
  "hold_to_talk";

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
  "no_audio_input_device",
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

export const GLOBAL_DICTATION_NOTICE_CODES = [
  "meeting_recording_active",
  "meeting_recording_started",
  "shortcut_conflict",
  "microphone_permission_missing",
  "no_audio_input_device",
  "audio_capture_start_failed",
  "audio_capture_stopped",
  "airgap_cloud_blocked",
  "asr_unavailable",
  "auto_inject_disabled",
  "accessibility_permission_missing",
  "secure_text_field",
  "focus_lost",
  "no_editable_target",
  "clipboard_preserve_failed",
  "injection_failed",
  "max_duration_reached",
  "dictation_cancelled",
  "clipboard_restore_failed",
  "test_dictation_finished",
  "test_dictation_max_duration",
] as const;
export type GlobalDictationNoticeCode =
  (typeof GLOBAL_DICTATION_NOTICE_CODES)[number];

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
  readonly platform: NodeJS.Platform;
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
  /** Pass null to reset the shortcut back to the non-conflicting default. */
  readonly shortcut?: string | null;
  readonly livePreviewEnabled?: boolean;
  readonly autoInject?: boolean;
}

export const DEFAULT_GLOBAL_DICTATION_SETTINGS: GlobalDictationSettings = {
  enabled: false,
  mode: DEFAULT_GLOBAL_DICTATION_MODE,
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
  /**
   * Transient live preview text while actively listening or running an
   * explicit Settings test session. Always empty (`""`) during fallback or
   * idle states so broadcast events never leak buffered fallback text.
   */
  readonly previewText: string;
  readonly previewExpanded: boolean;
  readonly transcriptionDestination: GlobalDictationTranscriptionDestination;
  readonly providerLabel: string;
  readonly providerEngine?: string | null;
  readonly elapsedMs: number;
  readonly maxDurationMs: number;
  /**
   * True only while a RAM-only fallback dictation string is retained in the
   * main process for `copyLastDictation()`. Never exposes raw text here.
   */
  readonly hasLastDictation: boolean;
  readonly lastDictationCharCount: number;
  readonly blockedReason: GlobalDictationBlockedReason | null;
  readonly stopReason: GlobalDictationStopReason | null;
  readonly noticeCode?: GlobalDictationNoticeCode | null;
  readonly noticeMessage: string | null;
  readonly permissions: GlobalDictationPermissionsState;
  readonly capsuleVisible: boolean;
  readonly updatedAtMs: number;
}

export interface GlobalDictationActionResult {
  readonly ok: boolean;
  readonly state: GlobalDictationStateSnapshot;
  readonly blockedReason?: GlobalDictationBlockedReason;
  /** Returned only from explicit Settings test sessions, never cross-app fallback. */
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

export type GlobalDictationShortcutErrorCode =
  | "INVALID_FORMAT"
  | "RESERVED_SHORTCUT";

export const GLOBAL_DICTATION_IPC = {
  globalDictationGetSettings: "global-dictation.get-settings",
  globalDictationUpdateSettings: "global-dictation.update-settings",
  globalDictationGetState: "global-dictation.get-state",
  globalDictationStateEvent: "global-dictation.state.event",
  globalDictationStartTestSession: "global-dictation.start-test-session",
  globalDictationStopTestSession: "global-dictation.stop-test-session",
  globalDictationCancelSession: "global-dictation.cancel-session",
  globalDictationCopyLastDictation: "global-dictation.copy-last-dictation",
  globalDictationClearLastDictation: "global-dictation.clear-last-dictation",
  globalDictationOpenAccessibilitySettings:
    "global-dictation.open-accessibility-settings",
  globalDictationSetPreviewExpanded: "global-dictation.set-preview-expanded",
} as const;

export const GLOBAL_DICTATION_CAPSULE_IPC = {
  stateEvent: "global-dictation.capsule.state.event",
  languageChanged: "global-dictation.capsule.language.changed",
  toggleExpand: "global-dictation.capsule.toggle-expand",
  cancel: "global-dictation.capsule.cancel",
  copyLast: "global-dictation.capsule.copy-last",
} as const;

export interface DesktopGlobalDictationApi {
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
  setPreviewExpanded(expanded: boolean): Promise<GlobalDictationStateSnapshot>;
}
