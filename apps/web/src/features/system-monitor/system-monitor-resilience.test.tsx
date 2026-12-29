import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { InferenceLedgerPanel } from "./inference-ledger-panel";
import { MagpieCockpit } from "./magpie-cockpit";
import { MemoryPoolPanel } from "./memory-pool-panel";
import { ModelPerfComparisonPanel } from "./model-perf-comparison-panel";
import { SiliconInspectorPanel } from "./silicon-inspector-panel";
import {
  mergeTelemetryViewDelta,
  normalizeSystemTelemetrySnapshot,
  normalizeSystemTelemetryView,
  systemTelemetryPerfRollupPath,
  type SystemTelemetryInference,
  type SystemTelemetrySnapshot,
  type SystemTelemetryView,
} from "./system-monitor-queries";

const GiB = 1024 ** 3;

function makeInference(
  overrides: Partial<SystemTelemetryInference> = {},
): SystemTelemetryInference {
  return {
    active_requests_count: 0,
    active_slots: 0,
    bandwidth_efficiency_pct: 50,
    bottleneck: {
      kind: "idle",
      reason_code: "idle",
      severity: "healthy",
    },
    decode_tok_s: 42,
    kv_cache_tokens_capacity: 32_768,
    kv_cache_tokens_used: 0,
    kv_cache_used_pct: 20,
    loaded_models: [],
    prefill_tok_s: 120,
    prefix_cache_hit_rate_pct: 80,
    queued_requests_count: 0,
    requests: [],
    slots: [],
    total_slots: 0,
    total_tokens_session: 0,
    ttft_live_ms: 80,
    ttft_p50_ms: 75,
    ...overrides,
  };
}

