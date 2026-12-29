import { isTrustedLocalModelTarget } from "@linger/service-kit/local-model-sampling";
import {
  managedPiModelSource,
  normalizeLocalPiModel,
} from "@linger/service-kit/local-pi-model";
import type {
  LocalModelsSnapshot,
  ModelInvoke,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  isOfflineBatchModelCall,
  isStandbyManagedCall,
  type ModelCallKind,
} from "./model-tasks.js";
import type {
  LocalRuntimeType,
  SystemWorkloadKind,
} from "./runtime-model-call-teamhub.js";
import {
  isLocalPiModelOnStandby,
  isLocalPiModelWakeableStandby,
  loadedLocalPiModels,
  localStandbyFingerprint,
  resolveStandbyPolicy,
  shouldFallbackWhenStandby,
} from "./agent/runner-gateway/standby-policy.js";

/** Background availability circuit breaker bounds per (computerId, runtimeType).
 * Interactive calls bypass this gate so background failures never starve them. */
const BACKGROUND_BREAKER_THRESHOLD = 2;
const BACKGROUND_BREAKER_BASE_MS = 30_000;
const BACKGROUND_BREAKER_MAX_MS = 30 * 60_000;
const MAX_BACKGROUND_BREAKER_ENTRIES = 1_024;

const BACKGROUND_WORKLOAD_KINDS: ReadonlySet<SystemWorkloadKind> = new Set([
  "wiki",
  "wiki_lint",
  "memory",
  "agent_memory",
  "profile_insight",
  "personal_pulse",
  "triage",
]);

const STANDBY_FALLBACK_RUNTIME_ORDER: readonly ModelInvoke["runtime_type"][] = [
  "claude",
  "codex",
  "antigravity",
  "gemini",
  "cursor",
  "opencode",
  "hermes",
  "dsh",
];

export type BackgroundBreakerFailureKind =
  | "runtime_unavailable"
  | "local_model_standby";

export interface BackgroundBreakerEntry {
  failures: number;
  openUntil: number;
  modelsFingerprint: string;
  probeInFlight: boolean;
  failureKind: BackgroundBreakerFailureKind;
}

export interface StandbyRuntimeModelInfo {
  readonly id: string;
  readonly label?: string;
  readonly runtimeModel?: string;
  readonly contextWindow?: number;
  readonly isDefault?: boolean;
  readonly allowedReasoningEffort?: readonly string[];
  readonly link?: "api" | "subscription";
}

export interface StandbyGatewayView {
  supportsModelInvoke(
    computerId: string,
    runtimeType: LocalRuntimeType,
  ): boolean;
  runtimeModels(
    computerId: string,
    runtimeType: LocalRuntimeType,
  ): readonly StandbyRuntimeModelInfo[] | undefined;
  localModelsSnapshot?(computerId: string): LocalModelsSnapshot | undefined;
}

export interface StandbyFallbackTarget<
  TModel extends StandbyRuntimeModelInfo = StandbyRuntimeModelInfo,
> {
  readonly runtimeType: ModelInvoke["runtime_type"];
  readonly model?: TModel;
  readonly wireModel?: string;
  readonly loadedLocalFallback: boolean;
}

export function isBackgroundWorkloadKind(
  workloadKind: SystemWorkloadKind | undefined,
): boolean {
  return (
    workloadKind !== undefined && BACKGROUND_WORKLOAD_KINDS.has(workloadKind)
  );
}

export function defaultRuntimeModel<TModel extends StandbyRuntimeModelInfo>(
  models: readonly TModel[] | undefined,
): TModel | undefined {
  if (!models?.length) return undefined;
  return (
    models.find(({ isDefault }) => isDefault) ??
    (models.length === 1 ? models[0] : undefined)
  );
}

export function runtimeModelsFingerprint(
  models: readonly StandbyRuntimeModelInfo[] | undefined,
): string {
  if (!models?.length) return "";
  return models
    .map(
      (model) =>
        `${model.id}:${model.isDefault ? 1 : 0}:${model.contextWindow ?? ""}`,
    )
    .join("\n");
}

