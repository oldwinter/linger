import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MotionGlobalConfig } from "motion-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRouter, RouterProvider } from "react-router";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createMediaQueryList } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { clearRoomDeckPreferences } from "./room-deck/room-deck-preferences";
import { setSurpriseRiffleDelaysForTest } from "./room-deck/room-deck-stage-motion";
import { SurpriseRoomPage } from "./surprise-room-page";

beforeEach(() => {
  setSurpriseRiffleDelaysForTest([1, 1, 1, 1, 1, 1]);
});

afterEach(() => {
  MotionGlobalConfig.skipAnimations = true;
  vi.restoreAllMocks();
  clearRoomDeckPreferences();
  window.sessionStorage.clear();
  resetLanguageForTest();
});

describe("Surprise me", () => {
  it("spins and opens the room it lands on", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const runtime = createTestTeamHubRuntime();
    const router = createMemoryRouter(
      [
        { element: <SurpriseRoomPage />, path: "/t/:tenantId/surprise" },
        {
          element: <p>Opened the room</p>,
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/surprise"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Spin" }));
    const landed = await screen.findByText(/It landed on /);
    const title = (landed.textContent ?? "")
      .replace("It landed on ", "")
      .replace(/\.$/, "");
    expect(
      screen.getByRole("link", { name: `Go to ${title}` }),
    ).toHaveAttribute(
      "href",
      expect.stringMatching(/^\/t\/tenant-northstar\/rooms\/[^/]+\/chat$/),
    );
    expect(screen.getByRole("button", { name: "Spin again" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Back to chats" })).toHaveAttribute(
      "href",
      "/t/tenant-northstar/rooms",
    );
  });

  it("lands immediately under reduced motion and offers Retry on error", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      createMediaQueryList(query, query === "(prefers-reduced-motion: reduce)"),
    );
    vi.spyOn(Math, "random").mockReturnValue(0);
    const runtime = createTestTeamHubRuntime();
    const seeded = createTestTeamHubRuntime(runtime.seed);
    let fail = true;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", ({ request }) =>
      fail
        ? teamHubErrorResponse(503, "UNAVAILABLE", "Unavailable")
        : seeded.server.fetch(request),
    );
    const router = createMemoryRouter(
      [{ element: <SurpriseRoomPage />, path: "/t/:tenantId/surprise" }],
      { initialEntries: ["/t/tenant-northstar/surprise"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The rooms could not be gathered.",
    );
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    fireEvent.click(await screen.findByRole("button", { name: "Spin" }));
    expect(screen.getByText(/It landed on /)).toBeVisible();
  });

  it("resets the split-flap card horizontal offset after a non-reduced-motion reveal", async () => {
    MotionGlobalConfig.skipAnimations = false;
    vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      createMediaQueryList(query, false),
    );
    vi.spyOn(Math, "random").mockReturnValue(0);
    const runtime = createTestTeamHubRuntime();
    const router = createMemoryRouter(
      [{ element: <SurpriseRoomPage />, path: "/t/:tenantId/surprise" }],
      { initialEntries: ["/t/tenant-northstar/surprise"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByRole("button", { name: "Spin" });
    fireEvent.click(screen.getByRole("radio", { name: "Orbital Dial" }));
    fireEvent.click(screen.getByRole("radio", { name: "Index Deck" }));
    fireEvent.click(screen.getByRole("radio", { name: "Split-Flap" }));
    fireEvent.click(screen.getByRole("button", { name: "Spin" }));

    await screen.findByText(/It landed on /);
    await waitFor(() => {
      const card = document.querySelector(
        '[data-deck-card-style="split-flap"]',
      );
      expect(card).not.toBeNull();
      expect(card?.parentElement?.style.transform).toMatch(
        /^(none|translateX\(0px\)(?: .*)?)$/u,
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Spin again" }));
    expect(screen.queryByText(/It landed on /)).toBeNull();
    await screen.findByText(/It landed on /);
    await waitFor(() => {
      const nextCard = document.querySelector(
        '[data-deck-card-style="split-flap"]',
      );
      expect(nextCard).not.toBeNull();
      expect(nextCard?.parentElement?.style.transform).toMatch(
        /^(none|translateX\(0px\)(?: .*)?)$/u,
      );
    });
  });

  it("switches visual styles, opens Quick Peek on demand, and preserves the recent trail", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      createMediaQueryList(query, query === "(prefers-reduced-motion: reduce)"),
    );
    vi.spyOn(Math, "random").mockReturnValue(0);
    const runtime = createTestTeamHubRuntime();
    const router = createMemoryRouter(
      [
        { element: <SurpriseRoomPage />, path: "/t/:tenantId/surprise" },
        {
          element: <p>Opened the room</p>,
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/surprise"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByRole("button", { name: "Spin" });
    expect(screen.getByRole("status")).toHaveClass("sr-only");
    expect(
      screen.getByRole("heading", { name: "Ready when you are." }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("radio", { name: "Orbital Dial" }));
    expect(
      document.querySelector('[data-deck-visual="orbital-dial"]'),
    ).not.toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "Split-Flap" }));
    expect(
      document.querySelector('[data-deck-visual="split-flap"]'),
    ).not.toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "Index Deck" }));
    fireEvent.click(screen.getByRole("button", { name: "Spin" }));
    expect(screen.getByText(/It landed on /)).toBeVisible();
    expect(screen.getByTestId("surprise-recent-trail")).toBeVisible();

    // Expand Quick Peek lazily.
    fireEvent.click(screen.getByTestId("room-quick-peek-toggle"));
    expect(await screen.findByTestId("room-quick-peek")).toBeVisible();
  });

  it("clamps ultra-long titles cleanly, guards Space on focused controls, closes Quick Peek on Escape, and localizes Split-Flap count (#1000)", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      createMediaQueryList(query, query === "(prefers-reduced-motion: reduce)"),
    );
    vi.spyOn(Math, "random").mockReturnValue(0);

    const longTitle =
      "SuperLongUnspacedProjectCoordinationChannelNameForOverflowRegressionTesting20261214";
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [
        {
          ...runtime.seed.rooms[0]!,
          archived_at: undefined,
          direct_peer: undefined,
          id: "room-ultralong",
          kind: "room" as const,
          latest_message: {
            author: {
              display_name: "Mina",
              id: "actor-mina",
              kind: "human" as const,
              tenant_id: "tenant-northstar",
            },
            created_at: "2026-12-13T10:00:00Z",
            id: "msg-ultralong",
            raw_message: "Unread message",
            room_seq: 5,
          },
          latest_room_seq: 5,
          name: longTitle,
          participation: "joined" as const,
          read_through_room_seq: 2,
          unread_mention_count: 0,
          unread_message_count: 3,
        },
      ],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/messages", () => ({
      items: [],
      page: { has_more: false },
    }));
    let readStateCalls = 0;
    let resolveReadState!: () => void;
    runtime.server.on("PUT", "/v0/rooms/{roomId}/read-state", ({ params }) => {
      readStateCalls += 1;
      return new Promise((resolve) => {
        resolveReadState = () =>
          resolve({ read_through_room_seq: 5, room_id: params.roomId });
      });
    });

    const router = createMemoryRouter(
      [
        { element: <SurpriseRoomPage />, path: "/t/:tenantId/surprise" },
        { element: <div>Rooms Index</div>, path: "/t/:tenantId/rooms" },
      ],
      { initialEntries: ["/t/tenant-northstar/surprise"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByRole("button", { name: "Spin" });

    // Focusing a style radio option and pressing Space must NOT hijack and spin.
    const splitFlapRadio = screen.getByRole("radio", { name: "Split-Flap" });
    splitFlapRadio.focus();
    fireEvent.keyDown(splitFlapRadio, { code: "Space", key: " " });
    expect(screen.queryByText(/It landed on /)).toBeNull();

    // Switching to Split-Flap under zh-CN must NOT show hardcoded "RM".
    await setLanguage("zh-CN");
    fireEvent.click(splitFlapRadio);
    const flapStrip = document.querySelector('[data-deck-visual="split-flap"]');
    expect(flapStrip?.textContent).toContain(
      zhCN.roomDeck.flapRoomCount.other.replace("{count}", "1"),
    );
    expect(flapStrip?.textContent).not.toContain("RM");
    resetLanguageForTest();

    // Blurring the radio and pressing Space spins cleanly.
    splitFlapRadio.blur();
    fireEvent.keyDown(window, { code: "Space", key: " " });

    const statusLine = await screen.findByRole("status");
    expect(statusLine).toHaveTextContent(`It landed on ${longTitle}.`);
    expect(statusLine.className).toContain("[overflow-wrap:anywhere]");
    expect(statusLine.className).toContain("max-w-full");

    const goToLink = screen.getByRole("link", { name: `Go to ${longTitle}` });
    expect(goToLink.className).toContain("max-w-full");
    expect(goToLink.className).toContain("sm:max-w-56");
    expect(goToLink.className).toContain("min-w-0");
    expect(goToLink.querySelector(".truncate")).not.toBeNull();

    // Quick Peek closes on first Escape without leaving page.
    fireEvent.click(screen.getByTestId("room-quick-peek-toggle"));
    expect(await screen.findByTestId("room-quick-peek")).toBeVisible();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("room-quick-peek")).toBeNull();
    expect(router.state.location.pathname).toBe("/t/tenant-northstar/surprise");

    // Rapid E key presses only fire a single PUT /read-state request while pending.
    fireEvent.keyDown(window, { key: "e" });
    fireEvent.keyDown(window, { key: "e" });
    await waitFor(() => expect(readStateCalls).toBe(1));
    expect(readStateCalls).toBe(1);
    resolveReadState();

    // Second Escape with Quick Peek closed navigates back to /rooms.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/t/tenant-northstar/rooms"),
    );
  });
});
