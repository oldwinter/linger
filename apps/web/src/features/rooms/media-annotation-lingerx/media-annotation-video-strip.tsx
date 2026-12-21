import {
  Camera01Icon,
  Cancel01Icon,
  PauseIcon,
  PlayIcon,
  PlusSignIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import {
  MAX_VIDEO_FRAMES,
  formatTimestamp,
  truncateTimestampTenths,
} from "./media-annotation-model";
import { mediaAnnotationMessages as m } from "./media-annotation.messages";
import type {
  CapturedFrameData,
  VideoAnnotatedFrame,
} from "./media-annotation-types";
import { captureVideoElementFrame } from "./media-annotation-video-capture";

export interface VideoMomentPickerProps {
  readonly canReturnToAnnotate: boolean;
  readonly durationSec: number;
  readonly filename: string;
  readonly initialTimestampSec: number;
  readonly onBack: () => void;
  readonly onCaptureFrame: (frame: CapturedFrameData) => void;
  readonly onCaptureError: (
    reason: "cors_restricted" | "capture_failed",
  ) => void;
  readonly videoUrl: string;
}

/**
 * Inline video timestamp scrubber used to add additional keyframes from the
 * same video during a multi-frame annotation session.
 */
export function VideoMomentPicker({
  canReturnToAnnotate,
  durationSec,
  filename,
  initialTimestampSec,
  onBack,
  onCaptureError,
  onCaptureFrame,
  videoUrl,
}: VideoMomentPickerProps) {
  const t = useT();
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(
    truncateTimestampTenths(initialTimestampSec),
  );
  const [resolvedDuration, setResolvedDuration] = useState(durationSec);
  const [videoReady, setVideoReady] = useState(false);
  const initializedRef = useRef(false);

  useEffect(() => {
    initializedRef.current = false;
  }, [videoUrl]);

  function handleLoadedMetadata() {
    const video = videoRef.current;
    if (!video) return;
    if (Number.isFinite(video.duration) && video.duration > 0) {
      setResolvedDuration(video.duration);
    }
    if (!initializedRef.current) {
      initializedRef.current = true;
      const target = Math.min(
        Number.isFinite(video.duration) && video.duration > 0
          ? video.duration
          : initialTimestampSec,
        Math.max(0, initialTimestampSec),
      );
      if (Number.isFinite(target) && target > 0) {
        try {
          video.currentTime = target;
        } catch {
          // Some streams reject early seeks; user can still scrub once buffered.
        }
      }
      setCurrentTime(truncateTimestampTenths(target));
    }
  }

  function handleTogglePlay() {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      void video.play().catch(() => {});
    } else {
      video.pause();
    }
  }

  function handleSeek(nextSec: number) {
    const video = videoRef.current;
    const clamped = truncateTimestampTenths(nextSec);
    setCurrentTime(clamped);
    if (!video) return;
    video.pause();
    try {
      video.currentTime = clamped;
    } catch {
      // Ignore seek failures while stream is still initializing.
    }
  }

  function handleCaptureClick() {
    const video = videoRef.current;
    if (!video) {
      onCaptureError("capture_failed");
      return;
    }
    video.pause();
    const result = captureVideoElementFrame(video);
    if (result.ok) {
      onCaptureFrame(result.frame);
      return;
    }
    onCaptureError(
      result.reason === "cors_restricted"
        ? "cors_restricted"
        : "capture_failed",
    );
  }

  const sliderMax = Math.max(resolvedDuration, currentTime, 1);

  return (
    <div
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-hidden bg-app-canvas p-3 sm:p-5"
      data-testid="media-annotation-video-picker"
    >
      <div className="relative flex min-h-0 w-full max-w-4xl flex-1 items-center justify-center overflow-hidden rounded-xl border border-app-border bg-black shadow-xl">
        {/* eslint-disable-next-line jsx-a11y/media-has-caption -- user-provided chat video has no caption track */}
        <video
          aria-label={filename}
          className="block max-h-full max-w-full object-contain"
          onCanPlay={() => setVideoReady(true)}
          onError={() => onCaptureError("capture_failed")}
          onLoadedData={() => setVideoReady(true)}
          onLoadedMetadata={handleLoadedMetadata}
          onPause={() => setPlaying(false)}
          onPlay={() => setPlaying(true)}
          onTimeUpdate={(event) =>
            setCurrentTime(
              truncateTimestampTenths(event.currentTarget.currentTime),
            )
          }
          playsInline
          preload="auto"
          ref={videoRef}
          src={videoUrl}
        />
      </div>

      <div className="flex w-full max-w-4xl flex-wrap items-center gap-2 rounded-xl border border-app-border bg-app-surface px-3 py-2 shadow-sm">
        <Button
          aria-label={t(playing ? m.videoPause : m.videoPlay)}
          onClick={handleTogglePlay}
          size="compactIcon"
          tone="subtle"
        >
          <Icon icon={playing ? PauseIcon : PlayIcon} size={15} />
        </Button>

        <span
          className="min-w-[6.5rem] font-mono text-xs font-medium tabular-nums text-app-ink"
          data-testid="media-annotation-video-picker-time"
        >
          {formatTimestamp(currentTime, { includeTenths: true })}
          {resolvedDuration > 0
            ? ` / ${formatTimestamp(resolvedDuration)}`
            : ""}
        </span>

        <input
          aria-label={t(m.videoScrubberAria)}
          className="h-2 min-w-[120px] flex-1 cursor-pointer accent-primary"
          data-testid="media-annotation-video-scrubber"
          max={sliderMax}
          min={0}
          onChange={(event) => handleSeek(Number(event.target.value))}
          step={0.1}
          type="range"
          value={Math.min(sliderMax, Math.max(0, currentTime))}
        />

        <div className="flex shrink-0 items-center gap-1.5">
          {canReturnToAnnotate ? (
            <Button onClick={onBack} size="compact" tone="ghost">
              {t(m.backToAnnotations)}
            </Button>
          ) : null}
          <Button
            data-testid="media-annotation-capture-moment"
            disabled={!videoReady}
            onClick={handleCaptureClick}
            size="compact"
            tone="primary"
          >
            <Icon icon={Camera01Icon} size={14} />
            <span>{t(m.captureThisFrame)}</span>
          </Button>
        </div>
      </div>
    </div>
  );
}