export function buildBackgroundBreakerFingerprint(
  snapshot: LocalModelsSnapshot | undefined,
  runtimeType: ModelInvoke["runtime_type"],
  wireModel: string | undefined,
  runtimeModels: readonly StandbyRuntimeModelInfo[] | undefined,
): string {
  const standbyFp = localStandbyFingerprint(snapshot, runtimeType, wireModel);
  const catalogFp = runtimeModelsFingerprint(runtimeModels);
  return standbyFp
    ? `${wireModel ?? ""}\n${catalogFp}\n${standbyFp}`
    : `${wireModel ?? ""}\n${catalogFp}`;
}

export function backgroundBreakerKey(
  computerId: string,
  runtimeType: ModelInvoke["runtime_type"],
): string {
  return `${computerId}\n${runtimeType}`;
}

export function backgroundBreakerFailureKind(error: {
  readonly kind: string;
  readonly runtimeOutcome?: string;
}): BackgroundBreakerFailureKind | undefined {
  if (
    error.kind === "runtime_unavailable" &&
    error.runtimeOutcome !== "unsupported"
  ) {
    return "runtime_unavailable";
  }
  if (error.kind === "local_model_standby") {
    return "local_model_standby";
  }
  return undefined;
}

export function isBackgroundBreakerOpen(
  breakers: ReadonlyMap<string, BackgroundBreakerEntry>,
  now: number,
  key: string,
  modelsFingerprint: string,
): boolean {
  const entry = breakers.get(key);
  if (!entry || entry.modelsFingerprint !== modelsFingerprint) return false;
  if (entry.failures < BACKGROUND_BREAKER_THRESHOLD) return false;
  return now < entry.openUntil || entry.probeInFlight;
}

export function admitBackgroundCall(
  breakers: Map<string, BackgroundBreakerEntry>,
  now: number,
  key: string,
  modelsFingerprint: string,
): {
  readonly admitted: boolean;
  readonly claimedProbe: boolean;
  readonly failureKind?: BackgroundBreakerFailureKind;
} {
  const entry = breakers.get(key);
  if (!entry) return { admitted: true, claimedProbe: false };
  if (entry.modelsFingerprint !== modelsFingerprint) {
    breakers.delete(key);
    return { admitted: true, claimedProbe: false };
  }
  if (entry.failures < BACKGROUND_BREAKER_THRESHOLD) {
    return { admitted: true, claimedProbe: false };
  }
  if (now < entry.openUntil || entry.probeInFlight) {
    return {
      admitted: false,
      claimedProbe: false,
      failureKind: entry.failureKind,
    };
  }
  entry.probeInFlight = true;
  return { admitted: true, claimedProbe: true };
}

export function recordBackgroundBreakerFailure(
  breakers: Map<string, BackgroundBreakerEntry>,
  now: number,
  key: string,
  modelsFingerprint: string,
  releaseProbe: boolean,
  failureKind: BackgroundBreakerFailureKind,
): void {
  const existing = breakers.get(key);
  const entry =
    existing &&
    existing.modelsFingerprint === modelsFingerprint &&
    existing.failureKind === failureKind
      ? existing
      : {
          failures: 0,
          openUntil: 0,
          modelsFingerprint,
          probeInFlight: false,
          failureKind,
        };
  if (releaseProbe) entry.probeInFlight = false;
  entry.failures += 1;
  if (entry.failures >= BACKGROUND_BREAKER_THRESHOLD) {
    const shift = Math.min(entry.failures - BACKGROUND_BREAKER_THRESHOLD, 10);
    const delay = Math.min(
      BACKGROUND_BREAKER_BASE_MS * 2 ** shift,
      BACKGROUND_BREAKER_MAX_MS,
    );
    entry.openUntil = now + delay;
  }
  if (!breakers.has(key) && breakers.size >= MAX_BACKGROUND_BREAKER_ENTRIES) {
    for (const [breakerKey, candidate] of breakers) {
      if (!candidate.probeInFlight && candidate.openUntil <= now) {
        breakers.delete(breakerKey);
      }
    }
    while (breakers.size >= MAX_BACKGROUND_BREAKER_ENTRIES) {
      const oldest = breakers.keys().next().value;
      if (oldest === undefined) break;
      breakers.delete(oldest);
    }
  }
  breakers.set(key, entry);
}

export function releaseBackgroundProbe(
  breakers: Map<string, BackgroundBreakerEntry>,
  key: string,
): void {
  const entry = breakers.get(key);
  if (entry) entry.probeInFlight = false;
}

