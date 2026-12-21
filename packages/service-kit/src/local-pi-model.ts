const LEGACY_LOCAL_PI_PREFIX = "localmodels-library/";
const LOCAL_PI_PROVIDER_PREFIX = "localmodels-lib-";
const LEGACY_LOCAL_AGENT_PI_MODEL = "localmodels/localmodels-agent";
const LEGACY_BYOK_PI_MODEL = "localmodels/localmodels-byok";
const BYOK_PI_PROVIDER_PREFIX = "localmodels-byok/";
const LEGACY_BYOK_PI_PROVIDER = "localmodels-byok";

/** Minimal Runtime model entry accepted by `findRuntimeModelMatch`. */
export interface LocalPiRuntimeModelCandidate {
  readonly id: string;
  readonly isDefault?: boolean | undefined;
  readonly is_default?: boolean | undefined;
}

const EXPLICIT_LOCAL_PROVIDER_PREFIXES = ["ollama/", "lmstudio/"] as const;

/** Minimal local-model catalog entry used by verified local-model classification. */
export interface VerifiedLocalModelCandidate {
  readonly id: string;
  readonly name?: string | undefined;
  readonly vision?: boolean | undefined;
  readonly usedByAgentIds?: readonly string[] | undefined;
}

/**
 * Reports whether a model selector explicitly names a non-local remote provider
 * (such as `localmodels-byok/<model>`, `openai/<model>`, `anthropic/<model>`,
 * etc.) rather than a verified local library or local runtime provider.
 */
function isExplicitRemoteProviderSelector(normalizedModelId: string): boolean {
  if (managedPiModelSource(normalizedModelId) === "byok") return true;
  if (managedPiModelSource(normalizedModelId) === "local") return false;
  const lower = normalizedModelId.toLowerCase();
  if (
    EXPLICIT_LOCAL_PROVIDER_PREFIXES.some((prefix) => lower.startsWith(prefix))
  ) {
    return false;
  }
  // Any other `provider/model` selector targets a remote/BYOK provider.
  return normalizedModelId.includes("/");
}

/**
 * Classifies whether an Agent's configured model is truly local and finds its
 * matching on-device `LocalModelView` metadata without ever matching by bare
 * suffix across remote/BYOK provider prefixes (e.g. `localmodels-byok/qwen3-8b`
 * MUST NOT match local `qwen3-8b` under Air-Gap).
 */
export function resolveVerifiedLocalModelMatch<
  T extends VerifiedLocalModelCandidate,
>(input: {
  readonly modelId?: string | null | undefined;
  readonly actorId: string;
  readonly agentManagementId?: string | null | undefined;
  readonly localModels: readonly T[];
}): {
  readonly isLocal: boolean;
  readonly matchedLocal: T | undefined;
} {
  const rawModelId = input.modelId?.trim() ?? "";
  const normalized = normalizeLocalPiModel(rawModelId) ?? "";
  const piSource = managedPiModelSource(rawModelId);

  // Explicit BYOK or remote provider selectors are NEVER local even when a
  // local model shares the same trailing model name.
  if (piSource === "byok") {
    return { isLocal: false, matchedLocal: undefined };
  }
  if (normalized && isExplicitRemoteProviderSelector(normalized)) {
    return { isLocal: false, matchedLocal: undefined };
  }

  const lower = normalized.toLowerCase();
  const isExplicitLocalProvider =
    piSource === "local" ||
    EXPLICIT_LOCAL_PROVIDER_PREFIXES.some((prefix) => lower.startsWith(prefix));

  const byUsedBy = input.localModels.find((entry) =>
    entry.usedByAgentIds?.some(
      (id) =>
        id === input.actorId ||
        (Boolean(input.agentManagementId) && id === input.agentManagementId),
    ),
  );
  if (byUsedBy) {
    return { isLocal: true, matchedLocal: byUsedBy };
  }

  if (!isExplicitLocalProvider) {
    return { isLocal: false, matchedLocal: undefined };
  }

  // Only match metadata for an already-verified local selector using the
  // provider's exact managed-local format (`localmodels-lib-<slug>/<served>`
  // or explicit `ollama/<id>` / `lmstudio/<id>`), never bare suffix matching on
  // arbitrary providers.
  const matchedLocal = input.localModels.find((entry) => {
    const id = entry.id.trim();
    if (!id) return false;
    if (normalized === id) return true;
    if (piSource === "local") {
      if (
        normalized === `${LOCAL_PI_PROVIDER_PREFIX}${id}` ||
        normalized.startsWith(`${LOCAL_PI_PROVIDER_PREFIX}${id}/`)
      ) {
        return true;
      }
      const slashIdx = normalized.indexOf("/");
      if (slashIdx > 0 && normalized.startsWith(LOCAL_PI_PROVIDER_PREFIX)) {
        return normalized.slice(slashIdx + 1) === id;
      }
    }
    return EXPLICIT_LOCAL_PROVIDER_PREFIXES.some(
      (prefix) => lower === `${prefix}${id.toLowerCase()}`,
    );
  });

  return { isLocal: true, matchedLocal };
}

