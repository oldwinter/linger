import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest } from "@/i18n/language";

import type { LocalArenaApi } from "./api";
import { LocalArenaPage } from "./local-arena-page";
import { SiliconLeaderboardPanel } from "./silicon-leaderboard-panel";

function makeFakeApi(): LocalArenaApi {
  return {
    getComputeMeshStatus: vi.fn().mockResolvedValue({
      game_mode: {
        active: false,
        enabled: false,
        paused_models: [],
        reason: "",
      },
      is_local_fallback: true,
      peers: [],
      pool: {
        active_slots: 0,
        aggregate_free_vram_bytes: 0,
        aggregate_total_vram_bytes: 0,
        online_peers: 0,
        total_peers: 0,
      },
    }),
    getLeaderboard: vi.fn().mockResolvedValue({
      axis: "speed",
      entries: [],
      has_more: false,
      limit: 20,
      offset: 0,
      total: 0,
    }),
    getRecommendations: vi.fn().mockResolvedValue({
      badges: [],
      best_quant: "Q4_K_M",
      confidence_scope: "heuristic",
      context_window: 8192,
      kv_quant: "q8_0",
      median_decode_tok_s: 42,
      p90_decode_tok_s: 48,
      percentiles: {
        agent: 50,
        efficiency: 50,
        endurance: 50,
        overall: 50,
        speed: 50,
      },
      recommended_engine: "llama.cpp",
      sample_count: 1,
      slots: 2,
    }),
    setGameModeEnabled: vi.fn(),
    submitBenchmark: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  vi.restoreAllMocks();
});

describe("Local Arena responsive layout guards", () => {
  it("wraps the LocalArenaPage header and protects the hub SegmentedTabs from shrinking or overflowing", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: 0, retry: false } },
    });

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <LocalArenaPage api={makeFakeApi()} computerId="comp_layout" />
      </QueryClientProvider>,
    );

    const header = container.querySelector("header");
    expect(header).not.toBeNull();
    expect(header).toHaveClass("flex", "flex-wrap");

    const heading = screen.getByRole("heading", { level: 1 });
    const titleWrapper = header?.firstElementChild;
    expect(titleWrapper).toHaveClass("min-w-0", "flex-1", "basis-72");
    expect(titleWrapper).toContainElement(heading);

    const hubTablist = screen.getByRole("tablist", {
      name: "Local Arena views",
    });
    expect(hubTablist).toHaveClass("shrink-0", "max-w-full", "overflow-x-auto");
    expect(
      within(hubTablist).getByRole("tab", { name: "Silicon Leaderboard" }),
    ).toHaveClass("whitespace-nowrap");
    expect(
      within(hubTablist).getByRole("tab", { name: "Compute Mesh" }),
    ).toHaveClass("whitespace-nowrap");
  });

  it("wraps the SiliconLeaderboardPanel filter toolbar so the 4-axis SegmentedTabs never collides with filter selects", () => {
    render(
      <SiliconLeaderboardPanel
        filters={{ axis: "speed", hardwareClass: "", modelId: "", quant: "" }}
        leaderboard={{
          axis: "speed",
          entries: [],
          has_more: false,
          limit: 20,
          offset: 0,
          total: 0,
        }}
        leaderboardError={null}
        leaderboardLoading={false}
        onFiltersChange={vi.fn()}
        recommendation={undefined}
        recommendationLoading={false}
        rigSummary={null}
      />,
    );

    const axisTablist = screen.getByRole("tablist", {
      name: "Benchmark ranking axis",
    });
    expect(axisTablist).toHaveClass(
      "shrink-0",
      "max-w-full",
      "overflow-x-auto",
    );

    const toolbar = axisTablist.parentElement;
    expect(toolbar).not.toBeNull();
    expect(toolbar).toHaveClass("flex", "flex-wrap");
    expect(toolbar).not.toHaveClass("lg:flex-row");

    for (const label of [
      "Pure Speed",
      "Efficiency",
      "Thermal Endurance",
      "Real Agent Probe",
    ]) {
      expect(within(axisTablist).getByRole("tab", { name: label })).toHaveClass(
        "shrink-0",
        "whitespace-nowrap",
      );
    }

    expect(
      screen.getByRole("combobox", { name: "Hardware class" }),
    ).toBeInTheDocument();
  });
});
