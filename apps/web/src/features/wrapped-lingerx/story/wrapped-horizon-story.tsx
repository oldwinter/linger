import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
  Shield01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import { agentDisplayName } from "@/features/teamhub/starter-agent-text";
import { useTranslation } from "@/i18n/use-translation";
import { shouldIgnoreWrappedKeyboardEvent } from "../wrapped-keyboard";
import type { WrappedPeriod, WrappedSummary } from "../wrapped-model";
import type { WrappedStyleId } from "../wrapped-storage";
import { WrappedStyleSwitcher } from "../wrapped-style-switcher";
import { wrappedLingerxMessages as m } from "../wrapped.messages";
import {
  HORIZON_LOOKS,
  deriveStoryViewModel,
  formatStoryCount,
  type HorizonSlideId,
  type HorizonStoryViewModel,
  type SlideLook,
} from "./story-model";
import { LINGERX_VECTOR_MARK, type CardFrame } from "./story-scene";
import {
  buildHorizonShareCard,
  exportHorizonShareCard,
  formatLocalBadge,
  type HorizonShareCopy,
} from "./story-share-card";
import {
  HorizonCardStage,
  HorizonCrewFlowSlide,
  HorizonFamiliesSlide,
  HorizonHardwareSlide,
  HorizonHoursSlide,
  HorizonLongestThreadSlide,
  HorizonMainModelSlide,
  HorizonNightWatchSlide,
  HorizonPaceSlide,
  HorizonRatioDotsSlide,
  HorizonStartSlide,
  HorizonTitleSlide,
  HorizonVolumeSlide,
  HorizonWorkdaySlide,
  computeFinaleLayout,
  computeHorizonVp,
  prefersReducedMotion,
  type HorizonVp,
} from "./story-slides";
import { wrappedLingerxStoryMessages as sm } from "./wrapped-story.messages";

function slideCssVars(look: SlideLook, vp: HorizonVp): CSSProperties {
  const margin =
    look.id === "finale" && vp.portrait ? computeFinaleLayout(vp).edge : vp.m;
  return {
    "--lxw-h-m": `${margin}px`,
    "--lxw-h-bg": look.bg,
    "--lxw-h-ink": look.ink,
    "--lxw-h-dim": look.dim,
    "--lxw-h-accent": look.accent,
    "--lxw-h-chrome": look.dark ? "#F5F6F8" : "#111318",
  } as CSSProperties;
}

function HorizonWordmark({ className }: { readonly className: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="currentColor"
      preserveAspectRatio="xMinYMax meet"
      viewBox="0 0 184 36"
    >
      {/* Bold geometric LingerX diamond mark + clean architectural wordmark bars */}
      <g transform="translate(2 4)">
        {LINGERX_VECTOR_MARK.paths.map((p) => (
          <path d={p.d} fillRule={p.fillRule} key={p.d} />
        ))}
      </g>
      <text
        fontFamily='-apple-system,BlinkMacSystemFont,"SF Pro Display","Inter",sans-serif'
        fontSize="27"
        fontWeight="800"
        letterSpacing="-1.4"
        x="38"
        y="28"
      >
        LingerX
      </text>
    </svg>
  );
}

