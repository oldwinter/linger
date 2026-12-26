import { type KeyboardEvent, useMemo, useRef, useState } from "react";

import { formatCompactTokens } from "@/components/ui/telemetry-viz";
import { canHandleRovingKey } from "@/lib/roving-key";
import type { TeamHubTenantUsageDailyBucket } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { cn } from "@/lib/cn";

import { usageTelemetryMessages as m } from "./usage-telemetry.messages";
import { normalizeDailyBuckets } from "./usage-telemetry-normalize";

export interface DailyTokenBarChartProps {
  readonly buckets: readonly TeamHubTenantUsageDailyBucket[];
  readonly className?: string;
}

const CHART_WIDTH = 720;
const CHART_HEIGHT = 200;
const PAD_LEFT = 46;
const PAD_RIGHT = 12;
const PAD_TOP = 14;
const PAD_BOTTOM = 26;
const INNER_WIDTH = CHART_WIDTH - PAD_LEFT - PAD_RIGHT;
const INNER_HEIGHT = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;

function formatShortDate(isoDay: string): string {
  if (typeof isoDay !== "string") return "";
  // isoDay is YYYY-MM-DD (UTC).
  const parts = isoDay.split("-");
  if (parts.length !== 3) return isoDay;
  return `${parts[1]}/${parts[2]}`;
}

function niceAxisCeiling(maxValue: number): number {
  if (!Number.isFinite(maxValue) || maxValue <= 0) return 1_000;
  const magnitude = Math.pow(10, Math.floor(Math.log10(maxValue)));
  const normalized = maxValue / magnitude;
  if (normalized <= 1.2) return 1.2 * magnitude;
  if (normalized <= 2) return 2 * magnitude;
  if (normalized <= 5) return 5 * magnitude;
  return 10 * magnitude;
}

/**
 * Pure SVG stacked daily token chart using Town Nature tokens (`Local`,
 * `Cloud Cached`, `Cloud Uncached`, `Output`) with hover/focus crosshair
 * inspection and zero external charting dependencies.
 */
