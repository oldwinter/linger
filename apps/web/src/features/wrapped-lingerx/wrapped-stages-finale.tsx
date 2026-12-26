import {
  Cancel01Icon,
  Download01Icon,
  LaptopIcon,
  LockIcon,
  ShieldCheckIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useLayoutEffect, useRef } from "react";

import { Icon } from "@/components/ui/icon";
import { agentDisplayName } from "@/features/teamhub/starter-agent-text";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useT, useTranslation } from "@/i18n/use-translation";
import { shouldIgnoreWrappedKeyboardEvent } from "./wrapped-keyboard";
import {
  PALETTE_SWATCH_COLORS,
  WRAPPED_PALETTES,
  computeDailyPace,
  deriveWallpaperShaderConfig,
  formatInstalledDisplayText,
  formatLocalPurityDisplay,
  formatPeakHourDisplay,
  formatPeakWeekdayDisplay,
  formatPeriodPillText,
  redactText,
  type WrappedLocalDaemonTelemetry,
  type WrappedPaletteId,
  type WrappedSummary,
} from "./wrapped-model";
import { SHADER_PRESETS, type FlutedRibbonRenderer } from "./wrapped-shaders";
import {
  useArchetypeCopy,
  usePaletteLabel,
  useWeekdayLabel,
} from "./wrapped-stages";
import {
  AfterHoursKeycapsVisual,
  FlutedCanvas,
  FresnelOrbCanvas,
  LaunchpadKeycapVisual,
  LingerXEmblem,
  LiveAnalogClock,
  LocalPurityDotBar,
  MechanicalStopwatchVisual,
  ObsidianFolderVisual,
  ObsidianNotebookVisual,
  RisingStardustCanvas,
  WeekdayKeyboardMatrix,
} from "./wrapped-visuals";
import { wrappedLingerxMessages as m } from "./wrapped.messages";

/* ==========================================================================
   Act 3: Local-First & Autonomy (Emerald Vault #10B981)
   ========================================================================== */

export type WrappedTelemetryStatus = "hidden" | "live" | "stale" | "offline";

const CHANNEL_LABEL_MESSAGES = {
  desktop: m.act3ChannelDesktop,
  desktop_web: m.act3ChannelDesktopWeb,
  dingtalk: m.act3ChannelDingTalk,
  discord: m.act3ChannelDiscord,
  feishu: m.act3ChannelFeishu,
  imessage: m.act3ChannelIMessage,
  lark: m.act3ChannelLark,
  matrix: m.act3ChannelMatrix,
  mattermost: m.act3ChannelMattermost,
  mobile: m.act3ChannelMobile,
  mobile_app: m.act3ChannelMobile,
  signal: m.act3ChannelSignal,
  slack: m.act3ChannelSlack,
  telegram: m.act3ChannelTelegram,
  web: m.act3ChannelWeb,
  wechat: m.act3ChannelWechat,
  whatsapp: m.act3ChannelWhatsapp,
} as const;

function channelMessageId(id: string): keyof typeof CHANNEL_LABEL_MESSAGES {
  return id
    .trim()
    .toLowerCase()
    .replaceAll("-", "_") as keyof typeof CHANNEL_LABEL_MESSAGES;
}

