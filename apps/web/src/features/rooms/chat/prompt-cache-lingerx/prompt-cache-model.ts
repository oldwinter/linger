import type {
  TeamHubLocalRuntimeType,
  TeamHubRoomAgentContextTelemetry,
  TeamHubUsageUpdatedEvent,
} from "@/features/teamhub/teamhub-types";

export const STANDARD_CACHE_WARNING_WINDOW_SECONDS = 60;
export const EXTENDED_CACHE_TTL_THRESHOLD_SECONDS = 3600;
export const EXTENDED_CACHE_WARNING_WINDOW_SECONDS = 300;
const CONSERVATIVE_CLOUD_MIN_TTL_SECONDS = 300;

interface CatalogPromptCacheRates {
  readonly prefixes: readonly string[];
  readonly inputPerMillion: number;
  readonly cacheReadPerMillion: number;
}

/**
 * Explicit catalog rates synced with `apps/teamhub/internal/agentruntimestate/pricing.go`.
 * Only explicitly matched cloud models yield a re-read cost delta; unknown or
 * local models return `null` so no fake cost is ever displayed.
 */
const CLOUD_CACHE_PRICING_RULES: readonly CatalogPromptCacheRates[] = [
  {
    prefixes: ["claude-opus-4", "claude-4-opus", "claude-opus"],
    inputPerMillion: 15.0,
    cacheReadPerMillion: 1.5,
  },
  {
    prefixes: ["claude-sonnet-4", "claude-4-sonnet", "claude-sonnet"],
    inputPerMillion: 3.0,
    cacheReadPerMillion: 0.3,
  },
  {
    prefixes: ["claude-haiku-4", "claude-4-haiku", "claude-haiku"],
    inputPerMillion: 0.8,
    cacheReadPerMillion: 0.08,
  },
  {
    prefixes: ["gpt-5-mini", "gpt-5-nano"],
    inputPerMillion: 0.4,
    cacheReadPerMillion: 0.1,
  },
  {
    prefixes: ["gpt-5", "codex-"],
    inputPerMillion: 2.5,
    cacheReadPerMillion: 0.25,
  },
  {
    prefixes: ["gpt-4-1-mini", "gpt-4-1-nano", "gpt-4.1-mini", "gpt-4.1-nano"],
    inputPerMillion: 0.4,
    cacheReadPerMillion: 0.1,
  },
  {
    prefixes: ["gpt-4-1", "gpt-4.1"],
    inputPerMillion: 2.0,
    cacheReadPerMillion: 0.5,
  },
  {
    prefixes: ["gpt-4o-mini"],
    inputPerMillion: 0.15,
    cacheReadPerMillion: 0.075,
  },
  {
    prefixes: ["gpt-4o"],
    inputPerMillion: 2.5,
    cacheReadPerMillion: 1.25,
  },
  {
    prefixes: ["o4-mini", "o3-mini"],
    inputPerMillion: 1.1,
    cacheReadPerMillion: 0.275,
  },
  {
    prefixes: ["o3"],
    inputPerMillion: 2.0,
    cacheReadPerMillion: 0.5,
  },
  {
    prefixes: ["deepseek-reasoner", "deepseek-r1"],
    inputPerMillion: 0.55,
    cacheReadPerMillion: 0.14,
  },
  {
    prefixes: ["deepseek-chat", "deepseek-v3"],
    inputPerMillion: 0.27,
    cacheReadPerMillion: 0.07,
  },
];

const LOCAL_MODEL_MARKERS = [
  "localmodels-lib-",
  "localmodels-library/",
  "ollama",
  "lmstudio",
  "lm-studio",
  "llama.cpp",
  "llamacpp",
  "local-llama",
  "omlx",
  "o-mlx",
  "mlx",
] as const;

export interface ResolvedPromptCacheState {
  readonly expiresAtIso: string;
  readonly expiresAtMs: number;
  readonly estimated: boolean;
  readonly tokens: number;
  readonly ttlSeconds: number;
}

export function normalizePricingModelId(rawModel: string | undefined): string {
  let trimmed =
    typeof rawModel === "string" ? rawModel.trim().toLowerCase() : "";
  if (!trimmed) return "";
  const slashIdx = trimmed.lastIndexOf("/");
  if (slashIdx >= 0 && slashIdx + 1 < trimmed.length) {
    trimmed = trimmed.slice(slashIdx + 1);
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    trimmed = trimmed.slice(0, colonIdx);
  }
  trimmed = trimmed.replace(/\[[0-9]+[kmg]\]$/u, "");
  trimmed = trimmed.replaceAll("_", "-");
  trimmed = trimmed.replace(/-(?:20\d{2}-?\d{2}-?\d{2}|latest)$/u, "");
  return trimmed.trim();
}

