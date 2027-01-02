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

import { voiceRiskyTarget } from "@/features/rooms/chat/voice-mode/voice-ui-bridge";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";

import { RoomSecondaryNavigation } from "../room-secondary-navigation";
import { clearSidebarStreamPreferences } from "../sidebar-stream-lingerx/sidebar-stream-storage";
import { customSectionKey } from "./sidebar-organization";
import {
  clearRoomSidebarOrganization,
  readRoomSidebarOrganization,
  writeRoomSidebarOrganization,
} from "./sidebar-organization-storage";
import { CUSTOM_SECTION_DRAG_MIME } from "./use-sidebar-drag-drop";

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

function makeCustomSectionTransfer(sectionId: string) {
  const store = new Map<string, string>([
    [CUSTOM_SECTION_DRAG_MIME, sectionId],
  ]);
  return {
    dropEffect: "move",
    effectAllowed: "move",
    getData: (type: string) => store.get(type) ?? "",
    setData: (type: string, value: string) => {
      store.set(type, value);
    },
    get types() {
      return [...store.keys()];
    },
  };
}

function makeRoomTransfer(roomId: string) {
  const store = new Map<string, string>([
    ["application/x-linger-room-id", roomId],
    ["text/plain", roomId],
  ]);
  return {
    dropEffect: "move",
    effectAllowed: "move",
    getData: (type: string) => store.get(type) ?? "",
    setData: (type: string, value: string) => {
      store.set(type, value);
    },
    get types() {
      return [...store.keys()];
    },
  };
}

function mockHeaderRect(element: HTMLElement, top: number, height = 28) {
  element.getBoundingClientRect = () => ({
    bottom: top + height,
    height,
    left: 0,
    right: 240,
    toJSON: () => ({}),
    top,
    width: 240,
    x: 0,
    y: top,
  });
}

function getRenderedCustomSectionIds(container: HTMLElement): string[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      '[data-sidebar-section^="custom:"]',
    ),
  ).map((node) => node.dataset.sidebarSection!.replace(/^custom:/, ""));
}

