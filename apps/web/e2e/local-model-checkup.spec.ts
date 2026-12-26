import { createServer, type Server } from "node:http";

import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  expect,
  test,
  type Frame,
  type Page,
  type Request,
  type Route,
} from "@playwright/test";

import { createStaticHost } from "../static-host.mjs";
import { blockExternalFonts as blockGoogleFonts } from "./room-document-collaboration-test-support";
import { RoomDocumentE2EHarnessClient as RealStackHarnessClient } from "./room-document-e2e-harness-client";

import {
  buildMetrics,
  installComputerProbes,
  runWithModelErrorObservation,
} from "./local-model-test-support";

type Schemas = components["schemas"];

const GIB = 1024 ** 3;
const STANDALONE_MODE = process.env.PLAYWRIGHT_CHECKUP_STANDALONE === "1";
const FORBIDDEN_SIMPLE_JARGON_RE =
  /(\bKV\s*Cache\b|\bBPW\b|\bn_parallel\b|\bn_ctx\b|\bQ\d_[A-Z0-9_]+\b|\bflash_attn\b|\bUMA\b|\bprefill\b|\bdecode\b|\bTTFT\b|\bOOM\b|\bVRAM\b|\btok\/s\b)/i;
const LEAKED_PLACEHOLDER_RE = /\{[a-zA-Z_][a-zA-Z0-9_]*\}/;

interface CheckupScenarioState {
  appliedFindingIds: Set<string>;
  computerId: string;
  computerName: string;
  daemonConfigGen: number;
  engineKind: Schemas["LocalHealthEngineKind"];
  manualDriftRemaining: boolean;
  phase:
    | "advisory"
    | "applied_collecting"
    | "external_readonly"
    | "regressed"
    | "rolled_back";
  snapshotId: string;
  tenantId: string;
}

function buildFindings(
  state: CheckupScenarioState,
): Schemas["LocalHealthFinding"][] {
  if (state.phase === "external_readonly") {
    return [
      {
        action_kind: "manual_guide",
        applied: false,
        apply_policy: "confirm_required",
        auto_rollback_guard: {
          max_decode_tok_s_drop_pct: 20,
          max_error_rate_delta_pct: 8,
          max_new_oom_stepdowns: 1,
          max_ttft_ms_increase_pct: 35,
          max_user_cancel_rate_delta_pct: 10,
          min_turns: 15,
          window_sec: 172_800,
        },
        benefit_code: "local_health.benefit.reduce_oom_stepdowns",
        benefit_params: { oom_count: 3 },
        bottleneck_code: "oom_stepdown",
        confidence: "high",
        cost_code: "local_health.cost.lower_parallelism_or_context",
        cost_params: { model: "qwen3:14b" },
        dedup_fingerprint: "fp-ollama-r01",
        dismissed: false,
        engine: "ollama",
        estimated_reload_sec: 0,
        evidence_metrics: [
          { key: "oom_stepdown_24h", threshold: 2, unit: "count", value: 3 },
        ],
        evidence_rule_ids: ["R01_OOM_STEPDOWN"],
        external_holders: [],
        finding_id: "finding-ollama-r01",
        impact_category: "stability",
        manual_commands: [
          {
            command:
              "export OLLAMA_NUM_PARALLEL=1 OLLAMA_MAX_LOADED_MODELS=1 OLLAMA_KV_CACHE_TYPE=q8_0",
            engine: "ollama",
            label_code: "local_health.manual.ollama_reduce_parallel_and_ctx",
          },
        ],
        model_id: "qwen3:14b",
        param_diffs: [
          {
            after_value: "1",
            before_value: "2",
            knob_key: "external.ollama.num_parallel",
            layer: "external",
          },
          {
            after_value: "q8_0",
            before_value: "f16",
            knob_key: "external.ollama.kv_cache_type",
            layer: "external",
          },
        ],
        requires_reload: false,
        risk_level: "medium",
        rule_id: "R01_OOM_STEPDOWN",
        severity: "critical",
        sparkline_points: [64, 72, 85, 91, 94, 96],
        sparkline_threshold: 85,
        writable: false,
      },
    ];
  }

  return [
    {
      action_kind: "apply_tuning",
      applied: state.appliedFindingIds.has("finding-r01"),
      apply_policy: "auto_eligible",
      auto_rollback_guard: {
        max_decode_tok_s_drop_pct: 20,
        max_error_rate_delta_pct: 8,
        max_new_oom_stepdowns: 1,
        max_ttft_ms_increase_pct: 35,
        max_user_cancel_rate_delta_pct: 10,
        min_turns: 15,
        window_sec: 172_800,
      },
      benefit_code: "local_health.benefit.reduce_oom_stepdowns",
      benefit_params: { oom_count: 3 },
      bottleneck_code: "oom_stepdown",
      confidence: "high",
      cost_code: "local_health.cost.lower_parallelism_or_context",
      cost_params: { model: "qwen3-14b-q4" },
      dedup_fingerprint: "fp-r01-qwen3",
      dismissed: false,
      engine: "llamacpp",
      estimated_reload_sec: 6,
      evidence_metrics: [
        { key: "oom_stepdown_24h", threshold: 2, unit: "count", value: 3 },
        { key: "ttft_ms_p50", threshold: 1_000, unit: "ms", value: 1_420 },
      ],
      evidence_rule_ids: ["R01_OOM_STEPDOWN"],
      external_holders: [],
      finding_id: "finding-r01",
      impact_category: "stability",
      manual_commands: [],
      model_id: "qwen3-14b-q4",
      param_diffs: [
        {
          after_value: "1",
          before_value: "2",
          knob_key: "daemon.max_concurrency:qwen3-14b-q4",
          layer: "daemon",
          target_id: "qwen3-14b-q4",
          unit: "slots",
        },
        {
          after_value: "reserve=12000,keep=6000",
          before_value: "default",
          knob_key: "daemon.pi_compaction:qwen3-14b-q4",
          layer: "daemon",
          target_id: "qwen3-14b-q4",
        },
      ],
      requires_reload: true,
      risk_level: "low",
      rule_id: "R01_OOM_STEPDOWN",
      severity: "critical",
      sparkline_points: [62, 74, 81, 88, 94, 92, 95],
      sparkline_threshold: 85,
      writable: true,
    },
    {
      action_kind: "apply_tuning",
      applied: state.appliedFindingIds.has("finding-r03"),
      apply_policy: "auto_eligible",
      auto_rollback_guard: {
        max_decode_tok_s_drop_pct: 20,
        max_error_rate_delta_pct: 8,
        max_new_oom_stepdowns: 2,
        max_ttft_ms_increase_pct: 35,
        max_user_cancel_rate_delta_pct: 10,
        min_turns: 15,
        window_sec: 172_800,
      },
      benefit_code: "local_health.benefit.reduce_foreground_queue_wait",
      benefit_params: { queued_ms_p95: 4_250 },
      bottleneck_code: "queue_contention",
      confidence: "high",
      cost_code: "local_health.cost.background_staggered",
      cost_params: { quiet_sec: 60 },
      dedup_fingerprint: "fp-r03-qwen3",
      dismissed: false,
      engine: "llamacpp",
      estimated_reload_sec: 0,
      evidence_metrics: [
        { key: "queued_ms_p95", threshold: 3_000, unit: "ms", value: 4_250 },
      ],
      evidence_rule_ids: ["R03_QUEUE_CONTENTION"],
      external_holders: [],
      finding_id: "finding-r03",
      impact_category: "latency",
      manual_commands: [],
      model_id: "qwen3-14b-q4",
      param_diffs: [
        {
          after_value: "60000",
          before_value: "0",
          knob_key: "daemon.foreground_quiet_ms",
          layer: "daemon",
          unit: "ms",
        },
      ],
      requires_reload: false,
      risk_level: "low",
      rule_id: "R03_QUEUE_CONTENTION",
      severity: "advisory",
      sparkline_points: [900, 1_450, 2_800, 3_600, 4_100, 4_250],
      sparkline_threshold: 3_000,
      writable: true,
    },
  ];
}

