import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Suspense } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { markDesktopShell } from "@/app/desktop-shell";
import { LibraryLayout } from "@/features/library/library-layout";
import { RoomShell } from "@/features/rooms/room-shell";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

describe("WrappedBanner desktop shell layout", () => {
  it("keeps the desktop frame bar above WrappedGiftBanner on Library without a nested library drag bar", async () => {
    const desktop = window as { lingerDesktop?: unknown };
    desktop.lingerDesktop = { platform: "darwin" };
    markDesktopShell();
    document.documentElement.setAttribute("data-desktop-chrome", "inset");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-20T12:00:00Z"));
    localStorage.clear();

    try {
      const fixture = createTestTeamHubRuntime();
      fixture.server.on(
        "GET",
        "/v0/tenants/{tenantId}/inbox/needs-you",
        () => ({
          counts: { needs_you: 0, snoozed: 0, waiting: 0 },
          decisions: [],
          generated_at: "2026-12-20T12:00:00Z",
          herdr_terminals: [],
          waiting_work_items: [],
        }),
      );
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const router = createMemoryRouter(
        [
          {
            children: [
              {
                children: [
                  {
                    element: <p>Library home content</p>,
                    path: "library",
                  },
                ],
                element: <LibraryLayout />,
              },
              {
                element: <p>Wrapped experience</p>,
                path: "wrapped",
              },
            ],
            element: <RoomShell />,
            path: "/t/:tenantId",
          },
        ],
        { initialEntries: ["/t/tenant-northstar/library"] },
      );

      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={fixture}>
            <Suspense fallback={<p>Loading workspace</p>}>
              <RouterProvider router={router} />
            </Suspense>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(await screen.findByText("Library home content")).toBeVisible();
      const banner = await screen.findByTestId("wrapped-gift-banner");
      const frameBar =
        document.querySelector<HTMLElement>(".desktop-frame-bar");
      const pageCard = document.querySelector<HTMLElement>(".app-page-card");
      const toggle = screen.getByTestId("secondary-sidebar-toggle");
      const historyControls = screen.getByTestId("shell-history-controls");

      expect(frameBar).not.toBeNull();
      expect(pageCard).not.toBeNull();
      expect(pageCard).toContainElement(banner);
      expect(document.querySelector(".library-desktop-bar")).toBeNull();
      expect(banner).toHaveAttribute("data-desktop-no-drag", "");

      // Frame bar precedes the page card (and Wrapped banner), while portaled
      // top controls follow the frame bar in DOM order for Chromium drag hit-testing.
      expect(
        frameBar!.compareDocumentPosition(pageCard!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        frameBar!.compareDocumentPosition(banner) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        frameBar!.compareDocumentPosition(toggle) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        frameBar!.compareDocumentPosition(historyControls) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      // Open CTA navigates cleanly, and dismiss hides the banner on return.
      fireEvent.click(screen.getByTestId("wrapped-gift-banner-open"));
      expect(await screen.findByText("Wrapped experience")).toBeVisible();

      await act(async () => {
        await router.navigate("/t/tenant-northstar/library");
      });
      expect(await screen.findByTestId("wrapped-gift-banner")).toBeVisible();
      fireEvent.click(screen.getByTestId("wrapped-gift-banner-dismiss"));
      expect(screen.queryByTestId("wrapped-gift-banner")).toBeNull();
    } finally {
      vi.useRealTimers();
      localStorage.clear();
      document.documentElement.removeAttribute("data-desktop-shell");
      document.documentElement.removeAttribute("data-desktop-chrome");
      delete desktop.lingerDesktop;
    }
  });
});