export function isLocalPromptCacheModel(
  isLocal: boolean,
  model: string | undefined,
  runtimeType?: TeamHubLocalRuntimeType,
): boolean {
  if (isLocal) return true;
  const lower = typeof model === "string" ? model.trim().toLowerCase() : "";
  if (!lower) return runtimeType === "pi";
  if (lower === "pi-default" || lower === "localmodels/localmodels-agent") {
    return true;
  }
  return LOCAL_MODEL_MARKERS.some((marker) => lower.includes(marker));
}

function isKnownShortTtlCloudModel(
  model: string | undefined,
  runtimeType?: TeamHubLocalRuntimeType,
): boolean {
  if (runtimeType === "claude" || runtimeType === "codex") return true;
  const normalized = normalizePricingModelId(model);
  if (!normalized) return false;
  return (
    normalized.startsWith("claude-") ||
    normalized.startsWith("gpt-") ||
    normalized.startsWith("codex-") ||
    normalized.startsWith("o1") ||
    normalized.startsWith("o3") ||
    normalized.startsWith("o4")
  );
}

/**
 * Returns the warning threshold before expiry: 5 minutes (300s) for 1-hour
 * caches (`ttlSeconds >= 3600`) and 60 seconds for standard 5-minute caches.
 */
export function resolvePromptCacheWarningWindowSeconds(
  ttlSeconds: number | undefined,
): number {
  if (
    typeof ttlSeconds === "number" &&
    Number.isFinite(ttlSeconds) &&
    ttlSeconds >= EXTENDED_CACHE_TTL_THRESHOLD_SECONDS
  ) {
    return EXTENDED_CACHE_WARNING_WINDOW_SECONDS;
  }
  return STANDARD_CACHE_WARNING_WINDOW_SECONDS;
}

/**
 * Estimates the extra USD cost incurred if `cachedTokens` miss cache and must
 * be re-read at full uncached input price. Returns `null` for local models,
 * non-positive counts, or any model without an explicit catalog pricing entry.
 */
export function estimatePromptCacheRereadCostUsd(
  model: string | undefined,
  isLocal: boolean,
  cachedTokens: number,
): number | null {
  if (
    isLocal ||
    !Number.isFinite(cachedTokens) ||
    cachedTokens <= 0 ||
    isLocalPromptCacheModel(false, model)
  ) {
    return null;
  }
  const normalized = normalizePricingModelId(model);
  if (!normalized) return null;
  const hyphenated = normalized.replaceAll(".", "-");

  for (const rule of CLOUD_CACHE_PRICING_RULES) {
    const matched = rule.prefixes.some(
      (prefix) =>
        normalized.startsWith(prefix) ||
        hyphenated.startsWith(prefix) ||
        (prefix.length >= 4 &&
          (normalized.includes(prefix) || hyphenated.includes(prefix))),
    );
    if (!matched) continue;
    const deltaPerMillion = rule.inputPerMillion - rule.cacheReadPerMillion;
    if (deltaPerMillion <= 0) return null;
    const deltaUsd = (cachedTokens / 1_000_000) * deltaPerMillion;
    return Number.isFinite(deltaUsd) && deltaUsd >= 0 ? deltaUsd : null;
  }
  return null;
}

export function formatPromptCacheCostDelta(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

export function formatPromptCacheRemaining(remainingSeconds: number): string {
  const clamped = Math.max(0, Math.ceil(remainingSeconds));
  const hours = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  if (hours > 0) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  if (mins > 0) {
    return secs > 0 ? `${mins}m ${String(secs).padStart(2, "0")}s` : `${mins}m`;
  }
  return `${secs}s`;
}

export function resolvePromptCacheStateFromEntry(
  entry: TeamHubRoomAgentContextTelemetry,
): ResolvedPromptCacheState | null {
  if (entry.availability !== "exact") return null;
  if (
    isLocalPromptCacheModel(entry.is_local, entry.model, entry.runtime_type)
  ) {
    return null;
  }
  const expiresAtIso =
    typeof entry.prompt_cache_expires_at === "string"
      ? entry.prompt_cache_expires_at.trim()
      : "";
  if (!expiresAtIso) return null;
  const expiresAtMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(expiresAtMs)) return null;
  const rawPromptCacheTokens = entry.prompt_cache_tokens;
  const tokens =
    typeof rawPromptCacheTokens === "number" &&
    Number.isFinite(rawPromptCacheTokens)
      ? Math.max(0, Math.round(rawPromptCacheTokens))
      : Math.max(0, entry.last_usage?.cache_read ?? 0) +
        Math.max(0, entry.last_usage?.cache_write ?? 0);
  if (tokens <= 0) return null;
  const ttlSeconds =
    typeof entry.prompt_cache_ttl_seconds === "number" &&
    Number.isFinite(entry.prompt_cache_ttl_seconds) &&
    entry.prompt_cache_ttl_seconds > 0
      ? Math.round(entry.prompt_cache_ttl_seconds)
      : CONSERVATIVE_CLOUD_MIN_TTL_SECONDS;
  return {
    expiresAtIso,
    expiresAtMs,
    estimated: entry.prompt_cache_estimated === true,
    tokens,
    ttlSeconds,
  };
}

