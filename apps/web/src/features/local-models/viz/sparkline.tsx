import { cn } from "@/lib/cn";

export interface TelemetrySparklineProps {
  /** Primary numeric series plotted as a quiet SVG polyline + translucent area tint. */
  readonly values: readonly (number | null | undefined)[];
  /** Optional secondary series overlaid as a dashed hairline (e.g. Swap on Memory). */
  readonly secondaryValues?: readonly (number | null | undefined)[];
  /** Optional fixed upper bound (e.g. 100 for percentages); defaults to series max. */
  readonly maxValue?: number;
  /** Optional fixed upper bound for the secondary series; defaults to secondary max. */
  readonly secondaryMaxValue?: number;
  /** SVG width in pixels (default 80). */
  readonly width?: number;
  /** SVG height in pixels (default 22). */
  readonly height?: number;
  /** CSS color variable for the primary series (default `var(--telemetry-weights)`). */
  readonly colorVar?: string;
  /** CSS color variable for the secondary overlay (default `var(--telemetry-compressed)`). */
  readonly secondaryColorVar?: string;
  readonly ariaLabel?: string;
  readonly title?: string;
  readonly className?: string;
  readonly testId?: string;
}

function sanitizeSeries(
  raw: readonly (number | null | undefined)[] | undefined,
): number[] {
  if (!raw || raw.length === 0) return [];
  const out: number[] = [];
  for (const entry of raw) {
    if (typeof entry === "number" && Number.isFinite(entry) && entry >= 0) {
      out.push(entry);
    }
  }
  return out;
}

function buildPolyline(
  values: readonly number[],
  width: number,
  height: number,
  explicitMax?: number,
): {
  readonly points: readonly { readonly x: number; readonly y: number }[];
  readonly polyline: string;
  readonly areaPath: string;
} {
  const padX = 1.5;
  const padY = 2;
  const innerW = Math.max(1, width - padX * 2);
  const innerH = Math.max(1, height - padY * 2);

  const seriesMax = values.reduce((acc, v) => (v > acc ? v : acc), 0);
  const peak = Math.max(
    1e-6,
    explicitMax && Number.isFinite(explicitMax) && explicitMax > 0
      ? explicitMax
      : seriesMax > 0
        ? seriesMax
        : 1,
  );

  const points = values.map((value, index) => {
    const x =
      padX +
      (values.length <= 1 ? innerW : (index / (values.length - 1)) * innerW);
    const clamped = Math.min(peak, Math.max(0, value));
    const y = padY + innerH - (clamped / peak) * innerH;
    return { x, y };
  });

  const polyline = points
    .map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
    .join(" ");
  const baselineY = (padY + innerH).toFixed(1);
  const first = points[0];
  const last = points[points.length - 1];
  const areaPath =
    first && last
      ? [
          `M ${first.x.toFixed(1)} ${baselineY}`,
          ...points.map((pt) => `L ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`),
          `L ${last.x.toFixed(1)} ${baselineY}`,
          "Z",
        ].join(" ")
      : "";

  return { points, polyline, areaPath };
}

/**
 * Quiet, zero-dependency inline SVG sparkline aligned with Town editorial
 * stationery rules (no glows, no heavy axes, crisp 1.5px stroke, optional
 * secondary dashed hairline overlay).
 */
export function TelemetrySparkline({
  ariaLabel,
  className,
  colorVar = "var(--telemetry-weights)",
  height = 22,
  maxValue,
  secondaryColorVar = "var(--telemetry-compressed)",
  secondaryMaxValue,
  secondaryValues,
  testId,
  title,
  values,
  width = 80,
}: TelemetrySparklineProps) {
  const primary = sanitizeSeries(values);
  const secondary = sanitizeSeries(secondaryValues);

  if (primary.length < 2) {
    return (
      <svg
        aria-hidden={ariaLabel ? undefined : true}
        aria-label={ariaLabel}
        className={cn("block shrink-0 overflow-visible", className)}
        data-sparkline-empty=""
        data-testid={testId}
        height={height}
        role={ariaLabel ? "img" : undefined}
        viewBox={`0 0 ${width} ${height}`}
        width={width}
      >
        {title ? <title>{title}</title> : null}
        <line
          stroke="hsl(var(--town-border-hover))"
          strokeDasharray="2 2"
          strokeWidth={1}
          x1={1.5}
          x2={Math.max(2, width - 1.5)}
          y1={height - 2}
          y2={height - 2}
        />
      </svg>
    );
  }

  const primaryGeom = buildPolyline(primary, width, height, maxValue);
  const secondaryGeom =
    secondary.length >= 2 && secondary.some((v) => v > 0)
      ? buildPolyline(secondary, width, height, secondaryMaxValue)
      : null;
  const lastPt = primaryGeom.points[primaryGeom.points.length - 1];

  return (
    <svg
      aria-hidden={ariaLabel ? undefined : true}
      aria-label={ariaLabel}
      className={cn("block shrink-0 overflow-visible", className)}
      data-sparkline=""
      data-testid={testId}
      height={height}
      role={ariaLabel ? "img" : undefined}
      viewBox={`0 0 ${width} ${height}`}
      width={width}
    >
      {title ? <title>{title}</title> : null}
      {primaryGeom.areaPath ? (
        <path d={primaryGeom.areaPath} fill={colorVar} fillOpacity={0.11} />
      ) : null}
      {secondaryGeom ? (
        <polyline
          data-sparkline-secondary=""
          fill="none"
          points={secondaryGeom.polyline}
          stroke={secondaryColorVar}
          strokeDasharray="2.5 2"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeOpacity={0.85}
          strokeWidth={1.15}
        />
      ) : null}
      <polyline
        data-sparkline-primary=""
        fill="none"
        points={primaryGeom.polyline}
        stroke={colorVar}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={1.45}
      />
      {lastPt ? (
        <circle cx={lastPt.x} cy={lastPt.y} fill={colorVar} r={1.75} />
      ) : null}
    </svg>
  );
}
