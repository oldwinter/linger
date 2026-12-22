import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import type { MouseEvent } from "react";

import { Icon } from "@/components/ui/icon";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { useCheckupInterfaceMode } from "../health-checkup/checkup-command-copy";
import { engineNameCopy } from "../local-model-engine";
import type { LocalModel, LocalModelsView } from "../local-models-queries";
import {
  blockedReason,
  formatGigabytes,
  isStandbyNoRoomModel,
  modelFitsCurrentMemory,
  modelFitsPoolCapacity,
  type ModelEntry,
} from "../local-models-rules";
import { localModelsUxMessages as ux } from "./local-models-ux.messages";

export type VariantFitLevel = "fits_now" | "tight" | "exceeds";

export function evaluateVariantFit(
  view: LocalModelsView,
  entry: ModelEntry,
): VariantFitLevel {
  const { model, status } = entry;
  if (model.fit === "none") return "exceeds";
  if (status === "unavailable" && blockedReason(model) !== "disk") {
    return "exceeds";
  }
  if (!modelFitsPoolCapacity(view, model)) return "exceeds";
  if (status === "unavailable" || isStandbyNoRoomModel(model)) {
    return "tight";
  }
  if (typeof model.fits_now === "boolean") {
    return model.fits_now ? "fits_now" : "tight";
  }
  return modelFitsCurrentMemory(view, model) ? "fits_now" : "tight";
}

export type QuantTier =
  | "ultra_light"
  | "light"
  | "balanced"
  | "high_quality"
  | "near_lossless";

function stopPropagation(event: MouseEvent) {
  event.stopPropagation();
}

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

export function formatInlineQuantOptionLabel(
  variant: ModelEntry,
  isSimpleMode: boolean,
  t: Translate,
  options?: {
    readonly showEngine?: boolean;
    readonly view?: LocalModelsView;
  },
): string {
  const vm = variant.model;
  const size = formatGigabytes(vm.download_bytes, t);
  const isRec =
    variant.recommendation === "recommended" ||
    Boolean(vm.best_for_tier) ||
    Boolean(vm.best_for_host) ||
    vm.recommended;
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
  const primary = isSimpleMode
    ? quantTierLabel(resolveQuantTier(vm), t)
    : vm.quant;
  return `${primary} · ${size}${fitSuffix}${engineSuffix}${recSuffix}${stateSuffix}`;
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

  return (
    <div className="relative inline-flex max-w-full min-w-0 shrink items-center">
      <select
        aria-label={t(
          isSimpleMode ? ux.inlineQuantAriaSimple : ux.inlineQuantAria,
          { name: modelName },
        )}
        className={cn(
          "h-7 max-w-[min(15rem,calc(100vw-11.5rem))] appearance-none truncate rounded-lg border border-border/80 bg-muted/40 pl-2 pr-6 text-[11px] font-medium tabular-nums text-foreground transition-colors duration-150",
          !isSimpleMode && "font-mono",
          "hover:border-border-hover hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-55 motion-reduce:transition-none",
        )}
        data-inline-quant-select=""
        disabled={disabled}
        onChange={(event) => onSelectVariant(event.target.value)}
        onClick={stopPropagation}
        onMouseDown={stopPropagation}
        value={selectedId}
      >
        {variants.map((variant) => (
          <option key={variant.model.id} value={variant.model.id}>
            {formatInlineQuantOptionLabel(variant, isSimpleMode, t, {
              showEngine,
              view,
            })}
          </option>
        ))}
      </select>
      <Icon
        aria-hidden
        className="pointer-events-none absolute right-1.5 text-muted-foreground"
        icon={ArrowDown01Icon}
        size={12}
      />
    </div>
  );
}
