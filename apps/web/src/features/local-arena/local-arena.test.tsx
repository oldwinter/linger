import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest } from "@/i18n/language";

import { createLocalArenaApi, type LocalArenaApi } from "./api";
import { ComputeMeshPanel } from "./compute-mesh-panel";
import { LocalArenaPage } from "./local-arena-page";
import { SiliconLeaderboardPanel } from "./silicon-leaderboard-panel";
import type {
  ComputeMeshSnapshot,
  LeaderboardResponse,
  PeerRecommendationResponse,
} from "./types";

const GIB = 1024 ** 3;

function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { gcTime: 0, retry: false },
    },
  });
}

function renderWithQuery(ui: ReactElement) {
  const queryClient = makeQueryClient();
  return render(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
  );
}

const sampleLeaderboard: LeaderboardResponse = {
  axis: "speed",
  entries: [
    {
      axis_score: 142.4,
      percentile: 100,
      rank: 1,
      submission: {
        agent_composite_score: 96.5,
        arch: "amd64",
        architecture: "discrete",
        badges: ["bandwidth_maximizer", "tool_precision_ace"],
        bandwidth_efficiency_pct: 81.2,
        bottleneck_kind: "memory_bw_bound",
        context_window: 32768,
        decode_tok_s: 142.4,
        engine: "llama.cpp",
        gpu_model: "NVIDIA GeForce RTX 4090",
        hardware_class: "nvidia_discrete",
        hardware_fingerprint: "fp_rtx4090",
        id: "lbench_1",
        json_schema_compliance_pct: 99,
        kv_quant: "q8_0",
        long_context_degradation_ratio: 0.92,
        measured_at: "2026-12-03T01:00:00Z",
        memory_total_gb: 64,
        model_id: "qwen2.5-coder-7b",
        normalized_gpu: "rtx 4090",
        platform: "linux",
        prefill_tok_s: 2850,
        quant: "Q4_K_M",
        slots: 4,
        stability_score: 94.0,
        submitted_at: "2026-12-03T01:05:00Z",
        thermal_throttled: false,
        throughput_retention_pct: 97.5,
        tok_s_per_watt: 0.45,
        tool_call_fidelity_pct: 98,
        ttft_ms: 38.2,
        vram_total_gb: 24,
      },
    },
    {
      axis_score: 88.6,
      percentile: 50,
      rank: 2,
      submission: {
        agent_composite_score: 99.0,
        arch: "arm64",
        architecture: "uma",
        badges: [
          "bandwidth_maximizer",
          "efficiency_king",
          "thermal_ironman",
          "tool_precision_ace",
        ],
        bandwidth_efficiency_pct: 79.4,
        bottleneck_kind: "memory_bw_bound",
        context_window: 65536,
        decode_tok_s: 88.6,
        engine: "mlx",
        gpu_model: "Apple M4 Max",
        hardware_class: "apple_silicon_uma",
        hardware_fingerprint: "fp_m4max",
        id: "lbench_2",
        json_schema_compliance_pct: 100,
        kv_quant: "f16",
        long_context_degradation_ratio: 0.96,
        measured_at: "2026-12-03T01:10:00Z",
        memory_total_gb: 64,
        model_id: "qwen2.5-coder-7b",
        normalized_gpu: "apple m4 max",
        platform: "darwin",
        prefill_tok_s: 2100,
        quant: "Q6_K",
        slots: 4,
        stability_score: 98.4,
        submitted_at: "2026-12-03T01:12:00Z",
        thermal_throttled: false,
        throughput_retention_pct: 99.1,
        tok_s_per_watt: 2.45,
        tool_call_fidelity_pct: 100,
        ttft_ms: 41.0,
        vram_total_gb: 64,
      },
    },
  ],
  has_more: false,
  limit: 20,
  offset: 0,
  total: 2,
};

const sampleRecommendation: PeerRecommendationResponse = {
  badges: [
    "bandwidth_maximizer",
    "efficiency_king",
    "thermal_ironman",
    "tool_precision_ace",
  ],
  best_quant: "Q6_K",
  gpu_model: "Apple M4 Max",
  hardware_class: "apple_silicon_uma",
  match_scope: "exact_gpu",
  median_decode_tok_s: 86.2,
  median_prefill_tok_s: 2040,
  memory_gb: 64,
  p90_decode_tok_s: 94.5,
  percentiles: {
    agent: 98,
    efficiency: 95,
    endurance: 96,
    overall: 92,
    speed: 79,
  },
  recommended_context_window: 65536,
  recommended_engine: "mlx",
  recommended_kv_quant: "f16",
  recommended_slots: 4,
  sample_count: 14,
};

