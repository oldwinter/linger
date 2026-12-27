import { QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  createMemoryRouter,
  MemoryRouter,
  Route,
  RouterProvider,
  Routes,
  useLocation,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAppQueryClient } from "@/app/query-client";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { RoomShell } from "@/features/rooms/room-shell";
import { GlobalSearchDialog } from "@/features/search/global-search-dialog";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { helperOverviewQueryKey } from "./helper-overview";
import { HelperRoomWorkspace } from "./helper-room-workspace";
import {
  RoomShellHelpersHost,
  useRoomShellHelpers,
} from "./room-shell-helpers-host";
import { SidebarHelperDialogsHost } from "./helper-sidebar-sections";
import { resolveHelperProfile } from "./profile";
import { useSidebarHelpers } from "./use-sidebar-helpers";

function LocationEcho() {
  const location = useLocation();
  return <div data-testid="qa-location">{location.pathname}</div>;
}

function makeAgent(
  id: string,
  name: string,
  overrides: Partial<TeamHubTenantAgent> = {},
): TeamHubTenantAgent {
  return {
    actor: {
      created_at: "2026-12-01T00:00:00Z",
      display_name: name,
      handle: name.toLowerCase().replace(/\s+/g, "-"),
      id,
      kind: "agent",
      tenant_id: "t-1",
    },
    agent_management_id: `mgmt-${id}`,
    agent_type: "general",
    configuration_revision: 1,
    created_at: "2026-12-01T00:00:00Z",
    created_by: {
      created_at: "2026-12-01T00:00:00Z",
      display_name: "Owner",
      id: "actor-owner",
      kind: "human",
      tenant_id: "t-1",
    },
    description: `${name} description`,
    helper_purpose: "one_time_goal",
    instructions: `${name} instructions`,
    status: "active",
    tenant_id: "t-1",
    updated_at: "2026-12-01T00:00:00Z",
    visibility_scope: "sponsor",
    ...overrides,
  } as TeamHubTenantAgent;
}

function makeDirectRoom(
  id: string,
  peerId: string,
  peerName: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    created_at: "2026-12-01T00:00:00Z",
    direct_peer: {
      created_at: "2026-12-01T00:00:00Z",
      display_name: peerName,
      id: peerId,
      kind: "agent",
      tenant_id: "t-1",
    },
    direct_peer_active: true,
    direct_peer_archived: false,
    id,
    kind: "direct",
    latest_room_seq: 1,
    name: peerName,
    participation: "member",
    read_through_room_seq: 1,
    tenant_id: "t-1",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-01T00:00:00Z",
    ...overrides,
  } as TeamHubRoomListItem;
}

