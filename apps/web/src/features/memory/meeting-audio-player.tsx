import {
  Download01Icon,
  PauseIcon,
  PlayIcon,
} from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { isShortcutKeyEvent } from "@/lib/keyboard-shortcut";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type SyntheticEvent,
} from "react";

import { releaseCarriedMeeting, type PlaybackLeave } from "./meeting-carry";
import { MeetingOpenAndClose } from "./meeting-open-close";
import { walkMeetingEars, type MeetingEarWalk } from "./meeting-ear";
import { paceAt, type MeetingPacePoint } from "./meeting-pace";
import {
  bindMeetingMediaSession,
  placeMeetingMediaSession,
} from "./meeting-media-session";
import {
  forgetMeetingPosition,
  readMeetingResume,
  rememberMeetingPosition,
  resumablePosition,
} from "./meeting-resume";
import {
  DEFAULT_MEETING_PLAYBACK_RATE,
  isMeetingPlaybackRate,
  MEETING_PLAYBACK_RATES,
  readMeetingPlaybackSpeed,
  writeMeetingPlaybackSpeed,
  type MeetingPlaybackRate,
} from "./meeting-playback-speed";

import { useT } from "@/i18n/use-translation";

import { meetingsMessages as m } from "./meetings.messages";

/** "754.2" seconds -> "12:34"; hours appear only when needed. */
export function formatPlaybackTime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = String(whole % 60).padStart(2, "0");
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}`
    : `${minutes}:${rest}`;
}

/** Long enough to notice the change was refused, short enough not to linger. */
const rateNoticeMs = 2000;
/** Between time-update saves, so scrubbing does not write on every frame. */
const resumeSaveIntervalMs = 5000;
/** How far one arrow key moves the playhead. */
const seekStepSeconds = 5;
/**
 * Controls that act on a bare Space themselves. The player leaves the key to
 * them so the control fires once, not twice.
 */
const activatableSelector =
  "a, button, summary, [role='button'], [role='tab'], [role='menuitem']";

function rateLabel(rate: number) {
  return `${rate}x`;
}

/**
 * A quiet one-line player for a meeting recording: a round ink play button,
 * the elapsed and total time, a thin seekable track, a playback-speed pill,
 * and a download icon. Without a source it renders the same frame, disabled,
 * while it loads.
 */
export function MeetingAudioPlayer({
  accountId,
  downloadDisabled,
  filename,
  hearingPace,
  mediaType,
  meetingId,
  onDownload,
  onLeavePlayback,
  onRecordingEnded,
  onTime,
  playFrom,
  onHearPace,
  pace,
  paceBusy,
  sessionTitle,
  src,
  startAt,
  startAtBeginning,
  status,
}: {
  /** Whose listening positions and speed this browser remembers. */
  accountId?: string;
  downloadDisabled?: boolean;
  filename: string;
  /** The recording is following how densely the room spoke. */
  hearingPace?: boolean;
  mediaType?: string;
  /** Changes with the meeting, so the next one carries its Account's speed. */
  meetingId?: string;
  onDownload: () => void;
  /** Reports the playhead when this player leaves the screen. */
  onLeavePlayback?: (leave: PlaybackLeave) => void;
  /** The recording reached its end on its own. */
  onRecordingEnded?: () => void;
  /** The playhead, so the transcript can follow the line being spoken. */
  onTime?: (seconds: number) => void;
  /** A topic asked to start here. A new request plays even at the same time. */
  playFrom?: { at: number; request: number };
  /** Starts or stops hearing the recording at the pace the room spoke. */
  onHearPace?: () => void;
  pace?: readonly MeetingPacePoint[];
  paceBusy?: boolean;
  /** The meeting's name for the browser's media controls. */
  sessionTitle?: string;
  src?: string;
  /** A copied line's place in the recording, in seconds. */
  startAt?: number;
  /**
   * The day is continuing into this recording, so it starts from the beginning
   * and plays, even when this browser once stopped in the middle.
   */
  startAtBeginning?: boolean;
  /** Replaces the time line, e.g. while the recording is still loading. */
  status?: string;
}) {
  const t = useT();
  const audioRef = useRef<HTMLAudioElement>(null);
  const earRef = useRef<MeetingEarWalk | undefined>(undefined);
  const sectionRef = useRef<HTMLElement>(null);
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(0);
  const [failed, setFailed] = useState(false);
  const [rate, setRate] = useState<MeetingPlaybackRate>(() =>
    readMeetingPlaybackSpeed(accountId),
  );
  const [rateNotice, setRateNotice] = useState(false);
  const [resumeFrom, setResumeFrom] = useState<number>();
  const rateNoticeTimer = useRef<number | undefined>(undefined);
  const restoredRef = useRef(false);
  const lastSavedAt = useRef(0);
  const leaveRef = useRef<PlaybackLeave>({
    playing: false,
    rate,
    seconds: 0,
  });
  // Separate from the element: detaching it pauses, and that pause is not a stop.
  const wasPlayingRef = useRef(false);
  const onLeaveRef = useRef(onLeavePlayback);
  const ready = Boolean(src) && !failed;
  const progress = duration ? Math.min(100, (current / duration) * 100) : 0;

  // The element leaves with the player, but the media element outlives a
  // meeting change, so the speed it carried must not, while the Account's
  // chosen speed stays in this browser.
  const attachAudio = useCallback(
    (element: HTMLAudioElement | null) => {
      audioRef.current = element;
      // The element mounts only once the recording has a src, which can be
      // later than the meeting change that read this Account's speed.
      if (element) element.playbackRate = readMeetingPlaybackSpeed(accountId);
      return () => {
        if (!element) return;
        element.playbackRate = DEFAULT_MEETING_PLAYBACK_RATE;
        rememberMeetingPosition(
          accountId,
          meetingId,
          element.currentTime,
          Date.now(),
        );
      };
    },
    [accountId, meetingId],
  );

  // Another meeting is another recording: the remembered position belongs to
  // that one playback and is never carried over. The speed is the Account's
  // preference, so the next recording opens at the speed last chosen.
  useEffect(() => {
    window.clearTimeout(rateNoticeTimer.current);
    const storedRate = readMeetingPlaybackSpeed(accountId);
    setRate(storedRate);
    setRateNotice(false);
    setResumeFrom(undefined);
    restoredRef.current = false;
    lastSavedAt.current = 0;
    if (audioRef.current) audioRef.current.playbackRate = storedRate;
  }, [accountId, meetingId]);

  useEffect(
    () => () => {
      window.clearTimeout(rateNoticeTimer.current);
      earRef.current?.close();
      earRef.current = undefined;
    },
    [],
  );
  useEffect(() => {
    onLeaveRef.current = onLeavePlayback;
    leaveRef.current = {
      playing: wasPlayingRef.current,
      rate,
      seconds: current,
    };
  });
  // Transfer playback before the parent releases its preview in passive cleanup.
  useLayoutEffect(() => () => onLeaveRef.current?.(leaveRef.current), []);

  // A topic's clock starts the recording there, once the file can be seeked.
  useEffect(() => {
    const audio = audioRef.current;
    const requested = playFrom;
    if (!requested || !audio || !src) return;
    let cancelled = false;
    const start = () => {
      if (cancelled) return;
      const duration = audio.duration;
      const at =
        Number.isFinite(duration) && duration > 0
          ? Math.min(Math.max(requested.at, 0), duration)
          : Math.max(requested.at, 0);
      audio.currentTime = at;
      setCurrent(at);
      setResumeFrom(undefined);
      void audio.play().then(
        () => setPlaying(true),
        () => setPlaying(false),
      );
      sectionRef.current?.scrollIntoView({ block: "nearest" });
    };
    if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) start();
    else audio.addEventListener("loadedmetadata", start, { once: true });
    return () => {
      cancelled = true;
      audio.removeEventListener("loadedmetadata", start);
    };
  }, [playFrom, src]);

  // The pace replaces the Account's speed only while it is heard. Stopping it,
  // or a meeting change that drops it, puts that speed back. It is never saved.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const next =
      hearingPace && pace?.length ? paceAt(pace, audio.currentTime) : rate;
    if (next === undefined) return;
    try {
      audio.playbackRate = next;
    } catch {
      // The element keeps the rate it already had.
    }
  }, [hearingPace, pace, rate]);

  useEffect(() => {
    if (!src) return undefined;
    return bindMeetingMediaSession({
      onPause: () => audioRef.current?.pause(),
      onPlay: () => {
        void audioRef.current?.play().catch(() => setPlaying(false));
      },
      title: sessionTitle || filename,
    });
  }, [filename, sessionTitle, src]);

  /** Saves the place now; a position at the very start is no place to return to. */
  function savePosition(at: number) {
    if (!accountId || !meetingId) return;
    if (!Number.isFinite(at) || at <= 0) return;
    const now = Date.now();
    rememberMeetingPosition(accountId, meetingId, at, now);
    lastSavedAt.current = now;
  }

  /** Applies a remembered place once its metadata supplies the duration. */
  function restorePosition(audio: HTMLAudioElement) {
    if (restoredRef.current) return;
    if (startAt !== undefined && Number.isFinite(startAt) && startAt >= 0) {
      restoredRef.current = true;
      const duration = audio.duration;
      const position =
        Number.isFinite(duration) && duration > 0
          ? Math.min(startAt, duration)
          : startAt;
      audio.currentTime = position;
      setCurrent(position);
      if (position > 0) setResumeFrom(position);
      return;
    }
    if (startAtBeginning) {
      restoredRef.current = true;
      audio.currentTime = 0;
      void audio.play().catch(() => setPlaying(false));
      return;
    }
    if (!accountId || !meetingId) return;
    restoredRef.current = true;
    // A topic start owns this playback; the remembered place must not replace it.
    if (playFrom) return;
    const entry = readMeetingResume(accountId)[meetingId];
    const position = entry
      ? resumablePosition(entry.position, audio.duration)
      : null;
    if (position === null) return;
    audio.currentTime = position;
    setCurrent(position);
    setResumeFrom(position);
    onTime?.(position);
  }

  function startFromBeginning() {
    const audio = audioRef.current;
    if (audio) audio.currentTime = 0;
    lastSavedAt.current = 0;
    setCurrent(0);
    setResumeFrom(undefined);
    onTime?.(0);
    forgetMeetingPosition(accountId, meetingId);
  }

  function publishMedia(audio: HTMLAudioElement, at: number) {
    placeMeetingMediaSession({
      duration: audio.duration,
      playbackRate: audio.playbackRate,
      playing: !audio.paused,
      position: at,
    });
  }

  function onTimeUpdate(event: SyntheticEvent<HTMLAudioElement>) {
    const at = event.currentTarget.currentTime;
    leaveRef.current = { ...leaveRef.current, seconds: at };
    earRef.current?.place(at, event.currentTarget.duration);
    if (hearingPace && pace?.length) {
      const next = paceAt(pace, at);
      if (next !== undefined && event.currentTarget.playbackRate !== next) {
        try {
          event.currentTarget.playbackRate = next;
        } catch {
          // The element keeps the rate it already had.
        }
      }
    }
    publishMedia(event.currentTarget, at);
    setCurrent(at);
    onTime?.(at);
    // Scrubbing fires time updates in a burst; one write per interval is enough
    // to survive a reload, and pause or seek saves land immediately.
    if (Date.now() - lastSavedAt.current < resumeSaveIntervalMs) return;
    savePosition(at);
  }

  function toggle() {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) {
      // This meeting is the one playing now, so a recording that followed
      // the listener here stops instead of talking over it.
      wasPlayingRef.current = true;
      releaseCarriedMeeting();
      void audio.play().catch(() => {
        wasPlayingRef.current = false;
        setPlaying(false);
      });
    } else {
      wasPlayingRef.current = false;
      leaveRef.current = { ...leaveRef.current, playing: false };
      audio.pause();
    }
  }

  /** Moves the playhead five seconds and stops at either end of the recording. */
  function seekBy(seconds: number) {
    const audio = audioRef.current;
    if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 0) {
      return;
    }
    const next = Math.min(
      Math.max(audio.currentTime + seconds, 0),
      audio.duration,
    );
    audio.currentTime = next;
    setCurrent(next);
    // Choosing a moment by hand takes over from the resumed one.
    setResumeFrom(undefined);
    if (next > 0) savePosition(next);
    else forgetMeetingPosition(accountId, meetingId);
  }

  /**
   * The recording answers Space and the side arrows while the person works
   * inside the meeting, and the meeting surface decides when a key is its own.
   */
  const onSurfaceKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (!isShortcutKeyEvent(event)) return;
    if (!audioRef.current || !ready) return;
    if (event.key === " ") {
      if (
        event.target instanceof Element &&
        event.target.closest(activatableSelector)
      ) {
        return;
      }
      event.preventDefault();
      toggle();
      return;
    }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    seekBy(event.key === "ArrowLeft" ? -seekStepSeconds : seekStepSeconds);
  });

  useEffect(() => {
    // The handler belongs to the meeting surface, not to the window, so it goes
    // quiet as soon as the meeting is left.
    const surface = sectionRef.current?.closest<HTMLElement>(
      "[data-meeting-surface]",
    );
    if (!surface) return;
    function onKeyDown(event: KeyboardEvent) {
      onSurfaceKeyDown(event);
    }
    surface.addEventListener("keydown", onKeyDown);
    return () => surface.removeEventListener("keydown", onKeyDown);
  }, []);

  /**
   * Applies a speed to the playing element and reports the one really in
   * effect. A browser that refuses the rate keeps the previous one, and the
   * control says so instead of showing a speed that is not active.
   */
  function chooseRate(next: string) {
    const audio = audioRef.current;
    const requested = Number(next);
    if (!audio || !isMeetingPlaybackRate(requested)) return;
    window.clearTimeout(rateNoticeTimer.current);
    setRateNotice(false);
    try {
      audio.playbackRate = requested;
    } catch {
      // The element keeps the rate it already had.
    }
    // Some browsers clamp the rate rather than throw, so read it back.
    if (audio.playbackRate === requested) {
      leaveRef.current = { ...leaveRef.current, rate: requested };
      setRate(requested);
      // The Account's choice outlives this meeting and this tab.
      writeMeetingPlaybackSpeed(accountId, requested);
      return;
    }
    try {
      audio.playbackRate = rate;
    } catch {
      // The refusal already left the previous rate in place.
    }
    // The control keeps showing the rate still in effect, never the refused one.
    setRateNotice(true);
    rateNoticeTimer.current = window.setTimeout(
      () => setRateNotice(false),
      rateNoticeMs,
    );
  }

  return (
    <section
      aria-label={t(m.recording)}
      className="flex items-center gap-3 rounded-xl border border-app-border bg-app-surface px-3 py-2.5"
      ref={sectionRef}
    >
      {src ? (
        // eslint-disable-next-line jsx-a11y/media-has-caption -- user-provided media has no caption track to reference
        <audio
          onDurationChange={(event) =>
            setDuration(event.currentTarget.duration)
          }
          onEnded={(event) => {
            wasPlayingRef.current = false;
            setPlaying(false);
            onRecordingEnded?.();
            publishMedia(event.currentTarget, event.currentTarget.currentTime);
          }}
          onError={() => setFailed(true)}
          onLoadedMetadata={(event) => {
            setDuration(event.currentTarget.duration);
            restorePosition(event.currentTarget);
          }}
          onPause={(event) => {
            // Removing the element pauses it too. That pause must not look like
            // the listener stopped, or the recording could not follow them out.
            leaveRef.current = {
              ...leaveRef.current,
              seconds: event.currentTarget.currentTime,
            };
            setPlaying(false);
            savePosition(event.currentTarget.currentTime);
            placeMeetingMediaSession({
              duration: event.currentTarget.duration,
              playbackRate: event.currentTarget.playbackRate,
              playing: false,
              position: event.currentTarget.currentTime,
            });
          }}
          onPlay={(event) => {
            wasPlayingRef.current = true;
            setPlaying(true);
            setResumeFrom(undefined);
            earRef.current ??= walkMeetingEars(event.currentTarget);
            placeMeetingMediaSession({
              duration: event.currentTarget.duration,
              playbackRate: event.currentTarget.playbackRate,
              playing: true,
              position: event.currentTarget.currentTime,
            });
          }}
          onTimeUpdate={onTimeUpdate}
          preload="metadata"
          ref={attachAudio}
          title={filename}
        >
          <source src={src} type={mediaType} />
        </audio>
      ) : null}
      <button
        aria-label={t(playing ? m.pauseRecording : m.playRecording)}
        className="flex size-9 shrink-0 items-center justify-center rounded-full bg-app-ink text-app-surface transition-[transform,opacity] duration-150 active:scale-95 disabled:opacity-30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:ring-offset-2 focus-visible:ring-offset-app-surface"
        disabled={!ready}
        onClick={toggle}
        type="button"
      >
        {playing ? (
          <Icon icon={PauseIcon} size={14} />
        ) : (
          <Icon icon={PlayIcon} className="translate-x-px" size={14} />
        )}
      </button>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <span className="min-w-0 truncate text-[14px] font-medium text-app-ink">
            {t(m.recording)}
          </span>
          <span
            className={`text-[12px] tabular-nums ${
              failed
                ? "min-w-0 break-words text-app-danger"
                : status
                  ? "min-w-0 break-words text-app-muted"
                  : "shrink-0 text-app-muted"
            }`}
          >
            {failed
              ? t(m.cannotPlay)
              : (status ??
                `${formatPlaybackTime(current)} / ${formatPlaybackTime(duration)}`)}
          </span>
        </div>
        <input
          aria-label={t(m.seekRecording)}
          aria-valuetext={t(m.playbackPosition, {
            current: formatPlaybackTime(current),
            total: formatPlaybackTime(duration),
          })}
          className="meeting-audio-track mt-1.5 block w-full"
          disabled={!ready || !duration}
          max={duration || 0}
          min={0}
          onChange={(event) => {
            const audio = audioRef.current;
            if (!audio) return;
            audio.currentTime = Number(event.target.value);
            setCurrent(audio.currentTime);
            // Choosing a place by hand takes over from the resumed one.
            setResumeFrom(undefined);
            if (audio.currentTime > 0) savePosition(audio.currentTime);
            else forgetMeetingPosition(accountId, meetingId);
          }}
          step={0.1}
          style={
            { "--meeting-audio-progress": `${progress}%` } as CSSProperties
          }
          type="range"
          value={current}
        />
        {resumeFrom !== undefined ? (
          <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] leading-4 text-app-muted">
            <span>
              {t(m.resumedAt, {
                duration: formatPlaybackTime(duration),
                position: formatPlaybackTime(resumeFrom),
              })}
            </span>
            <button
              className="rounded-sm text-app-link underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
              onClick={startFromBeginning}
              type="button"
            >
              {t(m.startFromTheBeginning)}
            </button>
          </p>
        ) : null}
        {src ? (
          <MeetingOpenAndClose
            duration={duration}
            mediaType={mediaType}
            onEngage={() => audioRef.current?.pause()}
            src={src}
          />
        ) : null}
        {onHearPace ? (
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
            <button
              className="rounded-sm text-[11px] leading-4 text-app-link underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:opacity-40"
              disabled={paceBusy}
              onClick={onHearPace}
              type="button"
            >
              {hearingPace ? t(m.stopThePace) : t(m.hearThePaceTheySpoke)}
            </button>
            {hearingPace ? (
              <span
                className="text-[11px] leading-4 text-app-muted"
                role="status"
              >
                {t(m.hearingThePaceTheySpoke)}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
      <Select
        aria-label={t(m.playbackSpeed, { rate: rateLabel(rate) })}
        className="shrink-0"
        disabled={!ready || hearingPace}
        onValueChange={chooseRate}
        value={String(rate)}
        variant="pill"
      >
        {MEETING_PLAYBACK_RATES.map((value) => (
          <SelectItem key={value} value={String(value)}>
            {rateLabel(value)}
          </SelectItem>
        ))}
      </Select>
      {rateNotice ? (
        <span className="shrink-0 text-[11px] text-app-danger" role="status">
          {t(m.speedUnavailable)}
        </span>
      ) : null}
      <button
        aria-label={t(m.downloadFile, { filename })}
        className="flex size-8 shrink-0 items-center justify-center rounded-lg text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
        disabled={downloadDisabled}
        onClick={onDownload}
        title={t(m.downloadRecording)}
        type="button"
      >
        <Icon icon={Download01Icon} size={16} />
      </button>
    </section>
  );
}
