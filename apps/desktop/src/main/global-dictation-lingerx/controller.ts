// Pure, strongly-typed Global Dictation controller & state machine
// (Anarlog Wave 2 PR-W2-B2). Zero runtime Electron imports — all OS probes,
// audio capture, ASR transport, clipboard, permissions, Escape key hook, and
// capsule UI are dependency-injected for 100% deterministic CI verification.

import { randomUUID } from "node:crypto";

import {
  DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
  DEFAULT_GLOBAL_DICTATION_MODE,
  GLOBAL_DICTATION_MAX_DURATION_MS,
  type GlobalDictationActionResult,
  type GlobalDictationBlockedReason,
  type GlobalDictationCopyResult,
  type GlobalDictationMode,
  type GlobalDictationNoticeCode,
  type GlobalDictationPermissionActionResult,
  type GlobalDictationPermissionsState,
  type GlobalDictationSettings,
  type GlobalDictationSettingsPatch,
  type GlobalDictationState,
  type GlobalDictationStateSnapshot,
  type GlobalDictationStopReason,
  type GlobalDictationTranscriptionDestination,
} from "../../shared/global-dictation-api.js";
import type { LanguageModule } from "../language.js";
import type { Module, ModuleContext } from "../modules.js";
import type { DesktopPermissionHost } from "../system-permissions.js";
import {
  GlobalDictationAsrError,
  type GlobalDictationAsrClient,
} from "./asr-client.js";
import {
  AudioCaptureError,
  type GlobalDictationAudioCapture,
  type GlobalDictationAudioCaptureSession,
} from "./audio-capture.js";
import type {
  GlobalDictationCapsulePayload,
  GlobalDictationCapsuleView,
} from "./capsule-window.js";
import {
  LastDictationMemoryBuffer,
  type GlobalDictationClipboard,
  type LastDictationMemoryBufferOptions,
} from "./memory-buffer.js";
import type {
  GlobalDictationFocusProbeResult,
  GlobalDictationPlatformProbe,
  GlobalDictationTextInjector,
} from "./platform-probes.js";
import {
  assertValidGlobalDictationShortcut,
  validateGlobalDictationShortcut,
} from "./shortcut-policy.js";

const ELAPSED_TICK_MS = 1_000;

export type { GlobalDictationAudioCapture, GlobalDictationAudioCaptureSession };

export interface GlobalDictationMeetingRecordingMonitor {
  isMeetingRecordingActive(): boolean;
  subscribe?(listener: (active: boolean) => void): () => void;
}

export interface GlobalDictationEscapeHook {
  register(onEscape: () => void): void;
  unregister(): void;
}

export interface GlobalDictationShortcutSyncTarget {
  syncGlobalDictationShortcut(): void;
}

export interface GlobalDictationControllerOptions {
  readonly platform?: NodeJS.Platform;
  readonly asrClient: GlobalDictationAsrClient;
  readonly platformProbe: GlobalDictationPlatformProbe;
  readonly textInjector: GlobalDictationTextInjector;
  readonly clipboard: GlobalDictationClipboard;
  readonly audioCapture: GlobalDictationAudioCapture;
  readonly capsuleView?: GlobalDictationCapsuleView;
  readonly permissions?: DesktopPermissionHost;
  readonly meetingRecordingMonitor?: GlobalDictationMeetingRecordingMonitor;
  readonly escapeHook?: GlobalDictationEscapeHook;
  readonly memoryBufferOptions?: LastDictationMemoryBufferOptions;
  /**
   * Optional upper duration bound override for deterministic tests; strictly
   * clamped to `[100, GLOBAL_DICTATION_MAX_DURATION_MS]` so production can
   * never exceed the 5-minute circuit breaker.
   */
  readonly maxDurationMs?: number;
  readonly now?: () => number;
}

interface ActiveSession {
  readonly id: string;
  readonly testSession: boolean;
  readonly startedAtMs: number;
  readonly abortController: AbortController;
  capture?: GlobalDictationAudioCaptureSession;
  captureStartPromise?: Promise<void>;
  circuitTimer?: ReturnType<typeof setTimeout>;
  elapsedTimer?: ReturnType<typeof setInterval>;
  finalizing: boolean;
  partialInFlight: boolean;
}

function defaultPermissionState(
  platform: NodeJS.Platform,
  probe: GlobalDictationPlatformProbe,
  permissions?: DesktopPermissionHost,
): GlobalDictationPermissionsState {
  if (platform === "darwin" && permissions) {
    const statuses = permissions.permissions.status();
    const accessibility =
      statuses.find((entry) => entry.id === "accessibility")?.state ??
      "unknown";
    const microphone =
      statuses.find((entry) => entry.id === "microphone")?.state ?? "unknown";
    return {
      platform,
      accessibility,
      microphone,
      secureInputProbeSupported: probe.secureInputProbeSupported,
      textInjectionSupported: probe.textInjectionSupported,
      accessibilityGuidanceRequired: accessibility !== "granted",
    };
  }

  return {
    platform,
    accessibility: platform === "darwin" ? "unknown" : "not_required",
    microphone: "granted",
    secureInputProbeSupported: probe.secureInputProbeSupported,
    textInjectionSupported: probe.textInjectionSupported,
    accessibilityGuidanceRequired: platform === "darwin",
  };
}

function isNoAudioInputDeviceError(error: unknown): boolean {
  if (error instanceof AudioCaptureError) {
    return error.code === "no_audio_input_device";
  }
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "no_audio_input_device"
  );
}

function noticeCodeForBlockedReason(
  reason: GlobalDictationBlockedReason,
): GlobalDictationNoticeCode {
  switch (reason) {
    case "meeting_recording_active":
      return "meeting_recording_active";
    case "secure_text_field":
      return "secure_text_field";
    case "accessibility_permission_missing":
      return "accessibility_permission_missing";
    case "microphone_permission_missing":
      return "microphone_permission_missing";
    case "no_audio_input_device":
      return "no_audio_input_device";
    case "focus_lost":
      return "focus_lost";
    case "no_editable_target":
      return "no_editable_target";
    case "clipboard_preserve_failed":
      return "clipboard_preserve_failed";
    case "injection_failed":
      return "injection_failed";
    case "max_duration_reached":
      return "max_duration_reached";
    case "shortcut_reserved":
    case "shortcut_conflict":
      return "shortcut_conflict";
    case "asr_unavailable":
      return "asr_unavailable";
    case "airgap_cloud_blocked":
      return "airgap_cloud_blocked";
    default: {
      const _exhaustive: never = reason;
      return _exhaustive;
    }
  }
}

export class GlobalDictationController implements Module {
  readonly name = "GlobalDictation";
  readonly dependsOn: readonly string[] = [];

