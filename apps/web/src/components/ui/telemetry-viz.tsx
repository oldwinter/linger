import { cn } from "@/lib/cn";

export type ContextRingState =
  | "exact"
  | "stale_post_compaction"
  | "unavailable";

export interface ContextRingGaugeProps {
  /** Occupancy percentage in [0, 100]; ignored when state is unavailable. */
  readonly percent?: number | null;
  /** Provenance state driving solid vs dashed stroke semantics. */
  readonly state?: ContextRingState;
  /** Optional soft compaction threshold percentage (0..100) for early warning tint. */
  readonly thresholdPct?: number | null;
  /** Outer SVG viewport size in pixels (default 16). */
  readonly size?: number;
  /** Stroke thickness in pixels (default 2). */
  readonly strokeWidth?: number;
  /** Optional accessible label; when omitted the SVG is decorative (aria-hidden). */
  readonly ariaLabel?: string;
  readonly className?: string;
}

export interface SegmentedBarSegment {
  readonly id: string;
  readonly label: string;
  readonly value: number;
  /** CSS color or custom property (e.g. `var(--telemetry-weights)`). */
  readonly color: string;
  readonly formattedValue?: string;
  readonly title?: string;
}

export interface SegmentedBarMarker {
  readonly id: string;
  readonly label: string;
  /** Value on the same scale as segment values / total. */
  readonly value: number;
  readonly title?: string;
}

export interface SegmentedBarProps {
  readonly segments: readonly SegmentedBarSegment[];
  /** Explicit denominator (e.g. context window); defaults to sum of segment values. */
  readonly total?: number;
  readonly markers?: readonly SegmentedBarMarker[];
  readonly height?: "xs" | "sm" | "md";
  /** Renders a crisp dotted outline and softened fill to signal estimated (non-billing) values. */
  readonly dotted?: boolean;
  readonly showLegend?: boolean;
  readonly ariaLabel?: string;
  readonly className?: string;
}

export interface MicroSparklineProps {
  readonly values: readonly number[];
  readonly maxValue?: number;
  readonly thresholdValue?: number;
  readonly width?: number;
  readonly height?: number;
  /** Stroke and area fill color (CSS var or color, default `var(--telemetry-kv)`). */
  readonly color?: string;
  readonly ariaLabel?: string;
  readonly className?: string;
}

export interface LatencyWaterfallRow {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly offsetMs: number;
  readonly durationMs: number;
  readonly color?: string;
  readonly failed?: boolean;
  readonly formattedDuration?: string;
}

export interface LatencyWaterfallProps {
  readonly rows: readonly LatencyWaterfallRow[];
  readonly totalMs?: number;
  readonly maxRows?: number;
  readonly ariaLabel?: string;
  readonly className?: string;
}

const BAR_HEIGHT_CLASS: Record<
  NonNullable<SegmentedBarProps["height"]>,
  string
> = {
  xs: "h-1.5",
  sm: "h-2",
  md: "h-2.5",
};

/** Clamps a finite numeric percentage into [0, 100]. */
export function clampPercentage(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 100) return 100;
  return value;
}

export interface ContextUsageWindowCheckInput {
  readonly input: number;
  readonly cache_read: number;
  readonly cache_write: number;
  readonly output: number;
  readonly context_used_tokens?: number;
}

/**
 * Reports whether a single-step context occupancy reading exceeds
 * `contextWindow` beyond normal binary/decimal window and completion-output
 * tolerances — indicating a multi-step cumulative total was mistakenly reported
 * as latest-step context occupancy.
 */
export function isOverWindowContextUsage(
  usage: ContextUsageWindowCheckInput | null | undefined,
  contextWindow: number | null | undefined,
): boolean {
  if (
    !usage ||
    contextWindow == null ||
    !Number.isFinite(contextWindow) ||
    contextWindow <= 0
  ) {
    return false;
  }
  const input = Math.max(0, usage.input);
  const cacheRead = Math.max(0, usage.cache_read);
  const cacheWrite = Math.max(0, usage.cache_write);
  const output = Math.max(0, usage.output);
  const promptTokens = input + cacheRead + cacheWrite;
  const totalTokens = Math.max(
    promptTokens + output,
    Math.max(0, usage.context_used_tokens ?? 0),
  );
  const promptLimit =
    contextWindow + Math.max(Math.floor(contextWindow / 20), 4096);
  const totalLimit =
    contextWindow + Math.max(Math.floor(contextWindow / 5), 16384);
  return promptTokens > promptLimit || totalTokens > totalLimit;
}

/**
 * Returns true only when a Room Agent telemetry entry reports exact single-step
 * occupancy that is physically plausible within its resolved context window.
 */
