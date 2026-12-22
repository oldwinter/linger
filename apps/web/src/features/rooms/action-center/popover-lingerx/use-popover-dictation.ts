import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { pauseBotFmForExclusiveAudio } from "@/features/bot-fm/store";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";

import { spokenSeparator } from "../../chat/voice-mode/spoken-text";
import type { VoiceModeController } from "../../chat/voice-mode/voice-mode-controller";
import { voiceModeErrorCode } from "../../chat/voice-mode/voice-mode-errors";
import { useOptionalVoiceModeSession } from "../../chat/voice-mode/voice-mode-session";
import { isMicrophoneRefused } from "../../voice-control/microphone-devices";
import { useVoiceMediaPolicy } from "../../voice-control/use-voice-media-policy";
import { useOptionalVoiceControl } from "../../voice-control/voice-control-context";
import { tryAcquireVoicePublisherLease } from "../../voice-control/voice-publisher-lease";
import { activityPopoverMessages as pm } from "./activity-popover.messages";

export type PopoverDictationStatus =
  | "idle"
  | "connecting"
  | "recording"
  | "transcribing";

export type PopoverDictationUnavailableKind =
  | "busy"
  | "no_room"
  | "offline"
  | "unsupported";

export type PopoverDictationError =
  | { readonly kind: "busy" }
  | { readonly kind: "offline" }
  | { readonly kind: "permission_denied" }
  | { readonly kind: "runtime"; readonly detail?: string };

export type PopoverDictationNotice =
  | { readonly kind: "partial_timeout" }
  | { readonly kind: "partial_error" };

export interface UsePopoverDictationOptions {
  /**
   * Stable key scoping one dictation lifecycle (e.g. `itemKey + mode + room`).
   * Changing `contextKey` immediately aborts any active recording/transcription
   * and invalidates all late callbacks from prior runs.
   */
  readonly contextKey: string;
  readonly disabled: boolean;
  /**
   * Monotonic manual-edit generation reader. Any change in generation between
   * `start()` and a transcript callback/drain immediately invalidates late
   * speech so cleared or manually edited drafts never get stale tail words.
   */
  readonly getEditGeneration?: () => number;
  readonly isSimpleMode: boolean;
  readonly onAppendText: (spokenText: string) => void;
  /** Invoked synchronously when a new dictation run is accepted by `start()`. */
  readonly onRunStart?: () => void;
  readonly roomId?: string;
  readonly tenantId?: string;
}

export interface PopoverDictationState {
  readonly active: boolean;
  readonly available: boolean;
  readonly cancel: () => void;
  /** Cancels only when a run or non-idle dictation UI is active; no-op when idle. */
  readonly cancelIfActive: () => void;
  readonly clearError: () => void;
  readonly clearNotice: () => void;
  readonly errorMessage: string | null;
  readonly level: number;
  readonly liveText: string;
  readonly noticeMessage: string | null;
  readonly speechLoading: boolean;
  readonly start: () => void;
  readonly status: PopoverDictationStatus;
  readonly stop: () => Promise<void>;
  readonly unavailableKind: PopoverDictationUnavailableKind | null;
  readonly unavailableReason: string | null;
}

interface InternalViewState {
  readonly contextKey: string;
  readonly error: PopoverDictationError | null;
  readonly level: number;
  readonly liveText: string;
  readonly notice: PopoverDictationNotice | null;
  readonly speechLoading: boolean;
  readonly status: PopoverDictationStatus;
}

const IDLE_VIEW_BASE = {
  error: null,
  level: 0,
  liveText: "",
  notice: null,
  speechLoading: false,
  status: "idle" as const,
};

/**
 * Safely appends dictated words to an existing draft while preserving script
 * spacing rules (spaces between Latin words, no extra space for CJK) and never
 * overwriting or losing existing draft content.
 */
export function appendDictationText(existing: string, spoken: string): string {
  const words = spoken.trim();
  if (!words) return existing;
  if (existing.length === 0) return words;
  if (existing.trim().length === 0) return `${existing}${words}`;
  const separator = spokenSeparator(existing, words);
  return `${existing}${separator}${words}`;
}