const MODEL_FAMILY_PATTERNS: readonly (readonly [string, RegExp])[] = [
  // Check distilled/specialized names before base architectures (e.g. deepseek-r1-distill-qwen, google/gemma).
  ["deepseek", /(?:^|[^a-z0-9])deepseek(?:[-_.\s\d]|$)/iu],
  ["gemma", /(?:^|[^a-z0-9])gemma(?:[-_.\s\d]|$)/iu],
  ["anthropic", /(?:^|[^a-z0-9])(?:claude|anthropic)(?:[-_.\s\d]|$)/iu],
  [
    "openai",
    /(?:^|[^a-z0-9])(?:openai|chatgpt|codex|gpt(?:[-_.\s\d]|$)|o[134](?:[-_.\s]|$))/iu,
  ],
  ["google", /(?:^|[^a-z0-9])(?:gemini|google\/gemini)(?:[-_.\s\d]|$)/iu],
  ["qwen", /(?:^|[^a-z0-9])(?:qwen|qwq)(?:[-_.\s\d]|$)/iu],
  ["llama", /(?:^|[^a-z0-9])(?:meta-llama|llama)(?:[-_.\s\d]|$)/iu],
  [
    "mistral",
    /(?:^|[^a-z0-9])(?:mistral|mixtral|codestral|pixtral|devstral)(?:[-_.\s\d]|$)/iu,
  ],
  ["kimi", /(?:^|[^a-z0-9])(?:kimi|moonshot)(?:[-_.\s\d]|$)/iu],
  ["minimax", /(?:^|[^a-z0-9])(?:minimax|abab\d)(?:[-_.\s\d]|$)/iu],
  ["glm", /(?:^|[^a-z0-9])(?:glm|chatglm|zhipu)(?:[-_.\s\d]|$)/iu],
  ["phi", /(?:^|[^a-z0-9])phi[-_.\s]?\d/iu],
  ["yi", /(?:^|[^a-z0-9])yi[-_.\s]?\d/iu],
  ["cohere", /(?:^|[^a-z0-9])(?:command[-_.\s]?r|cohere)(?:[-_.\s\d]|$)/iu],
  ["xai", /(?:^|[^a-z0-9])(?:grok|xai)(?:[-_.\s\d]|$)/iu],
];

const FAMILY_ALIASES: Readonly<Record<string, string>> = {
  claude: "anthropic",
  anthropic: "anthropic",
  openai: "openai",
  gpt: "openai",
  codex: "openai",
  chatgpt: "openai",
  o1: "openai",
  o3: "openai",
  o4: "openai",
  google: "google",
  gemini: "google",
  gemma: "gemma",
  qwen: "qwen",
  qwq: "qwen",
  llama: "llama",
  meta: "llama",
  deepseek: "deepseek",
  mistral: "mistral",
  mixtral: "mistral",
  kimi: "kimi",
  moonshot: "kimi",
  minimax: "minimax",
  glm: "glm",
  zhipu: "glm",
  phi: "phi",
  yi: "yi",
  cohere: "cohere",
  grok: "xai",
  xai: "xai",
};

export function normalizeModelFamily(
  family: string | undefined,
): string | undefined {
  const trimmed = family?.trim().toLowerCase();
  if (!trimmed) return undefined;
  return (
    FAMILY_ALIASES[trimmed] ?? inferModelFamily(undefined, trimmed) ?? trimmed
  );
}

/** Infers a canonical model family name from a Runtime type and/or model ID. */
export function inferModelFamily(
  runtimeType?: string,
  modelId?: string,
): string | undefined {
  const normalizedModel = modelId?.trim().toLowerCase() ?? "";
  if (normalizedModel) {
    for (const [family, pattern] of MODEL_FAMILY_PATTERNS) {
      if (pattern.test(normalizedModel)) return family;
    }
  }
  const normalizedRuntime = runtimeType?.trim().toLowerCase() ?? "";
  if (normalizedRuntime === "claude") return "anthropic";
  if (normalizedRuntime === "codex") return "openai";
  if (normalizedRuntime === "gemini") return "google";
  return undefined;
}

