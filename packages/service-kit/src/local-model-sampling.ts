/**
 * Per-model-family sampling temperature, reasoning effort, output token caps,
 * and parameter-size tiering profiles for background workloads.
 *
 * Shared by Node Services (execution defaults) and Web (explicit Settings UI)
 * so the temperature and tiering displayed in Settings always match runtime
 * behavior.
 */

export type ModelSamplingFamilyId =
  | "spark"
  | "qwen_thinking"
  | "deepseek_r1"
  | "gemma"
  | "llama"
  | "mistral"
  | "minicpm"
  | "lfm"
  | "ling"
  | "inkling"
  | "nanbeige"
  | "glm"
  | "generic_default";

export type ModelParameterTier = "small" | "medium" | "large" | "unknown";

export type BackgroundPresetStrategy = "smart_tiered" | "all_local";

export type BackgroundReasoningEffort = "none" | "low" | "medium" | "high";

export type BackgroundWorkloadKind =
  | "wiki"
  | "wiki_lint"
  | "memory"
  | "agent_memory"
  | "profile_insight"
  | "voice"
  | "approval"
  | "look_around"
  | "triage"
  | "routine_default";

export type SamplingRationaleCode =
  | "spark_structured_low"
  | "qwen_anti_collapse"
  | "deepseek_anti_collapse"
  | "gemma_structured_low"
  | "instruct_deterministic"
  | "lfm_low_temp"
  | "thinking_balanced"
  | "generic_default";

export interface ModelSamplingProfile {
  readonly familyId: ModelSamplingFamilyId;
  readonly familyLabel: string;
  readonly isGenericDefault: boolean;
  readonly chatDefaultTemperature: number;
  readonly backgroundStructuredTemperature: number;
  readonly backgroundSynthesisTemperature: number;
  readonly supportsDisableThinking: boolean;
  readonly recommendedEffortLight: "none" | "low";
  readonly recommendedEffortSynthesis: "none" | "low";
  readonly parameterBillions?: number;
  readonly parameterTier: ModelParameterTier;
  readonly rationaleCode: SamplingRationaleCode;
}

export interface EffectiveTemperatureResolution {
  readonly temperature: number;
  readonly recommendedTemperature: number;
  readonly source: "custom" | "model_recommended" | "generic_default";
  readonly profile: ModelSamplingProfile;
}

export interface TieredPresetPlan {
  readonly strategy: BackgroundPresetStrategy;
  readonly recommendedStrategy: BackgroundPresetStrategy;
  readonly profile: ModelSamplingProfile;
  readonly routedWorkloads: readonly BackgroundWorkloadKind[];
  readonly keptOnAnotherMeWorkloads: readonly BackgroundWorkloadKind[];
  readonly perWorkloadEffort: Readonly<
    Partial<Record<BackgroundWorkloadKind, BackgroundReasoningEffort>>
  >;
  readonly showSmallModelAllLocalWarning: boolean;
}

export const ALL_PRESET_BACKGROUND_WORKLOADS: readonly BackgroundWorkloadKind[] =
  [
    "triage",
    "approval",
    "agent_memory",
    "memory",
    "wiki",
    "wiki_lint",
    "profile_insight",
    "look_around",
    "routine_default",
  ] as const;

/** Lightweight, low-latency, structured workloads suitable for <= 6B local models. */
export const SMALL_LOCAL_TIER_WORKLOADS: readonly BackgroundWorkloadKind[] = [
  "triage",
  "approval",
  "agent_memory",
] as const;

/** Lightweight + moderate synthesis workloads suitable for 7B-14B local models. */
export const MEDIUM_LOCAL_TIER_WORKLOADS: readonly BackgroundWorkloadKind[] = [
  "triage",
  "approval",
  "agent_memory",
  "memory",
  "profile_insight",
  "routine_default",
] as const;

const STRUCTURED_LIGHT_WORKLOADS: ReadonlySet<string> = new Set([
  "triage",
  "approval",
  "agent_memory",
  "routine_default",
]);

/** Hard output token ceilings for local Pi background calls so small local
 * models cannot spin to 16K runaway completions. */
