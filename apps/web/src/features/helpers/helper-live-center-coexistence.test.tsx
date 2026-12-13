import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { modeKey } from "@/features/rooms/interface-mode/discovery";
import {
  teamHubIdentityQueryOptions,
  teamHubTenantQueryOptions,
  tenantRoomsQueryOptions,
} from "@/features/rooms/room-queries";
import { RoomShell } from "@/features/rooms/room-shell";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { writeHelperSidebarGrouping } from "./helper-surface-lite";

vi.mock("@/features/rooms/room-mention-notifications", () => ({
  useRoomMentionNotifications: () => {},
}));

describe("My Helpers + Live Center (#954) coexistence", () => {
  it("preserves middle chat draft, right sidebar, and 2nd-sidebar coexistence across Helper grouping, Live Center, and New Helper dialog", async () => {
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
    writeHelperSidebarGrouping(accountId, tenant.id, "purpose");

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
            {
              path: "*",
              element: (
                <div data-testid="middle-and-right-surface">
                  <textarea
                    aria-label="Unsent draft"
                    data-testid="unsent-draft-input"
                    defaultValue=""
                  />
                  <aside data-testid="right-sidebar-fixture">
                    Right sidebar open
                  </aside>
                </div>
              ),
            },
          ],
        },
      ],
      { initialEntries: ["/t/tenant-northstar/rooms/room-all/chat"] },
    );

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const draftInput =
        await screen.findByTestId<HTMLTextAreaElement>("unsent-draft-input");
      const rightSidebar = screen.getByTestId("right-sidebar-fixture");
      fireEvent.change(draftInput, {
        target: { value: "Draft stays intact across Helpers and Live Center" },
      });

      const primary = screen.getByRole("navigation", {
        name: "Primary navigation",
      });
      const actionCenterBtn = within(primary).getByRole("button", {
        name: /^Action Center/,
      });

      // Switch 2nd sidebar to Live Center while Helpers grouping preference is active.
      fireEvent.click(actionCenterBtn);
      expect(await screen.findByTestId("live-center-panel")).toBeVisible();
      expect(screen.getByTestId("unsent-draft-input")).toBe(draftInput);
      expect(draftInput.value).toBe(
        "Draft stays intact across Helpers and Live Center",
      );
      expect(screen.getByTestId("right-sidebar-fixture")).toBe(rightSidebar);

      // Open New Helper dialog from shell command while Live Center stays open.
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

      // Live Center, middle draft, and right sidebar remain mounted and unchanged.
      expect(screen.getByTestId("live-center-panel")).toBeVisible();
      expect(screen.getByTestId("unsent-draft-input")).toBe(draftInput);
      expect(draftInput.value).toBe(
        "Draft stays intact across Helpers and Live Center",
      );
      expect(screen.getByTestId("right-sidebar-fixture")).toBe(rightSidebar);

      // Switch back to Messages: draft and right sidebar still untouched.
      fireEvent.click(within(primary).getByRole("link", { name: "Messages" }));
      await waitFor(() =>
        expect(screen.queryByTestId("live-center-panel")).toBeNull(),
      );
      expect(screen.getByTestId("unsent-draft-input")).toBe(draftInput);
      expect(draftInput.value).toBe(
        "Draft stays intact across Helpers and Live Center",
      );
      expect(screen.getByTestId("right-sidebar-fixture")).toBe(rightSidebar);
    } finally {
      localStorage.removeItem(modeStorageKey);
      writeHelperSidebarGrouping(accountId, tenant.id, "default");
    }
  });

  it("never routes Live Center return path from Library into an archived helper direct room", async () => {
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
    const baseRoom = runtime.seed.rooms[0]!;
    queryClient.setQueryData(
      tenantRoomsQueryOptions(runtime.client, tenant.id).queryKey,
      {
        items: [
          {
            ...baseRoom,
            archived_at: undefined,
            id: "room-archived-helper",
            tenant_id: tenant.id,
            kind: "direct" as const,
            name: "Archived Helper",
            direct_peer: {
              id: "actor-archived-helper",
              tenant_id: tenant.id,
              kind: "agent" as const,
              display_name: "Archived Helper",
            },
            direct_peer_active: false,
            direct_peer_archived: true,
            participation: "joined" as const,
          },
          {
            ...baseRoom,
            archived_at: undefined,
            id: "room-active-helper",
            tenant_id: tenant.id,
            kind: "direct" as const,
            name: "Active Helper",
            direct_peer: {
              id: "actor-active-helper",
              tenant_id: tenant.id,
              kind: "agent" as const,
              display_name: "Active Helper",
            },
            direct_peer_active: true,
            direct_peer_archived: false,
            participation: "joined" as const,
          },
        ],
        page: { has_more: false },
      },
    );

    const router = createMemoryRouter(
      [
        {
          path: "/t/:tenantId",
          element: <RoomShell />,
          children: [
            {
              path: "*",
              element: <div data-testid="route-body">Route content</div>,
            },
          ],
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library"] },
    );

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await screen.findByTestId("route-body");
      const primary = screen.getByRole("navigation", {
        name: "Primary navigation",
      });
      fireEvent.click(
        within(primary).getByRole("button", { name: /^Action Center/ }),
      );

      await waitFor(() =>
        expect(router.state.location.pathname).toBe(
          "/t/tenant-northstar/rooms/room-active-helper/chat",
        ),
      );
      expect(await screen.findByTestId("live-center-panel")).toBeVisible();
    } finally {
      localStorage.removeItem(modeStorageKey);
    }
  });
});
