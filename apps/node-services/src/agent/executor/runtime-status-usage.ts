import type { TeamHubRuntimeStateClient } from "./teamhub-runtime-state-client.js";

export interface RuntimeUsageTokenCounts {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
  readonly reasoning?: number;
}

export type RuntimeTurnMetricsGranularity = "delta" | "block" | "item";

export type RuntimeLastUsageSource =
  | "native_step"
  | "transcript_step"
  | "context_used";

export type RuntimeCumulativeUsageSource = "usage" | "context_used";

export type RuntimeTruncatedReason = "max_tokens";

export interface RuntimeTurnMetricsStep {
  readonly sequence: number;
  readonly model?: string;
  readonly granularity: RuntimeTurnMetricsGranularity;
  readonly startedAtUnixMs: number;
  readonly firstItemAtUnixMs?: number;
  readonly respondedAtUnixMs: number;
  readonly usage: RuntimeUsageTokenCounts;
  readonly kvHitRatio?: number;
  readonly cumulativeKvHitRatio?: number;
  readonly kvDegradedReason?: string;
  readonly engine?: string;
  readonly promptMs?: number;
  readonly decodeMs?: number;
  readonly tokensPerSecond?: number;
  readonly truncatedReason?: RuntimeTruncatedReason;
}

export interface RuntimeUsageUpdatedEvent {
  readonly type: "usage.updated";
  readonly model?: string;
  readonly granularity?: RuntimeTurnMetricsGranularity;
  readonly startedAtUnixMs?: number;
  readonly firstItemAtUnixMs?: number;
  readonly respondedAtUnixMs?: number;
  readonly lastUsage: RuntimeUsageTokenCounts;
  readonly lastUsageSource?: RuntimeLastUsageSource;
  readonly cumulativeUsage: RuntimeUsageTokenCounts;
  readonly cumulativeUsageSource?: RuntimeCumulativeUsageSource;
  readonly requestCount: number;
  readonly toolCount: number;
  readonly toolErrorCount: number;
  readonly toolTotalMs: number;
  readonly kvHitRatio?: number;
  readonly cumulativeKvHitRatio?: number;
  readonly kvDegradedReason?: string;
  readonly engine?: string;
  readonly isLocal?: boolean;
  readonly promptMs?: number;
  readonly decodeMs?: number;
  readonly tokensPerSecond?: number;
  readonly truncatedReason?: RuntimeTruncatedReason;
  readonly truncatedMessageId?: string;
  readonly promptCacheExpiresAt?: string;
  readonly promptCacheEstimated?: boolean;
  readonly promptCacheTokens?: number;
  readonly promptCacheTtlSeconds?: number;
  readonly final?: boolean;
  readonly steps?: readonly RuntimeTurnMetricsStep[];
}

type OfferedEvent = Parameters<
  TeamHubRuntimeStateClient["offerPresentationEvents"]
>[0]["events"][number];

const assertNonNegativeInt = (value: number, field: string): number => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(
      `Runtime usage ${field} must be a non-negative integer`,
    );
  }
  return value;
};

const assertUnitRatio = (value: number, field: string): number => {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new TypeError(`Runtime usage ${field} must be in [0, 1]`);
  }
  return value;
};

const toContractUsageTokenCounts = (counts: RuntimeUsageTokenCounts) => {
  const input = assertNonNegativeInt(counts.input, "input");
  const cache_read = assertNonNegativeInt(counts.cacheRead, "cache_read");
  const cache_write = assertNonNegativeInt(counts.cacheWrite, "cache_write");
  const output = assertNonNegativeInt(counts.output, "output");
  const reasoning =
    counts.reasoning === undefined
      ? undefined
      : assertNonNegativeInt(counts.reasoning, "reasoning");
  return {
    input,
    cache_read,
    cache_write,
    output,
    ...(reasoning === undefined ? {} : { reasoning }),
  };
};

const MAX_CONTRACT_TOKENS_PER_SECOND = 1e7;
const MAX_CONTRACT_TELEMETRY_MS = 31_536_000_000;

const sanitizeOptionalContractTelemetryMs = (
  value: number | undefined,
): number | undefined => {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_CONTRACT_TELEMETRY_MS
  ) {
    return undefined;
  }
  return value;
};

const sanitizeOptionalContractTokensPerSecond = (
  value: number | undefined,
): number | undefined => {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > MAX_CONTRACT_TOKENS_PER_SECOND
  ) {
    return undefined;
  }
  const rounded = Math.round(value * 100) / 100;
  if (
    !Number.isFinite(rounded) ||
    rounded < 0 ||
    rounded > MAX_CONTRACT_TOKENS_PER_SECOND
  ) {
    return undefined;
  }
  return rounded;
};

