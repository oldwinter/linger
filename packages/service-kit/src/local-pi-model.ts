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
const RUNTIME_DEFAULT_SENTINEL_RE = /^[a-z0-9_-]+-default$/iu;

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

function isUnresolvedRuntimeDefaultSentinel(
  normalizedModelId: string,
  runtimeType?: string | null,
): boolean {
  if (!normalizedModelId) return false;
  const rt = runtimeType?.trim().toLowerCase();
  if (rt && normalizedModelId.toLowerCase() === `${rt}-default`) {
    return true;
  }
  return RUNTIME_DEFAULT_SENTINEL_RE.test(normalizedModelId);
}

function matchesVerifiedLocalCatalogEntry(
  normalizedSelector: string,
  entry: VerifiedLocalModelCandidate | null | undefined,
): boolean {
  const id = typeof entry?.id === "string" ? entry.id.trim() : "";
  if (!id || !normalizedSelector) return false;
  const selLower = normalizedSelector.toLowerCase();
  const idLower = id.toLowerCase();
  if (selLower === idLower) return true;
  if (managedPiModelSource(normalizedSelector) === "local") {
    if (
      normalizedSelector === `${LOCAL_PI_PROVIDER_PREFIX}${id}` ||
      normalizedSelector.startsWith(`${LOCAL_PI_PROVIDER_PREFIX}${id}/`)
    ) {
      return true;
    }
    const slashIdx = normalizedSelector.indexOf("/");
    if (
      slashIdx > 0 &&
      normalizedSelector.startsWith(LOCAL_PI_PROVIDER_PREFIX)
    ) {
      return normalizedSelector.slice(slashIdx + 1) === id;
    }
  }
  return EXPLICIT_LOCAL_PROVIDER_PREFIXES.some(
    (prefix) => selLower === `${prefix}${idLower}`,
  );
}

/**
 * Classifies whether an Agent's configured/resolved model is truly local and
 * finds its matching on-device `LocalModelView` metadata without ever matching
 * by bare suffix across remote/BYOK provider prefixes, trusting empty local
 * catalogs for `ollama/` or `lmstudio/` prefixes, or letting stale `used_by`
 * override an unrelated or unresolved `<runtime>-default` model.
 */
export function resolveVerifiedLocalModelMatch<
  T extends VerifiedLocalModelCandidate,
>(input: {
  readonly modelId?: string | null | undefined;
  readonly resolvedModelId?: string | null | undefined;
  readonly runtimeType?: string | null | undefined;
  readonly actorId: string;
  readonly agentManagementId?: string | null | undefined;
  readonly localModels: readonly T[];
}): {
  readonly isLocal: boolean;
  readonly matchedLocal: T | undefined;
} {
  const rawModelId = input.modelId?.trim() ?? "";
  const resolvedModelId = input.resolvedModelId?.trim() ?? "";
  const effectiveRaw = resolvedModelId || rawModelId;
  const normalized = normalizeLocalPiModel(effectiveRaw) ?? "";
  const rawPiSource = managedPiModelSource(rawModelId);
  const effectivePiSource = managedPiModelSource(effectiveRaw);

  // Explicit BYOK or remote provider selectors are NEVER local even when a
  // local model shares the same trailing model name or stale `used_by` exists.
  if (rawPiSource === "byok" || effectivePiSource === "byok") {
    return { isLocal: false, matchedLocal: undefined };
  }
  if (
    !resolvedModelId &&
    isUnresolvedRuntimeDefaultSentinel(normalized, input.runtimeType)
  ) {
    // Cannot prove whether an unresolved `<runtime>-default` targets local or BYOK.
    return { isLocal: false, matchedLocal: undefined };
  }
  if (normalized && isExplicitRemoteProviderSelector(normalized)) {
    return { isLocal: false, matchedLocal: undefined };
  }

  const lower = normalized.toLowerCase();
  const isOllamaOrLmStudio = EXPLICIT_LOCAL_PROVIDER_PREFIXES.some((prefix) =>
    lower.startsWith(prefix),
  );
  const isManagedLocalPi = effectivePiSource === "local";

  const rt = input.runtimeType?.trim().toLowerCase() ?? "";
  const isPiRuntime = rt === "pi";

  const localModels = Array.isArray(input.localModels) ? input.localModels : [];
  const byUsedBy = isPiRuntime
    ? localModels.find(
        (entry) =>
          Array.isArray(entry?.usedByAgentIds) &&
          entry.usedByAgentIds.some(
            (id: unknown) =>
              id === input.actorId ||
              (Boolean(input.agentManagementId) &&
                id === input.agentManagementId),
          ),
      )
    : undefined;

  // Managed on-device Pi library (`localmodels-lib-*` / `localmodels/localmodels-agent`)
  // always routes through Local Daemon's managed local runtime.
  if (isManagedLocalPi) {
    const matchedLocal =
      localModels.find((entry) =>
        matchesVerifiedLocalCatalogEntry(normalized, entry),
      ) ?? (normalized === LEGACY_LOCAL_AGENT_PI_MODEL ? byUsedBy : undefined);
    return { isLocal: true, matchedLocal };
  }

  // `ollama/*` and `lmstudio/*` MUST match a verified entry in the target
  // computer's local-models catalog (never trust prefixes against an empty or
  // non-matching catalog, where a remote endpoint could be aliased).
  if (isOllamaOrLmStudio) {
    const matchedLocal = localModels.find((entry) =>
      matchesVerifiedLocalCatalogEntry(normalized, entry),
    );
    if (!matchedLocal) {
      return { isLocal: false, matchedLocal: undefined };
    }
    return { isLocal: true, matchedLocal };
  }

  // `used_by` strictly certifies Pi runtime agents on the same computer
  // (per contracts/openapi/components/local-models.yaml). Non-Pi runtimes
  // (e.g. `antigravity`, `claude`) and agents with unknown runtime NEVER get
  // classified as local via `used_by`.
  if (isPiRuntime && byUsedBy) {
    if (normalized) {
      if (matchesVerifiedLocalCatalogEntry(normalized, byUsedBy)) {
        return { isLocal: true, matchedLocal: byUsedBy };
      }
      return { isLocal: false, matchedLocal: undefined };
    }
    return { isLocal: true, matchedLocal: byUsedBy };
  }

  return { isLocal: false, matchedLocal: undefined };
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
    normalized.startsWith(BYOK_PI_PROVIDER_PREFIX) ||
    /^localmodels-byok-[^/]+\/.+/.test(normalized)
  ) {
    return "byok";
  }
  return undefined;
}

