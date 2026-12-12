import type { TeamHubTenantUsageSummary } from "@/features/teamhub/teamhub-types";

import type { TeamHubTestServer } from "./teamhub-test-server";

export function emptyTenantUsageSummary(
  tenantId: string,
  range: string | null,
): TeamHubTenantUsageSummary {
  return {
    tenant_id: tenantId,
    range: range === "90d" ? "90d" : range === "30d" ? "30d" : "7d",
    generated_at: new Date().toISOString(),
    kpi: {
      total_tokens: 0,
      local_tokens: 0,
      cloud_tokens: 0,
      cache_read_tokens: 0,
      cache_hit_pct: 0,
      compaction_count: 0,
      total_runs: 0,
      succeeded_runs: 0,
      failed_runs: 0,
      canceled_runs: 0,
      estimated_cloud_cost_usd: 0,
      local_savings_usd: 0,
    },
    daily: [],
    by_agent: [],
    by_model: [],
    by_failure_code: [],
    recent_runs: [],
  };
}

export function installUsageTelemetrySeedRoutes(
  server: TeamHubTestServer,
): void {
  server
    .on("GET", "/v0/local/network-activity", () => ({
      events: [],
      pending: [],
      confirm: false,
    }))
    .on("GET", "/v0/rooms/{roomId}/context-telemetry", ({ params, query }) => ({
      items: [],
      room_id: query.get("side_chat_id") || params.roomId!,
    }))
    .on("GET", "/v0/tenants/{tenantId}/usage-summary", ({ params, query }) =>
      emptyTenantUsageSummary(params.tenantId!, query.get("range")),
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings",
      () => ({
        items: [],
      }),
    );
}
