import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { roomRunStatusesQueryKey } from "./room-queries";
import { RoomWorkPage } from "./room-work-page";
import { SteerRunPage } from "./steer-run-page";

function makeRun(overrides: Partial<TeamHubRunStatus> = {}): TeamHubRunStatus {
  return {
    agent: { display_name: "Codex", id: "agent-1", kind: "agent" },
    created_at: "2026-12-26T02:00:00Z",
    id: "run-status-1",
    replied: false,
    revision: 1,
    room_id: "room-all",
    run_id: "run-1",
    status: "active",
    updated_at: "2026-12-26T02:00:01Z",
    ...overrides,
  };
}

function renderRoomRoute({
  initialPath,
  routePath,
  element,
}: {
  element: React.ReactElement;
  initialPath: string;
  routePath: string;
}) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on(
    "GET",
    "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
    () => ({
      has_more: false,
      items: [],
      published_through_ordinal: "0",
    }),
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        element,
        path: routePath,
      },
    ],
    { initialEntries: [initialPath] },
  );
  const renderPage = () =>
    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

  return { queryClient, renderPage, router, runtime };
}

describe("Room run-status idle polling gate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe("RoomWorkPage", () => {
    it("does not poll while idle (empty, completed, aborted, or already replied runs)", async () => {
      const { queryClient, renderPage, runtime } = renderRoomRoute({
        element: <RoomWorkPage />,
        initialPath: "/t/tenant-northstar/rooms/room-idle/working",
        routePath: "/t/:tenantId/rooms/:roomId/working",
      });
      let currentItems: TeamHubRunStatus[] = [];
      const listSpy = vi
        .spyOn(runtime.client, "listRoomRunStatuses")
        .mockImplementation(async () => ({ items: currentItems }));

      const view = renderPage();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });

      expect(
        screen.getByText("Nothing is happening in this room."),
      ).toBeVisible();
      expect(listSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(1);

      // Completed and replied runs also stay idle with 0 periodic polls.
      currentItems = [
        makeRun({
          id: "run-done",
          replied: true,
          room_id: "room-idle",
          run_id: "run-done",
          status: "completed",
        }),
        makeRun({
          id: "run-replied",
          replied: true,
          room_id: "room-idle",
          run_id: "run-replied",
          status: "active",
        }),
      ];
      await act(async () => {
        await queryClient.invalidateQueries({
          queryKey: roomRunStatusesQueryKey("tenant-northstar", "room-idle"),
        });
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(listSpy).toHaveBeenCalledTimes(2);
      expect(screen.getByText("Codex finished this run")).toBeVisible();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(2);

      view.unmount();
      queryClient.clear();
    });

    it("polls every 2s while a run is queued or active and stops cleanly once settled", async () => {
      const { queryClient, renderPage, runtime } = renderRoomRoute({
        element: <RoomWorkPage />,
        initialPath: "/t/tenant-northstar/rooms/room-all/working",
        routePath: "/t/:tenantId/rooms/:roomId/working",
      });
      let currentItems: TeamHubRunStatus[] = [
        makeRun({ queued: true, status: "active" }),
      ];
      const listSpy = vi
        .spyOn(runtime.client, "listRoomRunStatuses")
        .mockImplementation(async () => ({ items: currentItems }));

      const view = renderPage();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(screen.getByText("Codex is working")).toBeVisible();
      expect(listSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(2);

      // Transition to running (still active, not replied): keeps polling at 2s.
      currentItems = [makeRun({ queued: false, status: "active" })];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(3);

      // Transition to completed: next poll observes settled run, then polling stops.
      currentItems = [
        makeRun({
          finished_at: "2026-12-26T02:01:00Z",
          replied: true,
          status: "completed",
        }),
      ];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(4);
      expect(screen.getByText("Codex finished this run")).toBeVisible();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(4);

      view.unmount();
      queryClient.clear();
    });

    it("wakes from idle via SSE room-run-status invalidation and resumes 2s polling", async () => {
      const { queryClient, renderPage, runtime } = renderRoomRoute({
        element: <RoomWorkPage />,
        initialPath: "/t/tenant-northstar/rooms/room-all/working",
        routePath: "/t/:tenantId/rooms/:roomId/working",
      });
      let currentItems: TeamHubRunStatus[] = [];
      const listSpy = vi
        .spyOn(runtime.client, "listRoomRunStatuses")
        .mockImplementation(async () => ({ items: currentItems }));

      const view = renderPage();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(listSpy).toHaveBeenCalledTimes(1);

      // Idle for 6s + unrelated room hint: 0 extra fetches.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      await act(async () => {
        runtime.events.emitSignal({
          hint: {
            id: "room-other",
            resource: "room-run-status",
            tenant_id: "tenant-northstar",
          },
          type: "resource.invalidated",
        });
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(listSpy).toHaveBeenCalledTimes(1);

      // Matching SSE room-run-status hint wakes the page and resumes 2s polling.
      currentItems = [makeRun({ status: "active" })];
      await act(async () => {
        runtime.events.emitSignal({
          hint: {
            id: "room-all",
            resource: "room-run-status",
            tenant_id: "tenant-northstar",
          },
          type: "resource.invalidated",
        });
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(listSpy).toHaveBeenCalledTimes(2);
      expect(screen.getByText("Codex is working")).toBeVisible();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(3);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(4);

      view.unmount();
      queryClient.clear();
    });
  });

  describe("SteerRunPage", () => {
    it("does not poll while idle with 0 active/queued runs", async () => {
      const { queryClient, renderPage, runtime } = renderRoomRoute({
        element: <SteerRunPage />,
        initialPath: "/t/tenant-northstar/rooms/room-quiet/steer",
        routePath: "/t/:tenantId/rooms/:roomId/steer",
      });
      const listSpy = vi
        .spyOn(runtime.client, "listRoomRunStatuses")
        .mockImplementation(async () => ({ items: [] }));

      const view = renderPage();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(
        screen.getByText("Nothing is running in this room."),
      ).toBeVisible();
      expect(listSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(1);

      view.unmount();
      queryClient.clear();
    });

    it("polls every 2s while active/queued and stops when runs settle", async () => {
      const { queryClient, renderPage, runtime } = renderRoomRoute({
        element: <SteerRunPage />,
        initialPath: "/t/tenant-northstar/rooms/room-quiet/steer",
        routePath: "/t/:tenantId/rooms/:roomId/steer",
      });
      let currentItems: TeamHubRunStatus[] = [
        makeRun({
          queued: true,
          room_id: "room-quiet",
          status: "active",
        }),
      ];
      const listSpy = vi
        .spyOn(runtime.client, "listRoomRunStatuses")
        .mockImplementation(async () => ({ items: currentItems }));

      const view = renderPage();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(screen.getByText("Codex is working")).toBeVisible();
      expect(listSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(2);

      // Run aborts -> settles to idle, polling stops cleanly.
      currentItems = [
        makeRun({
          finished_at: "2026-12-26T02:02:00Z",
          room_id: "room-quiet",
          status: "aborted",
        }),
      ];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(3);
      expect(
        screen.getByText("Nothing is running in this room."),
      ).toBeVisible();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(3);

      view.unmount();
      queryClient.clear();
    });

    it("wakes from idle via query invalidation or SSE signal, resumes 2s polling, and handles room switch cleanly", async () => {
      const { queryClient, renderPage, router, runtime } = renderRoomRoute({
        element: <SteerRunPage />,
        initialPath: "/t/tenant-northstar/rooms/room-quiet/steer",
        routePath: "/t/:tenantId/rooms/:roomId/steer",
      });
      const itemsByRoom = new Map<string, TeamHubRunStatus[]>([
        ["room-quiet", []],
        ["room-next", []],
      ]);
      const listSpy = vi
        .spyOn(runtime.client, "listRoomRunStatuses")
        .mockImplementation(async (roomId) => ({
          items: itemsByRoom.get(roomId) ?? [],
        }));

      const view = renderPage();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(listSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(1);

      // Direct query invalidation (simulating Room SSE invalidation) wakes and resumes 2s polling.
      itemsByRoom.set("room-quiet", [
        makeRun({ room_id: "room-quiet", status: "active" }),
      ]);
      await act(async () => {
        await queryClient.invalidateQueries({
          queryKey: roomRunStatusesQueryKey("tenant-northstar", "room-quiet"),
        });
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(listSpy).toHaveBeenCalledTimes(2);
      expect(screen.getByText("Codex is working")).toBeVisible();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(3);

      // Switching to an idle room stops polling and ignores SSE hints for the old room.
      await act(async () => {
        await router.navigate("/t/tenant-northstar/rooms/room-next/steer");
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(listSpy).toHaveBeenCalledTimes(4);
      expect(listSpy).toHaveBeenLastCalledWith("room-next");
      expect(
        screen.getByText("Nothing is running in this room."),
      ).toBeVisible();

      await act(async () => {
        runtime.events.emitSignal({
          hint: {
            id: "room-quiet",
            resource: "room-run-status",
            tenant_id: "tenant-northstar",
          },
          type: "resource.invalidated",
        });
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(4);

      // SSE hint for the new room wakes it immediately.
      itemsByRoom.set("room-next", [
        makeRun({
          id: "run-status-next",
          room_id: "room-next",
          run_id: "run-next",
          status: "active",
        }),
      ]);
      await act(async () => {
        runtime.events.emitSignal({
          hint: {
            id: "room-next",
            resource: "room-run-status",
            tenant_id: "tenant-northstar",
          },
          type: "resource.invalidated",
        });
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(listSpy).toHaveBeenCalledTimes(5);
      expect(screen.getByText("Codex is working")).toBeVisible();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(listSpy).toHaveBeenCalledTimes(6);

      view.unmount();
      queryClient.clear();
    });
  });
});
