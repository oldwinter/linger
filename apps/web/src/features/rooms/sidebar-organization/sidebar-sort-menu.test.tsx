// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { roomListMessages as roomList } from "../room-list.messages";
import { RoomSecondaryNavigation } from "../room-secondary-navigation";
import { clearRoomUnreadFilter } from "../room-unread-filter";
import {
  SidebarActiveFilterChip,
  SidebarFilterSortMenu,
} from "./sidebar-sort-menu";

function makeRuntime(): TeamHubRuntime {
  return {
    client: {} as TeamHubRuntime["client"],
    events: {} as TeamHubRuntime["events"],
    runStatuses: {} as TeamHubRuntime["runStatuses"],
  };
}

function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={makeRuntime()}>
        {children}
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
}

function makeRoom(
  id: string,
  unreadMessages: number,
  unreadMentions: number,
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
    read_through_room_seq: unreadMessages ? 1 : 4,
    tenant_id: "tenant-a",
    unread_mention_count: unreadMentions,
    unread_message_count: unreadMessages,
    updated_at: "2026-07-24T10:00:00Z",
  };
}

function renderSidebar(options: {
  accountId?: string;
  activeRoomId?: string;
  rooms: TeamHubRoomListItem[];
  runningRoomIds?: string[];
}) {
  return render(
    <MemoryRouter>
      <RoomSecondaryNavigation
        accountId={options.accountId}
        activeRoomId={options.activeRoomId}
        onCloseMobile={() => undefined}
        onCreateRoom={() => undefined}
        rooms={options.rooms}
        runningRoomIds={options.runningRoomIds}
        tenant={{
          created_at: "2026-07-24T09:00:00Z",
          id: "tenant-a",
          name: "Northstar",
        }}
      />
    </MemoryRouter>,
    { wrapper: Providers },
  );
}

