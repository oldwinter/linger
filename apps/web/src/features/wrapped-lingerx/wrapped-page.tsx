import "@/app/wrapped-lingerx.css";

import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  Copy01Icon,
  Download01Icon,
  LaptopIcon,
  RefreshIcon,
  Shield01Icon,
  SparklesIcon,
  VolumeHighIcon,
  VolumeMute01Icon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router";

import { Icon } from "@/components/ui/icon";
import { agentDisplayName } from "@/features/teamhub/starter-agent-text";
import { useTranslation } from "@/i18n/use-translation";
import { WrappedAudioEngine } from "./wrapped-audio";
import {
  WrappedExportError,
  downloadWallpaperPng,
  exportSummarySnapshot,
  renderWallpaperPngDataUrl,
} from "./wrapped-exporter";
import { shouldIgnoreWrappedKeyboardEvent } from "./wrapped-keyboard";
import {
  WRAPPED_STAGES,
  buildSampleWrappedSummary,
  deriveWallpaperShaderConfig,
  normalizeWrappedSummary,
  type WrappedPaletteId,
  type WrappedPeriod,
  type WrappedStageId,
} from "./wrapped-model";
import {
  LIVE_TELEMETRY_STALE_AFTER_MS,
  useWrappedLocalTelemetryQuery,
  useWrappedSummaryQuery,
} from "./wrapped-queries";
import type { FlutedRibbonRenderer } from "./wrapped-shaders";
import {
  Act1RhythmStage,
  Act2CrewStage,
  IntroStage,
  useArchetypeCopy,
} from "./wrapped-stages";
import {
  Act3LocalAutonomyStage,
  Act4WallpaperStage,
  Act5SummaryStage,
  DesktopPreviewModal,
  type WrappedTelemetryStatus,
} from "./wrapped-stages-finale";
import {
  parseWrappedStyleParam,
  readWrappedPrefs,
  targetWrappedBannerYear,
  writeWrappedPrefs,
  type WrappedStyleId,
} from "./wrapped-storage";
import { WrappedHorizonStory } from "./story/wrapped-horizon-story";
import { wrappedLingerxStoryMessages as sm } from "./story/wrapped-story.messages";
import { WrappedStyleSwitcher } from "./wrapped-style-switcher";
import { wrappedLingerxMessages as m } from "./wrapped.messages";

interface DesktopWrappedHost {
  readonly wrapped?: {
    setWallpaper(request: {
      readonly dataUrl: string;
      readonly filenameHint?: string;
    }): Promise<{
      readonly ok: boolean;
      readonly path?: string;
      readonly error?: string;
    }>;
  };
}

interface WindowWithWrappedHost extends Window {
  readonly lingerDesktop?: DesktopWrappedHost;
}

function getDesktopWrappedBridge(): DesktopWrappedHost["wrapped"] | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as WindowWithWrappedHost).lingerDesktop?.wrapped;
}

function hasInAppHistory(locationKey: string): boolean {
  const index = (window.history.state as { idx?: unknown } | null)?.idx;
  if (typeof index === "number") return index > 0;
  return locationKey !== "default";
}