export function hasValidExactContextOccupancy(
  entry:
    | {
        readonly availability: ContextRingState;
        readonly context_window?: number | null;
        readonly last_usage?: ContextUsageWindowCheckInput | null;
      }
    | null
    | undefined,
): boolean {
  if (!entry || entry.availability !== "exact" || !entry.last_usage) {
    return false;
  }
  return !isOverWindowContextUsage(entry.last_usage, entry.context_window);
}

/** Formats token counts compactly for telemetry surfaces (e.g. 48.2K, 1.0M). */
export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${millions >= 10 ? millions.toFixed(0) : millions.toFixed(1).replace(/\.0$/u, "")}M`;
  }
  if (tokens >= 10_000) {
    const thousands = tokens / 1_000;
    return `${thousands >= 100 ? Math.round(thousands) : thousands.toFixed(1).replace(/\.0$/u, "")}K`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1).replace(/\.0$/u, "")}K`;
  }
  return Math.round(tokens).toLocaleString("en-US");
}

/** Formats millisecond durations cleanly (e.g. 42ms, 1.8s, 2m 14s). */
export function formatDurationMs(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "0ms";
  if (durationMs < 1_000) {
    return `${Math.round(durationMs)}ms`;
  }
  const seconds = durationMs / 1_000;
  if (seconds < 59.95) {
    return `${seconds >= 10 ? seconds.toFixed(1) : seconds.toFixed(2).replace(/0$/u, "").replace(/\.0$/u, "")}s`;
  }
  const roundedSeconds = Math.round(seconds);
  const mins = Math.floor(roundedSeconds / 60);
  const remSec = roundedSeconds % 60;
  return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
}

/** Resolves the Town semantic stroke color for a context occupancy percentage. */
export function contextOccupancyTone(
  percent: number,
  thresholdPct?: number | null,
): "normal" | "warn" | "bad" {
  const clamped = clampPercentage(percent);
  if (clamped >= 85) return "bad";
  if (
    clamped >= 65 ||
    (thresholdPct != null &&
      Number.isFinite(thresholdPct) &&
      thresholdPct > 0 &&
      clamped >= thresholdPct * 0.9)
  ) {
    return "warn";
  }
  return "normal";
}

function occupancyStrokeColor(
  percent: number,
  thresholdPct?: number | null,
): string {
  switch (contextOccupancyTone(percent, thresholdPct)) {
    case "bad":
      return "var(--telemetry-bad)";
    case "warn":
      return "var(--telemetry-warn)";
    default:
      return "hsl(var(--town-muted-foreground))";
  }
}

/**
 * Whisper-quiet SVG circular context occupancy gauge using Town semantic
 * thresholds. Renders a muted dashed circle when telemetry is unavailable or
 * stale after compaction so unavailable data never fakes 0%.
 */
export function ContextRingGauge({
  ariaLabel,
  className,
  percent,
  size = 16,
  state,
  strokeWidth = 2,
  thresholdPct,
}: ContextRingGaugeProps) {
  const resolvedState: ContextRingState =
    state ??
    (percent == null || !Number.isFinite(percent) ? "unavailable" : "exact");
  const radius = Math.max(1, (size - strokeWidth) / 2);
  const center = size / 2;
  const circumference = 2 * Math.PI * radius;
  const clamped = percent != null ? clampPercentage(percent) : 0;
  const dashOffset = circumference * (1 - clamped / 100);
  const tone =
    resolvedState === "exact"
      ? contextOccupancyTone(clamped, thresholdPct)
      : resolvedState;

  return (
    <svg
      aria-hidden={ariaLabel ? undefined : true}
      aria-label={ariaLabel}
      className={cn("shrink-0", className)}
      data-ring-state={resolvedState}
      data-ring-tone={tone}
      height={size}
      role={ariaLabel ? "img" : undefined}
      viewBox={`0 0 ${size} ${size}`}
      width={size}
    >
      {resolvedState === "unavailable" ? (
        <circle
          cx={center}
          cy={center}
          fill="none"
          r={radius}
          stroke="hsl(var(--town-muted-foreground) / 0.55)"
          strokeDasharray="2 2"
          strokeWidth={strokeWidth}
        />
      ) : resolvedState === "stale_post_compaction" ? (
        <>
          <circle
            cx={center}
            cy={center}
            fill="none"
            r={radius}
            stroke="hsl(var(--town-muted-foreground) / 0.65)"
            strokeDasharray="3 2"
            strokeWidth={strokeWidth}
          />
          <circle
            cx={center}
            cy={center}
            fill="hsl(var(--town-muted-foreground) / 0.8)"
            r={Math.max(1.25, strokeWidth * 0.75)}
          />
        </>
      ) : (
        <>
          <circle
            cx={center}
            cy={center}
            fill="none"
            r={radius}
            stroke="hsl(var(--town-border-hover))"
            strokeWidth={strokeWidth}
          />
          {clamped > 0 ? (
            <circle
              className="transition-[stroke-dashoffset,stroke] duration-200 motion-reduce:transition-none"
              cx={center}
              cy={center}
              fill="none"
              r={radius}
              stroke={occupancyStrokeColor(clamped, thresholdPct)}
              strokeDasharray={circumference}
              strokeDashoffset={dashOffset}
              strokeLinecap="round"
              strokeWidth={strokeWidth}
              transform={`rotate(-90 ${center} ${center})`}
            />
          ) : null}
        </>
      )}
    </svg>
  );
}

