import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";

import type {
  LocalHealthComputerSummary,
  LocalHealthFinding,
  LocalHealthMetricDelta,
  LocalHealthOverviewResponse,
  LocalHealthPolicy,
  LocalHealthReport,
  LocalHealthRuleId,
  LocalHealthTuningSnapshot,
  LocalHealthVerification,
  LocalHealthWindowMetrics,
  TenantLocalHealthSummaryResponse,
} from "./checkup-queries";

export const ALL_RULE_IDS: readonly LocalHealthRuleId[] = [
  "R01_OOM_STEPDOWN",
  "R02_EXTERNAL_VRAM_CONTENTION",
  "R03_QUEUE_CONTENTION",
  "R04_KV_CACHE_THRASH",
  "R05_DECODE_TOO_SLOW_FOR_TIER",
  "R06_REASONING_BLOAT",
  "R07_TTL_TOO_SHORT_COLD_CHURN",
  "R08_TTL_TOO_LONG_MEM_PRESSURE",
  "R09_STANDBY_BG_STARVATION",
  "R10_OMLX_STALL_OR_ERROR_SPIKE",
  "R11_THERMAL_THROTTLE_SUSTAINED",
  "R12_HEADROOM_UPGRADE_OPPORTUNITY",
];

export function makeWindowMetrics(
  overrides: Partial<LocalHealthWindowMetrics> = {},
): LocalHealthWindowMetrics {
  return {
    cold_load_rate_pct: 4.5,
    decode_tok_s_avg: 42.6,
    decode_tok_s_p50: 41.2,
    decode_tok_s_p95: 50.8,
    error_rate_pct: 0.5,
    omlx_stall_count: 0,
    oom_stepdown_count: 0,
    queued_ms_p95: 120,
    reasoning_token_ratio_pct: 18,
    standby_reject_count: 0,
    thermal_throttle_count: 0,
    ttft_ms_p50: 480,
    ttft_ms_p95: 920,
    user_cancel_rate_pct: 1.2,
    valid_turns: 148,
    cache_hit_rate_pct: 82,
    ...overrides,
  };
}

export function makePolicy(
  overrides: Partial<LocalHealthPolicy> = {},
): LocalHealthPolicy {
  return {
    auto_rollback_enabled: true,
    max_auto_risk_level: "low",
    min_sample_turns: 20,
    mode: "recommend_only",
    periodic_interval_hours: 168,
    updated_at_ms: 1_765_000_000_000,
    verification_hours: 48,
    ...overrides,
  };
}

export function makeFinding(
  overrides: Partial<LocalHealthFinding> = {},
): LocalHealthFinding {
  return {
    action_kind: "apply_tuning",
    applied: false,
    apply_policy: "auto_eligible",
    auto_rollback_guard: {
      max_decode_tok_s_drop_pct: 15,
      max_error_rate_delta_pct: 3,
      max_new_oom_stepdowns: 1,
      max_ttft_ms_increase_pct: 25,
      max_user_cancel_rate_delta_pct: 5,
      min_turns: 20,
      window_sec: 172_800,
    },
    benefit_code: "eliminate_oom_stepdown",
    benefit_params: { gb: 2.4 },
    bottleneck_code: "vram_pressure",
    confidence: "high",
    cost_code: "slight_context_precision",
    cost_params: { seconds: 6 },
    dedup_fingerprint: "fp-r01-qwen3",
    dismissed: false,
    engine: "llamacpp",
    estimated_reload_sec: 6,
    evidence_metrics: [
      { key: "oom_stepdown_count", unit: "count", value: 4, threshold: 1 },
      { key: "ttft_ms_p50", unit: "ms", value: 1_850, threshold: 1_000 },
    ],
    evidence_rule_ids: ["R01_OOM_STEPDOWN"],
    external_holders: [],
    finding_id: "finding-r01",
    impact_category: "stability",
    manual_commands: [],
    model_id: "qwen3-27b-q4",
    param_diffs: [
      {
        after_value: "q8_0",
        before_value: "f16",
        knob_key: "kv_cache_quant",
        layer: "daemon",
      },
    ],
    requires_reload: true,
    risk_level: "low",
    rule_id: "R01_OOM_STEPDOWN",
    severity: "critical",
    sparkline_points: [62, 74, 81, 88, 94, 92, 95],
    sparkline_threshold: 85,
    writable: true,
    ...overrides,
  };
}

export function makeReport(
  overrides: Partial<LocalHealthReport> = {},
): LocalHealthReport {
  return {
    computer_id: "cmp-mac-1",
    created_at_ms: 1_765_500_000_000,
    findings: [makeFinding()],
    hardware_fingerprint: "hw-apple-m3-max-64",
    health_score: 68,
    low_sample_warning: false,
    metrics: makeWindowMetrics(),
    primary_bottleneck_code: "vram_pressure",
    report_id: "rep-1",
    sample_turns: 148,
    secondary_findings: [],
    severity: "critical",
    status: "ready",
    trigger_mode: "periodic",
    window_end_ms: 1_765_500_000_000,
    window_start_ms: 1_764_895_200_000,
    ...overrides,
  };
}

export function makeSnapshot(
  overrides: Partial<LocalHealthTuningSnapshot> = {},
): LocalHealthTuningSnapshot {
  return {
    applied_at_ms: 1_765_400_000_000,
    can_rollback: true,
    computer_id: "cmp-mac-1",
    created_at_ms: 1_765_400_000_000,
    execution_mode: "user_confirmed",
    finding_ids: ["finding-r01"],
    idempotency_key: "idem-1",
    param_diffs: [
      {
        after_value: "q8_0",
        before_value: "f16",
        knob_key: "kv_cache_quant",
        layer: "daemon",
      },
    ],
    report_id: "rep-1",
    snapshot_id: "snap-1",
    status: "applied",
    ...overrides,
  };
}

