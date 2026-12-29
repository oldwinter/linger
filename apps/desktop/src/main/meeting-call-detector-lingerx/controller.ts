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
const ATTRIBUTION_TEARDOWN_DRAIN_MS = 50;
const CAPABILITY_STOP_DRAIN_MS = 500;

function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  if (!signal) {
    return promise.then((value) => ({ aborted: false as const, value }));
  }
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.resolve({ aborted: true as const });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      promise.catch(() => undefined);
      resolve({ aborted: true });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve({ aborted: false, value });
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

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

interface ActiveAttributionLookup {
  readonly generation: number;
  readonly abortController: AbortController;
  readonly sessionId: string;
  readonly meetingId: string;
}

interface TrackedAttributionTask {
  readonly abortController: AbortController;
  readonly settledPromise: Promise<void>;
}

interface StartCallerWaiter {
  readonly signal?: AbortSignal;
  readonly onAbort?: () => void;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

interface ActiveStartSession {
  readonly epoch: number;
  readonly abortController: AbortController;
  readonly waiters: Set<StartCallerWaiter>;
  readonly drainingWaiters: Set<StartCallerWaiter>;
  registered: boolean;
  finalizing: boolean;
}

/**
 * Coordinates metadata-only OS meeting call detection, debounce, 5-second
 * countdown disclosure, and opt-in call-end auto-stop.
 *
 * Lifecycle contract:
 * - `start(ctx)` is idempotent while starting or started, rolls back all
 *   subscriptions if cancelled via `ctx.signal` or interrupted before
 *   completion, and fails closed (rejects) once `dispose()` has been called.
 * - `stop()` is reversible: it tears down timers, subscriptions, active
 *   countdowns/auto-stops, and in-flight probes/attribution requests without
 *   disposing the injected platform probe, so a subsequent `start(ctx)` can
 *   restart cleanly. If `dispose()` has already been called, `stop()` awaits
 *   that terminal shutdown instead.
 * - `dispose()` is terminal and idempotent: it performs full teardown plus
 *   `probe.dispose()`, permanently ending the controller lifecycle.
 */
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
  #suspended = false;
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
  #activeCapabilityPromise: Promise<void> | null = null;
  #activeAttribution: ActiveAttributionLookup | null = null;
  #attributionGeneration = 0;
  readonly #trackedAttributionTasks = new Set<TrackedAttributionTask>();
  #started = false;
  #lifecycleEpoch = 0;
  #lifecycleBusy = false;
  #lifecycleCurrent: Promise<void> | null = null;
  #lifecycleTail: Promise<void> = Promise.resolve();
  #subscriptionsEpoch: number | null = null;
  #activeStartSession: ActiveStartSession | null = null;
  #probeDisposePromise: Promise<void> | null = null;
  readonly #disposeAbort = new AbortController();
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

  /**
   * Starts the detector and registers runtime subscriptions. Idempotent when
   * already starting or started; rolls back all subscriptions if all active
   * callers abort mid-flight; rejects once `dispose()` has permanently torn
   * down the probe.
   */
  start(ctx: ModuleContext): Promise<void> {
    if (this.#disposed) {
      return Promise.reject(
        new Error(
          "MeetingCallDetectorController has been disposed and cannot be restarted.",
        ),
      );
    }
    if (ctx.signal?.aborted) return Promise.resolve();

    const activeSession = this.#activeStartSession;
    if (
      activeSession &&
      activeSession.epoch === this.#lifecycleEpoch &&
      !activeSession.abortController.signal.aborted
    ) {
      return this.#attachStartWaiter(activeSession, ctx.signal);
    }
    if (this.#started && !this.#lifecycleBusy) return Promise.resolve();

    const myEpoch = ++this.#lifecycleEpoch;
    const session: ActiveStartSession = {
      epoch: myEpoch,
      abortController: new AbortController(),
      waiters: new Set(),
      drainingWaiters: new Set(),
      registered: false,
      finalizing: true,
    };
    this.#activeStartSession = session;
    const callerPromise = this.#attachStartWaiter(session, ctx.signal);

    const run = this.#enqueueLifecycle(() => this.#runStart(ctx, session));
    void run.then(
      () => {
        if (this.#activeStartSession === session) {
          this.#activeStartSession = null;
        }
        this.#settleAllStartWaiters(session);
      },
      (error: unknown) => {
        if (this.#activeStartSession === session) {
          this.#activeStartSession = null;
        }
        this.#settleAllStartWaiters(session, error);
      },
    );
    return callerPromise;
  }

  #attachStartWaiter(
    session: ActiveStartSession,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const onAbort = signal
        ? (): void => {
            if (!session.waiters.delete(waiter)) return;
            // Only abort and roll back the shared startup when ZERO non-aborted
            // callers remain; aborting one caller's signal never breaks another
            // concurrent caller awaiting the same startup.
            if (session.waiters.size === 0) {
              // Keep the last aborting caller waiting until #runStart finishes
              // its rollback/finally so `await startPromise` guarantees the
              // lifecycle queue has drained.
              session.drainingWaiters.add(waiter);
              session.abortController.abort();
              if (session.registered && session.finalizing) {
                this.#rollbackFailedStart(session.epoch);
              }
              return;
            }
            resolve();
          }
        : undefined;
      const waiter: StartCallerWaiter = {
        ...(signal ? { signal } : {}),
        ...(onAbort ? { onAbort } : {}),
        resolve,
        reject,
      };
      session.waiters.add(waiter);
      if (signal && onAbort) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  #detachStartWaiterListeners(session: ActiveStartSession): void {
    for (const waiter of session.waiters) {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
    }
  }

