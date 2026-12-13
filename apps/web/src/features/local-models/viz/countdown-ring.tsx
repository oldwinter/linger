import { PinIcon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/cn";

export interface CountdownRingProps {
  readonly ariaLabel: string;
  readonly className?: string;
  readonly displayText?: string;
  readonly pinned?: boolean;
  readonly remainingSeconds?: number | null;
  readonly size?: number;
  readonly title?: string;
  readonly tone?: "default" | "ok" | "progress" | "warn";
  readonly totalSeconds?: number;
}

/**
 * Compact 20–24px radial SVG arc showing idle unload / keep-alive countdown
 * (`remainingSeconds / totalSeconds`), or a static pin glyph when pinned.
 */
export function CountdownRing({
  ariaLabel,
  className,
  displayText,
  pinned = false,
  remainingSeconds,
  size = 20,
  title,
  tone = "default",
  totalSeconds,
}: CountdownRingProps) {
  const clampedSize = Math.max(16, Math.min(32, size));
  const strokeWidth = 2;
  const radius = (clampedSize - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;

  const hasRatio =
    !pinned &&
    typeof totalSeconds === "number" &&
    Number.isFinite(totalSeconds) &&
    totalSeconds > 0 &&
    typeof remainingSeconds === "number" &&
    Number.isFinite(remainingSeconds) &&
    remainingSeconds >= 0;

  const ratio = hasRatio
    ? Math.min(1, Math.max(0, remainingSeconds / totalSeconds))
    : 0;
  const dashOffset = circumference * (1 - ratio);

  const effectiveTone =
    tone !== "default" ? tone : hasRatio && ratio <= 0.2 ? "warn" : "default";

  const strokeColor =
    effectiveTone === "warn"
      ? "var(--telemetry-warn)"
      : effectiveTone === "ok"
        ? "var(--telemetry-ok)"
        : "var(--telemetry-weights)";

  return (
    <span
      aria-label={ariaLabel}
      className={cn(
        "inline-flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground",
        className,
      )}
      data-countdown-pinned={pinned ? "true" : undefined}
      data-countdown-ring=""
      role="img"
      title={title ?? ariaLabel}
    >
      {pinned ? (
        <span
          className="inline-flex shrink-0 items-center justify-center rounded-full border border-border bg-muted/60 text-foreground/80"
          style={{ height: clampedSize, width: clampedSize }}
        >
          <Icon
            icon={PinIcon}
            size={Math.max(11, Math.round(clampedSize * 0.55))}
          />
        </span>
      ) : (
        <svg
          aria-hidden="true"
          className="shrink-0 -rotate-90"
          height={clampedSize}
          viewBox={`0 0 ${clampedSize} ${clampedSize}`}
          width={clampedSize}
        >
          <circle
            className="stroke-border"
            cx={clampedSize / 2}
            cy={clampedSize / 2}
            fill="none"
            r={radius}
            strokeWidth={strokeWidth}
          />
          {hasRatio ? (
            <circle
              className="transition-[stroke-dashoffset] duration-200 motion-reduce:transition-none"
              cx={clampedSize / 2}
              cy={clampedSize / 2}
              fill="none"
              r={radius}
              stroke={strokeColor}
              strokeDasharray={circumference}
              strokeDashoffset={dashOffset}
              strokeLinecap="round"
              strokeWidth={strokeWidth}
            />
          ) : null}
        </svg>
      )}
      {displayText ? (
        <span className="whitespace-nowrap font-mono text-[11px] text-foreground/85">
          {displayText}
        </span>
      ) : null}
    </span>
  );
}
