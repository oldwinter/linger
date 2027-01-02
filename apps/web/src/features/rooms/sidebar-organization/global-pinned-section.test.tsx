// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { StrictMode, type ReactNode, useState } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";

import { RoomSecondaryNavigation } from "../room-secondary-navigation";
import { clearSidebarStreamPreferences } from "../sidebar-stream-lingerx/sidebar-stream-storage";
import {
  buildGlobalPinnedEntries,
  isCustomSectionPinned,
  isPinnedCustomSectionKey,
  parsePinnedCustomSectionId,
  reorderGlobalPinnedEntries,
  toggleCustomSectionPinned,
} from "./global-pinned-lingerx";
import {
  buildSidebarSections,
  customSectionKey,
  deleteCustomSection,
} from "./sidebar-organization";
import {
  clearRoomSidebarOrganization,
  DEFAULT_SIDEBAR_ORGANIZATION,
  readRoomSidebarOrganization,
  writeRoomSidebarOrganization,
} from "./sidebar-organization-storage";

function makeOfflineRuntime(): TeamHubRuntime {
  return {
    client: {} as TeamHubRuntime["client"],
    events: {} as TeamHubRuntime["events"],
    runStatuses: {} as TeamHubRuntime["runStatuses"],
  };
}

function Providers({ children }: { readonly children: ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false } },
      }),
  );
  const [runtime] = useState(makeOfflineRuntime);
  return (
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>{children}</MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </StrictMode>
  );
}

function makeRoom(
  id: string,
  name: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    created_at: "2026-12-20T09:00:00Z",
    created_by: {
      display_name: "Alice",
      id: "actor-alice",
      kind: "human",
      tenant_id: "tenant-a",
    },
    id,
    kind: "room",
    latest_room_seq: 4,
    name,
    read_through_room_seq: 4,
    tenant_id: "tenant-a",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-20T10:00:00Z",
    ...overrides,
  };
}

function makeAgent(
  id: string,
  name: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return makeRoom(id, name, {
    direct_peer: {
      display_name: name,
      id: `actor-${id}`,
      kind: "agent",
      tenant_id: "tenant-a",
    },
    direct_peer_active: true,
    kind: "direct",
    ...overrides,
  });
}

function makeDataTransfer(payload: string) {
  const store = new Map<string, string>([
    ["application/x-linger-room-id", payload],
    ["text/plain", payload],
  ]);
  return {
    dropEffect: "move",
    effectAllowed: "move",
    getData: (type: string) => store.get(type) ?? "",
    setData: (type: string, value: string) => {
      store.set(type, value);
    },
  };
}