/**
 * Reports whether `modelId` identifies a Daemon-managed local or BYOK Pi model
 * (`localmodels/<id>`, `localmodels-library/<id>`, `localmodels-llm/<id>`,
 * `localmodels-lib-<slug>/<id>`, `localmodels-byok`, `localmodels-byok/<id>`,
 * `localmodels-byok-<slug>/<id>`). Kept aligned with `IsManagedLocalPiModel` in
 * `apps/computer/local-daemon/internal/provider/native/pi_skills.go`.
 */
export function isManagedLocalOrByokPiModel(
  modelId: string | null | undefined,
): boolean {
  const trimmed = typeof modelId === "string" ? modelId.trim() : "";
  if (!trimmed) return false;
  if (trimmed === LEGACY_BYOK_PI_PROVIDER) return true;
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return false;
  const provider = trimmed.slice(0, slash).trim();
  const rest = trimmed.slice(slash + 1).trim();
  if (!provider || !rest) return false;
  return (
    provider === "localmodels" ||
    provider === "localmodels-library" ||
    provider === "localmodels-llm" ||
    provider.startsWith(LOCAL_PI_PROVIDER_PREFIX) ||
    provider === LEGACY_BYOK_PI_PROVIDER ||
    provider.startsWith("localmodels-byok-")
  );
}

function pickPreferred<T extends LocalPiRuntimeModelCandidate>(
  models: readonly T[],
): T | undefined {
  return (
    models.find(
      (model) => model.isDefault === true || model.is_default === true,
    ) ?? models[0]
  );
}

const DSH_LEGACY_MODEL_ALIASES: Readonly<Record<string, string>> = {
  "deepseek-v4-flash": "deepseek-flash",
};

const DSH_DEFAULT_PROVIDER_ID = "deepseek-official";

function decodeDshModelPair(
  modelId: string | null | undefined,
): { readonly provider: string; readonly model: string } | undefined {
  const trimmed = typeof modelId === "string" ? modelId.trim() : "";
  if (!trimmed || trimmed.toLowerCase() === "dsh-default") return undefined;
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        Array.isArray(parsed) &&
        parsed.length === 2 &&
        typeof parsed[0] === "string" &&
        typeof parsed[1] === "string"
      ) {
        const provider = parsed[0].trim();
        const model = parsed[1].trim();
        if (provider && model) {
          return { provider, model };
        }
      }
    } catch {
      return undefined;
    }
    return undefined;
  }
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    const provider = trimmed.slice(0, slash).trim();
    const model = trimmed.slice(slash + 1).trim();
    if (provider && model) {
      return { provider, model };
    }
  }
  return undefined;
}

