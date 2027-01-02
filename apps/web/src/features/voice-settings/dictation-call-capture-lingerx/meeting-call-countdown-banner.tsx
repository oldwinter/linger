import { useQuery } from "@tanstack/react-query";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { openRecordingWindow } from "@/features/rooms/voice-control/recording-window-store";
import { useOptionalVoiceControl } from "@/features/rooms/voice-control/voice-control-context";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { voiceSettingsQueryOptions } from "@/features/voice-settings/voice-settings-queries";

import { CountdownBannerCard } from "./countdown-banner-card";
import {
  desktopMeetingCallDetector,
  normalizeCallDetectorEvent,
  normalizeCallDetectorState,
  safeBridgeInvoke,
  safeBridgeListener,
  safeBridgeSubscribe,
  type DesktopMeetingCallDetectorBridge,
  type MeetingCallCountdownPayload,
  type MeetingCallDetectorTranscriptionDestination,
  type MeetingNoteContextInput,
} from "./desktop-bridges";
import {
  dictationCallCaptureMessages as m,
  useDictationT,
} from "./dictation-call-capture-copy";

// A note owns the meeting identity. The recording window can outlive that note.
// Keep consent decisions with the Desktop bridge across route remounts.
interface CallSession {
  note: MeetingNoteContextInput | null;
  reported: MeetingNoteContextInput | null;
  windowRecording: boolean;
  suppressed: Set<string>;
}

const sessions = new WeakMap<DesktopMeetingCallDetectorBridge, CallSession>();

function sessionFor(bridge: DesktopMeetingCallDetectorBridge): CallSession {
  let session = sessions.get(bridge);
  if (!session) {
    session = {
      note: null,
      reported: null,
      windowRecording: false,
      suppressed: new Set(),
    };
    sessions.set(bridge, session);
  }
  return session;
}

function reportContext(
  bridge: DesktopMeetingCallDetectorBridge,
  recording?: boolean,
) {
  const session = sessionFor(bridge);
  const { note, reported } = session;
  const isRecording = recording ?? session.windowRecording;
  const payload = note ?? {
    meetingId: null,
    isRecording,
    isUnrecordedNote: false,
  };
  if (reported === payload) return;
  if (!note && !reported?.meetingId && reported?.isRecording === isRecording)
    return;
  session.reported = payload;
  void safeBridgeInvoke(() => bridge.reportMeetingNoteContext(payload)).catch(
    () => {
      if (session.reported === payload) session.reported = null;
    },
  );
}

function suppressCountdown(
  bridge: DesktopMeetingCallDetectorBridge,
  id: string,
) {
  const { suppressed } = sessionFor(bridge);
  if (suppressed.has(id)) return false;
  suppressed.add(id);
  if (suppressed.size > 64) {
    const oldest = suppressed.values().next();
    if (!oldest.done) suppressed.delete(oldest.value);
  }
  return true;
}

export interface MeetingCallCountdownBannerProps {
  readonly isUnrecordedNote: boolean;
  readonly meetingId: string;
  readonly tenantId: string;
}

export function MeetingCallCountdownBanner(
  props: MeetingCallCountdownBannerProps,
) {
  const bridge = desktopMeetingCallDetector();
  const runtime = useOptionalTeamHubRuntime();
  if (!bridge || !runtime) return null;
  return (
    <MeetingCallCountdownBannerActive
      {...props}
      bridge={bridge}
      client={runtime.client}
    />
  );
}