export function DailyTokenBarChart({
  buckets,
  className,
}: DailyTokenBarChartProps) {
  const t = useT();
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const [rovingIndex, setRovingIndex] = useState<number>(0);
  const barRefs = useRef<Array<SVGGElement | null>>([]);

  const seriesMeta = useMemo(
    () => [
      {
        color: "var(--telemetry-weights)",
        id: "local",
        label: t(m.seriesLocal),
      },
      {
        color: "var(--telemetry-kv)",
        id: "cloud-cached",
        label: t(m.seriesCloudCached),
      },
      {
        color: "var(--telemetry-apps)",
        id: "cloud-uncached",
        label: t(m.seriesCloudUncached),
      },
      {
        color: "var(--telemetry-compute)",
        id: "output",
        label: t(m.seriesOutput),
      },
    ],
    [t],
  );

  const safeBuckets = useMemo(() => normalizeDailyBuckets(buckets), [buckets]);

  const totals = useMemo(
    () =>
      safeBuckets.map(
        (b) =>
          b.local_tokens +
          b.cloud_cached_tokens +
          b.cloud_uncached_tokens +
          b.output_tokens,
      ),
    [safeBuckets],
  );
  const rawMax = totals.reduce((acc, v) => Math.max(acc, v), 0);
  const hasFailures = safeBuckets.some((b) => b.failures > 0);
  const ceiling = niceAxisCeiling(rawMax);
  const yTicks = [0, 0.5, 1];

  const count = Math.max(1, safeBuckets.length);
  const slotWidth = INNER_WIDTH / count;
  const isDense = count > 35;
  const barWidth = isDense
    ? Math.max(3, Math.min(8, slotWidth * 0.68))
    : Math.max(4, Math.min(34, slotWidth * (count > 14 ? 0.66 : 0.56)));

  const labelStep = count <= 10 ? 1 : count <= 18 ? 2 : count <= 35 ? 5 : 14;
  const minEndGap =
    labelStep === 1 ? 1 : Math.max(2, Math.ceil(labelStep * 0.6));
  const safeActiveIndex =
    activeIndex !== null && activeIndex >= 0 && activeIndex < safeBuckets.length
      ? activeIndex
      : null;
  const hoveredBucket =
    safeActiveIndex !== null ? (safeBuckets[safeActiveIndex] ?? null) : null;
  const crosshairX =
    safeActiveIndex !== null
      ? Math.min(
          CHART_WIDTH - PAD_RIGHT,
          Math.max(
            PAD_LEFT,
            PAD_LEFT + safeActiveIndex * slotWidth + slotWidth / 2,
          ),
        )
      : null;
  const effectiveRovingIndex =
    safeBuckets.length > 0
      ? Math.max(0, Math.min(rovingIndex, safeBuckets.length - 1))
      : 0;

  function moveFocusToIndex(nextIndex: number) {
    if (safeBuckets.length === 0) return;
    const clamped = Math.max(0, Math.min(nextIndex, safeBuckets.length - 1));
    setRovingIndex(clamped);
    setActiveIndex(clamped);
    barRefs.current[clamped]?.focus();
  }

  function handleBarKeyDown(event: KeyboardEvent<SVGGElement>, index: number) {
    if (!canHandleRovingKey(event.nativeEvent)) return;
    if (safeBuckets.length === 0) return;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      moveFocusToIndex(Math.min(safeBuckets.length - 1, index + 1));
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      moveFocusToIndex(Math.max(0, index - 1));
    } else if (event.key === "Home") {
      event.preventDefault();
      moveFocusToIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveFocusToIndex(safeBuckets.length - 1);
    }
  }

  return (
    <div
      className={cn("w-full", className)}
      data-bucket-count={safeBuckets.length}
      data-testid="daily-token-chart"
    >
      <div className="mb-1.5 flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[11px] text-muted-foreground">
        {seriesMeta.map((series) => (
          <span className="inline-flex items-center gap-1.5" key={series.id}>
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-[2px]"
              style={{ backgroundColor: series.color }}
            />
            <span>{series.label}</span>
          </span>
        ))}
        {hasFailures ? (
          <span
            className="inline-flex items-center gap-1.5"
            data-testid="daily-token-chart-failure-legend"
          >
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-full"
              style={{ backgroundColor: "var(--telemetry-bad)" }}
            />
            <span>{t(m.seriesHasFailures)}</span>
          </span>
        ) : null}
      </div>

      {/* Fixed-height readout slot prevents vertical CLS layout shift on hover/focus. */}
      <div
        className="mb-1.5 flex h-7 items-center justify-end overflow-x-auto"
        data-testid="daily-token-chart-tooltip-slot"
      >
        {hoveredBucket ? (
          <div
            className="inline-flex h-6 shrink-0 items-center gap-x-2.5 whitespace-nowrap rounded-md border border-border bg-muted/60 px-2 text-[11px] text-foreground tabular-nums"
            data-testid="daily-token-chart-tooltip"
          >
            <span className="font-mono text-[10.5px] text-muted-foreground">
              {hoveredBucket.date}
            </span>
            <span className="font-medium">
              {formatCompactTokens(
                hoveredBucket.local_tokens +
                  hoveredBucket.cloud_cached_tokens +
                  hoveredBucket.cloud_uncached_tokens +
                  hoveredBucket.output_tokens,
              )}
            </span>
            <span className="text-muted-foreground">
              {t(m.tooltipRuns, { count: hoveredBucket.runs })}
            </span>
            {hoveredBucket.compactions > 0 ? (
              <span className="text-muted-foreground">
                {t(m.tooltipCompactions, { count: hoveredBucket.compactions })}
              </span>
            ) : null}
            {hoveredBucket.failures > 0 ? (
              <span className="text-app-danger">
                {t(m.tooltipFailures, { count: hoveredBucket.failures })}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="relative w-full overflow-hidden">
        <svg
          aria-label={t(m.dailyChartAria)}
          className="block h-auto w-full select-none"
          onMouseLeave={() => setActiveIndex(null)}
          role={safeBuckets.length > 0 ? "group" : "img"}
          viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
        >
          {/* Horizontal grid hairlines & Y-axis ticks */}
          {yTicks.map((ratio) => {
            const y = PAD_TOP + INNER_HEIGHT * (1 - ratio);
            const value = ceiling * ratio;
            return (
              <g key={ratio}>
                <line
                  stroke="hsl(var(--town-border))"
                  strokeDasharray={ratio === 0 ? undefined : "2 3"}
                  strokeWidth={1}
                  x1={PAD_LEFT}
                  x2={CHART_WIDTH - PAD_RIGHT}
                  y1={y}
                  y2={y}
                />
                <text
                  dominantBaseline="middle"
                  fill="hsl(var(--town-muted-foreground))"
                  fontSize="10"
                  textAnchor="end"
                  x={PAD_LEFT - 6}
                  y={y}
                >
                  {ratio === 0 ? "0" : formatCompactTokens(value)}
                </text>
              </g>
            );
          })}

          {/* Crosshair guide for hovered / focused day, clamped to plot bounds */}
          {crosshairX !== null ? (
            <line
              data-testid="daily-token-chart-crosshair"
              stroke="hsl(var(--town-border-hover))"
              strokeDasharray="2 2"
              strokeWidth={1}
              x1={crosshairX}
              x2={crosshairX}
              y1={PAD_TOP}
              y2={PAD_TOP + INNER_HEIGHT}
            />
          ) : null}

          {/* Stacked day columns */}
          {safeBuckets.map((bucket, index) => {
            const centerX = PAD_LEFT + index * slotWidth + slotWidth / 2;
            const barX = centerX - barWidth / 2;
            const segments = [
              {
                color: "var(--telemetry-weights)",
                id: "local",
                value: bucket.local_tokens,
              },
              {
                color: "var(--telemetry-kv)",
                id: "cloud-cached",
                value: bucket.cloud_cached_tokens,
              },
              {
                color: "var(--telemetry-apps)",
                id: "cloud-uncached",
                value: bucket.cloud_uncached_tokens,
              },
              {
                color: "var(--telemetry-compute)",
                id: "output",
                value: bucket.output_tokens,
              },
            ].filter((seg) => seg.value > 0);

            let cursorY = PAD_TOP + INNER_HEIGHT;
            const lastIndex = safeBuckets.length - 1;
            const showDateLabel =
              index === 0 ||
              index === lastIndex ||
              (index % labelStep === 0 && lastIndex - index >= minEndGap);
            const isHovered = activeIndex === index;
            const isFocused = focusedIndex === index;
            const totalTokens = totals[index] ?? 0;

            return (
              <g
                aria-label={t(a11y.dailyTokenBarAria, {
                  date: bucket.date,
                  tokens: formatCompactTokens(totalTokens),
                })}
                className="cursor-pointer focus:outline-none"
                data-day={bucket.date}
                key={`${bucket.date}-${index}`}
                onBlur={() => {
                  setFocusedIndex(null);
                  setActiveIndex(null);
                }}
                onFocus={() => {
                  setRovingIndex(index);
                  setFocusedIndex(index);
                  setActiveIndex(index);
                }}
                onKeyDown={(event) => handleBarKeyDown(event, index)}
                onMouseEnter={() => setActiveIndex(index)}
                ref={(node) => {
                  barRefs.current[index] = node;
                }}
                role="button"
                tabIndex={index === effectiveRovingIndex ? 0 : -1}
              >
                <rect
                  fill={
                    isHovered ? "hsl(var(--town-muted) / 0.55)" : "transparent"
                  }
                  height={INNER_HEIGHT}
                  rx={isDense ? 1.5 : 3}
                  stroke={isFocused ? "var(--color-ring)" : "none"}
                  strokeWidth={isFocused ? 1.75 : 0}
                  width={Math.max(slotWidth - (isDense ? 0 : 2), barWidth)}
                  x={PAD_LEFT + index * slotWidth + (isDense ? 0 : 1)}
                  y={PAD_TOP}
                />
                {segments.map((seg, segIdx) => {
                  const h = Math.max(1.5, (seg.value / ceiling) * INNER_HEIGHT);
                  const y = Math.max(PAD_TOP, cursorY - h);
                  const clampedH = Math.max(0, cursorY - y);
                  cursorY = y;
                  const isTop = segIdx === segments.length - 1;
                  return (
                    <rect
                      fill={seg.color}
                      height={clampedH}
                      key={seg.id}
                      opacity={activeIndex === null || isHovered ? 0.94 : 0.65}
                      rx={isTop ? (isDense ? 1 : 2) : 0}
                      width={barWidth}
                      x={barX}
                      y={y}
                    />
                  );
                })}
                {bucket.failures > 0 ? (
                  <circle
                    cx={centerX}
                    cy={Math.max(PAD_TOP + 3, cursorY - 5)}
                    data-testid="daily-token-chart-failure-dot"
                    fill="var(--telemetry-bad)"
                    r={isDense ? 1.8 : 2.5}
                  >
                    <title>
                      {t(m.failureDotTitle, {
                        count: bucket.failures,
                        date: bucket.date,
                      })}
                    </title>
                  </circle>
                ) : null}
                {showDateLabel ? (
                  <text
                    data-testid="daily-token-chart-x-tick"
                    fill={
                      isHovered
                        ? "hsl(var(--town-foreground))"
                        : "hsl(var(--town-muted-foreground))"
                    }
                    fontSize="10"
                    textAnchor={
                      index === 0
                        ? "start"
                        : index === lastIndex
                          ? "end"
                          : "middle"
                    }
                    x={
                      index === 0
                        ? Math.max(PAD_LEFT, centerX - barWidth / 2)
                        : index === lastIndex
                          ? Math.min(
                              CHART_WIDTH - PAD_RIGHT,
                              centerX + barWidth / 2,
                            )
                          : centerX
                    }
                    y={CHART_HEIGHT - 8}
                  >
                    {formatShortDate(bucket.date)}
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