function readBrowserOnline(): boolean {
  if (
    typeof navigator === "undefined" ||
    typeof navigator.onLine !== "boolean"
  ) {
    return true;
  }
  return navigator.onLine;
}

function classifyDictationError(
  error: unknown,
  fallbackDetail?: string,
): PopoverDictationError {
  if (isMicrophoneRefused(error)) {
    return { kind: "permission_denied" };
  }
  if (error instanceof PopoverDictationBusyError) {
    return { kind: "busy" };
  }
  if (error instanceof PopoverDictationOfflineError) {
    return { kind: "offline" };
  }
  const detail =
    error instanceof Error && error.message.trim()
      ? error.message.trim()
      : fallbackDetail?.trim() || undefined;
  return { detail, kind: "runtime" };
}

class PopoverDictationBusyError extends Error {
  constructor() {
    super(translate(pm.dictationMicBusy));
  }
}

class PopoverDictationOfflineError extends Error {
  constructor() {
    super(translate(pm.dictationOffline));
  }
}

/**
 * Independent, lightweight voice dictation hook for the Activity Popover
 * composer. Reuses TeamHub's `chat_dictation` transport and shared microphone
 * exclusivity leases (`VoiceControlContext` + cross-tab Web Lock) without any
 * coupling to full-duplex Voice Mode calls, room auto-send, or TTS playback.
 */
