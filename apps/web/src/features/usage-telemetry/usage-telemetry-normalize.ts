import type {
  TeamHubTenantUsageAgentBreakdown,
  TeamHubTenantUsageDailyBucket,
  TeamHubTenantUsageFailureCodeCount,
  TeamHubTenantUsageHeatmapDay,
  TeamHubTenantUsageKpiSummary,
  TeamHubTenantUsageModelBreakdown,
  TeamHubTenantUsageRecentRun,
  TeamHubTenantUsageTokenComposition,
} from "@/features/teamhub/teamhub-types";

const RECENT_RUN_STATUSES: ReadonlySet<TeamHubTenantUsageRecentRun["status"]> =
  new Set(["succeeded", "failed", "canceled", "running", "queued"]);

function normalizeRecentRunStatus(
  value: unknown,
): TeamHubTenantUsageRecentRun["status"] {
  if (
    typeof value === "string" &&
    RECENT_RUN_STATUSES.has(value as TeamHubTenantUsageRecentRun["status"])
  ) {
    return value as TeamHubTenantUsageRecentRun["status"];
  }
  return "succeeded";
}

export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function nonNegativeFinite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

export function nonNegativeFiniteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

export function nonNegativeIntegerOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

export function nonNegativeInteger(value: unknown): number {
  return nonNegativeIntegerOrNull(value) ?? 0;
}

export function clampPercentOrNaN(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return Number.NaN;
  }
  return Math.min(100, Math.max(0, value));
}