export const LOCAL_BACKGROUND_MAX_TOKENS_BY_KIND: Readonly<
  Record<string, number>
> = {
  triage: 512,
  approval: 512,
  agent_memory: 2048,
  memory: 3072,
  profile: 2048,
  insight: 2048,
  wiki: 4096,
};

interface FamilyProfileRule {
  readonly familyId: ModelSamplingFamilyId;
  readonly familyLabel: string;
  readonly pattern: RegExp;
  readonly chatDefaultTemperature: number;
  readonly backgroundStructuredTemperature: number;
  readonly backgroundSynthesisTemperature: number;
  readonly supportsDisableThinking: boolean;
  readonly recommendedEffortLight: "none" | "low";
  readonly recommendedEffortSynthesis: "none" | "low";
  readonly rationaleCode: SamplingRationaleCode;
}

/** Ordered from most specific (distilled/named families) to broader base families. */
const FAMILY_PROFILE_RULES: readonly FamilyProfileRule[] = [
  {
    familyId: "spark",
    familyLabel: "Spark-X2.6",
    pattern: /(?:^|[^a-z0-9])spark(?:[-_.\s]?x?\d|$)/iu,
    chatDefaultTemperature: 1.0,
    backgroundStructuredTemperature: 0.2,
    backgroundSynthesisTemperature: 0.3,
    supportsDisableThinking: true,
    recommendedEffortLight: "none",
    recommendedEffortSynthesis: "low",
    rationaleCode: "spark_structured_low",
  },
  {
    familyId: "deepseek_r1",
    familyLabel: "DeepSeek-R1",
    pattern: /(?:^|[^a-z0-9])deepseek(?:[-_.\s]?r1|[-_.\s]?v\d|[-_.\s]|$)/iu,
    chatDefaultTemperature: 0.6,
    backgroundStructuredTemperature: 0.5,
    backgroundSynthesisTemperature: 0.6,
    supportsDisableThinking: false,
    recommendedEffortLight: "low",
    recommendedEffortSynthesis: "low",
    rationaleCode: "deepseek_anti_collapse",
  },
  {
    familyId: "qwen_thinking",
    familyLabel: "Qwen3 / Qwen4",
    pattern: /(?:^|[^a-z0-9])(?:qwen\s*[34](?:\.\d+)?|qwq)(?:[-_.\s]|$)/iu,
    chatDefaultTemperature: 0.6,
    backgroundStructuredTemperature: 0.4,
    backgroundSynthesisTemperature: 0.5,
    supportsDisableThinking: true,
    recommendedEffortLight: "none",
    recommendedEffortSynthesis: "low",
    rationaleCode: "qwen_anti_collapse",
  },
  {
    familyId: "gemma",
    familyLabel: "Gemma",
    pattern: /(?:^|[^a-z0-9])gemma(?:[-_.\s\d]|$)/iu,
    chatDefaultTemperature: 1.0,
    backgroundStructuredTemperature: 0.2,
    backgroundSynthesisTemperature: 0.3,
    supportsDisableThinking: true,
    recommendedEffortLight: "none",
    recommendedEffortSynthesis: "low",
    rationaleCode: "gemma_structured_low",
  },
  {
    familyId: "lfm",
    familyLabel: "LFM",
    pattern: /(?:^|[^a-z0-9])lfm(?:[-_.\s\d]|$)/iu,
    chatDefaultTemperature: 0.1,
    backgroundStructuredTemperature: 0.1,
    backgroundSynthesisTemperature: 0.2,
    supportsDisableThinking: true,
    recommendedEffortLight: "none",
    recommendedEffortSynthesis: "none",
    rationaleCode: "lfm_low_temp",
  },
  {
    familyId: "llama",
    familyLabel: "Llama",
    pattern: /(?:^|[^a-z0-9])(?:meta-llama|llama)(?:[-_.\s\d]|$)/iu,
    chatDefaultTemperature: 0.7,
    backgroundStructuredTemperature: 0.15,
    backgroundSynthesisTemperature: 0.3,
    supportsDisableThinking: true,
    recommendedEffortLight: "none",
    recommendedEffortSynthesis: "none",
    rationaleCode: "instruct_deterministic",
  },
  {
    familyId: "mistral",
    familyLabel: "Mistral",
    pattern:
      /(?:^|[^a-z0-9])(?:mistral|mixtral|codestral|devstral|ministral)(?:[-_.\s\d]|$)/iu,
    chatDefaultTemperature: 0.7,
    backgroundStructuredTemperature: 0.15,
    backgroundSynthesisTemperature: 0.3,
    supportsDisableThinking: true,
    recommendedEffortLight: "none",
    recommendedEffortSynthesis: "none",
    rationaleCode: "instruct_deterministic",
  },
  {
    familyId: "minicpm",
    familyLabel: "MiniCPM",
    pattern: /(?:^|[^a-z0-9])minicpm(?:[-_.\s\d]|$)/iu,
    chatDefaultTemperature: 1.0,
    backgroundStructuredTemperature: 0.2,
    backgroundSynthesisTemperature: 0.3,
    supportsDisableThinking: true,
    recommendedEffortLight: "none",
    recommendedEffortSynthesis: "none",
    rationaleCode: "instruct_deterministic",
  },
  {
    familyId: "ling",
    familyLabel: "Ling",
    pattern: /(?:^|[^a-z0-9])ling(?:[-_.\s]\d|$)/iu,
    chatDefaultTemperature: 1.0,
    backgroundStructuredTemperature: 0.3,
    backgroundSynthesisTemperature: 0.4,
    supportsDisableThinking: true,
    recommendedEffortLight: "none",
    recommendedEffortSynthesis: "low",
    rationaleCode: "thinking_balanced",
  },
  {
    familyId: "inkling",
    familyLabel: "Inkling",
    pattern: /(?:^|[^a-z0-9])inkling(?:[-_.\s\d]|$)/iu,
    chatDefaultTemperature: 0.6,
    backgroundStructuredTemperature: 0.3,
    backgroundSynthesisTemperature: 0.4,
    supportsDisableThinking: true,
    recommendedEffortLight: "none",
    recommendedEffortSynthesis: "low",
    rationaleCode: "thinking_balanced",
  },
  {
    familyId: "nanbeige",
    familyLabel: "Nanbeige",
    pattern: /(?:^|[^a-z0-9])nanbeige(?:[-_.\s\d]|$)/iu,
    chatDefaultTemperature: 0.6,
    backgroundStructuredTemperature: 0.3,
    backgroundSynthesisTemperature: 0.4,
    supportsDisableThinking: true,
    recommendedEffortLight: "none",
    recommendedEffortSynthesis: "low",
    rationaleCode: "thinking_balanced",
  },
  {
    familyId: "glm",
    familyLabel: "GLM",
    pattern: /(?:^|[^a-z0-9])(?:glm|chatglm)(?:[-_.\s\d]|$)/iu,
    chatDefaultTemperature: 0.7,
    backgroundStructuredTemperature: 0.3,
    backgroundSynthesisTemperature: 0.4,
    supportsDisableThinking: true,
    recommendedEffortLight: "none",
    recommendedEffortSynthesis: "low",
    rationaleCode: "thinking_balanced",
  },
];

