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
import { useNavigate, useParams } from "react-router";

import { Icon } from "@/components/ui/icon";
import { useTranslation } from "@/i18n/use-translation";
import { WrappedAudioEngine } from "./wrapped-audio";
import {
  downloadWallpaperPng,
  exportSummarySnapshot,
  renderWallpaperPngDataUrl,
} from "./wrapped-exporter";
import {
  WRAPPED_STAGES,
  buildSampleWrappedSummary,
  normalizeWrappedSummary,
  type WrappedPaletteId,
  type WrappedPeriod,
  type WrappedStageId,
} from "./wrapped-model";
import {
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
} from "./wrapped-stages-finale";
import {
  readWrappedPrefs,
  targetWrappedBannerYear,
  writeWrappedPrefs,
} from "./wrapped-storage";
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

export function WrappedLingerxPage() {
  const { tenantId = "" } = useParams();
  const navigate = useNavigate();
  const { language, t } = useTranslation();
  const archetypeCopy = useArchetypeCopy();

  const defaultYear = useMemo(() => targetWrappedBannerYear(), []);
  const tzOffsetMinutes = useMemo(() => new Date().getTimezoneOffset(), []);

  const [period, setPeriod] = useState<WrappedPeriod>("year");
  const [selectedYear, setSelectedYear] = useState<number>(defaultYear);
  const [stageIndex, setStageIndex] = useState<number>(0);
  const [sampleMode, setSampleMode] = useState<boolean>(false);

  const initialPrefs = useMemo(() => readWrappedPrefs(), []);
  const [privacyBlur, setPrivacyBlur] = useState<boolean>(
    initialPrefs.privacyBlur,
  );
  const [muted, setMuted] = useState<boolean>(initialPrefs.muted);
  const [popoverOpen, setPopoverOpen] = useState<boolean>(false);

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
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const audioRef = useRef<WrappedAudioEngine | null>(null);
  const wallpaperRendererRef = useRef<FlutedRibbonRenderer | null>(null);
  const summaryRendererRef = useRef<FlutedRibbonRenderer | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const summaryQuery = useWrappedSummaryQuery({
    tenantId,
    period,
    year: selectedYear,
    tzOffsetMinutes,
    enabled: !sampleMode,
  });

  const localTelemetryQuery = useWrappedLocalTelemetryQuery(
    tenantId,
    !sampleMode,
  );

  const summary = useMemo(() => {
    if (sampleMode) {
      return buildSampleWrappedSummary(selectedYear, period);
    }
    if (summaryQuery.data) {
      return summaryQuery.data;
    }
    return normalizeWrappedSummary(undefined, selectedYear, period);
  }, [sampleMode, selectedYear, period, summaryQuery.data]);

  const activeStage: WrappedStageId = WRAPPED_STAGES[stageIndex] ?? "intro";
  const paletteId: WrappedPaletteId =
    paletteOverride ?? summary.fingerprint.recommendedPalette;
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
    writeWrappedPrefs({ privacyBlur, muted });
  }, [privacyBlur, muted]);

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

  const showToast = useCallback((message: string) => {
    setToastMessage(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage(null);
    }, 2800);
  }, []);

  const handleClose = useCallback(() => {
    if (window.history.length > 1) {
      void navigate(-1);
    } else if (tenantId) {
      void navigate(`/t/${encodeURIComponent(tenantId)}`);
    } else {
      void navigate("/");
    }
  }, [navigate, tenantId]);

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
      setPopoverOpen(false);
      if (clamped === stageIndex) return;
      if (stageIndex === 0 && clamped > 0) {
        audioRef.current?.playEnter();
      } else {
        audioRef.current?.playStep(clamped > stageIndex ? 1 : -1);
      }
      setStageIndex(clamped);
    },
    [stageIndex],
  );

  // Act 4 Orb synthesis ceremony -> smooth wallpaper reveal.
  useEffect(() => {
    if (activeStage !== "wallpaper") {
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
  }, [activeStage, wallpaperRevealed]);

  // Reset synthesis reveal whenever re-entering intro or switching period/sample.
  const handleReplay = useCallback(() => {
    setWallpaperRevealed(false);
    setOrbMorph(0);
    setTelemetryStep(-1);
    goToStage(0);
  }, [goToStage]);

  const handleSkipOrb = useCallback(() => {
    if (wallpaperRevealed) return;
    setTelemetryStep(6);
    setOrbMorph(1);
    setWallpaperRevealed(true);
    audioRef.current?.playReveal();
  }, [wallpaperRevealed]);

  // Global keyboard shortcuts: Enter, Space, ←, →, 1-5, Esc, M, P
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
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
        if (activeStage === "wallpaper" && !wallpaperRevealed) {
          handleSkipOrb();
        } else if (stageIndex < WRAPPED_STAGES.length - 1) {
          goToStage(stageIndex + 1);
        }
        return;
      }

      if (event.key === "Enter") {
        if (target?.tagName === "BUTTON") return;
        event.preventDefault();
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
    popoverOpen,
    stageIndex,
    wallpaperRevealed,
  ]);

  const handleSaveWallpaper = useCallback(() => {
    const renderer = wallpaperRendererRef.current;
    if (!renderer) return;
    audioRef.current?.playShutter();
    downloadWallpaperPng(renderer, summary.meta.year, paletteId);
    showToast(t(m.toastWallpaperDownloaded));
  }, [paletteId, showToast, summary.meta.year, t]);

  const handleSetDesktopWallpaper = useCallback(async () => {
    const renderer = wallpaperRendererRef.current;
    if (!renderer || !desktopBridge || settingWallpaper) return;
    setSettingWallpaper(true);
    audioRef.current?.playShutter();
    try {
      const dataUrl = renderWallpaperPngDataUrl(renderer, 2560, 1440);
      const res = await desktopBridge.setWallpaper({
        dataUrl,
        filenameHint: `lingerx-wrapped-${summary.meta.year}-${paletteId}`,
      });
      if (res.ok) {
        showToast(t(m.toastWallpaperApplied));
      } else if (res.path) {
        showToast(t(m.toastWallpaperSavedOnly, { path: res.path }));
      } else {
        showToast(
          t(m.toastWallpaperFailed, { error: res.error ?? "Unknown error" }),
        );
      }
    } catch (err) {
      showToast(
        t(m.toastWallpaperFailed, {
          error: err instanceof Error ? err.message : "Unknown error",
        }),
      );
    } finally {
      setSettingWallpaper(false);
    }
  }, [
    desktopBridge,
    paletteId,
    settingWallpaper,
    showToast,
    summary.meta.year,
    t,
  ]);

  const handleOpenDesktopPreview = useCallback(() => {
    const renderer = wallpaperRendererRef.current;
    if (renderer) {
      setDesktopPreviewUrl(renderWallpaperPngDataUrl(renderer, 1600, 1000));
    }
    setDesktopModalOpen(true);
  }, []);

  const handleSelectPalette = useCallback(
    (next: WrappedPaletteId) => {
      setPaletteOverride(next);
      audioRef.current?.playTick(680);
      if (desktopModalOpen && wallpaperRendererRef.current) {
        const cfg = wallpaperRendererRef.current;
        window.setTimeout(() => {
          setDesktopPreviewUrl(renderWallpaperPngDataUrl(cfg, 1600, 1000));
        }, 60);
      }
    },
    [desktopModalOpen],
  );

  const handleCopySummaryImage = useCallback(async () => {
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
      shaderCanvas: summaryRendererRef.current?.canvas ?? null,
      labels: {
        wrappedWord: t(m.act5MedallionWrapped),
        installedEyebrow: t(m.act1InstalledEyebrow),
        messagesLabel: t(m.act1MessagesAwakened),
        automationsLabel: t(m.act5AutomationsShort),
        collaborationsLabel: t(m.act2CollaborationsLabel),
        peakHourLabel: t(m.act1PeakHourLabel),
        peakDayLabel: t(m.act1PeakWeekdayLabel),
        topAgentEyebrow: t(m.act5TopAgentShort),
        activeDaysLabel: t(m.act5ActiveDaysShort),
        localPurityLabel: t(m.act5LocalPurityShort),
        dailyPaceLabel: t(m.act5DailyPaceShort),
        nightWatchLabel: t(m.act5AfterHoursShort),
        archetypeEyebrow: t(m.act2ArchetypeEyebrow),
        archetypeTitle: arch.title,
        archetypeDesc: arch.desc,
        peakWeekdayText:
          weekdayNames[summary.rhythm.peakWeekday] ?? weekdayNames[0]!,
        redactedAgent: t(m.redactedAgent),
        redactedDate: "•••• ••",
        locale: language,
      },
    });
    showToast(
      outcome === "copied" ? t(m.toastImageCopied) : t(m.toastImageDownloaded),
    );
  }, [archetypeCopy, language, privacyBlur, showToast, summary, t]);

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

  return (
    <div
      className={`lxw-root ${hasBottomBar ? "has-bar" : ""} ${privacyBlur ? "is-privacy" : ""}`}
      data-stage={activeStage}
      data-testid="wrapped-lingerx-page"
    >
      {/* Unobtrusive Sample Preview indicator pill when Sample Mode is active */}
      {sampleMode ? (
        <div className="lxw-sample-pill" data-testid="wrapped-sample-pill">
          <Icon icon={SparklesIcon} size={12} />
          <span>{t(m.samplePill)}</span>
          <button
            className="lxw-sample-exit-btn"
            onClick={() => setSampleMode(false)}
            type="button"
          >
            {t(m.exitSample)}
          </button>
        </div>
      ) : null}

      {/* Full-Bleed Stage Viewport */}
      <div className="lxw-stage-viewport">
        <IntroStage
          active={activeStage === "intro"}
          availableYears={summary.meta.availableYears}
          hasError={summaryQuery.isError}
          isLoading={summaryQuery.isLoading}
          isSparse={summary.meta.isSparse}
          onEnableSample={() => setSampleMode(true)}
          onRetry={() => void summaryQuery.refetch()}
          onSelectPeriod={(p) => {
            setPeriod(p);
            setWallpaperRevealed(false);
          }}
          onSelectYear={(y) => {
            setSelectedYear(y);
            setWallpaperRevealed(false);
          }}
          onStart={() => goToStage(1)}
          period={period}
          sampleMode={sampleMode}
          year={selectedYear}
        />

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
      </div>

      {/* Bottom 5-Act Theatrical Control Bar */}
      {hasBottomBar ? (
        <footer className="lxw-bottom-bar" data-testid="wrapped-bottom-bar">
          <div className="lxw-bar-left">
            <button
              aria-label={t(m.navBack)}
              className="lxw-bar-back-btn"
              data-testid="wrapped-nav-back"
              onClick={() => goToStage(stageIndex - 1)}
              type="button"
            >
              <Icon icon={ArrowLeft01Icon} size={14} />
            </button>
            <span className="lxw-chapter-label">{chapterLabel}</span>
          </div>

          {/* 5-segment morphing progress pills */}
          <nav
            aria-label="Acts"
            className="lxw-page-pills"
            data-testid="wrapped-progress-pills"
          >
            {WRAPPED_STAGES.slice(1).map((stage, idx) => {
              const targetIdx = idx + 1;
              const isCurrent = stageIndex === targetIdx;
              const isVisited = stageIndex > targetIdx;
              return (
                <button
                  aria-current={isCurrent ? "step" : undefined}
                  aria-label={`Act ${targetIdx}`}
                  className={`lxw-page-pill is-${stage} ${isCurrent ? "is-active" : ""} ${isVisited ? "is-visited" : ""}`}
                  data-testid={`wrapped-pill-${targetIdx}`}
                  key={stage}
                  onClick={() => goToStage(targetIdx)}
                  type="button"
                />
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
                    disabled={settingWallpaper}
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
                  onClick={handleSaveWallpaper}
                  type="button"
                >
                  <Icon icon={Download01Icon} size={14} />
                  <span className="lxw-hide-sm">{t(m.btnSaveWallpaper)}</span>
                </button>
                <button
                  className="lxw-ctrl-btn is-primary"
                  data-testid="wrapped-nav-continue"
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

      {/* Privacy & Display Popover */}
      {popoverOpen ? (
        <div
          className="lxw-privacy-popover is-open"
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
              className="lxw-switch-pill"
              data-testid="wrapped-toggle-privacy"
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
              <div className="lxw-popover-row-sub">{t(m.popoverSampleSub)}</div>
            </div>
            <button
              aria-checked={sampleMode}
              className="lxw-switch-pill"
              data-testid="wrapped-toggle-sample"
              onClick={() => setSampleMode((prev) => !prev)}
              role="switch"
              type="button"
            />
          </div>

          <div className="lxw-popover-row">
            <div className="lxw-popover-row-title">
              {t(m.popoverPeriodLabel)}
            </div>
            <div className="lxw-lang-segmented">
              <button
                className={`lxw-lang-opt ${period === "year" ? "is-active" : ""}`}
                onClick={() => setPeriod("year")}
                type="button"
              >
                {t(m.periodFullYear, { year: String(selectedYear) })}
              </button>
              <button
                className={`lxw-lang-opt ${period === "30d" ? "is-active" : ""}`}
                onClick={() => setPeriod("30d")}
                type="button"
              >
                {t(m.periodLast30Days)}
              </button>
            </div>
          </div>

          <div className="lxw-popover-shortcuts">{t(m.popoverShortcuts)}</div>
        </div>
      ) : null}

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
        <div className="lxw-toast is-shown" role="status">
          {toastMessage}
        </div>
      ) : null}
    </div>
  );
}
