import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  createMemoryRouter,
  MemoryRouter,
  Route,
  RouterProvider,
  Routes,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearToasts } from "@/components/ui/toast-store";
import { LiveCenterAutomationsSection } from "@/features/rooms/action-center/live-center-automations";
import { modeKey } from "@/features/rooms/interface-mode/discovery";
import {
  roomRoutinesQueryKey,
  teamHubIdentityQueryOptions,
  teamHubTenantQueryOptions,
  tenantRoutinesQueryKey,
} from "@/features/rooms/room-queries";
import { RoomShell } from "@/features/rooms/room-shell";
import { RoutinesPage } from "@/features/routines/routines-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { restoreHelper } from "./helper-contract";

vi.mock("@/features/rooms/room-mention-notifications", () => ({
  useRoomMentionNotifications: () => {},
}));

const TENANT_ID = "tenant-northstar";

function makeHelperRoom({
  archived,
  id,
  name,
  peerId,
}: {
  archived: boolean;
  id: string;
  name: string;
  peerId: string;
}): TeamHubRoomListItem {
  return {
    id,
    tenant_id: TENANT_ID,
    name,
    description: "",
    kind: "direct",
    direct_peer: {
      id: peerId,
      tenant_id: TENANT_ID,
      kind: "agent",
      display_name: name,
    },
    direct_peer_active: !archived,
    direct_peer_archived: archived,
    created_by: {
      id: "actor-human",
      tenant_id: TENANT_ID,
      kind: "human",
      display_name: "Alice",
    },
    latest_room_seq: 1,
    read_through_room_seq: 1,
    unread_mention_count: 0,
    unread_message_count: 0,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
  };
}

function makePausedRoutine({
  id,
  name,
  peerId,
  roomId,
}: {
  id: string;
  name: string;
  peerId: string;
  roomId: string;
}): TeamHubRoutine {
  return {
    id,
    room_id: roomId,
    created_by_actor_id: "actor-human",
    mention_actor_id: peerId,
    name,
    instruction: "Check weekly summary",
    cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
    enabled: false,
    revision: 2,
    created_at: "2026-12-05T00:00:00Z",
    updated_at: "2026-12-10T00:00:00Z",
  };
}

beforeEach(() => {
  clearToasts();
});

afterEach(() => {
  clearToasts();
});

