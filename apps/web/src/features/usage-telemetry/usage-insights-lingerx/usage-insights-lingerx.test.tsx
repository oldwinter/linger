import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetThemeForTest, setThemePreference } from "@/app/theme";
import {
  ComposerContextGauge,
  OPEN_COMPOSER_CONTEXT_GAUGE_EVENT,
} from "@/features/rooms/chat/composer-context-gauge";
import {
  CLEARED_PROMPT_CACHE_FIELDS,
  resolveLivePromptCacheFields,
  resolvePromptCacheStateFromEntry,
} from "@/features/rooms/chat/prompt-cache-lingerx/prompt-cache-model";
import { roomContextTelemetryQueryKey } from "@/features/rooms/room-queries";
import type { TeamHubEventSignal } from "@/features/teamhub/event-transport";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomAgentContextTelemetry,
  TeamHubRoomContextTelemetryList,
  TeamHubTenantUsageSummary,
  TeamHubUsageUpdatedEvent,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import usageInsightsZhCN from "@/i18n/locales/lingerx/usage-insights.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  normalizeActivityHeatmap,
  normalizeActivityHeatmapMetrics,
  normalizeDailyBucketMetrics,
  normalizeTokenComposition,
} from "../usage-telemetry-normalize";
import { UsageTelemetryView } from "../usage-telemetry-view";
import { ActivityHeatmapCard } from "./activity-heatmap";
import {
  clearSidebarQuotaBadgePreference,
  readSidebarQuotaBadgeMode,
  writeSidebarQuotaBadgeMode,
} from "./sidebar-quota-preference";
import { SidebarQuotaTail } from "./sidebar-quota-tail";
import { SidebarQuotaTailSetting } from "./sidebar-quota-tail-setting";
import { TokenCompositionCard } from "./token-composition-card";
import { usageInsightsMessages } from "./usage-insights.messages";

function makeHeatmapDays(count: number, endDateIso = "2026-12-26") {
  const end = new Date(`${endDateIso}T00:00:00Z`);
  return Array.from({ length: count }, (_, idx) => {
    const d = new Date(end.getTime() - (count - 1 - idx) * 86_400_000);
    const date = d.toISOString().slice(0, 10);
    const active = idx % 5 === 0 || idx === count - 1;
    return {
      date,
      tokens: idx === count - 1 ? 42_800 : active ? 18_500 : 0,
      runs: idx === count - 1 ? 6 : active ? 2 : 0,
      estimated_cost_usd: idx === count - 1 ? 1.42 : active ? 0.35 : 0,
      level: idx === count - 1 ? 4 : active ? 2 : 0,
    };
  });
}

function makeRichSummary(
  overrides: Partial<TeamHubTenantUsageSummary> = {},
): TeamHubTenantUsageSummary {
  const todayUtc = new Date().toISOString().slice(0, 10);
  return {
    tenant_id: "tenant-1",
    range: "7d",
    generated_at: new Date().toISOString(),
    kpi: {
      total_tokens: 310_000,
      local_tokens: 60_000,
      cloud_tokens: 250_000,
      cache_read_tokens: 180_000,
      cache_hit_pct: 72.0,
      compaction_count: 1,
      total_runs: 14,
      succeeded_runs: 13,
      failed_runs: 1,
      canceled_runs: 0,
      estimated_cloud_cost_usd: 1.42,
      local_savings_usd: 0.45,
    },
    daily: [
      {
        date: todayUtc,
        local_tokens: 10_000,
        cloud_cached_tokens: 22_000,
        cloud_uncached_tokens: 6_800,
        output_tokens: 4_000,
        runs: 6,
        compactions: 0,
        failures: 0,
      },
    ],
    by_agent: [],
    by_model: [],
    by_failure_code: [],
    activity_heatmap: makeHeatmapDays(371, todayUtc),
    token_composition: {
      input_tokens: 45_000,
      output_tokens: 35_000,
      reasoning_tokens: 12_000,
      cache_read_tokens: 210_000,
      cache_write_tokens: 20_000,
      cache_savings_usd: 0.567,
    },
    ...overrides,
  };
}

