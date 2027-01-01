import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n/language";
import { commonMessages } from "@/i18n/common.messages";
import { roomListMessages } from "./room-list.messages";
import { roomSurfaceMessages } from "./room-surface.messages";
import { chatMessages } from "./chat/chat.messages";

import { setClipboardWriterForTest } from "@/lib/clipboard";
import { helperOverviewQueryKey } from "@/features/helpers/helper-overview";
import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubRoomPage,
} from "@/features/teamhub/teamhub-types";
import {
  teamHubErrorResponse,
  TeamHubTestServer,
  type TestRouteRequest,
} from "@/test/teamhub-test-server";

import { RoomHeaderMenu } from "./room-header-menu";
import {
  AgentRowMenu,
  invalidateAgentProfileQueries,
  type MarkAllRoomsReadResult,
  NavRowInlineRename,
  RoomRowMenu,
  useAgentRename,
  useMarkAllRoomsRead,
} from "./room-nav-actions";
import { tenantAgentsQueryKey, tenantRoomsQueryKey } from "./room-queries";

const copy = vi.fn<(value: string) => Promise<void>>();
const tenantId = "tenant-a";
const roomsKey = tenantRoomsQueryKey(tenantId);
const readStatePath = "/v0/rooms/{roomId}/read-state";

beforeEach(() => {
  copy.mockReset();
  copy.mockResolvedValue(undefined);
  setClipboardWriterForTest(copy);
});

describe("Copy Room link", () => {
  beforeEach(() => {
    copy.mockReset();
    copy.mockResolvedValue(undefined);
  });

  it("copies a Room's chat URL from its row menu", async () => {
    renderAgentRowMenu();

    await openCopyRoomLink("Codex");

    expect(await screen.findByRole("status")).toHaveTextContent(
      translate(commonMessages.copied),
    );
    expect(copy).toHaveBeenCalledWith("/t/tenant-a/rooms/room-direct/chat");
  });

  it("copies the same Room URL from the Room header menu", async () => {
    render(
      <RoomHeaderMenu name="Launch" roomId="room-direct" tenantId="tenant-a" />,
    );

    await openCopyRoomLink("Launch");

    expect(await screen.findByRole("status")).toHaveTextContent(
      translate(commonMessages.copied),
    );
    expect(copy).toHaveBeenCalledWith("/t/tenant-a/rooms/room-direct/chat");
  });

  it("copies a thread Room's own URL", async () => {
    render(
      <RoomHeaderMenu
        name="Launch Thread"
        roomId="room-thread-7"
        tenantId="tenant-a"
      />,
    );

    await openCopyRoomLink("Launch Thread");

    expect(await screen.findByRole("status")).toHaveTextContent(
      translate(commonMessages.copied),
    );
    expect(copy).toHaveBeenCalledWith("/t/tenant-a/rooms/room-thread-7/chat");
  });

  it("reports a refused clipboard write instead of Copied", async () => {
    copy.mockRejectedValue(new Error("Clipboard is unavailable"));
    render(
      <RoomHeaderMenu name="Launch" roomId="room-direct" tenantId="tenant-a" />,
    );

    await openCopyRoomLink("Launch");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      translate(chatMessages.copyFailed),
    );
    expect(screen.queryByText(translate(commonMessages.copied))).toBeNull();
  });

  it("reports a refused clipboard write from the row menu too", async () => {
    copy.mockRejectedValue(new Error("Clipboard is unavailable"));
    renderAgentRowMenu();

    await openCopyRoomLink("Codex");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      translate(chatMessages.copyFailed),
    );
    expect(screen.queryByText(translate(commonMessages.copied))).toBeNull();
  });
});