function resolveBrowserTimeZone(): string | undefined {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz && tz.trim().length > 0 ? tz.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function WrappedLingerxPage() {
  const { tenantId = "" } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { language, t } = useTranslation();
  const archetypeCopy = useArchetypeCopy();

  const defaultYear = useMemo(() => targetWrappedBannerYear(), []);
  const tzOffsetMinutes = useMemo(() => new Date().getTimezoneOffset(), []);
  const timeZone = useMemo(() => resolveBrowserTimeZone(), []);

  const [period, setPeriod] = useState<WrappedPeriod>("year");
  const [selectedYear, setSelectedYear] = useState<number>(defaultYear);
  const [stageIndex, setStageIndex] = useState<number>(0);
  const [sampleMode, setSampleMode] = useState<boolean>(false);
  const [knownAvailableYears, setKnownAvailableYears] = useState<
    readonly number[]
  >([defaultYear]);

  const initialPrefs = useMemo(() => readWrappedPrefs(), []);
  const urlStyleParam = parseWrappedStyleParam(searchParams.get("style"));
  const [styleId, setStyleId] = useState<WrappedStyleId>(
    () => urlStyleParam ?? initialPrefs.style,
  );
  const [privacyBlur, setPrivacyBlur] = useState<boolean>(
    initialPrefs.privacyBlur,
  );
  const [muted, setMuted] = useState<boolean>(initialPrefs.muted);
  const [popoverOpen, setPopoverOpen] = useState<boolean>(false);

  const handleSelectStyle = useCallback(
    (next: WrappedStyleId) => {
      setStyleId(next);
      setPopoverOpen(false);
      setSearchParams(
        (prev) => {
          const updated = new URLSearchParams(prev);
          updated.set("style", next);
          return updated;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const [paletteOverride, setPaletteOverride] =
    useState<WrappedPaletteId | null>(null);
  const [wallpaperRevealed, setWallpaperRevealed] = useState<boolean>(false);
  const [telemetryStep, setTelemetryStep] = useState<number>(-1);
  const [orbPulseSeq, setOrbPulseSeq] = useState<number>(0);
  const [orbMorph, setOrbMorph] = useState<number>(0);

  const [desktopModalOpen, setDesktopModalOpen] = useState<boolean>(false);
  const [desktopPreviewUrl, setDesktopPreviewUrl] = useState<string | null>(
    null,
  );
  const [settingWallpaper, setSettingWallpaper] = useState<boolean>(false);
  const [copyingImage, setCopyingImage] = useState(false);
  const wallpaperInFlight = useRef(false);
  const copyInFlight = useRef(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const audioRef = useRef<WrappedAudioEngine | null>(null);
  const wallpaperRendererRef = useRef<FlutedRibbonRenderer | null>(null);
  const summaryRendererRef = useRef<FlutedRibbonRenderer | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setKnownAvailableYears([defaultYear]);
  }, [defaultYear, tenantId]);

  const summaryQuery = useWrappedSummaryQuery({
    tenantId,
    period,
    year: selectedYear,
    tz: timeZone,
    tzOffsetMinutes,
    enabled: !sampleMode,
  });

  useEffect(() => {
    const years = summaryQuery.data?.meta.availableYears;
    if (years && years.length > 0) {
      setKnownAvailableYears(years);
    }
  }, [summaryQuery.data]);

  const activeStage: WrappedStageId = WRAPPED_STAGES[stageIndex] ?? "intro";
  const localTelemetryActive = !sampleMode && activeStage === "local";
  const localTelemetryQuery = useWrappedLocalTelemetryQuery(
    tenantId,
    localTelemetryActive,
  );
  const [telemetryClockMs, setTelemetryClockMs] = useState<number>(() =>
    Date.now(),
  );
  const localTelemetryUpdatedAt = localTelemetryQuery.dataUpdatedAt;
  const hasLiveTelemetrySnapshot =
    localTelemetryActive &&
    !localTelemetryQuery.isError &&
    Boolean(
      localTelemetryQuery.data?.reachable &&
      localTelemetryQuery.data.daemonHealthy,
    ) &&
    localTelemetryUpdatedAt > 0;

  useEffect(() => {
    if (!hasLiveTelemetrySnapshot) return;
    const deadlineMs = localTelemetryUpdatedAt + LIVE_TELEMETRY_STALE_AFTER_MS;
    const now = Date.now();
    setTelemetryClockMs(now);
    const remainingMs = Math.max(0, deadlineMs - now);
    if (remainingMs === 0) return;

    let timerId: number | null = null;
    const scheduleDeadline = (delayMs: number) => {
      timerId = window.setTimeout(() => {
        const currentNow = Date.now();
        setTelemetryClockMs(currentNow);
        if (currentNow < deadlineMs) {
          scheduleDeadline(Math.max(1, deadlineMs - currentNow));
        }
      }, delayMs);
    };
    scheduleDeadline(remainingMs);
    return () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
    };
  }, [hasLiveTelemetrySnapshot, localTelemetryUpdatedAt]);

  const localTelemetryStatus: WrappedTelemetryStatus = (() => {
    if (!localTelemetryActive) return "hidden";
    if (localTelemetryQuery.isError) {
      return localTelemetryQuery.data ? "stale" : "offline";
    }
    if (!localTelemetryQuery.data?.reachable) return "hidden";
    if (!localTelemetryQuery.data.daemonHealthy) return "offline";
    const effectiveClockMs = Math.max(telemetryClockMs, Date.now());
    if (
      localTelemetryUpdatedAt > 0 &&
      effectiveClockMs - localTelemetryUpdatedAt >=
        LIVE_TELEMETRY_STALE_AFTER_MS
    ) {
      return "stale";
    }
    return "live";
  })();

  const isLiveReady = summaryQuery.isSuccess && Boolean(summaryQuery.data);
  const isReady = sampleMode || isLiveReady;

  const summary = useMemo(() => {
    if (sampleMode) {
      return buildSampleWrappedSummary(selectedYear, period);
    }
    if (summaryQuery.data) {
      return summaryQuery.data;
    }
    return normalizeWrappedSummary(undefined, selectedYear, period);
  }, [sampleMode, selectedYear, period, summaryQuery.data]);

  const availableYears = useMemo(() => {
    if (sampleMode) return summary.meta.availableYears;
    const base = summaryQuery.data?.meta.availableYears ?? knownAvailableYears;
    return base.includes(selectedYear)
      ? base
      : [...base, selectedYear].sort((a, b) => a - b);
  }, [
    knownAvailableYears,
    sampleMode,
    selectedYear,
    summary.meta.availableYears,
    summaryQuery.data,
  ]);

  const paletteId: WrappedPaletteId =
    paletteOverride ?? summary.fingerprint.recommendedPalette;
  const wallpaperShaderConfig = useMemo(
    () => deriveWallpaperShaderConfig(summary.fingerprint, paletteId),
    [paletteId, summary.fingerprint],
  );
  const desktopBridge = getDesktopWrappedBridge();

  // Initialize & dispose Web Audio engine strictly once on mount/unmount.
  useEffect(() => {
    const engine = new WrappedAudioEngine(initialPrefs.muted);
    audioRef.current = engine;
    return () => {
      engine.dispose();
      audioRef.current = null;
    };
  }, [initialPrefs.muted]);

  useEffect(() => {
    audioRef.current?.setMuted(muted);
    writeWrappedPrefs({ privacyBlur, muted, style: styleId });
  }, [privacyBlur, muted, styleId]);

  useEffect(() => {
    audioRef.current?.setStage(activeStage);
  }, [activeStage]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const showToast = useCallback((message: string, durationMs = 2800) => {
    setToastMessage(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage(null);
    }, durationMs);
  }, []);

  const handleClose = useCallback(() => {
    if (hasInAppHistory(location.key)) {
      void navigate(-1);
      return;
    }
    if (tenantId) {
      void navigate(`/t/${encodeURIComponent(tenantId)}/rooms`, {
        replace: true,
      });
      return;
    }
    void navigate("/", { replace: true });
  }, [location.key, navigate, tenantId]);

  const handleOpenRoom = useCallback(
    (roomId: string) => {
      if (!tenantId || !roomId) return;
      void navigate(
        `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}`,
      );
    },
    [navigate, tenantId],
  );

  const goToStage = useCallback(
    (nextIndex: number) => {
      const clamped = Math.max(
        0,
        Math.min(WRAPPED_STAGES.length - 1, nextIndex),
      );
      // Gate navigation into Acts 1-5 strictly on verified ready data or Sample Preview.
      if (clamped > 0 && !isReady) return;
      setPopoverOpen(false);
      if (clamped === stageIndex) return;
      if (stageIndex === 0 && clamped > 0) {
        audioRef.current?.playEnter();
      } else {
        audioRef.current?.playStep(clamped > stageIndex ? 1 : -1);
      }
      setStageIndex(clamped);
    },
    [isReady, stageIndex],
  );

  // Act 4 Orb synthesis ceremony -> smooth wallpaper reveal.
  useEffect(() => {
    if (activeStage !== "wallpaper" || !isReady) {
      return;
    }
    if (wallpaperRevealed) return;

    const reduceMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduceMotion) {
      setTelemetryStep(6);
      setOrbMorph(1);
      setWallpaperRevealed(true);
      return;
    }

    setTelemetryStep(-1);
    setOrbMorph(0);
    const timers: number[] = [];
    for (let i = 0; i < 6; i++) {
      timers.push(
        window.setTimeout(
          () => {
            setTelemetryStep(i);
            setOrbPulseSeq((seq) => seq + 1);
            audioRef.current?.playOrbPulse(i);
          },
          280 + i * 340,
        ),
      );
    }
    timers.push(
      window.setTimeout(() => {
        setOrbMorph(1);
        audioRef.current?.playReveal();
      }, 2450),
    );
    timers.push(
      window.setTimeout(() => {
        setWallpaperRevealed(true);
      }, 2850),
    );

    return () => {
      timers.forEach((id) => window.clearTimeout(id));
    };
  }, [activeStage, isReady, wallpaperRevealed]);

  // Reset synthesis reveal whenever re-entering intro or switching period/sample.
  const handleReplay = useCallback(() => {
    setWallpaperRevealed(false);
    setOrbMorph(0);
    setTelemetryStep(-1);
    goToStage(0);
  }, [goToStage]);

  const handleSkipOrb = useCallback(() => {
    if (!isReady || wallpaperRevealed) return;
    setTelemetryStep(6);
    setOrbMorph(1);
    setWallpaperRevealed(true);
    audioRef.current?.playReveal();
  }, [isReady, wallpaperRevealed]);

  // Global keyboard shortcuts for Style 1 Theater: Enter, Space, ←, →, 1-5, Esc, M, P
  useEffect(() => {
    if (styleId !== "theater") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        shouldIgnoreWrappedKeyboardEvent(event, {
          ignoreInteractiveControls: event.key !== "Escape",
        })
      ) {
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        if (desktopModalOpen) {
          setDesktopModalOpen(false);
        } else if (popoverOpen) {
          setPopoverOpen(false);
        } else {
          handleClose();
        }
        return;
      }

      if (desktopModalOpen) return;

      if (event.key === "ArrowRight" || event.key === " ") {
        event.preventDefault();
        if (!isReady) return;
        if (activeStage === "wallpaper" && !wallpaperRevealed) {
          handleSkipOrb();
        } else if (stageIndex < WRAPPED_STAGES.length - 1) {
          goToStage(stageIndex + 1);
        }
        return;
      }

      if (event.key === "Enter") {
        event.preventDefault();
        if (!isReady) return;
        if (activeStage === "wallpaper" && !wallpaperRevealed) {
          handleSkipOrb();
        } else if (stageIndex < WRAPPED_STAGES.length - 1) {
          goToStage(stageIndex + 1);
        }
        return;
      }

      if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (stageIndex > 0) {
          goToStage(stageIndex - 1);
        }
        return;
      }

      if (event.key >= "1" && event.key <= "5") {
        event.preventDefault();
        if (!isReady) return;
        goToStage(Number(event.key));
        return;
      }

      if (event.key === "m" || event.key === "M") {
        event.preventDefault();
        setMuted((prev) => !prev);
        return;
      }

      if (event.key === "p" || event.key === "P") {
        event.preventDefault();
        setPrivacyBlur((prev) => !prev);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeStage,
    desktopModalOpen,
    goToStage,
    handleClose,
    handleSkipOrb,
    isReady,
    popoverOpen,
    stageIndex,
    styleId,
    wallpaperRevealed,
  ]);

  const formatExportError = useCallback(
    (err: unknown): string => {
      if (err instanceof WrappedExportError) {
        switch (err.code) {
          case "canvas_2d_unavailable":
            return t(m.exportErrorCanvasUnavailable);
          case "png_encode_failed":
            return t(m.exportErrorEncodeFailed);
        }
      }
      if (err instanceof Error && err.message.trim().length > 0) {
        return err.message;
      }
      return t(m.unknownError);
    },
    [t],
  );

  const handleSaveWallpaper = useCallback(() => {
    if (!isReady) return;
    audioRef.current?.playShutter();
    try {
      downloadWallpaperPng(wallpaperShaderConfig, summary.meta.year, paletteId);
      showToast(t(m.toastWallpaperDownloaded));
    } catch (err) {
      showToast(
        t(m.toastExportFailed, {
          error: formatExportError(err),
        }),
        4200,
      );
    }
  }, [
    formatExportError,
    isReady,
    paletteId,
    showToast,
    summary.meta.year,
    t,
    wallpaperShaderConfig,
  ]);

  const handleSetDesktopWallpaper = useCallback(async () => {
    if (!isReady || !desktopBridge || wallpaperInFlight.current) return;
    wallpaperInFlight.current = true;
    setSettingWallpaper(true);
    try {
      audioRef.current?.playShutter();
      const dataUrl = renderWallpaperPngDataUrl(
        wallpaperShaderConfig,
        2560,
        1440,
      );
      const res = await desktopBridge.setWallpaper({
        dataUrl,
        filenameHint: `lingerx-wrapped-${summary.meta.year}-${paletteId}`,
      });
      if (res.ok) {
        showToast(t(m.toastWallpaperApplied));
      } else if (res.path) {
        showToast(
          t(m.toastWallpaperSavedOnly, {
            error: res.error?.trim() || t(m.unknownError),
            path: res.path,
          }),
          5500,
        );
      } else {
        showToast(
          t(m.toastWallpaperFailed, {
            error: res.error?.trim() || t(m.unknownError),
          }),
          4200,
        );
      }
    } catch (err) {
      showToast(
        t(m.toastWallpaperFailed, {
          error: formatExportError(err),
        }),
        4200,
      );
    } finally {
      wallpaperInFlight.current = false;
      setSettingWallpaper(false);
    }
  }, [
    desktopBridge,
    formatExportError,
    isReady,
    paletteId,
    showToast,
    summary.meta.year,
    t,
    wallpaperShaderConfig,
  ]);

  const handleOpenDesktopPreview = useCallback(() => {
    if (!isReady) return;
    try {
      setDesktopPreviewUrl(
        renderWallpaperPngDataUrl(wallpaperShaderConfig, 1600, 1000),
      );
      setDesktopModalOpen(true);
    } catch (err) {
      showToast(
        t(m.toastExportFailed, {
          error: formatExportError(err),
        }),
        4200,
      );
    }
  }, [formatExportError, isReady, showToast, t, wallpaperShaderConfig]);

  const handleSelectPalette = useCallback(
    (next: WrappedPaletteId) => {
      setPaletteOverride(next);
      audioRef.current?.playTick(680);
      if (desktopModalOpen && isReady) {
        const nextConfig = deriveWallpaperShaderConfig(
          summary.fingerprint,
          next,
        );
        try {
          setDesktopPreviewUrl(
            renderWallpaperPngDataUrl(nextConfig, 1600, 1000),
          );
        } catch {
          // Keep existing preview if offscreen render is unavailable.
        }
      }
    },
    [desktopModalOpen, isReady, summary.fingerprint],
  );

  const handleCopySummaryImage = useCallback(async () => {
    if (!isReady || copyInFlight.current) return;
    copyInFlight.current = true;
    setCopyingImage(true);
    try {
      audioRef.current?.playShutter();
      const arch = archetypeCopy(summary.crew.archetype.id);
      const weekdayNames = [
        t(m.weekdaySun),
        t(m.weekdayMon),
        t(m.weekdayTue),
        t(m.weekdayWed),
        t(m.weekdayThu),
        t(m.weekdayFri),
        t(m.weekdaySat),
      ];
      const outcome = await exportSummarySnapshot({
        summary,
        privacy: privacyBlur,
        isSamplePreview: sampleMode,
        shaderCanvas: summaryRendererRef.current?.canvas ?? null,
        labels: {
          wrappedWord: t(m.act5MedallionWrapped),
          periodPill30d: t(m.act5PeriodPill30d),
          samplePreviewWatermark: t(m.samplePill),
          installedEyebrow: t(m.act1InstalledEyebrow),
          installedUnknown: t(m.act1InstalledUnknown),
          messagesLabel: t(m.act1MessagesAwakened),
          automationsLabel: t(m.act5AutomationsShort),
          collaborationsLabel: t(m.act2CollaborationsLabel),
          peakHourLabel: t(m.act1PeakHourLabel),
          peakDayLabel: t(m.act1PeakWeekdayLabel),
          topAgentEyebrow: t(m.act5TopAgentShort),
          topAgentName: summary.crew.topAgents[0]
            ? agentDisplayName(summary.crew.topAgents[0].name, t)
            : undefined,
          topRoomShort: t(m.act5TopRoomShort),
          topRoomTitle: summary.crew.highlightRoom
            ? agentDisplayName(summary.crew.highlightRoom.title, t)
            : undefined,
          activeDaysLabel: t(m.act5ActiveDaysShort),
          localPurityLabel: t(m.act5LocalPurityShort),
          streakLabel: t(m.act5StreakShort),
          streakUnit: t(m.act2StreakUnit),
          dailyPaceLabel: t(m.act5DailyPaceShort),
          nightWatchLabel: t(m.act5AfterHoursShort),
          archetypeEyebrow: t(m.act2ArchetypeEyebrow),
          archetypeTitle: arch.title,
          archetypeDesc: arch.desc,
          peakWeekdayText:
            weekdayNames[summary.rhythm.peakWeekday] ?? weekdayNames[0]!,
          redactedAgent: t(m.redactedAgent),
          redactedRoom: t(m.redactedRoom),
          redactedDate: "•••• ••",
          locale: language,
        },
      });
      showToast(
        outcome === "copied"
          ? t(m.toastImageCopied)
          : t(m.toastImageDownloaded),
      );
    } catch (err) {
      showToast(
        t(m.toastExportFailed, {
          error: formatExportError(err),
        }),
        4200,
      );
    } finally {
      copyInFlight.current = false;
      setCopyingImage(false);
    }
  }, [
    archetypeCopy,
    formatExportError,
    isReady,
    language,
    privacyBlur,
    sampleMode,
    showToast,
    summary,
    t,
  ]);

  const chapterLabel = (() => {
    switch (activeStage) {
      case "intro":
        return t(m.chapterIntro);
      case "rhythm":
        return t(m.chapterRhythm);
      case "crew":
        return t(m.chapterCrew);
      case "local":
        return t(m.chapterLocal);
      case "wallpaper":
        return t(m.chapterWallpaper);
      case "summary":
        return t(m.chapterSummary);
    }
  })();

  const hasBottomBar = stageIndex > 0;
  const stageBlockedByLiveState = stageIndex > 0 && !isReady;

  if (styleId === "horizon") {
    return (
      <WrappedHorizonStory
        availableYears={availableYears}
        hasError={summaryQuery.isError}
        isLoading={summaryQuery.isPending}
        onClose={handleClose}
        onEnableSample={() => setSampleMode(true)}
        onExitSample={() => setSampleMode(false)}
        onRetry={() => void summaryQuery.refetch()}
        onSelectPeriod={(p) => {
          setPeriod(p);
          setWallpaperRevealed(false);
        }}
        onSelectStyle={handleSelectStyle}
        onSelectYear={(y) => {
          setSelectedYear(y);
          setWallpaperRevealed(false);
        }}
        onTogglePrivacy={() => setPrivacyBlur((prev) => !prev)}
        period={period}
        privacy={privacyBlur}
        sampleMode={sampleMode}
        styleId={styleId}
        summary={summary}
        year={selectedYear}
      />
    );
  }

  return (
    <div
      className={`lxw-root ${hasBottomBar ? "has-bar" : ""} ${privacyBlur ? "is-privacy" : ""} ${sampleMode ? "has-sample-strip" : ""}`}
      data-stage={activeStage}
      data-style="theater"
      data-testid="wrapped-lingerx-page"
    >
      {/* Dedicated non-overlapping top strip when Sample Preview Mode is active */}
      {sampleMode ? (
        <div
          className="lxw-sample-strip"
          data-testid="wrapped-sample-strip"
          role="status"
        >
          <div className="lxw-sample-pill" data-testid="wrapped-sample-pill">
            <Icon icon={SparklesIcon} size={12} />
            <span>{t(m.samplePill)}</span>
            <button
              className="lxw-sample-exit-btn"
              data-testid="wrapped-sample-exit-btn"
              onClick={() => setSampleMode(false)}
              type="button"
            >
              {t(m.exitSample)}
            </button>
          </div>
        </div>
      ) : null}

      {/* Full-Bleed Stage Viewport */}
      <div className="lxw-stage-viewport">
        <IntroStage
          active={activeStage === "intro"}
          availableYears={availableYears}
          hasError={summaryQuery.isError}
          isLoading={summaryQuery.isPending}
          isSparse={summary.meta.isSparse}
          onEnableSample={() => setSampleMode(true)}
          onRetry={() => void summaryQuery.refetch()}
          onSelectPeriod={(p) => {
            setPeriod(p);
            setWallpaperRevealed(false);
          }}
          onSelectStyle={handleSelectStyle}
          onSelectYear={(y) => {
            setSelectedYear(y);
            setWallpaperRevealed(false);
          }}
          onStart={() => goToStage(1)}
          period={period}
          sampleMode={sampleMode}
          styleId={styleId}
          year={selectedYear}
        />

        {stageBlockedByLiveState ? (
          <div
            className="lxw-stage-guard-overlay"
            data-testid={
              summaryQuery.isError
                ? "wrapped-stage-error"
                : "wrapped-stage-loading"
            }
            role={summaryQuery.isError ? "alert" : "status"}
          >
            {summaryQuery.isError ? (
              <div className="lxw-sparse-card">
                <span>{t(m.loadFailedTitle)}</span>
                <div className="lxw-sparse-actions">
                  <button
                    className="lxw-sparse-btn"
                    data-testid="wrapped-retry-btn"
                    onClick={() => void summaryQuery.refetch()}
                    type="button"
                  >
                    {t(m.loadFailedRetry)}
                  </button>
                  <button
                    className="lxw-sparse-btn is-accent"
                    data-testid="wrapped-enable-sample-cta"
                    onClick={() => setSampleMode(true)}
                    type="button"
                  >
                    {t(m.sparseSwitchToSample)}
                  </button>
                </div>
              </div>
            ) : (
              <div className="lxw-sparse-card">
                <span>{t(m.loadingSummary)}</span>
              </div>
            )}
          </div>
        ) : (
          <>
            <Act1RhythmStage
              active={activeStage === "rhythm"}
              onHoverTick={() => audioRef.current?.playTick(740)}
              privacy={privacyBlur}
              summary={summary}
            />

            <Act2CrewStage
              active={activeStage === "crew"}
              onHoverTick={() => audioRef.current?.playTick(680)}
              onOpenRoom={handleOpenRoom}
              privacy={privacyBlur}
              summary={summary}
            />

            <Act3LocalAutonomyStage
              active={activeStage === "local"}
              localTelemetry={
                sampleMode ? null : (localTelemetryQuery.data ?? null)
              }
              privacy={privacyBlur}
              summary={summary}
              telemetryStatus={localTelemetryStatus}
            />

            <Act4WallpaperStage
              active={activeStage === "wallpaper"}
              onSelectPalette={handleSelectPalette}
              onSkipOrb={handleSkipOrb}
              onWallpaperRendererReady={(r) => {
                wallpaperRendererRef.current = r;
              }}
              orbMorph={orbMorph}
              orbPulseSeq={orbPulseSeq}
              paletteId={paletteId}
              privacy={privacyBlur}
              revealed={wallpaperRevealed}
              summary={summary}
              telemetryStep={telemetryStep}
            />

            <Act5SummaryStage
              active={activeStage === "summary"}
              onSummaryRendererReady={(r) => {
                summaryRendererRef.current = r;
              }}
              privacy={privacyBlur}
              summary={summary}
            />
          </>
        )}

        {/* Privacy & Display Popover */}
        {popoverOpen ? (
          <div
            aria-label={t(m.popoverTitle)}
            className={`lxw-privacy-popover is-open absolute! overflow-y-auto ${hasBottomBar ? "bottom-2! max-h-[calc(100%-1rem)]" : "max-h-[calc(100%-5rem)]"}`}
            data-testid="wrapped-privacy-popover"
            role="dialog"
          >
            <div className="lxw-popover-head">
              <Icon icon={Shield01Icon} size={15} />
              <span>{t(m.popoverTitle)}</span>
            </div>
            <p className="lxw-popover-desc">{t(m.popoverDesc)}</p>

            <div className="lxw-popover-row">
              <div>
                <div className="lxw-popover-row-title">
                  {t(m.popoverPrivacyLabel)}
                </div>
                <div className="lxw-popover-row-sub">
                  {t(m.popoverPrivacySub)}
                </div>
              </div>
              <button
                aria-checked={privacyBlur}
                aria-label={t(m.popoverPrivacyLabel)}
                className="lxw-switch-pill"
                data-testid="wrapped-toggle-privacy"
                data-voice-risk="never"
                onClick={() => setPrivacyBlur((prev) => !prev)}
                role="switch"
                type="button"
              />
            </div>

            <div className="lxw-popover-row">
              <div>
                <div className="lxw-popover-row-title">
                  {t(m.popoverSampleLabel)}
                </div>
                <div className="lxw-popover-row-sub">
                  {t(m.popoverSampleSub)}
                </div>
              </div>
              <button
                aria-checked={sampleMode}
                aria-label={t(m.popoverSampleLabel)}
                className="lxw-switch-pill"
                data-testid="wrapped-toggle-sample"
                onClick={() => setSampleMode((prev) => !prev)}
                role="switch"
                type="button"
              />
            </div>

            <div className="lxw-popover-row">
              <div>
                <div className="lxw-popover-row-title">
                  {t(sm.popoverStyleLabel)}
                </div>
                <div className="lxw-popover-row-sub">
                  {t(sm.popoverStyleSub)}
                </div>
              </div>
              <div className="lxw-lang-segmented">
                <button
                  aria-pressed={true}
                  className="lxw-lang-opt is-active"
                  data-testid="wrapped-popover-style-theater"
                  onClick={() => handleSelectStyle("theater")}
                  type="button"
                >
                  {t(sm.styleTheaterShort)}
                </button>
                <button
                  aria-pressed={false}
                  className="lxw-lang-opt"
                  data-testid="wrapped-popover-style-horizon"
                  onClick={() => handleSelectStyle("horizon")}
                  type="button"
                >
                  {t(sm.styleHorizonShort)}
                </button>
              </div>
            </div>

            <div className="lxw-popover-row">
              <div className="lxw-popover-row-title">
                {t(m.popoverPeriodLabel)}
              </div>
              <div className="lxw-lang-segmented">
                <button
                  aria-pressed={period === "year"}
                  className={`lxw-lang-opt ${period === "year" ? "is-active" : ""}`}
                  data-testid="wrapped-popover-period-year"
                  onClick={() => {
                    setPeriod("year");
                    setWallpaperRevealed(false);
                  }}
                  type="button"
                >
                  {t(m.periodFullYear, { year: String(selectedYear) })}
                </button>
                <button
                  aria-pressed={period === "30d"}
                  className={`lxw-lang-opt ${period === "30d" ? "is-active" : ""}`}
                  data-testid="wrapped-popover-period-30d"
                  onClick={() => {
                    setPeriod("30d");
                    setWallpaperRevealed(false);
                  }}
                  type="button"
                >
                  {t(m.periodLast30Days)}
                </button>
              </div>
            </div>

            <div className="lxw-popover-shortcuts">{t(m.popoverShortcuts)}</div>
          </div>
        ) : null}
      </div>

      {/* Bottom 5-Act Theatrical Control Bar */}
      {hasBottomBar ? (
        <footer className="lxw-bottom-bar" data-testid="wrapped-bottom-bar">
          <div className="lxw-bar-left">
            <button
              aria-label={t(m.navBack)}
              className="lxw-bar-back-btn size-10! shrink-0"
              data-testid="wrapped-nav-back"
              onClick={() => goToStage(stageIndex - 1)}
              type="button"
            >
              <Icon icon={ArrowLeft01Icon} size={14} />
            </button>
            <span className="lxw-chapter-label">{chapterLabel}</span>
            <div
              className="lxw-theater-bar-switcher lxw-hide-sm"
              data-testid="wrapped-theater-top-switcher"
            >
              <WrappedStyleSwitcher
                compact
                onChange={handleSelectStyle}
                tone="dark"
                value={styleId}
              />
            </div>
          </div>

          {/* 5-segment morphing progress pills */}
          <nav
            aria-label={t(m.navActsAria)}
            className="lxw-page-pills gap-0!"
            data-testid="wrapped-progress-pills"
          >
            {WRAPPED_STAGES.slice(1).map((stage, idx) => {
              const targetIdx = idx + 1;
              const isCurrent = stageIndex === targetIdx;
              const isVisited = stageIndex > targetIdx;
              return (
                <button
                  aria-current={isCurrent ? "step" : undefined}
                  aria-label={t(m.navActItemAria, {
                    number: String(targetIdx),
                  })}
                  className="grid h-11 w-9 place-items-center disabled:opacity-40"
                  data-testid={`wrapped-pill-${targetIdx}`}
                  disabled={!isReady}
                  key={stage}
                  onClick={() => goToStage(targetIdx)}
                  type="button"
                >
                  <span
                    aria-hidden="true"
                    className={`lxw-page-pill is-${stage} ${isCurrent ? "is-active" : ""} ${isVisited ? "is-visited" : ""}`}
                  />
                </button>
              );
            })}
          </nav>

          {/* Contextual Act Actions */}
          <div className="lxw-bar-right">
            {activeStage === "wallpaper" && wallpaperRevealed ? (
              <>
                {desktopBridge ? (
                  <button
                    className="lxw-ctrl-btn is-primary"
                    data-testid="wrapped-set-wallpaper"
                    data-voice-risk="never"
                    disabled={!isReady || settingWallpaper}
                    onClick={() => void handleSetDesktopWallpaper()}
                    type="button"
                  >
                    <Icon icon={LaptopIcon} size={14} />
                    <span>
                      {settingWallpaper
                        ? t(m.btnSettingWallpaper)
                        : t(m.btnSetWallpaper)}
                    </span>
                  </button>
                ) : (
                  <button
                    className="lxw-ctrl-btn"
                    data-testid="wrapped-preview-desktop"
                    disabled={!isReady}
                    onClick={handleOpenDesktopPreview}
                    type="button"
                  >
                    <Icon icon={LaptopIcon} size={14} />
                    <span className="lxw-hide-sm">
                      {t(m.btnPreviewDesktop)}
                    </span>
                  </button>
                )}
                <button
                  className="lxw-ctrl-btn"
                  data-testid="wrapped-save-wallpaper"
                  data-voice-risk="never"
                  disabled={!isReady}
                  onClick={handleSaveWallpaper}
                  type="button"
                >
                  <Icon icon={Download01Icon} size={14} />
                  <span className="lxw-hide-sm">{t(m.btnSaveWallpaper)}</span>
                </button>
                <button
                  className="lxw-ctrl-btn is-primary"
                  data-testid="wrapped-nav-continue"
                  disabled={!isReady}
                  onClick={() => goToStage(stageIndex + 1)}
                  type="button"
                >
                  <span>{t(m.navContinue)}</span>
                  <Icon icon={ArrowRight01Icon} size={14} />
                </button>
              </>
            ) : activeStage === "summary" ? (
              <>
                <button
                  className="lxw-ctrl-btn is-primary"
                  data-testid="wrapped-copy-image"
                  data-voice-risk="never"
                  disabled={!isReady || copyingImage}
                  onClick={() => void handleCopySummaryImage()}
                  type="button"
                >
                  <Icon icon={Copy01Icon} size={14} />
                  <span>{t(m.btnCopyImage)}</span>
                </button>
                <button
                  className="lxw-ctrl-btn"
                  data-testid="wrapped-replay"
                  onClick={handleReplay}
                  type="button"
                >
                  <Icon icon={RefreshIcon} size={14} />
                  <span className="lxw-hide-sm">{t(m.navReplay)}</span>
                </button>
              </>
            ) : (
              <button
                className="lxw-ctrl-btn is-primary"
                data-testid="wrapped-nav-continue"
                disabled={!isReady}
                onClick={() =>
                  activeStage === "wallpaper" && !wallpaperRevealed
                    ? handleSkipOrb()
                    : goToStage(stageIndex + 1)
                }
                type="button"
              >
                <span>{t(m.navContinue)}</span>
                <Icon icon={ArrowRight01Icon} size={14} />
              </button>
            )}
          </div>
        </footer>
      ) : null}

      {/* Persistent bottom-right Utility Dock: Privacy + Mute + Close */}
      <div className="lxw-utility-dock">
        <button
          aria-expanded={popoverOpen}
          aria-label={t(m.privacyAria)}
          className={`lxw-icon-btn ${privacyBlur || sampleMode ? "is-active" : ""}`}
          data-testid="wrapped-privacy-btn"
          onClick={() => setPopoverOpen((open) => !open)}
          type="button"
        >
          <Icon icon={Shield01Icon} size={15} />
        </button>
        <button
          aria-label={t(m.muteAria)}
          aria-pressed={muted}
          className="lxw-icon-btn"
          data-testid="wrapped-mute-btn"
          onClick={() => setMuted((prev) => !prev)}
          type="button"
        >
          <Icon icon={muted ? VolumeMute01Icon : VolumeHighIcon} size={15} />
        </button>
        <button
          aria-label={t(m.closeAria)}
          className="lxw-icon-btn"
          data-testid="wrapped-close-btn"
          data-voice-close
          onClick={handleClose}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={15} />
        </button>
      </div>

      {/* Web Desktop Wallpaper Preview Modal */}
      <DesktopPreviewModal
        onClose={() => setDesktopModalOpen(false)}
        onSave={handleSaveWallpaper}
        onSelectPalette={handleSelectPalette}
        open={desktopModalOpen}
        paletteId={paletteId}
        previewDataUrl={desktopPreviewUrl}
      />

      {/* Toast Notification */}
      {toastMessage ? (
        <div
          className="lxw-toast is-shown"
          data-testid="wrapped-toast"
          role="status"
        >
          {toastMessage}
        </div>
      ) : null}
    </div>
  );
}