describe("My Helpers QA interaction paths", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    vi.restoreAllMocks();
  });

  it("Cmd+K finds archived helpers, distinguishes direct_peer_archived from private chat archive, allows read-only inspection, and blocks dispatch without a room", async () => {
    const runtime = createTestTeamHubRuntime();
    const directRoomPostCalls: unknown[] = [];

    const activeAgent = makeAgent("actor-active", "Active Planner", {
      direct_room_id: "room-active",
      helper_purpose: "one_time_goal",
    });
    const privateArchivedRoomAgent = makeAgent(
      "actor-chat-archived",
      "Private Chat Agent",
      {
        direct_room_id: "room-private-archived",
        helper_purpose: "on_demand_qa",
        status: "active",
      },
    );
    const archivedWithRoom = makeAgent("actor-arch-room", "Archived Trip", {
      archived_at: "2026-12-10T00:00:00Z",
      direct_room_id: "room-arch-trip",
      helper_purpose: "one_time_goal",
      status: "archived",
    });
    const archivedNoRoom = makeAgent("actor-arch-empty", "Archived Empty", {
      archived_at: "2026-12-10T00:00:00Z",
      helper_purpose: "ongoing_help",
      status: "archived",
    });

    const roomPrivateArchived = makeDirectRoom(
      "room-private-archived",
      "actor-chat-archived",
      "Private Chat Agent",
      {
        archived_at: "2026-12-11T00:00:00Z",
        direct_peer_active: true,
        direct_peer_archived: false,
      },
    );
    const roomArchivedHelper = makeDirectRoom(
      "room-arch-trip",
      "actor-arch-room",
      "Archived Trip",
      {
        archived_at: undefined,
        direct_peer_active: false,
        direct_peer_archived: true,
      },
    );

    // Direct chat archive does NOT mark the active helper itself as archived.
    expect(
      resolveHelperProfile({
        agent: privateArchivedRoomAgent,
        currentActorId: "actor-owner",
        directRoom: roomPrivateArchived,
      }).archived,
    ).toBe(false);
    // Helper archive (`direct_peer_archived: true`) marks helper archived.
    expect(
      resolveHelperProfile({
        agent: archivedWithRoom,
        currentActorId: "actor-owner",
        directRoom: roomArchivedHelper,
      }).archived,
    ).toBe(true);

    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", ({ query }) => {
      if (query.get("status") === "archived") {
        return { items: [archivedWithRoom, archivedNoRoom] };
      }
      return { items: [activeAgent, privateArchivedRoomAgent] };
    });
    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [
        makeDirectRoom("room-active", "actor-active", "Active Planner"),
        roomPrivateArchived,
        roomArchivedHelper,
      ],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/messages/search", () => ({
      items: [],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/library/documents/search", () => ({
      items: [],
      page: { has_more: false },
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/direct-rooms",
      ({ body }) => {
        directRoomPostCalls.push(body);
        return { id: "room-unexpected" };
      },
    );

    const onClose = vi.fn();
    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/t-1/rooms/room-active/chat"]}>
            <Routes>
              <Route
                path="/t/:tenantId/rooms/:roomId/chat"
                element={
                  <>
                    <LocationEcho />
                    <GlobalSearchDialog onClose={onClose} tenantId="t-1" />
                  </>
                }
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const input = screen.getByRole("combobox");

    // 1. Private chat archive is distinct from helper archive (no Archived · Read-only helper badge)
    fireEvent.change(input, { target: { value: "Private Chat Agent" } });
    const privateRow = await screen.findByRole("option", {
      name: /Private Chat Agent/,
    });
    expect(
      privateRow.querySelector('[data-testid="search-archived-helper-badge"]'),
    ).toBeNull();
    expect(privateRow).toHaveTextContent("Archived");

    // 2. Archived helper without a room shows Archived · Read-only badge and refuses dispatch
    fireEvent.change(input, { target: { value: "Archived Empty" } });
    const emptyRow = await screen.findByRole("option", {
      name: /Archived Empty/,
    });
    expect(
      emptyRow.querySelector('[data-testid="search-archived-helper-badge"]'),
    ).toHaveTextContent("Archived · Read-only");
    fireEvent.click(emptyRow);
    expect(
      await screen.findByText(
        "Archived helpers are read-only and cannot start new chats. Restore this helper first.",
      ),
    ).toBeVisible();
    expect(directRoomPostCalls).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();

    // 3. Archived helper with existing direct room opens read-only history without POST /direct-rooms
    fireEvent.change(input, { target: { value: "Archived Trip" } });
    const tripRow = await screen.findByRole("option", {
      name: /Archived Trip/,
    });
    expect(
      tripRow.querySelector('[data-testid="search-archived-helper-badge"]'),
    ).toHaveTextContent("Archived · Read-only");
    fireEvent.click(tripRow);
    await waitFor(() => {
      expect(screen.getByTestId("qa-location")).toHaveTextContent(
        "/t/t-1/rooms/room-arch-trip/chat",
      );
    });
    expect(directRoomPostCalls).toHaveLength(0);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("submits the newer direct agent revision and instructions while the room overview is stale", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = createAppQueryClient();
    const room = makeDirectRoom("room-coach", "coach", "Coach");
    const original = makeAgent("coach", "Coach", {
      helper_purpose: "ongoing_help",
    });
    const direct = {
      ...original,
      configuration_revision: 2,
      instructions: "Use the latest notes.",
    };
    queryClient.setQueryData(helperOverviewQueryKey("t-1", "coach"), {
      agent: original,
      routines: [],
    });
    const patches: unknown[] = [];
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}",
      ({ body }) => {
        patches.push(body);
        return { configuration_revision: 3 };
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/helper-overview",
      () => ({ agent: { ...direct, configuration_revision: 3 }, routines: [] }),
    );
    const closeEdit = vi.fn();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <HelperRoomWorkspace
              accountId="acc-1"
              agentActorId="coach"
              archiveOpen={false}
              currentActorId="actor-owner"
              directAgent={direct}
              editOpen
              isRunning={false}
              onCloseArchive={vi.fn()}
              onCloseEdit={closeEdit}
              onCloseRestore={vi.fn()}
              onOpenRestore={vi.fn()}
              onOpenRoutines={vi.fn()}
              onOpenTaskPanel={vi.fn()}
              restoreOpen={false}
              room={room}
              rooms={[room]}
              tenantAgents={[direct]}
              tenantId="t-1"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    fireEvent.change(screen.getByDisplayValue("Coach"), {
      target: { value: "New coach" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(closeEdit).toHaveBeenCalledOnce());
    expect(patches).toMatchObject([
      {
        expected_configuration_revision: 2,
        instructions: direct.instructions,
        name: "New coach",
      },
    ]);
  });

  it("sidebar edit purpose hydrates real enabledRoutines and preserves pause-reminders default and confirmation", async () => {
    const runtime = createTestTeamHubRuntime();
    const ongoingAgent = makeAgent("actor-coach", "Weekly Coach", {
      description: "Weekly check-in helper",
      direct_room_id: "room-coach",
      helper_purpose: "ongoing_help",
      helper_rule: "Sunday at 18:00",
    });
    const coachRoom = makeDirectRoom(
      "room-coach",
      "actor-coach",
      "Weekly Coach",
    );
    const activeRoutine: TeamHubRoutine = {
      cadence: { kind: "weekly", timezone: "UTC" },
      created_at: "2026-12-01T00:00:00Z",
      created_by_actor_id: "actor-owner",
      enabled: true,
      id: "rt-weekly-1",
      instruction: "Weekly check-in",
      name: "Sunday Weekly Check-in",
      revision: 1,
      room_id: "room-coach",
      updated_at: "2026-12-01T00:00:00Z",
    };

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/helper-overview",
      () => ({
        active_run_count: 0,
        agent: ongoingAgent,
        direct_room_id: "room-coach",
        goals: [],
        knowledge_sources: [],
        pending_decisions: [],
        routines: [activeRoutine],
      }),
    );
    const patchedBodies: unknown[] = [];
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}",
      ({ body }) => {
        patchedBodies.push(body);
        return { configuration_revision: 2 };
      },
    );

    function SidebarEditHarness() {
      const { client } = useTeamHubRuntime();
      const t = useT();
      const state = useSidebarHelpers({
        accountId: "acc-1",
        actorId: "actor-owner",
        agents: [ongoingAgent],
        client,
        restoreRoomArchive: async () => undefined,
        rooms: [coachRoom],
        t,
        tenantId: "t-1",
      });
      return (
        <>
          <button
            onClick={() =>
              state.setHelperDialogIntent({
                agent: ongoingAgent,
                isWorking: false,
                mode: "edit",
                roomId: coachRoom.id,
              })
            }
            type="button"
          >
            Open sidebar edit
          </button>
          <SidebarHelperDialogsHost
            accountId="acc-1"
            actorId="actor-owner"
            archivedChats={[]}
            canArchiveOrRestoreRoom={() => false}
            onOpenAdvancedTemplates={() => undefined}
            state={state}
            tenantId="t-1"
          />
        </>
      );
    }

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/t-1/rooms/room-coach/chat"]}>
            <SidebarEditHarness />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open sidebar edit" }));

    // Wait for lazy HelperCreateEditDialog and hydrated overview routines
    const goalButton = await screen.findByRole("button", {
      name: "Get something done",
    });
    fireEvent.click(goalButton);
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    const confirmDialog = await screen.findByTestId(
      "helper-convert-confirm-dialog",
    );
    const pauseCheckbox = screen.getByTestId(
      "helper-convert-pause-reminders-checkbox",
    );
    expect(pauseCheckbox).toBeChecked();
    expect(confirmDialog).toHaveTextContent(
      "Pause 1 active reminder during this change",
    );

    fireEvent.click(screen.getByRole("button", { name: "Confirm change" }));

    await waitFor(() => {
      expect(patchedBodies).toHaveLength(1);
    });
    expect(patchedBodies[0]).toMatchObject({
      helper_purpose: "one_time_goal",
      pause_routines_on_purpose_change: true,
    });
  });

  it("provides existingHelpers reuse suggestions from Simple mode +, Cmd+K linger:new-helper, and Desktop /helpers/new", async () => {
    const desktopNavigateListeners: Array<(path: string) => void> = [];
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      window: {
        onNavigate: (listener: (path: string) => void) => {
          desktopNavigateListeners.push(listener);
          return () => {
            const idx = desktopNavigateListeners.indexOf(listener);
            if (idx >= 0) desktopNavigateListeners.splice(idx, 1);
          };
        },
      },
    };

    const runtime = createTestTeamHubRuntime();
    const anotherMeRoom = makeDirectRoom("room-me", "actor-me", "Another Me");
    const plannerAgent = makeAgent("actor-planner", "Release Planner", {
      description: "Release checklist and launch planning",
      direct_room_id: "room-planner",
      helper_purpose: "one_time_goal",
    });
    const archivedPlanner = makeAgent("actor-arch", "Archived Planner", {
      archived_at: "2026-12-01T00:00:00Z",
      description: "Old release checklist",
      direct_room_id: "room-arch",
      status: "archived",
    });

    runtime.server.on("GET", "/v0/me", () => ({
      account: { email: "owner@example.com", id: "acc-1" },
      actors: [
        {
          created_at: "2026-12-01T00:00:00Z",
          display_name: "Owner",
          id: "actor-owner",
          kind: "human",
          tenant_id: "t-1",
        },
      ],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}", () => ({
      created_at: "2026-12-01T00:00:00Z",
      id: "t-1",
      name: "Personal",
      slug: "personal",
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => ({
      agent_actor_id: "actor-me",
      room_id: "room-me",
    }));
    const roomsList = [
      anotherMeRoom,
      makeDirectRoom("room-planner", "actor-planner", "Release Planner"),
      makeDirectRoom("room-arch", "actor-arch", "Archived Planner", {
        direct_peer_active: false,
        direct_peer_archived: true,
      }),
    ];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: roomsList,
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", ({ query }) => {
      if (query.get("status") === "archived") {
        return { items: [archivedPlanner] };
      }
      return { items: [plannerAgent] };
    });
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/side-chats", () => ({
      items: [],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agent-availability",
      () => ({ items: [] }),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/room-activity", () => ({
      items: [],
    }));

    // Enable Simple mode for account acc-1 so the Simple mode `+` button renders
    window.localStorage.setItem("linger:interface:acc-1", "simple");

    function CreateHelperTrigger() {
      const mode = useInterfaceMode();
      return (
        <div data-testid="chat-body">
          <button onClick={() => mode?.createHelper?.()} type="button">
            New helper
          </button>
        </div>
      );
    }

    const router = createMemoryRouter(
      [
        {
          children: [
            {
              element: <CreateHelperTrigger />,
              path: "rooms/:roomId/chat",
            },
          ],
          element: <RoomShell />,
          path: "/t/:tenantId",
        },
      ],
      { initialEntries: ["/t/t-1/rooms/room-me/chat"] },
    );

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("chat-body")).toBeVisible();

    async function assertReuseSuggestionAppearsAndClose() {
      const intentInput = await screen.findByLabelText(
        "What would you like this helper to do?",
      );
      fireEvent.change(intentInput, {
        target: { value: "Help me with Release Planner checklist" },
      });
      const suggestions = await screen.findByTestId(
        "similar-helpers-suggestions",
      );
      expect(suggestions).toHaveTextContent("You can also ask Release Planner");
      expect(suggestions).not.toHaveTextContent("Archived Planner");
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => {
        expect(screen.queryByTestId("helper-create-edit-form")).toBeNull();
      });
    }

    // Entrypoint 1: Simple mode "+" button (RecentChats -> mode.createHelper)
    fireEvent.click(screen.getByRole("button", { name: "New helper" }));
    await assertReuseSuggestionAppearsAndClose();

    // Entrypoint 2: Cmd+K linger:new-helper event
    act(() => {
      window.dispatchEvent(new CustomEvent("linger:new-helper"));
    });
    await assertReuseSuggestionAppearsAndClose();

    // Entrypoint 3: Desktop App Menu /helpers/new navigation
    expect(desktopNavigateListeners.length).toBeGreaterThan(0);
    act(() => {
      for (const listener of desktopNavigateListeners) {
        listener("/helpers/new");
      }
    });
    await assertReuseSuggestionAppearsAndClose();
  });

  it("blocks same-tick double clicks on HelperRoomWorkspace archive and restore dialogs and unlocks on failure", async () => {
    const runtime = createTestTeamHubRuntime();
    const agent = makeAgent("actor-lock", "Archive Target", {
      configuration_revision: 4,
    });
    const room = makeDirectRoom("room-lock", "actor-lock", "Archive Target");

    let resolveArchiveFirst!: (value: unknown) => void;
    let archiveCalls = 0;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/helper-overview",
      () => ({
        active_run_count: 0,
        agent,
        knowledge_sources: [],
        pending_decisions: [],
        routines: [],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/archive-preview",
      () => ({
        active_runs: [],
        configuration_revision: 4,
        open_work_items: [],
        pending_decisions: [],
        routines_to_pause: [],
      }),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
      items: [],
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/archive",
      () => {
        archiveCalls += 1;
        if (archiveCalls === 1) {
          return new Promise((resolve) => {
            resolveArchiveFirst = resolve;
          });
        }
        return {
          agent: { ...agent, configuration_revision: 5, status: "archived" },
        };
      },
    );

    const onCloseArchive = vi.fn();
    const onCloseRestore = vi.fn();
    const queryClient = createAppQueryClient();
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <HelperRoomWorkspace
              accountId="acc-1"
              agentActorId="actor-lock"
              archiveOpen
              currentActorId="actor-owner"
              directAgent={agent}
              editOpen={false}
              isRunning={false}
              onCloseArchive={onCloseArchive}
              onCloseEdit={vi.fn()}
              onCloseRestore={onCloseRestore}
              onOpenRestore={vi.fn()}
              onOpenRoutines={vi.fn()}
              onOpenTaskPanel={vi.fn()}
              restoreOpen={false}
              room={room}
              rooms={[room]}
              tenantAgents={[agent]}
              tenantId="t-1"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const confirmArchiveBtn = await screen.findByRole("button", {
      name: "Confirm archive",
    });
    fireEvent.click(confirmArchiveBtn);
    fireEvent.click(confirmArchiveBtn);

    await waitFor(() => expect(archiveCalls).toBe(1));

    // Reject first archive attempt and verify retry works once unlocked.
    resolveArchiveFirst(
      teamHubErrorResponse(503, "SERVICE_UNAVAILABLE", "Archive unavailable"),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Archive unavailable",
    );

    const retryArchiveBtn = screen.getByRole("button", {
      name: "Confirm archive",
    });
    fireEvent.click(retryArchiveBtn);
    fireEvent.click(retryArchiveBtn);
    await waitFor(() => expect(onCloseArchive).toHaveBeenCalledOnce());
    expect(archiveCalls).toBe(2);

    // Verify restore dialog lock and unlock on failure.
    let resolveRestoreFirst!: (value: unknown) => void;
    let restoreCalls = 0;
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/restore",
      () => {
        restoreCalls += 1;
        if (restoreCalls === 1) {
          return new Promise((resolve) => {
            resolveRestoreFirst = resolve;
          });
        }
        return {
          agent: { ...agent, configuration_revision: 6, status: "active" },
        };
      },
    );

    const archivedAgent = {
      ...agent,
      archived_at: "2026-12-02T00:00:00Z",
      configuration_revision: 5,
      status: "archived" as const,
    };
    const archivedRoom = {
      ...room,
      archived_at: "2026-12-02T00:00:00Z",
      direct_peer_archived: true,
    };

    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <HelperRoomWorkspace
              accountId="acc-1"
              agentActorId="actor-lock"
              archiveOpen={false}
              currentActorId="actor-owner"
              directAgent={archivedAgent}
              editOpen={false}
              isRunning={false}
              onCloseArchive={onCloseArchive}
              onCloseEdit={vi.fn()}
              onCloseRestore={onCloseRestore}
              onOpenRestore={vi.fn()}
              onOpenRoutines={vi.fn()}
              onOpenTaskPanel={vi.fn()}
              restoreOpen
              room={archivedRoom}
              rooms={[archivedRoom]}
              tenantAgents={[archivedAgent]}
              tenantId="t-1"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const confirmRestoreBtn = await screen.findByRole("button", {
      name: "Confirm restore",
    });
    fireEvent.click(confirmRestoreBtn);
    fireEvent.click(confirmRestoreBtn);
    await waitFor(() => expect(restoreCalls).toBe(1));

    resolveRestoreFirst(
      teamHubErrorResponse(503, "SERVICE_UNAVAILABLE", "Restore unavailable"),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Restore unavailable",
    );

    const retryRestoreBtn = screen.getByRole("button", {
      name: "Confirm restore",
    });
    fireEvent.click(retryRestoreBtn);
    fireEvent.click(retryRestoreBtn);
    await waitFor(() => expect(onCloseRestore).toHaveBeenCalledOnce());
    expect(restoreCalls).toBe(2);
  });

  it("blocks same-tick double clicks in sidebar and shell helper archive/restore hosts", async () => {
    const runtime = createTestTeamHubRuntime();
    const agent = makeAgent("actor-sidebar-lock", "Sidebar Helper", {
      configuration_revision: 2,
    });
    const room = makeDirectRoom(
      "room-sidebar-lock",
      "actor-sidebar-lock",
      "Sidebar Helper",
    );
    const archivedRoom = makeDirectRoom(
      "room-shell-restore",
      "actor-shell-restore",
      "Shell Archived Helper",
      {
        archived_at: "2026-12-02T00:00:00Z",
        direct_peer_archived: true,
      },
    );

    let resolveSidebarArchive!: (value: unknown) => void;
    let sidebarArchiveCalls = 0;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/archive-preview",
      () => ({
        active_runs: [],
        configuration_revision: 2,
        open_work_items: [],
        pending_decisions: [],
        routines_to_pause: [],
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/archive",
      () => {
        sidebarArchiveCalls += 1;
        return new Promise((resolve) => {
          resolveSidebarArchive = resolve;
        });
      },
    );

    let resolveShellRestore!: (value: unknown) => void;
    let shellRestoreCalls = 0;
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/restore",
      () => {
        shellRestoreCalls += 1;
        return new Promise((resolve) => {
          resolveShellRestore = resolve;
        });
      },
    );

    function Harness() {
      const { client } = useTeamHubRuntime();
      const t = useT();
      const sidebarState = useSidebarHelpers({
        accountId: "acc-1",
        actorId: "actor-owner",
        agents: [agent],
        client,
        restoreRoomArchive: vi.fn().mockResolvedValue(undefined),
        rooms: [room],
        t,
        tenantId: "t-1",
      });
      const shellController = useRoomShellHelpers({
        rooms: [archivedRoom],
        tenantId: "t-1",
      });

      return (
        <div>
          <button
            onClick={() =>
              sidebarState.setArchiveHelperTarget({
                agent,
                isWorking: false,
                room,
              })
            }
            type="button"
          >
            Open sidebar archive
          </button>
          <button
            onClick={() =>
              shellController.requestRestore({
                actorId: "actor-shell-restore",
                configurationRevision: 3,
                isArchivedAgent: true,
                name: "Shell Archived Helper",
                roomId: archivedRoom.id,
              })
            }
            type="button"
          >
            Open shell restore
          </button>
          <SidebarHelperDialogsHost
            accountId="acc-1"
            actorId="actor-owner"
            archivedChats={[]}
            canArchiveOrRestoreRoom={() => true}
            onOpenAdvancedTemplates={vi.fn()}
            state={sidebarState}
            tenantId="t-1"
          />
          <RoomShellHelpersHost
            accountId="acc-1"
            controller={shellController}
            tenantId="t-1"
          />
        </div>
      );
    }

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <Harness />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Open sidebar archive" }),
    );
    const confirmArchiveBtn = await screen.findByRole("button", {
      name: "Confirm archive",
    });
    fireEvent.click(confirmArchiveBtn);
    fireEvent.click(confirmArchiveBtn);
    await waitFor(() => expect(sidebarArchiveCalls).toBe(1));
    resolveSidebarArchive({
      agent: { ...agent, configuration_revision: 3, status: "archived" },
    });
    await waitFor(() =>
      expect(screen.queryByTestId("helper-archive-dialog")).toBeNull(),
    );

    fireEvent.click(screen.getByRole("button", { name: "Open shell restore" }));
    const confirmRestoreBtn = await screen.findByRole("button", {
      name: "Confirm restore",
    });
    fireEvent.click(confirmRestoreBtn);
    fireEvent.click(confirmRestoreBtn);
    await waitFor(() => expect(shellRestoreCalls).toBe(1));
    resolveShellRestore({
      agent: makeAgent("actor-shell-restore", "Shell Archived Helper", {
        configuration_revision: 4,
      }),
    });
    await waitFor(() =>
      expect(screen.queryByTestId("helper-restore-dialog")).toBeNull(),
    );
  });
});