function buildSnapshot(
  state: CheckupScenarioState,
): Schemas["LocalHealthTuningSnapshot"] {
  const rolledBack = state.phase === "rolled_back";
  return {
    applied_at_ms: 1_765_400_000_000,
    can_rollback: !rolledBack,
    computer_id: state.computerId,
    created_at_ms: 1_765_400_000_000,
    execution_mode: "user_confirmed",
    finding_ids: [...state.appliedFindingIds],
    idempotency_key: "idem-checkup-e2e-1",
    param_diffs: [
      {
        after_value: "1",
        before_value: "2",
        knob_key: "daemon.max_concurrency:qwen3-14b-q4",
        layer: "daemon",
        target_id: "qwen3-14b-q4",
        unit: "slots",
      },
      {
        after_value: "60000",
        before_value: "0",
        knob_key: "daemon.foreground_quiet_ms",
        layer: "daemon",
        unit: "ms",
      },
    ],
    report_id: "rep-checkup-1",
    ...(rolledBack
      ? {
          rollback_reason: "user_manual",
          rolled_back_at_ms: 1_765_560_000_000,
        }
      : {}),
    snapshot_id: state.snapshotId,
    status: rolledBack ? "rolled_back" : "applied",
  };
}

function buildVerification(
  state: CheckupScenarioState,
): Schemas["LocalHealthVerification"] | null {
  if (state.phase === "advisory" || state.phase === "external_readonly") {
    return null;
  }
  if (state.phase === "applied_collecting") {
    return {
      auto_rollback_triggered: false,
      baseline_end_ms: 1_765_400_000_000,
      baseline_metrics: buildMetrics({
        decode_tok_s_avg: 38.2,
        ttft_ms_p50: 1_420,
      }),
      baseline_start_ms: 1_764_800_000_000,
      computer_id: state.computerId,
      deltas: [],
      eval_start_ms: 1_765_400_300_000,
      eval_target_end_ms: Date.now() + 28 * 3_600_000,
      min_post_turns: 20,
      post_metrics: buildMetrics({
        decode_tok_s_avg: 41.0,
        ttft_ms_p50: 1_120,
        valid_turns: 7,
      }),
      post_valid_turns: 7,
      report_id: "rep-checkup-1",
      rollback_recommended: false,
      snapshot_id: state.snapshotId,
      updated_at_ms: 1_765_420_000_000,
      verdict: "collecting",
      verification_id: "ver-e2e-1",
    };
  }
  const rolledBack = state.phase === "rolled_back";
  return {
    auto_rollback_triggered: false,
    baseline_end_ms: 1_765_400_000_000,
    baseline_metrics: buildMetrics({
      decode_tok_s_avg: 39.4,
      ttft_ms_p50: 1_420,
    }),
    baseline_start_ms: 1_764_800_000_000,
    computer_id: state.computerId,
    deltas: [
      {
        after_value: 23.1,
        before_value: 39.4,
        delta_pct: -41.4,
        direction: "regressed",
        metric_key: "decode_tok_s_avg",
        unit: "tok/s",
      },
      {
        after_value: 2_210,
        before_value: 1_420,
        delta_pct: 55.6,
        direction: "regressed",
        metric_key: "ttft_ms_p50",
        unit: "ms",
      },
    ],
    eval_start_ms: 1_765_400_300_000,
    eval_target_end_ms: 1_765_572_800_000,
    evaluated_at_ms: 1_765_573_000_000,
    min_post_turns: 20,
    post_metrics: buildMetrics({
      decode_tok_s_avg: 23.1,
      ttft_ms_p50: 2_210,
      valid_turns: 22,
    }),
    post_valid_turns: 22,
    report_id: "rep-checkup-1",
    rollback_recommended: !rolledBack,
    snapshot_id: state.snapshotId,
    updated_at_ms: 1_765_573_000_000,
    verdict: rolledBack ? "rolled_back" : "regressed",
    verification_id: "ver-e2e-1",
  };
}

