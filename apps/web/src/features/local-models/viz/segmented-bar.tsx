import "@/app/library-surface.css";
import type { KeyboardEvent } from "react";

import { cn } from "@/lib/cn";

export interface SegmentedBarSegment {
  readonly id: string;
  readonly label: string;
  readonly value: number;
  /** CSS color token or variable, e.g. `var(--telemetry-weights)`. */
  readonly colorVar: string;
  readonly detail?: string;
  readonly hatch?: "compressed" | "free";
  readonly interactive?: boolean;
  readonly title?: string;
  readonly dataAttributes?: Readonly<Record<`data-${string}`, string>>;
}

export interface SegmentedBarMarker {
  readonly id: string;
  readonly label: string;
  readonly value: number;
  readonly tone?: "danger" | "ink" | "warn";
  readonly title?: string;
}

export interface SegmentedBarProps {
  readonly ariaLabel: string;
  readonly className?: string;
  readonly formatValue?: (value: number) => string;
  readonly markers?: readonly SegmentedBarMarker[];
  readonly onSelect?: (segmentId: string) => void;
  readonly role?: "img" | "progressbar";
  readonly valueNow?: number;
  readonly segments: readonly SegmentedBarSegment[];
  readonly selectedId?: string | null;
  readonly showLegend?: boolean;
  readonly size?: "lg" | "md" | "sm";
  readonly total: number;
}

const HEIGHT_CLASS: Record<NonNullable<SegmentedBarProps["size"]>, string> = {
  lg: "h-4 rounded-lg",
  md: "h-2.5 rounded-full",
  sm: "h-1.5 rounded-full",
};

const MARKER_TONE_CLASS: Record<
  NonNullable<SegmentedBarMarker["tone"]>,
  string
> = {
  danger: "bg-telemetry-bad",
  ink: "bg-foreground/80",
  warn: "bg-telemetry-warn",
};

function safeNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Multi-segment horizontal stacked bar with optional vertical threshold
 * markers, hover tooltips, and clickable segment detail selection.
 */