describe("Mark as read", () => {
  it("acknowledges a Room's unread Messages from its row menu", async () => {
    const server = new TeamHubTestServer().allowUnhandledRoutes();
    const readState = vi.fn(({ body, params }: TestRouteRequest) => {
      const update = body as ReadStateRequest["body"];
      return {
        read_through_room_seq: update.through_room_seq,
        room_id: params.roomId,
        updated_at: "2026-11-15T09:00:00Z",
      };
    });
    server.on("PUT", readStatePath, readState);
    const queryClient = seededRooms();

    renderAgentRowMenu({ markReadThrough: 12, queryClient, server });

    await openMenuItem("Codex", "Mark as read");

    await waitFor(() =>
      expect(readState).toHaveBeenCalledWith(
        expect.objectContaining({
          body: { through_room_seq: 12 },
          params: { roomId: "room-direct" },
        }),
      ),
    );
    await waitFor(() => {
      const page = queryClient.getQueryData<TeamHubRoomPage>(roomsKey)!;
      expect(page.items[0]).toMatchObject({
        id: "room-direct",
        read_through_room_seq: 12,
        unread_mention_count: 0,
        unread_message_count: 0,
      });
      expect(page.items[1]).toMatchObject({
        id: "room-other",
        read_through_room_seq: 5,
        unread_mention_count: 0,
        unread_message_count: 2,
      });
    });
  });

  it("acknowledges a Room from RoomRowMenu as well", async () => {
    const server = new TeamHubTestServer().allowUnhandledRoutes();
    const readState = vi.fn(({ body, params }: TestRouteRequest) => {
      const update = body as ReadStateRequest["body"];
      return {
        read_through_room_seq: update.through_room_seq,
        room_id: params.roomId,
        updated_at: "2026-11-15T09:00:00Z",
      };
    });
    server.on("PUT", readStatePath, readState);
    const queryClient = seededRooms();

    renderRoomRowMenu({ markReadThrough: 8, queryClient, server });

    await openMenuItem("Other", "Mark as read");

    await waitFor(() =>
      expect(readState).toHaveBeenCalledWith(
        expect.objectContaining({
          body: { through_room_seq: 8 },
          params: { roomId: "room-other" },
        }),
      ),
    );
  });

  it("shows a plain error and leaves the Room list alone when the update fails", async () => {
    const server = new TeamHubTestServer().allowUnhandledRoutes();
    server.on("PUT", readStatePath, () =>
      teamHubErrorResponse(503, "ROOM_READ_STATE_UNAVAILABLE"),
    );
    const queryClient = seededRooms();

    renderAgentRowMenu({ markReadThrough: 12, queryClient, server });

    await openMenuItem("Codex", "Mark as read");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not mark as read.",
    );
    const page = queryClient.getQueryData<TeamHubRoomPage>(roomsKey)!;
    expect(page.items[0]).toMatchObject({
      id: "room-direct",
      read_through_room_seq: 3,
      unread_mention_count: 1,
      unread_message_count: 4,
    });
  });

  it("offers nothing without a cursor to acknowledge", async () => {
    renderAgentRowMenu();

    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "Codex" }),
      }),
    );

    expect(
      await screen.findByRole("menuitem", {
        name: translate(roomSurfaceMessages.copyRoomLink),
      }),
    ).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "Mark as read" })).toBeNull();
  });

  it("keeps the action disabled while the update is in flight", async () => {
    const server = new TeamHubTestServer().allowUnhandledRoutes();
    let acknowledge!: () => void;
    server.on(
      "PUT",
      readStatePath,
      () =>
        new Promise((resolve) => {
          acknowledge = () =>
            resolve({
              read_through_room_seq: 12,
              room_id: "room-direct",
              updated_at: "2026-11-15T09:00:00Z",
            });
        }),
    );
    const queryClient = seededRooms();

    renderAgentRowMenu({ markReadThrough: 12, queryClient, server });
    await openMenuItem("Codex", "Mark as read");

    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "Codex" }),
      }),
    );
    const menu = await screen.findByRole("menu", {
      name: translate(roomListMessages.moreActions, { name: "Codex" }),
    });
    expect(
      within(menu).getByRole("menuitem", { name: "Mark as read" }),
    ).toBeDisabled();

    acknowledge();
    await waitFor(() =>
      expect(
        queryClient.getQueryData<TeamHubRoomPage>(roomsKey)?.items[0],
      ).toMatchObject({ read_through_room_seq: 12 }),
    );
  });

  it("returns exact acknowledged and failed Room IDs from useMarkAllRoomsRead (#999)", async () => {
    const server = new TeamHubTestServer().allowUnhandledRoutes();
    server.on("PUT", readStatePath, ({ body, params }) => {
      if (params.roomId === "room-other") {
        return teamHubErrorResponse(500, "INTERNAL_ERROR", "Backend error");
      }
      const update = body as ReadStateRequest["body"];
      return {
        read_through_room_seq: update.through_room_seq,
        room_id: params.roomId,
        updated_at: "2026-11-15T09:00:00Z",
      };
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const rooms: TeamHubRoomListItem[] = [
      directRoom(),
      { ...otherRoom(), latest_message: latestMessage(9) },
    ];
    queryClient.setQueryData<TeamHubRoomPage>(roomsKey, {
      items: rooms,
      page: { has_more: false },
    });

    let capturedResult: MarkAllRoomsReadResult | undefined;
    function MarkAllHarness() {
      const markAll = useMarkAllRoomsRead(tenantId);
      return (
        <button
          onClick={() => {
            void markAll.markAll(rooms).then((res) => {
              capturedResult = res;
            });
          }}
          type="button"
        >
          Run mark all
        </button>
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtimeFor(server)}>
          <MarkAllHarness />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Run mark all" }));

    await waitFor(() => expect(capturedResult).toBeDefined());
    expect(capturedResult).toEqual({
      acknowledgedRoomIds: ["room-direct"],
      failed: 1,
      failedRoomIds: ["room-other"],
      message: "1 marked read, 1 failed.",
      read: 1,
    });

    const updatedPage = queryClient.getQueryData<TeamHubRoomPage>(roomsKey)!;
    expect(updatedPage.items[0]?.unread_message_count).toBe(0);
    expect(updatedPage.items[1]?.unread_message_count).toBe(2);
  });
});

describe("Inline rename & AgentRowMenu stability guards (#631)", () => {
  it("hides sponsor-only Agent rename and delete when created_by is null or currentActorId is undefined", async () => {
    const server = new TeamHubTestServer().allowUnhandledRoutes();
    server.on("GET", "/v0/me", () => ({
      account: { id: "account-1", email: "jenny@example.com" },
      actors: [],
    }));
    server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [
        {
          actor: {
            display_name: "Codex",
            id: "actor-codex",
            kind: "agent",
            tenant_id: tenantId,
          },
          agent_management_id: "agent-codex",
          configuration_revision: 1,
          created_by: null,
          runtime: { model: "gpt-5.4", placement: { type: "cloud" } },
          skill_bindings: [],
        },
      ],
      page: { has_more: false },
    }));

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtimeFor(server)}>
          <AgentRowMenu
            agentId="actor-codex"
            name="Codex"
            onAdjustHelper={vi.fn()}
            onStartRename={vi.fn()}
            onTogglePin={() => undefined}
            onViewProfile={vi.fn()}
            pinned={false}
            roomId="room-direct"
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "Codex" }),
      }),
    );
    const viewProfileItem = await screen.findByRole("menuitem", {
      name: new RegExp(translate(roomSurfaceMessages.viewAssistantProfile)),
    });
    expect(viewProfileItem).toBeVisible();
    expect(
      screen.queryByRole("menuitem", {
        name: translate(roomListMessages.rename),
      }),
    ).toBeNull();
    expect(
      screen.queryByRole("menuitem", {
        name: new RegExp(
          translate(roomSurfaceMessages.adjustAssistantSettings),
        ),
      }),
    ).toBeNull();
    expect(
      screen.queryByRole("menuitem", {
        name: translate(roomSurfaceMessages.deleteThisAssistant),
      }),
    ).toBeNull();
  });

  it("hides delete and shows read-only profile for Another Me while keeping sponsor edit/delete on owned helpers", async () => {
    const server = new TeamHubTestServer().allowUnhandledRoutes();
    server.on("GET", "/v0/me", () => ({
      account: { id: "account-1", email: "jenny@example.com" },
      actors: [
        {
          display_name: "Jenny",
          id: "actor-jenny",
          kind: "human",
          tenant_id: tenantId,
        },
      ],
    }));
    server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [
        {
          actor: {
            display_name: "Another Me",
            id: "actor-anotherme",
            kind: "agent",
            tenant_id: tenantId,
          },
          agent_management_id: "agent-anotherme",
          agent_type: "anotherme",
          configuration_revision: 1,
          created_by: {
            display_name: "Jenny",
            id: "actor-jenny",
            kind: "human",
            tenant_id: tenantId,
          },
          runtime: { model: "gpt-5.4", placement: { type: "cloud" } },
          skill_bindings: [],
        },
        {
          actor: {
            display_name: "Researcher",
            id: "actor-researcher",
            kind: "agent",
            tenant_id: tenantId,
          },
          agent_management_id: "agent-researcher",
          agent_type: "custom",
          configuration_revision: 2,
          created_by: {
            display_name: "Jenny",
            id: "actor-jenny",
            kind: "human",
            tenant_id: tenantId,
          },
          runtime: { model: "gpt-5.4", placement: { type: "cloud" } },
          skill_bindings: [],
        },
      ],
      page: { has_more: false },
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onAdjustHelper = vi.fn();
    const onViewProfile = vi.fn();

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtimeFor(server)}>
          <AgentRowMenu
            agentId="actor-anotherme"
            markReadThrough={5}
            name="Another Me"
            onAdjustHelper={onAdjustHelper}
            onStartRename={vi.fn()}
            onTogglePin={() => undefined}
            onViewProfile={onViewProfile}
            pinned={false}
            roomId="room-anotherme"
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "Another Me" }),
      }),
    );
    const anotherMeMenu = await screen.findByRole("menu", {
      name: translate(roomListMessages.moreActions, { name: "Another Me" }),
    });
    const anotherMeManageTrigger = await within(anotherMeMenu).findByRole(
      "menuitem",
      {
        name: translate(roomListMessages.manageAssistant),
      },
    );
    expect(
      within(anotherMeMenu).getAllByRole("menuitem").length,
    ).toBeLessThanOrEqual(6);
    fireEvent.click(anotherMeManageTrigger);
    const anotherMeManageSubmenu = await screen.findByRole("menu", {
      name: translate(roomListMessages.manageAssistant),
    });
    expect(
      within(anotherMeManageSubmenu).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.viewAssistantProfile),
      }),
    ).toBeVisible();
    expect(
      within(anotherMeManageSubmenu).queryByRole("menuitem", {
        name: translate(roomSurfaceMessages.adjustAssistantSettings),
      }),
    ).toBeNull();
    expect(
      within(anotherMeMenu).queryByRole("menuitem", {
        name: translate(roomSurfaceMessages.deleteThisAssistant),
      }),
    ).toBeNull();
    unmount();

    // Switch to a sponsor-owned custom helper with ALL actions enabled (unread + organization + edit + archive + delete):
    // top-level items stay strictly <= 6 while preserving every action and voiceRisk="never".
    const { unmount: unmountResearcher } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtimeFor(server)}>
          <AgentRowMenu
            agentId="actor-researcher"
            markReadThrough={5}
            name="Researcher"
            onAdjustHelper={onAdjustHelper}
            onArchiveHelper={vi.fn()}
            onStartRename={vi.fn()}
            onTogglePin={() => undefined}
            onViewProfile={onViewProfile}
            organization={{
              canMoveDown: true,
              canMoveUp: true,
              currentCustomSectionId: null,
              customSections: [{ id: "sec-1", name: "Core", roomIds: [] }],
              onCreateSectionForRoom: vi.fn(),
              onMoveDown: vi.fn(),
              onMoveToSection: vi.fn(),
              onMoveUp: vi.fn(),
            }}
            pinned={false}
            roomId="room-researcher"
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "Researcher" }),
      }),
    );
    const researcherMenu = await screen.findByRole("menu", {
      name: translate(roomListMessages.moreActions, { name: "Researcher" }),
    });
    const manageTrigger = await within(researcherMenu).findByRole("menuitem", {
      name: translate(roomListMessages.manageAssistant),
    });
    const researcherTopItems = within(researcherMenu).getAllByRole("menuitem");
    expect(researcherTopItems.length).toBeLessThanOrEqual(6);
    const deleteItem = within(researcherMenu).getByRole("menuitem", {
      name: translate(roomSurfaceMessages.deleteThisAssistant),
    });
    expect(deleteItem).toHaveAttribute("data-voice-risk", "never");

    expect(manageTrigger).toHaveAttribute("aria-haspopup", "menu");
    fireEvent.click(manageTrigger);
    const manageSubmenu = await screen.findByRole("menu", {
      name: translate(roomListMessages.manageAssistant),
    });
    expect(
      within(manageSubmenu).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.adjustAssistantSettings),
      }),
    ).toBeVisible();
    expect(
      within(manageSubmenu).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.exportAssistantConfig),
      }),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      within(manageSubmenu).getByRole("menuitem", {
        name: translate(roomSurfaceMessages.archiveThisAssistant),
      }),
    ).toHaveAttribute("data-voice-risk", "never");
    unmountResearcher();

    // Standalone (no organization) + unread + full sponsor permissions + onArchive also stays <= 6.
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtimeFor(server)}>
          <AgentRowMenu
            agentId="actor-researcher"
            markReadThrough={5}
            name="Researcher"
            onAdjustHelper={onAdjustHelper}
            onArchive={vi.fn()}
            onStartRename={vi.fn()}
            onTogglePin={() => undefined}
            onViewProfile={onViewProfile}
            pinned={false}
            roomId="room-researcher"
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "Researcher" }),
      }),
    );
    const standaloneMenu = await screen.findByRole("menu", {
      name: translate(roomListMessages.moreActions, { name: "Researcher" }),
    });
    expect(
      within(standaloneMenu).getAllByRole("menuitem").length,
    ).toBeLessThanOrEqual(6);
  });

  it("organizes RoomRowMenu into 3 sections with folded Notifications & Rename submenus and voice-safe lifecycle actions", async () => {
    const server = new TeamHubTestServer().allowUnhandledRoutes();
    const queryClient = seededRooms();
    const onArchive = vi.fn();
    const onRequestDelete = vi.fn();
    const onStartRename = vi.fn();
    const onMoveUp = vi.fn();

    renderRoomRowMenu({
      markReadThrough: 9,
      onArchive,
      onRequestDelete,
      onStartRename,
      organization: {
        canMoveDown: true,
        canMoveUp: true,
        currentCustomSectionId: null,
        customSections: [{ id: "sec-1", name: "Projects", roomIds: [] }],
        onCreateSectionForRoom: vi.fn(),
        onMoveDown: vi.fn(),
        onMoveToSection: vi.fn(),
        onMoveUp,
      },
      queryClient,
      server,
    });

    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "Other" }),
      }),
    );
    const menu = await screen.findByRole("menu", {
      name: translate(roomListMessages.moreActions, { name: "Other" }),
    });
    const topLevelItems = within(menu).getAllByRole("menuitem");
    // 3 quick items (Mark as read, Pin, Copy link) + 2 submenus + 2 lifecycle items = 7 top-level items.
    expect(topLevelItems).toHaveLength(7);
    expect(
      within(menu).getByRole("menuitem", {
        name: translate(roomListMessages.notificationsAndDnd),
      }),
    ).toHaveAttribute("aria-haspopup", "menu");
    expect(
      within(menu).getByRole("menuitem", {
        name: translate(roomListMessages.renameAndOrganize),
      }),
    ).toHaveAttribute("aria-haspopup", "menu");

    const archiveItem = within(menu).getByRole("menuitem", {
      name: new RegExp(translate(roomSurfaceMessages.archiveThisRoom)),
    });
    expect(archiveItem).toHaveAttribute("data-voice-risk", "never");
    const deleteItem = within(menu).getByRole("menuitem", {
      name: translate(roomSurfaceMessages.deleteThisRoom),
    });
    expect(deleteItem).toHaveAttribute("data-voice-risk", "never");
  });

  it("uses the full muted foreground color for the inline rename hint", () => {
    render(
      <NavRowInlineRename
        avatar={<span />}
        initialName="Atlas"
        onCancel={vi.fn()}
        onCommit={vi.fn()}
      />,
    );
    expect(
      screen.getByText(translate(roomListMessages.renameHint)),
    ).toHaveClass("text-muted-foreground");
  });

  it("ignores blur while IME composition is active and stops Escape propagation in NavRowInlineRename", () => {
    const onCommit = vi.fn(async () => {});
    const onCancel = vi.fn();
    const parentKeyDown = vi.fn();
    document.addEventListener("keydown", parentKeyDown);

    try {
      render(
        <NavRowInlineRename
          avatar={<span />}
          initialName="Codex"
          onCancel={onCancel}
          onCommit={onCommit}
        />,
      );

      const input = screen.getByRole("textbox");
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: "ceshi_pinyin" } });
      fireEvent.blur(input);

      expect(onCommit).not.toHaveBeenCalled();
      expect(onCancel).not.toHaveBeenCalled();

      fireEvent.compositionEnd(input);
      fireEvent.keyDown(input, { key: "Escape" });
      expect(parentKeyDown).not.toHaveBeenCalled();
      expect(onCancel).toHaveBeenCalledOnce();
    } finally {
      document.removeEventListener("keydown", parentKeyDown);
    }
  });

  it("invalidates every helper overview in the edited tenant only", async () => {
    const client = new QueryClient();
    const first = helperOverviewQueryKey(tenantId, "a");
    const second = helperOverviewQueryKey(tenantId, "b");
    const unrelated = helperOverviewQueryKey("other", "a");
    const memory = ["teamhub", tenantId, "agent", "a", "memory"];
    for (const key of [first, second, unrelated, memory]) {
      client.setQueryData(key, {});
    }

    await invalidateAgentProfileQueries(client, tenantId);

    expect(client.getQueryState(first)?.isInvalidated).toBe(true);
    expect(client.getQueryState(second)?.isInvalidated).toBe(true);
    expect(client.getQueryState(unrelated)?.isInvalidated).toBe(false);
    expect(client.getQueryState(memory)?.isInvalidated).toBe(false);
  });

  it("refreshes configuration_revision after a 409 Conflict so retrying in place succeeds", async () => {
    const server = new TeamHubTestServer().allowUnhandledRoutes();
    const sentRevisions: number[] = [];
    server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [
        {
          actor: {
            display_name: "Codex",
            id: "actor-codex",
            kind: "agent",
            tenant_id: tenantId,
          },
          agent_management_id: "agent-codex",
          configuration_revision: 7,
          created_by: {
            display_name: "Jenny",
            id: "actor-jenny",
            kind: "human",
            tenant_id: tenantId,
          },
          runtime: { model: "gpt-5.4", placement: { type: "cloud" } },
          skill_bindings: [],
        },
      ],
      page: { has_more: false },
    }));
    server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}",
      ({ body }) => {
        const rev = (body as { expected_configuration_revision: number })
          .expected_configuration_revision;
        sentRevisions.push(rev);
        if (rev < 7) {
          return teamHubErrorResponse(409, "CONFLICT", "Stale revision");
        }
        return {
          actor: {
            display_name: (body as { name: string }).name,
            id: "actor-codex",
            kind: "agent",
            tenant_id: tenantId,
          },
          configuration_revision: 8,
        };
      },
    );

    const queryClient = seededRooms();
    queryClient.setQueryData(tenantAgentsQueryKey(tenantId), {
      items: [
        {
          actor: {
            display_name: "Codex",
            id: "actor-codex",
            kind: "agent",
            tenant_id: tenantId,
          },
          configuration_revision: 4,
        },
      ],
      page: { has_more: false },
    });

    const onCancel = vi.fn();
    function RenameHarness() {
      const agentRename = useAgentRename(tenantId);
      return (
        <NavRowInlineRename
          avatar={<span />}
          initialName="Codex"
          onCancel={onCancel}
          onCommit={(nextName) =>
            agentRename.mutateAsync({
              agentId: "actor-codex",
              expectedConfigurationRevision: 4,
              name: nextName,
            })
          }
        />
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtimeFor(server)}>
          <RenameHarness />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Codex v2" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // First attempt hits 409 with stale revision 4 and surfaces error while refreshing revision 7.
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Stale revision",
    );
    expect(sentRevisions).toEqual([4]);
    expect(onCancel).not.toHaveBeenCalled();

    // Retrying Enter inside the same input now sends refreshed revision 7 and succeeds.
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onCancel).toHaveBeenCalledOnce());
    expect(sentRevisions).toEqual([4, 7]);
  });
});