function buildOverview(
  state: CheckupScenarioState,
): Schemas["LocalHealthOverviewResponse"] {
  const findings = buildFindings(state);
  const status: Schemas["LocalHealthStatus"] =
    state.phase === "regressed"
      ? "regressed"
      : state.phase === "applied_collecting" || state.phase === "rolled_back"
        ? "healthy"
        : "critical";
  const writable = state.phase !== "external_readonly";
  const reportStatus: Schemas["LocalHealthReportStatus"] =
    state.phase === "applied_collecting" || state.phase === "regressed"
      ? "applied"
      : "ready";

  const snapshots =
    state.phase === "advisory" || state.phase === "external_readonly"
      ? []
      : [buildSnapshot(state)];

  return {
    active_verification: buildVerification(state),
    computer_id: state.computerId,
    current_metrics: buildMetrics(),
    daemon_config_gen: state.daemonConfigGen,
    engine_kind: state.engineKind,
    health_score:
      state.phase === "regressed"
        ? 48
        : state.phase === "applied_collecting" || state.phase === "rolled_back"
          ? 92
          : 64,
    latest_report: {
      computer_id: state.computerId,
      created_at_ms: 1_765_500_000_000,
      findings,
      hardware_fingerprint: "darwin-arm64-24",
      health_score: 64,
      low_sample_warning: false,
      metrics: buildMetrics(),
      primary_bottleneck_code: "oom_stepdown",
      report_id: "rep-checkup-1",
      sample_turns: 64,
      secondary_findings: [],
      severity: "critical",
      status: reportStatus,
      trigger_mode: "periodic",
      window_end_ms: 1_765_500_000_000,
      window_start_ms: 1_764_895_200_000,
    },
    online: true,
    policy: {
      auto_rollback_enabled: false,
      max_auto_risk_level: "low",
      min_sample_turns: 20,
      mode: "recommend_only",
      periodic_interval_hours: 168,
      updated_at_ms: 1_765_400_000_000,
      verification_hours: 48,
    },
    recent_reports: [],
    sampling_progress: {
      active_hours: 48,
      min_active_hours: 24,
      min_sample_turns: 20,
      ready: true,
      valid_turns: 64,
      window_days: 7,
    },
    snapshots,
    status,
    supported: true,
    viewer_is_owner: true,
    writable,
  };
}

function buildTenantSummary(
  state: CheckupScenarioState,
): Schemas["TenantLocalHealthSummaryResponse"] {
  const ov = buildOverview(state);
  const activeCount = (ov.latest_report?.findings ?? []).filter(
    (f) => !f.applied && !f.dismissed,
  ).length;
  const highestSeverity: Schemas["LocalHealthSummarySeverity"] =
    ov.status === "regressed"
      ? "regressed"
      : ov.status === "critical"
        ? "critical"
        : ov.status === "advisory"
          ? "advisory"
          : "healthy";
  return {
    actionable_count: activeCount,
    computers: [
      {
        actionable_finding_count: activeCount,
        active_report_fingerprint: "fp-r01-qwen3",
        active_report_id: "rep-checkup-1",
        computer_id: state.computerId,
        computer_name: state.computerName,
        engine_kind: state.engineKind,
        health_score: ov.health_score,
        min_sample_turns: 20,
        online: true,
        rollback_recommended: state.phase === "regressed",
        sample_turns: 64,
        status: ov.status,
        supported: true,
        top_bottleneck_code: "oom_stepdown",
        top_rule_id: "R01_OOM_STEPDOWN",
        updated_at_ms: 1_765_550_000_000,
        verification_verdict: ov.active_verification?.verdict ?? null,
        viewer_is_owner: true,
        writable: ov.writable,
      },
    ],
    highest_severity: highestSeverity,
    regressed_count: state.phase === "regressed" ? 1 : 0,
  };
}

function buildLocalModelsView(
  state: CheckupScenarioState,
): Schemas["LocalModelsView"] {
  return {
    available: true,
    computer: {
      computer_id: state.computerId,
      display_name: state.computerName,
      host: {
        arch: "arm64",
        disk_free_bytes: 180 * GIB,
        engine_label: "llama.cpp · Metal",
        gpus: [],
        os_label: "macOS 15",
        platform: "darwin",
        ram_total_bytes: 24 * GIB,
      },
      status: "online",
    },
    models: [
      {
        model: {
          availability: { downloadable: true },
          context_tokens: 32_768,
          description: "Local Qwen3 14B model fixture for health checkup E2E.",
          display_name: "Qwen3 14B",
          download_bytes: 9 * GIB,
          fit: "gpu",
          id: "qwen3-14b-q4",
          memory_bytes: 10 * GIB,
          name: "Qwen3 14B (Q4_K_M)",
          pool: "unified",
          quant: "Q4_K_M",
          recommended: true,
          state: "loaded",
          vision: false,
        },
        used_by: [],
      },
    ],
    observed_at: "2026-12-13T10:00:00.000Z",
    pools: [
      {
        holders: [],
        id: "unified",
        kind: "unified",
        total_bytes: 24 * GIB,
        used_bytes: 16 * GIB,
      },
    ],
    tool_version: "0.83.0",
    viewer_is_owner: true,
  };
}

async function assertViewportHealth(page: Page) {
  const overflow = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(
    overflow.scrollWidth,
    `horizontal overflow detected: scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`,
  ).toBeLessThanOrEqual(overflow.innerWidth);
}

