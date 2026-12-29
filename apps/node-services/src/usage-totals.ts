import type { JsonLogger } from "@linger/service-kit/node";
import {
  createTeamHubAgentRuntimeStateClient,
  type RecordAgentRuntimeUsageTotalsRequest,
} from "@linger/wire-contracts/teamhub-internal/client";
import type {
  ModelInvoked,
  RunTokenCounts,
  SessionCompacted,
  SessionCompactedUsageEntry,
} from "@linger/wire-contracts/runner-gateway/types";

export type CompactionTrigger = NonNullable<
  RecordAgentRuntimeUsageTotalsRequest["compaction_trigger"]
>;

export type UsageLocalRuntimeType =
  | "codex"
  | "claude"
  | "pi"
  | "antigravity"
  | "acp"
  | "gemini"
  | "cursor"
  | "opencode"
  | "hermes"
  | "dsh";

export type UsageProviderName =
  | "openai"
  | "anthropic"
  | "antigravity"
  | "pi"
  | "gemini"
  | "cursor"
  | "opencode"
  | "hermes"
  | "dsh"
  | "unknown";

export interface UsageTotalsTokenCounts {
  readonly input: number;
  readonly cache_read: number;
  readonly cache_write: number;
  readonly output: number;
  readonly reasoning?: number;
}

export interface UsageTotalsEntry extends UsageTotalsTokenCounts {
  readonly provider: UsageProviderName;
  readonly model: string;
  readonly compaction_count?: number;
  readonly compaction_pre_tokens?: number;
  readonly compaction_post_tokens?: number;
}

export interface StandaloneUsageTotalsRecorder {
  recordUsageTotals(
    body: {
      readonly runtime_type: UsageLocalRuntimeType;
      readonly usage: Record<string, unknown>[];
      readonly tenant_id?: string;
      readonly agent_actor_id?: string;
      readonly room_id?: string;
      readonly workload_kind?: string;
      readonly compact_id?: string;
      readonly compaction_trigger?: CompactionTrigger;
    },
    signal?: AbortSignal,
  ): Promise<unknown>;
}

const RUN_USAGE_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
const STANDALONE_USAGE_REPORT_TIMEOUT_MS = 10_000;

export function usageProviderForRuntime(
  runtimeType: UsageLocalRuntimeType,
): UsageProviderName {
  switch (runtimeType) {
    case "codex":
      return "openai";
    case "claude":
      return "anthropic";
    case "antigravity":
      return "antigravity";
    case "pi":
      return "pi";
    case "acp":
      return "unknown";
    case "gemini":
    case "cursor":
    case "opencode":
    case "hermes":
    case "dsh":
      return runtimeType;
  }
}

export function sanitizeUsageModel(
  model: string | undefined,
  fallbackRuntime: UsageLocalRuntimeType,
): string {
  const trimmed = model?.trim() ?? "";
  return trimmed && RUN_USAGE_MODEL_PATTERN.test(trimmed)
    ? trimmed
    : fallbackRuntime;
}

function clampNonNegativeInt(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(Math.trunc(value), 0);
}

export interface CompactionUsageInput {
  readonly outcome: SessionCompacted["outcome"];
  readonly model?: string;
  readonly preTokens?: number;
  readonly postTokens?: number;
  readonly usage?: Partial<RunTokenCounts>;
  readonly usageEntries?: readonly SessionCompactedUsageEntry[];
}

export interface SessionCompactUsageReport extends CompactionUsageInput {
  readonly runtimeType: UsageLocalRuntimeType;
  readonly compactId?: string;
  readonly trigger?: CompactionTrigger;
  readonly tenantId?: string;
  readonly agentActorId?: string;
  readonly roomId?: string;
}

/**
 * Reports whether `ModelInvoked.usage.input_tokens` includes cached reads and
 * cache writes. New Daemons set `input_includes_cached: true`; older Daemons
 * already reported total input on Codex/Antigravity and uncached input on
 * Claude/Pi.
 */
export function modelInvokeInputIncludesCached(
  runtimeType: UsageLocalRuntimeType,
  usage: Pick<NonNullable<ModelInvoked["usage"]>, "input_includes_cached">,
): boolean {
  return (
    usage.input_includes_cached === true ||
    runtimeType === "codex" ||
    runtimeType === "antigravity"
  );
}

/**
 * Converts a ModelInvoked usage payload into a TeamHub RunUsage entry,
 * normalizing `input` to uncached input tokens while handling legacy uncached
 * Claude/Pi payloads safely.
 */
