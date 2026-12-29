import type {
  OmlxAliasModelActionData,
  OmlxBenchCancelData,
  OmlxBenchEvent,
  OmlxBenchPhase,
  OmlxBenchStartData,
  OmlxBenchStatus,
  OmlxEmbeddingCapabilitiesData,
  OmlxEmbeddingCapabilityItem,
  OmlxEmbeddingModality,
  OmlxUsageBucket,
  OmlxUsageData,
  OmlxUsageModelSummary,
} from "../shared/local-models-ux-api.js";

const VALID_BENCH_PHASES = new Set<OmlxBenchPhase>([
  "starting",
  "warmup",
  "prefill",
  "decode",
  "running",
  "completed",
  "cancelled",
  "failed",
]);

const VALID_BENCH_STATUSES = new Set<OmlxBenchStatus>([
  "running",
  "completed",
  "cancelled",
  "failed",
  "rejected",
  "idle",
]);

const VALID_MODALITIES = new Set<OmlxEmbeddingModality>([
  "text",
  "image",
  "audio",
  "video",
]);

function asFiniteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function asOptionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function asOptionalNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function asOptionalStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const filtered = value.filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
  return filtered.length > 0 ? filtered : undefined;
}

function asBenchPhase(value: unknown): OmlxBenchPhase {
  return typeof value === "string" &&
    VALID_BENCH_PHASES.has(value as OmlxBenchPhase)
    ? (value as OmlxBenchPhase)
    : "running";
}

function asBenchStatus(value: unknown): OmlxBenchStatus {
  return typeof value === "string" &&
    VALID_BENCH_STATUSES.has(value as OmlxBenchStatus)
    ? (value as OmlxBenchStatus)
    : "running";
}

export function mapOmlxBenchEvent(
  raw: unknown,
  fallbackModelId = "",
): OmlxBenchEvent | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const data = raw as Record<string, unknown>;
  const benchId = asOptionalNonEmptyString(data.bench_id) ?? "";
  const modelId = asOptionalNonEmptyString(data.model_id) ?? fallbackModelId;
  const run = asOptionalFiniteNumber(data.run);
  const totalRuns = asOptionalFiniteNumber(data.total_runs);
  const prefillTokS = asOptionalFiniteNumber(data.prefill_tok_s);
  const decodeTokS = asOptionalFiniteNumber(data.decode_tok_s);
  const ttftMs = asOptionalFiniteNumber(data.ttft_ms);
  const promptTokens = asOptionalFiniteNumber(data.prompt_tokens);
  const outputTokens = asOptionalFiniteNumber(data.output_tokens);
  const errorCode = asOptionalNonEmptyString(data.error_code);
  const observedAt = asOptionalNonEmptyString(data.observed_at);
  return {
    benchId,
    modelId,
    phase: asBenchPhase(data.phase),
    progress: Math.min(1, Math.max(0, asFiniteNumber(data.progress))),
    ...(run !== undefined ? { run: Math.trunc(run) } : {}),
    ...(totalRuns !== undefined ? { totalRuns: Math.trunc(totalRuns) } : {}),
    ...(prefillTokS !== undefined ? { prefillTokS } : {}),
    ...(decodeTokS !== undefined ? { decodeTokS } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(promptTokens !== undefined
      ? { promptTokens: Math.trunc(promptTokens) }
      : {}),
    ...(outputTokens !== undefined
      ? { outputTokens: Math.trunc(outputTokens) }
      : {}),
    status: asBenchStatus(data.status),
    ...(errorCode ? { errorCode } : {}),
    ...(observedAt ? { observedAt } : {}),
  };
}

