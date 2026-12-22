import type { LocalModelsView } from "../local-models-queries";
import {
  blockedReason,
  isStandbyNoRoomModel,
  modelFitsCurrentMemory,
  type ModelEntry,
} from "../local-models-rules";

export type ModelFluencyTier =
  | "silky"
  | "smooth"
  | "moderate"
  | "strained"
  | "too_large";

export interface ModelFluencyAssessment {
  readonly kind: "measured" | "estimated" | "unfit";
  readonly tier: ModelFluencyTier;
  readonly bars: 0 | 1 | 2 | 3 | 4;
  readonly measuredTokS?: number;
  readonly estimatedTokS?: number;
}

function classifySpeedTier(tokPerSec: number): {
  readonly bars: 1 | 2 | 3 | 4;
  readonly tier: Exclude<ModelFluencyTier, "too_large">;
} {
  if (tokPerSec >= 40) return { bars: 4, tier: "silky" };
  if (tokPerSec >= 18) return { bars: 3, tier: "smooth" };
  if (tokPerSec >= 8) return { bars: 2, tier: "moderate" };
  return { bars: 1, tier: "strained" };
}

/**
 * Classifies a local model's runtime fluency into 4 speed tiers (`silky`,
 * `smooth`, `moderate`, `strained`) plus `too_large` for memory-unfit rows.
 *
 * Rules:
 * 1. Real measured `tokens_per_second` always takes precedence and is
 *    highlighted with its qualitative tier (`>=40` silky, `>=18` smooth,
 *    `>=8` moderate, `>0` strained).
 * 2. Models that cannot fit in memory (`fit === "none"` or memory shortfall)
 *    report `"too_large"`. Models unavailable only for disk space or
 *    unsupported platform/driver are NEVER mislabeled as `"too_large"`.
 * 3. When neither measured nor valid positive estimated speed exists, returns
 *    `null` (honest empty state) instead of fabricating a fluency rating.
 */
export function classifyModelFluency(
  entry: ModelEntry,
  view: LocalModelsView,
): ModelFluencyAssessment | null {
  const { model, status } = entry;
  const measured =
    typeof model.tokens_per_second === "number" &&
    Number.isFinite(model.tokens_per_second) &&
    model.tokens_per_second > 0
      ? model.tokens_per_second
      : undefined;
  const estimated =
    typeof model.estimated_tokens_per_second === "number" &&
    Number.isFinite(model.estimated_tokens_per_second) &&
    model.estimated_tokens_per_second > 0
      ? model.estimated_tokens_per_second
      : undefined;

  if (measured !== undefined) {
    const { bars, tier } = classifySpeedTier(measured);
    return {
      kind: "measured",
      tier,
      bars,
      measuredTokS: measured,
    };
  }

  if (status === "unavailable") {
    const reason = blockedReason(model);
    if (reason === "too_large") {
      return {
        kind: "unfit",
        tier: "too_large",
        bars: 0,
        ...(estimated !== undefined ? { estimatedTokS: estimated } : {}),
      };
    }
    if (reason === "unsupported") {
      return null;
    }
    // `reason === "disk"`: model fits in memory/GPU and is only short on disk;
    // never mislabel it as `"too_large"`. Fall through to honest speed check.
  } else if (model.fit === "none") {
    return {
      kind: "unfit",
      tier: "too_large",
      bars: 0,
      ...(estimated !== undefined ? { estimatedTokS: estimated } : {}),
    };
  }

  if (estimated === undefined) {
    return null;
  }

  const fitsNow =
    typeof model.fits_now === "boolean"
      ? model.fits_now
      : modelFitsCurrentMemory(view, model) && !isStandbyNoRoomModel(model);

  const isHybridOffload = model.offload_mode === "hybrid_gpu_ram";

  if (
    model.fit === "system" ||
    Boolean(model.degraded) ||
    isHybridOffload ||
    estimated < 8
  ) {
    return {
      kind: "estimated",
      tier: "strained",
      bars: 1,
      estimatedTokS: estimated,
    };
  }

  const { bars, tier } = classifySpeedTier(estimated);
  // Cap unmeasured estimate at "smooth" when memory is tight right now so we
  // do not over-promise "silky" before real local measurement.
  if (!fitsNow && tier === "silky") {
    return {
      kind: "estimated",
      tier: "smooth",
      bars: 3,
      estimatedTokS: estimated,
    };
  }
  return {
    kind: "estimated",
    tier,
    bars,
    estimatedTokS: estimated,
  };
}

export function formatCompactMeasuredSpeed(value: number): string {
  return value >= 100 ? String(Math.round(value)) : value.toFixed(1);
}
