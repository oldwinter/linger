import {
  AudioWave01Icon,
  Camera01Icon,
  Cancel01Icon,
  CpuIcon,
  PauseIcon,
  PlayIcon,
  PlusSignIcon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import {
  MAX_ASR_DURATION_SECONDS,
  filterTranscriptSegments,
  sanitizeVideoTranscriptSegment,
  sanitizeVideoTranscriptSegments,
  transcribeVideoUrlLocally,
  type StudioLocalAsrErrorReason,
  type StudioLocalAsrResult,
  type TranscribeVideoLocallyInput,
  type VideoTranscriptSegment,
} from "./media-annotation-local-ai";
import {
  MAX_SAFE_MEDIA_SECONDS,
  MAX_VIDEO_FRAMES,
  formatTimestamp,
  isSafeMediaSeconds,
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
  readonly localAsrRunner?: (
    input: TranscribeVideoLocallyInput,
  ) => Promise<StudioLocalAsrResult>;
  readonly localModelsHref?: string | null;
  readonly onBack: () => void;
  readonly onCaptureFrame: (frame: CapturedFrameData) => void;
  readonly onCaptureError: (
    reason: "cors_restricted" | "capture_failed",
  ) => void;
  readonly videoUrl: string;
}

interface LocalAsrDrawerState {
  readonly errorReason: StudioLocalAsrErrorReason | null;
  readonly progress: { readonly done: number; readonly total: number } | null;
  readonly query: string;
  readonly scanning: boolean;
  readonly segments: readonly VideoTranscriptSegment[];
}

type LocalAsrDrawerAction =
  | { readonly type: "start" }
  | { readonly type: "cancel" }
  | {
      readonly type: "progress";
      readonly done: number;
      readonly total: number;
    }
  | {
      readonly type: "append_segment";
      readonly segment: VideoTranscriptSegment;
    }
  | {
      readonly type: "finish";
      readonly segments: readonly VideoTranscriptSegment[];
    }
  | { readonly type: "fail"; readonly reason: StudioLocalAsrErrorReason }
  | { readonly type: "set_query"; readonly query: string };

const INITIAL_ASR_STATE: LocalAsrDrawerState = {
  errorReason: null,
  progress: null,
  query: "",
  scanning: false,
  segments: [],
};

function normalizePositiveDuration(value: number): number {
  return isSafeMediaSeconds(value) && value > 0 ? value : 0;
}

function clampVideoSeekTarget(nextSec: number, maxDurationSec: number): number {
  const truncated = truncateTimestampTenths(nextSec);
  const maxBound = maxDurationSec > 0 ? maxDurationSec : MAX_SAFE_MEDIA_SECONDS;
  const clamped = Math.min(maxBound, Math.max(0, truncated));
  return isSafeMediaSeconds(clamped) ? clamped : 0;
}

function localAsrDrawerReducer(
  state: LocalAsrDrawerState,
  action: LocalAsrDrawerAction,
): LocalAsrDrawerState {
  switch (action.type) {
    case "start":
      return {
        ...state,
        errorReason: null,
        progress: { done: 0, total: 1 },
        scanning: true,
        segments: [],
      };
    case "cancel":
      return { ...state, progress: null, scanning: false };
    case "progress": {
      const safeTotal =
        typeof action.total === "number" && Number.isFinite(action.total)
          ? Math.max(1, Math.round(action.total))
          : 1;
      const safeDone =
        typeof action.done === "number" && Number.isFinite(action.done)
          ? Math.max(0, Math.min(safeTotal, Math.round(action.done)))
          : 0;
      return {
        ...state,
        progress: { done: safeDone, total: safeTotal },
      };
    }
    case "append_segment":
      return { ...state, segments: [...state.segments, action.segment] };
    case "finish":
      return {
        ...state,
        errorReason: null,
        progress: null,
        scanning: false,
        segments: action.segments,
      };
    case "fail":
      return {
        ...state,
        errorReason: action.reason,
        progress: null,
        scanning: false,
      };
    case "set_query":
      return { ...state, query: action.query };
  }
}

function VideoLocalAsrDrawer({
  durationSec,
  localAsrRunner,
  localModelsHref,
  onSeek,
  videoUrl,
}: {
  readonly durationSec?: number;
  readonly localAsrRunner: (
    input: TranscribeVideoLocallyInput,
  ) => Promise<StudioLocalAsrResult>;
  readonly localModelsHref: string | null;
  readonly onSeek: (sec: number) => void;
  readonly videoUrl: string;
}) {
  const t = useT();
  const [asr, dispatch] = useReducer(localAsrDrawerReducer, INITIAL_ASR_STATE);
  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);
  const durationSecRef = useRef(durationSec);

  useEffect(() => {
    durationSecRef.current = durationSec;
  }, [durationSec]);

  const cancelScan = useCallback(() => {
    seqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    dispatch({ type: "cancel" });
  }, []);

  const startScan = useCallback(async () => {
    const seq = seqRef.current + 1;
    seqRef.current = seq;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    dispatch({ type: "start" });

    let result: StudioLocalAsrResult;
    try {
      const knownDuration = durationSecRef.current;
      const safeKnownDuration =
        typeof knownDuration === "number"
          ? normalizePositiveDuration(knownDuration)
          : 0;
      result = await localAsrRunner({
        durationSec: safeKnownDuration > 0 ? safeKnownDuration : undefined,
        onProgress: (done, total) => {
          if (seq !== seqRef.current || controller.signal.aborted) return;
          dispatch({ done, total, type: "progress" });
        },
        onSegment: (segment) => {
          if (seq !== seqRef.current || controller.signal.aborted) return;
          const sanitized = sanitizeVideoTranscriptSegment(segment);
          if (!sanitized) return;
          dispatch({ segment: sanitized, type: "append_segment" });
        },
        signal: controller.signal,
        videoUrl,
      });
    } catch {
      result = { ok: false, reason: "asr_unavailable" };
    }

    if (seq !== seqRef.current || controller.signal.aborted) return;
    if (abortRef.current === controller) abortRef.current = null;

    if (!result || typeof result !== "object") {
      dispatch({ reason: "asr_unavailable", type: "fail" });
      return;
    }

    if (!result.ok) {
      dispatch(
        result.reason === "aborted"
          ? { type: "cancel" }
          : { reason: result.reason, type: "fail" },
      );
      return;
    }
    const safeSegments = sanitizeVideoTranscriptSegments(result.segments);
    if (safeSegments.length === 0) {
      dispatch({ reason: "no_speech", type: "fail" });
      return;
    }
    dispatch({ segments: safeSegments, type: "finish" });
  }, [localAsrRunner, videoUrl]);

  useEffect(() => {
    void startScan();
    return () => {
      seqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [startScan]);

  const filteredSegments = useMemo(
    () => filterTranscriptSegments(asr.segments, asr.query),
    [asr.query, asr.segments],
  );

  return (
    <section
      aria-label={t(m.videoAsrPanelAria)}
      className="flex w-full max-w-4xl flex-col gap-2 rounded-xl border border-app-border bg-app-surface px-3 py-2.5 shadow-sm"
      data-testid="media-annotation-video-asr-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1 rounded-md bg-app-surface-soft px-2 py-0.5 text-[11px] font-medium text-app-muted">
            <Icon icon={CpuIcon} size={12} />
            <span>{t(m.videoAsrLocalBadge)}</span>
          </span>
          {asr.scanning && asr.progress ? (
            <span
              className="text-app-muted tabular-nums"
              data-testid="media-annotation-video-asr-status"
            >
              {t(m.videoAsrScanning, {
                done: asr.progress.done,
                total: asr.progress.total,
              })}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          {asr.scanning ? (
            <Button onClick={cancelScan} size="compact" tone="ghost">
              {t(m.ocrCancel)}
            </Button>
          ) : (
            <Button
              data-testid="media-annotation-video-asr-rescan"
              onClick={() => void startScan()}
              size="compact"
              tone="ghost"
            >
              {t(m.videoAsrStart)}
            </Button>
          )}
        </div>
      </div>

      {asr.errorReason ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-app-border bg-app-surface-soft px-2.5 py-2 text-xs text-app-muted"
          data-testid="media-annotation-video-asr-notice"
          role="status"
        >
          <span>
            {asr.errorReason === "audio_too_long"
              ? t(m.videoAsrTooLong, {
                  minutes: Math.round(MAX_ASR_DURATION_SECONDS / 60),
                })
              : t(
                  asr.errorReason === "cors_restricted"
                    ? m.videoAsrCorsRestricted
                    : asr.errorReason === "audio_unsupported"
                      ? m.videoAsrUnsupported
                      : asr.errorReason === "no_speech"
                        ? m.videoAsrNoSpeech
                        : m.videoAsrUnavailable,
                )}
          </span>
          {asr.errorReason === "asr_unavailable" && localModelsHref ? (
            <a
              className="font-medium text-primary underline-offset-2 hover:underline"
              href={localModelsHref}
              rel="noopener noreferrer"
              target="_blank"
            >
              {t(m.openLocalModels)}
            </a>
          ) : null}
        </div>
      ) : null}

      {asr.segments.length > 0 ? (
        <>
          <input
            aria-label={t(m.videoAsrSearchAria)}
            className="h-8 w-full rounded-lg border border-app-border bg-background px-2.5 text-xs text-app-ink placeholder:text-app-placeholder focus-visible:border-app-field-focus focus-visible:outline-none"
            data-testid="media-annotation-video-asr-search"
            onChange={(event) =>
              dispatch({ query: event.target.value, type: "set_query" })
            }
            placeholder={t(m.videoAsrSearchPlaceholder)}
            type="search"
            value={asr.query}
          />
          {filteredSegments.length > 0 ? (
            <ul className="workspace-scrollbar max-h-36 divide-y divide-border/60 overflow-y-auto rounded-lg border border-app-border bg-background">
              {filteredSegments.map((segment) => {
                const stamp = formatTimestamp(segment.startSec, {
                  includeTenths: true,
                });
                return (
                  <li key={segment.id}>
                    <button
                      aria-label={t(m.videoAsrJumpAria, {
                        text: segment.text,
                        time: stamp,
                      })}
                      className="flex w-full items-start gap-2.5 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-app-surface-soft focus-visible:bg-muted focus-visible:outline-none"
                      data-testid={`media-annotation-video-asr-hit-${segment.id}`}
                      onClick={() => onSeek(segment.startSec)}
                      type="button"
                    >
                      <span className="shrink-0 rounded bg-app-surface-soft px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-app-ink">
                        {stamp}
                      </span>
                      <span className="min-w-0 flex-1 text-app-ink">
                        {segment.text}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p
              className="text-xs text-app-muted"
              data-testid="media-annotation-video-asr-empty"
            >
              {t(m.videoAsrNoMatches, { query: asr.query.trim() })}
            </p>
          )}
        </>
      ) : null}
    </section>
  );
}

/**
 * Inline video timestamp scrubber used to add additional keyframes from the
 * same video during a multi-frame annotation session, enhanced with on-demand
 * local-only ASR keyword jumping (never uploads audio to the cloud).
 */
export function VideoMomentPicker({
  canReturnToAnnotate,
  durationSec,
  filename,
  initialTimestampSec,
  localAsrRunner = transcribeVideoUrlLocally,
  localModelsHref = null,
  onBack,
  onCaptureError,
  onCaptureFrame,
  videoUrl,
}: VideoMomentPickerProps) {
  const t = useT();
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [resolvedDuration, setResolvedDuration] = useState(() =>
    normalizePositiveDuration(durationSec),
  );
  const [currentTime, setCurrentTime] = useState(() =>
    clampVideoSeekTarget(
      initialTimestampSec,
      normalizePositiveDuration(durationSec),
    ),
  );
  const [videoReady, setVideoReady] = useState(false);
  const [asrOpen, setAsrOpen] = useState(false);
  const initializedRef = useRef(false);

  useEffect(() => {
    initializedRef.current = false;
  }, [videoUrl]);

  function handleLoadedMetadata() {
    const video = videoRef.current;
    if (!video) return;
    const mediaDuration = normalizePositiveDuration(video.duration);
    if (mediaDuration > 0) {
      setResolvedDuration(mediaDuration);
    }
    if (!initializedRef.current) {
      initializedRef.current = true;
      const knownDuration =
        mediaDuration > 0
          ? mediaDuration
          : normalizePositiveDuration(resolvedDuration);
      const target = clampVideoSeekTarget(initialTimestampSec, knownDuration);
      if (target > 0) {
        try {
          video.currentTime = target;
        } catch {
          // Some streams reject early seeks; user can still scrub once buffered.
        }
      }
      setCurrentTime(target);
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
    const mediaDuration = video ? normalizePositiveDuration(video.duration) : 0;
    const knownDuration =
      mediaDuration > 0
        ? mediaDuration
        : normalizePositiveDuration(resolvedDuration);
    const clamped = clampVideoSeekTarget(nextSec, knownDuration);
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

  const safeDuration = normalizePositiveDuration(resolvedDuration);
  const safeCurrentTime = clampVideoSeekTarget(currentTime, safeDuration);
  const sliderMax = Math.max(safeDuration, safeCurrentTime, 1);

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
              clampVideoSeekTarget(
                event.currentTarget.currentTime,
                safeDuration,
              ),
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
          {formatTimestamp(safeCurrentTime, { includeTenths: true })}
          {safeDuration > 0 ? ` / ${formatTimestamp(safeDuration)}` : ""}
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
          value={Math.min(sliderMax, safeCurrentTime)}
        />

        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            aria-expanded={asrOpen}
            data-testid="media-annotation-video-asr-toggle"
            onClick={() => setAsrOpen((current) => !current)}
            size="compact"
            tone={asrOpen ? "subtle" : "ghost"}
          >
            <Icon icon={AudioWave01Icon} size={14} />
            <span>{t(m.videoAsrToggle)}</span>
          </Button>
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

      {asrOpen ? (
        <VideoLocalAsrDrawer
          durationSec={safeDuration > 0 ? safeDuration : undefined}
          key={videoUrl}
          localAsrRunner={localAsrRunner}
          localModelsHref={localModelsHref}
          onSeek={handleSeek}
          videoUrl={videoUrl}
        />
      ) : null}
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
