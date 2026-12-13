import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Suspense } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CoreModulesProvider } from "@/features/core-modules/core-modules-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { roomIdFromPath } from "../room-navigation";
import { RoomShell } from "../room-shell";
import { AuthenticatedRouteLoading } from "../route-loading-surface";
import { PrimaryNavCustomizerDialog } from "./primary-nav-customizer-dialog";
import {
  DEFAULT_PRIMARY_NAV_PREFERENCES,
  type PrimaryNavPreferences,
} from "./primary-nav-registry";

describe("Navigation malformed URI safety and core module customizer filtering (#1103)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("handles malformed percent-encoded room IDs (%E0%A4%A) without throwing URIError", async () => {
    const malformedPath = "/t/tenant-northstar/rooms/%E0%A4%A/chat";
    expect(roomIdFromPath(malformedPath, "tenant-northstar")).toBe("%E0%A4%A");

    const { unmount } = render(
      <AuthenticatedRouteLoading pathname={malformedPath} rooms={[]} />,
    );
    expect(screen.getByRole("status")).toBeVisible();
    unmount();

    const runtime = createTestTeamHubRuntime();
    const router = createMemoryRouter(
      [
        {
          children: [
            {
              element: <div data-testid="room-fallback">Room body</div>,
              path: "rooms/:roomId/chat",
            },
          ],
          element: <RoomShell />,
          path: "/t/:tenantId",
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
          <Suspense fallback={null}>
            <RouterProvider router={router} />
          </Suspense>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("room-fallback")).toBeVisible();

    await act(async () => {
      await router.navigate(malformedPath);
    });

    expect(screen.getByTestId("room-fallback")).toBeVisible();
  });

  it("filters disabled core modules out of PrimaryNavCustomizerDialog and reorders across hidden modules", () => {
    const onChange = vi.fn();
    render(
      <CoreModulesProvider
        initialOverride={{
          disabledIds: [
            "personal-pulse",
            "personal-knowledge",
            "work-dashboard",
            "routines-proactive",
            "external-connectors",
          ],
        }}
      >
        <PrimaryNavCustomizerDialog
          onChange={onChange}
          onClose={vi.fn()}
          onReset={vi.fn()}
          preferences={DEFAULT_PRIMARY_NAV_PREFERENCES}
        />
      </CoreModulesProvider>,
    );

    expect(screen.getByTestId("nav-customizer-row-messages")).toBeVisible();
    expect(screen.getByTestId("nav-customizer-row-library")).toBeVisible();

    for (const disabledId of [
      "pulse",
      "wiki",
      "dashboard",
      "routines",
      "connectors",
    ]) {
      expect(
        screen.queryByTestId(`nav-customizer-row-${disabledId}`),
      ).toBeNull();
    }

    // Re-render with only wiki disabled between pulse and dashboard, and verify
    // moving dashboard up swaps directly before pulse in a single click.
    const { rerender } = render(
      <CoreModulesProvider
        initialOverride={{
          disabledIds: ["personal-knowledge"],
        }}
      >
        <PrimaryNavCustomizerDialog
          onChange={onChange}
          onClose={vi.fn()}
          onReset={vi.fn()}
          preferences={DEFAULT_PRIMARY_NAV_PREFERENCES}
        />
      </CoreModulesProvider>,
    );
    void rerender;

    const moveDashboardUp = screen.getByRole("button", {
      name: /Move Tasks up/i,
    });
    fireEvent.click(moveDashboardUp);
    expect(onChange).toHaveBeenCalledTimes(1);
    const updater = onChange.mock.calls[0]?.[0] as (
      current: PrimaryNavPreferences,
    ) => PrimaryNavPreferences;
    const nextPrefs = updater(DEFAULT_PRIMARY_NAV_PREFERENCES);
    expect(nextPrefs.order.indexOf("dashboard")).toBeLessThan(
      nextPrefs.order.indexOf("pulse"),
    );
  });
});