  #settleAllStartWaiters(session: ActiveStartSession, error?: unknown): void {
    const waiters = [...session.waiters, ...session.drainingWaiters];
    session.waiters.clear();
    session.drainingWaiters.clear();
    for (const waiter of waiters) {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      if (error !== undefined) {
        waiter.reject(error);
      } else {
        waiter.resolve();
      }
    }
  }

  #enqueueLifecycle(task: () => Promise<void>): Promise<void> {
    let resolveRun!: () => void;
    let rejectRun!: (error: unknown) => void;
    const run = new Promise<void>((resolve, reject) => {
      resolveRun = resolve;
      rejectRun = reject;
    });
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    const prevTail = this.#lifecycleBusy ? this.#lifecycleTail : null;
    // Publish queue tail and busy state synchronously BEFORE executing `task`,
    // so any synchronous re-entrant start()/stop()/dispose() inside `task()`
    // strictly chains AFTER `run` in FIFO order.
    this.#lifecycleBusy = true;
    this.#lifecycleCurrent = run;
    this.#lifecycleTail = tail;

    const invoke = (): void => {
      let inner: Promise<void>;
      try {
        inner = task();
      } catch (error) {
        inner = Promise.reject(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
      inner.then(
        () => {
          if (this.#lifecycleCurrent === run) {
            this.#lifecycleBusy = false;
          }
          resolveRun();
        },
        (error: unknown) => {
          if (this.#lifecycleCurrent === run) {
            this.#lifecycleBusy = false;
          }
          rejectRun(error);
        },
      );
    };

    if (prevTail === null) {
      invoke();
    } else {
      void prevTail.then(invoke);
    }
    return run;
  }

  async #runStart(
    ctx: ModuleContext,
    session: ActiveStartSession,
  ): Promise<void> {
    const myEpoch = session.epoch;
    const startAbort = session.abortController;
    const isStillActive = (): boolean =>
      !this.#disposed &&
      myEpoch === this.#lifecycleEpoch &&
      !startAbort.signal.aborted &&
      session.waiters.size > 0;

    if (!isStillActive()) {
      return;
    }
    if (this.#started) {
      return;
    }

    // Collect subscriptions strictly in a per-start local array and check
    // cancellation after EVERY step so a synchronous abort/stop/dispose inside
    // any subscribe() call immediately drains all registered handles without
    // continuing registration or touching a newer start's subscriptions.
    const localUnsubs: (() => void)[] = [];
    const drainLocalUnsubs = (): void => {
      for (const off of localUnsubs.splice(0)) {
        try {
          off();
        } catch {
          // Ignore unsubscribe failures on rollback.
        }
      }
    };
    const rollbackThisStart = (): void => {
      drainLocalUnsubs();
      this.#rollbackFailedStart(myEpoch);
    };

    try {
      this.#ctx = ctx;
      this.#settings = normalizeStoredSettings(
        ctx.config.get().meetingCallDetector,
      );
      this.#windowMeetingRecordingActive =
        this.#recordingMonitor?.isMeetingRecordingActive() ?? false;
      this.#dictationActive =
        this.#dictationMonitor?.isGlobalDictationActive() ?? false;

      if (!this.#collectStartSubscriptions(ctx, localUnsubs, isStillActive)) {
        rollbackThisStart();
        return;
      }

      // Publish the collected subscriptions only after all steps succeeded and
      // this start attempt is still active.
      this.#clearSubscriptions();
      this.#subscriptionsEpoch = myEpoch;
      this.#unsubscribe.push(...localUnsubs.splice(0));
      session.registered = true;

      let rawCapability: Promise<MeetingCallDetectorPlatformCapability>;
      try {
        rawCapability = Promise.resolve(
          this.#probe.getCapability(startAbort.signal),
        );
      } catch (error) {
        rawCapability = Promise.reject(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
      const settledCapability = rawCapability
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          if (this.#activeCapabilityPromise === settledCapability) {
            this.#activeCapabilityPromise = null;
          }
        });
      this.#activeCapabilityPromise = settledCapability;

      try {
        const capOutcome = await raceWithAbort(
          rawCapability,
          startAbort.signal,
        );
        if (capOutcome.aborted) {
          rollbackThisStart();
          return;
        }
        this.#capability = capOutcome.value;
      } catch {
        if (!isStillActive()) {
          rollbackThisStart();
          return;
        }
        this.#capability = {
          supported: false,
          platform: this.#probe.platform,
          mode: "unsupported",
          reason: "Failed to query OS meeting call probe capability.",
        };
      }

      if (!isStillActive()) {
        rollbackThisStart();
        return;
      }

      this.#started = true;
      this.#syncLifecycleState();
      this.#emitState();

      if (!this.#started || !isStillActive()) {
        rollbackThisStart();
        return;
      }

      session.finalizing = false;
      this.#detachStartWaiterListeners(session);

      if (
        this.#settings.enabled &&
        this.#capability.supported &&
        !this.#isSystemPaused()
      ) {
        this.#startPolling();
        void this.pollNow();
      }
    } catch (error) {
      rollbackThisStart();
      throw error;
    } finally {
      drainLocalUnsubs();
      session.finalizing = false;
      this.#detachStartWaiterListeners(session);
      if (this.#activeStartSession === session) {
        this.#activeStartSession = null;
      }
    }
  }

  #collectStartSubscriptions(
    ctx: ModuleContext,
    localUnsubs: (() => void)[],
    isStillActive: () => boolean,
  ): boolean {
    const registerStep = (subscribeFn: () => () => void): boolean => {
      if (!isStillActive()) return false;
      const off = subscribeFn();
      localUnsubs.push(off);
      return isStillActive();
    };

    if (this.#recordingMonitor?.subscribe) {
      const subscribe = this.#recordingMonitor.subscribe.bind(
        this.#recordingMonitor,
      );
      if (
        !registerStep(() =>
          subscribe((active) => {
            this.#handleExternalRecordingChange(active);
          }),
        )
      ) {
        return false;
      }
    }
    if (this.#dictationMonitor?.subscribe) {
      const subscribe = this.#dictationMonitor.subscribe.bind(
        this.#dictationMonitor,
      );
      if (
        !registerStep(() =>
          subscribe((active) => {
            this.#handleDictationChange(active);
          }),
        )
      ) {
        return false;
      }
    }
    if (this.#screenMonitor) {
      const subscribe = this.#screenMonitor.subscribe.bind(this.#screenMonitor);
      if (
        !registerStep(() =>
          subscribe((event) => {
            this.#handleScreenEvent(event);
          }),
        )
      ) {
        return false;
      }
    }
    if (
      !registerStep(() =>
        ctx.bus.on("meeting-recording.changed", (active) => {
          this.#handleExternalRecordingChange(active);
        }),
      )
    ) {
      return false;
    }
    if (
      !registerStep(() =>
        ctx.bus.on("global-dictation.changed", (snapshot) => {
          const busy =
            snapshot.state === "listening" || snapshot.state === "transcribing";
          this.#handleDictationChange(busy);
        }),
      )
    ) {
      return false;
    }
    return isStillActive();
  }

  #clearSubscriptions(expectedEpoch?: number): void {
    if (
      expectedEpoch !== undefined &&
      this.#subscriptionsEpoch !== expectedEpoch
    ) {
      return;
    }
    this.#subscriptionsEpoch = null;
    for (const off of this.#unsubscribe.splice(0)) {
      try {
        off();
      } catch {
        // Ignore unsubscribe failures on teardown or rollback.
      }
    }
  }

  #rollbackFailedStart(myEpoch: number): void {
    if (this.#subscriptionsEpoch === myEpoch) {
      this.#clearSubscriptions(myEpoch);
    }
    if (this.#lifecycleEpoch !== myEpoch) {
      return;
    }
    this.#started = false;
    this.#activeCall = null;
    this.#excludedDetectedApp = null;
    this.#dndActive = false;
    this.#ctx = undefined;
    this.#stopPolling();
    this.#abortActiveProbe();
    this.#abortActiveAttribution();
    this.#abortAllTrackedAttributions();
    if (!this.#disposed) {
      this.#state = "disabled";
      this.#reason = null;
    }
  }

  #disposeProbeOnce(): Promise<void> {
    if (this.#probeDisposePromise) return this.#probeDisposePromise;
    let resolveDispose!: () => void;
    const deferred = new Promise<void>((resolve) => {
      resolveDispose = resolve;
    });
    // Store the deferred handle synchronously BEFORE invoking probe.dispose()
    // so concurrent or re-entrant dispose() calls invoke probe.dispose() at most once.
    this.#probeDisposePromise = deferred;
    let raw: Promise<void>;
    try {
      raw = Promise.resolve(this.#probe.dispose());
    } catch (error) {
      raw = Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
    void raw.then(
      () => resolveDispose(),
      () => resolveDispose(),
    );
    return deferred;
  }

  #abortInFlightForTeardown(
    reason: "disabled" | "disposed",
    maxStartEpoch: number,
  ): void {
    this.#started = false;
    this.#countdownAttemptSeq += 1;
    const activeStart = this.#activeStartSession;
    if (activeStart && activeStart.epoch <= maxStartEpoch) {
      this.#activeStartSession = null;
      activeStart.abortController.abort();
    }
    this.#stopPolling();
    this.#clearSubscriptions();
    this.#cancelCountdownInternal(reason, false);
    this.#cancelAutoStopInternal(reason, false);
    this.#abortActiveProbe();
    this.#abortActiveAttribution();
    this.#abortAllTrackedAttributions();
  }

  /**
   * Reversible lifecycle stop: removes all subscriptions, stops polling,
   * cancels active countdowns/auto-stops, and aborts in-flight probes and
   * attribution lookups without disposing the underlying platform probe.
   * Preserves known lock/suspend pause flags until positively cleared by
   * unlock/resume, and resets note context so restart requires fresh context.
   * When `dispose()` has already started, awaits that terminal shutdown.
   */
  stop(): Promise<void> {
    if (this.#disposed) {
      return this.#disposePromise ?? Promise.resolve();
    }
    const stopEpoch = ++this.#lifecycleEpoch;
    this.#abortInFlightForTeardown("disabled", stopEpoch);

    return this.#enqueueLifecycle(() =>
      this.#teardownRuntime("disabled", false, stopEpoch),
    );
  }

  /**
   * Terminal, idempotent shutdown: performs full runtime teardown and disposes
   * the underlying platform probe permanently.
   */
  dispose(): Promise<void> {
    if (this.#disposePromise) return this.#disposePromise;
    this.#disposed = true;
    this.#disposeAbort.abort();
    const disposeEpoch = ++this.#lifecycleEpoch;

    // Publish #disposePromise synchronously BEFORE firing abort listeners or
    // invoking probe.dispose() so re-entrant dispose() returns this promise.
    let resolveDispose!: () => void;
    const publicDisposePromise = new Promise<void>((resolve) => {
      resolveDispose = resolve;
    });
    this.#disposePromise = publicDisposePromise;

    // Abort in-flight work AND start probe.dispose() immediately so a blocked
    // probe.getCapability() waiting on probe.dispose() unblocks immediately.
    this.#abortInFlightForTeardown("disposed", disposeEpoch);
    const probeDispose = this.#disposeProbeOnce();

    const queued = this.#enqueueLifecycle(() =>
      this.#teardownRuntime("disposed", true, disposeEpoch),
    );
    void Promise.allSettled([queued, probeDispose]).then(() => {
      resolveDispose();
    });
    return publicDisposePromise;
  }

  async #teardownRuntime(
    reason: "disabled" | "disposed",
    disposeProbe: boolean,
    teardownEpoch: number,
  ): Promise<void> {
    this.#abortInFlightForTeardown(reason, teardownEpoch);

    const activeProbe = this.#activeProbePromise;
    const activeCapability =
      !disposeProbe && !this.#disposed ? this.#activeCapabilityPromise : null;
    const attributionTasks = [...this.#trackedAttributionTasks];
    await Promise.allSettled([
      ...(activeProbe ? [activeProbe] : []),
      ...(activeCapability
        ? [this.#drainCapabilityOnStop(activeCapability)]
        : []),
      ...(attributionTasks.length > 0
        ? [this.#drainAttributionCleanup(attributionTasks)]
        : []),
      ...(disposeProbe ? [this.#disposeProbeOnce()] : []),
    ]);

    this.#stopPolling();
    this.#clearSubscriptions();
    this.#ctx = undefined;
    this.#dndActive = false;
    this.#windowMeetingRecordingActive = false;
    this.#dictationActive = false;
    this.#noteContext = {
      meetingId: null,
      isRecording: false,
      isUnrecordedNote: false,
    };
    this.#activeCall = null;
    this.#excludedDetectedApp = null;
    this.#monitoredRecordingCall = null;
    this.#skippedSessionId = null;
    this.#triggeredSessionId = null;
    this.#autoStopTriggeredSessionId = null;
    this.#autoStopTriggered = false;
    if (disposeProbe || !this.#disposed) {
      this.#state = "disabled";
      this.#reason = disposeProbe ? "disposed" : reason;
    }
  }

  async #drainCapabilityOnStop(capability: Promise<void>): Promise<void> {
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const onDispose = (): void => {
      resolveStopWait();
    };
    let resolveStopWait!: () => void;
    const boundedWait = new Promise<void>((resolve) => {
      resolveStopWait = resolve;
      drainTimer = setTimeout(resolve, CAPABILITY_STOP_DRAIN_MS);
    });
    if (this.#disposeAbort.signal.aborted) {
      if (drainTimer) clearTimeout(drainTimer);
      return;
    }
    this.#disposeAbort.signal.addEventListener("abort", onDispose, {
      once: true,
    });
    try {
      await Promise.race([capability, boundedWait]);
    } finally {
      this.#disposeAbort.signal.removeEventListener("abort", onDispose);
      if (drainTimer) {
        clearTimeout(drainTimer);
      }
      if (this.#activeCapabilityPromise === capability) {
        this.#activeCapabilityPromise = null;
      }
    }
  }

  async #drainAttributionCleanup(
    tasks: readonly TrackedAttributionTask[],
  ): Promise<void> {
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const boundedWait = new Promise<void>((resolve) => {
      // Keep the 50ms drain timer referenced while dispose()/stop() is actively
      // awaited so a hanging pre-fetch promise cannot leave an unsettled await;
      // the timer is always cleared immediately once cooperative tasks settle.
      drainTimer = setTimeout(resolve, ATTRIBUTION_TEARDOWN_DRAIN_MS);
    });
    try {
      await Promise.race([
        Promise.allSettled(tasks.map((task) => task.settledPromise)),
        boundedWait,
      ]);
    } finally {
      if (drainTimer) {
        clearTimeout(drainTimer);
      }
      // Evict already-aborted tasks from this drain pass (including permanently
      // hung pre-fetch promises that outlived the bounded wait) so subsequent
      // stop()/dispose() calls do not repeatedly pay another drain timeout.
      for (const task of tasks) {
        this.#trackedAttributionTasks.delete(task);
      }
    }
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
      screenLocked: this.#isSystemPaused(),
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
      this.#activeCall = null;
      this.#excludedDetectedApp = null;
      this.#monitoredRecordingCall = null;
      this.#stopPolling();
      this.#abortActiveProbe();
      this.#abortActiveAttribution();
      this.#abortAllTrackedAttributions();
      this.#cancelCountdownInternal("disabled", true);
      this.#cancelAutoStopInternal("disabled", true);
      this.#state = "disabled";
      this.#reason = "disabled";
      this.#emitState();
      return this.getSettings();
    }

    if (!this.#started || this.#disposed) {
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

    if (
      next.respectDoNotDisturb &&
      this.#dndActive &&
      (this.#activeCountdown || this.#activeAttribution)
    ) {
      this.#countdownAttemptSeq += 1;
      this.#abortActiveAttribution();
      this.#cancelCountdownInternal("dnd_active", true);
      if (!this.#started || this.#disposed || !this.#settings.enabled) {
        return this.getSettings();
      }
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
      this.#abortActiveAttribution();
      if (this.#activeCountdown) {
        this.#cancelCountdownInternal("app_excluded", true);
      }
      if (!this.#started || this.#disposed || !this.#settings.enabled) {
        return this.getSettings();
      }
      this.#state = "suppressed";
      this.#reason = "app_excluded";
    }

    if (this.#activeCall && !this.#hasMetDetectDelay(this.#activeCall)) {
      if (this.#activeAttribution || this.#activeCountdown) {
        this.#countdownAttemptSeq += 1;
        this.#abortActiveAttribution();
        if (this.#activeCountdown) {
          this.#cancelCountdownInternal("active_call_detected", true);
        }
      }
      // Re-check all mutable state after synchronous countdown_cancelled /
      // abort listeners ran (a listener may have disabled the detector or
      // excluded the active app, clearing #activeCall).
      if (
        !this.#disposed &&
        this.#started &&
        this.#settings.enabled &&
        this.#activeCall &&
        !this.#activeCountdown &&
        !this.#isSystemPaused() &&
        !this.#isAnyRecordingActive() &&
        !(this.#settings.respectDoNotDisturb && this.#dndActive) &&
        !this.#isDictationBusy() &&
        !this.#hasMetDetectDelay(this.#activeCall) &&
        this.#skippedSessionId !== this.#activeCall.sessionId &&
        this.#triggeredSessionId !== this.#activeCall.sessionId
      ) {
        this.#state = "debouncing";
        this.#reason = "active_call_detected";
      }
    }

    if (!this.#started || this.#disposed || !this.#settings.enabled) {
      return this.getSettings();
    }

    if (!prev.enabled && this.#settings.enabled) {
      if (this.#isSystemPaused()) {
        this.#state = "suppressed";
        this.#reason = "screen_locked";
      } else {
        this.#state = "idle";
        this.#reason = null;
        this.#startPolling();
        void this.pollNow();
      }
    } else if (
      this.#activeCall &&
      !this.#activeCountdown &&
      !this.#isSystemPaused() &&
      this.#hasMetDetectDelay(this.#activeCall)
    ) {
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
      if (this.#activeCountdown || this.#activeAttribution) {
        this.#countdownAttemptSeq += 1;
        this.#abortActiveAttribution();
        this.#cancelCountdownInternal("already_recording", true);
      }
      if (
        this.#activeCall &&
        this.#started &&
        !this.#disposed &&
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

    // Immediately abort any in-flight pre-countdown attribution lookup if the
    // user left or switched away from the target unrecorded meeting note.
    if (this.#activeAttribution) {
      const switchedAwayFromAttribution =
        !next.isUnrecordedNote ||
        !next.meetingId ||
        next.meetingId !== this.#activeAttribution.meetingId;
      if (switchedAwayFromAttribution) {
        this.#countdownAttemptSeq += 1;
        this.#abortActiveAttribution();
        if (
          !this.#activeCountdown &&
          (!next.isUnrecordedNote || !next.meetingId)
        ) {
          this.#state =
            this.#settings.enabled && this.#capability.supported
              ? this.#activeCall
                ? "suppressed"
                : "idle"
              : this.#settings.enabled
                ? "unsupported"
                : "disabled";
          this.#reason = "note_switched";
        }
      }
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
      this.#started &&
      !this.#disposed &&
      this.#settings.enabled &&
      this.#capability.supported &&
      !this.#isSystemPaused() &&
      this.#activeCall &&
      this.#noteContext === next &&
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

    const attribution = await this.#resolveAttribution(active.abortController);

    if (
      this.#disposed ||
      !this.#started ||
      this.#activeCountdown !== active ||
      active.abortController.signal.aborted ||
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
      !this.#started ||
      !this.#settings.enabled ||
      !this.#capability.supported ||
      this.#isSystemPaused()
    ) {
      return this.getState();
    }
    if (this.#pollInFlight) {
      if (this.#pendingPollPromise) {
        return this.#pendingPollPromise;
      }
      const inFlight = this.#activeProbePromise;
      const followUp = (async (): Promise<MeetingCallDetectorStateSnapshot> => {
        try {
          if (inFlight) {
            await inFlight.catch(() => undefined);
          }
        } finally {
          this.#pendingPollPromise = null;
        }
        if (
          this.#disposed ||
          !this.#started ||
          !this.#settings.enabled ||
          !this.#capability.supported ||
          this.#isSystemPaused()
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
      !this.#started ||
      !this.#settings.enabled ||
      !this.#capability.supported ||
      this.#isSystemPaused()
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
        !this.#started ||
        abortController.signal.aborted ||
        !this.#settings.enabled ||
        this.#isSystemPaused()
      ) {
        return;
      }
      await this.#applyProbeResult(result);
    })().finally(() => {
      if (this.#activeProbeAbort === abortController) {
        this.#activeProbeAbort = null;
      }
      this.#pollInFlight = false;
      if (this.#activeProbePromise === run) {
        this.#activeProbePromise = null;
      }
    });

    this.#activeProbePromise = run;
    await run;
    return this.getState();
  }

  #isSystemPaused(): boolean {
    return this.#screenLocked || this.#suspended;
  }

  #abortActiveProbe(): void {
    if (!this.#activeProbeAbort) return;
    this.#activeProbeAbort.abort();
    this.#activeProbeAbort = null;
  }

  #abortActiveAttribution(): number {
    const generation = ++this.#attributionGeneration;
    const active = this.#activeAttribution;
    if (active) {
      this.#activeAttribution = null;
      active.abortController.abort();
    }
    return generation;
  }

  #abortAllTrackedAttributions(): void {
    for (const task of [...this.#trackedAttributionTasks]) {
      task.abortController.abort();
    }
  }

  #hasMetDetectDelay(call: ActiveCallSession): boolean {
    const requiredMs = this.#settings.detectDelaySeconds * 1_000;
    const elapsedMs = Math.max(0, this.#now() - call.firstDetectedAtMs);
    return elapsedMs >= requiredMs;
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
    if (this.#isSystemPaused()) {
      this.#state = "suppressed";
      this.#reason = "screen_locked";
      return;
    }
    this.#state = "idle";
    this.#reason = null;
  }

  #startPolling(): void {
    if (
      this.#pollTimer ||
      this.#disposed ||
      !this.#started ||
      !this.#settings.enabled ||
      !this.#capability.supported ||
      this.#isSystemPaused()
    ) {
      return;
    }
    this.#pollTimer = setInterval(() => {
      if (!this.#pollInFlight && !this.#isSystemPaused()) {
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
    if (this.#disposed || !this.#started || !this.#settings.enabled) return;

    if (active) {
      this.#autoStopTriggered = false;
      if (this.#activeCountdown || this.#activeAttribution) {
        this.#countdownAttemptSeq += 1;
        this.#abortActiveAttribution();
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
    if (this.#disposed || !this.#started || !this.#settings.enabled) return;

    if (active && (this.#activeCountdown || this.#activeAttribution)) {
      this.#countdownAttemptSeq += 1;
      this.#abortActiveAttribution();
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

    const wasPaused = this.#isSystemPaused();

    if (event === "lock-screen" || event === "suspend") {
      if (event === "lock-screen") {
        this.#screenLocked = true;
      } else {
        this.#suspended = true;
      }
      this.#countdownAttemptSeq += 1;
      // Reset continuous call debounce across lock/suspend boundaries BEFORE
      // firing synchronous abort callbacks so re-entrant handlers cannot start
      // fresh lookups against pre-lock call state.
      this.#activeCall = null;
      this.#excludedDetectedApp = null;
      this.#stopPolling();
      this.#abortActiveProbe();
      this.#abortActiveAttribution();
      this.#abortAllTrackedAttributions();
      if (this.#activeCountdown) {
        this.#cancelCountdownInternal("screen_locked", true);
      }
      if (this.#activeAutoStop) {
        // Cancel pending auto-stop grace timer across lock/suspend because
        // polling is paused and a reconnected mic cannot be observed until
        // unlock/resume; post-unlock requires a fresh negative probe + grace.
        this.#cancelAutoStopInternal("disabled", true);
      }
      if (
        this.#started &&
        this.#settings.enabled &&
        this.#capability.supported
      ) {
        this.#state = "suppressed";
        this.#reason = "screen_locked";
      }
      if (this.#started) {
        this.#emitState();
      }
      return;
    }

    if (event === "unlock-screen") {
      this.#screenLocked = false;
    } else {
      this.#suspended = false;
    }

    if (this.#isSystemPaused()) {
      // Remain paused until both screen lock and system suspend have cleared.
      return;
    }

    if (
      wasPaused &&
      this.#started &&
      this.#settings.enabled &&
      this.#capability.supported
    ) {
      this.#activeCall = null;
      this.#excludedDetectedApp = null;
      this.#startPolling();
      if (this.#state === "suppressed" && this.#reason === "screen_locked") {
        this.#state = "idle";
        this.#reason = null;
      }
      this.#emitState();
    }
  }

  async #applyProbeResult(result: MeetingCallProbeResult): Promise<void> {
    if (
      this.#disposed ||
      !this.#started ||
      !this.#settings.enabled ||
      this.#isSystemPaused()
    ) {
      return;
    }
    this.#dndActive = result.dndActive;

    const selection = result.micActive
      ? selectActiveMeetingApp(result.activeApps, this.#settings.excludedApps)
      : { eligibleApp: null, excludedApp: null };

    // Case 1: No active non-excluded meeting app detected.
    if (!selection.eligibleApp) {
      this.#excludedDetectedApp = selection.excludedApp;

      // Clear active call state BEFORE firing synchronous abort callbacks so
      // an abort listener re-entering reportMeetingNoteContext cannot launch a
      // fresh attribution lookup against a call that has already ended/excluded.
      const hadActiveCall = this.#activeCall !== null;
      this.#activeCall = null;
      // Call genuinely ended -> re-arm for the next call!
      if (!selection.excludedApp) {
        this.#skippedSessionId = null;
        this.#triggeredSessionId = null;
      }

      // Cancel active countdown or pending attribution immediately when call ends or becomes excluded.
      if (this.#activeCountdown || this.#activeAttribution) {
        this.#countdownAttemptSeq += 1;
        this.#abortActiveAttribution();
        const cancelReason: MeetingCallDetectorReason = selection.excludedApp
          ? "app_excluded"
          : "call_ended";
        this.#cancelCountdownInternal(cancelReason, true);
      }

      // Check opt-in auto-stop when an active meeting recording was paired with
      // a detected OS call. NEVER arm or advance auto-stop while the microphone
      // is still active (e.g. an unrecognized or excluded app holds the mic);
      // only a genuine microphone release (`!result.micActive`) counts as call-end.
      if (this.#isAnyRecordingActive() && this.#monitoredRecordingCall) {
        if (result.micActive) {
          if (this.#activeAutoStop) {
            this.#cancelAutoStopInternal("active_call_detected", true);
          }
          this.#state = "recording_monitored";
          this.#reason = "already_recording";
          this.#emitState();
          return;
        }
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
      } else if (this.#isSystemPaused()) {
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
      if (this.#activeCountdown || this.#activeAttribution) {
        this.#countdownAttemptSeq += 1;
        this.#abortActiveAttribution();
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
      if (this.#isSystemPaused()) {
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
    if (!call || this.#disposed || !this.#started || this.#isSystemPaused()) {
      return;
    }

    const decision = evaluateCountdownEligibility({
      enabled: this.#settings.enabled,
      platformSupported: this.#capability.supported,
      screenLocked: this.#isSystemPaused(),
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
      if (this.#activeAttribution) {
        this.#countdownAttemptSeq += 1;
        this.#abortActiveAttribution();
      }
      this.#state = "suppressed";
      this.#reason = decision.reason;
      this.#emitState();
      return;
    }

    // Eligible to start the 5-second countdown! Resolve transcription
    // destination honestly (fail-closed to "cloud" if unknown or cloud) with
    // an abort signal cancelled immediately on shutdown or state transitions.
    // Reserve a monotonic generation BEFORE aborting any prior lookup so a
    // synchronous abort listener re-entering reportMeetingNoteContext cannot
    // be overwritten or orphaned by this outer frame.
    const attemptSeq = ++this.#countdownAttemptSeq;
    const expectedSessionId = call.sessionId;
    const expectedMeetingId = this.#noteContext.meetingId!;
    const generation = this.#abortActiveAttribution();

    if (
      generation !== this.#attributionGeneration ||
      attemptSeq !== this.#countdownAttemptSeq ||
      this.#disposed ||
      !this.#started ||
      !this.#settings.enabled ||
      !this.#capability.supported ||
      this.#activeCountdown !== null ||
      this.#isSystemPaused() ||
      this.#isAnyRecordingActive() ||
      this.#isDictationBusy() ||
      (this.#settings.respectDoNotDisturb && this.#dndActive) ||
      this.#activeCall?.sessionId !== expectedSessionId ||
      isMeetingAppExcluded(this.#activeCall.app, this.#settings.excludedApps) ||
      !this.#noteContext.isUnrecordedNote ||
      this.#noteContext.meetingId !== expectedMeetingId ||
      this.#skippedSessionId === expectedSessionId ||
      this.#triggeredSessionId === expectedSessionId ||
      !this.#hasMetDetectDelay(this.#activeCall)
    ) {
      return;
    }

    const abortController = new AbortController();
    const lookup: ActiveAttributionLookup = {
      generation,
      abortController,
      sessionId: expectedSessionId,
      meetingId: expectedMeetingId,
    };
    this.#activeAttribution = lookup;

    let attribution: ResolvedTranscriptionAttribution;
    try {
      attribution = await this.#resolveAttribution(abortController);
    } finally {
      if (this.#activeAttribution === lookup) {
        this.#activeAttribution = null;
      }
    }

    // Re-check all invariants after async attribution lookup (zero TOCTOU).
    if (
      this.#disposed ||
      !this.#started ||
      generation !== this.#attributionGeneration ||
      abortController.signal.aborted ||
      attemptSeq !== this.#countdownAttemptSeq ||
      !this.#settings.enabled ||
      !this.#capability.supported ||
      this.#activeCountdown !== null ||
      this.#isSystemPaused() ||
      this.#isAnyRecordingActive() ||
      this.#isDictationBusy() ||
      (this.#settings.respectDoNotDisturb && this.#dndActive) ||
      this.#activeCall?.sessionId !== expectedSessionId ||
      isMeetingAppExcluded(this.#activeCall.app, this.#settings.excludedApps) ||
      !this.#noteContext.isUnrecordedNote ||
      this.#noteContext.meetingId !== expectedMeetingId ||
      this.#skippedSessionId === expectedSessionId ||
      this.#triggeredSessionId === expectedSessionId ||
      !this.#hasMetDetectDelay(this.#activeCall)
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
    if (this.#isSystemPaused()) return "screen_locked";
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
    if (!this.#hasMetDetectDelay(this.#activeCall)) {
      return "active_call_detected";
    }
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
    } else if (reason === "active_call_detected") {
      this.#state =
        this.#activeCall && !this.#hasMetDetectDelay(this.#activeCall)
          ? "debouncing"
          : "suppressed";
    } else if (reason === "note_switched") {
      this.#state = this.#activeCall ? "suppressed" : "idle";
    } else {
      this.#state = "suppressed";
    }
    this.#reason = reason;
    this.#emitState();
  }

  async #resolveAttribution(
    abortController?: AbortController,
  ): Promise<ResolvedTranscriptionAttribution> {
    let mainRoute: ResolvedTranscriptionAttribution | null = null;
    const hasMainResolver = Boolean(this.#resolveTranscriptionRoute);
    const signal = abortController?.signal;
    if (this.#resolveTranscriptionRoute && !signal?.aborted) {
      // Register the tracked task BEFORE invoking the resolver so even a
      // synchronous re-entrant dispose()/stop() inside the resolver observes
      // and drains its cooperative abort cleanup.
      let resolveSettled: (() => void) | undefined;
      let trackedTask: TrackedAttributionTask | undefined;
      if (abortController) {
        const settledPromise = new Promise<void>((resolve) => {
          resolveSettled = resolve;
        });
        trackedTask = { abortController, settledPromise };
        this.#trackedAttributionTasks.add(trackedTask);
      }

      let rawPromise: Promise<ResolvedTranscriptionAttribution | null>;
      try {
        rawPromise = Promise.resolve(this.#resolveTranscriptionRoute(signal));
      } catch (error) {
        rawPromise = Promise.reject(
          error instanceof Error ? error : new Error(String(error)),
        );
      }

      if (trackedTask) {
        const taskToRemove = trackedTask;
        const finishTask = resolveSettled!;
        void rawPromise.then(
          () => {
            this.#trackedAttributionTasks.delete(taskToRemove);
            finishTask();
          },
          () => {
            this.#trackedAttributionTasks.delete(taskToRemove);
            finishTask();
          },
        );
      }

      try {
        const outcome = await raceWithAbort(rawPromise, signal);
        mainRoute = outcome.aborted ? null : outcome.value;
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
      !this.#started ||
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
    const attribution = await this.#resolveAttribution(active.abortController);

    if (
      this.#disposed ||
      !this.#started ||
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
    if (!pending || this.#disposed || !this.#started) return;

    if (this.#isSystemPaused()) {
      this.#cancelAutoStopInternal("disabled", true);
      this.#state = "suppressed";
      this.#reason = "screen_locked";
      this.#emitState();
      return;
    }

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