describe("global-pinned-lingerx pure helpers", () => {
  it("parses custom section pin keys, toggles pinnedOrder cleanly, and prunes orphan keys on delete", () => {
    expect(isPinnedCustomSectionKey("custom:sec-1")).toBe(true);
    expect(isPinnedCustomSectionKey("custom:")).toBe(false);
    expect(isPinnedCustomSectionKey("room-1")).toBe(false);
    expect(parsePinnedCustomSectionId("custom:sec-1")).toBe("sec-1");
    expect(parsePinnedCustomSectionId("room-1")).toBeNull();

    const baseOrg = {
      ...DEFAULT_SIDEBAR_ORGANIZATION,
      customSections: [
        { id: "sec-ops", name: "Ops Squad", roomIds: ["r-ops"] },
      ],
      pinnedOrder: ["r-group"],
    };

    expect(isCustomSectionPinned(baseOrg, "sec-ops")).toBe(false);
    // Ignoring non-existent section ID is a safe no-op.
    expect(toggleCustomSectionPinned(baseOrg, "missing-sec")).toBe(baseOrg);

    const pinned = toggleCustomSectionPinned(baseOrg, "sec-ops");
    expect(isCustomSectionPinned(pinned, "sec-ops")).toBe(true);
    expect(pinned.pinnedOrder).toEqual(["custom:sec-ops", "r-group"]);

    // Deleting a pinned custom section removes its key from pinnedOrder with zero orphans.
    const afterDelete = deleteCustomSection(pinned, "sec-ops");
    expect(afterDelete.customSections).toEqual([]);
    expect(afterDelete.pinnedOrder).toEqual(["r-group"]);

    // Unpinning restores pinnedOrder cleanly.
    const unpinned = toggleCustomSectionPinned(pinned, "sec-ops");
    expect(isCustomSectionPinned(unpinned, "sec-ops")).toBe(false);
    expect(unpinned.pinnedOrder).toEqual(["r-group"]);
  });

  it("skips pinned custom sections in lower buildSidebarSections and reorders cross-type entries in pinnedOrder", () => {
    const pinnedGroup = makeRoom("r-group", "Launch Room", {
      pinned_at: "2026-12-20T09:00:00Z",
    });
    const pinnedAgent = makeAgent("r-agent", "Review Agent", {
      pinned_at: "2026-12-20T08:00:00Z",
    });
    const memberRoom = makeRoom("r-member", "Ops Checklist");
    const looseRoom = makeRoom("r-loose", "General Chat");

    const org = {
      ...DEFAULT_SIDEBAR_ORGANIZATION,
      customSections: [
        { id: "sec-ops", name: "Ops Squad", roomIds: [memberRoom.id] },
      ],
      pinnedOrder: [
        pinnedGroup.id,
        customSectionKey("sec-ops"),
        pinnedAgent.id,
      ],
    };

    const lowerSections = buildSidebarSections({
      activeActivityRoomIds: new Set(),
      filterMode: "all",
      organization: org,
      rooms: [pinnedGroup, pinnedAgent, memberRoom, looseRoom],
      runningRoomIds: new Set(),
      runningTasksByRoom: new Map(),
    });
    expect(lowerSections.some((s) => s.id === "custom:sec-ops")).toBe(false);

    const entries = buildGlobalPinnedEntries({
      activeActivityRoomIds: new Set(),
      filterMode: "all",
      organization: org,
      rooms: [pinnedGroup, pinnedAgent, memberRoom, looseRoom],
      runningRoomIds: new Set(),
      runningTasksByRoom: new Map(),
    });
    expect(entries.map((entry) => entry.key)).toEqual([
      "r-group",
      "custom:sec-ops",
      "r-agent",
    ]);

    const reordered = reorderGlobalPinnedEntries(org, {
      allVisibleUnpinnedIds: [looseRoom.id],
      entryKeys: entries.map((entry) => entry.key),
      position: "after",
      sourceKey: "custom:sec-ops",
      targetKey: "r-agent",
    });
    expect(reordered.switchedToManual).toBe(false);
    expect(reordered.organization.pinnedOrder).toEqual([
      "r-group",
      "r-agent",
      "custom:sec-ops",
    ]);
  });
});

