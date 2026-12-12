import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { type CSSProperties, useId, useMemo, useState } from "react";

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
import type { TeamHubUsageUpdatedEvent } from "@/features/teamhub/teamhub-types";
import { toolNameLabel } from "@/features/rooms/runtime-status/runtime-tool-presentation";
import { latestRuntimeUsageEvent } from "@/features/rooms/runtime-status/runtime-presentation-events";
export { latestRuntimeUsageEvent };
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { activityPanelMessages as m } from "./activity-panel.messages";
import type { TurnTelemetrySummary } from "./native-activity-records";

export interface TurnTelemetryHeaderProps {
  readonly liveUsage?: TeamHubUsageUpdatedEvent;
  readonly runCreatedAt?: string;
  readonly telemetry?: TurnTelemetrySummary;
}

/**
 * Builds a TurnTelemetrySummary from a persisted or live `usage.updated`
 * presentation event so live runs and runtimes without local JSONL transcripts
 * render the same telemetry strip and latency waterfall.
 */
export function turnTelemetryFromUsageEvent(
  usageEvent: TeamHubUsageUpdatedEvent,
  options?: {
    readonly compactionCount?: number;
    readonly runCreatedAt?: string;
  },
): TurnTelemetrySummary {
  const counts = usageEvent.cumulative_usage ?? usageEvent.last_usage;
  const input = Math.max(0, counts.input);
  const cacheRead = Math.max(0, counts.cache_read);
  const cacheWrite = Math.max(0, counts.cache_write);
  const output = Math.max(0, counts.output);
  const reasoning = Math.max(0, counts.reasoning ?? 0);
  const totalTokens = input + cacheRead + cacheWrite + output;
  const promptTotal = input + cacheRead + cacheWrite;
  const cacheHitPct =
    promptTotal > 0 ? (cacheRead / promptTotal) * 100 : undefined;

  const lastCounts = usageEvent.last_usage;
  const lastContextUsedTokens =
    Math.max(0, lastCounts.input) +
    Math.max(0, lastCounts.cache_read) +
    Math.max(0, lastCounts.cache_write) +
    Math.max(0, lastCounts.output);

  const contextGrowthSeries = (usageEvent.steps ?? [])
    .map(
      (step) =>
        Math.max(0, step.usage.input) +
        Math.max(0, step.usage.cache_read) +
        Math.max(0, step.usage.cache_write) +
        Math.max(0, step.usage.output),
    )
    .filter((value) => Number.isFinite(value) && value > 0);

  const createdMs = options?.runCreatedAt
    ? Date.parse(options.runCreatedAt)
    : Number.NaN;
  const startedMs = usageEvent.started_at_unix_ms;
  const respondedMs = usageEvent.responded_at_unix_ms;
  const originMs =
    Number.isFinite(createdMs) &&
    startedMs !== undefined &&
    createdMs <= startedMs
      ? createdMs
      : startedMs;
  const totalDurationMs =
    originMs !== undefined &&
    respondedMs !== undefined &&
    respondedMs >= originMs
      ? Math.max(0, respondedMs - originMs)
      : undefined;

  return {
    hasUsage: totalTokens > 0,
    input,
    cacheRead,
    cacheWrite,
    output,
    reasoning,
    totalTokens,
    lastContextUsedTokens,
    ...(cacheHitPct !== undefined ? { cacheHitPct } : {}),
    contextGrowthSeries,
    ...(totalDurationMs !== undefined ? { totalDurationMs } : {}),
    toolCount: Math.max(0, usageEvent.tool_count),
    failedToolCount: Math.max(0, usageEvent.tool_error_count),
    toolTimings: [],
    compactionCount: Math.max(0, options?.compactionCount ?? 0),
  };
}

/**
 * Projects structured turn phase timing intervals (`Queue / Prep`, honest
 * `TTFT` / `First block` / `First item`, `Model decode`, `Tool calls`) from a
 * `usage.updated` presentation event for `LatencyWaterfall`.
 */