const sampleMesh: ComputeMeshSnapshot = {
  active_route_peer_id: "peer-studio",
  cluster: {
    backend: "mlx_distributed",
    cluster_id: "cluster-home-1",
    cluster_utilization_pct: 78.5,
    errors: [],
    model_id: "deepseek-v3-q4",
    name: "Home Apple Silicon Pool",
    parallelism_mode: "pipeline",
    quant: "Q4_K_M",
    shards: [
      {
        budget_utilization_pct: 79,
        display_name: "Mac Studio M4 Ultra",
        gpu_model: "Apple M4 Ultra",
        layer_count: 54,
        layer_end: 53,
        layer_start: 0,
        node_id: "mac-studio",
        total_assigned_bytes: 72 * GIB,
        usable_budget_bytes: 91 * GIB,
      },
      {
        budget_utilization_pct: 77,
        display_name: "MacBook Pro M4 Max",
        gpu_model: "Apple M4 Max",
        layer_count: 26,
        layer_end: 79,
        layer_start: 54,
        node_id: "mbp-max",
        total_assigned_bytes: 34 * GIB,
        usable_budget_bytes: 44 * GIB,
      },
    ],
    total_required_bytes: 106 * GIB,
    total_usable_cluster_bytes: 135 * GIB,
    valid: true,
    warnings: [],
  },
  game_mode: {
    active_action: "migrate_to_peer",
    cooldown_remaining_s: 38,
    enabled: true,
    pressure_active: false,
    reason_code: "cooldown_waiting",
    state: "cooldown",
    target_peer_id: "peer-studio",
    trigger_process: "Cyberpunk2077",
  },
  is_local_fallback: false,
  peers: [
    {
      active_slots: 0,
      circuit_state: "closed",
      consecutive_failures: 0,
      discovery_source: "local",
      display_name: "MacBook Pro M4 Max",
      endpoint_url: "http://127.0.0.1:8080/v1",
      free_memory_bytes: 42 * GIB,
      is_local: true,
      loaded_models: ["qwen2.5-coder-7b"],
      online: true,
      peer_id: "local-mbp",
      queued_requests: 0,
      rtt_ms: 0,
      thermally_healthy: true,
      total_memory_bytes: 64 * GIB,
      total_slots: 2,
    },
    {
      active_slots: 1,
      circuit_state: "closed",
      consecutive_failures: 0,
      discovery_source: "mdns",
      display_name: "Studio RTX 4090",
      endpoint_url: "http://192.168.1.44:8080/v1",
      free_memory_bytes: 18 * GIB,
      is_local: false,
      loaded_models: ["qwen2.5-coder-7b", "deepseek-r1-32b"],
      online: true,
      peer_id: "peer-studio",
      queued_requests: 0,
      rtt_ms: 1.8,
      thermally_healthy: true,
      total_memory_bytes: 24 * GIB,
      total_slots: 4,
    },
    {
      active_slots: 0,
      circuit_state: "open",
      consecutive_failures: 3,
      discovery_source: "tailscale",
      display_name: "Office Linux Node",
      endpoint_url: "http://100.64.0.22:8080/v1",
      free_memory_bytes: 10 * GIB,
      is_local: false,
      loaded_models: [],
      online: true,
      peer_id: "peer-office",
      queued_requests: 0,
      rtt_ms: 24.5,
      thermally_healthy: false,
      total_memory_bytes: 16 * GIB,
      total_slots: 2,
    },
  ],
};

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard",
);

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  vi.restoreAllMocks();
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
  } else {
    Reflect.deleteProperty(navigator, "clipboard");
  }
});