function clampPercentOrZero(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(100, value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeUsageKpi(raw: unknown): TeamHubTenantUsageKpiSummary {
  const source = isPlainRecord(raw) ? raw : null;
  return {
    total_tokens: nonNegativeInteger(source?.total_tokens),
    local_tokens: nonNegativeInteger(source?.local_tokens),
    cloud_tokens: nonNegativeInteger(source?.cloud_tokens),
    cache_read_tokens: nonNegativeInteger(source?.cache_read_tokens),
    cache_hit_pct: clampPercentOrNaN(source?.cache_hit_pct),
    compaction_count: nonNegativeInteger(source?.compaction_count),
    total_runs: nonNegativeInteger(source?.total_runs),
    succeeded_runs: nonNegativeInteger(source?.succeeded_runs),
    failed_runs: nonNegativeInteger(source?.failed_runs),
    canceled_runs: nonNegativeInteger(source?.canceled_runs),
    estimated_cloud_cost_usd: nonNegativeFinite(
      source?.estimated_cloud_cost_usd,
    ),
    local_savings_usd: nonNegativeFinite(source?.local_savings_usd),
  };
}

export interface NormalizedDailyBucketMetrics {
  readonly date: string;
  readonly local_tokens: number | null;
  readonly cloud_cached_tokens: number | null;
  readonly cloud_uncached_tokens: number | null;
  readonly output_tokens: number | null;
  readonly runs: number | null;
  readonly compactions: number | null;
  readonly failures: number | null;
}

export function normalizeDailyBucketMetrics(
  raw: unknown,
): NormalizedDailyBucketMetrics[] {
  if (!Array.isArray(raw)) return [];
  const buckets: NormalizedDailyBucketMetrics[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const date = nonEmptyString(item.date);
    if (!date) continue;
    buckets.push({
      date,
      local_tokens: nonNegativeIntegerOrNull(item.local_tokens),
      cloud_cached_tokens: nonNegativeIntegerOrNull(item.cloud_cached_tokens),
      cloud_uncached_tokens: nonNegativeIntegerOrNull(
        item.cloud_uncached_tokens,
      ),
      output_tokens: nonNegativeIntegerOrNull(item.output_tokens),
      runs: nonNegativeIntegerOrNull(item.runs),
      compactions: nonNegativeIntegerOrNull(item.compactions),
      failures: nonNegativeIntegerOrNull(item.failures),
    });
  }
  return buckets;
}

export function normalizeDailyBuckets(
  raw: unknown,
): TeamHubTenantUsageDailyBucket[] {
  return normalizeDailyBucketMetrics(raw).map((bucket) => ({
    date: bucket.date,
    local_tokens: bucket.local_tokens ?? 0,
    cloud_cached_tokens: bucket.cloud_cached_tokens ?? 0,
    cloud_uncached_tokens: bucket.cloud_uncached_tokens ?? 0,
    output_tokens: bucket.output_tokens ?? 0,
    runs: bucket.runs ?? 0,
    compactions: bucket.compactions ?? 0,
    failures: bucket.failures ?? 0,
  }));
}

export function normalizeFailureCodes(
  raw: unknown,
): TeamHubTenantUsageFailureCodeCount[] {
  if (!Array.isArray(raw)) return [];
  const items: TeamHubTenantUsageFailureCodeCount[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const code = nonEmptyString(item.code);
    if (!code) continue;
    const count = nonNegativeInteger(item.count);
    if (count === 0) continue;
    items.push({
      code,
      count,
    });
  }
  return items;
}

export function normalizeAgentBreakdowns(
  raw: unknown,
): TeamHubTenantUsageAgentBreakdown[] {
  if (!Array.isArray(raw)) return [];
  const agents: TeamHubTenantUsageAgentBreakdown[] = [];
  for (let index = 0; index < raw.length; index++) {
    const item = raw[index];
    if (!isPlainRecord(item)) continue;
    const actorId = nonEmptyString(item.agent_actor_id) ?? `agent-${index}`;
    const displayName =
      nonEmptyString(item.agent_display_name) ??
      nonEmptyString(item.agent_actor_id) ??
      "—";
    agents.push({
      agent_actor_id: actorId,
      agent_display_name: displayName,
      total_tokens: nonNegativeInteger(item.total_tokens),
      local_tokens: nonNegativeInteger(item.local_tokens),
      cloud_tokens: nonNegativeInteger(item.cloud_tokens),
      cache_hit_pct: clampPercentOrNaN(item.cache_hit_pct),
      compactions: nonNegativeInteger(item.compactions),
      runs: nonNegativeInteger(item.runs),
      failed_runs: nonNegativeInteger(item.failed_runs),
      avg_duration_ms: nonNegativeInteger(item.avg_duration_ms),
      local_share_pct: clampPercentOrZero(item.local_share_pct),
      estimated_cloud_cost_usd: nonNegativeFinite(
        item.estimated_cloud_cost_usd,
      ),
      local_savings_usd: nonNegativeFinite(item.local_savings_usd),
    });
  }
  return agents;
}

export function normalizeModelBreakdowns(
  raw: unknown,
): TeamHubTenantUsageModelBreakdown[] {
  if (!Array.isArray(raw)) return [];
  const models: TeamHubTenantUsageModelBreakdown[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const provider =
      typeof item.provider === "string" ? item.provider.trim() : "";
    const model = nonEmptyString(item.model) ?? "—";
    models.push({
      provider,
      model,
      is_local: item.is_local === true,
      total_tokens: nonNegativeInteger(item.total_tokens),
      cache_hit_pct: clampPercentOrNaN(item.cache_hit_pct),
      runs: nonNegativeInteger(item.runs),
      estimated_cloud_cost_usd: nonNegativeFinite(
        item.estimated_cloud_cost_usd,
      ),
      local_savings_usd: nonNegativeFinite(item.local_savings_usd),
      ...(item.cached_input_tokens !== undefined
        ? { cached_input_tokens: nonNegativeInteger(item.cached_input_tokens) }
        : {}),
      ...(item.uncached_input_tokens !== undefined
        ? {
            uncached_input_tokens: nonNegativeInteger(
              item.uncached_input_tokens,
            ),
          }
        : {}),
      ...(item.output_tokens !== undefined
        ? { output_tokens: nonNegativeInteger(item.output_tokens) }
        : {}),
      ...(item.estimated_cached_cost_usd !== undefined
        ? {
            estimated_cached_cost_usd: nonNegativeFinite(
              item.estimated_cached_cost_usd,
            ),
          }
        : {}),
      ...(item.estimated_uncached_cost_usd !== undefined
        ? {
            estimated_uncached_cost_usd: nonNegativeFinite(
              item.estimated_uncached_cost_usd,
            ),
          }
        : {}),
      ...(item.pricing_estimated !== undefined
        ? { pricing_estimated: item.pricing_estimated === true }
        : {}),
    });
  }
  return models;
}

export function normalizeRecentRuns(
  raw: unknown,
): TeamHubTenantUsageRecentRun[] {
  if (!Array.isArray(raw)) return [];
  const runs: TeamHubTenantUsageRecentRun[] = [];
  for (let index = 0; index < raw.length; index++) {
    const item = raw[index];
    if (!isPlainRecord(item)) continue;
    const roomId = nonEmptyString(item.room_id);
    const failureCode = nonEmptyString(item.failure_code);
    runs.push({
      run_id: nonEmptyString(item.run_id) ?? `run-${index}`,
      agent_actor_id: nonEmptyString(item.agent_actor_id) ?? "",
      ...(roomId ? { room_id: roomId } : {}),
      status: normalizeRecentRunStatus(item.status),
      prompt_tokens: nonNegativeInteger(item.prompt_tokens),
      output_tokens: nonNegativeInteger(item.output_tokens),
      duration_ms: nonNegativeInteger(item.duration_ms),
      ...(failureCode ? { failure_code: failureCode } : {}),
      created_at: nonEmptyString(item.created_at) ?? "",
    });
  }
  return runs;
}

export interface NormalizedActivityHeatmapDayMetrics {
  readonly date: string;
  readonly tokens: number | null;
  readonly runs: number | null;
  readonly estimated_cost_usd: number | null;
  readonly level: number;
}

export function normalizeActivityHeatmapMetrics(
  raw: unknown,
): NormalizedActivityHeatmapDayMetrics[] {
  if (!Array.isArray(raw)) return [];
  const days: NormalizedActivityHeatmapDayMetrics[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const date = nonEmptyString(item.date);
    if (!date) continue;
    const rawLevel =
      typeof item.level === "number" && Number.isFinite(item.level)
        ? Math.min(4, Math.max(0, Math.round(item.level)))
        : 0;
    days.push({
      date,
      tokens: nonNegativeIntegerOrNull(item.tokens),
      runs: nonNegativeIntegerOrNull(item.runs),
      estimated_cost_usd: nonNegativeFiniteOrNull(item.estimated_cost_usd),
      level: rawLevel,
    });
  }
  return days;
}

export function normalizeActivityHeatmap(
  raw: unknown,
): TeamHubTenantUsageHeatmapDay[] {
  return normalizeActivityHeatmapMetrics(raw).map((day) => ({
    date: day.date,
    tokens: day.tokens ?? 0,
    runs: day.runs ?? 0,
    estimated_cost_usd: day.estimated_cost_usd ?? 0,
    level: day.level,
  }));
}

export function normalizeTokenComposition(
  raw: unknown,
): TeamHubTenantUsageTokenComposition | null {
  if (!isPlainRecord(raw)) return null;
  return {
    input_tokens: nonNegativeInteger(raw.input_tokens),
    output_tokens: nonNegativeInteger(raw.output_tokens),
    reasoning_tokens: nonNegativeInteger(raw.reasoning_tokens),
    cache_read_tokens: nonNegativeInteger(raw.cache_read_tokens),
    cache_write_tokens: nonNegativeInteger(raw.cache_write_tokens),
    cache_savings_usd: nonNegativeFiniteOrNull(raw.cache_savings_usd),
  };
}