export const toContractUsageUpdatedEvent = (
  update: RuntimeUsageUpdatedEvent,
): Extract<OfferedEvent["event"], { type: "usage.updated" }> => {
  if (
    update.granularity !== undefined &&
    update.granularity !== "delta" &&
    update.granularity !== "block" &&
    update.granularity !== "item"
  ) {
    throw new TypeError("Runtime usage granularity is invalid");
  }
  if (
    update.model !== undefined &&
    (update.model.trim().length === 0 || [...update.model].length > 200)
  ) {
    throw new TypeError("Runtime usage model is invalid");
  }
  if (
    update.engine !== undefined &&
    (update.engine.trim().length === 0 || [...update.engine].length > 64)
  ) {
    throw new TypeError("Runtime usage engine is invalid");
  }
  if (
    update.lastUsageSource !== undefined &&
    update.lastUsageSource !== "native_step" &&
    update.lastUsageSource !== "transcript_step" &&
    update.lastUsageSource !== "context_used"
  ) {
    throw new TypeError("Runtime usage last_usage_source is invalid");
  }
  if (
    update.cumulativeUsageSource !== undefined &&
    update.cumulativeUsageSource !== "usage" &&
    update.cumulativeUsageSource !== "context_used"
  ) {
    throw new TypeError("Runtime usage cumulative_usage_source is invalid");
  }
  if (
    update.kvDegradedReason !== undefined &&
    (update.kvDegradedReason.trim().length === 0 ||
      [...update.kvDegradedReason].length > 64)
  ) {
    throw new TypeError("Runtime usage kv_degraded_reason is invalid");
  }
  if (
    update.truncatedReason !== undefined &&
    update.truncatedReason !== "max_tokens"
  ) {
    throw new TypeError("Runtime usage truncated_reason is invalid");
  }
  if (
    update.truncatedMessageId !== undefined &&
    (update.truncatedMessageId.trim().length === 0 ||
      [...update.truncatedMessageId.trim()].length > 128 ||
      update.truncatedReason !== "max_tokens")
  ) {
    throw new TypeError("Runtime usage truncated_message_id is invalid");
  }
  if (update.steps !== undefined && update.steps.length > 32) {
    throw new TypeError("Runtime usage steps must contain at most 32 items");
  }
  const steps = update.steps?.map((step) => {
    if (
      step.granularity !== "delta" &&
      step.granularity !== "block" &&
      step.granularity !== "item"
    ) {
      throw new TypeError("Runtime usage step granularity is invalid");
    }
    if (
      step.model !== undefined &&
      (step.model.trim().length === 0 || [...step.model].length > 200)
    ) {
      throw new TypeError("Runtime usage step model is invalid");
    }
    if (
      step.engine !== undefined &&
      (step.engine.trim().length === 0 || [...step.engine].length > 64)
    ) {
      throw new TypeError("Runtime usage step engine is invalid");
    }
    if (
      step.kvDegradedReason !== undefined &&
      (step.kvDegradedReason.trim().length === 0 ||
        [...step.kvDegradedReason].length > 64)
    ) {
      throw new TypeError("Runtime usage step kv_degraded_reason is invalid");
    }
    if (
      step.truncatedReason !== undefined &&
      step.truncatedReason !== "max_tokens"
    ) {
      throw new TypeError("Runtime usage step truncated_reason is invalid");
    }
    if (!Number.isSafeInteger(step.sequence) || step.sequence < 1) {
      throw new TypeError(
        "Runtime usage step sequence must be a positive integer",
      );
    }
    return {
      sequence: step.sequence,
      ...(step.model === undefined ? {} : { model: step.model.trim() }),
      granularity: step.granularity,
      started_at_unix_ms: assertNonNegativeInt(
        step.startedAtUnixMs,
        "step.started_at_unix_ms",
      ),
      ...(step.firstItemAtUnixMs === undefined
        ? {}
        : {
            first_item_at_unix_ms: assertNonNegativeInt(
              step.firstItemAtUnixMs,
              "step.first_item_at_unix_ms",
            ),
          }),
      responded_at_unix_ms: assertNonNegativeInt(
        step.respondedAtUnixMs,
        "step.responded_at_unix_ms",
      ),
      usage: toContractUsageTokenCounts(step.usage),
      ...(step.kvHitRatio === undefined
        ? {}
        : {
            kv_hit_ratio: assertUnitRatio(step.kvHitRatio, "step.kv_hit_ratio"),
          }),
      ...(step.cumulativeKvHitRatio === undefined
        ? {}
        : {
            cumulative_kv_hit_ratio: assertUnitRatio(
              step.cumulativeKvHitRatio,
              "step.cumulative_kv_hit_ratio",
            ),
          }),
      ...(step.kvDegradedReason === undefined
        ? {}
        : { kv_degraded_reason: step.kvDegradedReason.trim() }),
      ...(step.engine === undefined ? {} : { engine: step.engine.trim() }),
      ...(() => {
        const prompt_ms = sanitizeOptionalContractTelemetryMs(step.promptMs);
        const decode_ms = sanitizeOptionalContractTelemetryMs(step.decodeMs);
        const tokens_per_second = sanitizeOptionalContractTokensPerSecond(
          step.tokensPerSecond,
        );
        return {
          ...(prompt_ms === undefined ? {} : { prompt_ms }),
          ...(decode_ms === undefined ? {} : { decode_ms }),
          ...(tokens_per_second === undefined ? {} : { tokens_per_second }),
          ...(step.truncatedReason === undefined
            ? {}
            : { truncated_reason: step.truncatedReason }),
        };
      })(),
    };
  });
  return {
    type: "usage.updated",
    ...(update.model === undefined ? {} : { model: update.model.trim() }),
    ...(update.granularity === undefined
      ? {}
      : { granularity: update.granularity }),
    ...(update.startedAtUnixMs === undefined
      ? {}
      : {
          started_at_unix_ms: assertNonNegativeInt(
            update.startedAtUnixMs,
            "started_at_unix_ms",
          ),
        }),
    ...(update.firstItemAtUnixMs === undefined
      ? {}
      : {
          first_item_at_unix_ms: assertNonNegativeInt(
            update.firstItemAtUnixMs,
            "first_item_at_unix_ms",
          ),
        }),
    ...(update.respondedAtUnixMs === undefined
      ? {}
      : {
          responded_at_unix_ms: assertNonNegativeInt(
            update.respondedAtUnixMs,
            "responded_at_unix_ms",
          ),
        }),
    last_usage: toContractUsageTokenCounts(update.lastUsage),
    ...(update.lastUsageSource === undefined
      ? {}
      : { last_usage_source: update.lastUsageSource }),
    cumulative_usage: toContractUsageTokenCounts(update.cumulativeUsage),
    ...(update.cumulativeUsageSource === undefined
      ? {}
      : { cumulative_usage_source: update.cumulativeUsageSource }),
    request_count: assertNonNegativeInt(update.requestCount, "request_count"),
    tool_count: assertNonNegativeInt(update.toolCount, "tool_count"),
    tool_error_count: assertNonNegativeInt(
      update.toolErrorCount,
      "tool_error_count",
    ),
    tool_total_ms: assertNonNegativeInt(update.toolTotalMs, "tool_total_ms"),
    ...(update.kvHitRatio === undefined
      ? {}
      : { kv_hit_ratio: assertUnitRatio(update.kvHitRatio, "kv_hit_ratio") }),
    ...(update.cumulativeKvHitRatio === undefined
      ? {}
      : {
          cumulative_kv_hit_ratio: assertUnitRatio(
            update.cumulativeKvHitRatio,
            "cumulative_kv_hit_ratio",
          ),
        }),
    ...(update.kvDegradedReason === undefined
      ? {}
      : { kv_degraded_reason: update.kvDegradedReason.trim() }),
    ...(update.engine === undefined ? {} : { engine: update.engine.trim() }),
    ...(update.isLocal === undefined ? {} : { is_local: update.isLocal }),
    ...(() => {
      const prompt_ms = sanitizeOptionalContractTelemetryMs(update.promptMs);
      const decode_ms = sanitizeOptionalContractTelemetryMs(update.decodeMs);
      const tokens_per_second = sanitizeOptionalContractTokensPerSecond(
        update.tokensPerSecond,
      );
      return {
        ...(prompt_ms === undefined ? {} : { prompt_ms }),
        ...(decode_ms === undefined ? {} : { decode_ms }),
        ...(tokens_per_second === undefined ? {} : { tokens_per_second }),
        ...(update.truncatedReason === undefined
          ? {}
          : { truncated_reason: update.truncatedReason }),
        ...(update.truncatedMessageId === undefined
          ? {}
          : { truncated_message_id: update.truncatedMessageId.trim() }),
        ...(update.promptCacheExpiresAt === undefined
          ? {}
          : { prompt_cache_expires_at: update.promptCacheExpiresAt.trim() }),
        ...(update.promptCacheEstimated === undefined
          ? {}
          : { prompt_cache_estimated: update.promptCacheEstimated }),
        ...(update.promptCacheTokens === undefined
          ? {}
          : {
              prompt_cache_tokens: assertNonNegativeInt(
                update.promptCacheTokens,
                "prompt_cache_tokens",
              ),
            }),
        ...(update.promptCacheTtlSeconds === undefined
          ? {}
          : {
              prompt_cache_ttl_seconds: assertNonNegativeInt(
                update.promptCacheTtlSeconds,
                "prompt_cache_ttl_seconds",
              ),
            }),
      };
    })(),
    ...(update.final === undefined ? {} : { final: update.final }),
    ...(steps === undefined || steps.length === 0 ? {} : { steps }),
  };
};
