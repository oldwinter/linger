import { queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubTenantUsageSummary,
  TeamHubTenantUsageSummaryRange,
} from "@/features/teamhub/teamhub-types";

import {
  isPlainRecord,
  normalizeActivityHeatmap,
  normalizeRecentRuns,
  normalizeTokenComposition,
  normalizeUsageKpi,
} from "./usage-telemetry-normalize";

export interface TenantUsageSummaryFilters {
  readonly range?: TeamHubTenantUsageSummaryRange;
  readonly agentActorId?: string;
  readonly roomId?: string;
}

export function tenantUsageSummaryQueryPrefix(tenantId: string) {
  return ["teamhub", tenantId, "usage-summary"] as const;
}

export function msUntilNextUtcMidnight(nowMs = Date.now()): number {
  const dayMs = 86_400_000;
  const elapsedInDay = ((nowMs % dayMs) + dayMs) % dayMs;
  return Math.max(1_000, dayMs - elapsedInDay);
}

export function tenantUsageSummaryQueryKey(
  tenantId: string,
  filters: TenantUsageSummaryFilters = {},
) {
  return [
    "teamhub",
    tenantId,
    "usage-summary",
    filters.range ?? "7d",
    filters.agentActorId ?? "",
    filters.roomId ?? "",
  ] as const;
}

export function tenantUsageSummaryQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  filters: TenantUsageSummaryFilters = {},
) {
  const range: TeamHubTenantUsageSummaryRange = filters.range ?? "7d";
  return queryOptions<TeamHubTenantUsageSummary>({
    queryKey: tenantUsageSummaryQueryKey(tenantId, {
      ...filters,
      range,
    }),
    queryFn: async ({ signal }) => {
      const summary = await teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/usage-summary", {
          params: {
            path: { tenantId },
            query: {
              range,
              ...(filters.agentActorId
                ? { agent_actor_id: filters.agentActorId }
                : {}),
              ...(filters.roomId ? { room_id: filters.roomId } : {}),
            },
          },
          signal,
        }),
      );
      const raw: Record<string, unknown> = isPlainRecord(summary)
        ? summary
        : {};
      const resolvedRange: TeamHubTenantUsageSummaryRange =
        raw.range === "7d" || raw.range === "30d" || raw.range === "90d"
          ? raw.range
          : range;
      const pricingCatalogVersion =
        typeof raw.pricing_catalog_version === "string"
          ? raw.pricing_catalog_version
          : undefined;
      const activityHeatmap = Array.isArray(raw.activity_heatmap)
        ? normalizeActivityHeatmap(raw.activity_heatmap)
        : undefined;
      const tokenComposition = normalizeTokenComposition(raw.token_composition);
      return {
        tenant_id: typeof raw.tenant_id === "string" ? raw.tenant_id : "",
        range: resolvedRange,
        generated_at:
          typeof raw.generated_at === "string" ? raw.generated_at : "",
        kpi: normalizeUsageKpi(raw.kpi),
        daily: Array.isArray(raw.daily)
          ? (raw.daily as TeamHubTenantUsageSummary["daily"])
          : [],
        by_failure_code: Array.isArray(raw.by_failure_code)
          ? (raw.by_failure_code as TeamHubTenantUsageSummary["by_failure_code"])
          : [],
        by_agent: Array.isArray(raw.by_agent)
          ? (raw.by_agent as TeamHubTenantUsageSummary["by_agent"])
          : [],
        by_model: Array.isArray(raw.by_model)
          ? (raw.by_model as TeamHubTenantUsageSummary["by_model"])
          : [],
        recent_runs: normalizeRecentRuns(raw.recent_runs),
        ...(activityHeatmap !== undefined
          ? { activity_heatmap: activityHeatmap }
          : {}),
        ...(tokenComposition !== null
          ? { token_composition: tokenComposition }
          : {}),
        ...(pricingCatalogVersion !== undefined
          ? { pricing_catalog_version: pricingCatalogVersion }
          : {}),
      };
    },
    staleTime: 30_000,
    refetchOnWindowFocus: true,
  });
}
