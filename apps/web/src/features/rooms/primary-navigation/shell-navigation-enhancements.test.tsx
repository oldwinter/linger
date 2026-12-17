import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CoreModuleRouteGate } from "@/features/core-modules/core-module-route-gate";
import { writeDisabledCoreModules } from "@/features/core-modules/core-modules-store";
import { LibraryLayout } from "@/features/library/library-layout";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { WorkItemsPage } from "@/features/work-items/work-items-page";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { RoomSecondaryNavigation } from "../room-secondary-navigation";
import { RoomShell } from "../room-shell";
import {
  dispatchRevealCurrent,
  resetRevealCurrentStateForTest,
} from "./shell-navigation-bridge";

function createTestRouter(initialEntry: string) {
  return createMemoryRouter(
    [
      {
        children: [
          {
            element: <div>Room chat body</div>,
            path: "rooms/:roomId/chat",
          },
          {
            children: [
              { element: <div>Library overview</div>, path: "library" },
              {
                element: (
                  <CoreModuleRouteGate moduleId="personal-knowledge">
                    <div>Wiki home</div>
                  </CoreModuleRouteGate>
                ),
                path: "library/wiki",
              },
              {
                element: (
                  <CoreModuleRouteGate moduleId="personal-knowledge">
                    <div>Wiki graph</div>
                  </CoreModuleRouteGate>
                ),
                path: "library/wiki/graph",
              },
              {
                element: <div>Document body</div>,
                path: "documents/:documentId",
              },
            ],
            element: <LibraryLayout />,
          },
          {
            element: <WorkItemsPage />,
            path: "dashboard",
          },
          {
            element: <div>Work item story page</div>,
            path: "work-items/:workItemId",
          },
          {
            element: <div>Briefing page</div>,
            path: "briefing",
          },
          {
            element: <div>Studio page</div>,
            path: "studio",
          },
        ],
        element: <RoomShell />,
        path: "/t/:tenantId",
      },
    ],
    { initialEntries: [initialEntry] },
  );
}

