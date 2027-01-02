import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render as renderInDocument,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { type ReactElement, type ReactNode, useState } from "react";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetThemeForTest, setThemePreference } from "@/app/theme";
import * as clipboard from "@/lib/clipboard";
import { commonMessages } from "@/i18n/common.messages";
import { setLanguage, translate } from "@/i18n/language";
import { roomListMessages } from "./room-list.messages";
import { roomSurfaceMessages } from "./room-surface.messages";
import { readPanelTabState } from "./task-sidebar/panel-tab-store";
import { runtimeStatusMessages } from "./runtime-status/runtime-status.messages";
import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "./use-room-activity";
import { RoomRunningTasksBadge } from "./working-now-strip";

import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubAnotherMe,
  TeamHubRoom,
  TeamHubRoomListItem,
  TeamHubRoomPage,
} from "@/features/teamhub/teamhub-types";
import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  TeamHubTestServer,
  teamHubErrorResponse,
} from "@/test/teamhub-test-server";

import {
  morningQuietUntil,
  quietLabel,
  writeQuietUntil,
} from "./another-me-quiet";
import * as avatarImages from "./members/actor-avatar-image";
import { agentOpeningMessages } from "./cards/agent-opening.messages";
import { cardPromptsMessages } from "./cards/card-prompts.messages";
import { writeRoomComposerDraft, type RoomComposerDraft } from "./room-drafts";
import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import { layoutKey } from "./living-ui/preference";
import { muteRoomMention, setRoomMentionSnooze } from "./room-mention-snooze";
import { writeCatchUpWalk } from "./catch-up";
import { clearRoomSidebarOrganization } from "./sidebar-organization/sidebar-organization-storage";
import { roomListMessages as roomList } from "./room-list.messages";
import { RoomSecondaryNavigation } from "./room-secondary-navigation";
import { roomQueryKey, tenantRoomsQueryKey } from "./room-queries";
import {
  ROOM_SNOOZE_HOUR_MS,
  clearRoomSnoozes,
  setRoomSnooze,
} from "./room-snooze";

/** Row actions read the Room list cache and the runtime client. */
function NavigationProviders({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={liveRuntime()}>
        {children}
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
}

function render(ui: ReactElement) {
  return renderInDocument(ui, { wrapper: NavigationProviders });
}

function LocationProbe() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

describe("RoomSecondaryNavigation attention", () => {
  it("shows the away recap above the Room rows", () => {
    localStorage.removeItem("away-recap-dismissed.v1:account-a:tenant-a");
    render(
      <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
        <Routes>
          <Route
            element={
              <RoomSecondaryNavigation
                accountId="account-a"
                activeRoomId="room-active"
                onCloseMobile={() => undefined}
                onCreateRoom={() => undefined}
                rooms={[room("room-active", 4, 2), room("room-waiting", 3, 1)]}
                tenant={{
                  created_at: "2026-07-24T09:00:00Z",
                  id: "tenant-a",
                  name: "Northstar",
                }}
              />
            }
            path="/t/:tenantId/rooms/:roomId/chat"
          />
        </Routes>
      </MemoryRouter>,
    );

    const recap = screen.getByRole("region", {
      name: translate(roomList.awayRecapTitle),
    });
    expect(recap).toHaveTextContent(
      translate(roomList.awayRecapStripSummaryWithMentions, {
        mentions: translate(roomList.awayRecapMentions, { count: 1 }),
        messages: translate(roomList.awayRecapNewMessages, { count: 3 }),
      }),
    );
    // Catch up lives inside the single 1-line recap strip instead of stacking
    // a second standalone banner above it.
    expect(
      screen.getAllByRole("link", {
        name: translate(roomList.catchUpChats, { count: 2 }),
      }),
    ).toHaveLength(1);
    expect(
      within(recap).getByRole("link", {
        name: translate(roomList.catchUpChats, { count: 2 }),
      }),
    ).toHaveAttribute("href", "/t/tenant-a/rooms/catch-up");
    const messages = screen
      .getByRole("heading", { name: "Messages" })
      .closest("section")!;
    expect(
      recap.compareDocumentPosition(messages) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(
      within(recap).getByRole("button", {
        name: translate(roomList.dismissRecap),
      }),
    );
    expect(
      screen.queryByRole("region", {
        name: translate(roomList.awayRecapTitle),
      }),
    ).not.toBeInTheDocument();
    // Dismissing the recap leaves one compact standalone Catch up strip available.
    expect(
      screen.getByRole("link", {
        name: translate(roomList.catchUpChats, { count: 2 }),
      }),
    ).toHaveAttribute("href", "/t/tenant-a/rooms/catch-up");
  });

  it("moves Jump anywhere, Who is awake, and Surprise me into the header overflow menu", async () => {
    const onOpenJump = vi.fn();
    render(
      <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
        <Routes>
          <Route
            element={
              <>
                <RoomSecondaryNavigation
                  onCloseMobile={() => undefined}
                  onCreateRoom={() => undefined}
                  onOpenJump={onOpenJump}
                  rooms={[room("room-active", 0, 0)]}
                  tenant={{
                    created_at: "2026-07-24T09:00:00Z",
                    id: "tenant-a",
                    name: "Northstar",
                  }}
                />
                <LocationProbe />
              </>
            }
            path="*"
          />
        </Routes>
      </MemoryRouter>,
    );

    // No permanent 3-column shortcut bar clutters the space above Another Me.
    expect(screen.queryByRole("group", { name: "Room shortcuts" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Room list actions" }));
    const menu = await screen.findByRole("menu", { name: "Room list actions" });
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: /^Jump anywhere/ }),
    );
    expect(onOpenJump).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "Room list actions" }));
    const awakeMenu = await screen.findByRole("menu", {
      name: "Room list actions",
    });
    fireEvent.click(
      within(awakeMenu).getByRole("menuitem", { name: "Who is awake" }),
    );
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-a/awake",
    );

    fireEvent.click(screen.getByRole("button", { name: "Room list actions" }));
    const surpriseMenu = await screen.findByRole("menu", {
      name: "Room list actions",
    });
    fireEvent.click(
      within(surpriseMenu).getByRole("menuitem", { name: "Surprise me" }),
    );
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-a/surprise",
    );
  });

  it("shows newly created Agents and Rooms first after updates and reloads", () => {
    const olderRoom = {
      ...room("older-room", 0, 0),
      updated_at: "2026-07-26T09:00:00Z",
    };
    const newerRoom = {
      ...room("newer-room", 0, 0),
      created_at: "2026-07-25T09:00:00Z",
    };
    const olderAgent = {
      ...deletedDirectRoom(),
      id: "older-agent",
      direct_peer_active: true,
      updated_at: olderRoom.updated_at,
      name: "Older Agent",
      direct_peer: {
        ...deletedDirectRoom().direct_peer!,
        display_name: "Older Agent",
      },
    };
    const newerAgent = {
      ...olderAgent,
      id: "newer-agent",
      name: "Newer Agent",
      created_at: newerRoom.created_at,
      direct_peer: { ...olderAgent.direct_peer, display_name: "Newer Agent" },
    };
    const anotherMe = { ...olderAgent, id: "another-me", name: "Another Me" };
    const initialRooms = [anotherMe, olderAgent, olderRoom];
    const updatedRooms = [...initialRooms, newerAgent, newerRoom];
    const navigation = (rooms: TeamHubRoomListItem[]) => (
      <MemoryRouter>
        <RoomSecondaryNavigation
          anotherMeRoomId="another-me"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={rooms}
          tenant={{
            id: "tenant-a",
            name: "Northstar",
            created_at: olderRoom.created_at,
          }}
        />
      </MemoryRouter>
    );
    const assertOrder = () => {
      const links = screen
        .getAllByRole("link")
        .map((link) => link.getAttribute("href"))
        .filter((href) => href?.startsWith("/t/tenant-a/rooms/"));
      expect(links).toEqual(
        [
          "another-me",
          "newer-room",
          "older-room",
          "newer-agent",
          "older-agent",
        ].map((id) => `/t/tenant-a/rooms/${id}/chat`),
      );
    };
    const view = render(navigation(initialRooms));
    view.rerender(navigation(updatedRooms));
    assertOrder();
    expect(updatedRooms.map((item) => item.id)).toEqual([
      "another-me",
      "older-agent",
      "older-room",
      "newer-agent",
      "newer-room",
    ]);
    view.unmount();
    render(navigation(updatedRooms));
    assertOrder();
  });

  it("puts capture tools and Search in the header row and a plus beside AGENTS and ROOMS", () => {
    const queryClient = new QueryClient();
    const onCreateRoom = vi.fn();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={liveRuntime()}>
          <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
            <Routes>
              <Route
                element={
                  <RoomSecondaryNavigation
                    onCloseMobile={() => undefined}
                    onCreateRoom={onCreateRoom}
                    rooms={[room("room-active", 0, 0)]}
                    tenant={{
                      created_at: "2026-07-24T09:00:00Z",
                      id: "tenant-a",
                      name: "Northstar",
                    }}
                  />
                }
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const quickAccess = screen.getByLabelText("Quick access");
    expect(
      within(quickAccess).getByRole("button", { name: "Pocket Notes" }),
    ).toBeVisible();
    expect(
      within(quickAccess).getByRole("button", { name: "Meetings" }),
    ).toBeDisabled();
    const searchButton = screen.getByRole("button", { name: "Search" });
    expect(searchButton).toBeVisible();
    expect(searchButton).toHaveClass("xs-nav-search", "md:hidden!");
    expect(
      screen.queryByRole("link", { name: /^Catch up/ }),
    ).not.toBeInTheDocument();
    const chats = screen
      .getByRole("button", { name: "Messages" })
      .closest("section")!;
    fireEvent.click(within(chats).getByRole("button", { name: "Create chat" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Create Room" }));
    expect(onCreateRoom).toHaveBeenCalledOnce();
    expect(
      screen.queryByRole("textbox", { name: "Search Rooms" }),
    ).not.toBeInTheDocument();
  });

  it("opens Local Agent setup from Create Agent without navigating away", async () => {
    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={liveRuntime()}>
          <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
            <RoomSecondaryNavigation
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[room("room-active", 0, 0)]}
              tenant={{
                created_at: "2026-07-24T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Create chat" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Create Agent" }));

    expect(
      await screen.findByRole("dialog", { name: "Create local agent" }),
    ).toBeVisible();
    expect(screen.queryByText("/t/tenant-a/agents/new?type=local")).toBeNull();
  });

  it("offers temporary chat beside Agent and Room creation without package import clutter", async () => {
    const queryClient = new QueryClient();
    const onCloseMobile = vi.fn();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={liveRuntime()}>
          <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
            <RoomSecondaryNavigation
              onCloseMobile={onCloseMobile}
              onCreateRoom={() => undefined}
              rooms={[room("room-active", 0, 0)]}
              tenant={{
                created_at: "2026-07-24T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Create chat" }));
    const items = await screen.findAllByRole("menuitem");
    expect(screen.getByRole("menuitem", { name: "New helper" })).toBeVisible();
    expect(
      screen.getByRole("menuitem", { name: "Create Agent" }),
    ).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Create Room" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "New section" })).toBeVisible();
    expect(
      screen.getByRole("menuitem", { name: "Start a temporary chat" }),
    ).toBeVisible();
    expect(items).toHaveLength(5);
    expect(
      items.some((item) => item.textContent?.includes(".linger-agent.zip")),
    ).toBe(false);
  });

  it("uses one compact badge and gives Mentions priority", () => {
    render(
      <TeamHubRuntimeProvider runtime={liveRuntime()}>
        <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
          <Routes>
            <Route
              element={
                <RoomSecondaryNavigation
                  onCloseMobile={() => undefined}
                  onCreateRoom={() => undefined}
                  rooms={[
                    room("room-active", 0, 0),
                    room("room-mentioned", 3, 1),
                  ]}
                  tenant={{
                    created_at: "2026-07-24T09:00:00Z",
                    id: "tenant-a",
                    name: "Northstar",
                  }}
                />
              }
              path="/t/:tenantId/rooms/:roomId/chat"
            />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>,
    );

    expect(screen.getByLabelText("1 unread mention")).toBeVisible();
    expect(
      screen.queryByLabelText("3 unread messages"),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /^Catch up/ })).toHaveAttribute(
      "href",
      "/t/tenant-a/rooms/catch-up",
    );
  });

  it("keeps Resume catch up visible when all unread badges cleared during an unfinished walk", () => {
    window.sessionStorage.clear();
    writeCatchUpWalk("account-jenny", "tenant-a", {
      index: 0,
      rooms: [
        {
          id: "room-active",
          name: "Active",
          preview: "Done",
          unreadMentions: 0,
          unreadMessages: 1,
        },
      ],
    });
    try {
      render(
        <TeamHubRuntimeProvider runtime={liveRuntime()}>
          <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
            <Routes>
              <Route
                element={
                  <RoomSecondaryNavigation
                    accountId="account-jenny"
                    onCloseMobile={() => undefined}
                    onCreateRoom={() => undefined}
                    rooms={[room("room-active", 0, 0)]}
                    tenant={{
                      created_at: "2026-07-24T09:00:00Z",
                      id: "tenant-a",
                      name: "Northstar",
                    }}
                  />
                }
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>,
      );

      const resume = screen.getByRole("link", {
        name: "Resume catch up, 1 chat left",
      });
      expect(resume).toHaveAttribute("href", "/t/tenant-a/rooms/catch-up");
      expect(resume).toHaveTextContent("Resume catch up");
      expect(
        screen.queryByRole("group", { name: "Room filter" }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", {
          name: "Filter & sort: All, Smart default",
        }),
      ).toBeVisible();
    } finally {
      window.sessionStorage.clear();
    }
  });

  it("keeps a Mention visible when the Room has no unread Messages", () => {
    render(
      <TeamHubRuntimeProvider runtime={liveRuntime()}>
        <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
          <Routes>
            <Route
              element={
                <RoomSecondaryNavigation
                  onCloseMobile={() => undefined}
                  onCreateRoom={() => undefined}
                  rooms={[
                    room("room-active", 0, 0),
                    room("room-mentioned", 0, 1),
                  ]}
                  tenant={{
                    created_at: "2026-07-24T09:00:00Z",
                    id: "tenant-a",
                    name: "Northstar",
                  }}
                />
              }
              path="/t/:tenantId/rooms/:roomId/chat"
            />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>,
    );

    expect(screen.getByLabelText("1 unread mention")).toBeVisible();
    expect(screen.queryByLabelText(/unread messages/)).not.toBeInTheDocument();
  });

  it("leaves Thread Rooms out of the Room navigation", () => {
    const anotherMe = {
      ...deletedDirectRoom(),
      direct_peer_active: true,
      name: "Another Me",
    };
    const agentDirect = {
      ...deletedDirectRoom(),
      direct_peer: {
        display_name: "118 Service",
        id: "actor-118",
        kind: "agent" as const,
        tenant_id: "tenant-a",
      },
      direct_peer_active: true,
      id: "room-agent-118",
      name: "118 Service",
    };

    render(
      <TeamHubRuntimeProvider runtime={liveRuntime()}>
        <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-thread/chat"]}>
          <Routes>
            <Route
              element={
                <RoomSecondaryNavigation
                  activeRoomId="room-thread"
                  anotherMeRoomId={anotherMe.id}
                  onCloseMobile={() => undefined}
                  onCreateRoom={() => undefined}
                  rooms={[
                    anotherMe,
                    agentDirect,
                    room("room-active", 0, 0),
                    {
                      ...room("room-thread", 1, 0),
                      kind: "thread",
                      name: "Checklist thread",
                      parent_room_id: "room-active",
                      root_message_id: "message-2",
                    },
                    {
                      ...room("room-direct-thread", 2, 0),
                      kind: "thread",
                      name: "Workflow discussion",
                      parent_room_id: anotherMe.id,
                      root_message_id: "message-workflow-card",
                    },
                    {
                      ...room("room-agent-thread", 3, 0),
                      kind: "thread",
                      name: "118 Service Thread",
                      parent_room_id: agentDirect.id,
                      root_message_id: "message-agent-thread",
                    },
                  ]}
                  tenant={{
                    created_at: "2026-07-24T09:00:00Z",
                    id: "tenant-a",
                    name: "Northstar",
                  }}
                />
              }
              path="/t/:tenantId/rooms/:roomId/chat"
            />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>,
    );

    expect(screen.getByRole("link", { name: "room-active" })).toBeVisible();
    expect(screen.getByRole("link", { name: "118 Service" })).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Checklist thread" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Workflow discussion" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "118 Service Thread" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/unread message/)).not.toBeInTheDocument();
  });

  it("marks a deleted Agent beside its retained Direct Room", () => {
    render(
      <TeamHubRuntimeProvider runtime={liveRuntime()}>
        <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-direct/chat"]}>
          <Routes>
            <Route
              element={
                <RoomSecondaryNavigation
                  onCloseMobile={() => undefined}
                  onCreateRoom={() => undefined}
                  rooms={[deletedDirectRoom()]}
                  tenant={{
                    created_at: "2026-07-24T09:00:00Z",
                    id: "tenant-a",
                    name: "Northstar",
                  }}
                />
              }
              path="/t/:tenantId/rooms/:roomId/chat"
            />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>,
    );

    expect(screen.getByRole("link", { name: "Codex, Deleted" })).toBeVisible();
  });

  it("lists parent Rooms but keeps thread Rooms out of the sidebar", () => {
    render(
      <TeamHubRuntimeProvider runtime={liveRuntime()}>
        <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
          <Routes>
            <Route
              element={
                <RoomSecondaryNavigation
                  activeRoomId="room-active"
                  onCloseMobile={() => undefined}
                  onCreateRoom={() => undefined}
                  rooms={[
                    room("room-active", 0, 0),
                    room("room-other", 0, 0),
                    {
                      ...room("room-thread", 0, 0),
                      kind: "thread",
                      name: "Release discussion",
                      parent_room_id: "room-active",
                      root_message_id: "message-1",
                    },
                  ]}
                  tenant={{
                    created_at: "2026-07-24T09:00:00Z",
                    id: "tenant-a",
                    name: "Northstar",
                  }}
                />
              }
              path="/t/:tenantId/rooms/:roomId/chat"
            />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>,
    );

    expect(screen.getByRole("link", { name: "room-active" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("link", { name: "room-other" })).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Release discussion" }),
    ).not.toBeInTheDocument();
  });
});

function deletedDirectRoom(): TeamHubRoomListItem {
  return {
    ...room("room-direct", 0, 0),
    direct_peer: {
      display_name: "Codex",
      id: "actor-codex",
      kind: "agent",
      tenant_id: "tenant-a",
    },
    direct_peer_active: false,
    kind: "direct",
    name: "Codex",
  };
}

function room(
  id: string,
  unreadMessageCount: number,
  unreadMentionCount: number,
): TeamHubRoomListItem {
  return {
    created_at: "2026-07-24T09:00:00Z",
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-a",
    },
    id,
    kind: "room",
    latest_room_seq: 4,
    name: id,
    read_through_room_seq: unreadMessageCount ? 1 : 4,
    tenant_id: "tenant-a",
    unread_mention_count: unreadMentionCount,
    unread_message_count: unreadMessageCount,
    updated_at: "2026-07-24T10:00:00Z",
  };
}

describe("sidebar room face", () => {
  it("leads with whoever spoke last", () => {
    const current = room("room-faces", 0, 0);
    current.member_preview = [
      {
        display_name: "Jenny",
        id: "actor-jenny",
        kind: "human",
        tenant_id: "tenant-a",
      },
      {
        display_name: "Codex",
        id: "actor-codex",
        kind: "agent",
        tenant_id: "tenant-a",
      },
    ];
    current.latest_message = {
      author: current.member_preview[1]!,
      created_at: "2026-07-24T10:00:00Z",
      id: "message-1",
      raw_message: "On it.",
      room_seq: 2,
    };
    render(
      <MemoryRouter>
        <RoomSecondaryNavigation
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[current]}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </MemoryRouter>,
    );
    const lead = screen
      .getByRole("link", { name: "room-faces" })
      .querySelector(".room-avatar-tile [aria-label]");
    expect(lead).toHaveAttribute("aria-label", "Codex avatar");
  });
});

function liveRuntime(): TeamHubRuntime {
  return {
    client: {} as TeamHubRuntime["client"],
    runStatuses: {} as TeamHubRuntime["runStatuses"],
    events: {} as TeamHubRuntime["events"],
  };
}

