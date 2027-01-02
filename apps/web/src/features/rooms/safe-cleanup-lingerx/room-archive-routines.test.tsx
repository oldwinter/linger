// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://remote.example.test/"}

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { setInterfaceModeOverrideForTest } from "@/features/rooms/interface-mode/workspace-context";
import { RoomArchivedBanner } from "@/features/rooms/room-archived-banner";
import { RoomDeleteDialog } from "@/features/rooms/room-delete-dialog";
import { useRoomArchive } from "@/features/rooms/use-room-archive";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoom,
  TeamHubRoutine,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

const TENANT_ID = "tenant-northstar";
const ROOM_ID = "room-all";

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

function makeRoom(overrides: Partial<TeamHubRoom> = {}): TeamHubRoom {
  return {
    id: ROOM_ID,
    tenant_id: TENANT_ID,
    kind: "room",
    name: "Launch Prep",
    created_by: {
      id: "actor-owner",
      tenant_id: TENANT_ID,
      kind: "human",
      display_name: "Alice",
    },
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function ArchiveTrigger({ room }: { room: TeamHubRoom }) {
  const archive = useRoomArchive(TENANT_ID);
  return (
    <>
      {archive.dialog}
      <button onClick={() => archive.request(room)} type="button">
        Archive action
      </button>
    </>
  );
}

afterEach(() => {
  clearToasts();
  setInterfaceModeOverrideForTest(null);
  vi.restoreAllMocks();
});

describe("B35b room lifecycle routines guard & selective restore", () => {
  it("lists active and paused routines in RoomDeleteDialog and blocks confirm on loading or error with retry", async () => {
    const runtime = createTestTeamHubRuntime();
    let attempt = 0;
    runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => {
      attempt += 1;
      if (attempt === 1) {
        return teamHubErrorResponse(503, "UNAVAILABLE", "Try again");
      }
      return {
        items: [
          makeRoutine({
            id: "routine_1",
            name: "Daily Standup",
            enabled: true,
          }),
          makeRoutine({
            id: "routine_2",
            name: "Weekly Digest",
            enabled: false,
            next_run_at: undefined,
          }),
        ],
        page: { has_more: false },
      };
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RoomDeleteDialog
              onClose={vi.fn()}
              room={makeRoom()}
              tenantId={TENANT_ID}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const deleteBtn = screen.getByRole("button", { name: "Delete Room" });
    expect(deleteBtn).toBeDisabled();
    expect(
      await screen.findByTestId("room-routines-impact-error"),
    ).toBeVisible();
    expect(deleteBtn).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByTestId("room-routines-impact-delete"),
    ).toBeVisible();
    expect(screen.getByText("Daily Standup")).toBeVisible();
    expect(screen.getByText("Weekly Digest")).toBeVisible();
    expect(screen.getByText("Paused")).toBeVisible();
    expect(deleteBtn).toBeEnabled();
  });

  it("keeps RoomDeleteDialog clean when room has 0 routines", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
      items: [],
      page: { has_more: false },
    }));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RoomDeleteDialog
              onClose={vi.fn()}
              room={makeRoom()}
              tenantId={TENANT_ID}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const deleteBtn = screen.getByRole("button", { name: "Delete Room" });
    await waitFor(() => expect(deleteBtn).toBeEnabled());
    expect(screen.queryByTestId("room-routines-impact-delete")).toBeNull();
  });

  it("shows confirmation listing active routines before archiving, and archives immediately when none exist", async () => {
    const runtime = createTestTeamHubRuntime();
    const archiveCalls: unknown[] = [];
    let currentRoutines: TeamHubRoutine[] = [
      makeRoutine({
        id: "routine_active",
        name: "Morning Brief",
        enabled: true,
      }),
      makeRoutine({
        id: "routine_paused",
        name: "Manually Paused",
        enabled: false,
        next_run_at: undefined,
      }),
    ];
    runtime.server
      .on("GET", "/v0/rooms/{roomId}/side-chats", () => ({ items: [] }))
      .on("GET", "/v0/rooms/{roomId}/routines", () => ({
        items: currentRoutines,
        page: { has_more: false },
      }))
      .on("PUT", "/v0/rooms/{roomId}/archive", ({ body }) => {
        archiveCalls.push(body);
        return makeRoom({ archived_at: "2027-01-02T10:00:00Z" });
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ArchiveTrigger room={makeRoom()} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Archive action" }));
    expect(
      await screen.findByTestId("room-routines-impact-archive"),
    ).toBeVisible();
    expect(screen.getByText("Morning Brief")).toBeVisible();
    expect(screen.queryByText("Manually Paused")).toBeNull();
    expect(archiveCalls).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(archiveCalls).toEqual([{ archived: true }]));

    // With 0 active routines, archive fires immediately without confirmation dialog.
    currentRoutines = [];
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ArchiveTrigger room={makeRoom({ id: "room-empty" })} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Archive action" }));
    await waitFor(() =>
      expect(archiveCalls).toEqual([{ archived: true }, { archived: true }]),
    );
    expect(screen.queryByTestId("room-routines-impact-archive")).toBeNull();
  });

  it("opens selective restore dialog from RoomArchivedBanner, sends unchecked pause_routine_ids, and isolates expired one-shots", async () => {
    const runtime = createTestTeamHubRuntime();
    const archiveCalls: unknown[] = [];
    runtime.server
      .on("GET", "/v0/rooms/{roomId}/routines", () => ({
        items: [
          makeRoutine({
            id: "routine_keep_on",
            name: "Daily Sync",
            enabled: true,
          }),
          makeRoutine({
            id: "routine_keep_off",
            name: "One-time Launch Alert",
            enabled: true,
            cadence: {
              kind: "once",
              timezone: "UTC",
              run_at: "2027-01-10T10:00:00Z",
            },
            next_run_at: "2027-01-10T10:00:00Z",
          }),
          makeRoutine({
            id: "routine_expired",
            name: "Expired Reminder",
            enabled: true,
            cadence: {
              kind: "once",
              timezone: "UTC",
              run_at: "2026-01-01T08:00:00Z",
            },
            next_run_at: "2026-01-01T08:00:00Z",
          }),
          makeRoutine({
            id: "routine_manual_off",
            name: "Manual Paused Before Archive",
            enabled: false,
            next_run_at: undefined,
          }),
        ],
        page: { has_more: false },
      }))
      .on("PUT", "/v0/rooms/{roomId}/archive", ({ body }) => {
        archiveCalls.push(body);
        return makeRoom({ archived_at: undefined });
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoomArchivedBanner
            owner
            room={makeRoom({ archived_at: "2027-01-01T00:00:00Z" })}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Restore Room" }));
    expect(
      await screen.findByTestId("room-restore-routines-dialog"),
    ).toBeVisible();

    const syncBox = screen.getByRole("checkbox", { name: "Daily Sync" });
    const launchBox = screen.getByRole("checkbox", {
      name: "One-time Launch Alert",
    });
    expect(syncBox).toBeChecked();
    expect(launchBox).toBeChecked();
    expect(
      screen.getByTestId("room-restore-expired-routines"),
    ).toHaveTextContent("Expired Reminder");
    expect(screen.queryByText("Manual Paused Before Archive")).toBeNull();

    // Quick toggle: Keep all paused -> Resume all -> uncheck one.
    fireEvent.click(screen.getByRole("button", { name: "Keep all paused" }));
    expect(syncBox).not.toBeChecked();
    expect(launchBox).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Resume all" }));
    expect(syncBox).toBeChecked();
    expect(launchBox).toBeChecked();
    fireEvent.click(launchBox);
    expect(launchBox).not.toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(() =>
      expect(archiveCalls).toEqual([
        { archived: false, pause_routine_ids: ["routine_keep_off"] },
      ]),
    );
  });

  it("uses Everyday mode copy and fails closed on restore routine-check error", async () => {
    setInterfaceModeOverrideForTest(() => ({ simple: true }) as never);
    const runtime = createTestTeamHubRuntime();
    const archiveCalls: unknown[] = [];
    runtime.server
      .on("GET", "/v0/rooms/{roomId}/routines", () =>
        teamHubErrorResponse(503, "UNAVAILABLE", "Down"),
      )
      .on("PUT", "/v0/rooms/{roomId}/archive", ({ body }) => {
        archiveCalls.push(body);
        return makeRoom();
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RoomDeleteDialog
              onClose={vi.fn()}
              room={makeRoom()}
              tenantId={TENANT_ID}
            />
            <RoomArchivedBanner
              owner
              room={makeRoom({ archived_at: "2027-01-01T00:00:00Z" })}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText(
        "Could not check scheduled tasks in this chat. Retry before continuing.",
      ),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Restore Room" }));
    await waitFor(() => expect(getToastsSnapshot()[0]?.tone).toBe("danger"));
    expect(archiveCalls).toHaveLength(0);
  });
});
