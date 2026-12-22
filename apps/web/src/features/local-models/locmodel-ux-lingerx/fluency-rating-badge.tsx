import { Hint } from "@/features/local-computer/computer-hint";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { useCheckupInterfaceMode } from "../health-checkup/checkup-command-copy";
import type { LocalModelsView } from "../local-models-queries";
import type { ModelEntry } from "../local-models-rules";
import {
  classifyModelFluency,
  formatCompactMeasuredSpeed,
  type ModelFluencyTier,
} from "./fluency-rating";
import { localModelsUxMessages as ux } from "./local-models-ux.messages";

const TIER_STYLES: Readonly<
  Record<
    ModelFluencyTier,
    { readonly badge: string; readonly barActive: string }
  >
> = {
  silky: {
    badge:
      "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-app-success",
    barActive: "bg-app-success",
  },
  smooth: {
    badge:
      "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-app-success",
    barActive: "bg-app-success",
  },
  moderate: {
    badge:
      "border-[var(--app-status-info-border)] bg-[var(--app-status-info-surface)] text-app-info",
    barActive: "bg-app-info",
  },
  strained: {
    badge:
      "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-app-warning",
    barActive: "bg-app-warning",
  },
  too_large: {
    badge: "border-border/70 bg-muted/60 text-muted-foreground",
    barActive: "bg-muted-foreground/40",
  },
};

const BAR_HEIGHTS = ["h-1.5", "h-2", "h-2.5", "h-3"] as const;

export function FluencyRatingBadge({
  entry,
  view,
}: {
  readonly entry: ModelEntry;
  readonly view: LocalModelsView;
}) {
  const t = useT();
  const isSimpleMode = useCheckupInterfaceMode()?.simple === true;
  const assessment = classifyModelFluency(entry, view);
  if (!assessment) return null;

  const tone = TIER_STYLES[assessment.tier];

  const tierLabel =
    assessment.tier === "silky"
      ? t(ux.fluencyTierSilky)
      : assessment.tier === "smooth"
        ? t(ux.fluencyTierSmooth)
        : assessment.tier === "moderate"
          ? t(ux.fluencyTierModerate)
          : assessment.tier === "strained"
            ? t(ux.fluencyTierStrained)
            : t(ux.fluencyTierTooLarge);

  const badgeNode = (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] leading-none tabular-nums",
        tone.badge,
        assessment.kind === "measured" ? "font-semibold" : "font-medium",
      )}
      data-fluency-kind={assessment.kind}
      data-fluency-rating={assessment.tier}
    >
      <span aria-hidden="true" className="inline-flex items-end gap-[2px]">
        {BAR_HEIGHTS.map((heightClass, index) => (
          <span
            className={cn(
              "w-[3px] rounded-full",
              heightClass,
              index < assessment.bars ? tone.barActive : "bg-current/20",
            )}
            key={heightClass}
          />
        ))}
      </span>
      {assessment.kind === "measured" &&
      assessment.measuredTokS !== undefined ? (
        isSimpleMode ? (
          <span>{t(ux.fluencyMeasuredSimple, { tier: tierLabel })}</span>
        ) : (
          <span className="inline-flex items-center gap-1 font-mono">
            <span>
              {t(ux.fluencyMeasured, {
                value: formatCompactMeasuredSpeed(assessment.measuredTokS),
              })}
            </span>
            <span aria-hidden="true" className="opacity-50">
              ·
            </span>
            <span className="font-sans">{tierLabel}</span>
          </span>
        )
      ) : (
        <span>{tierLabel}</span>
      )}
    </span>
  );

  if (assessment.kind === "measured" && isSimpleMode) {
    return (
      <Hint
        align="start"
        floating
        placement="top"
        text={t(ux.fluencyMeasuredHintSimple)}
      >
        {badgeNode}
      </Hint>
    );
  }

  if (
    assessment.kind !== "measured" &&
    assessment.estimatedTokS !== undefined
  ) {
    return (
      <Hint
        align="start"
        floating
        placement="top"
        text={
          isSimpleMode
            ? t(ux.fluencyEstimatedHintSimple)
            : t(ux.fluencyEstimatedHint, {
                value: formatCompactMeasuredSpeed(assessment.estimatedTokS),
              })
        }
      >
        {badgeNode}
      </Hint>
    );
  }

  return badgeNode;
}
