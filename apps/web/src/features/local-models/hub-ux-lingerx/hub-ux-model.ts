import type { Translate } from "@/i18n/language";

import type { LocalModel, LocalModelsView } from "../local-models-queries";
import {
  blockedReason,
  downloadStopped,
  isStandbyNoRoomModel,
  modelFitsCurrentMemory,
  modelFitsPoolCapacity,
  type ModelCardGroup,
  type ModelEntry,
} from "../local-models-rules";
import { localModelsHubUxMessages as m } from "./hub-ux.messages";

export type VariantFitLevel = "fits_now" | "tight" | "exceeds";

export type QuantTier =
  | "ultra_light"
  | "light"
  | "balanced"
  | "high_quality"
  | "near_lossless";

export type FluencyTier = "silky" | "smooth" | "moderate" | "strained";
export type FluencySpeedSource = "measured" | "estimated";

export interface FluencyAssessment {
  readonly bars: 1 | 2 | 3 | 4;
  readonly formattedSpeed: string;
  readonly source: FluencySpeedSource;
  readonly tier: FluencyTier;
  readonly tokensPerSecond: number;
}

export interface ActiveVariantResolution {
  readonly autoSwitchedForFit: boolean;
  readonly entry: ModelEntry;
}

export interface QuantDisplayInfo {
  readonly bpwLabel?: string;
  readonly primaryLabel: string;
  readonly technicalTag?: string;
  readonly tier: QuantTier;
}

const FIT_FILTER_SESSION_PREFIX = "linger.localModels.fitsOnly.v1:";

/**
 * Classifies how well a single catalog variant fits this Computer right now:
 * - `"exceeds"`: permanently larger than hardware capacity or unsupported.
 * - `"fits_now"`: fits available memory right now (preferring structured `fits_now`).
 * - `"tight"`: fits hardware capacity in principle, but memory is currently tight or busy.
 */
export function evaluateVariantFit(
  view: LocalModelsView,
  entry: ModelEntry,
): VariantFitLevel {
  const { model, status } = entry;

  if (model.fit === "none") {
    return "exceeds";
  }
  if (status === "unavailable" && blockedReason(model) !== "disk") {
    return "exceeds";
  }
  if (!modelFitsPoolCapacity(view, model)) {
    return "exceeds";
  }

  // Short of disk space or standby with no room cannot load cleanly right now.
  if (status === "unavailable" || isStandbyNoRoomModel(model)) {
    return "tight";
  }

  if (model.fits_now !== undefined) {
    return model.fits_now ? "fits_now" : "tight";
  }

  if (model.memory_pressure_warning?.level === "high") {
    return "tight";
  }

  if (
    entry.recommendation === "fits_now" ||
    entry.recommendation === "recommended"
  ) {
    return "fits_now";
  }

  if (model.availability?.reason?.code === "MEMORY_INSUFFICIENT") {
    return "tight";
  }

  if (status === "loaded" || modelFitsCurrentMemory(view, model)) {
    return "fits_now";
  }

  return "tight";
}

export function isEntryFitsNow(
  view: LocalModelsView,
  entry: ModelEntry,
): boolean {
  return evaluateVariantFit(view, entry) === "fits_now";
}

/**
 * Returns the candidate variants of a group in suitability order, always
 * falling back to `[group.defaultEntry]` when `group.variants` is empty.
 */
export function groupCandidateVariants(
  group: ModelCardGroup,
): readonly ModelEntry[] {
  return group.variants.length > 0 ? group.variants : [group.defaultEntry];
}

/**
 * Picks the highest-ranked variant inside `group` that satisfies `fits_now`.
 */
export function findBestFittingVariant(
  view: LocalModelsView,
  group: ModelCardGroup,
): ModelEntry | undefined {
  return groupCandidateVariants(group).find((variant) =>
    isEntryFitsNow(view, variant),
  );
}

/**
 * A logical model group matches the "Fits my computer" filter when its default
 * entry OR at least one of its selectable quantization variants fits right now.
 */
export function groupHasFittingVariant(
  view: LocalModelsView,
  group: ModelCardGroup,
): boolean {
  return findBestFittingVariant(view, group) !== undefined;
}

