import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CoreModulesProvider } from "@/features/core-modules/core-modules-context";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { MessageComposer } from "../chat/message-composer";
import { activeDay, localDay, modeKey, readDiscovery } from "./discovery";
import { InterfaceContext } from "./workspace-context";
import { useInterfacePreferences } from "./use-interface-preferences";
import {
  Invitation,
  ModeCommands,
  PreviewBar,
  ComposerTools,
  RecentChats,
} from "./mode-controls";

const account = "mode-test";
const close = vi.fn();
const createRoom = vi.fn();
const send = vi.fn();

function Workspace({
  busy = false,
  query = "",
}: {
  busy?: boolean;
  query?: string;
}) {
  const preferences = useInterfacePreferences(account);
  return (
    <InterfaceContext
      value={{
        ...preferences,
        ComposerTools,
        Invitation,
        rooms: [],
        pending: 0,
        openSearch: close,
        openActions: close,
        openSettings: close,
        createRoom,
        direct: true,
        inChat: true,
        busy,
      }}
    >
      <ModeCommands close={close} query={query} />
      <Invitation busy={false} />
      <MessageComposer
        attachmentEnabled
        toolbarAddon={<span />}
        onSend={send}
      />
      <PreviewBar />
      <output>{preferences.request?.tool}</output>
    </InterfaceContext>
  );
}

function seedInvitation() {
  const today = localDay();
  const first = activeDay(readDiscovery(account), today - 1, "routines");
  const second = activeDay(first, today, "routines");
  localStorage.setItem(
    modeKey(account),
    JSON.stringify(activeDay(second, today, "terminals")),
  );
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
}

