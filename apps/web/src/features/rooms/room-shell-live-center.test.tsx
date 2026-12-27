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

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { modeKey } from "./interface-mode/discovery";
import {
  teamHubIdentityQueryOptions,
  teamHubTenantQueryOptions,
} from "./room-queries";
import { RoomShell } from "./room-shell";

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

  it("never flashes the overlay ActionCenterDrawer, double-active rail icons, or a missing secondary sidebar when switching Library/Wiki/Automations/Settings -> Live Center", async () => {
    const runtime = createTestTeamHubRuntime();
    const accountId = runtime.seed.identity.account.id;
    const tenant = runtime.seed.tenant;
    const modeStorageKey = modeKey(accountId);
    localStorage.setItem(
      modeStorageKey,
      JSON.stringify({
        actions: {},
        days: [],
        explored: true,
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

    let releaseRoomLoader: (() => void) | null = null;
    const router = createMemoryRouter(
      [
        {
          path: "/t/:tenantId",
          element: <RoomShell />,
          children: [
            {
              path: "rooms/:roomId/chat",
              loader: () =>
                new Promise<null>((resolve) => {
                  releaseRoomLoader = () => resolve(null);
                }),
              element: <div data-testid="room-chat-fixture">Room chat</div>,
            },
            {
              path: "library",
              element: <div data-testid="library-fixture">Library page</div>,
            },
            {
              path: "library/wiki",
              element: <div data-testid="wiki-fixture">Wiki page</div>,
            },
            {
              path: "automations",
              element: (
                <div data-testid="automations-fixture">Automations page</div>
              ),
            },
            {
              path: "settings/general",
              element: <div data-testid="settings-fixture">Settings page</div>,
            },
          ],
        },
      ],
      { initialEntries: [`/t/${tenant.id}/library`] },
    );

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await screen.findByTestId("library-fixture");

      const observedOverlayFlash: string[] = [];
      const observedDoubleActive: string[] = [];
      const observer = new MutationObserver(() => {
        if (
          document.querySelector('[data-testid="action-center-drawer"]') ||
          document.querySelector('[data-testid="action-center-backdrop"]')
        ) {
          observedOverlayFlash.push(router.state.location.pathname);
        }
        const activeRailItems = document.querySelectorAll(
          '.app-primary-navigation [aria-current="page"], .app-primary-navigation [data-active="true"]',
        );
        if (activeRailItems.length > 1) {
          observedDoubleActive.push(
            Array.from(activeRailItems)
              .map((el) => el.getAttribute("data-rail-item"))
              .join(","),
          );
        }
      });
      observer.observe(document.documentElement, {
        attributes: true,
        childList: true,
        subtree: true,
      });

      const primary = screen.getByRole("navigation", {
        name: "Primary navigation",
      });

      try {
        for (const source of [
          {
            path: `/t/${tenant.id}/library`,
            testId: "library-fixture",
          },
          {
            path: `/t/${tenant.id}/library/wiki`,
            testId: "wiki-fixture",
          },
          {
            path: `/t/${tenant.id}/automations`,
            testId: "automations-fixture",
          },
          {
            path: `/t/${tenant.id}/settings/general`,
            testId: "settings-fixture",
          },
        ]) {
          await act(async () => {
            await router.navigate(source.path);
          });
          await screen.findByTestId(source.testId);
          expect(
            document.querySelector(".secondary-navigation-viewport"),
          ).toBeNull();

          const actionCenterBtn = within(primary).getByRole("button", {
            name: /^Action Center/,
          });
          fireEvent.click(actionCenterBtn);

          // While /rooms/:roomId/chat is still loading, overlay drawer must never
          // mount and the inline secondary sidebar viewport must mount immediately
          // in its open state (no one-frame missing-sidebar collapse gap).
          await waitFor(() => {
            const viewport = document.querySelector<HTMLElement>(
              ".secondary-navigation-viewport",
            );
            expect(viewport).not.toBeNull();
            expect(viewport?.getAttribute("data-open")).toBe("true");
          });
          expect(screen.queryByTestId("action-center-drawer")).toBeNull();
          expect(screen.queryByTestId("action-center-backdrop")).toBeNull();

          await act(async () => {
            releaseRoomLoader?.();
            releaseRoomLoader = null;
          });

          await screen.findByTestId("room-chat-fixture");
          expect(await screen.findByTestId("live-center-panel")).toBeVisible();
          expect(screen.queryByTestId("action-center-drawer")).toBeNull();
          expect(screen.queryByTestId("action-center-backdrop")).toBeNull();
        }
      } finally {
        observer.disconnect();
      }

      expect(observedOverlayFlash).toEqual([]);
      expect(observedDoubleActive).toEqual([]);
    } finally {
      localStorage.removeItem(modeStorageKey);
    }
  });

  it("never flashes the Room list when leaving inline Live Center for Library and unmounts the secondary sidebar atomically", async () => {
    const runtime = createTestTeamHubRuntime();
    const accountId = runtime.seed.identity.account.id;
    const tenant = runtime.seed.tenant;
    const modeStorageKey = modeKey(accountId);
    localStorage.setItem(
      modeStorageKey,
      JSON.stringify({
        actions: {},
        days: [],
        explored: true,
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

    let releaseLibraryLoader: (() => void) | null = null;
    const router = createMemoryRouter(
      [
        {
          path: "/t/:tenantId",
          element: <RoomShell />,
          children: [
            {
              path: "rooms/:roomId/chat",
              element: <div data-testid="room-chat-fixture">Room chat</div>,
            },
            {
              path: "library",
              loader: () =>
                new Promise<null>((resolve) => {
                  releaseLibraryLoader = () => resolve(null);
                }),
              element: <div data-testid="library-fixture">Library page</div>,
            },
          ],
        },
      ],
      { initialEntries: [`/t/${tenant.id}/rooms/room-all/chat`] },
    );

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await screen.findByTestId("room-chat-fixture");
      const primary = screen.getByRole("navigation", {
        name: "Primary navigation",
      });
      fireEvent.click(
        within(primary).getByRole("button", { name: /^Action Center/ }),
      );
      expect(await screen.findByTestId("live-center-panel")).toBeVisible();

      let sawRoomListFlash = false;
      let sawOverlayFlash = false;
      const observer = new MutationObserver(() => {
        if (document.querySelector(".room-secondary-navigation-list")) {
          sawRoomListFlash = true;
        }
        if (document.querySelector('[data-testid="action-center-drawer"]')) {
          sawOverlayFlash = true;
        }
      });
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
      });

      try {
        fireEvent.click(within(primary).getByRole("link", { name: "Library" }));

        await waitFor(() =>
          expect(
            document.querySelector(".secondary-navigation-viewport"),
          ).toBeNull(),
        );
        expect(
          document.querySelector(".room-secondary-navigation-list"),
        ).toBeNull();
        expect(screen.queryByTestId("action-center-drawer")).toBeNull();

        await act(async () => {
          releaseLibraryLoader?.();
          releaseLibraryLoader = null;
        });

        await screen.findByTestId("library-fixture");
        expect(
          document.querySelector(".secondary-navigation-viewport"),
        ).toBeNull();
        expect(
          within(primary).getByRole("button", { name: /^Action Center/ }),
        ).toHaveAttribute("aria-pressed", "false");
      } finally {
        observer.disconnect();
      }

      expect(sawRoomListFlash).toBe(false);
      expect(sawOverlayFlash).toBe(false);
    } finally {
      localStorage.removeItem(modeStorageKey);
    }
  });

  it("still opens the overlay ActionCenterDrawer in Simple mode", async () => {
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
        mode: "simple",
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

    const router = createMemoryRouter(
      [
        {
          path: "/t/:tenantId",
          element: <RoomShell />,
          children: [{ path: "*", element: <div>Simple route</div> }],
        },
      ],
      { initialEntries: [`/t/${tenant.id}/library`] },
    );

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await screen.findByText("Simple route");
      window.dispatchEvent(new CustomEvent("linger:open-action-center"));
      expect(await screen.findByTestId("live-center-panel")).toBeVisible();
    } finally {
      localStorage.removeItem(modeStorageKey);
    }
  });

  it("opens ActionCenterDrawer in-place over non-Room routes when presentation=overlay is requested in Expert mode", async () => {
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

    const router = createMemoryRouter(
      [
        {
          path: "/t/:tenantId",
          element: <RoomShell />,
          children: [
            {
              path: "evolution",
              element: (
                <div data-testid="evolution-surface">Evolution Atlas</div>
              ),
            },
            { path: "*", element: <div data-testid="other-route">Other</div> },
          ],
        },
      ],
      { initialEntries: [`/t/${tenant.id}/evolution`] },
    );

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await screen.findByTestId("evolution-surface");
      act(() => {
        window.dispatchEvent(
          new CustomEvent("linger:open-action-center", {
            detail: { presentation: "overlay", tab: "needs-you" },
          }),
        );
      });

      const drawer = await screen.findByTestId("action-center-drawer");
      expect(drawer).toBeVisible();
      await waitFor(() =>
        expect(drawer.contains(document.activeElement)).toBe(true),
      );
      expect(router.state.location.pathname).toBe(`/t/${tenant.id}/evolution`);
      expect(screen.getByTestId("evolution-surface")).toBeInTheDocument();

      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() =>
        expect(screen.queryByTestId("action-center-drawer")).toBeNull(),
      );
      expect(router.state.location.pathname).toBe(`/t/${tenant.id}/evolution`);
    } finally {
      localStorage.removeItem(modeStorageKey);
    }
  });
});
