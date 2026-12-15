import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubRoomListItem,
  TeamHubTaskExecution,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { useAnotherMeArrival } from "./another-me-arrived";
import {
  roomMembersQueryOptions,
  teamHubTenantsQueryOptions,
  tenantAgentsQueryOptions,
  tenantRoomsQueryOptions,
} from "./bootstrap-queries";
import { DecisionCard, type DecisionMessageCard } from "./cards/decision-card";
import { CatchUpPage } from "./catch-up-page";
import {
  orderRoomMessages,
  pendingDecisionsByRequester,
} from "./chat/use-room-conversation";
import { RoomSecondaryNavigation } from "./room-secondary-navigation";
import { RoomSettingsPanel } from "./room-settings-panel";
import {
  TaskActivityBlock,
  TaskStatusPill,
} from "./runtime-status/task-activity-block";
import type { TaskCommand } from "./runtime-status/task-command";

afterEach(() => {
  cleanup();
});

const sponsor = {
  display_name: "Leo",
  id: "actor_leo",
  kind: "human" as const,
};

const agent = {
  display_name: "Nova",
  id: "actor_nova",
  kind: "agent" as const,
};

function baseCard(
  overrides: Partial<DecisionMessageCard>,
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    decision_id: "decision_1",
    decision_owner: sponsor,
    intent: "decision_requested",
    kind: "agent_change",
    requester: agent,
    status: "pending",
    title: "Approve request",
    version: 1,
    ...overrides,
  };
}