  readonly #platform: NodeJS.Platform;
  readonly #asrClient: GlobalDictationAsrClient;
  readonly #platformProbe: GlobalDictationPlatformProbe;
  readonly #textInjector: GlobalDictationTextInjector;
  readonly #clipboard: GlobalDictationClipboard;
  readonly #audioCapture: GlobalDictationAudioCapture;
  readonly #capsuleView?: GlobalDictationCapsuleView;
  readonly #permissions?: DesktopPermissionHost;
  readonly #meetingRecordingMonitor?: GlobalDictationMeetingRecordingMonitor;
  readonly #escapeHook?: GlobalDictationEscapeHook;
  readonly #memoryBuffer: LastDictationMemoryBuffer;
  readonly #maxDurationMs: number;
  readonly #now: () => number;

  #ctx: ModuleContext | undefined;
  readonly #unsubscribe: (() => void)[] = [];
  readonly #pendingTeardowns = new Set<Promise<void>>();

  #settings: GlobalDictationSettings = {
    enabled: false,
    mode: DEFAULT_GLOBAL_DICTATION_MODE,
    shortcut: DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
    livePreviewEnabled: true,
    autoInject: true,
  };
  #shortcutRegistered = false;
  #shortcutConflict = false;
  #meetingRecordingActive = false;

  #state: GlobalDictationState = "disabled";
  #activeSession: ActiveSession | null = null;
  #previewText = "";
  #previewExpanded = false;
  #transcriptionDestination: GlobalDictationTranscriptionDestination = "local";
  #providerLabel = "Local ASR";
  #providerEngine: string | null = null;
  #elapsedMs = 0;
  #blockedReason: GlobalDictationBlockedReason | null = null;
  #stopReason: GlobalDictationStopReason | null = null;
  #noticeCode: GlobalDictationNoticeCode | null = null;
  #noticeMessage: string | null = null;
  #capsuleVisible = false;
  #escapeHookRegistered = false;
  #disposed = false;

  constructor(options: GlobalDictationControllerOptions) {
    this.#platform = options.platform ?? options.platformProbe.platform;
    this.#asrClient = options.asrClient;
    this.#platformProbe = options.platformProbe;
    this.#textInjector = options.textInjector;
    this.#clipboard = options.clipboard;
    this.#audioCapture = options.audioCapture;
    this.#capsuleView = options.capsuleView;
    this.#permissions = options.permissions;
    this.#meetingRecordingMonitor = options.meetingRecordingMonitor;
    this.#escapeHook = options.escapeHook;
    this.#memoryBuffer = new LastDictationMemoryBuffer(
      options.memoryBufferOptions,
    );
    const requestedMax =
      options.maxDurationMs ?? GLOBAL_DICTATION_MAX_DURATION_MS;
    this.#maxDurationMs = Math.min(
      GLOBAL_DICTATION_MAX_DURATION_MS,
      Math.max(100, Math.round(requestedMax)),
    );
    this.#now = options.now ?? (() => Date.now());
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#disposed = false;
    this.#loadSettingsFromConfig();

    this.#meetingRecordingActive =
      this.#meetingRecordingMonitor?.isMeetingRecordingActive() ?? false;
    if (this.#meetingRecordingMonitor?.subscribe) {
      this.#unsubscribe.push(
        this.#meetingRecordingMonitor.subscribe((active) => {
          this.setMeetingRecordingActive(active);
        }),
      );
    }
    this.#unsubscribe.push(
      ctx.bus.on("meeting-recording.changed", (active) => {
        this.setMeetingRecordingActive(active);
      }),
    );

    const languageModule = this.#optionalLanguageModule(ctx);
    if (languageModule) {
      this.#capsuleView?.setLanguage?.(languageModule.current());
    }
    this.#unsubscribe.push(
      ctx.bus.on("language.changed", (language) => {
        this.#capsuleView?.setLanguage?.(language);
      }),
    );

    if (this.#settings.enabled) {
      this.#state = this.#meetingRecordingActive ? "blocked" : "idle";
      this.#blockedReason = this.#meetingRecordingActive
        ? "meeting_recording_active"
        : null;
      this.#setNotice(
        this.#meetingRecordingActive ? "meeting_recording_active" : null,
        this.#meetingRecordingActive
          ? "Global dictation is paused while a meeting recording is active."
          : null,
      );
    } else {
      this.#state = "disabled";
      this.#blockedReason = null;
      this.#setNotice(null, null);
    }

    await this.#refreshRouteMetadata().catch(() => undefined);
    this.#emitState();
  }

  async stop(): Promise<void> {
    await this.dispose();
  }

  /**
   * Async shutdown entry point: immediately cancels active capture, wipes the
   * RAM-only dictation buffer, and awaits full in-flight start + child process
   * (`SIGTERM -> SIGKILL`) teardown before resolving.
   */
  async dispose(): Promise<void> {
    this.zeroizeAndDispose();
    await this.#awaitPendingTeardowns();
  }

  /**
   * Immediately aborts any active capture, unregisters temporary hooks,
   * destroys the floating capsule, and wipes the RAM-only dictation buffer.
   * Safe to invoke from `before-quit`, `will-quit`, and `ModuleHost.stop()`.
   */
  zeroizeAndDispose(): void {
    this.#disposed = true;
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#abortActiveSession("disposed");
    this.#memoryBuffer.zeroize();
    this.#previewText = "";
    this.#previewExpanded = false;
    this.#elapsedMs = 0;
    this.#blockedReason = null;
    this.#setNotice(null, null);
    this.#state = this.#settings.enabled ? "idle" : "disabled";
    this.#capsuleVisible = false;
    this.#capsuleView?.hide();
    this.#capsuleView?.destroy();
    this.#disposePlatformProbe();
    this.#syncEscapeHook();
    this.#emitState();
  }

  getSettings(): GlobalDictationSettings {
    return { ...this.#settings };
  }

  updateSettings(patch: GlobalDictationSettingsPatch): GlobalDictationSettings {
    const nextEnabled = patch.enabled ?? this.#settings.enabled;
    const nextMode: GlobalDictationMode = patch.mode ?? this.#settings.mode;
    const nextLivePreview =
      patch.livePreviewEnabled ?? this.#settings.livePreviewEnabled;
    const nextAutoInject = patch.autoInject ?? this.#settings.autoInject;

    let nextShortcut = this.#settings.shortcut;
    if (patch.shortcut === null) {
      nextShortcut = DEFAULT_GLOBAL_DICTATION_ACCELERATOR;
    } else if (patch.shortcut !== undefined) {
      nextShortcut = assertValidGlobalDictationShortcut(patch.shortcut);
    }

    const wasEnabled = this.#settings.enabled;
    this.#settings = {
      enabled: nextEnabled,
      mode: nextMode,
      shortcut: nextShortcut,
      livePreviewEnabled: nextLivePreview,
      autoInject: nextAutoInject,
    };

    // Persist ONLY non-sensitive preferences — never previewText or RAM buffer.
    this.#ctx?.config.update({
      globalDictation: {
        enabled: this.#settings.enabled,
        mode: this.#settings.mode,
        shortcut: this.#settings.shortcut,
        livePreviewEnabled: this.#settings.livePreviewEnabled,
        autoInject: this.#settings.autoInject,
      },
    });

    if (!nextEnabled) {
      // Guard 4: disabling dictation MUST immediately cancel active capture and
      // zeroize the RAM-only last dictation buffer.
      this.#abortActiveSession("disabled");
      this.#memoryBuffer.zeroize();
      this.#previewText = "";
      this.#previewExpanded = false;
      this.#elapsedMs = 0;
      this.#blockedReason = null;
      this.#setNotice(null, null);
      this.#state = "disabled";
      this.#hideCapsule();
    } else if (!wasEnabled && nextEnabled) {
      if (this.#isMeetingRecordingActiveNow()) {
        this.#state = "blocked";
        this.#blockedReason = "meeting_recording_active";
        this.#setNotice(
          "meeting_recording_active",
          "Global dictation is paused while a meeting recording is active.",
        );
      } else {
        this.#state = "idle";
        this.#blockedReason = null;
        this.#setNotice(null, null);
      }
      void this.#refreshRouteMetadata().catch(() => undefined);
    }

    this.#syncGlobalShortcutModule();
    this.#emitState();
    return this.getSettings();
  }

  getState(): GlobalDictationStateSnapshot {
    const permissions = defaultPermissionState(
      this.#platform,
      this.#platformProbe,
      this.#permissions,
    );
    const active = this.#activeSession;
    const exposePreview =
      active !== null &&
      (this.#settings.livePreviewEnabled || active.testSession);

    return {
      state: this.#state,
      enabled: this.#settings.enabled,
      mode: this.#settings.mode,
      shortcut: this.#settings.shortcut,
      defaultShortcut: DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
      shortcutRegistered: this.#shortcutRegistered,
      shortcutConflict: this.#shortcutConflict,
      livePreviewEnabled: this.#settings.livePreviewEnabled,
      autoInject: this.#settings.autoInject,
      testSession: active?.testSession ?? false,
      activeSessionId: active?.id ?? null,
      // Never leak buffered fallback text into broadcast status snapshots.
      previewText: exposePreview ? this.#previewText : "",
      previewExpanded: this.#previewExpanded,
      transcriptionDestination: this.#transcriptionDestination,
      providerLabel: this.#providerLabel,
      providerEngine: this.#providerEngine,
      elapsedMs: this.#elapsedMs,
      maxDurationMs: this.#maxDurationMs,
      hasLastDictation: this.#memoryBuffer.hasValue(),
      lastDictationCharCount: this.#memoryBuffer.charCount(),
      blockedReason: this.#blockedReason,
      stopReason: this.#stopReason,
      noticeCode: this.#noticeCode,
      noticeMessage: this.#noticeMessage,
      permissions,
      capsuleVisible: this.#isCapsuleVisible(),
      updatedAtMs: this.#now(),
    };
  }

  setShortcutRegistrationStatus(registered: boolean, conflict: boolean): void {
    this.#shortcutRegistered = registered;
    this.#shortcutConflict = conflict;
    if (this.#settings.enabled && conflict && this.#state === "idle") {
      this.#blockedReason = "shortcut_conflict";
      this.#setNotice(
        "shortcut_conflict",
        "The configured global dictation shortcut conflicts with another binding.",
      );
    } else if (!conflict && this.#blockedReason === "shortcut_conflict") {
      this.#blockedReason = null;
      this.#setNotice(null, null);
    }
    this.#emitState();
  }

  setMeetingRecordingActive(active: boolean): void {
    const changed = this.#meetingRecordingActive !== active;
    this.#meetingRecordingActive = active;

    if (active) {
      // Guard 2: immediately preempt any active dictation session without
      // injecting partial text.
      if (this.#activeSession) {
        this.#abortActiveSession("meeting_recording_active");
        this.#previewText = "";
        this.#state = "blocked";
        this.#blockedReason = "meeting_recording_active";
        this.#setNotice(
          "meeting_recording_started",
          "Global dictation paused because a meeting recording started.",
        );
        this.#syncCapsule("update");
        this.#emitState();
        this.#ctx?.log.info("global_dictation.preempted_by_meeting", {
          reason: "meeting_recording_active",
        });
        return;
      }
      if (this.#settings.enabled && changed) {
        this.#state = "blocked";
        this.#blockedReason = "meeting_recording_active";
        this.#setNotice(
          "meeting_recording_active",
          "Global dictation is paused while a meeting recording is active.",
        );
        this.#syncCapsule("update");
        this.#emitState();
      }
      return;
    }

    if (
      changed &&
      this.#settings.enabled &&
      this.#state === "blocked" &&
      this.#blockedReason === "meeting_recording_active"
    ) {
      this.#state = "idle";
      this.#blockedReason = null;
      this.#setNotice(null, null);
      this.#hideCapsule();
      this.#emitState();
    }
  }

  /**
   * Entry point invoked by Electron's `globalShortcut.register` callback.
   * In `hands_free` mode, toggles start/finalize cleanly.
   * In `hold_to_talk` mode without a separate native keyup hook, starts on
   * first trigger and allows a second trigger to finalize so users are never
   * trapped in an unclosable session.
   */
  async handleShortcutTriggered(): Promise<GlobalDictationActionResult> {
    if (!this.#settings.enabled) {
      return {
        ok: false,
        state: this.getState(),
        error: "Global dictation is disabled.",
      };
    }
    if (this.#activeSession && this.#state === "listening") {
      return await this.#finalizeActiveSession(
        this.#settings.mode === "hands_free" ? "user_toggle" : "user_release",
      );
    }
    return await this.handleShortcutPress();
  }

  async handleShortcutPress(options?: {
    readonly repeat?: boolean;
  }): Promise<GlobalDictationActionResult> {
    if (!this.#settings.enabled) {
      return {
        ok: false,
        state: this.getState(),
        error: "Global dictation is disabled.",
      };
    }

    if (this.#settings.mode === "hold_to_talk") {
      if (options?.repeat && this.#activeSession) {
        return { ok: true, state: this.getState() };
      }
      if (this.#activeSession) {
        return { ok: true, state: this.getState() };
      }
      return await this.#startSession({ testSession: false });
    }

    // hands_free mode: first press starts capture, second press finalizes.
    if (this.#activeSession && this.#state === "listening") {
      return await this.#finalizeActiveSession("user_toggle");
    }
    if (this.#activeSession) {
      return { ok: true, state: this.getState() };
    }
    return await this.#startSession({ testSession: false });
  }

  async handleShortcutRelease(): Promise<GlobalDictationActionResult> {
    if (!this.#activeSession || this.#state !== "listening") {
      return { ok: true, state: this.getState() };
    }
    if (this.#settings.mode !== "hold_to_talk") {
      return { ok: true, state: this.getState() };
    }
    return await this.#finalizeActiveSession("user_release");
  }

  async startTestSession(): Promise<GlobalDictationActionResult> {
    if (this.#activeSession || this.#pendingTeardowns.size > 0) {
      this.#abortActiveSession("user_escape");
      await this.#awaitPendingTeardowns();
    }
    return await this.#startSession({ testSession: true });
  }

  async stopTestSession(): Promise<GlobalDictationActionResult> {
    if (!this.#activeSession || !this.#activeSession.testSession) {
      return { ok: true, state: this.getState() };
    }
    return await this.#finalizeActiveSession("user_toggle");
  }

  async cancelSession(
    reason: Extract<
      GlobalDictationStopReason,
      "user_escape" | "disabled" | "disposed"
    > = "user_escape",
  ): Promise<GlobalDictationActionResult> {
    const hadActiveSession = this.#activeSession !== null;
    this.#abortActiveSession(reason);
    this.#previewText = "";
    this.#elapsedMs = 0;
    if (
      reason === "user_escape" &&
      !hadActiveSession &&
      this.#settings.enabled &&
      this.#isMeetingRecordingActiveNow()
    ) {
      this.#state = "blocked";
      this.#blockedReason = "meeting_recording_active";
      this.#setNotice(
        "meeting_recording_active",
        "Global dictation is paused while a meeting recording is active.",
      );
    } else {
      this.#blockedReason = null;
      this.#setNotice(
        reason === "user_escape" ? "dictation_cancelled" : null,
        reason === "user_escape" ? "Dictation cancelled." : null,
      );
      this.#state = this.#settings.enabled ? "idle" : "disabled";
    }
    this.#hideCapsule();
    this.#emitState();
    await this.#awaitPendingTeardowns();
    return { ok: true, state: this.getState() };
  }

  /**
   * Called by the Electron capsule host when the overlay window closes or its
   * renderer exits unexpectedly so active dictation work is aborted cleanly
   * without double-closing the window and the temporary Escape shortcut is
   * released.
   */
  handleCapsuleClosed(): void {
    this.#capsuleVisible = false;
    if (this.#disposed) {
      this.#syncEscapeHook();
      return;
    }

    const hasActiveWork =
      this.#activeSession !== null ||
      this.#state === "listening" ||
      this.#state === "transcribing" ||
      this.#state === "injecting";
    if (hasActiveWork) {
      this.#abortActiveSession("user_escape");
      this.#previewText = "";
      this.#elapsedMs = 0;
      if (this.#settings.enabled && this.#isMeetingRecordingActiveNow()) {
        this.#state = "blocked";
        this.#blockedReason = "meeting_recording_active";
        this.#setNotice(
          "meeting_recording_active",
          "Global dictation is paused while a meeting recording is active.",
        );
      } else {
        this.#blockedReason = null;
        this.#setNotice("dictation_cancelled", "Dictation cancelled.");
        this.#state = this.#settings.enabled ? "idle" : "disabled";
      }
    }

    this.#syncEscapeHook();
    this.#emitState();
  }

  /**
   * Called by the Electron capsule host when the native overlay window hides
   * or reappears without closing (for example across desktop space switches).
   * Transient hides release the Escape hook for non-active fallback/blocked
   * capsules without aborting active dictation work, and native re-shows
   * resynchronize visibility, latest state payload, and Escape.
   */
  handleCapsuleVisibilityChanged(visible: boolean): void {
    if (this.#disposed) {
      this.#capsuleVisible = false;
      this.#syncEscapeHook();
      return;
    }

    if (!visible) {
      this.#capsuleVisible = false;
      this.#syncEscapeHook();
      this.#emitState();
      return;
    }

    if (!this.#capsuleAllowedForCurrentState()) {
      this.#hideCapsule();
      this.#emitState();
      return;
    }

    this.#capsuleVisible = Boolean(this.#capsuleView?.isVisible());
    this.#syncCapsule("update");
    if (!this.#capsuleView) {
      this.#syncEscapeHook();
    }
    this.#emitState();
  }

  async copyLastDictation(): Promise<GlobalDictationCopyResult> {
    const result = await this.#memoryBuffer.copyToClipboard(this.#clipboard);
    this.#ctx?.log.info("global_dictation.copy_last", {
      ok: result.ok,
      char_count: result.copiedChars,
    });
    return result;
  }

  clearLastDictation(): GlobalDictationStateSnapshot {
    this.#memoryBuffer.zeroize();
    this.#previewText = "";
    if (this.#state === "fallback_memory_only") {
      this.#state = this.#settings.enabled ? "idle" : "disabled";
      this.#blockedReason = null;
      this.#setNotice(null, null);
      this.#hideCapsule();
    } else if (this.#isCapsuleVisible()) {
      this.#syncCapsule("update");
    }
    this.#emitState();
    return this.getState();
  }

  setPreviewExpanded(expanded: boolean): GlobalDictationStateSnapshot {
    this.#previewExpanded = Boolean(expanded);
    this.#capsuleView?.setExpanded(this.#previewExpanded);
    if (this.#isCapsuleVisible()) {
      this.#syncCapsule("update");
    }
    this.#emitState();
    return this.getState();
  }

  async openAccessibilitySettings(): Promise<GlobalDictationPermissionActionResult> {
    if (this.#permissions) {
      try {
        await this.#permissions.permissions.openSettings("accessibility");
        const permissions = defaultPermissionState(
          this.#platform,
          this.#platformProbe,
          this.#permissions,
        );
        this.#emitState();
        return { ok: true, opened: true, permissions };
      } catch {
        const permissions = defaultPermissionState(
          this.#platform,
          this.#platformProbe,
          this.#permissions,
        );
        return {
          ok: false,
          opened: false,
          permissions,
          error: "Could not open System Settings for Accessibility.",
        };
      }
    }

    const permissions = defaultPermissionState(
      this.#platform,
      this.#platformProbe,
      this.#permissions,
    );
    return {
      ok: true,
      opened: false,
      permissions,
    };
  }

  #isMeetingRecordingActiveNow(): boolean {
    if (this.#meetingRecordingActive) return true;
    return this.#meetingRecordingMonitor?.isMeetingRecordingActive() ?? false;
  }

  #loadSettingsFromConfig(): void {
    const saved = this.#ctx?.config.get().globalDictation;
    if (!saved) {
      this.#settings = {
        enabled: false,
        mode: DEFAULT_GLOBAL_DICTATION_MODE,
        shortcut: DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
        livePreviewEnabled: true,
        autoInject: true,
      };
      return;
    }
    const validated = validateGlobalDictationShortcut(saved.shortcut);
    this.#settings = {
      enabled: Boolean(saved.enabled),
      mode: saved.mode === "hands_free" ? "hands_free" : "hold_to_talk",
      shortcut: validated.ok
        ? validated.accelerator
        : DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
      livePreviewEnabled: saved.livePreviewEnabled !== false,
      autoInject: saved.autoInject !== false,
    };
  }

  #optionalLanguageModule(ctx: ModuleContext): LanguageModule | undefined {
    try {
      return ctx.get<LanguageModule>("Language");
    } catch {
      // Language module may be absent in isolated controller tests.
      return undefined;
    }
  }

  #syncGlobalShortcutModule(): void {
    if (!this.#ctx) return;
    try {
      this.#ctx
        .get<Module & GlobalDictationShortcutSyncTarget>("GlobalShortcut")
        .syncGlobalDictationShortcut();
    } catch {
      // GlobalShortcut module may be absent in isolated controller tests.
    }
  }

  async #refreshRouteMetadata(signal?: AbortSignal): Promise<void> {
    try {
      const route = await this.#asrClient.resolveRoute(signal);
      this.#transcriptionDestination = route.transcriptionDestination;
      this.#providerLabel = route.providerLabel;
      this.#providerEngine = route.providerEngine ?? null;
    } catch {
      // Keep last known honest destination metadata.
    }
  }

  async #startSession(options: {
    readonly testSession: boolean;
  }): Promise<GlobalDictationActionResult> {
    if (this.#disposed) {
      return {
        ok: false,
        state: this.getState(),
        error: "Global dictation is shutting down.",
      };
    }

    // Guard 2: Mutual exclusion with active meeting recording.
    if (this.#isMeetingRecordingActiveNow()) {
      this.#state = "blocked";
      this.#blockedReason = "meeting_recording_active";
      this.#stopReason = null;
      this.#setNotice(
        "meeting_recording_active",
        "Global dictation is paused while a meeting recording is active.",
      );
      this.#syncCapsule("show");
      this.#emitState();
      this.#ctx?.log.info("global_dictation.blocked", {
        reason: "meeting_recording_active",
        test_session: options.testSession,
      });
      return {
        ok: false,
        state: this.getState(),
        blockedReason: "meeting_recording_active",
        error: this.#noticeMessage!,
      };
    }

    // Check microphone permission before starting capture on macOS.
    const perms = defaultPermissionState(
      this.#platform,
      this.#platformProbe,
      this.#permissions,
    );
    if (perms.microphone === "denied") {
      this.#state = "blocked";
      this.#blockedReason = "microphone_permission_missing";
      this.#stopReason = null;
      this.#setNotice(
        "microphone_permission_missing",
        "Grant Microphone permission in System Settings to use Global Dictation.",
      );
      this.#syncCapsule("show");
      this.#emitState();
      return {
        ok: false,
        state: this.getState(),
        blockedReason: "microphone_permission_missing",
        error: this.#noticeMessage!,
      };
    }

    const abortController = new AbortController();
    const session: ActiveSession = {
      id: `dict_${randomUUID()}`,
      testSession: options.testSession,
      startedAtMs: this.#now(),
      abortController,
      finalizing: false,
      partialInFlight: false,
    };

    this.#activeSession = session;
    this.#previewText = "";
    this.#elapsedMs = 0;
    this.#blockedReason = null;
    this.#stopReason = null;
    this.#setNotice(null, null);
    this.#state = "listening";

    await this.#refreshRouteMetadata(abortController.signal);
    if (this.#activeSession !== session || abortController.signal.aborted) {
      return { ok: false, state: this.getState() };
    }

    // Re-check Guard 2 after async route resolution in case meeting recording
    // started concurrently.
    if (this.#isMeetingRecordingActiveNow()) {
      this.#abortActiveSession("meeting_recording_active");
      this.#state = "blocked";
      this.#blockedReason = "meeting_recording_active";
      this.#setNotice(
        "meeting_recording_started",
        "Global dictation paused because a meeting recording started.",
      );
      this.#syncCapsule("show");
      this.#emitState();
      return {
        ok: false,
        state: this.getState(),
        blockedReason: "meeting_recording_active",
        error: this.#noticeMessage!,
      };
    }

    // Register Esc cancel/dismissal hook while session or capsule is active.
    this.#syncEscapeHook();

    // Guard 1: Hard 5-minute auto-circuit-breaker timer.
    session.circuitTimer = setTimeout(() => {
      if (this.#activeSession !== session || session.finalizing) return;
      this.#elapsedMs = this.#maxDurationMs;
      this.#ctx?.log.info("global_dictation.circuit_breaker_triggered", {
        max_duration_ms: this.#maxDurationMs,
      });
      void this.#finalizeActiveSession("max_duration_reached");
    }, this.#maxDurationMs);

    session.elapsedTimer = setInterval(() => {
      if (this.#activeSession !== session) return;
      this.#elapsedMs = Math.min(
        this.#maxDurationMs,
        Math.max(0, this.#now() - session.startedAtMs),
      );
      this.#syncCapsule("update");
      this.#emitState();
    }, ELAPSED_TICK_MS);

    let startFailed = false;
    let startError: unknown;
    const startPromise = (async (): Promise<void> => {
      try {
        const startedCapture = await this.#audioCapture.start({
          signal: abortController.signal,
          shouldSamplePartial: () =>
            this.#activeSession === session &&
            !session.finalizing &&
            !session.partialInFlight &&
            !session.abortController.signal.aborted &&
            (this.#settings.livePreviewEnabled || session.testSession),
          onPartialAudio: (wavChunk, elapsedMs) => {
            if (this.#activeSession !== session || session.finalizing) {
              wavChunk.fill(0);
              return;
            }
            this.#elapsedMs = Math.min(
              this.#maxDurationMs,
              Math.max(0, elapsedMs),
            );
            if (!this.#settings.livePreviewEnabled && !session.testSession) {
              wavChunk.fill(0);
              return;
            }
            void this.#handlePartialAudio(session, wavChunk);
          },
          onError: (error) => {
            if (this.#activeSession !== session) return;
            this.#ctx?.log.warn("global_dictation.audio_capture_error", {
              error: error.message,
            });
            this.#abortActiveSession("error");
            this.#previewText = "";
            this.#state = "blocked";
            this.#blockedReason = "asr_unavailable";
            this.#setNotice(
              "audio_capture_stopped",
              "Microphone audio capture stopped unexpectedly.",
            );
            this.#syncCapsule("update");
            this.#emitState();
          },
        });
        // If cancel/preempt/disable/dispose ran while start() was in flight,
        // tear down and await full child exit BEFORE this start promise settles.
        if (this.#activeSession !== session || abortController.signal.aborted) {
          await this.#teardownCaptureSession(startedCapture);
          return;
        }
        session.capture = startedCapture;
      } catch (error) {
        if (!abortController.signal.aborted) {
          this.#ctx?.log.warn("global_dictation.audio_capture_start_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        startError = error;
        startFailed = true;
      }
    })();
    session.captureStartPromise = startPromise;
    void this.#trackTeardown(startPromise);

    await startPromise;

    if (this.#activeSession !== session || abortController.signal.aborted) {
      if (session.capture) {
        const lateTeardown = this.#trackTeardown(
          this.#teardownCaptureSession(session.capture),
        );
        await lateTeardown;
      }
      return { ok: false, state: this.getState() };
    }

    if (startFailed || !session.capture) {
      this.#abortActiveSession("error");
      this.#state = "blocked";
      if (isNoAudioInputDeviceError(startError)) {
        this.#blockedReason = "no_audio_input_device";
        this.#setNotice(
          "no_audio_input_device",
          "No microphone detected. Connect or enable an audio input device in system sound settings and try again.",
        );
      } else if (perms.microphone !== "granted") {
        this.#blockedReason = "microphone_permission_missing";
        this.#setNotice(
          "microphone_permission_missing",
          "Grant Microphone permission in System Settings to use Global Dictation.",
        );
      } else {
        this.#blockedReason = "asr_unavailable";
        this.#setNotice(
          "audio_capture_start_failed",
          "Could not start microphone capture.",
        );
      }
      this.#syncCapsule("show");
      this.#emitState();
      return {
        ok: false,
        state: this.getState(),
        blockedReason: this.#blockedReason,
        error: this.#noticeMessage ?? "Could not start microphone capture.",
      };
    }

    this.#syncCapsule("show");
    this.#emitState();
    this.#ctx?.log.info("global_dictation.session_started", {
      mode: this.#settings.mode,
      test_session: session.testSession,
      destination: this.#transcriptionDestination,
      provider_label: this.#providerLabel,
    });
    return { ok: true, state: this.getState() };
  }

  async #handlePartialAudio(
    session: ActiveSession,
    wavChunk: Buffer,
  ): Promise<void> {
    if (
      this.#activeSession !== session ||
      session.finalizing ||
      session.partialInFlight ||
      session.abortController.signal.aborted ||
      wavChunk.byteLength === 0
    ) {
      wavChunk.fill(0);
      return;
    }
    session.partialInFlight = true;
    try {
      const result = await this.#asrClient.transcribe({
        wav: wavChunk,
        partial: true,
        signal: session.abortController.signal,
      });
      if (
        this.#activeSession !== session ||
        session.finalizing ||
        session.abortController.signal.aborted
      ) {
        return;
      }
      this.#transcriptionDestination = result.transcriptionDestination;
      this.#providerLabel = result.providerLabel;
      this.#providerEngine = result.providerEngine ?? null;
      if (result.text) {
        this.#previewText = result.text;
      }
      this.#syncCapsule("update");
      this.#emitState();
    } catch {
      // Partial failures are non-fatal; final decode still runs on release.
    } finally {
      wavChunk.fill(0);
      session.partialInFlight = false;
    }
  }

  async #finalizeActiveSession(
    reason: Extract<
      GlobalDictationStopReason,
      "user_release" | "user_toggle" | "max_duration_reached"
    >,
  ): Promise<GlobalDictationActionResult> {
    const session = this.#activeSession;
    if (!session || session.finalizing) {
      return { ok: true, state: this.getState() };
    }
    session.finalizing = true;
    this.#clearSessionTimers(session);
    this.#stopReason = reason;
    this.#elapsedMs = Math.min(
      this.#maxDurationMs,
      Math.max(this.#elapsedMs, this.#now() - session.startedAtMs),
    );
    this.#state = "transcribing";
    this.#syncCapsule("update");
    this.#emitState();

    if (!session.capture && session.captureStartPromise) {
      // Finalized before audio capture finished starting (e.g. a very quick
      // hold-to-talk tap). Abort the in-flight startup and await full teardown
      // so no recorder child can leak.
      session.abortController.abort();
      await session.captureStartPromise.catch(() => undefined);
      if (session.capture) {
        await this.#trackTeardown(
          this.#teardownCaptureSession(session.capture),
        );
      }
      if (this.#activeSession !== session) {
        return { ok: false, state: this.getState() };
      }
      this.#activeSession = null;
      this.#previewText = "";
      this.#state = this.#settings.enabled ? "idle" : "disabled";
      this.#blockedReason =
        reason === "max_duration_reached" ? "max_duration_reached" : null;
      this.#setNotice(
        reason === "max_duration_reached" ? "max_duration_reached" : null,
        reason === "max_duration_reached"
          ? "Dictation stopped automatically after the 5-minute limit."
          : null,
      );
      this.#hideCapsule();
      this.#emitState();
      return { ok: true, state: this.getState() };
    }

    let wav: Buffer | null = null;
    if (session.capture) {
      const stopCapture = session.capture.stop();
      void this.#trackTeardown(
        stopCapture.then(
          () => undefined,
          () => undefined,
        ),
      );
      try {
        wav = await stopCapture;
      } catch {
        wav = null;
      }
    }

    let finalText = "";
    try {
      // Re-check if cancelled/preempted/disabled while stopping capture.
      if (
        this.#activeSession !== session ||
        session.abortController.signal.aborted
      ) {
        return { ok: false, state: this.getState() };
      }

      if (this.#isMeetingRecordingActiveNow()) {
        this.#abortActiveSession("meeting_recording_active");
        this.#previewText = "";
        this.#state = "blocked";
        this.#blockedReason = "meeting_recording_active";
        this.#setNotice(
          "meeting_recording_started",
          "Global dictation paused because a meeting recording started.",
        );
        this.#syncCapsule("update");
        this.#emitState();
        return {
          ok: false,
          state: this.getState(),
          blockedReason: "meeting_recording_active",
          error: this.#noticeMessage!,
        };
      }

      if (wav && wav.byteLength > 0) {
        try {
          const result = await this.#asrClient.transcribe({
            wav,
            partial: false,
            signal: session.abortController.signal,
          });
          if (
            this.#activeSession !== session ||
            session.abortController.signal.aborted
          ) {
            return { ok: false, state: this.getState() };
          }
          this.#transcriptionDestination = result.transcriptionDestination;
          this.#providerLabel = result.providerLabel;
          this.#providerEngine = result.providerEngine ?? null;
          finalText = result.text.trim();
        } catch (error) {
          if (
            this.#activeSession !== session ||
            session.abortController.signal.aborted
          ) {
            return { ok: false, state: this.getState() };
          }
          const blockedReason: GlobalDictationBlockedReason =
            error instanceof GlobalDictationAsrError &&
            error.code === "airgap_cloud_blocked"
              ? "airgap_cloud_blocked"
              : "asr_unavailable";
          this.#activeSession = null;
          this.#previewText = "";
          this.#state = "blocked";
          this.#blockedReason = blockedReason;
          this.#setNotice(
            blockedReason === "airgap_cloud_blocked"
              ? "airgap_cloud_blocked"
              : "asr_unavailable",
            error instanceof GlobalDictationAsrError
              ? error.message
              : "Speech transcription failed.",
          );
          this.#syncCapsule("update");
          this.#emitState();
          return {
            ok: false,
            state: this.getState(),
            blockedReason,
            error: this.#noticeMessage!,
          };
        }
      }
    } finally {
      wav?.fill(0);
    }

    // If capture stopped silently with no speech, return cleanly to idle.
    if (!finalText) {
      this.#activeSession = null;
      this.#previewText = "";
      this.#state = this.#settings.enabled ? "idle" : "disabled";
      this.#blockedReason =
        reason === "max_duration_reached" ? "max_duration_reached" : null;
      this.#setNotice(
        reason === "max_duration_reached" ? "max_duration_reached" : null,
        reason === "max_duration_reached"
          ? "Dictation stopped automatically after the 5-minute limit."
          : null,
      );
      this.#hideCapsule();
      this.#emitState();
      return { ok: true, state: this.getState() };
    }

    // Test sessions never inject OS keystrokes into external apps.
    if (session.testSession) {
      this.#previewText = "";
      this.#memoryBuffer.store(finalText, {
        storedAtMs: this.#now(),
        reason: "no_editable_target",
      });
      this.#activeSession = null;
      this.#state = this.#settings.enabled ? "idle" : "disabled";
      this.#blockedReason =
        reason === "max_duration_reached" ? "max_duration_reached" : null;
      this.#setNotice(
        reason === "max_duration_reached"
          ? "test_dictation_max_duration"
          : "test_dictation_finished",
        reason === "max_duration_reached"
          ? "Test dictation stopped automatically after the 5-minute limit."
          : "Test dictation finished. Copy your last dictation if needed.",
      );
      this.#hideCapsule();
      this.#emitState();
      return {
        ok: true,
        state: this.getState(),
        testTranscript: finalText,
      };
    }

    // When autoInject is disabled by user preference, store strictly in RAM
    // fallback buffer without injecting keystrokes.
    if (!this.#settings.autoInject) {
      return this.#enterMemoryFallback(
        finalText,
        "no_editable_target",
        "Auto-insert is off. Copy your last dictation when ready.",
        "auto_inject_disabled",
      );
    }

    // Guard 3 & Guard 4: Verify permissions and probe focused field fail-closed
    // BEFORE invoking text injection.
    this.#state = "injecting";
    this.#syncCapsule("update");
    this.#emitState();

    const perms = defaultPermissionState(
      this.#platform,
      this.#platformProbe,
      this.#permissions,
    );
    if (this.#platform === "darwin" && perms.accessibility !== "granted") {
      return this.#enterMemoryFallback(
        finalText,
        "accessibility_permission_missing",
        "Grant Accessibility permission in System Settings to insert text directly, or copy your last dictation.",
        "accessibility_permission_missing",
      );
    }

    let probeResult: GlobalDictationFocusProbeResult;
    try {
      probeResult = await this.#platformProbe.probeFocusTarget(
        session.abortController.signal,
      );
    } catch {
      // Fail-closed: treat probe throw as unsafe / secure field.
      probeResult = {
        status: "probe_error",
        isSecureInput: true,
        detail: "Secure input probe threw an error; failing closed.",
      };
    }

    if (
      this.#activeSession !== session ||
      session.abortController.signal.aborted
    ) {
      return { ok: false, state: this.getState() };
    }

    // Guard 3 — Hard Fail-Closed Password / Secure Field Exclusion.
    if (
      probeResult.isSecureInput ||
      probeResult.status === "secure_field" ||
      probeResult.status === "probe_error"
    ) {
      this.#ctx?.log.warn("global_dictation.secure_field_blocked", {
        probe_status: probeResult.status,
      });
      return this.#enterMemoryFallback(
        finalText,
        "secure_text_field",
        "Password or secure input field detected. Text was not typed; copy your last dictation manually if needed.",
        "secure_text_field",
      );
    }

    if (probeResult.status === "permission_denied") {
      return this.#enterMemoryFallback(
        finalText,
        "accessibility_permission_missing",
        "Grant Accessibility permission in System Settings to insert text directly, or copy your last dictation.",
        "accessibility_permission_missing",
      );
    }

    if (probeResult.status === "no_focus") {
      return this.#enterMemoryFallback(
        finalText,
        "focus_lost",
        "Target window lost focus. Copy your last dictation from memory.",
        "focus_lost",
      );
    }

    if (probeResult.status === "not_editable") {
      return this.#enterMemoryFallback(
        finalText,
        "no_editable_target",
        "No editable text field was detected. Copy your last dictation from memory.",
        "no_editable_target",
      );
    }

    // Editable & verified non-secure target: attempt text injection.
    let injectResult;
    try {
      injectResult = await this.#textInjector.injectText(finalText, {
        ...(probeResult.appName ? { targetAppName: probeResult.appName } : {}),
        signal: session.abortController.signal,
      });
    } catch {
      injectResult = {
        ok: false as const,
        reason: "injection_failed" as const,
        message: "Text injection failed unexpectedly.",
      };
    }

    if (
      this.#activeSession !== session ||
      session.abortController.signal.aborted
    ) {
      return { ok: false, state: this.getState() };
    }

    if (!injectResult.ok) {
      if (injectResult.reason === "secure_text_field") {
        this.#ctx?.log.warn("global_dictation.secure_field_blocked", {
          probe_status: "atomic_recheck_blocked",
          clipboard_restore_failed: Boolean(
            injectResult.clipboardRestoreFailed,
          ),
        });
      } else if (injectResult.reason === "clipboard_preserve_failed") {
        this.#ctx?.log.warn("global_dictation.clipboard_preserve_failed", {
          reason: "clipboard_preserve_failed",
        });
      } else if (injectResult.clipboardRestoreFailed) {
        this.#ctx?.log.warn("global_dictation.clipboard_restore_failed", {
          reason: injectResult.reason,
        });
      }
      return this.#enterMemoryFallback(
        finalText,
        injectResult.reason,
        `${injectResult.message} Copy your last dictation from memory.`,
        noticeCodeForBlockedReason(injectResult.reason),
      );
    }

    // Successful direct injection: wipe any stale fallback buffer & hide capsule.
    this.#activeSession = null;
    this.#memoryBuffer.zeroize();
    this.#previewText = "";
    this.#state = this.#settings.enabled ? "idle" : "disabled";
    this.#blockedReason =
      reason === "max_duration_reached" ? "max_duration_reached" : null;
    if (injectResult.clipboardRestoreFailed) {
      this.#ctx?.log.warn("global_dictation.clipboard_restore_failed", {
        reason: "post_paste_restore_failed",
      });
    }
    this.#setNotice(
      injectResult.clipboardRestoreFailed
        ? "clipboard_restore_failed"
        : reason === "max_duration_reached"
          ? "max_duration_reached"
          : null,
      injectResult.clipboardRestoreFailed
        ? "Inserted text, but could not restore your previous clipboard contents."
        : reason === "max_duration_reached"
          ? "Dictation stopped automatically after the 5-minute limit and inserted your text."
          : null,
    );
    this.#hideCapsule();
    this.#emitState();
    this.#ctx?.log.info("global_dictation.injected", {
      char_count: finalText.length,
      method: injectResult.method,
      destination: this.#transcriptionDestination,
      stop_reason: reason,
    });
    return { ok: true, state: this.getState() };
  }

  #enterMemoryFallback(
    finalText: string,
    blockedReason: GlobalDictationBlockedReason,
    noticeMessage: string,
    noticeCode: GlobalDictationNoticeCode,
  ): GlobalDictationActionResult {
    this.#activeSession = null;
    // Clear live preview text so broadcast status events NEVER expose the raw
    // fallback text; only RAM buffer retains it for `copyLastDictation()`.
    this.#previewText = "";
    this.#memoryBuffer.store(finalText, {
      storedAtMs: this.#now(),
      reason: blockedReason,
    });
    this.#state = "fallback_memory_only";
    this.#blockedReason = blockedReason;
    this.#setNotice(noticeCode, noticeMessage);
    this.#syncCapsule("show");
    this.#emitState();
    this.#ctx?.log.info("global_dictation.memory_fallback", {
      blocked_reason: blockedReason,
      char_count: finalText.length,
      destination: this.#transcriptionDestination,
    });
    return {
      ok: false,
      state: this.getState(),
      blockedReason,
      error: noticeMessage,
    };
  }

  #trackTeardown(promise: Promise<void>): Promise<void> {
    const tracked = promise
      .catch(() => undefined)
      .finally(() => {
        this.#pendingTeardowns.delete(tracked);
      });
    this.#pendingTeardowns.add(tracked);
    return tracked;
  }

  async #awaitPendingTeardowns(): Promise<void> {
    while (this.#pendingTeardowns.size > 0) {
      await Promise.allSettled([...this.#pendingTeardowns]);
    }
  }

  #disposePlatformProbe(): void {
    const dispose = this.#platformProbe.dispose;
    if (typeof dispose !== "function") return;
    try {
      const result = dispose.call(this.#platformProbe);
      if (result && typeof (result as PromiseLike<void>).then === "function") {
        void this.#trackTeardown(Promise.resolve(result));
      }
    } catch {
      // Best-effort platform probe teardown during shutdown.
    }
  }

  #teardownCaptureSession(
    capture: GlobalDictationAudioCaptureSession,
  ): Promise<void> {
    let cancelResult: void | Promise<void>;
    try {
      cancelResult = capture.cancel();
    } catch {
      cancelResult = undefined;
    }
    return (async (): Promise<void> => {
      try {
        await cancelResult;
      } catch {
        // Best-effort capture cancel; still await exit if supported.
      }
      if (capture.waitForExit) {
        await capture.waitForExit().catch(() => undefined);
      }
    })();
  }

  #abortActiveSession(reason: GlobalDictationStopReason): void {
    const session = this.#activeSession;
    this.#activeSession = null;
    this.#syncEscapeHook();
    if (!session) return;
    this.#clearSessionTimers(session);
    this.#stopReason = reason;
    session.abortController.abort();

    // If capture is already running, initiate cancel() synchronously right now
    // so SIGTERM is dispatched immediately (including for synchronous callers
    // such as Esc, meeting preemption, and before-quit), while still tracking
    // the full async exit wait for cancelSession() / stop() / dispose().
    if (session.capture) {
      void this.#trackTeardown(this.#teardownCaptureSession(session.capture));
      return;
    }

    if (session.captureStartPromise) {
      const teardown = (async (): Promise<void> => {
        await session.captureStartPromise?.catch(() => undefined);
        if (session.capture) {
          await this.#teardownCaptureSession(session.capture);
        }
      })();
      void this.#trackTeardown(teardown);
    }
  }

  #clearSessionTimers(session: ActiveSession): void {
    if (session.circuitTimer !== undefined) {
      clearTimeout(session.circuitTimer);
      session.circuitTimer = undefined;
    }
    if (session.elapsedTimer !== undefined) {
      clearInterval(session.elapsedTimer);
      session.elapsedTimer = undefined;
    }
  }

  #setNotice(
    code: GlobalDictationNoticeCode | null,
    message: string | null,
  ): void {
    this.#noticeCode = code;
    this.#noticeMessage = message;
  }

  #capsuleAllowedForCurrentState(): boolean {
    if (this.#activeSession !== null) return true;
    return (
      this.#state === "listening" ||
      this.#state === "transcribing" ||
      this.#state === "injecting" ||
      this.#state === "fallback_memory_only" ||
      this.#state === "blocked"
    );
  }

  #isCapsuleVisible(): boolean {
    return this.#capsuleVisible && Boolean(this.#capsuleView?.isVisible());
  }

  #hideCapsule(): void {
    this.#capsuleVisible = false;
    this.#capsuleView?.hide();
    this.#syncEscapeHook();
  }

  #syncEscapeHook(): void {
    if (!this.#escapeHook) return;
    const shouldBeRegistered =
      !this.#disposed &&
      (this.#activeSession !== null || this.#isCapsuleVisible());
    if (shouldBeRegistered && !this.#escapeHookRegistered) {
      this.#escapeHookRegistered = true;
      this.#escapeHook.register(() => {
        if (this.#activeSession !== null || this.#isCapsuleVisible()) {
          void this.cancelSession("user_escape");
        }
      });
    } else if (!shouldBeRegistered && this.#escapeHookRegistered) {
      this.#escapeHookRegistered = false;
      this.#escapeHook.unregister();
    }
  }

  #syncCapsule(action: "show" | "update"): void {
    if (!this.#capsuleView) return;
    const active = this.#activeSession;
    const exposePreview =
      active !== null &&
      (this.#settings.livePreviewEnabled || active.testSession);
    const payload: GlobalDictationCapsulePayload = {
      state: this.#state,
      mode: this.#settings.mode,
      previewText: exposePreview ? this.#previewText : "",
      expanded: this.#previewExpanded,
      transcriptionDestination: this.#transcriptionDestination,
      providerLabel: this.#providerLabel,
      providerEngine: this.#providerEngine,
      elapsedMs: this.#elapsedMs,
      maxDurationMs: this.#maxDurationMs,
      blockedReason: this.#blockedReason,
      noticeCode: this.#noticeCode,
      noticeMessage: this.#noticeMessage,
      hasLastDictation: this.#memoryBuffer.hasValue(),
      testSession: active?.testSession ?? false,
    };
    if (action === "show") {
      this.#capsuleView.showInactive(payload);
      this.#capsuleVisible = this.#capsuleView.isVisible();
    } else if (this.#isCapsuleVisible()) {
      this.#capsuleView.update(payload);
    }
    this.#syncEscapeHook();
  }

  #emitState(): void {
    this.#ctx?.bus.emit("global-dictation.changed", this.getState());
  }
}
