import { GitForkIcon, PlayIcon } from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";

import { Icon } from "@/components/ui/icon";
import type { AtlasVideoVersionCacheStatus } from "@/features/teamhub/atlas-videos-client";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  EVOLUTION_EPOCHS,
  GENESIS_TELEMETRY,
  compareReleaseLabels,
  deriveFormalSpineReleases,
  formatVersionMinorKey,
  matchesSpineTickVersion,
  resolveCurrentVersionTag,
  type EvolutionEpochId,
  type FormalSpineRelease,
} from "./evolution-manifest";
import {
  epochTitleMessage,
  evolutionAtlasMessages as m,
} from "./evolution-atlas.messages";
import {
  READY_ATLAS_RELEASE_VIDEOS,
  formatReleaseDuration,
  resolveAtlasReleaseVideo,
  resolveAtlasReleaseVideoAvailability,
  type AtlasReleaseVideoAvailability,
  type AtlasReleaseVideoEntry,
} from "./evolution-release-videos";
import {
  evolutionReleaseVideoMessages as vm,
  getReleaseVideoCopy,
} from "./evolution-release-videos.messages";

export interface MilestoneTick {
  readonly x: number;
  readonly label: string;
  readonly epochId: EvolutionEpochId;
  readonly versionMatch?: string;
  readonly focusNodeId?: string;
  readonly isNow?: boolean;
}

export function buildSpineTicks(
  currentVersionTag: string = GENESIS_TELEMETRY.latestReleaseTag,
  formalReleases: readonly FormalSpineRelease[] = deriveFormalSpineReleases(),
): readonly MilestoneTick[] {
  const normalizedNow = resolveCurrentVersionTag(currentVersionTag);
  const items: Omit<MilestoneTick, "x">[] = [];
  let matchedExisting = false;

  for (const release of formalReleases) {
    if (!matchedExisting && matchesSpineTickVersion(normalizedNow, release)) {
      items.push({ ...release, label: normalizedNow, isNow: true });
      matchedExisting = true;
    } else {
      items.push(release);
    }
  }
  if (!matchedExisting) {
    items.push({
      label: normalizedNow,
      epochId: "craft",
      versionMatch: formatVersionMinorKey(normalizedNow) ?? undefined,
      isNow: true,
    });
    items.sort((left, right) => compareReleaseLabels(left.label, right.label));
  }

  const startX = 122;
  const endX = 838;
  const step = items.length > 1 ? (endX - startX) / (items.length - 1) : 0;
  return items.map((item, index) => ({
    ...item,
    x: Math.round(startX + step * index),
  }));
}

/**
 * Extends `buildSpineTicks` with any published ready release film whose minor
 * series is not yet represented in `formalReleases`, so newly published release
 * films remain directly discoverable on the Genesis spine even in pure Web mode.
 */
export function buildSpineTicksWithPublishedFilms(
  currentVersionTag: string = GENESIS_TELEMETRY.latestReleaseTag,
  formalReleases: readonly FormalSpineRelease[] = deriveFormalSpineReleases(),
): readonly MilestoneTick[] {
  const mergedReleases: FormalSpineRelease[] = [...formalReleases];
  const seenMinorKeys = new Set(
    mergedReleases
      .map((entry) => formatVersionMinorKey(entry.versionMatch ?? entry.label))
      .filter((key): key is string => Boolean(key)),
  );
  for (const video of READY_ATLAS_RELEASE_VIDEOS) {
    const minorKey = formatVersionMinorKey(video.version);
    if (!minorKey || seenMinorKeys.has(minorKey)) continue;
    seenMinorKeys.add(minorKey);
    mergedReleases.push({
      label: video.version,
      epochId: "craft",
      versionMatch: minorKey,
    });
  }
  mergedReleases.sort((left, right) =>
    compareReleaseLabels(left.label, right.label),
  );
  return buildSpineTicks(currentVersionTag, mergedReleases);
}

const UPSTREAM_SYNC_TICK_X = [
  168, 214, 260, 306, 352, 398, 444, 490, 536, 582, 628, 674, 720, 766, 812,
];

function handleSvgButtonKeyDown(
  event: KeyboardEvent<SVGGElement>,
  onActivate: () => void,
) {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    onActivate();
  }
}