const GENERIC_DEFAULT_PROFILE: Omit<
  ModelSamplingProfile,
  "parameterBillions" | "parameterTier"
> = {
  familyId: "generic_default",
  familyLabel: "General default",
  isGenericDefault: true,
  chatDefaultTemperature: 0.7,
  backgroundStructuredTemperature: 0.3,
  backgroundSynthesisTemperature: 0.4,
  supportsDisableThinking: true,
  recommendedEffortLight: "low",
  recommendedEffortSynthesis: "low",
  rationaleCode: "generic_default",
};

/**
 * Extracts total parameter count in billions from a model identifier or display
 * label (for example `Spark-X2.6-4B-Q4_K_M` -> `4`, `Qwen3.8-27B` -> `27`,
 * `Ling-3.0-Tiny` -> `7.9`, `Qwen4-35B-A3B` -> `35`, `E4B` -> `4`).
 */
export function parseModelParameterBillions(
  modelId?: string,
  modelLabel?: string,
): number | undefined {
  const combined = `${modelId ?? ""} ${modelLabel ?? ""}`.trim();
  if (!combined) return undefined;
  // Match explicit `<num>B` tokens (excluding active-MoE `A3B` when a total `<num>B` precedes it).
  const matches = [
    ...combined.matchAll(
      /(?:^|[^a-z0-9])(a|e)?(\d+(?:\.\d+)?)b(?:$|[^a-z0-9])/giu,
    ),
  ];
  let fallbackActive: number | undefined;
  for (const match of matches) {
    const prefix = (match[1] ?? "").toLowerCase();
    const raw = Number.parseFloat(match[2] ?? "");
    if (!Number.isFinite(raw) || raw <= 0 || raw > 2000) continue;
    if (prefix === "a") {
      if (fallbackActive === undefined) fallbackActive = raw;
      continue;
    }
    return raw;
  }
  if (fallbackActive !== undefined) return fallbackActive;
  // Known catalog alias without explicit `B` suffix in ID.
  if (
    /(?:^|[^a-z0-9])ling[-_.\s]?3(?:\.0)?[-_.\s]?tiny(?:$|[^a-z0-9])/iu.test(
      combined,
    )
  ) {
    return 7.9;
  }
  if (
    /(?:^|[^a-z0-9])inkling[-_.\s]?2[-_.\s]?mini(?:$|[^a-z0-9])/iu.test(
      combined,
    )
  ) {
    return 26.4;
  }
  return undefined;
}