describe("Room navigation working indicator", () => {
  it("shows activity only for its Room, keeps 1 quiet signal at rest, and reveals unread on completion", () => {
    const group = room("room-working", 2, 1);
    const direct = { ...deletedDirectRoom(), direct_peer_active: true };
    const renderNavigation = (runningRoomIds: readonly string[]) => (
      <MemoryRouter>
        <RoomSecondaryNavigation
          activeRoomId={group.id}
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[group, direct, room("room-idle", 0, 0)]}
          runningRoomIds={runningRoomIds}
          tenant={{
            id: "tenant-a",
            name: "Northstar",
            created_at: "2026-07-24T09:00:00Z",
          }}
        />
      </MemoryRouter>
    );
    const { rerender } = render(renderNavigation([group.id, direct.id]));
    for (const name of [group.name, "Codex"]) {
      expect(
        within(screen.getByRole("link", { name })).getByRole("status", {
          name: "Thinking\u2026",
        }),
      ).toBeVisible();
    }
    expect(
      within(screen.getByRole("link", { name: "room-idle" })).queryByRole(
        "status",
        { name: "Thinking\u2026" },
      ),
    ).not.toBeInTheDocument();
    // Idle rows reserve no empty status slot or wrapper.
    expect(
      screen
        .getByRole("link", { name: "room-idle" })
        .querySelector(".row-reveal-hide"),
    ).toBeNull();
    // Running outranks unread so the row never stacks spinner + mention pill.
    expect(screen.queryByLabelText("1 unread mention")).toBeNull();
    rerender(renderNavigation([direct.id]));
    expect(
      within(screen.getByRole("link", { name: group.name })).queryByRole(
        "status",
        { name: "Thinking\u2026" },
      ),
    ).not.toBeInTheDocument();
    // Once finished running, the unread mention pill takes the single signal slot.
    expect(screen.getByLabelText("1 unread mention")).toBeVisible();
    expect(
      screen.getByRole("link", { name: group.name }).querySelector(".size-4"),
    ).toBeNull();
    expect(
      screen.getByRole("status", { name: "Thinking\u2026" }),
    ).toBeVisible();
    rerender(renderNavigation([]));
    expect(
      screen.queryByRole("status", { name: "Thinking\u2026" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("region", { name: "Working now" }),
    ).not.toBeInTheDocument();
  });

  it("renders a single-line trigger bar for active runs and opens Action Center to the running tab without an inline panel", () => {
    const asked = room("room-codex", 0, 0);
    asked.direct_peer = {
      display_name: "Codex",
      id: "actor-codex",
      kind: "agent",
      tenant_id: "tenant-a",
    };
    asked.kind = "direct";
    asked.latest_message = {
      author: {
        display_name: "Jenny",
        id: "actor-jenny",
        kind: "human",
        tenant_id: "tenant-a",
      },
      created_at: "2026-07-24T10:00:00Z",
      id: "message-1",
      raw_message: "Ship the brief",
      room_seq: 2,
    };
    const onOpenActionCenter = vi.fn();
    render(
      <MemoryRouter>
        <RoomSecondaryNavigation
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          onOpenActionCenter={onOpenActionCenter}
          rooms={[asked]}
          runningRoomIds={[asked.id]}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </MemoryRouter>,
    );
    const strip = screen.getByRole("region", { name: "Working now" });
    const trigger = within(strip).getByTestId("live-pulse-trigger");
    expect(trigger).toHaveAttribute("data-tone", "running");
    expect(trigger).toHaveTextContent("1 running");
    expect(strip).not.toHaveTextContent("Ship the brief");

    fireEvent.click(trigger);
    expect(onOpenActionCenter).toHaveBeenCalledWith("running");
    expect(screen.queryByTestId("live-task-pulse-panel")).toBeNull();
  });

  it("keeps the reply in a dismissible single-line transient notice when a run you started finishes in another room", async () => {
    const asked = room("room-codex", 0, 0);
    asked.latest_message = {
      author: {
        display_name: "Jenny",
        id: "actor-jenny",
        kind: "human",
        tenant_id: "tenant-a",
      },
      created_at: "2026-07-24T10:00:00Z",
      id: "message-1",
      raw_message: "Ship the brief",
      room_seq: 2,
    };
    asked.name = "Codex";
    const replied = {
      ...asked,
      latest_message: {
        author: {
          display_name: "Codex",
          id: "actor-codex",
          kind: "agent" as const,
          tenant_id: "tenant-a",
        },
        created_at: "2026-07-24T10:05:00Z",
        id: "message-2",
        raw_message: "The brief is shipped.",
        room_seq: 3,
      },
    };
    const navigation = (
      current: TeamHubRoomListItem,
      runningRoomIds: readonly string[],
      activeRoomId = "room-here",
    ) => (
      <MemoryRouter>
        <RoomSecondaryNavigation
          activeRoomId={activeRoomId}
          actorId="actor-jenny"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[current]}
          runningRoomIds={runningRoomIds}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </MemoryRouter>
    );
    const view = render(navigation(asked, [asked.id]));
    expect(
      await screen.findByRole("region", { name: "Working now" }),
    ).toHaveTextContent("1 running");
    view.rerender(navigation(replied, []));
    const reply = await screen.findByRole("link", {
      name: "Codex, The brief is shipped.",
    });
    expect(reply).toHaveAttribute("href", "/t/tenant-a/rooms/room-codex/chat");
    expect(screen.queryByTestId("live-pulse-trigger")).not.toBeInTheDocument();
    view.rerender(navigation(replied, [], "room-codex"));
    await waitFor(() =>
      expect(
        screen.queryByRole("link", { name: "Codex, The brief is shipped." }),
      ).not.toBeInTheDocument(),
    );
  });

  it("prioritizes failed over unread and shows working once a retry clears the failure", () => {
    const group = room("room-failed", 1, 0);
    const renderNavigation = (
      runningRoomIds: readonly string[],
      failedRoomIds: readonly string[] = [],
    ) => (
      <MemoryRouter>
        <RoomSecondaryNavigation
          activeRoomId={group.id}
          failedRoomIds={failedRoomIds}
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[group, room("room-idle", 0, 0)]}
          runningRoomIds={runningRoomIds}
          tenant={{
            id: "tenant-a",
            name: "Northstar",
            created_at: "2026-07-24T09:00:00Z",
          }}
        />
      </MemoryRouter>
    );
    const { rerender } = render(renderNavigation([], [group.id]));
    expect(
      within(screen.getByRole("link", { name: group.name })).getByRole("img", {
        name: "Last run failed",
      }),
    ).toBeVisible();
    expect(screen.queryByLabelText("1 unread message")).toBeNull();
    expect(
      within(screen.getByRole("link", { name: "room-idle" })).queryByRole(
        "img",
        { name: "Last run failed" },
      ),
    ).not.toBeInTheDocument();
    // Deterministic 1-signal priority: failed > running > unread.
    rerender(renderNavigation([group.id], [group.id]));
    expect(
      within(screen.getByRole("link", { name: group.name })).getByRole("img", {
        name: "Last run failed",
      }),
    ).toBeVisible();
    expect(
      screen.queryByRole("status", { name: "Thinking\u2026" }),
    ).not.toBeInTheDocument();
    // Once a retry clears the failure state, running takes the single signal slot.
    rerender(renderNavigation([group.id], []));
    expect(
      within(screen.getByRole("link", { name: group.name })).getByRole(
        "status",
        {
          name: "Thinking\u2026",
        },
      ),
    ).toBeVisible();
    expect(
      screen.queryByRole("img", { name: "Last run failed" }),
    ).not.toBeInTheDocument();
  });

  it("renders dynamic shell and python activity loading rings for running sidebar rows", () => {
    const thinkRoom = room("room-think", 0, 0);
    const shellRoom = room("room-shell", 0, 0);
    const pythonRoom = room("room-python", 0, 0);
    render(
      <MemoryRouter>
        <RoomSecondaryNavigation
          activeRoomId={thinkRoom.id}
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[thinkRoom, shellRoom, pythonRoom]}
          runningRoomActivities={{
            [shellRoom.id]: "shell",
            [pythonRoom.id]: "python",
          }}
          runningRoomIds={[thinkRoom.id, shellRoom.id, pythonRoom.id]}
          tenant={{
            id: "tenant-a",
            name: "Northstar",
            created_at: "2026-07-24T09:00:00Z",
          }}
        />
      </MemoryRouter>,
    );
    expect(
      screen.getByTestId(`room-activity-ring-${thinkRoom.id}`),
    ).toHaveAttribute("data-activity-ring-state", "thinking");
    expect(
      screen.getByTestId(`room-activity-ring-${shellRoom.id}`),
    ).toHaveAttribute("data-activity-ring-state", "shell");
    expect(
      screen.getByTestId(`room-activity-ring-${shellRoom.id}`),
    ).toHaveAttribute("aria-label", "Running command");
    expect(
      screen.getByTestId(`room-activity-ring-${pythonRoom.id}`),
    ).toHaveAttribute("data-activity-ring-state", "python");
    expect(
      screen.getByTestId(`room-activity-ring-${pythonRoom.id}`),
    ).toHaveAttribute("aria-label", "Running Python script");
  });
});

describe("Another Me card", () => {
  it.each([
    ["FFFFFF", "var(--app-ink)", "0.82"],
    ["8DA488", "var(--app-ink)", "1"],
    ["010101", "var(--app-surface)", "0.82"],
    ["777777", "var(--app-surface)", "1"],
    ["6E3CED", "var(--app-surface)", "1"],
  ])("keeps text readable on avatar background %s", (color, text, opacity) => {
    const record = vi
      .spyOn(avatarImages, "useAgentAvatarRecord")
      .mockReturnValue({ avatarKey: `figure:beat_03:${color}` });
    try {
      const anotherMe = { ...deletedDirectRoom(), direct_peer_active: true };
      render(
        <MemoryRouter>
          <RoomSecondaryNavigation
            activeRoomId={anotherMe.id}
            anotherMeRoomId={anotherMe.id}
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={[anotherMe]}
            tenant={{
              id: "tenant-a",
              name: "Northstar",
              created_at: anotherMe.created_at,
            }}
          />
        </MemoryRouter>,
      );
      const card = screen.getByRole("link", {
        name: "Codex chat",
      }).parentElement!;
      expect(card.style.getPropertyValue("--am-brand")).toBe(`#${color}`);
      expect(card.style.getPropertyValue("--am-text")).toBe(text);
      expect(card.style.getPropertyValue("--am-sub-opacity")).toBe(opacity);
    } finally {
      record.mockRestore();
    }
  });

  it("omits inline --am-text overrides in Town Dark so dark CSS ink stays readable", () => {
    const record = vi
      .spyOn(avatarImages, "useAgentAvatarRecord")
      .mockReturnValue({ avatarKey: "figure:beat_03:6E3CED" });
    setThemePreference("dark");
    try {
      const anotherMe = { ...deletedDirectRoom(), direct_peer_active: true };
      render(
        <MemoryRouter>
          <RoomSecondaryNavigation
            activeRoomId={anotherMe.id}
            anotherMeRoomId={anotherMe.id}
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={[anotherMe]}
            tenant={{
              id: "tenant-a",
              name: "Northstar",
              created_at: anotherMe.created_at,
            }}
          />
        </MemoryRouter>,
      );
      const card = screen.getByRole("link", {
        name: "Codex chat",
      }).parentElement!;
      expect(card.style.getPropertyValue("--am-brand")).toBe("#6E3CED");
      expect(card.style.getPropertyValue("--am-text")).toBe("");
      expect(card.style.getPropertyValue("--am-sub-opacity")).toBe("");

      act(() => {
        setThemePreference("light");
      });
      expect(card.style.getPropertyValue("--am-text")).toBe(
        "var(--app-surface)",
      );
      expect(card.style.getPropertyValue("--am-sub-opacity")).toBe("1");
    } finally {
      localStorage.removeItem("linger.theme");
      resetThemeForTest();
      record.mockRestore();
    }
  });

  it("fills the current card with the Agent's colour and keeps the working and failed icons", () => {
    const anotherMe = {
      ...deletedDirectRoom(),
      direct_peer: {
        display_name: "Jenny's Delegate",
        id: "actor-another-me",
        kind: "agent" as const,
        tenant_id: "tenant-a",
      },
      direct_peer_active: true,
      id: "room-another-me",
      name: "Jenny's Delegate",
    };
    const renderCard = (state: {
      running?: string[];
      failed?: string[];
      active?: boolean;
    }) => (
      <MemoryRouter>
        <RoomSecondaryNavigation
          activeRoomId={state.active ? anotherMe.id : "room-other"}
          anotherMeRoomId={anotherMe.id}
          failedRoomIds={state.failed ?? []}
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[anotherMe, room("room-other", 0, 0)]}
          runningRoomIds={state.running ?? []}
          tenant={{
            id: "tenant-a",
            name: "Northstar",
            created_at: "2026-07-24T09:00:00Z",
          }}
        />
      </MemoryRouter>
    );
    const card = () =>
      screen.getByRole("link", { name: "Jenny's Delegate chat" });

    const { rerender } = render(renderCard({ running: [anotherMe.id] }));
    expect(card().parentElement).not.toHaveAttribute("data-active");
    // The card glows and fills with the Agent's avatar background colour.
    expect(card().parentElement!.style.getPropertyValue("--am-brand")).toMatch(
      /^#[0-9A-F]{6}$/,
    );
    expect(
      within(card()).getByRole("status", { name: "Thinking\u2026" }),
    ).toBeVisible();

    rerender(renderCard({ active: true, failed: [anotherMe.id] }));
    expect(card().parentElement).toHaveAttribute("data-active", "true");
    // Opening Another Me keeps its own Agent character portrait on the enlarged card.
    expect(card().querySelector(".agent-avatar-tile img")).not.toBeNull();
    expect(
      within(card()).getByRole("img", { name: "Last run failed" }),
    ).toBeVisible();
  });

  it("keeps the unified running count consistent even when viewing the active Room", () => {
    const anotherMe = {
      ...deletedDirectRoom(),
      direct_peer: {
        display_name: "Linger",
        id: "actor-another-me",
        kind: "agent" as const,
        tenant_id: "tenant-a",
      },
      direct_peer_active: true,
      id: "room-another-me",
      name: "Linger",
    };
    const other = room("room-other", 0, 0);
    render(
      <MemoryRouter>
        <RoomSecondaryNavigation
          activeRoomId={anotherMe.id}
          anotherMeRoomId={anotherMe.id}
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[anotherMe, other]}
          runningRoomIds={[anotherMe.id]}
          tenant={{
            id: "tenant-a",
            name: "Northstar",
            created_at: "2026-07-24T09:00:00Z",
          }}
        />
      </MemoryRouter>,
    );
    const trigger = screen.getByTestId("live-pulse-trigger");
    expect(trigger).toHaveTextContent("1 running");
  });

  it("shows how long the Agent has been working", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-14T10:00:00Z"));
    try {
      const anotherMe = {
        ...deletedDirectRoom(),
        direct_peer: {
          display_name: "Jenny's Delegate",
          id: "actor-another-me",
          kind: "agent" as const,
          tenant_id: "tenant-a",
        },
        direct_peer_active: true,
        id: "room-another-me",
        name: "Jenny's Delegate",
      };
      render(
        <MemoryRouter>
          <RoomSecondaryNavigation
            activeRoomId="room-other"
            anotherMeRoomId={anotherMe.id}
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={[anotherMe]}
            runningRoomIds={[anotherMe.id]}
            tenant={{
              id: "tenant-a",
              name: "Northstar",
              created_at: "2026-07-24T09:00:00Z",
            }}
          />
        </MemoryRouter>,
      );
      expect(
        screen.getByRole("status", { name: "Thinking\u2026" }),
      ).toBeVisible();
      act(() => {
        vi.advanceTimersByTime(2 * 60_000);
      });
      expect(
        screen.getByRole("status", { name: "Agent working for 2 minutes" }),
      ).toBeVisible();
      expect(screen.getByText("2m")).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Another Me before its Computer connects", () => {
  function renderWithAnotherMe(
    anotherMe: TeamHubAnotherMe,
    rooms: TeamHubRoomListItem[] = [],
    accountId?: string,
  ) {
    renderInDocument(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={liveRuntime()}>
          <MemoryRouter>
            <RoomSecondaryNavigation
              accountId={accountId}
              anotherMeRoomId={anotherMe.room_id}
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={rooms}
              tenant={{
                id: "tenant-a",
                name: "Northstar",
                created_at: "2026-07-24T09:00:00Z",
              }}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
  }

  it("shows no Another Me until it exists", () => {
    renderWithAnotherMe({});
    expect(document.querySelector(".another-me-card")).toBeNull();
    expect(screen.queryByRole("link", { name: /chat$/i })).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows the Another Me card once it exists", () => {
    const anotherMe = { ...deletedDirectRoom(), direct_peer_active: true };
    renderWithAnotherMe(
      { agent_actor_id: anotherMe.direct_peer!.id, room_id: anotherMe.id },
      [anotherMe],
    );
    expect(screen.getByRole("link", { name: "Codex chat" })).toBeVisible();
  });

  it("shows a quiet hold on the Another Me card and in the toolbar", () => {
    const until = morningQuietUntil(new Date());
    const label = quietLabel(until, new Date());
    writeQuietUntil("account-jenny", until);
    const anotherMe = { ...deletedDirectRoom(), direct_peer_active: true };
    renderWithAnotherMe(
      { agent_actor_id: anotherMe.direct_peer!.id, room_id: anotherMe.id },
      [anotherMe],
      "account-jenny",
    );
    expect(screen.getByRole("link", { name: "Codex chat" })).toHaveTextContent(
      label,
    );
    expect(screen.getByRole("button", { name: label })).toBeVisible();
    localStorage.clear();
  });

  it("links a recent shadow difference to My Rules", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/proactive-rules",
      () => ({
        clues: [],
        divergences: [
          {
            created_at: new Date().toISOString(),
            guideline_version: 1,
            id: "psd_0000000000000000000000000000000a",
            matter: "AWS invoice",
            rule_id: "pr_0000000000000000000000000000000a",
            shadow_action: "track" as const,
            taken_action: "notify" as const,
          },
        ],
        mandates: [],
        rules: [],
        version: 1,
      }),
    );
    const anotherMe = { ...deletedDirectRoom(), direct_peer_active: true };
    renderInDocument(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RoomSecondaryNavigation
              anotherMeRoomId={anotherMe.id}
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[anotherMe]}
              tenant={{
                id: "tenant-a",
                name: "Northstar",
                created_at: "2026-07-24T09:00:00Z",
              }}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const link = await screen.findByRole("link", { name: /AWS invoice/ });
    expect(link).toHaveAttribute("href", "/t/tenant-a/settings/my-rules");
    expect(link).toHaveTextContent("would follow up later");
    expect(link).toHaveTextContent("chose to tell now");
    // Shadow rule preview lives in the compact sidebar footer outside .another-me-card.
    expect(link.closest(".another-me-card")).toBeNull();
    expect(screen.getByTestId("another-me-shadow-footer")).toContainElement(
      link,
    );
    // Card remains physically stationary without 3D tilt CSS custom properties.
    const cardEl = document.querySelector<HTMLElement>(".another-me-card")!;
    fireEvent.pointerMove(cardEl, { clientX: 80, clientY: 30 });
    expect(cardEl.style.getPropertyValue("--am-tilt-x")).toBe("");
    expect(cardEl.style.getPropertyValue("--am-tilt-y")).toBe("");
  });
});

