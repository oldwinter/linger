import { Alert02Icon, Mic01Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef, useState } from "react";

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
  const [actionPending, setActionPending] = useState<"start" | "skip" | null>(
    null,
  );
  const [actionError, setActionError] = useState(false);

  const mountedRef = useRef(true);
  const actionLockRef = useRef(false);
  const handledCountdownIdsRef = useRef(new Set<string>());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const payload: MeetingNoteContextInput = {
      meetingId,
      isRecording,
      isUnrecordedNote,
      ...(transcriptionDestination ? { transcriptionDestination } : {}),
      ...(providerLabel ? { providerLabel } : {}),
    };
    void bridge.reportMeetingNoteContext(payload).catch(() => undefined);
  }, [
    bridge,
    isRecording,
    isUnrecordedNote,
    meetingId,
    providerLabel,
    transcriptionDestination,
  ]);

  // A route change must cancel the countdown without waiting for the next poll.
  useEffect(() => {
    return () => {
      void bridge
        .reportMeetingNoteContext({
          meetingId: null,
          isRecording: false,
          isUnrecordedNote: false,
        })
        .catch(() => undefined);
    };
  }, [bridge, meetingId]);

  // The note can gain a recording while a Desktop event is in flight.
  const canCapture = isUnrecordedNote && !isRecording;
  const startCapture = useEffectEvent((countdownId: string) => {
    if (handledCountdownIdsRef.current.has(countdownId)) return;
    handledCountdownIdsRef.current.add(countdownId);
    if (canCapture) openRecordingWindow({ autoStart: true });
  });

  useEffect(() => {
    let ignoreInitialState = false;

    const offEvents = bridge.subscribeEvents((event) => {
      if (!mountedRef.current) return;
      if (
        event.kind === "countdown_started" ||
        event.kind === "countdown_tick"
      ) {
        if (event.countdown.meetingId !== meetingId) return;
        ignoreInitialState = true;
        setActionError(false);
        setCountdown(event.countdown);
        return;
      }
      if (
        event.kind === "countdown_cancelled" ||
        event.kind === "auto_capture_triggered"
      ) {
        if (event.meetingId !== null && event.meetingId !== meetingId) return;
        ignoreInitialState = true;
        setCountdown((current) =>
          current?.countdownId === event.countdownId ? null : current,
        );
        if (event.kind === "auto_capture_triggered")
          startCapture(event.countdownId);
      }
    });

    const offState = bridge.subscribeState((rawState) => {
      const normalized = normalizeCallDetectorState(rawState);
      if (!mountedRef.current || !normalized) return;
      ignoreInitialState = true;
      setCountdown(
        normalized.countdown?.meetingId === meetingId
          ? normalized.countdown
          : null,
      );
    });

    void bridge
      .getState()
      .then((rawInitial) => {
        if (ignoreInitialState) return;
        const initial = normalizeCallDetectorState(rawInitial)?.countdown;
        setCountdown(initial?.meetingId === meetingId ? initial : null);
      })
      .catch(() => undefined);

    return () => {
      ignoreInitialState = true;
      offEvents();
      offState();
    };
  }, [bridge, meetingId]);

  if (!canCapture || countdown?.meetingId !== meetingId) return null;
  const currentCountdown = countdown;

  async function handleStartNow() {
    if (actionLockRef.current) return;
    actionLockRef.current = true;
    setActionPending("start");
    setActionError(false);
    try {
      const result = await bridge.startNow(currentCountdown.countdownId);
      if (!mountedRef.current) return;
      if (
        !result.ok &&
        result.state?.countdown?.countdownId === currentCountdown.countdownId
      ) {
        setActionError(true);
      }
    } catch {
      if (mountedRef.current) setActionError(true);
    } finally {
      actionLockRef.current = false;
      setActionPending(null);
    }
  }

  async function handleSkipCall() {
    if (actionLockRef.current) return;
    actionLockRef.current = true;
    setActionPending("skip");
    setActionError(false);
    try {
      const result = await bridge.skipCurrentCall(currentCountdown.countdownId);
      if (!mountedRef.current) return;
      if (result.ok) {
        setCountdown((current) =>
          current && current.countdownId === currentCountdown.countdownId
            ? null
            : current,
        );
      } else {
        setActionError(true);
      }
    } catch {
      if (mountedRef.current) setActionError(true);
    } finally {
      actionLockRef.current = false;
      setActionPending(null);
    }
  }

  return (
    <CountdownBannerCard
      actionError={actionError}
      actionPending={actionPending}
      countdown={currentCountdown}
      onSkipCall={() => void handleSkipCall()}
      onStartNow={() => void handleStartNow()}
    />
  );
}

function CountdownBannerCard({
  actionError,
  actionPending,
  countdown,
  onSkipCall,
  onStartNow,
}: {
  readonly actionError: boolean;
  readonly actionPending: "start" | "skip" | null;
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
              disabled={actionPending !== null}
              loading={actionPending === "start"}
              onClick={onStartNow}
              size="compact"
              tone="primary"
            >
              {t(m.countdownStartNow)}
            </Button>
            <Button
              data-testid="meeting-call-countdown-skip"
              data-voice-risk="never"
              disabled={actionPending !== null}
              loading={actionPending === "skip"}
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