export function classifyModelParameterTier(
  parameterBillions?: number,
): ModelParameterTier {
  if (
    parameterBillions === undefined ||
    !Number.isFinite(parameterBillions) ||
    parameterBillions <= 0
  ) {
    return "unknown";
  }
  if (parameterBillions <= 6) return "small";
  if (parameterBillions <= 16) return "medium";
  return "large";
}

export function resolveModelSamplingProfile(
  modelId?: string,
  modelLabel?: string,
): ModelSamplingProfile {
  const combined = `${modelId ?? ""} ${modelLabel ?? ""}`.trim();
  const parameterBillions = parseModelParameterBillions(modelId, modelLabel);
  const parameterTier = classifyModelParameterTier(parameterBillions);
  if (combined) {
    for (const rule of FAMILY_PROFILE_RULES) {
      if (rule.pattern.test(combined)) {
        return {
          familyId: rule.familyId,
          familyLabel: rule.familyLabel,
          isGenericDefault: false,
          chatDefaultTemperature: rule.chatDefaultTemperature,
          backgroundStructuredTemperature: rule.backgroundStructuredTemperature,
          backgroundSynthesisTemperature: rule.backgroundSynthesisTemperature,
          supportsDisableThinking: rule.supportsDisableThinking,
          recommendedEffortLight: rule.recommendedEffortLight,
          recommendedEffortSynthesis: rule.recommendedEffortSynthesis,
          ...(parameterBillions !== undefined ? { parameterBillions } : {}),
          parameterTier,
          rationaleCode: rule.rationaleCode,
        };
      }
    }
  }
  return {
    ...GENERIC_DEFAULT_PROFILE,
    ...(parameterBillions !== undefined ? { parameterBillions } : {}),
    parameterTier,
  };
}

export function normalizeTemperature(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value < 0 || value > 2) return undefined;
  return Math.round(value * 100) / 100;
}

export function recommendedTemperatureForWorkload(
  profile: ModelSamplingProfile,
  workloadKind?: string,
): number {
  if (!workloadKind || STRUCTURED_LIGHT_WORKLOADS.has(workloadKind)) {
    return profile.backgroundStructuredTemperature;
  }
  return profile.backgroundSynthesisTemperature;
}

export function resolveEffectiveTemperature(options: {
  readonly modelId?: string;
  readonly modelLabel?: string;
  readonly workloadKind?: string;
  readonly configuredTemperature?: number | null;
}): EffectiveTemperatureResolution {
  const profile = resolveModelSamplingProfile(
    options.modelId,
    options.modelLabel,
  );
  const recommendedTemperature = recommendedTemperatureForWorkload(
    profile,
    options.workloadKind,
  );
  const configured = normalizeTemperature(options.configuredTemperature);
  if (configured !== undefined) {
    return {
      temperature: configured,
      recommendedTemperature,
      source: "custom",
      profile,
    };
  }
  return {
    temperature: recommendedTemperature,
    recommendedTemperature,
    source: profile.isGenericDefault ? "generic_default" : "model_recommended",
    profile,
  };
}