/** Renders the list against a test TeamHub that answers the pin write. */
function renderPinnedNavigation(
  rooms: TeamHubRoomListItem[],
  // Identity and Agent reads fail unless a test routes them, which leaves
  // Agent deletion unavailable.
  server = new TeamHubTestServer().allowUnhandledRoutes(),
  optionsOrAnotherMeRoomId:
    | string
    | {
        accountId?: string;
        anotherMeRoomId?: string;
        failedRoomsByRoomId?: ReadonlyMap<string, TenantFailedRoomRun>;
        pinUpdate?: (roomId: string, pinned: boolean) => unknown;
        runningTasks?: readonly TenantRunningTask[];
      } = {},
) {
  const options =
    typeof optionsOrAnotherMeRoomId === "string"
      ? { anotherMeRoomId: optionsOrAnotherMeRoomId }
      : optionsOrAnotherMeRoomId;
  const updateRoomPin = vi.fn(
    options.pinUpdate ??
      ((roomId: string, pinned: boolean) =>
        pinned
          ? { room_id: roomId, pinned_at: "2026-07-25T00:00:00Z" }
          : { room_id: roomId }),
  );
  server.on("PUT", "/v0/rooms/{roomId}/pin", ({ body, params }) =>
    updateRoomPin(params.roomId!, (body as { pinned: boolean }).pinned),
  );
  const runtime = {
    ...liveRuntime(),
    client: createHttpTeamHubClient({
      fetchRequest: server.fetch,
      onAuthenticationRequired: () => undefined,
    }),
  };
  renderInDocument(
    <QueryClientProvider client={new QueryClient()}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <RoomSecondaryNavigation
            accountId={options.accountId}
            anotherMeRoomId={options.anotherMeRoomId}
            failedRoomsByRoomId={options.failedRoomsByRoomId}
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={rooms}
            runningTasks={options.runningTasks}
            tenant={{
              id: "tenant-a",
              name: "Northstar",
              created_at: "2026-07-24T09:00:00Z",
            }}
          />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return updateRoomPin;
}

describe("Room navigation pins", () => {
  it("leads each section with pinned chats, the most recently pinned first", () => {
    const agent = {
      ...deletedDirectRoom(),
      direct_peer_active: true,
      pinned_at: "2026-07-01T00:00:00Z",
    };
    const otherAgent = {
      ...agent,
      direct_peer: { ...agent.direct_peer!, display_name: "Claude" },
      id: "room-claude",
      name: "Claude",
      pinned_at: undefined,
    };
    renderPinnedNavigation([
      room("room-plain", 0, 0),
      { ...room("room-older-pin", 0, 0), pinned_at: "2026-07-01T00:00:00Z" },
      { ...room("room-newer-pin", 0, 0), pinned_at: "2026-07-02T00:00:00Z" },
      otherAgent,
      agent,
    ]);

    const chats = screen
      .getByRole("heading", { name: "Messages" })
      .closest("section")!;
    const links = within(chats)
      .getAllByRole("link")
      .map((link) => link.getAttribute("aria-label"));
    expect(links.slice(0, 3)).toEqual([
      "room-newer-pin",
      "room-older-pin",
      "Codex",
    ]);
    expect(links).toEqual(expect.arrayContaining(["room-plain", "Claude"]));
    expect(
      within(screen.getByRole("link", { name: "room-newer-pin" })).getByRole(
        "img",
        { name: "Pinned" },
      ),
    ).toBeInTheDocument();
  });

  it("unifies Room and Agent rows behind a single More menu with Pin, Rename, and Delete", async () => {
    const agent = { ...deletedDirectRoom(), direct_peer_active: true };
    const updateRoomPin = renderPinnedNavigation([
      room("room-plain", 0, 0),
      agent,
    ]);

    // No duplicate standalone pin buttons remain on either Room or Agent rows.
    expect(screen.queryByRole("button", { name: "Pin room-plain" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Pin Codex" })).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "More actions for room-plain" }),
    );
    const roomMenu = await screen.findByRole("menu", {
      name: "More actions for room-plain",
    });
    expect(
      within(roomMenu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual([
      translate(roomListMessages.pin),
      translate(roomSurfaceMessages.copyRoomLink),
      translate(roomListMessages.notificationsAndDnd),
      translate(roomListMessages.renameAndOrganize),
      translate(roomSurfaceMessages.deleteThisRoom),
    ]);
    expect(
      within(roomMenu).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.deleteThisRoom),
      }),
    ).toBeDisabled();
    fireEvent.click(
      within(roomMenu).getByRole("menuitem", {
        name: translate(roomListMessages.renameAndOrganize),
      }),
    );
    const roomOrgSubmenu = await screen.findByRole("menu", {
      name: translate(roomListMessages.renameAndOrganize),
    });
    expect(
      within(roomOrgSubmenu).getByRole("menuitem", { name: "Rename" }),
    ).toBeDisabled();
    fireEvent.click(within(roomMenu).getByRole("menuitem", { name: "Pin" }));
    await waitFor(() =>
      expect(updateRoomPin).toHaveBeenCalledWith("room-plain", true),
    );

    // Right-clicking an Agent row opens the exact same menu (hiding unavailable sponsor-only delete/rename).
    fireEvent.contextMenu(screen.getByRole("link", { name: "Codex" }), {
      clientX: 120,
      clientY: 180,
    });
    const menu = await screen.findByRole("menu", {
      name: translate(roomListMessages.moreActions, { name: "Codex" }),
    });
    expect(
      within(menu).getByRole("menuitem", {
        name: translate(roomListMessages.pin),
      }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.copyRoomLink),
      }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", {
        name: translate(roomListMessages.organizePosition),
      }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.viewAssistantProfile),
      }),
    ).toBeVisible();
    // Non-sponsors do not see misleading edit/delete placeholders.
    expect(
      within(menu).queryByRole("menuitem", {
        name: translate(roomSurfaceMessages.deleteThisAssistant),
      }),
    ).toBeNull();
    fireEvent.click(
      within(menu).getByRole("menuitem", {
        name: translate(roomListMessages.pin),
      }),
    );
    await waitFor(() =>
      expect(updateRoomPin).toHaveBeenCalledWith(agent.id, true),
    );
  });

  it("supports Finder-style inline Room rename with IME guard, Escape cancel, and name-conflict feedback", async () => {
    const jenny = {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: "tenant-a",
    };
    const ownedRoom: TeamHubRoomListItem = {
      ...room("room-plain", 0, 0),
      created_by: jenny,
      name: "Design Ops",
    };
    const patchRoom = vi.fn(({ body }: { body: unknown }) => {
      const nextName = (body as { name: string }).name;
      if (nextName === "Taken Name") {
        return new Response(
          JSON.stringify({
            error: { code: "ROOM_NAME_TAKEN", message: "Duplicate name" },
          }),
          {
            headers: { "content-type": "application/json" },
            status: 409,
          },
        );
      }
      return { ...ownedRoom, name: nextName };
    });
    const server = new TeamHubTestServer()
      .on("GET", "/v0/me", () => ({ actors: [jenny] }))
      .on("GET", "/v0/rooms/{roomId}/members", () => ({
        items: [{ actor: jenny, role: "owner" }],
        page: { has_more: false },
      }))
      .on("PATCH", "/v0/rooms/{roomId}", ({ body }) => patchRoom({ body }))
      .allowUnhandledRoutes();
    renderPinnedNavigation([ownedRoom], server);

    fireEvent.click(
      screen.getByRole("button", { name: "More actions for Design Ops" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: translate(roomListMessages.renameAndOrganize),
      }),
    );
    const renameItem = await screen.findByRole("menuitem", { name: "Rename" });
    await waitFor(() => expect(renameItem).toBeEnabled());
    fireEvent.click(renameItem);

    const input = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Rename Design Ops",
    });
    expect(input.closest("[data-renaming='true']")).toHaveClass(
      "workspace-nav-row",
      "room-nav-row-renaming",
    );
    expect(input).toHaveFocus();
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("Design Ops".length);
    expect(screen.getByText("\u21b5 Save \u00b7 Esc Cancel")).toBeVisible();

    // IME Enter while composing must not submit prematurely.
    fireEvent.change(input, { target: { value: "Product Studio" } });
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(patchRoom).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input);

    // Escape cancels and restores the link without calling PATCH.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(patchRoom).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "Design Ops" })).toBeVisible();

    // Conflict surfaces inline alert in line 2, and blurring the same failed value exits cleanly.
    fireEvent.contextMenu(screen.getByRole("link", { name: "Design Ops" }));
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: translate(roomListMessages.renameAndOrganize),
      }),
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const retryInput = screen.getByRole("textbox", {
      name: "Rename Design Ops",
    });
    fireEvent.change(retryInput, { target: { value: "Taken Name" } });
    fireEvent.keyDown(retryInput, { key: "Enter" });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "You already have a Room with this name",
    );
    expect(patchRoom).toHaveBeenCalledTimes(1);
    fireEvent.blur(retryInput);
    expect(patchRoom).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("link", { name: "Design Ops" })).toBeVisible();

    // Valid name submits on Enter and closes rename mode.
    fireEvent.contextMenu(screen.getByRole("link", { name: "Design Ops" }));
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: translate(roomListMessages.renameAndOrganize),
      }),
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const finalInput = screen.getByRole("textbox", {
      name: "Rename Design Ops",
    });
    fireEvent.change(finalInput, { target: { value: "  Product Studio  " } });
    fireEvent.keyDown(finalInput, { key: "Enter" });
    await waitFor(() =>
      expect(patchRoom).toHaveBeenLastCalledWith({
        body: { name: "Product Studio" },
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "Rename Design Ops" }),
      ).toBeNull(),
    );
  });

  it("renames a localized Starter Agent from its localized display name using expected_configuration_revision", async () => {
    const room = deletedDirectRoom();
    const name = "Code Reviewer";
    const agent = {
      ...room,
      name,
      direct_peer: { ...room.direct_peer!, display_name: name },
      direct_peer_active: true,
    };
    const jenny = {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: "tenant-a",
    };
    const patchAgent = vi.fn(({ body }: { body: unknown }) => ({
      actor: {
        ...agent.direct_peer,
        display_name: (body as { name: string }).name,
      },
      agent_type: "general",
      configuration_revision: 8,
      created_by: jenny,
      status: "active",
    }));
    const server = new TeamHubTestServer()
      .on("GET", "/v0/me", () => ({ actors: [jenny] }))
      .on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
        items: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/side-chats", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [
          {
            actor: agent.direct_peer,
            agent_type: "general",
            configuration_revision: 7,
            created_by: jenny,
            status: "active",
          },
        ],
        page: { has_more: false },
      }))
      .on("PATCH", "/v0/tenants/{tenantId}/agents/{agentId}", ({ body }) =>
        patchAgent({ body }),
      )
      .allowUnhandledRoutes();
    renderPinnedNavigation([agent], server);
    expect(screen.getByRole("link", { name })).toBeVisible();
    await act(() => setLanguage("zh-CN"));
    const displayName = zhCN.starterAgent.reviewName;
    expect(screen.getByRole("link", { name: displayName })).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: displayName }),
      }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: translate(roomListMessages.organizePosition),
      }),
    );
    const rename = await screen.findByRole("menuitem", {
      name: translate(roomListMessages.rename),
    });
    await waitFor(() => expect(rename).toBeEnabled());
    fireEvent.click(rename);

    const input = screen.getByRole("textbox", {
      name: translate(roomListMessages.renameChat, { name: displayName }),
    });
    expect(input).toHaveValue(displayName);
    expect(patchAgent).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "Architect" } });
    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.saveRename),
      }),
    );
    await waitFor(() =>
      expect(patchAgent).toHaveBeenCalledWith({
        body: { expected_configuration_revision: 7, name: "Architect" },
      }),
    );
  });

  it("localizes default New Agent names and built-in opening previews in the sidebar", async () => {
    const base = deletedDirectRoom();
    const blankPeer = {
      ...base.direct_peer!,
      id: "actor-new-agent",
      display_name: "New Agent",
    };
    const blankRoom: TeamHubRoomListItem = {
      ...base,
      id: "room-new-agent",
      name: "New Agent",
      direct_peer: blankPeer,
      direct_peer_active: true,
      latest_room_seq: 2,
      latest_message: {
        id: "msg-opening-card",
        room_seq: 2,
        author: blankPeer,
        raw_message: agentOpeningMessages.title.source,
        created_at: "2026-08-20T09:00:00Z",
      },
    };
    const laterPeer = {
      ...base.direct_peer!,
      id: "actor-later",
      display_name: "Custom Agent",
    };
    const laterRoom: TeamHubRoomListItem = {
      ...base,
      id: "room-later",
      name: "Custom Agent",
      direct_peer: laterPeer,
      direct_peer_active: true,
      latest_room_seq: 5,
      latest_message: {
        id: "msg-later",
        room_seq: 5,
        author: laterPeer,
        raw_message: agentOpeningMessages.title.source,
        created_at: "2026-08-20T09:01:00Z",
      },
    };
    const anotherMePeer = {
      ...base.direct_peer!,
      id: "actor-another-me",
      display_name: "Linger",
    };
    const anotherMeRoom: TeamHubRoomListItem = {
      ...base,
      id: "room-another-me",
      name: "Linger",
      direct_peer: anotherMePeer,
      direct_peer_active: true,
      latest_room_seq: 2,
      latest_message: {
        id: "msg-setup-apps",
        room_seq: 2,
        author: anotherMePeer,
        raw_message: cardPromptsMessages.profileSetupApps.source,
        created_at: "2026-08-20T09:02:00Z",
      },
    };
    const server = new TeamHubTestServer().allowUnhandledRoutes();
    renderPinnedNavigation(
      [anotherMeRoom, blankRoom, laterRoom],
      server,
      anotherMeRoom.id,
    );
    expect(screen.getByRole("link", { name: "New Agent" })).toBeVisible();
    await act(() => setLanguage("zh-CN"));

    expect(
      screen.getByRole("link", { name: zhCN.starterAgent.newAgentName }),
    ).toBeVisible();
    expect(screen.getByText(zhCN.agentOpening.title)).toBeVisible();
    expect(screen.getByText(zhCN.cardPrompts.profileSetupApps)).toBeVisible();
    // A later message with the same text is not treated as an opening card.
    expect(screen.getByText(agentOpeningMessages.title.source)).toBeVisible();

    const sourcesAnotherMe: TeamHubRoomListItem = {
      ...anotherMeRoom,
      id: "room-another-me-sources",
      latest_room_seq: 5,
      latest_message: {
        id: "msg-setup-sources",
        room_seq: 5,
        author: anotherMePeer,
        raw_message: cardPromptsMessages.profileSetupSources.source,
        created_at: "2026-08-20T09:03:00Z",
      },
    };
    renderPinnedNavigation([sourcesAnotherMe], server, sourcesAnotherMe.id);
    expect(
      screen.getByText(zhCN.cardPrompts.profileSetupSources),
    ).toBeVisible();
  });

  it("disables inline rename for an Agent while its room is running", async () => {
    const agent = { ...deletedDirectRoom(), direct_peer_active: true };
    const jenny = {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: "tenant-a",
    };
    const server = new TeamHubTestServer()
      .on("GET", "/v0/me", () => ({ actors: [jenny] }))
      .on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
        items: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/side-chats", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [
          {
            actor: agent.direct_peer,
            agent_type: "general",
            configuration_revision: 7,
            created_by: jenny,
            status: "active",
          },
        ],
        page: { has_more: false },
      }))
      .allowUnhandledRoutes();
    const runtime = {
      ...liveRuntime(),
      client: createHttpTeamHubClient({
        fetchRequest: server.fetch,
        onAuthenticationRequired: () => undefined,
      }),
    };
    renderInDocument(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RoomSecondaryNavigation
              activeRoomId={agent.id}
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[agent]}
              runningRoomIds={[agent.id]}
              tenant={{
                created_at: "2026-07-24T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "More actions for Codex" }),
    );
    const remove = await screen.findByRole("menuitem", {
      name: translate(roomSurfaceMessages.deleteThisAssistant),
    });
    await waitFor(() => expect(remove).toBeEnabled());
    fireEvent.click(
      screen.getByRole("menuitem", {
        name: translate(roomListMessages.organizePosition),
      }),
    );
    const rename = await screen.findByRole("menuitem", { name: "Rename" });
    expect(rename).toBeDisabled();
  });

  it("deletes an inactive Room from the sidebar without navigating away and falls back to Another Me when active", async () => {
    const jenny = {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: "tenant-a",
    };
    const anotherMe: TeamHubRoomListItem = {
      ...deletedDirectRoom(),
      direct_peer_active: true,
      id: "room-another-me",
      name: "Another Me",
    };
    const activeRoom: TeamHubRoomListItem = {
      ...room("room-active", 0, 0),
      created_by: jenny,
      name: "Active Room",
    };
    const otherRoom: TeamHubRoomListItem = {
      ...room("room-other", 0, 0),
      created_by: jenny,
      name: "Other Room",
    };
    const deletedIds: string[] = [];
    const server = new TeamHubTestServer()
      .on("GET", "/v0/me", () => ({ actors: [jenny] }))
      .on("GET", "/v0/rooms/{roomId}/members", () => ({
        items: [{ actor: jenny, role: "owner" }],
        page: { has_more: false },
      }))
      .on("DELETE", "/v0/rooms/{roomId}", ({ params }) => {
        deletedIds.push(params.roomId!);
        return new Response(null, { status: 204 });
      })
      .allowUnhandledRoutes();
    const runtime = {
      ...liveRuntime(),
      client: createHttpTeamHubClient({
        fetchRequest: server.fetch,
        onAuthenticationRequired: () => undefined,
      }),
    };
    function PathProbe() {
      const location = useLocation();
      return <output aria-label="Current path">{location.pathname}</output>;
    }
    renderInDocument(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
            <RoomSecondaryNavigation
              activeRoomId="room-active"
              anotherMeRoomId="room-another-me"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[anotherMe, activeRoom, otherRoom]}
              tenant={{
                created_at: "2026-07-24T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
            <PathProbe />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Deleting an inactive Room keeps the current route intact.
    fireEvent.click(
      screen.getByRole("button", { name: "More actions for Other Room" }),
    );
    const deleteOther = await screen.findByRole("menuitem", {
      name: translate(roomSurfaceMessages.deleteThisRoom),
    });
    await waitFor(() => expect(deleteOther).toBeEnabled());
    fireEvent.click(deleteOther);
    const otherDialog = await screen.findByRole("dialog", {
      name: "Delete Room",
    });
    expect(otherDialog).toHaveClass("porcelain-confirm-dialog");
    fireEvent.click(
      within(otherDialog).getByRole("button", { name: "Delete Room" }),
    );
    await waitFor(() => expect(deletedIds).toEqual(["room-other"]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByLabelText("Current path")).toHaveTextContent(
      "/t/tenant-a/rooms/room-active/chat",
    );

    // Deleting the active Room navigates back to Another Me.
    fireEvent.click(
      screen.getByRole("button", { name: "More actions for Active Room" }),
    );
    const deleteActive = await screen.findByRole("menuitem", {
      name: translate(roomSurfaceMessages.deleteThisRoom),
    });
    await waitFor(() => expect(deleteActive).toBeEnabled());
    fireEvent.click(deleteActive);
    const activeDialog = await screen.findByRole("dialog", {
      name: "Delete Room",
    });
    fireEvent.click(
      within(activeDialog).getByRole("button", { name: "Delete Room" }),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Current path")).toHaveTextContent(
        "/t/tenant-a/rooms/room-another-me/chat",
      ),
    );
  });

  it("keeps the Delete dialog outside the row's pointer-transparent actions", async () => {
    const agent = { ...deletedDirectRoom(), direct_peer_active: true };
    const jenny = {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-a",
    };
    const server = new TeamHubTestServer()
      .on("GET", "/v0/me", () => ({ actors: [jenny] }))
      .on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
        items: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/side-chats", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [
          {
            actor: agent.direct_peer,
            agent_type: "general",
            configuration_revision: 1,
            created_by: jenny,
            status: "active",
          },
        ],
        page: { has_more: false },
      }));
    renderPinnedNavigation([agent], server);

    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "Codex" }),
      }),
    );
    const remove = await screen.findByRole("menuitem", {
      name: translate(roomSurfaceMessages.deleteThisAssistant),
    });
    await waitFor(() => expect(remove).toBeEnabled());
    fireEvent.click(remove);

    const dialog = await waitFor(() => {
      const element = document.querySelector("dialog");
      expect(element).not.toBeNull();
      return element!;
    });
    expect(dialog).toHaveClass("porcelain-confirm-dialog");
    // A dialog opened by More must remain independently interactive.
    const actions = screen
      .getByRole("button", { name: "More actions for Codex", hidden: true })
      .closest(".room-row-actions");
    expect(actions).not.toBeNull();
    expect(actions).not.toContainElement(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
  });

  it("preserves cached room participation on rename and avoids seeding uncached room details", async () => {
    const jenny = {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: "tenant-a",
    };
    const leftRoom: TeamHubRoomListItem = {
      ...room("room-left", 0, 0),
      created_by: jenny,
      name: "Left Room",
    };
    const uncachedRoom: TeamHubRoomListItem = {
      ...room("room-uncached", 0, 0),
      created_by: jenny,
      name: "Uncached Room",
    };
    const server = new TeamHubTestServer()
      .on("GET", "/v0/me", () => ({ actors: [jenny] }))
      .on("GET", "/v0/rooms/{roomId}/members", () => ({
        items: [{ actor: jenny, role: "owner" }],
        page: { has_more: false },
      }))
      .on("PATCH", "/v0/rooms/{roomId}", ({ body, params }) => ({
        created_at: "2026-07-24T09:00:00Z",
        created_by: jenny,
        id: params.roomId!,
        kind: "room",
        name: (body as { name: string }).name,
        tenant_id: "tenant-a",
      }))
      .allowUnhandledRoutes();
    const runtime = {
      ...liveRuntime(),
      client: createHttpTeamHubClient({
        fetchRequest: server.fetch,
        onAuthenticationRequired: () => undefined,
      }),
    };
    const queryClient = new QueryClient();
    queryClient.setQueryData<TeamHubRoom>(
      roomQueryKey("tenant-a", "room-left"),
      {
        created_at: "2026-07-24T09:00:00Z",
        created_by: jenny,
        id: "room-left",
        kind: "room",
        name: "Left Room",
        participation: "left",
        tenant_id: "tenant-a",
        updated_at: "2026-07-24T09:00:00Z",
      },
    );
    renderInDocument(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-left/chat"]}>
            <RoomSecondaryNavigation
              activeRoomId="room-left"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[leftRoom, uncachedRoom]}
              tenant={{
                created_at: "2026-07-24T09:00:00Z",
                id: "tenant-a",
                name: "Northstar",
              }}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Rename cached Room: participation stays "left" even though PATCH omits it.
    fireEvent.click(
      screen.getByRole("button", { name: "More actions for Left Room" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: translate(roomListMessages.renameAndOrganize),
      }),
    );
    const renameLeft = await screen.findByRole("menuitem", { name: "Rename" });
    await waitFor(() => expect(renameLeft).toBeEnabled());
    fireEvent.click(renameLeft);
    const leftInput = await screen.findByLabelText("Rename Left Room");
    fireEvent.change(leftInput, { target: { value: "Left Room v2" } });
    fireEvent.keyDown(leftInput, { key: "Enter" });
    await waitFor(() =>
      expect(
        queryClient.getQueryData<TeamHubRoom>(
          roomQueryKey("tenant-a", "room-left"),
        ),
      ).toMatchObject({ name: "Left Room v2", participation: "left" }),
    );

    // Rename uncached Room: roomQueryKey stays uncached.
    fireEvent.click(
      screen.getByRole("button", { name: "More actions for Uncached Room" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: translate(roomListMessages.renameAndOrganize),
      }),
    );
    const renameUncached = await screen.findByRole("menuitem", {
      name: "Rename",
    });
    await waitFor(() => expect(renameUncached).toBeEnabled());
    fireEvent.click(renameUncached);
    const uncachedInput = await screen.findByLabelText("Rename Uncached Room");
    fireEvent.change(uncachedInput, { target: { value: "Uncached Room v2" } });
    fireEvent.keyDown(uncachedInput, { key: "Enter" });
    await waitFor(() =>
      expect(screen.queryByLabelText("Rename Uncached Room")).toBeNull(),
    );
    expect(
      queryClient.getQueryData(roomQueryKey("tenant-a", "room-uncached")),
    ).toBeUndefined();
  });

  it("does not commit inline rename when focus moves to its own cancel button", async () => {
    const jenny = {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: "tenant-a",
    };
    const targetRoom: TeamHubRoomListItem = {
      ...room("room-focus", 0, 0),
      created_by: jenny,
      name: "Focus Room",
    };
    let patchCalls = 0;
    const server = new TeamHubTestServer()
      .on("GET", "/v0/me", () => ({ actors: [jenny] }))
      .on("GET", "/v0/rooms/{roomId}/members", () => ({
        items: [{ actor: jenny, role: "owner" }],
        page: { has_more: false },
      }))
      .on("PATCH", "/v0/rooms/{roomId}", () => {
        patchCalls += 1;
        return targetRoom;
      })
      .allowUnhandledRoutes();
    renderPinnedNavigation([targetRoom], server);

    fireEvent.click(
      screen.getByRole("button", { name: "More actions for Focus Room" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: translate(roomListMessages.renameAndOrganize),
      }),
    );
    const renameItem = await screen.findByRole("menuitem", { name: "Rename" });
    await waitFor(() => expect(renameItem).toBeEnabled());
    fireEvent.click(renameItem);

    const input = await screen.findByLabelText("Rename Focus Room");
    const cancelBtn = screen.getByRole("button", { name: "Cancel rename" });
    fireEvent.change(input, { target: { value: "Should Not Save" } });
    fireEvent.blur(input, { relatedTarget: cancelBtn });
    expect(patchCalls).toBe(0);
    expect(screen.getByLabelText("Rename Focus Room")).toBeInTheDocument();

    fireEvent.click(cancelBtn);
    expect(screen.queryByLabelText("Rename Focus Room")).toBeNull();
    expect(patchCalls).toBe(0);
  });

  it("keeps the active Room cache intact until navigation commits when the sidebar reads tenantRoomsQueryKey", async () => {
    const jenny = {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: "tenant-a",
    };
    const anotherMe: TeamHubRoomListItem = {
      ...deletedDirectRoom(),
      direct_peer_active: true,
      id: "room-another-me",
      name: "Another Me",
    };
    const activeRoom: TeamHubRoomListItem = {
      ...room("room-active", 0, 0),
      created_by: jenny,
      name: "Active Room",
    };
    let roomRefetchCalls = 0;
    const server = new TeamHubTestServer()
      .on("GET", "/v0/me", () => ({ actors: [jenny] }))
      .on("GET", "/v0/rooms/{roomId}/members", () => ({
        items: [{ actor: jenny, role: "owner" }],
        page: { has_more: false },
      }))
      .on("GET", "/v0/rooms/{roomId}", ({ params }) => {
        if (params.roomId === "room-active") {
          roomRefetchCalls += 1;
          return new Response(null, { status: 404 });
        }
        return anotherMe;
      })
      .on(
        "DELETE",
        "/v0/rooms/{roomId}",
        () => new Response(null, { status: 204 }),
      )
      .allowUnhandledRoutes();
    const runtime = {
      ...liveRuntime(),
      client: createHttpTeamHubClient({
        fetchRequest: server.fetch,
        onAuthenticationRequired: () => undefined,
      }),
    };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const initialPage: TeamHubRoomPage = {
      items: [anotherMe, activeRoom],
      page: { has_more: false },
    };
    queryClient.setQueryData(tenantRoomsQueryKey("tenant-a"), initialPage);
    queryClient.setQueryData<TeamHubRoom>(
      roomQueryKey("tenant-a", "room-active"),
      {
        created_at: "2026-07-24T09:00:00Z",
        created_by: jenny,
        id: "room-active",
        kind: "room",
        name: "Active Room",
        tenant_id: "tenant-a",
        updated_at: "2026-07-24T09:00:00Z",
      },
    );

    function ActiveRoomSubscriber() {
      const { data } = useQuery<TeamHubRoom>({
        queryFn: () => {
          roomRefetchCalls += 1;
          return Promise.reject(
            new Error("should not refetch deleted active room"),
          );
        },
        queryKey: roomQueryKey("tenant-a", "room-active"),
        staleTime: Infinity,
      });
      return <div data-testid="active-room-surface">{data?.name}</div>;
    }

    function LiveSidebarShell() {
      const location = useLocation();
      const { data } = useQuery({
        initialData: initialPage,
        queryFn: async () => initialPage,
        queryKey: tenantRoomsQueryKey("tenant-a"),
        staleTime: Infinity,
      });
      return (
        <>
          <RoomSecondaryNavigation
            activeRoomId={
              location.pathname.includes("room-active")
                ? "room-active"
                : "room-another-me"
            }
            anotherMeRoomId="room-another-me"
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={data.items}
            tenant={{
              created_at: "2026-07-24T09:00:00Z",
              id: "tenant-a",
              name: "Northstar",
            }}
          />
          <Routes>
            <Route
              element={<ActiveRoomSubscriber />}
              path="/t/tenant-a/rooms/room-active/chat"
            />
            <Route
              element={<div data-testid="fallback-surface">Another Me</div>}
              path="/t/tenant-a/rooms/room-another-me/chat"
            />
          </Routes>
        </>
      );
    }

    renderInDocument(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
            <LiveSidebarShell />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "More actions for Active Room" }),
    );
    const deleteItem = await screen.findByRole("menuitem", {
      name: translate(roomSurfaceMessages.deleteThisRoom),
    });
    await waitFor(() => expect(deleteItem).toBeEnabled());
    fireEvent.click(deleteItem);
    const dialog = await screen.findByRole("dialog", { name: "Delete Room" });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Delete Room" }),
    );

    await screen.findByTestId("fallback-surface");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(
        queryClient.getQueryData(roomQueryKey("tenant-a", "room-active")),
      ).toBeUndefined(),
    );
    expect(roomRefetchCalls).toBe(0);
  });

  it("anchors keyboard-invoked context menus to the trigger instead of viewport origin", async () => {
    const targetRoom = room("room-kbd", 0, 0);
    renderPinnedNavigation([targetRoom]);
    const trigger = screen.getByRole("button", {
      name: "More actions for room-kbd",
    });
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      bottom: 240,
      height: 26,
      left: 220,
      right: 246,
      toJSON: () => ({}),
      top: 214,
      width: 26,
      x: 220,
      y: 214,
    });

    fireEvent.contextMenu(screen.getByRole("link", { name: "room-kbd" }), {
      clientX: 0,
      clientY: 0,
    });
    const menu = await screen.findByRole("menu");
    expect(menu.style.left).not.toBe("0px");
    expect(menu.style.top).not.toBe("0px");
    expect(Number.parseFloat(menu.style.top)).toBeGreaterThanOrEqual(100);
  });
});