export function normalizeModelInvokeUsageToRunUsage(
  runtimeType: UsageLocalRuntimeType,
  model: string | undefined,
  usage: NonNullable<ModelInvoked["usage"]>,
): UsageTotalsEntry {
  const cacheRead = clampNonNegativeInt(usage.cached_input_tokens);
  const cacheWrite = clampNonNegativeInt(usage.cache_write_input_tokens);
  const rawInput = clampNonNegativeInt(usage.input_tokens);
  const input = modelInvokeInputIncludesCached(runtimeType, usage)
    ? Math.max(rawInput - cacheRead - cacheWrite, 0)
    : rawInput;
  const output = clampNonNegativeInt(usage.output_tokens);
  const rawReasoning = clampNonNegativeInt(usage.reasoning_tokens);
  const reasoning =
    usage.reasoning_tokens !== undefined
      ? Math.min(rawReasoning, output)
      : undefined;
  return {
    provider: usageProviderForRuntime(runtimeType),
    model: sanitizeUsageModel(model, runtimeType),
    input,
    cache_read: cacheRead,
    cache_write: cacheWrite,
    output,
    ...(reasoning !== undefined && reasoning > 0 ? { reasoning } : {}),
  };
}

/**
 * Converts one compaction token count payload into a TeamHub RunUsage entry.
 */
export function normalizeCompactionUsageToRunUsage(
  runtimeType: UsageLocalRuntimeType,
  model: string | undefined,
  usage?: Partial<RunTokenCounts>,
  options: { readonly includeCompactionCount?: boolean } = {},
): UsageTotalsEntry {
  const input = clampNonNegativeInt(usage?.input);
  const cacheRead = clampNonNegativeInt(usage?.cache_read);
  const cacheWrite = clampNonNegativeInt(usage?.cache_write);
  const output = clampNonNegativeInt(usage?.output);
  const reasoning =
    usage?.reasoning !== undefined
      ? Math.min(clampNonNegativeInt(usage.reasoning), output)
      : undefined;
  const includeCount = options.includeCompactionCount ?? true;
  return {
    provider: usageProviderForRuntime(runtimeType),
    model: sanitizeUsageModel(model, runtimeType),
    input,
    cache_read: cacheRead,
    cache_write: cacheWrite,
    output,
    ...(reasoning !== undefined && reasoning > 0 ? { reasoning } : {}),
    ...(includeCount ? { compaction_count: 1 } : {}),
  };
}

/** Reports whether any billable token counter in counts is strictly positive. */
export function hasNonZeroUsageCounts(counts: UsageTotalsTokenCounts): boolean {
  return (
    counts.input > 0 ||
    counts.cache_read > 0 ||
    counts.cache_write > 0 ||
    counts.output > 0
  );
}

/**
 * Normalizes a compaction result into zero or more TeamHub RunUsage entries.
 * Only `outcome === "compacted"` increments `compaction_count` on the session's
 * primary model; unsuccessful attempts with token counts still record spent tokens.
 */
export function normalizeCompactionResultToRunUsage(
  runtimeType: UsageLocalRuntimeType,
  fallbackModel: string | undefined,
  result: CompactionUsageInput,
): UsageTotalsEntry[] {
  const compacted = result.outcome === "compacted";
  const preTokens =
    compacted && result.preTokens !== undefined
      ? clampNonNegativeInt(result.preTokens)
      : 0;
  const postTokens =
    compacted && result.postTokens !== undefined
      ? clampNonNegativeInt(result.postTokens)
      : 0;
  const compactionTokenFields = {
    ...(preTokens > 0 ? { compaction_pre_tokens: preTokens } : {}),
    ...(postTokens > 0 ? { compaction_post_tokens: postTokens } : {}),
  };
  const primaryModel = sanitizeUsageModel(
    result.model ?? fallbackModel,
    runtimeType,
  );
  const provider = usageProviderForRuntime(runtimeType);
  if (result.usageEntries && result.usageEntries.length > 0) {
    const byModel = new Map<
      string,
      {
        input: number;
        cache_read: number;
        cache_write: number;
        output: number;
        reasoning: number;
        hasReasoning: boolean;
      }
    >();
    for (const rawEntry of result.usageEntries) {
      const normalized = normalizeCompactionUsageToRunUsage(
        runtimeType,
        rawEntry.model,
        rawEntry,
        { includeCompactionCount: false },
      );
      if (!hasNonZeroUsageCounts(normalized)) continue;
      const existing = byModel.get(normalized.model);
      if (existing) {
        existing.input += normalized.input;
        existing.cache_read += normalized.cache_read;
        existing.cache_write += normalized.cache_write;
        existing.output += normalized.output;
        if (normalized.reasoning !== undefined) {
          existing.reasoning += normalized.reasoning;
          existing.hasReasoning = true;
        }
      } else {
        byModel.set(normalized.model, {
          input: normalized.input,
          cache_read: normalized.cache_read,
          cache_write: normalized.cache_write,
          output: normalized.output,
          reasoning: normalized.reasoning ?? 0,
          hasReasoning: normalized.reasoning !== undefined,
        });
      }
    }
    if (compacted && !byModel.has(primaryModel)) {
      byModel.set(primaryModel, {
        input: 0,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        reasoning: 0,
        hasReasoning: false,
      });
    }
    return [...byModel.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([model, counts]) => {
        const reasoning = counts.hasReasoning
          ? Math.min(counts.reasoning, counts.output)
          : 0;
        return {
          provider,
          model,
          input: counts.input,
          cache_read: counts.cache_read,
          cache_write: counts.cache_write,
          output: counts.output,
          ...(reasoning > 0 ? { reasoning } : {}),
          ...(compacted && model === primaryModel
            ? { compaction_count: 1, ...compactionTokenFields }
            : {}),
        };
      });
  }
  const single = normalizeCompactionUsageToRunUsage(
    runtimeType,
    result.model ?? fallbackModel,
    result.usage,
    { includeCompactionCount: compacted },
  );
  if (!compacted && !hasNonZeroUsageCounts(single)) {
    return [];
  }
  return [compacted ? { ...single, ...compactionTokenFields } : single];
}

