import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GoalsPage } from "@/features/personal-pulse/goals-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubSideChatSummary } from "@/features/teamhub/teamhub-types";
import { createVoiceCompanionClient } from "@/features/voice-companion/api";
import { VoiceCompanionPage } from "@/features/voice-companion/voice-companion-page";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { agentRow, duplicateActors } from "./living-ui/layout";
import { SidebarSideChatList } from "./side-chat/sidebar-side-chat-tree";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Go null-safety resilience across RoomShell, Briefing, and Goals (#1155)", () => {
  it("guards duplicateActors against null display_name without throwing", () => {
    const rows = [
      agentRow({
        display_name: null as unknown as string,
        id: "actor-null-1",
        kind: "agent",
        tenant_id: "t-1",
      }),
      agentRow({
        display_name: null as unknown as string,
        id: "actor-null-2",
        kind: "agent",
        tenant_id: "t-1",
      }),
      agentRow({
        display_name: "Reviewer",
        id: "actor-dup-1",
        kind: "agent",
        tenant_id: "t-1",
      }),
      agentRow({
        display_name: " reviewer ",
        id: "actor-dup-2",
        kind: "agent",
        tenant_id: "t-1",
      }),
    ];

    const duplicates = duplicateActors(rows);
    expect(duplicates.has("actor-dup-1")).toBe(true);
    expect(duplicates.has("actor-dup-2")).toBe(true);
    expect(duplicates.has("actor-null-1")).toBe(false);
    expect(duplicates.has("actor-null-2")).toBe(false);
  });

  it("renders SidebarSideChatList safely when sideChat.title is Go null", () => {
    const sideChat = {
      created_at: "2026-12-13T08:00:00Z",
      id: "sc-null-title",
      run_state: "idle",
      side_chat_of_room_id: "room-dm-1",
      tenant_id: "t-1",
      title: null as unknown as string,
      unread_message_count: 0,
      updated_at: "2026-12-13T09:00:00Z",
    } satisfies TeamHubSideChatSummary;

    render(
      <MemoryRouter>
        <SidebarSideChatList
          failedRoomIds={new Set()}
          listId="side-chats-room-dm-1"
          onArchive={vi.fn()}
          onNavigate={vi.fn()}
          parentName="Helper"
          parentRoomId="room-dm-1"
          relativeNow={Date.parse("2026-12-13T09:05:00Z")}
          runningRoomIds={new Set()}
          sideChats={[sideChat]}
          tenantId="t-1"
        />
      </MemoryRouter>,
    );

    expect(
      screen.getByTestId("sidebar-side-chat-row-sc-null-title"),
    ).toBeVisible();
    expect(screen.getByText("Side Chat")).toBeVisible();
  });

  it("renders VoiceCompanionPage safely with null routine name/instruction and partial Go null briefing-context slices", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-companion/briefing-context",
      () => ({
        away_recap: null,
        calendar_events: null,
        counts: null,
        date_label: "Dec 14",
        highlights: [
          {
            importance: "high",
            source: "wiki",
            summary: "Surviving highlight payload",
          },
        ],
        listener_name: "Jenny",
        meeting_follow_ups: null,
        pocket_notes: [
          {
            content: "Surviving pocket note",
            created_at: "2026-12-14T08:00:00Z",
            id: "note-1",
            title: "Morning note",
          },
        ],
      }),
    );

    runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
      items: [
        {
          cadence: { hour: 8, kind: "daily", minute: 0, timezone: "UTC" },
          created_at: "2026-12-14T00:00:00Z",
          enabled: true,
          id: "rt-null-fields",
          instruction: null,
          name: null,
          revision: 1,
          room_id: runtime.seed.rooms[0]?.id ?? "room-another-me",
          updated_at: "2026-12-14T00:00:00Z",
        },
      ],
    }));

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.endsWith("/briefings/latest")) {
        return new Response(JSON.stringify({ briefing: null }), {
          status: 200,
        });
      }
      if (url.endsWith("/voices")) {
        return new Response(
          JSON.stringify({
            assignments: {
              another_me: null,
              co_host: null,
              podcast_host: null,
            },
            profiles: [],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    const client = createVoiceCompanionClient({
      baseOrigin: "http://127.0.0.1:4901",
      fetchImpl: fetchMock,
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/briefing`]}>
            <Routes>
              <Route
                element={<VoiceCompanionPage client={client} />}
                path="/t/:tenantId/briefing"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Page renders cleanly without hitting error boundary, and preserves the
    // non-null counts/sections from server briefing-context instead of discarding all.
    expect(await screen.findByText(/1 highlight/i)).toBeVisible();
  });

  it("renders GoalsPage safely when checkpoints, linked_work_item_ids, linked_work_items, and boundaries are Go null", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      () => ({
        items: [
          {
            boundaries: null,
            cadence: "weekly",
            checkpoints: null,
            contract_locked: false,
            contract_revision: 1,
            created_at: "2026-12-14T07:00:00Z",
            health: "on_track",
            id: "goal-null-1",
            linked_work_item_ids: null,
            linked_work_items: null,
            outcome: null,
            owner_actor_id: "act_human",
            progress_percent: 0,
            status: "active",
            tenant_id: tenantId,
            title: "Null-safe Goal Brief",
            updated_at: "2026-12-14T07:00:00Z",
          },
        ],
        summary: null,
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/goals`]}>
            <Routes>
              <Route element={<GoalsPage />} path="/t/:tenantId/goals" />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const headings = await screen.findAllByRole("heading", {
      name: "Null-safe Goal Brief",
    });
    expect(headings.length).toBeGreaterThanOrEqual(1);

    // Opening the unlocked brief editor with null boundaries/outcome must not crash.
    fireEvent.click(screen.getByRole("button", { name: "Edit brief" }));
    expect(screen.getByDisplayValue("Null-safe Goal Brief")).toBeVisible();
  });
});