export function recommendedEffortForWorkload(
  profile: ModelSamplingProfile,
  workloadKind: string,
  allowedEfforts?: readonly string[],
): BackgroundReasoningEffort {
  const isLight = STRUCTURED_LIGHT_WORKLOADS.has(workloadKind);
  let desired: BackgroundReasoningEffort = isLight
    ? profile.recommendedEffortLight
    : profile.recommendedEffortSynthesis;
  if (desired === "none" && !profile.supportsDisableThinking) {
    desired = "low";
  }
  if (!allowedEfforts || allowedEfforts.length === 0) {
    return desired;
  }
  const allowed = new Set(
    allowedEfforts.map((entry) => {
      const normalized = entry.trim().toLowerCase();
      return normalized === "off" ? "none" : normalized;
    }),
  );
  if (allowed.has(desired)) return desired;
  const order: readonly BackgroundReasoningEffort[] = [
    "none",
    "low",
    "medium",
    "high",
  ];
  const desiredIdx = order.indexOf(desired);
  for (let i = desiredIdx + 1; i < order.length; i += 1) {
    const candidate = order[i]!;
    if (allowed.has(candidate)) return candidate;
  }
  for (let i = desiredIdx - 1; i >= 0; i -= 1) {
    const candidate = order[i]!;
    if (allowed.has(candidate)) return candidate;
  }
  return desired;
}

export function resolveLocalBackgroundMaxTokens(
  kind: string,
): number | undefined {
  return LOCAL_BACKGROUND_MAX_TOKENS_BY_KIND[kind];
}

export function resolveTieredPresetPlan(options: {
  readonly modelId?: string;
  readonly modelLabel?: string;
  readonly isLocalModel: boolean;
  readonly strategy: BackgroundPresetStrategy;
  readonly allowedEfforts?: readonly string[];
}): TieredPresetPlan {
  const profile = resolveModelSamplingProfile(
    options.modelId,
    options.modelLabel,
  );
  const recommendedStrategy: BackgroundPresetStrategy =
    options.isLocalModel &&
    (profile.parameterTier === "small" || profile.parameterTier === "medium")
      ? "smart_tiered"
      : "all_local";

  let routedWorkloads: readonly BackgroundWorkloadKind[];
  if (options.strategy === "all_local") {
    routedWorkloads = ALL_PRESET_BACKGROUND_WORKLOADS;
  } else if (!options.isLocalModel || profile.parameterTier === "large") {
    routedWorkloads = ALL_PRESET_BACKGROUND_WORKLOADS;
  } else if (profile.parameterTier === "medium") {
    routedWorkloads = MEDIUM_LOCAL_TIER_WORKLOADS;
  } else {
    // Small (<= 6B) or unrecognized local model defaults conservatively to lightweight structured tasks.
    routedWorkloads = SMALL_LOCAL_TIER_WORKLOADS;
  }

  const routedSet = new Set<BackgroundWorkloadKind>(routedWorkloads);
  const keptOnAnotherMeWorkloads = ALL_PRESET_BACKGROUND_WORKLOADS.filter(
    (kind) => !routedSet.has(kind),
  );
  const perWorkloadEffort: Partial<
    Record<BackgroundWorkloadKind, BackgroundReasoningEffort>
  > = {};
  for (const kind of routedWorkloads) {
    perWorkloadEffort[kind] = recommendedEffortForWorkload(
      profile,
      kind,
      options.allowedEfforts,
    );
  }
  return {
    strategy: options.strategy,
    recommendedStrategy,
    profile,
    routedWorkloads,
    keptOnAnotherMeWorkloads,
    perWorkloadEffort,
    showSmallModelAllLocalWarning:
      options.strategy === "all_local" &&
      options.isLocalModel &&
      profile.parameterTier === "small",
  };
}
