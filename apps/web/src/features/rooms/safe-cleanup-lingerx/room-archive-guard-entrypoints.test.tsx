// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://remote.example.test/"}

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import {
  RoomShellHelpersHost,
  useRoomShellHelpers,
} from "@/features/helpers/room-shell-helpers-host";
import { useRoomArchive } from "@/features/rooms/use-room-archive";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { RoomRestoreRoutinesDialog } from "./room-restore-routines-dialog";

const TENANT_ID = "tenant-northstar";
const ROOM_ID = "room-direct-1";

function makeRoutine(overrides: Partial<TeamHubRoutine> = {}): TeamHubRoutine {
  return {
    id: "routine_daily_1",
    room_id: ROOM_ID,
    created_by_actor_id: "actor-owner",
    name: "Daily Standup",
    instruction: "Post standup prompt",
    enabled: true,
    revision: 1,
    cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
    next_run_at: "2027-01-03T09:00:00Z",
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function makeDirectRoomItem(
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    id: ROOM_ID,
    tenant_id: TENANT_ID,
    kind: "direct",
    name: "Retired Helper",
    direct_peer_active: false,
    archived_at: "2027-01-01T00:00:00Z",
    created_by: {
      id: "actor-owner",
      tenant_id: TENANT_ID,
      kind: "human",
      display_name: "Alice",
    },
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2027-01-01T00:00:00Z",
    latest_room_seq: 1,
    read_through_room_seq: 1,
    unread_message_count: 0,
    unread_mention_count: 0,
    ...overrides,
  };
}

function DirectMutateHarness() {
  const archive = useRoomArchive(TENANT_ID, { showErrorToast: true });
  return (
    <>
      {archive.dialog}
      <button
        onClick={() =>
          archive.mutate({
            archived: true,
            roomId: ROOM_ID,
            roomName: "Retired Helper",
          })
        }
        type="button"
      >
        Mutate archive
      </button>
      <button
        onClick={() =>
          archive.mutate({
            archived: false,
            roomId: ROOM_ID,
            roomName: "Retired Helper",
          })
        }
        type="button"
      >
        Mutate restore
      </button>
    </>
  );
}

function ShellHelperRestoreHarness({
  rooms,
}: {
  rooms: readonly TeamHubRoomListItem[];
}) {
  const controller = useRoomShellHelpers({ rooms, tenantId: TENANT_ID });
  return (
    <>
      <button
        onClick={() =>
          controller.requestRestore({
            isArchivedAgent: false,
            name: "Retired Helper",
            roomId: ROOM_ID,
          })
        }
        type="button"
      >
        Open helper restore
      </button>
      <RoomShellHelpersHost
        accountId="account-owner"
        controller={controller}
        tenantId={TENANT_ID}
      />
    </>
  );
}

afterEach(() => {
  clearToasts();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("B35b guarded entrypoints & live confirm clock", () => {
  it("guards useRoomArchive().mutate for both sidebar agent-row archive and archived-list restore", async () => {
    const runtime = createTestTeamHubRuntime();
    const archiveCalls: unknown[] = [];
    runtime.server
      .on("GET", "/v0/rooms/{roomId}/routines", () => ({
        items: [
          makeRoutine({ id: "routine_keep", name: "Morning Summary" }),
          makeRoutine({ id: "routine_pause", name: "Afternoon Check" }),
        ],
        page: { has_more: false },
      }))
      .on("PUT", "/v0/rooms/{roomId}/archive", ({ body }) => {
        archiveCalls.push(body);
        return makeDirectRoomItem({
          archived_at: (body as { archived: boolean }).archived
            ? "2027-01-02T00:00:00Z"
            : undefined,
        });
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <DirectMutateHarness />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. Direct mutate({ archived: true }) opens archive impact dialog instead of bypassing.
    fireEvent.click(screen.getByRole("button", { name: "Mutate archive" }));
    expect(
      await screen.findByTestId("room-routines-impact-archive"),
    ).toBeVisible();
    expect(archiveCalls).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(archiveCalls).toEqual([{ archived: true }]));

    // 2. Direct mutate({ archived: false }) opens selective restore dialog and sends unchecked IDs.
    fireEvent.click(screen.getByRole("button", { name: "Mutate restore" }));
    expect(
      await screen.findByTestId("room-restore-routines-dialog"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("checkbox", { name: "Afternoon Check" }));
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(() =>
      expect(archiveCalls).toEqual([
        { archived: true },
        { archived: false, pause_routine_ids: ["routine_pause"] },
      ]),
    );
  });

  it("fails closed when routine lookup errors during direct mutate archive or restore", async () => {
    const runtime = createTestTeamHubRuntime();
    const archiveCalls: unknown[] = [];
    runtime.server
      .on("GET", "/v0/rooms/{roomId}/routines", () =>
        teamHubErrorResponse(503, "UNAVAILABLE", "Down"),
      )
      .on("PUT", "/v0/rooms/{roomId}/archive", ({ body }) => {
        archiveCalls.push(body);
        return makeDirectRoomItem();
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <DirectMutateHarness />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Mutate archive" }));
    await waitFor(() => expect(getToastsSnapshot()[0]?.tone).toBe("danger"));
    clearToasts();
    fireEvent.click(screen.getByRole("button", { name: "Mutate restore" }));
    await waitFor(() => expect(getToastsSnapshot()[0]?.tone).toBe("danger"));
    expect(archiveCalls).toHaveLength(0);
  });

  it("routes helper room restore through RoomShellHelpersHost and renders RoomRestoreRoutinesDialog", async () => {
    const runtime = createTestTeamHubRuntime();
    const archiveCalls: unknown[] = [];
    runtime.server
      .on("GET", "/v0/rooms/{roomId}/routines", () => ({
        items: [
          makeRoutine({ id: "routine_keep", name: "Keep Active" }),
          makeRoutine({ id: "routine_off", name: "Keep Paused" }),
        ],
        page: { has_more: false },
      }))
      .on("PUT", "/v0/rooms/{roomId}/archive", ({ body }) => {
        archiveCalls.push(body);
        return makeDirectRoomItem({ archived_at: undefined });
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <ShellHelperRestoreHarness rooms={[makeDirectRoomItem()]} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Open helper restore" }),
    );
    const confirmHelperBtn = await screen.findByRole("button", {
      name: "Confirm restore",
    });
    fireEvent.click(confirmHelperBtn);

    expect(
      await screen.findByTestId("room-restore-routines-dialog"),
    ).toBeVisible();
    expect(archiveCalls).toHaveLength(0);

    fireEvent.click(screen.getByRole("checkbox", { name: "Keep Paused" }));
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(() =>
      expect(archiveCalls).toEqual([
        { archived: false, pause_routine_ids: ["routine_off"] },
      ]),
    );
  });

  it("re-evaluates live clock on confirm and excludes one-shot routines that expired while dialog stayed open", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-02T10:00:00Z"));
    const onConfirm = vi.fn();

    render(
      <RoomRestoreRoutinesDialog
        name="Launch Prep"
        onClose={vi.fn()}
        onConfirm={onConfirm}
        routines={[
          makeRoutine({
            id: "routine_once_soon",
            name: "Imminent One-Shot",
            cadence: {
              kind: "once",
              timezone: "UTC",
              run_at: "2027-01-02T10:05:00Z",
            },
            next_run_at: "2027-01-02T10:05:00Z",
          }),
          makeRoutine({
            id: "routine_daily_stay",
            name: "Daily Recurring",
          }),
        ]}
      />,
    );

    // Uncheck both routines before the one-shot expires.
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Imminent One-Shot" }),
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "Daily Recurring" }));

    // Advance system clock past the one-shot run_at while the dialog remains open.
    act(() => {
      vi.advanceTimersByTime(10 * 60 * 1000);
    });

    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith(["routine_daily_stay"]);
  });
});
