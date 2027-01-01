import { Alert02Icon, Mic01Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { openRecordingWindow } from "@/features/rooms/voice-control/recording-window-store";
import { useOptionalVoiceControl } from "@/features/rooms/voice-control/voice-control-context";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { voiceSettingsQueryOptions } from "@/features/voice-settings/voice-settings-queries";
import { cn } from "@/lib/cn";

import {
  MEETING_CALL_DETECTOR_COUNTDOWN_SECONDS,
  desktopMeetingCallDetector,
  normalizeCallDetectorState,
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
  void bridge.reportMeetingNoteContext(payload).catch(() => {
    if (session.reported === payload) session.reported = null;
  });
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

    const offEvents = bridge.subscribeEvents((event) => {
      if (!mountedRef.current) return;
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
    });

    const offState = bridge.subscribeState((rawState) => {
      const normalized = normalizeCallDetectorState(rawState);
      if (!mountedRef.current || !normalized) return;
      applySnapshot(normalized.countdown);
    });

    void bridge
      .getState()
      .then((rawInitial) => {
        if (ignoreInitialState) return;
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
      const result = await bridge.startNow(countdownId);
      if (
        !result.ok &&
        result.state?.countdown?.countdownId === countdownId &&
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
    void bridge.skipCurrentCall(countdownId).catch(() => undefined);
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

function CountdownBannerCard({
  actionError,
  starting,
  countdown,
  onSkipCall,
  onStartNow,
}: {
  readonly actionError: boolean;
  readonly starting: boolean;
  readonly countdown: MeetingCallCountdownPayload;
  readonly onSkipCall: () => void;
  readonly onStartNow: () => void;
}) {
  const t = useDictationT();
  const totalSeconds =
    countdown.total_countdown_seconds ||
    MEETING_CALL_DETECTOR_COUNTDOWN_SECONDS;
  const clampedSeconds = Math.min(
    totalSeconds,
    Math.max(0, countdown.countdown_seconds),
  );
  const progressRatio = totalSeconds > 0 ? clampedSeconds / totalSeconds : 0;
  const isCloud = countdown.transcription_destination === "cloud";
  const providerDisplay = countdown.providerLabel || "Cloud";

  return (
    <div className="mx-auto w-full max-w-3xl px-4 pt-4 md:px-6">
      <div
        aria-live={isCloud ? "assertive" : "polite"}
        className={cn(
          "overflow-hidden rounded-2xl border shadow-outline",
          isCloud
            ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-foreground"
            : "border-border bg-card text-foreground",
        )}
        data-countdown-destination={countdown.transcription_destination}
        data-testid="meeting-call-countdown-banner"
        role={isCloud ? "alert" : "status"}
      >
        <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <Icon
              className={cn(
                "mt-0.5 shrink-0",
                isCloud ? "text-app-warning" : "text-foreground/80",
              )}
              icon={isCloud ? Alert02Icon : Mic01Icon}
              size={18}
            />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm font-medium text-foreground">
                  {t(m.countdownTitle, {
                    app: countdown.detected_app.name,
                  })}
                </p>
                {!isCloud ? (
                  <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                    {t(m.countdownLocalBadge)}
                  </span>
                ) : null}
              </div>

              <p
                className="text-xs text-muted-foreground tabular-nums"
                data-testid="meeting-call-countdown-seconds"
              >
                {t(m.countdownSecondsHint, { seconds: clampedSeconds })}
              </p>

              {isCloud ? (
                <p
                  className="text-xs font-medium text-app-warning"
                  data-testid="meeting-call-countdown-cloud-warning"
                >
                  {t(m.countdownCloudAlert, { provider: providerDisplay })}
                </p>
              ) : null}

              {actionError ? (
                <p className="text-xs text-app-danger" role="alert">
                  {t(m.countdownActionFailed)}
                </p>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              data-testid="meeting-call-countdown-start-now"
              disabled={starting}
              loading={starting}
              onClick={onStartNow}
              size="compact"
              tone="primary"
            >
              {t(m.countdownStartNow)}
            </Button>
            <Button
              data-testid="meeting-call-countdown-skip"
              data-voice-risk="never"
              disabled={starting}
              onClick={onSkipCall}
              size="compact"
              tone="secondary"
            >
              {t(m.countdownSkipCall)}
            </Button>
          </div>
        </div>

        <div
          aria-label={t(m.countdownProgressAria)}
          aria-valuemax={totalSeconds}
          aria-valuemin={0}
          aria-valuenow={clampedSeconds}
          className="h-[3px] w-full overflow-hidden bg-muted"
          role="progressbar"
        >
          <div
            className={cn(
              "h-full w-full origin-left transition-transform duration-300 motion-reduce:transition-none",
              isCloud ? "bg-app-warning" : "bg-primary",
            )}
            data-testid="meeting-call-countdown-progress"
            style={{ transform: `scaleX(${progressRatio})` }}
          />
        </div>
      </div>
    </div>
  );
}

export default MeetingCallCountdownBanner;

export interface RecordingCallAutoStopNoticeProps {
  readonly onEndRecording: () => void;
}

export function RecordingCallAutoStopNotice({
  onEndRecording,
}: RecordingCallAutoStopNoticeProps) {
  const t = useDictationT();
  const bridge = desktopMeetingCallDetector();
  const [grace, setGrace] = useState<{
    readonly appName: string;
    readonly seconds: number;
  } | null>(null);
  const handledSessionsRef = useRef(new Set<string>());
  const endRecording = useEffectEvent(onEndRecording);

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
    return bridge.subscribeEvents((event) => {
      if (event.kind === "auto_stop_pending") {
        setGrace({
          appName: event.detected_app.name,
          seconds: event.graceSecondsRemaining,
        });
      } else if (event.kind === "auto_stop_cancelled") {
        setGrace(null);
      } else if (event.kind === "auto_stop_triggered") {
        setGrace(null);
        if (handledSessionsRef.current.has(event.sessionId)) return;
        handledSessionsRef.current.add(event.sessionId);
        endRecording();
      }
    });
  }, [bridge]);

  if (!bridge || !grace) return null;

  return (
    <div
      className="border-b border-border bg-muted/60 px-3 py-1.5 text-xs text-muted-foreground tabular-nums"
      data-testid="recording-call-auto-stop-notice"
      role="status"
    >
      {t(m.autoStopGraceNotice, {
        app: grace.appName,
        seconds: grace.seconds,
      })}
    </div>
  );
}