export function mapOmlxBenchStartData(
  data: Record<string, unknown>,
  fallbackModelId: string,
): OmlxBenchStartData {
  const reason = asOptionalNonEmptyString(data.reason);
  const benchId = asOptionalNonEmptyString(data.bench_id);
  const modelId = asOptionalNonEmptyString(data.model_id) ?? fallbackModelId;
  const status =
    typeof data.status === "string" &&
    VALID_BENCH_STATUSES.has(data.status as OmlxBenchStatus)
      ? (data.status as OmlxBenchStatus)
      : undefined;
  const errorCode = asOptionalNonEmptyString(data.error_code);
  const promptTokens = asOptionalFiniteNumber(data.prompt_tokens);
  const outputTokens = asOptionalFiniteNumber(data.output_tokens);
  const runs = asOptionalFiniteNumber(data.runs);
  const clampedParams = asOptionalStringList(data.clamped_params);
  const prefillTokS = asOptionalFiniteNumber(data.prefill_tok_s);
  const decodeTokS = asOptionalFiniteNumber(data.decode_tok_s);
  const ttftMs = asOptionalFiniteNumber(data.ttft_ms);
  const observedAt = asOptionalNonEmptyString(data.observed_at);
  const rawEvents = Array.isArray(data.events) ? data.events : [];
  const events: OmlxBenchEvent[] = [];
  for (const item of rawEvents) {
    const mapped = mapOmlxBenchEvent(item, modelId);
    if (mapped) events.push(mapped);
  }
  return {
    supported: data.supported === true,
    ...(reason ? { reason } : {}),
    ...(benchId ? { benchId } : {}),
    ...(modelId ? { modelId } : {}),
    ...(status ? { status } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(promptTokens !== undefined
      ? { promptTokens: Math.trunc(promptTokens) }
      : {}),
    ...(outputTokens !== undefined
      ? { outputTokens: Math.trunc(outputTokens) }
      : {}),
    ...(runs !== undefined ? { runs: Math.trunc(runs) } : {}),
    ...(clampedParams ? { clampedParams } : {}),
    ...(prefillTokS !== undefined ? { prefillTokS } : {}),
    ...(decodeTokS !== undefined ? { decodeTokS } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(events.length > 0 ? { events } : {}),
    ...(observedAt ? { observedAt } : {}),
  };
}

export function mapOmlxBenchCancelData(
  data: Record<string, unknown>,
  fallbackBenchId?: string,
): OmlxBenchCancelData {
  const reason = asOptionalNonEmptyString(data.reason);
  const benchId = asOptionalNonEmptyString(data.bench_id) ?? fallbackBenchId;
  const status = asBenchStatus(data.status ?? "idle");
  const observedAt = asOptionalNonEmptyString(data.observed_at);
  return {
    supported: data.supported === true,
    ...(reason ? { reason } : {}),
    cancelled: data.cancelled === true,
    ...(benchId ? { benchId } : {}),
    status,
    ...(observedAt ? { observedAt } : {}),
  };
}

function mapUsageModelSummary(raw: unknown): OmlxUsageModelSummary | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const data = raw as Record<string, unknown>;
  const modelId = asOptionalNonEmptyString(data.model_id);
  if (!modelId) return undefined;
  const cachedTokens = asOptionalFiniteNumber(data.cached_tokens);
  const avgPrefillTokS = asOptionalFiniteNumber(data.avg_prefill_tok_s);
  const avgDecodeTokS = asOptionalFiniteNumber(data.avg_decode_tok_s);
  const avgTtftMs = asOptionalFiniteNumber(data.avg_ttft_ms);
  return {
    modelId,
    requests: Math.trunc(asFiniteNumber(data.requests)),
    promptTokens: Math.trunc(asFiniteNumber(data.prompt_tokens)),
    completionTokens: Math.trunc(asFiniteNumber(data.completion_tokens)),
    ...(cachedTokens !== undefined
      ? { cachedTokens: Math.trunc(cachedTokens) }
      : {}),
    ...(avgPrefillTokS !== undefined ? { avgPrefillTokS } : {}),
    ...(avgDecodeTokS !== undefined ? { avgDecodeTokS } : {}),
    ...(avgTtftMs !== undefined ? { avgTtftMs } : {}),
  };
}

function mapUsageBucket(raw: unknown): OmlxUsageBucket | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const data = raw as Record<string, unknown>;
  const timestamp = asOptionalNonEmptyString(data.timestamp);
  const modelId = asOptionalNonEmptyString(data.model_id);
  const cachedTokens = asOptionalFiniteNumber(data.cached_tokens);
  const avgPrefillTokS = asOptionalFiniteNumber(data.avg_prefill_tok_s);
  const avgDecodeTokS = asOptionalFiniteNumber(data.avg_decode_tok_s);
  const avgTtftMs = asOptionalFiniteNumber(data.avg_ttft_ms);
  return {
    ...(timestamp ? { timestamp } : {}),
    ...(modelId ? { modelId } : {}),
    requests: Math.trunc(asFiniteNumber(data.requests)),
    promptTokens: Math.trunc(asFiniteNumber(data.prompt_tokens)),
    completionTokens: Math.trunc(asFiniteNumber(data.completion_tokens)),
    ...(cachedTokens !== undefined
      ? { cachedTokens: Math.trunc(cachedTokens) }
      : {}),
    ...(avgPrefillTokS !== undefined ? { avgPrefillTokS } : {}),
    ...(avgDecodeTokS !== undefined ? { avgDecodeTokS } : {}),
    ...(avgTtftMs !== undefined ? { avgTtftMs } : {}),
  };
}