export function countMatchingFitGroups(
  view: LocalModelsView,
  groups: readonly ModelCardGroup[],
): number {
  let count = 0;
  for (const group of groups) {
    if (groupHasFittingVariant(view, group)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Resolves the active variant for a grouped model card so the inline trigger,
 * row specs, expanded details (`ModelFacts` + `VariantComparisonTable`), and
 * primary action (Download / Load / Unload / Use) always target the exact same
 * variant ID.
 *
 * When `fitsOnly` is active and no explicit variant was selected (or the
 * default does not fit), this automatically surfaces the highest-ranked fitting
 * variant in the group with `autoSwitchedForFit = true`.
 */
export function resolveActiveVariant(
  group: ModelCardGroup,
  selectedModelId: string | undefined,
  options: {
    readonly fitsOnly: boolean;
    readonly view: LocalModelsView;
  },
): ActiveVariantResolution {
  const candidates = groupCandidateVariants(group);
  if (selectedModelId) {
    const manual = candidates.find(
      (variant) => variant.model.id === selectedModelId,
    );
    if (manual) {
      return { autoSwitchedForFit: false, entry: manual };
    }
  }

  if (options.fitsOnly && !isEntryFitsNow(options.view, group.defaultEntry)) {
    const fitting = findBestFittingVariant(options.view, group);
    if (fitting) {
      return {
        autoSwitchedForFit: fitting.model.id !== group.defaultEntry.model.id,
        entry: fitting,
      };
    }
  }

  return { autoSwitchedForFit: false, entry: group.defaultEntry };
}

/**
 * Maps a model's quantization metadata to a stable human-readable tier,
 * preferring structured `quant_fidelity` and `bits_per_weight` before parsing
 * the `quant` tag.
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

  const bpw = model.bits_per_weight;
  if (bpw !== undefined && Number.isFinite(bpw) && bpw > 0) {
    if (bpw <= 2.6) return "ultra_light";
    if (bpw <= 3.7) return "light";
    if (bpw <= 5.2) return "balanced";
    if (bpw <= 7.2) return "high_quality";
    return "near_lossless";
  }

  const raw = (model.quant ?? "").toUpperCase();
  if (/(?:IQ2|Q2|2[-_ ]?BIT)/u.test(raw)) return "ultra_light";
  if (/(?:IQ3|Q3|3[-_ ]?BIT)/u.test(raw)) return "light";
  if (/(?:IQ4|Q4|Q5|4[-_ ]?BIT|5[-_ ]?BIT)/u.test(raw)) return "balanced";
  if (/(?:Q6|6[-_ ]?BIT)/u.test(raw)) return "high_quality";
  if (/(?:Q8|8[-_ ]?BIT|F16|FP16|BF16)/u.test(raw)) return "near_lossless";
  return "balanced";
}

export function quantTierLabel(tier: QuantTier, t: Translate): string {
  switch (tier) {
    case "ultra_light":
      return t(m.quantTierUltraLight);
    case "light":
      return t(m.quantTierLight);
    case "balanced":
      return t(m.quantTierBalanced);
    case "high_quality":
      return t(m.quantTierHighQuality);
    case "near_lossless":
      return t(m.quantTierNearLossless);
  }
}

export function formatQuantDisplay(
  model: Pick<LocalModel, "bits_per_weight" | "quant" | "quant_fidelity">,
  simpleMode: boolean,
  t: Translate,
): QuantDisplayInfo {
  const tier = resolveQuantTier(model);
  const primaryLabel = quantTierLabel(tier, t);
  if (simpleMode) {
    return { primaryLabel, tier };
  }
  const technicalTag = model.quant?.trim() || undefined;
  const bpwLabel =
    model.bits_per_weight !== undefined &&
    Number.isFinite(model.bits_per_weight) &&
    model.bits_per_weight > 0
      ? `${model.bits_per_weight.toFixed(2)} bpw`
      : undefined;
  return {
    ...(bpwLabel ? { bpwLabel } : {}),
    primaryLabel,
    ...(technicalTag ? { technicalTag } : {}),
    tier,
  };
}

export type VariantInstallBadgeKind =
  | "loaded"
  | "loading"
  | "downloading"
  | "downloaded"
  | "failed"
  | null;

export function resolveVariantInstallBadge(
  entry: ModelEntry,
): VariantInstallBadgeKind {
  switch (entry.status) {
    case "loaded":
      return "loaded";
    case "loading":
      return "loading";
    case "downloading":
      return "downloading";
    case "idle":
      return "downloaded";
    case "failed":
      return downloadStopped(entry.model) ? null : "failed";
    default:
      return null;
  }
}

export function formatCompactTokensPerSec(value: number): string {
  return value >= 100 ? String(Math.round(value)) : value.toFixed(1);
}

/**
 * Classifies decode speed into four fluency tiers with measured-speed-first
 * precedence. Returns `null` when neither measured nor estimated speed is
 * positive and finite so the UI quietly omits empty speed noise.
 *
 * Thresholds:
 * - `>= 40` tok/s -> `"silky"` (4 bars)
 * - `>= 18` tok/s -> `"smooth"` (3 bars)
 * - `>= 8`  tok/s -> `"moderate"` (2 bars)
 * - `> 0`   tok/s -> `"strained"` (1 bar)
 */
export function assessModelFluency(
  model: Pick<LocalModel, "estimated_tokens_per_second" | "tokens_per_second">,
): FluencyAssessment | null {
  const measured = model.tokens_per_second;
  const hasMeasured =
    typeof measured === "number" && Number.isFinite(measured) && measured > 0;
  const estimated = model.estimated_tokens_per_second;
  const hasEstimated =
    typeof estimated === "number" &&
    Number.isFinite(estimated) &&
    estimated > 0;

  if (!hasMeasured && !hasEstimated) {
    return null;
  }

  const source: FluencySpeedSource = hasMeasured ? "measured" : "estimated";
  const tokensPerSecond = hasMeasured ? measured : estimated!;

  let tier: FluencyTier;
  let bars: 1 | 2 | 3 | 4;
  if (tokensPerSecond >= 40) {
    tier = "silky";
    bars = 4;
  } else if (tokensPerSecond >= 18) {
    tier = "smooth";
    bars = 3;
  } else if (tokensPerSecond >= 8) {
    tier = "moderate";
    bars = 2;
  } else {
    tier = "strained";
    bars = 1;
  }

  return {
    bars,
    formattedSpeed: formatCompactTokensPerSec(tokensPerSecond),
    source,
    tier,
    tokensPerSecond,
  };
}

export function fluencyTierLabel(tier: FluencyTier, t: Translate): string {
  switch (tier) {
    case "silky":
      return t(m.fluencyTierSilky);
    case "smooth":
      return t(m.fluencyTierSmooth);
    case "moderate":
      return t(m.fluencyTierModerate);
    case "strained":
      return t(m.fluencyTierStrained);
  }
}

export function readSessionFitFilter(computerId: string): boolean {
  if (!computerId || typeof sessionStorage === "undefined") return false;
  try {
    return (
      sessionStorage.getItem(FIT_FILTER_SESSION_PREFIX + computerId) === "1"
    );
  } catch {
    return false;
  }
}

export function writeSessionFitFilter(
  computerId: string,
  active: boolean,
): void {
  if (!computerId || typeof sessionStorage === "undefined") return;
  try {
    const key = FIT_FILTER_SESSION_PREFIX + computerId;
    if (active) {
      sessionStorage.setItem(key, "1");
    } else {
      sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore restricted storage environments.
  }
}

export function clearSessionFitFilter(computerId?: string): void {
  if (typeof sessionStorage === "undefined") return;
  try {
    if (computerId) {
      sessionStorage.removeItem(FIT_FILTER_SESSION_PREFIX + computerId);
      return;
    }
    const keysToDelete: string[] = [];
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(FIT_FILTER_SESSION_PREFIX)) {
        keysToDelete.push(key);
      }
    }
    for (const key of keysToDelete) {
      sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore restricted storage environments.
  }
}