describe("GlobalPinnedSection in RoomSecondaryNavigation (StrictMode)", () => {
  beforeEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    clearSidebarStreamPreferences();
    clearRoomSidebarOrganization();
    await act(() => setLanguage("en"));
  });

  afterEach(async () => {
    await act(() => setLanguage("en"));
  });

  it("returns null (0px, zero empty-state banner) when nothing is pinned", () => {
    const roomA = makeRoom("r-1", "General");
    render(
      <Providers>
        <RoomSecondaryNavigation
          accountId="acct-empty"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[roomA]}
          tenant={{
            created_at: "2026-12-20T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </Providers>,
    );

    expect(
      screen.queryByTestId("sidebar-global-pinned-section"),
    ).not.toBeInTheDocument();
  });

  it("renders cross-type pinned entries in pinnedOrder, supports expand/collapse, drag reorder, rejects invalid section drops, and updates Customize counts", async () => {
    const pinnedGroup = makeRoom("r-group", "Release Room", {
      pinned_at: "2026-12-20T09:00:00Z",
    });
    const pinnedAgent = makeAgent("r-agent", "Build Agent", {
      pinned_at: "2026-12-20T08:00:00Z",
    });
    const folderRoom = makeRoom("r-folder-1", "Deploy Notes");
    const unpinnedGroup = makeRoom("r-loose", "Watercooler");

    writeRoomSidebarOrganization("acct-mix", {
      collapsedSections: {},
      customSections: [
        { id: "sec-dev", name: "Core Dev", roomIds: [folderRoom.id] },
      ],
      manualOrder: [],
      pinnedOrder: [
        pinnedGroup.id,
        customSectionKey("sec-dev"),
        pinnedAgent.id,
      ],
      sortMode: "default",
    });

    const { container } = render(
      <Providers>
        <RoomSecondaryNavigation
          accountId="acct-mix"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[pinnedGroup, pinnedAgent, folderRoom, unpinnedGroup]}
          tenant={{
            created_at: "2026-12-20T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </Providers>,
    );

    const pinnedSection = screen.getByTestId("sidebar-global-pinned-section");
    expect(pinnedSection).toBeVisible();

    // Order matches pinnedOrder: Group Room -> Custom Section -> Agent.
    const entryNodes = Array.from(
      pinnedSection.querySelectorAll<HTMLElement>("[data-pinned-entry-key]"),
    );
    expect(entryNodes.map((n) => n.dataset.pinnedEntryKey)).toEqual([
      "r-group",
      "custom:sec-dev",
      "r-agent",
    ]);

    // Subtle type cues present for all 3 entry types; zero duplicate regular section below.
    expect(
      within(pinnedSection).getByTestId("pinned-type-cue-group"),
    ).toBeVisible();
    expect(
      within(pinnedSection).getByTestId("pinned-type-cue-agent"),
    ).toBeVisible();
    expect(
      within(pinnedSection).getByTestId("pinned-type-cue-custom_section"),
    ).toBeVisible();
    expect(
      container.querySelectorAll('[data-section-header="custom:sec-dev"]'),
    ).toHaveLength(1);
    expect(screen.getAllByRole("link", { name: "Deploy Notes" })).toHaveLength(
      1,
    );

    // Expand/collapse uses existing collapsedSections["custom:sec-dev"].
    const folderToggle = screen.getByTestId(
      "pinned-custom-section-toggle-sec-dev",
    );
    expect(folderToggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(folderToggle);
    expect(folderToggle).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByTestId("pinned-custom-section-body-sec-dev"),
    ).not.toBeInTheDocument();
    expect(
      readRoomSidebarOrganization("acct-mix").collapsedSections[
        "custom:sec-dev"
      ],
    ).toBe(true);
    fireEvent.click(folderToggle);
    expect(
      screen.getByTestId("pinned-custom-section-body-sec-dev"),
    ).toBeVisible();

    // Cross-type drag reorder: drag pinned custom section after pinned Agent.
    const pinnedFolderHeader = container.querySelector<HTMLElement>(
      '[data-section-header="custom:sec-dev"]',
    )!;
    const pinnedAgentRow = container.querySelector<HTMLElement>(
      `[data-room-row="${pinnedAgent.id}"]`,
    )!;
    pinnedAgentRow.getBoundingClientRect = () => ({
      bottom: 106,
      height: 56,
      left: 0,
      right: 240,
      toJSON: () => ({}),
      top: 50,
      width: 240,
      x: 0,
      y: 50,
    });
    const sectionTransfer = makeDataTransfer("custom:sec-dev");
    fireEvent.dragStart(pinnedFolderHeader, { dataTransfer: sectionTransfer });
    const dragOverEvt = createEvent.dragOver(pinnedAgentRow);
    Object.defineProperty(dragOverEvt, "clientY", { value: 100 });
    Object.defineProperty(dragOverEvt, "dataTransfer", {
      value: sectionTransfer,
    });
    fireEvent(pinnedAgentRow, dragOverEvt);
    const dropEvt = createEvent.drop(pinnedAgentRow);
    Object.defineProperty(dropEvt, "clientY", { value: 100 });
    Object.defineProperty(dropEvt, "dataTransfer", {
      value: sectionTransfer,
    });
    fireEvent(pinnedAgentRow, dropEvt);
    fireEvent.dragEnd(pinnedFolderHeader);

    const reorderedNodes = Array.from(
      screen
        .getByTestId("sidebar-global-pinned-section")
        .querySelectorAll<HTMLElement>("[data-pinned-entry-key]"),
    );
    expect(reorderedNodes.map((n) => n.dataset.pinnedEntryKey)).toEqual([
      "r-group",
      "r-agent",
      "custom:sec-dev",
    ]);

    // Dropping a pinned custom section onto a regular group row is strictly forbidden.
    const looseRow = container.querySelector<HTMLElement>(
      `[data-room-row="${unpinnedGroup.id}"]`,
    )!;
    const beforeOrg = readRoomSidebarOrganization("acct-mix");
    fireEvent.dragStart(pinnedFolderHeader, { dataTransfer: sectionTransfer });
    fireEvent.dragOver(looseRow, { dataTransfer: sectionTransfer });
    fireEvent.drop(looseRow, { dataTransfer: sectionTransfer });
    fireEvent.dragEnd(pinnedFolderHeader);
    expect(readRoomSidebarOrganization("acct-mix")).toEqual(beforeOrg);

    // Dropping an unpinned Room onto the pinned custom section assigns it to that folder.
    const looseTransfer = makeDataTransfer(unpinnedGroup.id);
    fireEvent.dragStart(looseRow, { dataTransfer: looseTransfer });
    fireEvent.dragOver(pinnedFolderHeader, { dataTransfer: looseTransfer });
    fireEvent.drop(pinnedFolderHeader, { dataTransfer: looseTransfer });
    fireEvent.dragEnd(looseRow);
    expect(
      readRoomSidebarOrganization("acct-mix").customSections[0]?.roomIds,
    ).toContain(unpinnedGroup.id);

    // Customize popover reports builtinCounts.pinned = 3 (Group + Agent + Custom Section).
    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    fireEvent.click(screen.getByTestId("sidebar-customize-sections-trigger"));
    const popover = await screen.findByTestId(
      "customize-sidebar-sections-popover",
    );
    expect(
      within(popover).getByTestId("customize-section-toggle-pinned"),
    ).toHaveTextContent("3");
  });

  it("supports right-click CustomSectionContextMenu with voiceRisk='never' ONLY on Delete, unpinning cleanly, and resets menu on tenant/account switch", () => {
    const folderRoom = makeRoom("r-folder-1", "Ops Notes");
    writeRoomSidebarOrganization("acct-ctx", {
      collapsedSections: {},
      customSections: [
        { id: "sec-ops", name: "Ops Squad", roomIds: [folderRoom.id] },
      ],
      manualOrder: [],
      pinnedOrder: [customSectionKey("sec-ops")],
      sortMode: "default",
    });

    const { container, rerender } = render(
      <Providers>
        <RoomSecondaryNavigation
          accountId="acct-ctx"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[folderRoom]}
          tenant={{
            created_at: "2026-12-20T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </Providers>,
    );

    const pinnedHeader = container.querySelector<HTMLElement>(
      '[data-section-header="custom:sec-ops"]',
    )!;
    fireEvent.contextMenu(pinnedHeader, { clientX: 80, clientY: 120 });

    const menu = screen.getByTestId("custom-section-context-menu");
    expect(menu).toBeVisible();
    const unpinItem = within(menu).getByTestId("custom-section-action-unpin");
    const deleteItem = within(menu).getByTestId("custom-section-action-delete");
    expect(unpinItem).not.toHaveAttribute("data-voice-risk", "never");
    expect(deleteItem).toHaveAttribute("data-voice-risk", "never");

    // Switching tenant cleanly dismisses the open custom section context menu.
    rerender(
      <Providers>
        <RoomSecondaryNavigation
          accountId="acct-ctx"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[folderRoom]}
          tenant={{
            created_at: "2026-12-20T09:00:00Z",
            id: "tenant-b",
            name: "Southstar",
          }}
        />
      </Providers>,
    );
    expect(
      screen.queryByTestId("custom-section-context-menu"),
    ).not.toBeInTheDocument();

    // Switch back to tenant-a, reopen menu, and unpin cleanly.
    rerender(
      <Providers>
        <RoomSecondaryNavigation
          accountId="acct-ctx"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[folderRoom]}
          tenant={{
            created_at: "2026-12-20T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </Providers>,
    );
    fireEvent.contextMenu(
      container.querySelector<HTMLElement>(
        '[data-section-header="custom:sec-ops"]',
      )!,
      { clientX: 80, clientY: 120 },
    );
    fireEvent.click(
      within(screen.getByTestId("custom-section-context-menu")).getByTestId(
        "custom-section-action-unpin",
      ),
    );
    expect(
      screen.queryByTestId("sidebar-global-pinned-section"),
    ).not.toBeInTheDocument();
    expect(readRoomSidebarOrganization("acct-ctx").pinnedOrder).toEqual([]);
    // Unpinned custom section remains in lower regular list with its room intact.
    expect(screen.getByText("Ops Squad")).toBeVisible();
    expect(screen.getByRole("link", { name: "Ops Notes" })).toBeVisible();
  });

  it("renders unified top Pinned section in Status view (even under running-first) with zero duplicate links and clean zh-CN copy", async () => {
    await act(() => setLanguage("zh-CN"));

    const pinnedGroup = makeRoom("r-pin-g", "Launch Room", {
      pinned_at: "2026-12-20T09:00:00Z",
      unread_message_count: 2,
    });
    const pinnedAgent = makeAgent("r-pin-a", "Review Agent", {
      pinned_at: "2026-12-20T08:00:00Z",
    });
    const folderMember = makeRoom("r-folder-m", "Checklist Room", {
      unread_message_count: 1,
    });
    const unpinnedIdle = makeRoom("r-idle", "Backlog Room");

    writeRoomSidebarOrganization("acct-status", {
      collapsedSections: {},
      customSections: [
        { id: "sec-launch", name: "Launch Kit", roomIds: [folderMember.id] },
      ],
      manualOrder: [],
      pinnedOrder: [
        pinnedGroup.id,
        customSectionKey("sec-launch"),
        pinnedAgent.id,
      ],
      sortMode: "running-first",
    });

    render(
      <Providers>
        <RoomSecondaryNavigation
          accountId="acct-status"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[pinnedGroup, pinnedAgent, folderMember, unpinnedIdle]}
          runningRoomIds={[pinnedGroup.id]}
          tenant={{
            created_at: "2026-12-20T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </Providers>,
    );

    // Switch to Status view.
    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    fireEvent.click(screen.getByTestId("sidebar-view-mode-status"));

    const topPinned = screen.getByTestId("sidebar-global-pinned-section");
    const stream = screen.getByTestId("sidebar-status-grouped-stream");
    expect(topPinned).toBeVisible();
    expect(stream).toBeVisible();

    // Chinese type cues are localized cleanly per glossary.
    expect(
      within(topPinned).getByTestId("pinned-type-cue-group"),
    ).toHaveTextContent("\u7fa4\u7ec4 Room");
    expect(
      within(topPinned).getByTestId("pinned-type-cue-agent"),
    ).toHaveTextContent("Agent");
    expect(
      within(topPinned).getByTestId("pinned-type-cue-custom_section"),
    ).toHaveTextContent("\u5206\u7ec4");

    // Every pinned Room (even while running!) and expanded folder member appears ONCE.
    expect(screen.getAllByRole("link", { name: "Launch Room" })).toHaveLength(
      1,
    );
    expect(screen.getAllByRole("link", { name: "Review Agent" })).toHaveLength(
      1,
    );
    expect(
      screen.getAllByRole("link", { name: "Checklist Room" }),
    ).toHaveLength(1);
    expect(within(stream).queryByText("Launch Room")).not.toBeInTheDocument();
    expect(
      within(stream).queryByText("Checklist Room"),
    ).not.toBeInTheDocument();
    expect(within(stream).getByText("Backlog Room")).toBeVisible();

    // Collapsing the pinned custom section surfaces its member in status buckets with zero duplicates.
    fireEvent.click(
      screen.getByTestId("pinned-custom-section-toggle-sec-launch"),
    );
    expect(
      screen.getAllByRole("link", { name: "Checklist Room" }),
    ).toHaveLength(1);
    expect(within(stream).getByText("Checklist Room")).toBeVisible();
  });
});
