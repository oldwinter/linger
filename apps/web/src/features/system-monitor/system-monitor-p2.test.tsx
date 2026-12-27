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
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { BenchmarkLeaderboardPanel } from "./benchmark-leaderboard-panel";
import { IncidentTimelineStrip } from "./incident-timeline-strip";
import { MagpieCockpit } from "./magpie-cockpit";
import { ModelPerfComparisonPanel } from "./model-perf-comparison-panel";
import {
  localBenchmarkCancelPath,
  localBenchmarkCurrentPath,
  localBenchmarkLeaderboardPath,
  localBenchmarkRecommendationsPath,
  localBenchmarkRunsPath,
  localBenchmarkSubmissionsPath,
  mergeTelemetryViewDelta,
  systemTelemetryPerfRollupPath,
  type LocalBenchmarkReport,
  type LocalBenchmarkRunStatus,
  type SystemTelemetryEvent,
  type SystemTelemetryHistorySample,
  type SystemTelemetrySnapshot,
  type SystemTelemetryView,
} from "./system-monitor-queries";

const GiB = 1024 ** 3;
const tenantId = "tenant-northstar";
const computerId = "computer-mac-24";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

function makeHistory(count = 4): SystemTelemetryHistorySample[] {
  return Array.from({ length: count }, (_, idx) => ({
    timestamp_ms: 1_700_000_000_000 + idx * 2_000,
    decode_tok_s: 42 + idx * 2.5,
    prefill_tok_s: 300 + idx * 12,
    ttft_ms: 110 - idx * 5,
    memory_used_pct: 64 + idx * 2,
    swap_used_bytes: idx * 128 * 1024 * 1024,
    gpu_util_pct: 60 + idx * 4,
    system_power_w: 22.5 + idx * 0.8,
    gpu_temp_c: 54 + idx,
    active_slots: idx % 2 === 0 ? 1 : 2,
  }));
}

function makeIncidentEvents(): SystemTelemetryEvent[] {
  return [
    {
      id: "ev-1",
      timestamp_ms: 1_700_000_001_000,
      kind: "soft_yield",
      severity: "info",
      model_id: "qwen3-8b:4bit",
      subsystem: "multimodal/arbiter",
      summary: "Soft-yielded idle LLM before image generation.",
    },
    {
      id: "ev-2",
      timestamp_ms: 1_700_000_002_000,
      kind: "thermal_throttle",
      severity: "warn",
      subsystem: "telemetry/collector",
      summary: "CPU speed limit dropped to 82% under sustained load.",
    },
    {
      id: "ev-3",
      timestamp_ms: 1_700_000_003_000,
      kind: "oom_stepdown",
      severity: "error",
      model_id: "qwen3-14b-q4",
      subsystem: "localmodels",
      summary: "Stepped down context after OOM retry.",
    },
    {
      id: "ev-4",
      timestamp_ms: 1_700_000_004_000,
      kind: "device_fallback",
      severity: "warn",
      subsystem: "speech",
      summary: "ASR fell back from CUDA to CPU.",
    },
    {
      id: "ev-5",
      timestamp_ms: 1_700_000_005_000,
      kind: "airlock_hot_skip",
      severity: "info",
      model_id: "qwen3-8b:4bit",
      subsystem: "airlock",
      summary: "Skipped local privacy classifier while hot LLM occupied GPU.",
    },
  ];
}

