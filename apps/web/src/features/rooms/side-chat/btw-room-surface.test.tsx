import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useEffect, useRef } from "react";
import { createMemoryRouter, Outlet } from "react-router";
import { RouterProvider } from "react-router/dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  acceptRoomMessages,
  acceptTenantAgentUpdates,
  createTestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { useRoomOutletContext } from "../room-connectivity";
import {
  roomDocumentsQueryOptions,
  roomMembersQueryOptions,
  roomMessagesInfiniteQueryOptions,
  roomQueryOptions,
  teamHubIdentityQueryOptions,
  tenantActorsQueryOptions,
} from "../room-queries";
import { RoomSurface } from "../room-surface";
import "../task-sidebar/room-task-sidebar";
import { shouldOverlayBtwCabin } from "./use-room-btw-cabin";

vi.mock("@/features/teamhub/event-transport", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/teamhub/event-transport")>();
  return {
    ...actual,
    subscribeRoomEvents: () => ({ close: () => {} }),
  };
});

describe("RoomSurface /btw Side Cabin coordination (#938, #1193)", () => {
  const originalInnerWidth = window.innerWidth;

  function setViewportWidth(width: number) {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: width,
      writable: true,
    });
  }

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    setViewportWidth(1440);
  });

  afterEach(() => {
    cleanup();
    setViewportWidth(originalInnerWidth);
  });

  it("yields the right PanelSidebar when room width is tight and restores composer focus on Escape", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMessages(runtime);
    acceptTenantAgentUpdates(runtime);

    function ComposerProbe() {
      const { openBtwCabin, registerComposerFocuser } = useRoomOutletContext();
      const composerRef = useRef<HTMLTextAreaElement>(null);
      useEffect(() => {
        if (!registerComposerFocuser) return;
        registerComposerFocuser(() => {
          if (!composerRef.current) return false;
          composerRef.current.focus();
          return true;
        });
        return () => registerComposerFocuser(null);
      }, [registerComposerFocuser]);
      return (
        <div>
          <textarea aria-label="Room composer" ref={composerRef} />
          <button
            onClick={() => openBtwCabin?.({ initialPrompt: "check stealth" })}
            type="button"
          >
            Open btw
          </button>
        </div>
      );
    }

    const tenantId = "tenant-northstar";
    const roomId = "room-dm-codex";
    const router = createMemoryRouter(
      [
        {
          element: <Outlet context={{ openRoomSearch: () => {} }} />,
          path: "/t/:tenantId",
          children: [
            {
              element: <RoomSurface />,
              path: "rooms/:roomId",
              children: [{ element: <ComposerProbe />, path: "chat" }],
            },
          ],
        },
      ],
      { initialEntries: [`/t/${tenantId}/rooms/${roomId}/chat`] },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await Promise.all([
      queryClient.ensureQueryData(
        roomQueryOptions(runtime.client, tenantId, roomId),
      ),
      queryClient.ensureQueryData(
        roomMembersQueryOptions(runtime.client, tenantId, roomId),
      ),
      queryClient.ensureInfiniteQueryData(
        roomMessagesInfiniteQueryOptions(runtime.client, tenantId, roomId),
      ),
      queryClient.ensureQueryData(teamHubIdentityQueryOptions(runtime.client)),
    ]);
    void queryClient.prefetchQuery(
      tenantActorsQueryOptions(runtime.client, tenantId),
    );
    void queryClient.prefetchQuery(
      roomDocumentsQueryOptions(runtime.client, tenantId, roomId),
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Open the Agent Tasks tab in the right panel sidebar (Wave 2 removed
    // duplicate "Open task sidebar" from the header overflow menu).
    fireEvent.click(
      await screen.findByRole("button", { name: "Show sidebar" }),
    );
    const panel = await screen.findByRole("complementary", {
      name: "Panel sidebar",
    });
    fireEvent.click(
      within(panel).getByRole("button", { name: "Add panel view" }),
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: /Tasks/ }));
    const taskToggle = await screen.findByTestId(
      "room-header-task-sidebar-toggle",
    );
    expect(await screen.findByTestId("agent-task-sidebar-panel")).toBeVisible();
    expect(taskToggle).toHaveAttribute("aria-pressed", "true");

    const layoutEl = document.querySelector<HTMLElement>(".app-room-layout");
    expect(layoutEl).not.toBeNull();
    Object.defineProperty(layoutEl!, "clientWidth", {
      configurable: true,
      value: 1004,
    });

    fireEvent.click(screen.getByRole("button", { name: "Open btw" }));
    expect(await screen.findByTestId("btw-side-cabin")).toBeVisible();
    await waitFor(() =>
      expect(taskToggle).toHaveAttribute("aria-pressed", "false"),
    );

    const btwInput = screen.getByTestId("btw-side-cabin-input");
    btwInput.focus();
    expect(btwInput).toHaveFocus();
    fireEvent.keyDown(btwInput, { key: "Escape" });

    await waitFor(() =>
      expect(screen.queryByTestId("btw-side-cabin")).toBeNull(),
    );
    const composer = screen.getByRole("textbox", { name: "Room composer" });
    await waitFor(() => expect(composer).toHaveFocus());

    fireEvent.click(screen.getByRole("button", { name: "Open btw" }));
    expect(await screen.findByTestId("btw-side-cabin")).toBeVisible();
    fireEvent.click(taskToggle);
    await waitFor(() =>
      expect(screen.queryByTestId("btw-side-cabin")).toBeNull(),
    );
    expect(await screen.findByTestId("agent-task-sidebar-panel")).toBeVisible();
  });

  it("decides /btw overlay vs inline cleanly across the 1120px breakpoint and tight layout widths (#1193)", () => {
    expect(shouldOverlayBtwCabin({ viewportWidth: 768 })).toBe(true);
    expect(shouldOverlayBtwCabin({ viewportWidth: 900 })).toBe(true);
    expect(shouldOverlayBtwCabin({ viewportWidth: 1024 })).toBe(true);
    expect(shouldOverlayBtwCabin({ viewportWidth: 1119 })).toBe(true);

    expect(shouldOverlayBtwCabin({ viewportWidth: 1120 })).toBe(false);
    expect(shouldOverlayBtwCabin({ viewportWidth: 1440 })).toBe(false);
    expect(
      shouldOverlayBtwCabin({ layoutWidth: 880, viewportWidth: 1120 }),
    ).toBe(false);
    expect(
      shouldOverlayBtwCabin({ layoutWidth: 760, viewportWidth: 1280 }),
    ).toBe(true);
  });

  it.each([
    { expectedOverlay: true, layoutWidth: 447, viewportWidth: 900 },
    { expectedOverlay: true, layoutWidth: 571, viewportWidth: 1024 },
    { expectedOverlay: true, layoutWidth: 666, viewportWidth: 1119 },
    { expectedOverlay: false, layoutWidth: 1056, viewportWidth: 1120 },
    { expectedOverlay: false, layoutWidth: 1080, viewportWidth: 1440 },
  ])(
    "renders /btw Side Cabin with overlay=$expectedOverlay at viewportWidth=$viewportWidth when right PanelSidebar is closed (#1193)",
    async ({ expectedOverlay, layoutWidth, viewportWidth }) => {
      setViewportWidth(viewportWidth);
      const runtime = createTestTeamHubRuntime();
      acceptRoomMessages(runtime);
      acceptTenantAgentUpdates(runtime);

      function OpenBtwProbe() {
        const { openBtwCabin } = useRoomOutletContext();
        return (
          <button
            onClick={() => openBtwCabin?.({ initialPrompt: "quick check" })}
            type="button"
          >
            Open btw
          </button>
        );
      }

      const tenantId = "tenant-northstar";
      const roomId = "room-dm-codex";
      const router = createMemoryRouter(
        [
          {
            element: <Outlet context={{ openRoomSearch: () => {} }} />,
            path: "/t/:tenantId",
            children: [
              {
                element: <RoomSurface />,
                path: "rooms/:roomId",
                children: [{ element: <OpenBtwProbe />, path: "chat" }],
              },
            ],
          },
        ],
        { initialEntries: [`/t/${tenantId}/rooms/${roomId}/chat`] },
      );

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      await Promise.all([
        queryClient.ensureQueryData(
          roomQueryOptions(runtime.client, tenantId, roomId),
        ),
        queryClient.ensureQueryData(
          roomMembersQueryOptions(runtime.client, tenantId, roomId),
        ),
        queryClient.ensureInfiniteQueryData(
          roomMessagesInfiniteQueryOptions(runtime.client, tenantId, roomId),
        ),
        queryClient.ensureQueryData(
          teamHubIdentityQueryOptions(runtime.client),
        ),
      ]);
      void queryClient.prefetchQuery(
        tenantActorsQueryOptions(runtime.client, tenantId),
      );
      void queryClient.prefetchQuery(
        roomDocumentsQueryOptions(runtime.client, tenantId, roomId),
      );

      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const openButton = await screen.findByRole("button", {
        name: "Open btw",
      });
      const layoutEl = document.querySelector<HTMLElement>(".app-room-layout");
      expect(layoutEl).not.toBeNull();
      Object.defineProperty(layoutEl!, "clientWidth", {
        configurable: true,
        value: layoutWidth,
      });

      fireEvent.click(openButton);
      const cabin = await screen.findByTestId("btw-side-cabin");
      if (expectedOverlay) {
        expect(cabin).toHaveAttribute("data-overlay", "true");
        expect(cabin).toHaveClass("md:absolute", "md:right-0", "md:z-30");
      } else {
        expect(cabin).not.toHaveAttribute("data-overlay");
        expect(cabin).toHaveClass("md:static");
      }
    },
  );

  it("switches an open /btw Side Cabin between inline and overlay when the window resizes across 1120px (#1193)", async () => {
    setViewportWidth(1440);
    const runtime = createTestTeamHubRuntime();
    acceptRoomMessages(runtime);
    acceptTenantAgentUpdates(runtime);

    function OpenBtwProbe() {
      const { openBtwCabin } = useRoomOutletContext();
      return (
        <button
          onClick={() => openBtwCabin?.({ initialPrompt: "resize check" })}
          type="button"
        >
          Open btw
        </button>
      );
    }

    const tenantId = "tenant-northstar";
    const roomId = "room-dm-codex";
    const router = createMemoryRouter(
      [
        {
          element: <Outlet context={{ openRoomSearch: () => {} }} />,
          path: "/t/:tenantId",
          children: [
            {
              element: <RoomSurface />,
              path: "rooms/:roomId",
              children: [{ element: <OpenBtwProbe />, path: "chat" }],
            },
          ],
        },
      ],
      { initialEntries: [`/t/${tenantId}/rooms/${roomId}/chat`] },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await Promise.all([
      queryClient.ensureQueryData(
        roomQueryOptions(runtime.client, tenantId, roomId),
      ),
      queryClient.ensureQueryData(
        roomMembersQueryOptions(runtime.client, tenantId, roomId),
      ),
      queryClient.ensureInfiniteQueryData(
        roomMessagesInfiniteQueryOptions(runtime.client, tenantId, roomId),
      ),
      queryClient.ensureQueryData(teamHubIdentityQueryOptions(runtime.client)),
    ]);
    void queryClient.prefetchQuery(
      tenantActorsQueryOptions(runtime.client, tenantId),
    );
    void queryClient.prefetchQuery(
      roomDocumentsQueryOptions(runtime.client, tenantId, roomId),
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const openButton = await screen.findByRole("button", { name: "Open btw" });
    const layoutEl = document.querySelector<HTMLElement>(".app-room-layout");
    expect(layoutEl).not.toBeNull();
    Object.defineProperty(layoutEl!, "clientWidth", {
      configurable: true,
      value: 1080,
    });

    fireEvent.click(openButton);
    const cabin = await screen.findByTestId("btw-side-cabin");
    expect(cabin).not.toHaveAttribute("data-overlay");

    act(() => {
      setViewportWidth(1024);
      Object.defineProperty(layoutEl!, "clientWidth", {
        configurable: true,
        value: 571,
      });
      window.dispatchEvent(new Event("resize"));
    });
    await waitFor(() => {
      expect(screen.getByTestId("btw-side-cabin")).toHaveAttribute(
        "data-overlay",
        "true",
      );
    });

    act(() => {
      setViewportWidth(1440);
      Object.defineProperty(layoutEl!, "clientWidth", {
        configurable: true,
        value: 1080,
      });
      window.dispatchEvent(new Event("resize"));
    });
    await waitFor(() => {
      expect(screen.getByTestId("btw-side-cabin")).not.toHaveAttribute(
        "data-overlay",
      );
    });
  });
});