export function buildTurnPhaseWaterfallRows(
  t: Translate,
  usageEvent: TeamHubUsageUpdatedEvent | undefined,
  runCreatedAt?: string,
): { readonly rows: readonly LatencyWaterfallRow[]; readonly totalMs: number } {
  if (!usageEvent) return { rows: [], totalMs: 0 };

  const createdMs = runCreatedAt ? Date.parse(runCreatedAt) : Number.NaN;
  const startedMs = usageEvent.started_at_unix_ms;
  const firstItemMs = usageEvent.first_item_at_unix_ms;
  const respondedMs = usageEvent.responded_at_unix_ms;
  const originMs =
    Number.isFinite(createdMs) &&
    startedMs !== undefined &&
    createdMs <= startedMs
      ? createdMs
      : startedMs;

  if (originMs === undefined) {
    return { rows: [], totalMs: 0 };
  }

  const rows: LatencyWaterfallRow[] = [];

  if (
    Number.isFinite(createdMs) &&
    startedMs !== undefined &&
    startedMs > createdMs
  ) {
    const prepMs = startedMs - createdMs;
    rows.push({
      id: "phase-queue-prep",
      label: t(m.turnPhaseQueuePrep),
      offsetMs: 0,
      durationMs: prepMs,
      color: "var(--telemetry-apps)",
      formattedDuration: formatDurationMs(prepMs),
    });
  }

  if (
    startedMs !== undefined &&
    firstItemMs !== undefined &&
    firstItemMs >= startedMs
  ) {
    const firstOutputMs = Math.max(1, firstItemMs - startedMs);
    const firstOutputLabel =
      usageEvent.granularity === "delta"
        ? t(m.turnPhaseTtft)
        : usageEvent.granularity === "block"
          ? t(m.turnPhaseFirstBlock)
          : t(m.turnPhaseFirstItem);
    rows.push({
      id: "phase-first-output",
      label: firstOutputLabel,
      offsetMs: Math.max(0, startedMs - originMs),
      durationMs: firstOutputMs,
      color: "var(--telemetry-compute)",
      formattedDuration: formatDurationMs(firstOutputMs),
    });
  }

  const toolTotalMs = Math.max(0, usageEvent.tool_total_ms ?? 0);
  let stepDecodeMs = 0;
  for (const step of usageEvent.steps ?? []) {
    const stepStart = step.first_item_at_unix_ms ?? step.started_at_unix_ms;
    if (
      stepStart !== undefined &&
      step.responded_at_unix_ms !== undefined &&
      step.responded_at_unix_ms > stepStart
    ) {
      stepDecodeMs += step.responded_at_unix_ms - stepStart;
    }
  }
  const fallbackDecodeMs =
    respondedMs !== undefined &&
    firstItemMs !== undefined &&
    respondedMs > firstItemMs
      ? Math.max(0, respondedMs - firstItemMs - toolTotalMs)
      : respondedMs !== undefined &&
          startedMs !== undefined &&
          firstItemMs === undefined &&
          respondedMs > startedMs
        ? Math.max(0, respondedMs - startedMs - toolTotalMs)
        : 0;
  const decodeMs = stepDecodeMs > 0 ? stepDecodeMs : fallbackDecodeMs;

  if (decodeMs > 0) {
    const decodeOffsetMs = Math.max(
      0,
      (firstItemMs ?? startedMs ?? originMs) - originMs,
    );
    rows.push({
      id: "phase-model-decode",
      label: t(m.turnPhaseModelDecode),
      offsetMs: decodeOffsetMs,
      durationMs: decodeMs,
      color: "var(--telemetry-weights)",
      formattedDuration: formatDurationMs(decodeMs),
    });
  }

  const spanEndMs =
    respondedMs !== undefined && respondedMs >= originMs
      ? respondedMs - originMs
      : 0;

  if (toolTotalMs > 0) {
    const afterDecode =
      rows.length > 0
        ? Math.max(...rows.map((row) => row.offsetMs + row.durationMs))
        : 0;
    const toolOffsetMs =
      spanEndMs > toolTotalMs
        ? Math.min(afterDecode, Math.max(0, spanEndMs - toolTotalMs))
        : afterDecode;
    rows.push({
      id: "phase-tool-calls",
      label: t(m.turnPhaseToolCalls),
      detail:
        usageEvent.tool_count > 0
          ? t(m.turnToolsCount, { count: usageEvent.tool_count })
          : undefined,
      offsetMs: Math.max(0, toolOffsetMs),
      durationMs: toolTotalMs,
      failed: usageEvent.tool_error_count > 0,
      color: "var(--telemetry-kv)",
      formattedDuration: formatDurationMs(toolTotalMs),
    });
  }

  if (rows.length === 0) {
    return { rows: [], totalMs: 0 };
  }

  const maxRowEnd = Math.max(
    ...rows.map((row) => row.offsetMs + row.durationMs),
  );
  return {
    rows,
    totalMs: Math.max(1, spanEndMs, maxRowEnd),
  };
}

/**
 * Sticky compact telemetry strip rendered beneath the Live Activity and
 * Message Activities headers, surfacing token/cache breakdown, phase latency
 * waterfall, Pi KV diagnostics, multi-step context sparkline, compactions,
 * and per-tool timing chips.
 */