function renderGaugeWithTelemetry(
  response: TeamHubRoomContextTelemetryList,
  options?: {
    readonly agentWorking?: boolean;
    readonly liveUsage?: TeamHubUsageUpdatedEvent;
  },
) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on(
    "GET",
    "/v0/rooms/{roomId}/context-telemetry",
    () => response,
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const renderElement = (nextOptions = options) => (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ComposerContextGauge
          agentActorId="actor-agent-1"
          agentWorking={nextOptions?.agentWorking}
          client={runtime.client}
          liveUsage={nextOptions?.liveUsage}
          roomId="room-1"
          tenantId="tenant-1"
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const result = render(renderElement());
  return {
    ...result,
    queryClient,
    rerenderWithOptions: (nextOptions?: {
      readonly agentWorking?: boolean;
      readonly liveUsage?: TeamHubUsageUpdatedEvent;
    }) => result.rerender(renderElement(nextOptions)),
  };
}

function openGaugePopover(roomId = "room-1") {
  fireEvent(
    window,
    new CustomEvent(OPEN_COMPOSER_CONTEXT_GAUGE_EVENT, {
      detail: { roomId },
    }),
  );
}

async function waitForTelemetryLoaded(
  queryClient: QueryClient,
  tenantId = "tenant-1",
  roomId = "room-1",
) {
  await waitFor(() => {
    expect(
      queryClient.getQueryData(roomContextTelemetryQueryKey(tenantId, roomId)),
    ).toBeDefined();
  });
}

describe("Usage Insights & Prompt Cache Telemetry (K7b)", () => {
  afterEach(() => {
    vi.useRealTimers();
    clearSidebarQuotaBadgePreference();
    resetLanguageForTest();
  });

  describe("ComposerContextGauge prompt cache countdown", () => {
    it("hides warning pill outside final 60s for 5m TTL and shows exact remaining time + re-read cost in popover", async () => {
      const expiresAt = new Date(Date.now() + 220_000).toISOString();
      const { queryClient } = renderGaugeWithTelemetry({
        room_id: "room-1",
        items: [
          {
            agent_actor_id: "actor-agent-1",
            runtime_type: "claude",
            model: "claude-sonnet-4-5",
            availability: "exact",
            context_window: 200_000,
            compaction_count: 0,
            instruction_tier: "full",
            is_local: false,
            prompt_cache_expires_at: expiresAt,
            prompt_cache_estimated: false,
            prompt_cache_tokens: 100_000,
            prompt_cache_ttl_seconds: 300,
            last_usage: {
              input: 5_000,
              cache_read: 90_000,
              cache_write: 10_000,
              output: 2_000,
              context_used_tokens: 107_000,
              occupancy_pct: 53.5,
              cache_hit_pct: 85.7,
            },
          },
        ],
      });

      await waitForTelemetryLoaded(queryClient);
      expect(
        screen.queryByTestId("composer-cache-expiry-pill"),
      ).not.toBeInTheDocument();

      openGaugePopover();
      await screen.findByTestId("composer-context-gauge-trigger");
      expect(
        screen.queryByTestId("composer-cache-expiry-pill"),
      ).not.toBeInTheDocument();

      const card = screen.getByTestId("composer-context-prompt-cache-card");
      expect(card).toHaveAttribute("data-estimated", "false");
      expect(card).toHaveTextContent(/Cache 3m \d{2}s left/u);
      expect(card).toHaveTextContent("Exact");
      // 100k tokens * ($3.00 - $0.30) / 1M = $0.27
      expect(
        screen.getByTestId("composer-context-prompt-cache-reread"),
      ).toHaveTextContent("100K cached tokens (~+$0.27 extra if re-read");
    });

    it("distinguishes estimated cache window and omits cost for unknown pricing", async () => {
      const expiresAt = new Date(Date.now() + 180_000).toISOString();
      const { queryClient } = renderGaugeWithTelemetry({
        room_id: "room-1",
        items: [
          {
            agent_actor_id: "actor-agent-1",
            runtime_type: "claude",
            model: "custom-cloud-preview",
            availability: "exact",
            context_window: 200_000,
            compaction_count: 0,
            instruction_tier: "full",
            is_local: false,
            prompt_cache_expires_at: expiresAt,
            prompt_cache_estimated: true,
            prompt_cache_tokens: 48_000,
            prompt_cache_ttl_seconds: 300,
            last_usage: {
              input: 2_000,
              cache_read: 48_000,
              cache_write: 0,
              output: 1_000,
              context_used_tokens: 51_000,
              occupancy_pct: 25.5,
              cache_hit_pct: 96,
            },
          },
        ],
      });

      await waitForTelemetryLoaded(queryClient);
      openGaugePopover();
      await screen.findByTestId("composer-context-gauge-trigger");
      const card = screen.getByTestId("composer-context-prompt-cache-card");
      expect(card).toHaveAttribute("data-estimated", "true");
      expect(card).toHaveTextContent(/Cache ~[23]m/u);
      expect(card).toHaveTextContent("Estimated");
      const reread = screen.getByTestId("composer-context-prompt-cache-reread");
      expect(reread).toHaveTextContent("48K cached tokens will re-read");
      expect(reread.textContent).not.toContain("$");
      expect(reread.textContent).not.toContain("NaN");
    });

    it("reveals amber warning pill in final 60s (5m TTL) and collapses automatically upon expiry", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-26T12:00:00Z"));
      const expiresAt = new Date("2026-12-26T12:00:45Z").toISOString();

      renderGaugeWithTelemetry({
        room_id: "room-1",
        items: [
          {
            agent_actor_id: "actor-agent-1",
            runtime_type: "claude",
            model: "claude-sonnet-4-5",
            availability: "exact",
            context_window: 200_000,
            compaction_count: 0,
            instruction_tier: "full",
            is_local: false,
            prompt_cache_expires_at: expiresAt,
            prompt_cache_estimated: true,
            prompt_cache_tokens: 60_000,
            prompt_cache_ttl_seconds: 300,
            last_usage: {
              input: 2_000,
              cache_read: 60_000,
              cache_write: 0,
              output: 1_000,
              context_used_tokens: 63_000,
              occupancy_pct: 31.5,
              cache_hit_pct: 96.8,
            },
          },
        ],
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });

      const pill = screen.getByTestId("composer-cache-expiry-pill");
      expect(pill).toHaveTextContent("~45s");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(46_000);
      });

      expect(
        screen.queryByTestId("composer-cache-expiry-pill"),
      ).not.toBeInTheDocument();
    });

    it("uses 5-minute warning window for 1-hour cache TTL", async () => {
      const expiresAt = new Date(Date.now() + 240_000).toISOString();
      renderGaugeWithTelemetry({
        room_id: "room-1",
        items: [
          {
            agent_actor_id: "actor-agent-1",
            runtime_type: "claude",
            model: "claude-sonnet-4-5",
            availability: "exact",
            context_window: 200_000,
            compaction_count: 0,
            instruction_tier: "full",
            is_local: false,
            prompt_cache_expires_at: expiresAt,
            prompt_cache_estimated: false,
            prompt_cache_tokens: 80_000,
            prompt_cache_ttl_seconds: 3600,
            last_usage: {
              input: 4_000,
              cache_read: 80_000,
              cache_write: 0,
              output: 1_000,
              context_used_tokens: 85_000,
              occupancy_pct: 42.5,
              cache_hit_pct: 95.2,
            },
          },
        ],
      });

      const pill = await screen.findByTestId("composer-cache-expiry-pill");
      expect(pill).toHaveAttribute("data-estimated", "false");
      expect(pill).toHaveTextContent(/[34]m/u);
    });

    it("omits prompt cache countdown completely for local models", async () => {
      const expiresAt = new Date(Date.now() + 45_000).toISOString();
      const { queryClient } = renderGaugeWithTelemetry({
        room_id: "room-1",
        items: [
          {
            agent_actor_id: "actor-agent-1",
            runtime_type: "pi",
            model: "localmodels-lib-omlx-qwen/qwen3-32b",
            availability: "exact",
            context_window: 32_768,
            compaction_count: 0,
            instruction_tier: "minimal",
            is_local: true,
            prompt_cache_expires_at: expiresAt,
            prompt_cache_estimated: true,
            prompt_cache_tokens: 12_000,
            prompt_cache_ttl_seconds: 300,
            last_usage: {
              input: 2_000,
              cache_read: 12_000,
              cache_write: 0,
              output: 1_000,
              context_used_tokens: 15_000,
              occupancy_pct: 45.8,
              cache_hit_pct: 85.7,
            },
          },
        ],
      });

      await waitForTelemetryLoaded(queryClient);
      expect(screen.queryByTestId("composer-context-gauge")).toBeNull();
      expect(
        screen.queryByTestId("composer-cache-expiry-pill"),
      ).not.toBeInTheDocument();
      openGaugePopover();
      await screen.findByTestId("composer-context-gauge-trigger");
      expect(
        screen.queryByTestId("composer-cache-expiry-pill"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("composer-context-prompt-cache-card"),
      ).not.toBeInTheDocument();
    });

    it("immediately clears stale warm-cache countdown on zero-cache or local/unknown live usage events", async () => {
      const expiresAt = new Date(Date.now() + 45_000).toISOString();
      const warmTelemetry: TeamHubRoomContextTelemetryList = {
        room_id: "room-1",
        items: [
          {
            agent_actor_id: "actor-agent-1",
            runtime_type: "claude",
            model: "claude-sonnet-4-5",
            availability: "exact",
            context_window: 200_000,
            compaction_count: 0,
            instruction_tier: "full",
            is_local: false,
            prompt_cache_expires_at: expiresAt,
            prompt_cache_estimated: false,
            prompt_cache_tokens: 90_000,
            prompt_cache_ttl_seconds: 300,
            last_usage: {
              input: 5_000,
              cache_read: 90_000,
              cache_write: 0,
              output: 1_500,
              context_used_tokens: 96_500,
              occupancy_pct: 48.25,
              cache_hit_pct: 94.7,
            },
          },
        ],
      };

      const { rerenderWithOptions } = renderGaugeWithTelemetry(warmTelemetry);
      const trigger = await screen.findByTestId(
        "composer-context-gauge-trigger",
      );
      expect(
        screen.getByTestId("composer-cache-expiry-pill"),
      ).toBeInTheDocument();
      fireEvent.click(trigger);
      expect(
        screen.getByTestId("composer-context-prompt-cache-card"),
      ).toBeInTheDocument();

      // Case 1: Subsequent live usage event with cache_read=0 & cache_write=0
      // clears stale countdown while active AND when idle.
      const zeroCacheLiveUsage: TeamHubUsageUpdatedEvent = {
        type: "usage.updated",
        model: "claude-sonnet-4-5",
        is_local: false,
        request_count: 1,
        tool_count: 0,
        tool_error_count: 0,
        tool_total_ms: 0,
        responded_at_unix_ms: Date.now(),
        last_usage: {
          input: 12_000,
          cache_read: 0,
          cache_write: 0,
          output: 2_000,
        },
        cumulative_usage: {
          input: 17_000,
          cache_read: 90_000,
          cache_write: 0,
          output: 3_500,
        },
      };
      rerenderWithOptions({
        agentWorking: true,
        liveUsage: zeroCacheLiveUsage,
      });
      expect(
        screen.queryByTestId("composer-cache-expiry-pill"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("composer-context-prompt-cache-card"),
      ).not.toBeInTheDocument();

      rerenderWithOptions({
        agentWorking: false,
        liveUsage: zeroCacheLiveUsage,
      });
      expect(
        screen.queryByTestId("composer-cache-expiry-pill"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("composer-context-prompt-cache-card"),
      ).not.toBeInTheDocument();

      // Restore warm state (no live event), then switch to a local model live usage event.
      rerenderWithOptions({});
      expect(
        screen.getByTestId("composer-cache-expiry-pill"),
      ).toBeInTheDocument();

      const localModelLiveUsage: TeamHubUsageUpdatedEvent = {
        type: "usage.updated",
        is_local: true,
        request_count: 1,
        tool_count: 0,
        tool_error_count: 0,
        tool_total_ms: 0,
        responded_at_unix_ms: Date.now(),
        last_usage: {
          input: 4_000,
          cache_read: 40_000,
          cache_write: 0,
          output: 1_000,
        },
        cumulative_usage: {
          input: 9_000,
          cache_read: 130_000,
          cache_write: 0,
          output: 2_500,
        },
      };
      rerenderWithOptions({
        agentWorking: true,
        liveUsage: localModelLiveUsage,
      });
      expect(
        screen.queryByTestId("composer-cache-expiry-pill"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("composer-context-prompt-cache-card"),
      ).not.toBeInTheDocument();
    });

    it("clears stale warm-cache countdown on active zero-context, over-window, and untrusted live events", async () => {
      const expiresAt = new Date(Date.now() + 45_000).toISOString();
      const warmTelemetry: TeamHubRoomContextTelemetryList = {
        room_id: "room-1",
        items: [
          {
            agent_actor_id: "actor-agent-1",
            runtime_type: "claude",
            model: "claude-sonnet-4-5",
            availability: "exact",
            context_window: 200_000,
            compaction_count: 0,
            instruction_tier: "full",
            is_local: false,
            prompt_cache_expires_at: expiresAt,
            prompt_cache_estimated: false,
            prompt_cache_tokens: 90_000,
            prompt_cache_ttl_seconds: 300,
            last_usage: {
              input: 5_000,
              cache_read: 90_000,
              cache_write: 0,
              output: 1_500,
              context_used_tokens: 96_500,
              occupancy_pct: 48.25,
              cache_hit_pct: 94.7,
            },
          },
        ],
      };

      const { rerenderWithOptions, unmount } =
        renderGaugeWithTelemetry(warmTelemetry);
      const trigger = await screen.findByTestId(
        "composer-context-gauge-trigger",
      );
      expect(
        screen.getByTestId("composer-cache-expiry-pill"),
      ).toBeInTheDocument();
      fireEvent.click(trigger);
      expect(
        screen.getByTestId("composer-context-prompt-cache-card"),
      ).toBeInTheDocument();

      // 1. Active zero-context live event clears warm countdown immediately.
      rerenderWithOptions({
        agentWorking: true,
        liveUsage: {
          type: "usage.updated",
          model: "claude-sonnet-4-5",
          is_local: false,
          request_count: 1,
          tool_count: 0,
          tool_error_count: 0,
          tool_total_ms: 0,
          responded_at_unix_ms: Date.now(),
          last_usage: { input: 0, cache_read: 0, cache_write: 0, output: 0 },
          cumulative_usage: {
            input: 5_000,
            cache_read: 90_000,
            cache_write: 0,
            output: 1_500,
          },
        },
      });
      expect(
        screen.queryByTestId("composer-cache-expiry-pill"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("composer-context-prompt-cache-card"),
      ).not.toBeInTheDocument();

      // Restore warm state, then send an over-window live event (> 200k window).
      rerenderWithOptions({});
      expect(
        screen.getByTestId("composer-cache-expiry-pill"),
      ).toBeInTheDocument();
      rerenderWithOptions({
        agentWorking: true,
        liveUsage: {
          type: "usage.updated",
          model: "claude-sonnet-4-5",
          is_local: false,
          request_count: 1,
          tool_count: 0,
          tool_error_count: 0,
          tool_total_ms: 0,
          responded_at_unix_ms: Date.now(),
          last_usage: {
            input: 160_000,
            cache_read: 90_000,
            cache_write: 0,
            output: 5_000,
          },
          cumulative_usage: {
            input: 165_000,
            cache_read: 180_000,
            cache_write: 0,
            output: 6_500,
          },
        },
      });
      expect(
        screen.queryByTestId("composer-cache-expiry-pill"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("composer-context-prompt-cache-card"),
      ).not.toBeInTheDocument();
      unmount();

      // 3. Untrusted ACP multi-tool live event clears warm countdown immediately.
      const warmAcpTelemetry: TeamHubRoomContextTelemetryList = {
        room_id: "room-1",
        items: [
          {
            agent_actor_id: "actor-agent-1",
            runtime_type: "antigravity",
            model: "claude-sonnet-4-5",
            availability: "exact",
            context_window: 200_000,
            compaction_count: 0,
            instruction_tier: "full",
            is_local: false,
            prompt_cache_expires_at: expiresAt,
            prompt_cache_estimated: true,
            prompt_cache_tokens: 70_000,
            prompt_cache_ttl_seconds: 300,
            last_usage: {
              input: 5_000,
              cache_read: 70_000,
              cache_write: 0,
              output: 1_500,
              context_used_tokens: 76_500,
              occupancy_pct: 38.25,
              cache_hit_pct: 93.3,
            },
          },
        ],
      };
      const acpRender = renderGaugeWithTelemetry(warmAcpTelemetry);
      const acpTrigger = await screen.findByTestId(
        "composer-context-gauge-trigger",
      );
      expect(
        screen.getByTestId("composer-cache-expiry-pill"),
      ).toBeInTheDocument();
      fireEvent.click(acpTrigger);
      expect(
        screen.getByTestId("composer-context-prompt-cache-card"),
      ).toBeInTheDocument();

      acpRender.rerenderWithOptions({
        agentWorking: true,
        liveUsage: {
          type: "usage.updated",
          model: "claude-sonnet-4-5",
          is_local: false,
          request_count: 2,
          tool_count: 4,
          tool_error_count: 0,
          tool_total_ms: 250,
          responded_at_unix_ms: Date.now(),
          last_usage: {
            input: 12_000,
            cache_read: 80_000,
            cache_write: 0,
            output: 2_000,
          },
          cumulative_usage: {
            input: 17_000,
            cache_read: 150_000,
            cache_write: 0,
            output: 3_500,
          },
        },
      });
      expect(
        screen.queryByTestId("composer-cache-expiry-pill"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("composer-context-prompt-cache-card"),
      ).not.toBeInTheDocument();
    });
    it("honors explicit zero prompt_cache_tokens without substituting a positive cached fallback", () => {
      const expiresAt = "2026-12-26T12:05:00.000Z";
      const baseEntry: TeamHubRoomAgentContextTelemetry = {
        agent_actor_id: "actor-claude",
        availability: "exact",
        compaction_count: 0,
        instruction_tier: "full",
        is_local: false,
        model: "claude-sonnet-4-5",
        runtime_type: "claude",
        last_usage: {
          input: 1_000,
          cache_read: 20_000,
          cache_write: 4_000,
          output: 500,
          context_used_tokens: 25_500,
        },
        prompt_cache_expires_at: expiresAt,
        prompt_cache_estimated: false,
        prompt_cache_tokens: 0,
        prompt_cache_ttl_seconds: 300,
      };
      // Explicit 0 must NOT fall back to last_usage.cache_read + cache_write (24_000).
      expect(resolvePromptCacheStateFromEntry(baseEntry)).toBeNull();

      // Omitted prompt_cache_tokens still derives 24_000 from last_usage.
      const omittedState = resolvePromptCacheStateFromEntry({
        ...baseEntry,
        prompt_cache_tokens: undefined,
      });
      expect(omittedState?.tokens).toBe(24_000);

      // Live usage.updated with explicit prompt_cache_tokens: 0 clears instead of substituting 24_000.
      const baseLiveUsage: TeamHubUsageUpdatedEvent = {
        type: "usage.updated",
        model: "claude-sonnet-4-5",
        is_local: false,
        cumulative_usage: {
          input: 1_000,
          cache_read: 20_000,
          cache_write: 4_000,
          output: 500,
        },
        last_usage: {
          input: 1_000,
          cache_read: 20_000,
          cache_write: 4_000,
          output: 500,
        },
        request_count: 1,
        tool_count: 0,
        tool_error_count: 0,
        tool_total_ms: 0,
        prompt_cache_expires_at: expiresAt,
        prompt_cache_estimated: false,
        prompt_cache_ttl_seconds: 300,
      };
      const livePatchZero = resolveLivePromptCacheFields(baseEntry, {
        ...baseLiveUsage,
        prompt_cache_tokens: 0,
      });
      expect(livePatchZero).toEqual(CLEARED_PROMPT_CACHE_FIELDS);

      // Omitted live prompt_cache_tokens still falls back to 24_000.
      const livePatchOmitted = resolveLivePromptCacheFields(
        baseEntry,
        baseLiveUsage,
      );
      expect(livePatchOmitted.prompt_cache_tokens).toBe(24_000);
    });
  });

  describe("UsageTelemetryView 53-week heatmap, 5-way composition & null guards", () => {
    it("renders 371-day heatmap with interactive tooltip, 5-way composition, and honest savings", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", () =>
        makeRichSummary(),
      );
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

      const heatmap = await screen.findByTestId("usage-activity-heatmap");
      const cells = screen.getAllByTestId("usage-heatmap-cell");
      expect(cells).toHaveLength(371);

      const lastCell = cells[cells.length - 1]!;
      fireEvent.mouseEnter(lastCell);
      expect(screen.getByTestId("usage-heatmap-tooltip")).toHaveTextContent(
        /6 runs · 42\.8K tokens · \$1\.42/u,
      );
      expect(heatmap).toBeInTheDocument();

      expect(screen.getByTestId("usage-composition-input")).toHaveTextContent(
        "45K",
      );
      // Output card shows non-reasoning output (35K - 12K = 23K) so 5-way shares
      // are mutually exclusive with zero double counting.
      expect(screen.getByTestId("usage-composition-output")).toHaveTextContent(
        "23K",
      );
      expect(
        screen.getByTestId("usage-composition-reasoning"),
      ).toHaveTextContent("12K");
      expect(
        screen.getByTestId("usage-composition-cache_read"),
      ).toHaveTextContent("210K");
      expect(
        screen.getByTestId("usage-composition-cache_write"),
      ).toHaveTextContent("20K");
      expect(
        screen.getByTestId("usage-cache-savings-amount"),
      ).toHaveTextContent("$0.57");

      // Sum of the five displayed shares must be exactly 100% with reasoning > 0.
      const shareIds = [
        "usage-composition-share-input",
        "usage-composition-share-output",
        "usage-composition-share-reasoning",
        "usage-composition-share-cache_read",
        "usage-composition-share-cache_write",
      ] as const;
      const shareSum = shareIds.reduce((acc, testId) => {
        const text = screen.getByTestId(testId).textContent ?? "";
        const match = /^(\d+)%$/u.exec(text.trim());
        return acc + (match ? Number(match[1]) : 0);
      }, 0);
      expect(shareSum).toBe(100);
    });

    it("keeps 5-way token composition shares strictly <= 100% without double counting reasoning tokens", () => {
      render(
        <TokenCompositionCard
          composition={{
            input_tokens: 146,
            output_tokens: 562,
            reasoning_tokens: 416,
            cache_read_tokens: 146,
            cache_write_tokens: 146,
            cache_savings_usd: null,
          }}
        />,
      );

      expect(screen.getByTestId("usage-composition-output")).toHaveTextContent(
        "146",
      );
      expect(
        screen.getByTestId("usage-composition-reasoning"),
      ).toHaveTextContent("416");
      const shareIds = [
        "usage-composition-share-input",
        "usage-composition-share-output",
        "usage-composition-share-reasoning",
        "usage-composition-share-cache_read",
        "usage-composition-share-cache_write",
      ] as const;
      const shares = shareIds.map((testId) => {
        const text = screen.getByTestId(testId).textContent ?? "";
        const match = /^(\d+)%$/u.exec(text.trim());
        return match ? Number(match[1]) : 0;
      });
      const totalShare = shares.reduce((a, b) => a + b, 0);
      expect(totalShare).toBe(100);
    });

    it("never displays 100% alongside non-zero <1% buckets in 5-way composition shares", () => {
      const shareIds = [
        "usage-composition-share-input",
        "usage-composition-share-output",
        "usage-composition-share-reasoning",
        "usage-composition-share-cache_read",
        "usage-composition-share-cache_write",
      ] as const;

      const cases = [
        {
          input_tokens: 9_999,
          output_tokens: 1,
          reasoning_tokens: 1,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          cache_savings_usd: null,
          expected: ["99%", "0%", "<1%", "0%", "0%"],
        },
        {
          input_tokens: 9_998,
          output_tokens: 1,
          reasoning_tokens: 1,
          cache_read_tokens: 1,
          cache_write_tokens: 0,
          cache_savings_usd: null,
          expected: ["99%", "0%", "<1%", "<1%", "0%"],
        },
        {
          input_tokens: 5_000,
          output_tokens: 5_000,
          reasoning_tokens: 1,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          cache_savings_usd: null,
          expected: ["50%", "49%", "<1%", "0%", "0%"],
        },
      ] as const;

      for (const tc of cases) {
        const { unmount } = render(
          <TokenCompositionCard
            composition={{
              input_tokens: tc.input_tokens,
              output_tokens: tc.output_tokens,
              reasoning_tokens: tc.reasoning_tokens,
              cache_read_tokens: tc.cache_read_tokens,
              cache_write_tokens: tc.cache_write_tokens,
              cache_savings_usd: tc.cache_savings_usd,
            }}
          />,
        );
        const displayed = shareIds.map(
          (id) => screen.getByTestId(id).textContent?.trim() ?? "",
        );
        expect(displayed).toEqual(tc.expected);
        expect(displayed).not.toContain("100%");
        const integerSum = displayed.reduce((acc, label) => {
          const match = /^(\d+)%$/u.exec(label);
          return acc + (match ? Number(match[1]) : 0);
        }, 0);
        expect(integerSum).toBeLessThanOrEqual(99);
        unmount();
      }
    });

    it("renders honest unavailable savings when cache_savings_usd is null and guards malformed payloads", async () => {
      expect(
        normalizeActivityHeatmap([
          null,
          42,
          { date: "" },
          { date: "2026-12-26", tokens: -5, level: 99 },
        ]),
      ).toEqual([
        {
          date: "2026-12-26",
          tokens: 0,
          runs: 0,
          estimated_cost_usd: 0,
          level: 4,
        },
      ]);
      expect(normalizeTokenComposition(null)).toBeNull();

      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", () =>
        makeRichSummary({
          activity_heatmap:
            null as unknown as TeamHubTenantUsageSummary["activity_heatmap"],
          token_composition: {
            input_tokens: 10_000,
            output_tokens: 5_000,
            reasoning_tokens: 0,
            cache_read_tokens: 40_000,
            cache_write_tokens: 0,
            cache_savings_usd: null,
          },
        }),
      );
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

      expect(
        await screen.findByTestId("usage-cache-savings-unavailable"),
      ).toHaveTextContent("Pricing unavailable for active models");
      expect(
        screen.queryByTestId("usage-activity-heatmap"),
      ).not.toBeInTheDocument();
    });
  });

  describe("Opt-in 4-mode sidebar quota tail", () => {
    it("defaults to off with zero rendered DOM and updates cleanly across all 4 modes", async () => {
      expect(readSidebarQuotaBadgeMode()).toBe("off");

      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", () =>
        makeRichSummary(),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers",
        () => ({
          items: [
            {
              computer_id: "comp-1",
              display_name: "Studio Mac",
              status: "online",
            },
          ],
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/antigravity-accounts",
        () => ({
          computer_id: "comp-1",
          viewer_is_owner: true,
          source: "orca",
          orca_installed: true,
          storage_mode: "orca",
          current_account: { present: true, storage_mode: "orca" },
          accounts: [
            {
              id: "acct-1",
              display_name: "Primary",
              is_active: true,
              quota_buckets: [
                { id: "b1", bucket: "gemini", window: "5h", used_percent: 34 },
                { id: "b2", bucket: "3p", window: "weekly", used_percent: 82 },
              ],
            },
          ],
        }),
      );

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <SidebarQuotaTailSetting />
              <SidebarQuotaTail tenantId="tenant-1" />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      // Default OFF renders zero badge DOM.
      expect(screen.getByTestId("sidebar-quota-option-off")).toHaveAttribute(
        "aria-checked",
        "true",
      );
      expect(
        screen.queryByTestId("sidebar-quota-tail"),
      ).not.toBeInTheDocument();

      // Switch to today_tokens.
      fireEvent.click(screen.getByTestId("sidebar-quota-option-today_tokens"));
      expect(readSidebarQuotaBadgeMode()).toBe("today_tokens");
      await waitFor(() => {
        expect(screen.getByTestId("sidebar-quota-tail")).toHaveTextContent(
          "42.8K",
        );
      });

      // Switch to today_cost.
      fireEvent.click(screen.getByTestId("sidebar-quota-option-today_cost"));
      expect(readSidebarQuotaBadgeMode()).toBe("today_cost");
      await waitFor(() => {
        expect(screen.getByTestId("sidebar-quota-tail")).toHaveTextContent(
          "$1.42",
        );
      });

      // Switch to tightest_plan_limit.
      fireEvent.click(
        screen.getByTestId("sidebar-quota-option-tightest_plan_limit"),
      );
      expect(readSidebarQuotaBadgeMode()).toBe("tightest_plan_limit");
      await waitFor(() => {
        expect(screen.getByTestId("sidebar-quota-tail")).toHaveTextContent(
          "82%",
        );
      });

      // Switch back to off -> disappears cleanly.
      writeSidebarQuotaBadgeMode("off");
      await waitFor(() => {
        expect(
          screen.queryByTestId("sidebar-quota-tail"),
        ).not.toBeInTheDocument();
      });
    });

    it("renders honest unavailable states (never fake zeros or inactive first-account fallback)", async () => {
      // 1. Request failure for today_tokens / today_cost renders "—" (not "0" / "$0").
      const errorRuntime = createTestTeamHubRuntime();
      errorRuntime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/usage-summary",
        () =>
          new Response(JSON.stringify({ message: "boom" }), { status: 500 }),
      );
      writeSidebarQuotaBadgeMode("today_tokens");
      const errorQueryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const errorView = render(
        <QueryClientProvider client={errorQueryClient}>
          <TeamHubRuntimeProvider runtime={errorRuntime}>
            <MemoryRouter>
              <SidebarQuotaTail tenantId="tenant-1" />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      await waitFor(() => {
        const tail = screen.getByTestId("sidebar-quota-tail");
        expect(tail).toHaveAttribute("data-state", "unavailable");
        expect(tail).toHaveTextContent("—");
      });
      errorView.unmount();

      // 2. Legacy server without activity_heatmap: today_cost renders "—" instead of fake "$0".
      const legacyRuntime = createTestTeamHubRuntime();
      const todayUtc = new Date().toISOString().slice(0, 10);
      legacyRuntime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/usage-summary",
        () =>
          makeRichSummary({
            activity_heatmap: undefined,
            daily: [
              {
                date: todayUtc,
                local_tokens: 1_000,
                cloud_cached_tokens: 2_000,
                cloud_uncached_tokens: 500,
                output_tokens: 200,
                runs: 1,
                failures: 0,
                compactions: 0,
              },
            ],
          }),
      );
      writeSidebarQuotaBadgeMode("today_cost");
      const legacyQueryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const legacyView = render(
        <QueryClientProvider client={legacyQueryClient}>
          <TeamHubRuntimeProvider runtime={legacyRuntime}>
            <MemoryRouter>
              <SidebarQuotaTail tenantId="tenant-1" />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      await waitFor(() => {
        const tail = screen.getByTestId("sidebar-quota-tail");
        expect(tail).toHaveAttribute("data-state", "unavailable");
        expect(tail).toHaveTextContent("—");
      });
      legacyView.unmount();

      // 3. tightest_plan_limit with ONLY inactive accounts renders "—" (never falls back to accounts[0]).
      const inactiveRuntime = createTestTeamHubRuntime();
      inactiveRuntime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers",
        () => ({
          items: [
            {
              computer_id: "comp-1",
              display_name: "Studio Mac",
              status: "online",
            },
          ],
        }),
      );
      inactiveRuntime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/antigravity-accounts",
        () => ({
          computer_id: "comp-1",
          viewer_is_owner: true,
          source: "orca",
          orca_installed: true,
          storage_mode: "orca",
          current_account: { present: false, storage_mode: "orca" },
          accounts: [
            {
              id: "acct-inactive",
              display_name: "Old Inactive Account",
              is_active: false,
              quota_buckets: [
                { id: "b1", bucket: "3p", window: "weekly", used_percent: 91 },
              ],
            },
          ],
        }),
      );
      writeSidebarQuotaBadgeMode("tightest_plan_limit");
      const inactiveQueryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <QueryClientProvider client={inactiveQueryClient}>
          <TeamHubRuntimeProvider runtime={inactiveRuntime}>
            <MemoryRouter>
              <SidebarQuotaTail tenantId="tenant-1" />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      await waitFor(() => {
        const tail = screen.getByTestId("sidebar-quota-tail");
        expect(tail).toHaveAttribute("data-state", "unavailable");
        expect(tail).toHaveTextContent("—");
        expect(tail).not.toHaveTextContent("91%");
      });
    });

    it("invalidates sidebar usage on run completion signals and refreshes cleanly across UTC midnight rollover", async () => {
      let signalListener: ((signal: TeamHubEventSignal) => void) | undefined;
      const unsubscribeSpy = vi.fn();
      const baseRuntime = createTestTeamHubRuntime();
      let requestCount = 0;
      baseRuntime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/usage-summary",
        () => {
          requestCount += 1;
          const todayUtc = new Date().toISOString().slice(0, 10);
          const days = makeHeatmapDays(7, todayUtc);
          days[days.length - 1] = {
            ...days[days.length - 1]!,
            tokens: requestCount === 1 ? 10_000 : 25_000,
          };
          return makeRichSummary({ activity_heatmap: days });
        },
      );
      const runtime = {
        ...baseRuntime,
        events: {
          ...baseRuntime.events,
          subscribeSignals: vi.fn(
            (listener: (signal: TeamHubEventSignal) => void) => {
              signalListener = listener;
              return unsubscribeSpy;
            },
          ),
        },
      };

      writeSidebarQuotaBadgeMode("today_tokens");
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
      const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");

      const view = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <SidebarQuotaTail tenantId="tenant-1" />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId("sidebar-quota-tail")).toHaveTextContent(
          "10K",
        );
      });

      // Emit a run-status invalidation signal -> triggers live refetch.
      act(() => {
        signalListener?.({
          type: "resource.invalidated",
          hint: {
            resource: "room-run-status",
            tenant_id: "tenant-1",
            id: "room-1",
          },
        });
      });

      await waitFor(() => {
        expect(screen.getByTestId("sidebar-quota-tail")).toHaveTextContent(
          "25K",
        );
      });
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ["teamhub", "tenant-1", "usage-summary"],
      });

      // Unmount cleans up both the signal subscription and UTC midnight timer.
      view.unmount();
      expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
      expect(clearTimeoutSpy).toHaveBeenCalled();
      clearTimeoutSpy.mockRestore();
    });

    it("triggers UTC midnight rollover timer to invalidate usage across UTC day boundary and cleans up on unmount", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-12-28T23:59:58.000Z"));
        const runtime = createTestTeamHubRuntime();
        runtime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", () =>
          makeRichSummary({
            activity_heatmap: makeHeatmapDays(7, "2026-12-29"),
          }),
        );
        writeSidebarQuotaBadgeMode("today_tokens");
        const queryClient = new QueryClient({
          defaultOptions: { queries: { retry: false } },
        });
        const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

        const view = render(
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter>
                <SidebarQuotaTail tenantId="tenant-1" />
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        );

        expect(invalidateSpy).not.toHaveBeenCalled();
        await act(async () => {
          vi.advanceTimersByTime(3_000);
        });
        expect(invalidateSpy).toHaveBeenCalledWith({
          queryKey: ["teamhub", "tenant-1", "usage-summary"],
        });

        const callsBeforeUnmount = invalidateSpy.mock.calls.length;
        view.unmount();
        await act(async () => {
          vi.advanceTimersByTime(86_400_000);
        });
        expect(invalidateSpy.mock.calls.length).toBe(callsBeforeUnmount);
      } finally {
        vi.useRealTimers();
      }
    });

    it("preserves null for missing metrics on dated rows (unavailable) while rendering genuine zero as 0", async () => {
      const todayUtc = new Date().toISOString().slice(0, 10);
      expect(
        normalizeActivityHeatmapMetrics([
          { date: todayUtc, runs: 2 },
          {
            date: "2026-12-25",
            tokens: 0,
            runs: 0,
            estimated_cost_usd: 0,
            level: 0,
          },
        ]),
      ).toEqual([
        {
          date: todayUtc,
          tokens: null,
          runs: 2,
          estimated_cost_usd: null,
          level: 0,
        },
        {
          date: "2026-12-25",
          tokens: 0,
          runs: 0,
          estimated_cost_usd: 0,
          level: 0,
        },
      ]);
      expect(
        normalizeDailyBucketMetrics([
          { date: todayUtc },
          {
            date: "2026-12-25",
            local_tokens: 0,
            cloud_cached_tokens: 0,
            cloud_uncached_tokens: 0,
            output_tokens: 0,
            runs: 0,
            compactions: 0,
            failures: 0,
          },
        ]),
      ).toEqual([
        {
          date: todayUtc,
          local_tokens: null,
          cloud_cached_tokens: null,
          cloud_uncached_tokens: null,
          output_tokens: null,
          runs: null,
          compactions: null,
          failures: null,
        },
        {
          date: "2026-12-25",
          local_tokens: 0,
          cloud_cached_tokens: 0,
          cloud_uncached_tokens: 0,
          output_tokens: 0,
          runs: 0,
          compactions: 0,
          failures: 0,
        },
      ]);

      // 1. Dated row with omitted tokens/cost renders honest "—" (unavailable).
      const missingRuntime = createTestTeamHubRuntime();
      missingRuntime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/usage-summary",
        () =>
          makeRichSummary({
            activity_heatmap: [
              { date: todayUtc, runs: 1, level: 0 },
            ] as unknown as TeamHubTenantUsageSummary["activity_heatmap"],
            daily: [
              { date: todayUtc },
            ] as unknown as TeamHubTenantUsageSummary["daily"],
          }),
      );
      writeSidebarQuotaBadgeMode("today_tokens");
      const missingQueryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const missingView = render(
        <QueryClientProvider client={missingQueryClient}>
          <TeamHubRuntimeProvider runtime={missingRuntime}>
            <MemoryRouter>
              <SidebarQuotaTail tenantId="tenant-1" />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      await waitFor(() => {
        const tail = screen.getByTestId("sidebar-quota-tail");
        expect(tail).toHaveAttribute("data-state", "unavailable");
        expect(tail).toHaveTextContent("—");
      });
      missingView.unmount();

      // 2. Genuine zero row renders "0" (ready).
      const zeroRuntime = createTestTeamHubRuntime();
      zeroRuntime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", () =>
        makeRichSummary({
          activity_heatmap: [
            {
              date: todayUtc,
              tokens: 0,
              runs: 0,
              estimated_cost_usd: 0,
              level: 0,
            },
          ],
        }),
      );
      writeSidebarQuotaBadgeMode("today_tokens");
      const zeroQueryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <QueryClientProvider client={zeroQueryClient}>
          <TeamHubRuntimeProvider runtime={zeroRuntime}>
            <MemoryRouter>
              <SidebarQuotaTail tenantId="tenant-1" />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      await waitFor(() => {
        const tail = screen.getByTestId("sidebar-quota-tail");
        expect(tail).toHaveAttribute("data-state", "ready");
        expect(tail).toHaveTextContent("0");
      });
    });

    it("rejects fractional integer counts (0.25) as unavailable instead of ready 0 while preserving fractional USD costs", async () => {
      const todayUtc = new Date().toISOString().slice(0, 10);

      // Normalizer rejects fractional integer counts on both heatmap & daily buckets while keeping fractional USD.
      expect(
        normalizeActivityHeatmapMetrics([
          {
            date: todayUtc,
            tokens: 0.25,
            runs: 1.5,
            estimated_cost_usd: 0.25,
            level: 1,
          },
        ]),
      ).toEqual([
        {
          date: todayUtc,
          tokens: null,
          runs: null,
          estimated_cost_usd: 0.25,
          level: 1,
        },
      ]);
      expect(
        normalizeDailyBucketMetrics([
          {
            date: todayUtc,
            local_tokens: 0.25,
            cloud_cached_tokens: 0,
            cloud_uncached_tokens: 0,
            output_tokens: 0,
            runs: 1,
            compactions: 0,
            failures: 0,
          },
        ]),
      ).toEqual([
        {
          date: todayUtc,
          local_tokens: null,
          cloud_cached_tokens: 0,
          cloud_uncached_tokens: 0,
          output_tokens: 0,
          runs: 1,
          compactions: 0,
          failures: 0,
        },
      ]);

      // 1. Heatmap fractional 0.25 token count -> today_tokens renders unavailable "—" (never ready "0").
      const heatmapFracRuntime = createTestTeamHubRuntime();
      heatmapFracRuntime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/usage-summary",
        () =>
          makeRichSummary({
            activity_heatmap: [
              {
                date: todayUtc,
                tokens: 0.25,
                runs: 1,
                estimated_cost_usd: 0.25,
                level: 1,
              },
            ],
            daily: [],
          }),
      );
      writeSidebarQuotaBadgeMode("today_tokens");
      const heatmapFracQueryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const heatmapView = render(
        <QueryClientProvider client={heatmapFracQueryClient}>
          <TeamHubRuntimeProvider runtime={heatmapFracRuntime}>
            <MemoryRouter>
              <SidebarQuotaTail tenantId="tenant-1" />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      await waitFor(() => {
        const tail = screen.getByTestId("sidebar-quota-tail");
        expect(tail).toHaveAttribute("data-state", "unavailable");
        expect(tail).toHaveTextContent("—");
      });

      // Fractional USD cost (0.25) on the exact same heatmap row still renders ready "$0.25".
      act(() => {
        writeSidebarQuotaBadgeMode("today_cost");
      });
      await waitFor(() => {
        const tail = screen.getByTestId("sidebar-quota-tail");
        expect(tail).toHaveAttribute("data-state", "ready");
        expect(tail).toHaveTextContent("$0.25");
      });
      heatmapView.unmount();

      // 2. Daily fractional 0.25 token component with other components 0 -> today_tokens renders unavailable "—" (never ready "0").
      const dailyFracRuntime = createTestTeamHubRuntime();
      dailyFracRuntime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/usage-summary",
        () =>
          makeRichSummary({
            activity_heatmap: undefined,
            daily: [
              {
                date: todayUtc,
                local_tokens: 0.25,
                cloud_cached_tokens: 0,
                cloud_uncached_tokens: 0,
                output_tokens: 0,
                runs: 1,
                compactions: 0,
                failures: 0,
              },
            ],
          }),
      );
      writeSidebarQuotaBadgeMode("today_tokens");
      const dailyFracQueryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <QueryClientProvider client={dailyFracQueryClient}>
          <TeamHubRuntimeProvider runtime={dailyFracRuntime}>
            <MemoryRouter>
              <SidebarQuotaTail tenantId="tenant-1" />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      await waitFor(() => {
        const tail = screen.getByTestId("sidebar-quota-tail");
        expect(tail).toHaveAttribute("data-state", "unavailable");
        expect(tail).toHaveTextContent("—");
      });
    });

    it("refreshes UTC day immediately when switching from tightest_plan_limit into today_tokens after UTC midnight", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-12-28T23:59:50.000Z"));
        const runtime = createTestTeamHubRuntime();
        runtime.server.on(
          "GET",
          "/v0/tenants/{tenantId}/local-computers",
          () => ({ items: [] }),
        );
        runtime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", () =>
          makeRichSummary({
            activity_heatmap: [
              {
                date: "2026-12-28",
                tokens: 11_000,
                runs: 2,
                estimated_cost_usd: 0.4,
                level: 2,
              },
              {
                date: "2026-12-29",
                tokens: 42_000,
                runs: 5,
                estimated_cost_usd: 1.2,
                level: 4,
              },
            ],
          }),
        );

        writeSidebarQuotaBadgeMode("tightest_plan_limit");
        const queryClient = new QueryClient({
          defaultOptions: { queries: { retry: false } },
        });
        render(
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter>
                <SidebarQuotaTail tenantId="tenant-1" />
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        );

        // Advance clock across UTC midnight while in tightest_plan_limit mode.
        await act(async () => {
          vi.advanceTimersByTime(6 * 60 * 1000);
        });
        expect(new Date().toISOString().slice(0, 10)).toBe("2026-12-29");

        // Switch into today_tokens: must immediately pick 2026-12-29 (42K), NOT 2026-12-28 (11K).
        await act(async () => {
          writeSidebarQuotaBadgeMode("today_tokens");
          await vi.advanceTimersByTimeAsync(0);
        });

        expect(screen.getByTestId("sidebar-quota-tail")).toHaveAttribute(
          "data-state",
          "ready",
        );
        expect(screen.getByTestId("sidebar-quota-tail")).toHaveTextContent(
          "42K",
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("Heatmap theme swatches, date-key refresh, RTL padding, and WCAG focus ring", () => {
    it("uses useTheme() cross-browser swatch fills, derives selected day by date on refresh, uses logical start padding, and applies high-contrast focus ring", () => {
      try {
        setThemePreference("light");
        const initialDays = makeHeatmapDays(14, "2026-12-26");
        const { rerender } = render(<ActivityHeatmapCard days={initialDays} />);

        // [P3-3] Logical inline-start padding for RTL compatibility (no physical pl-7).
        const monthAxis = screen.getByTestId("usage-heatmap-month-axis");
        expect(monthAxis.className).not.toContain("pl-7");
        expect(monthAxis.style.paddingInlineStart).toBe("1.75rem");

        // [P2-6] Light theme inline swatch fill without light-dark().
        const cells = screen.getAllByTestId("usage-heatmap-cell");
        const lastCell = cells[cells.length - 1]!;
        expect(lastCell.style.backgroundColor).toBe("rgb(0, 121, 86)");
        expect(lastCell.style.backgroundColor).not.toContain("light-dark");

        // [P3-4] High-contrast focus ring class (--app-focus >= 3:1 in light mode).
        expect(lastCell.className).toContain("focus-visible:ring-app-focus");
        expect(lastCell.className).not.toContain("focus-visible:ring-ring");

        // [P3-2] Selecting a date derives its detail live when days refresh.
        fireEvent.click(lastCell);
        expect(screen.getByTestId("usage-heatmap-tooltip")).toHaveTextContent(
          "42.8K",
        );
        const updatedDays = initialDays.map((day, idx) =>
          idx === initialDays.length - 1
            ? { ...day, tokens: 99_500, runs: 11, estimated_cost_usd: 3.14 }
            : day,
        );
        rerender(<ActivityHeatmapCard days={updatedDays} />);
        expect(screen.getByTestId("usage-heatmap-tooltip")).toHaveTextContent(
          "99.5K",
        );
        expect(screen.getByTestId("usage-heatmap-tooltip")).toHaveTextContent(
          "11 runs",
        );

        // [P2-6] Dark / OLED theme switches swatch colors reactively via useTheme().
        act(() => {
          setThemePreference("dark");
        });
        const darkCells = screen.getAllByTestId("usage-heatmap-cell");
        const darkLastCell = darkCells[darkCells.length - 1]!;
        expect(darkLastCell.style.backgroundColor).toBe("rgb(94, 233, 181)");
        expect(darkLastCell.style.backgroundColor).not.toContain("light-dark");
      } finally {
        resetThemeForTest();
      }
    });
  });

  describe("zh-CN i18n parity", () => {
    it("translates every usageInsights key in zh-CN with matching placeholders", async () => {
      const zhBundle = usageInsightsZhCN.usageInsights as Record<
        string,
        string
      >;
      const messageKeys = Object.keys(usageInsightsMessages);
      expect(Object.keys(zhBundle).sort()).toEqual(messageKeys.sort());

      const placeholderRe = /\{[a-zA-Z0-9_]+\}/gu;
      for (const key of messageKeys) {
        const source = (
          usageInsightsMessages as Record<string, { readonly source: string }>
        )[key]!.source;
        const translated = zhBundle[key];
        expect(translated, `missing zh-CN for ${key}`).toBeTruthy();
        const sourceVars = [...source.matchAll(placeholderRe)]
          .map((m) => m[0])
          .sort();
        const zhVars = [...(translated ?? "").matchAll(placeholderRe)]
          .map((m) => m[0])
          .sort();
        expect(zhVars, `placeholder mismatch on ${key}`).toEqual(sourceVars);
      }

      await setLanguage("zh-CN");
      render(
        <>
          <SidebarQuotaTailSetting />
          <ActivityHeatmapCard days={makeHeatmapDays(371, "2026-12-26")} />
        </>,
      );
      expect(screen.getByTestId("sidebar-quota-option-off")).toHaveTextContent(
        "\u4e0d\u663e\u793a",
      );
      expect(
        screen.getByTestId("sidebar-quota-option-today_tokens"),
      ).toHaveTextContent("\u4eca\u65e5 Token");

      // Verify heatmap month axis uses localized Chinese months with zero English leaks.
      const monthAxisText =
        screen.getByTestId("usage-heatmap-month-axis").textContent ?? "";
      for (let month = 1; month <= 12; month++) {
        expect(monthAxisText).toContain(`${month}\u6708`);
      }
      for (const englishMonth of [
        "Jan",
        "Feb",
        "Mar",
        "Apr",
        "May",
        "Jun",
        "Jul",
        "Aug",
        "Sep",
        "Oct",
        "Nov",
        "Dec",
      ]) {
        expect(monthAxisText).not.toContain(englishMonth);
      }
    });
  });
});