describe("SidebarFilterSortMenu and SidebarActiveFilterChip", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("supports 1-4 keyboard shortcuts, arrow navigation, Escape dismiss, and active chip click-to-switch without collapsing", () => {
    renderSidebar({
      activeRoomId: "room-active",
      rooms: [
        makeRoom("room-active", 0, 0),
        makeRoom("room-unread", 2, 0),
        makeRoom("room-mentioned", 0, 1),
        makeRoom("room-read", 0, 0),
      ],
    });

    const messagesToggle = screen.getByRole("button", { name: "Messages" });
    const section = messagesToggle.closest("section")!;
    const trigger = within(section).getByTestId("sidebar-filter-sort-trigger");
    expect(messagesToggle).toHaveAttribute("aria-expanded", "true");

    // Open popover, inspect Filter and Sort groups, navigate via keyboard, and dismiss via Escape.
    fireEvent.click(trigger);
    const popover = screen.getByTestId("sidebar-filter-sort-popover");
    expect(
      within(popover).getByRole("group", { name: "Filter" }),
    ).toBeVisible();
    expect(within(popover).getByRole("group", { name: "Sort" })).toBeVisible();
    expect(
      within(popover).getByTestId("filter-option-unread-count"),
    ).toHaveTextContent("2");
    expect(
      within(popover).getByTestId("filter-option-mentions-count"),
    ).toHaveTextContent("1");

    fireEvent.keyDown(popover, { key: "ArrowDown" });
    expect(document.activeElement).toHaveAttribute(
      "data-filter-mode",
      "unread",
    );
    fireEvent.keyDown(popover, { key: "End" });
    expect(document.activeElement).toHaveTextContent("New section");
    fireEvent.keyDown(popover, { key: "Home" });
    expect(document.activeElement).toHaveAttribute("data-filter-mode", "all");
    fireEvent.keyDown(popover, { key: "Escape" });
    expect(
      screen.queryByTestId("sidebar-filter-sort-popover"),
    ).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);

    // Number keys 2, 3, 4, 1 switch filters directly while the popover is open.
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByTestId("sidebar-filter-sort-popover"), {
      key: "2",
    });
    expect(
      within(section).getByTestId("sidebar-active-filter-chip"),
    ).toHaveAttribute("data-filter-mode", "unread");
    expect(
      screen.queryByTestId("sidebar-filter-sort-popover"),
    ).not.toBeInTheDocument();

    // Clicking the active chip body opens the popover without collapsing Messages.
    fireEvent.click(
      within(section).getByTestId("sidebar-active-filter-trigger"),
    );
    expect(messagesToggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(screen.getByTestId("sidebar-filter-sort-popover"), {
      key: "3",
    });
    expect(
      within(section).getByTestId("sidebar-active-filter-chip"),
    ).toHaveAttribute("data-filter-mode", "mentions");

    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByTestId("sidebar-filter-sort-popover"), {
      key: "4",
    });
    expect(
      within(section).getByTestId("sidebar-active-filter-chip"),
    ).toHaveAttribute("data-filter-mode", "running");
    expect(
      within(section).getByTestId("sidebar-active-filter-running-dot"),
    ).toBeVisible();

    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByTestId("sidebar-filter-sort-popover"), {
      key: "1",
    });
    expect(
      within(section).queryByTestId("sidebar-active-filter-chip"),
    ).not.toBeInTheDocument();
  });

  it("shows calm-state signal dot with running > unread/mentions priority and hides Mark all read when unread is 0", () => {
    const calm = renderSidebar({
      rooms: [makeRoom("room-read", 0, 0)],
    });
    const calmSection = screen
      .getByRole("button", { name: "Messages" })
      .closest("section")!;
    const calmActions = within(calmSection).getByTestId(
      "sidebar-filter-sort-trigger",
    ).parentElement!;
    expect(within(calmActions).getAllByRole("button")).toHaveLength(2);
    expect(
      screen.queryByRole("button", { name: "Mark all Rooms as read" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("sidebar-filter-signal-dot"),
    ).not.toBeInTheDocument();
    calm.unmount();

    // Mentions only -> info/blue signal dot.
    const mentionsView = renderSidebar({
      rooms: [makeRoom("room-mention", 0, 1)],
    });
    expect(screen.getByTestId("sidebar-filter-signal-dot")).toHaveAttribute(
      "data-signal-tone",
      "unread",
    );
    // Switching away from All hides the calm-state signal dot because the active chip is visible.
    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    fireEvent.click(
      within(screen.getByTestId("sidebar-filter-sort-popover")).getByRole(
        "menuitemradio",
        { name: "Mentions (1)" },
      ),
    );
    expect(
      screen.queryByTestId("sidebar-filter-signal-dot"),
    ).not.toBeInTheDocument();
    mentionsView.unmount();

    // Running takes priority over unread -> green running dot.
    const runningRoom = makeRoom("room-busy", 0, 0);
    renderSidebar({
      rooms: [runningRoom, makeRoom("room-unread", 3, 0)],
      runningRoomIds: [runningRoom.id],
    });
    expect(screen.getByTestId("sidebar-filter-signal-dot")).toHaveAttribute(
      "data-signal-tone",
      "running",
    );
  });

  it("resets active chip with stopPropagation and never triggers parent collapse handlers", () => {
    const parentClick = vi.fn();
    const openMenu = vi.fn();
    const reset = vi.fn();

    render(
      <div onClick={parentClick} role="presentation">
        <SidebarActiveFilterChip
          count={3}
          menuOpen={false}
          mode="running"
          onOpenMenu={openMenu}
          onReset={reset}
        />
      </div>,
    );

    fireEvent.click(screen.getByTestId("sidebar-active-filter-trigger"));
    expect(openMenu).toHaveBeenCalledTimes(1);
    expect(parentClick).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("sidebar-active-filter-reset"));
    expect(reset).toHaveBeenCalledTimes(1);
    expect(parentClick).not.toHaveBeenCalled();
  });

  it("links Filter & sort selections with live counts and preserves New section action", () => {
    const onFilter = vi.fn();
    const onSort = vi.fn();
    const onNewSection = vi.fn();

    render(
      <SidebarFilterSortMenu
        counts={{ mentions: 1, running: 2, unread: 4 }}
        filterMode="all"
        onChangeFilterMode={onFilter}
        onChangeSortMode={onSort}
        onCreateSection={onNewSection}
        sortMode="default"
      />,
    );

    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    const popover = screen.getByTestId("sidebar-filter-sort-popover");
    expect(
      within(popover).getByTestId("filter-option-running-count"),
    ).toHaveTextContent("2");
    fireEvent.click(
      within(popover).getByRole("menuitemradio", { name: "Manual order" }),
    );
    expect(onSort).toHaveBeenCalledWith("manual");

    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    fireEvent.click(
      within(screen.getByTestId("sidebar-filter-sort-popover")).getByRole(
        "menuitem",
        { name: "New section" },
      ),
    );
    expect(onNewSection).toHaveBeenCalledTimes(1);
  });
});

