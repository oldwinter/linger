import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoom,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { SideChatStrip } from "./side-chat-strip";

describe("SideChatStrip context pressure ring", () => {
  it("shows an 8px context pressure ring on Side Chat tabs only when occupancy >= 75%", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const directRoomId = "room_direct_pressure";
    const makeSideChat = (
      overrides: Partial<TeamHubSideChatSummary>,
    ): TeamHubSideChatSummary => ({
      created_at: "2026-12-06T01:00:00Z",
      id: "room_sc_1",
      run_state: "idle",
      side_chat_of_room_id: directRoomId,
      tenant_id: tenantId,
      title: "Side chat",
      unread_message_count: 0,
      updated_at: "2026-12-06T01:05:00Z",
      ...overrides,
    });
    const currentRoom: TeamHubRoom = {
      created_at: "2026-12-06T00:00:00Z",
      created_by: {
        display_name: "Alice",
        id: "actor_human_1",
        kind: "human",
        tenant_id: tenantId,
      },
      direct_peer: {
        display_name: "Linger",
        id: "actor_agent_1",
        kind: "agent",
        tenant_id: tenantId,
      },
      direct_peer_active: true,
      id: directRoomId,
      kind: "direct",
      name: "Direct Room",
      tenant_id: tenantId,
      updated_at: "2026-12-06T00:00:00Z",
    };

    const highSideChat = makeSideChat({
      id: "room_sc_high",
      title: "Deep Audit",
    });
    const calmSideChat = makeSideChat({
      id: "room_sc_calm",
      title: "Quick Note",
    });
    runtime.server.on("GET", "/v0/rooms/{roomId}/side-chats", () => ({
      items: [highSideChat, calmSideChat],
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/context-telemetry", (req) => {
      const sideChatId = req.query.get("side_chat_id");
      const occupancy = sideChatId === "room_sc_high" ? 82 : 45;
      return {
        items: [
          {
            agent_actor_id: "actor-agent-1",
            availability: "exact",
            compaction_count: 0,
            context_window: 100_000,
            instruction_tier: "full",
            is_local: false,
            last_usage: {
              cache_hit_pct: 70,
              cache_read: 50_000,
              cache_write: 0,
              context_used_tokens: occupancy * 1_000,
              input: 10_000,
              occupancy_pct: occupancy,
              output: 2_000,
            },
            model: "claude-sonnet-4-6",
            runtime_type: "claude",
          },
        ],
        room_id: sideChatId ?? directRoomId,
      };
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        {
          element: (
            <SideChatStrip
              canCreate
              creating={false}
              currentRoom={currentRoom}
              directRoomId={directRoomId}
              mainChatLabel="Linger"
              onCreateSideChat={vi.fn()}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          ),
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      { initialEntries: [`/t/${tenantId}/rooms/${directRoomId}/chat`] },
    );

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(
        await screen.findByTestId("side-chat-context-pressure-room_sc_high"),
      ).toHaveAttribute("aria-label", "Context 82% full");
      expect(
        screen.queryByTestId("side-chat-context-pressure-room_sc_calm"),
      ).toBeNull();
    } finally {
      router.dispose();
    }
  });
});
