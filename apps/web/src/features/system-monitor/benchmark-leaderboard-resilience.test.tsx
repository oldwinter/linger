import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { BenchmarkLeaderboardPanel } from "./benchmark-leaderboard-panel";
import {
  localBenchmarkCurrentPath,
  localBenchmarkLeaderboardPath,
  localBenchmarkRecommendationsPath,
  type SystemTelemetryHardware,
  type SystemTelemetryInference,
} from "./system-monitor-queries";

const GiB = 1024 ** 3;
const tenantId = "tenant-resilience";
const computerId = "computer-mac-24";

afterEach(cleanup);

function makeHardware(): SystemTelemetryHardware {
  return {
    ane_cores: 16,
    arch: "arm64",
    architecture: "uma",
    bandwidth: {
      effective_decode_gb_s: 180,
      source: "estimated",
      theoretical_gb_s: 273,
      utilization_pct: 66,
    },
    chip_name: "Apple M4 Pro",
    cpu: {
      clusters: [],
      load_avg: [1.0, 1.0, 1.0],
      load_pct: 20,
      total_cores: 14,
    },
    disk: {
      free_bytes: 200 * GiB,
      model_cache_bytes: 16 * GiB,
      total_bytes: 512 * GiB,
    },
    gpu: { util_pct: 40 },
    gpu_core_count: 20,
    gpu_name: "Apple M4 Pro",
    hostname: "mac-studio.local",
    memory: {
      active_apps_bytes: 2 * GiB,
      compressed_bytes: 0,
      compute_buffer_bytes: 1 * GiB,
      free_headroom_bytes: 10 * GiB,
      kv_cache_bytes: 1 * GiB,
      memory_pressure: "normal",
      model_weights_bytes: 6 * GiB,
      os_wired_bytes: 3 * GiB,
      recommended_working_set_bytes: 18 * GiB,
      swap_io_mb_s: 0,
      swap_total_bytes: 0,
      swap_used_bytes: 0,
      system_ram_available_bytes: 10 * GiB,
      system_ram_total_bytes: 24 * GiB,
      system_ram_used_bytes: 14 * GiB,
      total_bytes: 24 * GiB,
      used_bytes: 14 * GiB,
    },
    os_label: "macOS 26",
    platform: "darwin",
    power: {},
    thermal: {
      cpu_speed_limit_pct: 100,
      state: "nominal",
      throttling: false,
    },
  };
}

function makeInference(): SystemTelemetryInference {
  return {
    active_requests_count: 0,
    active_slots: 0,
    bandwidth_efficiency_pct: 70,
    bottleneck: {
      kind: "healthy",
      reason_code: "balanced_headroom",
      severity: "healthy",
    },
    decode_tok_s: 50,
    kv_cache_tokens_capacity: 32_768,
    kv_cache_tokens_used: 0,
    kv_cache_used_pct: 10,
    loaded_models: [
      {
        active_slots: 0,
        context_window: 32_768,
        engine: "omlx",
        id: "qwen3-8b:4bit",
        name: "Qwen3 8B",
        quant: "4bit",
        slots: 4,
        status: "idle",
        vram_bytes: 5.5 * GiB,
      },
    ],
    prefill_tok_s: 400,
    prefix_cache_hit_rate_pct: 80,
    queued_requests_count: 0,
    requests: [],
    slots: [],
    total_slots: 4,
    total_tokens_session: 1000,
    ttft_live_ms: 80,
    ttft_p50_ms: 75,
  };
}