export interface VideoFilmstripProps {
  readonly activeFrameId: string;
  readonly disabled?: boolean;
  readonly frames: readonly VideoAnnotatedFrame[];
  readonly onAddMoment: () => void;
  readonly onDeleteFrame: (frameId: string) => void;
  readonly onSelectFrame: (frameId: string) => void;
  readonly pickingMoment: boolean;
  readonly timestampLabels: ReadonlyMap<string, string>;
}

/**
 * Bottom horizontal filmstrip showing every captured video keyframe in
 * ascending timestamp order with note counters, switching, and deletion.
 */
export function VideoFilmstrip({
  activeFrameId,
  disabled = false,
  frames,
  onAddMoment,
  onDeleteFrame,
  onSelectFrame,
  pickingMoment,
  timestampLabels,
}: VideoFilmstripProps) {
  const t = useT();
  const limitReached = frames.length >= MAX_VIDEO_FRAMES;

  return (
    <div
      aria-label={t(m.filmstripAria)}
      className="workspace-scrollbar flex shrink-0 items-center gap-2 overflow-x-auto border-t border-app-border bg-app-surface px-3 py-2"
      data-testid="media-annotation-filmstrip"
      role="region"
    >
      {frames.map((frame) => {
        const selected = !pickingMoment && frame.id === activeFrameId;
        const stamp =
          timestampLabels.get(frame.id) ?? formatTimestamp(frame.timestampSec);
        const count = frame.annotations.length;
        return (
          <div
            className={`group/thumb relative flex shrink-0 items-center rounded-lg border transition-colors ${
              selected
                ? "border-app-focus bg-app-selected ring-2 ring-app-focus/30"
                : "border-app-border bg-app-surface-soft hover:border-app-border-strong"
            }`}
            data-frame-id={frame.id}
            data-selected={selected ? "true" : undefined}
            key={frame.id}
          >
            <button
              aria-label={t(m.selectFrameAria, { time: stamp })}
              aria-pressed={selected}
              className="relative flex items-center gap-2 rounded-lg p-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
              data-testid={`filmstrip-frame-${stamp}`}
              disabled={disabled}
              onClick={() => onSelectFrame(frame.id)}
              type="button"
            >
              <div className="relative h-12 w-20 overflow-hidden rounded-md bg-black">
                <img
                  alt=""
                  className="h-full w-full object-cover"
                  src={frame.dataUrl}
                />
                <span className="absolute bottom-0.5 left-0.5 rounded bg-black/80 px-1 py-0.5 font-mono text-[10px] font-semibold leading-none tabular-nums text-white">
                  {stamp}
                </span>
              </div>
              <div className="flex flex-col pr-5">
                <span className="font-mono text-xs font-semibold tabular-nums text-app-ink">
                  {stamp}
                </span>
                <span
                  className={`text-[11px] ${
                    count > 0 ? "font-medium text-app-ink" : "text-app-muted"
                  }`}
                >
                  {count > 0
                    ? t(m.frameAnnotationBadge, { count })
                    : t(m.frameNoNotesBadge)}
                </span>
              </div>
            </button>
            <button
              aria-label={t(m.removeFrameAria, { time: stamp })}
              className="absolute top-1 right-1 inline-flex size-5 items-center justify-center rounded-md text-app-muted opacity-80 transition-colors hover:bg-app-status-danger-surface hover:text-app-danger focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              data-testid={`filmstrip-remove-${stamp}`}
              data-voice-risk="never"
              disabled={disabled}
              onClick={() => onDeleteFrame(frame.id)}
              title={t(m.removeFrameAria, { time: stamp })}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          </div>
        );
      })}

      <Button
        data-testid="media-annotation-add-moment"
        disabled={disabled || limitReached || pickingMoment}
        onClick={onAddMoment}
        size="compact"
        title={
          limitReached
            ? t(m.addMomentLimitHint, { limit: MAX_VIDEO_FRAMES })
            : undefined
        }
        tone="secondary"
      >
        <Icon icon={PlusSignIcon} size={14} />
        <span>{t(m.addMoment)}</span>
      </Button>
    </div>
  );
}
