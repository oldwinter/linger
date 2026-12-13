import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { ResultRow } from "@/features/search/global-search-rows";
import { resultTarget } from "@/features/search/global-search-model";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubNeedsYouInbox,
  TeamHubRoom,
  TeamHubRoomListItem,
  TeamHubRoomPage,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { computeActionCenterSummary } from "./action-center/action-center-summary";
import { awayRecap } from "./away-recap";
import { beginCatchUp } from "./catch-up";
import { RoomArchivedBanner } from "./room-archived-banner";
import { RoomDeleteDialog } from "./room-delete-dialog";
import { markAllRoomsReadTargets } from "./room-mark-all-read";
import { roomQueryKey, tenantRoomsQueryKey } from "./room-queries";
import { RoomSecondaryNavigation } from "./room-secondary-navigation";
import { unreadTitleLabel } from "./room-unread-title";
import { RemindersPanel } from "./task-sidebar/reminders-panel";
import {
  applyRoomArchiveResult,
  isArchivableRoom,
  useRoomArchive,
} from "./use-room-archive";

const TENANT_ID = "tenant-a";
const OWNER_ACTOR = {
  id: "actor-owner",
  tenant_id: TENANT_ID,
  kind: "human" as const,
  display_name: "Alice",
};
const OTHER_ACTOR = {
  id: "actor-other",
  tenant_id: TENANT_ID,
  kind: "human" as const,
  display_name: "Bob",
};
const AGENT_ACTOR = {
  id: "actor-agent",
  tenant_id: TENANT_ID,
  kind: "agent" as const,
  display_name: "Helper",
};

const EMPTY_INBOX: TeamHubNeedsYouInbox = {
  generated_at: "2026-10-01T09:00:00Z",
  counts: { needs_you: 0, waiting: 0, snoozed: 0 },
  decisions: [],
  herdr_terminals: [],
  waiting_work_items: [],
};

function makeRoomItem(
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    id: "room-1",
    tenant_id: TENANT_ID,
    kind: "room",
    name: "Launch Prep",
    created_by: OWNER_ACTOR,
    created_at: "2026-10-01T08:00:00Z",
    updated_at: "2026-10-01T09:00:00Z",
    latest_room_seq: 10,
    read_through_room_seq: 5,
    unread_message_count: 5,
    unread_mention_count: 2,
    latest_message: {
      id: "msg-10",
      room_seq: 10,
      author: OTHER_ACTOR,
      raw_message: "Ready for release",
      created_at: "2026-10-01T09:00:00Z",
    },
    ...overrides,
  };
}

function makeRoom(overrides: Partial<TeamHubRoom> = {}): TeamHubRoom {
  return {
    id: "room-1",
    tenant_id: TENANT_ID,
    kind: "room",
    name: "Launch Prep",
    created_by: OWNER_ACTOR,
    created_at: "2026-10-01T08:00:00Z",
    updated_at: "2026-10-01T09:00:00Z",
    participation: "joined",
    ...overrides,
  };
}

function LocationProbe() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

function ArchiveTrigger({
  roomId,
  roomName,
}: {
  roomId: string;
  roomName: string;
}) {
  const archive = useRoomArchive(TENANT_ID);
  return (
    <button
      onClick={() => archive.mutate({ archived: true, roomId, roomName })}
      type="button"
    >
      Trigger archive
    </button>
  );
}

afterEach(() => {
  clearToasts();
  vi.restoreAllMocks();
});

describe("Room archive noise suppression & eligibility", () => {
  it("matches backend archivable rules", () => {
    expect(isArchivableRoom({ kind: "room" })).toBe(true);
    expect(
      isArchivableRoom({ kind: "direct", direct_peer_active: false }),
    ).toBe(true);
    expect(isArchivableRoom({ kind: "direct", direct_peer_active: true })).toBe(
      false,
    );
    expect(isArchivableRoom({ kind: "thread" })).toBe(false);
  });

  it("excludes archived Rooms and their Threads from unread title, mark-all-read, away recap, catch-up, and Action Center", () => {
    const activeRoom = makeRoomItem({
      id: "room-active",
      name: "Active",
      unread_message_count: 2,
      unread_mention_count: 1,
    });
    const archivedRoom = makeRoomItem({
      id: "room-archived",
      name: "Archived",
      archived_at: "2026-10-02T10:00:00Z",
      unread_message_count: 9,
      unread_mention_count: 4,
    });
    const archivedThread = makeRoomItem({
      id: "thread-in-archived",
      kind: "thread",
      name: "Old thread",
      parent_room_id: "room-archived",
      root_message_id: "msg-1",
      unread_message_count: 3,
      unread_mention_count: 2,
    });
    const rooms = [activeRoom, archivedRoom, archivedThread];

    expect(unreadTitleLabel(rooms)).toBe("(2)");
    expect(unreadTitleLabel([archivedRoom, archivedThread])).toBeNull();
    expect(
      markAllRoomsReadTargets(rooms).map((target) => target.roomId),
    ).toEqual(["room-active"]);
    expect(beginCatchUp(rooms).rooms.map((entry) => entry.id)).toEqual([
      "room-active",
    ]);
    const recap = awayRecap(rooms, "room-other");
    expect(recap.rows.map((entry) => entry.id)).toEqual(["room-active"]);

    const summary = computeActionCenterSummary({
      failedRoomIds: ["room-archived", "thread-in-archived"],
      inbox: EMPTY_INBOX,
      rooms,
      runningRoomIds: ["room-archived"],
      runningTasks: [],
    });
    expect(summary.attentionEntries.map((entry) => entry.room.id)).toEqual([
      "room-active",
    ]);
    expect(summary.activeEntries).toHaveLength(0);
    expect(summary.runningCount).toBe(0);
  });
});

