import {
  Cancel01Icon,
  Download04Icon,
  EyeIcon,
  Film02Icon,
  Image02Icon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
  Shield01Icon,
  ViewOffIcon,
  VolumeHighIcon,
  VolumeMute01Icon,
} from "@hugeicons/core-free-icons";
import {
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { formatCompactTokens } from "@/components/ui/telemetry-viz";
import { useT } from "@/i18n/use-translation";

import { preloadStudioAvatars } from "./avatar-preloader";
import { liveStudioMessages as m } from "./live-studio.messages";
import { normalizeLiveStudioTimelapse, splitActiveDuration } from "./queries";
import type { TimelapseExportStage } from "./timelapse-exporter";
import {
  readTimelapseThemePalette,
  subscribeThemePaletteChanges,
} from "./timelapse-palette";
import {
  buildTimelapseMetricItems,
  collectDeskAnchors,
  countTimelapseOverflowActors,
  createSampleTimelapseData,
  createTimelapseBackdropCanvas,
  formatTimelapseTitleWindow,
  renderTimelapseFrame,
  TIMELAPSE_DIMENSIONS,
  TIMELAPSE_DURATION_MS,
  type TimelapseCanvasLabels,
} from "./timelapse-renderer";
import {
  createTimelapseSoundController,
  type TimelapseSoundController,
} from "./timelapse-sound";
import type {
  LiveStudioTimelapseResponse,
  TimelapseAspectRatio,
} from "./types";

export interface StudioTimelapseHandle {
  replay: () => void;
}

export interface StudioTimelapsePanelProps {
  readonly data: LiveStudioTimelapseResponse | undefined;
  readonly handleRef?: Ref<StudioTimelapseHandle>;
  readonly isLoading: boolean;
  readonly onRedactChange: (nextRedact: boolean) => void;
  readonly redact: boolean;
  readonly reducedMotion: boolean;
  readonly tenantId: string;
  readonly unavailable: boolean;
  readonly visible: boolean;
}

type ExportKind = "gif" | "video";

export function StudioTimelapsePanel({
  data,
  handleRef,
  isLoading,
  onRedactChange,
  redact,
  reducedMotion,
  tenantId,
  unavailable,
  visible,
}: StudioTimelapsePanelProps) {
  const t = useT();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const rafRef = useRef<number | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  const progressRef = useRef(reducedMotion ? 0.94 : 0.45);
  const backdropCacheRef = useRef<{
    readonly canvas: HTMLCanvasElement;
    readonly key: string;
  } | null>(null);
  const wasHiddenRef = useRef(!visible);
  const soundRef = useRef<TimelapseSoundController | null>(null);
  const lastSoundBeatRef = useRef<{
    dawnPlayed: boolean;
    lastTickStep: number;
  }>({ dawnPlayed: false, lastTickStep: -1 });

  const [aspectRatio, setAspectRatio] = useState<TimelapseAspectRatio>("16:9");
  const [previewSample, setPreviewSample] = useState(false);
  const [confirmingUnredact, setConfirmingUnredact] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(false);
  const [progress, setProgress] = useState(() => (reducedMotion ? 0.94 : 0.45));
  const [themeTick, setThemeTick] = useState(0);
  const [avatarImages, setAvatarImages] = useState<
    ReadonlyMap<string, HTMLImageElement | null>
  >(() => new Map());

  const [exportingKind, setExportingKind] = useState<ExportKind | null>(null);
  const [exportStage, setExportStage] =
    useState<TimelapseExportStage>("frames");
  const [exportPercent, setExportPercent] = useState(0);
  const [exportMessage, setExportMessage] = useState<{
    readonly tone: "error" | "info" | "success";
    readonly text: string;
  } | null>(null);

  const sampleData = useMemo(
    () =>
      createSampleTimelapseData({
        architectName: t(m.sampleArchitectName),
        builderName: t(m.sampleBuilderName),
        compactingLabel: t(m.sampleCompactingLabel),
        compactingRedacted: t(m.sampleCompactingRedacted),
        doneLabel: t(m.sampleDoneLabel),
        doneRedacted: t(m.sampleDoneRedacted),
        errorLabel: t(m.sampleErrorLabel),
        errorRedacted: t(m.sampleErrorRedacted),
        handoffLabel: t(m.sampleHandoffLabel),
        handoffRedacted: t(m.sampleHandoffRedacted),
        inspectorName: t(m.sampleInspectorName),
        lookAroundLabel: t(m.sampleLookAroundLabel),
        lookAroundRedacted: t(m.sampleLookAroundRedacted),
        needsYouLabel: t(m.sampleNeedsYouLabel),
        needsYouRedacted: t(m.sampleNeedsYouRedacted),
        quotaLabel: t(m.sampleQuotaLabel),
        quotaRedacted: t(m.sampleQuotaRedacted),
        reviewerName: t(m.sampleReviewerName),
        runnerName: t(m.sampleRunnerName),
        workingLabel: t(m.sampleWorkingLabel),
        workingRedacted: t(m.sampleWorkingRedacted),
      }),
    [t],
  );
  const normalizedLiveData = useMemo(() => {
    if (!data) {
      return undefined;
    }
    const normalized = normalizeLiveStudioTimelapse(data);
    return normalized.events.length > 0 ? normalized : undefined;
  }, [data]);
  const hasLiveEvents = Boolean(normalizedLiveData);
  const effectiveData =
    normalizedLiveData ?? (previewSample ? sampleData : undefined);

  const dimensions = TIMELAPSE_DIMENSIONS[aspectRatio];

  const metrics = useMemo(() => {
    if (!effectiveData) return [];
    return buildTimelapseMetricItems(effectiveData.summary, {
      completedItems: (count) => t(m.metricCompletedItems, { count }),
      localSavings: (amount) => t(m.metricLocalSavings, { amount }),
      lookAroundSweeps: (count) => t(m.metricLookAroundSweeps, { count }),
      mergedPrs: (count) => t(m.metricMergedPrs, { count }),
      quotaWaits: (count) => t(m.metricQuotaWaits, { count }),
      tokensProcessed: (tokens) => t(m.metricTokensProcessed, { tokens }),
    });
  }, [effectiveData, t]);

  const activeDurationParts = useMemo(
    () => splitActiveDuration(effectiveData?.summary?.active_duration_sec ?? 0),
    [effectiveData?.summary?.active_duration_sec],
  );
  const tokensProcessed = effectiveData?.summary?.tokens_processed ?? 0;
  const localSavingsUsd = effectiveData?.summary?.local_savings_usd ?? 0;
  const pillMetrics = useMemo(
    () =>
      metrics.filter(
        (metric) =>
          !(metric.id === "tokens_processed" && tokensProcessed > 0) &&
          !(metric.id === "local_savings_usd" && localSavingsUsd > 0),
      ),
    [localSavingsUsd, metrics, tokensProcessed],
  );

  const overflowCount = useMemo(
    () =>
      effectiveData ? countTimelapseOverflowActors(effectiveData.events) : 0,
    [effectiveData],
  );

  const canvasLabels = useMemo<TimelapseCanvasLabels>(() => {
    const activeWindow = effectiveData
      ? formatTimelapseTitleWindow(
          effectiveData.summary?.active_duration_sec ?? 0,
          (hours, mins) => t(m.canvasActiveWindow, { hours, mins }),
        )
      : t(m.canvasActiveWindow, { hours: 0, mins: 0 });
    return {
      activeWindow,
      brandMark: t(m.canvasBrandMark),
      dawnTitle: t(m.canvasDawnTitle),
      idleReplayNote: t(m.canvasIdleReplayNote),
      metrics,
      overflowBadge:
        overflowCount > 0
          ? t(m.studioOverflowBadge, { count: overflowCount })
          : undefined,
      redactedBadge: t(m.canvasRedactedBadge),
      titleNight: t(m.canvasTitleNight),
    };
  }, [effectiveData, metrics, overflowCount, t]);

  // Manage optional muted-by-default soundscape synchronized with Bot FM exclusive audio.
  useEffect(() => {
    const controller = createTimelapseSoundController(() => {
      setSoundEnabled(false);
    });
    soundRef.current = controller;
    return () => {
      controller.dispose();
      soundRef.current = null;
    };
  }, []);

  useEffect(() => {
    soundRef.current?.setEnabled(soundEnabled && !reducedMotion);
  }, [reducedMotion, soundEnabled]);

  const startReplay = useCallback(() => {
    sectionRef.current?.scrollIntoView?.({
      behavior: reducedMotion ? "auto" : "smooth",
      block: "nearest",
    });
    if (reducedMotion) {
      setPlaying(false);
      progressRef.current = 0.94;
      setProgress(0.94);
      return;
    }
    lastSoundBeatRef.current = { dawnPlayed: false, lastTickStep: -1 };
    progressRef.current = 0;
    setProgress(0);
    setPlaying(true);
  }, [reducedMotion]);

  useImperativeHandle(
    handleRef,
    () => ({
      replay: startReplay,
    }),
    [startReplay],
  );

  const palette = useMemo(
    () =>
      themeTick >= 0
        ? readTimelapseThemePalette()
        : readTimelapseThemePalette(),
    [themeTick],
  );

  const deskAnchors = useMemo(
    () =>
      effectiveData
        ? collectDeskAnchors(
            effectiveData.events,
            dimensions.width,
            dimensions.height,
            aspectRatio,
          )
        : undefined,
    [aspectRatio, dimensions.height, dimensions.width, effectiveData],
  );

  // Preload same-origin `/agent-avatars/<figure>.webp` portraits for all seated Agents.
  useEffect(() => {
    if (!deskAnchors || deskAnchors.length === 0) return;
    const controller = new AbortController();
    void preloadStudioAvatars(
      deskAnchors.map((a) => a.figure),
      { signal: controller.signal },
    ).then((loaded) => {
      if (!controller.signal.aborted) {
        setAvatarImages(loaded);
      }
    });
    return () => controller.abort();
  }, [deskAnchors]);

  const paintFrame = useCallback(
    (frameProgress: number) => {
      if (!effectiveData) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const layoutVariant =
        (deskAnchors?.length ?? 0) <= 3 ? "compact-loft" : "open-studio";
      const backdropKey = `${dimensions.width}x${dimensions.height}|${layoutVariant}|${palette.canvas}`;
      let backdropCanvas: HTMLCanvasElement | null;
      if (backdropCacheRef.current?.key === backdropKey) {
        backdropCanvas = backdropCacheRef.current.canvas;
      } else {
        backdropCanvas = createTimelapseBackdropCanvas(
          dimensions.width,
          dimensions.height,
          palette,
          layoutVariant,
        );
        backdropCacheRef.current = backdropCanvas
          ? { canvas: backdropCanvas, key: backdropKey }
          : null;
      }

      renderTimelapseFrame(ctx, {
        anchors: deskAnchors,
        aspectRatio,
        avatarImages,
        backdropCanvas,
        data: effectiveData,
        height: dimensions.height,
        labels: canvasLabels,
        palette,
        progress: frameProgress,
        redact,
        width: dimensions.width,
      });
    },
    [
      aspectRatio,
      avatarImages,
      canvasLabels,
      deskAnchors,
      dimensions.height,
      dimensions.width,
      effectiveData,
      palette,
      redact,
    ],
  );

  // Repaint automatically when Town Light/Dark theme changes while visible.
  useEffect(() => {
    if (!visible) {
      wasHiddenRef.current = true;
      return;
    }
    if (wasHiddenRef.current) {
      wasHiddenRef.current = false;
      setThemeTick((tick) => tick + 1);
    }
    return subscribeThemePaletteChanges(() => setThemeTick((tick) => tick + 1));
  }, [visible]);

  // Repaint immediately when data, avatars, aspect, redaction, labels, or theme change.
  useEffect(() => {
    if (!effectiveData) return;
    paintFrame(progressRef.current);
  }, [effectiveData, paintFrame]);

  // Repaint when scrubbing or stepping while paused.
  useEffect(() => {
    if (playing || !effectiveData) return;
    paintFrame(progress);
  }, [effectiveData, paintFrame, playing, progress]);

  // Smooth rAF playback loop with optional muted-by-default soundscape triggers.
  useEffect(() => {
    if (!playing || !visible || reducedMotion || !effectiveData) {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      return;
    }

    let lastTime = performance.now();
    let lastCommittedStep = Math.round(progressRef.current * 100);
    const tick = (now: number) => {
      const deltaMs = Math.max(0, Math.min(120, now - lastTime));
      lastTime = now;
      const next = progressRef.current + deltaMs / TIMELAPSE_DURATION_MS;

      if (soundEnabled && soundRef.current) {
        const beatStep = Math.floor(next * 14);
        if (next < 0.72 && beatStep > lastSoundBeatRef.current.lastTickStep) {
          lastSoundBeatRef.current.lastTickStep = beatStep;
          soundRef.current.playTick();
        }
        if (next >= 0.72 && !lastSoundBeatRef.current.dawnPlayed) {
          lastSoundBeatRef.current.dawnPlayed = true;
          soundRef.current.playDawnChord();
        }
      }

      if (next >= 1) {
        progressRef.current = 1;
        paintFrame(1);
        setProgress(1);
        setPlaying(false);
        rafRef.current = null;
        return;
      }
      progressRef.current = next;
      paintFrame(next);
      const nextStep = Math.round(next * 100);
      if (nextStep !== lastCommittedStep) {
        lastCommittedStep = nextStep;
        setProgress(next);
      }
      rafRef.current = window.requestAnimationFrame(tick);
    };

    rafRef.current = window.requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [
    effectiveData,
    paintFrame,
    playing,
    reducedMotion,
    soundEnabled,
    visible,
  ]);

  // Abort any in-flight export on unmount.
  useEffect(() => {
    return () => {
      exportAbortRef.current?.abort();
    };
  }, []);

  const handlePrivacyToggle = (checked: boolean) => {
    if (checked) {
      setConfirmingUnredact(false);
      onRedactChange(true);
      return;
    }
    setConfirmingUnredact(true);
  };

  const runExport = async (kind: ExportKind) => {
    if (!effectiveData || exportingKind || exportAbortRef.current !== null) {
      return;
    }
    const controller = new AbortController();
    exportAbortRef.current = controller;

    setExportingKind(kind);
    setExportStage("frames");
    setExportPercent(0);
    setExportMessage(null);

    try {
      const exporter = await import("./timelapse-exporter");
      const exportOptions = {
        aspectRatio,
        avatarImages: avatarImages.size > 0 ? avatarImages : undefined,
        data: effectiveData,
        labels: canvasLabels,
        onProgress: (percent: number) => {
          if (exportAbortRef.current === controller) {
            setExportPercent(percent);
          }
        },
        onStageProgress: (stage: TimelapseExportStage, percent: number) => {
          if (exportAbortRef.current === controller) {
            setExportStage(stage);
            setExportPercent(percent);
          }
        },
        palette,
        redact,
        signal: controller.signal,
      };

      if (kind === "gif") {
        const blob = await exporter.exportTimelapseGif(exportOptions);
        if (
          exportAbortRef.current !== controller ||
          controller.signal.aborted
        ) {
          return;
        }
        exporter.triggerBlobDownload(blob, "lingerx-overnight-timelapse.gif");
        setExportMessage({ text: t(m.exportSuccessGif), tone: "success" });
      } else {
        const blob = await exporter.exportTimelapseWebm(exportOptions);
        if (
          exportAbortRef.current !== controller ||
          controller.signal.aborted
        ) {
          return;
        }
        exporter.triggerBlobDownload(blob, "lingerx-overnight-timelapse.webm");
        setExportMessage({ text: t(m.exportSuccessVideo), tone: "success" });
      }
    } catch (error) {
      if (exportAbortRef.current !== controller) {
        return;
      }
      if (error instanceof DOMException && error.name === "AbortError") {
        setExportMessage(null);
      } else if (
        error instanceof Error &&
        error.name === "WebmUnsupportedError"
      ) {
        setExportMessage({
          text: t(m.exportVideoUnsupported),
          tone: "info",
        });
      } else {
        setExportMessage({ text: t(m.exportFailed), tone: "error" });
      }
    } finally {
      if (exportAbortRef.current === controller) {
        exportAbortRef.current = null;
        setExportingKind(null);
        setExportPercent(0);
        setExportStage("frames");
      }
    }
  };

  const cancelExport = () => {
    exportAbortRef.current?.abort();
  };

  const elapsedSeconds = (progress * 10).toFixed(1);

  return (
    <section
      aria-label={t(m.timelapseHeading)}
      className="rounded-xl border border-border bg-app-surface p-5"
      data-testid="studio-timelapse-panel"
      ref={sectionRef}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Icon className="text-app-muted" icon={Film02Icon} size={16} />
            <h2 className="text-base font-medium text-app-ink">
              {t(m.timelapseHeading)}
            </h2>
            {previewSample && !hasLiveEvents ? (
              <StatusPill tone="neutral">
                {t(m.timelapseSampleNotice)}
              </StatusPill>
            ) : null}
          </div>
          <p className="mt-1 text-xs text-app-muted">
            {t(m.timelapseSubtitle)}
          </p>
        </div>

        {/* Aspect ratio toggle: 16:9 / 9:16 */}
        <div
          aria-label={t(m.timelapseAspectLabel)}
          className="inline-flex items-center gap-1 rounded-lg border border-border bg-app-surface-soft p-1"
          role="group"
        >
          <button
            aria-pressed={aspectRatio === "16:9"}
            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              aspectRatio === "16:9"
                ? "bg-app-surface text-app-ink shadow-sm"
                : "text-app-muted hover:text-app-ink"
            }`}
            data-testid="aspect-ratio-16-9"
            onClick={() => setAspectRatio("16:9")}
            type="button"
          >
            {t(m.timelapseAspectLandscape)}
          </button>
          <button
            aria-pressed={aspectRatio === "9:16"}
            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              aspectRatio === "9:16"
                ? "bg-app-surface text-app-ink shadow-sm"
                : "text-app-muted hover:text-app-ink"
            }`}
            data-testid="aspect-ratio-9-16"
            onClick={() => setAspectRatio("9:16")}
            type="button"
          >
            {t(m.timelapseAspectPortrait)}
          </button>
        </div>
      </div>

      {/* Default privacy redaction checkbox + inline unredact confirmation */}
      <div className="mt-4 border-y border-border/70 py-3">
        <label className="flex cursor-pointer items-center gap-2.5 text-xs font-medium text-app-ink">
          <input
            checked={redact}
            className="size-4 rounded border-border accent-primary"
            data-testid="timelapse-redact-checkbox"
            onChange={(event) => handlePrivacyToggle(event.target.checked)}
            type="checkbox"
          />
          <Icon
            className="shrink-0 text-app-muted"
            icon={redact ? ViewOffIcon : EyeIcon}
            size={14}
          />
          <span>{t(m.timelapsePrivacyCheckbox)}</span>
        </label>

        {confirmingUnredact ? (
          <div
            className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
            data-testid="timelapse-unredact-warning"
            role="alert"
          >
            <span className="flex items-center gap-1.5">
              <Icon className="shrink-0" icon={Shield01Icon} size={14} />
              <span>{t(m.timelapsePrivacyConfirmBody)}</span>
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                className="!bg-app-surface !text-(--app-status-danger-text)"
                data-voice-risk="confirm"
                onClick={() => {
                  setConfirmingUnredact(false);
                  onRedactChange(false);
                }}
                size="compact"
                tone="danger"
              >
                {t(m.timelapsePrivacyConfirmShow)}
              </Button>
              <Button
                data-voice-close
                onClick={() => setConfirmingUnredact(false)}
                size="compact"
                tone="secondary"
              >
                {t(m.timelapsePrivacyConfirmKeep)}
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      {/* Empty night state */}
      {!isLoading && !effectiveData ? (
        <div
          className="mt-4 flex flex-col justify-between gap-4 rounded-lg bg-app-surface-soft/55 px-4 py-4 sm:flex-row sm:items-center"
          data-testid="timelapse-empty-state"
        >
          <div>
            <h3 className="text-sm font-medium text-app-ink">
              {t(m.timelapseEmptyTitle)}
            </h3>
            <p className="mt-1 text-xs leading-5 text-app-muted">
              {unavailable ? t(m.unavailableBody) : t(m.timelapseEmptyBody)}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              className="rounded-lg bg-app-surface"
              onClick={() => {
                setPreviewSample(true);
                const initial = reducedMotion ? 0.94 : 0.45;
                progressRef.current = initial;
                setProgress(initial);
              }}
              size="default"
              tone="secondary"
            >
              <Icon icon={Film02Icon} size={14} />
              <span>{t(m.timelapsePreviewSample)}</span>
            </Button>
            <Link
              className={buttonClassName({
                className: "rounded-lg bg-app-surface",
                size: "default",
                tone: "secondary",
              })}
              to={`/t/${encodeURIComponent(tenantId)}/automations`}
            >
              {t(m.timelapseConfigureRoutine)}
            </Link>
          </div>
        </div>
      ) : effectiveData ? (
        <div className="mt-4 space-y-4">
          {/* Adaptive Town Light / Town Dark timelapse frame viewport */}
          <div
            className={`mx-auto flex w-full justify-center rounded-2xl border border-border bg-app-surface-soft p-2 shadow-sm ${
              aspectRatio === "9:16" ? "max-w-md" : "max-w-4xl"
            }`}
          >
            <canvas
              aria-label={t(m.timelapseCanvasAria)}
              className={`block rounded-xl border border-border shadow-sm ${
                aspectRatio === "9:16"
                  ? "max-h-[480px] w-auto max-w-full"
                  : "h-auto w-full"
              }`}
              data-aspect-ratio={aspectRatio}
              data-redacted={redact ? "true" : "false"}
              data-testid="timelapse-canvas"
              height={dimensions.height}
              ref={canvasRef}
              width={dimensions.width}
            />
          </div>

          {/* Playback transport, optional muted-by-default soundscape toggle, & scrubber */}
          <div className="flex flex-wrap items-center gap-2.5">
            <Button
              disabled={reducedMotion}
              onClick={() => {
                if (playing) {
                  setPlaying(false);
                } else {
                  if (progressRef.current >= 0.99) {
                    lastSoundBeatRef.current = {
                      dawnPlayed: false,
                      lastTickStep: -1,
                    };
                    progressRef.current = 0;
                    setProgress(0);
                  }
                  setPlaying(true);
                }
              }}
              size="compact"
              tone="secondary"
            >
              <Icon icon={playing ? PauseIcon : PlayIcon} size={14} />
              <span>{playing ? t(m.timelapsePause) : t(m.timelapsePlay)}</span>
            </Button>
            <Button onClick={startReplay} size="compact" tone="ghost">
              <Icon icon={RefreshIcon} size={14} />
              <span>{t(m.timelapseReplay)}</span>
            </Button>
            <button
              aria-label={
                soundEnabled ? t(m.timelapseSoundOn) : t(m.timelapseSoundOff)
              }
              aria-pressed={soundEnabled}
              className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-app-surface-soft text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              data-testid="timelapse-sound-toggle"
              disabled={reducedMotion}
              onClick={() => setSoundEnabled((prev) => !prev)}
              title={
                soundEnabled ? t(m.timelapseSoundOn) : t(m.timelapseSoundOff)
              }
              type="button"
            >
              <Icon
                icon={soundEnabled ? VolumeHighIcon : VolumeMute01Icon}
                size={15}
              />
            </button>
            <input
              aria-label={t(m.timelapseScrubAria)}
              className="min-w-32 flex-1 accent-primary"
              max={100}
              min={0}
              onChange={(event) => {
                setPlaying(false);
                const next = Number(event.target.value) / 100;
                progressRef.current = next;
                setProgress(next);
              }}
              type="range"
              value={Math.round(progress * 100)}
            />
            <span className="text-xs font-medium text-app-muted tabular-nums">
              {elapsedSeconds}s / 10.0s
            </span>
          </div>

          {/* Overnight key stats: Active duration, Tokens processed, and Local savings */}
          <div
            className="grid grid-cols-2 gap-2 sm:grid-cols-3"
            data-testid="timelapse-summary-strip"
          >
            <div className="rounded-lg border border-border/70 bg-app-surface-soft/50 px-3 py-2">
              <div className="text-[11px] text-app-muted">
                {t(m.summaryActiveDurationLabel)}
              </div>
              <div className="mt-0.5 text-sm font-medium text-app-ink tabular-nums">
                {t(m.summaryActiveDurationValue, {
                  hours: activeDurationParts.hours,
                  mins: activeDurationParts.mins,
                })}
              </div>
            </div>
            {tokensProcessed > 0 ? (
              <div
                className="rounded-lg border border-border/70 bg-app-surface-soft/50 px-3 py-2"
                data-testid="timelapse-tokens-processed"
              >
                <div className="text-[11px] text-app-muted">
                  {t(m.summaryTokensProcessedLabel)}
                </div>
                <div className="mt-0.5 text-sm font-medium text-app-ink tabular-nums">
                  {formatCompactTokens(tokensProcessed)}
                </div>
              </div>
            ) : null}
            {localSavingsUsd > 0 ? (
              <div
                className="rounded-lg border border-border/70 bg-app-surface-soft/50 px-3 py-2"
                data-testid="timelapse-local-savings"
              >
                <div className="text-[11px] text-app-muted">
                  {t(m.summaryLocalSavingsLabel)}
                </div>
                <div className="mt-0.5 text-sm font-medium text-app-ink tabular-nums">
                  ${localSavingsUsd.toFixed(2)}
                </div>
              </div>
            ) : null}
          </div>

          {/* Zero-value-safe achievement pill bar (deduplicated against KPI cards above) */}
          {pillMetrics.length > 0 ? (
            <div
              className="flex flex-wrap items-center gap-2"
              data-testid="timelapse-metrics-bar"
            >
              {pillMetrics.map((metric) => (
                <StatusPill key={metric.id} tone="neutral">
                  <span className="tabular-nums">{metric.text}</span>
                </StatusPill>
              ))}
            </div>
          ) : null}

          {/* Export toolbar with two-stage GIF progress & silent note */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                data-testid="export-gif-button"
                data-voice-risk="confirm"
                disabled={exportingKind !== null}
                loading={exportingKind === "gif"}
                onClick={() => void runExport("gif")}
                size="compact"
                tone="primary"
              >
                <Icon icon={Image02Icon} size={14} />
                <span>{t(m.exportGif)}</span>
              </Button>
              <Button
                data-testid="export-video-button"
                data-voice-risk="confirm"
                disabled={exportingKind !== null}
                loading={exportingKind === "video"}
                onClick={() => void runExport("video")}
                size="compact"
                tone="secondary"
              >
                <Icon icon={Download04Icon} size={14} />
                <span>{t(m.exportVideo)}</span>
              </Button>
              <span className="text-2xs text-app-muted">
                {t(m.exportGifSilentNote)}
              </span>
              {previewSample && !hasLiveEvents ? (
                <Button
                  data-voice-close
                  onClick={() => {
                    setPlaying(false);
                    setPreviewSample(false);
                  }}
                  size="compact"
                  tone="ghost"
                >
                  {t(m.timelapseExitSample)}
                </Button>
              ) : null}
            </div>

            {exportingKind ? (
              <div
                className="flex items-center gap-2.5"
                data-export-stage={exportStage}
                data-testid="timelapse-export-progress"
              >
                <div className="h-2 w-28 overflow-hidden rounded-full bg-app-surface-soft">
                  <div
                    className="h-full w-full origin-left rounded-full bg-app-info transition-transform duration-150"
                    style={{ transform: `scaleX(${exportPercent / 100})` }}
                  />
                </div>
                <span className="text-xs font-medium text-app-muted tabular-nums">
                  {exportingKind === "gif"
                    ? exportStage === "palette"
                      ? t(m.exportStagePalette, { percent: exportPercent })
                      : t(m.exportStageFrames, { percent: exportPercent })
                    : t(m.exportProgress, { percent: exportPercent })}
                </span>
                <button
                  aria-label={t(m.exportCancel)}
                  className="inline-flex size-9 items-center justify-center rounded-md border border-border text-app-muted hover:bg-app-hover hover:text-app-ink"
                  data-voice-close
                  onClick={cancelExport}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={12} />
                </button>
              </div>
            ) : exportMessage ? (
              <p
                className={`text-xs font-medium ${
                  exportMessage.tone === "error"
                    ? "text-(--app-status-danger-text)"
                    : exportMessage.tone === "success"
                      ? "text-app-success"
                      : "text-app-muted"
                }`}
                data-testid="timelapse-export-status"
                role="status"
              >
                {exportMessage.text}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
