import {
  SparklesIcon,
  SquareLock02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { type KeyboardEvent, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  formatEffectiveSummary,
  formatEffectiveTargetTitle,
} from "./crew-effective-copy";
import type { EffectiveCrewOperationView } from "./crew-effective-plan";
import {
  buildLifeWheelPetals,
  CREW_LIFE_AREA_IDS,
  lifeAreaMessage,
  type CrewLifeAreaEvidenceStatus,
  type CrewLifeWheelArea,
} from "./crew-life-wheel-model";
import type { CrewProposedOperation } from "./crew-model";
import {
  CREW_AREA_CHIP_SELECTED_STYLE,
  CREW_JADE_BADGE_STYLE,
  CREW_JADE_DOT_STYLE,
  CREW_JADE_TEXT_STYLE,
  CREW_PETAL_INSUFFICIENT_STYLE,
  CREW_PETAL_OBSERVED_STYLE,
  CREW_PETAL_SELECTED_STYLE,
} from "./crew-styles";
import { crewMessages as m } from "./crew.messages";

/**
 * Interactive 8-petal "Life wheel · 8 areas" selector with paired text labels,
 * full keyboard navigation, narrow-screen layout, clear selected / unselected /
 * insufficient-evidence indicators, and strict anti-scoring privacy boundaries.
 */
export function CrewLifeWheel({
  disabled = false,
  evidenceByArea,
  generating = false,
  onClearAreas,
  onGenerate,
  onToggleArea,
  orderedAreas = CREW_LIFE_AREA_IDS,
  selectedAreas,
  showGenerateButton = true,
  smallAdjustment,
  smallAdjustmentView,
}: {
  readonly disabled?: boolean;
  readonly evidenceByArea: Readonly<
    Record<CrewLifeWheelArea, CrewLifeAreaEvidenceStatus>
  >;
  readonly generating?: boolean;
  readonly onClearAreas: () => void;
  readonly onGenerate: () => void;
  readonly onToggleArea: (areaId: CrewLifeWheelArea) => void;
  readonly orderedAreas?: readonly CrewLifeWheelArea[];
  readonly selectedAreas: readonly CrewLifeWheelArea[];
  readonly showGenerateButton?: boolean;
  readonly smallAdjustment?: CrewProposedOperation;
  readonly smallAdjustmentView?: EffectiveCrewOperationView;
}) {
  const t = useT();
  const selectedSet = new Set(selectedAreas);
  const [highlightedArea, setHighlightedArea] =
    useState<CrewLifeWheelArea | null>(null);
  const petals = useMemo(
    () => buildLifeWheelPetals(orderedAreas),
    [orderedAreas],
  );
  const highlightedStatusText = (() => {
    if (!highlightedArea) return null;
    const isSelected = selectedSet.has(highlightedArea);
    const statusLabel = isSelected
      ? t(m.lifeWheelStateSelected)
      : evidenceByArea[highlightedArea] === "observed"
        ? t(m.lifeWheelEvidenceObserved)
        : t(m.lifeWheelEvidenceInsufficient);
    return `${t(lifeAreaMessage(highlightedArea))} · ${statusLabel}`;
  })();
  const buttonRefs = useRef<
    Partial<Record<CrewLifeWheelArea, HTMLButtonElement | null>>
  >({});

  function handleChipKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % orderedAreas.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + orderedAreas.length) % orderedAreas.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = orderedAreas.length - 1;
    }
    if (nextIndex !== null) {
      event.preventDefault();
      const targetId = orderedAreas[nextIndex];
      if (targetId) {
        buttonRefs.current[targetId]?.focus();
      }
    }
  }

  return (
    <section
      className="space-y-3 rounded-xl border border-border bg-card p-4"
      data-testid="crew-life-wheel"
    >
      <div className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">
            {t(m.lifeWheelHeading)}
          </h3>
          <span
            className="text-xs font-medium text-muted-foreground tabular-nums"
            data-testid="crew-life-wheel-count"
          >
            {selectedAreas.length > 0
              ? t(m.lifeWheelSelectedCount, { count: selectedAreas.length })
              : t(m.lifeWheelNoneSelected)}
          </span>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t(m.lifeWheelSubtitle)}
        </p>
      </div>

      <div className="flex flex-col items-center gap-3.5 sm:flex-row sm:items-start">
        <div className="flex shrink-0 flex-col items-center gap-1">
          <svg
            aria-hidden="true"
            className="select-none"
            data-testid="crew-life-wheel-svg"
            style={{ height: 168, width: 168 }}
            viewBox="0 0 220 220"
          >
            <circle
              cx="110"
              cy="110"
              fill="none"
              r="96"
              stroke="var(--app-border)"
              strokeDasharray="2 4"
              strokeWidth="1"
            />
            {petals.map((petal) => {
              const isSelected = selectedSet.has(petal.id);
              const isHighlighted = highlightedArea === petal.id;
              const evidence = evidenceByArea[petal.id];
              const label = t(lifeAreaMessage(petal.id));
              const basePetalStyle = isSelected
                ? CREW_PETAL_SELECTED_STYLE
                : evidence === "observed"
                  ? CREW_PETAL_OBSERVED_STYLE
                  : CREW_PETAL_INSUFFICIENT_STYLE;
              const petalStyle = isHighlighted
                ? {
                    ...basePetalStyle,
                    stroke: "var(--town-lake-700)",
                    strokeDasharray: undefined,
                    strokeWidth: 2.6,
                  }
                : basePetalStyle;
              return (
                <g
                  className={cn(
                    "transition-opacity motion-reduce:transition-none",
                    disabled
                      ? "cursor-not-allowed opacity-60"
                      : "cursor-pointer hover:opacity-95",
                  )}
                  data-life-petal={petal.id}
                  data-life-petal-evidence={evidence}
                  data-life-petal-highlighted={isHighlighted ? "true" : "false"}
                  data-life-petal-state={isSelected ? "selected" : "unselected"}
                  key={petal.id}
                  onClick={() => {
                    if (!disabled) onToggleArea(petal.id);
                  }}
                  onMouseEnter={() => setHighlightedArea(petal.id)}
                  onMouseLeave={() =>
                    setHighlightedArea((cur) => (cur === petal.id ? null : cur))
                  }
                >
                  <title>{label}</title>
                  <path d={petal.petalPath} style={petalStyle} />
                  {isSelected ? (
                    <circle
                      cx={petal.dotX}
                      cy={petal.dotY}
                      fill="var(--town-lake-700)"
                      r="4.5"
                    />
                  ) : evidence === "observed" ? (
                    <circle
                      cx={petal.dotX}
                      cy={petal.dotY}
                      fill="var(--app-brand-amber)"
                      r="3"
                    />
                  ) : null}
                </g>
              );
            })}
            <circle
              cx="110"
              cy="110"
              fill="var(--app-surface)"
              r="18"
              stroke="var(--app-border)"
              strokeWidth="1.2"
            />
            <circle
              cx="110"
              cy="110"
              fill={
                selectedAreas.length > 0
                  ? "var(--town-lake-700)"
                  : "var(--app-border)"
              }
              r="5"
            />
          </svg>
          <p
            aria-live="polite"
            className="min-h-4 text-center text-xs font-medium text-muted-foreground"
            data-testid="crew-life-wheel-active-label"
            style={highlightedStatusText ? CREW_JADE_TEXT_STYLE : undefined}
          >
            {highlightedStatusText ?? "\u00A0"}
          </p>
        </div>

        <div
          aria-label={t(m.lifeWheelGroupAria)}
          className="grid w-full min-w-0 flex-1 grid-cols-2 gap-2"
          data-testid="crew-life-wheel-areas"
          role="group"
        >
          {orderedAreas.map((areaId, index) => {
            const isSelected = selectedSet.has(areaId);
            const isHighlighted = highlightedArea === areaId;
            const evidence = evidenceByArea[areaId];
            const isInsufficient = evidence === "insufficient";
            const label = t(lifeAreaMessage(areaId));
            return (
              <button
                aria-pressed={isSelected}
                className={cn(
                  "flex min-w-0 flex-col items-start gap-1 rounded-xl border px-2.5 py-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 motion-reduce:transition-none",
                  isHighlighted && "ring-2 ring-ring",
                  isSelected
                    ? "text-foreground"
                    : isInsufficient
                      ? "border-dashed border-border bg-muted/30 text-foreground hover:bg-muted/40"
                      : "border-border bg-card text-foreground hover:bg-muted/40",
                )}
                data-life-area={areaId}
                data-life-area-evidence={evidence}
                data-life-area-highlighted={isHighlighted ? "true" : "false"}
                data-life-area-state={isSelected ? "selected" : "unselected"}
                disabled={disabled}
                key={areaId}
                onBlur={() =>
                  setHighlightedArea((cur) => (cur === areaId ? null : cur))
                }
                onClick={() => onToggleArea(areaId)}
                onFocus={() => setHighlightedArea(areaId)}
                onKeyDown={(event) => handleChipKeyDown(event, index)}
                onMouseEnter={() => setHighlightedArea(areaId)}
                onMouseLeave={() =>
                  setHighlightedArea((cur) => (cur === areaId ? null : cur))
                }
                ref={(node) => {
                  buttonRefs.current[areaId] = node;
                }}
                style={isSelected ? CREW_AREA_CHIP_SELECTED_STYLE : undefined}
                type="button"
              >
                <div className="flex w-full min-w-0 items-center justify-between gap-1.5">
                  <span className="min-w-0 truncate font-medium">{label}</span>
                  {isSelected ? (
                    <span
                      aria-hidden="true"
                      className="flex size-4 shrink-0 items-center justify-center rounded-full"
                      style={CREW_JADE_BADGE_STYLE}
                    >
                      <Icon icon={Tick02Icon} size={11} />
                    </span>
                  ) : (
                    <span
                      aria-hidden="true"
                      className="size-2 shrink-0 rounded-full border border-border"
                      style={
                        evidence === "observed"
                          ? CREW_JADE_DOT_STYLE
                          : undefined
                      }
                    />
                  )}
                </div>
                <span className="truncate text-xs text-muted-foreground">
                  {isSelected
                    ? t(m.lifeWheelStateSelected)
                    : isInsufficient
                      ? t(m.lifeWheelEvidenceInsufficient)
                      : t(m.lifeWheelEvidenceObserved)}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {smallAdjustment ? (
        <div
          className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs"
          data-testid="crew-life-wheel-small-adjustment"
        >
          <div
            className="inline-flex items-center gap-1 font-medium"
            style={CREW_JADE_TEXT_STYLE}
          >
            <Icon icon={SparklesIcon} size={12} />
            <span>{t(m.lifeWheelSmallAdjustmentHeading)}</span>
            {smallAdjustment.payload.focus_area ? (
              <span
                className="rounded-full px-1.5 py-0.5 text-xs font-medium"
                style={CREW_JADE_BADGE_STYLE}
              >
                {t(lifeAreaMessage(smallAdjustment.payload.focus_area))}
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-foreground [overflow-wrap:anywhere]">
            <span className="font-medium">
              {smallAdjustmentView
                ? formatEffectiveTargetTitle(smallAdjustmentView, t)
                : smallAdjustment.target_label}
            </span>
            {" · "}
            <span>
              {smallAdjustmentView
                ? formatEffectiveSummary(smallAdjustmentView, t)
                : smallAdjustment.after_summary}
            </span>
          </p>
        </div>
      ) : (
        <p
          className="text-xs leading-relaxed text-muted-foreground"
          data-testid="crew-life-wheel-no-evidence"
        >
          {t(m.lifeWheelNoEvidenceHint)}
        </p>
      )}

      {showGenerateButton ? (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          {selectedAreas.length > 0 ? (
            <Button
              data-testid="crew-life-wheel-clear"
              disabled={disabled || generating}
              onClick={onClearAreas}
              size="compact"
              tone="ghost"
            >
              {t(m.lifeWheelClearSelection)}
            </Button>
          ) : (
            <span />
          )}
          <Button
            data-testid="crew-life-wheel-generate"
            disabled={disabled || generating || selectedAreas.length === 0}
            loading={generating}
            onClick={onGenerate}
            size="compact"
            tone="primary"
          >
            {generating
              ? t(m.lifeWheelGeneratingAction)
              : t(m.lifeWheelGenerateAction)}
          </Button>
        </div>
      ) : null}

      <p className="flex items-start gap-1.5 border-t border-border/70 pt-2.5 text-xs leading-relaxed text-app-subtle">
        <Icon className="mt-0.5 shrink-0" icon={SquareLock02Icon} size={12} />
        <span>{t(m.lifeWheelPrivacyNote)}</span>
      </p>
    </section>
  );
}