function makeSnapshot(
  inference: SystemTelemetryInference,
  bottleneckKind: string,
): SystemTelemetrySnapshot {
  return {
    hardware: {
      ane_cores: 16,
      arch: "arm64",
      architecture: "uma",
      bandwidth: {
        effective_decode_gb_s: 100,
        source: "estimated",
        theoretical_gb_s: 150,
        utilization_pct: 66,
      },
      chip_name: "Apple M6",
      cpu: {
        clusters: [],
        load_avg: [1, 1, 1],
        load_pct: 20,
        total_cores: 12,
      },
      disk: {
        free_bytes: 100 * GiB,
        model_cache_bytes: 10 * GiB,
        total_bytes: 500 * GiB,
      },
      gpu: {
        alloc_system_bytes: 6 * GiB,
        in_use_system_bytes: 5 * GiB,
        renderer_pct: 40,
        tiler_pct: 10,
        util_pct: 45,
      },
      gpu_core_count: 12,
      gpu_name: "Apple M6",
      hostname: "mac-mini.local",
      memory: {
        active_apps_bytes: 4 * GiB,
        compressed_bytes: 0,
        compute_buffer_bytes: 1 * GiB,
        free_headroom_bytes: 10 * GiB,
        kv_cache_bytes: 1 * GiB,
        memory_pressure: "normal",
        model_weights_bytes: 5 * GiB,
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
      os_label: "macOS",
      platform: "darwin",
      power: {},
      thermal: {
        cpu_speed_limit_pct: 100,
        state: "nominal",
        throttling: false,
      },
    },
    inference: {
      ...inference,
      bottleneck: {
        kind: bottleneckKind as never,
        reason_code: "pcie_bound",
        severity: "warning",
      },
    },
    observed_at: "2026-12-08T00:00:00Z",
    sample_interval_ms: 1000,
  };
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

describe("system-monitor chaos resilience (#593)", () => {
  it("renders InferenceLedgerPanel safely when slots, requests, and loaded_models are null", () => {
    render(
      <InferenceLedgerPanel
        inference={makeInference({
          loaded_models: null as never,
          requests: null as never,
          slots: null as never,
          total_slots: 2,
        })}
      />,
    );

    expect(screen.getByText(/Slot 0/i)).toBeVisible();
  });

  it("falls back safely for unknown request stage and unknown bottleneck kind", () => {
    const inference = makeInference({
      requests: [
        {
          cached_prompt_tokens: 10,
          client: "web-chat",
          context_used_pct: 12,
          decode_ms: 20,
          decoded_tokens: 15,
          gateway_ms: 5,
          id: "req-unknown-stage",
          live_decode_tok_s: 30,
          model_id: "qwen3-8b",
          model_name: "Qwen3 8B",
          prefill_ms: 15,
          prompt_processed: 50,
          prompt_tokens: 50,
          slot_id: 0,
          stage: "evicting" as never,
          started_at_ms: 1_700_000_000_000,
          ttft_ms: 20,
        },
      ],
    });

    render(<MagpieCockpit snapshot={makeSnapshot(inference, "pcie_bound")} />);

    expect(screen.getByText("evicting")).toBeVisible();
    expect(screen.getByText("pcie_bound")).toBeVisible();
  });

  it("renders SiliconInspectorPanel safely in verbose mode when cpu clusters, load_avg, and loaded_models are null (#1196)", () => {
    const snapshot = makeSnapshot(
      makeInference({
        loaded_models: null as never,
      }),
      "idle",
    );
    const hardwareWithNullClusters = {
      ...snapshot.hardware,
      cpu: {
        ...snapshot.hardware.cpu,
        clusters: null as never,
        load_avg: null as never,
      },
    };

    render(
      <SiliconInspectorPanel
        hardware={hardwareWithNullClusters}
        inference={snapshot.inference}
        verbose
      />,
    );

    expect(screen.getByText(/Apple M6/i)).toBeVisible();
    expect(
      screen.getByText(/No local models are currently loaded/i),
    ).toBeVisible();
  });

  it("localizes snake_case memory_bandwidth bottleneck alias in English and zh-CN", async () => {
    const inference = makeInference();
    const { rerender } = render(
      <MagpieCockpit snapshot={makeSnapshot(inference, "memory_bandwidth")} />,
    );
    expect(screen.getByText("Memory BW Bound")).toBeVisible();
    expect(screen.queryByText("memory_bandwidth")).toBeNull();

    await setLanguage("zh-CN");
    rerender(
      <MagpieCockpit snapshot={makeSnapshot(inference, "memory_bandwidth")} />,
    );
    expect(
      screen.getByText(zhCN.systemMonitor.bottleneckMemoryBwBound),
    ).toBeVisible();
    expect(screen.queryByText("memory_bandwidth")).toBeNull();
  });

  it("survives null hardware sub-objects (power, thermal, gpu, disk, bandwidth) without crashing (#3035)", () => {
    const base = makeSnapshot(makeInference(), "healthy");
    const nullSubObjectsSnapshot = {
      ...base,
      hardware: {
        ...base.hardware,
        bandwidth: null,
        disk: null,
        gpu: null,
        power: null,
        thermal: null,
      },
    } as unknown as SystemTelemetrySnapshot;

    // 1. Direct component rendering (bypassing query boundary) must not throw.
    const { container } = render(
      <MagpieCockpit snapshot={nullSubObjectsSnapshot} />,
    );
    expect(container.querySelector('[data-cockpit="magpie"]')).not.toBeNull();
    expect(screen.getByText("Unavailable on this host")).toBeVisible();
    expect(screen.getByText("Unavailable (rootless)")).toBeVisible();
    expect(screen.getByText("Passive / Unavailable")).toBeVisible();
    expect(container.textContent).not.toContain("NaN");
    expect(container.textContent).not.toContain("undefined");
    cleanup();

    // 2. Verbose SiliconInspectorPanel renders sensor fallbacks safely.
    render(
      <SiliconInspectorPanel
        hardware={nullSubObjectsSnapshot.hardware}
        inference={nullSubObjectsSnapshot.inference}
        verbose
      />,
    );
    expect(screen.getByText(/Apple M6/i)).toBeVisible();
    expect(screen.getAllByText("Unavailable").length).toBeGreaterThanOrEqual(4);
    cleanup();

    // 3. ModelPerfComparisonPanel survives null hardware.bandwidth safely.
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", systemTelemetryPerfRollupPath, () => ({
      computer_id: "comp-1",
      models: [],
      online: true,
      supported: true,
      window: "7d",
    }));
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={qc}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ModelPerfComparisonPanel
            client={runtime.client}
            computerId="comp-1"
            hardware={nullSubObjectsSnapshot.hardware}
            inference={nullSubObjectsSnapshot.inference}
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByText("Model Throughput & Rollup")).toBeVisible();
    cleanup();

    // 4. Query/SSE boundary normalizer + delta synthesis handles null sub-objects cleanly.
    const rawView: SystemTelemetryView = {
      computer_id: "comp-1",
      display_name: "Mac Studio",
      online: true,
      supported: true,
      telemetry: nullSubObjectsSnapshot,
      viewer_is_owner: true,
    };
    const merged = mergeTelemetryViewDelta(null, rawView);
    expect(merged.telemetry?.hardware.power.package_w).toBeNull();
    expect(merged.telemetry?.hardware.thermal.gpu_temp_c).toBeNull();
    expect(merged.telemetry?.hardware.gpu.util_pct).toBeNull();
    expect(merged.telemetry?.hardware.disk.free_bytes).toBeNull();
    expect(merged.telemetry?.hardware.bandwidth.source).toBe("unavailable");
    expect(merged.telemetry?.history).toHaveLength(1);
    expect(merged.telemetry?.history?.[0]?.system_power_w).toBeNull();
    expect(merged.telemetry?.history?.[0]?.gpu_temp_c).toBeNull();
  });

  it("survives empty hardware: {} with all nested keys omitted (#3035)", () => {
    const emptyHardwareSnap = {
      hardware: {},
      inference: makeInference(),
      observed_at: "2026-12-28T00:00:00Z",
    } as unknown as SystemTelemetrySnapshot;

    const { container } = render(
      <MagpieCockpit snapshot={emptyHardwareSnap} />,
    );
    expect(container.querySelector('[data-cockpit="magpie"]')).not.toBeNull();
    expect(container.textContent).toContain("\u2014");
    expect(container.textContent).not.toContain("NaN");
    expect(container.textContent).not.toContain("undefined");
    cleanup();

    const normalized = normalizeSystemTelemetrySnapshot(emptyHardwareSnap);
    const { container: normContainer } = render(
      <MagpieCockpit snapshot={normalized} />,
    );
    expect(
      normContainer.querySelector('[data-cockpit="magpie"]'),
    ).not.toBeNull();
    expect(normContainer.textContent).toContain("\u2014");
    expect(normContainer.textContent).not.toContain("NaN");
  });

  it("survives hardware: null and partial warmup snapshots with NaN fields (#3035)", () => {
    const warmupSnapshot = {
      events: null,
      hardware: null,
      history: [{ decode_tok_s: Number.NaN, ttft_ms: Number.NaN }],
      inference: {
        active_requests_count: Number.NaN,
        active_slots: Number.NaN,
        bottleneck: null,
        decode_tok_s: Number.NaN,
        loaded_models: null,
        prefill_tok_s: Number.NaN,
        requests: null,
        slots: null,
        total_slots: Number.NaN,
        total_tokens_session: Number.NaN,
      },
      observed_at: "2026-12-28T00:00:00Z",
    } as unknown as SystemTelemetrySnapshot;

    // Direct render with raw warmup payload
    const { container } = render(<MagpieCockpit snapshot={warmupSnapshot} />);
    expect(container.querySelector('[data-cockpit="magpie"]')).not.toBeNull();
    expect(container.textContent).toContain("\u2014");
    expect(container.textContent).not.toContain("NaN");
    expect(container.textContent).not.toContain("undefined");
    cleanup();

    // Direct MemoryPoolPanel with null hardware and null inference
    const { container: memContainer } = render(
      <MemoryPoolPanel hardware={null} inference={null} />,
    );
    expect(memContainer.textContent).toContain("\u2014");
    expect(memContainer.textContent).not.toContain("NaN");
    cleanup();

    // Normalized boundary view preserves valid fallback structure
    const normalizedView = normalizeSystemTelemetryView({
      computer_id: "comp-warmup",
      display_name: "Warming Mac",
      online: true,
      supported: true,
      telemetry: warmupSnapshot,
      viewer_is_owner: true,
    });
    expect(normalizedView.telemetry?.hardware.architecture).toBe("host");
    expect(normalizedView.telemetry?.inference.bottleneck.kind).toBe("idle");
    const { container: normContainer } = render(
      <MagpieCockpit snapshot={normalizedView.telemetry!} />,
    );
    expect(normContainer.textContent).not.toContain("NaN");
  });

  it("preserves full Apple Silicon telemetry metrics without regression after normalization (#3035)", () => {
    const base = makeSnapshot(
      makeInference({
        active_requests_count: 2,
        active_slots: 2,
        bandwidth_efficiency_pct: 78,
        decode_tok_s: 54.6,
        kv_cache_used_pct: 35,
        prefill_tok_s: 420.5,
        total_slots: 4,
        total_tokens_session: 12_345,
        ttft_live_ms: 88,
        ttft_p50_ms: 81,
        ttft_p95_ms: 124,
      }),
      "healthy",
    );
    const appleSilicon: SystemTelemetrySnapshot = {
      ...base,
      hardware: {
        ...base.hardware,
        chip_name: "Apple M4 Pro",
        os_label: "macOS 26.0",
        power: {
          ane_w: 1.4,
          cpu_w: 8.2,
          gpu_w: 16.5,
          limit_w: 60,
          package_w: 26.1,
        },
        thermal: {
          cpu_speed_limit_pct: 100,
          fan_max_rpm: 4800,
          fan_pct: 32,
          fan_rpm: 1500,
          gpu_temp_c: 58,
          soc_temp_c: 56,
          state: "nominal",
          throttle_temp_c: 100,
          throttling: false,
        },
      },
    };

    const normalizedView = normalizeSystemTelemetryView({
      computer_id: "comp-m4",
      display_name: "Mac Studio M4 Pro",
      online: true,
      supported: true,
      telemetry: appleSilicon,
      viewer_is_owner: true,
    });

    const { container } = render(
      <MagpieCockpit snapshot={normalizedView.telemetry!} />,
    );
    expect(screen.getByText("Unified Memory Pool")).toBeVisible();
    expect(screen.getByText("54.6")).toBeVisible();
    expect(screen.getByText("12,345")).toBeVisible();
    expect(screen.getByText("26.1 / 60 W")).toBeVisible();
    expect(screen.getByText("58\u00b0C / 100\u00b0C")).toBeVisible();
    expect(screen.getByText(/GPU 16\.5W/i)).toBeVisible();
    expect(screen.getByText(/1,500 \/ 4,800 RPM/i)).toBeVisible();
    expect(
      container.querySelector("[data-working-set-marker]"),
    ).toBeInTheDocument();
    expect(
      container.querySelector("[data-bandwidth-estimated]"),
    ).toHaveTextContent("est.");
  });

  it("coerces malformed nested objects and NaN values across normalized and direct telemetry renders", () => {
    const malformedPayloads: readonly unknown[] = [
      { inference: { loaded_models: [{ id: "a", name: {} }] } },
      {
        inference: {
          loaded_models: [
            {
              id: "a",
              engine: "omlx",
              memory_guard_mode: {},
              memory_pressure_level: {},
            },
          ],
        },
      },
      {
        inference: {
          requests: [{ id: "r", client: {}, model_name: {}, stage: {} }],
        },
      },
      {
        events: [
          {
            id: "e",
            kind: {},
            model_id: {},
            severity: "warn",
            subsystem: {},
            summary: {},
          },
        ],
      },
      {
        inference: {
          loaded_models: [
            {
              id: "a",
              slots: 2,
              active_slots: Number.NaN,
              vram_bytes: Number.NaN,
            },
          ],
        },
      },
    ];

    for (const raw of malformedPayloads) {
      const normalized = normalizeSystemTelemetrySnapshot(raw);
      const { container: normContainer } = render(
        <MagpieCockpit snapshot={normalized} />,
      );
      expect(
        normContainer.querySelector('[data-cockpit="magpie"]'),
      ).not.toBeNull();
      expect(normContainer.textContent).not.toContain("NaN");
      expect(normContainer.textContent).not.toContain("[object Object]");
      cleanup();

      // Direct render bypassing the normalizer must also stay safe.
      const { container: rawContainer } = render(
        <MagpieCockpit snapshot={raw as SystemTelemetrySnapshot} />,
      );
      expect(
        rawContainer.querySelector('[data-cockpit="magpie"]'),
      ).not.toBeNull();
      expect(rawContainer.textContent).not.toContain("NaN");
      expect(rawContainer.textContent).not.toContain("[object Object]");
      cleanup();
    }

    // ModelPerfComparisonPanel must not throw on non-string model names or engines.
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", systemTelemetryPerfRollupPath, () => ({
      computer_id: "comp-1",
      models: [
        {
          decode_tok_s_p50: 40,
          engine: {},
          model_id: "a",
          prefill_tok_s_p50: 100,
          request_count: 1,
        },
        {
          decode_tok_s_p50: 40,
          engine: "omlx",
          model_id: "b",
          prefill_tok_s_p50: 100,
          request_count: 1,
        },
      ],
      online: true,
      supported: true,
      window: "7d",
    }));
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const malformedInference = makeInference({
      loaded_models: [
        {
          active_slots: Number.NaN,
          context_window: 32_768,
          engine: {} as never,
          id: "a",
          name: {} as never,
          quant: {} as never,
          slots: 2,
          status: "serving",
          vram_bytes: Number.NaN,
          warm_decode_tok_s: 30,
        },
        {
          active_slots: 1,
          context_window: 32_768,
          engine: "omlx",
          id: "b",
          name: "Model B",
          quant: "4bit",
          slots: 2,
          status: "serving",
          vram_bytes: 4 * GiB,
          warm_decode_tok_s: 30,
        },
      ],
    });
    const { container: perfContainer } = render(
      <QueryClientProvider client={qc}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ModelPerfComparisonPanel
            client={runtime.client}
            computerId="comp-1"
            hardware={makeSnapshot(malformedInference, "healthy").hardware}
            inference={malformedInference}
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(perfContainer.textContent).not.toContain("NaN");
    expect(perfContainer.textContent).not.toContain("[object Object]");
  });
});