export function TurnTelemetryHeader({
  liveUsage,
  runCreatedAt,
  telemetry: explicitTelemetry,
}: TurnTelemetryHeaderProps) {
  const t = useT();
  const waterfallId = useId();
  const [showWaterfall, setShowWaterfall] = useState(false);

  const telemetry = useMemo<TurnTelemetrySummary | undefined>(() => {
    if (!explicitTelemetry && !liveUsage) return undefined;
    if (!explicitTelemetry && liveUsage) {
      return turnTelemetryFromUsageEvent(liveUsage, { runCreatedAt });
    }
    if (!liveUsage) return explicitTelemetry;
    const fromUsage = turnTelemetryFromUsageEvent(liveUsage, {
      compactionCount: explicitTelemetry!.compactionCount,
      runCreatedAt,
    });
    return {
      ...explicitTelemetry!,
      hasUsage: explicitTelemetry!.hasUsage || fromUsage.hasUsage,
      input: explicitTelemetry!.hasUsage
        ? explicitTelemetry!.input
        : fromUsage.input,
      cacheRead: explicitTelemetry!.hasUsage
        ? explicitTelemetry!.cacheRead
        : fromUsage.cacheRead,
      cacheWrite: explicitTelemetry!.hasUsage
        ? explicitTelemetry!.cacheWrite
        : fromUsage.cacheWrite,
      output: explicitTelemetry!.hasUsage
        ? explicitTelemetry!.output
        : fromUsage.output,
      reasoning: explicitTelemetry!.hasUsage
        ? explicitTelemetry!.reasoning
        : fromUsage.reasoning,
      totalTokens: explicitTelemetry!.hasUsage
        ? explicitTelemetry!.totalTokens
        : fromUsage.totalTokens,
      lastContextUsedTokens: explicitTelemetry!.hasUsage
        ? explicitTelemetry!.lastContextUsedTokens
        : fromUsage.lastContextUsedTokens,
      cacheHitPct: explicitTelemetry!.cacheHitPct ?? fromUsage.cacheHitPct,
      contextGrowthSeries:
        explicitTelemetry!.contextGrowthSeries.length >=
        fromUsage.contextGrowthSeries.length
          ? explicitTelemetry!.contextGrowthSeries
          : fromUsage.contextGrowthSeries,
      totalDurationMs:
        explicitTelemetry!.totalDurationMs ?? fromUsage.totalDurationMs,
      toolCount: Math.max(explicitTelemetry!.toolCount, fromUsage.toolCount),
      failedToolCount: Math.max(
        explicitTelemetry!.failedToolCount,
        fromUsage.failedToolCount,
      ),
    };
  }, [explicitTelemetry, liveUsage, runCreatedAt]);

  const phaseWaterfall = useMemo(
    () => buildTurnPhaseWaterfallRows(t, liveUsage, runCreatedAt),
    [liveUsage, runCreatedAt, t],
  );

  if (!telemetry) return null;

  const kvHitRatio =
    liveUsage?.kv_hit_ratio ?? liveUsage?.cumulative_kv_hit_ratio;
  const kvDegradedReason = liveUsage?.kv_degraded_reason;

  const hasAnySignal =
    telemetry.hasUsage ||
    telemetry.totalDurationMs !== undefined ||
    telemetry.toolTimings.length > 0 ||
    telemetry.compactionCount > 0 ||
    phaseWaterfall.rows.length > 0 ||
    kvHitRatio !== undefined ||
    Boolean(kvDegradedReason);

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

  const showSparkline = telemetry.contextGrowthSeries.length >= 2;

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
          {kvDegradedReason ? (
            <span
              className="town-badge h-5 px-1.5 text-[10.5px] text-foreground"
              data-testid="turn-kv-warning-badge"
              style={
                { "--town-badge-dot": "var(--telemetry-warn)" } as CSSProperties
              }
            >
              <span>
                {kvDegradedReason === "kv_cache_evicted"
                  ? t(m.turnKvEvicted)
                  : t(m.turnKvDegraded)}
                {kvHitRatio !== undefined
                  ? ` · ${Math.round(kvHitRatio * 100)}%`
                  : ""}
              </span>
            </span>
          ) : kvHitRatio !== undefined ? (
            <span
              className="text-[11px] text-muted-foreground"
              data-testid="turn-kv-hit-badge"
            >
              {t(m.turnKvHitPct, {
                percent: String(Math.round(kvHitRatio * 100)),
              })}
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

      {phaseWaterfall.rows.length > 0 ? (
        <div
          className="mt-2 rounded-lg border border-border/70 bg-muted/25 p-2"
          data-testid="turn-phase-waterfall"
        >
          <LatencyWaterfall
            ariaLabel={t(m.turnPhaseWaterfallAria)}
            rows={phaseWaterfall.rows}
            totalMs={phaseWaterfall.totalMs}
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
