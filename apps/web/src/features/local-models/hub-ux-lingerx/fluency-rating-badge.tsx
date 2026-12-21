import { Hint } from "@/features/local-computer/computer-hint";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { LocalModel } from "../local-models-queries";
import { localModelsHubUxMessages as m } from "./hub-ux.messages";
import {
  assessModelFluency,
  fluencyTierLabel,
  type FluencyTier,
} from "./hub-ux-model";

const BAR_HEIGHT_CLASSES = [
  "h-[5px]",
  "h-[7px]",
  "h-[9px]",
  "h-[11px]",
] as const;

const MEASURED_PILL_TONES: Record<FluencyTier, string> = {
  silky:
    "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-app-success",
  smooth: "border-app-info/30 bg-app-info/10 text-app-info",
  moderate:
    "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-app-warning",
  strained:
    "border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] text-app-danger",
};

const BAR_FILL_TONES: Record<FluencyTier, string> = {
  silky: "bg-app-success",
  smooth: "bg-app-info",
  moderate: "bg-app-warning",
  strained: "bg-app-danger",
};

export interface FluencyRatingBadgeProps {
  readonly className?: string;
  /** Compact variant used inside inline quantization dropdown options. */
  readonly compact?: boolean;
  /** Disables tooltip wrapper (useful inside interactive option rows). */
  readonly interactiveTooltip?: boolean;
  readonly model: Pick<
    LocalModel,
    "estimated_tokens_per_second" | "tokens_per_second"
  >;
  readonly simpleMode?: boolean;
}

/**
 * Measured-speed-first 4-tier fluency indicator with a restrained 4-bar signal
 * meter. Measured throughput renders with confident semantic contrast;
 * estimated-only throughput renders visibly dimmed so static estimates never
 * impersonate real benchmarks; missing speed data is omitted quietly.
 */
export function FluencyRatingBadge({
  className,
  compact = false,
  interactiveTooltip = true,
  model,
  simpleMode = false,
}: FluencyRatingBadgeProps) {
  const t = useT();
  const assessment = assessModelFluency(model);
  if (!assessment) return null;

  const tierText = fluencyTierLabel(assessment.tier, t);
  const isMeasured = assessment.source === "measured";

  const label = isMeasured
    ? compact
      ? simpleMode
        ? tierText
        : `${tierText} · ${assessment.formattedSpeed} tok/s`
      : simpleMode
        ? t(m.fluencyMeasuredSimple, { tier: tierText })
        : t(m.fluencyMeasuredExpert, {
            speed: assessment.formattedSpeed,
            tier: tierText,
          })
    : t(m.fluencyEstimatedShort, { tier: tierText });

  const tooltipText = isMeasured
    ? simpleMode
      ? t(m.fluencyMeasuredTooltipSimple)
      : t(m.fluencyMeasuredTooltipExpert, { speed: assessment.formattedSpeed })
    : simpleMode
      ? t(m.fluencyEstimatedTooltipSimple)
      : t(m.fluencyEstimatedTooltipExpert, {
          speed: assessment.formattedSpeed,
        });

  const ariaLabel = isMeasured
    ? simpleMode
      ? t(m.fluencyAriaMeasuredSimple, { tier: tierText })
      : t(m.fluencyAriaMeasuredExpert, {
          speed: assessment.formattedSpeed,
          tier: tierText,
        })
    : simpleMode
      ? t(m.fluencyAriaEstimatedSimple, { tier: tierText })
      : t(m.fluencyAriaEstimatedExpert, {
          speed: assessment.formattedSpeed,
          tier: tierText,
        });

  const badge = (
    <span
      aria-label={ariaLabel}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border font-sans leading-none tabular-nums",
        compact ? "px-1.5 py-0.5 text-[10px]" : "px-2 py-0.5 text-[11px]",
        isMeasured
          ? cn("font-medium", MEASURED_PILL_TONES[assessment.tier])
          : "border-dashed border-border bg-muted/35 font-normal text-muted-foreground",
        className,
      )}
      data-fluency-badge=""
      data-fluency-bars={assessment.bars}
      data-fluency-source={assessment.source}
      data-fluency-tier={assessment.tier}
    >
      <span
        aria-hidden="true"
        className="inline-flex h-[11px] shrink-0 items-end gap-[2px]"
        data-fluency-meter=""
      >
        {BAR_HEIGHT_CLASSES.map((heightClass, index) => {
          const filled = index < assessment.bars;
          return (
            <span
              className={cn(
                "w-[2.5px] rounded-full transition-opacity duration-150 motion-reduce:transition-none",
                heightClass,
                filled
                  ? cn(
                      BAR_FILL_TONES[assessment.tier],
                      !isMeasured && "opacity-55",
                    )
                  : isMeasured
                    ? "bg-current/18"
                    : "bg-foreground/15",
              )}
              key={heightClass}
            />
          );
        })}
      </span>
      <span className={cn(!simpleMode && isMeasured && "tracking-[-0.01em]")}>
        {label}
      </span>
    </span>
  );

  if (!interactiveTooltip) {
    return badge;
  }

  return (
    <Hint align="start" floating placement="top" text={tooltipText}>
      {badge}
    </Hint>
  );
}