export function SegmentedBar({
  ariaLabel,
  className,
  formatValue,
  markers = [],
  onSelect,
  role = "img",
  segments,
  selectedId = null,
  showLegend = false,
  size = "md",
  total,
  valueNow,
}: SegmentedBarProps) {
  const safeSegments = segments.map((segment) => ({
    ...segment,
    safeValue: safeNonNegative(segment.value),
  }));
  const sum = safeSegments.reduce((acc, seg) => acc + seg.safeValue, 0);
  const denominator = safeNonNegative(total) || sum;
  const hasInteractiveSegments = Boolean(
    onSelect &&
    denominator > 0 &&
    safeSegments.some(
      (segment) =>
        segment.interactive !== false &&
        segment.safeValue > 0 &&
        (segment.safeValue / denominator) * 100 >= 0.2,
    ),
  );

  function handleSegmentKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    segmentId: string,
  ) {
    if (!onSelect) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onSelect(segmentId);
    }
  }

  return (
    <div className={cn("w-full", className)} data-segmented-bar="">
      <div className="relative">
        {hasInteractiveSegments ? (
          <div
            aria-label={ariaLabel}
            aria-valuemax={role === "progressbar" ? 100 : undefined}
            aria-valuemin={role === "progressbar" ? 0 : undefined}
            aria-valuenow={
              role === "progressbar" ? Math.round(valueNow ?? 0) : undefined
            }
            className="sr-only"
            role={role}
          />
        ) : null}
        <div
          aria-label={ariaLabel}
          aria-valuemax={
            !hasInteractiveSegments && role === "progressbar" ? 100 : undefined
          }
          aria-valuemin={
            !hasInteractiveSegments && role === "progressbar" ? 0 : undefined
          }
          aria-valuenow={
            !hasInteractiveSegments && role === "progressbar"
              ? Math.round(valueNow ?? 0)
              : undefined
          }
          className={cn(
            "relative flex w-full overflow-hidden border border-border/60 bg-muted",
            HEIGHT_CLASS[size],
          )}
          role={hasInteractiveSegments ? "group" : role}
        >
          {safeSegments.map((segment) => {
            if (segment.safeValue <= 0 || denominator <= 0) return null;
            const rawPct = (segment.safeValue / denominator) * 100;
            const pct = Math.min(100, Math.max(0, rawPct));
            if (pct < 0.2) return null;
            const formatted = formatValue
              ? formatValue(segment.safeValue)
              : `${pct.toFixed(1)}%`;
            const tooltip =
              segment.title ??
              `${segment.label}: ${formatted} (${pct.toFixed(1)}%)`;
            const isSelected = selectedId === segment.id;
            const canSelect = Boolean(
              onSelect && segment.interactive !== false,
            );
            const segmentStyle = {
              backgroundColor:
                segment.hatch === "free" ? "transparent" : segment.colorVar,
              width: `${pct}%`,
            };
            const baseClass = cn(
              "h-full shrink-0 border-r border-card/80 transition-opacity duration-150 last:border-r-0 motion-reduce:transition-none",
              segment.hatch === "free" && "telemetry-hatch-free",
              segment.hatch === "compressed" && "telemetry-hatch-compressed",
            );

            if (canSelect) {
              return (
                <button
                  {...segment.dataAttributes}
                  aria-label={`${segment.label}: ${formatted}`}
                  aria-pressed={isSelected}
                  className={cn(
                    baseClass,
                    "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    selectedId
                      ? isSelected
                        ? "opacity-100"
                        : "opacity-65 hover:opacity-95"
                      : "opacity-90 hover:opacity-100",
                  )}
                  data-segment-id={segment.id}
                  key={segment.id}
                  onClick={() => onSelect?.(segment.id)}
                  onKeyDown={(event) => handleSegmentKeyDown(event, segment.id)}
                  style={segmentStyle}
                  title={tooltip}
                  type="button"
                />
              );
            }

            return (
              <span
                {...segment.dataAttributes}
                className={baseClass}
                data-segment-id={segment.id}
                key={segment.id}
                style={segmentStyle}
                title={tooltip}
              />
            );
          })}
        </div>

        {markers.map((marker) => {
          const safeVal = safeNonNegative(marker.value);
          if (denominator <= 0 || safeVal <= 0) return null;
          const leftPct = Math.min(
            99.5,
            Math.max(0.5, (safeVal / denominator) * 100),
          );
          const tone = marker.tone ?? "danger";
          return (
            <span
              aria-label={marker.title ?? marker.label}
              className={cn(
                "pointer-events-none absolute -top-0.5 z-20 w-0.5 -translate-x-1/2 rounded-full",
                size === "lg" ? "h-5" : size === "md" ? "h-3.5" : "h-2.5",
                MARKER_TONE_CLASS[tone],
              )}
              data-bar-marker={marker.id}
              key={marker.id}
              role="img"
              style={{ left: `${leftPct}%` }}
              title={marker.title ?? marker.label}
            />
          );
        })}
      </div>

      {showLegend &&
      (markers.length > 0 ||
        safeSegments.some((segment) => segment.safeValue > 0)) ? (
        <div
          className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-[11px] tabular-nums"
          data-segmented-legend=""
        >
          {safeSegments
            .filter((segment) => segment.safeValue > 0)
            .map((segment) => {
              const formatted = formatValue
                ? formatValue(segment.safeValue)
                : String(segment.safeValue);
              const isSelected = selectedId === segment.id;
              const canSelect = Boolean(
                onSelect && segment.interactive !== false,
              );
              const swatch = (
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-2 shrink-0 rounded-[2px] border",
                    segment.hatch === "free"
                      ? "telemetry-hatch-free border-foreground/25"
                      : "border-border/40",
                    segment.hatch === "compressed" &&
                      "telemetry-hatch-compressed",
                  )}
                  style={{
                    backgroundColor:
                      segment.hatch === "free"
                        ? "transparent"
                        : segment.colorVar,
                  }}
                />
              );

              if (canSelect) {
                return (
                  <button
                    aria-pressed={isSelected}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                      isSelected
                        ? "border-foreground/30 bg-muted text-foreground"
                        : "border-transparent bg-muted/45 text-muted-foreground hover:bg-muted/80 hover:text-foreground",
                    )}
                    data-legend-id={segment.id}
                    key={segment.id}
                    onClick={() => onSelect?.(segment.id)}
                    type="button"
                  >
                    {swatch}
                    <span>{segment.label}</span>
                    <span className="font-mono text-foreground">
                      {formatted}
                    </span>
                  </button>
                );
              }

              return (
                <span
                  className="inline-flex items-center gap-1.5 px-1 text-muted-foreground"
                  data-legend-id={segment.id}
                  key={segment.id}
                >
                  {swatch}
                  <span>{segment.label}</span>
                  <span className="font-mono text-foreground">{formatted}</span>
                </span>
              );
            })}

          {markers.map((marker) => (
            <span
              className="inline-flex items-center gap-1.5 px-1 text-muted-foreground"
              data-legend-marker={marker.id}
              key={marker.id}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "h-2.5 w-0.5 rounded-full",
                  MARKER_TONE_CLASS[marker.tone ?? "danger"],
                )}
              />
              <span>{marker.label}</span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