export function usePopoverDictation({
  contextKey,
  disabled,
  getEditGeneration,
  isSimpleMode,
  onAppendText,
  onRunStart,
  roomId,
  tenantId,
}: UsePopoverDictationOptions): PopoverDictationState {
  const { t } = useTranslation();
  const runtime = useOptionalTeamHubRuntime();
  const hardware = useOptionalVoiceControl();
  const voiceModeSession = useOptionalVoiceModeSession();

  const [online, setOnline] = useState<boolean>(readBrowserOnline);
  const [viewState, setViewState] = useState<InternalViewState>(() => ({
    contextKey,
    ...IDLE_VIEW_BASE,
  }));

  const policyEnabled = Boolean(runtime && tenantId && roomId && online);
  const policy = useVoiceMediaPolicy(tenantId ?? "", policyEnabled);

  const mountedRef = useRef(true);
  const activeRunRef = useRef<symbol | null>(null);
  const activeEditGenerationRef = useRef<number | null>(null);
  const stoppingRunRef = useRef<symbol | null>(null);
  const controllerRef = useRef<VoiceModeController | undefined>(undefined);
  const abortControllerRef = useRef<AbortController | undefined>(undefined);
  const stopControllerRef = useRef<AbortController | undefined>(undefined);
  const unsubscribeRef = useRef<(() => void) | undefined>(undefined);
  const pagehideCleanupRef = useRef<(() => void) | undefined>(undefined);

  const hardwareCaptureBusy =
    hardware?.captureState.status === "starting" ||
    hardware?.captureState.status === "recording" ||
    hardware?.captureState.status === "finalizing";
  const voiceModeBusy = Boolean(voiceModeSession?.session);
  const externalVoiceConflict = Boolean(voiceModeBusy || hardwareCaptureBusy);
  const blocked = disabled || externalVoiceConflict;

  // Synchronously reset UI state when contextKey changes (e.g. A -> B -> A) or
  // dictation becomes blocked (disabled / external voice call) so returning to
  // the original item or unblocking NEVER resurrects a stale recording strip.
  const [prevResetKey, setPrevResetKey] = useState({
    blocked,
    contextKey,
  });
  if (
    prevResetKey.contextKey !== contextKey ||
    prevResetKey.blocked !== blocked
  ) {
    setPrevResetKey({ blocked, contextKey });
    if (
      prevResetKey.contextKey !== contextKey ||
      (blocked && viewState.status !== "idle")
    ) {
      setViewState({
        contextKey,
        ...IDLE_VIEW_BASE,
      });
    }
  }

  const inCurrentContext = !blocked && viewState.contextKey === contextKey;
  const status: PopoverDictationStatus = inCurrentContext
    ? viewState.status
    : "idle";
  const active = status !== "idle";
  const liveText = inCurrentContext ? viewState.liveText : "";
  const level = inCurrentContext ? viewState.level : 0;
  const speechLoading = inCurrentContext && viewState.speechLoading;
  const error = viewState.contextKey === contextKey ? viewState.error : null;
  const notice = viewState.contextKey === contextKey ? viewState.notice : null;

  const micBusyByOther = Boolean(
    externalVoiceConflict || (hardware?.composerMicrophoneActive && !active),
  );

  const latestRef = useRef({
    contextKey,
    disabled,
    getEditGeneration,
    hardware,
    micBusyByOther,
    onAppendText,
    onRunStart,
    online,
    roomId,
    runtime,
    tenantId,
    voiceModeBusy,
  });
  useLayoutEffect(() => {
    latestRef.current = {
      contextKey,
      disabled,
      getEditGeneration,
      hardware,
      micBusyByOther,
      onAppendText,
      onRunStart,
      online,
      roomId,
      runtime,
      tenantId,
      voiceModeBusy,
    };
  });

  const detachActiveTransport = useCallback(() => {
    pagehideCleanupRef.current?.();
    pagehideCleanupRef.current = undefined;

    unsubscribeRef.current?.();
    unsubscribeRef.current = undefined;

    const stopController = stopControllerRef.current;
    stopControllerRef.current = undefined;
    stopController?.abort();

    const abortController = abortControllerRef.current;
    abortControllerRef.current = undefined;
    abortController?.abort();

    const controller = controllerRef.current;
    controllerRef.current = undefined;
    if (controller) {
      void controller.pause().catch(() => undefined);
    }
  }, []);

  const abortActiveRun = useCallback(() => {
    activeRunRef.current = null;
    activeEditGenerationRef.current = null;
    stoppingRunRef.current = null;
    detachActiveTransport();
  }, [detachActiveTransport]);

  // Track mount status and unconditionally release microphone/session on unmount.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortActiveRun();
    };
  }, [abortActiveRun]);

  // Changing itemKey or toggling Note only mode immediately aborts any in-flight
  // recording/transcription and invalidates all late callbacks for the old key.
  useEffect(() => {
    return () => {
      abortActiveRun();
    };
  }, [abortActiveRun, contextKey]);

  // Becoming disabled (e.g., submitting, target drift conflict, or item gone)
  // or losing the microphone to an external voice call/meeting capture
  // immediately aborts any active recording/transcription.
  useEffect(() => {
    if (!blocked) return;
    abortActiveRun();
  }, [abortActiveRun, blocked]);

  // Listen to browser online/offline transitions; going offline aborts active
  // dictation cleanly so the mic stream and lease never hang.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleOnline = () => setOnline(true);
    const handleOffline = () => {
      setOnline(false);
      if (activeRunRef.current !== null) {
        abortActiveRun();
        setViewState({
          contextKey: latestRef.current.contextKey,
          ...IDLE_VIEW_BASE,
          error: { kind: "offline" },
        });
      }
    };
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, [abortActiveRun]);

  const unavailableKind: PopoverDictationUnavailableKind | null = !online
    ? "offline"
    : !runtime || !tenantId || !roomId || !runtime.voiceEvents
      ? "no_room"
      : micBusyByOther
        ? "busy"
        : policy?.voice_media_supported !== true
          ? "unsupported"
          : null;

  const unavailableReason: string | null =
    unavailableKind === "offline"
      ? t(pm.dictationOffline)
      : unavailableKind === "busy"
        ? t(pm.dictationMicBusy)
        : unavailableKind === "unsupported" || unavailableKind === "no_room"
          ? t(pm.dictationUnavailable)
          : null;

  const available = unavailableKind === null && !disabled;

  const clearError = useCallback(() => {
    setViewState((current) =>
      current.contextKey === latestRef.current.contextKey &&
      current.error !== null
        ? { ...current, error: null }
        : current,
    );
  }, []);

  const clearNotice = useCallback(() => {
    setViewState((current) =>
      current.contextKey === latestRef.current.contextKey &&
      current.notice !== null
        ? { ...current, notice: null }
        : current,
    );
  }, []);

  const cancel = useCallback(() => {
    abortActiveRun();
    if (!mountedRef.current) return;
    setViewState({
      contextKey: latestRef.current.contextKey,
      ...IDLE_VIEW_BASE,
    });
  }, [abortActiveRun]);

  const cancelIfActive = useCallback(() => {
    if (activeRunRef.current === null) return;
    cancel();
  }, [cancel]);

  const stop = useCallback(async () => {
    const runId = activeRunRef.current;
    const controller = controllerRef.current;
    if (!runId || stoppingRunRef.current === runId) return;
    if (
      !controller ||
      (controller.getState().status === "connecting" &&
        !controller.getState().microphoneActive)
    ) {
      // Still loading/connecting before capture started: cancel immediately.
      cancel();
      return;
    }

    stoppingRunRef.current = runId;
    const expectedContextKey = latestRef.current.contextKey;
    const expectedEditGeneration = activeEditGenerationRef.current;
    if (mountedRef.current) {
      setViewState((current) =>
        current.contextKey === expectedContextKey
          ? {
              ...current,
              level: 0,
              speechLoading: false,
              status: "transcribing",
            }
          : current,
      );
    }

    // Synchronously cut local microphone capture via `stopSignal` AND break out
    // of any pending pre-ready opening handshake immediately so zero audio
    // after clicking Done can be recorded. Keep `abortControllerRef` intact so
    // a ready session can still drain trailing finals spoken BEFORE Done while
    // Cancel / Esc / item switch / manual edit mid-drain aborts instantaneously.
    const stopController = stopControllerRef.current;
    stopControllerRef.current = undefined;
    stopController?.abort();

    let leftover: string;
    let pauseError: string | undefined;
    let pauseErrorCode: string | undefined;
    let pauseCause: unknown;
    try {
      await Promise.all([controller.pause(), controller.whenDeliverySettles()]);
      const settled = controller.getState();
      leftover = settled.text.trim();
      pauseError = settled.error;
      pauseErrorCode = settled.errorCode;
    } catch (cause) {
      // Keep any words already captured before drain failure; do not crash stop.
      pauseCause = cause;
      const settled = controller.getState();
      leftover = settled.text.trim();
      pauseError =
        settled.error ?? (cause instanceof Error ? cause.message : undefined);
      pauseErrorCode = settled.errorCode ?? voiceModeErrorCode(cause);
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = undefined;
      }
      if (activeRunRef.current === runId) {
        abortControllerRef.current = undefined;
        stopControllerRef.current = undefined;
        pagehideCleanupRef.current?.();
        pagehideCleanupRef.current = undefined;
        unsubscribeRef.current?.();
        unsubscribeRef.current = undefined;
      }
    }

    const editGenerationUnchanged =
      expectedEditGeneration === null ||
      (latestRef.current.getEditGeneration?.() ?? expectedEditGeneration) ===
        expectedEditGeneration;

    // Strictly verify this exact run is STILL active, mounted, scoped to the
    // exact same item/mode/room, and no manual draft edit occurred before
    // applying trailing transcribed words.
    if (
      !mountedRef.current ||
      activeRunRef.current !== runId ||
      latestRef.current.contextKey !== expectedContextKey ||
      latestRef.current.disabled ||
      !editGenerationUnchanged
    ) {
      return;
    }

    activeRunRef.current = null;
    activeEditGenerationRef.current = null;
    stoppingRunRef.current = null;
    const isDrainTimeout =
      pauseErrorCode === "drain_timeout" ||
      (pauseCause instanceof DOMException &&
        pauseCause.name === "TimeoutError");
    const notice: PopoverDictationNotice | null =
      pauseError && leftover
        ? isDrainTimeout
          ? { kind: "partial_timeout" }
          : { kind: "partial_error" }
        : null;
    setViewState({
      contextKey: expectedContextKey,
      error:
        pauseError && !leftover
          ? classifyDictationError(pauseCause, pauseError)
          : null,
      level: 0,
      liveText: "",
      notice,
      speechLoading: false,
      status: "idle",
    });
    if (leftover) {
      latestRef.current.onAppendText(leftover);
    }
  }, [cancel]);

  const start = useCallback(() => {
    const current = latestRef.current;
    if (
      activeRunRef.current !== null ||
      current.disabled ||
      !current.runtime ||
      !current.runtime.voiceEvents ||
      !current.tenantId ||
      !current.roomId
    ) {
      return;
    }
    if (!current.online) {
      setViewState({
        contextKey: current.contextKey,
        ...IDLE_VIEW_BASE,
        error: { kind: "offline" },
      });
      return;
    }
    if (current.micBusyByOther || current.voiceModeBusy) {
      setViewState({
        contextKey: current.contextKey,
        ...IDLE_VIEW_BASE,
        error: { kind: "busy" },
      });
      return;
    }
    if (policy?.voice_media_supported !== true) {
      return;
    }

    pauseBotFmForExclusiveAudio();
    current.onRunStart?.();

    const runId = Symbol(current.contextKey);
    const expectedContextKey = current.contextKey;
    const expectedEditGeneration = current.getEditGeneration?.() ?? null;
    const capturedRoomId = current.roomId;
    const capturedTenantId = current.tenantId;
    const capturedRuntime = current.runtime;

    activeRunRef.current = runId;
    activeEditGenerationRef.current = expectedEditGeneration;
    stoppingRunRef.current = null;
    setViewState({
      contextKey: expectedContextKey,
      error: null,
      level: 0,
      liveText: "",
      notice: null,
      speechLoading: false,
      status: "connecting",
    });

    const isStillCurrent = () =>
      mountedRef.current &&
      activeRunRef.current === runId &&
      latestRef.current.contextKey === expectedContextKey &&
      !latestRef.current.disabled &&
      (expectedEditGeneration === null ||
        (latestRef.current.getEditGeneration?.() ?? expectedEditGeneration) ===
          expectedEditGeneration);

    void (async () => {
      try {
        const [{ VoiceModeController: Controller }, { openVoiceMode }] =
          await Promise.all([
            import("../../chat/voice-mode/voice-mode-controller"),
            import("../../chat/voice-mode/voice-mode-transport"),
          ]);
        if (!isStillCurrent()) return;

        let lastRawError: unknown;
        const controller = new Controller({
          open: (receive, fail, microphone) => {
            if (!isStillCurrent()) {
              return Promise.reject(
                new DOMException("Dictation aborted", "AbortError"),
              );
            }
            const abort = new AbortController();
            const stopAbort = new AbortController();
            abortControllerRef.current = abort;
            stopControllerRef.current = stopAbort;
            return openVoiceMode({
              acquireMicrophone: async () => {
                if (!isStillCurrent()) {
                  throw new DOMException("Dictation aborted", "AbortError");
                }
                const liveDeps = latestRef.current;
                if (!liveDeps.online) {
                  throw new PopoverDictationOfflineError();
                }
                if (liveDeps.voiceModeBusy) {
                  throw new PopoverDictationBusyError();
                }
                const control = liveDeps.hardware;
                if (control?.acquireComposerMicrophone) {
                  try {
                    return await control.acquireComposerMicrophone({
                      resumeListening: false,
                    });
                  } catch (cause) {
                    if (isMicrophoneRefused(cause)) throw cause;
                    throw new PopoverDictationBusyError();
                  }
                }
                const release =
                  await tryAcquireVoicePublisherLease(capturedTenantId);
                if (!release) {
                  throw new PopoverDictationBusyError();
                }
                return async () => {
                  release();
                };
              },
              adoptDevice: (deviceId) =>
                void latestRef.current.hardware?.adoptMicrophone?.(deviceId),
              cancelSignal: abort.signal,
              client: capturedRuntime.client,
              deviceId: latestRef.current.hardware?.boundDevice?.deviceId,
              events: capturedRuntime.voiceEvents,
              fail: (cause) => {
                lastRawError = cause;
                fail(cause);
              },
              level: (nextLevel) => {
                if (!isStillCurrent() || stoppingRunRef.current === runId) {
                  return;
                }
                setViewState((prev) =>
                  prev.contextKey === expectedContextKey &&
                  prev.status === "recording"
                    ? { ...prev, level: nextLevel }
                    : prev,
                );
              },
              microphone,
              receive,
              roomId: capturedRoomId,
              signal: abort.signal,
              stopSignal: stopAbort.signal,
            }).catch((cause) => {
              lastRawError = cause;
              throw cause;
            });
          },
          send: async (turn) => {
            if (!isStillCurrent()) return;
            const trimmed = turn.text.trim();
            if (!trimmed) return;
            latestRef.current.onAppendText(trimmed);
          },
        });

        controllerRef.current = controller;

        const handlePageHide = () => {
          if (activeRunRef.current === runId) {
            abortActiveRun();
            if (mountedRef.current) {
              setViewState({
                contextKey: latestRef.current.contextKey,
                ...IDLE_VIEW_BASE,
              });
            }
          }
        };
        if (typeof window !== "undefined") {
          window.addEventListener("pagehide", handlePageHide);
          pagehideCleanupRef.current = () => {
            window.removeEventListener("pagehide", handlePageHide);
          };
        }

        unsubscribeRef.current = controller.subscribe((next) => {
          if (!isStillCurrent()) return;
          if (next.error) {
            // While `stop()` is draining final speech, let `stop()` rescue any
            // captured words and settle the final idle/error view state.
            if (stoppingRunRef.current === runId) return;
            abortActiveRun();
            setViewState({
              contextKey: expectedContextKey,
              ...IDLE_VIEW_BASE,
              error: classifyDictationError(lastRawError, next.error),
            });
            return;
          }
          // Keep `recording` active even while the speech model is warming up
          // (`next.speechLoading`) so Done/Stop stays enabled; reserve
          // `transcribing` strictly for an explicit `stop()` drain.
          const nextStatus: PopoverDictationStatus =
            stoppingRunRef.current === runId
              ? "transcribing"
              : next.status === "listening" || next.microphoneActive
                ? "recording"
                : next.status === "connecting" || next.status === "idle"
                  ? "connecting"
                  : "idle";
          setViewState((prev) => ({
            contextKey: expectedContextKey,
            error: null,
            level: nextStatus === "recording" ? prev.level : 0,
            liveText: next.text,
            notice: null,
            speechLoading:
              nextStatus === "recording" && Boolean(next.speechLoading),
            status: nextStatus,
          }));
        });

        await controller.start();
      } catch (cause) {
        if (!isStillCurrent()) return;
        abortActiveRun();
        setViewState({
          contextKey: expectedContextKey,
          ...IDLE_VIEW_BASE,
          error: classifyDictationError(cause),
        });
      }
    })();
  }, [abortActiveRun, policy?.voice_media_supported]);

  const errorMessage = (() => {
    if (!error) return null;
    if (error.kind === "permission_denied") {
      return t(pm.dictationPermissionDenied);
    }
    if (error.kind === "busy") {
      return t(pm.dictationMicBusy);
    }
    if (error.kind === "offline") {
      return t(pm.dictationOffline);
    }
    if (isSimpleMode || !error.detail) {
      return t(pm.dictationFailedSimple);
    }
    return error.detail;
  })();

  const noticeMessage =
    notice?.kind === "partial_timeout"
      ? t(pm.dictationPartialTimeoutNotice)
      : notice?.kind === "partial_error"
        ? t(pm.dictationPartialErrorNotice)
        : null;

  return {
    active,
    available,
    cancel,
    cancelIfActive,
    clearError,
    clearNotice,
    errorMessage,
    level,
    liveText,
    noticeMessage,
    speechLoading,
    start,
    status,
    stop,
    unavailableKind,
    unavailableReason,
  };
}