function makeSnapshot(
  overrides?: Partial<SystemTelemetrySnapshot>,
): SystemTelemetrySnapshot {
  return {
    observed_at: "2026-12-12T10:00:00Z",
    sample_interval_ms: 2000,
    hardware: {
      architecture: "uma",
      platform: "darwin",
      arch: "arm64",
      hostname: "mac-studio.local",
      chip_name: "Apple M4 Pro",
      os_label: "macOS 26",
      gpu_name: "Apple M4 Pro",
      gpu_core_count: 20,
      ane_cores: 16,
      memory: {
        total_bytes: 24 * GiB,
        used_bytes: 14 * GiB,
        recommended_working_set_bytes: 18 * GiB,
        model_weights_bytes: 6 * GiB,
        kv_cache_bytes: 1.5 * GiB,
        compute_buffer_bytes: 0.5 * GiB,
        os_wired_bytes: 3 * GiB,
        active_apps_bytes: 2 * GiB,
        compressed_bytes: 1 * GiB,
        free_headroom_bytes: 10 * GiB,
        system_ram_total_bytes: 24 * GiB,
        system_ram_used_bytes: 14 * GiB,
        system_ram_available_bytes: 10 * GiB,
        memory_pressure: "normal",
        swap_used_bytes: 0,
        swap_total_bytes: 0,
        swap_io_mb_s: 0,
      },
      bandwidth: {
        effective_decode_gb_s: 196,
        theoretical_gb_s: 273,
        utilization_pct: 72,
        source: "estimated",
      },
      disk: {
        total_bytes: 512 * GiB,
        free_bytes: 190 * GiB,
        model_cache_bytes: 18 * GiB,
      },
      cpu: {
        total_cores: 14,
        load_pct: 28,
        load_avg: [1.4, 1.2, 1.0],
        clusters: [],
      },
      gpu: {
        util_pct: 68,
      },
      power: {
        package_w: 24.6,
        gpu_w: 18.2,
      },
      thermal: {
        state: "nominal",
        throttling: false,
        gpu_temp_c: 56,
        cpu_speed_limit_pct: 100,
      },
    },
    inference: {
      ttft_live_ms: 82,
      ttft_p50_ms: 78,
      ttft_p95_ms: 120,
      prefill_tok_s: 420,
      decode_tok_s: 49.5,
      theoretical_decode_ceiling_tok_s: 64.0,
      bandwidth_efficiency_pct: 77,
      active_requests_count: 1,
      queued_requests_count: 0,
      active_slots: 1,
      total_slots: 4,
      kv_cache_used_pct: 22,
      kv_cache_tokens_used: 8_192,
      kv_cache_tokens_capacity: 32_768,
      prefix_cache_hit_rate_pct: 84,
      total_tokens_session: 21_400,
      loaded_models: [
        {
          id: "qwen3-8b:4bit",
          name: "Qwen3 8B",
          engine: "omlx",
          quant: "4bit",
          vram_bytes: 5.5 * GiB,
          context_window: 32_768,
          slots: 4,
          active_slots: 1,
          status: "decoding",
          avg_generation_tps: 51.2,
          avg_prefill_tps: 430,
        },
      ],
      slots: [],
      requests: [],
      bottleneck: {
        kind: "healthy",
        severity: "healthy",
        reason_code: "balanced_headroom",
      },
    },
    history: makeHistory(5),
    history_delta: false,
    events: makeIncidentEvents(),
    events_delta: false,
    ...overrides,
  };
}

function makeCompletedReport(): LocalBenchmarkReport {
  return {
    schema_version: "1",
    measured_at: "2026-12-12T09:53:00Z",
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
      prefill_tok_s: 445.5,
      decode_tok_s: 52.8,
      ttft_ms: 74,
      prompt_tokens: 1024,
      completion_tokens: 512,
      effective_decode_bandwidth_gb_s: 212,
      bandwidth_efficiency_pct: 78,
    },
    efficiency: {
      average_power_w: 21.4,
      peak_power_w: 28.0,
      tok_s_per_watt: 2.47,
      power_source: "ioreport",
      power_sample_count: 18,
    },
    endurance: {
      stability_score: 95.5,
      throughput_retention_pct: 96,
      thermal_throttled: false,
      peak_temp_c: 64,
      windows: [],
    },
    agent_probe: {
      json_schema_compliance_pct: 100,
      tool_call_fidelity_pct: 92,
      long_context_accuracy_pct: 95,
      long_context_degradation_ratio: 0.94,
      short_context_decode_tok_s: 53.1,
      long_context_decode_tok_s: 49.9,
      composite_score: 95.6,
      cases: [],
    },
    bottleneck: {
      kind: "healthy",
      severity: "healthy",
      reason_code: "balanced_headroom",
    },
    badges: ["bandwidth_maximizer", "thermal_ironman", "tool_precision_ace"],
  };
}

