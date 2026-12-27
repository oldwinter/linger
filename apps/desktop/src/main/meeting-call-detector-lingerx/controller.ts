// Meeting Call Auto-Detector controller & Desktop Module
// (Anarlog Wave 2 PR-W2-B3). Zero runtime Electron imports — all OS probes,
// powerMonitor screen-lock hooks, ASR route attribution, and recording/dictation
// monitors are dependency-injected for 100% deterministic CI verification.

import { randomUUID } from "node:crypto";

import {
  DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
  type DetectedMeetingApp,
  type MeetingCallCountdownPayload,
  type MeetingCallDetectorActionResult,
  type MeetingCallDetectorEvent,
  type MeetingCallDetectorPlatformCapability,
  type MeetingCallDetectorReason,
  type MeetingCallDetectorSettings,
  type MeetingCallDetectorSettingsPatch,
  type MeetingCallDetectorState,
  type MeetingCallDetectorStateSnapshot,
  type MeetingNoteContextInput,
} from "../../shared/meeting-call-detector-api.js";
import type { Module, ModuleContext } from "../modules.js";
import { isMeetingAppExcluded } from "./catalog.js";
import {
  CallProbeAbortedError,
  type MeetingCallPlatformProbe,
  type MeetingCallProbeResult,
} from "./platform-probes.js";
import {
  createInitialCountdownPayload,
  evaluateCountdownEligibility,
  mergeMeetingCallDetectorSettings,
  normalizeStoredSettings,
  resolveHonestTranscriptionDestination,
  selectActiveMeetingApp,
  type ResolvedTranscriptionAttribution,
} from "./state-machine.js";

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const COUNTDOWN_TICK_MS = 1_000;
const AUTO_STOP_TICK_MS = 1_000;

export interface MeetingCallScreenMonitor {
  subscribe(
    listener: (
      event: "lock-screen" | "unlock-screen" | "suspend" | "resume",
    ) => void,
  ): () => void;
}

export interface MeetingCallRecordingMonitor {
  isMeetingRecordingActive(): boolean;
  subscribe?(listener: (active: boolean) => void): () => void;
}

export interface MeetingCallDictationMonitor {
  isGlobalDictationActive(): boolean;
  subscribe?(listener: (active: boolean) => void): () => void;
}

export type TranscriptionRouteResolver = (
  signal?: AbortSignal,
) => Promise<ResolvedTranscriptionAttribution | null>;

export interface MeetingCallDetectorControllerOptions {
  readonly probe: MeetingCallPlatformProbe;
  readonly screenMonitor?: MeetingCallScreenMonitor;
  readonly recordingMonitor?: MeetingCallRecordingMonitor;
  readonly dictationMonitor?: MeetingCallDictationMonitor;
  readonly resolveTranscriptionRoute?: TranscriptionRouteResolver;
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
}

interface ActiveCallSession {
  readonly sessionId: string;
  readonly firstDetectedAtMs: number;
  app: DetectedMeetingApp;
}

interface MonitoredRecordingCall {
  readonly sessionId: string;
  readonly app: DetectedMeetingApp;
  readonly meetingId: string | null;
}

interface ActiveCountdown {
  readonly attemptSeq: number;
  readonly abortController: AbortController;
  payload: MeetingCallCountdownPayload;
  timer: ReturnType<typeof setTimeout> | undefined;
  actionInFlight: boolean;
}

interface ActiveAutoStop {
  readonly sessionId: string;
  readonly meetingId: string | null;
  readonly app: DetectedMeetingApp;
  readonly totalGraceSeconds: number;
  remainingSeconds: number;
  timer: ReturnType<typeof setInterval>;
}

export class MeetingCallDetectorController implements Module {
  readonly name = "MeetingCallDetector";
  readonly dependsOn: readonly string[] = [];

  readonly #probe: MeetingCallPlatformProbe;
  readonly #screenMonitor?: MeetingCallScreenMonitor;
  readonly #recordingMonitor?: MeetingCallRecordingMonitor;
  readonly #dictationMonitor?: MeetingCallDictationMonitor;
  readonly #resolveTranscriptionRoute?: TranscriptionRouteResolver;
  readonly #pollIntervalMs: number;
  readonly #now: () => number;

  #ctx: ModuleContext | undefined;
  readonly #unsubscribe: (() => void)[] = [];
  readonly #stateListeners = new Set<
    (state: MeetingCallDetectorStateSnapshot) => void
  >();
  readonly #eventListeners = new Set<
    (event: MeetingCallDetectorEvent) => void
  >();