describe("useRoomArchive and cache synchronization", () => {
  it("syncs archived_at to Room + child Threads, zeroes unread counts, and lets Undo restore after unmount", async () => {
    const runtime = createTestTeamHubRuntime();
    const requests: Array<{ archived: boolean }> = [];
    runtime.server.on("PUT", "/v0/rooms/{roomId}/archive", (request) => {
      const body = request.body as { archived: boolean };
      requests.push(body);
      return makeRoom({
        id: request.params.roomId ?? "room-1",
        ...(body.archived ? { archived_at: "2026-10-03T12:00:00Z" } : {}),
      });
    });

    const queryClient = new QueryClient();
    queryClient.setQueryData<TeamHubRoom>(
      roomQueryKey(TENANT_ID, "room-1"),
      makeRoom({ id: "room-1" }),
    );
    queryClient.setQueryData<TeamHubRoomPage>(tenantRoomsQueryKey(TENANT_ID), {
      items: [
        makeRoomItem({
          id: "room-1",
          unread_message_count: 6,
          unread_mention_count: 2,
        }),
        makeRoomItem({
          id: "thread-1",
          kind: "thread",
          parent_room_id: "room-1",
          unread_message_count: 3,
          unread_mention_count: 1,
        }),
      ],
      page: { has_more: false },
    });

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ArchiveTrigger roomId="room-1" roomName="Launch Prep" />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Trigger archive" }));

    await waitFor(() => {
      expect(requests).toEqual([{ archived: true }]);
    });

    const archivedList = queryClient.getQueryData<TeamHubRoomPage>(
      tenantRoomsQueryKey(TENANT_ID),
    );
    expect(archivedList?.items[0]?.archived_at).toBe("2026-10-03T12:00:00Z");
    expect(archivedList?.items[0]?.unread_message_count).toBe(0);
    expect(archivedList?.items[0]?.unread_mention_count).toBe(0);
    expect(archivedList?.items[1]?.archived_at).toBe("2026-10-03T12:00:00Z");
    expect(archivedList?.items[1]?.unread_message_count).toBe(0);

    const toast = getToastsSnapshot()[0];
    expect(toast?.action).toBeDefined();

    // Unmount the caller before clicking Undo to ensure toast stays valid.
    unmount();
    act(() => {
      toast?.action?.onClick();
    });

    await waitFor(() => {
      expect(requests).toEqual([{ archived: true }, { archived: false }]);
    });

    const restoredRoom = queryClient.getQueryData<TeamHubRoom>(
      roomQueryKey(TENANT_ID, "room-1"),
    );
    expect(restoredRoom?.archived_at).toBeUndefined();
    const restoredList = queryClient.getQueryData<TeamHubRoomPage>(
      tenantRoomsQueryKey(TENANT_ID),
    );
    expect(restoredList?.items[0]?.archived_at).toBeUndefined();
    expect(restoredList?.items[1]?.archived_at).toBeUndefined();
  });

  it("clears archived_at explicitly in applyRoomArchiveResult", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData<TeamHubRoom>(
      roomQueryKey(TENANT_ID, "room-1"),
      makeRoom({ archived_at: "2026-10-03T12:00:00Z" }),
    );
    await applyRoomArchiveResult(queryClient, TENANT_ID, makeRoom());
    expect(
      queryClient.getQueryData<TeamHubRoom>(roomQueryKey(TENANT_ID, "room-1"))
        ?.archived_at,
    ).toBeUndefined();
  });
});