function normalizeDshLegacyLeaf(model: string): string {
  const trimmed = model.trim();
  const mapped = DSH_LEGACY_MODEL_ALIASES[trimmed.toLowerCase()];
  return mapped ?? trimmed;
}

/**
 * Canonicalizes a DeepSeek Harness (`dsh`) model selector (`provider/model`,
 * ACP JSON pair `["provider","model"]`, or bare model leaf) and maps legacy
 * aliases such as `deepseek-v4-flash` to `deepseek-flash` so admission matches
 * the Daemon's ACP resolver.
 */
export function normalizeDshModelId(
  modelId: string | null | undefined,
): string {
  const trimmed = typeof modelId === "string" ? modelId.trim() : "";
  if (!trimmed) return "";
  if (trimmed.toLowerCase() === "dsh-default") return "dsh-default";
  const pair = decodeDshModelPair(trimmed);
  if (pair) {
    return `${pair.provider.toLowerCase()}/${normalizeDshLegacyLeaf(pair.model).toLowerCase()}`;
  }
  return normalizeDshLegacyLeaf(trimmed).toLowerCase();
}

/**
 * Resolves a configured model selector against a Runtime's discovered models,
 * handling `<runtimeType>-default`, DeepSeek Harness (`dsh`) JSON-pair/legacy
 * alias normalization (`deepseek-v4-flash` <-> `deepseek-flash`), and
 * pre-direct-Pi local/BYOK Pi selectors (`localmodels-library/localmodels-lib-*`,
 * `localmodels/localmodels-agent`, `localmodels/localmodels-byok`,
 * `localmodels-byok`).
 */
export function findRuntimeModelMatch<T extends LocalPiRuntimeModelCandidate>(
  models: readonly T[] | undefined,
  runtimeType: string,
  modelId: string,
): T | undefined {
  const validModels =
    Array.isArray(models) && typeof modelId === "string"
      ? models.filter((model): model is T => typeof model?.id === "string")
      : [];
  if (validModels.length === 0) return undefined;
  const exact = validModels.find((model) => model.id === modelId);
  if (exact) return exact;
  if (modelId === `${runtimeType}-default`) {
    return pickPreferred(validModels);
  }
  if (runtimeType === "dsh") {
    const reqPair = decodeDshModelPair(modelId);
    const reqNormalized = normalizeDshModelId(modelId);
    if (!reqNormalized) return undefined;
    const byNormalized = validModels.find(
      (model) => normalizeDshModelId(model.id) === reqNormalized,
    );
    if (byNormalized) return byNormalized;
    if (!reqPair) {
      const leafMatches = validModels.filter((model) => {
        const candidatePair = decodeDshModelPair(model.id);
        const leaf = candidatePair
          ? normalizeDshLegacyLeaf(candidatePair.model).toLowerCase()
          : normalizeDshLegacyLeaf(model.id).toLowerCase();
        return leaf === reqNormalized;
      });
      const official = leafMatches.find(
        (model) =>
          decodeDshModelPair(model.id)?.provider.toLowerCase() ===
          DSH_DEFAULT_PROVIDER_ID,
      );
      if (official) return official;
      if (leafMatches.length === 1) return leafMatches[0];
    }
    return undefined;
  }
  if (runtimeType !== "pi") {
    return undefined;
  }
  const normalized = normalizeLocalPiModel(modelId);
  if (!normalized) return undefined;
  const byNormalized = validModels.find(
    (model) => normalizeLocalPiModel(model.id) === normalized,
  );
  if (byNormalized) return byNormalized;
  if (normalized === LEGACY_LOCAL_AGENT_PI_MODEL) {
    const localModels = validModels.filter((model) =>
      normalizeLocalPiModel(model.id).startsWith(LOCAL_PI_PROVIDER_PREFIX),
    );
    return pickPreferred(localModels);
  }
  if (
    normalized === LEGACY_BYOK_PI_MODEL ||
    normalized === LEGACY_BYOK_PI_PROVIDER
  ) {
    const byokModels = validModels.filter((model) =>
      model.id.startsWith(BYOK_PI_PROVIDER_PREFIX),
    );
    return pickPreferred(byokModels);
  }
  return undefined;
}