/**
 * Resolves after TeamHub commits usage and its optional Room notice. Other
 * callers can still report without waiting. Failures only log a warning.
 */
export async function reportStandaloneUsageTotals(options: {
  readonly client: StandaloneUsageTotalsRecorder;
  readonly logger: Pick<JsonLogger, "log">;
  readonly failureEvent: string;
  readonly runtimeType: UsageLocalRuntimeType;
  readonly entry?: UsageTotalsEntry;
  readonly entries?: readonly UsageTotalsEntry[];
  readonly tenantId?: string;
  readonly agentActorId?: string;
  readonly roomId?: string;
  readonly workloadKind?: string;
  readonly compactId?: string;
  readonly trigger?: CompactionTrigger;
  readonly logFields?: Readonly<Record<string, unknown>>;
}): Promise<void> {
  const usageEntries =
    options.entries && options.entries.length > 0
      ? options.entries
      : options.entry
        ? [options.entry]
        : [];
  if (usageEntries.length === 0) return;
  const fail = (fields: Record<string, unknown>) =>
    options.logger.log("warn", options.failureEvent, {
      runtime_type: options.runtimeType,
      model: usageEntries[0]!.model,
      ...options.logFields,
      ...fields,
    });
  try {
    const result = await options.client.recordUsageTotals(
      {
        runtime_type: options.runtimeType,
        usage: usageEntries.map((entry) => ({ ...entry })),
        ...(options.tenantId ? { tenant_id: options.tenantId } : {}),
        ...(options.agentActorId
          ? { agent_actor_id: options.agentActorId }
          : {}),
        ...(options.roomId ? { room_id: options.roomId } : {}),
        ...(options.workloadKind
          ? { workload_kind: options.workloadKind }
          : {}),
        ...(options.compactId ? { compact_id: options.compactId } : {}),
        ...(options.trigger ? { compaction_trigger: options.trigger } : {}),
      },
      AbortSignal.timeout(STANDALONE_USAGE_REPORT_TIMEOUT_MS),
    );
    if (result instanceof Response) {
      void result.body?.cancel().catch(() => undefined);
      if (!result.ok) fail({ status: result.status });
    }
  } catch (error) {
    fail({ error });
  }
}

/**
 * Reports matched SessionCompacted receipts (including canceled, failed, or
 * nothing_to_compact attempts that spent tokens) to TeamHub's standalone
 * agent_usage_totals endpoint. A completed native compaction can wait for
 * the same transaction to publish its context_compacted notice.
 */
export function createTeamHubSessionCompactUsageReporter(options: {
  readonly baseUrl: string;
  readonly serviceToken: string;
  readonly logger: Pick<JsonLogger, "log">;
  readonly fetch?: typeof fetch;
}): (report: SessionCompactUsageReport) => Promise<void> {
  const client = createTeamHubAgentRuntimeStateClient({
    baseUrl: options.baseUrl,
    serviceToken: options.serviceToken,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  return async (report) => {
    const entries = normalizeCompactionResultToRunUsage(
      report.runtimeType,
      undefined,
      report,
    );
    if (entries.length === 0) return;
    await reportStandaloneUsageTotals({
      client,
      logger: options.logger,
      failureEvent: "runtime.compaction_usage_report_failed",
      runtimeType: report.runtimeType,
      entries,
      ...(report.tenantId ? { tenantId: report.tenantId } : {}),
      ...(report.agentActorId ? { agentActorId: report.agentActorId } : {}),
      ...(report.roomId ? { roomId: report.roomId } : {}),
      ...(report.tenantId ? { workloadKind: "compaction" } : {}),
      ...(report.compactId ? { compactId: report.compactId } : {}),
      ...(report.trigger ? { trigger: report.trigger } : {}),
      logFields: { outcome: report.outcome },
    });
  };
}