interface ReadStateRequest {
  body: { through_room_seq: number };
  params: { roomId: string };
}

function seededRooms() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData<TeamHubRoomPage>(roomsKey, {
    items: [directRoom(), otherRoom()],
    page: { has_more: false },
  });
  return queryClient;
}

function directRoom(): TeamHubRoomListItem {
  return {
    ...otherRoom(),
    direct_peer: {
      display_name: "Codex",
      id: "actor-codex",
      kind: "agent",
      tenant_id: tenantId,
    },
    direct_peer_active: true,
    id: "room-direct",
    kind: "direct",
    latest_message: latestMessage(12),
    latest_room_seq: 12,
    name: "Codex",
    read_through_room_seq: 3,
    unread_mention_count: 1,
    unread_message_count: 4,
  };
}

function otherRoom(): TeamHubRoomListItem {
  return {
    created_at: "2026-11-15T08:00:00Z",
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: tenantId,
    },
    id: "room-other",
    kind: "room",
    latest_room_seq: 9,
    name: "Other",
    read_through_room_seq: 5,
    tenant_id: tenantId,
    unread_mention_count: 0,
    unread_message_count: 2,
    updated_at: "2026-11-15T09:00:00Z",
  };
}

function latestMessage(roomSeq: number) {
  return {
    author: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: tenantId,
    },
    created_at: "2026-11-15T09:00:00Z",
    id: "message-latest",
    raw_message: "Newest message",
    room_seq: roomSeq,
  };
}

