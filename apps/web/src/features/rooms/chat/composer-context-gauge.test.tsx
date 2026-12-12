import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import type { TeamHubRoomContextTelemetryList } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ComposerContextGauge } from "./composer-context-gauge";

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
  return render(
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
    </QueryClientProvider>,
  );
}

describe("ComposerContextGauge", () => {
  it("hides numeric percent below 60% at glance and opens breakdown popover with local hardware link", async () => {
    renderGauge({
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

    const trigger = await screen.findByTestId("composer-context-gauge-trigger");
    expect(trigger).toHaveAttribute("data-availability", "exact");
    // Whisper-quiet below 60%: numeric percent stays hidden at glance.
    expect(
      screen.queryByTestId("composer-context-gauge-pct"),
    ).not.toBeInTheDocument();

    fireEvent.click(trigger);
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

  it("renders honest dashed ring for BYOR unavailable and stale post-compaction states", async () => {
    const { unmount } = renderGauge({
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

    const trigger = await screen.findByTestId("composer-context-gauge-trigger");
    expect(trigger).toHaveAttribute("data-availability", "unavailable");
    expect(
      screen.queryByTestId("composer-context-gauge-pct"),
    ).not.toBeInTheDocument();

    fireEvent.click(trigger);
    expect(screen.getByTestId("composer-context-popover")).toHaveTextContent(
      "Context unavailable (BYOR)",
    );
    unmount();

    renderGauge({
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

    const staleTrigger = await screen.findByTestId(
      "composer-context-gauge-trigger",
    );
    expect(staleTrigger).toHaveAttribute(
      "data-availability",
      "stale_post_compaction",
    );
    fireEvent.click(staleTrigger);
    expect(screen.getByTestId("composer-context-popover")).toHaveTextContent(
      "Compacted · awaiting next turn",
    );
  });
});