describe("Room navigation snoozed Room pins", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  function snooze(roomId: string) {
    setRoomSnooze(
      "account-a",
      roomId,
      new Date(Date.now() + ROOM_SNOOZE_HOUR_MS),
      new Date(),
    );
  }

  it("unpins a pinned snoozed Room without bringing it back", async () => {
    const pinned = {
      ...room("room-pinned", 0, 0),
      pinned_at: "2026-07-01T00:00:00Z",
    };
    snooze(pinned.id);
    const updateRoomPin = renderPinnedNavigation(
      [room("room-open", 0, 0), pinned],
      undefined,
      { accountId: "account-a" },
    );

    const line = screen.getByRole("button", { name: "1 snoozed Room" });
    expect(line).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByRole("button", { name: "Unpin room-pinned" }),
    ).toBeNull();

    fireEvent.click(line);

    // The row keeps the same marker and height; only the control is added,
    // and the collapsed summary above it does not change.
    expect(line).toHaveAttribute("aria-expanded", "true");
    expect(line).toHaveTextContent("1 snoozed Room");
    const unpin = screen.getByRole("button", { name: "Unpin room-pinned" });
    const row = unpin.closest("li")!;
    expect(within(row).getByRole("img", { name: "Pinned" })).toBeVisible();

    fireEvent.click(unpin);

    await waitFor(() =>
      expect(updateRoomPin).toHaveBeenCalledWith("room-pinned", false),
    );
    // Unpinning writes only the pin, so the Room stays snoozed.
    expect(screen.queryByRole("link", { name: "room-pinned" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "1 snoozed Room" }),
    ).toBeVisible();
    expect(
      JSON.parse(localStorage.getItem("room-snooze.v1:account-a")!),
    ).toHaveProperty("room-pinned");
  });

  it("offers no Unpin for a snoozed Room that is not pinned", () => {
    snooze("room-plain");
    renderPinnedNavigation([room("room-plain", 0, 0)], undefined, {
      accountId: "account-a",
    });

    fireEvent.click(screen.getByRole("button", { name: "1 snoozed Room" }));

    expect(
      screen.getByRole("button", { name: "Bring back room-plain" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Unpin room-plain" }),
    ).toBeNull();
  });

  it("brings a pinned snoozed Room back without unpinning it", async () => {
    const pinned = {
      ...room("room-pinned", 0, 0),
      pinned_at: "2026-07-01T00:00:00Z",
    };
    snooze(pinned.id);
    const updateRoomPin = renderPinnedNavigation([pinned], undefined, {
      accountId: "account-a",
    });

    fireEvent.click(screen.getByRole("button", { name: "1 snoozed Room" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Bring back room-pinned" }),
    );

    const restored = await screen.findByRole("link", { name: "room-pinned" });
    expect(within(restored).getByRole("img", { name: "Pinned" })).toBeVisible();
    expect(updateRoomPin).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /snoozed Room/ })).toBeNull();
  });

  it("keeps the pin and reports when unpinning fails", async () => {
    const server = new TeamHubTestServer().allowUnhandledRoutes();
    const pinned = {
      ...room("room-pinned", 0, 0),
      pinned_at: "2026-07-01T00:00:00Z",
    };
    snooze(pinned.id);
    const updateRoomPin = renderPinnedNavigation([pinned], server, {
      accountId: "account-a",
      pinUpdate: () =>
        teamHubErrorResponse(500, "UNAVAILABLE", "Pin write failed."),
    });

    fireEvent.click(screen.getByRole("button", { name: "1 snoozed Room" }));
    fireEvent.click(screen.getByRole("button", { name: "Unpin room-pinned" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not unpin the Room.",
    );
    expect(updateRoomPin).toHaveBeenCalledWith("room-pinned", false);
    const row = screen
      .getByRole("button", { name: "Unpin room-pinned" })
      .closest("li")!;
    expect(within(row).getByRole("img", { name: "Pinned" })).toBeVisible();
    expect(screen.queryByRole("link", { name: "room-pinned" })).toBeNull();
  });
});

describe("Room navigation composer focus", () => {
  function StateProbe() {
    const location = useLocation();
    return (
      <output aria-label="Location state">{`${location.pathname}|${JSON.stringify(location.state)}`}</output>
    );
  }
  function navigation() {
    return (
      <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-active/chat"]}>
        <RoomSecondaryNavigation
          activeRoomId="room-active"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[room("room-active", 0, 0), room("room-other", 0, 0)]}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
        <StateProbe />
      </MemoryRouter>
    );
  }

  it("asks the next Room to focus its composer after a mouse click", () => {
    render(navigation());
    fireEvent.click(screen.getByRole("link", { name: "room-other" }), {
      detail: 1,
    });
    expect(screen.getByLabelText("Location state")).toHaveTextContent(
      '/t/tenant-a/rooms/room-other/chat|{"focusComposer":true}',
    );
  });

  it("keeps keyboard activation and touch navigation without composer focus", () => {
    render(navigation());
    fireEvent.click(screen.getByRole("link", { name: "room-other" }), {
      detail: 0,
    });
    expect(screen.getByLabelText("Location state")).toHaveTextContent(
      "/t/tenant-a/rooms/room-other/chat|null",
    );
  });

  it("does not focus the composer from a coarse pointer", () => {
    const matchMedia = vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === "(pointer: coarse)",
          media: query,
        }) as MediaQueryList,
    );
    render(navigation());
    fireEvent.click(screen.getByRole("link", { name: "room-other" }), {
      detail: 1,
    });
    expect(screen.getByLabelText("Location state")).toHaveTextContent(
      "/t/tenant-a/rooms/room-other/chat|null",
    );
    matchMedia.mockRestore();
  });

  it("merges channel Rooms under Another Me and removes the standalone Channels section", () => {
    const anotherMeRoom: TeamHubRoomListItem = {
      ...room("room-another-me", 0, 0),
      direct_peer: {
        display_name: "Linger",
        id: "actor-another-me",
        kind: "agent",
        tenant_id: "tenant-a",
      },
      kind: "direct",
      name: "Linger",
    };
    const iMessageRoom: TeamHubRoomListItem = {
      ...room("room-imessage", 1, 0),
      name: "iMessage",
      channel: "imessage",
    };
    const weChatRoom: TeamHubRoomListItem = {
      ...room("room-wechat", 0, 0),
      name: "WeChat",
      channel: "wechat",
    };
    const regularRoom = room("room-regular", 0, 0);
    render(
      <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-imessage/chat"]}>
        <RoomSecondaryNavigation
          activeRoomId="room-imessage"
          anotherMeRoomId="room-another-me"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[anotherMeRoom, iMessageRoom, weChatRoom, regularRoom]}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </MemoryRouter>,
    );

    expect(screen.queryByRole("button", { name: "Channels" })).toBeNull();
    const subItemsList = screen.getByTestId("another-me-subitems-list");
    expect(
      within(subItemsList).getByRole("link", { name: /iMessage/u }),
    ).toHaveAttribute("href", "/t/tenant-a/rooms/room-imessage/chat");
    expect(
      within(subItemsList).getByRole("link", { name: /WeChat/u }),
    ).toHaveAttribute("href", "/t/tenant-a/rooms/room-wechat/chat");
    const messagesSection = screen
      .getByRole("button", { name: "Messages" })
      .closest("section")!;
    expect(
      within(messagesSection).queryByRole("link", { name: /iMessage/u }),
    ).toBeNull();
    expect(
      within(messagesSection).queryByRole("link", { name: /WeChat/u }),
    ).toBeNull();
    expect(
      within(messagesSection).getByRole("link", { name: "room-regular" }),
    ).toBeVisible();
  });
});