/**
 * Horizontal stacked segment bar with optional hairline threshold markers
 * (e.g. Pi soft auto-compaction trigger) and compact tabular-nums legend.
 */
export function SegmentedBar({
  ariaLabel,
  className,
  dotted = false,
  height = "sm",
  markers,
  segments,
  showLegend = false,
  total,
}: SegmentedBarProps) {
  const positiveSegments = segments.filter(
    (segment) => Number.isFinite(segment.value) && segment.value > 0,
  );
  const sumValues = positiveSegments.reduce(
    (acc, segment) => acc + segment.value,
    0,
  );
  const denominator =
    total != null && Number.isFinite(total) && total > 0
      ? Math.max(total, sumValues)
      : sumValues;

  const visibleMarkers = (markers ?? [])
    .filter(
      (marker) =>
        denominator > 0 &&
        Number.isFinite(marker.value) &&
        marker.value > 0 &&
        marker.value < denominator,
    )
    .map((marker) => ({
      ...marker,
      pct: clampPercentage((marker.value / denominator) * 100),
    }));

  return (
    <div className={cn("w-full", className)}>
      <div
        aria-label={ariaLabel}
        className="relative w-full"
        role={ariaLabel ? "img" : undefined}
      >
        <div
          className={cn(
            "flex w-full overflow-hidden rounded-full",
            dotted
              ? "border-[1.5px] border-dotted border-foreground/50 bg-muted/40 p-[1.5px]"
              : "bg-muted",
            dotted ? "h-2.5" : BAR_HEIGHT_CLASS[height],
          )}
          data-bar-variant={dotted ? "dotted" : "solid"}
        >
          {denominator > 0
            ? positiveSegments.map((segment) => {
                const pct = clampPercentage(
                  (segment.value / denominator) * 100,
                );
                return (
                  <span
                    className={cn(
                      "h-full transition-[width] duration-200 first:rounded-l-full last:rounded-r-full motion-reduce:transition-none",
                      dotted && "opacity-85",
                    )}
                    data-segment-id={segment.id}
                    key={segment.id}
                    style={{
                      backgroundColor: segment.color,
                      minWidth: pct > 0 ? "2px" : undefined,
                      width: `${pct}%`,
                    }}
                    title={
                      segment.title ??
                      `${segment.label}: ${segment.formattedValue ?? formatCompactTokens(segment.value)}`
                    }
                  />
                );
              })
            : null}
        </div>
        {visibleMarkers.map((marker) => (
          <span
            className="pointer-events-none absolute top-[-2px] bottom-[-2px] w-px bg-foreground/55"
            data-marker-id={marker.id}
            key={marker.id}
            style={{ left: `${marker.pct}%` }}
            title={marker.title ?? marker.label}
          />
        ))}
      </div>

      {showLegend && segments.length > 0 ? (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] leading-4 text-muted-foreground tabular-nums">
          {segments.map((segment) => (
            <span
              className="inline-flex items-center gap-1.5"
              key={segment.id}
              title={segment.title}
            >
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: segment.color }}
              />
              <span>{segment.label}</span>
              {segment.formattedValue !== undefined ? (
                <span className="font-medium text-foreground">
                  {segment.formattedValue}
                </span>
              ) : null}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Lightweight inline SVG polyline + translucent area sparkline with optional
 * horizontal threshold guide (e.g. step-by-step context growth in a turn).
 */
export function MicroSparkline({
  ariaLabel,
  className,
  color = "var(--telemetry-kv)",
  height = 18,
  maxValue,
  thresholdValue,
  values,
  width = 80,
}: MicroSparklineProps) {
  const finiteValues = values.filter((v) => Number.isFinite(v) && v >= 0);
  if (finiteValues.length < 2) return null;

  const peak = Math.max(
    1,
    maxValue && Number.isFinite(maxValue) ? maxValue : 0,
    thresholdValue && Number.isFinite(thresholdValue) ? thresholdValue : 0,
    ...finiteValues,
  );
  const padX = 2;
  const padY = 2;
  const innerW = Math.max(1, width - padX * 2);
  const innerH = Math.max(1, height - padY * 2);

  const points = finiteValues.map((value, index) => {
    const x =
      padX +
      (finiteValues.length === 1
        ? innerW
        : (index / (finiteValues.length - 1)) * innerW);
    const y = padY + innerH - (value / peak) * innerH;
    return { x, y };
  });

  const polylinePoints = points
    .map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
    .join(" ");
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const baselineY = (padY + innerH).toFixed(1);
  const areaPath = [
    `M ${first.x.toFixed(1)} ${baselineY}`,
    ...points.map((pt) => `L ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`),
    `L ${last.x.toFixed(1)} ${baselineY}`,
    "Z",
  ].join(" ");

  const thresholdY =
    thresholdValue != null &&
    Number.isFinite(thresholdValue) &&
    thresholdValue > 0 &&
    thresholdValue <= peak
      ? padY + innerH - (thresholdValue / peak) * innerH
      : null;

  return (
    <svg
      aria-hidden={ariaLabel ? undefined : true}
      aria-label={ariaLabel}
      className={cn("shrink-0 overflow-visible", className)}
      height={height}
      role={ariaLabel ? "img" : undefined}
      viewBox={`0 0 ${width} ${height}`}
      width={width}
    >
      {thresholdY != null ? (
        <line
          stroke="hsl(var(--town-muted-foreground) / 0.45)"
          strokeDasharray="2 2"
          strokeWidth={1}
          x1={padX}
          x2={width - padX}
          y1={thresholdY}
          y2={thresholdY}
        />
      ) : null}
      <path d={areaPath} fill={color} fillOpacity={0.14} />
      <polyline
        fill="none"
        points={polylinePoints}
        stroke={color}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={1.5}
      />
      <circle cx={last.x} cy={last.y} fill={color} r={1.8} />
    </svg>
  );
}

/**
 * Compact horizontal timing waterfall displaying phase or tool call durations
 * aligned to a common relative timeline with tabular-nums labels.
 */
export function LatencyWaterfall({
  ariaLabel,
  className,
  maxRows = 8,
  rows,
  totalMs,
}: LatencyWaterfallProps) {
  if (rows.length === 0) return null;
  const visibleRows = rows.slice(0, maxRows);
  const finiteNonNeg = (value: number) =>
    Number.isFinite(value) && value > 0 ? value : 0;
  const computedEnd = visibleRows.reduce(
    (acc, row) =>
      Math.max(acc, finiteNonNeg(row.offsetMs) + finiteNonNeg(row.durationMs)),
    0,
  );
  const spanMs = Math.max(
    1,
    totalMs && Number.isFinite(totalMs) && totalMs > 0 ? totalMs : computedEnd,
  );

  return (
    <div
      aria-label={ariaLabel}
      className={cn("space-y-1.5", className)}
      role={ariaLabel ? "list" : undefined}
    >
      {visibleRows.map((row) => {
        const offsetPct = clampPercentage(
          (finiteNonNeg(row.offsetMs) / spanMs) * 100,
        );
        const rawWidthPct = clampPercentage(
          (finiteNonNeg(row.durationMs) / spanMs) * 100,
        );
        const widthPct = Math.min(100 - offsetPct, Math.max(rawWidthPct, 2));
        const fill = row.failed
          ? "var(--telemetry-bad)"
          : (row.color ?? "var(--telemetry-kv)");
        const durationText =
          row.formattedDuration ?? formatDurationMs(row.durationMs);

        return (
          <div
            className="grid grid-cols-[minmax(0,1fr)_minmax(56px,96px)_auto] items-center gap-2 text-[11px] leading-4"
            key={row.id}
            role={ariaLabel ? "listitem" : undefined}
          >
            <span
              className={cn(
                "min-w-0 truncate",
                row.failed ? "text-app-danger" : "text-muted-foreground",
              )}
              title={row.detail ? `${row.label} — ${row.detail}` : row.label}
            >
              {row.label}
            </span>
            <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <span
                className="absolute top-0 bottom-0 rounded-full"
                style={{
                  backgroundColor: fill,
                  left: `${offsetPct}%`,
                  minWidth: "3px",
                  width: `${widthPct}%`,
                }}
              />
            </div>
            <span className="shrink-0 font-mono text-[10.5px] text-foreground tabular-nums">
              {durationText}
            </span>
          </div>
        );
      })}
    </div>
  );
}