describe("LocalArenaPage & SiliconLeaderboardPanel", () => {
  it("renders 4-axis leaderboard, Copy My Config recommender, and Cyber Rig Card", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
      writable: true,
    });

    const getLeaderboard = vi.fn().mockImplementation(async (params) => ({
      ...sampleLeaderboard,
      axis: params?.axis ?? "speed",
    }));
    const getRecommendations = vi.fn().mockResolvedValue(sampleRecommendation);
    const getComputeMeshStatus = vi.fn().mockResolvedValue(sampleMesh);
    const setGameModeEnabled = vi.fn().mockResolvedValue({
      ...sampleMesh.game_mode,
      cooldown_remaining_s: 0,
      enabled: false,
      state: "disabled",
    });

    const fakeApi: LocalArenaApi = {
      getComputeMeshStatus,
      getLeaderboard,
      getRecommendations,
      setGameModeEnabled,
      submitBenchmark: vi.fn(),
    };

    renderWithQuery(
      <LocalArenaPage
        api={fakeApi}
        computerId="comp_123"
        localHardware={{
          agentCompositeScore: 99,
          bandwidthEfficiencyPct: 79.4,
          bottleneckKind: "memory_bw_bound",
          decodeTokS: 88.6,
          engine: "mlx",
          gpuModel: "Apple M4 Max",
          hardwareClass: "apple_silicon_uma",
          memoryGb: 64,
          modelId: "qwen2.5-coder-7b",
          quant: "Q6_K",
          stabilityScore: 98.4,
          toksPerWatt: 2.45,
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("NVIDIA GeForce RTX 4090")).toBeInTheDocument();
    });

    // Recommender and Cyber Rig Card both render
    expect(screen.getByText("Copy My Config")).toBeInTheDocument();
    expect(screen.getByText("Cyber Rig Benchmark Card")).toBeInTheDocument();
    expect(screen.getByText("P92 standing")).toBeInTheDocument();
    expect(screen.getByText("Memory Bandwidth Ceiling")).toBeInTheDocument();
    expect(screen.getAllByText("Efficiency King").length).toBeGreaterThan(0);

    // Switch axis tab to Real Agent Probe and verify query re-fires with axis=agent
    fireEvent.click(screen.getByRole("tab", { name: /Real Agent Probe/i }));
    await waitFor(() => {
      expect(getLeaderboard).toHaveBeenCalledWith(
        expect.objectContaining({ axis: "agent" }),
        expect.anything(),
      );
    });

    // Copy My Config writes clean JSON config to clipboard
    fireEvent.click(screen.getByRole("button", { name: /Copy Config/i }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining('"quant": "Q6_K"'),
      );
    });
    expect(screen.getByText("Config Copied")).toBeInTheDocument();

    // Copy Rig Card writes anonymized benchmark summary
    fireEvent.click(screen.getByRole("button", { name: /Copy Rig Card/i }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining("LingerX Cyber Rig Benchmark Card"),
      );
    });
    expect(screen.getByText("Rig Card Copied")).toBeInTheDocument();

    // Switch hub to Compute Mesh tab and toggle Game-Mode Auto-Yield
    fireEvent.click(screen.getByRole("tab", { name: /Compute Mesh/i }));
    await waitFor(() => {
      expect(screen.getByText("Multi-Host Compute Pool")).toBeInTheDocument();
    });
    expect(screen.getByText("Studio RTX 4090")).toBeInTheDocument();
    expect(screen.getByText("LAN mDNS")).toBeInTheDocument();
    expect(screen.getByText("Tailscale")).toBeInTheDocument();
    expect(screen.getByText("Circuit Open")).toBeInTheDocument();
    expect(screen.getByText("38s cooldown")).toBeInTheDocument();
    expect(screen.getByText("Home Apple Silicon Pool")).toBeInTheDocument();
    expect(screen.getByText("Layers 0–53 (54)")).toBeInTheDocument();

    const toggle = screen.getByRole("switch", {
      name: /Enable Game-Mode Auto-Yield/i,
    });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(setGameModeEnabled).toHaveBeenCalledWith("comp_123", false);
    });
    await waitFor(() => {
      expect(toggle).toHaveAttribute("aria-checked", "false");
    });
  });

  it("renders cluster budget errors honestly when distributed VRAM verification fails", () => {
    const badMesh: ComputeMeshSnapshot = {
      ...sampleMesh,
      cluster: {
        ...sampleMesh.cluster!,
        errors: [
          {
            code: "CLUSTER_MEMORY_INSUFFICIENT",
            message:
              "aggregate usable cluster memory is smaller than model weights",
          },
        ],
        valid: false,
      },
    };

    renderWithQuery(<ComputeMeshPanel mesh={badMesh} />);

    expect(screen.getByText("Budget Verification Failed")).toBeInTheDocument();
    expect(
      screen.getByText(
        "aggregate usable cluster memory is smaller than model weights",
      ),
    ).toBeInTheDocument();
  });

  it("createLocalArenaApi builds canonical TeamHub paths and parses error envelopes", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify(sampleLeaderboard), {
        headers: { "Content-Type": "application/json" },
        status: 200,
      }),
    );

    const api = createLocalArenaApi({
      baseUrl: "http://teamhub.test",
      fetchImpl: fetchMock,
    });

    const board = await api.getLeaderboard({
      axis: "efficiency",
      hardwareClass: "apple_silicon_uma",
      quant: "Q6_K",
    });
    expect(board.total).toBe(2);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://teamhub.test/v0/local-benchmarks/leaderboard?axis=efficiency&hardware_class=apple_silicon_uma&quant=Q6_K",
      expect.objectContaining({ method: "GET" }),
    );

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            code: "PII_REJECTED",
            message: "field contains disallowed identifying information",
            request_id: "req_abc",
          },
        }),
        { headers: { "Content-Type": "application/json" }, status: 400 },
      ),
    );

    await expect(
      api.getRecommendations({ gpuModel: "Apple M4 Max", memoryGb: 64 }),
    ).rejects.toMatchObject({
      code: "PII_REJECTED",
      requestId: "req_abc",
      status: 400,
    });
  });

  it("supports Apply Locally, reset filters, pagination, and empty/error states", () => {
    const onApplyConfig = vi.fn();
    const onFiltersChange = vi.fn();
    const onPageChange = vi.fn();

    const { rerender } = renderWithQuery(
      <SiliconLeaderboardPanel
        filters={{
          axis: "speed",
          hardwareClass: "apple_silicon_uma",
          modelId: "qwen2.5-coder-7b",
          quant: "Q6_K",
        }}
        leaderboard={{
          ...sampleLeaderboard,
          has_more: true,
          limit: 2,
          next_offset: 2,
          offset: 0,
          total: 5,
        }}
        onApplyConfig={onApplyConfig}
        onFiltersChange={onFiltersChange}
        onPageChange={onPageChange}
        recommendation={sampleRecommendation}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Apply Locally/i }));
    expect(onApplyConfig).toHaveBeenCalledWith(sampleRecommendation);

    fireEvent.click(screen.getByRole("button", { name: /Reset filters/i }));
    expect(onFiltersChange).toHaveBeenCalledWith({
      axis: "speed",
      hardwareClass: "",
      modelId: "",
      quant: "",
    });

    fireEvent.click(screen.getByRole("button", { name: /Next/i }));
    expect(onPageChange).toHaveBeenCalledWith(2);

    rerender(
      <QueryClientProvider client={makeQueryClient()}>
        <SiliconLeaderboardPanel
          filters={{
            axis: "speed",
            hardwareClass: "",
            modelId: "",
            quant: "",
          }}
          leaderboard={{
            axis: "speed",
            entries: [],
            has_more: false,
            limit: 20,
            offset: 0,
            total: 0,
          }}
          onFiltersChange={onFiltersChange}
        />
      </QueryClientProvider>,
    );
    expect(
      screen.getByText("No benchmark entries match these filters"),
    ).toBeInTheDocument();
  });

  it("never impersonates another community GPU as the user's Cyber Rig Card, skips mesh query without a computer, and surfaces Game-Mode toggle errors", async () => {
    const getLeaderboard = vi.fn().mockResolvedValue(sampleLeaderboard);
    const getRecommendations = vi.fn().mockResolvedValue(sampleRecommendation);
    const getComputeMeshStatus = vi.fn().mockResolvedValue(sampleMesh);
    const setGameModeEnabled = vi
      .fn()
      .mockRejectedValue(new Error("Game-Mode control unavailable"));

    const fakeApi: LocalArenaApi = {
      getComputeMeshStatus,
      getLeaderboard,
      getRecommendations,
      setGameModeEnabled,
      submitBenchmark: vi.fn(),
    };

    const { unmount } = renderWithQuery(<LocalArenaPage api={fakeApi} />);

    await waitFor(() => {
      expect(screen.getByText("NVIDIA GeForce RTX 4090")).toBeInTheDocument();
    });
    // Without localHardware, no Cyber Rig Card or recommendations for someone else's GPU.
    expect(screen.getByText("No local benchmark recorded yet")).toBeVisible();
    expect(screen.queryByText("Cyber Rig Benchmark Card")).toBeNull();
    expect(getRecommendations).not.toHaveBeenCalled();

    // Switching to Compute Mesh without a computer shows honest empty state and NEVER queries "local".
    fireEvent.click(screen.getByRole("tab", { name: /Compute Mesh/i }));
    expect(
      await screen.findByText("No local computer connected"),
    ).toBeVisible();
    expect(getComputeMeshStatus).not.toHaveBeenCalled();
    unmount();

    // With a connected computer, Game-Mode toggle failure surfaces cleanly.
    renderWithQuery(
      <LocalArenaPage
        api={fakeApi}
        computerId="comp_123"
        initialSection="mesh"
      />,
    );
    const toggle = await screen.findByRole("switch", {
      name: /Enable Game-Mode Auto-Yield/i,
    });
    fireEvent.click(toggle);
    expect(
      await screen.findByText("Game-Mode control unavailable"),
    ).toBeVisible();
  });
});