function renderAgentRowMenu({
  markReadThrough,
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
  roomId = "room-direct",
  server = new TeamHubTestServer().allowUnhandledRoutes(),
}: {
  markReadThrough?: number;
  queryClient?: QueryClient;
  roomId?: string;
  server?: TeamHubTestServer;
} = {}) {
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtimeFor(server)}>
        <AgentRowMenu
          agentId={undefined}
          markReadThrough={markReadThrough}
          name="Codex"
          onTogglePin={() => undefined}
          pinned={false}
          roomId={roomId}
          tenantId={tenantId}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

function renderRoomRowMenu({
  markReadThrough,
  onArchive,
  onRequestDelete = () => undefined,
  onStartRename = () => undefined,
  organization,
  queryClient,
  server,
}: {
  markReadThrough?: number;
  onArchive?: () => void;
  onRequestDelete?: () => void;
  onStartRename?: () => void;
  organization?: Parameters<typeof RoomRowMenu>[0]["organization"];
  queryClient: QueryClient;
  server: TeamHubTestServer;
}) {
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtimeFor(server)}>
        <RoomRowMenu
          accountId="account-a"
          markReadThrough={markReadThrough}
          muted={false}
          onArchive={onArchive}
          onRequestDelete={onRequestDelete}
          onStartRename={onStartRename}
          onTogglePin={() => undefined}
          organization={organization}
          room={otherRoom()}
          roomSnoozed={false}
          snoozed={false}
          tenantId={tenantId}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

function runtimeFor(server: TeamHubTestServer) {
  return {
    client: createHttpTeamHubClient({
      fetchRequest: server.fetch,
      onAuthenticationRequired: () => undefined,
    }),
    events: {},
    runStatuses: {},
  } as unknown as TeamHubRuntime;
}

async function openCopyRoomLink(name: string) {
  await openMenuItem(name, translate(roomSurfaceMessages.copyRoomLink));
}

async function openMenuItem(name: string, item: string) {
  fireEvent.click(
    screen.getByRole("button", {
      name: translate(roomListMessages.moreActions, { name }),
    }),
  );
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
}
