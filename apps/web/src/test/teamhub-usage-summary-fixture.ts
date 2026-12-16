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
    .on("GET", "/v0/local/airgap", () => ({
      enabled: false,
      blocked_count: 0,
      enforcement: {
        teamhub: "inactive",
        node_services: "inactive",
      },
    }))
    .on("PUT", "/v0/local/airgap", ({ body }) => {
      const enabled = Boolean((body as { enabled?: boolean } | null)?.enabled);
      return {
        enabled,
        blocked_count: 0,
        enforcement: {
          teamhub: enabled ? "active" : "inactive",
          node_services: enabled ? "active" : "inactive",
        },
      };
    })
    .on("GET", "/v0/local/runtime-modules", () => ({
      disabled_ids: [],
    }))
    .on("GET", "/v0/channels", () => ({
      available: false,
      bindings: [],
      supported_providers: [],
    }))
    .on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
      items: [],
    }))
    .on("GET", "/v1/tenants/{tenantId}/restart-resume-settings", () => ({
      enabled: true,
      max_auto_attempts: 2,
      max_concurrent_resumes: 2,
      resume_after_manual_quit: false,
      staleness_window_minutes: 20,
      updated_at: "2026-12-14T00:00:00Z",
    }))
    .on("PUT", "/v0/local/runtime-modules", ({ body }) => ({
      disabled_ids: Array.isArray(
        (body as { disabled_ids?: unknown[] } | null)?.disabled_ids,
      )
        ? (body as { disabled_ids: string[] }).disabled_ids
        : [],
    }))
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
    )
    .on("GET", "/v0/tenants/{tenantId}/local-health/summary", () => ({
      actionable_count: 0,
      computers: [],
      highest_severity: "none",
      regressed_count: 0,
    }))
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-health",
      ({ params }) => ({
        active_verification: null,
        computer_id: params.computerId!,
        current_metrics: {
          cold_load_rate_pct: 0,
          error_rate_pct: 0,
          omlx_stall_count: 0,
          oom_stepdown_count: 0,
          standby_reject_count: 0,
          thermal_throttle_count: 0,
          user_cancel_rate_pct: 0,
          valid_turns: 0,
        },
        daemon_config_gen: 0,
        engine_kind: "none",
        health_score: 100,
        latest_report: null,
        online: true,
        policy: {
          auto_rollback_enabled: true,
          max_auto_risk_level: "low",
          min_sample_turns: 20,
          mode: "recommend_only",
          periodic_interval_hours: 168,
          updated_at_ms: 0,
          verification_hours: 48,
        },
        recent_reports: [],
        sampling_progress: {
          active_hours: 0,
          min_active_hours: 24,
          min_sample_turns: 20,
          ready: false,
          valid_turns: 0,
          window_days: 7,
        },
        snapshots: [],
        status: "hidden_cloud_only",
        supported: false,
        viewer_is_owner: true,
        writable: false,
      }),
    );
}
