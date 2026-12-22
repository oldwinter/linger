import { Select, SelectItem } from "@/components/ui/select";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { useCheckupInterfaceMode } from "../health-checkup/checkup-command-copy";
import { engineNameCopy } from "../local-model-engine";
import type { LocalModel, LocalModelsView } from "../local-models-queries";
import {
  downloadStopped,
  formatGigabytes,
  type ModelEntry,
} from "../local-models-rules";
import {
  classifyModelFluency,
  formatCompactMeasuredSpeed,
  type ModelFluencyTier,
} from "./fluency-rating";
import { localModelsUxMessages as ux } from "./local-models-ux.messages";
import {
  evaluateVariantFit,
  type VariantFitLevel,
} from "./model-library-filters";

export { evaluateVariantFit, type VariantFitLevel };

export type QuantTier =
  | "ultra_light"
  | "light"
  | "balanced"
  | "high_quality"
  | "near_lossless";

/**
 * Resolves a human-friendly quality tier from structured quantization metadata
 * so Simple Mode stays completely free of technical quant/BPW jargon.
 */
export function resolveQuantTier(
  model: Pick<LocalModel, "bits_per_weight" | "quant" | "quant_fidelity">,
): QuantTier {
  switch (model.quant_fidelity) {
    case "ultra_compact":
      return "ultra_light";
    case "compact":
      return "light";
    case "balanced":
      return "balanced";
    case "high_fidelity_compact":
      return "high_quality";
    case "near_lossless":
      return "near_lossless";
    default:
      break;
  }

  if (
    typeof model.bits_per_weight === "number" &&
    Number.isFinite(model.bits_per_weight) &&
    model.bits_per_weight > 0
  ) {
    if (model.bits_per_weight < 2.8) return "ultra_light";
    if (model.bits_per_weight < 4.0) return "light";
    if (model.bits_per_weight < 5.5) return "balanced";
    if (model.bits_per_weight < 7.2) return "high_quality";
    return "near_lossless";
  }

  const quant = (model.quant ?? "").trim();
  if (/(?:^|[^a-z0-9])(?:iq|q)2/iu.test(quant)) return "ultra_light";
  if (/(?:^|[^a-z0-9])(?:iq|q)3/iu.test(quant)) return "light";
  if (/(?:^|[^a-z0-9])(?:iq|q)4|4-?bit/iu.test(quant)) return "balanced";
  if (/(?:^|[^a-z0-9])(?:iq|q)[56]|6-?bit/iu.test(quant)) return "high_quality";
  if (/(?:^|[^a-z0-9])(?:q8|8-?bit|fp16|bf16|f16)/iu.test(quant)) {
    return "near_lossless";
  }
  return "balanced";
}

export function quantTierLabel(tier: QuantTier, t: Translate): string {
  switch (tier) {
    case "ultra_light":
      return t(ux.quantTierUltraLight);
    case "light":
      return t(ux.quantTierLight);
    case "balanced":
      return t(ux.quantTierBalanced);
    case "high_quality":
      return t(ux.quantTierHighQuality);
    case "near_lossless":
      return t(ux.quantTierNearLossless);
  }
}

function fluencyTierLabelFor(tier: ModelFluencyTier, t: Translate): string {
  switch (tier) {
    case "silky":
      return t(ux.fluencyTierSilky);
    case "smooth":
      return t(ux.fluencyTierSmooth);
    case "moderate":
      return t(ux.fluencyTierModerate);
    case "strained":
      return t(ux.fluencyTierStrained);
    case "too_large":
      return t(ux.fluencyTierTooLarge);
  }
}

/**
 * Fluency with its source made explicit: measured speed shows the numeric
 * `tok/s` ONLY in Expert Mode (Simple Mode stays qualitative but still says
 * "Measured" vs "Estimated"); estimated speed never presents as measured.
 */
function fluencySuffixLabelFor(
  fluency: NonNullable<ReturnType<typeof classifyModelFluency>>,
  isSimpleMode: boolean,
  t: Translate,
): string {
  const tier = fluencyTierLabelFor(fluency.tier, t);
  if (fluency.kind === "measured" && fluency.measuredTokS !== undefined) {
    return isSimpleMode
      ? t(ux.fluencyMeasuredSimple, { tier })
      : t(ux.fluencyMeasuredExpert, {
          tier,
          value: formatCompactMeasuredSpeed(fluency.measuredTokS),
        });
  }
  if (fluency.kind === "estimated" && fluency.estimatedTokS !== undefined) {
    return isSimpleMode
      ? t(ux.fluencyEstimatedSimple, { tier })
      : t(ux.fluencyEstimatedExpert, {
          tier,
          value: formatCompactMeasuredSpeed(fluency.estimatedTokS),
        });
  }
  return tier;
}

function inlineQuantActiveStatusSuffix(
  variant: ModelEntry,
  t: Translate,
): string {
  switch (variant.status) {
    case "loading":
      return ` · ${t(ux.inlineQuantStatusLoading)}`;
    case "downloading":
      return ` · ${t(ux.inlineQuantStatusDownloading)}`;
    case "failed":
      return downloadStopped(variant.model)
        ? ""
        : ` · ${t(ux.inlineQuantStatusFailed)}`;
    default:
      return "";
  }
}

/**
 * Picks AT MOST ONE variant to carry the Recommended marker (`#1992` parity):
 * fitting siblings first, preferring `best_for_host`, then `recommended`,
 * then `suitability_rank === 1` in that exact priority order.
 */