describe("RoomArchivedBanner", () => {
  it("shows 1-click Restore with voice-risk never for owners and sends unarchive request", async () => {
    const runtime = createTestTeamHubRuntime();
    const calls: Array<{ archived: boolean }> = [];
    runtime.server.on("PUT", "/v0/rooms/{roomId}/archive", (request) => {
      const body = request.body as { archived: boolean };
      calls.push(body);
      return makeRoom({ id: request.params.roomId ?? "room-1" });
    });

    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoomArchivedBanner
            owner
            room={makeRoom({ archived_at: "2026-10-03T12:00:00Z" })}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const button = screen.getByRole("button", { name: "Restore Room" });
    expect(button.getAttribute("data-voice-risk")).toBe("never");
    fireEvent.click(button);
    await waitFor(() => {
      expect(calls).toEqual([{ archived: false }]);
    });
  });

  it("renders read-only notice without Restore button for non-owners", () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoomArchivedBanner
            owner={false}
            room={makeRoom({ archived_at: "2026-10-03T12:00:00Z" })}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("room-archived-banner")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restore Room" })).toBeNull();
  });
});

describe("RoomDeleteDialog", () => {
  it("offers Archive instead for an unarchived Room and archives without calling DELETE", async () => {
    const runtime = createTestTeamHubRuntime();
    const archiveCalls: Array<{ archived: boolean }> = [];
    const deleteCalls: string[] = [];
    runtime.server.on("PUT", "/v0/rooms/{roomId}/archive", (request) => {
      const body = request.body as { archived: boolean };
      archiveCalls.push(body);
      return makeRoom({
        id: request.params.roomId ?? "room-1",
        archived_at: "2026-10-03T12:00:00Z",
      });
    });
    runtime.server.on("DELETE", "/v0/rooms/{roomId}", (request) => {
      deleteCalls.push(request.params.roomId ?? "room-1");
      return new Response(null, { status: 204 });
    });

    const onClose = vi.fn();
    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RoomDeleteDialog
              onClose={onClose}
              room={makeRoom()}
              tenantId={TENANT_ID}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const archiveInstead = screen.getByRole("button", {
      name: "Archive instead",
    });
    expect(archiveInstead.getAttribute("data-voice-risk")).toBe("never");
    expect(
      screen
        .getByRole("button", { name: "Delete Room" })
        .getAttribute("data-voice-risk"),
    ).toBe("never");

    fireEvent.click(archiveInstead);
    await waitFor(() => {
      expect(archiveCalls).toEqual([{ archived: true }]);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(deleteCalls).toHaveLength(0);
  });

  it("hides Archive instead once the Room is already archived", () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RoomDeleteDialog
              onClose={() => undefined}
              room={makeRoom({ archived_at: "2026-10-03T12:00:00Z" })}
              tenantId={TENANT_ID}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      screen.queryByRole("button", { name: "Archive instead" }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Delete Room" })).toBeTruthy();
  });
});

describe("RoomSecondaryNavigation Archived section", () => {
  it("hides the Archived section when there are no archived Rooms", () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
            <RoomSecondaryNavigation
              accountId="acct-1"
              activeRoomId="room-active"
              actorId={OWNER_ACTOR.id}
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[makeRoomItem({ id: "room-active", name: "Active Room" })]}
              tenant={{
                created_at: "2026-10-01T00:00:00Z",
                id: TENANT_ID,
                name: "Northstar",
              }}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.queryByTestId("sidebar-archived-section")).toBeNull();
  });

  it("renders a default-collapsed Archived section, expands to show rows, navigates, and restores for owners", async () => {
    const runtime = createTestTeamHubRuntime();
    const restored: string[] = [];
    runtime.server.on("PUT", "/v0/rooms/{roomId}/archive", (request) => {
      const body = request.body as { archived: boolean };
      const roomId = request.params.roomId ?? "";
      if (!body.archived) restored.push(roomId);
      return makeRoom({ id: roomId, name: "Newer Archived" });
    });

    const queryClient = new QueryClient();
    const rooms = [
      makeRoomItem({
        id: "room-active",
        name: "Active Room",
        unread_message_count: 0,
        unread_mention_count: 0,
      }),
      makeRoomItem({
        id: "room-archived-old",
        name: "Older Archived",
        archived_at: "2026-10-01T10:00:00Z",
        created_by: OTHER_ACTOR,
        unread_message_count: 8,
      }),
      makeRoomItem({
        id: "room-archived-new",
        name: "Newer Archived",
        archived_at: "2026-10-05T10:00:00Z",
        created_by: OWNER_ACTOR,
        unread_message_count: 4,
      }),
    ];

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
            <Routes>
              <Route
                element={
                  <>
                    <RoomSecondaryNavigation
                      accountId="acct-1"
                      activeRoomId="room-active"
                      actorId={OWNER_ACTOR.id}
                      onCloseMobile={() => undefined}
                      onCreateRoom={() => undefined}
                      rooms={rooms}
                      tenant={{
                        created_at: "2026-10-01T00:00:00Z",
                        id: TENANT_ID,
                        name: "Northstar",
                      }}
                    />
                    <LocationProbe />
                  </>
                }
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const section = screen.getByTestId("sidebar-archived-section");
    const toggle = within(section).getByRole("button", {
      name: "Archived (2)",
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("link", { name: "Newer Archived" })).toBeNull();

    // Expand section -> newest archived_at appears first.
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const links = within(section).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("aria-label"))).toEqual([
      "Newer Archived",
      "Older Archived",
    ]);

    // Owner gets Restore button on owned room, not on another user's room.
    const restoreBtn = within(section).getByRole("button", {
      name: "Restore Room Newer Archived",
    });
    expect(restoreBtn.getAttribute("data-voice-risk")).toBe("never");
    expect(
      within(section).queryByRole("button", {
        name: "Restore Room Older Archived",
      }),
    ).toBeNull();

    fireEvent.click(restoreBtn);
    await waitFor(() => {
      expect(restored).toEqual(["room-archived-new"]);
    });

    // Clicking an archived Room navigates directly to its chat history.
    fireEvent.click(links[1]!);
    expect(screen.getByTestId("location").textContent).toBe(
      "/t/tenant-a/rooms/room-archived-old/chat",
    );
  });
});

