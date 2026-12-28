import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GoalsPage } from "@/features/personal-pulse/goals-page";
import {
  actorDisplayName,
  agentDisplayName,
} from "@/features/teamhub/starter-agent-text";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";
import { createVoiceCompanionClient } from "@/features/voice-companion/api";
import { VoiceCompanionPage } from "@/features/voice-companion/voice-companion-page";
import { translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  teamHubIdentityQueryKey,
  teamHubSessionQueryKey,
} from "./bootstrap-queries";
import {
  agentRow,
  duplicateActors,
  groupByHost,
  sidebarRoster,
} from "./living-ui/layout";
import { RoomSecondaryNavigation } from "./room-secondary-navigation";
import { SidebarSideChatList } from "./side-chat/sidebar-side-chat-tree";
import {
  filterVisibleSideChats,
  indexActiveSideChats,
  summarizeParentSideChats,
} from "./side-chat/sidebar-side-chats";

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

    expect(sidebarRoster(null, new Map())).toEqual([]);
    expect(duplicateActors(null).size).toBe(0);
    expect(groupByHost(null, () => undefined)).toEqual([]);
  });

  it("coerces Go null display_name safely in actorDisplayName and renders RoomSecondaryNavigation without crashing ActorAvatar", async () => {
    expect(agentDisplayName(null, translate)).toBe("");
    expect(
      actorDisplayName(
        { display_name: null as unknown as string, kind: "agent" },
        translate,
      ),
    ).toBe("");
    expect(
      actorDisplayName(
        { display_name: null as unknown as string, kind: "human" },
        translate,
      ),
    ).toBe("");

    const runtime = createTestTeamHubRuntime();
    const tenant = {
      created_at: "2026-12-10T00:00:00Z",
      id: "tenant-null-peer",
      name: "Null Peer Tenant",
    };

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
        items: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/agent-availability", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/side-chats", () => ({
        items: [
          {
            created_at: "2026-12-14T08:00:00Z",
            id: "sc-another-me-null-title",
            run_state: "idle",
            side_chat_of_room_id: "room-another-me",
            tenant_id: tenant.id,
            title: null as unknown as string,
            unread_message_count: null as unknown as number,
            updated_at: "2026-12-14T08:05:00Z",
          },
        ],
      }));

    const anotherMeRoom: TeamHubRoomListItem = {
      created_at: "2026-12-14T07:00:00Z",
      created_by: {
        display_name: "Jenny",
        id: "actor-jenny",
        kind: "human",
        tenant_id: tenant.id,
      },
      description: "",
      direct_peer: {
        display_name: null as unknown as string,
        id: "actor-another-me",
        kind: "agent",
        tenant_id: tenant.id,
      },
      direct_peer_active: true,
      id: "room-another-me",
      kind: "direct",
      latest_room_seq: 1,
      name: "Another Me",
      read_through_room_seq: 1,
      tenant_id: tenant.id,
      unread_mention_count: 0,
      unread_message_count: 0,
      updated_at: "2026-12-14T08:00:00Z",
    };

    const nullPeerDirectRoom: TeamHubRoomListItem = {
      created_at: "2026-12-14T07:30:00Z",
      created_by: {
        display_name: "Jenny",
        id: "actor-jenny",
        kind: "human",
        tenant_id: tenant.id,
      },
      description: "",
      direct_peer: {
        display_name: null as unknown as string,
        id: "actor-agent-null-name",
        kind: "agent",
        tenant_id: tenant.id,
      },
      direct_peer_active: true,
      id: "room-dm-null-peer",
      kind: "direct",
      latest_room_seq: 1,
      name: "Direct Agent",
      read_through_room_seq: 1,
      tenant_id: tenant.id,
      unread_mention_count: 0,
      unread_message_count: 0,
      updated_at: "2026-12-14T08:01:00Z",
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[`/t/${tenant.id}/rooms/room-dm-null-peer/chat`]}
          >
            <RoomSecondaryNavigation
              activeRoomId="room-dm-null-peer"
              actorId="actor-jenny"
              anotherMeRoomId="room-another-me"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[anotherMeRoom, nullPeerDirectRoom]}
              tenant={tenant}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId(
        "sidebar-side-chat-row-sc-another-me-null-title",
      ),
    ).toBeVisible();
    expect(screen.getByText("Side Chat")).toBeVisible();
  });

  it("tolerates Go null slices in side-chat indexing and rollup helpers", () => {
    const emptyIndex = indexActiveSideChats(null);
    expect(emptyIndex.byParentRoomId.size).toBe(0);
    expect(emptyIndex.parentBySideChatId.size).toBe(0);

    const rollup = summarizeParentSideChats({
      failedRoomIds: new Set(),
      runningRoomIds: new Set(),
      sideChats: null as unknown as TeamHubSideChatSummary[],
    });
    expect(rollup.activeCount).toBe(0);
    expect(rollup.unreadCount).toBe(0);

    expect(
      filterVisibleSideChats({
        mode: "unread",
        runningRoomIds: new Set(),
        sideChats: null as unknown as TeamHubSideChatSummary[],
      }),
    ).toEqual([]);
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
    queryClient.setQueryData(teamHubSessionQueryKey, {
      account_id: runtime.seed.identity.account.id,
      created_at: "2026-12-27T00:00:00Z",
      expires_at: "2027-01-27T00:00:00Z",
      id: "sess_go_null_safety_goals",
      identity: runtime.seed.identity,
    });
    queryClient.setQueryData(teamHubIdentityQueryKey, runtime.seed.identity);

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