export function isLocalPiModel(model: StandbyRuntimeModelInfo): boolean {
  if (model.link === "subscription") {
    return false;
  }
  const idSource = managedPiModelSource(model.id?.trim().toLowerCase());
  const runtimeSource = managedPiModelSource(
    model.runtimeModel?.trim().toLowerCase(),
  );
  if (idSource === "byok" || runtimeSource === "byok") {
    return false;
  }
  if (idSource === "local" || runtimeSource === "local") {
    return true;
  }
  return (
    isTrustedLocalModelTarget("pi", model.id, model.link) ||
    isTrustedLocalModelTarget("pi", model.runtimeModel, model.link)
  );
}

/**
 * Verifies that a concrete final execution target has trusted local Pi
 * provenance AND an explicitly bound local `wireModel` from the live catalog
 * (never trusting a stale `placement.model` or letting an empty `wireModel`
 * fall through to Pi's default/BYOK model).
 */
export function isTrustedLocalFinalTarget(
  runtimeType: LocalRuntimeType,
  model: StandbyRuntimeModelInfo | undefined,
  wireModel: string | undefined,
): boolean {
  if (runtimeType !== "pi") return false;
  if (!model || !isLocalPiModel(model)) return false;
  const boundWire = wireModel?.trim();
  const modelWire = model.runtimeModel?.trim();
  if (!boundWire || !modelWire || boundWire !== modelWire) return false;
  return isTrustedLocalModelTarget("pi", boundWire, model.link);
}

export function isAddressableLocalPiModel(
  model: StandbyRuntimeModelInfo,
): boolean {
  const runtimeModel = model.runtimeModel?.trim();
  return (
    isLocalPiModel(model) &&
    Boolean(runtimeModel) &&
    isTrustedLocalModelTarget("pi", runtimeModel, model.link)
  );
}

function pickLoadedLocalPiFallback<TModel extends StandbyRuntimeModelInfo>(
  piModels: readonly TModel[],
  loadedIds: readonly string[],
  options: {
    readonly excludeNormalized?: string;
    readonly avoidFamily?: string;
  },
): TModel | undefined {
  const loadedSet = new Set(loadedIds.map((id) => normalizeLocalPiModel(id)));
  const candidates = piModels.filter((model) => {
    if (!isAddressableLocalPiModel(model)) return false;
    const normalized = normalizeLocalPiModel(model.runtimeModel ?? model.id);
    if (!loadedSet.has(normalized)) return false;
    if (options.excludeNormalized && normalized === options.excludeNormalized) {
      return false;
    }
    return true;
  });
  if (candidates.length === 0) return undefined;
  if (options.avoidFamily) {
    const heterogeneous = candidates.filter((model) => {
      const family =
        inferModelFamily("pi", model.id) ??
        inferModelFamily("pi", model.runtimeModel);
      return family !== undefined && family !== options.avoidFamily;
    });
    if (heterogeneous.length > 0) {
      return (
        heterogeneous.find(({ isDefault }) => isDefault) ?? heterogeneous[0]
      );
    }
  }
  return candidates.find(({ isDefault }) => isDefault) ?? candidates[0];
}

/**
 * Resolves an automatic standby fallback target when a background call targets
 * a local Pi model that is currently unloaded on standby.
 *
 * Priority order:
 * 1. Another already-loaded addressable local Pi model (zero cloud cost,
 *    preserves local-only airlocks).
 * 2. Another ready non-Pi runtime on the same Computer whose background
 *    breaker is closed (skipped when `localOnly` is true).
 */
export function resolveStandbyFallbackTarget<
  TModel extends StandbyRuntimeModelInfo,
