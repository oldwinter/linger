import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useRef } from "react";
import { createMemoryRouter, Outlet } from "react-router";
import { RouterProvider } from "react-router/dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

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

vi.mock("@/features/teamhub/event-transport", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/teamhub/event-transport")>();
  return {
    ...actual,
    subscribeRoomEvents: () => ({ close: () => {} }),
  };
});

describe("RoomSurface /btw Side Cabin coordination (#938)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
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

    const taskToggle = await screen.findByTestId(
      "room-header-task-sidebar-toggle",
    );
    fireEvent.click(taskToggle);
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
});
