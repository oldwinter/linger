import type { LocalModelsView } from "../local-models-queries";
import {
  isStandbyNoRoomModel,
  modelFitsCurrentMemory,
  type ModelEntry,
} from "../local-models-rules";

export type ModelFluencyTier = "smooth" | "usable" | "strained" | "too_large";

export interface ModelFluencyAssessment {
  readonly kind: "measured" | "estimated" | "unfit";
  readonly tier: ModelFluencyTier;
  readonly bars: 0 | 1 | 2 | 3;
  readonly measuredTokS?: number;
  readonly estimatedTokS?: number;
}

/**
 * Classifies a local model's runtime fluency. Real measured `tokens_per_second`
 * always takes precedence and is highlighted; unmeasured models lead with an
 * honest qualitative tier (`smooth` / `usable` / `strained` / `too_large`) so
 * static speed estimates never mislead users.
 */
export function classifyModelFluency(
  entry: ModelEntry,
  view: LocalModelsView,
): ModelFluencyAssessment {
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
    if (measured >= 30) {
      return {
        kind: "measured",
        tier: "smooth",
        bars: 3,
        measuredTokS: measured,
      };
    }
    if (measured >= 12) {
      return {
        kind: "measured",
        tier: "usable",
        bars: 2,
        measuredTokS: measured,
      };
    }
    return {
      kind: "measured",
      tier: "strained",
      bars: 1,
      measuredTokS: measured,
    };
  }

  if (model.fit === "none" || status === "unavailable") {
    return {
      kind: "unfit",
      tier: "too_large",
      bars: 0,
      ...(estimated !== undefined ? { estimatedTokS: estimated } : {}),
    };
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
    (estimated !== undefined && estimated < 15)
  ) {
    return {
      kind: "estimated",
      tier: "strained",
      bars: 1,
      ...(estimated !== undefined ? { estimatedTokS: estimated } : {}),
    };
  }

  if (
    fitsNow &&
    (model.fit === "gpu" || model.fit === "unified") &&
    (estimated === undefined || estimated >= 25)
  ) {
    return {
      kind: "estimated",
      tier: "smooth",
      bars: 3,
      ...(estimated !== undefined ? { estimatedTokS: estimated } : {}),
    };
  }

  return {
    kind: "estimated",
    tier: "usable",
    bars: 2,
    ...(estimated !== undefined ? { estimatedTokS: estimated } : {}),
  };
}

export function formatCompactMeasuredSpeed(value: number): string {
  return value >= 100 ? String(Math.round(value)) : value.toFixed(1);
}