function renderWithQuery(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  ui: React.ReactElement,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>{ui}</TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("System Monitor Phase P2 features", () => {
  it("mergeTelemetryViewDelta accumulates SSE history and event deltas without losing prior samples", () => {
    const baseHistory = makeHistory(3);
    const baseEvents = makeIncidentEvents().slice(0, 2);

    const initial: SystemTelemetryView = {
      computer_id: computerId,
      display_name: "Mac Studio",
      online: true,
      supported: true,
      viewer_is_owner: true,
      telemetry: makeSnapshot({
        history: baseHistory,
        history_delta: false,
        events: baseEvents,
        events_delta: false,
      }),
    };

    const nextSample: SystemTelemetryHistorySample = {
      timestamp_ms: baseHistory[2]!.timestamp_ms + 2_000,
      decode_tok_s: 55.4,
      prefill_tok_s: 360,
      ttft_ms: 84,
      memory_used_pct: 70,
      swap_used_bytes: 0,
      gpu_util_pct: 74,
      system_power_w: 25.1,
      gpu_temp_c: 58,
      active_slots: 2,
    };
    const nextEvent: SystemTelemetryEvent = {
      id: "ev-new",
      timestamp_ms: 1_700_000_009_000,
      kind: "omlx_stall",
      severity: "error",
      subsystem: "telemetry/collector",
      summary: "oMLX queue stalled for 12s.",
    };

    const deltaFrame: SystemTelemetryView = {
      ...initial,
      telemetry: makeSnapshot({
        history: [nextSample],
        history_delta: true,
        events: [nextEvent],
        events_delta: true,
      }),
    };

    const merged = mergeTelemetryViewDelta(initial, deltaFrame);
    expect(merged.telemetry?.history).toHaveLength(4);
    expect(merged.telemetry?.history?.[3]?.decode_tok_s).toBe(55.4);
    expect(merged.telemetry?.history_delta).toBe(false);
    expect(merged.telemetry?.events).toHaveLength(3);
    expect(merged.telemetry?.events?.map((e) => e.id)).toEqual([
      "ev-1",
      "ev-2",
      "ev-new",
    ]);
  });

  it("renders all 5 inline 80x22 SVG sparklines under the MagpieCockpit Odometer Ribbon", () => {
    const snap = makeSnapshot();
    const { container } = render(<MagpieCockpit snapshot={snap} />);

    const ids = [
      "sparkline-decode",
      "sparkline-ttft",
      "sparkline-slots",
      "sparkline-bandwidth",
      "sparkline-power-thermal",
    ];
    for (const id of ids) {
      const svg = screen.getByTestId(id);
      expect(svg).toBeVisible();
      expect(svg).toHaveAttribute("width", "80");
      expect(svg).toHaveAttribute("height", "22");
      expect(svg.querySelector("[data-sparkline-primary]")).not.toBeNull();
    }

    // Power & Thermal readout on tile 5
    expect(screen.getAllByText(/24.6 W/u).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/56°C/u).length).toBeGreaterThanOrEqual(1);
    // Incident timeline strip mounted inside MagpieCockpit
    expect(container.querySelector("[data-incident-timeline]")).toBeVisible();
  });

  it("IncidentTimelineStrip supports collapse/expand, severity alert counts, and category filter pills", () => {
    const events = makeIncidentEvents();
    const { container } = render(<IncidentTimelineStrip events={events} />);

    // Auto-expanded because warn/error events exist (3 alerts: thermal_throttle, oom_stepdown, device_fallback).
    expect(
      container.querySelector('[data-incident-alert-count="3"]'),
    ).toBeVisible();
    expect(
      container.querySelectorAll("[data-incident-event-kind]"),
    ).toHaveLength(5);

    // Filter to Thermal & Stall -> only thermal_throttle remains
    fireEvent.click(
      container.querySelector('[data-timeline-filter="thermal"]')!,
    );
    expect(
      container.querySelectorAll("[data-incident-event-kind]"),
    ).toHaveLength(1);
    expect(screen.getByText("Thermal Throttle")).toBeVisible();

    // Filter to Fallbacks & Airlock -> device_fallback + airlock_hot_skip
    fireEvent.click(
      container.querySelector('[data-timeline-filter="fallbacks"]')!,
    );
    expect(
      container.querySelectorAll("[data-incident-event-kind]"),
    ).toHaveLength(2);

    // Filter to Warnings & Errors -> 3 alerts
    fireEvent.click(
      container.querySelector('[data-timeline-filter="alerts"]')!,
    );
    expect(
      container.querySelectorAll("[data-incident-event-kind]"),
    ).toHaveLength(3);

    // Collapse hides the event list
    fireEvent.click(
      container.querySelector("[data-incident-timeline-toggle]")!,
    );
    expect(
      container.querySelectorAll("[data-incident-event-kind]"),
    ).toHaveLength(0);
  });

  it("IncidentTimelineStrip formats same-day, prior-day, prior-year, and invalid timestamps in en and zh-CN (#2171)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T08:30:00.000Z"));
    const OriginalDateTimeFormat = Intl.DateTimeFormat;
    const dtfSpy = vi
      .spyOn(Intl, "DateTimeFormat")
      .mockImplementation(function MockDateTimeFormat(locales, options) {
        return new OriginalDateTimeFormat(locales, {
          timeZone: "Asia/Shanghai",
          ...options,
        });
      });
    try {
      const events: SystemTelemetryEvent[] = [
        {
          id: "ev-same",
          timestamp_ms: Date.parse("2026-12-26T06:15:09.000Z"),
          kind: "soft_yield",
          severity: "info",
          subsystem: "arbiter",
          summary: "Same-day event",
        },
        {
          id: "ev-prior-day",
          timestamp_ms: Date.parse("2026-12-20T06:15:09.000Z"),
          kind: "thermal_throttle",
          severity: "warn",
          subsystem: "telemetry",
          summary: "Prior-day event",
        },
        {
          id: "ev-prior-year",
          timestamp_ms: Date.parse("2025-11-15T06:15:09.000Z"),
          kind: "oom_stepdown",
          severity: "error",
          subsystem: "localmodels",
          summary: "Prior-year event",
        },
        {
          id: "ev-invalid",
          timestamp_ms: 0,
          kind: "device_fallback",
          severity: "warn",
          subsystem: "speech",
          summary: "Zero timestamp event",
        },
      ];

      const { container, rerender } = render(
        <IncidentTimelineStrip defaultExpanded events={events} />,
      );

      const getTimes = () =>
        Array.from(container.querySelectorAll("ol time")).map(
          (el) => el.textContent?.trim() ?? "",
        );

      expect(getTimes()).toEqual([
        "14:15:09",
        "Dec 20, 14:15:09",
        "Nov 15, 2025, 14:15:09",
        "\u2014",
      ]);

      await setLanguage("zh-CN");
      rerender(<IncidentTimelineStrip defaultExpanded events={events} />);

      expect(getTimes()).toEqual([
        "14:15:09",
        "12\u670820\u65e5 14:15:09",
        "2025\u5e7411\u670815\u65e5 14:15:09",
        "\u2014",
      ]);
    } finally {
      vi.useRealTimers();
      dtfSpy.mockRestore();
    }
  });

  it("ModelPerfComparisonPanel renders grouped Prefill vs Decode bars, BW ceiling badge, and 7d/30d window switch", async () => {
    const runtime = createTestTeamHubRuntime();
    const requestedWindows: string[] = [];

    runtime.server.on("GET", systemTelemetryPerfRollupPath, ({ query }) => {
      const win = (query.get("window") ?? "7d") as "7d" | "30d";
      requestedWindows.push(win);
      return {
        computer_id: computerId,
        online: true,
        supported: true,
        window: win,
        models: [
          {
            model_id: "qwen3-8b:4bit",
            engine: "omlx",
            request_count: win === "30d" ? 210 : 48,
            prompt_tokens: 180_000,
            completion_tokens: 42_000,
            cached_tokens: 144_000,
            decode_tok_s_avg: 51.4,
            decode_tok_s_p50: 52.0,
            decode_tok_s_p95: 58.2,
            prefill_tok_s_avg: 412.0,
            prefill_tok_s_p50: 425.0,
            prefill_tok_s_p95: 480.0,
            ttft_ms_p50: 82,
            ttft_ms_p95: 138,
            error_count: 1,
            eviction_count: 2,
          },
        ],
      };
    });

    const snap = makeSnapshot();
    const { container } = renderWithQuery(
      runtime,
      <ModelPerfComparisonPanel
        client={runtime.client}
        computerId={computerId}
        hardware={snap.hardware}
        inference={snap.inference}
        tenantId={tenantId}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/48 reqs/u)).toBeVisible();
    });

    expect(container.querySelector("[data-perf-bw-ceiling]")).toHaveTextContent(
      /273 GB\/s/u,
    );
    expect(screen.getByText(/Cache 80%/u)).toBeVisible();
    expect(screen.getByText(/2 evictions/u)).toBeVisible();
    expect(screen.getByText(/1 errors/u)).toBeVisible();

    // Switch window to 30d and verify updated rollup fetch
    fireEvent.click(container.querySelector('[data-perf-window="30d"]')!);
    await waitFor(() => {
      expect(screen.getByText(/210 reqs/u)).toBeVisible();
    });
    expect(requestedWindows).toEqual(["7d", "30d"]);
  });

  it("BenchmarkLeaderboardPanel runs, cancels, renders 4-axis scorecard + badges, submits opt-in result, and filters leaderboard", async () => {
    const runtime = createTestTeamHubRuntime();
    const report = makeCompletedReport();
    let currentRun: LocalBenchmarkRunStatus = {
      computer_id: computerId,
      online: true,
      supported: true,
      state: "completed",
      phase: "completed",
      progress_pct: 100,
      run_id: "run-100",
      model_id: "qwen3-8b:4bit",
      report,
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
        prefill_tok_s: 445.5,
        decode_tok_s: 52.8,
        ttft_ms: 74,
        bandwidth_efficiency_pct: 78,
        tok_s_per_watt: 2.47,
        stability_score: 95.5,
        agent_composite_score: 95.6,
      },
    };

    const leaderboardAxes: string[] = [];

    runtime.server.on("GET", localBenchmarkCurrentPath, () => currentRun);
    runtime.server.on("POST", localBenchmarkRunsPath, () => {
      currentRun = {
        ...currentRun,
        state: "running",
        phase: "speed",
        progress_pct: 32,
      };
      return currentRun;
    });
    runtime.server.on("POST", localBenchmarkCancelPath, () => {
      currentRun = {
        ...currentRun,
        state: "cancelled",
        phase: "cancelled",
        progress_pct: 32,
      };
      return currentRun;
    });
    runtime.server.on("POST", localBenchmarkSubmissionsPath, () => ({
      accepted: true,
      id: "sub-1",
      percentiles: {
        speed: 88,
        efficiency: 92,
        endurance: 94,
        agent: 91,
        overall: 91,
      },
    }));
    runtime.server.on("GET", localBenchmarkLeaderboardPath, ({ query }) => {
      const axis = query.get("axis") ?? "speed";
      leaderboardAxes.push(axis);
      return {
        axis,
        total: 12,
        limit: 8,
        offset: 0,
        has_more: false,
        entries: [
          {
            rank: 1,
            axis_score: axis === "efficiency" ? 2.47 : 52.8,
            submission: {
              id: "sub-leader-1",
              hardware_class: "apple_silicon_uma",
              gpu_model: "Apple M4 Pro",
              memory_total_gb: 24,
              model_id: "qwen3-8b:4bit",
              engine: "omlx",
              quant: "4bit",
              slots: 4,
              context_window: 32_768,
              decode_tok_s: 52.8,
              tok_s_per_watt: 2.47,
              badges: ["bandwidth_maximizer"],
              created_at: "2026-12-12T09:55:00Z",
            },
          },
        ],
      };
    });
    runtime.server.on("GET", localBenchmarkRecommendationsPath, () => ({
      gpu_model: "Apple M4 Pro",
      hardware_class: "apple_silicon_uma",
      memory_gb: 24,
      match_scope: "exact",
      sample_count: 14,
      median_decode_tok_s: 51.2,
      median_prefill_tok_s: 420,
      p90_decode_tok_s: 56.4,
      best_quant: "4bit",
      recommended_engine: "omlx",
      recommended_slots: 4,
      recommended_context_window: 32_768,
      recommended_kv_quant: "q8_0",
      badges: ["bandwidth_maximizer"],
    }));

    const snap = makeSnapshot();
    const { container } = renderWithQuery(
      runtime,
      <BenchmarkLeaderboardPanel
        client={runtime.client}
        computerId={computerId}
        hardware={snap.hardware}
        inference={snap.inference}
        tenantId={tenantId}
      />,
    );

    // 4-Axis Scorecard & Earned Badges
    await waitFor(() => {
      expect(
        container.querySelector("[data-benchmark-scorecard]"),
      ).toBeVisible();
    });
    expect(
      container.querySelector('[data-benchmark-badge="bandwidth_maximizer"]'),
    ).toHaveTextContent("Bandwidth Maximizer");
    expect(
      container.querySelector('[data-benchmark-badge="thermal_ironman"]'),
    ).toHaveTextContent("Thermal Ironman");
    expect(
      container.querySelector('[data-benchmark-badge="tool_precision_ace"]'),
    ).toHaveTextContent("Tool Precision Ace");
    expect(screen.getByText("2.47")).toBeVisible();
    expect(screen.getAllByText("96%").length).toBeGreaterThanOrEqual(1);

    // Peer recommendations & leaderboard rendered
    await waitFor(() => {
      expect(screen.getByText(/14 peer runs/u)).toBeVisible();
    });

    // Submit anonymized report to leaderboard
    fireEvent.click(
      screen.getByRole("button", { name: /Submit to Leaderboard/u }),
    );
    await waitFor(() => {
      expect(screen.getByText(/Overall p91/u)).toBeVisible();
    });

    // Switch leaderboard axis to Efficiency
    fireEvent.click(
      container.querySelector('[data-leaderboard-axis="efficiency"]')!,
    );
    await waitFor(() => {
      expect(leaderboardAxes).toContain("efficiency");
    });

    // Trigger Run Benchmark -> enters live running progress -> Cancel returns cancelled state
    fireEvent.click(screen.getByRole("button", { name: /Run Benchmark/u }));
    await waitFor(() => {
      expect(
        container.querySelector("[data-benchmark-progress]"),
      ).toBeVisible();
    });
    expect(screen.getByText("32%")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/u }));
    await waitFor(() => {
      expect(
        container.querySelector("[data-benchmark-progress]"),
      ).not.toBeInTheDocument();
    });
  });

  it("BenchmarkLeaderboardPanel disables Run Benchmark when memory pressure is critical", () => {
    const runtime = createTestTeamHubRuntime();
    const snap = makeSnapshot();
    snap.hardware.memory.memory_pressure = "critical";

    renderWithQuery(
      runtime,
      <BenchmarkLeaderboardPanel
        client={runtime.client}
        computerId={computerId}
        hardware={snap.hardware}
        inference={snap.inference}
        tenantId={tenantId}
      />,
    );

    expect(screen.getByText(/memory pressure is critical/iu)).toBeVisible();
    expect(
      screen.getByRole("button", { name: /Run Benchmark/u }),
    ).toBeDisabled();
  });

  it("ModelPerfComparisonPanel separates cloud/proxy fallback rows from local bandwidth ceiling comparisons and localizes badges (#1460)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", systemTelemetryPerfRollupPath, () => ({
      computer_id: computerId,
      online: true,
      supported: true,
      window: "7d",
      models: [
        {
          model_id: "gemini-4-neon",
          engine: "local",
          request_count: 14,
          prompt_tokens: 120_000,
          completion_tokens: 18_000,
          cached_tokens: 60_000,
          decode_tok_s_avg: 106.0,
          decode_tok_s_p50: 106.0,
          decode_tok_s_p95: 130.0,
          prefill_tok_s_avg: 16_627.0,
          prefill_tok_s_p50: 16_627.0,
          prefill_tok_s_p95: 19_000.0,
          ttft_ms_p50: 420,
          ttft_ms_p95: 800,
          error_count: 0,
          eviction_count: 0,
        },
        {
          model_id: "gpt-6.3-astra",
          engine: "local",
          request_count: 9,
          prompt_tokens: 80_000,
          completion_tokens: 12_000,
          cached_tokens: 20_000,
          decode_tok_s_avg: 88.0,
          decode_tok_s_p50: 88.0,
          decode_tok_s_p95: 104.0,
          prefill_tok_s_avg: 8_400.0,
          prefill_tok_s_p50: 8_400.0,
          prefill_tok_s_p95: 9_600.0,
          ttft_ms_p50: 510,
          ttft_ms_p95: 900,
          error_count: 0,
          eviction_count: 0,
        },
      ],
    }));

    const snap = makeSnapshot();
    snap.inference.loaded_models = [];
    const { container } = renderWithQuery(
      runtime,
      <ModelPerfComparisonPanel
        client={runtime.client}
        computerId={computerId}
        hardware={snap.hardware}
        inference={snap.inference}
        tenantId={tenantId}
      />,
    );

    expect(await screen.findByText(/Cloud \/ Proxy Observed/u)).toBeVisible();
    expect(container.querySelector("[data-perf-local-empty]")).toBeVisible();

    const proxySection = container.querySelector("[data-perf-proxy-section]")!;
    expect(proxySection).toBeTruthy();
    expect(
      proxySection.querySelectorAll("[data-perf-ceiling-marker]"),
    ).toHaveLength(0);
    const badges = Array.from(
      proxySection.querySelectorAll("[data-perf-engine-badge]"),
    ).map((el) => el.textContent);
    expect(badges).toEqual(["Cloud / Proxy", "Cloud / Proxy"]);
    expect(badges).not.toContain("local");
  });
});
