import { useMemo } from "react";

import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localModelsMessages as m } from "./local-models.messages";
import type {
  LocalModelsView,
  LocalMultimodalStatusView,
} from "./local-models-queries";
import { formatGigabytes } from "./local-models-rules";
import {
  computeUnifiedMultimodalBudget,
  type MultimodalRuntimeLiveState,
  type MultimodalSchedulingStrategy,
} from "./multimodal-budget";

function strategyBadgeTone(strategy: MultimodalSchedulingStrategy): string {
  switch (strategy) {
    case "coexist":
      return "bg-(--app-status-success-surface) text-(--app-status-success-text)";
    case "soft_yield":
      return "bg-(--app-status-warning-surface) text-(--app-status-warning-text)";
    case "exclusive_lease":
    case "over_budget":
      return "bg-(--app-status-danger-surface) text-(--app-status-danger-text)";
    default:
      return "bg-muted text-muted-foreground";
  }
}

function strategyLabel(
  strategy: MultimodalSchedulingStrategy,
  t: Translate,
): string {
  switch (strategy) {
    case "coexist":
      return t(m.multimodalStrategyCoexist);
    case "soft_yield":
      return t(m.multimodalStrategySoftYield);
    case "exclusive_lease":
      return t(m.multimodalStrategyExclusive);
    case "over_budget":
      return t(m.multimodalStrategyOverBudget);
    default:
      return String(strategy ?? "");
  }
}

function StrategyPill({
  className,
  label,
}: {
  className: string;
  label: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[11px] font-medium",
        className,
      )}
    >
      {label}
    </span>
  );
}

function modalityLabel(modality: string, t: Translate): string {
  switch (modality.toLowerCase()) {
    case "image":
      return t(m.multimodalModalityImage);
    case "video":
      return t(m.multimodalModalityVideo);
    case "audio":
      return t(m.multimodalModalityAudio);
    default:
      return modality;
  }
}

function runtimePillProps(
  runtime: MultimodalRuntimeLiveState,
  t: Translate,
): { className: string; label: string } {
  if (runtime.running) {
    return {
      className:
        "bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
      label: runtime.activeModel
        ? t(m.multimodalRuntimeRunningModel, { model: runtime.activeModel })
        : t(m.multimodalStrategyActive),
    };
  }
  if (runtime.installed) {
    return {
      className:
        "bg-(--app-status-success-surface) text-(--app-status-success-text)",
      label: t(m.multimodalRuntimeReady),
    };
  }
  return {
    className: "bg-muted text-muted-foreground",
    label: t(m.multimodalRuntimeNotInstalled),
  };
}

/**
 * Compact real-time unified memory multimodal budget bar and modality group
 * cards for Apple Silicon / unified-memory Computers.
 */