export function makeVerification(
  overrides: Partial<LocalHealthVerification> = {},
): LocalHealthVerification {
  const defaultDeltas: LocalHealthMetricDelta[] = [
    {
      after_value: 52.4,
      before_value: 38.0,
      delta_pct: 37.9,
      direction: "improved",
      metric_key: "decode_tok_s_avg",
      unit: "tok/s",
    },
    {
      after_value: 460,
      before_value: 780,
      delta_pct: -41.0,
      direction: "improved",
      metric_key: "ttft_ms_p50",
      unit: "ms",
    },
  ];
  return {
    auto_rollback_triggered: false,
    baseline_end_ms: 1_765_400_000_000,
    baseline_metrics: makeWindowMetrics({
      decode_tok_s_avg: 38.0,
      ttft_ms_p50: 780,
    }),
    baseline_start_ms: 1_764_800_000_000,
    computer_id: "cmp-mac-1",
    deltas: defaultDeltas,
    eval_start_ms: 1_765_400_000_000,
    eval_target_end_ms: Date.now() + 28 * 3_600_000,
    min_post_turns: 20,
    post_metrics: makeWindowMetrics({
      decode_tok_s_avg: 52.4,
      ttft_ms_p50: 460,
    }),
    post_valid_turns: 20,
    report_id: "rep-1",
    rollback_recommended: false,
    snapshot_id: "snap-1",
    updated_at_ms: 1_765_550_000_000,
    verdict: "improved",
    verification_id: "ver-1",
    ...overrides,
  };
}

export function makeOverview(
  overrides: Partial<LocalHealthOverviewResponse> = {},
): LocalHealthOverviewResponse {
  return {
    active_verification: null,
    computer_id: "cmp-mac-1",
    current_metrics: makeWindowMetrics(),
    daemon_config_gen: 7,
    engine_kind: "llamacpp",
    health_score: 74,
    latest_report: makeReport(),
    online: true,
    policy: makePolicy(),
    recent_reports: [],
    sampling_progress: {
      active_hours: 120,
      min_active_hours: 24,
      min_sample_turns: 20,
      ready: true,
      valid_turns: 148,
      window_days: 7,
    },
    snapshots: [],
    status: "advisory",
    supported: true,
    viewer_is_owner: true,
    writable: true,
    ...overrides,
  };
}

export function makeComputerSummary(
  overrides: Partial<LocalHealthComputerSummary> = {},
): LocalHealthComputerSummary {
  return {
    actionable_finding_count: 2,
    active_report_fingerprint: "fp-rep-1",
    active_report_id: "rep-1",
    computer_id: "cmp-mac-1",
    computer_name: "Mac Studio",
    engine_kind: "llamacpp",
    health_score: 72,
    min_sample_turns: 20,
    online: true,
    rollback_recommended: false,
    sample_turns: 148,
    snoozed_until_ms: null,
    status: "advisory",
    supported: true,
    top_bottleneck_code: "vram_pressure",
    top_rule_id: "R01_OOM_STEPDOWN",
    updated_at_ms: 1_765_500_000_000,
    verification_verdict: null,
    viewer_is_owner: true,
    writable: true,
    ...overrides,
  };
}

export function makeTenantSummary(
  overrides: Partial<TenantLocalHealthSummaryResponse> = {},
): TenantLocalHealthSummaryResponse {
  return {
    actionable_count: 2,
    computers: [makeComputerSummary()],
    highest_severity: "advisory",
    regressed_count: 0,
    ...overrides,
  };
}

export interface MockCheckupHandlers {
  onGetOverview?: () =>
    | Promise<LocalHealthOverviewResponse>
    | LocalHealthOverviewResponse;
  onGetSummary?: () =>
    | Promise<TenantLocalHealthSummaryResponse>
    | TenantLocalHealthSummaryResponse;
  onRun?: (body: unknown) => unknown;
  onApply?: (body: unknown) => unknown;
  onRollback?: (body: unknown) => unknown;
  onDismiss?: (body: unknown) => unknown;
}

export function createMockCheckupClient(
  handlers: MockCheckupHandlers = {},
): TeamHubClient {
  const api = {
    GET: async (path: string) => {
      if (path === "/v0/tenants/{tenantId}/local-health/summary") {
        if (!handlers.onGetSummary) {
          throw new TeamHubError({
            code: "NOT_FOUND",
            message: "Not found",
            status: 404,
          });
        }
        return { data: await handlers.onGetSummary() };
      }
      if (
        path ===
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-health"
      ) {
        if (!handlers.onGetOverview) {
          throw new TeamHubError({
            code: "NOT_FOUND",
            message: "Not found",
            status: 404,
          });
        }
        return { data: await handlers.onGetOverview() };
      }
      return { data: undefined };
    },
    POST: async (path: string, init?: { body?: unknown }) => {
      if (path.endsWith("/local-health/run")) {
        return { data: await handlers.onRun?.(init?.body) };
      }
      if (path.endsWith("/local-health/apply")) {
        return { data: await handlers.onApply?.(init?.body) };
      }
      if (path.endsWith("/local-health/rollback")) {
        return { data: await handlers.onRollback?.(init?.body) };
      }
      if (path.endsWith("/local-health/dismiss")) {
        return {
          data: (await handlers.onDismiss?.(init?.body)) ?? {
            ok: true,
            report_status: "snoozed",
          },
        };
      }
      return { data: undefined };
    },
    PATCH: async () => ({ data: undefined }),
  };

  return {
    api,
    baseUrl: new URL("http://localhost:8080"),
  } as unknown as TeamHubClient;
}