  #settings: MeetingCallDetectorSettings = {
    ...DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
  };
  #capability: MeetingCallDetectorPlatformCapability;
  #state: MeetingCallDetectorState = "disabled";
  #reason: MeetingCallDetectorReason | null = null;

  #screenLocked = false;
  #dndActive = false;
  #windowMeetingRecordingActive = false;
  #dictationActive = false;
  #noteContext: MeetingNoteContextInput = {
    meetingId: null,
    isRecording: false,
    isUnrecordedNote: false,
  };
  #lastAttribution: ResolvedTranscriptionAttribution = {
    destination: "cloud",
    providerLabel: "Cloud Transcription",
  };

  #activeCall: ActiveCallSession | null = null;
  #excludedDetectedApp: DetectedMeetingApp | null = null;
  #skippedSessionId: string | null = null;
  #triggeredSessionId: string | null = null;
  #monitoredRecordingCall: MonitoredRecordingCall | null = null;
  #autoStopTriggeredSessionId: string | null = null;
  #autoStopTriggered = false;

  #activeCountdown: ActiveCountdown | null = null;
  #activeAutoStop: ActiveAutoStop | null = null;
  #countdownAttemptSeq = 0;

  #pollTimer: ReturnType<typeof setInterval> | undefined;
  #pollInFlight = false;
  #pendingPollPromise: Promise<MeetingCallDetectorStateSnapshot> | null = null;
  #activeProbeAbort: AbortController | null = null;
  #activeProbePromise: Promise<void> | null = null;
  #disposePromise: Promise<void> | null = null;
  #disposed = false;

  constructor(options: MeetingCallDetectorControllerOptions) {
    this.#probe = options.probe;
    this.#screenMonitor = options.screenMonitor;
    this.#recordingMonitor = options.recordingMonitor;
    this.#dictationMonitor = options.dictationMonitor;
    this.#resolveTranscriptionRoute = options.resolveTranscriptionRoute;
    this.#pollIntervalMs = Math.max(
      100,
      Math.round(options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS),
    );
    this.#now = options.now ?? (() => Date.now());
    this.#capability = {
      supported: false,
      platform: options.probe.platform,
      mode: "unsupported",
    };
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#disposed = false;
    this.#disposePromise = null;
    this.#settings = normalizeStoredSettings(
      ctx.config.get().meetingCallDetector,
    );

    this.#windowMeetingRecordingActive =
      this.#recordingMonitor?.isMeetingRecordingActive() ?? false;
    this.#dictationActive =
      this.#dictationMonitor?.isGlobalDictationActive() ?? false;

    if (this.#recordingMonitor?.subscribe) {
      this.#unsubscribe.push(
        this.#recordingMonitor.subscribe((active) => {
          this.#handleExternalRecordingChange(active);
        }),
      );
    }
    if (this.#dictationMonitor?.subscribe) {
      this.#unsubscribe.push(
        this.#dictationMonitor.subscribe((active) => {
          this.#handleDictationChange(active);
        }),
      );
    }
    if (this.#screenMonitor) {
      this.#unsubscribe.push(
        this.#screenMonitor.subscribe((event) => {
          this.#handleScreenEvent(event);
        }),
      );
    }

    this.#unsubscribe.push(
      ctx.bus.on("meeting-recording.changed", (active) => {
        this.#handleExternalRecordingChange(active);
      }),
      ctx.bus.on("global-dictation.changed", (snapshot) => {
        const busy =
          snapshot.state === "listening" || snapshot.state === "transcribing";
        this.#handleDictationChange(busy);
      }),
    );

    try {
      this.#capability = await this.#probe.getCapability(ctx.signal);
    } catch {
      this.#capability = {
        supported: false,
        platform: this.#probe.platform,
        mode: "unsupported",
        reason: "Failed to query OS meeting call probe capability.",
      };
    }

    if (this.#disposed) return;

    this.#syncLifecycleState();
    this.#emitState();

    if (this.#settings.enabled && this.#capability.supported) {
      this.#startPolling();
      void this.pollNow();
    }
  }

  async stop(): Promise<void> {
    await this.dispose();
  }

  dispose(): Promise<void> {
    if (this.#disposePromise) return this.#disposePromise;
    this.#disposePromise = this.#runDispose();
    return this.#disposePromise;
  }

  async #runDispose(): Promise<void> {
    this.#disposed = true;
    this.#countdownAttemptSeq += 1;

    this.#stopPolling();
    for (const off of this.#unsubscribe.splice(0)) {
      try {
        off();
      } catch {
        // Ignore unsubscribe failures on shutdown.
      }
    }

    this.#cancelCountdownInternal("disposed", false);
    this.#cancelAutoStopInternal("disposed", false);

    if (this.#activeProbeAbort) {
      this.#activeProbeAbort.abort();
      this.#activeProbeAbort = null;
    }

    const activeProbe = this.#activeProbePromise;
    this.#activeProbePromise = null;
    await Promise.allSettled([
      ...(activeProbe ? [activeProbe] : []),
      this.#probe.dispose(),
    ]);

    this.#activeCall = null;
    this.#excludedDetectedApp = null;
    this.#monitoredRecordingCall = null;
    this.#skippedSessionId = null;
    this.#triggeredSessionId = null;
    this.#autoStopTriggeredSessionId = null;
    this.#autoStopTriggered = false;
    this.#state = "disabled";
    this.#reason = "disposed";
  }

  getSettings(): MeetingCallDetectorSettings {
    return {
      ...this.#settings,
      excludedApps: [...this.#settings.excludedApps],
    };
  }

  getCapability(): MeetingCallDetectorPlatformCapability {
    return { ...this.#capability };
  }

  getState(): MeetingCallDetectorStateSnapshot {
    const countdown = this.#activeCountdown?.payload ?? null;
    const detectedApp =
      countdown?.detected_app ??
      this.#activeAutoStop?.app ??
      this.#monitoredRecordingCall?.app ??
      this.#activeCall?.app ??
      this.#excludedDetectedApp ??
      null;
    const sessionId =
      countdown?.sessionId ??
      this.#activeAutoStop?.sessionId ??
      this.#monitoredRecordingCall?.sessionId ??
      this.#activeCall?.sessionId ??
      null;

    return {
      state: this.#state,
      enabled: this.#settings.enabled,
      settings: this.getSettings(),
      platformCapability: this.getCapability(),
      sessionId,
      meetingId: countdown?.meetingId ?? this.#noteContext.meetingId,
      detected_app: detectedApp ? { ...detectedApp } : null,
      transcription_destination:
        countdown?.transcription_destination ??
        this.#lastAttribution.destination,
      providerLabel:
        countdown?.providerLabel ?? this.#lastAttribution.providerLabel,
      countdown: countdown ? { ...countdown } : null,
      countdown_seconds: countdown ? countdown.countdown_seconds : null,
      autoStopGraceRemainingSeconds: this.#activeAutoStop
        ? this.#activeAutoStop.remainingSeconds
        : null,
      autoStopTriggered: this.#autoStopTriggered,
      dndActive: this.#dndActive,
      screenLocked: this.#screenLocked,
      isRecording: this.#isAnyRecordingActive(),
      isUnrecordedNote: this.#noteContext.isUnrecordedNote,
      reason: this.#reason,
      updatedAtMs: this.#now(),
    };
  }

  subscribeState(
    listener: (state: MeetingCallDetectorStateSnapshot) => void,
  ): () => void {
    this.#stateListeners.add(listener);
    return () => {
      this.#stateListeners.delete(listener);
    };
  }

  subscribeEvents(
    listener: (event: MeetingCallDetectorEvent) => void,
  ): () => void {
    this.#eventListeners.add(listener);
    return () => {
      this.#eventListeners.delete(listener);
    };
  }

  updateSettings(
    patch: MeetingCallDetectorSettingsPatch,
  ): MeetingCallDetectorSettings {
    const prev = this.#settings;
    const next = mergeMeetingCallDetectorSettings(prev, patch);
    this.#settings = next;
    this.#ctx?.config.update({
      meetingCallDetector: {
        enabled: next.enabled,
        detectDelaySeconds: next.detectDelaySeconds,
        excludedApps: [...next.excludedApps],
        autoStopOnCallEnd: next.autoStopOnCallEnd,
        autoStopGraceSeconds: next.autoStopGraceSeconds,
        respectDoNotDisturb: next.respectDoNotDisturb,
      },
    });

    if (!next.enabled) {
      this.#countdownAttemptSeq += 1;
      this.#stopPolling();
      this.#activeProbeAbort?.abort();
      this.#cancelCountdownInternal("disabled", true);
      this.#cancelAutoStopInternal("disabled", true);
      this.#activeCall = null;
      this.#excludedDetectedApp = null;
      this.#monitoredRecordingCall = null;
      this.#state = "disabled";
      this.#reason = "disabled";
      this.#emitState();
      return this.getSettings();
    }

    if (!this.#capability.supported) {
      this.#state = "unsupported";
      this.#reason = "platform_unsupported";
      this.#emitState();
      return this.getSettings();
    }

    if (!next.autoStopOnCallEnd && this.#activeAutoStop) {
      this.#cancelAutoStopInternal("disabled", true);
      this.#state = this.#isAnyRecordingActive() ? "suppressed" : "idle";
      this.#reason = this.#isAnyRecordingActive()
        ? "already_recording"
        : "disabled";
    }

    if (next.respectDoNotDisturb && this.#dndActive && this.#activeCountdown) {
      this.#countdownAttemptSeq += 1;
      this.#cancelCountdownInternal("dnd_active", true);
      this.#state = "suppressed";
      this.#reason = "dnd_active";
    }

    if (
      this.#activeCall &&
      isMeetingAppExcluded(this.#activeCall.app, next.excludedApps)
    ) {
      this.#countdownAttemptSeq += 1;
      const excluded = this.#activeCall.app;
      this.#activeCall = null;
      this.#excludedDetectedApp = excluded;
      if (this.#activeCountdown) {
        this.#cancelCountdownInternal("app_excluded", true);
      }
      this.#state = "suppressed";
      this.#reason = "app_excluded";
    }

    if (!prev.enabled && next.enabled && !this.#disposed) {
      this.#state = "idle";
      this.#reason = null;
      this.#startPolling();
      void this.pollNow();
    } else if (this.#activeCall && !this.#activeCountdown) {
      void this.#evaluateCurrentCallState();
    }

    this.#emitState();
    return this.getSettings();
  }

  async reportMeetingNoteContext(
    context: MeetingNoteContextInput,
  ): Promise<MeetingCallDetectorStateSnapshot> {
    const prev = this.#noteContext;
    const sanitizedMeetingId = context.meetingId?.trim() || null;
    const next: MeetingNoteContextInput = {
      meetingId: sanitizedMeetingId,
      isRecording: Boolean(context.isRecording),
      isUnrecordedNote:
        Boolean(context.isUnrecordedNote) &&
        !context.isRecording &&
        sanitizedMeetingId !== null,
      ...(context.transcriptionDestination
        ? { transcriptionDestination: context.transcriptionDestination }
        : {}),
      ...(context.providerLabel?.trim()
        ? { providerLabel: context.providerLabel.trim() }
        : {}),
    };
    this.#noteContext = next;

    // Reset one-shot auto-stop flag when entering a fresh recording or note.
    if (next.isRecording && !prev.isRecording) {
      this.#autoStopTriggered = false;
    }

    // Immediate cancellation if recording just started manually.
    if (this.#isAnyRecordingActive()) {
      if (this.#activeCountdown) {
        this.#countdownAttemptSeq += 1;
        this.#cancelCountdownInternal("already_recording", true);
      }
      if (
        this.#activeCall &&
        this.#settings.enabled &&
        this.#capability.supported
      ) {
        this.#monitoredRecordingCall = {
          sessionId: this.#activeCall.sessionId,
          app: this.#activeCall.app,
          meetingId: next.meetingId,
        };
        this.#state = "recording_monitored";
        this.#reason = "already_recording";
      }
      this.#emitState();
      return this.getState();
    }

    // If recording just stopped while an auto-stop grace timer was running,
    // cancel the pending auto-stop cleanly without firing a stale trigger.
    if (!this.#isAnyRecordingActive()) {
      if (this.#activeAutoStop) {
        this.#cancelAutoStopInternal("recording_stopped", true);
        this.#state = this.#settings.enabled ? "idle" : "disabled";
        this.#reason = "recording_stopped";
      }
      this.#monitoredRecordingCall = null;
    }

    // Immediate cancellation if user switched away from the unrecorded note
    // during an active countdown (zero stale countdowns).
    if (this.#activeCountdown) {
      const countdownMeetingId = this.#activeCountdown.payload.meetingId;
      const switchedAway =
        !next.isUnrecordedNote ||
        !next.meetingId ||
        next.meetingId !== countdownMeetingId;
      if (switchedAway) {
        this.#countdownAttemptSeq += 1;
        this.#cancelCountdownInternal("note_switched", true);
        this.#state =
          this.#settings.enabled && this.#capability.supported
            ? this.#activeCall
              ? "suppressed"
              : "idle"
            : this.#settings.enabled
              ? "unsupported"
              : "disabled";
        this.#reason = "note_switched";
        this.#emitState();
        return this.getState();
      }

      // If transcription destination escalated to "cloud" mid-countdown,
      // cancel the stale "local" disclosure and restart a full 5s "cloud"
      // warning countdown so audio is never silently uploaded to cloud.
      if (
        next.transcriptionDestination === "cloud" &&
        this.#activeCountdown.payload.transcription_destination !== "cloud"
      ) {
        const attribution = resolveHonestTranscriptionDestination({
          mainRoute: null,
          hasMainResolver: Boolean(this.#resolveTranscriptionRoute),
          noteDestination: "cloud",
          ...(next.providerLabel
            ? { noteProviderLabel: next.providerLabel }
            : {}),
        });
        this.#escalateCountdownToCloud(this.#activeCountdown, attribution);
        return this.getState();
      }
      this.#emitState();
      return this.getState();
    }

    // Update cached attribution for snapshots when idle/debouncing.
    if (next.transcriptionDestination) {
      this.#lastAttribution = resolveHonestTranscriptionDestination({
        mainRoute:
          this.#resolveTranscriptionRoute === undefined
            ? null
            : this.#lastAttribution,
        hasMainResolver: Boolean(this.#resolveTranscriptionRoute),
        noteDestination: next.transcriptionDestination,
        ...(next.providerLabel
          ? { noteProviderLabel: next.providerLabel }
          : {}),
      });
    }

    // If a qualifying call is ALREADY past detectDelaySeconds and the user just
    // navigated to an unrecorded meeting note, evaluate immediately.
    if (
      this.#settings.enabled &&
      this.#capability.supported &&
      this.#activeCall &&
      next.isUnrecordedNote &&
      next.meetingId
    ) {
      await this.#evaluateCurrentCallState();
      return this.getState();
    }

    this.#emitState();
    return this.getState();
  }

  async startNow(
    countdownId: string,
  ): Promise<MeetingCallDetectorActionResult> {
    const active = this.#activeCountdown;
    if (!active || active.payload.countdownId !== countdownId) {
      return {
        ok: false,
        state: this.getState(),
        error: "No matching active countdown.",
      };
    }
    if (active.actionInFlight) {
      return {
        ok: false,
        state: this.getState(),
        error: "Countdown action already in progress.",
      };
    }

    // Pause ticking while revalidating live ASR destination before capture start.
    active.actionInFlight = true;
    if (active.timer) {
      clearTimeout(active.timer);
      active.timer = undefined;
    }

    const attribution = await this.#resolveAttribution(
      active.abortController.signal,
    );

    if (
      this.#disposed ||
      this.#activeCountdown !== active ||
      active.payload.countdownId !== countdownId
    ) {
      return {
        ok: false,
        state: this.getState(),
        error: "Countdown is no longer active.",
      };
    }

    const cancelReason = this.#checkActiveCountdownCancelReason(active);
    if (cancelReason) {
      this.#applyCountdownCancellation(cancelReason);
      return {
        ok: false,
        state: this.getState(),
        error: "Countdown cancelled before capture start.",
      };
    }

    // Fail-closed privacy guard: if local ASR dropped or settings switched to
    // cloud after a "local" countdown started, NEVER start recording under the
    // stale "local" consent. Replace with a fresh 5s "cloud" warning countdown.
    if (
      active.payload.transcription_destination === "local" &&
      attribution.destination === "cloud"
    ) {
      this.#escalateCountdownToCloud(active, attribution);
      return {
        ok: false,
        state: this.getState(),
        error:
          "Transcription destination changed from local to cloud; re-confirmation required.",
      };
    }

    const payload = active.payload;
    active.abortController.abort();
    this.#activeCountdown = null;
    this.#countdownAttemptSeq += 1;
    this.#triggeredSessionId = payload.sessionId;
    this.#lastAttribution = attribution;
    this.#state = "suppressed";
    this.#reason = "user_started_now";

    this.#emitEvent({
      kind: "auto_capture_triggered",
      countdownId: payload.countdownId,
      sessionId: payload.sessionId,
      meetingId: payload.meetingId,
      detected_app: { ...payload.detected_app },
      transcription_destination: attribution.destination,
      providerLabel: attribution.providerLabel,
      reason: "user_started_now",
      timestampMs: this.#now(),
    });
    this.#emitState();

    return { ok: true, state: this.getState() };
  }

  skipCurrentCall(countdownId: string): MeetingCallDetectorActionResult {
    const active = this.#activeCountdown;
    if (!active || active.payload.countdownId !== countdownId) {
      return {
        ok: false,
        state: this.getState(),
        error: "No matching active countdown.",
      };
    }

    const payload = active.payload;
    if (active.timer) {
      clearTimeout(active.timer);
      active.timer = undefined;
    }
    active.abortController.abort();
    this.#activeCountdown = null;
    this.#countdownAttemptSeq += 1;
    this.#skippedSessionId = payload.sessionId;
    this.#state = "suppressed";
    this.#reason = "user_skipped";

    this.#emitEvent({
      kind: "countdown_cancelled",
      countdownId: payload.countdownId,
      sessionId: payload.sessionId,
      meetingId: payload.meetingId,
      detected_app: { ...payload.detected_app },
      transcription_destination: payload.transcription_destination,
      reason: "user_skipped",
      timestampMs: this.#now(),
    });
    this.#emitState();

    return { ok: true, state: this.getState() };
  }

  /**
   * Executes one bounded OS metadata poll immediately (used by the polling
   * loop and by deterministic tests). Never overlaps two concurrent probes;
   * if a poll is already in flight, waits for it and coalesces one fresh
   * follow-up poll so state updates made while a probe ran are never dropped.
   */
  async pollNow(): Promise<MeetingCallDetectorStateSnapshot> {
    if (
      this.#disposed ||
      !this.#settings.enabled ||
      !this.#capability.supported
    ) {
      return this.getState();
    }
    if (this.#pollInFlight) {
      if (this.#pendingPollPromise) {
        return this.#pendingPollPromise;
      }
      const followUp = (async (): Promise<MeetingCallDetectorStateSnapshot> => {
        try {
          if (this.#activeProbePromise) {
            await this.#activeProbePromise.catch(() => undefined);
          }
        } finally {
          this.#pendingPollPromise = null;
        }
        if (
          this.#disposed ||
          !this.#settings.enabled ||
          !this.#capability.supported
        ) {
          return this.getState();
        }
        return this.#executeSinglePoll();
      })();
      this.#pendingPollPromise = followUp;
      return followUp;
    }

    return this.#executeSinglePoll();
  }

  async #executeSinglePoll(): Promise<MeetingCallDetectorStateSnapshot> {
    if (
      this.#disposed ||
      !this.#settings.enabled ||
      !this.#capability.supported
    ) {
      return this.getState();
    }
    this.#pollInFlight = true;
    const abortController = new AbortController();
    this.#activeProbeAbort = abortController;

    const run = (async () => {
      let result: MeetingCallProbeResult;
      try {
        result = await this.#probe.probe(abortController.signal);
      } catch (error) {
        if (error instanceof CallProbeAbortedError || this.#disposed) return;
        this.#ctx?.log.warn("meeting_call_detector.probe_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      if (
        this.#disposed ||
        abortController.signal.aborted ||
        !this.#settings.enabled
      ) {
        return;
      }
      await this.#applyProbeResult(result);
    })().finally(() => {
      if (this.#activeProbeAbort === abortController) {
        this.#activeProbeAbort = null;
      }
      this.#pollInFlight = false;
      this.#activeProbePromise = null;
    });

    this.#activeProbePromise = run;
    await run;
    return this.getState();
  }

  #isAnyRecordingActive(): boolean {
    return (
      this.#noteContext.isRecording ||
      this.#windowMeetingRecordingActive ||
      (this.#recordingMonitor?.isMeetingRecordingActive() ?? false)
    );
  }

  #isDictationBusy(): boolean {
    return (
      this.#dictationActive ||
      (this.#dictationMonitor?.isGlobalDictationActive() ?? false)
    );
  }

  #syncLifecycleState(): void {
    if (!this.#settings.enabled) {
      this.#state = "disabled";
      this.#reason = null;
      return;
    }
    if (!this.#capability.supported) {
      this.#state = "unsupported";
      this.#reason = "platform_unsupported";
      return;
    }
    this.#state = "idle";
    this.#reason = null;
  }

  #startPolling(): void {
    if (this.#pollTimer || this.#disposed) return;
    this.#pollTimer = setInterval(() => {
      if (!this.#pollInFlight) {
        void this.pollNow();
      }
    }, this.#pollIntervalMs);
    this.#pollTimer.unref?.();
  }

  #stopPolling(): void {
    if (!this.#pollTimer) return;
    clearInterval(this.#pollTimer);
    this.#pollTimer = undefined;
  }

  #handleExternalRecordingChange(active: boolean): void {
    this.#windowMeetingRecordingActive = active;
    if (this.#disposed || !this.#settings.enabled) return;

    if (active) {
      this.#autoStopTriggered = false;
      if (this.#activeCountdown) {
        this.#countdownAttemptSeq += 1;
        this.#cancelCountdownInternal("already_recording", true);
      }
      if (this.#activeCall && this.#capability.supported) {
        this.#monitoredRecordingCall = {
          sessionId: this.#activeCall.sessionId,
          app: this.#activeCall.app,
          meetingId: this.#noteContext.meetingId,
        };
        this.#state = "recording_monitored";
        this.#reason = "already_recording";
      }
      this.#emitState();
      return;
    }

    if (!this.#isAnyRecordingActive()) {
      if (this.#activeAutoStop) {
        this.#cancelAutoStopInternal("recording_stopped", true);
        this.#state = "idle";
        this.#reason = "recording_stopped";
      }
      this.#monitoredRecordingCall = null;
      this.#emitState();
    }
  }

  #handleDictationChange(active: boolean): void {
    this.#dictationActive = active;
    if (this.#disposed || !this.#settings.enabled) return;

    if (active && this.#activeCountdown) {
      this.#countdownAttemptSeq += 1;
      this.#cancelCountdownInternal("dictation_active", true);
      this.#state = "suppressed";
      this.#reason = "dictation_active";
      this.#emitState();
    }
  }

  #handleScreenEvent(
    event: "lock-screen" | "unlock-screen" | "suspend" | "resume",
  ): void {
    if (this.#disposed) return;

    if (event === "lock-screen" || event === "suspend") {
      this.#screenLocked = true;
      this.#countdownAttemptSeq += 1;
      if (this.#activeCountdown) {
        this.#cancelCountdownInternal("screen_locked", true);
      }
      // Reset continuous call debounce across lock/suspend boundaries so
      // unlocking later requires a fresh uninterrupted delay window.
      this.#activeCall = null;
      if (
        this.#settings.enabled &&
        this.#capability.supported &&
        !this.#activeAutoStop
      ) {
        this.#state = "suppressed";
        this.#reason = "screen_locked";
      }
      this.#emitState();
      return;
    }

    this.#screenLocked = false;
    if (
      this.#settings.enabled &&
      this.#capability.supported &&
      this.#state === "suppressed" &&
      this.#reason === "screen_locked"
    ) {
      this.#state = "idle";
      this.#reason = null;
      this.#emitState();
    }
  }

  async #applyProbeResult(result: MeetingCallProbeResult): Promise<void> {
    this.#dndActive = result.dndActive;

    const selection = result.micActive
      ? selectActiveMeetingApp(result.activeApps, this.#settings.excludedApps)
      : { eligibleApp: null, excludedApp: null };

    // Case 1: No active non-excluded meeting app detected.
    if (!selection.eligibleApp) {
      this.#excludedDetectedApp = selection.excludedApp;

      // Cancel active countdown immediately when call ends or becomes excluded.
      if (this.#activeCountdown) {
        this.#countdownAttemptSeq += 1;
        const cancelReason: MeetingCallDetectorReason = selection.excludedApp
          ? "app_excluded"
          : "call_ended";
        this.#cancelCountdownInternal(cancelReason, true);
      }

      const hadActiveCall = this.#activeCall !== null;
      this.#activeCall = null;
      // Call genuinely ended -> re-arm for the next call!
      if (!selection.excludedApp) {
        this.#skippedSessionId = null;
        this.#triggeredSessionId = null;
      }

      // Check opt-in auto-stop when an active meeting recording was paired with
      // a detected OS call that just released the microphone.
      if (this.#isAnyRecordingActive() && this.#monitoredRecordingCall) {
        if (this.#settings.autoStopOnCallEnd) {
          this.#startAutoStopGraceIfNeeded(this.#monitoredRecordingCall);
          this.#emitState();
          return;
        }
        // autoStopOnCallEnd is disabled (default): stop monitoring this call.
        this.#monitoredRecordingCall = null;
        this.#state = "suppressed";
        this.#reason = "already_recording";
        this.#emitState();
        return;
      }

      if (this.#activeAutoStop && !this.#isAnyRecordingActive()) {
        this.#cancelAutoStopInternal("recording_stopped", true);
      }

      if (selection.excludedApp) {
        this.#state = "suppressed";
        this.#reason = "app_excluded";
      } else if (this.#screenLocked) {
        this.#state = "suppressed";
        this.#reason = "screen_locked";
      } else {
        this.#state = "idle";
        this.#reason = hadActiveCall ? "call_ended" : null;
      }
      this.#emitState();
      return;
    }

    // Case 2: Active non-excluded meeting app holds the microphone!
    const app = selection.eligibleApp;
    this.#excludedDetectedApp = null;

    if (!this.#activeCall) {
      this.#activeCall = {
        sessionId: `call-${randomUUID()}`,
        firstDetectedAtMs: this.#now(),
        app,
      };
    } else {
      this.#activeCall.app = app;
    }

    // If a Bluetooth/headset switch briefly dropped mic during the auto-stop
    // grace window and mic is now active again, cancel pending auto-stop!
    if (this.#activeAutoStop) {
      this.#cancelAutoStopInternal("active_call_detected", true);
    }

    if (this.#isAnyRecordingActive()) {
      if (this.#activeCountdown) {
        this.#countdownAttemptSeq += 1;
        this.#cancelCountdownInternal("already_recording", true);
      }
      this.#monitoredRecordingCall = {
        sessionId:
          this.#monitoredRecordingCall?.sessionId ?? this.#activeCall.sessionId,
        app,
        meetingId: this.#noteContext.meetingId,
      };
      this.#state = "recording_monitored";
      this.#reason = "already_recording";
      this.#emitState();
      return;
    }

    // If countdown is already active, verify DND/lock/dictation guardrails didn't
    // trip mid-countdown.
    if (this.#activeCountdown) {
      if (this.#screenLocked) {
        this.#countdownAttemptSeq += 1;
        this.#cancelCountdownInternal("screen_locked", true);
        this.#state = "suppressed";
        this.#reason = "screen_locked";
        this.#emitState();
        return;
      }
      if (this.#settings.respectDoNotDisturb && this.#dndActive) {
        this.#countdownAttemptSeq += 1;
        this.#cancelCountdownInternal("dnd_active", true);
        this.#state = "suppressed";
        this.#reason = "dnd_active";
        this.#emitState();
        return;
      }
      if (this.#isDictationBusy()) {
        this.#countdownAttemptSeq += 1;
        this.#cancelCountdownInternal("dictation_active", true);
        this.#state = "suppressed";
        this.#reason = "dictation_active";
        this.#emitState();
        return;
      }
      this.#emitState();
      return;
    }

    await this.#evaluateCurrentCallState();
  }

  async #evaluateCurrentCallState(): Promise<void> {
    const call = this.#activeCall;
    if (!call || this.#disposed) return;

    const decision = evaluateCountdownEligibility({
      enabled: this.#settings.enabled,
      platformSupported: this.#capability.supported,
      screenLocked: this.#screenLocked,
      dndActive: this.#dndActive,
      respectDoNotDisturb: this.#settings.respectDoNotDisturb,
      isRecording: this.#isAnyRecordingActive(),
      isDictationActive: this.#isDictationBusy(),
      isUnrecordedNote: this.#noteContext.isUnrecordedNote,
      meetingId: this.#noteContext.meetingId,
      sessionId: call.sessionId,
      skippedSessionId: this.#skippedSessionId,
      triggeredSessionId: this.#triggeredSessionId,
      callFirstDetectedAtMs: call.firstDetectedAtMs,
      detectDelaySeconds: this.#settings.detectDelaySeconds,
      nowMs: this.#now(),
    });

    if (decision.kind === "debouncing") {
      this.#state = "debouncing";
      this.#reason = "active_call_detected";
      this.#emitState();
      return;
    }

    if (decision.kind === "suppressed") {
      this.#state = "suppressed";
      this.#reason = decision.reason;
      this.#emitState();
      return;
    }

    // Eligible to start the 5-second countdown! Resolve transcription
    // destination honestly (fail-closed to "cloud" if unknown or cloud).
    const attemptSeq = ++this.#countdownAttemptSeq;
    const expectedSessionId = call.sessionId;
    const expectedMeetingId = this.#noteContext.meetingId!;
    const attribution = await this.#resolveAttribution();

    // Re-check all invariants after async attribution lookup (zero TOCTOU).
    if (
      this.#disposed ||
      attemptSeq !== this.#countdownAttemptSeq ||
      !this.#settings.enabled ||
      !this.#capability.supported ||
      this.#activeCountdown !== null ||
      this.#screenLocked ||
      this.#isAnyRecordingActive() ||
      this.#isDictationBusy() ||
      (this.#settings.respectDoNotDisturb && this.#dndActive) ||
      this.#activeCall?.sessionId !== expectedSessionId ||
      isMeetingAppExcluded(this.#activeCall.app, this.#settings.excludedApps) ||
      !this.#noteContext.isUnrecordedNote ||
      this.#noteContext.meetingId !== expectedMeetingId ||
      this.#skippedSessionId === expectedSessionId ||
      this.#triggeredSessionId === expectedSessionId
    ) {
      return;
    }

    this.#startCountdown({
      attemptSeq,
      sessionId: expectedSessionId,
      meetingId: expectedMeetingId,
      detectedApp: { ...this.#activeCall.app },
      attribution,
    });
  }

  #startCountdown(params: {
    readonly attemptSeq: number;
    readonly sessionId: string;
    readonly meetingId: string;
    readonly detectedApp: DetectedMeetingApp;
    readonly attribution: ResolvedTranscriptionAttribution;
  }): void {
    this.#lastAttribution = params.attribution;
    const payload = createInitialCountdownPayload({
      countdownId: `cd-${randomUUID()}`,
      sessionId: params.sessionId,
      meetingId: params.meetingId,
      detectedApp: params.detectedApp,
      attribution: params.attribution,
      nowMs: this.#now(),
    });

    const active: ActiveCountdown = {
      attemptSeq: params.attemptSeq,
      abortController: new AbortController(),
      payload,
      timer: undefined,
      actionInFlight: false,
    };
    this.#activeCountdown = active;
    this.#state = "countdown";
    this.#reason = "active_call_detected";

    this.#scheduleNextCountdownTick(active);
    this.#emitEvent({
      kind: "countdown_started",
      countdown: { ...payload },
      timestampMs: this.#now(),
    });
    this.#emitState();
  }

  #scheduleNextCountdownTick(active: ActiveCountdown): void {
    if (this.#disposed || this.#activeCountdown !== active) return;
    if (active.timer) clearTimeout(active.timer);
    active.timer = setTimeout(() => {
      active.timer = undefined;
      void this.#tickCountdown(active);
    }, COUNTDOWN_TICK_MS);
    active.timer.unref?.();
  }

  /**
   * Fail-closed privacy escalation (`local -> cloud`): cancels the stale
   * `"local"` countdown and replaces it with a fresh full 5-second countdown
   * explicitly carrying `transcription_destination: "cloud"` and a new
   * `countdownId` so Track A renders the cloud upload warning before any
   * capture can start.
   */
  #escalateCountdownToCloud(
    stale: ActiveCountdown,
    cloudAttribution: ResolvedTranscriptionAttribution,
  ): void {
    const stalePayload = stale.payload;
    if (stale.timer) {
      clearTimeout(stale.timer);
      stale.timer = undefined;
    }
    stale.abortController.abort();
    this.#activeCountdown = null;
    const nextAttemptSeq = ++this.#countdownAttemptSeq;

    this.#emitEvent({
      kind: "countdown_cancelled",
      countdownId: stalePayload.countdownId,
      sessionId: stalePayload.sessionId,
      meetingId: stalePayload.meetingId,
      detected_app: { ...stalePayload.detected_app },
      transcription_destination: cloudAttribution.destination,
      reason: "active_call_detected",
      timestampMs: this.#now(),
    });

    this.#startCountdown({
      attemptSeq: nextAttemptSeq,
      sessionId: stalePayload.sessionId,
      meetingId: stalePayload.meetingId,
      detectedApp: { ...stalePayload.detected_app },
      attribution: cloudAttribution,
    });
  }

  #checkActiveCountdownCancelReason(
    active: ActiveCountdown,
  ): MeetingCallDetectorReason | null {
    if (!this.#settings.enabled) return "disabled";
    if (this.#screenLocked) return "screen_locked";
    if (this.#isAnyRecordingActive()) return "already_recording";
    if (this.#settings.respectDoNotDisturb && this.#dndActive) {
      return "dnd_active";
    }
    if (this.#isDictationBusy()) return "dictation_active";
    if (
      !this.#noteContext.isUnrecordedNote ||
      this.#noteContext.meetingId !== active.payload.meetingId
    ) {
      return "note_switched";
    }
    if (!this.#activeCall) return "call_ended";
    if (
      isMeetingAppExcluded(this.#activeCall.app, this.#settings.excludedApps)
    ) {
      return "app_excluded";
    }
    return null;
  }

  #applyCountdownCancellation(reason: MeetingCallDetectorReason): void {
    this.#countdownAttemptSeq += 1;
    this.#cancelCountdownInternal(reason, true);
    if (reason === "disabled") {
      this.#state = "disabled";
    } else if (reason === "already_recording") {
      this.#state = "recording_monitored";
    } else if (reason === "call_ended") {
      this.#state = "idle";
    } else if (reason === "note_switched") {
      this.#state = this.#activeCall ? "suppressed" : "idle";
    } else {
      this.#state = "suppressed";
    }
    this.#reason = reason;
    this.#emitState();
  }

  async #resolveAttribution(
    signal?: AbortSignal,
  ): Promise<ResolvedTranscriptionAttribution> {
    let mainRoute: ResolvedTranscriptionAttribution | null = null;
    const hasMainResolver = Boolean(this.#resolveTranscriptionRoute);
    if (this.#resolveTranscriptionRoute) {
      try {
        mainRoute = await this.#resolveTranscriptionRoute(signal);
      } catch {
        // Fail closed on resolver errors.
        mainRoute = null;
      }
    }
    return resolveHonestTranscriptionDestination({
      mainRoute,
      hasMainResolver,
      ...(this.#noteContext.transcriptionDestination
        ? { noteDestination: this.#noteContext.transcriptionDestination }
        : {}),
      ...(this.#noteContext.providerLabel
        ? { noteProviderLabel: this.#noteContext.providerLabel }
        : {}),
    });
  }

  async #tickCountdown(active: ActiveCountdown): Promise<void> {
    if (
      this.#disposed ||
      this.#activeCountdown !== active ||
      active.actionInFlight
    ) {
      return;
    }

    const preCancelReason = this.#checkActiveCountdownCancelReason(active);
    if (preCancelReason) {
      this.#applyCountdownCancellation(preCancelReason);
      return;
    }

    // Revalidate live transcription destination before emitting EVERY tick
    // AND before emitting `auto_capture_triggered` at countdown completion.
    const attribution = await this.#resolveAttribution(
      active.abortController.signal,
    );

    if (
      this.#disposed ||
      this.#activeCountdown !== active ||
      active.actionInFlight ||
      active.abortController.signal.aborted
    ) {
      return;
    }

    const postCancelReason = this.#checkActiveCountdownCancelReason(active);
    if (postCancelReason) {
      this.#applyCountdownCancellation(postCancelReason);
      return;
    }

    // Strict fail-closed privacy escalation: if a countdown started under
    // "local" and revalidation now observes "cloud", NEVER emit
    // `auto_capture_triggered` or continue ticking down under stale consent —
    // restart a fresh full 5-second countdown explicitly warning of "cloud".
    if (
      active.payload.transcription_destination === "local" &&
      attribution.destination === "cloud"
    ) {
      this.#escalateCountdownToCloud(active, attribution);
      return;
    }

    // Live truth update (including safe "cloud" -> "local" transitions).
    this.#lastAttribution = attribution;
    const nextSeconds = Math.max(0, active.payload.countdown_seconds - 1);
    active.payload = {
      ...active.payload,
      countdown_seconds: nextSeconds,
      transcription_destination: attribution.destination,
      providerLabel: attribution.providerLabel,
    };

    if (nextSeconds > 0) {
      this.#emitEvent({
        kind: "countdown_tick",
        countdown: { ...active.payload },
        timestampMs: this.#now(),
      });
      this.#emitState();
      this.#scheduleNextCountdownTick(active);
      return;
    }

    // Countdown reached 0 with freshly revalidated destination: complete once.
    const completed = active.payload;
    if (active.timer) {
      clearTimeout(active.timer);
      active.timer = undefined;
    }
    active.abortController.abort();
    this.#activeCountdown = null;
    this.#countdownAttemptSeq += 1;
    this.#triggeredSessionId = completed.sessionId;
    this.#state = "suppressed";
    this.#reason = "countdown_completed";

    this.#emitEvent({
      kind: "countdown_tick",
      countdown: { ...completed },
      timestampMs: this.#now(),
    });
    this.#emitEvent({
      kind: "auto_capture_triggered",
      countdownId: completed.countdownId,
      sessionId: completed.sessionId,
      meetingId: completed.meetingId,
      detected_app: { ...completed.detected_app },
      transcription_destination: attribution.destination,
      providerLabel: attribution.providerLabel,
      reason: "countdown_completed",
      timestampMs: this.#now(),
    });
    this.#emitState();
  }

  #cancelCountdownInternal(
    reason: MeetingCallDetectorReason,
    emitEvent: boolean,
  ): void {
    const active = this.#activeCountdown;
    if (!active) return;
    if (active.timer) {
      clearTimeout(active.timer);
      active.timer = undefined;
    }
    active.abortController.abort();
    this.#activeCountdown = null;

    if (emitEvent) {
      this.#emitEvent({
        kind: "countdown_cancelled",
        countdownId: active.payload.countdownId,
        sessionId: active.payload.sessionId,
        meetingId: active.payload.meetingId,
        detected_app: { ...active.payload.detected_app },
        transcription_destination: active.payload.transcription_destination,
        reason,
        timestampMs: this.#now(),
      });
    }
  }

  #startAutoStopGraceIfNeeded(monitored: MonitoredRecordingCall): void {
    if (this.#activeAutoStop) return;
    if (this.#autoStopTriggeredSessionId === monitored.sessionId) return;

    const totalGraceSeconds = this.#settings.autoStopGraceSeconds;
    const timer = setInterval(() => {
      this.#tickAutoStop();
    }, AUTO_STOP_TICK_MS);
    timer.unref?.();

    this.#activeAutoStop = {
      sessionId: monitored.sessionId,
      meetingId: monitored.meetingId ?? this.#noteContext.meetingId,
      app: { ...monitored.app },
      totalGraceSeconds,
      remainingSeconds: totalGraceSeconds,
      timer,
    };
    this.#state = "auto_stop_pending";
    this.#reason = "call_ended";

    this.#emitEvent({
      kind: "auto_stop_pending",
      sessionId: monitored.sessionId,
      meetingId: this.#activeAutoStop.meetingId,
      detected_app: { ...monitored.app },
      graceSecondsRemaining: totalGraceSeconds,
      totalGraceSeconds,
      reason: "call_ended",
      timestampMs: this.#now(),
    });
  }

  #tickAutoStop(): void {
    const pending = this.#activeAutoStop;
    if (!pending || this.#disposed) return;

    if (!this.#settings.enabled || !this.#settings.autoStopOnCallEnd) {
      this.#cancelAutoStopInternal("disabled", true);
      this.#state = this.#settings.enabled ? "idle" : "disabled";
      this.#reason = "disabled";
      this.#emitState();
      return;
    }

    if (!this.#isAnyRecordingActive()) {
      this.#cancelAutoStopInternal("recording_stopped", true);
      this.#monitoredRecordingCall = null;
      this.#state = "idle";
      this.#reason = "recording_stopped";
      this.#emitState();
      return;
    }

    const nextRemaining = Math.max(0, pending.remainingSeconds - 1);
    pending.remainingSeconds = nextRemaining;

    if (nextRemaining > 0) {
      this.#emitEvent({
        kind: "auto_stop_pending",
        sessionId: pending.sessionId,
        meetingId: pending.meetingId,
        detected_app: { ...pending.app },
        graceSecondsRemaining: nextRemaining,
        totalGraceSeconds: pending.totalGraceSeconds,
        reason: "call_ended",
        timestampMs: this.#now(),
      });
      this.#emitState();
      return;
    }

    // Grace period elapsed with sustained mic release -> trigger safe auto-stop ONCE!
    clearInterval(pending.timer);
    this.#activeAutoStop = null;
    this.#monitoredRecordingCall = null;
    this.#autoStopTriggeredSessionId = pending.sessionId;
    this.#autoStopTriggered = true;
    this.#state = "idle";
    this.#reason = "call_ended";

    this.#emitEvent({
      kind: "auto_stop_triggered",
      autoStopTriggered: true,
      sessionId: pending.sessionId,
      meetingId: pending.meetingId,
      detected_app: { ...pending.app },
      reason: "call_ended",
      timestampMs: this.#now(),
    });
    this.#emitState();
  }

  #cancelAutoStopInternal(
    reason:
      | "active_call_detected"
      | "disabled"
      | "recording_stopped"
      | "disposed",
    emitEvent: boolean,
  ): void {
    const pending = this.#activeAutoStop;
    if (!pending) return;
    clearInterval(pending.timer);
    this.#activeAutoStop = null;

    if (emitEvent) {
      this.#emitEvent({
        kind: "auto_stop_cancelled",
        sessionId: pending.sessionId,
        meetingId: pending.meetingId,
        detected_app: { ...pending.app },
        reason,
        timestampMs: this.#now(),
      });
    }
  }

  #emitState(): void {
    const snapshot = this.getState();
    this.#ctx?.bus.emit("meeting-call-detector.changed", snapshot);
    for (const listener of this.#stateListeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  #emitEvent(event: MeetingCallDetectorEvent): void {
    this.#ctx?.bus.emit("meeting-call-detector.event", event);
    for (const listener of this.#eventListeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
}