export function MultimodalBudgetSection({
  liveStatus,
  view,
}: {
  liveStatus?: LocalMultimodalStatusView | null;
  view: LocalModelsView;
}) {
  const t = useT();
  const budget = useMemo(
    () => computeUnifiedMultimodalBudget(view, liveStatus),
    [liveStatus, view],
  );

  if (!budget) return null;

  const activeText = formatGigabytes(budget.activeModelBytes, t);
  const ceilingText = formatGigabytes(budget.safeCeilingBytes, t);
  const totalText = formatGigabytes(budget.totalBytes, t);
  const pinnedText = formatGigabytes(budget.pinnedBytes, t);
  const llmText = formatGigabytes(budget.loadedLlmBytes, t);
  const activeBurstText = formatGigabytes(budget.activeMultimodalBytes, t);
  const reserveText = formatGigabytes(budget.hostReserveBytes, t);
  const headroomText = formatGigabytes(budget.headroomBytes, t);

  const yieldedLabel = budget.yieldedToModality
    ? budget.yieldedModels.length > 0
      ? t(m.multimodalArbiterYielded, {
          modality: modalityLabel(budget.yieldedToModality, t),
          models: budget.yieldedModels.join(" · "),
        })
      : t(m.multimodalArbiterYieldedGeneric, {
          modality: modalityLabel(budget.yieldedToModality, t),
        })
    : null;
  const imageRuntimePill = budget.imageRuntime
    ? runtimePillProps(budget.imageRuntime, t)
    : null;
  const videoRuntimePill = budget.videoRuntime
    ? runtimePillProps(budget.videoRuntime, t)
    : null;

  const statusTone = budget.overSafeCeiling
    ? "bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
    : budget.nearSafeCeiling
      ? "bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
      : "bg-(--app-status-success-surface) text-(--app-status-success-text)";
  const statusText = budget.overSafeCeiling
    ? t(m.multimodalBudgetStatusOver)
    : budget.nearSafeCeiling
      ? t(m.multimodalBudgetStatusNear)
      : t(m.multimodalBudgetStatusSafe);

  const llmActive = budget.loadedLlmBytes > 0;
  const llmSummary =
    budget.loadedLlmNames.length > 0
      ? budget.loadedLlmNames.join(" · ")
      : t(m.multimodalGroupLlmStandby);

  return (
    <section
      aria-label={t(m.multimodalBudgetRegion)}
      className="mt-4 rounded-2xl border border-border bg-card px-4 py-3.5"
      data-multimodal-budget=""
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="text-sm font-medium text-foreground">
            {t(m.multimodalBudgetTitle)}
          </h2>
          <StrategyPill className={statusTone} label={statusText} />
          {yieldedLabel ? (
            <StrategyPill
              className="bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
              label={yieldedLabel}
            />
          ) : null}
          {budget.exclusiveActive ? (
            <StrategyPill
              className="bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
              label={t(m.multimodalArbiterExclusiveActive)}
            />
          ) : null}
          {budget.queuedWaiters > 0 ? (
            <StrategyPill
              className="bg-muted text-muted-foreground"
              label={t(m.multimodalArbiterQueued, {
                count: budget.queuedWaiters,
              })}
            />
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs tabular-nums text-muted-foreground">
          <span className="font-medium text-foreground">
            {t(m.multimodalBudgetActive, {
              active: activeText,
              ceiling: ceilingText,
            })}
          </span>
          <span aria-hidden>·</span>
          <span>
            {t(m.multimodalBudgetSafeLine, {
              ceiling: ceilingText,
              total: totalText,
            })}
          </span>
        </div>
      </div>

      <div className="relative mt-3">
        <div
          aria-label={t(m.multimodalBudgetBarAria, {
            active: activeText,
            ceiling: ceilingText,
            total: totalText,
          })}
          className="relative flex h-2.5 w-full overflow-hidden rounded-full bg-muted"
          role="img"
        >
          {budget.hostReservePercent > 0 ? (
            <span
              className="pointer-events-none absolute inset-y-0 right-0 bg-muted-foreground/20"
              style={{ width: `${budget.hostReservePercent}%` }}
              title={t(m.multimodalLegendReserve, { size: reserveText })}
            />
          ) : null}
          {budget.pinnedPercent > 0 ? (
            <span
              className="relative z-10 h-full shrink-0 border-r border-card bg-lichen-500"
              style={{ width: `${budget.pinnedPercent}%` }}
              title={t(m.multimodalLegendPinned, { size: pinnedText })}
            />
          ) : null}
          {budget.llmPercent > 0 ? (
            <span
              className={cn(
                "relative z-10 h-full shrink-0 border-r border-card",
                budget.overSafeCeiling ? "bg-app-warning" : "bg-rain-500",
              )}
              style={{ width: `${budget.llmPercent}%` }}
              title={t(m.multimodalLegendLlm, { size: llmText })}
            />
          ) : null}
          {budget.multimodalPercent > 0 ? (
            <span
              className="relative z-10 h-full shrink-0 border-r border-card bg-primary"
              style={{ width: `${budget.multimodalPercent}%` }}
              title={t(m.multimodalLegendActiveBurst, {
                size: activeBurstText,
              })}
            />
          ) : null}
        </div>
        <span
          aria-hidden
          className="pointer-events-none absolute -top-0.5 z-20 h-3.5 w-0.5 -translate-x-1/2 rounded-full bg-app-danger"
          style={{ left: `${budget.safeCeilingPercent}%` }}
          title={t(m.multimodalLegendCeiling, { ceiling: ceilingText })}
        />
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[11px] tabular-nums text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="size-1.5 rounded-full bg-lichen-500" />
          {t(m.multimodalLegendPinned, { size: pinnedText })}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden
            className={cn(
              "size-1.5 rounded-full",
              budget.overSafeCeiling ? "bg-app-warning" : "bg-rain-500",
            )}
          />
          {t(m.multimodalLegendLlm, { size: llmText })}
        </span>
        {budget.activeMultimodalBytes > 0 ? (
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className="size-1.5 rounded-full bg-primary" />
            {t(m.multimodalLegendActiveBurst, { size: activeBurstText })}
          </span>
        ) : null}
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="size-1.5 rounded-full bg-app-danger" />
          {t(m.multimodalLegendCeiling, { ceiling: ceilingText })}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden
            className="size-1.5 rounded-full bg-muted-foreground/30"
          />
          {t(m.multimodalLegendReserve, { size: reserveText })}
        </span>
      </div>

      <div className="mt-3.5 grid gap-2.5 sm:grid-cols-2">
        <div className="min-w-0 rounded-xl border border-border/70 bg-muted/25 px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate text-xs font-medium text-foreground">
              {t(m.multimodalGroupResidentTitle)}
            </span>
            <StrategyPill
              className={strategyBadgeTone("coexist")}
              label={strategyLabel("coexist", t)}
            />
          </div>
          <p className="mt-1 break-words text-[11px] leading-snug font-medium text-foreground/85">
            {t(m.multimodalGroupResidentModels)}
          </p>
          <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
            {t(m.multimodalGroupResidentNote, { size: pinnedText })}
          </p>
        </div>

        <div className="min-w-0 rounded-xl border border-border/70 bg-muted/25 px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate text-xs font-medium text-foreground">
              {t(m.multimodalGroupLlmTitle)}
            </span>
            <StrategyPill
              className={
                llmActive
                  ? budget.overSafeCeiling
                    ? "bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
                    : "bg-(--app-status-success-surface) text-(--app-status-success-text)"
                  : "bg-muted text-muted-foreground"
              }
              label={
                llmActive
                  ? t(m.multimodalStrategyActive)
                  : t(m.multimodalStrategyStandby)
              }
            />
          </div>
          <p className="mt-1 flex items-center justify-between gap-2 text-[11px] font-medium text-foreground/85">
            <span className="min-w-0 truncate">{llmSummary}</span>
            <span className="shrink-0 tabular-nums text-muted-foreground">
              {llmText}
            </span>
          </p>
          <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
            {budget.overSafeCeiling
              ? t(m.multimodalGroupLlmOverNote)
              : t(m.multimodalGroupLlmHeadroom, { headroom: headroomText })}
          </p>
        </div>

        <div className="min-w-0 rounded-xl border border-border/70 bg-muted/25 px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate text-xs font-medium text-foreground">
              {t(m.multimodalGroupImageTitle)}
            </span>
            {imageRuntimePill ? (
              <StrategyPill
                className={imageRuntimePill.className}
                label={imageRuntimePill.label}
              />
            ) : null}
          </div>
          <ul className="mt-1.5 space-y-1">
            {budget.imagePresets.map((preset) => (
              <li
                className="flex items-center justify-between gap-2 text-[11px]"
                key={preset.id}
              >
                <span className="min-w-0 truncate font-medium text-foreground/90">
                  {preset.name}
                  <span className="ml-1.5 font-normal tabular-nums text-muted-foreground">
                    {t(m.multimodalPeakSize, {
                      size: formatGigabytes(preset.peakBytes, t),
                    })}
                  </span>
                </span>
                <StrategyPill
                  className={strategyBadgeTone(preset.strategy)}
                  label={strategyLabel(preset.strategy, t)}
                />
              </li>
            ))}
          </ul>
          <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
            {t(m.multimodalGroupImageNote)}
          </p>
        </div>

        <div className="min-w-0 rounded-xl border border-border/70 bg-muted/25 px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate text-xs font-medium text-foreground">
              {t(m.multimodalGroupVideoTitle)}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              {videoRuntimePill ? (
                <StrategyPill
                  className={videoRuntimePill.className}
                  label={videoRuntimePill.label}
                />
              ) : null}
              <StrategyPill
                className={strategyBadgeTone(budget.videoPreset.strategy)}
                label={strategyLabel(budget.videoPreset.strategy, t)}
              />
            </div>
          </div>
          <p className="mt-1 flex items-center justify-between gap-2 text-[11px] font-medium text-foreground/85">
            <span className="min-w-0 truncate">{budget.videoPreset.name}</span>
            <span className="shrink-0 tabular-nums text-muted-foreground">
              {t(m.multimodalPeakSize, {
                size: formatGigabytes(budget.videoPreset.peakBytes, t),
              })}
            </span>
          </p>
          <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
            {t(m.multimodalGroupVideoNote)}
          </p>
        </div>
      </div>
    </section>
  );
}