>(options: {
  readonly gateway: {
    supportsModelInvoke(
      computerId: string,
      runtimeType: LocalRuntimeType,
    ): boolean;
    runtimeModels(
      computerId: string,
      runtimeType: LocalRuntimeType,
    ): readonly TModel[] | undefined;
    localModelsSnapshot?(computerId: string): LocalModelsSnapshot | undefined;
  };
  readonly computerId: string;
  readonly currentRuntimeType: ModelInvoke["runtime_type"];
  readonly currentWireModel?: string;
  readonly currentModelId?: string;
  readonly kind?: ModelCallKind;
  readonly workloadKind?: SystemWorkloadKind;
  readonly localOnly?: boolean;
  readonly explicitRoute?: boolean;
  readonly avoidFamily?: string;
  readonly reactive?: boolean;
  readonly isRuntimeBlocked?: (
    runtimeType: ModelInvoke["runtime_type"],
    models: readonly TModel[],
    wireModel: string | undefined,
  ) => boolean;
}): StandbyFallbackTarget<TModel> | undefined {
  // Explicit custom routes must never be silently substituted by another
  // runtime via standby fallback.
  if (options.explicitRoute) return undefined;
  if (options.currentRuntimeType !== "pi") return undefined;
  const isStandbyEligible =
    options.kind !== undefined
      ? isStandbyManagedCall(options.kind)
      : isBackgroundWorkloadKind(options.workloadKind);
  if (!isStandbyEligible) return undefined;
  if (!options.gateway.localModelsSnapshot) return undefined;

  const snapshot = options.gateway.localModelsSnapshot(options.computerId);
  const policyAllowsFallback =
    options.kind !== undefined
      ? shouldFallbackWhenStandby(options.kind, snapshot)
      : resolveStandbyPolicy(snapshot) === "fallback_route";
  if (!policyAllowsFallback) return undefined;

  const targetModelRef = options.currentWireModel ?? options.currentModelId;
  if (!options.reactive && !isLocalPiModelOnStandby(snapshot, targetModelRef)) {
    return undefined;
  }

  const loadedIds = loadedLocalPiModels(snapshot);
  if (
    loadedIds.length > 0 &&
    options.gateway.supportsModelInvoke(options.computerId, "pi")
  ) {
    const piModels = options.gateway.runtimeModels(options.computerId, "pi");
    if (piModels && piModels.length > 0) {
      const excludeNormalized =
        options.reactive && targetModelRef
          ? normalizeLocalPiModel(targetModelRef)
          : undefined;
      const loadedModel = pickLoadedLocalPiFallback(piModels, loadedIds, {
        ...(excludeNormalized ? { excludeNormalized } : {}),
        ...(options.avoidFamily ? { avoidFamily: options.avoidFamily } : {}),
      });
      if (loadedModel) {
        return {
          runtimeType: "pi",
          model: loadedModel,
          ...(loadedModel.runtimeModel
            ? { wireModel: loadedModel.runtimeModel }
            : {}),
          loadedLocalFallback: true,
        };
      }
    }
  }

  if (options.localOnly) return undefined;

  // Offline async batch work wakes a healthy standby local model on demand
  // instead of silently spilling to cloud runtimes. Real-time triage, reactive
  // recovery after a failed wake, and unhealthy/missing local models still fall
  // back to ready non-Pi runtimes.
  const isOfflineBatch =
    options.kind !== undefined
      ? isOfflineBatchModelCall(options.kind)
      : options.workloadKind !== undefined &&
        options.workloadKind !== "triage" &&
        options.workloadKind !== "approval" &&
        isBackgroundWorkloadKind(options.workloadKind);
  if (
    !options.reactive &&
    isOfflineBatch &&
    isLocalPiModelWakeableStandby(snapshot, targetModelRef)
  ) {
    return undefined;
  }

  const readyCandidates: Array<{
    readonly runtimeType: ModelInvoke["runtime_type"];
    readonly model?: TModel;
    readonly wireModel?: string;
  }> = [];

  for (const candidateRuntime of STANDBY_FALLBACK_RUNTIME_ORDER) {
    if (
      !options.gateway.supportsModelInvoke(options.computerId, candidateRuntime)
    )
      continue;
    const candidateModels = options.gateway.runtimeModels(
      options.computerId,
      candidateRuntime,
    );
    if (candidateModels === undefined) continue;
    const candidateModel = defaultRuntimeModel(candidateModels);
    const candidateWireModel = candidateModel?.runtimeModel;
    if (
      options.isRuntimeBlocked?.(
        candidateRuntime,
        candidateModels,
        candidateWireModel,
      )
    ) {
      continue;
    }
    readyCandidates.push({
      runtimeType: candidateRuntime,
      ...(candidateModel ? { model: candidateModel } : {}),
      ...(candidateWireModel ? { wireModel: candidateWireModel } : {}),
    });
  }

  if (readyCandidates.length === 0) return undefined;

  if (options.avoidFamily) {
    const heterogeneous = readyCandidates.find((candidate) => {
      const family =
        inferModelFamily(candidate.runtimeType, candidate.model?.id) ??
        inferModelFamily(candidate.runtimeType, candidate.wireModel);
      return family !== undefined && family !== options.avoidFamily;
    });
    if (heterogeneous) {
      return { ...heterogeneous, loadedLocalFallback: false };
    }
  }

  return { ...readyCandidates[0]!, loadedLocalFallback: false };
}