export interface PromptCacheTelemetryPatch {
  readonly prompt_cache_expires_at: string | undefined;
  readonly prompt_cache_estimated: boolean | undefined;
  readonly prompt_cache_tokens: number | undefined;
  readonly prompt_cache_ttl_seconds: number | undefined;
}

export const CLEARED_PROMPT_CACHE_FIELDS: PromptCacheTelemetryPatch = {
  prompt_cache_expires_at: undefined,
  prompt_cache_estimated: undefined,
  prompt_cache_tokens: undefined,
  prompt_cache_ttl_seconds: undefined,
};

export function resolveLivePromptCacheFields(
  entry: TeamHubRoomAgentContextTelemetry,
  liveUsage: TeamHubUsageUpdatedEvent,
): PromptCacheTelemetryPatch {
  const effectiveModel = liveUsage.model ?? entry.model;
  const effectiveIsLocal = liveUsage.is_local ?? entry.is_local;
  if (
    isLocalPromptCacheModel(
      effectiveIsLocal,
      effectiveModel,
      entry.runtime_type,
    )
  ) {
    return CLEARED_PROMPT_CACHE_FIELDS;
  }
  const cachedTokens =
    Math.max(0, liveUsage.last_usage.cache_read) +
    Math.max(0, liveUsage.last_usage.cache_write);
  if (cachedTokens <= 0) {
    return CLEARED_PROMPT_CACHE_FIELDS;
  }
  const rawLivePromptCacheTokens = liveUsage.prompt_cache_tokens;
  const explicitPromptCacheTokens =
    typeof rawLivePromptCacheTokens === "number" &&
    Number.isFinite(rawLivePromptCacheTokens)
      ? Math.max(0, Math.round(rawLivePromptCacheTokens))
      : undefined;
  if (explicitPromptCacheTokens === 0) {
    return CLEARED_PROMPT_CACHE_FIELDS;
  }
  if (
    typeof liveUsage.prompt_cache_expires_at === "string" &&
    liveUsage.prompt_cache_expires_at.trim().length > 0 &&
    Number.isFinite(Date.parse(liveUsage.prompt_cache_expires_at)) &&
    typeof liveUsage.prompt_cache_ttl_seconds === "number" &&
    liveUsage.prompt_cache_ttl_seconds > 0
  ) {
    return {
      prompt_cache_expires_at: liveUsage.prompt_cache_expires_at.trim(),
      prompt_cache_estimated: liveUsage.prompt_cache_estimated === true,
      prompt_cache_tokens: explicitPromptCacheTokens ?? cachedTokens,
      prompt_cache_ttl_seconds: liveUsage.prompt_cache_ttl_seconds,
    };
  }
  if (
    typeof liveUsage.responded_at_unix_ms === "number" &&
    Number.isFinite(liveUsage.responded_at_unix_ms) &&
    liveUsage.responded_at_unix_ms > 0 &&
    isKnownShortTtlCloudModel(effectiveModel, entry.runtime_type)
  ) {
    const expiresAt = new Date(
      liveUsage.responded_at_unix_ms +
        CONSERVATIVE_CLOUD_MIN_TTL_SECONDS * 1000,
    ).toISOString();
    return {
      prompt_cache_expires_at: expiresAt,
      prompt_cache_estimated: true,
      prompt_cache_tokens: cachedTokens,
      prompt_cache_ttl_seconds: CONSERVATIVE_CLOUD_MIN_TTL_SECONDS,
    };
  }
  return CLEARED_PROMPT_CACHE_FIELDS;
}
