import { ArrowUpRight01Icon, SparklesIcon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { agentDisplayName } from "@/features/teamhub/starter-agent-text";
import { useT, useTranslation } from "@/i18n/use-translation";
import { firstUnicodeChar } from "@/lib/unicode-slice";
import {
  formatInstalledDate,
  formatPeakHourDisplay,
  formatPeakWeekdayDisplay,
  formatTimelineLabel,
  hasSummaryActivity,
  redactText,
  type WrappedArchetypeId,
  type WrappedPaletteId,
  type WrappedPeriod,
  type WrappedSummary,
} from "./wrapped-model";
import { SHADER_PRESETS } from "./wrapped-shaders";
import type { WrappedStyleId } from "./wrapped-storage";
import { WrappedStyleSwitcher } from "./wrapped-style-switcher";
import {
  AfterHoursKeycapsVisual,
  AgentBokehOrbit,
  FlutedCanvas,
  HourlyDotMatrixChart,
  LaunchpadKeycapVisual,
  LingerXEmblem,
  ObsidianFolderVisual,
  ObsidianNotebookVisual,
  RisingStardustCanvas,
  TimelineBarChart,
  WeekdayKeyboardMatrix,
  agentInitials,
} from "./wrapped-visuals";
import { wrappedLingerxMessages as m } from "./wrapped.messages";

export function useWeekdayLabel() {
  const t = useT();
  return (weekday: number): string => {
    switch (weekday) {
      case 0:
        return t(m.weekdaySun);
      case 1:
        return t(m.weekdayMon);
      case 2:
        return t(m.weekdayTue);
      case 3:
        return t(m.weekdayWed);
      case 4:
        return t(m.weekdayThu);
      case 5:
        return t(m.weekdayFri);
      case 6:
        return t(m.weekdaySat);
      default:
        return t(m.weekdaySun);
    }
  };
}

export function useArchetypeCopy() {
  const t = useT();
  return (
    id: WrappedArchetypeId,
  ): { readonly title: string; readonly desc: string } => {
    switch (id) {
      case "night_architect":
        return {
          title: t(m.archetypeNightArchitectTitle),
          desc: t(m.archetypeNightArchitectDesc),
        };
      case "orchestrator":
        return {
          title: t(m.archetypeOrchestratorTitle),
          desc: t(m.archetypeOrchestratorDesc),
        };
      case "local_sovereign":
        return {
          title: t(m.archetypeLocalSovereignTitle),
          desc: t(m.archetypeLocalSovereignDesc),
        };
      case "automation_artisan":
        return {
          title: t(m.archetypeAutomationArtisanTitle),
          desc: t(m.archetypeAutomationArtisanDesc),
        };
      default:
        return {
          title: t(m.archetypeSteadyBuilderTitle),
          desc: t(m.archetypeSteadyBuilderDesc),
        };
    }
  };
}

function useActionLabel() {
  const t = useT();
  return (id: string, fallback: string): string => {
    switch (id) {
      case "agent_replies":
        return t(m.actionAgentReplies);
      case "automations":
        return t(m.actionAutomations);
      case "work_items":
        return t(m.actionTasks);
      case "documents":
        return t(m.actionDocuments);
      case "memories":
        return t(m.actionMemories);
      case "voice":
        return t(m.actionVoice);
      case "live_panels":
        return t(m.actionLivePanels);
      default:
        return fallback;
    }
  };
}

export function usePaletteLabel() {
  const t = useT();
  return (palette: WrappedPaletteId): string => {
    switch (palette) {
      case "crimson":
        return t(m.paletteCrimson);
      case "orchid":
        return t(m.paletteOrchid);
      case "emerald":
        return t(m.paletteEmerald);
      case "cobalt":
        return t(m.paletteCobalt);
    }
  };
}

function KineticWord({
  text,
  className,
  startIndex,
}: {
  readonly text: string;
  readonly className: string;
  readonly startIndex: number;
}) {
  return (
    <span aria-hidden="true" className={className}>
      {Array.from(text).map((ch, idx) => (
        <span
          className="lxw-intro-char"
          key={`${startIndex}_${idx}`}
          style={{ "--ci": startIndex + idx } as React.CSSProperties}
        >
          {ch === " " ? "\u00A0" : ch}
        </span>
      ))}
    </span>
  );
}

/* ==========================================================================
   Stage 0: Intro
   ========================================================================== */

export function IntroStage({
  active,
  period,
  year,
  availableYears,
  isSparse,
  sampleMode,
  isLoading,
  hasError,
  onRetry,
  onSelectPeriod,
  onSelectYear,
  onEnableSample,
  onStart,
  styleId,
  onSelectStyle,
}: {
  readonly active: boolean;
  readonly period: WrappedPeriod;
  readonly year: number;
  readonly availableYears: readonly number[];
  readonly isSparse: boolean;
  readonly sampleMode: boolean;
  readonly isLoading: boolean;
  readonly hasError: boolean;
  readonly onRetry: () => void;
  readonly onSelectPeriod: (period: WrappedPeriod) => void;
  readonly onSelectYear: (year: number) => void;
  readonly onEnableSample: () => void;
  readonly onStart: () => void;
  readonly styleId?: WrappedStyleId;
  readonly onSelectStyle?: (next: WrappedStyleId) => void;
}) {
  const t = useT();
  const topA = t(m.introTitleTopA);
  const topB =
    period === "30d"
      ? t(m.introTitleTopB30d)
      : t(m.introTitleTopBYear, { year: String(year) });
  const bottomA = t(m.introTitleBottomA);
  const bottomB = t(m.introTitleBottomB);

  const c1 = Array.from(topA).length;
  const c2 = c1 + Array.from(topB).length;
  const c3 = c2 + Array.from(bottomA).length;

  return (
    <section
      aria-label={t(m.introAria)}
      aria-hidden={!active}
      className={`lxw-stage lxw-stage-intro ${active ? "is-active" : ""}`}
      data-testid="wrapped-stage-intro"
      inert={!active}
    >
      <FlutedCanvas
        active={active}
        className="lxw-intro-shader-canvas"
        config={SHADER_PRESETS.intro}
      />
      <div aria-hidden="true" className="lxw-intro-vignette" />
      <div className="lxw-intro-content">
        <div className="lxw-intro-badge">
          <LingerXEmblem size={16} />
          <span>{t(m.brandName)}</span>
        </div>

        <h1
          aria-label={`${topA} ${topB} ${bottomA} ${bottomB}`}
          className="lxw-intro-title"
          key={`${period}_${year}`}
        >
          <span className="lxw-intro-title-line">
            <KineticWord
              className="lxw-intro-word-bright"
              startIndex={0}
              text={topA}
            />{" "}
            <KineticWord
              className="lxw-intro-word-silver"
              startIndex={c1}
              text={topB}
            />
          </span>
          <span className="lxw-intro-title-line">
            <KineticWord
              className="lxw-intro-word-bright"
              startIndex={c2}
              text={bottomA}
            />{" "}
            <KineticWord
              className="lxw-intro-word-silver"
              startIndex={c3}
              text={bottomB}
            />
          </span>
        </h1>

        <p className="lxw-intro-subtitle">
          {period === "30d" ? t(m.introSubtitle30d) : t(m.introSubtitleYear)}
        </p>

        {/* Style Switcher + Period Switcher */}
        {styleId && onSelectStyle ? (
          <div className="lxw-intro-style-slot">
            <WrappedStyleSwitcher
              onChange={onSelectStyle}
              tone="dark"
              value={styleId}
            />
          </div>
        ) : null}

        {/* Period Switcher (Full Year / Last 30 Days + selectable years) */}
        <div
          className="lxw-period-bar"
          data-testid="wrapped-period-switcher"
          role="group"
        >
          {availableYears.map((y) => (
            <button
              aria-pressed={period === "year" && year === y}
              className={`lxw-period-pill ${period === "year" && year === y ? "is-active" : ""}`}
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
            className={`lxw-period-pill ${period === "30d" ? "is-active" : ""}`}
            data-testid="wrapped-period-30d"
            onClick={() => onSelectPeriod("30d")}
            type="button"
          >
            {t(m.periodLast30Days)}
          </button>
        </div>

        {hasError && !sampleMode ? (
          <div
            className="lxw-sparse-card"
            data-testid="wrapped-error-card"
            role="alert"
          >
            <span>{t(m.loadFailedTitle)}</span>
            <div className="lxw-sparse-actions">
              <button
                className="lxw-sparse-btn"
                data-testid="wrapped-retry-btn"
                onClick={onRetry}
                type="button"
              >
                {t(m.loadFailedRetry)}
              </button>
              <button
                className="lxw-sparse-btn is-accent"
                data-testid="wrapped-enable-sample-cta"
                onClick={onEnableSample}
                type="button"
              >
                {t(m.sparseSwitchToSample)}
              </button>
            </div>
          </div>
        ) : (
          <>
            <button
              className="lxw-intro-cta"
              data-testid="wrapped-get-started"
              disabled={isLoading && !sampleMode}
              onClick={onStart}
              type="button"
            >
              <span>
                {isLoading && !sampleMode
                  ? t(m.loadingSummary)
                  : t(m.getStarted)}
              </span>
              <span aria-hidden="true" className="lxw-intro-cta-key">
                ↵
              </span>
            </button>

            {isSparse && !sampleMode && !isLoading ? (
              <div
                className="lxw-sparse-card"
                data-testid="wrapped-sparse-notice"
              >
                <span>{t(m.sparseNotice)}</span>
                <button
                  className="lxw-sparse-btn is-accent"
                  data-testid="wrapped-enable-sample-cta"
                  onClick={onEnableSample}
                  type="button"
                >
                  <Icon icon={SparklesIcon} size={13} />
                  <span>{t(m.sparseSwitchToSample)}</span>
                </button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}

/* ==========================================================================
   Act 1: Rhythm & Night Watch (Crimson Obsidian #FF5545)
   ========================================================================== */

export function Act1RhythmStage({
  active,
  summary,
  privacy,
  onHoverTick,
}: {
  readonly active: boolean;
  readonly summary: WrappedSummary;
  readonly privacy: boolean;
  readonly onHoverTick: () => void;
}) {
  const { language, t } = useTranslation();
  const weekdayLabel = useWeekdayLabel();
  const actionLabel = useActionLabel();
  const installed = formatInstalledDate(
    summary.meta.installedAt ?? undefined,
    language,
  );
  const stampLabel =
    summary.meta.period === "30d" ? "[30D]" : `[${summary.meta.year}]`;
  const afterHoursPct = Math.round(
    summary.rhythm.afterHoursAutonomyRatio * 100,
  );
  const hasHourly = hasSummaryActivity(summary);

  return (
    <section
      aria-label={t(m.act1HeroTitle)}
      aria-hidden={!active}
      className={`lxw-stage ${active ? "is-active" : ""}`}
      data-testid="wrapped-stage-rhythm"
      inert={!active}
    >
      <div className="lxw-grid-rhythm">
        {/* Col 1 Row 1: Messages Awakened */}
        <article
          className="lxw-cell lxw-anim r-messages"
          style={{ "--cell-delay": "120ms" } as React.CSSProperties}
        >
          <LaunchpadKeycapVisual />
          <div className="lxw-metric-block">
            <div className="lxw-metric-value lxw-sensitive">
              {redactText(
                summary.rhythm.totalMessages.toLocaleString(),
                privacy,
              )}
            </div>
            <div className="lxw-metric-label">{t(m.act1MessagesAwakened)}</div>
            <div className="lxw-metric-sub lxw-sensitive">
              {t(m.act1UserAndAgentSplit, {
                userCount: redactText(
                  summary.rhythm.totalUserMessages.toLocaleString(),
                  privacy,
                ),
                agentRuns: redactText(
                  summary.rhythm.totalAgentRuns.toLocaleString(),
                  privacy,
                ),
              })}
            </div>
          </div>
        </article>

        {/* Col 2 Row 1: After-Hours Autonomy */}
        <article
          className="lxw-cell lxw-anim r-afterhours"
          style={{ "--cell-delay": "170ms" } as React.CSSProperties}
        >
          <AfterHoursKeycapsVisual />
          <div className="lxw-metric-block">
            <div className="lxw-metric-value lxw-sensitive">
              {redactText(
                summary.rhythm.afterHoursAutonomyCount.toLocaleString(),
                privacy,
              )}
            </div>
            <div className="lxw-metric-label">{t(m.act1AfterHoursTitle)}</div>
            <div className="lxw-metric-sub lxw-sensitive">
              {summary.rhythm.afterHoursAutonomyCount > 0
                ? t(m.act1AfterHoursSub, {
                    percent: redactText(String(afterHoursPct), privacy, "••"),
                  })
                : t(m.act1AfterHoursEmpty)}
            </div>
          </div>
        </article>

        {/* Col 3 Rows 1-2: 24-Hour Dot-Matrix Chart */}
        <article
          className="lxw-cell lxw-anim r-hourly"
          style={{ "--cell-delay": "220ms" } as React.CSSProperties}
        >
          <div className="lxw-dot-matrix-slot">
            <HourlyDotMatrixChart
              hourlyActivity={summary.rhythm.hourlyActivity}
              locale={language}
              onHoverTick={onHoverTick}
              privacy={privacy}
            />
          </div>
          <div className="lxw-metric-block">
            <div className="lxw-metric-value lxw-sensitive">
              {formatPeakHourDisplay(summary, language, privacy)}
            </div>
            <div className="lxw-metric-label">
              {hasHourly ? t(m.act1PeakHourLabel) : t(m.act1PeakHourEmpty)}
            </div>
          </div>
        </article>

        {/* Col 1 Rows 2-3: Installed / Active Days Obsidian Folder */}
        <article
          className="lxw-cell lxw-anim r-installed"
          style={{ "--cell-delay": "150ms" } as React.CSSProperties}
        >
          <ObsidianFolderVisual accent="crimson" active={active} />
          <div className="lxw-metric-block">
            <div className="lxw-metric-eyebrow">
              {t(m.act1InstalledEyebrow)}
            </div>
            <div className="lxw-metric-value lxw-metric-value-lg lxw-sensitive">
              {privacy ? (
                "•••• ••"
              ) : installed ? (
                <>
                  {installed.primary}{" "}
                  <span className="lxw-metric-silver">
                    {installed.secondary}
                  </span>
                </>
              ) : (
                t(m.act1InstalledUnknown)
              )}
            </div>
            <div className="lxw-metric-label lxw-sensitive">
              {t(m.act1DaysActiveLine, {
                activeDays: redactText(
                  String(summary.meta.activeDays),
                  privacy,
                ),
                daysSince: redactText(
                  String(summary.meta.daysSinceInstall),
                  privacy,
                ),
              })}
            </div>
          </div>
        </article>

        {/* Col 2 Row 2: Center Crimson Fluted WebGL Hero */}
        <article
          className="lxw-cell lxw-anim lxw-hero-cell is-rhythm r-hero"
          style={{ "--cell-delay": "0ms" } as React.CSSProperties}
        >
          <FlutedCanvas
            active={active}
            className="lxw-hero-shader-canvas"
            config={SHADER_PRESETS.rhythm}
          />
          <div className="lxw-hero-top">
            <div className="lxw-hero-brand">
              <LingerXEmblem size={18} />
              <span>{t(m.brandName)}</span>
            </div>
            <div className="lxw-hero-stamp">
              {t(m.heroStamp)}
              <br />
              {stampLabel}
            </div>
          </div>
          <div className="lxw-hero-bottom">
            <h2 className="lxw-hero-heading">{t(m.act1HeroTitle)}</h2>
            <p className="lxw-hero-copy">{t(m.act1HeroSub)}</p>
          </div>
        </article>

        {/* Col 2 Row 3: Peak Weekday Keyboard Matrix */}
        <article
          className="lxw-cell lxw-anim r-day"
          style={{ "--cell-delay": "260ms" } as React.CSSProperties}
        >
          <WeekdayKeyboardMatrix
            privacy={privacy}
            weekday={summary.rhythm.peakWeekday}
          />
          <div className="lxw-metric-block">
            <div className="lxw-metric-value lxw-sensitive">
              {formatPeakWeekdayDisplay(
                summary,
                weekdayLabel(summary.rhythm.peakWeekday),
                privacy,
              )}
            </div>
            <div className="lxw-metric-label">
              {hasHourly
                ? t(m.act1PeakWeekdayLabel)
                : t(m.act1PeakWeekdayEmpty)}
            </div>
          </div>
        </article>

        {/* Col 3 Row 3: Top Workflow Actions */}
        <article
          className="lxw-cell lxw-anim r-actions"
          style={{ "--cell-delay": "300ms" } as React.CSSProperties}
        >
          <div aria-hidden="true" className="lxw-commands-beam" />
          <RisingStardustCanvas
            active={active}
            colorRgb="255, 118, 102"
            count={24}
          />
          <div className="lxw-metric-block">
            <div className="lxw-metric-value lxw-sensitive">
              {redactText(summary.meta.totalEvents.toLocaleString(), privacy)}
            </div>
            <div className="lxw-metric-label">{t(m.act1TopActionsLabel)}</div>
          </div>
          {summary.rhythm.topActions.length > 0 ? (
            <ul className="lxw-rank-list">
              {summary.rhythm.topActions.slice(0, 5).map((act, idx) => (
                <li className="lxw-rank-row" key={act.id}>
                  <span
                    aria-hidden="true"
                    className="lxw-rank-dot"
                    style={{
                      background: [
                        "#ff5545",
                        "#ec22a6",
                        "#10b981",
                        "#3b82f6",
                        "#f59e0b",
                      ][idx % 5],
                    }}
                  />
                  <span className="lxw-rank-name">
                    {actionLabel(act.id, act.label)}
                  </span>
                  <span className="lxw-rank-count lxw-sensitive">
                    {redactText(act.count.toLocaleString(), privacy)}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="lxw-empty-hint">{t(m.act1TopActionsEmpty)}</p>
          )}
        </article>
      </div>
    </section>
  );
}

/* ==========================================================================
   Act 2: Crew & Collaboration (Electric Orchid #EC22A6)
   ========================================================================== */

export function Act2CrewStage({
  active,
  summary,
  privacy,
  onOpenRoom,
  onHoverTick,
}: {
  readonly active: boolean;
  readonly summary: WrappedSummary;
  readonly privacy: boolean;
  readonly onOpenRoom: (roomId: string) => void;
  readonly onHoverTick: () => void;
}) {
  const { language, t } = useTranslation();
  const archetypeCopy = useArchetypeCopy();
  const arch = archetypeCopy(summary.crew.archetype.id);
  const stampLabel =
    summary.meta.period === "30d" ? "[30D]" : `[${summary.meta.year}]`;
  const hasTimeline = summary.crew.timelineCounts.some((v) => v > 0);
  const peakTimelineLabel = hasTimeline
    ? formatTimelineLabel(
        summary.crew.timelineLabels[summary.crew.peakTimelineIndex] ?? "",
        summary.meta.period,
        language,
      )
    : "—";

  const highlight = summary.crew.highlightRoom;
  const direct = summary.crew.directVsDelegated.direct;
  const delegated = summary.crew.directVsDelegated.delegated;
  const splitTotal = direct + delegated;
  const directPct =
    splitTotal > 0 ? Math.round((direct / splitTotal) * 100) : 50;

  return (
    <section
      aria-label={t(m.act2HeroTitle)}
      aria-hidden={!active}
      className={`lxw-stage ${active ? "is-active" : ""}`}
      data-testid="wrapped-stage-crew"
      inert={!active}
    >
      <div className="lxw-grid-crew">
        {/* Left Column */}
        <div className="lxw-crew-col-left">
          <article
            className="lxw-cell lxw-anim c-orbit"
            style={{ "--cell-delay": "120ms" } as React.CSSProperties}
          >
            <AgentBokehOrbit
              agents={summary.crew.topAgents}
              privacy={privacy}
            />
            <div className="lxw-metric-block">
              <div className="lxw-metric-value lxw-sensitive">
                {redactText(
                  summary.crew.totalCollaborations.toLocaleString(),
                  privacy,
                )}
              </div>
              <div className="lxw-metric-label">
                {t(m.act2CollaborationsLabel)}
              </div>
              <div className="lxw-metric-sub lxw-sensitive">
                {t(m.act2ActiveAgentsSub, {
                  count: redactText(
                    String(summary.crew.activeAgentsCount),
                    privacy,
                  ),
                })}
              </div>
            </div>
          </article>

          <article
            className="lxw-cell lxw-anim c-timeline"
            style={{ "--cell-delay": "200ms" } as React.CSSProperties}
          >
            <div className="lxw-month-chart-slot">
              <TimelineBarChart
                counts={summary.crew.timelineCounts}
                labels={summary.crew.timelineLabels}
                locale={language}
                onHoverTick={onHoverTick}
                peakIndex={summary.crew.peakTimelineIndex}
                period={summary.meta.period}
                privacy={privacy}
              />
            </div>
            <div className="lxw-metric-block">
              <div className="lxw-metric-value lxw-sensitive">
                {hasTimeline && privacy ? "••••" : peakTimelineLabel}
              </div>
              <div className="lxw-metric-label">
                {!hasTimeline
                  ? t(m.act2TimelineEmpty)
                  : summary.meta.period === "30d"
                    ? t(m.act2TimelinePeak30d)
                    : t(m.act2TimelinePeakYear)}
              </div>
            </div>
          </article>
        </div>

        {/* Center Column */}
        <div className="lxw-crew-col-mid">
          <article
            className="lxw-cell lxw-anim c-streak"
            style={{ "--cell-delay": "150ms" } as React.CSSProperties}
          >
            <div className="lxw-metric-block">
              <div className="lxw-metric-value">
                <span className="lxw-sensitive">
                  {redactText(String(summary.meta.longestStreakDays), privacy)}
                </span>
                <span className="lxw-metric-unit">{t(m.act2StreakUnit)}</span>
              </div>
              <div className="lxw-metric-label">{t(m.act2StreakLabel)}</div>
            </div>
            <span aria-hidden="true" className="lxw-streak-emblem">
              <LingerXEmblem size={24} />
            </span>
          </article>

          <article
            className="lxw-cell lxw-anim lxw-hero-cell is-crew c-hero"
            style={{ "--cell-delay": "0ms" } as React.CSSProperties}
          >
            <FlutedCanvas
              active={active}
              className="lxw-hero-shader-canvas"
              config={SHADER_PRESETS.crew}
            />
            <div className="lxw-hero-top">
              <div className="lxw-hero-brand">
                <LingerXEmblem size={18} />
                <span>{t(m.brandName)}</span>
              </div>
              <div className="lxw-hero-stamp">
                {t(m.heroStamp)}
                <br />
                {stampLabel}
              </div>
            </div>
            <div className="lxw-hero-bottom">
              <h2 className="lxw-hero-heading">{t(m.act2HeroTitle)}</h2>
              <p className="lxw-hero-copy">{t(m.act2HeroSub)}</p>
            </div>
          </article>

          {/* Highlight Thread Card with real clickable Open Thread link */}
          <article
            className="lxw-cell lxw-anim c-highlight"
            style={{ "--cell-delay": "270ms" } as React.CSSProperties}
          >
            <div className="lxw-metric-block">
              <div className="lxw-metric-eyebrow">
                {t(m.act2HighlightEyebrow)}
              </div>
              {highlight ? (
                <>
                  <div className="lxw-highlight-title lxw-sensitive">
                    {privacy
                      ? t(m.redactedRoom)
                      : agentDisplayName(highlight.title, t)}
                  </div>
                  <div className="lxw-highlight-foot">
                    <span className="lxw-metric-label">
                      {t(m.act2HighlightMessages, {
                        count: redactText(
                          highlight.messageCount.toLocaleString(),
                          privacy,
                        ),
                      })}
                    </span>
                    {highlight.id ? (
                      <button
                        className="lxw-open-thread-btn"
                        data-testid="wrapped-open-highlight-room"
                        onClick={() => onOpenRoom(highlight.id)}
                        type="button"
                      >
                        <span>{t(m.act2HighlightOpen)}</span>
                        <Icon icon={ArrowUpRight01Icon} size={13} />
                      </button>
                    ) : null}
                  </div>
                </>
              ) : (
                <p className="lxw-empty-hint">{t(m.act2HighlightEmpty)}</p>
              )}
            </div>
          </article>
        </div>

        {/* Right Column */}
        <div className="lxw-crew-col-right">
          <article
            className="lxw-cell lxw-anim c-archetype"
            style={{ "--cell-delay": "180ms" } as React.CSSProperties}
          >
            <ObsidianNotebookVisual active={active} />
            <div className="lxw-metric-block">
              <div className="lxw-metric-eyebrow">
                {t(m.act2ArchetypeEyebrow)}
              </div>
              <div className="lxw-metric-value">{arch.title}</div>
              <p className="lxw-metric-desc">{arch.desc}</p>
            </div>
          </article>

          <article
            className="lxw-cell lxw-anim c-topagents"
            style={{ "--cell-delay": "290ms" } as React.CSSProperties}
          >
            <div className="lxw-crew-roster-head">
              <div className="lxw-metric-eyebrow">
                {t(m.act2TopAgentsLabel)}
              </div>
              {splitTotal > 0 ? (
                <div className="lxw-split-wrap">
                  <div className="lxw-split-bar">
                    <div
                      className={`lxw-split-direct ${privacy ? "is-masked" : ""}`}
                      style={{ width: `${privacy ? 50 : directPct}%` }}
                    />
                  </div>
                  <div className="lxw-metric-sub lxw-sensitive">
                    {t(m.act2DirectVsDelegated, {
                      direct: redactText(direct.toLocaleString(), privacy),
                      delegated: redactText(
                        delegated.toLocaleString(),
                        privacy,
                      ),
                    })}
                  </div>
                </div>
              ) : null}
              {summary.crew.topPair ? (
                <div className="lxw-pair-chip lxw-sensitive">
                  {t(m.act2TopPairBadge, {
                    agentA: privacy
                      ? t(m.redactedAgent)
                      : agentDisplayName(summary.crew.topPair.agentA, t),
                    agentB: privacy
                      ? t(m.redactedAgent)
                      : agentDisplayName(summary.crew.topPair.agentB, t),
                    count: redactText(
                      String(summary.crew.topPair.count),
                      privacy,
                    ),
                  })}
                </div>
              ) : null}
            </div>

            {summary.crew.topAgents.length > 0 ? (
              <ul className="lxw-rank-list">
                {summary.crew.topAgents.slice(0, 5).map((ag, idx) => (
                  <li className="lxw-rank-row" key={ag.id}>
                    <span
                      aria-hidden="true"
                      className="lxw-agent-mini-badge"
                      style={{
                        background: [
                          "#ec22a6",
                          "#a855f7",
                          "#ff5545",
                          "#10b981",
                          "#3b82f6",
                        ][idx % 5],
                      }}
                    >
                      {privacy ? "•" : firstUnicodeChar(agentInitials(ag.name))}
                    </span>
                    <span className="lxw-rank-name lxw-sensitive">
                      {privacy
                        ? `${t(m.redactedAgent)} #${idx + 1}`
                        : agentDisplayName(ag.name, t)}
                    </span>
                    <span className="lxw-rank-count lxw-sensitive">
                      {redactText(ag.count.toLocaleString(), privacy)}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="lxw-empty-hint">{t(m.act2NoAgentsYet)}</p>
            )}
          </article>
        </div>
      </div>
    </section>
  );
}