async function installCheckupRoutes(
  page: Page,
  state: CheckupScenarioState,
  requests: { applyBodies: unknown[]; rollbackBodies: unknown[] },
) {
  const { computerId, tenantId } = state;

  await page.route(
    `**/v0/tenants/${tenantId}/local-health/summary`,
    async (route) => {
      await route.fulfill({
        contentType: "application/json",
        json: buildTenantSummary(state),
        status: 200,
      });
    },
  );

  await page.route(
    `**/v0/tenants/${tenantId}/local-computers/${computerId}/local-health`,
    async (route) => {
      await route.fulfill({
        contentType: "application/json",
        json: buildOverview(state),
        status: 200,
      });
    },
  );

  await page.route(
    `**/v0/tenants/${tenantId}/local-computers/${computerId}/local-health/run`,
    async (route) => {
      const ov = buildOverview(state);
      await route.fulfill({
        contentType: "application/json",
        json: { overview: ov, report: ov.latest_report },
        status: 200,
      });
    },
  );

  await page.route(
    `**/v0/tenants/${tenantId}/local-computers/${computerId}/local-health/apply`,
    async (route) => {
      const body = route
        .request()
        .postDataJSON() as Schemas["ApplyLocalHealthTuningRequest"];
      requests.applyBodies.push(body);
      for (const fid of body.finding_ids ?? []) {
        state.appliedFindingIds.add(fid);
      }
      state.daemonConfigGen += 1;
      state.phase = "applied_collecting";
      await route.fulfill({
        contentType: "application/json",
        json: {
          estimated_reload_sec: 6,
          pending_agent_switches: [],
          reload_required: true,
          snapshot: buildSnapshot(state),
          verification: buildVerification(state),
        } satisfies Schemas["ApplyLocalHealthTuningResponse"],
        status: 200,
      });
    },
  );

  await page.route(
    `**/v0/tenants/${tenantId}/local-computers/${computerId}/local-health/rollback`,
    async (route) => {
      const body = route
        .request()
        .postDataJSON() as Schemas["RollbackLocalHealthTuningRequest"];
      requests.rollbackBodies.push(body);
      if (
        state.manualDriftRemaining &&
        !body.force &&
        !body.skip_drifted_keys
      ) {
        await route.fulfill({
          contentType: "application/json",
          json: {
            error: {
              code: "MANUAL_DRIFT_DETECTED",
              drifted_keys: ["daemon.idle_unload_ttl_sec"],
              message:
                "Manual configuration edits were detected after this tuning snapshot was applied.",
              request_id: "req-e2e-drift-1",
              retryable: false,
            },
          } satisfies Schemas["LocalHealthRollbackConflictErrorResponse"],
          status: 409,
        });
        return;
      }
      state.manualDriftRemaining = false;
      state.phase = "rolled_back";
      await route.fulfill({
        contentType: "application/json",
        json: {
          restored_keys: ["daemon.max_concurrency:qwen3-14b-q4"],
          skipped_keys: body.skip_drifted_keys
            ? ["daemon.idle_unload_ttl_sec"]
            : [],
          snapshot: buildSnapshot(state),
        } satisfies Schemas["RollbackLocalHealthTuningResponse"],
        status: 200,
      });
    },
  );

  await page.route(
    `**/v0/tenants/${tenantId}/local-computers/${computerId}/local-health/dismiss`,
    async (route) => {
      await route.fulfill({
        contentType: "application/json",
        json: {
          ok: true,
          report_status: "viewed",
        } satisfies Schemas["DismissLocalHealthFindingResponse"],
        status: 200,
      });
    },
  );

  await page.route(
    `**/v0/tenants/${tenantId}/local-computers/${computerId}/local-models`,
    async (route) => {
      await route.fulfill({
        contentType: "application/json",
        json: buildLocalModelsView(state),
        status: 200,
      });
    },
  );

  await page.route(
    `**/v0/tenants/${tenantId}/local-computers/${computerId}/model-source`,
    async (route) => {
      const mode = state.phase === "external_readonly" ? "byok" : "local";
      const modelSource: Schemas["ModelSourceView"] = {
        computer_id: computerId,
        online: true,
        status: {
          byok:
            mode === "byok"
              ? {
                  base_url: "http://127.0.0.1:11434/v1",
                  configured: true,
                  key_saved: false,
                  model_id: "qwen3:14b",
                  protocol: "openai-chat",
                }
              : {
                  configured: false,
                  key_saved: false,
                },
          mode,
          runtime: "pi",
          runtime_model:
            mode === "byok" ? "qwen3:14b" : "localmodels-lib/qwen3-14b-q4",
        },
        viewer_is_owner: true,
      };
      await route.fulfill({
        contentType: "application/json",
        json: modelSource,
        status: 200,
      });
    },
  );

  const computerApiBase = `**/v0/tenants/${tenantId}/local-computers/${computerId}`;
  await page.route(
    `${computerApiBase}/local-models/download-source`,
    async (route) => {
      await route.fulfill({
        contentType: "application/json",
        json: {
          computer_id: computerId,
          effective_region: "global",
          env_forced: false,
          method: "probe",
          online: true,
          preference: "auto",
          viewer_is_owner: true,
        },
        status: 200,
      });
    },
  );
}