describe("RemindersPanel archived state", () => {
  it("shows paused notice and disables New Routine when roomArchived is true", async () => {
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
          <RemindersPanel
            mentionOptions={[AGENT_ACTOR]}
            roomArchived
            roomId="room-1"
            tenantId={TENANT_ID}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const notice = await screen.findByTestId("routines-room-archived-notice");
    expect(notice.getAttribute("role")).toBe("status");
    const createBtn = screen.getByRole("button", { name: /New Automation/i });
    expect((createBtn as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("Global search Archived badge", () => {
  it("tags archived Room and Message hits while keeping rows clickable", () => {
    const context = {
      directRoomIdByPeer: new Map<string, string>(),
      roomNames: new Map<string, string>([
        ["room-archived", "Retro 2025"],
        ["room-active", "General"],
      ]),
      tenantId: TENANT_ID,
    };
    const archivedRoom = makeRoomItem({
      id: "room-archived",
      name: "Retro 2025",
      archived_at: "2026-10-03T12:00:00Z",
    });
    const activeRoom = makeRoomItem({ id: "room-active", name: "General" });
    const message: TeamHubMessage = {
      id: "msg-1",
      tenant_id: TENANT_ID,
      room_id: "room-archived",
      room_seq: 4,
      author: OWNER_ACTOR,
      message_kind: "conversation",
      attachments: [],
      raw_message: "Archived decision log",
      segments: [{ type: "text", content: "Archived decision log" }],
      created_at: "2026-10-01T12:00:00Z",
    };

    expect(
      resultTarget(
        { id: archivedRoom.id, kind: "room", room: archivedRoom },
        context,
      ),
    ).toMatchObject({ kind: "room", archived: true });
    expect(
      resultTarget(
        { id: activeRoom.id, kind: "room", room: activeRoom },
        context,
      ),
    ).not.toHaveProperty("archived");
    expect(
      resultTarget(
        {
          id: message.id,
          kind: "message",
          hit: {
            message,
            room: makeRoom({
              id: "room-archived",
              name: "Retro 2025",
              archived_at: "2026-10-03T12:00:00Z",
            }),
          },
        },
        context,
      ),
    ).toMatchObject({ kind: "message", archived: true });

    const onOpen = vi.fn();
    render(
      <div role="listbox">
        <ResultRow
          active={false}
          context={context}
          enterIndex={0}
          highlighted={false}
          index={0}
          onActivate={() => undefined}
          onOpen={onOpen}
          onRemoveRecent={() => undefined}
          query="Retro"
          result={{ id: archivedRoom.id, kind: "room", room: archivedRoom }}
        />
        <ResultRow
          active={false}
          context={context}
          enterIndex={1}
          highlighted={false}
          index={1}
          onActivate={() => undefined}
          onOpen={() => undefined}
          onRemoveRecent={() => undefined}
          query="decision"
          result={{
            id: message.id,
            kind: "message",
            hit: {
              message,
              room: makeRoom({
                id: "room-archived",
                name: "Retro 2025",
                archived_at: "2026-10-03T12:00:00Z",
              }),
            },
          }}
        />
        <ResultRow
          active={false}
          context={context}
          enterIndex={2}
          highlighted={false}
          index={2}
          onActivate={() => undefined}
          onOpen={() => undefined}
          onRemoveRecent={() => undefined}
          query="General"
          result={{ id: activeRoom.id, kind: "room", room: activeRoom }}
        />
      </div>,
    );

    const badges = screen.getAllByTestId("search-archived-badge");
    expect(badges).toHaveLength(2);
    expect(badges[0]?.textContent).toBe("Archived");

    const options = screen.getAllByRole("option");
    fireEvent.click(options[0]!);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