function idle() {
  act(() => {
    vi.advanceTimersByTime(2600);
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

describe("Conversation workspace", () => {
  it("opens a tool without counting an action or changing the default", () => {
    render(<Workspace query="TERMI" />);
    fireEvent.click(screen.getByRole("button", { name: "Terminals" }));
    expect(close).toHaveBeenCalledOnce();
    expect(screen.getByText("terminals")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Automations" })).toBeNull();
    expect(readDiscovery(account)).toMatchObject({
      mode: "simple",
      actions: {},
    });
  });

  it("keeps the editor and its attachment through preview, return and manual switching", () => {
    seedInvitation();
    render(<Workspace />);
    idle();
    const editor = screen.getByLabelText("Message Room");
    const file = new File(["draft"], "meeting-notes.txt", {
      type: "text/plain",
    });
    fireEvent.change(editor, { target: { value: "Summarize these notes" } });
    fireEvent.change(screen.getByLabelText("Choose message attachments"), {
      target: { files: [file] },
    });
    for (const name of [
      "Preview Expert mode",
      "Back to Simple",
      "Expert mode",
      "Simple mode",
    ]) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(screen.getByLabelText("Message Room")).toBe(editor);
      expect(editor).toHaveValue("Summarize these notes");
      expect(screen.getByText("meeting-notes.txt")).toBeVisible();
    }
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Summarize these notes", files: [file] }),
    );
  });

  it("defers the single invitation until idle and respects dismissal after restart", () => {
    seedInvitation();
    const view = render(<Workspace busy />);
    idle();
    expect(readDiscovery(account).quiet).toBe(false);
    const pending = document.createElement("span");
    pending.setAttribute("data-approval-pending", "");
    document.body.appendChild(pending);
    try {
      view.rerender(<Workspace />);
      idle();
      expect(readDiscovery(account).quiet).toBe(false);
    } finally {
      pending.remove();
    }
    fireEvent.keyDown(window, { key: "a" });
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(readDiscovery(account).quiet).toBe(false);
    idle();
    expect(
      screen.getByText("Keep terminals and devices beside your chat?"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    view.unmount();
    render(<Workspace />);
    idle();
    expect(screen.queryByText("Preview Expert mode")).toBeNull();
    expect(readDiscovery(account)).toMatchObject({
      mode: "simple",
      quiet: true,
    });
  });

  it("keeps group creation and on-demand tools reachable from the attachment menu", () => {
    render(<Workspace />);
    fireEvent.click(
      screen.getByRole("button", { name: "Add a file or use a tool" }),
    );
    for (const name of [
      "Attach file",
      "Automations",
      "Tasks",
      "Terminals",
      "Create a group chat",
    ]) {
      expect(screen.getByRole("menuitem", { name })).toBeVisible();
    }
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Create a group chat" }),
    );
    expect(createRoom).toHaveBeenCalledOnce();
  });

  it("hides Terminals and Automations in Simple Mode ComposerTools and ModeCommands when their Core Modules are disabled (#1205)", () => {
    render(
      <CoreModulesProvider
        accountId={account}
        initialOverride={{
          disabledIds: ["terminal-workspace", "routines-proactive"],
        }}
      >
        <Workspace />
      </CoreModulesProvider>,
    );

    expect(screen.queryByRole("button", { name: "Terminals" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Automations" })).toBeNull();
    expect(screen.getByRole("button", { name: "Tasks" })).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Add a file or use a tool" }),
    );
    expect(screen.queryByRole("menuitem", { name: "Terminals" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Automations" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Tasks" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Attach file" })).toBeVisible();
  });

  it("keys RecentChats by stable non-displayed room id across same-name helpers, action label collisions, and reorders", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const consoleWarn = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const onSearch = vi.fn();
    const createHelper = vi.fn();
    const openArchivedHelpers = vi.fn();

    function makeDirectHelperRoom(
      id: string,
      displayName: string,
      lastActivityAt: string,
    ): TeamHubRoomListItem {
      return {
        created_at: "2026-07-24T09:00:00Z",
        created_by: {
          display_name: "Jenny",
          id: "actor-jenny",
          kind: "human",
          tenant_id: "t-1",
        },
        direct_peer: {
          display_name: displayName,
          id: `agent-${id}`,
          kind: "agent",
          tenant_id: "t-1",
        },
        id,
        kind: "direct",
        latest_message: {
          author: {
            display_name: displayName,
            id: `agent-${id}`,
            kind: "agent",
            tenant_id: "t-1",
          },
          created_at: lastActivityAt,
          id: `msg-${id}`,
          raw_message: "Ready",
          room_seq: 1,
        },
        latest_room_seq: 1,
        name: displayName,
        read_through_room_seq: 1,
        tenant_id: "t-1",
        unread_mention_count: 0,
        unread_message_count: 0,
        updated_at: lastActivityAt,
      };
    }

    function LocationReadout() {
      const location = useLocation();
      return <output data-testid="current-path">{location.pathname}</output>;
    }

    function RecentHarness({ rooms }: { rooms: TeamHubRoomListItem[] }) {
      const preferences = useInterfacePreferences(account);
      return (
        <InterfaceContext
          value={{
            ...preferences,
            ComposerTools,
            Invitation,
            archivedHelpersCount: 1,
            busy: false,
            createHelper,
            createRoom,
            direct: true,
            inChat: true,
            openActions: close,
            openArchivedHelpers,
            openSearch: onSearch,
            openSettings: close,
            pending: 0,
            rooms,
          }}
        >
          <RecentChats
            activity={{
              failedRoomIds: [],
              failedRooms: [],
              failedRoomsByRoomId: new Map(),
              isHealthy: true,
              runningRoomIds: [],
              runningTasks: [],
              runningTasksByRoom: new Map(),
            }}
            onActions={close}
            onSearch={onSearch}
            pending={0}
            rooms={rooms}
            tenantId="t-1"
          />
          <LocationReadout />
        </InterfaceContext>
      );
    }

    const initialRooms = [
      makeDirectHelperRoom(
        "room-kitchen",
        "Home Helper",
        "2026-07-24T12:00:00Z",
      ),
      makeDirectHelperRoom(
        "room-living",
        "Home Helper",
        "2026-07-24T11:00:00Z",
      ),
      makeDirectHelperRoom(
        "room-search-twin",
        "Search chats and tools",
        "2026-07-24T10:00:00Z",
      ),
      makeDirectHelperRoom(
        "room-new-helper-twin",
        "New helper",
        "2026-07-24T09:00:00Z",
      ),
    ];

    try {
      const { rerender } = render(
        <MemoryRouter initialEntries={["/t/t-1/rooms/room-initial/chat"]}>
          <RecentHarness rooms={initialRooms} />
        </MemoryRouter>,
      );

      const trigger = screen.getByRole("button", { name: "Recent chats" });
      fireEvent.click(trigger);

      const menu = screen.getByRole("menu", { name: "Recent chats" });
      expect(menu.textContent).not.toContain("room-kitchen");
      expect(menu.textContent).not.toContain("room-living");
      expect(menu.textContent).not.toContain("recent-room:");
      expect(menu.textContent).not.toContain("action:");

      // Verify preserved voice-risk marker on the archived helpers action.
      expect(
        screen.getByRole("menuitem", { name: /Archived helpers/ }),
      ).toHaveAttribute("data-voice-risk", "never");

      // Both same-name helpers render distinctly and target their own rooms.
      const beforeDuplicates = screen.getAllByRole("menuitem", {
        name: "Home Helper",
      });
      expect(beforeDuplicates).toHaveLength(2);

      // Reorder the two same-name helpers while the menu is open: DOM nodes
      // must follow each stable room id rather than staying pinned by index.
      const reorderedRooms = [
        makeDirectHelperRoom(
          "room-kitchen",
          "Home Helper",
          "2026-07-24T10:30:00Z",
        ),
        makeDirectHelperRoom(
          "room-living",
          "Home Helper",
          "2026-07-24T13:00:00Z",
        ),
        initialRooms[2]!,
        initialRooms[3]!,
      ];
      rerender(
        <MemoryRouter initialEntries={["/t/t-1/rooms/room-initial/chat"]}>
          <RecentHarness rooms={reorderedRooms} />
        </MemoryRouter>,
      );

      const afterDuplicates = screen.getAllByRole("menuitem", {
        name: "Home Helper",
      });
      expect(afterDuplicates).toHaveLength(2);
      expect(afterDuplicates[0]).toBe(beforeDuplicates[1]);
      expect(afterDuplicates[1]).toBe(beforeDuplicates[0]);

      // Clicking the first same-name item after reorder opens room-living.
      fireEvent.click(afterDuplicates[0]!);
      expect(screen.getByTestId("current-path")).toHaveTextContent(
        "/t/t-1/rooms/room-living/chat",
      );

      // Reopen and click the second same-name item -> opens room-kitchen.
      fireEvent.click(trigger);
      const secondPassDuplicates = screen.getAllByRole("menuitem", {
        name: "Home Helper",
      });
      fireEvent.click(secondPassDuplicates[1]!);
      expect(screen.getByTestId("current-path")).toHaveTextContent(
        "/t/t-1/rooms/room-kitchen/chat",
      );

      // Verify action/room name collisions ("Search chats and tools" and
      // "New helper") do not warn and each invokes its own handler cleanly.
      fireEvent.click(trigger);
      const searchItems = screen.getAllByRole("menuitem", {
        name: "Search chats and tools",
      });
      expect(searchItems).toHaveLength(2);
      fireEvent.click(searchItems[0]!);
      expect(onSearch).toHaveBeenCalledOnce();
      expect(screen.getByTestId("current-path")).toHaveTextContent(
        "/t/t-1/rooms/room-kitchen/chat",
      );

      fireEvent.click(trigger);
      const searchItemsSecond = screen.getAllByRole("menuitem", {
        name: "Search chats and tools",
      });
      fireEvent.click(searchItemsSecond[1]!);
      expect(screen.getByTestId("current-path")).toHaveTextContent(
        "/t/t-1/rooms/room-search-twin/chat",
      );

      fireEvent.click(trigger);
      const newHelperItems = screen.getAllByRole("menuitem", {
        name: "New helper",
      });
      expect(newHelperItems).toHaveLength(2);
      fireEvent.click(newHelperItems[0]!);
      expect(createHelper).toHaveBeenCalledOnce();

      fireEvent.click(trigger);
      const newHelperItemsSecond = screen.getAllByRole("menuitem", {
        name: "New helper",
      });
      fireEvent.click(newHelperItemsSecond[1]!);
      expect(screen.getByTestId("current-path")).toHaveTextContent(
        "/t/t-1/rooms/room-new-helper-twin/chat",
      );

      expect(consoleError).not.toHaveBeenCalled();
      expect(consoleWarn).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
      consoleWarn.mockRestore();
    }
  });
});
