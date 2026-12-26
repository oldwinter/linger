import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantUsageSummary } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { DailyTokenBarChart } from "./daily-token-bar-chart";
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
        estimated_cloud_cost_usd: 2922.37,
        estimated_cached_cost_usd: 2150.93,
        estimated_uncached_cost_usd: 771.44,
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
  afterEach(() => {
    resetLanguageForTest();
  });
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
    expect(modelTable.parentElement).toHaveClass("grid-cols-1");
    expect(modelTable.parentElement).not.toHaveClass("2xl:grid-cols-2");
    expect(modelTable).toHaveTextContent("$2922.37");
    expect(modelTable).toHaveTextContent("$771.44 base · $2150.93 cache");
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

  it("survives Go null slices across daily, by_failure_code, by_agent, and by_model (#1326)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", () =>
      makeSummary({
        daily: null as unknown as TeamHubTenantUsageSummary["daily"],
        by_failure_code:
          null as unknown as TeamHubTenantUsageSummary["by_failure_code"],
        by_agent: null as unknown as TeamHubTenantUsageSummary["by_agent"],
        by_model: null as unknown as TeamHubTenantUsageSummary["by_model"],
        recent_runs:
          null as unknown as TeamHubTenantUsageSummary["recent_runs"],
      }),
    );

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <UsageTelemetryView tenantId="tenant-1" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("usage-kpi-ribbon")).toBeVisible();
    expect(screen.getByTestId("daily-token-chart")).toHaveAttribute(
      "data-bucket-count",
      "0",
    );
    expect(screen.getByTestId("usage-run-health")).toHaveTextContent(
      "Zero failed runs in this window.",
    );
    expect(screen.getByTestId("usage-by-agent-table")).toHaveTextContent(
      "No recorded token usage yet.",
    );
    expect(screen.getByTestId("usage-by-model-table")).toHaveTextContent(
      "No recorded token usage yet.",
    );

    // Direct DailyTokenBarChart call with null buckets also renders safely.
    const { container } = render(
      <DailyTokenBarChart
        buckets={null as unknown as TeamHubTenantUsageSummary["daily"]}
      />,
    );
    expect(
      container.querySelector('[data-testid="daily-token-chart"]'),
    ).toHaveAttribute("data-bucket-count", "0");
  });

  it("localizes known failure codes in zh-CN instead of showing raw English identifiers (#1326)", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", () =>
      makeSummary({
        by_failure_code: [
          { code: "rate_limit_exceeded", count: 2 },
          { code: "context_window_overflow", count: 1 },
          { code: "custom_future_code", count: 1 },
        ],
      }),
    );

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <UsageTelemetryView tenantId="tenant-1" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const badges = await screen.findAllByTestId("usage-failure-code-badge");
    expect(badges).toHaveLength(3);
    expect(badges[0]).toHaveTextContent(
      zhCN.usageTelemetry.failureCodeRateLimitExceeded,
    );
    expect(badges[0]).not.toHaveTextContent("rate limit exceeded");
    expect(badges[1]).toHaveTextContent(
      zhCN.usageTelemetry.failureCodeContextWindowOverflow,
    );
    expect(badges[1]).not.toHaveTextContent("context window overflow");
    expect(badges[2]).toHaveTextContent("custom future code");
  });

  it("survives null cache_hit_pct across KPI, agent, and model rows without throwing (#1468)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", () =>
      makeSummary({
        kpi: {
          ...makeSummary().kpi,
          cache_hit_pct: null as unknown as number,
        },
        by_agent: [
          {
            ...makeSummary().by_agent[0]!,
            cache_hit_pct: null as unknown as number,
          },
        ],
        by_model: [
          {
            ...makeSummary().by_model[0]!,
            cache_hit_pct: null as unknown as number,
          },
        ],
      }),
    );

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <UsageTelemetryView tenantId="tenant-1" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const kpi = await screen.findByTestId("usage-kpi-ribbon");
    expect(kpi).toHaveTextContent("—");
    expect(screen.getByTestId("usage-by-agent-table")).toHaveTextContent("—");
    expect(screen.getByTestId("usage-by-model-table")).toHaveTextContent("—");
  });

  it("renders all 7 daily X-axis ticks including yesterday and localizes per-Agent compaction counts (#1459)", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const sevenDays = Array.from({ length: 7 }, (_, idx) => ({
      date: `2026-12-${String(9 + idx).padStart(2, "0")}`,
      local_tokens: 10_000,
      cloud_cached_tokens: 5_000,
      cloud_uncached_tokens: 2_000,
      output_tokens: 1_000,
      runs: 2,
      compactions: idx === 5 ? 2 : 0,
      failures: 0,
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", () =>
      makeSummary({
        daily: sevenDays,
        by_agent: [
          {
            ...makeSummary().by_agent[0]!,
            agent_display_name: "LingerX UI/UX Reviewer",
            compactions: 5,
          },
        ],
      }),
    );

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <UsageTelemetryView tenantId="tenant-1" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const chart = await screen.findByTestId("daily-token-chart");
    const ticks = Array.from(
      chart.querySelectorAll('[data-testid="daily-token-chart-x-tick"]'),
    ).map((el) => el.textContent);
    expect(ticks).toEqual([
      "12/09",
      "12/10",
      "12/11",
      "12/12",
      "12/13",
      "12/14",
      "12/15",
    ]);

    const compactionBadge = screen.getByTestId("usage-agent-compactions");
    expect(compactionBadge).toHaveTextContent(
      zhCN.usageTelemetry.agentCompactionsBadge.replace("{count}", "5"),
    );
    expect(screen.getByTestId("usage-by-agent-table")).not.toHaveTextContent(
      "· 5c",
    );
  });

  it("renders a failure red-dot legend and SVG title when buckets have failures, and omits the legend when zero failures exist (#1757)", async () => {
    const withFailureBuckets = [
      {
        date: "2026-12-11",
        local_tokens: 10_000,
        cloud_cached_tokens: 4_000,
        cloud_uncached_tokens: 1_000,
        output_tokens: 2_000,
        runs: 3,
        compactions: 0,
        failures: 0,
      },
      {
        date: "2026-12-12",
        local_tokens: 12_000,
        cloud_cached_tokens: 5_000,
        cloud_uncached_tokens: 2_000,
        output_tokens: 3_000,
        runs: 4,
        compactions: 0,
        failures: 2,
      },
    ];

    const { rerender } = render(
      <DailyTokenBarChart buckets={withFailureBuckets} />,
    );
    expect(
      screen.getByTestId("daily-token-chart-failure-legend"),
    ).toHaveTextContent("Has failed runs");
    const dot = screen.getByTestId("daily-token-chart-failure-dot");
    expect(dot.querySelector("title")).toHaveTextContent(
      "2026-12-12: 2 failed runs",
    );

    // Localized zh-CN legend and SVG title.
    await setLanguage("zh-CN");
    rerender(<DailyTokenBarChart buckets={withFailureBuckets} />);
    expect(
      screen.getByTestId("daily-token-chart-failure-legend"),
    ).toHaveTextContent(zhCN.usageTelemetry.seriesHasFailures);
    expect(
      screen
        .getByTestId("daily-token-chart-failure-dot")
        .querySelector("title"),
    ).toHaveTextContent(
      zhCN.usageTelemetry.failureDotTitle
        .replace("{date}", "2026-12-12")
        .replace("{count}", "2"),
    );

    // Zero failures hides the red-dot legend item.
    rerender(
      <DailyTokenBarChart
        buckets={withFailureBuckets.map((b) => ({ ...b, failures: 0 }))}
      />,
    );
    expect(
      screen.queryByTestId("daily-token-chart-failure-legend"),
    ).not.toBeInTheDocument();
  });

  it("renders zeroed KPIs and empty state without crashing when kpi is null (#2570)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", () => ({
      kpi: null,
      daily: [],
      by_agent: [],
      by_model: [],
      by_failure_code: [],
    }));

    const { container } = render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <UsageTelemetryView tenantId="tenant-1" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const kpi = await screen.findByTestId("usage-kpi-ribbon");
    expect(kpi).toHaveTextContent("0 local · 0 cloud");
    expect(kpi).toHaveTextContent("—");
    expect(kpi).toHaveTextContent("$0.00");
    expect(kpi).toHaveTextContent("Saved $0.00 locally");
    expect(kpi).toHaveTextContent("0 runs · 0 compactions");
    expect(screen.getByText("No Agent runs in this window")).toBeVisible();
    expect(container.textContent).not.toMatch(/\b(?:NaN|null|undefined)\b/);
  });

  it("renders zeroed KPIs and empty state without crashing when response omits kpi (#2570)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/usage-summary",
      () => ({}),
    );

    const { container } = render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <UsageTelemetryView tenantId="tenant-1" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const kpi = await screen.findByTestId("usage-kpi-ribbon");
    expect(kpi).toHaveTextContent("0 local · 0 cloud");
    expect(kpi).toHaveTextContent("$0.00");
    expect(kpi).toHaveTextContent("0 runs · 0 compactions");
    expect(screen.getByText("No Agent runs in this window")).toBeVisible();
    expect(container.textContent).not.toMatch(/\b(?:NaN|null|undefined)\b/);
  });

  it("normalizes partial KPI objects with null, undefined, and non-finite fields (#2570)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", () => ({
      tenant_id: "tenant-1",
      range: "7d",
      generated_at: "2026-12-12T12:00:00Z",
      kpi: {
        total_tokens: 12_000,
        local_tokens: null,
        cloud_tokens: undefined,
        cache_read_tokens: Number.NaN,
        cache_hit_pct: Number.POSITIVE_INFINITY,
        compaction_count: null,
        total_runs: undefined,
        succeeded_runs: 4,
        failed_runs: null,
        canceled_runs: -2,
        estimated_cloud_cost_usd: Number.NaN,
        local_savings_usd: -5,
      },
      daily: [],
      by_agent: [],
      by_model: [],
      by_failure_code: [],
    }));

    const { container } = render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <UsageTelemetryView tenantId="tenant-1" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const kpi = await screen.findByTestId("usage-kpi-ribbon");
    expect(kpi).toHaveTextContent("12K");
    expect(kpi).toHaveTextContent("0 local · 0 cloud");
    expect(kpi).toHaveTextContent("—");
    expect(kpi).toHaveTextContent("$0.00");
    expect(kpi).toHaveTextContent("Saved $0.00 locally");
    expect(kpi).toHaveTextContent("100%");
    expect(kpi).toHaveTextContent("0 runs · 0 compactions");
    expect(screen.getByTestId("usage-run-health")).toBeVisible();
    expect(container.textContent).not.toMatch(/\b(?:NaN|null|undefined)\b/);
  });

  it("handles malformed and null entries in daily, by_agent, by_model, and by_failure_code (#2570)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", () => ({
      tenant_id: "tenant-1",
      range: "7d",
      generated_at: "2026-12-12T12:00:00Z",
      kpi: {
        total_tokens: 20_000,
        local_tokens: 10_000,
        cloud_tokens: 10_000,
        cache_read_tokens: 5_000,
        cache_hit_pct: 50,
        compaction_count: 1,
        total_runs: 2,
        succeeded_runs: 1,
        failed_runs: 1,
        canceled_runs: 0,
        estimated_cloud_cost_usd: 0.25,
        local_savings_usd: 0.1,
      },
      daily: [
        null,
        "bad-entry",
        {},
        { date: null, local_tokens: 100 },
        {
          date: "2026-12-12",
          local_tokens: null,
          cloud_cached_tokens: undefined,
          cloud_uncached_tokens: Number.NaN,
          output_tokens: 5_000,
          runs: null,
          compactions: undefined,
          failures: Number.NaN,
        },
      ],
      by_agent: [
        null,
        42,
        {
          agent_actor_id: "actor-bad",
          agent_display_name: null,
          total_tokens: Number.NaN,
          local_tokens: null,
          cloud_tokens: undefined,
          cache_hit_pct: null,
          compactions: null,
          runs: undefined,
          failed_runs: null,
          avg_duration_ms: -10,
          local_share_pct: Number.POSITIVE_INFINITY,
          estimated_cloud_cost_usd: null,
          local_savings_usd: null,
        },
        {
          agent_actor_id: "actor-good",
          agent_display_name: "Healthy Agent",
          total_tokens: 20_000,
          local_tokens: 10_000,
          cloud_tokens: 10_000,
          cache_hit_pct: 50,
          compactions: 1,
          runs: 2,
          failed_runs: 1,
          avg_duration_ms: 1_500,
          local_share_pct: 50,
          estimated_cloud_cost_usd: 0.25,
          local_savings_usd: 0.1,
        },
      ],
      by_model: [
        null,
        "bad-model",
        {
          provider: null,
          model: undefined,
          is_local: false,
          total_tokens: null,
          cache_hit_pct: Number.NaN,
          runs: undefined,
          estimated_cloud_cost_usd: null,
          estimated_cached_cost_usd: Number.NaN,
          estimated_uncached_cost_usd: Number.POSITIVE_INFINITY,
          local_savings_usd: null,
        },
        {
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          is_local: false,
          total_tokens: 10_000,
          cache_hit_pct: 50,
          runs: 2,
          estimated_cloud_cost_usd: 0.25,
          local_savings_usd: 0,
        },
      ],
      by_failure_code: [
        null,
        {},
        { code: "   ", count: 3 },
        { code: "timeout", count: null },
        { code: "rate_limited", count: 1 },
      ],
    }));

    const { container } = render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <UsageTelemetryView tenantId="tenant-1" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const chart = await screen.findByTestId("daily-token-chart");
    expect(chart).toHaveAttribute("data-bucket-count", "1");
    const dayBar = chart.querySelector('[data-day="2026-12-12"]');
    expect(dayBar).not.toBeNull();
    fireEvent.mouseEnter(dayBar!);
    const tooltip = screen.getByTestId("daily-token-chart-tooltip");
    expect(tooltip).toHaveTextContent("2026-12-12");
    expect(tooltip).toHaveTextContent("5K");
    expect(tooltip).toHaveTextContent("0 runs");

    for (const rect of chart.querySelectorAll("rect")) {
      expect(rect.getAttribute("y")).not.toBe("NaN");
      expect(rect.getAttribute("height")).not.toBe("NaN");
    }

    expect(screen.getByTestId("usage-by-agent-table")).toHaveTextContent(
      "Healthy Agent",
    );
    expect(screen.getByTestId("usage-by-model-table")).toHaveTextContent(
      "claude-sonnet-4-5",
    );
    const failureBadges = screen.getAllByTestId("usage-failure-code-badge");
    expect(failureBadges).toHaveLength(1);
    expect(failureBadges[0]).toHaveTextContent("rate limited");
    expect(failureBadges[0]).toHaveTextContent("1");
    expect(container.textContent).not.toMatch(/\b(?:NaN|null|undefined)\b/);

    // Direct DailyTokenBarChart call with malformed buckets also sanitizes safely.
    const { container: directContainer } = render(
      <DailyTokenBarChart
        buckets={
          [
            null,
            {},
            { date: null },
            {
              date: "2026-12-12",
              local_tokens: null,
              cloud_cached_tokens: undefined,
              cloud_uncached_tokens: Number.NaN,
              output_tokens: 5_000,
              runs: undefined,
              compactions: null,
              failures: undefined,
            },
          ] as unknown as TeamHubTenantUsageSummary["daily"]
        }
      />,
    );
    const directChart = directContainer.querySelector(
      '[data-testid="daily-token-chart"]',
    );
    expect(directChart).toHaveAttribute("data-bucket-count", "1");
    expect(directContainer.textContent).not.toMatch(
      /\b(?:NaN|null|undefined)\b/,
    );
  });

  it.each([
    ["top-level null", null],
    ["top-level array", []],
    ["non-object kpi string", { kpi: "bad" }],
    ["non-object kpi array", { kpi: [1, 2, 3] }],
    [
      "zero-count malformed failure codes only",
      {
        kpi: null,
        daily: [],
        by_agent: [],
        by_model: [],
        by_failure_code: [
          { code: "timeout", count: 0 },
          { code: "rate_limited", count: null },
          { code: "network_error", count: -3 },
        ],
      },
    ],
  ])(
    "renders zeroed KPIs and empty state for %s (#2570)",
    async (_label, payload) => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/usage-summary",
        () => payload,
      );

      const { container } = render(
        <QueryClientProvider
          client={
            new QueryClient({ defaultOptions: { queries: { retry: false } } })
          }
        >
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <UsageTelemetryView tenantId="tenant-1" />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const kpi = await screen.findByTestId("usage-kpi-ribbon");
      expect(kpi).toHaveTextContent("0 local · 0 cloud");
      expect(kpi).toHaveTextContent("—");
      expect(kpi).toHaveTextContent("$0.00");
      expect(screen.getByText("No Agent runs in this window")).toBeVisible();
      expect(screen.queryAllByTestId("usage-failure-code-badge")).toHaveLength(
        0,
      );
      expect(container.textContent).not.toMatch(/\b(?:NaN|null|undefined)\b/);
    },
  );

  it("clamps out-of-range cache_hit_pct, treats string is_local='false' as Cloud, and handles duplicate agent_actor_id cleanly (#2570)", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", () => ({
        tenant_id: "tenant-1",
        range: "7d",
        generated_at: "2026-12-12T12:00:00Z",
        kpi: {
          total_tokens: 30_000,
          local_tokens: 0,
          cloud_tokens: 30_000,
          cache_read_tokens: 15_000,
          cache_hit_pct: 145.6,
          compaction_count: 0,
          total_runs: 3,
          succeeded_runs: 3,
          failed_runs: 0,
          canceled_runs: 0,
          estimated_cloud_cost_usd: 0.3,
          local_savings_usd: 0,
        },
        daily: [],
        by_agent: [
          {
            agent_actor_id: "actor-dup",
            agent_display_name: "Alpha Agent",
            total_tokens: 18_000,
            local_tokens: 0,
            cloud_tokens: 18_000,
            cache_hit_pct: -12,
            compactions: 0,
            runs: 2,
            failed_runs: 0,
            avg_duration_ms: 1_200,
            local_share_pct: 0,
            estimated_cloud_cost_usd: 0.18,
            local_savings_usd: 0,
          },
          {
            agent_actor_id: "actor-dup",
            agent_display_name: "Beta Agent",
            total_tokens: 12_000,
            local_tokens: 0,
            cloud_tokens: 12_000,
            cache_hit_pct: 180,
            compactions: 0,
            runs: 1,
            failed_runs: 0,
            avg_duration_ms: 900,
            local_share_pct: 0,
            estimated_cloud_cost_usd: 0.12,
            local_savings_usd: 0,
          },
        ],
        by_model: [
          {
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            is_local: "false",
            pricing_estimated: "false",
            total_tokens: 30_000,
            cache_hit_pct: -5,
            runs: 3,
            estimated_cloud_cost_usd: 0.3,
            local_savings_usd: 0,
          },
        ],
        by_failure_code: [],
      }));

      const { container } = render(
        <QueryClientProvider
          client={
            new QueryClient({ defaultOptions: { queries: { retry: false } } })
          }
        >
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <UsageTelemetryView tenantId="tenant-1" />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const kpi = await screen.findByTestId("usage-kpi-ribbon");
      expect(kpi).toHaveTextContent("100.0%");
      expect(kpi).not.toHaveTextContent("145.6%");

      const agentTable = screen.getByTestId("usage-by-agent-table");
      expect(agentTable).toHaveTextContent("Alpha Agent");
      expect(agentTable).toHaveTextContent("Beta Agent");
      expect(agentTable).toHaveTextContent("0%");
      expect(agentTable).toHaveTextContent("100%");
      expect(agentTable).not.toHaveTextContent("-12%");
      expect(agentTable).not.toHaveTextContent("180%");

      const modelTable = screen.getByTestId("usage-by-model-table");
      expect(modelTable).toHaveTextContent("Cloud");
      expect(modelTable).not.toHaveTextContent("Local");
      expect(
        screen.queryByTestId("usage-model-estimated-rate-badge"),
      ).toBeNull();
      expect(modelTable).toHaveTextContent("0%");
      expect(modelTable).not.toHaveTextContent("-5%");

      expect(container.textContent).not.toMatch(/\b(?:NaN|null|undefined)\b/);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