describe("Sidebar custom group drag-to-reorder", () => {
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

  it("reorders custom groups up and down via drag-and-drop, shows drop indicators, persists across remount, and keeps sortMode untouched", () => {
    const pinnedRoom = makeRoom("r-pin", "Command Center", {
      pinned_at: "2026-12-20T09:00:00Z",
    });
    const lifeRoom = makeRoom("r-life", "Weekend Plans");
    const teamRoom = makeRoom("r-team", "Design Sync");
    const agentRoom = makeRoom("r-agent", "Quality Reviewer");

    writeRoomSidebarOrganization("acct-drag", {
      collapsedSections: {
        [customSectionKey("sec-life")]: true,
        [customSectionKey("sec-team")]: true,
        [customSectionKey("sec-agents")]: true,
      },
      customSections: [
        { id: "sec-life", name: "Daily Life", roomIds: [lifeRoom.id] },
        { id: "sec-team", name: "Team Groups", roomIds: [teamRoom.id] },
        { id: "sec-agents", name: "Focus Agents", roomIds: [agentRoom.id] },
      ],
      manualOrder: [],
      pinnedOrder: [pinnedRoom.id],
      sortMode: "default",
    });

    const renderNav = () =>
      render(
        <Providers>
          <RoomSecondaryNavigation
            accountId="acct-drag"
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={[pinnedRoom, lifeRoom, teamRoom, agentRoom]}
            tenant={{
              created_at: "2026-12-20T09:00:00Z",
              id: "tenant-a",
              name: "Northstar",
            }}
          />
        </Providers>,
      );

    const firstRender = renderNav();
    const { container } = firstRender;
    expect(getRenderedCustomSectionIds(container)).toEqual([
      "sec-life",
      "sec-team",
      "sec-agents",
    ]);

    // Fixed system section Pinned is NOT draggable and has no custom drag handle.
    const pinnedHeader = container.querySelector<HTMLElement>(
      '[data-section-header="pinned"]',
    )!;
    expect(pinnedHeader).not.toHaveAttribute("draggable", "true");
    expect(
      pinnedHeader.querySelector("[data-custom-section-drag-handle]"),
    ).toBeNull();

    // Custom section headers are draggable and show subtle drag handles.
    const lifeHeader = container.querySelector<HTMLElement>(
      '[data-section-header="custom:sec-life"]',
    )!;
    const agentsHeader = container.querySelector<HTMLElement>(
      '[data-section-header="custom:sec-agents"]',
    )!;
    expect(lifeHeader).toHaveAttribute("draggable", "true");
    expect(agentsHeader).toHaveAttribute("draggable", "true");
    expect(
      lifeHeader.querySelector('[data-custom-section-drag-handle="sec-life"]'),
    ).toBeInTheDocument();

    // Drag Focus Agents above Daily Life (top half -> "before").
    mockHeaderRect(lifeHeader, 100, 28);
    const upTransfer = makeCustomSectionTransfer("sec-agents");
    fireEvent.dragStart(agentsHeader, { dataTransfer: upTransfer });

    // Dragged section dims with opacity-45.
    const agentsWrapper = container.querySelector<HTMLElement>(
      '[data-sidebar-section="custom:sec-agents"]',
    )!;
    expect(agentsWrapper.className).toContain("opacity-45");

    const dragOverBefore = createEvent.dragOver(lifeHeader);
    Object.defineProperty(dragOverBefore, "clientY", { value: 104 });
    Object.defineProperty(dragOverBefore, "dataTransfer", {
      value: upTransfer,
    });
    fireEvent(lifeHeader, dragOverBefore);

    // Insertion indicator renders before target, and room-drop ring does NOT activate.
    const lifeWrapper = container.querySelector<HTMLElement>(
      '[data-sidebar-section="custom:sec-life"]',
    )!;
    expect(
      lifeWrapper.querySelector('[data-drop-indicator="before"]'),
    ).toBeInTheDocument();
    expect(lifeHeader.className).not.toContain("ring-2");

    const dropBefore = createEvent.drop(lifeHeader);
    Object.defineProperty(dropBefore, "clientY", { value: 104 });
    Object.defineProperty(dropBefore, "dataTransfer", { value: upTransfer });
    fireEvent(lifeHeader, dropBefore);
    fireEvent.dragEnd(agentsHeader);

    expect(getRenderedCustomSectionIds(container)).toEqual([
      "sec-agents",
      "sec-life",
      "sec-team",
    ]);
    // Sort mode stays "default" and collapsed state stays preserved.
    const persisted = readRoomSidebarOrganization("acct-drag");
    expect(persisted.sortMode).toBe("default");
    expect(persisted.customSections.map((s) => s.id)).toEqual([
      "sec-agents",
      "sec-life",
      "sec-team",
    ]);
    expect(persisted.collapsedSections[customSectionKey("sec-agents")]).toBe(
      true,
    );
    expect(screen.queryByTestId("manual-order-notice")).toBeNull();

    // Drag top group (Focus Agents) after bottom group (Team Groups, bottom half -> "after").
    const teamHeader = container.querySelector<HTMLElement>(
      '[data-section-header="custom:sec-team"]',
    )!;
    mockHeaderRect(teamHeader, 200, 28);
    const downTransfer = makeCustomSectionTransfer("sec-agents");
    fireEvent.dragStart(
      container.querySelector<HTMLElement>(
        '[data-section-header="custom:sec-agents"]',
      )!,
      { dataTransfer: downTransfer },
    );
    const dragOverAfter = createEvent.dragOver(teamHeader);
    Object.defineProperty(dragOverAfter, "clientY", { value: 224 });
    Object.defineProperty(dragOverAfter, "dataTransfer", {
      value: downTransfer,
    });
    fireEvent(teamHeader, dragOverAfter);

    expect(
      container.querySelector(
        '[data-sidebar-section="custom:sec-team"] > [data-drop-indicator="after"]',
      ),
    ).toBeInTheDocument();

    const dropAfter = createEvent.drop(teamHeader);
    Object.defineProperty(dropAfter, "clientY", { value: 224 });
    Object.defineProperty(dropAfter, "dataTransfer", { value: downTransfer });
    fireEvent(teamHeader, dropAfter);
    fireEvent.dragEnd(
      container.querySelector<HTMLElement>(
        '[data-section-header="custom:sec-agents"]',
      )!,
    );

    expect(getRenderedCustomSectionIds(container)).toEqual([
      "sec-life",
      "sec-team",
      "sec-agents",
    ]);

    // Move Team Groups before Daily Life, then unmount & remount to verify persistence across reload.
    mockHeaderRect(
      container.querySelector<HTMLElement>(
        '[data-section-header="custom:sec-life"]',
      )!,
      100,
      28,
    );
    const reloadTransfer = makeCustomSectionTransfer("sec-team");
    fireEvent.dragStart(
      container.querySelector<HTMLElement>(
        '[data-section-header="custom:sec-team"]',
      )!,
      { dataTransfer: reloadTransfer },
    );
    const dropReload = createEvent.drop(
      container.querySelector<HTMLElement>(
        '[data-section-header="custom:sec-life"]',
      )!,
    );
    Object.defineProperty(dropReload, "clientY", { value: 102 });
    Object.defineProperty(dropReload, "dataTransfer", {
      value: reloadTransfer,
    });
    fireEvent(
      container.querySelector<HTMLElement>(
        '[data-section-header="custom:sec-life"]',
      )!,
      dropReload,
    );
    fireEvent.dragEnd(
      container.querySelector<HTMLElement>(
        '[data-section-header="custom:sec-team"]',
      )!,
    );

    firstRender.unmount();
    const secondRender = renderNav();
    expect(getRenderedCustomSectionIds(secondRender.container)).toEqual([
      "sec-team",
      "sec-life",
      "sec-agents",
    ]);
  });

  it("coexists cleanly with room-into-group drag, expanded groups, click-to-toggle, self-drop, cancelled drag, and fixed system sections", () => {
    const pinnedRoom = makeRoom("r-pinned", "Command Center", {
      pinned_at: "2026-12-20T09:00:00Z",
    });
    const looseRoom = makeRoom("r-loose", "Watercooler");
    const remainingLooseRoom = makeRoom("r-remaining-loose", "Lobby");
    const lifeRoom = makeRoom("r-life", "Weekend Plans");
    const teamRoom = makeRoom("r-team", "Design Sync");

    writeRoomSidebarOrganization("acct-coexist", {
      collapsedSections: {},
      customSections: [
        { id: "sec-life", name: "Daily Life", roomIds: [lifeRoom.id] },
        { id: "sec-team", name: "Team Groups", roomIds: [teamRoom.id] },
      ],
      manualOrder: [],
      pinnedOrder: [pinnedRoom.id],
      sortMode: "default",
    });

    const { container } = render(
      <Providers>
        <RoomSecondaryNavigation
          accountId="acct-coexist"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[
            pinnedRoom,
            looseRoom,
            remainingLooseRoom,
            lifeRoom,
            teamRoom,
          ]}
          tenant={{
            created_at: "2026-12-20T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </Providers>,
    );

    // 1. Clicking collapse toggle still works; clicking drag handle does NOT toggle collapse.
    const lifeToggle = screen.getByRole("button", { name: "Daily Life" });
    const lifeHandle = container.querySelector<HTMLElement>(
      '[data-custom-section-drag-handle="sec-life"]',
    )!;
    expect(lifeToggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(lifeHandle);
    expect(lifeToggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(lifeToggle);
    expect(lifeToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(lifeToggle);
    expect(lifeToggle).toHaveAttribute("aria-expanded", "true");

    // 2. Dragging a Room onto a custom group header still assigns the Room and does not reorder groups.
    const looseRow = container.querySelector<HTMLElement>(
      `[data-room-row="${looseRoom.id}"]`,
    )!;
    const teamHeader = container.querySelector<HTMLElement>(
      '[data-section-header="custom:sec-team"]',
    )!;
    const roomTransfer = makeRoomTransfer(looseRoom.id);
    fireEvent.dragStart(looseRow, { dataTransfer: roomTransfer });
    fireEvent.dragOver(teamHeader, { dataTransfer: roomTransfer });
    expect(teamHeader.className).toContain("ring-2");
    expect(
      container.querySelector(
        '[data-sidebar-section^="custom:"] > [data-drop-indicator]',
      ),
    ).toBeNull();
    fireEvent.drop(teamHeader, { dataTransfer: roomTransfer });
    fireEvent.dragEnd(looseRow);

    expect(
      readRoomSidebarOrganization("acct-coexist").customSections.find(
        (s) => s.id === "sec-team",
      )?.roomIds,
    ).toContain(looseRoom.id);
    expect(getRenderedCustomSectionIds(container)).toEqual([
      "sec-life",
      "sec-team",
    ]);

    // 3. Dragging initiated from the drag handle itself bubbles to the draggable header and reorders over an expanded group body.
    const teamMemberRow = container.querySelector<HTMLElement>(
      `[data-room-row="${teamRoom.id}"]`,
    )!;
    const groupTransfer = makeCustomSectionTransfer("sec-life");
    fireEvent.dragStart(lifeHandle, { dataTransfer: groupTransfer });
    fireEvent.dragOver(teamMemberRow, { dataTransfer: groupTransfer });
    expect(
      container.querySelector(
        '[data-sidebar-section="custom:sec-team"] > [data-drop-indicator="after"]',
      ),
    ).toBeInTheDocument();
    fireEvent.drop(teamMemberRow, { dataTransfer: groupTransfer });
    fireEvent.dragEnd(lifeHandle);

    expect(getRenderedCustomSectionIds(container)).toEqual([
      "sec-team",
      "sec-life",
    ]);
    expect(
      readRoomSidebarOrganization("acct-coexist").customSections.find(
        (s) => s.id === "sec-life",
      )?.roomIds,
    ).toEqual([lifeRoom.id]);

    // 4. Self-drop and cancelled drag (dragOver indicator followed by dragEnd without drop) are no-ops and leave no lingering indicators.
    const selfTransfer = makeCustomSectionTransfer("sec-team");
    const refreshedTeamHeader = container.querySelector<HTMLElement>(
      '[data-section-header="custom:sec-team"]',
    )!;
    const refreshedLifeHeader = container.querySelector<HTMLElement>(
      '[data-section-header="custom:sec-life"]',
    )!;
    fireEvent.dragStart(refreshedTeamHeader, { dataTransfer: selfTransfer });
    fireEvent.dragOver(refreshedTeamHeader, { dataTransfer: selfTransfer });
    expect(
      container.querySelector(
        '[data-sidebar-section^="custom:"] > [data-drop-indicator]',
      ),
    ).toBeNull();
    fireEvent.drop(refreshedTeamHeader, { dataTransfer: selfTransfer });
    fireEvent.dragEnd(refreshedTeamHeader);
    expect(getRenderedCustomSectionIds(container)).toEqual([
      "sec-team",
      "sec-life",
    ]);

    mockHeaderRect(refreshedLifeHeader, 160, 28);
    const cancelTransfer = makeCustomSectionTransfer("sec-team");
    fireEvent.dragStart(refreshedTeamHeader, { dataTransfer: cancelTransfer });
    const cancelDragOver = createEvent.dragOver(refreshedLifeHeader);
    Object.defineProperty(cancelDragOver, "clientY", { value: 184 });
    Object.defineProperty(cancelDragOver, "dataTransfer", {
      value: cancelTransfer,
    });
    fireEvent(refreshedLifeHeader, cancelDragOver);
    expect(
      container.querySelector(
        '[data-sidebar-section="custom:sec-life"] > [data-drop-indicator="after"]',
      ),
    ).toBeInTheDocument();
    // End drag without firing drop: indicator clears and order stays unchanged.
    fireEvent.dragEnd(refreshedTeamHeader);
    expect(container.querySelector("[data-drop-indicator]")).toBeNull();
    expect(getRenderedCustomSectionIds(container)).toEqual([
      "sec-team",
      "sec-life",
    ]);

    // 5. Dropping a custom group onto fixed system sections (Groups & Pinned) is strictly rejected.
    const groupsHeader = container.querySelector<HTMLElement>(
      '[data-section-header="groups"]',
    );
    const pinnedHeader = container.querySelector<HTMLElement>(
      '[data-section-header="pinned"]',
    );
    expect(groupsHeader).not.toBeNull();
    expect(pinnedHeader).not.toBeNull();

    for (const systemHeader of [groupsHeader!, pinnedHeader!]) {
      const beforeSystemDrop = readRoomSidebarOrganization("acct-coexist");
      const sysTransfer = makeCustomSectionTransfer("sec-team");
      fireEvent.dragStart(refreshedTeamHeader, { dataTransfer: sysTransfer });
      fireEvent.dragOver(systemHeader, { dataTransfer: sysTransfer });
      expect(systemHeader.className).not.toContain("ring-2");
      expect(container.querySelector("[data-drop-indicator]")).toBeNull();
      fireEvent.drop(systemHeader, { dataTransfer: sysTransfer });
      fireEvent.dragEnd(refreshedTeamHeader);
      expect(readRoomSidebarOrganization("acct-coexist")).toEqual(
        beforeSystemDrop,
      );
    }
  });

  it("hides reorder affordances when 0 or 1 custom group is visible and degrades safely on malformed storage", () => {
    const r1 = makeRoom("r-1", "Alpha");
    // Corrupt localStorage with null/malformed customSections entries -> safe degradation.
    localStorage.setItem(
      "room-sidebar-organization.v1:acct-single",
      JSON.stringify({
        collapsedSections: {},
        customSections: [
          null,
          { id: "", name: "Bad" },
          { id: "sec-only", name: "Solo Group", roomIds: [r1.id] },
        ],
        manualOrder: [],
        pinnedOrder: [],
        sortMode: "default",
      }),
    );

    const { container } = render(
      <Providers>
        <RoomSecondaryNavigation
          accountId="acct-single"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[r1]}
          tenant={{
            created_at: "2026-12-20T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </Providers>,
    );

    const soloHeader = container.querySelector<HTMLElement>(
      '[data-section-header="custom:sec-only"]',
    )!;
    expect(soloHeader).toBeInTheDocument();
    expect(soloHeader).not.toHaveAttribute("draggable", "true");
    expect(
      soloHeader.querySelector("[data-custom-section-drag-handle]"),
    ).toBeNull();
  });

  it("supports keyboard ArrowUp/ArrowDown on the drag handle, context/overflow Move up/down menus, voiceRisk hygiene, and zh-CN copy", async () => {
    const r1 = makeRoom("r-1", "Note 1");
    const r2 = makeRoom("r-2", "Note 2");
    const r3 = makeRoom("r-3", "Note 3");

    writeRoomSidebarOrganization("acct-a11y", {
      collapsedSections: {
        [customSectionKey("sec-1")]: true,
        [customSectionKey("sec-2")]: true,
        [customSectionKey("sec-3")]: true,
      },
      customSections: [
        { id: "sec-1", name: "Life", roomIds: [r1.id] },
        { id: "sec-2", name: "Work", roomIds: [r2.id] },
        { id: "sec-3", name: "Agents", roomIds: [r3.id] },
      ],
      manualOrder: [],
      pinnedOrder: [],
      sortMode: "default",
    });

    const { container } = render(
      <Providers>
        <RoomSecondaryNavigation
          accountId="acct-a11y"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[r1, r2, r3]}
          tenant={{
            created_at: "2026-12-20T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </Providers>,
    );

    // Keyboard ArrowDown on top handle moves Life below Work and retains focus on the handle.
    const lifeHandle = screen.getByRole("button", {
      name: "Reorder section Life",
    });
    lifeHandle.focus();
    fireEvent.keyDown(lifeHandle, { key: "ArrowDown" });
    await act(async () => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
    });
    expect(getRenderedCustomSectionIds(container)).toEqual([
      "sec-2",
      "sec-1",
      "sec-3",
    ]);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Reorder section Life" }),
    );

    // Alt+ArrowUp moves Life back to top and keeps focus on the handle.
    fireEvent.keyDown(
      screen.getByRole("button", { name: "Reorder section Life" }),
      { altKey: true, key: "ArrowUp" },
    );
    await act(async () => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
    });
    expect(getRenderedCustomSectionIds(container)).toEqual([
      "sec-1",
      "sec-2",
      "sec-3",
    ]);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Reorder section Life" }),
    );

    // Right-click context menu exposes Move up / Move down with proper disabled states and voiceRisk hygiene.
    const firstHeader = container.querySelector<HTMLElement>(
      '[data-section-header="custom:sec-1"]',
    )!;
    fireEvent.contextMenu(firstHeader, { clientX: 80, clientY: 120 });
    const ctxMenu = screen.getByTestId("custom-section-context-menu");
    const moveUpItem = within(ctxMenu).getByTestId(
      "custom-section-action-move-up",
    );
    const moveDownItem = within(ctxMenu).getByTestId(
      "custom-section-action-move-down",
    );
    const deleteItem = within(ctxMenu).getByTestId(
      "custom-section-action-delete",
    );
    expect(moveUpItem).toBeDisabled();
    expect(moveDownItem).not.toBeDisabled();
    expect(moveUpItem).not.toHaveAttribute("data-voice-risk", "never");
    expect(moveDownItem).not.toHaveAttribute("data-voice-risk", "never");
    expect(voiceRiskyTarget(moveUpItem, moveUpItem.textContent ?? "")).toBe(
      false,
    );
    expect(voiceRiskyTarget(moveDownItem, moveDownItem.textContent ?? "")).toBe(
      false,
    );
    expect(deleteItem).toHaveAttribute("data-voice-risk", "never");
    expect(voiceRiskyTarget(deleteItem, deleteItem.textContent ?? "")).toBe(
      true,
    );

    fireEvent.click(moveDownItem);
    expect(getRenderedCustomSectionIds(container)).toEqual([
      "sec-2",
      "sec-1",
      "sec-3",
    ]);

    // Localized zh-CN drag handle label and Move up/down actions remain non-risky in voiceRiskyTarget.
    await act(() => setLanguage("zh-CN"));
    const zhHandle = screen.getByRole("button", {
      name: "\u8c03\u6574\u5206\u7ec4 Life \u6392\u5e8f",
    });
    expect(zhHandle).toBeInTheDocument();
    expect(
      voiceRiskyTarget(zhHandle, zhHandle.getAttribute("aria-label") ?? ""),
    ).toBe(false);

    fireEvent.contextMenu(
      container.querySelector<HTMLElement>(
        '[data-section-header="custom:sec-1"]',
      )!,
      { clientX: 80, clientY: 120 },
    );
    const zhMenu = screen.getByTestId("custom-section-context-menu");
    const zhMoveUp = within(zhMenu).getByTestId(
      "custom-section-action-move-up",
    );
    const zhMoveDown = within(zhMenu).getByTestId(
      "custom-section-action-move-down",
    );
    const zhDelete = within(zhMenu).getByTestId("custom-section-action-delete");
    expect(voiceRiskyTarget(zhMoveUp, zhMoveUp.textContent ?? "")).toBe(false);
    expect(voiceRiskyTarget(zhMoveDown, zhMoveDown.textContent ?? "")).toBe(
      false,
    );
    expect(zhDelete).toHaveAttribute("data-voice-risk", "never");
    expect(voiceRiskyTarget(zhDelete, zhDelete.textContent ?? "")).toBe(true);
  });

  it("prevents voiceRiskyTarget false positives on drag handles for user-named groups like Archive and Delete in EN and zh-CN", async () => {
    const r1 = makeRoom("r-arch", "Old Notes");
    const r2 = makeRoom("r-del", "Temp Notes");

    writeRoomSidebarOrganization("acct-voice-safe", {
      collapsedSections: {
        [customSectionKey("sec-archive")]: true,
        [customSectionKey("sec-zh-delete")]: true,
      },
      customSections: [
        { id: "sec-archive", name: "Archive", roomIds: [r1.id] },
        { id: "sec-zh-delete", name: "\u5220\u9664", roomIds: [r2.id] },
      ],
      manualOrder: [],
      pinnedOrder: [],
      sortMode: "default",
    });

    const { container } = render(
      <Providers>
        <RoomSecondaryNavigation
          accountId="acct-voice-safe"
          onCloseMobile={() => undefined}
          onCreateRoom={() => undefined}
          rooms={[r1, r2]}
          tenant={{
            created_at: "2026-12-20T09:00:00Z",
            id: "tenant-a",
            name: "Northstar",
          }}
        />
      </Providers>,
    );

    for (const lang of ["en", "zh-CN"] as const) {
      await act(() => setLanguage(lang));
      for (const sectionId of ["sec-archive", "sec-zh-delete"]) {
        const handle = container.querySelector<HTMLElement>(
          `[data-custom-section-drag-handle="${sectionId}"]`,
        )!;
        expect(handle).toBeInTheDocument();
        expect(handle).toHaveAttribute("data-voice-readonly", "");
        expect(
          voiceRiskyTarget(handle, handle.getAttribute("aria-label") ?? ""),
        ).toBe(false);
      }
    }
  });
});