describe("Shell navigation enhancements (P0, P1, P2)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetRevealCurrentStateForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("unifies the top-bar sidebar toggle across Messages, Library, Wiki, and Dashboard and hides contextual tools on Briefing", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
      items: [],
      next_cursor: null,
    }));
    const router = createTestRouter("/t/tenant-northstar/rooms/room-all/chat");
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <Suspense fallback={null}>
            <RouterProvider router={router} />
          </Suspense>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Room chat body")).toBeVisible();
    const topbar = screen.getByTestId("shell-topbar");
    expect(within(topbar).getByTestId("chat-list-toggle")).toBeVisible();
    expect(within(topbar).getByTestId("nav-history-back")).toBeDisabled();
    expect(within(topbar).getByTestId("nav-history-forward")).toBeDisabled();

    // Contextual tools appear on Messages.
    expect(screen.getByTestId("rail-reveal-current")).toBeVisible();
    const viewSwitch = screen.getByTestId("rail-contextual-view-switch");
    expect(viewSwitch).toHaveAccessibleName("Task board");

    // Clicking Task board navigates to Dashboard in board view, enables Back,
    // and moves the unified toggle to Dashboard with no duplicate sidebar hide button.
    fireEvent.click(viewSwitch);
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/dashboard",
      ),
    );
    expect(router.state.location.search).toBe("?view=board");
    expect(within(topbar).getByTestId("nav-history-back")).toBeEnabled();
    const dashboardSidebar = await screen.findByRole("complementary", {
      name: "Tasks sidebar",
    });
    expect(
      within(dashboardSidebar).queryByRole("button", {
        name: "Hide Tasks sidebar",
      }),
    ).toBeNull();
    const unifiedToggle = within(topbar).getByTestId(
      "secondary-sidebar-toggle",
    );
    expect(unifiedToggle).toHaveAccessibleName("Hide Tasks sidebar");
    fireEvent.click(unifiedToggle);
    expect(
      screen.queryByRole("complementary", { name: "Tasks sidebar" }),
    ).toBeNull();
    expect(unifiedToggle).toHaveAccessibleName("Show Tasks sidebar");

    // Navigate to Library and confirm unified toggle owns Library sidebar.
    await act(async () => {
      await router.navigate("/t/tenant-northstar/library");
    });
    const librarySidebar = await screen.findByRole("complementary", {
      name: "Library sidebar",
    });
    expect(
      within(librarySidebar).queryByRole("button", {
        name: "Hide Library sidebar",
      }),
    ).toBeNull();
    expect(
      within(topbar).getByTestId("secondary-sidebar-toggle"),
    ).toHaveAccessibleName("Hide Library sidebar");

    // Navigate to a Work Item story route: Tasks stays active in primary nav,
    // while both the Board/List switch and Tasks sidebar toggle hide cleanly (#938).
    await act(async () => {
      await router.navigate("/t/tenant-northstar/work-items/wi-42");
    });
    expect(await screen.findByText("Work item story page")).toBeVisible();
    expect(screen.queryByTestId("rail-contextual-view-switch")).toBeNull();
    expect(within(topbar).queryByTestId("secondary-sidebar-toggle")).toBeNull();

    // Navigate to Briefing: both contextual rail tools and sidebar toggle hide cleanly.
    await act(async () => {
      await router.navigate("/t/tenant-northstar/briefing");
    });
    expect(await screen.findByText("Briefing page")).toBeVisible();
    expect(screen.queryByTestId("rail-contextual-tools")).toBeNull();
    expect(within(topbar).queryByTestId("secondary-sidebar-toggle")).toBeNull();
    expect(within(topbar).getByTestId("nav-history-back")).toBeEnabled();

    // Bottom ambient status bar stays hidden while its controls live in the
    // primary rail, settings, and overflow menus.
    expect(screen.queryByTestId("ambient-status-bar")).toBeNull();
  });

  it("expands a collapsed Room section and highlights the active Room on Reveal Current", async () => {
    const runtime = createTestTeamHubRuntime();
    const scrollIntoView = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(() => undefined);
    const router = createMemoryRouter(
      [
        {
          element: (
            <RoomSecondaryNavigation
              accountId={runtime.seed.identity.account.id}
              activeRoomId="room-all"
              anotherMeRoomId="room-another-me"
              onCloseMobile={() => {}}
              onCreateRoom={() => {}}
              rooms={runtime.seed.rooms}
              tenant={runtime.seed.tenant}
            />
          ),
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/rooms/room-all/chat"] },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Collapse the Messages section so room-all is hidden.
    const messagesHeader = screen.getByRole("button", { name: "Messages" });
    fireEvent.click(messagesHeader);
    expect(screen.queryByRole("link", { name: "all" })).toBeNull();

    // Trigger Reveal Current: section expands and active room highlights.
    await act(async () => {
      dispatchRevealCurrent("messages");
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    expect(await screen.findByRole("link", { name: "all" })).toBeVisible();
    const row = document.querySelector<HTMLElement>(
      '[data-reveal-room-id="room-all"]',
    );
    expect(row).not.toBeNull();
    await waitFor(() =>
      expect(row).toHaveAttribute("data-reveal-highlight", "true"),
    );
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it("renders expandable recent threads and running subtasks under the Another Me card", async () => {
    const runtime = createTestTeamHubRuntime();
    const anotherMeRoomId = "room-another-me";
    const threadRoom: TeamHubRoomListItem = {
      ...runtime.seed.rooms[0]!,
      created_at: "2026-12-09T08:00:00Z",
      id: "room-thread-research",
      kind: "thread",
      name: "RSI recursive self-improvement digest",
      parent_room_id: anotherMeRoomId,
      unread_mention_count: 0,
      unread_message_count: 2,
      updated_at: "2026-12-09T08:50:00Z",
    };

    const router = createMemoryRouter(
      [
        {
          element: (
            <RoomSecondaryNavigation
              accountId={runtime.seed.identity.account.id}
              activeRoomId={anotherMeRoomId}
              anotherMeRoomId={anotherMeRoomId}
              onCloseMobile={() => {}}
              onCreateRoom={() => {}}
              rooms={[...runtime.seed.rooms, threadRoom]}
              runningTasks={[
                {
                  assignee_agent_id: "agent-researcher",
                  origin_room_id: anotherMeRoomId,
                  started_at: "2026-12-09T08:58:00Z",
                  status: "running",
                  task_id: "task-am-1",
                  title: "Scan nightly benchmarks",
                  work_item_id: "wi-am-1",
                },
              ]}
              tenant={runtime.seed.tenant}
            />
          ),
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      { initialEntries: [`/t/tenant-northstar/rooms/${anotherMeRoomId}/chat`] },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const toggle = screen.getByTestId("another-me-subitems-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveTextContent("2 active");

    // Both running subtask and recent thread appear under Another Me.
    expect(
      screen.getByRole("link", { name: /Scan nightly benchmarks/ }),
    ).toBeVisible();
    expect(
      screen.getByRole("link", {
        name: /RSI recursive self-improvement digest/,
      }),
    ).toHaveAttribute(
      "href",
      "/t/tenant-northstar/rooms/room-thread-research/chat",
    );

    // Collapsing hides the sub-list; clicking again restores it.
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByRole("link", { name: /Scan nightly benchmarks/ }),
    ).toBeNull();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByRole("link", { name: /Scan nightly benchmarks/ }),
    ).toBeVisible();
  });

  it("gates the top-bar Wiki sidebar toggle and left-rail Wiki contextual tools when personal-knowledge is disabled (#1745)", async () => {
    const runtime = createTestTeamHubRuntime();
    writeDisabledCoreModules(runtime.seed.identity.account.id, [
      "personal-knowledge",
    ]);

    const router = createTestRouter("/t/tenant-northstar/library/wiki");
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <Suspense fallback={null}>
            <RouterProvider router={router} />
          </Suspense>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId("core-module-gate-personal-knowledge"),
    ).toBeVisible();
    const topbar = screen.getByTestId("shell-topbar");
    expect(within(topbar).queryByTestId("secondary-sidebar-toggle")).toBeNull();
    expect(screen.queryByTestId("rail-contextual-tools")).toBeNull();
    expect(screen.queryByTestId("rail-reveal-current")).toBeNull();
    expect(screen.queryByTestId("rail-contextual-view-switch")).toBeNull();

    // Navigating to /library/wiki/graph while still disabled keeps controls gated.
    await act(async () => {
      await router.navigate("/t/tenant-northstar/library/wiki/graph");
    });
    expect(
      await screen.findByTestId("core-module-gate-personal-knowledge"),
    ).toBeVisible();
    expect(within(topbar).queryByTestId("secondary-sidebar-toggle")).toBeNull();
    expect(screen.queryByTestId("rail-contextual-tools")).toBeNull();

    // Ordinary Library routes keep their sidebar toggle and contextual tools.
    await act(async () => {
      await router.navigate("/t/tenant-northstar/library");
    });
    expect(await screen.findByText("Library overview")).toBeVisible();
    expect(
      within(topbar).getByTestId("secondary-sidebar-toggle"),
    ).toHaveAccessibleName("Hide Library sidebar");
    expect(screen.getByTestId("rail-reveal-current")).toHaveAccessibleName(
      "Reveal current document",
    );

    // Returning to /library/wiki and re-enabling Personal Wiki restores both controls.
    await act(async () => {
      await router.navigate("/t/tenant-northstar/library/wiki");
    });
    expect(
      await screen.findByTestId("core-module-gate-personal-knowledge"),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Enable Personal Wiki" }),
    );
    expect(await screen.findByText("Wiki home")).toBeVisible();
    expect(
      within(topbar).getByTestId("secondary-sidebar-toggle"),
    ).toHaveAccessibleName("Hide Wiki sidebar");
    expect(screen.getByTestId("rail-reveal-current")).toHaveAccessibleName(
      "Reveal current Wiki page",
    );
    expect(
      screen.getByTestId("rail-contextual-view-switch"),
    ).toHaveAccessibleName("Knowledge graph");
  });
});