export interface EvolutionGenesisStripProps {
  readonly awakenedCount: number;
  readonly totalLandedCount: number;
  readonly activeEpochId?: EvolutionEpochId;
  readonly activeNodeVersion?: string;
  readonly visibleEpochIds?: ReadonlySet<EvolutionEpochId>;
  readonly currentVersionTag?: string;
  readonly showHorizon: boolean;
  readonly releaseCacheByVersion?: Readonly<
    Record<string, AtlasVideoVersionCacheStatus>
  >;
  readonly onOpenReleaseVideo?: (version: string) => void;
  readonly onJumpEpoch: (epochId: EvolutionEpochId) => void;
  readonly onSelectSpineTick?: (tick: MilestoneTick) => void;
}

interface HoveredVideoPreview {
  readonly tickX: number;
  readonly entry: AtlasReleaseVideoEntry;
}

/**
 * Architectural fork-origin telemetry header: visually traces the split from
 * `simplexai-labs/linger @ edc9f5de` across upstream syncs into LingerX's
 * 5 evolutionary epochs and personal awakened-capability progress.
 */
export function EvolutionGenesisStrip({
  awakenedCount,
  totalLandedCount,
  activeEpochId,
  activeNodeVersion,
  visibleEpochIds,
  currentVersionTag = GENESIS_TELEMETRY.latestReleaseTag,
  showHorizon,
  releaseCacheByVersion,
  onOpenReleaseVideo,
  onJumpEpoch,
  onSelectSpineTick,
}: EvolutionGenesisStripProps) {
  const t = useT();
  const spineTicks = buildSpineTicksWithPublishedFilms(currentVersionTag);
  const lastSpineX = spineTicks[spineTicks.length - 1]?.x ?? 838;
  const progressPercent =
    totalLandedCount > 0
      ? Math.round((awakenedCount / totalLandedCount) * 100)
      : 0;

  const [hoveredPreview, setHoveredPreview] =
    useState<HoveredVideoPreview | null>(null);
  const closeHoverTimerRef = useRef<number | null>(null);

  const cancelPendingHoverClose = useCallback(() => {
    if (closeHoverTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(closeHoverTimerRef.current);
      closeHoverTimerRef.current = null;
    }
  }, []);

  const openHoverPreview = useCallback(
    (tickX: number, entry: AtlasReleaseVideoEntry) => {
      cancelPendingHoverClose();
      setHoveredPreview({ tickX, entry });
    },
    [cancelPendingHoverClose],
  );

  const scheduleHoverClose = useCallback(() => {
    cancelPendingHoverClose();
    if (typeof window === "undefined") {
      setHoveredPreview(null);
      return;
    }
    closeHoverTimerRef.current = window.setTimeout(() => {
      setHoveredPreview(null);
      closeHoverTimerRef.current = null;
    }, 150);
  }, [cancelPendingHoverClose]);

  useEffect(() => () => cancelPendingHoverClose(), [cancelPendingHoverClose]);

  const activateTick = (tick: MilestoneTick) => {
    if (onSelectSpineTick) {
      onSelectSpineTick(tick);
      return;
    }
    onJumpEpoch(tick.epochId);
  };

  return (
    <section
      aria-label={t(m.genesisOriginLabel)}
      className="rounded-2xl border border-border bg-card shadow-xs"
      data-testid="evolution-genesis-strip"
    >
      <div className="px-4 pt-3.5 pb-3 md:px-5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-foreground">
              <Icon icon={GitForkIcon} size={13} />
            </span>
            <span className="font-mono text-xs font-medium text-foreground">
              {GENESIS_TELEMETRY.upstreamRepo}
            </span>
            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
              @{GENESIS_TELEMETRY.forkBaseCommit}
            </span>
            <span
              aria-hidden="true"
              className="text-xs text-muted-foreground/50"
            >
              →
            </span>
            <span className="font-mono text-xs font-semibold text-foreground">
              {GENESIS_TELEMETRY.forkRepo}
            </span>
          </div>
          <div className="flex items-center gap-2 text-[11px] text-muted-foreground tabular-nums">
            <span>{GENESIS_TELEMETRY.forkBaseDate}</span>
            <span aria-hidden="true" className="text-muted-foreground/40">
              ·
            </span>
            <span>
              {t(m.genesisUpstreamSyncs, {
                count: GENESIS_TELEMETRY.upstreamSyncs,
              })}
            </span>
          </div>
        </div>

        {/* Precision interactive SVG fork & epoch coordinate diagram */}
        <div
          className="relative rounded-xl border border-border bg-background px-3 py-2.5"
          onMouseLeave={scheduleHoverClose}
        >
          <div
            className="-mx-1 overflow-x-auto px-1"
            data-testid="evolution-genesis-svg-scroll"
          >
            <svg
              aria-label={t(m.genesisOriginLabel)}
              className="h-[100px] w-full min-w-[780px] select-none"
              preserveAspectRatio="xMidYMid meet"
              viewBox="0 0 960 100"
            >
              {/* Upstream baseline reference rail */}
              <line
                stroke="var(--app-border-strong)"
                strokeDasharray="3 4"
                strokeWidth="1.25"
                x1="28"
                x2={lastSpineX + 18}
                y1="18"
                y2="18"
              />

              {/* Subtle vertical merge ticks representing upstream syncs */}
              {UPSTREAM_SYNC_TICK_X.map((x) => (
                <line
                  key={x}
                  stroke="var(--app-border-strong)"
                  strokeDasharray="2 3"
                  strokeOpacity="0.6"
                  strokeWidth="1"
                  x1={x}
                  x2={x}
                  y1="18"
                  y2="62"
                />
              ))}

              {/* Upstream genesis anchor */}
              <circle
                cx="24"
                cy="18"
                fill="var(--app-surface)"
                r="4.5"
                stroke="var(--app-muted)"
                strokeWidth="1.5"
              />
              <text
                fill="var(--app-muted)"
                fontFamily="var(--app-font-mono)"
                fontSize="10"
                x="36"
                y="12"
              >
                {GENESIS_TELEMETRY.upstreamOriginTag} ·{" "}
                {GENESIS_TELEMETRY.forkBaseCommit}
              </text>

              {/* 45-degree fork inflection from upstream into LingerX spine */}
              <path
                d={`M 28 18 L 74 18 C 92 18, 98 64, 118 64 L ${lastSpineX} 64`}
                fill="none"
                stroke="var(--app-ink)"
                strokeLinecap="round"
                strokeWidth="2"
              />

              {/* Dashed Horizon extension beyond current main */}
              {showHorizon ? (
                <g
                  aria-label={t(m.genesisHorizonJumpLabel)}
                  className="group cursor-pointer outline-none"
                  data-testid="evolution-spine-tick-horizon"
                  onClick={() => onJumpEpoch("horizon")}
                  onKeyDown={(event) =>
                    handleSvgButtonKeyDown(event, () => onJumpEpoch("horizon"))
                  }
                  role="button"
                  tabIndex={0}
                >
                  <title>{t(m.genesisHorizonJumpLabel)}</title>
                  <rect
                    fill="transparent"
                    height="48"
                    rx="6"
                    width="56"
                    x="894"
                    y="46"
                  />
                  <line
                    stroke="var(--app-muted)"
                    strokeDasharray="4 4"
                    strokeOpacity="0.7"
                    strokeWidth="1.5"
                    x1={lastSpineX + 6}
                    x2="918"
                    y1="64"
                    y2="64"
                  />
                  <circle
                    className="fill-transparent transition-opacity group-hover:fill-(--app-ink)/10 group-focus-visible:fill-(--app-ink)/15"
                    cx="924"
                    cy="64"
                    r="14"
                  />
                  <circle
                    cx="924"
                    cy="64"
                    fill="var(--app-surface)"
                    r={activeEpochId === "horizon" ? "5.5" : "4.5"}
                    stroke={
                      activeEpochId === "horizon"
                        ? "var(--app-ink)"
                        : "var(--app-muted)"
                    }
                    strokeDasharray="2 2"
                    strokeWidth="1.5"
                  />
                  <text
                    className="transition-colors group-hover:fill-(--app-ink)"
                    fill={
                      activeEpochId === "horizon"
                        ? "var(--app-ink)"
                        : "var(--app-muted)"
                    }
                    fontFamily="var(--app-font-sans)"
                    fontSize="10.5"
                    fontWeight={activeEpochId === "horizon" ? "600" : "400"}
                    textAnchor="end"
                    x="948"
                    y="86"
                  >
                    {t(m.genesisHorizonLabel)}
                  </text>
                </g>
              ) : null}

              {/* Interactive LingerX milestone ticks along primary spine */}
              {spineTicks.map((tick) => {
                const tickLabelText = tick.isNow
                  ? `${tick.label} · ${t(m.genesisNowLabel)}`
                  : tick.label;
                const jumpAria = t(m.genesisTickJumpLabel, {
                  epoch: t(epochTitleMessage(tick.epochId)),
                  label: tick.label,
                });
                const matchesSelected = matchesSpineTickVersion(
                  activeNodeVersion,
                  tick,
                );
                const videoEntry = resolveAtlasReleaseVideo(
                  tick.versionMatch ?? tick.label,
                );
                const videoAvailability = videoEntry
                  ? resolveAtlasReleaseVideoAvailability(
                      videoEntry,
                      releaseCacheByVersion,
                    )
                  : null;
                const isVideoReady = videoAvailability === "ready";
                const isVideoUpcoming = videoAvailability === "upcoming";
                const isVideoUpdateRequired =
                  videoAvailability === "daemon_update_required";
                const isVideoCached = Boolean(
                  videoEntry &&
                  isVideoReady &&
                  releaseCacheByVersion?.[videoEntry.version]?.videoCached,
                );
                const videoHovered =
                  hoveredPreview?.entry.version === videoEntry?.version;

                return (
                  <g key={tick.label}>
                    {/* Restrained Release Film micro-badge positioned cleanly above tick */}
                    {videoEntry && isVideoReady && onOpenReleaseVideo ? (
                      <g
                        aria-label={t(vm.tickWatchAria, {
                          version: videoEntry.version,
                          duration: formatReleaseDuration(
                            videoEntry.durationSec,
                          ),
                        })}
                        className="group cursor-pointer outline-none"
                        data-cached={isVideoCached ? "true" : "false"}
                        data-testid={`evolution-spine-video-badge-${videoEntry.version}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          setHoveredPreview(null);
                          onOpenReleaseVideo(videoEntry.version);
                        }}
                        onFocus={() => openHoverPreview(tick.x, videoEntry)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            event.stopPropagation();
                            setHoveredPreview(null);
                            onOpenReleaseVideo(videoEntry.version);
                          }
                        }}
                        onMouseEnter={() =>
                          openHoverPreview(tick.x, videoEntry)
                        }
                        onMouseLeave={scheduleHoverClose}
                        role="button"
                        tabIndex={0}
                      >
                        <title>
                          {t(vm.tickWatchAria, {
                            version: videoEntry.version,
                            duration: formatReleaseDuration(
                              videoEntry.durationSec,
                            ),
                          })}
                        </title>
                        <rect
                          fill="transparent"
                          height="24"
                          rx="8"
                          width="28"
                          x={tick.x - 14}
                          y="26"
                        />
                        <circle
                          cx={tick.x}
                          cy="38"
                          fill={
                            videoHovered
                              ? "var(--app-ink)"
                              : "var(--app-surface)"
                          }
                          r="7.5"
                          stroke={
                            videoHovered
                              ? videoEntry.accentHex
                              : "var(--app-border-strong)"
                          }
                          strokeWidth="1.2"
                        />
                        <polygon
                          fill={
                            videoHovered
                              ? "var(--app-surface)"
                              : "var(--app-ink)"
                          }
                          points={`${tick.x - 2.1},34.7 ${tick.x - 2.1},41.3 ${tick.x + 3.4},38`}
                        />
                        {isVideoCached ? (
                          <circle
                            cx={tick.x + 6}
                            cy="32"
                            fill="var(--app-status-success-text)"
                            r="2.4"
                            stroke="var(--app-surface)"
                            strokeWidth="0.9"
                          />
                        ) : null}
                      </g>
                    ) : null}

                    {/* Ultra-quiet muted indicator for upcoming or daemon-update-required release slots */}
                    {videoEntry &&
                    (isVideoUpcoming || isVideoUpdateRequired) ? (
                      <g
                        aria-label={t(
                          isVideoUpdateRequired
                            ? vm.tickUpdateRequiredAria
                            : vm.tickUpcomingAria,
                          {
                            version: videoEntry.version,
                          },
                        )}
                        className="cursor-default outline-none"
                        data-availability={videoAvailability ?? undefined}
                        data-testid={
                          isVideoUpdateRequired
                            ? `evolution-spine-video-update-required-${videoEntry.version}`
                            : `evolution-spine-video-upcoming-${videoEntry.version}`
                        }
                        onMouseEnter={() =>
                          openHoverPreview(tick.x, videoEntry)
                        }
                        onMouseLeave={scheduleHoverClose}
                      >
                        <title>
                          {t(
                            isVideoUpdateRequired
                              ? vm.tickUpdateRequiredAria
                              : vm.tickUpcomingAria,
                            {
                              version: videoEntry.version,
                            },
                          )}
                        </title>
                        <rect
                          fill="transparent"
                          height="22"
                          rx="8"
                          width="26"
                          x={tick.x - 13}
                          y="27"
                        />
                        <circle
                          cx={tick.x}
                          cy="38"
                          fill="transparent"
                          r="5.5"
                          stroke={
                            isVideoUpdateRequired
                              ? "var(--app-status-warning-text)"
                              : "var(--app-muted)"
                          }
                          strokeDasharray="2 2"
                          strokeOpacity={
                            isVideoUpdateRequired ? "0.85" : "0.65"
                          }
                          strokeWidth="1"
                        />
                      </g>
                    ) : null}

                    {/* Primary interactive milestone tick */}
                    <g
                      aria-label={jumpAria}
                      className="group cursor-pointer outline-none"
                      data-active={matchesSelected ? "true" : undefined}
                      data-testid={`evolution-spine-tick-${tick.label}`}
                      onClick={() => activateTick(tick)}
                      onKeyDown={(event) =>
                        handleSvgButtonKeyDown(event, () => activateTick(tick))
                      }
                      onMouseEnter={() => {
                        if (videoEntry) openHoverPreview(tick.x, videoEntry);
                      }}
                      onMouseLeave={scheduleHoverClose}
                      role="button"
                      tabIndex={0}
                    >
                      <title>{jumpAria}</title>
                      {/* Generous hit target + hover/focus halo */}
                      <rect
                        fill="transparent"
                        height="44"
                        rx="6"
                        width="58"
                        x={tick.x - 29}
                        y="50"
                      />
                      <circle
                        className="fill-transparent stroke-transparent transition-[fill,stroke] duration-(--app-micro-duration) ease-(--app-emphasized-curve) motion-reduce:transition-none group-hover:fill-(--app-ink)/10 group-focus-visible:stroke-(--app-focus)"
                        cx={tick.x}
                        cy="64"
                        r="11.5"
                        strokeWidth="1.5"
                      />
                      {tick.isNow ? (
                        <>
                          <circle
                            cx={tick.x}
                            cy="64"
                            fill="var(--app-unread)"
                            fillOpacity="0.18"
                            r="9.5"
                          />
                          <circle
                            cx={tick.x}
                            cy="64"
                            fill="var(--app-unread)"
                            r="4.5"
                          />
                          <text
                            data-testid="evolution-now-marker"
                            fill="var(--app-ink)"
                            fontFamily="var(--app-font-mono)"
                            fontSize="10"
                            fontWeight="600"
                            textAnchor="start"
                            x={tick.x - 18}
                            y="86"
                          >
                            {tickLabelText}
                          </text>
                        </>
                      ) : (
                        <>
                          {matchesSelected ? (
                            <circle
                              cx={tick.x}
                              cy="64"
                              fill="var(--app-ink)"
                              fillOpacity="0.14"
                              r="8"
                            />
                          ) : null}
                          <circle
                            cx={tick.x}
                            cy="64"
                            fill={
                              matchesSelected
                                ? "var(--app-ink)"
                                : "var(--app-surface)"
                            }
                            r={matchesSelected ? "4.25" : "3.75"}
                            stroke="var(--app-ink)"
                            strokeWidth="1.75"
                          />
                          <text
                            className="transition-colors group-hover:fill-(--app-ink)"
                            fill={
                              matchesSelected
                                ? "var(--app-ink)"
                                : "var(--app-muted)"
                            }
                            fontFamily="var(--app-font-mono)"
                            fontSize="10"
                            fontWeight={matchesSelected ? "600" : "400"}
                            textAnchor="middle"
                            x={tick.x}
                            y="86"
                          >
                            {tick.label}
                          </text>
                        </>
                      )}
                    </g>
                  </g>
                );
              })}
            </svg>
          </div>

          {/* Compact hover preview popover for release films */}
          {hoveredPreview
            ? (() => {
                const hoveredAvailability =
                  resolveAtlasReleaseVideoAvailability(
                    hoveredPreview.entry,
                    releaseCacheByVersion,
                  );
                return (
                  <SpineVideoPreviewPopover
                    availability={hoveredAvailability}
                    cached={Boolean(
                      hoveredAvailability === "ready" &&
                      releaseCacheByVersion?.[hoveredPreview.entry.version]
                        ?.videoCached,
                    )}
                    entry={hoveredPreview.entry}
                    onMouseEnter={cancelPendingHoverClose}
                    onMouseLeave={scheduleHoverClose}
                    onWatch={
                      hoveredAvailability === "ready" && onOpenReleaseVideo
                        ? () => {
                            const targetVersion = hoveredPreview.entry.version;
                            setHoveredPreview(null);
                            onOpenReleaseVideo(targetVersion);
                          }
                        : undefined
                    }
                    tickX={hoveredPreview.tickX}
                  />
                );
              })()
            : null}

          {/* Interactive epoch quick-jump strip */}
          <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border pt-2">
            {EVOLUTION_EPOCHS.filter(
              (epoch) => showHorizon || !epoch.isHorizon,
            ).map((epoch) => {
              const active = activeEpochId === epoch.id;
              const hasVisibleNodes =
                !visibleEpochIds || visibleEpochIds.has(epoch.id);
              return (
                <button
                  aria-current={active ? "true" : undefined}
                  className={cn(
                    "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-[11px] transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none",
                    epoch.isHorizon && "border border-dashed border-border",
                    active
                      ? "bg-muted font-medium text-foreground"
                      : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                    !hasVisibleNodes &&
                      !active &&
                      "opacity-55 hover:opacity-90",
                  )}
                  data-testid={`evolution-epoch-jump-${epoch.id}`}
                  key={epoch.id}
                  onClick={() => onJumpEpoch(epoch.id)}
                  type="button"
                >
                  <span className="font-slab text-[11px] font-semibold text-foreground">
                    {epoch.numeral}
                  </span>
                  <span className="truncate">
                    {t(epochTitleMessage(epoch.id))}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Hairline telemetry strip + personal awakened progress */}
      <div className="grid grid-cols-2 divide-x divide-border border-t border-border md:grid-cols-5">
        <TelemetryMetric
          label={t(m.genesisStatDaysLabel)}
          value={t(m.genesisStatDays, {
            count: GENESIS_TELEMETRY.evolutionDays,
          })}
        />
        <TelemetryMetric
          label={t(m.genesisStatCommitsLabel)}
          value={GENESIS_TELEMETRY.forkExclusiveCommits.toLocaleString()}
        />
        <TelemetryMetric
          label={t(m.genesisStatReleasesLabel)}
          value={String(GENESIS_TELEMETRY.formalReleases)}
        />
        <TelemetryMetric
          label={t(m.genesisStatSyncsLabel)}
          value={String(GENESIS_TELEMETRY.upstreamSyncs)}
        />
        <div
          className="col-span-2 flex flex-col justify-center gap-1.5 border-t border-border px-4 py-2.5 md:col-span-1 md:border-t-0"
          data-testid="evolution-awakened-progress"
        >
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="text-muted-foreground">
              {t(m.awakenedProgress, {
                awakened: awakenedCount,
                total: totalLandedCount,
              })}
            </span>
            <span className="font-mono text-[11px] font-medium text-foreground tabular-nums">
              {progressPercent}%
            </span>
          </div>
          <div
            aria-hidden="true"
            className="h-1 w-full overflow-hidden rounded-full bg-muted"
          >
            <div
              className="h-full rounded-full bg-foreground transition-[width] duration-300 motion-reduce:transition-none"
              style={{ width: `${progressPercent}%` }}
            />
          </div>
        </div>
      </div>
    </section>
  );
}

function TelemetryMetric({
  label,
  value,
}: {
  readonly label: string;
  readonly value: string;
}) {
  return (
    <div className="flex flex-col justify-center px-4 py-2.5">
      <span className="font-mono text-sm font-semibold text-foreground tabular-nums">
        {value}
      </span>
      <span className="text-[11px] text-muted-foreground">{label}</span>
    </div>
  );
}

function SpineVideoPreviewPopover({
  tickX,
  entry,
  availability,
  cached,
  onWatch,
  onMouseEnter,
  onMouseLeave,
}: {
  readonly tickX: number;
  readonly entry: AtlasReleaseVideoEntry;
  readonly availability: AtlasReleaseVideoAvailability;
  readonly cached: boolean;
  readonly onWatch?: () => void;
  readonly onMouseEnter: () => void;
  readonly onMouseLeave: () => void;
}) {
  const t = useT();
  const copy = getReleaseVideoCopy(entry.version, t);
  const baselineLabel =
    entry.baselineVersion === "edc9f5de"
      ? t(vm.baselineUpstreamFork)
      : entry.baselineVersion;
  const clampedPercent = Math.min(Math.max((tickX / 960) * 100, 18), 82);
  const isReady = availability === "ready";
  const isUpdateRequired = availability === "daemon_update_required";
  const detail = isReady
    ? copy.subtitle
    : isUpdateRequired
      ? t(vm.hoverUpdateRequiredNote)
      : t(vm.hoverUpcomingNote);

  return (
    <div
      className="absolute top-[98px] z-50 w-72 max-w-[calc(100%-16px)] -translate-x-1/2 overflow-hidden rounded-xl border border-app-border-strong bg-popover text-foreground shadow-lg"
      data-availability={availability}
      data-testid="evolution-spine-video-preview"
      data-version={entry.version}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      style={{ left: `${clampedPercent}%` }}
    >
      <div
        aria-hidden="true"
        className="h-0.5 w-full"
        style={{ backgroundColor: entry.accentHex }}
      />
      <div className="space-y-2 p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] tabular-nums">
            <span
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: entry.accentHex }}
            />
            <span className="font-semibold text-foreground">
              {entry.version}
            </span>
            <span className="truncate text-muted-foreground">
              {t(vm.hoverBaselineSpan, {
                baseline: baselineLabel,
                version: entry.version,
              })}
            </span>
          </div>
          {isReady ? (
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-secondary-foreground tabular-nums">
              {formatReleaseDuration(entry.durationSec)}
            </span>
          ) : null}
        </div>

        <div className="space-y-0.5">
          <p className="text-xs font-semibold text-foreground">
            {copy.heading}
          </p>
          {detail ? (
            <p className="line-clamp-2 text-[11px] text-muted-foreground">
              {detail}
            </p>
          ) : null}
        </div>

        <div className="flex items-center justify-between gap-2 pt-0.5">
          <span className="inline-flex min-w-0 items-center gap-1.5 text-[10.5px] text-muted-foreground">
            <span
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full"
              style={{
                backgroundColor: isUpdateRequired
                  ? "var(--app-status-warning-text)"
                  : !isReady
                    ? "var(--app-muted)"
                    : cached
                      ? "var(--app-status-success-text)"
                      : entry.accentHex,
              }}
            />
            <span className="truncate">
              {isUpdateRequired
                ? t(vm.hoverUpdateRequiredBadge)
                : !isReady
                  ? t(vm.hoverUpcomingBadge)
                  : cached
                    ? t(vm.hoverCachedBadge)
                    : t(vm.hoverOnDemandBadge)}
            </span>
          </span>

          {isReady && onWatch ? (
            <button
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-app-border-strong bg-foreground px-2 py-1 text-[11px] font-medium text-background transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none"
              data-testid="evolution-spine-preview-watch"
              onClick={onWatch}
              type="button"
            >
              <Icon icon={PlayIcon} size={10} />
              <span>{t(vm.hoverWatchCta)}</span>
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
