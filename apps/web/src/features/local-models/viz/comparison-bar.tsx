import { cn } from "@/lib/cn";

export interface ComparisonBarItem {
  readonly id: string;
  readonly label: string;
  readonly value: number;
  readonly max: number;
  readonly displayValue: string;
  /** CSS color variable, e.g. `var(--telemetry-weights)`. */
  readonly colorVar?: string;
  readonly secondaryLabel?: string;
  readonly estimated?: boolean;
}

export interface ComparisonBarProps {
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly compact?: boolean;
  readonly items: readonly ComparisonBarItem[];
}

function clampRatio(value: number, max: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) return 0;
  return Math.min(1, Math.max(0, value / max));
}

/**
 * Compact single or multi-row horizontal meter for prefill/decode tok/s,
 * quality scores (0–100), MoE active fraction, or workload offload proportions.
 */
export function ComparisonBar({
  ariaLabel,
  className,
  compact = false,
  items,
}: ComparisonBarProps) {
  if (items.length === 0) return null;

  return (
    <div
      aria-label={ariaLabel}
      className={cn(compact ? "space-y-1.5" : "space-y-2", className)}
      data-comparison-bar=""
      role={ariaLabel ? "group" : undefined}
    >
      {items.map((item) => {
        const ratio = clampRatio(item.value, item.max);
        const pct = Math.round(ratio * 100);
        return (
          <div
            className="space-y-1"
            data-comparison-item={item.id}
            key={item.id}
          >
            <div className="flex items-baseline justify-between gap-2 text-xs">
              <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                <span className="truncate">{item.label}</span>
                {item.secondaryLabel ? (
                  <span className="shrink-0 text-[11px] text-muted-foreground/75">
                    {item.secondaryLabel}
                  </span>
                ) : null}
              </span>
              <span
                className={cn(
                  "shrink-0 font-mono text-xs tabular-nums",
                  item.estimated
                    ? "text-muted-foreground"
                    : "font-medium text-foreground",
                )}
              >
                {item.displayValue}
              </span>
            </div>
            <div
              aria-label={`${item.label}: ${item.displayValue}`}
              aria-valuemax={100}
              aria-valuemin={0}
              aria-valuenow={pct}
              className={cn(
                "w-full overflow-hidden rounded-full bg-muted",
                compact ? "h-1" : "h-1.5",
              )}
              role="progressbar"
            >
              <div
                className="h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none"
                style={{
                  backgroundColor: item.colorVar ?? "var(--telemetry-weights)",
                  width: ratio > 0 ? `${Math.max(3, pct)}%` : "0%",
                }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}