describe("My Helpers + Global Routines (#958) + Live Center (#954)", () => {
  it("blocks re-enabling or targeting archived helpers from Global Routines, and keeps routines paused after restore until explicitly enabled", async () => {
    const runtime = createTestTeamHubRuntime();
    let helperArchived = true;
    const patchCalls: Array<{ body: unknown; routineId: string }> = [];
    const runCalls: string[] = [];

    let currentRoutines: TeamHubRoutine[] = [
      makePausedRoutine({
        id: "routine-helper-weekly",
        name: "Weekly Habits Check-in",
        peerId: "actor-helper-ongoing",
        roomId: "room-helper-ongoing",
      }),
      {
        id: "routine-active-helper",
        room_id: "room-helper-active",
        created_by_actor_id: "actor-human",
        mention_actor_id: "actor-helper-active",
        name: "Morning Desk Digest",
        instruction: "Summarize today",
        cadence: { kind: "daily", timezone: "UTC", hour: 8, minute: 0 },
        enabled: true,
        next_run_at: "2026-12-14T08:00:00Z",
        revision: 1,
        created_at: "2026-12-06T00:00:00Z",
        updated_at: "2026-12-06T00:00:00Z",
      },
    ];

    runtime.server.on("GET", "/v0/tenants/{tenantId}/routines", () => ({
      items: currentRoutines,
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [
        makeHelperRoom({
          archived: helperArchived,
          id: "room-helper-ongoing",
          name: "Weekly Coach",
          peerId: "actor-helper-ongoing",
        }),
        makeHelperRoom({
          archived: false,
          id: "room-helper-active",
          name: "Daily Desk",
          peerId: "actor-helper-active",
        }),
      ],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [
        {
          actor: {
            id: "actor-helper-active",
            tenant_id: TENANT_ID,
            kind: "agent",
            display_name: "Daily Desk",
          },
          agent_management_id: "mgmt-active",
          agent_type: "general",
          configuration_revision: 1,
          created_by: {
            id: "actor-human",
            tenant_id: TENANT_ID,
            kind: "human",
            display_name: "Alice",
          },
          helper_purpose: "ongoing_help",
          status: "active",
          visibility_scope: "private",
        },
      ],
      page: { has_more: false },
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/restore",
      () => {
        helperArchived = false;
        return {
          agent: {
            actor: {
              id: "actor-helper-ongoing",
              tenant_id: TENANT_ID,
              kind: "agent",
              display_name: "Weekly Coach",
            },
            agent_management_id: "mgmt-ongoing",
            agent_type: "general",
            configuration_revision: 3,
            created_by: {
              id: "actor-human",
              tenant_id: TENANT_ID,
              kind: "human",
              display_name: "Alice",
            },
            helper_purpose: "ongoing_help",
            status: "active",
            visibility_scope: "private",
          },
          restored_at: "2026-12-13T15:50:00Z",
          routines_remain_paused: true,
        };
      },
    );
    runtime.server.on(
      "PATCH",
      "/v0/routines/{routineId}",
      ({ body, params }) => {
        patchCalls.push({ body, routineId: params.routineId! });
        const patch = body as { enabled?: boolean };
        let updated: TeamHubRoutine | undefined;
        currentRoutines = currentRoutines.map((item) => {
          if (item.id !== params.routineId) return item;
          updated = {
            ...item,
            enabled: patch.enabled ?? item.enabled,
            revision: item.revision + 1,
          };
          return updated;
        });
        return updated!;
      },
    );
    runtime.server.on("POST", "/v0/routines/{routineId}/run", ({ params }) => {
      runCalls.push(params.routineId!);
      return currentRoutines.find((item) => item.id === params.routineId)!;
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${TENANT_ID}/automations`]}>
            <Routes>
              <Route
                element={<RoutinesPage />}
                path="/t/:tenantId/automations"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const archivedGroup = await screen.findByTestId(
      "routines-group-room-helper-ongoing",
    );
    const archivedRow = within(archivedGroup).getByTestId(
      "global-routine-row-routine-helper-weekly",
    );

    // 1. Archived helper (direct_peer_archived: true, archived_at undefined) is read-only.
    expect(within(archivedGroup).getByText("Archived")).toBeVisible();
    expect(
      within(archivedGroup).queryByRole("button", {
        name: /New automation|Add automation/i,
      }),
    ).toBeNull();
    expect(within(archivedRow).getByText("Archived · Read-only")).toBeVisible();
    const archivedSwitch = within(archivedRow).getByRole("switch");
    expect(archivedSwitch).toBeDisabled();
    expect(archivedSwitch).toHaveAttribute("aria-checked", "false");
    expect(
      within(archivedRow).queryByRole("button", { name: "Run now" }),
    ).toBeNull();
    expect(
      within(archivedRow).queryByRole("button", { name: "Edit automation" }),
    ).toBeNull();
    expect(
      within(archivedRow).queryByRole("button", { name: "Delete automation" }),
    ).toBeNull();
    fireEvent.click(archivedSwitch);
    expect(patchCalls).toHaveLength(0);
    expect(runCalls).toHaveLength(0);

    // 2. Archived helper never appears in the New Routine target picker.
    fireEvent.click(screen.getByTestId("global-new-routine-button"));
    const targetDialog = await screen.findByRole("dialog", {
      name: "Choose Agent or Room",
    });
    expect(
      within(targetDialog).queryByTestId(
        "routine-target-room-room-helper-ongoing",
      ),
    ).toBeNull();
    expect(
      within(targetDialog).getByTestId(
        "routine-target-room-room-helper-active",
      ),
    ).toBeVisible();
    fireEvent.click(
      within(targetDialog).getByRole("button", { name: "Close" }),
    );

    // 3. Restoring the helper invalidates global + room routines and keeps reminders OFF.
    await act(async () => {
      await restoreHelper(runtime.client, queryClient, {
        agentId: "actor-helper-ongoing",
        expectedConfigurationRevision: 2,
        roomId: "room-helper-ongoing",
        tenantId: TENANT_ID,
      });
    });

    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: tenantRoutinesQueryKey(TENANT_ID),
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: roomRoutinesQueryKey(TENANT_ID, "room-helper-ongoing"),
    });

    await waitFor(() => {
      const restoredRow = screen.getByTestId(
        "global-routine-row-routine-helper-weekly",
      );
      expect(within(restoredRow).getByRole("switch")).not.toBeDisabled();
    });

    // Still paused until the user explicitly turns it back on.
    const restoredRow = screen.getByTestId(
      "global-routine-row-routine-helper-weekly",
    );
    const restoredSwitch = within(restoredRow).getByRole("switch");
    expect(restoredSwitch).toHaveAttribute("aria-checked", "false");
    expect(patchCalls).toHaveLength(0);

    // Explicit user click re-enables the reminder.
    fireEvent.click(restoredSwitch);
    await waitFor(() => expect(patchCalls).toHaveLength(1));
    expect(patchCalls[0]).toEqual({
      body: { enabled: true, expected_revision: 2 },
      routineId: "routine-helper-weekly",
    });
  });

  it("excludes archived helpers from Live Center Automations so paused reminders cannot be resumed there", async () => {
    const runtime = createTestTeamHubRuntime();
    const fetchedRoomIds: string[] = [];

    runtime.server.on("GET", "/v0/rooms/{roomId}/routines", ({ params }) => {
      fetchedRoomIds.push(params.roomId!);
      return {
        items:
          params.roomId === "room-helper-active"
            ? [
                {
                  id: "routine-active-lc",
                  room_id: "room-helper-active",
                  created_by_actor_id: "actor-human",
                  mention_actor_id: "actor-helper-active",
                  name: "Active Helper Check",
                  instruction: "Run check",
                  cadence: {
                    kind: "daily",
                    timezone: "UTC",
                    hour: 9,
                    minute: 0,
                  },
                  enabled: true,
                  next_run_at: "2026-12-14T09:00:00Z",
                  revision: 1,
                  created_at: "2026-12-06T00:00:00Z",
                  updated_at: "2026-12-06T00:00:00Z",
                },
              ]
            : [
                makePausedRoutine({
                  id: "routine-archived-lc",
                  name: "Archived Helper Reminder",
                  peerId: "actor-helper-archived",
                  roomId: "room-helper-archived",
                }),
              ],
        page: { has_more: false },
      };
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LiveCenterAutomationsSection
            agentActorId={null}
            nowMs={Date.parse("2026-12-13T15:00:00Z")}
            onJumpToRoom={() => {}}
            query=""
            rooms={[
              makeHelperRoom({
                archived: true,
                id: "room-helper-archived",
                name: "Archived Coach",
                peerId: "actor-helper-archived",
              }),
              makeHelperRoom({
                archived: false,
                id: "room-helper-active",
                name: "Active Coach",
                peerId: "actor-helper-active",
              }),
            ]}
            tenantId={TENANT_ID}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Active Helper Check")).toBeVisible();
    expect(screen.queryByText("Archived Helper Reminder")).toBeNull();
    expect(fetchedRoomIds).toEqual(["room-helper-active"]);
  });

  it("keeps New Helper, Global Routines page, and Live Center coexisting cleanly in RoomShell", async () => {
    const runtime = createTestTeamHubRuntime();
    const accountId = runtime.seed.identity.account.id;
    const tenant = runtime.seed.tenant;
    const modeStorageKey = modeKey(accountId);
    localStorage.setItem(
      modeStorageKey,
      JSON.stringify({
        actions: {},
        days: [],
        explored: false,
        mode: "expert",
        quiet: true,
      }),
    );

    runtime.server.on("GET", "/v0/tenants/{tenantId}/routines", () => ({
      items: [],
      page: { has_more: false },
    }));

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { gcTime: Infinity, retry: false, staleTime: Infinity },
      },
    });
    queryClient.setQueryData(
      teamHubIdentityQueryOptions(runtime.client).queryKey,
      runtime.seed.identity,
    );
    queryClient.setQueryData(
      teamHubTenantQueryOptions(runtime.client, tenant.id).queryKey,
      tenant,
    );

    const router = createMemoryRouter(
      [
        {
          path: "/t/:tenantId",
          element: <RoomShell />,
          children: [
            { path: "routines", element: <RoutinesPage /> },
            {
              path: "*",
              element: <div data-testid="room-chat-body">Chat content</div>,
            },
          ],
        },
      ],
      { initialEntries: [`/t/${tenant.id}/routines`] },
    );

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(await screen.findByTestId("global-routines-page")).toBeVisible();

      // Open New Helper dialog directly while on Global Routines page.
      act(() => {
        window.dispatchEvent(new CustomEvent("linger:new-helper"));
      });
      const helperDialog = await screen.findByRole("dialog", {
        name: "What would you like help with?",
      });
      expect(helperDialog).toBeVisible();
      fireEvent.click(
        within(helperDialog).getByRole("button", { name: "Cancel" }),
      );
      await waitFor(() =>
        expect(
          screen.queryByRole("dialog", {
            name: "What would you like help with?",
          }),
        ).toBeNull(),
      );
      expect(screen.getByTestId("global-routines-page")).toBeVisible();

      // Clicking Action Center from Global Routines transitions into Rooms + Live Center cleanly.
      const primary = screen.getByRole("navigation", {
        name: "Primary navigation",
      });
      fireEvent.click(
        within(primary).getByRole("button", { name: /^Action Center/ }),
      );
      expect(await screen.findByTestId("live-center-panel")).toBeVisible();
      expect(router.state.location.pathname).toMatch(/\/rooms\/.*\/chat$/);
    } finally {
      localStorage.removeItem(modeStorageKey);
    }
  });
});