export function mapOmlxUsageData(data: Record<string, unknown>): OmlxUsageData {
  const reason = asOptionalNonEmptyString(data.reason);
  const window = asOptionalNonEmptyString(data.window);
  const totalCachedTokens = asOptionalFiniteNumber(data.total_cached_tokens);
  const avgPrefillTokS = asOptionalFiniteNumber(data.avg_prefill_tok_s);
  const avgDecodeTokS = asOptionalFiniteNumber(data.avg_decode_tok_s);
  const avgTtftMs = asOptionalFiniteNumber(data.avg_ttft_ms);
  const observedAt = asOptionalNonEmptyString(data.observed_at);

  const models: OmlxUsageModelSummary[] = [];
  if (Array.isArray(data.models)) {
    for (const item of data.models) {
      const mapped = mapUsageModelSummary(item);
      if (mapped) models.push(mapped);
    }
  }
  const buckets: OmlxUsageBucket[] = [];
  if (Array.isArray(data.buckets)) {
    for (const item of data.buckets) {
      const mapped = mapUsageBucket(item);
      if (mapped) buckets.push(mapped);
    }
  }
  return {
    supported: data.supported === true,
    ...(reason ? { reason } : {}),
    ...(window ? { window } : {}),
    totalRequests: Math.trunc(asFiniteNumber(data.total_requests)),
    totalPromptTokens: Math.trunc(asFiniteNumber(data.total_prompt_tokens)),
    totalCompletionTokens: Math.trunc(
      asFiniteNumber(data.total_completion_tokens),
    ),
    ...(totalCachedTokens !== undefined
      ? { totalCachedTokens: Math.trunc(totalCachedTokens) }
      : {}),
    ...(avgPrefillTokS !== undefined ? { avgPrefillTokS } : {}),
    ...(avgDecodeTokS !== undefined ? { avgDecodeTokS } : {}),
    ...(avgTtftMs !== undefined ? { avgTtftMs } : {}),
    models,
    buckets,
    ...(data.truncated === true ? { truncated: true } : {}),
    ...(observedAt ? { observedAt } : {}),
  };
}

export function mapOmlxAliasModelActionData(
  data: Record<string, unknown>,
  fallbackAction: "load" | "unload",
  fallbackTarget: string,
): OmlxAliasModelActionData {
  const reason = asOptionalNonEmptyString(data.reason);
  const resolvedModelId = asOptionalNonEmptyString(data.resolved_model_id);
  const status = asOptionalNonEmptyString(data.status);
  const observedAt = asOptionalNonEmptyString(data.observed_at);
  return {
    supported: data.supported === true,
    ...(reason ? { reason } : {}),
    action:
      data.action === "load" || data.action === "unload"
        ? data.action
        : fallbackAction,
    target: asOptionalNonEmptyString(data.target) ?? fallbackTarget,
    ...(resolvedModelId ? { resolvedModelId } : {}),
    accepted: data.accepted === true,
    ...(status ? { status } : {}),
    ...(observedAt ? { observedAt } : {}),
  };
}

function mapEmbeddingCapabilityItem(
  raw: unknown,
): OmlxEmbeddingCapabilityItem | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const data = raw as Record<string, unknown>;
  const modelId = asOptionalNonEmptyString(data.model_id);
  if (!modelId) return undefined;
  const servedModel = asOptionalNonEmptyString(data.served_model);
  const state = asOptionalNonEmptyString(data.state);
  const family = asOptionalNonEmptyString(data.family);
  const rawMods = Array.isArray(data.modalities) ? data.modalities : [];
  const modalities = rawMods.filter(
    (m): m is OmlxEmbeddingModality =>
      typeof m === "string" && VALID_MODALITIES.has(m as OmlxEmbeddingModality),
  );
  const capabilities = asOptionalStringList(data.capabilities) ?? ["embedding"];
  const dimensions = asOptionalFiniteNumber(data.dimensions);
  const contextLength = asOptionalFiniteNumber(data.context_length);
  return {
    modelId,
    ...(servedModel ? { servedModel } : {}),
    ...(state ? { state } : {}),
    ...(family ? { family } : {}),
    multimodal: data.multimodal === true,
    modalities: modalities.length > 0 ? modalities : ["text"],
    capabilities,
    ...(dimensions !== undefined ? { dimensions: Math.trunc(dimensions) } : {}),
    ...(contextLength !== undefined
      ? { contextLength: Math.trunc(contextLength) }
      : {}),
  };
}

export function mapOmlxEmbeddingCapabilitiesData(
  data: Record<string, unknown>,
): OmlxEmbeddingCapabilitiesData {
  const reason = asOptionalNonEmptyString(data.reason);
  const observedAt = asOptionalNonEmptyString(data.observed_at);
  const models: OmlxEmbeddingCapabilityItem[] = [];
  if (Array.isArray(data.models)) {
    for (const item of data.models) {
      const mapped = mapEmbeddingCapabilityItem(item);
      if (mapped) models.push(mapped);
    }
  }
  return {
    supported: data.supported === true,
    ...(reason ? { reason } : {}),
    models,
    ...(observedAt ? { observedAt } : {}),
  };
}
