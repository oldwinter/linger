import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { useId, useState } from "react";

import { Icon } from "@/components/ui/icon";
import {
  LatencyWaterfall,
  MicroSparkline,
  SegmentedBar,
  formatCompactTokens,
  formatDurationMs,
  type LatencyWaterfallRow,
  type SegmentedBarSegment,
} from "@/components/ui/telemetry-viz";
import { toolNameLabel } from "@/features/rooms/runtime-status/runtime-tool-presentation";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { activityPanelMessages as m } from "./activity-panel.messages";
import type { TurnTelemetrySummary } from "./native-activity-records";

export interface TurnTelemetryHeaderProps {
  readonly telemetry: TurnTelemetrySummary;
}

/**
 * Sticky compact telemetry strip rendered beneath the Message Activities
 * header, surfacing token/cache breakdown, total turn duration, multi-step
 * context growth sparkline, compaction counts, and per-tool timing chips.
 */
export function TurnTelemetryHeader({ telemetry }: TurnTelemetryHeaderProps) {
  const t = useT();
  const waterfallId = useId();
  const [showWaterfall, setShowWaterfall] = useState(false);

  const hasAnySignal =
    telemetry.hasUsage ||
    telemetry.totalDurationMs !== undefined ||
    telemetry.toolTimings.length > 0 ||
    telemetry.compactionCount > 0;

  if (!hasAnySignal) return null;

  const segments: SegmentedBarSegment[] = telemetry.hasUsage
    ? [
        {
          id: "cache-read",
          label: t(m.turnSegmentCacheRead),
          value: telemetry.cacheRead,
          color: "var(--telemetry-weights)",
          formattedValue: formatCompactTokens(telemetry.cacheRead),
        },
        {
          id: "uncached",
          label: t(m.turnSegmentUncached),
          value: telemetry.input,
          color: "var(--telemetry-kv)",
          formattedValue: formatCompactTokens(telemetry.input),
        },
        {
          id: "cache-write",
          label: t(m.turnSegmentCacheWrite),
          value: telemetry.cacheWrite,
          color: "var(--telemetry-apps)",
          formattedValue: formatCompactTokens(telemetry.cacheWrite),
        },
        {
          id: "reply",
          label: t(m.turnSegmentReply),
          value: telemetry.output,
          color: "var(--telemetry-compute)",
          formattedValue: formatCompactTokens(telemetry.output),
        },
      ].filter((segment) => segment.value > 0)
    : [];

  const waterfallRows: LatencyWaterfallRow[] = telemetry.toolTimings.map(
    (timing) => ({
      id: timing.id,
      label: toolNameLabel(timing.name),
      detail: timing.name,
      offsetMs: timing.offsetMs,
      durationMs: timing.durationMs,
      failed: timing.failed,
      color: "var(--telemetry-kv)",
      formattedDuration: formatDurationMs(timing.durationMs),
    }),
  );

  const showSparkline = telemetry.contextGrowthSeries.length >= 3;

  return (
    <section
      aria-label={t(m.turnTelemetryAria)}
      className="shrink-0 border-b border-border bg-card px-4 py-2.5 text-xs"
      data-testid="turn-telemetry-header"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11.5px] text-muted-foreground tabular-nums">
          {telemetry.hasUsage ? (
            <span className="font-medium text-foreground">
              {t(m.turnTokensCount, {
                tokens: formatCompactTokens(telemetry.totalTokens),
              })}
            </span>
          ) : null}
          {telemetry.hasUsage && telemetry.cacheHitPct !== undefined ? (
            <span>
              {t(m.turnCacheHit, {
                percent: String(Math.round(telemetry.cacheHitPct)),
              })}
            </span>
          ) : null}
          {telemetry.totalDurationMs !== undefined ? (
            <span className="font-mono text-[11px] text-foreground">
              {formatDurationMs(telemetry.totalDurationMs)}
            </span>
          ) : null}
          {telemetry.toolCount > 0 ? (
            <span>
              {t(m.turnToolsCount, { count: telemetry.toolCount })}
              {telemetry.failedToolCount > 0 ? (
                <span className="text-app-danger">
                  {" · "}
                  {t(m.turnFailedCount, { count: telemetry.failedToolCount })}
                </span>
              ) : null}
            </span>
          ) : null}
          {telemetry.compactionCount > 0 ? (
            <span className="inline-flex items-center gap-1 rounded-[4px] bg-muted px-1.5 py-0.5 text-[10.5px] text-secondary-foreground">
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full"
                style={{ backgroundColor: "var(--telemetry-compressed)" }}
              />
              {t(m.turnCompactionsCount, { count: telemetry.compactionCount })}
            </span>
          ) : null}
        </div>

        {showSparkline ? (
          <MicroSparkline
            ariaLabel={t(m.turnContextGrowthAria, {
              steps: String(telemetry.contextGrowthSeries.length),
            })}
            height={18}
            maxValue={telemetry.contextWindow}
            values={telemetry.contextGrowthSeries}
            width={80}
          />
        ) : null}
      </div>

      {segments.length > 0 ? (
        <div className="mt-2">
          <SegmentedBar
            ariaLabel={t(m.turnTokenBarAria)}
            height="xs"
            segments={segments}
            showLegend
          />
        </div>
      ) : null}

      {telemetry.toolTimings.length > 0 ? (
        <div className="mt-2 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {telemetry.toolTimings.slice(0, 6).map((timing) => (
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-[4px] bg-muted px-1.5 py-0.5 text-[10.5px] tabular-nums",
                  timing.failed
                    ? "text-app-danger"
                    : "text-secondary-foreground",
                )}
                data-testid="turn-tool-duration-chip"
                key={timing.id}
                title={timing.name}
              >
                <span className="max-w-[112px] truncate">
                  {toolNameLabel(timing.name)}
                </span>
                <span className="font-mono text-[10px] text-muted-foreground">
                  {formatDurationMs(timing.durationMs)}
                </span>
              </span>
            ))}
            {telemetry.toolTimings.length >= 2 ? (
              <button
                aria-controls={waterfallId}
                aria-expanded={showWaterfall}
                className="inline-flex cursor-pointer items-center gap-0.5 rounded px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
                data-voice-close={showWaterfall ? "" : undefined}
                onClick={() => setShowWaterfall((prev) => !prev)}
                type="button"
              >
                <span>
                  {showWaterfall
                    ? t(m.turnWaterfallHide)
                    : t(m.turnWaterfallShow)}
                </span>
                <Icon
                  className={cn(
                    "transition-transform duration-150 motion-reduce:transition-none",
                    showWaterfall && "rotate-180",
                  )}
                  icon={ArrowDown01Icon}
                  size={11}
                />
              </button>
            ) : null}
          </div>

          {showWaterfall ? (
            <div
              className="rounded-lg border border-border/70 bg-muted/30 p-2"
              id={waterfallId}
            >
              <LatencyWaterfall
                ariaLabel={t(m.turnWaterfallAria)}
                rows={waterfallRows}
                totalMs={telemetry.totalDurationMs}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