function renderPanel(runtime: ReturnType<typeof createTestTeamHubRuntime>) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <BenchmarkLeaderboardPanel
          client={runtime.client}
          computerId={computerId}
          hardware={makeHardware()}
          inference={makeInference()}
          tenantId={tenantId}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("BenchmarkLeaderboardPanel chaos resilience (#967)", () => {
  it("renders safely when Go returns null leaderboard.entries and null report axis objects", async () => {
    const runtime = createTestTeamHubRuntime();

    runtime.server.on("GET", localBenchmarkCurrentPath, () => ({
      computer_id: computerId,
      model_id: "qwen3-8b:4bit",
      online: true,
      phase: "completed",
      progress_pct: 100,
      report: {
        agent_probe: null,
        badges: null,
        bottleneck: null,
        context_window: 32_768,
        efficiency: null,
        endurance: null,
        engine: "omlx",
        hardware: null,
        measured_at: "2026-12-12T09:53:00Z",
        model_id: "qwen3-8b:4bit",
        quant: "4bit",
        schema_version: "1",
        slots: 4,
        speed: null,
      },
      run_id: "run-null-axes",
      state: "completed",
      supported: true,
    }));

    runtime.server.on("GET", localBenchmarkLeaderboardPath, () => ({
      axis: "speed",
      entries: null,
      has_more: false,
      limit: 8,
      offset: 0,
      total: 0,
    }));

    runtime.server.on("GET", localBenchmarkRecommendationsPath, () => ({
      badges: null,
      best_quant: "",
      gpu_model: "Apple M4 Pro",
      hardware_class: "apple_silicon_uma",
      match_scope: "none",
      median_decode_tok_s: 0,
      median_prefill_tok_s: 0,
      memory_gb: 24,
      p90_decode_tok_s: 0,
      recommended_context_window: 0,
      recommended_engine: "",
      recommended_kv_quant: "",
      recommended_slots: 0,
      sample_count: 0,
    }));

    const { container } = renderPanel(runtime);

    await waitFor(() => {
      expect(
        container.querySelector("[data-benchmark-scorecard]"),
      ).toBeVisible();
    });
    expect(
      await screen.findByText("No anonymized benchmark submissions yet."),
    ).toBeVisible();

    // Verify 390px narrow-viewport overflow protections.
    const panel = container.querySelector("[data-benchmark-panel]");
    expect(panel).toHaveClass("min-w-0", "overflow-hidden");
    const axisGroup = container.querySelector(
      '[data-leaderboard-axis="speed"]',
    )?.parentElement;
    expect(axisGroup).toHaveClass("flex-wrap", "max-w-full");
  });

  it("renders readable fallback labels for unknown badge enums and skips empty badges", async () => {
    const runtime = createTestTeamHubRuntime();

    runtime.server.on("GET", localBenchmarkCurrentPath, () => ({
      computer_id: computerId,
      model_id: "qwen3-8b:4bit",
      online: true,
      phase: "completed",
      progress_pct: 100,
      report: {
        agent_probe: {
          cases: [],
          composite_score: 90,
          json_schema_compliance_pct: 95,
          long_context_accuracy_pct: 88,
          long_context_decode_tok_s: 45,
          long_context_degradation_ratio: 0.9,
          short_context_decode_tok_s: 50,
          tool_call_fidelity_pct: 92,
        },
        badges: ["bandwidth_maximizer", "context_titan", "", null],
        bottleneck: {
          kind: "healthy",
          reason_code: "balanced_headroom",
          severity: "healthy",
        },
        context_window: 32_768,
        efficiency: {
          average_power_w: 20,
          peak_power_w: 25,
          power_sample_count: 10,
          power_source: "ioreport",
          tok_s_per_watt: 2.5,
        },
        endurance: {
          peak_temp_c: 62,
          stability_score: 94,
          thermal_throttled: false,
          throughput_retention_pct: 95,
          windows: [],
        },
        engine: "omlx",
        hardware: {
          arch: "arm64",
          architecture: "uma",
          chip_name: "Apple M4 Pro",
          gpu_model: "Apple M4 Pro",
          hardware_class: "apple_silicon_uma",
          hardware_fingerprint: "fp-1",
          memory_total_gb: 24,
          platform: "darwin",
          theoretical_bw_gb_s: 273,
        },
        measured_at: "2026-12-12T09:53:00Z",
        model_id: "qwen3-8b:4bit",
        quant: "4bit",
        schema_version: "1",
        slots: 4,
        speed: {
          bandwidth_efficiency_pct: 78,
          completion_tokens: 512,
          decode_tok_s: 52.8,
          effective_decode_bandwidth_gb_s: 210,
          prefill_tok_s: 440,
          prompt_tokens: 1024,
          ttft_ms: 72,
        },
      },
      run_id: "run-unknown-badge",
      state: "completed",
      supported: true,
    }));

    runtime.server.on("GET", localBenchmarkLeaderboardPath, () => ({
      axis: "speed",
      entries: [
        {
          axis_score: 52.8,
          rank: 1,
          submission: {
            badges: ["silent_whisper", "", null],
            context_window: 32_768,
            created_at: "2026-12-12T09:55:00Z",
            decode_tok_s: 52.8,
            engine: "omlx",
            gpu_model: "Apple M4 Pro",
            hardware_class: "apple_silicon_uma",
            id: "sub-unknown-badge",
            memory_total_gb: 24,
            model_id: "qwen3-8b:4bit",
            quant: "4bit",
            slots: 4,
            tok_s_per_watt: 2.5,
          },
        },
      ],
      has_more: false,
      limit: 8,
      offset: 0,
      total: 1,
    }));

    runtime.server.on("GET", localBenchmarkRecommendationsPath, () => ({
      badges: [],
      best_quant: "4bit",
      gpu_model: "Apple M4 Pro",
      hardware_class: "apple_silicon_uma",
      match_scope: "exact",
      median_decode_tok_s: 51,
      median_prefill_tok_s: 400,
      memory_gb: 24,
      p90_decode_tok_s: 55,
      recommended_context_window: 32_768,
      recommended_engine: "omlx",
      recommended_kv_quant: "q8_0",
      recommended_slots: 4,
      sample_count: 3,
    }));

    const { container } = renderPanel(runtime);

    await waitFor(() => {
      expect(screen.getByText("Bandwidth Maximizer")).toBeVisible();
    });
    expect(screen.getByText("context titan")).toBeVisible();
    expect(await screen.findByText("silent whisper")).toBeVisible();

    // No empty badge capsules should ever be rendered.
    const renderedBadges = container.querySelectorAll(".town-badge");
    for (const badge of renderedBadges) {
      expect(badge.textContent?.trim().length).toBeGreaterThan(0);
    }
  });

  it("renders fallback_heuristic hardware recommendations and localized slot counts instead of 4s (#1199)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", localBenchmarkLeaderboardPath, () => ({
      axis: "speed",
      entries: [
        {
          axis_score: 48.2,
          rank: 1,
          submission: {
            badges: [],
            context_window: 32_768,
            created_at: "2026-12-12T09:55:00Z",
            decode_tok_s: 48.2,
            engine: "omlx",
            gpu_model: "Apple M4 Pro",
            hardware_class: "apple_silicon_uma",
            id: "sub-slots-label",
            memory_total_gb: 24,
            model_id: "qwen3-8b:4bit",
            quant: "Q4_K_M",
            slots: 4,
            tok_s_per_watt: 2.3,
          },
        },
      ],
      has_more: false,
      limit: 8,
      offset: 0,
      total: 1,
    }));

    runtime.server.on("GET", localBenchmarkRecommendationsPath, () => ({
      badges: [],
      best_quant: "Q4_K_M",
      gpu_model: "Apple M4 Pro",
      hardware_class: "apple_silicon_uma",
      match_scope: "fallback_heuristic",
      median_decode_tok_s: 0,
      median_prefill_tok_s: 0,
      memory_gb: 24,
      p90_decode_tok_s: 0,
      recommended_context_window: 32_768,
      recommended_engine: "omlx",
      recommended_kv_quant: "q8_0",
      recommended_slots: 4,
      sample_count: 0,
    }));

    renderPanel(runtime);

    expect(
      await screen.findByText("Heuristic estimate from hardware specs"),
    ).toBeVisible();
    expect(screen.getByText("Q4_K_M · 4 slots")).toBeVisible();
    expect(screen.queryByText("Q4_K_M · 4s")).not.toBeInTheDocument();
  });
});
