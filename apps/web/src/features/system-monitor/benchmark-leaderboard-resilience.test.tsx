import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { BenchmarkLeaderboardPanel } from "./benchmark-leaderboard-panel";
import {
  localBenchmarkCancelPath,
  localBenchmarkCurrentPath,
  localBenchmarkLeaderboardPath,
  localBenchmarkRecommendationsPath,
  localBenchmarkRunsPath,
  localBenchmarkSubmissionsPath,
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

  it("blocks same-tick double-clicks across Run Benchmark, Cancel, and Submit to Leaderboard (#1382)", async () => {
    const runtime = createTestTeamHubRuntime();
    let runState: Record<string, unknown> = {
      computer_id: computerId,
      online: true,
      supported: true,
      state: "completed",
      phase: "completed",
      progress_pct: 100,
      run_id: "run-done-1",
      model_id: "qwen3-8b:4bit",
      report: {
        schema_version: "1",
        measured_at: "2026-12-15T10:00:00Z",
        model_id: "qwen3-8b:4bit",
        engine: "omlx",
        quant: "4bit",
        context_window: 32_768,
        slots: 4,
        hardware: {
          hardware_class: "apple_silicon_uma",
          architecture: "uma",
          platform: "darwin",
          arch: "arm64",
          chip_name: "Apple M4 Pro",
          gpu_model: "Apple M4 Pro",
          memory_total_gb: 24,
          theoretical_bw_gb_s: 273,
          hardware_fingerprint: "fp-m4pro-24",
        },
        speed: {
          prefill_tok_s: 420,
          decode_tok_s: 52,
          ttft_ms: 80,
          prompt_tokens: 1024,
          completion_tokens: 512,
          effective_decode_bandwidth_gb_s: 200,
          bandwidth_efficiency_pct: 73,
        },
        efficiency: {
          average_power_w: 22,
          peak_power_w: 28,
          tok_s_per_watt: 2.36,
          power_source: "ioreport",
          power_sample_count: 10,
        },
        endurance: {
          stability_score: 95,
          throughput_retention_pct: 96,
          thermal_throttled: false,
          peak_temp_c: 64,
          windows: [],
        },
        agent_probe: {
          json_schema_compliance_pct: 100,
          tool_call_fidelity_pct: 92,
          long_context_accuracy_pct: 94,
          long_context_degradation_ratio: 0.94,
          short_context_decode_tok_s: 52,
          long_context_decode_tok_s: 49,
          composite_score: 95,
          cases: [],
        },
        bottleneck: {
          kind: "healthy",
          severity: "healthy",
          reason_code: "balanced_headroom",
        },
        badges: ["bandwidth_maximizer"],
      },
      submission_payload: {
        schema_version: "1",
        opt_in: true,
        hardware_fingerprint: "fp-m4pro-24",
        hardware_class: "apple_silicon_uma",
        gpu_model: "Apple M4 Pro",
        memory_total_gb: 24,
        model_id: "qwen3-8b:4bit",
        engine: "omlx",
        quant: "4bit",
        context_window: 32_768,
        slots: 4,
        prefill_tok_s: 420,
        decode_tok_s: 52,
        ttft_ms: 80,
        bandwidth_efficiency_pct: 73,
        tok_s_per_watt: 2.36,
        stability_score: 95,
        agent_composite_score: 95,
      },
    };

    let resolveStart!: (value: unknown) => void;
    let resolveCancel!: (value: unknown) => void;
    let resolveSubmit!: (value: unknown) => void;

    const startSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
    );
    const cancelSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveCancel = resolve;
        }),
    );
    const submitSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve;
        }),
    );

    runtime.server.on("GET", localBenchmarkCurrentPath, () => runState);
    runtime.server.on("GET", localBenchmarkLeaderboardPath, () => ({
      axis: "speed",
      entries: [],
      has_more: false,
      limit: 8,
      offset: 0,
      total: 0,
    }));
    runtime.server.on("GET", localBenchmarkRecommendationsPath, () => ({
      badges: [],
      best_quant: "",
      gpu_model: "Apple M4 Pro",
      hardware_class: "apple_silicon_uma",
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
    runtime.server.on("POST", localBenchmarkRunsPath, startSpy);
    runtime.server.on("POST", localBenchmarkCancelPath, cancelSpy);
    runtime.server.on("POST", localBenchmarkSubmissionsPath, submitSpy);

    renderPanel(runtime);

    // 1. Same-tick double-click on Submit to Leaderboard fires once
    const submitBtn = await screen.findByRole("button", {
      name: /Submit to Leaderboard/u,
    });
    submitBtn.click();
    submitBtn.click();
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(1));
    resolveSubmit({ percentiles: { overall: 88 } });
    expect(await screen.findByText(/Overall p88/u)).toBeVisible();

    // 2. Same-tick double-click on Run Benchmark fires once
    const runBtn = screen.getByRole("button", { name: /Run Benchmark/u });
    runBtn.click();
    runBtn.click();
    await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(1));
    runState = {
      ...runState,
      state: "running",
      phase: "speed",
      progress_pct: 42,
      run_id: "run-active-2",
    };
    resolveStart(runState);

    // 3. Same-tick double-click on Cancel fires once
    const cancelBtn = await screen.findByRole("button", { name: /^Cancel$/u });
    fireEvent.click(cancelBtn);
    fireEvent.click(cancelBtn);
    await waitFor(() => expect(cancelSpy).toHaveBeenCalledTimes(1));
    runState = {
      ...runState,
      state: "cancelled",
      phase: "cancelled",
      progress_pct: 42,
    };
    resolveCancel(runState);
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Run Benchmark/u }),
      ).toBeVisible();
    });
  });

  it("releases Run, Cancel, and Submit in-flight refs when mutation startup throws synchronously", async () => {
    const runtime = createTestTeamHubRuntime();
    const runState: Record<string, unknown> = {
      computer_id: computerId,
      online: true,
      supported: true,
      state: "completed",
      phase: "completed",
      progress_pct: 100,
      run_id: "run-sync-1",
      model_id: "qwen3-8b:4bit",
      report: {
        schema_version: "1",
        measured_at: "2026-12-15T10:00:00Z",
        model_id: "qwen3-8b:4bit",
        engine: "omlx",
        quant: "4bit",
        context_window: 32_768,
        slots: 4,
        hardware: {
          hardware_class: "apple_silicon_uma",
          architecture: "uma",
          platform: "darwin",
          arch: "arm64",
          chip_name: "Apple M4 Pro",
          gpu_model: "Apple M4 Pro",
          memory_total_gb: 24,
          theoretical_bw_gb_s: 273,
          hardware_fingerprint: "fp-m4pro-24",
        },
        speed: {
          prefill_tok_s: 420,
          decode_tok_s: 52,
          ttft_ms: 80,
          prompt_tokens: 1024,
          completion_tokens: 512,
          effective_decode_bandwidth_gb_s: 200,
          bandwidth_efficiency_pct: 73,
        },
        efficiency: {
          average_power_w: 22,
          peak_power_w: 28,
          tok_s_per_watt: 2.36,
          power_source: "ioreport",
          power_sample_count: 10,
        },
        endurance: {
          stability_score: 95,
          throughput_retention_pct: 96,
          thermal_throttled: false,
          peak_temp_c: 64,
          windows: [],
        },
        agent_probe: {
          json_schema_compliance_pct: 100,
          tool_call_fidelity_pct: 92,
          long_context_accuracy_pct: 94,
          long_context_degradation_ratio: 0.94,
          short_context_decode_tok_s: 52,
          long_context_decode_tok_s: 49,
          composite_score: 95,
          cases: [],
        },
        bottleneck: {
          kind: "healthy",
          severity: "healthy",
          reason_code: "balanced_headroom",
        },
        badges: ["bandwidth_maximizer"],
      },
      submission_payload: {
        schema_version: "1",
        opt_in: true,
        hardware_fingerprint: "fp-m4pro-24",
        hardware_class: "apple_silicon_uma",
        gpu_model: "Apple M4 Pro",
        memory_total_gb: 24,
        model_id: "qwen3-8b:4bit",
        engine: "omlx",
        quant: "4bit",
        context_window: 32_768,
        slots: 4,
        prefill_tok_s: 420,
        decode_tok_s: 52,
        ttft_ms: 80,
        bandwidth_efficiency_pct: 73,
        tok_s_per_watt: 2.36,
        stability_score: 95,
        agent_composite_score: 95,
      },
    };
    runtime.server.on("GET", localBenchmarkCurrentPath, () => runState);
    runtime.server.on("GET", localBenchmarkLeaderboardPath, () => ({
      axis: "speed",
      entries: [],
      has_more: false,
      limit: 8,
      offset: 0,
      total: 0,
    }));
    runtime.server.on("GET", localBenchmarkRecommendationsPath, () => ({
      badges: [],
      best_quant: "",
      gpu_model: "Apple M4 Pro",
      hardware_class: "apple_silicon_uma",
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
    runtime.server.on("POST", localBenchmarkRunsPath, () => ({
      ...runState,
      state: "running",
      phase: "speed",
      progress_pct: 20,
    }));
    runtime.server.on("POST", localBenchmarkCancelPath, () => ({
      ...runState,
      state: "cancelled",
      phase: "cancelled",
    }));
    runtime.server.on("POST", localBenchmarkSubmissionsPath, () => ({
      percentiles: { overall: 90 },
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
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

    const buildSpy = vi.spyOn(queryClient.getMutationCache(), "build");

    // 1. Submit to Leaderboard sync throw unlocks immediately.
    const submitBtn = await screen.findByRole("button", {
      name: /Submit to Leaderboard/u,
    });
    buildSpy.mockImplementationOnce(() => {
      throw new Error("sync submit build failure");
    });
    window.addEventListener("error", (e) => e.preventDefault(), { once: true });
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    expect(buildSpy).toHaveBeenCalledTimes(2);
    expect(await screen.findByText(/Overall p90/u)).toBeVisible();

    // 2. Run Benchmark sync throw unlocks immediately.
    buildSpy.mockClear();
    const runBtn = screen.getByRole("button", { name: "Run Benchmark" });
    buildSpy.mockImplementationOnce(() => {
      throw new Error("sync start build failure");
    });
    window.addEventListener("error", (e) => e.preventDefault(), { once: true });
    fireEvent.click(runBtn);
    fireEvent.click(runBtn);
    expect(buildSpy).toHaveBeenCalledTimes(2);

    // 3. Cancel sync throw unlocks immediately.
    const cancelBtn = await screen.findByRole("button", { name: /^Cancel$/u });
    buildSpy.mockClear();
    buildSpy.mockImplementationOnce(() => {
      throw new Error("sync cancel build failure");
    });
    window.addEventListener("error", (e) => e.preventDefault(), { once: true });
    fireEvent.click(cancelBtn);
    fireEvent.click(cancelBtn);
    expect(buildSpy).toHaveBeenCalledTimes(2);
  });
});
