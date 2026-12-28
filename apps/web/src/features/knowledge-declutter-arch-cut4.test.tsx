// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadLibraryRoute } from "@/app/routes/library-route-loaders";
import { RoomNavigation } from "@/features/rooms/room-navigation";
import { navigationFixture } from "@/features/rooms/room-navigation.fixtures";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { WrappedBanner } from "@/features/wrapped-lingerx/wrapped-banner-slot";

function LocationEcho() {
  return <output data-testid="location-echo">{useLocation().pathname}</output>;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Arch Cut 4 — Knowledge Domain Declutter", () => {
  it("suppresses global WrappedBanner even during Dec/Jan season across Library and workspace routes", () => {
    for (const route of [
      "/t/demo/library",
      "/t/demo/rooms/room-1/chat",
      "/t/demo/settings/about",
    ]) {
      for (const date of [
        new Date("2026-12-27T12:00:00Z"),
        new Date("2027-01-05T12:00:00Z"),
      ]) {
        const { container, unmount } = render(
          <StrictMode>
            <MemoryRouter initialEntries={[route]}>
              <Routes>
                <Route
                  element={<WrappedBanner now={date} />}
                  path="/t/:tenantId/*"
                />
              </Routes>
            </MemoryRouter>
          </StrictMode>,
        );

        expect(screen.queryByTestId("wrapped-gift-banner")).toBeNull();
        expect(container).toBeEmptyDOMElement();
        unmount();
      }
    }
  });

  it("redirects /t/:tenantId/library/review-cards cleanly to /t/:tenantId/library/wiki via loadLibraryRoute", async () => {
    const { Component: ReviewCardsRedirect } =
      await loadLibraryRoute("review-cards");

    render(
      <StrictMode>
        <MemoryRouter initialEntries={["/t/demo/library/review-cards"]}>
          <Routes>
            <Route
              element={<ReviewCardsRedirect />}
              path="/t/:tenantId/library/review-cards"
            />
            <Route
              element={<LocationEcho />}
              path="/t/:tenantId/library/wiki"
            />
          </Routes>
        </MemoryRouter>
      </StrictMode>,
    );

    expect(await screen.findByTestId("location-echo")).toHaveTextContent(
      "/t/demo/library/wiki",
    );
  });

  it("hides Personal Pulse from Everyday Mode primary rail and More menu while narrowing Everyday More to Wiki, Tasks, and Connectors and preserving Pulse in Engineering Mode", async () => {
    const fixture = await navigationFixture();

    const renderMode = (simpleChat: boolean, initialPath: string) =>
      render(
        <StrictMode>
          <QueryClientProvider
            client={
              new QueryClient({
                defaultOptions: { queries: { retry: false } },
              })
            }
          >
            <TeamHubRuntimeProvider runtime={fixture.runtime}>
              <MemoryRouter initialEntries={[initialPath]}>
                <Routes>
                  <Route
                    element={
                      <>
                        <RoomNavigation
                          mobileOpen
                          onCloseMobile={() => {}}
                          onCreateRoom={() => {}}
                          rooms={fixture.rooms}
                          simpleChat={simpleChat}
                          tenant={fixture.tenant}
                          username="jenny"
                        />
                        <LocationEcho />
                      </>
                    }
                    path="/t/:tenantId/*"
                  />
                </Routes>
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

    // 1. Everyday Mode on /library: Pulse is omitted from primary rail & More menu;
    // Everyday More narrows cleanly to Wiki, Tasks, and Connectors.
    const everyday = renderMode(true, `/t/${fixture.tenant.id}/library`);
    const everydayPrimary = screen.getByRole("navigation", {
      name: "Primary navigation",
    });
    expect(
      within(everydayPrimary).queryByRole("link", { name: "Pulse" }),
    ).toBeNull();
    fireEvent.click(
      within(everydayPrimary).getByRole("button", { name: "More" }),
    );
    const everydayMoreMenu = screen.getByRole("menu", { name: "More" });
    expect(
      within(everydayMoreMenu).queryByRole("menuitem", { name: "Pulse" }),
    ).toBeNull();
    expect(
      within(everydayMoreMenu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent?.trim()),
    ).toEqual(["Wiki", "Tasks", "Connectors"]);
    fireEvent.click(
      within(everydayMoreMenu).getByRole("menuitem", {
        name: "Connectors",
      }),
    );
    expect(screen.getByTestId("location-echo")).toHaveTextContent(
      `/t/${fixture.tenant.id}/apps`,
    );
    everyday.unmount();

    // 2. Everyday Mode deep-linked directly to /moments: Pulse still stays out of visible rail & More.
    const everydayDirectPulse = renderMode(
      true,
      `/t/${fixture.tenant.id}/moments`,
    );
    const directPrimary = screen.getByRole("navigation", {
      name: "Primary navigation",
    });
    expect(
      within(directPrimary).queryByRole("link", { name: "Pulse" }),
    ).toBeNull();
    fireEvent.click(
      within(directPrimary).getByRole("button", { name: "More" }),
    );
    expect(
      within(screen.getByRole("menu", { name: "More" })).queryByRole(
        "menuitem",
        { name: "Pulse" },
      ),
    ).toBeNull();
    everydayDirectPulse.unmount();

    // 3. Engineering Mode keeps Pulse reachable in More menu.
    const engineering = renderMode(false, `/t/${fixture.tenant.id}/library`);
    const engPrimary = screen.getByRole("navigation", {
      name: "Primary navigation",
    });
    fireEvent.click(within(engPrimary).getByRole("button", { name: "More" }));
    expect(
      within(screen.getByRole("menu", { name: "More" })).getByRole("menuitem", {
        name: "Pulse",
      }),
    ).toBeVisible();
    engineering.unmount();
  });
});