describe("Room navigation unread filter", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  /** The away recap names the same Rooms, so row queries stay inside the list. */
  function messagesSection() {
    return screen.getByRole("button", { name: "Messages" }).closest("section")!;
  }

  function filterSortTrigger() {
    return within(messagesSection()).getByTestId("sidebar-filter-sort-trigger");
  }

  function openFilterSortPopover() {
    if (!screen.queryByTestId("sidebar-filter-sort-popover")) {
      fireEvent.click(filterSortTrigger());
    }
    return screen.getByTestId("sidebar-filter-sort-popover");
  }

  function filterRadio(name: RegExp | string) {
    return within(openFilterSortPopover()).getByRole("menuitemradio", { name });
  }

  it("keeps unread Rooms and the active Room via the Filter & sort popover, and remembers the choice", () => {
    renderSidebar({
      accountId: "account-a",
      activeRoomId: "room-active",
      rooms: [
        makeRoom("room-active", 0, 0),
        makeRoom("room-unread", 2, 0),
        makeRoom("room-mentioned", 0, 1),
        makeRoom("room-read", 0, 0),
      ],
    });
    // Calm default omits any permanent segmented filter bar or header chip.
    expect(
      within(messagesSection()).queryByRole("group", { name: "Room filter" }),
    ).not.toBeInTheDocument();
    expect(
      within(messagesSection()).queryByTestId("sidebar-active-filter-chip"),
    ).not.toBeInTheDocument();
    expect(
      within(messagesSection()).getByRole("button", { name: "Create chat" }),
    ).toBeVisible();
    expect(
      within(messagesSection()).getByRole("link", { name: "room-read" }),
    ).toBeVisible();

    expect(filterRadio("All")).toHaveAttribute("aria-checked", "true");
    const unreadOption = filterRadio("Unread (2)");
    expect(unreadOption).toHaveAttribute("aria-checked", "false");
    fireEvent.click(unreadOption);

    expect(
      screen.queryByTestId("sidebar-filter-sort-popover"),
    ).not.toBeInTheDocument();
    const activeChip = within(messagesSection()).getByTestId(
      "sidebar-active-filter-chip",
    );
    expect(activeChip).toHaveTextContent("Unread");
    expect(
      within(activeChip).getByTestId("sidebar-active-filter-count"),
    ).toHaveTextContent("2");
    for (const name of ["room-active", "room-unread", "room-mentioned"]) {
      expect(
        within(messagesSection()).getByRole("link", { name }),
      ).toBeVisible();
    }
    expect(
      within(messagesSection()).queryByRole("link", { name: "room-read" }),
    ).not.toBeInTheDocument();
    expect(localStorage.getItem("room-unread-filter.v1:account-a")).toBe(
      '"unread"',
    );

    // One-click reset returns to All without collapsing Messages or opening the popover.
    fireEvent.click(
      within(activeChip).getByTestId("sidebar-active-filter-reset"),
    );

    expect(
      within(messagesSection()).queryByTestId("sidebar-active-filter-chip"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("sidebar-filter-sort-popover"),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Messages" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(
      within(messagesSection()).getByRole("link", { name: "room-read" }),
    ).toBeVisible();
    expect(localStorage.getItem("room-unread-filter.v1:account-a")).toBeNull();
  });

  it("keeps only Rooms with unread mentions in Mentions mode", () => {
    renderSidebar({
      accountId: "account-a",
      activeRoomId: "room-active",
      rooms: [
        makeRoom("room-active", 0, 0),
        makeRoom("room-mentioned", 2, 1),
        makeRoom("room-unread", 3, 0),
        makeRoom("room-read", 0, 0),
      ],
    });
    fireEvent.click(filterRadio("Mentions (1)"));

    expect(
      within(messagesSection()).getByTestId("sidebar-active-filter-chip"),
    ).toHaveAttribute("data-filter-mode", "mentions");
    expect(
      within(messagesSection()).getByRole("link", { name: "room-active" }),
    ).toBeVisible();
    expect(
      within(messagesSection()).getByRole("link", { name: "room-mentioned" }),
    ).toBeVisible();
    expect(
      within(messagesSection()).queryByRole("link", { name: "room-unread" }),
    ).not.toBeInTheDocument();
    expect(
      within(messagesSection()).queryByRole("link", { name: "room-read" }),
    ).not.toBeInTheDocument();
    expect(localStorage.getItem("room-unread-filter.v1:account-a")).toBe(
      '"mentions"',
    );
    // Filtering the rows leaves the unread counts and the recap alone.
    expect(
      within(
        within(messagesSection()).getByRole("link", { name: "room-mentioned" }),
      ).getByTitle("1 unread mention"),
    ).toBeVisible();
    expect(
      screen.getByRole("region", { name: translate(roomList.awayRecapTitle) }),
    ).toBeVisible();
  });

  it("restores the old boolean choice and the mentions choice", () => {
    localStorage.setItem("room-unread-filter.v1:account-a", "true");
    const legacy = renderSidebar({
      accountId: "account-a",
      activeRoomId: "room-active",
      rooms: [makeRoom("room-active", 0, 0), makeRoom("room-read", 0, 0)],
    });

    expect(
      within(messagesSection()).getByTestId("sidebar-active-filter-chip"),
    ).toHaveAttribute("data-filter-mode", "unread");
    expect(filterRadio("Unread")).toHaveAttribute("aria-checked", "true");
    expect(
      within(messagesSection()).queryByRole("link", { name: "room-read" }),
    ).not.toBeInTheDocument();
    legacy.unmount();

    localStorage.setItem(
      "room-unread-filter.v1:account-a",
      JSON.stringify("mentions"),
    );
    renderSidebar({
      accountId: "account-a",
      rooms: [makeRoom("room-mentioned", 0, 1), makeRoom("room-unread", 2, 0)],
    });

    expect(
      within(messagesSection()).getByTestId("sidebar-active-filter-chip"),
    ).toHaveAttribute("data-filter-mode", "mentions");
    expect(filterRadio("Mentions (1)")).toHaveAttribute("aria-checked", "true");
    expect(
      within(messagesSection()).getByRole("link", { name: "room-mentioned" }),
    ).toBeVisible();
    expect(
      within(messagesSection()).queryByRole("link", { name: "room-unread" }),
    ).not.toBeInTheDocument();
  });

  it("explains an empty unread filter and shows every Room again", () => {
    renderSidebar({ rooms: [makeRoom("room-read", 0, 0)] });
    fireEvent.click(filterRadio("Unread"));

    expect(
      within(messagesSection()).getByText("No unread Rooms"),
    ).toBeVisible();
    expect(
      within(messagesSection()).queryByRole("link", { name: "room-read" }),
    ).not.toBeInTheDocument();

    fireEvent.click(
      within(messagesSection()).getByRole("button", { name: "Show all Rooms" }),
    );

    expect(
      within(messagesSection()).getByRole("link", { name: "room-read" }),
    ).toBeVisible();
    expect(
      within(messagesSection()).queryByText("No unread Rooms"),
    ).not.toBeInTheDocument();
    expect(
      within(messagesSection()).queryByTestId("sidebar-active-filter-chip"),
    ).not.toBeInTheDocument();
  });

  it("explains an empty mentions filter and shows every Room again", () => {
    renderSidebar({ rooms: [makeRoom("room-unread", 3, 0)] });
    fireEvent.click(filterRadio("Mentions"));

    expect(
      within(messagesSection()).getByText("No unread mentions"),
    ).toBeVisible();
    expect(
      within(messagesSection()).queryByRole("link", { name: "room-unread" }),
    ).not.toBeInTheDocument();

    fireEvent.click(
      within(messagesSection()).getByRole("button", { name: "Show all Rooms" }),
    );

    expect(
      within(messagesSection()).getByRole("link", { name: "room-unread" }),
    ).toBeVisible();
    expect(
      within(messagesSection()).queryByText("No unread mentions"),
    ).not.toBeInTheDocument();
    expect(
      within(messagesSection()).queryByTestId("sidebar-active-filter-chip"),
    ).not.toBeInTheDocument();
  });

  it("turns the filter off when another surface clears this browser's preferences", () => {
    localStorage.setItem("room-unread-filter.v1:account-a", "true");
    renderSidebar({
      accountId: "account-a",
      rooms: [makeRoom("room-read", 0, 0)],
    });

    expect(
      within(messagesSection()).getByTestId("sidebar-active-filter-chip"),
    ).toHaveAttribute("data-filter-mode", "unread");
    expect(
      within(messagesSection()).queryByRole("link", { name: "room-read" }),
    ).not.toBeInTheDocument();

    act(() => clearRoomUnreadFilter());

    expect(
      within(messagesSection()).queryByTestId("sidebar-active-filter-chip"),
    ).not.toBeInTheDocument();
    expect(
      within(messagesSection()).getByRole("link", { name: "room-read" }),
    ).toBeVisible();
  });

  it("shows every Room when the stored choice cannot be parsed", () => {
    localStorage.setItem("room-unread-filter.v1:account-a", "{not json");
    renderSidebar({
      accountId: "account-a",
      rooms: [makeRoom("room-read", 0, 0)],
    });

    expect(
      within(messagesSection()).queryByTestId("sidebar-active-filter-chip"),
    ).not.toBeInTheDocument();
    expect(
      within(messagesSection()).getByRole("link", { name: "room-read" }),
    ).toBeVisible();
  });

  it("exposes a localized accessible name for the helper grouping role=group in en and zh-CN", async () => {
    const onChangeHelperGrouping = vi.fn();
    render(
      <SidebarFilterSortMenu
        counts={{ mentions: 0, running: 0, unread: 0 }}
        filterMode="all"
        helperGrouping="default"
        onChangeFilterMode={() => undefined}
        onChangeHelperGrouping={onChangeHelperGrouping}
        onChangeSortMode={() => undefined}
        onCreateSection={() => undefined}
        open
        sortMode="default"
      />,
    );

    const popover = screen.getByTestId("sidebar-filter-sort-popover");
    const enGroup = within(popover).getByRole("group", { name: "Helper view" });
    expect(enGroup).toBeVisible();
    expect(
      within(enGroup).getByRole("menuitemradio", { name: "Default order" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      within(enGroup).getByRole("menuitemradio", { name: "By purpose" }),
    ).toBeVisible();
    expect(
      within(enGroup).getByRole("menuitemradio", { name: "By computer" }),
    ).toBeVisible();

    try {
      await act(() => setLanguage("zh-CN"));
      const zhGroup = within(popover).getByRole("group", {
        name: zhCN.helpers.viewGroupingLabel,
      });
      expect(zhGroup).toBeVisible();
      const byPurpose = within(zhGroup).getByRole("menuitemradio", {
        name: zhCN.helpers.groupByPurpose,
      });
      fireEvent.click(byPurpose);
      expect(onChangeHelperGrouping).toHaveBeenCalledWith("purpose");
    } finally {
      await act(() => setLanguage("en"));
    }
  });
});
