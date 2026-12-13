import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { modeKey } from "./interface-mode/discovery";
import {
  teamHubIdentityQueryOptions,
  teamHubTenantQueryOptions,
} from "./room-queries";
import { RoomShell } from "./room-shell";

vi.mock("./room-mention-notifications", () => ({
  useRoomMentionNotifications: () => {},
}));

describe("RoomShell Live Center state preservation", () => {
  it("preserves middle chat draft and right sidebar unchanged when switching Messages <-> Live Center in Expert mode", async () => {
    const runtime = createTestTeamHubRuntime();
    const accountId = runtime.seed.identity.account.id;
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
    const tenant = runtime.seed.tenant;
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
        target: { value: "Keep this unsent draft intact" },
      });
      expect(draftInput.value).toBe("Keep this unsent draft intact");

      // Primary rail places Messages #1 and Action Center #2 with zero numeric badge.
      const primary = screen.getByRole("navigation", {
        name: "Primary navigation",
      });
      const railItems = Array.from(
        primary.querySelectorAll<HTMLElement>("[data-rail-item]"),
      ).map((node) => node.dataset.railItem);
      expect(railItems.slice(0, 2)).toEqual(["messages", "action-center"]);

      const actionCenterBtn = within(primary).getByRole("button", {
        name: /^Action Center/,
      });
      expect(
        within(actionCenterBtn).queryByTestId("action-center-urgent-badge"),
      ).toBeNull();

      // Switch left sidebar to Live Center: middle chat & right sidebar stay mounted and untouched.
      fireEvent.click(actionCenterBtn);
      expect(await screen.findByTestId("live-center-panel")).toBeVisible();
      expect(screen.queryByTestId("action-center-drawer")).toBeNull();
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-all/chat",
      );
      expect(screen.getByTestId("unsent-draft-input")).toBe(draftInput);
      expect(draftInput.value).toBe("Keep this unsent draft intact");
      expect(screen.getByTestId("right-sidebar-fixture")).toBe(rightSidebar);

      // Re-clicking the active Action Center rail toggle closes Live Center and restores Room list.
      fireEvent.click(actionCenterBtn);
      await waitFor(() =>
        expect(screen.queryByTestId("live-center-panel")).toBeNull(),
      );
      expect(actionCenterBtn).toHaveAttribute("aria-pressed", "false");
      expect(
        await screen.findByRole("navigation", { name: "Room navigation" }),
      ).toBeVisible();
      expect(screen.getByTestId("unsent-draft-input")).toBe(draftInput);
      expect(draftInput.value).toBe("Keep this unsent draft intact");

      // Re-open Live Center and verify switching back via Messages still works.
      fireEvent.click(actionCenterBtn);
      expect(await screen.findByTestId("live-center-panel")).toBeVisible();
      const messagesLink = within(primary).getByRole("link", {
        name: "Messages",
      });
      fireEvent.click(messagesLink);
      await waitFor(() =>
        expect(screen.queryByTestId("live-center-panel")).toBeNull(),
      );
      expect(screen.getByTestId("unsent-draft-input")).toBe(draftInput);
      expect(draftInput.value).toBe("Keep this unsent draft intact");
      expect(screen.getByTestId("right-sidebar-fixture")).toBe(rightSidebar);

      // Visiting another full-page route (Library) and clicking Action Center restores the 3-column workbench.
      fireEvent.click(within(primary).getByRole("link", { name: "Library" }));
      await waitFor(() =>
        expect(router.state.location.pathname).toBe(
          "/t/tenant-northstar/library",
        ),
      );
      fireEvent.click(actionCenterBtn);
      expect(await screen.findByTestId("live-center-panel")).toBeVisible();
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-all/chat",
      );
    } finally {
      localStorage.removeItem(modeStorageKey);
    }
  });

  it("opens the mobile navigation drawer when Live Center is triggered via event on a narrow viewport", async () => {
    const runtime = createTestTeamHubRuntime();
    const accountId = runtime.seed.identity.account.id;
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

    defineGlobalProperty(window, "matchMedia", {
      value: vi.fn((query: string) => ({
        matches: query.includes("48rem"),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(() => false),
      })),
      writable: true,
    });

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { gcTime: Infinity, retry: false, staleTime: Infinity },
      },
    });
    const tenant = runtime.seed.tenant;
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
          children: [{ path: "*", element: <div>Mobile route</div> }],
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

      await screen.findByText("Mobile route");
      window.dispatchEvent(new CustomEvent("linger:open-action-center"));

      await waitFor(() => {
        expect(router.state.location.pathname).toMatch(
          /^\/t\/tenant-northstar\/rooms/,
        );
        const sidebar = document.querySelector<HTMLElement>(
          "aside.app-navigation",
        );
        expect(sidebar).not.toBeNull();
        expect(within(sidebar!).getByTestId("live-center-panel")).toBeVisible();
        expect(sidebar!.className).toContain("visible");
        expect(sidebar!.className).toContain("translate-x-0");
      });
    } finally {
      localStorage.removeItem(modeStorageKey);
    }
  });
});