/**
 * Strips the pre-direct-Pi `localmodels-library/` prefix from local library
 * model selectors so legacy Pi Agents match `localmodels-lib-<slug>/<served>`.
 */
export function normalizeLocalPiModel(modelId: string): string;
export function normalizeLocalPiModel(
  modelId: string | null | undefined,
): string | undefined;
export function normalizeLocalPiModel(
  modelId: string | null | undefined,
): string | undefined {
  if (typeof modelId !== "string") return undefined;
  const trimmed = modelId.trim();
  if (
    trimmed.startsWith(LEGACY_LOCAL_PI_PREFIX) &&
    trimmed
      .slice(LEGACY_LOCAL_PI_PREFIX.length)
      .startsWith(LOCAL_PI_PROVIDER_PREFIX)
  ) {
    return trimmed.slice(LEGACY_LOCAL_PI_PREFIX.length);
  }
  return trimmed;
}

/** Reports whether two selectors name the same non-empty local Pi model. */
export function sameLocalPiModel(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const na = normalizeLocalPiModel(a);
  const nb = normalizeLocalPiModel(b);
  return Boolean(na && nb && na === nb);
}

/**
 * Identifies whether a Pi model selector explicitly targets a managed local
 * library model or a BYOK model (including pre-direct-Pi sentinels).
 */
export function managedPiModelSource(
  modelId: string | null | undefined,
): "local" | "byok" | undefined {
  const normalized = normalizeLocalPiModel(modelId);
  if (!normalized) return undefined;
  if (
    normalized === LEGACY_LOCAL_AGENT_PI_MODEL ||
    normalized.startsWith(LOCAL_PI_PROVIDER_PREFIX)
  ) {
    return "local";
  }
  if (
    normalized === LEGACY_BYOK_PI_MODEL ||
    normalized === LEGACY_BYOK_PI_PROVIDER ||
    normalized.startsWith(BYOK_PI_PROVIDER_PREFIX)
  ) {
    return "byok";
  }
  return undefined;
}

function pickPreferred<T extends LocalPiRuntimeModelCandidate>(
  models: readonly T[],
): T | undefined {
  return (
    models.find(
      ({ isDefault, is_default }) => isDefault === true || is_default === true,
    ) ?? models[0]
  );
}

/**
 * Resolves a configured model selector against a Runtime's discovered models,
 * handling `<runtimeType>-default` and pre-direct-Pi local/BYOK Pi selectors
 * (`localmodels-library/localmodels-lib-*`, `localmodels/localmodels-agent`,
 * `localmodels/localmodels-byok`, `localmodels-byok`).
 */
export function findRuntimeModelMatch<T extends LocalPiRuntimeModelCandidate>(
  models: readonly T[] | undefined,
  runtimeType: string,
  modelId: string,
): T | undefined {
  if (!models || models.length === 0) return undefined;
  const exact = models.find(({ id }) => id === modelId);
  if (exact) return exact;
  if (modelId === `${runtimeType}-default`) {
    return pickPreferred(models);
  }
  if (runtimeType !== "pi") {
    return undefined;
  }
  const normalized = normalizeLocalPiModel(modelId);
  if (!normalized) return undefined;
  const byNormalized = models.find(
    ({ id }) => normalizeLocalPiModel(id) === normalized,
  );
  if (byNormalized) return byNormalized;
  if (normalized === LEGACY_LOCAL_AGENT_PI_MODEL) {
    const localModels = models.filter(({ id }) =>
      normalizeLocalPiModel(id).startsWith(LOCAL_PI_PROVIDER_PREFIX),
    );
    return pickPreferred(localModels);
  }
  if (
    normalized === LEGACY_BYOK_PI_MODEL ||
    normalized === LEGACY_BYOK_PI_PROVIDER
  ) {
    const byokModels = models.filter(({ id }) =>
      id.startsWith(BYOK_PI_PROVIDER_PREFIX),
    );
    return pickPreferred(byokModels);
  }
  return undefined;
}