describe("Room shell, decision cards, bootstrap queries & hit targets (#602 / #603)", () => {
  it("renders RoomSecondaryNavigation when a group room has created_by: null and keeps >= 32px hit targets", () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = runtime.seed.tenant;
    const roomWithNullCreator = {
      id: "room_nil_creator",
      tenant_id: tenant.id,
      kind: "room",
      name: "Core Design",
      created_at: "2026-11-01T00:00:00Z",
      updated_at: "2026-11-01T00:00:00Z",
      created_by: null,
      member_preview: [],
      read_through_room_seq: 0,
      unread_mention_count: 0,
      unread_message_count: 0,
    } as unknown as TeamHubRoomListItem;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RoomSecondaryNavigation
              accountId={runtime.seed.identity.account.id}
              actorId={sponsor.id}
              onCloseMobile={vi.fn()}
              onCreateRoom={vi.fn()}
              rooms={[roomWithNullCreator]}
              tenant={tenant}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByRole("link", { name: "Core Design" })).toBeVisible();

    // #603: sidebar create, more actions (which houses Pin/Rename/etc.),
    // and filter/sort trigger all >= 32px; mark-all-read stays hidden when 0 unread.
    const createButton = screen.getByRole("button", { name: /Create chat/i });
    expect(createButton).toHaveClass("size-8");
    const moreButton = screen.getByRole("button", {
      name: /More actions for Core Design/i,
    });
    expect(moreButton).toHaveClass("size-8");
    const filterSortButton = screen.getByRole("button", {
      name: /Filter & sort/i,
    });
    expect(filterSortButton).toHaveClass("ui-button-icon");
    expect(
      screen.queryByRole("button", { name: /Mark all.*read/i }),
    ).not.toBeInTheDocument();
  });

  it("renders CatchUpPage back-to-chats link with min-h-8 (>= 32px) hit target (#603)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        {
          path: "/t/:tenantId/rooms/catch-up",
          element: (
            <QueryClientProvider client={queryClient}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <CatchUpPage />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          ),
        },
      ],
      { initialEntries: [`/t/${tenantId}/rooms/catch-up`] },
    );

    render(<RouterProvider router={router} />);
    const backLink = await screen.findByRole("link", {
      name: /Back to chats/i,
    });
    expect(backLink).toHaveClass("min-h-8");
  });

  it("guards latest_message missing author in useAnotherMeArrival", () => {
    const room = {
      id: "room_am",
      tenant_id: "tenant-1",
      kind: "direct",
      name: "Another Me",
      latest_message: {
        id: "msg_latest",
        raw_message: "Ping",
        author: undefined,
      },
    } as unknown as TeamHubRoomListItem;

    const { result } = renderHook(() =>
      useAnotherMeArrival({
        activeRoomId: "room_other",
        agentActorId: "actor_am",
        anotherMeRoomId: "room_am",
        rooms: [room],
      }),
    );

    expect(result.current.arrival).toBeUndefined();
  });

  it("guards missing decision_owner and requester in pendingDecisionsByRequester and null items in orderRoomMessages", () => {
    expect(
      orderRoomMessages([{ items: null as unknown as TeamHubMessage[] }]),
    ).toEqual([]);

    const messages = [
      {
        id: "m1",
        created_at: "2026-11-01T10:00:00Z",
        card: {
          status: "pending",
          decision_owner: undefined,
          requester: agent,
        },
      },
      {
        id: "m2",
        created_at: "2026-11-01T10:01:00Z",
        card: {
          status: "pending",
          decision_owner: sponsor,
          requester: null,
        },
      },
    ] as unknown as TeamHubMessage[];

    const result = pendingDecisionsByRequester(
      messages,
      sponsor.id,
      Date.parse("2026-11-01T10:02:00Z"),
    );
    expect(result.since.size).toBe(0);
  });

  it("guards agent_change changes: null, unknown field enum, and prompt after: null", () => {
    const nullChanges = baseCard({
      kind: "agent_change",
      decision_owner: null as unknown as typeof sponsor,
      agent_change: {
        action: "update",
        agent_name: "Nova",
        changes: null as unknown as never[],
      },
    });
    const { rerender } = render(
      <DecisionCard
        card={nullChanges}
        currentActorId={sponsor.id}
        messageId="m1"
        onDecision={vi.fn()}
        roomId="r1"
        tenantId="t1"
      />,
    );
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByRole("button", { expanded: true })).toBeVisible();

    const unknownField = baseCard({
      kind: "agent_change",
      agent_change: {
        action: "update",
        agent_name: "Nova",
        changes: [
          {
            field: "model_policy" as unknown as "name",
            before: "fast",
            after: "balanced",
          },
          {
            field: "prompt",
            after: null as unknown as string,
          },
        ],
      },
    });
    rerender(
      <DecisionCard
        card={unknownField}
        currentActorId={sponsor.id}
        messageId="m2"
        onDecision={vi.fn()}
        roomId="r1"
        tenantId="t1"
      />,
    );
    expect(screen.getByText("model_policy")).toBeInTheDocument();
    expect(screen.getByText("balanced")).toBeInTheDocument();
  });

  it("guards room_creation member_ids: null and initial_message_segments: null", () => {
    const card = baseCard({
      kind: "room_creation",
      room_creation: {
        name: "Launch Room",
        origin_room_id: "room_origin",
        member_ids: null as unknown as string[],
        initial_message_segments: null as unknown as never[],
      },
    });
    render(
      <DecisionCard
        card={card}
        currentActorId={sponsor.id}
        messageId="m3"
        onDecision={vi.fn()}
        roomId="r1"
        tenantId="t1"
      />,
    );
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByRole("button", { expanded: true })).toBeVisible();
  });

  it("guards runtime_permission script.body: null", () => {
    const card = baseCard({
      kind: "runtime_permission",
      runtime_permission: {
        input: "{}",
        kind: "code",
        rationale: "Deploy staging build",
        title: "Run deploy script",
        tool: "run_script",
        script: {
          path: "scripts/deploy.sh",
          body: null as unknown as string,
        },
      },
    });
    render(
      <DecisionCard
        card={card}
        currentActorId={sponsor.id}
        messageId="m4"
        onDecision={vi.fn()}
        roomId="r1"
        tenantId="t1"
      />,
    );
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByRole("button", { expanded: true })).toBeVisible();
    expect(screen.getAllByText(/scripts\/deploy\.sh/).length).toBeGreaterThan(
      0,
    );
  });

  it("does not mislabel unknown external_access_request providers as Linear", () => {
    const card = baseCard({
      kind: "external_access_request",
      external_access_request: {
        provider: "jira" as unknown as "linear",
        external_display_name: "Sam",
        external_user_id: "u_1",
        workspace_id: "ws_1",
        workspace_name: "Acme",
      } as NonNullable<DecisionMessageCard["external_access_request"]>,
    });
    render(
      <DecisionCard
        card={card}
        currentActorId={sponsor.id}
        messageId="m5"
        onDecision={vi.fn()}
        roomId="r1"
        tenantId="t1"
      />,
    );
    expect(screen.getByText(/Jira/)).toBeVisible();
    expect(screen.queryByText(/Linear/)).toBeNull();
  });

  it("normalizes items: null in tenantRoomsQueryOptions, roomMembersQueryOptions, and RoomSettingsPanel", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const roomId = runtime.seed.rooms[0]!.id;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: null as unknown as never[],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/members", () => ({
      items: null as unknown as never[],
      page: { has_more: false },
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const roomsPage = await queryClient.fetchQuery(
      tenantRoomsQueryOptions(runtime.client, tenantId),
    );
    expect(roomsPage.items).toEqual([]);

    const membersPage = await queryClient.fetchQuery(
      roomMembersQueryOptions(runtime.client, tenantId, roomId),
    );
    expect(membersPage.items).toEqual([]);

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RoomSettingsPanel roomId={roomId} tenantId={tenantId} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("panel-room-settings")).toBeVisible();
  });

  it("falls back safely for unknown TaskActivityBlock operation and TaskStatusPill status", () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ul>
            <TaskActivityBlock
              command={
                {
                  operation: "archive",
                  name: "Archive logs",
                } as unknown as TaskCommand
              }
            />
          </ul>
          <TaskStatusPill
            status={
              "queued_remote" as unknown as TeamHubTaskExecution["status"]
            }
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByText("archive")).toBeVisible();
    expect(screen.getByText("queued_remote")).toBeVisible();
  });

  it("filters [null] entries across tenantRooms, roomMembers, tenantAgents, and tenants bootstrap queries (#1606)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = runtime.seed.tenant;
    const room = runtime.seed.rooms[0]!;
    const validMember = {
      actor: {
        display_name: "Leo",
        id: "actor_leo",
        kind: "human" as const,
        tenant_id: tenant.id,
      },
      joined_at: "2026-11-01T00:00:00Z",
      role: "owner" as const,
      room_id: room.id,
    };
    const validAgent = {
      actor: {
        display_name: "Nova",
        id: "actor_nova",
        kind: "agent" as const,
        tenant_id: tenant.id,
      },
      created_at: "2026-11-01T00:00:00Z",
      created_by: {
        display_name: "Leo",
        id: "actor_leo",
        kind: "human" as const,
        tenant_id: tenant.id,
      },
      updated_at: "2026-11-01T00:00:00Z",
    };

    runtime.server.on("GET", "/v0/tenants", () => ({
      items: [null, tenant] as unknown as never[],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [null, room] as unknown as never[],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/members", () => ({
      items: [null, validMember] as unknown as never[],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [null, validAgent] as unknown as never[],
      page: { has_more: false },
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const tenantsPage = await queryClient.fetchQuery(
      teamHubTenantsQueryOptions(runtime.client),
    );
    expect(tenantsPage.items.map((t) => t.id)).toEqual([tenant.id]);

    const roomsPage = await queryClient.fetchQuery(
      tenantRoomsQueryOptions(runtime.client, tenant.id),
    );
    expect(roomsPage.items.map((r) => r.id)).toEqual([room.id]);

    const membersPage = await queryClient.fetchQuery(
      roomMembersQueryOptions(runtime.client, tenant.id, room.id),
    );
    expect(membersPage.items.map((m) => m.actor.id)).toEqual(["actor_leo"]);

    const agentsPage = await queryClient.fetchQuery(
      tenantAgentsQueryOptions(runtime.client, tenant.id),
    );
    expect(agentsPage.items.map((a) => a.actor.id)).toEqual(["actor_nova"]);
  });
});
