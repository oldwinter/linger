import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantUsageSummary } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { UsageTelemetryView } from "./usage-telemetry-view";

function makeSummary(
  overrides: Partial<TeamHubTenantUsageSummary> = {},
): TeamHubTenantUsageSummary {
  return {
    tenant_id: "tenant-1",
    range: "7d",
    generated_at: "2026-12-12T12:00:00Z",
    kpi: {
      total_tokens: 245_000,
      local_tokens: 145_000,
      cloud_tokens: 100_000,
      cache_read_tokens: 162_000,
      cache_hit_pct: 73.6,
      compaction_count: 3,
      total_runs: 24,
      succeeded_runs: 21,
      failed_runs: 2,
      canceled_runs: 1,
      estimated_cloud_cost_usd: 1.42,
      local_savings_usd: 2.18,
    },
    daily: [
      {
        date: "2026-12-06",
        local_tokens: 15_000,
        cloud_cached_tokens: 8_000,
        cloud_uncached_tokens: 4_000,
        output_tokens: 3_000,
        runs: 3,
        compactions: 0,
        failures: 0,
      },
      {
        date: "2026-12-12",
        local_tokens: 42_000,
        cloud_cached_tokens: 22_000,
        cloud_uncached_tokens: 6_000,
        output_tokens: 8_000,
        runs: 7,
        compactions: 1,
        failures: 1,
      },
    ],
    by_agent: [
      {
        agent_actor_id: "actor-1",
        agent_display_name: "Another Me",
        total_tokens: 160_000,
        local_tokens: 110_000,
        cloud_tokens: 50_000,
        cache_hit_pct: 78.2,
        compactions: 2,
        runs: 16,
        failed_runs: 1,
        avg_duration_ms: 4_200,
        local_share_pct: 68.8,
        estimated_cloud_cost_usd: 0.72,
        local_savings_usd: 1.65,
      },
    ],
    by_model: [
      {
        provider: "pi",
        model: "localmodels-lib-omlx-qwen/qwen3-32b",
        is_local: true,
        total_tokens: 145_000,
        cache_hit_pct: 81.0,
        runs: 14,
        estimated_cloud_cost_usd: 0,
        local_savings_usd: 2.18,
      },
      {
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        is_local: false,
        total_tokens: 100_000,
        cache_hit_pct: 64.5,
        runs: 10,
        estimated_cloud_cost_usd: 1.42,
        estimated_cached_cost_usd: 0.12,
        estimated_uncached_cost_usd: 1.3,
        pricing_estimated: false,
        local_savings_usd: 0,
      },
      {
        provider: "gemini",
        model: "custom-gemini-preview",
        is_local: false,
        total_tokens: 40_000,
        cache_hit_pct: 25.0,
        runs: 3,
        estimated_cloud_cost_usd: 0.48,
        estimated_cached_cost_usd: 0.04,
        estimated_uncached_cost_usd: 0.44,
        pricing_estimated: true,
        local_savings_usd: 0,
      },
    ],
    pricing_catalog_version: "2026-12-v1",
    by_failure_code: [{ code: "rate_limited", count: 2 }],
    ...overrides,
  };
}

describe("UsageTelemetryView", () => {
  it("renders KPI ribbon, daily stacked SVG chart, run health failures, expanded cost split, and toggles 7d/30d/90d", async () => {
    const requestedRanges: string[] = [];
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", (req) => {
      const raw = req.query.get("range");
      const range: "7d" | "30d" | "90d" =
        raw === "90d" ? "90d" : raw === "30d" ? "30d" : "7d";
      requestedRanges.push(range);
      if (range === "90d") {
        const startMs = Date.UTC(2026, 8, 14);
        const daily = Array.from({ length: 90 }, (_, index) => {
          const date = new Date(startMs + index * 86_400_000)
            .toISOString()
            .slice(0, 10);
          return {
            date,
            local_tokens: 5_000 + (index % 7) * 1_000,
            cloud_cached_tokens: 3_000,
            cloud_uncached_tokens: 1_500,
            output_tokens: 1_000,
            runs: 2,
            compactions: index % 15 === 0 ? 1 : 0,
            failures: index % 30 === 0 ? 1 : 0,
          };
        });
        return makeSummary({ range, daily });
      }
      return makeSummary({ range });
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <UsageTelemetryView tenantId="tenant-1" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const kpi = await screen.findByTestId("usage-kpi-ribbon");
    expect(kpi).toHaveTextContent("245K");
    expect(kpi).toHaveTextContent("73.6%");
    expect(kpi).toHaveTextContent("$1.42");
    expect(kpi).toHaveTextContent("Saved $2.18 locally");
    expect(kpi).toHaveTextContent("88%");

    // Hover a day column to inspect its crosshair tooltip.
    const chart = screen.getByTestId("daily-token-chart");
    const dayBar = chart.querySelector('[data-day="2026-12-12"]');
    expect(dayBar).not.toBeNull();
    fireEvent.mouseEnter(dayBar!);
    expect(screen.getByTestId("daily-token-chart-tooltip")).toHaveTextContent(
      "2026-12-12",
    );

    expect(screen.getByTestId("usage-by-agent-table")).toHaveTextContent(
      "Another Me",
    );
    const modelTable = screen.getByTestId("usage-by-model-table");
    expect(modelTable).toHaveTextContent("claude-sonnet-4-5");
    expect(modelTable).toHaveTextContent("Pricing catalog 2026-12-v1");
    expect(modelTable).toHaveTextContent("$1.30 base · $0.12 cache");
    expect(
      screen.getByTestId("usage-model-estimated-rate-badge"),
    ).toHaveTextContent("Est.");
    expect(screen.getByTestId("usage-failure-code-badge")).toHaveTextContent(
      "rate limited",
    );

    // Switch to 30d and 90d range tabs and verify uncluttered 90-day SVG ticks.
    fireEvent.click(screen.getByRole("tab", { name: "30d" }));
    await waitFor(() => {
      expect(requestedRanges).toContain("30d");
    });

    fireEvent.click(screen.getByRole("tab", { name: "90d" }));
    await waitFor(() => {
      expect(requestedRanges).toContain("90d");
      expect(screen.getByTestId("daily-token-chart")).toHaveAttribute(
        "data-bucket-count",
        "90",
      );
    });
    const chart90d = screen.getByTestId("daily-token-chart");
    expect(chart90d.querySelectorAll("[data-day]")).toHaveLength(90);
    const xTicks = chart90d.querySelectorAll(
      '[data-testid="daily-token-chart-x-tick"]',
    );
    expect(xTicks.length).toBeGreaterThanOrEqual(5);
    expect(xTicks.length).toBeLessThanOrEqual(10);
  });
});