describe("Room navigation mention snooze", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  function renderList(rooms: TeamHubRoomListItem[]) {
    return render(
      <MemoryRouter>
        <RoomSecondaryNavigation
          accountId="account-a"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={rooms}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </MemoryRouter>,
    );
  }

  it("snoozes a Room's mentions from its row menu and turns them back on", async () => {
    renderList([room("room-a", 2, 1)]);
    expect(screen.queryByText("Snoozed")).toBeNull();

    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "room-a" }),
      }),
    );
    const menu = await screen.findByRole("menu", {
      name: translate(roomListMessages.moreActions, { name: "room-a" }),
    });
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual([
      translate(roomListMessages.pin),
      translate(roomSurfaceMessages.copyRoomLink),
      translate(roomListMessages.notificationsAndDnd),
      translate(roomListMessages.renameAndOrganize),
      translate(roomSurfaceMessages.deleteThisRoom),
    ]);
    fireEvent.click(
      within(menu).getByRole("menuitem", {
        name: translate(roomListMessages.notificationsAndDnd),
      }),
    );
    const dndSubmenu = await screen.findByRole("menu", {
      name: translate(roomListMessages.notificationsAndDnd),
    });
    fireEvent.click(
      within(dndSubmenu).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.dndMentions1Hour),
      }),
    );

    expect(await screen.findByText("Snoozed")).toBeVisible();
    const stored = JSON.parse(
      localStorage.getItem("room-mention-snooze.v1:account-a")!,
    );
    expect(Date.parse(stored["room-a"])).toBeGreaterThan(Date.now());
    // Snoozing quiets notifications only; the row keeps its unread numbers.
    expect(
      within(screen.getByRole("link", { name: "room-a" })).getByTitle(
        "1 unread mention",
      ),
    ).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "room-a" }),
      }),
    );
    const reopened = await screen.findByRole("menu", {
      name: translate(roomListMessages.moreActions, { name: "room-a" }),
    });
    fireEvent.click(
      within(reopened).getByRole("menuitem", {
        name: translate(roomListMessages.notificationsAndDnd),
      }),
    );
    const reopenedDnd = await screen.findByRole("menu", {
      name: translate(roomListMessages.notificationsAndDnd),
    });
    fireEvent.click(
      within(reopenedDnd).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.dndResumeMentions),
      }),
    );

    await waitFor(() => expect(screen.queryByText("Snoozed")).toBeNull());
    expect(localStorage.getItem("room-mention-snooze.v1:account-a")).toBeNull();
  });

  it("replaces a snooze with a mute so only one hint shows", async () => {
    renderList([room("room-a", 2, 1)]);

    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "room-a" }),
      }),
    );
    const menu = await screen.findByRole("menu", {
      name: translate(roomListMessages.moreActions, { name: "room-a" }),
    });
    fireEvent.click(
      within(menu).getByRole("menuitem", {
        name: translate(roomListMessages.notificationsAndDnd),
      }),
    );
    const dnd1 = await screen.findByRole("menu", {
      name: translate(roomListMessages.notificationsAndDnd),
    });
    fireEvent.click(
      within(dnd1).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.dndMentions1Hour),
      }),
    );
    expect(await screen.findByText("Snoozed")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "room-a" }),
      }),
    );
    const reopened = await screen.findByRole("menu", {
      name: translate(roomListMessages.moreActions, { name: "room-a" }),
    });
    fireEvent.click(
      within(reopened).getByRole("menuitem", {
        name: translate(roomListMessages.notificationsAndDnd),
      }),
    );
    const dnd2 = await screen.findByRole("menu", {
      name: translate(roomListMessages.notificationsAndDnd),
    });
    fireEvent.click(
      within(dnd2).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.dndMuteMentionsAlways),
      }),
    );

    expect(await screen.findByText("Muted")).toBeVisible();
    expect(screen.queryByText("Snoozed")).toBeNull();
    expect(localStorage.getItem("room-mention-snooze.v1:account-a")).toBeNull();
    expect(
      JSON.parse(localStorage.getItem("room-mention-mute.v1:account-a")!),
    ).toEqual(["room-a"]);
  });

  it("mutes a Room's mentions from its row menu until it is unmuted", async () => {
    renderList([room("room-a", 2, 1)]);
    expect(screen.queryByText("Muted")).toBeNull();

    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "room-a" }),
      }),
    );
    const menu = await screen.findByRole("menu", {
      name: translate(roomListMessages.moreActions, { name: "room-a" }),
    });
    fireEvent.click(
      within(menu).getByRole("menuitem", {
        name: translate(roomListMessages.notificationsAndDnd),
      }),
    );
    const dnd1 = await screen.findByRole("menu", {
      name: translate(roomListMessages.notificationsAndDnd),
    });
    fireEvent.click(
      within(dnd1).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.dndMuteMentionsAlways),
      }),
    );

    expect(await screen.findByText("Muted")).toBeVisible();
    // Muting quiets notifications only; the row keeps its unread numbers.
    expect(
      within(screen.getByRole("link", { name: "room-a" })).getByTitle(
        "1 unread mention",
      ),
    ).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "room-a" }),
      }),
    );
    const mutedMenu = await screen.findByRole("menu", {
      name: translate(roomListMessages.moreActions, { name: "room-a" }),
    });
    fireEvent.click(
      within(mutedMenu).getByRole("menuitem", {
        name: translate(roomListMessages.notificationsAndDnd),
      }),
    );
    const mutedDnd = await screen.findByRole("menu", {
      name: translate(roomListMessages.notificationsAndDnd),
    });
    // A muted Room hides the mention snooze choices inside the DND submenu instead of offering both.
    expect(
      within(mutedDnd).queryByRole("menuitem", {
        name: translate(roomSurfaceMessages.dndMentions1Hour),
      }),
    ).toBeNull();
    expect(
      within(mutedDnd).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.dndHideRoom1Hour),
      }),
    ).toBeVisible();
    fireEvent.click(
      within(mutedDnd).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.dndUnmuteMentions),
      }),
    );

    await waitFor(() => expect(screen.queryByText("Muted")).toBeNull());
    expect(localStorage.getItem("room-mention-mute.v1:account-a")).toBeNull();
    expect(localStorage.getItem("room-mention-snooze.v1:account-a")).toBeNull();
  });
});
describe("Room navigation snooze", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  function renderList(rooms: TeamHubRoomListItem[], activeRoomId?: string) {
    return render(
      <MemoryRouter>
        <RoomSecondaryNavigation
          accountId="account-a"
          activeRoomId={activeRoomId}
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={rooms}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </MemoryRouter>,
    );
  }

  async function openMenu(name: string) {
    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name }),
      }),
    );
    return screen.findByRole("menu", {
      name: translate(roomListMessages.moreActions, { name }),
    });
  }

  async function openDndSubmenu(name: string) {
    const menu = await openMenu(name);
    fireEvent.click(
      within(menu).getByRole("menuitem", {
        name: translate(roomListMessages.notificationsAndDnd),
      }),
    );
    return screen.findByRole("menu", {
      name: translate(roomListMessages.notificationsAndDnd),
    });
  }

  it("snoozes a Room for an hour from its row menu", async () => {
    renderList([room("room-a", 0, 0), room("room-b", 2, 1)]);
    const menu = await openDndSubmenu("room-b");
    fireEvent.click(
      within(menu).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.dndHideRoom1Hour),
      }),
    );

    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "room-b" })).toBeNull(),
    );
    const stored = JSON.parse(
      localStorage.getItem("room-snooze.v1:account-a")!,
    ) as Record<string, string>;
    const remaining = Date.parse(stored["room-b"]!) - Date.now();
    expect(remaining).toBeGreaterThan(ROOM_SNOOZE_HOUR_MS - 5_000);
    expect(remaining).toBeLessThanOrEqual(ROOM_SNOOZE_HOUR_MS);
    expect(
      screen.getByRole("button", { name: "1 snoozed Room" }),
    ).toBeVisible();
  });

  it("brings every snoozed Room back when this browser's preferences are cleared", () => {
    setRoomSnooze(
      "account-a",
      "room-b",
      new Date(Date.now() + ROOM_SNOOZE_HOUR_MS),
      new Date(),
    );
    renderList([room("room-a", 0, 0), room("room-b", 2, 1)]);

    expect(screen.queryByRole("link", { name: "room-b" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "1 snoozed Room" }),
    ).toBeVisible();

    act(() => clearRoomSnoozes());

    expect(screen.getByRole("link", { name: "room-b" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /snoozed Room/ })).toBeNull();
    expect(localStorage.getItem("room-snooze.v1:account-a")).toBeNull();
  });

  it("snoozes a Room until tomorrow morning", async () => {
    renderList([room("room-a", 0, 0)]);
    const menu = await openDndSubmenu("room-a");
    fireEvent.click(
      within(menu).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.dndHideRoomUntilMorning),
      }),
    );

    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "room-a" })).toBeNull(),
    );
    const morning = new Date();
    morning.setHours(8, 0, 0, 0);
    if (morning <= new Date()) morning.setDate(morning.getDate() + 1);
    expect(
      JSON.parse(localStorage.getItem("room-snooze.v1:account-a")!)["room-a"],
    ).toBe(morning.toISOString());
  });

  it("keeps the active Room visible and brings it back from its menu", async () => {
    renderList([room("room-a", 0, 0), room("room-b", 0, 0)], "room-b");
    let menu = await openDndSubmenu("room-b");
    fireEvent.click(
      within(menu).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.dndHideRoom1Hour),
      }),
    );

    expect(screen.getByRole("link", { name: "room-b" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /snoozed Room/ })).toBeNull();

    menu = await openDndSubmenu("room-b");
    fireEvent.click(
      within(menu).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.dndShowRoomAgain),
      }),
    );

    await waitFor(() =>
      expect(localStorage.getItem("room-snooze.v1:account-a")).toBeNull(),
    );
    menu = await openDndSubmenu("room-b");
    expect(
      within(menu).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.dndHideRoom1Hour),
      }),
    ).toBeVisible();
    expect(
      within(menu).queryByRole("menuitem", {
        name: translate(roomSurfaceMessages.dndShowRoomAgain),
      }),
    ).toBeNull();
  });

  it("lists snoozed Rooms in one collapsed line and brings one back", async () => {
    renderList([
      room("room-a", 0, 0),
      room("room-b", 3, 1),
      room("room-c", 0, 0),
    ]);
    for (const name of ["room-b", "room-c"]) {
      const menu = await openDndSubmenu(name);
      fireEvent.click(
        within(menu).getByRole("menuitem", {
          name: translate(roomSurfaceMessages.dndHideRoom1Hour),
        }),
      );
      await waitFor(() =>
        expect(screen.queryByRole("link", { name })).toBeNull(),
      );
    }

    const line = screen.getByRole("button", { name: "2 snoozed Rooms" });
    expect(line).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByRole("button", { name: "Bring back room-b" }),
    ).toBeNull();

    fireEvent.click(line);
    expect(line).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByRole("button", { name: "Bring back room-b" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Bring back room-b" }));

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "1 snoozed Room" }),
      ).toBeVisible(),
    );
    const restored = screen.getByRole("link", { name: "room-b" });
    expect(restored).toBeVisible();
    // Snoozing only hid the row; its unread numbers come back unchanged.
    expect(within(restored).getByTitle("1 unread mention")).toBeVisible();
  });

  it("keeps Room snoozing separate from mention snoozing", async () => {
    renderList([room("room-a", 2, 1)]);
    let menu = await openDndSubmenu("room-a");
    fireEvent.click(
      within(menu).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.dndMentions1Hour),
      }),
    );

    expect(await screen.findByText("Snoozed")).toBeVisible();
    expect(screen.getByRole("link", { name: "room-a" })).toBeVisible();
    expect(localStorage.getItem("room-snooze.v1:account-a")).toBeNull();

    menu = await openDndSubmenu("room-a");
    fireEvent.click(
      within(menu).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.dndHideRoom1Hour),
      }),
    );

    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "room-a" })).toBeNull(),
    );
    const mentionStored = JSON.parse(
      localStorage.getItem("room-mention-snooze.v1:account-a")!,
    ) as Record<string, string>;
    expect(Date.parse(mentionStored["room-a"]!)).toBeGreaterThan(Date.now());
    expect(
      screen.getByRole("button", { name: "1 snoozed Room" }),
    ).toBeVisible();
  });
});

describe("Room navigation draft hint", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const scope = { accountId: "account-a", tenantId: "tenant-a" };

  function draft(body: string): RoomComposerDraft {
    return {
      body,
      documentContexts: [],
      documentReferences: [],
      mentions: [],
      skillReferences: [],
    };
  }

  function navigation(
    rooms: TeamHubRoomListItem[],
    accountId = scope.accountId,
  ) {
    return (
      <MemoryRouter>
        <RoomSecondaryNavigation
          accountId={accountId}
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={rooms}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </MemoryRouter>
    );
  }

  it("keeps a draft and snoozed mentions on a chat without a message when the menu closes", async () => {
    const empty = room("Studio", 0, 0);
    writeRoomComposerDraft({ ...scope, roomId: empty.id }, draft("Unsent"));
    const now = new Date();
    setRoomMentionSnooze(
      scope.accountId,
      empty.id,
      new Date(now.getTime() + 3_600_000),
      now,
    );
    render(navigation([empty]));
    const link = screen.getByRole("link", { name: empty.name });
    const more = screen.getByRole("button", {
      name: "More actions for Studio",
    });
    fireEvent.click(more);
    fireEvent.keyDown(await screen.findByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(more).toHaveFocus());
    expect(within(link).getByText("Draft")).toBeVisible();
    expect(within(link).getByText("Snoozed")).toBeVisible();
    expect(link).not.toHaveTextContent("Unsent");
    expect(within(link).queryByTestId("room-activity-time-Studio")).toBeNull();
  });

  it("preserves the pinned name, draft, quiet hint and original activity time together", () => {
    const now = new Date();
    const rooms = ["Map", "The autumn field trip"].map((name) => {
      const item = room(name, 0, 0);
      item.pinned_at = now.toISOString();
      item.latest_message = {
        author: item.created_by,
        created_at: new Date(now.getTime() - 2345 * 86_400_000).toISOString(),
        id: "latest-" + name,
        raw_message: "Shared route",
        room_seq: 4,
      };
      writeRoomComposerDraft(
        { ...scope, roomId: name },
        draft("Private draft"),
      );
      return item;
    });
    muteRoomMention(scope.accountId, "Map", now);
    setRoomMentionSnooze(
      scope.accountId,
      "The autumn field trip",
      new Date(now.getTime() + 3_600_000),
      now,
    );
    render(navigation(rooms));
    for (const { name } of rooms) {
      const link = screen.getByRole("link", { name });
      const content = within(link);
      expect(content.getByText(name)).toBeVisible();
      expect(content.getByRole("img", { name: "Pinned" })).toBeVisible();
      expect(content.getByText("Draft")).toBeVisible();
      expect(
        content.getByText(name === "Map" ? "Muted" : "Snoozed"),
      ).toBeVisible();
      expect(content.getByText("2345d")).toBeVisible();
      expect(content.getByText("Shared route")).toBeVisible();
      expect(link).not.toHaveTextContent("Private draft");
    }
  });

  it("marks only the Rooms that hold a draft", () => {
    writeRoomComposerDraft(
      { ...scope, roomId: "room-drafted" },
      draft("Unsent"),
    );
    writeRoomComposerDraft(
      { ...scope, roomId: "room-thread", threadId: "message-1" },
      draft("A reply"),
    );
    writeRoomComposerDraft({ ...scope, roomId: "room-direct" }, draft("Hello"));

    render(
      navigation([
        room("room-drafted", 0, 0),
        room("room-thread", 0, 0),
        room("room-clear", 0, 0),
        deletedDirectRoom(),
      ]),
    );

    expect(
      screen.getByRole("img", { name: "Draft in room-drafted" }),
    ).toBeVisible();
    expect(
      screen.getByRole("img", { name: "Draft in room-thread" }),
    ).toBeVisible();
    expect(screen.getByRole("img", { name: "Draft in Codex" })).toBeVisible();
    expect(
      screen.queryByRole("img", { name: "Draft in room-clear" }),
    ).toBeNull();
  });

  it("follows the composer as it saves and clears a draft", () => {
    render(navigation([room("room-drafted", 0, 0)]));
    const hint = () =>
      screen.queryByRole("img", { name: "Draft in room-drafted" });

    expect(hint()).toBeNull();

    act(() => {
      writeRoomComposerDraft(
        { ...scope, roomId: "room-drafted" },
        draft("Unsent"),
      );
    });
    expect(hint()).toBeVisible();

    act(() => {
      writeRoomComposerDraft({ ...scope, roomId: "room-drafted" }, draft(""));
    });
    expect(hint()).toBeNull();
  });

  it("keeps one draft subscription until the Account changes", async () => {
    const roomDrafts = await import("./room-drafts");
    const unsubscribe = vi.fn();
    const subscribe = vi
      .spyOn(roomDrafts, "subscribeRoomComposerDrafts")
      .mockReturnValue(unsubscribe);
    const rooms = [room("room-drafted", 0, 0)];

    const { rerender } = render(navigation(rooms));
    expect(subscribe).toHaveBeenCalledTimes(1);

    rerender(navigation([room("room-drafted", 2, 1)]));
    expect(subscribe).toHaveBeenCalledTimes(1);

    rerender(navigation(rooms, "account-b"));
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledTimes(2);
  });
});

describe("Room navigation Mark all as read", () => {
  it("hides the action when no Room has unread Messages", () => {
    renderMarkAllRead([room("room-read", 0, 0)]);

    expect(
      screen.queryByRole("button", { name: "Mark all Rooms as read" }),
    ).not.toBeInTheDocument();
  });

  it("marks every unread Room with its own cursor and reports the total", async () => {
    const navigation = renderMarkAllRead([
      unreadNavRoom("room-a", 12, 9),
      unreadNavRoom("room-b", 7, 3),
      room("room-read", 0, 0),
    ]);
    const markAllButton = screen.getByRole("button", {
      name: "Mark all Rooms as read",
    });
    expect(markAllButton).toHaveClass("ui-button-icon");
    fireEvent.click(markAllButton);

    await waitFor(() => expect(navigation.requests).toHaveLength(2));
    expect(navigation.requests).toEqual(
      expect.arrayContaining([
        { roomId: "room-a", throughRoomSeq: 12 },
        { roomId: "room-b", throughRoomSeq: 7 },
      ]),
    );
    navigation.respondAll();

    expect(await screen.findByText("2 Rooms marked read.")).toBeVisible();
    expect(screen.queryByLabelText(/unread message/u)).toBeNull();
  });

  it("keeps a failed Room unread and reports the split", async () => {
    const navigation = renderMarkAllRead(
      [unreadNavRoom("room-a", 12, 9), unreadNavRoom("room-fail", 7, 3)],
      { failRoomId: "room-fail" },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Mark all Rooms as read" }),
    );
    await waitFor(() => expect(navigation.requests).toHaveLength(2));
    navigation.respondAll();

    expect(await screen.findByText("1 marked read, 1 failed.")).toBeVisible();
    expect(screen.queryByLabelText("3 unread messages")).toBeNull();
    expect(screen.getByLabelText("4 unread messages")).toBeVisible();
  });

  it("shows progress and cannot be started twice while it runs", async () => {
    const navigation = renderMarkAllRead([
      unreadNavRoom("room-a", 12, 9),
      unreadNavRoom("room-b", 7, 3),
    ]);
    const button = screen.getByRole("button", {
      name: "Mark all Rooms as read",
    });
    fireEvent.click(button);
    await waitFor(() => expect(navigation.requests).toHaveLength(2));

    fireEvent.click(button);
    expect(navigation.requests).toHaveLength(2);
    expect(screen.getByText("Marking 0 of 2…")).toBeVisible();

    navigation.respondNext();
    expect(await screen.findByText("Marking 1 of 2…")).toBeVisible();

    navigation.respondNext();
    expect(await screen.findByText("2 Rooms marked read.")).toBeVisible();
  });

  it("keeps the per-Room Mark as read item", async () => {
    renderMarkAllRead([unreadNavRoom("room-a", 12, 9)]);

    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "room-a" }),
      }),
    );

    expect(
      await screen.findByRole("menuitem", { name: "Mark as read" }),
    ).toBeVisible();
  });
});

function unreadNavRoom(
  id: string,
  latestRoomSeq: number,
  readThroughRoomSeq: number,
): TeamHubRoomListItem {
  return {
    ...room(id, latestRoomSeq - readThroughRoomSeq, 0),
    latest_message: {
      author: {
        display_name: "Jenny",
        id: "actor-jenny",
        kind: "human",
        tenant_id: "tenant-a",
      },
      created_at: "2026-07-24T09:30:00Z",
      id: `message-${id}`,
      raw_message: "Newest message",
      room_seq: latestRoomSeq,
    },
    read_through_room_seq: readThroughRoomSeq,
  };
}