async function startStandaloneStaticServer(): Promise<{
  baseURL: string;
  close: () => Promise<void>;
}> {
  const serve = createStaticHost();
  const server: Server = createServer((req, res) => {
    void serve(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind ephemeral static server port");
  }
  return {
    baseURL: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function installStandaloneBaseTeamHubRoutes(
  page: Page,
  ids: {
    accountId: string;
    actorId: string;
    agentActorId: string;
    computerId: string;
    computerName: string;
    roomId: string;
    tenantId: string;
  },
) {
  const createdAt = "2026-12-01T00:00:00Z";
  const fulfillJson = (route: Route, json: unknown, status = 200) =>
    route.fulfill({ contentType: "application/json", json, status });

  const humanActor = {
    account_id: ids.accountId,
    created_at: createdAt,
    display_name: "Alice",
    handle: "@alice",
    id: ids.actorId,
    kind: "human" as const,
    tenant_id: ids.tenantId,
  };
  const agentActor = {
    created_at: createdAt,
    display_name: "Linger",
    handle: "@linger",
    id: ids.agentActorId,
    kind: "agent" as const,
    tenant_id: ids.tenantId,
  };
  const identity = {
    account: {
      created_at: createdAt,
      email: "alice@example.com",
      id: ids.accountId,
    },
    actors: [humanActor],
  };
  const tenant = {
    created_at: createdAt,
    id: ids.tenantId,
    name: "Personal Space",
  };
  const directRoom = {
    created_at: createdAt,
    description: "Direct collaboration with Linger.",
    direct_peer: {
      display_name: agentActor.display_name,
      handle: agentActor.handle,
      id: agentActor.id,
      kind: agentActor.kind,
    },
    direct_peer_active: true,
    id: ids.roomId,
    kind: "direct" as const,
    latest_room_seq: 1,
    member_preview: [
      {
        display_name: humanActor.display_name,
        handle: humanActor.handle,
        id: humanActor.id,
        kind: humanActor.kind,
      },
      {
        display_name: agentActor.display_name,
        handle: agentActor.handle,
        id: agentActor.id,
        kind: agentActor.kind,
      },
    ],
    name: "Linger",
    read_through_room_seq: 1,
    tenant_id: ids.tenantId,
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-13T00:00:00Z",
  };

  await page.route("**/v0/**", async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    const method = route.request().method();

    if (pathname === "/v0/events") {
      await route.fulfill({
        body: "retry: 60000\n: connected\n\n",
        contentType: "text/event-stream",
        headers: { "cache-control": "no-cache" },
        status: 200,
      });
      return;
    }
    if (pathname === "/v0/session") {
      await fulfillJson(route, {
        account_id: ids.accountId,
        created_at: createdAt,
        expires_at: "2027-01-01T00:00:00Z",
        id: "sess_e2e_1",
        identity,
      });
      return;
    }
    if (pathname === "/v0/me") {
      await fulfillJson(route, identity);
      return;
    }
    if (pathname === "/v0/tenants") {
      await fulfillJson(route, { items: [tenant] });
      return;
    }
    if (pathname === `/v0/tenants/${ids.tenantId}`) {
      await fulfillJson(route, tenant);
      return;
    }
    if (pathname === `/v0/tenants/${ids.tenantId}/actors`) {
      await fulfillJson(route, {
        items: [humanActor, agentActor],
        page: { has_more: false },
      });
      return;
    }
    if (pathname === `/v0/tenants/${ids.tenantId}/another-me`) {
      await fulfillJson(route, {
        agent_actor_id: ids.agentActorId,
        room_id: ids.roomId,
      });
      return;
    }
    if (pathname === `/v0/tenants/${ids.tenantId}/room-activity`) {
      await fulfillJson(route, {
        failed_room_ids: [],
        running_room_ids: [],
      });
      return;
    }
    if (pathname === `/v0/tenants/${ids.tenantId}/inbox/needs-you`) {
      await fulfillJson(route, {
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        generated_at: "2026-12-13T00:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      });
      return;
    }
    if (pathname === `/v0/tenants/${ids.tenantId}/local-computers`) {
      await fulfillJson(route, {
        items: [
          {
            computer_id: ids.computerId,
            display_name: ids.computerName,
            owner: { owner_actor_id: ids.actorId, tenant_id: ids.tenantId },
            runtimes: [
              {
                models: [
                  { id: "localmodels-lib/qwen3-14b-q4", label: "Qwen3 14B" },
                ],
                status: "ready",
                type: "pi",
              },
            ],
            status: "online",
            workspace_grants: [],
          },
        ],
      });
      return;
    }
    if (pathname === `/v0/tenants/${ids.tenantId}/agent-availability`) {
      await fulfillJson(route, {
        items: [
          {
            actor_id: ids.agentActorId,
            availability: {
              active_task_count: 0,
              label: "Online",
              status: "online",
            },
            local_runtime_status: {
              computer_id: ids.computerId,
              computer_name: ids.computerName,
              model: "localmodels-lib/qwen3-14b-q4",
              runtime_type: "pi",
              status: "ready",
            },
          },
        ],
        page: { has_more: false },
      });
      return;
    }
    if (pathname === `/v0/tenants/${ids.tenantId}/agents`) {
      await fulfillJson(route, {
        items: [
          {
            actor: agentActor,
            agent_management_id: "mgmt_e2e_linger",
            agent_type: "anotherme",
            availability: {
              active_task_count: 0,
              label: "Online",
              status: "online",
            },
            configuration_revision: 1,
            created_at: createdAt,
            created_by: {
              display_name: humanActor.display_name,
              handle: humanActor.handle,
              id: humanActor.id,
              kind: humanActor.kind,
            },
            description: "Local AI assistant",
            runtime: {
              model: "localmodels-lib/qwen3-14b-q4",
              placement: {
                computer_id: ids.computerId,
                runtime_type: "pi",
                type: "local",
                workspace_grant_id: "wg_1",
              },
              reasoning_effort: "medium",
            },
            skill_bindings: [],
            updated_at: createdAt,
            visibility_scope: "sponsor",
          },
        ],
        page: { has_more: false },
      });
      return;
    }
    if (pathname === `/v0/tenants/${ids.tenantId}/rooms`) {
      await fulfillJson(route, {
        items: [directRoom],
        page: { has_more: false },
      });
      return;
    }
    if (pathname === `/v0/rooms/${ids.roomId}`) {
      await fulfillJson(route, directRoom);
      return;
    }
    if (pathname === `/v0/rooms/${ids.roomId}/messages`) {
      await fulfillJson(route, {
        items: [],
        page: { has_more: false },
        snapshot_room_seq: 1,
      });
      return;
    }
    if (pathname === `/v0/rooms/${ids.roomId}/events`) {
      await fulfillJson(route, {
        has_more: false,
        items: [],
        latest_room_seq: 1,
      });
      return;
    }
    if (pathname === `/v0/rooms/${ids.roomId}/run-statuses`) {
      await fulfillJson(route, { items: [] });
      return;
    }
    if (pathname === `/v0/rooms/${ids.roomId}/members`) {
      await fulfillJson(route, {
        items: [
          {
            actor: humanActor,
            joined_at: createdAt,
            role: "owner",
            room_id: ids.roomId,
          },
          {
            actor: agentActor,
            joined_at: createdAt,
            role: "member",
            room_id: ids.roomId,
          },
        ],
        page: { has_more: false },
      });
      return;
    }
    if (pathname === "/v0/local/network-activity") {
      await fulfillJson(route, {
        confirm: false,
        events: [],
        pending: [],
      });
      return;
    }
    if (pathname === `/v0/tenants/${ids.tenantId}/sidebar-organization`) {
      await fulfillJson(route, {
        organization: {
          collapsed_sections: {},
          custom_sections: [],
          manual_order: [],
          pinned_order: [],
          sort_mode: "default",
        },
      });
      return;
    }
    if (pathname === `/v0/tenants/${ids.tenantId}/me/proactive-rules`) {
      await fulfillJson(route, {
        clues: [],
        divergences: [],
        mandates: [],
        rules: [],
        version: 1,
      });
      return;
    }
    if (pathname === `/v0/tenants/${ids.tenantId}/voice-media-policy`) {
      await fulfillJson(route, { voice_media_supported: false });
      return;
    }
    if (pathname === `/v0/tenants/${ids.tenantId}/account-profile`) {
      await fulfillJson(route, {
        account_id: ids.accountId,
        display_name: "Alice",
        email: "alice@example.com",
      });
      return;
    }
    if (pathname.endsWith("/context-telemetry")) {
      await fulfillJson(route, {
        items: [],
        room_id: ids.roomId,
      });
      return;
    }
    if (pathname.endsWith("/privacy-router")) {
      await fulfillJson(route, {
        computer_id: ids.computerId,
        online: true,
        pending_decisions: [],
        supported: false,
        viewer_is_owner: true,
      });
      return;
    }
    if (pathname.endsWith("/system-telemetry")) {
      await fulfillJson(route, {
        computer_id: ids.computerId,
        display_name: ids.computerName,
        online: true,
        supported: true,
        viewer_is_owner: true,
      });
      return;
    }
    if (pathname.endsWith("/local-gateway")) {
      await fulfillJson(route, {
        computer_id: ids.computerId,
        online: true,
        supported: false,
        viewer_is_owner: true,
      });
      return;
    }
    if (pathname.endsWith("/local-models/kit-update")) {
      await fulfillJson(route, {
        computer_id: ids.computerId,
        online: true,
        supported: false,
        viewer_is_owner: true,
      });
      return;
    }
    if (pathname.endsWith("/local-models/multimodal-status")) {
      await fulfillJson(route, {
        available: false,
        computer_id: ids.computerId,
        online: true,
      });
      return;
    }
    if (pathname.endsWith("/local-speech") || pathname.endsWith("/local-tts")) {
      await fulfillJson(route, {
        available: false,
        computer: {
          computer_id: ids.computerId,
          display_name: ids.computerName,
          status: "online",
        },
        models: [],
        reason: { code: "NOT_REPORTED" },
        viewer_is_owner: true,
      });
      return;
    }
    if (pathname.endsWith("/system-model-routes")) {
      await fulfillJson(route, { items: [] });
      return;
    }
    if (method === "GET") {
      await fulfillJson(route, { items: [], page: { has_more: false } });
      return;
    }
    await fulfillJson(route, { ok: true });
  });
}

const isLocalHost = (targetUrl: string, baseUrl: string) =>
  /^(127\.0\.0\.1|localhost|\[::1\])$/.test(
    new URL(targetUrl, baseUrl).hostname,
  );

async function navigateAndAwaitEnterprise(
  page: Page,
  tenantId: string,
  targetUrl: string,
  {
    includeStatus = false,
    requirePolicy = false,
    settleObservedRequests,
  }: {
    includeStatus?: boolean;
    requirePolicy?: boolean;
    settleObservedRequests: () => Promise<void>;
  },
  navigate: () => Promise<unknown>,
) {
  await settleObservedRequests();
  const resolvedTarget = new URL(targetUrl, page.url());
  const mainFrame = page.mainFrame();
  const postCommitRequests = new WeakSet<Request>();
  let sawDocNavRequest = false;
  let committed = false;

  const onRequest = (req: Request) => {
    if (req.isNavigationRequest() && req.frame() === mainFrame) {
      sawDocNavRequest = true;
    }
    if (committed) postCommitRequests.add(req);
  };
  const onFrameNavigated = (frame: Frame) => {
    if (frame !== mainFrame || !sawDocNavRequest) return;
    if (frame.url() === resolvedTarget.href) committed = true;
  };

  try {
    page.on("request", onRequest);
    page.on("framenavigated", onFrameNavigated);
    const waitPath = (suffix: "status" | "security-policy") => {
      const responsePromise = page.waitForResponse(
        (response) =>
          postCommitRequests.has(response.request()) &&
          response.request().method() === "GET" &&
          new URL(response.url()).pathname ===
            `/v0/tenants/${tenantId}/enterprise/${suffix}`,
      );
      void responsePromise.catch(() => undefined);
      return responsePromise;
    };
    const waits: Promise<unknown>[] = [];
    if (includeStatus) waits.push(waitPath("status"));
    if (requirePolicy || isLocalHost(targetUrl, page.url())) {
      waits.push(waitPath("security-policy"));
    }
    await navigate();
    await Promise.all(waits);
  } finally {
    page.off("request", onRequest);
    page.off("framenavigated", onFrameNavigated);
  }
}

test.afterEach(async ({ request }) => {
  if (!STANDALONE_MODE) {
    await new RealStackHarnessClient(request).cleanup();
  }
});

test("LH-E2E-01: Local model health checkup end-to-end journey (Simple notice -> Expert diff & apply -> Reload persistence -> 48h regression -> 409 drift rollback -> External BYOK)", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  await blockGoogleFonts(page);

  await runWithModelErrorObservation(
    page,
    { drift: true },
    async ({ addCleanup, settleObservedRequests }) => {
      let baseOrigin = "";
      let accountId = "acct_e2e_alice";
      let tenantId = "tenant_e2e_1";
      let computerId = "cmp_mac_e2e_1";
      let computerName = "Mac Studio";
      let directRoomPath = `/t/${tenantId}/rooms/room_direct_e2e_1/chat`;

      if (STANDALONE_MODE) {
        const standaloneServer = await startStandaloneStaticServer();
        addCleanup("standaloneServer.close", () => standaloneServer.close());
        baseOrigin = standaloneServer.baseURL;
        await installStandaloneBaseTeamHubRoutes(page, {
          accountId,
          actorId: "actor_e2e_alice",
          agentActorId: "actor_e2e_linger",
          computerId,
          computerName,
          roomId: "room_direct_e2e_1",
          tenantId,
        });
      } else {
        const harness = new RealStackHarnessClient(request);
        const fixture = await harness.resetAnsweredRoom();
        tenantId = fixture.tenant_id;
        await harness.connectOwnerComputer();
        await installComputerProbes(page, tenantId);
        await page.goto("/login");
        await page.getByLabel("Email").fill("alice@example.com");
        await page
          .getByLabel("Password", { exact: true })
          .fill("teamhub-dev-alice");
        const initialPolicy = isLocalHost(page.url(), page.url())
          ? page.waitForResponse(
              (response) =>
                response.request().method() === "GET" &&
                new URL(response.url()).pathname ===
                  `/v0/tenants/${tenantId}/enterprise/security-policy`,
            )
          : undefined;
        initialPolicy?.catch(() => undefined);
        await page.getByRole("button", { name: "Log in", exact: true }).click();
        await expect(page).toHaveURL(/\/t\/[^/]+\//);
        await initialPolicy;

        // An outstanding decision intentionally suppresses the ambient notice.
        const inbox = `/v0/tenants/${tenantId}/inbox/needs-you`;
        const pending = await page.request.get(inbox);
        expect(pending.ok()).toBe(true);
        for (const decision of (await pending.json()).decisions) {
          const itemId = decision.decision_id;
          const response = await page.request.post(inbox + "/snooze", {
            data: {
              item_kind: "decision",
              item_id: itemId,
              snoozed_until: new Date(Date.now() + 3600_000).toISOString(),
            },
          });
          expect(response.ok()).toBe(true);
          addCleanup(`unsnooze:${itemId}`, async () => {
            const unsnoozeResponse = await page.request.post(
              `/v0/tenants/${tenantId}/inbox/needs-you/unsnooze`,
              {
                data: { item_kind: "decision", item_id: itemId },
              },
            );
            expect(unsnoozeResponse.ok()).toBe(true);
          });
        }
        expect(
          (await (await page.request.get(inbox)).json()).counts.needs_you,
        ).toBe(0);

        const meResp = await page.request.get("/v0/me");
        const meBody = (await meResp.json()) as {
          account?: { id?: string };
        };
        accountId = meBody.account?.id ?? accountId;

        const compResp = await page.request.get(
          `/v0/tenants/${tenantId}/local-computers`,
        );
        const compBody = (await compResp.json()) as {
          items?: Array<{ computer_id: string; display_name: string }>;
        };
        if (compBody.items?.[0]) {
          computerId = compBody.items[0].computer_id;
          computerName = compBody.items[0].display_name;
        }
        directRoomPath = `/t/${tenantId}/rooms/${fixture.room_id}/chat`;
      }

      const state: CheckupScenarioState = {
        appliedFindingIds: new Set(),
        computerId,
        computerName,
        daemonConfigGen: 4,
        engineKind: "llamacpp",
        manualDriftRemaining: true,
        phase: "advisory",
        snapshotId: "snap-e2e-1",
        tenantId,
      };
      const requests: { applyBodies: unknown[]; rollbackBodies: unknown[] } = {
        applyBodies: [],
        rollbackBodies: [],
      };
      await installCheckupRoutes(page, state, requests);

      const modeStorageKey = `linger.interface.v1:${encodeURIComponent(accountId)}`;
      const url = (path: string) => `${baseOrigin}${path}`;

      await test.step("1. Simple Mode idle notice triggers in chat and opens zero-jargon modal in place", async () => {
        await page.addInitScript(
          ({ key, path }) => {
            if (location.pathname !== path) return;
            localStorage.setItem("linger.language", "en");
            localStorage.setItem("linger.theme", "light");
            localStorage.setItem(
              key,
              JSON.stringify({
                actions: {},
                days: [],
                explored: true,
                mode: "simple",
                quiet: true,
              }),
            );
          },
          { key: modeStorageKey, path: directRoomPath },
        );
        await navigateAndAwaitEnterprise(
          page,
          tenantId,
          url(directRoomPath),
          { requirePolicy: true, settleObservedRequests },
          () => page.goto(url(directRoomPath)),
        );

        if (!STANDALONE_MODE) {
          await expect(
            page.getByRole("article").filter({ hasText: "Ready for checkup" }),
          ).toBeVisible();
        }
        const notice = page.getByTestId("simple-mode-checkup-notice");
        await expect(notice).toBeVisible({ timeout: 8_000 });
        await assertViewportHealth(page);

        await page.getByTestId("simple-notice-review-button").click();
        const simpleView = page.getByTestId("checkup-simple-view");
        await expect(simpleView).toBeVisible();
        expect(page.url()).toContain(directRoomPath);

        const simpleText = (await simpleView.textContent()) ?? "";
        expect(simpleText).not.toMatch(FORBIDDEN_SIMPLE_JARGON_RE);
        expect(simpleText).not.toMatch(LEAKED_PLACEHOLDER_RE);

        await page.getByTestId("simple-view-technical-toggle").click();
        await expect(page.getByTestId("checkup-expert-view")).toBeVisible();
      });

      await test.step("2. Expert Mode Settings > Models: inspect findings, apply tuning, and verify reload persistence", async () => {
        await page.evaluate(
          ({ key }) => {
            localStorage.setItem(
              key,
              JSON.stringify({
                actions: {},
                days: [],
                explored: true,
                mode: "expert",
                quiet: true,
              }),
            );
          },
          { key: modeStorageKey },
        );
        const modelsPath = `/t/${tenantId}/settings/models?computer=${encodeURIComponent(computerId)}&tab=local`;
        await navigateAndAwaitEnterprise(
          page,
          tenantId,
          url(modelsPath),
          { includeStatus: true, settleObservedRequests },
          () => page.goto(url(modelsPath)),
        );

        const strip = page.getByTestId("local-model-checkup-strip");
        await expect(strip).toBeVisible();
        await assertViewportHealth(page);

        await page.getByTestId("strip-open-checkup-button").click();
        const expertView = page.getByTestId("checkup-expert-view");
        await expect(expertView).toBeVisible();
        await expect(page.getByTestId("expert-findings-list")).toBeVisible();
        await expect(page.getByTestId("expert-sticky-apply-bar")).toBeVisible();

        const expertText = (await expertView.textContent()) ?? "";
        expect(expertText).not.toMatch(LEAKED_PLACEHOLDER_RE);

        await page.getByTestId("expert-apply-selected-button").click();
        await expect
          .poll(() => requests.applyBodies.length, { timeout: 5_000 })
          .toBe(1);
        await expect(
          page.getByTestId("checkup-verification-ledger"),
        ).toBeVisible();

        // Reload page and confirm snapshot + 48h collecting verification persist.
        await navigateAndAwaitEnterprise(
          page,
          tenantId,
          page.url(),
          { includeStatus: true, settleObservedRequests },
          async () => {
            await page.reload();
            await expect(
              page.getByTestId("local-model-checkup-strip"),
            ).toBeVisible();
          },
        );
        await navigateAndAwaitEnterprise(
          page,
          tenantId,
          url(`${modelsPath}&checkup=open`),
          { includeStatus: true, settleObservedRequests },
          () => page.goto(url(`${modelsPath}&checkup=open`)),
        );
        await expect(
          page.getByTestId("checkup-verification-ledger"),
        ).toBeVisible();
        await expect(
          page.getByTestId("verification-rollback-button"),
        ).toBeVisible();
      });

      await test.step("3. Simulated 48h regression -> one-click rollback hits 409 MANUAL_DRIFT_DETECTED -> resolve via skip_drifted_keys", async () => {
        state.phase = "regressed";
        await navigateAndAwaitEnterprise(
          page,
          tenantId,
          page.url(),
          { includeStatus: true, settleObservedRequests },
          () => page.reload(),
        );

        const strip = page.getByTestId("local-model-checkup-strip");
        await expect(strip).toBeVisible();
        await expect(page.getByTestId("strip-rollback-button")).toBeVisible();

        await page.getByTestId("verification-rollback-button").click();
        // Confirm initial rollback confirmation dialog.
        const confirmRollbackBtn = page
          .getByRole("dialog")
          .last()
          .getByRole("button", { name: /roll back|restore/i })
          .last();
        // First rollback returns 409 MANUAL_DRIFT_DETECTED -> drift resolution dialog appears.

        await confirmRollbackBtn.click();

        const driftKeysList = page.getByTestId("manual-drift-keys-list");
        await expect(driftKeysList).toBeVisible();

        await expect(driftKeysList).toContainText("daemon.idle_unload_ttl_sec");

        await page.getByTestId("rollback-skip-drifted-button").click();
        await expect
          .poll(() => requests.rollbackBodies.length, { timeout: 5_000 })
          .toBe(2);
        expect(
          (requests.rollbackBodies[1] as { skip_drifted_keys?: boolean })
            .skip_drifted_keys,
        ).toBe(true);
      });

      await test.step("4. External BYOK read-only engine (Ollama) shows copyable command and zero Apply CTA", async () => {
        state.phase = "external_readonly";
        state.engineKind = "ollama";
        const ollamaModelsUrl = url(
          `/t/${tenantId}/settings/models?computer=${encodeURIComponent(computerId)}&tab=local`,
        );
        await navigateAndAwaitEnterprise(
          page,
          tenantId,
          ollamaModelsUrl,
          { includeStatus: true, settleObservedRequests },
          () => page.goto(ollamaModelsUrl),
        );

        const strip = page.getByTestId("local-model-checkup-strip");
        await expect(strip).toBeVisible();
        await expect(
          strip.locator('[data-checkup-state="external_readonly"]'),
        ).toBeVisible();
        await strip.getByRole("button", { name: /view report|open/i }).click();
        await expect(page.getByTestId("checkup-expert-view")).toBeVisible();
        await expect(page.getByTestId("checkup-expert-view")).toContainText(
          "OLLAMA_NUM_PARALLEL=1",
        );
        await expect(
          page.getByTestId("expert-apply-selected-button"),
        ).toHaveCount(0);
        await assertViewportHealth(page);
      });
    },
  );
});
