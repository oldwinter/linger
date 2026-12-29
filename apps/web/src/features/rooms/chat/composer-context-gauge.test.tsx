import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { StrictMode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import type {
  TeamHubLocalRuntimeType,
  TeamHubRoomContextTelemetryList,
  TeamHubUsageUpdatedEvent,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { roomContextTelemetryQueryKey } from "../room-queries";

import {
  ComposerContextGauge,
  OPEN_COMPOSER_CONTEXT_GAUGE_EVENT,
} from "./composer-context-gauge";

function openGaugePopover(roomId = "room-1") {
  fireEvent(
    window,
    new CustomEvent(OPEN_COMPOSER_CONTEXT_GAUGE_EVENT, {
      detail: { roomId },
    }),
  );
}

function renderGauge(
  response: TeamHubRoomContextTelemetryList,
  props: Partial<Parameters<typeof ComposerContextGauge>[0]> = {},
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
  const view = render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ComposerContextGauge
            agentActorId="actor-agent-1"
            client={runtime.client}
            computerId="comp-mac"
            roomId="room-1"
            tenantId="tenant-1"
            {...props}
          />
        </MemoryRouter>
      </QueryClientProvider>
    </StrictMode>,
  );
  return { ...view, queryClient };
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

describe("ComposerContextGauge", () => {
  it("hides gauge below 60% when closed and opens breakdown popover with local hardware link on demand", async () => {
    const { queryClient } = renderGauge({
      room_id: "room-1",
      items: [
        {
          agent_actor_id: "actor-agent-1",
          agent_display_name: "Builder",
          runtime_type: "pi",
          model: "localmodels-lib-qwen3/Qwen3-32B",
          availability: "exact",
          context_window: 32_768,
          compaction_threshold_tokens: 20_480,
          compaction_count: 1,
          instruction_tier: "minimal",
          is_local: true,
          last_usage: {
            input: 2_000,
            cache_read: 10_000,
            cache_write: 1_000,
            output: 1_400,
            reasoning: 400,
            context_used_tokens: 14_400,
            occupancy_pct: 43.9,
            cache_hit_pct: 76.9,
          },
          session_usage: {
            input: 12_000,
            cache_read: 80_000,
            cache_write: 4_000,
            output: 8_000,
            reasoning: 2_000,
            total_tokens: 104_000,
            run_count: 4,
          },
        },
      ],
    });

    await waitForTelemetryLoaded(queryClient);
    // Below 60% threshold in Engineering mode: stays silent (null) when closed.
    expect(screen.queryByTestId("composer-context-gauge")).toBeNull();

    // Opening via event reveals the trigger and breakdown popover on demand.
    openGaugePopover();
    const trigger = await screen.findByTestId("composer-context-gauge-trigger");
    expect(trigger).toHaveAttribute("data-availability", "exact");
    expect(screen.getByTestId("composer-context-gauge-pct")).toHaveTextContent(
      "44%",
    );
    const popover = screen.getByTestId("composer-context-popover");
    expect(popover).toHaveTextContent("14.4K / 32.8K tokens · 44%");
    expect(popover).toHaveTextContent("Auto-compacts near 20.5K");
    expect(popover).toHaveTextContent("77%");
    expect(popover).toHaveTextContent("104K tok");
    expect(popover).toHaveTextContent("Minimal");

    const hwLink = screen.getByRole("link", { name: "Hardware telemetry →" });
    expect(hwLink).toHaveAttribute(
      "href",
      "/t/tenant-1/settings/system?computer=comp-mac",
    );

    fireEvent.keyDown(document, { key: "Escape" });
    expect(
      screen.queryByTestId("composer-context-popover"),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("composer-context-gauge")).toBeNull();
  });

  it("shows percent at glance when occupancy is at or above 60%", async () => {
    renderGauge({
      room_id: "room-1",
      items: [
        {
          agent_actor_id: "actor-agent-1",
          runtime_type: "claude",
          model: "claude-sonnet-4-6",
          link: "subscription",
          availability: "exact",
          context_window: 200_000,
          compaction_count: 0,
          instruction_tier: "full",
          is_local: false,
          last_usage: {
            input: 20_000,
            cache_read: 130_000,
            cache_write: 10_000,
            output: 12_000,
            context_used_tokens: 172_000,
            occupancy_pct: 86,
            cache_hit_pct: 81.3,
          },
        },
      ],
    });

    expect(
      await screen.findByTestId("composer-context-gauge-pct"),
    ).toHaveTextContent("86%");
  });

  it("hides idle dashed ring for BYOR unavailable and stale post-compaction states until opened on demand", async () => {
    const first = renderGauge({
      room_id: "room-1",
      items: [
        {
          agent_actor_id: "actor-agent-1",
          runtime_type: "gemini",
          model: "gemini-default",
          availability: "unavailable",
          compaction_count: 0,
          instruction_tier: "full",
          is_local: false,
        },
      ],
    });

    await waitForTelemetryLoaded(first.queryClient);
    expect(screen.queryByTestId("composer-context-gauge")).toBeNull();

    openGaugePopover();
    const trigger = await screen.findByTestId("composer-context-gauge-trigger");
    expect(trigger).toHaveAttribute("data-availability", "unavailable");
    expect(
      screen.queryByTestId("composer-context-gauge-pct"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("composer-context-popover")).toHaveTextContent(
      "Context unavailable (BYOR)",
    );
    first.unmount();

    const second = renderGauge({
      room_id: "room-1",
      items: [
        {
          agent_actor_id: "actor-agent-1",
          runtime_type: "claude",
          model: "claude-sonnet-4-6",
          availability: "stale_post_compaction",
          context_window: 200_000,
          compaction_count: 2,
          instruction_tier: "full",
          is_local: false,
        },
      ],
    });

    await waitForTelemetryLoaded(second.queryClient);
    expect(screen.queryByTestId("composer-context-gauge")).toBeNull();

    openGaugePopover();
    const staleTrigger = await screen.findByTestId(
      "composer-context-gauge-trigger",
    );
    expect(staleTrigger).toHaveAttribute(
      "data-availability",
      "stale_post_compaction",
    );
    expect(screen.getByTestId("composer-context-popover")).toHaveTextContent(
      "Compacted · awaiting next turn",
    );
  });

  it("overlays live mid-turn usage.updated, shows Pi KV warning dot, and opens on ambient bar event", async () => {
    renderGauge(
      {
        room_id: "room-1",
        items: [
          {
            agent_actor_id: "actor-agent-1",
            agent_display_name: "Builder",
            runtime_type: "pi",
            model: "Qwen3-32B",
            availability: "exact",
            context_window: 32_768,
            compaction_count: 0,
            instruction_tier: "compact",
            is_local: true,
            last_usage: {
              input: 1_000,
              cache_read: 5_000,
              cache_write: 0,
              output: 500,
              context_used_tokens: 6_500,
              occupancy_pct: 19.8,
              cache_hit_pct: 83.3,
            },
          },
        ],
      },
      {
        agentWorking: true,
        liveUsage: {
          type: "usage.updated",
          request_count: 2,
          tool_count: 1,
          tool_error_count: 0,
          tool_total_ms: 420,
          kv_hit_ratio: 0.16,
          kv_degraded_reason: "kv_cache_evicted",
          last_usage: {
            input: 4_000,
            cache_read: 18_000,
            cache_write: 1_000,
            output: 2_000,
          },
          cumulative_usage: {
            input: 5_000,
            cache_read: 23_000,
            cache_write: 1_000,
            output: 2_500,
          },
        },
      },
    );

    // Live mid-turn usage elevates occupancy from 20% to 76% immediately.
    expect(
      await screen.findByTestId("composer-context-gauge-pct"),
    ).toHaveTextContent("76%");
    expect(
      screen.getByTestId("composer-context-kv-warning-dot"),
    ).toBeInTheDocument();

    // Opening via the Ambient Status Bar custom event pins the popover open.
    fireEvent(
      window,
      new CustomEvent(OPEN_COMPOSER_CONTEXT_GAUGE_EVENT, {
        detail: { roomId: "room-1" },
      }),
    );

    const popover = await screen.findByTestId("composer-context-popover");
    expect(screen.getByTestId("composer-context-live-badge")).toHaveTextContent(
      "Live · mid-turn",
    );
    expect(
      screen.getByTestId("composer-context-kv-diagnostic"),
    ).toHaveTextContent("Local KV prefix cache evicted (16% hit)");
    expect(popover).toHaveTextContent("25K / 32.8K tokens · 76%");
  });

  it("renders collapsible dotted Estimated Context Sources bar without corrupting BYOR unavailable occupancy", async () => {
    const { queryClient } = renderGauge({
      room_id: "room-1",
      items: [
        {
          agent_actor_id: "actor-agent-1",
          runtime_type: "gemini",
          model: "gemini-2.5-pro",
          availability: "unavailable",
          compaction_count: 0,
          instruction_tier: "full",
          is_local: false,
          estimated_context_breakdown: {
            system_instructions_tokens: 1_200,
            memory_tokens: 800,
            skills_tokens: 400,
            mcp_tools_tokens: 600,
            history_and_inbox_tokens: 1_500,
            total_estimated_tokens: 4_500,
            method: "char_estimate_v1",
            estimated: true,
          },
        },
      ],
    });

    await waitForTelemetryLoaded(queryClient);
    expect(screen.queryByTestId("composer-context-gauge")).toBeNull();
    openGaugePopover();
    const trigger = await screen.findByTestId("composer-context-gauge-trigger");
    // Strict honesty: estimated breakdown never turns unavailable into exact or shows fake %.
    expect(trigger).toHaveAttribute("data-availability", "unavailable");
    expect(
      screen.queryByTestId("composer-context-gauge-pct"),
    ).not.toBeInTheDocument();

    const popover = screen.getByTestId("composer-context-popover");
    expect(popover).toHaveTextContent("Context unavailable (BYOR)");

    const toggle = screen.getByTestId("estimated-context-sources-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("estimated-context-badge")).toHaveTextContent(
      "Estimated",
    );
    expect(
      screen.queryByTestId("estimated-context-sources-panel"),
    ).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const panel = screen.getByTestId("estimated-context-sources-panel");
    expect(panel.querySelector('[data-bar-variant="dotted"]')).not.toBeNull();
    expect(panel).toHaveTextContent("System");
    expect(panel).toHaveTextContent("Memory");
    expect(panel).toHaveTextContent("Skills");
    expect(panel).toHaveTextContent("MCP Tools");
    expect(panel).toHaveTextContent("History & Inbox");
  });

  it("degrades over-window 13M/1M legacy telemetry and ignores over-window liveUsage without losing session totals", async () => {
    const { queryClient } = renderGauge(
      {
        room_id: "room-1",
        items: [
          {
            agent_actor_id: "actor-agent-1",
            agent_display_name: "Ratchet",
            runtime_type: "antigravity",
            model: "gemini-4-neon",
            link: "subscription",
            availability: "exact",
            context_window: 1_000_000,
            compaction_count: 19,
            instruction_tier: "full",
            is_local: false,
            last_usage: {
              input: 489_000,
              cache_read: 13_000_000,
              cache_write: 0,
              output: 47_400,
              reasoning: 7_400,
              context_used_tokens: 13_536_400,
              occupancy_pct: 100,
              cache_hit_pct: 96.4,
              kv_hit_ratio: 0.96,
            },
            session_usage: {
              input: 38_000_000,
              cache_read: 1_012_000_000,
              cache_write: 0,
              output: 1_000_000,
              reasoning: 200_000,
              total_tokens: 1_051_000_000,
              run_count: 42,
            },
            estimated_context_breakdown: {
              system_instructions_tokens: 1_200,
              memory_tokens: 800,
              skills_tokens: 400,
              mcp_tools_tokens: 600,
              history_and_inbox_tokens: 1_500,
              total_estimated_tokens: 4_500,
              method: "char_estimate_v1",
              estimated: true,
            },
          },
        ],
      },
      {
        agentWorking: false,
        liveUsage: {
          type: "usage.updated",
          request_count: 1,
          tool_count: 48,
          tool_error_count: 0,
          tool_total_ms: 12_000,
          kv_hit_ratio: 0.96,
          last_usage: {
            input: 489_000,
            cache_read: 13_000_000,
            cache_write: 0,
            output: 47_400,
          },
          cumulative_usage: {
            input: 489_000,
            cache_read: 13_000_000,
            cache_write: 0,
            output: 47_400,
          },
        },
      },
    );

    await waitForTelemetryLoaded(queryClient);
    expect(screen.queryByTestId("composer-context-gauge")).toBeNull();
    openGaugePopover();
    const trigger = await screen.findByTestId("composer-context-gauge-trigger");
    expect(trigger).toHaveAttribute("data-availability", "unavailable");
    expect(
      screen.queryByTestId("composer-context-gauge-pct"),
    ).not.toBeInTheDocument();

    const popover = screen.getByTestId("composer-context-popover");
    expect(popover).toHaveTextContent("Context occupancy unavailable");
    expect(popover).not.toHaveTextContent("13M / 1M");
    expect(popover).not.toHaveTextContent("No turn usage yet");
    expect(popover).not.toHaveTextContent("KV 96%");
    expect(popover).toHaveTextContent("1051M tok");
    expect(popover).toHaveTextContent("19");
    expect(popover).toHaveTextContent("Estimated Context Sources");
  });

  it("ignores legacy aggregate liveUsage when TeamHub reports unavailable occupancy with session totals", async () => {
    const { queryClient } = renderGauge(
      {
        room_id: "room-1",
        items: [
          {
            agent_actor_id: "actor-agent-1",
            runtime_type: "antigravity",
            model: "gemini-4-neon",
            link: "subscription",
            availability: "unavailable",
            context_window: 1_000_000,
            compaction_count: 3,
            instruction_tier: "full",
            is_local: false,
            session_usage: {
              input: 40_000,
              cache_read: 760_000,
              cache_write: 0,
              output: 4_000,
              reasoning: 0,
              total_tokens: 804_000,
              run_count: 2,
            },
          },
        ],
      },
      {
        agentWorking: false,
        liveUsage: {
          type: "usage.updated",
          request_count: 1,
          tool_count: 6,
          tool_error_count: 0,
          tool_total_ms: 4_200,
          last_usage: {
            input: 40_000,
            cache_read: 760_000,
            cache_write: 0,
            output: 4_000,
          },
          cumulative_usage: {
            input: 40_000,
            cache_read: 760_000,
            cache_write: 0,
            output: 4_000,
          },
        },
      },
    );

    await waitForTelemetryLoaded(queryClient);
    expect(screen.queryByTestId("composer-context-gauge")).toBeNull();
    openGaugePopover();
    const trigger = await screen.findByTestId("composer-context-gauge-trigger");
    expect(trigger).toHaveAttribute("data-availability", "unavailable");
    expect(
      screen.queryByTestId("composer-context-gauge-pct"),
    ).not.toBeInTheDocument();

    const popover = screen.getByTestId("composer-context-popover");
    expect(popover).toHaveTextContent("Context occupancy unavailable");
    expect(popover).toHaveTextContent("804K tok");
  });

  it("filters legacy multi-tool 804K aggregate liveUsage even while agentWorking is true", async () => {
    const { queryClient } = renderGauge(
      {
        room_id: "room-1",
        items: [
          {
            agent_actor_id: "actor-agent-1",
            runtime_type: "antigravity",
            model: "gemini-4-neon",
            link: "subscription",
            availability: "unavailable",
            context_window: 1_000_000,
            compaction_count: 1,
            instruction_tier: "full",
            is_local: false,
            session_usage: {
              input: 40_000,
              cache_read: 760_000,
              cache_write: 0,
              output: 4_000,
              reasoning: 0,
              total_tokens: 804_000,
              run_count: 1,
            },
          },
        ],
      },
      {
        agentWorking: true,
        liveUsage: {
          type: "usage.updated",
          request_count: 1,
          tool_count: 6,
          tool_error_count: 0,
          tool_total_ms: 4_200,
          last_usage: {
            input: 40_000,
            cache_read: 760_000,
            cache_write: 0,
            output: 4_000,
          },
          cumulative_usage: {
            input: 40_000,
            cache_read: 760_000,
            cache_write: 0,
            output: 4_000,
          },
        },
      },
    );

    await waitForTelemetryLoaded(queryClient);
    expect(screen.queryByTestId("composer-context-gauge")).toBeNull();
    openGaugePopover();
    const trigger = await screen.findByTestId("composer-context-gauge-trigger");
    expect(trigger).toHaveAttribute("data-availability", "unavailable");
    expect(trigger).not.toHaveAttribute("data-live-mid-turn", "true");
    expect(
      screen.queryByTestId("composer-context-gauge-pct"),
    ).not.toBeInTheDocument();

    const popover = screen.getByTestId("composer-context-popover");
    expect(popover).toHaveTextContent("Context occupancy unavailable");
    expect(popover).not.toHaveTextContent("80%");
    expect(popover).not.toHaveTextContent("80.4%");
  });

  it("still overlays single-request multi-tool liveUsage for non-ACP runtimes during active turns", async () => {
    renderGauge(
      {
        room_id: "room-1",
        items: [
          {
            agent_actor_id: "actor-agent-1",
            runtime_type: "claude",
            model: "claude-sonnet-4-6",
            link: "subscription",
            availability: "unavailable",
            context_window: 200_000,
            compaction_count: 0,
            instruction_tier: "full",
            is_local: false,
          },
        ],
      },
      {
        agentWorking: true,
        liveUsage: {
          type: "usage.updated",
          request_count: 1,
          tool_count: 2,
          tool_error_count: 0,
          tool_total_ms: 900,
          last_usage: {
            input: 20_000,
            cache_read: 120_000,
            cache_write: 0,
            output: 4_000,
          },
          cumulative_usage: {
            input: 20_000,
            cache_read: 120_000,
            cache_write: 0,
            output: 4_000,
          },
        },
      },
    );

    const pct = await screen.findByTestId("composer-context-gauge-pct");
    expect(pct).toHaveTextContent("72%");
    expect(
      screen.getByTestId("composer-context-gauge-trigger"),
    ).toHaveAttribute("data-live-mid-turn", "true");
  });

  it("never turns the 2-request 6-tool Antigravity 804K/1204K sample into exact 80.4% in active or idle states", async () => {
    const twoReqSixToolLiveUsage = {
      type: "usage.updated" as const,
      model: "gemini-4-neon",
      request_count: 2,
      tool_count: 6,
      tool_error_count: 0,
      tool_total_ms: 8_400,
      last_usage: {
        input: 40_000,
        cache_read: 760_000,
        cache_write: 0,
        output: 4_000,
      },
      cumulative_usage: {
        input: 60_000,
        cache_read: 1_140_000,
        cache_write: 0,
        output: 4_000,
      },
    };
    const scenarios = [
      { agentWorking: true, withSessionUsage: true },
      { agentWorking: true, withSessionUsage: false },
      { agentWorking: false, withSessionUsage: true },
      { agentWorking: false, withSessionUsage: false },
    ] as const;

    for (const scenario of scenarios) {
      const rendered = renderGauge(
        {
          room_id: "room-1",
          items: [
            {
              agent_actor_id: "actor-agent-1",
              runtime_type: "antigravity",
              model: "gemini-4-neon",
              link: "subscription",
              availability: "unavailable",
              context_window: 1_000_000,
              compaction_count: 0,
              instruction_tier: "full",
              is_local: false,
              ...(scenario.withSessionUsage
                ? {
                    session_usage: {
                      input: 60_000,
                      cache_read: 1_140_000,
                      cache_write: 0,
                      output: 4_000,
                      reasoning: 0,
                      total_tokens: 1_204_000,
                      run_count: 1,
                    },
                  }
                : {}),
            },
          ],
        },
        {
          agentWorking: scenario.agentWorking,
          liveUsage: twoReqSixToolLiveUsage,
        },
      );

      await waitForTelemetryLoaded(rendered.queryClient);
      expect(screen.queryByTestId("composer-context-gauge")).toBeNull();
      openGaugePopover();
      const trigger = await screen.findByTestId(
        "composer-context-gauge-trigger",
      );
      expect(trigger).toHaveAttribute("data-availability", "unavailable");
      expect(trigger).not.toHaveAttribute("data-live-mid-turn", "true");
      expect(
        screen.queryByTestId("composer-context-gauge-pct"),
      ).not.toBeInTheDocument();

      const popover = screen.getByTestId("composer-context-popover");
      expect(popover).toHaveTextContent(
        scenario.withSessionUsage
          ? "Context occupancy unavailable"
          : "No turn usage yet",
      );
      expect(popover).not.toHaveTextContent("80%");
      expect(popover).not.toHaveTextContent("80.4%");
      rendered.unmount();
    }
  });

  it("preserves legitimate non-ACP single-step parallel multi-tool calls and ignores foreign-model or stale idle liveUsage", async () => {
    const { unmount } = renderGauge(
      {
        room_id: "room-1",
        items: [
          {
            agent_actor_id: "actor-agent-1",
            runtime_type: "claude",
            model: "claude-sonnet-4-6",
            link: "subscription",
            availability: "unavailable",
            context_window: 200_000,
            compaction_count: 0,
            instruction_tier: "full",
            is_local: false,
          },
        ],
      },
      {
        agentWorking: true,
        liveUsage: {
          type: "usage.updated",
          model: "claude-sonnet-4-6",
          request_count: 2,
          tool_count: 6,
          tool_error_count: 0,
          tool_total_ms: 1_800,
          last_usage: {
            input: 20_000,
            cache_read: 126_000,
            cache_write: 0,
            output: 4_000,
          },
          cumulative_usage: {
            input: 35_000,
            cache_read: 226_000,
            cache_write: 0,
            output: 8_000,
          },
        },
      },
    );

    expect(
      await screen.findByTestId("composer-context-gauge-pct"),
    ).toHaveTextContent("75%");
    expect(
      screen.getByTestId("composer-context-gauge-trigger"),
    ).toHaveAttribute("data-availability", "exact");
    unmount();

    // Foreign-model liveUsage must not overlay primary model occupancy or KV diagnostics.
    const foreign = renderGauge(
      {
        room_id: "room-1",
        items: [
          {
            agent_actor_id: "actor-agent-1",
            runtime_type: "claude",
            model: "claude-sonnet-4-6",
            link: "subscription",
            availability: "unavailable",
            context_window: 200_000,
            compaction_count: 0,
            instruction_tier: "full",
            is_local: false,
          },
        ],
      },
      {
        agentWorking: true,
        liveUsage: {
          type: "usage.updated",
          model: "claude-haiku-4-5",
          request_count: 1,
          tool_count: 0,
          tool_error_count: 0,
          tool_total_ms: 0,
          kv_hit_ratio: 0.1,
          last_usage: {
            input: 20_000,
            cache_read: 120_000,
            cache_write: 0,
            output: 4_000,
          },
          cumulative_usage: {
            input: 20_000,
            cache_read: 120_000,
            cache_write: 0,
            output: 4_000,
          },
        },
      },
    );
    await waitForTelemetryLoaded(foreign.queryClient);
    expect(screen.queryByTestId("composer-context-gauge")).toBeNull();
    openGaugePopover();
    expect(
      await screen.findByTestId("composer-context-gauge-trigger"),
    ).toHaveAttribute("data-availability", "unavailable");
    expect(
      screen.queryByTestId("composer-context-gauge-pct"),
    ).not.toBeInTheDocument();
    foreign.unmount();

    // Idle server unavailable with persisted session_usage must not be overridden by cached liveUsage.
    const idleUnavailable = renderGauge(
      {
        room_id: "room-1",
        items: [
          {
            agent_actor_id: "actor-agent-1",
            runtime_type: "antigravity",
            model: "gemini-4-neon",
            link: "subscription",
            availability: "unavailable",
            context_window: 1_000_000,
            compaction_count: 1,
            instruction_tier: "full",
            is_local: false,
            session_usage: {
              input: 60_000,
              cache_read: 1_140_000,
              cache_write: 0,
              output: 4_000,
              reasoning: 0,
              total_tokens: 1_204_000,
              run_count: 1,
            },
          },
        ],
      },
      {
        agentWorking: false,
        liveUsage: {
          type: "usage.updated",
          model: "gemini-4-neon",
          request_count: 3,
          tool_count: 0,
          tool_error_count: 0,
          tool_total_ms: 0,
          last_usage: {
            input: 40_000,
            cache_read: 760_000,
            cache_write: 0,
            output: 4_000,
          },
          cumulative_usage: {
            input: 60_000,
            cache_read: 1_140_000,
            cache_write: 0,
            output: 4_000,
          },
        },
      },
    );
    await waitForTelemetryLoaded(idleUnavailable.queryClient);
    expect(screen.queryByTestId("composer-context-gauge")).toBeNull();
    openGaugePopover();
    expect(
      await screen.findByTestId("composer-context-gauge-trigger"),
    ).toHaveAttribute("data-availability", "unavailable");
    expect(
      screen.queryByTestId("composer-context-gauge-pct"),
    ).not.toBeInTheDocument();
  });

  it("matches shared cross-layer single-step vectors in active and idle states and downgrades legacy server exact 804K", async () => {
    interface SharedVector {
      readonly id: string;
      readonly runtimeType: TeamHubLocalRuntimeType;
      readonly configuredModel: string;
      readonly contextWindow: number;
      readonly wireUsageUpdated: TeamHubUsageUpdatedEvent;
      readonly legacyUnverifiedWireUsageUpdated?: TeamHubUsageUpdatedEvent;
      readonly expectedAvailability: "exact" | "unavailable";
      readonly expectedContextUsedTokens: number;
      readonly expectedOccupancyPct: number;
      readonly expectedRoundedPct: number;
    }
    const fixturePath = resolve(
      process.cwd(),
      "../../contracts/fixtures/context-occupancy-single-step-vectors.json",
    );
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      readonly vectors: readonly SharedVector[];
    };

    for (const vector of fixture.vectors) {
      const cum = vector.wireUsageUpdated.cumulative_usage;
      const cumTotal =
        cum.input + cum.cache_read + cum.cache_write + cum.output;

      // 1. Active turn: live overlay uses the exact wire usage.updated from RunTimeline.
      const activeRender = renderGauge(
        {
          room_id: "room-1",
          items: [
            {
              agent_actor_id: "actor-agent-1",
              runtime_type: vector.runtimeType,
              model: vector.configuredModel,
              link: "subscription",
              availability: "unavailable",
              context_window: vector.contextWindow,
              compaction_count: 0,
              instruction_tier: "full",
              is_local: false,
            },
          ],
        },
        {
          agentWorking: true,
          liveUsage: vector.wireUsageUpdated,
        },
      );
      await waitForTelemetryLoaded(activeRender.queryClient);
      openGaugePopover();
      const activeTrigger = await screen.findByTestId(
        "composer-context-gauge-trigger",
      );
      expect(
        activeTrigger,
        `active availability for ${vector.id}`,
      ).toHaveAttribute("data-availability", vector.expectedAvailability);
      if (vector.expectedAvailability === "exact") {
        expect(activeTrigger).toHaveAttribute("data-live-mid-turn", "true");
        expect(
          screen.getByTestId("composer-context-gauge-pct"),
        ).toHaveTextContent(`${vector.expectedRoundedPct}%`);
      } else {
        expect(activeTrigger).not.toHaveAttribute("data-live-mid-turn", "true");
        expect(
          screen.queryByTestId("composer-context-gauge-pct"),
        ).not.toBeInTheDocument();
      }
      activeRender.unmount();

      // 2. Idle state with TeamHub's verdict + same wire usage.updated.
      const last = vector.wireUsageUpdated.last_usage;
      const idleRender = renderGauge(
        {
          room_id: "room-1",
          items: [
            {
              agent_actor_id: "actor-agent-1",
              runtime_type: vector.runtimeType,
              model: vector.configuredModel,
              link: "subscription",
              availability: vector.expectedAvailability,
              context_window: vector.contextWindow,
              compaction_count: 0,
              instruction_tier: "full",
              is_local: false,
              ...(vector.expectedAvailability === "exact"
                ? {
                    last_usage: {
                      input: last.input,
                      cache_read: last.cache_read,
                      cache_write: last.cache_write,
                      output: last.output,
                      context_used_tokens: vector.expectedContextUsedTokens,
                      occupancy_pct: vector.expectedOccupancyPct,
                    },
                  }
                : {}),
              session_usage: {
                input: cum.input,
                cache_read: cum.cache_read,
                cache_write: cum.cache_write,
                output: cum.output,
                reasoning: 0,
                total_tokens: cumTotal,
                run_count: 1,
              },
            },
          ],
        },
        {
          agentWorking: false,
          liveUsage: vector.wireUsageUpdated,
        },
      );
      await waitForTelemetryLoaded(idleRender.queryClient);
      openGaugePopover();
      const idleTrigger = await screen.findByTestId(
        "composer-context-gauge-trigger",
      );
      expect(idleTrigger, `idle availability for ${vector.id}`).toHaveAttribute(
        "data-availability",
        vector.expectedAvailability,
      );
      if (vector.expectedAvailability === "exact") {
        expect(
          screen.getByTestId("composer-context-gauge-pct"),
        ).toHaveTextContent(`${vector.expectedRoundedPct}%`);
      } else {
        expect(
          screen.queryByTestId("composer-context-gauge-pct"),
        ).not.toBeInTheDocument();
      }
      idleRender.unmount();

      // 3. Mixed-version defense: if an older server still returns exact 804K
      // alongside the unverified 2-req 6-tool liveUsage (either scrubbed or legacy),
      // Web must downgrade it to unavailable in both active and idle states.
      if (vector.legacyUnverifiedWireUsageUpdated) {
        for (const livePayload of [
          vector.wireUsageUpdated,
          vector.legacyUnverifiedWireUsageUpdated,
        ]) {
          for (const working of [true, false]) {
            const legacyServerRender = renderGauge(
              {
                room_id: "room-1",
                items: [
                  {
                    agent_actor_id: "actor-agent-1",
                    runtime_type: vector.runtimeType,
                    model: vector.configuredModel,
                    link: "subscription",
                    availability: "exact",
                    context_window: vector.contextWindow,
                    compaction_count: 0,
                    instruction_tier: "full",
                    is_local: false,
                    last_usage: {
                      input: 40_000,
                      cache_read: 760_000,
                      cache_write: 0,
                      output: 4_000,
                      context_used_tokens: 804_000,
                      occupancy_pct: 80.4,
                    },
                    session_usage: {
                      input: cum.input,
                      cache_read: cum.cache_read,
                      cache_write: cum.cache_write,
                      output: cum.output,
                      reasoning: 0,
                      total_tokens: cumTotal,
                      run_count: 1,
                    },
                  },
                ],
              },
              {
                agentWorking: working,
                liveUsage: livePayload,
              },
            );
            await waitForTelemetryLoaded(legacyServerRender.queryClient);
            expect(screen.queryByTestId("composer-context-gauge")).toBeNull();
            openGaugePopover();
            const trigger = await screen.findByTestId(
              "composer-context-gauge-trigger",
            );
            expect(trigger).toHaveAttribute("data-availability", "unavailable");
            expect(
              screen.queryByTestId("composer-context-gauge-pct"),
            ).not.toBeInTheDocument();
            const popover = screen.getByTestId("composer-context-popover");
            expect(popover).not.toHaveTextContent("80%");
            expect(popover).not.toHaveTextContent("80.4%");
            legacyServerRender.unmount();
          }
        }
      }
    }
  });

  it("clears stale cloud prompt-cache countdown on local model switch and never fabricates 300s countdown on idle untrusted ACP", async () => {
    const expires45s = new Date(Date.now() + 45_000).toISOString();

    // 1. Cloud entry has an active 45s countdown; switching to a local model via
    // liveUsage (model mismatch + is_local=true) must clear the countdown immediately.
    const cloudToLocal = renderGauge(
      {
        room_id: "room-1",
        items: [
          {
            agent_actor_id: "actor-agent-1",
            runtime_type: "pi",
            model: "claude-sonnet-4-5",
            link: "api_key",
            availability: "exact",
            context_window: 200_000,
            compaction_count: 0,
            instruction_tier: "full",
            is_local: false,
            last_usage: {
              input: 2_000,
              cache_read: 20_000,
              cache_write: 0,
              output: 500,
              context_used_tokens: 22_500,
              occupancy_pct: 11.3,
            },
            prompt_cache_expires_at: expires45s,
            prompt_cache_estimated: false,
            prompt_cache_tokens: 20_000,
            prompt_cache_ttl_seconds: 300,
          },
        ],
      },
      {
        agentWorking: true,
        liveUsage: {
          type: "usage.updated",
          model: "local-llama/qwen3.5-9b",
          is_local: true,
          request_count: 1,
          tool_count: 0,
          tool_error_count: 0,
          tool_total_ms: 0,
          last_usage: {
            input: 1_000,
            cache_read: 4_000,
            cache_write: 0,
            output: 200,
          },
          cumulative_usage: {
            input: 1_000,
            cache_read: 4_000,
            cache_write: 0,
            output: 200,
          },
        },
      },
    );
    await waitForTelemetryLoaded(cloudToLocal.queryClient);
    openGaugePopover();
    await screen.findByTestId("composer-context-gauge-trigger");
    expect(
      screen.queryByTestId("prompt-cache-expiry-pill"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("prompt-cache-detail-card"),
    ).not.toBeInTheDocument();
    cloudToLocal.unmount();

    // 2. Idle untrusted ACP runtime (multi-tool ratio without verified single-step)
    // must NOT reconstruct a fake 300s countdown from liveUsage.responded_at_unix_ms.
    const idleUntrustedAcp = renderGauge(
      {
        room_id: "room-1",
        items: [
          {
            agent_actor_id: "actor-agent-1",
            runtime_type: "cursor",
            model: "claude-sonnet-4-5",
            link: "subscription",
            availability: "exact",
            context_window: 200_000,
            compaction_count: 0,
            instruction_tier: "full",
            is_local: false,
            last_usage: {
              input: 2_000,
              cache_read: 10_000,
              cache_write: 0,
              output: 500,
              context_used_tokens: 12_500,
              occupancy_pct: 6.3,
            },
          },
        ],
      },
      {
        agentWorking: false,
        liveUsage: {
          type: "usage.updated",
          model: "claude-sonnet-4-5",
          responded_at_unix_ms: Date.now(),
          request_count: 1,
          tool_count: 4,
          tool_error_count: 0,
          tool_total_ms: 100,
          last_usage: {
            input: 4_000,
            cache_read: 30_000,
            cache_write: 0,
            output: 600,
          },
          cumulative_usage: {
            input: 8_000,
            cache_read: 60_000,
            cache_write: 0,
            output: 1_200,
          },
        },
      },
    );
    await waitForTelemetryLoaded(idleUntrustedAcp.queryClient);
    openGaugePopover();
    await screen.findByTestId("composer-context-gauge-trigger");
    expect(
      screen.queryByTestId("prompt-cache-expiry-pill"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("prompt-cache-detail-card"),
    ).not.toBeInTheDocument();
    idleUntrustedAcp.unmount();
  });
});