export function Act3LocalAutonomyStage({
  active,
  summary,
  localTelemetry,
  telemetryStatus,
  privacy,
}: {
  readonly active: boolean;
  readonly summary: WrappedSummary;
  readonly localTelemetry: WrappedLocalDaemonTelemetry | null;
  readonly telemetryStatus?: WrappedTelemetryStatus;
  readonly privacy: boolean;
}) {
  const t = useT();
  const channelLabel = (id: string, fallback: string): string => {
    const messageId = channelMessageId(id);
    if (!Object.hasOwn(CHANNEL_LABEL_MESSAGES, messageId)) return fallback;
    return t(CHANNEL_LABEL_MESSAGES[messageId]);
  };
  const la = summary.localAutonomy;
  const kg = la.knowledgeGrowth;
  const stampLabel =
    summary.meta.period === "30d" ? "[30D]" : `[${summary.meta.year}]`;
  const hasModels = summary.meta.coverage.hasModelUsage;
  const autoRate =
    typeof la.automationSuccessRate === "number"
      ? Math.round(la.automationSuccessRate * 100)
      : null;

  const rawTelemetryStatus: WrappedTelemetryStatus =
    telemetryStatus ?? (localTelemetry?.reachable ? "live" : "hidden");
  const effectiveTelemetryStatus: WrappedTelemetryStatus =
    rawTelemetryStatus === "live" &&
    localTelemetry &&
    !localTelemetry.daemonHealthy
      ? "offline"
      : rawTelemetryStatus;

  const daemonPillText = (() => {
    if (effectiveTelemetryStatus === "hidden") return null;
    if (effectiveTelemetryStatus === "stale") {
      return t(m.act3DaemonStale);
    }
    if (effectiveTelemetryStatus === "offline") {
      return t(m.act3DaemonOffline);
    }
    if (!localTelemetry?.reachable || !localTelemetry.daemonHealthy) {
      return null;
    }
    if (localTelemetry.airGapped) {
      return t(m.act3DaemonAirgap);
    }
    if (!localTelemetry.activityAvailable) {
      return t(m.act3DaemonUnavailable);
    }
    if (localTelemetry.totalObservedRequests === 0) {
      return t(m.act3DaemonNoActivity);
    }
    if (localTelemetry.zeroEgressObserved) {
      return t(m.act3DaemonZeroEgress, {
        localCount: redactText(
          String(localTelemetry.localRequestCount),
          privacy,
        ),
      });
    }
    if (localTelemetry.unknownOrProxyRequestCount > 0) {
      return t(m.act3DaemonObservedWithUnclassified, {
        localCount: redactText(
          String(localTelemetry.localRequestCount),
          privacy,
        ),
        offDeviceCount: redactText(
          String(localTelemetry.offDeviceRequestCount),
          privacy,
        ),
        unclassifiedCount: redactText(
          String(localTelemetry.unknownOrProxyRequestCount),
          privacy,
        ),
      });
    }
    return t(m.act3DaemonObserved, {
      localCount: redactText(String(localTelemetry.localRequestCount), privacy),
      offDeviceCount: redactText(
        String(localTelemetry.offDeviceRequestCount),
        privacy,
      ),
    });
  })();

  const isStaleOrOffline =
    effectiveTelemetryStatus === "stale" ||
    effectiveTelemetryStatus === "offline";

  return (
    <section
      aria-label={t(m.act3HeroTitle)}
      aria-hidden={!active}
      className={`lxw-stage ${active ? "is-active" : ""}`}
      data-testid="wrapped-stage-local"
      inert={!active}
    >
      <div className="lxw-grid-local">
        {/* Col 1 Row 1: Local-First Purity Gauge */}
        <article
          className="lxw-cell lxw-anim l-purity"
          style={{ "--cell-delay": "120ms" } as React.CSSProperties}
        >
          <div className="lxw-purity-head">
            <LocalPurityDotBar
              hasData={hasModels}
              privacy={privacy}
              ratio={la.localRatio}
            />
            {daemonPillText ? (
              <div
                className={`lxw-daemon-pill ${isStaleOrOffline ? "is-stale" : ""}`}
                data-telemetry-status={effectiveTelemetryStatus}
                data-testid="wrapped-daemon-telemetry-pill"
              >
                <Icon
                  icon={
                    !isStaleOrOffline && localTelemetry?.airGapped
                      ? LockIcon
                      : ShieldCheckIcon
                  }
                  size={13}
                />
                <span className={privacy ? "lxw-sensitive" : ""}>
                  {daemonPillText}
                </span>
              </div>
            ) : null}
          </div>
          <div className="lxw-metric-block">
            <div className="lxw-metric-value lxw-sensitive">
              {formatLocalPurityDisplay(summary, privacy)}
            </div>
            <div className="lxw-metric-label">{t(m.act3LocalPurityLabel)}</div>
            <div className="lxw-metric-sub lxw-sensitive">
              {hasModels
                ? t(m.act3LocalVsCloud, {
                    local: redactText(la.localRuns.toLocaleString(), privacy),
                    cloud: redactText(la.cloudRuns.toLocaleString(), privacy),
                  })
                : t(m.act3LocalEmpty)}
            </div>
          </div>
        </article>

        {/* Col 2 Row 1: Automations Executed + Success Rate */}
        <article
          className="lxw-cell lxw-anim l-autos"
          style={{ "--cell-delay": "160ms" } as React.CSSProperties}
        >
          <RisingStardustCanvas
            active={active}
            colorRgb="52, 211, 153"
            count={28}
          />
          <div className="lxw-metric-block">
            <div className="lxw-metric-value lxw-sensitive">
              {redactText(la.automationsExecuted.toLocaleString(), privacy)}
            </div>
            <div className="lxw-metric-label">{t(m.act3AutomationsLabel)}</div>
            <div className="lxw-metric-sub lxw-sensitive">
              {la.automationsExecuted === 0
                ? t(m.act3AutomationsEmpty)
                : autoRate !== null
                  ? t(m.act3AutomationSuccessRate, {
                      percent: redactText(String(autoRate), privacy, "••"),
                    })
                  : t(m.act3AutomationNoOutcome)}
            </div>
          </div>
          {la.topAutomations.length > 0 ? (
            <ul className="lxw-compact-pills">
              {la.topAutomations.slice(0, 3).map((auto, idx) => (
                <li className="lxw-compact-pill lxw-sensitive" key={auto.id}>
                  <span className="truncate">
                    {privacy ? `#${idx + 1}` : auto.name}
                  </span>
                  <strong>{redactText(String(auto.count), privacy)}</strong>
                </li>
              ))}
            </ul>
          ) : null}
        </article>

        {/* Col 3 Rows 1-2: Top Models & Active Channels */}
        <article
          className="lxw-cell lxw-anim l-models"
          style={{ "--cell-delay": "220ms" } as React.CSSProperties}
        >
          <div className="lxw-models-section">
            <div className="lxw-metric-eyebrow">
              {t(m.act3ModelsAndChannelsLabel)}
            </div>
            {la.topModels.length > 0 ? (
              <ul className="lxw-rank-list">
                {la.topModels.slice(0, 5).map((model) => (
                  <li
                    className="lxw-rank-row"
                    key={`${model.provider}_${model.name}`}
                  >
                    <span
                      className={`lxw-model-tag ${model.isLocal ? "is-local" : "is-cloud"}`}
                    >
                      {model.isLocal
                        ? t(m.act3ModelTagLocal)
                        : t(m.act3ModelTagCloud)}
                    </span>
                    <span className="lxw-rank-name">{model.name}</span>
                    <span className="lxw-rank-count lxw-sensitive">
                      {redactText(model.count.toLocaleString(), privacy)}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="lxw-empty-hint">{t(m.act3NoModelsYet)}</p>
            )}
          </div>

          <div className="lxw-channels-section min-h-0">
            <div className="lxw-metric-eyebrow">{t(m.act3ChannelsLabel)}</div>
            {/* Five single-line chips (28px each) and four 7px gaps. */}
            <div
              aria-label={t(m.act3ChannelsLabel)}
              className="lxw-channel-chips workspace-scrollbar min-h-0 max-h-[168px] overflow-y-auto overscroll-contain"
              role="region"
              // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- focus the scroll region so keyboard users can reach every channel
              tabIndex={0}
            >
              {la.channelsUsed.length > 0 ? (
                la.channelsUsed.map((ch) => (
                  <span className="lxw-channel-chip max-w-full" key={ch.id}>
                    <span aria-hidden="true" className="lxw-channel-dot" />
                    <span className="[overflow-wrap:anywhere]">
                      {channelLabel(ch.id, ch.label)}
                    </span>
                  </span>
                ))
              ) : (
                <span className="lxw-channel-chip">
                  <span aria-hidden="true" className="lxw-channel-dot" />
                  <span>{t(m.act3NoChannelsYet)}</span>
                </span>
              )}
            </div>
          </div>
        </article>

        {/* Col 1 Rows 2-3: Emerald Vault Hardware Visual */}
        <article
          className="lxw-cell lxw-anim l-vault"
          style={{ "--cell-delay": "150ms" } as React.CSSProperties}
        >
          <ObsidianFolderVisual accent="emerald" active={active} />
          <div className="lxw-metric-block">
            <div className="lxw-metric-eyebrow">
              {t(m.act3KnowledgeEyebrow)}
            </div>
            <div className="lxw-metric-value lxw-sensitive">
              {redactText(
                (
                  kg.memoriesAdded +
                  kg.rulesAdded +
                  kg.docsCreated +
                  kg.livePanelsCreated
                ).toLocaleString(),
                privacy,
              )}
            </div>
            <div className="lxw-metric-label">
              {t(m.act3KnowledgeMemories)} · {t(m.act3KnowledgeDocs)} ·{" "}
              {t(m.act3KnowledgeRules)}
            </div>
          </div>
        </article>

        {/* Col 2 Row 2: Center Emerald Fluted Hero */}
        <article
          className="lxw-cell lxw-anim lxw-hero-cell is-local l-hero"
          style={{ "--cell-delay": "0ms" } as React.CSSProperties}
        >
          <FlutedCanvas
            active={active}
            className="lxw-hero-shader-canvas"
            config={SHADER_PRESETS.local}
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
            <h2 className="lxw-hero-heading">{t(m.act3HeroTitle)}</h2>
            <p className="lxw-hero-copy">{t(m.act3HeroSub)}</p>
          </div>
        </article>

        {/* Col 2-3 Row 3: Period Knowledge Vault + Separate Current Workspace Skills */}
        <article
          className="lxw-cell lxw-anim l-knowledge"
          style={{ "--cell-delay": "270ms" } as React.CSSProperties}
        >
          <div className="lxw-knowledge-grid">
            {[
              { label: t(m.act3KnowledgeMemories), value: kg.memoriesAdded },
              { label: t(m.act3KnowledgeRules), value: kg.rulesAdded },
              { label: t(m.act3KnowledgeDocs), value: kg.docsCreated },
              { label: t(m.act3KnowledgePanels), value: kg.livePanelsCreated },
            ].map((item) => (
              <div className="lxw-knowledge-stat" key={item.label}>
                <div className="lxw-knowledge-num lxw-sensitive">
                  {redactText(item.value.toLocaleString(), privacy)}
                </div>
                <div className="lxw-knowledge-lbl">{item.label}</div>
              </div>
            ))}
          </div>
          <div
            className="lxw-workspace-config-row"
            data-testid="wrapped-enabled-skills-config"
          >
            <span className="lxw-workspace-config-lbl">
              {t(m.act3EnabledSkillsCurrent)}
            </span>
            <strong className="lxw-workspace-config-val lxw-sensitive">
              {redactText(la.enabledSkillsCount.toLocaleString(), privacy)}
            </strong>
          </div>
        </article>
      </div>
    </section>
  );
}

/* ==========================================================================
   Act 4: Data-Fingerprint Bespoke Wallpaper (Orb -> Revealed)
   ========================================================================== */

export function Act4WallpaperStage({
  active,
  revealed,
  telemetryStep,
  orbPulseSeq,
  orbMorph,
  summary,
  paletteId,
  privacy,
  onSkipOrb,
  onSelectPalette,
  onWallpaperRendererReady,
}: {
  readonly active: boolean;
  readonly revealed: boolean;
  readonly telemetryStep: number;
  readonly orbPulseSeq: number;
  readonly orbMorph: number;
  readonly summary: WrappedSummary;
  readonly paletteId: WrappedPaletteId;
  readonly privacy: boolean;
  readonly onSkipOrb: () => void;
  readonly onSelectPalette: (palette: WrappedPaletteId) => void;
  readonly onWallpaperRendererReady: (
    renderer: FlutedRibbonRenderer | null,
  ) => void;
}) {
  const t = useT();
  const paletteLabel = usePaletteLabel();
  const shaderConfig = deriveWallpaperShaderConfig(
    summary.fingerprint,
    paletteId,
  );

  const telemetryRows = [
    {
      label: t(m.act4TelemetryEvents),
      value: redactText(summary.meta.totalEvents.toLocaleString(), privacy),
    },
    {
      label: t(m.act4TelemetryNight),
      value: privacy
        ? "••%"
        : `${Math.round(summary.fingerprint.nightOwl * 100)}%`,
    },
    {
      label: t(m.act4TelemetryLocal),
      value: privacy
        ? "••%"
        : `${Math.round(summary.fingerprint.localPurity * 100)}%`,
    },
    {
      label: t(m.act4TelemetryCrew),
      value: redactText(String(summary.crew.activeAgentsCount), privacy),
    },
    {
      label: t(m.act4TelemetryAutos),
      value: redactText(
        summary.localAutonomy.automationsExecuted.toLocaleString(),
        privacy,
      ),
    },
    {
      label: t(m.act4TelemetrySeed),
      value: privacy ? "#•.•••" : `#${summary.fingerprint.seed.toFixed(3)}`,
    },
  ];

  return (
    <section
      aria-label={t(m.act4Title)}
      aria-hidden={!active}
      className={`lxw-stage lxw-stage-wallpaper ${active ? "is-active" : ""} ${revealed ? "is-revealed" : ""}`}
      data-testid="wrapped-stage-wallpaper"
      inert={!active}
    >
      {/* Phase B: Full-bleed deterministic fluted wallpaper */}
      <div className="lxw-wallpaper-canvas-layer">
        <FlutedCanvas
          active={active}
          config={shaderConfig}
          onRendererReady={onWallpaperRendererReady}
        />
      </div>

      {/* Phase A: 3D liquid-obsidian Fresnel orb synthesis */}
      <div
        aria-label={t(m.act4SkipHint)}
        className="lxw-orb-canvas-layer"
        data-testid="wrapped-orb-reveal-trigger"
        onClick={onSkipOrb}
        onKeyDown={(e) => {
          if (
            shouldIgnoreWrappedKeyboardEvent(e, {
              allowSelfTarget: e.currentTarget,
            })
          ) {
            return;
          }
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSkipOrb();
          }
        }}
        role="button"
        tabIndex={revealed ? -1 : 0}
      >
        <FresnelOrbCanvas
          active={active && !revealed}
          morph={orbMorph}
          pulseSeq={orbPulseSeq}
        />
        <div className="lxw-orb-skip-hint">{t(m.act4SkipHint)}</div>
      </div>

      <div aria-live="polite" className="lxw-orb-telemetry">
        {telemetryRows.map((row, idx) => (
          <div
            className={`lxw-telemetry-row ${
              idx < telemetryStep
                ? "is-visible"
                : idx === telemetryStep
                  ? "is-current"
                  : ""
            }`}
            key={row.label}
          >
            <span className="lxw-telemetry-val lxw-sensitive">{row.value}</span>
            <span className="lxw-telemetry-lbl">{row.label}</span>
          </div>
        ))}
      </div>

      {/* Spectral Tint Swatches */}
      <div
        aria-label={t(m.act4PaletteAria)}
        className="lxw-wallpaper-swatches"
        data-testid="wrapped-wallpaper-swatches"
      >
        {WRAPPED_PALETTES.map((pid) => (
          <button
            aria-label={paletteLabel(pid)}
            aria-pressed={pid === paletteId}
            className={`lxw-swatch-dot ${pid === paletteId ? "is-active" : ""}`}
            data-testid={`wrapped-swatch-${pid}`}
            key={pid}
            onClick={() => onSelectPalette(pid)}
            style={{ background: PALETTE_SWATCH_COLORS[pid] }}
            title={paletteLabel(pid)}
            type="button"
          />
        ))}
      </div>

      <div className="lxw-wallpaper-caption">
        <h2 className="lxw-wallpaper-title">{t(m.act4Title)}</h2>
        <p className="lxw-wallpaper-sub">{t(m.act4Sub)}</p>
      </div>
    </section>
  );
}

/* ==========================================================================
   Act 5: Grand 6x4 Summary Archive (Platinum White)
   ========================================================================== */

export function Act5SummaryStage({
  active,
  summary,
  privacy,
  onSummaryRendererReady,
}: {
  readonly active: boolean;
  readonly summary: WrappedSummary;
  readonly privacy: boolean;
  readonly onSummaryRendererReady: (
    renderer: FlutedRibbonRenderer | null,
  ) => void;
}) {
  const { language, t } = useTranslation();
  const weekdayLabel = useWeekdayLabel();
  const archetypeCopy = useArchetypeCopy();
  const arch = archetypeCopy(summary.crew.archetype.id);
  const installedDisplay = formatInstalledDisplayText(
    summary,
    language,
    privacy,
    t(m.act1InstalledUnknown),
  );
  const pace = computeDailyPace(
    summary.meta.totalEvents,
    summary.meta.activeDays,
  );
  const topAgent = summary.crew.topAgents[0];
  const topAgentName = topAgent ? agentDisplayName(topAgent.name, t) : "—";
  const highlightRoomTitle = summary.crew.highlightRoom
    ? agentDisplayName(summary.crew.highlightRoom.title, t)
    : undefined;
  const pillText = formatPeriodPillText(
    summary.meta.period,
    summary.meta.year,
    t(m.act5PeriodPill30d),
  );

  return (
    <section
      aria-label={t(m.chapterSummary)}
      aria-hidden={!active}
      className={`lxw-stage ${active ? "is-active" : ""}`}
      data-testid="wrapped-stage-summary"
      inert={!active}
    >
      <div className="lxw-grid-summary">
        {/* 1. Installed & Active Days (cols 1-2, rows 1-2) */}
        <article
          className="lxw-cell lxw-anim s-installed"
          style={{ "--cell-delay": "90ms" } as React.CSSProperties}
        >
          <ObsidianFolderVisual accent="crimson" active={active} compact />
          <div className="lxw-metric-block">
            <div className="lxw-metric-eyebrow">
              {t(m.act1InstalledEyebrow)}
            </div>
            <div className="lxw-metric-value lxw-sensitive">
              {installedDisplay}
            </div>
            <div className="lxw-metric-label">
              {t(m.act5ActiveDaysShort)}:{" "}
              <strong className="lxw-sensitive">
                {redactText(String(summary.meta.activeDays), privacy)}
              </strong>
            </div>
          </div>
        </article>

        {/* 2. Messages Exchanged (col 3, row 1) */}
        <article
          className="lxw-cell lxw-anim s-messages"
          style={{ "--cell-delay": "120ms" } as React.CSSProperties}
        >
          <LaunchpadKeycapVisual compact />
          <div className="lxw-metric-block">
            <div className="lxw-metric-value lxw-sensitive">
              {redactText(
                summary.rhythm.totalMessages.toLocaleString(),
                privacy,
              )}
            </div>
            <div className="lxw-metric-label">{t(m.act1MessagesAwakened)}</div>
          </div>
        </article>

        {/* 3. Automations Executed (col 4, row 1) */}
        <article
          className="lxw-cell lxw-anim s-automations"
          style={{ "--cell-delay": "150ms" } as React.CSSProperties}
        >
          <div className="lxw-metric-block">
            <div className="lxw-metric-value lxw-sensitive">
              {redactText(
                summary.localAutonomy.automationsExecuted.toLocaleString(),
                privacy,
              )}
            </div>
            <div className="lxw-metric-label">{t(m.act5AutomationsShort)}</div>
          </div>
        </article>

        {/* 4. Agent Collaborations (col 5, row 1) */}
        <article
          className="lxw-cell lxw-anim s-collabs"
          style={{ "--cell-delay": "180ms" } as React.CSSProperties}
        >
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
          </div>
        </article>

        {/* 5. Peak Hour + Live Analog Clock (col 6, row 1) */}
        <article
          className="lxw-cell lxw-anim s-hour"
          style={{ "--cell-delay": "210ms" } as React.CSSProperties}
        >
          <LiveAnalogClock
            peakHour={summary.rhythm.peakHour}
            privacy={privacy}
          />
          <div className="lxw-metric-block">
            <div className="lxw-metric-value lxw-sensitive">
              {formatPeakHourDisplay(summary, language, privacy)}
            </div>
            <div className="lxw-metric-label">{t(m.act1PeakHourLabel)}</div>
          </div>
        </article>

        {/* 6. Center Medallion (cols 3-4, rows 2-3) */}
        <article
          className="lxw-cell lxw-anim lxw-hero-cell is-summary s-hero"
          style={{ "--cell-delay": "0ms" } as React.CSSProperties}
        >
          <FlutedCanvas
            active={active}
            className="lxw-hero-shader-canvas"
            config={SHADER_PRESETS.summary}
            onRendererReady={onSummaryRendererReady}
          />
          <div className="lxw-summary-medallion">
            <div className="lxw-summary-medallion-logo">
              <LingerXEmblem size={44} />
            </div>
            <div className="lxw-summary-medallion-title">
              <span>{t(m.brandName)}</span>
              <span className="t-silver">{t(m.act5MedallionWrapped)}</span>
            </div>
            <span className="lxw-summary-year-pill">{pillText}</span>
          </div>
        </article>

        {/* 7. Peak Weekday Keyboard (cols 5-6, row 2) */}
        <article
          className="lxw-cell lxw-anim s-day"
          style={{ "--cell-delay": "230ms" } as React.CSSProperties}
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
            <div className="lxw-metric-label">{t(m.act1PeakWeekdayLabel)}</div>
          </div>
        </article>

        {/* 8. Top Agent / Highlight Thread (cols 1-2, row 3) */}
        <article
          className="lxw-cell lxw-anim s-topagent"
          style={{ "--cell-delay": "250ms" } as React.CSSProperties}
        >
          <div className="lxw-metric-block">
            <div className="lxw-metric-eyebrow">{t(m.act5TopAgentShort)}</div>
            <div
              className="lxw-metric-value lxw-sensitive truncate"
              title={privacy || !topAgent ? undefined : topAgentName}
            >
              {topAgent ? (privacy ? t(m.redactedAgent) : topAgentName) : "—"}
            </div>
            {summary.crew.highlightRoom ? (
              <div
                className="lxw-metric-label lxw-sensitive truncate"
                title={privacy ? undefined : highlightRoomTitle}
              >
                {t(m.act5TopRoomShort)}:{" "}
                <strong>
                  {privacy ? t(m.redactedRoom) : highlightRoomTitle}
                </strong>
              </div>
            ) : null}
          </div>
        </article>

        {/* 9. Archetype Obsidian Notebook (cols 5-6, rows 3-4) */}
        <article
          className="lxw-cell lxw-anim s-archetype"
          style={{ "--cell-delay": "280ms" } as React.CSSProperties}
        >
          <ObsidianNotebookVisual active={active} compact />
          <div className="lxw-metric-block">
            <div className="lxw-metric-eyebrow">
              {t(m.act2ArchetypeEyebrow)}
            </div>
            <div className="lxw-metric-value">{arch.title}</div>
            <p className="lxw-metric-desc">{arch.desc}</p>
          </div>
        </article>

        {/* 10. Local-First Purity (col 1, row 4) */}
        <article
          className="lxw-cell lxw-anim s-purity"
          style={{ "--cell-delay": "300ms" } as React.CSSProperties}
        >
          <div className="lxw-metric-block">
            <div className="lxw-metric-value lxw-sensitive">
              {formatLocalPurityDisplay(summary, privacy)}
            </div>
            <div className="lxw-metric-label">{t(m.act5LocalPurityShort)}</div>
          </div>
        </article>

        {/* 11. Best Streak (col 2, row 4) */}
        <article
          className="lxw-cell lxw-anim s-streak"
          style={{ "--cell-delay": "320ms" } as React.CSSProperties}
        >
          <div className="lxw-metric-block">
            <div className="lxw-metric-value lxw-sensitive">
              {redactText(String(summary.meta.longestStreakDays), privacy)}
              <span className="lxw-metric-unit">{t(m.act2StreakUnit)}</span>
            </div>
            <div className="lxw-metric-label">{t(m.act5StreakShort)}</div>
          </div>
        </article>

        {/* 12. Mechanical Stopwatch Daily Pace (col 3, row 4) */}
        <article
          className="lxw-cell lxw-anim s-pace"
          style={{ "--cell-delay": "340ms" } as React.CSSProperties}
        >
          <MechanicalStopwatchVisual paceText={pace} privacy={privacy} />
          <div className="lxw-metric-block">
            <div className="lxw-metric-value lxw-sensitive">
              {redactText(pace, privacy)}
            </div>
            <div className="lxw-metric-label">{t(m.act5DailyPaceShort)}</div>
          </div>
        </article>

        {/* 13. After-Hours Night Watch (col 4, row 4) */}
        <article
          className="lxw-cell lxw-anim s-nightwatch"
          style={{ "--cell-delay": "360ms" } as React.CSSProperties}
        >
          <AfterHoursKeycapsVisual compact />
          <div className="lxw-metric-block">
            <div className="lxw-metric-value lxw-sensitive">
              {redactText(
                summary.rhythm.afterHoursAutonomyCount.toLocaleString(),
                privacy,
              )}
            </div>
            <div className="lxw-metric-label">{t(m.act5AfterHoursShort)}</div>
          </div>
        </article>
      </div>
    </section>
  );
}

/* ==========================================================================
   Web Desktop Wallpaper Preview Modal
   ========================================================================== */

const DESKTOP_PREVIEW_FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

export function DesktopPreviewModal({
  open,
  previewDataUrl,
  paletteId,
  onSelectPalette,
  onSave,
  onClose,
}: {
  readonly open: boolean;
  readonly previewDataUrl: string | null;
  readonly paletteId: WrappedPaletteId;
  readonly onSelectPalette: (palette: WrappedPaletteId) => void;
  readonly onSave: () => void;
  readonly onClose: () => void;
}) {
  const t = useT();
  const paletteLabel = usePaletteLabel();
  const titleId = useId();
  const modalRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const modalEl = modalRef.current;
    if (!modalEl) return;
    if (!modalEl.contains(document.activeElement)) {
      const firstFocusable = modalEl.querySelector<HTMLElement>(
        DESKTOP_PREVIEW_FOCUSABLE_SELECTOR,
      );
      (firstFocusable ?? modalEl).focus({ preventScroll: true });
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onClose();
        return;
      }
      if (event.key === "Tab") {
        const modalEl = modalRef.current;
        if (!modalEl) return;
        const focusables = Array.from(
          modalEl.querySelectorAll<HTMLElement>(
            DESKTOP_PREVIEW_FOCUSABLE_SELECTOR,
          ),
        ).filter(
          (el) =>
            !el.closest("[inert]") && el.getAttribute("aria-hidden") !== "true",
        );
        if (focusables.length === 0) {
          event.preventDefault();
          modalEl.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        if (!active || !modalEl.contains(active) || active === modalEl) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
          return;
        }
        if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus();
          return;
        }
        if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose, open]);

  if (!open) return null;

  return (
    <ModalDialog
      ariaLabel={t(m.desktopModalTitle)}
      className="lxw-modal-dialog"
      closeOnBackdrop
      onClose={onClose}
    >
      <div
        aria-labelledby={titleId}
        className="lxw-desktop-modal"
        data-testid="wrapped-desktop-preview-modal"
        ref={modalRef}
        tabIndex={-1}
      >
        <div className="lxw-desktop-modal-head">
          <div>
            <h2 className="lxw-desktop-modal-title" id={titleId}>
              {t(m.desktopModalTitle)}
            </h2>
            <div className="lxw-desktop-modal-sub">{t(m.desktopModalSub)}</div>
          </div>
          <button
            aria-label={t(m.navClose)}
            className="lxw-icon-btn"
            data-voice-close
            onClick={onClose}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={15} />
          </button>
        </div>

        <div className="lxw-desktop-screen-wrap">
          <div className="lxw-macos-mockup">
            {previewDataUrl ? (
              <img alt={t(m.act4Title)} src={previewDataUrl} />
            ) : null}
            <div className="lxw-macos-menubar">
              <span>LingerX</span>
              <span>2560 × 1440</span>
            </div>
            <div className="lxw-macos-spotlight">
              <LingerXEmblem size={16} />
              <span>{t(m.desktopSpotlightPlaceholder)}</span>
            </div>
            <div aria-hidden="true" className="lxw-macos-dock">
              <Icon icon={LaptopIcon} size={15} />
              <Icon icon={SparklesIcon} size={15} />
              <Icon icon={ShieldCheckIcon} size={15} />
            </div>
          </div>
        </div>

        <div className="lxw-desktop-modal-foot">
          <div className="lxw-palette-pills">
            {WRAPPED_PALETTES.map((pid) => (
              <button
                className={`lxw-palette-pill ${pid === paletteId ? "is-active" : ""}`}
                key={pid}
                onClick={() => onSelectPalette(pid)}
                type="button"
              >
                <i style={{ background: PALETTE_SWATCH_COLORS[pid] }} />
                <span>{paletteLabel(pid)}</span>
              </button>
            ))}
          </div>
          <button className="lxw-ctrl-btn" onClick={onSave} type="button">
            <Icon icon={Download01Icon} size={14} />
            <span>{t(m.btnSaveWallpaper)}</span>
          </button>
        </div>
      </div>
    </ModalDialog>
  );
}
