import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AccountMenu } from "@/features/auth/account-menu";
import { CoreModulesProvider } from "@/features/core-modules/core-modules-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { RoomNavigation } from "./room-navigation";
import { navigationFixture } from "./room-navigation.fixtures";
import {
  groupRunningTasksByRoom,
  indexFailedRoomsById,
  useRoomActivity,
} from "./use-room-activity";

describe("Shell [null] payload safety and work-dashboard Core Module gate (#1767)", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders AccountMenu safely when identity.actors contains null entries", () => {
    render(
      <AccountMenu
        identity={{
          account: {
            created_at: "2026-12-01T00:00:00Z",
            email: "owner@example.com",
            id: "acc-1",
          },
          actors: [null as never],
          tenants: [],
        }}
        isPending={false}
        onLogout={vi.fn()}
        onNavigate={vi.fn()}
        onOpenSettings={vi.fn()}
        tenantId="tenant-1"
      />,
    );

    expect(screen.getByRole("button")).toBeInTheDocument();
  });

  it("filters null entries in room-activity failed_rooms and running_tasks without crashing", async () => {
    expect(indexFailedRoomsById([null as never]).size).toBe(0);
    expect(groupRunningTasksByRoom([null as never]).size).toBe(0);

    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/room-activity", () => ({
      failed_room_ids: [null, "room-fail"],
      failed_rooms: [
        null,
        {
          failure_summary: "timeout",
          room_id: "room-fail",
        },
      ],
      running_room_ids: [null, "room-live"],
      running_tasks: [
        null,
        {
          origin_room_id: "room-live",
          status: "running",
          task_id: "task-1",
        },
      ],
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result } = renderHook(() => useRoomActivity(tenantId, true), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            {children}
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      ),
    });

    await waitFor(() => expect(result.current.isHealthy).toBe(true));
    expect(result.current.runningRoomIds).toEqual(["room-live"]);
    expect(result.current.failedRooms).toHaveLength(1);
    expect(result.current.failedRoomsByRoomId.get("room-fail")?.room_id).toBe(
      "room-fail",
    );
    expect(result.current.runningTasksByRoom.get("room-live")).toHaveLength(1);
  });

  it("hides task-board contextual rail switch and dashboard sidebar toggle when work-dashboard is disabled", async () => {
    const fixture = await navigationFixture();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const roomId = fixture.rooms[0]!.id;

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={fixture.runtime}>
          <CoreModulesProvider
            accountId="account-owner"
            initialOverride={{ disabledIds: ["work-dashboard"] }}
          >
            <MemoryRouter
              initialEntries={[`/t/${fixture.tenant.id}/rooms/${roomId}`]}
            >
              <Routes>
                <Route
                  element={
                    <RoomNavigation
                      accountId="account-owner"
                      mobileOpen={false}
                      onCloseMobile={() => {}}
                      onCreateRoom={() => {}}
                      rooms={fixture.rooms}
                      tenant={fixture.tenant}
                      username="owner"
                    />
                  }
                  path="/t/:tenantId/rooms/:roomId"
                />
              </Routes>
            </MemoryRouter>
          </CoreModulesProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByTestId("rail-reveal-current");
    expect(
      screen.queryByTestId("rail-contextual-view-switch"),
    ).not.toBeInTheDocument();

    cleanup();

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={fixture.runtime}>
          <CoreModulesProvider
            accountId="account-owner"
            initialOverride={{ disabledIds: ["work-dashboard"] }}
          >
            <MemoryRouter
              initialEntries={[`/t/${fixture.tenant.id}/dashboard`]}
            >
              <Routes>
                <Route
                  element={
                    <RoomNavigation
                      accountId="account-owner"
                      mobileOpen={false}
                      onCloseMobile={() => {}}
                      onCreateRoom={() => {}}
                      rooms={fixture.rooms}
                      tenant={fixture.tenant}
                      username="owner"
                    />
                  }
                  path="/t/:tenantId/dashboard"
                />
              </Routes>
            </MemoryRouter>
          </CoreModulesProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      screen.queryByTestId("rail-contextual-view-switch"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("desktop-sidebar-toggle"),
    ).not.toBeInTheDocument();
  });
});