function MeetingCallCountdownBannerActive({
  bridge,
  client,
  isUnrecordedNote,
  meetingId,
  tenantId,
}: MeetingCallCountdownBannerProps & {
  readonly bridge: DesktopMeetingCallDetectorBridge;
  readonly client: NonNullable<
    ReturnType<typeof useOptionalTeamHubRuntime>
  >["client"];
}) {
  const voiceControl = useOptionalVoiceControl();

  const captureStatus = voiceControl?.captureState?.status;
  const isRecording =
    captureStatus === "recording" || captureStatus === "starting";

  const voiceSettingsQuery = useQuery(
    voiceSettingsQueryOptions(client, tenantId),
  );

  // Omit `transcriptionDestination` when Voice Settings `speech_provider` is
  // `"auto"` (or not loaded yet) so the main-process fail-closed resolver
  // determines whether local speech is truly ready or cloud will be used.
  const speechProvider = voiceSettingsQuery.data?.speech_provider;
  const transcriptionDestination:
    | MeetingCallDetectorTranscriptionDestination
    | undefined =
    speechProvider === "local"
      ? "local"
      : speechProvider === "cloud"
        ? "cloud"
        : undefined;
  const providerLabel = speechProvider === "cloud" ? "Soniox" : undefined;

  const [countdown, setCountdown] =
    useState<MeetingCallCountdownPayload | null>(null);
  const [startingId, setStartingId] = useState<string | null>(null);
  const [failedId, setFailedId] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const startingRef = useRef<string | null>(null);
  const isRecordingRef = useRef(isRecording);
  useLayoutEffect(() => {
    isRecordingRef.current = isRecording;
  }, [isRecording]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const canCapture = isUnrecordedNote && !isRecording;
  useEffect(() => {
    const session = sessionFor(bridge);
    const note = {
      meetingId,
      isRecording,
      isUnrecordedNote: canCapture,
      ...(transcriptionDestination ? { transcriptionDestination } : {}),
      ...(providerLabel ? { providerLabel } : {}),
    };
    session.note = note;
    // Let portal and note effects settle before publishing a new owner.
    queueMicrotask(() => {
      if (session.note === note) reportContext(bridge);
    });
  }, [
    bridge,
    canCapture,
    isRecording,
    meetingId,
    providerLabel,
    transcriptionDestination,
  ]);

  useEffect(() => {
    return () => {
      const session = sessionFor(bridge);
      if (session.note?.meetingId !== meetingId) return;
      session.note = null;
      if (session.reported?.meetingId === meetingId) {
        reportContext(bridge, isRecordingRef.current);
      }
    };
  }, [bridge, meetingId]);

  const startCapture = useEffectEvent(() => {
    if (canCapture) openRecordingWindow({ autoStart: true });
  });

  useEffect(() => {
    let ignoreInitialState = false;
    const { suppressed } = sessionFor(bridge);
    function applySnapshot(
      next: MeetingCallCountdownPayload | null | undefined,
    ) {
      if (next && suppressed.has(next.countdownId)) return;
      ignoreInitialState = true;
      setCountdown(next?.meetingId === meetingId ? next : null);
    }

    const offEvents = safeBridgeSubscribe(() =>
      bridge.subscribeEvents(
        safeBridgeListener((rawEvent) => {
          if (!mountedRef.current) return;
          const event = normalizeCallDetectorEvent(rawEvent);
          if (!event) return;
          if (
            event.kind === "countdown_started" ||
            event.kind === "countdown_tick"
          ) {
            if (event.countdown.meetingId !== meetingId) return;
            applySnapshot(event.countdown);
            return;
          }
          if (
            event.kind === "countdown_cancelled" ||
            event.kind === "auto_capture_triggered"
          ) {
            if (
              event.kind === "auto_capture_triggered" &&
              event.meetingId !== meetingId
            )
              return;
            if (!suppressCountdown(bridge, event.countdownId)) return;
            setCountdown((current) =>
              current?.countdownId === event.countdownId ? null : current,
            );
            if (event.kind === "auto_capture_triggered") startCapture();
          }
        }),
      ),
    );

    const offState = safeBridgeSubscribe(() =>
      bridge.subscribeState(
        safeBridgeListener((rawState) => {
          const normalized = normalizeCallDetectorState(rawState);
          if (!mountedRef.current || !normalized) return;
          applySnapshot(normalized.countdown);
        }),
      ),
    );

    void safeBridgeInvoke(() => bridge.getState())
      .then((rawInitial) => {
        if (ignoreInitialState || !mountedRef.current) return;
        applySnapshot(normalizeCallDetectorState(rawInitial)?.countdown);
      })
      .catch(() => undefined);

    return () => {
      ignoreInitialState = true;
      offEvents();
      offState();
    };
  }, [bridge, meetingId]);

  if (!canCapture || countdown?.meetingId !== meetingId) return null;
  const { countdownId } = countdown;

  async function handleStartNow() {
    if (
      startingRef.current === countdownId ||
      sessionFor(bridge).suppressed.has(countdownId)
    )
      return;
    startingRef.current = countdownId;
    setStartingId(countdownId);
    setFailedId(null);
    try {
      const result = await safeBridgeInvoke(() => bridge.startNow(countdownId));
      if (
        !result?.ok &&
        result?.state?.countdown?.countdownId === countdownId &&
        mountedRef.current
      ) {
        setFailedId(countdownId);
      }
    } catch {
      if (mountedRef.current) setFailedId(countdownId);
    } finally {
      if (startingRef.current === countdownId) {
        startingRef.current = null;
        if (mountedRef.current) setStartingId(null);
      }
    }
  }

  function handleSkipCall() {
    if (!suppressCountdown(bridge, countdownId)) return;
    setCountdown((current) =>
      current?.countdownId === countdownId ? null : current,
    );
    // A failed IPC request cannot revoke the user's decision to skip this call.
    void safeBridgeInvoke(() => bridge.skipCurrentCall(countdownId)).catch(
      () => undefined,
    );
  }

  return (
    <CountdownBannerCard
      actionError={failedId === countdownId}
      starting={startingId === countdownId}
      countdown={countdown}
      onSkipCall={handleSkipCall}
      onStartNow={() => void handleStartNow()}
    />
  );
}

export default MeetingCallCountdownBanner;

export interface RecordingCallAutoStopNoticeProps {
  readonly canEndRecording?: boolean;
  readonly onEndRecording?: () => void | boolean | Promise<void | boolean>;
}

export function RecordingCallAutoStopNotice({
  canEndRecording = true,
  onEndRecording,
}: RecordingCallAutoStopNoticeProps) {
  const t = useDictationT();
  const bridge = desktopMeetingCallDetector();
  const [grace, setGrace] = useState<{
    readonly appName: string | null;
    readonly seconds: number;
  } | null>(null);
  const handledSessionsRef = useRef(new Set<string>());
  const endingSessionsRef = useRef(new Set<string>());
  const pendingAutoStopSessionRef = useRef<string | null>(null);
  const canEndRecordingRef = useRef(canEndRecording);
  useLayoutEffect(() => {
    canEndRecordingRef.current = canEndRecording;
  }, [canEndRecording]);
  const endRecording = useEffectEvent(() => onEndRecording?.());

  const tryExecuteAutoStop = useEffectEvent((sessionId: string) => {
    if (handledSessionsRef.current.has(sessionId)) {
      if (pendingAutoStopSessionRef.current === sessionId) {
        pendingAutoStopSessionRef.current = null;
      }
      return;
    }
    if (endingSessionsRef.current.has(sessionId)) {
      if (pendingAutoStopSessionRef.current === sessionId) {
        pendingAutoStopSessionRef.current = null;
      }
      return;
    }
    if (!canEndRecordingRef.current) {
      pendingAutoStopSessionRef.current = sessionId;
      return;
    }
    pendingAutoStopSessionRef.current = null;
    if (!onEndRecording) return;
    endingSessionsRef.current.add(sessionId);
    let outcome: void | boolean | Promise<void | boolean>;
    try {
      outcome = endRecording();
    } catch {
      endingSessionsRef.current.delete(sessionId);
      return;
    }
    const isThenable =
      outcome !== null &&
      (typeof outcome === "object" || typeof outcome === "function") &&
      typeof (outcome as PromiseLike<unknown>).then === "function";
    if (!isThenable) {
      endingSessionsRef.current.delete(sessionId);
      if (outcome !== false) {
        handledSessionsRef.current.add(sessionId);
      }
      return;
    }
    void Promise.resolve(outcome)
      .then(
        (result) => {
          if (result !== false) {
            handledSessionsRef.current.add(sessionId);
          }
        },
        () => undefined,
      )
      .finally(() => {
        endingSessionsRef.current.delete(sessionId);
      });
  });

  useEffect(() => {
    if (!canEndRecording) return;
    const pendingSessionId = pendingAutoStopSessionRef.current;
    if (!pendingSessionId) return;
    tryExecuteAutoStop(pendingSessionId);
  }, [canEndRecording]);

  useEffect(() => {
    if (!bridge) return;
    const session = sessionFor(bridge);
    session.windowRecording = true;
    queueMicrotask(() => reportContext(bridge));
    return () => {
      session.windowRecording = false;
      // The note may also change or detach in this commit, or StrictMode may remount us.
      queueMicrotask(() => reportContext(bridge));
    };
  }, [bridge]);

  useEffect(() => {
    if (!bridge) return;
    const offEvents = safeBridgeSubscribe(() =>
      bridge.subscribeEvents(
        safeBridgeListener((rawEvent) => {
          const event = normalizeCallDetectorEvent(rawEvent);
          if (!event) return;
          if (event.kind === "auto_stop_pending") {
            if (pendingAutoStopSessionRef.current === event.sessionId) {
              pendingAutoStopSessionRef.current = null;
            }
            const appName =
              typeof event.detected_app?.name === "string" &&
              event.detected_app.name.trim()
                ? event.detected_app.name.trim()
                : null;
            setGrace({
              appName,
              seconds: event.graceSecondsRemaining,
            });
          } else if (event.kind === "auto_stop_cancelled") {
            setGrace(null);
            if (
              !event.sessionId ||
              pendingAutoStopSessionRef.current === event.sessionId
            ) {
              pendingAutoStopSessionRef.current = null;
            }
          } else if (event.kind === "auto_stop_triggered") {
            setGrace(null);
            tryExecuteAutoStop(event.sessionId);
          }
        }),
      ),
    );
    return () => {
      pendingAutoStopSessionRef.current = null;
      offEvents();
    };
  }, [bridge]);

  if (!bridge || !grace) return null;

  return (
    <div
      className="border-b border-border bg-muted/60 px-3 py-1.5 text-xs text-muted-foreground tabular-nums"
      data-testid="recording-call-auto-stop-notice"
      role="status"
    >
      {t(m.autoStopGraceNotice, {
        app: grace.appName ?? t(m.unknownMeetingApp),
        seconds: grace.seconds,
      })}
    </div>
  );
}