export function isStandbyLocalOnly(
  placementRuntimeType: LocalRuntimeType,
  preference: { readonly localOnly?: boolean } | undefined,
  explicitLocalOnly?: boolean,
): boolean {
  if (explicitLocalOnly === true) return true;
  if (!preference) return false;
  return (
    preference.localOnly === true ||
    (placementRuntimeType === "pi" && preference.localOnly !== false)
  );
}

export function selectStandbyFallback<
  TModel extends StandbyRuntimeModelInfo,
>(options: {
  readonly gateway: {
    supportsModelInvoke(
      computerId: string,
      runtimeType: LocalRuntimeType,
    ): boolean;
    runtimeModels(
      computerId: string,
      runtimeType: LocalRuntimeType,
    ): readonly TModel[] | undefined;
    localModelsSnapshot?(computerId: string): LocalModelsSnapshot | undefined;
  };
  readonly breakers: ReadonlyMap<string, BackgroundBreakerEntry>;
  readonly now: () => number;
  readonly computerId: string;
  readonly placementRuntimeType: LocalRuntimeType;
  readonly currentRuntimeType: ModelInvoke["runtime_type"];
  readonly currentWireModel?: string;
  readonly currentModelId?: string;
  readonly kind?: ModelCallKind;
  readonly workloadKind?: SystemWorkloadKind;
  readonly preference?: { readonly localOnly?: boolean };
  readonly localOnly?: boolean;
  readonly explicitRoute?: boolean;
  readonly avoidFamily?: string;
  readonly reactive?: boolean;
}): StandbyFallbackTarget<TModel> | undefined {
  if (options.explicitRoute) return undefined;
  return resolveStandbyFallbackTarget({
    gateway: options.gateway,
    computerId: options.computerId,
    currentRuntimeType: options.currentRuntimeType,
    ...(options.currentWireModel
      ? { currentWireModel: options.currentWireModel }
      : {}),
    ...(options.currentModelId
      ? { currentModelId: options.currentModelId }
      : {}),
    ...(options.kind !== undefined ? { kind: options.kind } : {}),
    ...(options.workloadKind !== undefined
      ? { workloadKind: options.workloadKind }
      : {}),
    localOnly: isStandbyLocalOnly(
      options.placementRuntimeType,
      options.preference,
      options.localOnly,
    ),
    ...(options.avoidFamily ? { avoidFamily: options.avoidFamily } : {}),
    ...(options.reactive ? { reactive: true } : {}),
    isRuntimeBlocked: (candidateRuntime, models, wireModel) => {
      const candidateKey = backgroundBreakerKey(
        options.computerId,
        candidateRuntime,
      );
      const fp = buildBackgroundBreakerFingerprint(
        options.gateway.localModelsSnapshot?.(options.computerId),
        candidateRuntime,
        wireModel,
        models,
      );
      return isBackgroundBreakerOpen(
        options.breakers,
        options.now(),
        candidateKey,
        fp,
      );
    },
  });
}

export function logStandbyFallback(
  logger: {
    log(
      level: "debug" | "info" | "warn" | "error",
      event: string,
      fields?: Record<string, unknown>,
    ): void;
  },
  options: {
    readonly kind: ModelCallKind;
    readonly key: string;
    readonly computerId: string;
    readonly fromRuntime: ModelInvoke["runtime_type"];
    readonly fromModel?: string;
    readonly toRuntime: ModelInvoke["runtime_type"];
    readonly toModel?: string;
    readonly trigger: "proactive" | "reactive";
  },
): void {
  logger.log("info", "model_call.standby_fallback", {
    kind: options.kind,
    key: options.key.slice(0, 200),
    computer_id: options.computerId,
    from_runtime: options.fromRuntime,
    from_model: options.fromModel ?? null,
    to_runtime: options.toRuntime,
    to_model: options.toModel ?? null,
    trigger: options.trigger,
  });
}
