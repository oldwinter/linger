/**
 * Per-model-family sampling temperature, reasoning effort, output token caps,
 * capability filtering, and parameter-size tiering profiles for background
 * workloads.
 *
 * Shared by Node Services (execution defaults & capability filtering) and Web
 * (explicit Settings UI) so the temperature, supported controls, and tiering
 * displayed in Settings always match runtime behavior.
 */

import { managedPiModelSource } from "./local-pi-model.js";

export type ModelSamplingFamilyId =
  | "spark"
  | "qwen_thinking"
  | "deepseek_r1"
  | "deepseek_instruct"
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

export type TemperatureUnsupportedReason =
  | "runtime_fixed_temperature"
  | "model_fixed_temperature"
  | "session_fixed_temperature";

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

export interface ModelSamplingCapabilities {
  readonly isLocalModel: boolean;
  readonly supportsTemperature: boolean;
  readonly maxTemperature: number;
  readonly temperatureUnsupportedReason?: TemperatureUnsupportedReason;
  readonly supportsThinkingNone: boolean;
  readonly allowedEfforts?: readonly BackgroundReasoningEffort[];
  readonly profile: ModelSamplingProfile;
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

/** Lightweight + moderate synthesis workloads suitable for 7B-19B local models. */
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

const CLOUD_PROVIDER_PREFIXES: readonly string[] = [
  "openai/",
  "anthropic/",
  "google/",
  "gemini/",
  "openrouter/",
  "xai/",
  "groq/",
  "together/",
  "fireworks/",
  "mistral/",
  "cohere/",
  "bedrock/",
  "azure/",
  "vertex/",
];

const LOCAL_PROVIDER_PREFIXES: readonly string[] = [
  "localmodels-library/",
  "localmodels-llm/",
  "localmodels/",
  "local/",
  "ollama/",
  "lmstudio/",
  "lm-studio/",
  "omlx/",
  "mlx/",
  "vllm/",
  "llamacpp/",
  "llama.cpp/",
];

const FIXED_TEMPERATURE_REASONING_MODEL_PATTERN =
  /(?:^|[/:])(?:o1|o3|o4|gpt-5|deepseek-reasoner|deepseek-v3-thinking|gemini-2\.0-flash-thinking|claude-3[-_.]7-sonnet|claude-(?:sonnet|opus|haiku)-4|claude-5)(?:[-_.\s:]|$)/iu;

/**
 * Exact allowlist of classic non-thinking cloud model IDs (canonical basename
 * after stripping provider prefixes) mapped to their provider's maximum valid
 * `temperature`. Broad wildcard prefixes are intentionally forbidden so
 * unverified or thinking variants (e.g. `gpt-4o-unknown`, `deepseek-v3-thinking`,
 * `claude-sonnet-4-6`, `claude-opus-4-7`) are uniformly rejected across UI,
 * Node Services, Local Daemon, and Pi extensions.
 */
const EXACT_CLOUD_TEMPERATURE_MAX_BY_MODEL: Readonly<Record<string, number>> = {
  // OpenAI classic non-thinking (0..2)
  "gpt-4o": 2,
  "gpt-4o-2024-05-13": 2,
  "gpt-4o-2024-08-06": 2,
  "gpt-4o-2024-11-20": 2,
  "gpt-4o-mini": 2,
  "gpt-4o-mini-2024-07-18": 2,
  "gpt-4.1": 2,
  "gpt-4.1-2025-04-14": 2,
  "gpt-4.1-mini": 2,
  "gpt-4.1-mini-2025-04-14": 2,
  "gpt-4.1-nano": 2,
  "gpt-4.1-nano-2025-04-14": 2,
  "gpt-4-turbo": 2,
  "gpt-4-turbo-2024-04-09": 2,
  "gpt-4-0613": 2,
  "gpt-3.5-turbo": 2,
  "gpt-3.5-turbo-0125": 2,
  // Anthropic classic non-thinking Claude 3 / 3.5 ONLY (strictly 0..1)
  "claude-3-5-sonnet-latest": 1,
  "claude-3-5-sonnet-20241022": 1,
  "claude-3-5-sonnet-20240620": 1,
  "claude-3-5-haiku-latest": 1,
  "claude-3-5-haiku-20241022": 1,
  "claude-3-haiku-20240307": 1,
  "claude-3-sonnet-20240229": 1,
  "claude-3-opus-20240229": 1,
  // DeepSeek classic non-thinking (0..2; excludes deepseek-reasoner & deepseek-v3-thinking)
  "deepseek-chat": 2,
  "deepseek-v3": 2,
  "deepseek-v3-0324": 2,
  "deepseek-v3.1": 2,
  // Google classic non-thinking (0..2; excludes thinking & 2.5+ reasoning)
  "gemini-1.5-pro": 2,
  "gemini-1.5-pro-002": 2,
  "gemini-1.5-flash": 2,
  "gemini-1.5-flash-002": 2,
  "gemini-2.0-flash": 2,
  "gemini-2.0-flash-001": 2,
  "gemini-2.0-flash-lite": 2,
  "gemini-2.0-flash-lite-001": 2,
};

function canonicalModelBasenameLower(modelId?: string): string {
  const trimmed =
    typeof modelId === "string" ? modelId.trim().toLowerCase() : "";
  if (!trimmed) return "";
  const slashIdx = trimmed.lastIndexOf("/");
  return slashIdx >= 0 && slashIdx < trimmed.length - 1
    ? trimmed.slice(slashIdx + 1)
    : trimmed;
}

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
    pattern: /(?:^|[^a-z0-9])spark(?:[-_.\s:]?x?\d|$)/iu,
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
    pattern: /(?:^|[^a-z0-9])deepseek[-_.\s]?r1(?:[-_.\s:]|$)/iu,
    chatDefaultTemperature: 0.6,
    backgroundStructuredTemperature: 0.5,
    backgroundSynthesisTemperature: 0.6,
    supportsDisableThinking: false,
    recommendedEffortLight: "low",
    recommendedEffortSynthesis: "low",
    rationaleCode: "deepseek_anti_collapse",
  },
  {
    familyId: "deepseek_instruct",
    familyLabel: "DeepSeek",
    pattern:
      /(?:^|[^a-z0-9])deepseek[-_.\s]?(?:coder|v\d|chat|lite|prover)(?:[-_.\s:]|$)/iu,
    chatDefaultTemperature: 0.7,
    backgroundStructuredTemperature: 0.2,
    backgroundSynthesisTemperature: 0.3,
    supportsDisableThinking: true,
    recommendedEffortLight: "none",
    recommendedEffortSynthesis: "none",
    rationaleCode: "instruct_deterministic",
  },
  {
    familyId: "qwen_thinking",
    familyLabel: "Qwen3 / Qwen4",
    pattern:
      /(?:^|[^a-z0-9])(?:qwen[-_.\s]?[34](?:\.\d+)?|qwq)(?:[-_.\s:]|$)/iu,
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
    pattern: /(?:^|[^a-z0-9])gemma(?:[-_.\s:\d]|$)/iu,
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
    pattern: /(?:^|[^a-z0-9])lfm(?:[-_.\s:\d]|$)/iu,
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
    pattern: /(?:^|[^a-z0-9])(?:meta-llama|llama)(?:[-_.\s:\d]|$)/iu,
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
      /(?:^|[^a-z0-9])(?:mistral|mixtral|codestral|devstral|ministral)(?:[-_.\s:\d]|$)/iu,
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
    pattern: /(?:^|[^a-z0-9])minicpm(?:[-_.\s:\d]|$)/iu,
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
    pattern: /(?:^|[^a-z0-9])ling(?:[-_.\s:]\d|$)/iu,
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
    pattern: /(?:^|[^a-z0-9])inkling(?:[-_.\s:\d]|$)/iu,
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
    pattern: /(?:^|[^a-z0-9])nanbeige(?:[-_.\s:\d]|$)/iu,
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
    pattern: /(?:^|[^a-z0-9])(?:glm|chatglm)(?:[-_.\s:\d]|$)/iu,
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

function modelNameCandidates(
  modelId?: string,
  modelLabel?: string,
): readonly string[] {
  const candidates: string[] = [];
  const trimmedId = typeof modelId === "string" ? modelId.trim() : "";
  if (trimmedId) {
    const slashIdx = trimmedId.lastIndexOf("/");
    if (slashIdx >= 0 && slashIdx < trimmedId.length - 1) {
      candidates.push(trimmedId.slice(slashIdx + 1));
    }
  }
  const trimmedLabel = typeof modelLabel === "string" ? modelLabel.trim() : "";
  if (trimmedLabel) {
    candidates.push(trimmedLabel);
  }
  if (trimmedId) {
    candidates.push(trimmedId);
  }
  return candidates;
}

const BARE_FAMILY_PREFIX_PATTERN =
  /(?:^|[-_/])(?:qwen|llama|gemma|mistral|mixtral|deepseek|phi|glm|spark|ling|lfm|minicpm|nanbeige)$/iu;

function extractParameterBillionsFromSegment(
  segment: string,
): number | undefined {
  const explicitMatches = [
    ...segment.matchAll(
      /(?:^|[^a-z0-9])(a|e)?(\d+(?:\.\d+)?)b(?:$|[^a-z0-9])/giu,
    ),
  ];

  // 1. Prefer explicit dot-decimal `<int>.<frac>B` (e.g. `1.7B`, `0.6B`, `6.7B`).
  let fallbackActive: number | undefined;
  for (const match of explicitMatches) {
    const prefix = (match[1] ?? "").toLowerCase();
    const rawStr = match[2] ?? "";
    if (!rawStr.includes(".")) continue;
    const raw = Number.parseFloat(rawStr);
    if (!Number.isFinite(raw) || raw <= 0 || raw > 2000) continue;
    if (prefix === "a") {
      if (fallbackActive === undefined) fallbackActive = raw;
      continue;
    }
    return raw;
  }

  // 2. For sanitized lowercase slugs without dots (e.g. `localmodels-lib-qwen3-1-7b`),
  // recognize slug-encoded small decimals (`0-6b`, `1-7b`, `2-5b`, `3-8b`) while
  // never misreading `<family>-<version>-<size>b` (like `qwen-3-4b`) as a decimal.
  if (!segment.includes(".") && segment === segment.toLowerCase()) {
    const slugDecimalMatches = [
      ...segment.matchAll(/(?:^|[-_/])(a|e)?([0-3])[-_]([1-9])b(?=$|[-_/])/giu),
    ];
    for (const match of slugDecimalMatches) {
      const matchIndex = match.index ?? 0;
      const before = segment.slice(0, matchIndex);
      if (BARE_FAMILY_PREFIX_PATTERN.test(before)) continue;
      const prefix = (match[1] ?? "").toLowerCase();
      const raw = Number.parseFloat(`${match[2]}.${match[3]}`);
      if (!Number.isFinite(raw) || raw <= 0 || raw > 2000) continue;
      if (prefix === "a") {
        if (fallbackActive === undefined) fallbackActive = raw;
        continue;
      }
      return raw;
    }
  }

  // 3. Explicit integer `<num>B` tokens (e.g. `4B`, `9B`, `17B`, `27B`, `35B`).
  for (const match of explicitMatches) {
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

  // Known catalog aliases without explicit `B` suffix in ID.
  if (
    /(?:^|[^a-z0-9])ling[-_.\s]?3(?:\.0)?[-_.\s]?tiny(?:$|[^a-z0-9])/iu.test(
      segment,
    )
  ) {
    return 7.9;
  }
  if (
    /(?:^|[^a-z0-9])inkling[-_.\s]?2[-_.\s]?mini(?:$|[^a-z0-9])/iu.test(segment)
  ) {
    return 26.4;
  }
  return undefined;
}

/**
 * Extracts total parameter count in billions from a model identifier or display
 * label (for example `Spark-X2.6-4B-Q4_K_M` -> `4`, `localmodels-lib-qwen3-1-7b/Qwen3-1.7B`
 * -> `1.7`, `Qwen3.8-27B` -> `27`, `Ling-3.0-Tiny` -> `7.9`, `Qwen4-35B-A3B` -> `35`,
 * `E4B` -> `4`). Prioritizes the real model name segment and display label over
 * sanitized provider prefixes.
 */
export function parseModelParameterBillions(
  modelId?: string,
  modelLabel?: string,
): number | undefined {
  for (const candidate of modelNameCandidates(modelId, modelLabel)) {
    const parsed = extractParameterBillionsFromSegment(candidate);
    if (parsed !== undefined) return parsed;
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
  if (parameterBillions < 20) return "medium";
  return "large";
}

/**
 * Trusted local-model provenance check shared across Web Settings UI and Node
 * Services execution. Relies strictly on explicit managed local providers or
 * local engine prefixes (`localmodels-*`, `ollama/`, `lmstudio/`, `omlx/`,
 * `local/`) plus non-subscription link provenance; NEVER guesses locality from
 * model-name suffixes such as `-FP16`, `-Q4`, or `gguf`.
 */
export function isTrustedLocalModelTarget(
  runtimeType: string | undefined,
  modelId: string | undefined,
  modelLink?: string,
): boolean {
  if (runtimeType !== "pi") return false;
  if (modelLink === "subscription") return false;
  const trimmed = typeof modelId === "string" ? modelId.trim() : "";
  if (!trimmed || trimmed === "__runtime_default__") return false;
  const source = managedPiModelSource(trimmed);
  if (source === "byok") return false;
  if (source === "local") return true;
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("subscription/") ||
    CLOUD_PROVIDER_PREFIXES.some((prefix) => lower.startsWith(prefix))
  ) {
    return false;
  }
  return LOCAL_PROVIDER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * Unified local-model target classifier shared between Web Settings UI and
 * Node Services background model execution so both layers agree on trusted
 * local Pi engines versus cloud/BYOK/subscription endpoints.
 */
export function isLocalModelTarget(
  runtimeType: string | undefined,
  modelId: string | undefined,
  modelLink?: string,
): boolean {
  return isTrustedLocalModelTarget(runtimeType, modelId, modelLink);
}

/**
 * Returns true for fixed-temperature reasoning / GPT-5 / Claude Opus 4.7+
 * models that unconditionally reject arbitrary sampling temperature overrides.
 * Strictly evaluates canonical `modelId` only (never display labels).
 */
export function isFixedTemperatureReasoningModel(modelId?: string): boolean {
  const canonical = typeof modelId === "string" ? modelId.trim() : "";
  if (!canonical) return false;
  return FIXED_TEMPERATURE_REASONING_MODEL_PATTERN.test(canonical);
}

/**
 * Returns the maximum valid `temperature` for an exact-allowlisted classic
 * non-thinking cloud model (`1.0` for classic Anthropic Claude 3/3.5, `2.0`
 * for classic OpenAI/DeepSeek/Gemini), or `undefined` for all other cloud
 * models (including hybrid-thinking Claude 3.7/4.x, `gpt-4o-unknown`,
 * `deepseek-v3-thinking`, `gpt-5*`, `o1`/`o3`/`o4*`, and unknown cloud IDs).
 * Strictly evaluates canonical `modelId` only (never display labels).
 */
export function resolveCloudTemperatureMax(
  modelId?: string,
): number | undefined {
  const canonical = typeof modelId === "string" ? modelId.trim() : "";
  if (!canonical || isFixedTemperatureReasoningModel(canonical)) {
    return undefined;
  }
  const base = canonicalModelBasenameLower(canonical);
  if (!base) return undefined;
  return Object.prototype.hasOwnProperty.call(
    EXACT_CLOUD_TEMPERATURE_MAX_BY_MODEL,
    base,
  )
    ? EXACT_CLOUD_TEMPERATURE_MAX_BY_MODEL[base]
    : undefined;
}

/**
 * Exact allowlist of classic non-thinking cloud/BYOK model versions that
 * reliably accept custom sampling `temperature` overrides across Pi BYOK
 * providers. Display labels NEVER unlock unknown cloud models.
 */
export function isKnownTemperatureCapableCloudModel(modelId?: string): boolean {
  return resolveCloudTemperatureMax(modelId) !== undefined;
}

export function normalizeAllowedReasoningEfforts(
  allowedEfforts?: readonly string[],
): readonly BackgroundReasoningEffort[] | undefined {
  if (!Array.isArray(allowedEfforts) || allowedEfforts.length === 0) {
    return undefined;
  }
  const order: readonly BackgroundReasoningEffort[] = [
    "none",
    "low",
    "medium",
    "high",
  ];
  const present = new Set<BackgroundReasoningEffort>();
  for (const entry of allowedEfforts) {
    if (typeof entry !== "string") continue;
    const normalized = entry.trim().toLowerCase();
    if (normalized === "off" || normalized === "none") {
      present.add("none");
    } else if (
      normalized === "low" ||
      normalized === "medium" ||
      normalized === "high"
    ) {
      present.add(normalized);
    }
  }
  if (present.size === 0) return undefined;
  return order.filter((effort) => present.has(effort));
}

export function resolveModelSamplingProfile(
  modelId?: string,
  modelLabel?: string,
): ModelSamplingProfile {
  const candidates = modelNameCandidates(modelId, modelLabel);
  const parameterBillions = parseModelParameterBillions(modelId, modelLabel);
  const parameterTier = classifyModelParameterTier(parameterBillions);
  for (const candidate of candidates) {
    for (const rule of FAMILY_PROFILE_RULES) {
      if (rule.pattern.test(candidate)) {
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

/**
 * Resolves exact sampling and reasoning-off capabilities for a final executing
 * target (runtime + model + optional workload kind + discovered allowed efforts).
 */
export function resolveModelSamplingCapabilities(options: {
  readonly runtimeType?: string;
  readonly modelId?: string;
  readonly modelLabel?: string;
  readonly modelLink?: string;
  readonly workloadKind?: string;
  readonly allowedEfforts?: readonly string[];
  readonly reasoningEffort?: string;
}): ModelSamplingCapabilities {
  const isLocalModel = isLocalModelTarget(
    options.runtimeType,
    options.modelId,
    options.modelLink,
  );
  // Display labels only assist family/temperature recommendations for verified
  // trusted local models; cloud/BYOK models strictly evaluate canonical modelId.
  const profile = resolveModelSamplingProfile(
    options.modelId,
    isLocalModel ? options.modelLabel : undefined,
  );
  const normalizedAllowed = normalizeAllowedReasoningEfforts(
    options.allowedEfforts,
  );
  const fixedTempModel = isFixedTemperatureReasoningModel(options.modelId);

  const cloudMaxTemp = isLocalModel
    ? undefined
    : resolveCloudTemperatureMax(options.modelId);
  let supportsTemperature: boolean;
  let maxTemperature = 2;
  let temperatureUnsupportedReason: TemperatureUnsupportedReason | undefined;
  if (options.workloadKind === "look_around") {
    supportsTemperature = false;
    temperatureUnsupportedReason = "session_fixed_temperature";
  } else if (options.runtimeType !== "pi") {
    supportsTemperature = false;
    temperatureUnsupportedReason = "runtime_fixed_temperature";
  } else if (fixedTempModel) {
    supportsTemperature = false;
    temperatureUnsupportedReason = "model_fixed_temperature";
  } else if (isLocalModel) {
    supportsTemperature = true;
    maxTemperature = 2;
  } else if (cloudMaxTemp !== undefined) {
    supportsTemperature = true;
    maxTemperature = cloudMaxTemp;
  } else {
    supportsTemperature = false;
    temperatureUnsupportedReason = "model_fixed_temperature";
  }

  let supportsThinkingNone: boolean;
  if (normalizedAllowed !== undefined) {
    supportsThinkingNone = normalizedAllowed.includes("none");
  } else if (fixedTempModel) {
    supportsThinkingNone = false;
  } else if (options.runtimeType === "pi") {
    supportsThinkingNone = profile.supportsDisableThinking;
  } else {
    // Non-Pi runtimes only disable thinking when their model catalog advertises
    // "none"/"off" (or Claude's explicit --thinking disabled path).
    supportsThinkingNone = options.runtimeType === "claude";
  }

  return {
    isLocalModel,
    supportsTemperature,
    maxTemperature,
    ...(temperatureUnsupportedReason !== undefined
      ? { temperatureUnsupportedReason }
      : {}),
    supportsThinkingNone,
    ...(normalizedAllowed !== undefined
      ? { allowedEfforts: normalizedAllowed }
      : {}),
    profile,
  };
}

export function normalizeTemperature(
  value: unknown,
  maxTemperature = 2,
): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value < 0 || value > maxTemperature) return undefined;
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
  const normalizedAllowed = normalizeAllowedReasoningEfforts(allowedEfforts);
  if (!normalizedAllowed || normalizedAllowed.length === 0) {
    return desired;
  }
  const allowed = new Set<BackgroundReasoningEffort>(normalizedAllowed);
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
    options.isLocalModel && profile.parameterTier !== "large"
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
