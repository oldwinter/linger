import {
  isLocalModelTarget,
  type BackgroundReasoningEffort,
  type EffectiveTemperatureResolution,
  type ModelSamplingProfile,
  type SamplingRationaleCode,
  type TemperatureUnsupportedReason,
} from "@linger/service-kit/local-model-sampling";
import {
  runtimeLabels,
  type LocalComputer,
} from "@/features/rooms/members/agent-move-target";
import type {
  TeamHubLocalRuntimeType,
  TeamHubSystemModelReasoningEffort,
  TeamHubSystemWorkloadKind,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { systemModelsMessages as m } from "./system-models.messages";

export function formatTemperatureValue(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? rounded.toFixed(1) : String(rounded);
}

export function isLocalPiTarget(
  runtimeType: TeamHubLocalRuntimeType | undefined,
  modelId: string | undefined,
  modelLink?: string,
): boolean {
  if (runtimeType !== "pi") return false;
  if (modelLink === "subscription") return false;
  const trimmed = typeof modelId === "string" ? modelId.trim() : "";
  if (!trimmed || trimmed === RUNTIME_DEFAULT_SENTINEL) return true;
  return isLocalModelTarget(runtimeType, trimmed, modelLink);
}

export function formatTemperatureUnsupportedReason(
  reason: TemperatureUnsupportedReason | undefined,
  t: Translate,
  isSimple: boolean,
): string {
  if (reason === "model_fixed_temperature") {
    return isSimple
      ? t(m.temperatureUnsupportedModelSimple)
      : t(m.temperatureUnsupportedModel);
  }
  if (reason === "session_fixed_temperature") {
    return isSimple
      ? t(m.temperatureUnsupportedLookAroundSimple)
      : t(m.temperatureUnsupportedLookAround);
  }
  return isSimple
    ? t(m.temperatureUnsupportedRuntimeSimple)
    : t(m.temperatureUnsupportedRuntime);
}

export function formatEffortLabel(
  effort:
    | BackgroundReasoningEffort
    | TeamHubSystemModelReasoningEffort
    | undefined,
  t: Translate,
): string {
  switch (effort) {
    case "none":
      return t(m.effortNone);
    case "low":
      return t(m.effortLow);
    case "medium":
      return t(m.effortMedium);
    case "high":
      return t(m.effortHigh);
    default:
      return t(m.taskDefaultEffort);
  }
}

export function formatTemperatureSummary(
  resolution: EffectiveTemperatureResolution,
  t: Translate,
): string {
  const temp = formatTemperatureValue(resolution.temperature);
  if (resolution.source === "custom") {
    return t(m.temperatureSummaryCustom, { temp });
  }
  if (resolution.source === "generic_default") {
    return t(m.temperatureSummaryGeneric, { temp });
  }
  return t(m.temperatureSummaryRecommended, {
    family: resolution.profile.familyLabel,
    temp,
  });
}

export function formatTemperatureSourceBadge(
  resolution: EffectiveTemperatureResolution,
  t: Translate,
): string {
  if (resolution.source === "custom") {
    return t(m.temperatureBadgeCustom);
  }
  if (resolution.source === "generic_default") {
    return t(m.temperatureBadgeGeneric);
  }
  return t(m.temperatureBadgeRecommended, {
    family: resolution.profile.familyLabel,
  });
}

export function formatSamplingRationale(
  code: SamplingRationaleCode,
  t: Translate,
): string {
  switch (code) {
    case "spark_structured_low":
      return t(m.temperatureRationaleSpark);
    case "qwen_anti_collapse":
      return t(m.temperatureRationaleQwen);
    case "deepseek_anti_collapse":
      return t(m.temperatureRationaleDeepSeek);
    case "gemma_structured_low":
      return t(m.temperatureRationaleGemma);
    case "instruct_deterministic":
      return t(m.temperatureRationaleInstruct);
    case "lfm_low_temp":
      return t(m.temperatureRationaleLfm);
    case "thinking_balanced":
      return t(m.temperatureRationaleThinkingBalanced);
    default:
      return t(m.temperatureRationaleGeneric);
  }
}

export function formatParameterSizeLabel(
  profile: ModelSamplingProfile,
): string | undefined {
  if (profile.parameterBillions === undefined) return undefined;
  const rounded = Math.round(profile.parameterBillions * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded}B`;
}

export function formatParameterTierBadge(
  profile: ModelSamplingProfile,
  t: Translate,
  options?: { readonly isLocalModel?: boolean },
): string {
  const size = formatParameterSizeLabel(profile);
  if (size) {
    if (profile.parameterTier === "small") {
      return t(m.tierSmallBadge, { size });
    }
    if (profile.parameterTier === "medium") {
      return t(m.tierMediumBadge, { size });
    }
    if (profile.parameterTier === "large") {
      return t(m.tierLargeBadge, { size });
    }
  }
  return options?.isLocalModel
    ? t(m.tierUnknownLocalBadge)
    : t(m.tierUnknownBadge);
}

export const RUNTIME_DEFAULT_SENTINEL = "__runtime_default__";

export const ALL_RUNTIMES: readonly TeamHubLocalRuntimeType[] = [
  "claude",
  "codex",
  "antigravity",
  "pi",
];

/** Local runtimes that support direct `model_invoke` for background system workloads. */
export function supportsSystemModelInvoke(
  runtimeType: TeamHubLocalRuntimeType,
): boolean {
  return ALL_RUNTIMES.includes(runtimeType);
}

export const WORKLOAD_COPY: Record<
  TeamHubSystemWorkloadKind,
  { readonly description: Message<string>; readonly title: Message<string> }
> = {
  wiki: {
    description: m.workloadWikiDescription,
    title: m.workloadWikiTitle,
  },
  wiki_lint: {
    description: m.workloadWikiLintDescription,
    title: m.workloadWikiLintTitle,
  },
  memory: {
    description: m.workloadMemoryDescription,
    title: m.workloadMemoryTitle,
  },
  agent_memory: {
    description: m.workloadAgentMemoryDescription,
    title: m.workloadAgentMemoryTitle,
  },
  profile_insight: {
    description: m.workloadProfileInsightDescription,
    title: m.workloadProfileInsightTitle,
  },
  voice: {
    description: m.workloadVoiceDescription,
    title: m.workloadVoiceTitle,
  },
  approval: {
    description: m.workloadApprovalDescription,
    title: m.workloadApprovalTitle,
  },
  look_around: {
    description: m.workloadLookAroundDescription,
    title: m.workloadLookAroundTitle,
  },
  triage: {
    description: m.workloadTriageDescription,
    title: m.workloadTriageTitle,
  },
  routine_default: {
    description: m.workloadRoutineDefaultDescription,
    title: m.workloadRoutineDefaultTitle,
  },
};

export interface RuntimeSelectOption {
  readonly label: string;
  readonly type: TeamHubLocalRuntimeType;
}

export function resolveRuntimeSelectOptions(
  computer: LocalComputer | undefined,
  selectedRuntime: TeamHubLocalRuntimeType,
  t: Translate,
): readonly RuntimeSelectOption[] {
  const computerRuntimes = Array.isArray(computer?.runtimes)
    ? computer.runtimes.filter(
        (runtime) =>
          Boolean(runtime) &&
          typeof runtime === "object" &&
          supportsSystemModelInvoke(runtime.type),
      )
    : [];
  const baseOptions: RuntimeSelectOption[] =
    computerRuntimes.length > 0
      ? computerRuntimes.map((runtime) => {
          const baseName = runtimeLabels[runtime.type] ?? runtime.type;
          return {
            label:
              runtime.status === "ready"
                ? baseName
                : t(m.runtimeNotReadyLabel, { name: baseName }),
            type: runtime.type,
          };
        })
      : ALL_RUNTIMES.map((type) => ({
          label: runtimeLabels[type],
          type,
        }));
  if (
    !supportsSystemModelInvoke(selectedRuntime) ||
    baseOptions.some((option) => option.type === selectedRuntime)
  ) {
    return baseOptions;
  }
  return [
    ...baseOptions,
    {
      label: runtimeLabels[selectedRuntime] ?? selectedRuntime,
      type: selectedRuntime,
    },
  ];
}
