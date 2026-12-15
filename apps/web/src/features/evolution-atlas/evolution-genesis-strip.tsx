import { GitForkIcon } from "@hugeicons/core-free-icons";
import type { KeyboardEvent } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  EVOLUTION_EPOCHS,
  GENESIS_TELEMETRY,
  compareReleaseLabels,
  deriveFormalSpineReleases,
  resolveCurrentVersionTag,
  type EvolutionEpochId,
  type FormalSpineRelease,
} from "./evolution-manifest";
import {
  epochTitleMessage,
  evolutionAtlasMessages as m,
} from "./evolution-atlas.messages";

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
    if (release.label.toLowerCase() === normalizedNow.toLowerCase()) {
      items.push({ ...release, label: normalizedNow, isNow: true });
      matchedExisting = true;
    } else {
      items.push(release);
    }
  }
  if (!matchedExisting) {
    const versionPrefixMatch = /^(v\d+\.\d+)/iu.exec(normalizedNow);
    items.push({
      label: normalizedNow,
      epochId: "craft",
      versionMatch: versionPrefixMatch?.[1]?.toLowerCase(),
      isNow: true,
    });
    items.sort((left, right) => compareReleaseLabels(left.label, right.label));
  }

  const startX = 128;
  const endX = 716;
  const step = items.length > 1 ? (endX - startX) / (items.length - 1) : 0;
  return items.map((item, index) => ({
    ...item,
    x: Math.round(startX + step * index),
  }));
}

const UPSTREAM_SYNC_TICK_X = [
  168, 214, 260, 306, 352, 398, 444, 490, 536, 582, 628, 674, 716,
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
  readonly onJumpEpoch: (epochId: EvolutionEpochId) => void;
  readonly onSelectSpineTick?: (tick: MilestoneTick) => void;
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
  onJumpEpoch,
  onSelectSpineTick,
}: EvolutionGenesisStripProps) {
  const t = useT();
  const spineTicks = buildSpineTicks(currentVersionTag);
  const lastSpineX = spineTicks[spineTicks.length - 1]?.x ?? 716;
  const progressPercent =
    totalLandedCount > 0
      ? Math.round((awakenedCount / totalLandedCount) * 100)
      : 0;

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
        <div className="overflow-hidden rounded-xl border border-border bg-background px-3 py-2.5">
          <div
            className="-mx-1 overflow-x-auto px-1"
            data-testid="evolution-genesis-svg-scroll"
          >
            <svg
              aria-label={t(m.genesisOriginLabel)}
              className="h-[90px] w-full min-w-[780px] select-none"
              preserveAspectRatio="xMidYMid meet"
              viewBox="0 0 860 90"
            >
              {/* Upstream baseline reference rail */}
              <line
                stroke="var(--app-border-strong)"
                strokeDasharray="3 4"
                strokeWidth="1.25"
                x1="28"
                x2="754"
                y1="20"
                y2="20"
              />

              {/* Subtle vertical merge ticks representing upstream syncs */}
              {UPSTREAM_SYNC_TICK_X.map((x) => (
                <line
                  key={x}
                  stroke="var(--app-border-strong)"
                  strokeDasharray="2 3"
                  strokeOpacity="0.65"
                  strokeWidth="1"
                  x1={x}
                  x2={x}
                  y1="20"
                  y2="54"
                />
              ))}

              {/* Upstream genesis anchor */}
              <circle
                cx="24"
                cy="20"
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
                y="13"
              >
                {GENESIS_TELEMETRY.upstreamOriginTag} ·{" "}
                {GENESIS_TELEMETRY.forkBaseCommit}
              </text>

              {/* 45-degree fork inflection from upstream into LingerX spine */}
              <path
                d={`M 28 20 L 74 20 C 92 20, 98 56, 118 56 L ${lastSpineX} 56`}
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
                    x="800"
                    y="38"
                  />
                  <line
                    stroke="var(--app-muted)"
                    strokeDasharray="4 4"
                    strokeOpacity="0.7"
                    strokeWidth="1.5"
                    x1={lastSpineX + 6}
                    x2="824"
                    y1="56"
                    y2="56"
                  />
                  <circle
                    className="fill-transparent transition-opacity group-hover:fill-(--app-ink)/10 group-focus-visible:fill-(--app-ink)/15"
                    cx="830"
                    cy="56"
                    r="14"
                  />
                  <circle
                    cx="830"
                    cy="56"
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
                    x="848"
                    y="78"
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
                const matchesSelected = Boolean(
                  activeNodeVersion &&
                  ((tick.versionMatch &&
                    activeNodeVersion
                      .toLowerCase()
                      .startsWith(tick.versionMatch.toLowerCase())) ||
                    activeNodeVersion.toLowerCase() ===
                      tick.label.toLowerCase()),
                );

                return (
                  <g
                    aria-label={jumpAria}
                    className="group cursor-pointer outline-none"
                    data-active={matchesSelected ? "true" : undefined}
                    data-testid={`evolution-spine-tick-${tick.label}`}
                    key={tick.label}
                    onClick={() => activateTick(tick)}
                    onKeyDown={(event) =>
                      handleSvgButtonKeyDown(event, () => activateTick(tick))
                    }
                    role="button"
                    tabIndex={0}
                  >
                    <title>{jumpAria}</title>
                    {/* Generous hit target + hover/focus halo */}
                    <rect
                      fill="transparent"
                      height="48"
                      rx="6"
                      width="58"
                      x={tick.x - 29}
                      y="38"
                    />
                    <circle
                      className="fill-transparent stroke-transparent transition-all group-hover:fill-(--app-ink)/10 group-focus-visible:stroke-(--app-focus)"
                      cx={tick.x}
                      cy="56"
                      r="11.5"
                      strokeWidth="1.5"
                    />
                    {tick.isNow ? (
                      <>
                        <circle
                          cx={tick.x}
                          cy="56"
                          fill="var(--app-unread)"
                          fillOpacity="0.18"
                          r="9.5"
                        />
                        <circle
                          cx={tick.x}
                          cy="56"
                          fill="var(--app-unread)"
                          r="4.5"
                        />
                        <text
                          data-testid="evolution-now-marker"
                          fill="var(--app-ink)"
                          fontFamily="var(--app-font-mono)"
                          fontSize="10"
                          fontWeight="600"
                          textAnchor="middle"
                          x={tick.x}
                          y="78"
                        >
                          {tickLabelText}
                        </text>
                      </>
                    ) : (
                      <>
                        {matchesSelected ? (
                          <circle
                            cx={tick.x}
                            cy="56"
                            fill="var(--app-ink)"
                            fillOpacity="0.14"
                            r="8"
                          />
                        ) : null}
                        <circle
                          cx={tick.x}
                          cy="56"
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
                          y="78"
                        >
                          {tick.label}
                        </text>
                      </>
                    )}
                  </g>
                );
              })}
            </svg>
          </div>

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