/** Renders the list against a TeamHub whose read-state answers wait on demand. */
function renderMarkAllRead(
  rooms: TeamHubRoomListItem[],
  options: { failRoomId?: string } = {},
) {
  const requests: Array<{ roomId: string; throughRoomSeq: number }> = [];
  const responses: Array<() => void> = [];
  const server = new TeamHubTestServer()
    .allowUnhandledRoutes()
    .on("PUT", "/v0/rooms/{roomId}/read-state", ({ body, params }) => {
      const throughRoomSeq = (body as { through_room_seq: number })
        .through_room_seq;
      requests.push({ roomId: params.roomId!, throughRoomSeq });
      return new Promise<unknown>((resolve) => {
        responses.push(() =>
          resolve(
            params.roomId === options.failRoomId
              ? teamHubErrorResponse(
                  500,
                  "READ_STATE_FAILED",
                  "Read state failed.",
                )
              : {
                  read_through_room_seq: throughRoomSeq,
                  room_id: params.roomId,
                  updated_at: "2026-07-24T10:00:00Z",
                },
          ),
        );
      });
    });
  const runtime = {
    ...liveRuntime(),
    client: createHttpTeamHubClient({
      fetchRequest: server.fetch,
      onAuthenticationRequired: () => undefined,
    }),
  };
  renderInDocument(
    <QueryClientProvider client={new QueryClient()}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <CachedRoomsNavigation rooms={rooms} />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return {
    requests,
    respondAll: () => {
      while (responses.length > 0) responses.shift()!();
    },
    respondNext: () => responses.shift()!(),
  };
}

/** The list as its parent feeds it: a subscriber to the Room list cache. */
function CachedRoomsNavigation({ rooms }: { rooms: TeamHubRoomListItem[] }) {
  const { data } = useQuery({
    initialData: { items: rooms, page: { has_more: false } },
    queryFn: () => ({ items: rooms, page: { has_more: false } }),
    queryKey: tenantRoomsQueryKey("tenant-a"),
    staleTime: Infinity,
  });
  return (
    <RoomSecondaryNavigation
      onCloseMobile={() => undefined}
      onCreateRoom={() => undefined}
      rooms={data.items}
      tenant={{
        id: "tenant-a",
        name: "Northstar",
        created_at: "2026-07-24T09:00:00Z",
      }}
    />
  );
}

describe("Live task pulse, row task badges, and Running filter", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  function directRoom(id: string, displayName: string): TeamHubRoomListItem {
    return {
      ...room(id, 0, 0),
      direct_peer: {
        display_name: displayName,
        id: `actor-${id}`,
        kind: "agent",
        tenant_id: "tenant-a",
      },
      direct_peer_active: true,
      kind: "direct",
      name: displayName,
    };
  }

  it("shows pulsing row task micro-badges on origin and assignee rows with hover/focus progress previews", () => {
    const anotherMe = directRoom("room-another-me", "Another Me");
    const specialist = directRoom("room-specialist", "Code Reviewer");
    const group = room("room-group", 0, 0);
    group.name = "Release Desk";

    const delegatedTask: TenantRunningTask = {
      assignee_agent_id: "actor-room-specialist",
      assignee_name: "Code Reviewer",
      assignee_room_id: specialist.id,
      latest_summary: "Checking Vitest suites",
      origin_room_id: anotherMe.id,
      started_at: new Date(Date.now() - 4 * 60_000).toISOString(),
      status: "running",
      task_id: "task-delegated",
      title: "Audit sidebar bundle",
      work_item_id: "task-delegated",
    };
    const groupTask: TenantRunningTask = {
      assignee_agent_id: "actor-ops",
      assignee_name: "Ops Bot",
      latest_summary: "Waiting for deploy approval",
      origin_room_id: group.id,
      started_at: new Date(Date.now() - 2 * 60_000).toISOString(),
      status: "waiting_for_approval",
      task_id: "task-group",
      title: "Promote staging build",
      work_item_id: "task-group",
    };

    render(
      <MemoryRouter>
        <RoomSecondaryNavigation
          activeRoomId={anotherMe.id}
          anotherMeRoomId={anotherMe.id}
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[anotherMe, specialist, group]}
          runningTasks={[delegatedTask, groupTask]}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </MemoryRouter>,
    );

    const anotherMeBadge = screen.getByRole("button", {
      name: "1 running background task in Another Me",
    });
    const specialistBadge = screen.getByRole("button", {
      name: "1 running background task in Code Reviewer",
    });
    const groupBadge = screen.getByRole("button", {
      name: "1 running background task in Release Desk",
    });
    expect(anotherMeBadge).toHaveTextContent("1");
    expect(specialistBadge).toHaveTextContent("1");
    expect(groupBadge).toHaveTextContent("1");

    // Keyboard focus reveals the floating progress preview card with task title, agent, elapsed time, and summary.
    fireEvent.focus(specialistBadge);
    const preview = screen.getByTestId("room-running-tasks-popover");
    expect(preview).toHaveTextContent("Audit sidebar bundle");
    expect(preview).toHaveTextContent("Code Reviewer");
    expect(preview).toHaveTextContent("Checking Vitest suites");
    expect(preview).toHaveTextContent("4m");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByTestId("room-running-tasks-popover"),
    ).not.toBeInTheDocument();
  });

  it("renders a single-line trigger bar into Action Center (including 0-running urgent state) and a dismissible 60s completion notice", async () => {
    const originRoom = room("room-origin", 0, 0);
    originRoom.name = "Product Ops";
    const runningTask: TenantRunningTask = {
      assignee_agent_id: "actor-specialist",
      assignee_name: "UX Reviewer",
      latest_summary: "Verifying contrast ratios",
      origin_room_id: originRoom.id,
      started_at: new Date(Date.now() - 3 * 60_000).toISOString(),
      status: "running",
      task_id: "task-pulse-1",
      title: "Run accessibility check",
      work_item_id: "task-pulse-1",
    };
    const secondTask: TenantRunningTask = {
      assignee_agent_id: "actor-builder",
      assignee_name: "Build Bot",
      latest_summary: "Compiling production assets",
      origin_room_id: originRoom.id,
      started_at: new Date(Date.now() - 60_000).toISOString(),
      status: "running",
      task_id: "task-pulse-2",
      title: "Measure bundle size",
      work_item_id: "task-pulse-2",
    };

    const onOpenActionCenter = vi.fn();
    const renderStrip = (
      tasks: readonly TenantRunningTask[],
      needsYouCount = 0,
    ) => (
      <MemoryRouter>
        <RoomSecondaryNavigation
          needsYouCount={needsYouCount}
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          onOpenActionCenter={onOpenActionCenter}
          rooms={[originRoom]}
          runningTasks={tasks}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </MemoryRouter>
    );

    // Idle state takes zero space (does not render the region at all).
    const view = render(renderStrip([]));
    expect(
      screen.queryByRole("region", { name: "Working now" }),
    ).not.toBeInTheDocument();

    // Needs-you items surface in an amber trigger bar even when 0 tasks are running!
    view.rerender(renderStrip([], 2));
    const urgentOnlyTrigger = screen.getByTestId("live-pulse-trigger");
    expect(urgentOnlyTrigger).toHaveAttribute("data-tone", "needs-you");
    expect(urgentOnlyTrigger).toHaveTextContent("2 items need you");
    fireEvent.click(urgentOnlyTrigger);
    expect(onOpenActionCenter).toHaveBeenLastCalledWith("needs-you");

    // Urgent + running renders one amber trigger line and opens Action Center directly (no inline panel).
    view.rerender(renderStrip([runningTask, secondTask], 1));
    const combinedTrigger = screen.getByTestId("live-pulse-trigger");
    expect(combinedTrigger).toHaveAttribute("data-tone", "needs-you");
    expect(combinedTrigger).toHaveTextContent("1 item needs you · 2 running");
    fireEvent.click(combinedTrigger);
    expect(onOpenActionCenter).toHaveBeenLastCalledWith("needs-you");
    expect(screen.queryByTestId("live-task-pulse-panel")).toBeNull();

    // Running-only renders a calm pulsing bar and opens the Running tab.
    view.rerender(renderStrip([secondTask], 0));
    const runningTrigger = screen.getByTestId("live-pulse-trigger");
    expect(runningTrigger).toHaveAttribute("data-tone", "running");
    expect(runningTrigger).toHaveTextContent("1 running");
    fireEvent.click(runningTrigger);
    expect(onOpenActionCenter).toHaveBeenLastCalledWith("running");

    // Completing both tasks keeps strictly one single-line transient notice (with +1 indicator).
    view.rerender(renderStrip([], 0));
    const notices = await screen.findAllByTestId("working-transient-notice");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toHaveTextContent("Just completed");
    expect(notices[0]).toHaveTextContent("Measure bundle size");
    expect(notices[0]).toHaveTextContent("+1");

    fireEvent.click(
      within(notices[0]!).getByRole("button", {
        name: "Dismiss completed notice for Measure bundle size",
      }),
    );
    const nextNotice = await screen.findByTestId("working-transient-notice");
    expect(nextNotice).toHaveTextContent("Run accessibility check");

    fireEvent.click(
      within(nextNotice).getByRole("button", {
        name: "Dismiss completed notice for Run accessibility check",
      }),
    );
    expect(
      screen.queryByRole("region", { name: "Working now" }),
    ).not.toBeInTheDocument();
  });

  it("adds a Running filter with live count badge that keeps running rooms, task rooms, and activeRoomId", () => {
    const activeRoom = room("room-active", 0, 0);
    const runningChat = room("room-chat-running", 0, 0);
    const taskRoom = directRoom("room-task-dm", "Specialist");
    const idleRoom = room("room-idle", 0, 0);
    const task: TenantRunningTask = {
      assignee_agent_id: "actor-room-task-dm",
      assignee_name: "Specialist",
      assignee_room_id: taskRoom.id,
      origin_room_id: "room-another-me",
      started_at: "2026-07-24T10:00:00Z",
      status: "running",
      task_id: "task-filter-1",
      title: "Background audit",
      work_item_id: "task-filter-1",
    };

    render(
      <MemoryRouter>
        <RoomSecondaryNavigation
          accountId="account-filter"
          activeRoomId={activeRoom.id}
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[activeRoom, runningChat, taskRoom, idleRoom]}
          runningRoomIds={[runningChat.id]}
          runningTasks={[task]}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    const popover = screen.getByTestId("sidebar-filter-sort-popover");
    const runningOption = within(popover).getByRole("menuitemradio", {
      name: "Running (2)",
    });
    expect(runningOption).toHaveTextContent("2");

    fireEvent.click(runningOption);
    const activeChip = screen.getByTestId("sidebar-active-filter-chip");
    expect(activeChip).toHaveAttribute("data-filter-mode", "running");
    expect(
      within(activeChip).getByTestId("sidebar-active-filter-count"),
    ).toHaveTextContent("2");
    expect(screen.getByRole("link", { name: "room-active" })).toBeVisible();
    expect(
      screen.getByRole("link", { name: "room-chat-running" }),
    ).toBeVisible();
    expect(screen.getByRole("link", { name: "Specialist" })).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "room-idle" }),
    ).not.toBeInTheDocument();
  });
});

describe("Sidebar manual ordering, sort modes, and collapsible sections", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  function directRoom(id: string, displayName: string): TeamHubRoomListItem {
    return {
      ...room(id, 0, 0),
      direct_peer: {
        display_name: displayName,
        id: `actor-${id}`,
        kind: "agent",
        tenant_id: "tenant-a",
      },
      direct_peer_active: true,
      kind: "direct",
      name: displayName,
    };
  }

  function messagesSection() {
    return screen.getByRole("button", { name: "Messages" }).closest("section")!;
  }

  function roomLinkLabels(): string[] {
    return within(messagesSection())
      .getAllByRole("link")
      .map((link) => link.getAttribute("aria-label") ?? "");
  }

  it("reorders pinned chats via drag-and-drop and persists order across remounts", () => {
    const pinA = {
      ...room("pin-a", 0, 0),
      pinned_at: "2026-07-03T00:00:00Z",
    };
    const pinB = {
      ...room("pin-b", 0, 0),
      pinned_at: "2026-07-02T00:00:00Z",
    };
    const pinC = {
      ...room("pin-c", 0, 0),
      pinned_at: "2026-07-01T00:00:00Z",
    };
    const ui = () => (
      <MemoryRouter>
        <RoomSecondaryNavigation
          accountId="account-org"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[pinA, pinB, pinC]}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </MemoryRouter>
    );

    const view = render(ui());
    expect(roomLinkLabels()).toEqual(["pin-a", "pin-b", "pin-c"]);

    const rowC = document.querySelector<HTMLElement>(
      '[data-room-row="pin-c"]',
    )!;
    const rowA = document.querySelector<HTMLElement>(
      '[data-room-row="pin-a"]',
    )!;
    vi.spyOn(rowA, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 240, 48),
    );

    fireEvent.dragStart(rowC);
    fireEvent.dragOver(rowA, { clientY: 8 });
    expect(
      rowA.querySelector('[data-drop-indicator="before"]'),
    ).toBeInTheDocument();

    fireEvent.drop(rowA, { clientY: 8 });
    fireEvent.dragEnd(rowC);

    expect(roomLinkLabels()).toEqual(["pin-c", "pin-a", "pin-b"]);
    expect(
      JSON.parse(
        localStorage.getItem("room-sidebar-organization.v1:account-org")!,
      ).pinnedOrder,
    ).toEqual(["pin-c", "pin-a", "pin-b"]);

    view.unmount();
    render(ui());
    expect(roomLinkLabels()).toEqual(["pin-c", "pin-a", "pin-b"]);
  });

  it("switches smoothly from Smart default to Manual order when dragging an unpinned chat, and restores on demand", () => {
    const first = {
      ...room("room-1", 0, 0),
      created_at: "2026-07-24T12:00:00Z",
    };
    const second = {
      ...room("room-2", 0, 0),
      created_at: "2026-07-24T11:00:00Z",
    };
    const third = {
      ...room("room-3", 0, 0),
      created_at: "2026-07-24T10:00:00Z",
    };

    render(
      <MemoryRouter>
        <RoomSecondaryNavigation
          accountId="account-drag"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[first, second, third]}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </MemoryRouter>,
    );

    expect(roomLinkLabels()).toEqual(["room-1", "room-2", "room-3"]);

    const row3 = document.querySelector<HTMLElement>(
      '[data-room-row="room-3"]',
    )!;
    const row1 = document.querySelector<HTMLElement>(
      '[data-room-row="room-1"]',
    )!;
    vi.spyOn(row1, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 240, 48),
    );

    fireEvent.dragStart(row3);
    fireEvent.dragOver(row1, { clientY: 10 });
    fireEvent.drop(row1, { clientY: 10 });

    expect(roomLinkLabels()).toEqual(["room-3", "room-1", "room-2"]);
    const notice = screen.getByTestId("manual-order-notice");
    expect(notice).toHaveTextContent("Switched to manual order");
    expect(notice).toHaveClass("text-xs");
    const dismissNoticeButton = within(notice).getByRole("button", {
      name: translate(roomListMessages.dismissSortNotice),
    });
    expect(dismissNoticeButton).toHaveClass("size-6");

    fireEvent.click(
      within(notice).getByRole("button", { name: "Restore smart default" }),
    );
    expect(roomLinkLabels()).toEqual(["room-1", "room-2", "room-3"]);
    expect(screen.queryByTestId("manual-order-notice")).not.toBeInTheDocument();
  });

  it("switches sort modes and promotes active turns and background tasks in Running first mode", async () => {
    const pinnedIdle = {
      ...room("pinned-idle", 0, 0),
      pinned_at: "2026-07-24T12:00:00Z",
    };
    const groupIdle = room("group-idle", 0, 0);
    const botWithTask = directRoom("bot-task", "Audit Bot");
    const groupReplying = room("group-replying", 0, 0);
    const backgroundTask: TenantRunningTask = {
      assignee_agent_id: "actor-bot-task",
      assignee_name: "Audit Bot",
      assignee_room_id: botWithTask.id,
      origin_room_id: "room-another-me",
      started_at: "2026-07-24T10:00:00Z",
      status: "running",
      task_id: "task-sort-1",
      title: "Run QA sweep",
      work_item_id: "task-sort-1",
    };

    render(
      <MemoryRouter>
        <RoomSecondaryNavigation
          accountId="account-sort"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[pinnedIdle, groupIdle, botWithTask, groupReplying]}
          runningRoomIds={[groupReplying.id]}
          runningTasks={[backgroundTask]}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </MemoryRouter>,
    );

    // Default puts Pinned first, then Group Rooms, then Specialist Agents.
    expect(roomLinkLabels()[0]).toBe("pinned-idle");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Filter & sort: All, Smart default",
      }),
    );
    fireEvent.click(
      await screen.findByRole("menuitemradio", { name: "Running first" }),
    );

    // Running chats and bots with background tasks rise to the top Running section.
    expect(roomLinkLabels().slice(0, 2)).toEqual([
      "Audit Bot",
      "group-replying",
    ]);
    expect(
      screen.getByRole("button", {
        name: "Filter & sort: All, Running first",
      }),
    ).toBeVisible();
  });

  it("supports keyboard/menu Move up, Move down, right-click menu, and custom section CRUD without deleting chats", async () => {
    const r1 = {
      ...room("room-alpha", 0, 0),
      created_at: "2026-07-24T12:00:00Z",
    };
    const r2 = {
      ...room("room-beta", 0, 0),
      created_at: "2026-07-24T11:00:00Z",
    };
    const bot = directRoom("bot-dev", "Dev Bot");

    render(
      <MemoryRouter>
        <RoomSecondaryNavigation
          accountId="account-sections"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[r1, r2, bot]}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </MemoryRouter>,
    );

    expect(roomLinkLabels()).toEqual(["room-alpha", "room-beta", "Dev Bot"]);

    // Right-click on room-beta opens its row menu and Move up swaps it above room-alpha.
    const rowBeta = document.querySelector<HTMLElement>(
      '[data-room-row="room-beta"]',
    )!;
    fireEvent.contextMenu(rowBeta);
    const betaMenu = await screen.findByRole("menu", {
      name: translate(roomListMessages.moreActions, { name: "room-beta" }),
    });
    fireEvent.click(
      within(betaMenu).getByRole("menuitem", {
        name: translate(roomListMessages.renameAndOrganize),
      }),
    );
    const betaOrgSubmenu = await screen.findByRole("menu", {
      name: translate(roomListMessages.renameAndOrganize),
    });
    fireEvent.click(
      within(betaOrgSubmenu).getByRole("menuitem", { name: "Move up" }),
    );
    expect(roomLinkLabels()).toEqual(["room-beta", "room-alpha", "Dev Bot"]);

    // Create a custom section via the footer "+ New section" button.
    fireEvent.click(screen.getByRole("button", { name: "New section" }));
    const createDialog = await screen.findByRole("dialog", {
      name: "New section",
    });

    // Empty name shows validation feedback.
    fireEvent.click(
      within(createDialog).getByRole("button", { name: "Create" }),
    );
    expect(
      within(createDialog).getByText("Enter a section name."),
    ).toBeVisible();

    fireEvent.change(within(createDialog).getByLabelText("Section name"), {
      target: { value: "LingerX Dev" },
    });
    fireEvent.click(
      within(createDialog).getByRole("button", { name: "Create" }),
    );

    const sectionHeader = await screen.findByRole("button", {
      name: "LingerX Dev",
    });
    expect(sectionHeader).toBeVisible();

    // Drag Dev Bot into the empty custom section drop target.
    const botRow = document.querySelector<HTMLElement>(
      '[data-room-row="bot-dev"]',
    )!;
    const emptyDropZone = screen.getByText(
      "Drag chats here or move from a row menu",
    );
    fireEvent.dragStart(botRow);
    fireEvent.dragOver(emptyDropZone);
    fireEvent.drop(emptyDropZone);

    // Dev Bot now renders at the top inside "LingerX Dev" above Group Rooms.
    expect(roomLinkLabels()).toEqual(["Dev Bot", "room-beta", "room-alpha"]);

    // Rename the custom section.
    fireEvent.click(
      screen.getByRole("button", { name: "Section actions for LingerX Dev" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Rename section" }),
    );
    const renameDialog = await screen.findByRole("dialog", {
      name: "Rename section",
    });
    fireEvent.change(within(renameDialog).getByLabelText("Section name"), {
      target: { value: "Core Team" },
    });
    fireEvent.click(within(renameDialog).getByRole("button", { name: "Save" }));
    expect(
      await screen.findByRole("button", { name: "Core Team" }),
    ).toBeVisible();

    // Delete the custom section: section disappears, Dev Bot returns safely to Specialist Agents.
    fireEvent.click(
      screen.getByRole("button", { name: "Section actions for Core Team" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Delete section" }),
    );
    const deleteDialog = await screen.findByRole("dialog", {
      name: "Delete “Core Team”?",
    });
    expect(deleteDialog).toHaveTextContent(
      "No chats or messages will be deleted.",
    );
    fireEvent.click(
      within(deleteDialog).getByRole("button", { name: "Delete section" }),
    );

    expect(
      screen.queryByRole("button", { name: "Core Team" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Dev Bot" })).toBeVisible();
  });

  it("shows live unread and running task badges on collapsed sections, flattens filters, and syncs resets", () => {
    const activeGroup = room("room-active", 0, 0);
    const botBusy = {
      ...directRoom("bot-busy", "QA Bot"),
      unread_message_count: 4,
    };
    const busyTask: TenantRunningTask = {
      assignee_agent_id: "actor-bot-busy",
      assignee_name: "QA Bot",
      assignee_room_id: botBusy.id,
      origin_room_id: "room-another-me",
      started_at: "2026-07-24T10:00:00Z",
      status: "running",
      task_id: "task-collapsed-1",
      title: "Run regression suite",
      work_item_id: "task-collapsed-1",
    };

    // Seed an empty custom section to confirm filter flattening hides it.
    localStorage.setItem(
      "room-sidebar-organization.v1:account-collapse",
      JSON.stringify({
        collapsedSections: {},
        customSections: [{ id: "sec-empty", name: "Empty Bench", roomIds: [] }],
        manualOrder: [],
        pinnedOrder: [],
        sortMode: "default",
      }),
    );

    render(
      <MemoryRouter>
        <RoomSecondaryNavigation
          accountId="account-collapse"
          activeRoomId={activeGroup.id}
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[activeGroup, botBusy]}
          runningTasks={[busyTask]}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </MemoryRouter>,
    );

    const agentsToggle = screen.getByRole("button", {
      name: "Specialist Agents",
    });
    expect(agentsToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Empty Bench" })).toBeVisible();

    // Collapse Specialist Agents: row hides, live unread & running pulse badges stay visible.
    fireEvent.click(agentsToggle);
    expect(agentsToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "QA Bot" })).toBeNull();
    expect(
      screen.getByTestId("section-collapsed-running-agents"),
    ).toHaveTextContent("1");
    expect(
      screen.getByTestId("section-collapsed-unread-agents"),
    ).toHaveTextContent("4");

    // Switching to Running filter hides empty custom section, auto-expands Specialist Agents,
    // and keeps activeRoomId visible.
    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    fireEvent.click(
      within(screen.getByTestId("sidebar-filter-sort-popover")).getByRole(
        "menuitemradio",
        { name: "Running (1)" },
      ),
    );
    expect(
      screen.queryByRole("button", { name: "Empty Bench" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "QA Bot" })).toBeVisible();
    expect(screen.getByRole("link", { name: "room-active" })).toBeVisible();

    // Return to All filter and verify browser preference reset clears custom sections & collapse state.
    fireEvent.click(screen.getByTestId("sidebar-active-filter-reset"));
    expect(screen.queryByRole("link", { name: "QA Bot" })).toBeNull();

    act(() => clearRoomSidebarOrganization());
    expect(screen.getByRole("link", { name: "QA Bot" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Empty Bench" }),
    ).not.toBeInTheDocument();

    // Cross-tab storage event immediately syncs new sort mode and sections into mounted navigation.
    localStorage.setItem(
      "room-sidebar-organization.v1:account-collapse",
      JSON.stringify({
        collapsedSections: {},
        customSections: [
          { id: "sec-synced", name: "Synced Group", roomIds: [botBusy.id] },
        ],
        manualOrder: [],
        pinnedOrder: [],
        sortMode: "manual",
      }),
    );
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "room-sidebar-organization.v1:account-collapse",
        }),
      );
    });
    expect(screen.getByRole("button", { name: "Synced Group" })).toBeVisible();
    expect(
      screen.getByRole("button", {
        name: "Filter & sort: All, Manual order",
      }),
    ).toBeVisible();
  });

  it("moves a chat into a newly created section directly from the row submenu and blocks duplicate names", async () => {
    const r1 = room("room-one", 0, 0);
    const r2 = room("room-two", 0, 0);

    render(
      <MemoryRouter>
        <RoomSecondaryNavigation
          accountId="account-submenu"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[r1, r2]}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </MemoryRouter>,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "room-two" }),
      }),
    );
    const menu = await screen.findByRole("menu", {
      name: translate(roomListMessages.moreActions, { name: "room-two" }),
    });
    fireEvent.click(
      within(menu).getByRole("menuitem", {
        name: translate(roomListMessages.renameAndOrganize),
      }),
    );
    const submenu = await screen.findByRole("menu", {
      name: translate(roomListMessages.renameAndOrganize),
    });
    fireEvent.click(
      within(submenu).getByRole("menuitem", { name: "New section…" }),
    );

    const dialog = await screen.findByRole("dialog", { name: "New section" });
    fireEvent.change(within(dialog).getByLabelText("Section name"), {
      target: { value: "Daily Tools" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));

    expect(
      await screen.findByRole("button", { name: "Daily Tools" }),
    ).toBeVisible();
    expect(roomLinkLabels()).toEqual(["room-two", "room-one"]);

    // Creating a second section with a duplicate name (case-insensitive) shows inline validation.
    fireEvent.click(screen.getByRole("button", { name: "New section" }));
    const dupDialog = await screen.findByRole("dialog", {
      name: "New section",
    });
    fireEvent.change(within(dupDialog).getByLabelText("Section name"), {
      target: { value: "daily tools" },
    });
    fireEvent.click(within(dupDialog).getByRole("button", { name: "Create" }));
    expect(
      within(dupDialog).getByText("A section with this name already exists."),
    ).toBeVisible();
  });

  it("portals RoomRunningTasksBadge popover inside an open modal dialog and clamps tall popovers inside the viewport", () => {
    const tasks: TenantRunningTask[] = Array.from(
      { length: 5 },
      (_, index) => ({
        assignee_agent_id: `agent-${index}`,
        assignee_name: `Specialist ${index}`,
        origin_room_id: "room-bottom",
        started_at: "2026-07-24T10:00:00Z",
        status: "running",
        task_id: `task-clamp-${index}`,
        title: `Long task #${index}`,
        work_item_id: `wi-clamp-${index}`,
      }),
    );

    const originalInnerHeight = window.innerHeight;
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 800,
    });
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
    });

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.dataset.testid === "room-running-tasks-badge") {
          return new DOMRect(200, 720, 36, 20);
        }
        if (this.dataset.testid === "room-running-tasks-popover") {
          return new DOMRect(0, 0, 288, 520);
        }
        return new DOMRect(0, 0, 0, 0);
      });

    try {
      renderInDocument(
        <dialog open data-testid="mobile-drawer-host">
          <RoomRunningTasksBadge
            now={Date.parse("2026-07-24T10:05:00Z")}
            roomName="Bottom Room"
            tasks={tasks}
          />
        </dialog>,
      );

      const badge = screen.getByTestId("room-running-tasks-badge");
      fireEvent.mouseEnter(badge);

      const popover = screen.getByTestId("room-running-tasks-popover");
      const dialog = screen.getByTestId("mobile-drawer-host");
      // Must stay inside the open top-layer <dialog> so mobile drawers never hide it.
      expect(dialog.contains(popover)).toBe(true);
      // 800 viewport - 520 measured height - 12 margin = 268 max top.
      expect(Number.parseFloat(popover.style.top)).toBeLessThanOrEqual(268);
      expect(Number.parseFloat(popover.style.top)).toBeGreaterThanOrEqual(12);
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: originalInnerHeight,
      });
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: originalInnerWidth,
      });
    }
  });

  it("reserves left gutter padding on draggable rows so the drag grip never overlaps the row avatar", () => {
    const r1 = room("room-one", 0, 0);
    const { container } = render(
      <MemoryRouter>
        <RoomSecondaryNavigation
          accountId="account-grip-gutter"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[r1]}
          tenant={{
            created_at: "2026-07-24T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </MemoryRouter>,
    );

    const row = container.querySelector('[data-room-row="room-one"]');
    expect(row).not.toBeNull();
    const grip = row?.querySelector("[data-drag-grip]");
    expect(grip).not.toBeNull();
    expect(grip?.parentElement?.className).toContain(
      "[&>.workspace-nav-row]:pl-4",
    );
  });

  it("renders cleanly when /me/proactive-rules omits divergences", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/proactive-rules",
      () => ({}),
    );
    const anotherMe = room("another-me", 0, 0);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    renderInDocument(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RoomSecondaryNavigation
              accountId="account-missing-divergences"
              anotherMeRoomId="another-me"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[anotherMe]}
              tenant={runtime.seed.tenant}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(
        runtime.server.requestsTo(
          "GET",
          "/v0/tenants/{tenantId}/me/proactive-rules",
        ),
      ).toHaveLength(1),
    );
    expect(
      screen.getByRole("navigation", { name: "Room navigation" }),
    ).toBeVisible();
  });

  it("opens an interactive failure diagnostic popover from the sidebar red badge with copy and View logs actions", async () => {
    const evolverRoom = room("room-evolver", 0, 0);
    const failedRun = {
      agent_actor_id: "actor-evolver",
      agent_display_name: "Linger Evolver",
      attempt_count: 2,
      event_ordinal: 5,
      failed_at: "2026-12-09T11:20:00Z",
      failure: {
        code: "rate_limited" as const,
        detail: "HTTP 429 quota exceeded",
        profile_id: "sub_work",
        quota_resets_at: "2026-12-09T11:43:00Z",
        runtime_type: "codex" as const,
        runtime_version: "0.170.0",
      },
      latest_activity: "Auditing PR #731",
      room_id: evolverRoom.id,
      run_id: "run-sidebar-fail-1",
      status_room_id: "thread-731",
      status_room_name: "PR #731 review",
      visibility_kind: "background_proactive" as const,
    };
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const onCloseMobile = vi.fn();
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    try {
      renderInDocument(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <RoomSecondaryNavigation
                accountId="acc-sidebar-fail"
                activeRoomId="room-other"
                failedRoomIds={[evolverRoom.id]}
                failedRoomsByRoomId={new Map([[evolverRoom.id, failedRun]])}
                onCloseMobile={onCloseMobile}
                onCreateRoom={() => undefined}
                rooms={[evolverRoom]}
                runningRoomIds={[]}
                tenant={{
                  id: "tenant-a",
                  name: "Northstar",
                  created_at: "2026-07-24T09:00:00Z",
                }}
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const badge = screen.getByTestId("room-failure-badge");
      fireEvent.click(badge);

      const popover = screen.getByTestId("room-failure-popover");
      expect(popover).toBeVisible();
      expect(popover).toHaveTextContent("Last run failed");
      expect(popover).toHaveTextContent("codex 0.170.0 · rate_limited");
      expect(popover).toHaveTextContent("HTTP 429 quota exceeded");
      expect(popover).toHaveTextContent("Thread: PR #731 review");
      expect(popover).toHaveTextContent("Auditing PR #731");
      expect(popover).toHaveTextContent("run-sidebar-fail-1");

      fireEvent.click(within(popover).getByTestId("copy-failure-diagnostics"));
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
      expect(writeText.mock.calls[0]?.[0]).toContain(
        "Run ID: run-sidebar-fail-1",
      );
      expect(writeText.mock.calls[0]?.[0]).toContain(
        "Thread: PR #731 review (thread-731)",
      );

      fireEvent.click(within(popover).getByTestId("view-failure-logs"));
      expect(onCloseMobile).toHaveBeenCalledTimes(1);
      expect(
        screen.queryByTestId("room-failure-popover"),
      ).not.toBeInTheDocument();
      const tabs = readPanelTabState({
        accountId: "acc-sidebar-fail",
        roomId: evolverRoom.id,
        tenantId: "tenant-a",
      });
      const activeTab = tabs.activeTabId
        ? tabs.tabs[tabs.activeTabId]
        : undefined;
      expect(activeTab).toMatchObject({
        activityRoomId: "thread-731",
        activityRunId: "run-sidebar-fail-1",
        actorId: "actor-evolver",
        kind: "agentActivity",
      });
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
    }
  });
});