function HorizonCoverSlide({
  vm,
  period,
  year,
  availableYears,
  sampleMode,
  isLoading,
  hasError,
  privacy,
  styleId,
  onSelectStyle,
  onSelectPeriod,
  onSelectYear,
  onEnableSample,
  onRetry,
  onStart,
  onClose,
}: {
  readonly vm: HorizonStoryViewModel;
  readonly period: WrappedPeriod;
  readonly year: number;
  readonly availableYears: readonly number[];
  readonly sampleMode: boolean;
  readonly isLoading: boolean;
  readonly hasError: boolean;
  readonly privacy: boolean;
  readonly styleId: WrappedStyleId;
  readonly onSelectStyle: (next: WrappedStyleId) => void;
  readonly onSelectPeriod: (next: WrappedPeriod) => void;
  readonly onSelectYear: (next: number) => void;
  readonly onEnableSample: () => void;
  readonly onRetry: () => void;
  readonly onStart: () => void;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation();
  const coverLook = HORIZON_LOOKS.finale;
  const canStart = sampleMode || (!isLoading && !hasError);

  useEffect(() => {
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
        onClose();
      } else if (event.key === "Enter" && canStart) {
        event.preventDefault();
        onStart();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canStart, onClose, onStart]);

  const coverTitle =
    period === "30d"
      ? t(sm.coverTitle30d)
      : t(sm.coverTitleYear, { year: String(year) });

  return (
    <section
      aria-label={t(sm.coverAria)}
      className="lxw-h-cover"
      data-testid="wrapped-story-cover"
      style={
        {
          background: coverLook.bg,
          color: coverLook.ink,
          "--lxw-h-bg": coverLook.bg,
          "--lxw-h-ink": coverLook.ink,
          "--lxw-h-dim": coverLook.dim,
          "--lxw-h-accent": coverLook.accent,
          "--lxw-h-chrome": "#1C1036",
        } as CSSProperties
      }
    >
      {/* Top chrome inside cover: Style switcher + period selector */}
      <div className="lxw-h-cover-top">
        <div
          className="lxw-h-period-bar"
          data-testid="wrapped-period-switcher"
          role="group"
        >
          {availableYears.map((y) => (
            <button
              aria-pressed={period === "year" && year === y}
              className={`lxw-h-period-pill ${period === "year" && year === y ? "is-active" : ""}`}
              data-testid={
                y === year ? "wrapped-period-year" : `wrapped-period-year-${y}`
              }
              key={y}
              onClick={() => {
                onSelectPeriod("year");
                onSelectYear(y);
              }}
              type="button"
            >
              {t(m.periodFullYear, { year: String(y) })}
            </button>
          ))}
          <button
            aria-pressed={period === "30d"}
            className={`lxw-h-period-pill ${period === "30d" ? "is-active" : ""}`}
            data-testid="wrapped-period-30d"
            onClick={() => onSelectPeriod("30d")}
            type="button"
          >
            {t(m.periodLast30Days)}
          </button>
        </div>

        <WrappedStyleSwitcher
          onChange={onSelectStyle}
          tone="light"
          value={styleId}
        />
      </div>

      <h1 className="lxw-h-cover-title">{coverTitle}</h1>
      <p className="lxw-h-cover-sub">
        {period === "30d" ? t(sm.coverSubtitle30d) : t(sm.coverSubtitleYear)}
      </p>

      {/* Horizon upper half: rising wordmark + connected devices list */}
      <div className="lxw-h-cover-horizon-top">
        <HorizonWordmark className="lxw-h-wordmark lxw-h-mark-up" />
        <div className="lxw-h-cover-devices">
          {vm.devices.map((dev, idx) => (
            <p
              className={dev.status !== "online" ? "is-dim" : undefined}
              key={dev.id}
            >
              {privacy ? `Device ${idx + 1}` : dev.label}
              {" · "}
              {dev.status === "online"
                ? t(sm.coverDeviceOnline)
                : t(sm.coverDeviceOffline)}
            </p>
          ))}
        </div>
      </div>

      {/* Horizon lower reflection band */}
      <div aria-hidden="true" className="lxw-h-cover-horizon-mirror">
        <div className="lxw-h-cover-mirror-fade">
          <HorizonWordmark className="lxw-h-wordmark lxw-h-mark-mirror" />
        </div>
      </div>

      {/* Bottom actions */}
      <div className="lxw-h-cover-actions">
        <div className="lxw-h-cover-actions-left">
          <button
            className="lxw-h-cover-ghost-btn"
            data-testid="wrapped-close-btn"
            onClick={onClose}
            type="button"
          >
            {t(sm.coverBack)}
          </button>
          {vm.summary.meta.isSparse && !sampleMode && !isLoading ? (
            <button
              className="lxw-h-cover-ghost-btn"
              data-testid="wrapped-enable-sample-cta"
              onClick={onEnableSample}
              type="button"
            >
              <Icon icon={SparklesIcon} size={14} />
              <span>{t(m.sparseSwitchToSample)}</span>
            </button>
          ) : null}
        </div>

        <div className="lxw-h-cover-actions-right">
          {hasError && !sampleMode ? (
            <>
              <button
                className="lxw-h-cover-ghost-btn"
                data-testid="wrapped-retry-btn"
                onClick={onRetry}
                type="button"
              >
                {t(m.loadFailedRetry)}
              </button>
              <button
                className="lxw-h-cover-primary-btn"
                data-testid="wrapped-enable-sample-cta"
                onClick={onEnableSample}
                type="button"
              >
                {t(m.sparseSwitchToSample)}
              </button>
            </>
          ) : (
            <button
              className="lxw-h-cover-primary-btn"
              data-testid="wrapped-story-start"
              disabled={!canStart}
              onClick={onStart}
              type="button"
            >
              <span>
                {isLoading && !sampleMode
                  ? t(sm.coverReading)
                  : t(sm.coverStart)}
              </span>
              <span aria-hidden="true" style={{ opacity: 0.72 }}>
                ↵
              </span>
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

function useHorizonShareCopy(vm: HorizonStoryViewModel): HorizonShareCopy {
  const { language, t } = useTranslation();
  const s = vm.summary;
  const topModel = vm.mainModel?.ranking[0];
  const topAgent = s.crew.topAgents[0];

  const mainModelSub = topModel
    ? topModel.days > 0
      ? t(sm.shareMainModelDays, {
          days: formatStoryCount(topModel.days, language),
        })
      : t(sm.shareMainModelRuns, {
          runs: formatStoryCount(topModel.runs, language),
        })
    : topAgent
      ? t(sm.shareMainModelRuns, {
          runs: formatStoryCount(topAgent.count, language),
        })
      : "";

  const hasWorkdayHours = Boolean(vm.workday && vm.workday.agentHours >= 1);
  const secondaryTopValue = hasWorkdayHours
    ? formatStoryCount(Math.round(vm.workday!.agentHours), language)
    : formatStoryCount(s.localAutonomy.automationsExecuted, language);
  const secondaryTopUnit = hasWorkdayHours
    ? t(sm.shareWorkdayHoursUnit)
    : t(sm.shareAutomationsUnit);

  const hasLongThread = Boolean(vm.longestThread);
  const threadOrStreakValue = hasLongThread
    ? formatStoryCount(vm.longestThread!.totalMessages, language)
    : formatStoryCount(s.meta.longestStreakDays, language);
  const threadOrStreakUnit = hasLongThread
    ? t(sm.shareLongestThreadUnit)
    : t(sm.shareStreakUnit);

  return {
    locale: language,
    brandName: t(m.brandName),
    wrappedBadge:
      vm.period === "30d"
        ? t(sm.shareWrappedBadge30d)
        : t(sm.shareWrappedBadge, { year: String(vm.year) }),
    sampleWatermark: t(m.samplePill),
    mainModelLabel: t(sm.shareMainModel),
    topAgentLabel: t(sm.shareTopAgent),
    mainModelSub,
    familyNames: {
      local: t(sm.familyLocal),
      claude: t(sm.familyClaude),
      openai: t(sm.familyOpenAI),
      gemini: t(sm.familyGemini),
      other: t(sm.familyOther),
    },
    agentsUnit: t(sm.shareAgentsUnit),
    localBadge: formatLocalBadge(vm, language, (percent) =>
      t(sm.shareLocalBadge, { percent }),
    ),
    secondaryTopValue,
    secondaryTopUnit,
    busiestHourLabel: t(sm.shareBusiestHour),
    messagesUnit: t(sm.shareMessagesUnit),
    threadOrStreakValue,
    threadOrStreakUnit,
    activeDaysUnit: t(sm.shareActiveDaysUnit),
    topAgentDisplayName: topAgent
      ? agentDisplayName(topAgent.name, t)
      : t(m.brandName),
    redactedTitle: t(sm.shareRedactedTitle),
  };
}

export function WrappedHorizonStory({
  summary,
  period,
  year,
  availableYears,
  sampleMode,
  isLoading,
  hasError,
  privacy,
  styleId,
  onSelectStyle,
  onSelectPeriod,
  onSelectYear,
  onEnableSample,
  onExitSample,
  onRetry,
  onTogglePrivacy,
  onClose,
}: {
  readonly summary: WrappedSummary;
  readonly period: WrappedPeriod;
  readonly year: number;
  readonly availableYears: readonly number[];
  readonly sampleMode: boolean;
  readonly isLoading: boolean;
  readonly hasError: boolean;
  readonly privacy: boolean;
  readonly styleId: WrappedStyleId;
  readonly onSelectStyle: (next: WrappedStyleId) => void;
  readonly onSelectPeriod: (next: WrappedPeriod) => void;
  readonly onSelectYear: (next: number) => void;
  readonly onEnableSample: () => void;
  readonly onExitSample: () => void;
  readonly onRetry: () => void;
  readonly onTogglePrivacy: () => void;
  readonly onClose: () => void;
}) {
  const { language, t } = useTranslation();
  // Snapshot report once playback starts so mid-story background refetches never cause visual stutter.
  const [playingSummary, setPlayingSummary] = useState<WrappedSummary | null>(
    null,
  );
  const activeSummary = playingSummary ?? summary;
  const vm = useMemo(
    () => deriveStoryViewModel(activeSummary),
    [activeSummary],
  );
  const shareCopy = useHorizonShareCopy(vm);

  const canvasRef = useRef<HTMLDivElement>(null);
  const [vp, setVp] = useState<HorizonVp>(() =>
    computeHorizonVp(
      typeof window !== "undefined" ? window.innerWidth : 1280,
      typeof window !== "undefined" ? window.innerHeight : 800,
      sampleMode,
    ),
  );
  const [at, setAt] = useState<{
    readonly index: number;
    readonly run: number;
  }>(() => ({ index: 0, run: 1 }));
  const [curtain, setCurtain] = useState<{
    readonly look: SlideLook;
    readonly dir: "next" | "prev";
    readonly run: number;
  } | null>(null);
  const [paused, setPaused] = useState<boolean>(prefersReducedMotion);
  const [frame, setFrame] = useState<CardFrame>("light");
  const swipeRef = useRef<{ readonly x: number; readonly y: number } | null>(
    null,
  );

  // When period or sampleMode changes while playing, return cleanly to cover with fresh data.
  const handleSelectPeriod = useCallback(
    (next: WrappedPeriod) => {
      setPlayingSummary(null);
      setAt({ index: 0, run: 1 });
      onSelectPeriod(next);
    },
    [onSelectPeriod],
  );
  const handleSelectYear = useCallback(
    (next: number) => {
      setPlayingSummary(null);
      setAt({ index: 0, run: 1 });
      onSelectYear(next);
    },
    [onSelectYear],
  );

  const slides = vm.slides;
  const lastIndex = Math.max(0, slides.length - 1);
  const safeIndex = Math.min(at.index, lastIndex);
  const slideId: HorizonSlideId = slides[safeIndex] ?? "finale";
  const look = HORIZON_LOOKS[slideId];

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const read = () => {
      setVp(computeHorizonVp(el.clientWidth, el.clientHeight, sampleMode));
    };
    read();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", read);
      return () => window.removeEventListener("resize", read);
    }
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [sampleMode, playingSummary]);

  const goTo = useCallback(
    (nextIndex: number) => {
      const clamped = Math.max(0, Math.min(lastIndex, nextIndex));
      if (clamped === safeIndex) return;
      if (!prefersReducedMotion()) {
        setCurtain({
          look,
          dir: clamped > safeIndex ? "next" : "prev",
          run: at.run,
        });
      }
      setAt({ index: clamped, run: at.run + 1 });
    },
    [at.run, lastIndex, look, safeIndex],
  );

  const step = useCallback(
    (delta: number) => {
      if (delta < 0 && safeIndex === 0) {
        setPlayingSummary(null);
        return;
      }
      goTo(safeIndex + delta);
    },
    [goTo, safeIndex],
  );

  const togglePlay = useCallback(() => {
    if (safeIndex === lastIndex) {
      setPaused(false);
      goTo(0);
    } else {
      setPaused((prev) => !prev);
    }
  }, [goTo, lastIndex, safeIndex]);

  useEffect(() => {
    if (playingSummary === null) return;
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
        onClose();
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        step(1);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        step(-1);
      } else if (event.key === " ") {
        event.preventDefault();
        togglePlay();
      } else if (event.key === "p" || event.key === "P") {
        event.preventDefault();
        onTogglePrivacy();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, onTogglePrivacy, playingSummary, step, togglePlay]);

  const renderSlide = () => {
    const props = { vm, vp, look, privacy };
    switch (slideId) {
      case "start":
        return <HorizonStartSlide {...props} />;
      case "families":
        return <HorizonFamiliesSlide {...props} />;
      case "mainModel":
        return <HorizonMainModelSlide {...props} />;
      case "volume":
        return <HorizonVolumeSlide {...props} />;
      case "hardware":
        return <HorizonHardwareSlide {...props} />;
      case "crewFlow":
        return <HorizonCrewFlowSlide {...props} />;
      case "hours":
        return <HorizonHoursSlide {...props} />;
      case "pace":
        return <HorizonPaceSlide {...props} />;
      case "ratioDots":
        return <HorizonRatioDotsSlide {...props} />;
      case "nightWatch":
        return <HorizonNightWatchSlide {...props} />;
      case "longestThread":
        return <HorizonLongestThreadSlide {...props} />;
      case "workday":
        return <HorizonWorkdaySlide {...props} />;
      case "title":
        return <HorizonTitleSlide {...props} />;
      case "finale": {
        const cardLayout = vp.portrait ? "port" : "land";
        const scene = buildHorizonShareCard(vm, cardLayout, frame, shareCopy, {
          privacy,
          isSamplePreview: sampleMode,
        });
        return (
          <HorizonCardStage
            caption={
              vm.period === "30d" ? t(sm.finaleCaption30d) : t(sm.finaleCaption)
            }
            exportPng={() =>
              exportHorizonShareCard(vm, cardLayout, frame, shareCopy, {
                privacy,
                isSamplePreview: sampleMode,
              })
            }
            frame={frame}
            onBack={() => step(-1)}
            onClose={onClose}
            onReplay={togglePlay}
            scene={scene}
            setFrame={setFrame}
            vp={vp}
            year={vm.year}
          />
        );
      }
    }
  };

  const hideTransport = slideId === "finale" && !computeFinaleLayout(vp).bar;

  return (
    <div
      className={`lxw-root lxw-h-root ${sampleMode ? "has-sample-strip" : ""}`}
      data-style="horizon"
      data-testid="wrapped-lingerx-page"
      lang={language}
    >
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
              onClick={() => {
                setPlayingSummary(null);
                onExitSample();
              }}
              type="button"
            >
              {t(m.exitSample)}
            </button>
          </div>
        </div>
      ) : null}

      <div className="lxw-stage-viewport">
        {playingSummary === null ? (
          <HorizonCoverSlide
            availableYears={availableYears}
            hasError={hasError}
            isLoading={isLoading}
            onClose={onClose}
            onEnableSample={onEnableSample}
            onRetry={onRetry}
            onSelectPeriod={handleSelectPeriod}
            onSelectStyle={onSelectStyle}
            onSelectYear={handleSelectYear}
            onStart={() => {
              setAt({ index: 0, run: 1 });
              setCurtain(null);
              setPlayingSummary(summary);
            }}
            period={period}
            privacy={privacy}
            sampleMode={sampleMode}
            styleId={styleId}
            vm={vm}
            year={year}
          />
        ) : (
          <div
            className="lxw-h-canvas"
            data-slide={slideId}
            data-testid="wrapped-story-canvas"
            data-tone={look.dark ? "dark" : "light"}
            onPointerCancel={() => {
              swipeRef.current = null;
            }}
            onPointerDown={(event) => {
              const target = event.target as Element;
              swipeRef.current = target.closest("button")
                ? null
                : { x: event.clientX, y: event.clientY };
            }}
            onPointerUp={(event) => {
              if (
                event.pointerType === "mouse" &&
                document.activeElement instanceof HTMLButtonElement
              ) {
                document.activeElement.blur();
              }
              const start = swipeRef.current;
              swipeRef.current = null;
              if (!start) return;
              const dx = event.clientX - start.x;
              if (
                Math.abs(dx) > 44 &&
                Math.abs(dx) > Math.abs(event.clientY - start.y) * 1.3
              ) {
                step(dx < 0 ? 1 : -1);
              }
            }}
            ref={canvasRef}
            style={slideCssVars(look, vp)}
          >
            <div className="lxw-h-beat" key={at.run}>
              {renderSlide()}
            </div>

            {/* Top-right floating chrome: Style Switcher + Privacy + Close */}
            <div
              className="lxw-h-top-chrome"
              data-testid="wrapped-story-top-chrome"
            >
              <WrappedStyleSwitcher
                compact
                onChange={onSelectStyle}
                tone={look.dark ? "dark" : "light"}
                value={styleId}
              />
              <button
                aria-label={t(sm.privacyToggleAria)}
                aria-pressed={privacy}
                className={`lxw-h-chrome-icon ${privacy ? "is-active" : ""}`}
                data-testid="wrapped-story-privacy-btn"
                onClick={onTogglePrivacy}
                type="button"
              >
                <Icon icon={Shield01Icon} size={14} />
              </button>
              <button
                aria-label={t(m.closeAria)}
                className="lxw-h-chrome-icon"
                data-testid="wrapped-close-btn"
                data-voice-close
                onClick={onClose}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={14} />
              </button>
            </div>

            {/* Bottom centered transport pill bar */}
            <div className="lxw-h-chrome">
              {hideTransport ? null : (
                <div
                  className="lxw-h-transport"
                  data-testid="wrapped-story-transport"
                >
                  <button
                    className="lxw-h-pill-btn"
                    data-testid="wrapped-story-back"
                    onClick={() => step(-1)}
                    type="button"
                  >
                    <Icon icon={ArrowLeft01Icon} size={14} />
                    <span>{t(sm.transportBack)}</span>
                  </button>

                  {safeIndex === lastIndex ? null : (
                    <button
                      aria-pressed={paused}
                      className="lxw-h-pill-btn is-progress"
                      data-testid="wrapped-story-pause"
                      onClick={togglePlay}
                      type="button"
                    >
                      <span
                        aria-hidden="true"
                        className="lxw-h-pill-prog-track"
                      >
                        <span
                          className={`lxw-h-pill-prog run${paused ? " hold" : ""}`}
                          key={at.run}
                          onAnimationEnd={() => step(1)}
                          style={
                            {
                              background: look.accent,
                              "--dur": `${look.dur}ms`,
                            } as CSSProperties
                          }
                        />
                      </span>
                      <Icon icon={paused ? PlayIcon : PauseIcon} size={14} />
                      <span>
                        {paused ? t(sm.transportPlay) : t(sm.transportPause)}
                      </span>
                    </button>
                  )}

                  {safeIndex === lastIndex ? (
                    <button
                      className="lxw-h-pill-btn"
                      data-testid="wrapped-story-replay"
                      onClick={togglePlay}
                      type="button"
                    >
                      <span>{t(sm.transportReplay)}</span>
                      <Icon icon={RefreshIcon} size={14} />
                    </button>
                  ) : (
                    <button
                      className="lxw-h-pill-btn"
                      data-testid="wrapped-story-next"
                      onClick={() => step(1)}
                      type="button"
                    >
                      <span>{t(sm.transportNext)}</span>
                      <Icon icon={ArrowRight01Icon} size={14} />
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Horizontal Curtain Wipe Transition */}
            {curtain ? (
              <div
                className={`lxw-h-curtain ${curtain.dir}`}
                key={curtain.run}
                onAnimationEnd={(e) => {
                  if (e.target === e.currentTarget) setCurtain(null);
                }}
                style={slideCssVars(curtain.look, vp)}
              >
                <div className="lxw-h-curtain-inner" />
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