export function resolveRecommendedVariantId(
  variants: readonly ModelEntry[],
  view?: LocalModelsView,
): string | undefined {
  const fitting = view
    ? variants.filter((entry) => evaluateVariantFit(view, entry) === "fits_now")
    : [];
  const pool = fitting.length > 0 ? fitting : variants;
  return (
    pool.find((entry) => Boolean(entry.model.best_for_host))?.model.id ??
    pool.find((entry) => entry.model.recommended)?.model.id ??
    pool.find((entry) => entry.model.suitability_rank === 1)?.model.id
  );
}

export function formatInlineQuantOptionLabel(
  variant: ModelEntry,
  isSimpleMode: boolean,
  t: Translate,
  options?: {
    readonly isRecommended?: boolean;
    readonly showEngine?: boolean;
    readonly view?: LocalModelsView;
  },
): string {
  const vm = variant.model;
  const size = formatGigabytes(vm.download_bytes, t);
  const isRec =
    options?.isRecommended ??
    (variant.recommendation === "recommended" ||
      Boolean(vm.best_for_tier) ||
      Boolean(vm.best_for_host) ||
      vm.recommended);
  const fitSuffix = options?.view
    ? (() => {
        const fitLevel = evaluateVariantFit(options.view, variant);
        return fitLevel === "fits_now"
          ? ` · ${t(ux.inlineQuantFitFitsNow)}`
          : fitLevel === "tight"
            ? ` · ${t(ux.inlineQuantFitTight)}`
            : ` · ${t(ux.inlineQuantFitExceeds)}`;
      })()
    : "";
  const engineLabel =
    !isSimpleMode && options?.showEngine ? engineNameCopy(vm) : undefined;
  const engineSuffix = engineLabel ? ` · ${engineLabel}` : "";
  const stateSuffix =
    variant.status === "loaded"
      ? ` · ${t(ux.inlineQuantLoadedTag)}`
      : variant.status === "idle"
        ? ` · ${t(ux.inlineQuantInstalledTag)}`
        : "";
  const recSuffix = isRec ? ` · ★ ${t(ux.inlineQuantRecommendedTag)}` : "";
  const statusSuffix = inlineQuantActiveStatusSuffix(variant, t);
  const fluency = options?.view
    ? classifyModelFluency(variant, options.view)
    : null;
  const fluencySuffix = fluency
    ? ` · ${fluencySuffixLabelFor(fluency, isSimpleMode, t)}`
    : "";
  const primary = isSimpleMode
    ? quantTierLabel(resolveQuantTier(vm), t)
    : vm.quant;
  return `${primary} · ${size}${fitSuffix}${engineSuffix}${recSuffix}${stateSuffix}${statusSuffix}${fluencySuffix}`;
}

/**
 * Short trigger label (`#1992` parity): the compact fluency/status details
 * live only inside the popup options, never on the row trigger.
 */
export function formatInlineQuantTriggerLabel(
  variant: ModelEntry,
  isSimpleMode: boolean,
  t: Translate,
): string {
  const vm = variant.model;
  const primary = isSimpleMode
    ? quantTierLabel(resolveQuantTier(vm), t)
    : vm.quant;
  return `${primary} · ${formatGigabytes(vm.download_bytes, t)}`;
}

/**
 * Compact inline quantization picker rendered in the model row action bar ONLY
 * when a model group offers multiple eligible variants. Single-variant models
 * render nothing to stay clean and uncluttered.
 */
export function InlineQuantSelector({
  disabled = false,
  modelName,
  onSelectVariant,
  selectedId,
  variants,
  view,
}: {
  readonly disabled?: boolean;
  readonly modelName: string;
  readonly onSelectVariant?: (modelId: string) => void;
  readonly selectedId: string;
  readonly variants?: readonly ModelEntry[];
  readonly view?: LocalModelsView;
}) {
  const t = useT();
  const isSimpleMode = useCheckupInterfaceMode()?.simple === true;
  if (!variants || variants.length <= 1 || !onSelectVariant) return null;

  // Surface engine labels in Expert Mode only when sibling variants span >1 engine.
  const distinctEngines = new Set(
    variants
      .map((item) => engineNameCopy(item.model))
      .filter((label): label is string => Boolean(label)),
  );
  const showEngine = !isSimpleMode && distinctEngines.size > 1;
  const recommendedVariantId = resolveRecommendedVariantId(variants, view);

  return (
    <div
      className="relative inline-flex max-w-full min-w-0 shrink items-center"
      data-inline-quant-select=""
    >
      <Select
        align="right"
        aria-label={t(
          isSimpleMode ? ux.inlineQuantAriaSimple : ux.inlineQuantAria,
          { name: modelName },
        )}
        className={cn(
          "h-7 max-w-[min(15rem,calc(100vw-11.5rem))] border border-border/80 bg-muted/40 pl-2 pr-2 text-[11px] font-medium tabular-nums text-foreground hover:border-border-hover hover:bg-muted/70",
          isSimpleMode ? "font-sans" : "font-mono",
        )}
        disabled={disabled}
        onValueChange={onSelectVariant}
        // 375px phones: option labels wrap onto a clean second line instead
        // of being truncated mid-word by the shared truncate label style.
        popupClassName="[&_.dropdown-option-label]:whitespace-normal [&_.dropdown-option-label]:overflow-visible [&_.dropdown-option-label]:break-words"
        value={selectedId}
        variant="subtle"
      >
        {variants.map((variant) => (
          <SelectItem
            key={variant.model.id}
            triggerLabel={formatInlineQuantTriggerLabel(
              variant,
              isSimpleMode,
              t,
            )}
            value={variant.model.id}
          >
            {formatInlineQuantOptionLabel(variant, isSimpleMode, t, {
              isRecommended: variant.model.id === recommendedVariantId,
              showEngine,
              view,
            })}
          </SelectItem>
        ))}
      </Select>
    </div>
  );
}