describe("Sidebar Side Chat tree and relative activity timestamps", () => {
  afterEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  function makeDirectAgent(
    id: string,
    name: string,
    latestMessageAt?: string,
  ): TeamHubRoomListItem {
    const base = room(id, 0, 0);
    return {
      ...base,
      direct_peer: {
        display_name: name,
        id: `actor-${id}`,
        kind: "agent",
        tenant_id: base.tenant_id,
      },
      direct_peer_active: true,
      kind: "direct",
      latest_message: latestMessageAt
        ? {
            author: {
              display_name: name,
              id: `actor-${id}`,
              kind: "agent",
              tenant_id: base.tenant_id,
            },
            created_at: latestMessageAt,
            id: `msg-${id}`,
            raw_message: `Latest reply from ${name}`,
            room_seq: 2,
          }
        : undefined,
      name,
    };
  }

  it.each(["en", "zh-CN"] as const)(
    "uses the displayed Agent name for row actions and badges but keeps the stored name for rename in %s",
    async (language) => {
      await act(() => setLanguage(language));
      const agent = makeDirectAgent("specialist", "New Agent");
      const name =
        language === "en" ? "New Agent" : zhCN.starterAgent.newAgentName;
      const peer = agent.direct_peer!;
      const server = new TeamHubTestServer()
        .allowUnhandledRoutes()
        .on("GET", "/v0/me", () => ({ actors: [agent.created_by] }))
        .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
          items: [
            {
              actor: peer,
              agent_type: "general",
              configuration_revision: 1,
              created_by: agent.created_by,
              status: "active",
            },
          ],
        }))
        .on("GET", "/v0/tenants/{tenantId}/side-chats", () => ({
          items: [
            {
              created_at: agent.created_at,
              id: "side",
              run_state: "idle",
              side_chat_of_room_id: agent.id,
              tenant_id: agent.tenant_id,
              title: "Notes",
              unread_message_count: 0,
              updated_at: agent.updated_at,
            },
          ],
        }));
      const task: TenantRunningTask = {
        assignee_agent_id: peer.id,
        origin_room_id: agent.id,
        started_at: agent.created_at,
        status: "running",
        task_id: "task",
        title: "Review",
        work_item_id: "work",
      };
      const failed: TenantFailedRoomRun = {
        agent_actor_id: peer.id,
        agent_display_name: peer.display_name,
        attempt_count: 1,
        event_ordinal: 1,
        failed_at: agent.created_at,
        room_id: agent.id,
        run_id: "failed",
      };
      renderPinnedNavigation(
        [{ ...agent, pinned_at: agent.created_at }],
        server,
        {
          failedRoomsByRoomId: new Map([[agent.id, failed]]),
          runningTasks: [task],
        },
      );

      const toggle = await screen.findByTestId(
        "agent-side-chats-toggle-specialist",
      );
      expect(toggle).toHaveAccessibleName(
        translate(roomList.sideChatsCollapse, { name }),
      );
      expect(
        screen.getByTestId("agent-side-chats-specialist"),
      ).toHaveAccessibleName(translate(roomList.sideChatsListAria, { name }));
      expect(
        screen.getByTestId("agent-new-side-chat-specialist"),
      ).toHaveAccessibleName(translate(roomList.newSideChatFor, { name }));
      // Deterministic 1-signal priority: failed outranks running so badges never stack.
      expect(screen.getByTestId("room-failure-badge")).toHaveAccessibleName(
        translate(runtimeStatusMessages.failurePopoverAria, { name }),
      );
      expect(screen.queryByTestId("room-running-tasks-badge")).toBeNull();

      fireEvent.click(
        screen.getByRole("button", {
          name: translate(roomList.moreActions, { name }),
        }),
      );
      fireEvent.click(
        await screen.findByRole("menuitem", {
          name: translate(roomList.organizePosition),
        }),
      );
      fireEvent.click(
        await screen.findByRole("menuitem", {
          name: translate(roomList.rename),
        }),
      );
      const input = screen.getByRole("textbox", {
        name: translate(roomList.renameChat, { name }),
      });
      expect(input).toHaveValue(name);
      expect(
        screen.getByRole("img", {
          name: translate(commonMessages.avatar, { name }),
        }),
      ).toBeVisible();
      fireEvent.change(input, { target: { value: peer.display_name } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(input).not.toBeInTheDocument();
      expect(
        server.requestsTo("PATCH", "/v0/tenants/{tenantId}/agents/{agentId}"),
      ).toHaveLength(0);
    },
  );

  it("keeps localized Agent names on draft, snoozed pin and Another Me labels", async () => {
    await act(() => setLanguage("zh-CN"));
    const name = zhCN.starterAgent.newAgentName;
    const agent = makeDirectAgent("draft", "New Agent");
    const pinned = makeDirectAgent("pinned", "Code Reviewer");
    const anotherMe = makeDirectAgent("another-me", "New Agent");
    const accountId = "account-a";
    writeRoomComposerDraft(
      { accountId, roomId: agent.id, tenantId: agent.tenant_id },
      {
        body: "Draft",
        documentContexts: [],
        documentReferences: [],
        mentions: [],
        skillReferences: [],
      },
    );
    setRoomSnooze(
      accountId,
      pinned.id,
      new Date(Date.now() + ROOM_SNOOZE_HOUR_MS),
      new Date(),
    );
    renderPinnedNavigation(
      [agent, { ...pinned, pinned_at: pinned.created_at }, anotherMe],
      undefined,
      { accountId, anotherMeRoomId: anotherMe.id },
    );
    expect(
      screen.getByRole("img", { name: translate(roomList.draftIn, { name }) }),
    ).toBeVisible();
    expect(
      screen.getByRole("link", {
        name: translate(roomList.directChatLabel, { name }),
      }),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomList.snoozedRoomsCount, { count: 1 }),
      }),
    );
    const reviewer = { name: zhCN.starterAgent.reviewName };
    expect(
      screen.getByRole("button", {
        name: translate(roomList.unpinChat, reviewer),
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", {
        name: translate(roomList.bringBackRoom, reviewer),
      }),
    ).toBeVisible();
  });

  it("names same-name Agent links with the localized local label or the teammate and short computer name", async () => {
    const local = makeDirectAgent("mini", "Planner");
    const remote = makeDirectAgent("studio", "Planner");
    const rooms = [local, remote].map((item) => ({
      ...item,
      pinned_at: item.created_at,
    }));
    const server = new TeamHubTestServer()
      .allowUnhandledRoutes()
      .on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
        items: [
          {
            computer_id: local.id,
            display_name: "Mini.local",
            platform: "darwin",
            status: "online",
            runtimes: [],
            workspace_grants: [],
          },
        ],
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: rooms.map((item) => ({
          actor: item.direct_peer,
          agent_type: "general",
          created_by: item.created_by,
          status: "active",
          runtime: {
            placement: {
              type: "local",
              computer_id: item.id,
              runtime_type: "codex",
              workspace_grant_id: "grant",
            },
          },
        })),
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/agent-availability", () => ({
        items: [
          {
            actor_id: remote.direct_peer!.id,
            availability: {
              active_task_count: 0,
              label: "Online",
              status: "online",
            },
            local_runtime_status: {
              computer_id: remote.id,
              computer_status: "online",
              display_name: "Jenny-Studio.local",
              runtime_type: "codex",
              status: "ready",
            },
          },
        ],
        page: { has_more: false },
      }));
    vi.stubGlobal("lingerDesktop", {
      computer: {
        getStatus: async () => ({
          activeOperations: 0,
          bridge: "connected",
          computerId: local.id,
          runtime: "running",
        }),
        onStatus: () => () => {},
      },
    });
    try {
      renderPinnedNavigation(rooms, server);
      const mine = await screen.findByRole("link", {
        name: "Planner This computer",
      });
      const theirs = await screen.findByRole("link", {
        name: "Planner Jenny · Studio",
      });
      expect(within(mine).getByText("This computer")).toBeVisible();
      expect(within(theirs).getByText("Jenny · Studio")).toBeVisible();
      await act(() => setLanguage("zh-CN"));
      expect(mine).toHaveAccessibleName(
        `Planner ${zhCN.agentComputer.thisComputer}`,
      );
      expect(
        within(mine).getByText(zhCN.agentComputer.thisComputer),
      ).toBeVisible();
      expect(theirs).toHaveAccessibleName("Planner Jenny · Studio");

      localStorage.setItem(
        layoutKey(local.tenant_id, undefined, local.id),
        JSON.stringify({ variant: "A", reveal: false, expiresAt: null }),
      );
      act(() => {
        setExperimentalFeatureEnabled(undefined, "living-ui", true);
      });
      const named = zhCN.agentComputer.hostTagLocalNamed.replace(
        "{name}",
        "Mini",
      );
      const labeled = await screen.findByRole("link", {
        name: `Planner ${named}`,
      });
      expect(within(labeled).getByText(named)).toBeVisible();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps Room actions beside the link and unread state in the preview, even without a creation action", () => {
    const direct = makeDirectAgent("dm-a", "Design", new Date().toISOString());
    const group = {
      ...room("project", 3, 0),
      latest_message: direct.latest_message,
    };
    render(
      <MemoryRouter>
        <RoomSecondaryNavigation
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[group, direct]}
          runningRoomIds={[group.id]}
          tenant={{
            created_at: group.created_at,
            id: "tenant-a",
            name: "Studio",
          }}
        />
      </MemoryRouter>,
    );

    for (const { id, name } of [group, direct]) {
      const link = screen.getByRole("link", { name });
      const more = screen.getByRole("button", {
        name: `More actions for ${name}`,
      });
      const actions = more.closest(".room-row-actions");
      expect(actions?.parentElement).toBe(link.parentElement);
      expect(actions?.querySelectorAll("button")).toHaveLength(1);
      expect(link).not.toContainElement(more);
      if (id === direct.id) {
        expect(
          within(link).getByTestId(`room-activity-time-${id}`),
        ).toHaveClass("room-row-time");
      } else {
        // Running row shows only its single running signal at rest (no stacked timestamp or unread pill).
        expect(
          within(link).queryByTestId(`room-activity-time-${id}`),
        ).toBeNull();
      }
      const row = link.closest("[data-room-row]");
      expect(row?.querySelector(".row-reveal-action")).toBeNull();
      fireEvent.click(more);
      expect(row).toHaveAttribute("data-menu-open", "true");
      fireEvent.click(more);
      expect(row).not.toHaveAttribute("data-menu-open");
    }
    const status = screen.getByRole("status", { name: "Thinking\u2026" });
    const preview = status.closest(".room-row-preview");
    expect(preview).toHaveTextContent("Latest reply from Design");
    expect(screen.queryByLabelText("3 unread messages")).toBeNull();
  });

  it.each(["Room", "Agent"])(
    "keeps %s feedback with its row through context menus, retries and Escape",
    async (kind) => {
      const peer = makeDirectAgent("dm", "Guide", new Date().toISOString());
      const target = {
        ...(kind === "Room" ? room("project", 3, 0) : peer),
        latest_message: peer.latest_message,
        read_through_room_seq: 1,
        unread_message_count: 3,
      };
      const server = new TeamHubTestServer()
        .allowUnhandledRoutes()
        .on("PUT", "/v0/rooms/{roomId}/read-state", () =>
          teamHubErrorResponse(503, "unavailable"),
        );
      const write = vi
        .spyOn(clipboard, "writeClipboardText")
        .mockRejectedValueOnce(new Error("Clipboard denied"))
        .mockResolvedValue(undefined);
      renderPinnedNavigation([target], server);
      const link = screen.getByRole("link", { name: target.name });
      const row = link.closest<HTMLElement>("[data-room-row]")!;
      const trigger = within(row).getByRole("button", {
        name: `More actions for ${target.name}`,
      });
      fireEvent.contextMenu(link, { clientX: 100, clientY: 120 });
      const menu = await screen.findByRole("menu");
      expect(row).toHaveAttribute("data-menu-open", "true");
      expect(trigger).toHaveAttribute("aria-expanded", "true");
      expect(row).not.toContainElement(menu);
      fireEvent.keyDown(menu, { key: "Escape" });
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(row).not.toHaveAttribute("data-menu-open");

      async function select(name: string) {
        fireEvent.click(trigger);
        fireEvent.click(await screen.findByRole("menuitem", { name }));
        expect(row).not.toHaveAttribute("data-menu-open");
      }
      const copy = translate(roomSurfaceMessages.copyRoomLink);
      await select(copy);
      expect(await within(row).findByRole("alert")).toHaveTextContent(
        "Copy failed",
      );
      await select(translate(roomListMessages.markAsRead));
      await within(row).findByText(
        translate(roomListMessages.markAsReadFailed),
      );
      expect(within(row).getAllByRole("alert")).toHaveLength(2);
      await select(copy);
      expect(await within(row).findByRole("status")).toHaveTextContent(
        "Copied",
      );
      expect(write).toHaveBeenCalledTimes(2);
      expect(within(row).getByRole("alert")).toHaveTextContent(
        translate(roomListMessages.markAsReadFailed),
      );
      expect(link).toHaveTextContent("Latest reply from Guide");
      expect(within(link).getByLabelText("3 unread messages")).toBeVisible();
    },
  );

  it("keeps single quiet signal with the Room and Agent when neither has a preview", () => {
    const group = room("project", 3, 0);
    const direct = {
      ...makeDirectAgent("dm-a", "Guide"),
      unread_message_count: 3,
      read_through_room_seq: 1,
    };
    const renderView = (runningRoomIds: readonly string[]) => (
      <MemoryRouter>
        <RoomSecondaryNavigation
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[group, direct]}
          runningRoomIds={runningRoomIds}
          tenant={{
            created_at: group.created_at,
            id: "tenant-a",
            name: "Studio",
          }}
        />
      </MemoryRouter>
    );
    const { rerender } = render(renderView([group.id, direct.id]));
    for (const item of [group, direct]) {
      const link = screen.getByRole("link", { name: item.name });
      const status = within(link).getByRole("status", {
        name: "Thinking\u2026",
      });
      expect(within(link).queryByLabelText("3 unread messages")).toBeNull();
      expect(status.closest(".room-row-preview")).not.toBeNull();
      expect(status.closest(".room-row-preview")).not.toContainElement(
        within(link).getByText(item.name),
      );
      expect(link).toHaveAccessibleName(item.name);
    }
    // Once running finishes, unread count appears in the single quiet signal slot.
    rerender(renderView([]));
    for (const item of [group, direct]) {
      const link = screen.getByRole("link", { name: item.name });
      const unread = within(link).getByLabelText("3 unread messages");
      expect(unread.closest(".room-row-preview")).not.toBeNull();
      expect(unread.closest(".room-row-preview")).not.toContainElement(
        within(link).getByText(item.name),
      );
      expect(link).toHaveAccessibleName(item.name);
    }
  });

  it("keeps the parent chat, time and actions available after collapsing an unread Side Chat", async () => {
    const runtime = createTestTeamHubRuntime();
    const parent = {
      ...room("project", 3, 0),
      name: "Planning the autumn field trip",
      latest_message: makeDirectAgent(
        "guide",
        "Guide",
        new Date().toISOString(),
      ).latest_message,
    };
    runtime.server.on("GET", "/v0/tenants/{tenantId}/side-chats", () => ({
      items: [
        {
          created_at: parent.created_at,
          id: "sc-route",
          run_state: "idle",
          side_chat_of_room_id: parent.id,
          tenant_id: runtime.seed.tenant.id,
          title: "Alternative route",
          unread_message_count: 1,
          updated_at: parent.updated_at,
        },
      ],
    }));
    renderInDocument(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RoomSecondaryNavigation
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[parent]}
              runningRoomIds={[parent.id]}
              tenant={runtime.seed.tenant}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const toggle = await screen.findByTestId("agent-side-chats-toggle-project");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent("1");
    const link = screen.getByRole("link", { name: parent.name });
    const grid = link.parentElement!;
    expect(grid).not.toContainElement(toggle);
    const create = within(grid).getByTestId("group-new-side-chat-project");
    const more = within(grid).getByRole("button", {
      name: `More actions for ${parent.name}`,
    });
    expect(link).not.toContainElement(create);
    expect(link).not.toContainElement(more);
    expect(within(grid).getAllByRole("button")).toHaveLength(2);
    // Collapsed unread/running signal takes the single resting right-side slot (no duplicate time).
    expect(within(link).queryByTestId("room-activity-time-project")).toBeNull();
    fireEvent.click(more);
    expect(await screen.findByRole("menu")).toBeVisible();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(more).toHaveFocus());
    expect(link).toHaveTextContent(parent.name);
    const preview = link.querySelector(".room-row-preview");
    expect(preview).toHaveTextContent("Latest reply from Guide");
    // Collapsed row consolidates parent + child status into one calm signal on the toggle.
    const collapsedSignal = within(toggle).getByTestId(
      "side-chat-collapsed-signal-project",
    );
    expect(collapsedSignal).toHaveAttribute("data-signal-tone", "attention");
    expect(collapsedSignal).toHaveTextContent("4");
    expect(within(link).queryByLabelText("3 unread messages")).toBeNull();
    expect(
      within(link).queryByRole("status", { name: "Thinking\u2026" }),
    ).toBeNull();
  });

  it("omits expand controls when an Agent only has its Home Chat and renders relative reply ages", async () => {
    const fixedNow = Date.parse("2026-12-09T12:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(fixedNow);

    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/side-chats", () => ({
      items: [],
    }));
    const agentTwoHours = makeDirectAgent(
      "dm-ops",
      "Control Center",
      "2026-12-09T10:00:00Z",
    );
    const groupThreeHours: TeamHubRoomListItem = {
      ...room("room-release", 0, 0),
      latest_message: {
        author: {
          display_name: "Jenny",
          id: "actor-jenny",
          kind: "human",
          tenant_id: "tenant-a",
        },
        created_at: "2026-12-09T09:00:00Z",
        id: "msg-release",
        raw_message: "Ship check ready",
        room_seq: 4,
      },
      name: "Release Room",
    };
    const emptyAgent = makeDirectAgent("dm-empty", "Quiet Agent");

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    renderInDocument(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/rooms/dm-ops/chat"]}
          >
            <RoomSecondaryNavigation
              accountId="account-side-chat-ui"
              activeRoomId="dm-ops"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[agentTwoHours, groupThreeHours, emptyAgent]}
              tenant={runtime.seed.tenant}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(
        runtime.server.requestsTo("GET", "/v0/tenants/{tenantId}/side-chats"),
      ).toHaveLength(1),
    );

    expect(
      screen.queryByTestId("agent-side-chats-toggle-dm-ops"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("agent-side-chats-dm-ops"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("room-activity-time-dm-ops")).toHaveTextContent(
      "2h",
    );
    expect(
      screen.getByTestId("room-activity-time-room-release"),
    ).toHaveTextContent("3h");
    expect(
      screen.queryByTestId("room-activity-time-dm-empty"),
    ).not.toBeInTheDocument();
    for (const [kind, id] of [
      ["agent", "dm-ops"],
      ["group", "room-release"],
      ["agent", "dm-empty"],
    ]) {
      const create = screen.getByTestId(`${kind}-new-side-chat-${id}`);
      const actions = create.closest(".room-row-actions");
      expect(actions?.querySelectorAll("button")).toHaveLength(2);
      expect(actions?.querySelector('[aria-haspopup="menu"]')).not.toBeNull();
      expect(create.closest("a")).toBeNull();
    }
  });

  it("expands active Side Chats under their parent Agent, collapses with fresher rollup time, and filters by unread/running", async () => {
    const fixedNow = Date.parse("2026-12-09T12:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(fixedNow);

    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/side-chats", () => ({
      items: [
        {
          created_at: "2026-12-09T11:30:00Z",
          id: "sc-pr-audit",
          latest_message: {
            author: {
              display_name: "Control Center",
              id: "actor-dm-ops",
              kind: "agent",
              tenant_id: runtime.seed.tenant.id,
            },
            created_at: "2026-12-09T11:48:00Z",
            id: "msg-sc-1",
            raw_message: "Checking rebase conflicts",
            room_seq: 2,
          },
          run_state: "running" as const,
          side_chat_of_room_id: "dm-ops",
          tenant_id: runtime.seed.tenant.id,
          title: "PR conflict audit",
          unread_message_count: 2,
          updated_at: "2026-12-09T11:48:00Z",
        },
        {
          created_at: "2026-12-09T09:00:00Z",
          id: "sc-release-notes",
          run_state: "idle" as const,
          side_chat_of_room_id: "dm-ops",
          tenant_id: runtime.seed.tenant.id,
          title: "v0.4.0 release checklist",
          unread_message_count: 0,
          updated_at: "2026-12-09T10:00:00Z",
        },
      ],
    }));

    const agentWithSideChats = makeDirectAgent(
      "dm-ops",
      "Control Center",
      "2026-12-09T09:00:00Z",
    );
    const agentWithoutSideChats = makeDirectAgent(
      "dm-qa",
      "Chaos QA",
      "2026-12-09T11:00:00Z",
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    renderInDocument(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[
              `/t/${runtime.seed.tenant.id}/rooms/sc-pr-audit/chat`,
            ]}
          >
            <RoomSecondaryNavigation
              accountId="account-side-chat-tree"
              activeRoomId="sc-pr-audit"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[agentWithSideChats, agentWithoutSideChats]}
              tenant={runtime.seed.tenant}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const list = await screen.findByTestId("agent-side-chats-dm-ops");
    expect(list).toBeVisible();
    // Only Side Chats appear in the nested list; Home Chat stays on the parent row.
    expect(
      within(list)
        .getAllByRole("link")
        .map((el) => el.textContent),
    ).toEqual([
      expect.stringContaining("PR conflict audit"),
      expect.stringContaining("v0.4.0 release checklist"),
    ]);
    expect(
      screen.getByTestId("side-chat-activity-time-sc-pr-audit"),
    ).toHaveTextContent("12m");
    expect(
      screen.getByTestId("side-chat-activity-time-sc-release-notes"),
    ).toHaveTextContent("2h");
    expect(screen.getByTestId("room-activity-time-dm-ops")).toHaveTextContent(
      "3h",
    );
    expect(document.querySelector('[data-room-row="dm-ops"]')).toHaveAttribute(
      "data-parent-active",
      "true",
    );
    expect(
      screen.queryByTestId("agent-side-chats-toggle-dm-qa"),
    ).not.toBeInTheDocument();

    // Collapsing hides child rows and consolidates running/unread rollup into the single collapsed signal.
    const toggle = screen.getByTestId("agent-side-chats-toggle-dm-ops");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent("2");
    expect(
      screen.queryByTestId("agent-side-chats-dm-ops"),
    ).not.toBeInTheDocument();
    expect(
      within(toggle).getByTestId("side-chat-collapsed-signal-dm-ops"),
    ).toBeVisible();
    expect(screen.queryByTestId("room-activity-time-dm-ops")).toBeNull();

    // Switching to Running filter keeps the parent visible and reveals the running Side Chat.
    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    fireEvent.click(
      within(screen.getByRole("group", { name: "Filter" })).getByRole(
        "menuitemradio",
        { name: /^Running/ },
      ),
    );
    const runningList = await screen.findByTestId("agent-side-chats-dm-ops");
    expect(
      within(runningList).getByRole("link", { name: /PR conflict audit/ }),
    ).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Chaos QA" }),
    ).not.toBeInTheDocument();
  });

  it("supports creating and archiving Side Chats directly from sidebar row actions", async () => {
    const runtime = createTestTeamHubRuntime();
    let activeItems = [
      {
        created_at: "2026-12-09T11:00:00Z",
        id: "sc-branch-1",
        run_state: "idle" as const,
        side_chat_of_room_id: "dm-ops",
        tenant_id: runtime.seed.tenant.id,
        title: "Branch One",
        unread_message_count: 0,
        updated_at: "2026-12-09T11:30:00Z",
      },
    ];
    const archivedCalls: string[] = [];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/side-chats", () => ({
        items: activeItems,
      }))
      .on("POST", "/v0/rooms/{roomId}/side-chats", ({ params }) => {
        const created = {
          created_at: "2026-12-09T12:00:00Z",
          id: "sc-branch-new",
          run_state: "idle" as const,
          side_chat_of_room_id: params.roomId ?? "dm-ops",
          tenant_id: runtime.seed.tenant.id,
          title: "Side Chat",
          unread_message_count: 0,
          updated_at: "2026-12-09T12:00:00Z",
        };
        activeItems = [created, ...activeItems];
        return created;
      })
      .on(
        "PATCH",
        "/v0/rooms/{roomId}/side-chats/{sideChatId}",
        ({ params }) => {
          const sideChatId = params.sideChatId ?? "";
          archivedCalls.push(sideChatId);
          activeItems = activeItems.filter((item) => item.id !== sideChatId);
          return {
            archived_at: "2026-12-09T12:01:00Z",
            created_at: "2026-12-09T11:00:00Z",
            id: sideChatId,
            run_state: "idle" as const,
            side_chat_of_room_id: params.roomId ?? "dm-ops",
            tenant_id: runtime.seed.tenant.id,
            title: "Branch One",
            unread_message_count: 0,
            updated_at: "2026-12-09T12:01:00Z",
          };
        },
      );

    const agent = makeDirectAgent(
      "dm-ops",
      "Control Center",
      "2026-12-09T10:00:00Z",
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function PathReadout() {
      const location = useLocation();
      return <output aria-label="Side chat route">{location.pathname}</output>;
    }

    renderInDocument(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[
              `/t/${runtime.seed.tenant.id}/rooms/sc-branch-1/chat`,
            ]}
          >
            <PathReadout />
            <RoomSecondaryNavigation
              accountId="account-side-chat-actions"
              activeRoomId="sc-branch-1"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[agent]}
              tenant={runtime.seed.tenant}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const archiveBtn = await screen.findByTestId(
      "sidebar-side-chat-archive-sc-branch-1",
    );
    expect(archiveBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(archiveBtn);

    await waitFor(() => expect(archivedCalls).toEqual(["sc-branch-1"]));
    await waitFor(() =>
      expect(screen.getByLabelText("Side chat route")).toHaveTextContent(
        `/t/${runtime.seed.tenant.id}/rooms/dm-ops/chat`,
      ),
    );

    fireEvent.click(screen.getByTestId("agent-new-side-chat-dm-ops"));
    await waitFor(() =>
      expect(screen.getByLabelText("Side chat route")).toHaveTextContent(
        `/t/${runtime.seed.tenant.id}/rooms/sc-branch-new/chat`,
      ),
    );
  });

  it("does not yank the user back from Settings when sidebar side-chat archive or create resolves after navigating away or unmounting (#932)", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveArchive!: () => void;
    let resolveCreate!: () => void;
    const archiveDeferred = new Promise<void>((resolve) => {
      resolveArchive = resolve;
    });
    const createDeferred = new Promise<void>((resolve) => {
      resolveCreate = resolve;
    });

    const initialSideChats = [
      {
        created_at: "2026-12-09T11:00:00Z",
        id: "sc-race-1",
        run_state: "idle" as const,
        side_chat_of_room_id: "dm-race",
        tenant_id: runtime.seed.tenant.id,
        title: "Race Branch 1",
        unread_message_count: 0,
        updated_at: "2026-12-09T11:05:00Z",
      },
      {
        created_at: "2026-12-09T10:00:00Z",
        id: "sc-race-2",
        run_state: "idle" as const,
        side_chat_of_room_id: "dm-race",
        tenant_id: runtime.seed.tenant.id,
        title: "Race Branch 2",
        unread_message_count: 0,
        updated_at: "2026-12-09T10:05:00Z",
      },
    ];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/side-chats", () => ({
        items: initialSideChats,
      }))
      .on(
        "PATCH",
        "/v0/rooms/{roomId}/side-chats/{sideChatId}",
        async ({ params }) => {
          await archiveDeferred;
          return {
            archived_at: "2026-12-09T12:01:00Z",
            created_at: "2026-12-09T11:00:00Z",
            id: params.sideChatId ?? "sc-race-1",
            run_state: "idle" as const,
            side_chat_of_room_id: params.roomId ?? "dm-race",
            tenant_id: runtime.seed.tenant.id,
            title: "Race Branch 1",
            unread_message_count: 0,
            updated_at: "2026-12-09T12:01:00Z",
          };
        },
      )
      .on("POST", "/v0/rooms/{roomId}/side-chats", async ({ params }) => {
        await createDeferred;
        return {
          created_at: "2026-12-09T12:02:00Z",
          id: "sc-race-created",
          run_state: "idle" as const,
          side_chat_of_room_id: params.roomId ?? "dm-race",
          tenant_id: runtime.seed.tenant.id,
          title: "Late Created Branch",
          unread_message_count: 0,
          updated_at: "2026-12-09T12:02:00Z",
        };
      });

    const agent = makeDirectAgent(
      "dm-race",
      "Race Control",
      "2026-12-09T10:00:00Z",
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function Harness() {
      const location = useLocation();
      const onSettings = location.pathname.includes("/settings/");
      return (
        <>
          <output aria-label="Race route">{location.pathname}</output>
          <Link to={`/t/${runtime.seed.tenant.id}/settings/channels`}>
            Go to Settings
          </Link>
          {!onSettings ? (
            <RoomSecondaryNavigation
              accountId="account-side-chat-race"
              activeRoomId="sc-race-1"
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={[agent]}
              tenant={runtime.seed.tenant}
            />
          ) : null}
        </>
      );
    }

    renderInDocument(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[
              `/t/${runtime.seed.tenant.id}/rooms/sc-race-1/chat`,
            ]}
          >
            <Harness />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const archiveBtn = await screen.findByTestId(
      "sidebar-side-chat-archive-sc-race-1",
    );
    // Verify expanded hit area (>=28px desktop, >=36px coarse touch) and focus-visible reveal classes.
    expect(archiveBtn).toHaveClass("size-7");
    expect(archiveBtn).toHaveClass("[@media(pointer:coarse)]:size-9");
    expect(archiveBtn.closest(".row-reveal-action")).toHaveClass(
      "has-[:focus-visible]:!opacity-100",
    );

    // Trigger both archive and create while on sc-race-1, then immediately navigate to Settings.
    fireEvent.click(archiveBtn);
    fireEvent.click(screen.getByTestId("agent-new-side-chat-dm-race"));
    fireEvent.click(screen.getByRole("link", { name: "Go to Settings" }));

    expect(screen.getByLabelText("Race route")).toHaveTextContent(
      `/t/${runtime.seed.tenant.id}/settings/channels`,
    );

    // Resolve both in-flight mutations after RoomSecondaryNavigation unmounted on Settings.
    resolveArchive();
    resolveCreate();
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(screen.getByLabelText("Race route")).toHaveTextContent(
      `/t/${runtime.seed.tenant.id}/settings/channels`,
    );
  });
});
