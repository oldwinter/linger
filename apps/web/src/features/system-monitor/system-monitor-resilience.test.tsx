import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { InferenceLedgerPanel } from "./inference-ledger-panel";
import { MagpieCockpit } from "./magpie-cockpit";
import { SiliconInspectorPanel } from "./silicon-inspector-panel";
import type {
  SystemTelemetryInference,
  SystemTelemetrySnapshot,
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
});
